// Hot exit and AutoRecover for SQL Server Agent documents (AG-6g, docs/hot-exit.md › SQL Server Agent documents): what the Agent document
// services share to reopen a kept state. The state's format and its checks are in shared/agent/kept.ts.
import type { ExternalStore } from '../core/types'
import { isBigQueryConnection, isLiveConnection } from '../services/connection-availability'
import type { LiveConnection } from '../services/connections'

const isLiveSqlServer = (connection: LiveConnection): boolean => isLiveConnection(connection) && !isBigQueryConnection(connection)

/** A live connection to `targetId`, which a document reopened while its target is already connected takes at once. */
export function liveConnectionOn(connections: ExternalStore<readonly LiveConnection[]>, targetIdOf: ((connectionId: string) => string | undefined) | undefined, targetId: string | undefined): LiveConnection | undefined {
  if (!targetId || !targetIdOf) return undefined
  return connections.getSnapshot().find(connection => isLiveSqlServer(connection) && targetIdOf(connection.id) === targetId)
}

/** The live SQL Server connection for `connectionId` if it currently owns `targetId`; undefined otherwise. */
export function liveTargetConnection(
  connections: ExternalStore<readonly LiveConnection[]>,
  targetIdOf: ((connectionId: string) => string | undefined) | undefined,
  connectionId: string,
  targetId: string
): LiveConnection | undefined {
  if (!targetId || !targetIdOf || targetIdOf(connectionId) !== targetId) return undefined
  return connections.getSnapshot().find(connection => connection.id === connectionId && isLiveSqlServer(connection))
}

/** Live SQL Server connections whose server name or display name matches `server` (or the target's registered server), for explicit user rebind. */
export function matchingServerConnections(connections: readonly LiveConnection[], server: string, registeredServer?: string): LiveConnection[] {
  const wants = new Set([server, registeredServer].map(value => value?.trim().toLowerCase() ?? '').filter(Boolean))
  if (!wants.size) return []
  return connections.filter(connection =>
    isLiveSqlServer(connection)
    && (wants.has(connection.server.trim().toLowerCase())
      || (connection.options.provider !== 'bigquery' && wants.has(connection.options.server.trim().toLowerCase()))
      || (!!connection.displayName && wants.has(connection.displayName.trim().toLowerCase())))
  )
}

/** Human-readable label for a live connection in the explicit rebind popover, showing login when known. */
export function keptConnectionLabel(connection: Pick<LiveConnection, 'server' | 'displayName' | 'login'>): string {
  const name = connection.displayName && connection.displayName.trim() && connection.displayName.trim().toLowerCase() !== connection.server.trim().toLowerCase()
    ? `${connection.displayName.trim()} (${connection.server})`
    : connection.server
  return connection.login ? `${name} — ${connection.login}` : name
}
