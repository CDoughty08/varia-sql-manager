// @vitest-environment happy-dom
import { readdirSync, readFileSync } from 'node:fs'
import { act, createElement, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { contextRecord } from '../src/shared/commands/context-keys'
import type { SsisBlueprintSummaryView } from '../src/shared/ssis-studio/blueprints'
import type { SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'
import type { SsisSharedScriptIndexEntry } from '../src/shared/ssis-studio/scripts'
import { isSsisPopoutPane } from '../src/shared/ssis-studio/layouts'
import { ssisStudioContribution } from '../src/renderer/src/contributions/ssis-studio'
import { CommandService } from '../src/renderer/src/core/commands'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { MenuTargetService, type SsisExplorerTarget } from '../src/renderer/src/menus/targets'
import { registerSsisCanvasController, type SsisCanvasCommandHandler } from '../src/renderer/src/ssis-studio/canvas/canvas-registry'
import { ssisHostStatusText } from '../src/renderer/src/ssis-studio/host-status'
import SolutionExplorerPane, { type SolutionExplorerProps } from '../src/renderer/src/ssis-studio/explorer/SolutionExplorerPane'
import { SsisDocumentService } from '../src/renderer/src/ssis-studio/SsisDocumentService'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import type { SsisPackageExecutionState } from '../src/renderer/src/ssis-studio/services/types'
import { sharedScriptOpenRequest } from '../src/renderer/src/ssis-studio/services/workspace-collection'
import { useSsisDocumentSync } from '../src/renderer/src/ssis-studio/useSsisDocumentSync'
import { stylesheetRules } from './fixtures/css-rules'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

const sampleWorkspace: SsisWorkspaceSnapshot = {
  kind: 'solution',
  solutionId: 'sln-1',
  name: 'FinanceETL.sln',
  format: 'sln',
  displayLocation: 'C:\\Work\\FinanceETL.sln',
  trusted: true,
  vaultAvailable: true,
  hostState: { supported: true, status: 'standby', installedBands: ['16.0'] },
  projects: [
    {
      id: 'proj-1',
      projectKey: 'proj-1',
      name: 'DimLoad',
      relativePath: 'DimLoad\\DimLoad.dtproj',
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
      sensitiveParamCount: 1,
      packages: [
        { id: 'pkg-1', name: 'CustomerLoad.dtsx', relativePath: 'DimLoad\\CustomerLoad.dtsx', protectionLevel: 'DontSaveSensitive', executableCount: 4, entryPoint: true, hasLayoutSidecar: false },
        { id: 'pkg-2', name: 'OrdersLoad.dtsx', relativePath: 'DimLoad\\OrdersLoad.dtsx', protectionLevel: 'DontSaveSensitive', executableCount: 2, entryPoint: false, hasLayoutSidecar: true }
      ],
      connectionManagers: [
        { id: 'conn-1', name: 'DWH_Target', relativePath: 'DimLoad\\DWH_Target.conmgr', creationName: 'OLEDB', hasSensitive: true }
      ],
      externalScripts: [],
      variaLayouts: []
    }
  ]
}

const libraryWorkspace: SsisWorkspaceSnapshot = {
  ...sampleWorkspace,
  projects: [{
    ...sampleWorkspace.projects[0]!,
    externalScripts: [{ id: 'scr-1', name: 'Parse Rows', relativePath: 'scripts/CustomerLoad/Parse', packageName: 'CustomerLoad', taskName: 'Parse Rows' }]
  }]
}
const sharedScript = {
  name: 'AuditLogger', sourcePath: 'shared-scripts/AuditLogger', kind: 'scriptTask', tier: 'tierA', manifestIsShared: true,
  packageCount: 0, projectCount: 0, usageSummary: 'Unused', contract: {}, usages: []
} as unknown as SsisSharedScriptIndexEntry
const blueprint: SsisBlueprintSummaryView = {
  name: 'AuditStage', relativePath: 'blueprints/AuditStage', description: '', kind: 'controlFlow', version: '1.0.0', nodeCount: 1, edgeCount: 0,
  slots: { connections: [], parameters: [], variables: [], inputColumns: [] }, scripts: []
}

function makeProps(overrides: Partial<SolutionExplorerProps> = {}): SolutionExplorerProps {
  return {
    workspace: sampleWorkspace,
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
    onOpenPackage: vi.fn(),
    onOpenScript: vi.fn(),
    onDeploy: vi.fn(),
    onCompareGitDiff: vi.fn(),
    ...overrides
  }
}

function makeMockWorkbench(librariesLoading: readonly string[] = []): Workbench {
  const emptyListeners = () => () => {}
  const emptyObj = {}
  const studioSnap = { sharedScripts: [], blueprints: [], folderToggleRequest: null, librariesLoading }
  return {
    menuTargets: { register: vi.fn() },
    menus: {
      openForElement: vi.fn(),
      menuFor: { getSnapshot: () => null, subscribe: emptyListeners }
    },
    panes: {
      getSnapshot: () => emptyObj,
      subscribe: emptyListeners,
      location: () => 'grid'
    },
    ssisPanes: {
      getSnapshot: () => emptyObj,
      subscribe: emptyListeners,
      location: () => 'grid'
    },
    ssisStudio: {
      subscribe: emptyListeners,
      getSnapshot: () => studioSnap
    }
  } as unknown as Workbench
}

describe('SolutionExplorerPane chrome parity & decomposition', () => {
  it('uses the Object Explorer text size and keeps long names separate from Startup and Unlock', () => {
    const name = 'FinanceWarehouseReportingForAllInternationalRegions'
    const workspace: SsisWorkspaceSnapshot = { ...sampleWorkspace, projects: [{ ...sampleWorkspace.projects[0]!, name, state: 'locked' }] }
    const host = document.createElement('div'), root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }) })
    act(() => { root.render(createElement(WorkbenchProvider, {
      workbench: makeMockWorkbench(), children: createElement(SolutionExplorerPane, makeProps({ workspace }))
    })) })
    const row = host.querySelector<HTMLElement>('.ssis-tree-row[data-ssis-node-kind="project"]')!
    expect(row.title).toContain(name)
    expect(row.querySelector('.ssis-tree-lbl')?.textContent).toBe(name)
    expect(row.querySelector('.ssis-tree-badges .is-startup')?.textContent).toBe('Startup')
    expect(row.querySelector('.ssis-tree-badges button[title="Unlock Project…"]')?.getAttribute('aria-label')).toBe(`Unlock ${name}`)
    const rules = stylesheetRules()
    const declarations = (selector: string) => rules.filter(rule => !rule.at.length && rule.selector === selector).flatMap(rule => rule.declarations)
    for (const selector of ['.explorer-row', '.ssis-tree-row']) expect(declarations(selector)).toContainEqual({ property: 'font-size', value: 'var(--varia-size-md)' })
    expect(declarations('.ssis-tree-lbl')).toContainEqual({ property: 'text-overflow', value: 'ellipsis' })
    expect(declarations('.ssis-tree-badges')).toContainEqual({ property: 'flex', value: 'none' })
  })

  it('keeps an open favorite at full width until hover or keyboard focus reveals its actions', () => {
    const name = 'FinanceWarehouseReportingForAllInternationalRegions'
    const recent = { id: 'recent', kind: 'sln' as const, name: sampleWorkspace.name, displayPath: sampleWorkspace.displayLocation, openedAt: '2026-12-08T10:00:00Z', pinned: true, alias: name }
    const onOpenRecent = vi.fn(), onEditAppearance = vi.fn(), onToggleFavorite = vi.fn()
    const host = document.createElement('div'), root = createRoot(host)
    document.body.append(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
    act(() => { root.render(createElement(WorkbenchProvider, {
      workbench: makeMockWorkbench(), children: createElement(SolutionExplorerPane, makeProps({ recent: [recent], onOpenRecent, onEditAppearance, onToggleFavorite }))
    })) })
    const band = host.querySelector<HTMLElement>('[data-ssis-favorites-band]')!
    expect(band.nextElementSibling?.classList.contains('ssis-explorer-filter-row')).toBe(true)
    const [main, edit, remove] = [...band.querySelectorAll<HTMLButtonElement>('.ssis-favorite-row button')]
    expect(main!.getAttribute('aria-label')).toBe(`${name} (open)`)
    expect(main!.title).toContain(recent.displayPath)
    expect(main!.querySelector('.ssis-favorite-open-dot')).not.toBeNull()
    edit!.focus()
    expect(document.activeElement).toBe(edit)
    act(() => { edit!.click(); remove!.click() })
    expect(onEditAppearance).toHaveBeenCalledWith(expect.objectContaining({ solutionId: 'sln-1', recentId: 'recent' }))
    expect(onToggleFavorite).toHaveBeenCalledWith({ solutionId: 'sln-1', recentId: 'recent', favorite: false })
    expect(onOpenRecent).not.toHaveBeenCalled()
    const rules = stylesheetRules()
    const style = (selector: string) => rules.find(rule => rule.selector === selector)?.declarations
    const active = '.ssis-favorite-row:is(:hover, :focus-within)'
    expect(style('.ssis-favorite-main')).toContainEqual({ property: 'grid-column', value: '1 / -1' })
    expect(style('.ssis-favorite-actions')).toContainEqual({ property: 'pointer-events', value: 'none' })
    expect(style(`${active} .ssis-favorite-main`)).toContainEqual({ property: 'grid-column-end', value: '2' })
    expect(style(`${active} .ssis-favorite-actions`)).toContainEqual({ property: 'pointer-events', value: 'auto' })
    expect(style(`${active}:has(.ssis-favorite-act) .ssis-favorite-open-dot`)).toContainEqual({ property: 'display', value: 'none' })
  })

  it('renders shared .explorer-header.pane-header, .pane-title, PaneMenuButton, and .explorer-footer without duplicate .ssis-pane-header CSS', () => {
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).not.toMatch(/\.ssis-pane-header\b/)
    expect(css).not.toMatch(/\.ssis-pane-title\b/)
    expect(css).not.toMatch(/\.ssis-pane-footer\s*\{/)

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: makeMockWorkbench(),
        children: createElement(SolutionExplorerPane, makeProps())
      }))
    })

    const header = host.querySelector('.explorer-header.pane-header')
    expect(header).not.toBeNull()
    expect(header?.querySelector('.pane-title')?.textContent).toBe('Solution Explorer')
    expect(header?.querySelector('[data-pane-workspace="ssis"]')).not.toBeNull()
    expect(header?.querySelector('[role="toolbar"][aria-label="Solution Explorer toolbar"]')).not.toBeNull()

    const footer = host.querySelector('.explorer-footer')
    expect(footer).not.toBeNull()
    // What the tree holds; the status bar has the host's state.
    expect(footer?.textContent).toBe('1 of 1 project loaded')
  })

  it('offers Trust on each restricted solution row, including a single root, without adding a banner', () => {
    const project = sampleWorkspace.projects[0]!
    const restricted = (id: string, name: string): SsisWorkspaceSnapshot => ({
      ...sampleWorkspace, solutionId: id, name, trusted: false, projects: [{ ...project, id: `${id}-p`, name: `${name}Secure`, state: 'locked' }]
    })
    const first = restricted('sln-1', 'Retail'), second = restricted('sln-2', 'Finance')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
    const onTrustWorkspace = vi.fn()
    const render = (workspaces: readonly SsisWorkspaceSnapshot[]) => act(() => {
      root.render(createElement(WorkbenchProvider, { workbench: makeMockWorkbench(), children: createElement(SolutionExplorerPane, makeProps({ workspace: workspaces[0], workspaces, activeSolutionId: 'sln-1', onTrustWorkspace })) }))
    })
    const count = (text: string) => host.textContent!.split(text).length - 1
    const rootButtons = () => [...host.querySelectorAll('[data-ssis-node-kind="solution"] button')].map(b => b.getAttribute('aria-label') ?? b.getAttribute('title')).filter(label => /^Trust|locked/.test(label ?? ''))

    render([first])
    // Nothing is loaded: Build & Deploy keeps its place and says why it is off.
    const deploy = host.querySelector<HTMLButtonElement>('button[aria-label="Build and Deploy to SSISDB"]')
    expect([deploy?.disabled, deploy?.title]).toEqual([true, 'Load a project first.'])
    const pill = host.querySelector('button[aria-label^="Unlock RetailSecure"]')!
    expect([pill.classList.contains('ssis-inline-pill'), pill.classList.contains('is-accent')]).toEqual([true, false])
    expect(host.querySelector('.ssis-trust-banner')).toBeNull()
    expect(count('Restricted Mode')).toBe(0)
    expect(rootButtons()).toEqual(['Trust Retail'])
    const trust = host.querySelector<HTMLButtonElement>('button[aria-label="Trust Retail"]')!
    expect(trust.title).toContain('Restricted Mode')
    act(() => { trust.click() })
    expect(onTrustWorkspace).toHaveBeenCalledExactlyOnceWith({ solutionId: 'sln-1' })
    expect(host.querySelector('.explorer-footer')?.textContent).toBe('0 of 1 project loaded')

    render([{ ...first, trusted: true }])
    expect(rootButtons()).toEqual([])
    render([first, second])
    expect(rootButtons()).toEqual(['Trust Retail', '1 locked project — click to unlock', 'Trust Finance', '1 locked project — click to unlock'])
  })

  it('tells the SSIS host state in the status bar, failures and installed runtimes included', () => {
    expect(ssisHostStatusText('win32', { supported: true, status: 'standby', installedBands: ['15.0', '16.0'] })).toEqual({ label: 'Varia.SsisHost · Standby', title: 'Installed SSIS runtimes: 15.0, 16.0' })
    expect(ssisHostStatusText('win32', { supported: true, status: 'failed' }).label).toBe('Varia.SsisHost · Unavailable')
    expect(ssisHostStatusText('linux', { supported: false, status: 'unsupported' }).label).toBe('Varia.Ssis.Core · Cross-Platform')
  })

  it('names the folder in trust actions on every SSIS surface', () => {
    const files = readdirSync('src/renderer/src/ssis-studio', { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.tsx'))
    expect(files.length).toBeGreaterThan(50)
    expect(files.filter(file => /\btrust (?:the |this )?workspace\b(?! folder)/i.test(readFileSync(`src/renderer/src/ssis-studio/${file}`, 'utf8')))).toEqual([])
  })

  it('holds the rows of a solution whose shared scripts and blueprints are still loading, so they appear in place at once', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
    const render = (loading: readonly string[]) => act(() => {
      root.render(createElement(WorkbenchProvider, { workbench: makeMockWorkbench(loading), children: createElement(SolutionExplorerPane, makeProps({ workspace: { ...sampleWorkspace, solutionId: 'sol-1' } })) }))
    })
    render(['sol-1'])
    expect([...host.querySelectorAll('[role="treeitem"]')].map(row => row.getAttribute('data-ssis-node-kind'))).toEqual(['solution'])
    expect(host.querySelector('.ssis-tree-scroll [role="status"]')?.textContent).toContain('Loading solution items')
    render([])
    expect(host.querySelector('.ssis-tree-scroll [role="status"]')).toBeNull()
    expect(host.querySelector('[data-ssis-package-id="pkg-1"]')).not.toBeNull()
  })

  it('supports Collapse All, keyboard roving focus, and package double-click opening across decomposed SolutionTree & SolutionTreeRows', () => {
    const onOpenPackage = vi.fn()
    const onSelectNode = vi.fn()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: makeMockWorkbench(),
        children: createElement(SolutionExplorerPane, makeProps({ onOpenPackage, onSelectNode }))
      }))
    })

    const tree = host.querySelector<HTMLElement>('[role="tree"][aria-label="Solution Explorer tree"]')!
    expect(tree).not.toBeNull()
    const pkgRow = tree.querySelector<HTMLElement>('[data-ssis-package-id="pkg-1"]')!
    expect(pkgRow).not.toBeNull()
    act(() => { pkgRow.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(onOpenPackage).toHaveBeenCalledWith({ id: 'pkg-1', name: 'CustomerLoad.dtsx', projectId: 'proj-1' })

    // ArrowDown moves roving focus from first treeitem to second treeitem.
    const rowsBefore = [...tree.querySelectorAll<HTMLElement>('[role="treeitem"]')]
    expect(rowsBefore.length).toBeGreaterThan(2)
    act(() => {
      rowsBefore[0]!.focus()
      rowsBefore[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    expect(document.activeElement).toBe(rowsBefore[1])

    // Collapse All collapses the project row cleanly.
    const collapseBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Collapse All"]')!
    act(() => { collapseBtn.click() })
    expect(tree.querySelector('[data-ssis-package-id="pkg-1"]')).toBeNull()
  })

  it('marks active runs without open tabs and stops only the run whose package menu was opened', async () => {
    const standalone: SsisWorkspaceSnapshot = {
      ...sampleWorkspace, kind: 'standalone', solutionId: 'solo', projects: [],
      standalonePackage: { ...sampleWorkspace.projects[0]!.packages[0]!, id: 'solo-pkg' }
    }
    const run = (packageId: string, runId: string, status: SsisPackageExecutionState['status']): SsisPackageExecutionState => ({
      packageId, runId, status, scope: 'package', packageName: 'CustomerLoad.dtsx', startedAtMs: 100,
      nodeStatuses: {}, pathRowCounts: {}, logs: [], errorCount: 0, warningCount: 0, droppedCount: 0
    })
    class Studio extends SsisStudioService {
      showRuns(...runs: SsisPackageExecutionState[]) {
        this.publish({ ...this.getSnapshot(), executionsByPackage: Object.fromEntries(runs.map(item => [item.packageId, item])) })
      }
    }
    const studio = new Studio({ platform: 'win32', confirmClose: vi.fn() })
    const stopPackageRun = vi.fn().mockResolvedValue(true)
    studio.stopPackageRun = stopPackageRun
    const commands = new CommandService({
      state: () => contextRecord('win32', { activeWorkspace: 'ssis', ssisStudioEnabled: true, ssisSolutionOpen: true })
    })
    const registered = ssisStudioContribution({ commands, ssisStudio: studio, ssisDocuments: {} as SsisDocumentService })
    const menuTargets = new MenuTargetService()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); registered.dispose(); commands.dispose(); studio.dispose() })
    act(() => root.render(createElement(WorkbenchProvider, {
      workbench: { ...makeMockWorkbench(), ssisStudio: studio, menuTargets } as Workbench,
      children: createElement(SolutionExplorerPane, makeProps({ workspaces: [sampleWorkspace, standalone] }))
    })))
    const row = (id: string) => host.querySelector<HTMLElement>(`[data-ssis-package-id="${id}"]`)!
    const mark = (id: string) => row(id).querySelector('.ssis-tree-tw [role="img"]')
    const active = run('pkg-1', 'one', 'running'), paused = run('solo-pkg', 'two', 'paused')
    act(() => studio.showRuns(active, paused, run('pkg-2', 'old', 'succeeded')))
    expect(studio.getSnapshot().openPackages).toEqual([])
    expect(mark('pkg-1')?.getAttribute('aria-label')).toBe('Running')
    expect(mark('solo-pkg')?.getAttribute('aria-label')).toBe('Paused')
    expect(mark('pkg-2')).toBeNull()
    expect(row('pkg-1').querySelector('.ssis-tree-tag')?.textContent).toBe('Entry')
    expect(row('pkg-2').querySelector('.ssis-tree-tag')?.textContent).toBe('.varia')
    act(() => row('pkg-1').focus())
    const first = menuTargets.targetFor(document.activeElement)!.target
    const second = menuTargets.targetFor(mark('solo-pkg'))!.target
    expect(first).toMatchObject({ packageId: 'pkg-1', packageRunId: 'one' })
    expect(second).toMatchObject({ packageId: 'solo-pkg', packageRunId: 'two' })
    expect(menuTargets.targetFor(row('pkg-2'))!.target).not.toHaveProperty('packageRunId')
    for (const id of ['ssisStudio.renamePackage', 'ssisStudio.deletePackage'] as const) {
      expect(commands.isEnabled(id, { target: first })).toBe(false)
      expect(commands.isEnabled(id, { target: menuTargets.targetFor(row('pkg-2'))!.target })).toBe(true)
    }
    expect(await commands.execute('ssisStudio.stopPackage', { target: second }, 'menu')).toBe(true)
    expect(stopPackageRun.mock.calls).toEqual([['solo-pkg', 'two']])

    // A native menu may stay open while the run ends or is replaced, even by another run of the same package.
    act(() => studio.showRuns(run('pkg-1', 'three', 'starting'), { ...paused, status: 'cancelled' }))
    expect(mark('pkg-1')?.getAttribute('aria-label')).toBe('Starting')
    expect(mark('solo-pkg')).toBeNull()
    expect(document.activeElement).toBe(row('pkg-1'))
    for (const target of [first, second]) {
      expect(await commands.execute('ssisStudio.stopPackage', { target }, 'menu')).toBe(false)
    }
    await commands.execute('ssisStudio.stopPackage', { target: menuTargets.targetFor(row('pkg-1'))!.target }, 'menu')
    expect(stopPackageRun.mock.calls).toEqual([['solo-pkg', 'two'], ['pkg-1', 'three']])
  })

  it('gives every row its own context menu target, so the row is outlined and not the whole tree', () => {
    const wb = makeMockWorkbench()
    const menuTargets = new MenuTargetService()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: { ...wb, menuTargets } as unknown as Workbench,
        children: createElement(SolutionExplorerPane, makeProps({ workspace: libraryWorkspace, sharedScriptsBySolution: { 'sln-1': [sharedScript] }, blueprintsBySolution: { 'sln-1': [blueprint] } }))
      }))
    })
    for (const folder of ['scripts', 'connections']) {
      const row = host.querySelector<HTMLElement>(`[data-ssis-folder-kind="${folder}"]`)!
      if (row.getAttribute('aria-expanded') !== 'true') act(() => { row.click() })
    }
    const rows = [...host.querySelectorAll<HTMLElement>('[role="treeitem"]')]
    expect(new Set(rows.map(row => row.getAttribute('data-ssis-node-kind')))).toEqual(new Set(['solution', 'folder', 'project', 'param', 'connection', 'package', 'script', 'blueprint']))
    for (const row of rows) {
      const hit = menuTargets.targetFor(row.querySelector('.ssis-tree-lbl'))
      expect(hit?.mark, row.textContent ?? '').toBe(row)
      expect(hit?.focus).toBe(row)
      expect(hit?.target).toMatchObject({ kind: 'ssisExplorer', nodeKind: row.getAttribute('data-ssis-node-kind'), rootId: 'sln-1' })
    }
    const tree = host.querySelector<HTMLElement>('[role="tree"]')!
    expect(menuTargets.targetFor(tree)?.target).toMatchObject({ nodeKind: 'solution', rootId: 'sln-1' })
  })

  it('opens a script, inserts a blueprint and asks before it deletes one, from the row menu', async () => {
    const deleteBlueprint = vi.fn(async () => ({ ok: false, error: 'The blueprint folder is read-only.' }))
    const studio = new SsisStudioService({ platform: 'win32', ssisStudio: { deleteBlueprint, onWorkspaceChanged: () => () => {}, onRecentChanged: () => () => {} } } as unknown as ConstructorParameters<typeof SsisStudioService>[0])
    ;(studio as unknown as { publish(next: unknown): void }).publish({
      ...studio.getSnapshot(), workspace: libraryWorkspace, workspaces: [libraryWorkspace], activeSolutionId: 'sln-1',
      sharedScriptsBySolution: { 'sln-1': [sharedScript] }, blueprintsBySolution: { 'sln-1': [blueprint] }
    })
    const docs = new SsisDocumentService({ monaco: {} as never, ssisStudio: studio })
    const commands = new CommandService()
    const registered = ssisStudioContribution({ commands, ssisStudio: studio, ssisDocuments: docs })
    cleanups.push(() => { registered.dispose(); docs.dispose(); studio.dispose() })
    const openScriptTab = vi.fn(), openProjectParams = vi.fn()
    const Sync = () => {
      useSsisDocumentSync({ outerShellRef: useRef(null), openConnections: vi.fn(), openProjectParams, openScriptTab, openPackageVariables: vi.fn() })
      return null
    }
    const root = createRoot(document.createElement('div'))
    cleanups.push(() => act(() => { root.unmount() }))
    act(() => { root.render(createElement(WorkbenchProvider, { workbench: { ssisStudio: studio, ssisDocuments: docs } as unknown as Workbench, children: createElement(Sync) })) })
    const target = (extra: Partial<SsisExplorerTarget>) => ({ target: { kind: 'ssisExplorer', nodeKind: 'script', rootId: 'sln-1', ...extra } as SsisExplorerTarget })
    const run = (id: Parameters<typeof commands.run>[0], extra: Partial<SsisExplorerTarget>) => act(async () => { await commands.run(id, target(extra)) })

    await run('ssisStudio.openScript', { projectId: 'proj-1', relativePath: 'scripts/CustomerLoad/Parse' })
    expect(openScriptTab).toHaveBeenLastCalledWith('proj-1', { sourcePath: 'scripts/CustomerLoad/Parse', scriptName: 'Parse Rows', packageName: 'CustomerLoad' })
    // Nothing uses the shared script, so it opens through a loaded project of its solution.
    await run('ssisStudio.openScript', { relativePath: sharedScript.sourcePath })
    expect(openScriptTab).toHaveBeenLastCalledWith('proj-1', expect.objectContaining({ sourcePath: sharedScript.sourcePath, scriptName: 'AuditLogger' }))
    // One whose first user is not loaded opens through the loaded project that uses it, with that package.
    const usage = (projectId: string, packageName: string) => ({ projectId, packageName })
    const usedBy = (workspace: SsisWorkspaceSnapshot) => sharedScriptOpenRequest(workspace, { ...sharedScript, usages: [usage('proj-2', 'Locked'), usage('proj-1', 'CustomerLoad')] } as unknown as SsisSharedScriptIndexEntry)
    const other = { ...sampleWorkspace.projects[0]!, id: 'proj-0' }
    expect(usedBy({ ...libraryWorkspace, projects: [other, { ...other, id: 'proj-2', state: 'locked' }, ...libraryWorkspace.projects] })).toMatchObject({ projectId: 'proj-1', packageName: 'CustomerLoad' })
    await run('ssisStudio.openProjectParams', { nodeKind: 'param', projectId: 'proj-1' })
    expect(openProjectParams).toHaveBeenCalledWith('proj-1')
    await run('ssis.findAllReferences', { projectId: 'proj-1', relativePath: 'scripts/CustomerLoad/Parse' })
    expect(studio.getSnapshot()).toMatchObject({ searchMode: 'references', searchQuery: 'Parse Rows', searchSymbolKind: 'component' })

    const blueprintRow = { nodeKind: 'blueprint', blueprintName: 'AuditStage' } as const
    expect(commands.canRun('ssisStudio.insertBlueprint', target(blueprintRow))).toBe(false)
    const insertBlueprint = vi.fn()
    let inEventHandler = true
    cleanups.push(registerSsisCanvasController({ packageId: 'pkg-1', insertBlueprint, isEventHandlerScope: () => inEventHandler } as unknown as SsisCanvasCommandHandler, { activate: true }))
    expect(commands.canRun('ssisStudio.insertBlueprint', target(blueprintRow))).toBe(false)
    inEventHandler = false
    await run('ssisStudio.insertBlueprint', blueprintRow)
    expect(insertBlueprint).toHaveBeenCalledWith('AuditStage')

    await run('ssisStudio.deleteBlueprint', blueprintRow)
    expect(deleteBlueprint).not.toHaveBeenCalled()
    expect(studio.getSnapshot().deleteConfirmModal).toEqual({ kind: 'blueprint', input: { name: 'AuditStage', solutionId: 'sln-1' }, name: 'AuditStage' })
    await act(async () => { await studio.confirmDeleteModal() })
    expect(deleteBlueprint).toHaveBeenCalledWith({ name: 'AuditStage', solutionId: 'sln-1' })
    expect(studio.getSnapshot().error).toBe('The blueprint folder is read-only.')
  })

  it('lists shared scripts and blueprints without a loaded project, with their actions disabled', () => {
    const workspace = { ...libraryWorkspace, projects: libraryWorkspace.projects.map(project => ({ ...project, state: 'unloaded' as const })) }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const insertBlueprint = vi.fn()
    cleanups.push(() => { act(() => { root.unmount() }) }, registerSsisCanvasController({ packageId: 'pkg-1', insertBlueprint } as unknown as SsisCanvasCommandHandler, { activate: true }))
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: makeMockWorkbench() as unknown as Workbench,
        children: createElement(SolutionExplorerPane, makeProps({ workspace, sharedScriptsBySolution: { 'sln-1': [sharedScript] }, blueprintsBySolution: { 'sln-1': [blueprint] } }))
      }))
    })
    const libraryRows = [...host.querySelectorAll<HTMLElement>('.ssis-shared-scripts-group [role="treeitem"], .ssis-blueprints-group [role="treeitem"]')]
    expect(libraryRows.map(row => row.querySelector('.ssis-tree-lbl')!.textContent)).toEqual(['Shared Scripts', 'AuditLogger', 'Blueprints', 'AuditStage'])
    const buttons = libraryRows.flatMap(row => [...row.querySelectorAll('button')])
    expect(buttons).toHaveLength(5)
    expect(buttons.every(button => button.disabled && button.title === 'Load a project first.')).toBe(true)
    act(() => { libraryRows[3]!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(insertBlueprint).not.toHaveBeenCalled()

    const studio = new SsisStudioService({ platform: 'win32', ssisStudio: { onWorkspaceChanged: () => () => {}, onRecentChanged: () => () => {} } } as unknown as ConstructorParameters<typeof SsisStudioService>[0])
    ;(studio as unknown as { publish(next: unknown): void }).publish({ ...studio.getSnapshot(), workspace, workspaces: [workspace], activeSolutionId: 'sln-1', sharedScriptsBySolution: { 'sln-1': [sharedScript] } })
    const docs = new SsisDocumentService({ monaco: {} as never, ssisStudio: studio })
    const commands = new CommandService()
    const registered = ssisStudioContribution({ commands, ssisStudio: studio, ssisDocuments: docs })
    cleanups.push(() => { registered.dispose(); docs.dispose(); studio.dispose() })
    const row = (extra: Partial<SsisExplorerTarget>) => ({ target: { kind: 'ssisExplorer', nodeKind: 'blueprint', rootId: 'sln-1', blueprintName: 'AuditStage', ...extra } as SsisExplorerTarget })
    for (const id of ['ssisStudio.insertBlueprint', 'ssisStudio.deleteBlueprint', 'ssisStudio.checkBlueprintUpdates'] as const) expect(commands.canRun(id, row({})), id).toBe(false)
    expect(commands.canRun('ssisStudio.openScript', row({ nodeKind: 'script', blueprintName: undefined, relativePath: sharedScript.sourcePath }))).toBe(false)
  })

  it('styles the filter strip and the Run bar with names no other surface uses, and gives rows the list focus outline', () => {
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    // A result row of Find in Solution sizes itself to its two lines, and only the row paints its hover.
    expect([...css.matchAll(/^\.ssis-search-row \{([^}]*)\}/gm)].map(match => match[1]).join()).not.toContain('height')
    expect(css).toMatch(/\.ssis-search-row-main:hover:not\(:disabled\) \{\s*background: transparent/)
    // The bar, its scrollbar, its time beside a state that is only an icon, and its fold once every button that can is in More Actions.
    expect(css.match(/^\.ssis-studio-run-bar\b[^{]*\{/gm)).toEqual(['.ssis-studio-run-bar {', '.ssis-studio-run-bar::-webkit-scrollbar {', '.ssis-studio-run-bar > .ssis-bar-sep[data-overflowed] ~ .ssis-run-timer > [data-icon] {', '.ssis-studio-run-bar:not(:has([data-overflow-item]:not([data-overflowed]))) {'])
    expect(css).not.toMatch(/\.ssis-run-bar\b/)
    expect(css).toMatch(/\.ssis-trust-banner\.is-compact \{[^}]*border-bottom-color: var\(--varia-editorGroup-border\);/)
    expect(css).toMatch(/\.ssis-tree-row:focus-visible \{ outline: 1px solid var\(--varia-list-focusOutline\); outline-offset: -1px; \}/)
  })

  it('selects on a click and opens on a double-click or Enter; Enter on a folder only folds it', () => {
    const onOpenPackage = vi.fn()
    const onOpenNode = vi.fn()
    const onSelectNode = vi.fn()
    const onOpenOverview = vi.fn()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: makeMockWorkbench(),
        children: createElement(SolutionExplorerPane, makeProps({ onOpenPackage, onOpenNode, onSelectNode, onOpenOverview }))
      }))
    })
    const row = (selector: string) => host.querySelector<HTMLElement>(`[role="tree"] ${selector}`)!
    const press = (selector: string, key: string) => act(() => { row(selector).focus(); row(selector).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })) })
    const folder = '[data-ssis-folder-kind="connections"]'
    if (row(folder).getAttribute('aria-expanded') !== 'true') act(() => { row(folder).click() })

    for (const [selector, key] of [['[data-ssis-node-kind="param"]', 'params:proj-1'], ['[data-ssis-node-kind="connection"]', 'conn:proj-1:conn-1']] as const) {
      act(() => { row(selector).click() })
      expect(onSelectNode).toHaveBeenLastCalledWith(key)
      press(selector, ' ')
      expect(onOpenNode).not.toHaveBeenCalled()
      press(selector, 'Enter')
      expect(onOpenNode.mock.calls).toEqual([[key]])
      act(() => { row(selector).dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
      expect(onOpenNode).toHaveBeenCalledTimes(2)
      onOpenNode.mockClear()
    }
    act(() => { row('[data-ssis-package-id="pkg-1"]').click() })
    expect(onOpenPackage).not.toHaveBeenCalled()
    press('[data-ssis-package-id="pkg-1"]', 'Enter')
    expect(onOpenPackage).toHaveBeenCalledTimes(1)

    press(folder, 'Enter')
    expect(row(folder).getAttribute('aria-expanded')).toBe('false')
    expect(onOpenNode).not.toHaveBeenCalled()

    // Enter on a solution opens its Overview and leaves the row unfolded; Space folds it, as a click does.
    const solution = '[data-ssis-node-kind="solution"]'
    press(solution, 'Enter')
    expect(onOpenOverview).toHaveBeenCalledOnce()
    expect(row(solution).getAttribute('aria-expanded')).toBe('true')
    press(solution, ' ')
    expect(row(solution).getAttribute('aria-expanded')).toBe('false')
    expect(onOpenOverview).toHaveBeenCalledOnce()
  })

  it('opens a node\'s document only when the node is opened, and shows a selected one in Properties', () => {
    const studio = new SsisStudioService({ platform: 'win32' } as unknown as ConstructorParameters<typeof SsisStudioService>[0])
    const standalone: SsisWorkspaceSnapshot = {
      ...sampleWorkspace, kind: 'standalone', solutionId: 'file-1', name: 'Loose.dtsx', projects: [], standalonePackage: { ...sampleWorkspace.projects[0]!.packages[0]!, id: 'loose', name: 'Loose.dtsx' }
    }
    ;(studio as unknown as { publish(next: unknown): void }).publish({ ...studio.getSnapshot(), workspace: libraryWorkspace, workspaces: [libraryWorkspace, standalone] })
    const docs = new SsisDocumentService({ monaco: {} as never, ssisStudio: studio })
    cleanups.push(() => { docs.dispose(); studio.dispose() })
    const openConnections = vi.fn()
    const openProjectParams = vi.fn()
    const openScriptTab = vi.fn()
    const Sync = () => {
      useSsisDocumentSync({ outerShellRef: useRef(null), openConnections, openProjectParams, openScriptTab, openPackageVariables: vi.fn() })
      return null
    }
    const host = document.createElement('div')
    const root = createRoot(host)
    cleanups.push(() => act(() => { root.unmount() }))
    act(() => { root.render(createElement(WorkbenchProvider, { workbench: { ssisStudio: studio, ssisDocuments: docs } as unknown as Workbench, children: createElement(Sync) })) })
    const before = docs.getSnapshot().documents.map(doc => doc.id)

    const selectable = ['params:proj-1', 'folder:proj-1:connections', 'conn:proj-1:conn-1', 'script:proj-1:scr-1', 'pkg:loose', 'pkg:proj-1:pkg-1']
    for (const key of selectable) act(() => { studio.selectNode(key) })
    expect(openScriptTab).not.toHaveBeenCalled()
    expect(openConnections).not.toHaveBeenCalled()
    expect(openProjectParams).not.toHaveBeenCalled()
    expect(docs.getSnapshot().documents.map(doc => doc.id)).toEqual(before)
    expect(docs.properties.getSnapshot()).toMatchObject({ target: { kind: 'package', packageId: 'pkg-1' } })

    act(() => { studio.openNode('params:proj-1') })
    expect(openProjectParams).toHaveBeenCalledWith('proj-1')
    act(() => { studio.openNode('conn:proj-1:conn-1') })
    expect(openConnections).toHaveBeenCalledWith('proj-1')
    act(() => { studio.openNode('script:proj-1:scr-1') })
    expect(openScriptTab).toHaveBeenCalledWith('proj-1', { sourcePath: 'scripts/CustomerLoad/Parse', scriptName: 'Parse Rows', packageName: 'CustomerLoad' })
    act(() => { studio.openNode('pkg:loose') })
    act(() => { studio.openNode('pkg:proj-1:pkg-1') })
    expect(docs.getSnapshot().documents.flatMap(doc => doc.packageId ?? [])).toEqual(['loose', 'pkg-1'])
  })

  it.each(['cancel', 'discard', 'save'] as const)('opens a closed package for a search result only once its unsaved properties are answered for: %s', async decision => {
    let answer!: (result: unknown) => void
    const confirmClose = vi.fn((_name: string) => new Promise(resolve => { answer = resolve }))
    const studio = new SsisStudioService({ platform: 'win32', confirmClose } as unknown as ConstructorParameters<typeof SsisStudioService>[0])
    ;(studio as unknown as { publish(next: unknown): void }).publish({ ...studio.getSnapshot(), workspace: sampleWorkspace, workspaces: [sampleWorkspace] })
    const properties = { objectName: 'CustomerLoad', description: 'From the file', localeId: 1033, versionBuild: 1, protectionLevel: 'DontSaveSensitive' as const, delayValidation: false, disableEventHandlers: false, maxConcurrentExecutables: -1, propertyExpressions: [], attributes: {} }
    const edited = { ...properties, description: 'Typed in Properties' }
    const save = vi.spyOn(studio, 'savePackageProperties').mockResolvedValue({ packageName: 'CustomerLoad', properties: edited } as never)
    const docs = new SsisDocumentService({ monaco: {} as never, ssisStudio: studio })
    cleanups.push(() => { docs.dispose(); studio.dispose() })
    const Sync = () => {
      useSsisDocumentSync({ outerShellRef: useRef(null), openConnections: vi.fn(), openProjectParams: vi.fn(), openScriptTab: vi.fn(), openPackageVariables: vi.fn() })
      return null
    }
    const root = createRoot(document.createElement('div'))
    cleanups.push(() => act(() => { root.unmount() }))
    act(() => { root.render(createElement(WorkbenchProvider, { workbench: { ssisStudio: studio, ssisDocuments: docs } as unknown as Workbench, children: createElement(Sync) })) })
    const tabs = () => docs.getSnapshot().documents.filter(doc => doc.kind === 'package')
    const read = { packageName: 'CustomerLoad', properties }
    docs.properties.setDraft({
      targetKey: 'package:pkg-1', target: { kind: 'package', packageId: 'pkg-1', projectId: 'proj-1', packageName: 'CustomerLoad.dtsx' }, label: 'CustomerLoad.dtsx',
      base: read, value: { ...read, properties: edited }, dirty: true, saving: false
    })

    // The two clicks of a double click ask once, and Task Settings of a script takes the same way.
    act(() => { studio.navigateToSearchTarget({ surface: 'controlFlow', projectId: 'proj-1', packageId: 'pkg-1', nodeId: 'exec-1' }) })
    act(() => { studio.openScriptTargetSettings({ projectId: 'proj-1', packageId: 'pkg-1', targetId: 'exec-2', kind: 'scriptTask' }) })
    expect(confirmClose.mock.calls).toEqual([['CustomerLoad.dtsx']])
    expect(tabs()).toEqual([])
    expect(docs.properties.draft('package:pkg-1')?.dirty).toBe(true)

    // The file is written before a designer can read it.
    const opened = vi.spyOn(docs, 'openPackage')
    await act(async () => { answer({ ok: true, value: decision }) })
    expect(save).toHaveBeenCalledTimes(decision === 'save' ? 1 : 0)
    if (decision === 'cancel') {
      expect(tabs()).toEqual([])
      expect(docs.properties.draft('package:pkg-1')?.dirty).toBe(true)
      act(() => { studio.navigateToSearchTarget({ surface: 'controlFlow', projectId: 'proj-1', packageId: 'pkg-1' }) })
      expect(confirmClose).toHaveBeenCalledTimes(2)
      return
    }
    if (decision === 'save') {
      expect(save).toHaveBeenCalledWith(expect.objectContaining({ packageId: 'pkg-1', packageProperties: edited }))
      expect(save.mock.invocationCallOrder[0]).toBeLessThan(opened.mock.invocationCallOrder[0]!)
    }
    expect(docs.properties.draft('package:pkg-1')?.dirty ?? false).toBe(false)
    expect(studio.getSnapshot().dirtyDocuments).toEqual([])
    expect(tabs()).toEqual([expect.objectContaining({ packageId: 'pkg-1', initialSubTab: 'controlFlow', navigationRequest: expect.objectContaining({ nodeId: 'exec-2', openEditor: true }) })])
  })

  it('asks before the Delete button on a blueprint row deletes one', async () => {
    const deleteBlueprint = vi.fn(async () => ({ ok: true, value: undefined }))
    const studio = new SsisStudioService({ platform: 'win32', ssisStudio: { deleteBlueprint, onWorkspaceChanged: () => () => {}, onRecentChanged: () => () => {} } } as unknown as ConstructorParameters<typeof SsisStudioService>[0])
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); studio.dispose() })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: { ...makeMockWorkbench(), ssisStudio: studio } as unknown as Workbench,
        children: createElement(SolutionExplorerPane, makeProps({ blueprintsBySolution: { 'sln-1': [blueprint] } }))
      }))
    })
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Delete Blueprint AuditStage"]')!.click() })
    expect(studio.getSnapshot().deleteConfirmModal).toMatchObject({ kind: 'blueprint', name: 'AuditStage' })
    expect(deleteBlueprint).not.toHaveBeenCalled()
  })

  it('keeps the favorites star in one place, and drops a second click that lands on something else', () => {
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toContain('.ssis-sol-favorite:not(.is-starred) { visibility: hidden; }')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => act(() => { root.unmount() }))
    const onToggleFavorite = vi.fn(), onCloseSolution = vi.fn(), onSelectNode = vi.fn(), onOpenPackage = vi.fn()
    const render = (favorite: boolean) => act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: makeMockWorkbench(),
        children: createElement(SolutionExplorerPane, makeProps({ workspace: { ...sampleWorkspace, favorite }, onToggleFavorite, onCloseSolution, onSelectNode, onOpenPackage, onEditAppearance: vi.fn() }))
      }))
    })
    const star = () => host.querySelector<HTMLElement>('.ssis-sol-root-row button[aria-label$="Favorites"]')!
    render(false)
    const off = star()
    const place = () => [star().parentElement, [...star().parentElement!.children].indexOf(star()), star().parentElement!.children.length]
    const before = place()
    render(true)
    expect(star()).toBe(off)
    expect(place()).toEqual(before)
    expect(star().classList.contains('is-starred')).toBe(true)

    const click = (element: Element, detail: number, type = 'click') => act(() => { element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail })) })
    const close = host.querySelector('.ssis-sol-root-row button[aria-label^="Close"]')!, row = host.querySelector('[data-ssis-package-id="pkg-1"]')!
    click(star(), 1)
    onSelectNode.mockClear()
    for (const element of [close, row]) { click(element, 2); click(element, 2, 'dblclick') }
    expect([onToggleFavorite, onCloseSolution, onSelectNode, onOpenPackage].map(call => call.mock.calls.length)).toEqual([1, 0, 0, 0])
    click(row, 1); click(row, 2); click(row, 2, 'dblclick')
    expect(onOpenPackage).toHaveBeenCalledOnce()
    click(close, 1)
    expect(onCloseSolution).toHaveBeenCalledOnce()
  })

  it('keeps row buttons out of the badge row, so a name gets the width they do not use', () => {
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    const actions = /\.ssis-tree-acts \{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(actions).toContain('position: absolute')
    expect(actions).toContain('visibility: hidden')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
    act(() => {
      root.render(createElement(WorkbenchProvider, { workbench: makeMockWorkbench(), children: createElement(SolutionExplorerPane, makeProps()) }))
    })
    const unload = host.querySelector('button[aria-label="Unload DimLoad"]')
    expect(unload?.closest('.ssis-tree-acts')).not.toBeNull()
    expect(unload?.textContent).toBe('')
  })

  it('outlines Unlock in the encrypted projects notice and opens the first locked project', () => {
    const project = sampleWorkspace.projects[0]!, onUnlockProject = vi.fn()
    const workspace: SsisWorkspaceSnapshot = { ...sampleWorkspace, projects: [{ ...project, state: 'locked' }] }
    const host = document.createElement('div'), root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }) })
    act(() => root.render(createElement(WorkbenchProvider, {
      workbench: makeMockWorkbench(), children: createElement(SolutionExplorerPane, makeProps({ workspace, onUnlockProject }))
    })))
    const unlock = host.querySelector<HTMLButtonElement>('[aria-label="Encrypted projects notice"] button')!
    expect(unlock.textContent).toBe('Unlock')
    expect(unlock.matches('.ssis-inline-pill.is-outline:not(.is-accent)')).toBe(true)
    const outline = stylesheetRules().find(rule => rule.selector === '.ssis-inline-pill.is-outline')!
    expect(outline.declarations).toContainEqual({ property: 'border-color', value: 'currentColor' })
    unlock.click()
    expect(onUnlockProject).toHaveBeenCalledWith(project.id)
  })

  it('enables popouts for SSIS outer tool panes and all SSIS document tabs', () => {
    expect(isSsisPopoutPane('solutionExplorer')).toBe(true)
    expect(isSsisPopoutPane('variables')).toBe(true)
    expect(isSsisPopoutPane('search')).toBe(true)
    expect(isSsisPopoutPane('editor')).toBe(false)

    const shellSrc = readFileSync('src/renderer/src/ssis-studio/Shell.tsx', 'utf8')
    expect(shellSrc).toContain('canPopOut: pane => isSsisPopoutPane(pane)')
    expect(shellSrc).toContain('canPopOut={isSsisPopoutPane}')

    const service = new SsisDocumentService({
      monaco: {} as never,
      ssisStudio: {
        getSnapshot: () => ({ workspace: sampleWorkspace, dirtyDocuments: [] }),
        subscribe: () => () => {},
        confirmDirtyDocument: async () => true,
        registerDirtyDocument: () => () => {},
        markDocumentClean: () => {}
      } as never
    })
    cleanups.push(() => service.dispose())
    const pkgDoc = service.openPackage({ id: 'pkg-1', name: 'CustomerLoad.dtsx', projectId: 'proj-1' })
    const overviewDoc = service.openOverview('sln-1', 'Overview')
    expect(service.canPopOut(pkgDoc.id)).toBe(true)
    expect(service.canPopOut(overviewDoc.id)).toBe(true)
  })
})
