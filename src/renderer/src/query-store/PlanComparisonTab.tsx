import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import EmptyState from '../kit/EmptyState'
import PlanComparison from '../plans/PlanComparison'

/** Hosts Varia's native Pixi PlanComparison as a workbench document tab (used by 1-click Compare Plans… in Query Store). */
export default function PlanComparisonTab({ documentId }: { readonly documentId: string }) {
  const { queryStore, documents } = useWorkbench()
  const state = useServiceSelector(queryStore, s => s.comparisons[documentId])

  if (!state) {
    return (
      <div className="qs-empty-surface">
        <EmptyState icon="git-compare" title="Plan comparison unavailable" detail="The compared plans are no longer open." />
      </div>
    )
  }

  return (
    <PlanComparison
      documentId={documentId}
      initialInputs={state.inputs}
      active={true}
      close={() => { void documents.close(documentId) }}
    />
  )
}
