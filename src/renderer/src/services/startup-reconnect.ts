import { shouldAutoReconnect, targetUsesPassword, type BackendConnectionHandle, type ConnectionTarget } from '../../../shared/connection-targets'
import type { ApiResult } from '../../../shared/contracts'
import type { Disposable } from '../core/types'
import type { OpenedConnection } from './connection-opening'
import type { ConnectionTargetService } from './connection-targets'

export interface StartupReconnectAttempt {
  readonly explicit: boolean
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
  private readonly active = new Map<string, PendingAttempt>()
  private readonly rejectedCredentials = new Set<string>()
  private readonly idleWaiters = new Set<() => void>()
  private readonly activeWaiters = new Set<() => void>()
  private readonly unsubscribe: () => void
  private manual = 0
  private closing = 0
  private disposed = false

  constructor(private readonly targets: Registry, private readonly connect: StartupReconnect, private readonly globalDefault: () => boolean = () => true, private readonly canStart: () => boolean = () => true) {
    this.unsubscribe = targets.subscribe(() => this.refresh())
  }

  /** Restored targets must already be registered and presented as disconnected before starting the one pass. */
  start(generation: number): boolean {
    if (this.disposed || !Number.isSafeInteger(generation) || generation < 0 || generation <= this.generation) return false
    this.generation = generation
    for (const pending of this.active.values()) if (!pending.explicit || pending.generation !== generation) pending.controller.abort()
    this.queue = this.targets.getSnapshot().filter(target => this.eligible(target)).map(target => target.id)
    this.refresh()
    return true
  }

  /** Foreground connects pause startup work. A close checkpoint also stops new explicit reconnects while draining. */
  beginManual(closing = false): Disposable {
    if (this.disposed) return { dispose() {} }
    this.manual++
    if (closing) this.closing++
    for (const pending of this.active.values()) if ((closing || !pending.explicit) && !pending.accepting && !pending.controller.signal.aborted) {
      pending.preempted = !pending.explicit
      pending.controller.abort()
    }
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
    this.cancel(targetId)
    if (!target.expectedPrincipal || (targetUsesPassword(target.options) && !target.credential)
      || ['credentials-required', 'sign-in-required', 'secret-storage-unavailable', 'identity-changed'].includes(target.lifecycle.reason ?? '')) return { status: 'prompt' }
    const foreground = this.beginManual()
    const pending: PendingAttempt = { explicit: true, target, generation, controller: new AbortController(), preempted: false, accepting: false }
    this.active.set(targetId, pending)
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
    this.queue = this.queue.filter(id => id !== targetId)
    for (const pending of this.active.values()) if (pending.target.id === targetId || pending.adopted?.targetId === targetId) {
      pending.preempted = false
      pending.controller.abort()
    }
    this.notifyIdle()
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
        if (!canonical?.inExplorer || !canonical.resumeWanted || state?.state !== 'connected' || state.handle.id !== handle.id || state.handle.generation !== handle.generation
          || targetId !== id && !source?.inExplorer) pending.controller.abort()
        continue
      }
      const current = this.targets.get(id)
      if (!current || !(pending.explicit ? current.inExplorer && current.resumeWanted : this.wanted(current))
        || credentialBinding(current) !== credentialBinding(pending.target)) pending.controller.abort()
    }
    this.queue = this.queue.filter(id => { const target = this.targets.get(id); return !!target && this.eligible(target) })
    while (!this.manual && this.canStart() && this.active.size < 2 && this.queue.length) {
      const next = this.queue.findIndex(id => !this.active.has(id))
      if (next < 0) break
      const target = this.targets.get(this.queue.splice(next, 1)[0])
      if (!target || !this.eligible(target)) continue
      const pending: PendingAttempt = { explicit: false, target, generation: this.generation, controller: new AbortController(), preempted: false, accepting: false }
      this.active.set(target.id, pending)
      void this.run(pending)
    }
    this.notifyIdle()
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
    this.queue = []
    this.abortActive()
    // Disposal must not wait for a provider that is still observing cancellation.
    for (const resolve of this.idleWaiters) resolve()
    this.idleWaiters.clear()
    for (const resolve of this.activeWaiters) resolve()
    this.activeWaiters.clear()
  }

  private wanted(target: ConnectionTarget): boolean { return shouldAutoReconnect(target, this.globalDefault()) }
  private eligible(target: ConnectionTarget): boolean {
    const binding = credentialBinding(target)
    // Main refuses a background open without the previous account (an unsealed session file drops it), so do not try one.
    return this.wanted(target) && !!target.expectedPrincipal && (!binding || !this.rejectedCredentials.has(binding)) && ['disconnected', 'lost'].includes(target.lifecycle.state)
  }
  private abortActive(): void { for (const pending of this.active.values()) pending.controller.abort() }
  private async run(pending: PendingAttempt): Promise<StartupReconnectResult | undefined> {
    let interrupted = false
    const currentAttempt = () => !this.disposed && !pending.controller.signal.aborted && (pending.explicit || pending.generation === this.generation)
    try {
      const result = await this.connect(pending.target, {
        explicit: pending.explicit,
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
      if (result.review && (this.closing || !currentAttempt())) {
        // The close checkpoint wakes in finally, before the caller can mount a details review.
        result.review.association?.abandon(!!this.closing)
        return { interrupted: true }
      }
      const binding = credentialBinding(pending.target)
      if (result.credentialRejected && binding) {
        this.rejectedCredentials.add(binding)
        for (const other of this.active.values()) if (other !== pending && !other.explicit && !other.accepting && credentialBinding(other.target) === binding) other.controller.abort()
      }
      return result
    } catch {
      // The connection owner publishes the per-target failure. A thrown attempt must not stop unrelated targets.
    } finally {
      if (this.active.get(pending.target.id) === pending) this.active.delete(pending.target.id)
      const current = this.targets.get(pending.target.id)
      if (!this.disposed && pending.preempted && interrupted && pending.generation === this.generation && current && this.eligible(current) && !this.queue.includes(current.id)) {
        this.queue.push(current.id)
        const order = new Map(this.targets.getSnapshot().map((target, index) => [target.id, index]))
        this.queue.sort((left, right) => order.get(left)! - order.get(right)!)
      }
      this.refresh()
    }
  }
  private notifyIdle(): void {
    if (!this.active.size) {
      for (const resolve of this.activeWaiters) resolve()
      this.activeWaiters.clear()
    }
    if (this.queue.length || this.active.size) return
    for (const resolve of this.idleWaiters) resolve()
    this.idleWaiters.clear()
  }
}
