import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { formatBytes, formatSlotTime } from '../../../shared/bigquery/cost'
import { consoleJobLink, consoleTableLink, qualifiedJobId } from '../../../shared/bigquery/history'
import { maxClipboardText, type BigQueryDestinationTable, type BigQueryJobSummary, type MultiQueryTargetPhase } from '../../../shared/contracts'
import type { IconId } from '../../../shared/icons'
import { bigQueryProject } from '../bigquery/JobHistoryService'
import { observeResize, requestFrame } from '../core/windows'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { revealBy } from '../kit/document-frame'
import { isLiveConnection, type ConnectionAvailability } from '../services/connection-availability'
import { crossEngineBigQueryInsertEdit, destinationQuerySql, destinationSqlRef, jobDetailFacts, shortDestinationDisplay, tempTableExpiry } from './bigquery-job-card'
import type { JobCardState } from './messages-view-state'
import { entryNumber, type TabResults } from './ResultsService'
import { formatCount, plural } from './status'

const copiedResetMs = 1500
const compactChildLimit = 5
/** What must show of a card under its header for the header to stay over it: about three lines. */
const underHeaderPx = 48
/** What scrolls the cards: the dock's body, or the messages they follow where there is no dock. */
const cardView = '.messages-job-dock-body, .messages'

export type JobCardStatus = TabResults['status'] | MultiQueryTargetPhase

/** The connection a BigQuery job's actions use: the tab's (or multi-server target's) while it is live and on the job's billing project. */
export function jobLinkConnection(
  project: string,
  connectionId: string | undefined,
  connections: readonly (Parameters<typeof bigQueryProject>[0] & ConnectionAvailability)[]
): string | undefined {
  if (!connectionId) return undefined
  const found = connections.find(item => item?.id === connectionId)
  return isLiveConnection(found) && bigQueryProject(found) === project ? connectionId : undefined
}

function useCopyFeedback() {
  const [copiedId, setCopiedId] = useState<string | undefined>(undefined)
  const [announcement, setAnnouncement] = useState('')
  const seq = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => {
    seq.current++
    if (timer.current !== undefined) clearTimeout(timer.current)
  }, [])
  const copy = useCallback((id: string, label: string, text: string) => {
    const writer = typeof window !== 'undefined' ? window.varia?.writeClipboardText : undefined
    if (!writer || !text || text.length > maxClipboardText) return
    const token = ++seq.current
    void Promise.resolve(writer(text)).then(result => {
      if (seq.current !== token || !result?.ok) return
      setCopiedId(id)
      setAnnouncement(`Copied ${label} to clipboard.`)
      if (timer.current !== undefined) clearTimeout(timer.current)
      timer.current = setTimeout(() => {
        timer.current = undefined
        if (seq.current === token) {
          setCopiedId(undefined)
          setAnnouncement('')
        }
      }, copiedResetMs)
    }).catch(() => {})
  }, [])
  return { copiedId, announcement, copy }
}

function jobBadge(status: JobCardStatus | undefined, cacheHit: boolean | undefined): { readonly tone: 'success' | 'warning' | 'critical'; readonly icon: IconId; readonly label: string } {
  switch (status) {
    case 'failed': return { tone: 'critical', icon: 'error', label: 'Job failed' }
    case 'timedOut': return { tone: 'critical', icon: 'watch', label: 'Job timed out' }
    case 'commitInDoubt': return { tone: 'critical', icon: 'error', label: 'Commit in doubt' }
    case 'lost': return { tone: 'critical', icon: 'error', label: 'Backend stopped' }
    case 'cancelled': return { tone: 'warning', icon: 'debug-stop', label: 'Job canceled' }
    case 'rolledBack': return { tone: 'warning', icon: 'warning', label: 'Rolled back' }
    case 'completedWithErrors': return { tone: 'warning', icon: 'warning', label: 'Completed with errors' }
    case 'detached': return { tone: 'warning', icon: 'warning', label: 'Left running' }
    case 'superseded': return { tone: 'warning', icon: 'info', label: 'Re-attached elsewhere' }
    default: return { tone: 'success', icon: 'pass', label: cacheHit ? 'Cache hit' : 'Job completed' }
  }
}

interface Props {
  readonly state?: JobCardState
  readonly job: BigQueryJobSummary
  readonly tabId: string
  readonly connectionId?: string
  readonly targetLabel?: string
  readonly status?: JobCardStatus
  readonly elapsedMs?: number
  /** Compact inline fallback inside the Results pane's bottom MessagesStrip so the strip never crowds the grid. */
  readonly compact?: boolean
}

/**
 * Collapsible BigQuery Job Summary Card anchored inside Messages: surfaces the finished job's
 * anonymous temporary (or named) destination table with one-click Inspect Properties, Copy SQL Ref,
 * Query in New Tab, Insert in Editor, Copy Console Link, and an expandable Console-parity Job Information grid.
 */
const BigQueryJobCard = memo(function BigQueryJobCard({ state, job, tabId, connectionId, targetLabel, status, elapsedMs, compact }: Props) {
  const { commands, connections, documents, bigQueryProperties, settings } = useWorkbench()
  const connectionList = useServiceSnapshot(connections)
  const prices = useServiceSelector(settings, snapshot => snapshot.values['queryExecution.bigQuery.showCost'] !== 'bytes')
  const [expanded, setExpanded] = useState(state?.expanded ?? false)
  const [childrenOpen, setChildrenOpen] = useState(state?.childrenOpen ?? true)
  const toggled = useRef(false)
  const { copiedId, announcement, copy } = useCopyFeedback()
  const detailsId = useId()
  const childrenId = useId()
  const headRef = useRef<HTMLDivElement>(null)
  const detailsButtonRef = useRef<HTMLButtonElement>(null)
  const detailsRef = useRef<HTMLDivElement>(null)

  // The header wraps in a narrow pane; one that would cover a short pane whole scrolls away with its card instead.
  const fitHeader = useCallback(() => {
    const head = headRef.current, view = head?.closest<HTMLElement>(cardView)
    if (head && view) head.toggleAttribute('data-scrolls', view.clientHeight - head.offsetHeight < underHeaderPx)
  }, [])
  useLayoutEffect(() => {
    const head = headRef.current, view = head?.closest(cardView)
    if (!head || !view) return
    fitHeader()
    const watch = observeResize([head, view], fitHeader)
    return () => watch.dispose()
  }, [compact, fitHeader])
  useEffect(() => {
    const details = detailsRef.current, head = headRef.current, view = details?.closest<HTMLElement>(cardView)
    if (expanded && toggled.current && details && head && view) {
      // The dock has just grown for them. They open below a header that stays, their borders joined; only the dock's body scrolls.
      fitHeader()
      const covered = head.hasAttribute('data-scrolls') ? 0 : Math.max(0, head.offsetHeight - 1)
      const box = details.getBoundingClientRect(), top = view.getBoundingClientRect().top + view.clientTop
      view.scrollTop += revealBy(box.top, box.bottom, top + covered, top + view.clientHeight)
    }
    // Bring back the header, keeping its disclosure in view even if a wrapped header is taller than the dock.
    if (!expanded && toggled.current && head) {
      const card = head.closest<HTMLElement>('.bq-job-card'), body = head.closest<HTMLElement>(cardView)
      const button = detailsButtonRef.current
      if (card && body && button) {
        const bounds = body.getBoundingClientRect(), top = bounds.top + body.clientTop
        let delta = Math.min(0, card.getBoundingClientRect().top - top)
        if (head.offsetHeight > body.clientHeight) {
          // The split can end between pixels. clientHeight rounds up, which can clip the button's border.
          const bottom = Math.min(bounds.bottom, top + body.clientHeight), box = button.getBoundingClientRect()
          const inset = bottom - top >= box.height + 2 ? 1 : 0
          delta = Math.max(delta, Math.ceil(box.bottom + inset - bottom))
        }
        body.scrollTop += delta
      }
    }
    toggled.current = false
  }, [expanded, fitHeader])

  const qualifiedId = qualifiedJobId(job.project, job.jobId, job.location)
  const linked = jobLinkConnection(job.project, connectionId, connectionList)
  const liveConnection = useMemo(() => linked ? connectionList.find(item => item.id === linked && isLiveConnection(item)) : undefined, [linked, connectionList])
  const canQueryConnection = !!liveConnection
  const canInspectProperties = !!liveConnection && !!bigQueryProperties

  const destination = job.destination
  const childTables = job.childTables ?? []
  const hasAnyTemporary = !!destination?.temporary || childTables.some(child => child.destination.temporary)
  // Re-evaluated on render (and whenever expanded/state updates) so an idle tab never freezes an expired countdown.
  const expiry = hasAnyTemporary ? tempTableExpiry(job) : undefined
  const tempExpired = !!expiry?.expired

  const openProperties = useCallback((target: BigQueryDestinationTable) => {
    if (!liveConnection || !bigQueryProperties) return
    bigQueryProperties.openObject(liveConnection.id, { kind: 'bqTable', project: target.project, dataset: target.dataset, name: target.table })
  }, [liveConnection, bigQueryProperties])

  const openQueryTab = useCallback((target: BigQueryDestinationTable, label?: string) => {
    if (!liveConnection) return
    const sql = destinationQuerySql(target, job, label)
    const defaultDataset = target.project === liveConnection.server && !target.temporary ? target.dataset : liveConnection.database
    documents.newQuery(sql, undefined, liveConnection.id, defaultDataset)
    requestFrame(() => documents.focusActive())
  }, [liveConnection, job, documents])

  const insertInEditor = useCallback((target: BigQueryDestinationTable) => {
    const text = destinationSqlRef(target)
    const doc = documents.get(tabId)
    const crossSplit = doc?.multiMode === 'cross' && doc.crossView !== 'file'
    const crossFile = doc?.multiMode === 'cross' && doc.crossView === 'file'
    const pane: 'primary' | 'secondary' = crossSplit ? 'secondary' : 'primary'
    const targetModel = documents.modelFor(tabId, 'bigquery') ?? documents.getModel(tabId)
    if (!targetModel) return
    if (crossSplit) documents.setActivePane(tabId, 'secondary')
    const directEditor = documents.editorOf(tabId, pane)
    const fallbackBound = documents.boundEditor
    const editor = directEditor && directEditor.getModel() === targetModel
      ? directEditor
      : fallbackBound && fallbackBound.getModel() === targetModel && documents.ownsModel(tabId, fallbackBound.getModel())
        ? fallbackBound
        : undefined
    const selection = editor?.getSelection() ?? undefined
    const edit = crossFile
      ? crossEngineBigQueryInsertEdit(targetModel.getValue(), targetModel.getLineCount(), line => targetModel.getLineMaxColumn(line), text, selection)
      : selection
        ? { range: selection, text }
        : (() => {
            const lastLine = targetModel.getLineCount()
            const lastColumn = targetModel.getLineMaxColumn(lastLine)
            return {
              range: { startLineNumber: lastLine, startColumn: lastColumn, endLineNumber: lastLine, endColumn: lastColumn },
              text: (lastColumn > 1 ? '\n' : '') + text
            }
          })()
    if (editor) {
      editor.pushUndoStop()
      editor.executeEdits('bigquery.insertTempTable', [{ range: edit.range, text: edit.text, forceMoveMarkers: true }])
      editor.pushUndoStop()
      const movedLine = edit.text.startsWith('\n') ? edit.range.startLineNumber + 1 : edit.range.startLineNumber
      const movedCol = edit.text.startsWith('\n') ? edit.text.length : edit.range.startColumn + edit.text.length
      editor.setPosition({ lineNumber: movedLine, column: movedCol })
      editor.revealPositionInCenterIfOutsideViewport?.({ lineNumber: movedLine, column: movedCol })
      documents.activate(tabId)
      documents.focusActive()
      return
    }
    targetModel.pushStackElement()
    targetModel.pushEditOperations([], [{ range: edit.range, text: edit.text }], () => null)
    targetModel.pushStackElement()
    documents.activate(tabId)
    requestFrame(() => documents.focusActive())
  }, [documents, tabId])

  const openJobHistory = useCallback(() => {
    if (!linked) return
    void commands.execute('bigquery.jobHistory', { bigQueryJobs: { connectionId: linked, jobs: [{ jobId: job.jobId, ...job.location ? { location: job.location } : {} }] } }, 'toolbar')
  }, [commands, linked, job.jobId, job.location])

  const jobConsoleUrl = consoleJobLink(job.project, job.jobId, job.location)
  const facts = useMemo(() => expanded ? jobDetailFacts(job, prices, elapsedMs) : [], [expanded, job, prices, elapsedMs])
  const destExpired = !!destination?.temporary && tempExpired

  // Compact inline layout inside the Results pane's bottom MessagesStrip.
  if (compact) {
    const shownChildren = childTables.slice(0, compactChildLimit)
    const remainingChildren = childTables.length - shownChildren.length
    return <>
      <div className="message-entry message-job-line">
        {targetLabel && <span className="message-target-tag">[{targetLabel}]</span>}
        <pre className="msg">Job ID: {qualifiedId}</pre>
        {linked && <button type="button" className="message-source-link" title="Open Job History filtered to this job" onClick={openJobHistory}>
          <Icon name="history" /><span>Show in Job History</span>
        </button>}
      </div>
      {destination && <div className="message-entry message-job-line">
        {targetLabel && <span className="message-target-tag">[{targetLabel}]</span>}
        <pre className="msg">{destination.temporary ? 'Temporary table: ' : 'Destination table: '}
          <button type="button" className="bq-job-table-link" disabled={!canInspectProperties || destExpired}
            title={destExpired ? expiry?.title : canInspectProperties ? `Inspect in BigQuery Properties\n${destinationSqlRef(destination)}` : `Connect to ${job.project} to inspect Properties\n${destinationSqlRef(destination)}`}
            onClick={() => openProperties(destination)}>
            {shortDestinationDisplay(destination)}
          </button>
        </pre>
        <button type="button" className="message-source-link" disabled={destExpired} title={`Copy ${destinationSqlRef(destination)}`}
          onClick={() => copy('compact-dest', 'table SQL reference', destinationSqlRef(destination))}>
          <Icon name={copiedId === 'compact-dest' ? 'check' : 'copy'} /><span>{copiedId === 'compact-dest' ? 'Copied' : 'Copy SQL Ref'}</span>
        </button>
      </div>}
      {!destination && shownChildren.map(child => {
        const refText = destinationSqlRef(child.destination)
        const childLabel = child.name ?? entryNumber({ number: child.resultIndex })
        const childExpired = child.destination.temporary && tempExpired
        const copyKey = `compact-child-${child.resultIndex}`
        return <div key={child.jobId + ':' + child.resultIndex} className="message-entry message-job-line">
          {targetLabel && <span className="message-target-tag">[{targetLabel}]</span>}
          <pre className="msg">{childLabel}:{' '}
            <button type="button" className="bq-job-table-link" disabled={!canInspectProperties || childExpired}
              title={childExpired ? expiry?.title : canInspectProperties ? `Inspect in BigQuery Properties\n${refText}` : `Connect to ${job.project} to inspect Properties\n${refText}`}
              onClick={() => openProperties(child.destination)}>
              {shortDestinationDisplay(child.destination)}
            </button>
          </pre>
          <button type="button" className="message-source-link" disabled={childExpired} title={`Copy ${refText}`}
            onClick={() => copy(copyKey, `${childLabel} SQL reference`, refText)}>
            <Icon name={copiedId === copyKey ? 'check' : 'copy'} /><span>{copiedId === copyKey ? 'Copied' : 'Copy'}</span>
          </button>
        </div>
      })}
      {!destination && remainingChildren > 0 && <div className="message-entry message-job-line">
        {targetLabel && <span className="message-target-tag">[{targetLabel}]</span>}
        <pre className="msg">+{formatCount(remainingChildren)} more script {plural(remainingChildren, 'table')} in Messages.</pre>
      </div>}
      <div role="status" aria-live="polite" className="visually-hidden">{announcement}</div>
    </>
  }

  const badge = jobBadge(status, job.cacheHit)
  const headFacts = [
    ...job.bytesProcessed === undefined ? [] : [`${formatBytes(job.bytesProcessed)} processed`],
    ...job.slotMs === undefined ? [] : [`Slot: ${formatSlotTime(job.slotMs)}`]
  ]
  const allChildrenTemp = childTables.length > 0 && childTables.every(child => child.destination.temporary)
  const childrenHeading = allChildrenTemp ? 'Script temporary tables' : 'Script destination tables'
  const hasBody = !!destination || childTables.length > 0 || expanded

  return <section className="bq-job-card" aria-label={`BigQuery job ${qualifiedId}`} data-bq-job-card="" data-has-body={hasBody || undefined}>
    <div ref={headRef} className="bq-job-card-head">
      <div className="bq-job-card-identity">
        {targetLabel && <span className="message-target-tag">[{targetLabel}]</span>}
        <span className="bq-job-pill" data-tone={badge.tone}>
          <Icon name={badge.icon} /><span>{badge.label}</span>
        </span>
        <span className="bq-job-id" title={qualifiedId}>
          <span className="bq-job-id-prefix">Job ID: </span>
          <span className="bq-job-id-value">{qualifiedId}</span>
        </span>
        <button type="button" className="bq-job-icon-btn" aria-label="Copy Job ID" title="Copy Job ID"
          onClick={() => copy('job-id', 'Job ID', qualifiedId)}>
          <Icon name={copiedId === 'job-id' ? 'check' : 'copy'} />
        </button>
        {headFacts.length > 0 && <span className="bq-job-meta">{headFacts.join(' · ')}</span>}
      </div>
      <div className="bq-job-card-actions">
        {linked && <button type="button" className="bq-job-btn" title="Open Job History filtered to this job" onClick={openJobHistory}>
          <Icon name="history" /><span>Show in Job History</span>
        </button>}
        <button type="button" className="bq-job-btn" title="Copy BigQuery Console job link to clipboard"
          onClick={() => copy('job-console', 'Console job link', jobConsoleUrl)}>
          <Icon name={copiedId === 'job-console' ? 'check' : 'link-external'} />
          <span>{copiedId === 'job-console' ? 'Copied Link' : 'Console Link'}</span>
        </button>
        <button ref={detailsButtonRef} type="button" className="bq-job-btn bq-job-btn-outline" aria-expanded={expanded} aria-controls={detailsId}
          onClick={() => {
            if (state) state.expanded = !expanded
            toggled.current = true
            setExpanded(!expanded)
          }}>
          <Icon name={expanded ? 'chevron-down' : 'chevron-right'} />
          <span>{expanded ? 'Hide job details' : 'Job details'}</span>
        </button>
      </div>
    </div>

    {expanded && <div id={detailsId} ref={detailsRef} className="bq-job-details">
      <dl className="bq-job-facts">
        {facts.map(fact => <div key={fact.label} className="bq-job-fact" data-wide={fact.wide || undefined}>
          <dt>{fact.label}</dt>
          <dd>{fact.lead}{fact.mono ? <span className="bq-job-mono">{fact.value}</span> : fact.value}</dd>
        </div>)}
        {job.labels && job.labels.length > 0 && <div className="bq-job-fact">
          <dt>Labels</dt>
          <dd className="bq-job-labels">
            {job.labels.map(label => <span key={label.key} className="bq-job-label-chip">{label.key}={label.value}</span>)}
          </dd>
        </div>}
      </dl>
    </div>}

    {destination && <div className="bq-job-dest" data-expired={destExpired || undefined}>
      <div className="bq-job-dest-info">
        <div className="bq-job-dest-head">
          <span className="bq-job-dest-kind">
            <Icon name="table" />
            <span>{destination.temporary ? 'Temporary table' : 'Destination table'}</span>
          </span>
          {destination.temporary && expiry && <span className="bq-job-pill" data-tone={expiry.expired ? 'critical' : 'warning'} title={expiry.title}>
            <Icon name={expiry.expired ? 'warning' : 'watch'} /><span>{expiry.label}</span>
          </span>}
        </div>
        <button type="button" className="bq-job-table-link" disabled={!canInspectProperties || destExpired}
          title={destExpired
            ? expiry?.title
            : canInspectProperties
              ? `Open in BigQuery Properties (free metadata read)\n${destinationSqlRef(destination)}`
              : `Connect to ${job.project} to inspect Properties\n${destinationSqlRef(destination)}`}
          onClick={() => openProperties(destination)}>
          {destinationSqlRef(destination)}
        </button>
      </div>
      <div className="bq-job-dest-actions">
        <button type="button" className="bq-job-btn bq-job-btn-primary" disabled={!canInspectProperties || destExpired}
          title={destExpired ? 'Temporary table expired after 24 hours' : canInspectProperties ? 'Open BigQuery Properties for this table' : `Connect to ${job.project} to inspect this table`}
          onClick={() => openProperties(destination)}>
          <Icon name="table" /><span>Inspect Properties</span>
        </button>
        <button type="button" className="bq-job-btn bq-job-btn-outline" disabled={destExpired}
          title={`Copy ${destinationSqlRef(destination)}`}
          onClick={() => copy('dest-ref', 'table SQL reference', destinationSqlRef(destination))}>
          <Icon name={copiedId === 'dest-ref' ? 'check' : 'copy'} />
          <span>{copiedId === 'dest-ref' ? 'Copied' : 'Copy SQL Ref'}</span>
        </button>
        <button type="button" className="bq-job-btn bq-job-btn-outline" disabled={!canQueryConnection || destExpired}
          title={destExpired ? 'Temporary table expired' : canQueryConnection ? 'Open a new query tab selecting from this table' : `Connect to ${job.project} to query this table`}
          onClick={() => openQueryTab(destination)}>
          <Icon name="play" /><span>Query in New Tab</span>
        </button>
        <button type="button" className="bq-job-btn bq-job-btn-outline" disabled={destExpired}
          title="Insert backtick-quoted table reference into the active query editor"
          onClick={() => insertInEditor(destination)}>
          <Icon name="insert" /><span>Insert</span>
        </button>
        <button type="button" className="bq-job-icon-btn" disabled={destExpired} aria-label="Copy BigQuery Console table link" title="Copy BigQuery Console table link to clipboard"
          onClick={() => copy('dest-console', 'Console table link', consoleTableLink(job.project, destination.project, destination.dataset, destination.table))}>
          <Icon name={copiedId === 'dest-console' ? 'check' : 'link-external'} />
        </button>
      </div>
    </div>}

    {!destination && childTables.length > 0 && <div className="bq-job-children" data-expired={(allChildrenTemp && tempExpired) || undefined} data-collapsed={!childrenOpen || undefined}>
      <div className="bq-job-children-head">
        <button type="button" className="bq-job-children-toggle" aria-expanded={childrenOpen} aria-controls={childrenId}
          onClick={() => {
            if (state) state.childrenOpen = !childrenOpen
            setChildrenOpen(!childrenOpen)
          }}>
          <Icon name={childrenOpen ? 'chevron-down' : 'chevron-right'} />
          <span className="bq-job-dest-kind">
            <Icon name="table" />
            <span>{childrenHeading} ({formatCount(childTables.length)} {plural(childTables.length, 'result set')})</span>
          </span>
        </button>
        {hasAnyTemporary && expiry && <span className="bq-job-pill" data-tone={expiry.expired ? 'critical' : 'warning'} title={expiry.title}>
          <Icon name={expiry.expired ? 'warning' : 'watch'} /><span>{expiry.label}</span>
        </span>}
      </div>
      {childrenOpen && <div id={childrenId} className="bq-job-children-list">
        {childTables.map(child => {
          const refText = destinationSqlRef(child.destination)
          const childLabel = child.name ?? entryNumber({ number: child.resultIndex })
          const childExpired = child.destination.temporary && tempExpired
          const copyKey = `child-ref-${child.resultIndex}`
          const consoleKey = `child-console-${child.resultIndex}`
          const metaParts: string[] = []
          if (child.rows !== undefined) metaParts.push(`${formatCount(child.rows)} ${plural(child.rows, 'row')}`)
          if (child.bytesProcessed !== undefined) metaParts.push(formatBytes(child.bytesProcessed))
          return <div key={child.jobId + ':' + child.resultIndex} className="bq-job-child-row">
            <div className="bq-job-child-info">
              <span className="bq-job-child-index">{child.resultIndex}</span>
              <span className="bq-job-child-name">{childLabel}</span>
              {metaParts.length > 0 && <span className="bq-job-meta">({metaParts.join(' · ')})</span>}
              <button type="button" className="bq-job-table-link" disabled={!canInspectProperties || childExpired}
                title={childExpired
                  ? expiry?.title
                  : canInspectProperties
                    ? `Open in BigQuery Properties\n${refText}`
                    : `Connect to ${job.project} to inspect Properties\n${refText}`}
                onClick={() => openProperties(child.destination)}>
                {shortDestinationDisplay(child.destination)}
              </button>
            </div>
            <div className="bq-job-dest-actions">
              <button type="button" className="bq-job-btn bq-job-btn-outline" disabled={!canInspectProperties || childExpired}
                aria-label={`Inspect Properties for ${childLabel}`}
                title={childExpired ? 'Temporary table expired after 24 hours' : canInspectProperties ? `Open BigQuery Properties for ${childLabel}` : `Connect to ${job.project} to inspect this table`}
                onClick={() => openProperties(child.destination)}>
                <Icon name="table" /><span>Properties</span>
              </button>
              <button type="button" className="bq-job-btn bq-job-btn-outline" disabled={childExpired}
                aria-label={`Copy SQL reference for ${childLabel}`} title={`Copy ${refText}`}
                onClick={() => copy(copyKey, `${childLabel} SQL reference`, refText)}>
                <Icon name={copiedId === copyKey ? 'check' : 'copy'} /><span>{copiedId === copyKey ? 'Copied' : 'Copy'}</span>
              </button>
              <button type="button" className="bq-job-btn bq-job-btn-outline" disabled={!canQueryConnection || childExpired}
                aria-label={`Query ${childLabel} in New Tab`}
                title={childExpired ? 'Temporary table expired' : canQueryConnection ? `Open a new query tab selecting from ${childLabel}` : `Connect to ${job.project} to query this table`}
                onClick={() => openQueryTab(child.destination, childLabel)}>
                <Icon name="play" /><span>Query</span>
              </button>
              <button type="button" className="bq-job-icon-btn" aria-label={`Insert ${childLabel} table reference`} title={`Insert ${refText} into the active query editor`}
                disabled={childExpired} onClick={() => insertInEditor(child.destination)}>
                <Icon name="insert" />
              </button>
              <button type="button" className="bq-job-icon-btn" aria-label={`Copy BigQuery Console link for ${childLabel}`} title="Copy BigQuery Console table link to clipboard"
                disabled={childExpired} onClick={() => copy(consoleKey, `${childLabel} Console table link`, consoleTableLink(job.project, child.destination.project, child.destination.dataset, child.destination.table))}>
                <Icon name={copiedId === consoleKey ? 'check' : 'link-external'} />
              </button>
            </div>
          </div>
        })}
      </div>}
    </div>}
    <div role="status" aria-live="polite" className="visually-hidden">{announcement}</div>
  </section>
})

export default BigQueryJobCard
