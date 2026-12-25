import { useEffect, useState } from 'react'
import EmptyState from '../kit/EmptyState'
import PlanViewer, { type PlanViewerProps } from '../plans/PlanViewer'
import type { PlanSource } from '../plans/sources'

/** One plan of the page: `key` names its query and plan, and is its viewer's identity. */
export interface StagedPlan { readonly key: string; readonly sources: readonly PlanSource[] }

/**
 * The plan of the selected query. The one before it stays, dimmed and out of reach, until the next has been fetched,
 * parsed and drawn under it, so going through the list never empties this part of the page. `waiting` says a plan may
 * still come; only without it is there none.
 */
export default function PlanStage({ plan, waiting, viewer }: { readonly plan: StagedPlan | undefined; readonly waiting: boolean; readonly viewer: Pick<PlanViewerProps, 'scope' | 'connectionId' | 'database' | 'openQueryTab'> }) {
  const [shown, setShown] = useState<StagedPlan>()
  // A viewer that found no room beside the old plan starts again once that has gone, every time it happens.
  const [restarts, setRestarts] = useState(0)
  const over = !plan && !waiting
  useEffect(() => { if (over) setShown(undefined) }, [over])
  const previous = over || shown?.key === plan?.key ? undefined : shown
  if (!plan && !previous) return <div className="qs-empty-surface">
    <EmptyState icon="execution-plan" title={waiting ? 'Loading execution plan…' : 'No plan XML available'}
      detail={waiting ? 'Fetching Showplan XML from Query Store.' : 'Select a plan to view its graphical execution plan.'} />
  </div>
  return <div className="qs-plan-stage" aria-busy={!!previous}>
    <span className="visually-hidden" role="status">{previous ? 'Loading execution plan…' : ''}</span>
    {[previous, plan].map(layer => layer && <div key={layer.key} className="qs-plan-layer" data-previous={layer === previous ? '' : undefined} inert={layer === previous}>
      <PlanViewer key={restarts} {...viewer} compact sources={layer.sources} identity={layer.key}
        onReady={layer === plan ? () => setShown(layer) : undefined}
        onPause={layer === plan && previous ? () => { setRestarts(count => count + 1); setShown(undefined); return () => {} } : undefined} />
    </div>)}
  </div>
}
