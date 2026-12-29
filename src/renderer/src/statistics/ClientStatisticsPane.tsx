import { useMemo, useRef, useState } from 'react'
import { clientStatisticsHistoryLimit } from '../../../shared/client-statistics'
import type { LocalTableData } from '../../../shared/results/local-table'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { documentProvider, isQueryDocument } from '../documents'
import { LocalGrid } from '../grid/LocalGrid'
import { statisticsStatusWords as statusWords, statisticsTable } from './ClientStatisticsService'
import Icon from '../Icon'
import StateChipPopover from '../kit/StateChipPopover'

export default function ClientStatisticsPane({ tabId }: { tabId: string }) {
  const { queries, documents, commands } = useWorkbench(), service = queries.statistics
  const runs = useServiceSelector(service, snapshot => snapshot[tabId]) ?? []
  const selected = useServiceSelector(service, () => service.selected(tabId))
  const running = useServiceSelector(queries, snapshot => !!snapshot[tabId]?.running)
  const tab = useServiceSelector(documents, snapshot => snapshot.documents.find(item => item.id === tabId))
  const busy = useServiceSelector(documents, snapshot => snapshot.busy)
  const [notes, setNotes] = useState(false)
  // Keep the drawn cells when another execution starts without changing the displayed report.
  const shown = useRef<{ table: LocalTableData; text: string }>(undefined)
  const table = useMemo(() => {
    const built = selected && selected.status !== 'running' ? statisticsTable(runs, selected) : undefined
    if (!built) return undefined
    const text = JSON.stringify(built)
    if (shown.current?.text !== text) shown.current = { table: built, text }
    return shown.current.table
  }, [runs, selected])
  const resetArgs = tab ? {
    tabId,
    state: {
      activeDocumentIsQuery: isQueryDocument(tab),
      activeDocumentProvider: documentProvider(tab),
      activeDocumentIsMultiServer: !!tab.multiMode,
      queryRunning: running,
      documentBusy: busy
    }
  } : { tabId }
  const canReset = !!tab && isQueryDocument(tab) && !tab.multiMode && documentProvider(tab) !== 'bigquery' && !running && !busy && runs.length > 0
  return <div className="client-statistics">
    <div className="client-statistics-tools">
      <label>Execution <select className="ui-field" aria-label="Statistics execution" value={selected?.queryId ?? ''} disabled={!runs.length} onChange={event => service.select(tabId, event.target.value)}>
        {!runs.length && <option value="">No samples</option>}
        {runs.map(run => <option key={run.queryId} value={run.queryId}>Run {run.sequence} · {statusWords[run.status]} · {run.server ? run.server + ' / ' : ''}{run.database} · context {run.scope}{run.livePlan ? ' · live plan' : run.actualPlan ? ' · actual plan' : ''}</option>)}
      </select></label>
      <button type="button" className="ui-button" disabled={!canReset} onClick={() => void commands.execute('query.resetClientStatistics', resetArgs, 'toolbar')}>Reset Statistics</button>
    </div>
    {!selected ? <p>Turn on Include Client Statistics in the Query menu or toolbar, then execute a query.</p>
      : selected.status === 'running' ? <p role="status">Collecting statistics. The sample appears when execution ends.</p> : <>
        <p role="status">Run {selected.sequence}: {statusWords[selected.status]}. {selected.status !== 'completed' && 'Partial sample; counters may omit unfinished statements. '}{selected.sample?.unavailable}</p>
        {/* The results grid, unsorted: the rows are an ordered report, and Copy with Headers takes it as a table. */}
        {table && <LocalGrid table={table} state={service.gridState(selected)} label="Client statistics comparison" preset="page" sortable={false} fillColumn={table.columns.length - 1} suggestedName={`Client statistics run ${selected.sequence}`} />}
      </>}
    {/* Over the report, not under it: the table keeps its rows and the line its place, however short the pane. */}
    <StateChipPopover open={notes} onOpenChange={setNotes} tone="info" triggerClassName="client-statistics-notes" popoverClassName="client-statistics-notes-popover"
      popoverAriaLabel="Measurement scope, comparison rules and unavailable timings" autoFocusOnKeyboard tabCloses
      triggerContent={<><Icon name="info" /><span>Measurement scope, comparison rules and unavailable timings</span></>}>
      <p>Microsoft.Data.SqlClient measurements for this query connection only. Login, session setup, background monitoring and plan observer traffic are excluded. User SQL and its plan output are included.</p>
      <p>History keeps the last {clientStatisticsHistoryLimit} included executions in this query tab. Your chosen run stays selected until it leaves history. Each report remembers its scroll position and selected cells.</p>
      <p>Previous compares the preceding attempt in the selected connection, session, database and plan-capture context, separating live sampling from actual capture alone. Average uses successful runs in that context, where the measurement is available; failed, canceled, timed-out and unavailable runs are excluded.</p>
      <p>Server CPU, pure server execution time and renderer time: unavailable here. Provider timers include server waits and have millisecond resolution. Use execution plans or server statistics for server measurements; these timings do not measure painting the grid.</p>
    </StateChipPopover>
  </div>
}
