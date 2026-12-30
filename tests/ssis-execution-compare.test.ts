// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  classifyDurationDelta,
  classifyParameterSource,
  compareExecutionDataFlows,
  compareExecutionParameters,
  compareExecutionTasks,
  compareSsisExecutions,
  findPreviousSucceededRun,
  formatCompareDuration,
  formatComparisonSummaryMarkdown,
  formatSignedDurationDelta,
  SENSITIVE_SOURCE_CHANGED_LABEL,
  SENSITIVE_SOURCE_UNCHANGED_LABEL,
  sortTaskCompareRows
} from '../src/shared/ssis/execution-compare'
import { durationText, executionSeconds } from '../src/shared/ssis/execution'
import type { SsisExecutionModel, SsisExecutionTask } from '../src/shared/ssis/schema'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import SsisExecutionCompare, {
  compareDataFlowsTable,
  compareParametersTable,
  compareTaskRows,
  COPY_SUMMARY_RESET_MS
} from '../src/renderer/src/ssis/SsisExecutionCompare'
import SsisOperations from '../src/renderer/src/ssis/SsisOperations'
import { PackageRunHistory, RunHistoryChart } from '../src/renderer/src/ssis/RunHistory'
import { runHistory } from '../src/renderer/src/ssis/run-page'
import { SsisPlacesService } from '../src/renderer/src/ssis/SsisPlacesService'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'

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
    expect(result.header.durationDeltaText).toBe('+00:00:14 / +38%')
    expect(result.header.durationDirection).toBe('unknown')
    expect(result.header.errorDelta).toBe(2)
    expect(result.header.warningDelta).toBe(2)
    expect(result.header.rowDelta).toBe(42_000)
    expect(result.header.rowDeltaPercent).toBeCloseTo(42.0, 1)
  })

  it('calls a run faster or slower only against another that finished, and a task only where both did its work', () => {
    const task = (name: string, seconds: number, failed = false, runs = 1): SsisExecutionTask => ({ path: `\\Package\\${name}`, name, durationMs: seconds * 1000, runs, failed })
    const run = (id: number, status: number, seconds: number, tasks: readonly SsisExecutionTask[]) => makeExecution({
      id, status, started: '2026-12-10T02:00:00.000+00:00', ended: `2026-12-10T02:0${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}.000+00:00`, tasks
    })
    const whole = run(1, 7, 188, [task('Stage', 60), task('Loop', 60, false, 6), task('Load', 68)])
    const directions = (right: SsisExecutionModel, left = whole) => {
      const result = compareSsisExecutions(left, right)
      return [result.header.durationDirection, ...['Stage', 'Loop', 'Load'].map(name => result.tasks.find(row => row.name === name)?.durationDirection ?? 'unknown')]
    }
    // A run that failed early is no improvement, and neither is the task that failed or a loop it cut short.
    const failed = run(2, 4, 35, [task('Stage', 20), task('Loop', 10, false, 1), task('Load', 5, true)])
    expect(directions(failed)).toEqual(['unknown', 'improvement', 'unknown', 'unknown'])
    expect(directions(whole, failed)).toEqual(['unknown', 'regression', 'unknown', 'unknown'])
    const { header, fasterTaskCount, slowerTaskCount, tasks } = compareSsisExecutions(whole, failed)
    expect(header).toMatchObject({ statusChanged: true, durationDeltaText: '−00:02:33 / −81%' })
    expect(tasks.find(row => row.name === 'Load')).toMatchObject({ classification: 'regression', durationDirection: 'unknown' })
    expect([fasterTaskCount, slowerTaskCount]).toEqual([1, 0])
    // A canceled run may have cut any of its tasks short; two that finished are judged, as before.
    expect(directions(run(3, 3, 35, [task('Stage', 20), task('Loop', 10, false, 6)]))).toEqual(['unknown', 'unknown', 'unknown', 'unknown'])
    expect(directions(run(4, 9, 35, [task('Stage', 20), task('Loop', 10, false, 1), task('Load', 68)]))).toEqual(['improvement', 'improvement', 'improvement', 'same'])
  })

  it('writes durations as the other execution pages do, with tenths only under ten seconds', () => {
    expect([undefined, 0, 40, 420, 3000, 3300, 9960, 14_200, 188_000, 3_840_000].map(formatCompareDuration))
      .toEqual(['—', '00:00:00', '00:00:00', '00:00:00.4', '00:00:03', '00:00:03.3', '00:00:09.9', '00:00:14', '00:03:08', '01:04:00'])
    expect([[-153_000, -81.4], [1300, 65], [40, 0.1]].map(([ms, percent]) => formatSignedDurationDelta(ms, percent))).toEqual(['−00:02:33 / −81%', '+00:00:01.3 / +65%', '00:00:00'])
    // The whole seconds that passed, as a run's page and a package's list count them, never the nearest one.
    const started = '2026-12-10T02:00:00.000Z', start = Date.parse(started)
    for (const ms of [10_460, 14_900, 59_960, 188_700, 3_599_999]) {
      const ended = new Date(start + ms).toISOString()
      expect(formatCompareDuration(ms)).toBe(durationText(executionSeconds({ ...makeExecution({ id: 1 }).overview, started, ended })))
    }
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
    expect(tokenRow.leftSource).toBe('Configured')
    expect(tokenRow.rightSource).toBe('Set for this run')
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

  it('classifies parameter sources honestly without fabricating Environment changes across identical literals and sensitive params', () => {
    // Repro 1: no-env run vs Prod run, both with BatchSize=500 and sensitive literal ApiKey.
    const noEnv = makeExecution({
      id: 701,
      parameters: [
        { objectType: 30, name: 'BatchSize', dataType: 'Int32', value: '500', sensitive: false, required: false, valueSet: true, runtimeOverride: false },
        { objectType: 20, name: 'ApiKey', dataType: 'String', sensitive: true, required: true, valueSet: true, runtimeOverride: false },
        { objectType: 30, name: 'TimeoutSec', dataType: 'Int32', value: '30', sensitive: false, required: false, valueSet: false, runtimeOverride: false }
      ]
    })
    const prodEnv = makeExecution({
      id: 702,
      environmentFolder: 'F',
      environment: 'Prod',
      parameters: [
        { objectType: 30, name: 'BatchSize', dataType: 'Int32', value: '500', sensitive: false, required: false, valueSet: true, runtimeOverride: false },
        { objectType: 20, name: 'ApiKey', dataType: 'String', sensitive: true, required: true, valueSet: true, runtimeOverride: false },
        { objectType: 30, name: 'TimeoutSec', dataType: 'Int32', value: '30', sensitive: false, required: false, valueSet: false, runtimeOverride: false }
      ]
    })
    const devEnv = makeExecution({
      id: 703,
      environmentFolder: 'F',
      environment: 'Dev',
      parameters: [
        { objectType: 30, name: 'BatchSize', dataType: 'Int32', value: '500', sensitive: false, required: false, valueSet: true, runtimeOverride: false },
        { objectType: 20, name: 'ApiKey', dataType: 'String', sensitive: true, required: true, valueSet: true, runtimeOverride: false }
      ]
    })

    const noEnvVsProd = compareSsisExecutions(noEnv, prodEnv)
    expect(noEnvVsProd.header.environmentChanged).toBe(true)
    expect(noEnvVsProd.changedParameterCount).toBe(0)
    const batchRow = noEnvVsProd.parameters.find(p => p.name === 'BatchSize')!
    expect(batchRow.status).toBe('unchanged')
    expect(batchRow.leftSource).toBe('Configured')
    expect(batchRow.rightSource).toBe('Configured')
    const apiRow = noEnvVsProd.parameters.find(p => p.name === 'ApiKey')!
    expect(apiRow.status).toBe('unchanged')
    expect(apiRow.sourceChanged).toBe(false)
    expect(apiRow.sensitiveStatusLabel).toBe(SENSITIVE_SOURCE_UNCHANGED_LABEL)
    const defaultRow = noEnvVsProd.parameters.find(p => p.name === 'TimeoutSec')!
    expect(defaultRow.leftSource).toBe('Default')
    expect(defaultRow.status).toBe('unchanged')

    // Repro 2: Dev vs Prod with identical sensitive literal ApiKey stays unchanged.
    const devVsProd = compareSsisExecutions(devEnv, prodEnv)
    const devProdApi = devVsProd.parameters.find(p => p.name === 'ApiKey')!
    expect(devProdApi.status).toBe('unchanged')
    expect(devProdApi.sensitiveStatusLabel).toBe(SENSITIVE_SOURCE_UNCHANGED_LABEL)
    expect(classifyParameterSource({ objectType: 30, name: 'X', dataType: 'Int32', sensitive: false, required: false, valueSet: true, runtimeOverride: true }).kind).toBe('Set for this run')
  })

  it('matches tasks by real executableGuid (DTSID), normalized path, and name fallback, and classifies regressions vs improvements', () => {
    const leftTasks: readonly SsisExecutionTask[] = [
      { path: '\\Package', name: 'LoadFacts', durationMs: 30_000, runs: 1, failed: false, executableGuid: '{11111111-1111-1111-1111-111111111111}' },
      { path: '\\Package\\SQL Stage', name: 'SQL Stage', durationMs: 10_000, runs: 1, failed: false, executableGuid: '{22222222-2222-2222-2222-222222222222}' },
      { path: '\\Package\\DFT Load', name: 'DFT Load', durationMs: 18_000, runs: 1, failed: false },
      { path: '\\Package\\Legacy Step', name: 'Legacy Step', durationMs: 2_000, runs: 1, failed: false }
    ]
    const rightTasks: readonly SsisExecutionTask[] = [
      { path: '\\Package', name: 'LoadFacts', durationMs: 42_000, runs: 1, failed: true, executableGuid: '11111111-1111-1111-1111-111111111111' },
      // Renamed in target, still matches by real `catalog.executables.executable_guid`!
      { path: '\\Package\\SQL Stage v2', name: 'SQL Stage v2', durationMs: 6_000, runs: 1, failed: false, executableGuid: '{22222222-2222-2222-2222-222222222222}' },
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

  it('requires both relative (>=5%) and absolute (>=100ms) duration floors to suppress millisecond jitter on tasks and header', () => {
    // Sub-100ms jitter: 10->11ms (+10%), 1->2ms (+100%), 50->90ms (+80%), 1000->1040ms (+4%, 40ms) -> all unchanged/same.
    expect(classifyDurationDelta(1, 10)).toBe('same')
    expect(classifyDurationDelta(1, 100)).toBe('same')
    expect(classifyDurationDelta(40, 80)).toBe('same')
    expect(classifyDurationDelta(150, 3)).toBe('same')
    expect(classifyDurationDelta(150, 15)).toBe('regression')
    expect(classifyDurationDelta(-150, -15)).toBe('improvement')

    const left = makeExecution({
      id: 801,
      started: '2026-12-10T02:00:00.000Z',
      ended: '2026-12-10T02:00:00.010Z', // 10ms
      tasks: [
        { path: '\\Pkg\\TinyA', name: 'TinyA', durationMs: 10, runs: 1, failed: false },
        { path: '\\Pkg\\TinyB', name: 'TinyB', durationMs: 1, runs: 1, failed: false },
        { path: '\\Pkg\\TinyFast', name: 'TinyFast', durationMs: 20, runs: 1, failed: false },
        { path: '\\Pkg\\BigSteady', name: 'BigSteady', durationMs: 60_000, runs: 1, failed: false },
        { path: '\\Pkg\\RealSlow', name: 'RealSlow', durationMs: 1_000, runs: 1, failed: false },
        { path: '\\Pkg\\RealFast', name: 'RealFast', durationMs: 1_000, runs: 1, failed: false }
      ]
    })
    const right = makeExecution({
      id: 802,
      started: '2026-12-11T02:00:00.000Z',
      ended: '2026-12-11T02:00:00.011Z', // 11ms (+10%, +1ms -> jitter -> 'same')
      tasks: [
        { path: '\\Pkg\\TinyA', name: 'TinyA', durationMs: 11, runs: 1, failed: false },
        { path: '\\Pkg\\TinyB', name: 'TinyB', durationMs: 2, runs: 1, failed: false },
        { path: '\\Pkg\\TinyFast', name: 'TinyFast', durationMs: 10, runs: 1, failed: false },
        { path: '\\Pkg\\BigSteady', name: 'BigSteady', durationMs: 60_800, runs: 1, failed: false }, // +1.3% (<5%)
        { path: '\\Pkg\\RealSlow', name: 'RealSlow', durationMs: 1_150, runs: 1, failed: false }, // +15%, +150ms
        { path: '\\Pkg\\RealFast', name: 'RealFast', durationMs: 850, runs: 1, failed: false } // -15%, -150ms
      ]
    })

    const result = compareSsisExecutions(left, right)
    expect(result.header.durationDirection).toBe('same')
    expect(result.tasks.find(t => t.name === 'TinyA')?.classification).toBe('unchanged')
    expect(result.tasks.find(t => t.name === 'TinyB')?.classification).toBe('unchanged')
    expect(result.tasks.find(t => t.name === 'TinyFast')?.classification).toBe('unchanged')
    expect(result.tasks.find(t => t.name === 'BigSteady')?.classification).toBe('unchanged')
    expect(result.tasks.find(t => t.name === 'RealSlow')?.classification).toBe('regression')
    expect(result.tasks.find(t => t.name === 'RealFast')?.classification).toBe('improvement')
    expect(result.regressionTaskCount).toBe(1)
    expect(result.improvementTaskCount).toBe(1)
  })

  it('ranks failed-but-faster regressions first, counts failures separately from slower tasks, and keeps status changes in Markdown top list', () => {
    // Repro: Extract failed early (60s -> 2s, -58s); Stage (+90ms) and Notify (+60ms) stayed within jitter.
    const left = makeExecution({
      id: 601,
      status: 7,
      tasks: [
        { path: '\\Package\\Extract', name: 'Extract', durationMs: 60_000, runs: 1, failed: false },
        { path: '\\Package\\Stage', name: 'Stage', durationMs: 1_000, runs: 1, failed: false },
        { path: '\\Package\\Notify', name: 'Notify', durationMs: 200, runs: 1, failed: false }
      ]
    })
    const right = makeExecution({
      id: 602,
      status: 4,
      tasks: [
        { path: '\\Package\\Extract', name: 'Extract', durationMs: 2_000, runs: 1, failed: true },
        { path: '\\Package\\Stage', name: 'Stage', durationMs: 1_090, runs: 1, failed: false },
        { path: '\\Package\\Notify', name: 'Notify', durationMs: 260, runs: 1, failed: false }
      ]
    })

    const comparison = compareSsisExecutions(left, right)
    expect(comparison.regressionTaskCount).toBe(1)
    expect(comparison.failedTaskCount).toBe(1)
    expect(comparison.slowerTaskCount).toBe(0)
    expect(comparison.fasterTaskCount).toBe(0)

    const sorted = sortTaskCompareRows(comparison.tasks, 'regressionFirst')
    expect(sorted.map(row => row.name)).toEqual(['Extract', 'Stage', 'Notify'])

    // Rendered header counts the failure separately and never labels a 58 s faster failed task as "1 slower".
    const fixture = workbenchFixture()
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(SsisExecutionCompare, { leftModel: left, rightModel: right })
      }))
    })
    const taskCountText = host.querySelector('section[aria-label="Task duration deltas"] .ssis-cmp-section-count')?.textContent ?? ''
    expect(taskCountText).toContain('1 failed')
    expect(taskCountText).toContain('0 slower')
    expect(taskCountText).toContain('0 faster')
    expect(taskCountText).not.toContain('1 slower')
    act(() => { root.unmount() })
    host.remove()
    fixture.dispose()

    // With 30 slower tasks (+5 s each) and 1 failed-but-faster task (-200 ms), Extract MUST sort #1 in regressionFirst
    // and MUST remain in the Markdown summary top list instead of being dropped past slot 15.
    const manyLeft = makeExecution({
      id: 603,
      status: 7,
      tasks: [
        { path: '\\Package\\Extract', name: 'Extract', durationMs: 1_000, runs: 1, failed: false },
        ...Array.from({ length: 30 }, (_, i) => ({
          path: `\\Package\\Slow_${i}`,
          name: `Slow_${i}`,
          durationMs: 10_000,
          runs: 1,
          failed: false
        }))
      ]
    })
    const manyRight = makeExecution({
      id: 604,
      status: 4,
      tasks: [
        { path: '\\Package\\Extract', name: 'Extract', durationMs: 800, runs: 1, failed: true },
        ...Array.from({ length: 30 }, (_, i) => ({
          path: `\\Package\\Slow_${i}`,
          name: `Slow_${i}`,
          durationMs: 15_000 + i * 100,
          runs: 1,
          failed: false
        }))
      ]
    })
    const manyComparison = compareSsisExecutions(manyLeft, manyRight)
    expect(manyComparison.failedTaskCount).toBe(1)
    expect(manyComparison.slowerTaskCount).toBe(30)
    expect(sortTaskCompareRows(manyComparison.tasks, 'regressionFirst')[0]?.name).toBe('Extract')

    const md = formatComparisonSummaryMarkdown(manyComparison)
    expect(md).toContain('| Extract |')
    expect(md).toContain('succeeded -> failed')

    // Paired status changes (tier 2) rank ahead of added/removed (tier 3), which rank ahead of unchanged (4) and improvements (5).
    const tierLeft = makeExecution({
      id: 605,
      status: 7,
      tasks: [
        { path: '\\Package\\FailedTask', name: 'FailedTask', durationMs: 2_000, runs: 1, failed: false },
        { path: '\\Package\\SlowerTask', name: 'SlowerTask', durationMs: 1_000, runs: 1, failed: false },
        { path: '\\Package\\SkippedTask', name: 'SkippedTask', durationMs: 500, runs: 1, failed: false },
        { path: '\\Package\\RemovedTask', name: 'RemovedTask', durationMs: 500, runs: 1, failed: false },
        { path: '\\Package\\SteadyTask', name: 'SteadyTask', durationMs: 1_000, runs: 1, failed: false },
        { path: '\\Package\\FasterTask', name: 'FasterTask', durationMs: 5_000, runs: 1, failed: false }
      ]
    })
    const tierRight = makeExecution({
      id: 606,
      status: 4,
      tasks: [
        { path: '\\Package\\FailedTask', name: 'FailedTask', durationMs: 400, runs: 1, failed: true },
        { path: '\\Package\\SlowerTask', name: 'SlowerTask', durationMs: 3_000, runs: 1, failed: false },
        { path: '\\Package\\SkippedTask', name: 'SkippedTask', runs: 0, failed: false },
        { path: '\\Package\\AddedTask', name: 'AddedTask', durationMs: 200, runs: 1, failed: false },
        { path: '\\Package\\SteadyTask', name: 'SteadyTask', durationMs: 1_020, runs: 1, failed: false },
        { path: '\\Package\\FasterTask', name: 'FasterTask', durationMs: 1_000, runs: 1, failed: false }
      ]
    })
    const tierSorted = sortTaskCompareRows(compareSsisExecutions(tierLeft, tierRight).tasks, 'regressionFirst')
    expect(tierSorted.map(r => r.name)).toEqual([
      'FailedTask',
      'SlowerTask',
      'SkippedTask',
      'AddedTask',
      'RemovedTask',
      'SteadyTask',
      'FasterTask'
    ])

    // 1,000-task early failure: Markdown task table stays bounded at 15 rows (failed tasks first) with an overflow note.
    const bulkLeft = makeExecution({
      id: 607,
      status: 7,
      tasks: Array.from({ length: 1000 }, (_, i) => ({
        path: `\\Package\\Step_${i}`,
        name: `Step_${i}`,
        durationMs: 1_000,
        runs: 1,
        failed: false
      }))
    })
    const bulkRight = makeExecution({
      id: 608,
      status: 4,
      tasks: Array.from({ length: 1000 }, (_, i) => (
        i < 2
          ? { path: `\\Package\\Step_${i}`, name: `Step_${i}`, durationMs: 300, runs: 1, failed: true }
          : { path: `\\Package\\Step_${i}`, name: `Step_${i}`, runs: 0, failed: false }
      ))
    })
    const bulkMd = formatComparisonSummaryMarkdown(compareSsisExecutions(bulkLeft, bulkRight))
    const taskSection = bulkMd.slice(bulkMd.indexOf('## Top Task Duration Deltas'))
    const tableDataRows = taskSection.split('\n').filter(line => line.startsWith('| Step_'))
    expect(tableDataRows).toHaveLength(15)
    expect(tableDataRows[0]).toContain('| Step_0 |')
    expect(tableDataRows[1]).toContain('| Step_1 |')
    expect(taskSection).toContain('_… and 985 more status-changed tasks._')
  })

  it('propagates tasksTruncated and avoids phantom added/removed classifications when capped 1,000-task lists are offset', () => {
    const makeTask = (i: number): SsisExecutionTask => ({
      path: `\\Package\\Task_${i}`,
      name: `Task_${i}`,
      durationMs: 1000,
      runs: 1,
      failed: false
    })
    const left = makeExecution({
      id: 901,
      tasks: Array.from({ length: 1000 }, (_, i) => makeTask(i)),
      tasksTruncated: true
    })
    const right = makeExecution({
      id: 902,
      tasks: Array.from({ length: 1000 }, (_, i) => makeTask(i + 5)),
      tasksTruncated: true
    })

    const result = compareSsisExecutions(left, right)
    expect(result.leftTasksTruncated).toBe(true)
    expect(result.rightTasksTruncated).toBe(true)
    expect(result.tasksTruncated).toBe(true)
    expect(result.tasks).toHaveLength(1005)
    expect(result.tasks.filter(t => t.classification === 'added')).toHaveLength(0)
    expect(result.tasks.filter(t => t.classification === 'removed')).toHaveLength(0)
    expect(result.tasks.filter(t => t.statusChanged)).toHaveLength(0)
    expect(result.tasks.find(t => t.name === 'Task_0')?.deltaText).toBe('Unmatched (target truncated)')
    expect(result.tasks.find(t => t.name === 'Task_1004')?.deltaText).toBe('Unmatched (baseline truncated)')
    const md = formatComparisonSummaryMarkdown(result)
    expect(md).toContain('truncated at the catalog cap')
  })

  it('names the side a task was found on alone as the page does: baseline or target', () => {
    const task = (name: string): SsisExecutionTask => ({ path: `\\Package\\${name}`, name, durationMs: 1000, runs: 1, failed: false })
    const { tasks } = compareSsisExecutions(makeExecution({ id: 1, tasks: [task('Both'), task('Before')] }), makeExecution({ id: 2, tasks: [task('Both'), task('After')] }))
    expect(tasks.filter(({ name }) => name !== 'Both').map(({ name, deltaText }) => [name, deltaText]).sort()).toEqual([['After', 'Only in target'], ['Before', 'Only in baseline']])
  })

  it('H1: redacts plaintext secrets in sensitive=0 connection strings and secret-named parameters across diff, LocalGrid DOM, and Markdown', () => {
    const connSecret = 'SuperSecretSqlPwd!99'
    const keySecret = 'az-storage-acct-key-xyz789'
    const apiSecret = 'sk_live_never_leak_token_555'
    const left = makeExecution({
      id: 201,
      environment: 'Staging',
      parameters: [
        { objectType: 20, name: 'CM.Warehouse.ConnectionString', dataType: 'String', value: `Server=sql1;User Id=etl;Password=${connSecret};`, sensitive: false, required: true, valueSet: true, runtimeOverride: false },
        { objectType: 30, name: 'BlobStorage', dataType: 'String', value: `DefaultEndpointsProtocol=https;AccountKey=${keySecret}`, sensitive: false, required: false, valueSet: true, runtimeOverride: false },
        { objectType: 30, name: 'ExternalApiKey', dataType: 'String', value: apiSecret, sensitive: false, required: false, valueSet: true, runtimeOverride: false }
      ]
    })
    const right = makeExecution({
      id: 202,
      environment: 'Production',
      parameters: [
        { objectType: 20, name: 'CM.Warehouse.ConnectionString', dataType: 'String', value: `Server=sql2;User Id=etl;Password=${connSecret}2;`, sensitive: false, required: true, valueSet: true, runtimeOverride: true },
        { objectType: 30, name: 'BlobStorage', dataType: 'String', value: `DefaultEndpointsProtocol=https;AccountKey=${keySecret}`, sensitive: false, required: false, valueSet: true, runtimeOverride: false },
        { objectType: 30, name: 'ExternalApiKey', dataType: 'String', value: `${apiSecret}_v2`, sensitive: false, required: false, valueSet: true, runtimeOverride: true }
      ]
    })

    const comparison = compareSsisExecutions(left, right)
    for (const row of comparison.parameters) {
      expect(row.sensitive).toBe(true)
      expect(row.leftValue).toBeUndefined()
      expect(row.rightValue).toBeUndefined()
    }
    const serialized = JSON.stringify(comparison)
    const markdown = formatComparisonSummaryMarkdown(comparison)
    for (const secret of [connSecret, keySecret, apiSecret]) {
      expect(serialized).not.toContain(secret)
      expect(markdown).not.toContain(secret)
    }

    const fixture = workbenchFixture()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(SsisExecutionCompare, { leftModel: left, rightModel: right })
      }))
    })
    const html = container.innerHTML
    for (const secret of [connSecret, keySecret, apiSecret]) {
      expect(html).not.toContain(secret)
    }
    const paramTable = compareParametersTable(comparison.parameters, left.overview.id, right.overview.id)
    for (const secret of [connSecret, keySecret, apiSecret]) {
      expect(JSON.stringify(paramTable)).not.toContain(secret)
    }
    act(() => root.unmount())
    container.remove()
    fixture.dispose()
  })

  it('H4: matches tasks in 3 strict passes (executableGuid -> path -> unambiguous name) without greedy cross-matching', () => {
    const leftTasks: readonly SsisExecutionTask[] = [
      // Shares name with rightTasks[0], but rightTasks[0] has a different GUID and rightTasks[1] has matching GUID.
      { path: '\\Package\\A', name: 'Execute SQL Task', durationMs: 1_000, runs: 1, failed: false, executableGuid: '{AAAA}' },
      // Two remaining ambiguous tasks sharing the exact same name on different paths.
      { path: '\\Package\\Seq1\\Work', name: 'Work', durationMs: 2_000, runs: 1, failed: false },
      { path: '\\Package\\Seq2\\Work', name: 'Work', durationMs: 3_000, runs: 1, failed: false },
      // Unique remaining task matched by unambiguous name after path rename.
      { path: '\\Package\\OldContainer\\UniqueStep', name: 'UniqueStep', durationMs: 4_000, runs: 1, failed: false }
    ]
    const rightTasks: readonly SsisExecutionTask[] = [
      { path: '\\Package\\Other', name: 'Execute SQL Task', durationMs: 9_000, runs: 1, failed: false, executableGuid: '{BBBB}' },
      { path: '\\Package\\A_Renamed', name: 'Execute SQL Task v2', durationMs: 1_200, runs: 1, failed: false, executableGuid: '{AAAA}' },
      { path: '\\Package\\Seq3\\Work', name: 'Work', durationMs: 2_500, runs: 1, failed: false },
      { path: '\\Package\\Seq4\\Work', name: 'Work', durationMs: 3_500, runs: 1, failed: false },
      { path: '\\Package\\NewContainer\\UniqueStep', name: 'UniqueStep', durationMs: 5_000, runs: 1, failed: false }
    ]

    const { rows } = compareExecutionTasks(
      makeExecution({ id: 1, tasks: leftTasks }),
      makeExecution({ id: 2, tasks: rightTasks })
    )

    // Pass 1 matched {AAAA} -> {AAAA} even though rightTasks[0] came first with the same name.
    const guidMatch = rows.find(r => r.executableId === '{AAAA}')!
    expect(guidMatch.leftDurationMs).toBe(1_000)
    expect(guidMatch.rightDurationMs).toBe(1_200)
    expect(guidMatch.name).toBe('Execute SQL Task v2')

    // Pass 3 did NOT pair ambiguous "Work" tasks (2 remaining on left, 2 remaining on right).
    const workRows = rows.filter(r => r.name === 'Work')
    expect(workRows).toHaveLength(4)
    expect(workRows.filter(r => r.classification === 'removed')).toHaveLength(2)
    expect(workRows.filter(r => r.classification === 'added')).toHaveLength(2)

    // Pass 3 DID match unambiguous "UniqueStep" (1 remaining left, 1 remaining right).
    const uniqueRow = rows.find(r => r.name === 'UniqueStep')!
    expect(uniqueRow.leftDurationMs).toBe(4_000)
    expect(uniqueRow.rightDurationMs).toBe(5_000)
  })

  it('H5: findPreviousSucceededRun never returns a newer future run and respects id ordering when current is absent', () => {
    // Runs ordered newest-first: #600 succeeded (newer), #599 failed (current), #598 failed (older).
    const runs = [
      { id: 600, status: 7 },
      { id: 599, status: 4 },
      { id: 598, status: 4 }
    ]
    expect(findPreviousSucceededRun(runs, 599)).toBeUndefined()
    // When currentExecutionId is not present in `runs`, only consider older runs (`id < currentExecutionId`).
    expect(findPreviousSucceededRun(runs, 595)).toBeUndefined()
    expect(findPreviousSucceededRun([{ id: 600, status: 7 }, { id: 590, status: 7 }], 595)?.id).toBe(590)
  })

  it('M5 & L2 & L3: tracks sensitive protection flips, failed->succeeded improvements, sub-500ms 0ms-baseline noise, env-only literal noise, and full Markdown escaping', () => {
    const left = makeExecution({
      id: 301,
      overview: {
        id: 301, folder: 'Fin`Back', project: 'Proj*A', package: 'Pkg`A.dtsx',
        environment: 'Env|A*bold*', server: 'SQL`1*_srv', executedAs: 'svc', caller: 'agent', use32bit: false, status: 4,
        created: '2026-12-10T00:00:00Z', started: '2026-12-10T00:00:00Z', ended: '2026-12-10T00:00:10Z', now: '2026-12-10T00:01:00Z'
      },
      parameters: [
        { objectType: 20, name: 'Pipe|Param\nLine', dataType: 'String', value: 'v1', sensitive: false, required: false, valueSet: true, runtimeOverride: false },
        { objectType: 20, name: 'FlipFlag', dataType: 'String', value: 'plain_before_flip', sensitive: false, required: false, valueSet: true, runtimeOverride: false },
        { objectType: 30, name: 'SameLiteral', dataType: 'Int32', value: '42', sensitive: false, required: false, valueSet: true, runtimeOverride: false }
      ],
      tasks: [
        { path: '\\Package\\RecoverTask', name: 'RecoverTask', durationMs: 1_000, runs: 1, failed: true },
        { path: '\\Package\\ZeroNoise', name: 'ZeroNoise', durationMs: 0, runs: 1, failed: false }
      ],
      dataFlows: [
        { task: 'DF|1', path: 'P1', sourceComponent: 'Src|A', destinationComponent: 'Dst\nB', rowsSent: 10, buffers: 1 }
      ]
    })
    const right = makeExecution({
      id: 302,
      overview: {
        id: 302, folder: 'Fin`Back', project: 'Proj*B', package: 'Pkg`B.dtsx',
        environment: 'Env|B_ital_', server: 'SQL`1*_srv', executedAs: 'svc', caller: 'agent', use32bit: false, status: 7,
        created: '2026-12-11T00:00:00Z', started: '2026-12-11T00:00:00Z', ended: '2026-12-11T00:00:15Z', now: '2026-12-11T00:01:00Z'
      },
      parameters: [
        { objectType: 20, name: 'Pipe|Param\nLine', dataType: 'String', value: 'v2', sensitive: false, required: false, valueSet: true, runtimeOverride: false },
        { objectType: 20, name: 'FlipFlag', dataType: 'String', value: 'secret_after_flip', sensitive: true, required: false, valueSet: true, runtimeOverride: false },
        { objectType: 30, name: 'SameLiteral', dataType: 'Int32', value: '42', sensitive: false, required: false, valueSet: true, runtimeOverride: false }
      ],
      tasks: [
        // Failed -> succeeded even though duration increased from 1s to 5s: must classify as improvement!
        { path: '\\Package\\RecoverTask', name: 'RecoverTask', durationMs: 5_000, runs: 1, failed: false },
        // 0ms -> 1ms: deltaPercent is undefined and deltaMs < 500 -> unchanged, not regression.
        { path: '\\Package\\ZeroNoise', name: 'ZeroNoise', durationMs: 1, runs: 1, failed: false }
      ],
      dataFlows: [
        { task: 'DF|1', path: 'P1', sourceComponent: 'Src|A', destinationComponent: 'Dst\nB', rowsSent: 20, buffers: 1 }
      ]
    })

    const comparison = compareSsisExecutions(left, right)
    const flipRow = comparison.parameters.find(p => p.name === 'FlipFlag')!
    expect(flipRow.sensitive).toBe(true)
    expect(flipRow.protectionChanged).toBe(true)
    expect(flipRow.status).toBe('changed')
    expect(flipRow.sensitiveStatusLabel).toBe(SENSITIVE_SOURCE_CHANGED_LABEL)
    expect(flipRow.leftValue).toBeUndefined()
    expect(flipRow.rightValue).toBeUndefined()

    // Identical configured value across two different envs stays unchanged with honest Configured source.
    const sameLitRow = comparison.parameters.find(p => p.name === 'SameLiteral')!
    expect(sameLitRow.status).toBe('unchanged')
    expect(sameLitRow.sourceChanged).toBe(false)
    expect(sameLitRow.leftSourceDetail).toBe('Configured')

    // M5: Task classifications
    expect(comparison.tasks.find(t => t.name === 'RecoverTask')?.classification).toBe('improvement')
    expect(comparison.tasks.find(t => t.name === 'ZeroNoise')?.classification).toBe('unchanged')

    // L3 + Nit #2: Markdown uses multi-backtick fencing for code spans with backticks, escapes *, _, `, | in header lines & cells.
    const md = formatComparisonSummaryMarkdown(comparison)
    expect(md).toContain('- **Baseline Package:** ``Fin`Back\\Proj*A\\Pkg`A.dtsx``')
    expect(md).toContain('- **Target Package:** ``Fin`Back\\Proj*B\\Pkg`B.dtsx``')
    expect(md).toContain('- **Server:** SQL\\`1\\*\\_srv')
    expect(md).toContain('Environment: Env\\|A\\*bold\\*')
    expect(md).toContain('Environment: Env\\|B\\_ital\\_')
    expect(md).toContain('Pipe\\|Param Line')
    expect(md).toContain('Configured -> Configured')
    expect(md).toContain('DF\\|1')
    expect(md).toContain('Src\\|A -> Dst B')
    expect(md).not.toContain('plain_before_flip')
    expect(md).not.toContain('secret_after_flip')
  })
})

describe('SsisExecutionCompare component & SsisPlacesService compare reads', () => {
  const roots: ReturnType<typeof createRoot>[] = []
  const disposers: (() => void)[] = []
  afterEach(() => {
    vi.useRealTimers()
    while (roots.length > 0) {
      const r = roots.pop()!
      act(() => r.unmount())
    }
    while (disposers.length > 0) disposers.pop()!()
    document.body.innerHTML = ''
  })

  it('renders the summary, LocalGrid params/dataFlows, bounded task delta bars, Verbose empty hint, and Open in SSIS Studio', async () => {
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
        { path: '\\Package\\DFT Load', name: 'DFT Load', durationMs: 20_000, runs: 1, failed: false, executableGuid: '{12345678-1234-1234-1234-1234567890AB}' }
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
        { path: '\\Package\\DFT Load', name: 'DFT Load', durationMs: 36_000, runs: 1, failed: true, executableGuid: '{12345678-1234-1234-1234-1234567890AB}' }
      ],
      dataFlows: [
        { task: 'DFT Load', path: 'Src -> Dest', sourceComponent: 'OLE DB Source', destinationComponent: 'FactSales', rowsSent: 82_000, buffers: 9 }
      ]
    })

    const fixture = workbenchFixture()
    disposers.push(fixture.dispose)
    const onSwap = vi.fn()
    const onOpenInStudio = vi.fn()
    const onCopySummary = vi.fn((_markdown: string) => true)

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push(root)

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(SsisExecutionCompare, {
          leftModel: left,
          rightModel: right,
          connectionId: '11111111-1111-1111-1111-111111111111',
          serverLabel: 'SQLPROD01',
          onSwap,
          onOpenInStudio,
          onCopySummary
        })
      }))
    })

    const text = container.textContent ?? ''
    // The page's header names both runs and refreshes them, so the summary starts with what changed.
    expect(text).not.toContain('#48210 vs #48213')
    const toolbar = container.querySelector('[role="toolbar"][aria-label="Comparison actions"]')!
    expect([...toolbar.querySelectorAll('button')].map(item => item.textContent)).toEqual(['Swap Sides', 'Copy Comparison Summary', 'Open in SSIS Studio'])
    const changed = container.querySelector('[role="group"][aria-label="What changed"]')!
    expect(changed.textContent).toMatch(/^Status changedSucceeded to FailedDuration delta\+00:00:15 \/ \+50%/)
    expect(changed.getAttribute('data-direction')).toBe('unknown')
    expect([...container.querySelectorAll('label')].map(item => item.textContent)).toEqual(['Changed only', 'Changed only'])
    // Neither is a task that failed called slower or faster, in its bar or beside it.
    expect([...container.querySelectorAll('.ssis-cmp-delta')].map(delta => delta.getAttribute('data-direction'))).toEqual(['unknown'])
    expect([...container.querySelectorAll('.ssis-cmp-bar.is-right')].map(bar => bar.className)).toEqual(['ssis-cmp-bar is-right is-unknown'])
    // A task's outcome is the pill it is everywhere else, and one of anything is not plural.
    expect(container.querySelector('.ssis-cmp-status-change')!.querySelectorAll('.status-pill')).toHaveLength(2)
    expect(text).toContain('0 errors · 1 warning')
    expect(text).not.toContain('1 warnings')
    expect(text).not.toMatch(/1 (?:tasks|paths|errors)\b/)
    expect(text).not.toContain(secretValue)
    expect(text).toContain('DFT Load')

    // Parameters & Data Flows now render via LocalGrid (role="grid") and table builders preserve sensitive redaction & row deltas.
    const grids = [...container.querySelectorAll('[role="grid"]')]
    expect(grids.some(g => g.getAttribute('aria-label')?.startsWith('Parameters and overrides diff'))).toBe(true)
    expect(grids.some(g => g.getAttribute('aria-label')?.startsWith('Data flow row-count deltas'))).toBe(true)
    const comparison = compareSsisExecutions(left, right)
    const paramsGrid = compareParametersTable(comparison.parameters, 48210, 48213)
    expect(JSON.stringify(paramsGrid)).toContain(SENSITIVE_SOURCE_CHANGED_LABEL)
    expect(JSON.stringify(paramsGrid)).not.toContain(secretValue)
    expect(JSON.stringify(paramsGrid)).toContain('25000')
    const dfGrid = compareDataFlowsTable(comparison.dataFlows, 48210, 48213)
    expect(JSON.stringify(dfGrid)).toContain('+32,000 (+64%)')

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
      executionId: 48213,
      openTimeline: true
    }))

    // Task row Open in SSIS Studio passes real executableGuid as taskDtsId.
    const taskStudioBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Open DFT Load in SSIS Studio"]')!
    act(() => taskStudioBtn.click())
    expect(onOpenInStudio).toHaveBeenLastCalledWith(expect.objectContaining({
      taskDtsId: '{12345678-1234-1234-1234-1234567890AB}',
      taskPath: '\\Package\\DFT Load',
      taskName: 'DFT Load',
      surface: 'controlFlow',
      openTimeline: true
    }))

    // Data Flow header button opens Data Flow canvas in SSIS Studio.
    const dfStudioBtn = buttons.find(b => b.textContent?.includes('Open Data Flow in SSIS Studio'))!
    act(() => dfStudioBtn.click())
    expect(onOpenInStudio).toHaveBeenLastCalledWith(expect.objectContaining({
      dataFlowTaskName: 'DFT Load',
      dataFlowComponent: 'FactSales',
      surface: 'dataFlow',
      openTimeline: true
    }))

    // Runs of two packages each name theirs, and a running task is running, not a warning.
    expect(container.querySelectorAll('.ssis-cmp-side-package')).toHaveLength(0)
    const task = { path: '\\Package\\DFT Load', name: 'DFT Load', durationMs: 20_000, runs: 1, failed: false }
    const other = makeExecution({ id: 48213, status: 2, tasks: [{ ...task, running: true }] })
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(SsisExecutionCompare, { leftModel: makeExecution({ id: 48210, environment: 'Staging', tasks: [task] }), rightModel: { ...other, overview: { ...other.overview, package: 'LoadDimensions.dtsx' } } })
      }))
    })
    expect([...container.querySelectorAll('.ssis-cmp-side-card')].map(card => card.querySelector('.ssis-cmp-side-package')?.textContent))
      .toEqual(['Package Finance \\ DailyETL \\ LoadFacts.dtsx', 'Package Finance \\ DailyETL \\ LoadDimensions.dtsx'])
    // A run without an environment says nothing of one.
    expect([...container.querySelectorAll('.ssis-cmp-side-card')].map(card => /Environment [A-Z][a-z]+/.exec(card.textContent!)?.[0])).toEqual(['Environment Staging', undefined])
    expect([...container.querySelectorAll<HTMLElement>('.ssis-cmp-status-change .status-pill')].map(pill => [pill.textContent, pill.dataset.tone])).toEqual([['Succeeded', 'success'], ['Running', 'running']])

    // Empty Data Flow hint accurately cites Verbose logging level (never Basic/Performance).
    const emptyLeft = makeExecution({ id: 48210 })
    const emptyRight = makeExecution({ id: 48213 })
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(SsisExecutionCompare, { leftModel: emptyLeft, rightModel: emptyRight })
      }))
    })
    expect(container.textContent).toContain('Verbose logging level')
    expect(container.textContent).not.toContain('Basic, Performance')
  })

  it('caps task delta rows at compareTaskRows with Show All toggle, displays tasksTruncated notice, and labels truncated unmatched side as Truncated rather than Absent', () => {
    const tasks = Array.from({ length: 40 }, (_, i): SsisExecutionTask => ({
      path: `\\Pkg\\Task_${i}`, name: `Task_${i}`, durationMs: 1000 + i * 100, runs: 1, failed: false
    }))
    const leftOnlyTask: SsisExecutionTask = { path: '\\Pkg\\OnlyLeftTrunc', name: 'OnlyLeftTrunc', durationMs: 2_500, runs: 1, failed: false }
    const left = makeExecution({ id: 1, tasks: [leftOnlyTask, ...tasks], tasksTruncated: true })
    const right = makeExecution({ id: 2, tasks: tasks.map(t => ({ ...t, durationMs: (t.durationMs ?? 0) + 500 })), tasksTruncated: true })
    const fixture = workbenchFixture()
    disposers.push(fixture.dispose)

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push(root)

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(SsisExecutionCompare, { leftModel: left, rightModel: right })
      }))
    })

    expect(container.querySelectorAll('tr.ssis-cmp-task-row')).toHaveLength(compareTaskRows)
    expect(container.textContent).toContain('Showing the first 41 baseline tasks and 40 target tasks')
    const showAllBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Show All 41 Tasks'))!
    act(() => showAllBtn.click())
    expect(container.querySelectorAll('tr.ssis-cmp-task-row')).toHaveLength(41)
    const truncRow = [...container.querySelectorAll('tr.ssis-cmp-task-row')].find(tr => tr.textContent?.includes('OnlyLeftTrunc'))!
    expect(truncRow.textContent).toContain('Truncated')
    expect(truncRow.textContent).not.toContain('Absent')
    const showFewerBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Show Fewer Tasks'))!
    act(() => showFewerBtn.click())
    expect(container.querySelectorAll('tr.ssis-cmp-task-row')).toHaveLength(compareTaskRows)
  })

  it('notifies via NotificationService on clipboard failures/missing API and resets Copied Summary label after interval', async () => {
    vi.useFakeTimers()
    const left = makeExecution({ id: 501 })
    const right = makeExecution({ id: 502 })
    const fixture = workbenchFixture()
    disposers.push(fixture.dispose)

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push(root)

    // 1. Missing window.varia.writeClipboardText -> error toast.
    const prevVaria = (window as unknown as { varia?: unknown }).varia
    ;(window as unknown as { varia?: unknown }).varia = {}
    try {
      act(() => {
        root.render(createElement(WorkbenchProvider, {
          workbench: fixture as unknown as Workbench,
          children: createElement(SsisExecutionCompare, { leftModel: left, rightModel: right })
        }))
      })
      const copyBtn = () => [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Copy Comparison Summary') || b.textContent?.includes('Copied Summary'))!
      await act(async () => { copyBtn().click() })
      expect(fixture.notifications.getSnapshot().visible.some(t => t.severity === 'error' && t.message.includes('clipboard is not available'))).toBe(true)

      // 2. Failing writeClipboardText -> error toast with detail.
      ;(window as unknown as { varia?: unknown }).varia = {
        writeClipboardText: vi.fn(async () => ({ ok: false as const, error: 'Clipboard locked' }))
      }
      await act(async () => { copyBtn().click() })
      expect(fixture.notifications.getSnapshot().visible.some(t => t.severity === 'error' && t.message.includes('Clipboard locked'))).toBe(true)

      // 3. Succeeding writeClipboardText -> sets "Copied Summary" and resets back after COPY_SUMMARY_RESET_MS.
      ;(window as unknown as { varia?: unknown }).varia = {
        writeClipboardText: vi.fn(async () => ({ ok: true as const, value: undefined }))
      }
      await act(async () => { copyBtn().click() })
      expect(copyBtn().textContent).toContain('Copied Summary')
      act(() => { vi.advanceTimersByTime(COPY_SUMMARY_RESET_MS + 10) })
      expect(copyBtn().textContent).toContain('Copy Comparison Summary')
    } finally {
      ;(window as unknown as { varia?: unknown }).varia = prevVaria
    }
  })

  it('uses lean summaryOnly reads, reuses already-loaded finished runs, and swaps offline in memory', async () => {
    const left = makeExecution({ id: 48210, status: 7 })
    const right = makeExecution({ id: 48213, status: 4 })
    const executionSsis = vi.fn(async (req: { readonly executionId: number; readonly summaryOnly?: boolean }) => ({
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
    const connId = '11111111-1111-1111-1111-111111111111'

    // 1. Cold compare fetches both sides with summaryOnly: true.
    places.showCompare('cmp-1', connId, 48210, 48213)
    await vi.waitFor(() => {
      expect(places.compare('cmp-1')?.model?.left.overview.id).toBe(48210)
      expect(places.compare('cmp-1')?.model?.right.overview.id).toBe(48213)
    })
    expect(executionSsis).toHaveBeenCalledTimes(2)
    expect(executionSsis).toHaveBeenNthCalledWith(1, expect.objectContaining({ executionId: 48210, summaryOnly: true }))
    expect(executionSsis).toHaveBeenNthCalledWith(2, expect.objectContaining({ executionId: 48213, summaryOnly: true }))

    // 2. Swapping an already-loaded compare pair flips models in memory with zero extra SQL calls.
    expect(places.swapCompare('cmp-1', false)).toBe(true)
    expect(places.compare('cmp-1')?.leftExecutionId).toBe(48213)
    expect(places.compare('cmp-1')?.rightExecutionId).toBe(48210)
    expect(places.compare('cmp-1')?.model?.left.overview.id).toBe(48213)
    expect(places.compare('cmp-1')?.model?.right.overview.id).toBe(48210)
    expect(executionSsis).toHaveBeenCalledTimes(2)

    // 3. Compare with Previous Succeeded reuses an already-loaded finished run (only 1 lean read for the missing side!).
    executionSsis.mockClear()
    const run99 = makeExecution({ id: 99, status: 4 })
    const run98 = makeExecution({ id: 98, status: 7 })
    executionSsis.mockImplementation(async (req: { readonly executionId: number }) => ({
      ok: true as const,
      value: { model: req.executionId === 99 ? run99 : run98, elapsedMs: 5 }
    }))
    places.showRun('run-99', connId, 99, undefined, undefined)
    await vi.waitFor(() => { expect(places.run('run-99')?.model?.overview.id).toBe(99) })
    executionSsis.mockClear()

    places.showCompare('cmp-seeded', connId, 98, 99)
    await vi.waitFor(() => {
      expect(places.compare('cmp-seeded')?.model?.left.overview.id).toBe(98)
      expect(places.compare('cmp-seeded')?.model?.right.overview.id).toBe(99)
    })
    expect(executionSsis).toHaveBeenCalledTimes(1)
    expect(executionSsis).toHaveBeenCalledWith(expect.objectContaining({ executionId: 98, summaryOnly: true }))

    // 4. Explicit Refresh re-reads both sides with summaryOnly: true.
    executionSsis.mockClear()
    places.refresh('cmp-seeded')
    await vi.waitFor(() => { expect(executionSsis).toHaveBeenCalledTimes(2) })
    expect(executionSsis).toHaveBeenCalledWith(expect.objectContaining({ executionId: 98, summaryOnly: true }))
    expect(executionSsis).toHaveBeenCalledWith(expect.objectContaining({ executionId: 99, summaryOnly: true }))
    places.dispose()
  })

  it('cancels in-flight showCompare requests when superseded on the same key by a fully-seeded showCompare without writing stale errors', async () => {
    const connId = '11111111-1111-1111-1111-111111111111'
    const run300 = makeExecution({ id: 300, status: 7 })
    const run301 = makeExecution({ id: 301, status: 4 })
    const resolvers: ((val: { ok: true; value: { model: SsisExecutionModel; elapsedMs: number } }) => void)[] = []
    const cancelSsis = vi.fn(async () => ({ ok: true as const, value: { cancelled: 2 } }))
    const executionSsis = vi.fn((req: { readonly executionId: number }) => {
      if (req.executionId === 300 || req.executionId === 301) {
        return Promise.resolve({ ok: true as const, value: { model: req.executionId === 300 ? run300 : run301, elapsedMs: 1 } })
      }
      return new Promise<{ ok: true; value: { model: SsisExecutionModel; elapsedMs: number } }>(resolve => {
        resolvers.push(resolve)
      })
    })
    let seq = 0
    const places = new SsisPlacesService({
      api: { executionSsis, packageRunsSsis: vi.fn(), cancelSsis },
      newId: () => `req-${++seq}`
    })

    // Seed finished runs 300 and 301 into places cache.
    places.showRun('run-300', connId, 300, undefined, undefined)
    places.showRun('run-301', connId, 301, undefined, undefined)
    await vi.waitFor(() => {
      expect(places.run('run-300')?.model?.overview.id).toBe(300)
      expect(places.run('run-301')?.model?.overview.id).toBe(301)
    })

    // Start slow unseeded compare on key 'cmp-race' (200 vs 201).
    places.showCompare('cmp-race', connId, 200, 201)
    expect(places.compare('cmp-race')?.loading).toBe(true)
    expect(resolvers).toHaveLength(2)

    // Supersede the same key with a fully-seeded compare (300 vs 301).
    places.showCompare('cmp-race', connId, 300, 301)
    expect(cancelSsis).toHaveBeenCalledWith(['req-3', 'req-4'])
    expect(places.compare('cmp-race')).toMatchObject({
      leftExecutionId: 300,
      rightExecutionId: 301,
      loading: false
    })
    expect(places.compare('cmp-race')?.error).toBeUndefined()

    // Now resolve the stale slow promises for 200 & 201 -> MUST be ignored without overwriting model or setting BACKEND_ERROR.
    resolvers[0]!({ ok: true, value: { model: makeExecution({ id: 200, status: 7 }), elapsedMs: 50 } })
    resolvers[1]!({ ok: true, value: { model: makeExecution({ id: 201, status: 4 }), elapsedMs: 50 } })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(places.compare('cmp-race')?.leftExecutionId).toBe(300)
    expect(places.compare('cmp-race')?.rightExecutionId).toBe(301)
    expect(places.compare('cmp-race')?.model?.left.overview.id).toBe(300)
    expect(places.compare('cmp-race')?.model?.right.overview.id).toBe(301)
    expect(places.compare('cmp-race')?.error).toBeUndefined()
    places.dispose()
  })

  it('opens Studio and compares from a fixed run tab, then focuses that tab from the comparison', async () => {
    const fixture = workbenchFixture()
    disposers.push(fixture.dispose)
    const conn = connectionInfo('ssis-fixed')
    fixture.connections.add(conn, connectionOptions)
    const run = makeExecution({ id: 103, status: 4, runs: [{ id: 103, status: 4 }, { id: 102, status: 7 }] })
    fixture.api.executionSsis.mockImplementation(async request => ({
      ok: true, value: { model: request.executionId === 103 ? run : makeExecution({ id: request.executionId }), elapsedMs: 5 }
    }))
    const studio = vi.spyOn(fixture.ssisDbBridge, 'openInStudio').mockResolvedValue({ status: 'prompt', reason: 'not-open' })
    const fixed = fixture.operations.openRunTab(conn.id, 103)
    const original = fixture.operations.place(fixed)!
    expect(original).toMatchObject({ kind: 'execution', executionId: 103 })
    await vi.waitFor(() => expect(fixture.ssisPlaces.run(original.key)?.model?.overview.id).toBe(103))
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push(root)
    const show = (documentId: string) => act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(SsisOperations, { key: documentId, documentId })
      }))
    })
    const button = (text: string) => [...container.querySelectorAll('button')].find(item => item.textContent?.trim() === text)!
    show(fixed)
    act(() => button('Open in SSIS Studio').click())
    expect(studio).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: conn.id, executionId: 103, package: 'LoadFacts.dtsx', openTimeline: true,
      execution: expect.objectContaining({ overview: expect.objectContaining({ id: 103 }) })
    }))
    await act(async () => { button('Compare with Previous Succeeded').click() })
    const operations = fixture.documents.active!.id
    expect(operations).not.toBe(fixed)
    expect(fixture.operations.place(fixed)).toEqual(original)
    const comparison = fixture.operations.place(operations)!
    expect(comparison).toMatchObject({ kind: 'compare', leftExecutionId: 102, rightExecutionId: 103 })
    await vi.waitFor(() => expect(fixture.ssisPlaces.compare(comparison.key)?.model?.right.overview.id).toBe(103))
    show(operations)
    act(() => button('Execution #103').click())
    expect(fixture.documents.active?.id).toBe(fixed)
    expect(fixture.operations.place(fixed)).toEqual(original)
    expect(fixture.operations.place(operations)).toEqual(comparison)
  })

  it('wires SsisOperationsService.openCompare/swapCompare with Back/Forward, ComparePage Refresh, and RunPage Compare & Studio buttons', async () => {
    const fixture = workbenchFixture()
    fixture.api.push(readyBackend())
    disposers.push(fixture.dispose)
    const conn = connectionInfo('ssis-conn-1')
    fixture.connections.add(conn, connectionOptions)

    const run102 = makeExecution({
      id: 102,
      status: 7,
      started: '2026-12-10T02:00:00.000Z',
      ended: '2026-12-10T02:00:10.000Z',
      tasks: [{ path: '\\Pkg\\Load', name: 'Load', durationMs: 10_000, runs: 1, failed: false, executableGuid: '{AAA-111}' }],
      runs: [{ id: 102, status: 7 }]
    })
    const run103 = makeExecution({
      id: 103,
      status: 4,
      started: '2026-12-11T02:00:00.000Z',
      ended: '2026-12-11T02:00:25.000Z',
      tasks: [{ path: '\\Pkg\\Load', name: 'Load', durationMs: 25_000, runs: 1, failed: true, executableGuid: '{AAA-111}' }],
      runs: [{ id: 103, status: 4 }, { id: 102, status: 7 }]
    })
    fixture.api.executionSsis.mockImplementation(async req => ({
      ok: true,
      value: { model: req.executionId === 102 ? run102 : run103, elapsedMs: 5 }
    }))
    const openInStudioSpy = vi.spyOn(fixture.ssisDbBridge, 'openInStudio').mockResolvedValue({ status: 'prompt', reason: 'not-open' })

    // 1. Open RunPage for execution 103, render SsisOperations, verify Compare with Previous Succeeded and Open in SSIS Studio buttons.
    const docId = fixture.operations.openExecution(conn.id, 103)
    await vi.waitFor(() => {
      const place = fixture.operations.place(docId)
      expect(place?.kind).toBe('execution')
      expect(fixture.ssisPlaces.run(place?.key)?.model?.overview.id).toBe(103)
    })

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push(root)
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(SsisOperations, { documentId: docId })
      }))
    })

    // Each run tab reserves its label's bold width, so choosing one moves none.
    expect([...container.querySelectorAll('[role="tablist"][aria-label="Run view"] .tab-label')].map(item => [item.textContent, item.getAttribute('data-label')]))
      .toEqual(['Messages', 'Data Flows', 'Details'].map(label => [label, label]))

    const runStudioBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Open in SSIS Studio'))!
    expect(runStudioBtn).toBeTruthy()
    act(() => runStudioBtn.click())
    expect(openInStudioSpy).toHaveBeenCalledWith(expect.objectContaining({
      executionId: 103,
      package: 'LoadFacts.dtsx',
      openTimeline: true
    }))

    // Click Compare with Previous Succeeded on RunPage -> navigates to ComparePage (#102 vs #103), reusing loaded #103.
    fixture.api.executionSsis.mockClear()
    const prevBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Compare with Previous Succeeded'))!
    expect(prevBtn).toBeTruthy()
    act(() => prevBtn.click())
    await vi.waitFor(() => {
      expect(fixture.operations.place(docId)).toMatchObject({ kind: 'compare', leftExecutionId: 102, rightExecutionId: 103 })
      expect(container.textContent).toContain('Compare #102 vs #103')
      expect(container.querySelector('[aria-label="What changed"]')).not.toBeNull()
    })
    // Reused finished execution #103, only fetched #102 with summaryOnly: true.
    expect(fixture.api.executionSsis).toHaveBeenCalledTimes(1)
    expect(fixture.api.executionSsis).toHaveBeenCalledWith(expect.objectContaining({ executionId: 102, summaryOnly: true }))

    // 2. ComparePage has one Refresh, its header's, which invokes operations.refreshPlace(docId).
    const refreshSpy = vi.spyOn(fixture.operations, 'refreshPlace')
    const refreshBtns = [...container.querySelectorAll('button')].filter(b => b.textContent === 'Refresh')
    expect(refreshBtns).toHaveLength(1)
    await vi.waitFor(() => expect(refreshBtns[0]!.disabled).toBe(false))
    await act(async () => refreshBtns[0]!.click())
    expect(refreshSpy).toHaveBeenCalledWith(docId)

    // 3. Swap Sides updates trail place & view offline, and Back -> Forward preserves the swapped place!
    const swapBtn = container.querySelector('.ssis-cmp-toolbar button[title="Swap Baseline and Target sides"]') as HTMLButtonElement
    act(() => swapBtn.click())
    expect(fixture.operations.place(docId)).toMatchObject({ kind: 'compare', leftExecutionId: 103, rightExecutionId: 102 })
    expect(container.textContent).toContain('Compare #103 vs #102')

    act(() => fixture.operations.step(docId, -1))
    expect(fixture.operations.place(docId)).toMatchObject({ kind: 'execution', executionId: 103 })
    act(() => fixture.operations.step(docId, 1))
    expect(fixture.operations.place(docId)).toMatchObject({ kind: 'compare', leftExecutionId: 103, rightExecutionId: 102 })
    expect(container.textContent).toContain('Compare #103 vs #102')

    // 4. Direct SsisOperationsService.openCompare pushes a new compare place cleanly.
    await act(async () => {
      fixture.operations.openCompare(conn.id, 102, 103)
    })
    expect(fixture.operations.place(docId)).toMatchObject({ kind: 'compare', leftExecutionId: 102, rightExecutionId: 103 })
  })

  it('makes room in the data flow list for a longer name a refresh brings', async () => {
    const fixture = workbenchFixture()
    fixture.api.push(readyBackend())
    disposers.push(fixture.dispose)
    const conn = connectionInfo('ssis-conn-1')
    fixture.connections.add(conn, connectionOptions)
    const answer = (task: string) => fixture.api.executionSsis.mockImplementation(async ({ executionId }) => ({
      ok: true, value: { elapsedMs: 5, model: makeExecution({ id: executionId, dataFlows: [{ task, path: 'Path', sourceComponent: 'A', destinationComponent: 'B', rowsSent: executionId, buffers: 1 }] }) }
    }))
    answer('Load')
    const docId = fixture.operations.openCompare(conn.id, 102, 103)
    const root = createRoot(document.body.appendChild(document.createElement('div')))
    roots.push(root)
    await act(async () => root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(SsisOperations, { documentId: docId }) })))
    const key = fixture.operations.place(docId)!.key, state = () => fixture.ssisPlaces.compare(key)!.grids.dataFlows
    await act(() => vi.waitFor(() => expect(fixture.ssisPlaces.compare(key)?.model).toBeDefined()))
    const refresh = async () => { await act(async () => { fixture.operations.refreshPlace(docId); await vi.waitFor(() => expect(fixture.ssisPlaces.compare(key)!.loading).toBe(false)) }) }
    state().sized = true
    await refresh()
    expect(state().sized).toBe(true)
    answer('Load every warehouse of the north')
    await refresh()
    expect(state().sized).toBe(false)
  })

  it('M4: RunHistory hides Shift+Click hint when non-comparable, exposes aria-pressed/slot labels, and prunes stale compare selection', () => {
    const baseRuns = [
      { id: 901, status: 7, started: '2026-12-10T01:00:00Z', ended: '2026-12-10T01:00:10Z' },
      { id: 902, status: 7, started: '2026-12-10T02:00:00Z', ended: '2026-12-10T02:00:12Z' },
      { id: 903, status: 4, started: '2026-12-10T03:00:00Z', ended: '2026-12-10T03:00:18Z' }
    ]

    // 1. RunPage mode (no onToggleCompare): tooltip omits Shift+Click comparison hint.
    const c1 = document.createElement('div')
    document.body.appendChild(c1)
    const r1 = createRoot(c1)
    roots.push(r1)
    const hist = runHistory(baseRuns, 903)
    act(() => {
      r1.render(createElement(RunHistoryChart, { history: hist, height: 112, label: 'Runs', onOpen: vi.fn() }))
    })
    const firstBar = c1.querySelector<HTMLButtonElement>('.ssis-history-bar[data-run="901"]')!
    act(() => { firstBar.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); firstBar.focus() })
    const tooltip = c1.querySelector('[role="tooltip"]')
    expect(tooltip?.textContent).toContain('Click or press Enter to open this run.')
    expect(tooltip?.textContent).not.toContain('Shift+Click')

    // 2. PackageRunHistory mode: controls stay mounted with stable DOM structure across 0 / 1 / 2 picks (zero layout shift).
    const c2 = document.createElement('div')
    document.body.appendChild(c2)
    const r2 = createRoot(c2)
    roots.push(r2)
    const onCompare = vi.fn()
    act(() => {
      r2.render(createElement(PackageRunHistory, {
        runs: baseRuns,
        packageName: 'Daily.dtsx',
        onOpen: vi.fn(),
        onCompare,
        countControl: null
      }))
    })
    const controlsBar = c2.querySelector<HTMLElement>('.ssis-history-compare-controls')!
    expect(controlsBar).toBeTruthy()
    const [pickBtn0, compareBtn0, clearBtn0] = [...controlsBar.querySelectorAll<HTMLButtonElement>('button')]
    const hintEl0 = controlsBar.querySelector<HTMLElement>('.ssis-history-compare-hint')!
    expect(pickBtn0?.textContent).toContain('Select 2 Runs')
    expect(compareBtn0?.textContent).toContain('Compare Executions')
    expect(compareBtn0?.disabled).toBe(true)
    expect(clearBtn0?.disabled).toBe(true)
    expect(clearBtn0?.classList.contains('is-hidden')).toBe(true)
    expect(hintEl0.classList.contains('is-hidden')).toBe(true)

    const bar901 = c2.querySelector<HTMLButtonElement>('.ssis-history-bar[data-run="901"]')!
    act(() => { bar901.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })) })
    expect(bar901.getAttribute('aria-pressed')).toBe('true')
    expect(bar901.getAttribute('aria-label')).toContain('selected as baseline for comparison')
    // Same DOM nodes remain mounted at 1 pick (no conditional mount/unmount shifting the chart).
    expect([...controlsBar.querySelectorAll('button')]).toEqual([pickBtn0, compareBtn0, clearBtn0])
    expect(controlsBar.querySelector('.ssis-history-compare-hint')).toBe(hintEl0)
    expect(compareBtn0!.disabled).toBe(true)
    expect(clearBtn0!.disabled).toBe(false)
    expect(clearBtn0!.classList.contains('is-hidden')).toBe(false)
    expect(hintEl0.classList.contains('is-hidden')).toBe(false)
    expect(hintEl0.textContent).toContain('Selected #901')

    // Rerender with run 901 removed -> selection is pruned cleanly.
    act(() => {
      r2.render(createElement(PackageRunHistory, {
        runs: baseRuns.slice(1),
        packageName: 'Daily.dtsx',
        onOpen: vi.fn(),
        onCompare,
        countControl: null
      }))
    })
    expect(c2.textContent).not.toContain('Selected #901')
    expect(clearBtn0!.disabled).toBe(true)

    // L1: Selecting newest-first (#903 then #902) still labels #902 as baseline (left) and #903 as target (right).
    const bar903 = c2.querySelector<HTMLButtonElement>('.ssis-history-bar[data-run="903"]')!
    const bar902 = c2.querySelector<HTMLButtonElement>('.ssis-history-bar[data-run="902"]')!
    act(() => { bar903.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })) })
    act(() => { bar902.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })) })
    expect(bar902.getAttribute('data-compare-selected')).toBe('left')
    expect(bar902.getAttribute('aria-label')).toContain('selected as baseline for comparison')
    expect(bar903.getAttribute('data-compare-selected')).toBe('right')
    expect(bar903.getAttribute('aria-label')).toContain('selected as target for comparison')
    // Same DOM nodes remain mounted at 2 picks and Compare Executions becomes enabled.
    expect([...controlsBar.querySelectorAll('button')]).toEqual([pickBtn0, compareBtn0, clearBtn0])
    expect(compareBtn0!.disabled).toBe(false)
    expect(compareBtn0!.textContent).toContain('Compare Executions (#902 vs #903)')
    expect(clearBtn0!.disabled).toBe(false)
    expect(hintEl0.classList.contains('is-hidden')).toBe(true)

    act(() => { clearBtn0!.focus(); clearBtn0!.click() })
    expect(document.activeElement).toBe(pickBtn0)
    expect(pickBtn0!.textContent).toBe('Select 2 Runs')
    expect(pickBtn0!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }))).toBe(false)
    expect(clearBtn0!.disabled).toBe(true)
    act(() => { pickBtn0!.click() })
    act(() => { bar902.click(); bar903.click() })
    expect(compareBtn0!.disabled).toBe(false)

    // M5 / L1: When connection drops (onCompare becomes undefined), compareMode & selection reset cleanly.
    act(() => {
      r2.render(createElement(PackageRunHistory, {
        runs: baseRuns.slice(1),
        packageName: 'Daily.dtsx',
        onOpen: vi.fn(),
        onCompare: undefined,
        countControl: null
      }))
    })
    expect(bar902.getAttribute('data-compare-selected')).toBeNull()
    expect(c2.textContent).not.toContain('Compare Executions')
  })
})
