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
  buildTimeTravelCloneSql, buildTimeTravelQuerySql, validateCloneDestination, validateTimeTravelTimestamp
} from '../src/shared/bigquery/time-travel'
import { buildTimelineRing, layoutBigQueryPlan } from '../src/renderer/src/bigquery/BigQueryPlanLayout'
import BigQueryPlanViewer from '../src/renderer/src/bigquery/BigQueryPlanViewer'
import { SaveToTableDialogContent, isProductionEnvironment } from '../src/renderer/src/bigquery/SaveToTableDialog'
import { TimeTravelDialogContent } from '../src/renderer/src/bigquery/TimeTravelDialog'
import WindowedProfileView from '../src/renderer/src/bigquery/WindowedProfileView'
import { outputContribution } from '../src/renderer/src/contributions/output'
import { explorerContribution } from '../src/renderer/src/contributions/explorer'
import { CommandService } from '../src/renderer/src/core/commands'
import ColumnProfilePanel from '../src/renderer/src/results/ColumnProfilePanel'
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

  it('covers Round 1 regressions: dedup layout, consistent phase shares, strict time-travel, destructive dialog, stale profile races, and read-only/diff guards', async () => {
    // L-2: layoutBigQueryPlan deduplicates duplicate stage IDs and duplicate inputStages
    const dupLayout = layoutBigQueryPlan([
      sampleStages[0],
      { ...sampleStages[0], name: 'Duplicate S00' },
      { ...sampleStages[1], inputStages: ['0', '0', '1'] }
    ])
    expect(dupLayout.nodes).toHaveLength(2)
    expect(dupLayout.nodes[0].stage.name).toBe('S00: Input')
    expect(dupLayout.edges).toHaveLength(1)

    // M-3: stagePhaseShares uses a single consistent unit (never mixing ratios with ms) and ignores NaN
    const mixedShares = stagePhaseShares({
      id: '9', name: 'Mixed', inputStages: [], steps: [],
      waitRatioAvg: 0.25, readMsAvg: 5000, computeRatioAvg: 0.75, writeRatioAvg: Number.NaN
    })
    expect(mixedShares.hasData).toBe(true)
    expect(mixedShares.wait).toBeCloseTo(0.25, 5)
    expect(mixedShares.read).toBe(0)
    expect(mixedShares.compute).toBeCloseTo(0.75, 5)
    expect(mixedShares.write).toBe(0)

    // L-3: RANGE, RANGE<...>, and INTERVAL are complex non-profileable stats types
    expect(isBigQueryComplexStatsType('RANGE')).toBe(true)
    expect(isBigQueryComplexStatsType('RANGE<DATE>')).toBe(true)
    expect(isBigQueryComplexStatsType('INTERVAL')).toBe(true)

    // M-4: strict UTC timestamp parsing, self-clone rejection, and strict SQL builder guards
    const now = Date.UTC(2026, 11, 14, 12, 0, 0)
    expect(validateTimeTravelTimestamp('2026-12-14 11:00:00 UTC', now, 168).valid).toBe(true)
    expect(validateTimeTravelTimestamp('2026-12-14T13:00:00+02:00', now, 168).valid).toBe(true)
    expect(validateTimeTravelTimestamp('Dec 14 2026 11:00', now, 168).valid).toBe(false)
    expect(validateTimeTravelTimestamp('2026-02-31 11:00:00', now, 168).valid).toBe(false)
    expect(validateTimeTravelTimestamp("2026-12-14 11:00:00'\n--", now, 168).valid).toBe(false)
    expect(validateCloneDestination(
      { project: 'varia-alpha', dataset: 'sales', table: 'orders' },
      { project: 'varia-alpha', dataset: 'sales', table: 'orders' }
    )).toContain('different')
    expect(() => buildTimeTravelQuerySql(
      { project: 'varia-alpha', dataset: 'sales', table: 'orders' },
      "2026-12-14T11:00:00.000Z'; DROP TABLE x;--"
    )).toThrow(RangeError)
    expect(() => buildTimeTravelCloneSql(
      { project: 'varia-alpha', dataset: 'sales', table: 'orders' },
      { project: 'varia-alpha', dataset: 'sales', table: 'orders_copy' },
      '2026-12-14T11:00:00.000Z\n--'
    )).toThrow(RangeError)

    // M-5 & L-4: SaveToTableDialog destructive styling, Enter-key block on WRITE_TRUNCATE, disabled fields while submitting,
    // no onClose after unmount, and datasets datalist only for defaultProject
    let resolveCopy!: (v: unknown) => void
    const pendingCopy = new Promise(resolve => { resolveCopy = resolve })
    const bigQueryCopyToTable = vi.fn(() => pendingCopy as never)
    const onClose = vi.fn()
    const mountedSave = await mount(createElement(SaveToTableDialogContent, {
      request: {
        connectionId: '00000000-0000-4000-8000-000000000001',
        defaultProject: 'varia-alpha',
        defaultDataset: 'analytics',
        sourceLabel: 'Q1 — Result 1',
        jobId: 'job_1',
        location: 'US'
      },
      onClose,
      api: {
        bigQueryCopyToTable,
        databases: async () => ({
          ok: true as const,
          value: [
            { name: 'analytics', isSystem: false, isSnapshot: false },
            { name: 'mart', isSystem: false, isSnapshot: false }
          ]
        })
      }
    }))
    await flush()
    const saveDialog = document.body.querySelector('.bq-save-table-dialog')!
    const projInput = saveDialog.querySelector<HTMLInputElement>('input[maxlength="128"]')!
    const dsInput = saveDialog.querySelector<HTMLInputElement>('input[placeholder="analytics"]')!
    const tblInput = saveDialog.querySelector<HTMLInputElement>('input[placeholder="saved_results_2026"]')!
    const modeSelect = saveDialog.querySelector<HTMLSelectElement>('select')!
    expect(dsInput.getAttribute('list')).toBeTruthy()
    await act(async () => { setInputValue(projInput, 'other-project') })
    expect(dsInput.getAttribute('list')).toBeNull()
    await act(async () => { setInputValue(projInput, 'varia-alpha') })
    expect(dsInput.getAttribute('list')).toBeTruthy()
    await act(async () => {
      setInputValue(tblInput, 't_out')
      setInputValue(modeSelect, 'WRITE_TRUNCATE')
    })
    const overwriteBtn = [...saveDialog.querySelectorAll('button')].find(b => b.textContent === 'Overwrite Table') as HTMLButtonElement
    expect(overwriteBtn.className).toContain('danger')
    const confirmBox = saveDialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    await act(async () => { confirmBox.click() })
    // Enter on input must NOT submit WRITE_TRUNCATE
    await act(async () => { tblInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect(bigQueryCopyToTable).not.toHaveBeenCalled()
    // Clicking the destructive button submits and disables all fields while submitting
    await act(async () => { overwriteBtn.click() })
    expect(bigQueryCopyToTable).toHaveBeenCalledTimes(1)
    expect(projInput.disabled).toBe(true)
    expect(dsInput.disabled).toBe(true)
    expect(tblInput.disabled).toBe(true)
    expect(modeSelect.disabled).toBe(true)
    // Unmounting before resolve prevents stale onClose
    cleanups.pop()!()
    resolveCopy({ ok: true, value: { jobId: 'c1', destination: { project: 'varia-alpha', dataset: 'analytics', table: 't_out' }, writeDisposition: 'WRITE_TRUNCATE', elapsedMs: 10 } })
    await flush()
    expect(onClose).not.toHaveBeenCalled()
    void mountedSave

    // H-3: WindowedProfileView drops stale runProfile response when columns change mid-flight
    let resolveRun!: (v: unknown) => void
    let callIdx = 0
    const raceApi = vi.fn((params: { dryRun: boolean; columns?: number[] }) => {
      callIdx++
      if (!params.dryRun) return new Promise(resolve => { resolveRun = resolve }) as never
      return Promise.resolve({
        ok: true as const,
        value: {
          dryRun: true,
          bytesProcessed: (params.columns?.length ?? 1) * 1024,
          totalRows: 100,
          profiledColumns: params.columns?.length ?? 1,
          skippedColumns: 0,
          skippedStatsColumns: []
        }
      })
    })
    const raceHost = document.createElement('div')
    document.body.appendChild(raceHost)
    const raceRoot = createRoot(raceHost)
    cleanups.push(() => { act(() => { raceRoot.unmount() }); raceHost.remove() })
    const renderProfile = (cols: number[]) => createElement(WindowedProfileView, {
      connectionId: '00000000-0000-4000-8000-000000000001',
      resultId: 1, generation: 1, columns: cols, prices: false, onPickColumn: vi.fn(), api: { bigQueryWindowedProfile: raceApi }
    })
    await act(async () => { raceRoot.render(renderProfile([0])) })
    await flush()
    const runProfileBtn = [...raceHost.querySelectorAll('button')].find(b => b.textContent === 'Run Push-Down Profile')!
    await act(async () => { runProfileBtn.click() })
    // Switch columns while runProfile is still in flight
    await act(async () => { raceRoot.render(renderProfile([0, 1])) })
    await flush()
    // Now resolve the stale runProfile from [0]; it MUST be ignored
    resolveRun({
      ok: true,
      value: {
        dryRun: false, bytesProcessed: 1024, totalRows: 100, profiledColumns: 1, skippedColumns: 0, skippedStatsColumns: [],
        columns: [{ column: 0, name: 'stale_col', type: 'INT64', nullCount: 0, nonNullCount: 100 }]
      }
    })
    await flush()
    expect(raceHost.textContent).not.toContain('stale_col')
    expect(callIdx).toBeGreaterThanOrEqual(3)

    // C-1 & M-2: outputContribution blocks bigquery.saveResultsToTable for readOnlyLock, connection.readOnly, non-completed, and diff entries
    const makeOutputCommands = (opts: { readOnlyLock?: boolean; connReadOnly?: boolean; status?: string; kind?: string; sample?: boolean; state?: string }) => {
      const cmds = new CommandService()
      const openSpy = vi.fn()
      const entry = {
        key: 'e1', ordinal: 1,
        sample: opts.sample ?? false,
        descriptor: { resultId: 1, generation: 1, kind: opts.kind ?? 'rows', columns: [] },
        handle: { key: { resultId: 1, generation: 1 }, getSnapshot: () => ({ state: opts.state ?? 'complete', residence: 'remote' }) }
      }
      const doc = { id: 't1', kind: 'sql', name: 'Q1.sql', connectionId: 'c1', database: 'sales', readOnlyLock: opts.readOnlyLock ?? false }
      const tab = { queryId: 'q1', status: opts.status ?? 'completed', sets: [entry], summary: { job: { jobId: 'j1', location: 'US' } } }
      outputContribution({
        commands: cmds,
        documents: { get: (id: string) => id === 't1' ? doc : undefined, getSnapshot: () => ({ activeId: 't1' }) } as never,
        connections: {
          isLiveBigQuery: () => true,
          get: () => ({ id: 'c1', server: 'proj', options: { provider: 'bigquery', project: 'proj', readOnly: opts.connReadOnly ?? false } })
        } as never,
        results: { getSnapshot: () => ({ t1: tab }), focusedEntry: () => entry, context: { getSnapshot: () => ({}) } } as never,
        output: {} as never, queries: {} as never, settings: { get: () => ({}) } as never,
        resultsSearch: {} as never, menuTargets: {} as never,
        bigQuerySaveTable: { open: openSpy } as never
      } as never, { writeClipboardText: vi.fn() } as never)
      return { cmds, openSpy }
    }
    const roLock = makeOutputCommands({ readOnlyLock: true })
    expect(roLock.cmds.canRun('bigquery.saveResultsToTable')).toBe(false)
    await roLock.cmds.execute('bigquery.saveResultsToTable', undefined, 'toolbar')
    expect(roLock.openSpy).not.toHaveBeenCalled()

    const roConn = makeOutputCommands({ connReadOnly: true })
    expect(roConn.cmds.canRun('bigquery.saveResultsToTable')).toBe(false)

    const failedTab = makeOutputCommands({ status: 'error' })
    expect(failedTab.cmds.canRun('bigquery.saveResultsToTable')).toBe(false)

    const diffEntry = makeOutputCommands({ kind: 'diff' })
    expect(diffEntry.cmds.canRun('bigquery.saveResultsToTable')).toBe(false)

    const pivotEntry = makeOutputCommands({ kind: 'pivot' })
    expect(pivotEntry.cmds.canRun('bigquery.saveResultsToTable')).toBe(false)

    const combinedEntry = makeOutputCommands({ kind: 'combined' })
    expect(combinedEntry.cmds.canRun('bigquery.saveResultsToTable')).toBe(false)

    const sampleEntry = makeOutputCommands({ sample: true })
    expect(sampleEntry.cmds.canRun('bigquery.saveResultsToTable')).toBe(false)

    const releasedEntry = makeOutputCommands({ state: 'released' })
    expect(releasedEntry.cmds.canRun('bigquery.saveResultsToTable')).toBe(false)

    const lostEntry = makeOutputCommands({ state: 'lost' })
    expect(lostEntry.cmds.canRun('bigquery.saveResultsToTable')).toBe(false)

    const allowedTab = makeOutputCommands({})
    expect(allowedTab.cmds.canRun('bigquery.saveResultsToTable')).toBe(true)

    // L-5: explorerContribution enables BigQuery time-travel commands without requiring `queries`
    const expCmds = new CommandService()
    const openTt = vi.fn()
    const tableNode = {
      id: 'n1', connectionId: 'c1', kind: 'table', lost: false, provider: 'bigquery' as const,
      ref: { type: 'object', object: { kind: 'bqTable', project: 'proj', dataset: 'sales', name: 'orders' } }
    }
    explorerContribution({
      commands: expCmds,
      documents: {} as never,
      connections: { isLive: () => true, get: () => ({ id: 'c1' }) } as never,
      explorer: { getSnapshot: () => ({ selected: 'n1' }), menuNode: () => tableNode } as never,
      windows: {} as never,
      bigQueryTimeTravel: { open: openTt }
    } as never, { writeClipboardText: vi.fn() })
    const explorerArgs = {
      target: { kind: 'explorer' as const, node: tableNode as never },
      state: {
        backendReady: true,
        documentBusy: false,
        explorerSelectionKind: 'bqTable' as const,
        explorerSelectionProvider: 'bigquery' as const,
        activeWorkspace: 'sql' as const
      }
    }
    expect(expCmds.canRun('explorer.bigQueryTimeTravelQuery', explorerArgs)).toBe(true)
    expect(expCmds.canRun('explorer.bigQueryTimeTravelClone', explorerArgs)).toBe(true)
    await expCmds.execute('explorer.bigQueryTimeTravelClone', explorerArgs, 'menu')
    expect(openTt).toHaveBeenCalledWith({ connectionId: 'c1', project: 'proj', dataset: 'sales', table: 'orders', initialMode: 'clone' })
  })

  it('covers Round 2 regressions: derived remote profile & save-to-table, 0-stage child plan & toolbar scoping, SubDialog focus stability, and WindowedProfileView cap/disconnect copy', async () => {
    // H-1: ColumnProfilePanel profiles the active derived remote view handle (resultId 25), not unfiltered base (resultId 10)
    const profileRpc = vi.fn(async () => ({
      ok: true as const,
      value: { dryRun: true, bytesProcessed: 4096, totalRows: 50, profiledColumns: 1, skippedColumns: 0, skippedStatsColumns: [] }
    }))
    const prevVaria = (window as unknown as { varia?: unknown }).varia
    ;(window as unknown as { varia: unknown }).varia = { bigQueryWindowedProfile: profileRpc }
    try {
      const baseSnap = { state: 'complete', residence: 'remote', rowsAvailable: 1000, revision: 1 }
      const derivedSnap = { state: 'complete', residence: 'remote', rowsAvailable: 50, revision: 1 }
      const baseHandle = {
        key: { resultId: 10, generation: 2 },
        subscribe: () => () => {},
        getSnapshot: () => baseSnap
      }
      const derivedView = {
        key: { resultId: 25, generation: 2 },
        viewId: 1,
        base: baseHandle,
        filters: [{ column: 0, op: 'in', nulls: false, rows: [1] }],
        complete: true,
        baseRows: 1000,
        subscribe: () => () => {},
        getSnapshot: () => derivedSnap
      }
      const entry = {
        key: 'r1', ordinal: 1, number: 1,
        descriptor: { resultId: 10, generation: 2, kind: 'rows', columns: [{ name: 'region', type: 'STRING' }] },
        handle: baseHandle
      }
      const tab = { queryId: 'q1', status: 'completed', sets: [entry], focused: 'r1' }
      const resultsSnap = { t1: tab }
      const settingsSnap = {
        values: {
          'queryResults.grid.columnProfilePosition': 'right',
          'queryResults.grid.columnProfileWidth': 300,
          'queryResults.grid.columnProfileSelectedOnly': false,
          'queryExecution.bigQuery.showCost': 'both'
        }
      }
      const compareSnap = { info: new Map() }
      const docRef = { id: 't1', connectionId: '00000000-0000-4000-8000-000000000001' }
      const emptyStore = { subscribe: () => () => {}, getSnapshot: () => 0 }
      await mount(
        createElement(ColumnProfilePanel, { tabId: 't1', tab: tab as never, shown: 'r1', paneVisible: true }),
        {
          results: {
            subscribe: () => () => {},
            getSnapshot: () => resultsSnap,
            selections: emptyStore,
            columnLayouts: emptyStore,
            focusedEntry: () => entry,
            gridState: () => undefined,
            sortOf: () => ({ view: derivedView }),
            selection: () => undefined,
            columnLayout: () => undefined,
            selectColumn: vi.fn(),
            currentEntry: () => entry
          } as never,
          commands: { execute: vi.fn() } as never,
          settings: {
            subscribe: () => () => {},
            getSnapshot: () => settingsSnap,
            choose: vi.fn(async () => {})
          } as never,
          profilePeek: { subscribe: () => () => {}, getSnapshot: () => undefined, pointer: vi.fn(), leave: vi.fn() } as never,
          menuTargets: { register: () => () => {} } as never,
          gestures: { subscribe: () => () => {}, getSnapshot: () => 0, phrase: () => 'off', matches: () => false } as never,
          compare: { subscribe: () => () => {}, getSnapshot: () => compareSnap } as never,
          documents: {
            subscribe: () => () => {},
            get: (id: string) => id === 't1' ? docRef : undefined
          } as never
        }
      )
      await flush()
      expect(profileRpc).toHaveBeenCalledWith(expect.objectContaining({ resultId: 25, generation: 2, dryRun: true }))
    } finally {
      ;(window as unknown as { varia?: unknown }).varia = prevVaria
    }

    // H-2: outputContribution copies derived remote view and refuses 0-result DDL, bare tabs, filtered in-memory views, and in-memory SCRIPT jobs
    const makeSaveCmd = (opts: {
      bare?: boolean
      emptySets?: boolean
      residence?: 'remote' | 'memory'
      drawnResidence?: 'remote' | 'memory'
      statementType?: string
    }) => {
      const cmds = new CommandService()
      const openSpy = vi.fn()
      const baseHandle = {
        key: { resultId: 10, generation: 3 },
        getSnapshot: () => ({ state: 'complete', residence: opts.residence ?? 'memory' })
      }
      const derivedHandle = opts.drawnResidence
        ? { key: { resultId: 42, generation: 3 }, getSnapshot: () => ({ state: 'complete', residence: opts.drawnResidence }) }
        : undefined
      const entry = {
        key: 'e1', ordinal: 1,
        descriptor: { resultId: 10, generation: 3, kind: 'rows', columns: [] },
        handle: baseHandle
      }
      const doc = { id: 't1', kind: 'sql', name: 'Q1.sql', connectionId: 'c1', database: 'sales', readOnlyLock: false }
      const tab = {
        queryId: 'q1',
        bare: opts.bare ?? false,
        status: 'completed',
        sets: opts.emptySets ? [] : [entry],
        summary: { job: { jobId: 'j1', location: 'US', statementType: opts.statementType ?? 'SELECT' } }
      }
      outputContribution({
        commands: cmds,
        documents: { get: (id: string) => id === 't1' ? doc : undefined, getSnapshot: () => ({ activeId: 't1' }) } as never,
        connections: {
          isLiveBigQuery: () => true,
          get: () => ({ id: 'c1', server: 'proj', options: { provider: 'bigquery', project: 'proj', readOnly: false } })
        } as never,
        results: {
          getSnapshot: () => ({ t1: tab }),
          focusedEntry: () => opts.emptySets ? undefined : entry,
          drawnViewOf: () => derivedHandle,
          context: { getSnapshot: () => ({}) }
        } as never,
        output: {} as never, queries: {} as never, settings: { get: () => ({}) } as never,
        resultsSearch: {} as never, menuTargets: {} as never,
        bigQuerySaveTable: { open: openSpy } as never
      } as never, { writeClipboardText: vi.fn() } as never)
      return { cmds, openSpy }
    }

    // Filtered remote view copies the derived remote view (resultId 42)
    const derivedRemote = makeSaveCmd({ residence: 'remote', drawnResidence: 'remote' })
    expect(derivedRemote.cmds.canRun('bigquery.saveResultsToTable')).toBe(true)
    const runArgs = { state: { activeWorkspace: 'sql' as const, documentProvider: 'bigquery' as const, backendReady: true, hasResults: true } }
    await derivedRemote.cmds.execute('bigquery.saveResultsToTable', runArgs, 'toolbar')
    expect(derivedRemote.openSpy).toHaveBeenCalledWith(expect.objectContaining({ resultId: 42, generation: 3 }))

    // 0-result DDL/DML, bare tab, filtered in-memory view, and in-memory SCRIPT must all be refused
    expect(makeSaveCmd({ emptySets: true }).cmds.canRun('bigquery.saveResultsToTable')).toBe(false)
    expect(makeSaveCmd({ bare: true }).cmds.canRun('bigquery.saveResultsToTable')).toBe(false)
    expect(makeSaveCmd({ residence: 'memory', drawnResidence: 'memory' }).cmds.canRun('bigquery.saveResultsToTable')).toBe(false)
    expect(makeSaveCmd({ residence: 'memory', statementType: 'SCRIPT' }).cmds.canRun('bigquery.saveResultsToTable')).toBe(false)
    expect(makeSaveCmd({ residence: 'memory', statementType: 'SELECT' }).cmds.canRun('bigquery.saveResultsToTable')).toBe(true)

    // M-1 & M-2: 0-stage child job shows empty state (not script chooser) while keeping toolbar select;
    // toolbar metrics clear while switching to another child and zoom buttons are disabled when !showCanvas
    let resolveChild3!: (v: unknown) => void
    const scriptRootPlan: BigQueryJobPlan = {
      jobId: 'script_root', project: 'varia-alpha', location: 'US', state: 'done', statementType: 'SCRIPT', numChildJobs: 3,
      stages: [], timeline: [],
      childJobs: [
        { jobId: 'child_1', location: 'US', state: 'done', statement: 'DECLARE', sql: 'DECLARE x INT64 DEFAULT 1' },
        { jobId: 'child_2', location: 'US', state: 'done', statement: 'SELECT', slotMs: 22_700, sql: 'SELECT * FROM sales.orders' },
        { jobId: 'child_3', location: 'US', state: 'done', statement: 'SELECT', slotMs: 9_000, sql: 'SELECT * FROM sales.customers' }
      ]
    }
    const planApi = vi.fn((params: { jobId: string }) => {
      if (params.jobId === 'child_1') {
        return Promise.resolve({
          ok: true as const,
          value: { jobId: 'child_1', project: 'varia-alpha', location: 'US', state: 'done' as const, statementType: 'DECLARE', stages: [], timeline: [] }
        })
      }
      if (params.jobId === 'child_2') {
        return Promise.resolve({ ok: true as const, value: { ...samplePlan, jobId: 'child_2' } })
      }
      if (params.jobId === 'child_3') {
        return new Promise(resolve => { resolveChild3 = resolve }) as never
      }
      return Promise.resolve({ ok: true as const, value: scriptRootPlan })
    })
    const { host: planHost } = await mount(
      createElement(BigQueryPlanViewer, { connectionId: '00000000-0000-4000-8000-000000000001', jobId: 'script_root', location: 'US', api: { bigQueryJobPlan: planApi } })
    )
    await flush()
    // Pick child_1 (0 stages) -> shows empty state, NOT script chooser, while toolbar <select> remains visible
    const child1Btn = [...planHost.querySelectorAll('button')].find(b => b.textContent?.includes('DECLARE x'))!
    await act(async () => { child1Btn.click() })
    await flush()
    expect(planHost.textContent).toContain('No query execution stages available')
    expect(planHost.textContent).not.toContain('Multi-statement script (3 child jobs)')
    const picker = planHost.querySelector<HTMLSelectElement>('select[aria-label="Select script child statement"]')!
    expect(picker).toBeTruthy()
    // Zoom buttons disabled when !showCanvas
    const zoomInBtn = planHost.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!
    expect(zoomInBtn.disabled).toBe(true)

    // Switch to child_2 (has slot time 22.7 s), then switch to pending child_3 -> stale child_2 metrics cleared immediately!
    await act(async () => { setInputValue(picker, 'child_2') })
    await flush()
    expect(planHost.textContent).toContain('22.7 s')
    await act(async () => { setInputValue(picker, 'child_3') })
    expect(planHost.textContent).not.toContain('22.7 s')
    expect(zoomInBtn.disabled).toBe(true)
    resolveChild3({ ok: false, error: 'Not found' })
    await flush()
    expect(planHost.textContent).not.toContain('22.7 s')
    expect(zoomInBtn.disabled).toBe(true)

    // M-3: Toggling Write mode to WRITE_TRUNCATE and back must NOT yank focus out of the <select>
    await mount(createElement(SaveToTableDialogContent, {
      request: {
        connectionId: '00000000-0000-4000-8000-000000000001',
        defaultProject: 'varia-alpha',
        defaultDataset: 'analytics',
        sourceLabel: 'Q1 — Result 1',
        jobId: 'job_1',
        location: 'US'
      },
      onClose: vi.fn(),
      api: { bigQueryCopyToTable: vi.fn() }
    }))
    await flush()
    const focusDialog = document.body.querySelector('.bq-save-table-dialog')!
    const writeModeSelect = focusDialog.querySelector<HTMLSelectElement>('select')!
    await act(async () => { writeModeSelect.focus() })
    expect(document.activeElement).toBe(writeModeSelect)
    await act(async () => { setInputValue(writeModeSelect, 'WRITE_TRUNCATE') })
    expect(document.activeElement).toBe(writeModeSelect)
    await act(async () => { setInputValue(writeModeSelect, 'WRITE_EMPTY') })
    expect(document.activeElement).toBe(writeModeSelect)

    // L-1: WindowedProfileView "beyond cap" copy uses omittedPastCap (columns.length - 32), not backend skippedColumns,
    // and disables Re-run + shows reconnect hint when disconnected
    const { host: capHost } = await mount(createElement(WindowedProfileView, {
      connectionId: '00000000-0000-4000-8000-000000000001',
      resultId: 1, generation: 1, columns: [0, 1], prices: false, onPickColumn: vi.fn(),
      initialEstimate: { dryRun: true, bytesProcessed: 1024, profiledColumns: 2, skippedColumns: 8, skippedStatsColumns: [] }
    }))
    expect(capHost.textContent).not.toContain('beyond cap')

    const { host: overCapHost } = await mount(createElement(WindowedProfileView, {
      connectionId: undefined,
      resultId: 1, generation: 1, columns: Array.from({ length: 34 }, (_, i) => i), prices: false, onPickColumn: vi.fn(),
      initialResult: { dryRun: false, bytesProcessed: 2048, totalRows: 100, profiledColumns: 32, skippedColumns: 2, skippedStatsColumns: [], columns: [] }
    }))
    expect(overCapHost.textContent).toContain('(2 omitted past cap)')
    expect(overCapHost.textContent).toContain('Reconnect this tab to BigQuery')
    const rerunBtn = [...overCapHost.querySelectorAll('button')].find(b => b.textContent === 'Re-run') as HTMLButtonElement
    expect(rerunBtn.disabled).toBe(true)
  })
})
