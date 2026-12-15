import type { QueryResult } from '../../../shared/contracts'
import type { EstimatedPlanMode, EstimatedPlanResult } from '../../../shared/estimated-plans'
import type { RetainedPlan } from '../plans/RetainedPlansService'

interface Owner {
  tabId: string; queryId: string; connectionId: string; generation: number; database: string
  estimate?: EstimatedPlanMode
}

/** Only identifiers cross into the hint cache. Plan History owns and releases the actual XML. */
export interface QueryRunPlan {
  readonly id: string
  readonly sourceKey: string
  readonly kind: 'estimated' | 'actual'
  readonly index: number
  readonly batch: number
  readonly iteration: number
  readonly wholeRun: boolean
}

function owned(entry: RetainedPlan, o: Owner) {
  const { context, outcome } = entry
  return context.executionId === o.queryId && context.tabId === o.tabId && context.connectionId === o.connectionId
    && context.database === o.database && outcome.database === o.database && context.estimateMode === o.estimate
    && outcome.status === 'completed' && !outcome.error && !entry.partialExecution && !entry.incomplete && !entry.xmlTruncated
}

export function retainedPlan(entries: readonly RetainedPlan[], o: Owner, plan: QueryRunPlan): boolean {
  const entry = entries.find(e => e.id === plan.id)
  if (!entry || !owned(entry, o) || entry.captureType !== plan.kind || entry.batchNumber !== plan.batch ||
    entry.iteration !== plan.iteration || entry.sourceKey !== plan.sourceKey) return false
  return plan.kind === 'estimated'
    ? !!o.estimate && entry.sourceKey === o.queryId + ':' + plan.index
    : entry.context.includeActualPlan && !o.estimate && entry.generation === o.generation && entry.row === 0 &&
      entry.sourceKey === o.generation + ':' + entry.resultId + ':0'
}

export function actualPlans(entries: readonly RetainedPlan[], o: Owner, summary: QueryResult, single: boolean): QueryRunPlan[] {
  const sets = summary.planSets ?? []
  if (sets.length > 64 || new Set(sets.map(set => set.resultId)).size !== sets.length) return []
  const plans: QueryRunPlan[] = []
  for (const [index, set] of sets.entries()) {
    if (set.kind !== 'executionPlan' || set.generation !== o.generation || set.index !== index || set.resultId < 1
      || set.iteration < 1 || set.batchNumber < 1 || set.batchNumber > summary.completedBatches || set.state !== 'complete'
      || set.incomplete || set.truncated || set.truncatedCells || set.rowsAvailable !== 1 || set.rowsRead !== 1 || set.rowsStored !== 1
      || set.columns.length !== 1 || set.columns[0].role !== 'plan' || summary.resultSets.some(s => s.resultId === set.resultId)) continue
    const sourceKey = o.generation + ':' + set.resultId + ':0'
    const entry = entries.find(e => e.context.executionId === o.queryId && e.sourceKey === sourceKey)
    if (!entry || entry.outcome.spid !== summary.spid || entry.outcome.completedAt !== summary.completedAt) continue
    const plan: QueryRunPlan = { id: entry.id, sourceKey, kind: 'actual', index, batch: set.batchNumber, iteration: set.iteration,
      wholeRun: !single || sets.length !== 1 || set.batchNumber !== 1 || set.iteration !== 1 }
    if (retainedPlan(entries, o, plan)) plans.push(plan)
  }
  return plans
}

export function estimatedPlans(entries: readonly RetainedPlan[], o: Owner, result: EstimatedPlanResult): QueryRunPlan[] {
  if (result.plans.length > 64 || result.scope?.requestId !== o.queryId) return []
  const plans: QueryRunPlan[] = []
  for (const [index, source] of result.plans.entries()) {
    const sourceKey = o.queryId + ':' + index
    const entry = entries.find(e => e.context.executionId === o.queryId && e.sourceKey === sourceKey)
    if (!entry || entry.outcome.spid !== result.session?.spid || entry.xml !== source.xml) continue
    const plan: QueryRunPlan = { id: entry.id, sourceKey, kind: 'estimated', index, batch: source.batchNumber, iteration: source.iteration,
      wholeRun: result.scope.wholeRun || result.plans.length !== 1 || source.batchNumber !== 1 || source.iteration !== 1 }
    if (retainedPlan(entries, o, plan)) plans.push(plan)
  }
  return plans
}
