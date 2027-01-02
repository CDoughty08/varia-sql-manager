// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import type { SsisExecutionModel, SsisExecutionTask } from '../src/shared/ssis/schema'
import type { SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'
import { ssisPerfLimits } from '../src/shared/ssis-studio/perf'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import SsisStudioLinkDialog from '../src/renderer/src/ssis-studio/SsisStudioLinkDialog'
import { SsisDbOverlayChip } from '../src/renderer/src/ssis-studio/canvas/PackageDesignerTab'
import { initialSsisStudioSnapshot, type SsisStudioSnapshot } from '../src/renderer/src/ssis-studio/services/types'
import {
  buildPerfSnapshotFromSsisExecution,
  collectPerfFallbackCandidates,
  findControlFlowExecutableMatch,
  findControlFlowExecutableMatchByCandidates,
  findMatchingStudioPackage,
  findNameOnlyStudioCandidate,
  resolveStudioJumpTarget,
  SsisDbStudioBridge,
  type SsisDbBridgeStudioHost,
  type SsisExecutableMatchNode
} from '../src/renderer/src/ssis-studio/services/ssisdb-bridge'
import { ssisContribution } from '../src/renderer/src/contributions/ssis'
import { CommandService } from '../src/renderer/src/core/commands'
import { QuickInputService } from '../src/renderer/src/quickinput/QuickInputService'
import { SsisPlacesService } from '../src/renderer/src/ssis/SsisPlacesService'
import { workbenchFixture } from './fixtures/workbench'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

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
  const setImportModalOpen = (open: boolean) => {
    snap = { ...snap, importModalOpen: open }
    for (const listener of [...listeners]) listener()
  }
  return { host, setWorkspaces, setImportModalOpen }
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

    // Matches when .dtsx suffix is omitted or casing differs AND project matches.
    const matchNoExt = findMatchingStudioPackage([wsOther], { project: 'ArchiveETL', package: 'loadfacts' })
    expect(matchNoExt?.packageId).toBe('pkg-archive-load')

    // Project mismatch (e.g. generic Package.dtsx open in Unrelated.dtproj) MUST NOT auto-match!
    const wsUnrelatedDefault = makeWorkspace({
      solutionId: 'sol-3',
      name: 'UnrelatedSol',
      projectName: 'Unrelated',
      projectId: 'proj-unrelated',
      packages: [{ id: 'pkg-unrelated-default', name: 'Package.dtsx' }]
    })
    expect(findMatchingStudioPackage([wsUnrelatedDefault], { project: 'Sales ETL', package: 'Package' })).toBeUndefined()
    // Name-only candidate helper surfaces it strictly for explicit user confirmation.
    expect(findNameOnlyStudioCandidate([wsUnrelatedDefault], { project: 'Sales ETL', package: 'Package' })).toMatchObject({
      packageId: 'pkg-unrelated-default',
      projectName: 'Unrelated'
    })
  })

  it('treats a name-only match in an unrelated project as not-open prompt with explicit "use anyway" confirmation', async () => {
    const wsUnrelated = makeWorkspace({
      solutionId: 'sol-unrelated',
      name: 'UnrelatedSol',
      projectName: 'Unrelated',
      projectId: 'proj-unrelated',
      packages: [{ id: 'pkg-unrelated-default', name: 'Package.dtsx' }]
    })
    const { host } = createFakeStudioHost([wsUnrelated])
    const switchTo = vi.fn()
    const bridge = new SsisDbStudioBridge({
      ssisStudio: host,
      workspace: { switchTo, ssisEnabled: true }
    })

    const res = await bridge.openInStudio({
      folder: 'Sales',
      project: 'Sales ETL',
      package: 'Package.dtsx',
      executionId: 48213,
      execution: makeExecutionModel()
    })

    // Must NOT silently apply telemetry or navigate to Unrelated\Package.dtsx!
    expect(res.status).toBe('prompt')
    if (res.status === 'prompt') {
      expect(res.reason).toBe('not-open')
      expect(res.candidate?.packageId).toBe('pkg-unrelated-default')
    }
    expect(host.setPerfSnapshot).not.toHaveBeenCalled()
    expect(host.navigateToSearchTarget).not.toHaveBeenCalled()

    // SsisStudioLinkDialog surfaces the explicit "Use Package.dtsx (Unrelated) Anyway" button.
    const fixture = workbenchFixture()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: { ...fixture, ssisDbBridge: bridge } as unknown as Workbench,
        children: createElement(SsisStudioLinkDialog)
      }))
    })
    const useAnywayBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Use Package.dtsx (Unrelated) Anyway'))
    expect(useAnywayBtn).toBeTruthy()
    await act(async () => { useAnywayBtn!.click() })
    expect(host.setPerfSnapshot).toHaveBeenCalledWith('pkg-unrelated-default', expect.objectContaining({ executionId: 48213 }), true)
    expect(host.navigateToSearchTarget).toHaveBeenCalledWith(expect.objectContaining({ packageId: 'pkg-unrelated-default' }), undefined, { openTimeline: true })
    act(() => root.unmount())
    container.remove()
    fixture.dispose()
    bridge.dispose()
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

  it('H2: strips leading/trailing backslashes on refIds, indexes braced+bare GUIDs, and prevents Data Flow names from overwriting Control Flow Heat Map entries', () => {
    const exec = makeExecutionModel()
    const withGuid: SsisExecutionModel = {
      ...exec,
      tasks: [
        {
          path: '\\Package\\DFT Load Sales\\',
          name: 'DFT Load Sales',
          started: '2026-12-11T02:00:08.600+00:00',
          ended: '2026-12-11T02:00:44.600+00:00',
          durationMs: 36_000,
          usualMs: 22_000,
          runs: 1,
          failed: true,
          executableGuid: '{12345678-1234-1234-1234-1234567890AB}'
        },
        {
          path: '\\Package\\FactSales',
          name: 'FactSales',
          started: '2026-12-11T02:00:00.500+00:00',
          ended: '2026-12-11T02:00:02.500+00:00',
          durationMs: 2_000,
          runs: 1,
          failed: false
        }
      ],
      dataFlows: [
        // Destination component shares bare name "FactSales" with the Control Flow task above.
        {
          task: 'DFT Load Sales',
          path: 'Src -> FactSales',
          sourceComponent: 'OLE DB Source',
          destinationComponent: 'FactSales',
          rowsSent: 142_000,
          buffers: 14
        }
      ]
    }

    const perf = buildPerfSnapshotFromSsisExecution('pkg-daily-load', withGuid)
    // Leading/trailing backslashes stripped on spans & nodeIds.
    const cfFactSpan = perf.spans.find(s => s.executableName === 'FactSales')!
    expect(cfFactSpan.nodeId).toBe('Package\\FactSales')
    expect(cfFactSpan.executablePath).toBe('Package\\FactSales')

    // Both braced and bare GUID + stripped refId resolve to the Control Flow task.
    const byBare = perf.heatMapByNodeId['12345678-1234-1234-1234-1234567890ab']
    const byBraced = perf.heatMapByNodeId['{12345678-1234-1234-1234-1234567890ab}']
    const byRefId = perf.heatMapByNodeId['package\\dft load sales']
    expect(byBare?.durationMs).toBe(36_000)
    expect(byBraced?.durationMs).toBe(36_000)
    expect(byRefId?.durationMs).toBe(36_000)

    // Control Flow exact refId for "Package\\FactSales" (2_000ms) is NOT overwritten by Data Flow component "FactSales" (36_000ms).
    expect(perf.heatMapByNodeId['package\\factsales']?.durationMs).toBe(2_000)
    // M2: Data Flow component populates standard .dtsx refId `executablePath` (`Package\DFT Load Sales\FactSales`) and indexes it cleanly without colliding.
    const dfCompMetric = perf.nodeMetrics.find(m => m.surface === 'dataFlow' && m.executableName === 'FactSales')!
    expect(dfCompMetric.executablePath).toBe('Package\\DFT Load Sales\\FactSales')
    expect(perf.heatMapByNodeId['package\\dft load sales\\factsales']?.rowsProcessed).toBe(142_000)
    // Scoped Data Flow key still resolves to the component metric.
    expect(perf.heatMapByNodeId['12345678-1234-1234-1234-1234567890ab::factsales']?.rowsProcessed).toBe(142_000)
  })

  it('M4: superseded locateSolutionForPrompt rejection or resolution does not clobber a newer openInStudio prompt or busy state', async () => {
    const { host } = createFakeStudioHost([])
    let rejectPicker!: (err: Error) => void
    ;(host.openSolution as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectPicker = reject })
    )
    const bridge = new SsisDbStudioBridge({
      ssisStudio: host,
      workspace: { switchTo: vi.fn(), ssisEnabled: true }
    })

    const targetA = { folder: 'Finance', project: 'DailyETL', package: 'PkgA.dtsx', executionId: 101 }
    const targetB = { folder: 'Finance', project: 'DailyETL', package: 'PkgB.dtsx', executionId: 102 }

    await bridge.openInStudio(targetA)
    const locatePromise = bridge.locateSolutionForPrompt()
    // While the first picker is pending, user triggers a brand new openInStudio for PkgB (opens prompt B).
    await bridge.openInStudio(targetB)
    expect(bridge.getSnapshot().prompt?.target).toEqual(targetB)

    // Now the stale first picker rejects: it must NOT clear prompt B!
    rejectPicker(new Error('Canceled'))
    await locatePromise
    expect(bridge.getSnapshot().prompt?.target).toEqual(targetB)
    bridge.dispose()
  })

  it('H3: clears deferredTarget on import modal close, unrelated open, dismissPrompt, TTL expiry, and aborts stale async fetches', async () => {
    const { host, setWorkspaces, setImportModalOpen } = createFakeStudioHost([])
    const bridge = new SsisDbStudioBridge({
      ssisStudio: host,
      workspace: { switchTo: vi.fn(), ssisEnabled: true },
      deferredTtlMs: 40
    })

    const target = { folder: 'Finance', project: 'DailyETL', package: 'LoadFacts.dtsx', executionId: 48213 }

    // 1. Import modal closed without matching clears deferredTarget.
    await bridge.openInStudio(target)
    bridge.openImportForPrompt()
    expect(bridge.getSnapshot().deferredTarget).toEqual(target)
    setImportModalOpen(true)
    setImportModalOpen(false)
    expect(bridge.getSnapshot().deferredTarget).toBeNull()

    // 2. locateSolutionForPrompt resolving without a matching package clears deferredTarget.
    await bridge.openInStudio(target)
    const unrelated = makeWorkspace({
      solutionId: 'sol-unrelated', name: 'Other', projectName: 'OtherProj', projectId: 'p-other',
      packages: [{ id: 'pkg-other', name: 'Different.dtsx' }]
    })
    ;(host.openSolution as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      setWorkspaces([unrelated])
      return unrelated
    })
    await bridge.locateSolutionForPrompt()
    expect(bridge.getSnapshot().deferredTarget).toBeNull()

    // 3. dismissPrompt clears both prompt and any deferredTarget.
    await bridge.openInStudio(target)
    bridge.openImportForPrompt()
    bridge.dismissPrompt()
    expect(bridge.getSnapshot().prompt).toBeNull()
    expect(bridge.getSnapshot().deferredTarget).toBeNull()

    // 4. Bounded TTL auto-clears deferredTarget if never matched.
    await bridge.openInStudio(target)
    bridge.openImportForPrompt()
    expect(bridge.getSnapshot().deferredTarget).toEqual(target)
    await vi.waitFor(() => {
      expect(bridge.getSnapshot().deferredTarget).toBeNull()
    }, { timeout: 500 })

    // 5. Monotonic linkSeq aborts stale in-flight executionSsis fetch if a newer openInStudio arrives.
    const matchingWs = makeWorkspace({
      solutionId: 'sol-daily', name: 'Daily', projectName: 'DailyETL', projectId: 'p-daily',
      packages: [{ id: 'pkg-daily-load', name: 'LoadFacts.dtsx' }]
    })
    setWorkspaces([matchingWs])
    let resolveSlowFetch!: (val: { ok: true; value: { model: SsisExecutionModel; elapsedMs: number } }) => void
    const executionSsis = vi.fn(() => new Promise<{ ok: true; value: { model: SsisExecutionModel; elapsedMs: number } }>(resolve => {
      resolveSlowFetch = resolve
    }))
    const bridge2 = new SsisDbStudioBridge({
      ssisStudio: host,
      workspace: { switchTo: vi.fn(), ssisEnabled: true },
      api: { executionSsis }
    })
    const firstPromise = bridge2.openInStudio({
      ...target,
      connectionId: '11111111-1111-1111-1111-111111111111',
      executionId: 100
    })
    // Trigger a newer immediate link (with inline execution model) before the slow fetch completes.
    const newerExec = makeExecutionModel()
    await bridge2.openInStudio({ ...target, executionId: 48213, execution: newerExec })
    const callsAfterNewer = (host.setPerfSnapshot as ReturnType<typeof vi.fn>).mock.calls.length

    // Now resolve the stale slow fetch: it must abort and NOT overwrite the newer snapshot/navigation!
    resolveSlowFetch({ ok: true, value: { model: { ...newerExec, overview: { ...newerExec.overview, id: 100 } }, elapsedMs: 5 } })
    await firstPromise
    expect((host.setPerfSnapshot as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsAfterNewer)

    bridge.dispose()
    bridge2.dispose()
  })

  it('M1: findControlFlowExecutableMatch handles root-stripped relative refIds, unambiguous leaf names, and rejects ambiguous/missing targets', () => {
    const tree: readonly SsisExecutableMatchNode[] = [
      {
        id: 'seq-1',
        dtsId: '{11111111-1111-1111-1111-111111111111}',
        refId: 'Package\\Sequence Main',
        objectName: 'Sequence Main',
        executables: [
          {
            id: 'dft-sales',
            dtsId: '{22222222-2222-2222-2222-222222222222}',
            refId: 'Package\\Sequence Main\\DFT Load Sales',
            objectName: 'DFT Load Sales',
            executables: []
          },
          {
            id: 'dup-1',
            dtsId: '{33333333-3333-3333-3333-333333333333}',
            refId: 'Package\\Sequence Main\\Log Step',
            objectName: 'Log Step',
            executables: []
          }
        ]
      },
      {
        id: 'dup-2',
        dtsId: '{44444444-4444-4444-4444-444444444444}',
        refId: 'Package\\Cleanup\\Log Step',
        objectName: 'Log Step',
        executables: []
      }
    ]

    // Root-stripped relative path (`\LoadFacts\Sequence Main\DFT Load Sales` matches `Package\Sequence Main\DFT Load Sales`).
    expect(findControlFlowExecutableMatch(tree, '\\LoadFacts\\Sequence Main\\DFT Load Sales')?.id).toBe('dft-sales')
    // Unambiguous leaf name fallback.
    expect(findControlFlowExecutableMatch(tree, '\\OtherRoot\\Nested\\DFT Load Sales')?.id).toBe('dft-sales')
    // Exact GUID (bare or braced).
    expect(findControlFlowExecutableMatch(tree, '22222222-2222-2222-2222-222222222222')?.id).toBe('dft-sales')
    // Ambiguous bare name returns undefined rather than picking the wrong node.
    expect(findControlFlowExecutableMatch(tree, 'Log Step')).toBeUndefined()
    // Missing node returns undefined so callers never select a phantom node ID.
    expect(findControlFlowExecutableMatch(tree, '\\Package\\DoesNotExist')).toBeUndefined()

    // Mismatched DTSID (`{BBBB...}`) falls back through ordered candidates to normalized path and unambiguous name.
    const localTree: readonly SsisExecutableMatchNode[] = [
      { id: 'n1', dtsId: '{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}', refId: 'Package\\Load facts', objectName: 'Load facts', executables: [] }
    ]
    const jump = resolveStudioJumpTarget(
      { solutionId: 'sol-1', projectId: 'proj-1', packageId: 'pkg-1', packageName: 'LoadFacts.dtsx', score: 100 },
      {
        executionId: 48213,
        folder: 'Finance',
        project: 'DailyETL',
        package: 'LoadFacts.dtsx',
        taskDtsId: '{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}',
        taskPath: '\\Package\\Load facts',
        taskName: 'Load facts',
        surface: 'controlFlow'
      }
    )
    expect(jump.nodeId).toBe('{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}')
    expect(jump.nodeCandidates).toEqual([
      '{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}',
      '\\Package\\Load facts',
      'Load facts'
    ])
    expect(findControlFlowExecutableMatch(localTree, jump.nodeId!)).toBeUndefined()
    expect(findControlFlowExecutableMatchByCandidates(localTree, jump.nodeCandidates!)?.id).toBe('n1')
    // Also falls back to unambiguous name when both DTSID and path differ.
    expect(findControlFlowExecutableMatchByCandidates(localTree, [
      '{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}',
      '\\OtherRoot\\MovedContainer\\Load facts',
      'Load facts'
    ])?.id).toBe('n1')

    // Data Flow timeline click fallback: mismatched parent DTSID (`{BBBB...}`) resolves local Data Flow task via perfSnapshot path/name.
    const dfPerf = buildPerfSnapshotFromSsisExecution('pkg-1', {
      ...makeExecutionModel(),
      tasks: [{
        path: '\\Package\\DFT Load Sales',
        name: 'DFT Load Sales',
        started: '2026-12-11T02:00:08.600+00:00',
        ended: '2026-12-11T02:00:44.600+00:00',
        durationMs: 36_000,
        runs: 1,
        failed: false,
        executableGuid: '{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}'
      }]
    })
    const localDfTasks: readonly SsisExecutableMatchNode[] = [
      { id: 'df-1', dtsId: '{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}', refId: 'Package\\DFT Load Sales', objectName: 'DFT Load Sales', executables: [] }
    ]
    const dfCandidates = collectPerfFallbackCandidates(dfPerf, 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb')
    expect(findControlFlowExecutableMatchByCandidates(localDfTasks, ['bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', ...dfCandidates])?.id).toBe('df-1')
  })

  it('M6: ssis.compareExecutions disables on non-execution context menu rows and bails out cleanly without opening QuickPick', async () => {
    const commands = new CommandService()
    const quickShow = vi.fn()
    let execSelected = false
    const selectedExecution = vi.fn(async () => undefined)
    const docId = 'ops-doc-1'
    const connId = '11111111-1111-1111-1111-111111111111'

    const disposable = ssisContribution({
      commands,
      explorer: { menuNode: () => undefined, getSnapshot: () => ({ selected: undefined }) } as never,
      ssisProperties: { get: () => undefined, canRefresh: () => false, canEditReferences: () => false, canRemoveReference: () => false } as never,
      ssisCatalogProperties: {} as never,
      ssisExecute: { canExecute: () => false, canStop: () => false, canRefresh: () => false } as never,
      ssisExplorer: { runningExecutionId: () => undefined } as never,
      ssisPlaces: { run: () => undefined, package: () => undefined } as never,
      operations: {
        get: (id?: string) => (id === docId ? { id: docId, connectionId: connId } : undefined),
        connected: () => true,
        place: () => ({ kind: 'list', key: 'list-1' }),
        actionPlace: () => ({ kind: 'list', key: 'list-1' }),
        executionSelected: () => execSelected,
        selectedExecution,
        stoppable: () => false,
        placeRefreshable: () => false,
        pausable: () => false,
        canGoBack: () => false,
        canGoForward: () => false
      } as never,
      documents: { getSnapshot: () => ({ activeId: docId }), active: { connectionId: connId }, get: () => undefined, focusActive: vi.fn() } as never,
      connections: { isLiveSqlServer: () => true, get: () => ({ id: connId, generation: 1, targetId: 'finance' }) } as never,
      settings: { getSnapshot: () => ({ values: { 'queryResults.grid.copyColumnHeaders': true } }) } as never,
      quickInput: { show: quickShow, setAnswer: vi.fn() } as never
    })

    // Context menu target on a non-execution Validation row -> disabled!
    const ctxArgs = { tabId: docId, target: { kind: 'output' as const } }
    expect(commands.canRun('ssis.compareExecutions', ctxArgs as never)).toBe(false)

    // Pending row looks selectable, then resolves to Validation (selectedExecution returns undefined after posting notice) -> bails out without opening QuickPick!
    execSelected = true
    expect(commands.canRun('ssis.compareExecutions', ctxArgs as never)).toBe(true)
    await commands.run('ssis.compareExecutions', ctxArgs as never)
    expect(selectedExecution).toHaveBeenCalledWith(docId)
    expect(quickShow).not.toHaveBeenCalled()

    disposable.dispose()
  })

  it('never falls back to the selected or only server for Compare on an SSIS candidate', async () => {
    const commands = new CommandService()
    const show = vi.fn()
    const serverA = { kind: 'ssisCatalog', connectionId: 'A' }
    const servers = new Set(['A', 'B'])
    const disposable = ssisContribution({
      commands, quickInput: { show },
      documents: { getSnapshot: () => ({ activeId: 'candidate' }), active: { kind: 'ssisCandidate', connectionId: 'B' } },
      operations: { get: () => undefined },
      connections: { isLiveSqlServer: (id: string) => servers.has(id), liveSqlServer: () => [...servers].map(id => ({ id })) },
      explorer: { getSnapshot: () => ({}), menuNode: () => servers.has('B') ? serverA : undefined }
    } as never)
    try {
      for (const connected of [true, false]) {
        if (!connected) servers.delete('B')
        expect(commands.canRun('ssis.compareExecutions')).toBe(false)
        await commands.run('ssis.compareExecutions')
        expect(show).not.toHaveBeenCalled()
        expect(commands.canRun('ssis.compareExecutions', { target: { kind: 'explorer', node: serverA } } as never)).toBe(true)
      }
    } finally {
      disposable.dispose()
      commands.dispose()
    }
  })

  it.each(['unchanged', 'preview', 'changed preview', 'closed', 'disconnected', 'place', 'handle', 'target', 'generation'])(
    'binds Compare With to the original tab or focused preview and server (%s)', async change => {
      const commands = new CommandService()
      const quickInput = new QuickInputService({ capture: () => undefined, restore: () => {} })
      const args = { tabId: 'run-tab', ssisExecutionId: 48213 }
      const connection = { id: 'handle-1', targetId: 'finance', generation: 1 }
      const source = { id: args.tabId, connectionId: connection.id, fixedExecutionId: args.ssisExecutionId }
      const openCompare = vi.fn(), focusActive = vi.fn()
      let open = true, connected = false, key = 'run-1'
      const disposable = ssisContribution({
        commands, quickInput,
        documents: { getSnapshot: () => ({ activeId: args.tabId }), focusActive },
        connections: { isLiveSqlServer: () => true, get: () => connection },
        operations: {
          get: (id?: string) => open && id === source.id ? source : undefined,
          connected: () => connected,
          place: () => change.includes('preview') ? { kind: 'list', key: 'list-1' } : { kind: 'execution', key, executionId: source.fixedExecutionId },
          actionPlace: () => ({ kind: 'execution', key, executionId: source.fixedExecutionId }),
          openCompare
        },
        ssisPlaces: { run: () => ({ model: { runs: [{ id: 48210, status: 7 }] } }) }
      } as never)
      try {
        // A live handle alone cannot authorize a detached execution tab.
        expect(commands.canRun('ssis.compareExecutions', args)).toBe(false)
        connected = true
        await commands.run('ssis.compareExecutions', args)
        expect(quickInput.getSnapshot().rows.map(row => row.item.id)).toEqual(['48210'])
        if (change === 'closed') open = false
        if (change === 'disconnected') connected = false
        if (change === 'place' || change === 'changed preview') key = 'run-2'
        if (change === 'handle') source.connectionId = 'handle-2'
        if (change === 'target') connection.targetId = 'warehouse'
        if (change === 'generation') connection.generation++
        quickInput.accept(0)
        if (change === 'unchanged' || change === 'preview') {
          expect(openCompare).toHaveBeenCalledWith('handle-1', 48210, 48213, source.id)
          expect(focusActive).toHaveBeenCalledOnce()
        } else {
          expect(openCompare).not.toHaveBeenCalled()
          expect(focusActive).not.toHaveBeenCalled()
          expect(commands.getSnapshot().kind).toBe('warning')
        }
        if (!open) expect(commands.canRun('ssis.compareExecutions', args)).toBe(false)
      } finally {
        disposable.dispose()
        quickInput.dispose()
        commands.dispose()
      }
    }
  )

  it('compares two runs picked one after the other, or typed as a pair, for the tab that asked', async () => {
    const commands = new CommandService()
    const quickInput = new QuickInputService({ capture: () => undefined, restore: () => {} })
    const connection = { id: 'handle-1', targetId: 'finance', generation: 1 }, openCompare = vi.fn()
    const disposable = ssisContribution({
      commands, quickInput,
      documents: { getSnapshot: () => ({ activeId: 'runs-tab' }), focusActive: vi.fn() },
      connections: { isLiveSqlServer: () => true, get: () => connection },
      operations: {
        get: (id?: string) => id === 'runs-tab' ? { id, connectionId: connection.id } : undefined, connected: () => true,
        place: () => ({ kind: 'package', key: 'package-1' }), actionPlace: () => ({ kind: 'package', key: 'package-1' }), openCompare
      },
      ssisPlaces: { package: () => ({ model: { runs: [
        { id: 48213, status: 4, started: '2026-01-01T10:00:00Z', ended: '2026-01-01T10:00:12Z' }, { id: 48210, status: 7 }
      ] } }) }
    } as never)
    try {
      await commands.run('ssis.compareExecutions', { tabId: 'runs-tab' })
      quickInput.accept(1)
      expect(quickInput.getSnapshot().rows.map(row => row.item.id)).toEqual(['48213'])
      quickInput.accept(0)
      expect(openCompare.mock.calls).toEqual([['handle-1', 48210, 48213, 'runs-tab']])
      await commands.run('ssis.compareExecutions', { tabId: 'runs-tab' })
      quickInput.setValue('48209 48213', 'end')
      quickInput.accept(0)
      expect(openCompare.mock.calls.at(-1)).toEqual(['handle-1', 48209, 48213, 'runs-tab'])
      await commands.run('ssis.compareExecutions', { tabId: 'runs-tab' })
      quickInput.setValue('48', 'end')
      expect(quickInput.getSnapshot().rows.map(row => row.item.id)).toEqual(['48', '48213', '48210'])
      quickInput.setValue('12', 'end')
      expect(quickInput.getSnapshot().rows.map(row => row.item.id)).toEqual(['12'])
      quickInput.accept()
      quickInput.setValue('12', 'end')
      expect(quickInput.getSnapshot().rows).toHaveLength(0)
      quickInput.setValue('048210', 'end')
      expect(quickInput.getSnapshot().rows.map(row => row.item.id)).toEqual(['48210'])
      quickInput.accept()
      expect(openCompare.mock.calls.at(-1)).toEqual(['handle-1', 12, 48210, 'runs-tab'])
    } finally {
      disposable.dispose()
      quickInput.dispose()
      commands.dispose()
    }
  })

  it('caps nodeMetrics at ssisPerfLimits.maxNodeMetrics (2,000) and records a truncation warning at the caps', () => {
    const tasks: SsisExecutionTask[] = Array.from({ length: 1000 }, (_, i) => ({
      path: `\\Package\\Task_${i}`,
      name: `Task_${i}`,
      started: '2026-12-11T02:00:00.000Z',
      ended: '2026-12-11T02:00:01.000Z',
      durationMs: 1000 + i,
      runs: 1,
      failed: false
    }))
    const dataFlows = Array.from({ length: 1000 }, (_, i) => ({
      task: `Task_${i}`,
      path: `Path_${i}`,
      sourceComponent: `Src_${i}`,
      destinationComponent: `Dst_${i}`,
      rowsSent: 1000 + i,
      buffers: 2
    }))
    const exec: SsisExecutionModel = {
      ...makeExecutionModel(),
      tasks,
      dataFlows
    }

    const perf = buildPerfSnapshotFromSsisExecution('pkg-cap', exec)
    expect(perf.nodeMetrics.length).toBeLessThanOrEqual(ssisPerfLimits.maxNodeMetrics)
    expect(perf.nodeMetrics.length).toBe(ssisPerfLimits.maxNodeMetrics)
    expect(perf.warnings.some(w => w.includes('truncated node metrics'))).toBe(true)
  })

  it('opens QuickPick immediately with busy feedback for Operations list Compare With..., loads runs, surfaces errors, and cancels on close', async () => {
    const docId = 'ops-doc-list'
    const connId = '11111111-1111-1111-1111-111111111111'

    const setup = (
      packageRunsSsis: ReturnType<typeof vi.fn>,
      cancelSsis = vi.fn(async () => ({ ok: true as const, value: { cancelled: 1 } }))
    ) => {
      const commands = new CommandService()
      const quickInput = new QuickInputService({ capture: () => undefined, restore: () => {} })
      const ssisPlaces = new SsisPlacesService({
        api: {
          executionSsis: vi.fn() as never,
          packageRunsSsis: packageRunsSsis as never,
          cancelSsis: cancelSsis as never
        },
        newId: () => 'req-compare-runs-1'
      })
      const openCompare = vi.fn()
      const disposable = ssisContribution({
        commands,
        explorer: { menuNode: () => undefined, getSnapshot: () => ({ selected: undefined }) } as never,
        ssisProperties: { get: () => undefined, canRefresh: () => false, canEditReferences: () => false, canRemoveReference: () => false } as never,
        ssisCatalogProperties: {} as never,
        ssisExecute: { canExecute: () => false, canStop: () => false, canRefresh: () => false } as never,
        ssisExplorer: { runningExecutionId: () => undefined } as never,
        ssisPlaces: ssisPlaces as never,
        operations: {
          get: (id?: string) => (id === docId ? { id: docId, connectionId: connId } : undefined),
          connected: () => true,
          place: () => ({ kind: 'list', key: 'list-1' }),
          actionPlace: () => ({ kind: 'list', key: 'list-1' }),
          executionSelected: () => true,
          selectedExecution: vi.fn(async () => ({ connectionId: connId, executionId: 48213, folder: 'Finance', project: 'DailyETL', package: 'LoadFacts.dtsx' })),
          openCompare,
          stoppable: () => false,
          placeRefreshable: () => false,
          pausable: () => false,
          canGoBack: () => false,
          canGoForward: () => false
        } as never,
        documents: { getSnapshot: () => ({ activeId: docId }), active: { connectionId: connId }, get: () => undefined, focusActive: vi.fn() } as never,
        connections: { isLiveSqlServer: () => true, get: () => ({ id: connId, generation: 1, targetId: 'finance' }) } as never,
        settings: { getSnapshot: () => ({ values: { 'queryResults.grid.copyColumnHeaders': true } }) } as never,
        quickInput: quickInput as never
      })
      return {
        commands,
        quickInput,
        openCompare,
        cancelSsis,
        cleanup: () => { disposable.dispose(); quickInput.dispose(); ssisPlaces.dispose() }
      }
    }

    // 1. Opens immediately in busy/loading state, then populates runs once packageRunsSsis resolves.
    let resolveRuns!: (value: unknown) => void
    const pendingRuns = new Promise(resolve => { resolveRuns = resolve })
    const apiOk = vi.fn(() => pendingRuns)
    const s1 = setup(apiOk)
    await s1.commands.run('ssis.compareExecutions', { tabId: docId, target: { kind: 'output' } } as never)
    expect(s1.quickInput.getSnapshot().visible).toBe(true)
    expect(s1.quickInput.getSnapshot().loading).toBe(true)
    expect(s1.quickInput.getSnapshot().busy).toBe(true)
    expect(apiOk).toHaveBeenCalledWith(expect.objectContaining({ connectionId: connId, folder: 'Finance', project: 'DailyETL', package: 'LoadFacts.dtsx' }))
    s1.quickInput.setValue('12', 'end')
    expect(s1.quickInput.getSnapshot().rows.map(row => row.item.id)).toEqual(['12'])

    resolveRuns({
      ok: true,
      value: {
        elapsedMs: 12,
        model: {
          folder: 'Finance',
          project: 'DailyETL',
          package: 'LoadFacts.dtsx',
          truncated: false,
          now: '2026-12-11T03:00:00Z',
          runs: [
            { id: 48213, status: 4, started: '2026-12-11T02:00:00Z', ended: '2026-12-11T02:00:45Z' },
            { id: 48210, status: 7, started: '2026-12-10T02:00:00Z', ended: '2026-12-10T02:00:30Z' },
            { id: 48209, status: 7, started: '2026-12-09T02:00:00Z', ended: '2026-12-09T02:00:28Z' }
          ]
        }
      }
    })
    await vi.waitFor(() => {
      expect(s1.quickInput.getSnapshot().loading).toBe(false)
    })
    expect(s1.quickInput.getSnapshot().busy).toBe(false)
    expect(s1.quickInput.getSnapshot().rows.map(row => row.item.id)).toEqual(['12'])
    s1.quickInput.setValue('', 'end')
    // Excludes the selected target #48213 and offers the remaining candidate runs #48210 and #48209.
    expect(s1.quickInput.getSnapshot().rows.map(row => row.item.id)).toEqual(['48210', '48209'])
    s1.cleanup()

    // 2. Surfaces catalog/IPC errors cleanly instead of silently showing an empty list.
    const apiErr = vi.fn(async () => ({ ok: false as const, error: 'Catalog offline' }))
    const s2 = setup(apiErr)
    await s2.commands.run('ssis.compareExecutions', { tabId: docId, target: { kind: 'output' } } as never)
    await vi.waitFor(() => {
      expect(s2.quickInput.getSnapshot().loading).toBe(false)
    })
    expect(s2.quickInput.getSnapshot().busy).toBe(false)
    expect(s2.quickInput.getSnapshot().message?.severity).toBe('error')
    expect(s2.quickInput.getSnapshot().message?.text).toContain('Catalog offline')
    s2.cleanup()

    // 3. Closing the picker before the read returns cancels the in-flight SSIS request and ignores the late response.
    let resolveLate!: (value: unknown) => void
    const apiSlow = vi.fn(() => new Promise(resolve => { resolveLate = resolve }))
    const s3 = setup(apiSlow)
    await s3.commands.run('ssis.compareExecutions', { tabId: docId, target: { kind: 'output' } } as never)
    expect(s3.quickInput.getSnapshot().visible).toBe(true)
    s3.quickInput.hide('cancel')
    expect(s3.cancelSsis).toHaveBeenCalledWith(['req-compare-runs-1'])
    resolveLate({ ok: true, value: { elapsedMs: 100, model: { runs: [{ id: 48210, status: 7 }] } } })
    await Promise.resolve()
    expect(s3.quickInput.getSnapshot().visible).toBe(false)
    s3.cleanup()

    // 4. On QuickInputService's 30 s load timeout, signal aborts while the picker stays open and answerBusy clears cleanly.
    vi.useFakeTimers()
    try {
      const apiHang = vi.fn(() => new Promise(() => {}))
      const s4 = setup(apiHang)
      await s4.commands.run('ssis.compareExecutions', { tabId: docId, target: { kind: 'output' } } as never)
      expect(s4.quickInput.getSnapshot().visible).toBe(true)
      expect(s4.quickInput.getSnapshot().busy).toBe(true)
      await vi.advanceTimersByTimeAsync(30_001)
      expect(s4.quickInput.getSnapshot().visible).toBe(true)
      expect(s4.quickInput.getSnapshot().loading).toBe(false)
      expect(s4.quickInput.getSnapshot().busy).toBe(false)
      expect(s4.quickInput.getSnapshot().message?.severity).toBe('error')
      s4.cleanup()
    } finally {
      vi.useRealTimers()
    }
  })

  it('SsisStudioLinkDialog studio-disabled prompt shows the exact settings catalogue path and opens Options at ssisStudio.enabled', () => {
    const fixture = workbenchFixture()
    const execSpy = vi.spyOn(fixture.commands, 'execute').mockResolvedValue(true)
    ;(fixture.ssisDbBridge as unknown as { publish: (s: unknown) => void }).publish({
      prompt: {
        reason: 'studio-disabled',
        target: {
          executionId: 48213,
          folder: 'Finance',
          project: 'DailyETL',
          package: 'LoadFacts.dtsx'
        }
      },
      deferredTarget: null,
      busy: false
    })

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(SsisStudioLinkDialog)
      }))
    })

    expect(container.textContent).toContain('Tools › Options › SQL Server Integration Services › General (Enable SSIS Studio workspace)')
    expect(container.textContent).not.toContain('Tools › Options › SSIS Studio')
    const openOptionsBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Open Options'))!
    expect(openOptionsBtn).toBeTruthy()
    act(() => { openOptionsBtn.click() })
    expect(execSpy).toHaveBeenCalledWith('preferences.options', { setting: 'ssisStudio.enabled' }, 'api')
    expect(fixture.ssisDbBridge.getSnapshot().prompt).toBeNull()

    act(() => root.unmount())
    container.remove()
    fixture.dispose()
  })

  it('wires openTimeline navigation, SSISDB overlay chip + dismiss, and Heat Map snapshot state on SsisStudioService', () => {
    const fixture = workbenchFixture()
    const snapshot = buildPerfSnapshotFromSsisExecution('pkg-daily-load', makeExecutionModel())
    fixture.ssisStudio.setPerfSnapshot('pkg-daily-load', snapshot, true)
    expect(fixture.ssisStudio.getSnapshot().perfByPackage['pkg-daily-load']?.executionId).toBe(48213)
    expect(fixture.ssisStudio.getSnapshot().heatMapEnabledByPackage['pkg-daily-load']).toBe(true)

    fixture.ssisStudio.navigateToSearchTarget(
      { packageId: 'pkg-daily-load', surface: 'controlFlow', nodeId: '\\Package\\DFT Load Sales' },
      undefined,
      { openTimeline: true }
    )
    expect(fixture.ssisStudio.getSnapshot().pendingNavigationTarget).toMatchObject({
      target: { packageId: 'pkg-daily-load', surface: 'controlFlow', nodeId: '\\Package\\DFT Load Sales' },
      openTimeline: true
    })

    // Render the real floating SSISDB overlay chip and test both Timeline and Dismiss buttons.
    const onOpenTimeline = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    act(() => {
      root.render(createElement(SsisDbOverlayChip, {
        executionId: snapshot.executionId!,
        statusLabel: snapshot.statusLabel,
        onOpenTimeline,
        onDismiss: () => fixture.ssisStudio.setPerfSnapshot('pkg-daily-load', null)
      }))
    })
    expect(container.textContent).toContain('SSISDB #48213')
    expect(container.textContent).toContain('Failed')
    const timelineBtn = container.querySelector<HTMLButtonElement>('.ssis-ssisdb-overlay-action')!
    act(() => timelineBtn.click())
    expect(onOpenTimeline).toHaveBeenCalledTimes(1)

    const dismissBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Dismiss SSISDB execution 48213 overlay"]')!
    act(() => dismissBtn.click())
    expect(fixture.ssisStudio.getSnapshot().perfByPackage['pkg-daily-load']).toBeUndefined()

    act(() => root.unmount())
    container.remove()
    fixture.dispose()
  })
})
