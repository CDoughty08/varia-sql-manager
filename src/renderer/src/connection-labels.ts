import type { ConnectionInfo } from '../../shared/contracts'
import { displayText } from '../../shared/explorer/refs'
import { splitBytes } from './bigquery-connect-form'
import { isBigQueryConnection } from './services/connection-availability'
import type { LiveConnection } from './services/connections'

type Connection = ConnectionInfo & { readonly options?: LiveConnection['options'] }
export interface ConnectionLabel {
  readonly shortLabel: string
  readonly label: string
  /** The part a SQL Server row can show separately below its name. */
  readonly sqlIdentity?: string
  readonly sharedAlias?: boolean
  readonly detail?: string
}

const shortName = (connection: Connection) => connection.displayName || connection.server
const fullName = (connection: Connection) => connection.displayName ? `${connection.displayName} (${connection.server})` : connection.server
const displayKey = (text: string) => displayText(text).toLowerCase()
const login = (connection: Connection) => connection.login || (connection.options?.provider !== 'bigquery' && connection.options?.username) || ''

function billingLimit(bytes?: number): string {
  if (!bytes) return 'Use Options'
  const { amount, unit } = splitBytes(bytes)
  return `${amount} ${unit}`
}

/** Display only. Group by the name the user sees and keep every selection keyed by its connection ID. */
export function connectionLabels(connections: readonly Connection[]): ReadonlyMap<string, ConnectionLabel> {
  const groups = new Map<string, Connection[]>()
  for (const connection of connections) {
    const key = displayKey(shortName(connection))
    const group = groups.get(key)
    if (group) group.push(connection)
    else groups.set(key, [connection])
  }
  const labels = new Map<string, ConnectionLabel>(), taken = new Set<string>()
  for (const group of groups.values()) {
    const hosts = new Map(group.map(item => [item.id, displayKey(item.server)]))
    const differentHosts = new Set(hosts.values()).size > 1
    for (const connection of group) {
      const bigQuery = isBigQueryConnection(connection), options = connection.options?.provider === 'bigquery' ? connection.options : undefined
      const sameHost = differentHosts ? group.filter(item => hosts.get(item.id) === hosts.get(connection.id)) : group
      const peers = sameHost.filter(item => isBigQueryConnection(item) === bigQuery)
      const qualifiers: string[] = []
      if (sameHost.length !== peers.length) qualifiers.push(bigQuery ? 'BigQuery' : 'SQL Server')
      if (peers.length > 1) {
        if (bigQuery) {
          const differs = (field: 'maximumBytesBilled' | 'location' | 'impersonateServiceAccount') =>
            peers.some(item => (item.options?.provider === 'bigquery' ? item.options[field] : undefined) !== options?.[field])
          if (differs('maximumBytesBilled')) qualifiers.push(billingLimit(options?.maximumBytesBilled))
          if (differs('location')) qualifiers.push(options?.location || 'Auto location')
          if (differs('impersonateServiceAccount')) qualifiers.push(options?.impersonateServiceAccount || 'No impersonation')
          if (peers.some(item => login(item) !== login(connection))) qualifiers.push(login(connection) || 'Unknown login')
          if (peers.some(item => item.database !== connection.database)) qualifiers.push(connection.database || 'No dataset')
        } else {
          if (login(connection)) qualifiers.push(login(connection))
          if (peers.some(item => item !== connection && login(item) === login(connection))) qualifiers.push(connection.database || 'Default database')
        }
      }
      const suffix = qualifiers.length ? ` (${qualifiers.join(', ')})` : ''
      const short = displayText((differentHosts ? fullName(connection) : shortName(connection)) + suffix)
      const full = displayText(fullName(connection) + suffix)
      // A supplied name can itself look like a qualified name. Keep both picker forms distinct.
      let extra = ''
      for (let n = 2; taken.has(short + extra) || taken.has(full + extra); n++) extra = ` #${n}`
      taken.add(short + extra)
      taken.add(full + extra)
      const detail = bigQuery && [
        `Maximum Bytes Billed: ${billingLimit(options?.maximumBytesBilled)}`,
        options?.location && `Location: ${options.location}`,
        options?.impersonateServiceAccount && `Impersonated account: ${options.impersonateServiceAccount}`
      ].filter(Boolean).join(' · ')
      const sqlIdentity = !bigQuery && peers.length > 1 && displayText((qualifiers.join(', ') + extra).trim())
      labels.set(connection.id, {
        shortLabel: short + extra, label: full + extra,
        ...sqlIdentity ? { sqlIdentity, sharedAlias: differentHosts } : {},
        ...detail ? { detail: displayText(detail) } : {}
      })
    }
  }
  return labels
}
