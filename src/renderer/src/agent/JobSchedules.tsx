// The job document's Schedules section (AG-6c, docs/agent-ui-rethink.md › rx-job-schedules, rx-schedule-pick, rx-schedule-remove): the
// job's schedules on the left with Add (search the shared schedules by name or by when, or New schedule), and beside them the selected
// schedule edited in place, a shared schedule's preview with Attach, or a removed one's detach or delete choice with Undo. Nothing reaches
// the server until the job is saved. JobDocumentService keeps every state; this only draws it.
import { useEffect, useRef } from 'react'
import { jobScheduleProblems, jobScheduleText, momentOfText, ownsSchedule, scheduleEdited, scheduleFieldsOf, scheduleNameField, scheduleRunsEdited, type AgentScheduleJob, type AgentScheduleRecord, type AgentSchedulesModel, type JobScheduleEntry } from '../../../shared/actions/agent-schedule.ts'
import type { AgentJobDocumentModel, AgentJobDraft } from '../../../shared/actions/agent-job.ts'
import { agentLimits } from '../../../shared/agent/catalog.ts'
import {
  agentNextRun, formatRun, linkAnchor, freeSlotCheck, freeSlotText, freq, nextRuns, noRunsReason, sameTiming, scheduleMatches, scheduleProblems, scheduleSentence, scheduleText, scheduleWhen, type AgentMoment, type ScheduledJob
} from '../../../shared/agent/schedule.ts'
import Icon from '../Icon'
import EmptyState from '../kit/EmptyState'
import { useFocusNext } from '../kit/held-focus'
import ResizableSplit from '../kit/ResizableSplit'
import SearchField from '../kit/SearchField'
import ScheduleEditor from './ScheduleEditor'
import type { JobDocumentService, JobDocumentState } from './JobDocumentService'

/** How many shared schedules the pick lists at once; the search narrows the rest. */
export const pickRows = 50

interface Props {
  readonly state: JobDocumentState
  readonly model: AgentJobDocumentModel
  readonly draft: AgentJobDraft
  readonly editable: boolean
  readonly service: JobDocumentService
}

interface DetailProps extends Props {
  /** Runs what puts another schedule, or another view of this one, in the detail's place, and moves the focus to the list's row for it. */
  readonly swap: (change: () => void) => void
}

/** The jobs other than this one that use a schedule, as the shared read (sysadmin's links) or that schedule's own read lists them. */
function otherJobs(state: JobDocumentState, model: AgentJobDocumentModel, scheduleId: number): readonly AgentScheduleJob[] | undefined {
  const shared = state.shared?.model, self = model.job?.jobId.toLowerCase()
  if (shared?.links) {
    // Without the jobs read (it failed beside the links), which jobs they are is unknown, not none.
    if (!shared.jobs) return undefined
    const ids = new Set(shared.links.filter(link => link.scheduleId === scheduleId).map(link => link.jobId.toLowerCase()))
    return shared.jobs.filter(job => ids.has(job.id.toLowerCase()) && job.id.toLowerCase() !== self)
  }
  return state.scheduleJobs?.[scheduleId]?.jobs?.filter(job => job.id.toLowerCase() !== self)
}

/** How many other jobs use an entry's schedule: the larger of the job read's count and what the shared read knows (sysadmin's links,
 *  which are capped and can miss some, else the jobs the shared or the schedule's own read lists), so neither undercounts the other. */
function otherCountOf(state: JobDocumentState, model: AgentJobDocumentModel, entry: JobScheduleEntry, record: AgentScheduleRecord | undefined): number {
  if (!record || entry.id === undefined) return 0
  const shared = state.shared?.model, self = model.job?.jobId.toLowerCase()
  const listed = shared?.links && shared.jobs ? shared.links.filter(link => link.scheduleId === entry.id && link.jobId.toLowerCase() !== self).length : otherJobs(state, model, entry.id)?.length ?? 0
  return Math.max(record.jobCount - (entry.attached ? 0 : 1), listed)
}
/** Each shared read's other jobs with their schedules and durations, by the job they leave out: built once per read, not per keystroke. */
const scheduledJobs = new WeakMap<AgentSchedulesModel, Map<string, { readonly others: readonly ScheduledJob[]; readonly mine?: number }>>()
function scheduledJobsOf(shared: AgentSchedulesModel, self: string): { readonly others: readonly ScheduledJob[]; readonly mine?: number } {
  const byJob = scheduledJobs.get(shared) ?? new Map<string, { readonly others: readonly ScheduledJob[]; readonly mine?: number }>()
  scheduledJobs.set(shared, byJob)
  const known = byJob.get(self)
  if (known) return known
  const now = momentOfText(shared.now)
  const durations = new Map((shared.durations ?? []).map(item => [item.jobId.toLowerCase(), item.seconds]))
  const records = new Map(shared.schedules.map(record => [record.id, record]))
  const linked = new Map<string, ScheduledJob['schedules'][number][]>()
  for (const link of shared.links ?? []) {
    const record = records.get(link.scheduleId), job = link.jobId.toLowerCase()
    const nextRun = record && now ? linkAnchor(link, record, now) : undefined
    if (record) linked.set(job, [...linked.get(job) ?? [], nextRun ? { ...record, nextRun } : record])
  }
  const others: ScheduledJob[] = (shared.jobs ?? []).filter(job => job.id.toLowerCase() !== self).map(job => {
    const id = job.id.toLowerCase()
    return { name: job.name, enabled: job.enabled, ...durations.has(id) ? { usualSeconds: durations.get(id)! } : {}, schedules: linked.get(id) ?? [] }
  })
  const made = { others, ...durations.has(self) ? { mine: durations.get(self)! } : {} }
  byJob.set(self, made)
  return made
}
/** Agent's own next run for this job's saved schedule, while its timing is unchanged (an edit or a new attach restarts the cycle at the save). */
function savedAnchor(state: JobDocumentState, model: AgentJobDocumentModel, entry: JobScheduleEntry): AgentMoment | undefined {
  const shared = state.shared?.model, job = model.job?.jobId
  if (entry.id === undefined || entry.attached || !job || !shared?.links) return undefined
  const record = shared.schedules.find(item => item.id === entry.id), now = momentOfText(shared.now)
  // Enabling or disabling a schedule saves it too, which restarts its cycle; only the schedule exactly as saved keeps Agent's.
  return record && now && sameTiming(entry.fields, record) && entry.fields.enabled === record.enabled ? agentNextRun(shared.links, entry.id, record, now, job) : undefined
}
/** The free-slot check, where the shared read knows every job's schedules and durations (sysadmin); undefined otherwise. */
function freeSlot(state: JobDocumentState, model: AgentJobDocumentModel, entry: JobScheduleEntry, now: ReturnType<JobDocumentService['now']>): string | undefined {
  const shared = state.shared?.model
  if (!shared?.links || !shared.jobs || entry.fields.freqType === freq.agentStart || entry.fields.freqType === freq.idle) return undefined
  const { others, mine } = scheduledJobsOf(shared, model.job?.jobId.toLowerCase() ?? '')
  return freeSlotText(freeSlotCheck(entry.fields, now, mine, others, 5, savedAnchor(state, model, entry)))
}

/** A schedule in the rail: two lines of one height each, cut where they do not fit (the tooltip has them whole), so that what changes in a row
 *  moves nothing under it. What follows the first part is never cut. An entry that blocks the job's Save says why in place of when it runs. */
function EntryRow({ entry, selected, shared, error, onSelect }: { readonly entry: JobScheduleEntry; readonly selected: boolean; readonly shared: number; readonly error?: string; readonly onSelect: () => void }) {
  const tag = entry.remove ? jobScheduleText.removed : entry.id === undefined ? 'new' : entry.attached ? 'attached on save' : undefined
  const name = entry.fields.name || '(no name)', when = scheduleWhen(entry.fields), off = entry.fields.enabled ? '' : ' · disabled', users = shared > 0 ? `shared with ${shared} ${shared === 1 ? 'job' : 'jobs'}` : 'this job only'
  return <li>
    <button type="button" className="agent-schedule-item" aria-current={selected || undefined} data-removed={entry.remove ? true : undefined} data-invalid={error ? true : undefined} title={`${name}\n${error ?? `${when}${off} · ${users}`}`} onClick={onSelect}>
      <Icon name={error ? 'error' : 'agent-schedule'} />
      <span className="agent-schedule-item-text">
        <span className="agent-schedule-item-name"><span>{name}</span>{tag && <span className="agent-schedule-tag"> · {tag}</span>}</span>
        <span className="field-note">{error ? <><span>{error}</span><span className="visually-hidden"> {jobScheduleText.needsFix}</span></>
          : <><span>{when}</span><span>{off} · {shared > 0 ? <span className="agent-schedule-shared-note">{users}</span> : users}</span></>}</span>
      </span>
    </button>
  </li>
}

/** A shared schedule found by the search: its sentence, owner, next runs and jobs, and Attach. */
function PickPreview(props: DetailProps & { readonly record: AgentScheduleRecord }) {
  const { state, model, draft, editable, service, record, swap } = props
  const now = service.now(state.id)
  // A preview of attaching it: a new attachment counts from now, whatever cycle the jobs already using it keep.
  const runs = nextRuns(record, now, 5)
  const jobs = otherJobs(state, model, record.id)
  const read = state.scheduleJobs?.[record.id]
  const idle = record.freqType === freq.idle && state.shared?.model?.idleDefined === false
  const full = draft.schedules.filter(entry => !entry.remove).length >= agentLimits.schedulesPerJob
  return <div className="agent-schedule-preview" aria-label={`Shared schedule ${record.name}`} role="region">
    <h3>{record.name}<span className="field-note"> · {record.enabled ? 'Enabled' : 'Disabled'}</span></h3>
    <p className="agent-schedule-sentence"><strong>{scheduleSentence(record)}</strong>{record.owner ? ` Owner: ${record.owner}.` : ''}</p>
    {idle && <p className="field-note"><Icon name="warning" />{scheduleText.idleNotDefined(state.server)}</p>}
    <div className="agent-schedule-facts">
      <section aria-label="Next 5 runs">
        <h4>Next 5 runs <span className="field-note">server time</span></h4>
        {runs.length ? <ol className="agent-schedule-runs">{runs.map(run => <li key={`${run.date}-${run.time}`}>{formatRun(run)}</li>)}</ol> : <p className="field-note">{noRunsReason(record, now)}</p>}
      </section>
      <section aria-label="Jobs in this schedule">
        <h4>Jobs in this schedule <span className="field-note">{record.jobCount}</span></h4>
        {jobs?.length ? <ul className="agent-schedule-jobs">{jobs.map(job => <li key={job.id}><Icon name="agent-job" />{job.name}{job.enabled ? '' : <span className="field-note"> · job disabled</span>}</li>)}</ul>
          : <p className="field-note">{read?.state === 'loading' ? 'Reading…' : read?.state === 'failed' ? jobScheduleText.jobsReadFailed : record.jobCount ? (state.shared?.model?.links ? jobScheduleText.jobsReadFailed : jobScheduleText.onlyYourJobs) : 'No job uses it.'}</p>}
        {!state.shared?.model?.links && !!jobs?.length && jobs.length < record.jobCount && <p className="field-note">{jobScheduleText.onlyYourJobs}</p>}
      </section>
    </div>
    <p>
      <button type="button" className="primary" disabled={!editable || full || record.version === undefined || !record.modified} onClick={() => swap(() => service.attachSchedule(state.id, record))}><Icon name="add" />Attach to this job</button>
      {full && <span className="field-note"> {jobScheduleText.tooMany}</span>}
    </p>
    <p className="field-note">{jobScheduleText.attachHint}</p>
  </div>
}

/** A removed schedule: detach, or delete when unused (its owner and sysadmin only), and Undo. */
function RemovedPanel(props: DetailProps & { readonly entry: JobScheduleEntry; readonly record?: AgentScheduleRecord }) {
  const { state, model, editable, service, entry, record, swap } = props
  const owner = model.sysadmin || (!!record && ownsSchedule(record, model.login))
  const name = `remove-${state.id}-${entry.key}`
  return <div className="agent-schedule-removed" role="region" aria-label={`${entry.fields.name} removed`}>
    <h3>{entry.fields.name} · {jobScheduleText.removed}<button type="button" disabled={!editable} onClick={() => swap(() => service.undoRemove(state.id, entry.key))}>Undo</button></h3>
    <p><label><input type="radio" name={name} checked={entry.remove === 'detach'} disabled={!editable} onChange={() => service.setRemoveMode(state.id, entry.key, 'detach')} /> {jobScheduleText.detachKeep}</label></p>
    {owner && <p><label><input type="radio" name={name} checked={entry.remove === 'delete'} disabled={!editable} onChange={() => service.setRemoveMode(state.id, entry.key, 'delete')} /> {jobScheduleText.detachDelete}</label></p>}
    <p className="field-note">{jobScheduleText.removeHint}</p>
    {!owner && <p className="field-note">{jobScheduleText.removeOwnerOnly}</p>}
    <p className="field-note">{jobScheduleText.undoHint}</p>
  </div>
}

/** The selected entry edited in place, with who else uses it and Copy for this job only. */
function EntryEditor(props: DetailProps & { readonly entry: JobScheduleEntry; readonly record?: AgentScheduleRecord }) {
  const { state, model, editable, service, entry, record, swap } = props
  const now = service.now(state.id)
  const changeable = service.canChangeSchedule(state.id, record)
  const detachable = service.canDetachSchedule(state.id, entry)
  const others = record ? otherJobs(state, model, record.id) : undefined
  const fresh = entry.id === undefined
  const problems = scheduleProblems(entry.fields, now, { platform: model.platform, idleDefined: state.shared?.model?.idleDefined }).filter(problem => !fresh || !problem.required || service.nameSeen(state.id, entry.key))
  // Without a version even its owner or sysadmin cannot save it (the guard needs it): say that, not who owns it.
  const readOnly = !changeable ? record && (record.version === undefined || !record.modified) && model.sysadmin ? jobScheduleText.unread
    : record?.owner ? jobScheduleText.readOnly(record.owner) : jobScheduleText.unknownOwner : undefined
  // Once a shared schedule is changed, a banner names the other jobs the change moves and offers the copy, in place of the quiet card.
  // The count is the job's read and the names the shared read, which can be newer: the larger counts, so neither undercounts the other.
  const otherCount = otherCountOf(state, model, entry, record)
  const sharedEdited = !!record && otherCount > 0 && !readOnly && scheduleEdited(record, entry.fields)
  const jobsFailed = !!record && (state.scheduleJobs?.[record.id]?.state === 'failed' || (!!state.shared?.model?.links && !state.shared.model.jobs) || (others === undefined && state.shared?.state === 'failed'))
  // Only a read under way is pending: one never started (offline, closed) says nothing rather than reading forever.
  const jobsReading = others === undefined && !jobsFailed && (state.shared?.state === 'loading' || (!!record && state.scheduleJobs?.[record.id]?.state === 'loading'))
  const unseen = sharedEdited && others !== undefined ? Math.max(0, otherCount - others.length) : 0
  // Sysadmin's read lists every job, so one it does not name is one Varia could not list, not one the login cannot see.
  const unseenText = !unseen ? '' : state.shared?.model?.links ? jobScheduleText.sharedEditedUnlisted(unseen) : jobScheduleText.sharedEditedUnseen(unseen)
  const listing = !!others?.length || unseen > 0
  const lead = record && scheduleRunsEdited(record, entry.fields) ? jobScheduleText.sharedEditedRuns(otherCount) : jobScheduleText.sharedEditedRenamed(otherCount)
  const banner = sharedEdited ? <div className="agent-schedule-shared-banner" role="group" aria-label="Shared schedule">
    <Icon name="warning" />
    <span className="visually-hidden" role="alert">{`${jobScheduleText.sharedEdited(otherCount)} ${lead.replace(/:$/, '.')}`}</span>
    <div>
      <p><span aria-hidden="true"><strong>{jobScheduleText.sharedEdited(otherCount)}</strong> {listing ? lead : lead.replace(/:$/, '.')}</span> {(others ?? []).map((job, index) => <span key={job.id}>{index ? ', ' : ''}<strong>{job.name}</strong></span>)}{unseenText && <span>{(others?.length ?? 0) > 1 ? ', and ' : others?.length ? ' and ' : ''}{unseenText}</span>}{listing ? '.' : ''}</p>
      {jobsFailed ? <p className="field-note">{jobScheduleText.jobsReadFailed}</p> : jobsReading && <p className="field-note">{jobScheduleText.jobsReading}</p>}
      <button type="button" disabled={!editable || !detachable} onClick={() => swap(() => service.copySchedule(state.id, entry.key))}><Icon name="copy" />{jobScheduleText.copy}</button>
    </div>
  </div> : undefined
  const aside = record && !sharedEdited && (otherCount > 0 || readOnly) ? <section aria-label="Also used by">
    <h4>Also used by <span className="field-note">{otherCount} {otherCount === 1 ? 'job' : 'jobs'}</span></h4>
    {others?.length ? <ul className="agent-schedule-jobs">{others.map(job => <li key={job.id}><Icon name="agent-job" />{job.name}{job.enabled ? '' : <span className="field-note"> · job disabled</span>}</li>)}</ul>
      : otherCount > 0 && <p className="field-note">{jobsFailed || state.shared?.model?.links ? jobScheduleText.jobsReadFailed : jobsReading ? jobScheduleText.jobsReading : jobScheduleText.onlyYourJobs}</p>}
    {readOnly ? <p className="field-note"><Icon name="lock" />{readOnly}</p> : otherCount > 0 && <p className="field-note">{jobScheduleText.shared(otherCount)}</p>}
    <button type="button" disabled={!editable || !detachable} onClick={() => swap(() => service.copySchedule(state.id, entry.key))}><Icon name="copy" />{jobScheduleText.copy}</button>
  </section> : undefined
  return <div className="agent-schedule-entry">
    {banner}
    <ScheduleEditor idPrefix={`agent-schedule-${state.id}-${entry.key.replace(/[^\w-]/g, '_')}`} fields={entry.fields} base={record ? scheduleFieldsOf(record) : undefined}
      disabled={!editable || !changeable} problems={problems} now={now} freeSlot={freeSlot(state, model, entry, now)} aside={aside} platform={model.platform} anchor={savedAnchor(state, model, entry)}
      {...fresh ? { onLeaveName: () => service.leaveField(state.id, scheduleNameField(entry.key)) } : {}} onChange={fields => service.updateSchedule(state.id, entry.key, fields)} />
    <p><button type="button" disabled={!editable || !detachable} onClick={() => swap(() => service.removeSchedule(state.id, entry.key))}><Icon name="trash" />Remove from this job</button></p>
    {!detachable && <p className="field-note"><Icon name="lock" />{jobScheduleText.unseen}</p>}
  </div>
}

export default function JobSchedules(props: Props) {
  const { state, model, draft, editable, service } = props
  const selected = state.scheduleSelected
  const entry = draft.schedules.find(item => item.key === selected)
  const record = entry ? service.scheduleRecord(state.id, entry) : undefined
  const sharedState = state.shared
  // The shared schedules are read once the section shows (the pick's search, and who else uses each schedule).
  // A save or Reload forgets them, so they are read again then.
  useEffect(() => { if (!sharedState) service.ensureShared(state.id) }, [service, state.id, sharedState])
  // Below sysadmin, a schedule's other jobs are read for the selected one only.
  const selectedId = entry?.id
  useEffect(() => { if (selectedId !== undefined && sharedState?.state === 'ready') service.ensureScheduleJobs(state.id, selectedId) }, [service, state.id, selectedId, sharedState?.state])
  const search = state.scheduleSearch ?? ''
  const list = useRef<HTMLDivElement>(null), add = useRef<HTMLButtonElement>(null)
  const focusNext = useFocusNext()
  const detail: DetailProps = { ...props, swap: change => { focusNext(() => list.current?.querySelector<HTMLElement>('[aria-current]') ?? add.current); change() } }
  const onJob = new Set(draft.schedules.filter(item => !item.remove && item.id !== undefined).map(item => item.id!))
  const usable = (sharedState?.model?.schedules ?? []).filter(item => !onJob.has(item.id) && item.version !== undefined && !!item.modified)
  const matches = search.trim() ? usable.filter(item => scheduleMatches(item, search)) : []
  const picked = selected?.startsWith('pick:') ? usable.find(item => item.id === Number(selected.slice(5))) ?? sharedState?.model?.schedules.find(item => item.id === Number(selected.slice(5))) : undefined
  const allProblems = jobScheduleProblems(draft.schedules, undefined, model.schedules, { platform: model.platform })
    .filter(({ key, problem }) => !problem.required || !key || draft.schedules.find(item => item.key === key)?.id !== undefined || service.nameSeen(state.id, key))
  const listErrors = [...new Set([...state.error?.field === 'schedules' ? [state.error.message] : [], ...allProblems.filter(item => !item.key).map(item => item.problem.message)])]
  // Each entry's first error, which blocks the job's Save: said on its row, selected or not.
  const entryErrors = new Map<string, string>()
  for (const item of allProblems) if (item.key && item.problem.severity === 'error' && !entryErrors.has(item.key)) entryErrors.set(item.key, item.problem.message)
  const searchId = `agent-schedule-search-${state.id}`
  return <ResizableSplit
    className="agent-job-schedules agent-job-schedules-fill"
    railClassName="agent-job-schedules-rail"
    mainClassName="agent-job-schedules-main"
    side="left"
    storageKey="agent.job.schedules"
    defaultWidth={284}
    minWidth={236}
    maxWidth={460}
    minOtherWidth={360}
    label="Resize attached schedules list"
    railLabel="Job schedules"
    rail={<>
      <div className="agent-job-schedules-head">
        <span id={`${searchId}-on`} className="agent-eyebrow">On this job</span>
        <button type="button" ref={add} className="agent-schedule-add" disabled={!editable} onClick={() => service.newSchedule(state.id, search)}><Icon name="add" />{search.trim() ? `New schedule “${search.trim()}”` : 'New schedule'}</button>
      </div>
      <div className="agent-job-schedules-scroll" ref={list}>
        {draft.schedules.length ? <ul aria-labelledby={`${searchId}-on`}>
          {draft.schedules.map(item => <EntryRow key={item.key} entry={item} selected={item.key === selected} shared={otherCountOf(state, model, item, service.scheduleRecord(state.id, item))} {...entryErrors.has(item.key) ? { error: entryErrors.get(item.key)! } : {}} onSelect={() => service.selectSchedule(state.id, item.key)} />)}
        </ul> : <p className="field-note">{jobScheduleText.listNone}</p>}
        <div className="agent-eyebrow agent-job-schedules-add-head">Add shared schedule</div>
        <SearchField id={searchId} label="Search shared schedules" placeholder="Search shared schedules" maxLength={agentLimits.nameChars} value={search}
          disabled={!editable} onChange={text => service.setScheduleSearch(state.id, text)} />
        <p className="field-note">{sharedState?.state === 'failed' ? jobScheduleText.listFailed : sharedState?.state === 'loading' && search ? 'Reading the shared schedules…' : search ? jobScheduleText.pickHint : jobScheduleText.searchHint}</p>
        {search.trim() && sharedState?.state === 'ready' && (matches.length ? <ul aria-label="Shared schedules">
          {matches.slice(0, pickRows).map(item => <li key={item.id}>
            <button type="button" className="agent-schedule-item" aria-current={selected === `pick:${item.id}` || undefined} title={`${item.name}\n${scheduleWhen(item)}`} onClick={() => service.selectSchedule(state.id, `pick:${item.id}`)}>
              <Icon name="agent-schedule" />
              <span className="agent-schedule-item-text">
                <span className="agent-schedule-item-name"><span>{item.name}</span>{item.freqType === freq.idle && sharedState.model?.idleDefined === false && <span className="agent-schedule-tag"> · never runs</span>}</span>
                <span className="field-note"><span>{scheduleWhen(item)}</span><span> · {item.jobCount} {item.jobCount === 1 ? 'job' : 'jobs'}</span></span>
              </span>
            </button>
          </li>)}
        </ul> : <p className="field-note">{jobScheduleText.noMatch}</p>)}
      </div>
      {/* Under the scrolling part, so that they push neither the search nor its results. */}
      {listErrors.length > 0 && <div className="agent-job-schedules-errors">{listErrors.map(message => <p key={message} className="property-field-error" role="alert"><Icon name="error" />{message}</p>)}</div>}
    </>}
  >
    <div className="agent-schedule-detail">
      {picked ? <PickPreview {...detail} record={picked} />
        : entry?.remove ? <RemovedPanel {...detail} entry={entry} {...record ? { record } : {}} />
        : entry ? <EntryEditor {...detail} entry={entry} {...record ? { record } : {}} />
        : draft.schedules.length ? <EmptyState icon="agent-schedule" title="No schedule selected" detail="Choose a schedule to edit it here." />
        : <EmptyState icon="agent-schedule" title="No schedules yet" detail={jobScheduleText.noneYet} />}
    </div>
  </ResizableSplit>
}
