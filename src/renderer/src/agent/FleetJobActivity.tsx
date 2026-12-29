// Multi-Server / Fleet SQL Server Agent Job Activity Monitor (QOL-19, docs/sql-server-agent.md).
// Unified Calm Pro dashboard reusing Varia's pooled `GridView` (no React per row), `LiveService` `agent.jobs`
// subscriptions (capped at 16 default / 24 max, >= 15 s poll), KPI tiles, server filter chips, prepended Server
// column with [ENV] badge + color dot, and safe per-server bulk actions via `ActionService`.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { agentLimits } from '../../../shared/agent/catalog'
import {
  fleetJobActivityTitle, fleetLimits, fleetMaxServerChoices, fleetPollIntervalChoices,
  groupFleetSelection, serverHasIssue,
  type FleetBulkPlan, type FleetJobRow, type FleetOutcomeFilter, type FleetServerState
} from '../../../shared/agent/fleet'
import { agentBulkCommands, agentBulkFormVerbs, agentBulkTitles, type AgentBulkVerb } from '../../../shared/agent/jobs'
import { environmentTag } from '../../../shared/environments'
import { maxClipboardText, type ResultDescriptor } from '../../../shared/contracts'
import { limits as wire } from '../../../shared/ipc/wire/protocol'
import type { LiveTone } from '../../../shared/live/catalog'
import { boundTable, LocalCopyTooLarge, localCopyText, type LocalTableData } from '../../../shared/results/local-table'
import { resolveCopyFormat } from '../../../shared/results/text-writer'
import { onUnexpectedError } from '../core/errors'
import { listFocus } from '../core/focus'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import EnvironmentTag from '../EnvironmentTag'
import { gridTarget } from '../grid/anchor'
import { beginCopy, latestCopy } from '../grid/copy-generation'
import GridShell, { GridErrorBoundary, instanceKey, type GridShellApi, type GridSpec } from '../grid/GridShell'
import type { GridView, HeaderSortKey } from '../grid/GridView'
import { localDescriptor, LocalSource, sortOrder, type LocalSortKey } from '../grid/local-source'
import { copyPlan, hasOverlappingCopyBlocks, isSingleCellSelection, overlappingSelectionMessage, type GridSelection } from '../grid/selection'
import { cycleSortKeys, sortKeysBy } from '../grid/sort-keys'
import { pickedSelection } from '../grid/swap'
import Icon from '../Icon'
import SubDialog from '../dialogs/SubDialog'
import DocumentFrame from '../kit/DocumentFrame'
import EmptyState from '../kit/EmptyState'
import { useHeldFocus } from '../kit/held-focus'
import StateChipPopover from '../kit/StateChipPopover'
import Tile, { failureTone, tileName } from '../kit/Tile'
import SearchField from '../kit/SearchField'
import { onGridHeader, registerLiveOutput, type LiveOutput } from '../menus/targets'
import { useMenuTarget } from '../menus/useMenuTarget'
import type { GridViewState } from '../results/ResultsService'
import { formatCount, plural } from '../results/status'
import { agentDocumentArgs } from './document-args'
import { AgentBulkResults } from './AgentBulkResults'
import { selectionRows } from './JobActivityService'
import { bulkIcon, foldedVerbs, JobToolbarEnd, JobToolbarMenu, JobToolbarVerbs, useToolbarFold, type JobMenuItem, type JobToolbarVerb } from './JobToolbar'
import { FleetSuspendSnapshotsChip, SuspendJobsDialog, warns } from './SuspendSnapshotChip'

const maxSortKeys = 4
/** The toolbar widths under which Suspend Jobs… and View run, then Enable / Disable move into More actions, then the right end takes a row of its own. */
const toolbarWidths = [1220, 1010, 880] as const
const localCopyBytes = Math.min(maxClipboardText, wire.jobs.copyBytes)
const unsorted: readonly LocalSortKey[] = []
const toneWords: Partial<Record<LiveTone, string>> = { error: 'last run failed', running: 'running', warning: 'between retries', muted: 'disabled' }
const toneLabel = (tone: LiveTone): string | undefined => toneWords[tone]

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
    // A value the server has none of reads NULL, as in Job Activity Monitor's list.
    rows: rows.map(row => [
      row.serverLabel, row.name,
      ...[row.enabled, row.status, row.step, row.lastOutcome, row.lastRun, row.elapsed, row.nextRun, row.category, row.runnable, row.scheduled, row.owner, row.jobId, row.created].map(value => value || null),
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

/** What the service keeps of the grid across remounts, with the rows it last showed: a grid built again over newer rows keeps
 *  exactly the picked jobs. */
export interface FleetGridState extends GridViewState {
  shown?: { readonly source: LocalSource; readonly rows: readonly FleetJobRow[] }
}

interface FleetGridProps {
  readonly bound: ReturnType<typeof boundTable>
  readonly rows: readonly FleetJobRow[]
  readonly state: FleetGridState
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
    const source = new LocalSource(bound, sortOrder(bound, keys), bound.cutCells, bound.cut)
    const { shown } = state
    if (state.selection) {
      state.selection = shown && pickedSelection(state.selection, buildFleetRowRemap(shown.rows, row => shown.source.rowOf(row), rows, row => source.rowOf(row), false), shown.rows.length, rows.length, visibleColumns)
      state.drawnSelection = undefined
    }
    dataRef.current = state.shown = { source, rows }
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
      pickedRows: true,
      columnSelection: false,
      growColumns: true,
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
    dataRef.current = state.shown = { source: next, rows }
    view.swap(next, fleetDescriptor(bound, bound.cutCells), mapRow)
    reportSelection(next, rows, view.currentSelection())
  }, [bound, keys, rows, state, reportSelection])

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

function ProductionBulkModal({ verb, plan, onCancel, onConfirm }: {
  readonly verb: AgentBulkVerb
  readonly plan: FleetBulkPlan
  readonly onCancel: () => void
  readonly onConfirm: () => void
}) {
  const verbTitle = agentBulkTitles[verb].dialog
  return <SubDialog title={`Confirm ${verbTitle} on Production`} className="agent-confirm" scrollLabel="Target servers" destructive
    okLabel={`Run ${verbTitle}`} onOk={onConfirm} onCancel={onCancel} dismissOnBackdrop manageReturnFocus={false}>
    <p className="agent-suspend-prod-warn" role="note">
      <Icon name="warning" /><span><strong>Production targets included:</strong> {verbTitle} will run across {formatCount(plan.totalJobs)} {plural(plan.totalJobs, 'job')} on {formatCount(plan.groups.length)} {plural(plan.groups.length, 'server')} ({formatCount(plan.productionServers.length)} Production).</span>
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
  </SubDialog>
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
  const { ref: toolbar, fold } = useToolbarFold(toolbarWidths)
  const [capOpen, setCapOpen] = useState(false)
  const [truncOpen, setTruncOpen] = useState(false)
  const [configOpen, setConfigOpen] = useState(false)
  const [searchDraft, setSearchDraft] = useState(state.filter.text)
  // The list's row menu: Job Activity Monitor's, on the jobs selected here. A column's header keeps the grid's own.
  const menuTarget = useMenuTarget<HTMLDivElement>((_list, from) => onGridHeader(from) ? undefined : ({ kind: 'jobActivity', tabId: documentId, fleet: true }))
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
    try { workbench.jobDocuments.openJob(row.connectionId, row.name); workbench.documents.focusActive() }
    catch (error) { workbench.commands.reportError(error instanceof Error ? error.message : 'The job could not be opened.') }
  }, [workbench])

  const body = useRef<HTMLDivElement>(null)
  // The list goes with the last server: the header has the focus then.
  const heldFocus = useHeldFocus(body, () => listFocus(body.current?.closest('[data-agent-fleet]')))

  if (state.documentId !== documentId) {
    return <EmptyState className="workspace-empty" icon="agent-activity" title={fleetJobActivityTitle} detail="This document has closed." />
  }

  const bulkPlan = groupFleetSelection(state.selectedRows)
  const bulkWhy = service.bulkUnavailable()
  const singleSelected = state.selectedRows.length === 1 ? state.selectedRows[0] : undefined
  const suspendWhy = service.suspendUnavailable()
  const activeFilterCount = (state.filter.view !== 'all' ? 1 : 0) + (state.filter.serverIds.length > 0 ? 1 : 0) + (state.filter.outcome ? 1 : 0) + (state.filter.text.trim() ? 1 : 0)
  const pollSeconds = Math.round(state.pollIntervalMs / 1000)

  const request = state.request
  const suspendRequest = request?.kind === 'suspend' ? request : undefined
  const run = (command: Parameters<typeof workbench.commands.execute>[0]) => () => void workbench.commands.execute(command, { tabId: documentId }, 'toolbar')
  /** Closed first, so the focus is back in the list before the dialog's answer is acted on. */
  const answer = (confirmed: boolean) => { service.closeRequest(confirmed); service.focus(documentId) }

  const openRunActivity = () => {
    if (!singleSelected) return
    try { workbench.jobActivity.viewRunActivity(singleSelected.connectionId, singleSelected.jobId, singleSelected.name) }
    catch (error) { workbench.commands.reportError(error instanceof Error ? error.message : 'Could not open job activity.') }
  }

  const selection = bulkPlan.totalJobs > 0
    ? `${formatCount(bulkPlan.totalJobs)} ${plural(bulkPlan.totalJobs, 'job')} across ${formatCount(bulkPlan.groups.length)} ${plural(bulkPlan.groups.length, 'server')}`
    : 'Select jobs'
  const enableMenuItems: JobMenuItem[] = (['enable', 'disable'] as const).map(verb => ({
    id: verb, label: agentBulkTitles[verb].button, icon: bulkIcon(verb), disabled: !!bulkWhy, title: bulkWhy ?? agentBulkTitles[verb].dialog, onSelect: () => void service.askBulk(verb)
  }))
  const runVerbs: JobToolbarVerb[] = [
    { id: 'startJob', label: agentBulkTitles.startJob.button, icon: bulkIcon('startJob'), disabled: !!bulkWhy, title: bulkWhy ?? agentBulkTitles.startJob.dialog, onSelect: () => void service.askBulk('startJob') },
    { id: 'stopJob', label: agentBulkTitles.stopJob.button, icon: bulkIcon('stopJob'), disabled: !!bulkWhy, title: bulkWhy ?? agentBulkTitles.stopJob.dialog, onSelect: () => void service.askBulk('stopJob') }
  ]
  const oneJobVerbs: JobToolbarVerb[] = [
    { id: 'suspendJobs', label: 'Suspend Jobs…', icon: bulkIcon('suspendJobs'), folds: 1, disabled: !!suspendWhy, title: suspendWhy ?? 'Suspend enabled jobs for maintenance and record a restore snapshot', onSelect: () => service.askSuspend() },
    { id: 'viewRun', label: 'View run', icon: 'agent-activity', folds: 1, disabled: !singleSelected, title: singleSelected ? 'Show the current or last run in Job Activity Monitor' : 'Select one job to see its run', onSelect: openRunActivity }
  ]
  const folded: JobMenuItem[] = [...fold >= 2 ? enableMenuItems : [], ...foldedVerbs(oneJobVerbs, fold)]
  const historyWhy = workbench.commands.unavailableReason('agent.viewHistory', { tabId: documentId })
  const moreMenuItems: JobMenuItem[] = [
    ...folded,
    // Job Activity Monitor's forms, which open there, on the jobs' server.
    ...agentBulkFormVerbs.map((verb, at): JobMenuItem => {
      const why = workbench.commands.unavailableReason(agentBulkCommands[verb], { tabId: documentId })
      return { id: verb, label: agentBulkTitles[verb].button, icon: bulkIcon(verb), separatorBefore: at === 0 && folded.length > 0, disabled: !!why, title: why ?? agentBulkTitles[verb].dialog, onSelect: run(agentBulkCommands[verb]) }
    }),
    { id: 'openJob', label: 'Open Job', icon: 'go-to-file', separatorBefore: true, disabled: !singleSelected, title: singleSelected ? `Open ${singleSelected.name} on ${singleSelected.serverLabel}` : 'Select one job to open its properties', onSelect: run('agent.openJob') },
    { id: 'viewHistory', label: 'View History', icon: 'history', disabled: !!historyWhy, title: historyWhy ?? 'Open the Log File Viewer with the selected jobs checked', onSelect: run('agent.viewHistory') },
    { id: 'createJobLike', label: 'Create Job Like This…', icon: 'copy', disabled: !singleSelected, title: singleSelected ? `Create a job like ${singleSelected.name}` : 'Select one job to create a job like it', onSelect: run('agent.createJobLike') },
    {
      id: 'compareJob', label: 'Compare Job…', icon: 'git-compare', disabled: state.selectedRows.length !== 1 && state.selectedRows.length !== 2,
      title: state.selectedRows.length === 2
        ? `Compare ${state.selectedRows[0]!.name} (${state.selectedRows[0]!.serverLabel}) with ${state.selectedRows[1]!.name} (${state.selectedRows[1]!.serverLabel})`
        : singleSelected ? `Compare ${singleSelected.name} across connected Agent servers` : 'Select one job to pick a comparison target, or two jobs to compare directly',
      onSelect: run('agent.compareJob')
    },
    { id: 'copyJobToServer', label: 'Copy Job to Server…', icon: 'export', disabled: !singleSelected, title: singleSelected ? `Copy ${singleSelected.name} to another Agent server with destination preflight` : 'Select one job to copy to another server', onSelect: run('agent.copyJobToServer') }
  ]

  const scoped = !!state.scopedIds?.length
  const allPaused = state.servers.length > 0 && state.servers.every(server => server.status === 'paused')
  const pill = <span className="live-pill" data-state={allPaused ? 'paused' : state.servers.length > 0 ? 'live' : 'paused'}>
    <Icon name={allPaused ? 'debug-pause' : 'pulse'} />
    <span>{state.servers.length > 0 ? `${formatCount(state.servers.length)} ${plural(state.servers.length, 'server')} · ${pollSeconds}s` : scoped ? 'Not connected' : 'No Agent servers'}</span>
  </span>

  const headerVerbs = [{ command: 'agent.refreshFleetJobs' as const, args: agentDocumentArgs(documentId, 'activeDocumentIsFleetJobActivity'), label: 'Refresh' }]

  return <DocumentFrame
    id={`agent-fleet-${documentId}`}
    title={fleetJobActivityTitle}
    crumbs={[{ label: 'Fleet' }, { label: 'SQL Server Agent' }]}
    state={pill}
    verbs={headerVerbs}
    attributes={{ 'data-agent-fleet': documentId }}
  >
    <div className="agent-jobs fleet-jobs" ref={body} {...heldFocus}>
      <div className="agent-tiles" role="group" aria-label="Fleet job counts">
        <button type="button" className="agent-tile" data-tone={state.kpis.running > 0 ? 'accent' : undefined} aria-pressed={state.filter.view === 'running'}
          aria-label={tileName({ caption: 'Running', value: formatCount(state.kpis.running) })}
          title={state.filter.view === 'running' ? 'Show every job' : 'Show only running jobs across the fleet'}
          onClick={() => service.toggleView('running')}>
          <Tile caption="Running" value={formatCount(state.kpis.running)} />
        </button>
        <button type="button" className="agent-tile" data-tone={state.kpis.failed > 0 ? 'error' : undefined} aria-pressed={state.filter.view === 'failed'}
          aria-label={tileName({ caption: 'Failed', value: formatCount(state.kpis.failed), ...failureTone(state.kpis.failed) })}
          title={state.filter.view === 'failed' ? 'Show every job' : 'Show only jobs whose last run failed'}
          onClick={() => service.toggleView('failed')}>
          <Tile caption="Failed" value={formatCount(state.kpis.failed)} {...failureTone(state.kpis.failed)} />
        </button>
        <button type="button" className="agent-tile" aria-pressed={state.filter.view === 'disabled'}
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

      {(state.servers.length > 0 || scoped) && <div className="fleet-server-chips" role="group" aria-label="Filter by server">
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
        {scoped && (
          <button type="button" className="activity-tool fleet-include-all" onClick={() => service.includeAllServers()}
            title="Show all connected Agent-capable servers instead of only the multi-selected subset">
            Include all servers
          </button>
        )}
      </div>}

      <div ref={toolbar} className="agent-jobs-toolbar" data-fleet="" data-stacked={fold > 2 || undefined} role="toolbar" aria-label="Fleet job actions">
        <SearchField id={searchId} className="activity-filter-box" label="Filter fleet jobs" spellCheck={false} placeholder="Filter fleet jobs" maxLength={128}
          value={searchDraft}
          onChange={next => {
            setSearchDraft(next)
            if (next === '' && state.filter.text !== '') service.setText('')
          }}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); service.setText(searchDraft) } }}
          onBlur={() => { if (searchDraft !== state.filter.text) service.setText(searchDraft) }} />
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
        <JobToolbarVerbs verbs={runVerbs} fold={fold} />
        {fold < 2 && <JobToolbarMenu label="Enable / Disable" disabled={!!bulkWhy} title={bulkWhy ?? 'Enable or disable selected jobs'} items={enableMenuItems} />}
        <JobToolbarVerbs verbs={oneJobVerbs} fold={fold} />
        <JobToolbarMenu label="More actions" disabled={!state.selectedRows.length} title={state.selectedRows.length ? 'More actions for the selected jobs' : 'Select one or more jobs'} items={moreMenuItems} />

        <JobToolbarEnd selection={selection}>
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
          triggerContent={<><Icon name="warning" /><span className="chip-text">{fleetTable.hiddenRows > 0 ? <><span className="chip-word">Showing </span>{`${formatCount(fleetTable.displayedRows.length)} of ${formatCount(fleetTable.totalRows)}`}</> : <>{truncatedServers.length}<span className="chip-word"> truncated</span></>}</span></>}
          triggerDataAttributes={warns}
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
          triggerTitle={`${state.overflowServers.length} additional Agent-capable ${plural(state.overflowServers.length, 'server')} not read: Varia reads ${state.maxServers} at once`}
          popoverClassName="fleet-cap-popover"
          popoverAriaLabel="Servers not read"
          triggerContent={<><Icon name="warning" /><span className="chip-text">{state.servers.length} of {state.servers.length + state.overflowServers.length}<span className="chip-word"> servers</span></span></>}
          triggerAriaLabel={`${state.servers.length} of ${state.servers.length + state.overflowServers.length} servers`}
          triggerDataAttributes={warns}
        >
          <div className="agent-suspend-pop-head">
            <Icon name="warning" className="state-chip-popover-icon" />
            <div className="agent-suspend-pop-title">
              <strong>Some servers are not read</strong>
              <span>Showing {state.servers.length} of {state.servers.length + state.overflowServers.length} connected Agent servers</span>
            </div>
          </div>
          <p className="agent-suspend-pop-summary">
            Varia reads {state.maxServers} {plural(state.maxServers, 'server')} at once, every {pollSeconds} seconds{state.maxServers < fleetLimits.maxServersCap ? `. It can read up to ${fleetLimits.maxServersCap}.` : ', which is the most it can read.'}
          </p>
          <div className="agent-suspend-list-block">
            <div className="agent-suspend-list-title">Waiting servers ({state.overflowServers.length})</div>
            <ul>
              {state.overflowServers.map(item => <li key={item.connectionId}>{item.label}</li>)}
            </ul>
          </div>
          {state.maxServers < fleetLimits.maxServersCap && <div className="agent-suspend-pop-actions">
            <button type="button" className="primary" onClick={() => { service.setMaxServers(fleetLimits.maxServersCap); setCapOpen(false) }}>
              Read {fleetLimits.maxServersCap} at once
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
          triggerTitle="How often each server is read, and how many servers are read at once"
          popoverClassName="fleet-config-popover"
          popoverAriaLabel="Fleet refresh settings"
          triggerContent={<><Icon name="settings-gear" /><span className="chip-text">{pollSeconds}s · max {state.maxServers}</span></>}
          triggerAriaLabel={`${pollSeconds}s · max ${state.maxServers}`}
        >
          <div className="agent-suspend-pop-title"><strong>Fleet refresh</strong></div>
          <label className="fleet-config-row">
            <span>Refresh every</span>
            <select value={state.pollIntervalMs} onChange={event => service.setPollIntervalMs(Number(event.target.value))}>
              {pollChoices.map(ms => <option key={ms} value={ms}>{Math.round(ms / 1000)} seconds</option>)}
            </select>
          </label>
          <label className="fleet-config-row">
            <span>Servers read at once</span>
            <select value={state.maxServers} onChange={event => service.setMaxServers(Number(event.target.value))}>
              {maxServerChoices.map(cap => <option key={cap} value={cap}>{cap} {plural(cap, 'server')}</option>)}
            </select>
          </label>
          {state.excludedCount > 0 && <p className="agent-suspend-pop-summary">
            {formatCount(state.excludedCount)} connected non-Agent {plural(state.excludedCount, 'server')} (Express, Azure SQL DB, Synapse, Fabric, or BigQuery) excluded automatically.
          </p>}
        </StateChipPopover>
        </JobToolbarEnd>
      </div>

      <div className="agent-jobs-grid" ref={menuTarget}>
        {state.servers.length === 0 ? (
          scoped ? <EmptyState icon="agent-activity" title="The selected servers are not connected"
            detail="Reconnect them to see their jobs here, or choose Include all servers." />
          : <EmptyState icon="agent-activity" title="No Agent-capable SQL Servers connected"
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

      <AgentBulkResults bulk={state.bulk} onStop={() => service.stopBulk()} onClose={() => service.closeBulk()} />

      {request?.kind === 'bulk' && <ProductionBulkModal verb={request.verb} plan={request.plan} onCancel={() => answer(false)} onConfirm={() => answer(true)} />}

      {suspendRequest && <SuspendJobsDialog
        open
        serverLabel={suspendRequest.group.serverLabel}
        isProduction={suspendRequest.group.isProduction}
        selected={suspendRequest.selected}
        onCancel={() => answer(false)}
        onConfirm={async label => {
          const { group } = suspendRequest
          service.closeRequest(true)
          try {
            const outcome = await service.suspendSingleServerSelection(label, group.jobs)
            if (outcome.error) {
              workbench.notifications.notify({ severity: outcome.disabledCount > 0 || outcome.uncertainCount > 0 ? 'warning' : 'error', message: outcome.error })
            } else if (outcome.failedCount > 0 || outcome.skippedCount > 0 || outcome.uncertainCount > 0) {
              const parts: string[] = [`Suspended ${outcome.disabledCount} ${plural(outcome.disabledCount, 'job')} on ${group.serverLabel} in snapshot "${outcome.snapshot?.label ?? label}"`]
              if (outcome.uncertainCount > 0) parts.push(`${outcome.uncertainCount} uncertain (recorded for restore check)`)
              if (outcome.failedCount > 0) parts.push(`${outcome.failedCount} failed`)
              if (outcome.skippedCount > 0) parts.push(`${outcome.skippedCount} not sent`)
              workbench.notifications.notify({ severity: 'warning', message: `${parts.join('; ')}.` })
            } else {
              const extra = outcome.alreadyDisabledCount > 0 ? ` (${outcome.alreadyDisabledCount} already disabled, untouched)` : ''
              workbench.notifications.notify({ severity: 'info', message: `Suspended ${outcome.disabledCount} ${plural(outcome.disabledCount, 'job')} on ${group.serverLabel} in snapshot "${outcome.snapshot?.label ?? label}"${extra}.` })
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
