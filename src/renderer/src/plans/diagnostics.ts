import type { PlanNode, PlanStatement } from '../../../shared/plans'

/** Mirror a statement warning on one card, keeping the captured operator facts intact for comparison and export. */
export function markStatementWarnings<T extends PlanStatement>(statement: T): T {
  const warnings = new Set(statement.warnings)
  for (const detail of statement.diagnostics?.warnings ?? []) if (detail.kind) warnings.add(detail.kind)
  if (!warnings.size) return statement
  const root = statement.nodes.find(node => node.parentId === null)
  const nodes = statement.nodes.map(node => node !== root ? node : {
    ...node, warnings: [...node.warnings, ...[...warnings].map(warning => `Statement · ${warning}`)]
  })
  return { ...statement, warnings: [...warnings], nodes }
}

export function statementWarningLabel(statement: PlanStatement): string {
  const count = Math.max(statement.warnings.length, statement.diagnostics?.warnings.length ?? 0)
  return count ? `${count} ${count === 1 ? 'warning' : 'warnings'}` : ''
}

const metricFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 })
const percentFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
export function formatPlanMetric(value: number | null | undefined): string {
  if (value == null) return 'Unavailable'
  // Deltas are signed: a tiny negative must not round to "-0", and a true zero stays a plain 0.
  const magnitude = Math.abs(value)
  return magnitude > 0 && magnitude < 0.0001 ? value.toExponential(2) : metricFormat.format(magnitude === 0 ? 0 : value)
}

/** Renderer-derived optimizer cost estimate for one operator: ownCost = max(0, subtree - sum(direct children)). */
export interface OperatorCostInfo { readonly ownCost: number; readonly statementPct?: number }

const validCost = (value: number | null | undefined): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0

/** Derives per-operator estimated own cost and percentage of statement estimated cost (optimizer estimates only). */
export function statementOperatorCosts(statement: PlanStatement): Map<string, OperatorCostInfo> {
  const childSum = new Map<string, number>(), childMissing = new Set<string>()
  for (const node of statement.nodes) {
    if (node.parentId === null) continue
    if (!validCost(node.estimatedCost)) childMissing.add(node.parentId)
    else childSum.set(node.parentId, (childSum.get(node.parentId) ?? 0) + node.estimatedCost)
  }
  const statementTotal = validCost(statement.estimatedCost) && statement.estimatedCost > 0 ? statement.estimatedCost : undefined
  const result = new Map<string, OperatorCostInfo>()
  for (const node of statement.nodes) {
    if (!validCost(node.estimatedCost) || childMissing.has(node.id)) continue
    const ownCost = Math.max(0, node.estimatedCost - (childSum.get(node.id) ?? 0))
    const statementPct = statementTotal !== undefined ? Math.min(100, Math.max(0, (ownCost / statementTotal) * 100)) : undefined
    result.set(node.id, statementPct !== undefined ? { ownCost, statementPct } : { ownCost })
  }
  return result
}

/** Computes derived operator estimated costs across every statement in a plan batch. */
export function allOperatorCosts(statements: readonly PlanStatement[]): Map<string, OperatorCostInfo> {
  const result = new Map<string, OperatorCostInfo>()
  for (const statement of statements) {
    for (const [id, info] of statementOperatorCosts(statement)) result.set(id, info)
  }
  return result
}

/** Computes each statement's estimated share of the batch's total estimated cost (%).
 *  Returns empty when any statement with operators is missing a valid cost or total cost is not positive. */
export function batchStatementCostShares(statements: readonly PlanStatement[]): Map<string, number> {
  const result = new Map<string, number>()
  let total = 0
  for (const statement of statements) {
    if (validCost(statement.estimatedCost)) total += statement.estimatedCost
    else if (statement.nodes.length > 0) return result
  }
  if (!(total > 0)) return result
  for (const statement of statements) {
    if (validCost(statement.estimatedCost)) result.set(statement.id, Math.min(100, Math.max(0, (statement.estimatedCost / total) * 100)))
  }
  return result
}

/** Formats a cost percentage for compact cards/outline (rounded integer) or detailed properties/hover. */
export function formatCostPercent(pct: number | undefined, compact = false): string {
  if (pct === undefined || !Number.isFinite(pct) || pct < 0) return 'Unavailable'
  if (compact) return `${Math.round(pct)}%`
  if (pct === 0) return '0%'
  if (pct < 0.05) return `${formatPlanMetric(pct)}%`
  return `${percentFormat.format(pct)}%`
}

/** Compare like scopes: total observed rows vs optimizer rows × optimizer executions.
 * ActualExecutions sums workers and must never multiply a global cardinality estimate. */
export function estimatedTotalRows(node: PlanNode): number | undefined {
  const executions = node.diagnostics?.estimatedExecutions
  if (node.estimatedRows === null || executions == null) return
  const expected = node.estimatedRows * executions
  return Number.isFinite(expected) ? expected : undefined
}
export function rowComparison(node: PlanNode): { estimatedTotal: number; factor: number; direction: string } | undefined {
  const expected = estimatedTotalRows(node), actual = node.actualRows
  if (expected === undefined || actual === null) return
  const factor = actual === expected ? 1 : Math.min(actual, expected) === 0 ? Infinity : Math.max(actual, expected) / Math.min(actual, expected)
  return { estimatedTotal: expected, factor, direction: actual > expected ? 'underestimate' : actual < expected ? 'overestimate' : 'match' }
}
export function discrepancyLabel(node: PlanNode): string {
  const comparison = rowComparison(node)
  return comparison ? `${comparison.factor === Infinity ? '∞' : formatPlanMetric(comparison.factor)}× ${comparison.direction}` : 'Unavailable'
}
export type OperatorRanking = 'plan' | 'cost' | 'cpu' | 'elapsed' | 'rows'
export function rankingValue(node: PlanNode, ranking: OperatorRanking, costs?: ReadonlyMap<string, OperatorCostInfo>): number | undefined {
  return ranking === 'cost' ? costs?.get(node.id)?.statementPct : ranking === 'cpu' ? node.cpuMs ?? undefined : ranking === 'elapsed' ? node.elapsedMs ?? undefined : ranking === 'rows' ? rowComparison(node)?.factor : undefined
}
export function rankOperators<T extends { node: PlanNode }>(matches: readonly T[], ranking: OperatorRanking, costs?: ReadonlyMap<string, OperatorCostInfo>): T[] {
  if (ranking === 'plan') return [...matches]
  // Stable ties preserve plan order. Missing metrics are excluded; measured zeros are retained.
  return matches.filter(match => rankingValue(match.node, ranking, costs) !== undefined).toSorted((a, b) => {
    const first = rankingValue(a.node, ranking, costs)!, second = rankingValue(b.node, ranking, costs)!
    return first === second ? 0 : first > second ? -1 : 1
  })
}
