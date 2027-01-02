import { targetServerName, type BackendConnectionHandle } from '../../../shared/connection-targets'
import type { ProviderId } from '../../../shared/providers'
import type { SessionCloseNote, SessionPlanEntry } from '../../../shared/sessions'
import type { DisconnectPromptRequest, DisconnectChoice, DisconnectPromptTab } from '../disconnect/DisconnectPromptService'
import type { ConnectionOperation, ConnectionTargetService } from './connection-targets'
import type { PreparedQueryClose } from './files'
import type { PreparedSessions } from './queries'

export type DisconnectMode = 'disconnect' | 'remove-from-explorer'
export interface DisconnectMultiTarget {
  readonly targetId?: string
  readonly connectionId?: string
  readonly database: string
  readonly enabled: boolean
  readonly provider: ProviderId
  readonly attachWanted?: boolean
}
export interface DisconnectDocument {
  readonly id: string
  readonly name: string
  readonly targetId?: string
  readonly connectionId?: string
  readonly database: string
  readonly revision: number
  readonly dirty: boolean
  readonly query: boolean
  readonly running: boolean
  /** Its run is still in its checks or prompts: nothing of it was sent. */
  readonly unsent?: boolean
  /** What runs is a BigQuery job, which the session prompt offers to leave running. */
  readonly job?: boolean
  readonly multiMode?: 'same' | 'cross'
  readonly multiTargets?: readonly DisconnectMultiTarget[]
  readonly runningConnectionIds?: readonly string[]
  /** Monotonic per-tab execution start counter (`QueryService.executionVersion`); stays constant across cancel/completion. */
  readonly executionVersion?: number
}
export type DisconnectResult =
  | { readonly status: 'disconnected'; readonly closed: readonly string[]; readonly removed: boolean; readonly warning?: string }
  | { readonly status: 'cancelled' | 'not-connected' | 'busy' }
  | { readonly status: 'failed' | 'stale' | 'blocked'; readonly error: string }

/** One workbench owns this host, including popouts. It adapts durable target IDs to transport/session APIs. */
export interface DisconnectHost {
  connectionName?(connectionId: string): string | undefined
  readonly targets: Pick<ConnectionTargetService, 'get' | 'operation' | 'subscribe' | 'beginDisconnect' | 'completeDisconnect' | 'failDisconnect' | 'removeFromExplorer' | 'cancelConnect'>
  documents(): readonly DisconnectDocument[]
  busy(): boolean
  runTask(action: () => Promise<unknown>): Promise<void>
  refusal(targetId: string, handle: BackendConnectionHandle): string | undefined
  confirm(request: DisconnectPromptRequest): Promise<DisconnectChoice>
  prepareClose(ids: readonly string[]): Promise<PreparedQueryClose | undefined>
  validateClose(plan: PreparedQueryClose): void
  prepareSessions(ids: readonly string[]): Promise<PreparedSessions | undefined>
  cancelSessions(plan: PreparedSessions): Promise<void>
  /** Resolves to a BigQuery close's note, shown once the disconnect has finished (`sessionNote`). */
  endSession(id: string, transaction: SessionPlanEntry): Promise<SessionCloseNote | undefined>
  /** Shows a note in the query's Messages if it is still open, else as a notification. */
  sessionNote?(id: string, note: SessionCloseNote, name: string): void
  disconnect(handle: BackendConnectionHandle): Promise<void>
  /** Clear transport/session bindings, stop dependent work, and keep target/database/text/dirty state/results. No await. */
  detached(targetId: string, handle: BackendConnectionHandle): void
  /** Atomic local close after successful transport teardown. Normal close events must release results and file leases. */
  closeQueries(plan: PreparedQueryClose): void
}

const sameHandle = (a: BackendConnectionHandle, b: BackendConnectionHandle) => a.id === b.id && a.generation === b.generation
const sameMultiTargets = (a?: readonly DisconnectMultiTarget[], b?: readonly DisconnectMultiTarget[]) => {
  if ((a?.length ?? 0) !== (b?.length ?? 0)) return false
  if (!a || !b) return true
  return a.every((target, index) => {
    const other = b[index]!
    return target.targetId === other.targetId && target.connectionId === other.connectionId
      && target.database === other.database && target.enabled === other.enabled
      && target.provider === other.provider && target.attachWanted === other.attachWanted
  })
}
/** `settled`: their runs were cancelled since, and one that settles names the database it was in. */
const sameDocuments = (a: readonly DisconnectDocument[], b: readonly DisconnectDocument[], settled = false) => {
  if (a.length !== b.length) return false
  const current = new Map(b.map(document => [document.id, document]))
  return a.every(document => {
    const next = current.get(document.id)
    // Compare executionVersion (never `running` or `runningConnectionIds`, which cancelSessions intentionally clears before validate).
    return !!next && document.targetId === next.targetId && document.connectionId === next.connectionId && (settled || document.database === next.database) &&
      document.name === next.name && document.revision === next.revision && document.dirty === next.dirty && document.query === next.query &&
      document.multiMode === next.multiMode && sameMultiTargets(document.multiTargets, next.multiTargets) &&
      (document.executionVersion ?? 0) === (next.executionVersion ?? 0)
  })
}
const message = (error: unknown) => error instanceof Error ? error.message : 'The disconnect failed.'

const documentChanged = 'An affected document or query session changed while confirming disconnect. Review the latest state before trying again.'
const changed = 'The connection changed while confirming disconnect. Review its current state before trying again.'

/** How the question lists a tab, and whether it runs, waits with nothing sent, or runs a job that can be left running. */
const promptTab = ({ id, name, dirty, unsent }: DisconnectDocument, running: boolean, job = false): DisconnectPromptTab =>
  ({ id, name, dirty, running: running && !unsent, ...running && unsent ? { unsent: true as const } : running && job ? { job: true as const } : {} })

const idsOf = (documents: readonly DisconnectDocument[]) => documents.map(document => document.id)

/** One disconnect's point of no return: its last question is answered, and its first connection leaves next. */
class PointOfNoReturn {
  private passed = false
  private readonly waiting = new Set<() => void>()
  /** Runs `action` there, or at once when it has passed. */
  at(action: () => void): void { if (this.passed) action(); else this.waiting.add(action) }
  pass(): void {
    this.passed = true
    for (const action of this.waiting) action()
    this.waiting.clear()
  }
}

/** A connected target one command disconnects, with the documents that use it as last reviewed. */
class Leaving {
  approved: readonly DisconnectDocument[] = []
  private queryIds: ReadonlySet<string> = new Set()
  /** Running multi-target tabs that use it: cancelled with the sessions, never closed or ended. */
  runningMulti: readonly DisconnectDocument[] = []
  /** Every multi-target tab with it among its targets, or running on it. */
  multi: readonly DisconnectDocument[] = []
  /** A disconnect or reconnect during a prompt invalidates the review even if the backend reuses a handle value. */
  invalidated = false
  readonly unsubscribe: () => void
  constructor(private readonly host: DisconnectHost, readonly targetId: string, readonly name: string, readonly handle: BackendConnectionHandle) {
    this.unsubscribe = host.targets.subscribe(() => { if (!this.live()) this.invalidated = true })
  }
  live(): boolean {
    const current = this.host.targets.get(this.targetId)
    return current?.lifecycle.state === 'connected' && sameHandle(current.lifecycle.handle, this.handle) && !this.host.targets.operation(this.targetId)
  }
  attached(): readonly DisconnectDocument[] {
    const { targetId, handle } = this, cancelled = new Set(this.runningMulti.map(document => document.id))
    return this.host.documents().filter(document =>
      document.targetId === targetId
      || (!document.targetId && document.connectionId === handle.id)
      || (document.multiTargets?.some(item => item.targetId === targetId || (!item.targetId && item.connectionId === handle.id)) ?? false)
      || (document.runningConnectionIds?.includes(handle.id) ?? false)
      || cancelled.has(document.id)
    )
  }
  review(): void {
    const { targetId, handle } = this, isMulti = (document: DisconnectDocument) => !!document.multiMode || !!document.multiTargets
    this.approved = this.attached()
    this.queryIds = new Set(idsOf(this.approved.filter(document => document.query && !isMulti(document) && document.connectionId === handle.id)))
    this.runningMulti = this.approved.filter(document => document.query && isMulti(document) && document.running && (
      document.runningConnectionIds
        ? document.runningConnectionIds.includes(handle.id)
        : (document.multiTargets?.some(item => item.connectionId === handle.id && (item.targetId === undefined || item.targetId === targetId)) ?? false)
    ))
    this.multi = this.approved.filter(document => document.query && isMulti(document) && (this.runningMulti.includes(document) || (document.multiTargets?.some(item => item.connectionId === handle.id) ?? false)))
  }
  /** Its single-server queries (never multi-target tabs, which stay open and only detach this target). */
  get queries(): readonly DisconnectDocument[] { return this.approved.filter(document => this.queryIds.has(document.id)) }
  unchanged(): boolean { return sameDocuments(this.approved, this.attached()) }
  /** The queries a close was approved for are as the user left them then, text included. */
  sameQueries(): boolean { return sameDocuments(this.queries, this.attached().filter(document => this.queryIds.has(document.id)), true) }
  /**
   * Nothing was executed on it since the review. Once the last question is answered and sessions end, only that can stop the
   * disconnect: typing, or a query opened meanwhile, loses nothing by it, and another target leaving changes shared tabs.
   */
  idle(): boolean {
    const reviewed = new Map(this.approved.map(document => [document.id, document.executionVersion ?? 0]))
    return this.attached().every(document => (document.executionVersion ?? 0) === (reviewed.get(document.id) ?? 0))
  }
}

/**
 * Complete review first, then session changes, then teardown, then local close. No user cancellation after mutation.
 * Several targets are one review: each question is asked once for all of them, and none disconnects before the last answer.
 */
export class DisconnectCoordinator {
  private readonly pending = new Map<string, { readonly mode: DisconnectMode; readonly promise: Promise<DisconnectResult>; readonly leaving: PointOfNoReturn }>()
  constructor(private readonly host: DisconnectHost, private readonly attemptId: () => string = () => crypto.randomUUID()) {}

  disconnect(targetId: string, mode: DisconnectMode = 'disconnect'): Promise<DisconnectResult> {
    const pending = this.pending.get(targetId)
    if (pending) return pending.mode === mode ? pending.promise : Promise.resolve({ status: 'busy' })
    return this.start([targetId], mode).get(targetId)!
  }

  /**
   * Disconnects several targets (Object Explorer's Disconnect Selected, or Disconnect Folder with its `folder` name) as one
   * question that either happens or does not: a Cancel, or a server that refuses, leaves every one connected. `leaving`
   * runs once, when nothing can stop it any more and before the first one leaves: still inside the document task, where a
   * connect that has answered is waiting, so one it cancels is never adopted.
   */
  async disconnectMany(targetIds: readonly string[], { folder, leaving }: { readonly folder?: string; readonly leaving?: () => void } = {}): Promise<ReadonlyMap<string, DisconnectResult>> {
    const unique = [...new Set(targetIds)], results = new Map<string, DisconnectResult>()
    let left = !leaving
    const leave = () => { if (!left) { left = true; leaving!() } }
    // With no question of its own to ask, it goes ahead as soon as one already being disconnected does.
    if (unique.every(id => this.pending.has(id))) for (const id of unique) this.pending.get(id)!.leaving.at(leave)
    // One already being disconnected is waited for, not asked about again.
    for (let id; (id = unique.find(item => !results.has(item) && this.pending.has(item))) !== undefined;) {
      const result = await this.disconnect(id)
      results.set(id, result)
      if (result.status === 'cancelled') return results
    }
    const rest = unique.filter(id => !results.has(id)), started = rest.length ? this.start(rest, 'disconnect', folder, leave) : []
    for (const [id, promise] of started) results.set(id, await promise)
    return new Map(unique.map(id => [id, results.get(id)!]))
  }

  private start(targetIds: readonly string[], mode: DisconnectMode, folder?: string, leave?: () => void): ReadonlyMap<string, Promise<DisconnectResult>> {
    const leaving = new PointOfNoReturn()
    if (leave) leaving.at(leave)
    const run = this.perform(targetIds, mode, folder, leaving)
    return new Map(targetIds.map(id => {
      const promise = run.then(results => results.get(id)!)
      this.pending.set(id, { mode, promise, leaving })
      void promise.finally(() => { if (this.pending.get(id)?.promise === promise) this.pending.delete(id) })
      return [id, promise]
    }))
  }

  private async perform(targetIds: readonly string[], mode: DisconnectMode, folder: string | undefined, noReturn: PointOfNoReturn): Promise<ReadonlyMap<string, DisconnectResult>> {
    const { host } = this, results = new Map<string, DisconnectResult>()
    const leaving = targetIds.flatMap(id => {
      const target = host.targets.get(id)
      return target?.lifecycle.state === 'connected' ? [new Leaving(host, id, host.connectionName?.(target.lifecycle.handle.id) ?? target.details.displayName ?? targetServerName(target.options), target.lifecycle.handle)] : []
    })
    const online = new Set(leaving.map(item => item.targetId))
    noReturn.at(() => { for (const id of targetIds) if (!online.has(id)) results.set(id, this.leaveOffline(id, mode)) })
    if (leaving.length) await this.leaveTogether(leaving, mode, folder, results, noReturn)
    else noReturn.pass()
    for (const id of targetIds) if (!results.has(id)) results.set(id, { status: 'cancelled' })
    return results
  }

  /** A target that is not connected: nothing to review. */
  private leaveOffline(targetId: string, mode: DisconnectMode): DisconnectResult {
    const { targets } = this.host, state = targets.get(targetId)?.lifecycle.state
    // It connected while the others were reviewed, so its own documents were not.
    if (state === 'connected') return { status: 'stale', error: changed }
    if (state === 'connecting') targets.cancelConnect(targetId)
    const removed = state !== undefined && mode === 'remove-from-explorer' && targets.removeFromExplorer(targetId)
    return state === 'connecting' || removed ? { status: 'disconnected', closed: [], removed } : { status: 'not-connected' }
  }

  /** Reviews and disconnects connected targets, passing `noReturn` in between; `results` says what became of each. */
  private async leaveTogether(leaving: readonly Leaving[], mode: DisconnectMode, folder: string | undefined, results: Map<string, DisconnectResult>, noReturn: PointOfNoReturn): Promise<void> {
    const { host } = this, several = leaving.length > 1
    const all = (result: DisconnectResult) => { for (const { targetId } of leaving) results.set(targetId, result) }
    const named = (item: Leaving, text: string) => several ? `${item.name}: ${text}` : text
    /** Why this one cannot go on, without its name: whoever reports it adds that. */
    const objection = (item: Leaving, settled: boolean) => item.invalidated || !item.live() ? changed
      : host.refusal(item.targetId, item.handle) ?? ((settled ? item.idle() : item.unchanged()) ? undefined : documentChanged)
    const validate = (settled: boolean, sessions?: PreparedSessions) => {
      for (const item of leaving) {
        const reason = objection(item, settled)
        if (reason) throw new Error(named(item, reason))
      }
      if (sessions && !sessions.current()) throw new Error(documentChanged)
    }
    const ended: string[] = [], notes: (readonly [string, string, SessionCloseNote])[] = []
    const partial = (ids: readonly string[]) => ids.length ? ` ${ids.length} query session${ids.length === 1 ? ' already ended' : 's already ended'} as selected; those changes cannot be undone.` : ''
    all({ status: 'busy' })
    let reviewed = false
    try {
      if (host.busy()) return
      await host.runTask(async () => {
        const refusals = leaving.map(item => host.refusal(item.targetId, item.handle))
        if (refusals.some(Boolean)) {
          leaving.forEach((item, index) => results.set(item.targetId, refusals[index] ? { status: 'blocked', error: named(item, refusals[index]) } : { status: 'cancelled' }))
          return
        }
        for (const item of leaving) item.review()
        const queries = idsOf(leaving.flatMap(item => item.queries))
        const multi = new Set(idsOf(leaving.flatMap(item => item.runningMulti)))
        const choice = queries.length ? await host.confirm({
          servers: leaving.map(({ targetId, name, queries, multi, runningMulti }) => ({ targetId, name, tabs: queries.map(document => promptTab(document, document.running, document.job)),
            // Their run is asked about as an ordinary one, and only where it uses this server.
            ...multi.length ? { targetOf: multi.map(document => promptTab(document, runningMulti.includes(document))) } : {} })),
          ...folder !== undefined ? { folder } : {}
        }) : 'keep-tabs'
        if (choice === 'cancel') { all({ status: 'cancelled' }); return }
        validate(false)
        let close: PreparedQueryClose | undefined
        if (choice === 'close-query-tabs') {
          close = await host.prepareClose(queries)
          if (!close) { all({ status: 'cancelled' }); return }
          // Only queries in the close plan may change through Save. Other drafts and remembered refs stay as reviewed.
          const closing = new Set(queries), others = (documents: readonly DisconnectDocument[]) => documents.filter(document => !closing.has(document.id))
          for (const item of leaving) {
            const now = item.attached(), expected = new Set(idsOf(item.approved))
            if (!sameDocuments(others(item.approved), others(now))) throw new Error('A dependent document changed while confirming disconnect. Review the latest state before trying again.')
            if (now.length !== item.approved.length || now.some(document => !expected.has(document.id))) throw new Error('The affected documents changed. Review the disconnect again.')
            item.approved = now
          }
        }
        const sessions = await host.prepareSessions([...queries, ...multi])
        if (!sessions) { all({ status: 'cancelled' }); return }
        validate(false, sessions)
        if (close) host.validateClose(close)
        // From here choices are final. Failed cancellation/commit still leaves every tab open.
        await host.cancelSessions(sessions)
        validate(true, sessions)
        for (const [id, transaction] of sessions.plan) {
          if (multi.has(id)) continue
          validate(true, sessions)
          const note = await host.endSession(id, transaction)
          ended.push(id)
          if (note) notes.push([id, host.documents().find(document => document.id === id)?.name ?? 'A query', note])
        }
        validate(true, sessions)
        reviewed = true
        noReturn.pass()
        for (const item of leaving) {
          const own = new Set(idsOf(item.queries))
          const closing = close && own.size ? { documents: close.documents.filter(({ document }) => own.has(document.id)) } : undefined
          const check = () => {
            const reason = objection(item, true) ?? (sessions.current(own) ? undefined : documentChanged)
            if (reason) throw new Error(reason)
          }
          const result = await this.tearDown(item, mode, closing, check, partial(ended.filter(id => own.has(id))))
          results.set(item.targetId, 'error' in result ? { ...result, error: named(item, result.error) }
            : 'warning' in result && result.warning ? { ...result, warning: named(item, result.warning) } : result)
        }
      })
    } catch (error) {
      if (!reviewed) all({ status: leaving.some(item => item.invalidated) ? 'stale' : 'failed', error: message(error) + partial(ended) })
    } finally {
      for (const item of leaving) item.unsubscribe()
      // Every note shows, whatever became of the disconnect: a commit that did not happen is never unseen.
      for (const [id, name, note] of notes) host.sessionNote?.(id, note, name)
    }
  }

  /** Disconnects one reviewed target, then closes or detaches its documents. */
  private async tearDown(item: Leaving, mode: DisconnectMode, close: PreparedQueryClose | undefined, validate: () => void, partial: string): Promise<DisconnectResult> {
    const { host } = this, { targetId, handle } = item
    let operation: ConnectionOperation | undefined, completed = false, teardownRequested = false
    try {
      validate()
      item.unsubscribe()
      operation = host.targets.beginDisconnect(targetId, this.attemptId())
      if (!operation) throw new Error('The connection changed before disconnect could start.')
      if (host.targets.operation(targetId) !== operation) throw new Error('The disconnect operation was replaced before it reached the backend.')
      teardownRequested = true
      await host.disconnect(handle)
      if (!host.targets.completeDisconnect(operation)) return { status: 'stale', error: 'The backend or connection changed during disconnect. No tabs were closed; review the connection state.' }
      completed = true
      // Check before detaching: detach intentionally changes transport fields and provider revisions.
      const stillDisconnected = () => host.targets.get(targetId)?.lifecycle.state === 'disconnected' && !host.targets.operation(targetId)
      let warning = stillDisconnected() ? undefined : 'The old connection disconnected, but the target changed again. All query tabs stayed open.'
      if (close && !warning) {
        try {
          if (!item.sameQueries()) throw new Error('An affected document changed during disconnect.')
          host.validateClose(close)
        } catch (error) { warning = `${message(error)} The server disconnected, and all query tabs stayed open.` }
      }
      if (close && !warning) host.closeQueries(close)
      host.detached(targetId, handle)
      const removed = mode === 'remove-from-explorer' && stillDisconnected() && host.targets.removeFromExplorer(targetId)
      return { status: 'disconnected', closed: close && !warning ? idsOf(item.queries) : [], removed, ...warning ? { warning } : {} }
    } catch (error) {
      if (operation && !completed) host.targets.failDisconnect(operation)
      const uncertain = teardownRequested && !completed ? ' The disconnect outcome may be unknown. No tabs were closed; verify the connection before retrying.' : ''
      return { status: !completed && item.invalidated ? 'stale' : 'failed', error: `${message(error)}${uncertain}${partial}` }
    }
  }
}
