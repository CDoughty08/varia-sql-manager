import { describe, expect, it, vi } from 'vitest'
import type { SsisExecutionModel } from '../src/shared/ssis/schema'
import type { SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'
import { initialSsisStudioSnapshot, type SsisStudioSnapshot } from '../src/renderer/src/ssis-studio/services/types'
import {
  buildPerfSnapshotFromSsisExecution,
  findMatchingStudioPackage,
  resolveStudioJumpTarget,
  SsisDbStudioBridge,
  type SsisDbBridgeStudioHost
} from '../src/renderer/src/ssis-studio/services/ssisdb-bridge'

function makeWorkspace(options: {
  readonly solutionId: string
  readonly name: string
  readonly projectName: string
  readonly projectId: string
  readonly packages: readonly { readonly id: string; readonly name: string; readonly relativePath?: string }[]
}): SsisWorkspaceSnapshot {
  return {
    kind: 'solution',
    solutionId: options.solutionId,
    name: options.name,
    displayLocation: `C:\\Projects\\${options.name}.sln`,
    trusted: true,
    vaultAvailable: false,
    hostState: { supported: true, status: 'ready' },
    projects: [{
      id: options.projectId,
      name: options.projectName,
      projectKey: options.projectId,
      relativePath: `${options.projectName}\\${options.projectName}.dtproj`,
      isExternal: false,
      trusted: true,
      state: 'loaded',
      vaultUnlocked: false,
      startup: true,
      deploymentModel: 'Project',
      targetServerVersion: 'SQLServer2022',
      protectionLevel: 'DontSaveSensitive',
      requiresPassword: false,
      hasProjectParams: false,
      projectParamCount: 0,
      sensitiveParamCount: 0,
      packages: options.packages.map(p => ({
        id: p.id,
        name: p.name,
        relativePath: p.relativePath ?? `${options.projectName}\\${p.name}`,
        entryPoint: true,
        protectionLevel: 'DontSaveSensitive',
        executableCount: 3,
        hasLayoutSidecar: false
      })),
      connectionManagers: [],
      externalScripts: [],
      variaLayouts: []
    }]
  }
}

function makeExecutionModel(): SsisExecutionModel {
  return {
    overview: {
      id: 48213,
      folder: 'Finance',
      project: 'DailyETL',
      package: 'LoadFacts.dtsx',
      environment: 'Production',
      environmentFolder: 'Finance',
      executedAs: 'CORP\\svc_ssis',
      caller: 'CORP\\sql_agent',
      use32bit: false,
      status: 4,
      created: '2026-12-11T02:00:00.000+00:00',
      started: '2026-12-11T02:00:00.000+00:00',
      ended: '2026-12-11T02:00:45.000+00:00',
      server: 'SQLPROD01',
      now: '2026-12-11T02:01:00.000+00:00'
    },
    counts: [{ type: 120, count: 1 }],
    messages: [],
    truncated: false,
    tasksTruncated: false,
    parameters: [],
    runs: [],
    firstError: {
      time: '2026-12-11T02:00:44.500+00:00',
      type: 120,
      source: 'DFT Load Sales',
      message: 'Arithmetic overflow error converting expression to data type int.'
    },
    tasks: [
      {
        path: '\\Package',
        name: 'LoadFacts',
        started: '2026-12-11T02:00:00.000+00:00',
        ended: '2026-12-11T02:00:45.000+00:00',
        durationMs: 45_000,
        usualMs: 32_000,
        runs: 1,
        failed: true
      },
      {
        path: '\\Package\\SQL Prepare Stage',
        name: 'SQL Prepare Stage',
        started: '2026-12-11T02:00:00.500+00:00',
        ended: '2026-12-11T02:00:08.500+00:00',
        durationMs: 8_000,
        usualMs: 7_500,
        runs: 1,
        failed: false
      },
      {
        path: '\\Package\\DFT Load Sales',
        name: 'DFT Load Sales',
        started: '2026-12-11T02:00:08.600+00:00',
        ended: '2026-12-11T02:00:44.600+00:00',
        durationMs: 36_000,
        usualMs: 22_000,
        runs: 1,
        failed: true
      }
    ],
    dataFlows: [
      {
        task: 'DFT Load Sales',
        path: 'OLE DB Source -> FactSales',
        sourceComponent: 'OLE DB Source',
        destinationComponent: 'FactSales',
        rowsSent: 142_000,
        buffers: 14
      }
    ]
  }
}

function createFakeStudioHost(initialWorkspaces: readonly SsisWorkspaceSnapshot[] = []) {
  let snap: SsisStudioSnapshot = {
    ...initialSsisStudioSnapshot('win32'),
    workspace: initialWorkspaces[0] ?? initialSsisStudioSnapshot('win32').workspace,
    workspaces: initialWorkspaces,
    activeSolutionId: initialWorkspaces[0]?.solutionId ?? null
  }
  const listeners = new Set<() => void>()
  const host: SsisDbBridgeStudioHost = {
    getSnapshot: () => snap,
    subscribe: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    setActiveSolution: vi.fn(),
    setPerfSnapshot: vi.fn(),
    navigateToSearchTarget: vi.fn(),
    openSolution: vi.fn(async () => undefined),
    openStandalone: vi.fn(async () => undefined),
    openImportModal: vi.fn()
  }
  const setWorkspaces = (workspaces: readonly SsisWorkspaceSnapshot[]) => {
    snap = {
      ...snap,
      workspace: workspaces[0] ?? initialSsisStudioSnapshot('win32').workspace,
      workspaces,
      activeSolutionId: workspaces[0]?.solutionId ?? null
    }
    for (const listener of [...listeners]) listener()
  }
  return { host, setWorkspaces }
}

describe('SSISDB to SSIS Studio deep link & Heat Map bridge', () => {
  it('matches packages across multi-project solutions prioritizing exact project + package name', () => {
    const wsOther = makeWorkspace({
      solutionId: 'sol-1',
      name: 'OtherSol',
      projectName: 'ArchiveETL',
      projectId: 'proj-archive',
      packages: [{ id: 'pkg-archive-load', name: 'LoadFacts.dtsx' }]
    })
    const wsExact = makeWorkspace({
      solutionId: 'sol-2',
      name: 'FinanceSol',
      projectName: 'DailyETL',
      projectId: 'proj-daily',
      packages: [{ id: 'pkg-daily-load', name: 'LoadFacts.dtsx' }]
    })

    const match = findMatchingStudioPackage([wsOther, wsExact], { project: 'DailyETL', package: 'LoadFacts.dtsx' })
    expect(match).toMatchObject({
      solutionId: 'sol-2',
      projectId: 'proj-daily',
      packageId: 'pkg-daily-load',
      score: 100
    })

    // Also matches when .dtsx suffix is omitted or casing differs.
    const matchNoExt = findMatchingStudioPackage([wsOther], { project: 'Unrelated', package: 'loadfacts' })
    expect(matchNoExt?.packageId).toBe('pkg-archive-load')
  })

  it('resolves target node prioritizing DTSID, then path, then task name, then first failed task', () => {
    const match = { solutionId: 'sol-2', projectId: 'proj-daily', packageId: 'pkg-daily-load', packageName: 'LoadFacts.dtsx', score: 100 }
    const exec = makeExecutionModel()

    expect(resolveStudioJumpTarget(match, {
      folder: 'Finance', project: 'DailyETL', package: 'LoadFacts.dtsx', executionId: 48213,
      taskDtsId: '{AAA-111}', taskPath: '\\Package\\DFT Load Sales', taskName: 'DFT Load Sales'
    })).toMatchObject({ surface: 'controlFlow', nodeId: '{AAA-111}', packageId: 'pkg-daily-load' })

    // When no explicit task is provided, automatically targets the first failed task in the execution.
    expect(resolveStudioJumpTarget(match, {
      folder: 'Finance', project: 'DailyETL', package: 'LoadFacts.dtsx', executionId: 48213, execution: exec
    })).toMatchObject({ surface: 'controlFlow', nodeId: '\\Package\\DFT Load Sales' })

    // Data Flow deep link switches surface to dataFlow and binds parentTaskId + component.
    expect(resolveStudioJumpTarget(match, {
      folder: 'Finance', project: 'DailyETL', package: 'LoadFacts.dtsx', executionId: 48213,
      surface: 'dataFlow', dataFlowTaskName: 'DFT Load Sales', dataFlowComponent: 'FactSales'
    })).toMatchObject({ surface: 'dataFlow', parentTaskId: 'DFT Load Sales', nodeId: 'FactSales' })
  })

  it('converts SsisExecutionModel directly into SsisPerfSnapshot with Heat Map metrics, baseline deltas, and Data Flow rows', () => {
    const exec = makeExecutionModel()
    const perf = buildPerfSnapshotFromSsisExecution('pkg-daily-load', exec, {
      connectionId: '11111111-1111-1111-1111-111111111111',
      serverLabel: 'SQLPROD01'
    })

    expect(perf.source).toBe('ssisdb')
    expect(perf.executionId).toBe(48213)
    expect(perf.packageId).toBe('pkg-daily-load')
    expect(perf.totalDurationMs).toBe(45_000)
    expect(perf.totalRowsProcessed).toBe(142_000)
    expect(perf.dataFlowPaths).toHaveLength(1)
    expect(perf.dataFlowPaths[0]).toMatchObject({
      taskName: 'DFT Load Sales',
      sourceComponent: 'OLE DB Source',
      destinationComponent: 'FactSales',
      rowsSent: 142_000
    })

    // Heat map lookup works by both package_path and task name (case-insensitive) and Data Flow component name.
    const dftHeat = perf.heatMapByNodeId['dft load sales']
    expect(dftHeat).toBeDefined()
    expect(dftHeat!.durationMs).toBe(36_000)
    expect(dftHeat!.status).toBe('failed')
    expect(dftHeat!.heatTier).toBe('critical')
    expect(dftHeat!.baselineDurationMs).toBe(22_000)
    expect(dftHeat!.regressionSeverity).toBe('regression')
    expect(dftHeat!.rowsProcessed).toBe(142_000)

    const destHeat = perf.heatMapByNodeId['factsales']
    expect(destHeat).toBeDefined()
    expect(destHeat!.rowsProcessed).toBe(142_000)
  })

  it('switches to SSIS Studio, applies Heat Map overlay, and centers target task when package is open', async () => {
    const ws = makeWorkspace({
      solutionId: 'sol-2',
      name: 'FinanceSol',
      projectName: 'DailyETL',
      projectId: 'proj-daily',
      packages: [{ id: 'pkg-daily-load', name: 'LoadFacts.dtsx' }]
    })
    const { host } = createFakeStudioHost([ws])
    const switchTo = vi.fn()
    const bridge = new SsisDbStudioBridge({
      ssisStudio: host,
      workspace: { switchTo, ssisEnabled: true }
    })

    const result = await bridge.openInStudio({
      folder: 'Finance',
      project: 'DailyETL',
      package: 'LoadFacts.dtsx',
      executionId: 48213,
      execution: makeExecutionModel(),
      taskName: 'DFT Load Sales',
      taskPath: '\\Package\\DFT Load Sales'
    })

    expect(result.status).toBe('opened')
    if (result.status === 'opened') {
      expect(result.match.packageId).toBe('pkg-daily-load')
      expect(result.appliedTelemetry).toBe(true)
    }
    expect(switchTo).toHaveBeenCalledWith('ssis')
    expect(host.setActiveSolution).toHaveBeenCalledWith('sol-2')
    expect(host.setPerfSnapshot).toHaveBeenCalledWith(
      'pkg-daily-load',
      expect.objectContaining({ source: 'ssisdb', executionId: 48213 }),
      true
    )
    expect(host.navigateToSearchTarget).toHaveBeenCalledWith(
      expect.objectContaining({ packageId: 'pkg-daily-load', surface: 'controlFlow', nodeId: '\\Package\\DFT Load Sales' }),
      undefined,
      { openTimeline: true }
    )
    bridge.dispose()
  })

  it('prompts to open/import when package is not open, and auto-applies navigation + Heat Map once opened', async () => {
    const { host, setWorkspaces } = createFakeStudioHost([])
    const switchTo = vi.fn()
    const bridge = new SsisDbStudioBridge({
      ssisStudio: host,
      workspace: { switchTo, ssisEnabled: true }
    })

    const target = {
      folder: 'Finance',
      project: 'DailyETL',
      package: 'LoadFacts.dtsx',
      executionId: 48213,
      execution: makeExecutionModel(),
      taskName: 'DFT Load Sales'
    }

    const res = await bridge.openInStudio(target)
    expect(res).toEqual({ status: 'prompt', reason: 'not-open' })
    expect(bridge.getSnapshot().prompt?.reason).toBe('not-open')
    expect(host.navigateToSearchTarget).not.toHaveBeenCalled()

    // User clicks "Import from SSISDB or .ispac..."
    bridge.openImportForPrompt()
    expect(bridge.getSnapshot().prompt).toBeNull()
    expect(bridge.getSnapshot().deferredTarget).toEqual(target)
    expect(host.openImportModal).toHaveBeenCalledTimes(1)

    // Once the imported solution arrives in SSIS Studio, bridge automatically binds telemetry & navigates!
    setWorkspaces([makeWorkspace({
      solutionId: 'sol-imported',
      name: 'DailyETL',
      projectName: 'DailyETL',
      projectId: 'proj-imported',
      packages: [{ id: 'pkg-imported-load', name: 'LoadFacts.dtsx' }]
    })])

    await vi.waitFor(() => {
      expect(host.setPerfSnapshot).toHaveBeenCalledWith(
        'pkg-imported-load',
        expect.objectContaining({ source: 'ssisdb', executionId: 48213 }),
        true
      )
      expect(host.navigateToSearchTarget).toHaveBeenCalledWith(
        expect.objectContaining({ packageId: 'pkg-imported-load', nodeId: 'DFT Load Sales' }),
        undefined,
        { openTimeline: true }
      )
    })
    expect(bridge.getSnapshot().deferredTarget).toBeNull()
    bridge.dispose()
  })
})
