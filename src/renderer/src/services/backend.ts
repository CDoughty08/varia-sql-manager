import type { BackendState, VariaApi } from '../../../shared/contracts'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import type { ConnectionService, LiveConnection } from './connections'
import { isLiveConnection } from './connection-availability'

/** Losses the user has not dismissed yet, added up until every connection they took is live again or gone from Object
 *  Explorer (`recovered`). `unexpected` when any of them was not a manual restart. */
export interface BackendNotice { readonly unexpected: boolean; readonly connections: number; readonly queries: number; readonly details?: string; readonly recovered?: true }
export interface BackendSnapshot { readonly state: BackendState; readonly notice?: BackendNotice }
type BackendApi = Pick<VariaApi, 'getBackendState' | 'onBackendState' | 'restartBackend'>

/** The oldest generation whose connections still work in `state`; `restarting` names the generation that ended. */
export function liveGeneration(state: BackendState): number {
  switch (state.status) {
    case 'starting': case 'ready': case 'unresponsive': return state.generation
    case 'restarting': return state.generation + 1
    case 'failed': return state.lost ? state.lost.generation + 1 : 0
    case 'stopped': return 0
  }
}

/** How serious a state is, the same in the status bar, its dot and its notice: a backend that does not answer may still
 *  recover by itself, one that is not running cannot serve anything. */
export function backendSeverity(state: BackendState): 'warning' | 'error' | undefined {
  return state.status === 'ready' || state.status === 'starting' ? undefined : state.status === 'unresponsive' ? 'warning' : 'error'
}

/** The backend's state as main reports it, which also decides which connections are lost. */
export class BackendStateService extends SnapshotStore<BackendSnapshot> implements Disposable {
  private disposed = false
  /** The newest generation whose loss has been counted, so a state seen twice is counted once. */
  private counted = 0
  /** Targets of the noticed losses that are not live again yet. */
  private readonly lost = new Set<string>()
  /** Targets the next loss can take: those holding a connection, or whose connection was marked lost before the loss itself arrived. */
  private held: ReadonlySet<string> = new Set()
  private readonly unsubscribe: () => void
  private readonly stopFollowing: () => void
  constructor(private readonly api: BackendApi, private readonly connections: Pick<ConnectionService, 'markLostBefore' | 'getSnapshot' | 'subscribe'>) {
    super({ state: { status: 'starting', generation: 0 } })
    this.held = this.holding()
    this.stopFollowing = connections.subscribe(() => { this.held = this.holding(this.held); this.followLost() })
    // Main pushes every state after answering the request below, so applying both in arrival order keeps the latest.
    this.unsubscribe = api.onBackendState(state => this.receive(state))
    void api.getBackendState().then(result => { if (result.ok) this.receive(result.value) }, () => {})
  }
  receive(state: BackendState): void {
    if (this.disposed) return
    const lost = state.status === 'restarting' || state.status === 'failed' ? state.lost : undefined
    let notice = this.getSnapshot().notice, noticed = false
    if (lost && lost.generation > this.counted) {
      this.counted = lost.generation
      // A reload replaced the page that owned those connections, and a manual restart that closed nothing needs no note.
      if (lost.reason !== 'reload' && (lost.reason !== 'manual' || lost.connections > 0 || lost.queries > 0)) {
        noticed = true
        // One whose connections are all back is settled: the next loss is news of its own.
        const waiting = notice?.recovered ? undefined : notice
        const details = (state.status === 'restarting' || state.status === 'failed' ? state.details : undefined) ?? waiting?.details
        notice = {
          unexpected: !!waiting?.unexpected || lost.reason !== 'manual',
          connections: (waiting?.connections ?? 0) + lost.connections,
          queries: (waiting?.queries ?? 0) + lost.queries,
          ...(details ? { details } : {})
        }
      }
    } else if (notice) {
      // Late stderr lines can complete after the initial loss state (or after the next generation starts/recovers).
      const updated = (state.status === 'restarting' || state.status === 'failed') && state.lost?.generation === this.counted
        ? state.details
        : (state.status === 'starting' || state.status === 'ready') && state.lastLoss?.generation === this.counted
          ? state.lastLoss.details
          : undefined
      if (updated && updated !== notice.details) notice = { ...notice, details: updated }
    }
    this.connections.markLostBefore(liveGeneration(state))
    // Added to those an earlier loss still waits for, as the notice adds the losses up. One that was offline before this
    // loss is not its own: its notice was dismissed, or it went for another reason.
    if (noticed) for (const connection of this.connections.getSnapshot()) {
      const id = connection.targetId ?? connection.id
      if (this.held.has(id) && connection.inExplorer !== false && (connection.lifecycle ? connection.lifecycle.state === 'lost' : connection.lost)) this.lost.add(id)
    }
    this.held = this.holding()
    this.publish({ state, notice })
  }
  /** Targets that hold a connection, and those of `before` whose connection only a backend loss has ended since. */
  private holding(before?: ReadonlySet<string>): ReadonlySet<string> {
    const holds = (connection: LiveConnection) => {
      const { lifecycle } = connection
      if (lifecycle ? lifecycle.state === 'connected' || lifecycle.state === 'disconnecting' : !connection.lost) return true
      return !!before?.has(connection.targetId ?? connection.id) && (!lifecycle || lifecycle.state === 'lost' && lifecycle.reason === 'backend-lost')
    }
    return new Set(this.connections.getSnapshot().filter(holds).map(connection => connection.targetId ?? connection.id))
  }
  /** A failed or running reconnect leaves its target waiting: only a live connection, or its removal, settles it. */
  private followLost(): void {
    const { state, notice } = this.getSnapshot()
    if (!notice || !this.lost.size) return
    const connections = this.connections.getSnapshot()
    for (const id of this.lost) {
      const connection = connections.find(value => (value.targetId ?? value.id) === id)
      if (!connection || connection.inExplorer === false || isLiveConnection(connection)) this.lost.delete(id)
    }
    if (!this.lost.size) this.publish({ state, notice: { ...notice, recovered: true } })
  }
  dismiss(): void {
    this.lost.clear()
    if (this.getSnapshot().notice) this.publish({ state: this.getSnapshot().state })
  }
  /** Resolves to whether the backend restarted (the user can cancel main's confirmation). */
  async restart(): Promise<boolean> {
    const result = await this.api.restartBackend()
    if (!result.ok) throw new Error(result.error)
    return result.value
  }
  dispose(): void { this.disposed = true; this.unsubscribe(); this.stopFollowing(); this.clearListeners() }
}
