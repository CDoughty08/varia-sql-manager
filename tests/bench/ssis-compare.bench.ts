// @vitest-environment happy-dom
// Benchmark for SSISDB Execution Compare at the backend caps and SSIS Studio Heat Map indexing:
// 1,000 tasks per side (half renamed via executableGuid), 1,000 parameters per side,
// 1,000 data-flow paths per side, "Show all" task table expansion, and 2,000-metric buildHeatMapRecord.
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import type { SsisExecutionDataFlow, SsisExecutionModel, SsisExecutionParameter, SsisExecutionTask } from '../../src/shared/ssis/schema'
import { buildHeatMapRecord, ssisPerfLimits, type SsisPerfNodeMetricView } from '../../src/shared/ssis-studio/perf'
import type { Workbench } from '../../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../../src/renderer/src/core/WorkbenchContext'
import SsisExecutionCompare, { compareTaskRows } from '../../src/renderer/src/ssis/SsisExecutionCompare'
import { workbenchFixture } from '../fixtures/workbench'
import { median, record } from './harness'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeCappedExecution(id: number, variant: 'left' | 'right'): SsisExecutionModel {
  const tasks: SsisExecutionTask[] = Array.from({ length: 1000 }, (_, i) => {
    const renamed = variant === 'right' && i % 2 === 0
    const name = renamed ? `Task_${i}_v2` : `Task_${i}`
    return {
      path: `\\Package\\Seq_${i % 20}\\${name}`,
      name,
      started: '2026-12-10T02:00:00.000+00:00',
      ended: '2026-12-10T02:00:02.000+00:00',
      durationMs: variant === 'left' ? 1000 + (i % 50) * 40 : 1000 + (i % 50) * 55 + (i % 7 === 0 ? 400 : 0),
      runs: 1,
      failed: variant === 'right' && i === 999,
      executableGuid: `{00000000-0000-0000-0000-${String(i + 1).padStart(12, '0')}}`
    }
  })

  const parameters: SsisExecutionParameter[] = Array.from({ length: 1000 }, (_, i) => ({
    objectType: i % 3 === 0 ? 20 : 30,
    name: `Param_${i}`,
    dataType: i % 2 === 0 ? 'String' : 'Int32',
    value: i % 10 === 0 ? undefined : (variant === 'right' && i % 5 === 0 ? `val_right_${i}` : `val_${i}`),
    sensitive: i % 10 === 0,
    required: i % 4 === 0,
    valueSet: true,
    runtimeOverride: variant === 'right' && i % 8 === 0
  }))

  const dataFlows: SsisExecutionDataFlow[] = Array.from({ length: 1000 }, (_, i) => ({
    task: `DFT_${i % 100}`,
    path: `Path_${i}`,
    sourceComponent: `Src_${i}`,
    destinationComponent: `Dst_${i}`,
    rowsSent: variant === 'left' ? 10_000 + i * 10 : 10_000 + i * 12,
    buffers: 10 + (i % 15)
  }))

  return {
    overview: {
      id,
      folder: 'Finance',
      project: 'DailyETL',
      package: 'LoadFacts.dtsx',
      environmentFolder: 'Finance',
      environment: variant === 'left' ? 'Staging' : 'Production',
      executedAs: 'CORP\\svc_ssis',
      caller: 'CORP\\sql_agent',
      use32bit: false,
      status: variant === 'left' ? 7 : 4,
      created: '2026-12-10T01:59:58.000+00:00',
      started: '2026-12-10T02:00:00.000+00:00',
      ended: variant === 'left' ? '2026-12-10T02:02:00.000+00:00' : '2026-12-10T02:03:15.000+00:00',
      server: 'SQLPROD01',
      machine: 'SQLPROD01',
      now: '2026-12-10T02:05:00.000+00:00'
    },
    counts: [
      { type: 70, count: 5000 },
      { type: 110, count: 2 },
      ...(variant === 'right' ? [{ type: 120, count: 1 }] : [])
    ],
    messages: [],
    truncated: false,
    tasks,
    tasksTruncated: false,
    parameters,
    runs: [],
    dataFlows
  }
}

function makeHeatMapMetrics(count: number): SsisPerfNodeMetricView[] {
  return Array.from({ length: count }, (_, i) => {
    const isDf = i >= count / 2
    const guid = `{00000000-0000-0000-0000-${String(i + 1).padStart(12, '0')}}`
    const taskName = `Task_${i % 500}`
    return {
      nodeId: isDf ? `${guid}::Comp_${i}` : guid,
      matchedNodeId: isDf ? `Comp_${i}` : guid,
      parentNodeId: isDf ? guid : null,
      surface: isDf ? 'dataFlow' : 'controlFlow',
      dataFlowTaskId: isDf ? guid : null,
      executableName: isDf ? `Comp_${i}` : taskName,
      executablePath: isDf ? `Package\\${taskName}\\Comp_${i}` : `\\Package\\Seq_${i % 20}\\${taskName}`,
      kind: isDf ? 'DataFlowComponent' : 'ExecuteSql',
      status: 'succeeded',
      minStartMs: i * 10,
      maxEndMs: i * 10 + 500,
      totalDurationMs: 500,
      executionCount: 1,
      heatIntensity: 0.4,
      heatTier: 'warm',
      durationShare: 0.01,
      isCriticalPath: i % 50 === 0,
      baselineDurationMs: null,
      deltaMs: null,
      deltaPercent: null,
      regressionSeverity: 'none',
      rowsProcessed: isDf ? 25_000 : null,
      rowsPerSec: isDf ? 50_000 : null
    }
  })
}

describe('SSISDB Execution Compare benchmarks at backend caps', () => {
  it('renders capped compare view (1,000 tasks/params/dataFlows per side), re-renders unchanged, swaps, expands Show all, and indexes 2,000 heat-map metrics', () => {
    const leanLeft = makeCappedExecution(48210, 'left')
    const leanRight = makeCappedExecution(48213, 'right')

    const fixture = workbenchFixture()
    const onSwap = vi.fn()
    const onRefresh = vi.fn()
    const onOpenExecution = vi.fn()
    const onOpenInStudio = vi.fn()
    const grids = {
      parameters: { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false },
      dataFlows: { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false }
    }

    const renderEl = (leftModel: SsisExecutionModel, rightModel: SsisExecutionModel) =>
      createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(SsisExecutionCompare, {
          leftModel,
          rightModel,
          connectionId: '11111111-1111-1111-1111-111111111111',
          serverLabel: 'SQLPROD01',
          grids,
          onSwap,
          onRefresh,
          onOpenExecution,
          onOpenInStudio
        })
      })

    // Warm-up mount
    {
      const warmHost = document.body.appendChild(document.createElement('div'))
      const warmRoot = createRoot(warmHost)
      act(() => { warmRoot.render(renderEl(leanLeft, leanRight)) })
      expect(warmHost.querySelectorAll('tr.ssis-cmp-task-row')).toHaveLength(compareTaskRows)
      act(() => { warmRoot.unmount() })
      warmHost.remove()
    }

    // 1. First render at caps (median of 5)
    const firstRenderSamples: number[] = []
    let domElements = 0
    for (let i = 0; i < 5; i++) {
      const host = document.body.appendChild(document.createElement('div'))
      const root = createRoot(host)
      const t0 = performance.now()
      act(() => { root.render(renderEl(leanLeft, leanRight)) })
      firstRenderSamples.push(performance.now() - t0)
      if (i === 0) domElements = host.querySelectorAll('*').length
      act(() => { root.unmount() })
      host.remove()
    }

    // 2. Unchanged re-render & 3. Swap Sides on a mounted tree
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    act(() => { root.render(renderEl(leanLeft, leanRight)) })

    const unchangedSamples: number[] = []
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now()
      act(() => { root.render(renderEl(leanLeft, leanRight)) })
      unchangedSamples.push(performance.now() - t0)
    }

    const swapSamples: number[] = []
    for (let i = 0; i < 5; i++) {
      const nextLeft = i % 2 === 0 ? leanRight : leanLeft
      const nextRight = i % 2 === 0 ? leanLeft : leanRight
      const t0 = performance.now()
      act(() => { root.render(renderEl(nextLeft, nextRight)) })
      swapSamples.push(performance.now() - t0)
    }

    // 4. Show all (expand 1,000 task rows at caps, median of 3)
    const expandAllSamples: number[] = []
    for (let i = 0; i < 3; i++) {
      const toggleBtn = host.querySelector<HTMLButtonElement>('button.ssis-timeline-more')!
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('false')
      const t0 = performance.now()
      act(() => { toggleBtn.click() })
      expandAllSamples.push(performance.now() - t0)
      expect(host.querySelectorAll('tr.ssis-cmp-task-row')).toHaveLength(1000)
      act(() => { host.querySelector<HTMLButtonElement>('button.ssis-timeline-more')!.click() })
    }

    act(() => { root.unmount() })
    host.remove()
    fixture.dispose()

    // 5. buildHeatMapRecord at maxNodeMetrics cap (2,000 metrics, shared with live local execution batches)
    const heatMetrics = makeHeatMapMetrics(ssisPerfLimits.maxNodeMetrics)
    // Warm up JIT
    const warmMap = buildHeatMapRecord(heatMetrics)
    expect(warmMap['00000000-0000-0000-0000-000000000001']).toBeDefined()

    const heatMapSamples: number[] = []
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now()
      const rec = buildHeatMapRecord(heatMetrics)
      heatMapSamples.push(performance.now() - t0)
      expect(rec['00000000-0000-0000-0000-000000000001']).toBeDefined()
    }

    record(
      {
        id: 'node.ssisCompare.firstRenderAtCapsMs',
        value: median(firstRenderSamples),
        unit: 'ms',
        detail: `1,000 tasks/params/dataFlows per side, median of ${firstRenderSamples.length}`
      },
      {
        id: 'node.ssisCompare.unchangedRerenderAtCapsMs',
        value: median(unchangedSamples),
        unit: 'ms',
        detail: `memoized unchanged re-render at caps, median of ${unchangedSamples.length}`
      },
      {
        id: 'node.ssisCompare.swapAtCapsMs',
        value: median(swapSamples),
        unit: 'ms',
        detail: `offline Swap Sides at caps, median of ${swapSamples.length}`
      },
      {
        id: 'node.ssisCompare.domElementsAtCaps',
        value: domElements,
        unit: 'elements',
        detail: `LocalGrid params+dataFlows + ${compareTaskRows}-row capped task table`
      },
      {
        id: 'node.ssisCompare.expandAllAtCapsMs',
        value: median(expandAllSamples),
        unit: 'ms',
        detail: `Show all 1,000 tasks at caps (happy-dom), median of ${expandAllSamples.length}`
      },
      {
        id: 'node.ssisCompare.buildHeatMap2000Ms',
        value: median(heatMapSamples),
        unit: 'ms',
        detail: `buildHeatMapRecord on ${heatMetrics.length.toLocaleString('en-US')} metrics, median of ${heatMapSamples.length}`
      }
    )
  })
})
