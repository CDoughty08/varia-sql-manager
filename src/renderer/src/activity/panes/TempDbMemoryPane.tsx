// TempDB & Memory pane (docs/activity-monitor.md): reads the fifth probe of the monitor's one live subscription
// (`activity.memory`, paused whenever this pane is hidden and gated off on Azure SQL Database) for live TempDB file
// space allocation (`tempdb.sys.dm_db_file_space_usage`), top TempDB sessions (`tempdb.sys.dm_db_session_space_usage`
// and `tempdb.sys.dm_db_task_space_usage`), and top 30 memory clerks (`sys.dm_os_memory_clerks`).
// Buffer Pool breakdown (`sys.dm_os_buffer_descriptors`) is intentionally NEVER a live tick: it runs strictly as a
// manual one-shot snapshot (`activity.bufferPoolSnapshot`, OPTION (MAXDOP 1)) after explicit user confirmation.
import { useEffect, useId, useMemo, useRef } from 'react'
import { activityLimits, probeSpecs, tableSpecs, type ActivityTable } from '../../../../shared/activity/catalog'
import { returnFocusTo } from '../../core/focus'
import { useWorkbench } from '../../core/WorkbenchContext'
import { LocalGrid } from '../../grid/LocalGrid'
import Icon from '../../Icon'
import EmptyState from '../../kit/EmptyState'
import InlineError from '../../kit/InlineError'
import Segmented from '../../kit/Segmented'
import { LiveGridPane } from '../../live/LiveGridPane'
import type { LiveHandle, LiveSnapshot } from '../../live/LiveService'
import { formatClock } from '../../kit/format'
import { formatCount, plural } from '../../results/status'
import type { BufferPoolPanel, MonitorState, TempDbMemoryView } from '../ActivityMonitorService'
import { bufferPoolTable } from '../session-actions'
import PaneState, { PaneStatus, PaneTools, paneProblem, paneTable, paneWaiting, paneWaitingStatus, type PaneProblem } from './PaneState'
import type { TableFacts } from './SessionTablePanes'

const probe = 'activity.memory'
type MemoryLiveTable = Extract<ActivityTable, 'tempdbSpace' | 'tempdbSessions' | 'memoryClerks'>
export const memoryTableIndex = (table: MemoryLiveTable): number => (probeSpecs[probe].tables as readonly ActivityTable[]).indexOf(table)

const cutForMemory = 'cut to stay inside the memory budget'

export function tempdbSpaceStatus({ rows, truncated, live, waiting, refused }: TableFacts): string {
  if (rows === undefined) return refused ? 'TempDB file space usage cannot be read on this server.' : paneWaitingStatus[waiting]
  if (rows === 0) return live ? 'No TempDB data files reported.' : 'No TempDB data files in the last sample.'
  const parts = [`${formatCount(rows)} TempDB ${plural(rows, 'data file')}`]
  if (truncated) parts.push(truncated === 'rowLimit' ? `the ${formatCount(tableSpecs.tempdbSpace.rowCap)} largest files` : cutForMemory)
  return parts.join(' · ')
}

export function tempdbSessionsStatus({ rows, truncated, live, waiting, refused }: TableFacts): string {
  if (rows === undefined) return refused ? 'TempDB session usage cannot be read on this server.' : paneWaitingStatus[waiting]
  if (rows === 0) return live ? 'No sessions currently holding TempDB space.' : 'No TempDB-using sessions in the last sample.'
  const parts = [`${formatCount(rows)} ${plural(rows, 'session')} using TempDB`]
  if (truncated) parts.push(truncated === 'rowLimit' ? `the top ${formatCount(tableSpecs.tempdbSessions.rowCap)} sessions` : cutForMemory)
  return parts.join(' · ')
}

export function memoryClerksStatus({ rows, truncated, live, waiting, refused }: TableFacts): string {
  if (rows === undefined) return refused ? 'Memory clerks cannot be read on this server.' : paneWaitingStatus[waiting]
  if (rows === 0) return live ? 'No memory clerks reported.' : 'No memory clerks in the last sample.'
  const parts = [`Top ${formatCount(rows)} ${plural(rows, 'memory clerk')}`]
  if (truncated) parts.push(truncated === 'rowLimit' ? `capped at ${formatCount(tableSpecs.memoryClerks.rowCap)} clerks` : cutForMemory)
  return parts.join(' · ')
}

/** The one name of the action, wherever it is offered; its confirm has the same title. */
export const captureBufferPool = 'Capture Buffer Pool Snapshot…'

export function bufferPoolStatus(panel: BufferPoolPanel): string {
  if (panel.status === 'loading') return 'Capturing manual buffer pool snapshot (OPTION (MAXDOP 1))…'
  if (panel.status === 'failed') return panel.error ?? 'Buffer pool snapshot failed.'
  const result = panel.result
  if (!result) return 'No snapshot yet: it is captured only when you ask, never on a timer.'
  const parts = [
    `${formatCount(result.databases.length)} ${plural(result.databases.length, 'database')}`,
    `${result.totalCachedMb.toFixed(2)} MB cached`,
    `${result.totalDirtyMb.toFixed(2)} MB dirty`,
    `${result.totalFreeSpaceMb.toFixed(2)} MB free`,
    `captured in ${formatCount(Math.round(result.elapsedMs))} ms`
  ]
  if (result.capturedAt) parts.push(`at ${formatClock(new Date(result.capturedAt))}`)
  if (result.truncated) parts.push(`top ${formatCount(result.databases.length)} databases shown · totals cover the entire buffer pool`)
  return parts.join(' · ')
}

/** Rough scan throughput measured on SQL Server 2025 (~700k 8 KiB descriptors/s ≈ 5,468 MB/s on an idle box). */
const estimatedBufferPoolScanMbPerSec = 5_400
const bufferPoolBudgetSeconds = Math.round(activityLimits.bufferPoolBudgetMs / 1_000)

function formatPoolSize(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GiB` : `${formatCount(Math.round(mb))} MB`
}

/** Confirm detail copy for the manual Buffer Pool Snapshot, incorporating the live MEMORYCLERK_SQLBUFFERPOOL estimate when known. */
export function bufferPoolConfirmDetail(bufferPoolMb?: number): string {
  if (typeof bufferPoolMb === 'number' && Number.isFinite(bufferPoolMb) && bufferPoolMb >= 0) {
    const size = formatPoolSize(bufferPoolMb)
    const estSeconds = bufferPoolMb / estimatedBufferPoolScanMbPerSec
    const estText = estSeconds < 1 ? '< 1 s' : `~${formatCount(Math.ceil(estSeconds))} s`
    if (estSeconds >= bufferPoolBudgetSeconds * 0.75) {
      return `Estimated buffer pool size: ${size} (from MEMORYCLERK_SQLBUFFERPOOL; roughly ${estText} at ~5 GiB/s on an idle server). Scanning sys.dm_os_buffer_descriptors with OPTION (MAXDOP 1) may exceed the ${bufferPoolBudgetSeconds} s timeout or add CPU/latch pressure under load.`
    }
    return `Estimated buffer pool size: ${size} (from MEMORYCLERK_SQLBUFFERPOOL; roughly ${estText} on an idle server). Executes a single bounded query against sys.dm_os_buffer_descriptors with OPTION (MAXDOP 1) and a ${bufferPoolBudgetSeconds} s timeout (never repeated automatically).`
  }
  return `This executes a single bounded query against sys.dm_os_buffer_descriptors with OPTION (MAXDOP 1) and a ${bufferPoolBudgetSeconds} s timeout (never repeated automatically). On servers with very large buffer pools (hundreds of GiB), scanning all buffer descriptors may add CPU/latch pressure or exceed the ${bufferPoolBudgetSeconds} s budget.`
}

const liveViews: Readonly<Record<MemoryLiveTable, { readonly label: string; readonly empty: string; readonly status: (facts: TableFacts) => string }>> = {
  tempdbSpace: {
    label: 'TempDB Files',
    empty: 'No TempDB data files were reported by tempdb.sys.dm_db_file_space_usage.',
    status: tempdbSpaceStatus
  },
  tempdbSessions: {
    label: 'TempDB Sessions',
    empty: 'No sessions are currently holding TempDB space.',
    status: tempdbSessionsStatus
  },
  memoryClerks: {
    label: 'Memory Clerks',
    empty: 'No memory clerks reported non-zero allocations.',
    status: memoryClerksStatus
  }
}

export function memoryEmptyNote(table: MemoryLiveTable, facts: TableFacts, problem: PaneProblem | undefined): string | undefined {
  return facts.rows === 0 && facts.live && !problem ? liveViews[table].empty : undefined
}

const sections = [
  { value: 'tempdbSpace', label: 'TempDB Files', title: 'Live TempDB data file space breakdown (tempdb.sys.dm_db_file_space_usage)' },
  { value: 'tempdbSessions', label: 'TempDB Sessions', title: 'Live top TempDB-consuming sessions (tempdb.sys.dm_db_session_space_usage and task space usage)' },
  { value: 'memoryClerks', label: 'Memory Clerks', title: 'Live top 30 memory clerks (sys.dm_os_memory_clerks)' },
  { value: 'bufferPool', label: 'Buffer Pool', title: 'Manual one-shot buffer pool snapshot (sys.dm_os_buffer_descriptors, MAXDOP 1 — never polled)' }
] as const satisfies readonly { readonly value: TempDbMemoryView; readonly label: string; readonly title: string }[]

export default function TempDbMemoryPane({ state, handle, snapshot }: {
  readonly state: MonitorState
  readonly handle: LiveHandle
  readonly snapshot: LiveSnapshot
}) {
  const { activity } = useWorkbench()
  const view = state.tempdbMemory
  const setView = (next: TempDbMemoryView) => activity.setTempDbMemoryView(state.id, next)
  const bufferPool = state.bufferPool
  const sectionId = useId()
  const why = activity.offlineReason(state.id), captureTitle = 'Capture a manual one-shot buffer pool breakdown (sys.dm_os_buffer_descriptors, OPTION (MAXDOP 1))'
  // The button a snapshot started or was cancelled from may go with it: focus then stays here, on the toolbar's.
  const capture = useRef<HTMLButtonElement>(null)
  const status = useRef(bufferPool.status)
  useEffect(() => {
    // Showing the pane is not one of those: the focus stays where it is.
    if (status.current === bufferPool.status) return
    status.current = bufferPool.status
    const active = capture.current?.ownerDocument.activeElement
    if (!active || active === active.ownerDocument.body) returnFocusTo(capture.current, undefined, { raise: false })
  }, [bufferPool.status])

  return <div className="activity-pane-content" data-activity-grid="tempdbMemory">
    <PaneTools label="TempDB and Memory views" end={bufferPool.status === 'loading'
      ? <button ref={capture} type="button" className="activity-tool" onClick={() => activity.cancelBufferPoolSnapshot(state.id)} title="Cancel the running buffer pool snapshot">
          <Icon name="debug-stop" /><span>Cancel Snapshot</span>
        </button>
      : <button ref={capture} type="button" className="activity-tool" disabled={!!why} onClick={() => { setView('bufferPool'); activity.askBufferPoolSnapshot(state.id) }} title={why ? `${captureTitle}\n${why}` : captureTitle}>
          <Icon name="database" /><span>{captureBufferPool}</span>
        </button>}>
      <Segmented id={sectionId} label="Section" value={view} onChange={next => setView(next as TempDbMemoryView)} segments={sections} />
    </PaneTools>
    {view === 'bufferPool'
      ? <BufferPoolView state={state} />
      : <MemoryLiveView table={view} state={state} handle={handle} snapshot={snapshot} />}
  </div>
}

function MemoryLiveView({ table, state, handle, snapshot }: {
  readonly table: MemoryLiveTable
  readonly state: MonitorState
  readonly handle: LiveHandle
  readonly snapshot: LiveSnapshot
}) {
  const { activity } = useWorkbench()
  const index = memoryTableIndex(table)
  const current = paneTable(handle, snapshot, probe, index)
  const problem = paneProblem(snapshot.probes[probe], index)
  const facts: TableFacts = {
    rows: current?.descriptor.rowsAvailable,
    truncated: current?.descriptor.truncated,
    waiting: paneWaiting(snapshot, probe),
    refused: problem?.kind === 'refused',
    live: snapshot.status === 'live' && snapshot.probes[probe]?.state === 'fresh'
  }
  const spec = liveViews[table]
  return <>
    <PaneState problem={problem} hasRows={!!current} waiting={facts.waiting} empty={memoryEmptyNote(table, facts, problem)}>
      <LiveGridPane key={table} live={handle} probe={probe} table={index} label={spec.label} state={activity.gridState(state.id, table)} />
    </PaneState>
    <PaneStatus problem={problem} hasRows={!!current}>{spec.status(facts)}</PaneStatus>
  </>
}

function BufferPoolView({ state }: { readonly state: MonitorState }) {
  const { activity } = useWorkbench()
  const why = activity.offlineReason(state.id)
  const panel = state.bufferPool
  const table = useMemo(() => bufferPoolTable(panel.result?.databases ?? []), [panel.result])

  return <>
    <div className="activity-pane-grid" data-activity-buffer-pool={panel.status}>
      {panel.status === 'idle' && <EmptyState icon="database" title="Buffer Pool Snapshot (Manual One-Shot)"
        detail="Reading sys.dm_os_buffer_descriptors scans all buffer pool pages and can briefly contend on large-RAM servers, so Varia never polls it on a live timer. Run a bounded one-shot snapshot with OPTION (MAXDOP 1) only when you need it."
        actions={[{ label: captureBufferPool, disabled: !!why, title: why, run: () => activity.askBufferPoolSnapshot(state.id) }]} />}
      {panel.status === 'loading' && <EmptyState icon="loading" title="Capturing Buffer Pool Snapshot…"
        detail={`Scanning sys.dm_os_buffer_descriptors with OPTION (MAXDOP 1) (at most ${bufferPoolBudgetSeconds} s)…`}
        actions={[{ label: 'Cancel', run: () => activity.cancelBufferPoolSnapshot(state.id) }]} />}
      {panel.status === 'failed' && <div className="activity-pane-notice">
        <InlineError message={panel.error ?? 'Buffer pool snapshot could not be captured.'}
          actions={[
            { label: 'Try Again', run: () => { void activity.captureBufferPoolSnapshot(state.id) } },
            ...panel.result ? [{ label: 'Show Last Snapshot', run: () => activity.cancelBufferPoolSnapshot(state.id) }] : []
          ]} />
      </div>}
      {panel.status === 'ready' && panel.result && <div className="activity-pane-rows">
        <LocalGrid table={table} label="Buffer Pool by Database" preset="page" suggestedName="buffer-pool-snapshot"
          empty="No pages were reported in the buffer pool." />
      </div>}
    </div>
    <p className="activity-pane-status">{bufferPoolStatus(panel)}</p>
  </>
}
