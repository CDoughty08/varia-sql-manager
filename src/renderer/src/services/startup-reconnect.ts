import { canBulkReconnect, canExplicitBulkReconnect, shouldAutoReconnect, targetUsesPassword, type BackendConnectionHandle, type ConnectionTarget } from '../../../shared/connection-targets'
import type { ApiResult } from '../../../shared/contracts'
import type { Disposable } from '../core/types'
import type { OpenedConnection } from './connection-opening'
import type { ConnectionTargetService } from './connection-targets'

export interface StartupReconnectAttempt {
  readonly explicit: boolean
  /** The user asked for it (Reconnect, Reconnect All, Connect Folder): open pages of the target come back with its queries. The
   *  automatic pass brings back queries only. */
  readonly requested: boolean
  readonly generation: number
  readonly signal: AbortSignal
  readonly mode: 'background'
  readonly credentialIntent: 'preserve'
  /** Adoption is synchronous after this boundary; foreground work must not interrupt its wanted-query attachment. */
  beginAcceptance(): boolean
  adopted(targetId: string, handle: BackendConnectionHandle): void
  /** The final coalescence and attachment are one synchronous mutation after all asynchronous checks. */
  finishAttachment(): boolean
}
export type ReconnectFailure = Extract<ApiResult<unknown>, { ok: false }>
export interface StartupReconnectResult {
  /** Main refused another use of this saved binding; network/TLS/keyring failures do not suppress it. */
  readonly credentialRejected?: true
  readonly interrupted?: true
  /** Only for whoever watches a targeted connect: the user took this one back (Disconnect, Remove, Connect with it) before it ended. */
  readonly cancelled?: true
  readonly failure?: ReconnectFailure
  readonly warning?: string
  readonly connectionId?: string
  readonly review?: OpenedConnection
}
type ReconnectResult =
  | { readonly status: 'connected'; readonly connectionId: string; readonly warning?: string }
  | { readonly status: 'failed'; readonly failure: ReconnectFailure }
  | { readonly status: 'prompt'; readonly failure?: ReconnectFailure }
  | { readonly status: 'review'; readonly opened: OpenedConnection; readonly warning?: string }
  | { readonly status: 'cancelled' }
export type StartupReconnect = (target: ConnectionTarget, attempt: StartupReconnectAttempt) => Promise<StartupReconnectResult>
type Registry = Pick<ConnectionTargetService, 'getSnapshot' | 'get' | 'subscribe'>
interface PendingAttempt {
  readonly explicit: boolean
  readonly bulk?: true
  readonly targetBulk?: true
  sawResumeWanted?: boolean
  readonly target: ConnectionTarget
  readonly controller: AbortController
  readonly generation: number
  preempted: boolean
  accepting: boolean
  adopted?: { readonly targetId: string; readonly handle: BackendConnectionHandle }
  finishing?: true
}
const credentialBinding = (target: ConnectionTarget): string | undefined => target.credential ? `${target.credential.profileId}:${target.credential.revision}` : undefined

/** Scheduling only: the ordinary connection owner retains operation tokens, authenticated completions and cleanup. */
export class StartupReconnectService implements Disposable {
  private generation = -1
  private queue: string[] = []
  /** Targets queued explicitly by manual Reconnect All: they honor `resumeWanted`, not startup auto-reconnect preferences. */
  private readonly bulkQueued = new Set<string>()
  /** Targets queued explicitly by targeted bulk connect (e.g. Connect Folder): allows reconnecting previously disconnected targets. */
  private readonly targetBulkQueued = new Set<string>()
  private readonly active = new Map<string, PendingAttempt>()
  private readonly rejectedCredentials = new Set<string>()
  /** Who asked how each target of a targeted bulk connect ends, with the last answer its attempts had. */
  private readonly watched = new Map<string, { readonly settled: (targetId: string, result: StartupReconnectResult | undefined) => void; result?: StartupReconnectResult }>()
  private readonly idleWaiters = new Set<() => void>()
  private readonly activeWaiters = new Set<() => void>()
  private readonly listeners = new Set<() => void>()
  private lastCanReconnectAll = false
  private readonly unsubscribe: () => void
  private manual = 0
  private closing = 0
  private disposed = false

  constructor(private readonly targets: Registry, private readonly connect: StartupReconnect, private readonly globalDefault: () => boolean = () => true, private readonly canStart: () => boolean = () => true) {
    this.lastCanReconnectAll = this.canReconnectAll()
    this.unsubscribe = targets.subscribe(() => this.refresh())
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  getSnapshot(): boolean { return this.canReconnectAll() }

  /** Restored targets must already be registered and presented as disconnected before starting the one pass. */
  start(generation: number): boolean {
    if (this.disposed || !Number.isSafeInteger(generation) || generation < 0 || generation <= this.generation) return false
    this.generation = generation
    for (const pending of this.active.values()) if (!pending.explicit || pending.generation !== generation) pending.controller.abort()
    this.bulkQueued.clear()
    this.targetBulkQueued.clear()
    this.queue = this.targets.getSnapshot().filter(target => this.eligible(target)).map(target => target.id)
    this.refresh()
    return true
  }

  /** The first explicit pass on a new backend: what was queued or under way for the one before is over. */
  private renew(generation: number): boolean {
    if (generation <= this.generation) return false
    this.generation = generation
    for (const pending of this.active.values()) if (!pending.explicit || pending.generation !== generation) pending.controller.abort()
    this.queue = []
    this.bulkQueued.clear()
    this.targetBulkQueued.clear()
    return true
  }

  /** Targets that would be included in Reconnect All if they could sign in without a prompt. */
  interactiveReconnectTargets(): readonly ConnectionTarget[] {
    if (this.disposed || this.closing) return []
    return this.targets.getSnapshot().filter(target => target.inExplorer && target.resumeWanted
      && (target.lifecycle.state === 'disconnected' || target.lifecycle.state === 'lost')
      && !this.active.has(target.id) && !this.queue.includes(target.id) && !this.eligibleForBulk(target))
  }

  /** Whether at least one offline Explorer target with resume intent is ready for the manual Reconnect All pass. */
  canReconnectAll(): boolean {
    return !this.disposed && !this.closing && this.targets.getSnapshot().some(target => !this.active.has(target.id) && !this.queue.includes(target.id) && this.eligibleForBulk(target))
  }

  /**
   * Explicit manual Reconnect All: runs the bounded 2-at-a-time noninteractive pass over offline Explorer targets whose
   * resume intent is intact (skipping targets cleared by Disconnect/Stop/remove). Preserves the no-auto-rerun invariant.
   */
  reconnectAll(generation: number): number {
    if (this.disposed || this.closing || !Number.isSafeInteger(generation) || generation < 0 || generation < this.generation) return 0
    const renewed = this.renew(generation)
    let added = 0
    for (const target of this.targets.getSnapshot()) {
      if (this.active.has(target.id) || this.queue.includes(target.id) || !this.eligibleForBulk(target)) continue
      this.queue.push(target.id)
      this.bulkQueued.add(target.id)
      added++
    }
    // Also for those a new backend's pass left out of the queue, whose watchers hear of it now.
    if (added > 0 || renewed) this.refresh()
    return added
  }

  /**
   * Explicit manual reconnect for a specific set of offline Explorer target IDs (e.g. Connect Folder):
   * runs the same bounded 2-at-a-time noninteractive pass over eligible targets in `targetIds`, including
   * targets previously disconnected explicitly (`resumeWanted: false`), while still respecting interactive-auth
   * requirements and rejected credentials. `settled` hears once of each target this call queued, when it is neither queued
   * nor connecting any more, with its last attempt's answer (none when it never started). A Reconnect of a queued one is
   * such an attempt too, and so is one of a later call that queues it again on a new backend: both calls hear of that.
   */
  reconnectTargets(generation: number, targetIds: readonly string[], settled?: (targetId: string, result: StartupReconnectResult | undefined) => void): number {
    if (this.disposed || this.closing || !Number.isSafeInteger(generation) || generation < 0 || generation < this.generation) return 0
    const wanted = new Set(targetIds)
    if (!wanted.size) return 0
    const renewed = this.renew(generation)
    let added = 0
    for (const target of this.targets.getSnapshot()) {
      if (!wanted.has(target.id)) continue
      if (this.active.has(target.id) || this.queue.includes(target.id) || !this.eligibleForTargetBulk(target)) continue
      this.queue.push(target.id)
      this.targetBulkQueued.add(target.id)
      if (settled) {
        const earlier = this.watched.get(target.id)
        this.watched.set(target.id, { settled: earlier ? (id, result) => { earlier.settled(id, result); settled(id, result) } : settled })
      }
      added++
    }
    if (added > 0 || renewed) this.refresh()
    return added
  }

  /** Whether a target waits for its turn, which looks offline, or is being connected, by whichever pass. */
  isUnderWay(targetId: string): boolean { return this.queue.includes(targetId) || this.active.has(targetId) }

  /** Foreground connects pause startup work. A close checkpoint also stops new explicit reconnects while draining. */
  beginManual(closing = false): Disposable {
    if (this.disposed) return { dispose() {} }
    this.manual++
    if (closing) this.closing++
    for (const pending of this.active.values()) if ((closing || !pending.explicit) && !pending.accepting && !pending.controller.signal.aborted) {
      pending.preempted = !pending.explicit
      pending.controller.abort()
    }
    this.emitAvailability()
    let ended = false
    return { dispose: () => {
      if (ended) return
      ended = true
      this.manual--
      if (closing) this.closing--
      this.refresh()
    } }
  }

  /** The user chose this Explorer target. Startup preferences only govern the automatic pass. */
  async reconnect(targetId: string, generation: number): Promise<ReconnectResult> {
    const target = this.targets.get(targetId)
    if (this.disposed || this.closing || !target?.inExplorer || this.active.has(targetId)
      || (target.lifecycle.state !== 'disconnected' && target.lifecycle.state !== 'lost')) return { status: 'cancelled' }
    if (!target.expectedPrincipal || (targetUsesPassword(target.options) && !target.credential)
      || ['credentials-required', 'sign-in-required', 'secret-storage-unavailable', 'identity-changed'].includes(target.lifecycle.reason ?? '')) {
      this.cancel(targetId)
      return { status: 'prompt' }
    }
    // This attempt takes the queued one's place, for whoever waits for that too.
    this.drop(targetId)
    const foreground = this.beginManual()
    const pending: PendingAttempt = { explicit: true, target, generation, controller: new AbortController(), preempted: false, accepting: false }
    this.active.set(targetId, pending)
    this.emitAvailability()
    try {
      const result = await this.run(pending)
      if (result?.review) return { status: 'review', opened: result.review, warning: result.warning }
      if (result?.connectionId) return { status: 'connected', connectionId: result.connectionId, warning: result.warning }
      const current = this.targets.get(targetId)
      if (this.disposed || this.closing || pending.controller.signal.aborted || result?.interrupted || !current?.inExplorer) return { status: 'cancelled' }
      if (pending.adopted && result?.failure) {
        // An acknowledgement can fail after the handle was adopted, or explicitly say main did not retain it.
        const { handle, targetId: canonicalId } = pending.adopted, canonical = this.targets.get(canonicalId), state = canonical?.lifecycle
        const stillAdopted = state?.state === 'connected' && state.handle.id === handle.id && state.handle.generation === handle.generation
        const declined = pending.finishing && state?.state === 'lost' && state.reason === 'cancelled'
        if (canonical?.inExplorer && canonical.resumeWanted && (stillAdopted || declined)) return { status: 'failed', failure: result.failure }
        return { status: 'cancelled' }
      }
      if (current.lifecycle.state === 'disconnected' && current.resumeWanted) return { status: 'prompt', failure: result?.failure }
      return { status: 'cancelled' }
    } finally { foreground.dispose() }
  }

  /** The connection owner also invalidates its operation token when the user cancels or removes a target. */
  cancel(targetId: string): void {
    this.takenBack(targetId)
    this.drop(targetId)
    this.notifyIdle()
    this.emitAvailability()
  }
  private takenBack(targetId: string): void {
    const watch = this.watched.get(targetId)
    if (watch) watch.result = { cancelled: true }
  }
  private drop(targetId: string): void {
    this.queue = this.queue.filter(id => id !== targetId)
    this.bulkQueued.delete(targetId)
    this.targetBulkQueued.delete(targetId)
    for (const pending of this.active.values()) if (pending.target.id === targetId || pending.adopted?.targetId === targetId) {
      pending.preempted = false
      pending.controller.abort()
    }
  }

  /** Registry changes call this automatically; call it after the global setting changes as well. */
  refresh(): void {
    if (this.disposed) return
    for (const [id, pending] of this.active) {
      if (pending.finishing) continue
      if (pending.accepting) {
        // Adoption redirects/cancels the source synchronously. Observe its canonical owner only after that mutation.
        if (!pending.adopted) continue
        const { targetId, handle } = pending.adopted, canonical = this.targets.get(targetId), source = this.targets.get(id), state = canonical?.lifecycle
        const takenBack = !canonical?.inExplorer || !canonical.resumeWanted || targetId !== id && !source?.inExplorer
        if (takenBack) this.takenBack(id)
        if (takenBack || state?.state !== 'connected' || state.handle.id !== handle.id || state.handle.generation !== handle.generation) pending.controller.abort()
        continue
      }
      const current = this.targets.get(id)
      if (!this.activeWanted(pending, current)) {
        this.takenBack(id)
        pending.controller.abort()
      } else if (credentialBinding(current!) !== credentialBinding(pending.target)) pending.controller.abort()
    }
    this.queue = this.queue.filter(id => {
      const target = this.targets.get(id)
      const keep = !!target && (this.targetBulkQueued.has(id)
        ? this.eligibleForTargetBulk(target)
        : this.bulkQueued.has(id)
          ? this.eligibleForBulk(target)
          : this.eligible(target))
      if (!keep) { this.bulkQueued.delete(id); this.targetBulkQueued.delete(id) }
      // Removed, or being connected from Connect.
      if (!keep && (!target?.inExplorer || target.lifecycle.state === 'connecting')) this.takenBack(id)
      return keep
    })
    while (!this.manual && this.canStart() && this.active.size < 2 && this.queue.length) {
      const next = this.queue.findIndex(id => !this.active.has(id))
      if (next < 0) break
      const id = this.queue.splice(next, 1)[0]
      const targetBulk = this.targetBulkQueued.delete(id)
      const bulk = this.bulkQueued.delete(id)
      const target = this.targets.get(id)
      if (!target || !(targetBulk ? this.eligibleForTargetBulk(target) : bulk ? this.eligibleForBulk(target) : this.eligible(target))) continue
      const pending: PendingAttempt = {
        explicit: false,
        ...bulk ? { bulk: true as const } : {},
        ...targetBulk ? { targetBulk: true as const, sawResumeWanted: target.resumeWanted } : {},
        target, generation: this.generation, controller: new AbortController(), preempted: false, accepting: false
      }
      this.active.set(target.id, pending)
      void this.run(pending)
    }
    this.notifyIdle()
    this.emitAvailability()
  }

  whenIdle(): Promise<void> {
    return !this.disposed && (this.queue.length || this.active.size) ? new Promise(resolve => this.idleWaiters.add(resolve)) : Promise.resolve()
  }

  /** A close checkpoint drains admitted callbacks and their cancellation acknowledgements, ignoring paused targets. */
  whenActiveSettled(): Promise<void> {
    return !this.disposed && this.active.size ? new Promise(resolve => this.activeWaiters.add(resolve)) : Promise.resolve()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribe()
    this.watched.clear()
    this.queue = []
    this.bulkQueued.clear()
    this.targetBulkQueued.clear()
    this.abortActive()
    // Disposal must not wait for a provider that is still observing cancellation.
    for (const resolve of this.idleWaiters) resolve()
    this.idleWaiters.clear()
    for (const resolve of this.activeWaiters) resolve()
    this.activeWaiters.clear()
    this.emitAvailability()
    this.listeners.clear()
  }

  private wanted(target: ConnectionTarget): boolean { return shouldAutoReconnect(target, this.globalDefault()) }
  private eligible(target: ConnectionTarget): boolean {
    const binding = credentialBinding(target)
    // Main refuses a background open without the previous account (an unsealed session file drops it), so do not try one.
    return this.wanted(target) && !!target.expectedPrincipal && (!binding || !this.rejectedCredentials.has(binding)) && ['disconnected', 'lost'].includes(target.lifecycle.state)
  }
  private eligibleForBulk(target: ConnectionTarget): boolean {
    const binding = credentialBinding(target)
    return canBulkReconnect(target) && (!binding || !this.rejectedCredentials.has(binding))
  }
  private eligibleForTargetBulk(target: ConnectionTarget): boolean {
    const binding = credentialBinding(target)
    return canExplicitBulkReconnect(target) && (!binding || !this.rejectedCredentials.has(binding))
  }
  private activeWanted(pending: PendingAttempt, current: ConnectionTarget | undefined): boolean {
    if (!current) return false
    if (pending.targetBulk) {
      if (current.resumeWanted) pending.sawResumeWanted = true
      return current.inExplorer && (!pending.sawResumeWanted || current.resumeWanted)
    }
    return pending.explicit || pending.bulk ? current.inExplorer && current.resumeWanted : this.wanted(current)
  }
  private abortActive(): void { for (const pending of this.active.values()) pending.controller.abort() }
  private async run(pending: PendingAttempt): Promise<StartupReconnectResult | undefined> {
    let interrupted = false
    const currentAttempt = () => !this.disposed && !pending.controller.signal.aborted && (pending.explicit || pending.generation === this.generation)
    try {
      const result = await this.connect(pending.target, {
        explicit: pending.explicit, requested: pending.explicit || !!pending.bulk || !!pending.targetBulk,
        generation: pending.generation, signal: pending.controller.signal, mode: 'background', credentialIntent: 'preserve',
        beginAcceptance: () => {
          if (!currentAttempt()) return false
          pending.accepting = true
          return true
        },
        adopted: (targetId, handle) => {
          pending.adopted = { targetId, handle: { ...handle } }
          this.refresh()
        },
        finishAttachment: () => {
          if (!currentAttempt()) return false
          pending.finishing = true
          return true
        }
      })
      interrupted = result.interrupted === true
      const watch = this.watched.get(pending.target.id)
      // One the user took back, or stopped because its saved password was refused elsewhere (below), keeps that reason.
      if (watch && (result.connectionId || !watch.result?.cancelled && !(interrupted && watch.result?.credentialRejected))) watch.result = result
      if (result.review && (this.closing || !currentAttempt())) {
        // The close checkpoint wakes in finally, before the caller can mount a details review.
        result.review.association?.abandon(!!this.closing)
        return { interrupted: true }
      }
      const binding = credentialBinding(pending.target)
      if (result.credentialRejected && binding) {
        this.rejectedCredentials.add(binding)
        for (const [id, other] of this.watched) {
          const target = this.targets.get(id)
          if (id !== pending.target.id && target && credentialBinding(target) === binding) other.result = { failure: result.failure, credentialRejected: true }
        }
        for (const other of this.active.values()) if (other !== pending && !other.explicit && !other.accepting && credentialBinding(other.target) === binding) other.controller.abort()
        this.emitAvailability()
      }
      return result
    } catch {
      // The connection owner publishes the per-target failure. A thrown attempt must not stop unrelated targets.
    } finally {
      if (this.active.get(pending.target.id) === pending) this.active.delete(pending.target.id)
      const current = this.targets.get(pending.target.id)
      const eligibleAgain = !!current && (pending.targetBulk ? this.eligibleForTargetBulk(current) : pending.bulk ? this.eligibleForBulk(current) : this.eligible(current))
      if (!this.disposed && pending.preempted && interrupted && pending.generation === this.generation && current && eligibleAgain && !this.queue.includes(current.id)) {
        this.queue.push(current.id)
        if (pending.targetBulk) this.targetBulkQueued.add(current.id)
        else if (pending.bulk) this.bulkQueued.add(current.id)
        const order = new Map(this.targets.getSnapshot().map((target, index) => [target.id, index]))
        this.queue.sort((left, right) => order.get(left)! - order.get(right)!)
      }
      this.refresh()
    }
  }
  private emitAvailability(): void {
    const next = this.canReconnectAll()
    if (next === this.lastCanReconnectAll) return
    this.lastCanReconnectAll = next
    for (const listener of [...this.listeners]) listener()
  }
  private notifyIdle(): void {
    for (const [id, watch] of [...this.watched]) {
      if (this.active.has(id) || this.queue.includes(id)) continue
      this.watched.delete(id)
      watch.settled(id, watch.result)
    }
    if (!this.active.size) {
      for (const resolve of this.activeWaiters) resolve()
      this.activeWaiters.clear()
    }
    if (this.queue.length || this.active.size) return
    for (const resolve of this.idleWaiters) resolve()
    this.idleWaiters.clear()
  }
}
