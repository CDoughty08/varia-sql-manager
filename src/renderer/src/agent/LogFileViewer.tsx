// The Log File Viewer for job history (AG-5a, docs/sql-server-agent.md): the header (where, the live pill, Refresh and Delete
// History, and a chip while Agent cannot run jobs or the history cannot be read), Select logs (the checked jobs) beside the filters, the runs grid, the selected
// run's rows and the details pane with the whole message, and Delete History's confirmation. Both grids are LiveGridPane (the
// results grid's GridView, no React per row). LogViewerService keeps every state; this only draws it. AG-5b adds the SQL Server Agent
// error logs to Select logs, their rows' grid with the selected row's message, and Recycle's confirmation.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FocusEvent, type KeyboardEvent, type RefObject } from 'react'
import { agentHistoryProbe, historyMaxStep, historyOutcomeLabels, historyOutcomes, historyRunKeyText, historyUnitLabels, historyWindows, logViewerTitle, type AgentPurgeUnit, type HistoryOutcome } from '../../../shared/agent/history'
import { agentBanner } from '../../../shared/agent/jobs'
import { agentLimits } from '../../../shared/agent/catalog'
import { agentErrorLogProbe, errorLogLabel, recycleText, serverErrorLogProbe, serverRecycleText } from '../../../shared/agent/error-log'
import { liveProbes, type LiveTone } from '../../../shared/live/catalog'
import { localTableLimits, type LocalCell, type LocalTableData } from '../../../shared/results/local-table'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import SubDialog from '../dialogs/SubDialog'
import { LocalGrid } from '../grid/LocalGrid'
import Icon from '../Icon'
import DocumentFrame from '../kit/DocumentFrame'
import EmptyState from '../kit/EmptyState'
import InlineError from '../kit/InlineError'
import { listFocus } from '../core/focus'
import { useHeldFocus } from '../kit/held-focus'
import { LivePill, StaleBadge } from '../kit/LivePill'
import StatusPill from '../kit/StatusPill'
import ResizableSplit from '../kit/ResizableSplit'
import Segmented from '../kit/Segmented'
import Skeleton from '../kit/Skeleton'
import SearchField from '../kit/SearchField'
import { LiveGridPane } from '../live/LiveGridPane'
import type { LiveSnapshot, LiveTable } from '../live/LiveService'
import { probePillStatus } from '../live/status'
import { formatCount, plural } from '../results/status'
import { agentDocumentArgs } from './document-args'
import { DisconnectedChip, disconnectedListText, NoticeChip, useDocumentLive } from './DocumentState'
import { JobToolbarMenu, type JobMenuItem } from './JobToolbar'
import { removedRunDetails, removedRunsText, type HistoryStep, type LogViewerState } from './LogViewerService'

const historySpec = liveProbes[agentHistoryProbe]
const serverLogSpec = liveProbes[serverErrorLogProbe]
const agentLogSpec = liveProbes[agentErrorLogProbe]
const serverLogCols = serverLogSpec.tables![0].columns
const agentLogCols = agentLogSpec.tables![0].columns
const serverColIndex = Object.fromEntries(serverLogCols.map((col, index) => [col.id, index])) as Record<string, number>
/** The Message column of a list, which takes the room its other columns leave. */
const messageColumn = (columns: readonly { readonly name: string }[]): number => columns.findIndex(column => column.name === 'Message')
const runMessageColumn = messageColumn(liveProbes[agentHistoryProbe].tables![0].columns), stepMessageColumn = messageColumn(liveProbes[agentHistoryProbe].tables![1].columns)
const agentColIndex = Object.fromEntries(agentLogCols.map((col, index) => [col.id, index])) as Record<string, number>
const mergedLogColumns = [{ name: 'Date' }, { name: 'Log' }, { name: 'Source' }, { name: 'Message' }, { name: 'Tone', role: 'tone' as const }] as const
const emptyMergedTable: LocalTableData = { columns: mergedLogColumns, rows: [] }

export interface MergedLogEntry {
  readonly key: string
  readonly date: string
  readonly log: string
  readonly source: string
  readonly message: string
  readonly tone?: string
  readonly origin: 'server' | 'agent'
  readonly order: number
}

function dateSortKey(date: string): { readonly ms: number; readonly text: string } {
  const text = date.trim().replace('T', ' ')
  const ms = Date.parse(text.includes(' ') ? text.replace(' ', 'T') : text)
  return { ms: Number.isFinite(ms) ? ms : Number.NaN, text }
}

/** Merges SQL Server and SQL Server Agent error log rows newest-first by normalized date into one table (preserving tones
 *  in a trailing hidden tone column, honoring Managed Instance oldestFirst truncation, and enforcing localTableLimits.textChars). */
export function mergeErrorLogRows(
  serverRows: readonly Omit<MergedLogEntry, 'origin' | 'order'>[],
  agentRows: readonly Omit<MergedLogEntry, 'origin' | 'order'>[],
  cap: number = agentLimits.logRows,
  oldestFirst = false
): { readonly entries: readonly MergedLogEntry[]; readonly keys: readonly string[]; readonly table: LocalTableData; readonly truncated: boolean } {
  const combined = [
    ...serverRows.map((row, order) => ({ entry: { ...row, origin: 'server' as const, order }, sort: dateSortKey(row.date) })),
    ...agentRows.map((row, order) => ({ entry: { ...row, origin: 'agent' as const, order }, sort: dateSortKey(row.date) }))
  ]
  combined.sort((a, b) => {
    if (Number.isFinite(a.sort.ms) && Number.isFinite(b.sort.ms) && a.sort.ms !== b.sort.ms) return b.sort.ms - a.sort.ms
    if (b.sort.text !== a.sort.text) return b.sort.text > a.sort.text ? 1 : -1
    return a.entry.origin === b.entry.origin ? a.entry.order - b.entry.order : a.entry.origin === 'server' ? -1 : 1
  })
  const rowCap = Math.min(cap, localTableLimits.rows)
  let truncated = combined.length > rowCap
  const sliced = truncated
    ? (oldestFirst ? combined.slice(-rowCap) : combined.slice(0, rowCap))
    : combined
  // Enforce localTableLimits.textChars here so boundTable never silently drops rows without surfacing truncation.
  const kept: MergedLogEntry[] = []
  const rows: LocalCell[][] = []
  let chars = 0
  const maxCell = localTableLimits.cellChars
  const rowCharsOf = (entry: MergedLogEntry): number =>
    Math.min(entry.date.length, maxCell) + Math.min(entry.log.length, maxCell) + Math.min(entry.source.length, maxCell)
    + Math.min(entry.message.length, maxCell) + (entry.tone ? Math.min(entry.tone.length, maxCell) : 0)
  if (oldestFirst) {
    for (let i = sliced.length - 1; i >= 0; i--) {
      const entry = sliced[i].entry
      const size = rowCharsOf(entry)
      if (chars + size > localTableLimits.textChars) { truncated = true; break }
      chars += size
      kept.push(entry)
    }
    kept.reverse()
  } else {
    for (let i = 0; i < sliced.length; i++) {
      const entry = sliced[i].entry
      const size = rowCharsOf(entry)
      if (chars + size > localTableLimits.textChars) { truncated = true; break }
      chars += size
      kept.push(entry)
    }
  }
  for (const entry of kept) rows.push([entry.date, entry.log, entry.source, entry.message, entry.tone ?? null])
  return {
    entries: kept,
    keys: kept.map(entry => entry.key),
    table: { columns: mergedLogColumns, rows },
    truncated
  }
}
const noSubscribe = () => () => {}
const noLive: LiveSnapshot = { status: 'connecting', probes: {}, connectionId: '' }
const noLiveSnapshot = () => noLive
const toneWords: Partial<Record<LiveTone, string>> = { error: 'failed', running: 'in progress', warning: 'retry or unknown', muted: 'canceled' }
const toneLabel = (tone: LiveTone): string | undefined => toneWords[tone]
/** The details pane's heading: the step whose message shows (the run's first row with none selected). */
const detailsHeading = (step: HistoryStep | undefined): string => !step ? 'Message' : step.stepId === '0' ? 'Job outcome' : `Step ${step.stepId}: ${step.name}`

/** The text filter (the job's name, a step name or a message, and the error logs' messages): sent when typing pauses, on Enter, or on leaving it; Escape clears it. */
function TextBox({ id, value, placeholder, clearSeq, onCommit, onDraft }: {
  readonly id: string
  readonly value: string
  readonly placeholder: string
  readonly clearSeq: number
  readonly onCommit: (text: string) => void
  readonly onDraft: (drafting: boolean) => void
}) {
  const [draft, setDraft] = useState(value)
  const commit = useRef(onCommit)
  commit.current = onCommit
  useEffect(() => setDraft(value), [value, clearSeq])
  useEffect(() => onDraft(draft !== value), [draft, value, onDraft])
  useEffect(() => {
    if (draft === value) return
    const timer = window.setTimeout(() => commit.current(draft), 300)
    return () => window.clearTimeout(timer)
  }, [draft, value])
  const change = (next: string) => {
    setDraft(next)
    if (next === '' && value !== '') onCommit('')
  }
  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') { event.preventDefault(); onCommit(draft) }
  }
  return <SearchField id={`lfv-${id}-text`} className="activity-filter-box" label="Job, Step or Message Contains" spellCheck={false} placeholder={placeholder} title="Keeps runs whose job name, a step name or a message contains this text. Error logs match their messages."
    value={draft} maxLength={agentLimits.searchChars} onChange={change} onKeyDown={keyDown} onBlur={() => { if (draft !== value) onCommit(draft) }} />
}

/** The step-number filter: debounced like TextBox, clamps out-of-range values on commit instead of wiping while typing, and disabled in error-log-only mode. */
function StepBox({ value, clearSeq, disabled, onCommit, onDraft }: {
  readonly value: number | undefined
  readonly clearSeq: number
  readonly disabled: boolean
  readonly onCommit: (step: number | undefined) => void
  readonly onDraft: (drafting: boolean) => void
}) {
  const committed = value === undefined ? '' : String(value)
  const [draft, setDraft] = useState(committed)
  const commit = useRef(onCommit)
  commit.current = onCommit
  useEffect(() => setDraft(committed), [committed, clearSeq])
  useEffect(() => onDraft(draft !== committed), [draft, committed, onDraft])
  const apply = (raw: string) => {
    const trimmed = raw.trim()
    if (trimmed === '') { setDraft(''); commit.current(undefined); return }
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed)) { setDraft(committed); return }
    const clamped = Math.min(historyMaxStep, Math.max(0, Math.trunc(parsed)))
    setDraft(String(clamped))
    commit.current(clamped)
  }
  useEffect(() => {
    if (disabled || draft === committed) return
    const timer = window.setTimeout(() => apply(draft), 300)
    return () => window.clearTimeout(timer)
  }, [draft, committed, disabled])
  const change = (next: string) => {
    setDraft(next)
    if (!disabled && next === '' && committed !== '') apply('')
  }
  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') { event.preventDefault(); apply(draft) }
    else if (event.key === 'Escape' && draft !== committed) { event.preventDefault(); event.stopPropagation(); setDraft(committed) }
  }
  return <input type="number" aria-label="Step" min={0} max={historyMaxStep} placeholder="Step #" value={draft} disabled={disabled}
    title={disabled ? 'Step # filters job history only' : `Keep runs with this step number (0 to ${historyMaxStep})`}
    className="property-input agent-mono lfv-step"
    onChange={event => change(event.target.value)} onKeyDown={keyDown}
    onBlur={() => { if (draft !== committed) apply(draft) }} />
}

/** Select logs: searchable list with All jobs (checked, unchecked or mixed), each job the login sees, error logs, and retention caps. */
function Sources({ documentId, state, jobsAwaited, railRef, onFocusCapture, onBlurCapture }: {
  readonly documentId: string
  readonly state: LogViewerState
  /** The jobs list has not been read yet. */
  readonly jobsAwaited: boolean
  readonly railRef: RefObject<HTMLDivElement | null>
  readonly onFocusCapture: () => void
  readonly onBlurCapture: (event: FocusEvent<HTMLDivElement>) => void
}) {
  const service = useWorkbench().logViewer
  const [sourceQuery, setSourceQuery] = useState('')
  useEffect(() => setSourceQuery(''), [state.connectionId])
  const all = service.allChecked(documentId)
  const allBox = useRef<HTMLInputElement>(null)
  useEffect(() => { if (allBox.current) allBox.current.indeterminate = all === 'mixed' }, [all])
  const needle = sourceQuery.trim().toLowerCase()
  const filteredJobs = useMemo(() => needle ? state.jobs.filter(job => job.name.toLowerCase().includes(needle)) : state.jobs, [needle, state.jobs])
  const checkedSet = useMemo(() => state.checked === undefined ? undefined : new Set(state.checked.map(id => id.toLowerCase())), [state.checked])
  // A job node's job is checked from the start, by its name until the next sample finds its id.
  const pendingId = service.pendingJobId(documentId)
  const pendingRow = state.pendingJob !== undefined && !state.jobs.some(job => job.name === state.pendingJob) && state.pendingJob.toLowerCase().includes(needle) ? state.pendingJob : undefined
  const checkedJobCount = useMemo(() => {
    if (!checkedSet) return state.jobs.length
    let count = 0
    for (const job of state.jobs) if (checkedSet.has(job.id.toLowerCase()) || job.id === pendingId) count++
    return count
  }, [checkedSet, state.jobs, pendingId])
  const maxRows = state.caps?.maxRows, perJob = state.caps?.perJob
  const searchId = `lfv-${documentId}-sources-search`
  const retentionTitle = (maxRows !== undefined || perJob !== undefined)
    ? `SQL Server Agent keeps ${maxRows === undefined || maxRows < 0 ? 'every history row' : `at most ${formatCount(maxRows)} history ${plural(maxRows, 'row')}`}${perJob !== undefined && maxRows !== undefined && maxRows >= 0 ? `, ${formatCount(perJob)} per job` : ''}.`
    : undefined
  return <div ref={railRef} className="lfv-sources-inner" onFocusCapture={onFocusCapture} onBlurCapture={onBlurCapture}>
    <div className="lfv-rail-top">
      <SearchField id={searchId} className="lfv-rail-search" label="Filter Jobs and Logs" spellCheck={false} placeholder="Filter Jobs and Logs" maxLength={agentLimits.searchChars}
        value={sourceQuery} onChange={setSourceQuery} />
    </div>
    <div className="lfv-rail-scroll">
      <div className="lfv-source-kinds" role="group" aria-label="Log sources">
        <label className="lfv-source-kind" title={state.engine === 'cloud' ? 'SQL Server error logs are not available on Azure SQL Database.' : 'Include SQL Server error logs'}>
          <input type="checkbox" checked={state.serverLogs.length > 0} disabled={state.engine === 'cloud'} onChange={() => service.toggleSourceCategory(documentId, 'server')} />
          <span>SQL Server</span>
        </label>
        <label className="lfv-source-kind" title={!state.hasAgent ? 'SQL Server Agent is not available on this server edition.' : service.errorLogsUnavailable(documentId) ?? 'Include SQL Server Agent error logs'}>
          <input type="checkbox" checked={state.logs.length > 0} disabled={!state.hasAgent || !!service.errorLogsUnavailable(documentId)} onChange={() => service.toggleSourceCategory(documentId, 'agent')} />
          <span>SQL Server Agent</span>
        </label>
        <label className="lfv-source-kind" title={!state.hasAgent ? 'SQL Server Agent is not available on this server edition.' : 'Include SQL Server Agent job history'}>
          <input type="checkbox" checked={state.hasAgent && all !== false} disabled={!state.hasAgent} onChange={() => service.toggleSourceCategory(documentId, 'jobs')} />
          <span>Job history</span>
        </label>
      </div>
      {state.hasAgent && <>
        <div className="lfv-group-hdr">
          <h3 className="agent-eyebrow">Jobs</h3>
          {state.jobs.length > 0 && <span className="agent-mono lfv-sources-count">{`${formatCount(checkedJobCount)} / ${formatCount(state.jobs.length)}`}</span>}
        </div>
        <label className="lfv-source all">
          <input ref={allBox} type="checkbox" checked={all === true} aria-checked={all === 'mixed' ? 'mixed' : all} onChange={() => service.toggleJob(documentId, undefined)} />
          <span>All jobs</span>
        </label>
        <ul>
          {pendingRow !== undefined && <li>
            <label className="lfv-source">
              <input type="checkbox" checked onChange={() => service.toggleSourceCategory(documentId, 'jobs')} />
              <span>{pendingRow}</span>
            </label>
          </li>}
          {filteredJobs.map(job => <li key={job.id}>
            <label className="lfv-source" title={job.owner ? `Owner: ${job.owner}` : undefined}>
              <input type="checkbox" checked={checkedSet === undefined || checkedSet.has(job.id.toLowerCase()) || job.id === pendingId} onChange={() => service.toggleJob(documentId, job.id)} />
              <span>{job.name}</span>
              {job.running && <span className="lfv-running" aria-label="running"><Icon name="loading" /></span>}
            </label>
          </li>)}
        </ul>
        {jobsAwaited ? <p className="lfv-note" role="status">Reading the jobs…</p> : needle && filteredJobs.length === 0 && pendingRow === undefined && <p className="lfv-note">No jobs match the filter.</p>}
        <ErrorLogSources documentId={documentId} state={state} query={needle} />
      </>}
      <ServerLogSources documentId={documentId} state={state} query={needle} />
      {state.note && <p className="lfv-note" role="status">{state.note}</p>}
    </div>
    {(maxRows !== undefined || perJob !== undefined) && <p className="lfv-rail-foot" role="note" title={retentionTitle}>
      Retention: {maxRows === undefined || maxRows < 0 ? 'unlimited' : `${formatCount(maxRows)} rows`}
      {perJob !== undefined && maxRows !== undefined && maxRows >= 0 ? ` · ${formatCount(perJob)}/job` : null}
    </p>}
  </div>
}

/** Select logs' SQL Server Agent group (AG-5b): sysadmin's alone, as SSMS shows the Error Logs folder. */
function ErrorLogSources({ documentId, state, query }: { readonly documentId: string; readonly state: LogViewerState; readonly query: string }) {
  const service = useWorkbench().logViewer
  const unavailable = service.errorLogsUnavailable(documentId)
  // The role could not be read: logs View Agent Log checked stay checked, so say so and offer Retry and a way to uncheck them.
  if (unavailable && state.profile.status === 'failed' && state.logs.length) return <>
    <div className="lfv-group-hdr"><h3 className="agent-eyebrow">Agent error logs</h3></div>
    <InlineError role="status" message="The SQL Server Agent error logs could not be listed: this login's role could not be read."
      actions={[{ label: 'Retry', run: () => service.refresh(documentId) }, { label: 'Uncheck the logs', run: () => service.clearLogs(documentId) }]} />
  </>
  if (unavailable) return null
  const list = state.errorLogs
  const checkedLogs = useMemo(() => new Set(state.logs), [state.logs])
  const checkedLogCount = useMemo(() => {
    if (list?.state !== 'ready') return 0
    let count = 0
    for (const log of list.logs) if (checkedLogs.has(log.archive)) count++
    return count
  }, [list, checkedLogs])
  const filteredLogs = useMemo(() => list?.state === 'ready' ? (query ? list.logs.filter(log => errorLogLabel(log).toLowerCase().includes(query)) : list.logs) : [], [list, query])
  return <>
    <div className="lfv-group-hdr">
      <h3 className="agent-eyebrow">Agent error logs</h3>
      {list?.state === 'ready' && <span className="agent-mono lfv-sources-count">{`${formatCount(checkedLogCount)} / ${formatCount(list.logs.length)}`}</span>}
    </div>
    {list?.state === 'failed' ? <InlineError role="status" message={list.error ?? 'The error logs could not be listed.'} actions={[{ label: 'Retry', run: () => service.retryErrorLogs(documentId) }]} />
      : !list || (list.state === 'reading' && !list.logs.length) ? <p className="lfv-note" role="status">Reading the error logs…</p>
      : <>
        <ul aria-label="SQL Server Agent error logs">
          {filteredLogs.map(log => <li key={log.archive}>
            <label className="lfv-source" title={log.bytes !== undefined ? `${formatCount(log.bytes)} bytes` : undefined}>
              <input type="checkbox" checked={checkedLogs.has(log.archive)} onChange={() => service.toggleLog(documentId, log.archive)} />
              <span>{errorLogLabel(log)}</span>
            </label>
          </li>)}
        </ul>
        {query && filteredLogs.length === 0 && <p className="lfv-note">No error logs match the filter.</p>}
      </>}
    {list?.state === 'ready' && list.archives === false && <p className="lfv-note" role="note">This server lists no archived logs, so only the current one shows.</p>}
  </>
}

/** Select logs' SQL Server Error Logs group (QOL-15): available on SQL Server box (including Express) and Managed Instance. */
function ServerLogSources({ documentId, state, query }: { readonly documentId: string; readonly state: LogViewerState; readonly query: string }) {
  const service = useWorkbench().logViewer
  const list = state.serverErrorLogs
  const checkedLogs = useMemo(() => new Set(state.serverLogs), [state.serverLogs])
  const checkedLogCount = useMemo(() => {
    if (list?.state !== 'ready') return 0
    let count = 0
    for (const log of list.logs) if (checkedLogs.has(log.archive)) count++
    return count
  }, [list, checkedLogs])
  const filteredLogs = useMemo(() => list?.state === 'ready' ? (query ? list.logs.filter(log => errorLogLabel(log).toLowerCase().includes(query)) : list.logs) : [], [list, query])
  if (state.engine === 'cloud') return null
  // Show when Express (no Agent), when already fetched/checked, or when sysadmin.
  if (state.hasAgent && !list && !state.serverLogs.length && service.role(documentId) !== 'sysadmin') return null
  return <>
    <div className="lfv-group-hdr">
      <h3 className="agent-eyebrow">SQL Server logs</h3>
      {list?.state === 'ready' && <span className="agent-mono lfv-sources-count">{`${formatCount(checkedLogCount)} / ${formatCount(list.logs.length)}`}</span>}
    </div>
    {list?.state === 'failed' ? <InlineError role="status" message={list.error ?? 'The SQL Server error logs could not be listed.'} actions={[{ label: 'Retry', run: () => service.retryServerErrorLogs(documentId) }]} />
      : !list || (list.state === 'reading' && !list.logs.length) ? <p className="lfv-note" role="status">Reading the SQL Server error logs…</p>
      : <>
        <ul aria-label="SQL Server error logs">
          {filteredLogs.map(log => <li key={log.archive}>
            <label className="lfv-source" title={log.bytes !== undefined ? `${formatCount(log.bytes)} bytes` : undefined}>
              <input type="checkbox" checked={checkedLogs.has(log.archive)} onChange={() => service.toggleServerLog(documentId, log.archive)} />
              <span>{errorLogLabel(log)}</span>
            </label>
          </li>)}
        </ul>
        {query && filteredLogs.length === 0 && <p className="lfv-note">No SQL Server logs match the filter.</p>}
      </>}
    {list?.state === 'ready' && list.archives === false && <p className="lfv-note" role="note">This server lists no archived logs, so only the current one shows.</p>}
  </>
}

/** Recycle's confirmation (SQL Server error log): what it does, and that the oldest archive goes. Cancel takes focus. */
export function ServerRecycleDialog({ documentId, state }: { readonly documentId: string; readonly state: LogViewerState }) {
  const service = useWorkbench().logViewer
  const recycle = state.serverRecycle
  if (!recycle) return null
  const textId = `lfv-${documentId}-server-recycle-text`
  return <SubDialog title={serverRecycleText.title} okLabel={recycle.running ? 'Recycling…' : 'Recycle'} okDisabled={recycle.running || (state.hasAgent && service.role(documentId) === 'unknown')} destructive alert describedBy={textId}
    onOk={() => void service.confirmServerRecycle(documentId)} onCancel={() => service.cancelServerRecycle(documentId)}
    status={recycle.error && <span role="alert">{recycle.error.message}</span>}>
    <p id={textId}>{serverRecycleText.question}</p>
    <p className="lfv-delete-note">Server: {state.label}</p>
  </SubDialog>
}

// Keep the previous grid in place until the backend supplies rows for the new arguments.
function filteringLog(live: LiveSnapshot, probe: string): boolean {
  return live.status === 'live' && !!live.probes[probe]?.argsWait
}

function LogFiltering() {
  return <div role="status" className="lfv-filtering"><StatusPill tone="running" label="Filtering…" /></div>
}

/** The checked SQL Server error logs' rows and the selected row's message (QOL-15). */
function ServerLogPane({ documentId, state }: { readonly documentId: string; readonly state: LogViewerState }) {
  const service = useWorkbench().logViewer
  const handle = service.serverErrorLogHandle(documentId)
  const live = useSyncExternalStore(handle?.subscribe ?? noSubscribe, handle?.getSnapshot ?? noLiveSnapshot, handle?.getSnapshot ?? noLiveSnapshot)
  const [copied, setCopied] = useState(false)
  const entryKey = state.serverEntry?.key
  const activeEntryKeyRef = useRef(entryKey)
  useEffect(() => {
    activeEntryKeyRef.current = entryKey
    return () => { activeEntryKeyRef.current = undefined }
  }, [entryKey])
  useEffect(() => setCopied(false), [entryKey])
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(timer)
  }, [copied])
  if (!handle) return null
  const table = handle.table(serverErrorLogProbe, 0)
  const rows = table?.descriptor.rowsAvailable
  const oldestFirst = state.engine === 'managedInstance' || (state.profile.status === 'ready' && state.profile.profile.platform === 'managedInstance')
  const failed = service.serverErrorLogFailure(documentId)
  const entry = rows && !failed ? state.serverEntry : undefined
  const copy = () => {
    if (!entry) return
    const keyAtCopy = entry.key
    void window.varia.writeClipboardText(entry.message).then(
      result => { if (activeEntryKeyRef.current === keyAtCopy) setCopied(result.ok) },
      () => { if (activeEntryKeyRef.current === keyAtCopy) setCopied(false) }
    )
  }
  return <section className="lfv-errorlog lfv-serverlog" aria-label="SQL Server error log">
    <div className="lfv-grid">
      {failed ? <InlineError role="status" message={failed.message} code={failed.code} actions={[{ label: 'Retry', run: () => service.refresh(documentId) }]} />
        : <>
          <LiveGridPane live={handle} probe={serverErrorLogProbe} label="SQL Server log" fillColumn={serverColIndex.logMessage} toneLabel={toneLabel} state={service.gridState(documentId, 'serverLog')} onGrid={grid => service.attachServerEntries(documentId, grid)} />
          {filteringLog(live, serverErrorLogProbe) ? <LogFiltering />
            : rows === 0 && <EmptyState className="lfv-empty" icon="output" title={state.text.trim() ? 'No log rows match the filters' : 'No log rows'}
            detail={state.text.trim() || state.days !== undefined ? 'Widen the window or clear the message text to see more of the log.' : 'The checked SQL Server logs are empty.'} />}
        </>}
    </div>
    {table?.descriptor.truncated && <p className="lfv-note" role="note">{oldestFirst
      ? `Only the oldest ${formatCount(agentLimits.logRows)} SQL Server log rows were read (Managed Instance reads its log oldest first): narrow the window or the message text to see newer rows.`
      : `Only the newest ${formatCount(agentLimits.logRows)} SQL Server log rows were read: narrow the window or the message text, or check fewer logs, to see older rows.`}</p>}
    {entry && <div className="lfv-details" role="region" aria-label="SQL Server log row details">
      <div className="lfv-details-head">
        <strong>{entry.processInfo || 'Server'}</strong>
        <span className="lfv-details-meta agent-mono">{[entry.source, entry.date].filter(Boolean).join(' · ')}</span>
        <button type="button" className="lfv-copy-btn" data-copied={copied || undefined} onClick={copy} aria-label="Copy the SQL Server Log Message" title="Copy the SQL Server Log Message">
          <Icon name={copied ? 'check' : 'copy'} />{copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="lfv-message" tabIndex={0}>{entry.message || '(No message)'}</pre>
    </div>}
  </section>
}

/** Recycle's confirmation: what it does, and that the oldest archive goes. Cancel takes focus. */
export function RecycleDialog({ documentId, state }: { readonly documentId: string; readonly state: LogViewerState }) {
  const service = useWorkbench().logViewer
  const recycle = state.recycle
  if (!recycle) return null
  const textId = `lfv-${documentId}-recycle-text`
  return <SubDialog title={recycleText.title} okLabel={recycle.running ? 'Recycling…' : 'Recycle'} okDisabled={recycle.running || service.role(documentId) === 'unknown'} destructive alert describedBy={textId}
    onOk={() => void service.confirmRecycle(documentId)} onCancel={() => service.cancelRecycle(documentId)}
    status={recycle.error && <span role="alert">{recycle.error.message}</span>}>
    <p id={textId}>{recycleText.question}</p>
    <p className="lfv-delete-note">Server: {state.label}</p>
  </SubDialog>
}

/** The checked error logs' rows and the selected row's message (AG-5b). */
function ErrorLogPane({ documentId, state }: { readonly documentId: string; readonly state: LogViewerState }) {
  const service = useWorkbench().logViewer
  const handle = service.errorLogHandle(documentId)
  // Redraws on every snapshot: the failure, the table and its truncation all read from the handle.
  const live = useSyncExternalStore(handle?.subscribe ?? noSubscribe, handle?.getSnapshot ?? noLiveSnapshot, handle?.getSnapshot ?? noLiveSnapshot)
  const [copied, setCopied] = useState(false)
  const entryKey = state.entry?.key
  const activeEntryKeyRef = useRef(entryKey)
  useEffect(() => {
    activeEntryKeyRef.current = entryKey
    return () => { activeEntryKeyRef.current = undefined }
  }, [entryKey])
  useEffect(() => setCopied(false), [entryKey])
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(timer)
  }, [copied])
  if (!handle) return null
  const table = handle.table(agentErrorLogProbe, 0)
  const rows = table?.descriptor.rowsAvailable
  // Managed Instance's reader takes no sort argument, so a capped read keeps its oldest rows (the probe's errorLogOldestFirst status).
  const oldestFirst = state.profile.status === 'ready' && state.profile.profile.platform === 'managedInstance'
  const failed = service.errorLogFailure(documentId)
  const entry = rows && !failed ? state.entry : undefined
  const copy = () => {
    if (!entry) return
    const keyAtCopy = entry.key
    void window.varia.writeClipboardText(entry.message).then(
      result => { if (activeEntryKeyRef.current === keyAtCopy) setCopied(result.ok) },
      () => { if (activeEntryKeyRef.current === keyAtCopy) setCopied(false) }
    )
  }
  return <section className="lfv-errorlog" aria-label="SQL Server Agent error log">
    <div className="lfv-grid">
      {failed ? <InlineError role="status" message={failed.message} code={failed.code} actions={[{ label: 'Retry', run: () => service.refresh(documentId) }]} />
        : <>
          <LiveGridPane live={handle} probe={agentErrorLogProbe} label="Agent log" fillColumn={agentColIndex.logMessage} toneLabel={toneLabel} state={service.gridState(documentId, 'log')} onGrid={grid => service.attachEntries(documentId, grid)} />
          {filteringLog(live, agentErrorLogProbe) ? <LogFiltering />
            : rows === 0 && <EmptyState className="lfv-empty" icon="output" title={state.text.trim() ? 'No log rows match the filters' : 'No log rows'}
            detail={state.text.trim() || state.days !== undefined ? 'Widen the window or clear the message text to see more of the log.' : 'The checked logs are empty.'} />}
        </>}
    </div>
    {table?.descriptor.truncated && <p className="lfv-note" role="note">{oldestFirst
      ? `Only the oldest ${formatCount(agentLimits.logRows)} log rows were read (Managed Instance reads its log oldest first): narrow the window or the message text to see newer rows.`
      : `Only the newest ${formatCount(agentLimits.logRows)} log rows were read: narrow the window or the message text, or check fewer logs, to see older rows.`}</p>}
    {entry && <div className="lfv-details" role="region" aria-label="Log row details">
      <div className="lfv-details-head">
        <strong>{entry.type || 'Message'}</strong>
        <span className="lfv-details-meta agent-mono">{[entry.source, entry.date].filter(Boolean).join(' · ')}</span>
        <button type="button" className="lfv-copy-btn" data-copied={copied || undefined} onClick={copy} aria-label="Copy the Log Message" title="Copy the Log Message">
          <Icon name={copied ? 'check' : 'copy'} />{copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="lfv-message" tabIndex={0}>{entry.message || '(No message)'}</pre>
    </div>}
  </section>
}

/** Unified date-ordered grid when both SQL Server and SQL Server Agent error logs are checked (QOL-15). */
function MergedLogPane({ documentId, state }: { readonly documentId: string; readonly state: LogViewerState }) {
  const service = useWorkbench().logViewer
  const serverHandle = service.serverErrorLogHandle(documentId)
  const agentHandle = service.errorLogHandle(documentId)
  const serverLive = useSyncExternalStore(serverHandle?.subscribe ?? noSubscribe, serverHandle?.getSnapshot ?? noLiveSnapshot, serverHandle?.getSnapshot ?? noLiveSnapshot)
  const agentLive = useSyncExternalStore(agentHandle?.subscribe ?? noSubscribe, agentHandle?.getSnapshot ?? noLiveSnapshot, agentHandle?.getSnapshot ?? noLiveSnapshot)
  const serverTable = serverHandle?.table(serverErrorLogProbe, 0)
  const agentTable = agentHandle?.table(agentErrorLogProbe, 0)
  const serverFailed = service.serverErrorLogFailure(documentId)
  const agentFailed = service.errorLogFailure(documentId)
  const serverHasFailure = Boolean(serverFailed)
  const agentHasFailure = Boolean(agentFailed)
  const bothFailed = serverHasFailure && agentHasFailure
  const oldestFirst = state.engine === 'managedInstance' || (state.profile.status === 'ready' && state.profile.profile.platform === 'managedInstance')
  const [merged, setMerged] = useState<{
    readonly entries: readonly MergedLogEntry[]
    readonly keys: readonly string[]
    readonly table: LocalTableData
    readonly truncated: boolean
    readonly loaded: boolean
  }>({
    entries: [], keys: [], table: emptyMergedTable, truncated: false, loaded: false
  })
  const [selectedKey, setSelectedKey] = useState<string | undefined>()
  const [copied, setCopied] = useState(false)
  const seqRef = useRef(0)
  const entriesRef = useRef(merged.entries)
  entriesRef.current = merged.entries
  const serverCacheRef = useRef<{ table?: LiveTable; rows: readonly Omit<MergedLogEntry, 'origin' | 'order'>[] }>({ rows: [] })
  const agentCacheRef = useRef<{ table?: LiveTable; rows: readonly Omit<MergedLogEntry, 'origin' | 'order'>[] }>({ rows: [] })
  useEffect(() => {
    const seq = ++seqRef.current
    const readServer = async (): Promise<readonly Omit<MergedLogEntry, 'origin' | 'order'>[]> => {
      if (serverHasFailure || !serverTable || serverTable.descriptor.rowsAvailable <= 0) {
        serverCacheRef.current = { table: serverHasFailure ? undefined : serverTable, rows: [] }
        return []
      }
      if (serverCacheRef.current.table === serverTable) return serverCacheRef.current.rows
      try {
        const count = Math.min(serverTable.descriptor.rowsAvailable, agentLimits.logRows)
        const cols = serverLogCols.length
        const win = await serverTable.handle.getWindow(0, count, { colStart: 0, colEnd: cols, display: true })
        const out: Omit<MergedLogEntry, 'origin' | 'order'>[] = []
        for (let r = 0; r < win.count; r++) {
          const at = (id: string) => win.text[r * cols + serverColIndex[id]] ?? ''
          const tone = at('logTone')
          out.push({
            key: 'server:' + at('logKey'), date: at('logDate'), log: `SQL Server · ${at('logSource') || 'Current'}`,
            source: at('logProcessInfo') || 'Server', message: at('logMessage'), ...tone ? { tone } : {}
          })
        }
        serverCacheRef.current = { table: serverTable, rows: out }
        return out
      } catch {
        // Transient table release between samples; keep the healthy source rendering and wait for next sample.
        return serverCacheRef.current.rows
      }
    }
    const readAgent = async (): Promise<readonly Omit<MergedLogEntry, 'origin' | 'order'>[]> => {
      if (agentHasFailure || !agentTable || agentTable.descriptor.rowsAvailable <= 0) {
        agentCacheRef.current = { table: agentHasFailure ? undefined : agentTable, rows: [] }
        return []
      }
      if (agentCacheRef.current.table === agentTable) return agentCacheRef.current.rows
      try {
        const count = Math.min(agentTable.descriptor.rowsAvailable, agentLimits.logRows)
        const cols = agentLogCols.length
        const win = await agentTable.handle.getWindow(0, count, { colStart: 0, colEnd: cols, display: true })
        const out: Omit<MergedLogEntry, 'origin' | 'order'>[] = []
        for (let r = 0; r < win.count; r++) {
          const at = (id: string) => win.text[r * cols + agentColIndex[id]] ?? ''
          const tone = at('logTone')
          out.push({
            key: 'agent:' + at('logKey'), date: at('logDate'), log: `Agent · ${at('logSource') || 'Current'}`,
            source: at('logType') || 'Message', message: at('logMessage'), ...tone ? { tone } : {}
          })
        }
        agentCacheRef.current = { table: agentTable, rows: out }
        return out
      } catch {
        return agentCacheRef.current.rows
      }
    }
    void Promise.all([readServer(), readAgent()]).then(([serverRows, agentRows]) => {
      if (seqRef.current !== seq) return
      const next = mergeErrorLogRows(serverRows, agentRows, agentLimits.logRows, oldestFirst)
      const serverReady = serverHasFailure || Boolean(serverTable)
      const agentReady = agentHasFailure || Boolean(agentTable)
      setMerged({ ...next, loaded: serverReady && agentReady })
    })
  }, [serverTable, agentTable, serverHasFailure, agentHasFailure, oldestFirst])
  const handleActiveRow = useCallback((row: number | undefined) => {
    const list = entriesRef.current
    setSelectedKey(row !== undefined && row >= 0 && row < list.length ? list[row].key : undefined)
  }, [])
  const entry = !bothFailed && selectedKey !== undefined ? merged.entries.find(item => item.key === selectedKey) : undefined
  const entryKey = entry?.key
  const activeEntryKeyRef = useRef(entryKey)
  useEffect(() => {
    activeEntryKeyRef.current = entryKey
    return () => { activeEntryKeyRef.current = undefined }
  }, [entryKey])
  useEffect(() => setCopied(false), [entryKey])
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(timer)
  }, [copied])
  if (!serverHandle && !agentHandle) return null
  const bothFailedMessage = serverFailed && agentFailed
    ? (serverFailed.message === agentFailed.message
      ? serverFailed.message
      : `SQL Server error log: ${serverFailed.message} SQL Server Agent error log: ${agentFailed.message}`)
    : undefined
  const partialFailure = !bothFailed
    ? (serverFailed ? { label: 'SQL Server error log', message: serverFailed.message }
      : agentFailed ? { label: 'SQL Server Agent error log', message: agentFailed.message } : undefined)
    : undefined
  const truncated = Boolean((!serverHasFailure && serverTable?.descriptor.truncated) || (!agentHasFailure && agentTable?.descriptor.truncated) || merged.truncated)
  const copy = () => {
    if (!entry) return
    const keyAtCopy = entry.key
    void window.varia.writeClipboardText(entry.message).then(
      result => { if (activeEntryKeyRef.current === keyAtCopy) setCopied(result.ok) },
      () => { if (activeEntryKeyRef.current === keyAtCopy) setCopied(false) }
    )
  }
  return <section className="lfv-errorlog lfv-mergedlog" aria-label="SQL Server and Agent error logs">
    <div className="lfv-grid">
      {bothFailed && bothFailedMessage ? <InlineError role="status" message={bothFailedMessage} code={serverFailed?.code ?? agentFailed?.code} actions={[{ label: 'Retry', run: () => service.refresh(documentId) }]} />
        : <>
          <LocalGrid table={merged.table} label="Error logs" preset="page" state={service.gridState(documentId, 'mergedLog')}
            toneLabel={toneLabel} rowKeys={merged.keys} fillColumn={messageColumn(mergedLogColumns)} onActiveRow={handleActiveRow} empty="" />
          {(!serverFailed && filteringLog(serverLive, serverErrorLogProbe)) || (!agentFailed && filteringLog(agentLive, agentErrorLogProbe)) ? <LogFiltering />
            : merged.loaded && merged.entries.length === 0 && <EmptyState className="lfv-empty" icon="output" title={state.text.trim() ? 'No log rows match the filters' : 'No log rows'}
            detail={state.text.trim() || state.days !== undefined ? 'Widen the window or clear the message text to see more of the log.' : 'The checked error logs are empty.'} />}
        </>}
    </div>
    {partialFailure && <div className="lfv-note" role="status">
      <span>{`${partialFailure.label}: ${partialFailure.message}`}</span>{' '}
      <button type="button" className="lfv-removed-action" onClick={() => service.refresh(documentId)}>Retry</button>
    </div>}
    {!bothFailed && truncated && <p className="lfv-note" role="note">{oldestFirst
      ? `Only the oldest ${formatCount(agentLimits.logRows)} merged log rows were kept (Managed Instance reads its logs oldest first): narrow the window or the message text to see newer rows.`
      : `Only the newest ${formatCount(agentLimits.logRows)} merged log rows were kept: narrow the window or the message text, or check fewer logs, to see older rows.`}</p>}
    {!bothFailed && entry && <div className="lfv-details" role="region" aria-label="Log row details">
      <div className="lfv-details-head">
        <strong>{entry.source || 'Message'}</strong>
        <span className="lfv-details-meta agent-mono">{[entry.log, entry.date].filter(Boolean).join(' · ')}</span>
        <button type="button" className="lfv-copy-btn" data-copied={copied || undefined} onClick={copy} aria-label="Copy the Log Message" title="Copy the Log Message">
          <Icon name={copied ? 'check' : 'copy'} />{copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="lfv-message" tabIndex={0}>{entry.message || '(No message)'}</pre>
    </div>}
  </section>
}

/** Delete History's confirmation: the jobs, all or only older rows, and that it cannot be undone. Cancel takes focus. */
function DeleteDialog({ documentId, state }: { readonly documentId: string; readonly state: LogViewerState }) {
  const service = useWorkbench().logViewer
  const confirm = state.confirm
  if (!confirm) return null
  const jobs = service.checkedJobs(documentId)
  const textId = `lfv-${documentId}-delete-text`
  const shown = jobs.slice(0, 8)
  return <SubDialog title="Delete History" okLabel={confirm.running ? 'Deleting…' : 'Delete'} okDisabled={confirm.running} destructive alert describedBy={textId}
    onOk={() => void service.confirmDelete(documentId)} onCancel={() => service.cancelDelete(documentId)}
    status={confirm.error && <span role="alert">{confirm.error.message}</span>}>
    <p id={textId}>Delete the job history of {jobs.length === 1 ? 'this job' : `these ${formatCount(jobs.length)} jobs`} on {state.label}? This cannot be undone.</p>
    <ul className="lfv-delete-jobs">
      {shown.map(job => <li key={job.id}>{job.name}</li>)}
      {jobs.length > shown.length && <li>and {formatCount(jobs.length - shown.length)} more</li>}
    </ul>
    <fieldset className="lfv-delete-scope" disabled={confirm.running}>
      <legend>Delete</legend>
      <label><input type="radio" name={`${textId}-scope`} checked={confirm.scope === 'all'} onChange={() => service.setConfirm(documentId, { scope: 'all' })} /> {jobs.length === 1 ? 'All of its history' : 'All of their history'}</label>
      <label><input type="radio" name={`${textId}-scope`} checked={confirm.scope === 'older'} onChange={() => service.setConfirm(documentId, { scope: 'older' })} /> Only history older than</label>
      <span className="lfv-delete-older">
        <input type="number" aria-label="Older Than" min={1} max={agentLimits.purgeCount} value={confirm.count} disabled={confirm.scope !== 'older'}
          onChange={event => service.setConfirm(documentId, { count: Number(event.target.value) })} />
        <select aria-label="Unit" value={confirm.unit} disabled={confirm.scope !== 'older'} onChange={event => service.setConfirm(documentId, { unit: Number(event.target.value) as AgentPurgeUnit })}>
          {([1, 2, 3] as const).map(unit => <option key={unit} value={unit}>{historyUnitLabels[unit]}</option>)}
        </select>
      </span>
    </fieldset>
    <p className="lfv-delete-note">The cut-off is counted back from the server's clock, as SQL Server Agent Properties' Delete old history does.</p>
  </SubDialog>
}

/** A Log File Viewer document. */
export default function LogFileViewer({ documentId }: { readonly documentId: string }) {
  const workbench = useWorkbench()
  const service = workbench.logViewer
  const { documents } = useServiceSnapshot(service)
  const state = documents[documentId]
  const handle = service.handle(documentId)
  const serverHandle = service.serverErrorLogHandle(documentId)
  const agentLogHandle = service.errorLogHandle(documentId)
  const live = useSyncExternalStore(handle?.subscribe ?? noSubscribe, handle?.getSnapshot ?? noLiveSnapshot, handle?.getSnapshot ?? noLiveSnapshot)
  const serverLive = useSyncExternalStore(serverHandle?.subscribe ?? noSubscribe, serverHandle?.getSnapshot ?? noLiveSnapshot, serverHandle?.getSnapshot ?? noLiveSnapshot)
  const agentLogLive = useSyncExternalStore(agentLogHandle?.subscribe ?? noSubscribe, agentLogHandle?.getSnapshot ?? noLiveSnapshot, agentLogHandle?.getSnapshot ?? noLiveSnapshot)
  const connected = useDocumentLive(service, documentId)
  const [copied, setCopied] = useState(false)
  const [sourcesOpen, setSourcesOpen] = useState(true)
  const [textDrafting, setTextDrafting] = useState(false)
  const [stepDrafting, setStepDrafting] = useState(false)
  const [clearSeq, setClearSeq] = useState(0)
  const sourcesToggleRef = useRef<HTMLButtonElement>(null)
  const railRef = useRef<HTMLDivElement>(null)
  const railHadFocusRef = useRef(false)
  const pointerFocusInRailRef = useRef(false)
  const pendingFocusRescueRef = useRef(false)
  const prevSourcesOpenRef = useRef(true)
  const bodyRef = useRef<HTMLDivElement>(null)
  // A list that a refused or failed read takes away passes the focus on.
  const heldFocus = useHeldFocus(bodyRef, () => listFocus(bodyRef.current?.closest('[data-lfv]')))
  const messageKey = state?.message?.key
  const activeMessageKeyRef = useRef(messageKey)
  useEffect(() => {
    activeMessageKeyRef.current = messageKey
    return () => { activeMessageKeyRef.current = undefined }
  }, [messageKey])
  useEffect(() => setCopied(false), [messageKey])
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(timer)
  }, [copied])
  useLayoutEffect(() => {
    const wasOpen = prevSourcesOpenRef.current
    prevSourcesOpenRef.current = sourcesOpen
    const shouldRescue = pendingFocusRescueRef.current || railHadFocusRef.current
    pendingFocusRescueRef.current = false
    if (wasOpen && !sourcesOpen && shouldRescue) {
      railHadFocusRef.current = false
      pointerFocusInRailRef.current = false
      const doc = sourcesToggleRef.current?.ownerDocument
      const active = doc?.activeElement
      if (!active || active === doc?.body) sourcesToggleRef.current?.focus({ preventScroll: true })
    }
  }, [sourcesOpen])
  if (!state || (state.hasAgent && !handle)) return <EmptyState className="workspace-empty" icon="history" title={logViewerTitle} detail="This document has closed." />
  const probe = live.probes[agentHistoryProbe]
  const runs = handle?.table(agentHistoryProbe, 0)
  const rows = runs?.descriptor.rowsAvailable
  const end = state.hasAgent ? service.ended(documentId) : undefined
  const availability = service.availability(documentId)
  const banner = state.hasAgent ? agentBanner(availability, state.service, false, false, 'history') : undefined
  const failure = state.hasAgent && !end && probe?.error && !probe.error.tables && probe.error.code !== 'AGENT_DISABLED' && (probe.state === 'failing' || probe.state === 'stale') ? probe.error : undefined
  const unavailable = probe?.state === 'unavailable' ? probe.note ?? 'The Log File Viewer is not available on this server.' : undefined
  const filtersOn = service.activeFilters(documentId)
  const choosing = state.hasAgent && state.pendingJob !== undefined
  const none = !choosing && (!state.hasAgent || state.checked?.length === 0)
  // With no runs to keep in place, the failed read is what the runs' area shows; after that it is a chip in the header.
  const historyError = probe?.error?.tables?.includes(0) ? probe.error : !none && rows === undefined ? failure : undefined
  const failureChip = failure === historyError ? undefined : failure
  const removed = !none && state.removed ? removedRunsText(state.removed, state.caps) : undefined
  // The runs grid shows (not no job, an unavailable source or a failed read): only then can a removed last run be selected.
  const runsShown = state.hasAgent && !end && !none && !unavailable && !historyError && !choosing
  // Before the first answer for these jobs nothing says that they have no runs, and nothing is on its way once the view stopped.
  const stopped = live.status === 'lost' || live.status === 'ended' || !!probe?.error && !probe.error.tables
  const awaited = !rows && service.runsAwaited(documentId)
  const awaitedState = stopped
    ? <EmptyState className="lfv-empty" icon="history" title="History not read" detail={failure?.message ?? banner?.text ?? (live.status === 'lost' ? 'The SQL backend stopped before the job history was read.' : 'The server was disconnected. Reconnect to it to read the job history.')} />
    : <EmptyState className="lfv-empty" icon="loading" title="Loading job history…" />
  const message = state.message
  const logs = state.hasAgent && state.logs.length > 0
  const serverLogs = state.serverLogs.length > 0
  const anyErrorLogs = logs || serverLogs
  const drafting = textDrafting || (!none && stepDrafting)
  const detailStep = state.selectedStep ?? state.headStep
  const runKey = state.run ? historyRunKeyText(state.run) : undefined
  const stepsWaiting = service.stepsWaiting(documentId)
  const stepsTable = handle?.table(agentHistoryProbe, 1)
  const windowId = `lfv-${documentId}-window`
  const verbs = [
    { command: 'agent.refreshHistory' as const, args: agentDocumentArgs(documentId, 'activeDocumentIsLogViewer'), label: 'Refresh' },
    ...state.hasAgent ? [{ command: 'agent.deleteHistory' as const, args: agentDocumentArgs(documentId, 'activeDocumentIsLogViewer'), label: 'Delete History…' }] : []
  ]
  // Both logs in one menu that always shows, so the header's buttons stay put as the sources change. An item says why it waits.
  const recycleAgentWhy = state.hasAgent ? service.recycleUnavailable(documentId) : 'SQL Server Agent does not run on this server.'
  const recycleServerWhy = service.serverRecycleUnavailable(documentId)
  const recycleItems: readonly JobMenuItem[] = [
    { id: 'agent', label: 'Agent Log…', icon: 'archive', disabled: !!recycleAgentWhy, title: recycleAgentWhy ?? recycleText.title, onSelect: () => service.askRecycle(documentId) },
    { id: 'server', label: 'SQL Server Log…', icon: 'archive', disabled: !!recycleServerWhy, title: recycleServerWhy ?? serverRecycleText.title, onSelect: () => service.askServerRecycle(documentId) }
  ]
  const copy = () => {
    if (message?.state !== 'ready') return
    const keyAtCopy = message.key
    void window.varia.writeClipboardText(message.text ?? '').then(
      result => { if (activeMessageKeyRef.current === keyAtCopy) setCopied(result.ok) },
      () => { if (activeMessageKeyRef.current === keyAtCopy) setCopied(false) }
    )
  }
  const handleRailFocus = () => { railHadFocusRef.current = true }
  const handleRailBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null
    if (!next || !event.currentTarget.contains(next)) railHadFocusRef.current = false
  }
  const handleSourcesTogglePointerDown = () => {
    const doc = sourcesToggleRef.current?.ownerDocument
    pointerFocusInRailRef.current = Boolean(sourcesOpen && railRef.current && doc?.activeElement && railRef.current.contains(doc.activeElement))
  }
  const handleSourcesToggleClick = () => {
    const doc = sourcesToggleRef.current?.ownerDocument
    const activeInRail = Boolean(railRef.current && doc?.activeElement && railRef.current.contains(doc.activeElement))
    const fromPointer = pointerFocusInRailRef.current
    pointerFocusInRailRef.current = false
    pendingFocusRescueRef.current = sourcesOpen ? (railHadFocusRef.current || activeInRail || fromPointer) : false
    setSourcesOpen(open => !open)
  }
  const subtitle = none && serverLogs && !logs ? 'SQL Server error log'
    : none && logs && !serverLogs ? 'Agent error log'
    : none && logs && serverLogs ? 'SQL Server & Agent error logs'
    : anyErrorLogs ? 'Job history & error log'
    : !state.hasAgent ? 'SQL Server error log'
    : 'Job history'
  const usingServerProbe = !state.hasAgent || (none && serverLogs && !logs)
  const usingAgentLogProbe = state.hasAgent && none && logs && !serverLogs
  const usingMergedLogProbes = state.hasAgent && none && serverLogs && logs
  const serverProbeState = serverLive.probes[serverErrorLogProbe]
  const agentLogProbeState = agentLogLive.probes[agentErrorLogProbe]
  const isProbeDegraded = (p: typeof serverProbeState) => p?.state === 'stale' || (p?.state === 'failing' && !p.error?.tables)
  const mergedUseAgent = usingMergedLogProbes && !isProbeDegraded(serverProbeState) && (isProbeDegraded(agentLogProbeState) || !serverHandle)
  const activeProbe = usingServerProbe ? serverProbeState
    : usingAgentLogProbe ? agentLogProbeState
    : usingMergedLogProbes ? (mergedUseAgent ? agentLogProbeState : serverProbeState)
    : probe
  const activeEnded = (usingServerProbe || usingAgentLogProbe || usingMergedLogProbes) ? false : !!end
  const stale = !activeEnded && isProbeDegraded(activeProbe) ? { since: activeProbe?.lastSampleAt ?? Date.now() } : undefined
  const pill = usingServerProbe
    ? (serverHandle ? probePillStatus(serverLive, serverErrorLogProbe, serverLogSpec.intervalMs.default) : { state: 'paused' as const, intervalMs: serverLogSpec.intervalMs.default })
    : usingAgentLogProbe
      ? (agentLogHandle ? probePillStatus(agentLogLive, agentErrorLogProbe, agentLogSpec.intervalMs.default) : { state: 'paused' as const, intervalMs: agentLogSpec.intervalMs.default })
      : usingMergedLogProbes
        ? (mergedUseAgent
          ? (agentLogHandle ? probePillStatus(agentLogLive, agentErrorLogProbe, agentLogSpec.intervalMs.default) : { state: 'paused' as const, intervalMs: agentLogSpec.intervalMs.default })
          : (serverHandle ? probePillStatus(serverLive, serverErrorLogProbe, serverLogSpec.intervalMs.default) : { state: 'paused' as const, intervalMs: serverLogSpec.intervalMs.default }))
        : probePillStatus(live, agentHistoryProbe, historySpec.intervalMs.default)
  const crumbArea = usingServerProbe ? 'Management' : 'SQL Server Agent'
  const tools = <>
    {stale && <StaleBadge updatedAt={activeProbe?.lastSampleAt} stale={stale} />}
    <button ref={sourcesToggleRef} type="button" className="document-verb lfv-sources-toggle" aria-pressed={sourcesOpen}
      title={sourcesOpen ? 'Hide Select logs' : 'Show Select logs'} onPointerDown={handleSourcesTogglePointerDown} onClick={handleSourcesToggleClick}>
      <Icon name="layout" /><span className="document-verb-label">Sources</span>
    </button>
    <JobToolbarMenu verb label="Recycle" icon="archive" disabled={!!recycleAgentWhy && !!recycleServerWhy}
      title={recycleAgentWhy && recycleServerWhy ? recycleServerWhy : 'Close an error log and start a new one'} items={recycleItems} />
  </>
  const body = <div className="document-body lfv" ref={bodyRef} {...heldFocus}>
    <ResizableSplit className="lfv-body" side="left" storageKey="agent.lfv.sources" defaultWidth={236} minWidth={188} maxWidth={380} minOtherWidth={460}
      railOpen={sourcesOpen} label="Resize Select logs" railLabel="Select logs" railClassName="lfv-sources" mainClassName="lfv-main"
      rail={<Sources documentId={documentId} state={state} jobsAwaited={!stopped && !end && !unavailable && !handle?.table(agentHistoryProbe, 2)} railRef={railRef} onFocusCapture={handleRailFocus} onBlurCapture={handleRailBlur} />}>
      <div className="activity-pane-tools lfv-tools" role="toolbar" aria-label="History filters">
        <span id={windowId} className="visually-hidden">Window</span>
        <Segmented id={`${windowId}-group`} labelledBy={windowId} manual
          segments={historyWindows.map(window => ({ value: window.days === undefined ? 'all' : String(window.days), label: window.label }))}
          value={state.days === undefined ? 'all' : String(state.days)}
          onChange={value => service.setDays(documentId, value === 'all' ? undefined : Number(value))} />
        <select aria-label="Outcome" className="activity-select lfv-outcome" value={state.outcome ?? ''} disabled={none}
          title={none ? 'Outcome filters job history only' : 'Filter runs by outcome'}
          onChange={event => service.setOutcome(documentId, (event.target.value || undefined) as HistoryOutcome | undefined)}>
          <option value="">Outcome: All</option>
          {historyOutcomes.map(outcome => <option key={outcome} value={outcome}>{historyOutcomeLabels[outcome]}</option>)}
        </select>
        <TextBox id={documentId} value={state.text} placeholder={none ? 'Filter Logs' : anyErrorLogs ? 'Filter Text' : 'Filter Runs'}
          clearSeq={clearSeq} onCommit={text => service.setText(documentId, text)} onDraft={setTextDrafting} />
        <StepBox value={state.step} clearSeq={clearSeq} disabled={none} onCommit={step => service.setStep(documentId, step)} onDraft={setStepDrafting} />
        <button type="button" className="activity-tool icon-only" disabled={filtersOn === 0 && !drafting}
          onMouseDown={event => event.preventDefault()}
          onClick={() => { setClearSeq(seq => seq + 1); service.clearFilters(documentId) }}
          aria-label="Clear Filters" title="Clear Filters: the window, the outcome, the text and the step"><Icon name="clear-all" /></button>
      </div>
      {removed && runsShown && <div className="lfv-removed" role="note" aria-label="Runs with deleted history">
        <Icon name="warning" />
        <span className="lfv-removed-text">{removed.text}</span>
        {service.canOpenAgentProperties(documentId) && <button type="button" className="lfv-removed-action" title={removed.title}
          onClick={() => service.openAgentProperties(documentId)}>Agent Properties…</button>}
        {state.propertiesError && <span className="lfv-removed-error" role="alert">{state.propertiesError}</span>}
      </div>}
      {!(none && anyErrorLogs) && <div className="lfv-grid">
        {state.engine === 'cloud' && !state.hasAgent ? <EmptyState icon="output" title="SQL Server error logs are not available" detail={state.note ?? 'Azure SQL Database does not expose SQL Server error logs or SQL Server Agent.'} />
          : !state.hasAgent ? <EmptyState icon="output" title="No SQL Server log checked" detail="Check one or more SQL Server logs in Select logs to view them." />
          : end ? (end.denied ? <div role="status"><EmptyState icon="lock" title="No access to SQL Server Agent" detail={end.message} /></div>
            : <InlineError role="status" message={end.message} code={end.code} actions={[{ label: 'Retry', run: () => service.refresh(documentId) }]} />)
          : unavailable ? <EmptyState icon="history" title="The Log File Viewer is not available" detail={unavailable} />
          : none ? <EmptyState icon="history" title="No job checked" detail="Check one or more jobs or error logs in Select logs to see their entries." />
          : historyError ? <InlineError role="status" message={historyError.message} code={historyError.code} actions={[{ label: 'Retry', run: () => service.refresh(documentId) }]} />
          : choosing ? awaitedState
          : <>
            <LiveGridPane live={handle!} probe={agentHistoryProbe} label="Runs" fillColumn={runMessageColumn} toneLabel={toneLabel} state={service.gridState(documentId, 0)} onGrid={grid => service.attachRuns(documentId, grid)} />
            {awaited ? awaitedState : rows === 0 && <EmptyState className="lfv-empty" icon="history"
              title={filtersOn ? 'No runs match the filters' : 'No runs'}
              detail={filtersOn ? 'Clear the filters to see every run in the history.' : 'The checked jobs have no history in this window.'}
              actions={filtersOn ? [{ label: 'Clear filters', run: () => { setClearSeq(seq => seq + 1); service.clearFilters(documentId) }, primary: true }] : []} />}
          </>}
      </div>}
      {serverLogs && logs ? <MergedLogPane documentId={documentId} state={state} />
        : serverLogs ? <ServerLogPane documentId={documentId} state={state} />
        : logs ? <ErrorLogPane documentId={documentId} state={state} />
        : null}
      {!none && !choosing && runs?.descriptor.truncated && <p className="lfv-note" role="note">{state.skipped
        ? `The checked jobs read first filled the ${formatCount(agentLimits.historyRows)}-row limit, so ${formatCount(state.skipped)} checked ${state.skipped === 1 ? 'job was' : 'jobs were'} not read: check fewer jobs or narrow the window.`
        : `Only the newest ${formatCount(agentLimits.historyRows)} history rows were read: narrow the window or check fewer jobs to see older runs.`}</p>}
      {runsShown && !state.run && state.removedRun && <section className="lfv-run lfv-run-removed" aria-label="Selected run">
        <div className="lfv-details-inner">
          <div className="lfv-details-head">
            <strong>{`Last run of ${state.removedRun.job}`}</strong>
            <span className="lfv-details-meta">{state.removedRun.outcome}<span className="agent-mono">{` · ${state.removedRun.started}`}</span></span>
          </div>
          <p className="lfv-message lfv-removed-details">{removedRunDetails(state.caps)}</p>
        </div>
      </section>}
      {state.run && <section className="lfv-run" aria-label="Selected run">
        <ResizableSplit side="right" storageKey="agent.lfv.message" defaultWidth={430} minWidth={260} maxWidth={720} minOtherWidth={300}
          label="Resize Message details" railLabel="Message details" railClassName="lfv-details" mainClassName="lfv-run-steps"
          rail={<div className="lfv-details-inner">
            <div className="lfv-details-head">
              <strong>{detailsHeading(detailStep)}</strong>
              {detailStep && <span className="lfv-details-meta">
                {detailStep.outcome}
                {(detailStep.started || detailStep.duration) && <span className="agent-mono">{` · ${[detailStep.started, detailStep.duration].filter(Boolean).join(' · ')}`}</span>}
              </span>}
              <button type="button" className="lfv-copy-btn" data-copied={copied || undefined} disabled={message?.state !== 'ready'} onClick={copy} aria-label="Copy the Message" title="Copy the Message">
                <Icon name={copied ? 'check' : 'copy'} />{copied ? 'Copied' : 'Copy'}
              </button>
            </div>
            {message?.state === 'failed' ? <InlineError role="status" message={message.text ?? 'The message could not be read.'} actions={[{ label: 'Retry', run: () => service.retryMessage(documentId) }]} />
              : message?.state === 'ready' ? <pre className="lfv-message" tabIndex={0}>{message.text || '(No message)'}</pre>
              : <p className="lfv-message-empty" role="status">Reading the message…</p>}
          </div>}>
          {stepsWaiting?.kind === 'failed' ? <InlineError role="status" message={stepsWaiting.text} code={stepsWaiting.code} actions={[{ label: 'Retry', run: () => service.refresh(documentId) }]} />
            : stepsWaiting?.kind === 'loading' ? <div className="lfv-run-loading"><Skeleton rows={3} label="Reading the run's steps" /></div>
            : stepsWaiting ? <p className="lfv-message-empty" role="status">{stepsWaiting.text}</p>
            : stepsTable && stepsTable.descriptor.rowsAvailable === 0 ? <p className="lfv-message-empty" role="status">No step rows for this run.</p>
            : <LiveGridPane key={runKey} live={handle!} probe={agentHistoryProbe} table={1} label="Run steps" fillColumn={stepMessageColumn} toneLabel={toneLabel} state={service.gridState(documentId, 1)} onGrid={grid => service.attachSteps(documentId, grid)} />}
        </ResizableSplit>
      </section>}
    </ResizableSplit>
    <DeleteDialog documentId={documentId} state={state} />
    <RecycleDialog documentId={documentId} state={state} />
    <ServerRecycleDialog documentId={documentId} state={state} />
  </div>
  return <DocumentFrame id={`lfv-${documentId}`} title={logViewerTitle} subtitle={subtitle}
    crumbs={[{ label: state.label }, { label: crumbArea }]}
    state={<>
      {connected ? <LivePill {...pill} /> : <DisconnectedChip text={disconnectedListText} />}
      {/* They come and go while people read, so they are in the header: the filters and lists keep their place. */}
      {banner && <NoticeChip label={banner.label} about="SQL Server Agent" text={banner.text} />}
      {failureChip && <NoticeChip label="History not read" about="Job history" text={failureChip.message} action={{ label: 'Retry', run: () => service.refresh(documentId) }} />}
      <span className="visually-hidden" role="status">{[connected ? undefined : disconnectedListText, banner?.text, failureChip?.message].filter(Boolean).join(' ')}</span>
    </>}
    tools={tools} verbs={verbs} attributes={{ 'data-lfv': documentId }} body={body} />
}
