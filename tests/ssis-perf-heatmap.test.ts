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
import RunBar, { ExecutionOutputDock } from '../src/renderer/src/ssis-studio/RunBar'
import SsisPerfImportModal from '../src/renderer/src/ssis-studio/SsisPerfImportModal'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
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

    // 2. During a live run -> remains toggleable; the Timeline has the Live badge, which here would fold the buttons after it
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
})
