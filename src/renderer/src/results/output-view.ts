import type { EstimatedPlanState } from '../services/queries'
import type { StatisticsRun } from '../statistics/ClientStatisticsService'
import { hasMultiSummary, type OutputViewName, type ResultSetEntry, type TabResults } from './ResultsService'

/** The run's plan sets, which the Execution plan panel lists; closed results have none. */
export function plansOf(tab: TabResults | undefined): readonly ResultSetEntry[] {
  return tab && tab.status !== 'closed' ? [...tab.planSets, ...tab.sets.filter(set => set.descriptor.kind === 'executionPlan')] : []
}
/** Whether the run has a Results view: it has sets, multi-server summary cards (even on pure-DDL/DML with 0 sets), or had
 *  them until they were closed (all at once, or one at a time down to the last, `emptied`), which the view then says; or
 *  it was made with Discard results after execution and is running or read sets it did not keep, which the view says too;
 *  or it runs again a query that showed Results, which then stays in place until the run's end (`heldViews`). */
export const hasResultsView = (tab: TabResults | undefined): boolean => !!tab && (tab.sets.length > 0 || hasMultiSummary(tab) || tab.status === 'closed' || !!tab.emptied || !!tab.heldViews
  || !!tab.discard && (tab.status === 'running' || (tab.summary?.discardedResultSets ?? tab.multiSummary?.discardedResultSets ?? 0) > 0))

/** Whether the run has a completed BigQuery job whose execution plan can be fetched on demand. */
export const hasBigQueryPlan = (tab: TabResults | undefined): boolean =>
  !!tab && tab.status !== 'running' && !!tab.summary?.job?.jobId

export function availableViews(tab?: TabResults, estimate?: EstimatedPlanState, live = false, statistics?: readonly StatisticsRun[]): readonly OutputViewName[] {
  const views: OutputViewName[] = []
  if (hasResultsView(tab)) views.push('results')
  if (tab) views.push('messages')
  if (estimate || live || plansOf(tab).length || hasBigQueryPlan(tab)) views.push('plan')
  if (statistics?.some(run => run.status !== 'running')) views.push('statistics')
  return views
}

export function outputViewOf(tab: TabResults | undefined, estimated?: EstimatedPlanState, livePlan = false,
  available: readonly OutputViewName[] = availableViews(tab, estimated, livePlan)): OutputViewName | undefined {
  const requested = estimated ? estimated.view ?? 'plan' : tab?.view
  if (requested && available.includes(requested)) return requested
  return estimated ? 'plan' : available[0]
}
