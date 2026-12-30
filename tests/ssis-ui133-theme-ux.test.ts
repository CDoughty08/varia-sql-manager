// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultSsisLayout } from '../src/shared/ssis-studio/layouts'
import type { SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { DocumentHeader } from '../src/renderer/src/kit/DocumentFrame'
import SolutionExplorerPane from '../src/renderer/src/ssis-studio/explorer/SolutionExplorerPane'
import SolutionOverviewTab from '../src/renderer/src/ssis-studio/SolutionOverviewTab'
import RunBar from '../src/renderer/src/ssis-studio/RunBar'
import DataFlowToolbox from '../src/renderer/src/ssis-studio/canvas/DataFlowToolbox'
import StartPage from '../src/renderer/src/ssis-studio/StartPage'
import { cssRules } from './fixtures/css-rules'
import { workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []

function mount(node: React.ReactElement): HTMLDivElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root: Root = createRoot(host)
  act(() => { root.render(node) })
  cleanups.push(() => {
    act(() => { root.unmount() })
    host.remove()
  })
  return host
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

const untrustedWorkspace: SsisWorkspaceSnapshot = {
  kind: 'solution',
  solutionId: 'sol-1',
  name: 'ContosoAnalytics',
  displayLocation: 'C:\\Work\\ContosoAnalytics.sln',
  format: 'sln',
  trusted: false,
  vaultAvailable: true,
  hostState: { supported: true, status: 'standby' },
  projects: [
    {
      id: 'proj-1',
      projectKey: '11111111-1111-1111-1111-111111111111',
      name: 'SalesEtl',
      relativePath: 'SalesEtl/SalesEtl.dtproj',
      deploymentModel: 'Project',
      targetServerVersion: 'SQLServer2022',
      protectionLevel: 'DontSaveSensitive',
      requiresPassword: false,
      state: 'loaded',
      startup: true,
      trusted: false,
      isExternal: false,
      vaultUnlocked: false,
      hasProjectParams: true,
      projectParamCount: 2,
      sensitiveParamCount: 0,
      packages: [{ id: 'pkg-1', name: 'LoadSales.dtsx', relativePath: 'LoadSales.dtsx', entryPoint: true, protectionLevel: 'DontSaveSensitive', executableCount: 1, hasLayoutSidecar: false }],
      connectionManagers: [],
      externalScripts: [],
      variaLayouts: []
    }
  ]
}

describe('UI-559 (#1787): Zero-shift trust controls in Overview card and no in-flow TrustBanner in Solution Explorer or EnvMatrixTab', () => {
  it('omits in-flow TrustBanner in SolutionExplorerPane and keeps tree siblings stable when trust changes', () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })

    const renderExplorer = (trusted: boolean) => createElement(
      WorkbenchProvider,
      {
        workbench: fixture as unknown as Workbench,
        children: createElement(SolutionExplorerPane, {
          workspace: { ...untrustedWorkspace, trusted },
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
          onManageVault: vi.fn()
        })
      }
    )

    act(() => { root.render(renderExplorer(false)) })
    expect(host.querySelector('.ssis-trust-banner')).toBeNull()
    const treeBefore = host.querySelector('[role="tree"]')
    expect(treeBefore).not.toBeNull()
    const siblingsBefore = [...host.querySelector('aside')!.children].map(el => el.className)

    act(() => { root.render(renderExplorer(true)) })
    expect(host.querySelector('.ssis-trust-banner')).toBeNull()
    const siblingsAfter = [...host.querySelector('aside')!.children].map(el => el.className)
    expect(siblingsAfter).toEqual(siblingsBefore)
  })

  it('places Trust Folder inside the Workspace trust KPI card in SolutionOverviewTab and removes it once trusted', () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const onTrustWorkspace = vi.fn()

    const makeStudioSnap = (ws: SsisWorkspaceSnapshot) => ({
      workspace: ws,
      workspaces: [ws],
      busy: false,
      connectionsByProject: {},
      connectionsLoading: false,
      testResults: {},
      testingConnectionIds: [] as readonly string[],
      extensions: null
    })
    let studioSnap = makeStudioSnap(untrustedWorkspace)
    const themeSnap = { active: { type: 'dark', tokens: {} } }
    const listeners = new Set<() => void>()
    const ssisStudioMock = {
      getSnapshot: () => studioSnap,
      subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } },
      activeProjectId: () => 'proj-1'
    }
    const wb = Object.create(fixture, {
      ssisStudio: { value: ssisStudioMock, enumerable: true },
      theme: {
        value: {
          getSnapshot: () => themeSnap,
          subscribe: () => () => {},
          accent: () => undefined
        },
        enumerable: true
      }
    }) as unknown as Workbench

    const host = mount(createElement(
      WorkbenchProvider,
      {
        workbench: wb,
        children: createElement(SolutionOverviewTab, {
          solutionId: 'sol-1',
          onCloseSolution: vi.fn(),
          onLoadProject: vi.fn(),
          onUnloadProject: vi.fn(),
          onOpenUnlockModal: vi.fn(),
          onSetStartupProject: vi.fn(),
          onTrustWorkspace,
          onManageVault: vi.fn(),
          onOpenProjectParams: vi.fn(),
          onOpenEnvMatrix: vi.fn(),
          onOpenConnections: vi.fn(),
          onOpenPackageVariables: vi.fn(),
          onOpenPackage: vi.fn(),
          onOpenDeployModal: vi.fn(),
          onOpenSemanticDiff: vi.fn()
        })
      }
    ))

    const trustTile = host.querySelector('[role="group"][aria-label*="Workspace trust"]')
    expect(trustTile).not.toBeNull()
    const trustBtn = [...trustTile!.querySelectorAll('button')].find(b => b.textContent?.includes('Trust folder'))!
    expect(trustBtn).not.toBeNull()
    expect(trustBtn.disabled).toBe(false)
    act(() => { trustBtn.click() })
    expect(onTrustWorkspace).toHaveBeenCalledWith({ solutionId: 'sol-1' })

    // Transition to trusted: button stays mounted (zero layout shift) and becomes disabled.
    studioSnap = makeStudioSnap({ ...untrustedWorkspace, trusted: true })
    act(() => { for (const fn of listeners) fn() })
    const trustedTile = host.querySelector('[role="group"][aria-label*="Workspace trust"]')
    const trustedBtn = [...trustedTile!.querySelectorAll('button')].find(b => b.textContent?.includes('Trust folder'))!
    expect(trustedBtn).not.toBeNull()
    expect(trustedBtn.disabled).toBe(true)
  })

  it('removes both in-flow TrustBanners from EnvMatrixTab while keeping trust guard on Apply Ready', () => {
    const src = readFileSync('src/renderer/src/ssis-studio/EnvMatrixTab.tsx', 'utf8')
    expect(src).not.toContain('TrustBanner')
    expect(src).toContain('disabled={loading || applying || !trusted || readyPlansCount === 0}')
    expect(src).toContain('Trust this folder to apply SSISDB environment changes.')
  })
})

describe('UI-560 (#1788): Column Lineage on demand, combined Data Flow toolbar, and toolbox tooltip', () => {
  it('defaults showLineagePrefRef and durable session dfShowLineagePanel to false so entering Data Flow leaves Properties in front', () => {
    const dfSrc = readFileSync('src/renderer/src/ssis-studio/canvas/DataFlowView.tsx', 'utf8')
    const sessionTypesSrc = readFileSync('src/renderer/src/ssis-studio/canvas/package-designer-session-types.ts', 'utf8')
    expect(dfSrc).toContain('useRef<boolean>(durableSession?.dfShowLineagePanel ?? false)')
    expect(dfSrc).toContain('showLineagePrefRef.current = durableSession?.dfShowLineagePanel ?? false')
    expect(dfSrc).not.toContain('durableSession?.dfShowLineagePanel ?? true')
    expect(sessionTypesSrc).toContain('dfShowLineagePanel: false,')
  })

  it('portals Data Flow actions into PackageDesignerTab sub-tab toolbar slot when toolbarHost is provided', () => {
    const pkgSrc = readFileSync('src/renderer/src/ssis-studio/canvas/PackageDesignerTab.tsx', 'utf8')
    const dfSrc = readFileSync('src/renderer/src/ssis-studio/canvas/DataFlowView.tsx', 'utf8')
    expect(pkgSrc).toContain('className="ssis-df-toolbar-slot"')
    expect(pkgSrc).toContain("toolbarHost: subTab === 'dataFlow' ? dfToolbarHost : null")
    expect(dfSrc).toContain('toolbarHost !== undefined ? (toolbarHost ? createPortal(')
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toContain('.ssis-df-toolbar-slot { display: contents; }')
  })

  it('removes clipped .ssis-toolbox-hint from DataFlowToolbox header and puts hint in tooltip', () => {
    const host = mount(createElement(DataFlowToolbox, { onInsert: vi.fn() }))
    expect(host.querySelector('.ssis-toolbox-hint')).toBeNull()
    expect(host.querySelector('.ssis-toolbox-header')?.getAttribute('title')).toContain('Drag or double-click')
  })
})

describe('UI-568 (#1796): Neutral disabled primary buttons with forced-colors and keyboard-accessible reasons', () => {
  it('defines neutral theme colors and forced-colors rules for disabled primary buttons', () => {
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    const rules = cssRules(css)

    const disabledPrimary = rules.find(r =>
      r.at.length === 0
      && r.selector.includes('.ui-button.primary:disabled')
      && r.selector.includes('button.primary:disabled')
    )
    expect(disabledPrimary).toBeDefined()
    expect(disabledPrimary?.declarations).toEqual(expect.arrayContaining([
      { property: 'background', value: 'var(--varia-button-secondaryHoverBackground)' },
      { property: 'color', value: 'var(--varia-disabledForeground)' },
      { property: 'border-color', value: 'var(--varia-button-border)' },
      { property: 'opacity', value: '1' }
    ]))

    const forcedDisabledPrimary = rules.find(r =>
      r.at.includes('@media (forced-colors: active)')
      && r.selector.includes('.ui-button.primary:disabled')
      && r.selector.includes('button.primary:disabled')
    )
    expect(forcedDisabledPrimary).toBeDefined()
    expect(forcedDisabledPrimary?.declarations).toEqual(expect.arrayContaining([
      { property: 'background', value: 'ButtonFace' },
      { property: 'color', value: 'GrayText' },
      { property: 'border-color', value: 'GrayText' },
      { property: 'forced-color-adjust', value: 'none' }
    ]))
  })

  it('wires ConnectDialog missing-login reason to visible note, useId() aria-describedby, and button titles', () => {
    const src = readFileSync('src/renderer/src/ConnectDialog.tsx', 'utf8')
    expect(src).toContain('Enter a login name to connect.')
    expect(src).toContain('const unavailableReasonId = useId()')
    expect(src).toContain('id={unavailableReasonId}')
    expect(src).toContain('title={connectUnavailableReason || undefined}')
  })

  it('links disabled Run Package and disabled DocumentFrame VerbButton to keyboard-accessible descriptions with unique ids', () => {
    const runHost = mount(createElement(RunBar, {
      status: 'idle',
      selectedCount: 0,
      pauseAtStart: false,
      outputOpen: false,
      activeDockTab: 'output',
      errorCount: 0,
      warningCount: 0,
      disabledReason: 'This workspace is in Restricted Mode. Trust the workspace folder before running packages locally.',
      onRunPackage: vi.fn(),
      onRunSelected: vi.fn(),
      onTogglePauseAtStart: vi.fn(),
      onStop: vi.fn(),
      onToggleOutput: vi.fn()
    }))
    const runBtn = runHost.querySelector<HTMLButtonElement>('.ssis-run-package')!
    expect(runBtn.disabled).toBe(true)
    const runDescId = runBtn.getAttribute('aria-describedby')
    expect(runDescId).toBeTruthy()
    expect(runHost.querySelector(`[id="${runDescId}"]`)?.textContent).toContain('Restricted Mode')

    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const headerHost = mount(createElement(
      WorkbenchProvider,
      {
        workbench: fixture as unknown as Workbench,
        children: createElement(DocumentHeader, {
          id: 'db-props-test',
          title: 'SalesDb',
          verbs: [{
            key: 'apply',
            label: 'Apply',
            emphasis: 'primary',
            disabled: true,
            title: 'Apply\nNo changes to apply',
            reason: 'No changes to apply',
            run: vi.fn()
          }]
        })
      }
    ))
    const applyBtn = headerHost.querySelector<HTMLButtonElement>('button.document-verb.primary')!
    expect(applyBtn.disabled).toBe(true)
    const applyDescId = applyBtn.getAttribute('aria-describedby')
    expect(applyDescId).toBeTruthy()
    expect(headerHost.querySelector(`[id="${applyDescId}"]`)?.textContent).toBe('No changes to apply')
  })
})

describe('UI-569 (#1797): Defer empty Properties pane and deduplicate empty Solution Explorer CTAs', () => {
  it('omits Properties in default empty SSIS layout, guards Shell auto-reveal on layoutLoaded & width, and includes Properties when includeProperties is true at >= 860px', () => {
    expect(Object.keys(defaultSsisLayout(1440, 900).panels).sort()).toEqual(['editor', 'solutionExplorer'])
    expect(Object.keys(defaultSsisLayout(1440, 900, { includeProperties: true }).panels).sort()).toEqual(['editor', 'properties', 'solutionExplorer'])
    expect(Object.keys(defaultSsisLayout(800, 600, { includeProperties: true }).panels).sort()).toEqual(['editor', 'solutionExplorer'])
    const shellSrc = readFileSync('src/renderer/src/ssis-studio/Shell.tsx', 'utf8')
    expect(shellSrc).toContain('if (!layoutLoaded || !active || !hasOpenWorkspace || !propertiesDeferredRef.current || hasSavedLayoutRef.current) return')
    expect(shellSrc).toContain('if (!handle || !api || api.width <= 0) return')
  })

  it('replaces duplicate empty Solution Explorer CTAs with a concise prompt while keeping StartPage CTAs', () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const emptyWorkspace: SsisWorkspaceSnapshot = {
      kind: 'none',
      name: '',
      displayLocation: '',
      trusted: false,
      vaultAvailable: true,
      hostState: { supported: true, status: 'standby' },
      projects: []
    }

    const explorerHost = mount(createElement(
      WorkbenchProvider,
      {
        workbench: fixture as unknown as Workbench,
        children: createElement(SolutionExplorerPane, {
          workspace: emptyWorkspace,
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
          onManageVault: vi.fn()
        })
      }
    ))

    expect(explorerHost.querySelectorAll('.ssis-empty-action')).toHaveLength(0)
    expect(explorerHost.textContent).toContain('Use the Start Page or toolbar above')
    expect(explorerHost.textContent).not.toContain('No recent solutions or projects.')

    // Start Page keeps Open, Create, and Import primary/secondary CTAs.
    const startHost = mount(createElement(StartPage, {
      platform: 'win32',
      recentEntries: [],
      onOpenSolution: vi.fn(),
      onNewProject: vi.fn(),
      onImportSsisdb: vi.fn()
    }))
    expect(startHost.textContent).toContain('Open Solution / Project')
    expect(startHost.textContent).toContain('New SSIS Project')
    expect(startHost.textContent).toContain('Import from SSISDB')
  })
})
