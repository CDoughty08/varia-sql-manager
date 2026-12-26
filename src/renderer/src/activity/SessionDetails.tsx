// The Details flyout (docs/activity-monitor.md, Session actions): a nonmodal panel over the monitor's right side for one session,
// showing the catalogue's sections (Identity and Now, the three texts, waits, transactions, tempdb, and locks on request),
// with Refresh, Copy and Close. The monitor goes on sampling under it; Escape anywhere in the monitor (its page handles the key) or Close
// cancels a read still running, and a focus that was in here goes back where it was, on the session's row.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { DetailsSection } from '../../../shared/activity/catalog'
import type { ActivityDetailsResult } from '../../../shared/activity/schema'
import { isElement, returnFocusTo } from '../core/focus'
import { useWorkbench } from '../core/WorkbenchContext'
import { LocalGrid } from '../grid/LocalGrid'
import Icon from '../Icon'
import { useFocusLost } from '../kit/focus-lost'
import InlineError from '../kit/InlineError'
import Skeleton from '../kit/Skeleton'
import { formatClock } from '../kit/format'
import { formatCount } from '../results/status'
import type { DetailsPanel } from './ActivityMonitorService'
import { planIcon } from './panes/PlanTools'
import { detailsJob, detailsState, detailsText, detailsTextOf, locksTable, sectionTitle, sessionRows, textNote, transactionsTable, waitsTable } from './session-actions'

export default function SessionDetails({ monitorId, details, planBusy = false }: { readonly monitorId: string; readonly details: DetailsPanel; readonly planBusy?: boolean }) {
  const { activity } = useWorkbench()
  const why = activity.offlineReason(monitorId), whyLine = why ? `\n${why}` : ''
  const [copied, setCopied] = useState<boolean>()
  const from = useRef<HTMLElement | null>(null)
  const panel = useFocusLost<HTMLElement>(() => {
    // The pane it was opened from may show another table by now, with a grid of its own.
    if (from.current?.isConnected) returnFocusTo(from.current, undefined, { raise: false })
    else activity.focusView(monitorId)
  })
  const { session, status, result, error } = details
  const titleId = `activity-${monitorId}-details-title`
  // Focus moves into the flyout when it opens on a session, so Escape and Tab work from there.
  useEffect(() => {
    const node = panel.current, active = node?.ownerDocument.activeElement
    // Mounted again by a tab switch, it finds the focus on the tab of another document: only the monitor's own is a way back.
    if (isElement(active) && !node?.contains(active) && node?.closest('[data-activity-monitor]')?.contains(active)) from.current = active
    node?.focus()
  }, [session.sessionId, session.loginTime]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setCopied(undefined), [details.read])
  // A control that had focus may go as a read settles (Load locks becomes the locks table, Retry the sections): focus
  // stays in the flyout, so Escape and Tab still work from where the person was.
  useEffect(() => {
    const node = panel.current
    if (!node) return
    const owner = node.ownerDocument
    const active = owner.activeElement
    if (!active || active === owner.body) node.focus()
  }, [status, details.locks])
  const close = () => activity.closeDetails(monitorId)
  const shown = result && detailsState(result)
  const copy = () => { if (result) void window.varia.writeClipboardText(detailsText(result, session.job)).then(answer => setCopied(answer.ok), () => setCopied(false)) }
  return <aside ref={panel} className="activity-details" role="dialog" aria-modal="false" aria-labelledby={titleId} tabIndex={-1} data-activity-details={session.sessionId}>
    <div className="activity-details-head">
      <h2 id={titleId} className="activity-details-title">Session {session.sessionId}{session.login && <span className="activity-details-login"> · {session.login}</span>}</h2>
      <button type="button" className="activity-tool icon-only" aria-label="View live plan" title={`View Live Plan (sys.dm_exec_query_statistics_xml)${whyLine}`} disabled={shown?.kind !== 'present' || planBusy || !!why} onClick={() => void activity.viewSessionPlan(monitorId, session, 'live')}><Icon name={planIcon('viewLivePlan')} /></button>
      <button type="button" className="activity-tool icon-only" aria-label="View cached plan" title={`View Cached Plan (sys.dm_exec_query_plan)${whyLine}`} disabled={shown?.kind !== 'present' || planBusy || !!why} onClick={() => void activity.viewSessionPlan(monitorId, session, 'cached')}><Icon name={planIcon('viewCachedPlan')} /></button>
      <button type="button" className="activity-tool icon-only" aria-label="Refresh details" title={`Read the session again${whyLine}`} disabled={status === 'loading' || !!why} onClick={() => activity.refreshDetails(monitorId)}><Icon name="refresh" /></button>
      <button type="button" className="activity-tool icon-only" aria-label="Copy details" title="Copy every section as text" disabled={shown?.kind !== 'present'} onClick={copy}><Icon name="copy" /></button>
      <button type="button" className="activity-tool icon-only" aria-label="Close details" title="Close (Escape)" onClick={close}><Icon name="close" /></button>
    </div>
    <p className="visually-hidden" role="status">{copied === undefined ? '' : copied ? 'Details copied.' : 'The details could not be copied.'}</p>
    <div className="activity-details-body">
      {status === 'loading' && !result && <Skeleton rows={8} label="Reading the session" />}
      {status === 'failed' && <InlineError message={`The session could not be read: ${error ?? 'unknown error'}`} actions={[{ label: 'Retry', run: () => activity.refreshDetails(monitorId) }]} />}
      {result && shown?.kind === 'departed' && <InlineError role="status" copy={false} message={shown.message ?? 'The session has ended.'} actions={[{ label: 'Close', run: close }]} />}
      {result && shown?.kind === 'error' && <InlineError code={result.error?.code} message={shown.message ?? 'The session could not be read.'} actions={[{ label: 'Retry', run: () => activity.refreshDetails(monitorId) }]} />}
      {result && shown?.kind === 'present' && <Sections monitorId={monitorId} details={details} result={result} />}
    </div>
    {result && <p className="activity-details-foot activity-note">
      {status === 'loading' ? 'Reading again…' : `Read ${result.readAt ? `at ${formatClock(new Date(result.readAt))} ` : ''}in ${formatCount(Math.round(result.elapsedMs))} ms`}
    </p>}
  </aside>
}

function Sections({ monitorId, details, result }: { readonly monitorId: string; readonly details: DetailsPanel; readonly result: ActivityDetailsResult }) {
  const { activity, commands } = useWorkbench()
  const offline = activity.offlineReason(monitorId)
  const problem = (section: DetailsSection) => result.sectionErrors?.find(item => item.section === section)
  const section = (id: DetailsSection, content: ReactNode, empty?: string) => {
    const failed = problem(id)
    return <section className="activity-details-section" aria-labelledby={`activity-${monitorId}-details-${id}`}>
      <h3 id={`activity-${monitorId}-details-${id}`}>{sectionTitle(id)}</h3>
      {failed ? <InlineError role="status" copy={false} code={failed.code} message={failed.message} /> : content ?? <p className="activity-note">{empty}</p>}
    </section>
  }
  const session = result.session!
  // AG-16: the Agent job step it runs, a link to the job's document where msdb named the job.
  const job = detailsJob(result, details.session.job)
  const openJob = () => { const why = activity.openJob(monitorId, details.session); if (why) commands.reportWarning(why) }
  // A table object is the grid's table: built once per answer, so a re-render (Copy's notice) keeps each grid's selection.
  const waits = useMemo(() => waitsTable(result.waits ?? []), [result.waits])
  const transactions = useMemo(() => transactionsTable(result.transactions ?? []), [result.transactions])
  const locks = useMemo(() => locksTable(result.locks ?? []), [result.locks])
  return <>
    {section('session', <dl className="activity-details-fields">
      {sessionRows(session).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
      {job && <div><dt>Job</dt><dd>{job.name
        ? <button type="button" className="activity-job-link" title={`Open job ${job.name} at its History`} onClick={openJob}>{job.text}</button>
        : <span title="msdb did not name this job to the login">{job.text}</span>}</dd></div>}
    </dl>)}
    {(['statement', 'batch', 'inputBuffer'] as const).map(id => {
      const text = detailsTextOf(result, id), note = text && textNote(text)
      const event = id === 'inputBuffer' && result.inputBuffer?.eventType ? `${result.inputBuffer.eventType}${result.inputBuffer.parameters ? ` · ${result.inputBuffer.parameters} parameters` : ''}` : undefined
      return <div key={id}>{section(id, text && text.text ? <>
        {event && <p className="activity-note">{event}</p>}
        <pre className="activity-details-text" tabIndex={0} aria-label={sectionTitle(id)}>{text.text}</pre>
        {note && <p className="activity-note">{note}</p>}
      </> : undefined, id === 'inputBuffer' ? 'No batch has been sent.' : 'No request is running.')}</div>
    })}
    {section('waits', <LocalGrid table={waits} label={sectionTitle('waits')} preset="card" empty="No waits since the session logged in." />)}
    {section('transactions', <>
      <LocalGrid table={transactions} label={sectionTitle('transactions')} preset="card" empty="No open transactions." />
      {result.transactionsTruncated && <p className="activity-note">Only the first transactions are listed.</p>}
    </>)}
    {section('tempdb', result.tempdb ? <dl className="activity-details-fields">
      <div><dt>User objects</dt><dd>{formatCount(result.tempdb.userObjectsKb)} KB</dd></div>
      <div><dt>Internal objects</dt><dd>{formatCount(result.tempdb.internalObjectsKb)} KB</dd></div>
    </dl> : undefined, 'No tempdb usage was read.')}
    {section('locks', details.locks === 'loaded'
      ? <>
        <LocalGrid table={locks} label={sectionTitle('locks')} preset="card" empty="The session holds no locks." />
        {result.locksTruncated && <p className="activity-note">Only the first lock groups are listed.</p>}
      </>
      : <div className="activity-details-load">
        <p className="activity-note">Reading locks is costly on a busy server, so they load only when asked.</p>
        <button type="button" disabled={details.locks === 'loading' || !!offline} title={offline} onClick={() => activity.loadLocks(monitorId)}>{details.locks === 'loading' ? 'Loading locks…' : 'Load locks'}</button>
      </div>)}
  </>
}
