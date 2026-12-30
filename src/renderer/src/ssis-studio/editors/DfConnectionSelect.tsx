import { formatDfConnectionManagerId } from '../../../../shared/ssis-studio/editor-codecs'
import type { SsisConnectionManagerView } from '../../../../shared/ssis-studio/connections'

/** The connection of a Data Flow component, as its configuration keeps it. */
export interface DfConnectionRef {
  readonly connectionManagerRef: string
  readonly connectionManagerId?: string
}

const fullRefOf = (connection: SsisConnectionManagerView) => `${connection.scope === 'project' ? 'Project' : 'Package'}.ConnectionManagers[${connection.name}]`

export function findDfConnection({ connectionManagerRef, connectionManagerId }: DfConnectionRef, connections: readonly SsisConnectionManagerView[]): SsisConnectionManagerView | undefined {
  const ref = connectionManagerRef.trim().toLowerCase(), id = (connectionManagerId ?? '').trim().toLowerCase()
  if (!ref && !id) return undefined
  return connections.find(c => (ref && [fullRefOf(c), c.name, c.dtsId].some(name => name.toLowerCase() === ref))
    || (id && [formatDfConnectionManagerId(c), c.dtsId].some(name => name.toLowerCase() === id)))
}

export interface DfConnectionSelectProps {
  readonly ariaLabel: string
  readonly emptyText: string
  readonly connections: readonly SsisConnectionManagerView[]
  /** Those of a kind the component takes. */
  readonly offered: readonly SsisConnectionManagerView[]
  /** What the component itself has. It stays in the list, whatever its kind and whatever is chosen meanwhile. */
  readonly stored: DfConnectionRef
  readonly value: DfConnectionRef
  readonly onChange: (next: DfConnectionRef) => void
}

export default function DfConnectionSelect({ ariaLabel, emptyText, connections, offered, stored, value, onChange }: DfConnectionSelectProps) {
  const optionOf = (item: DfConnectionRef) => {
    const connection = findDfConnection(item, connections)
    return { connection, ref: connection ? fullRefOf(connection) : item.connectionManagerRef || item.connectionManagerId || '' }
  }
  const kept = optionOf(stored)
  return <select
    className="ui-field"
    aria-label={ariaLabel}
    value={optionOf(value).ref}
    onChange={event => {
      const ref = event.target.value
      if (ref === kept.ref) {
        onChange({ connectionManagerRef: stored.connectionManagerRef, connectionManagerId: stored.connectionManagerId })
        return
      }
      const connection = connections.find(c => fullRefOf(c) === ref)
      onChange({ connectionManagerRef: ref, connectionManagerId: connection && formatDfConnectionManagerId(connection) })
    }}
  >
    <option value="">{emptyText}</option>
    {offered.map(c => <option key={c.id} value={fullRefOf(c)}>{c.name} ({c.scope})</option>)}
    {kept.ref && !offered.some(c => fullRefOf(c) === kept.ref) && <option value={kept.ref}>{kept.connection ? `${kept.connection.name} (${kept.connection.scope})` : kept.ref}</option>}
  </select>
}
