import EmptyState from '../kit/EmptyState'
import { useState } from 'react'
import type { PlanNode } from '../../../shared/plans'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import { useMenuTarget } from '../menus/useMenuTarget'
import type { PlanPropertiesTarget } from '../menus/targets'
import { factText, selectedFacts } from '../menus/selected-facts'
import type { SourceStatement } from './sources'
import { discrepancyLabel, estimatedTotalRows, formatCostPercent, formatPlanMetric as amount, type OperatorCostInfo } from './diagnostics'
import { buildMissingIndexEntries, resolveMissingIndexBatchDatabase, resolvePlanSqlConnectionId } from './missing-index-script'
import Summary from '../kit/Summary'
import './diagnostics.css'

export interface PlanMissingIndexTarget {
  readonly connectionId?: string
  readonly database?: string
  readonly title?: string
}

export interface PlanPropertiesProps {
  readonly statement?: SourceStatement
  readonly node?: PlanNode
  readonly cost?: OperatorCostInfo
  readonly batchCostShare?: number
  readonly liveRunning?: boolean
  readonly connectionId?: string
  readonly database?: string
  readonly onScriptMissingIndex?: (sql: string, target: PlanMissingIndexTarget) => void
  readonly onCopyMissingIndex?: (sql: string, count: number) => void
}

type Property = { name: string; value: string }
/** Raw XML attributes on RunTimeCountersPerThread that already have a friendly row in each thread's section. */
const threadFriendlyAttributes: ReadonlySet<string> = new Set([
  'Thread', 'ActualRows', 'ActualRowsRead', 'ActualExecutions', 'ActualCPUms', 'ActualElapsedms', 'ActualExecutionMode'
])
function Facts({ values }: { values: readonly (readonly [string, string])[] }) {
  const menu = useFactMenu()
  return <dl>{values.map(([name, value], index) => <div key={index} ref={menu} className="plan-fact"><dt>{name}</dt><dd>{value || 'Unavailable'}</dd></div>)}</dl>
}
function Attributes({ properties }: { properties: readonly Property[] }) {
  return <Facts values={properties.map(property => [property.name, property.value])} />
}
const shortenedNote = 'None kept. Some details of this plan were shortened: inspect the XML source for complete information.'
/** What an empty list says: "None." only where the plan could list something and all it lists was kept. */
const emptyList = (shortened: boolean | undefined) => shortened ? shortenedNote : 'None.'
function Details({ title, items, shortened, unrecorded }: { title: string; items?: readonly { kind: string; properties: Property[] }[]; shortened?: boolean; unrecorded?: string }) {
  return <details><Summary>{title} ({items?.length ?? 0})</Summary>{items?.length ? items.map((item, index) => <div key={index} className="plan-diagnostic-detail"><strong>{item.kind || 'Unavailable'}</strong><Attributes properties={item.properties} /></div>)
    : <p>{items ? unrecorded ?? emptyList(shortened) : 'Detailed data unavailable in this view. Inspect the XML source for complete information.'}</p>}</details>
}

/**
 * The Properties menu's target: the facts whose text is selected in the pane, else the one the menu was opened on (`fact`),
 * else every fact shown (a closed section's facts are hidden). A right-click (or Ctrl+click) on macOS selects the word under
 * it before the menu opens, so a menu opened while a press is down reads the selection as that press began (`press`), as
 * Peek's Properties does; once the press ends (Windows opens the menu on release) it reads the selection as it is.
 */
export function planPropertiesMenu() {
  let pressed: HTMLElement[] | undefined
  return {
    press(pane: HTMLElement) {
      pressed = selectedFacts(pane, '.plan-fact')
      const doc = pane.ownerDocument
      const release = () => { pressed = undefined; doc.removeEventListener('pointerup', release, true); doc.removeEventListener('pointercancel', release, true) }
      doc.addEventListener('pointerup', release, true)
      doc.addEventListener('pointercancel', release, true)
    },
    target(pane: HTMLElement, fact?: Element): PlanPropertiesTarget | null {
      const facts = [...pane.querySelectorAll<HTMLElement>('.plan-fact')].filter(item => !item.closest('details:not([open])'))
      const press = pressed
      pressed = undefined
      const selected = (press ?? selectedFacts(pane, '.plan-fact')).filter(item => facts.includes(item))
      // The press saw no selection, so any selection now is the word macOS selects under a right-click: drop it, or the
      // next right-click's press would take it for the user's selection and copy this fact again.
      // A selection elsewhere in the window (Messages) is the user's and stays.
      const selection = pane.ownerDocument.getSelection()
      if (press && !press.length && selection && !selection.isCollapsed && pane.contains(selection.anchorNode)) selection.removeAllRanges()
      if (!facts.length) return null
      const picked = selected.length ? selected : fact && facts.includes(fact as HTMLElement) ? [fact as HTMLElement] : facts
      return { kind: 'planProperties', facts: picked.map(groupedFactText) }
    }
  }
}
/** A fact's name and value, the name after its group's label where facts repeat (a parameter, missing index, predicate or
 *  thread entry), so copied lines still say which item each belongs to. */
function groupedFactText(fact: HTMLElement): readonly [string, string] {
  const [name, value] = factText(fact)
  const detail = fact.closest('.plan-diagnostic-detail')
  const nested = fact.closest('details')
  const label = detail ? detail.querySelector(':scope > strong')?.textContent
    : nested?.parentElement?.closest('details:not(.plan-statement-section)') ? nested.querySelector(':scope > summary')?.textContent : undefined
  return [label ? `${label} · ${name}` : name, value]
}
type PropertiesMenu = ReturnType<typeof planPropertiesMenu>
const paneSelector = '.plan-properties-pane'
/** Each Properties pane's menu, for the facts inside it: a fact's own target names it, so a right-click copies that fact. */
const paneMenus = new WeakMap<Element, PropertiesMenu>()
function useFactMenu() {
  return useMenuTarget<HTMLElement>(fact => {
    const pane = fact.closest<HTMLElement>(paneSelector)
    return pane ? paneMenus.get(pane)?.target(pane, fact) ?? null : null
  }, fact => fact.closest<HTMLElement>(paneSelector) ?? undefined)
}

/** The Properties pane, focusable, with a menu whose Copy and Copy Value write its facts. */
export function PlanPropertiesPane(props: PlanPropertiesProps) {
  const [copy] = useState(planPropertiesMenu)
  const menu = useMenuTarget<HTMLDivElement>(pane => copy.target(pane))
  return <div ref={element => { if (element) { paneMenus.set(element, copy); menu(element) } }} className="plan-properties-pane" tabIndex={0} role="group" aria-label="Properties"
    onPointerDownCapture={event => copy.press(event.currentTarget)}><PlanProperties {...props} /></div>
}

export function PlanProperties({ statement, node, cost, batchCostShare, liveRunning, connectionId, database, onScriptMissingIndex, onCopyMissingIndex }: PlanPropertiesProps) {
  const workbench = useOptionalWorkbench()
  const data = statement?.diagnostics, diagnostic = node?.diagnostics
  const missingIndexes = data?.missingIndexes ?? []
  const missingIndexEntries = missingIndexes.length ? buildMissingIndexEntries(missingIndexes, statement?.id ?? '', 0) : []
  const batchScript = missingIndexEntries.length > 1 ? missingIndexEntries.map(entry => entry.sql).join('\n\n') : ''
  const operatorCostText = cost
    ? cost.statementPct !== undefined ? `${formatCostPercent(cost.statementPct)} (${amount(cost.ownCost)})` : amount(cost.ownCost)
    : 'Unavailable'

  const openScript = (sql: string, target: { readonly database?: string; readonly title?: string }) => {
    const resolvedConn = resolvePlanSqlConnectionId(connectionId, workbench?.connections)
    if (onScriptMissingIndex) {
      onScriptMissingIndex(sql, { connectionId: resolvedConn, database: target.database ?? database, title: target.title })
      return
    }
    if (workbench?.documents?.newQuery) {
      workbench.documents.newQuery(sql, target.title, resolvedConn ?? null, target.database ?? database, false)
      workbench.documents.focusActive?.()
    }
  }

  const copyScript = (sql: string, count: number) => {
    if (onCopyMissingIndex) {
      onCopyMissingIndex(sql, count)
      return
    }
    const write = typeof window !== 'undefined' ? window.varia?.writeClipboardText : undefined
    if (!write) return
    void write(sql).then(result => {
      if (!workbench?.notifications?.notify) return
      if (result.ok) {
        workbench.notifications.notify({
          severity: 'info',
          key: 'plans.missingIndex.copy',
          message: count === 1 ? 'Missing index script copied to the clipboard.' : `Copied ${count} missing index scripts to the clipboard.`
        })
      } else {
        workbench.notifications.notify({
          severity: 'error',
          key: 'plans.missingIndex.copyError',
          message: result.error || 'Could not copy the missing index script.'
        })
      }
    }, () => {
      workbench?.notifications?.notify({
        severity: 'error',
        key: 'plans.missingIndex.copyError',
        message: 'Could not copy the missing index script.'
      })
    })
  }

  const hasQueryStats = data?.cpuMs != null || data?.elapsedMs != null || !!data?.waits?.length
  const statementFacts = statement && <>
    <details><Summary>Statement SQL</Summary><p className="plan-statement-text">{statement.text.trim() ? statement.text : 'SQL text unavailable'}</p></details>
    <Facts values={[
      ...statement.batchLabel ? [['Position', statement.batchLabel] as const] : [],
      ['Plan data', statement.captureLabel ?? (statement.partial ? liveRunning ? 'Live (partial)' : 'Partial live snapshot' : hasQueryStats || statement.nodes.some(n => [n.actualRows, n.cpuMs, n.elapsedMs, n.executions].some(value => value !== null) || n.diagnostics?.threads.length) ? 'Actual' : 'Estimated')],
      ...hasQueryStats ? [['Query CPU (ms)', amount(data?.cpuMs)], ['Query elapsed (ms)', amount(data?.elapsedMs)]] as const : [],
      ['Statement estimated cost', amount(statement.estimatedCost)],
      ['Statement batch cost share · optimizer estimate', formatCostPercent(batchCostShare)],
      ['Degree of parallelism', amount(data?.degreeOfParallelism)]
    ]} />
    <p className="plan-diagnostic-note">Costs are optimizer estimates, including in actual plans. Operator times may overlap and include child work; do not add them to obtain query time.</p>
    {statement.warnings.map((warning, index) => <p className="plan-warning" key={index}>{warning}</p>)}
    <Details title="Statement warning details" items={data?.warnings} shortened={statement.detailsShortened} />
    {!!data?.waits?.length && <details><Summary>Waits ({data.waits.length})</Summary>
      {data.waits.map((wait, index) => <div key={index} className="plan-diagnostic-detail"><strong>{wait.waitType || 'Unavailable'}</strong>
        <Facts values={[['Wait time (ms)', amount(wait.waitTimeMs)], ['Wait count', amount(wait.waitCount)]]} />
      </div>)}
    </details>}
    <details><Summary>Parameters ({data?.parameters.length ?? 0})</Summary>{data?.parameters.length ? data.parameters.map((parameter, index) => <div key={index} className="plan-diagnostic-detail"><strong>{parameter.name || 'Unavailable'}</strong><Facts values={[
      ['Data type', parameter.dataType], ['Compiled value', parameter.compiledValue === '' ? '(empty)' : parameter.compiledValue ?? 'Unavailable'], ['Runtime value', parameter.runtimeValue === '' ? '(empty)' : parameter.runtimeValue ?? 'Unavailable']
    ]} /></div>) : <p>{data ? emptyList(statement.detailsShortened) : 'Parameter values unavailable in this view.'}</p>}</details>
    <details><Summary>Memory grant</Summary>{data?.memoryGrant.length ? <><p className="plan-diagnostic-note">Memory amounts are KiB; GrantWaitTime is milliseconds. Other attributes retain their XML names and values.</p><Attributes properties={data.memoryGrant} /></> : <p>{statement.partial ? 'Grant details require captured actual XML.' : 'Unavailable in this view.'}</p>}</details>
    <details><Summary>Missing indexes ({missingIndexes.length})</Summary>{missingIndexes.length ? <>
      <p className="plan-diagnostic-note">Optimizer suggestions and estimated impact; assess against the workload before creating an index.</p>
      {missingIndexEntries.length > 1 && <div className="plan-missing-index-batch">
        <button type="button" onClick={() => copyScript(batchScript, missingIndexEntries.length)}>Copy All</button>
        <button type="button" onClick={() => openScript(batchScript, { database: resolveMissingIndexBatchDatabase(missingIndexEntries, database), title: 'Missing Indexes.sql' })}>Open All in Query</button>
      </div>}
      {missingIndexEntries.map((entry, position) => {
        const index = entry.missingIndex
        const hasKeyColumns = entry.equalityColumns.length > 0 || entry.inequalityColumns.length > 0
        return <div key={position} className="plan-diagnostic-detail">
          <strong>{entry.displayTarget || entry.table}</strong>
          <div className="plan-missing-index-actions">
            <button type="button" onClick={() => openScript(entry.sql, { database: entry.database || undefined, title: `${entry.indexName}.sql` })}>Script Missing Index…</button>
            <button type="button" onClick={() => copyScript(entry.sql, 1)}>Copy Script</button>
          </div>
          <Facts values={[
            ['Estimated impact (%)', amount(index.impact)],
            ...!hasKeyColumns ? [['Key columns', 'No key columns specified'] as const] : [],
            ...index.columns.map(column => [column.usage || 'Usage unavailable', column.name] as const)
          ]} />
        </div>
      })}
    </> : <p>{data ? emptyList(statement.detailsShortened) : 'Unavailable in this view.'}</p>}</details>
  </>
  // SQL Server writes a spill with the operator's runtime counters; an estimated plan and a live one have none to show.
  const spillsRecorded = !!node && !statement?.partial && diagnostic?.runtimeDetailsAvailable !== false && (!!diagnostic?.threads.length || [node.actualRows, node.executions, node.cpuMs, node.elapsedMs].some(value => value !== null))
  const statementWarnings = Math.max(statement?.warnings.length ?? 0, data?.warnings.length ?? 0)

  return <>
    <h3>{node?.physicalOp ?? 'Statement properties'}</h3>
    {node ? <>
      <Facts values={[
        ['Node ID', node.nodeId], ['Logical operation', node.logicalOp], ...node.object ? [['Object', node.object] as const] : [],
        ['Estimated rows per execution', amount(node.estimatedRows)], ['Estimated executions', amount(diagnostic?.estimatedExecutions)],
        ['Estimated rows · all estimated executions', amount(estimatedTotalRows(node))], ['Actual rows · total', amount(node.actualRows)],
        ['Row-estimate discrepancy · totals', discrepancyLabel(node)],
        ['Estimated operator cost · optimizer estimate', operatorCostText],
        ['Estimated subtree cost', amount(node.estimatedCost)],
        ['Elapsed (ms, maximum thread)', amount(node.elapsedMs)], ['CPU (ms, summed threads)', amount(node.cpuMs)], ['Executions (summed threads)', amount(node.executions)],
        ['Parallel operator', diagnostic?.parallel == null ? 'Unavailable' : diagnostic.parallel ? 'Yes' : 'No'], ['Estimated execution mode', diagnostic?.estimatedExecutionMode ?? '']
      ]} />
      <details><Summary>Metric definitions</Summary><p className="plan-diagnostic-note">Rows and CPU sum all reported thread entries, across their executions. Elapsed is the maximum thread total, not query wall time. A missing counter on any thread makes its aggregate unavailable. Execution counts include workers. Row discrepancy compares total rows with estimated rows multiplied by (1 + estimated rebinds + estimated rewinds), without a worker multiplier. Estimated operator cost is an optimizer estimate derived as max(0, operator subtree cost − sum of direct inputs' subtree costs) as a percentage of statement estimated cost; batch share divides statement estimated cost by total batch estimated cost.</p></details>
      {statement?.partial && <p className="plan-diagnostic-note">Live totals are partial. Thread, spill and grant details require captured actual XML.</p>}
      <details><Summary>Predicates ({diagnostic?.predicates.filter(p => p.columns.length || p.expressions.length).length ?? 0})</Summary>{diagnostic?.predicates.filter(p => p.columns.length || p.expressions.length).map((predicate, index) => <div key={index} className="plan-diagnostic-detail"><strong>{predicate.kind}</strong><Facts values={[
        ['Comparison', predicate.comparison], ['Columns', predicate.columns.join(', ')], ['Expressions', predicate.expressions.join('; ')]
      ]} /></div>)}{!diagnostic?.predicates.some(p => p.columns.length || p.expressions.length) && <p>{diagnostic ? emptyList(node.detailsShortened) : 'Unavailable in this view.'}</p>}</details>
      <details><Summary>Output columns ({diagnostic?.outputColumns.length ?? 0})</Summary>{diagnostic?.outputColumns.length ? <ul>{diagnostic.outputColumns.map((column, index) => <li key={index}>{column || 'Unavailable'}</li>)}</ul> : <p>{diagnostic ? emptyList(node.detailsShortened) : 'Unavailable in this view.'}</p>}</details>
      {node.warnings.map((warning, index) => <p className="plan-warning" key={index}>{warning}</p>)}
      <Details title="Operator warning details" items={diagnostic?.warnings} shortened={node.detailsShortened} />
      <Details title="Spill details" items={diagnostic?.spills} shortened={node.detailsShortened} unrecorded={spillsRecorded ? undefined : 'Unavailable: only an operator with captured runtime data records spills.'} />
      <details><Summary>Thread runtime ({diagnostic?.threads.length ?? 0} {(diagnostic?.threads.length ?? 0) === 1 ? 'entry' : 'entries'})</Summary>
        <p className="plan-diagnostic-note">Each entry contains SQL Server's cumulative counters across its executions. Entries are preserved separately, even with repeated thread IDs. Thread 0 can be a coordinator. Detail retention is bounded; aggregates use all entries. Missing values are unavailable.</p>
        {diagnostic?.threads.length ? diagnostic.threads.map((thread, index) => {
          const extra = thread.properties.filter(property => !threadFriendlyAttributes.has(property.name))
          return <details key={index}><Summary>Thread {amount(thread.thread)} · entry {index + 1}</Summary><Facts values={[
            ['Rows', amount(thread.rows)], ['Rows read', amount(thread.rowsRead)], ['Executions', amount(thread.executions)], ['CPU (ms)', amount(thread.cpuMs)], ['Elapsed (ms)', amount(thread.elapsedMs)], ['Actual execution mode', thread.executionMode]
          ]} />{extra.length > 0 && <Attributes properties={extra} />}</details>
        }) : <p>{diagnostic?.runtimeDetailsAvailable === false ? 'Per-thread details require captured actual XML.' : 'Unavailable in this view.'}</p>}
      </details>
      <details><Summary>Operator properties</Summary><Attributes properties={node.properties} /></details>
      {statementFacts && <details className="plan-statement-section"><Summary>Statement properties{statementWarnings > 0 && ` · ${statementWarnings} ${statementWarnings === 1 ? 'warning' : 'warnings'}`}</Summary>{statementFacts}</details>}
    </> : <>
      {statementFacts}
      <EmptyState icon="list-tree" title="No operator selected" detail="Select an operator to inspect its properties." />
    </>}
  </>
}
