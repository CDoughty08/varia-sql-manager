// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'
import { isSsisPopoutPane } from '../src/shared/ssis-studio/layouts'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import SolutionExplorerPane, { type SolutionExplorerProps } from '../src/renderer/src/ssis-studio/explorer/SolutionExplorerPane'
import { SsisDocumentService } from '../src/renderer/src/ssis-studio/SsisDocumentService'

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

function makeProps(overrides: Partial<SolutionExplorerProps> = {}): SolutionExplorerProps {
  return {
    platform: 'win32',
    workspace: sampleWorkspace,
    recent: [],
    vault: { available: true, entries: [] },
    filter: '',
    selectedNodeKey: null,
    busy: false,
    error: '',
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
    onDismissError: vi.fn(),
    onOpenPackage: vi.fn(),
    onOpenScript: vi.fn(),
    onDeploy: vi.fn(),
    onCompareGitDiff: vi.fn(),
    ...overrides
  }
}

function makeMockWorkbench(): Workbench {
  const emptyListeners = () => () => {}
  const emptyObj = {}
  const studioSnap = { sharedScripts: [], blueprints: [], folderToggleRequest: null }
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
    expect(footer?.textContent).toContain('Varia.SsisHost · Standby')
    expect(footer?.textContent).toContain('v16.0')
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
