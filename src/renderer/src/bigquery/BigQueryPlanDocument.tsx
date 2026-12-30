import { useLayoutEffect, useState } from 'react'
import type { BigQueryPlanTabState } from './BigQueryPlanService'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import EmptyState from '../kit/EmptyState'
import BigQueryPlanViewer, { statementPlanHelp } from './BigQueryPlanViewer'

/** Remounting a parked tab must neither make a metadata request nor fall back to an unverified script. */
function StatementPlan({ documentId, reveal }: { readonly documentId: string; readonly reveal: NonNullable<BigQueryPlanTabState['reveal']> }) {
  const { bigQueryPlans } = useWorkbench()
  const [plan] = useState(() => bigQueryPlans.statementPlan(reveal, documentId))
  useLayoutEffect(() => bigQueryPlans.mounted(reveal.revision), [bigQueryPlans, reveal])
  if (!plan) return <EmptyState icon="execution-plan" title="Plan no longer cached" detail={statementPlanHelp} />
  return <BigQueryPlanViewer jobId={plan.jobId} location={plan.location} initialPlan={plan} />
}

/** Standalone tab view for a BigQuery Query Plan opened from Job History or a statement hint. */
export default function BigQueryPlanDocument({ documentId }: { readonly documentId: string }) {
  const { bigQueryPlans } = useWorkbench()
  const entry = useServiceSelector(bigQueryPlans, snapshot => snapshot.tabs[documentId])
  if (!entry) return <EmptyState icon="execution-plan" title="Query plan closed" detail="This BigQuery query plan tab is no longer open." />
  return <div className="bq-plan-doc-host" data-bq-plan-tab={documentId} style={{ display: 'flex', flex: 1, minHeight: 0, minWidth: 0 }}>
    {entry.reveal ? <StatementPlan key={entry.reveal.revision} documentId={documentId} reveal={entry.reveal} />
      : <BigQueryPlanViewer connectionId={entry.connectionId} jobId={entry.jobId} location={entry.location} allUsers={entry.allUsers} />}
  </div>
}
