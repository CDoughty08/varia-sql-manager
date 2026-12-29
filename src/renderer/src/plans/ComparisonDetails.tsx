import { memo, useMemo } from 'react'
import type { PlanNode, PlanStatement } from '../../../shared/plans'
import { LocalGrid } from '../grid/LocalGrid'
import Icon from '../Icon'
import { differenceWidths, operatorDifferences, statementDifferences } from './comparison-tables'

/** The Differences pane: the selected operators' and statements' metrics and properties, each a results grid (page) that
 *  copies with headers and saves as a result does. */
function ComparisonDetails({ left, right, leftStatement, rightStatement, reason, statementReason, empty, statements, toggleStatements }: {
  statements: boolean; toggleStatements(): void; left?: PlanNode; right?: PlanNode; leftStatement?: PlanStatement; rightStatement?: PlanStatement
  /** How the chosen operator was paired; undefined while none is chosen. */
  reason?: string
  statementReason?: string
  /** The selected statements have no operators to choose from. */
  empty: boolean
}) {
  const chosen = reason !== undefined
  const operators = useMemo(() => chosen ? operatorDifferences(left, right) : undefined, [chosen, left, right])
  const statement = useMemo(() => statementDifferences(leftStatement, rightStatement), [leftStatement, rightStatement])
  const units = <p>Delta = right − left. Rows, CPU and executions sum all thread entries across their executions. Elapsed is the maximum cumulative thread time, not wall time. Operator times overlap. Repetitions are separate inputs; no per-execution or per-worker normalization is inferred. Partial captures remain partial. Unreported or omitted fields are unavailable.</p>
  return <section className="comparison-details" aria-label="Plan differences" data-statements={statements || undefined}>
    <p>{reason ?? (empty ? 'The selected statements have no operators to compare.' : 'Select an operator in either view or in the pairing list.')}</p>
    {operators && units}
    {operators && <LocalGrid table={operators} label="Operator differences" preset="page" suggestedName="Operator differences" startMost={differenceWidths} />}
    {operators && (!left?.diagnostics || !right?.diagnostics) && <p>Structured operator diagnostics are unavailable on at least one side. Use each view's properties for individual retained thread entries; these are not paired by thread ID.</p>}
    <button type="button" className="comparison-disclosure" aria-expanded={statements} onClick={toggleStatements}><Icon name={statements ? 'chevron-down' : 'chevron-right'} />Statement estimates, parameters, memory grants and warnings</button>
    {statements && <>
      {statementReason && <p>{statementReason}</p>}
      {!operators && units}
      <LocalGrid table={statement} label="Statement differences" preset="page" suggestedName="Statement differences" startMost={differenceWidths} />
      {(!leftStatement?.diagnostics || !rightStatement?.diagnostics) && <p>Structured diagnostics are unavailable on at least one side. Missing grants or parameters are not zero or empty values.</p>}
    </>}
  </section>
}
export default memo(ComparisonDetails)
