import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { formatBytes, formatSlotTime } from '../../../shared/bigquery/cost'
import { consoleJobLink, consoleTableLink, qualifiedJobId } from '../../../shared/bigquery/history'
import { maxClipboardText, type BigQueryDestinationTable, type BigQueryJobSummary } from '../../../shared/contracts'
import { bigQueryProject } from '../bigquery/JobHistoryService'
import { requestFrame } from '../core/windows'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { isLiveConnection } from '../services/connection-availability'
import { destinationQuerySql, destinationSqlRef, jobDetailFacts, shortDestinationDisplay, tempTableExpiry } from './bigquery-job-card'
import { entryNumber, type TabResults } from './ResultsService'
import { formatCount, plural } from './status'

const copiedResetMs = 1500

/** The connection a BigQuery job's actions use: the tab's (or multi-server target's) while it is live and on the job's billing project. */
export function jobLinkConnection(project: string, connectionId: string | undefined, connections: readonly Parameters<typeof bigQueryProject>[0][]): string | undefined {
  return connectionId && bigQueryProject(connections.find(item => item?.id === connectionId)) === project ? connectionId : undefined
}

function useCopyFeedback() {
  const [copiedId, setCopiedId] = useState<string | undefined>(undefined)
  const seq = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => { if (timer.current !== undefined) clearTimeout(timer.current) }, [])
  const copy = useCallback((id: string, text: string) => {
    const writer = typeof window !== 'undefined' ? window.varia?.writeClipboardText : undefined
    if (!writer || !text || text.length > maxClipboardText) return
    const token = ++seq.current
    void Promise.resolve(writer(text)).then(result => {
      if (seq.current !== token || !result?.ok) return
      setCopiedId(id)
      if (timer.current !== undefined) clearTimeout(timer.current)
      timer.current = setTimeout(() => {
        timer.current = undefined
        if (seq.current === token) setCopiedId(undefined)
      }, copiedResetMs)
    }).catch(() => {})
  }, [])
  return { copiedId, copy }
}

interface Props {
  readonly job: BigQueryJobSummary
  readonly tabId: string
  readonly connectionId?: string
  readonly targetLabel?: string
  readonly status?: TabResults['status']
  readonly elapsedMs?: number
  /** Compact inline fallback inside the Results pane's bottom MessagesStrip so the strip never crowds the grid. */
  readonly compact?: boolean
}

/**
 * Collapsible BigQuery Job Summary Card anchored inside Messages (Option B): surfaces the finished job's
 * anonymous temporary (or named) destination table with one-click Inspect Properties, Copy SQL Ref, Query in
 * New Tab, Insert in Editor, Copy Console Link, and an expandable Console-parity Job Information grid.
 */
const BigQueryJobCard = memo(function BigQueryJobCard({ job, tabId, connectionId, targetLabel, status, elapsedMs, compact }: Props) {
  const { commands, connections, documents, bigQueryProperties, settings } = useWorkbench()
  const connectionList = useServiceSnapshot(connections)
  const settingsSnapshot = useServiceSnapshot(settings)
  const prices = settingsSnapshot?.values['queryExecution.bigQuery.showCost'] !== 'bytes'
  const [expanded, setExpanded] = useState(false)
  const { copiedId, copy } = useCopyFeedback()
  const detailsId = useId()

  const qualifiedId = qualifiedJobId(job.project, job.jobId, job.location)
  const linked = jobLinkConnection(job.project, connectionId, connectionList)
  const liveConnection = useMemo(() => linked ? connectionList.find(item => item.id === linked && isLiveConnection(item)) : undefined, [linked, connectionList])
  const canQueryConnection = !!liveConnection
  const canInspectProperties = !!liveConnection && !!bigQueryProperties

  const destination = job.destination
  const childTables = job.childTables ?? []
  const expiry = useMemo(() => (destination?.temporary || childTables.some(child => child.destination.temporary)) ? tempTableExpiry(job) : undefined, [destination, childTables, job])
  const expired = !!expiry?.expired

  const openProperties = useCallback((target: BigQueryDestinationTable) => {
    if (!linked || !bigQueryProperties) return
    bigQueryProperties.openObject(linked, { kind: 'bqTable', project: target.project, dataset: target.dataset, name: target.table })
  }, [linked, bigQueryProperties])

  const openQueryTab = useCallback((target: BigQueryDestinationTable, label?: string) => {
    if (!liveConnection) return
    const sql = destinationQuerySql(target, job, label)
    const defaultDataset = target.project === liveConnection.server && !target.temporary ? target.dataset : liveConnection.database
    documents.newQuery(sql, undefined, liveConnection.id, defaultDataset)
    requestFrame(() => documents.boundEditor?.focus())
  }, [liveConnection, job, documents])

  const insertInEditor = useCallback((target: BigQueryDestinationTable) => {
    const text = destinationSqlRef(target)
    const editor = documents.boundEditor
    if (editor && documents.getSnapshot().activeId === tabId) {
      const selection = editor.getSelection()
      const model = editor.getModel()
      if (selection && model) {
        editor.pushUndoStop()
        editor.executeEdits('bigquery.insertTempTable', [{ range: selection, text, forceMoveMarkers: true }])
        editor.pushUndoStop()
        editor.focus()
        return
      }
    }
    const model = documents.getModel(tabId)
    if (model) {
      const lastLine = model.getLineCount()
      const lastColumn = model.getLineMaxColumn(lastLine)
      const prefix = model.getValueLength() > 0 && !model.getValue().endsWith('\n') ? '\n' : ''
      model.pushEditOperations([], [{
        range: { startLineNumber: lastLine, startColumn: lastColumn, endLineNumber: lastLine, endColumn: lastColumn },
        text: prefix + text
      }], () => null)
      documents.activate(tabId)
      requestFrame(() => documents.boundEditor?.focus())
    }
  }, [documents, tabId])

  const openJobHistory = useCallback(() => {
    if (!linked) return
    void commands.execute('bigquery.jobHistory', { bigQueryJobs: { connectionId: linked, jobs: [{ jobId: job.jobId, ...job.location ? { location: job.location } : {} }] } }, 'toolbar')
  }, [commands, linked, job.jobId, job.location])

  const jobConsoleUrl = consoleJobLink(job.project, job.jobId, job.location)
  const facts = useMemo(() => expanded ? jobDetailFacts(job, prices, elapsedMs) : [], [expanded, job, prices, elapsedMs])

  // Compact inline layout inside the Results pane's bottom MessagesStrip.
  if (compact) {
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
          <button type="button" className="bq-job-table-link" disabled={!canInspectProperties || expired}
            title={expired ? expiry?.title : canInspectProperties ? `Inspect in BigQuery Properties\n${destinationSqlRef(destination)}` : destinationSqlRef(destination)}
            onClick={() => openProperties(destination)}>
            {shortDestinationDisplay(destination)}
          </button>
        </pre>
        <button type="button" className="message-source-link" disabled={expired} title={`Copy ${destinationSqlRef(destination)}`}
          onClick={() => copy('compact-dest', destinationSqlRef(destination))}>
          <Icon name={copiedId === 'compact-dest' ? 'check' : 'copy'} /><span>{copiedId === 'compact-dest' ? 'Copied' : 'Copy SQL Ref'}</span>
        </button>
      </div>}
    </>
  }

  const badgeTone = status === 'failed' || status === 'timedOut' ? 'critical' : status === 'cancelled' ? 'warning' : 'success'
  const badgeIcon = badgeTone === 'critical' ? 'error' : badgeTone === 'warning' ? 'warning' : 'pass'
  const badgeLabel = badgeTone === 'critical' ? 'Job failed' : badgeTone === 'warning' ? 'Job cancelled' : job.cacheHit ? 'Cache hit' : 'Job completed'

  return <section className="bq-job-card" aria-label={`BigQuery job ${qualifiedId}`} data-bq-job-card="">
    <div className="bq-job-card-head">
      <div className="bq-job-card-identity">
        {targetLabel && <span className="message-target-tag">[{targetLabel}]</span>}
        <span className="bq-job-pill" data-tone={badgeTone}>
          <Icon name={badgeIcon} /><span>{badgeLabel}</span>
        </span>
        <span className="bq-job-id" title={qualifiedId}>
          <span className="bq-job-id-prefix">Job ID: </span>
          <span className="bq-job-id-value">{qualifiedId}</span>
        </span>
        <button type="button" className="bq-job-icon-btn" aria-label="Copy Job ID" title="Copy Job ID"
          onClick={() => copy('job-id', qualifiedId)}>
          <Icon name={copiedId === 'job-id' ? 'check' : 'copy'} />
        </button>
        {job.bytesProcessed !== undefined && <span className="bq-job-meta">· {formatBytes(job.bytesProcessed)} processed</span>}
        {job.slotMs !== undefined && <span className="bq-job-meta">· Slot: {formatSlotTime(job.slotMs)}</span>}
      </div>
      <div className="bq-job-card-actions">
        {linked && <button type="button" className="bq-job-btn" title="Open Job History filtered to this job" onClick={openJobHistory}>
          <Icon name="history" /><span>Show in Job History</span>
        </button>}
        <button type="button" className="bq-job-btn" title="Copy BigQuery Console job link to clipboard"
          onClick={() => copy('job-console', jobConsoleUrl)}>
          <Icon name={copiedId === 'job-console' ? 'check' : 'link-external'} />
          <span>{copiedId === 'job-console' ? 'Copied Link' : 'Console Link'}</span>
        </button>
        <button type="button" className="bq-job-btn bq-job-btn-outline" aria-expanded={expanded} aria-controls={detailsId}
          onClick={() => setExpanded(value => !value)}>
          <Icon name={expanded ? 'chevron-down' : 'chevron-right'} />
          <span>{expanded ? 'Hide job info' : 'Job details'}</span>
        </button>
      </div>
    </div>

    {destination && <div className="bq-job-dest" data-expired={expired || undefined}>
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
        <button type="button" className="bq-job-table-link" disabled={!canInspectProperties || expired}
          title={expired
            ? expiry?.title
            : canInspectProperties
              ? `Open in BigQuery Properties (free metadata read)\n${destinationSqlRef(destination)}`
              : `Connect to ${job.project} to inspect Properties\n${destinationSqlRef(destination)}`}
          onClick={() => openProperties(destination)}>
          {destinationSqlRef(destination)}
        </button>
      </div>
      <div className="bq-job-dest-actions">
        <button type="button" className="bq-job-btn bq-job-btn-primary" disabled={!canInspectProperties || expired}
          title={expired ? 'Temporary table expired after 24 hours' : canInspectProperties ? 'Open BigQuery Properties for this table' : `Connect to ${job.project} to inspect this table`}
          onClick={() => openProperties(destination)}>
          <Icon name="table" /><span>Inspect Properties</span>
        </button>
        <button type="button" className="bq-job-btn bq-job-btn-outline" disabled={expired}
          title={`Copy ${destinationSqlRef(destination)}`}
          onClick={() => copy('dest-ref', destinationSqlRef(destination))}>
          <Icon name={copiedId === 'dest-ref' ? 'check' : 'copy'} />
          <span>{copiedId === 'dest-ref' ? 'Copied' : 'Copy SQL Ref'}</span>
        </button>
        <button type="button" className="bq-job-btn bq-job-btn-outline" disabled={!canQueryConnection || expired}
          title={expired ? 'Temporary table expired' : canQueryConnection ? 'Open a new query tab selecting from this table' : `Connect to ${job.project} to query this table`}
          onClick={() => openQueryTab(destination)}>
          <Icon name="play" /><span>Query in New Tab</span>
        </button>
        <button type="button" className="bq-job-btn bq-job-btn-outline" disabled={expired}
          title="Insert backtick-quoted table reference into the active query editor"
          onClick={() => insertInEditor(destination)}>
          <Icon name="insert" /><span>Insert</span>
        </button>
        <button type="button" className="bq-job-icon-btn" aria-label="Copy BigQuery Console table link" title="Copy BigQuery Console table link to clipboard"
          onClick={() => copy('dest-console', consoleTableLink(job.project, destination.project, destination.dataset, destination.table))}>
          <Icon name={copiedId === 'dest-console' ? 'check' : 'link-external'} />
        </button>
      </div>
    </div>}

    {!destination && childTables.length > 0 && <div className="bq-job-children" data-expired={expired || undefined}>
      <div className="bq-job-children-head">
        <span className="bq-job-dest-kind">
          <Icon name="table" />
          <span>Script temporary tables ({formatCount(childTables.length)} {plural(childTables.length, 'result set')})</span>
        </span>
        {expiry && <span className="bq-job-pill" data-tone={expiry.expired ? 'critical' : 'warning'} title={expiry.title}>
          <Icon name={expiry.expired ? 'warning' : 'watch'} /><span>{expiry.label}</span>
        </span>}
      </div>
      <div className="bq-job-children-list">
        {childTables.map(child => {
          const refText = destinationSqlRef(child.destination)
          const childLabel = child.name ?? entryNumber({ number: child.resultIndex })
          const copyKey = `child-ref-${child.resultIndex}`
          const metaParts: string[] = []
          if (child.rows !== undefined) metaParts.push(`${formatCount(child.rows)} ${plural(child.rows, 'row')}`)
          if (child.bytesProcessed !== undefined) metaParts.push(formatBytes(child.bytesProcessed))
          return <div key={child.jobId + ':' + child.resultIndex} className="bq-job-child-row">
            <div className="bq-job-child-info">
              <span className="bq-job-child-index">{child.resultIndex}</span>
              <span className="bq-job-child-name">{childLabel}</span>
              {metaParts.length > 0 && <span className="bq-job-meta">({metaParts.join(' · ')})</span>}
              <button type="button" className="bq-job-table-link" disabled={!canInspectProperties || expired}
                title={expired ? expiry?.title : `Open in BigQuery Properties\n${refText}`}
                onClick={() => openProperties(child.destination)}>
                {shortDestinationDisplay(child.destination)}
              </button>
            </div>
            <div className="bq-job-dest-actions">
              <button type="button" className="bq-job-btn bq-job-btn-outline" disabled={!canInspectProperties || expired}
                onClick={() => openProperties(child.destination)}>
                <Icon name="table" /><span>Properties</span>
              </button>
              <button type="button" className="bq-job-btn bq-job-btn-outline" disabled={expired}
                onClick={() => copy(copyKey, refText)}>
                <Icon name={copiedId === copyKey ? 'check' : 'copy'} /><span>{copiedId === copyKey ? 'Copied' : 'Copy'}</span>
              </button>
              <button type="button" className="bq-job-btn bq-job-btn-outline" disabled={!canQueryConnection || expired}
                onClick={() => openQueryTab(child.destination, childLabel)}>
                <Icon name="play" /><span>Query</span>
              </button>
              <button type="button" className="bq-job-icon-btn" aria-label={`Insert ${childLabel} table reference`} title="Insert table reference in editor"
                disabled={expired} onClick={() => insertInEditor(child.destination)}>
                <Icon name="insert" />
              </button>
            </div>
          </div>
        })}
      </div>
    </div>}

    {expanded && <div id={detailsId} className="bq-job-details">
      <dl className="bq-job-facts">
        {facts.map(fact => <div key={fact.label} className="bq-job-fact">
          <dt>{fact.label}</dt>
          <dd className={fact.mono ? 'bq-job-mono' : undefined}>{fact.value}</dd>
        </div>)}
        {job.labels && job.labels.length > 0 && <div className="bq-job-fact">
          <dt>Labels</dt>
          <dd className="bq-job-labels">
            {job.labels.map(label => <span key={label.key} className="bq-job-label-chip">{label.key}={label.value}</span>)}
          </dd>
        </div>}
      </dl>
    </div>}
  </section>
})

export default BigQueryJobCard
