// SQL Server Agent's Schedules document (docs/sql-server-agent.md › Schedules document): the toolbar (filter, All / Unused / Disabled,
// New schedule, Duplicate, Delete, Refresh), the schedules' grid with an Enabled switch that saves at once, and beside it the selected
// schedule's editor (the job document's ScheduleEditor), the jobs that use it with Attach and Detach, and "Save · n changes"; or, with
// Timeline chosen (AG-14), SchedulesTimeline: when the jobs run over the next 24 hours or 7 days. SchedulesService keeps every state; this
// only draws it.
import { memo, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { scheduleFieldsOf, type AgentScheduleRecord, type AgentSchedulesModel } from '../../../shared/actions/agent-schedule.ts'
import { agentLimits } from '../../../shared/agent/catalog.ts'
import { agentNextRun, formatRun, freq, nextRuns, scheduleWhen, type AgentMoment } from '../../../shared/agent/schedule.ts'
import { focusHeld } from '../core/modal'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import EmptyState from '../kit/EmptyState'
import { saveVerbLabel } from '../kit/document-frame'
import { DocumentFrameView, useHeaderVerbs, VerbButton, type HeaderVerb } from '../kit/DocumentFrame'
import { useFocusNext, useHeldFocus } from '../kit/held-focus'
import InlineError from '../kit/InlineError'
import ResizableSplit from '../kit/ResizableSplit'
import Segmented from '../kit/Segmented'
import Skeleton from '../kit/Skeleton'
import StatusPill from '../kit/StatusPill'
import Switch from '../kit/Switch'
import SearchField from '../kit/SearchField'
import { useToastClearance } from '../kit/toast-clearance'
import { formatCount, plural } from '../results/status'
import { agentDocumentArgs } from './document-args'
import { errorInDocument } from './document-feedback'
import DocumentState, { keptNotice, unreadNotice, useDocumentLive } from './DocumentState'
import ScheduleEditor from './ScheduleEditor'
import SchedulesTimeline from './SchedulesTimeline'
import SharedScheduleNotice from './SharedScheduleNotice'
import { newScheduleKey, scheduleJobNames, schedulesText, timelineFiltered, visibleSchedules, type SchedulesMode, type SchedulesService, type SchedulesState, type SchedulesView } from './SchedulesService'

function nextRunText(record: AgentScheduleRecord, model: AgentSchedulesModel, now: AgentMoment): { readonly text: string; readonly muted: boolean } {
  if (!record.enabled) return { text: 'Disabled', muted: true }
  if (record.freqType === freq.agentStart) return { text: 'On Agent start', muted: true }
  if (record.freqType === freq.idle) return { text: 'On CPU idle', muted: true }
  const next = nextRuns(record, now, 1, agentNextRun(model.links, record.id, record, now))[0]
  return next ? { text: formatRun(next), muted: false } : { text: '—', muted: true }
}

function Detail({ state, service, onCancelDelete }: { readonly state: SchedulesState; readonly service: SchedulesService; readonly onCancelDelete: () => void }) {
  const [attaching, setAttaching] = useState('')
  const confirmRef = useRef<HTMLDivElement>(null), cancelRef = useRef<HTMLButtonElement>(null)
  const key = state.selected
  const draft = service.draft(state.id)
  const record = key && draft ? service.record(state.id, key) : undefined
  // The notice of the save or delete before it stands in the same corner.
  useToastClearance(confirmRef, !!state.confirmDelete && !!record, 'docked')
  // The safe answer takes focus and scrolls the question into view (needed in narrow stacked mode), so a stray Enter deletes nothing.
  useEffect(() => {
    if (!state.confirmDelete || !record || focusHeld()) return
    confirmRef.current?.scrollIntoView?.({ block: 'nearest' })
    cancelRef.current?.focus()
  }, [state.confirmDelete, record?.id])
  if (!key || !draft) return <EmptyState icon="agent-schedule" title="No schedule selected" detail="Choose a schedule to edit it here, or make one with New Schedule." />
  const readOnly = service.readOnly(state.id, record)
  const now = service.now(state.id)
  const jobs = service.draftJobs(state.id)
  const pending = new Map(draft.jobs.map(job => [job.jobId.toLowerCase(), job.attach]))
  const read = record && !state.model?.links ? state.scheduleJobs?.[record.id] : undefined
  const using = new Set(jobs.map(job => job.id.toLowerCase()))
  // While a schedule's jobs are being read, a job of yours that already uses it cannot be told apart, so Attach waits for the read; a
  // failed read offers Read again, and Attach (msdb refuses a job that already uses the schedule).
  const jobsRead = record ? service.jobsRead(state.id, record.id) : 'ready'
  const listed = jobsRead === 'ready'
  const attachable = jobsRead === 'ready' || jobsRead === 'failed' ? (state.model?.jobs ?? []).filter(job => !using.has(job.id.toLowerCase()) && service.canChangeJob(state.id, job)) : []
  const changes = service.changes(state.id), saveable = service.canSave(state.id), blocked = saveable ? undefined : service.saveBlocked(state.id)
  const busy = !!state.busy, save = saveVerbLabel(key !== newScheduleKey, changes)
  const idPrefix = `agent-schedules-${state.id}-${key}`
  const confirmTextId = `${idPrefix}-delete-confirm`
  // A change to a schedule other jobs use moves them too: the notice names them, and warns once it is edited (the owner's copied job changed
  // its source's). It is above the fields for a schedule shared as read; one the draft's Attach makes shared has it under them instead, so
  // neither that Attach nor the first edit after it moves what is being used.
  const sharedCount = service.sharedEdit(state.id), sharedAsRead = service.sharedAsRead(state.id)
  const used = service.usedByJobs(state.id)
  const unseen = used > 1 ? Math.max(0, used - jobs.length) : 0
  // Sysadmin's read lists every job: one it does not name is one Varia could not list, not one the login cannot see.
  const sysadmin = !!state.model?.links
  const unseenText = !unseen ? '' : listed && !sysadmin ? schedulesText.sharedUnseen(unseen) : schedulesText.sharedUnread(unseen, jobsRead !== 'loading')
  const sharedNotice = (sharedAsRead || sharedCount > 0) && record ? <SharedScheduleNotice edited={!sharedCount ? undefined : service.sharedEditChangesRuns(state.id) ? 'runs' : 'renamed'}
    count={Math.max(2, used)} words={count => ({ title: schedulesText.shared(count), quiet: schedulesText.sharedQuiet, runs: schedulesText.sharedRuns, renamed: schedulesText.sharedRenamed })}
    jobs={jobs} unnamed={unseenText} over={used > 1 ? undefined : schedulesText.sharedOver}
    job={job => <button type="button" className="agent-schedules-link inline" onClick={() => service.openJob(state.id, job.name)}>{job.name}</button>}>
    <button type="button" disabled={busy || !sharedCount} onClick={() => service.saveAsNew(state.id)}><Icon name="copy" />{schedulesText.saveAsNew}</button>
  </SharedScheduleNotice> : undefined
  return <div className="agent-schedules-detail" role="region" aria-label={key === newScheduleKey ? 'New schedule' : `Schedule ${record?.name ?? ''}`}>
    <div className="agent-schedules-detail-head">
      <div className="agent-schedules-detail-title">
        <h3 title={record?.name}>{key === newScheduleKey ? 'New schedule' : record?.name}</h3>
        {record?.owner && <span className="field-note">Owner <span className="agent-mono">{record.owner}</span></span>}
      </div>
      <div className="agent-schedules-detail-actions">
        <VerbButton className="document-verb outline" verb={{ label: 'Discard', title: 'Discard', disabled: !state.drafts[key] || busy, run: () => service.discard(state.id) }} />
        <VerbButton className="document-verb primary" verb={{
          ...save, ...state.busy === 'saving' ? { label: 'Saving…', short: undefined } : sharedCount ? { label: schedulesText.saveShared(sharedCount), short: undefined } : {},
          // Only a schedule that several jobs use has the longer words to keep room for: the name beside the button needs it.
          ...!readOnly && service.usedByJobs(state.id) > 1 ? { reserve: schedulesText.saveShared(10) } : {},
          // Where the button draws the count alone, its tooltip says what is counted, as a header's Save does.
          title: `${key === newScheduleKey ? 'Create this schedule' : save.short && !sharedCount ? save.label : 'Save this schedule'}${blocked ? `\n${blocked}` : ''}`, icon: 'save', disabled: !saveable, run: () => { void service.saveSelected(state.id) }
        }} />
      </div>
    </div>
    <div className="agent-schedules-detail-body">
      {readOnly && <p className="field-note" role="note"><Icon name="lock" />{readOnly}</p>}
      {sharedAsRead && sharedNotice}
      <ScheduleEditor idPrefix={idPrefix} fields={draft.fields} {...record ? { base: scheduleFieldsOf(record) } : {}} disabled={!!readOnly || busy}
        problems={service.shownProblems(state.id)} {...key === newScheduleKey ? { onLeaveName: () => service.leaveName(state.id) } : {}} now={now} platform={state.model?.platform} {...record ? { anchor: agentNextRun(state.model?.links, record.id, record, now) } : {}} onChange={fields => service.update(state.id, fields)}
        aside={<section aria-label="Jobs using it">
          <h4>Jobs using it <span className="agent-mono">{jobs.length}</span></h4>
          {jobs.length ? <ul className="agent-schedule-jobs">{jobs.map(job => {
            const change = pending.get(job.id.toLowerCase())
            return <li key={job.id}><Icon name="agent-job" /><span className="agent-schedule-job-name">{job.name}</span>{change === true && <span className="agent-schedule-tag"> · attached on save</span>}
              <button type="button" className="agent-schedules-link" disabled={!service.canChangeJobsOf(state.id, record) || busy || !service.canChangeJob(state.id, job)} aria-label={change === true ? `Undo Attach ${job.name}` : `Detach ${job.name}`}
                onClick={() => service.toggleJob(state.id, job.id, false)}>{change === true ? 'Undo' : 'Detach'}</button></li>
          })}</ul> : <p className="field-note">{read?.state === 'loading' ? 'Reading…' : record && (service.jobsOf(state.id, record.id)?.length ?? 0) > 0 && !service.unseenJobs(state.id, record) ? 'Every job that uses it is detached on save.' : jobsRead === 'failed' || (record?.jobCount && sysadmin) ? 'Which jobs use it could not be read.' : record?.jobCount ? 'Only your own jobs are listed.' : 'No job uses it.'}</p>}
          {read?.state === 'failed' && record && <button type="button" className="agent-schedules-link" disabled={busy} onClick={() => service.ensureScheduleJobs(state.id, record.id)}>{schedulesText.retryJobs}</button>}
          {draft.jobs.filter(job => !job.attach).map(job => <p key={job.jobId} className="field-note">{state.model?.jobs?.find(item => item.id.toLowerCase() === job.jobId.toLowerCase())?.name ?? 'A job'} is detached on save.
            <button type="button" className="agent-schedules-link" disabled={busy} onClick={() => service.toggleJob(state.id, job.jobId, false)}>Undo</button></p>)}
          {service.canChangeJobsOf(state.id, record) && attachable.length > 0 && <div className="agent-schedules-attach">
            <select className="property-input" aria-label="Attach a Job" value={attaching} disabled={busy} onChange={event => setAttaching(event.target.value)}>
              <option value="">Attach a Job…</option>
              {attachable.slice(0, agentLimits.listRows).map(job => <option key={job.id} value={job.id}>{job.name}</option>)}
            </select>
            <button type="button" disabled={!attaching || busy} onClick={() => { service.toggleJob(state.id, attaching, true); setAttaching('') }}><Icon name="add" />Attach</button>
          </div>}
        </section>} />
      {!sharedAsRead && sharedNotice}
      <p className="field-note">Edits to the selected schedule save on their own, guarded by its version; the grid's Enabled switch saves at once.</p>
    </div>
    {state.confirmDelete && record && <div ref={confirmRef} className="agent-schedules-confirm" role="alertdialog" aria-label="Delete schedule" aria-describedby={confirmTextId}
      // Escape answers no, as Cancel does, and returns focus to the toolbar Delete button.
      onKeyDown={event => { if (event.key !== 'Escape' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return; event.preventDefault(); event.stopPropagation(); onCancelDelete() }}>
      <div id={confirmTextId} className="agent-schedules-confirm-text">
        <p>{schedulesText.deleteConfirm(record.name)}</p>
        {record.jobCount > 0 && <p className="field-note">{schedulesText.inUse(record.jobCount)}</p>}
      </div>
      <div className="agent-schedules-confirm-actions">
        <button type="button" className="danger" disabled={!service.canDelete(state.id)} onClick={() => { void service.confirmDelete(state.id) }}>Delete</button>
        <button ref={cancelRef} type="button" data-schedule-delete-cancel onClick={onCancelDelete}>Cancel</button>
      </div>
    </div>}
  </div>
}

interface GridProps {
  readonly documentId: string
  readonly rows: readonly AgentScheduleRecord[]
  readonly selected?: string
  /** The ids with unsaved changes, joined, so a keystroke in the editor leaves the grid as it is. */
  readonly edited: string
  readonly busy: boolean
  readonly service: SchedulesService
  /** The read the rows came from: whether each is read-only follows it. */
  readonly model: AgentSchedulesModel
  /** Whether the login is in SQLAgentOperatorRole, read after the schedules (AG-10): its Enabled switches follow the answer. */
  readonly operatorRole: boolean
  /** Which jobs use each schedule, by name, as far as the reads know them (scheduleJobNames). */
  readonly jobNames: ReadonlyMap<number, readonly string[]>
}
/** The Used by cell: a Shared tag where more than one job uses the schedule (from the Jobs count, listed or not), the first job's name and
 *  how many more, or the count while the jobs are not listed. Its title lists them all, and so does hidden text for screen readers. */
function UsedBy({ record, names, sysadmin }: { readonly record: AgentScheduleRecord; readonly names: readonly string[] | undefined; readonly sysadmin: boolean }) {
  if (!record.jobCount && !names?.length) return <td className="agent-schedules-usedby" />
  const known = names ?? []
  // A selected schedule's own read can be newer than the Jobs count: the larger counts, so the cell never says fewer than it lists.
  const count = Math.max(record.jobCount, known.length)
  const unseen = Math.max(0, count - known.length)
  // Sysadmin's read lists every job (selecting one reads nothing more): one it does not name is one Varia could not list.
  const unseenText = sysadmin ? schedulesText.sharedUnread(unseen, true) : schedulesText.sharedUnseen(unseen)
  const all = [...known, ...unseen > 0 && names ? [unseenText] : []]
  const title = !names ? (sysadmin ? schedulesText.usedByFailed : schedulesText.usedByUnread) : known.length ? all.join('\n') : sysadmin ? unseenText : schedulesText.noneYours
  const more = known.length ? count - 1 : 0
  // The name ellipsizes before ", +n", so a long first name never hides how many more there are.
  return <td className="agent-schedules-usedby" title={title}><span className="agent-schedule-usedby">
    {count > 1 && <><span className="agent-schedule-shared">{schedulesText.sharedTag}</span><span className="visually-hidden">: </span></>}
    <span className="agent-schedule-usedby-name">{known[0] ?? (names && unseen ? unseenText : schedulesText.jobCount(count))}</span>{more > 0 && <span className="agent-schedule-tag">, +{more}</span>}
    {more > 0 && <span className="visually-hidden"> ({all.join(', ')})</span>}
  </span></td>
}
const ScheduleGrid = memo(function ScheduleGrid({ documentId, rows, selected: current, edited, busy, service, model, jobNames }: GridProps) {
  const drafts = new Set(edited.split(',').filter(Boolean))
  const now = service.now(documentId)
  return <table className="agent-table borderless agent-schedules-grid" aria-label="Schedules" aria-rowcount={rows.length}>
    <thead><tr><th scope="col" className="agent-schedules-name">Name</th><th scope="col" className="agent-schedules-when">When</th><th scope="col">Enabled</th><th scope="col" className="num">Jobs</th><th scope="col" className="agent-schedules-usedby">Used by</th><th scope="col" className="agent-schedules-next">Next Run</th><th scope="col" className="agent-schedules-owner">Owner</th></tr></thead>
    <tbody>
      {rows.map(record => {
        const key = String(record.id), selected = current === key
        const toggle = service.canToggle(documentId, record)
        const switchId = `agent-schedules-${documentId}-enabled-${record.id}`
        const next = nextRunText(record, model, now)
        return <tr key={key} aria-selected={selected} data-disabled={record.enabled ? undefined : true} onClick={() => service.select(documentId, key)}>
          <td className="agent-schedules-name" title={record.name}><button type="button" className="agent-schedules-row" aria-current={selected || undefined} onClick={event => { event.stopPropagation(); service.select(documentId, key) }}>
            <span className="agent-schedules-row-name">{record.name}</span>{drafts.has(key) && <span className="dirty-dot" role="img" aria-label="Unsaved changes" title="Unsaved changes" />}</button></td>
          <td className="agent-schedules-when" title={scheduleWhen(record)}>{scheduleWhen(record)}</td>
          <td onClick={event => event.stopPropagation()}>
            <label htmlFor={switchId} className="visually-hidden">{`Enabled: ${record.name}`}</label>
            <Switch id={switchId} checked={record.enabled} disabled={!toggle || busy}
              onChange={checked => { void service.setEnabled(documentId, record.id, checked) }} />
          </td>
          <td className="num">{record.jobCount || <span className="agent-schedule-tag">unused</span>}</td>
          <UsedBy record={record} names={jobNames.get(record.id)} sysadmin={!!model.links} />
          <td className={next.muted ? undefined : 'agent-mono'}>{next.muted ? <span className="agent-schedule-tag">{next.text}</span> : next.text}</td>
          <td className="agent-mono agent-schedules-owner" title={record.owner}>{record.owner ?? ''}</td>
        </tr>
      })}
    </tbody>
  </table>
})

export default function SchedulesDocument({ documentId }: { readonly documentId: string }) {
  const service = useWorkbench().schedules
  const { documents } = useServiceSnapshot(service)
  const live = useDocumentLive(service, documentId)
  const state = documents[documentId]
  const model = state?.model
  const rows = useMemo(() => visibleSchedules(model, state?.view ?? 'all', state?.filter ?? '', state?.scheduleJobs), [model, state?.view, state?.filter, state?.scheduleJobs])
  // The Timeline rebuilds its model per filter (up to 40,000 runs): typing goes on at once and the Timeline follows when React has time.
  const timelineFilter = useDeferredValue(state?.filter ?? '')
  const timelineRead = useMemo(() => model && timelineFiltered(model, timelineFilter), [model, timelineFilter])
  const jobNames = useMemo(() => scheduleJobNames(model, state?.scheduleJobs), [model, state?.scheduleJobs])
  const refreshVerbs = useHeaderVerbs([{ command: 'agentSchedules.refresh', args: agentDocumentArgs(documentId, 'activeDocumentIsAgentSchedules'), label: 'Refresh' }])
  const filterBox = useRef<HTMLInputElement>(null), root = useRef<HTMLDivElement>(null), deleteButton = useRef<HTMLButtonElement>(null)
  const focusNext = useFocusNext()
  // A save turns the fields off, and a created or deleted schedule takes the one being edited away: the focus goes to the selected one's row.
  const heldFocus = useHeldFocus(root, () => state?.busy ? undefined : root.current?.querySelector<HTMLElement>('.agent-schedules-row[aria-current]') ?? filterBox.current)
  if (!state) return null
  const cancelDelete = () => { focusNext(() => deleteButton.current); service.cancelDelete(documentId) }
  const counts = { all: model?.schedules.length ?? 0, unused: model?.schedules.filter(record => record.jobCount === 0).length ?? 0, disabled: model?.schedules.filter(record => !record.enabled).length ?? 0 }
  const viewId = `agent-schedules-view-${documentId}`
  const modeId = `agent-schedules-mode-${documentId}`
  const filterId = `agent-schedules-filter-${documentId}`
  const busy = !!state.busy
  const timeline = state.mode === 'timeline'
  const newScheduleVerb: HeaderVerb = {
    key: 'new-schedule',
    label: 'New Schedule',
    title: 'New Schedule',
    icon: 'add',
    emphasis: 'primary',
    disabled: busy || !model || !live,
    run: () => service.newSchedule(documentId)
  }
  const tools = <>
    <span id={modeId} className="visually-hidden">View</span>
    <Segmented id={`${modeId}-seg`} labelledBy={modeId} value={state.mode ?? 'grid'} onChange={value => service.setMode(documentId, value as SchedulesMode)}
      segments={[{ value: 'grid', label: 'Grid' }, { value: 'timeline', label: 'Timeline' }]} />
  </>
  const failure = errorInDocument(state)
  const progress = state.busy ? schedulesText.busy[state.busy] : state.phase === 'loading' ? schedulesText.reading : undefined
  const body = <div ref={root} className="document-body agent-schedules-doc" {...heldFocus}>
    <div className="activity-pane-tools agent-schedules-tools" role="toolbar" aria-label="Schedules">
      <SearchField id={filterId} inputRef={filterBox} className="activity-filter-box" label="Filter Schedules or Jobs" placeholder="Filter Schedules or Jobs" maxLength={agentLimits.nameChars} value={state.filter}
        data-agent-schedules-focus onChange={text => service.setFilter(documentId, text)} />
      {!timeline && <>
        <span id={viewId} className="visually-hidden">Show</span>
        <Segmented id={`${viewId}-seg`} labelledBy={viewId} value={state.view} onChange={value => service.setView(documentId, value as SchedulesView)}
          segments={[{ value: 'all', label: `All ${counts.all}` }, { value: 'unused', label: `Unused ${counts.unused}` }, { value: 'disabled', label: `Disabled ${counts.disabled}` }]} />
        <span className="activity-tools-separator" aria-hidden="true" />
        <button type="button" className="activity-tool" disabled={busy || !live || !service.draft(documentId)} onClick={() => service.duplicate(documentId)}><Icon name="copy" />Duplicate</button>
        <button ref={deleteButton} type="button" className="activity-tool danger" disabled={!service.canDelete(documentId) || !!state.confirmDelete} onClick={() => service.askDelete(documentId)}><Icon name="trash" />Delete</button>
      </>}
      <span className="field-note agent-schedules-time">Times are server time</span>
    </div>
    {failure && <InlineError message={failure.message} code={failure.code} context={`Schedules on ${state.server}`} actions={[{ label: 'Retry', disabled: !service.canRefresh(documentId), run: () => service.refresh(documentId) }]} />}
    {model?.truncated && <p className="field-note">{schedulesText.truncated}</p>}
    {state.phase === 'loading' && !model ? <Skeleton /> : model && timeline && timelineRead ? <SchedulesTimeline documentId={documentId} model={timelineRead} filtered={!!timelineFilter.trim()} span={state.span ?? 'day'}
      onSpan={span => service.setSpan(documentId, span)} onOpenJob={name => service.openJob(documentId, name)} onOpenSchedule={id => service.openSchedule(documentId, id)} />
      : model && <ResizableSplit className="agent-schedules-split" mainClassName="agent-schedules-main" railClassName="agent-schedules-rail"
        storageKey="agent.schedules.detail" side="right" defaultWidth={472} minWidth={360} maxWidth={660} minOtherWidth={340} narrowStackWidth={680}
        label="Resize schedule detail" railLabel="Schedule detail" rail={<Detail key={state.selected ?? ''} state={state} service={service} onCancelDelete={cancelDelete} />}>
        <div className="agent-schedules-grid-wrap">
          <ScheduleGrid documentId={documentId} rows={rows} {...state.selected ? { selected: state.selected } : {}} edited={Object.keys(state.drafts).filter(key => service.draftChanged(documentId, key)).sort().join(',')} busy={busy}
            service={service} model={model} operatorRole={!!state.operatorRole} jobNames={jobNames} />
          {!rows.length && (model.schedules.length
            ? <EmptyState icon="agent-schedule" title="No schedules match the filters" detail={`Clear the filter box and choose All to see every schedule.${state.view === 'unused' ? ` ${schedulesText.unusedNote}` : ''}`}
              actions={[{ label: 'Clear filters', run: () => { service.setFilter(documentId, ''); service.setView(documentId, 'all'); filterBox.current?.focus() }, primary: true }]} />
            : <EmptyState icon="agent-schedule" title="No schedules yet" detail="This server has no shared schedule. Make one with New Schedule." />)}
          {rows.length > 0 && state.view === 'unused' && <p className="field-note agent-schedules-note">{schedulesText.unusedNote}</p>}
        </div>
      </ResizableSplit>}
  </div>
  return <DocumentFrameView id={`agent-schedules-${documentId}`} title="Schedules"
    crumbs={[{ label: state.server }, { label: 'SQL Server Agent' }]}
    state={<DocumentState progress={progress} unread={unreadNotice(state)} unreadLabel={schedulesText.unreadLabel} live={live} kept={keptNotice(state, 'schedules', live)} keptTarget={{ documentId, server: state.server, noun: 'schedules', isLive: () => service.live(documentId) }} room="00 schedules">
      {model && <StatusPill tone="neutral" icon={null} label={`${formatCount(model.schedules.length)} ${plural(model.schedules.length, 'schedule')}`} />}
    </DocumentState>}
    tools={tools} verbs={[...refreshVerbs, newScheduleVerb]} attributes={{ 'data-agent-schedules': documentId }} body={body} />
}
