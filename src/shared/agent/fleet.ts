// Multi-Server / Fleet SQL Server Agent Job Activity Monitor (QOL-19, docs/sql-server-agent.md).
// Pure platform gating (strictly via `agentPlatform()`), live-stream budget caps (default 16, max 24, poll >= 15 s),
// unified row filtering, KPI aggregation, per-server bulk grouping, and command catalogue entries.
import { environmentPreset } from '../environments.ts'
import type { ProviderId } from '../providers.ts'
import { localTableLimits } from '../results/local-table.ts'
import { agentLimits, agentPlatform, type AgentPlatform } from './catalog.ts'
import { inEitherMonitor, refreshMonitorKey, type AgentAvailability, type AgentBulkVerb, type AgentJobView } from './jobs.ts'

/**
 * Budget-protecting Fleet live-subscription bounds: caps active servers at 16 (max 24) out of
 * `limits.live.portStreams = 64`, polls at >= 15 s (service probe >= 30 s), caps displayed grid rows at
 * `localTableLimits.rows = 10_000` with explicit truncation reporting, and staggers initial slot waves
 * (3 servers / at most 6 concurrent statements per wave) under `limits.live.statements = 8` so concurrent
 * live views (e.g. Activity Monitor) keep backend statement slots available without hitting BUSY.
 */
export const fleetLimits = {
  defaultMaxServers: 16,
  minMaxServers: 1,
  maxServersCap: 24,
  defaultPollIntervalMs: 15_000,
  minPollIntervalMs: 15_000,
  maxPollIntervalMs: 300_000,
  minServicePollIntervalMs: 30_000,
  maxGridRows: localTableLimits.rows,
  /** Servers admitted per stagger wave (3 servers * 2 probes = 6 statements < limits.live.statements = 8). */
  staggerWaveSize: 3,
  /** Milliseconds between stagger waves when opening Fleet with more than `staggerWaveSize` servers. */
  staggerWaveMs: 750
} as const

export const fleetPollIntervalChoices = [15_000, 30_000, 60_000, 120_000] as const
export const fleetMaxServerChoices = [8, 12, 16, 20, 24] as const

export function clampFleetMaxServers(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return fleetLimits.defaultMaxServers
  return Math.max(fleetLimits.minMaxServers, Math.min(fleetLimits.maxServersCap, Math.trunc(value)))
}

export function clampFleetPollIntervalMs(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return fleetLimits.defaultPollIntervalMs
  return Math.max(fleetLimits.minPollIntervalMs, Math.min(fleetLimits.maxPollIntervalMs, Math.trunc(value)))
}

export function fleetServicePollIntervalMs(pollIntervalMs: number): number {
  return Math.max(fleetLimits.minServicePollIntervalMs, clampFleetPollIntervalMs(pollIntervalMs))
}

/** Minimal connection shape needed to evaluate Fleet Agent eligibility. */
export interface FleetCandidateConnection {
  readonly id: string
  readonly targetId?: string
  readonly server: string
  readonly displayName?: string
  readonly color?: string
  readonly environment?: string
  readonly providerId?: ProviderId
  readonly engineEdition?: number
  readonly linux?: boolean
  readonly lost?: boolean
  readonly lifecycle?: { readonly state: string }
}

export type FleetExclusionReason = 'disconnected' | 'bigquery' | 'unsupportedEdition'

export interface FleetTargetEligibility<T extends FleetCandidateConnection> {
  readonly eligible: boolean
  readonly platform?: AgentPlatform
  readonly reason?: FleetExclusionReason
  readonly connection: T
}

/**
 * Evaluates whether a connection may participate in Fleet Job Activity Monitor.
 * Strictly requires a live SQL Server connection whose `engineEdition` passes `agentPlatform()`
 * (Standard, Enterprise/Developer, Personal, or Managed Instance — excluding Express 4, Azure SQL DB 5,
 * Synapse 6/11, Fabric 12, unknown editions, and BigQuery).
 */
export function evaluateFleetEligibility<T extends FleetCandidateConnection>(connection: T): FleetTargetEligibility<T> {
  const isDisconnected = !!connection.lost || (connection.lifecycle !== undefined && connection.lifecycle.state !== 'connected')
  if (isDisconnected) return { eligible: false, reason: 'disconnected', connection }
  if (connection.providerId === 'bigquery') return { eligible: false, reason: 'bigquery', connection }
  if (connection.engineEdition === undefined) return { eligible: false, reason: 'unsupportedEdition', connection }
  const platform = agentPlatform(connection.engineEdition, !!connection.linux)
  if (platform === null) return { eligible: false, reason: 'unsupportedEdition', connection }
  return { eligible: true, platform, connection }
}

export function isFleetEligibleConnection(connection: FleetCandidateConnection): boolean {
  return evaluateFleetEligibility(connection).eligible
}

/** What an Object Explorer selection scopes Fleet by: the durable target, since a reconnect replaces the connection id. */
export const fleetScopeId = (connection: Pick<FleetCandidateConnection, 'id' | 'targetId'>): string => connection.targetId ?? connection.id

export interface FleetPartition<T extends FleetCandidateConnection> {
  /** Active servers subscribed in Fleet JAM (bounded by `maxServers`). */
  readonly active: readonly T[]
  /** Eligible Agent-capable servers waiting past `maxServers`. */
  readonly overflow: readonly T[]
  /** Connected or disconnected candidates excluded by provider/edition/lifecycle gate. */
  readonly excluded: readonly { readonly connection: T; readonly reason: FleetExclusionReason }[]
}

/**
 * Filters candidate connections through `agentPlatform()` and caps concurrent active subscriptions to `maxServers`.
 * When `preferredIds` (`fleetScopeId`) is provided (e.g. Object Explorer multi-select), those eligible connections are prioritized first.
 * When `scopedToPreferred` is true, only eligible connections in `preferredIds` enter `active`/`overflow`.
 */
export function partitionFleetTargets<T extends FleetCandidateConnection>(
  connections: readonly T[],
  options: {
    readonly maxServers?: number
    readonly preferredIds?: readonly string[]
    readonly scopedToPreferred?: boolean
  } = {}
): FleetPartition<T> {
  const cap = clampFleetMaxServers(options.maxServers)
  const preferredOrder = new Map<string, number>()
  if (options.preferredIds) {
    options.preferredIds.forEach((id, index) => {
      if (!preferredOrder.has(id)) preferredOrder.set(id, index)
    })
  }
  const eligible: T[] = []
  const excluded: { readonly connection: T; readonly reason: FleetExclusionReason }[] = []
  const seen = new Set<string>()

  for (const connection of connections) {
    if (seen.has(connection.id)) continue
    seen.add(connection.id)
    const check = evaluateFleetEligibility(connection)
    if (!check.eligible) {
      excluded.push({ connection, reason: check.reason! })
      continue
    }
    if (options.scopedToPreferred && preferredOrder.size > 0 && !preferredOrder.has(fleetScopeId(connection))) continue
    eligible.push(connection)
  }

  if (preferredOrder.size > 0) {
    eligible.sort((a, b) => {
      const ia = preferredOrder.get(fleetScopeId(a)) ?? Number.MAX_SAFE_INTEGER
      const ib = preferredOrder.get(fleetScopeId(b)) ?? Number.MAX_SAFE_INTEGER
      return ia - ib
    })
  }

  return {
    active: eligible.slice(0, cap),
    overflow: eligible.slice(cap),
    excluded
  }
}

// --- Unified Fleet rows, KPIs, filtering and bulk grouping -----------------------------------------------------------

export interface FleetJobRow {
  /** Stable key `${connectionId}:${jobId}` across ticks and sorts. */
  readonly rowKey: string
  readonly connectionId: string
  readonly targetId?: string
  readonly serverLabel: string
  readonly serverColor?: string
  readonly serverEnvironment?: string
  readonly jobId: string
  readonly name: string
  readonly enabled: string
  readonly status: string
  readonly step: string
  readonly lastOutcome: string
  readonly lastRun: string
  readonly elapsed: string
  readonly nextRun: string
  readonly category: string
  readonly runnable: string
  readonly scheduled: string
  readonly owner: string
  readonly created: string
  readonly tone: string
}

export type FleetServerStatus = 'connecting' | 'live' | 'paused' | 'denied' | 'error' | 'unavailable'

export interface FleetServerState {
  readonly connectionId: string
  readonly targetId?: string
  readonly server: string
  readonly label: string
  readonly color?: string
  readonly environment?: string
  readonly linux: boolean
  readonly status: FleetServerStatus
  readonly availability: AgentAvailability
  readonly jobCount: number
  readonly runningCount: number
  readonly failedCount: number
  readonly disabledCount: number
  readonly truncated: boolean
  readonly lastSampleAt?: number
  readonly error?: string
  readonly errorCode?: string
}

export interface FleetKpis {
  readonly running: number
  readonly failed: number
  readonly disabled: number
  readonly serversActive: number
  readonly serversWithIssues: number
}

const runningStatusSet = new Set(['Executing', 'Waiting for worker thread', 'Between retries', 'Performing completion actions'])

export function isFleetRowRunning(row: Pick<FleetJobRow, 'status' | 'tone'>): boolean {
  return runningStatusSet.has(row.status) || row.tone === 'running' || row.tone === 'warning'
}

export function isFleetRowFailed(row: Pick<FleetJobRow, 'lastOutcome' | 'tone'>): boolean {
  return row.lastOutcome === 'Failed' || row.tone === 'error'
}

export function isFleetRowDisabled(row: Pick<FleetJobRow, 'enabled' | 'tone'>): boolean {
  return row.enabled === 'No' || row.tone === 'muted'
}

export function serverHasIssue(server: Pick<FleetServerState, 'status' | 'availability' | 'failedCount'>): boolean {
  if (server.status === 'error' || server.status === 'denied' || server.status === 'unavailable') return true
  if (server.availability === 'stopped' || server.availability === 'xpsOff' || server.availability === 'unknown') return true
  return server.failedCount > 0
}

export function computeFleetKpis(rows: readonly FleetJobRow[], servers: readonly FleetServerState[]): FleetKpis {
  let running = 0
  let failed = 0
  let disabled = 0
  for (const row of rows) {
    if (isFleetRowRunning(row)) running++
    if (isFleetRowFailed(row)) failed++
    if (isFleetRowDisabled(row)) disabled++
  }
  let serversWithIssues = 0
  for (const server of servers) {
    if (serverHasIssue(server)) serversWithIssues++
  }
  return { running, failed, disabled, serversActive: servers.length, serversWithIssues }
}

/** O(servers) KPI aggregation reusing each server slot's cached row counts (avoids scanning every merged row). */
export function computeFleetKpisFromServers(servers: readonly FleetServerState[]): FleetKpis {
  let running = 0
  let failed = 0
  let disabled = 0
  let serversWithIssues = 0
  for (const server of servers) {
    running += server.runningCount
    failed += server.failedCount
    disabled += server.disabledCount
    if (serverHasIssue(server)) serversWithIssues++
  }
  return { running, failed, disabled, serversActive: servers.length, serversWithIssues }
}

export type FleetOutcomeFilter = '' | 'Failed' | 'Succeeded' | 'Canceled' | 'Unknown'

export interface FleetFilterState {
  readonly view: AgentJobView
  readonly serverIds: readonly string[]
  readonly outcome: FleetOutcomeFilter
  readonly text: string
}

export function isFleetFilterEmpty(filter: FleetFilterState): boolean {
  return filter.view === 'all' && filter.serverIds.length === 0 && filter.outcome === '' && filter.text.trim() === ''
}

function rowMatchesNeedle(row: FleetJobRow, needle: string): boolean {
  return row.name.toLowerCase().includes(needle)
    || row.serverLabel.toLowerCase().includes(needle)
    || (row.serverEnvironment !== undefined && row.serverEnvironment.toLowerCase().includes(needle))
    || row.status.toLowerCase().includes(needle)
    || (row.step !== '' && row.step.toLowerCase().includes(needle))
    || row.lastOutcome.toLowerCase().includes(needle)
    || row.category.toLowerCase().includes(needle)
    || row.owner.toLowerCase().includes(needle)
    || row.jobId.includes(needle)
}

export function filterFleetRows(rows: readonly FleetJobRow[], filter: FleetFilterState): readonly FleetJobRow[] {
  if (isFleetFilterEmpty(filter)) return rows
  const serverSet = filter.serverIds.length > 0 ? new Set(filter.serverIds) : undefined
  const needle = filter.text.trim().toLowerCase()
  const out: FleetJobRow[] = []
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    if (serverSet && !serverSet.has(row.connectionId)) continue
    if (filter.view === 'running' && !isFleetRowRunning(row)) continue
    if (filter.view === 'failed' && !isFleetRowFailed(row)) continue
    if (filter.view === 'disabled' && !isFleetRowDisabled(row)) continue
    if (filter.outcome && row.lastOutcome !== filter.outcome) continue
    if (needle && !rowMatchesNeedle(row, needle)) continue
    out.push(row)
  }
  return out
}

export interface FleetServerBulkGroup {
  readonly connectionId: string
  readonly serverLabel: string
  readonly environment?: string
  readonly isProduction: boolean
  readonly jobs: readonly FleetJobRow[]
}

export interface FleetBulkPlan {
  readonly groups: readonly FleetServerBulkGroup[]
  readonly totalJobs: number
  readonly productionServers: readonly FleetServerBulkGroup[]
  readonly overServerCap: readonly FleetServerBulkGroup[]
}

/**
 * Groups selected Fleet job rows by server (`connectionId`) for safe per-server `actions.execute` dispatch,
 * identifying Production servers (requiring confirmation) and any server exceeding `agentLimits.startJobs`.
 */
export function groupFleetSelection(rows: readonly FleetJobRow[]): FleetBulkPlan {
  const byServer = new Map<string, FleetJobRow[]>()
  const seenKeys = new Set<string>()
  for (const row of rows) {
    if (seenKeys.has(row.rowKey)) continue
    seenKeys.add(row.rowKey)
    let bucket = byServer.get(row.connectionId)
    if (!bucket) { bucket = []; byServer.set(row.connectionId, bucket) }
    bucket.push(row)
  }
  const groups: FleetServerBulkGroup[] = []
  for (const [connectionId, jobs] of byServer) {
    const first = jobs[0]!
    groups.push({
      connectionId,
      serverLabel: first.serverLabel,
      environment: first.serverEnvironment,
      isProduction: environmentPreset(first.serverEnvironment) === 'Production',
      jobs
    })
  }
  return {
    groups,
    totalJobs: seenKeys.size,
    productionServers: groups.filter(group => group.isProduction),
    overServerCap: groups.filter(group => group.jobs.length > agentLimits.startJobs)
  }
}

export function fleetBulkUnavailable(selection: readonly FleetJobRow[], running: boolean, verb?: AgentBulkVerb): string | undefined {
  if (running) return 'A bulk action is running in Fleet Job Activity Monitor.'
  if (selection.length === 0) return 'Select one or more jobs.'
  const plan = groupFleetSelection(selection)
  if (plan.overServerCap.length > 0) {
    const server = plan.overServerCap[0]!
    return `Select at most ${agentLimits.startJobs} jobs per server (${server.serverLabel} has ${server.jobs.length}).`
  }
  void verb
  return undefined
}

// --- Commands -------------------------------------------------------------------------------------------------------

export const fleetJobActivityTitle = 'Fleet Job Activity Monitor'

export type FleetJobActivityCommandId = 'agent.fleetJobActivity' | 'agent.refreshFleetJobs' | 'agent.suspendJobs' | 'agent.manageSuspendSnapshots'

export interface FleetJobActivityCommandEntry {
  readonly title: string
  readonly category: 'SQL Server Agent'
  readonly icon: 'agent-activity' | 'refresh' | 'circle-slash' | 'warning'
  readonly keywords: readonly string[]
  readonly precondition: string
  readonly unavailableHint: string
  readonly providerContext?: 'own'
  readonly menus?: readonly { readonly menu: 'explorer.context' | 'view' | 'agent.jobs.context'; readonly title?: string; readonly group: string; readonly order: number; readonly mnemonic?: string; readonly when?: string }[]
  readonly keybindings?: readonly { readonly key: string; readonly when: string }[]
}

export function fleetJobActivityCommandEntries(): { readonly [K in FleetJobActivityCommandId]: FleetJobActivityCommandEntry } {
  return {
    'agent.fleetJobActivity': {
      title: fleetJobActivityTitle,
      category: 'SQL Server Agent',
      icon: 'agent-activity',
      keywords: ['agent', 'fleet', 'multi', 'server', 'jobs', 'activity', 'monitor', 'dashboard', 'live'],
      precondition: 'backendReady && hasConnection',
      unavailableHint: 'Connect to one or more Agent-capable SQL Servers first.',
      providerContext: 'own',
      menus: [
        { menu: 'view', group: '2_monitor', order: 4, mnemonic: 't' },
        {
          menu: 'explorer.context',
          group: '1_monitor',
          order: 2,
          title: 'Open Fleet Job Activity…',
          mnemonic: 'f',
          when: "explorerNode == 'server' && !explorerServerLost && explorerMultiSelected && explorerProvider == 'sqlserver'"
        }
      ]
    },
    'agent.refreshFleetJobs': {
      title: 'Refresh Fleet Jobs',
      category: 'SQL Server Agent',
      icon: 'refresh',
      keywords: ['agent', 'fleet', 'jobs', 'activity', 'reload', 'now'],
      precondition: 'backendReady && activeDocumentIsFleetJobActivity',
      unavailableHint: 'Open Fleet Job Activity Monitor first (SQL Server Agent: Fleet Job Activity Monitor).',
      keybindings: [refreshMonitorKey('activeDocumentIsFleetJobActivity && !activeDocumentIsJobActivity')],
      menus: [{ menu: 'agent.jobs.context', group: '9_view', order: 2, title: 'Refresh', mnemonic: 'f', when: 'activeDocumentIsFleetJobActivity && !activeDocumentIsJobActivity' }]
    },
    'agent.suspendJobs': {
      title: 'Suspend Jobs…',
      category: 'SQL Server Agent',
      icon: 'circle-slash',
      keywords: ['agent', 'job', 'jobs', 'suspend', 'maintenance', 'snapshot', 'disable', 'restore'],
      precondition: inEitherMonitor,
      unavailableHint: 'Select jobs in Job Activity Monitor first.',
      menus: [{ menu: 'agent.jobs.context', group: '3_state', order: 4, title: 'Suspend Jobs…', mnemonic: 'u' }]
    },
    'agent.manageSuspendSnapshots': {
      title: 'Manage Maintenance Suspend Snapshots…',
      category: 'SQL Server Agent',
      icon: 'warning',
      keywords: ['agent', 'job', 'jobs', 'suspend', 'maintenance', 'snapshot', 'restore', 'dismiss', 'orphaned', 'all'],
      precondition: 'backendReady',
      unavailableHint: 'Wait for the SQL backend to be ready.'
    }
  }
}
