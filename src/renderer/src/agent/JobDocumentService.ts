// The SQL Server Agent job document (AG-6a, docs/sql-server-agent.md › Job document): one tab per job and connection, opened from
// Object Explorer's Properties, Job Activity Monitor, Ctrl+Q and the palette, and New Job's tab with its start panel (Blank, or Copy an
// existing job). The describe reads the job and what its sections offer; the draft is edited here; Save sends one `agentJob` action
// that the backend runs as one transaction under the STALE guard, whose refusal opens a field-by-field compare. Problems warn and only
// a missing or too long value stops Save. The header follows the job's state live through the agent.jobs source's watched probe
// (the backend schedules every read) and runs Start, Start at step and Stop through AG-2's verbs. Failures are values in the snapshot.
import { actionLimits, dialogSpecs } from '../../../shared/actions/catalog.ts'
import { noScriptNotice } from '../../../shared/actions/database.ts'
import {
  agentJobChangeCount, agentJobCompare, agentJobFieldLabels, agentJobFieldSection, agentJobProblems, agentJobSavable, agentJobSave, agentJobTabName, agentJobText, changedAgentJobFields,
  initialAgentJobDraft, rebaseAgentJobDraft, type AgentJobCompareRow, type AgentJobDocumentModel, type AgentJobDraft, type AgentJobField, type AgentJobProblem, type AgentJobSection, type AgentJobStep
} from '../../../shared/actions/agent-job.ts'
import { jobErrorField, type ActionError, type ActionExecuteResult, type ActionRequest } from '../../../shared/actions/schema.ts'
import {
  jobScheduleText, momentOfText, ownsSchedule, refreshPickedSchedules, scheduleFieldsOf, scheduleKey, scheduleNameField, type AgentScheduleJob, type AgentScheduleRecord, type AgentSchedulesModel, type JobScheduleEntry
} from '../../../shared/actions/agent-schedule.ts'
import { defaultSchedule, msdbTrim, type AgentMoment, type AgentScheduleFields } from '../../../shared/agent/schedule.ts'
import { agentJobsSource, agentWatchedProbe, watchedGoneStatus, watchedServerNow, watchedSlot, type WatchedSample } from '../../../shared/agent/jobs.ts'
import { isStepScriptSubsystem, stepScriptText } from '../../../shared/agent/step-file.ts'
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import type { ObjectRef } from '../../../shared/explorer/refs.ts'
import { liveProbes } from '../../../shared/live/catalog.ts'
import type { ScriptDestination } from '../../../shared/scripting/catalog.ts'
import { onUnexpectedError } from '../core/errors'
import { findInWindows } from '../core/focus'
import { SnapshotStore } from '../core/store'
import { browserTimers, type Timers } from '../core/timers'
import type { Disposable, ExternalStore } from '../core/types'
import { initialFrameState, revealSection, worstProblem, type FrameState, type ProblemSeverity } from '../kit/document-frame'
import type { ScriptContent } from '../kit/ScriptDrawer'
import type { LiveHandle, LiveService } from '../live/LiveService'
import { previewDelayMs } from '../properties/DatabasePropertiesService'
import { deliverScript, type DeliverScriptDeps } from '../scripting/deliver'
import type { LiveConnection } from '../services/connections'
import { leaveRun, openRun, pickPass, pickStep, settled, stepAfterRead, type StepSelection } from './step-selection'
import { JobHistoryService, type JobHistoryState } from './JobHistoryService'
import { stampOf } from './AgentJobStatusService'
import { CustomDocumentTargets, type CustomDocumentTargetOptions } from '../services/custom-document-targets'
import { agentBinding, type AgentJobStarts, type SingleStart } from './AgentJobStarts'
import type { CustomDocumentProvider, DocumentService } from '../services/documents'
import { agentLimits, platformSubsystems } from '../../../shared/agent/catalog.ts'
import { environmentPreset } from '../../../shared/environments.ts'
import {
  buildPromoteDraft, buildPromoteUpdateDraft, insertKeptDestinationStep, runPromotePreflight, suggestedPromoteJobName,
  type PromoteContext, type PromotePreflightReport, type PromoteSsisStatus
} from '../../../shared/agent/job-promote.ts'
import { addStep, agentStepProblems, deleteStep, initialStepsDraft, moveStep, newStepDraft, newStepKey, stepText, undoStepDeletion, withSubsystem, type AgentStepDraft, type AgentStepProblem, type StepAction, type StepDeletion } from '../../../shared/agent/steps.ts'
import type { FlowFix } from '../../../shared/agent/flow.ts'
import type { HistoryRunKey } from '../../../shared/agent/history.ts'
import { runIsInProgress, type JobHistoryRun } from '../../../shared/agent/job-history.ts'
import { buildSsisCommand, parseSsisCommand, ssisParameterRows, ssisProblems } from '../../../shared/agent/ssis-step.ts'
import type { LanguageParseError } from '../../../shared/agent/parse.ts'
import type { SsisPackageModel, SsisProjectModel } from '../../../shared/ssis/schema.ts'
import { catalogDatabase } from '../../../shared/ssis/catalog.ts'
import { withRecentSsisPackage, type SsisPackageEntry } from '../../../shared/agent/ssis-package-search.ts'
import { decodeKeptState, encodeKeptState, keptAgentText, sameShape } from '../../../shared/agent/kept.ts'
import type { KeptCustomDocument } from '../services/documents'
import type { QueryDocument } from '../documents'
import { leaveFields, notShownYet, scriptProblem, shownProblems, stillMissing, type RequiredSeen } from '../../../shared/agent/required.ts'
import { DocumentFeedback, errorInDocument, namedNotice, type DocumentNotices } from './document-feedback'
import { liveConnectionOn, liveTargetConnection } from './kept-documents'
import { disposeStepModels } from './step-models'
import {
  applyReplace, copiedScheduleKey, createFromCompare, createFromDraft, createFromLimits, createFromProblems, createFromText, jobCopySource, replaceMatches, withCopyScheduleChoice,
  type CopyCompareRow, type CopyScheduleChoice, type JobCopySource, type ReplaceMatch
} from '../../../shared/agent/create-from.ts'
import {
  addSeveralRow, createSeveralLimits, createSeveralText, duplicateSeveralRow, fillSeveralNames, pasteSeveralRows, removeSeveralRow, resetSeveralDifference, severalChecks, severalContext,
  severalEditorDraft, severalLocked, severalRowDraft, startSeveral, withSeveralCell, withSeveralColumn, withSeveralEdited, type SeveralCheck, type SeveralContext, type SeveralResult, type SeveralTable
} from '../../../shared/agent/create-several.ts'

export type JobDocumentPhase = 'loading' | 'loadFailed' | 'choosing' | 'ready' | 'saving'
/** The header's live state from the watched probe: running (with its step), idle, or a job msdb no longer has. */
/** While running, `started` and `now` are the run's start and the server's clock (yyyymmddhhmmss, server time), where readable: History's elapsed time (AG-6d). */
export interface JobLive {
  readonly running: boolean; readonly retrying?: boolean; readonly step?: number; readonly steps?: number; readonly gone?: boolean
  /** The last finished run's outcome and start (yyyymmddhhmmss, server time), both of one read. */
  readonly lastOutcome?: number; readonly lastRun?: number
  readonly started?: number; readonly now?: number
}
/** The job's last finished run: its outcome and start (yyyymmddhhmmss, server time). */
export interface JobLastRun { readonly outcome?: number; readonly started?: number }
/** A comparison after a refused save, or a notice when the server changed before a save (including a kept draft). */
export interface JobStale { readonly current: AgentJobDocumentModel; readonly rows: readonly AgentJobCompareRow[]; readonly keepServer: readonly AgentJobField[]; readonly notice?: string }

/** The fields `settled` answers for. */
const selectionKeys = ['step', 'stepPicked', 'goneStep', 'runPass', 'runDefault'] as const

export interface JobDocumentState extends StepSelection {
  readonly id: string
  /** The job, or the SQL Server Agent node for New Job until it is saved. */
  readonly target: ObjectRef
  readonly server: string
  readonly login?: string
  readonly phase: JobDocumentPhase
  readonly model?: AgentJobDocumentModel
  readonly draft?: AgentJobDraft
  /** Moves with every draft change, a read included: which draft the Script preview shows. */
  readonly revision: number
  /** Moves only with the person's edits: what the close prompt compares. */
  readonly edits: number
  /** "Save · n changes". */
  readonly changes: number
  /** Which required fields a new object's user has come to, and whether Save was tried: what is still missing is said from then on. */
  readonly seen?: RequiredSeen
  /** Created in this tab: its form keeps the room it had for the required fields' errors, so Create moves no row. */
  readonly created?: true
  readonly error?: ActionError
  readonly stale?: JobStale
  readonly live?: JobLive
  /** The last finished run the live state named, kept while its connection is lost (the job as read may be older). */
  readonly lastSeen?: JobLastRun
  /** The header waits for the last run's duration: how many more samples History may read for it, though it does not show. */
  readonly lastRunReads?: number
  /** A Start or Stop on its way. */
  readonly verb?: 'starting' | 'stopping'
  /** Copy an existing job is reading the job it copies. */
  readonly copying?: string
  readonly frame: FrameState
  readonly script: ScriptContent
  readonly scriptRevision?: number
  readonly scriptDatabase?: string
  readonly scriptNotice?: string
  /** The Schedules section (AG-6c): the entry or shared schedule (`pick:<id>`) shown beside the list, the search, the shared schedules as read
   *  (once, when the section first asks), and one schedule's jobs where the login cannot read every link (below sysadmin). */
  readonly scheduleSelected?: string
  readonly scheduleSearch?: string
  readonly shared?: SharedSchedules
  readonly scheduleJobs?: Readonly<Record<number, ScheduleJobsRead>>
  /** A New Job's STALE re-read of the shared schedules is on its way: Save waits for it, so its picks and message belong to that save. */
  readonly rebasing?: true
  /** Steps shows the Flow view rather than List; every document opens on List and the choice is not remembered. */
  readonly stepsView?: 'flow'
  /** The Flow view docks the selected step's editor beside the graph (double-click, Enter or Edit step), in place of its summary. */
  readonly stepEditor?: true
  /**
   * What Flow draws over the graph: a run from History (Run) or the running job (Live run); none is Steps. Live run turns on by
   * itself when the job starts and goes back to the overlay before it (`flowBefore`) when the run ends.
   */
  readonly flowOverlay?: 'last' | 'live'
  readonly flowBefore?: 'last'
  /** The last delete, for its notification and Undo until Save or Reload. */
  readonly deletion?: StepDeletion
  /** The text a step's package fields took the place of, for its notification and Undo until the step has a command again, Save or Reload. */
  readonly clearedText?: { readonly key: string; readonly command: string }
  /** The selected step's Parse: running, or its errors (none: it parsed). */
  readonly parse?: JobStepParse
  /** The selected step's Load from file… (AG-11): main's open dialog is up, or why the file could not be loaded. */
  readonly stepFile?: JobStepFile
  /** The SSIS step's catalog picker: SSISDB's folders, each folder's projects, and the project and package the selected step runs. */
  readonly ssis?: JobSsisPicker
  /** Reopened by hot exit or AutoRecover (AG-6g) and not read since: the model is the one the draft began from. Once its target connects,
   *  the job is read again and the draft put on top (a job changed since opens the compare). */
  readonly restored?: true
  /** A save went through but the job has not been read since (the re-read failed or was dropped): the model is older than the server, so edits
   *  and saves wait for Reload. A job just created then has no `model.job` yet, though `target` names it. */
  readonly unread?: true
  /** Create Job Like This (AG-6e): the job this New Job copies, which Changes from source and Compare with source measure from. */
  readonly source?: JobCopySource
  /** The job Create Job Like This opened this tab to copy, until New Job's describe lands and the copy is read. */
  readonly like?: string
  /** Replace across the copy: the texts, and the preview of the draft revision it was made on with the matches chosen. */
  readonly replace?: JobReplace
  /** Create several (AG-6f): the copy turned into a table, one row per new job. The draft stays as the template it was made from. */
  readonly several?: JobSeveral
  /** A Create several row opened in the full editor: the table's document and the row its edits go back to. */
  readonly row?: { readonly table: string; readonly key: string }
  /** Cross-server Copy/Update Job to Server (QOL-20): pending source job details while destination describe loads. */
  readonly promotePending?: {
    readonly mode: 'create' | 'update'
    readonly sourceConnectionId: string
    readonly sourceServer: string
    readonly sourceEnvironment?: string
    readonly sourceJobName: string
    readonly sourceModel?: AgentJobDocumentModel
  }
  /** Cross-server Copy/Update Job to Server (QOL-20): origin metadata & proxy mapping for Destination Preflight. */
  readonly promote?: PromoteContext
  /** Destination SSISDB package verification statuses keyed by `folder\\project\\package`. */
  readonly promoteSsis?: Readonly<Record<string, PromoteSsisStatus>>
  /** Connection ID for which `promoteSsis` entries were checked (a connection switch invalidates cached statuses). */
  readonly promoteSsisConnectionId?: string
  /** Production confirmation dialog pending before creating or updating a promoted job on a Production server. */
  readonly pendingProdConfirm?: true
  /** Reload was asked for while there are unsaved changes: the document asks before it drops them (ReloadQuestion). */
  readonly reloadAsked?: true
}
/** Create several's state: the table, the selected row, the open fill panel, and where Review and create is. */
export interface JobSeveral {
  readonly table: SeveralTable
  readonly selected?: string
  readonly phase: 'table' | 'review' | 'creating' | 'done'
  /** Columns, Paste rows or Fill names, open above the table. */
  readonly panel?: 'columns' | 'paste' | 'fill'
  readonly paste?: string
  readonly pattern?: string
  /** The rows the last Create left out, with why, for the results. */
  readonly skipped?: readonly { readonly key: string; readonly reason: string }[]
  /** Create: the row being sent, of how many. */
  readonly progress?: { readonly at: number; readonly count: number }
  readonly enabling?: true
}
export interface JobReplace {
  readonly find: string
  readonly with: string
  readonly matchCase: boolean
  readonly preview?: { readonly revision: number; readonly matches: readonly ReplaceMatch[]; readonly more: boolean; readonly chosen: readonly string[] }
}
export interface JobStepFile { readonly key: string; readonly running: boolean; readonly failure?: string }
const forcedColorsQuery = '(forced-colors: active)'
/** Forced colours replace the Flow canvas's colours, so List shows in its place. */
export const forcedColors = () => typeof matchMedia === 'function' && matchMedia(forcedColorsQuery).matches
/** `errors` and `failure` are the last answer's, kept while the next Parse runs. */
export interface JobStepParse { readonly key: string; readonly running: boolean; readonly errors?: readonly LanguageParseError[]; readonly truncated?: boolean; readonly failure?: string }
export interface JobSsisPicker {
  /** Every package the login may read in SSISDB (the packages view), which the picker searches. */
  readonly index?: { readonly packages: readonly SsisPackageEntry[]; readonly truncated: boolean }
  /** The packages read is under way, or why it failed: apart from the project and package reads' `loading` and `error`. */
  readonly indexLoading?: true
  readonly indexError?: string
  /** Project describes by `folder\project`, and package describes by `folder\project\package`: a late reply only fills its own entry. */
  readonly projectModels: Readonly<Record<string, SsisProjectModel>>
  readonly packageModels: Readonly<Record<string, SsisPackageModel>>
  readonly loading?: string
  readonly error?: string
}
const noRecentSsis: readonly SsisPackageEntry[] = Object.freeze([])
/** The shared schedules a job's Schedules section offers to attach, as one `agentSchedules` describe read them. */
export interface SharedSchedules { readonly state: 'loading' | 'ready' | 'failed'; readonly model?: AgentSchedulesModel; readonly error?: string }
export interface ScheduleJobsRead { readonly state: 'loading' | 'ready' | 'failed'; readonly jobs?: readonly AgentScheduleJob[] }
export interface JobDocumentSnapshot { readonly documents: Readonly<Record<string, JobDocumentState>> }

export interface JobDocumentServiceOptions extends CustomDocumentTargetOptions {
  readonly starts: AgentJobStarts
  readonly api: Pick<VariaApi, 'describeObject' | 'scriptObjectAction' | 'executeObjectAction' | 'cancelObjectActions' | 'writeClipboardText'>
    & Partial<Pick<VariaApi, 'languageParse' | 'describeSsis' | 'explorerChildren' | 'agentHistoryMessage' | 'openAgentStepScript'>>
  /** Steps' Open in query window (AG-6b): a new query tab on the job's connection, in the step's database. */
  readonly openQuery?: (sql: string, name: string, connectionId: string, database?: string) => void
  readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'get' | 'update' | 'setDirty' | 'activate' | 'getSnapshot' | 'subscribe' | 'close'> & Partial<Pick<DocumentService, 'openKeptCustom'>> & DeliverScriptDeps['documents']
  readonly files: DeliverScriptDeps['files']
  readonly connections: ExternalStore<readonly LiveConnection[]>
  /** Where what the last action did, or why it failed, is said. */
  readonly notices?: DocumentNotices
  readonly live?: Pick<LiveService, 'open'>
  readonly focus?: (id: string, part?: JobDocumentPart) => void
  readonly timers?: Timers
  readonly newId?: () => string
}

export const jobDocumentText = {
  saved: 'The job was saved.',
  created: 'The job was created.',
  started: 'Start requested.',
  stopped: 'Stop requested.',
  disconnected: 'The server was disconnected. Reconnect, then Reload the job.',
  readFailed: 'The job could not be read.',
  savedUnread: 'The job was saved, but it could not be read again:',
  saving: 'The job is being saved. Wait for it to finish.',
  lost: 'The connection closed while the job was being saved, so whether it was saved is unknown. Reload the job to check.',
  backendLost: 'The SQL backend stopped while the job was being saved, so whether it was saved is unknown. Reload the job to check.',
  copyFailed: 'The job to copy could not be read:',
  changed: 'This job changed on the server. Your unsaved changes are kept.',
  missing: 'This job was renamed, deleted or replaced. Reload to continue.',
  replaced: 'The job was deleted and another job now has its name, so your changes were not saved. Reload opens the new job; your changes are discarded.',
  pickedChanged: 'A schedule you attached was changed or deleted since it was read, so the job was not created. Those still attached now show the server’s version with your edits kept: check them and save again.',
  pickedUnread: (error: string) => `A schedule you attached was changed or deleted since it was read, so the job was not created, and the shared schedules could not be read again: ${error} Save again to retry.`,
  closed: 'The connection is closed.'
} as const
export const jobSections: readonly { readonly id: AgentJobSection; readonly title: string }[] = [
  { id: 'general', title: 'General' }, { id: 'steps', title: 'Steps' }, { id: 'schedules', title: 'Schedules' }, { id: 'notifications', title: 'Notifications' }, { id: 'targets', title: 'Targets' },
  { id: 'alerts', title: 'Alerts' }, { id: 'history', title: 'History' }
]
/** Create Job Like This's first section (AG-6e): it leads the job's sections while the document is a copy. */
export const jobCopySection = 'changes'
const fallback = (code: ActionError['code'], message: string): ActionError => ({ code, message, retryable: code !== 'STALE' && code !== 'NOT_FOUND' })

/** The header's state out of a watched slot. */
export function jobLive(sample: WatchedSample | undefined, now?: number): JobLive | undefined {
  if (!sample || sample.status === undefined) return undefined
  if (sample.status === watchedGoneStatus) return { running: false, gone: true }
  const running = [1, 2, 3, 7].includes(sample.status)
  return {
    running, ...running ? { step: sample.step || undefined, steps: sample.steps || undefined, retrying: sample.status === 3 } : {},
    ...running && sample.started && now ? { started: sample.started, now } : {}, ...sample.lastOutcome !== undefined ? { lastOutcome: sample.lastOutcome, ...sample.lastRun ? { lastRun: sample.lastRun } : {} } : {}
  }
}
/** The last finished run, its outcome and start from one source: the live state, the last one seen, or the job as read. */
export function jobLastRun({ live, lastSeen, model }: Pick<JobDocumentState, 'live' | 'lastSeen' | 'model'>): JobLastRun {
  if (live?.lastOutcome !== undefined) return { outcome: live.lastOutcome, ...live.lastRun ? { started: live.lastRun } : {} }
  if (lastSeen) return lastSeen
  const outcome = model?.job?.lastOutcome, started = stampOf(model?.job?.lastRun ?? '')
  return { ...outcome !== undefined ? { outcome } : {}, ...started ? { started } : {} }
}
/** That same run's duration as History read it; undefined while History has not read that run. */
export function jobLastRunDuration(last: JobLastRun, history: Pick<JobHistoryState, 'runs' | 'spark'> | undefined): string | undefined {
  if (!last.started || !history) return undefined
  const same = (run: JobHistoryRun) => stampOf(run.started) === last.started && !runIsInProgress(run)
  return (history.runs.find(same) ?? history.spark.find(same))?.duration || undefined
}
/** A run's row can reach History a sample or two after the job reads as idle. */
const lastRunSamples = 3
/** A part of the document that `focus` can go to. */
export type JobDocumentPart = 'steps'
/** Puts the focus in a job's document: what it marks (New Job's first choice or Name, Create several's selected row or way back), else its section's tab. For
 *  `steps`, the steps where they show (List's list, Flow's docked editor or its graph); in another section the focus stays if it is in the document. */
export function focusJobDocument(id: string, part?: JobDocumentPart): void {
  const root = findInWindows(`[data-agent-job="${CSS.escape(id)}"]`)
  if (part === 'steps') {
    const view = [...root?.querySelectorAll<HTMLElement>('[data-agent-steps]') ?? []].find(item => !item.closest('[hidden], [inert]'))
    const steps = view?.querySelector<HTMLElement>('.agent-step-list [role="listbox"]') ?? view?.querySelector<HTMLElement>('.agent-step-edit') ?? view?.querySelector<HTMLElement>('.agent-flow-tree:not([hidden])')
    if (steps) { steps.focus({ preventScroll: true }); return }
    if (root?.contains(root.ownerDocument.activeElement)) return
  }
  ;(root?.querySelector<HTMLElement>('[data-agent-job-focus]') ?? root?.querySelector<HTMLElement>('.document-nav-item[tabindex="0"], .inspector-tab[tabindex="0"]'))?.focus()
}

/** The notification that offers a deleted step's Undo, one per document. */
export const stepDeletionToastKey = (id: string): string => `agent.document.stepDeleted:${id}`
/** The notification that offers the text a step had before its package fields, one per document. */
const stepTextToastKey = (id: string): string => `agent.document.stepText:${id}`

export class JobDocumentService extends SnapshotStore<JobDocumentSnapshot> implements Disposable, CustomDocumentProvider {
  readonly kind = 'agentJob' as const
  readonly inSaveAll = false
  private readonly newId: () => string
  private readonly feedback: DocumentFeedback
  private readonly timers: Timers
  private readonly registration: Disposable
  private readonly unsubscribe: (() => void)[]
  private readonly requests = new Map<string, { readonly id: string; readonly kind: 'describe' | 'save' | 'copy' | 'enable'; readonly connectionId?: string; dropped: boolean }>()
  private readonly enableAborts = new Map<string, AbortController>()
  /** The Schedules section's reads (shared schedules, one schedule's jobs), apart from the document's own so neither drops the other. */
  private readonly scheduleReads = new Map<string, Set<string>>()
  /** Bumped whenever the Schedules section's reads start over, so a read that answers after it is dropped. */
  private readonly scheduleGenerations = new Map<string, number>()
  private readonly previews = new Map<string, string>()
  /** Packages picked per server (lowercased name) this app session, for the SSIS step picker's Recent. */
  private readonly recentSsis = new Map<string, readonly SsisPackageEntry[]>()
  /** Each document's latest package pick, so a slower earlier read does not report over it. */
  private readonly ssisTurns = new Map<string, number>()
  private readonly previewTimers = new Map<string, unknown>()
  private readonly saving = new Map<string, Promise<boolean>>()
  private readonly views = new Map<string, { readonly jobId: string; readonly stop: () => void; readonly handle: LiveHandle }>()
  private readonly targetBindings: CustomDocumentTargets
  private readonly expectedJobs = new Map<string, string>()
  /** An Explorer write while a read or save is pending gets a fresh read after it settles. */
  private readonly changedJobs = new Map<string, { connectionId: string; jobId: string; name: string }>()
  private readonly verbs = new Map<string, () => boolean>()
  /** Create several's columns, built once per table from its template. */
  private readonly contexts = new Map<string, { readonly template: AgentJobDraft; readonly context: SeveralContext }>()
  /** The connection each reopened document last tried its first read on (AG-6g), so a failed read is tried again only on a new connection. */
  private readonly rereadOn = new Map<string, string>()
  /** A step name asked for before the job's first describe lands (Search Objects › Open Step in Job). */
  private readonly pendingSteps = new Map<string, string>()
  /** Documents whose reload discards the draft. */
  private readonly discarding = new Set<string>()
  /** Memoized Destination Preflight report per document so problems(), problemSections(), canSave(), UI, and Script preview share one run per revision. */
  private readonly preflightMemo = new Map<string, {
    readonly promote: PromoteContext
    readonly model: AgentJobDocumentModel
    readonly draft: AgentJobDraft
    readonly destinationServer: string
    readonly destinationProduction: boolean
    readonly promoteSsis: Readonly<Record<string, PromoteSsisStatus>> | undefined
    readonly report: PromotePreflightReport
  }>()
  private disposed = false
  /** The History section of each job document (AG-6d). */
  readonly history: JobHistoryService

  constructor(private readonly options: JobDocumentServiceOptions) {
    super({ documents: {} })
    this.targetBindings = new CustomDocumentTargets(options)
    this.newId = options.newId ?? (() => crypto.randomUUID())
    this.timers = options.timers ?? browserTimers
    this.feedback = new DocumentFeedback(options.notices)
    this.registration = options.documents.registerProvider(this)
    const changed = () => { try { this.connectionsChanged(); this.readRestored() } catch (failure) { onUnexpectedError(failure) } }
    this.unsubscribe = [options.connections.subscribe(changed), options.documents.subscribe(changed)]
    // History (AG-6d): its view runs while something shows or waits for its read (`historyShows`).
    this.history = new JobHistoryService({
      api: options.api, ...options.live ? { live: options.live } : {}, newId: this.newId, connectionOf: id => this.live(id) ? this.connectionOf(id) : undefined,
      generationOf: connectionId => options.connections.getSnapshot().find(item => item.id === connectionId)?.generation,
      visible: id => this.historyShows(id),
      completions: connectionId => options.starts.completions(connectionId),
      runPicked: id => { const state = this.get(id); if (state && !state.stepEditor && this.flowOverlayOf(id) === 'last') this.patch(id, openRun(state)) },
      rowsRead: id => this.settle(id),
      sampled: id => this.lastRunSampled(id),
      unfiltered: id => { const state = this.get(id); return !!state?.lastRunReads && jobLastRun(state).outcome !== 0 },
      subscribe: listener => { const a = options.connections.subscribe(listener), b = options.documents.subscribe(listener), c = this.subscribe(listener); return () => { a(); b(); c() } }
    })
  }

  get(id: string): JobDocumentState | undefined { return this.getSnapshot().documents[id] }
  /** The document is the active one and History's read shows: its section is open, Flow draws a run over the graph from it, or the header
   *  waits for the last run's duration (as the job opens, and when a run ends). */
  private historyShows(id: string): boolean {
    const state = this.get(id)
    if (this.options.documents.getSnapshot().activeId !== id || !state) return false
    return !!state.lastRunReads || (state.frame.section === 'history' && !state.frame.collapsed.includes('history'))
      || (state.frame.section === 'steps' && state.stepsView === 'flow' && !state.frame.collapsed.includes('steps') && !!this.flowOverlayOf(id))
  }
  /** The overlay Flow draws now: Live run only while the job runs (else the one before it). */
  flowOverlayOf(id: string, state = this.get(id)): 'last' | 'live' | undefined {
    if (!state?.flowOverlay) return undefined
    return state.flowOverlay === 'live' && !state.live?.running ? state.flowBefore : state.flowOverlay
  }
  /** Show: Steps, Run or Live run (only while the job runs). Both overlays read History's runs; Live run follows the running one (useFlowRun). */
  setFlowOverlay(id: string, overlay: 'targets' | 'last' | 'live'): void {
    const state = this.get(id)
    if (!state || (overlay === 'live' && !state.live?.running)) return
    if (overlay === 'targets') this.patch(id, { flowOverlay: undefined, flowBefore: undefined, ...leaveRun })
    else if (overlay === 'last') this.patch(id, { flowOverlay: 'last', flowBefore: undefined, ...this.flowOverlayOf(id) === 'last' || state.stepEditor ? {} : openRun(state) })
    else this.patch(id, { flowOverlay: 'live', flowBefore: state.flowOverlay === 'last' ? 'last' : undefined, ...leaveRun })
  }
  /** History's Show in Flow: Steps › Flow with that run as Run, its run picked in both, on the step whose row History shows. */
  showRunInFlow(id: string, run: HistoryRunKey): void {
    if (!this.get(id)) return
    const chosen = this.history.get(id)?.step
    this.history.selectRun(id, run)
    const state = this.get(id)!, rows = this.history.runRows(id), row = rows?.find(item => item.instance === chosen && item.stepId > 0)
    this.patch(id, { stepsView: 'flow', stepEditor: undefined, flowOverlay: 'last', flowBefore: undefined,
      ...row ? pickPass(state.draft?.steps.steps ?? [], rows!, row) : openRun(state) })
    this.setFrame(id, revealSection(state.frame, jobSections, 'steps'))
  }
  /** The History section, opened and scrolled to. */
  openHistory(id: string): void {
    const state = this.get(id)
    if (state) this.setFrame(id, revealSection(state.frame, jobSections, 'history'))
  }
  /** Run's Open in History: the same run, on the row Run shows. */
  openRunInHistory(id: string): void {
    const row = this.history.get(id)?.flow?.row
    if (row) this.history.selectStep(id, row.instance)
    this.openHistory(id)
  }

  /** A job's document: brought forward if open on this connection, otherwise a tab opens at once, loading. With `section` (the
   *  Activity Monitor's job link opens History, AG-16) the document shows that section, scrolled to. With `stepName` (Search
   *  Objects), opens the Steps section and selects that step once loaded. */
  openJob(connectionId: string, name: string, section?: AgentJobSection, stepName?: string): string {
    const connection = this.connection(connectionId)
    const existing = Object.values(this.getSnapshot().documents).find(state => state.target.kind === 'agentJob' && state.target.name === name && this.connectionOf(state.id) === connectionId && this.targetBindings.matchesConnection(state.id, connectionId))
    const id = existing ? existing.id : this.create(connection, { kind: 'agentJob', name })
    if (existing) this.options.documents.activate(id)
    const targetSection = section ?? (stepName ? 'steps' : undefined)
    if (targetSection) { const state = this.get(id); if (state) this.setFrame(id, revealSection(state.frame, jobSections, targetSection)) }
    if (stepName) {
      const state = this.get(id)
      const steps = state?.draft?.steps.steps
      if (steps) {
        this.pendingSteps.delete(id)
        const found = steps.find(step => step.name === stepName) ?? steps.find(step => step.name.toLowerCase() === stepName.toLowerCase())
        if (found) this.setSelectedStep(id, found.key)
      } else this.pendingSteps.set(id, stepName)
    } else this.pendingSteps.delete(id)
    return id
  }
  /** Navigate from a launch or monitor by identity, even if the active grid is filtered to another job. */
  viewJob(connectionId: string, job: { readonly id: string; readonly name: string }, history = true): string {
    const key = job.id.toLowerCase()
    const candidates = Object.values(this.getSnapshot().documents).filter(state => state.target.kind === 'agentJob'
      && this.connectionOf(state.id) === connectionId && this.targetBindings.matchesConnection(state.id, connectionId))
    const existing = candidates.find(state => (state.model?.job?.jobId.toLowerCase() ?? this.expectedJobs.get(state.id)) === key)
      ?? candidates.find(state => !state.model && !this.expectedJobs.has(state.id) && state.target.name === job.name)
    const id = existing?.id ?? this.create(this.connection(connectionId), { kind: 'agentJob', name: job.name }, undefined, key)
    if (existing) {
      // A reload already in flight may return a different job under this name after activation.
      this.expectedJobs.set(id, key)
      this.options.documents.activate(id)
      this.views.get(id)?.handle.refresh()
    }
    if (history) this.openHistory(id)
    return id
  }
  /** New Job: a tab with the start panel (Blank, or Copy an existing job); nothing is created until Save. */
  newJob(connectionId: string): string { return this.create(this.connection(connectionId), { kind: 'agent' }) }
  /** Create Job Like This (AG-6e): New Job's tab, filled from `name`'s describe once New Job's own lands, with Changes from source first. */
  createLike(connectionId: string, name: string): string { return this.create(this.connection(connectionId), { kind: 'agent' }, name) }
  /**
   * Copy Job to Server (QOL-20): opens a New Job draft bound to `destConnectionId`, describes the destination server
   * and source job (reusing `preloadedSource` when already loaded), populates a cross-server draft with proxy-name
   * remapping, and runs Destination Preflight checks (platform subsystems, databases, proxies, operators, categories, SSISDB).
   */
  promoteJob(
    sourceConnectionId: string,
    sourceJobName: string,
    destConnectionId: string,
    preloadedSource?: AgentJobDocumentModel
  ): string {
    const dest = this.connection(destConnectionId)
    const sourceConn = this.options.connections.getSnapshot().find(item => item.id === sourceConnectionId)
    const sourceServer = sourceConn?.displayName || sourceConn?.server || 'Source server'
    const document = this.options.documents.openCustom('agentJob', `Copy: ${sourceJobName}`, dest.id, 'msdb')
    this.targetBindings.bind(document.id, dest.id)
    this.put({
      id: document.id,
      target: { kind: 'agent' },
      server: dest.displayName || dest.server,
      ...dest.login ? { login: dest.login } : {},
      phase: 'loading',
      revision: 0,
      edits: 0,
      changes: 0,
      frame: initialFrameState(jobSections),
      script: { state: 'idle', message: noScriptNotice },
      copying: sourceJobName,
      promotePending: {
        mode: 'create',
        sourceConnectionId,
        sourceServer,
        ...(sourceConn?.environment ? { sourceEnvironment: sourceConn.environment } : {}),
        sourceJobName,
        ...(preloadedSource ? { sourceModel: preloadedSource } : {})
      }
    })
    void this.describe(document.id)
    return document.id
  }
  /**
   * Update Existing Job from Server (QOL-20): opens the existing destination job's document (`agentJob`),
   * describes it live (preserving its `version`, `modified`, `jobId`, `enabled`, and schedules), applies
   * `source`'s values as an editable draft with proxy-name remapping, and runs Destination Preflight checks
   * alongside the existing ActionService STALE guard and Production confirmation.
   */
  promoteUpdateJob(
    sourceConnectionId: string,
    sourceJobName: string,
    destConnectionId: string,
    destJobName: string,
    preloadedSource?: AgentJobDocumentModel
  ): string {
    const dest = this.connection(destConnectionId)
    const sourceConn = this.options.connections.getSnapshot().find(item => item.id === sourceConnectionId)
    const sourceServer = sourceConn?.displayName || sourceConn?.server || 'Source server'
    const pending: NonNullable<JobDocumentState['promotePending']> = {
      mode: 'update',
      sourceConnectionId,
      sourceServer,
      ...(sourceConn?.environment ? { sourceEnvironment: sourceConn.environment } : {}),
      sourceJobName,
      ...(preloadedSource ? { sourceModel: preloadedSource } : {})
    }
    // Reuse an already-open, clean (or still-loading) document for the same destination job so we do not spawn duplicate tabs.
    const needle = destJobName.trim().toLowerCase()
    const existing = Object.values(this.getSnapshot().documents).find(item =>
      item.target.kind === 'agentJob'
      && (item.target.name ?? '').trim().toLowerCase() === needle
      && this.connectionOf(item.id) === dest.id
      && this.targetBindings.matchesConnection(item.id, dest.id)
      && (item.phase === 'loading' || (item.phase === 'ready' && item.changes === 0 && !item.unread && !item.promote && !!item.model?.job))
    )
    if (existing) {
      this.options.documents.activate(existing.id)
      this.patch(existing.id, { copying: sourceJobName, promotePending: pending, error: undefined })
      if (existing.phase === 'ready' && existing.model?.job) {
        void this.startPromote(existing.id, pending).catch(onUnexpectedError)
      }
      return existing.id
    }
    const document = this.options.documents.openCustom('agentJob', agentJobTabName(destJobName), dest.id, 'msdb')
    this.targetBindings.bind(document.id, dest.id)
    this.put({
      id: document.id,
      target: { kind: 'agentJob', name: destJobName },
      server: dest.displayName || dest.server,
      ...dest.login ? { login: dest.login } : {},
      phase: 'loading',
      revision: 0,
      edits: 0,
      changes: 0,
      frame: initialFrameState(jobSections),
      script: { state: 'idle', message: noScriptNotice },
      copying: sourceJobName,
      promotePending: pending
    })
    void this.describe(document.id)
    return document.id
  }
  /** Switches a colliding Create promotion draft to Update the existing destination job of the same name. */
  switchPromoteToUpdate(id: string): string | undefined {
    const state = this.get(id)
    const destConnectionId = this.connectionOf(id)
    const rawName = state?.draft?.name.trim()
    if (!state?.promote || !rawName) return undefined
    if (!destConnectionId || !this.live(id)) {
      this.patch(id, { error: fallback('CONNECTION_LOST', jobDocumentText.disconnected) })
      return undefined
    }
    const canonicalName = state.model?.jobs?.find(job => job.trim().toLowerCase() === rawName.toLowerCase()) ?? rawName
    try {
      const targetId = this.promoteUpdateJob(
        state.promote.sourceConnectionId,
        state.promote.sourceJobName,
        destConnectionId,
        canonicalName,
        state.promote.sourceModel
      )
      // Close the superseded Copy draft cleanly so no duplicate dirty tab lingers after switching to Update.
      if (targetId !== id && !state.model?.job) {
        this.options.documents.setDirty(id, false)
        this.options.documents.close(id).catch(onUnexpectedError)
      }
      return targetId
    } catch (error) {
      this.patch(id, { error: fallback('CONNECTION_LOST', error instanceof Error ? error.message : jobDocumentText.disconnected) })
      return undefined
    }
  }
  private connection(connectionId: string): LiveConnection {
    if (this.disposed) throw new Error('The job document is not available.')
    const connection = this.options.connections.getSnapshot().find(item => item.id === connectionId && !item.lost && (!item.lifecycle || item.lifecycle.state === 'connected'))
    if (!connection) throw new Error('Connect to the server first.')
    return connection
  }
  private create(connection: LiveConnection, target: ObjectRef, like?: string, expectedJob?: string): string {
    const document = this.options.documents.openCustom('agentJob', agentJobTabName(target.kind === 'agentJob' ? target.name : undefined), connection.id, 'msdb')
    if (expectedJob) this.expectedJobs.set(document.id, expectedJob)
    this.targetBindings.bind(document.id, connection.id)
    this.put({
      id: document.id, target, server: connection.displayName || connection.server, ...connection.login ? { login: connection.login } : {}, phase: 'loading', revision: 0, edits: 0, changes: 0,
      frame: initialFrameState(jobSections), script: { state: 'idle', message: noScriptNotice }, ...like ? { like, copying: like } : {}
    })
    void this.describe(document.id)
    return document.id
  }

  /** The jobs msdb lets the login see on a connection, for Open Job's pick (New Job's describe lists them). */
  async jobNames(connectionId: string, signal?: AbortSignal): Promise<readonly string[]> {
    this.connection(connectionId)
    const requestId = this.newId()
    const abort = () => this.cancel([requestId])
    signal?.addEventListener('abort', abort, { once: true })
    try {
      const result = await this.call(() => this.options.api.describeObject({ connectionId, requestId, dialog: 'agentJob', target: { kind: 'agent' } }))
      if (!result.ok) throw new Error(result.error)
      if (result.value.error) throw new Error(result.value.error.message)
      return result.value.agentJobDocument?.jobs ?? []
    } finally { signal?.removeEventListener('abort', abort) }
  }

  // --- New Job's start panel -----------------------------------------------------------------------------------------

  /** Blank: New Job's defaults (owner the login, [Uncategorized (Local)], enabled). */
  startBlank(id: string): void {
    const state = this.get(id)
    if (state?.phase !== 'choosing' || !state.model) return
    this.patch(id, { phase: 'ready', draft: initialAgentJobDraft(state.model), revision: state.revision + 1, error: undefined })
    this.afterDraft(id)
  }
  /** Copy an existing job: its General and Notifications as the new job's, named "Copy of …". */
  async startCopy(id: string, name: string): Promise<void> {
    const state = this.get(id), connectionId = this.connectionOf(id)
    if (state?.phase !== 'choosing' || !state.model || !connectionId) return
    const requestId = this.begin(id, 'copy')
    this.patch(id, { copying: name, error: undefined })
    const result = await this.call(() => this.options.api.describeObject({ connectionId, requestId, dialog: 'agentJob', target: { kind: 'agentJob', name } }))
    if (!this.end(id, requestId)) return
    const current = this.get(id)!
    // Blank was chosen while the copy was read: the user's blank draft stands.
    if (current.phase !== 'choosing') { this.patch(id, { copying: undefined }); return }
    const source = result.ok ? result.value.agentJobDocument : undefined
    const failure = !result.ok ? fallback('SQL_ERROR', result.error) : result.value.error
    if (failure || !source || !current.model) {
      const shown = failure ?? fallback('NOT_FOUND', jobDocumentText.readFailed)
      this.patch(id, { copying: undefined, error: { ...shown, message: `${jobDocumentText.copyFailed} ${shown.message}` } })
      return
    }
    const draft = createFromDraft(source, current.model.login, current.model.sysadmin)
    // Changes from source comes first and is where the copy opens (AG-6e).
    this.patch(id, { phase: 'ready', copying: undefined, draft, revision: current.revision + 1, edits: current.edits + 1, source: jobCopySource(source), replace: undefined,
      frame: { ...current.frame, section: jobCopySection } })
    this.afterDraft(id)
  }

  /** Completes cross-server Copy/Update Job to Server once the destination describe has landed. */
  private async startPromote(id: string, pending: NonNullable<JobDocumentState['promotePending']>): Promise<void> {
    const state = this.get(id)
    const validPhase = pending.mode === 'update' ? (state?.phase === 'ready' && !!state.model?.job) : state?.phase === 'choosing'
    if (!state?.model || !validPhase) return
    let source = pending.sourceModel
    if (!source) {
      const requestId = this.begin(id, 'copy')
      this.patch(id, { copying: pending.sourceJobName, error: undefined })
      const result = await this.call(() => this.options.api.describeObject({
        connectionId: pending.sourceConnectionId,
        requestId,
        dialog: 'agentJob',
        target: { kind: 'agentJob', name: pending.sourceJobName }
      }))
      if (!this.end(id, requestId)) return
      const current = this.get(id)
      const stillValid = pending.mode === 'update' ? (current?.phase === 'ready' && !!current.model?.job) : current?.phase === 'choosing'
      if (!current || !stillValid || !current.model) {
        if (current) this.patch(id, { copying: undefined, promotePending: undefined })
        return
      }
      source = result.ok ? result.value.agentJobDocument : undefined
      const failure = !result.ok ? fallback('SQL_ERROR', result.error) : result.value.error
      if (failure || !source?.job) {
        const shown = failure ?? fallback('NOT_FOUND', jobDocumentText.readFailed)
        this.patch(id, { copying: undefined, promotePending: undefined, error: { ...shown, message: `${jobDocumentText.copyFailed} ${shown.message}` } })
        return
      }
    }
    const current = this.get(id)
    const stillValid = pending.mode === 'update' ? (current?.phase === 'ready' && !!current.model?.job) : current?.phase === 'choosing'
    if (!current?.model || !stillValid) return
    // Never overwrite a read-only destination job's draft or mark it dirty: surface a clean refusal instead.
    if (pending.mode === 'update' && current.model.readOnly) {
      const reason = current.model.job ? agentJobText.readOnly(current.model.job.owner) : current.model.readOnly
      this.patch(id, {
        copying: undefined,
        promotePending: undefined,
        error: fallback('PERMISSION_DENIED', `Cannot apply changes from "${pending.sourceJobName}": ${reason}`)
      })
      return
    }
    const destConnId = this.connectionOf(id)
    const destConn = destConnId ? this.options.connections.getSnapshot().find(item => item.id === destConnId) : undefined
    const isUpdate = pending.mode === 'update'
    const updateBuilt = isUpdate ? buildPromoteUpdateDraft(source, current.model) : undefined
    const createBuilt = isUpdate ? undefined : buildPromoteDraft(source, current.model)
    const draft = (updateBuilt ?? createBuilt)!.draft
    const sourceProxyNames = (updateBuilt ?? createBuilt)!.sourceProxyNames
    const sourceSsisEnvRefs = (updateBuilt ?? createBuilt)!.sourceSsisEnvRefs
    const promote: PromoteContext = {
      mode: pending.mode,
      sourceConnectionId: pending.sourceConnectionId,
      sourceServer: pending.sourceServer,
      ...(pending.sourceEnvironment ? { sourceEnvironment: pending.sourceEnvironment } : {}),
      ...(destConn?.environment ? { destinationEnvironment: destConn.environment } : {}),
      sourcePlatform: source.platform,
      sourceJobName: source.job?.name ?? pending.sourceJobName,
      sourceModel: source,
      sourceProxyNames,
      ...(updateBuilt ? { destinationProxyNames: updateBuilt.destinationProxyNames } : {}),
      sourceSsisEnvRefs
    }
    const rawCopySource = jobCopySource(source)
    const copySource = updateBuilt && !current.model.stepsTruncated
      ? remapCopySourceSteps(rawCopySource, updateBuilt.stepKeyMap, new Set(current.model.steps.map(step => step.id)))
      : rawCopySource
    this.patch(id, {
      phase: 'ready',
      copying: undefined,
      promotePending: undefined,
      promote,
      promoteSsis: undefined,
      promoteSsisConnectionId: undefined,
      draft,
      step: draft.steps.steps[0]?.key,
      revision: current.revision + 1,
      edits: current.edits + 1,
      source: copySource,
      replace: undefined,
      frame: { ...current.frame, section: jobCopySection }
    })
    this.afterDraft(id)
    void this.verifyPromoteSsis(id).catch(onUnexpectedError)
  }

  /** Resolves the actual destination SQL Server hostname (`conn.server`, falling back to `state.server`) for SSIS `/SERVER` preflight. */
  private destinationHost(id: string): string {
    const connectionId = this.connectionOf(id)
    const conn = connectionId ? this.options.connections.getSnapshot().find(item => item.id === connectionId) : undefined
    return conn?.server ?? this.get(id)?.server ?? ''
  }

  /** Runs Destination Preflight checks for a cross-server Copy Job draft (memoized per document inputs). */
  promotePreflight(id: string): PromotePreflightReport | undefined {
    const state = this.get(id)
    if (!state?.promote || !state.model || !state.draft) {
      this.preflightMemo.delete(id)
      return undefined
    }
    const destinationServer = this.destinationHost(id)
    const destinationProduction = this.isProductionDestination(id)
    const cached = this.preflightMemo.get(id)
    if (
      cached
      && cached.promote === state.promote
      && cached.model === state.model
      && cached.draft === state.draft
      && cached.destinationServer === destinationServer
      && cached.destinationProduction === destinationProduction
      && cached.promoteSsis === state.promoteSsis
    ) {
      return cached.report
    }
    const report = runPromotePreflight({
      context: state.promote,
      destination: state.model,
      draft: state.draft,
      destinationServer,
      destinationProduction,
      ...(state.promoteSsis ? { ssisPackages: state.promoteSsis } : {})
    })
    this.preflightMemo.set(id, {
      promote: state.promote,
      model: state.model,
      draft: state.draft,
      destinationServer,
      destinationProduction,
      promoteSsis: state.promoteSsis,
      report
    })
    return report
  }

  /** Verifies SSIS step catalog packages on the destination server via `describeSsis`. Already-checked keys (found, missing, or checking) are skipped unless `force` is true or the destination connection changed. */
  async verifyPromoteSsis(id: string, force = false): Promise<void> {
    const state = this.get(id)
    const connectionId = this.connectionOf(id)
    const describe = this.options.api.describeSsis
    if (!state?.promote || !state.model || !state.draft || !connectionId || !describe) return
    if (!(platformSubsystems[state.model.platform] as readonly string[]).includes('SSIS')) return

    const paths = new Map<string, { readonly folder: string; readonly project: string; readonly pkg: string }>()
    for (const step of state.draft.steps.steps) {
      if (step.subsystem !== 'SSIS') continue
      const parsed = parseSsisCommand(step.command)
      if (!parsed) continue
      const key = `${parsed.folder}\\${parsed.project}\\${parsed.package}`
      if (!paths.has(key)) paths.set(key, { folder: parsed.folder, project: parsed.project, pkg: parsed.package })
    }
    if (paths.size === 0) return

    const sameConn = state.promoteSsisConnectionId === connectionId
    const initial: Record<string, PromoteSsisStatus> = sameConn ? { ...state.promoteSsis } : {}
    const toCheck: [string, { readonly folder: string; readonly project: string; readonly pkg: string }][] = []
    for (const [key, entry] of paths) {
      const existing = initial[key]
      if (existing?.state === 'checking') continue
      if (!force && existing !== undefined) continue
      initial[key] = { state: 'checking' }
      toCheck.push([key, entry])
    }
    if (toCheck.length === 0) return
    this.patch(id, { promoteSsis: initial, promoteSsisConnectionId: connectionId })

    await Promise.all(toCheck.map(async ([key, entry]) => {
      const result = await this.call(() => describe({
        connectionId,
        requestId: this.newId(),
        view: 'package',
        target: { kind: 'ssisPackage', name: entry.pkg, ssisFolder: entry.folder, ssisProject: entry.project }
      }))
      if (this.disposed) return
      const latest = this.get(id)
      if (!latest?.promote) return
      if (this.connectionOf(id) !== connectionId) {
        if (latest.promoteSsis?.[key]?.state === 'checking') {
          const rest = Object.fromEntries(Object.entries(latest.promoteSsis).filter(([k]) => k !== key))
          this.patch(id, { promoteSsis: Object.keys(rest).length ? rest : undefined })
        }
        return
      }
      const ok = result.ok && !result.value.error && result.value.model?.view === 'package'
      const reason = !result.ok ? result.error : result.value.error?.message
      const nextStatus: PromoteSsisStatus = ok ? { state: 'found' } : { state: 'missing', ...(reason ? { reason } : {}) }
      this.patch(id, { promoteSsis: { ...latest.promoteSsis, [key]: nextStatus }, promoteSsisConnectionId: connectionId })
    }))
  }

  /** Explicitly re-checks SSISDB packages on the destination server (e.g. after deploying a missing package). */
  recheckPromoteSsis(id: string): Promise<void> {
    return this.verifyPromoteSsis(id, true)
  }

  /** Accepts running a promoted step under the SQL Server Agent Service Account when the source proxy is absent on destination. */
  acceptPromoteServiceAccount(id: string, stepKey: string): void {
    const state = this.get(id)
    if (!state?.promote) return
    const existing = state.promote.acceptedServiceAccountKeys ?? []
    if (existing.includes(stepKey)) return
    this.patch(id, { promote: { ...state.promote, acceptedServiceAccountKeys: [...existing, stepKey] }, scriptRevision: undefined })
    this.schedulePreview(id, 0)
  }

  /** Confirms deleting a destination-only step in update mode (clears Production blocking preflight error). */
  confirmPromoteRemovedStep(id: string, destStepId: number): void {
    const state = this.get(id)
    if (!state?.promote) return
    const existing = state.promote.confirmedRemovedStepIds ?? []
    if (existing.includes(destStepId)) return
    this.patch(id, { promote: { ...state.promote, confirmedRemovedStepIds: [...existing, destStepId] }, scriptRevision: undefined })
    this.schedulePreview(id, 0)
  }

  /** Keeps a destination-only step in an update-mode draft at its destination position and restores predecessor flow so Save does not delete or skip it. */
  keepPromoteDestinationStep(id: string, destStepId: number): void {
    const state = this.get(id)
    if (!state?.promote || !state.model || !state.draft || !this.canAddStep(id)) return
    const inserted = insertKeptDestinationStep(state.draft.steps, state.model, destStepId)
    if (!inserted) return
    const existingKept = state.promote.keptDestinationStepKeys ?? []
    const nextKept = existingKept.includes(inserted.keptKey) ? existingKept : [...existingKept, inserted.keptKey]
    const confirmed = state.promote.confirmedRemovedStepIds
    const restConfirmed = confirmed?.filter(item => item !== destStepId)
    this.patch(id, {
      promote: {
        ...state.promote,
        keptDestinationStepKeys: nextKept,
        ...(confirmed?.includes(destStepId)
          ? (restConfirmed?.length ? { confirmedRemovedStepIds: restConfirmed } : { confirmedRemovedStepIds: undefined })
          : {})
      }
    })
    this.updateDraft(id, { steps: inserted.steps })
  }

  /** Confirms that a promoted SSIS step's `/ENVREFERENCE` ID is valid on the destination SSISDB. */
  confirmPromoteSsisEnv(id: string, stepKey: string): void {
    const state = this.get(id)
    if (!state?.promote) return
    const existing = state.promote.confirmedSsisEnvKeys ?? []
    if (existing.includes(stepKey)) return
    this.patch(id, { promote: { ...state.promote, confirmedSsisEnvKeys: [...existing, stepKey] } })
  }

  /** Clears `/ENVREFERENCE` from a promoted SSIS step so it uses destination catalog/package defaults. */
  clearPromoteSsisEnv(id: string, stepKey: string): void {
    const state = this.get(id)
    const step = state?.draft?.steps.steps.find(item => item.key === stepKey)
    if (!state?.promote || !step || step.subsystem !== 'SSIS') return
    const parsed = parseSsisCommand(step.command)
    if (!parsed || parsed.environmentReference === undefined) return
    const { environmentReference: _removed, ...rest } = parsed
    this.updateStep(id, stepKey, { command: buildSsisCommand(rest) })
  }

  /** Quick-fix for a destination job name collision: renames the draft to a non-colliding copy name. */
  renamePromoteCollision(id: string): void {
    const state = this.get(id)
    if (!state?.promote || !state.model || !state.draft) return
    const nextName = suggestedPromoteJobName(state.draft.name, state.model.jobs ?? [])
    this.updateDraft(id, { name: nextName })
  }

  /** Whether this job document's bound server is tagged as Production. */
  isProductionDestination(id: string): boolean {
    const connectionId = this.connectionOf(id)
    if (!connectionId) return false
    const conn = this.options.connections.getSnapshot().find(item => item.id === connectionId)
    return environmentPreset(conn?.environment) === 'Production'
  }

  /** Confirms creating a promoted job on a Production destination server. */
  confirmProductionSave(id: string): Promise<boolean> {
    const state = this.get(id)
    if (!state?.pendingProdConfirm) return Promise.resolve(false)
    this.patch(id, { pendingProdConfirm: undefined })
    return this.saveInternal(id, true)
  }

  /** Cancels the Production promotion confirmation modal without sending anything. */
  cancelProductionSave(id: string): void {
    if (this.get(id)?.pendingProdConfirm) this.patch(id, { pendingProdConfirm: undefined })
  }

  // --- Editing -------------------------------------------------------------------------------------------------------

  canEdit(id: string): boolean {
    const state = this.get(id)
    return !!state?.model && !!state.draft && state.phase === 'ready' && !state.unread && !state.model.readOnly && !state.stale && !this.rowPaused(id)
  }
  updateDraft(id: string, patch: Partial<AgentJobDraft>): void {
    const state = this.get(id)
    if (!state?.draft || !this.canEdit(id)) return
    const draft = { ...state.draft, ...patch }
    const errorField = jobErrorField(state.error)
    const fieldError = errorField && changedAgentJobFields(state.draft, draft).includes(errorField)
    this.patch(id, { draft, revision: state.revision + 1, edits: state.edits + 1, ...fieldError ? { error: undefined } : {} })
    this.afterDraft(id)
  }
  /** Alerts' Remove (and its undo): the alert stops running this job when the job is saved. */
  toggleAlert(id: string, alertId: number): void {
    const state = this.get(id)
    if (!state?.draft || !state.model?.alertsEditable) return
    const removed = state.draft.removeAlerts.includes(alertId)
    this.updateDraft(id, { removeAlerts: removed ? state.draft.removeAlerts.filter(item => item !== alertId) : [...state.draft.removeAlerts, alertId] })
  }
  problems(id: string): AgentJobProblem[] {
    const state = this.get(id)
    if (!state?.model || !state.draft) return []
    const base = [...agentJobProblems(state.model, state.draft, this.ssisProblems(state)), ...state.source ? createFromProblems(state.source) : []]
    if (!state.promote) return base
    const preflight = this.promotePreflight(id)
    if (!preflight) return base
    const promoteProblems: AgentJobProblem[] = preflight.findings
      .filter(finding =>
        finding.id !== 'source:truncated'
        && !finding.id.startsWith('schedule:cpuIdle:')
        && (finding.severity === 'error' || (finding.severity === 'warning' && finding.category !== 'operator'))
      )
      .map(finding => ({ field: finding.field, severity: finding.severity === 'error' ? 'error' : 'warning', message: finding.message }))
    return [...base, ...promoteProblems]
  }
  /** The problems to show: a new job's required fields, and a new schedule's name, are said to be empty once they were left or Save was tried.
   *  A Create several row was checked in its table, so its editor says all at once. */
  shownProblems(id: string): readonly AgentJobProblem[] { return this.get(id)?.row ? this.problems(id) : shownProblems(this.problems(id), this.get(id)?.seen) }
  /** The focus left these required fields. */
  leaveField(id: string, ...fields: readonly string[]): void {
    const state = this.get(id), seen = state && leaveFields(state.seen, this.problems(id), fields)
    if (state && seen !== state.seen) this.patch(id, { seen })
  }
  /** Why Save cannot run while a field is missing or wrong, for its tooltip. */
  saveBlocked(id: string): string | undefined { return this.canEdit(id) ? stillMissing(this.problems(id)) : undefined }
  /** The part of `saveBlocked` that `shownProblems` leaves out for now. */
  missing(id: string): string | undefined { return this.canEdit(id) && !this.get(id)?.row ? notShownYet(this.problems(id), this.get(id)?.seen) : undefined }
  /** Whether a new schedule's Name is said to be empty yet. */
  nameSeen(id: string, key: string): boolean { const state = this.get(id); return !!state && (!!state.row || !!state.seen?.saveTried || !!state.seen?.left?.includes(scheduleNameField(key))) }
  /** The steps' problems by step and field, as the Steps section shows them (the header counts them through problems()). */
  stepProblems(id: string): AgentStepProblem[] {
    const state = this.get(id)
    if (!state?.model || !state.draft || state.model.stepsTruncated) return []
    const ssis = this.ssisProblems(state)
    return agentStepProblems(state.draft.steps, { sysadmin: state.model.sysadmin, ...state.model.proxies ? { proxies: state.model.proxies } : {}, ...ssis ? { ssis } : {}, ...state.model.job ? { original: initialStepsDraft(state.model.steps, state.model.job.startStepId) } : {} })
  }
  /** Each SSIS step's required parameters without a value, for the steps whose project and package the picker has read. */
  private ssisProblems(state: JobDocumentState, draft = state.draft): ReadonlyMap<string, readonly string[]> | undefined {
    const ssis = state.ssis
    if (!draft || !ssis) return undefined
    const found = new Map<string, readonly string[]>()
    for (const step of draft.steps.steps) {
      if (step.subsystem !== 'SSIS') continue
      const command = parseSsisCommand(step.command)
      const project = command && ssis.projectModels[`${command.folder}\\${command.project}`], packaged = command && ssis.packageModels[`${command.folder}\\${command.project}\\${command.package}`]
      if (!command || !project || !packaged) continue
      const messages = ssisProblems(ssisParameterRows(command, project.parameters, packaged.parameters))
      if (messages.length) found.set(step.key, messages)
    }
    return found
  }
  /** Each section with a problem on it, and the worst of them: a save error landed on one of its fields is an error. */
  problemSections(id: string): Map<AgentJobSection, ProblemSeverity> {
    const sections = new Map<AgentJobSection, ProblemSeverity>()
    const add = (field: AgentJobField, severity: ProblemSeverity) => { const section = agentJobFieldSection[field]; sections.set(section, worstProblem(sections.get(section), severity)!) }
    for (const problem of this.shownProblems(id)) add(problem.field, problem.severity)
    const errorField = jobErrorField(this.get(id)?.error)
    if (errorField) add(errorField, 'error')
    return sections
  }
  setFrame(id: string, frame: FrameState): void {
    const state = this.get(id)
    if (!state || state.frame === frame) return
    const opened = frame.scriptOpen && !state.frame.scriptOpen
    this.patch(id, { frame })
    if (opened) this.schedulePreview(id, 0)
  }
  private afterDraft(id: string): void {
    const state = this.get(id)
    if (!state?.model || !state.draft) return
    // A Create several row's full editor: its edits go straight back to the row, so the tab holds nothing unsaved of its own.
    if (state.row && this.syncRow(id)) { this.patch(id, { changes: 0 }); this.options.documents.setDirty(id, false); this.schedulePreview(id); return }
    const changes = state.model.job ? agentJobChangeCount(initialAgentJobDraft(state.model), state.draft) : state.draft.name.trim() ? 1 : 0
    this.patch(id, { changes })
    // A new job nobody typed into has nothing unsaved; a copy differs from the blank one from the start.
    this.options.documents.setDirty(id, state.model.job ? changes > 0 : state.phase === 'ready' && JSON.stringify(state.draft) !== JSON.stringify(initialAgentJobDraft(state.model)))
    this.schedulePreview(id)
  }

  // --- Steps (AG-6b) ---------------------------------------------------------------------------------------------------

  /** Steps can change: the job is editable and its steps were read whole. */
  canEditSteps(id: string): boolean { return this.canEdit(id) && !this.get(id)?.model?.stepsTruncated }
  /** The step the editor pane shows: the selected one, else the first. */
  selectedStep(id: string): AgentStepDraft | undefined {
    const state = this.get(id), steps = state?.draft?.steps.steps ?? []
    return steps.find(step => step.key === state?.step) ?? steps[0]
  }
  /** Flow is Steps' view, and forced colours do not show List in its place. */
  private flowShows(state: JobDocumentState): boolean { return state.stepsView === 'flow' && !forcedColors() }
  /** The step Flow's graph shows selected, which its keys, menu and summary act on: the selected step, or none for a pass of a step that is gone,
   *  also while Live run stands in for Run. */
  flowStep(id: string): AgentStepDraft | undefined {
    const state = this.get(id)
    return state?.goneStep !== undefined && this.flowShows(state) ? undefined : this.selectedStep(id)
  }
  /** What the selection lacks after `state` changed (step-selection.ts, its one owner). */
  private settledSelection(state: JobDocumentState): ReturnType<typeof settled> | undefined {
    if (!state.draft) return undefined
    const history = this.history?.get(state.id)
    // Under List a run says nothing: a run picked in History meanwhile gives its default once Flow is back.
    const overlay = this.flowShows(state) ? this.flowOverlayOf(state.id, state) : undefined
    const shown = overlay !== 'last' ? overlay : !history?.loaded ? undefined : history.selected ? this.history.runRows(state.id) : history.filtering ? undefined : 'none'
    return settled(state, state.draft.steps.steps, shown)
  }
  /** After the run's rows were read: the selected step's row among them. */
  private settle(id: string): void {
    const state = this.get(id), next = state && this.settledSelection(state)
    if (next && (Object.keys(next) as (keyof typeof next)[]).some(key => next[key] !== state[key])) this.patch(id, next)
    else this.showFlowRow(id)
  }
  private showFlowRow(id: string): void {
    const state = this.get(id)
    if (state && this.flowOverlayOf(id) === 'last') this.history.showFlowRow(id, state.runPass)
  }
  /** A person picks a step: the one the editor edits and Flow's graph stands on. */
  selectStep(id: string, key: string): void { this.setSelectedStep(id, key) }
  /** A pass picked in Run's list, and with it its step, if the job still has it. */
  pickRunPass(id: string, instance: number): void {
    const rows = this.history.runRows(id), row = rows?.find(item => item.instance === instance)
    if (!row) return
    const change = pickPass(this.get(id)?.draft?.steps.steps ?? [], rows!, row)
    this.patch(id, { ...change, ...this.stepAnswers(id, change.step) })
  }
  private setSelectedStep(id: string, key: string): void {
    const state = this.get(id)
    if (!state?.draft?.steps.steps.some(step => step.key === key)) return
    // The step already selected keeps the pass chosen of it.
    if (state.step === key && state.goneStep === undefined) { if (!state.stepPicked || state.runDefault) this.patch(id, { ...pickStep(key), runPass: state.runPass }); return }
    this.patch(id, { ...pickStep(key), ...this.stepAnswers(id, key) })
  }
  /** A refused file's message belongs to the step it was refused for, as Parse's does (a running load stays, and drops its answer itself). */
  private stepAnswers(id: string, key: string | undefined): Partial<JobDocumentState> {
    const state = this.get(id)
    if (!state || key === undefined) return {}
    return { ...state.parse && state.parse.key !== key ? { parse: undefined } : {}, ...state.stepFile && !state.stepFile.running && state.stepFile.key !== key ? { stepFile: undefined } : {} }
  }
  /** Add step: a new step of `subsystem` after the last, selected; T-SQL in master. Its key is never the pending delete's, so Undo still
   *  finds the deleted step missing and puts it back. */
  addStepOf(id: string, subsystem = 'TSQL', index?: number): void {
    const state = this.get(id)
    if (!state?.draft || !this.canEditSteps(id) || state.draft.steps.steps.length >= agentLimits.stepsPerJob) return
    const steps = state.draft.steps.steps
    const step = { ...newStepDraft(steps, subsystem), key: newStepKey(state.deletion ? [...steps, state.deletion.deleted] : steps) }
    this.updateDraft(id, { steps: addStep(state.draft.steps, step, index) })
    this.patch(id, { ...pickStep(step.key), parse: undefined, ...state.stepFile?.running ? {} : { stepFile: undefined } })
  }
  /** Add step after › (the Flow view's step menu): a new step of `subsystem` just below step `key`, selected. */
  addStepAfter(id: string, key: string, subsystem: string): void {
    const at = this.get(id)?.draft?.steps.steps.findIndex(step => step.key === key) ?? -1
    if (at >= 0) this.addStepOf(id, subsystem, at + 1)
  }
  /** Add step can add one more: the job is editable and below the steps limit. */
  canAddStep(id: string): boolean { return this.canEditSteps(id) && (this.get(id)?.draft?.steps.steps.length ?? 0) < agentLimits.stepsPerJob }
  /** The step types Add step offers: the server's subsystems, else the four SSMS users reach for. */
  stepTypes(id: string): readonly string[] {
    const subsystems = this.get(id)?.model?.subsystems
    return subsystems?.length ? subsystems : ['TSQL', 'PowerShell', 'CmdExec', 'SSIS']
  }
  /** On success or On failure of step `key`: one of SSMS's four actions, and for Go to step its target's key. */
  setStepAction(id: string, key: string, which: 'success' | 'fail', action: StepAction, target?: string): void {
    const steps = this.get(id)?.draft?.steps.steps ?? []
    if (action === 4 && (!target || target === key || !steps.some(step => step.key === target))) return
    const goTo = action === 4 ? target : undefined
    this.updateStep(id, key, which === 'success' ? { onSuccess: action, onSuccessTarget: goTo } : { onFail: action, onFailTarget: goTo })
  }
  /** A flow check's fix: Make Start step, or a Quit action on the last step. */
  applyFlowFix(id: string, key: string, fix: FlowFix): void {
    if (fix.kind === 'makeStart') this.setStartStep(id, key)
    else this.setStepAction(id, key, fix.which, fix.success ? 1 : 2)
  }
  /** List or Flow; leaving Flow closes its docked editor, so Flow opens on the graph's summary next time. */
  setStepsView(id: string, view: 'list' | 'flow'): void {
    const state = this.get(id)
    if (!state || (view === 'flow') === (state.stepsView === 'flow')) return
    this.patch(id, view === 'flow' ? { stepsView: 'flow' } : { stepsView: undefined, stepEditor: undefined, ...leaveRun })
  }
  /** Edit step: the Flow view docks step `key`'s editor beside the graph (List always shows it). */
  openStepEditor(id: string, key: string): void {
    const state = this.get(id)
    if (!state?.draft?.steps.steps.some(step => step.key === key)) return
    this.selectStep(id, key)
    if (!state.stepEditor) this.patch(id, { stepEditor: true })
  }
  /** An Edit step link from elsewhere in the document (History's failed step, the copy review): the step with its editor, which List always
   *  shows and Flow docks beside the graph. */
  editStep(id: string, key: string): void {
    const state = this.get(id)
    if (!state) return
    if (state.stepsView === 'flow') this.openStepEditor(id, key)
    else this.selectStep(id, key)
    const updated = this.get(id)
    if (updated) this.setFrame(id, revealSection(updated.frame, jobSections, 'steps'))
  }
  /** The graph stays on the step that was edited, whatever run was read or picked meanwhile. */
  closeStepEditor(id: string): void {
    if (!this.get(id)?.stepEditor) return
    this.patch(id, { stepEditor: undefined })
  }
  /** Start job at this step: once, from a saved step (sp_start_job takes its saved name), while the job is not running. */
  canStartAtStep(id: string, key: string): boolean { return this.canStart(id) && this.savedStepName(id, key) !== undefined }
  async startAtStep(id: string, key: string): Promise<void> {
    const name = this.savedStepName(id, key)
    if (name !== undefined && this.canStart(id)) await this.start(id, name)
  }
  private savedStepName(id: string, key: string): string | undefined {
    const state = this.get(id), step = state?.draft?.steps.steps.find(item => item.key === key)
    return step?.from === undefined ? undefined : state?.model?.steps.find(saved => saved.id === step.from)?.name
  }
  /** Moves a step to `index` (drag, Move up and Move down); go-to targets follow, being keys. */
  moveStepTo(id: string, key: string, index: number): void {
    const state = this.get(id)
    if (!state?.draft || !this.canEditSteps(id)) return
    const moved = moveStep(state.draft.steps, key, index)
    if (moved === state.draft.steps) return
    this.updateDraft(id, { steps: moved })
    // Moving the step shown is choosing it.
    if (state.step === key && state.goneStep === undefined) this.setSelectedStep(id, key)
  }
  moveStepBy(id: string, key: string, delta: number): void {
    const at = this.get(id)?.draft?.steps.steps.findIndex(step => step.key === key) ?? -1
    if (at >= 0) this.moveStepTo(id, key, at + delta)
  }
  /** Move Step Up and Move Step Down (AG-10, Alt+Up and Alt+Down, and a Flow step's menu): the step can move one place that way. */
  canMoveStep(id: string, key: string, delta: -1 | 1): boolean {
    const steps = this.get(id)?.draft?.steps.steps ?? [], at = steps.findIndex(step => step.key === key)
    return this.canEditSteps(id) && at >= 0 && at + delta >= 0 && at + delta < steps.length
  }
  /** Delete acts on the draft at once: steps that went to it quit reporting failure, a notification says which, and its Undo puts it all back. */
  deleteStepOf(id: string, key: string): void {
    const state = this.get(id)
    if (!state?.draft || !this.canEditSteps(id)) return
    const result = deleteStep(state.draft.steps, key)
    if (!result) return
    const steps = result.draft.steps
    const next = steps[Math.min(result.deletion.position, steps.length - 1)]
    // Deleting the step shown shows the next one; deleting another leaves it.
    const shown = this.flowStep(id)?.key
    this.updateDraft(id, { steps: result.draft })
    // The last step gone, the docked editor has nothing to edit: it closes, rather than coming back on the next step added.
    this.patch(id, { deletion: result.deletion, ...shown === key ? pickStep(next?.key) : {}, parse: undefined, ...state.clearedText?.key === key ? { clearedText: undefined } : {}, ...state.stepFile?.running ? {} : { stepFile: undefined }, ...steps.length ? {} : { stepEditor: undefined } })
    this.offerUndo(id, result.deletion)
  }
  /** The delete's notification, which waits until it is dismissed, undone, replaced by the next delete's or no longer true of the draft (`patch`). */
  private offerUndo(id: string, deletion: StepDeletion): void {
    const steps = this.get(id)?.draft?.steps.steps ?? []
    const retargeted = deletion.retargeted.map(key => steps.findIndex(step => step.key === key) + 1).filter(at => at > 0)
    this.options.notices?.notify({
      key: stepDeletionToastKey(id), severity: 'info',
      message: namedNotice(this.noticeName(id), [stepText.deleted(deletion.position + 1, deletion.deleted.name), stepText.retargeted(retargeted), deletion.startMoved ? stepText.startMoved : '', stepText.notYet].filter(Boolean).join(' ')),
      // Running an action dismisses its toast first, so the deletion is the toast's own rather than the state's.
      actions: [{ label: stepText.undo, run: () => {
        if (!this.get(id)) return
        this.show(id)
        this.patch(id, { deletion })
        this.focus(id, 'steps')
        if (this.canEditSteps(id)) { this.undoDeleteStep(id); return }
        this.offerUndo(id, deletion)
        this.feedback.say(id, namedNotice(this.noticeName(id), stepText.undoLater), 'warning')
      } }],
      onDismiss: () => this.dismissDeletion(id)
    })
  }
  undoDeleteStep(id: string): void {
    const state = this.get(id)
    if (!state?.draft || !state.deletion || !this.canEditSteps(id)) return
    const deletion = state.deletion
    this.updateDraft(id, { steps: undoStepDeletion(state.draft.steps, deletion) })
    this.patch(id, { deletion: undefined, ...pickStep(deletion.deleted.key) })
  }
  dismissDeletion(id: string): void { if (this.get(id)?.deletion) this.patch(id, { deletion: undefined }) }
  /** An SSIS step's text gives way to the package fields, which start empty: a notification says so, and its Undo puts the text back. */
  clearStepText(id: string, key: string): void {
    const step = this.get(id)?.draft?.steps.steps.find(item => item.key === key)
    if (!step?.command || !this.canEditSteps(id)) return
    const cleared = { key, command: step.command }
    this.updateStep(id, key, { command: '' })
    this.patch(id, { clearedText: cleared })
    this.offerStepText(id, cleared)
  }
  private offerStepText(id: string, cleared: NonNullable<JobDocumentState['clearedText']>): void {
    const steps = this.get(id)?.draft?.steps.steps ?? [], at = steps.findIndex(step => step.key === cleared.key)
    if (at < 0) return
    this.options.notices?.notify({
      key: stepTextToastKey(id), severity: 'info',
      message: namedNotice(this.noticeName(id), `${stepText.textCleared(at + 1, steps[at]!.name)} ${stepText.notYet}`),
      actions: [{ label: stepText.undo, run: () => {
        if (!this.get(id)) return
        this.show(id)
        this.focus(id, 'steps')
        if (this.canEditSteps(id)) { this.updateStep(id, cleared.key, { command: cleared.command }); this.selectStep(id, cleared.key); return }
        this.patch(id, { clearedText: cleared })
        this.offerStepText(id, cleared)
        this.feedback.say(id, namedNotice(this.noticeName(id), stepText.packageLater), 'warning')
      } }],
      onDismiss: () => { if (this.get(id)?.clearedText) this.patch(id, { clearedText: undefined }) }
    })
  }
  /** One step's fields; a type change drops what the new type cannot keep. */
  updateStep(id: string, key: string, patch: Partial<Omit<AgentStepDraft, 'key' | 'from'>>): void {
    const state = this.get(id)
    if (!state?.draft || !this.canEditSteps(id)) return
    // Editing the step shown is choosing it.
    if (key === state.step && state.goneStep === undefined && !state.stepPicked) this.setSelectedStep(id, key)
    let changed = false
    let reverifySsis = false
    let envRefChanged = false
    const steps = state.draft.steps.steps.map(step => {
      if (step.key !== key) return step
      const typed = patch.subsystem !== undefined ? withSubsystem(step, patch.subsystem) : step
      const { subsystem: _subsystem, ...rest } = patch
      const next = { ...typed, ...rest }
      changed = JSON.stringify(next) !== JSON.stringify(step)
      if (changed && state.promote && (step.subsystem === 'SSIS' || next.subsystem === 'SSIS') && (patch.command !== undefined || patch.subsystem !== undefined)) {
        const prevParsed = step.subsystem === 'SSIS' ? parseSsisCommand(step.command) : undefined
        const nextParsed = next.subsystem === 'SSIS' ? parseSsisCommand(next.command) : undefined
        const prevPkgKey = prevParsed ? `${prevParsed.folder}\\${prevParsed.project}\\${prevParsed.package}` : undefined
        const nextPkgKey = nextParsed ? `${nextParsed.folder}\\${nextParsed.project}\\${nextParsed.package}` : undefined
        // Only trigger SSISDB package verification when the parsed folder\project\package path changed (not on /SERVER or parameter edits).
        if (nextPkgKey && nextPkgKey !== prevPkgKey) reverifySsis = true
        if (next.subsystem === 'SSIS' && patch.command !== undefined) {
          if (prevParsed?.environmentReference !== nextParsed?.environmentReference) envRefChanged = true
        }
      }
      return next
    })
    if (!changed) return
    this.updateDraft(id, { steps: { ...state.draft.steps, steps } })
    if (envRefChanged) this.confirmPromoteSsisEnv(id, key)
    const retyped = patch.command !== undefined || patch.subsystem !== undefined
    if (state.parse?.key === key && retyped) this.patch(id, { parse: undefined })
    if (state.stepFile?.key === key && !state.stepFile.running && retyped) this.patch(id, { stepFile: undefined })
    if (reverifySsis) void this.verifyPromoteSsis(id).catch(onUnexpectedError)
  }
  /** Load from file… (AG-11, SSMS's Open… on a CmdExec or PowerShell step): main's open dialog and read (`openAgentStepScript`). Resolves the
   *  file's text for the step's editor to put in as one undoable edit, or undefined when cancelled, refused (said under the command) or when
   *  another step was selected, the step's type changed or the job was read again while the dialog was up (a popout's dialog is not modal
   *  to it), so the text never lands in a step the user is not looking at. */
  async loadStepScript(id: string, key: string): Promise<string | undefined> {
    const state = this.get(id), step = state?.draft?.steps.steps.find(item => item.key === key), open = this.options.api.openAgentStepScript
    if (!state || !step || !isStepScriptSubsystem(step.subsystem) || !this.canEditSteps(id) || state.stepFile?.running) return
    if (!open) { this.patch(id, { stepFile: { key, running: false, failure: stepScriptText.unavailable } }); return }
    const subsystem = step.subsystem, model = state.model
    // This load's own entry: a re-read clears it, and a later load's entry is another object, so an answer that comes back after either
    // (a popout's dialogs queue in main) touches nothing.
    const started: JobStepFile = { key, running: true }
    this.patch(id, { stepFile: started })
    const result = await this.call(() => open(subsystem))
    const current = this.get(id)
    if (this.disposed || !current || current.stepFile !== started) return
    const now = current.draft?.steps.steps.find(item => item.key === key)
    // Still the step the user is looking at, as it was: otherwise the answer, a refusal included, goes nowhere.
    const same = current.model === model && now?.subsystem === subsystem && this.selectedStep(id)?.key === key
    if (!result.ok) { this.patch(id, { stepFile: same ? { key, running: false, failure: result.error } : undefined }); return }
    // Edit rights lost meanwhile (a save still running, the job gone stale): said, so the choice does not vanish without a word.
    const locked = result.value !== null && same && !this.canEditSteps(id)
    this.patch(id, { stepFile: locked ? { key, running: false, failure: stepScriptText.locked } : undefined })
    if (result.value === null || !same || !this.canEditSteps(id)) return
    return result.value
  }
  setStartStep(id: string, key: string): void {
    const state = this.get(id)
    if (!state?.draft || !this.canEditSteps(id) || state.draft.steps.startKey === key || !state.draft.steps.steps.some(step => step.key === key)) return
    this.updateDraft(id, { steps: { ...state.draft.steps, startKey: key } })
  }
  /** Parse: ScriptDom's parse of the step's T-SQL in the backend (`language.parse`); nothing runs. */
  async parseStep(id: string, key: string): Promise<void> {
    const step = this.get(id)?.draft?.steps.steps.find(item => item.key === key)
    const parse = this.options.api.languageParse
    if (!step || step.subsystem !== 'TSQL') return
    if (!parse) { this.patch(id, { parse: { key, running: false, failure: 'Parse is not available.' } }); return }
    const text = step.command
    // The errors of the last Parse stay until this one's answer, so what is under them moves at most once.
    const before = this.get(id)?.parse
    this.patch(id, { parse: { ...before?.key === key ? before : {}, key, running: true } })
    const result = await this.call(() => parse({ text }))
    const current = this.get(id)
    if (this.disposed || !current || current.parse?.key !== key || !current.parse.running) return
    this.patch(id, { parse: result.ok ? { key, running: false, errors: result.value.errors, truncated: result.value.truncated } : { key, running: false, failure: result.error } })
  }
  /** Open in query window: the step's T-SQL in a new query tab on the job's connection and the step's database, to test it there (not as the job). */
  openStepInQuery(id: string, key: string): void {
    const state = this.get(id), connectionId = this.connectionOf(id)
    const step = state?.draft?.steps.steps.find(item => item.key === key)
    if (!step || !connectionId || !this.options.openQuery) return
    this.options.openQuery(step.command, `${step.name || 'Step'}.sql`, connectionId, step.subsystem === 'TSQL' && step.databaseName ? step.databaseName : undefined)
  }

  // --- The SSIS step's catalog picker ------------------------------------------------------------------------------

  private patchSsis(id: string, patch: Partial<JobSsisPicker>): void {
    const ssis = this.get(id)?.ssis ?? { projectModels: {}, packageModels: {} }
    const next = { ...ssis, ...patch } as JobSsisPicker & Record<string, unknown>
    for (const name of Object.keys(patch)) if (next[name] === undefined) delete next[name]
    this.patch(id, { ssis: next })
  }
  /** Every package in SSISDB, in one bounded read (the packages view), for the picker's search; `again` reads it afresh. */
  async loadSsisIndex(id: string, again = false): Promise<void> {
    const connectionId = this.connectionOf(id), describe = this.options.api.describeSsis
    const ssis = this.get(id)?.ssis
    if (!connectionId || !describe || ssis?.indexLoading || (ssis?.index && !again)) return
    this.patchSsis(id, { indexLoading: true, indexError: undefined })
    const result = await this.call(() => describe({ connectionId, requestId: this.newId(), view: 'packages', target: { kind: 'ssisCatalog', name: catalogDatabase } }))
    if (this.disposed || !this.get(id)) return
    const model = result.ok && result.value.model?.view === 'packages' ? result.value.model : undefined
    this.patchSsis(id, model ? { indexLoading: undefined, index: { packages: model.packages, truncated: model.truncated } }
      : { indexLoading: undefined, indexError: !result.ok ? result.error : result.value.error?.message ?? 'SSISDB could not be read.' })
  }
  /** The packages picked on this job's server in this app session, newest first (one empty list, so a memo over it holds). */
  ssisRecent(id: string): readonly SsisPackageEntry[] {
    const server = this.get(id)?.server
    return (server === undefined ? undefined : this.recentSsis.get(server.toLowerCase())) ?? noRecentSsis
  }
  rememberSsisPackage(id: string, entry: SsisPackageEntry): void {
    const server = this.get(id)?.server
    if (server !== undefined) this.recentSsis.set(server.toLowerCase(), withRecentSsisPackage(this.ssisRecent(id), entry))
  }
  /** The project's describe (its packages, parameters and environment references) and the package's (its parameters). */
  async loadSsisPackage(id: string, folder: string, project: string, packageName?: string): Promise<void> {
    const connectionId = this.connectionOf(id), describe = this.options.api.describeSsis
    if (!connectionId || !describe) return
    // Only the latest pick reports: an earlier package's late failure is not shown under the one picked since.
    const turn = (this.ssisTurns.get(id) ?? 0) + 1
    this.ssisTurns.set(id, turn)
    const latest = () => !this.disposed && !!this.get(id) && this.ssisTurns.get(id) === turn
    const projectKey = `${folder}\\${project}`
    if (!this.get(id)?.ssis?.projectModels[projectKey]) {
      this.patchSsis(id, { loading: projectKey, error: undefined })
      const result = await this.call(() => describe({ connectionId, requestId: this.newId(), view: 'project', target: { kind: 'ssisProject', name: project, ssisFolder: folder } }))
      const model = result.ok && result.value.model?.view === 'project' ? result.value.model : undefined
      if (this.disposed || !this.get(id)) return
      if (model) this.patchSsis(id, { projectModels: { ...this.get(id)?.ssis?.projectModels, [projectKey]: model } })
      // An earlier pick still reads its package (Copy changes and Create several load several at once); only its error is not shown.
      if (!model) { if (latest()) this.patchSsis(id, { loading: undefined, error: !result.ok ? result.error : result.value.error?.message ?? 'The project could not be read.' }); return }
      if (latest()) this.patchSsis(id, { loading: undefined })
    }
    const packageKey = packageName ? `${projectKey}\\${packageName}` : undefined
    if (!packageKey || this.get(id)?.ssis?.packageModels[packageKey]) { if (latest()) this.patchSsis(id, { loading: undefined, error: undefined }); return }
    this.patchSsis(id, { loading: packageKey, error: undefined })
    const result = await this.call(() => describe({ connectionId, requestId: this.newId(), view: 'package', target: { kind: 'ssisPackage', name: packageName!, ssisFolder: folder, ssisProject: project } }))
    if (this.disposed || !this.get(id)) return
    const model = result.ok && result.value.model?.view === 'package' ? result.value.model : undefined
    if (model) this.patchSsis(id, { packageModels: { ...this.get(id)?.ssis?.packageModels, [packageKey]: model } })
    if (latest()) this.patchSsis(id, model ? { loading: undefined } : { loading: undefined, error: !result.ok ? result.error : result.value.error?.message ?? 'The package could not be read.' })
  }

  // --- Reading -------------------------------------------------------------------------------------------------------

  /** A successful change in Object Explorer or Job Activity Monitor. Only the same job on this connection follows. */
  jobChanged(connectionId: string, jobId: string, name: string, newName?: string): void {
    const key = jobId.toLowerCase()
    for (const state of Object.values(this.getSnapshot().documents)) {
      const { id, target } = state
      if (target.kind !== 'agentJob' || this.connectionOf(id) !== connectionId || !this.live(id)) continue
      const pending = this.changedJobs.get(id)
      const known = state.model?.job?.jobId.toLowerCase() ?? this.expectedJobs.get(id) ?? pending?.jobId
      if (known ? known !== key : target.name !== name) continue
      this.changedJobs.set(id, { connectionId, jobId: key, name: newName ?? pending?.name ?? target.name ?? name })
      this.refreshChangedJob(id)
    }
  }

  private refreshChangedJob(id: string): void {
    const changed = this.changedJobs.get(id), state = this.get(id)
    if (!changed || !state || this.disposed || state.phase === 'loading' || state.phase === 'saving' || state.copying) return
    this.changedJobs.delete(id)
    if (!this.live(id) || this.connectionOf(id) !== changed.connectionId || state.model?.job && state.model.job.jobId.toLowerCase() !== changed.jobId) return
    this.clearPreviewTimer(id)
    const preview = this.previews.get(id)
    if (preview) { this.previews.delete(id); this.cancel([preview]) }
    const dirty = !!state.model?.job && !!state.draft && (state.changes > 0 || !!state.stale || this.options.documents.get(id)?.dirty)
    this.patch(id, {
      target: { kind: 'agentJob', name: changed.name }, phase: 'loading', error: undefined, stale: undefined, reloadAsked: undefined,
      script: { state: 'idle', message: noScriptNotice }, scriptRevision: undefined, pendingProdConfirm: undefined
    })
    this.options.documents.update(id, { name: agentJobTabName(changed.name) })
    if (dirty) void this.compare(id, fallback('STALE', jobDocumentText.changed), false, true)
    else void this.describe(id, undefined, false, undefined, changed.jobId)
  }

  canReload(id: string): boolean {
    const state = this.get(id)
    // Create several's table and its rows' editors are not a job msdb has: a read would start them over as a blank New Job.
    return !!state && this.live(id) && state.phase !== 'saving' && state.phase !== 'loading' && !state.copying && !state.several && !state.row
  }
  /** Reload: the job read again. Unsaved changes would go with it, so then the document asks first. */
  reload(id: string): void {
    if (!this.canReload(id)) return
    if (this.options.documents.get(id)?.dirty) { this.show(id); this.patch(id, { reloadAsked: true }); return }
    this.confirmReload(id)
  }
  /** The question's Discard and Reload: the draft's changes go. */
  confirmReload(id: string): void {
    if (!this.canReload(id)) return
    this.feedback.clear(id)
    this.discarding.add(id)
    this.patch(id, { phase: 'loading', error: undefined, stale: undefined, reloadAsked: undefined })
    void this.describe(id)
  }
  cancelReload(id: string): void { this.patch(id, { reloadAsked: undefined }) }
  /** With `kept` (a reopened document's first read, AG-6g), the user's draft is put on the job as read now rather than replaced. */
  private async describe(id: string, notice?: string, followed = false, kept?: { readonly model: AgentJobDocumentModel; readonly draft: AgentJobDraft }, changedId?: string): Promise<void> {
    const state = this.get(id), connectionId = this.connectionOf(id)
    if (!state || !connectionId) return
    const requestId = this.begin(id, 'describe')
    const completed = this.options.starts.completions(connectionId)
    const result = await this.call(() => this.options.api.describeObject({ connectionId, requestId, dialog: 'agentJob', target: state.target }))
    if (!this.end(id, requestId)) return
    const model = result.ok ? result.value.agentJobDocument : undefined
    // Explorer can identify a job while the first describe is still pending. Its old name may already be reused.
    const expected = this.expectedJobs.get(id) ?? changedId ?? this.changedJobs.get(id)?.jobId
    const failure = !result.ok ? fallback('SQL_ERROR', result.error) : result.value.error ??
      (expected && model?.job?.jobId.toLowerCase() !== expected ? fallback('NOT_FOUND', 'The requested job is no longer listed under this name.') : undefined)
    if (failure?.code === 'NOT_FOUND' && !followed && await this.followRename(id)) return this.describe(id, notice, true, kept, changedId)
    const current = this.get(id)
    if (!current) return
    const discarded = this.discarding.delete(id)
    if (failure || !model) {
      this.pendingSteps.delete(id)
      const shown = changedId && failure?.code === 'NOT_FOUND' ? fallback('NOT_FOUND', jobDocumentText.missing) : failure ?? fallback('NOT_FOUND', jobDocumentText.readFailed)
      this.patch(id, { phase: current.model ? 'ready' : 'loadFailed', ...current.like ? { like: undefined, copying: undefined } : {}, ...current.promotePending ? { promotePending: undefined, copying: undefined } : {}, error: notice || kept ? { ...shown, message: `${kept ? keptAgentText.rereadFailed('job') : jobDocumentText.savedUnread} ${shown.message}` } : shown })
      return
    }
    if (model.job?.lastRun) completed?.(model.job.jobId, model.job.lastRun, current.live?.running)
    if (kept) { this.pendingSteps.delete(id); this.restoreOn(id, kept, model); return }
    const create = !model.job
    const like = create ? current.like : undefined
    const promotePending = current.promotePending && (current.promotePending.mode === 'update' ? !create : create) ? current.promotePending : undefined
    const wantedStep = this.pendingSteps.get(id)
    if (wantedStep !== undefined) this.pendingSteps.delete(id)
    const matchedStep = wantedStep === undefined ? undefined : model.steps.find(step => step.name === wantedStep) ?? model.steps.find(step => step.name.toLowerCase() === wantedStep.toLowerCase())
    // A read that replaces the draft (Reload, a save) ends a reopened document's wait for its first read too.
    this.rereadOn.delete(id)
    this.patch(id, {
      phase: create ? 'choosing' : 'ready', restored: undefined, unread: undefined, lastSeen: undefined, model, draft: create ? undefined : initialAgentJobDraft(model), revision: current.revision + 1, changes: 0, seen: undefined, error: undefined, stale: undefined,
      script: { state: 'idle', message: noScriptNotice }, scriptRevision: undefined, deletion: undefined, clearedText: undefined, parse: undefined, stepFile: undefined,
      ...matchedStep ? pickStep(`s${matchedStep.id}`) : { step: this.stepFollowing(current, model.steps.map(step => ({ key: `s${step.id}`, name: step.name, from: step.id })), discarded) },
      // The shared schedules and their jobs are read again when the section next asks: a save may have changed them.
      ...this.restartScheduleReads(id), scheduleSelected: undefined,
      // A read starts the document over: a copy's source and its Replace and Compare go with the draft (AG-6e).
      source: undefined, replace: undefined, like: undefined, promote: undefined, promotePending: undefined, promoteSsis: undefined, promoteSsisConnectionId: undefined, pendingProdConfirm: undefined,
      ...current.frame.section === jobCopySection ? { frame: { ...current.frame, section: jobSections[0]!.id } } : {}
    })
    if (notice) this.feedback.say(id, namedNotice(this.noticeName(id), notice))
    this.options.documents.setDirty(id, false)
    if (promotePending) void this.startPromote(id, promotePending)
    else if (like) void this.startCopy(id, like)
    if (model.job) this.follow(id, model.job.jobId)
    this.schedulePreview(id, 0)
  }

  /** A job the document read is not found by its name: finds it by its id among the jobs msdb lists (New Job's describe) and, when another
   *  name has it, points the document and its tab there. False when the job is gone, or the read failed or was overtaken. */
  private async followRename(id: string): Promise<boolean> {
    const state = this.get(id), connectionId = this.connectionOf(id), jobId = state?.model?.job?.jobId ?? this.expectedJobs.get(id)
    if (!state || !connectionId || !jobId) return false
    const requestId = this.begin(id, 'describe')
    const result = await this.call(() => this.options.api.describeObject({ connectionId, requestId, dialog: 'agentJob', target: { kind: 'agent' } }))
    if (!this.end(id, requestId) || !result.ok || result.value.error) return false
    const listed = result.value.agentJobDocument
    const index = listed?.jobIds?.findIndex(item => item.toLowerCase() === jobId.toLowerCase()) ?? -1
    const name = index >= 0 ? listed?.jobs?.[index] : undefined
    if (name === undefined || (state.target.kind === 'agentJob' && state.target.name === name)) return false
    this.patch(id, { target: { kind: 'agentJob', name } })
    this.options.documents.update(id, { name: agentJobTabName(name) })
    return true
  }

  // --- Save ----------------------------------------------------------------------------------------------------------

  canSave(id: string): boolean {
    const state = this.get(id)
    if (!state?.model || !state.draft || !this.canEdit(id) || !this.live(id)) return false
    if (state.several || this.rowLinked(id)) return false
    return !state.rebasing && (!state.model.job || state.changes > 0) && agentJobSavable(this.problems(id))
  }
  save(id: string): Promise<boolean> {
    return this.saveInternal(id, false)
  }
  private saveInternal(id: string, confirmedProduction: boolean): Promise<boolean> {
    const running = this.saving.get(id)
    if (running) return running
    const state = this.get(id)
    if (state?.promote && !confirmedProduction && this.canSave(id) && this.isProductionDestination(id)) {
      this.show(id)
      this.patch(id, { pendingProdConfirm: true })
      return Promise.resolve(false)
    }
    this.show(id)
    const promise = this.runSave(id).catch(failure => { onUnexpectedError(failure); return false }).finally(() => this.saving.delete(id))
    this.saving.set(id, promise)
    return promise
  }
  private request(state: JobDocumentState): Omit<Extract<ActionRequest, { action: 'agentJob' }>, 'connectionId' | 'requestId'> | undefined {
    if (!state.model || !state.draft) return undefined
    const save = agentJobSave(state.model, state.draft)
    if (!save) return undefined
    const job = state.model.job
    return job ? { action: 'agentJob', target: { kind: 'agentJob', name: state.target.name ?? job.name }, agentIdentity: { jobId: job.jobId }, agentJob: save } : { action: 'agentJob', target: { kind: 'agent' }, agentJob: save }
  }
  private async runSave(id: string): Promise<boolean> {
    const state = this.get(id)
    if (!state?.model || !state.draft) return false
    if ((state.model.job || state.unread) && state.changes === 0) return true
    if (!this.live(id)) { this.patch(id, { error: fallback('CONNECTION_LOST', jobDocumentText.disconnected) }); return false }
    if (!this.canSave(id)) { this.patch(id, { seen: { ...state.seen, saveTried: true } }); return false }
    const built = this.request(state)
    if (!built) return true
    const connectionId = this.connectionOf(id)!
    const requestId = this.begin(id, 'save'), request = this.requests.get(id)
    this.patch(id, { phase: 'saving', error: undefined })
    const result = await this.call(() => this.options.api.executeObjectAction({ ...built, connectionId, requestId }))
    if (this.requests.get(id)?.id === requestId) this.requests.delete(id)
    if (this.disposed || !this.get(id) || request?.dropped) return false
    if (this.connectionOf(id) !== connectionId || !this.live(id)) { this.patch(id, { phase: 'ready', error: fallback('CONNECTION_LOST', jobDocumentText.lost) }); return false }
    const value: ActionExecuteResult | undefined = result.ok ? result.value : undefined
    if (value && !value.error) {
      const created = !state.model.job
      // The name as msdb keeps it: the save trims it, as sp_add_job and sp_update_job do.
      const target: ObjectRef = { kind: 'agentJob', name: built.agentJob.name ?? state.model.job?.name ?? state.draft.name.trim() }
      this.patch(id, { phase: 'loading', restored: undefined, unread: true, target, changes: 0, deletion: undefined, clearedText: undefined, ...created ? { created } : {} })
      this.options.documents.setDirty(id, false)
      this.options.documents.update(id, { name: agentJobTabName(target.name) })
      await this.describe(id, created ? jobDocumentText.created : jobDocumentText.saved)
      return true
    }
    // STALE, or NOT_FOUND (the job is not under the name it was read by: renamed or deleted since): the compare re-reads it, following a
    // rename by its id, and keeps the draft either way.
    if (value?.error?.code === 'STALE' || (value?.error?.code === 'NOT_FOUND' && !value.error.field && state.model.job)) { await this.compare(id, value.error); return false }
    // One transaction: a refusal rolled every call back, so the job is as it was read.
    if (value?.error) { this.patch(id, { phase: 'ready', error: value.error }); return false }
    const lost = !result.ok && (result.code === 'BACKEND_LOST' || result.code === 'CONNECTION_LOST')
    this.patch(id, { phase: 'ready', error: lost ? fallback('CONNECTION_LOST', !result.ok && result.code === 'BACKEND_LOST' ? jobDocumentText.backendLost : jobDocumentText.lost) : fallback('SQL_ERROR', result.ok ? 'The job could not be saved.' : result.error) })
    return false
  }
  /** STALE: the job as it is now, and the compare of what each side changed since the document opened. */
  private async compare(id: string, refusal: ActionError, followed = false, externalChange = false): Promise<void> {
    const state = this.get(id), connectionId = this.connectionOf(id)
    if (!state?.model || !state.draft || !connectionId) return
    // A new job has no version of its own: only an attached schedule's guard can refuse it. Its pick is read again and moved onto the
    // schedules as they are now (Reload would discard the new job), so the next Save names their versions. The message, set once that
    // read lands, says what moved or why nothing did; it names no field, so moving the picks does not clear it.
    if (!state.model.job) {
      this.feedback.hold(id)
      this.patch(id, { phase: 'ready', error: { code: refusal.code, retryable: refusal.retryable, message: refusal.message }, ...this.restartScheduleReads(id) })
      if (this.ensureShared(id, true, refusal)) { if (this.get(id)?.shared?.state === 'loading') this.patch(id, { rebasing: true }) }
      else {
        this.patch(id, { error: { code: refusal.code, retryable: refusal.retryable, message: jobDocumentText.pickedUnread(jobDocumentText.closed) } })
        this.feedback.release(id)
      }
      return
    }
    const requestId = this.begin(id, 'describe')
    const result = await this.call(() => this.options.api.describeObject({ connectionId, requestId, dialog: 'agentJob', target: state.target }))
    if (!this.end(id, requestId)) return
    // Renamed elsewhere: the compare reads the job under its new name and lists Name as the server's change.
    if (result.ok && result.value.error?.code === 'NOT_FOUND' && !followed && await this.followRename(id)) return this.compare(id, refusal, true, externalChange)
    const current = result.ok && !result.value.error ? result.value.agentJobDocument : undefined
    const latest = this.get(id)
    if (!latest) return
    // Deleted and created again under the same name: not the job the draft edits, so no compare; Reload reads the new one.
    const replaced = !!current?.job && !!latest.model?.job && current.job.jobId.toLowerCase() !== latest.model.job.jobId.toLowerCase()
    if (!current?.job || !latest.model || !latest.draft || replaced) {
      // The job is gone (or unreadable) since: the refusal says so; the draft stays for a Reload.
      const error = replaced ? fallback('NOT_FOUND', jobDocumentText.replaced) : result.ok && result.value.error ? result.value.error : refusal
      this.patch(id, { phase: 'ready', error: externalChange && error.code === 'NOT_FOUND' ? fallback('NOT_FOUND', jobDocumentText.missing) : error })
      return
    }
    this.patch(id, { phase: 'ready', restored: undefined, error: refusal, stale: { current, rows: agentJobCompare(latest.model, current, latest.draft), keepServer: [], ...externalChange ? { notice: refusal.message } : {} } })
  }
  /** A conflict's choice: the server's value, or the user's (the default). */
  chooseServer(id: string, field: AgentJobField, server: boolean): void {
    const stale = this.get(id)?.stale
    if (!stale) return
    const keep = new Set(stale.keepServer)
    if (server) keep.add(field)
    else keep.delete(field)
    this.patch(id, { stale: { ...stale, keepServer: [...keep] } })
  }
  /** Reload and keep my changes: the job as read now with the user's edits on top (conflicts as chosen); Save is still the user's. */
  reloadKeep(id: string): void {
    const state = this.get(id)
    if (!state?.stale || !state.model || !state.draft) return
    const { current, keepServer } = state.stale
    const draft = rebaseAgentJobDraft(state.model, current, state.draft, new Set(keepServer))
    const promote = state.promote
      ? remapPromoteAfterRebase(state.promote, state.model.steps, current.steps, state.draft.steps.steps, draft.steps.steps)
      : undefined
    // A pending delete's Undo would bring its step back with the id it was read under, which another session may since have changed.
    this.patch(id, { model: current, draft, stale: undefined, error: undefined, revision: state.revision + 1, edits: state.edits + 1, deletion: undefined, clearedText: undefined, parse: undefined, stepFile: undefined,
      ...(state.promote ? { promote } : {}),
      step: this.stepFollowing(state, draft.steps.steps, keepServer.includes('steps')), ...this.restartScheduleReads(id) })
    this.afterDraft(id)
    if (promote) void this.verifyPromoteSsis(id).catch(onUnexpectedError)
    // Picked schedules take their guards from the shared schedules as read now, as the job's own schedules just did; Save waits for it.
    if (this.ensureShared(id, true) && this.get(id)?.shared?.state === 'loading') this.patch(id, { rebasing: true })
  }
  /** Discard mine and reload: the job as read now. */
  reloadDiscard(id: string): void {
    const state = this.get(id)
    if (!state?.stale) return
    const { current } = state.stale
    const draft = initialAgentJobDraft(current)
    this.feedback.clear(id)
    this.patch(id, { model: current, draft, stale: undefined, error: undefined, revision: state.revision + 1, edits: state.edits + 1, deletion: undefined, clearedText: undefined, parse: undefined, stepFile: undefined,
      source: undefined, replace: undefined, like: undefined, promote: undefined, promotePending: undefined, promoteSsis: undefined, promoteSsisConnectionId: undefined, pendingProdConfirm: undefined,
      ...state.frame.section === jobCopySection ? { frame: { ...state.frame, section: jobSections[0]!.id } } : {},
      step: this.stepFollowing(state, draft.steps.steps, true), ...this.restartScheduleReads(id) })
    this.afterDraft(id)
  }

  // --- Start, Start at step, Stop --------------------------------------------------------------------------------------

  canStart(id: string): boolean {
    const state = this.get(id)
    return !!state?.model?.job && this.live(id) && !state.verb && !state.live?.running && state.phase !== 'loading' && state.phase !== 'loadFailed'
  }
  canStop(id: string): boolean {
    const state = this.get(id)
    return !!state?.model?.job && this.live(id) && !state.verb && !!state.live?.running
  }
  /** Start (from the job's Start step), or once at `stepName` (sp_start_job @step_name; the Start step is not changed). */
  async start(id: string, stepName?: string): Promise<void> {
    if (!this.canStart(id)) return
    await this.verb(id, 'starting', connectionId => {
      const state = this.get(id)!, job = state.model!.job!
      const request = { action: 'startJob', connectionId, requestId: this.newId(), target: { kind: 'agentJob', name: state.target.name ?? job.name }, agentIdentity: { jobId: job.jobId }, ...stepName ? { stepName } : {} } as const
      return this.options.starts.start(request, job.lastRun)
    }, jobDocumentText.started)
  }
  async stop(id: string): Promise<void> {
    if (!this.canStop(id)) return
    await this.verb(id, 'stopping', connectionId => {
      const state = this.get(id)!, job = state.model!.job!
      return this.options.api.executeObjectAction({ action: 'stopJob', connectionId, requestId: this.newId(), target: { kind: 'agentJob', name: state.target.name ?? job.name }, agentIdentity: { jobId: job.jobId } })
    }, jobDocumentText.stopped)
  }
  private async verb(id: string, verb: 'starting' | 'stopping', send: (connectionId: string) => Promise<SingleStart>, done: string): Promise<void> {
    const connectionId = this.connectionOf(id)
    if (!connectionId) return
    const binding = agentBinding(this.options.connections, connectionId), jobId = this.get(id)?.model?.job?.jobId
    if (!binding || !jobId) return
    const current = () => this.verbs.get(id) === current && binding.current() && this.connectionOf(id) === connectionId && this.get(id)?.model?.job?.jobId === jobId
    this.verbs.set(id, current)
    this.patch(id, { verb, ...this.get(id)?.error?.field ? {} : { error: undefined } })
    if (!current()) return
    const result: SingleStart = await this.call(() => send(connectionId))
    if (this.disposed || this.verbs.get(id) !== current) return
    const owns = current()
    this.verbs.delete(id)
    if (!owns) { this.patch(id, { verb: undefined }); return }
    const failure = !result.ok ? fallback('SQL_ERROR', result.error) : result.value.error
    // A start that already has its own notification, with the way to its activity, is not said a second time.
    const error = failure?.code === 'NOT_FOUND' && !failure.field ? { ...failure, message: jobDocumentText.missing } : failure
    this.patch(id, { verb: undefined, ...error && !result.announced ? { error } : {} })
    if (failure) return
    if (!result.announced) this.feedback.say(id, namedNotice(this.noticeName(id), done), 'info')
    this.views.get(id)?.handle.refresh()
  }
  /** The steps Start at step offers, in order. */
  steps(id: string) { return this.get(id)?.model?.steps ?? [] }

  // --- The header's live state ---------------------------------------------------------------------------------------

  private follow(id: string, jobId: string): void {
    const live = this.options.live
    const current = this.views.get(id)
    if (!live) return
    if (current?.jobId === jobId.toLowerCase()) {
      // The same job read again (Reload, a save): History looks once more for a duration it has not found.
      if (!this.lastRunRead(this.get(id))) this.readLastRun(id, jobId)
      return
    }
    current?.stop()
    this.views.delete(id)
    const connectionId = this.connectionOf(id)
    if (!connectionId) return
    let ended = false
    const owner = {
      key: 'agent-job:' + id, visible: () => this.options.documents.getSnapshot().activeId === id,
      connectionId: () => this.live(id) ? this.connectionOf(id) : undefined, closed: () => ended,
      subscribe: (listener: () => void) => { const a = this.options.connections.subscribe(listener), b = this.options.documents.subscribe(listener); return () => { a(); b() } }
    }
    const handle = live.open({ connectionId, source: agentJobsSource, args: { watch: [jobId] }, probes: [{ probe: agentWatchedProbe, intervalMs: liveProbes[agentWatchedProbe].intervalMs.default }] }, owner)
    const ticks = handle.onTick(({ tick }) => {
      const watched = tick.samples.find(sample => sample.probe === agentWatchedProbe && sample.metrics)
      if (!watched) return
      const slot = watchedSlot(watched.metrics!, 0), now = watchedServerNow(watched.metrics!)
      const current = owner.connectionId()
      if (current && !ended) {
        // Establish a running job's baseline before the clock can qualify an earlier list or history read.
        if (slot?.lastRun || slot?.started) this.options.starts.completions(current)?.(jobId, slot.lastRun ?? 0, slot.status !== 4, slot.started)
        if (now !== undefined) this.options.starts.serverClock(current, now)
      }
      const next = jobLive(slot, now)
      const state = this.get(id)
      if (!state || JSON.stringify(next) === JSON.stringify(state.live)) return
      // The server clock alone moves every sample: it redraws the document only while History shows its elapsed time.
      const moved = JSON.stringify({ ...next, now: undefined }) !== JSON.stringify({ ...state.live, now: undefined })
      if (!moved && !this.historyShows(id)) return
      // Live run turns on when the job starts (remembering the overlay before it) and goes back to that one when the run ends.
      const started = !!next?.running && !state.live?.running, stopped = !next?.running && !!state.live?.running
      // The header names the run that ended (or ran whole between two samples) at once; History reads its duration. The first sample (as the job
      // opens, after a reconnect) can name a run that ended unseen.
      const unread = !!next && !next.gone && (state.live ? !next.running && (stopped || next.lastRun !== state.live.lastRun) : !this.lastRunRead({ ...state, live: next }))
      this.patch(id, {
        live: next,
        ...started && state.flowOverlay !== 'live' ? { flowOverlay: 'live' as const, flowBefore: state.flowOverlay === 'last' ? 'last' as const : undefined } : {},
        ...stopped && state.flowOverlay === 'live' ? { flowOverlay: state.flowBefore, flowBefore: undefined } : {}
      })
      if (unread) this.readLastRun(id, jobId)
      // A step ended or the run did: History, while it shows, reads it now rather than at its next sample (event-driven, not a timer); hidden, it
      // stays paused and samples afresh when it shows again.
      if (moved && this.historyShows(id) && (next?.step !== state.live?.step || next?.running !== state.live?.running)) this.history.refresh(id)
    })
    this.views.set(id, { jobId: jobId.toLowerCase(), handle, stop: () => { ended = true; ticks.dispose(); handle.dispose() } })
    // The header and Vitals name the last run's duration and the job's usual time, which only History reads: it reads them as the job opens, then
    // waits until its tab shows.
    if (this.get(id)?.model?.job?.lastRun) this.readLastRun(id, jobId)
  }
  /** Nothing is left for History to find for the header: the last run's duration is read, or the job has not run. */
  private lastRunRead(state: JobDocumentState | undefined): boolean {
    if (!state) return true
    const last = jobLastRun(state)
    return !last.started || jobLastRunDuration(last, this.history.get(state.id)) !== undefined
  }
  /** History reads the last run for the header, though its tab is closed; a job that had no run when it opened has no view of it before. */
  private readLastRun(id: string, jobId: string): void {
    this.patch(id, { lastRunReads: lastRunSamples })
    this.history.attach(id, jobId)
  }

  /** History took a sample while the header waited for the last run's duration: the wait ends with that run, or after a few samples. */
  private lastRunSampled(id: string): void {
    const state = this.get(id)
    if (!state?.lastRunReads) return
    this.patch(id, { lastRunReads: this.lastRunRead(state) || state.lastRunReads === 1 ? undefined : state.lastRunReads - 1 })
  }

  // --- Script ----------------------------------------------------------------------------------------------------------

  scriptBlocked(id: string): string | undefined {
    const state = this.get(id)
    if (!state?.draft || !this.connectionOf(id)) return noScriptNotice
    const problems = this.problems(id)
    if (!agentJobSavable(problems)) return problems.find(problem => problem.severity === 'error')?.message ?? noScriptNotice
    if (!this.request(state)) return noScriptNotice
    if (!this.live(id)) return jobDocumentText.disconnected
    return undefined
  }
  async deliver(id: string, destination: ScriptDestination): Promise<void> {
    const state = this.get(id), connectionId = this.connectionOf(id)
    if (!state || !connectionId) return
    let text = this.currentScript(id)
    if (text === undefined) { this.clearPreviewTimer(id); text = await this.preview(id) }
    const current = this.get(id)
    if (!current || this.disposed) return
    if (text === undefined) {
      const script = current.script
      this.patch(id, { scriptNotice: script.state === 'failed' ? script.error.message : script.state === 'idle' ? script.message : 'No script was produced.' })
      return
    }
    try {
      const name = current.draft?.name || 'New Job'
      const notice = await deliverScript({ destination, text, database: current.scriptDatabase ?? 'msdb', connectionId, fileName: `${name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 100)}.sql` }, this.options)
      this.patch(id, { scriptNotice: notice })
    } catch (failure) { this.patch(id, { scriptNotice: failure instanceof Error ? failure.message : 'The script could not be delivered.' }) }
  }
  private schedulePreview(id: string, delay = previewDelayMs): void {
    const state = this.get(id)
    if (!state?.frame.scriptOpen || state.scriptRevision === state.revision && state.script.state !== 'failed') return
    this.clearPreviewTimer(id)
    this.previewTimers.set(id, this.timers.setTimeout(() => { this.previewTimers.delete(id); void this.preview(id) }, delay))
  }
  private clearPreviewTimer(id: string): void {
    const pending = this.previewTimers.get(id)
    if (pending !== undefined) this.timers.clearTimeout(pending)
    this.previewTimers.delete(id)
  }
  private currentScript(id: string): string | undefined {
    const state = this.get(id)
    return state?.script.state === 'ready' && state.scriptRevision === state.revision ? state.script.text : undefined
  }
  private async preview(id: string): Promise<string | undefined> {
    const state = this.get(id), connectionId = this.connectionOf(id)
    if (!state || !connectionId) return undefined
    const revision = state.revision
    // A blocked preview also supersedes any script still on its way.
    const previous = this.previews.get(id)
    if (previous) { this.previews.delete(id); this.cancel([previous]) }
    const problem = scriptProblem(this.problems(id), state.seen)
    const built = state.draft && problem === undefined ? this.request(state) : undefined
    if (!built) { this.patch(id, { script: { state: 'idle', message: problem ?? noScriptNotice }, scriptRevision: revision }); return undefined }
    if (!this.live(id)) { this.patch(id, { script: { state: 'failed', error: { message: jobDocumentText.disconnected, code: 'CONNECTION_LOST' } }, scriptRevision: revision }); return undefined }
    const requestId = this.newId()
    this.previews.set(id, requestId)
    this.patch(id, { script: { state: 'loading' } })
    const result = await this.call(() => this.options.api.scriptObjectAction({ ...built, connectionId, requestId }))
    if (this.previews.get(id) !== requestId) return undefined
    this.previews.delete(id)
    if (this.disposed || !this.get(id) || this.connectionOf(id) !== connectionId) return undefined
    const failure = !result.ok ? { message: result.error, ...result.code ? { code: result.code } : {} } : result.value.error ? { message: result.value.error.message, code: result.value.error.code } : undefined
    const text = result.ok ? result.value.text : undefined
    if (failure || text === undefined) { this.patch(id, { script: { state: 'failed', error: failure ?? { message: 'No script was produced.' } }, scriptRevision: revision }); return undefined }
    this.patch(id, { script: { state: 'ready', text }, scriptRevision: revision, scriptDatabase: result.ok ? result.value.database : undefined })
    if (this.get(id)?.revision !== revision) this.schedulePreview(id)
    return text
  }

  // --- CustomDocumentProvider ----------------------------------------------------------------------------------------

  canClose(id: string): string | undefined {
    const state = this.get(id)
    return state?.phase === 'saving' ? jobDocumentText.saving : state?.several?.phase === 'creating' || state?.several?.enabling ? createSeveralText.busy : undefined
  }

  // --- Hot exit and AutoRecover (AG-6g) --------------------------------------------------------------------------------

  /** The job's unsaved state: the target, the read the draft began from and the draft. Nothing without a draft (New Job's start panel). */
  keep(id: string): string | undefined {
    const state = this.get(id)
    // A Create several table is not kept (its rows are not a job's draft): the close asks, as for other custom tabs.
    if (!state?.model || !state.draft || state.several) return undefined
    return encodeKeptState({ version: 1, kind: 'agentJob', target: state.target, server: state.server, ...state.login ? { login: state.login } : {}, model: state.model, draft: state.draft })
  }
  /** A kept job reopened disconnected on its target; it reads the job again once the target connects. */
  reopenKept(kept: KeptCustomDocument): QueryDocument {
    if (this.disposed) throw new Error('The job document is not available.')
    const value = decodeKeptState(kept.state, 'agentJob')
    const model = value?.model as unknown as AgentJobDocumentModel | undefined
    const draft = value?.draft as AgentJobDraft | undefined
    if (!value || !model || !draft || !Array.isArray(model.steps) || !sameShape(initialAgentJobDraft(model), draft) || !Array.isArray(draft.steps?.steps) || !Array.isArray(draft.schedules)) throw new Error(keptAgentText.unreadable(kept.name))
    if (!this.options.documents.openKeptCustom) throw new Error(keptAgentText.unreadable(kept.name))
    const live = liveConnectionOn(this.options.connections, this.options.targetIdOf, kept.targetId)
    const server = live ? (live.displayName || live.server) : value.server
    const login = live ? live.login : value.login
    const document = this.options.documents.openKeptCustom('agentJob', agentJobTabName(value.target.kind === 'agentJob' ? value.target.name : undefined), kept.database ?? 'msdb', kept.targetId, kept.replaceId)
    if (kept.targetId) this.targetBindings.bindTarget(document.id, kept.targetId)
    this.put({
      id: document.id, target: value.target, server, ...login ? { login } : {}, phase: 'ready', model, draft, revision: 1, edits: 0, changes: 0, restored: true,
      frame: initialFrameState(jobSections), script: { state: 'idle', message: noScriptNotice }
    })
    this.afterDraft(document.id)
    this.options.documents.setDirty(document.id, true)
    if (live) this.options.documents.update(document.id, { connectionId: live.id })
    return document
  }
  attachesOnReconnect(id: string): boolean { return !!this.get(id)?.restored }
  /** Reopened documents whose target is now connected read their job again, keeping the draft. */
  private readRestored(): void {
    for (const state of Object.values(this.getSnapshot().documents)) {
      const connectionId = this.connectionOf(state.id)
      if (!state.restored || !state.model || !state.draft || !connectionId || this.requests.has(state.id)) continue
      if (!this.live(state.id)) { this.rereadOn.delete(state.id); continue }
      if (this.rereadOn.get(state.id) === connectionId) continue
      this.rereadOn.set(state.id, connectionId)
      const kept = { model: state.model, draft: state.draft }
      this.patch(state.id, { phase: 'loading', restored: undefined, error: undefined })
      void this.describe(state.id, undefined, false, kept).finally(() => {
        // A read that did not land (the connection lost, or a refusal or failure while connected) leaves the document as kept, and says so,
        // until the next connection reads again. Save stays: the draft carries last session's version, so it cannot pass over a change.
        const after = this.get(state.id)
        const asKept = !!after && after.model === kept.model && !after.stale
        if (asKept) this.patch(state.id, { restored: true, ...after.phase === 'loading' ? { phase: 'ready' as const } : {} })
        if (!asKept || !this.live(state.id)) this.rereadOn.delete(state.id)
      })
    }
  }
  /** The kept draft on the job as read now: a job changed since opens the compare (Reload and keep my changes, or discard them). */
  private restoreOn(id: string, kept: { readonly model: AgentJobDocumentModel; readonly draft: AgentJobDraft }, now: AgentJobDocumentModel): void {
    const current = this.get(id)
    if (!current) return
    const opened = kept.model.job, read = now.job
    const changed = !!opened && !!read && (opened.version !== read.version || opened.modified !== read.modified)
    if (changed) {
      this.patch(id, { phase: 'ready', model: kept.model, draft: kept.draft, stale: { current: now, rows: agentJobCompare(kept.model, now, kept.draft), keepServer: [], notice: keptAgentText.jobChanged }, error: fallback('STALE', keptAgentText.jobChanged), revision: current.revision + 1 })
    } else {
      const draft = rebaseAgentJobDraft(kept.model, now, kept.draft)
      this.patch(id, { phase: 'ready', model: now, draft, error: undefined, revision: current.revision + 1, step: this.stepFollowing(current, draft.steps.steps), ...this.restartScheduleReads(id) })
    }
    if (!changed) this.feedback.say(id, namedNotice(this.noticeName(id), read ? keptAgentText.reread('job') : keptAgentText.newDraft('job')), 'info')
    this.afterDraft(id)
    if (now.job) this.follow(id, now.job.jobId)
  }
  revision(id: string): number { return this.get(id)?.edits ?? 0 }
  focus(id: string, part?: JobDocumentPart): void { this.options.focus?.(id, part) }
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
    if (state.server !== server || state.login !== connection.login)
      this.patch(id, { server, login: connection.login })
    return true
  }
  closed(id: string): void {
    this.feedback.clear(id)
    this.options.notices?.dismissByKey(stepDeletionToastKey(id), { silent: true })
    this.options.notices?.dismissByKey(stepTextToastKey(id), { silent: true })
    this.rereadOn.delete(id)
    this.expectedJobs.delete(id)
    this.changedJobs.delete(id)
    this.verbs.delete(id)
    this.pendingSteps.delete(id)
    this.discarding.delete(id)
    this.preflightMemo.delete(id)
    this.restartScheduleReads(id)
    this.scheduleReads.delete(id)
    this.scheduleGenerations.delete(id)
    this.targetBindings.forget(id)
    this.enableAborts.get(id)?.abort()
    this.enableAborts.delete(id)
    const request = this.requests.get(id), preview = this.previews.get(id)
    this.cancel([request?.id, preview].filter((value): value is string => !!value))
    this.requests.delete(id)
    this.previews.delete(id)
    this.clearPreviewTimer(id)
    this.history.closed(id)
    disposeStepModels(id)
    this.contexts.delete(id)
    this.views.get(id)?.stop()
    this.views.delete(id)
    this.publish({ documents: Object.fromEntries(Object.entries(this.getSnapshot().documents).filter(([key]) => key !== id)) })
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const controller of this.enableAborts.values()) controller.abort()
    this.enableAborts.clear()
    this.targetBindings.clear()
    this.cancel([...this.requests.values()].map(request => request.id).concat([...this.previews.values()]))
    for (const timer of this.previewTimers.values()) this.timers.clearTimeout(timer)
    for (const view of this.views.values()) view.stop()
    this.views.clear()
    // The step editors' models live for their document's life, outside the service: documents still open go with it.
    for (const id of Object.keys(this.getSnapshot().documents)) disposeStepModels(id)
    this.history.dispose()
    this.requests.clear()
    this.previews.clear()
    this.previewTimers.clear()
    this.pendingSteps.clear()
    this.changedJobs.clear()
    this.discarding.clear()
    this.preflightMemo.clear()
    this.registration.dispose()
    this.unsubscribe.forEach(unsubscribe => unsubscribe())
    this.clearListeners()
  }

  // --- The Schedules section (AG-6c) ----------------------------------------------------------------------------------

  /** The server's clock as the describe read it (the local clock before any read). */
  now(id: string): AgentMoment {
    const read = this.get(id)?.model?.now
    const moment = read ? momentOfText(read) : undefined
    if (moment) return moment
    const date = new Date()
    return { date: date.getFullYear() * 10_000 + (date.getMonth() + 1) * 100 + date.getDate(), time: date.getHours() * 10_000 + date.getMinutes() * 100 + date.getSeconds() }
  }
  /** Whether the login may change a schedule (its owner, or sysadmin) and Varia read the version a guarded save names. */
  canChangeSchedule(id: string, record: AgentScheduleRecord | undefined): boolean {
    const model = this.get(id)?.model
    if (!model || !record) return true
    return record.version !== undefined && !!record.modified && (model.sysadmin || ownsSchedule(record, model.login))
  }
  /** The record an entry was read as: the job's schedule, or a picked one as the pick read it; undefined for a new one. */
  scheduleRecord(id: string, entry: JobScheduleEntry): AgentScheduleRecord | undefined {
    if (entry.id === undefined) return undefined
    return entry.attached ? entry.base : this.get(id)?.model?.schedules?.find(record => record.id === entry.id)
  }
  /** Going to another schedule leaves the shown one's Name, whether or not the focus was ever in it: its row then says why Save waits. */
  private leaveSchedule(id: string): void {
    const key = this.get(id)?.scheduleSelected
    if (key) this.leaveField(id, scheduleNameField(key))
  }
  selectSchedule(id: string, key: string | undefined): void {
    const state = this.get(id)
    if (!state || state.scheduleSelected === key) return
    this.leaveSchedule(id)
    this.patch(id, { scheduleSelected: key })
    const picked = key?.startsWith('pick:') ? Number(key.slice(5)) : undefined
    if (picked) this.ensureScheduleJobs(id, picked)
  }
  setScheduleSearch(id: string, text: string): void {
    if (!this.get(id)) return
    this.patch(id, { scheduleSearch: text })
    this.ensureShared(id)
  }
  /** The shared schedules, read once per open (a save and Reload read them again). `rebase` (Reload and keep my changes) moves picked
   *  schedules onto what this read finds. */
  ensureShared(id: string, rebase = false, stale?: ActionError): boolean {
    const state = this.get(id), connectionId = this.connectionOf(id)
    if (!state || !connectionId || !this.live(id)) return false
    if (state.shared?.state === 'loading' || state.shared?.state === 'ready') return true
    this.patch(id, { shared: { state: 'loading' } })
    const generation = this.scheduleGeneration(id)
    void this.scheduleRead(id, { connectionId, dialog: 'agentSchedules', target: { kind: 'agent' } }).then(result => {
      if (!this.get(id) || this.scheduleGeneration(id) !== generation) { if (stale) this.feedback.release(id); return }
      const model = result.ok ? result.value.agentSchedules : undefined
      const error = !result.ok ? result.error : result.value.error?.message
      this.patch(id, { shared: model && !error ? { state: 'ready', model } : { state: 'failed', error: error ?? jobScheduleText.listFailed }, rebasing: undefined })
      const draft = this.get(id)?.draft
      let gone = 0
      if (rebase && model && !error && draft) {
        const schedules = refreshPickedSchedules(draft.schedules, model.schedules, !model.truncated)
        if (schedules !== draft.schedules) {
          this.updateDraft(id, { schedules })
          // Not applied when the document cannot be edited now: then nothing left, and nothing is said.
          gone = this.get(id)?.draft !== draft ? draft.schedules.length - schedules.length : 0
          if (gone && !stale) this.feedback.say(id, namedNotice(this.noticeName(id), jobScheduleText.pickedGone(gone)), 'warning', true)
        }
      }
      // A New Job's STALE shows its error, so what the read found goes in that message.
      if (stale) {
        const message = model && !error ? `${jobDocumentText.pickedChanged}${gone ? ` ${jobScheduleText.pickedGone(gone)}` : ''}` : jobDocumentText.pickedUnread(error ?? jobScheduleText.listFailed)
        this.patch(id, { error: { code: stale.code, retryable: stale.retryable, message } })
        this.feedback.release(id)
      }
    })
    return true
  }
  /** One schedule's jobs, where the shared read has no links (below sysadmin): read once per schedule; a failed read is tried again next time. */
  ensureScheduleJobs(id: string, scheduleId: number): void {
    const state = this.get(id), connectionId = this.connectionOf(id)
    const read = state?.scheduleJobs?.[scheduleId]
    if (!state || !connectionId || state.shared?.model?.links || (read && read.state !== 'failed') || !this.live(id)) return
    this.patch(id, { scheduleJobs: { ...state.scheduleJobs, [scheduleId]: { state: 'loading' } } })
    const generation = this.scheduleGeneration(id)
    void this.scheduleRead(id, { connectionId, dialog: 'agentSchedules', target: { kind: 'agent' }, schedule: scheduleId }).then(result => {
      const current = this.get(id)
      if (!current || this.scheduleGeneration(id) !== generation) return
      const jobs = result.ok && !result.value.error ? result.value.agentSchedules?.scheduleJobs : undefined
      this.patch(id, { scheduleJobs: { ...current.scheduleJobs, [scheduleId]: jobs ? { state: 'ready', jobs } : { state: 'failed' } } })
    })
  }
  private scheduleGeneration(id: string): number { return this.scheduleGenerations.get(id) ?? 0 }
  /** Starts the Schedules section's reads over: cancels those on their way, drops what they would answer and forgets what was read. */
  private restartScheduleReads(id: string): Pick<JobDocumentState, 'shared' | 'scheduleJobs' | 'rebasing'> {
    this.cancel([...this.scheduleReads.get(id) ?? []])
    this.scheduleReads.get(id)?.clear()
    this.scheduleGenerations.set(id, this.scheduleGeneration(id) + 1)
    return { shared: undefined, scheduleJobs: undefined, rebasing: undefined }
  }
  private async scheduleRead(id: string, request: { readonly connectionId: string; readonly dialog: 'agentSchedules'; readonly target: ObjectRef; readonly schedule?: number }) {
    const requestId = this.newId()
    const reads = this.scheduleReads.get(id) ?? new Set<string>()
    reads.add(requestId)
    this.scheduleReads.set(id, reads)
    try { return await this.call(() => this.options.api.describeObject({ ...request, requestId })) } finally { reads.delete(requestId) }
  }
  private setSchedules(id: string, schedules: readonly JobScheduleEntry[], selected?: string): void {
    this.updateDraft(id, { schedules })
    if (selected !== undefined && this.get(id)?.draft?.schedules === schedules) {
      this.leaveSchedule(id)
      this.patch(id, { scheduleSelected: selected })
    }
  }
  /** New schedule (named from the search when it has text): SSMS's defaults, edited in place and created when the job is saved. */
  newSchedule(id: string, name = ''): void {
    const draft = this.get(id)?.draft
    if (!draft || !this.canEdit(id)) return
    const key = `n:${this.newId()}`
    this.setSchedules(id, [...draft.schedules, { key, fields: defaultSchedule(this.now(id).date, msdbTrim(name).slice(0, 128)) }], key)
    this.patch(id, { scheduleSearch: '' })
  }
  /** Attach a shared schedule: added to the job when it is saved, guarded by the version the pick read. */
  attachSchedule(id: string, record: AgentScheduleRecord): void {
    const draft = this.get(id)?.draft
    // Without a guard (its version unread) an attach could not be sent.
    if (!draft || !this.canEdit(id) || record.version === undefined || !record.modified || draft.schedules.some(entry => entry.id === record.id && !entry.remove)) return
    const kept = draft.schedules.filter(entry => entry.id !== record.id)
    const key = scheduleKey(record.id)
    // A schedule removed from this job and picked again is the job's own once more.
    const own = draft.schedules.find(entry => entry.id === record.id && !entry.attached)
    this.setSchedules(id, own ? draft.schedules.map(entry => entry === own ? { ...entry, remove: undefined } as JobScheduleEntry : entry)
      : [...kept, { key, id: record.id, attached: true, base: record, fields: scheduleFieldsOf(record) }], key)
  }
  updateSchedule(id: string, key: string, fields: AgentScheduleFields): void {
    const draft = this.get(id)?.draft
    if (!draft) return
    this.updateDraft(id, { schedules: draft.schedules.map(entry => entry.key === key ? { ...entry, fields } : entry) })
  }
  /** Remove: the job's own schedule is marked (detach by default) with Undo until Save; a new or picked one simply goes. */
  /** Whether an entry can leave the job: a new or picked one always; one of the job's own for sysadmin (who sees every schedule, and
   *  sp_detach_schedule has no version guard, so a versions read cut short at its row cap does not matter), else only when its version
   *  was read, since msdb's sp_detach_schedule finds the schedule through sysschedules_localserver_view, which hides another login's
   *  below SQLAgentReaderRole. */
  canDetachSchedule(id: string, entry: JobScheduleEntry): boolean {
    if (entry.id === undefined || entry.attached || this.get(id)?.model?.sysadmin) return true
    const record = this.scheduleRecord(id, entry)
    return record?.version !== undefined && !!record.modified
  }
  removeSchedule(id: string, key: string): void {
    const draft = this.get(id)?.draft
    const entry = draft?.schedules.find(item => item.key === key)
    if (!draft || !entry || !this.canDetachSchedule(id, entry)) return
    if (entry.id === undefined || entry.attached) { this.setSchedules(id, draft.schedules.filter(item => item !== entry), ''); return }
    this.updateDraft(id, { schedules: draft.schedules.map(item => item === entry ? { ...item, remove: 'detach' } : item) })
  }
  setRemoveMode(id: string, key: string, mode: 'detach' | 'delete'): void {
    const draft = this.get(id)?.draft
    if (!draft) return
    this.updateDraft(id, { schedules: draft.schedules.map(item => item.key === key && item.remove ? { ...item, remove: mode } : item) })
  }
  undoRemove(id: string, key: string): void {
    const draft = this.get(id)?.draft
    if (!draft) return
    this.updateDraft(id, { schedules: draft.schedules.map(item => item.key === key ? { key: item.key, ...item.id !== undefined ? { id: item.id } : {}, fields: item.fields } : item) })
  }
  /** Copy for this job only: the shared schedule is detached as read (any edit to it moves to the copy) and the copy, new and this job's alone, takes its place. */
  copySchedule(id: string, key: string): void {
    const draft = this.get(id)?.draft
    const entry = draft?.schedules.find(item => item.key === key)
    if (!draft || !entry || !this.canEdit(id) || !this.canDetachSchedule(id, entry)) return
    const state = this.get(id)
    const record = this.scheduleRecord(id, entry)
    // A copy's source schedule copied here takes the key Changes from source reads its Copy choice by (AG-6e);
    // cross-server promote never aliases destination shared schedule IDs onto source schedule keys.
    const sourced = !state?.promote && entry.id !== undefined && !!state?.source?.model.schedules?.some(item => item.id === entry.id) && !draft.schedules.some(item => item.key === copiedScheduleKey(entry.id!))
    // A name the user changed is theirs to keep; an unchanged one gets "(copy)".
    const renamed = !!record && msdbTrim(entry.fields.name) !== record.name
    const copy: JobScheduleEntry = { key: sourced ? copiedScheduleKey(entry.id!) : `n:${this.newId()}`, fields: { ...entry.fields, name: renamed ? entry.fields.name : jobScheduleText.copyName(record?.name ?? entry.fields.name) } }
    const rest = entry.attached ? draft.schedules.filter(item => item !== entry) : draft.schedules.map(item => item === entry ? { key: item.key, id: item.id, fields: record ? scheduleFieldsOf(record) : item.fields, remove: 'detach' as const } : item)
    this.setSchedules(id, [...rest, copy], copy.key)
  }

  // --- Create Job Like This (AG-6e): Changes from source, Replace across the copy, Compare with source ------------------------

  /** Replace across the copy's texts; a change drops the preview, which belongs to the texts it was made with. */
  setReplace(id: string, patch: Partial<Pick<JobReplace, 'find' | 'with' | 'matchCase'>>): void {
    const state = this.get(id)
    if (!state?.source) return
    const replace = { find: '', with: '', matchCase: false, ...state.replace, ...patch }
    this.patch(id, { replace: { find: replace.find.slice(0, createFromLimits.replaceChars), with: replace.with.slice(0, createFromLimits.replaceChars), matchCase: replace.matchCase } })
  }
  /** Preview: every match of the find text across the copy, each chosen until unticked. Nothing changes until Replace. */
  previewReplace(id: string): void {
    const state = this.get(id)
    if (!state?.source || !state.draft || !state.replace?.find || !this.canEdit(id)) return
    const { matches, more } = replaceMatches(state.draft, state.replace.find, { matchCase: state.replace.matchCase })
    this.patch(id, { replace: { ...state.replace, preview: { revision: state.revision, matches, more, chosen: matches.map(match => match.id) } } })
  }
  toggleReplaceMatch(id: string, matchId: string): void {
    const state = this.get(id), preview = state?.replace?.preview
    if (!state?.replace || !preview || !preview.matches.some(match => match.id === matchId)) return
    const chosen = preview.chosen.includes(matchId) ? preview.chosen.filter(item => item !== matchId) : [...preview.chosen, matchId]
    this.patch(id, { replace: { ...state.replace, preview: { ...preview, chosen } } })
  }
  /** Whether the preview still matches the copy (no edit since it was made). */
  replacePreviewCurrent(id: string): boolean {
    const state = this.get(id)
    return !!state?.replace?.preview && state.replace.preview.revision === state.revision
  }
  /** Replace: the chosen matches, applied to the copy as it was previewed; an edit since asks for a new preview instead. */
  applyReplace(id: string): void {
    const state = this.get(id), replace = state?.replace, preview = replace?.preview
    if (!state?.draft || !replace || !preview || !this.canEdit(id)) return
    if (!this.replacePreviewCurrent(id)) { this.patch(id, { replace: { find: replace.find, with: replace.with, matchCase: replace.matchCase } }); this.feedback.say(id, namedNotice(this.noticeName(id), createFromText.replaceStale), 'warning'); return }
    const draft = applyReplace(state.draft, replace.find, replace.with, new Set(preview.chosen), { matchCase: replace.matchCase })
    const count = preview.chosen.length
    this.patch(id, { replace: { find: replace.find, with: replace.with, matchCase: replace.matchCase } })
    if (draft !== state.draft) {
      this.updateDraft(id, { name: draft.name, steps: draft.steps, schedules: draft.schedules })
      if (this.get(id)?.promote) void this.verifyPromoteSsis(id).catch(onUnexpectedError)
    }
    this.feedback.say(id, namedNotice(this.noticeName(id), createFromText.applied(count)))
  }
  /** A source schedule's Share, Copy or Leave out. */
  setCopySchedule(id: string, scheduleId: number, choice: CopyScheduleChoice): void {
    const state = this.get(id), records = state?.source?.model.schedules ?? []
    // Cross-server promote cannot share source schedules (server-local IDENTITY schedule_ids collide with destination schedules).
    if (state?.promote && choice === 'share') return
    const read = records.find(item => item.id === scheduleId)
    // Share names the schedule's version: the shared schedules as last read (a New Job's STALE reads them again), else the source's describe.
    const record = state?.promote
      ? read
      : (state?.shared?.state === 'ready' ? state.shared.model?.schedules.find(item => item.id === scheduleId) : undefined) ?? read
    if (!state?.draft || !read || !record || !this.canEdit(id)) return
    const schedules = withCopyScheduleChoice(state.draft.schedules, records, record, choice, { crossServer: !!state.promote })
    if (schedules !== state.draft.schedules) this.updateDraft(id, { schedules })
  }
  /** Sysadmin keeps the source's owner (msdb lets only sysadmin give a job to another login). */
  keepSourceOwner(id: string): void {
    const state = this.get(id)
    if (!state?.source || !state.model?.sysadmin) return
    this.updateDraft(id, { owner: state.source.base.owner })
  }
  /** Compare with source: every difference between the copy and the job it copies. */
  compareRows(id: string): CopyCompareRow[] {
    const state = this.get(id)
    if (!state?.source || !state.draft) return []
    const sourceProxies = state.promote
      ? (state.source.model.proxies ?? [])
      : (state.model?.proxies ?? state.source.model.proxies ?? [])
    const copyProxies = state.promote
      ? (state.model?.proxies ?? [])
      : sourceProxies
    return createFromCompare(state.source, state.draft, sourceProxies, { crossServer: !!state.promote, copyProxies })
  }

  // --- Create several (AG-6f): the copy as a table, one row per new job, each created by New Job's save ------------------------

  // Create several and its rows' editors take each other's place, with the button that was pressed: each has the focus as it comes.
  /** Create several…: the copy as Changes from source left it becomes the template of a table with one row; the tab is renamed. */
  createSeveral(id: string): void {
    const state = this.get(id)
    if (!state?.source || !state.draft || !state.model || state.several || state.row || !this.canEdit(id)) return
    const context = this.severalContextOf(id, state.draft)!
    this.patch(id, { several: { table: startSeveral(context), selected: 'r1', phase: 'table' }, error: undefined })
    this.options.documents.update(id, { name: createSeveralText.tab })
    this.options.documents.setDirty(id, true)
    this.focus(id)
  }
  /** The table's columns and template, built once per table. */
  severalContextOf(id: string, template = this.get(id)?.several?.table.template): SeveralContext | undefined {
    const state = this.get(id)
    if (!state?.source || !state.model || !template) return undefined
    const cached = this.contexts.get(id)
    if (cached?.template === template) return cached.context
    const context = severalContext(state.source, template, state.model)
    this.contexts.set(id, { template, context })
    return context
  }
  /** The table can change: it shows (not under review or being created) and the job may be created by this login. */
  canEditSeveral(id: string): boolean {
    const state = this.get(id)
    return !!state?.several && state.several.phase === 'table' && !state.several.enabling && !!state.model && !state.model.readOnly
  }
  private patchSeveral(id: string, patch: Partial<JobSeveral>): void {
    const several = this.get(id)?.several
    if (!several) return
    const next = { ...several, ...patch } as JobSeveral & Record<string, unknown>
    for (const key of Object.keys(patch)) if (next[key] === undefined) delete next[key]
    this.patch(id, { several: next })
    // Unsaved work is the rows not created yet: the close prompt asks only while there are some.
    this.options.documents.setDirty(id, next.table.rows.some(row => !severalLocked(row)))
  }
  private editTable(id: string, change: (table: SeveralTable, context: SeveralContext) => SeveralTable, patch: Partial<JobSeveral> = {}): void {
    const several = this.get(id)?.several, context = this.severalContextOf(id)
    if (!several || !context || !this.canEditSeveral(id)) return
    const table = change(several.table, context)
    if (table !== several.table || Object.keys(patch).length) this.patchSeveral(id, { table, ...patch })
  }
  setSeveralCell(id: string, key: string, columnId: string, value: string | undefined): void { this.editTable(id, (table, context) => withSeveralCell(context, table, key, columnId, value), { selected: key }) }
  selectSeveralRow(id: string, key: string | undefined): void {
    const several = this.get(id)?.several
    if (several && several.selected !== key && (!key || several.table.rows.some(row => row.key === key))) this.patchSeveral(id, { selected: key })
  }
  addSeveralRow(id: string): void {
    const several = this.get(id)?.several
    if (!several) return
    const full = several.table.rows.length >= createSeveralLimits.rows
    if (full) { if (this.canEditSeveral(id)) this.feedback.say(id, namedNotice(this.noticeName(id), createSeveralText.tooMany), 'warning'); return }
    this.editTable(id, table => addSeveralRow(table), { selected: `r${several.table.next}` })
  }
  duplicateSeveralRow(id: string, key: string): void {
    const several = this.get(id)?.several
    if (!several) return
    const full = several.table.rows.length >= createSeveralLimits.rows
    if (full) { if (this.canEditSeveral(id)) this.feedback.say(id, namedNotice(this.noticeName(id), createSeveralText.tooMany), 'warning'); return }
    this.editTable(id, table => duplicateSeveralRow(table, key), { selected: `r${several.table.next}` })
  }
  removeSeveralRow(id: string, key: string): void {
    const several = this.get(id)?.several
    if (!several) return
    const at = several.table.rows.findIndex(row => row.key === key)
    this.editTable(id, table => removeSeveralRow(table, key))
    const rows = this.get(id)?.several?.table.rows ?? []
    if (several.selected === key && !rows.some(row => row.key === key)) this.patchSeveral(id, { selected: rows[Math.min(at, rows.length - 1)]?.key })
  }
  setSeveralColumn(id: string, columnId: string, shown: boolean): void { this.editTable(id, (table, context) => withSeveralColumn(context, table, columnId, shown)) }
  /** Opens Columns, Paste rows or Fill names above the table (or closes it, given the open one). */
  toggleSeveralPanel(id: string, panel: NonNullable<JobSeveral['panel']>): void {
    const several = this.get(id)?.several
    if (several && this.canEditSeveral(id)) this.patchSeveral(id, { panel: several.panel === panel ? undefined : panel })
  }
  setSeveralPaste(id: string, text: string): void { if (this.get(id)?.several) this.patchSeveral(id, { paste: text.slice(0, createSeveralLimits.pasteChars) }) }
  setSeveralPattern(id: string, pattern: string): void { if (this.get(id)?.several) this.patchSeveral(id, { pattern: pattern.slice(0, createSeveralLimits.patternChars) }) }
  /** Paste rows: the panel's text (or several lines pasted into a cell) as new rows, one tab-separated cell per visible column. */
  pasteSeveral(id: string, text = this.get(id)?.several?.paste ?? ''): void {
    const several = this.get(id)?.several
    if (!several || !this.canEditSeveral(id)) return
    const pasted = pasteSeveralRows(several.table, text, this.severalContextOf(id))
    if (!pasted.added && !pasted.cut) return
    this.patchSeveral(id, { table: pasted.table, panel: undefined, paste: undefined, selected: pasted.table.rows.at(-1)?.key })
    this.feedback.say(id, namedNotice(this.noticeName(id), createSeveralText.pasted(pasted.added, pasted.cut)), pasted.cut ? 'warning' : 'success')
  }
  fillSeveralNames(id: string): void {
    const pattern = this.get(id)?.several?.pattern ?? ''
    if (pattern.trim()) this.editTable(id, (table, context) => fillSeveralNames(context, table, pattern), { panel: undefined })
  }
  resetSeveral(id: string, key: string, differenceId: string): void { this.editTable(id, (table, context) => resetSeveralDifference(context, table, key, differenceId)) }
  /** Each row's checks: duplicate and existing names, cells that cannot be used and New Job's own errors block it; warnings do not. */
  severalChecks(id: string): ReadonlyMap<string, SeveralCheck> {
    const state = this.get(id), context = this.severalContextOf(id)
    return state?.several && context ? severalChecks(context, state.several.table, draft => this.ssisProblems(state, draft)) : new Map()
  }
  /** The SSIS packages the rows run (`folder\project\package`): the table reads each once, so required parameters without a value show. */
  severalPackages(id: string): readonly string[] {
    const state = this.get(id), context = this.severalContextOf(id)
    if (!state?.several || !context) return []
    const paths = new Set<string>()
    for (const row of state.several.table.rows) {
      if (severalLocked(row)) continue
      for (const step of severalRowDraft(context, row).draft.steps.steps) {
        const command = step.subsystem === 'SSIS' ? parseSsisCommand(step.command) : undefined
        if (command) paths.add(`${command.folder}\\${command.project}\\${command.package}`)
      }
    }
    return [...paths]
  }

  /** Open full editor: the row as an unsaved job tab with every section, whose edits go back to the row (brought forward when already open). */
  openSeveralRow(id: string, key: string): string | undefined {
    const state = this.get(id), context = this.severalContextOf(id), connectionId = this.connectionOf(id)
    const row = state?.several?.table.rows.find(item => item.key === key)
    if (!state?.several || !state.model || !state.source || !context || !row || severalLocked(row) || !connectionId || !this.canEditSeveral(id)) return undefined
    const open = Object.values(this.getSnapshot().documents).find(item => item.row?.table === id && item.row.key === key)
    if (open) { this.options.documents.activate(open.id); this.focus(open.id); return open.id }
    const at = state.several.table.rows.indexOf(row) + 1
    const draft = severalEditorDraft(context, row).draft
    const document = this.options.documents.openCustom('agentJob', createSeveralText.editorTab(at, draft.name || 'New Job'), connectionId, 'msdb')
    this.targetBindings.bind(document.id, connectionId)
    this.put({
      id: document.id, target: { kind: 'agent' }, server: state.server, ...state.login ? { login: state.login } : {}, phase: 'ready', model: state.model, draft, revision: 1, edits: 0, changes: 0,
      frame: initialFrameState(jobSections), script: { state: 'idle', message: noScriptNotice }, source: state.source, row: { table: id, key }, ...state.ssis ? { ssis: state.ssis } : {}
    })
    this.options.documents.setDirty(document.id, false)
    this.focus(document.id)
    return document.id
  }
  /** Whether a full editor still belongs to its row: the table has it and it is not created. */
  rowLinked(id: string): boolean {
    const link = this.get(id)?.row, several = link ? this.get(link.table)?.several : undefined
    const row = several?.table.rows.find(item => item.key === link!.key)
    return !!row && !severalLocked(row)
  }
  /** A linked editor whose table is under review, creating or showing results: the row cannot change until Back to the table. */
  rowPaused(id: string): boolean {
    const link = this.get(id)?.row
    return !!link && this.rowLinked(id) && this.get(link.table)?.several?.phase !== 'table'
  }
  /** The row's number in its table, for the editor's banner and tab. */
  rowNumber(id: string): number | undefined {
    const link = this.get(id)?.row
    const at = link ? this.get(link.table)?.several?.table.rows.findIndex(item => item.key === link.key) ?? -1 : -1
    return at >= 0 ? at + 1 : undefined
  }
  /** The full editor's draft onto its row; false when the row cannot take it (the editor is then a copy of its own). */
  private syncRow(id: string): boolean {
    const state = this.get(id), link = state?.row
    if (!state?.draft || !link || !this.rowLinked(id) || this.rowPaused(id)) return false
    const several = this.get(link.table)!.several!
    this.patchSeveral(link.table, { table: withSeveralEdited(several.table, link.key, state.draft), selected: link.key })
    const at = this.rowNumber(id)
    if (at) this.options.documents.update(id, { name: createSeveralText.editorTab(at, state.draft.name || 'New Job') })
    return true
  }
  /** Back to the table: the table's tab comes forward and the editor closes (its edits are on the row already). */
  backToTable(id: string): void {
    const link = this.get(id)?.row
    if (!link || !this.get(link.table)) return
    this.options.documents.activate(link.table)
    this.focus(link.table)
    if (this.rowLinked(id)) this.options.documents.close(id).catch(onUnexpectedError)
  }

  /** Review and create: what each row sends, and the rows left out with why. Nothing is sent yet. */
  reviewSeveral(id: string): void {
    if (this.canEditSeveral(id) && this.live(id)) this.patchSeveral(id, { phase: 'review', panel: undefined })
  }
  /** Back to the table from the review or the results: rows not created stay to fix and retry; created rows are locked. */
  severalToTable(id: string): void {
    const several = this.get(id)?.several
    if (several && (several.phase === 'review' || several.phase === 'done') && !several.enabling) this.patchSeveral(id, { phase: 'table', skipped: undefined })
  }
  /** Create: each row with no blocking problem, one after another, each its own `agentJob` save (New Job's sp_add_job in one transaction)
   *  with its own result. A lost connection stops the rest: whether the row on its way was created is unknown. */
  async createSeveralJobs(id: string): Promise<void> {
    const state = this.get(id), context = this.severalContextOf(id), connectionId = this.connectionOf(id)
    if (!state?.several || state.several.phase !== 'review' || !state.model || !context || !connectionId || !this.live(id)) return
    const checks = this.severalChecks(id)
    const open = state.several.table.rows.filter(row => !severalLocked(row))
    const blocked = (key: string) => (checks.get(key)?.blocking.length ?? 0) > 0
    const sending = open.filter(row => !blocked(row.key))
    const skipped = open.filter(row => blocked(row.key)).map(row => ({ key: row.key, reason: checks.get(row.key)!.blocking[0]! }))
    this.patch(id, { error: undefined })
    this.patchSeveral(id, { phase: 'creating', skipped, progress: { at: 0, count: sending.length } })
    let stopped = false
    for (const [index, row] of sending.entries()) {
      this.patchSeveral(id, { progress: { at: index + 1, count: sending.length } })
      const result: SeveralResult = stopped ? { state: 'notSent', message: createSeveralText.stopped } : await this.createRow(id, connectionId, state.model, severalRowDraft(context, row).draft)
      if (!this.get(id)?.several) return
      if (result.state === 'unknown' || result.state === 'notSent') stopped = true
      const table = this.get(id)!.several!.table
      this.patchSeveral(id, { table: { ...table, rows: table.rows.map(item => item.key === row.key ? { ...item, result } : item) } })
    }
    this.patchSeveral(id, { phase: 'done', progress: undefined })
  }
  private async createRow(id: string, connectionId: string, model: AgentJobDocumentModel, draft: AgentJobDraft): Promise<SeveralResult> {
    const save = agentJobSave(model, draft)
    if (!save) return { state: 'failed', message: 'There is nothing to send.' }
    if (!this.live(id) || this.connectionOf(id) !== connectionId) return { state: 'notSent', message: createSeveralText.closed }
    const requestId = this.begin(id, 'save')
    const result = await this.call(() => this.options.api.executeObjectAction({ action: 'agentJob', connectionId, requestId, target: { kind: 'agent' }, agentJob: save }))
    if (!this.end(id, requestId)) return { state: 'unknown', message: createSeveralText.lost }
    if (result.ok && !result.value.error) return { state: 'created', name: save.name ?? draft.name.trim(), enabled: draft.enabled }
    if (!result.ok && (result.code === 'BACKEND_LOST' || result.code === 'CONNECTION_LOST')) return { state: 'unknown', message: createSeveralText.lost }
    return { state: 'failed', message: result.ok ? result.value.error!.message : result.error }
  }
  /** Enable the created jobs saved disabled: New Job's describe lists every job with its id, then each is enabled on its own (AG-2's verb). */
  async enableSeveralCreated(id: string): Promise<void> {
    const state = this.get(id), connectionId = this.connectionOf(id)
    const disabled = state?.several?.table.rows.filter(row => row.result?.state === 'created' && !row.result.enabled) ?? []
    if (!state?.several || state.several.phase !== 'done' || state.several.enabling || !disabled.length || !connectionId || !this.live(id)) return
    this.enableAborts.get(id)?.abort()
    const controller = new AbortController()
    this.enableAborts.set(id, controller)
    const { signal } = controller
    const active = () => !signal.aborted && !this.disposed && this.connectionOf(id) === connectionId && this.live(id) && !!this.get(id)?.several
    this.patchSeveral(id, { enabling: true })
    try {
      const listRequestId = this.begin(id, 'enable')
      const listed = await this.call(() => this.options.api.describeObject({ connectionId, requestId: listRequestId, dialog: 'agentJob', target: { kind: 'agent' } }))
      if (!this.end(id, listRequestId) || !active()) return
      const jobs = listed.ok && !listed.value.error ? listed.value.agentJobDocument : undefined
      const failure = !listed.ok ? listed.error : listed.value.error?.message
      let enabled = 0
      for (const row of disabled) {
        if (!active()) return
        const name = row.result?.state === 'created' ? row.result.name : ''
        const at = jobs?.jobs?.findIndex(item => item === name) ?? -1
        const jobId = at >= 0 ? jobs?.jobIds?.[at] : undefined
        let error = failure ?? (jobId ? undefined : 'The job is no longer listed.')
        if (jobId) {
          const enableRequestId = this.begin(id, 'enable')
          const result = await this.call(() => this.options.api.executeObjectAction({ action: 'enable', connectionId, requestId: enableRequestId, target: { kind: 'agentJob', name }, agentIdentity: { jobId } }))
          if (!this.end(id, enableRequestId) || !active()) return
          error = !result.ok ? result.error : result.value.error?.message
        }
        const table = this.get(id)?.several?.table
        if (!table) return
        if (!error) enabled++
        const result: SeveralResult = { state: 'created', name, enabled: !error, ...error ? { enableError: error } : {} }
        this.patchSeveral(id, { table: { ...table, rows: table.rows.map(item => item.key === row.key ? { ...item, result } : item) } })
      }
      if (!active()) return
      this.patchSeveral(id, { enabling: undefined })
      if (enabled) this.feedback.say(id, namedNotice(this.noticeName(id), createSeveralText.enabled(enabled)))
    } finally {
      const isCurrent = this.enableAborts.get(id) === controller
      if (isCurrent) {
        this.enableAborts.delete(id)
        if (!this.disposed && this.get(id)?.several?.enabling) this.patchSeveral(id, { enabling: undefined })
      }
    }
  }
  /** A row's job name as it would be created (the grey name when none was typed), for the details, the review and the results. */
  severalRowName(id: string, key: string): string {
    const row = this.get(id)?.several?.table.rows.find(item => item.key === key), context = this.severalContextOf(id)
    return row && context ? severalRowDraft(context, row).draft.name.trim() || 'New Job' : ''
  }
  /** A created row's Open: the new job's own document. */
  openSeveralCreated(id: string, name: string): void {
    const connectionId = this.connectionOf(id)
    if (!connectionId) return
    try { this.focus(this.openJob(connectionId, name)); this.feedback.worked(id) } catch (failure) { this.feedback.fail(id, namedNotice(this.noticeName(id), failure instanceof Error ? failure.message : 'The job could not be opened.')) }
  }
  /** Close, from the results: the table's tab closes (the close prompt asks while rows are not created). */
  closeSeveral(id: string): void { this.options.documents.close(id).catch(onUnexpectedError) }

  // --- Internals -----------------------------------------------------------------------------------------------------

  private show(id: string): void { if (this.options.documents.getSnapshot().activeId !== id) this.options.documents.activate(id) }
  private patch(id: string, patch: Partial<JobDocumentState>): void {
    const state = this.get(id)
    if (!state || this.disposed) return
    const next = { ...state, ...patch } as JobDocumentState & Record<string, unknown>
    Object.assign(next, this.settledSelection(next))
    for (const key of [...Object.keys(patch), ...selectionKeys]) if (next[key] === undefined) delete next[key]
    // The text on offer is for the command it left empty: one chosen or written since would be lost to it.
    const cleared = next.clearedText
    if (cleared && next.draft?.steps.steps.find(step => step.key === cleared.key)?.command) delete (next as Record<string, unknown>).clearedText
    this.put(next)
    this.showFlowRow(id)
    if (state.deletion && !next.deletion) this.options.notices?.dismissByKey(stepDeletionToastKey(id), { silent: true })
    if (state.clearedText && !next.clearedText) this.options.notices?.dismissByKey(stepTextToastKey(id), { silent: true })
    // The compare of a stale save is an answer the document waits for: it is drawn there, not said, and what was said before it goes.
    if (next.stale && !state.stale) this.feedback.drop(id)
    this.feedback.follow(id, next.stale || errorInDocument(next) ? undefined : next.error, () => {
      const field = jobErrorField(next.error)
      return {
        name: this.noticeName(id), context: `Job ${this.jobName(id) ?? 'New Job'} on ${next.server}`,
        ...field ? { field: agentJobFieldLabels[field] } : {},
        ...next.unread || next.error?.code === 'NOT_FOUND' ? { actions: [{ label: 'Reload', run: () => this.reload(id) }] } : {}
      }
    })
    if (this.changedJobs.has(id) && next.phase !== 'loading' && next.phase !== 'saving' && !next.copying) {
      // Let the previous read finish updating the document's dirty flag first.
      queueMicrotask(() => this.refreshChangedJob(id))
    }
  }
  /** The saved target follows F2 even while a comparison or failed refresh keeps the previous model. */
  jobName(id: string): string | undefined {
    const state = this.get(id), saved = state?.target.kind === 'agentJob' ? state.target.name : undefined
    return saved ?? state?.model?.job?.name ?? (state?.draft?.name || undefined)
  }
  /** What the document's notifications are named for: its job, or the table or New Job and the server it is on. */
  private noticeName(id: string): string {
    const state = this.get(id)
    return state?.several ? `${createSeveralText.tab} on ${state.server}` : this.jobName(id) ?? `New Job on ${state?.server ?? ''}`
  }
  private put(state: JobDocumentState): void { this.publish({ documents: { ...this.getSnapshot().documents, [state.id]: state } }) }
  /** The selected step's key among `steps` after a read or a rebase re-keyed them (stepAfterRead). */
  private stepFollowing(state: JobDocumentState, steps: readonly { readonly key: string; readonly name: string; readonly from?: number }[], discarded = false): string | undefined {
    return stepAfterRead(state.draft?.steps.steps.find(step => step.key === state.step), state.model?.steps, steps, discarded)
  }
  private connectionOf(id: string): string | undefined { return this.options.documents.get(id)?.connectionId }
  /** The job's connection, which the step editor's language service uses. */
  connectionId(id: string): string | undefined { return this.connectionOf(id) }
  live(id: string): boolean {
    const connectionId = this.connectionOf(id)
    return this.targetBindings.matchesConnection(id, connectionId) && this.options.connections.getSnapshot().some(connection => connection.id === connectionId && !connection.lost && (!connection.lifecycle || connection.lifecycle.state === 'connected'))
  }
  private begin(id: string, kind: 'describe' | 'save' | 'copy' | 'enable'): string {
    const requestId = this.newId()
    this.requests.set(id, { id: requestId, kind, connectionId: this.connectionOf(id), dropped: false })
    return requestId
  }
  private end(id: string, requestId: string): boolean {
    const request = this.requests.get(id)
    if (request?.id === requestId) this.requests.delete(id)
    return !this.disposed && !!this.get(id) && request?.id === requestId && !request.dropped && request.connectionId === this.connectionOf(id) && this.live(id)
  }
  private async call<T>(send: () => Promise<ApiResult<T>>): Promise<ApiResult<T>> {
    try { return await send() } catch (failure) { return { ok: false, error: failure instanceof Error ? failure.message : 'The request failed.' } }
  }
  private connectionsChanged(): void {
    for (const state of Object.values(this.getSnapshot().documents)) {
      const owns = this.verbs.get(state.id)
      if (owns && !owns()) {
        this.verbs.delete(state.id)
        this.patch(state.id, { verb: undefined })
      }
      if (this.live(state.id)) continue
      const enableAbort = this.enableAborts.get(state.id)
      if (enableAbort) {
        enableAbort.abort()
        this.enableAborts.delete(state.id)
        if (state.several?.enabling) this.patchSeveral(state.id, { enabling: undefined })
      }
      // The header's view stays open: its owner's connectionId() pauses it while the connection is lost and resumes it after a reconnect.
      const request = this.requests.get(state.id), preview = this.previews.get(state.id)
      if (preview) { this.previews.delete(state.id); this.cancel([preview]) }
      if (state.live) this.patch(state.id, { live: undefined, lastRunReads: undefined, ...state.live.lastOutcome !== undefined ? { lastSeen: jobLastRun(state) } : {} })
      if (state.promoteSsis && Object.values(state.promoteSsis).some(item => item.state === 'checking')) {
        const rest = Object.fromEntries(Object.entries(state.promoteSsis).filter(([, item]) => item.state !== 'checking'))
        this.patch(state.id, { promoteSsis: Object.keys(rest).length ? rest : undefined })
      }
      if (!request || request.dropped) continue
      request.dropped = true
      this.requests.delete(state.id)
      this.cancel([request.id])
      if (request.kind === 'save') this.patch(state.id, { phase: 'ready', error: fallback('CONNECTION_LOST', jobDocumentText.lost) })
      else if (request.kind === 'enable') this.patchSeveral(state.id, { enabling: undefined })
      else this.patch(state.id, { phase: state.model ? state.draft ? 'ready' : 'choosing' : 'loadFailed', copying: undefined, like: undefined, promotePending: undefined, error: fallback('CONNECTION_LOST', jobDocumentText.disconnected) })
    }
  }
  private cancel(ids: readonly string[]): void {
    for (let start = 0; start < ids.length; start += actionLimits.cancelIds) {
      try { void this.options.api.cancelObjectActions(ids.slice(start, start + actionLimits.cancelIds)).then(result => { if (!result.ok) onUnexpectedError(new Error(result.error)) }, onUnexpectedError) } catch (failure) { onUnexpectedError(failure) }
    }
  }
}
/** The sections' titles as the catalogue names them (Steps, Schedules and History are later lanes). */
export const jobDocumentPages = dialogSpecs.agentJob.pages

/** Remaps step-keyed maps/sets in `PromoteContext` after STALE `reloadKeep` rekeys rebased steps. */
function remapPromoteAfterRebase(
  promote: PromoteContext,
  openedSteps: readonly AgentJobStep[],
  currentSteps: readonly AgentJobStep[],
  prevDraftSteps: readonly AgentStepDraft[],
  nextDraftSteps: readonly AgentStepDraft[]
): PromoteContext {
  const openedById = new Map(openedSteps.map(step => [step.id, step]))
  const currentByName = new Map(currentSteps.map(step => [msdbTrim(step.name).toUpperCase(), step]))
  const nextByFrom = new Map<number, string>()
  for (const step of nextDraftSteps) if (step.from !== undefined) nextByFrom.set(step.from, step.key)
  const usedNextKeys = new Set<string>()
  const keyMap = new Map<string, string>()

  for (const prev of prevDraftSteps) {
    if (prev.from === undefined) continue
    const was = openedById.get(prev.from)
    const now = was ? currentByName.get(msdbTrim(was.name).toUpperCase()) : undefined
    const targetKey = now ? nextByFrom.get(now.id) : undefined
    if (targetKey && !usedNextKeys.has(targetKey)) {
      keyMap.set(prev.key, targetKey)
      usedNextKeys.add(targetKey)
    }
  }
  for (const prev of prevDraftSteps) {
    if (keyMap.has(prev.key)) continue
    const sameKey = nextDraftSteps.find(cand => cand.key === prev.key && cand.from === undefined && !usedNextKeys.has(cand.key))
    if (sameKey) {
      keyMap.set(prev.key, sameKey.key)
      usedNextKeys.add(sameKey.key)
      continue
    }
    const folded = msdbTrim(prev.name).toUpperCase()
    const byName = nextDraftSteps.find(cand => !usedNextKeys.has(cand.key) && msdbTrim(cand.name).toUpperCase() === folded)
    if (byName) {
      keyMap.set(prev.key, byName.key)
      usedNextKeys.add(byName.key)
    }
  }

  const remapRecord = <T>(record: Readonly<Record<string, T>>): Record<string, T> => {
    const out: Record<string, T> = {}
    for (const [oldKey, value] of Object.entries(record)) {
      const nextKey = keyMap.get(oldKey)
      if (nextKey) out[nextKey] = value
    }
    return out
  }
  const remapKeys = (keys: readonly string[] | undefined): readonly string[] | undefined => {
    if (!keys) return undefined
    const mapped = [...new Set(keys.map(oldKey => keyMap.get(oldKey)).filter((key): key is string => !!key))]
    return mapped.length ? mapped : undefined
  }
  const sourceProxyNames = remapRecord(promote.sourceProxyNames)
  const destinationProxyNames = promote.destinationProxyNames ? remapRecord(promote.destinationProxyNames) : undefined
  const sourceSsisEnvRefs = promote.sourceSsisEnvRefs ? remapRecord(promote.sourceSsisEnvRefs) : undefined
  const acceptedServiceAccountKeys = remapKeys(promote.acceptedServiceAccountKeys)
  const confirmedSsisEnvKeys = remapKeys(promote.confirmedSsisEnvKeys)
  const keptDestinationStepKeys = remapKeys(promote.keptDestinationStepKeys)
  const confirmedRemovedStepIds = promote.confirmedRemovedStepIds
    ? [...new Set(promote.confirmedRemovedStepIds
        .map(oldId => {
          const was = openedById.get(oldId)
          return was ? currentByName.get(msdbTrim(was.name).toUpperCase())?.id : undefined
        })
        .filter((nextId): nextId is number => nextId !== undefined))]
    : undefined
  return {
    ...promote,
    sourceProxyNames,
    ...(destinationProxyNames ? { destinationProxyNames } : {}),
    ...(sourceSsisEnvRefs ? { sourceSsisEnvRefs } : {}),
    ...(acceptedServiceAccountKeys ? { acceptedServiceAccountKeys } : { acceptedServiceAccountKeys: undefined }),
    ...(confirmedSsisEnvKeys ? { confirmedSsisEnvKeys } : { confirmedSsisEnvKeys: undefined }),
    ...(keptDestinationStepKeys ? { keptDestinationStepKeys } : { keptDestinationStepKeys: undefined }),
    ...(confirmedRemovedStepIds?.length ? { confirmedRemovedStepIds } : { confirmedRemovedStepIds: undefined })
  }
}

/** Remaps `JobCopySource.base.steps` keys to match a rekeyed update-mode draft so Compare with source and changed marks stay aligned. */
function remapCopySourceSteps(source: JobCopySource, stepKeyMap: Readonly<Record<string, string>>, destStepIds: ReadonlySet<number>): JobCopySource {
  const usedKeys = new Set(source.base.steps.steps.map(step => stepKeyMap[step.key] ?? step.key))
  const destStepKeys = new Set([...destStepIds].map(id => `s${id}`))
  const remapTarget = (code: StepAction, target: string | undefined, quit: StepAction): [StepAction, string | undefined] => {
    if (code !== 4 || !target) return [code, undefined]
    const mapped = stepKeyMap[target]
    if (mapped) return [4, mapped]
    return !usedKeys.has(target) && !destStepKeys.has(target) ? [4, target] : [quit, undefined]
  }
  const steps = source.base.steps.steps.map(step => {
    const key = stepKeyMap[step.key] ?? step.key
    const [onSuccess, onSuccessTarget] = remapTarget(step.onSuccess, step.onSuccessTarget, 1)
    const [onFail, onFailTarget] = remapTarget(step.onFail, step.onFailTarget, 2)
    const { onSuccessTarget: _s, onFailTarget: _f, ...rest } = step
    return {
      ...rest,
      key,
      onSuccess,
      onFail,
      ...(onSuccessTarget ? { onSuccessTarget } : {}),
      ...(onFailTarget ? { onFailTarget } : {})
    }
  })
  const startKey = source.base.steps.startKey ? (stepKeyMap[source.base.steps.startKey] ?? source.base.steps.startKey) : undefined
  return {
    ...source,
    base: {
      ...source.base,
      steps: { steps, ...(startKey ? { startKey } : {}) }
    }
  }
}
