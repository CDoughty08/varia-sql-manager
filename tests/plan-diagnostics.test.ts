import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { planDocumentSchema, planNodeSchema, operatorDiagnosticsSchema } from '../src/shared/plans'
import { allOperatorCosts, batchStatementCostShares, discrepancyLabel, estimatedTotalRows, formatCostPercent, formatPlanMetric, rankOperators, rowComparison, statementOperatorCosts } from '../src/renderer/src/plans/diagnostics'
import { PlanHoverCardContent } from '../src/renderer/src/plans/PlanHoverCard'
import { PlanProperties } from '../src/renderer/src/plans/PlanProperties'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'

// Each fact registers its Copy menu with the workbench's menu targets.
const properties = (props: Parameters<typeof PlanProperties>[0]) => createElement(WorkbenchProvider, { workbench: { menuTargets: { register() {} } } as unknown as Workbench, children: createElement(PlanProperties, props) })

const diagnostic = operatorDiagnosticsSchema.parse({ estimatedExecutions: 5, parallel: true, estimatedExecutionMode: 'Row', predicates: [], outputColumns: [], warnings: [], spills: [], threads: [], runtimeDetailsAvailable: true })
const node = (id: string, cpu: number | null = null) => planNodeSchema.parse({ id, nodeId: id, physicalOp: 'Seek', logicalOp: 'Seek', object: '', estimatedRows: 2, cpuMs: cpu, actualRows: 10, executions: 10, warnings: [], properties: [], diagnostics: diagnostic })

describe('plan diagnostics', () => {
  it('compares totals using estimated repeated executions without multiplying for parallel workers', () => {
    expect(rowComparison(node('a'))).toEqual({ estimatedTotal: 10, factor: 1, direction: 'match' })
    expect(estimatedTotalRows({ ...node('a'), actualRows: null })).toBe(10)
    expect(discrepancyLabel({ ...node('a'), actualRows: 100 })).toBe('10× underestimate')
    expect(rowComparison({ ...node('a'), diagnostics: undefined })).toBeUndefined()
    expect(rowComparison({ ...node('a'), actualRows: null })).toBeUndefined()
  })
  it('defines zero estimates, zero actual rows and both-zero comparisons', () => {
    expect(discrepancyLabel({ ...node('a'), estimatedRows: 0 })).toBe('∞× underestimate')
    expect(discrepancyLabel({ ...node('a'), actualRows: 0 })).toBe('∞× overestimate')
    expect(discrepancyLabel({ ...node('a'), actualRows: 0, estimatedRows: 0 })).toBe('1× match')
  })
  it('formats tiny magnitudes symmetrically and keeps a true zero unsigned', () => {
    expect(formatPlanMetric(0.00001)).toBe('1.00e-5')
    expect(formatPlanMetric(-0.00001)).toBe('-1.00e-5')
    expect(formatPlanMetric(0)).toBe('0'); expect(formatPlanMetric(-0)).toBe('0')
    expect(formatPlanMetric(-0.5)).toBe(new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 }).format(-0.5))
    expect(formatPlanMetric(null)).toBe('Unavailable')
  })
  it('ranks available measurements including zeros with stable ties and excludes unavailable metrics', () => {
    const matches = [node('missing'), node('zero', 0), node('high', 20), node('tie', 20)].map(node => ({ node }))
    expect(rankOperators(matches, 'cpu').map(m => m.node.id)).toEqual(['high', 'tie', 'zero'])
    expect(rankOperators(matches, 'plan')).toEqual(matches)
    expect(rankOperators(matches, 'elapsed')).toEqual([])
    expect(rankOperators([{ node: { ...node('match'), actualRows: 10 } }, { node: { ...node('zero'), actualRows: 0 } }, { node: { ...node('inf'), estimatedRows: 0 } }], 'rows').map(m => m.node.id)).toEqual(['zero', 'inf', 'match'])
  })
  it('keeps old normalized plans valid without synthesizing unavailable diagnostics', () => {
    const parsed = planDocumentSchema.parse({ version: '1.0', build: '', statements: [{ id: 's', text: '', type: '', warnings: [], nodes: [{ ...node('old'), diagnostics: undefined }] }], notices: [] })
    expect(parsed.statements[0].nodes[0].diagnostics).toBeUndefined()
    const markup = renderToStaticMarkup(properties({ statement: { ...parsed.statements[0], sourceKey: 'old' }, node: parsed.statements[0].nodes[0] }))
    expect(markup).toContain('Unavailable')
    expect(markup).toContain('Costs are optimizer estimates')
    expect(markup).toContain('Detailed data unavailable in this view')
    expect(markup).not.toContain('None reported in this XML')
  })
  it('renders untrusted details as text and exposes unavailable parameter values explicitly', () => {
    const entry = node('a')
    entry.diagnostics!.predicates = [{ kind: 'Residual', comparison: '', columns: [], expressions: ['<img src=x onerror=alert(1)>'] }]
    const statement = planDocumentSchema.parse({ version: '', build: '', notices: [], statements: [{ id: 's', text: '', type: '', warnings: [], nodes: [], diagnostics: {
      degreeOfParallelism: 0, memoryGrant: [], warnings: [], missingIndexes: [], parameters: [{ name: '@p', dataType: 'int', compiledValue: '(0)', runtimeValue: null }]
    } }] }).statements[0]
    const markup = renderToStaticMarkup(properties({ statement: { ...statement, sourceKey: 'a' }, node: entry }))
    expect(markup).toContain('&lt;img')
    expect(markup).not.toContain('<img')
    expect(markup).toContain('Runtime value</dt><dd>Unavailable')
    expect(markup).toContain('Degree of parallelism</dt><dd>0')
  })
  it('shows captured query CPU, elapsed time and waits under statement properties, independent of operator timing', () => {
    const { statements: [statement] } = planDocumentSchema.parse({ version: '', build: '', notices: [], statements: [{ id: 's', text: '', type: '', warnings: [], nodes: [], diagnostics: {
      degreeOfParallelism: 4, memoryGrant: [], warnings: [], missingIndexes: [], parameters: [], cpuMs: 307, elapsedMs: 94,
      waits: [{ waitType: 'CXPACKET', waitTimeMs: 57, waitCount: 4 }, { waitType: '<wait>', waitTimeMs: 0, waitCount: null }] } }] })
    const html = renderToStaticMarkup(properties({ statement: { ...statement, sourceKey: 'a' }, node: node('a') }))
    const section = html.slice(html.indexOf('Statement properties'))
    expect(section).toContain('Query CPU (ms)</dt><dd>307')
    expect(section).toContain('Query elapsed (ms)</dt><dd>94')
    expect(section).toContain('Waits (2)')
    expect(section).toContain('CXPACKET')
    expect(section).toContain('Wait time (ms)</dt><dd>57')
    expect(section).toContain('Wait count</dt><dd>4')
    expect(section).toContain('&lt;wait&gt;')
    expect(section).toContain('Wait time (ms)</dt><dd>0')
    expect(section).toContain('Wait count</dt><dd>Unavailable')
  })
  it('puts the selected operator\'s facts first, with the statement\'s in a collapsed section after them', () => {
    const { statements: [statement] } = planDocumentSchema.parse({ version: '', build: '', notices: [], statements: [{ id: 's', text: '', type: '', warnings: ['No join predicate'], nodes: [node('a')], diagnostics: {
      degreeOfParallelism: 4, memoryGrant: [], warnings: [], missingIndexes: [], parameters: [] } }] })
    const selected = renderToStaticMarkup(properties({ statement: { ...statement, sourceKey: 'a' }, node: node('a') }))
    const section = selected.indexOf('Statement properties')
    expect(section).toBeGreaterThan(selected.indexOf('Estimated rows'))
    expect(selected.indexOf('Degree of parallelism')).toBeGreaterThan(section)
    expect(selected).toMatch(/<details class="plan-statement-section"><summary[^>]*>(?:(?!<\/summary>).)*Statement properties · 1 warning(?!s)/)
    // With no operator selected the statement's facts are the pane's own.
    const alone = renderToStaticMarkup(properties({ statement: { ...statement, sourceKey: 'a' } }))
    expect(alone).toContain('Degree of parallelism')
    expect(alone).not.toContain('plan-statement-section')
  })
  it('derives operator estimated cost %, clamps negative differences to 0, computes batch share, and ranks by cost', () => {
    const stmt1 = planDocumentSchema.parse({
      version: '1.0', build: '', notices: [],
      statements: [{
        id: 's1', text: 'SELECT 1', type: 'SELECT', estimatedCost: 1.0, warnings: [],
        nodes: [
          { ...node('root'), parentId: null, physicalOp: 'Hash Match', estimatedCost: 1.0 },
          { ...node('left'), parentId: 'root', physicalOp: 'Clustered Index Scan', estimatedCost: 0.7 },
          { ...node('right'), parentId: 'root', physicalOp: 'Index Seek', estimatedCost: 0.2 },
          // Child subtree larger than parent (row goal/rewind case): parent own cost clamps to 0.
          { ...node('leaf'), parentId: 'right', physicalOp: 'Compute Scalar', estimatedCost: 0.25 }
        ]
      }]
    }).statements[0]
    const stmt2 = planDocumentSchema.parse({
      version: '1.0', build: '', notices: [],
      statements: [{
        id: 's2', text: 'SELECT 2', type: 'SELECT', estimatedCost: 3.0, warnings: [],
        nodes: [{ ...node('only'), parentId: null, physicalOp: 'Table Scan', estimatedCost: 3.0 }]
      }]
    }).statements[0]
    const costs = statementOperatorCosts(stmt1)
    expect(costs.get('root')!.ownCost).toBeCloseTo(0.1)
    expect(costs.get('root')!.statementPct).toBeCloseTo(10)
    expect(costs.get('left')!.ownCost).toBeCloseTo(0.7)
    expect(costs.get('left')!.statementPct).toBeCloseTo(70)
    expect(costs.get('right')!.ownCost).toBe(0)
    expect(costs.get('right')!.statementPct).toBe(0)
    expect(costs.get('leaf')!.ownCost).toBeCloseTo(0.25)
    expect(costs.get('leaf')!.statementPct).toBeCloseTo(25)

    const ranked = rankOperators(stmt1.nodes.map(n => ({ node: n })), 'cost', costs)
    expect(ranked.map(m => m.node.id)).toEqual(['left', 'leaf', 'root', 'right'])

    const shares = batchStatementCostShares([stmt1, stmt2])
    expect(shares.get('s1')).toBeCloseTo(25)
    expect(shares.get('s2')).toBeCloseTo(75)

    // Missing statement cost on a statement with operators leaves batch share unavailable.
    const missingCostStmt = { ...stmt2, id: 's3', estimatedCost: null }
    expect(batchStatementCostShares([stmt1, missingCostStmt]).size).toBe(0)

    // Missing child cost makes parent own cost unavailable rather than fabricating a number.
    const incompleteStmt = { ...stmt1, nodes: stmt1.nodes.map(n => n.id === 'left' ? { ...n, estimatedCost: null } : n) }
    const incompleteCosts = statementOperatorCosts(incompleteStmt)
    expect(incompleteCosts.has('root')).toBe(false)
    expect(incompleteCosts.has('left')).toBe(false)
    expect(incompleteCosts.get('leaf')!.statementPct).toBeCloseTo(25)

    expect(formatCostPercent(42.34, true)).toBe('42%')
    expect(formatCostPercent(42.34, false)).toBe('42.3%')
    expect(formatCostPercent(0, false)).toBe('0%')
    expect(formatCostPercent(undefined)).toBe('Unavailable')

    const all = allOperatorCosts([stmt1, stmt2])
    const markup = renderToStaticMarkup(properties({ statement: { ...stmt1, sourceKey: 's1' }, node: stmt1.nodes[1], cost: all.get('left'), batchCostShare: shares.get('s1') }))
    expect(markup).toContain('Statement batch cost share · optimizer estimate</dt><dd>25%')
    expect(markup).toContain('Estimated operator cost · optimizer estimate</dt><dd>70% (0.7)')

    // Hover card surfaces optimizer-labelled operator cost estimate.
    const hoverMarkup = renderToStaticMarkup(createElement(PlanHoverCardContent, { node: stmt1.nodes[1], cost: all.get('left') }))
    expect(hoverMarkup).toContain('Estimated operator cost · optimizer</dt><dd>70% (0.7)')
    expect(hoverMarkup).toContain('Estimated subtree cost · optimizer</dt><dd>0.7')
  })
})
