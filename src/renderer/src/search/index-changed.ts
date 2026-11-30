import type { IndexChangedEvent, VariaApi } from '../../../shared/contracts'
import type { Disposable } from '../core/types'
import { isLiveConnection } from '../services/connection-availability'
import type { ConnectionService } from '../services/connections'

export interface IndexChangedListeners {
  readonly api: Pick<VariaApi, 'onIndexChanged'>
  readonly connections: Pick<ConnectionService, 'get'>
  /** BigQuery completion's hydrate records, lookup cache and jump cache (IndexCompletionService). */
  readonly completion: {
    forgetHydrated(connectionId: string, generation: number, targets: readonly { readonly project: string; readonly dataset: string; readonly name: string }[] | 'all'): void
    indexInvalidated(connectionId: string, generation: number): void
  }
  /** SQL Server's lookup cache (SqlLanguageService). */
  readonly sqlLanguage: { indexInvalidated(connectionId: string): void }
  /** Search Objects' builds (ObjectSearchService). */
  readonly search: { rebuildInvalidated(connectionId: string): boolean }
}

/**
 * The renderer's side of explorer.index.changed (docs/index-tiering-plan.md, Tiers: Index changes are pushed; Clear, key reset
 * and saving off). Main sends it to the main window only, whose renderer popouts and dialog windows share, so each event is
 * handled once. An event for a connection gone or reconnected since (another generation) is ignored.
 * - `evicted`: the named hydrated targets are un-recorded (all of the connection's when truncated), so the next hover hydrates again.
 * - `invalidated`: the connection's lookup caches (BigQuery and SQL Server) and jump cache go, and a connection that had an
 *   index runs explorer.index again, once, as on a first connect.
 * - `attached`: nothing yet (editor lookups, T-3c).
 */
export function listenIndexChanged(o: IndexChangedListeners): Disposable {
  const receive = (event: IndexChangedEvent) => {
    const connection = o.connections.get(event.connectionId)
    if (!connection || !isLiveConnection(connection) || connection.generation !== event.generation) return
    switch (event.reason) {
      case 'evicted':
        o.completion.forgetHydrated(event.connectionId, event.generation, event.truncated ? 'all' : event.targets)
        return
      case 'invalidated':
        o.completion.indexInvalidated(event.connectionId, event.generation)
        o.sqlLanguage.indexInvalidated(event.connectionId)
        o.search.rebuildInvalidated(event.connectionId)
        return
      case 'attached':
        return
    }
  }
  const unsubscribe = o.api.onIndexChanged(receive)
  return { dispose: unsubscribe }
}
