import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { maxQueryPlanDocuments } from '../../../shared/plans'
import { limits } from '../../../shared/ipc/wire/protocol'
import { entryTitle, type ResultSetEntry } from '../results/ResultsService'
import PlanViewer from './PlanViewer'
import type { PlanMissingIndexTarget } from './PlanProperties'
import { isPlanSqlConnection, resolvePlanSqlConnectionId } from './missing-index-script'
import { orderPlanEntries, type PlanSource } from './sources'
import { useWorkbench } from '../core/WorkbenchContext'
import type { QueryPlanState } from './QueryPlansService'
import type { ExternalStore } from '../core/types'

const noopSubscribe = () => () => {}

function useOptionalSelector<T, R>(store: ExternalStore<T> | undefined, select: (snapshot: T) => R, fallback: R): R {
  const subscribe = store?.subscribe ?? noopSubscribe
  const read = () => store?.getSnapshot ? select(store.getSnapshot()) : fallback
  return useSyncExternalStore(subscribe, read, read)
}

// A native Showplan result has one document. Unusual multi-row plan results can open further rows from their grid.
const maxXmlSources = limits.maxResultSets.max + maxQueryPlanDocuments

/** A plan document's name in the viewer's source list: a captured plan by its number, a plan a query returned by its
 *  result's title ("Result 2, plan 1", "Plans, Result 2, plan 1" when the query named it). */
export const planSourceLabel = (entry: Pick<ResultSetEntry, 'capturedPlan' | 'number' | 'descriptor'>, row: number, batchLabel?: string): string =>
  entry.capturedPlan ? `Plan ${entry.number}${batchLabel ? ` · ${batchLabel}` : ''}` : `${entryTitle(entry)}, plan ${row + 1}`

export default function ResultPlans({ queryId, tabId, plans, order, live, visible, openQueryTab }: { queryId: string; tabId: string; plans: readonly ResultSetEntry[]; order?: readonly number[]; live?: QueryPlanState; visible: boolean; openQueryTab?(sql: string, target: PlanMissingIndexTarget): void }) {
  const { commands, documents, planPreparation, queries, connections, panes } = useWorkbench()
  const displayed = live?.queryId === queryId ? live : undefined
  const liveId = visible && !displayed?.released ? displayed?.queryId : undefined
  useLayoutEffect(() => {
    if (!liveId) return
    const view = panes.showPlan(tabId, 'live', liveId)
    return () => view.dispose()
  }, [panes, tabId, liveId])
  const pause = useCallback(() => panes.pausePlan(tabId, 'live', queryId), [panes, tabId, queryId])
  // A new run can be waiting for safety checks while the prior plan is still visible. Only the displayed
  // run may supply the script target. The tab's current server and database may already belong to another run.
  const provenance = useOptionalSelector(queries, snapshot => {
    const run = snapshot[tabId]?.provenance
    return run?.queryId === queryId ? run : undefined
  }, undefined)
  const connectionId = useOptionalSelector(connections, list => {
    if (!provenance) return undefined
    const conn = list.find(item => item.id === provenance.connectionId)
    return isPlanSqlConnection(conn) ? provenance.connectionId : undefined
  }, undefined)
  const database = provenance?.database || undefined
  const navigating = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => navigating.current?.abort(), [])
  const subscribeHandles = useCallback((listener: () => void) => {
    const unsubs = plans.flatMap(entry => typeof entry.handle?.subscribe === 'function' ? [entry.handle.subscribe(listener)] : [])
    return () => { for (const unsub of unsubs) unsub() }
  }, [plans])
  const readHandlesKey = () => plans.map(entry => {
    const snapshot = entry.handle.getSnapshot()
    return `${entry.descriptor.generation}:${entry.descriptor.resultId}:${entry.key}:${snapshot.rowsAvailable}:${snapshot.state}`
  }).join('|')
  const key = useSyncExternalStore(subscribeHandles, readHandlesKey, readHandlesKey)
  const sources = useMemo(() => {
    const sources: (PlanSource & { entry: ResultSetEntry; row: number })[] = []
    for (const entry of orderPlanEntries(plans, order)) {
      const snapshot = entry.handle.getSnapshot()
      if (snapshot.state === 'lost' || snapshot.state === 'released') continue
      const { batchNumber, iteration, generation, resultId } = entry.descriptor
      const batchLabel = batchNumber ? `Batch ${batchNumber}${iteration > 1 ? `, repetition ${iteration}` : ''}` : undefined
      for (let row = 0; row < snapshot.rowsAvailable && sources.length < maxXmlSources; row++) {
        sources.push({
          entry, row, result: { generation, resultId }, key: `${generation}:${resultId}:${row}`, batchLabel, batchNumber, iteration,
          label: planSourceLabel(entry, row, batchLabel),
          read: async (signal: AbortSignal) => {
            const value = await entry.handle.getCell(row, 0, { signal })
            if (value.truncated) throw new Error('This plan was truncated while storing query results. Open its plan document to read the available XML.')
            if (value.isNull || value.error) throw new Error('This execution plan value is unavailable.')
            return value.text
          }
        })
      }
      if (sources.length === maxXmlSources) break
    }
    return sources
  }, [key, order, plans])
  return <PlanViewer key={queryId} history sources={sources} identity={'query:' + queryId} scope={tabId} visible={visible} live={displayed} onPause={liveId ? pause : undefined}
    connectionId={connectionId} database={database}
    openQueryTab={openQueryTab ?? (documents?.newQuery ? (sql, target) => {
      const targetConn = resolvePlanSqlConnectionId(target.connectionId, connections) ?? null
      documents.newQuery(sql, target.title, targetConn, target.database, false)
      documents.focusActive?.()
    } : undefined)}
    openDocument={(key, target) => {
    const source = sources.find(source => source.key === key)
    if (source && target) {
      if (navigating.current) return
      const stop = new AbortController(); navigating.current = stop
      void source.read(stop.signal).then(text => {
        if (stop.signal.aborted) return
        const doc = documents.openText({ name: 'Execution Plan.sqlplan', text, kind: 'sqlplan' }); planPreparation.requestXml(doc.id, { ...target, revision: undefined }); documents.focusActive()
      }).catch(error => { if (!stop.signal.aborted) commands.reportError(error instanceof Error ? error.message : 'The plan XML is unavailable.') })
        .finally(() => { if (navigating.current === stop) navigating.current = undefined })
    } else if (source) void commands.execute('output.openValue', { tabId, outputQueryId: queryId, outputEntry: { key: source.entry.key, result: source.entry.handle.key }, cell: { entry: source.entry.key, row: source.row, column: 0, capturedPlan: source.entry.capturedPlan } }, 'toolbar')
  }} />
}
