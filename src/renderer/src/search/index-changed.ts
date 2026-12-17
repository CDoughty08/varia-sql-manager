import type { IndexChangedEvent, VariaApi } from '../../../shared/contracts'
import type { Disposable } from '../core/types'
import { isLiveConnection } from '../services/connection-availability'
import type { ConnectionService } from '../services/connections'

export interface IndexChangedListeners {
  readonly queryHints?: { indexChanged(event: IndexChangedEvent): void }
  readonly api: Pick<VariaApi, 'onIndexChanged'>
  readonly connections: Pick<ConnectionService, 'get'>
  /** BigQuery completion's hydrate records, lookup cache and jump cache (IndexCompletionService). */
  readonly completion: {
    forgetHydrated(connectionId: string, generation: number, targets: readonly { readonly project: string; readonly dataset: string; readonly name: string }[] | 'all'): void
    indexInvalidated(connectionId: string, generation: number): void
    indexAttached?(connectionId: string, generation: number): void
  }
  /** SQL Server's lookup cache (SqlLanguageService). */
  readonly sqlLanguage: {
    indexInvalidated(connectionId: string): void
    indexAttached?(connectionId: string): void
  }
  /** SQL Server's diagnostics re-runs when a cold database attaches (SqlDiagnosticsService). */
  readonly sqlDiagnostics?: {
    indexAttached(connectionId: string, generation: number, sequence: number, databases: readonly string[], truncated: boolean): void
  }
  /** Quick Fix provider's cached `language.lookup` answers (SqlQuickFixService). */
  readonly sqlQuickFixes?: {
    clearConnectionCache(connectionId: string): void
  }
  /** BigQuery free cost-hygiene analyzer's cached `language.lookup` answers. */
  readonly bigQueryCostHygiene?: {
    clearConnectionCache(connectionId: string): void
  }
  /** Search Objects' builds (ObjectSearchService). */
  readonly search: { rebuildInvalidated(connectionId: string): boolean }
}

/**
 * The renderer's side of explorer.index.changed (docs/search-index.md, Tiers: Index changes are pushed; Editor lookups
 * while a part loads; Clear, key reset and saving off). Main sends it to the main window only, whose renderer popouts and
 * dialog windows share, so each event is handled once. An event for a connection gone or reconnected since (another generation)
 * is ignored.
 * - `evicted`: the named hydrated targets are un-recorded (all of the connection's when truncated), so the next hover hydrates again.
 * - `invalidated`: the connection's lookup caches (BigQuery and SQL Server) and jump cache go, and a connection that had an
 *   index runs explorer.index again, once, as on a first connect.
 * - `attached`: clears BigQuery and SQL Server lookup caches (and jump cache) without un-recording hydrate attempts, and notifies
 *   SQL Server diagnostics so only tabs whose last pass reported an attached database cold re-run.
 */
export function listenIndexChanged(o: IndexChangedListeners): Disposable {
  const receive = (event: IndexChangedEvent) => {
    const connection = o.connections.get(event.connectionId)
    if (!connection || !isLiveConnection(connection) || connection.generation !== event.generation) return
    o.queryHints?.indexChanged(event)
    switch (event.reason) {
      case 'evicted':
        o.completion.forgetHydrated(event.connectionId, event.generation, event.truncated ? 'all' : event.targets)
        o.sqlQuickFixes?.clearConnectionCache(event.connectionId)
        o.bigQueryCostHygiene?.clearConnectionCache(event.connectionId)
        return
      case 'invalidated':
        o.completion.indexInvalidated(event.connectionId, event.generation)
        o.sqlLanguage.indexInvalidated(event.connectionId)
        o.sqlQuickFixes?.clearConnectionCache(event.connectionId)
        o.bigQueryCostHygiene?.clearConnectionCache(event.connectionId)
        o.search.rebuildInvalidated(event.connectionId)
        return
      case 'attached':
        o.completion.indexAttached?.(event.connectionId, event.generation)
        o.sqlLanguage.indexAttached?.(event.connectionId)
        o.sqlQuickFixes?.clearConnectionCache(event.connectionId)
        o.bigQueryCostHygiene?.clearConnectionCache(event.connectionId)
        o.sqlDiagnostics?.indexAttached(event.connectionId, event.generation, event.sequence, event.databases ?? [], event.truncated === true)
        return
    }
  }
  const unsubscribe = o.api.onIndexChanged(receive)
  return { dispose: unsubscribe }
}
