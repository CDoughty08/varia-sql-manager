// SQL Server Agent's Schedules document (docs/sql-server-agent.md › Schedules document):
// one tab per connection that replaces SSMS's Manage Schedules dialog. The `agentSchedules` describe reads the shared schedules, the jobs,
// which job uses which (sysadmin) and their usual durations; below sysadmin a schedule's jobs are read when it is selected. The grid's
// Enabled box saves at once; the selected schedule is edited beside the grid (its draft kept per schedule until saved or refreshed away)
// and saved by itself as one `agentSchedule` action under its version guard, with jobs attached or detached in the same transaction.
// New schedule and New › Schedule… edit a draft that Save creates. Delete asks first and never forces: msdb refuses a schedule a job uses.
// Failures are values in the snapshot; nothing throws into React.
import { actionLimits } from '../../../shared/actions/catalog.ts'
import {
  agentSchedulesTabName, agentSchedulesTitle, momentOfText, ownsSchedule, rebaseScheduleFields, scheduleDraftSave, scheduleFieldsOf, scheduleSaveProblems, type AgentScheduleJob, type AgentScheduleJobChange, type AgentScheduleRecord,
  type AgentScheduleSave, type AgentSchedulesModel
} from '../../../shared/actions/agent-schedule.ts'
import type { ActionError, ActionExecuteResult } from '../../../shared/actions/schema.ts'
import { agentLimits } from '../../../shared/agent/catalog.ts'
import type { TimelineSpan } from '../../../shared/agent/timeline.ts'
import { defaultSchedule, msdbTrim, scheduleMatches, scheduleProblems, scheduleSavable, type AgentMoment, type AgentScheduleFields, type ScheduleProblem, type ScheduleServer } from '../../../shared/agent/schedule.ts'
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import { onUnexpectedError } from '../core/errors'
import { findInWindows } from '../core/focus'
import { windows } from '../core/windows'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import type { LiveConnection } from '../services/connections'
import { CustomDocumentTargets, type CustomDocumentTargetOptions } from '../services/custom-document-targets'
import type { CustomDocumentProvider, DocumentService, KeptCustomDocument } from '../services/documents'
import { decodeKeptState, encodeKeptState, keptAgentText } from '../../../shared/agent/kept.ts'
import type { QueryDocument } from '../documents'
import { leaveFields, shownProblems, stillMissing, type RequiredSeen } from '../../../shared/agent/required.ts'
import { DocumentFeedback, errorInDocument, namedNotice, type DocumentNotices } from './document-feedback'
import { liveConnectionOn, liveTargetConnection } from './kept-documents'

export type SchedulesView = 'all' | 'unused' | 'disabled'
/** The grid with the selected schedule's editor, or the Timeline of when jobs run (AG-14). */
export type SchedulesMode = 'grid' | 'timeline'
/** The key of the new schedule's draft (one at a time); a schedule's own draft is keyed by its id. */
export const newScheduleKey = 'new'
/** A schedule's edits (or the new one's), with the jobs to attach or detach when it is saved. `base` is the schedule as the draft
 *  began from it: its save compares with it and names its guard, so a read since (after another save, or Refresh) never makes the
 *  guard pass over someone else's change. */
export interface ScheduleDraft {
  readonly base?: AgentScheduleRecord
  readonly fields: AgentScheduleFields
  readonly jobs: readonly AgentScheduleJobChange[]
  /** A new schedule's fields as it opened: untouched, it has nothing unsaved. A duplicate has none, as its settings are already someone's choice. */
  readonly blank?: AgentScheduleFields
  /** Whether a new schedule's name was left empty, or Save was tried: that it needs one is said from then on. */
  readonly seen?: RequiredSeen
}
export interface ScheduleJobsRead { readonly state: 'loading' | 'ready' | 'failed'; readonly jobs?: readonly AgentScheduleJob[] }
export interface SchedulesState {
  readonly id: string
  readonly server: string
  readonly phase: 'loading' | 'loadFailed' | 'ready'
  readonly model?: AgentSchedulesModel
  readonly view: SchedulesView
  readonly filter: string
  /** A schedule's id as text, or newScheduleKey. */
  readonly selected?: string
  readonly drafts: Readonly<Record<string, ScheduleDraft>>
  readonly scheduleJobs?: Readonly<Record<number, ScheduleJobsRead>>
  /** A save, an Enabled toggle or a delete on its way (one at a time). */
  readonly busy?: 'saving' | 'toggling' | 'deleting'
  /** Delete's confirmation is showing for the selected schedule. */
  readonly confirmDelete?: boolean
  readonly error?: ActionError
  readonly revision: number
  /** Reopened by hot exit or AutoRecover (AG-6g) and not read since: the drafts keep the schedules they began from (their save guards). */
  readonly restored?: true
  /** A save, switch or delete went through but the schedules have not been read since: the list is older than the server until a Refresh. */
  readonly unread?: true
  /** Grid (the default) or Timeline, and the Timeline's window (AG-14). */
  readonly mode?: SchedulesMode
  readonly span?: TimelineSpan
  /** The login is in msdb's SQLAgentOperatorRole (agent.profile, read once below sysadmin; AG-10): it may enable or disable a schedule it does
   *  not own, sending only the schedule and @enabled, as msdb's sp_update_schedule allows that role. */
  readonly operatorRole?: true
}
export interface SchedulesSnapshot { readonly documents: Readonly<Record<string, SchedulesState>> }

/** Puts the focus in the document: on Delete's Cancel button while a delete confirmation is open, in a new schedule's Name, on the selected schedule, or in the filter box. */
export function focusSchedules(id: string, target?: 'name' | 'selected' | 'deleteCancel'): void {
  const scope = `[data-agent-schedules="${CSS.escape(id)}"]`
  if (target === 'deleteCancel' || target === undefined) {
    const cancel = findInWindows(`${scope} [data-schedule-delete-cancel]`)
    if (cancel) { cancel.closest('[role="alertdialog"]')?.scrollIntoView?.({ block: 'nearest' }); cancel.focus(); return }
    if (target === 'deleteCancel') return
  }
  const selector = target === 'name' ? '[data-schedule-name]' : target === 'selected' ? 'button[aria-current]' : '[data-agent-schedules-focus]'
  findInWindows(`${scope} ${selector}`)?.focus()
}

export interface SchedulesServiceOptions extends CustomDocumentTargetOptions {
  readonly api: Pick<VariaApi, 'describeObject' | 'executeObjectAction' | 'cancelObjectActions'> & Partial<Pick<VariaApi, 'agentProfile'>>
  readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'get' | 'setDirty' | 'activate' | 'getSnapshot' | 'focusActive'> & Partial<Pick<DocumentService, 'openKeptCustom' | 'subscribe' | 'update'>>
  readonly connections: ExternalStore<readonly LiveConnection[]>
  /** Where what the last action did, or why it failed, is said. */
  readonly notices?: DocumentNotices
  /** Opens a job's document (the Timeline's click and Enter, AG-14); throws when it cannot. */
  readonly openJob?: (connectionId: string, name: string) => void
  /** Focus a new schedule's Name, the selected schedule's row, Delete's Cancel button, or the filter. */
  readonly focus?: (id: string, target?: 'name' | 'selected' | 'deleteCancel') => void
  readonly newId?: () => string
}

export const schedulesText = {
  readFailed: "The schedules could not be read.",
  reading: 'Reading the schedules…',
  busy: { saving: 'Saving the schedule…', toggling: 'Saving the schedule…', deleting: 'Deleting the schedule…' },
  lost: 'The connection closed; whether the change was saved is unknown. Refresh to check.',
  disconnected: 'The connection is closed. Reconnect, then Refresh.',
  saved: (name: string) => `Saved ${name}.`,
  created: (name: string) => `Created ${name}.`,
  deleted: (name: string) => `Deleted ${name}.`,
  enabled: (name: string, on: boolean) => `${on ? 'Enabled' : 'Disabled'} ${name}.`,
  savedUnread: 'Saved, but the schedules could not be read again:',
  unreadLabel: 'Refresh to see changes',
  inUse: (count: number) => `${count === 1 ? 'A job uses' : `${count} jobs use`} it: detach ${count === 1 ? 'it' : 'them'} first, or keep the schedule. Varia never forces a delete.`,
  deleteConfirm: (name: string) => `Delete the schedule ${name}? It cannot be undone.`,
  readOnly: (owner: string | undefined) => `Owned by ${owner ?? 'another login'}: only its owner and sysadmin can change its settings. You can still attach and detach your own jobs.`,
  operatorReadOnly: (owner: string | undefined) => `Owned by ${owner ?? 'another login'}: only its owner and sysadmin can change its settings. As a member of SQLAgentOperatorRole you can enable or disable it, and attach and detach your own jobs.`,
  unchangeable: 'Varia could not read this schedule\'s version, so it cannot change it.',
  truncated: `Only the first ${agentLimits.listRows} schedules are listed.`,
  unusedNote: 'Unused counts every job, including jobs you cannot see.',
  staleJobs: 'Someone changed a job you chose after it was read, so nothing was created. The jobs are read again: check them, then create again.',
  newPending: 'Finish or discard the new schedule first.',
  jobsDropped: (count: number) => count === 1 ? 'One job change no longer applies (the job is gone, no longer yours to change, or already changed), so it is left out.'
    : `${count} job changes no longer apply (the jobs are gone, no longer yours to change, or already changed), so they are left out.`,
  staleKept: 'Someone changed this schedule or one of its jobs after it was read, so nothing was saved. It now shows their change with yours on top: check it, then save again.',
  copyName: (name: string) => `${name} (copy)`.slice(0, agentLimits.nameChars),
  openFailed: 'The job could not be opened.',
  shared: (count: number) => `Shared by ${count} jobs.`,
  sharedQuiet: 'A change here applies to all of them:',
  sharedRuns: 'Saving changes when all of them run:',
  sharedRenamed: 'Renaming it renames it for all of them:',
  sharedOver: 'No longer shared once you save.',
  usedByFailed: 'Which jobs use it could not be read.',
  sharedUnseen: (count: number) => `${count === 1 ? 'one job' : `${count} jobs`} you cannot see`,
  sharedUnread: (count: number, failed: boolean) => `${count === 1 ? 'one job' : `${count} jobs`} ${failed ? 'Varia could not list' : 'still being read'}`,
  jobCount: (count: number) => `${count} ${count === 1 ? 'job' : 'jobs'}`,
  noneYours: 'None of the jobs that use it are yours, so none are listed.',
  saveAsNew: 'Save as new schedule',
  savedAsNew: (name: string, jobChanges: boolean) => `Your edits are on a new schedule; ${name} keeps its settings${jobChanges ? ', with its job changes still unsaved' : ''}. Attach the jobs that should use the new one, then Create.`,
  retryJobs: 'Read again',
  saveShared: (count: number) => `Save · changes ${count} jobs`,
  sharedTag: 'Shared',
  usedByUnread: 'Select it to list the jobs you can see.'
} as const

const sameGuard = (a: AgentScheduleRecord, b: AgentScheduleRecord) => a.version === b.version && a.modified === b.modified
/** A save whose draft is kept on top of the schedule as read again when someone changed it first. */
const keepsStale = (save: AgentScheduleSave) => save.op === 'update' || save.op === 'create'
const fallback = (code: ActionError['code'], message: string): ActionError => ({ code, message, retryable: code !== 'STALE' && code !== 'NOT_FOUND' })
/** The schedules a view and filter show, in the read's order (including loaded non-sysadmin "Used by" job names). */
export function visibleSchedules(model: AgentSchedulesModel | undefined, view: SchedulesView, filter: string, scheduleJobs?: SchedulesState['scheduleJobs']): readonly AgentScheduleRecord[] {
  const rows = (model?.schedules ?? []).filter(record => view === 'all' || (view === 'unused' ? record.jobCount === 0 : !record.enabled))
  if (!filter.trim()) return rows
  const jobNames = scheduleJobNames(model, scheduleJobs)
  const words = filter.trim().toLowerCase()
  return rows.filter(record => scheduleMatches(record, filter) || (jobNames.get(record.id) ?? []).some(name => name.toLowerCase().includes(words)))
}
/** The read the Timeline draws under the filter: jobs (sysadmin) whose name or one of whose schedules' names holds it, else schedules
 *  whose name does; with no filter, the read as it is. */
export function timelineFiltered(model: AgentSchedulesModel, filter: string): AgentSchedulesModel {
  const words = filter.trim().toLowerCase()
  if (!words) return model
  const named = (name: string) => name.toLowerCase().includes(words)
  if (!model.links || !model.jobs) return { ...model, schedules: model.schedules.filter(record => named(record.name)) }
  const scheduleNames = new Map(model.schedules.map(record => [record.id, record.name]))
  const matching = new Set(model.links.filter(link => named(scheduleNames.get(link.scheduleId) ?? '')).map(link => link.jobId.toLowerCase()))
  return { ...model, jobs: model.jobs.filter(job => named(job.name) || matching.has(job.id.toLowerCase())) }
}
/** Which jobs use each schedule, by name: sysadmin's links, else each schedule's own read once it was selected (the login's own jobs). */
export function scheduleJobNames(model: AgentSchedulesModel | undefined, reads: SchedulesState['scheduleJobs']): ReadonlyMap<number, readonly string[]> {
  const out = jobNamesBySchedule(model)
  // Sysadmin's read knows every schedule's jobs: one whose links name no listed job still has a known (empty) list. Below sysadmin, only
  // a finished read is known; one loading or failed stays unknown.
  if (model?.links) { if (model.jobs) for (const record of model.schedules) if (!out.has(record.id)) out.set(record.id, []) }
  else if (model) for (const [id, read] of Object.entries(reads ?? {})) if (read.state === 'ready' && read.jobs) out.set(Number(id), read.jobs.map(job => job.name))
  return out
}
/** Which jobs use each schedule, by name, where the read has the links (sysadmin). */
function jobNamesBySchedule(model: AgentSchedulesModel | undefined): Map<number, string[]> {
  const out = new Map<number, string[]>()
  if (!model?.links || !model.jobs) return out
  const names = new Map(model.jobs.map(job => [job.id.toLowerCase(), job.name]))
  for (const link of model.links) {
    const name = names.get(link.jobId.toLowerCase())
    if (name !== undefined) out.set(link.scheduleId, [...out.get(link.scheduleId) ?? [], name])
  }
  return out
}

/** The local clock, which stands in for the server's before the first read. */
function localMoment(): AgentMoment {
  const date = new Date()
  return { date: date.getFullYear() * 10_000 + (date.getMonth() + 1) * 100 + date.getDate(), time: date.getHours() * 10_000 + date.getMinutes() * 100 + date.getSeconds() }
}

/**
 * The Schedules documents (custom document kind 'agentSchedules'): Manage Schedules on the Jobs folder and the palette opens it, New ›
 * Schedule… on the Agent node opens it with a new schedule in its editor. One per connection.
 */
export class SchedulesService extends SnapshotStore<SchedulesSnapshot> implements Disposable, CustomDocumentProvider {
  readonly kind = 'agentSchedules' as const
  readonly inSaveAll = false
  private readonly newId: () => string
  private readonly feedback: DocumentFeedback
  private readonly registration: Disposable
  private readonly stopConnections: () => void
  private readonly requests = new Map<string, Set<string>>()
  /** Bumped by each read of the schedules, which forgets their jobs: a jobs read from before it is dropped. */
  private readonly generations = new Map<string, number>()
  /** Each document's latest schedules read: an older one that answers later is dropped. */
  private readonly reads = new Map<string, number>()
  /** The connection a reopened document last tried its first read on (AG-6g), until a read lands: a failed one is tried again only on a new connection or by Refresh. */
  private readonly rereadOn = new Map<string, string>()
  /** Each schedule's jobs read under way (below sysadmin), by document and schedule. */
  private readonly jobReads = new Map<string, Promise<void>>()
  /** A schedule name asked for before the first describe lands (Search Objects › Open in Schedules). */
  private readonly pendingNames = new Map<string, { readonly name: string; readonly input: number }>()
  private readonly targetBindings: CustomDocumentTargets
  private disposed = false

  constructor(private readonly options: SchedulesServiceOptions) {
    super({ documents: {} })
    this.feedback = new DocumentFeedback(options.notices)
    this.targetBindings = new CustomDocumentTargets(options)
    this.newId = options.newId ?? (() => crypto.randomUUID())
    this.registration = options.documents.registerProvider(this)
    const changed = () => { try { this.connectionsChanged(); this.readRestored() } catch (failure) { onUnexpectedError(failure) } }
    const stops = [options.connections.subscribe(changed), options.documents.subscribe?.(changed) ?? (() => {})]
    this.stopConnections = () => stops.forEach(stop => stop())
  }

  get(id: string | undefined): SchedulesState | undefined { return id === undefined ? undefined : this.getSnapshot().documents[id] }

  // --- Opening ---------------------------------------------------------------------------------------------------------

  /** Manage Schedules: the connection's Schedules document, brought forward if open. With `create`, a new schedule in its editor.
   *  With `scheduleName` (Search Objects), selects that schedule once loaded and takes the focus, on that schedule once it is read. */
  open(connectionId: string, create = false, scheduleName?: string): string {
    if (this.disposed) throw new Error('The Schedules document is not available.')
    const connection = this.options.connections.getSnapshot().find(item => item.id === connectionId && !item.lost && (!item.lifecycle || item.lifecycle.state === 'connected'))
    if (!connection) throw new Error('Connect to the server first.')
    const existing = Object.values(this.getSnapshot().documents).find(state => this.connectionOf(state.id) === connectionId && this.targetBindings.matchesConnection(state.id, connectionId))
    if (existing) {
      this.options.documents.activate(existing.id)
      if (create) {
        this.pendingNames.delete(existing.id)
        this.newSchedule(existing.id)
      } else if (scheduleName) {
        this.options.documents.focusActive()
        if (existing.model) {
          this.pendingNames.delete(existing.id)
          const match = existing.model.schedules.find(record => record.name === scheduleName) ?? existing.model.schedules.find(record => record.name.toLowerCase() === scheduleName.toLowerCase())
          if (match) {
            this.patch(existing.id, { mode: 'grid', view: 'all', filter: '', confirmDelete: undefined })
            this.select(existing.id, String(match.id))
            this.options.focus?.(existing.id, 'selected')
          }
        } else this.pendingNames.set(existing.id, { name: scheduleName, input: windows.inputRevision })
      } else this.pendingNames.delete(existing.id)
      return existing.id
    }
    const server = connection.displayName || connection.server
    const document = this.options.documents.openCustom('agentSchedules', agentSchedulesTabName(server), connection.id, 'msdb')
    this.targetBindings.bind(document.id, connection.id)
    this.put({ id: document.id, server, phase: 'loading', view: 'all', filter: '', drafts: {}, revision: 0 })
    if (create) this.newSchedule(document.id)
    else if (scheduleName) { this.pendingNames.set(document.id, { name: scheduleName, input: windows.inputRevision }); this.options.documents.focusActive() }
    void this.describe(document.id)
    return document.id
  }

  // --- Reading ---------------------------------------------------------------------------------------------------------

  canRefresh(id: string): boolean { const state = this.get(id); return !!state && this.live(id) && state.phase !== 'loading' && !state.busy }
  /** Refresh: the schedules read again; drafts stay (a save then meets the version guard), except those of schedules that are gone. */
  refresh(id: string): void {
    if (!this.canRefresh(id)) return
    this.feedback.clear(id)
    this.patch(id, { phase: 'loading', confirmDelete: undefined, error: undefined })
    void this.describe(id, undefined, undefined, !!this.get(id)?.restored)
  }
  /** Reads the schedules; true when this read landed (not failed, dropped for a later one, or closed). With `reread`, it is there to put
   *  a reopened document's kept drafts on the schedules as read now (AG-6g), and says so. `select` names the schedule to select then. */
  private async describe(id: string, notice?: string, select?: (model: AgentSchedulesModel) => string | undefined, reread = false): Promise<boolean> {
    const connectionId = this.connectionOf(id)
    if (!this.get(id) || !connectionId) return false
    // Only the latest read lands: one started before a later one (a Refresh and then a toggle's read) is dropped.
    const read = (this.reads.get(id) ?? 0) + 1
    this.reads.set(id, read)
    const result = await this.request(id, requestId => this.options.api.describeObject({ connectionId, requestId, dialog: 'agentSchedules', target: { kind: 'agent' } }))
    const current = this.get(id)
    if (!current || !result || this.reads.get(id) !== read) return false
    const model = result.ok && !result.value.error ? result.value.agentSchedules : undefined
    if (!model) {
      this.pendingNames.delete(id)
      const error = !result.ok ? fallback('SQL_ERROR', result.error) : result.value.error ?? fallback('SQL_ERROR', schedulesText.readFailed)
      this.patch(id, { phase: current.model ? 'ready' : 'loadFailed', error: reread || notice ? { ...error, message: `${reread ? keptAgentText.rereadFailed('schedules') : schedulesText.savedUnread} ${error.message}` } : error })
      return false
    }
    const ids = new Set(model.schedules.map(record => String(record.id)))
    const drafts = Object.fromEntries(Object.entries(current.drafts).filter(([key]) => key === newScheduleKey || ids.has(key)))
    const wanted = this.pendingNames.get(id), wantedName = wanted?.name
    this.pendingNames.delete(id)
    const chosen = select?.(model)
    const matched = chosen === undefined && wantedName !== undefined
      ? model.schedules.find(record => record.name === wantedName) ?? model.schedules.find(record => record.name.toLowerCase() === wantedName.toLowerCase())
      : undefined
    const selected = chosen ?? (matched ? String(matched.id) : current.selected === newScheduleKey || (current.selected && ids.has(current.selected)) ? current.selected : undefined)
    // Kept drafts wait for the first read that lands, whatever asked for it: a Refresh or the read after a save as much as the reconnect's.
    const kept = !!current.restored || this.rereadOn.has(id)
    this.rereadOn.delete(id)
    const gone = kept ? Object.keys(current.drafts).filter(key => !(key in drafts) && this.draftChanged(id, key)).length : 0
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1)
    this.patch(id, {
      phase: 'ready', restored: undefined, unread: undefined, model, drafts, selected, scheduleJobs: undefined, error: undefined, revision: current.revision + 1,
      ...matched ? { mode: 'grid' as const, view: 'all' as const, filter: '' } : {}
    })
    if (gone) this.feedback.sayLost(id, namedNotice(this.noticeName(id), keptAgentText.schedulesGone(gone)))
    if (reread && this.isDirty(id)) this.feedback.say(id, namedNotice(this.noticeName(id), gone ? keptAgentText.schedulesOthers : keptAgentText.reread('schedules')))
    if (notice) this.feedback.say(id, notice)
    this.dirtyChanged(id)
    // The user may have gone on to something else while it was read.
    if (matched && wanted?.input === windows.inputRevision) this.options.focus?.(id, 'selected')
    if (current.operatorRole && this.roleReads.get(id) !== connectionId) this.patch(id, { operatorRole: undefined })
    if (!model.sysadmin && this.roleReads.get(id) !== connectionId) void this.readRole(id, connectionId)
    // Opened on a new schedule: its Name is drawn only once the first read is in, so the caret goes there now, and an untouched draft
    // made from the local date moves to the server's (its start date and weekday).
    if (!current.model && selected === newScheduleKey) {
      const draft = drafts[newScheduleKey], local = defaultSchedule(localMoment().date)
      if (draft && !draft.jobs.length && JSON.stringify(draft.fields) === JSON.stringify(local) && local.activeStartDate !== this.now(id).date) {
        this.patch(id, { drafts: { ...drafts, [newScheduleKey]: { ...draft, fields: defaultSchedule(this.now(id).date), blank: defaultSchedule(this.now(id).date) } } })
      }
      this.options.focus?.(id, 'name')
    }
    if (selected && selected !== newScheduleKey) this.ensureScheduleJobs(id, Number(selected))
    return true
  }
  /** One schedule's jobs, where the read has no links (below sysadmin): read once per schedule and read. */
  ensureScheduleJobs(id: string, scheduleId: number): void { void this.scheduleJobsRead(id, scheduleId) }
  /** The read ensureScheduleJobs starts, or the one under way, for those that must wait for it (keepStale). */
  private scheduleJobsRead(id: string, scheduleId: number): Promise<void> {
    const key = `${id}
${scheduleId}`, pending = this.jobReads.get(key)
    const state = this.get(id), connectionId = this.connectionOf(id)
    const read = state?.scheduleJobs?.[scheduleId]
    if (read?.state === 'loading' && pending) return pending
    if (!state?.model || !connectionId || state.model.links || (read && read.state !== 'failed') || !this.live(id)) return Promise.resolve()
    this.patch(id, { scheduleJobs: { ...state.scheduleJobs, [scheduleId]: { state: 'loading' } } })
    const generation = this.generations.get(id) ?? 0
    const done = this.request(id, requestId => this.options.api.describeObject({ connectionId, requestId, dialog: 'agentSchedules', target: { kind: 'agent' }, schedule: scheduleId })).then(result => {
      const current = this.get(id)
      if (!current || (this.generations.get(id) ?? 0) !== generation) return
      // A read the connection's loss dropped is marked failed, so selecting the schedule again reads it again instead of "Reading…".
      if (!result) { this.patch(id, { scheduleJobs: { ...current.scheduleJobs, [scheduleId]: { state: 'failed' } } }); return }
      const jobs = result.ok && !result.value.error ? result.value.agentSchedules?.scheduleJobs : undefined
      this.patch(id, { scheduleJobs: { ...current.scheduleJobs, [scheduleId]: jobs ? { state: 'ready', jobs } : { state: 'failed' } } })
    }).finally(() => { if (this.jobReads.get(key) === done) this.jobReads.delete(key) })
    this.jobReads.set(key, done)
    return done
  }

  // --- What the view asks --------------------------------------------------------------------------------------------

  /** The server's clock as read (the local clock before any read). */
  now(id: string): AgentMoment {
    const read = this.get(id)?.model?.now
    const moment = read ? momentOfText(read) : undefined
    return moment ?? localMoment()
  }
  /** What the schedules read says about idle schedules: the platform and whether an idle CPU condition is set. */
  server(id: string): ScheduleServer {
    const model = this.get(id)?.model
    return model ? { platform: model.platform, ...model.idleDefined !== undefined ? { idleDefined: model.idleDefined } : {} } : {}
  }
  record(id: string, key: string | undefined): AgentScheduleRecord | undefined {
    if (!key || key === newScheduleKey) return undefined
    return this.get(id)?.model?.schedules.find(record => String(record.id) === key)
  }
  /** Whether jobs may be attached to or detached from a schedule: any whose version was read (sysschedules_localserver_view lists it
   *  to the login), whoever owns it; each job still needs canChangeJob. A new schedule takes jobs too. */
  canChangeJobsOf(id: string, record: AgentScheduleRecord | undefined): boolean {
    return !!this.get(id)?.model && (!record || (record.version !== undefined && !!record.modified))
  }
  /** Why the login cannot change a schedule (not its owner and not sysadmin, or no version read), or undefined. */
  readOnly(id: string, record: AgentScheduleRecord | undefined): string | undefined {
    const model = this.get(id)?.model
    if (!model || !record) return undefined
    if (record.version === undefined || !record.modified) return schedulesText.unchangeable
    return model.sysadmin || ownsSchedule(record, model.login) ? undefined : this.get(id)?.operatorRole ? schedulesText.operatorReadOnly(record.owner) : schedulesText.readOnly(record.owner)
  }
  /** Whether the login may enable or disable a schedule (the grid's Enabled box): one it may change, or, in SQLAgentOperatorRole, any whose
   *  version was read (msdb lets that role send sp_update_schedule with only the schedule and @enabled; AG-10). */
  canToggle(id: string, record: AgentScheduleRecord | undefined): boolean {
    if (!record || !this.get(id)?.model) return false
    return !this.readOnly(id, record) || (!!this.get(id)?.operatorRole && record.version !== undefined && !!record.modified)
  }
  /** The selected schedule's draft, or its fields as read. */
  draft(id: string, key: string | undefined = this.get(id)?.selected): ScheduleDraft | undefined {
    const state = this.get(id)
    if (!state || !key) return undefined
    const own = state.drafts[key]
    if (own) return own
    const record = this.record(id, key)
    return record ? { base: record, fields: scheduleFieldsOf(record), jobs: [] } : undefined
  }
  /** The jobs that use a schedule as read (sysadmin's links, else that schedule's own read), or undefined while unknown. */
  jobsOf(id: string, scheduleId: number): readonly AgentScheduleJob[] | undefined {
    const state = this.get(id), model = state?.model
    if (!model) return undefined
    if (model.links) {
      const ids = new Set(model.links.filter(link => link.scheduleId === scheduleId).map(link => link.jobId.toLowerCase()))
      return (model.jobs ?? []).filter(job => ids.has(job.id.toLowerCase()))
    }
    return state?.scheduleJobs?.[scheduleId]?.jobs
  }
  /** Whether the login may attach a schedule to a job or detach it: msdb lets only the job's owner and sysadmin (14377, 14391), even
   *  where SQLAgentReaderRole lists every job. */
  canChangeJob(id: string, job: Pick<AgentScheduleJob, 'owner'>): boolean {
    const model = this.get(id)?.model
    return !!model && (model.sysadmin || job.owner.toLowerCase() === model.login.toLowerCase())
  }
  /** The selected schedule's jobs after its draft's attaches and detaches. */
  draftJobs(id: string): readonly AgentScheduleJob[] {
    const state = this.get(id), key = state?.selected, draft = this.draft(id)
    if (!state || !key || !draft) return []
    const read = key === newScheduleKey ? [] : this.jobsOf(id, Number(key)) ?? []
    const using = new Set(read.map(job => job.id.toLowerCase()))
    const detached = new Set(draft.jobs.filter(job => !job.attach).map(job => job.jobId.toLowerCase()))
    // An attach of a job that already uses the schedule (someone attached it since) is not listed twice.
    const attached = draft.jobs.filter(job => job.attach && !using.has(job.jobId.toLowerCase())).map(job => this.job(id, job.jobId)).filter((job): job is AgentScheduleJob => !!job)
    return [...read.filter(job => !detached.has(job.id.toLowerCase())), ...attached]
  }
  /** How many jobs saving the selected draft changes when it changes a schedule's name, Enabled or timing and more than one job will use
   *  it (the draft's attaches and detaches applied, and the jobs the login cannot see counted from jobCount); 0 otherwise. */
  sharedEdit(id: string): number {
    const state = this.get(id), save = this.pendingSave(id), record = this.record(id, state?.selected)
    if (!save || save.op !== 'update' || !record || this.readOnly(id, record) || (save.name === undefined && save.enabled === undefined && save.timing === undefined)) return 0
    const total = this.usedByJobs(id)
    return total > 1 ? total : 0
  }
  /** Whether more than one job uses the selected schedule as it was read, whatever the draft attaches or detaches. */
  sharedAsRead(id: string): boolean {
    const record = this.record(id, this.get(id)?.selected)
    return !!record && !this.readOnly(id, record) && Math.max(record.jobCount, this.jobsOf(id, record.id)?.length ?? 0) > 1
  }
  /** How many jobs use the selected schedule once the draft is saved. */
  usedByJobs(id: string): number {
    const record = this.record(id, this.get(id)?.selected)
    if (!record) return 0
    // Until the schedule's jobs are listed (below sysadmin, while its read is under way or failed), the Jobs count with the draft's job
    // changes stands in, so a pending detach is not counted as an unseen job.
    const draft = this.draft(id)
    return this.jobsRead(id, record.id) === 'ready' ? this.draftJobs(id).length + this.unseenJobs(id, record)
      : Math.max(0, record.jobCount + (draft?.jobs ?? []).reduce((sum, job) => sum + (job.attach ? 1 : -1), 0))
  }
  /** Whether the selected draft changes when its schedule runs (Enabled or timing), not only its name. */
  sharedEditChangesRuns(id: string): boolean {
    const save = this.pendingSave(id)
    return !!save && save.op === 'update' && (save.enabled !== undefined || save.timing !== undefined)
  }
  /** Whether a schedule's jobs are listed: sysadmin's links with the jobs read (failed when the jobs could not be read), else its own
   *  read's state (undefined before it starts). */
  jobsRead(id: string, scheduleId: number): ScheduleJobsRead['state'] | undefined {
    const model = this.get(id)?.model
    if (model?.links) return model.jobs ? 'ready' : 'failed'
    return this.get(id)?.scheduleJobs?.[scheduleId]?.state
  }
  /** The jobs that use a schedule but the read did not list (below sysadmin, other logins' jobs, or all of them before its read). */
  unseenJobs(id: string, record: AgentScheduleRecord): number {
    return Math.max(0, record.jobCount - (this.jobsOf(id, record.id)?.length ?? 0))
  }
  private job(id: string, jobId: string): AgentScheduleJob | undefined {
    const lower = jobId.toLowerCase()
    return this.get(id)?.model?.jobs?.find(job => job.id.toLowerCase() === lower) ?? Object.values(this.get(id)?.scheduleJobs ?? {}).flatMap(read => read.jobs ?? []).find(job => job.id.toLowerCase() === lower)
  }
  /** The save the selected schedule's draft makes, or undefined when it changes nothing. */
  pendingSave(id: string): AgentScheduleSave | undefined {
    const state = this.get(id), key = state?.selected
    if (!state || !key) return undefined
    const draft = state.drafts[key]
    if (!draft) return undefined
    const record = this.record(id, key)
    if (key !== newScheduleKey && !record) return undefined
    return scheduleDraftSave(key === newScheduleKey ? undefined : draft.base ?? record, draft.fields, draft.jobs)
  }
  changes(id: string): number {
    const save = this.pendingSave(id)
    if (!save) return 0
    if (save.op === 'create') return 1
    return (save.name !== undefined ? 1 : 0) + (save.enabled !== undefined ? 1 : 0) + (save.timing !== undefined ? 1 : 0) + (save.jobs?.length ?? 0)
  }
  canSave(id: string): boolean {
    const state = this.get(id), save = this.pendingSave(id), draft = this.draft(id)
    if (!state || !save || !draft || state.busy || !this.live(id) || state.phase !== 'ready') return false
    if (save.op !== 'create') {
      // msdb's sp_attach_schedule and sp_detach_schedule ask only for the job's owner: another login's schedule takes job changes alone.
      const record = this.record(id, state.selected)
      if (!this.canChangeJobsOf(id, record) || (this.readOnly(id, record) && (save.name !== undefined || save.enabled !== undefined || save.timing !== undefined))) return false
    }
    return scheduleSavable(this.problems(id)) && scheduleSaveProblems(save).length === 0
  }
  /** The selected draft's problems. */
  private problems(id: string): readonly ScheduleProblem[] {
    const draft = this.draft(id)
    return draft ? scheduleProblems(draft.fields, this.now(id), this.server(id)) : []
  }
  /** The problems to show: a new schedule's empty name is said once it was left or Save was tried. */
  shownProblems(id: string): readonly ScheduleProblem[] {
    return this.get(id)?.selected === newScheduleKey ? shownProblems(this.problems(id), this.draft(id)?.seen) : this.problems(id)
  }
  /** The focus left the selected schedule's Name. */
  leaveName(id: string): void { this.see(id, leaveFields(this.draft(id)?.seen, this.problems(id), ['name'])) }
  /** Why Save cannot run while a field is missing or wrong, for its tooltip. */
  saveBlocked(id: string): string | undefined { return stillMissing(this.problems(id)) }
  private sawSave(id: string): void { this.see(id, { ...this.draft(id)?.seen, saveTried: true }) }
  private see(id: string, seen: RequiredSeen | undefined): void {
    const state = this.get(id), key = state?.selected, draft = key ? state.drafts[key] : undefined
    if (key === newScheduleKey && draft && draft.seen !== seen) this.patch(id, { drafts: { ...state!.drafts, [key]: { ...draft, seen } } })
  }
  /** File › Save and the palette's Save Schedule: any changed draft, whichever is selected. */
  canSaveAll(id: string): boolean {
    const state = this.get(id)
    return !!state && !state.busy && this.live(id) && state.phase === 'ready' && this.isDirty(id)
  }
  canDelete(id: string): boolean {
    const state = this.get(id), record = this.record(id, state?.selected)
    return !!state && !!record && !state.busy && this.live(id) && state.phase === 'ready' && !this.readOnly(id, record)
  }
  isDirty(id: string): boolean {
    const state = this.get(id)
    return !!state && Object.keys(state.drafts).some(key => this.draftChanged(id, key))
  }
  /** Whether a schedule has something to save: a draft typed back to what was read has not. */
  draftChanged(id: string, key: string): boolean {
    const draft = this.get(id)?.drafts[key]
    if (!draft) return false
    if (key === newScheduleKey) return !draft.blank || draft.jobs.length > 0 || JSON.stringify(draft.fields) !== JSON.stringify(draft.blank)
    const record = this.record(id, key)
    return !!record && !!scheduleDraftSave(draft.base ?? record, draft.fields, draft.jobs)
  }

  // --- Editing ---------------------------------------------------------------------------------------------------------

  setView(id: string, view: SchedulesView): void { if (this.get(id)) this.patch(id, { view }) }
  setMode(id: string, mode: SchedulesMode): void { if (this.get(id)) this.patch(id, { mode, ...mode === 'timeline' ? { confirmDelete: undefined } : {} }) }
  setSpan(id: string, span: TimelineSpan): void { if (this.get(id)) this.patch(id, { span }) }
  /** The Timeline's Open: the job's document, on this document's connection, with the focus. */
  openJob(id: string, name: string): void {
    const connectionId = this.connectionOf(id)
    if (!this.get(id)) return
    try {
      if (!connectionId || !this.live(id) || !this.options.openJob) throw new Error(schedulesText.disconnected)
      this.options.openJob(connectionId, name)
      this.options.documents.focusActive()
    } catch (error) {
      this.patch(id, { error: fallback('SQL_ERROR', error instanceof Error ? error.message : schedulesText.openFailed) })
    }
  }
  /** The Timeline's Open schedule: back to the grid with the schedule selected (the filter and view cleared where they would hide it). */
  openSchedule(id: string, scheduleId: number): void {
    const state = this.get(id)
    const record = state?.model?.schedules.find(item => item.id === scheduleId)
    if (!state || !record) return
    const shown = visibleSchedules(state.model, state.view, state.filter).includes(record)
    this.patch(id, { mode: 'grid', ...shown ? {} : { view: 'all' as const, filter: '' } })
    this.select(id, String(scheduleId))
    this.options.focus?.(id, 'selected')
  }
  setFilter(id: string, filter: string): void { if (this.get(id)) this.patch(id, { filter: filter.slice(0, agentLimits.nameChars) }) }
  select(id: string, key: string | undefined): void {
    const state = this.get(id)
    if (!state || state.selected === key) return
    this.leaveName(id)
    this.patch(id, { selected: key, confirmDelete: undefined, error: undefined })
    if (key && key !== newScheduleKey) this.ensureScheduleJobs(id, Number(key))
  }
  /** New schedule: SSMS's defaults (or a copy of `from` for Duplicate), edited beside the grid and created by Save. */
  newSchedule(id: string, from?: AgentScheduleFields): void {
    const state = this.get(id)
    if (!state || state.busy) return
    this.pendingNames.delete(id)
    // The editor shows only in the grid view, so New schedule (and Duplicate, and New › Schedule… on the Agent node) switches to it.
    if (state.drafts[newScheduleKey]) { this.patch(id, { mode: 'grid', selected: newScheduleKey, confirmDelete: undefined }); this.feedback.say(id, namedNotice(this.noticeName(id), schedulesText.newPending), 'info'); this.options.focus?.(id, 'name'); return }
    const fields = from ? { ...from, name: schedulesText.copyName(from.name) } : defaultSchedule(this.now(id).date)
    this.patch(id, { mode: 'grid', drafts: { ...state.drafts, [newScheduleKey]: { fields, jobs: [], ...from ? {} : { blank: fields } } }, selected: newScheduleKey, confirmDelete: undefined, error: undefined })
    this.dirtyChanged(id)
    this.options.focus?.(id, 'name')
  }
  duplicate(id: string): void {
    const draft = this.draft(id)
    if (draft) this.newSchedule(id, draft.fields)
  }
  /** Save as new schedule (a shared schedule's banner): the edits move to a new schedule's draft, and the selected one goes back to its
   *  settings as read (keeping any job attaches and detaches), so the jobs that use it run as before. */
  saveAsNew(id: string): void {
    const state = this.get(id), key = state?.selected, draft = this.draft(id), record = this.record(id, key)
    if (!state || !key || key === newScheduleKey || !draft || !record || state.busy) return
    if (state.drafts[newScheduleKey]) { this.newSchedule(id); return }
    const { [key]: _edited, ...rest } = state.drafts
    // The kept job changes stay guarded by the schedule as their edit began: a change someone made since (a Refresh shows it) makes their
    // save STALE and shows it, rather than attaching jobs to settings the user never saw.
    const kept = draft.jobs.length ? { ...rest, [key]: { ...draft, fields: scheduleFieldsOf(draft.base ?? record) } } : rest
    this.patch(id, { drafts: kept })
    this.newSchedule(id, draft.fields)
    // A name the user changed is theirs to keep; an unchanged one gets "(copy)", as Duplicate names it.
    const created = this.get(id)?.drafts[newScheduleKey]
    const renamed = msdbTrim(draft.fields.name) !== (draft.base ?? record).name
    if (created && renamed) this.patch(id, { drafts: { ...this.get(id)!.drafts, [newScheduleKey]: { ...created, fields: { ...created.fields, name: draft.fields.name } } } })
    this.feedback.say(id, schedulesText.savedAsNew(record.name, draft.jobs.length > 0), 'info')
  }
  /** Drops the selected schedule's unsaved edits (the new one's draft goes). */
  discard(id: string): void {
    const state = this.get(id), key = state?.selected
    if (!state || !key || !state.drafts[key]) return
    const { [key]: _gone, ...drafts } = state.drafts
    this.patch(id, { drafts, selected: key === newScheduleKey ? undefined : key, error: undefined })
    this.dirtyChanged(id)
  }
  update(id: string, fields: AgentScheduleFields): void {
    const state = this.get(id), key = state?.selected, draft = this.draft(id)
    if (!state || !key || !draft || state.busy) return
    this.patch(id, { drafts: { ...state.drafts, [key]: { ...draft, fields } } })
    this.dirtyChanged(id)
  }
  /** Attach a job (guarded by its version) or detach one, when the selected schedule is saved; a second click takes the change back. */
  toggleJob(id: string, jobId: string, attach: boolean): void {
    const state = this.get(id), key = state?.selected, draft = this.draft(id)
    const job = this.job(id, jobId)
    if (!state || !key || !draft || !job || state.busy || !this.canChangeJob(id, job)) return
    const lower = jobId.toLowerCase()
    const pending = draft.jobs.find(item => item.jobId.toLowerCase() === lower)
    const jobs = pending ? draft.jobs.filter(item => item !== pending) : [...draft.jobs, { jobId: job.id, version: job.version, attach }].slice(0, agentLimits.scheduleJobChanges)
    this.patch(id, { drafts: { ...state.drafts, [key]: { ...draft, jobs } } })
    this.dirtyChanged(id)
  }

  // --- Saving ----------------------------------------------------------------------------------------------------------

  /** File › Save and the close prompt's Save: every changed draft in turn, the selected one first, each selected while it saves so
   *  a refusal shows on it. Stops at the first that does not save. */
  async save(id: string): Promise<boolean> {
    const tried = new Set<string>()
    for (;;) {
      const state = this.get(id)
      if (!state) return false
      const key = state.selected && !tried.has(state.selected) && this.draftChanged(id, state.selected) ? state.selected
        : Object.keys(state.drafts).find(item => !tried.has(item) && this.draftChanged(id, item))
      if (!key) {
        // Save on a new schedule nobody typed into: nothing to save, and what it needs is said.
        const untouched = !tried.size && state.selected === newScheduleKey && !!state.drafts[newScheduleKey]
        if (untouched) this.sawSave(id)
        return !untouched
      }
      tried.add(key)
      this.select(id, key)
      if (!await this.saveSelected(id)) return false
    }
  }
  /** The Save button: the selected schedule's draft as one guarded `agentSchedule` action, then the schedules read again. */
  async saveSelected(id: string): Promise<boolean> {
    const state = this.get(id), save = this.pendingSave(id)
    if (!state || !save) return true
    if (!this.canSave(id)) { this.sawSave(id); return false }
    const key = state.selected!
    const name = save.name ?? this.record(id, key)?.name ?? ''
    const outcome = await this.execute(id, 'saving', save)
    if (!outcome) {
      try { if (keepsStale(save) && this.get(id)?.error?.code === 'STALE') await this.keepStale(id, key) } finally { this.feedback.release(id) }
      return false
    }
    const current = this.get(id)
    if (!current) return false
    const { [key]: _saved, ...drafts } = current.drafts
    this.patch(id, { drafts })
    this.dirtyChanged(id)
    // A created schedule is selected once read: the newest of that name (sp_add_schedule allows duplicates, so an older read may hold another).
    await this.readAfter(id, 'saving', save.op === 'create' ? schedulesText.created(name) : schedulesText.saved(name), save.op !== 'create' ? () => key : model => {
      const created = model.schedules.filter(record => record.name === name).sort((a, b) => b.id - a.id)[0]
      return created && String(created.id)
    })
    return true
  }
  /** Below sysadmin, whether the login is in SQLAgentOperatorRole (agent.profile), once per document and connection (a reconnect as another login reads it again); a failed read leaves the box greyed. */
  private readonly roleReads = new Map<string, string>()
  private async readRole(id: string, connectionId: string): Promise<void> {
    const profile = this.options.api.agentProfile
    if (!profile || this.roleReads.get(id) === connectionId) return
    this.roleReads.set(id, connectionId)
    const result = await this.request(id, requestId => profile({ connectionId, requestId }))
    // A read that answered settles it for the document (in the role or not); only a failed one is tried again with the next read.
    if (!result?.ok) { if (this.roleReads.get(id) === connectionId) this.roleReads.delete(id); return }
    if (result.value.profile?.operatorRole && this.connectionOf(id) === connectionId) this.patch(id, { operatorRole: true })
  }
  /** The grid's Enabled box: saved at once (enable or disable, guarded), whatever the schedule's draft holds. */
  async setEnabled(id: string, scheduleId: number, enabled: boolean): Promise<void> {
    const state = this.get(id), record = state?.model?.schedules.find(item => item.id === scheduleId)
    if (!state || !record || state.busy || !this.live(id) || !this.canToggle(id, record) || record.enabled === enabled) return
    const save: AgentScheduleSave = { op: enabled ? 'enable' : 'disable', schedule: { id: record.id, version: record.version!, modified: record.modified! } }
    if (!await this.execute(id, 'toggling', save)) return
    await this.readAfter(id, 'toggling', schedulesText.enabled(record.name, enabled))
    // The draft's own Enabled follows, so the toggle is not undone by the next Save, and a draft begun from the schedule as toggled
    // moves onto it: this toggle is not someone else's change.
    const current = this.get(id), key = String(scheduleId), draft = current?.drafts[key], now = this.record(id, key)
    if (!current || !draft) return
    const followed = draft.base && sameGuard(draft.base, record) && now
    this.patch(id, { drafts: { ...current.drafts, [key]: { ...draft, ...followed ? { base: now } : {}, fields: { ...draft.fields, enabled } } } })
    this.dirtyChanged(id)
  }
  /** After a STALE save: the schedules read again and the draft moved onto the schedule as read now, keeping the user's changes, with
   *  each job change guarded by the job's version as read now. The next Save is the user's. */
  private async keepStale(id: string, key: string): Promise<void> {
    const error = this.get(id)?.error
    let read = await this.readAfter(id, 'saving')
    // Below sysadmin the schedule's jobs come from their own read, which the re-read started over: wait for it (still busy), so a job
    // change someone else already made is known before it is kept.
    if (read && key !== newScheduleKey && !this.get(id)?.model?.links) {
      this.patch(id, { busy: 'saving' })
      try { await this.scheduleJobsRead(id, Number(key)) } finally { this.patch(id, { busy: undefined }) }
      read = !!this.get(id)
    }
    const current = this.get(id), draft = current?.drafts[key], record = this.record(id, key)
    if (!current || !error) return
    // Not read again: nothing moved, so the STALE stands with why the read failed, and the next Save is STALE until a read lands.
    if (!read) { this.patch(id, { error: { ...error, message: `${error.message} ${current.error && current.error !== error ? current.error.message : ''}`.trim() } }); return }
    // Each job change takes the job's version as read now. A job gone since, or no longer the login's to change, is left out (the
    // view could neither show nor undo it, and every save would be refused), and the message says how many.
    // Where the schedule's jobs are known, a detach of a job that no longer uses it, or an attach of one that already does (someone
    // made that change since), no longer applies either.
    const using = key === newScheduleKey ? [] : this.jobsOf(id, Number(key))
    const applies = (change: AgentScheduleJobChange) => !using || using.some(job => job.id.toLowerCase() === change.jobId.toLowerCase()) !== change.attach
    const jobs = (draft?.jobs ?? []).flatMap(change => { const job = this.job(id, change.jobId); return job && this.canChangeJob(id, job) && applies(change) ? [{ ...change, version: job.version }] : [] })
    const dropped = (draft?.jobs.length ?? 0) - jobs.length
    const message = (text: string) => dropped ? `${text} ${schedulesText.jobsDropped(dropped)}` : text
    // A new schedule's STALE can only be a chosen job's version: those are read again.
    if (draft && key === newScheduleKey) { this.patch(id, { drafts: { ...current.drafts, [key]: { ...draft, jobs } }, error: { ...error, message: message(schedulesText.staleJobs) } }); return }
    if (!draft?.base || !record) { this.patch(id, { error }); return }
    this.patch(id, { drafts: { ...current.drafts, [key]: { base: record, fields: rebaseScheduleFields(draft.base, record, draft.fields), jobs } }, error: { ...error, message: message(schedulesText.staleKept) } })
    this.dirtyChanged(id)
  }
  askDelete(id: string): void {
    if (!this.canDelete(id)) return
    const already = !!this.get(id)?.confirmDelete
    this.patch(id, { mode: 'grid', confirmDelete: true, error: undefined })
    if (already) this.options.focus?.(id, 'deleteCancel')
  }
  cancelDelete(id: string): void { if (this.get(id)?.confirmDelete) this.patch(id, { confirmDelete: undefined }) }
  /** Delete, after its confirmation: sp_delete_schedule without @force_delete, so one a job uses is refused (IN_USE) and kept. */
  async confirmDelete(id: string): Promise<boolean> {
    const state = this.get(id), record = this.record(id, state?.selected)
    if (!state?.confirmDelete || !record || !this.canDelete(id)) return false
    this.patch(id, { confirmDelete: undefined })
    const outcome = await this.execute(id, 'deleting', { op: 'delete', schedule: { id: record.id, version: record.version!, modified: record.modified! } })
    if (!outcome) return false
    const current = this.get(id)
    if (!current) return false
    const { [String(record.id)]: _gone, ...drafts } = current.drafts
    this.patch(id, { drafts, selected: undefined })
    this.dirtyChanged(id)
    await this.readAfter(id, 'deleting', schedulesText.deleted(record.name))
    return true
  }
  /** The read after a save, toggle, delete or STALE, with the document still busy: neither an edit begun from the schedules as they
   *  were nor another toggle (whose read would drop this one) can start until it lands. */
  private async readAfter(id: string, busy: NonNullable<SchedulesState['busy']>, notice?: string, select?: (model: AgentSchedulesModel) => string | undefined): Promise<boolean> {
    this.patch(id, { busy, ...notice ? { unread: true as const } : {} })
    try { return await this.describe(id, notice, select) } finally { this.patch(id, { busy: undefined }) }
  }
  private async execute(id: string, busy: NonNullable<SchedulesState['busy']>, save: AgentScheduleSave): Promise<boolean> {
    const connectionId = this.connectionOf(id)
    if (!connectionId || !this.live(id)) { this.patch(id, { error: fallback('CONNECTION_LOST', schedulesText.disconnected) }); return false }
    this.patch(id, { busy, confirmDelete: undefined, error: undefined })
    const result = await this.request(id, requestId => this.options.api.executeObjectAction({ action: 'agentSchedule', connectionId, requestId, target: { kind: 'agent' }, agentSchedule: save }))
    if (!this.get(id)) return false
    this.patch(id, { busy: undefined })
    if (!result) { this.patch(id, { error: fallback('CONNECTION_LOST', schedulesText.lost) }); return false }
    const value: ActionExecuteResult | undefined = result.ok ? result.value : undefined
    if (value && !value.error) return true
    if (value?.error) {
      // Said once keepStale knows what changed (saveSelected releases it).
      if (keepsStale(save) && value.error.code === 'STALE') this.feedback.hold(id)
      const record = save.schedule ? this.get(id)?.model?.schedules.find(item => item.id === save.schedule!.id) : undefined
      this.patch(id, { error: value.error.code === 'IN_USE' && record ? { ...value.error, message: schedulesText.inUse(record.jobCount) } : value.error })
      return false
    }
    const lost = !result.ok && (result.code === 'BACKEND_LOST' || result.code === 'CONNECTION_LOST')
    this.patch(id, { error: lost ? fallback('CONNECTION_LOST', schedulesText.lost) : fallback('SQL_ERROR', !result.ok ? result.error : 'The schedule could not be saved.') })
    return false
  }

  // --- Hot exit and AutoRecover (AG-6g) --------------------------------------------------------------------------------

  /** The document's unsaved drafts (each with the schedule it began from), the read they were made against, and the view. */
  keep(id: string): string | undefined {
    const state = this.get(id)
    if (!state?.model || !this.isDirty(id)) return undefined
    return encodeKeptState({ version: 1, kind: 'agentSchedules', target: { kind: 'agent' }, server: state.server, model: state.model, draft: state.drafts,
      extra: { view: state.view, filter: state.filter, ...state.selected !== undefined ? { selected: state.selected } : {} } })
  }
  /** A kept Schedules document reopened disconnected on its target; Refresh-like, its drafts stay once it reads the schedules again. */
  reopenKept(kept: KeptCustomDocument): QueryDocument {
    if (this.disposed || !this.options.documents.openKeptCustom) throw new Error(keptAgentText.unreadable(kept.name))
    const value = decodeKeptState(kept.state, 'agentSchedules')
    const model = value?.model as unknown as AgentSchedulesModel | undefined
    const drafts = value?.draft as Record<string, ScheduleDraft> | undefined
    const shaped = !!model && Array.isArray(model.schedules) && !!drafts && typeof drafts === 'object' && !Array.isArray(drafts)
      && Object.values(drafts).every(draft => !!draft && typeof draft === 'object' && !!draft.fields && typeof draft.fields === 'object' && Array.isArray(draft.jobs))
    if (!value || !model || !drafts || !shaped) throw new Error(keptAgentText.unreadable(kept.name))
    const extra = value.extra ?? {}
    const view: SchedulesView = extra['view'] === 'unused' || extra['view'] === 'disabled' ? extra['view'] : 'all'
    const filter = typeof extra['filter'] === 'string' ? extra['filter'].slice(0, 256) : ''
    const selected = typeof extra['selected'] === 'string' && (extra['selected'] === newScheduleKey || extra['selected'] in drafts || model.schedules.some(record => String(record.id) === extra['selected'])) ? extra['selected'] : undefined
    const live = liveConnectionOn(this.options.connections, this.options.targetIdOf, kept.targetId)
    const server = live ? (live.displayName || live.server) : value.server
    const document = this.options.documents.openKeptCustom('agentSchedules', agentSchedulesTabName(server), kept.database ?? 'msdb', kept.targetId, kept.replaceId)
    if (kept.targetId) this.targetBindings.bindTarget(document.id, kept.targetId)
    this.put({ id: document.id, server, phase: 'ready', model, view, filter, ...selected !== undefined ? { selected } : {}, drafts, revision: 1, restored: true })
    this.options.documents.setDirty(document.id, true)
    if (live) this.options.documents.update?.(document.id, { connectionId: live.id })
    return document
  }
  attachesOnReconnect(id: string): boolean { return !!this.get(id)?.restored }
  /** Reopened documents whose target is now connected read the schedules again; drafts of schedules still there stay. */
  private readRestored(): void {
    for (const state of Object.values(this.getSnapshot().documents)) {
      const connectionId = this.connectionOf(state.id)
      if (!state.restored || !connectionId || this.requests.get(state.id)?.size) continue
      if (!this.live(state.id)) { this.rereadOn.delete(state.id); continue }
      if (this.rereadOn.get(state.id) === connectionId) continue
      this.rereadOn.set(state.id, connectionId)
      const model = state.model
      this.patch(state.id, { phase: 'loading', restored: undefined, error: undefined })
      void this.describe(state.id, undefined, undefined, true).then(landed => {
        const after = this.get(state.id)
        if (!this.live(state.id)) this.rereadOn.delete(state.id)
        // As kept until a read lands: the next connection's, or a Refresh.
        if (!landed && after && after.model === model) this.patch(state.id, { restored: true, ...after.phase === 'loading' ? { phase: 'ready' as const } : {} })
      })
    }
  }

  // --- CustomDocumentProvider ------------------------------------------------------------------------------------------

  /** Unsaved drafts close through Save / Don't Save (the document is dirty); only a save under way refuses. */
  canClose(id: string): string | undefined { return this.get(id)?.busy ? 'The Schedules document is saving. Wait for the save to finish.' : undefined }
  revision(id: string): number { return this.get(id)?.revision ?? 0 }
  /** The tab's focus: Delete's Cancel button while open, a new schedule's Name, else the filter. */
  focus(id: string): void {
    const state = this.get(id)
    this.options.focus?.(id, state?.confirmDelete ? 'deleteCancel' : state?.selected === newScheduleKey ? 'name' : undefined)
  }
  follows(_id: string, _server: string): boolean { return false }
  canFollowTarget(id: string, targetId: string): boolean { return this.targetBindings.canFollowTarget(id, targetId) }
  coalesceTarget(id: string, fromTargetId: string, toTargetId: string): boolean { return this.targetBindings.coalesceTarget(id, fromTargetId, toTargetId) }
  rebindKeptTarget(id: string, connectionId: string, targetId: string): boolean {
    const state = this.get(id)
    if (this.disposed || !state?.restored || this.live(id)) return false
    const connection = liveTargetConnection(this.options.connections, this.options.targetIdOf, connectionId, targetId)
    if (!connection) return false
    this.targetBindings.bindTarget(id, targetId)
    this.rereadOn.delete(id)
    const server = connection.displayName || connection.server
    if (state.server !== server) {
      this.patch(id, { server })
      this.options.documents.update?.(id, { name: agentSchedulesTabName(server) })
    }
    return true
  }
  closed(id: string): void {
    this.feedback.clear(id)
    this.rereadOn.delete(id)
    this.pendingNames.delete(id)
    this.cancel([...this.requests.get(id) ?? []])
    this.requests.delete(id)
    this.generations.delete(id)
    this.reads.delete(id)
    this.roleReads.delete(id)
    this.targetBindings.forget(id)
    this.publish({ documents: Object.fromEntries(Object.entries(this.getSnapshot().documents).filter(([key]) => key !== id)) })
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.targetBindings.clear()
    this.cancel([...this.requests.values()].flatMap(set => [...set]))
    this.requests.clear()
    this.pendingNames.clear()
    this.registration.dispose()
    this.stopConnections()
    this.clearListeners()
  }

  // --- Internals -------------------------------------------------------------------------------------------------------

  private dirtyChanged(id: string): void { if (this.get(id)) this.options.documents.setDirty(id, this.isDirty(id)) }
  private patch(id: string, patch: Partial<SchedulesState>): void {
    const state = this.get(id)
    if (!state || this.disposed) return
    const next = { ...state, ...patch } as SchedulesState & Record<string, unknown>
    for (const key of Object.keys(patch)) if (next[key] === undefined) delete next[key]
    this.put(next)
    this.feedback.follow(id, errorInDocument(next) ? undefined : next.error, () => ({
      name: this.noticeName(id), context: this.noticeName(id), ...next.unread ? { actions: [{ label: 'Refresh', run: () => this.refresh(id) }] } : {}
    }))
  }
  /** What a notification about the list, or an error that names no schedule, is named for. */
  private noticeName(id: string): string { return `${agentSchedulesTitle} on ${this.get(id)?.server ?? ''}` }
  private put(state: SchedulesState): void { this.publish({ documents: { ...this.getSnapshot().documents, [state.id]: state } }) }
  private connectionOf(id: string): string | undefined { return this.options.documents.get(id)?.connectionId }
  live(id: string): boolean {
    const connectionId = this.connectionOf(id)
    return this.targetBindings.matchesConnection(id, connectionId) && this.options.connections.getSnapshot().some(connection => connection.id === connectionId && !connection.lost && (!connection.lifecycle || connection.lifecycle.state === 'connected'))
  }
  /** One request of a document: undefined when the document closed or its connection changed or was lost meanwhile. */
  private async request<T>(id: string, send: (requestId: string) => Promise<ApiResult<T>>): Promise<ApiResult<T> | undefined> {
    const requestId = this.newId(), connectionId = this.connectionOf(id)
    const set = this.requests.get(id) ?? new Set<string>()
    set.add(requestId)
    this.requests.set(id, set)
    let result: ApiResult<T>
    try { result = await send(requestId) } catch (failure) { result = { ok: false, error: failure instanceof Error ? failure.message : 'The request failed.' } } finally { set.delete(requestId) }
    // A write whose connection went is unknown either way (the caller says so); a read is simply dropped.
    if (this.disposed || !this.get(id) || this.connectionOf(id) !== connectionId || !this.live(id)) return undefined
    return result
  }
  private connectionsChanged(): void {
    for (const state of Object.values(this.getSnapshot().documents)) {
      if (this.live(state.id)) continue
      const pending = [...this.requests.get(state.id) ?? []]
      if (pending.length) { this.cancel(pending); this.requests.get(state.id)?.clear() }
      if (state.phase === 'loading') this.patch(state.id, { phase: state.model ? 'ready' : 'loadFailed', error: fallback('CONNECTION_LOST', schedulesText.disconnected) })
      else if (state.confirmDelete) this.patch(state.id, { confirmDelete: undefined })
    }
  }
  private cancel(ids: readonly string[]): void {
    for (let start = 0; start < ids.length; start += actionLimits.cancelIds) {
      try { void this.options.api.cancelObjectActions(ids.slice(start, start + actionLimits.cancelIds)).then(result => { if (!result.ok) onUnexpectedError(new Error(result.error)) }, onUnexpectedError) } catch (failure) { onUnexpectedError(failure) }
    }
  }
}
