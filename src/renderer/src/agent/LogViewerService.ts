// SQL Server Agent's Log File Viewer for job history (AG-5a, docs/sql-server-agent.md): one document per connection showing the
// checked jobs' runs, live. The backend reads and groups the history (the agent.history source); this service owns each document's
// sources (the checked jobs), filters, the selected run and step, the details pane's whole message (agent.historyMessage), this
// login's Agent role (agent.profile, for Delete History), Agent's state from agent.jobs' service probe, and Delete History, which
// runs actions.execute's deleteJobHistory behind a confirmation. AG-5b adds the Agent error logs as more sources of the same viewer:
// their list (agent.errorLogs, sysadmin), the checked logs' rows (the agent.errorLog source, opened while a log is checked, sharing the
// window and text filters), the selected row's message, and Recycle (actions.execute's recycleAgentErrorLog) behind its confirmation.
// Failures are values in the snapshot; nothing throws into React.
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import type { ActionExecuteResult } from '../../../shared/actions/schema'
import { agentLimits, agentPlatform, runStatuses } from '../../../shared/agent/catalog'
import { serverEngineOf, type ServerEngine } from '../../../shared/explorer/catalog'
import {
  agentHistoryProbe, agentHistorySource, deleteHistoryUnavailable, historyActiveFilters, historyArgs, historyDefaultDays, historyRunKeyText, historyUnitLabels, isHistoryMessageCut, logViewerTabName,
  parseHistoryRunDate, parseHistoryRunKey, type AgentHistoryDelete, type AgentPurgeUnit, type HistoryFilters, type HistoryOutcome, type HistoryRunKey
} from '../../../shared/agent/history'
import { agentAvailability, agentJobsSource, agentServiceProbe, type AgentAvailability, type AgentServiceSample } from '../../../shared/agent/jobs'
import {
  agentErrorLogProbe, agentErrorLogSource, errorLogArgs, errorLogsUnavailable, recycleText, recycleUnavailable,
  serverErrorLogProbe, serverErrorLogSource, serverRecycleText, serverRecycleUnavailable, type AgentErrorLog
} from '../../../shared/agent/error-log'
import { agentRoleOf, type AgentProfileState, type AgentRole } from '../../../shared/agent/profile'
import { liveProbes } from '../../../shared/live/catalog'
import { onUnexpectedError } from '../core/errors'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import { findInWindows, listFocus } from '../core/focus'
import { windows } from '../core/windows'
import type { LiveGrid, LiveGridState } from '../live/LiveGrid'
import { documentOwner, isTransientResultError, type LiveHandle, type LiveService, type LiveTable } from '../live/LiveService'
import type { LiveConnection } from '../services/connections'
import { CustomDocumentTargets, type CustomDocumentTargetOptions } from '../services/custom-document-targets'
import type { CustomDocumentProvider, DocumentService } from '../services/documents'
import type { EditorGroupService } from '../services/editor-groups'
import type { PaneService } from '../services/panes'
import { DocumentFeedback, namedNotice, type DocumentNotices } from './document-feedback'

const historySpec = liveProbes[agentHistoryProbe]
const columnsOf = (table: number) => Object.fromEntries(historySpec.tables![table].columns.map((column, index) => [column.id, index])) as Record<string, number>
const jobColumns = columnsOf(2)
const runColumns = columnsOf(0)
const stepColumns = columnsOf(1)
const outcomeLabels = new Set<string>(runStatuses.map(status => status.label))
const errorLogSpec = liveProbes[agentErrorLogProbe]
const entryColumns = Object.fromEntries(errorLogSpec.tables![0].columns.map((column, index) => [column.id, index])) as Record<string, number>
const serverLogSpec = liveProbes[serverErrorLogProbe]
const serverEntryColumns = Object.fromEntries(serverLogSpec.tables![0].columns.map((column, index) => [column.id, index])) as Record<string, number>
const cloudServerLogNote = 'SQL Server error logs are not available on Azure SQL Database.'

/** A job the login may see, from the source's third table: the viewer's sources. */
export interface HistoryJob { readonly id: string; readonly name: string; readonly owner: string; readonly running: boolean }
/** The selected step row as its cells read, for the details pane's heading and uncut message text. */
export interface HistoryStep { readonly instance: number; readonly stepId: string; readonly name: string; readonly outcome: string; readonly started: string; readonly duration: string; readonly messageId: string; readonly severity: string; readonly message?: string }
/** The details pane's whole message: the row it is for (`job:instance`), and the message, its read in flight, or why it failed. */
export interface HistoryMessage { readonly key: string; readonly state: 'reading' | 'ready' | 'failed'; readonly text?: string }
/** Delete History's confirmation: its scope, and the request on its way or how it ended. */
export interface DeleteConfirm {
  readonly scope: 'all' | 'older'
  readonly count: number
  readonly unit: AgentPurgeUnit
  readonly running: boolean
  readonly error?: { readonly code?: string; readonly message: string }
}

export interface LogViewerState extends HistoryFilters {
  readonly id: string
  readonly connectionId?: string
  readonly server: string
  readonly label: string
  /** Server engine kind (`box`, `managedInstance`, `cloud`): gates SQL Server error logs and Recycle. */
  readonly engine: ServerEngine
  /** Whether this server edition has SQL Server Agent (false on SQL Server Express and cloud editions). */
  readonly hasAgent: boolean
  /** A job named by its menu (a job node's View History), checked once the jobs list names its id. */
  readonly pendingJob?: string
  readonly jobs: readonly HistoryJob[]
  /** Why the last change to the checked jobs was refused (more than historyJobs). */
  readonly note?: string
  readonly selectedStep?: HistoryStep
  readonly message?: HistoryMessage
  readonly profile: AgentProfileState
  readonly service?: AgentServiceSample
  /** SQL Server Agent's history caps, where the login may read them (the probe's status). */
  readonly caps?: { readonly maxRows?: number; readonly perJob?: number }
  /** Checked jobs the history cap left unread in the last sample (the probe's historySkippedJobs). */
  readonly skipped?: number
  /** Removed last runs the runs grid lists in the last sample (the probe's historyRemovedRuns). */
  readonly removed?: number
  /** Why Agent Properties could not open from the removed runs' bar. */
  readonly propertiesError?: string
  /** The selected runs row when it is a removed last run (no run's rows to read): Message details explains it. */
  readonly removedRun?: RemovedRun
  /** The selected run's first row (its job outcome row, or its first step of a run with none): the details pane's heading with no step selected. */
  readonly headStep?: HistoryStep
  /** The run (`<job>:<instance>`) whose rows table 1 currently holds, or undefined while the selected run's steps are loading. */
  readonly stepsFor?: string
  readonly confirm?: DeleteConfirm
  /** The checked SQL Server Agent error logs by archive number (0 is Current), in the order they were checked (AG-5b). */
  readonly logs: readonly number[]
  /** The error logs Select logs lists (agent.errorLogs, sysadmin): reading, listed (`archives` false where the server lists none), or why not. */
  readonly errorLogs?: ErrorLogList
  /** The selected error log row, for the details pane. */
  readonly entry?: ErrorLogEntry
  /** Recycle's confirmation (Agent error log): its request on its way, or how it failed. */
  readonly recycle?: { readonly running: boolean; readonly error?: { readonly code?: string; readonly message: string } }
  /** The checked SQL Server error logs by archive number (0 is Current), in the order they were checked (QOL-15). */
  readonly serverLogs: readonly number[]
  /** The SQL Server error logs Select logs lists (agent.errorLogs source: 'server'). */
  readonly serverErrorLogs?: ErrorLogList
  /** The selected SQL Server error log row, for the details pane. */
  readonly serverEntry?: ServerLogEntry
  /** Recycle's confirmation (SQL Server error log): its request on its way, or how it failed. */
  readonly serverRecycle?: { readonly running: boolean; readonly error?: { readonly code?: string; readonly message: string } }
}
/** The error logs Select logs lists. */
export interface ErrorLogList { readonly state: 'reading' | 'ready' | 'failed'; readonly logs: readonly AgentErrorLog[]; readonly archives?: boolean; readonly error?: string }
/** An Agent error log row as its cells read. */
export interface ErrorLogEntry { readonly key: string; readonly date: string; readonly source: string; readonly type: string; readonly message: string }
/** A SQL Server error log row as its cells read (ProcessInfo instead of numeric ErrorLevel). */
export interface ServerLogEntry { readonly key: string; readonly date: string; readonly source: string; readonly processInfo: string; readonly message: string }
export interface LogViewerSnapshot { readonly documents: Readonly<Record<string, LogViewerState>> }

export function focusLogViewer(id: string): void { listFocus(findInWindows(`[data-lfv="${CSS.escape(id)}"]`))?.focus() }

export interface LogViewerServiceOptions extends CustomDocumentTargetOptions {
  readonly api: Pick<VariaApi, 'executeObjectAction' | 'agentProfile' | 'agentHistoryMessage' | 'agentErrorLogs'>
  readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'get' | 'activate' | 'getSnapshot' | 'subscribe' | 'focusActive' | 'focusAfterRead'>
  readonly panes: Pick<PaneService, 'getSnapshot' | 'subscribe'>
  readonly groups?: Pick<EditorGroupService, 'getSnapshot' | 'subscribe'>
  readonly live: Pick<LiveService, 'open'>
  readonly connections: ExternalStore<readonly LiveConnection[]>
  readonly focus?: (id: string) => void
  /** Says what a Delete History or a Recycle did. */
  readonly notices?: DocumentNotices
  readonly newId?: () => string
  /** After an Agent Recycle: Object Explorer reloads the server's Error Logs folder, whose labels changed. */
  readonly recycled?: (connectionId: string) => void
  /** After a SQL Server Recycle: Object Explorer reloads Management › SQL Server Logs, whose labels changed. */
  readonly serverRecycled?: (connectionId: string) => void
  /** Opens SQL Server Agent Properties on History for a connection (the removed runs' bar); throws when it cannot. */
  readonly agentProperties?: (connectionId: string) => void
}

/** The bar over the runs grid while it lists removed last runs (the probe's historyRemovedRuns): how many, and the tooltip with what deletes
 *  history: Agent's limits where read (not when they are off, -1), this viewer's Delete History and other purges, which all leave the last run. */
export function removedRunsText(count: number, caps?: { readonly maxRows?: number; readonly perJob?: number }): { readonly text: string; readonly title: string } {
  const number = count.toLocaleString('en-US')
  const text = count === 1
    ? "1 run has no history left in msdb: SQL Server Agent's history limits, Delete History or a purge deleted it, so only its start and outcome are known."
    : `${number} runs have no history left in msdb: SQL Server Agent's history limits, Delete History or a purge deleted their history, so only their start and outcome are known.`
  const title = caps?.maxRows === undefined
    ? "SQL Server Agent's history limits, Delete History or a history purge deleted this history. SQL Server Agent Properties › History shows the limits."
    : caps.maxRows < 0
      ? "SQL Server Agent's history limits are off, so Delete History or a history purge deleted this history."
      : `SQL Server Agent keeps at most ${caps.maxRows.toLocaleString('en-US')} history ${caps.maxRows === 1 ? 'row' : 'rows'}${caps.perJob !== undefined ? `, ${caps.perJob.toLocaleString('en-US')} per job` : ''}, deleting the oldest as jobs run; Delete History and history purges delete rows too. Raise the limits in SQL Server Agent Properties › History to keep more.`
  return { text, title }
}

/** A selected removed last run (a runs row keyed job:0): its row's cells, for Message details. */
export interface RemovedRun { readonly key: string; readonly job: string; readonly started: string; readonly outcome: string }
/** Message details for a selected removed last run: what is known of it, and why the rest is gone. */
export function removedRunDetails(caps?: { readonly maxRows?: number; readonly perJob?: number }): string {
  return `Only this run's start and outcome are left, stored as the job's last run. Its steps, duration and messages are no longer in msdb's job history.\n\n${removedRunsText(1, caps).title}`
}
const removedRunKey = /^[0-9a-fA-F-]{36}:0$/

export const logViewerText = {
  denied: "This login cannot read SQL Server Agent's job history: msdb grants it to sysadmin and to members of SQLAgentUserRole, SQLAgentReaderRole and SQLAgentOperatorRole.",
  failed: 'The Log File Viewer stopped reading the history.',
  tooMany: `Check at most ${agentLimits.historyJobs} jobs, or check All jobs.`,
  lost: 'The connection closed; whether the history was deleted is unknown. Refresh to check.',
  deleted: (jobs: number) => `Deleted the history of ${jobs} ${jobs === 1 ? 'job' : 'jobs'}.`,
  deletedOlder: (jobs: number, count: number, unit: AgentPurgeUnit) => `Deleted the history older than ${count} ${count === 1 ? historyUnitLabels[unit].slice(0, -1) : historyUnitLabels[unit]} of ${jobs} ${jobs === 1 ? 'job' : 'jobs'}.`,
  ambiguous: (name: string) => `Several jobs are named ${name}: check the one you want in Select logs.`,
  recycleLost: 'The connection closed; whether the error log was recycled is unknown. Refresh to check.'
} as const

/** Where a viewer opens: every job, the jobs given by id (Job Activity Monitor's selection), or one job by name (its node's menu);
 *  one Agent error log with no job checked (View Agent Log), one SQL Server error log with no job checked (View SQL Server Log),
 *  or with Recycle's confirmation open (`recycle` / `recycleServer`). */
export type LogViewerOpen = {
  readonly jobs?: readonly string[]
  readonly jobName?: string
  readonly errorLog?: number
  readonly serverLog?: number
  readonly recycle?: true
  readonly recycleServer?: true
}

/** A Delete History request's outcome line, or its failure. */
export function deleteOutcome(result: ApiResult<ActionExecuteResult> | undefined, jobs: number, thrown?: unknown, olderThan?: { readonly count: number; readonly unit: AgentPurgeUnit }): { readonly ok: true; readonly line: string } | { readonly ok: false; readonly code?: string; readonly message: string } {
  if (thrown !== undefined) return { ok: false, message: thrown instanceof Error ? thrown.message : String(thrown) }
  if (!result) return { ok: false, message: logViewerText.lost }
  if (!result.ok) return { ok: false, code: result.code, message: result.code === 'BACKEND_LOST' || result.code === 'CONNECTION_LOST' ? logViewerText.lost : result.error }
  if (result.value.error) return { ok: false, code: result.value.error.code, message: result.value.error.message }
  const messages = result.value.messages.filter(Boolean)
  return { ok: true, line: [olderThan ? logViewerText.deletedOlder(jobs, olderThan.count, olderThan.unit) : logViewerText.deleted(jobs), ...messages].join(' ') }
}

/**
 * The Log File Viewer documents (custom document kind 'agentLogViewer'), one per connection: View History on the Agent node, the
 * Jobs folder, a job and Job Activity Monitor's selection opens it, or shows the open one with those jobs checked.
 */
export class LogViewerService extends SnapshotStore<LogViewerSnapshot> implements Disposable, CustomDocumentProvider {
  readonly kind = 'agentLogViewer' as const
  readonly saves = false
  readonly inSaveAll = false
  private readonly newId: () => string
  private readonly registration: Disposable
  private readonly stopFollowing: () => void
  private readonly handles = new Map<string, LiveHandle>()
  private readonly services = new Map<string, LiveHandle>()
  private readonly gridStates = new Map<string, LiveGridState>()
  private readonly grids = new Map<string, { readonly grid: LiveGrid; readonly stop: () => void }>()
  private readonly stepGrids = new Map<string, { readonly grid: LiveGrid; readonly stop: () => void; read: number }>()
  private readonly watches = new Map<string, () => void>()
  private readonly reads = new Map<string, number>()
  private readonly stepChecks = new Map<string, number>()
  private readonly waitingStepTables = new Map<string, LiveTable | undefined>()
  private readonly sameJobSwitch = new Map<string, boolean>()
  private readonly truncatedSkipped = new Map<string, number>()
  private readonly emptySkipped = new Map<string, number>()
  private readonly removedReads = new Map<string, number>()
  /** The view's args since the checked jobs or the window last changed, by document: a sample of older ones does not say those jobs have no runs. */
  private readonly sourceSeqs = new Map<string, number>()
  private readonly runReads = new Map<string, number>()
  private readonly errorHandles = new Map<string, { readonly handle: LiveHandle; args: string; sqlKey: string; hadDays: boolean }>()
  private readonly entryGrids = new Map<string, { readonly grid: LiveGrid; readonly stop: () => void; read: number }>()
  private readonly logReads = new Map<string, number>()
  private readonly serverErrorHandles = new Map<string, { readonly handle: LiveHandle; args: string; sqlKey: string; days: number | undefined }>()
  private readonly serverEntryGrids = new Map<string, { readonly grid: LiveGrid; readonly stop: () => void; read: number }>()
  private readonly serverLogReads = new Map<string, number>()
  private readonly targetBindings: CustomDocumentTargets
  private readonly feedback: DocumentFeedback
  private disposed = false

  constructor(private readonly options: LogViewerServiceOptions) {
    super({ documents: {} })
    this.targetBindings = new CustomDocumentTargets(options)
    this.feedback = new DocumentFeedback(options.notices)
    this.newId = options.newId ?? (() => crypto.randomUUID())
    this.registration = options.documents.registerProvider(this)
    const follow = () => { try { this.following() } catch (failure) { onUnexpectedError(failure) } }
    const stopDocuments = options.documents.subscribe(follow), stopConnections = options.connections.subscribe(follow)
    this.stopFollowing = () => { stopDocuments(); stopConnections() }
  }

  get(id: string | undefined): LogViewerState | undefined { return id === undefined ? undefined : this.getSnapshot().documents[id] }
  handle(id: string): LiveHandle | undefined { return this.handles.get(id) }
  gridState(id: string, table: number | 'log' | 'serverLog' | 'mergedLog'): LiveGridState {
    const key = `${id}:${table}`
    let state = this.gridStates.get(key)
    if (!state) this.gridStates.set(key, state = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false })
    return state
  }
  availability(id: string): AgentAvailability { return this.live(id) ? agentAvailability(this.get(id)?.service) : 'pending' }
  role(id: string): AgentRole { return agentRoleOf(this.get(id)?.profile) }
  activeFilters(id: string): number { const state = this.get(id); return state ? historyActiveFilters(state) : 0 }

  // --- Opening ---------------------------------------------------------------------------------------------------------

  /** Opens as `open` does, for a command or a button: the viewer takes the focus, unless a Recycle's confirmation has it. */
  show(connectionId: string, where: LogViewerOpen = {}): string {
    const id = this.open(connectionId, where), state = this.get(id)
    if (state?.recycle || state?.serverRecycle) return id
    this.options.documents.focusActive()
    // A job known by its name has no list until the jobs are read: the focus moves there then, unless the user has pressed something meanwhile.
    if (state?.pendingJob === undefined) return id
    const input = windows.inputRevision
    const stop = this.subscribe(() => {
      const now = this.get(id)
      if (now?.pendingJob !== undefined && input === windows.inputRevision) return
      stop()
      if (now && input === windows.inputRevision) this.options.documents.focusAfterRead(id)
    })
    return id
  }

  open(connectionId: string, where: LogViewerOpen = {}): string {
    if (this.disposed) throw new Error('The Log File Viewer is not available.')
    const connection = this.options.connections.getSnapshot().find(item => item.id === connectionId && !item.lost && (!item.lifecycle || item.lifecycle.state === 'connected'))
    if (!connection) throw new Error('Connect to the server first.')
    if (where.jobs && where.jobs.length > agentLimits.historyJobs) throw new Error(logViewerText.tooMany)
    const engine = serverEngineOf(connection.engineEdition)
    const hasAgent = connection.engineEdition === undefined ? true : agentPlatform(connection.engineEdition, !!connection.linux) !== null
    const expressDefaultServer = !hasAgent && engine !== 'cloud' && where.serverLog === undefined && where.errorLog === undefined && !where.jobs && where.jobName === undefined
    const requestedServerLog = engine === 'cloud' ? [] : where.serverLog !== undefined ? [where.serverLog] : expressDefaultServer ? [0] : []
    const checked = !hasAgent ? [] : where.jobs ? where.jobs.map(id => id.toLowerCase()) : where.jobName !== undefined || where.errorLog !== undefined || where.serverLog !== undefined ? [] : undefined
    const existing = Object.values(this.getSnapshot().documents).find(state => state.connectionId === connectionId)
    if (existing) {
      this.options.documents.activate(existing.id)
      if (where.recycle) {
        // Recycle keeps the viewer's sources (it may be cancelled), and checks Current only when no log is checked and its confirmation
        // opened: a refused Recycle (below sysadmin, Managed Instance) leaves the sources alone and only says why.
        this.askRecycle(existing.id)
        if (this.get(existing.id)?.recycle && !this.get(existing.id)?.logs.length) { this.patch(existing.id, { logs: [0] }); this.syncErrorLog(existing.id) }
        return existing.id
      }
      if (where.recycleServer) {
        this.askServerRecycle(existing.id)
        if (this.get(existing.id)?.serverRecycle && !this.get(existing.id)?.serverLogs.length && engine !== 'cloud') { this.patch(existing.id, { serverLogs: [0] }); this.syncServerErrorLog(existing.id) }
        if (!this.get(existing.id)?.serverErrorLogs && engine !== 'cloud') void this.readServerErrorLogs(existing.id)
        return existing.id
      }
      if (where.serverLog !== undefined) {
        if (engine === 'cloud') {
          this.setFilters(existing.id, { checked: [], run: undefined }, { pendingJob: undefined, note: cloudServerLogNote, logs: [], entry: undefined, serverLogs: [], serverEntry: undefined })
          return existing.id
        }
        this.setFilters(existing.id, { checked: [], run: undefined }, { pendingJob: undefined, note: undefined, logs: [], entry: undefined, serverLogs: [where.serverLog], serverEntry: undefined })
        if (!this.get(existing.id)?.serverErrorLogs) void this.readServerErrorLogs(existing.id)
        return existing.id
      }
      // What is asked for replaces every other source: job history shows no error log beside it. A server without SQL Server Agent has no
      // job history, so there the SQL Server error logs stay.
      this.setFilters(existing.id, { checked, run: undefined }, {
        pendingJob: where.jobName, note: undefined, logs: where.errorLog !== undefined ? [where.errorLog] : [], entry: undefined,
        ...hasAgent || where.errorLog !== undefined ? { serverLogs: [], serverEntry: undefined } : {}
      })
      return existing.id
    }
    const label = connection.displayName || connection.server
    const document = this.options.documents.openCustom('agentLogViewer', logViewerTabName(label), connection.id, hasAgent ? 'msdb' : 'master')
    this.targetBindings.bind(document.id, connection.id)
    const state: LogViewerState = {
      id: document.id, connectionId: connection.id, server: connection.server, label, engine, hasAgent, text: '', days: historyDefaultDays, jobs: [], profile: { status: 'unknown' },
      logs: hasAgent && where.errorLog !== undefined ? [where.errorLog] : [],
      serverLogs: requestedServerLog,
      ...engine === 'cloud' && where.serverLog !== undefined ? { note: cloudServerLogNote } : {},
      ...checked ? { checked } : {}, ...hasAgent && where.jobName !== undefined ? { pendingJob: where.jobName } : {}
    }
    this.put(state)
    if (hasAgent) {
      this.subscribeLive(state)
      this.syncErrorLog(state.id)
      void this.readProfile(state.id)
    }
    this.syncServerErrorLog(state.id)
    if (engine !== 'cloud' && (!hasAgent || requestedServerLog.length > 0)) void this.readServerErrorLogs(state.id)
    if (where.recycle) this.askRecycle(state.id)
    if (where.recycleServer) this.askServerRecycle(state.id)
    return document.id
  }

  private subscribeLive(state: LogViewerState): void {
    const owner = documentOwner(state.id, this.options.documents, this.options.panes, this.options.groups)
    const connectionId = () => this.live(state.id) ? this.options.documents.get(state.id)?.connectionId : undefined
    const handle = this.options.live.open({
      connectionId: state.connectionId!, source: agentHistorySource, args: historyArgs(state), probes: [{ probe: agentHistoryProbe, intervalMs: historySpec.intervalMs.default }]
    }, { ...owner, connectionId })
    // Agent's state for the banner, from Job Activity Monitor's service probe: no permission needed, and it says when to read again.
    const service = this.options.live.open({
      connectionId: state.connectionId!, source: agentJobsSource, probes: [{ probe: agentServiceProbe, intervalMs: liveProbes[agentServiceProbe].intervalMs.default }]
    }, { ...owner, connectionId })
    this.handles.set(state.id, handle)
    this.services.set(state.id, service)
    const ticks = handle.onTick(({ tick }) => {
      const sample = tick.samples.find(item => item.probe === agentHistoryProbe)
      if (!sample) return
      if (!sample.resorted) {
        const value = (key: string) => { const entry = sample.status?.find(item => item.id === key); return typeof entry?.value === 'number' ? entry.value : undefined }
        if (sample.status?.length) {
          const caps = { maxRows: value('historyMaxRows'), perJob: value('historyMaxRowsPerJob') }
          const before = this.get(state.id)?.caps
          if (before?.maxRows !== caps.maxRows || before?.perJob !== caps.perJob) this.patch(state.id, { caps })
        }
        // Sent only while the cap left checked jobs unread; a sample without it clears it.
        if (sample.tables?.length || sample.status?.length) {
          const skipped = value('historySkippedJobs'), removed = value('historyRemovedRuns')
          if (this.get(state.id)?.skipped !== skipped) this.patch(state.id, { skipped })
          if (this.get(state.id)?.removed !== removed) this.patch(state.id, { removed, ...removed === undefined ? { propertiesError: undefined } : {} })
        }
        void this.readJobs(state.id)
      }
      void this.verifySteps(state.id, sample.tables?.some(table => table.table === 1) ?? false, !!sample.resorted)
    })
    const serviceTicks = service.onTick(({ tick }) => {
      for (const sample of tick.samples) {
        if (sample.probe !== agentServiceProbe || !sample.status) continue
        const value = (key: string) => { const entry = sample.status!.find(item => item.id === key); return typeof entry?.value === 'number' ? entry.value : undefined }
        const next: AgentServiceSample = { agentXps: value('agentXps'), serviceState: value('serviceState'), startupType: value('startupType') }
        const before = this.get(state.id)?.service
        if (before?.agentXps !== next.agentXps || before?.serviceState !== next.serviceState || before?.startupType !== next.startupType) this.patch(state.id, { service: next })
        // Agent usable again while the history stopped on AGENT_DISABLED: read again so the viewer resumes by itself.
        if (agentAvailability(next) === 'running' && handle.getSnapshot().probes[agentHistoryProbe]?.error?.code === 'AGENT_DISABLED') handle.refresh()
      }
    })
    this.watches.set(state.id, () => { ticks.dispose(); serviceTicks.dispose() })
  }

  private async readProfile(id: string): Promise<void> {
    const connectionId = this.get(id)?.connectionId
    if (!connectionId) return
    let profile: AgentProfileState
    try {
      const result = await this.options.api.agentProfile({ connectionId, requestId: this.newId() })
      profile = !result.ok ? { status: 'failed', error: { code: 'SQL_ERROR', message: result.error, retryable: true } }
        : result.value.profile ? { status: 'ready', profile: result.value.profile }
        : { status: 'failed', error: result.value.error ?? { code: 'SQL_ERROR', message: 'The Agent role could not be read.', retryable: true } }
    } catch (failure) {
      profile = { status: 'failed', error: { code: 'SQL_ERROR', message: failure instanceof Error ? failure.message : String(failure), retryable: true } }
    }
    if (this.get(id)?.connectionId !== connectionId) return
    this.patch(id, { profile })
    const role = agentRoleOf(profile)
    if (role === 'sysadmin') {
      void this.readErrorLogs(id)
      if (this.get(id)?.engine !== 'cloud' && !this.get(id)?.serverErrorLogs) void this.readServerErrorLogs(id)
      return
    }
    // A login below sysadmin cannot read the error logs and Select logs lists none for it to uncheck: a log checked by View Agent Log
    // (from the palette) is unchecked, and the note says why.
    const why = errorLogsUnavailable(role)
    if (role !== 'unknown' && role !== 'profileFailed' && why && this.get(id)?.logs.length) {
      this.patch(id, { logs: [], entry: undefined, note: why })
      this.syncErrorLog(id)
    }
  }

  /** The jobs list (table 2), after each sample: the sources, and a job named by its menu checked by its id. */
  private async readJobs(id: string): Promise<void> {
    const table = this.handles.get(id)?.table(agentHistoryProbe, 2)
    if (!table) return
    const read = (this.reads.get(id) ?? 0) + 1
    this.reads.set(id, read)
    const count = Math.min(table.descriptor.rowsAvailable, agentLimits.listRows)
    const columns = historySpec.tables![2].columns.length
    let window: { readonly count: number; readonly text: readonly string[] }
    try {
      window = count ? await table.handle.getWindow(0, count, { colStart: 0, colEnd: columns, display: false }) : { count: 0, text: [] as string[] }
    } catch (error) {
      if (this.reads.get(id) !== read || this.disposed || isTransientResultError(error)) return
      onUnexpectedError(error)
      return
    }
    if (this.reads.get(id) !== read) return
    const jobs: HistoryJob[] = []
    for (let row = 0; row < window.count; row++) {
      const cell = (column: string) => window.text[row * columns + jobColumns[column]] ?? ''
      if (cell('jobId')) jobs.push({ id: cell('jobId').toLowerCase(), name: cell('jobName'), owner: cell('jobOwner'), running: cell('jobRunning') === 'Yes' })
    }
    const state = this.get(id)
    if (!state) return
    if (JSON.stringify(state.jobs) !== JSON.stringify(jobs)) this.patch(id, { jobs })
    if (state.pendingJob !== undefined) {
      const named = jobs.filter(item => item.name === state.pendingJob)
      // Two jobs may share a name (a multi-server job and a local one): check neither and say so, rather than guess.
      if (named.length > 1) this.patch(id, { pendingJob: undefined, note: logViewerText.ambiguous(state.pendingJob) })
      else if (named.length === 1) this.setFilters(id, { checked: [named[0].id] }, { pendingJob: undefined })
      else if (window.count || table.descriptor.rowsAvailable === 0) this.patch(id, { pendingJob: undefined, note: `The job ${state.pendingJob} is not in the jobs this login sees.` })
    }
  }

  private disposeAgentLive(id: string): void {
    this.attachRuns(id, undefined)
    this.attachSteps(id, undefined)
    this.closeErrorLog(id)
    this.watches.get(id)?.()
    this.watches.delete(id)
    this.handles.get(id)?.dispose()
    this.handles.delete(id)
    this.sourceSeqs.delete(id)
    this.services.get(id)?.dispose()
    this.services.delete(id)
  }

  private following(): void {
    const snapshot = this.options.connections.getSnapshot()
    for (const state of Object.values(this.getSnapshot().documents)) {
      const connectionId = this.options.documents.get(state.id)?.connectionId
      if (connectionId === state.connectionId) continue
      const connection = connectionId ? snapshot.find(item => item.id === connectionId) : undefined
      const nextEngine = connection ? serverEngineOf(connection.engineEdition) : state.engine
      const nextHasAgent = connection ? (connection.engineEdition === undefined ? true : agentPlatform(connection.engineEdition, !!connection.linux) !== null) : state.hasAgent
      const nextServer = connection?.server ?? state.server
      const nextLabel = connection ? (connection.displayName || connection.server) : state.label
      // A new connection (a reconnect, or another server): its jobs, caps and the login's role are read again, so the old connection's checked
      // jobs and run go (not when the document only lost its connection). An open Delete History confirmation closes: its jobs were the old
      // connection's, and All jobs would otherwise widen it to every job listed next.
      const moved = connectionId !== undefined && state.connectionId !== undefined
      const confirm = state.confirm?.running ? state.confirm : undefined
      const recycle = state.recycle?.running ? state.recycle : undefined
      const serverRecycle = state.serverRecycle?.running ? state.serverRecycle : undefined
      this.patch(state.id, {
        connectionId, server: nextServer, label: nextLabel, engine: nextEngine, hasAgent: nextHasAgent,
        confirm, recycle, serverRecycle, selectedStep: undefined, headStep: undefined, stepsFor: undefined, message: undefined, profile: { status: 'unknown' },
        ...!nextHasAgent ? { jobs: [], caps: undefined, logs: [], errorLogs: undefined, entry: undefined, removed: undefined, removedRun: undefined, service: undefined, propertiesError: undefined } : {},
        ...nextEngine === 'cloud' ? { serverLogs: [], serverErrorLogs: undefined, serverEntry: undefined } : {},
        ...moved ? { jobs: [], caps: undefined, note: undefined, pendingJob: undefined, logs: [], errorLogs: undefined, entry: undefined, serverLogs: [], serverErrorLogs: undefined, serverEntry: undefined, removed: undefined, removedRun: undefined, propertiesError: undefined } : {}
      })
      if (state.hasAgent && !nextHasAgent) this.disposeAgentLive(state.id)
      if (!state.hasAgent && nextHasAgent && connectionId) this.subscribeLive(this.get(state.id)!)
      if (nextEngine === 'cloud') this.closeServerErrorLog(state.id)
      this.stepChecks.set(state.id, (this.stepChecks.get(state.id) ?? 0) + 1)
      this.sameJobSwitch.delete(state.id)
      this.truncatedSkipped.delete(state.id)
      this.emptySkipped.delete(state.id)
      if (!moved && connectionId && nextHasAgent && state.run) this.waitingStepTables.set(state.id, this.handles.get(state.id)?.table(agentHistoryProbe, 1))
      else this.waitingStepTables.delete(state.id)
      if (moved) {
        if (nextHasAgent) this.setFilters(state.id, { checked: undefined, run: undefined })
        else if (nextEngine !== 'cloud') {
          this.patch(state.id, { checked: [], run: undefined, serverLogs: [0] })
          this.syncServerErrorLog(state.id)
        } else {
          this.patch(state.id, { checked: [], run: undefined, serverLogs: [] })
          this.closeServerErrorLog(state.id)
        }
      } else if (connectionId && !state.hasAgent && nextHasAgent) {
        this.setFilters(state.id, { checked: undefined, run: undefined })
      } else if (connectionId && state.hasAgent && !nextHasAgent && nextEngine !== 'cloud' && !this.get(state.id)?.serverLogs.length) {
        this.patch(state.id, { checked: [], run: undefined, serverLogs: [0] })
        this.syncServerErrorLog(state.id)
      }
      if (connectionId) {
        if (nextHasAgent) void this.readProfile(state.id)
        else if (nextEngine !== 'cloud') void this.readServerErrorLogs(state.id)
      }
      // A run kept through a lost connection reads its message again on the new one (nothing else would, as the run did not change).
      if (nextHasAgent) void this.readMessage(state.id)
    }
  }

  /** How the view ended, when it failed: the document then says why in place of its rows. */
  ended(id: string): { readonly code?: string; readonly message: string; readonly denied: boolean } | undefined {
    const snapshot = this.handles.get(id)?.getSnapshot()
    const probe = snapshot?.probes[agentHistoryProbe]?.error
    if (snapshot?.status !== 'ended' && probe?.code === 'PERMISSION_DENIED' && !probe.tables) return { code: probe.code, message: logViewerText.denied, denied: true }
    if (snapshot?.status !== 'ended' || (snapshot.ended ? snapshot.ended.ended !== 'failed' : !snapshot.error)) return undefined
    const code = snapshot.ended?.code ?? snapshot.error?.code
    const denied = code === 'PERMISSION_DENIED'
    return { ...code ? { code } : {}, message: denied ? logViewerText.denied : snapshot.ended?.message ?? snapshot.error?.message ?? logViewerText.failed, denied }
  }

  /** Whether no sample has answered for the checked jobs and window yet, so a list without runs says nothing about them. */
  runsAwaited(id: string): boolean {
    const handle = this.handles.get(id)
    return !!handle && (this.get(id)?.pendingJob !== undefined || !handle.table(agentHistoryProbe, 0) || (handle.sampledSeq?.(agentHistoryProbe) ?? Infinity) < (this.sourceSeqs.get(id) ?? 0))
  }

  // --- Sources and filters -------------------------------------------------------------------------------------------------

  /** A job's checkbox; `undefined` the All jobs box. */
  toggleJob(id: string, job: string | undefined): void {
    const state = this.get(id)
    if (!state) return
    // What the user checks takes the place of a job still waiting for its id.
    if (job === undefined) { this.setFilters(id, { checked: state.checked === undefined ? [] : undefined, run: undefined }, { note: undefined, pendingJob: undefined }); return }
    const key = job.toLowerCase()
    const all = state.jobs.map(item => item.id)
    const waiting = this.pendingJobId(id)
    const current = [...state.checked ?? all, ...waiting === undefined ? [] : [waiting]]
    const next = current.includes(key) ? current.filter(item => item !== key) : [...current, key]
    // Every job checked again reads as All jobs, which has no cap.
    if (next.length === all.length && all.every(item => next.includes(item))) { this.setFilters(id, { checked: undefined, run: undefined }, { note: undefined, pendingJob: undefined }); return }
    if (next.length > agentLimits.historyJobs) { this.patch(id, { note: logViewerText.tooMany }); return }
    this.setFilters(id, { checked: next, run: undefined }, { note: undefined, pendingJob: undefined })
  }
  /** The listed job a job node named, while the next sample has still to check it. */
  pendingJobId(id: string): string | undefined {
    const state = this.get(id), named = state?.pendingJob === undefined ? [] : state.jobs.filter(job => job.name === state.pendingJob)
    return named.length === 1 ? named[0].id : undefined
  }
  /** Whether a job's box is checked, and the All jobs box's tristate. */
  isChecked(id: string, job: string): boolean { const state = this.get(id); return !!state && (state.checked === undefined || state.checked.includes(job.toLowerCase()) || this.pendingJobId(id) === job.toLowerCase()) }
  allChecked(id: string): boolean | 'mixed' {
    const state = this.get(id)
    if (!state || state.checked === undefined) return true
    return state.checked.length === 0 && state.pendingJob === undefined ? false : 'mixed'
  }
  /** The jobs Delete History would act on: the checked ones (every listed job with All jobs checked). */
  checkedJobs(id: string): readonly HistoryJob[] {
    const state = this.get(id)
    if (!state) return []
    return state.checked === undefined ? state.jobs : state.jobs.filter(job => state.checked!.includes(job.id))
  }

  setDays(id: string, days: number | undefined): void { this.setFilters(id, { days, run: undefined }) }
  setOutcome(id: string, outcome: HistoryOutcome | undefined): void { this.setFilters(id, { outcome, run: undefined }) }
  setText(id: string, text: string): void { if (this.get(id)?.text !== text) this.setFilters(id, { text, run: undefined }) }
  setStep(id: string, step: number | undefined): void { this.setFilters(id, { step, run: undefined }) }
  clearFilters(id: string): void { this.setFilters(id, { days: historyDefaultDays, outcome: undefined, text: '', step: undefined, run: undefined }) }

  private setFilters(id: string, patch: Partial<HistoryFilters>, extra: Partial<LogViewerState> = {}, deferMessage = false): void {
    const before = this.get(id)
    if (!before) return
    const runChanged = 'run' in patch && (patch.run?.job !== before.run?.job || patch.run?.instance !== before.run?.instance)
    const next = { ...before, ...patch, ...extra }
    const beforeArgs = historyArgs(before), nextArgs = historyArgs(next)
    const sqlChanged = JSON.stringify(beforeArgs.jobs) !== JSON.stringify(nextArgs.jobs) || beforeArgs.days !== nextArgs.days
    if (runChanged) {
      this.stepChecks.set(id, (this.stepChecks.get(id) ?? 0) + 1)
      const stepGridState = this.gridStates.get(`${id}:1`)
      if (stepGridState) {
        stepGridState.topRow = 0
        stepGridState.virtualTop = 0
        stepGridState.scrollLeft = 0
        delete stepGridState.pushed
        delete stepGridState.selection
        delete stepGridState.keys
        delete stepGridState.keysIn
      }
      if (next.run) {
        this.waitingStepTables.set(id, this.handles.get(id)?.table(agentHistoryProbe, 1))
        this.sameJobSwitch.set(id, !!before.run && before.run.job === next.run.job)
        this.truncatedSkipped.delete(id)
        this.emptySkipped.delete(id)
      } else {
        this.waitingStepTables.delete(id)
        this.sameJobSwitch.delete(id)
        this.truncatedSkipped.delete(id)
        this.emptySkipped.delete(id)
      }
    }
    // New sources (or another connection) list other runs: a selected removed last run goes with the old ones.
    const sources = 'checked' in patch ? { removedRun: undefined } : {}
    this.patch(id, { ...patch, ...extra, ...sources, ...runChanged ? { selectedStep: undefined, headStep: undefined, stepsFor: undefined, message: undefined } : {} })
    this.syncErrorLog(id)
    this.syncServerErrorLog(id)
    if (runChanged) {
      if (!deferMessage) void this.readMessage(id)
      // Only check the existing table 1 immediately when it is not already known to belong to another run.
      if (next.run && !before.stepsFor) void this.verifySteps(id, false, false)
    }
    if (JSON.stringify(nextArgs) === JSON.stringify(beforeArgs)) return
    const handle = this.handles.get(id)
    if (!handle) return
    // Set while disconnected too: the subscription after a reconnect takes the args set meanwhile.
    // SQL-reading changes (checked jobs, date window) carry refresh in the same update while live so load-guard slowdowns do not stall them;
    // in-memory changes (run selection, outcome, text, step) recompute immediately without SQL or refresh.
    handle.setArgs(nextArgs, sqlChanged && this.live(id) ? { refresh: true } : undefined)
    const seq = sqlChanged ? handle.argsState?.(agentHistoryProbe).seq : undefined
    if (seq !== undefined) this.sourceSeqs.set(id, seq)
    if (this.live(id)) {
      const status = handle.getSnapshot().status
      if (status === 'ended' || status === 'dormant') handle.refresh()
    }
  }

  // --- Grids, the selected run and step, and the details pane ----------------------------------------------------------------

  attachRuns(id: string, grid: LiveGrid | undefined): void {
    this.grids.get(id)?.stop()
    this.grids.delete(id)
    // No runs grid (no job checked, a failed read): no selected removed last run either.
    if (!grid) { if (this.get(id)?.removedRun) this.patch(id, { removedRun: undefined }); return }
    const follow = () => {
      const key = grid.getSnapshot().activeKey
      const state = this.get(id)
      if (!state) return
      // A removed last run has no rows to read: no run, and Message details explains it from the row's own cells.
      if (key !== undefined && removedRunKey.test(key)) {
        if (state.run) this.setFilters(id, { run: undefined })
        // Read on every grid change: the key stays job:0 while the row's start or outcome may change.
        this.readRemovedRun(id, grid, key).catch(onUnexpectedError)
        return
      }
      if (state.removedRun) this.patch(id, { removedRun: undefined })
      const run = key === undefined ? undefined : parseHistoryRunKey(key)
      if (run?.job === state.run?.job && run?.instance === state.run?.instance) return
      const snapshot = grid.getSnapshot()
      const hasRow = !!run && !!snapshot.table && snapshot.selection?.active.row !== undefined && snapshot.selection.active.row >= 0 && snapshot.selection.active.row < snapshot.table.descriptor.rowsAvailable
      this.setFilters(id, { run }, {}, hasRow)
      if (hasRow && run) this.readRunMessage(id, grid, run).catch(onUnexpectedError)
    }
    this.grids.set(id, { grid, stop: grid.subscribe(follow) })
    follow()
  }

  /** Reads the selected run row from table 0 so a finished run whose message was not cut avoids an unnecessary agent.historyMessage RPC. */
  private async readRunMessage(id: string, grid: LiveGrid, run: HistoryRunKey): Promise<void> {
    const read = (this.runReads.get(id) ?? 0) + 1
    this.runReads.set(id, read)
    const fallback = () => {
      if (this.runReads.get(id) !== read || this.disposed) return
      const current = this.get(id)
      if (current?.run?.job === run.job && current.run.instance === run.instance && !current.selectedStep && !current.message)
        void this.readMessage(id)
    }
    const snapshot = grid.getSnapshot(), table = snapshot.table, row = snapshot.selection?.active.row
    if (!table || row === undefined || row < 0 || row >= table.descriptor.rowsAvailable) { fallback(); return }
    const columns = historySpec.tables![0].columns.length
    let window: Awaited<ReturnType<LiveTable['handle']['getWindow']>>
    try {
      window = await table.handle.getWindow(row, 1, { colStart: 0, colEnd: columns, display: false })
    } catch (error) {
      if (this.runReads.get(id) !== read || this.disposed) return
      fallback()
      if (!isTransientResultError(error)) onUnexpectedError(error)
      return
    }
    if (this.runReads.get(id) !== read || this.disposed) return
    if (!window.count) { fallback(); return }
    const current = this.get(id)
    if (!current?.run || current.run.job !== run.job || current.run.instance !== run.instance || current.selectedStep) return
    const cell = (column: string) => {
      const idx = runColumns[column]
      return window.flags && (window.flags[idx] & 1) !== 0 ? '' : window.text[idx] ?? ''
    }
    if (cell('runKey').toLowerCase() !== historyRunKeyText(run)) { fallback(); return }
    // Finished runs show the job outcome row's (step 0) message in runMessage; orphan runs show a synthetic explanation in table 0 and wait for headStep.
    if (outcomeLabels.has(cell('runOutcome'))) {
      void this.readMessage(id, { message: cell('runMessage'), stepId: 0, runDate: parseHistoryRunDate(cell('runDate')) })
      return
    }
    if (current.headStep?.instance === run.instance && !current.message) void this.readMessage(id)
  }

  /** The selected removed last run's cells (date, job, outcome), read from the runs grid's active row. */
  private async readRemovedRun(id: string, grid: LiveGrid, key: string): Promise<void> {
    // Only the newest read lands: an older one resolving later would put back stale cells.
    const read = (this.removedReads.get(id) ?? 0) + 1
    this.removedReads.set(id, read)
    const snapshot = grid.getSnapshot(), table = snapshot.table, row = snapshot.selection?.active.row
    if (!table || row === undefined || row < 0 || row >= table.descriptor.rowsAvailable) return
    const columns = historySpec.tables![0].columns.length
    let window: Awaited<ReturnType<LiveTable['handle']['getWindow']>>
    try {
      window = await table.handle.getWindow(row, 1, { colStart: 0, colEnd: columns, display: false })
    } catch (error) {
      if (this.removedReads.get(id) !== read || this.disposed || isTransientResultError(error)) return
      onUnexpectedError(error)
      return
    }
    if (this.removedReads.get(id) !== read || !window.count || grid.getSnapshot().activeKey !== key || !this.get(id)) return
    const cell = (column: string) => window.text[runColumns[column]] ?? ''
    // The active row no longer holds that key (the table moved under it): show nothing rather than another row's cells.
    if (cell('runKey').toLowerCase() !== key.toLowerCase()) { if (this.get(id)?.removedRun) this.patch(id, { removedRun: undefined }); return }
    const removedRun = { key, job: cell('runJob'), started: cell('runDate'), outcome: cell('runOutcome') }
    if (JSON.stringify(this.get(id)?.removedRun) !== JSON.stringify(removedRun)) this.patch(id, { removedRun })
  }

  attachSteps(id: string, grid: LiveGrid | undefined): void {
    this.stepGrids.get(id)?.stop()
    this.stepGrids.delete(id)
    if (!grid) return
    const entry = { grid, stop: grid.subscribe(() => this.stepChanged(id)), read: 0 }
    this.stepGrids.set(id, entry)
    this.stepChanged(id)
  }

  /** While the selected run's steps are unread (another run's table 1, or none yet), what the bottom pane says in place of table 1. */
  stepsWaiting(id: string): { readonly kind: 'loading' | 'notice' | 'failed'; readonly text: string; readonly code?: string } | undefined {
    const state = this.get(id)
    if (!state?.run) return undefined
    if (state.stepsFor === historyRunKeyText(state.run)) return undefined
    if (!this.live(id)) return { kind: 'notice', text: "The run's steps are read when the server is connected again." }
    const error = this.handles.get(id)?.getSnapshot().probes[agentHistoryProbe]?.error
    if (error && (!error.tables || error.tables.includes(1))) return { kind: 'failed', text: error.message, ...error.code ? { code: error.code } : {} }
    return { kind: 'loading', text: "Reading the run's steps…" }
  }

  /** Checks whether table 1's rows belong to the selected run (`state.run`), updating `stepsFor` and `headStep` only when they do. */
  private async verifySteps(id: string, tableUpdated: boolean, recomputed: boolean): Promise<void> {
    const state = this.get(id)
    if (!state?.run) return
    const wantedRun = state.run
    const wantedKey = historyRunKeyText(wantedRun)
    const table = this.handles.get(id)?.table(agentHistoryProbe, 1)
    if (!table) return
    const check = (this.stepChecks.get(id) ?? 0) + 1
    this.stepChecks.set(id, check)
    const rowsAvailable = table.descriptor.rowsAvailable
    const freshTable = tableUpdated && table !== this.waitingStepTables.get(id)
    if (rowsAvailable === 0) {
      // Only treat a 0-row table 1 as authoritative once recomputed, already verified, or after skipping at most one in-flight
      // non-recompute tick, so an in-flight pre-selection empty tick never flashes empty while never spinning forever.
      if (freshTable) {
        const allow = recomputed || state.stepsFor === wantedKey || (this.emptySkipped.get(id) ?? 0) >= 1
        if (allow) {
          this.waitingStepTables.delete(id)
          this.sameJobSwitch.delete(id)
          this.truncatedSkipped.delete(id)
          this.emptySkipped.delete(id)
          const current = this.get(id)
          if (current?.run && historyRunKeyText(current.run) === wantedKey && (current.stepsFor !== wantedKey || current.headStep !== undefined || current.selectedStep !== undefined)) {
            this.patch(id, { stepsFor: wantedKey, headStep: undefined, selectedStep: undefined })
          }
          if (current?.run && historyRunKeyText(current.run) === wantedKey && !this.get(id)?.selectedStep && !this.get(id)?.message) void this.readMessage(id)
        } else {
          this.emptySkipped.set(id, (this.emptySkipped.get(id) ?? 0) + 1)
        }
      }
      return
    }
    const columns = historySpec.tables![1].columns.length
    const count = Math.min(rowsAvailable, historySpec.tables![1].rowCap ?? rowsAvailable)
    let window: Awaited<ReturnType<LiveTable['handle']['getWindow']>>
    try {
      window = await table.handle.getWindow(0, count, { colStart: 0, colEnd: columns, display: false })
    } catch (error) {
      if (this.stepChecks.get(id) !== check || this.disposed || isTransientResultError(error)) return
      onUnexpectedError(error)
      return
    }
    if (this.stepChecks.get(id) !== check || this.disposed) return
    const current = this.get(id)
    if (!current?.run || historyRunKeyText(current.run) !== wantedKey) return
    let matched: HistoryStep | undefined
    let allSameJob = window.count > 0
    for (let at = 0; at < window.count; at++) {
      const slice = window.text.slice(at * columns, (at + 1) * columns)
      const flags = window.flags?.subarray(at * columns, (at + 1) * columns)
      const rowJob = slice[stepColumns['stepJobId']] ?? ''
      if (!rowJob || rowJob.toLowerCase() !== wantedRun.job) allSameJob = false
      const step = this.stepOf(slice, flags)
      if (step?.instance !== wantedRun.instance) continue
      if (rowJob && rowJob.toLowerCase() !== wantedRun.job) continue
      matched = step
      break
    }
    if (matched) {
      this.waitingStepTables.delete(id)
      this.sameJobSwitch.delete(id)
      this.truncatedSkipped.delete(id)
      this.emptySkipped.delete(id)
      const headChanged = JSON.stringify(current.headStep) !== JSON.stringify(matched)
      if (current.stepsFor !== wantedKey || headChanged) this.patch(id, { stepsFor: wantedKey, headStep: matched })
      const latest = this.get(id)
      if (latest && !latest.selectedStep && latest.message?.key !== wantedKey) void this.readMessage(id)
      return
    }
    // A >rowCap run sorted so its key row falls past rowCap: accept it when freshly delivered for this job rather than spinning forever.
    // On a same-job switch, skip at most one non-recompute truncated tick in case a prior SQL read was in flight before setArgs.
    if (table.descriptor.truncated && allSameJob && freshTable) {
      const allow = recomputed || current.stepsFor === wantedKey || !this.sameJobSwitch.get(id) || (this.truncatedSkipped.get(id) ?? 0) >= 1
      if (allow) {
        this.waitingStepTables.delete(id)
        this.sameJobSwitch.delete(id)
        this.truncatedSkipped.delete(id)
        this.emptySkipped.delete(id)
        if (current.stepsFor !== wantedKey || current.headStep !== undefined) this.patch(id, { stepsFor: wantedKey, headStep: undefined })
        const latest = this.get(id)
        if (latest && !latest.selectedStep && !latest.message) void this.readMessage(id)
        return
      }
      this.truncatedSkipped.set(id, (this.truncatedSkipped.get(id) ?? 0) + 1)
      return
    }
    if (current.stepsFor === wantedKey) this.patch(id, { stepsFor: undefined, headStep: undefined, selectedStep: undefined })
  }

  private stepChanged(id: string): void {
    const entry = this.stepGrids.get(id)
    if (!entry) return
    const state = this.get(id)
    if (!state?.run || state.stepsFor !== historyRunKeyText(state.run)) return
    const snapshot = entry.grid.getSnapshot()
    const read = ++entry.read
    const table = snapshot.table, row = snapshot.selection?.active.row
    const columns = historySpec.tables![1].columns.length
    if (!table || row === undefined || row < 0 || row >= table.descriptor.rowsAvailable || snapshot.activeKey === undefined) {
      if (this.get(id)?.selectedStep) { this.patch(id, { selectedStep: undefined }); void this.readMessage(id) }
      // With no step selected the details pane shows the run's key row (its job outcome row, or its first step): find that row, wherever
      // the grid's sort put it, to head the pane.
      const instance = this.get(id)?.run?.instance
      const job = this.get(id)?.run?.job
      if (table && instance !== undefined && table.descriptor.rowsAvailable > 0) void (async () => {
        const count = Math.min(table.descriptor.rowsAvailable, historySpec.tables![1].rowCap ?? table.descriptor.rowsAvailable)
        const window = await table.handle.getWindow(0, count, { colStart: 0, colEnd: columns, display: false })
        if (this.stepGrids.get(id) !== entry || entry.read !== read) return
        const current = this.get(id)
        if (!current?.run || current.stepsFor !== historyRunKeyText(current.run) || current.run.instance !== instance) return
        for (let at = 0; at < window.count; at++) {
          const slice = window.text.slice(at * columns, (at + 1) * columns)
          const head = this.stepOf(slice, window.flags?.subarray(at * columns, (at + 1) * columns))
          if (head?.instance !== instance) continue
          const rowJob = slice[stepColumns['stepJobId']] ?? ''
          if (rowJob && job && rowJob.toLowerCase() !== job) continue
          if (JSON.stringify(current.headStep) !== JSON.stringify(head)) this.patch(id, { headStep: head })
          if (!this.get(id)?.selectedStep && !this.get(id)?.message) void this.readMessage(id)
          return
        }
      })().catch(error => { if (this.stepGrids.get(id) === entry && entry.read === read && !this.disposed && !isTransientResultError(error)) onUnexpectedError(error) })
      return
    }
    const expectedRunKey = historyRunKeyText(state.run)
    const expectedJob = state.run.job
    void (async () => {
      const window = await table.handle.getWindow(row, 1, { colStart: 0, colEnd: columns, display: false })
      if (this.stepGrids.get(id) !== entry || entry.read !== read || !window.count) return
      const current = this.get(id)
      if (!current?.run || current.stepsFor !== expectedRunKey || historyRunKeyText(current.run) !== expectedRunKey) return
      const rowJob = window.text[stepColumns['stepJobId']] ?? ''
      if (rowJob && rowJob.toLowerCase() !== expectedJob) return
      const step = this.stepOf(window.text, window.flags)
      if (!step) return
      if (JSON.stringify(current.selectedStep) === JSON.stringify(step)) return
      this.patch(id, { selectedStep: step })
      await this.readMessage(id)
    })().catch(error => { if (this.stepGrids.get(id) === entry && entry.read === read && !this.disposed && !isTransientResultError(error)) onUnexpectedError(error) })
  }

  /** A steps-table row's cells as a step, or undefined without a valid instance. */
  private stepOf(text: readonly string[], flags?: Uint8Array): HistoryStep | undefined {
    const cell = (column: string) => {
      const idx = stepColumns[column]
      return flags && (flags[idx] & 1) !== 0 ? '' : text[idx] ?? ''
    }
    const instance = Number(cell('stepInstance'))
    if (!Number.isInteger(instance) || instance < 1) return undefined
    return {
      instance, stepId: cell('stepId'), name: cell('stepName'), outcome: cell('stepOutcome'), started: cell('stepStarted'), duration: cell('stepDuration'),
      messageId: cell('stepMessageId'), severity: cell('stepSeverity'), message: cell('stepMessage')
    }
  }

  /** The details pane's whole message: uses the grid cell's copy when not cut, else fetches via agent.historyMessage narrowed by stepId/runDate. */
  private async readMessage(id: string, known?: { readonly message?: string; readonly stepId?: number; readonly runDate?: number }): Promise<void> {
    const state = this.get(id)
    if (!state?.run || !state.connectionId) { if (state?.message) this.patch(id, { message: undefined }); return }
    const step = state.selectedStep ?? (state.headStep?.instance === state.run.instance ? state.headStep : undefined)
    const instance = step?.instance ?? state.run.instance
    const key = `${state.run.job}:${instance}`
    if (state.message?.key === key && state.message.state !== 'failed') return
    const gridMessage = step?.message ?? (state.selectedStep ? undefined : known?.message)
    if (gridMessage !== undefined && !isHistoryMessageCut(gridMessage)) {
      this.patch(id, { message: { key, state: 'ready', text: gridMessage } })
      return
    }
    const parsedStep = step && step.stepId.trim() !== '' ? Number(step.stepId) : undefined
    const stepId = parsedStep !== undefined && Number.isInteger(parsedStep) && parsedStep >= 0 ? parsedStep : (state.selectedStep ? undefined : known?.stepId)
    const runDate = (step ? parseHistoryRunDate(step.started) : undefined) ?? (state.selectedStep ? undefined : known?.runDate)
    this.patch(id, { message: { key, state: 'reading' } })
    let message: HistoryMessage
    try {
      const result = await this.options.api.agentHistoryMessage({
        connectionId: state.connectionId, requestId: this.newId(), jobId: state.run.job, instanceId: instance,
        ...stepId !== undefined ? { stepId } : {}, ...runDate !== undefined ? { runDate } : {}
      })
      message = !result.ok ? { key, state: 'failed', text: result.error }
        : result.value.error ? { key, state: 'failed', text: result.value.error.message }
        : { key, state: 'ready', text: result.value.message ?? '' }
    } catch (failure) { message = { key, state: 'failed', text: failure instanceof Error ? failure.message : String(failure) } }
    if (this.get(id)?.message?.key === key) this.patch(id, { message })
  }
  /** Retry the details pane's read. */
  retryMessage(id: string): void { const state = this.get(id); if (state?.message?.state === 'failed') { this.patch(id, { message: undefined }); void this.readMessage(id) } }

  // --- Delete History ----------------------------------------------------------------------------------------------------------

  deleteUnavailable(id: string): string | undefined {
    const state = this.get(id)
    if (!state) return 'Open the Log File Viewer first.'
    if (state.confirm?.running) return 'Delete History is running.'
    const checked = this.checkedJobs(id)
    const unread = state.pendingJob !== undefined || checked.length === 0 && state.checked?.length !== 0 && !this.handles.get(id)?.table(agentHistoryProbe, 2)
    return deleteHistoryUnavailable({
      unread,
      role: this.role(id), purge: state.profile.status === 'ready' ? state.profile.profile.purgeHistory : undefined, checked: checked.length, live: this.live(id)
    })
  }
  canDelete(id: string): boolean { return this.deleteUnavailable(id) === undefined }

  /** Opens the confirmation (Cancel is its default). */
  askDelete(id: string): void {
    if (!this.canDelete(id) || this.get(id)?.confirm) return
    this.patch(id, { confirm: { scope: 'older', count: 30, unit: 1, running: false } })
  }
  setConfirm(id: string, patch: Partial<Pick<DeleteConfirm, 'scope' | 'count' | 'unit'>>): void {
    const confirm = this.get(id)?.confirm
    if (confirm && !confirm.running) this.patch(id, { confirm: { ...confirm, ...patch, error: undefined } })
  }
  cancelDelete(id: string): void {
    if (this.get(id)?.confirm && !this.get(id)?.confirm?.running) this.patch(id, { confirm: undefined })
  }

  async confirmDelete(id: string): Promise<void> {
    const state = this.get(id)
    const confirm = state?.confirm
    if (!state?.connectionId || !confirm || confirm.running) return
    const jobs = this.checkedJobs(id).map(job => job.id)
    if (!jobs.length || jobs.length > agentLimits.historyJobs) { this.patch(id, { confirm: { ...confirm, error: { message: this.deleteUnavailable(id) ?? logViewerText.tooMany } } }); return }
    const count = Math.trunc(confirm.count)
    if (confirm.scope === 'older' && !(count >= 1 && count <= agentLimits.purgeCount)) {
      this.patch(id, { confirm: { ...confirm, error: { message: `Enter a number from 1 to ${agentLimits.purgeCount}.` } } })
      return
    }
    const agentHistory: AgentHistoryDelete = confirm.scope === 'all' ? { jobs, all: true } : { jobs, olderThan: { count, unit: confirm.unit } }
    this.patch(id, { confirm: { ...confirm, running: true, error: undefined } })
    let result: ApiResult<ActionExecuteResult> | undefined, thrown: unknown
    try {
      result = await this.options.api.executeObjectAction({ action: 'deleteJobHistory', connectionId: state.connectionId, requestId: this.newId(), target: { kind: 'agent' }, agentHistory })
    } catch (failure) { thrown = failure }
    if (!this.get(id)) return
    const outcome = deleteOutcome(result, jobs.length, thrown, agentHistory.olderThan)
    if (!outcome.ok) { this.patch(id, { confirm: { ...confirm, running: false, error: { ...outcome.code ? { code: outcome.code } : {}, message: outcome.message } } }); return }
    this.patch(id, { confirm: undefined, message: undefined, selectedStep: undefined, headStep: undefined })
    this.say(id, outcome.line)
    // The selected run may outlive an older-than delete: read its message again (gone, if the delete took it).
    void this.readMessage(id)
    this.refresh(id)
  }
  /** Whether the removed runs' bar can open SQL Server Agent Properties (the document has a connection and the workbench wired it). */
  canOpenAgentProperties(id: string): boolean { return !!this.options.agentProperties && !!this.options.documents.get(id)?.connectionId }
  /** The removed runs' bar: SQL Server Agent Properties on History, for its limits; a refusal (no Agent node listed) shows beside it. */
  openAgentProperties(id: string): void {
    const connectionId = this.options.documents.get(id)?.connectionId
    if (!connectionId || !this.options.agentProperties) return
    try {
      this.options.agentProperties(connectionId)
      if (this.get(id)?.propertiesError) this.patch(id, { propertiesError: undefined })
    } catch (failure) { this.patch(id, { propertiesError: failure instanceof Error ? failure.message : String(failure) }) }
  }
  /** An outcome is a toast, so the filters, the runs and the logs keep their place. */
  private say(id: string, message: string): void { this.feedback.say(id, namedNotice(this.options.documents.get(id)?.name, message)) }

  refresh(id: string): void {
    if (!this.live(id)) return
    const state = this.get(id)
    if (!state) return
    this.handles.get(id)?.refresh()
    this.errorHandles.get(id)?.handle.refresh()
    this.serverErrorHandles.get(id)?.handle.refresh()
    if (state.hasAgent) {
      if (state.profile.status !== 'ready') void this.readProfile(id)
      else if (this.role(id) === 'sysadmin') void this.readErrorLogs(id)
      if (state.engine !== 'cloud' && (state.serverErrorLogs !== undefined || state.serverLogs.length > 0)) void this.readServerErrorLogs(id)
    } else if (state.engine !== 'cloud') {
      void this.readServerErrorLogs(id)
    }
  }

  private live(id: string): boolean {
    const connectionId = this.get(id)?.connectionId
    return this.targetBindings.matchesConnection(id, connectionId) && this.options.connections.getSnapshot().some(connection => connection.id === connectionId && !connection.lost && (!connection.lifecycle || connection.lifecycle.state === 'connected'))
  }
  isLive(id: string): boolean { return this.live(id) }

  // --- SQL Server Agent error logs (AG-5b) ----------------------------------------------------------------------------------

  /** The checked error logs' live view, while one is checked. */
  errorLogHandle(id: string): LiveHandle | undefined { return this.errorHandles.get(id)?.handle }
  /** Why the error log view has no rows to show: its probe failing, stopped by a terminal error (which ends its one-probe subscription), or
   *  the view ended failed. Retry (refresh) restarts it. */
  errorLogFailure(id: string): { readonly code?: string; readonly message: string } | undefined {
    const snapshot = this.errorHandles.get(id)?.handle.getSnapshot()
    if (!snapshot) return undefined
    const probe = snapshot.probes[agentErrorLogProbe]
    if (probe?.error && probe.state !== 'fresh' && probe.state !== 'limited') return { code: probe.error.code, message: probe.error.message }
    if (snapshot.status === 'ended' && (snapshot.ended ? snapshot.ended.ended === 'failed' : !!snapshot.error)) {
      const code = snapshot.ended?.code ?? snapshot.error?.code
      return { ...code ? { code } : {}, message: snapshot.ended?.message ?? snapshot.error?.message ?? 'The Log File Viewer stopped reading the SQL Server error log.' }
    }
    return undefined
  }
  /** Unchecks every error log (Select logs' way out when the logs cannot be listed). */
  clearLogs(id: string): void {
    if (!this.get(id)?.logs.length) return
    this.patch(id, { logs: [], entry: undefined })
    this.syncErrorLog(id)
  }
  /** Why Select logs lists no error logs, or undefined when it does. */
  errorLogsUnavailable(id: string): string | undefined { return errorLogsUnavailable(this.role(id)) }

  /** An error log's checkbox. */
  toggleLog(id: string, archive: number): void {
    const state = this.get(id)
    if (!state) return
    const logs = state.logs.includes(archive) ? state.logs.filter(log => log !== archive) : [...state.logs, archive]
    this.patch(id, { logs, ...logs.length ? {} : { entry: undefined } })
    this.syncErrorLog(id)
  }
  isLogChecked(id: string, archive: number): boolean { return !!this.get(id)?.logs.includes(archive) }

  /** Opens, re-aims or closes the error log view to match the checked logs and the shared window and text filters. */
  private syncErrorLog(id: string): void {
    const state = this.get(id)
    if (!state) return
    const args = errorLogArgs(state.logs, state)
    const entry = this.errorHandles.get(id)
    if (!args) { if (entry) this.closeErrorLog(id); return }
    if (!state.connectionId) return
    const text = JSON.stringify(args)
    const sqlKey = JSON.stringify({ logs: args.logs, text: args.text })
    const hadDays = args.days !== undefined
    if (entry) {
      if (entry.args === text) return
      const sqlChanged = entry.sqlKey !== sqlKey || (!entry.hadDays && hadDays) || !!entry.handle.table(agentErrorLogProbe, 0)?.descriptor.truncated
      entry.args = text
      entry.sqlKey = sqlKey
      entry.hadDays = hadDays
      // Set while disconnected too: the subscription after a reconnect takes the args set meanwhile.
      // Log-list, search-text, All->windowed (needs server clock), or truncated reads need SQL (carry refresh while live); other window changes recompute in memory.
      entry.handle.setArgs(args, sqlChanged && this.live(id) ? { refresh: true } : undefined)
      if (this.live(id)) {
        const status = entry.handle.getSnapshot().status
        if (status === 'ended' || status === 'dormant') entry.handle.refresh()
      }
      return
    }
    const owner = documentOwner(id, this.options.documents, this.options.panes, this.options.groups)
    const connectionId = () => this.live(id) ? this.options.documents.get(id)?.connectionId : undefined
    const handle = this.options.live.open({
      connectionId: state.connectionId, source: agentErrorLogSource, args, probes: [{ probe: agentErrorLogProbe, intervalMs: errorLogSpec.intervalMs.default }]
    }, { ...owner, connectionId })
    this.errorHandles.set(id, { handle, args: text, sqlKey, hadDays })
  }
  private closeErrorLog(id: string): void {
    this.attachEntries(id, undefined)
    this.errorHandles.get(id)?.handle.dispose()
    this.errorHandles.delete(id)
    this.gridStates.delete(`${id}:log`)
    this.gridStates.delete(`${id}:mergedLog`)
  }

  /** agent.errorLogs: the logs Select logs lists (sysadmin; Current alone where the server lists none). */
  private async readErrorLogs(id: string): Promise<void> {
    const connectionId = this.get(id)?.connectionId
    if (!connectionId) return
    const read = (this.logReads.get(id) ?? 0) + 1
    this.logReads.set(id, read)
    const before = this.get(id)?.errorLogs
    this.patch(id, { errorLogs: { state: 'reading', logs: before?.logs ?? [], ...before?.archives !== undefined ? { archives: before.archives } : {} } })
    let list: ErrorLogList
    try {
      const result = await this.options.api.agentErrorLogs({ connectionId, requestId: this.newId() })
      list = !result.ok ? { state: 'failed', logs: [], error: result.error }
        : result.value.error ? { state: 'failed', logs: [], error: result.value.error.message }
        : { state: 'ready', logs: result.value.logs, archives: result.value.archives }
    } catch (failure) { list = { state: 'failed', logs: [], error: failure instanceof Error ? failure.message : String(failure) } }
    if (this.logReads.get(id) === read && this.get(id)?.connectionId === connectionId) this.patch(id, { errorLogs: list })
  }
  retryErrorLogs(id: string): void { void this.readErrorLogs(id) }

  attachEntries(id: string, grid: LiveGrid | undefined): void {
    this.entryGrids.get(id)?.stop()
    this.entryGrids.delete(id)
    if (!grid) return
    const entry = { grid, stop: grid.subscribe(() => this.entryChanged(id)), read: 0 }
    this.entryGrids.set(id, entry)
    this.entryChanged(id)
  }

  /** The selected error log row's cells, for the details pane. */
  private entryChanged(id: string): void {
    const entry = this.entryGrids.get(id)
    if (!entry) return
    const snapshot = entry.grid.getSnapshot()
    const read = ++entry.read
    const table = snapshot.table, row = snapshot.selection?.active.row
    if (!table || row === undefined || row < 0 || row >= table.descriptor.rowsAvailable || snapshot.activeKey === undefined) {
      if (this.get(id)?.entry) this.patch(id, { entry: undefined })
      return
    }
    const columns = errorLogSpec.tables![0].columns.length
    void (async () => {
      const window = await table.handle.getWindow(row, 1, { colStart: 0, colEnd: columns, display: true })
      if (this.entryGrids.get(id) !== entry || entry.read !== read || !window.count) return
      const cell = (column: string) => window.text[entryColumns[column]] ?? ''
      const next: ErrorLogEntry = { key: cell('logKey'), date: cell('logDate'), source: cell('logSource'), type: cell('logType'), message: cell('logMessage') }
      if (JSON.stringify(this.get(id)?.entry) !== JSON.stringify(next)) this.patch(id, { entry: next })
    })().catch(error => { if (this.entryGrids.get(id) === entry && entry.read === read && !this.disposed && !isTransientResultError(error)) onUnexpectedError(error) })
  }

  recycleUnavailable(id: string): string | undefined {
    const state = this.get(id)
    if (!state) return 'Open the Log File Viewer first.'
    if (state.recycle?.running) return 'Recycle is running.'
    return recycleUnavailable({ role: this.role(id), live: this.live(id), managedInstance: state.profile.status === 'ready' && state.profile.profile.platform === 'managedInstance' })
  }
  canRecycle(id: string): boolean { return this.recycleUnavailable(id) === undefined }

  /** Opens Recycle's confirmation (Cancel is its default). While the role is still being read it opens with OK disabled until the role is known. */
  askRecycle(id: string): void {
    const state = this.get(id)
    if (!state || state.recycle) return
    const why = this.recycleUnavailable(id)
    if (why && this.role(id) !== 'unknown') { this.patch(id, { note: why }); return }
    this.patch(id, { recycle: { running: false } })
  }
  cancelRecycle(id: string): void {
    if (this.get(id)?.recycle && !this.get(id)?.recycle?.running) this.patch(id, { recycle: undefined })
  }

  async confirmRecycle(id: string): Promise<void> {
    const state = this.get(id)
    const recycle = state?.recycle
    if (!state?.connectionId || !recycle || recycle.running) return
    const why = this.recycleUnavailable(id)
    if (why) { this.patch(id, { recycle: { running: false, error: { message: why } } }); return }
    const connectionId = state.connectionId
    this.patch(id, { recycle: { running: true } })
    let result: ApiResult<ActionExecuteResult> | undefined, thrown: unknown
    try {
      result = await this.options.api.executeObjectAction({ action: 'recycleAgentErrorLog', connectionId, requestId: this.newId(), target: { kind: 'agent' } })
    } catch (failure) { thrown = failure }
    if (!this.get(id)) return
    const failed = thrown !== undefined ? { message: thrown instanceof Error ? thrown.message : String(thrown) }
      : !result ? { message: logViewerText.recycleLost }
      : !result.ok ? { code: result.code, message: result.code === 'BACKEND_LOST' || result.code === 'CONNECTION_LOST' ? logViewerText.recycleLost : result.error }
      : result.value.error ? { code: result.value.error.code, message: result.value.error.message } : undefined
    if (failed) { this.patch(id, { recycle: { running: false, error: failed } }); return }
    this.patch(id, { recycle: undefined, entry: undefined })
    this.say(id, recycleText.done)
    this.options.recycled?.(connectionId)
    if (this.live(id)) {
      this.handles.get(id)?.refresh()
      this.errorHandles.get(id)?.handle.refresh()
      if (this.role(id) === 'sysadmin') void this.readErrorLogs(id)
    }
  }

  // --- SQL Server error logs (QOL-15) ---------------------------------------------------------------------------------------

  /** The checked SQL Server error logs' live view, while one is checked. */
  serverErrorLogHandle(id: string): LiveHandle | undefined { return this.serverErrorHandles.get(id)?.handle }

  /** Why the SQL Server error log view has no rows to show. */
  serverErrorLogFailure(id: string): { readonly code?: string; readonly message: string } | undefined {
    const snapshot = this.serverErrorHandles.get(id)?.handle.getSnapshot()
    if (!snapshot) return undefined
    const probe = snapshot.probes[serverErrorLogProbe]
    if (probe?.state === 'unavailable') return { code: probe.reason ?? 'NOT_SUPPORTED', message: probe.note ?? 'SQL Server error logs are not available on this server.' }
    if (probe?.error && probe.state !== 'fresh' && probe.state !== 'limited') return { code: probe.error.code, message: probe.error.message }
    if (snapshot.status === 'ended' && (snapshot.ended ? snapshot.ended.ended === 'failed' : !!snapshot.error)) {
      const code = snapshot.ended?.code ?? snapshot.error?.code
      return { ...code ? { code } : {}, message: snapshot.ended?.message ?? snapshot.error?.message ?? 'The Log File Viewer stopped reading the SQL Server error log.' }
    }
    return undefined
  }

  /** Unchecks every SQL Server error log. */
  clearServerLogs(id: string): void {
    if (!this.get(id)?.serverLogs.length) return
    this.patch(id, { serverLogs: [], serverEntry: undefined })
    this.syncServerErrorLog(id)
  }

  /** A SQL Server error log's checkbox. */
  toggleServerLog(id: string, archive: number): void {
    const state = this.get(id)
    if (!state || state.engine === 'cloud') return
    const serverLogs = state.serverLogs.includes(archive) ? state.serverLogs.filter(log => log !== archive) : [...state.serverLogs, archive]
    this.patch(id, { serverLogs, ...serverLogs.length ? {} : { serverEntry: undefined } })
    this.syncServerErrorLog(id)
  }
  isServerLogChecked(id: string, archive: number): boolean { return !!this.get(id)?.serverLogs.includes(archive) }

  /** High-level source category toggle in the Log Source rail: SQL Server, SQL Server Agent, or Job History. */
  toggleSourceCategory(id: string, source: 'server' | 'agent' | 'jobs'): void {
    const state = this.get(id)
    if (!state) return
    if (source === 'jobs') {
      if (!state.hasAgent) return
      const anyJobs = this.allChecked(id) !== false
      this.setFilters(id, { checked: anyJobs ? [] : undefined, run: undefined }, { note: undefined, pendingJob: undefined })
      return
    }
    if (source === 'agent') {
      if (!state.hasAgent || this.errorLogsUnavailable(id)) return
      if (state.logs.length > 0) this.clearLogs(id)
      else {
        const first = state.errorLogs?.state === 'ready' && state.errorLogs.logs.length > 0 ? state.errorLogs.logs[0].archive : 0
        this.patch(id, { logs: [first] })
        this.syncErrorLog(id)
      }
      return
    }
    if (state.engine === 'cloud') return
    if (state.serverLogs.length > 0) this.clearServerLogs(id)
    else {
      const first = state.serverErrorLogs?.state === 'ready' && state.serverErrorLogs.logs.length > 0 ? state.serverErrorLogs.logs[0].archive : 0
      this.patch(id, { serverLogs: [first] })
      this.syncServerErrorLog(id)
      if (!state.serverErrorLogs) void this.readServerErrorLogs(id)
    }
  }

  /** Opens, re-aims or closes the SQL Server error log live view to match the checked server logs and shared filters. */
  private syncServerErrorLog(id: string): void {
    const state = this.get(id)
    if (!state) return
    const args = state.engine === 'cloud' ? undefined : errorLogArgs(state.serverLogs, state)
    const entry = this.serverErrorHandles.get(id)
    if (!args) { if (entry) this.closeServerErrorLog(id); return }
    if (!state.connectionId) return
    const text = JSON.stringify(args)
    const sqlKey = JSON.stringify({ logs: args.logs, text: args.text })
    const days = args.days
    if (entry) {
      if (entry.args === text) return
      const hasRotatedArchive = args.logs.some(log => log > 0)
      const windowWidened = days === undefined ? entry.days !== undefined : entry.days !== undefined && days > entry.days
      const sqlChanged = entry.sqlKey !== sqlKey || (entry.days === undefined && days !== undefined) || (hasRotatedArchive && windowWidened) || !!entry.handle.table(serverErrorLogProbe, 0)?.descriptor.truncated
      entry.args = text
      entry.sqlKey = sqlKey
      entry.days = days
      entry.handle.setArgs(args, sqlChanged && this.live(id) ? { refresh: true } : undefined)
      if (this.live(id)) {
        const status = entry.handle.getSnapshot().status
        if (status === 'ended' || status === 'dormant') entry.handle.refresh()
      }
      return
    }
    const owner = documentOwner(id, this.options.documents, this.options.panes, this.options.groups)
    const connectionId = () => this.live(id) ? this.options.documents.get(id)?.connectionId : undefined
    const handle = this.options.live.open({
      connectionId: state.connectionId, source: serverErrorLogSource, args, probes: [{ probe: serverErrorLogProbe, intervalMs: serverLogSpec.intervalMs.default }]
    }, { ...owner, connectionId })
    this.serverErrorHandles.set(id, { handle, args: text, sqlKey, days })
  }
  private closeServerErrorLog(id: string): void {
    this.attachServerEntries(id, undefined)
    this.serverErrorHandles.get(id)?.handle.dispose()
    this.serverErrorHandles.delete(id)
    this.gridStates.delete(`${id}:serverLog`)
    this.gridStates.delete(`${id}:mergedLog`)
  }

  /** agent.errorLogs (source: 'server'): the SQL Server error logs Select logs lists (Current alone where the server lists none). */
  private async readServerErrorLogs(id: string): Promise<void> {
    const state = this.get(id)
    const connectionId = state?.connectionId
    if (!connectionId || state.engine === 'cloud') return
    const read = (this.serverLogReads.get(id) ?? 0) + 1
    this.serverLogReads.set(id, read)
    const before = this.get(id)?.serverErrorLogs
    this.patch(id, { serverErrorLogs: { state: 'reading', logs: before?.logs ?? [], ...before?.archives !== undefined ? { archives: before.archives } : {} } })
    let list: ErrorLogList
    try {
      const result = await this.options.api.agentErrorLogs({ connectionId, requestId: this.newId(), source: 'server' })
      list = !result.ok ? { state: 'failed', logs: [], error: result.error }
        : result.value.error ? { state: 'failed', logs: [], error: result.value.error.message }
        : { state: 'ready', logs: result.value.logs, archives: result.value.archives }
    } catch (failure) { list = { state: 'failed', logs: [], error: failure instanceof Error ? failure.message : String(failure) } }
    if (this.serverLogReads.get(id) === read && this.get(id)?.connectionId === connectionId) this.patch(id, { serverErrorLogs: list })
  }
  retryServerErrorLogs(id: string): void { void this.readServerErrorLogs(id) }

  attachServerEntries(id: string, grid: LiveGrid | undefined): void {
    this.serverEntryGrids.get(id)?.stop()
    this.serverEntryGrids.delete(id)
    if (!grid) return
    const entry = { grid, stop: grid.subscribe(() => this.serverEntryChanged(id)), read: 0 }
    this.serverEntryGrids.set(id, entry)
    this.serverEntryChanged(id)
  }

  /** The selected SQL Server error log row's cells, for the details pane. */
  private serverEntryChanged(id: string): void {
    const entry = this.serverEntryGrids.get(id)
    if (!entry) return
    const snapshot = entry.grid.getSnapshot()
    const read = ++entry.read
    const table = snapshot.table, row = snapshot.selection?.active.row
    if (!table || row === undefined || row < 0 || row >= table.descriptor.rowsAvailable || snapshot.activeKey === undefined) {
      if (this.get(id)?.serverEntry) this.patch(id, { serverEntry: undefined })
      return
    }
    const columns = serverLogSpec.tables![0].columns.length
    void (async () => {
      const window = await table.handle.getWindow(row, 1, { colStart: 0, colEnd: columns, display: true })
      if (this.serverEntryGrids.get(id) !== entry || entry.read !== read || !window.count) return
      const cell = (column: string) => window.text[serverEntryColumns[column]] ?? ''
      const next: ServerLogEntry = { key: cell('logKey'), date: cell('logDate'), source: cell('logSource'), processInfo: cell('logProcessInfo'), message: cell('logMessage') }
      if (JSON.stringify(this.get(id)?.serverEntry) !== JSON.stringify(next)) this.patch(id, { serverEntry: next })
    })().catch(error => { if (this.serverEntryGrids.get(id) === entry && entry.read === read && !this.disposed && !isTransientResultError(error)) onUnexpectedError(error) })
  }

  serverRecycleUnavailable(id: string): string | undefined {
    const state = this.get(id)
    if (!state) return 'Open the Log File Viewer first.'
    if (state.serverRecycle?.running) return 'Recycle is running.'
    const managedInstance = state.engine === 'managedInstance' || (state.profile.status === 'ready' && state.profile.profile.platform === 'managedInstance')
    const engine = managedInstance ? 'managedInstance' : state.engine
    return serverRecycleUnavailable({ role: state.hasAgent ? this.role(id) : undefined, live: this.live(id), engine, hasAgent: state.hasAgent })
  }
  canServerRecycle(id: string): boolean { return this.serverRecycleUnavailable(id) === undefined }

  askServerRecycle(id: string): void {
    const state = this.get(id)
    if (!state || state.serverRecycle) return
    const why = this.serverRecycleUnavailable(id)
    if (why && (!state.hasAgent || this.role(id) !== 'unknown')) { this.patch(id, { note: why }); return }
    this.patch(id, { serverRecycle: { running: false } })
  }
  cancelServerRecycle(id: string): void {
    if (this.get(id)?.serverRecycle && !this.get(id)?.serverRecycle?.running) this.patch(id, { serverRecycle: undefined })
  }

  async confirmServerRecycle(id: string): Promise<void> {
    const state = this.get(id)
    const recycle = state?.serverRecycle
    if (!state?.connectionId || !recycle || recycle.running) return
    const why = this.serverRecycleUnavailable(id)
    if (why) { this.patch(id, { serverRecycle: { running: false, error: { message: why } } }); return }
    const connectionId = state.connectionId
    this.patch(id, { serverRecycle: { running: true } })
    let result: ApiResult<ActionExecuteResult> | undefined, thrown: unknown
    try {
      result = await this.options.api.executeObjectAction({ action: 'recycleServerErrorLog', connectionId, requestId: this.newId(), target: { kind: 'server' } })
    } catch (failure) { thrown = failure }
    if (!this.get(id)) return
    const failed = thrown !== undefined ? { message: thrown instanceof Error ? thrown.message : String(thrown) }
      : !result ? { message: logViewerText.recycleLost }
      : !result.ok ? { code: result.code, message: result.code === 'BACKEND_LOST' || result.code === 'CONNECTION_LOST' ? logViewerText.recycleLost : result.error }
      : result.value.error ? { code: result.value.error.code, message: result.value.error.message } : undefined
    if (failed) { this.patch(id, { serverRecycle: { running: false, error: failed } }); return }
    this.patch(id, { serverRecycle: undefined, serverEntry: undefined })
    this.say(id, serverRecycleText.done)
    this.options.serverRecycled?.(connectionId)
    if (this.live(id)) {
      this.serverErrorHandles.get(id)?.handle.refresh()
      void this.readServerErrorLogs(id)
    }
  }

  // --- CustomDocumentProvider ------------------------------------------------------------------------------------------

  save(): Promise<boolean> { return Promise.resolve(true) }
  canClose(): string | undefined { return undefined }
  revision(): number { return 0 }
  focus(id: string): void { this.options.focus?.(id) }
  follows(_id: string, _server: string): boolean { return false }
  canFollowTarget(id: string, targetId: string): boolean { return this.targetBindings.canFollowTarget(id, targetId) }
  coalesceTarget(id: string, fromTargetId: string, toTargetId: string): boolean { return this.targetBindings.coalesceTarget(id, fromTargetId, toTargetId) }
  closed(id: string): void {
    this.targetBindings.forget(id)
    this.attachRuns(id, undefined)
    this.attachSteps(id, undefined)
    this.attachEntries(id, undefined)
    this.closeErrorLog(id)
    this.logReads.delete(id)
    this.attachServerEntries(id, undefined)
    this.closeServerErrorLog(id)
    this.serverLogReads.delete(id)
    this.watches.get(id)?.()
    this.watches.delete(id)
    this.handles.get(id)?.dispose()
    this.handles.delete(id)
    this.services.get(id)?.dispose()
    this.services.delete(id)
    this.reads.delete(id)
    this.stepChecks.delete(id)
    this.waitingStepTables.delete(id)
    this.sameJobSwitch.delete(id)
    this.truncatedSkipped.delete(id)
    this.emptySkipped.delete(id)
    this.removedReads.delete(id)
    this.sourceSeqs.delete(id)
    this.runReads.delete(id)
    this.gridStates.delete(`${id}:0`)
    this.gridStates.delete(`${id}:1`)
    this.gridStates.delete(`${id}:log`)
    this.gridStates.delete(`${id}:serverLog`)
    this.gridStates.delete(`${id}:mergedLog`)
    this.publish({ documents: Object.fromEntries(Object.entries(this.getSnapshot().documents).filter(([key]) => key !== id)) })
  }

  dispose(): void {
    if (this.disposed) return
    for (const id of Object.keys(this.getSnapshot().documents)) this.closed(id)
    this.disposed = true
    this.targetBindings.clear()
    this.registration.dispose()
    this.stopFollowing()
    this.clearListeners()
  }

  private patch(id: string, patch: Partial<LogViewerState>): void {
    const state = this.get(id)
    if (!state || this.disposed) return
    const next = { ...state, ...patch } as LogViewerState & Record<string, unknown>
    for (const key of Object.keys(patch)) if (next[key] === undefined) delete next[key]
    this.put(next)
  }
  private put(state: LogViewerState): void { this.publish({ documents: { ...this.getSnapshot().documents, [state.id]: state } }) }
}

