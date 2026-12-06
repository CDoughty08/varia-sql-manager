import { useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import type { PlanNode } from '../../../shared/plans'
import type { Rect } from './geometry'
import { discrepancyLabel, formatCostPercent, formatPlanMetric, type OperatorCostInfo } from './diagnostics'
export { formatPlanMetric } from './diagnostics'

function cardPosition(anchor: Rect, card: DOMRect, viewport: HTMLElement): { left: number; top: number } {
  const margin = 8, gap = 8
  const right = anchor.x + anchor.width + gap, left = anchor.x - gap - card.width
  const bottom = anchor.y + anchor.height + gap, top = anchor.y - gap - card.height
  const maxLeft = viewport.clientWidth - margin - card.width
  const maxTop = viewport.clientHeight - margin - card.height
  let x = anchor.x, y = anchor.y
  if (right <= maxLeft) x = right
  else if (left >= margin) x = left
  else y = bottom <= maxTop || top < margin ? bottom : top
  return { left: Math.max(margin, Math.min(maxLeft, x)), top: Math.max(margin, Math.min(maxTop, y)) }
}

export function PlanHoverCardContent({ node, cost }: { node: PlanNode; cost?: OperatorCostInfo }) {
  const hasRuntime = [node.actualRows, node.elapsedMs, node.cpuMs, node.executions].some(value => value !== null)
  const operatorCostText = cost
    ? cost.statementPct !== undefined ? `${formatCostPercent(cost.statementPct)} (${formatPlanMetric(cost.ownCost)})` : formatPlanMetric(cost.ownCost)
    : undefined
  const stats = [
    ...operatorCostText !== undefined ? [{ label: 'Estimated operator cost · optimizer', text: operatorCostText }] : [],
    ...node.estimatedCost !== null ? [{ label: 'Estimated subtree cost · optimizer', text: formatPlanMetric(node.estimatedCost) }] : [],
    ...node.elapsedMs !== null ? [{ label: 'Elapsed · max thread', text: `${formatPlanMetric(node.elapsedMs)} ms` }] : [],
    ...node.cpuMs !== null ? [{ label: 'CPU · all threads', text: `${formatPlanMetric(node.cpuMs)} ms` }] : [],
    ...node.executions !== null ? [{ label: 'Executions · all threads', text: formatPlanMetric(node.executions) }] : []
  ]

  return <>
    <div className="plan-hover-heading"><strong>{node.physicalOp}</strong>{node.nodeId && <span>Node {node.nodeId}</span>}</div>
    {node.logicalOp && node.logicalOp !== node.physicalOp && <div className="plan-hover-logical">{node.logicalOp}</div>}
    {node.object && <div className="plan-hover-object">{node.object}</div>}
    <dl className="plan-hover-rows">
      <div><dt>Est. rows per execution</dt><dd>{formatPlanMetric(node.estimatedRows)}</dd></div>
      <div><dt>Actual rows · total</dt><dd>{hasRuntime ? formatPlanMetric(node.actualRows) : '—'}</dd></div>
    </dl>
    {!hasRuntime && <p className="plan-hover-note">Runtime counters unavailable</p>}
    {stats.length > 0 && <dl className="plan-hover-metrics">{stats.map(stat => <div key={stat.label}><dt>{stat.label}</dt><dd>{stat.text}</dd></div>)}</dl>}
    <dl className="plan-hover-metrics"><div><dt>Row discrepancy · totals</dt><dd>{discrepancyLabel(node)}</dd></div>
      {node.diagnostics?.estimatedExecutionMode && <div><dt>Estimated mode</dt><dd>{node.diagnostics.estimatedExecutionMode}{node.diagnostics.parallel ? ' · parallel' : ''}</dd></div>}
    </dl>
    {node.diagnostics?.predicates.find(predicate => predicate.expressions.length)?.expressions[0] && <p className="plan-hover-predicate">{node.diagnostics.predicates.find(predicate => predicate.expressions.length)!.expressions[0]}</p>}
    <p className="plan-hover-note">Costs are estimates. Times can overlap across operators. Full diagnostics in Properties.</p>
    {node.warnings.length > 0 && <div className="plan-hover-warnings">
      <strong>{node.warnings.length === 1 ? 'Warning' : `Warnings (${node.warnings.length})`}</strong>
      <ul>{node.warnings.slice(0, 3).map((warning, index) => <li key={index}>{warning}</li>)}</ul>
      {node.warnings.length > 3 && <span>{node.warnings.length - 3} more in Properties</span>}
    </div>}
  </>
}

export function PlanHoverCard({ node, cost, anchor, owner, id, hold, leave }: {
  node: PlanNode; cost?: OperatorCostInfo; anchor: Rect; owner: Document; id: string; hold(): void; leave(): void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const { left, top } = cardPosition(anchor, element.getBoundingClientRect(), owner.documentElement)
    element.style.left = `${left}px`
    element.style.top = `${top}px`
  }, [anchor, node, owner])

  return createPortal(<div ref={ref} id={id} className="plan-hover-card" role="tooltip" onPointerEnter={hold} onPointerLeave={leave}>
    <PlanHoverCardContent node={node} cost={cost} />
  </div>, owner.body)
}
