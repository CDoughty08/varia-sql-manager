import type { BackendStatus, DatabaseInfo } from '../../shared/contracts'
import type { LiveConnection } from './services/connections'
import type { ConnectionTarget } from '../../shared/connection-targets'
import { backendAdvice } from './explorer/connection-state'
import { queryConnectionPresentation } from './query-connection'
import { isLiveConnection } from './services/connection-availability'
import { connectionLabels } from './connection-labels'

/** Tooltip text with the command's key on this platform, such as "Open File… (Ctrl+O)". */
export function withKey(text: string, label: { text: string } | undefined): string { return label ? `${text} (${label.text})` : text }
/** Why a query whose connection was lost cannot run, and what to do. */
export function lostHint(backend: BackendStatus): string {
  return `This query's connection was lost because the SQL backend stopped. ${backendAdvice(backend, 'It') ?? 'Reconnect to run queries.'}`
}

/** Compact live elapsed duration for the morphing Cancel button (e.g. `1.4s`, `1m 04s`). */
export function formatElapsed(ms: number): string {
  const clamped = Math.max(0, ms)
  if (clamped < 60_000) return `${(clamped / 1000).toFixed(1)}s`
  const totalSeconds = Math.floor(clamped / 1000)
  return `${Math.floor(totalSeconds / 60)}m ${String(totalSeconds % 60).padStart(2, '0')}s`
}

/** Active icon and label for the unified `Plan ▾` trigger in the modern per-tab QueryBar. */
export function planButtonState(actual: boolean, live: boolean): { readonly active: boolean; readonly label: string; readonly icon: 'execution-plan' | 'execution-plan-actual' | 'execution-plan-live' } {
  if (actual && live) return { active: true, label: 'Actual + Live', icon: 'execution-plan-live' }
  if (live) return { active: true, label: 'Live Plan', icon: 'execution-plan-live' }
  if (actual) return { active: true, label: 'Actual Plan', icon: 'execution-plan-actual' }
  return { active: false, label: 'Plan', icon: 'execution-plan' }
}

/** What a query's server and database lists show and allow in its query bar. */
export interface QueryContextInput {
  /** The document's connection, absent while disconnected. */
  readonly connectionId: string | undefined
  readonly targetId?: string
  readonly target?: ConnectionTarget
  readonly lastServer?: string
  readonly database: string
  readonly connections: readonly LiveConnection[]
  /** The connection's cached databases, retained during disconnect in case it fails. */
  readonly databases: readonly DatabaseInfo[]
  /** A query document: a value opened from the results or a table designer keeps its own server and database. */
  readonly query: boolean
  readonly running: boolean
  /** A document task (saving, closing, ending sessions) is under way. */
  readonly busy: boolean
}
export interface ServerOption { readonly id: string; readonly label: string; readonly shortLabel: string; readonly disabled: boolean; readonly title?: string }
export interface QueryContextModel {
  readonly connection: LiveConnection | undefined
  /** The connection can run queries: it exists and was not lost with its backend. */
  readonly live: boolean
  /** Disconnected first, then every live connection, and the document's own lost one, which cannot be chosen again. */
  readonly servers: readonly ServerOption[]
  readonly serverDisabled: boolean
  /** The document's database first when the list lacks it (still loading, or dropped since). */
  readonly databases: readonly string[]
  readonly database: string
  readonly databaseDisabled: boolean
  /** A BigQuery connection lists datasets, with none (no default dataset) as a choice. */
  readonly datasets: boolean
  /** The connection's name as the lists show it, for tooltips: `name (server)` or the server. */
  readonly serverName: string | undefined
  readonly serverValue: string
  readonly environment?: string
  readonly color?: string
}

export function queryContextModel({ connectionId, targetId, target, lastServer, database, connections, databases, query, running, busy }: QueryContextInput): QueryContextModel {
  const connection = connectionId ? connections.find(value => value.id === connectionId) : undefined
  const presentation = queryConnectionPresentation({ targetId, lastServer }, connection, target, connections)
  const live = isLiveConnection(connection) && !presentation.disconnected
  const serverValue = connection?.id ?? (presentation.server ? `remembered:${targetId ?? lastServer}` : '')
  const currentShortLabel = presentation.server ? `${presentation.shortLabel}${presentation.disconnected ? ' Disconnected' : ''}` : 'Disconnected'
  const visible = connections.filter(value => isLiveConnection(value) || value === connection)
  const labels = connectionLabels(connections.map(value =>
    value === connection && presentation.server ? { ...value, server: presentation.server, displayName: presentation.displayName } : value))
  const servers: ServerOption[] = [{ id: '', label: 'Disconnected', shortLabel: 'Disconnected', disabled: false }]
  for (const value of visible) {
    const { label, shortLabel, detail } = value === connection && presentation.disconnected
      ? { label: presentation.label, shortLabel: currentShortLabel, detail: undefined } : labels.get(value.id)!
    servers.push({ id: value.id, label, shortLabel, disabled: value === connection && !live, ...detail ? { title: `${label} · ${detail}` } : {} })
  }
  if (!connection && presentation.server) servers.push({ id: serverValue, label: presentation.label, shortLabel: currentShortLabel, disabled: true })
  const selected = servers.find(option => option.id === serverValue)
  // Keep the cached options in the disabled picker until the server label changes.
  const disconnecting = connection?.lifecycle?.state === 'disconnecting' && !presentation.disconnected
  const listed = live || disconnecting ? databases.map(value => value.name) : []
  const datasets = (connection?.providerId ?? connection?.options.provider) === 'bigquery'
  const choices = listed.includes(database) ? listed : [database, ...listed]
  return {
    connection, live, servers, serverDisabled: !query || running || busy,
    databases: datasets && database ? ['', ...choices] : choices, database, databaseDisabled: !query || !live || running || busy, datasets,
    serverName: presentation.server ? selected?.title ?? selected?.label : undefined, serverValue, environment: presentation.environment, color: presentation.color
  }
}

/** A control of a toolbar with one tab stop, as the toolbar sees it. */
export interface ToolbarControl { readonly disabled: boolean }
/**
 * The ARIA toolbar's one tab stop: the control used last while it is enabled, else the first enabled one. Undefined when
 * every control is disabled.
 */
export function toolbarStop<T extends ToolbarControl>(controls: readonly T[], last: T | undefined): T | undefined {
  return last && controls.includes(last) && !last.disabled ? last : controls.find(control => !control.disabled)
}
/** Where an arrow key, Home or End moves from `from` among the enabled controls, wrapping at the ends. */
export function toolbarMove<T extends ToolbarControl>(controls: readonly T[], from: T, key: string): T | undefined {
  const enabled = controls.filter(control => !control.disabled), at = enabled.indexOf(from)
  if (!enabled.length) return undefined
  switch (key) {
    case 'ArrowRight': return enabled[(at + 1) % enabled.length]
    case 'ArrowLeft': return enabled[at < 0 ? enabled.length - 1 : (at - 1 + enabled.length) % enabled.length]
    case 'Home': return enabled[0]
    case 'End': return enabled[enabled.length - 1]
    default: return undefined
  }
}
/**
 * Where focus goes when the focused control turns disabled (Execute once the query starts, Cancel once it ends): the
 * nearest enabled control, the one before it when two are as near, so Cancel hands focus back to Execute and Execute
 * on to Cancel.
 */
export function toolbarRescue<T extends ToolbarControl>(controls: readonly T[], lost: T): T | undefined {
  const at = controls.indexOf(lost)
  if (at < 0) return controls.find(control => !control.disabled)
  for (let distance = 1; distance < controls.length; distance++) {
    for (const index of [at - distance, at + distance]) if (index >= 0 && index < controls.length && !controls[index].disabled) return controls[index]
  }
  return undefined
}
/**
 * Where focus goes back to once the control that had it turned disabled and focus fell to the page: the nearest enabled
 * control, or the control itself once it is enabled again. Undefined while every control is disabled (a document task
 * ends the query's session after a server is chosen), so the toolbar waits for the render that enables one.
 */
export function toolbarReturn<T extends ToolbarControl>(controls: readonly T[], lost: T): T | undefined {
  return lost.disabled ? toolbarRescue(controls, lost) : controls.includes(lost) ? lost : controls.find(control => !control.disabled)
}
