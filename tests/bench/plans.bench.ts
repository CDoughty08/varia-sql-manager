import { expect, it } from 'vitest'
import { layoutPlans } from '../../src/renderer/src/plans/layout'
import { PlanPreparationCache } from '../../src/renderer/src/plans/preparation'
import { largePlan } from '../fixtures/plans/large'
import { percentile, record } from './harness'
import { comparePlans } from '../../src/renderer/src/plans/comparison'
import type { PlanNode, PlanStatement } from '../../src/shared/plans'
import { bigQueryJobPlanResultSchema, type BigQueryJobPlan, type BigQueryPlanStage } from '../../src/shared/bigquery/plan'
import { layoutBigQueryPlan } from '../../src/renderer/src/bigquery/BigQueryPlanLayout'

it('measures ordered layout of wide and maximum-size plans', () => {
  const wide = [largePlan(2000, 'wide')], large = [largePlan(10_000)]
  const measure = (statements: typeof wide) => {
    const samples: number[] = []
    for (let iteration = 0; iteration < 35; iteration++) {
      const start = performance.now(), layout = layoutPlans(statements)
      const elapsed = performance.now() - start
      expect(layout.nodes).toHaveLength(statements[0].nodes.length)
      expect(layout.edges).toHaveLength(statements[0].nodes.length - 1)
      if (iteration >= 5) samples.push(elapsed)
    }
    return percentile(samples, 95)
  }
  record({ id: 'node.plan.wideLayoutP95Ms', value: measure(wide), unit: 'ms', detail: '2,000 operators, one root with 1,999 ordered inputs; 30 warm runs' })
  record({ id: 'node.plan.largeLayoutP95Ms', value: measure(large), unit: 'ms', detail: '10,000 operators, ordered four-way tree; 30 warm runs' })
})

it('measures cached layout retrieval across view switches', () => {
  const cache = new PlanPreparationCache(), statement = largePlan(10_000), layout = layoutPlans([statement])
  const topology = JSON.stringify(statement), times: number[] = []
  cache.rememberLayout('tab', topology, layout, [])
  for (let index = 0; index < 100; index++) {
    const started = performance.now(), found = cache.layout('tab', topology)
    times.push(performance.now() - started)
    expect(found).toBe(layout)
  }
  record({ id: 'node.plan.cachedLayoutP95Ms', value: percentile(times, 95), unit: 'ms', detail: '10,000 operators; includes exact topology key lookup' })
  cache.dispose()
})

it('measures bounded comparison of maximum-size distinct and ambiguous operator sets', () => {
  const make = (prefix: string, repeated: boolean): PlanStatement => ({ id: prefix, text: 'SELECT comparison', type: 'SELECT', warnings: [], estimatedCost: null,
    nodes: Array.from({ length: 10_000 }, (_, index): PlanNode => ({ id: prefix + index, nodeId: String(index), parentId: null,
      physicalOp: 'Index Seek', logicalOp: 'Get', object: repeated ? 'T' : 'T' + index, warnings: [], properties: [],
      estimatedRows: 1, estimatedCost: 1, actualRows: index, cpuMs: 0, elapsedMs: 0, executions: 1 })) })
  const measure = (repeated: boolean) => {
    const left = [make('l', repeated)], right = [make('r', repeated)], samples: number[] = []
    for (let index = 0; index < 25; index++) {
      const start = performance.now(), result = comparePlans(left, right)
      const elapsed = performance.now() - start
      expect(result[0].operators).toHaveLength(repeated ? 20_000 : 10_000)
      if (index >= 5) samples.push(elapsed)
    }
    return percentile(samples, 95)
  }
  record({ id: 'node.plan.comparisonP95Ms', value: Math.max(measure(false), measure(true)), unit: 'ms', detail: 'Two 10,000-operator inputs; worst p95 of unique and all-ambiguous roots; 20 warm runs each; worker transport excluded' })
})

it('measures BigQuery query plan schema parse and stage DAG layout at the 1,000-stage cap', () => {
  const stages: BigQueryPlanStage[] = Array.from({ length: 1000 }, (_, i) => ({
    id: String(i),
    name: `S${String(i).padStart(3, '0')}: ${i === 0 ? 'Input' : i % 3 === 0 ? 'Join+' : 'Aggregate'}`,
    status: 'COMPLETE',
    slotMs: 1000 + i * 17,
    waitMsAvg: 12, waitMsMax: 45, waitRatioAvg: 0.05, waitRatioMax: 0.2,
    readMsAvg: 80, readMsMax: 160, readRatioAvg: 0.25, readRatioMax: 0.4,
    computeMsAvg: 120, computeMsMax: 600, computeRatioAvg: 0.6, computeRatioMax: 0.9,
    writeMsAvg: 25, writeMsMax: 50, writeRatioAvg: 0.1, writeRatioMax: 0.15,
    recordsRead: 50_000 + i * 100,
    recordsWritten: 10_000 + i * 25,
    shuffleOutputBytes: 1_048_576,
    shuffleOutputBytesSpilled: i % 10 === 0 ? 65_536 : 0,
    parallelInputs: 16,
    completedParallelInputs: 16,
    inputStages: i === 0 ? [] : i === 1 ? ['0'] : [String(Math.floor((i - 1) / 2)), String(i - 1)],
    steps: [
      { kind: 'READ', substeps: ['$1:id, $2:amount', 'FROM sales.orders'] },
      { kind: 'COMPUTE', substeps: ['$10 := SUM($2)'] }
    ]
  }))
  const rawPlan: BigQueryJobPlan = {
    jobId: 'bq_cap_1000',
    project: 'varia-bench',
    location: 'US',
    state: 'done',
    statementType: 'SELECT',
    totalSlotMs: 9_500_000,
    totalBytesProcessed: 5_000_000_000,
    totalBytesBilled: 5_000_000_000,
    cacheHit: false,
    stages,
    timeline: Array.from({ length: 500 }, (_, t) => ({
      elapsedMs: t * 100,
      totalSlotMs: t * 19_000,
      activeUnits: 32,
      pendingUnits: 4,
      completedUnits: t * 2
    }))
  }

  const parseSamples: number[] = []
  for (let i = 0; i < 25; i++) {
    const start = performance.now()
    const parsed = bigQueryJobPlanResultSchema.parse(rawPlan)
    const elapsed = performance.now() - start
    expect(parsed.stages).toHaveLength(1000)
    if (i >= 5) parseSamples.push(elapsed)
  }

  const layoutSamples: number[] = []
  for (let i = 0; i < 35; i++) {
    const start = performance.now()
    const laid = layoutBigQueryPlan(stages)
    const elapsed = performance.now() - start
    expect(laid.nodes).toHaveLength(1000)
    expect(laid.edges.length).toBeGreaterThan(1000)
    if (i >= 5) layoutSamples.push(elapsed)
  }

  record({ id: 'node.bqPlan.parseCapP95Ms', value: percentile(parseSamples, 95), unit: 'ms', detail: '1,000 BigQuery stages + 500 timeline samples; bigQueryJobPlanResultSchema.parse; 20 warm runs' })
  record({ id: 'node.bqPlan.layoutCapP95Ms', value: percentile(layoutSamples, 95), unit: 'ms', detail: '1,000 BigQuery stages DAG layout; 30 warm runs' })
})
