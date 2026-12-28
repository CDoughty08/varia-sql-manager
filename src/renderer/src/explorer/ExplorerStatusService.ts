// Object Explorer's live status chips (docs/object-explorer.md, Live status): one background live view of the `explorer`
// source per connected server and login while Object Explorer shows. The backend samples; this service reads each new
// table revision's few rows (only databases that are not plainly online and open, running restores, availability groups),
// turns them into chips (src/shared/explorer/status.ts) and publishes them for every connection the view serves. It never
// reloads the tree, and never samples by itself: LiveService pauses the views while Object Explorer or the window is hidden.
// A connected BigQuery connection gets its own view, of the `bigquery.explorer` source: its node's running-jobs chip.
import { bigQueryStatusChipKinds, statusChipKinds } from '../../../shared/explorer/catalog'
import { agentChips, bigQueryChips, databaseChips, serverChips, type AgentServiceState, type DatabaseStatusRow, type GroupRow, type ProgressRow, type StatusChip } from '../../../shared/explorer/status'
import type { LiveProbeId } from '../../../shared/live/catalog'
import { onUnexpectedError } from '../core/errors'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import type { LiveHandle, LiveOwner, LiveService, LiveSettingsSource, LiveSnapshot, LiveTable } from '../live/LiveService'
import type { ConnectionService, LiveConnection } from '../services/connections'
import { isBigQueryConnection } from '../services/connection-availability'
import type { PaneService } from '../services/panes'
import { isServerRoot, type TreeNode } from './tree-model'
import type { AgentTreeLive } from '../agent/AgentTreeLive'
import type { SsisExplorerStatusService } from '../ssis/SsisExplorerStatusService'

/** A row's live status: its chips, and whether they stand for the row's state (a database's sublabel then gives way). */
export interface RowStatus {
  readonly chips: readonly StatusChip[]
  /** The database probe is sampling: no chip means the database is online, writable and open to everyone. */
  readonly live: boolean
  /** What the chips say, for the row's accessible name and tooltip ("Restoring 42 %, Single user"). */
  readonly words: string
  /** A database's state as the row's status shows it (dimmed and badged when unavailable); undefined when it is usable
   *  and writable. */
  readonly state?: 'unavailable' | 'readOnly'
  /** A sublabel the row shows after its name (SQL Server Agent's "Agent XPs disabled"); its words include it. */
  readonly sublabel?: string
  /** A job row's enabled state as the live read found it (AgentTreeLive), in place of its listing's; undefined: the listing's. */
  readonly enabled?: boolean
  /** When the read that found `enabled` was sampled (epoch ms): a job listed later keeps its listing's state. */
  readonly enabledAt?: number
  /** The view that reads these chips waits for a live slot: they are its last read's, as of `since` (epoch ms), drawn faded. */
  readonly waiting?: { readonly since?: number }
}
export interface ServerStatus {
  /** The server row's chips (running Agent jobs, availability group health); undefined while none are known. */
  readonly server: RowStatus | undefined
  /** Database rows' status by name, while the database probe samples; undefined otherwise. */
  readonly databases: ReadonlyMap<string, RowStatus> | undefined
  /** The database probe listed every database that is not plainly online, so one it does not list is online. False when
   *  its table was cut at its row cap: a database past the cut says nothing. */
  readonly complete: boolean
  /** The SQL Server Agent node's chips and sublabel; undefined while none are known. */
  readonly agent?: RowStatus
  /** `explorer.agentService`'s last fresh sample: Agent XPs, the service's state and startup type. */
  readonly agentService?: AgentServiceState
}
export interface ExplorerStatusSnapshot { readonly servers: ReadonlyMap<string, ServerStatus> }
/** A database's runtime state as the database probe last sampled it: its row (none: plainly online, when `complete`), and
 *  when that sample was taken (epoch ms, the tick's sampledAt), for `currentDatabaseRuntime`. */
export interface DatabaseRuntimeSample { readonly at: number; readonly row: DatabaseStatusRow | undefined; readonly complete: boolean }
/** Whether Object Explorer's tree can be seen. Today the explorer pane; once the rail puts other containers in that pane,
 *  the Object Explorer container's own visibility. */
export interface StatusVisibility {
  get(): boolean
  subscribe(listener: () => void): () => void
  /** The tree is in a popout window, which the main window's minimizing does not hide. */
  popout?(): boolean
}

/** The probes a view samples: each once, though the server and Agent rows both show running jobs. */
const probes = [...new Set([...statusChipKinds.database, ...statusChipKinds.server, ...statusChipKinds.agent])] as LiveProbeId[]
/** A BigQuery connection's probes: its node's running jobs. */
const bigQueryProbes = [...bigQueryStatusChipKinds.server] as LiveProbeId[]
type TableProbe = 'explorer.databases' | 'explorer.progress' | 'explorer.availability'
/** At most this many rows of a status table are read: the catalogue caps them at 1,000, a window at 4,096. */
const maxRows = 1000
/** The most rows one window read returns. */
const windowRows = 4096
const noChips: readonly StatusChip[] = []
/** A database the probe does not list: online, writable and open to everyone. */
export const onlineStatus: RowStatus = { chips: noChips, live: true, words: '' }
const usable = new Set(['fresh', 'stale'])
/** Prefixes a BigQuery connection's view key, so it never shares a view with a SQL Server one. */
const bigQueryKey = 'bigquery\u0000'

/** The Agent node's status: its chips and sublabel, and the words its accessible name says ("Stopped, Agent XPs disabled"). */
const agentStatusOf = (chips: readonly StatusChip[], sublabel: string | undefined): RowStatus | undefined => chips.length || sublabel
  ? { chips, live: true, words: [...chips.map(chip => chip.words), ...sublabel ? [sublabel] : []].join(', '), ...sublabel ? { sublabel } : {} }
  : undefined
const statusOf = (chips: readonly StatusChip[], state?: RowStatus['state']): RowStatus => chips.length ? { chips, live: true, words: chips.map(chip => chip.words).join(', '), ...state ? { state } : {} } : onlineStatus
/** Usable as Object Explorer's listing says it: online or in emergency mode (sys.databases.state 0 or 5). */
const stateOf = (row: DatabaseStatusRow): RowStatus['state'] => row.state !== 0 && row.state !== 5 ? 'unavailable' : row.readOnly || row.standby ? 'readOnly' : undefined
const sameChips = (left: readonly StatusChip[] | undefined, right: readonly StatusChip[]) => !!left && left.length === right.length && left.every((chip, at) => {
  const other = right[at]
  return chip.id === other.id && chip.tone === other.tone && chip.label === other.label && chip.title === other.title && chip.words === other.words && chip.icon === other.icon
})
const bit = (text: string) => text === '1' || text.toLowerCase() === 'true'
const integer = (text: string) => { const value = Number.parseInt(text, 10); return Number.isFinite(value) ? value : 0 }

/** Status belongs to an exact target and live handle. A reconnect must not reuse a previous session's sampled facts. */
export function statusKey(connection: Pick<LiveConnection, 'id' | 'generation' | 'targetId'>): string {
  return `${connection.targetId ?? connection.id}\u0000${connection.generation}\u0000${connection.id}`
}

/** Reads a status table's rows as cell texts (null for NULL), and whether they are all of them. */
export async function readRows(table: LiveTable, max = maxRows, span?: { readonly start: number; readonly end: number }): Promise<{ rows: (string | null)[][]; complete: boolean }> {
  // Only the columns in `span` when given (each row then holds just those), so a caller that needs a few reads no more.
  const { descriptor } = table, colStart = span?.start ?? 0, colEnd = span?.end ?? descriptor.columns.length, columns = colEnd - colStart, count = Math.min(max, descriptor.rowsAvailable)
  const complete = !descriptor.truncated && descriptor.rowsAvailable <= max && (descriptor.rowsRead ?? 0) <= descriptor.rowsAvailable
  const rows: (string | null)[][] = []
  // A window holds at most windowRows rows, so a longer table (Agent's job list) is read a window at a time.
  while (rows.length < count) {
    const window = await table.handle.getWindow(rows.length, Math.min(windowRows, count - rows.length), { colStart, colEnd })
    for (let row = 0; row < window.count; row++) rows.push(Array.from({ length: columns }, (_, column) => {
      const at = row * columns + column
      return window.flags[at] & 1 ? null : window.text[at]
    }))
    if (window.count === 0) break
  }
  return { rows, complete: complete && rows.length === descriptor.rowsAvailable }
}

/** One server's view and what it last read. */
class ServerView {
  readonly handle: LiveHandle
  private subscriptionId: string | undefined
  private databases: Map<string, DatabaseStatusRow> | undefined
  private complete = false
  /** When the rows in `databases` were last sampled: the tick of their read, moved on by every tick whose revision was the same. */
  private databasesAt: number | undefined
  /** A read of the database rows is in flight: a tick meanwhile must not date the rows it will replace. */
  private databasesReading = false
  private progress: Map<string, ProgressRow> | undefined
  private groups: GroupRow[] | undefined
  private jobs: number | null | undefined
  /** explorer.bigquery's count stopped at its cap (status more). */
  private more = false
  private agentService: AgentServiceState | undefined
  /** The newest read per probe: an older read that finishes later is dropped. */
  private readonly reads = new Map<LiveProbeId, number>()
  private readSeq = 0
  private readonly stops: (() => void)[] = []
  private closed = false
  /** What was published last, so unchanged rows keep their objects (rows are memoised on them). */
  private published: ServerStatus = { server: undefined, databases: undefined, complete: false }

  constructor(connectionId: string, live: LiveService, owner: LiveOwner, private readonly changed: () => void, private readonly bigQuery = false) {
    this.handle = live.open(bigQuery
      ? { connectionId, source: 'bigquery.explorer', probes: bigQueryProbes.map(probe => ({ probe })), background: true }
      : { connectionId, source: 'explorer', probes: probes.map(probe => ({ probe })), background: true }, owner)
    const disposeTick = this.handle.onTick(({ subscriptionId, tick }) => {
      this.follow(subscriptionId)
      for (const sample of tick.samples) {
        if (sample.probe === 'explorer.agent') { this.jobs = sample.metrics?.[0] ?? null; continue }
        if (sample.probe === 'explorer.bigquery') {
          this.jobs = sample.metrics?.[0] ?? null
          this.more = sample.status?.find(item => item.id === 'more')?.value === 1
          continue
        }
        if (sample.probe === 'explorer.agentService') { this.agentService = agentServiceOf(sample.status); continue }
        const entry = sample.tables?.find(table => table.table === 0)
        if (!entry) continue
        const probe = sample.probe as TableProbe
        // An unchanged revision needs no read: its rows are the ones already read, as of this tick.
        if (entry.diff && entry.diff.added + entry.diff.removed + entry.diff.changed === 0 && this.has(probe)) {
          if (probe === 'explorer.databases' && !this.databasesReading) this.databasesAt = tick.sampledAt
          continue
        }
        this.read(probe, subscriptionId, tick.sampledAt)
      }
      this.update()
    })
    this.stops.push(() => disposeTick.dispose(), this.handle.subscribe(() => this.handleChanged()))
  }

  get snapshot(): ServerStatus { return this.published }
  get ended(): boolean { const status = this.handle.getSnapshot().status; return status === 'ended' || status === 'lost' }

  /** An ended view (it failed, or its connection went) is disposed at once, so it holds no slot; the service opens a new
   *  one on Refresh, or when Object Explorer shows again. */
  private handleChanged(): void {
    if (this.ended && !this.closed) { this.closed = true; this.handle.dispose() }
    this.update()
  }

  private has(probe: TableProbe): boolean {
    return probe === 'explorer.databases' ? this.databases !== undefined : probe === 'explorer.progress' ? this.progress !== undefined : this.groups !== undefined
  }

  private forget(probe: TableProbe): void {
    if (probe === 'explorer.databases') { this.databases = undefined; this.complete = false; this.databasesAt = undefined; this.databasesReading = false } else if (probe === 'explorer.progress') this.progress = undefined
    else this.groups = undefined
  }

  /** A new subscription (out of dormancy, after a slot came back, on another connection) starts from nothing. */
  private follow(subscriptionId: string): void {
    if (subscriptionId === this.subscriptionId) return
    this.subscriptionId = subscriptionId
    for (const probe of ['explorer.databases', 'explorer.progress', 'explorer.availability'] as const) this.forget(probe)
    this.jobs = undefined
    this.more = false
    this.agentService = undefined
    this.reads.clear()
  }

  private read(probe: TableProbe, subscriptionId: string, sampledAt: number): void {
    const table = this.handle.table(probe)
    if (!table) return
    const seq = ++this.readSeq
    this.reads.set(probe, seq)
    const current = () => this.reads.get(probe) === seq && this.subscriptionId === subscriptionId
    if (probe === 'explorer.databases') this.databasesReading = true
    readRows(table).then(({ rows, complete }) => {
      if (!current()) return
      if (probe === 'explorer.databases') {
        this.databasesReading = false
        this.databases = new Map(rows.filter(row => row[0] !== null).map(row => [row[0]!, { name: row[0]!, state: integer(row[1] ?? '0'), userAccess: integer(row[2] ?? '0'), readOnly: bit(row[3] ?? ''), standby: bit(row[4] ?? '') }]))
        this.complete = complete
        this.databasesAt = sampledAt
      } else if (probe === 'explorer.progress') this.progress = new Map(rows.filter(row => row[0] !== null).map(row => [row[0]!, { name: row[0]!, command: row[1] ?? '', percent: integer(row[2] ?? '0') }]))
      else this.groups = rows.filter(row => row[0] !== null).map(row => ({ name: row[0]!, health: integer(row[1] ?? '0'), role: integer(row[2] ?? '0') }))
      this.update()
    }, () => {
      // A revision released before it was read (the view moved on two samples, or ended): the rows read before it are out
      // of date, so they go, and the next revision is read whatever its diff says.
      if (!current()) return
      if (probe === 'explorer.databases') this.databasesReading = false
      this.forget(probe)
      this.update()
    })
  }

  private fresh(probe: LiveProbeId): boolean {
    const snapshot = this.handle.getSnapshot()
    return snapshotUsable(snapshot, this.subscriptionId) && usable.has(snapshot.probes[probe]?.state ?? '')
  }

  /** A database's runtime state as the database probe sampled it last, while it samples; undefined otherwise. Read, never
   *  published by itself: a tick that only moves the sample's time on changes no menu. */
  runtime(name: string): DatabaseRuntimeSample | undefined {
    if (!this.databases || this.databasesAt === undefined || !this.fresh('explorer.databases')) return undefined
    return { at: this.databasesAt, row: this.databases.get(name), complete: this.complete }
  }

  /** Republishes what the probes that still sample say; a probe that fails, is unavailable or paused says nothing. */
  update(): void {
    const fresh = (probe: LiveProbeId) => this.fresh(probe)
    const previous = this.published
    if (this.bigQuery) {
      // A BigQuery node has only its running-jobs chip: no databases, availability groups or Agent.
      const chips = bigQueryChips(fresh('explorer.bigquery') ? this.jobs : undefined, this.more)
      const server = chips.length === 0 ? undefined : previous.server && sameChips(previous.server.chips, chips) ? previous.server : statusOf(chips)
      if (server === previous.server) return
      this.published = { server, databases: undefined, complete: false }
      this.changed()
      return
    }
    const databases = fresh('explorer.databases') && this.databases ? this.databaseMap(previous.databases, fresh('explorer.progress') ? this.progress : undefined) : undefined
    const complete = !!databases && this.complete
    const chips = serverChips(fresh('explorer.agent') ? this.jobs : undefined, fresh('explorer.availability') ? this.groups : undefined)
    const server = chips.length === 0 ? undefined : previous.server && sameChips(previous.server.chips, chips) ? previous.server : statusOf(chips)
    const agentService = fresh('explorer.agentService') ? this.agentService : undefined
    const agentNode = agentChips(agentService, fresh('explorer.agent') ? this.jobs : undefined)
    const agent = previous.agent && previous.agent.sublabel === agentNode.sublabel && sameChips(previous.agent.chips, agentNode.chips) ? previous.agent : agentStatusOf(agentNode.chips, agentNode.sublabel)
    const sameService = agentService?.xps === previous.agentService?.xps && agentService?.state === previous.agentService?.state && agentService?.startup === previous.agentService?.startup
    if (server === previous.server && databases === previous.databases && complete === previous.complete && agent === previous.agent && sameService) return
    this.published = { server, databases, complete, ...agent ? { agent } : {}, ...agentService ? { agentService: sameService ? previous.agentService! : agentService } : {} }
    this.changed()
  }

  /** Each listed database's status, reusing the previous objects of databases whose chips did not change. */
  private databaseMap(previous: ReadonlyMap<string, RowStatus> | undefined, progress: Map<string, ProgressRow> | undefined): ReadonlyMap<string, RowStatus> {
    const next = new Map<string, RowStatus>()
    let same = !!previous
    for (const row of this.databases!.values()) {
      const chips = databaseChips(row, progress?.get(row.name)), state = stateOf(row)
      const before = previous?.get(row.name)
      const status = before && before.state === state && sameChips(before.chips, chips) ? before : statusOf(chips, state)
      if (status !== before) same = false
      next.set(row.name, status)
    }
    return same && previous!.size === next.size ? previous! : next
  }

  dispose(): void {
    for (const stop of this.stops.splice(0)) stop()
    this.closed = true
    this.handle.dispose()
  }
}

const mergedServerWithBase = new WeakMap<RowStatus, { readonly count: number; readonly status: RowStatus }>()
const mergedServerSsisOnly = new Map<number, RowStatus>()
const maxSsisOnlyCache = 32

function cachedServerWithSsis(base: RowStatus | undefined, runningSsis: number): RowStatus | undefined {
  const count = Math.trunc(runningSsis)
  if (count <= 0) return base
  if (base) {
    const cached = mergedServerWithBase.get(base)
    if (cached && cached.count === count) return cached.status
    const ssisChips = serverChips(undefined, undefined, count)
    if (!ssisChips.length) return base
    // Healthy availability groups stay last, as serverChips puts them.
    const healthy = base.chips.findIndex(chip => chip.id === 'availability' && chip.tone === 'success'), at = healthy < 0 ? base.chips.length : healthy
    const chips = [...base.chips.slice(0, at), ...ssisChips, ...base.chips.slice(at)]
    const status: RowStatus = { chips, live: true, words: chips.map(chip => chip.words).join(', ') }
    mergedServerWithBase.set(base, { count, status })
    return status
  }
  const cached = mergedServerSsisOnly.get(count)
  if (cached) return cached
  const ssisChips = serverChips(undefined, undefined, count)
  if (!ssisChips.length) return undefined
  const status: RowStatus = { chips: ssisChips, live: true, words: ssisChips.map(chip => chip.words).join(', ') }
  if (mergedServerSsisOnly.size >= maxSsisOnlyCache) {
    const oldest = mergedServerSsisOnly.keys().next().value
    if (oldest !== undefined) mergedServerSsisOnly.delete(oldest)
  }
  mergedServerSsisOnly.set(count, status)
  return status
}

/** A row's live status: a server's chips (merged with SSIS running counts), SSIS catalog/folder/project/package chips,
 *  Agent chips, or a database's (online when a complete list does not name it). */
export function rowStatus(
  server: ServerStatus | undefined,
  node: Pick<TreeNode, 'parent' | 'kind' | 'ref'> & Partial<Pick<TreeNode, 'connectionId' | 'jobId'>>,
  agentTree?: Pick<AgentTreeLive, 'job'>,
  ssisExplorer?: Pick<SsisExplorerStatusService, 'serverRunningCount' | 'catalog' | 'folder' | 'project' | 'package'>
): RowStatus | undefined {
  // A job row's chips come from its Jobs folder's own agent.jobs view (AG-12), not the server's status view.
  if (node.kind === 'agentJob') return node.connectionId === undefined ? undefined : agentTree?.job(node.connectionId, node.jobId)
  if (ssisExplorer && node.connectionId !== undefined) {
    if (node.kind === 'ssisCatalog') return ssisExplorer.catalog(node.connectionId)
    if (node.kind === 'ssisFolder' && node.ref.type === 'object' && node.ref.object.name) return ssisExplorer.folder(node.connectionId, node.ref.object.name)
    if (node.kind === 'ssisProject' && node.ref.type === 'object' && node.ref.object.ssisFolder && node.ref.object.name) return ssisExplorer.project(node.connectionId, node.ref.object.ssisFolder, node.ref.object.name)
    if (node.kind === 'ssisPackage' && node.ref.type === 'object' && node.ref.object.ssisFolder && node.ref.object.ssisProject && node.ref.object.name) {
      return ssisExplorer.package(node.connectionId, node.ref.object.ssisFolder, node.ref.object.ssisProject, node.ref.object.name)
    }
  }
  if (isServerRoot(node)) {
    const runningSsis = node.connectionId !== undefined ? ssisExplorer?.serverRunningCount(node.connectionId) : undefined
    if (!runningSsis) return server?.server
    return cachedServerWithSsis(server?.server, runningSsis)
  }
  if (!server) return undefined
  if (node.kind === 'agent') return server.agent
  if (node.kind !== 'database' || node.ref.type !== 'object' || !server.databases) return undefined
  return server.databases.get(node.ref.object.name ?? '') ?? (server.complete ? onlineStatus : undefined)
}

/** `explorer.agentService`'s status values; one the login may not read is absent, so undefined. */
function agentServiceOf(status: readonly { id: string; value: number | string }[] | undefined): AgentServiceState | undefined {
  if (!status) return undefined
  const value = (id: string) => { const entry = status.find(item => item.id === id); return typeof entry?.value === 'number' ? entry.value : undefined }
  const xps = value('agentXps'), state = value('serviceState'), startup = value('startupType'), clustered = value('clustered')
  return { ...xps !== undefined ? { xps } : {}, ...state !== undefined ? { state } : {}, ...startup !== undefined ? { startup } : {}, ...clustered !== undefined ? { clustered: clustered === 1 } : {} }
}

/** Samples count only while the view runs the subscription they came from. */
function snapshotUsable(snapshot: LiveSnapshot, subscriptionId: string | undefined): boolean {
  return (snapshot.status === 'live' || snapshot.status === 'paused') && !!subscriptionId && snapshot.subscriptionId === subscriptionId
}

export class ExplorerStatusService extends SnapshotStore<ExplorerStatusSnapshot> implements Disposable {
  /** The views by statusKey. */
  private readonly views = new Map<string, ServerView>()
  private readonly stops: (() => void)[] = []
  private readonly visibility: StatusVisibility
  private shown: boolean
  private queued = false
  private disposed = false

  constructor(private readonly o: {
    live: LiveService
    connections: Pick<ConnectionService, 'getSnapshot' | 'subscribe'>
    panes: Pick<PaneService, 'getSnapshot' | 'subscribe'> & Partial<Pick<PaneService, 'location'>>
    settings: LiveSettingsSource
    /** Whether the tree can be seen; the explorer pane by default. */
    visibility?: StatusVisibility
    /** Coalesces publications: an animation frame in the app. */
    schedule?: (callback: () => void) => void
  }) {
    super({ servers: new Map() })
    this.visibility = o.visibility ?? { get: () => o.panes.getSnapshot().explorer, subscribe: listener => o.panes.subscribe(listener), popout: () => o.panes.location?.('explorer') === 'window' }
    this.shown = this.visibility.get()
    this.stops.push(o.connections.subscribe(() => this.sync()), o.settings.subscribe(() => this.sync()), this.visibility.subscribe(() => this.visibilityChanged()))
    this.sync()
  }

  private get enabled(): boolean { return this.o.settings.getSnapshot().values['liveData.explorerStatus'] }

  /** A connection's status, or undefined while it has none. */
  server(connectionId: string): ServerStatus | undefined { return this.getSnapshot().servers.get(connectionId) }
  /** The Agent service's last fresh sample, for the Agent node's Start, Stop and Restart (AG-2). */
  agentServiceOf(connectionId: string): AgentServiceState | undefined { return this.server(connectionId)?.agentService }
  /**
   * A database's runtime state as its connection's view sampled it last (a peek: badges and menus never subscribe for it).
   * Object Explorer narrows a database's actions by it when it is newer than the listing (`currentDatabaseRuntime`).
   */
  databaseRuntime(connectionId: string, database: string): DatabaseRuntimeSample | undefined {
    const key = this.wanted().get(connectionId)
    return key === undefined ? undefined : this.views.get(key)?.runtime(database)
  }

  /** Object Explorer's Refresh: the connection's view (every view, with none named) samples at once, and one that ended
   *  (a sign-in that failed, every probe refused) is opened again. */
  refresh(connectionId?: string): void {
    const key = connectionId === undefined ? undefined : this.wanted().get(connectionId)
    if (connectionId !== undefined && key === undefined) return
    let reopen = false
    for (const [viewKey, view] of [...this.views]) {
      if (key !== undefined && viewKey !== key) continue
      if (view.ended) { view.dispose(); this.views.delete(viewKey); reopen = true } else view.handle.refresh()
    }
    if (reopen) this.sync()
  }

  /** Only connected Explorer members sample metadata. Pending connects and disconnect preflights have no probes. A BigQuery
   *  connection's view reads its own source (`bigquery.explorer`), keyed apart from any SQL Server view. */
  private wanted(): Map<string, string> {
    return new Map(this.enabled ? this.o.connections.getSnapshot().filter(connection => !connection.lost && connection.inExplorer !== false && (!connection.lifecycle || connection.lifecycle.state === 'connected'))
      .map(connection => [connection.id, (isBigQueryConnection(connection) ? bigQueryKey : '') + statusKey(connection)]) : [])
  }

  /** The live connections a view serves, oldest first: the first is the one it reads through. */
  private members(key: string): string[] {
    return [...this.wanted()].filter(([, other]) => other === key).map(([id]) => id)
  }

  /** Opens a view for every connected target (while the setting is on) and ends the others. A server connected
   *  while Object Explorer is hidden gets its view when the tree shows, so it runs no SQL before anyone can see it. */
  private sync(): void {
    if (this.disposed) return
    const keys = new Set(this.wanted().values())
    for (const [key, view] of [...this.views]) {
      if (keys.has(key)) continue
      this.views.delete(key)
      view.dispose()
    }
    if (this.visibility.get()) {
      for (const key of keys) {
        if (this.views.has(key)) continue
        const first = this.members(key)[0]
        if (first !== undefined) this.views.set(key, new ServerView(first, this.o.live, this.owner(key, first), () => this.changed(), key.startsWith(bigQueryKey)))
      }
    }
    this.changed()
  }

  /** Shown again: a view that ended gets one more try. */
  private visibilityChanged(): void {
    const shown = this.visibility.get()
    if (shown === this.shown) return
    this.shown = shown
    if (!shown) return
    for (const [key, view] of [...this.views]) {
      if (!view.ended) continue
      view.dispose()
      this.views.delete(key)
    }
    this.sync()
  }

  /** The view of a key, named after the connection it opened on (the key holds the login). */
  private owner(key: string, first: string): LiveOwner {
    const { connections } = this.o
    return {
      key: 'explorer:' + first,
      visible: () => this.visibility.get(),
      popout: () => this.visibility.popout?.() ?? false,
      // The oldest live connection of the key: when it goes, the view moves to the next, as after a Reconnect.
      connectionId: () => this.members(key)[0],
      closed: () => this.members(key).length === 0,
      subscribe: listener => {
        const stopVisibility = this.visibility.subscribe(listener), stopConnections = connections.subscribe(listener)
        return () => { stopVisibility(); stopConnections() }
      }
    }
  }

  private changed(): void {
    if (this.queued || this.disposed) return
    this.queued = true
    const run = () => {
      this.queued = false
      if (this.disposed) return
      const servers = new Map<string, ServerStatus>()
      for (const [id, key] of this.wanted()) {
        const view = this.views.get(key)
        if (view) servers.set(id, view.snapshot)
      }
      this.publish({ servers })
    }
    try { (this.o.schedule ?? queueMicrotask)(run) } catch (error) { this.queued = false; onUnexpectedError(error) }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const stop of this.stops.splice(0)) stop()
    for (const view of this.views.values()) view.dispose()
    this.views.clear()
    this.clearListeners()
  }
}
