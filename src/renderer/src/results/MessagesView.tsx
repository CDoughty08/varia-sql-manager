import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { MessageEntry } from '../../../shared/contracts'
import { hasMultiSummary, type TabResults } from './ResultsService'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import type { Workbench } from '../core/workbench'
import Icon from '../Icon'
import BigQueryJobCard, { jobLinkConnection } from './BigQueryJobCard'
import { endedStatus } from './status'

export { jobLinkConnection }

const coordinatorFilter = '__coordinator__'

/** One message as SSMS prints it; errors in red. Entries never change once shown, so each renders once. */
const Message = memo(function Message({ entry, tabId, queryId, index, targetLabel, canReveal, commands, gestures }: {
  entry: MessageEntry; tabId: string; queryId: string; index: number; targetLabel?: string; canReveal: boolean
} & Pick<Workbench, 'commands' | 'gestures'>) {
  const args = entry.line === undefined ? undefined : { tabId, message: { queryId, index, line: entry.line } }
  const reveal = () => { if (canReveal) void commands.execute('output.revealError', args, 'toolbar') }
  return <div className="message-entry" data-target-key={entry.targetKey} onDoubleClick={event => {
    if (!(event.target as Element).closest('button') && gestures.matches('messages.revealError', event)) reveal()
  }}>
    {targetLabel && <span className="message-target-tag">[{targetLabel}]</span>}
    <pre className={entry.kind === 'error' ? 'msg error' : 'msg'}>{entry.text}</pre>
    {entry.kind === 'error' && entry.line !== undefined && <button type="button" className="message-source-link" disabled={!canReveal}
      title={canReveal ? `Go to line ${entry.line}` : 'The query text has changed since execution, or this source is no longer open.'} onClick={reveal}>
      <Icon name="go-to-file" /><span>Go to line {entry.line}</span>
    </button>}
  </div>
})

/** What Messages show after the last message: SSMS's line when SQL Server sent nothing (Varia's own notices do not
 *  count), then the completion time. */
export function messageTail(tab: Pick<TabResults, 'status' | 'messages' | 'notices' | 'summary'> & Partial<Pick<TabResults, 'multiSummary' | 'parseSummary'>>): string[] {
  if (tab.status === 'running') return []
  const lines = tab.messages.length - tab.notices === 0 && (tab.status === 'completed' || tab.status === 'closed') ? ['Commands completed successfully.'] : []
  const completedAt = tab.summary?.completedAt ?? tab.multiSummary?.completedAt ?? tab.parseSummary?.completedAt
  if (completedAt) lines.push('', 'Completion time: ' + completedAt)
  return lines
}

/**
 * The Messages view, and the Messages strip's open part: messages stream in as the script runs, SQL errors inline in SSMS's
 * two-line form and in red, then BigQuery job lines and the tail. On multi-server runs a server filter bar mounts as a
 * sibling OUTSIDE `[data-output-view="messages"]` so `Ctrl+A` selects only messages; `<Message index={originalIndex} />`
 * preserves each entry's unfiltered index in `tab.messages`, while `firstError` scrolls using the filtered array index.
 */
export default function MessagesView({ id, tabId, tab, firstError }: { id?: string; tabId: string; tab: TabResults; firstError?: boolean }) {
  const { commands, documents, queries, gestures } = useWorkbench()
  const subscribe = useCallback((listener: () => void) => {
    const content = documents.onDidChangeContent?.(tabId, listener) ?? documents.getModel(tabId)?.onDidChangeContent(listener)
    const changed = documents.subscribe(listener)
    return () => { content?.dispose(); changed() }
  }, [documents, tabId])
  const revision = () => documents.revision(tabId)
  useSyncExternalStore(subscribe, revision, revision)
  const tabDoc = useServiceSelector(documents, snapshot => snapshot.documents.find(doc => doc.id === tabId))
  const tabConnectionId = tabDoc?.connectionId
  const liveTargetConnections = useMemo(
    () => new Map((tabDoc?.multiTargets ?? []).map(target => [target.targetId, target.connectionId])),
    [tabDoc?.multiTargets]
  )

  const multi = hasMultiSummary(tab)
  const targets = multi ? tab.multi!.targets : []
  const runKey = `${tabId}\u0000${tab.queryId}`
  const [filterState, setFilterState] = useState<{ readonly runKey: string; readonly value: string }>({ runKey, value: 'all' })
  const setFilter = useCallback((value: string) => setFilterState({ runKey, value }), [runKey])
  const filter = filterState.runKey === runKey ? filterState.value : 'all'
  const hasCoordinatorLines = useMemo(() => multi && tab.messages.some(entry => entry.targetKey === undefined), [multi, tab.messages])
  const validFilter = filter === 'all'
    || (filter === coordinatorFilter && hasCoordinatorLines)
    || targets.some(target => target.targetKey === filter)
    ? filter
    : 'all'

  const targetLabels = useMemo(() => new Map(targets.map(target => [target.targetKey, target.label])), [targets])
  const errorCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const entry of tab.messages) {
      if (entry.kind !== 'error') continue
      const key = entry.targetKey ?? coordinatorFilter
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }, [tab.messages])
  const filtered = useMemo(() => {
    const indexed = tab.messages.map((entry, originalIndex) => ({ entry, originalIndex }))
    if (!multi || validFilter === 'all') return indexed
    if (validFilter === coordinatorFilter) return indexed.filter(item => item.entry.targetKey === undefined)
    return indexed.filter(item => item.entry.targetKey === validFilter)
  }, [tab.messages, multi, validFilter])

  const multiJobs = useMemo(() => {
    if (!multi || tab.status === 'running') return []
    return targets.filter(target => target.job && (validFilter === 'all' || validFilter === target.targetKey))
  }, [multi, tab.status, targets, validFilter])

  const ref = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)
  const shownError = useRef(-1)
  const lastRun = useRef(runKey)
  const lastFilter = useRef(validFilter)
  const tail = messageTail(tab)
  useLayoutEffect(() => {
    if (lastRun.current !== runKey) {
      lastRun.current = runKey
      shownError.current = -1
      atBottom.current = true
    }
    if (lastFilter.current !== validFilter) {
      lastFilter.current = validFilter
      shownError.current = -1
    }
    const element = ref.current
    if (!element) return
    const error = firstError ? filtered.findIndex(item => item.entry.kind === 'error') : -1
    if (error >= 0) {
      if (shownError.current === error) return
      shownError.current = error
      const line = element.children[error]
      if (line) element.scrollTop += line.getBoundingClientRect().top - element.getBoundingClientRect().top - element.clientTop
      return
    }
    if (atBottom.current) element.scrollTop = element.scrollHeight
  }, [filtered, tail.length, tab.summary?.job, multiJobs.length, firstError, runKey, validFilter])

  const resolvedStatus = endedStatus(tab.status, tab.closedFrom)
  const log = <div ref={ref} id={id} className="messages" role="log" aria-label="Messages" tabIndex={0} data-output-view="messages" data-tab-id={tabId} data-pane-focus="messages"
    onScroll={event => { const element = event.currentTarget; atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight <= 4 }}>
    {filtered.map(({ entry, originalIndex }) => <Message key={originalIndex} entry={entry} index={originalIndex} tabId={tabId} queryId={tab.queryId}
      targetLabel={multi && validFilter === 'all' && entry.targetKey ? targetLabels.get(entry.targetKey) ?? entry.targetKey : undefined}
      commands={commands} gestures={gestures}
      canReveal={entry.kind === 'error' && queries.sourceLine(tabId, tab.queryId, entry.line, entry.dialect) !== undefined} />)}
    {tail.map((line, index) => <pre key={'tail' + index} className="msg">{line || ' '}</pre>)}
    {tab.status !== 'running' && tab.summary?.job && <BigQueryJobCard key={`${tabId}:${tab.queryId}:${tab.summary.job.jobId}`}
      job={tab.summary.job} tabId={tabId} connectionId={tabConnectionId}
      status={resolvedStatus} elapsedMs={tab.summary.elapsedMs} compact={!!firstError} />}
    {multiJobs.map(target => {
      const liveConnectionId = liveTargetConnections.has(target.targetKey)
        ? (liveTargetConnections.get(target.targetKey) || undefined)
        : (target.connectionId || undefined)
      return <BigQueryJobCard key={`${tabId}:${tab.queryId}:${target.targetKey}:${target.job!.jobId}`}
        job={target.job!} tabId={tabId} connectionId={liveConnectionId}
        targetLabel={validFilter === 'all' ? target.label : undefined} status={target.phase}
        elapsedMs={target.elapsedMs} compact={!!firstError} />
    })}
  </div>

  if (!multi) return log

  // Compact <select> when targets > 6 or inside MessagesStrip (`firstError`) so pills never wrap and crowd the strip.
  const useSelect = targets.length > 6 || !!firstError
  const coordErrs = errorCounts.get(coordinatorFilter) ?? 0
  return <div className="messages-container" data-compact={firstError || undefined}>
    <div className="messages-filter-bar" role="region" aria-label="Filter messages by server">
      {useSelect
        ? <select className="messages-filter-select" aria-label="Filter messages by server" value={validFilter} onChange={event => setFilter(event.target.value)}>
            <option value="all">All servers ({tab.messages.length})</option>
            {hasCoordinatorLines && <option value={coordinatorFilter}>Coordinator{coordErrs > 0 ? ` (${coordErrs} ${coordErrs === 1 ? 'error' : 'errors'})` : ''}</option>}
            {targets.map(target => {
              const errs = errorCounts.get(target.targetKey) ?? 0
              return <option key={target.targetKey} value={target.targetKey}>{target.label}{errs > 0 ? ` (${errs} ${errs === 1 ? 'error' : 'errors'})` : ''}</option>
            })}
          </select>
        : <div className="messages-filter-pills" role="group" aria-label="Filter messages by server">
            <button type="button" className="messages-filter-pill" aria-pressed={validFilter === 'all'} onClick={() => setFilter('all')}>All</button>
            {hasCoordinatorLines && <button type="button" className="messages-filter-pill" aria-pressed={validFilter === coordinatorFilter} data-has-error={coordErrs > 0 || undefined}
              aria-label={coordErrs > 0 ? `Coordinator, ${coordErrs} ${coordErrs === 1 ? 'error' : 'errors'}` : undefined}
              onClick={() => setFilter(coordinatorFilter)}>
              <span>Coordinator</span>
              {coordErrs > 0 && <span className="messages-filter-err" aria-hidden="true">!</span>}
            </button>}
            {targets.map(target => {
              const errs = errorCounts.get(target.targetKey) ?? 0
              return <button key={target.targetKey} type="button" className="messages-filter-pill" aria-pressed={validFilter === target.targetKey} data-has-error={errs > 0 || undefined}
                aria-label={errs > 0 ? `${target.label}, ${errs} ${errs === 1 ? 'error' : 'errors'}` : undefined}
                onClick={() => setFilter(target.targetKey)}>
                <span>{target.label}</span>
                {errs > 0 && <span className="messages-filter-err" aria-hidden="true">!</span>}
              </button>
            })}
          </div>}
    </div>
    {log}
  </div>
}
