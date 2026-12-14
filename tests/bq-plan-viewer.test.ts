// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  bigQueryJobPlanParamsSchema, bigQueryJobPlanResultSchema, stageBadges, stagePhaseShares,
  type BigQueryJobPlan, type BigQueryPlanStage
} from '../src/shared/bigquery/plan'
import { bigQueryCopyToTableParamsSchema } from '../src/shared/bigquery/copy'
import { bigQueryWindowedProfileParamsSchema, isBigQueryComplexStatsType } from '../src/shared/bigquery/windowed-profile'
import {
  buildTimeTravelCloneSql, buildTimeTravelQuerySql, validateTimeTravelTimestamp
} from '../src/shared/bigquery/time-travel'
import { buildTimelineRing, layoutBigQueryPlan } from '../src/renderer/src/bigquery/BigQueryPlanLayout'
import BigQueryPlanViewer from '../src/renderer/src/bigquery/BigQueryPlanViewer'
import { SaveToTableDialogContent, isProductionEnvironment } from '../src/renderer/src/bigquery/SaveToTableDialog'
import { TimeTravelDialogContent } from '../src/renderer/src/bigquery/TimeTravelDialog'
import WindowedProfileView from '../src/renderer/src/bigquery/WindowedProfileView'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).reverse().forEach(fn => fn()); vi.restoreAllMocks() })

async function mount(ui: ReactNode, overrides: Partial<Workbench> = {}) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const wb = {
    api: {},
    notifications: { notify: vi.fn() },
    ...overrides
  } as unknown as Workbench
  const root = createRoot(host)
  cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
  await act(async () => {
    root.render(createElement(WorkbenchProvider, { workbench: wb, children: ui }))
  })
  return { host, wb }
}

async function flush() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

function setInputValue(input: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

const sampleStages: BigQueryPlanStage[] = [
  {
    id: '0',
    name: 'S00: Input',
    status: 'COMPLETE',
    slotMs: 4200,
    waitMsAvg: 10, waitMsMax: 20, waitRatioAvg: 0.05, waitRatioMax: 0.1,
    readMsAvg: 200, readMsMax: 300, readRatioAvg: 0.5, readRatioMax: 0.6,
    computeMsAvg: 100, computeMsMax: 150, computeRatioAvg: 0.35, computeRatioMax: 0.4,
    writeMsAvg: 30, writeMsMax: 50, writeRatioAvg: 0.1, writeRatioMax: 0.15,
    recordsRead: 500_000,
    recordsWritten: 120_000,
    shuffleOutputBytes: 4_194_304,
    shuffleOutputBytesSpilled: 0,
    parallelInputs: 16,
    completedParallelInputs: 16,
    inputStages: [],
    steps: [{ kind: 'READ', substeps: ['$1:order_id, $2:amount', 'FROM sales.orders'] }]
  },
  {
    id: '1',
    name: 'S01: Join+',
    status: 'COMPLETE',
    slotMs: 18_500,
    waitMsAvg: 400, waitMsMax: 850, waitRatioAvg: 0.42, waitRatioMax: 0.8,
    readMsAvg: 120, readMsMax: 180, readRatioAvg: 0.1, readRatioMax: 0.15,
    computeMsAvg: 100, computeMsMax: 620, computeRatioAvg: 0.38, computeRatioMax: 0.9,
    writeMsAvg: 80, writeMsMax: 120, writeRatioAvg: 0.1, writeRatioMax: 0.15,
    recordsRead: 120_000,
    recordsWritten: 25_000,
    shuffleOutputBytes: 16_777_216,
    shuffleOutputBytesSpilled: 2_097_152,
    parallelInputs: 32,
    completedParallelInputs: 32,
    inputStages: ['0'],
    steps: [
      { kind: 'JOIN', substeps: ['INNER HASH JOIN EACH WITH EACH ON $1 = $10'] },
      { kind: 'AGGREGATE', substeps: ['GROUP BY $1', '$20 := SUM($2)'] }
    ]
  }
]

const samplePlan: BigQueryJobPlan = {
  jobId: 'bq_job_1',
  project: 'varia-alpha',
  location: 'US',
  state: 'done',
  statementType: 'SELECT',
  totalSlotMs: 22_700,
  totalBytesProcessed: 52_428_800,
  totalBytesBilled: 52_428_800,
  cacheHit: false,
  stages: sampleStages,
  timeline: [
    { elapsedMs: 500, totalSlotMs: 3200, activeUnits: 16, pendingUnits: 4, completedUnits: 2 },
    { elapsedMs: 1500, totalSlotMs: 14_000, activeUnits: 24, pendingUnits: 1, completedUnits: 18 },
    { elapsedMs: 2400, totalSlotMs: 22_700, activeUnits: 0, pendingUnits: 0, completedUnits: 48 }
  ]
}

describe('QOL-24 BigQuery Query Plan layout, badges & slot timeline', () => {
  it('lays out stage DAG topologically left-to-right with directed edges', () => {
    const layout = layoutBigQueryPlan(sampleStages)
    expect(layout.nodes).toHaveLength(2)
    expect(layout.edges).toHaveLength(1)
    const s0 = layout.nodes.find(n => n.id === '0')!
    const s1 = layout.nodes.find(n => n.id === '1')!
    expect(s0.layer).toBe(0)
    expect(s1.layer).toBe(1)
    expect(s1.x).toBeGreaterThan(s0.x + s0.width)
    expect(layout.edges[0].fromId).toBe('0')
    expect(layout.edges[0].toId).toBe('1')
  })

  it('computes Skew (>4x), Shuffle Spill (>0), Wait Contention badges and normalized phase shares', () => {
    expect(stageBadges(sampleStages[0])).toEqual([])
    const badges = stageBadges(sampleStages[1])
    expect(badges.map(b => b.kind)).toEqual(['skew', 'spill', 'wait'])
    expect(badges[0].label).toBe('Skew 6.2×')
    expect(badges[1].label).toBe('Shuffle Spill')
    expect(badges[2].label).toBe('Wait Contention')

    const shares = stagePhaseShares(sampleStages[0])
    expect(shares.hasData).toBe(true)
    expect(shares.wait + shares.read + shares.compute + shares.write).toBeCloseTo(1, 5)
  })

  it('builds a MetricRing for ChartView Slot Timeline with peak metrics', () => {
    const built = buildTimelineRing(samplePlan.timeline)
    expect(built.ring.length).toBe(4) // t=0 anchor + 3 samples
    expect(built.peakActive).toBe(24)
    expect(built.peakPending).toBe(4)
    expect(built.maxCompleted).toBe(48)
    expect(built.maxSlotMs).toBe(22_700)
    expect(built.spanMs).toBe(2400)
  })

  it('validates bigquery.jobs.plan schemas and renders SCRIPT child-job switcher', async () => {
    expect(bigQueryJobPlanParamsSchema.safeParse({ connectionId: '00000000-0000-4000-8000-000000000001', jobId: 'job_1', location: 'US' }).success).toBe(true)
    expect(bigQueryJobPlanResultSchema.safeParse(samplePlan).success).toBe(true)

    const scriptPlan: BigQueryJobPlan = {
      jobId: 'script_root',
      project: 'varia-alpha',
      location: 'US',
      state: 'done',
      statementType: 'SCRIPT',
      numChildJobs: 2,
      stages: [],
      timeline: [],
      childJobs: [
        { jobId: 'child_1', location: 'US', state: 'done', statement: 'DECLARE', sql: 'DECLARE x INT64 DEFAULT 1' },
        { jobId: 'child_2', location: 'US', state: 'done', statement: 'SELECT', slotMs: 22_700, sql: 'SELECT * FROM sales.orders' }
      ]
    }
    const bigQueryJobPlan = vi.fn(async (params: { jobId: string }) => ({
      ok: true as const,
      value: params.jobId === 'child_2' ? { ...samplePlan, jobId: 'child_2' } : scriptPlan
    }))

    const { host } = await mount(
      createElement(BigQueryPlanViewer, { connectionId: '00000000-0000-4000-8000-000000000001', jobId: 'script_root', location: 'US', api: { bigQueryJobPlan } })
    )
    await flush()
    expect(host.textContent).toContain('Multi-statement script (2 child jobs)')

    const childBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('sales.orders'))!
    expect(childBtn).toBeTruthy()
    await act(async () => { childBtn.click() })
    await flush()

    expect(bigQueryJobPlan).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'child_2' }))
    expect(host.textContent).toContain('S00: Input')
    expect(host.textContent).toContain('FROM sales.orders')
  })
})

describe('QOL-24 Save Results to BigQuery Table dialog & WRITE_TRUNCATE confirmation', () => {
  it('validates copyToTable params and requires explicit confirmation for WRITE_TRUNCATE (extra typed table on Production)', async () => {
    expect(bigQueryCopyToTableParamsSchema.safeParse({
      connectionId: '00000000-0000-4000-8000-000000000001',
      jobId: 'job_1',
      destination: { project: 'varia-alpha', dataset: 'analytics', table: 'orders_copy' },
      writeDisposition: 'WRITE_TRUNCATE'
    }).success).toBe(true)
    expect(bigQueryCopyToTableParamsSchema.safeParse({
      connectionId: '00000000-0000-4000-8000-000000000001',
      resultId: 1,
      generation: 1,
      jobId: 'job_1',
      destination: { project: 'varia-alpha', dataset: 'analytics', table: 'orders_copy' },
      writeDisposition: 'WRITE_EMPTY'
    }).success).toBe(false)

    expect(isProductionEnvironment('Production')).toBe(true)
    expect(isProductionEnvironment('Staging')).toBe(false)

    const bigQueryCopyToTable = vi.fn(async () => ({
      ok: true as const,
      value: {
        jobId: 'copy_99',
        location: 'US',
        destination: { project: 'varia-alpha', dataset: 'analytics', table: 'prod_orders' },
        writeDisposition: 'WRITE_TRUNCATE' as const,
        rowsCopied: 1200,
        bytesCopied: 65536,
        elapsedMs: 420
      }
    }))
    const onClose = vi.fn()

    await mount(
      createElement(SaveToTableDialogContent, {
        request: {
          connectionId: '00000000-0000-4000-8000-000000000001',
          defaultProject: 'varia-alpha',
          defaultDataset: 'analytics',
          sourceLabel: 'Query1.sql — Result 1',
          environment: 'Production',
          jobId: 'job_1',
          location: 'US'
        },
        onClose,
        api: { bigQueryCopyToTable }
      })
    )
    await flush()

    const dialog = document.body.querySelector('.bq-save-table-dialog') ?? document.body
    const tableInput = dialog.querySelector<HTMLInputElement>('input[placeholder="saved_results_2026"]')!
    const select = dialog.querySelector<HTMLSelectElement>('select')!
    await act(async () => {
      setInputValue(tableInput, 'prod_orders')
      setInputValue(select, 'WRITE_TRUNCATE')
    })

    const submitBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Overwrite Table') as HTMLButtonElement
    expect(submitBtn).toBeTruthy()
    expect(submitBtn.disabled).toBe(true)
    expect(dialog.textContent).toContain('Production connection (Production): Destructive overwrite')

    // Checkbox alone is not enough on Production
    const checkbox = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    await act(async () => { checkbox.click() })
    expect(submitBtn.disabled).toBe(true)

    // Typing destination table name unlocks Overwrite Table
    const prodInput = dialog.querySelector<HTMLInputElement>('input[placeholder="prod_orders"]')!
    await act(async () => { setInputValue(prodInput, 'prod_orders') })
    expect(submitBtn.disabled).toBe(false)

    await act(async () => { submitBtn.click() })
    await flush()

    expect(bigQueryCopyToTable).toHaveBeenCalledWith({
      connectionId: '00000000-0000-4000-8000-000000000001',
      jobId: 'job_1',
      location: 'US',
      destination: { project: 'varia-alpha', dataset: 'analytics', table: 'prod_orders' },
      writeDisposition: 'WRITE_TRUNCATE'
    })
    expect(onClose).toHaveBeenCalled()
  })
})

describe('QOL-24 Time Travel helper SQL generation & backtick escaping', () => {
  it('validates timestamps within BigQuery time-travel window and rejects future or expired timestamps', () => {
    const now = Date.UTC(2026, 11, 14, 12, 0, 0)
    expect(validateTimeTravelTimestamp(now - 60 * 60 * 1000, now, 168).valid).toBe(true)
    expect(validateTimeTravelTimestamp(now + 60_000, now, 168)).toMatchObject({ valid: false, error: expect.stringContaining('future') })
    expect(validateTimeTravelTimestamp(now - 169 * 60 * 60 * 1000, now, 168)).toMatchObject({ valid: false, error: expect.stringContaining('7-day') })
    expect(validateTimeTravelTimestamp('not-a-date', now, 168).valid).toBe(false)
  })

  it('escapes backticks and backslashes safely in generated SELECT and CLONE SQL', () => {
    const src = { project: 'my-proj', dataset: 'sales_us', table: 'odd`table\\name' }
    const dst = { project: 'my-proj', dataset: 'sales_us', table: 'restored`tbl' }
    const ts = '2026-12-14T11:00:00.000Z'

    const selectSql = buildTimeTravelQuerySql(src, ts)
    expect(selectSql).toContain('FROM `my-proj`.`sales_us`.`odd\\`table\\\\name`')
    expect(selectSql).toContain("FOR SYSTEM_TIME AS OF TIMESTAMP '2026-12-14T11:00:00.000Z'")

    const cloneSql = buildTimeTravelCloneSql(src, dst, ts)
    expect(cloneSql).toContain('CREATE TABLE `my-proj`.`sales_us`.`restored\\`tbl`')
    expect(cloneSql).toContain('CLONE `my-proj`.`sales_us`.`odd\\`table\\\\name`')
    expect(cloneSql).toContain("FOR SYSTEM_TIME AS OF TIMESTAMP '2026-12-14T11:00:00.000Z'")
  })

  it('opens generated SQL from TimeTravelDialogContent for Query mode', async () => {
    const onOpenSql = vi.fn()
    const onClose = vi.fn()
    const now = Date.UTC(2026, 11, 14, 12, 0, 0)
    await mount(
      createElement(TimeTravelDialogContent, {
        request: { connectionId: '00000000-0000-4000-8000-000000000001', project: 'varia-alpha', dataset: 'sales', table: 'orders', initialMode: 'query', maxTimeTravelHours: 168 },
        nowMs: now,
        onOpenSql,
        onClose
      })
    )
    const dialog = document.body.querySelector('.bq-time-travel-dialog') ?? document.body
    const preset15 = [...dialog.querySelectorAll('button')].find(b => b.textContent === '15 min ago')!
    await act(async () => { preset15.click() })
    const okBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Open SQL in New Tab')!
    await act(async () => { okBtn.click() })
    expect(onOpenSql).toHaveBeenCalledTimes(1)
    expect(onOpenSql.mock.calls[0][0]).toContain("FOR SYSTEM_TIME AS OF TIMESTAMP '2026-12-14T11:45:00.000Z'")
    expect(onClose).toHaveBeenCalled()
  })
})

describe('QOL-24 Opt-in Windowed Push-Down Quick Profiling', () => {
  it('enforces maxColumns (32) in schema and identifies complex BigQuery types', () => {
    expect(bigQueryWindowedProfileParamsSchema.safeParse({
      connectionId: '00000000-0000-4000-8000-000000000001',
      resultId: 1,
      generation: 1,
      columns: Array.from({ length: 33 }, (_, i) => i),
      dryRun: true
    }).success).toBe(false)
    expect(isBigQueryComplexStatsType('ARRAY<STRING>')).toBe(true)
    expect(isBigQueryComplexStatsType('STRUCT<a INT64>')).toBe(true)
    expect(isBigQueryComplexStatsType('JSON')).toBe(true)
    expect(isBigQueryComplexStatsType('GEOGRAPHY')).toBe(true)
    expect(isBigQueryComplexStatsType('INT64')).toBe(false)
  })

  it('runs free dryRun estimate first, then executes push-down profile on explicit confirm with complex-type display', async () => {
    const bigQueryWindowedProfile = vi.fn(async (params: { dryRun: boolean }) => ({
      ok: true as const,
      value: params.dryRun
        ? {
            dryRun: true,
            bytesProcessed: 10_485_760,
            totalRows: 5000,
            profiledColumns: 2,
            skippedColumns: 0,
            skippedStatsColumns: ['payload_json']
          }
        : {
            dryRun: false,
            bytesProcessed: 10_485_760,
            bytesBilled: 10_485_760,
            totalRows: 5000,
            profiledColumns: 2,
            skippedColumns: 0,
            skippedStatsColumns: ['payload_json'],
            columns: [
              { column: 0, name: 'order_id', type: 'INT64', nullCount: 0, nonNullCount: 5000, distinctApprox: 4990, min: '1', max: '5000' },
              { column: 1, name: 'payload_json', type: 'JSON', nullCount: 25, nonNullCount: 4975, statsSkippedReason: 'Complex type (JSON): null count only' }
            ]
          }
    }))

    const { host } = await mount(
      createElement(WindowedProfileView, {
        connectionId: '00000000-0000-4000-8000-000000000001',
        resultId: 1,
        generation: 1,
        columns: [0, 1],
        prices: true,
        onPickColumn: vi.fn(),
        api: { bigQueryWindowedProfile }
      })
    )
    await flush()

    expect(bigQueryWindowedProfile).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true }))
    expect(host.textContent).toContain('payload_json')
    expect(host.textContent).toContain('NULL count only')

    const runBtn = [...host.querySelectorAll('button')].find(b => b.textContent === 'Run Push-Down Profile')!
    await act(async () => { runBtn.click() })
    await flush()

    expect(bigQueryWindowedProfile).toHaveBeenCalledWith(expect.objectContaining({ dryRun: false }))
    expect(host.textContent).toContain('order_id')
    expect(host.textContent).toContain('Complex type (JSON): null count only')
  })
})
