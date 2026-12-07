import type { ApiResult, DatabaseInfo, VariaApi } from '../../../shared/contracts'
import { onUnexpectedError } from '../core/errors'
import type { EventBus } from '../core/events'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import type { LiveConnection } from './connections'
import { isLiveConnection } from './connection-availability'

export type DatabaseLists = ReadonlyMap<string, readonly DatabaseInfo[]>
const none: readonly DatabaseInfo[] = []

function abortError(): Error {
  const error = new Error('Aborted.')
  error.name = 'AbortError'
  return error
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) }
    )
  })
}

interface LoadCycle {
  rerun: boolean
  done: Promise<void>
  lastResult?: ApiResult<DatabaseInfo[]>
  lastError?: unknown
}

/**
 * The databases each connected server lets the login open (`databases.list`), for the toolbar's database picker and
 * Change Database. A list loads when its connection is added and again when Object Explorer refreshes the server or a
 * databases folder; a failed load keeps the previous list, and lost or removed connections drop theirs.
 */
export class DatabaseListService extends SnapshotStore<DatabaseLists> implements Disposable {
  /** Connections with a load cycle in flight; `rerun` is true when another load was asked for meanwhile. */
  private readonly loading = new Map<string, LoadCycle>()
  private readonly subscriptions: (() => void)[]
  private disposed = false

  constructor(private readonly api: Pick<VariaApi, 'databases'>, private readonly connections: ExternalStore<readonly LiveConnection[]>, events: Pick<EventBus, 'subscribe'>) {
    super(new Map())
    const subscription = events.subscribe(event => {
      if (event.type === 'explorer.refreshed' && event.scope !== 'other') void this.reload(event.connectionId)
    })
    this.subscriptions = [connections.subscribe(() => this.sync()), () => subscription.dispose()]
    this.sync()
  }

  get(connectionId: string): readonly DatabaseInfo[] { return this.getSnapshot().get(connectionId) ?? none }

  /**
   * Returns a live connection's cached list immediately when present; otherwise awaits the active load cycle
   * (including any queued refresh rerun, or starts one) while honouring `signal` and live-connection state.
   */
  async ensure(connectionId: string, signal?: AbortSignal): Promise<readonly DatabaseInfo[]> {
    if (signal?.aborted) throw abortError()
    if (!this.live(connectionId)) throw new Error('The connection is no longer available.')
    const cached = this.getSnapshot().get(connectionId)
    if (cached !== undefined) return cached
    if (!this.loading.has(connectionId)) void this.reload(connectionId)
    const active = this.loading.get(connectionId)
    if (!active) return this.getSnapshot().get(connectionId) ?? none
    await raceAbort(active.done, signal)
    if (signal?.aborted) throw abortError()
    if (this.disposed || !this.live(connectionId)) throw new Error('The connection is no longer available.')
    const loaded = this.getSnapshot().get(connectionId)
    if (loaded !== undefined) return loaded
    if (active.lastError !== undefined) throw active.lastError
    if (active.lastResult && !active.lastResult.ok) throw new Error(active.lastResult.error)
    return none
  }

  /** Loads a connection's list. One load runs at a time per connection; asking again meanwhile loads once more after it. */
  async reload(connectionId: string): Promise<void> {
    if (!this.live(connectionId)) return
    const existing = this.loading.get(connectionId)
    if (existing) { existing.rerun = true; return }
    const cycle: LoadCycle = { rerun: false, done: Promise.resolve() }
    this.loading.set(connectionId, cycle)
    const done = this.runReload(connectionId, cycle)
    cycle.done = done
    return done
  }

  private async runReload(connectionId: string, cycle: LoadCycle): Promise<void> {
    try {
      for (;;) {
        let result: ApiResult<DatabaseInfo[]> | undefined
        try {
          result = await this.startFetch(connectionId)
          cycle.lastResult = result
          cycle.lastError = undefined
        } catch (error) {
          onUnexpectedError(error)
          result = undefined
          cycle.lastResult = undefined
          cycle.lastError = error
        }
        if (this.disposed || !this.live(connectionId)) return
        if (result?.ok) this.set(connectionId, result.value)
        if (!cycle.rerun) return
        cycle.rerun = false
      }
    } finally { this.loading.delete(connectionId) }
  }

  private startFetch(connectionId: string): Promise<ApiResult<DatabaseInfo[]>> {
    try { return this.api.databases(connectionId) } catch (error) { return Promise.reject(error) }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.subscriptions.forEach(unsubscribe => unsubscribe())
    this.clearListeners()
  }

  private live(connectionId: string): boolean { return !this.disposed && this.connections.getSnapshot().some(connection => connection.id === connectionId && isLiveConnection(connection)) }

  private sync(): void {
    if (this.disposed) return
    const connections = this.connections.getSnapshot(), live = new Set(connections.filter(isLiveConnection).map(connection => connection.id))
    // Disconnect can fail. Keep this handle's cache for rollback while admission still refuses new loads.
    const retained = new Set(connections.filter(connection => isLiveConnection(connection) || !connection.lost && connection.lifecycle?.state === 'disconnecting'
      && connection.lifecycle.handle.id === connection.id && connection.lifecycle.handle.generation === connection.generation).map(connection => connection.id))
    const lists = this.getSnapshot()
    const dropped = [...lists.keys()].filter(id => !retained.has(id))
    if (dropped.length) { const next = new Map(lists); dropped.forEach(id => next.delete(id)); this.publish(next) }
    for (const id of live) if (!lists.has(id) && !this.loading.has(id)) void this.reload(id)
  }

  private set(connectionId: string, databases: readonly DatabaseInfo[]): void {
    const next = new Map(this.getSnapshot())
    next.set(connectionId, databases)
    this.publish(next)
  }
}
