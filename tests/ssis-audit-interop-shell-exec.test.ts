// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CommandService } from '../src/renderer/src/core/commands'
import { KeybindingService } from '../src/renderer/src/core/keybindings'
import { contextRecord } from '../src/shared/commands/context-keys'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { resolveMenu } from '../src/renderer/src/menus/resolve'
import { WorkspaceService } from '../src/renderer/src/services/workspace'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import ProjectParamsTab from '../src/renderer/src/ssis-studio/ProjectParamsTab'
import VariablesDock from '../src/renderer/src/ssis-studio/VariablesDock'
import SolutionExplorer from '../src/renderer/src/ssis-studio/SolutionExplorer'
import ConnectionManagersTray from '../src/renderer/src/ssis-studio/ConnectionManagersTray'
import ConnectionManagersTab from '../src/renderer/src/ssis-studio/ConnectionManagersTab'
import SsisPerfImportModal from '../src/renderer/src/ssis-studio/SsisPerfImportModal'
import SsisSearchDock from '../src/renderer/src/ssis-studio/SsisSearchDock'
import ProblemsPanel from '../src/renderer/src/ssis-studio/ProblemsPanel'
import RunBar from '../src/renderer/src/ssis-studio/RunBar'
import ExecutionOutputLog, {
  buildBaseExecutionOutputGroups,
  enrichExecutionOutputGroups,
  type ExecutionOutputLogEntry
} from '../src/renderer/src/ssis-studio/ExecutionOutputLog'
import ExecutionTimelineDock from '../src/renderer/src/ssis-studio/ExecutionTimelineDock'
import {
  buildDataViewerMarksFromMatches,
  computeViewerDisplayOrder,
  createDataViewerRowMap,
  DataViewerSource,
  findDataViewerMatches
} from '../src/renderer/src/ssis-studio/DataViewerGrid'
import {
  buildLiveLocalPerfSnapshot,
  buildLocalPerfSnapshot,
  computeCriticalPath,
  ssisPerfLimits,
  type RawPerfInterval,
  type SsisPerfSnapshot
} from '../src/shared/ssis-studio/perf'
import type { SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'
import type { SsisProjectParamsSnapshot, SsisPackageVariablesSnapshot } from '../src/shared/ssis-studio/expressions'
import type { SsisExecutionTargetsSnapshot, SsisPortabilityReport } from '../src/shared/ssis-studio/portability'
import type { SsisSolutionSearchResult } from '../src/shared/ssis-studio/search'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'
import type { FakeLiveHandle } from './fixtures/live-handle'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: { root: Root; host: HTMLDivElement }[] = []

function mount(node: ReturnType<typeof createElement>): { root: Root; host: HTMLDivElement } {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => { root.render(node) })
  const entry = { root, host }
  roots.push(entry)
  return entry
}

async function flush() {
  await act(async () => {
    await new Promise(resolveFn => setTimeout(resolveFn, 0))
  })
}

afterEach(() => {
  while (roots.length > 0) {
    const item = roots.pop()!
    act(() => { item.root.unmount() })
    item.host.remove()
  }
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function makeWorkspace(overrides: Partial<SsisWorkspaceSnapshot> = {}): SsisWorkspaceSnapshot {
  return {
    kind: 'solution',
    solutionId: 'sol-1',
    solutionPath: 'C:\\Work\\Alpha.sln',
    solutionName: 'Alpha',
    trusted: true,
    hostState: { supported: true, status: 'standby' },
    projects: [
      {
        id: 'proj-1',
        name: 'SalesEtl',
        projectKey: 'proj-1',
        relativePath: 'SalesEtl\\SalesEtl.dtproj',
        isExternal: false,
        trusted: true,
        state: 'loaded',
        vaultUnlocked: false,
        startup: true,
        protectionLevel: 'DontSaveSensitive',
        deploymentModel: 'project',
        targetServerVersion: 'SQLServer2022',
        requiresPassword: false,
        hasProjectParams: true,
        projectParamCount: 1,
        sensitiveParamCount: 0,
        packages: [
          {
            id: 'pkg-1',
            name: 'LoadSales.dtsx',
            relativePath: 'LoadSales.dtsx',
            protectionLevel: 'DontSaveSensitive',
            requiresPassword: false,
            projectId: 'proj-1'
          }
        ],
        connectionManagers: [
          {
            id: 'cm-1',
            name: 'OLEDB_DW',
            relativePath: 'OLEDB_DW.conmgr',
            scope: 'project',
            creationName: 'OLEDB'
          }
        ],
        externalScripts: [
          {
            id: 'scr-1',
            name: 'CleanData',
            relativePath: 'Scripts\\CleanData',
            language: 'csharp',
            kind: 'scriptTask',
            packageName: 'LoadSales.dtsx',
            taskName: 'CleanData',
            fileCount: 1
          }
        ],
        variaLayouts: []
      }
    ],
    warnings: [],
    ...overrides
  } as SsisWorkspaceSnapshot
}

describe('PR 4 audit regressions — interop, shell, execution, performance & UI', () => {
  it('P0-01: ProjectParamsTab and VariablesDock do not re-fetch or wipe draft edits when callback identities change', async () => {
    const paramsSnap: SsisProjectParamsSnapshot = {
      projectKey: 'proj-1',
      protectionLevel: 'DontSaveSensitive',
      requiresPassword: false,
      locked: false,
      parameters: [
        {
          id: 'p-1',
          name: 'ServerName',
          dataType: 18,
          dataTypeName: 'String',
          sensitive: false,
          required: false,
          hasValue: true,
          value: 'localhost',
          description: ''
        }
      ]
    }
    const loadParams1 = vi.fn(async () => paramsSnap)
    const loadParams2 = vi.fn(async () => paramsSnap)
    const { root, host } = mount(createElement(ProjectParamsTab, {
      projectId: 'proj-1',
      projectName: 'SalesEtl',
      loadParams: loadParams1,
      saveParams: vi.fn(async () => paramsSnap),
      setSecret: vi.fn(async () => true)
    }))
    await flush()
    expect(loadParams1).toHaveBeenCalledTimes(1)

    const valInput = host.querySelector<HTMLInputElement>('input[aria-label="Value for ServerName"]')!
    expect(valInput.value).toBe('localhost')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(valInput, 'prod-sql-01')
      valInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    // Re-render with fresh callback prop identity (simulating parent snapshot update on first keystroke)
    await act(async () => {
      root.render(createElement(ProjectParamsTab, {
        projectId: 'proj-1',
        projectName: 'SalesEtl',
        loadParams: loadParams2,
        saveParams: vi.fn(async () => paramsSnap),
        setSecret: vi.fn(async () => true)
      }))
    })
    await flush()
    expect(loadParams2).not.toHaveBeenCalled()
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Value for ServerName"]')!.value).toBe('prod-sql-01')

    const varsSnap: SsisPackageVariablesSnapshot = {
      packageName: 'LoadSales.dtsx',
      protectionLevel: 'DontSaveSensitive',
      projectParameters: [],
      packageParameters: [],
      scopes: [
        { id: 'pkg-root', name: 'LoadSales', kind: 'package', path: 'Package' },
        { id: 'task-1', name: 'Execute SQL', kind: 'task', path: 'Package\\Execute SQL' },
        { id: 'eh-1', name: 'OnError', kind: 'eventHandler', path: 'Package.EventHandlers[OnError]' }
      ],
      variables: [
        {
          id: 'v-1',
          dtsId: '{V-1}',
          scopeId: 'pkg-root',
          scopeName: 'LoadSales',
          scopeKind: 'package',
          namespace: 'User',
          name: 'BatchId',
          dataType: 3,
          dataTypeName: 'Int32',
          ssisType: 'Int32',
          value: '10',
          hasValue: true,
          sensitive: false,
          readOnly: false,
          raiseChangedEvent: false,
          evaluateAsExpression: false,
          expression: '',
          evaluatedPreview: null,
          evaluationError: null
        }
      ],
      systemVariables: []
    }
    const loadVars1 = vi.fn(async () => varsSnap)
    const loadVars2 = vi.fn(async () => varsSnap)
    const onClose = vi.fn()
    const vMounted = mount(createElement(VariablesDock, {
      projectId: 'proj-1',
      packageId: 'pkg-1',
      packageName: 'LoadSales.dtsx',
      loadVariables: loadVars1,
      saveVariables: vi.fn(async () => varsSnap),
      onClose
    }))
    await flush()
    expect(loadVars1).toHaveBeenCalledTimes(1)

    const vInput = vMounted.host.querySelector<HTMLInputElement>('input[aria-label="Value for BatchId"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(vInput, '42')
      vInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      vMounted.root.render(createElement(VariablesDock, {
        projectId: 'proj-1',
        packageId: 'pkg-1',
        packageName: 'LoadSales.dtsx',
        loadVariables: loadVars2,
        saveVariables: vi.fn(async () => varsSnap),
        onClose
      }))
    })
    await flush()
    expect(loadVars2).not.toHaveBeenCalled()
    expect(vMounted.host.querySelector<HTMLInputElement>('input[aria-label="Value for BatchId"]')!.value).toBe('42')

    // P1-08: VariablesDock renders close button in toolbar
    const closeBtn = vMounted.host.querySelector<HTMLButtonElement>('button[aria-label="Close Variables"]')!
    expect(closeBtn).toBeTruthy()
    await act(async () => { closeBtn.click() })
    expect(onClose).toHaveBeenCalledOnce()

    // P1-25: VariablesDock exposes task and eventHandler scope options
    const scopeOptions = [...vMounted.host.querySelectorAll('select[aria-label="Filter Variables by Scope"] option')].map(o => o.getAttribute('value'))
    expect(scopeOptions).toContain('kind:task')
    expect(scopeOptions).toContain('kind:eventHandler')
  })

  it('P0-02, P0-03, P0-13, P1-09, P1-17, P2-28: SsisStudioService dirty guards, viewer tombstones, activation seqs, pruning, and ref-counted busy', async () => {
    let listener: ((event: unknown) => void) | undefined
    const detachViewer = vi.fn(async () => ({ ok: true }))
    const scrubDataViewers = vi.fn(async () => ({ ok: true }))
    const createProject = vi.fn(async () => ({ ok: true as const, value: makeWorkspace({ name: 'Beta', projects: [] }) }))
    const forgetProjectPassword = vi.fn(async () => ({ ok: true as const, value: makeWorkspace() }))
    const clearVault = vi.fn(async () => ({ ok: true as const, value: makeWorkspace() }))

    let confirmDecision: 'save' | 'discard' | 'cancel' = 'cancel'
    const confirmClose = vi.fn(async (_name: string) => ({ ok: true as const, value: confirmDecision }))
    const api = {
      platform: 'win32',
      confirmClose,
      confirmAction: vi.fn(async () => ({ ok: true, value: 'keepRunning' })),
      ssisStudio: {
        getWorkspace: vi.fn(async () => ({ ok: true as const, value: makeWorkspace() })),
        listRecent: vi.fn(async () => ({ ok: true as const, value: [] })),
        listVault: vi.fn(async () => ({
          ok: true as const,
          value: {
            available: true,
            entries: [
              { id: 'v-1', projectKey: 'proj-1', projectName: 'SalesEtl', savedAt: '2026-12-06T00:00:00Z' },
              { id: 'v-other', projectKey: 'other-sol-proj', projectName: 'OtherSolutionProj', savedAt: '2026-12-06T00:00:00Z' }
            ]
          }
        })),
        listExecutions: vi.fn(async () => ({ ok: true as const, value: [] })),
        listConnections: vi.fn(async () => ({ ok: true as const, value: [] })),
        listSharedScripts: vi.fn(async () => ({ ok: true as const, value: [] })),
        listBlueprints: vi.fn(async () => ({ ok: true as const, value: [] })),
        detachDataViewer: detachViewer,
        scrubDataViewers,
        createProject,
        forgetProjectPassword,
        clearVault,
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {},
        onExecutionEvent: (cb: (event: unknown) => void) => {
          listener = cb
          return () => { listener = undefined }
        }
      }
    } as unknown as ConstructorParameters<typeof SsisStudioService>[0]

    const svc = new SsisStudioService(api)
    await flush()
    svc.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1' })

    // P1-09: Repeated selectNode / openPackage still bumps activation sequence tokens
    const seqBefore = svc.getSnapshot().nodeActivationSeq
    svc.selectNode('pkg:pkg-1')
    const seqAfter1 = svc.getSnapshot().nodeActivationSeq
    svc.selectNode('pkg:pkg-1')
    expect(svc.getSnapshot().nodeActivationSeq).toBeGreaterThan(seqAfter1)
    expect(seqAfter1).toBeGreaterThan(seqBefore)

    // P0-02: closePackageGuarded checks BOTH pkg:<id> and df:<id>:* dirty docs
    const saveDf = vi.fn(async () => true)
    svc.registerDirtyDocument({ id: 'df:pkg-1:dft-1', name: 'Data Flow 1', projectId: 'proj-1', revision: 1 }, saveDf)
    expect(await svc.closePackageGuarded('pkg-1')).toBe(false)
    expect(confirmClose).toHaveBeenCalledWith('Data Flow 1')
    expect(svc.getSnapshot().openPackages.some(p => p.id === 'pkg-1')).toBe(true)

    // P0-03 & #5b: createProject (newSolution), matching forgetProjectPassword, clearVault honor dirty guard;
    // unrelated closed-solution vault entry does NOT prompt for active workspace dirty docs.
    await expect(svc.createProject({
      mode: 'newSolution',
      locationId: 'loc-1',
      solutionName: 'Beta',
      projectName: 'BetaEtl',
      targetServerVersion: 'SQLServer2022',
      protectionLevel: 'DontSaveSensitive',
      createCleanGit: true
    } as never)).rejects.toThrow(/Canceled/i)
    expect(createProject).not.toHaveBeenCalled()
    await svc.forgetProjectPassword('v-1')
    expect(forgetProjectPassword).not.toHaveBeenCalled()
    await svc.clearVault()
    expect(clearVault).not.toHaveBeenCalled()

    // #5b: Forgetting a vault entry from a closed/other solution must NOT prompt for active dirty docs
    confirmClose.mockClear()
    forgetProjectPassword.mockResolvedValueOnce({ ok: true as const, value: makeWorkspace() })
    await svc.forgetProjectPassword('v-other')
    expect(confirmClose).not.toHaveBeenCalled()
    expect(forgetProjectPassword).toHaveBeenCalledWith('v-other')
    forgetProjectPassword.mockClear()

    // #5a: Discarding Doc 1 then Cancelling Doc 2 must keep Doc 1 in dirtyDocuments
    svc.registerDirtyDocument({ id: 'pkg:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 1 }, vi.fn(async () => true))
    confirmClose
      .mockResolvedValueOnce({ ok: true as const, value: 'discard' as const })
      .mockResolvedValueOnce({ ok: true as const, value: 'cancel' as const })
    expect(await svc.closePackageGuarded('pkg-1')).toBe(false)
    expect(svc.getSnapshot().dirtyDocuments.some(d => d.id === 'df:pkg-1:dft-1')).toBe(true)
    expect(svc.getSnapshot().dirtyDocuments.some(d => d.id === 'pkg:pkg-1')).toBe(true)
    svc.markDocumentClean('pkg:pkg-1')

    // #11 / P2-28: Overlapping runBusy calls keep busy=true until ALL finish
    let resolveBusy1!: (v: { ok: true; value: ReturnType<typeof makeWorkspace> }) => void
    let resolveBusy2!: (v: { ok: true; value: ReturnType<typeof makeWorkspace> }) => void
    forgetProjectPassword
      .mockImplementationOnce(() => new Promise(r => { resolveBusy1 = r }))
      .mockImplementationOnce(() => new Promise(r => { resolveBusy2 = r }))
    const p1 = svc.forgetProjectPassword('v-other')
    const p2 = svc.forgetProjectPassword('v-other')
    expect(svc.getSnapshot().busy).toBe(true)
    resolveBusy1({ ok: true as const, value: makeWorkspace() })
    await p1
    expect(svc.getSnapshot().busy).toBe(true)
    resolveBusy2({ ok: true as const, value: makeWorkspace() })
    await p2
    expect(svc.getSnapshot().busy).toBe(false)

    // P0-13: closePackage detaches & scrubs viewers AND tombstones late viewerMeta/viewerBatch
    confirmDecision = 'discard'
    listener?.({
      type: 'started',
      runId: 'run-1',
      packageId: 'pkg-1',
      packageName: 'LoadSales.dtsx',
      startedAt: new Date().toISOString(),
      skippedExecutableIds: []
    })
    listener?.({
      type: 'viewerMeta',
      runId: 'run-1',
      packageId: 'pkg-1',
      viewerId: 'dv-1',
      taskId: 'dft-1',
      pathId: 'path-1',
      pathName: 'Path 1',
      iterationIndex: 0,
      columns: [{ lineageId: 1, name: 'SecretCol', dataType: 'DT_WSTR' }]
    })
    listener?.({
      type: 'viewerBatch',
      runId: 'run-1',
      packageId: 'pkg-1',
      viewerId: 'dv-1',
      seq: 1,
      iterationIndex: 0,
      bufferIndex: 0,
      rows: [['top-secret']],
      totalRowsSeen: 1,
      truncatedCells: 0
    })
    expect(svc.getSnapshot().liveViewersByPackage['pkg-1']?.['dv-1']?.rows.length).toBe(1)

    expect(await svc.closePackageGuarded('pkg-1')).toBe(true)
    expect(api.confirmAction).toHaveBeenCalledWith({ prompt: 'ssisCloseRunningTab', facts: { name: 'LoadSales.dtsx' } })
    expect(scrubDataViewers).toHaveBeenCalledWith({ packageId: 'pkg-1' })
    expect(svc.getSnapshot().liveViewersByPackage['pkg-1']).toBeUndefined()

    // Late viewerBatch / viewerMeta arriving after closePackage MUST NOT resurrect buffer
    listener?.({
      type: 'viewerMeta',
      runId: 'run-1',
      packageId: 'pkg-1',
      viewerId: 'dv-1',
      taskId: 'dft-1',
      pathId: 'path-1',
      pathName: 'Path 1',
      iterationIndex: 0,
      columns: [{ lineageId: 1, name: 'SecretCol', dataType: 'DT_WSTR' }]
    })
    listener?.({
      type: 'viewerBatch',
      runId: 'run-1',
      packageId: 'pkg-1',
      viewerId: 'dv-1',
      seq: 2,
      iterationIndex: 0,
      bufferIndex: 1,
      rows: [['resurrected-secret']],
      totalRowsSeen: 2,
      truncatedCells: 0
    })
    expect(svc.getSnapshot().liveViewersByPackage['pkg-1']).toBeUndefined()

    // #5c: Coalesced log event queued before rAF flush must NOT be dropped when a tombstoned (no-op) viewer event drains it
    listener?.({
      type: 'started',
      runId: 'run-2',
      packageId: 'pkg-1',
      packageName: 'LoadSales.dtsx',
      startedAt: new Date().toISOString(),
      skippedExecutableIds: []
    })
    const publishedSnapshots: number[] = []
    const unsubPub = svc.subscribe(() => {
      publishedSnapshots.push(svc.getSnapshot().executionsByPackage['pkg-1']?.logs.length ?? 0)
    })
    listener?.({
      type: 'log',
      runId: 'run-2',
      packageId: 'pkg-1',
      entries: [{ seq: 1, timestamp: '2026-12-06T03:00:00Z', level: 'info', source: 'Task1', message: 'Queued before noop' }]
    })
    // Now send a tombstoned viewerBatch from run-1 (no-op event that drains pending coalesced queue)
    listener?.({
      type: 'viewerBatch',
      runId: 'run-1',
      packageId: 'pkg-1',
      viewerId: 'dv-1',
      seq: 3,
      iterationIndex: 0,
      bufferIndex: 2,
      rows: [['ignored']],
      totalRowsSeen: 3,
      truncatedCells: 0
    })
    unsubPub()
    expect(publishedSnapshots).toContain(1)
    expect(svc.getSnapshot().executionsByPackage['pkg-1']?.logs).toHaveLength(1)

    // P1-17: Switching to a different solution prunes stale per-project maps
    ;(svc as unknown as { applyWorkspace: (ws: SsisWorkspaceSnapshot) => void }).applyWorkspace(
      makeWorkspace({ solutionId: 'sol-2', name: 'Beta', projects: [] })
    )
    expect(Object.keys(svc.getSnapshot().connectionsByProject)).toHaveLength(0)

    // P0-03: deactivate() clears transient state cleanly
    await svc.deactivate()
    expect(svc.getSnapshot().dirtyDocuments).toHaveLength(0)
    svc.dispose()
  })

  it('P0-03: WorkspaceService gates disabling SSIS Studio behind deactivate guard', async () => {
    let stored = true
    const listeners = new Set<() => void>()
    const fakeSettings = {
      getSnapshot: () => ({ values: { 'ssisStudio.enabled': stored } }),
      subscribe: (fn: () => void) => {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      }
    }
    const ws = new WorkspaceService({ settings: fakeSettings as never })
    ws.switchTo('ssis')
    expect(ws.getSnapshot().active).toBe('ssis')

    let allow = false
    ws.setSsisDeactivateGuard(async () => allow)

    // Simulate user unchecking ssisStudio.enabled while dirty guard cancels
    stored = false
    for (const fn of listeners) fn()
    await flush()
    expect(ws.getSnapshot().ssisEnabled).toBe(true)
    expect(ws.getSnapshot().active).toBe('ssis')

    // Now allow deactivation
    allow = true
    stored = false
    for (const fn of listeners) fn()
    await flush()
    expect(ws.getSnapshot().ssisEnabled).toBe(false)
    expect(ws.getSnapshot().active).toBe('sql')
    ws.dispose()
  })

  it('P1-01: CommandService.isEnabled and resolveMenu enforce activeWorkspace boundaries', () => {
    let activeWorkspace: 'sql' | 'ssis' = 'ssis'
    const state = () => contextRecord('win32', {
      activeWorkspace,
      ssisStudioEnabled: true,
      activeDocumentProvider: 'sqlserver',
      documentBusy: false
    })
    const commands = new CommandService({ state })
    commands.register('query.newSpWho', { run: () => {} })
    commands.register('ssisStudio.newProject', { run: () => {} })

    expect(commands.isEnabled('query.newSpWho')).toBe(false)
    expect(commands.isEnabled('ssisStudio.newProject')).toBe(true)

    activeWorkspace = 'sql'
    expect(commands.isEnabled('query.newSpWho')).toBe(true)
    expect(commands.isEnabled('ssisStudio.newProject')).toBe(true)

    const ssisState = contextRecord('win32', {
      activeWorkspace: 'ssis',
      ssisStudioEnabled: true,
      activeDocumentProvider: 'sqlserver',
      documentBusy: false
    })
    const keybindings = new KeybindingService({
      platform: 'win32',
      commands: { execute: vi.fn() },
      context: { get: () => ssisState },
      modalOpen: () => false,
      editorHasTextFocus: () => false
    })
    const items = resolveMenu('file', {
      platform: 'win32',
      state: ssisState,
      commands: {
        isEnabled: id => commands.isEnabled(id),
        isToggled: () => false
      },
      keybindings
    })
    expect(items.some(i => i.kind === 'command' && i.id === 'file.new')).toBe(false)
    expect(items.some(i => i.kind === 'command' && i.id === 'ssisStudio.newProject')).toBe(true)
  })

  it('P1-10, P1-25, P2-29: SolutionExplorer emits data-ssis-relative-path, filters Project.params/standalone, shows empty state, collapses shared/blueprints, and supports arrow navigation', async () => {
    const fixture = workbenchFixture()
    const ws = makeWorkspace()
    const makeProps = (filter = '') => ({
      workspace: ws,
      recent: [],
      vault: { available: true, entries: [] },
      filter,
      selectedNodeKey: null,
      busy: false,
      onFilterChange: vi.fn(),
      onSelectNode: vi.fn(),
      onOpenSolution: vi.fn(),
      onNewProject: vi.fn(),
      onImportSsisdb: vi.fn(),
      onOpenRecent: vi.fn(),
      onCloseSolution: vi.fn(),
      onLoadProject: vi.fn(),
      onUnloadProject: vi.fn(),
      onUnlockProject: vi.fn(),
      onTrustWorkspace: vi.fn(),
      onManageVault: vi.fn(),
      onOpenPackage: vi.fn(),
      onOpenScript: vi.fn(),
      onOpenSharedScript: vi.fn(),
      sharedScripts: [
        {
          name: 'CommonHelpers.cs',
          sourcePath: 'SharedScripts/CommonHelpers.cs',
          kind: 'scriptTask',
          tier: 'solution',
          manifestIsShared: true,
          packageCount: 1,
          taskCount: 1,
          usageSummary: '1 script',
          usages: []
        } as never
      ]
    })
    try {
      const { root, host } = mount(createElement(WorkbenchProvider, {
        workbench: fixture as never,
        children: createElement(SolutionExplorer, makeProps(''))
      }))

      // P1-10: data-ssis-relative-path emitted on packages, Project.params, externalized scripts, shared scripts
      expect(host.querySelector('[data-ssis-relative-path="LoadSales.dtsx"]')).toBeTruthy()
      expect(host.querySelector('[data-ssis-relative-path="SalesEtl/Project.params"]')).toBeTruthy()
      expect(host.querySelector('[data-ssis-relative-path="SharedScripts/CommonHelpers.cs"]')).toBeTruthy()

      // P2-29 & Round 1 #3: an arrow key moves focus and selection together (selecting opens nothing), a held key selects
      // only the row it stops on, Enter activates once (no double fire), and collapsing selectedNodeKey keeps a visible tabIndex=0 stop.
      const selectSpy = vi.fn()
      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench: fixture as never,
          children: createElement(SolutionExplorer, { ...makeProps(''), selectedNodeKey: 'pkg:proj-1:pkg-1', onSelectNode: selectSpy })
        }))
      })
      const rows = [...host.querySelectorAll<HTMLElement>('.ssis-tree-row[role="treeitem"]')]
      expect(rows.length).toBeGreaterThan(2)
      await act(async () => {
        rows[0]!.focus()
      })
      await act(async () => {
        rows[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      })
      expect(document.activeElement).toBe(rows[1])
      expect(selectSpy.mock.calls).toEqual([[rows[1]!.getAttribute('data-ssis-node-key')]])
      selectSpy.mockClear()
      await act(async () => {
        rows[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', repeat: true, bubbles: true }))
        rows[2]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', repeat: true, bubbles: true }))
      })
      expect(document.activeElement).toBe(rows[1])
      expect(selectSpy).not.toHaveBeenCalled()
      await act(async () => {
        rows[1]!.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowUp', bubbles: true }))
      })
      expect(selectSpy.mock.calls).toEqual([[rows[1]!.getAttribute('data-ssis-node-key')]])
      selectSpy.mockClear()

      await act(async () => {
        rows[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      })
      expect(selectSpy).toHaveBeenCalledTimes(1)

      // P1-25: Collapse All hides shared scripts AND hides selectedNodeKey ('pkg:pkg-1'), yet a visible row still gets tabIndex=0
      const collapseBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Collapse All"]')!
      await act(async () => { collapseBtn.click() })
      expect(host.querySelector('[data-ssis-relative-path="SharedScripts/CommonHelpers.cs"]')).toBeNull()
      const collapsedTabStops = [...host.querySelectorAll<HTMLElement>('.ssis-tree-row[role="treeitem"][tabindex="0"]')]
      expect(collapsedTabStops.length).toBe(1)

      // P1-25: Filter matches Project.params and shows empty state on zero matches
      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench: fixture as never,
          children: createElement(SolutionExplorer, makeProps('Project.params'))
        }))
      })
      expect(host.querySelector('[data-ssis-relative-path="SalesEtl/Project.params"]')).toBeTruthy()

      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench: fixture as never,
          children: createElement(SolutionExplorer, makeProps('zzz-no-such-node'))
        }))
      })
      expect(host.textContent).toContain('No items match')
    } finally {
      fixture.dispose()
    }
  })

  it('P1-15, P1-16, P2-20 & Round 1 #4/#11: SsisOperationsService refreshes dormant handles, cleans openLastRun listeners on dispose, and prevents stale async table reads from overwriting newer status', async () => {
    const fixture = workbenchFixture()
    try {
      fixture.api.push(readyBackend())
      fixture.connect(connectionInfo('c1'))
      const docId = fixture.operations.open('c1', 'operations')
      const handle = fixture.live.handles.at(-1) as FakeLiveHandle | undefined
      expect(handle).toBeDefined()
      handle!.set({ status: 'dormant' })
      const before = handle!.refreshes
      fixture.operations.update(docId, filters => ({ ...filters, caller: 'sa' }))
      expect(handle!.refreshes).toBe(before + 1)

      // Round 1 #4: Stale async tasks read from Tick 1 must NOT overwrite Tick 2's newer status overlay
      fixture.api.executionSsis.mockResolvedValueOnce({
        ok: true,
        value: {
          model: {
            overview: {
              id: 501, folder: 'ETL', project: 'Sales', package: 'Load.dtsx',
              executedAs: 'sa', caller: 'sa', use32bit: false, status: 2,
              created: '2026-12-06T00:00:00Z', started: '2026-12-06T00:00:01Z', now: '2026-12-06T00:00:05Z'
            },
            counts: [],
            messages: [],
            truncated: false,
            tasks: [],
            tasksTruncated: false,
            parameters: [],
            runs: []
          },
          elapsedMs: 1
        }
      })
      fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true })
      const execDocId = fixture.operations.openExecution('c1', 501)
      await flush()
      const execHandle = fixture.live.handles.find(h => h.spec.source === 'ssis.execution') as FakeLiveHandle | undefined
      expect(execHandle).toBeDefined()
      let resolveTick1Rows!: (win: { first: number; count: number; colStart: number; colEnd: number; text: string[]; flags: Uint8Array }) => void
      const deferredTable = {
        descriptor: { columns: [{ name: 'path' }], rowsAvailable: 1, truncated: false },
        handle: {
          getWindow: () => new Promise(r => { resolveTick1Rows = r as typeof resolveTick1Rows })
        }
      }
      execHandle!.tables.set('ssis.execution.live:1', deferredTable as never)
      // Tick 1: table 1 changed -> starts async readRows while status=2 (running)
      execHandle!.deliver({
        type: 'live.tick',
        seq: 1,
        sampledAt: 1000,
        samples: [{
          probe: 'ssis.execution.live',
          costMs: 1,
          effectiveIntervalMs: 1000,
          status: [{ id: 'status', value: 2 }, { id: 'totalRows', value: 100 }],
          tables: [{ table: 1, diff: { added: 1, removed: 0, changed: 0 } }]
        }]
      } as never)
      // Tick 2: status=7 (succeeded), NO table changes (takes the !tasksChanged && !flowsChanged && !countsChanged path)
      execHandle!.tables.delete('ssis.execution.live:1')
      execHandle!.deliver({
        type: 'live.tick',
        seq: 2,
        sampledAt: 2000,
        samples: [{
          probe: 'ssis.execution.live',
          costMs: 1,
          effectiveIntervalMs: 1000,
          status: [{ id: 'status', value: 7 }, { id: 'totalRows', value: 500 }],
          tables: []
        }]
      } as never)
      expect(fixture.operations.get(execDocId)?.liveExecution?.status).toBe(7)
      // Now Tick 1's deferred table read resolves -> MUST merge onto Tick 2's status=7 (NOT overwrite with status=2!)
      resolveTick1Rows({ first: 0, count: 0, colStart: 0, colEnd: 0, text: [], flags: new Uint8Array() })
      await flush()
      expect(fixture.operations.get(execDocId)?.liveExecution?.status).toBe(7)

      // P1-16 & Round 1 #11: openLastRun listener is cleaned up on dispose so late package-runs settlement never navigates
      let resolvePkgRuns!: (value: unknown) => void
      fixture.api.packageRunsSsis = vi.fn(() => new Promise(r => { resolvePkgRuns = r })) as never
      fixture.api.executionSsis.mockClear()
      let unsubscribed = false
      const origSubscribe = fixture.ssisPlaces.subscribe.bind(fixture.ssisPlaces)
      const subSpy = vi.spyOn(fixture.ssisPlaces, 'subscribe').mockImplementation(listener => {
        const unsub = origSubscribe(listener)
        return () => { unsubscribed = true; unsub() }
      })
      const pkgTab = fixture.operations.openLastRun('c1', 'ETL', 'Sales', 'Load.dtsx')
      expect(fixture.operations.place(pkgTab)?.kind).toBe('package')
      expect(unsubscribed).toBe(false)
      fixture.operations.dispose()
      expect(unsubscribed).toBe(true)
      subSpy.mockRestore()
      resolvePkgRuns({
        ok: true,
        value: {
          model: { folder: 'ETL', project: 'Sales', package: 'Load.dtsx', runs: [{ id: 999, status: 7 }], truncated: false, now: '2026-12-06T00:00:00Z' },
          elapsedMs: 1
        }
      })
      await flush()
      expect(fixture.api.executionSsis).not.toHaveBeenCalled()
    } finally {
      fixture.dispose()
    }
  })

  it('P1-19: SsisPerfImportModal preserves selections when connections/callbacks update, guards stale runs, and blocks close while importing', async () => {
    const onListCatalog = vi.fn(async () => [{ folderId: 1, name: 'ETL', projects: [{ projectId: 10, name: 'Sales', objectVersionLsn: 1, packageCount: 1 }] }])
    const onListRuns = vi.fn(async () => ({
      catalogAvailable: true,
      runs: [{ executionId: 101, status: 7, statusLabel: 'Succeeded', started: '2026-12-06T01:00:00Z', ended: '2026-12-06T01:00:05Z', durationMs: 5000, errors: 0, warnings: 0 }],
      truncated: false
    }))
    let resolveLoad!: (snap: SsisPerfSnapshot) => void
    const onLoadRun = vi.fn(() => new Promise<SsisPerfSnapshot>(r => { resolveLoad = r }))
    const onClose = vi.fn()

    const { root, host } = mount(createElement(SsisPerfImportModal, {
      open: true,
      packageId: 'pkg-1',
      packageName: 'LoadSales.dtsx',
      connections: [{ id: 'c1', label: 'SQL-PROD' }],
      onListCatalog,
      onListRuns,
      onLoadRun,
      onImported: vi.fn(),
      onClose
    }))
    await flush()
    expect(onListCatalog).toHaveBeenCalledTimes(1)

    // Re-render with new callback & new connections array reference while open
    await act(async () => {
      root.render(createElement(SsisPerfImportModal, {
        open: true,
        packageId: 'pkg-1',
        packageName: 'LoadSales.dtsx',
        connections: [{ id: 'c1', label: 'SQL-PROD' }, { id: 'c2', label: 'SQL-DEV' }],
        onListCatalog: vi.fn(async () => []),
        onListRuns,
        onLoadRun,
        onImported: vi.fn(),
        onClose
      }))
    })
    await flush()
    // Should NOT re-trigger catalog fetch or wipe state
    expect(onListCatalog).toHaveBeenCalledTimes(1)

    // Load runs, start import, verify backdrop/Close/Cancel blocked while importing
    const loadRunsBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Fetch Recent Runs'))!
    expect(loadRunsBtn).toBeTruthy()
    await act(async () => { loadRunsBtn.click() })
    await flush()

    const importBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Import & Overlay Heat Map'))!
    expect(importBtn).toBeTruthy()
    await act(async () => { importBtn.click() })
    const backdrop = host.querySelector<HTMLDivElement>('.ssis-modal-backdrop')!
    await act(async () => { backdrop.click() })
    expect(onClose).not.toHaveBeenCalled()
    resolveLoad({
      source: 'ssisdb',
      isLive: false,
      packageId: 'pkg-1',
      executionId: 101,
      packageName: 'LoadSales.dtsx',
      status: 'succeeded',
      statusLabel: 'Succeeded',
      capturedAt: new Date().toISOString(),
      totalDurationMs: 5000,
      criticalPathMs: 5000,
      peakParallelism: 1,
      totalRowsProcessed: 0,
      spansTruncated: false,
      totalSpanCount: 0,
      matchedNodeCount: 0,
      unmatchedNodeCount: 0,
      warnings: [],
      spans: [],
      nodeMetrics: [],
      dataFlowPaths: [],
      heatMapByNodeId: {}
    })
    await flush()
  })

  it('P1-31 & P2-17: computeCriticalPath O(N log N) matches O(N^2) and perf snapshots separate duplicate Data Flow components & sum per-task rows', () => {
    const spans: RawPerfInterval[] = Array.from({ length: 400 }, (_, i) => {
      const start = Math.floor(i / 4) * 50 + (i % 4) * 4
      const dur = 35 + (i % 19)
      return { spanId: `s-${i}`, nodeId: `n-${i}`, parentNodeId: null, startedAtMs: start, endedAtMs: start + dur, durationMs: dur, isContainer: false }
    })
    const fast = computeCriticalPath(spans)
    const ordered = [...spans].sort((a, b) => a.startedAtMs - b.startedAtMs || a.endedAtMs - b.endedAtMs || a.spanId.localeCompare(b.spanId))
    const w = ordered.map(s => Math.max(s.durationMs, s.endedAtMs - s.startedAtMs))
    const dp = [...w]
    for (let j = 0; j < ordered.length; j++) {
      let best = 0
      for (let i = 0; i < j; i++) {
        if (ordered[i]!.endedAtMs <= ordered[j]!.startedAtMs + ssisPerfLimits.precedenceToleranceMs && dp[i]! > best) best = dp[i]!
      }
      if (best > 0) dp[j] = best + w[j]!
    }
    expect(fast.criticalPathMs).toBe(Math.max(...dp))

    // P2-17: Two Data Flow Tasks both containing "OLE DB Source" -> 2 distinct metrics & summed totalRowsProcessed
    const localSnap = buildLocalPerfSnapshot({
      packageId: 'pkg-1',
      packageName: 'Pkg',
      runId: 'r-1',
      status: 'succeeded',
      elapsedMs: 1000,
      spans: [],
      nodeStats: [
        { nodeId: 'dft-1', executableName: 'DFT_A', executablePath: 'Package\\DFT_A', kind: 'DataFlow', status: 'succeeded', minStartMs: 0, maxEndMs: 500, totalDurationMs: 500, executionCount: 1 },
        { nodeId: 'dft-2', executableName: 'DFT_B', executablePath: 'Package\\DFT_B', kind: 'DataFlow', status: 'succeeded', minStartMs: 500, maxEndMs: 1000, totalDurationMs: 500, executionCount: 1 }
      ],
      spansTruncated: false,
      totalSpanCount: 0,
      pathRowCounts: {
        p1: { pathId: 'Package\\DFT_A\\P1', pathName: 'P1', sourceName: 'OLE DB Source', destName: 'OLE DB Destination', rows: 10_000, active: false },
        p2: { pathId: 'Package\\DFT_B\\P2', pathName: 'P2', sourceName: 'OLE DB Source', destName: 'OLE DB Destination', rows: 25_000, active: false }
      }
    })
    const sources = localSnap.nodeMetrics.filter(m => m.surface === 'dataFlow' && m.executableName === 'OLE DB Source')
    expect(sources).toHaveLength(2)
    expect(sources.map(s => s.rowsProcessed).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([10_000, 25_000])
    expect(localSnap.totalRowsProcessed).toBe(35_000)

    const liveSnap = buildLiveLocalPerfSnapshot({
      packageId: 'pkg-1',
      packageName: 'Pkg',
      runId: 'r-1',
      status: 'running',
      startedAtMs: 0,
      nowMs: 1000,
      spans: [
        { spanId: 'sp-1', nodeId: 'dft-1', executableName: 'DFT_A', executablePath: 'Package\\DFT_A', kind: 'DataFlow', status: 'succeeded', startedAtMs: 0, endedAtMs: 500, durationMs: 500, iterationIndex: 0 },
        { spanId: 'sp-2', nodeId: 'dft-2', executableName: 'DFT_B', executablePath: 'Package\\DFT_B', kind: 'DataFlow', status: 'running', startedAtMs: 500, endedAtMs: 1000, durationMs: 500, iterationIndex: 0 }
      ],
      pathRowCounts: {
        p1: { pathId: 'Package\\DFT_A\\P1', pathName: 'P1', sourceName: 'OLE DB Source', destName: 'Dst', rows: 12_000, active: false },
        p2: { pathId: 'Package\\DFT_B\\P2', pathName: 'P2', sourceName: 'OLE DB Source', destName: 'Dst', rows: 8_000, active: true }
      }
    })
    expect(liveSnap.nodeMetrics.filter(m => m.surface === 'dataFlow' && m.executableName === 'OLE DB Source')).toHaveLength(2)
    expect(liveSnap.totalRowsProcessed).toBe(20_000)
  })

  it('P1-32 & P2-18: DataViewerGrid compiles Set filters, separates Find discovery from cursor, and remaps rows accurately across sort/filter', () => {
    const cols = [
      { lineageId: '1', name: 'Id', dataType: 'DT_I4' },
      { lineageId: '2', name: 'Region', dataType: 'DT_WSTR' }
    ]
    const rows = [
      ['10', 'West'],
      ['2', 'East'],
      ['30', 'West'],
      ['1', 'North']
    ]
    const order = computeViewerDisplayOrder(cols, rows, new Map([[1, { values: ['West', 'North'] }]]), [{ column: 0, descending: false }])
    expect(order).toEqual([3, 0, 2])

    const srcA = new DataViewerSource(cols, rows)
    const srcB = new DataViewerSource(cols, rows, order)
    const rowMap = createDataViewerRowMap(srcA, srcB)
    expect(rowMap(3)).toBe(0) // source row 3 ('1','North') moved to display row 0
    expect(rowMap(0)).toBe(1) // source row 0 ('10','West') moved to display row 1
    expect(rowMap(1)).toBe(-1) // source row 1 ('2','East') filtered out

    const found = findDataViewerMatches(srcB, 'west', false)
    expect(found.matches).toHaveLength(2)
    const m0 = buildDataViewerMarksFromMatches(srcB, found.matches, found.cells, 0)
    const m1 = buildDataViewerMarksFromMatches(srcB, found.matches, found.cells, 1)
    expect(m0?.current).toEqual({ row: 1, column: 1 })
    expect(m1?.current).toEqual({ row: 2, column: 1 })
  })

  it('P1-31, P2-05, P2-10: ExecutionOutputLog decouples grouping, counts buffered entries, handles Hybrid key collisions, and renders ExecutionTimelineDock warnings & clock cleanly', async () => {
    const hybridEntries: ExecutionOutputLogEntry[] = [
      { seq: 1, timestamp: '2026-12-06T03:00:00.000Z', level: 'error', source: 'TaskA', message: 'Local fail', hostOrigin: 'local' },
      { seq: 1, timestamp: '2026-12-06T03:00:00.000Z', level: 'warning', source: 'TaskB', message: 'Remote warn', hostOrigin: 'remote:win-01' }
    ]
    const base = buildBaseExecutionOutputGroups({ entries: hybridEntries, filter: 'all', search: '', packageName: 'Pkg' })
    expect(base.rowKeyByEntry.get(hybridEntries[0]!)).not.toBe(base.rowKeyByEntry.get(hybridEntries[1]!))
    const enriched = enrichExecutionOutputGroups(base, { status: 'failed' })
    expect(enriched.groups).toHaveLength(2)

    const { host } = mount(createElement(ExecutionOutputLog, {
      status: 'failed',
      packageName: 'Pkg',
      entries: hybridEntries,
      errorCount: 99,
      warningCount: 77,
      droppedCount: 0,
      onClear: vi.fn()
    }))
    // The filters show the buffered counts even when the backend counters are stale.
    const labels = [...host.querySelectorAll('[role="radiogroup"][aria-label="Output Event Filters"] [role="radio"]')].map(item => item.textContent)
    const one = new Intl.NumberFormat().format(1)
    expect(labels).toContain(`Errors ${one}`)
    expect(labels).toContain(`Warnings ${one}`)
    expect([...host.querySelectorAll('select[aria-label="Output Event Filters"] option')].map(item => item.textContent)).toEqual(labels)

    // ExecutionTimelineDock renders ALL warnings and resets collapsedKeys on run switch
    const snap1: SsisPerfSnapshot = {
      source: 'local',
      isLive: true,
      packageId: 'pkg-1',
      runId: 'run-1',
      packageName: 'Pkg',
      status: 'running',
      statusLabel: 'Running',
      capturedAt: new Date().toISOString(),
      totalDurationMs: 1000,
      criticalPathMs: 1000,
      peakParallelism: 1,
      totalRowsProcessed: 0,
      spansTruncated: false,
      totalSpanCount: 1,
      matchedNodeCount: 1,
      unmatchedNodeCount: 0,
      warnings: ['Warning alpha', 'Warning beta'],
      spans: [],
      nodeMetrics: [],
      dataFlowPaths: [],
      heatMapByNodeId: {}
    }
    expect(host.querySelector('.ssis-exec-filter-btn')).toBeNull()
    const tl = mount(createElement(ExecutionTimelineDock, { snapshot: snap1, onToggleHeatMap: vi.fn(), heatMapEnabled: true, onOpenImportSsisDb: vi.fn() }))
    const critical = tl.host.querySelector<HTMLButtonElement>('[aria-label="Critical Path"]')!
    act(() => critical.click())
    expect(critical.getAttribute('aria-pressed')).toBe('true')
    expect([...tl.host.querySelectorAll('.ssis-exec-filter-btn.is-active')].map(el => el.getAttribute('aria-label'))).toEqual(['Critical Path', 'Heat Map'])
    expect(tl.host.querySelector('.ssis-exec-filter-btn[aria-label="Import SSISDB Run"]')).not.toBeNull()
    expect(tl.host.textContent).toContain('Warning alpha')
    expect(tl.host.textContent).toContain('Warning beta')
  })

  it('P2-14, P2-15, P2-16, P2-28, P2-30: SsisSearchDock, ProblemsPanel, RunBar, and ConnectionManagersTray/Tab fixes', async () => {
    const emptyResult: SsisSolutionSearchResult = {
      matches: [],
      totalMatches: 0,
      truncated: false,
      filesIndexed: 3,
      filesTruncated: false,
      fromCache: false,
      elapsedMs: 4,
      timedOut: false,
      lockedProjectsSkipped: []
    }
    const searchMounted = mount(createElement(SsisSearchDock, {
      mode: 'search',
      query: 'OldQuery',
      categories: [],
      projectId: null,
      projects: [],
      caseSensitive: false,
      wholeWord: false,
      useRegex: false,
      symbolKind: 'auto',
      loading: false,
      error: '',
      result: emptyResult,
      focusToken: 0,
      onOptionsChange: vi.fn(),
      onRunSearch: vi.fn(),
      onNavigate: vi.fn(),
      onFindReferencesForSymbol: vi.fn()
    }))
    // Uses ui-field instead of ui-input
    expect(searchMounted.host.querySelector('input.ui-field')).toBeTruthy()
    expect(searchMounted.host.querySelector('.ui-input')).toBeNull()
    // Typing new query does NOT mutate "No items matched OldQuery"
    await act(async () => {
      searchMounted.root.render(createElement(SsisSearchDock, {
        mode: 'search',
        query: 'NewUnsearchedQuery',
        categories: [],
        projectId: null,
        projects: [],
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
        symbolKind: 'auto',
        loading: false,
        error: '',
        result: emptyResult,
        focusToken: 0,
        onOptionsChange: vi.fn(),
        onRunSearch: vi.fn(),
        onNavigate: vi.fn(),
        onFindReferencesForSymbol: vi.fn()
      }))
    })
    expect(searchMounted.host.textContent).toContain('OldQuery')
    expect(searchMounted.host.textContent).not.toContain('NewUnsearchedQuery')

    // Switching mode hides stale cross-mode results
    await act(async () => {
      searchMounted.root.render(createElement(SsisSearchDock, {
        mode: 'references',
        query: 'OldQuery',
        categories: [],
        projectId: null,
        projects: [],
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
        symbolKind: 'auto',
        loading: false,
        error: '',
        result: emptyResult,
        focusToken: 0,
        onOptionsChange: vi.fn(),
        onRunSearch: vi.fn(),
        onNavigate: vi.fn(),
        onFindReferencesForSymbol: vi.fn()
      }))
    })
    expect(searchMounted.host.textContent).not.toContain('No matches found')

    // P2-15: ProblemsPanel renders non-jumpable diagnostic as <div> (not <button>) and shows stale banner
    const probMounted = mount(createElement(ProblemsPanel, {
      packageName: 'LoadSales.dtsx',
      linterDiagnostics: [
        { code: 'SSIS001', severity: 'warning', source: 'linter', message: 'Package-level warning' }
      ],
      validationDiagnostics: [
        { code: 'COM001', severity: 'error', source: 'validate', message: 'Stale error', nodeId: 'node-1', objectName: 'Task 1' }
      ],
      linting: false,
      validating: false,
      validationSummary: '1 error',
      validationStatus: 'failed',
      validationStale: true,
      onRefreshLint: vi.fn(),
      onValidatePackage: vi.fn(),
      canJumpToDiagnostic: item => !!item.nodeId,
      onJumpToDiagnostic: vi.fn()
    }))
    const staleChip = probMounted.host.querySelector<HTMLButtonElement>('.ssis-problem-status-chip')
    expect(staleChip?.textContent).toBe('Out of date')
    act(() => { staleChip?.click() })
    expect(document.querySelector('.ssis-problem-status-popover')?.textContent).toContain('Package changed since last live COM validation')
    act(() => { staleChip?.click() })
    const listItems = [...probMounted.host.querySelectorAll('[role="listitem"]')]
    expect(listItems[0]!.tagName).toBe('BUTTON') // jumpable
    expect(listItems[1]!.tagName).toBe('DIV') // non-jumpable

    // P2-16 & P2-30: RunBar detects stale portabilityReport.resolvedTargetId and adapts tooltips to remote target
    const targets: SsisExecutionTargetsSnapshot = {
      selectedTargetId: 'remote:win-1',
      resolvedTargetId: 'remote:win-1',
      targets: [
        {
          targetId: 'remote:win-1',
          kind: 'remoteWindows',
          label: 'Remote Windows (win-1)',
          shortLabel: 'win-1',
          available: true,
          capabilities: { targetId: 'remote:win-1', kind: 'remoteWindows', os: 'win32', arch: 'x64', supportsWindowsAuth: true, supportsMsdtc: true, supportsUnixOdbc: false }
        }
      ]
    }
    const staleReport: SsisPortabilityReport = {
      packageId: 'pkg-1',
      packageName: 'LoadSales.dtsx',
      protectionLevel: 'DontSaveSensitive',
      overallTier: 'windowsRequired',
      summary: { totalNodes: 1, tier1Count: 0, tier2Count: 0, tier3Count: 0, blockedCount: 1, warningCount: 0, infoCount: 0, nativePercent: 0 } as never,
      findings: [],
      nodeTiers: {},
      truncated: false,
      elapsedMs: 5,
      selectedTargetId: 'local:cross-platform',
      resolvedTargetId: 'local:cross-platform',
      analyzedAt: new Date().toISOString()
    }
    const rbMounted = mount(createElement(RunBar, {
      status: 'idle',
      selectedCount: 0,
      pauseAtStart: false,
      outputOpen: false,
      errorCount: 0,
      warningCount: 0,
      onRunPackage: vi.fn(),
      onRunSelected: vi.fn(),
      onTogglePauseAtStart: vi.fn(),
      onStop: vi.fn(),
      onToggleOutput: vi.fn(),
      executionTargets: targets,
      portabilityReport: staleReport,
      portabilityLoading: false,
      onTogglePortability: vi.fn(),
      onSelectTarget: vi.fn(),
      onManageRemoteHosts: vi.fn()
    }))
    const runBtn = [...rbMounted.host.querySelectorAll('button')].find(b => b.textContent?.includes('Run Package'))!
    expect(runBtn.title).toContain('Remote Windows (win-1)')
    const portBtn = rbMounted.host.querySelector<HTMLButtonElement>('[data-testid="ssis-portability-badge-btn"]')!
    expect(portBtn.textContent).not.toContain('Blocked')

    // P2-28 & P1-25: ConnectionManagersTray disables Test when untrusted & shows project badge; ConnectionManagersTab resets scopeFilter in standalone mode
    const trayMounted = mount(createElement(ConnectionManagersTray, {
      projectName: 'SalesEtl',
      connections: [
        {
          id: 'cm-1',
          name: 'OLEDB_DW',
          scope: 'project',
          kind: 'oledb',
          creationName: 'OLEDB',
          summary: 'Data Source=.;Initial Catalog=DW;',
          hasSensitivePassword: false,
          propertyExpressions: [],
          retainSameConnection: false,
          delayValidation: false,
          filePath: 'OLEDB_DW.conmgr'
        } as never
      ],
      testResults: {},
      testingIds: new Set<string>(),
      trusted: false,
      loading: false,
      onNewConnection: vi.fn(),
      onEditConnection: vi.fn(),
      onTestConnection: vi.fn(),
      onTestAll: vi.fn(),
      onOpenExpression: vi.fn(),
      onOpenStudioTab: vi.fn(),
      onOpenInSqlWorkbench: vi.fn()
    }))
    expect(trayMounted.host.textContent).toContain('SalesEtl')
    const testBtn = [...trayMounted.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Test')!
    expect(testBtn).toBeTruthy()
    expect(testBtn.disabled).toBe(true)

    const cmTabMounted = mount(createElement(ConnectionManagersTab, {
      project: undefined,
      isStandalone: true,
      connections: [],
      testResults: {},
      testingIds: new Set<string>(),
      trusted: true,
      loading: false,
      onTrustWorkspace: vi.fn(),
      onRefresh: vi.fn(),
      onNewConnection: vi.fn(),
      onEditConnection: vi.fn(),
      onDeleteConnection: vi.fn(),
      onMoveScope: vi.fn(),
      onTestConnection: vi.fn(),
      onTestAll: vi.fn(),
      onOpenExpression: vi.fn(),
      onOpenInSqlWorkbench: vi.fn()
    }))
    expect(cmTabMounted.host.textContent).not.toContain('Project Only')
  })

  it('P1-02, P1-03, P1-06, P2-07, P2-31, P2-32: static contract checks for CSS specificity, Shell keys, App interop & shell undo', () => {
    const css = readFileSync(resolve('src/renderer/src/styles.css'), 'utf8')
    expect(css).toContain('.segmented-option[aria-checked="true"]:hover:not(:disabled)')
    expect(css).not.toContain('.ssis-exec-filter-group')
    // Timeline still uses its own buttons for Critical Path and Heat Map.
    expect(css).toContain('button.ssis-exec-filter-btn.is-active:hover:not(:disabled)')
    expect(css).not.toContain('.ssis-shared-script-row .ssis-inline-pill.is-hover-only { display: none; }')
    expect(css).toContain('.ssis-vault-confirm-all')
    expect(css).toContain('.ssis-vault-confirm-label')

    const modalsSrc = readFileSync(resolve('src/renderer/src/ssis-studio/SsisStudioModals.tsx'), 'utf8')
    expect(modalsSrc).toContain('key={unlockProject.id}')
    expect(modalsSrc).toContain('key={editorKey}')
    expect(modalsSrc).toContain('exprModalStateRef.current')

    const appSrc = readFileSync(resolve('src/renderer/src/App.tsx'), 'utf8')
    expect(appSrc).toContain('initialSql')
    // The shared Watching chooser is mounted in both workspaces.
    expect(appSrc.match(/<AgentJobStatus \/>/g)).toHaveLength(2)
    expect(readFileSync(resolve('src/renderer/src/agent/AgentJobStatus.tsx'), 'utf8')).toContain('<WatchingStatus />')

    const shellContrib = readFileSync(resolve('src/renderer/src/contributions/shell.ts'), 'utf8')
    expect(shellContrib).toContain('monaco?.editor?.getEditors?.()')
    expect(shellContrib).toContain("surfaceWorkspace !== 'sql'")
    expect(shellContrib).toContain('[data-workspace="ssis-popout"]')
  })

  it('Round 1 #1, #2, #7, #8, #9: ProjectParamsTab secret save/discard, ExecutionOutputLog grouped virtualization, SsisStudioService searchExecutedQuery/Mode, ExecutionTimelineDock zero-jump clock, and SsisPerfImportModal packageName reset', async () => {
    // #1: ProjectParamsTab Save on reload & unmount preserves staged secret; Discard clears staged secret
    const sensitiveSnap: SsisProjectParamsSnapshot = {
      projectKey: 'proj-1',
      protectionLevel: 'EncryptSensitiveWithPassword',
      requiresPassword: false,
      locked: false,
      parameters: [
        {
          id: 'sp-1',
          name: 'ApiKey',
          dataType: 18,
          dataTypeName: 'String',
          sensitive: true,
          required: true,
          hasValue: true,
          value: null,
          description: ''
        }
      ]
    }
    const setSecret = vi.fn(async () => true)
    const saveParams = vi.fn(async () => sensitiveSnap)
    let latestSave!: () => Promise<boolean>
    const ppSave = mount(createElement(ProjectParamsTab, {
      projectId: 'proj-1',
      projectName: 'SalesEtl',
      loadParams: vi.fn(async () => sensitiveSnap),
      saveParams,
      setSecret,
      onDirtyChange: (_dirty, save) => { latestSave = save },
      onConfirmDirtyReload: async () => await latestSave()
    }))
    await flush()
    // Stage a new secret value
    const editSecretBtn = [...ppSave.host.querySelectorAll('button')].find(b => b.textContent?.includes('Replace'))!
    await act(async () => { editSecretBtn.click() })
    const secretInput = ppSave.host.querySelector<HTMLInputElement>('input[aria-label="New Secret Value for ApiKey"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(secretInput, 'SuperNewSecret!')
      secretInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const stageBtn = [...ppSave.host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Set')!
    await act(async () => { stageBtn.click() })
    await flush()
    expect(setSecret).toHaveBeenCalledWith(expect.objectContaining({ secretName: 'ApiKey', value: 'SuperNewSecret!' }))
    setSecret.mockClear()

    // Click Reload and choose Save -> secret must NOT be cleared with value: ''
    const reloadBtn = ppSave.host.querySelector<HTMLButtonElement>('button[aria-label="Reload Project.params"]')!
    await act(async () => { reloadBtn.click() })
    await flush()
    expect(saveParams).toHaveBeenCalledTimes(1)
    expect(setSecret).not.toHaveBeenCalledWith(expect.objectContaining({ value: '' }))

    // Unmount immediately after Save -> secret must STILL NOT be cleared
    act(() => { ppSave.root.unmount() })
    expect(setSecret).not.toHaveBeenCalledWith(expect.objectContaining({ value: '' }))

    // Discard path on reload -> staged secret IS cleared with value: ''
    const setSecretDiscard = vi.fn(async () => true)
    const ppDiscard = mount(createElement(ProjectParamsTab, {
      projectId: 'proj-1',
      projectName: 'SalesEtl',
      loadParams: vi.fn(async () => sensitiveSnap),
      saveParams: vi.fn(async () => sensitiveSnap),
      setSecret: setSecretDiscard,
      onConfirmDirtyReload: async () => true
    }))
    await flush()
    const editSecretBtn2 = [...ppDiscard.host.querySelectorAll('button')].find(b => b.textContent?.includes('Replace'))!
    await act(async () => { editSecretBtn2.click() })
    const secretInput2 = ppDiscard.host.querySelector<HTMLInputElement>('input[aria-label="New Secret Value for ApiKey"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(secretInput2, 'WillDiscard!')
      secretInput2.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const stageBtn2 = [...ppDiscard.host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Set')!
    await act(async () => { stageBtn2.click() })
    await flush()
    setSecretDiscard.mockClear()
    const reloadBtn2 = ppDiscard.host.querySelector<HTMLButtonElement>('button[aria-label="Reload Project.params"]')!
    await act(async () => { reloadBtn2.click() })
    await flush()
    expect(setSecretDiscard).toHaveBeenCalledWith(expect.objectContaining({ secretName: 'ApiKey', value: '' }))

    // #2: ExecutionOutputLog grouped virtualization renders Group 2 row 0 when scrolled down to Group 2
    const groupedEntries: ExecutionOutputLogEntry[] = []
    for (let g = 0; g < 3; g++) {
      for (let r = 0; r < 120; r++) {
        groupedEntries.push({
          seq: g * 120 + r + 1,
          timestamp: '2026-12-06T03:00:00.000Z',
          level: 'error',
          source: `Group_${g}`,
          message: `Group_${g}_row_${r}`
        })
      }
    }
    const logMounted = mount(createElement(ExecutionOutputLog, {
      status: 'failed',
      packageName: 'Pkg',
      entries: groupedEntries,
      errorCount: 360,
      warningCount: 0,
      droppedCount: 0,
      onClear: vi.fn()
    }))
    const bodyEl = logMounted.host.querySelector<HTMLDivElement>('.ssis-exec-output-body')!
    Object.defineProperty(bodyEl, 'clientHeight', { configurable: true, value: 240 })
    Object.defineProperty(bodyEl, 'scrollHeight', { configurable: true, value: 9000 })
    // Group 0: header(28) + 120*24(2880) = 2908; Group 1: header(28) + 120*24(2880) = 2908; Group 2 starts at 5816
    bodyEl.scrollTop = 5820
    await act(async () => {
      bodyEl.dispatchEvent(new Event('scroll'))
    })
    expect(logMounted.host.textContent).toContain('Group_2_row_0')
    expect(logMounted.host.textContent).not.toContain('Group_0_row_0')

    // #7: SsisStudioService records executedQuery/executedMode from IPC dispatch time, not mutated current state
    let resolveSearch!: (res: unknown) => void
    const searchSvc = new SsisStudioService({
      platform: 'win32',
      ssisStudio: {
        getWorkspace: vi.fn(async () => ({ ok: true as const, value: makeWorkspace() })),
        listRecent: vi.fn(async () => ({ ok: true as const, value: [] })),
        listVault: vi.fn(async () => ({ ok: true as const, value: { available: true, entries: [] } })),
        listExecutions: vi.fn(async () => ({ ok: true as const, value: [] })),
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {},
        searchSolution: vi.fn(() => new Promise(r => { resolveSearch = r })),
        findAllReferences: vi.fn(async () => ({ ok: true as const, value: { matches: [], totalMatches: 0, truncated: false, filesIndexed: 1, filesTruncated: false, fromCache: false, elapsedMs: 1, timedOut: false, lockedProjectsSkipped: [] } }))
      }
    } as never)
    await vi.waitFor(() => expect(searchSvc.getSnapshot().workspace.solutionId).toBe('sol-1'))
    searchSvc.setSearchOptions({ mode: 'search', query: 'Alpha' })
    const searchPromise = searchSvc.runSolutionSearch()
    // Mutate query & mode while IPC is in flight
    searchSvc.setSearchOptions({ mode: 'references', query: 'Beta' })
    resolveSearch({
      ok: true as const,
      value: { matches: [], totalMatches: 0, truncated: false, filesIndexed: 1, filesTruncated: false, fromCache: false, elapsedMs: 1, timedOut: false, lockedProjectsSkipped: [] }
    })
    await searchPromise
    expect(searchSvc.getSnapshot().searchExecutedQuery).toBe('Alpha')
    expect(searchSvc.getSnapshot().searchExecutedMode).toBe('search')
    searchSvc.dispose()

    // #8: ExecutionTimelineDock renders new live snapshot at +0ms on first frame (no 1-frame elapsed jump)
    vi.useFakeTimers()
    const baseLiveSnap: SsisPerfSnapshot = {
      source: 'local',
      isLive: true,
      packageId: 'pkg-1',
      runId: 'run-live-1',
      packageName: 'Pkg',
      status: 'running',
      statusLabel: 'Running',
      capturedAt: new Date().toISOString(),
      totalDurationMs: 1000,
      criticalPathMs: 1000,
      peakParallelism: 1,
      totalRowsProcessed: 0,
      spansTruncated: false,
      totalSpanCount: 1,
      matchedNodeCount: 1,
      unmatchedNodeCount: 0,
      warnings: [],
      spans: [],
      nodeMetrics: [],
      dataFlowPaths: [],
      heatMapByNodeId: {}
    }
    const tlMounted = mount(createElement(ExecutionTimelineDock, { snapshot: baseLiveSnap }))
    await act(async () => { vi.advanceTimersByTime(450) })
    expect(tlMounted.host.textContent).toContain('1.4')
    // Swap to a new snapshot (totalDurationMs: 2000) -> first frame must show 2.00s, NOT 2.45s
    const snap2: SsisPerfSnapshot = { ...baseLiveSnap, capturedAt: new Date().toISOString(), totalDurationMs: 2000 }
    act(() => { tlMounted.root.render(createElement(ExecutionTimelineDock, { snapshot: snap2 })) })
    expect(tlMounted.host.textContent).toContain('2.00s')
    expect(tlMounted.host.textContent).not.toContain('2.4')
    vi.useRealTimers()

    // #9: SsisPerfImportModal resets packageName & runs when packageName prop changes while open
    const modalMounted = mount(createElement(SsisPerfImportModal, {
      open: true,
      packageId: 'pkg-1',
      packageName: 'FirstPkg.dtsx',
      connections: [{ id: 'c1', label: 'SQL-PROD' }],
      onListCatalog: vi.fn(async () => [{ folderId: 1, name: 'ETL', projects: [{ projectId: 10, name: 'Sales', objectVersionLsn: 1, packageCount: 1 }] }]),
      onListRuns: vi.fn(async () => ({ catalogAvailable: true, runs: [], truncated: false })),
      onLoadRun: vi.fn(),
      onImported: vi.fn(),
      onClose: vi.fn()
    }))
    await flush()
    expect(modalMounted.host.querySelector<HTMLInputElement>('input[aria-label="Package (.dtsx) in SSISDB"]')!.value).toBe('FirstPkg.dtsx')
    await act(async () => {
      modalMounted.root.render(createElement(SsisPerfImportModal, {
        open: true,
        packageId: 'pkg-2',
        packageName: 'SecondPkg.dtsx',
        connections: [{ id: 'c1', label: 'SQL-PROD' }],
        onListCatalog: vi.fn(async () => []),
        onListRuns: vi.fn(async () => ({ catalogAvailable: true, runs: [], truncated: false })),
        onLoadRun: vi.fn(),
        onImported: vi.fn(),
        onClose: vi.fn()
      }))
    })
    expect(modalMounted.host.querySelector<HTMLInputElement>('input[aria-label="Package (.dtsx) in SSISDB"]')!.value).toBe('SecondPkg.dtsx')
  })
})
