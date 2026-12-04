// Object Explorer's live SSIS status chips: one background live view of `ssis.explorer` per connected SQL Server while
// Object Explorer shows and `liveData.explorerStatus` is on. Publishes live running/stopping/pending counts for the server
// and SSISDB nodes, roll-up counts for folders and projects, and live status/progress/last-failed chips for packages, plus
// the active executionId of any running package (driving the "Current Live Execution" context menu switch).
import { ssisCatalogChips, ssisContainerChips, ssisPackageChips, type SsisPackageStatusRow, type StatusChip } from '../../../shared/explorer/status'
import { ssisLimits } from '../../../shared/ssis/catalog'
import { executionRunning } from '../../../shared/ssis/execution'
import { onUnexpectedError } from '../core/errors'
import { SnapshotStore } from '../core/store'
import type { Disposable, WorkbenchEvent } from '../core/types'
import { readRows, type RowStatus, type StatusVisibility } from '../explorer/ExplorerStatusService'
import type { LiveHandle, LiveOwner, LiveService, LiveSettingsSource } from '../live/LiveService'
import type { ConnectionService } from '../services/connections'
import { isBigQueryConnection } from '../services/connection-availability'

export const ssisExplorerSource = 'ssis.explorer' as const
export const ssisExplorerProbe = 'ssis.explorer.status' as const

const finalCodes: ReadonlySet<string> = new Set(['CATALOG_MISSING', 'NOT_SUPPORTED', 'PERMISSION_DENIED', 'UNAVAILABLE', 'LOGIN_FAILED', 'AUTH_IDENTITY'])
const usableProbeStates: ReadonlySet<string> = new Set(['fresh', 'stale'])
const folderKey = (folder: string) => folder.toLowerCase()
const pkgKey = (folder: string, project: string, pkg: string) => `${folder.toLowerCase()}\u0000${project.toLowerCase()}\u0000${pkg.toLowerCase()}`
const projKey = (folder: string, project: string) => `${folder.toLowerCase()}\u0000${project.toLowerCase()}`

const statusOf = (chips: readonly StatusChip[]): RowStatus | undefined =>
  chips.length > 0 ? { chips, live: true, words: chips.map(chip => chip.words).join(', ') } : undefined

const sameChips = (left: readonly StatusChip[] | undefined, right: readonly StatusChip[] | undefined): boolean =>
  left === right || (!!left && !!right && left.length === right.length && left.every((chip, at) => {
    const other = right[at]!
    return chip.id === other.id && chip.tone === other.tone && chip.label === other.label && chip.title === other.title && chip.words === other.words && chip.icon === other.icon
  }))

const reuseRowStatus = (previous: RowStatus | undefined, next: RowStatus | undefined): RowStatus | undefined =>
  previous && next && sameChips(previous.chips, next.chips) ? previous : next

function reuseMap(previous: ReadonlyMap<string, RowStatus> | undefined, next: Map<string, RowStatus>): ReadonlyMap<string, RowStatus> {
  if (!previous) return next
  let same = previous.size === next.size
  for (const [key, value] of next) {
    const before = previous.get(key)
    const kept = reuseRowStatus(before, value)
    if (kept !== before) same = false
    if (kept) next.set(key, kept)
  }
  return same ? previous : next
}

function sameRunningExecutions(previous: ReadonlyMap<string, number> | undefined, next: Map<string, number>): ReadonlyMap<string, number> {
  if (!previous || previous.size !== next.size) return next
  for (const [key, value] of next) if (previous.get(key) !== value) return next
  return previous
}

export interface SsisExplorerServerStatus {
  readonly running: number
  readonly stopping: number
  readonly pending: number
  readonly catalog?: RowStatus
  readonly folders: ReadonlyMap<string, RowStatus>
  readonly projects: ReadonlyMap<string, RowStatus>
  readonly packages: ReadonlyMap<string, RowStatus>
  /** Running/stopping/pending executionId by `${folder}\0${project}\0${package}`. */
  readonly runningExecutions: ReadonlyMap<string, number>
}

export interface SsisExplorerStatusSnapshot {
  readonly servers: ReadonlyMap<string, SsisExplorerServerStatus>
}

export interface SsisExplorerStatusServiceOptions {
  readonly connections: Pick<ConnectionService, 'getSnapshot' | 'subscribe'>
  readonly live: Pick<LiveService, 'open'>
  readonly settings: LiveSettingsSource
  readonly visibility: StatusVisibility
  readonly events?: { subscribe(listener: (event: WorkbenchEvent) => void): Disposable }
}

interface ExplorerView {
  readonly connectionId: string
  readonly handle: LiveHandle
  readonly stop: () => void
  subscriptionId: string | undefined
  running: number
  stopping: number
  pending: number
  rows: SsisPackageStatusRow[]
  rowsDirty: boolean
  readSeq: number
  ended: boolean
  final: boolean
}

const cellInt = (value: string | null) => { const n = Number.parseInt(value ?? '', 10); return Number.isFinite(n) ? n : 0 }
const cellBit = (value: string | null) => value === '1' || value?.toLowerCase() === 'true'

function buildServerStatus(
  running: number,
  stopping: number,
  pending: number,
  rows: readonly SsisPackageStatusRow[],
  previous?: SsisExplorerServerStatus
): SsisExplorerServerStatus {
  const folderCounts = new Map<string, { running: number; stopping: number; name: string }>()
  const projectCounts = new Map<string, { running: number; stopping: number; name: string }>()
  const packages = new Map<string, RowStatus>()
  const runningExecutions = new Map<string, number>()
  for (const row of rows) {
    const pKey = pkgKey(row.folder, row.project, row.package)
    const active = row.status > 0 && executionRunning(row.status)
    if (active) {
      runningExecutions.set(pKey, row.executionId)
      const isStopping = row.status === 8
      const fKey = folderKey(row.folder)
      const fc = folderCounts.get(fKey) ?? { running: 0, stopping: 0, name: row.folder }
      if (isStopping) fc.stopping++; else fc.running++
      folderCounts.set(fKey, fc)
      const prKey = projKey(row.folder, row.project)
      const pc = projectCounts.get(prKey) ?? { running: 0, stopping: 0, name: row.project }
      if (isStopping) pc.stopping++; else pc.running++
      projectCounts.set(prKey, pc)
    }
    const chipStatus = statusOf(ssisPackageChips(row))
    if (chipStatus) packages.set(pKey, chipStatus)
  }
  const foldersNext = new Map<string, RowStatus>()
  for (const [fKey, count] of folderCounts) {
    const s = statusOf(ssisContainerChips(count.running, count.stopping, count.name))
    if (s) foldersNext.set(fKey, s)
  }
  const projectsNext = new Map<string, RowStatus>()
  for (const [prKey, count] of projectCounts) {
    const s = statusOf(ssisContainerChips(count.running, count.stopping, count.name))
    if (s) projectsNext.set(prKey, s)
  }
  const catalog = reuseRowStatus(previous?.catalog, statusOf(ssisCatalogChips(running, stopping, pending)))
  const folders = reuseMap(previous?.folders, foldersNext)
  const projects = reuseMap(previous?.projects, projectsNext)
  const pkgs = reuseMap(previous?.packages, packages)
  const execs = sameRunningExecutions(previous?.runningExecutions, runningExecutions)
  if (previous && previous.running === running && previous.stopping === stopping && previous.pending === pending
    && previous.catalog === catalog && previous.folders === folders && previous.projects === projects
    && previous.packages === pkgs && previous.runningExecutions === execs) {
    return previous
  }
  return { running, stopping, pending, catalog, folders, projects, packages: pkgs, runningExecutions: execs }
}

export class SsisExplorerStatusService extends SnapshotStore<SsisExplorerStatusSnapshot> implements Disposable {
  private readonly views = new Map<string, ExplorerView>()
  private readonly silenced = new Set<string>()
  private readonly stops: (() => void)[] = []
  private shown: boolean
  private queued = false
  private disposed = false

  constructor(private readonly o: SsisExplorerStatusServiceOptions) {
    super({ servers: new Map() })
    this.shown = o.visibility.get()
    const guard = (fn: () => void) => () => { if (!this.disposed) try { fn() } catch (error) { onUnexpectedError(error) } }
    this.stops.push(
      o.connections.subscribe(guard(() => this.sync())),
      o.settings.subscribe(guard(() => this.sync())),
      o.visibility.subscribe(guard(() => this.visibilityChanged()))
    )
    if (o.events) {
      const sub = o.events.subscribe(event => {
        if (!this.disposed && event.type === 'explorer.refreshed') {
          try { this.refresh(event.connectionId) } catch (error) { onUnexpectedError(error) }
        }
      })
      this.stops.push(() => sub.dispose())
    }
    this.sync()
  }

  private get enabled(): boolean { return this.o.settings.getSnapshot().values['liveData.explorerStatus'] }

  /** Number of running/stopping/pending SSIS packages on a server, for merging into the server node's chips. */
  serverRunningCount(connectionId: string): number | undefined {
    const server = this.getSnapshot().servers.get(connectionId)
    if (!server) return undefined
    const active = server.running + server.stopping + server.pending
    return active > 0 ? active : undefined
  }

  catalog(connectionId: string): RowStatus | undefined { return this.getSnapshot().servers.get(connectionId)?.catalog }
  folder(connectionId: string, folder: string): RowStatus | undefined { return this.getSnapshot().servers.get(connectionId)?.folders.get(folderKey(folder)) }
  project(connectionId: string, folder: string, project: string): RowStatus | undefined { return this.getSnapshot().servers.get(connectionId)?.projects.get(projKey(folder, project)) }
  package(connectionId: string, folder: string, project: string, pkg: string): RowStatus | undefined { return this.getSnapshot().servers.get(connectionId)?.packages.get(pkgKey(folder, project, pkg)) }

  /** Active executionId for a package node if it is currently running/stopping/pending, else undefined. */
  runningExecutionId(connectionId: string, folder: string, project: string, pkg: string): number | undefined {
    return this.getSnapshot().servers.get(connectionId)?.runningExecutions.get(pkgKey(folder, project, pkg))
  }

  /** Retries silenced servers (for example after Create Catalog) and refreshes active views immediately. */
  refresh(connectionId?: string): void {
    if (this.disposed) return
    if (connectionId === undefined) {
      this.silenced.clear()
      for (const [id, view] of [...this.views]) {
        if (view.ended) { this.closeView(id) } else view.handle.refresh()
      }
      this.sync()
      return
    }
    this.silenced.delete(connectionId)
    const view = this.views.get(connectionId)
    if (view?.ended) this.closeView(connectionId)
    else view?.handle.refresh()
    this.sync()
  }

  private wantedConnections(): string[] {
    if (!this.enabled) return []
    return this.o.connections.getSnapshot()
      .filter(c => !c.lost && c.inExplorer !== false && !isBigQueryConnection(c) && (!c.lifecycle || c.lifecycle.state === 'connected'))
      .map(c => c.id)
  }

  private visibilityChanged(): void {
    const nowShown = this.o.visibility.get()
    const reopened = !this.shown && nowShown
    this.shown = nowShown
    if (reopened) {
      for (const [id, view] of [...this.views]) if (view.ended) this.closeView(id)
    }
    this.sync()
  }

  private sync(): void {
    if (this.disposed) return
    const wanted = new Set(this.wantedConnections())
    for (const id of [...this.silenced]) if (!wanted.has(id)) this.silenced.delete(id)
    for (const id of [...this.views.keys()]) if (!wanted.has(id)) this.closeView(id)
    if (this.o.visibility.get()) {
      for (const id of wanted) {
        if (this.views.has(id) || this.silenced.has(id)) continue
        this.openView(id)
      }
    }
    this.schedulePublish()
  }

  private openView(connectionId: string): void {
    let closed = false
    const owner: LiveOwner = {
      key: 'explorer:ssisStatus:' + connectionId,
      visible: () => this.o.visibility.get(),
      popout: () => this.o.visibility.popout?.() ?? false,
      connectionId: () => this.wantedConnections().includes(connectionId) ? connectionId : undefined,
      closed: () => closed || !this.wantedConnections().includes(connectionId),
      subscribe: listener => {
        const stopVis = this.o.visibility.subscribe(listener)
        const stopConn = this.o.connections.subscribe(listener)
        return () => { stopVis(); stopConn() }
      }
    }
    const handle = this.o.live.open({
      connectionId,
      source: ssisExplorerSource,
      probes: [{ probe: ssisExplorerProbe }],
      background: true
    }, owner)
    const view: ExplorerView = {
      connectionId,
      handle,
      stop: () => {},
      subscriptionId: undefined,
      running: 0,
      stopping: 0,
      pending: 0,
      rows: [],
      rowsDirty: true,
      readSeq: 0,
      ended: false,
      final: false
    }
    const ticks = handle.onTick(({ subscriptionId, tick }) => {
      if (this.views.get(connectionId) !== view) return
      if (view.subscriptionId !== subscriptionId) {
        view.subscriptionId = subscriptionId
        view.running = 0
        view.stopping = 0
        view.pending = 0
        view.rows = []
        view.readSeq++
        view.rowsDirty = true
      }
      const sample = tick.samples.find(item => item.probe === ssisExplorerProbe)
      if (!sample) return
      let metricsChanged = false
      if (sample.metrics) {
        const nextRunning = sample.metrics[0] ?? 0
        const nextStopping = sample.metrics[1] ?? 0
        const nextPending = sample.metrics[2] ?? 0
        if (nextRunning !== view.running || nextStopping !== view.stopping || nextPending !== view.pending) {
          view.running = nextRunning
          view.stopping = nextStopping
          view.pending = nextPending
          metricsChanged = true
        }
      }
      const entry = sample.tables?.find(t => t.table === 0)
      const table = handle.table(ssisExplorerProbe, 0)
      if (table && (view.rowsDirty || !entry?.diff || entry.diff.added + entry.diff.removed + entry.diff.changed > 0)) {
        view.rowsDirty = true
        const seq = ++view.readSeq
        void readRows(table, ssisLimits.explorerPackages).then(({ rows }) => {
          if (this.views.get(connectionId) !== view || view.readSeq !== seq) return
          view.rowsDirty = false
          view.rows = rows.map(row => ({
            folder: row[0] ?? '',
            project: row[1] ?? '',
            package: row[2] ?? '',
            status: cellInt(row[3] ?? null),
            executionId: cellInt(row[4] ?? null),
            tasksDone: cellInt(row[5] ?? null),
            tasksTotal: cellInt(row[6] ?? null),
            lastFailed: cellBit(row[7] ?? null)
          }))
          this.schedulePublish()
        }, () => {
          // A revision released before getWindow finished: keep rowsDirty true so the next tick retries regardless of diff.
          if (this.views.get(connectionId) === view && view.readSeq === seq) view.rowsDirty = true
        })
      }
      if (metricsChanged || !this.getSnapshot().servers.has(connectionId)) this.schedulePublish()
    })
    const onStatus = () => {
      if (this.views.get(connectionId) !== view) return
      const snap = handle.getSnapshot()
      const probeState = snap.probes[ssisExplorerProbe]?.state
      if (snap.status === 'ended' || snap.status === 'lost' || probeState === 'unavailable') {
        if (view.ended) return
        view.ended = true
        const code = snap.ended?.code ?? snap.error?.code
        if (probeState === 'unavailable' || (code && finalCodes.has(code))) {
          view.final = true
          this.silenced.add(connectionId)
          this.closeView(connectionId)
        } else {
          // Dispose the dead handle while keeping the ended view recorded so unrelated store events do not hammer
          // the server; hidden -> shown visibility transitions or refresh() clear ended views and reopen cleanly.
          view.stop()
        }
        this.schedulePublish()
        return
      }
      this.schedulePublish()
    }
    const stopStatus = handle.subscribe(onStatus)
    let stopped = false
    const mutable = view as { stop: () => void }
    mutable.stop = () => {
      if (stopped) return
      stopped = true
      closed = true
      stopStatus()
      ticks.dispose()
      handle.dispose()
    }
    this.views.set(connectionId, view)
    onStatus()
  }

  private closeView(connectionId: string): void {
    const view = this.views.get(connectionId)
    if (!view) return
    this.views.delete(connectionId)
    view.stop()
  }

  private viewUsable(view: ExplorerView): boolean {
    if (view.ended || !view.subscriptionId) return false
    const snap = view.handle.getSnapshot()
    if (snap.status !== 'live' && snap.status !== 'paused') return false
    if (snap.subscriptionId && snap.subscriptionId !== view.subscriptionId) return false
    const probeState = snap.probes[ssisExplorerProbe]?.state
    return probeState !== undefined && usableProbeStates.has(probeState)
  }

  private schedulePublish(): void {
    if (this.queued || this.disposed) return
    this.queued = true
    queueMicrotask(() => {
      this.queued = false
      if (this.disposed) return
      const previous = this.getSnapshot().servers
      const servers = new Map<string, SsisExplorerServerStatus>()
      let same = true
      for (const [id, view] of this.views) {
        if (!this.viewUsable(view)) continue
        const before = previous.get(id)
        const next = buildServerStatus(view.running, view.stopping, view.pending, view.rows, before)
        if (next !== before) same = false
        servers.set(id, next)
      }
      if (same && servers.size === previous.size) return
      this.publish({ servers })
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const stop of this.stops.splice(0)) stop()
    for (const id of [...this.views.keys()]) this.closeView(id)
    this.silenced.clear()
    this.clearListeners()
  }
}
