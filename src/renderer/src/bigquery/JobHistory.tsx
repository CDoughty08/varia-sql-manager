import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import { formatBytes, formatDollars, formatSlotTime } from '../../../shared/bigquery/cost'
import {
  customRange, jobTimeText, jobHistoryActiveFilters, jobHistoryStatusParts, moveCustomRange, jobHistoryProbe, parseStatements, jobHistoryRanges, jobHistoryStateLabels, jobHistoryStates, jobHistoryTitle, jobHistoryTypeLabels, jobHistoryTypes,
  type JobHistoryAction, type JobHistoryDetails, type JobHistoryHours
} from '../../../shared/bigquery/history'
import { liveProbes } from '../../../shared/live/catalog'
import { NoticeChip } from '../agent/DocumentState'
import { windows } from '../core/windows'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { Chip, ChipGroup } from '../kit/Chip'
import DocumentFrame from '../kit/DocumentFrame'
import EmptyState from '../kit/EmptyState'
import InlineError from '../kit/InlineError'
import { LivePill, StaleBadge } from '../kit/LivePill'
import Segmented from '../kit/Segmented'
import SearchField from '../kit/SearchField'
import StateChipPopover from '../kit/StateChipPopover'
import { LiveGridPane } from '../live/LiveGridPane'
import type { LiveSnapshot } from '../live/LiveService'
import { probePillStatus } from '../live/status'
import { useMenuTarget } from '../menus/useMenuTarget'
import { gridTarget } from '../grid/anchor'
import { useRuns } from '../search/SearchDetails'
import type { JobHistoryEnd, JobHistoryService, JobHistoryState } from './JobHistoryService'
import { isPerimeterRefusal, isPermissionRefusal } from '../../../shared/bigquery/errors'

const probeSpec = liveProbes[jobHistoryProbe]
const noSubscribe = () => () => {}
const noLive: LiveSnapshot = { status: 'connecting', probes: {}, connectionId: '' }
const noLiveSnapshot = () => noLive
const scopes = [{ value: 'mine', label: 'My jobs' }, { value: 'all', label: 'All users' }] as const
const readingText = 'Reading jobs…', pausedText = 'Paused before the jobs of this scope and range were read'
const rangeFieldId = (documentId: string) => `${documentId}-jobs-range`
/** Primary details-pane actions; Re-attach stands in for Open Results while the selected job is running, and rarer actions live in the More menu. */
const secondaryPaneActions: readonly { readonly action: JobHistoryAction; readonly command: 'bigquery.viewJobPlan' | 'bigquery.openJobSql'; readonly label: string }[] = [
  { action: 'viewPlan', command: 'bigquery.viewJobPlan', label: 'View Query Plan' },
  { action: 'openSql', command: 'bigquery.openJobSql', label: 'Open SQL' }
]
const normalizeErrorText = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '')
/** Formats a BigQuery job error without repeating a reason that the message already starts with (e.g. "notFound: Not found: …"). */
export function formatJobError(error: { readonly reason?: string; readonly message: string; readonly location?: string }): string {
  const duplicate = !!error.reason && normalizeErrorText(error.message).startsWith(normalizeErrorText(error.reason))
  const prefix = error.reason && !duplicate ? `${error.reason}: ` : ''
  const suffix = error.location ? ` (${error.location})` : ''
  return `${prefix}${error.message}${suffix}`
}

/** A filter field whose typing waits for Enter or leaving the field (each change lists or searches again); Escape puts back
 *  what applies, or clears a search box, and clearing a search box to empty applies at once. */
function CommitField({ id, label, value, draft: controlledDraft, onDraft, clearSeq, onCommit, type = 'text', placeholder, maxLength = 128, size }: {
  readonly id: string; readonly label: string; readonly value: string; readonly draft?: string; readonly onDraft?: (text: string) => void; readonly clearSeq?: number
  readonly onCommit: (text: string) => void; readonly type?: 'text' | 'search' | 'datetime-local'
  readonly placeholder?: string; readonly maxLength?: number
  /** Wider than the default 14 characters: medium fits a short list such as its placeholder, wide a search. */
  readonly size?: 'medium' | 'wide'
}) {
  const [localDraft, setLocalDraft] = useState(value)
  useEffect(() => { if (controlledDraft === undefined) setLocalDraft(value) }, [value, clearSeq, controlledDraft])
  const draft = controlledDraft ?? localDraft
  const setDraft = onDraft ?? setLocalDraft
  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') { event.preventDefault(); onCommit(draft) }
    else if (type !== 'search' && event.key === 'Escape' && draft !== value) { event.preventDefault(); event.stopPropagation(); setDraft(value) }
  }
  const change = (next: string) => {
    setDraft(next)
    if (type === 'search' && next === '' && value !== '') onCommit('')
  }
  return <span className="ssis-filter-field">
    <label htmlFor={id}>{label}</label>
    {type === 'search'
      ? <SearchField id={id} label={label} className={size ? `bq-jobs-field-${size}` : undefined} spellCheck={false} value={draft} maxLength={maxLength} placeholder={placeholder}
        onChange={change} onKeyDown={keyDown} onBlur={() => { if (draft !== value) onCommit(draft) }} />
      : <input id={id} type={type} spellCheck={false} value={draft} maxLength={maxLength} placeholder={placeholder} className={size ? `bq-jobs-field-${size}` : undefined}
        onChange={event => change(event.target.value)} onKeyDown={keyDown} onBlur={() => { if (draft !== value) onCommit(draft) }} />}
  </span>
}

/** A local time as the grid's Created column shows it, to the minute: how far back a loading range has come. */
const gridTime = (ms: number) => jobTimeText(ms).slice(0, 16)
/** Epoch ms as a datetime-local field's text, in local time. */
const localText = (ms: number) => gridTime(ms).replace(' ', 'T')
const dayMs = 24 * 60 * 60 * 1000

/** The Custom range's From and To, over the page from a button that is always there, so choosing Custom… moves no filter and no job. */
function CustomRange({ state, service, clearSeq, open, onOpenChange }: {
  readonly state: JobHistoryState; readonly service: JobHistoryService; readonly clearSeq: number; readonly open: boolean; readonly onOpenChange: (open: boolean) => void
}) {
  const { id, filters: { custom } } = state
  const move = (edge: 'from' | 'to') => (text: string) => {
    const next = custom && moveCustomRange(custom, edge, new Date(text).getTime(), Date.now())
    if (next) service.update(id, current => ({ ...current, custom: next }))
  }
  return <StateChipPopover open={open && !!custom} onOpenChange={onOpenChange} tone="info" placement="below" autoFocusPopover tabCloses triggerButton={{ size: 'dense' }} triggerDisabled={!custom}
    triggerAriaLabel="Custom range" triggerTitle={custom ? 'Change the custom range' : 'Choose Custom… to set a range'} triggerContent={<Icon name="edit" />} popoverClassName="bq-jobs-range" popoverAriaLabel="Custom range">
    {custom && <>
      <CommitField id={`${id}-jobs-from`} label="From" type="datetime-local" value={localText(custom.from)} clearSeq={clearSeq} onCommit={move('from')} />
      <CommitField id={`${id}-jobs-to`} label="To" type="datetime-local" value={localText(custom.to)} clearSeq={clearSeq} onCommit={move('to')} />
    </>}
  </StateChipPopover>
}

/** The filter bar: states and types as chips, the range, Started from Varia, the filter box and Clear filters. */
function Filters({ state, service, clearSeq, onClear }: { readonly state: JobHistoryState; readonly service: JobHistoryService; readonly clearSeq: number; readonly onClear: () => void }) {
  const { filters, id } = state
  const committedStatements = filters.statements.join(', ')
  const [statementsDraft, setStatementsDraft] = useState(committedStatements)
  const [searchDraft, setSearchDraft] = useState(state.text)
  useEffect(() => setStatementsDraft(committedStatements), [committedStatements, clearSeq])
  useEffect(() => setSearchDraft(state.text), [state.text, clearSeq])
  const [rangeOpen, setRangeOpen] = useState(false)
  const hasDraft = statementsDraft !== committedStatements || searchDraft !== state.text
  const withDrafts = (current: JobHistoryState['filters']): JobHistoryState['filters'] =>
    statementsDraft !== committedStatements ? { ...current, statements: parseStatements(statementsDraft) } : current
  const flushSearch = () => { if (searchDraft !== state.text) service.setText(id, searchDraft) }
  const updateWithDrafts = (change: (current: JobHistoryState['filters']) => JobHistoryState['filters']) => {
    service.update(id, current => change(withDrafts(current)))
    flushSearch()
  }
  const toggle = <T extends string>(list: readonly T[], value: T): T[] => list.includes(value) ? list.filter(item => item !== value) : [...list, value]
  const rangeValue = filters.custom ? 'custom' : String(filters.hours ?? 24)
  const preventBlur = (event: { preventDefault(): void }) => event.preventDefault()
  return <div className="ssis-filters" role="group" aria-label="Filters">
    <div className="ssis-filter-row" onMouseDown={preventBlur}>
      <span className="ssis-filter-label" aria-hidden="true">State</span>
      <ChipGroup label="State">
        {jobHistoryStates.map(value => <Chip key={value} label={jobHistoryStateLabels[value]} pressed={filters.states.includes(value)} onToggle={() => updateWithDrafts(current => ({ ...current, states: toggle(current.states, value) }))} />)}
      </ChipGroup>
    </div>
    <div className="ssis-filter-row" onMouseDown={preventBlur}>
      <span className="ssis-filter-label" aria-hidden="true">Type</span>
      <ChipGroup label="Type">
        {jobHistoryTypes.map(value => <Chip key={value} label={jobHistoryTypeLabels[value]} pressed={filters.types.includes(value)} onToggle={() => updateWithDrafts(current => ({ ...current, types: toggle(current.types, value) }))} />)}
      </ChipGroup>
    </div>
    <div className="ssis-filter-fields">
      <span className="ssis-filter-field">
        <label htmlFor={rangeFieldId(id)}>Range</label>
        <select id={rangeFieldId(id)} value={rangeValue} onChange={event => {
          if (event.target.value === 'custom') {
            // Custom starts as the last 24 hours, which the From and To fields then change.
            const now = Date.now(), custom = customRange(now - dayMs, now, now)!
            updateWithDrafts(({ hours: _hours, ...current }) => ({ ...current, custom }))
            setRangeOpen(true)
            return
          }
          const hours = Number(event.target.value) as JobHistoryHours
          updateWithDrafts(({ custom: _custom, ...current }) => ({ ...current, hours }))
        }}>
          {jobHistoryRanges.map(range => <option key={range.hours} value={range.hours}>{range.label}</option>)}
          <option value="custom">Custom…</option>
        </select>
        <CustomRange state={state} service={service} clearSeq={clearSeq} open={rangeOpen} onOpenChange={setRangeOpen} />
      </span>
      <CommitField id={`${id}-jobs-statements`} label="Statements" value={committedStatements} draft={statementsDraft} onDraft={setStatementsDraft} placeholder="SELECT, MERGE" maxLength={2048} size="medium"
        onCommit={text => { const statements = parseStatements(text); service.update(id, current => ({ ...current, statements })) }} />
      <label className="checkbox-label"><input type="checkbox" checked={filters.varia} onChange={event => { const varia = event.target.checked; updateWithDrafts(current => ({ ...current, varia })) }} /><span>Started from Varia</span></label>
      <CommitField id={`${id}-jobs-search`} label="Search" type="search" value={state.text} draft={searchDraft} onDraft={setSearchDraft} placeholder="Job ID, user, destination, SQL" size="wide" onCommit={text => service.setText(id, text)} />
      {filters.jobs?.length ? <span className="bq-jobs-pinned">{filters.jobs.length === 1 ? `Job ${filters.jobs[0].jobId}` : `${filters.jobs.length} jobs`}
        <button type="button" aria-label="Show every job" onMouseDown={preventBlur} onClick={() => updateWithDrafts(({ jobs: _jobs, ...current }) => current)}><Icon name="close" /></button></span> : null}
      <button type="button" className="ssis-filter-clear" disabled={jobHistoryActiveFilters(filters, state.text) === 0 && !hasDraft} onMouseDown={preventBlur}
        onClick={() => { setStatementsDraft(''); setSearchDraft(''); onClear() }}><Icon name="clear-all" />Clear filters</button>
    </div>
  </div>
}

/** Cancel Job's or Re-run's question, over the page beside the button that asks it, so the jobs under it stay where they are:
 *  Escape, the safe answer (Keep running, Don't Re-run, which has focus), a press elsewhere or another tab over the document do
 *  nothing to the job. `root` is the document. */
function JobConfirm({ state, service, root }: { readonly state: JobHistoryState; readonly service: JobHistoryService; readonly root: () => HTMLElement | null }) {
  const { confirm, id } = state
  // A hidden tab's document is unmounted, and the question with it: it does not stay pending where nobody can answer it.
  useEffect(() => () => service.answerConfirm(id, false, false), [service, id])
  return confirm ? <ConfirmPopover key={`${confirm.action}:${confirm.job.jobId}`} id={id} confirm={confirm} service={service} root={root} /> : null
}
const drawn = (element: Element | null | undefined): element is HTMLElement => !!element && element.getClientRects().length > 0
function ConfirmPopover({ id, confirm, service, root }: {
  readonly id: string; readonly confirm: NonNullable<JobHistoryState['confirm']>; readonly service: JobHistoryService; readonly root: () => HTMLElement | null
}) {
  const cancel = confirm.action === 'cancel', textId = `${id}-${confirm.action}-question`
  // Withdrawn while it has the focus (its connection was lost): the focus goes to the jobs, not nowhere.
  useLayoutEffect(() => () => { if (windows.activeElement()?.closest('.bq-jobs-confirm')) service.focus(id) }, [service, id])
  // The button pressed: the header's Cancel Job, or the details pane's More, which gets the focus back from its menu. From the
  // grid's menu Cancel Job's own button, or More for Re-run, which has none; else the header.
  const anchor = () => {
    const page = root(), buttons = [...page?.querySelectorAll<HTMLElement>(`${cancel ? '[data-command="bigquery.cancelJob"], ' : ''}.bq-jobs-actions [aria-haspopup="menu"]`) ?? []].filter(drawn)
    return buttons.find(button => button === button.ownerDocument.activeElement) ?? buttons[0] ?? [...page?.querySelectorAll<HTMLElement>('.document-header') ?? []].find(drawn) ?? page
  }
  return <StateChipPopover open anchor={anchor} tone="warning" placement="below" dismissOnModal={false} autoFocusPopover
    popoverClassName="ssis-stop-popover bq-jobs-confirm" popoverRole="alertdialog" popoverAriaLabel={cancel ? 'Cancel Job' : 'Re-run Job'} popoverAriaDescribedBy={textId}
    onOpenChange={(open, pressed) => {
      if (open) return
      // At once for a press elsewhere, so that what is pressed takes the focus next.
      if (pressed) root()?.querySelector<HTMLElement>('[role="grid"]')?.focus({ preventScroll: true })
      service.answerConfirm(id, false, !pressed)
    }}>
    <div className="ssis-stop-question">
      <Icon name="warning" className="state-chip-popover-icon" />
      <p id={textId}>{confirm.question}</p>
      <div className="ssis-stop-actions">
        <button type="button" className={cancel ? 'danger' : undefined} onClick={() => service.answerConfirm(id, true)}>{cancel ? 'Cancel Job' : 'Re-run'}</button>
        <button type="button" data-autofocus="" onClick={() => service.answerConfirm(id, false)}>{cancel ? 'Keep running' : "Don't Re-run"}</button>
      </div>
    </div>
  </StateChipPopover>
}

/** The grid row under the element a menu was asked for, from the grid that drew it (undefined outside a row). */
function pressedRow(container: Element, from: Element): number | undefined {
  for (let node: Element | null = from; node && container.contains(node); node = node.parentElement) {
    const hit = gridTarget(node, from)
    if (hit.registered) return hit.target?.row
  }
  return undefined
}

/** The status line, at its height from the start: a custom range's ends, how many jobs, whether the range holds more, how far a range still loading has come (with a meter), the
 *  locations not read. */
function StatusLine({ state, unread, onResume }: { readonly state: JobHistoryState; /** What it says before the range has a sample. */ readonly unread: string; /** Offered while paused before that, over jobs of what was read last. */ readonly onResume?: () => void }) {
  const { status, filters: { custom } } = state
  const meter = !!status?.loading && status.progress < 100
  const text = [...custom ? [`${gridTime(custom.from)} to ${gridTime(custom.to)}`] : [], ...status ? jobHistoryStatusParts(status, gridTime) : unread ? [unread] : []].join(' · ')
  return <div className="bq-jobs-status">
    {status && meter && <span className="bq-jobs-meter" role="progressbar" aria-label="Range loaded" aria-valuemin={0} aria-valuemax={100} aria-valuenow={status.progress}
      aria-valuetext={`${status.progress}% of the range`}><i style={{ width: `${status.progress}%` }} /></span>}
    <p title={text || undefined} aria-hidden={status && !meter || undefined}>{text}</p>
    {onResume && <button type="button" className="link-button" onClick={onResume}>Resume</button>}
    {/* The line for screen readers (the visible one is hidden from them while this holds it): always live, so a change is heard,
        and empty while the range loads (its counts change every sample; the meter reports progress), so the line is heard once
        the range is whole. */}
    <span className="visually-hidden" role="status">{(status ? meter : !onResume) ? '' : text}</span>
  </div>
}

function SqlText({ sql }: { readonly sql: string }) {
  const runs = useRuns(sql, 'googlesql')
  return <pre className="peek-definition bq-jobs-sql" tabIndex={0} aria-label="SQL">
    {runs.map((run, index) => run.style
      ? <span key={index} style={{ color: run.style.foreground, fontStyle: run.style.fontStyle.includes('italic') ? 'italic' : undefined, fontWeight: run.style.fontStyle.includes('bold') ? 'bold' : undefined }}>{run.text}</span>
      : run.text)}</pre>
}

const time = (ms?: number) => ms === undefined ? undefined : jobTimeText(ms)
export function Facts({ details, prices }: { readonly details: JobHistoryDetails; readonly prices: boolean }) {
  const job = details.job
  const bytes = (value?: number) => value === undefined ? undefined : prices ? `${formatBytes(value)} (${formatDollars(value)})` : formatBytes(value)
  const rows: [string, string | undefined][] = [
    ['Job ID', job.jobId], ['Location', job.location], ['State', jobHistoryStateLabels[job.state]], ['Statement', job.statement], ['User', job.user],
    ['Created', time(job.created)], ['Started', time(job.started)], ['Ended', time(job.ended)],
    // On-demand cost is from bytes billed; bytes processed carry no price.
    ['Bytes processed', job.processed === undefined ? undefined : formatBytes(job.processed)], ['Bytes billed', bytes(job.billed)], ['Slot time', job.slotMs === undefined ? undefined : formatSlotTime(job.slotMs)],
    ['Cache hit', job.cacheHit === undefined ? undefined : job.cacheHit ? 'Yes' : 'No'], ['Rows affected', job.rowsAffected?.toLocaleString('en-US')],
    ['Default dataset', job.dataset], ['Destination', job.destination], ['Maximum bytes billed', job.maximumBytesBilled === undefined ? undefined : formatBytes(job.maximumBytesBilled)],
    ['Session', job.session ? 'Ran in a session' : undefined], ['Labels', job.labels.length ? job.labels.map(label => `${label.key}=${label.value}`).join(', ') : undefined], ['Parent script', job.parentJobId]
  ]
  return <dl className="bq-jobs-facts">{rows.filter(([, value]) => value !== undefined && value !== '').map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
}

/** The details pane: the job's facts, its error, its full SQL and a script's statements, read with bigquery.jobs.get. */
function Details({ state, service, prices }: { readonly state: JobHistoryState; readonly service: JobHistoryService; readonly prices: boolean }) {
  const { commands, menus } = useWorkbench()
  const selected = state.selected, details = state.details
  const moreButton = useRef<HTMLButtonElement | null>(null)
  const registerMore = useMenuTarget<HTMLButtonElement>(() => service.detailsMenuTarget(state.id))
  const moreRef = useCallback((element: HTMLButtonElement | null) => { moreButton.current = element; registerMore(element) }, [registerMore])
  const menuFor = useServiceSnapshot(menus.menuFor)
  const reattach = selected ? service.actionState(state.id, 'reattach') : undefined
  const openAction = reattach?.enabled
    ? { action: 'reattach' as const, command: 'bigquery.reattachJob' as const, label: 'Re-attach' }
    : { action: 'openResults' as const, command: 'bigquery.openJobResults' as const, label: 'Open Results' }
  const visibleActions = [openAction, ...secondaryPaneActions] as const
  return <section className="bq-jobs-details" aria-label="Job details">
    <div className="bq-jobs-details-head">
      <strong>{selected ? selected.jobId : 'Job details'}</strong>
      <button type="button" className="icon-button" aria-label="Close details" onClick={() => service.closeDetails(state.id)}><Icon name="close" /></button>
    </div>
    {selected && <div className="bq-jobs-actions" role="group" aria-label="Job actions">
      {visibleActions.map(({ action, command, label }) => {
        const allowed = service.actionState(state.id, action)
        return <button key={action} type="button" data-command={command} className="ui-button" data-control-variant="secondary" data-control-size="dense" disabled={!allowed.enabled} title={allowed.reason}
          onClick={() => void commands.execute(command, { tabId: state.id }, 'toolbar')}>{label}</button>
      })}
      {service.canToggleStatements(state.id) && <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" aria-pressed={service.expanded(state.id, selected.jobId)}
        onClick={() => service.toggleExpanded(state.id, { jobId: selected.jobId, ...selected.location ? { location: selected.location } : {} })}>
        {service.expanded(state.id, selected.jobId) ? 'Hide statements in grid' : 'Show statements in grid'}</button>}
      <button type="button" ref={moreRef} className="ui-button icon-button" data-control-variant="secondary" data-control-size="dense" aria-label="More job actions"
        aria-haspopup="menu" aria-expanded={!!menuFor && menuFor === moreButton.current} title="More job actions"
        onClick={event => { menus.openForElement(event.currentTarget, { keyboard: event.detail === 0 }) }}><Icon name="ellipsis" /></button>
    </div>}
    <div className="bq-jobs-details-body">
      {!selected ? <EmptyState icon="history" title="No job selected" detail="Select a job to see its details." />
        : !details || details.loading || details.jobId !== selected.jobId ? <p className="peek-note">Loading the job…</p>
          : details.error ? <p className="peek-note error" role="alert">{selected.hidden && !isPerimeterRefusal(details.error.code, details.error.message) || isPermissionRefusal(details.error.code, details.error.message) ? `Details hidden by BigQuery. ${details.error.message}` : details.error.message}</p>
            : details.value && <>
              {details.value.job.hidden && <p className="peek-note">Details hidden by BigQuery: only the listed fields came back.</p>}
              <Facts details={details.value} prices={prices} />
              {details.value.job.error && <p className="peek-note error">{formatJobError(details.value.job.error)}</p>}
              {details.value.job.sql && <SqlText sql={details.value.job.sql} />}
              {details.value.job.sqlTruncated && <p className="peek-note">The SQL is longer than this pane shows. Open SQL in New Tab shows its first part.</p>}
              {details.value.children.length > 0 && <>
                <h3 className="bq-jobs-children-title">Statements ({details.value.children.length.toLocaleString('en-US')}{details.value.childrenMore ? '+' : ''})</h3>
                <ol className="bq-jobs-children">{details.value.children.map((child, idx) => <li key={child.jobId} className="bq-jobs-child">
                  <span className="bq-jobs-child-num">{idx + 1}.</span>
                  <span className="bq-jobs-child-state" data-state={child.state}>{jobHistoryStateLabels[child.state]}</span>
                  <span className="bq-jobs-child-stmt" title={child.statement}>{child.statement ?? ''}</span>
                  <span className="bq-jobs-child-text">{child.sql && <span className="bq-jobs-child-sql">{child.sql}</span>}<code>{child.jobId}</code></span>
                </li>)}</ol>
              </>}
              {details.value.childrenError && <p className="peek-note error">{details.value.childrenError}</p>}
            </>}
    </div>
  </section>
}

function Ended({ end, onRetry }: { readonly end: JobHistoryEnd; readonly onRetry: () => void }) {
  return <div className="agent-jobs-ended"><InlineError role="status" message={end.message} code={end.code} actions={[{ label: 'Retry', run: onRetry }]} /></div>
}

/**
 * A BigQuery Job History document: the header (where, the live pill and the verbs), My jobs or All users, the filter bar, the
 * status line, the live grid of jobs (newest first, a script's statements under it once shown) and the details pane. Its
 * service keeps every state; this only draws it.
 */
export default function JobHistory({ documentId }: { readonly documentId: string }) {
  const workbench = useWorkbench()
  const service = workbench.jobHistory
  const { documents } = useServiceSnapshot(service)
  useServiceSnapshot(service.context)
  const { values } = useServiceSnapshot(workbench.settings)
  const state = documents[documentId]
  const handle = service.handle(documentId)
  const [clearSeq, setClearSeq] = useState(0)
  const page = useRef<HTMLDivElement>(null)
  const clearAll = () => { setClearSeq(seq => seq + 1); service.clearFilters(documentId) }
  const live = useSyncExternalStore(handle?.subscribe ?? noSubscribe, handle?.getSnapshot ?? noLiveSnapshot, handle?.getSnapshot ?? noLiveSnapshot)
  const menuTarget = useMenuTarget<HTMLDivElement>((element, from) => service.gridMenuTarget(documentId, pressedRow(element, from)))
  if (!state || !handle) return <EmptyState className="workspace-empty" icon="history" title={jobHistoryTitle} detail="This document has closed." />
  const probe = live.probes[jobHistoryProbe]
  const rows = handle.table(jobHistoryProbe, 0)?.descriptor.rowsAvailable
  const end = service.ended(documentId)
  const failure = !end && probe?.state === 'failing' ? probe.error : undefined
  // An empty list is only called empty once the range and filters it shows have been read.
  const complete = service.complete(documentId), reading = !complete && (live.status === 'connecting' || live.status === 'live')
  const held = !complete && live.pausedBy === 'user'
  // The button goes with the pause: the focus moves to the jobs, not nowhere.
  const resume = () => { service.togglePause(documentId); service.focus(documentId) }
  // With no job to keep in place a failed read is what the list's area says; after that it is a chip in the header.
  const listError = failure && !rows && !complete ? failure : undefined, failureChip = listError ? undefined : failure
  const refusedAll = service.refused(documentId).all
  const prices = values['queryExecution.bigQuery.showCost'] !== 'bytes'
  const verbs = [
    { command: 'bigquery.cancelJob' as const, args: { tabId: documentId }, emphasis: 'danger' as const, label: 'Cancel Job' },
    { command: 'bigquery.jobDetails' as const, args: { tabId: documentId }, label: 'Details', pressed: state.detailsOpen },
    { command: 'bigquery.refreshJobs' as const, args: { tabId: documentId }, label: 'Refresh' },
    { command: 'bigquery.pauseJobs' as const, args: { tabId: documentId }, label: 'Pause' }
  ]
  const stale = !end && (probe?.state === 'stale' || probe?.state === 'failing') ? { since: probe.lastSampleAt ?? Date.now() } : undefined
  const filtered = jobHistoryActiveFilters(state.filters, state.text) > 0
  const scopeLabel = `${documentId}-jobs-scope`
  return <DocumentFrame id={`bq-jobs-${documentId}`} title={jobHistoryTitle} subtitle={state.filters.scope === 'all' ? 'All users' : 'My jobs'}
    crumbs={[{ label: state.label }, { label: state.project, title: `${state.project}, the billing project` }]}
    state={<>
      <LivePill {...probePillStatus(live, jobHistoryProbe, probeSpec.intervalMs.default)} />
      {failureChip && <NoticeChip label="Jobs not read" about="Jobs" text={failureChip.message} action={{ label: 'Retry', run: () => service.refresh(documentId) }} />}
      <span className="visually-hidden" role="status">{failureChip?.message}</span>
    </>}
    tools={<>
      {/* First in a row that ends at the right edge, so nothing after it moves as it comes and goes; styles.css puts it last where the row starts at the left. */}
      {stale && <StaleBadge updatedAt={probe?.lastSampleAt} stale={stale} />}
      <span id={scopeLabel} className="visually-hidden">Scope</span>
      <Segmented id={`${documentId}-jobs-scope-group`} labelledBy={scopeLabel} manual segments={scopes} value={state.filters.scope} onChange={value => service.setScope(documentId, value as 'mine' | 'all')}
        {...refusedAll ? { 'aria-describedby': `${documentId}-jobs-refused` } : {}} />
      {refusedAll && <span id={`${documentId}-jobs-refused`} className="visually-hidden">{refusedAll}</span>}
    </>} verbs={verbs} attributes={{ 'data-bq-jobs': documentId }}>
    <div className="agent-jobs bq-jobs" ref={page}>
      <JobConfirm state={state} service={service} root={() => page.current?.closest<HTMLElement>('[data-bq-jobs]') ?? null} />
      {end ? <Ended end={end} onRetry={() => service.refresh(documentId)} /> : <>
        <Filters state={state} service={service} clearSeq={clearSeq} onClear={clearAll} />
        <StatusLine state={state} unread={failure ? 'Jobs not read' : reading ? readingText : held ? pausedText : ''} {...held && rows && !state.status ? { onResume: resume } : {}} />
        <div className="bq-jobs-body">
          <div className="agent-jobs-grid" ref={menuTarget}>
            <LiveGridPane live={handle} probe={jobHistoryProbe} label="Jobs" contextMenu={false} state={service.gridState(documentId)} onGrid={grid => service.attachGrid(documentId, grid)}
              toneLabel={tone => tone === 'running' ? 'running' : tone === 'error' ? 'failed' : tone === 'muted' ? 'canceled' : undefined} />
            {listError ? <div className="empty-state agent-jobs-empty"><InlineError role="status" message={listError.message} code={listError.code} actions={[{ label: 'Retry', run: () => service.refresh(documentId) }]} /></div>
              : !rows && reading ? <EmptyState className="agent-jobs-empty" icon="history" title={readingText} />
              : !rows && held ? <EmptyState className="agent-jobs-empty" icon="debug-pause" title="Paused before the jobs were read" actions={[{ label: 'Resume', run: resume }]} />
              : rows === 0 && complete && <EmptyState className="agent-jobs-empty" icon="history"
                title={filtered ? 'No jobs match the filters' : state.filters.scope === 'all' ? 'No jobs in this range' : 'You ran no jobs in this range'}
                detail="Job History lists the billing project's jobs from BigQuery's own job history, which keeps 180 days."
                actions={filtered ? [{ label: 'Clear filters', run: clearAll, primary: true }]
                  : [{ label: 'Choose range', run: () => document.getElementById(rangeFieldId(documentId))?.focus() }]} />}
          </div>
          {state.detailsOpen && <Details state={state} service={service} prices={prices} />}
        </div>
      </>}
    </div>
  </DocumentFrame>
}
