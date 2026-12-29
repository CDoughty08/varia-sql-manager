// Hot exit and AutoRecover for SQL Server Agent documents (AG-6g, docs/hot-exit.md › SQL Server Agent documents): what the Agent document
// services share to reopen a kept state. The state's format and its checks are in shared/agent/kept.ts.
import { isBigQueryTarget, type ConnectionTargetOptions } from '../../../shared/connection-targets'
import type { ExternalStore } from '../core/types'
import type { QueryDocument } from '../documents'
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

const same = (left: string | undefined, right: string) => !!left && left.trim().toLowerCase() === right

const connectsTo = (connection: LiveConnection, wanted: string) => same(connection.server, wanted) || (connection.options.provider !== 'bigquery' && same(connection.options.server, wanted))

/** Live SQL Server connections to `name`, for the user to choose from: by the server they connect to, and by their own name
 *  only where `name` may be one (`label`), which proves nothing about the server. */
export function matchingServerConnections(connections: readonly LiveConnection[], name: string, label = false): LiveConnection[] {
  const wanted = name.trim().toLowerCase()
  if (!wanted) return []
  return connections.filter(connection => isLiveSqlServer(connection)
    && (connectsTo(connection, wanted) || (label && same(connection.displayName, wanted))))
}

/** The connections a kept document's chip offers. `known`: each is to the server the document names, not only called the same. */
export interface KeptCandidates {
  readonly connections: readonly LiveConnection[]
  readonly known: boolean
}
export const noCandidates: KeptCandidates = Object.freeze({ connections: Object.freeze([]), known: true })

/**
 * What the chip of a kept document that waits for its server offers. Its target names the server. A copy of an older version has
 * no target, and what an Agent document calls its server may be the name its connection was given; a table design holds the server.
 */
export function keptCandidates(
  workbench: {
    readonly targets?: { targetForConnection(id: string): string | undefined }
    readonly documents?: { get(id: string): Pick<QueryDocument, 'targetId' | 'kind'> | undefined }
    readonly connectionTargets?: { get(id: string): { readonly options: ConnectionTargetOptions } | undefined }
  } | null | undefined,
  connections: readonly LiveConnection[],
  server: string,
  documentId: string
): KeptCandidates {
  const targets = workbench?.targets
  if (!targets) return noCandidates
  const document = workbench.documents?.get(documentId)
  const options = document?.targetId ? workbench.connectionTargets?.get(document.targetId)?.options : undefined
  const registered = options && !isBigQueryTarget(options) ? options.server : undefined
  const address = registered ?? server, label = registered === undefined && document?.kind !== 'tableDesigner'
  const offered = matchingServerConnections(connections, address, label).filter(connection => !!targets.targetForConnection(connection.id))
  return { connections: offered, known: !label || offered.every(connection => connectsTo(connection, address.trim().toLowerCase())) }
}

/** Human-readable label for a live connection in the explicit rebind popover, showing login when known. */
export function keptConnectionLabel(connection: Pick<LiveConnection, 'server' | 'displayName' | 'login'>): string {
  const name = connection.displayName && connection.displayName.trim() && connection.displayName.trim().toLowerCase() !== connection.server.trim().toLowerCase()
    ? `${connection.displayName.trim()} (${connection.server})`
    : connection.server
  return connection.login ? `${name} — ${connection.login}` : name
}

const encryption = { mandatory: 'Mandatory', optional: 'Optional', strict: 'Strict' } as const
/** What tells connections with one label apart, most telling first. */
const settingLabels: readonly ((connection: LiveConnection) => string)[] = [
  connection => `database ${connection.database}`,
  connection => connection.options.provider === 'bigquery' ? '' : `encryption ${encryption[connection.options.encrypt ?? 'mandatory']}`,
  connection => connection.options.provider === 'bigquery' ? '' : connection.options.trustServerCertificate ? 'trusts the server certificate' : 'checks the server certificate'
]
/** The labels of several connections: equal ones also say the settings they differ in, and are numbered if none of those do. */
export function keptConnectionLabels(connections: readonly LiveConnection[]): string[] {
  const plain = connections.map(keptConnectionLabel)
  const full = connections.map((connection, index) => {
    const alike = connections.filter((_other, at) => plain[at] === plain[index])
    const differs = settingLabels.filter(label => new Set(alike.map(label)).size > 1).map(label => label(connection))
    return [plain[index], ...differs].join(', ')
  })
  return full.map((label, index) => full.indexOf(label) === full.lastIndexOf(label) ? label : `${label} (${full.slice(0, index + 1).filter(other => other === label).length})`)
}
