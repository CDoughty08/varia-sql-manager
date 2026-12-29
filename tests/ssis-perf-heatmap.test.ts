// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  ssisExecutionSpanSchema,
  ssisNodePerfStatSchema,
  type SsisExecutionEvent
} from '../src/shared/ssis-studio/execution'
import {
  buildLiveLocalPerfSnapshot,
  buildLocalPerfSnapshot,
  buildSsisDbPerfSnapshot,
  computeBaselineDelta,
  computeCriticalPath,
  computeHeatScore,
  computePeakParallelism,
  formatDeltaPercent,
  formatPerfDuration,
  formatPerfTick,
  formatRowsPerSec,
  ssisPerfLimits,
  ssisPerfListRunsSchema,
  ssisPerfLoadRunSchema,
  type SsisPerfLoadRunView,
  type SsisPerfSnapshot
} from '../src/shared/ssis-studio/perf'
import { SsisHostExecutionClient, type SsisHostExecutionTransport } from '../src/main/ssis-host/execution-client'
import { listSsisPerfRuns, loadSsisPerfRun } from '../src/main/ssis-studio/perf'
import ExecutionTimelineDock, { buildTimelineRows } from '../src/renderer/src/ssis-studio/ExecutionTimelineDock'
import { buildExecutionOutputGroups } from '../src/renderer/src/ssis-studio/ExecutionOutputLog'
import RunBar, { ExecutionOutputDock } from '../src/renderer/src/ssis-studio/RunBar'
import SsisPerfImportModal from '../src/renderer/src/ssis-studio/SsisPerfImportModal'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import { indexPackageExecutablesMeta, SsisExecutionEventReducer } from '../src/renderer/src/ssis-studio/services/execution-reducer'
import { initialSsisStudioSnapshot } from '../src/renderer/src/ssis-studio/services/types'
import { WorkspaceService } from '../src/renderer/src/services/workspace'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []
const containers: HTMLDivElement[] = []

function mount(element: ReturnType<typeof createElement>): HTMLDivElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => { root.render(element) })
  roots.push(root)
  containers.push(host)
  return host
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()!
    act(() => { root.unmount() })
  }
  while (containers.length > 0) {
    containers.pop()!.remove()
  }
})

function makeSampleSsisDbSnapshot(): SsisPerfSnapshot {
  const loaded: SsisPerfLoadRunView = {
    catalogAvailable: true,
    error: null,
    errorCode: null,
    executionId: 1042,
    folder: 'ETL',
    project: 'SalesDW',
    package: 'OrdersLoad.dtsx',
    status: 7,
    statusLabel: 'Succeeded',
    started: '2026-12-05T10:00:00.000Z',
    ended: '2026-12-05T10:00:04.200Z',
    totalDurationMs: 4200,
    criticalPathMs: 3900,
    peakParallelism: 3,
    totalRowsProcessed: 175_000,
    spansTruncated: false,
    matchedNodeCount: 5,
    unmatchedNodeCount: 0,
    warnings: [],
    spans: [
      {
        spanId: 's-seq',
        nodeId: 'seq-main',
        parentNodeId: null,
        matchedNodeId: 'seq-main',
        surface: 'controlFlow',
        dataFlowTaskId: null,
        executableName: 'Seq_Staging',
        executablePath: 'Package\\Seq_Staging',
        kind: 'Sequence',
        status: 'succeeded',
        startedAtMs: 0,
        endedAtMs: 3900,
        durationMs: 3900,
        executionCount: 1,
        isCriticalPath: true,
        baselineDurationMs: 3200,
        deltaMs: 700,
        deltaPercent: 21.9,
        regressionSeverity: 'slower',
        rowsProcessed: null,
        rowsPerSec: null
      },
      {
        spanId: 's-fast',
        nodeId: 'task-fast',
        parentNodeId: 'seq-main',
        matchedNodeId: 'task-fast',
        surface: 'controlFlow',
        dataFlowTaskId: null,
        executableName: 'SQL_TruncateStage',
        executablePath: 'Package\\Seq_Staging\\SQL_TruncateStage',
        kind: 'ExecuteSql',
        status: 'succeeded',
        startedAtMs: 50,
        endedAtMs: 250,
        durationMs: 200,
        executionCount: 1,
        isCriticalPath: false,
        baselineDurationMs: 250,
        deltaMs: -50,
        deltaPercent: -20,
        regressionSeverity: 'faster',
        rowsProcessed: null,
        rowsPerSec: null
      },
      {
        spanId: 's-dft',
        nodeId: 'task-dft',
        parentNodeId: 'seq-main',
        matchedNodeId: 'task-dft',
        surface: 'controlFlow',
        dataFlowTaskId: null,
        executableName: 'DFT_LoadOrders',
        executablePath: 'Package\\Seq_Staging\\DFT_LoadOrders',
        kind: 'DataFlow',
        status: 'succeeded',
        startedAtMs: 50,
        endedAtMs: 3650,
        durationMs: 3600,
        executionCount: 1,
        isCriticalPath: true,
        baselineDurationMs: 2535,
        deltaMs: 1065,
        deltaPercent: 42,
        regressionSeverity: 'regression',
        rowsProcessed: 175_000,
        rowsPerSec: 48_611.1
      },
      {
        spanId: 's-loop',
        nodeId: 'fel-regions',
        parentNodeId: 'seq-main',
        matchedNodeId: 'fel-regions',
        surface: 'controlFlow',
        dataFlowTaskId: null,
        executableName: 'FEL_Regions',
        executablePath: 'Package\\Seq_Staging\\FEL_Regions',
        kind: 'ForEachLoop',
        status: 'succeeded',
        startedAtMs: 3650,
        endedAtMs: 3900,
        durationMs: 250,
        executionCount: 1,
        isCriticalPath: true,
        baselineDurationMs: 240,
        deltaMs: 10,
        deltaPercent: 4.2,
        regressionSeverity: 'normal',
        rowsProcessed: null,
        rowsPerSec: null
      },
      {
        spanId: 's-loop-1',
        nodeId: 'task-region-sql',
        parentNodeId: 'fel-regions',
        matchedNodeId: 'task-region-sql',
        surface: 'controlFlow',
        dataFlowTaskId: null,
        executableName: 'SQL_UpdateRegion',
        executablePath: 'Package\\Seq_Staging\\FEL_Regions\\SQL_UpdateRegion',
        kind: 'ExecuteSql',
        status: 'succeeded',
        startedAtMs: 3660,
        endedAtMs: 3720,
        durationMs: 60,
        executionCount: 3,
        isCriticalPath: true,
        baselineDurationMs: null,
        deltaMs: null,
        deltaPercent: null,
        regressionSeverity: 'none',
        rowsProcessed: null,
        rowsPerSec: null
      }
    ],
    nodeMetrics: [
      {
        nodeId: 'seq-main',
        matchedNodeId: 'seq-main',
        parentNodeId: null,
        surface: 'controlFlow',
        dataFlowTaskId: null,
        executableName: 'Seq_Staging',
        executablePath: 'Package\\Seq_Staging',
        kind: 'Sequence',
        status: 'succeeded',
        minStartMs: 0,
        maxEndMs: 3900,
        totalDurationMs: 3900,
        executionCount: 1,
        heatIntensity: 1,
        heatTier: 'critical',
        durationShare: 0.93,
        isCriticalPath: true,
        baselineDurationMs: 3200,
        deltaMs: 700,
        deltaPercent: 21.9,
        regressionSeverity: 'slower',
        rowsProcessed: null,
        rowsPerSec: null
      },
      {
        nodeId: 'task-fast',
        matchedNodeId: 'task-fast',
        parentNodeId: 'seq-main',
        surface: 'controlFlow',
        dataFlowTaskId: null,
        executableName: 'SQL_TruncateStage',
        executablePath: 'Package\\Seq_Staging\\SQL_TruncateStage',
        kind: 'ExecuteSql',
        status: 'succeeded',
        minStartMs: 50,
        maxEndMs: 250,
        totalDurationMs: 200,
        executionCount: 1,
        heatIntensity: 0.055,
        heatTier: 'cool',
        durationShare: 0.048,
        isCriticalPath: false,
        baselineDurationMs: 250,
        deltaMs: -50,
        deltaPercent: -20,
        regressionSeverity: 'faster',
        rowsProcessed: null,
        rowsPerSec: null
      },
      {
        nodeId: 'task-dft',
        matchedNodeId: 'task-dft',
        parentNodeId: 'seq-main',
        surface: 'controlFlow',
        dataFlowTaskId: null,
        executableName: 'DFT_LoadOrders',
        executablePath: 'Package\\Seq_Staging\\DFT_LoadOrders',
        kind: 'DataFlow',
        status: 'succeeded',
        minStartMs: 50,
        maxEndMs: 3650,
        totalDurationMs: 3600,
        executionCount: 1,
        heatIntensity: 0.92,
        heatTier: 'critical',
        durationShare: 0.857,
        isCriticalPath: true,
        baselineDurationMs: 2535,
        deltaMs: 1065,
        deltaPercent: 42,
        regressionSeverity: 'regression',
        rowsProcessed: 175_000,
        rowsPerSec: 48_611.1
      },
      {
        nodeId: 'fel-regions',
        matchedNodeId: 'fel-regions',
        parentNodeId: 'seq-main',
        surface: 'controlFlow',
        dataFlowTaskId: null,
        executableName: 'FEL_Regions',
        executablePath: 'Package\\Seq_Staging\\FEL_Regions',
        kind: 'ForEachLoop',
        status: 'succeeded',
        minStartMs: 3650,
        maxEndMs: 3900,
        totalDurationMs: 250,
        executionCount: 1,
        heatIntensity: 0.07,
        heatTier: 'cool',
        durationShare: 0.06,
        isCriticalPath: true,
        baselineDurationMs: 240,
        deltaMs: 10,
        deltaPercent: 4.2,
        regressionSeverity: 'normal',
        rowsProcessed: null,
        rowsPerSec: null
      },
      {
        nodeId: 'task-region-sql',
        matchedNodeId: 'task-region-sql',
        parentNodeId: 'fel-regions',
        surface: 'controlFlow',
        dataFlowTaskId: null,
        executableName: 'SQL_UpdateRegion',
        executablePath: 'Package\\Seq_Staging\\FEL_Regions\\SQL_UpdateRegion',
        kind: 'ExecuteSql',
        status: 'succeeded',
        minStartMs: 3660,
        maxEndMs: 3880,
        totalDurationMs: 180,
        executionCount: 3,
        heatIntensity: 0.05,
        heatTier: 'cool',
        durationShare: 0.043,
        isCriticalPath: true,
        baselineDurationMs: null,
        deltaMs: null,
        deltaPercent: null,
        regressionSeverity: 'none',
        rowsProcessed: null,
        rowsPerSec: null
      }
    ],
    dataFlowPaths: []
  }

  return buildSsisDbPerfSnapshot('pkg-1', loaded, { connectionId: '11111111-1111-1111-1111-111111111111', serverLabel: 'SQLPROD01' })
}

describe('PR 7F — Performance Heat Map & Parallel Container Gantt Timeline', () => {
  it('validates strict Zod schemas for perf RPCs and execution spans', () => {
    const validGuid = '11111111-1111-1111-1111-111111111111'
    expect(ssisPerfListRunsSchema.safeParse({
      connectionId: validGuid,
      folderName: 'ETL',
      projectName: 'SalesDW',
      packageName: 'OrdersLoad.dtsx'
    }).success).toBe(true)

    // Reject unknown keys and bad UUID
    expect(ssisPerfListRunsSchema.safeParse({
      connectionId: 'not-a-uuid',
      folderName: 'ETL',
      projectName: 'SalesDW',
      packageName: 'OrdersLoad.dtsx'
    }).success).toBe(false)
    expect(ssisPerfListRunsSchema.safeParse({
      connectionId: validGuid,
      folderName: 'ETL',
      projectName: 'SalesDW',
      packageName: 'OrdersLoad.dtsx',
      extra: 1
    }).success).toBe(false)

    expect(ssisPerfLoadRunSchema.safeParse({
      connectionId: validGuid,
      executionId: 1042,
      packageId: 'pkg-1'
    }).success).toBe(true)
    expect(ssisPerfLoadRunSchema.safeParse({
      connectionId: validGuid,
      executionId: 0,
      packageId: 'pkg-1'
    }).success).toBe(false)

    expect(ssisExecutionSpanSchema.safeParse({
      spanId: 'n1#1',
      nodeId: 'n1',
      parentNodeId: 'seq1',
      executableName: 'DFT_Orders',
      kind: 'DataFlow',
      status: 'succeeded',
      startedAtMs: 10,
      endedAtMs: 350,
      durationMs: 340,
      iterationIndex: 1,
      rowsProcessed: 50_000,
      rowsPerSec: 147_058.82
    }).success).toBe(true)

    expect(ssisNodePerfStatSchema.safeParse({
      nodeId: 'n1',
      executableName: 'DFT_Orders',
      kind: 'DataFlow',
      status: 'succeeded',
      minStartMs: 10,
      maxEndMs: 350,
      totalDurationMs: 340,
      executionCount: 3,
      rowsProcessed: 150_000,
      rowsPerSec: 441_176.47
    }).success).toBe(true)
  })

  it('forwards coalesce-safe startedAtMs/endedAtMs and BuildOutcome spans through SsisHostExecutionClient', async () => {
    const events: SsisExecutionEvent[] = []
    const mockHost: SsisHostExecutionTransport = {
      supported: true,
      probe: async () => ({
        supported: true,
        arch: 'x64',
        runtime: '.NET Framework 4.8',
        dpapiAvailable: true,
        staReady: true,
        bands: [{ band: '16.0', sqlVersion: '2022', installed: true }]
      }),
      stageSnapshot: async () => ({ stageId: 's1', generation: 1, bytes: 10, sha256: 'abc' }),
      runExecution: async (params, options) => {
        options?.onSent?.(1, 1)
        options?.onEvent?.({
          type: 'execution.started',
          runId: params.runId,
          scope: 'package',
          targetBand: '16.0',
          ssisHostPid: 4242,
          skippedExecutableIds: []
        }, 128)
        options?.onEvent?.({
          type: 'execution.nodeStatus',
          runId: params.runId,
          updates: [{
            executableId: '{T1}',
            refId: 'Package\\SQL_Fast',
            name: 'SQL_Fast',
            status: 'succeeded',
            durationMs: 12,
            startedAtMs: 4,
            endedAtMs: 16
          }, {
            executableId: '{C}',
            status: 'running',
            nodeId: 'child-1\\Package',
            parentNodeId: 'Package\\Call',
            kind: 'Package'
          }]
        }, 128)
        return {
          ok: true,
          status: 'succeeded',
          elapsedMs: 120,
          ssisHostPid: 4242,
          errorCount: 0,
          warningCount: 0,
          droppedEvents: 0,
          skippedExecutableIds: [],
          message: 'Succeeded.',
          spans: [{
            spanId: '{T1}#1',
            nodeId: '{T1}',
            executableId: '{T1}',
            executableName: 'SQL_Fast',
            executablePath: 'Package\\SQL_Fast',
            kind: 'ExecuteSql',
            status: 'succeeded',
            startedAtMs: 4,
            endedAtMs: 16,
            durationMs: 12,
            iterationIndex: 1
          }],
          nodeStats: [{
            nodeId: '{T1}',
            executableId: '{T1}',
            executableName: 'SQL_Fast',
            executablePath: 'Package\\SQL_Fast',
            kind: 'ExecuteSql',
            status: 'succeeded',
            minStartMs: 4,
            maxEndMs: 16,
            totalDurationMs: 12,
            executionCount: 1
          }],
          spansTruncated: false,
          totalSpanCount: 1
        }
      },
      resumeExecution: async ({ runId }) => ({ runId, resumed: true, found: true }),
      stopExecution: async ({ runId }) => ({ runId, stopped: true, found: true }),
      cancel: () => {},
      stop: async () => {}
    }

    const client = new SsisHostExecutionClient({ host: mockHost, onEvent: ev => events.push(ev) })
    const started = await client.start({
      trusted: true,
      packageId: 'pkg-1',
      packageName: 'Fast.dtsx',
      scope: 'package',
      targetBand: '16.0',
      packageXml: '<DTS:Executable />'
    })
    expect(started.supported).toBe(true)

    await vi.waitFor(() => {
      expect(events.some(e => e.type === 'completed')).toBe(true)
    })

    const statusEv = events.find(e => e.type === 'nodeStatus')
    expect(statusEv && statusEv.type === 'nodeStatus' && statusEv.updates[0]?.startedAtMs).toBe(4)
    expect(statusEv && statusEv.type === 'nodeStatus' && statusEv.updates[0]?.endedAtMs).toBe(16)
    expect(statusEv && statusEv.type === 'nodeStatus' && statusEv.updates[1]).toMatchObject({ nodeId: 'child-1\\Package', parentNodeId: 'Package\\Call', kind: 'Package' })

    const completedEv = events.find(e => e.type === 'completed')
    expect(completedEv && completedEv.type === 'completed' && completedEv.spans?.length).toBe(1)
    expect(completedEv && completedEv.type === 'completed' && completedEv.nodeStats?.[0]?.executionCount).toBe(1)
    expect(completedEv && completedEv.type === 'completed' && completedEv.spansTruncated).toBe(false)
    expect(completedEv && completedEv.type === 'completed' && completedEv.totalSpanCount).toBe(1)
  })

  it('enforces SQL-Server-only provider checks and opaque package resolution in main perf handlers', async () => {
    const validGuid = '11111111-1111-1111-1111-111111111111'
    const invokeBackend = vi.fn(async () => ({
      catalogAvailable: true,
      folder: 'ETL',
      project: 'SalesDW',
      package: 'Orders.dtsx',
      runs: [],
      truncated: false,
      asOf: '2026-12-05T10:00:00Z'
    }))

    const deps = {
      session: {
        invokeBackend: invokeBackend as unknown as Parameters<typeof listSsisPerfRuns>[0]['session']['invokeBackend'],
        resolvePackageTarget: () => ({
          packageId: 'pkg-1',
          canonicalRoot: 'C:\\repo',
          canonicalPath: 'C:\\repo\\Orders.dtsx',
          relativePath: 'Orders.dtsx',
          solutionSessionId: 'sess-1',
          projectKey: 'proj-1'
        })
      },
      providerOfConnection: (id: string) => (id === validGuid ? 'bigquery' as const : 'sqlserver' as const)
    }

    await expect(listSsisPerfRuns(deps, {
      connectionId: validGuid,
      folderName: 'ETL',
      projectName: 'SalesDW',
      packageName: 'Orders.dtsx'
    })).rejects.toThrow(/SQL Server connection/i)

    const sqlGuid = '22222222-2222-2222-2222-222222222222'
    await listSsisPerfRuns(deps, {
      connectionId: sqlGuid,
      folderName: 'ETL',
      projectName: 'SalesDW',
      packageName: 'Orders.dtsx'
    })
    expect(invokeBackend).toHaveBeenCalledWith('ssisStudio.perf.listRuns', expect.objectContaining({
      connectionId: sqlGuid,
      folderName: 'ETL'
    }), undefined)

    await loadSsisPerfRun(deps, {
      connectionId: sqlGuid,
      executionId: 1042,
      packageId: 'pkg-1'
    })
    expect(invokeBackend).toHaveBeenCalledWith('ssisStudio.perf.loadRun', expect.objectContaining({
      connectionId: sqlGuid,
      executionId: 1042,
      rootPath: 'C:\\repo',
      packagePath: 'C:\\repo\\Orders.dtsx'
    }), undefined)
  })

  it('computes critical path, parallelism, heat scores, baseline deltas, and local snapshots accurately', () => {
    const crit = computeCriticalPath([
      { spanId: 'init', nodeId: 'Init', parentNodeId: null, startedAtMs: 0, endedAtMs: 40, durationMs: 40 },
      { spanId: 'fast', nodeId: 'Fast', parentNodeId: null, startedAtMs: 40, endedAtMs: 90, durationMs: 50 },
      { spanId: 'slow', nodeId: 'Slow', parentNodeId: null, startedAtMs: 40, endedAtMs: 340, durationMs: 300 },
      { spanId: 'end', nodeId: 'End', parentNodeId: null, startedAtMs: 340, endedAtMs: 400, durationMs: 60 }
    ])
    expect(crit.criticalPathMs).toBe(400)
    expect(crit.criticalNodeIds.has('Init')).toBe(true)
    expect(crit.criticalNodeIds.has('Slow')).toBe(true)
    expect(crit.criticalNodeIds.has('End')).toBe(true)
    expect(crit.criticalNodeIds.has('Fast')).toBe(false)

    expect(computePeakParallelism([
      { spanId: 'a', nodeId: 'A', startedAtMs: 0, endedAtMs: 100, durationMs: 100 },
      { spanId: 'b', nodeId: 'B', startedAtMs: 20, endedAtMs: 120, durationMs: 100 },
      { spanId: 'c', nodeId: 'C', startedAtMs: 50, endedAtMs: 90, durationMs: 40 }
    ])).toBe(3)

    expect(computeBaselineDelta(1420, 1000)).toEqual({
      baselineDurationMs: 1000,
      deltaMs: 420,
      deltaPercent: 42,
      regressionSeverity: 'regression'
    })
    expect(computeBaselineDelta(500, 0).deltaPercent).toBeNull()
    expect(computeHeatScore(800, 1000, 'succeeded', true).heatTier).toBe('critical')
    expect(computeHeatScore(500, 1000, 'succeeded', false).heatTier).toBe('hot')
    expect(computeHeatScore(250, 1000, 'succeeded', false).heatTier).toBe('warm')
    expect(computeHeatScore(50, 1000, 'succeeded', false).heatTier).toBe('cool')

    expect(formatPerfDuration(45)).toBe('45ms')
    expect(formatPerfDuration(1420)).toBe('1.42s')
    expect([9_994, 9_996, 59_949, 59_960].map(formatPerfDuration)).toEqual(['9.99s', '10.0s', '59.9s', '1m 0s'])
    // Every axis has five different labels, the shortest ones too.
    const axis = (max: number) => [0, 0.25, 0.5, 0.75, 1].map(part => formatPerfTick(max * part, max))
    expect(axis(1)).toEqual(['0ms', '0.25ms', '0.5ms', '0.75ms', '1ms'])
    for (const max of [1, 3, 7, 10, 11, 999, 1001, 61_000]) expect(new Set(axis(max)).size, String(max)).toBe(5)
    expect(formatPerfDuration(125_000)).toBe('2m 5s')
    expect(formatRowsPerSec(48_611)).toBe('48.6k/s')
    expect(formatDeltaPercent(42)).toBe('+42% vs avg')
    expect(formatDeltaPercent(-18, true)).toBe('-18%')

    const localSnap = buildLocalPerfSnapshot({
      packageId: 'pkg-1',
      packageName: 'Orders.dtsx',
      runId: 'run-1',
      status: 'succeeded',
      elapsedMs: 500,
      spans: [
        { spanId: 'a#1', nodeId: 'A', executableName: 'DFT_Orders', kind: 'DataFlow', status: 'succeeded', startedAtMs: 0, endedAtMs: 500, durationMs: 500, iterationIndex: 1, rowsProcessed: 25_000, rowsPerSec: 50_000 }
      ],
      nodeStats: [
        { nodeId: 'A', executableName: 'DFT_Orders', kind: 'DataFlow', status: 'succeeded', minStartMs: 0, maxEndMs: 500, totalDurationMs: 500, executionCount: 1, rowsProcessed: 25_000, rowsPerSec: 50_000 }
      ],
      spansTruncated: true,
      totalSpanCount: 2_040
    })
    expect(localSnap.source).toBe('local')
    expect(localSnap.heatMapByNodeId['A']?.heatTier).toBe('critical')
    expect(localSnap.warnings).toEqual(['First 2,000 of 2,040 spans shown. Counts and durations are exact; Peak Parallelism covers only the spans shown.'])

    // Without the host's totals the counts add up only what was seen live, and the note must not call them exact.
    const partial = (spansTruncated: boolean, executionCount: number) => buildLocalPerfSnapshot({
      packageId: 'pkg-1', packageName: 'LongLoop.dtsx', runId: 'run-2', status: 'cancelled', elapsedMs: 500,
      spans: [{ spanId: 'a#1', nodeId: 'A', executableName: 'Init', kind: 'ExpressionTask', status: 'succeeded', startedAtMs: 0, endedAtMs: 1, durationMs: 1, iterationIndex: 1 }],
      nodeStats: [{ nodeId: 'A', executableName: 'Init', kind: 'ExpressionTask', status: 'succeeded', minStartMs: 0, maxEndMs: 1, totalDurationMs: 1, executionCount }],
      spansTruncated, totalSpanCount: 29_215, partialTotals: true
    }).warnings
    expect(partial(true, 1_425)).toEqual([expect.stringMatching(/partial/)])
    expect(partial(false, 12)).toEqual([expect.stringMatching(/partial/)])
    expect(partial(false, 1)).toEqual([])

    // The spans kept of a stopped long run are the first tasks of its loop; the containers around them ended after those.
    const task = (index: number) => ({ spanId: `t#${index}`, nodeId: 'T', parentNodeId: 'LOOP', executableName: 'Init', kind: 'ExpressionTask', status: 'succeeded' as const, startedAtMs: index, endedAtMs: index + 1, durationMs: 1, iterationIndex: index + 1 })
    const stat = (nodeId: string, kind: string, maxEndMs: number, executionCount: number, parentNodeId?: string) => ({ nodeId, ...(parentNodeId ? { parentNodeId } : {}), executableName: nodeId, kind, status: 'cancelled' as const, minStartMs: 0, maxEndMs, totalDurationMs: maxEndMs, executionCount })
    const longRun = buildLocalPerfSnapshot({
      packageId: 'pkg-1', packageName: 'LongLoop.dtsx', runId: 'run-3', status: 'cancelled', elapsedMs: 4_410,
      spans: Array.from({ length: 18 }, (_, index) => task(index)),
      nodeStats: [stat('PKG', 'Package', 4_410, 1), stat('LOOP', 'ForLoop', 4_400, 1, 'PKG'), stat('T', 'ExpressionTask', 4_399, 4_000, 'LOOP'), stat('U', 'ExpressionTask', 4_400, 3_999, 'LOOP')],
      spansTruncated: true, totalSpanCount: 4_002
    })
    expect(longRun.criticalPathMs).toBeGreaterThanOrEqual(4_399)
    expect(longRun.nodeMetrics.filter(node => node.isCriticalPath).map(node => node.nodeId)).toContain('LOOP')
    // U took turns with T, so its first start and last end say nothing about what ran side by side.
    expect(longRun.peakParallelism).toBe(1)

    // Root Package wrapper span delegates criticalPathMs to child blocking chain (never inflated to 100% wall time)
    const pkgCrit = computeCriticalPath([
      { spanId: 'pkg', nodeId: '{PKG}', parentNodeId: null, startedAtMs: 0, endedAtMs: 1000, durationMs: 1000, isContainer: true, isPackageRoot: true },
      { spanId: 'a', nodeId: 'Init', parentNodeId: '{PKG}', startedAtMs: 0, endedAtMs: 100, durationMs: 100 },
      { spanId: 'b', nodeId: 'Fast', parentNodeId: '{PKG}', startedAtMs: 100, endedAtMs: 250, durationMs: 150 },
      { spanId: 'c', nodeId: 'Slow', parentNodeId: '{PKG}', startedAtMs: 100, endedAtMs: 600, durationMs: 500 },
      { spanId: 'd', nodeId: 'End', parentNodeId: '{PKG}', startedAtMs: 800, endedAtMs: 900, durationMs: 100 }
    ])
    expect(pkgCrit.criticalPathMs).toBe(700)
    expect(pkgCrit.criticalNodeIds.has('Slow')).toBe(true)
    expect(pkgCrit.criticalNodeIds.has('Fast')).toBe(false)

    // Local snapshot resolves parentRefId -> canonical GUID nodeId AND divides DF component rowsPerSec by DataFlow task duration (not package duration)
    const dfLocalSnap = buildLocalPerfSnapshot({
      packageId: 'pkg-df',
      packageName: 'Orders.dtsx',
      runId: 'run-df',
      status: 'succeeded',
      elapsedMs: 10_000,
      spans: [
        { spanId: 'seq#1', nodeId: '{SEQ-1}', executableId: '{SEQ-1}', executableName: 'Seq', executablePath: 'Package\\Seq', kind: 'Sequence', status: 'succeeded', startedAtMs: 0, endedAtMs: 2000, durationMs: 2000, iterationIndex: 1 },
        { spanId: 'dft#1', nodeId: '{DFT-1}', parentNodeId: 'Package\\Seq', executableId: '{DFT-1}', executableName: 'DFT_Load', executablePath: 'Package\\Seq\\DFT_Load', kind: 'DataFlow', status: 'succeeded', startedAtMs: 100, endedAtMs: 2100, durationMs: 2000, iterationIndex: 1 }
      ],
      nodeStats: [
        { nodeId: '{SEQ-1}', executableId: '{SEQ-1}', executableName: 'Seq', executablePath: 'Package\\Seq', kind: 'Sequence', status: 'succeeded', minStartMs: 0, maxEndMs: 2000, totalDurationMs: 2000, executionCount: 1 },
        { nodeId: '{DFT-1}', parentNodeId: 'Package\\Seq', executableId: '{DFT-1}', executableName: 'DFT_Load', executablePath: 'Package\\Seq\\DFT_Load', kind: 'DataFlow', status: 'succeeded', minStartMs: 100, maxEndMs: 2100, totalDurationMs: 2000, executionCount: 1 }
      ],
      spansTruncated: false,
      totalSpanCount: 2,
      pathRowCounts: {
        p1: { pathId: 'p1', pathName: 'Src->Dst', sourceName: 'Src_Orders', destName: 'Dst_Orders', rows: 100_000, active: false }
      }
    })
    const dftNode = dfLocalSnap.nodeMetrics.find(m => m.nodeId === '{DFT-1}')
    expect(dftNode?.parentNodeId).toBe('{SEQ-1}')
    const srcComp = dfLocalSnap.nodeMetrics.find(m => m.surface === 'dataFlow' && m.executableName === 'Src_Orders')
    expect(srcComp?.totalDurationMs).toBe(2000)
    expect(srcComp?.rowsPerSec).toBe(50_000)
    expect(srcComp?.dataFlowTaskId).toBe('{DFT-1}')
  })

  it('renders ExecutionTimelineDock with nested containers, parallel bars, critical-path toggle, baseline badges, zero SVG, and click-to-pan', () => {
    const snap = makeSampleSsisDbSnapshot()
    const onSelectNode = vi.fn()
    const host = mount(createElement(ExecutionTimelineDock, {
      snapshot: snap,
      selectedNodeId: 'task-dft',
      heatMapEnabled: true,
      onSelectNode
    }))

    expect(host.querySelectorAll('.ssis-gantt-track-col svg').length).toBe(0)
    expect(host.textContent).toContain('SSISDB #1042')
    expect(host.textContent).toContain('Peak Parallelism: 3x')
    expect(host.textContent).toContain('+42% vs avg')
    expect(host.textContent).toContain('3x')
    expect(host.textContent).toContain('SQL_TruncateStage')

    // Toggle Critical Path Only -> hides non-critical SQL_TruncateStage while keeping DFT_LoadOrders
    const critBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Critical Path'))!
    act(() => { critBtn.click() })
    expect(host.textContent).not.toContain('SQL_TruncateStage')
    expect(host.textContent).toContain('DFT_LoadOrders')

    // Click DFT_LoadOrders row -> pans to node
    const dftBtn = [...host.querySelectorAll('.ssis-gantt-node-btn')].find(b => b.textContent?.includes('DFT_LoadOrders')) as HTMLButtonElement
    act(() => { dftBtn.click() })
    expect(onSelectNode).toHaveBeenCalledWith('task-dft', 'controlFlow', undefined)

    // Verify hierarchy collapse hides nested children
    const rowsBefore = buildTimelineRows(snap, false, new Set())
    expect(rowsBefore.length).toBe(5)
    const rowsCollapsed = buildTimelineRows(snap, false, new Set(['seq-main']))
    expect(rowsCollapsed.length).toBe(1)
  })

  it('labels each mark of a very short run differently, and marks an axis with long labels', () => {
    const axis = (ms: number) => {
      const host = mount(createElement(ExecutionTimelineDock, {
        snapshot: buildLocalPerfSnapshot({
          packageId: 'p', packageName: 'P', runId: 'r', status: 'succeeded', elapsedMs: ms, spansTruncated: false, totalSpanCount: 1,
          spans: [{ spanId: 'a#1', nodeId: 'A', executableName: 'A', kind: 'Task', status: 'succeeded', startedAtMs: 0, endedAtMs: ms, durationMs: ms, iterationIndex: 1 }],
          nodeStats: [{ nodeId: 'A', executableName: 'A', kind: 'Task', status: 'succeeded', minStartMs: 0, maxEndMs: ms, totalDurationMs: ms, executionCount: 1 }]
        }),
        heatMapEnabled: true
      }))
      return { labels: [...host.querySelectorAll('.ssis-gantt-tick')].map(tick => tick.textContent), long: host.querySelector('.ssis-gantt-ruler-track')!.classList.contains('has-long-ticks') }
    }
    expect(axis(1)).toEqual({ labels: ['0ms', '0.25ms', '0.5ms', '0.75ms', '1ms'], long: false })
    // The style sheet leaves out the 75% label sooner on this one, where it would reach the end label.
    const minutes = axis(750_000)
    expect(Math.max(...minutes.labels.map(label => label!.length))).toBeGreaterThan(6)
    expect(minutes.long).toBe(true)
  })

  it('shows the state of an imported run with the icon and color of that state', () => {
    const state = (status: string) => {
      const pill = mount(createElement(ExecutionTimelineDock, { snapshot: { ...makeSampleSsisDbSnapshot(), status, statusLabel: status } })).querySelector('[data-testid="ssis-gantt-status"]')!
      return [pill.className, pill.querySelector('[data-icon]')?.getAttribute('data-icon')]
    }
    expect(['succeeded', 'failed', 'running', 'canceled'].map(state)).toEqual([['ssis-pill ok', 'pass'], ['ssis-pill err', 'error'], ['ssis-pill accent', 'pulse'], ['ssis-pill neutral', 'circle-slash']])
  })

  it('says that the figures of a stopped long run are partial when its totals never arrived', () => {
    const service = new SsisStudioService({ ssisStudio: { onWorkspaceChanged: () => () => {}, onRecentChanged: () => () => {}, onExecutionEvent: () => () => {} } as never } as never)
    const run = { runId: 'run-1', packageId: 'pkg-1' }
    service.applyExecutionEvent({ type: 'started', ...run, packageName: 'LongLoop.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] })
    const step = (index: number, status: 'running' | 'succeeded') => ({ executableId: '{T}', refId: 'Package\\Init', name: 'Init', status, startedAtMs: index, ...(status === 'succeeded' ? { elapsedMs: 1 } : {}) })
    service.applyExecutionEvent({ type: 'nodeStatus', ...run, updates: Array.from({ length: ssisPerfLimits.maxSpans + 5 }, (_, index) => [step(index, 'running'), step(index, 'succeeded')]).flat() })
    expect(service.getSnapshot().perfByPackage['pkg-1']?.spansTruncated).toBe(true)
    service.applyExecutionEvent({ type: 'completed', ...run, status: 'cancelled', elapsedMs: 5_000, errorCount: 0, warningCount: 0, droppedEvents: 0, message: '' })
    const { warnings } = service.getSnapshot().perfByPackage['pkg-1']!
    service.dispose()
    expect(warnings.join(' ')).toMatch(/partial/)
    expect(warnings.join(' ')).not.toMatch(/exact/)
  })

  it('outlines a slow bar in the color the canvas gives it, and only a failed one in red', () => {
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    for (const bar of ['.ssis-gantt-bar:is(.tier-hot, .tier-critical)', '.help-ssis-gantt-bar.is-hot']) {
      const from = css.indexOf(`\n${bar} {`)
      expect(from, bar).toBeGreaterThan(0)
      expect(css.slice(from, css.indexOf('}', from)), bar).toMatch(/(border-color|background): var\(--varia-warningForeground\)/)
    }
  })

  it('lists tasks that started in the same millisecond in run order', () => {
    const task = (nodeId: string, startedAtMs: number, endedAtMs: number, parentNodeId = 'pkg') => ({ nodeId, ...(nodeId === 'pkg' ? {} : { parentNodeId }), executableName: nodeId, kind: nodeId === 'pkg' ? 'Package' : 'Task', status: 'succeeded' as const, startedAtMs, endedAtMs, durationMs: endedAtMs - startedAtMs })
    const names = (tasks: ReturnType<typeof task>[]) => {
      // As the Windows host sends them: runs as they ended, totals by start and id.
      const nodeStats = [...tasks].sort((a, b) => a.startedAtMs - b.startedAtMs || a.nodeId.localeCompare(b.nodeId)).map(({ startedAtMs, endedAtMs, durationMs, ...rest }) => ({ ...rest, minStartMs: startedAtMs, maxEndMs: endedAtMs, totalDurationMs: durationMs, executionCount: 1 }))
      const spans = tasks.map(item => ({ ...item, spanId: `${item.nodeId}#1`, iterationIndex: 1 }))
      return buildTimelineRows(buildLocalPerfSnapshot({ packageId: 'p', packageName: 'P', runId: 'r', status: 'succeeded', elapsedMs: 1, spans, nodeStats, spansTruncated: false, totalSpanCount: spans.length }), false, new Set()).map(row => row.name)
    }
    expect(names([task('Parallel Prep', 0, 0), task('Finalize Tag', 0, 0), task('pkg', 0, 0)])).toEqual(['pkg', 'Parallel Prep', 'Finalize Tag'])
    expect(names([task('Prep', 0, 0), task('Archive', 0, 1), task('pkg', 0, 1)])).toEqual(['pkg', 'Prep', 'Archive'])

    // In a loop the first runs say the order; the last one of a stopped run may end on either task.
    const loop = [task('Init', 0, 0), task('Compute', 0, 1), task('Init', 1, 2)]
    const metrics = [task('pkg', 0, 2), task('Compute', 0, 1), task('Init', 0, 2)].map(({ startedAtMs, endedAtMs, durationMs, ...rest }) => ({ ...rest, minStartMs: startedAtMs, maxEndMs: endedAtMs, totalDurationMs: durationMs, executionCount: 2 }))
    const looped = buildLocalPerfSnapshot({ packageId: 'p', packageName: 'P', runId: 'r', status: 'cancelled', elapsedMs: 2, spans: loop.map((item, index) => ({ ...item, spanId: `${item.nodeId}#${index}`, iterationIndex: index + 1 })), nodeStats: metrics, spansTruncated: false, totalSpanCount: 3 })
    expect(buildTimelineRows(looped, false, new Set()).map(row => row.name)).toEqual(['pkg', 'Init', 'Compute'])
  })

  it('renders RunBar Heat Map pill, Import SSISDB Run button, and ExecutionOutputDock Timeline tab', () => {
    const onToggleHeatMap = vi.fn()
    const onOpenImportSsisDb = vi.fn()
    const onToggleTimeline = vi.fn()
    const snap = makeSampleSsisDbSnapshot()

    const barHost = mount(createElement(RunBar, {
      status: 'succeeded',
      elapsedMs: 4200,
      selectedCount: 0,
      pauseAtStart: false,
      outputOpen: true,
      activeDockTab: 'timeline',
      errorCount: 0,
      warningCount: 0,
      hasPerfMetrics: true,
      heatMapEnabled: true,
      perfImported: true,
      perfSourceLabel: 'SSISDB #1042',
      onToggleHeatMap,
      onOpenImportSsisDb,
      onToggleTimeline,
      onRunPackage: () => {},
      onRunSelected: () => {},
      onTogglePauseAtStart: () => {},
      onStop: () => {},
      onToggleOutput: () => {}
    }))

    const heatBtn = [...barHost.querySelectorAll('button')].find(b => b.textContent?.includes('Heat Map')) as HTMLButtonElement
    expect(heatBtn.textContent).toBe('Heat MapSSISDB #1042')
    expect(heatBtn.disabled).toBe(false)
    expect(heatBtn.getAttribute('aria-pressed')).toBe('true')
    act(() => { heatBtn.click() })
    expect(onToggleHeatMap).toHaveBeenCalledTimes(1)

    const importBtn = [...barHost.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === 'Import SSISDB Run') as HTMLButtonElement
    expect(importBtn).toBeTruthy()
    act(() => { importBtn.click() })
    expect(onOpenImportSsisDb).toHaveBeenCalledTimes(1)

    const timelineBtn = [...barHost.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Timeline') as HTMLButtonElement
    expect(timelineBtn.getAttribute('aria-pressed')).toBe('true')
    act(() => { timelineBtn.click() })
    expect(onToggleTimeline).toHaveBeenCalledTimes(1)

    const dockHost = mount(createElement(ExecutionOutputDock, {
      open: true,
      activeTab: 'timeline',
      status: 'succeeded',
      packageName: 'OrdersLoad.dtsx',
      entries: [],
      errorCount: 0,
      warningCount: 0,
      droppedCount: 0,
      perfSnapshot: snap,
      onClear: () => {},
      onClose: () => {}
    }))
    expect(dockHost.textContent).toContain('SSISDB #1042')
    expect(dockHost.textContent).toContain('DFT_LoadOrders')
  })

  it('handles unconnected empty state and connected SSISDB run import in SsisPerfImportModal', async () => {
    // 1. Unconnected empty state
    const emptyHost = mount(createElement(SsisPerfImportModal, {
      open: true,
      packageId: 'pkg-1',
      packageName: 'OrdersLoad.dtsx',
      connections: [],
      onListCatalog: async () => [],
      onListRuns: async () => ({ catalogAvailable: false, runs: [], truncated: false }),
      onLoadRun: async () => makeSampleSsisDbSnapshot(),
      onImported: () => {},
      onClose: () => {}
    }))
    expect(emptyHost.textContent).toContain('No connected SQL Server instances')

    // 2. Connected server flow: listCatalog -> Fetch Recent Runs -> Import & Overlay Heat Map
    const onListCatalog = vi.fn(async () => [{
      folderId: 1,
      name: 'ETL',
      projects: [{ projectId: 10, name: 'SalesDW', objectVersionLsn: 5, packageCount: 2 }]
    }])
    const onListRuns = vi.fn(async () => ({
      catalogAvailable: true,
      runs: [
        {
          executionId: 1042,
          status: 7,
          statusLabel: 'Succeeded',
          started: '2026-12-05T10:00:00.000Z',
          ended: '2026-12-05T10:00:04.200Z',
          durationMs: 4200,
          errors: 0,
          warnings: 1
        },
        {
          executionId: 1039,
          status: 7,
          statusLabel: 'Succeeded',
          started: '2026-12-05T08:00:00.000Z',
          ended: '2026-12-05T08:00:03.100Z',
          durationMs: 3100,
          errors: 0,
          warnings: 0
        }
      ],
      truncated: false
    }))
    const sampleSnap = makeSampleSsisDbSnapshot()
    const onLoadRun = vi.fn(async () => sampleSnap)
    const onImported = vi.fn()
    const onClose = vi.fn()

    let host!: HTMLDivElement
    await act(async () => {
      host = mount(createElement(SsisPerfImportModal, {
        open: true,
        packageId: 'pkg-1',
        packageName: 'OrdersLoad',
        defaultProjectName: 'SalesDW',
        connections: [{ id: '11111111-1111-1111-1111-111111111111', label: 'SQLPROD01' }],
        onListCatalog,
        onListRuns,
        onLoadRun,
        onImported,
        onClose
      }))
    })

    await vi.waitFor(() => {
      expect(onListCatalog).toHaveBeenCalledWith('11111111-1111-1111-1111-111111111111')
    })

    const fetchBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Fetch Recent Runs')) as HTMLButtonElement
    await vi.waitFor(() => {
      expect(fetchBtn.disabled).toBe(false)
    })
    await act(async () => { fetchBtn.click() })
    expect(onListRuns).toHaveBeenCalledWith({
      connectionId: '11111111-1111-1111-1111-111111111111',
      folderName: 'ETL',
      projectName: 'SalesDW',
      packageName: 'OrdersLoad.dtsx'
    })
    expect(host.textContent).toContain('#1042')
    expect(host.textContent).toContain('#1039')

    // Double-clicking the non-selected #1039 row must import #1039 directly without reading stale selectedExecId (#1042)
    const row1039 = [...host.querySelectorAll('button[role="option"]')].find(b => b.textContent?.includes('#1039')) as HTMLButtonElement
    await act(async () => {
      row1039.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    expect(onLoadRun).toHaveBeenCalledWith({
      connectionId: '11111111-1111-1111-1111-111111111111',
      executionId: 1039,
      packageId: 'pkg-1'
    }, 'SQLPROD01')
    expect(onImported).toHaveBeenCalledWith(sampleSnap)
    expect(onClose).toHaveBeenCalledTimes(1)

    // Escape key on dialog closes modal when not importing (keeps workbench key handling in dispatcher)
    const dialogEl = host.querySelector('[role="dialog"]') as HTMLDivElement
    act(() => {
      dialogEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('prunes perfByPackage and heatMapEnabledByPackage in SsisStudioService.applyWorkspace on solution switch / project unload', async () => {
    let workspaceListener: ((ws: unknown) => void) | undefined
    const fakeApi = {
      ssisStudio: {
        getWorkspace: vi.fn(async () => ({ ok: true as const, value: { kind: 'none' as const, name: '', displayLocation: '', trusted: false, projects: [], platform: 'win32' } })),
        listRecent: vi.fn(async () => ({ ok: true as const, value: [] })),
        listVault: vi.fn(async () => ({ ok: true as const, value: { entries: [] } })),
        onWorkspaceChanged: vi.fn((cb: (ws: unknown) => void) => { workspaceListener = cb; return () => {} }),
        onRecentChanged: vi.fn(() => () => {})
      }
    }
    const service = new SsisStudioService(
      fakeApi as unknown as ConstructorParameters<typeof SsisStudioService>[0],
      new WorkspaceService()
    )
    const snapA = makeSampleSsisDbSnapshot()
    const snapB = { ...makeSampleSsisDbSnapshot(), packageId: 'pkg-2' }
    service.setPerfSnapshot('pkg-1', snapA, true)
    service.setPerfSnapshot('pkg-2', snapB, true)
    expect(Object.keys(service.getSnapshot().perfByPackage)).toEqual(['pkg-1', 'pkg-2'])

    // Emit workspace update where only pkg-1 remains loaded (pkg-2's project was unloaded)
    workspaceListener?.({
      kind: 'solution',
      name: 'Sales',
      displayLocation: 'C:\\repo\\Sales.sln',
      trusted: true,
      platform: 'win32',
      projects: [{
        id: 'proj-1',
        name: 'OrdersDW',
        relativePath: 'OrdersDW\\OrdersDW.dtproj',
        state: 'loaded',
        startup: true,
        packages: [{ id: 'pkg-1', name: 'OrdersLoad.dtsx', relativePath: 'OrdersLoad.dtsx', entryPoint: true }],
        connectionManagers: []
      }]
    })
    expect(Object.keys(service.getSnapshot().perfByPackage)).toEqual(['pkg-1'])
    expect(service.getSnapshot().heatMapEnabledByPackage['pkg-1']).toBe(true)
    expect(service.getSnapshot().heatMapEnabledByPackage['pkg-2']).toBeUndefined()

    // Emit workspaceCleared -> clears both maps completely
    workspaceListener?.({
      kind: 'none',
      name: '',
      displayLocation: '',
      trusted: false,
      platform: 'win32',
      projects: []
    })
    expect(service.getSnapshot().perfByPackage).toEqual({})
    expect(service.getSnapshot().heatMapEnabledByPackage).toEqual({})
    service.dispose()
  })
})

describe('PR 8B — Live-Streaming Execution Performance Heat Map & Gantt Timeline', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('builds live growing spans, accurate peakParallelism, criticalPathMs, heat intensity, and live rowsPerSec via buildLiveLocalPerfSnapshot', () => {
    const t0 = 1_700_000_000_000
    const snap = buildLiveLocalPerfSnapshot({
      packageId: 'pkg-live',
      packageName: 'OrdersLive.dtsx',
      runId: 'run-live-1',
      status: 'running',
      startedAtMs: t0,
      nowMs: t0 + 1800,
      spans: [
        {
          spanId: 'seq-1#1',
          nodeId: 'seq-1',
          executableId: 'seq-1',
          executableName: 'Seq_Extract',
          executablePath: 'Package\\Seq_Extract',
          kind: 'Sequence',
          status: 'running',
          startedAtMs: 0,
          iterationIndex: 1
        },
        {
          spanId: 'sql-prep#1',
          nodeId: 'sql-prep',
          executableId: 'sql-prep',
          executableName: 'SQL_TruncateStage',
          executablePath: 'Package\\Seq_Extract\\SQL_TruncateStage',
          kind: 'ExecuteSql',
          status: 'succeeded',
          startedAtMs: 20,
          endedAtMs: 320,
          durationMs: 300,
          iterationIndex: 1
        },
        {
          spanId: 'dft-orders#1',
          nodeId: 'dft-orders',
          executableId: 'dft-orders',
          executableName: 'DFT_LoadOrders',
          executablePath: 'Package\\Seq_Extract\\DFT_LoadOrders',
          kind: 'DataFlow',
          status: 'running',
          startedAtMs: 320,
          iterationIndex: 1
        },
        {
          spanId: 'scr-audit#1',
          nodeId: 'scr-audit',
          executableId: 'scr-audit',
          executableName: 'SCR_AuditParallel',
          executablePath: 'Package\\Seq_Extract\\SCR_AuditParallel',
          kind: 'ScriptTask',
          status: 'running',
          startedAtMs: 400,
          iterationIndex: 1
        }
      ],
      pathRowCounts: {
        p1: {
          pathId: 'Package\\Seq_Extract\\DFT_LoadOrders.Paths[Src->Dst]',
          pathName: 'Src->Dst',
          sourceName: 'OLEDB_OrdersSrc',
          destName: 'OLEDB_OrdersDst',
          rows: 74_000,
          active: true
        }
      }
    })

    expect(snap.isLive).toBe(true)
    expect(snap.source).toBe('local')
    expect(snap.status).toBe('running')
    expect(snap.statusLabel).toBe('Running')
    expect(snap.totalDurationMs).toBe(1800)
    // Two leaf tasks running concurrently (DFT_LoadOrders + SCR_AuditParallel); parent Sequence excluded from leaf concurrency
    expect(snap.peakParallelism).toBe(2)
    // Critical path: SQL_TruncateStage (300ms) -> DFT_LoadOrders (1480ms) = 1780ms (or Seq_Extract = 1800ms)
    expect(snap.criticalPathMs).toBeGreaterThanOrEqual(1780)

    const dftSpan = snap.spans.find(s => s.nodeId === 'dft-orders')!
    expect(dftSpan.status).toBe('running')
    expect(dftSpan.parentNodeId).toBe('seq-1')
    expect(dftSpan.endedAtMs).toBe(1800)
    expect(dftSpan.durationMs).toBe(1480)
    expect(dftSpan.rowsProcessed).toBe(74_000)
    expect(dftSpan.rowsPerSec).toBe(50_000)

    const dftMetric = snap.nodeMetrics.find(m => m.nodeId === 'dft-orders')!
    expect(dftMetric.heatIntensity).toBeGreaterThan(0)
    expect(dftMetric.heatIntensity).toBeLessThanOrEqual(1)
    expect(dftMetric.rowsPerSec).toBe(50_000)
    expect(snap.heatMapByNodeId['dft-orders']?.rowsPerSec).toBe(50_000)

    // Completed task keeps its exact endedAtMs (does not grow with nowElapsedMs)
    const sqlSpan = snap.spans.find(s => s.nodeId === 'sql-prep')!
    expect(sqlSpan.status).toBe('succeeded')
    expect(sqlSpan.endedAtMs).toBe(320)
    expect(sqlSpan.durationMs).toBe(300)

    // Even on the exact millisecond a second parallel task starts (startedAtMs === nowElapsedMs), live peakParallelism is 2
    const instantParallel = buildLiveLocalPerfSnapshot({
      packageId: 'pkg-par',
      packageName: 'Parallel.dtsx',
      runId: 'run-par',
      status: 'running',
      startedAtMs: t0,
      nowMs: t0 + 360,
      spans: [
        { spanId: 'a#1', nodeId: 'a', executableName: 'DFT_LoadOrders', kind: 'DataFlow', status: 'running', startedAtMs: 280, iterationIndex: 1 },
        { spanId: 'b#1', nodeId: 'b', executableName: 'SCR_AuditParallel', kind: 'ScriptTask', status: 'running', startedAtMs: 360, iterationIndex: 1 }
      ]
    })
    expect(instantParallel.peakParallelism).toBe(2)

    // Verify bounding to ssisPerfLimits.maxSpans (2,000)
    const overflowSpans = Array.from({ length: ssisPerfLimits.maxSpans + 25 }, (_, i) => ({
      spanId: `loop#${i + 1}`,
      nodeId: 'loop-task',
      executableName: 'SQL_LoopItem',
      kind: 'ExecuteSql',
      status: 'succeeded' as const,
      startedAtMs: i * 2,
      endedAtMs: i * 2 + 1,
      durationMs: 1,
      iterationIndex: i + 1
    }))
    const bounded = buildLiveLocalPerfSnapshot({
      packageId: 'pkg-overflow',
      packageName: 'Loop.dtsx',
      runId: 'run-overflow',
      status: 'running',
      startedAtMs: t0,
      nowMs: t0 + 5000,
      spans: overflowSpans
    })
    expect(bounded.spans.length).toBe(ssisPerfLimits.maxSpans)
    expect(bounded.spansTruncated).toBe(true)
    expect(bounded.totalSpanCount).toBe(ssisPerfLimits.maxSpans + 25)
    expect(bounded.warnings[0]).toMatch(/2,000/)
  })

  it('streams live perfByPackage snapshots through SsisStudioService across start, progress batches, loop iterations, and authoritative completion while preserving Heat Map toggle preference', async () => {
    let execListener: ((ev: SsisExecutionEvent) => void) | undefined
    const fakeApi = {
      ssisStudio: {
        getWorkspace: vi.fn(async () => ({
          ok: true as const,
          value: {
            kind: 'solution' as const,
            name: 'Sales',
            displayLocation: 'C:\\repo\\Sales.sln',
            trusted: true,
            platform: 'win32',
            vaultAvailable: false,
            hostState: { supported: true, status: 'standby' as const },
            projects: [{
              id: 'proj-1',
              name: 'OrdersDW',
              relativePath: 'OrdersDW\\OrdersDW.dtproj',
              state: 'loaded' as const,
              startup: true,
              trusted: true,
              packages: [{ id: 'pkg-1', name: 'OrdersLoad.dtsx', relativePath: 'OrdersLoad.dtsx', entryPoint: true }],
              connectionManagers: []
            }]
          }
        })),
        listRecent: vi.fn(async () => ({ ok: true as const, value: [] })),
        listVault: vi.fn(async () => ({ ok: true as const, value: { available: false, entries: [] } })),
        onWorkspaceChanged: vi.fn(() => () => {}),
        onRecentChanged: vi.fn(() => () => {}),
        onExecutionEvent: vi.fn((cb: (ev: SsisExecutionEvent) => void) => { execListener = cb; return () => {} }),
        startExecution: vi.fn(async () => ({
          ok: true as const,
          value: {
            supported: true as const,
            runId: 'run-stream-1',
            packageId: 'pkg-1',
            packageName: 'OrdersLoad.dtsx',
            scope: 'package' as const,
            targetBand: '16.0' as const,
            pauseAtStart: false
          }
        })),
        loadPackageGraph: vi.fn(async () => ({
          ok: true as const,
          value: {
            packageId: 'pkg-1',
            packageName: 'OrdersLoad.dtsx',
            relativePath: 'OrdersLoad.dtsx',
            dtsId: '{PKG-1}',
            refId: 'Package',
            protectionLevel: 'DontSaveSensitive',
            executables: [
              {
                id: '{SEQ-1}',
                dtsId: '{SEQ-1}',
                refId: 'Package\\Seq_Main',
                objectName: 'Seq_Main',
                kind: 'Sequence',
                isContainer: true,
                disabled: false,
                hasDataFlow: false,
                dataFlowComponentCount: 0,
                executables: [
                  {
                    id: '{SQL-1}',
                    dtsId: '{SQL-1}',
                    refId: 'Package\\Seq_Main\\SQL_Init',
                    objectName: 'SQL_Init',
                    kind: 'ExecuteSql',
                    isContainer: false,
                    disabled: false,
                    hasDataFlow: false,
                    dataFlowComponentCount: 0,
                    executables: [],
                    precedenceConstraints: [],
                    eventHandlers: []
                  },
                  {
                    id: '{DFT-1}',
                    dtsId: '{DFT-1}',
                    refId: 'Package\\Seq_Main\\DFT_Orders',
                    objectName: 'DFT_Orders',
                    kind: 'DataFlow',
                    isContainer: false,
                    disabled: false,
                    hasDataFlow: true,
                    dataFlowComponentCount: 2,
                    executables: [],
                    precedenceConstraints: [],
                    eventHandlers: []
                  }
                ],
                precedenceConstraints: [],
                eventHandlers: []
              }
            ],
            precedenceConstraints: [],
            eventHandlers: [],
            layout: { controlFlow: { nodes: {}, annotations: [] }, eventHandlers: {}, dataFlows: {} }
          }
        }))
      }
    }

    const service = new SsisStudioService(
      fakeApi as unknown as ConstructorParameters<typeof SsisStudioService>[0],
      new WorkspaceService()
    )

    // Pre-arm Heat Map BEFORE execution starts
    service.setHeatMapEnabled('pkg-1', true)
    expect(service.getSnapshot().heatMapEnabledByPackage['pkg-1']).toBe(true)

    await service.loadPackageGraph('pkg-1')

    // Start local run -> immediately initializes live perf snapshot and preserves Heat Map toggle
    await service.startLocalExecution({ packageId: 'pkg-1', scope: 'package' }, 'OrdersLoad.dtsx')
    const startSnap = service.getSnapshot().perfByPackage['pkg-1']
    expect(startSnap).toBeDefined()
    expect(startSnap?.isLive).toBe(true)
    expect(startSnap?.source).toBe('local')
    expect(startSnap?.status).toBe('starting')
    expect(service.getSnapshot().heatMapEnabledByPackage['pkg-1']).toBe(true)

    // Emit started + nodeStatus batch 1 (Seq_Main + SQL_Init running)
    execListener?.({
      type: 'started',
      runId: 'run-stream-1',
      packageId: 'pkg-1',
      packageName: 'OrdersLoad.dtsx',
      scope: 'package',
      targetBand: '16.0',
      ssisHostPid: 7777,
      skippedExecutableIds: []
    })
    execListener?.({
      type: 'nodeStatus',
      runId: 'run-stream-1',
      packageId: 'pkg-1',
      updates: [
        { executableId: '{SEQ-1}', refId: 'Package\\Seq_Main', name: 'Seq_Main', status: 'running', startedAtMs: 10 },
        { executableId: '{SQL-1}', refId: 'Package\\Seq_Main\\SQL_Init', name: 'SQL_Init', status: 'running', startedAtMs: 25 }
      ]
    })

    const mid1 = service.getSnapshot().perfByPackage['pkg-1']!
    expect(mid1.isLive).toBe(true)
    expect(mid1.status).toBe('running')
    expect(mid1.spans.length).toBe(2)
    expect(mid1.spans.find(s => s.nodeId === '{SQL-1}')?.parentNodeId).toBe('{SEQ-1}')
    expect(mid1.spans.find(s => s.nodeId === '{SQL-1}')?.status).toBe('running')

    // Emit nodeStatus batch 2 (SQL_Init finishes, DFT_Orders starts, plus a coalesced sub-50ms loop iteration)
    execListener?.({
      type: 'nodeStatus',
      runId: 'run-stream-1',
      packageId: 'pkg-1',
      updates: [
        { executableId: '{SQL-1}', refId: 'Package\\Seq_Main\\SQL_Init', name: 'SQL_Init', status: 'succeeded', startedAtMs: 25, endedAtMs: 185, durationMs: 160 },
        { executableId: '{SQL-1}', refId: 'Package\\Seq_Main\\SQL_Init', name: 'SQL_Init', status: 'succeeded', startedAtMs: 190, endedAtMs: 210, durationMs: 20 },
        { executableId: '{DFT-1}', refId: 'Package\\Seq_Main\\DFT_Orders', name: 'DFT_Orders', status: 'running', startedAtMs: 215 }
      ]
    })
    execListener?.({
      type: 'rowCounts',
      runId: 'run-stream-1',
      packageId: 'pkg-1',
      updates: [
        { pathId: 'p1', pathName: 'Src->Dst', sourceName: 'OLEDB_Src', destName: 'OLEDB_Dst', rows: 45_000, active: true }
      ]
    })

    const mid2 = service.getSnapshot().perfByPackage['pkg-1']!
    expect(mid2.isLive).toBe(true)
    expect(mid2.nodeMetrics.find(m => m.nodeId === '{SQL-1}')?.executionCount).toBe(2)
    expect(mid2.nodeMetrics.find(m => m.nodeId === '{DFT-1}')?.status).toBe('running')
    expect(mid2.totalRowsProcessed).toBe(45_000)

    // Toggle Heat Map OFF mid-run and back ON -> preference stays intact
    service.setHeatMapEnabled('pkg-1', false)
    expect(service.getSnapshot().heatMapEnabledByPackage['pkg-1']).toBe(false)
    service.setHeatMapEnabled('pkg-1', true)
    expect(service.getSnapshot().heatMapEnabledByPackage['pkg-1']).toBe(true)

    // Emit authoritative completed event (BuildOutcome) -> seamlessly transitions isLive: false with exact Varia.SsisHost counts
    execListener?.({
      type: 'completed',
      runId: 'run-stream-1',
      packageId: 'pkg-1',
      status: 'succeeded',
      elapsedMs: 1200,
      errorCount: 0,
      warningCount: 0,
      droppedEvents: 0,
      message: 'Succeeded.',
      spans: [
        { spanId: '{SEQ-1}#1', nodeId: '{SEQ-1}', executableId: '{SEQ-1}', executableName: 'Seq_Main', executablePath: 'Package\\Seq_Main', kind: 'Sequence', status: 'succeeded', startedAtMs: 10, endedAtMs: 1190, durationMs: 1180, iterationIndex: 1 },
        { spanId: '{SQL-1}#1', nodeId: '{SQL-1}', parentNodeId: '{SEQ-1}', executableId: '{SQL-1}', executableName: 'SQL_Init', executablePath: 'Package\\Seq_Main\\SQL_Init', kind: 'ExecuteSql', status: 'succeeded', startedAtMs: 25, endedAtMs: 185, durationMs: 160, iterationIndex: 1 },
        { spanId: '{SQL-1}#2', nodeId: '{SQL-1}', parentNodeId: '{SEQ-1}', executableId: '{SQL-1}', executableName: 'SQL_Init', executablePath: 'Package\\Seq_Main\\SQL_Init', kind: 'ExecuteSql', status: 'succeeded', startedAtMs: 190, endedAtMs: 210, durationMs: 20, iterationIndex: 2 },
        { spanId: '{SQL-1}#3', nodeId: '{SQL-1}', parentNodeId: '{SEQ-1}', executableId: '{SQL-1}', executableName: 'SQL_Init', executablePath: 'Package\\Seq_Main\\SQL_Init', kind: 'ExecuteSql', status: 'succeeded', startedAtMs: 211, endedAtMs: 214, durationMs: 3, iterationIndex: 3 },
        { spanId: '{DFT-1}#1', nodeId: '{DFT-1}', parentNodeId: '{SEQ-1}', executableId: '{DFT-1}', executableName: 'DFT_Orders', executablePath: 'Package\\Seq_Main\\DFT_Orders', kind: 'DataFlow', status: 'succeeded', startedAtMs: 215, endedAtMs: 1180, durationMs: 965, iterationIndex: 1, rowsProcessed: 120_000, rowsPerSec: 124_352.33 }
      ],
      nodeStats: [
        { nodeId: '{SEQ-1}', executableId: '{SEQ-1}', executableName: 'Seq_Main', executablePath: 'Package\\Seq_Main', kind: 'Sequence', status: 'succeeded', minStartMs: 10, maxEndMs: 1190, totalDurationMs: 1180, executionCount: 1 },
        { nodeId: '{SQL-1}', parentNodeId: '{SEQ-1}', executableId: '{SQL-1}', executableName: 'SQL_Init', executablePath: 'Package\\Seq_Main\\SQL_Init', kind: 'ExecuteSql', status: 'succeeded', minStartMs: 25, maxEndMs: 214, totalDurationMs: 183, executionCount: 3 },
        { nodeId: '{DFT-1}', parentNodeId: '{SEQ-1}', executableId: '{DFT-1}', executableName: 'DFT_Orders', executablePath: 'Package\\Seq_Main\\DFT_Orders', kind: 'DataFlow', status: 'succeeded', minStartMs: 215, maxEndMs: 1180, totalDurationMs: 965, executionCount: 1, rowsProcessed: 120_000, rowsPerSec: 124_352.33 }
      ],
      spansTruncated: false,
      totalSpanCount: 5
    })

    const finalSnap = service.getSnapshot().perfByPackage['pkg-1']!
    expect(finalSnap.isLive).toBe(false)
    expect(finalSnap.status).toBe('succeeded')
    expect(finalSnap.totalDurationMs).toBe(1200)
    // Authoritative sub-50ms 3rd iteration from BuildOutcome preserved
    expect(finalSnap.nodeMetrics.find(m => m.nodeId === '{SQL-1}')?.executionCount).toBe(3)
    expect(finalSnap.totalRowsProcessed).toBe(120_000)
    expect(service.getSnapshot().heatMapEnabledByPackage['pkg-1']).toBe(true)

    // Verify fallback completion (e.g., cancelled run with no BuildOutcome spans) cleanly settles isLive -> false
    execListener?.({
      type: 'started',
      runId: 'run-cancel-2',
      packageId: 'pkg-1',
      packageName: 'OrdersLoad.dtsx',
      scope: 'package',
      targetBand: '16.0',
      ssisHostPid: 7778,
      skippedExecutableIds: []
    })
    execListener?.({
      type: 'nodeStatus',
      runId: 'run-cancel-2',
      packageId: 'pkg-1',
      updates: [
        { executableId: '{DFT-1}', refId: 'Package\\Seq_Main\\DFT_Orders', name: 'DFT_Orders', status: 'running', startedAtMs: 50 }
      ]
    })
    expect(service.getSnapshot().perfByPackage['pkg-1']?.isLive).toBe(true)
    execListener?.({
      type: 'completed',
      runId: 'run-cancel-2',
      packageId: 'pkg-1',
      status: 'cancelled',
      elapsedMs: 420,
      errorCount: 0,
      warningCount: 0,
      droppedEvents: 0,
      message: 'Canceled by user.'
    })
    const cancelledSnap = service.getSnapshot().perfByPackage['pkg-1']!
    expect(cancelledSnap.isLive).toBe(false)
    expect(cancelledSnap.status).toBe('cancelled')
    expect(cancelledSnap.spans.length).toBe(1)
    expect(cancelledSnap.spans[0]?.status).toBe('cancelled')
    expect(cancelledSnap.spans[0]?.endedAtMs).toBe(420)

    service.dispose()
  })

  it('allows RunBar Heat Map toggle before, during, and after execution, and a run adds nothing to its button', () => {
    const onToggleHeatMap = vi.fn()

    // 1. Before any run (hasPerfMetrics: false) -> button is enabled and toggleable
    const preHost = mount(createElement(RunBar, {
      status: 'idle',
      selectedCount: 0,
      pauseAtStart: false,
      outputOpen: false,
      errorCount: 0,
      warningCount: 0,
      hasPerfMetrics: false,
      heatMapEnabled: false,
      onToggleHeatMap,
      onRunPackage: () => {},
      onRunSelected: () => {},
      onTogglePauseAtStart: () => {},
      onStop: () => {},
      onToggleOutput: () => {}
    }))
    const preBtn = [...preHost.querySelectorAll('button')].find(b => b.textContent?.includes('Heat Map')) as HTMLButtonElement
    expect(preBtn.disabled).toBe(false)
    expect(preBtn.getAttribute('aria-pressed')).toBe('false')
    act(() => { preBtn.click() })
    expect(onToggleHeatMap).toHaveBeenCalledTimes(1)

    // 2. During a live run -> remains toggleable; the label stays the same, as a longer one would fold the buttons after it
    const liveHost = mount(createElement(RunBar, {
      status: 'running',
      startedAtMs: Date.now() - 1000,
      selectedCount: 0,
      pauseAtStart: false,
      outputOpen: true,
      activeDockTab: 'timeline',
      errorCount: 0,
      warningCount: 0,
      hasPerfMetrics: true,
      heatMapEnabled: true,
      perfSourceLabel: 'Live',
      onToggleHeatMap,
      onRunPackage: () => {},
      onRunSelected: () => {},
      onTogglePauseAtStart: () => {},
      onStop: () => {},
      onToggleOutput: () => {}
    }))
    const liveBtn = [...liveHost.querySelectorAll('button')].find(b => b.textContent?.includes('Heat Map')) as HTMLButtonElement
    expect(liveBtn.disabled).toBe(false)
    expect(liveBtn.getAttribute('aria-pressed')).toBe('true')
    expect(liveBtn.textContent).toBe(preBtn.textContent)
    expect(liveBtn.title).toContain('Live')
    act(() => { liveBtn.click() })
    expect(onToggleHeatMap).toHaveBeenCalledTimes(2)
  })

  it('renders live running bars in ExecutionTimelineDock, smoothly ticks bar widths, and cleans up timer on completion and unmount', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-05T12:00:00.000Z'))

    const t0 = Date.now() - 1000
    const liveSnap = buildLiveLocalPerfSnapshot({
      packageId: 'pkg-live',
      packageName: 'OrdersLive.dtsx',
      runId: 'run-tick-1',
      status: 'running',
      startedAtMs: t0,
      nowMs: t0 + 1000,
      spans: [
        {
          spanId: 'done#1',
          nodeId: 'task-done',
          executableName: 'SQL_Prepare',
          kind: 'ExecuteSql',
          status: 'succeeded',
          startedAtMs: 0,
          endedAtMs: 400,
          durationMs: 400,
          iterationIndex: 1
        },
        {
          spanId: 'active#1',
          nodeId: 'task-active',
          executableName: 'DFT_StreamingLoad',
          kind: 'DataFlow',
          status: 'running',
          startedAtMs: 400,
          iterationIndex: 1
        }
      ]
    })

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)
    containers.push(host)

    act(() => {
      root.render(createElement(ExecutionTimelineDock, {
        snapshot: liveSnap,
        heatMapEnabled: true
      }))
    })

    // Zero inline SVG in track, Live badge visible, running bar distinctly styled
    expect(host.querySelectorAll('.ssis-gantt-track-col svg').length).toBe(0)
    const status = () => host.querySelector('[data-testid="ssis-gantt-status"]')!
    expect(status().textContent).toBe('Running')
    expect(status().querySelector('[data-icon="loading"]')).not.toBeNull()
    const runningBar = host.querySelector('.ssis-gantt-bar.is-running') as HTMLButtonElement
    expect(runningBar).toBeTruthy()
    expect(runningBar.getAttribute('data-span-status')).toBe('running')
    const initialWidthPct = parseFloat(runningBar.style.width)
    // Running span starts at 400ms of 1000ms -> 60% width
    expect(initialWidthPct).toBeCloseTo(60, 1)
    expect(host.textContent).toContain('Total: 1.00s')

    // Advance 500ms -> running bar grows to (600 + 500) / 1500 = 73.33% and Total ticks to 1.50s
    act(() => {
      vi.advanceTimersByTime(500)
    })
    const grownWidthPct = parseFloat((host.querySelector('.ssis-gantt-bar.is-running') as HTMLButtonElement).style.width)
    expect(grownWidthPct).toBeGreaterThan(initialWidthPct + 10)
    expect(host.textContent).toContain('Total: 1.50s')
    // What a narrow bar leaves out is in the tooltips of the state and the total.
    expect(status().getAttribute('title')).toContain('Total: 1.50s\nCritical Path: 1.50s (100%)\nPeak Parallelism: 1x')
    expect(host.querySelector('.ssis-gantt-kpi')!.getAttribute('title')).toContain('Critical Path: 1.50s (100%)')

    // A run that is paused at its start counts the wait too, as the Run Bar does, also from before the Timeline opened.
    const paused = buildLiveLocalPerfSnapshot({ packageId: 'pkg-live', packageName: 'OrdersLive.dtsx', runId: 'run-paused', status: 'paused', startedAtMs: Date.now() - 30, spans: [] })
    act(() => { vi.advanceTimersByTime(1000) })
    act(() => { root.render(createElement(ExecutionTimelineDock, { key: 'opened later', snapshot: paused })) })
    expect(status().textContent).toBe('Paused')
    expect(host.textContent).toContain('Total: 1.03s')
    act(() => { vi.advanceTimersByTime(2500) })
    expect(host.textContent).toContain('Total: 3.53s')

    // Transition snapshot.isLive -> false -> Live badge gone, running class gone, interval cleaned up
    const finalSnap = buildLocalPerfSnapshot({
      packageId: 'pkg-live',
      packageName: 'OrdersLive.dtsx',
      runId: 'run-tick-1',
      status: 'succeeded',
      elapsedMs: 1500,
      spans: [
        { spanId: 'done#1', nodeId: 'task-done', executableName: 'SQL_Prepare', kind: 'ExecuteSql', status: 'succeeded', startedAtMs: 0, endedAtMs: 400, durationMs: 400, iterationIndex: 1 },
        { spanId: 'active#1', nodeId: 'task-active', executableName: 'DFT_StreamingLoad', kind: 'DataFlow', status: 'succeeded', startedAtMs: 400, endedAtMs: 1500, durationMs: 1100, iterationIndex: 1 }
      ],
      nodeStats: [
        { nodeId: 'task-done', executableName: 'SQL_Prepare', kind: 'ExecuteSql', status: 'succeeded', minStartMs: 0, maxEndMs: 400, totalDurationMs: 400, executionCount: 1 },
        { nodeId: 'task-active', executableName: 'DFT_StreamingLoad', kind: 'DataFlow', status: 'succeeded', minStartMs: 400, maxEndMs: 1500, totalDurationMs: 1100, executionCount: 1 }
      ],
      spansTruncated: false,
      totalSpanCount: 2
    })
    act(() => {
      root.render(createElement(ExecutionTimelineDock, {
        snapshot: finalSnap,
        heatMapEnabled: true
      }))
    })
    expect(status().textContent).toBe('Succeeded')
    expect(status().querySelector('[data-icon="loading"]')).toBeNull()
    expect(host.querySelector('.ssis-gantt-bar.is-running')).toBeNull()
    expect(vi.getTimerCount()).toBe(0)

    // Re-render live snapshot and unmount directly -> interval cleaned up cleanly on unmount
    act(() => {
      root.render(createElement(ExecutionTimelineDock, {
        snapshot: liveSnap,
        heatMapEnabled: true
      }))
    })
    expect(vi.getTimerCount()).toBe(1)
    act(() => { root.unmount() })
    roots.pop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('closes prior open spans when a task reports running again, keeping live duration <= elapsed and peak parallelism at 1 (UI-016)', () => {
    vi.useFakeTimers()
    const t0 = new Date('2026-12-28T00:00:00.000Z').getTime()
    vi.setSystemTime(t0)

    const reducer = new SsisExecutionEventReducer({
      isWorkspaceEverOpened: () => false,
      trackLocalLongRun: () => {},
      releaseLocalLongRun: () => {}
    })
    const run = { runId: 'run-loop-1', packageId: 'pkg-loop' }
    let snap = reducer.reduceExecutionEventBatch(initialSsisStudioSnapshot(), [
      { type: 'started', ...run, packageName: 'LongLoop.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] }
    ])

    // Coalesced loop flushes: running, running, running (without intermediate succeeded)
    vi.setSystemTime(t0 + 600)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...run,
        updates: [
          { executableId: '{SCORE}', refId: 'Package\\Compute Score', name: 'Compute Score', status: 'running', startedAtMs: 100 },
          { executableId: '{SCORE}', refId: 'Package\\Compute Score', name: 'Compute Score', status: 'running', startedAtMs: 250 },
          { executableId: '{SCORE}', refId: 'Package\\Compute Score', name: 'Compute Score', status: 'running', startedAtMs: 400 }
        ]
      }
    ])

    const midPerf = snap.perfByPackage['pkg-loop']!
    const midMetric = midPerf.nodeMetrics.find(m => m.nodeId === '{SCORE}')!
    expect(midPerf.totalDurationMs).toBe(600)
    expect(midPerf.peakParallelism).toBe(1)
    expect(midMetric.executionCount).toBe(3)
    expect(midMetric.totalDurationMs).toBe(500)
    expect(midMetric.totalDurationMs).toBeLessThanOrEqual(midPerf.totalDurationMs)
    expect(midPerf.spans.filter(s => s.status === 'running')).toHaveLength(1)
    expect(midPerf.heatMapByNodeId['{SCORE}']?.durationMs).toBe(500)
    expect(midPerf.heatMapByNodeId['{SCORE}']?.durationMs).toBeLessThanOrEqual(midPerf.totalDurationMs)

    // Output group durations read the same live snapshot and stay within elapsed time
    const { groups } = buildExecutionOutputGroups({
      entries: [{ seq: 1, timestamp: new Date(t0 + 100).toISOString(), level: 'info', source: 'Compute Score', message: 'Started' }],
      filter: 'all',
      search: '',
      status: 'running',
      packageName: 'LongLoop.dtsx',
      nodeStatuses: snap.executionsByPackage['pkg-loop']?.nodeStatuses,
      perfSnapshot: midPerf
    })
    expect(groups[0]?.durationMs).toBe(500)
    expect(groups[0]?.durationMs).toBeLessThanOrEqual(midPerf.totalDurationMs)

    // Final succeeded settles the single remaining open span
    vi.setSystemTime(t0 + 700)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...run,
        updates: [
          { executableId: '{SCORE}', refId: 'Package\\Compute Score', name: 'Compute Score', status: 'succeeded', startedAtMs: 400, endedAtMs: 450, durationMs: 50 }
        ]
      }
    ])

    const settledPerf = snap.perfByPackage['pkg-loop']!
    const settledMetric = settledPerf.nodeMetrics.find(m => m.nodeId === '{SCORE}')!
    expect(settledPerf.peakParallelism).toBe(1)
    expect(settledMetric.executionCount).toBe(3)
    expect(settledMetric.totalDurationMs).toBe(350)
    expect(settledMetric.totalDurationMs).toBeLessThanOrEqual(settledPerf.totalDurationMs)
    expect(settledPerf.spans.every(s => s.status === 'succeeded')).toBe(true)
    expect(reducer.livePerfRunsByPackage.get('pkg-loop')?.activeByNodeKey.get('{score}')).toHaveLength(0)
  })

  it('bounds nested serial loop durations, peak parallelism, and active span stacks across the 2,000-span cap and fallback Stop', () => {
    vi.useFakeTimers()
    const t0 = new Date('2026-12-28T00:00:00.000Z').getTime()
    vi.setSystemTime(t0)

    const reducer = new SsisExecutionEventReducer({
      isWorkspaceEverOpened: () => false,
      trackLocalLongRun: () => {},
      releaseLocalLongRun: () => {}
    })
    reducer.packageNodeMetaByPackage.set('pkg-nested', indexPackageExecutablesMeta([
      {
        id: '{OUTER}',
        dtsId: '{OUTER}',
        refId: 'Package\\Outer Loop',
        objectName: 'Outer Loop',
        creationName: 'STOCK:FORLOOP',
        kind: 'ForLoop',
        isContainer: true,
        disabled: false,
        delayValidation: false,
        hasDataFlow: false,
        dataFlowComponentCount: 0,
        propertyExpressions: [],
        executables: [
          {
            id: '{STORE}',
            dtsId: '{STORE}',
            refId: 'Package\\Outer Loop\\Every Store',
            objectName: 'Every Store',
            creationName: 'STOCK:FORLOOP',
            kind: 'ForLoop',
            isContainer: true,
            disabled: false,
            delayValidation: false,
            hasDataFlow: false,
            dataFlowComponentCount: 0,
            propertyExpressions: [],
            executables: [
              {
                id: '{SCORE}',
                dtsId: '{SCORE}',
                refId: 'Package\\Outer Loop\\Every Store\\Compute Score',
                objectName: 'Compute Score',
                creationName: 'Microsoft.ExpressionTask',
                kind: 'ExpressionTask',
                isContainer: false,
                disabled: false,
                delayValidation: false,
                hasDataFlow: false,
                dataFlowComponentCount: 0,
                propertyExpressions: [],
                executables: [],
                precedenceConstraints: [],
                eventHandlers: []
              }
            ],
            precedenceConstraints: [],
            eventHandlers: []
          }
        ],
        precedenceConstraints: [],
        eventHandlers: []
      }
    ]))

    const run = { runId: 'run-nested', packageId: 'pkg-nested' }
    let snap = reducer.reduceExecutionEventBatch(initialSsisStudioSnapshot(), [
      { type: 'started', ...run, packageName: 'LongLoop.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] }
    ])

    // Simulate 8.4s of nested serial loops where runner coalescing emits repeated running statuses past maxSpans (2,000)
    const updates: Extract<SsisExecutionEvent, { readonly type: 'nodeStatus' }>['updates'][number][] = [
      { executableId: '{OUTER}', refId: 'Package\\Outer Loop', name: 'Outer Loop', status: 'running', startedAtMs: 1 },
      { executableId: '{STORE}', refId: 'Package\\Outer Loop\\Every Store', name: 'Every Store', status: 'running', startedAtMs: 5 }
    ]
    for (let i = 0; i < ssisPerfLimits.maxSpans + 50; i++) {
      const ts = 10 + i * 4
      if (i === 700) {
        updates.push({ executableId: '{STORE}', refId: 'Package\\Outer Loop\\Every Store', name: 'Every Store', status: 'running', startedAtMs: ts })
      } else if (i === 1400) {
        updates.push({ executableId: '{STORE}', refId: 'Package\\Outer Loop\\Every Store', name: 'Every Store', status: 'running', startedAtMs: ts })
      }
      updates.push({ executableId: '{SCORE}', refId: 'Package\\Outer Loop\\Every Store\\Compute Score', name: 'Compute Score', status: 'running', startedAtMs: ts })
    }

    vi.setSystemTime(t0 + 8400)
    snap = reducer.reduceExecutionEventBatch(snap, [{ type: 'nodeStatus', ...run, updates }])

    const live = snap.perfByPackage['pkg-nested']!
    const storeMetric = live.nodeMetrics.find(m => m.nodeId === '{STORE}')!
    const scoreMetric = live.nodeMetrics.find(m => m.nodeId === '{SCORE}')!
    expect(live.spansTruncated).toBe(true)
    expect(live.spans).toHaveLength(ssisPerfLimits.maxSpans)
    expect(live.peakParallelism).toBe(1)
    expect(storeMetric.executionCount).toBe(3)
    expect(storeMetric.totalDurationMs).toBeLessThanOrEqual(live.totalDurationMs)
    expect(scoreMetric.totalDurationMs).toBeLessThanOrEqual(live.totalDurationMs)
    expect(live.heatMapByNodeId['{STORE}']?.durationMs).toBeLessThanOrEqual(live.totalDurationMs)
    expect(live.heatMapByNodeId['{SCORE}']?.durationMs).toBeLessThanOrEqual(live.totalDurationMs)
    expect(reducer.livePerfRunsByPackage.get('pkg-nested')?.activeByNodeKey.get('{score}')).toHaveLength(1)
    expect(reducer.livePerfRunsByPackage.get('pkg-nested')?.activeByNodeKey.get('{store}')).toHaveLength(1)

    // Fallback Stop (completed without host spans) also stays within elapsed time with peak parallelism 1
    snap = reducer.reduceExecutionEventBatch(snap, [
      { type: 'completed', ...run, status: 'cancelled', elapsedMs: 8500, errorCount: 0, warningCount: 0, droppedEvents: 0, message: 'Canceled.' }
    ])
    const stopped = snap.perfByPackage['pkg-nested']!
    expect(stopped.peakParallelism).toBe(1)
    expect(stopped.nodeMetrics.find(m => m.nodeId === '{STORE}')!.totalDurationMs).toBeLessThanOrEqual(8500)
    expect(stopped.nodeMetrics.find(m => m.nodeId === '{SCORE}')!.totalDurationMs).toBeLessThanOrEqual(8500)
  })

  it('keeps ExecutionTimelineDock live tick duration <= elapsed and peak parallelism 1x on a looped run', () => {
    vi.useFakeTimers()
    const t0 = new Date('2026-12-28T00:00:00.000Z').getTime()
    vi.setSystemTime(t0)

    const reducer = new SsisExecutionEventReducer({
      isWorkspaceEverOpened: () => false,
      trackLocalLongRun: () => {},
      releaseLocalLongRun: () => {}
    })
    const run = { runId: 'run-tick-loop', packageId: 'pkg-tick-loop' }
    let snap = reducer.reduceExecutionEventBatch(initialSsisStudioSnapshot(), [
      { type: 'started', ...run, packageName: 'LongLoop.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] }
    ])
    vi.setSystemTime(t0 + 600)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...run,
        updates: [
          { executableId: '{SCORE}', name: 'Compute Score', status: 'running', startedAtMs: 100 },
          { executableId: '{SCORE}', name: 'Compute Score', status: 'running', startedAtMs: 250 },
          { executableId: '{SCORE}', name: 'Compute Score', status: 'running', startedAtMs: 400 }
        ]
      }
    ])

    const host = mount(createElement(ExecutionTimelineDock, {
      snapshot: snap.perfByPackage['pkg-tick-loop']!,
      heatMapEnabled: true
    }))
    expect(host.textContent).toContain('Peak Parallelism: 1x')
    expect(host.textContent).toContain('Total: 600ms')
    expect(host.querySelector('.ssis-gantt-dur')?.textContent).toBe('500ms')

    // Advance 400ms -> only the 1 open span ticks (+400ms), never multiplied by prior closed iterations
    act(() => { vi.advanceTimersByTime(400) })
    expect(host.textContent).toContain('Total: 1.00s')
    expect(host.querySelector('.ssis-gantt-dur')?.textContent).toBe('900ms')
  })

  it('keeps multi-task serial loops at peak parallelism 1x with accurate bottleneck heat when batcher preserves coalesced closures', () => {
    vi.useFakeTimers()
    const t0 = new Date('2026-12-28T00:00:00.000Z').getTime()
    vi.setSystemTime(t0)

    const reducer = new SsisExecutionEventReducer({
      isWorkspaceEverOpened: () => false,
      trackLocalLongRun: () => {},
      releaseLocalLongRun: () => {}
    })
    const run = { runId: 'run-ab', packageId: 'pkg-ab' }
    let snap = reducer.reduceExecutionEventBatch(initialSsisStudioSnapshot(), [
      { type: 'started', ...run, packageName: 'SerialAB.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] }
    ])

    // Flush 1 at 50ms: Task B finished [15..45], Task A started at 45
    vi.setSystemTime(t0 + 50)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...run,
        updates: [
          { executableId: '{B}', name: 'Task B', status: 'succeeded', startedAtMs: 15, endedAtMs: 45, durationMs: 30 },
          { executableId: '{A}', name: 'Task A', status: 'running', startedAtMs: 45 }
        ]
      }
    ])

    // Flush 2 at 100ms: batcher emits A's overwritten closure [45..60] before A's new running (90), plus B [60..90]
    vi.setSystemTime(t0 + 100)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...run,
        updates: [
          { executableId: '{A}', name: 'Task A', status: 'succeeded', startedAtMs: 45, endedAtMs: 60, durationMs: 15 },
          { executableId: '{A}', name: 'Task A', status: 'running', startedAtMs: 90 },
          { executableId: '{B}', name: 'Task B', status: 'succeeded', startedAtMs: 60, endedAtMs: 90, durationMs: 30 }
        ]
      }
    ])

    const perf = snap.perfByPackage['pkg-ab']!
    const metricA = perf.nodeMetrics.find(m => m.nodeId === '{A}')!
    const metricB = perf.nodeMetrics.find(m => m.nodeId === '{B}')!
    expect(perf.peakParallelism).toBe(1)
    expect(metricA.totalDurationMs).toBe(25)
    expect(metricB.totalDurationMs).toBe(60)
    expect(metricB.heatIntensity).toBeGreaterThan(metricA.heatIntensity)
  })

  it('deduplicates repeated terminal updates, rejects stale updates while running or after close, preserves clock-skew starts, and bounds durationMs', () => {
    vi.useFakeTimers()
    const t0 = new Date('2026-12-28T00:00:00.000Z').getTime()
    vi.setSystemTime(t0)

    const reducer = new SsisExecutionEventReducer({
      isWorkspaceEverOpened: () => false,
      trackLocalLongRun: () => {},
      releaseLocalLongRun: () => {}
    })
    const run = { runId: 'run-ooo', packageId: 'pkg-ooo' }
    let snap = reducer.reduceExecutionEventBatch(initialSsisStudioSnapshot(), [
      { type: 'started', ...run, packageName: 'LoopEdge.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] }
    ])

    // 1. Duplicate/stale running + stale terminals (including same-ms boundary [100..200] and start+duration-only [100 + 50])
    //    while iter 2 is running at 200 keep iter 2 active and nodeStatus running
    vi.setSystemTime(t0 + 500)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...run,
        updates: [
          { executableId: '{T}', name: 'Task', status: 'running', startedAtMs: 100 },
          { executableId: '{T}', name: 'Task', status: 'running', startedAtMs: 100 }, // duplicate
          { executableId: '{T}', name: 'Task', status: 'running', startedAtMs: 200 }, // closes #1 [100..200], opens #2
          { executableId: '{T}', name: 'Task', status: 'running', startedAtMs: 150 }, // stale running -> ignored
          { executableId: '{T}', name: 'Task', status: 'succeeded', startedAtMs: 120, endedAtMs: 160, durationMs: 40 }, // stale terminal -> ignored
          { executableId: '{T}', name: 'Task', status: 'succeeded', startedAtMs: 100, endedAtMs: 200, durationMs: 100 }, // same-ms boundary stale terminal -> ignored
          { executableId: '{T}', name: 'Task', status: 'succeeded', startedAtMs: 100, durationMs: 50 } // start+dur-only stale terminal -> ignored
        ]
      }
    ])
    expect(snap.executionsByPackage['pkg-ooo']?.nodeStatuses['{T}']).toBe('running')
    expect(reducer.livePerfRunsByPackage.get('pkg-ooo')?.activeByNodeKey.get('{t}')).toHaveLength(1)

    // 2. Iter 2 finishes cleanly (200..240, inflated durationMs: 500 capped to 40), followed by:
    //    - duplicate terminal for same invocation (e.g. OnTaskFailed + OnPostExecute -> updated in place)
    //    - stale post-pop running (50), stale post-pop terminal (120..160), and start+dur-only stale post-pop terminal (100 + 30) -> all ignored
    //    - empty-stack terminal with start+dur only (250 + 30 -> 250..280)
    //    - timestamp-less failure with stale start (100) -> 0ms point at nowRelMs (500..500), no overlap
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...run,
        updates: [
          { executableId: '{T}', name: 'Task', status: 'failed', startedAtMs: 200, endedAtMs: 240, durationMs: 500 },
          { executableId: '{T}', name: 'Task', status: 'failed', startedAtMs: 200, endedAtMs: 242, durationMs: 42 },
          { executableId: '{T}', name: 'Task', status: 'running', startedAtMs: 50 },
          { executableId: '{T}', name: 'Task', status: 'succeeded', startedAtMs: 120, endedAtMs: 160, durationMs: 40 },
          { executableId: '{T}', name: 'Task', status: 'succeeded', startedAtMs: 100, durationMs: 30 },
          { executableId: '{T}', name: 'Task', status: 'succeeded', startedAtMs: 250, durationMs: 30 },
          { executableId: '{T}', name: 'Task', status: 'failed', startedAtMs: 100 }
        ]
      }
    ])
    expect(snap.executionsByPackage['pkg-ooo']?.nodeStatuses['{T}']).toBe('failed')

    const perf = snap.perfByPackage['pkg-ooo']!
    const metric = perf.nodeMetrics.find(m => m.nodeId === '{T}')!
    expect(perf.peakParallelism).toBe(1)
    expect(metric.executionCount).toBe(4)
    expect(metric.totalDurationMs).toBe(172)
    expect(metric.totalDurationMs).toBeLessThanOrEqual(perf.totalDurationMs)
    expect(perf.spans.map(s => [s.startedAtMs, s.endedAtMs, s.durationMs])).toEqual([
      [100, 200, 100],
      [200, 242, 42],
      [250, 280, 30],
      [500, 500, 0]
    ])

    // 3. Genuine 0ms completion at boundary [200..200], skipped closing a lingering open span,
    //    startup clock skew preserving valid duration, and inverted timestamps capped to 0ms
    vi.setSystemTime(t0 + 200)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...run,
        updates: [
          { executableId: '{Z}', name: 'ZeroMs', status: 'running', startedAtMs: 100 },
          { executableId: '{Z}', name: 'ZeroMs', status: 'running', startedAtMs: 200 },
          { executableId: '{Z}', name: 'ZeroMs', status: 'succeeded', startedAtMs: 200, endedAtMs: 200, durationMs: 0 },
          { executableId: '{SK}', name: 'SkippedAfterRun', status: 'running', startedAtMs: 150 },
          { executableId: '{SK}', name: 'SkippedAfterRun', status: 'skipped' },
          { executableId: '{S}', name: 'Skewed', status: 'succeeded', startedAtMs: 100, endedAtMs: 120, durationMs: 20 },
          { executableId: '{S}', name: 'Skewed', status: 'running' },
          { executableId: '{S}', name: 'Skewed', status: 'succeeded', startedAtMs: 150, endedAtMs: 170, durationMs: 20 },
          { executableId: '{INV}', name: 'Inverted', status: 'succeeded', startedAtMs: 100, endedAtMs: 50, durationMs: 20 }
        ]
      }
    ])
    const skewPerf = snap.perfByPackage['pkg-ooo']!
    expect(skewPerf.spans.filter(s => s.nodeId === '{Z}').map(s => [s.startedAtMs, s.endedAtMs, s.durationMs, s.status])).toEqual([
      [100, 200, 100, 'succeeded'],
      [200, 200, 0, 'succeeded']
    ])
    expect(reducer.livePerfRunsByPackage.get('pkg-ooo')?.activeByNodeKey.get('{z}')).toHaveLength(0)
    expect(reducer.livePerfRunsByPackage.get('pkg-ooo')?.activeByNodeKey.get('{sk}')).toHaveLength(0)
    expect(skewPerf.spans.filter(s => s.nodeId === '{SK}').map(s => [s.startedAtMs, s.endedAtMs, s.durationMs, s.status])).toEqual([
      [150, 200, 50, 'succeeded']
    ])
    expect(skewPerf.spans.filter(s => s.nodeId === '{S}').map(s => [s.startedAtMs, s.endedAtMs, s.durationMs])).toEqual([
      [100, 120, 20],
      [150, 170, 20]
    ])
    expect(skewPerf.spans.filter(s => s.nodeId === '{INV}').map(s => [s.startedAtMs, s.endedAtMs, s.durationMs])).toEqual([
      [100, 100, 0]
    ])
  })

  it('does not let renderer-clock fallbacks (timestamp-less failed or pauseAtStart skipped) drop or overlap later host-timestamped updates', () => {
    vi.useFakeTimers()
    const t0 = new Date('2026-12-28T00:00:00.000Z').getTime()
    vi.setSystemTime(t0)

    const reducer = new SsisExecutionEventReducer({
      isWorkspaceEverOpened: () => false,
      trackLocalLongRun: () => {},
      releaseLocalLongRun: () => {}
    })
    const run = { runId: 'run-clock-domain', packageId: 'pkg-clock' }
    let snap = reducer.reduceExecutionEventBatch(initialSsisStudioSnapshot(), [
      { type: 'started', ...run, packageName: 'ClockDomains.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] }
    ])

    // 1. Timestamp-less failed() at nowRelMs=60 followed by host-timestamped succeeded(30..40) in same flush
    vi.setSystemTime(t0 + 60)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...run,
        updates: [
          { executableId: '{A}', name: 'Task A', status: 'failed' },
          { executableId: '{A}', name: 'Task A', status: 'succeeded', startedAtMs: 30, endedAtMs: 40, durationMs: 10 }
        ]
      }
    ])
    expect(snap.executionsByPackage['pkg-clock']?.nodeStatuses['{A}']).toBe('succeeded')
    const perfA = snap.perfByPackage['pkg-clock']!
    expect(perfA.peakParallelism).toBe(1)
    expect(perfA.spans.filter(s => s.nodeId === '{A}').map(s => [s.startedAtMs, s.endedAtMs, s.durationMs, s.status])).toEqual([
      [60, 60, 0, 'failed'],
      [30, 40, 10, 'succeeded']
    ])

    // 2. pauseAtStart (30s): running(10) -> skipped at nowRelMs=30_000, then host-timestamped running(50) -> succeeded(50..60)
    const runB = { runId: 'run-clock-b', packageId: 'pkg-clock-b' }
    vi.setSystemTime(t0)
    snap = reducer.reduceExecutionEventBatch(snap, [
      { type: 'started', ...runB, packageName: 'ClockDomainsB.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] }
    ])
    vi.setSystemTime(t0 + 30_000)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...runB,
        updates: [
          { executableId: '{B}', name: 'Task B', status: 'running', startedAtMs: 10 },
          { executableId: '{B}', name: 'Task B', status: 'skipped' }
        ]
      }
    ])
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...runB,
        updates: [
          { executableId: '{B}', name: 'Task B', status: 'running', startedAtMs: 50 },
          { executableId: '{B}', name: 'Task B', status: 'succeeded', startedAtMs: 50, endedAtMs: 60, durationMs: 10 }
        ]
      }
    ])
    expect(snap.executionsByPackage['pkg-clock-b']?.nodeStatuses['{B}']).toBe('succeeded')
    const perfB = snap.perfByPackage['pkg-clock-b']!
    expect(perfB.peakParallelism).toBe(1)
    expect(perfB.spans.filter(s => s.nodeId === '{B}').map(s => [s.startedAtMs, s.endedAtMs, s.durationMs, s.status])).toEqual([
      [10, 50, 40, 'succeeded'],
      [50, 60, 10, 'succeeded']
    ])

    // 3. Active-top with startedAtMs+durationMs (no endedAtMs) uses effectiveEnd (250)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...run,
        updates: [
          { executableId: '{C}', name: 'Task C', status: 'succeeded', startedAtMs: 100, endedAtMs: 200, durationMs: 100 },
          { executableId: '{C}', name: 'Task C', status: 'running', startedAtMs: 200 },
          { executableId: '{C}', name: 'Task C', status: 'succeeded', startedAtMs: 200, durationMs: 50 }
        ]
      }
    ])
    const perfC = snap.perfByPackage['pkg-clock']!
    expect(perfC.spans.filter(s => s.nodeId === '{C}').map(s => [s.startedAtMs, s.endedAtMs, s.durationMs])).toEqual([
      [100, 200, 100],
      [200, 250, 50]
    ])

    // 4. Active-top opened without startedAtMs at nowRelMs=30_000 closed with endedAtMs-only (60, dur=10) rebases to [50..60]
    //    without poisoning lastHostClosedEnd with 30_000, so subsequent running(70)->succeeded(70..80) is preserved
    const runD = { runId: 'run-clock-d', packageId: 'pkg-clock-d' }
    vi.setSystemTime(t0)
    snap = reducer.reduceExecutionEventBatch(snap, [
      { type: 'started', ...runD, packageName: 'ClockDomainsD.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] }
    ])
    vi.setSystemTime(t0 + 30_000)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...runD,
        updates: [
          { executableId: '{D}', name: 'Task D', status: 'running' },
          { executableId: '{D}', name: 'Task D', status: 'succeeded', endedAtMs: 60, durationMs: 10 },
          { executableId: '{D}', name: 'Task D', status: 'running', startedAtMs: 70 },
          { executableId: '{D}', name: 'Task D', status: 'succeeded', startedAtMs: 70, endedAtMs: 80, durationMs: 10 }
        ]
      }
    ])
    const perfD = snap.perfByPackage['pkg-clock-d']!
    expect(perfD.peakParallelism).toBe(1)
    expect(perfD.spans.map(s => [s.startedAtMs, s.endedAtMs, s.durationMs])).toEqual([
      [50, 60, 10],
      [70, 80, 10]
    ])

    // 5. Intervening timestamp-less failed() between skipped synthetic close and host-timestamped run still trims [10..30_000] -> [10..50]
    const runE = { runId: 'run-clock-e', packageId: 'pkg-clock-e' }
    vi.setSystemTime(t0)
    snap = reducer.reduceExecutionEventBatch(snap, [
      { type: 'started', ...runE, packageName: 'ClockDomainsE.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] }
    ])
    vi.setSystemTime(t0 + 30_000)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...runE,
        updates: [
          { executableId: '{E}', name: 'Task E', status: 'running', startedAtMs: 10 },
          { executableId: '{E}', name: 'Task E', status: 'skipped' },
          { executableId: '{E}', name: 'Task E', status: 'failed' },
          { executableId: '{E}', name: 'Task E', status: 'running', startedAtMs: 50 },
          { executableId: '{E}', name: 'Task E', status: 'succeeded', startedAtMs: 50, endedAtMs: 60, durationMs: 10 }
        ]
      }
    ])
    const perfE = snap.perfByPackage['pkg-clock-e']!
    expect(perfE.peakParallelism).toBe(1)
    expect(perfE.spans.map(s => [s.startedAtMs, s.endedAtMs, s.durationMs])).toEqual([
      [10, 50, 40],
      [30_000, 30_000, 0],
      [50, 60, 10]
    ])

    // 6. Timestamp-less running clamps against max(lastHostClosedEnd, lastClosed.endedAtMs)
    const runF = { runId: 'run-clock-f', packageId: 'pkg-clock-f' }
    vi.setSystemTime(t0)
    snap = reducer.reduceExecutionEventBatch(snap, [
      { type: 'started', ...runF, packageName: 'ClockDomainsF.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] }
    ])
    vi.setSystemTime(t0 + 60)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...runF,
        updates: [
          { executableId: '{F}', name: 'Task F', status: 'succeeded', startedAtMs: 0, endedAtMs: 40, durationMs: 40 },
          { executableId: '{F}', name: 'Task F', status: 'running' },
          { executableId: '{F}', name: 'Task F', status: 'succeeded', durationMs: 50 }
        ]
      }
    ])
    vi.setSystemTime(t0 + 70)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...runF,
        updates: [
          { executableId: '{F}', name: 'Task F', status: 'running' }
        ]
      }
    ])
    const perfF = snap.perfByPackage['pkg-clock-f']!
    expect(perfF.peakParallelism).toBe(1)
    expect(perfF.spans.map(s => [s.startedAtMs, s.endedAtMs, s.status])).toEqual([
      [0, 40, 'succeeded'],
      [60, 110, 'succeeded'],
      [110, 110, 'running']
    ])

    // 7. Empty-stack durationMs-only terminal clamps against max(hostFloor, lastClosed.endedAtMs)
    const runG = { runId: 'run-clock-g', packageId: 'pkg-clock-g' }
    vi.setSystemTime(t0)
    snap = reducer.reduceExecutionEventBatch(snap, [
      { type: 'started', ...runG, packageName: 'ClockDomainsG.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] }
    ])
    vi.setSystemTime(t0 + 60)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...runG,
        updates: [
          { executableId: '{G}', name: 'Task G', status: 'succeeded', startedAtMs: 0, endedAtMs: 40, durationMs: 40 },
          { executableId: '{G}', name: 'Task G', status: 'running' },
          { executableId: '{G}', name: 'Task G', status: 'succeeded', durationMs: 50 }
        ]
      }
    ])
    vi.setSystemTime(t0 + 70)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...runG,
        updates: [
          { executableId: '{G}', name: 'Task G', status: 'succeeded', durationMs: 30 }
        ]
      }
    ])
    const perfG = snap.perfByPackage['pkg-clock-g']!
    expect(perfG.peakParallelism).toBe(1)
    expect(perfG.spans.map(s => [s.startedAtMs, s.endedAtMs, s.durationMs])).toEqual([
      [0, 40, 40],
      [60, 110, 50],
      [110, 110, 0]
    ])

    // 8. Intervening positive-duration renderer-clock synthetic span does not evict an earlier host-started synthetic span
    const runH = { runId: 'run-clock-h', packageId: 'pkg-clock-h' }
    vi.setSystemTime(t0)
    snap = reducer.reduceExecutionEventBatch(snap, [
      { type: 'started', ...runH, packageName: 'ClockDomainsH.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] }
    ])
    vi.setSystemTime(t0 + 30_000)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...runH,
        updates: [
          { executableId: '{H}', name: 'Task H', status: 'running', startedAtMs: 10 },
          { executableId: '{H}', name: 'Task H', status: 'skipped' },
          { executableId: '{H}', name: 'Task H', status: 'running' },
          { executableId: '{H}', name: 'Task H', status: 'succeeded', durationMs: 50 },
          { executableId: '{H}', name: 'Task H', status: 'running', startedAtMs: 50 },
          { executableId: '{H}', name: 'Task H', status: 'succeeded', startedAtMs: 50, endedAtMs: 60, durationMs: 10 }
        ]
      }
    ])
    const perfH = snap.perfByPackage['pkg-clock-h']!
    expect(perfH.peakParallelism).toBe(1)
    expect(perfH.spans.map(s => [s.startedAtMs, s.endedAtMs, s.durationMs])).toEqual([
      [10, 50, 40],
      [30_000, 30_050, 50],
      [50, 60, 10]
    ])

    // 9. Active-top opened without startedAtMs rebases when host-timestamped running arrives with startedAtMs <= top.startedAtMs
    const runI = { runId: 'run-clock-i', packageId: 'pkg-clock-i' }
    vi.setSystemTime(t0)
    snap = reducer.reduceExecutionEventBatch(snap, [
      { type: 'started', ...runI, packageName: 'ClockDomainsI.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] }
    ])
    vi.setSystemTime(t0 + 30_000)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...runI,
        updates: [
          { executableId: '{I}', name: 'Task I', status: 'running' },
          { executableId: '{I}', name: 'Task I', status: 'running', startedAtMs: 50 },
          { executableId: '{I}', name: 'Task I', status: 'running', startedAtMs: 70 },
          { executableId: '{I}', name: 'Task I', status: 'running', startedAtMs: 90 }
        ]
      }
    ])
    const perfI = snap.perfByPackage['pkg-clock-i']!
    expect(perfI.peakParallelism).toBe(1)
    expect(perfI.spans.map(s => [s.startedAtMs, s.endedAtMs, s.status])).toEqual([
      [50, 70, 'succeeded'],
      [70, 90, 'succeeded'],
      [90, 30_000, 'running']
    ])

    // 10. Monotonic renderer-clock floor survives intervening timestamp-less failed() and earlier host spans
    const runJ = { runId: 'run-clock-j', packageId: 'pkg-clock-j' }
    vi.setSystemTime(t0)
    snap = reducer.reduceExecutionEventBatch(snap, [
      { type: 'started', ...runJ, packageName: 'ClockDomainsJ.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] }
    ])
    vi.setSystemTime(t0 + 60)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...runJ,
        updates: [
          { executableId: '{J}', name: 'Task J', status: 'succeeded', startedAtMs: 0, endedAtMs: 40, durationMs: 40 },
          { executableId: '{J}', name: 'Task J', status: 'running' },
          { executableId: '{J}', name: 'Task J', status: 'succeeded', durationMs: 50 }
        ]
      }
    ])
    vi.setSystemTime(t0 + 70)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...runJ,
        updates: [
          { executableId: '{J}', name: 'Task J', status: 'failed' },
          { executableId: '{J}', name: 'Task J', status: 'succeeded', startedAtMs: 45, endedAtMs: 55, durationMs: 10 },
          { executableId: '{J}', name: 'Task J', status: 'running' }
        ]
      }
    ])
    const perfJ = snap.perfByPackage['pkg-clock-j']!
    expect(perfJ.peakParallelism).toBe(1)
    expect(perfJ.spans.map(s => [s.startedAtMs, s.endedAtMs, s.status])).toEqual([
      [0, 40, 'succeeded'],
      [60, 110, 'succeeded'],
      [110, 110, 'failed'],
      [45, 55, 'succeeded'],
      [110, 110, 'running']
    ])

    // 11. Active-top endedAtMs-only stale boundary ({ endedAtMs: 200, durationMs: 100 }) is ignored while genuine 0ms ({ endedAtMs: 200, durationMs: 0 }) under pauseAtStart settles
    const runK = { runId: 'run-clock-k', packageId: 'pkg-clock-k' }
    vi.setSystemTime(t0)
    snap = reducer.reduceExecutionEventBatch(snap, [
      { type: 'started', ...runK, packageName: 'ClockDomainsK.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] }
    ])
    vi.setSystemTime(t0 + 30_000)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...runK,
        updates: [
          { executableId: '{K1}', name: 'Task K1', status: 'succeeded', startedAtMs: 100, endedAtMs: 200, durationMs: 100 },
          { executableId: '{K1}', name: 'Task K1', status: 'running', startedAtMs: 200 },
          { executableId: '{K1}', name: 'Task K1', status: 'succeeded', endedAtMs: 200, durationMs: 100 },
          { executableId: '{K2}', name: 'Task K2', status: 'succeeded', startedAtMs: 100, endedAtMs: 200, durationMs: 100 },
          { executableId: '{K2}', name: 'Task K2', status: 'running' },
          { executableId: '{K2}', name: 'Task K2', status: 'succeeded', endedAtMs: 200, durationMs: 0 }
        ]
      }
    ])
    expect(snap.executionsByPackage['pkg-clock-k']?.nodeStatuses['{K1}']).toBe('running')
    expect(reducer.livePerfRunsByPackage.get('pkg-clock-k')?.activeByNodeKey.get('{k1}')).toHaveLength(1)
    expect(snap.executionsByPackage['pkg-clock-k']?.nodeStatuses['{K2}']).toBe('succeeded')
    expect(reducer.livePerfRunsByPackage.get('pkg-clock-k')?.activeByNodeKey.get('{k2}')).toHaveLength(0)
    expect(snap.perfByPackage['pkg-clock-k']!.spans.filter(s => s.nodeId === '{K2}').map(s => [s.startedAtMs, s.endedAtMs, s.durationMs])).toEqual([
      [100, 200, 100],
      [200, 200, 0]
    ])

    // 12. Late earlier-iteration terminals ([200..200] at lastHostClosedEnd, or [180..200] above lastHostClosedEnd=150) do not pop active running(250)
    const runL = { runId: 'run-clock-l', packageId: 'pkg-clock-l' }
    vi.setSystemTime(t0)
    snap = reducer.reduceExecutionEventBatch(snap, [
      { type: 'started', ...runL, packageName: 'ClockDomainsL.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] }
    ])
    vi.setSystemTime(t0 + 300)
    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'nodeStatus',
        ...runL,
        updates: [
          { executableId: '{L}', name: 'Task L', status: 'succeeded', startedAtMs: 100, endedAtMs: 200, durationMs: 100 },
          { executableId: '{L}', name: 'Task L', status: 'succeeded', startedAtMs: 200, endedAtMs: 200, durationMs: 0 },
          { executableId: '{L}', name: 'Task L', status: 'running', startedAtMs: 250 },
          { executableId: '{L}', name: 'Task L', status: 'succeeded', startedAtMs: 200, endedAtMs: 200, durationMs: 0 },
          { executableId: '{L2}', name: 'Task L2', status: 'succeeded', startedAtMs: 100, endedAtMs: 150, durationMs: 50 },
          { executableId: '{L2}', name: 'Task L2', status: 'running', startedAtMs: 250 },
          { executableId: '{L2}', name: 'Task L2', status: 'succeeded', startedAtMs: 180, endedAtMs: 200, durationMs: 20 }
        ]
      }
    ])
    expect(snap.executionsByPackage['pkg-clock-l']?.nodeStatuses['{L}']).toBe('running')
    expect(reducer.livePerfRunsByPackage.get('pkg-clock-l')?.activeByNodeKey.get('{l}')).toHaveLength(1)
    expect(snap.executionsByPackage['pkg-clock-l']?.nodeStatuses['{L2}']).toBe('running')
    expect(reducer.livePerfRunsByPackage.get('pkg-clock-l')?.activeByNodeKey.get('{l2}')).toHaveLength(1)
  })

  it('keeps the calling package and its tasks apart from a child package that has the same paths and names', () => {
    vi.useFakeTimers()
    const t0 = new Date('2026-12-28T00:00:00.000Z').getTime()
    vi.setSystemTime(t0)
    const reducer = new SsisExecutionEventReducer({ isWorkspaceEverOpened: () => false, trackLocalLongRun: () => {}, releaseLocalLongRun: () => {} })
    const run = { runId: 'run-child', packageId: 'pkg-parent' }
    const task = (dtsId: string, objectName: string, kind: string) => ({
      id: dtsId, dtsId, refId: `Package\\${objectName}`, objectName, creationName: kind, kind, isContainer: false, disabled: false,
      delayValidation: false, hasDataFlow: false, dataFlowComponentCount: 0, propertyExpressions: [], executables: []
    })
    reducer.packageNodeMetaByPackage.set(run.packageId, indexPackageExecutablesMeta(
      [task('{CALL}', 'Call Child', 'ExecutePackage'), task('{LOAD}', 'Load', 'ExecuteSql')] as unknown as Parameters<typeof indexPackageExecutablesMeta>[0],
      { dtsId: '{P}', refId: 'Package', packageName: 'Parent.dtsx' }
    ))
    let snap = reducer.reduceExecutionEventBatch(initialSsisStudioSnapshot(), [
      { type: 'started', ...run, packageName: 'Parent.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] }
    ])
    type Update = Extract<SsisExecutionEvent, { readonly type: 'nodeStatus' }>['updates'][number]
    const send = (atMs: number, ...updates: Update[]) => {
      vi.setSystemTime(t0 + atMs)
      snap = reducer.reduceExecutionEventBatch(snap, [{ type: 'nodeStatus', ...run, updates }])
      const perf = snap.perfByPackage[run.packageId]!
      return {
        perf,
        statuses: snap.executionsByPackage[run.packageId]!.nodeStatuses,
        spans: (nodeId: string) => perf.spans.filter(s => s.nodeId === nodeId).map(s => [s.startedAtMs, s.endedAtMs, s.status])
      }
    }
    const parent = { executableId: '{P}', refId: 'Package', name: 'Parent' }
    const child = { executableId: '{C}', refId: 'Package', name: 'Child' }
    const childLoad = { executableId: '{C-LOAD}', refId: 'Package\\Load', name: 'Load' }

    send(100, { ...parent, status: 'running', startedAtMs: 0 }, { executableId: '{CALL}', refId: 'Package\\Call Child', name: 'Call Child', status: 'running', startedAtMs: 10 })
    const during = send(5_000, { ...child, status: 'running', startedAtMs: 4_000 }, { ...childLoad, status: 'running', startedAtMs: 4_100 })
    expect(during.spans('{P}')).toEqual([[0, 5_000, 'running']])
    expect(during.spans('{C}')).toEqual([[4_000, 5_000, 'running']])
    expect(during.spans('{LOAD}')).toEqual([])
    expect(during.statuses['{LOAD}'] ?? during.statuses['Package\\Load'] ?? during.statuses['Load']).toBeUndefined()
    expect(during.perf.heatMapByNodeId['package']?.nodeId).toBe('{P}')
    expect(during.perf.nodeMetrics.find(m => m.nodeId === '{C-LOAD}')?.parentNodeId).toBe('{P}')

    const after = send(9_000, { ...childLoad, status: 'failed', startedAtMs: 4_100, endedAtMs: 8_800, durationMs: 4_700 }, { ...child, status: 'succeeded', startedAtMs: 4_000, endedAtMs: 8_900, durationMs: 4_900 })
    expect(after.spans('{P}')).toEqual([[0, 9_000, 'running']])
    expect(after.spans('{C}')).toEqual([[4_000, 8_900, 'succeeded']])
    expect(after.statuses['Package']).toBe('running')
    expect(after.perf.nodeMetrics.find(m => m.nodeId === '{P}')).toMatchObject({ executionCount: 1, status: 'running' })

    const load = send(12_000, { executableId: '{LOAD}', refId: 'Package\\Load', name: 'Load', status: 'running', startedAtMs: 9_100 })
    expect(load.spans('{LOAD}')).toEqual([[9_100, 12_000, 'running']])
    expect(load.perf.heatMapByNodeId['package\\load']?.nodeId).toBe('{LOAD}')

    const end = send(20_000, { ...parent, status: 'succeeded', startedAtMs: 0, endedAtMs: 20_000, durationMs: 20_000 })
    expect(end.spans('{P}')).toEqual([[0, 20_000, 'succeeded']])
    expect(end.perf.nodeMetrics.find(m => m.nodeId === '{P}')).toMatchObject({ executionCount: 1, totalDurationMs: 20_000 })
  })

  describe('a serial loop that calls a child package', () => {
    type Update = Extract<SsisExecutionEvent, { readonly type: 'nodeStatus' }>['updates'][number]
    const t0 = new Date('2026-12-28T00:00:00.000Z').getTime()
    const run = { runId: 'run-calls', packageId: 'pkg-calls' }
    const start = () => {
      vi.useFakeTimers()
      vi.setSystemTime(t0)
      const reducer = new SsisExecutionEventReducer({ isWorkspaceEverOpened: () => false, trackLocalLongRun: () => {}, releaseLocalLongRun: () => {} })
      const node = (dtsId: string, refId: string, objectName: string, kind: string, executables: unknown[] = []) => ({
        id: dtsId, dtsId, refId, objectName, creationName: kind, kind, isContainer: executables.length > 0, disabled: false,
        delayValidation: false, hasDataFlow: false, dataFlowComponentCount: 0, propertyExpressions: [], executables
      })
      reducer.packageNodeMetaByPackage.set(run.packageId, indexPackageExecutablesMeta(
        [node('{WORK}', 'Package\\Work', 'Work', 'ForLoop', [node('{STEP}', 'Package\\Work\\Step', 'Step', 'ExecutePackage')])] as unknown as Parameters<typeof indexPackageExecutablesMeta>[0],
        { dtsId: '{P}', refId: 'Package', packageName: 'Caller' }
      ))
      let snap = reducer.reduceExecutionEventBatch(initialSsisStudioSnapshot(), [
        { type: 'started', ...run, packageName: 'Caller.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] }
      ])
      return (atMs: number, ...updates: Update[]) => {
        vi.setSystemTime(t0 + atMs)
        snap = reducer.reduceExecutionEventBatch(snap, [{ type: 'nodeStatus', ...run, updates }])
        const perf = snap.perfByPackage[run.packageId]!
        return {
          perf,
          statuses: snap.executionsByPackage[run.packageId]!.nodeStatuses,
          rows: buildTimelineRows(perf, false, new Set()).map(row => `${'  '.repeat(row.depth)}${row.name} ${row.executionCount}x ${row.status}`)
        }
      }
    }
    const caller = { executableId: '{P}', refId: 'Package', name: 'Caller' }
    const work = { executableId: '{WORK}', refId: 'Package\\Work', name: 'Work' }
    const step = { executableId: '{STEP}', refId: 'Package\\Work\\Step', name: 'Step' }
    const at = (update: Omit<Update, 'status'>, startedAtMs: number, endedAtMs?: number): Update => endedAtMs === undefined
      ? { ...update, status: 'running', startedAtMs }
      : { ...update, status: 'succeeded', startedAtMs, endedAtMs, durationMs: endedAtMs - startedAtMs }
    // A copied package: its loop and its task keep the caller's ids, paths and names.
    const copy = { executableId: '{COPY}', refId: 'Package', name: 'Copy', nodeId: 'child-1\\Package', parentNodeId: 'Package\\Work\\Step', kind: 'Package' }
    const copyWork = { ...work, nodeId: 'child-1\\Package\\Work', parentNodeId: copy.nodeId, kind: 'ForLoop' }
    const copyStep = { ...step, nodeId: 'child-1\\Package\\Work\\Step', parentNodeId: copyWork.nodeId, kind: 'Task' }

    it('keeps the tasks of a copied package under it, at a peak of 1x, and leaves the canvas to the caller', () => {
      const send = start()
      const first = send(100, at(caller, 0), at(work, 0), at(step, 0), at(copy, 0), at(copyWork, 1), at(copyStep, 2))
      const running = ['Caller 1x running', '  Work 1x running', '    Step 1x running', '      Copy 1x running', '        Work 1x running', '          Step 1x running']
      expect(first.rows).toEqual(running)
      expect(first.perf.peakParallelism).toBe(1)

      // The child package ends at once; its status and heat are not those of the caller's nodes with the same ids.
      const second = send(5_000, { ...at(copyStep, 2, 4_000), status: 'failed' }, at(copyWork, 1, 4_000), at(copy, 0, 4_000))
      expect(second.statuses).toMatchObject({ '{P}': 'running', '{WORK}': 'running', '{STEP}': 'running', Step: 'running', '{COPY}': 'succeeded' })
      for (const key of ['{WORK}', 'package\\work', 'work']) expect(second.perf.heatMapByNodeId[key]).toMatchObject({ nodeId: '{WORK}', status: 'running' })
      expect(second.perf.nodeMetrics.slice(0, 3).map(m => m.nodeId)).toEqual(['{P}', '{WORK}', '{STEP}'])

      const third = send(9_000, at(step, 0, 4_100), at(step, 4_200), at(copy, 4_200), at(copyWork, 4_200), at(copyStep, 4_200))
      expect(third.perf.peakParallelism).toBe(1)
      expect(third.rows).toEqual(['Caller 1x running', '  Work 1x running', '    Step 2x running', '      Copy 2x running', '        Work 2x running', '          Step 2x running'])
      for (const metric of third.perf.nodeMetrics) expect(metric.totalDurationMs).toBeLessThanOrEqual(9_000)
    })

    it('shows a peak of 1x while a child package has no running task', () => {
      expect(start()(100, at(caller, 0), at(work, 0), at(step, 0), at(copy, 0)).perf.peakParallelism).toBe(1)
    })

    it('nests a child package by the parents a Windows host sends', () => {
      const child = { executableId: '{C}', refId: 'Package', name: 'Child', parentNodeId: '{STEP}', kind: 'Package' }
      const childWork = { executableId: '{CW}', refId: 'Package\\Work', name: 'Work', parentNodeId: '{C}', kind: 'ForLoop' }
      const childStep = { executableId: '{CS}', refId: 'Package\\Work\\Step', name: 'Step', parentNodeId: '{CW}', kind: 'Task' }
      const { rows, perf } = start()(100, at(caller, 0), at(work, 0), at(step, 0), at(child, 0), at(childWork, 0), at(childStep, 0))
      expect(rows).toEqual(['Caller 1x running', '  Work 1x running', '    Step 1x running', '      Child 1x running', '        Work 1x running', '          Step 1x running'])
      expect(perf.peakParallelism).toBe(1)
    })

    it('keeps a package running while it calls itself, without node ids', () => {
      const send = start()
      send(100, at(caller, 0), at(step, 10))
      const spans = (atMs: number, ...updates: Update[]) => send(atMs, ...updates).perf.spans.filter(s => s.nodeId === '{P}').map(s => [s.startedAtMs, s.endedAtMs, s.status])
      expect(spans(4_500, at(caller, 4_000))).toEqual([[0, 4_500, 'running'], [4_000, 4_500, 'running']])
      expect(spans(9_000, at(caller, 4_000, 8_900))).toEqual([[0, 9_000, 'running'], [4_000, 8_900, 'succeeded']])
      expect(spans(20_000, at(step, 10, 19_990), at(caller, 0, 20_000))).toEqual([[0, 20_000, 'succeeded'], [4_000, 8_900, 'succeeded']])
    })

    it('keeps the calling task running when the copied package skips its own task of the same id', () => {
      const send = start()
      send(60, at(caller, 0), at(step, 5), at(copy, 50))
      const { perf, statuses } = send(5_000, { ...copyStep, parentNodeId: copy.nodeId, status: 'skipped' })
      expect(perf.spans.filter(s => s.nodeId === '{STEP}').map(s => [s.startedAtMs, s.endedAtMs, s.status])).toEqual([[5, 5_000, 'running']])
      expect(statuses['{STEP}']).toBe('running')
    })

    it('shows what starts after a loop that filled the timeline, as running and under its container', () => {
      const send = start()
      const passes = Array.from({ length: ssisPerfLimits.maxSpans + 500 }, (_, i) => [at(copyStep, i, i + 1)]).flat()
      passes[7] = { ...passes[7]!, status: 'failed' }
      send(3_000, at(caller, 0), at(copy, 0), ...passes)
      const later = { executableId: '{LATER}', refId: 'Package\\Later', name: 'Later', kind: 'ForLoop' }
      const inner = { executableId: '{INNER}', refId: 'Package\\Later\\Inner', name: 'Inner', kind: 'Task' }
      const { perf, rows } = send(3_500, at(copy, 0, 3_000), at(later, 3_001), at(inner, 3_002))
      expect(rows).toEqual(expect.arrayContaining(['Caller 1x running', '  Later 1x running', '    Inner 1x running']))
      expect(perf.spans).toHaveLength(ssisPerfLimits.maxSpans)
      expect(perf.spansTruncated).toBe(true)
      expect(perf.totalSpanCount).toBe(ssisPerfLimits.maxSpans + 504)
      expect(perf.warnings).toEqual(['2,000 of 2,504 spans shown. Counts and durations cover the task runs reported so far.'])
      expect(perf.nodeMetrics.find(m => m.nodeId === copyStep.nodeId)?.status).toBe('failed')
      expect(perf.peakParallelism).toBe(1)
      // The pass that runs now is shown too, in place of an earlier one.
      const next = send(4_000, at(inner, 3_002, 3_600), at(inner, 3_700))
      expect(next.rows).toContain('    Inner 2x running')
      expect(next.perf.spans).toHaveLength(ssisPerfLimits.maxSpans)
    })

    it('never takes back the count and time of a finished task when later ones fill the timeline', () => {
      const send = start()
      const passes = (id: string, from: number, count: number) =>
        Array.from({ length: count }, (_, i) => at({ executableId: id, refId: `Package\\${id}`, name: id }, from + i * 2, from + i * 2 + 1))
      const first = passes('{A}', 0, ssisPerfLimits.maxSpans)
      first[3] = { ...first[3]!, status: 'failed' }
      send(4_000, at(caller, 0), ...first)
      const { perf } = send(9_000, ...passes('{B}', 4_000, 2_500))
      const metric = (id: string) => perf.nodeMetrics.find(m => m.nodeId === id)
      expect(metric('{A}')).toMatchObject({ executionCount: 2_000, totalDurationMs: 2_000, minStartMs: 0, maxEndMs: 3_999, status: 'failed' })
      expect(metric('{B}')).toMatchObject({ executionCount: 2_500, totalDurationMs: 2_500, minStartMs: 4_000, maxEndMs: 8_999 })
      expect(perf.spans).toHaveLength(ssisPerfLimits.maxSpans)

      // A run that has lost some of its spans has one bar for all of them, however few are left.
      const tasks = Array.from({ length: 20 }, (_, i) => passes(`{T${i}}`, 9_000 + i * 400, 200)).flat()
      const full = send(17_000, ...tasks).perf
      expect(full.spans.filter(s => s.nodeId === '{A}').length).toBeLessThan(160)
      const host = mount(createElement(ExecutionTimelineDock, { snapshot: full }))
      const row = [...host.querySelectorAll('.ssis-gantt-row')].find(el => el.textContent?.includes('{A}'))!
      expect(row.querySelectorAll('.ssis-gantt-bar')).toHaveLength(1)
      expect(row.textContent).toContain('2000x')
      expect(row.textContent).toContain('2.00s')
    })

    it('counts the passes of a task that has a single span left in a full timeline', () => {
      const send = start()
      const other = Array.from({ length: ssisPerfLimits.maxSpans - 1 }, (_, i) => at({ executableId: `{N${i}}`, name: `N${i}` }, i, i + 1))
      const { perf } = send(5_000, ...other, at({ executableId: '{A}', name: 'A' }, 10, 20), at({ executableId: '{A}', name: 'A' }, 30, 40))
      expect(perf.nodeMetrics.find(m => m.nodeId === '{A}')).toMatchObject({ executionCount: 2, totalDurationMs: 20 })
    })

    it('still corrects a pass that no longer has a span, and keeps all figures when the run ends without totals', () => {
      const service = new SsisStudioService({ ssisStudio: { onWorkspaceChanged: () => () => {}, onRecentChanged: () => () => {}, onExecutionEvent: () => () => {} } as never } as never)
      const send = (...updates: Update[]) => service.applyExecutionEvent({ type: 'nodeStatus', ...run, updates })
      const task = { executableId: '{A}', name: 'A' }
      const metric = () => service.getSnapshot().perfByPackage[run.packageId]!.nodeMetrics.find(m => m.nodeId === '{A}')
      service.applyExecutionEvent({ type: 'started', ...run, packageName: 'Caller.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] })
      send(...Array.from({ length: ssisPerfLimits.maxSpans + 100 }, (_, i) => at(task, i * 2, i * 2 + 1)))
      const other = { executableId: '{B}', name: 'B' }
      send(...Array.from({ length: 5 }, (_, i) => at(other, 5_000 + i * 2, 5_001 + i * 2)))
      // The last pass has made room for the other task; its host reports a later end for it.
      send(at(task, 4_198, 4_208))
      expect(metric()).toMatchObject({ executionCount: 2_100, totalDurationMs: 2_109, maxEndMs: 4_208 })
      service.applyExecutionEvent({ type: 'completed', ...run, status: 'cancelled', elapsedMs: 6_000, errorCount: 0, warningCount: 0, droppedEvents: 0, message: '' })
      expect(metric()).toMatchObject({ executionCount: 2_100, totalDurationMs: 2_109 })
      expect(service.getSnapshot().perfByPackage[run.packageId]!.warnings).toEqual(['This run ended before its totals arrived. Counts and durations are partial, for only 2,105 task runs.'])
      service.dispose()
    })

    it('sends a click on a row of a child package to the task that calls it, and selects only the caller\'s row', () => {
      const { perf } = start()(100, at(caller, 0), at(work, 0), at(step, 0), at(copy, 0), at(copyWork, 1), at(copyStep, 2))
      const onSelectNode = vi.fn()
      const host = mount(createElement(ExecutionTimelineDock, { snapshot: perf, selectedNodeId: '{WORK}', onSelectNode }))
      const rows = [...host.querySelectorAll('.ssis-gantt-row')]
      expect(rows.map(row => row.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false', 'false', 'false', 'false'])
      for (const row of rows) act(() => { row.querySelector<HTMLButtonElement>('.ssis-gantt-node-btn')!.click() })
      expect(onSelectNode.mock.calls.map(call => call[0])).toEqual(['{P}', '{WORK}', '{STEP}', '{STEP}', '{STEP}', '{STEP}'])
    })

    it('does not count the tasks that call one package at the same time as work of their own', () => {
      const call = (id: string) => ({ executableId: id, refId: `Package\\${id}`, name: id, kind: 'ExecutePackage' })
      const same = { executableId: '{SAME}', refId: 'Package', name: 'Same', kind: 'Package', parentNodeId: '{A}' }
      const inner = { executableId: '{INNER}', refId: 'Package\\Inner', name: 'Inner', kind: 'Task', parentNodeId: '{SAME}' }
      const send = start()
      expect(send(50, at(caller, 0), at(call('{A}'), 1), at(call('{B}'), 1)).perf.peakParallelism).toBe(2)
      expect(send(1_000, at(same, 60), at(inner, 61)).perf.peakParallelism).toBe(1)

      // After a long run the package, which ran twice, has only its totals.
      const node = (nodeId: string, kind: string, parentNodeId: string | undefined, executionCount = 1) => ({
        nodeId, kind, ...(parentNodeId ? { parentNodeId } : {}), executableName: nodeId, status: 'succeeded' as const,
        minStartMs: 0, maxEndMs: 100, totalDurationMs: 100 * executionCount, executionCount
      })
      const pass = (index: number, startedAtMs: number) => ({
        spanId: `{INNER}#${index}`, nodeId: '{INNER}', parentNodeId: '{SAME}', executableName: 'Inner', kind: 'Task', status: 'succeeded' as const,
        startedAtMs, endedAtMs: startedAtMs + 10, durationMs: 10, iterationIndex: index
      })
      const perf = buildLocalPerfSnapshot({
        ...run, packageName: 'Caller', status: 'succeeded', elapsedMs: 100, spansTruncated: true, totalSpanCount: 5_000,
        spans: [pass(1, 0), pass(2, 5), pass(3, 20)],
        nodeStats: [node('{P}', 'Package', undefined), node('{A}', 'ExecutePackage', '{P}'), node('{B}', 'ExecutePackage', '{P}'), node('{SAME}', 'Package', '{A}', 2), node('{INNER}', 'Task', '{SAME}', 4_000)]
      })
      expect(perf.peakParallelism).toBe(2)
    })

    it('walks every node once for the critical path, however often packages call each other or themselves', () => {
      const interval = (nodeId: string, parentNodeId: string | undefined, startedAtMs: number, endedAtMs: number, index = 1) =>
        ({ spanId: `${nodeId}#${index}`, nodeId, parentNodeId, startedAtMs, endedAtMs, durationMs: endedAtMs - startedAtMs })
      // Following every way down would never end, so the walk stops where it reads a span again and again.
      const pathOf = (spans: readonly ReturnType<typeof interval>[]) => {
        let reads = 0
        return computeCriticalPath(spans.map(span => ({ ...span, get durationMs() { if (++reads > spans.length * 2) throw new Error('walked twice'); return span.durationMs } })))
      }
      const levels = [interval('L0', undefined, 0, 100)]
      for (let level = 1; level < 30; level++) {
        for (const [i, call] of [`A${level}`, `B${level}`].entries()) {
          levels.push(interval(call, `L${level - 1}`, i * 50, i * 50 + 50), interval(`L${level}`, call, i * 50, i * 50 + 50, i + 1))
        }
      }
      expect(pathOf(levels).criticalPathMs).toBe(100)
      expect(pathOf(levels).criticalNodeIds.has('L29')).toBe(true)

      const twoSelfCalls = [
        interval('P', 'C1', 1, 9), interval('C1', 'P', 0, 10), interval('P', 'C2', 11, 19, 2), interval('C2', 'P', 10, 20), interval('P', undefined, 0, 20, 3)
      ]
      expect(pathOf(twoSelfCalls).criticalPathMs).toBe(20)
      expect([...pathOf(twoSelfCalls).criticalNodeIds].sort()).toEqual(['C1', 'C2', 'P'])
    })

    it('shows the totals of a package that calls itself, although they name it as its own ancestor', () => {
      const node = (nodeId: string, kind: string, parentNodeId: string, startedAtMs: number, endedAtMs: number) =>
        ({ nodeId, parentNodeId, executableName: nodeId, kind, status: 'succeeded' as const, startedAtMs, endedAtMs, durationMs: endedAtMs - startedAtMs })
      const inner = node('{P}', 'Package', '{CALL}', 1, 9), call = node('{CALL}', 'ExecutePackage', '{P}', 0, 10)
      const { parentNodeId: _none, ...outer } = { ...inner, startedAtMs: 0, endedAtMs: 10, durationMs: 10 }
      const perf = buildLocalPerfSnapshot({
        ...run, packageName: 'Caller', status: 'succeeded', elapsedMs: 10, spansTruncated: false, totalSpanCount: 3,
        spans: [inner, call, outer].map((span, i) => ({ ...span, spanId: `${span.nodeId}#${i}`, iterationIndex: 1 })),
        nodeStats: [{ ...inner, executionCount: 2 }, { ...call, executionCount: 1 }].map(({ startedAtMs: _start, endedAtMs: _end, durationMs, ...n }) =>
          ({ ...n, minStartMs: 0, maxEndMs: 10, totalDurationMs: durationMs }))
      })
      expect(buildTimelineRows(perf, false, new Set()).map(row => [row.depth, row.name])).toEqual([[0, '{P}'], [1, '{CALL}']])
      expect(perf.criticalPathMs).toBe(10)
      // Metrics that still have the loop get their rows too.
      const looped = { ...perf, nodeMetrics: perf.nodeMetrics.map(m => m.nodeId === '{P}' ? { ...m, parentNodeId: '{CALL}' } : m) }
      expect(buildTimelineRows(looped, true, new Set())).toHaveLength(2)
    })

    it('gives the same rows and peak from the totals after the run', () => {
      const nodes = [
        { ...copyStep, kind: 'Task' }, copyWork,
        // A task of the copied package's event handler, named and identified like the caller's.
        { ...copyStep, nodeId: 'child-1\\Package.EventHandlers[OnError]\\Step', parentNodeId: copy.nodeId, kind: 'Task' },
        copy,
        { ...step, nodeId: 'Package\\Work\\Step', parentNodeId: 'Package\\Work', kind: 'Task', executablePath: step.refId },
        { ...work, nodeId: 'Package\\Work', parentNodeId: 'Package', kind: 'ForLoop', executablePath: work.refId },
        { ...caller, nodeId: 'Package', kind: 'Package', executablePath: 'Package' }
      ].map(({ refId: _refId, name, ...node }) => ({ ...node, executableName: name, status: 'succeeded' as const }))
      const startOf = (node: { readonly nodeId: string }) => node.nodeId.includes('EventHandlers') ? 10 : 0
      const perf = buildLocalPerfSnapshot({
        ...run, packageName: 'Caller', status: 'succeeded', elapsedMs: 20, spansTruncated: false, totalSpanCount: nodes.length,
        spans: nodes.map(node => ({ ...node, spanId: `${node.nodeId}#1`, startedAtMs: startOf(node), endedAtMs: startOf(node) + 10, durationMs: 10, iterationIndex: 1 })),
        nodeStats: nodes.map(node => ({ ...node, minStartMs: startOf(node), maxEndMs: startOf(node) + 10, totalDurationMs: 10, executionCount: 1 }))
      })
      const rows = buildTimelineRows(perf, false, new Set())
      expect(rows.map(row => [row.depth, row.name])).toEqual([[0, 'Caller'], [1, 'Work'], [2, 'Step'], [3, 'Copy'], [4, 'Work'], [5, 'Step'], [4, 'Step']])
      expect(rows.every(row => row.isCriticalPath)).toBe(true)
      expect(perf.peakParallelism).toBe(1)
      expect(perf.heatMapByNodeId['{WORK}']?.nodeId).toBe('{WORK}')
      expect(perf.nodeMetrics.slice(0, 3).every(m => !m.nodeId.startsWith('child-'))).toBe(true)
    })
  })

  describe('runs whose reported times overlap the last recorded end', () => {
    type Update = Extract<SsisExecutionEvent, { readonly type: 'nodeStatus' }>['updates'][number]
    const t0 = new Date('2026-12-28T00:00:00.000Z').getTime()
    const run = { runId: 'run-overlap', packageId: 'pkg-overlap' }
    const running = (startedAtMs: number): Update => ({ executableId: '{T}', name: 'Task', status: 'running', startedAtMs })
    const ended = (status: 'succeeded' | 'failed', startedAtMs: number, endedAtMs: number): Update =>
      ({ executableId: '{T}', name: 'Task', status, startedAtMs, endedAtMs, durationMs: endedAtMs - startedAtMs })
    const start = () => {
      vi.useFakeTimers()
      vi.setSystemTime(t0)
      const reducer = new SsisExecutionEventReducer({ isWorkspaceEverOpened: () => false, trackLocalLongRun: () => {}, releaseLocalLongRun: () => {} })
      let snap = reducer.reduceExecutionEventBatch(initialSsisStudioSnapshot(), [
        { type: 'started', ...run, packageName: 'Overlap.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] }
      ])
      return (atMs: number, ...updates: Update[]) => {
        vi.setSystemTime(t0 + atMs)
        snap = reducer.reduceExecutionEventBatch(snap, [{ type: 'nodeStatus', ...run, updates }])
        const perf = snap.perfByPackage[run.packageId]!
        return {
          status: snap.executionsByPackage[run.packageId]?.nodeStatuses['{T}'],
          peak: perf.peakParallelism,
          total: perf.nodeMetrics.find(m => m.nodeId === '{T}')!.totalDurationMs,
          spans: perf.spans.map(s => [s.startedAtMs, s.endedAtMs, s.status])
        }
      }
    }

    it('shows a pass that starts a rounding step before the last end', () => {
      const send = start()
      expect(send(50, ended('succeeded', 11, 13), running(12))).toMatchObject({ status: 'running', peak: 1, spans: [[11, 13, 'succeeded'], [13, 50, 'running']] })
      expect(send(9_000, ended('succeeded', 12, 9_000))).toMatchObject({ status: 'succeeded', peak: 1, spans: [[11, 13, 'succeeded'], [13, 9_000, 'succeeded']] })
    })

    it('settles and counts a pass that also ends by the last end', () => {
      const open = start()
      open(50, ended('succeeded', 11, 13), running(12))
      expect(open(60, ended('failed', 12, 13))).toMatchObject({ status: 'failed', spans: [[11, 13, 'succeeded'], [13, 13, 'failed']] })
      const coalesced = start()
      expect(coalesced(50, ended('succeeded', 11, 13), ended('failed', 12, 13))).toMatchObject({ status: 'failed', spans: [[11, 13, 'succeeded'], [13, 13, 'failed']] })
    })

    it('keeps the status of every run when a host counts from 0 again', () => {
      const send = start()
      expect(send(1_100, running(5), ended('succeeded', 5, 1_000), running(6)).status).toBe('running')
      expect(send(1_800, ended('failed', 6, 700)).status).toBe('failed')
      const third = send(1_900, running(7))
      expect(third).toMatchObject({ status: 'running', peak: 1 })
      expect(third.spans).toHaveLength(3)
      expect(third.total).toBeLessThanOrEqual(1_900)
    })

    it('gives overlapping runs of an event handler or a child package their true times once they complete', () => {
      const send = start()
      send(20, running(10), running(12), running(14))
      expect(send(50, ended('succeeded', 10, 50), ended('failed', 12, 49)).status).toBe('running')
      expect(send(80, ended('succeeded', 14, 80))).toEqual({
        status: 'succeeded', peak: 3, total: 143, spans: [[10, 50, 'succeeded'], [12, 49, 'failed'], [14, 80, 'succeeded']]
      })
    })

    it('counts an overlapping run whose start the batcher replaced, whichever run ends first', () => {
      const send = start()
      send(50, running(12))
      expect(send(500, ended('succeeded', 10, 500))).toMatchObject({ status: 'running', peak: 2, spans: [[12, 500, 'running'], [10, 500, 'succeeded']] })
      expect(send(600, ended('succeeded', 12, 600))).toMatchObject({ status: 'succeeded', peak: 2, total: 1_078, spans: [[12, 600, 'succeeded'], [10, 500, 'succeeded']] })
      const latestFirst = start()
      latestFirst(50, running(12))
      latestFirst(300, ended('succeeded', 12, 300))
      expect(latestFirst(500, ended('failed', 10, 500))).toMatchObject({ status: 'failed', peak: 2, spans: [[12, 300, 'succeeded'], [10, 500, 'failed']] })
    })

    it('marks an earlier run failed without ending the run that is open', () => {
      const send = start()
      expect(send(60, running(10), running(40), ended('failed', 10, 30))).toMatchObject({
        status: 'running', spans: [[10, 40, 'failed'], [40, 60, 'running']]
      })
    })
  })
})
