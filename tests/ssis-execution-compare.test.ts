// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  compareExecutionDataFlows,
  compareExecutionParameters,
  compareExecutionTasks,
  compareSsisExecutions,
  findPreviousSucceededRun,
  formatComparisonSummaryMarkdown,
  SENSITIVE_SOURCE_CHANGED_LABEL,
  SENSITIVE_SOURCE_UNCHANGED_LABEL,
  sortTaskCompareRows,
  type SsisExecutionTaskWithId
} from '../src/shared/ssis/execution-compare'
import type { SsisExecutionModel } from '../src/shared/ssis/schema'
import SsisExecutionCompare from '../src/renderer/src/ssis/SsisExecutionCompare'
import { SsisPlacesService } from '../src/renderer/src/ssis/SsisPlacesService'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeExecution(overrides: Partial<SsisExecutionModel> & {
  readonly id: number
  readonly status?: number
  readonly started?: string
  readonly ended?: string
  readonly environment?: string
  readonly environmentFolder?: string
}): SsisExecutionModel {
  return {
    overview: {
      id: overrides.id,
      folder: 'Finance',
      project: 'DailyETL',
      package: 'LoadFacts.dtsx',
      ...(overrides.environment ? { environment: overrides.environment } : {}),
      ...(overrides.environmentFolder ? { environmentFolder: overrides.environmentFolder } : {}),
      executedAs: 'CORP\\svc_ssis',
      caller: 'CORP\\sql_agent',
      use32bit: false,
      status: overrides.status ?? 7,
      created: overrides.started ?? '2026-12-10T02:00:00.000+00:00',
      started: overrides.started ?? '2026-12-10T02:00:00.000+00:00',
      ended: overrides.ended ?? '2026-12-10T02:00:37.500+00:00',
      server: 'SQLPROD01',
      machine: 'SQLPROD01',
      now: '2026-12-10T02:05:00.000+00:00',
      ...overrides.overview
    },
    counts: overrides.counts ?? [
      { type: 70, count: 18 },
      { type: 110, count: 1 }
    ],
    messages: overrides.messages ?? [],
    truncated: overrides.truncated ?? false,
    tasks: overrides.tasks ?? [],
    tasksTruncated: overrides.tasksTruncated ?? false,
    parameters: overrides.parameters ?? [],
    runs: overrides.runs ?? [],
    ...(overrides.dataFlows ? { dataFlows: overrides.dataFlows } : {})
  }
}

describe('SSISDB execution compare engine', () => {
  it('computes header duration deltas, percentages, environment and row deltas', () => {
    const left = makeExecution({
      id: 48210,
      status: 7,
      started: '2026-12-10T02:00:00.000+00:00',
      ended: '2026-12-10T02:00:37.400+00:00',
      environment: 'Staging',
      environmentFolder: 'Finance',
      counts: [{ type: 70, count: 12 }, { type: 110, count: 1 }],
      dataFlows: [
        { task: 'DFT Load Sales', path: 'OLE DB Source -> FactSales', sourceComponent: 'OLE DB Source', destinationComponent: 'FactSales', rowsSent: 100_000, buffers: 10 }
      ]
    })
    const right = makeExecution({
      id: 48213,
      status: 4,
      started: '2026-12-11T02:00:00.000+00:00',
      ended: '2026-12-11T02:00:51.600+00:00',
      environment: 'Production',
      environmentFolder: 'Finance',
      counts: [{ type: 120, count: 2 }, { type: 110, count: 3 }],
      dataFlows: [
        { task: 'DFT Load Sales', path: 'OLE DB Source -> FactSales', sourceComponent: 'OLE DB Source', destinationComponent: 'FactSales', rowsSent: 142_000, buffers: 14 }
      ]
    })

    const result = compareSsisExecutions(left, right)
    expect(result.header.left.id).toBe(48210)
    expect(result.header.right.id).toBe(48213)
    expect(result.header.samePackage).toBe(true)
    expect(result.header.statusChanged).toBe(true)
    expect(result.header.environmentChanged).toBe(true)
    expect(result.header.durationDeltaMs).toBe(14_200)
    expect(result.header.durationDeltaPercent).toBeCloseTo(38.0, 1)
    expect(result.header.durationDeltaText).toBe('+14.2s / +38%')
    expect(result.header.durationDirection).toBe('regression')
    expect(result.header.errorDelta).toBe(2)
    expect(result.header.warningDelta).toBe(2)
    expect(result.header.rowDelta).toBe(42_000)
    expect(result.header.rowDeltaPercent).toBeCloseTo(42.0, 1)
  })

  it('STRICT SECURITY INVARIANT: never reads, exposes, or leaks sensitive = 1 parameter values anywhere', () => {
    const secretA = 'SUPER_SECRET_PASSWORD_LEFT_9911!'
    const secretB = 'ULTRA_SECRET_API_KEY_RIGHT_8822!'
    const left = makeExecution({
      id: 101,
      environment: 'Prod',
      parameters: [
        // Deliberately inject plaintext values onto sensitive = true records to prove our code NEVER touches them.
        { objectType: 20, name: 'WarehousePassword', dataType: 'String', value: secretA, sensitive: true, required: true, valueSet: true, runtimeOverride: false },
        { objectType: 30, name: 'ApiToken', dataType: 'String', value: secretA, sensitive: true, required: true, valueSet: true, runtimeOverride: false },
        { objectType: 30, name: 'BatchSize', dataType: 'Int32', value: '10000', sensitive: false, required: false, valueSet: true, runtimeOverride: false }
      ]
    })
    const right = makeExecution({
      id: 102,
      environment: 'Prod',
      parameters: [
        { objectType: 20, name: 'WarehousePassword', dataType: 'String', value: secretB, sensitive: true, required: true, valueSet: true, runtimeOverride: false },
        { objectType: 30, name: 'ApiToken', dataType: 'String', value: secretB, sensitive: true, required: true, valueSet: true, runtimeOverride: true },
        { objectType: 30, name: 'BatchSize', dataType: 'Int32', value: '50000', sensitive: false, required: false, valueSet: true, runtimeOverride: true }
      ]
    })

    const rows = compareExecutionParameters(left, right)
    const passwordRow = rows.find(r => r.name === 'WarehousePassword')!
    const tokenRow = rows.find(r => r.name === 'ApiToken')!
    const batchRow = rows.find(r => r.name === 'BatchSize')!

    expect(passwordRow.sensitive).toBe(true)
    expect(passwordRow.leftValue).toBeUndefined()
    expect(passwordRow.rightValue).toBeUndefined()
    expect(passwordRow.sourceChanged).toBe(false)
    expect(passwordRow.sensitiveStatusLabel).toBe(SENSITIVE_SOURCE_UNCHANGED_LABEL)
    expect(passwordRow.status).toBe('unchanged')

    expect(tokenRow.sensitive).toBe(true)
    expect(tokenRow.leftValue).toBeUndefined()
    expect(tokenRow.rightValue).toBeUndefined()
    expect(tokenRow.sourceChanged).toBe(true)
    expect(tokenRow.leftSource).toBe('Environment')
    expect(tokenRow.rightSource).toBe('Runtime Override')
    expect(tokenRow.sensitiveStatusLabel).toBe(SENSITIVE_SOURCE_CHANGED_LABEL)
    expect(tokenRow.status).toBe('changed')

    expect(batchRow.sensitive).toBe(false)
    expect(batchRow.leftValue).toBe('10000')
    expect(batchRow.rightValue).toBe('50000')
    expect(batchRow.status).toBe('changed')

    // Verify full comparison object AND Markdown summary contain ZERO secret bytes.
    const comparison = compareSsisExecutions(left, right)
    const serialized = JSON.stringify(comparison)
    const markdown = formatComparisonSummaryMarkdown(comparison)
    expect(serialized).not.toContain(secretA)
    expect(serialized).not.toContain(secretB)
    expect(markdown).not.toContain(secretA)
    expect(markdown).not.toContain(secretB)
    expect(markdown).toContain(SENSITIVE_SOURCE_CHANGED_LABEL)
  })

  it('matches tasks by DTSID/executableId, normalized path, and name fallback, and classifies regressions vs improvements', () => {
    const leftTasks: readonly SsisExecutionTaskWithId[] = [
      { path: '\\Package', name: 'LoadFacts', durationMs: 30_000, runs: 1, failed: false, dtsId: '{11111111-1111-1111-1111-111111111111}' },
      { path: '\\Package\\SQL Stage', name: 'SQL Stage', durationMs: 10_000, runs: 1, failed: false, dtsId: '{22222222-2222-2222-2222-222222222222}' },
      { path: '\\Package\\DFT Load', name: 'DFT Load', durationMs: 18_000, runs: 1, failed: false },
      { path: '\\Package\\Legacy Step', name: 'Legacy Step', durationMs: 2_000, runs: 1, failed: false }
    ]
    const rightTasks: readonly SsisExecutionTaskWithId[] = [
      { path: '\\Package', name: 'LoadFacts', durationMs: 42_000, runs: 1, failed: true, dtsId: '11111111-1111-1111-1111-111111111111' },
      // Renamed in target, still matches by DTSID!
      { path: '\\Package\\SQL Stage v2', name: 'SQL Stage v2', durationMs: 6_000, runs: 1, failed: false, dtsId: '{22222222-2222-2222-2222-222222222222}' },
      { path: 'Package\\DFT Load', name: 'DFT Load', durationMs: 34_000, runs: 1, failed: true },
      { path: '\\Package\\Notify Ops', name: 'Notify Ops', durationMs: 400, runs: 1, failed: false }
    ]

    const { rows, regressionCount, improvementCount, maxDurationMs } = compareExecutionTasks(
      makeExecution({ id: 1, tasks: leftTasks }),
      makeExecution({ id: 2, tasks: rightTasks })
    )

    expect(maxDurationMs).toBe(42_000)
    expect(regressionCount).toBe(2) // Package + DFT Load
    expect(improvementCount).toBe(1) // SQL Stage v2 (-4s)

    const dft = rows.find(r => r.name === 'DFT Load')!
    expect(dft.deltaMs).toBe(16_000)
    expect(dft.classification).toBe('regression')
    expect(dft.statusChanged).toBe(true)
    expect(dft.leftStatus).toBe('succeeded')
    expect(dft.rightStatus).toBe('failed')

    const stage = rows.find(r => r.name === 'SQL Stage v2')!
    expect(stage.leftDurationMs).toBe(10_000)
    expect(stage.rightDurationMs).toBe(6_000)
    expect(stage.deltaMs).toBe(-4_000)
    expect(stage.classification).toBe('improvement')

    expect(rows.find(r => r.name === 'Legacy Step')?.classification).toBe('removed')
    expect(rows.find(r => r.name === 'Notify Ops')?.classification).toBe('added')

    const sortedByAbs = sortTaskCompareRows(rows, 'absDelta')
    expect(sortedByAbs[0]?.name).toBe('DFT Load')
    const sortedByOrder = sortTaskCompareRows(rows, 'executionOrder')
    expect(sortedByOrder[0]?.name).toBe('LoadFacts')
  })

  it('compares Data Flow row counts and computes signed deltas and percentages', () => {
    const rows = compareExecutionDataFlows(
      [
        { task: 'DFT Load', path: 'Src -> Dest', sourceComponent: 'OLE DB Source', destinationComponent: 'FactSales', rowsSent: 100_000, buffers: 10 },
        { task: 'DFT Load', path: 'Lookup -> ErrorLog', sourceComponent: 'Lookup', destinationComponent: 'ErrorLog', rowsSent: 200, buffers: 1 }
      ],
      [
        { task: 'DFT Load', path: 'Src -> Dest', sourceComponent: 'OLE DB Source', destinationComponent: 'FactSales', rowsSent: 125_000, buffers: 13 },
        { task: 'DFT Load', path: 'Lookup -> ErrorLog', sourceComponent: 'Lookup', destinationComponent: 'ErrorLog', rowsSent: 50, buffers: 1 }
      ]
    )

    expect(rows).toHaveLength(2)
    expect(rows[0]!.destinationComponent).toBe('FactSales')
    expect(rows[0]!.deltaRows).toBe(25_000)
    expect(rows[0]!.deltaPercent).toBeCloseTo(25.0, 1)
    expect(rows[0]!.status).toBe('increased')

    expect(rows[1]!.destinationComponent).toBe('ErrorLog')
    expect(rows[1]!.deltaRows).toBe(-150)
    expect(rows[1]!.deltaPercent).toBeCloseTo(-75.0, 1)
    expect(rows[1]!.status).toBe('decreased')
  })

  it('finds the nearest previous succeeded run in newest-first run history', () => {
    const runs = [
      { id: 505, status: 4 },
      { id: 504, status: 4 },
      { id: 503, status: 7 },
      { id: 502, status: 9 }
    ]
    expect(findPreviousSucceededRun(runs, 505)?.id).toBe(503)
    expect(findPreviousSucceededRun(runs, 503)?.id).toBe(502)
    expect(findPreviousSucceededRun([{ id: 505, status: 4 }], 505)).toBeUndefined()
  })
})

describe('SsisExecutionCompare component & SsisPlacesService compare reads', () => {
  const roots: ReturnType<typeof createRoot>[] = []
  afterEach(() => {
    while (roots.length > 0) {
      const r = roots.pop()!
      act(() => r.unmount())
    }
    document.body.innerHTML = ''
  })

  it('renders Header Delta Strip, sensitive-safe params, task delta bars, Data Flow deltas, and Open in SSIS Studio', async () => {
    const secretValue = 'NEVER_DISPLAY_THIS_SECRET_42'
    const left = makeExecution({
      id: 48210,
      status: 7,
      started: '2026-12-10T02:00:00.000+00:00',
      ended: '2026-12-10T02:00:30.000+00:00',
      environment: 'Staging',
      parameters: [
        { objectType: 20, name: 'DbPassword', dataType: 'String', value: secretValue, sensitive: true, required: true, valueSet: true, runtimeOverride: false },
        { objectType: 30, name: 'BatchSize', dataType: 'Int32', value: '5000', sensitive: false, required: false, valueSet: true, runtimeOverride: false }
      ],
      tasks: [
        { path: '\\Package\\DFT Load', name: 'DFT Load', durationMs: 20_000, runs: 1, failed: false }
      ],
      dataFlows: [
        { task: 'DFT Load', path: 'Src -> Dest', sourceComponent: 'OLE DB Source', destinationComponent: 'FactSales', rowsSent: 50_000, buffers: 5 }
      ]
    })
    const right = makeExecution({
      id: 48213,
      status: 4,
      started: '2026-12-11T02:00:00.000+00:00',
      ended: '2026-12-11T02:00:45.000+00:00',
      environment: 'Production',
      parameters: [
        { objectType: 20, name: 'DbPassword', dataType: 'String', value: secretValue, sensitive: true, required: true, valueSet: true, runtimeOverride: true },
        { objectType: 30, name: 'BatchSize', dataType: 'Int32', value: '25000', sensitive: false, required: false, valueSet: true, runtimeOverride: true }
      ],
      tasks: [
        { path: '\\Package\\DFT Load', name: 'DFT Load', durationMs: 36_000, runs: 1, failed: true }
      ],
      dataFlows: [
        { task: 'DFT Load', path: 'Src -> Dest', sourceComponent: 'OLE DB Source', destinationComponent: 'FactSales', rowsSent: 82_000, buffers: 9 }
      ]
    })

    const onSwap = vi.fn()
    const onOpenInStudio = vi.fn()
    const onCopySummary = vi.fn((_markdown: string) => true)

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push(root)

    act(() => {
      root.render(createElement(SsisExecutionCompare, {
        leftModel: left,
        rightModel: right,
        connectionId: '11111111-1111-1111-1111-111111111111',
        serverLabel: 'SQLPROD01',
        onSwap,
        onOpenInStudio,
        onCopySummary
      }))
    })

    const text = container.textContent ?? ''
    expect(text).toContain('Execution #48210 vs #48213')
    expect(text).toContain('+15.0s / +50%')
    expect(text).toContain(SENSITIVE_SOURCE_CHANGED_LABEL)
    expect(text).not.toContain(secretValue)
    expect(text).toContain('25000')
    expect(text).toContain('DFT Load')
    expect(text).toContain('+32,000 (+64%)')

    const buttons = [...container.querySelectorAll('button')]
    const swapBtn = buttons.find(b => b.textContent?.includes('Swap Sides'))!
    act(() => swapBtn.click())
    expect(onSwap).toHaveBeenCalledTimes(1)

    const studioBtn = buttons.find(b => b.textContent?.includes('Open in SSIS Studio'))!
    act(() => studioBtn.click())
    expect(onOpenInStudio).toHaveBeenCalledWith(expect.objectContaining({
      folder: 'Finance',
      project: 'DailyETL',
      package: 'LoadFacts.dtsx',
      executionId: 48213
    }))

    const copyBtn = buttons.find(b => b.textContent?.includes('Copy Comparison Summary'))!
    await act(async () => { copyBtn.click() })
    expect(onCopySummary).toHaveBeenCalledTimes(1)
    const copiedMd = onCopySummary.mock.calls[0]?.[0] as string
    expect(copiedMd).not.toContain(secretValue)
    expect(copiedMd).toContain(SENSITIVE_SOURCE_CHANGED_LABEL)
  })

  it('loads both executions in parallel through SsisPlacesService.showCompare', async () => {
    const left = makeExecution({ id: 48210 })
    const right = makeExecution({ id: 48213 })
    const executionSsis = vi.fn(async (req: { readonly executionId: number }) => ({
      ok: true as const,
      value: { model: req.executionId === 48210 ? left : right, elapsedMs: 12 }
    }))
    const places = new SsisPlacesService({
      api: {
        executionSsis,
        packageRunsSsis: vi.fn(),
        cancelSsis: vi.fn(async () => ({ ok: true as const, value: { cancelled: 0 } }))
      }
    })

    places.showCompare('cmp-1', '11111111-1111-1111-1111-111111111111', 48210, 48213)
    await vi.waitFor(() => {
      expect(places.compare('cmp-1')?.model?.left.overview.id).toBe(48210)
      expect(places.compare('cmp-1')?.model?.right.overview.id).toBe(48213)
    })
    expect(executionSsis).toHaveBeenCalledTimes(2)
    places.dispose()
  })
})
