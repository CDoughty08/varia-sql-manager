// A Start is a request, not an occurrence. Keep its guard independently of any dialog, monitor or status-bar slot.
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import type { ActionExecuteResult, StartJobRequest } from '../../../shared/actions/schema'
import { displayText } from '../../../shared/explorer/refs'
import { LaunchCapacity, type LaunchReview } from '../services/launch-capacity'
import type { NotificationService } from '../core/notifications'
import type { ExternalStore } from '../core/types'
import { isLiveConnection } from '../services/connection-availability'
import type { LiveConnection } from '../services/connections'
import type { WorkspaceService } from '../services/workspace'
import type { AgentJobStatusService } from './AgentJobStatusService'

type Connections = ExternalStore<readonly LiveConnection[]>
type Result = ApiResult<ActionExecuteResult>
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
    serverLabel: displayText(connection.displayName || connection.server),
    current: () => connections.getSnapshot().some(item => item.id === connectionId && item.generation === generation
      && item.targetId === targetId && isLiveConnection(item))
  }
}
type Binding = NonNullable<ReturnType<typeof agentBinding>>

interface Receipt {
  target: string
  readonly binding: Binding
  readonly job: Job
  state: 'reserved' | 'sent' | 'watching' | 'review'
  watch?: string
  requestId?: string
}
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
  readonly status: Pick<AgentJobStatusService, 'watch' | 'subscribe' | 'getSnapshot'>
  readonly notifications: Pick<NotificationService, 'notify'>
  readonly workspace: Pick<WorkspaceService, 'active' | 'switchTo'>
  readonly view: (connectionId: string, job: { readonly id: string; readonly name: string }) => boolean
  readonly capacity?: number
  readonly launchCapacity?: LaunchCapacity
}

/** One instance per workbench. No parameters, credentials, draft steps or action replies are retained here. */
export class AgentJobStarts {
  private readonly receipts = new Set<Receipt>()
  private readonly capacity: LaunchCapacity
  private readonly releaseCapacity: () => void
  private readonly stopStatus: () => void
  private readonly stopConnections: () => void

  constructor(private readonly options: Options) {
    this.capacity = options.launchCapacity ?? new LaunchCapacity(options.capacity)
    this.releaseCapacity = this.capacity.register({ size: () => this.receipts.size, review: () => this.reviewPending() })
    this.stopStatus = options.status.subscribe(() => this.observe())
    this.stopConnections = options.connections.subscribe(() => {
      for (const receipt of this.receipts) {
        if (receipt.state === 'review' || receipt.binding.current()) continue
        if (receipt.state === 'reserved') this.receipts.delete(receipt)
        else receipt.state = 'review'
      }
    })
  }

  /** Invoked only after main authenticates equivalence. Both sides may already own unresolved requests. */
  coalesceTarget(from: string, to: string): void {
    for (const receipt of this.receipts) if (receipt.target === from) receipt.target = to
  }

  private observe(): void {
    const { jobs } = this.options.status.getSnapshot()
    for (const receipt of this.receipts) {
      if (receipt.state !== 'watching') continue
      const entry = jobs.find(item => item.key === receipt.watch)
      if (!entry || entry.phase.phase === 'unknown' || !receipt.binding.current()) receipt.state = 'review'
      else if (entry.phase.phase === 'ended') {
        // A timestamp near Start alone is ambiguous (rounded seconds, delayed history, scheduled runs).
        if (entry.job.seenRunning && entry.job.observedStart === entry.phase.lastRun) this.receipts.delete(receipt)
        else receipt.state = 'review'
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
      notifications.notify({ severity: 'warning', message: `Reconnect to ${receipt.binding.serverLabel} with the original login to check activity.` })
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
    if (!this.receipts.has(receipt) || receipt.state !== 'review') return
    notifications.notify({
      severity: 'warning', priority: 'high', key: `agent-start-review:${receipt.requestId}`,
      message: `Check activity for ${receipt.job.name} on ${current.displayName || current.server}. The earlier request may have run. Acknowledging allows another start, without sending one.`,
      actions: [{ label: 'I checked activity', run: () => {
        if (receipt.state === 'review' && workspace.active === 'sql' && binding.current() && receipt.target === binding.target) this.receipts.delete(receipt)
      } }]
    })
  }

  private reviewPending(): LaunchReview | undefined {
    const pending = [...this.receipts]
    const receipt = pending.find(item => item.state === 'review' && this.connectionOf(item))
      ?? pending.find(item => this.connectionOf(item)) ?? pending[0]
    if (!receipt) return
    const connection = this.connectionOf(receipt)
    return {
      target: `${displayText(receipt.job.name)} on ${connection ? displayText(connection.displayName || connection.server) : receipt.binding.serverLabel}`,
      blocked: !connection ? 'offline' : receipt.state === 'review' ? undefined : 'pending',
      run: () => {
        if (this.receipts.has(receipt)) this.view(receipt)
        else this.options.notifications.notify({ severity: 'info', message: 'This start was already resolved.' })
      }
    }
  }

  private result(receipt: Receipt, outcome: StartResult): StartResult {
    if (outcome.state === 'failed') return outcome
    const label = outcome.state === 'alreadyRunning' ? 'View current run' : receipt.state === 'review' ? 'Check activity' : 'View activity'
    return { ...outcome, activity: { label, run: () => this.view(receipt) } }
  }

  /** Reserve all new identities synchronously or refuse the whole selection. No pending receipt can be evicted. */
  private reserve(jobs: readonly Job[]): (Receipt | StartResult)[] {
    const reservations: (Receipt | StartResult)[] = []
    const fresh: Receipt[] = []
    const byJob = new Map<string, Receipt>()
    for (const item of this.receipts) byJob.set(`${item.target}:${item.job.id.toLowerCase()}`, item)
    for (const job of jobs) {
      const binding = agentBinding(this.options.connections, job.connectionId)
      if (!binding) { reservations.push({ state: 'skipped', message: unavailable }); continue }
      const key = `${binding.target}:${job.id.toLowerCase()}`
      const prior = byJob.get(key)
      if (prior) {
        reservations.push(this.result(prior, { state: 'skipped', message: prior.state === 'review' ? reviewRequired : blocked }))
        continue
      }
      const receipt: Receipt = { binding, job, target: binding.target, state: 'reserved' }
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
  async start(request: StartJobRequest): Promise<Result> {
    const id = request.agentIdentity?.jobId, name = request.target.name
    if (!id || !name) return { ok: false, error: 'Refresh the job before starting it.' }
    const connection = this.options.connections.getSnapshot().find(item => item.id === request.connectionId)
    const server = connection?.displayName || connection?.server
    const [reservation] = this.reserve([{ connectionId: request.connectionId, id, name }])
    const { result, outcome } = await this.dispatch(reservation, request.requestId, request)
    const message = outcome.state === 'skipped' ? `Start not sent. ${outcome.message}` : outcome.message
    const stale = 'binding' in reservation && outcome.state === 'unconfirmed' && !this.receipts.has(reservation)
    if (outcome.activity && !stale) this.options.notifications.notify({
      severity: outcome.state === 'done' ? 'info' : 'warning',
      message: `${name}${server ? ` on ${server}` : ''} — ${message}`, actions: [outcome.activity], key: `agent-start:${request.requestId}`
    })
    return outcome.state === 'skipped' ? { ok: false, error: message } : result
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
    for (const other of this.receipts) {
      if (other === item || other.target !== item.target || other.job.id.toLowerCase() !== item.job.id.toLowerCase()) continue
      this.receipts.delete(item)
      const message = other.state === 'review' ? reviewRequired : blocked
      return { result: { ok: false, error: message }, outcome: this.result(other, { state: 'skipped', message }) }
    }
    const { connectionId, id, name, lastRun } = item.job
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
      try { item.watch = this.options.status.watch(connectionId, { id, name, lastRun: lastRun ?? '' }, sentAt) }
      catch { item.watch = undefined }
      item.state = item.watch ? 'watching' : 'review'
      this.observe()
    } else if (outcome.state === 'unconfirmed') {
      item.state = 'review'
      result = { ok: false, error: unconfirmed }
    } else this.receipts.delete(item)
    return { result, outcome: this.result(item, outcome) }
  }

  dispose(): void {
    this.releaseCapacity()
    this.stopConnections()
    this.stopStatus()
    this.receipts.clear()
  }
}
