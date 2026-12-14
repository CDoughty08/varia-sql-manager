// Multi-Server / Fleet SQL Server Agent Job Activity Monitor (QOL-19, docs/sql-server-agent.md).
// Unified Calm Pro dashboard reusing Varia's pooled `GridView` (no React per row), `LiveService` `agent.jobs`
// subscriptions (capped at 16 default / 24 max, >= 15 s poll), KPI tiles, server filter chips, prepended Server
// column with [ENV] badge + color dot, and safe per-server bulk actions via `ActionService`.
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { agentLimits } from '../../../shared/agent/catalog'
import {
  fleetJobActivityTitle, fleetLimits, fleetMaxServerChoices, fleetPollIntervalChoices,
  groupFleetSelection, serverHasIssue,
  type FleetBulkPlan, type FleetJobRow, type FleetOutcomeFilter, type FleetServerState
} from '../../../shared/agent/fleet'
import { agentBulkTitles, type AgentBulkVerb } from '../../../shared/agent/jobs'
import { environmentTag } from '../../../shared/environments'
import { maxClipboardText, type ResultDescriptor } from '../../../shared/contracts'
import { limits as wire } from '../../../shared/ipc/wire/protocol'
import type { LiveTone } from '../../../shared/live/catalog'
import { boundTable, LocalCopyTooLarge, localCopyText, type LocalTableData } from '../../../shared/results/local-table'
import { resolveCopyFormat } from '../../../shared/results/text-writer'
import { onUnexpectedError } from '../core/errors'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import EnvironmentTag from '../EnvironmentTag'
import { gridTarget } from '../grid/anchor'
import { beginCopy, latestCopy } from '../grid/copy-generation'
import GridShell, { GridErrorBoundary, instanceKey, type GridShellApi, type GridSpec } from '../grid/GridShell'
import type { GridView, HeaderSortKey } from '../grid/GridView'
import { localDescriptor, LocalSource, sortOrder, type LocalSortKey } from '../grid/local-source'
import { copyPlan, hasOverlappingCopyBlocks, isSingleCellSelection, overlappingSelectionMessage, type GridSelection } from '../grid/selection'
import { cycleSortKeys, sortKeysBy } from '../grid/sort-keys'
import { remapSelection } from '../grid/swap'
import Icon from '../Icon'
import DocumentFrame from '../kit/DocumentFrame'
import EmptyState from '../kit/EmptyState'
import StateChipPopover from '../kit/StateChipPopover'
import Tile, { tileName } from '../kit/Tile'
import { registerLiveOutput, type LiveOutput } from '../menus/targets'
import type { GridViewState } from '../results/ResultsService'
import { formatCount, plural } from '../results/status'
import type { FleetBulkLine, FleetBulkRun } from './FleetJobActivityService'
import { selectionRows, type BulkLineState, type SelectedJob } from './JobActivityService'
import { FleetSuspendSnapshotsChip, SuspendJobsDialog } from './SuspendSnapshotChip'

const maxSortKeys = 4
const localCopyBytes = Math.min(maxClipboardText, wire.jobs.copyBytes)
const unsorted: readonly LocalSortKey[] = []
const toneWords: Partial<Record<LiveTone, string>> = { error: 'last run failed', running: 'running', warning: 'between retries', muted: 'disabled' }
const toneLabel = (tone: LiveTone): string | undefined => toneWords[tone]
const lineWords: Readonly<Record<BulkLineState, string>> = { waiting: 'Waiting', running: 'Running…', done: 'Done', failed: 'Failed', skipped: 'Not sent' }

const fleetColumns: LocalTableData['columns'] = [
  { name: 'Server' },
  { name: 'Name' },
  { name: 'Enabled' },
  { name: 'Status' },
  { name: 'Step' },
  { name: 'Last Run Outcome' },
  { name: 'Last Run' },
  { name: 'Running For' },
  { name: 'Next Run' },
  { name: 'Category' },
  { name: 'Runnable' },
  { name: 'Scheduled' },
  { name: 'Owner' },
  { name: 'Job ID' },
  { name: 'Created' },
  { name: 'tone' }
]
const visibleColumns = fleetColumns.length - 1

function fleetDescriptor(table: LocalTableData, truncatedCells = 0): ResultDescriptor {
  const base = localDescriptor(table, truncatedCells)
  const columns = base.columns.map((column, index) => index === visibleColumns ? { ...column, role: 'tone' as const } : column)
  return { ...base, columns }
}

function buildFleetTable(rows: readonly FleetJobRow[]): LocalTableData {
  return {
    columns: fleetColumns,
    rows: rows.map(row => [
      row.serverLabel,
      row.name,
      row.enabled,
      row.status,
      row.step,
      row.lastOutcome,
      row.lastRun,
      row.elapsed,
      row.nextRun,
      row.category,
      row.runnable,
      row.scheduled,
      row.owner,
      row.jobId,
      row.created,
      row.tone
    ])
  }
}

export interface BoundedFleetTable {
  readonly bound: ReturnType<typeof boundTable>
  readonly displayedRows: readonly FleetJobRow[]
  readonly totalRows: number
  readonly hiddenRows: number
  readonly hiddenByServer: readonly { readonly connectionId: string; readonly label: string; readonly hidden: number }[]
}

/**
 * Slices filtered Fleet rows to `fleetLimits.maxGridRows` (10,000) before mapping to `LocalTableData` and runs
 * `boundTable()`, returning exact displayed vs hidden row counts so truncation is NEVER silent and `buildFleetTable`
 * / `buildFleetRowRemap` never process rows past the grid cap.
 */
export function buildBoundedFleetTable(rows: readonly FleetJobRow[]): BoundedFleetTable {
  const capped = rows.length > fleetLimits.maxGridRows ? rows.slice(0, fleetLimits.maxGridRows) : rows
  const bound = boundTable(buildFleetTable(capped))
  const displayedCount = bound.rows.length
  const displayedRows = displayedCount === capped.length ? capped : capped.slice(0, displayedCount)
  const hiddenRows = Math.max(0, rows.length - displayedCount)
  const hiddenByServer: { readonly connectionId: string; readonly label: string; readonly hidden: number }[] = []
  if (hiddenRows > 0) {
    const counts = new Map<string, { label: string; hidden: number }>()
    for (let i = displayedCount; i < rows.length; i++) {
      const row = rows[i]!
      const entry = counts.get(row.connectionId)
      if (entry) entry.hidden++
      else counts.set(row.connectionId, { label: row.serverLabel, hidden: 1 })
    }
    for (const [connectionId, info] of counts) hiddenByServer.push({ connectionId, label: info.label, hidden: info.hidden })
  }
  return { bound, displayedRows, totalRows: rows.length, hiddenRows, hiddenByServer }
}

interface FleetGridProps {
  readonly bound: ReturnType<typeof boundTable>
  readonly rows: readonly FleetJobRow[]
  readonly state: GridViewState
  readonly onSelection: (selected: readonly FleetJobRow[]) => void
  readonly onActivate: (row: FleetJobRow) => void
}

/**
 * Key-based row remap for FleetGrid swaps: when the table changes (live tick or filter update), maps each previously
 * selected view row through its stable `FleetJobRow.rowKey` to its new view row, returning -1 if that job left the view
 * so selection NEVER silently shifts onto another server or Production job.
 */
export function buildFleetRowRemap(
  oldRows: readonly Pick<FleetJobRow, 'rowKey'>[],
  oldRowOf: (viewRow: number) => number,
  nextRows: readonly Pick<FleetJobRow, 'rowKey'>[],
  nextRowOf: (viewRow: number) => number,
  sameTable: boolean
): (oldViewRow: number) => number {
  if (sameTable) {
    const place = new Int32Array(nextRows.length)
    for (let viewRow = 0; viewRow < nextRows.length; viewRow++) place[nextRowOf(viewRow)] = viewRow
    return oldViewRow => oldViewRow < 0 || oldViewRow >= oldRows.length ? -1 : (place[oldRowOf(oldViewRow)] ?? -1)
  }
  const nextViewByKey = new Map<string, number>()
  for (let viewRow = 0; viewRow < nextRows.length; viewRow++) {
    const item = nextRows[nextRowOf(viewRow)]
    if (item) nextViewByKey.set(item.rowKey, viewRow)
  }
  return oldViewRow => {
    if (oldViewRow < 0 || oldViewRow >= oldRows.length) return -1
    const prevItem = oldRows[oldRowOf(oldViewRow)]
    return prevItem ? (nextViewByKey.get(prevItem.rowKey) ?? -1) : -1
  }
}

function FleetGridBody({ bound, rows, state, onSelection, onActivate }: FleetGridProps) {
  const { commands, platform, settings } = useWorkbench()
  const [keys, setKeys] = useState<readonly LocalSortKey[]>(unsorted)
  const [notice, setNotice] = useState<{ readonly text: string; readonly error?: boolean }>()
  const apiRef = useRef<GridShellApi | undefined>(undefined)
  // Keep `{ source, rows }` paired atomically so selection, decoration, and activation never read mismatched rows/source.
  const dataRef = useRef<{ source?: LocalSource; rows: readonly FleetJobRow[] }>({ rows })
  const latest = useRef({ onSelection, onActivate })
  latest.current = { onSelection, onActivate }
  const sourceKeys = useRef(keys)

  const reportSelection = useCallback((source: LocalSource | undefined, sourceRows: readonly FleetJobRow[], selection: GridSelection | undefined) => {
    if (!source || !selection) { latest.current.onSelection([]); return }
    const count = source.table.rows.length
    if (count === 0) { latest.current.onSelection([]); return }
    // Read selected rows up to a generous multi-server cap (24 * 100 + 1).
    const cap = fleetLimits.maxServersCap * agentLimits.startJobs + 1
    const indexes = selectionRows(selection, count, visibleColumns, cap)
    const picked: FleetJobRow[] = []
    for (const viewRow of indexes) {
      const dataRow = source.rowOf(viewRow)
      const item = sourceRows[dataRow]
      if (item) picked.push(item)
    }
    latest.current.onSelection(picked)
  }, [])

  const decorateCell = useCallback((viewRow: number, column: number) => {
    if (column !== 0) return undefined
    const { source, rows: currentRows } = dataRef.current
    if (!source) return undefined
    const item = currentRows[source.rowOf(viewRow)]
    if (!item) return undefined
    const tag = environmentTag(item.serverEnvironment)
    if (!item.serverColor && !tag) return undefined
    return {
      ...(item.serverColor ? { dotColor: item.serverColor } : {}),
      ...(tag ? { badgeText: tag.text, badgeTone: tag.tone } : {})
    }
  }, [])

  const mount = (create: (spec: GridSpec) => GridView) => {
    if (state.selection) state.selection = remapSelection(state.selection, row => row, bound.rows.length, visibleColumns)
    const source = new LocalSource(bound, sortOrder(bound, keys), bound.cutCells, bound.cut)
    dataRef.current = { source, rows }
    sourceKeys.current = keys
    const view = create({
      handle: source,
      descriptor: fleetDescriptor(bound, bound.cutCells),
      state,
      entry: 'fleet',
      resultNumber: 1,
      resultCount: 1,
      label: 'Fleet Agent jobs',
      showTypes: false,
      clipboardKeys: false,
      sortable: true,
      toneLabel,
      cellDecorator: decorateCell,
      onSelection: selection => reportSelection(dataRef.current.source, dataRef.current.rows, selection),
      onCopy: headers => { void commands.execute(headers ? 'output.copyWithHeaders' : 'output.copy', undefined, 'keybinding') },
      onEscape: () => false
    })
    reportSelection(source, rows, view.currentSelection())
    return () => { view.dispose(); dataRef.current = { source: undefined, rows: dataRef.current.rows } }
  }

  useLayoutEffect(() => {
    const view = apiRef.current?.view()
    const { source: old, rows: oldRows } = dataRef.current
    if (!view || !old || (sourceKeys.current === keys && old.table === bound && oldRows === rows)) return
    const order = sortOrder(bound, keys)
    const sameTable = old.table === bound && oldRows === rows
    sourceKeys.current = keys
    const next = new LocalSource(bound, order, bound.cutCells, bound.cut)
    const mapRow = buildFleetRowRemap(oldRows, row => old.rowOf(row), rows, row => next.rowOf(row), sameTable)
    dataRef.current = { source: next, rows }
    view.swap(next, fleetDescriptor(bound, bound.cutCells), mapRow)
    reportSelection(next, rows, view.currentSelection())
  }, [bound, keys, rows, reportSelection])

  const sortBy = useCallback((column: number | undefined, descending = false, add = false) =>
    setKeys(current => column === undefined ? unsorted : sortKeysBy(current, column, descending ? 'descending' : 'ascending', add, maxSortKeys, desc => ({ column, descending: desc }))), [])

  const output = useMemo<LiveOutput>(() => {
    const view = () => apiRef.current?.view()
    const hasRows = () => bound.rows.length > 0
    return {
      sortable: true,
      filterable: false,
      hasRows,
      hasSelection: () => hasRows() && !!view()?.currentSelection(),
      hasSingleColumnSelection: () => false,
      activeColumn: () => view()?.currentSelection()?.active.column,
      columnName: column => fleetColumns[column]?.name,
      canSort: column => column >= 0 && column < visibleColumns,
      canFilter: () => false,
      sorted: () => keys.length > 0,
      filtered: () => false,
      copy: (headers, format, options) => {
        const source = dataRef.current.source, selection = view()?.currentSelection()
        if (!source || !selection) return
        const rowCount = source.order?.length ?? source.table.rows.length
        if (hasOverlappingCopyBlocks(selection, visibleColumns, rowCount)) {
          setNotice({ text: overlappingSelectionMessage, error: true })
          return
        }
        const parts = copyPlan(selection, visibleColumns)
        if (!parts.length) return
        setNotice(undefined)
        const resolvedFormat = format ?? resolveCopyFormat({
          headers,
          singleCell: isSingleCellSelection(selection, rowCount, visibleColumns),
          multiline: settings.getSnapshot().values['queryResults.grid.copyMultiline']
        })
        const visibleTable: LocalTableData = {
          columns: source.table.columns.slice(0, visibleColumns),
          rows: source.table.rows.map(row => row.slice(0, visibleColumns))
        }
        const copy = beginCopy()
        void localCopyText(visibleTable, parts, {
          headers,
          crlf: platform === 'win32',
          format: resolvedFormat,
          ...(options?.dialect ? { dialect: options.dialect } : {}),
          ...(options?.tableName !== undefined ? { tableName: options.tableName } : {}),
          ...(options?.distinct ? { distinct: true } : {}),
          ...source.order ? { order: source.order } : {},
          maxBytes: localCopyBytes
        }).then(async copied => {
          if (!latestCopy(copy)) return
          const written = await window.varia.writeClipboardText(copied.text)
          if (!written.ok) setNotice({ text: `Could not copy: ${written.error}`, error: true })
        }).catch(error => {
          if (!latestCopy(copy)) return
          if (error instanceof LocalCopyTooLarge) setNotice({ text: 'The selection is too large to copy.', error: true })
          else onUnexpectedError(error)
        })
      },
      selectAll: () => view()?.selectAll(),
      sort: (column, descending, add) => sortBy(column, descending, add),
      clearSort: () => sortBy(undefined),
      fitColumn: column => view()?.fitColumn(column),
      filterColumn: () => {},
      clearFilters: () => {},
      canSave: () => false,
      save: () => {},
      canFind: () => false,
      find: () => {}
    }
  }, [bound, keys, platform, settings, sortBy])

  const [root, setRoot] = useState<HTMLDivElement | null>(null)
  useEffect(() => root ? registerLiveOutput(root, output) : undefined, [output, root])
  const onApi = useCallback((api: GridShellApi | undefined) => { apiRef.current = api }, [])
  const headerSort = useMemo<HeaderSortKey[]>(() => keys.map(key => ({ column: key.column, descending: key.descending })), [keys])

  const activateActive = () => {
    const { source, rows: currentRows } = dataRef.current
    const selection = apiRef.current?.view()?.currentSelection()
    if (!source || !selection) return false
    const row = selection.active.row
    if (row < 0 || row >= source.table.rows.length) return false
    const item = currentRows[source.rowOf(row)]
    if (!item) return false
    latest.current.onActivate(item)
    return true
  }

  return <GridShell
    mountKey={`fleet|${instanceKey(state)}`}
    mount={mount}
    onApi={onApi}
    contents="rows"
    frameProps={{ className: 'local-grid fleet-grid', 'data-local-grid': 'page' }}
    rootProps={{
      'aria-label': 'Fleet Agent jobs',
      'data-output-view': 'live',
      onKeyDown: event => {
        if (event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.key !== 'Enter') return
        if (activateActive()) { event.preventDefault(); event.stopPropagation() }
      },
      onDoubleClick: event => {
        const el = event.currentTarget
        if (event.button !== 0 || !el.ownerDocument.elementsFromPoint(event.clientX, event.clientY).some(node => el.contains(node) && gridTarget(el, node).target?.row !== undefined)) return
        if (activateActive()) { event.preventDefault(); event.stopPropagation() }
      }
    }}
    rootRef={setRoot}
    sort={headerSort}
    onSort={(column, add) => setKeys(current => cycleSortKeys(current, column, add, maxSortKeys, descending => ({ column, descending })))}
    strip={notice ? { text: notice.text, ...(notice.error ? { error: true } : {}) } : undefined}
  />
}

function FleetGrid(props: FleetGridProps) {
  return <GridErrorBoundary contents="rows" frameProps={{ className: 'local-grid fleet-grid', 'data-local-grid': 'page' }}>
    <FleetGridBody {...props} />
  </GridErrorBoundary>
}

function ProductionBulkModal({ open, verb, plan, onCancel, onConfirm }: {
  readonly open: boolean
  readonly verb: AgentBulkVerb
  readonly plan: FleetBulkPlan
  readonly onCancel: () => void
  readonly onConfirm: () => void
}) {
  const titleId = useId()
  const cancelRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (open) cancelRef.current?.focus({ preventScroll: true })
  }, [open])
  if (!open) return null
  const verbTitle = agentBulkTitles[verb].dialog
  return <div className="modal-backdrop" role="presentation" onClick={event => { if (event.target === event.currentTarget) onCancel() }}>
    <div className="modal agent-suspend-modal" role="dialog" aria-modal="true" aria-labelledby={titleId}
      onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); onCancel() } }}>
      <div className="modal-header">
        <h2 id={titleId}>Confirm {verbTitle} on Production</h2>
      </div>
      <div className="modal-body">
        <p className="agent-suspend-prod-warn" role="note">
          <Icon name="warning" /><strong>Production targets included:</strong> {verbTitle} will run across {formatCount(plan.totalJobs)} {plural(plan.totalJobs, 'job')} on {formatCount(plan.groups.length)} {plural(plan.groups.length, 'server')} ({formatCount(plan.productionServers.length)} Production).
        </p>
        <ul className="fleet-confirm-servers">
          {plan.groups.map(group => (
            <li key={group.connectionId}>
              <span>{group.serverLabel}</span>
              {group.environment && <EnvironmentTag environment={group.environment} place="list" />}
              <span className="fleet-confirm-count">{formatCount(group.jobs.length)} {plural(group.jobs.length, 'job')}</span>
            </li>
          ))}
        </ul>
      </div>
      <div className="modal-footer">
        <button ref={cancelRef} type="button" onClick={onCancel}>Cancel</button>
        <button type="button" className="danger" onClick={onConfirm}>Run {verbTitle}</button>
      </div>
    </div>
  </div>
}

const FleetBulkLineItem = memo(function FleetBulkLineItem({ line }: { readonly line: FleetBulkLine }) {
  return <li data-state={line.state}>
    <span className="agent-bulk-server">{line.serverLabel}</span>
    <span className="agent-bulk-name">{line.name}</span>
    <span className="agent-bulk-state">{lineWords[line.state]}</span>
    {line.message && <span className="agent-bulk-message">{line.message}</span>}
  </li>
})

function FleetBulkResults({ bulk, onStop, onClose }: { readonly bulk?: FleetBulkRun; readonly onStop: () => void; readonly onClose: () => void }) {
  if (!bulk) return null
  const done = bulk.lines.filter(line => line.state === 'done').length
  const failed = bulk.lines.filter(line => line.state === 'failed').length
  const title = agentBulkTitles[bulk.verb].dialog
  return <section className="agent-bulk" aria-label={title}>
    <div className="agent-bulk-head">
      <strong>{title}</strong>
      <span>{bulk.running ? `${done + failed} of ${bulk.lines.length}` : `${done} done${failed ? `, ${failed} failed` : ''}`}</span>
      {bulk.running && <button type="button" disabled={bulk.stopping} onClick={onStop}>{bulk.stopping ? 'Stopping…' : 'Stop'}</button>}
      <button type="button" onClick={onClose} disabled={bulk.running && bulk.stopping}>Close</button>
    </div>
    <ol className="agent-bulk-lines" role="log" aria-label={`${title} results`}>
      {bulk.lines.map(line => <FleetBulkLineItem key={line.rowKey} line={line} />)}
    </ol>
  </section>
}

function serverChipTitle(server: FleetServerState): string {
  const parts = [server.label]
  if (server.environment) parts.push(`${server.environment} environment`)
  if (server.status === 'denied') parts.push('No access to msdb Agent jobs')
  else if (server.status === 'error' && server.error) parts.push(server.error)
  else if (server.availability === 'stopped') parts.push('SQL Server Agent stopped')
  else if (server.availability === 'xpsOff') parts.push('Agent XPs off')
  else parts.push(`${server.jobCount} ${plural(server.jobCount, 'job')}, ${server.runningCount} running, ${server.failedCount} failed`)
  return parts.join(' · ')
}

export default function FleetJobActivity({ documentId }: { readonly documentId: string }) {
  const workbench = useWorkbench()
  const service = workbench.fleetJobActivity
  const state = useServiceSnapshot(service)
  const [capOpen, setCapOpen] = useState(false)
  const [truncOpen, setTruncOpen] = useState(false)
  const [configOpen, setConfigOpen] = useState(false)
  const [searchDraft, setSearchDraft] = useState(state.filter.text)
  // Snapshot modal targets at open time so live ticks cannot mutate targets underneath an open confirmation dialog.
  const [pendingProdBulk, setPendingProdBulk] = useState<{ readonly verb: AgentBulkVerb; readonly plan: FleetBulkPlan; readonly rows: readonly FleetJobRow[] } | undefined>(undefined)
  const [pendingSuspend, setPendingSuspend] = useState<{ readonly serverLabel: string; readonly isProduction: boolean; readonly jobs: readonly FleetJobRow[]; readonly selected: readonly SelectedJob[] } | undefined>(undefined)
  const searchId = useId()
  const outcomeId = useId()

  useEffect(() => { setSearchDraft(state.filter.text) }, [state.filter.text])
  useEffect(() => {
    if (searchDraft === state.filter.text) return
    const timer = window.setTimeout(() => service.setText(searchDraft), 120)
    return () => window.clearTimeout(timer)
  }, [searchDraft, state.filter.text, service])

  const fleetTable = useMemo(() => buildBoundedFleetTable(state.filteredRows), [state.filteredRows])
  const truncatedServers = useMemo(() => state.servers.filter(server => server.truncated), [state.servers])
  const pollChoices = useMemo(() => (
    (fleetPollIntervalChoices as readonly number[]).includes(state.pollIntervalMs)
      ? [...fleetPollIntervalChoices]
      : [...fleetPollIntervalChoices, state.pollIntervalMs].sort((a, b) => a - b)
  ), [state.pollIntervalMs])
  const maxServerChoices = useMemo(() => (
    (fleetMaxServerChoices as readonly number[]).includes(state.maxServers)
      ? [...fleetMaxServerChoices]
      : [...fleetMaxServerChoices, state.maxServers].sort((a, b) => a - b)
  ), [state.maxServers])

  const handleSelection = useCallback((rows: readonly FleetJobRow[]) => service.setSelection(rows), [service])
  const handleActivate = useCallback((row: FleetJobRow) => {
    try { workbench.jobDocuments.openJob(row.connectionId, row.name) }
    catch (error) { workbench.commands.reportError(error instanceof Error ? error.message : 'The job could not be opened.') }
  }, [workbench])

  if (state.documentId !== documentId) {
    return <EmptyState className="workspace-empty" icon="agent-activity" title={fleetJobActivityTitle} detail="This document has closed." />
  }

  const bulkPlan = groupFleetSelection(state.selectedRows)
  const bulkWhy = service.bulkUnavailable()
  const singleSelected = state.selectedRows.length === 1 ? state.selectedRows[0] : undefined
  const singleServerGroup = bulkPlan.groups.length === 1 ? bulkPlan.groups[0] : undefined
  const activeFilterCount = (state.filter.view !== 'all' ? 1 : 0) + (state.filter.serverIds.length > 0 ? 1 : 0) + (state.filter.outcome ? 1 : 0) + (state.filter.text.trim() ? 1 : 0)
  const pollSeconds = Math.round(state.pollIntervalMs / 1000)

  const triggerBulk = (verb: AgentBulkVerb) => {
    if (service.bulkUnavailable(verb)) return
    const rowsSnapshot = [...state.selectedRows]
    const planSnapshot = groupFleetSelection(rowsSnapshot)
    if (planSnapshot.productionServers.length > 0) {
      setPendingProdBulk({ verb, plan: planSnapshot, rows: rowsSnapshot })
      return
    }
    void service.runBulk(verb, rowsSnapshot)
  }

  const openSelectedHistory = () => {
    if (!singleServerGroup) return
    try {
      workbench.logViewer.open(singleServerGroup.connectionId, { jobs: singleServerGroup.jobs.map(job => job.jobId) })
    } catch (error) {
      workbench.commands.reportError(error instanceof Error ? error.message : 'The Log File Viewer could not open.')
    }
  }

  const openSuspendModal = () => {
    if (!singleServerGroup || bulkWhy) return
    const jobsSnapshot = [...singleServerGroup.jobs]
    const selectedSnapshot: SelectedJob[] = jobsSnapshot.map(row => ({
      id: row.jobId,
      name: row.name,
      enabled: row.enabled === 'Yes',
      status: row.status,
      lastRun: row.lastRun,
      owner: row.owner,
      category: row.category
    }))
    setPendingSuspend({
      serverLabel: singleServerGroup.serverLabel,
      isProduction: singleServerGroup.isProduction,
      jobs: jobsSnapshot,
      selected: selectedSnapshot
    })
  }

  const allPaused = state.servers.length > 0 && state.servers.every(server => server.status === 'paused')
  const pill = <span className="live-pill" data-state={allPaused ? 'paused' : state.servers.length > 0 ? 'live' : 'paused'}>
    <Icon name={allPaused ? 'debug-pause' : 'pulse'} />
    <span>{state.servers.length > 0 ? `${formatCount(state.servers.length)} ${plural(state.servers.length, 'server')} · ${pollSeconds}s` : 'No Agent servers'}</span>
  </span>

  const verbs = [{ command: 'agent.refreshFleetJobs' as const, args: { tabId: documentId }, label: 'Refresh' }]

  return <DocumentFrame
    id={`agent-fleet-${documentId}`}
    title={fleetJobActivityTitle}
    subtitle="SQL Server Agent"
    crumbs={[{ label: 'Fleet' }, { label: 'SQL Server Agent' }]}
    state={pill}
    verbs={verbs}
    attributes={{ 'data-agent-fleet': documentId }}
  >
    <div className="agent-jobs fleet-jobs">
      <div className="agent-tiles" role="group" aria-label="Fleet job counts">
        <button type="button" className="agent-tile" data-tone="accent" aria-pressed={state.filter.view === 'running'}
          aria-label={tileName({ caption: 'Running', value: formatCount(state.kpis.running) })}
          title={state.filter.view === 'running' ? 'Show every job' : 'Show only running jobs across the fleet'}
          onClick={() => service.toggleView('running')}>
          <Tile caption="Running" value={formatCount(state.kpis.running)} />
        </button>
        <button type="button" className="agent-tile" data-tone="error" aria-pressed={state.filter.view === 'failed'}
          aria-label={tileName({ caption: 'Failed', value: formatCount(state.kpis.failed) })}
          title={state.filter.view === 'failed' ? 'Show every job' : 'Show only jobs whose last run failed'}
          onClick={() => service.toggleView('failed')}>
          <Tile caption="Failed" value={formatCount(state.kpis.failed)} />
        </button>
        <button type="button" className="agent-tile" data-tone="muted" aria-pressed={state.filter.view === 'disabled'}
          aria-label={tileName({ caption: 'Disabled', value: formatCount(state.kpis.disabled) })}
          title={state.filter.view === 'disabled' ? 'Show every job' : 'Show only disabled jobs'}
          onClick={() => service.toggleView('disabled')}>
          <Tile caption="Disabled" value={formatCount(state.kpis.disabled)} />
        </button>
        <button type="button" className="agent-tile" data-tone={state.kpis.serversWithIssues > 0 ? 'warning' : 'accent'}
          aria-pressed={state.filter.serverIds.length > 0}
          aria-label={tileName({
            caption: 'Servers',
            value: state.kpis.serversWithIssues > 0
              ? `${formatCount(state.kpis.serversActive)} active · ${formatCount(state.kpis.serversWithIssues)} ${plural(state.kpis.serversWithIssues, 'issue')}`
              : `${formatCount(state.kpis.serversActive)} active`
          })}
          title="Click to clear server filter chips"
          onClick={() => service.clearServerFilter()}>
          <Tile
            caption="Servers"
            value={state.kpis.serversWithIssues > 0
              ? `${formatCount(state.kpis.serversActive)} · ${formatCount(state.kpis.serversWithIssues)} ${plural(state.kpis.serversWithIssues, 'issue')}`
              : `${formatCount(state.kpis.serversActive)} active`}
          />
        </button>
      </div>

      {state.servers.length > 0 && <div className="fleet-server-chips" role="group" aria-label="Filter by server">
        {state.servers.map(server => {
          const active = state.filter.serverIds.includes(server.connectionId)
          const issue = serverHasIssue(server)
          return <button key={server.connectionId} type="button" className="fleet-server-chip"
            aria-pressed={active}
            data-issue={issue ? '' : undefined}
            title={serverChipTitle(server)}
            onClick={() => service.toggleServerFilter(server.connectionId)}>
            {server.color && <span className="connection-swatch" style={{ backgroundColor: server.color }} aria-hidden="true" />}
            <span className="fleet-server-chip-name">{server.label}</span>
            {server.environment && <EnvironmentTag environment={server.environment} place="list" />}
            <span className="fleet-server-chip-count">
              {server.status === 'denied' ? 'No access'
                : server.status === 'error' ? 'Error'
                : server.availability === 'stopped' ? 'Stopped'
                : server.availability === 'xpsOff' ? 'XPs off'
                : formatCount(server.jobCount)}
            </span>
          </button>
        })}
        {state.scopedIds && state.scopedIds.length > 0 && (
          <button type="button" className="activity-tool fleet-include-all" onClick={() => service.includeAllServers()}
            title="Show all connected Agent-capable servers instead of only the multi-selected subset">
            Include all servers
          </button>
        )}
      </div>}

      <div className="agent-jobs-toolbar" role="toolbar" aria-label="Fleet job actions">
        <span className="activity-filter-box">
          <Icon name="search" />
          <label htmlFor={searchId} className="visually-hidden">Filter fleet jobs</label>
          <input id={searchId} type="search" spellCheck={false} placeholder="Filter fleet jobs" maxLength={128}
            value={searchDraft}
            onChange={event => {
              const next = event.target.value
              setSearchDraft(next)
              if (next === '' && state.filter.text !== '') service.setText('')
            }}
            onKeyDown={event => {
              if (event.key === 'Enter') { event.preventDefault(); service.setText(searchDraft) }
              else if (event.key === 'Escape' && searchDraft !== state.filter.text) { event.preventDefault(); event.stopPropagation(); setSearchDraft(state.filter.text) }
            }}
            onBlur={() => { if (searchDraft !== state.filter.text) service.setText(searchDraft) }} />
        </span>
        <label htmlFor={outcomeId} className="visually-hidden">Filter by last run outcome</label>
        <select id={outcomeId} className="activity-tool fleet-outcome-select" value={state.filter.outcome}
          onChange={event => service.setOutcome(event.target.value as FleetOutcomeFilter)}>
          <option value="">All outcomes</option>
          <option value="Failed">Failed</option>
          <option value="Succeeded">Succeeded</option>
          <option value="Canceled">Canceled</option>
          <option value="Unknown">Unknown</option>
        </select>
        <button type="button" className="activity-tool icon-only" disabled={activeFilterCount === 0 && searchDraft === state.filter.text}
          aria-label="Clear filters" title="Clear all fleet filters" onClick={() => { setSearchDraft(''); service.clearFilters() }}>
          <Icon name="clear-all" />
        </button>

        <span className="agent-jobs-toolbar-sep" aria-hidden="true" />
        <span className="agent-bulk-count">
          {bulkPlan.totalJobs > 0
            ? `${formatCount(bulkPlan.totalJobs)} ${plural(bulkPlan.totalJobs, 'job')} across ${formatCount(bulkPlan.groups.length)} ${plural(bulkPlan.groups.length, 'server')}`
            : 'Select jobs'}
        </span>
        <button type="button" className="activity-tool" disabled={!!bulkWhy} title={bulkWhy ?? 'Start selected jobs'}
          onClick={() => triggerBulk('startJob')}><Icon name="play" />Start</button>
        <button type="button" className="activity-tool" disabled={!!bulkWhy} title={bulkWhy ?? 'Stop selected jobs'}
          onClick={() => triggerBulk('stopJob')}><Icon name="debug-stop" />Stop</button>
        <button type="button" className="activity-tool" disabled={!!bulkWhy} title={bulkWhy ?? 'Enable selected jobs'}
          onClick={() => triggerBulk('enable')}><Icon name="check" />Enable</button>
        <button type="button" className="activity-tool" disabled={!!bulkWhy} title={bulkWhy ?? 'Disable selected jobs'}
          onClick={() => triggerBulk('disable')}><Icon name="circle-slash" />Disable</button>
        <button type="button" className="activity-tool"
          disabled={!singleServerGroup || !!bulkWhy}
          title={singleServerGroup ? `Suspend enabled jobs on ${singleServerGroup.serverLabel} with a restore snapshot` : 'Select jobs from a single server to record a maintenance suspend snapshot'}
          onClick={openSuspendModal}>
          <Icon name="circle-slash" />Suspend Jobs…
        </button>
        <button type="button" className="activity-tool" disabled={!singleSelected}
          title={singleSelected ? `Open ${singleSelected.name} on ${singleSelected.serverLabel}` : 'Select one job to open its properties'}
          onClick={() => { if (singleSelected) handleActivate(singleSelected) }}>
          <Icon name="go-to-file" />Open Job
        </button>
        <button type="button" className="activity-tool" disabled={state.selectedRows.length !== 1 && state.selectedRows.length !== 2}
          title={state.selectedRows.length === 2
            ? `Compare ${state.selectedRows[0]!.name} (${state.selectedRows[0]!.serverLabel}) with ${state.selectedRows[1]!.name} (${state.selectedRows[1]!.serverLabel})`
            : singleSelected
              ? `Compare ${singleSelected.name} across connected Agent servers`
              : 'Select one job to pick a comparison target, or two jobs to compare directly'}
          onClick={() => void workbench.commands.execute('agent.compareJob', { tabId: documentId }, 'toolbar')}>
          <Icon name="git-compare" />Compare…
        </button>
        <button type="button" className="activity-tool" disabled={!singleSelected}
          title={singleSelected ? `Copy ${singleSelected.name} to another Agent server with destination preflight` : 'Select one job to copy to another server'}
          onClick={() => void workbench.commands.execute('agent.copyJobToServer', { tabId: documentId }, 'toolbar')}>
          <Icon name="export" />Copy to Server…
        </button>
        <button type="button" className="activity-tool" disabled={!singleServerGroup}
          title={singleServerGroup ? `Open Log File Viewer on ${singleServerGroup.serverLabel}` : 'Select jobs from one server to view history'}
          onClick={openSelectedHistory}>
          <Icon name="history" />History
        </button>

        <span className="fleet-toolbar-spacer" aria-hidden="true" />

        <FleetSuspendSnapshotsChip />

        {(fleetTable.hiddenRows > 0 || truncatedServers.length > 0) && <StateChipPopover
          open={truncOpen}
          onOpenChange={setTruncOpen}
          tone="warning"
          placement="below"
          align="end"
          triggerClassName="fleet-cap-chip"
          triggerTitle={fleetTable.hiddenRows > 0
            ? `Showing ${formatCount(fleetTable.displayedRows.length)} of ${formatCount(fleetTable.totalRows)} matching jobs (${formatCount(fleetTable.hiddenRows)} truncated by the ${formatCount(fleetLimits.maxGridRows)}-row display limit)`
            : `${truncatedServers.length} ${plural(truncatedServers.length, 'server')} reached the 5,000-job per-server list limit`}
          triggerAriaLabel={fleetTable.hiddenRows > 0
            ? `Showing ${fleetTable.displayedRows.length} of ${fleetTable.totalRows} rows (${fleetTable.hiddenRows} truncated)`
            : `${truncatedServers.length} servers truncated at 5,000 jobs`}
          popoverClassName="fleet-cap-popover"
          popoverAriaLabel="Fleet row truncation"
          triggerContent={<><Icon name="warning" /><span>{fleetTable.hiddenRows > 0 ? `Showing ${formatCount(fleetTable.displayedRows.length)} of ${formatCount(fleetTable.totalRows)}` : `${truncatedServers.length} truncated`}</span></>}
        >
          <div className="agent-suspend-pop-head">
            <Icon name="warning" className="state-chip-popover-icon" />
            <div className="agent-suspend-pop-title">
              <strong>Fleet rows truncated</strong>
              <span>{fleetTable.hiddenRows > 0
                ? `${formatCount(fleetTable.hiddenRows)} ${plural(fleetTable.hiddenRows, 'job')} not shown in the grid`
                : `${truncatedServers.length} ${plural(truncatedServers.length, 'server')} reached the 5,000-job limit`}</span>
            </div>
          </div>
          {fleetTable.hiddenRows > 0 && <>
            <p className="agent-suspend-pop-summary">
              The Fleet grid displays up to {formatCount(fleetLimits.maxGridRows)} rows at once (KPIs and filters still cover all {formatCount(fleetTable.totalRows)} matching jobs). Filter by server or search text to view hidden rows.
            </p>
            <div className="agent-suspend-list-block">
              <div className="agent-suspend-list-title">Servers with hidden rows ({fleetTable.hiddenByServer.length})</div>
              <ul>
                {fleetTable.hiddenByServer.map(item => (
                  <li key={item.connectionId} className="fleet-trunc-row">
                    <span>{item.label}: {formatCount(item.hidden)} hidden</span>
                    <button type="button" onClick={() => {
                      service.selectOnlyServer(item.connectionId)
                      setTruncOpen(false)
                    }}>Show server</button>
                  </li>
                ))}
              </ul>
            </div>
          </>}
          {truncatedServers.length > 0 && <p className="agent-suspend-pop-summary">
            Per-server 5,000-job cap reached on: {truncatedServers.map(s => s.label).join(', ')}.
          </p>}
        </StateChipPopover>}

        {state.overflowServers.length > 0 && <StateChipPopover
          open={capOpen}
          onOpenChange={setCapOpen}
          tone="warning"
          placement="below"
          align="end"
          triggerClassName="fleet-cap-chip"
          triggerTitle={`${state.overflowServers.length} additional Agent-capable ${plural(state.overflowServers.length, 'server')} waiting past the active fleet cap (${state.maxServers})`}
          popoverClassName="fleet-cap-popover"
          popoverAriaLabel="Fleet server cap"
          triggerContent={<><Icon name="warning" /><span>Cap: {state.servers.length} of {state.servers.length + state.overflowServers.length}</span></>}
        >
          <div className="agent-suspend-pop-head">
            <Icon name="warning" className="state-chip-popover-icon" />
            <div className="agent-suspend-pop-title">
              <strong>Fleet subscription cap active</strong>
              <span>Showing {state.servers.length} of {state.servers.length + state.overflowServers.length} connected Agent servers</span>
            </div>
          </div>
          <p className="agent-suspend-pop-summary">
            Active Fleet subscriptions are capped at {state.maxServers} (maximum {fleetLimits.maxServersCap}) with a {pollSeconds} s poll interval to protect Varia's live-stream budget.
          </p>
          <div className="agent-suspend-list-block">
            <div className="agent-suspend-list-title">Waiting servers ({state.overflowServers.length})</div>
            <ul>
              {state.overflowServers.map(item => <li key={item.connectionId}>{item.label}</li>)}
            </ul>
          </div>
          {state.maxServers < fleetLimits.maxServersCap && <div className="agent-suspend-pop-actions">
            <button type="button" className="primary" onClick={() => { service.setMaxServers(fleetLimits.maxServersCap); setCapOpen(false) }}>
              Raise cap to {fleetLimits.maxServersCap}
            </button>
          </div>}
        </StateChipPopover>}

        <StateChipPopover
          open={configOpen}
          onOpenChange={setConfigOpen}
          tone="info"
          placement="below"
          align="end"
          triggerClassName="fleet-config-chip"
          triggerTitle="Configure Fleet poll interval (minimum 15 s) and active server cap (maximum 24)"
          popoverClassName="fleet-config-popover"
          popoverAriaLabel="Fleet polling settings"
          triggerContent={<><Icon name="settings-gear" /><span>{pollSeconds}s · max {state.maxServers}</span></>}
        >
          <div className="agent-suspend-pop-title">
            <strong>Fleet live budget</strong>
            <span>Protected against live stream starvation</span>
          </div>
          <label className="fleet-config-row">
            <span>Poll interval (≥ 15 s)</span>
            <select value={state.pollIntervalMs} onChange={event => service.setPollIntervalMs(Number(event.target.value))}>
              {pollChoices.map(ms => <option key={ms} value={ms}>{Math.round(ms / 1000)} seconds</option>)}
            </select>
          </label>
          <label className="fleet-config-row">
            <span>Max active servers (≤ 24)</span>
            <select value={state.maxServers} onChange={event => service.setMaxServers(Number(event.target.value))}>
              {maxServerChoices.map(cap => <option key={cap} value={cap}>{cap} {plural(cap, 'server')}</option>)}
            </select>
          </label>
          {state.excludedCount > 0 && <p className="agent-suspend-pop-summary">
            {formatCount(state.excludedCount)} connected non-Agent {plural(state.excludedCount, 'server')} (Express, Azure SQL DB, Synapse, Fabric, or BigQuery) excluded automatically.
          </p>}
        </StateChipPopover>
      </div>

      <div className="agent-jobs-grid">
        {state.servers.length === 0 ? (
          <EmptyState icon="agent-activity" title="No Agent-capable SQL Servers connected"
            detail="Connect to one or more SQL Server Standard, Enterprise, Developer, or Managed Instance servers. Express, Azure SQL Database, Synapse, Fabric, and BigQuery do not run SQL Server Agent." />
        ) : (
          <>
            <FleetGrid
              bound={fleetTable.bound}
              rows={fleetTable.displayedRows}
              state={service.gridState(documentId)}
              onSelection={handleSelection}
              onActivate={handleActivate}
            />
            {state.filteredRows.length === 0 && (
              <EmptyState className="agent-jobs-empty" icon="agent-activity"
                title={activeFilterCount > 0 ? 'No jobs match the fleet filters' : 'No jobs reported yet'}
                detail={activeFilterCount > 0 ? 'Clear filters to show jobs across all active servers.' : 'Waiting for connected servers to report their SQL Server Agent jobs.'}
                actions={activeFilterCount > 0 ? [{ label: 'Clear filters', run: () => service.clearFilters(), primary: true }] : []} />
            )}
          </>
        )}
      </div>

      <FleetBulkResults bulk={state.bulk} onStop={() => service.stopBulk()} onClose={() => service.closeBulk()} />

      {pendingProdBulk && <ProductionBulkModal
        open
        verb={pendingProdBulk.verb}
        plan={pendingProdBulk.plan}
        onCancel={() => { setPendingProdBulk(undefined); service.focus(documentId) }}
        onConfirm={() => {
          const confirmed = pendingProdBulk
          setPendingProdBulk(undefined)
          void service.runBulk(confirmed.verb, confirmed.rows)
        }}
      />}

      {pendingSuspend && <SuspendJobsDialog
        open
        serverLabel={pendingSuspend.serverLabel}
        isProduction={pendingSuspend.isProduction}
        selected={pendingSuspend.selected}
        onCancel={() => { setPendingSuspend(undefined); service.focus(documentId) }}
        onConfirm={async label => {
          const confirmed = pendingSuspend
          setPendingSuspend(undefined)
          try {
            const outcome = await service.suspendSingleServerSelection(label, confirmed.jobs)
            if (outcome.error) {
              workbench.notifications.notify({ severity: outcome.disabledCount > 0 || outcome.uncertainCount > 0 ? 'warning' : 'error', message: outcome.error })
            } else if (outcome.failedCount > 0 || outcome.skippedCount > 0 || outcome.uncertainCount > 0) {
              const parts: string[] = [`Suspended ${outcome.disabledCount} ${plural(outcome.disabledCount, 'job')} on ${confirmed.serverLabel} in snapshot "${outcome.snapshot?.label ?? label}"`]
              if (outcome.uncertainCount > 0) parts.push(`${outcome.uncertainCount} uncertain (recorded for restore check)`)
              if (outcome.failedCount > 0) parts.push(`${outcome.failedCount} failed`)
              if (outcome.skippedCount > 0) parts.push(`${outcome.skippedCount} not sent`)
              workbench.notifications.notify({ severity: 'warning', message: `${parts.join('; ')}.` })
            } else {
              const extra = outcome.alreadyDisabledCount > 0 ? ` (${outcome.alreadyDisabledCount} already disabled, untouched)` : ''
              workbench.notifications.notify({ severity: 'info', message: `Suspended ${outcome.disabledCount} ${plural(outcome.disabledCount, 'job')} on ${confirmed.serverLabel} in snapshot "${outcome.snapshot?.label ?? label}"${extra}.` })
            }
          } catch (error) {
            workbench.notifications.notify({ severity: 'error', message: error instanceof Error ? error.message : 'Could not suspend selected jobs.' })
          } finally {
            service.focus(documentId)
          }
        }}
      />}
    </div>
  </DocumentFrame>
}
