// Job Activity Monitor's Change owner, Attach schedule and Change category forms (AG-3b, docs/sql-server-agent.md): under the list, for the jobs
// selected when the form opened. Change owner takes a login (the logins New Job's describe lists, for a sysadmin); Attach schedule picks
// a shared schedule as the job document's Schedules section does (search by name or by when, then its sentence, owner, next runs and
// jobs); Change category picks a job category and lists every job with its current and new category before anything is sent. Change or Attach closes the form and sends one request per job, each with its own result line. JobActivityService keeps every
// state; this only draws it.
import { memo, useId, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { agentBulkText } from '../../../shared/agent/bulk'
import { agentLimits } from '../../../shared/agent/catalog'
import { agentBulkTitles } from '../../../shared/agent/jobs'
import { categoryChanges, jobCategoryText } from '../../../shared/agent/categories'
import { momentOfText } from '../../../shared/actions/agent-schedule'
import { formatRun, freq, nextRuns, noRunsReason, scheduleMatches, scheduleSentence, scheduleWhen } from '../../../shared/agent/schedule'
import Icon from '../Icon'
import DialogFooter from '../kit/DialogFooter'
import InlineError from '../kit/InlineError'
import PropertyField, { fieldAria } from '../kit/PropertyField'
import { pickRows } from './JobSchedules'
import type { BulkForm, CategoryForm, JobActivityService } from './JobActivityService'

/** The jobs a form is for, by name: the first few, then how many more. */
function jobNames(jobs: readonly { readonly name: string }[]): string {
  const shown = jobs.slice(0, 4).map(job => job.name).join(', ')
  return jobs.length > 4 ? `${shown} and ${jobs.length - 4} more` : shown
}

interface FrameProps {
  readonly id: string
  readonly service: JobActivityService
  readonly form: BulkForm
  readonly title: string
  readonly submit: string
  readonly children: ReactNode
}

/** What both forms share: the title and jobs, the read's state, the value's controls, and Change or Attach with Cancel. Escape cancels. */
function FormFrame({ id, service, form, title, submit, children }: FrameProps) {
  const why = service.formUnavailable(id)
  const frame = useRef<HTMLElement>(null)
  // Where the monitor is shorter than its parts it scrolls: the whole form is brought into view, not only the field that takes the focus.
  useLayoutEffect(() => { frame.current?.scrollIntoView({ block: 'nearest' }) }, [form.key, form.state])
  const keyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    service.closeForm(id)
  }
  return <section ref={frame} className="agent-bulk agent-bulk-form" aria-label={title} data-bulk-form={form.verb} onKeyDown={keyDown}>
    <div className="agent-bulk-head">
      <strong>{title}</strong>
      <span title={form.jobs.map(job => job.name).join('\n')}>{jobNames(form.jobs)}</span>
    </div>
    <div className="agent-bulk-form-body">
      {form.state === 'loading' ? <p role="status" className="field-note">Reading…</p>
        : form.state === 'failed' ? <InlineError role="status" message={form.error ?? agentBulkText.readFailed} actions={[{ label: 'Retry', run: () => void service.retryForm(id) }]} />
        : children}
    </div>
    {/* As a dialog's footer: why the primary is off on the left, the primary then Cancel on the right; it stays in view while the body scrolls. */}
    <DialogFooter className="agent-bulk-form-footer" status={<span className="field-note">{form.state === 'ready' ? why ?? '' : ''}</span>}
      trailing={<>
        <button type="button" className="primary" disabled={!!why} title={why} onClick={() => void service.submitForm(id)}>{submit}</button>
        <button type="button" onClick={() => service.closeForm(id)}>Cancel</button>
      </>} />
  </section>
}

function OwnerFields({ id, service, form }: { readonly id: string; readonly service: JobActivityService; readonly form: Extract<BulkForm, { verb: 'changeOwner' }> }) {
  const inputId = useId()
  const denied = form.sysadmin === false
  const note = denied ? agentBulkText.ownerSysadmin : agentBulkText.ownerHint
  return <PropertyField id={inputId} label="New owner" note={note}>
    <input id={inputId} className="property-input agent-bulk-owner-input" type="text" list={`${inputId}-logins`} maxLength={agentLimits.nameChars} spellCheck={false} autoFocus value={form.owner} disabled={denied}
      {...fieldAria(inputId, { note })}
      onChange={event => service.setFormOwner(id, event.target.value)}
      onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void service.submitForm(id) } }} />
    {form.owners && <datalist id={`${inputId}-logins`}>{form.owners.map(login => <option key={login} value={login} />)}</datalist>}
  </PropertyField>
}

function ScheduleFields({ id, service, form }: { readonly id: string; readonly service: JobActivityService; readonly form: Extract<BulkForm, { verb: 'attachSchedule' }> }) {
  const searchId = useId()
  const model = form.model
  if (!model) return null
  const usable = model.schedules.filter(item => item.version !== undefined && !!item.modified)
  const matches = form.search.trim() ? usable.filter(item => scheduleMatches(item, form.search)) : usable
  const picked = form.picked === undefined ? undefined : model.schedules.find(item => item.id === form.picked)
  const now = momentOfText(model.now)
  const runs = picked && now ? nextRuns(picked, now, 5) : []
  const note = `${agentBulkText.scheduleHint}${model.sysadmin ? '' : ` ${agentBulkText.ownJobsOnly}`}`
  return <PropertyField id={searchId} label="Shared schedule" note={note}>
    <div className="agent-schedules agent-bulk-schedules">
      <div className="agent-schedule-list">
        <input id={searchId} className="property-input" type="search" placeholder="Search shared schedules" aria-label="Search shared schedules" maxLength={agentLimits.nameChars} autoFocus
          {...fieldAria(searchId, { note })}
          value={form.search} onChange={event => service.setFormSearch(id, event.target.value)} />
        {matches.length ? <ul aria-label="Shared schedules">
          {matches.slice(0, pickRows).map(item => <li key={item.id}>
            <button type="button" className="agent-schedule-item" aria-current={form.picked === item.id || undefined} onClick={() => service.pickFormSchedule(id, item.id)}>
              <Icon name="agent-schedule" />
              <span className="agent-schedule-item-text">
                <span className="agent-schedule-item-name">{item.name}{item.freqType === freq.idle && model.idleDefined === false && <span className="agent-schedule-tag"> · never runs</span>}</span>
                <span className="field-note">{scheduleWhen(item)}{item.enabled ? '' : ' · disabled'} · {item.jobCount} {item.jobCount === 1 ? 'job' : 'jobs'}</span>
              </span>
            </button>
          </li>)}
        </ul> : <p className="field-note">{form.search.trim() ? 'No shared schedule matches.' : 'This login sees no shared schedule.'}</p>}
        {matches.length > pickRows && <p className="field-note">{`Showing ${pickRows} of ${matches.length}: search to narrow them.`}</p>}
      </div>
      <div className="agent-schedule-detail">
        {picked ? <div className="agent-schedule-preview" role="region" aria-label={`Shared schedule ${picked.name}`}>
          <h3>{picked.name}<span className="field-note"> · {picked.enabled ? 'Enabled' : 'Disabled'}</span></h3>
          <p className="agent-schedule-sentence"><strong>{scheduleSentence(picked)}</strong>{picked.owner ? ` Owner: ${picked.owner}.` : ''}</p>
          <section aria-label="Next 5 runs">
            <h4>Next 5 runs <span className="field-note">server time</span></h4>
            {runs.length ? <ol className="agent-schedule-runs">{runs.map(run => <li key={`${run.date}-${run.time}`}>{formatRun(run)}</li>)}</ol>
              : <p className="field-note">{now ? noRunsReason(picked, now) : 'The server time was not read.'}</p>}
          </section>
          <p className="field-note">{picked.jobCount} {picked.jobCount === 1 ? 'job uses' : 'jobs use'} it now.</p>
        </div> : <p className="field-note">{agentBulkText.scheduleNone}</p>}
      </div>
    </div>
  </PropertyField>
}

/** Change category's picker and its confirmation: every job with its current category, an arrow and the new one, or why it is skipped. */
function CategoryFields({ id, service, form }: { readonly id: string; readonly service: JobActivityService; readonly form: CategoryForm }) {
  const selectId = useId()
  const categories = form.categories ?? []
  const chosen = form.category
  return <>
    <PropertyField id={selectId} label="New category" note={jobCategoryText.hint}>
      <select id={selectId} className="property-input agent-bulk-category-select" autoFocus value={chosen} {...fieldAria(selectId, { note: jobCategoryText.hint })}
        onChange={event => service.setFormCategory(id, event.target.value)}>
        <option value="" disabled>{jobCategoryText.empty}</option>
        {categories.map(category => <option key={category.name} value={category.name}>{`${category.name} (${category.jobs} ${category.jobs === 1 ? 'job' : 'jobs'})`}</option>)}
      </select>
    </PropertyField>
    <CategoryPreview jobs={form.jobs} chosen={chosen} />
  </>
}

/** Each job's current → new category. Memoised: it may list thousands of jobs, and the monitor redraws on every live sample. */
const CategoryPreview = memo(function CategoryPreview({ jobs, chosen }: { readonly jobs: CategoryForm['jobs']; readonly chosen: string }) {
  return <div className="agent-bulk-category-scroll">
    <table className="agent-table agent-bulk-category-preview" aria-label="Jobs to change">
      <thead><tr><th scope="col">Job</th><th scope="col">Current category</th><th scope="col"><span className="visually-hidden">Change</span></th><th scope="col">New category</th></tr></thead>
      <tbody>{jobs.map(job => {
        const same = !!chosen && job.category === chosen
        return <tr key={job.id} data-category-same={same || undefined}>
          <td>{job.name}</td>
          <td>{job.category ?? jobCategoryText.unknown}</td>
          <td>{chosen && !same ? <Icon name="arrow-right" /> : null}</td>
          <td>{!chosen ? '' : same ? jobCategoryText.skipped : chosen}</td>
        </tr>
      })}</tbody>
    </table>
  </div>
})

/** The open form of a Job Activity Monitor document, if any. */
export default function JobBulkForm({ id, service, form }: { readonly id: string; readonly service: JobActivityService; readonly form: BulkForm | undefined }) {
  if (!form) return null
  if (form.verb === 'changeCategory') {
    const changes = categoryChanges(form.jobs, form.category)
    return <FormFrame id={id} service={service} form={form} title={jobCategoryText.title(form.jobs.length)} submit={changes ? jobCategoryText.apply(changes) : agentBulkTitles.changeCategory.line}>
      <CategoryFields id={id} service={service} form={form} />
    </FormFrame>
  }
  if (form.verb === 'changeOwner') {
    return <FormFrame id={id} service={service} form={form} title={agentBulkText.ownerTitle(form.jobs.length)} submit="Change owner">
      <OwnerFields id={id} service={service} form={form} />
    </FormFrame>
  }
  return <FormFrame id={id} service={service} form={form} title={agentBulkText.scheduleTitle(form.jobs.length)} submit={agentBulkTitles.attachSchedule.line}>
    <ScheduleFields id={id} service={service} form={form} />
  </FormFrame>
}
