import { targetServerName, type ConnectionTarget } from '../../shared/connection-targets'
import type { QueryDocument } from './documents'
import type { LiveConnection } from './services/connections'
import { connectionLabels } from './connection-labels'

// Each tab subscribes to its own label. Share the grouping work for each immutable service snapshot.
const snapshots = new WeakMap<readonly LiveConnection[], ReturnType<typeof connectionLabels>>()
export function queryConnectionLabels(list: readonly LiveConnection[]) {
  const cached = snapshots.get(list)
  if (cached) return cached
  const labels = connectionLabels(list)
  snapshots.set(list, labels)
  return labels
}

/** Remembered metadata is presentation only. A live handle must still be attached to this document. */
export function queryConnectionPresentation(document: Pick<QueryDocument, 'targetId' | 'lastServer'>, connection?: LiveConnection, target?: ConnectionTarget, list?: readonly LiveConnection[]) {
  const remembered = target?.id === document.targetId ? target : undefined
  const server = (remembered ? targetServerName(remembered.options) : undefined) ?? connection?.server ?? document.lastServer
  const displayName = remembered ? remembered.details.displayName : connection?.displayName
  const lifecycle = remembered?.lifecycle
  const disconnected = !connection || !!connection.lost || !!lifecycle && (!(lifecycle.state === 'connected' || lifecycle.state === 'disconnecting') || lifecycle.handle.id !== connection.id || lifecycle.handle.generation !== connection.generation)
  const current = document.targetId ? list?.find(item => item.targetId === document.targetId) : connection
  const name = list && current && server === current.server && displayName === current.displayName
    ? queryConnectionLabels(list).get(current.id) : undefined
  return {
    server, displayName, disconnected,
    shortLabel: name?.shortLabel ?? (displayName || server),
    environment: remembered ? remembered.details.environment : connection?.options.environment,
    color: remembered ? remembered.details.color : connection?.color,
    label: server ? `${name?.label ?? (displayName ? `${displayName} (${server})` : server)}${disconnected ? ' Disconnected' : ''}` : 'Disconnected'
  }
}
