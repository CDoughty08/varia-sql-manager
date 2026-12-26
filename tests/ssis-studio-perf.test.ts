// @vitest-environment happy-dom
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiResult } from '../src/shared/contracts'
import type { SsisProjectSummary, SsisVaultListResult, SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'
import { resolveContainedPathFromCanonicalRoot, SsisPathViolationError, SsisWorkspaceRegistry } from '../src/main/ssis-workspace-registry'
import { SsisStudioSessionService, type SsisBackendClient } from '../src/main/ssis-studio/session'
import { SsisRecentStore } from '../src/main/ssis-recent'
import { SsisWorkspaceTrustStore } from '../src/main/ssis-workspace-trust'
import { testCipher } from '../src/main/secret-cipher'
import { SsisProjectVault } from '../src/main/ssis-project-vault'
import { emptySsisWorkspace, SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import SolutionExplorer from '../src/renderer/src/ssis-studio/SolutionExplorer'
import StartPage from '../src/renderer/src/ssis-studio/StartPage'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { workbenchFixture } from './fixtures/workbench'

const cleanups: (() => void)[] = []
const tempDirs: string[] = []
const origRaf = globalThis.requestAnimationFrame

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeTempDir(prefix = 'varia-ssis-perf-'): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function mount(element: ReturnType<typeof createElement>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => { root.render(element) })
  cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
  return host
}

const settle = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  document.body.innerHTML = ''
  if (origRaf) {
    globalThis.requestAnimationFrame = origRaf
  } else {
    delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame
  }
  vi.restoreAllMocks()
})

function makeWorkspace(overrides: Partial<SsisWorkspaceSnapshot> = {}): SsisWorkspaceSnapshot {
  const project: SsisProjectSummary = {
    id: 'proj-1',
    name: 'WarehouseEtl',
    projectKey: '11111111-1111-1111-1111-111111111111',
    relativePath: 'WarehouseEtl\\WarehouseEtl.dtproj',
    isExternal: false,
    trusted: true,
    state: 'loaded',
    vaultUnlocked: false,
    startup: true,
    deploymentModel: 'Project',
    targetServerVersion: 'SQLServer2022',
    protectionLevel: 'DontSaveSensitive',
    requiresPassword: false,
    hasProjectParams: true,
    projectParamCount: 2,
    sensitiveParamCount: 0,
    packages: [
      { id: 'pkg-1', name: 'LoadDim.dtsx', relativePath: 'LoadDim.dtsx', entryPoint: true, protectionLevel: 'DontSaveSensitive', executableCount: 3, hasLayoutSidecar: false }
    ],
    connectionManagers: [
      { id: 'cm-1', name: 'Warehouse.conmgr', relativePath: 'Warehouse.conmgr', creationName: 'OLEDB', hasSensitive: false }
    ],
    externalScripts: [],
    variaLayouts: []
  }
  return {
    kind: 'solution',
    solutionId: 'sol-1',
    name: 'EnterpriseDwh250.sln',
    displayLocation: 'C:\\repo\\EnterpriseDwh250',
    format: 'sln',
    trusted: true,
    vaultAvailable: true,
    startupProjectId: 'proj-1',
    projects: [project],
    hostState: { supported: true, status: 'standby' },
    ...overrides
  }
}

function makeMockServiceApi() {
  let workspaceListener: ((ws: SsisWorkspaceSnapshot) => void) | null = null
  const emptyWs = emptySsisWorkspace('win32')
  const emptyVault: SsisVaultListResult = { available: true, entries: [] }

  const listConnections = vi.fn(async () => ({ ok: true as const, value: [] }))
  const listSharedScripts = vi.fn(async () => ({ ok: true as const, value: [] }))
  const listBlueprints = vi.fn(async () => ({ ok: true as const, value: [] }))
  const openSolutionDialog = vi.fn<() => Promise<ApiResult<SsisWorkspaceSnapshot | null>>>(async () => ({ ok: true as const, value: null }))
  const openRecent = vi.fn<() => Promise<ApiResult<SsisWorkspaceSnapshot | null>>>(async () => ({ ok: true as const, value: null }))
  const restoreSessionWorkspace = vi.fn<() => Promise<ApiResult<SsisWorkspaceSnapshot | null>>>(async () => ({ ok: true as const, value: null }))
  const discardSessionRestore = vi.fn(async () => ({ ok: true as const, value: true }))
  const closeSolution = vi.fn(async () => ({ ok: true as const, value: emptyWs }))
  const unlockProject = vi.fn(async () => ({ ok: true as const, value: { workspace: makeWorkspace(), warning: undefined } }))

  const api = {
    platform: 'win32' as const,
    confirmAction: vi.fn(async () => ({ ok: true as const, value: true })),
    ssisStudio: {
      getWorkspace: vi.fn(async () => ({ ok: true as const, value: emptyWs })),
      listRecent: vi.fn(async () => ({ ok: true as const, value: [] })),
      listVault: vi.fn(async () => ({ ok: true as const, value: emptyVault })),
      openSolutionDialog,
      openStandaloneDialog: vi.fn(async () => ({ ok: true as const, value: null })),
      openRecent,
      restoreSessionWorkspace,
      discardSessionRestore,
      closeSolution,
      unlockProject,
      listConnections,
      listSharedScripts,
      listBlueprints,
      onWorkspaceChanged: (cb: (ws: SsisWorkspaceSnapshot) => void) => {
        workspaceListener = cb
        return () => { workspaceListener = null }
      },
      onRecentChanged: () => () => {}
    }
  } as unknown as ConstructorParameters<typeof SsisStudioService>[0]

  return {
    api,
    emitWorkspace: (ws: SsisWorkspaceSnapshot) => workspaceListener?.(ws),
    spies: {
      listConnections,
      listSharedScripts,
      listBlueprints,
      openSolutionDialog,
      openRecent,
      restoreSessionWorkspace,
      discardSessionRestore,
      closeSolution,
      unlockProject
    }
  }
}

describe('SSIS Studio large-project startup & load performance', () => {
  it('shows a solution just opened with its libraries in one update, and says its connections are loading until they arrive', async () => {
    const { api, spies } = makeMockServiceApi()
    let sendScripts: () => void = () => {}, sendConnections: () => void = () => {}
    spies.listSharedScripts.mockImplementation(() => new Promise(resolve => { sendScripts = () => resolve({ ok: true, value: { sharedScripts: [{ name: 'Hash' }] } as never }) }))
    spies.listBlueprints.mockImplementation(async () => ({ ok: true as const, value: { blueprints: [{ name: 'Audit' }] } as never }))
    spies.listConnections.mockImplementation(() => new Promise(resolve => { sendConnections = () => resolve({ ok: true, value: [] }) }))
    const svc = new SsisStudioService(api)
    cleanups.push(() => svc.dispose())
    await settle()
    spies.openSolutionDialog.mockResolvedValueOnce({ ok: true, value: makeWorkspace() })
    const loadingWhenShown: (readonly string[])[] = []
    const stop = svc.subscribe(() => { if (svc.getSnapshot().workspace.kind !== 'none') loadingWhenShown.push(svc.getSnapshot().librariesLoading) })

    await svc.openSolution()
    await settle()
    // No update shows the solution without also saying its libraries are on the way.
    expect(loadingWhenShown[0]).toHaveLength(1)
    // Blueprints are back, but they wait for the shared scripts above them.
    expect(svc.getSnapshot().librariesLoading).toHaveLength(1)
    expect(svc.getSnapshot().blueprints).toEqual([])
    expect(svc.getSnapshot().connectionsLoading).toBe(true)
    expect(svc.getSnapshot().connectionsByProject).toEqual({})

    sendScripts()
    await settle()
    const shown = svc.getSnapshot()
    expect([shown.librariesLoading, shown.sharedScripts.length, shown.blueprints.length]).toEqual([[], 1, 1])
    sendConnections()
    await settle()
    expect(svc.getSnapshot().connectionsLoading).toBe(false)
    expect(Object.values(svc.getSnapshot().connectionsByProject)).toEqual([[]])
    stop()
  })

  it('stops holding the tree for a listing that hangs, and keeps other projects when one is refreshed meanwhile', async () => {
    const { api, spies } = makeMockServiceApi()
    spies.listSharedScripts.mockImplementation(() => new Promise(() => {}))
    const svc = new SsisStudioService(api)
    cleanups.push(() => svc.dispose())
    await settle()
    const base = makeWorkspace()
    spies.openSolutionDialog.mockResolvedValueOnce({ ok: true, value: { ...base, projects: [base.projects[0]!, { ...base.projects[0]!, id: 'proj-2', name: 'Second', startup: false }] } })
    const pending = new Map<string, () => void>()
    spies.listConnections.mockImplementation(((id: string) => new Promise(resolve => { pending.set(id, () => resolve({ ok: true, value: [] })) })) as never)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await svc.openSolution()
      expect(svc.getSnapshot().librariesLoading).toHaveLength(1)
      vi.advanceTimersByTime(5000)
      expect(svc.getSnapshot().librariesLoading).toEqual([])
    } finally { vi.useRealTimers() }

    const first = [...pending.values()]
    const refreshed = svc.refreshConnections('proj-1')
    for (const send of first) send()
    await settle()
    expect(Object.keys(svc.getSnapshot().connectionsByProject)).toEqual(['proj-2'])
    expect(svc.getSnapshot().connectionsLoading).toBe(true)
    pending.get('proj-1')!()
    await refreshed
    expect(Object.keys(svc.getSnapshot().connectionsByProject).sort()).toEqual(['proj-1', 'proj-2'])
    expect(svc.getSnapshot().connectionsLoading).toBe(false)
  })

  it('keeps the last listed shared scripts and blueprints while every project is unloaded', async () => {
    const { api, emitWorkspace, spies } = makeMockServiceApi()
    // Main lists both through a loaded project, so it answers with nothing once there is none.
    let loaded = true
    spies.listSharedScripts.mockImplementation(async () => ({ ok: true as const, value: { sharedScripts: loaded ? [{ name: 'Hash' }] : [] } as never }))
    spies.listBlueprints.mockImplementation(async () => ({ ok: true as const, value: { blueprints: loaded ? [{ name: 'Audit' }] : [] } as never }))
    const svc = new SsisStudioService(api)
    cleanups.push(() => svc.dispose())
    await settle()
    const opened = makeWorkspace()
    spies.openSolutionDialog.mockResolvedValueOnce({ ok: true, value: opened })
    await svc.openSolution()
    await settle()
    const shown = () => { const { sharedScripts, blueprints, sharedScriptsBySolution, blueprintsBySolution } = svc.getSnapshot(); return [sharedScripts, blueprints, ...Object.values(sharedScriptsBySolution), ...Object.values(blueprintsBySolution)].map(list => list.length) }
    expect(shown()).toEqual([1, 1, 1, 1])

    loaded = false
    emitWorkspace({ ...opened, projects: [{ ...opened.projects[0]!, state: 'unloaded' }] })
    await settle()
    await svc.refreshBlueprints()
    await svc.refreshSharedScripts()
    expect(shown()).toEqual([1, 1, 1, 1])
    expect(svc.getSnapshot().librariesLoading).toEqual([])
  })

  it('deduplicates post-open refreshes when onWorkspaceChanged push and IPC return deliver the identical workspace', async () => {
    const { api, emitWorkspace, spies } = makeMockServiceApi()
    const svc = new SsisStudioService(api)
    cleanups.push(() => svc.dispose())
    await settle()

    const opened = makeWorkspace()
    // Simulate Main emitting onWorkspaceChanged right before resolving openSolutionDialog with the same snapshot.
    spies.openSolutionDialog.mockImplementationOnce(async () => {
      emitWorkspace(opened)
      return { ok: true, value: opened }
    })

    await svc.openSolution()
    await settle()

    expect(spies.listConnections).toHaveBeenCalledTimes(1)
    expect(spies.listSharedScripts).toHaveBeenCalledTimes(1)
    expect(spies.listBlueprints).toHaveBeenCalledTimes(1)

    // Host state transition alone must NOT re-scan connections/scripts/blueprints across all packages.
    emitWorkspace({ ...opened, hostState: { supported: true, status: 'ready' } })
    await settle()

    expect(spies.listConnections).toHaveBeenCalledTimes(1)
    expect(spies.listSharedScripts).toHaveBeenCalledTimes(1)
    expect(spies.listBlueprints).toHaveBeenCalledTimes(1)

    // Genuine state transition (locked -> loaded via unlockProject) DOES refresh once even when pushed + returned.
    const unlockedWs = makeWorkspace({
      projects: [{ ...opened.projects[0]!, vaultUnlocked: true }]
    })
    spies.unlockProject.mockImplementationOnce(async () => {
      emitWorkspace(unlockedWs)
      return { ok: true, value: { workspace: unlockedWs, warning: undefined } }
    })
    await svc.unlockProject({ projectId: 'proj-1', password: 'pw', rememberInVault: false, tryOtherLocked: false })
    await settle()

    expect(spies.listConnections).toHaveBeenCalledTimes(2)
    expect(spies.listSharedScripts).toHaveBeenCalledTimes(2)
    expect(spies.listBlueprints).toHaveBeenCalledTimes(2)

    // Close clears signature so reopening triggers a fresh single refresh even when IPC does not push onWorkspaceChanged.
    await svc.closeSolution()
    await settle()
    const reopened = makeWorkspace()
    spies.openRecent.mockResolvedValueOnce({ ok: true, value: reopened })
    await svc.openRecent('recent-1')
    await settle()

    expect(spies.listConnections).toHaveBeenCalledTimes(3)
    expect(spies.listSharedScripts).toHaveBeenCalledTimes(3)
    expect(spies.listBlueprints).toHaveBeenCalledTimes(3)
  })

  it('sets restoringWorkspaceName synchronously, defers IPC until after first paint, and clears cleanly on success/failure/supersede', async () => {
    const rafQueue: FrameRequestCallback[] = []
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })

    const { api, emitWorkspace, spies } = makeMockServiceApi()
    const svc = new SsisStudioService(api)
    cleanups.push(() => svc.dispose())
    await settle()

    const restoredWs = makeWorkspace()
    spies.restoreSessionWorkspace.mockImplementationOnce(async () => {
      emitWorkspace(restoredWs)
      return { ok: true, value: restoredWs }
    })

    const restorePromise = svc.restoreSessionWorkspace('tok-restore-1', 'EnterpriseDwh250.sln')

    // Immediately visible BEFORE first animation frame; IPC has NOT been invoked yet.
    expect(svc.getSnapshot().restoringWorkspaceName).toBe('EnterpriseDwh250.sln')
    expect(spies.restoreSessionWorkspace).not.toHaveBeenCalled()
    expect(rafQueue.length).toBe(1)

    // Flush rAF + macrotask -> restore runs, refreshes fire ONCE, restoringWorkspaceName clears.
    rafQueue.shift()!(16)
    await restorePromise
    await settle()

    expect(spies.restoreSessionWorkspace).toHaveBeenCalledTimes(1)
    expect(svc.getSnapshot().workspace.kind).toBe('solution')
    expect(svc.getSnapshot().restoringWorkspaceName).toBeNull()
    expect(spies.listConnections).toHaveBeenCalledTimes(1)

    // Failure case: restoringWorkspaceName must never stay stuck.
    await svc.closeSolution()
    await settle()
    spies.restoreSessionWorkspace.mockResolvedValueOnce({ ok: false, error: 'Solution disappeared' })
    const failPromise = svc.restoreSessionWorkspace('tok-fail', 'Missing.sln')
    expect(svc.getSnapshot().restoringWorkspaceName).toBe('Missing.sln')
    rafQueue.shift()!(32)
    await failPromise
    expect(svc.getSnapshot().restoringWorkspaceName).toBeNull()
    expect(svc.getSnapshot().error).toBe('Solution disappeared')

    // Superseded before paint: another workspace opens before rAF fires -> token is discarded, IPC skipped.
    const supersededPromise = svc.restoreSessionWorkspace('tok-superseded', 'Old.sln')
    expect(svc.getSnapshot().restoringWorkspaceName).toBe('Old.sln')
    emitWorkspace(makeWorkspace({ solutionId: 'sol-newer' }))
    expect(svc.getSnapshot().restoringWorkspaceName).toBeNull()
    rafQueue.shift()!(48)
    await supersededPromise
    expect(spies.discardSessionRestore).toHaveBeenCalledWith('tok-superseded')
    expect(spies.restoreSessionWorkspace).toHaveBeenCalledTimes(2)
  })

  it('renders non-blocking restoring indicators in SolutionExplorer and StartPage while restoringWorkspaceName is set', () => {
    const emptyWs = emptySsisWorkspace('win32')
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const host = mount(createElement(
      WorkbenchProvider,
      {
        workbench: fixture as unknown as Workbench,
        children: createElement('div', null,
          createElement(SolutionExplorer, {
            workspace: emptyWs,
            recent: [],
            vault: { available: true, entries: [] },
            filter: '',
            selectedNodeKey: null,
            busy: false,
            restoringWorkspaceName: 'EnterpriseDwh250.sln',
            onFilterChange: () => {},
            onSelectNode: () => {},
            onOpenSolution: () => {},
            onNewProject: () => {},
            onImportSsisdb: () => {},
            onOpenRecent: () => {},
            onCloseSolution: () => {},
            onLoadProject: () => {},
            onUnloadProject: () => {},
            onUnlockProject: () => {},
            onTrustWorkspace: () => {},
            onManageVault: () => {}
          }),
          createElement(StartPage, {
            platform: 'win32',
            restoringWorkspaceName: 'EnterpriseDwh250.sln'
          })
        )
      }
    ))

    const restoringEls = host.querySelectorAll('[data-ssis-restoring="true"]')
    expect(restoringEls.length).toBe(2)
    expect(host.textContent).toContain('Restoring EnterpriseDwh250.sln…')
    expect(host.textContent).not.toContain('No solution or project open')
  })

  it('batch-registers contained files with single root canonicalization and identical fail-closed security invariants', async () => {
    const base = makeTempDir()
    const projDir = join(base, 'LargeProj')
    const outsideDir = join(base, 'Outside')
    mkdirSync(join(projDir, '.git'), { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    const dtproj = join(projDir, 'LargeProj.dtproj')
    writeFileSync(dtproj, '<Project/>', 'utf8')
    writeFileSync(join(projDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    writeFileSync(join(outsideDir, 'secret.dtsx'), '<DTS:Executable/>', 'utf8')

    const validRelPaths: string[] = []
    for (let i = 0; i < 40; i++) {
      const name = `Pkg_${String(i).padStart(4, '0')}.dtsx`
      writeFileSync(join(projDir, name), '<DTS:Executable/>', 'utf8')
      validRelPaths.push(name)
    }

    const realpathCalls: string[] = []
    const reg = new SsisWorkspaceRegistry({
      realpath: async p => {
        realpathCalls.push(p)
        return realpathSync.native(p)
      }
    })
    const projHandle = await reg.registerFromDialog('project', dtproj)
    realpathCalls.length = 0

    const batchInputs = [
      ...validRelPaths,
      '../Outside/secret.dtsx',
      '.git/HEAD',
      'CON.dtsx',
      'Pkg_0000.dtsx:secretstream',
      'NonExistentFuture.dtsx'
    ]
    const handles = await reg.registerContainedFiles(projHandle.id, batchInputs)

    // Base directory canonicalized ONCE for the entire 45-file batch (not 45x!).
    expect(realpathCalls.length).toBe(1)

    // All 40 valid packages registered with exact canonical paths.
    for (let i = 0; i < validRelPaths.length; i++) {
      expect(handles[i]).not.toBeNull()
      expect(handles[i]!.canonicalPath.toLowerCase()).toBe(realpathSync.native(join(projDir, validRelPaths[i]!)).toLowerCase())
    }
    // Traversal, .git, reserved Windows device name, and ADS all fail closed -> null.
    expect(handles[40]).toBeNull()
    expect(handles[41]).toBeNull()
    expect(handles[42]).toBeNull()
    expect(handles[43]).toBeNull()
    // Non-existent relative path inside root is still allowed lexically (matching registerContainedFile).
    expect(handles[44]).not.toBeNull()

    // Escaping symlink and dangling symlink fail closed via injected lstat/realpath.
    const symlinkReg = new SsisWorkspaceRegistry({
      lstat: async p => {
        if (p.endsWith('escape.dtsx') || p.endsWith('dangling.dtsx')) {
          return { isSymbolicLink: () => true, isDirectory: () => false }
        }
        return { isSymbolicLink: () => false, isDirectory: () => true }
      },
      readlink: async p => {
        if (p.endsWith('escape.dtsx')) return join(outsideDir, 'secret.dtsx')
        if (p.endsWith('dangling.dtsx')) return join(projDir, 'missing-target.dtsx')
        throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' })
      },
      realpath: async p => {
        if (p.endsWith('escape.dtsx')) return realpathSync.native(join(outsideDir, 'secret.dtsx'))
        if (p.endsWith('dangling.dtsx')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return realpathSync.native(p)
      }
    })
    const symProj = await symlinkReg.registerFromDialog('project', dtproj)
    const symHandles = await symlinkReg.registerContainedFiles(symProj.id, ['escape.dtsx', 'dangling.dtsx', 'Pkg_0000.dtsx'])
    expect(symHandles[0]).toBeNull()
    expect(symHandles[1]).toBeNull()
    expect(symHandles[2]).not.toBeNull()

    // Exported resolveContainedPathFromCanonicalRoot validates canonicalRoot upfront.
    await expect(resolveContainedPathFromCanonicalRoot('relative/root', 'Pkg_0000.dtsx')).rejects.toThrow(SsisPathViolationError)
    await expect(resolveContainedPathFromCanonicalRoot('\\\\server\\share\\root', 'Pkg_0000.dtsx', { platform: 'win32' })).rejects.toThrow(SsisPathViolationError)
  })

  it('loads multi-project solutions with bounded concurrency (<=4) deterministically while preserving .sln project order', async () => {
    const base = makeTempDir()
    const solPath = join(base, 'Multi.sln')
    writeFileSync(solPath, '', 'utf8')
    const projectEntries: { name: string; relativePath: string; projectGuid: string }[] = []
    for (let i = 0; i < 6; i++) {
      const name = `Proj_${i}`
      const dir = join(base, name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `${name}.dtproj`), '<Project/>', 'utf8')
      projectEntries.push({
        name,
        relativePath: `${name}\\${name}.dtproj`,
        projectGuid: `{11111111-1111-4111-8111-00000000000${i}}`
      })
    }

    let inFlight = 0
    let maxInFlight = 0
    const gates = new Map<number, () => void>()
    let resolveFourInFlight!: () => void
    const fourInFlight = new Promise<void>(resolve => { resolveFourInFlight = resolve })

    const backend: SsisBackendClient = {
      async request(method, params) {
        if (method === 'ssisStudio.openSolution') {
          return {
            solutionSessionId: 'sess-multi',
            name: 'Multi',
            format: 'sln',
            projects: projectEntries
          } as never
        }
        if (method === 'ssisStudio.openProject') {
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          const projPath = (params as { projectPath: string }).projectPath
          const idx = Number(/Proj_(\d)/.exec(projPath)?.[1] ?? 0)
          if (inFlight === 4) resolveFourInFlight()
          if (idx < 4) {
            await new Promise<void>(resolve => { gates.set(idx, resolve) })
          }
          inFlight--
          return {
            name: `Proj_${idx}`,
            deploymentModel: 'Project',
            targetServerVersion: 'SQLServer2022',
            protectionLevel: 'DontSaveSensitive',
            requiresPassword: false,
            locked: false,
            hasProjectParams: false,
            projectParamCount: 0,
            sensitiveParamCount: 0,
            packages: [],
            connectionManagers: [],
            externalScripts: [],
            variaLayouts: []
          } as never
        }
        return {} as never
      }
    }

    const registry = new SsisWorkspaceRegistry()
    const storeDir = makeTempDir('varia-ssis-stores-')
    const session = new SsisStudioSessionService({
      backend,
      registry,
      trust: new SsisWorkspaceTrustStore(join(storeDir, 'trust.json')),
      vault: new SsisProjectVault(join(storeDir, 'vault.json'), testCipher(), { platform: 'win32' }),
      recent: new SsisRecentStore(join(storeDir, 'recent.json')),
      authorizeExternalProject: async () => false
    })

    const handle = await session.prepareSessionRestoreHandle('solution', solPath)
    const openPromise = session.openPreparedRestoreHandle(handle)

    // Wait deterministically until exactly 4 openProject calls are concurrently in flight (no setTimeout).
    await fourInFlight
    expect(inFlight).toBe(4)
    expect(maxInFlight).toBe(4)

    // Release in reverse order (3, 2, 1, 0) to prove .sln order is preserved regardless of completion order.
    for (const idx of [3, 2, 1, 0]) {
      gates.get(idx)?.()
    }

    const snapshot = await openPromise
    expect(snapshot).not.toBeNull()

    expect(maxInFlight).toBe(4)
    expect(snapshot!.projects.map(p => p.name)).toEqual(['Proj_0', 'Proj_1', 'Proj_2', 'Proj_3', 'Proj_4', 'Proj_5'])
    expect(snapshot!.projects[0]!.startup).toBe(true)
    expect(snapshot!.projects.slice(1).every(p => !p.startup)).toBe(true)
  })

  it('cleans up registered child handles when a concurrent solution open is superseded mid-load', async () => {
    const base = makeTempDir()
    const sol1Path = join(base, 'Old.sln')
    const sol2Path = join(base, 'New.sln')
    writeFileSync(sol1Path, '', 'utf8')
    writeFileSync(sol2Path, '', 'utf8')
    mkdirSync(join(base, 'OldProj'), { recursive: true })
    mkdirSync(join(base, 'NewProj'), { recursive: true })
    writeFileSync(join(base, 'OldProj', 'OldProj.dtproj'), '<Project/>', 'utf8')
    writeFileSync(join(base, 'OldProj', 'PkgA.dtsx'), '<DTS:Executable/>', 'utf8')
    writeFileSync(join(base, 'NewProj', 'NewProj.dtproj'), '<Project/>', 'utf8')
    writeFileSync(join(base, 'NewProj', 'PkgB.dtsx'), '<DTS:Executable/>', 'utf8')

    let releaseRegister!: () => void
    let registerStarted!: () => void
    const registerStartedPromise = new Promise<void>(resolve => { registerStarted = resolve })
    const registerGate = new Promise<void>(resolve => { releaseRegister = resolve })

    const backend: SsisBackendClient = {
      async request(method, params) {
        if (method === 'ssisStudio.openSolution') {
          const slnPath = (params as { solutionPath: string }).solutionPath
          const isOld = slnPath.endsWith('Old.sln')
          return {
            solutionSessionId: isOld ? 'sess-old' : 'sess-new',
            name: isOld ? 'Old' : 'New',
            format: 'sln',
            projects: [{
              name: isOld ? 'OldProj' : 'NewProj',
              relativePath: isOld ? 'OldProj\\OldProj.dtproj' : 'NewProj\\NewProj.dtproj',
              projectGuid: isOld ? '{11111111-1111-4111-8111-000000000011}' : '{22222222-2222-4222-8222-000000000022}'
            }]
          } as never
        }
        if (method === 'ssisStudio.openProject') {
          const projPath = (params as { projectPath: string }).projectPath
          const isOld = projPath.endsWith('OldProj.dtproj')
          return {
            name: isOld ? 'OldProj' : 'NewProj',
            deploymentModel: 'Project',
            targetServerVersion: 'SQLServer2022',
            protectionLevel: 'DontSaveSensitive',
            requiresPassword: false,
            locked: false,
            hasProjectParams: false,
            projectParamCount: 0,
            sensitiveParamCount: 0,
            packages: [{
              name: isOld ? 'PkgA.dtsx' : 'PkgB.dtsx',
              relativePath: isOld ? 'PkgA.dtsx' : 'PkgB.dtsx',
              entryPoint: true,
              protectionLevel: 'DontSaveSensitive',
              executableCount: 1,
              hasLayoutSidecar: false
            }],
            connectionManagers: [],
            externalScripts: [],
            variaLayouts: []
          } as never
        }
        return {} as never
      }
    }

    const registeredOldPkgIds: string[] = []
    const registry = new SsisWorkspaceRegistry()
    const origBatch = registry.registerContainedFiles.bind(registry)
    registry.registerContainedFiles = async (parentId, relPaths) => {
      const handles = await origBatch(parentId, relPaths)
      if (relPaths.includes('PkgA.dtsx')) {
        for (let i = 0; i < relPaths.length; i++) {
          if (relPaths[i] === 'PkgA.dtsx' && handles[i]) registeredOldPkgIds.push(handles[i]!.id)
        }
        registerStarted()
        await registerGate
      }
      return handles
    }

    const storeDir = makeTempDir('varia-ssis-supersede-')
    const session = new SsisStudioSessionService({
      backend,
      registry,
      trust: new SsisWorkspaceTrustStore(join(storeDir, 'trust.json')),
      vault: new SsisProjectVault(join(storeDir, 'vault.json'), testCipher(), { platform: 'win32' }),
      recent: new SsisRecentStore(join(storeDir, 'recent.json')),
      authorizeExternalProject: async () => false
    })

    const oldHandle = await session.prepareSessionRestoreHandle('solution', sol1Path)
    const oldOpenPromise = session.openPreparedRestoreHandle(oldHandle)
    await registerStartedPromise

    // Supersede while applyLoadedProject already registered PkgA.dtsx into registry, then let applyLoadedProject return.
    const newOpenPromise = session.openFromDialogPath(sol2Path)
    releaseRegister()

    const [oldResult, newResult] = await Promise.all([oldOpenPromise, newOpenPromise])
    expect(oldResult).toBeNull()
    expect(newResult.name).toBe('New')

    // PkgA.dtsx was registered during Old open and MUST be deleted on rollback (zero leaks).
    expect(registeredOldPkgIds.length).toBe(1)
    for (const leakedId of registeredOldPkgIds) {
      expect(registry.get(leakedId)).toBeUndefined()
    }
    expect(registry.get(oldHandle.id)).toBeUndefined()
  })
})
