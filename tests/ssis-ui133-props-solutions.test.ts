// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isIconId } from '../src/shared/icons'
import type { SsisConnectionManagerView } from '../src/shared/ssis-studio/connections'
import type { SsisProjectSummary, SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'
import { SsisWorkspaceRegistry, SsisPathViolationError } from '../src/main/ssis-workspace-registry'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { SsisPaneService } from '../src/renderer/src/services/panes'
import ConnectionManagerEditor from '../src/renderer/src/ssis-studio/ConnectionManagerEditor'
import ConnectionManagersTab from '../src/renderer/src/ssis-studio/ConnectionManagersTab'
import ConnectionManagersTray from '../src/renderer/src/ssis-studio/ConnectionManagersTray'
import DeployModal from '../src/renderer/src/ssis-studio/DeployModal'
import EnvMatrixTab from '../src/renderer/src/ssis-studio/EnvMatrixTab'
import NewProjectModal from '../src/renderer/src/ssis-studio/NewProjectModal'
import PluginManagerModal from '../src/renderer/src/ssis-studio/PluginManagerModal'
import ProjectParamsTab from '../src/renderer/src/ssis-studio/ProjectParamsTab'
import RemoteHostsModal from '../src/renderer/src/ssis-studio/RemoteHostsModal'
import SemanticDiffView from '../src/renderer/src/ssis-studio/SemanticDiffView'
import SolutionOverviewTab from '../src/renderer/src/ssis-studio/SolutionOverviewTab'
import SsisSearchDock from '../src/renderer/src/ssis-studio/SsisSearchDock'
import TrustBanner from '../src/renderer/src/ssis-studio/TrustBanner'
import VaultModal from '../src/renderer/src/ssis-studio/VaultModal'
import { ssisStudioContribution } from '../src/renderer/src/contributions/ssis-studio'
import { solutionIcon } from '../src/renderer/src/ssis-studio/solution-icon'
import { SsisSearchPane, SsisVariablesPane } from '../src/renderer/src/ssis-studio/SsisOuterPanes'
import { SolutionStatus } from '../src/renderer/src/App'
import SolutionTree from '../src/renderer/src/ssis-studio/explorer/SolutionTree'
import { ColumnLineageStore, type ColumnLineageBinding } from '../src/renderer/src/ssis-studio/properties/column-lineage-store'
import { SsisPropertiesStore, type SsisLivePropertySource } from '../src/renderer/src/ssis-studio/properties/properties-store'
import SsisColumnLineagePane from '../src/renderer/src/ssis-studio/properties/SsisColumnLineagePane'
import SsisPropertiesPane from '../src/renderer/src/ssis-studio/properties/SsisPropertiesPane'
import { emptySsisWorkspace, initialSsisStudioSnapshot } from '../src/renderer/src/ssis-studio/services/types'
import { editedConnectionRowKey, solutionDisplayName } from '../src/renderer/src/ssis-studio/services/workspace-collection'
import { createSsisTabAdapter } from '../src/renderer/src/ssis-studio/SsisDocumentPanels'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const stylesCss = readFileSync(join(process.cwd(), 'src/renderer/src/styles.css'), 'utf8')
const propertiesCss = readFileSync(join(process.cwd(), 'src/renderer/src/ssis-studio/properties/ssis-properties.css'), 'utf8')

const mounted: Array<{ root: ReturnType<typeof createRoot>; host: HTMLElement }> = []
function mount(node: React.ReactElement): HTMLElement {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  act(() => { root.render(node) })
  mounted.push({ root, host })
  return host
}

afterEach(() => {
  while (mounted.length > 0) {
    const item = mounted.pop()!
    act(() => { item.root.unmount() })
    item.host.remove()
  }
})

const store = <T,>(value: T) => ({ subscribe: () => () => {}, getSnapshot: () => value })

function makeProject(overrides: Partial<SsisProjectSummary> = {}): SsisProjectSummary {
  return {
    id: 'proj-1',
    name: 'SalesEtl',
    projectKey: 'GUID-1',
    relativePath: 'SalesEtl/SalesEtl.dtproj',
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
    packages: [{
      id: 'pkg-1',
      name: 'LoadSales.dtsx',
      relativePath: 'SalesEtl/LoadSales.dtsx',
      entryPoint: true,
      protectionLevel: 'DontSaveSensitive',
      executableCount: 2,
      hasLayoutSidecar: false
    }],
    connectionManagers: [{
      id: 'cm-summary-1',
      name: 'WarehouseDb',
      relativePath: 'SalesEtl/WarehouseDb.conmgr',
      creationName: 'OLEDB',
      hasSensitive: true
    }],
    externalScripts: [],
    variaLayouts: [],
    ...overrides
  }
}

function makeWorkspace(overrides: Partial<SsisWorkspaceSnapshot> = {}): SsisWorkspaceSnapshot {
  return {
    ...emptySsisWorkspace('win32'),
    kind: 'solution',
    solutionId: 'sol-1',
    name: 'ContosoEtl',
    displayLocation: 'copy-a\\ContosoEtl.sln',
    trusted: true,
    projects: [makeProject()],
    ...overrides
  }
}

function makeConnection(overrides: Partial<SsisConnectionManagerView> = {}): SsisConnectionManagerView {
  return {
    id: 'cm-1',
    dtsId: '{CM-1}',
    projectId: 'proj-1',
    projectName: 'SalesEtl',
    name: 'WarehouseDb',
    scope: 'project',
    relativePath: 'SalesEtl/WarehouseDb.conmgr',
    creationName: 'OLEDB',
    kind: 'oledb',
    sanitizedConnectionString: 'Data Source=sql-dev;Initial Catalog=DW;Provider=MSOLEDBSQL.1;',
    parsedFields: { server: 'sql-dev', database: 'DW', provider: 'MSOLEDBSQL.1' },
    propertyExpressions: [],
    hasPassword: true,
    secretSlotOwnerId: 'cm-1',
    retainSameConnection: false,
    delayValidation: false,
    isSqlServerTarget: true,
    ...overrides
  }
}

describe('Batch 12: SSIS Studio properties, variables, parameters, solutions, search & shared controls', () => {
  it('UI-166: SolutionTree marks projects, connections, and closed packages with dirty Properties drafts even after selection changes', () => {
    const project = makeProject()
    const workspace = makeWorkspace({ projects: [project] })
    const properties = new SsisPropertiesStore()
    const workbench = {
      ssisStudio: store({ ...initialSsisStudioSnapshot(), workspace, workspaces: [workspace] }),
      ssisDocuments: { properties },
      menuTargets: { register: () => {} },
      menus: { menuFor: store(null), register: () => ({ dispose: () => {} }) }
    }

    const host = mount(createElement(WorkbenchProvider, {
      workbench: workbench as never,
      children: createElement(SolutionTree, {
        workspace,
        workspaces: [workspace],
        filter: '',
        selectedNodeKey: 'project:proj-1',
        busy: false,
        collapseSeq: 0,
        onSelectNode: vi.fn(),
        onLoadProject: vi.fn(),
        onUnloadProject: vi.fn(),
        onUnlockProject: vi.fn(),
        onTrustWorkspace: vi.fn()
      })
    }))

    // Expand Connection Managers folder so the connection row is visible too.
    const connFolder = host.querySelector<HTMLElement>('[data-ssis-node-key="folder:proj-1:connections"]')!
    act(() => { connFolder.click() })

    expect(host.querySelectorAll('.dirty-dot')).toHaveLength(0)

    act(() => {
      properties.setDraft({
        targetKey: 'project:proj-1',
        target: { kind: 'project', projectId: 'proj-1', projectName: 'SalesEtl' },
        label: 'SalesEtl.dtproj',
        base: { name: 'SalesEtl' },
        value: { name: 'SalesEtl', description: 'Edited' },
        dirty: true,
        saving: false
      })
      properties.setDraft({
        targetKey: 'conn:proj-1:cm-live-id',
        target: { kind: 'connection', projectId: 'proj-1', connectionId: 'cm-live-id', connectionName: 'WarehouseDb' },
        label: 'WarehouseDb.conmgr',
        base: makeConnection({ id: 'cm-live-id' }),
        value: makeConnection({ id: 'cm-live-id', delayValidation: true }),
        dirty: true,
        saving: false
      })
      properties.setDraft({
        targetKey: 'package:pkg-1',
        target: { kind: 'package', projectId: 'proj-1', packageId: 'pkg-1', packageName: 'LoadSales.dtsx' },
        label: 'LoadSales.dtsx',
        base: { packageName: 'LoadSales.dtsx' },
        value: { packageName: 'LoadSales.dtsx' },
        dirty: true,
        saving: false
      })
    })

    expect(host.querySelector('[data-ssis-node-key="project:proj-1"] .dirty-dot')).not.toBeNull()
    expect(host.querySelector('[data-ssis-node-key="conn:proj-1:cm-summary-1"] .dirty-dot')).not.toBeNull()
    expect(host.querySelector('[data-ssis-node-key="pkg:proj-1:pkg-1"] .dirty-dot')).not.toBeNull()

    act(() => { properties.revertDraft('project:proj-1', { silent: true }) })
    expect(host.querySelector('[data-ssis-node-key="project:proj-1"] .dirty-dot')).toBeNull()
    expect(host.querySelector('[data-ssis-node-key="pkg:proj-1:pkg-1"] .dirty-dot')).not.toBeNull()

    // A collapsed parent says that something hidden under it is unsaved, the nearest shown one only; an open one does not repeat it.
    const inside = () => [...host.querySelectorAll('[aria-label="Contains unsaved changes"]')].map(dot => dot.closest('[data-ssis-node-key]')!.getAttribute('data-ssis-node-key'))
    const press = (key: string) => act(() => { host.querySelector<HTMLElement>(`[data-ssis-node-key="${key}"]`)!.click() })
    expect(inside()).toEqual([])
    press('folder:proj-1:connections')
    expect(inside()).toEqual(['folder:proj-1:connections'])
    press('folder:proj-1:packages')
    expect(inside()).toEqual(['folder:proj-1:connections', 'folder:proj-1:packages'])
    press('project:proj-1')
    expect(inside()).toEqual(['project:proj-1'])
    press('solution:sol-1')
    expect(inside()).toEqual(['solution:sol-1'])
    act(() => { properties.revertDraft('conn:proj-1:cm-live-id', { silent: true }); properties.revertDraft('package:pkg-1', { silent: true }) })
    expect(inside()).toEqual([])

    // Forced-colors selected rows keep .dirty-dot visible in HighlightText rather than clearing its background
    expect(stylesCss).toMatch(/:not\([^)]*\.dirty-dot[^)]*\)\s*\{\s*color:\s*HighlightText !important;\s*background-color:\s*transparent !important;/)
    expect(stylesCss).toMatch(/&\s*\.inspector-tab-dot[^}]*&\s*\.dirty-dot\s*\{\s*background:\s*HighlightText;\s*\}/)
  })

  it('UI-185 & UI-215: ProjectParamsTab focuses secret input and returns focus on Escape/Cancel/Set, widens & scrolls override preview with full tooltip', async () => {
    const loadParams = vi.fn().mockResolvedValue({
      projectId: 'proj-1',
      projectName: 'SalesEtl',
      protectionLevel: 'EncryptSensitiveWithPassword',
      locked: false,
      parameters: [
        { id: 'p1', name: 'BatchName', dataType: 18, value: 'Nightly', sensitive: false, required: true, description: '', hasValue: true },
        { id: 'p2', name: 'ApiKey', dataType: 18, value: null, sensitive: true, required: true, description: '', hasValue: false }
      ]
    })
    const setSecret = vi.fn().mockResolvedValue(true)

    const host = mount(createElement(ProjectParamsTab, {
      projectId: 'proj-1',
      projectName: 'SalesEtl',
      loadParams,
      saveParams: vi.fn(),
      setSecret
    }))

    await act(async () => { await Promise.resolve(); await Promise.resolve() })

    // UI-185: click Set Secret -> password field gets focus; Escape -> returns focus to Set Secret button
    const secretBtn = () => [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Set Secret' || b.textContent === 'Replace')!
    act(() => { secretBtn().click() })
    const pwdInput = host.querySelector<HTMLInputElement>('input[type="password"]')!
    expect(document.activeElement).toBe(pwdInput)

    act(() => { pwdInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(host.querySelector('input[type="password"]')).toBeNull()
    expect(document.activeElement).toBe(secretBtn())

    // Escape while focus is on Cancel (or Set) also closes the editor and returns focus to the trigger button
    act(() => { secretBtn().click() })
    const cancelForEsc = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Cancel')!
    act(() => { cancelForEsc.focus() })
    expect(document.activeElement).toBe(cancelForEsc)
    act(() => { cancelForEsc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(host.querySelector('input[type="password"]')).toBeNull()
    expect(document.activeElement).toBe(secretBtn())

    // Cancel returns focus to trigger button too
    act(() => { secretBtn().click() })
    const cancelBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Cancel')!
    act(() => { cancelBtn.click() })
    expect(document.activeElement).toBe(secretBtn())

    // A refused value keeps the field open and the keyboard in it.
    act(() => { secretBtn().click() })
    const refused = host.querySelector<HTMLInputElement>('input[type="password"]')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(refused, 'top-secret')
      refused.dispatchEvent(new Event('input', { bubbles: true }))
    })
    setSecret.mockRejectedValueOnce(new Error('The backend stopped.'))
    await act(async () => {
      refused.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      // Chromium takes the focus from a control that becomes disabled.
      refused.blur()
      for (let i = 0; i < 6; i++) await Promise.resolve()
    })
    expect(setSecret).toHaveBeenCalledTimes(1)
    expect(refused.disabled).toBe(false)
    expect(document.activeElement).toBe(refused)
    act(() => { [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Cancel')!.click() })
    setSecret.mockClear()

    // Set stages secret and returns focus to Replace button
    act(() => { secretBtn().click() })
    const pwdInput2 = host.querySelector<HTMLInputElement>('input[type="password"]')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pwdInput2, 'top-secret')
      pwdInput2.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const setBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Set')!
    await act(async () => { setBtn.click(); await Promise.resolve(); await Promise.resolve() })
    expect(setSecret).toHaveBeenCalled()
    expect(document.activeElement).toBe(secretBtn())
    expect(secretBtn().textContent).toBe('Replace')

    // UI-215: preview mode adds has-env-preview, scrolls header into view, and puts full value in tooltip
    const table = host.querySelector('table.ssis-params-grid')!
    expect(table.classList.contains('has-env-preview')).toBe(false)
    const overrideTh = [...table.querySelectorAll('thead th')].find(th => th.textContent === 'SSISDB Override Preview')!
    const scrollSpy = vi.fn()
    overrideTh.scrollIntoView = scrollSpy

    const presetSelect = host.querySelector<HTMLSelectElement>('select[aria-label="SSISDB Environment Override Preview"]')!
    act(() => {
      presetSelect.value = 'simulated'
      presetSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(table.classList.contains('has-env-preview')).toBe(true)
    expect(scrollSpy).toHaveBeenCalled()
    const pills = [...host.querySelectorAll<HTMLElement>('.ssis-env-override-val')]
    expect(pills.map(p => p.title)).toEqual(['Env::BatchName', '[SSISDB Sensitive EnvVar]'])
    expect(stylesCss).toContain('.ssis-params-grid.has-env-preview .ssis-col-param-override { width: 220px; }')
  })

  it('UI-215: brings the override column into view for an environment that was pinned before the tab opened, once there are rows', async () => {
    const scrolled = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {})
    try {
      let answer!: (value: unknown) => void
      mount(createElement(ProjectParamsTab, {
        projectId: 'proj-1',
        projectName: 'SalesEtl',
        ssisdbEnvName: 'Prod',
        ssisdbOverrides: { BatchName: 'Weekly' },
        loadParams: () => new Promise(resolve => { answer = resolve as typeof answer }),
        saveParams: vi.fn(),
        setSecret: vi.fn()
      } as never))
      expect(scrolled).not.toHaveBeenCalled()
      await act(async () => {
        answer({ projectId: 'proj-1', projectName: 'SalesEtl', protectionLevel: 'DontSaveSensitive', locked: false, parameters: [{ id: 'p1', name: 'BatchName', dataType: 18, value: 'Nightly', sensitive: false, required: true, description: '', hasValue: true }] })
        for (let i = 0; i < 6; i++) await Promise.resolve()
      })
      expect(scrolled).toHaveBeenCalledTimes(1)
      expect((scrolled.mock.contexts[0] as HTMLElement).textContent).toBe('SSISDB Override Preview')
    } finally { scrolled.mockRestore() }
  })

  it('UI-200 & UI-302 & UI-330: ConnectionManagersTray & Tab keep fx button whole, move lock beside name, use beaker for Test All, and label card bridge button SQL Workbench', () => {
    const conn = makeConnection({ hasPassword: true, propertyExpressions: [] })
    const trayHost = mount(createElement(ConnectionManagersTray, {
      connections: [conn],
      testResults: {},
      testingIds: new Set<string>(),
      trusted: true,
      loading: false,
      onOpenStudioTab: vi.fn(),
      onNewConnection: vi.fn(),
      onEditConnection: vi.fn(),
      onTestConnection: vi.fn(),
      onTestAll: vi.fn(),
      onOpenExpression: vi.fn(),
      onOpenInSqlWorkbench: vi.fn(),
      onInspectConnection: vi.fn()
    }))

    // Lock is in tile-top beside name, not in tile-foot
    expect(trayHost.querySelector('.ssis-conn-tile-top .ssis-cm-secret-badge')).not.toBeNull()
    expect(trayHost.querySelector('.ssis-conn-tile-foot .ssis-cm-secret-badge')).toBeNull()
    // Empty fx chip is an icon-only button with tooltip & accessible label
    const fxBtn = trayHost.querySelector<HTMLButtonElement>('.ssis-conn-tile-foot .ssis-fx-chip.is-empty')!
    expect(fxBtn.textContent?.trim()).toBe('')
    expect(fxBtn.title).toContain('expression')
    expect(fxBtn.getAttribute('aria-label')).toContain('WarehouseDb')
    // Test All uses beaker icon
    const trayTestAll = [...trayHost.querySelectorAll('button')].find(b => b.textContent?.includes('Test All'))!
    expect(trayTestAll.querySelector('[data-icon="beaker"]')).not.toBeNull()
    // CSS protects fx chip minimum width
    expect(stylesCss).toContain('.ssis-conn-tile-foot > .ssis-fx-chip { flex: 0 1 auto; min-width: 24px;')

    const tabHost = mount(createElement(ConnectionManagersTab, {
      project: makeProject(),
      connections: [conn],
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
    const tabTestAll = [...tabHost.querySelectorAll('button')].find(b => b.textContent?.includes('Test All'))!
    expect(tabTestAll.querySelector('[data-icon="beaker"]')).not.toBeNull()
    const bridge = tabHost.querySelector<HTMLButtonElement>('.ssis-workbench-bridge-btn')!
    expect(bridge.textContent?.trim()).toBe('SQL Workbench')
    expect(bridge.title).toBe('Open WarehouseDb in SQL Workbench')
  })

  it('UI-218 & UI-308: EnvMatrixTab uses container-responsive toolbar, sticky overflow, and shared EmptyState with Connect action', () => {
    const execute = vi.fn()
    const host = mount(createElement(WorkbenchProvider, { workbench: { commands: { execute } } as never, children: createElement(EnvMatrixTab, {
      projectId: 'proj-1',
      projectName: 'SalesEtl',
      trusted: true,
      connections: [],
      onLoadMatrix: vi.fn(),
      onGenerateSyncScript: vi.fn(),
      onApplySync: vi.fn(),
      onOpenSqlScript: vi.fn(),
      onTrustWorkspace: vi.fn(),
      onPinEnvPreview: vi.fn()
    }) }))

    expect(host.querySelector('.ssis-env-add-label')).not.toBeNull()
    expect(host.querySelector('.ssis-env-count-pill')).not.toBeNull()
    expect(host.querySelector('.empty-state')).not.toBeNull()
    const connectBtn = [...host.querySelectorAll<HTMLButtonElement>('.empty-state button')].find(b => b.textContent?.includes('Connect'))!
    expect(connectBtn.classList.contains('primary')).toBe(true)
    act(() => { connectBtn.click() })
    expect(execute.mock.calls).toEqual([['connection.connect', undefined, 'toolbar']])

    expect(stylesCss).toContain('.ssis-env-matrix-tab { container: ssis-env-matrix / inline-size;')
    expect(stylesCss).toContain('@container ssis-env-matrix (max-width: 560px)')
    expect(stylesCss).toContain('.ssis-env-matrix-tab > .ssis-studio-toolbar > .ssis-toolbar-overflow { position: sticky; right: 0;')
    expect(stylesCss).toContain('.ssis-env-matrix-tab > .ssis-studio-toolbar > .ssis-toolbar-overflow:empty { display: none; }')
  })

  it('UI-166: marks the connection that was read, not one the edit gives its name to, and the package of a connection inside one', () => {
    const connectionManagers = [
      { id: 'row-a', name: 'Alpha', relativePath: 'SalesEtl/Alpha.conmgr', creationName: 'OLEDB', hasSensitive: false },
      { id: 'row-b', name: 'Beta', relativePath: 'SalesEtl/Beta.conmgr', creationName: 'OLEDB', hasSensitive: false }
    ]
    const project = { id: 'proj-1', connectionManagers }
    const read = (over: Partial<SsisConnectionManagerView>) => makeConnection({ id: 'live', ...over })
    // The file goes before the name, also where another row comes first in the list, and the path's separators do not matter.
    expect(editedConnectionRowKey(project, { connectionId: 'live' }, read({ name: 'Alpha', relativePath: 'SalesEtl\\Beta.conmgr' }))).toBe('conn:proj-1:row-b')
    expect(editedConnectionRowKey(project, { connectionId: 'row-b' }, read({ name: 'Alpha', relativePath: 'SalesEtl/Alpha.conmgr' }))).toBe('conn:proj-1:row-b')
    expect(editedConnectionRowKey(project, { connectionId: 'live' }, read({ name: 'beta', relativePath: undefined }))).toBe('conn:proj-1:row-b')
    expect(editedConnectionRowKey(project, { connectionId: 'live' }, read({ name: 'Gone', relativePath: undefined }))).toBeUndefined()
    // A package connection may share a project connection's name.
    expect(editedConnectionRowKey(project, { connectionId: 'live', packageId: 'pkg-1' }, read({ scope: 'package', name: 'Alpha', relativePath: undefined }))).toBe('package:pkg-1')
    expect(editedConnectionRowKey(undefined, { connectionId: 'live' }, read({ scope: 'package', packageId: 'pkg-1' }))).toBe('package:pkg-1')

    // Alpha is being renamed to Beta: only Alpha's row has the dot.
    const properties = new SsisPropertiesStore()
    const workspace = makeWorkspace({ projects: [makeProject({ connectionManagers })] })
    const host = mount(createElement(WorkbenchProvider, {
      workbench: {
        ssisStudio: store({ ...initialSsisStudioSnapshot(), workspace, workspaces: [workspace] }),
        ssisDocuments: { properties }, menuTargets: { register: () => {} }, menus: { menuFor: store(null), register: () => ({ dispose: () => {} }) }
      } as never,
      children: createElement(SolutionTree, {
        workspace, workspaces: [workspace], filter: '', selectedNodeKey: null, busy: false, collapseSeq: 0,
        onSelectNode: vi.fn(), onLoadProject: vi.fn(), onUnloadProject: vi.fn(), onUnlockProject: vi.fn(), onTrustWorkspace: vi.fn()
      })
    }))
    act(() => { host.querySelector<HTMLElement>('[data-ssis-node-key="folder:proj-1:connections"]')!.click() })
    const base = read({ name: 'Alpha', relativePath: undefined })
    act(() => {
      properties.setDraft({
        targetKey: 'conn:proj-1:live', target: { kind: 'connection', projectId: 'proj-1', connectionId: 'live', connectionName: 'Alpha' },
        label: 'Alpha', base, value: { ...base, name: 'Beta' }, dirty: true, saving: false
      })
    })
    expect([...host.querySelectorAll('.dirty-dot')].map(dot => dot.closest('[data-ssis-node-key]')!.getAttribute('data-ssis-node-key'))).toEqual(['conn:proj-1:row-a'])
  })

  it('UI-231, UI-301, UI-302 & UI-305: Properties and Column Lineage share header rules, avoid duplicate titles/close when tabbed, show header when alone, and keep toolbox/project icons consistent', () => {
    expect(isIconId('ssis-project')).toBe(true)
    expect(propertiesCss).toMatch(/\.ssis-props-header-lines\s*\{[^}]*flex-direction:\s*row/)

    const properties = new SsisPropertiesStore()
    const columnLineage = new ColumnLineageStore()
    const ssisPanes = new SsisPaneService()
    const workspace = makeWorkspace()
    const closeProps = vi.fn()
    const closeLineage = vi.fn()

    const liveSource: SsisLivePropertySource = {
      key: 'pkg:pkg-1',
      packageId: 'pkg-1',
      packageName: 'LoadSales.dtsx',
      projectId: 'proj-1',
      revision: () => 1,
      subscribe: () => () => {},
      describe: () => [],
      labelOf: () => 'Run SQL',
      apply: () => false,
      applyExpression: () => false,
      supportsCustomAttributes: () => false,
      objects: () => [{
        key: 'exec:pkg-1:exec-1',
        target: { kind: 'executable', projectId: 'proj-1', packageId: 'pkg-1', executableId: 'exec-1', executableName: 'Run SQL' },
        label: 'Run SQL',
        kindLabel: 'Execute SQL Task',
        icon: 'database',
        depth: 1
      }],
      isDirty: () => false,
      save: async () => true
    }
    properties.registerLiveSource(liveSource)
    properties.select({ kind: 'project', projectId: 'proj-1', projectName: 'SalesEtl' })

    const workbench = {
      keybindings: { subscribe: () => () => {}, getRevision: () => 0, lookup: () => undefined, lookupWorkbench: () => undefined },
      ssisStudio: { ...store({ ...initialSsisStudioSnapshot(), workspace, workspaces: [workspace] }), setActivePanel: vi.fn(), activeProjectId: () => 'proj-1', getProjectProperties: () => new Promise(() => {}) },
      ssisDocuments: { ...store({ documents: [], activeId: '', busy: false }), properties, columnLineage },
      ssisEditorGroups: store({ groups: [], activeGroup: '' }),
      ssisPanes,
      panes: { location: () => 'grid' },
      menuTargets: { register: () => {} },
      menus: { menuFor: store(null), register: () => ({ dispose: () => {} }) },
      notifications: { notify: vi.fn() }
    }

    const host = mount(createElement(WorkbenchProvider, {
      workbench: workbench as never,
      children: [
        createElement(SsisPropertiesPane, { key: 'p', onRequestClose: closeProps }),
        createElement(SsisColumnLineagePane, { key: 'l', onRequestClose: closeLineage })
      ]
    }))

    // Alone in their docks: both Properties and empty Column Lineage render their pane-header, close button, and menu button
    expect(host.querySelector('.ssis-properties-pane .pane-header')).not.toBeNull()
    expect(host.querySelector('.ssis-properties-pane [aria-label="Close Properties"]')).not.toBeNull()
    expect(host.querySelector('.ssis-column-lineage-pane .pane-header')).not.toBeNull()
    expect(host.querySelector('.ssis-column-lineage-pane .pane-title')?.textContent).toBe('Column Lineage')
    expect(host.querySelector('.ssis-column-lineage-pane [aria-label="Close Column Lineage"]')).not.toBeNull()
    expect(host.querySelector('.ssis-column-lineage-pane .pane-menu')).not.toBeNull()
    // Project icon in Properties uses ssis-project
    expect(host.querySelector('.ssis-props-picker-icon [data-icon="ssis-project"]')).not.toBeNull()

    // Selecting an Execute SQL Task picks its toolbox icon ('database')
    act(() => {
      properties.select({ kind: 'executable', projectId: 'proj-1', packageId: 'pkg-1', executableId: 'exec-1', executableName: 'Run SQL' })
    })
    expect(host.querySelector('.ssis-props-picker-icon [data-icon="database"]')).not.toBeNull()

    // When tabbed together: neither duplicates title/close, Pin & menu move to picker row, Column Lineage keeps its menu button
    act(() => {
      columnLineage.bind({
        ownerKey: 'k',
        packageId: 'pkg-1',
        components: [],
        tracesByLineageId: {},
        diagnostics: [],
        activeLineageId: null,
        selectedComponentId: null,
        onSelectLineage: vi.fn(),
        onFocusComponent: vi.fn()
      } as unknown as ColumnLineageBinding)
      ssisPanes.setOuterTabs({
        solutionExplorer: false,
        editor: false,
        variables: false,
        search: false,
        properties: true,
        columnLineage: true
      })
    })
    expect(host.querySelector('.ssis-properties-pane .pane-header')).toBeNull()
    expect(host.querySelector('.ssis-properties-pane [aria-label="Close Properties"]')).toBeNull()
    expect(host.querySelector('.ssis-props-picker [aria-label="Pin Properties target"]')).not.toBeNull()
    expect(host.querySelector('.ssis-props-picker .pane-menu')).not.toBeNull()
    // Tabbed Properties still shows PanePackageName inline in the fixed-height picker when its package is not in front
    expect(host.querySelector('.ssis-props-picker .ssis-pane-package')?.textContent).toBe('LoadSales.dtsx')
    // It names it in room of its own, kept while there is no name to show, so the object list is as wide whichever tab is in front.
    expect(host.querySelector<HTMLElement>('.ssis-props-picker-package .ssis-pane-package')?.title).toBe('LoadSales.dtsx')
    act(() => { properties.select({ kind: 'package', projectId: 'proj-1', packageId: 'pkg-1', packageName: 'LoadSales.dtsx' }) })
    expect(host.querySelector('.ssis-props-picker-package')).not.toBeNull()
    expect(host.querySelector('.ssis-properties-pane .ssis-pane-package')).toBeNull()
    expect(propertiesCss).toMatch(/\.ssis-props-picker-package \{\s*flex: none;\s*width: 16px;/)
    expect(host.querySelector('.ssis-column-lineage-pane .pane-header')).toBeNull()
    expect(host.querySelector('.ssis-column-lineage-pane [aria-label="Close Column Lineage"]')).toBeNull()
    expect(host.querySelector('.ssis-lineage-tab-bar .pane-menu')).not.toBeNull()
    // Tabbed Column Lineage bar is tall enough (--varia-bar) for its 26px PaneMenuButton
    expect(propertiesCss).toMatch(/\.ssis-lineage-tab-bar\s*\{[^}]*height:\s*var\(--varia-bar\)/)

    // Clicking Close Column Lineage when alone calls onRequestClose
    act(() => {
      ssisPanes.setOuterTabs({
        solutionExplorer: false,
        editor: false,
        variables: false,
        search: false,
        properties: false,
        columnLineage: false
      })
    })
    act(() => { host.querySelector<HTMLButtonElement>('[aria-label="Close Column Lineage"]')!.click() })
    expect(closeLineage).toHaveBeenCalledTimes(1)
  })

  it('UI-305: Variables and Find in Solution keep Close on their toolbar under a tab, so its other buttons stay where they are', () => {
    const ssisPanes = new SsisPaneService()
    const workbench = {
      ssisStudio: store(initialSsisStudioSnapshot()), ssisPanes,
      ssisEditorGroups: store({ groups: [], activeGroup: '' }),
      ssisDocuments: { ...store({ documents: [], activeId: '', busy: false }), active: undefined, variables: { subscribeTarget: () => () => {}, boundTarget: undefined } },
      menuTargets: { register: () => {} }, menus: { controller: { view: { source: null } }, ...store({ source: null }), menuFor: store(null), register: () => ({ dispose: () => {} }) }
    }
    const host = mount(createElement(WorkbenchProvider, {
      workbench: workbench as never,
      children: [createElement(SsisVariablesPane, { key: 'v', mounted: true, onRequestClose: vi.fn() }), createElement(SsisSearchPane, { key: 's', onRequestClose: vi.fn() })]
    }))
    const closes = () => [...host.querySelectorAll('[aria-label^="Close"]')].map(button => button.getAttribute('aria-label'))
    expect(closes()).toEqual(['Close Variables', 'Close SSIS Solution Search'])
    act(() => { ssisPanes.setOuterTabs({ solutionExplorer: false, editor: false, variables: true, search: true, properties: false, columnLineage: false }) })
    expect(closes()).toEqual(['Close Variables', 'Close SSIS Solution Search'])
  })

  it('UI-302: a package, a project and a solution have one icon each, also in Open Favorite Solution', async () => {
    expect((['standalone', 'dtsx', 'project', 'dtproj', 'solution', 'sln'] as const).map(kind => solutionIcon(kind))).toEqual(['ssis-package', 'ssis-package', 'ssis-project', 'ssis-project', 'ssis-solution', 'ssis-solution'])
    const run = new Map<string, () => unknown>(), show = vi.fn()
    const recent = (['sln', 'dtproj', 'dtsx'] as const).map(kind => ({ id: kind, kind, name: kind, displayPath: kind, favorite: true }))
    ssisStudioContribution({
      commands: { register: (id: string, command: { run: () => unknown }) => { run.set(id, command.run); return { dispose: () => {} } } } as never,
      ssisStudio: store({ ...initialSsisStudioSnapshot(), recent }) as never,
      quickInput: { show }
    })
    await run.get('ssisStudio.openFavoriteSolution')!()
    expect(show.mock.calls[0]![0].items.map((item: { icon: string }) => item.icon)).toEqual(['ssis-solution', 'ssis-project', 'ssis-package'])
  })

  it('UI-233, UI-308 & UI-332: SsisSearchDock omits cached/ms from visible count (keeps in tooltip), moves Solution/Project selects to category row, and uses shared EmptyState', () => {
    const wsA = makeWorkspace({ solutionId: 'sol-a', name: 'ContosoEtl', displayLocation: 'alpha\\ContosoEtl.sln' })
    const wsB = makeWorkspace({ solutionId: 'sol-b', name: 'ContosoEtl', displayLocation: 'beta\\ContosoEtl.sln', projects: [makeProject({ id: 'proj-2', name: 'FinanceEtl' })] })
    const result = {
      query: 'staging',
      totalMatches: 3,
      filesIndexed: 10,
      fromCache: true,
      elapsedMs: 1,
      truncated: false,
      timedOut: false,
      filesTruncated: false,
      lockedProjectsSkipped: [],
      matches: []
    }
    const host = mount(createElement(SsisSearchDock, {
      mode: 'search',
      query: 'staging',
      categories: [],
      solutionId: null,
      workspaces: [wsA, wsB],
      projectId: null,
      projects: [...wsA.projects, ...wsB.projects],
      caseSensitive: false,
      wholeWord: false,
      useRegex: false,
      symbolKind: 'auto',
      loading: false,
      error: '',
      result,
      executedQuery: 'staging',
      executedMode: 'search',
      focusToken: 0,
      onOptionsChange: vi.fn(),
      onRunSearch: vi.fn(),
      onNavigate: vi.fn(),
      onFindReferencesForSymbol: vi.fn(),
      onClose: vi.fn()
    }))

    // UI-332: Solution and Project selects are in .ssis-search-categories, NOT in .ssis-search-toolbar
    expect(host.querySelector('.ssis-search-toolbar select')).toBeNull()
    expect(host.querySelector('.ssis-search-categories select[aria-label="Filter by solution"]')).not.toBeNull()
    expect(host.querySelector('.ssis-search-categories select[aria-label="Filter by project"]')).not.toBeNull()

    // Words give way to shorter ones and to icons, each control keeps its full name, and both modes have the same lists. The SSIS Studio smoke suite measures the rows.
    expect([...host.querySelectorAll('.ssis-search-cat-pill')].map(pill => pill.getAttribute('aria-label'))).toEqual(['All', 'SQL', 'Expressions', 'Variables & Params', 'Connections', 'Scripts', 'Components'])
    expect([...host.querySelectorAll<HTMLElement>('.ssis-search-toolbar [role="radio"]')].map(option => [option.textContent, option.title, option.querySelector('[data-icon]')?.getAttribute('data-icon')])).toEqual([
      ['Find in Solution', 'Find in Solution', 'ssis-solution'], ['Find All References', 'Find All References', 'references']
    ])
    expect(host.querySelector('.ssis-search-categories .ssis-toolbar-field')).toBeNull()
    expect(host.querySelector<HTMLElement>('.ssis-search-stats')!.dataset.short).toBe('3 matches')

    // UI-233: visible stats exclude 'cached' and 'ms', while tooltip includes them
    const stats = host.querySelector<HTMLElement>('.ssis-search-stats')!
    expect(stats.textContent).toBe('3 matches · 10 files')
    expect(stats.title).toContain('cached')
    expect(stats.title).toContain('1 ms')

    // UI-308: no-matches uses shared EmptyState
    expect(host.querySelector('.ssis-search-results .empty-state')).not.toBeNull()

    // References mode also omits cached/ms from visible count (keeps in tooltip) and moves Solution/Project selects to category row
    const refHost = mount(createElement(SsisSearchDock, {
      mode: 'references',
      query: 'User::BatchId',
      categories: [],
      solutionId: null,
      workspaces: [wsA, wsB],
      projectId: null,
      projects: [...wsA.projects, ...wsB.projects],
      caseSensitive: false,
      wholeWord: false,
      useRegex: false,
      symbolKind: 'auto',
      loading: false,
      error: '',
      result: { ...result, normalizedSymbol: 'User::BatchId', symbolKind: 'variable' },
      executedQuery: 'User::BatchId',
      executedMode: 'references',
      focusToken: 0,
      onOptionsChange: vi.fn(),
      onRunSearch: vi.fn(),
      onNavigate: vi.fn(),
      onFindReferencesForSymbol: vi.fn(),
      onClose: vi.fn()
    }))
    expect(refHost.querySelector('.ssis-search-toolbar select')).toBeNull()
    expect(refHost.querySelector('.ssis-search-categories select[aria-label="Filter by solution"]')).not.toBeNull()
    const refStats = refHost.querySelector<HTMLElement>('.ssis-search-stats')!
    expect(refStats.textContent).toBe('3 references · 10 files')
    expect(refStats.title).toContain('cached')
    expect(refStats.title).toContain('1 ms')
  })

  it('UI-234: NewProjectModal keeps shared fields in fixed order when toggling New Solution and Add to Solution', () => {
    const host = mount(createElement(NewProjectModal, {
      initialMode: 'addToSolution',
      canAddToSolution: true,
      openSolutionName: 'ContosoEtl',
      vaultAvailable: true,
      onPickFolder: vi.fn(),
      onCreate: vi.fn(),
      onClose: vi.fn()
    }))

    const fieldOrder = () => [...host.querySelectorAll('.ssis-form-grid .ssis-form-field > label')].map(el => el.textContent)
    expect(fieldOrder()).toEqual(['Project name', 'Deployment model', 'Target SQL Server', 'Protection level'])
    expect(host.querySelector('#ssis-new-project-name')?.closest('.ssis-form-field')?.classList.contains('ssis-form-span')).toBe(true)

    expect(host.querySelector('[data-icon]')?.getAttribute('data-icon')).toBe('ssis-project')
    const newSolBtn = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent === 'New Solution')!
    act(() => { newSolBtn.click() })
    expect(fieldOrder()).toEqual(['Project name', 'Deployment model', 'Target SQL Server', 'Protection level', 'Solution name', 'Location'])
    // Project defaults stay above what the mode adds, and a scroll bar has room of its own, so nothing moves or changes width.
    const defaults = host.querySelector('[aria-label="Project defaults"]')!
    expect(defaults.compareDocumentPosition(host.querySelector('#ssis-new-solution-name')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(stylesCss).toMatch(/\.ssis-new-project-modal \.ssis-modal-body \{ scrollbar-gutter: stable; padding-right: calc\(var\(--varia-space-4\) - 8px\); \}/)
  })

  it('UI-249: SsisWorkspaceRegistry names the missing file when a folder was moved or the file was deleted', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'varia-ui249-'))
    try {
      const registry = new SsisWorkspaceRegistry()
      const movedPath = join(dir, 'renamed-away', 'ContosoEtl.sln')
      await expect(registry.registerFromRecent('solution', movedPath)).rejects.toThrow('ContosoEtl.sln: The file does not exist.')
      await expect(registry.registerFromDialog('solution', movedPath)).rejects.toThrow('ContosoEtl.sln: The file does not exist.')

      const missingFile = join(dir, 'MissingProj.dtproj')
      await expect(registry.registerFromRecent('project', missingFile)).rejects.toThrow('MissingProj.dtproj: The file does not exist.')

      const missingPkg = join(dir, 'DeletedPkg.dtsx')
      await expect(registry.registerFromDialog('standalone', missingPkg)).rejects.toThrow('DeletedPkg.dtsx: The file does not exist.')

      // Non-regular target (directory named like a file) still reports regular-file violation
      const fakeDir = join(dir, 'DirNotFile.sln')
      await mkdir(fakeDir)
      await expect(registry.registerFromDialog('solution', fakeDir)).rejects.toThrow(SsisPathViolationError)
      await expect(registry.registerFromDialog('solution', fakeDir)).rejects.toThrow('Selected target is not a regular file.')

      // Valid file still registers normally
      const validPkg = join(dir, 'Valid.dtsx')
      await writeFile(validPkg, '<DTS:Executable />')
      const handle = await registry.registerFromDialog('standalone', validPkg)
      expect(handle.kind).toBe('standalone')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('UI-286: Restricted Mode notice uses shared TrustBanner with secondary Trust Folder button across Deploy, Plugins, Diff, Connections, and Connection Editor', async () => {
    const project = makeProject({ trusted: false })
    const workspace = makeWorkspace({ trusted: false, projects: [project] })

    const hosts = [
      mount(createElement(DeployModal, {
        projects: [project],
        connections: [],
        onTrustWorkspace: vi.fn(),
        onBuild: vi.fn(),
        onListCatalog: vi.fn(),
        onDiff: vi.fn(),
        onDeploy: vi.fn(),
        onCancelRequest: vi.fn(),
        onClose: vi.fn()
      })),
      mount(createElement(PluginManagerModal, {
        solutionName: 'ContosoEtl (alpha)',
        snapshot: { hasWorkspace: true, workspaceTrusted: false, storeRoot: 'plugins', currentOs: 'win32', plugins: [] },
        busy: false,
        onRefresh: vi.fn(),
        onInstall: vi.fn(),
        onPin: vi.fn(),
        onRemove: vi.fn(),
        onProbeTools: vi.fn(),
        onTrustWorkspace: vi.fn(),
        onClose: vi.fn()
      })),
      mount(createElement(ConnectionManagersTab, {
        project,
        connections: [],
        testResults: {},
        testingIds: new Set<string>(),
        trusted: false,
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
      })),
      mount(createElement(ConnectionManagerEditor, {
        mode: 'create',
        project,
        trusted: false,
        onSave: vi.fn(),
        onTest: vi.fn(),
        onTrustWorkspace: vi.fn(),
        onClose: vi.fn()
      }))
    ]

    for (const host of hosts) {
      const banner = host.querySelector('.ssis-trust-banner')
      expect(banner).not.toBeNull()
      const trustBtn = banner!.querySelector<HTMLButtonElement>('.ssis-trust-action')!
      expect(trustBtn.textContent).toContain('Trust Folder')
      expect(trustBtn.classList.contains('primary')).toBe(false)
      expect(trustBtn.getAttribute('data-control-variant')).toBe('secondary')
      expect(banner!.querySelector('strong')?.textContent).toMatch(/^Restricted Mode/)
    }
    // Each names what is untrusted: Plugins its solution, the others the project.
    const named = (host: Element) => /^"([^"]*)" is untrusted\. /.exec(host.querySelector('.ssis-trust-banner-copy > span')!.textContent!)?.[1]
    expect(hosts.map(named)).toEqual(['SalesEtl', 'ContosoEtl (alpha)', 'SalesEtl', 'SalesEtl'])

    // SemanticDiffView uses TrustBanner with extraActions when untrusted
    const diffHost = mount(createElement(SemanticDiffView, {
      workspace,
      workspaces: [workspace],
      onGetContext: vi.fn().mockResolvedValue({
        isGitRepo: true,
        trusted: false,
        currentBranch: 'main',
        branches: ['main'],
        changedFiles: []
      }),
      onListBranchFiles: vi.fn(),
      onLoadPr: vi.fn(),
      onPickLocalFile: vi.fn(),
      onCompare: vi.fn(),
      onTrustWorkspace: vi.fn()
    }))
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(diffHost.querySelector('.ssis-diff-notice')).toBeNull()
    const diffBanner = diffHost.querySelector('.ssis-trust-banner')!
    expect(diffBanner).not.toBeNull()
    const diffTrustBtn = diffBanner.querySelector<HTMLButtonElement>('.ssis-trust-action')!
    expect(diffTrustBtn.classList.contains('primary')).toBe(false)
    expect(diffTrustBtn.getAttribute('data-control-variant')).toBe('secondary')
    expect(diffBanner.textContent).toContain('Use Local File Diff')
    expect(named(diffHost)).toBe('SalesEtl')
  })

  it('UI-307 & UI-308: VaultModal, RemoteHostsModal, and PluginManagerModal use shared EmptyState, secondary Close, and 30px .ssis-form-field styling', () => {
    const vaultHost = mount(createElement(VaultModal, {
      vault: { available: true, entries: [] },
      busy: false,
      onForget: vi.fn(),
      onForgetAll: vi.fn(),
      onClose: vi.fn()
    }))
    expect(vaultHost.querySelector('.empty-state')).not.toBeNull()
    expect(vaultHost.querySelector('.ssis-vault-empty')).toBeNull()
    const closeBtn = [...vaultHost.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Close')!
    expect(closeBtn.classList.contains('primary')).toBe(false)
    expect(closeBtn.getAttribute('data-control-variant')).toBe('secondary')

    const remoteHost = mount(createElement(RemoteHostsModal, {
      snapshot: { secretStorageAvailable: true, hosts: [] },
      busy: false,
      onRefresh: vi.fn(),
      onPair: vi.fn(),
      onTest: vi.fn(),
      onProbe: vi.fn(),
      onRenew: vi.fn(),
      onRemove: vi.fn(),
      onClose: vi.fn()
    }))
    expect(remoteHost.querySelector('.empty-state')).not.toBeNull()
    const pairBtn = [...remoteHost.querySelectorAll<HTMLButtonElement>('.empty-state button')].find(b => b.textContent === 'Pair New Host')!
    act(() => { pairBtn.click() })
    expect(remoteHost.querySelector('#ssis-pair-label')?.closest('.ssis-form-field')).not.toBeNull()
    expect(remoteHost.querySelector('#ssis-pair-uri')?.closest('.ssis-password-row')).not.toBeNull()
    const showBtn = [...remoteHost.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Show')!
    expect(showBtn.getAttribute('data-control-size')).toBeNull()

    const pluginHost = mount(createElement(PluginManagerModal, {
      snapshot: { hasWorkspace: true, workspaceTrusted: true, storeRoot: 'plugins', currentOs: 'win32', plugins: [] },
      busy: false,
      onRefresh: vi.fn(),
      onInstall: vi.fn(),
      onPin: vi.fn(),
      onRemove: vi.fn(),
      onProbeTools: vi.fn(),
      onClose: vi.fn()
    }))
    expect(pluginHost.querySelector('[data-testid="ssis-plugins-empty"] .empty-state')).not.toBeNull()
  })

  it('UI-313 & UI-329: Locked banner uses warning tokens and Solution Explorer empty filter state shares toolbox styling', () => {
    const lockedRule = stylesCss.match(/\.ssis-locked-banner\s*\{[^}]+\}/)?.[0] ?? ''
    expect(lockedRule).toContain('var(--varia-banner-warningBackground)')
    expect(lockedRule).toContain('var(--varia-banner-warningForeground)')
    expect(lockedRule).not.toContain('statusPill-running')
    expect(stylesCss).toMatch(/\.ssis-toolbox-empty,\s*\.ssis-tree-empty\s*\{/)
  })

  it('UI-322: Duplicate open solutions include their folder name in solutionDisplayName, tabs, tooltips, and compact TrustBanner', () => {
    const solA = makeWorkspace({ solutionId: 'sol-a', name: 'ContosoEtl', displayLocation: 'src\\ContosoEtl.sln', folderLabel: 'folder-a', trusted: true })
    const solB = makeWorkspace({ solutionId: 'sol-b', name: 'ContosoEtl', displayLocation: 'src\\ContosoEtl.sln', folderLabel: 'folder-b', trusted: false, projects: [makeProject({ id: 'proj-b', name: 'SalesEtl', packages: [{ id: 'pkg-b', name: 'LoadSales.dtsx', relativePath: 'SalesEtl/LoadSales.dtsx', entryPoint: true, protectionLevel: 'DontSaveSensitive', executableCount: 1, hasLayoutSidecar: false }] })] })

    // Main tells them apart; the renderer only shows what it says.
    expect(solutionDisplayName({ name: 'ContosoEtl' })).toBe('ContosoEtl')
    expect(solutionDisplayName({ name: 'ContosoEtl', alias: ' Nightly ', folderLabel: 'folder-a' })).toBe('Nightly (folder-a)')
    expect(solutionDisplayName(solA)).toBe('ContosoEtl (folder-a)')
    expect(solutionDisplayName(solB)).toBe('ContosoEtl (folder-b)')

    // Compact TrustBanner names the folder/solution
    const bannerHost = mount(createElement(TrustBanner, {
      compact: true,
      folderLabel: solutionDisplayName(solB),
      onTrust: vi.fn()
    }))
    expect(bannerHost.textContent).toContain('ContosoEtl (folder-b)')

    // The status bar and its Restricted Mode popover
    const status = (solution: SsisWorkspaceSnapshot) => mount(createElement(WorkbenchProvider, {
      workbench: { theme: { ...store({}), accent: () => undefined }, modals: { ...store(false) }, ssisStudio: { trustWorkspace: vi.fn() } } as never,
      children: createElement(SolutionStatus, { solution, busy: false })
    }))
    const trusted = status(solA).querySelector<HTMLElement>('.ssis-status-solution')!
    expect([trusted.textContent, trusted.title]).toEqual(['ContosoEtl (folder-a) · Trusted', 'ContosoEtl (folder-a) — src\\ContosoEtl.sln'])
    const chip = status(solB).querySelector<HTMLElement>('.ssis-status-solution')!
    expect([chip.textContent, chip.title]).toEqual(['ContosoEtl (folder-b) · Restricted Mode', 'ContosoEtl (folder-b) is in Restricted Mode. Click to review trust options.'])
    act(() => { chip.click() })
    expect(document.querySelector('.ssis-restricted-popover strong')?.textContent).toBe('ContosoEtl (folder-b) is in Restricted Mode')

    // Tab subtitles & tooltips distinguish identically named solutions
    const docA = { id: 'pkg:pkg-1', kind: 'package' as const, name: 'LoadSales.dtsx', solutionId: 'sol-a', projectId: 'proj-1', packageId: 'pkg-1', dirty: false }
    const docB = { id: 'pkg:pkg-b', kind: 'package' as const, name: 'LoadSales.dtsx', solutionId: 'sol-b', projectId: 'proj-b', packageId: 'pkg-b', dirty: false }
    const workbench = {
      platform: 'win32',
      ssisStudio: store({ ...initialSsisStudioSnapshot(), workspace: solA, workspaces: [solA, solB] }),
      ssisDocuments: { ...store({ documents: [docA, docB], activeId: docA.id, busy: false }), get: (id: string) => (id === docA.id ? docA : docB), canPopOut: () => true },
      ssisEditorGroups: store({ groups: [], activeGroup: '' }),
      menus: { controller: { view: { source: null } }, menuFor: store(null), ownsKeyboard: () => false, restoreElement: () => undefined, surfaceDocument: () => document }
    }
    const adapter = createSsisTabAdapter(workbench as never)
    const itemA = adapter.get(docA.id)!
    const itemB = adapter.get(docB.id)!
    expect(itemA.subtitle).toBe('ContosoEtl (folder-a) · SalesEtl')
    expect(itemB.subtitle).toBe('ContosoEtl (folder-b) · SalesEtl')
    expect(itemA.tooltip).toContain('ContosoEtl (folder-a)')
    expect(itemB.tooltip).toContain('ContosoEtl (folder-b)')

    // Overview uses ssis-project icon for loaded projects
    const overviewHost = mount(createElement(WorkbenchProvider, {
      workbench: {
        ...workbench,
        ssisStudio: { ...workbench.ssisStudio, activeProjectId: () => 'proj-1' },
        theme: { ...store({ active: { type: 'dark', tokens: {} } }), accent: () => undefined }
      } as never,
      children: createElement(SolutionOverviewTab, {
        solutionId: 'sol-a',
        onCloseSolution: vi.fn(),
        onLoadProject: vi.fn(),
        onUnloadProject: vi.fn(),
        onOpenUnlockModal: vi.fn(),
        onSetStartupProject: vi.fn(),
        onTrustWorkspace: vi.fn(),
        onManageVault: vi.fn(),
        onOpenProjectParams: vi.fn(),
        onOpenEnvMatrix: vi.fn(),
        onOpenConnections: vi.fn(),
        onOpenPackageVariables: vi.fn(),
        onOpenPackage: vi.fn(),
        onOpenDeployModal: vi.fn(),
        onOpenSemanticDiff: vi.fn()
      })
    }))
    expect(overviewHost.querySelector('.ssis-project-card [data-icon="ssis-project"]')).not.toBeNull()
  })
})
