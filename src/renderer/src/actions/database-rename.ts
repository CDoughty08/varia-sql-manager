// D3c: what a database's rename reads of Varia's own query windows before it asks to close connections (critic A7), and what
// follows the new name once SQL Server has it. Every connection to the database's server counts, as the backend moves every
// connection to that server that was opened in the database (SqlService.DatabaseChanged): those the describe names, by the
// server's own name (another alias of one instance included), and those opened under the same server name, lost ones included.
import type { DatabaseIdentity } from '../../../shared/actions/schema'
import type { ObjectRef } from '../../../shared/explorer/refs'
import { isQueryDocument } from '../documents'
import { onUnexpectedError } from '../core/errors'
import type { ExternalStore } from '../core/types'
import type { ConnectionService, LiveConnection } from '../services/connections'
import type { DocumentService } from '../services/documents'
import type { QueryService } from '../services/queries'
import type { TargetService } from '../services/targets'

/** Query windows a rename's prompt reads the open transaction of: the rest are counted, not read. */
export const ownTabReads = 16

/** Varia's query windows in a database: how many hold a session there, and the names of those with an open transaction. */
export interface OwnTabs { readonly count: number; readonly withTransactions: readonly string[] }
export interface DatabaseRenameHooks {
  tableRenamed?(connectionId: string, table: ObjectRef, newName: string): void
  /** Recheck the actual sessions after a database action may have dropped connections, including a partial failure. */
  recheckSessions(connectionId: string, database: string, connections?: readonly string[], transactionTabs?: readonly string[]): void
  /** The query windows with a session in the database, through any connection to the connection's server (`connections`: the describe's). */
  tabs(connectionId: string, database: string, connections?: readonly string[]): Promise<OwnTabs>
  /**
   * SQL Server renamed the database: query windows, the connections opened in it (their home database, as the backend's
   * DatabaseChanged moves them) and Database Properties documents on that server follow the new name; `identity` is the database's
   * under it, from the rename's reply.
   */
  renamed(connectionId: string, database: string, newName: string, connections?: readonly string[], identity?: DatabaseIdentity): void
}
export interface DatabaseRenameHookOptions {
  readonly documents: Pick<DocumentService, 'getSnapshot'> & Partial<Pick<DocumentService, 'updateMultiTarget'>>
  readonly queries: Pick<QueryService, 'getSnapshot' | 'transactionState' | 'inspectTransaction'>
  readonly connections: ExternalStore<readonly LiveConnection[]> & Pick<ConnectionService, 'rehome'>
  readonly targets: Pick<TargetService, 'changeDatabase'>
  readonly followers?: readonly {
    databaseRenamed(connections: ReadonlySet<string>, database: string, newName: string): void
    tableRenamed?(connections: ReadonlySet<string>, table: ObjectRef, newName: string): void
  }[]
  readonly properties: { databaseRenamed(connectionId: string, database: string, newName: string, connections?: readonly string[], identity?: DatabaseIdentity): void }
}

const serverKey = (server: string) => server.trim().toLowerCase()

export function databaseRenameHooks(options: DatabaseRenameHookOptions): DatabaseRenameHooks {
  /** The connections to the connection's server, lost ones included: a Reconnect moves their windows to a new connection. */
  const sameServer = (connectionId: string, named: readonly string[]): ReadonlySet<string> => {
    const connections = options.connections.getSnapshot()
    const origin = connections.find(connection => connection.id === connectionId)
    const server = origin?.providerId === 'bigquery' ? undefined : origin?.server
    const spelled = server === undefined
      ? [connectionId]
      : connections.filter(connection => connection.providerId !== 'bigquery' && serverKey(connection.server) === serverKey(server)).map(connection => connection.id)
    const bigQueryIds = new Set(connections.filter(connection => connection.providerId === 'bigquery').map(connection => connection.id))
    return new Set([...spelled, ...named.filter(id => !bigQueryIds.has(id))])
  }
  const queriesIn = (connectionId: string, database: string, named: readonly string[]) => {
    const ids = sameServer(connectionId, named)
    return options.documents.getSnapshot().documents.filter(document => {
      if (!isQueryDocument(document)) return false
      if (document.multiMode) {
        return (document.multiTargets ?? []).some(target => target.provider === 'sqlserver' && target.connectionId !== undefined && ids.has(target.connectionId) && target.database === database)
      }
      return document.connectionId !== undefined && ids.has(document.connectionId) && document.database === database
    })
  }
  return {
    recheckSessions(connectionId, database, connections = [], transactionTabs = []) {
      const snapshot = options.queries.getSnapshot()
      // Collect the tabs before a rename moves them. A multi-server run owns no persistent tab session.
      const ids = sameServer(connectionId, connections)
      const identified = new Set(transactionTabs)
      for (const tab of options.documents.getSnapshot().documents) {
        if (!isQueryDocument(tab) || !tab.connectionId) continue
        const state = snapshot[tab.id]
        // Delete also names sessions holding a cross-database transaction. The selector can differ from the last run.
        if (!identified.has(tab.id) && (!ids.has(tab.connectionId) || (tab.database !== database && state?.summary?.database !== database))) continue
        if (tab.multiMode || !state?.session || state.running || state.session.connectionId !== tab.connectionId) continue
        void options.queries.inspectTransaction(tab.id, 'databaseAction').catch(onUnexpectedError)
      }
    },
    async tabs(connectionId, database, connections = []) {
      const queries = options.queries.getSnapshot(), ids = sameServer(connectionId, connections)
      const inDatabase = queriesIn(connectionId, database, connections)
      const activeTabs = inDatabase.filter(document => {
        const state = queries[document.id]
        if (document.multiMode) {
          const runningIds = state?.running?.connectionIds
          return !!runningIds && (document.multiTargets ?? []).some(target =>
            target.provider === 'sqlserver' && target.connectionId !== undefined && ids.has(target.connectionId) && target.database === database && runningIds.includes(target.connectionId))
        }
        // A single-server window with no session (never run, closed or lost) is no one's connection to close.
        return !!(state?.session || state?.running)
      })
      const found = await Promise.all(activeTabs.slice(0, ownTabReads).map(async tab => {
        // Running multi-server tabs hold an active ephemeral session/transaction directly; do not call single-server transactionState().
        if (tab.multiMode) return [tab.name]
        try { const state = await options.queries.transactionState(tab.id); return state.transactions > 0 || state.unchecked ? [tab.name] : [] } catch { return [tab.name] }
      }))
      return { count: activeTabs.length, withTransactions: found.flat() }
    },
    tableRenamed(connectionId, table, newName) {
      const ids = sameServer(connectionId, [])
      for (const follower of options.followers ?? []) follower.tableRenamed?.(ids, table, newName)
    },
    renamed(connectionId, database, newName, connections = [], identity) {
      const ids = sameServer(connectionId, connections)
      for (const document of queriesIn(connectionId, database, connections)) {
        if (document.multiMode) {
          options.documents.updateMultiTarget?.(
            document.id,
            target => target.provider === 'sqlserver' && target.connectionId !== undefined && ids.has(target.connectionId) && target.database === database,
            { database: newName }
          )
        } else {
          options.targets.changeDatabase(document.id, newName)
        }
      }
      // New Query on the server node opens in the connection's home, which must not name a database that is gone.
      options.connections.rehome(ids, database, newName)
      options.properties.databaseRenamed(connectionId, database, newName, connections, identity)
      for (const follower of options.followers ?? []) follower.databaseRenamed(ids, database, newName)
    }
  }
}
