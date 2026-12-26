import { useCallback, useLayoutEffect, useMemo, useState } from 'react'
import type { EstimatedPlanState } from '../services/queries'
import { commandDescriptor } from '../../../shared/commands/catalog'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { documentProvider } from '../documents'
import Icon from '../Icon'
import EmptyState from '../kit/EmptyState'
import StateChipPopover from '../kit/StateChipPopover'
import { PlanHistoryEmptyState } from './PlanHistoryButton'
import PlanViewer from './PlanViewer'
import type { PlanMissingIndexTarget } from './PlanProperties'
import { resolvePlanSqlConnectionId } from './missing-index-script'

/** Whether this tab can be estimated now; the same rule as Query › Display Estimated Execution Plan. */
function useCanEstimate(tabId: string): boolean {
  const { documents, queries, connections } = useWorkbench()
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
  return !!tab && !tab.multiMode && !isBigQuery && queries.canExecute(tabId)
}

/**
 * How the plan was estimated, in the output's header: the chip names the mode and state, and its popover says what the mode
 * means and compiles again in the other one. A narrow pane cuts the chip off, so its tooltip names both
 * too. It is there whatever the estimate's state, so the graph keeps the whole pane.
 */
export function EstimatedPlanChip({ state, tabId }: { readonly state: EstimatedPlanState; readonly tabId: string }) {
  const { queries } = useWorkbench()
  const [open, setOpen] = useState(false)
  const canEstimate = useCanEstimate(tabId)
  const session = state.mode === 'session'
  const mode = session ? 'Query session' : 'Isolated'
  const status = state.loading ? ' · Compiling…' : state.released ? ' · Released' : state.error ? ' · Unavailable' : ''
  return <span className="output-status estimated-plan-status">
    <StateChipPopover open={open} onOpenChange={setOpen} tone="info" placement="below" align="end" autoFocusOnKeyboard
      triggerTitle={`How this plan was estimated: ${mode}${status}`} triggerDataAttributes={{ 'data-estimated-plan-mode': state.mode }}
      triggerContent={<><Icon name="info" /><span className="estimated-plan-status-text">Estimated · {mode}{status}</span></>}
      popoverClassName="estimated-plan-popover" popoverAriaLabel="How this plan was estimated">
      {dismiss => <>
        <strong>Estimated · {mode}</strong>
        <p>Submitted SQL is compiled without execution.{' '}
          {session
            ? 'Uses this tab’s temporary objects, SET options, impersonation and uncommitted changes. Capture resets @@ROWCOUNT and @@ERROR. SQL Server can roll back a transaction on cancellation or error, including with XACT_ABORT ON. Database context is restored. If cleanup fails, the session closes and its open transaction is rolled back.'
            : 'Uses an isolated connection with the query database and Varia defaults; local temporary objects, prior session SET options and uncommitted changes are unavailable.'}</p>
        <div className="estimated-plan-popover-actions">
          {/* aria-disabled, not disabled: it is unavailable while the query asks or runs, and a disabled button cannot take the focus back. */}
          <button type="button" className="ui-button" data-control-variant="secondary" aria-disabled={!canEstimate || undefined} title={session ? 'Compile on a fresh connection' : 'Compile in this tab’s SQL session; resets @@ROWCOUNT and @@ERROR'}
            onClick={() => { if (!canEstimate) return; dismiss(); void queries.estimate(tabId, session ? 'isolated' : 'session') }}>
            {session ? 'Estimate in isolation' : 'Estimate in query session'}
          </button>
        </div>
      </>}
    </StateChipPopover>
  </span>
}

export default function EstimatedPlans({ state, tabId, visible, openQueryTab }: { state: EstimatedPlanState; tabId: string; visible: boolean; openQueryTab?(sql: string, target: PlanMissingIndexTarget): void }) {
  const { documents, connections, planPreparation, panes } = useWorkbench()
  const estimate = visible && state.result ? state.requestId : undefined
  useLayoutEffect(() => {
    if (!estimate) return
    const view = panes.showPlan(tabId, 'estimate', estimate)
    return () => view.dispose()
  }, [panes, tabId, estimate])
  const pause = useCallback(() => panes.pausePlan(tabId, 'estimate', state.requestId), [panes, tabId, state.requestId])
  const sources = useMemo(() => state.result?.plans.map((plan, index) => ({
    key: `${state.requestId}:${index}`, label: `Estimated plan ${index + 1} · Batch ${plan.batchNumber}, repetition ${plan.iteration}`,
    batchLabel: `Estimated · Batch ${plan.batchNumber}${plan.iteration > 1 ? `, repetition ${plan.iteration}` : ''}`,
    read: async () => plan.xml
  })) ?? [], [state.result, state.requestId])
  return <div className="estimated-plans" data-estimated-plan="">
    {state.loading ? <EmptyState icon="loading" detail="Compiling estimated execution plans…" />
      : state.released ? <PlanHistoryEmptyState icon="execution-plan" title="Estimated plan released" detail={`Varia released this estimate to free memory. In a connected SQL Server query outside Multi-Server mode, choose Query › ${commandDescriptor(state.mode === 'session' ? 'query.estimateSessionPlan' : 'query.estimatePlan').title} to compile the current SQL again.`} />
      : state.error ? <PlanHistoryEmptyState icon="error" title="Estimated plan unavailable" detail={<span role="alert"><span className="visually-hidden">Estimated plan unavailable. </span>{state.error}</span>} />
      : !sources.length ? <PlanHistoryEmptyState icon="execution-plan" detail="SQL Server returned no estimated plan for this selection. Some statements do not produce a plan; temporary objects created by the selection are not created during estimation." />
      : <PlanViewer key={state.requestId} history sources={sources} identity={'estimated:' + state.requestId} scope={tabId} visible={visible} onPause={estimate ? pause : undefined}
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
