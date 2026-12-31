// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisRecentView, SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'
import type { SsisExecutionEvent } from '../src/shared/ssis-studio/execution'
import type { SsisSolutionSearchMatch, SsisSolutionSearchResult } from '../src/shared/ssis-studio/search'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import { connectionAccent } from '../src/shared/theme/connection-colors'
import { stylesheetRules } from './fixtures/css-rules'
import { deferred } from './fixtures/documents'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import SolutionExplorerPane, { type SolutionExplorerProps } from '../src/renderer/src/ssis-studio/explorer/SolutionExplorerPane'
import {
  blueprintsForSolution,
  sharedScriptsForSolution
} from '../src/renderer/src/ssis-studio/services/workspace-collection'
import { SsisSearchPane } from '../src/renderer/src/ssis-studio/SsisOuterPanes'
import SsisSearchDock from '../src/renderer/src/ssis-studio/SsisSearchDock'
import SolutionAppearanceDialog from '../src/renderer/src/ssis-studio/SolutionAppearanceDialog'
import { createSsisTabAdapter } from '../src/renderer/src/ssis-studio/SsisDocumentPanels'
import { SsisDocumentService } from '../src/renderer/src/ssis-studio/SsisDocumentService'
import { SsisStudioService, type SsisSolutionClosedEvent } from '../src/renderer/src/ssis-studio/SsisStudioService'
import StartPage from '../src/renderer/src/ssis-studio/StartPage'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

function makeSolution(id: string, opts: {
  readonly name: string
  readonly projectId: string
  readonly projectName: string
  readonly packageId: string
  readonly packageName?: string
  readonly alias?: string
  readonly color?: string
  readonly favorite?: boolean
  readonly trusted?: boolean
}): SsisWorkspaceSnapshot {
  const pkgName = opts.packageName ?? 'Load.dtsx'
  return {
    kind: 'solution',
    solutionId: id,
    name: opts.name,
    format: 'sln',
    displayLocation: `C:\\Work\\${opts.name}`,
    trusted: opts.trusted ?? true,
    vaultAvailable: true,
    ...(opts.alias ? { alias: opts.alias } : {}),
    ...(opts.color ? { color: opts.color } : {}),
    ...(opts.favorite !== undefined ? { favorite: opts.favorite } : {}),
    hostState: { supported: true, status: 'standby', installedBands: ['16.0'] },
    projects: [
      {
        id: opts.projectId,
        projectKey: opts.projectId,
        name: opts.projectName,
        relativePath: `${opts.projectName}\\${opts.projectName}.dtproj`,
        isExternal: false,
        trusted: opts.trusted ?? true,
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
          {
            id: opts.packageId,
            name: pkgName,
            relativePath: `${opts.projectName}\\${pkgName}`,
            protectionLevel: 'DontSaveSensitive',
            executableCount: 3,
            entryPoint: true,
            hasLayoutSidecar: false
          }
        ],
        connectionManagers: [
          { id: `conn-${id}`, name: `DWH_${id}`, relativePath: `${opts.projectName}\\DWH.conmgr`, creationName: 'OLEDB', hasSensitive: false }
        ],
        externalScripts: [],
        variaLayouts: []
      }
    ]
  }
}

function makeMultiSnapshot(
  workspaces: readonly SsisWorkspaceSnapshot[],
  activeSolutionId?: string,
  extra?: { readonly alreadyOpen?: boolean }
): SsisWorkspaceSnapshot {
  const primary = (activeSolutionId ? workspaces.find(w => w.solutionId === activeSolutionId) : undefined) ?? workspaces[0]!
  return {
    ...primary,
    workspaces,
    activeSolutionId: primary.solutionId,
    ...(extra?.alreadyOpen ? { alreadyOpen: true } : {})
  }
}

function makeMockWorkbench(themeMode: 'dark' | 'light' = 'dark'): Workbench {
  const active = resolveBuiltin(themeMode)
  const themeSnap = { active }
  const emptyListeners = () => () => {}
  const emptyObj = {}
  const studioSnap = { sharedScripts: [], sharedScriptsBySolution: {}, blueprints: [], blueprintsBySolution: {}, folderToggleRequest: null }
  return {
    theme: {
      subscribe: emptyListeners,
      getSnapshot: () => themeSnap,
      accent: (color: string | undefined) => connectionAccent(color, active)
    },
    menuTargets: { register: vi.fn(() => ({ dispose: vi.fn() })) },
    menus: {
      openForElement: vi.fn(),
      menuFor: { getSnapshot: () => null, subscribe: emptyListeners }
    },
    panes: { getSnapshot: () => emptyObj, subscribe: emptyListeners, location: () => 'grid' },
    ssisPanes: { getSnapshot: () => emptyObj, subscribe: emptyListeners, location: () => 'grid' },
    ssisStudio: { subscribe: emptyListeners, getSnapshot: () => studioSnap }
  } as unknown as Workbench
}

describe('SSIS search dock package identity', () => {
  const shared = { projectId: 'etl', projectName: 'SharedEtl', packageId: 'refresh', packageName: 'RefreshLedger.dtsx' }
  const finance = makeSolution('finance', { ...shared, name: 'Finance.sln' })
  const archive = makeSolution('archive', { ...shared, name: 'Archive.sln', projectId: 'old-etl', packageId: 'old-refresh' })
  const query = 'SharedLedger'

  function hit(ws: SsisWorkspaceSnapshot, projectId = ws.projects[0]!.id, packageId = ws.projects[0]!.packages[0]!.id): SsisSolutionSearchMatch {
    return {
      category: 'sql', projectName: shared.projectName, packageName: shared.packageName,
      symbolName: 'Execute SQL', locationLabel: 'RefreshLedger › Execute SQL',
      snippet: 'SELECT * FROM SharedLedger', matchStart: 14, matchLength: query.length,
      target: { solutionId: ws.solutionId!, projectId, packageId, surface: 'controlFlow', nodeId: 'task', line: 1, column: 15 }
    }
  }

  function renderDock(workspaces: readonly SsisWorkspaceSnapshot[], matches: SsisSolutionSearchMatch[], solutionId: string | null = null) {
    const host = document.createElement('div')
    const root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))
    const onNavigate = vi.fn()
    act(() => root.render(createElement(SsisSearchDock, {
      mode: 'search', query, categories: ['sql'], solutionId, workspaces, projectId: null,
      projects: workspaces.filter(ws => !solutionId || ws.solutionId === solutionId).flatMap(ws => ws.projects),
      caseSensitive: false, wholeWord: false, useRegex: false, symbolKind: 'auto',
      loading: false, error: '', focusToken: 0,
      result: {
        matches, totalMatches: matches.length, truncated: false, timedOut: false, filesIndexed: matches.length,
        filesTruncated: false, fromCache: false, lockedProjectsSkipped: [], elapsedMs: 1
      },
      onNavigate, onOptionsChange: vi.fn(), onRunSearch: vi.fn(), onFindReferencesForSymbol: vi.fn()
    })))
    const headers = Array.from(host.querySelectorAll<HTMLButtonElement>('.ssis-search-group-header'))
    return { host, headers, onNavigate }
  }

  it('keeps identical matches in separate collapsible groups and opens the destination named by each header', () => {
    const { host, headers, onNavigate } = renderDock([finance, archive], [hit(archive), hit(finance)])
    expect(headers).toHaveLength(2)
    for (const ws of [finance, archive]) {
      const header = headers.find(h => h.textContent?.includes(ws.name))!
      expect(header.textContent).toContain(shared.projectName)
      expect(header.textContent).toContain(shared.packageName)
      const rows = header.closest('.ssis-search-group')!.querySelectorAll<HTMLButtonElement>('.ssis-search-row-main')
      expect(rows).toHaveLength(1)
      act(() => rows[0]!.click())
      expect(onNavigate).toHaveBeenLastCalledWith(hit(ws))
      act(() => header.click())
      expect(host.querySelectorAll('.ssis-search-row-main')).toHaveLength(ws === finance ? 1 : 0)
    }
  })

  it.each([finance, archive])('shows the owner alias in a search scoped to $name while both solutions are open', ws => {
    const named = [finance, archive].map(w => ({ ...w, alias: w === finance ? 'East' : 'West' }))
    const { headers } = renderDock(named, [hit(ws)], ws.solutionId)
    expect(headers).toHaveLength(1)
    expect(headers[0]!.textContent).toContain(ws === finance ? 'East' : 'West')
    expect(headers[0]!.textContent).not.toContain(ws.displayLocation)
  })

  it('shows each path when two solutions use the same alias', () => {
    const named = [finance, archive].map(w => ({ ...w, alias: 'Ledger ETL' }))
    const { headers } = renderDock(named, [hit(finance), hit(archive)])
    expect(headers).toHaveLength(2)
    for (const ws of named) {
      expect(headers.some(h => h.textContent?.includes(ws.alias) && h.textContent.includes(ws.displayLocation))).toBe(true)
    }
  })

  it('uses folder labels to disambiguate aliased results and project filters and offers display paths on hover', () => {
    const named = [finance, archive].map(w => ({ ...w, alias: 'Ledger ETL', folderLabel: w === finance ? 'Live' : 'Backup' }))
    const { host, headers } = renderDock(named, [hit(finance), hit(archive)])
    const project = host.querySelector<HTMLSelectElement>('select[aria-label="Filter by Project"]')!
    for (const ws of named) {
      const option = Array.from(project.options).find(o => o.value === ws.projects[0]!.id)!
      expect(option.textContent).toContain(shared.projectName)
      expect(option.textContent).toContain(ws.alias)
      expect(option.textContent).toContain(ws.folderLabel)
      const header = headers.find(h => h.textContent?.includes(ws.folderLabel))!
      expect(header.textContent).toContain(ws.alias)
      expect(header.title).toContain(ws.displayLocation)
    }
  })

  it('keeps groups distinct when an alias copies a folder-qualified label and the display paths also match', () => {
    const displayLocation = 'Data/ETL.sln'
    const live = { ...finance, displayLocation, alias: 'Reports', folderLabel: 'Live' }
    const copy = { ...archive, displayLocation, alias: 'Reports (Live)' }
    const { headers } = renderDock([live, copy], [hit(live), hit(copy)])
    expect(headers).toHaveLength(2)
    expect(headers[0]!.textContent).not.toBe(headers[1]!.textContent)
    for (const header of headers) expect(header.textContent).toContain(displayLocation)
  })

  it('allows long folder and file names to wrap inside a narrow result header', () => {
    const style = stylesheetRules().filter(rule => rule.selector === '.ssis-search-group-header').flatMap(rule => rule.declarations)
    expect(style).toContainEqual({ property: 'white-space', value: 'normal' })
    expect(style).toContainEqual({ property: 'overflow-wrap', value: 'anywhere' })
  })

  it('keeps the solution in the group key even for targets without project or package handles', () => {
    const matches = [finance, archive].map(ws => ({
      ...hit(ws), target: { solutionId: ws.solutionId, surface: 'controlFlow' as const }
    }))
    const { headers } = renderDock([finance, archive], matches)
    expect(headers).toHaveLength(2)
    expect(headers[0]!.textContent).toContain(finance.name)
    expect(headers[1]!.textContent).toContain(archive.name)
  })

  it('keeps single-solution headers compact and combines only matches with the same project and package IDs', () => {
    const { headers } = renderDock([finance], [hit(finance), hit(finance, 'other'), hit(finance, 'etl', 'copy'), hit(finance)])
    expect(headers).toHaveLength(3)
    expect(headers.map(h => h.closest('.ssis-search-group')!.querySelectorAll('.ssis-search-row-main').length)).toEqual([2, 1, 1])
    for (const header of headers) expect(header.textContent).not.toContain(finance.name)
  })
})

describe('SSIS search scope across solution changes', () => {
  const project = makeSolution('finance', { name: 'Finance.sln', projectId: 'ledger', projectName: 'Ledger', packageId: 'load' })
  const finance: SsisWorkspaceSnapshot = {
    ...project, projects: [...project.projects, { ...project.projects[0]!, id: 'tax', name: 'Tax', state: 'unloaded', packages: [] }]
  }
  const archive = makeSolution('archive', { name: 'Archive.sln', projectId: 'records', projectName: 'Records', packageId: 'backup' })
  const query = 'FinanceLedger'
  const result: SsisSolutionSearchResult = {
    matches: [{
      category: 'components', projectName: 'Ledger', symbolName: query, locationLabel: 'Load.dtsx', snippet: query,
      matchStart: 0, matchLength: query.length,
      target: { solutionId: 'finance', projectId: 'ledger', packageId: 'load', surface: 'controlFlow', nodeId: query }
    }],
    totalMatches: 1, truncated: false, timedOut: false, filesIndexed: 1, filesTruncated: false,
    fromCache: false, lockedProjectsSkipped: [], elapsedMs: 1
  }
  const cleared = { searchQuery: query, searchResult: null, searchUnloadedProjects: [], searchExecutedQuery: '', searchError: '', searchLoading: false }

  async function searchFixture() {
    let changed!: (ws: SsisWorkspaceSnapshot) => void
    const search = vi.fn().mockResolvedValue({ ok: true, value: result })
    const cancel = vi.fn(async () => ({ ok: true, value: { cancelled: 1 } }))
    const loadProject = vi.fn()
    const service = new SsisStudioService({
      platform: 'win32',
      ssisStudio: {
        getWorkspace: async () => ({ ok: true, value: makeMultiSnapshot([finance, archive]) }),
        listRecent: async () => ({ ok: true, value: [] }),
        listVault: async () => ({ ok: true, value: { available: true, entries: [] } }),
        onWorkspaceChanged: (listener: typeof changed) => { changed = listener; return () => {} },
        onRecentChanged: () => () => {},
        closeSolution: async () => ({ ok: true, value: makeMultiSnapshot([archive]) }),
        searchSolution: search, findAllReferences: search, cancel, loadProject
      }
    } as never)
    cleanups.push(() => service.dispose())
    await vi.waitFor(() => expect(service.getSnapshot().workspaces).toHaveLength(2))
    service.openSearchDock({ query, solutionId: 'finance' })
    return { service, changed, search, cancel, loadProject }
  }

  it('clears completed Finance hits and skipped projects when Finance closes, keeping the query for Archive', async () => {
    const { service, search } = await searchFixture()
    await service.runSolutionSearch()
    expect(service.getSnapshot()).toMatchObject({ searchResult: result, searchUnloadedProjects: [{ id: 'tax', name: 'Tax' }] })
    await service.closeSolution({ solutionId: 'finance' })
    expect(service.getSnapshot()).toMatchObject({ ...cleared, searchSolutionId: null, activeSolutionId: 'archive' })
    search.mockResolvedValueOnce({ ok: true, value: { ...result, matches: [], totalMatches: 0 } })
    await service.runSolutionSearch()
    expect(search.mock.calls.at(-1)![0]).not.toHaveProperty('solutionId')
    expect(service.getSnapshot().searchResult?.totalMatches).toBe(0)
  })

  it.each(['close', 'add', 'solution scope', 'project scope'])('cancels the previous search and ignores its late reply on %s', async change => {
    const { service, changed, search, cancel } = await searchFixture()
    if (change === 'add') service.setSearchOptions({ solutionId: null })
    if (change === 'project scope') service.setSearchOptions({ mode: 'references' })
    const reply = deferred<unknown>()
    search.mockReturnValueOnce(reply.promise)
    const pending = service.runSolutionSearch()
    expect(service.getSnapshot().searchLoading).toBe(true)
    const { requestId } = search.mock.calls[0][0]
    if (change === 'close') await service.closeSolution({ solutionId: 'finance' })
    if (change === 'add') changed(makeMultiSnapshot([finance, archive, makeSolution('sales', {
      name: 'Sales.sln', projectId: 'orders', projectName: 'Orders', packageId: 'import'
    })]))
    if (change === 'solution scope') service.setSearchOptions({ solutionId: 'archive' })
    if (change === 'project scope') service.openSearchDock({ projectId: 'ledger' })
    const loading = service.getSnapshot().searchLoading
    reply.resolve(change === 'project scope' ? { ok: false, error: 'Old scope failed' } : { ok: true, value: result })
    await pending
    expect(service.getSnapshot()).toMatchObject(cleared)
    expect(loading).toBe(false)
    expect(cancel).toHaveBeenCalledWith([requestId])
  })

  it('drops the previous solution’s project filter when opening Search for another solution', async () => {
    const { service, search } = await searchFixture()
    service.setSearchOptions({ projectId: 'ledger' })
    await service.runSolutionSearch()
    expect(search.mock.calls[0][0]).toMatchObject({ solutionId: 'finance', projectId: 'ledger' })
    service.openSearchDock({ solutionId: 'archive' })
    expect(service.getSnapshot()).toMatchObject({ ...cleared, searchSolutionId: 'archive', searchProjectId: null })
    search.mockResolvedValueOnce({ ok: true, value: { ...result, matches: [], totalMatches: 0 } })
    await service.runSolutionSearch()
    expect(search.mock.calls[1][0]).toMatchObject({ solutionId: 'archive' })
    expect(search.mock.calls[1][0]).not.toHaveProperty('projectId')
  })

  it('does not restart the old search when a skipped project finishes loading after the scope changed', async () => {
    const { service, search, loadProject } = await searchFixture()
    await service.runSolutionSearch()
    const reply = deferred<unknown>()
    loadProject.mockReturnValueOnce(reply.promise)
    const loading = service.loadSkippedProjects()
    expect(loadProject).toHaveBeenCalledWith('tax')
    service.setSearchOptions({ solutionId: 'archive' })
    const loaded: SsisWorkspaceSnapshot = { ...finance, projects: finance.projects.map(p => ({ ...p, state: 'loaded' })) }
    reply.resolve({ ok: true, value: makeMultiSnapshot([loaded, archive]) })
    await loading
    expect(search).toHaveBeenCalledTimes(1)
    expect(service.getSnapshot()).toMatchObject({ ...cleared, searchSolutionId: 'archive' })
  })

  it.each(['close dock', 'deactivate'])('finishes the requested loads without reopening old results on %s', async action => {
    const { service, search, loadProject, changed } = await searchFixture()
    const unloaded = { ...finance.projects[1]!, id: 'costs', name: 'Costs' }
    const both = { ...finance, projects: [...finance.projects, unloaded] }
    changed(makeMultiSnapshot([both, archive]))
    await service.runSolutionSearch()
    const reply = deferred<unknown>()
    const first = { ...both, projects: both.projects.map(p => p.id === 'tax' ? { ...p, state: 'loaded' as const } : p) }
    const loaded = { ...both, projects: both.projects.map(p => ({ ...p, state: 'loaded' as const })) }
    loadProject.mockReturnValueOnce(reply.promise).mockResolvedValueOnce({ ok: true, value: makeMultiSnapshot([loaded, archive]) })
    const loading = service.loadSkippedProjects()
    if (action === 'close dock') service.closeSearchDock()
    else await service.deactivate()
    reply.resolve({ ok: true, value: makeMultiSnapshot([first, archive]) })
    await loading
    expect(loadProject.mock.calls).toEqual([['tax'], ['costs']])
    expect(search).toHaveBeenCalledTimes(1)
    service.openSearchDock()
    expect(service.getSnapshot()).toMatchObject(cleared)
  })

  it('keeps a pending search and its results when focus, order or a solution alias changes without changing scope', async () => {
    const { service, changed, search, cancel } = await searchFixture()
    const reply = deferred<unknown>()
    search.mockReturnValueOnce(reply.promise)
    const pending = service.runSolutionSearch()
    changed(makeMultiSnapshot([archive, { ...finance, alias: 'Finance Prod' }], 'archive'))
    service.setSearchOptions({ solutionId: 'finance', projectId: null })
    expect(service.getSnapshot().searchLoading).toBe(true)
    reply.resolve({ ok: true, value: result })
    await pending
    service.openSearchDock({ solutionId: 'finance' })
    expect(service.getSnapshot()).toMatchObject({ searchResult: result, searchExecutedQuery: query, searchLoading: false })
    expect(cancel).not.toHaveBeenCalled()
  })
})

describe('Closing solutions while an SSIS package is starting', () => {
  const standalone: SsisWorkspaceSnapshot = {
    kind: 'standalone', solutionId: 'sln-a', name: 'Load.dtsx', displayLocation: 'C:\\Work\\Load.dtsx',
    trusted: true, vaultAvailable: true, projects: [],
    hostState: { supported: true, status: 'standby', installedBands: ['16.0'] },
    standalonePackage: {
      id: 'pkg-a', name: 'Load.dtsx', relativePath: 'Load.dtsx', entryPoint: true,
      protectionLevel: 'DontSaveSensitive', executableCount: 1, hasLayoutSidecar: false
    }
  }
  const other = makeSolution('sln-b', {
    name: 'Staging.sln', projectId: 'proj-b', projectName: 'Staging', packageId: 'pkg-b', packageName: 'Stage.dtsx'
  })
  const runA = { runId: 'run-a', packageId: 'pkg-a', packageName: 'Load.dtsx', scope: 'package', targetBand: '16.0' } as const
  const runB = { ...runA, runId: 'run-b', packageId: 'pkg-b', packageName: 'Stage.dtsx' }
  const started = { ...runA, type: 'started', ssisHostPid: 1001, skippedExecutableIds: [] } as const
  const completed = {
    type: 'completed', runId: 'run-a', packageId: 'pkg-a', status: 'cancelled', elapsedMs: 10,
    errorCount: 0, warningCount: 0, droppedEvents: 0, message: ''
  } as const
  const stopPrompt = { prompt: 'ssisStopRuns', facts: { count: 1, names: ['Load.dtsx'] } }

  async function pendingLaunch(answer: 'cancel' | 'stop', sibling?: 'pending' | 'running', dirtyAnswer: 'discard' | 'cancel' = 'discard') {
    const workspace = sibling ? makeMultiSnapshot([standalone, other], 'sln-b') : standalone
    const empty: SsisWorkspaceSnapshot = {
      kind: 'none', name: '', displayLocation: '', trusted: false, vaultAvailable: true, projects: [], hostState: standalone.hostState
    }
    const reply = deferred<void>()
    const confirmAction = vi.fn(async () => ({ ok: true as const, value: answer }))
    const closeSolution = vi.fn(async (options?: { all?: boolean }) => ({
      ok: true, value: sibling && !options?.all ? makeMultiSnapshot([other]) : empty
    }))
    const stopExecution = vi.fn(async ({ runId }: { runId: string }) => ({ ok: true, value: { runId, stopped: true, found: true } }))
    const service = new SsisStudioService({
      platform: 'win32', confirmAction,
      confirmClose: async () => ({ ok: true, value: dirtyAnswer }),
      ssisStudio: {
        getWorkspace: async () => ({ ok: true, value: workspace }),
        listRecent: async () => ({ ok: true, value: [] }),
        listVault: async () => ({ ok: true, value: { available: true, entries: [] } }),
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {},
        onExecutionEvent: () => () => {},
        startExecution: async ({ packageId }: { packageId: string }) => {
          await reply.promise
          return { ok: true, value: { supported: true, pauseAtStart: false, ...(packageId === 'pkg-a' ? runA : runB) } }
        },
        closeSolution, stopExecution
      } as never
    })
    cleanups.push(() => service.dispose())
    await vi.waitFor(() => expect(service.getSnapshot().workspaces).toHaveLength(sibling ? 2 : 1))
    if (sibling === 'running') service.applyExecutionEvent({ ...started, ...runB })
    const launches = (sibling === 'pending' ? [runA, runB] : [runA]).map(({ packageId, packageName }) =>
      service.startLocalExecution({ packageId, scope: 'package', pauseAtStart: false }, packageName))
    return {
      service, confirmAction, closeSolution, stopExecution,
      async release() { reply.resolve(); await Promise.all(launches) }
    }
  }

  it('preserves the pending launch if the user cancels closing the last solution', async () => {
    const { service, confirmAction, closeSolution, stopExecution, release } = await pendingLaunch('cancel')
    await service.closeSolution()
    await release()
    service.applyExecutionEvent(started)
    expect(confirmAction).toHaveBeenCalledWith(stopPrompt)
    expect(closeSolution).not.toHaveBeenCalled()
    expect(stopExecution).not.toHaveBeenCalled()
    expect(service.getSnapshot().executionsByPackage['pkg-a']).toMatchObject({ runId: 'run-a', status: 'running' })
  })

  it('keeps startup intact if the unsaved edits question cancels close after agreeing to stop', async () => {
    const { service, confirmAction, closeSolution, stopExecution, release } = await pendingLaunch('stop', undefined, 'cancel')
    const dirty = service.registerDirtyDocument({ id: 'pkg:pkg-a', name: 'Load.dtsx', revision: 1 }, async () => true)
    await service.closeSolution()
    await release()
    expect(confirmAction).toHaveBeenCalledWith(stopPrompt)
    expect(closeSolution).not.toHaveBeenCalled()
    expect(stopExecution).not.toHaveBeenCalled()
    expect(service.getSnapshot().executionsByPackage['pkg-a']).toMatchObject({ runId: 'run-a', status: 'starting' })
    dirty.dispose()
  })

  it('stops a late reply after closing the last solution and never restores its execution or performance state', async () => {
    const { service, confirmAction, stopExecution, release } = await pendingLaunch('stop')
    const begin = vi.fn(() => ({ dispose: vi.fn() }))
    service.useLongRuns({ begin })
    await service.closeSolution()
    expect(service.getSnapshot().workspace.kind).toBe('none')
    await release()
    service.applyExecutionEvent(started)
    service.applyExecutionEvent(completed)
    expect(service.getSnapshot().executionsByPackage).toEqual({})
    expect(service.getSnapshot().perfByPackage).toEqual({})
    expect(begin).not.toHaveBeenCalled()
    expect(confirmAction).toHaveBeenCalledWith(stopPrompt)
    expect(stopExecution).toHaveBeenCalledWith({ runId: 'run-a' })
  })

  it('only prompts for and stops the pending launch belonging to the closed solution', async () => {
    const { service, confirmAction, stopExecution, release } = await pendingLaunch('stop', 'pending')
    await service.closeSolution({ solutionId: 'sln-a' })
    expect(service.getSnapshot().workspaces.map(w => w.solutionId)).toEqual(['sln-b'])
    await release()
    expect(confirmAction).toHaveBeenCalledWith(stopPrompt)
    expect(stopExecution).toHaveBeenCalledExactlyOnceWith({ runId: 'run-a' })
    expect(service.getSnapshot().executionsByPackage).toEqual({
      'pkg-b': expect.objectContaining({ runId: 'run-b', status: 'starting' })
    })
  })

  it('counts and stops a launch once when started arrives before close and the reply arrives after it', async () => {
    const { service, confirmAction, stopExecution, release } = await pendingLaunch('stop')
    service.applyExecutionEvent(started)
    await service.closeSolution()
    await release()
    expect(confirmAction).toHaveBeenCalledExactlyOnceWith(stopPrompt)
    expect(stopExecution).toHaveBeenCalledExactlyOnceWith({ runId: 'run-a' })
    expect(service.getSnapshot().executionsByPackage).toEqual({})
  })

  it('does not prompt, stop or restore a run that completed before close but still has a pending start reply', async () => {
    const { service, confirmAction, stopExecution, release } = await pendingLaunch('stop')
    service.applyExecutionEvent(started)
    service.applyExecutionEvent({ ...completed, status: 'succeeded' })
    await service.closeSolution()
    await release()
    expect(service.getSnapshot().workspace.kind).toBe('none')
    expect(confirmAction).not.toHaveBeenCalled()
    expect(stopExecution).not.toHaveBeenCalled()
    expect(service.getSnapshot().executionsByPackage).toEqual({})
  })

  it('sends close to main while another package is still stopping so a pending launch cannot finish preflight', async () => {
    const { service, confirmAction, closeSolution, stopExecution, release } = await pendingLaunch('stop', 'running')
    const slowStop = deferred<void>()
    stopExecution.mockImplementationOnce(async ({ runId }) => {
      await slowStop.promise
      return { ok: true, value: { runId, stopped: true, found: true } }
    })
    const closing = service.closeSolution({ all: true })
    try {
      await vi.waitFor(() => expect(stopExecution).toHaveBeenCalledWith({ runId: 'run-b' }))
      expect(closeSolution).toHaveBeenCalledWith({ all: true })
      expect(confirmAction).toHaveBeenCalledWith({
        prompt: 'ssisStopRuns', facts: { count: 2, names: expect.arrayContaining(['Load.dtsx', 'Stage.dtsx']) }
      })
    } finally {
      slowStop.resolve()
      await closing
      await release()
    }
    expect(service.getSnapshot().executionsByPackage).toEqual({})
  })
})

describe('PR 7 — Multi-Solution Renderer, Explorer, Tab Coloring & Favorites', () => {
  it('opens 2 solutions additively, updates per-solution metadata, and scopes closeSolution teardown strictly to the closed solution', async () => {
    const solA = makeSolution('sln-a', {
      name: 'Finance.sln', projectId: 'proj-a', projectName: 'FinanceETL', packageId: 'pkg-a',
      alias: 'Finance Prod', color: '#e11d48', favorite: true
    })
    const solB = makeSolution('sln-b', {
      name: 'Staging.sln', projectId: 'proj-b', projectName: 'StagingETL', packageId: 'pkg-b',
      alias: 'Staging Dev', color: '#2563eb', favorite: false
    })
    let wsListener: ((ws: SsisWorkspaceSnapshot) => void) | undefined
    let execListener: ((event: SsisExecutionEvent) => void) | undefined
    const stopExecution = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const openSolutionDialog = vi.fn(async () => ({ ok: true as const, value: makeMultiSnapshot([solA, solB], 'sln-b') }))
    const updateSolutionMeta = vi.fn(async (input: { solutionId?: string; alias?: string | null; color?: string | null; favorite?: boolean }) => ({
      ok: true as const,
      value: {
        workspace: makeMultiSnapshot([
          { ...solA, alias: input.alias ?? solA.alias, color: input.color ?? solA.color, favorite: input.favorite ?? solA.favorite },
          solB
        ], 'sln-b'),
        recent: []
      }
    }))
    const closeSolution = vi.fn(async (input?: { solutionId?: string }) => ({
      ok: true as const,
      value: input?.solutionId === 'sln-a' ? makeMultiSnapshot([solB], 'sln-b') : { ...solA, kind: 'none' as const, projects: [], workspaces: [] }
    }))
    const confirmAction = vi.fn(async () => ({ ok: true as const, value: 'stop' as const }))
    const confirmClose = vi.fn(async () => ({ ok: true as const, value: 'discard' as const }))

    const service = new SsisStudioService({
      platform: 'win32',
      confirmAction,
      confirmClose,
      ssisStudio: {
        getWorkspace: async () => ({ ok: true, value: makeMultiSnapshot([solA], 'sln-a') }),
        listRecent: async () => ({ ok: true, value: [] }),
        listVault: async () => ({ ok: true, value: { available: true, entries: [] } }),
        onWorkspaceChanged: (cb: (ws: SsisWorkspaceSnapshot) => void) => { wsListener = cb; return () => { wsListener = undefined } },
        onRecentChanged: () => () => {},
        onExecutionEvent: (cb: (e: SsisExecutionEvent) => void) => { execListener = cb; return () => { execListener = undefined } },
        openSolutionDialog,
        updateSolutionMeta,
        closeSolution,
        stopExecution
      } as never
    })
    cleanups.push(() => service.dispose())

    await vi.waitFor(() => expect(service.getSnapshot().workspaces).toHaveLength(1))
    expect(service.getSnapshot().activeSolutionId).toBe('sln-a')

    // Open second solution additively (default mode: 'add').
    await service.openSolution()
    expect(openSolutionDialog).toHaveBeenCalledWith({ mode: 'add' })
    expect(service.getSnapshot().workspaces.map(w => w.solutionId)).toEqual(['sln-a', 'sln-b'])
    expect(service.getSnapshot().activeSolutionId).toBe('sln-b')

    // Focus Solution A without disturbing Solution B.
    service.setActiveSolution('sln-a')
    expect(service.getSnapshot().activeSolutionId).toBe('sln-a')
    expect(service.getSnapshot().workspace.solutionId).toBe('sln-a')

    // Start runs and register dirty docs in BOTH Solution A and Solution B.
    const dirtyA = service.registerDirtyDocument({ id: 'pkg:pkg-a', name: 'Load.dtsx', projectId: 'proj-a', revision: 1 }, async () => true)
    const dirtyB = service.registerDirtyDocument({ id: 'pkg:pkg-b', name: 'Load.dtsx', projectId: 'proj-b', revision: 1 }, async () => true)
    cleanups.push(() => { dirtyA.dispose(); dirtyB.dispose() })
    execListener?.({ type: 'started', runId: 'run-a', packageId: 'pkg-a', packageName: 'Load.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1001, skippedExecutableIds: [] })
    execListener?.({ type: 'started', runId: 'run-b', packageId: 'pkg-b', packageName: 'Load.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1002, skippedExecutableIds: [] })
    expect(service.getSnapshot().executionsByPackage['pkg-a']?.status).toBe('running')
    expect(service.getSnapshot().executionsByPackage['pkg-b']?.status).toBe('running')

    // Update Solution A color & alias.
    await service.updateSolutionMeta({ solutionId: 'sln-a', alias: 'Finance Core', color: '#10b981', favorite: true })
    expect(updateSolutionMeta).toHaveBeenCalledWith({ solutionId: 'sln-a', alias: 'Finance Core', color: '#10b981', favorite: true })
    expect(service.getSnapshot().workspaces.find(w => w.solutionId === 'sln-a')?.alias).toBe('Finance Core')
    expect(service.getSnapshot().workspaces.find(w => w.solutionId === 'sln-b')?.alias).toBe('Staging Dev')

    // Already-open focus event switches activeSolutionId without duplicating.
    wsListener?.(makeMultiSnapshot(service.getSnapshot().workspaces, 'sln-b', { alreadyOpen: true }))
    expect(service.getSnapshot().workspaces).toHaveLength(2)
    expect(service.getSnapshot().activeSolutionId).toBe('sln-b')

    // Track scoped solutionClosed event when closing Solution A.
    const closedEvents: SsisSolutionClosedEvent[] = []
    const closedSub = service.onSolutionClosed(ev => closedEvents.push(ev))
    cleanups.push(() => closedSub.dispose())

    await service.closeSolution({ solutionId: 'sln-a' })
    expect(closeSolution).toHaveBeenCalledWith({ solutionId: 'sln-a' })
    expect(stopExecution).toHaveBeenCalledWith({ runId: 'run-a' })
    expect(stopExecution).not.toHaveBeenCalledWith({ runId: 'run-b' })
    expect(closedEvents).toHaveLength(1)
    expect(closedEvents[0]).toMatchObject({ solutionId: 'sln-a', projectIds: ['proj-a'], packageIds: ['pkg-a'] })

    // Solution B's workspace, execution, and dirty doc remain completely intact!
    const after = service.getSnapshot()
    expect(after.workspaces.map(w => w.solutionId)).toEqual(['sln-b'])
    expect(after.activeSolutionId).toBe('sln-b')
    expect(after.executionsByPackage['pkg-a']).toBeUndefined()
    expect(after.executionsByPackage['pkg-b']?.status).toBe('running')
    expect(after.dirtyDocuments.map(d => d.id)).toEqual(['pkg:pkg-b'])
  })

  it('propagates distinct root colors & aliases to document tabs and keeps Solution B tabs alive when Solution A closes', () => {
    const solA = makeSolution('sln-a', {
      name: 'Finance.sln', projectId: 'proj-a', projectName: 'FinanceETL', packageId: 'pkg-a', packageName: 'Daily.dtsx',
      alias: 'Finance Prod', color: '#e11d48'
    })
    const solB = makeSolution('sln-b', {
      name: 'Staging.sln', projectId: 'proj-b', projectName: 'StagingETL', packageId: 'pkg-b', packageName: 'Daily.dtsx',
      alias: 'Staging Dev', color: '#2563eb'
    })

    let currentWorkspaces: readonly SsisWorkspaceSnapshot[] = [solA, solB]
    let currentActiveId: string | null = 'sln-a'
    let executions: Record<string, { status: string; events?: readonly string[] }> = {}
    const listeners = new Set<() => void>()
    const closedListeners = new Set<(ev: SsisSolutionClosedEvent) => void>()
    const setActiveSolution = vi.fn((id: string) => { currentActiveId = id })

    const mockStudio = {
      getSnapshot: () => ({
        workspace: currentWorkspaces.find(w => w.solutionId === currentActiveId) ?? currentWorkspaces[0]!,
        workspaces: currentWorkspaces,
        activeSolutionId: currentActiveId,
        dirtyDocuments: [],
        executionsByPackage: executions
      }),
      subscribe: (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb) } },
      onSolutionClosed: (cb: (ev: SsisSolutionClosedEvent) => void) => { closedListeners.add(cb); return { dispose: () => { closedListeners.delete(cb) } } },
      setActiveSolution,
      confirmDirtyDocument: async () => true,
      registerDirtyDocument: () => ({ dispose: () => {} }),
      markDocumentClean: () => {}
    }

    const docs = new SsisDocumentService({ monaco: {} as never, ssisStudio: mockStudio as never })
    cleanups.push(() => docs.dispose())

    const docA = docs.openPackage({ id: 'pkg-a', name: 'Daily.dtsx', projectId: 'proj-a', solutionId: 'sln-a' })
    const docB = docs.openPackage({ id: 'pkg-b', name: 'Daily.dtsx', projectId: 'proj-b', solutionId: 'sln-b' })
    const ovA = docs.openOverview('sln-a', 'Overview — Finance Prod')
    const ovB = docs.openOverview('sln-b', 'Overview — Staging Dev')

    const adapter = createSsisTabAdapter({
      ssisDocuments: docs,
      ssisEditorGroups: {} as never,
      ssisStudio: mockStudio as never,
      commands: { execute: vi.fn() } as never
    } as unknown as Workbench)

    const items = adapter.store.getSnapshot().documents
    const itemA = items.find(i => i.id === docA.id)!
    const itemB = items.find(i => i.id === docB.id)!
    expect(itemA.accentColor).toBe('#e11d48')
    expect(itemB.accentColor).toBe('#2563eb')
    expect(itemA.subtitle).toBe('Finance Prod · FinanceETL')
    expect(itemB.subtitle).toBe('Staging Dev · StagingETL')
    expect(items.find(i => i.id === ovA.id)?.accentColor).toBe('#e11d48')
    expect(items.find(i => i.id === ovB.id)?.accentColor).toBe('#2563eb')

    // Project tabs keep the full name for menus, overflow lists and tooltips, while the subtitle names the project.
    for (const [doc, label] of [
      [docs.openProjectParams('proj-a', 'FinanceETL', 'sln-a'), 'Project.params'],
      [docs.openEnvMatrix('proj-a', 'FinanceETL', 'sln-a'), 'Env Matrix'],
      [docs.openConnections('proj-a', 'FinanceETL', 'sln-a'), 'Connections']
    ] as const) {
      const item = adapter.get(doc.id)!
      expect(item).toMatchObject({ tabLabel: label, subtitle: 'FinanceETL · Finance Prod', name: label + ' — FinanceETL' })
      expect(item.tooltip).toContain(item.name)
      expect(doc.name).toBe(item.name)
    }

    // Activating docB syncs active solution to sln-b.
    docs.activate(docB.id)
    expect(setActiveSolution).toHaveBeenCalledWith('sln-b')

    // Updating Solution B's color triggers adapter store notification and updates accentColor.
    const notified = vi.fn()
    const unsub = adapter.store.subscribe(notified)
    cleanups.push(unsub)
    currentWorkspaces = [solA, { ...solB, color: '#10b981', alias: 'Staging QA' }]
    for (const cb of listeners) cb()
    expect(notified).toHaveBeenCalledTimes(1)
    expect(adapter.get(docB.id)?.accentColor).toBe('#10b981')
    expect(adapter.get(docB.id)?.subtitle).toBe('Staging QA · StagingETL')

    // A run marks its own tab while it starts, runs or is paused; its log events do not redraw the tabs.
    const run = (status: string, events: readonly string[] = []) => { executions = { 'pkg-b': { status, events } }; for (const cb of listeners) cb() }
    const busy = () => adapter.store.getSnapshot().documents.map(item => !!item.busy && item.id)
    notified.mockClear()
    run('starting')
    expect(busy().filter(Boolean)).toEqual([docB.id])
    run('running', ['one']); run('running', ['one', 'two']); run('paused')
    expect(busy().filter(Boolean)).toEqual([docB.id])
    expect(notified).toHaveBeenCalledTimes(1)
    run('succeeded')
    expect(busy().filter(Boolean)).toEqual([])
    expect(notified).toHaveBeenCalledTimes(2)

    // Closing Solution A closes ONLY Solution A's tabs; Solution B's tabs stay open!
    currentWorkspaces = [currentWorkspaces[1]!]
    currentActiveId = 'sln-b'
    for (const cb of listeners) cb()
    for (const cb of closedListeners) cb({ solutionId: 'sln-a', projectIds: ['proj-a'], packageIds: ['pkg-a'], remainingSolutions: 1 })

    const remainingIds = docs.getSnapshot().documents.map(d => d.id)
    expect(remainingIds).not.toContain(docA.id)
    expect(remainingIds).not.toContain(ovA.id)
    expect(remainingIds).toContain(docB.id)
    expect(remainingIds).toContain(ovB.id)
  })

  it('prevents cross-solution blueprint/shared-script fallback leaks, disposes closed solution semanticDiff sessions, and scopes blueprint actions by solutionId', () => {
    const solA = makeSolution('sln-a', {
      name: 'Finance.sln', projectId: 'proj-a', projectName: 'FinanceETL', packageId: 'pkg-a',
      alias: 'Finance Prod', color: '#e11d48'
    })
    const solB = makeSolution('sln-b', {
      name: 'Staging.sln', projectId: 'proj-b', projectName: 'StagingETL', packageId: 'pkg-b',
      alias: 'Staging Dev', color: '#2563eb'
    })

    // 1. Finding #1: sharedScriptsForSolution & blueprintsForSolution MUST NOT leak Solution A into Solution B.
    const sharedA = [{
      name: 'AuditHelper.cs', sourcePath: 'shared-scripts/AuditHelper.cs', kind: 'scriptTask' as const, tier: 'tierA' as const,
      manifestIsShared: true, packageCount: 1, projectCount: 1, usageSummary: '1 pkg', usages: [],
      contract: { readOnlyVariables: [], readWriteVariables: [], projectParameters: [], packageParameters: [], connections: [], inputColumns: [], outputColumns: [], inputs: [], outputs: [] }
    }]
    const bpA = [{
      name: 'AuditStage', version: '1.0', kind: 'controlFlow' as const, description: 'Audit',
      relativePath: 'blueprints/AuditStage', nodeCount: 2, edgeCount: 1, scripts: [],
      slots: { connections: [], parameters: [], variables: [], inputColumns: [] }
    }]
    const bpB = [{
      name: 'StagingStage', version: '1.0', kind: 'controlFlow' as const, description: 'Staging',
      relativePath: 'blueprints/StagingStage', nodeCount: 1, edgeCount: 0, scripts: [],
      slots: { connections: [], parameters: [], variables: [], inputColumns: [] }
    }]
    const multiSnap = {
      workspace: solA,
      workspaces: [solA, solB],
      activeSolutionId: 'sln-a',
      sharedScripts: sharedA,
      sharedScriptsBySolution: { 'sln-a': sharedA },
      blueprints: bpA,
      blueprintsBySolution: { 'sln-a': bpA }
    }
    expect(sharedScriptsForSolution(multiSnap, 'sln-a')).toBe(sharedA)
    expect(sharedScriptsForSolution(multiSnap, 'sln-b')).toEqual([])
    expect(blueprintsForSolution(multiSnap, 'sln-a')).toBe(bpA)
    expect(blueprintsForSolution(multiSnap, 'sln-b')).toEqual([])

    // 2. Finding #2: Solution-scoped SemanticDiffSessionStore entries dispose when their owning solution closes.
    let currentWorkspaces: readonly SsisWorkspaceSnapshot[] = [solA, solB]
    const listeners = new Set<() => void>()
    const closedListeners = new Set<(ev: SsisSolutionClosedEvent) => void>()
    const mockStudio = {
      getSnapshot: () => ({
        workspace: currentWorkspaces[0]!,
        workspaces: currentWorkspaces,
        activeSolutionId: currentWorkspaces[0]!.solutionId ?? null,
        dirtyDocuments: [],
        executionsByPackage: {}
      }),
      subscribe: (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb) } },
      onSolutionClosed: (cb: (ev: SsisSolutionClosedEvent) => void) => { closedListeners.add(cb); return { dispose: () => { closedListeners.delete(cb) } } },
      setActiveSolution: vi.fn(),
      confirmDirtyDocument: async () => true,
      registerDirtyDocument: () => ({ dispose: () => {} }),
      markDocumentClean: () => {}
    }
    const docs = new SsisDocumentService({ monaco: {} as never, ssisStudio: mockStudio as never })
    cleanups.push(() => docs.dispose())
    const diffA = docs.openSemanticDiff({ solutionId: 'sln-a' })
    const diffB = docs.openSemanticDiff({ solutionId: 'sln-b' })
    expect(docs.semanticDiff.has(diffA.diffId!)).toBe(true)
    expect(docs.semanticDiff.has(diffB.diffId!)).toBe(true)

    currentWorkspaces = [solB]
    for (const cb of listeners) cb()
    for (const cb of closedListeners) cb({ solutionId: 'sln-a', projectIds: ['proj-a'], packageIds: ['pkg-a'], remainingSolutions: 1 })
    expect(docs.semanticDiff.has(diffA.diffId!)).toBe(false)
    expect(docs.semanticDiff.has(diffB.diffId!)).toBe(true)

    // 3. Finding #5c: Even with a single open solution, setting an alias propagates to tab subtitle.
    const pkgB = docs.openPackage({ id: 'pkg-b', name: 'Load.dtsx', projectId: 'proj-b', solutionId: 'sln-b' })
    const adapter = createSsisTabAdapter({
      ssisDocuments: docs,
      ssisEditorGroups: {} as never,
      ssisStudio: mockStudio as never,
      commands: { execute: vi.fn() } as never
    } as unknown as Workbench)
    expect(adapter.get(pkgB.id)?.subtitle).toBe('Staging Dev · StagingETL')

    // 4. Finding #3: SolutionTree blueprint Delete & Check Updates pass owning solutionId even when sibling is active.
    const onDeleteBlueprint = vi.fn()
    const onCheckBlueprintUpdates = vi.fn()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: makeMockWorkbench('dark'),
        children: createElement(SolutionExplorerPane, {
          workspace: solA,
          workspaces: [solA, solB],
          activeSolutionId: 'sln-a',
          blueprintsBySolution: { 'sln-a': bpA, 'sln-b': bpB },
          recent: [],
          vault: { available: true, entries: [] },
          filter: '',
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
          onDeleteBlueprint,
          onCheckBlueprintUpdates
        })
      }))
    })

    act(() => { host.querySelector<HTMLButtonElement>('button[aria-label="Delete Blueprint StagingStage"]')!.click() })
    expect(onDeleteBlueprint).toHaveBeenCalledWith('StagingStage', 'sln-b')

    act(() => { host.querySelector<HTMLButtonElement>('button[aria-label="Check Updates for StagingStage"]')!.click() })
    expect(onCheckBlueprintUpdates).toHaveBeenCalledWith({ blueprintName: 'StagingStage', solutionId: 'sln-b' })
  })

  it('matches SolutionFavoritesBand entries strictly by normalized path so same-named closed favorites never collide with open solutions', () => {
    const prodOpen: SsisWorkspaceSnapshot = {
      ...makeSolution('sln-prod', {
        name: 'Sales.sln', projectId: 'proj-p', projectName: 'SalesETL', packageId: 'pkg-p',
        alias: 'Sales Prod', color: '#e11d48', favorite: true
      }),
      displayLocation: 'C:\\Prod\\Sales.sln'
    }
    const recent: SsisRecentView[] = [
      { id: 'rec-prod', kind: 'sln', name: 'Sales.sln', displayPath: 'C:/Prod/Sales.sln', openedAt: '2026-12-08T10:00:00Z', pinned: true, favorite: true, alias: 'Sales Prod', color: '#e11d48' },
      { id: 'rec-staging', kind: 'sln', name: 'Sales.sln', displayPath: 'C:\\Staging\\Sales.sln', openedAt: '2026-12-07T10:00:00Z', pinned: true, favorite: true, alias: 'Sales Staging', color: '#2563eb' }
    ]
    const onSetActiveSolution = vi.fn()
    const onOpenRecent = vi.fn()
    const onToggleFavorite = vi.fn()
    const onEditAppearance = vi.fn()

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: makeMockWorkbench('dark'),
        children: createElement(SolutionExplorerPane, {
          workspace: prodOpen,
          workspaces: [prodOpen],
          activeSolutionId: 'sln-prod',
          recent,
          vault: { available: true, entries: [] },
          filter: '',
          selectedNodeKey: null,
          busy: false,
          onFilterChange: vi.fn(),
          onSelectNode: vi.fn(),
          onOpenSolution: vi.fn(),
          onNewProject: vi.fn(),
          onImportSsisdb: vi.fn(),
          onOpenRecent,
          onCloseSolution: vi.fn(),
          onSetActiveSolution,
          onEditAppearance,
          onToggleFavorite,
          onLoadProject: vi.fn(),
          onUnloadProject: vi.fn(),
          onUnlockProject: vi.fn(),
          onTrustWorkspace: vi.fn(),
          onManageVault: vi.fn()
        })
      }))
    })

    const favRows = [...host.querySelectorAll<HTMLElement>('[data-ssis-favorites-band] [data-ssis-node-kind="favorite"]')]
    expect(favRows).toHaveLength(2)
    // Normalized slash difference still matches Prod as open.
    expect(favRows[0]!.classList.contains('is-open')).toBe(true)
    expect(favRows[0]!.getAttribute('data-ssis-root-id')).toBe('sln-prod')
    // Closed Staging favorite with identical filename MUST NOT match Prod!
    expect(favRows[1]!.classList.contains('is-open')).toBe(false)
    expect(favRows[1]!.getAttribute('data-ssis-root-id')).toBeNull()
    expect(favRows[1]!.textContent).toContain('Sales Staging')

    // Clicking or unstarring closed Staging favorite must NOT target sln-prod.
    act(() => { favRows[1]!.querySelector<HTMLButtonElement>('.ssis-favorite-main')!.click() })
    expect(onSetActiveSolution).not.toHaveBeenCalled()
    expect(onOpenRecent).toHaveBeenCalledWith('rec-staging')

    act(() => { favRows[1]!.querySelector<HTMLButtonElement>('button[aria-label="Remove Sales Staging from Favorites"]')!.click() })
    expect(onToggleFavorite).toHaveBeenCalledWith({ recentId: 'rec-staging', favorite: false })
  })

  it('renders multi-root SolutionExplorerPane with distinct colors, aliases, and collapsible Favorites pinned band', () => {
    const solA = makeSolution('sln-a', {
      name: 'Finance.sln', projectId: 'proj-a', projectName: 'FinanceETL', packageId: 'pkg-a',
      alias: 'Finance Prod', color: '#e11d48', favorite: true
    })
    const solB = makeSolution('sln-b', {
      name: 'Staging.sln', projectId: 'proj-b', projectName: 'StagingETL', packageId: 'pkg-b',
      alias: 'Staging Dev', color: '#2563eb', favorite: false
    })
    const recent: SsisRecentView[] = [
      { id: 'rec-a', kind: 'sln', name: 'Finance.sln', displayPath: 'C:\\Work\\Finance.sln', openedAt: '2026-12-08T10:00:00Z', pinned: true, favorite: true, alias: 'Finance Prod', color: '#e11d48' },
      { id: 'rec-c', kind: 'sln', name: 'Archive.sln', displayPath: 'C:\\Work\\Archive.sln', openedAt: '2026-12-07T10:00:00Z', pinned: true, favorite: true, alias: 'Archive Ops', color: '#10b981' }
    ]

    const onOpenRecent = vi.fn()
    const onSetActiveSolution = vi.fn()
    const onToggleFavorite = vi.fn()
    const onEditAppearance = vi.fn()
    const onCloseSolution = vi.fn()

    const props: SolutionExplorerProps = {
      workspace: solA,
      workspaces: [solA, solB],
      activeSolutionId: 'sln-a',
      recent,
      vault: { available: true, entries: [] },
      filter: '',
      selectedNodeKey: null,
      busy: false,
      onFilterChange: vi.fn(),
      onSelectNode: vi.fn(),
      onOpenSolution: vi.fn(),
      onNewProject: vi.fn(),
      onImportSsisdb: vi.fn(),
      onOpenRecent,
      onCloseSolution,
      onSetActiveSolution,
      onEditAppearance,
      onToggleFavorite,
      onLoadProject: vi.fn(),
      onUnloadProject: vi.fn(),
      onUnlockProject: vi.fn(),
      onTrustWorkspace: vi.fn(),
      onManageVault: vi.fn(),
      onOpenPackage: vi.fn(),
      onOpenScript: vi.fn(),
      onDeploy: vi.fn(),
      onCompareGitDiff: vi.fn()
    }

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: makeMockWorkbench('dark'),
        children: createElement(SolutionExplorerPane, props)
      }))
    })

    // Favorites pinned band renders both favorited entries with aliases and open indicator on Finance Prod.
    const favBand = host.querySelector<HTMLElement>('[data-ssis-favorites-band]')!
    expect(favBand).not.toBeNull()
    const favRows = [...favBand.querySelectorAll<HTMLElement>('[data-ssis-node-kind="favorite"]')]
    expect(favRows).toHaveLength(2)
    expect(favRows[0]!.textContent).toContain('Finance Prod')
    expect(favRows[0]!.classList.contains('is-open')).toBe(true)
    expect(favRows[1]!.textContent).toContain('Archive Ops')
    expect(favRows[1]!.classList.contains('is-open')).toBe(false)

    // Clicking a favorite invokes onOpenRecent (and focuses if already open).
    act(() => { favRows[0]!.querySelector<HTMLButtonElement>('.ssis-favorite-main')!.click() })
    expect(onSetActiveSolution).toHaveBeenCalledWith('sln-a')
    expect(onOpenRecent).toHaveBeenCalledWith('rec-a')

    // Unstarring a favorite invokes onToggleFavorite with favorite: false.
    act(() => { favRows[1]!.querySelector<HTMLButtonElement>('button[aria-label="Remove Archive Ops from Favorites"]')!.click() })
    expect(onToggleFavorite).toHaveBeenCalledWith({ recentId: 'rec-c', favorite: false })

    // Multi-root tree renders BOTH solution roots simultaneously with distinct accents & aliases.
    const roots = [...host.querySelectorAll<HTMLElement>('[role="tree"] [data-ssis-node-kind="solution"]')]
    expect(roots).toHaveLength(2)
    expect(roots[0]!.getAttribute('data-ssis-root-id')).toBe('sln-a')
    expect(roots[0]!.textContent).toContain('Finance Prod')
    expect(roots[0]!.style.getPropertyValue('--ssis-sol-accent')).toBeTruthy()
    expect(roots[1]!.getAttribute('data-ssis-root-id')).toBe('sln-b')
    expect(roots[1]!.textContent).toContain('Staging Dev')
    expect(roots[1]!.style.getPropertyValue('--ssis-sol-accent')).not.toBe(roots[0]!.style.getPropertyValue('--ssis-sol-accent'))

    // Both solutions' packages are visible in the tree simultaneously.
    expect(host.querySelector('[data-ssis-package-id="pkg-a"]')).not.toBeNull()
    expect(host.querySelector('[data-ssis-package-id="pkg-b"]')).not.toBeNull()

    // Footer shows multi-solution count.
    expect(host.querySelector('.explorer-footer')?.textContent).toContain('2 solutions')

    // Closing Solution A via root close button passes 'sln-a'.
    act(() => { roots[0]!.querySelector<HTMLButtonElement>('button[aria-label="Close Finance Prod"]')!.click() })
    expect(onCloseSolution).toHaveBeenCalledWith('sln-a')
  })

  it('distinguishes a selected solution color from keyboard focus on the picker and presets', async () => {
    const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    const onSave = vi.fn()
    act(() => root.render(createElement(WorkbenchProvider, {
      workbench: makeMockWorkbench('dark'),
      children: createElement(SolutionAppearanceDialog, {
        target: { solutionId: 'sln-a', name: 'Finance.sln', color: '#101010', favorite: false },
        onSave, onClose: vi.fn()
      })
    })))
    const picker = host.querySelector<HTMLInputElement>('#ssis-solution-color-custom')!
    const red = host.querySelector<HTMLButtonElement>('[aria-label="Red Solution Color"]')!
    const initial = host.querySelector<HTMLButtonElement>('[aria-label="Default Solution Color"]')!
    const check = () => host.querySelector('.connect-swatches [data-icon="check"]')
    const custom = () => {
      expect(picker.getAttribute('aria-label')).toBe('Custom Solution Color, selected')
      expect(host.querySelector('.connect-swatch-btn[aria-pressed="true"]')).toBeNull()
      expect(check()?.parentElement).toBe(picker.parentElement)
      expect(check()?.getAttribute('aria-hidden')).toBe('true')
    }
    expect(picker.matches('input.ui-field[type="color"]:not(:disabled)')).toBe(true)
    custom()
    red.focus()
    expect(document.activeElement).toBe(red)
    custom()
    for (const preset of [red, initial]) {
      act(() => preset.click())
      picker.focus()
      expect(document.activeElement).toBe(picker)
      expect(check()?.parentElement).toBe(preset)
      expect(picker.getAttribute('aria-label')).toBe('Custom Solution Color')
      expect(host.querySelectorAll('.connect-swatches [data-icon="check"]')).toHaveLength(1)
    }
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(picker, '#d946ef')
      picker.dispatchEvent(new Event('input', { bubbles: true }))
    })
    custom()
    expect(document.activeElement).toBe(picker)
    await act(async () => { host.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    expect(onSave).toHaveBeenCalledWith({ alias: null, color: '#d946ef', favorite: false })
  })

  it('keeps the native picker clickable and its check visible with forced colors', () => {
    const rules = stylesheetRules()
    const style = (selector: string, property: string, forced = false) => rules.find(rule => rule.selector === selector && rule.at.includes('@media (forced-colors: active)') === forced)
      ?.declarations.find(declaration => declaration.property === property)?.value
    // A faded picker changes the background against which the check's foreground was chosen.
    expect(style('.custom-connection-color > input:disabled', 'opacity')).toBe('1')
    expect(style('.custom-connection-color > [data-icon]', 'pointer-events')).toBe('none')
    expect(style('.custom-connection-color > [data-icon]', 'position')).toBe('absolute')
    expect(style('.custom-connection-color', 'forced-color-adjust', true)).toBe('none')
    expect(style('.custom-connection-color > input', 'border-color', true)).toBe('CanvasText')
  })

  it('previews a custom color on one line, then saves the alias, preset color and favorite in SolutionAppearanceDialog', async () => {
    const onSave = vi.fn()
    const onClose = vi.fn()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: makeMockWorkbench('light'),
        children: createElement(SolutionAppearanceDialog, {
          target: {
            solutionId: 'sln-a',
            name: 'Finance.sln',
            displayLocation: 'C:\\Work\\Finance.sln',
            alias: '',
            color: undefined,
            favorite: false
          },
          onSave,
          onClose
        })
      }))
    })

    const aliasInput = host.querySelector<HTMLInputElement>('#ssis-solution-alias')!
    // The path and Alias use the same row gap as the other fields.
    expect(host.querySelector('.property-grid > #ssis-appearance-target + .property-row input')).toBe(aliasInput)
    const favCheckbox = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    const presetButtons = [...host.querySelectorAll<HTMLButtonElement>('.connect-swatch-btn')]
    expect(presetButtons.length).toBeGreaterThan(2)

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    const custom = host.querySelector<HTMLInputElement>('#ssis-solution-color-custom')!
    const meta = host.querySelector<HTMLElement>('.ssis-appearance-preview-meta')!
    expect(meta.textContent).toContain('Default')
    act(() => {
      setter.call(custom, '#d946ef')
      custom.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(meta.textContent).toBe('Custom (#d946ef) · Solution Explorer, tabs, status bar')
    expect(meta.title).toBe(meta.textContent)
    const style = stylesheetRules().filter(rule => rule.selector.split(/,\s*/).includes('.ssis-appearance-preview-meta')).flatMap(rule => rule.declarations)
    expect(style).toContainEqual({ property: 'white-space', value: 'nowrap' })
    expect(style).toContainEqual({ property: 'text-overflow', value: 'ellipsis' })

    // Pick a preset color, type an alias, check Save to Favorites, and submit.
    act(() => {
      setter.call(aliasInput, 'Finance Prod')
      aliasInput.dispatchEvent(new Event('input', { bubbles: true }))
      presetButtons[1]!.click()
      favCheckbox.click()
    })
    expect(host.querySelector('.ssis-appearance-preview-name')?.textContent).toBe('Finance Prod')
    expect(meta.textContent).not.toContain('Custom')
    // The chosen color alone holds a check mark, its only visible sign.
    expect(presetButtons.filter(button => button.querySelector('[data-icon="check"]'))).toEqual([presetButtons[1]])

    await act(async () => {
      host.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave.mock.calls[0]![0]).toMatchObject({ alias: 'Finance Prod', favorite: true })
    expect(onSave.mock.calls[0]![0].color).toMatch(/^#[0-9a-f]{6}$/)
  })

  it('renders Favorites cards and color-accented Recent rows in StartPage and protects favorited entries from removal', () => {
    const onOpenRecent = vi.fn()
    const onToggleFavorite = vi.fn()
    const onRemoveRecent = vi.fn()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: makeMockWorkbench('dark'),
        children: createElement(StartPage, {
          platform: 'win32',
          openSolutionCount: 1,
          recentEntries: [
            { id: 'r1', name: 'Finance.sln', path: 'C:\\Work\\Finance.sln', kind: 'sln', favorite: true, pinned: true, alias: 'Finance Prod', color: '#e11d48' },
            { id: 'r2', name: 'Staging.sln', path: 'C:\\Work\\Staging.sln', kind: 'sln', favorite: false, pinned: false, alias: 'Staging Dev', color: '#2563eb' }
          ],
          onOpenRecent,
          onToggleFavorite,
          onRemoveRecent
        })
      }))
    })

    // Shows "Open Another Solution" when a solution is already open.
    expect(host.textContent).toContain('Open Another Solution')
    // Favorite card renders for r1 only.
    const favCards = host.querySelectorAll('[data-ssis-start-favorite]')
    expect(favCards).toHaveLength(1)
    expect(favCards[0]!.textContent).toContain('Finance Prod')
    // Favorited entry has NO remove button; non-favorited entry DOES have a remove button.
    expect(host.querySelector('button[aria-label="Remove Finance Prod from Recent"]')).toBeNull()
    expect(host.querySelector('button[aria-label="Remove Staging Dev from Recent"]')).not.toBeNull()
  })

  it('keeps newly decomposed SsisStudioService modules and explorer components cohesive (<= 600 LOC)', () => {
    const modules = [
      'src/renderer/src/ssis-studio/services/types.ts',
      'src/renderer/src/ssis-studio/services/workspace-collection.ts',
      'src/renderer/src/ssis-studio/services/workspace-reconcile.ts',
      'src/renderer/src/ssis-studio/services/perf-tracker.ts',
      'src/renderer/src/ssis-studio/services/exec-batcher.ts',
      'src/renderer/src/ssis-studio/services/execution-reducer.ts',
      'src/renderer/src/ssis-studio/services/execution-controller.ts',
      'src/renderer/src/ssis-studio/services/package-run-guard.ts',
      'src/renderer/src/ssis-studio/services/workspace-lifecycle.ts',
      'src/renderer/src/ssis-studio/services/connections-and-packages.ts',
      'src/renderer/src/ssis-studio/services/expression-scope.ts',
      'src/renderer/src/ssis-studio/services/search-and-libraries.ts',
      'src/renderer/src/ssis-studio/services/diagnostics-and-diff.ts',
      'src/renderer/src/ssis-studio/services/remote-and-plugins.ts',
      'src/renderer/src/ssis-studio/services/dirty-and-panels.ts',
      'src/renderer/src/ssis-studio/services/dirty-questions.ts',
      'src/renderer/src/ssis-studio/SolutionAppearanceDialog.tsx',
      'src/renderer/src/ssis-studio/explorer/SolutionFavoritesBand.tsx',
      'src/renderer/src/ssis-studio/explorer/SolutionRootHeader.tsx',
      'src/renderer/src/ssis-studio/explorer/SolutionExplorerPane.tsx',
      'src/renderer/src/ssis-studio/explorer/SolutionTree.tsx',
      'src/renderer/src/ssis-studio/explorer/solution-tree-model.ts'
    ]
    for (const file of modules) {
      const lines = readFileSync(file, 'utf8').split(/\r?\n/).length
      expect(lines, file).toBeLessThanOrEqual(600)
    }
  })

  it('names the projects a search left out because they were unloaded, and loads them and searches again', async () => {
    let salesState: 'loaded' | 'unloaded' = 'unloaded'
    const snapshot = (): SsisWorkspaceSnapshot => {
      const [sales, payroll] = [makeSolution('s1', { name: 'Sales.sln', projectId: 'p1', projectName: 'SalesEtl', packageId: 'k1' }), makeSolution('s1', { name: 'Sales.sln', projectId: 'p2', projectName: 'Payroll', packageId: 'k2' })]
      return { ...sales, projects: [{ ...sales.projects[0]!, state: salesState }, { ...payroll.projects[0]!, state: 'locked' }] }
    }
    const answer = () => ({ ok: true as const, value: { matches: [], totalMatches: 0, truncated: false, timedOut: false, filesIndexed: salesState === 'loaded' ? 6 : 0, filesTruncated: false, fromCache: false, lockedProjectsSkipped: ['Payroll'], elapsedMs: 1 } })
    let changed!: (next: SsisWorkspaceSnapshot) => void
    const searchSolution = vi.fn(async () => answer())
    const loadProject = vi.fn(async (_id: string) => { salesState = 'loaded'; return { ok: true as const, value: snapshot() } })
    const service = new SsisStudioService({
      platform: 'win32',
      ssisStudio: {
        getWorkspace: vi.fn(async () => ({ ok: true as const, value: snapshot() })),
        listRecent: vi.fn(async () => ({ ok: true as const, value: [] })),
        listVault: vi.fn(async () => ({ ok: true as const, value: { available: true, entries: [] } })),
        listExecutions: vi.fn(async () => ({ ok: true as const, value: [] })),
        onWorkspaceChanged: (listener: (next: SsisWorkspaceSnapshot) => void) => { changed = listener; return () => {} },
        onRecentChanged: () => () => {},
        searchSolution, findAllReferences: vi.fn(async () => answer()), loadProject
      }
    } as never)
    cleanups.push(() => service.dispose())
    await vi.waitFor(() => expect(service.getSnapshot().workspace.projects).toHaveLength(2))

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: { ssisStudio: service, menus: { menuFor: { subscribe: () => () => {}, getSnapshot: () => null } }, menuTargets: { register: () => () => {} } } as unknown as Workbench, children: createElement(SsisSearchPane, { onRequestClose: () => {} }) })) })
    await act(async () => { await service.runSolutionSearch({ query: 'select' }) })
    expect(host.textContent).toContain('Skipped 1 locked project: Payroll.')
    expect(host.textContent).toContain('Skipped 1 unloaded project: SalesEtl')
    expect(host.textContent).toContain('No project was searched')
    expect(host.textContent).not.toContain('No matches found')

    const load = host.querySelector<HTMLButtonElement>('button[aria-label="Load SalesEtl"]')!
    load.focus()
    await act(async () => { load.click() })
    await act(async () => { await vi.waitFor(() => expect(searchSolution).toHaveBeenCalledTimes(2)) })
    expect(loadProject.mock.calls).toEqual([['p1']])
    expect(host.textContent).not.toContain('unloaded project')
    expect(host.textContent).toContain('No matches found')
    // The button went with the message; the focus is in the search, not nowhere.
    expect(host.contains(document.activeElement)).toBe(true)

    // A project outside the chosen scope was not left out of that search.
    salesState = 'unloaded'
    act(() => changed(snapshot()))
    act(() => service.setSearchOptions({ projectId: 'p2' }))
    await act(async () => { await service.runSolutionSearch() })
    expect(service.getSnapshot().searchUnloadedProjects).toEqual([])
    act(() => service.setSearchOptions({ projectId: null }))
    await act(async () => { await service.runSolutionSearch() })
    expect(service.getSnapshot().searchUnloadedProjects).toEqual([{ id: 'p1', name: 'SalesEtl' }])
  })

  it('loads the projects a search left out once, and still says which one failed after the others have loaded', async () => {
    const states: Record<string, 'loaded' | 'unloaded'> = { p1: 'unloaded', p2: 'unloaded' }
    const snapshot = (): SsisWorkspaceSnapshot => {
      const [sales, payroll] = [makeSolution('s1', { name: 'Sales.sln', projectId: 'p1', projectName: 'SalesEtl', packageId: 'k1' }), makeSolution('s1', { name: 'Sales.sln', projectId: 'p2', projectName: 'Payroll', packageId: 'k2' })]
      return { ...sales, projects: [{ ...sales.projects[0]!, state: states.p1! }, { ...payroll.projects[0]!, state: states.p2! }] }
    }
    const searchSolution = vi.fn(async () => ({ ok: true as const, value: { matches: [], totalMatches: 0, truncated: false, timedOut: false, filesIndexed: 0, filesTruncated: false, fromCache: false, lockedProjectsSkipped: [], elapsedMs: 1 } }))
    let answer!: () => void
    const loadProject = vi.fn((id: string) => new Promise(resolve => {
      answer = () => {
        if (id === 'p1') return resolve({ ok: false, error: 'The project file is not valid XML.' })
        states[id] = 'loaded'
        resolve({ ok: true, value: snapshot() })
      }
    }))
    const service = new SsisStudioService({
      platform: 'win32',
      ssisStudio: {
        getWorkspace: vi.fn(async () => ({ ok: true as const, value: snapshot() })),
        listRecent: vi.fn(async () => ({ ok: true as const, value: [] })),
        listVault: vi.fn(async () => ({ ok: true as const, value: { available: true, entries: [] } })),
        listExecutions: vi.fn(async () => ({ ok: true as const, value: [] })),
        onWorkspaceChanged: () => () => {}, onRecentChanged: () => () => {},
        searchSolution, findAllReferences: searchSolution, loadProject
      }
    } as never)
    cleanups.push(() => service.dispose())
    await vi.waitFor(() => expect(service.getSnapshot().workspace.projects).toHaveLength(2))
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: { ssisStudio: service, menus: { menuFor: { subscribe: () => () => {}, getSnapshot: () => null } }, menuTargets: { register: () => () => {} } } as unknown as Workbench, children: createElement(SsisSearchPane, { onRequestClose: () => {} }) })) })
    await act(async () => { await service.runSolutionSearch({ query: 'select' }) })

    const load = () => host.querySelector<HTMLButtonElement>('button[aria-label^="Load "]')!
    await act(async () => { load().click() })
    expect([load().disabled, service.getSnapshot().searchLoading]).toEqual([true, true])
    // A search of the user's own that ends meanwhile does not offer it again.
    await act(async () => { await service.runSolutionSearch({ query: 'insert' }) })
    expect([load().disabled, service.getSnapshot().searchLoading]).toEqual([true, false])
    await act(async () => { answer() })
    await vi.waitFor(() => expect(loadProject).toHaveBeenCalledTimes(2))
    await act(async () => { answer() })
    await act(async () => { await vi.waitFor(() => expect(searchSolution).toHaveBeenCalledTimes(3)) })
    expect(loadProject.mock.calls).toEqual([['p1'], ['p2']])
    expect(service.getSnapshot().error).toBe('SalesEtl could not be loaded: The project file is not valid XML.')
    expect([host.textContent!.includes('Skipped 1 unloaded project: SalesEtl'), load().disabled]).toEqual([true, false])
  })
})
