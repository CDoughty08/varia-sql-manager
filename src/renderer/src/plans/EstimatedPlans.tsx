import { useCallback, useLayoutEffect, useMemo } from 'react'
import type { EstimatedPlanState } from '../services/queries'
import { commandDescriptor } from '../../../shared/commands/catalog'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { documentProvider } from '../documents'
import EmptyState from '../kit/EmptyState'
import PlanViewer from './PlanViewer'
import type { PlanMissingIndexTarget } from './PlanProperties'
import { resolvePlanSqlConnectionId } from './missing-index-script'

export default function EstimatedPlans({ state, tabId, visible, openQueryTab }: { state: EstimatedPlanState; tabId: string; visible: boolean; openQueryTab?(sql: string, target: PlanMissingIndexTarget): void }) {
  const { documents, queries, connections, planPreparation, panes } = useWorkbench()
  const estimate = visible && state.result ? state.requestId : undefined
  useLayoutEffect(() => {
    if (!estimate) return
    const view = panes.showPlan(tabId, 'estimate', estimate)
    return () => view.dispose()
  }, [panes, tabId, estimate])
  const pause = useCallback(() => panes.pausePlan(tabId, 'estimate', state.requestId), [panes, tabId, state.requestId])
  useServiceSelector(queries, snapshot => !!snapshot[tabId]?.running)
  const docState = useServiceSelector(documents, snapshot => {
    const tab = snapshot.documents.find(item => item.id === tabId)
    return tab ? `${tab.connectionId ?? ''}:${tab.multiMode ? 1 : 0}:${documentProvider(tab)}:${tab.database}` : ''
  })
  const connectionId = docState.split(':')[0]
  const tab = documents.get(tabId)
  useServiceSelector(documents, snapshot => snapshot.busy)
  const connState = useServiceSelector(connections, list => {
    const conn = connectionId ? list.find(item => item.id === connectionId) : undefined
    return conn ? `${conn.id}:${conn.providerId}:${conn.lost ? 1 : 0}:${conn.lifecycle?.state ?? ''}` : ''
  })
  const isBigQuery = documentProvider(tab) === 'bigquery' || connState.includes(':bigquery:')
  const canEstimate = !!tab && !tab.multiMode && !isBigQuery && queries.canExecute(tabId)
  const sources = useMemo(() => state.result?.plans.map((plan, index) => ({
    key: `${state.requestId}:${index}`, label: `Estimated plan ${index + 1} · Batch ${plan.batchNumber}, repetition ${plan.iteration}`,
    batchLabel: `Estimated · Batch ${plan.batchNumber}${plan.iteration > 1 ? `, repetition ${plan.iteration}` : ''}`,
    read: async () => plan.xml
  })) ?? [], [state.result, state.requestId])
  return <div className="estimated-plans" data-estimated-plan="">
    <div className="estimated-plan-context"><span><strong>Estimated · {state.mode === 'session' ? 'Query session' : 'Isolated'}</strong> · Submitted SQL is compiled without execution.{' '}
      {state.mode === 'session'
        ? 'Uses this tab’s temporary objects, SET options, impersonation and uncommitted changes. Capture resets @@ROWCOUNT and @@ERROR. SQL Server can roll back a transaction on cancellation or error, including with XACT_ABORT ON. Database context is restored. If cleanup fails, the session closes and its open transaction is rolled back.'
        : 'Uses an isolated connection with the query database and Varia defaults; local temporary objects, prior session SET options and uncommitted changes are unavailable.'}</span>
      <button type="button" disabled={!canEstimate} title={state.mode === 'session' ? 'Compile on a fresh connection' : 'Compile in this tab’s SQL session; resets @@ROWCOUNT and @@ERROR'}
        onClick={() => void queries.estimate(tabId, state.mode === 'session' ? 'isolated' : 'session')}>
        {state.mode === 'session' ? 'Estimate in isolation' : 'Estimate in query session'}
      </button>
    </div>
    {state.loading ? <EmptyState icon="loading" detail="Compiling estimated execution plans…" />
      : state.released ? <EmptyState icon="execution-plan" title="Estimated plan released" detail={`Varia released this estimate to free memory. In a connected SQL Server query outside Multi-Server mode, choose Query › ${commandDescriptor(state.mode === 'session' ? 'query.estimateSessionPlan' : 'query.estimatePlan').title} to compile the current SQL again.`} />
      : state.error ? <div role="alert"><EmptyState icon="error" title="Estimated plan unavailable" detail={state.error} /></div>
      : !sources.length ? <EmptyState icon="execution-plan" detail="SQL Server returned no estimated plan for this selection. Some statements do not produce a plan; temporary objects created by the selection are not created during estimation." />
      : <PlanViewer key={state.requestId} sources={sources} identity={'estimated:' + state.requestId} scope={tabId} visible={visible} onPause={estimate ? pause : undefined}
        connectionId={state.connectionId} database={state.result?.database}
        openQueryTab={openQueryTab ?? (documents.newQuery ? (sql, target) => {
          const conn = resolvePlanSqlConnectionId(target.connectionId, connections) ?? null
          documents.newQuery(sql, target.title, conn, target.database, false)
          documents.focusActive?.()
        } : undefined)}
        openDocument={(key, target) => {
        const index = sources.findIndex(source => source.key === key), plan = state.result?.plans[index]
        if (plan) { const doc = documents.openText({ name: `Estimated Plan ${index + 1}.sqlplan`, text: plan.xml, kind: 'sqlplan' }); if (target) planPreparation.requestXml(doc.id, { ...target, revision: undefined }); documents.focusActive() }
      }} />}
  </div>
}
