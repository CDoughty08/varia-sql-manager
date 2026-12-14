import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import EmptyState from '../kit/EmptyState'
import BigQueryPlanViewer from './BigQueryPlanViewer'

/** Standalone tab view for a BigQuery Query Plan opened from BigQuery Job History. */
export default function BigQueryPlanDocument({ documentId }: { readonly documentId: string }) {
  const { bigQueryPlans } = useWorkbench()
  const entry = useServiceSelector(bigQueryPlans, snapshot => snapshot.tabs[documentId])
  if (!entry) return <EmptyState icon="execution-plan" title="Query plan closed" detail="This BigQuery query plan tab is no longer open." />
  return <BigQueryPlanViewer connectionId={entry.connectionId} jobId={entry.jobId} location={entry.location} allUsers={entry.allUsers} />
}
