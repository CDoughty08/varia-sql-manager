// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sortSsisByName } from '../src/renderer/src/ssis-studio/sort'
import { targetKeys } from '../src/renderer/src/menus/targets'
import { scopeOfWhen } from '../src/shared/commands/scopes'
import { defaultRules, workbenchRules } from '../src/shared/commands/keybindings'
import { contextRecord } from '../src/shared/commands/context-keys'
import { evaluateWhen } from '../src/shared/commands/when'
import { buildMenuModel } from '../src/shared/commands/menus'
import { ssisCreatePackageSchema, ssisRenamePackageSchema } from '../src/shared/ssis-studio/schemas'
import type { SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'
import { focusFacts } from '../src/renderer/src/core/contextkeys'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { workbenchFixture } from './fixtures/workbench'
import SolutionExplorer from '../src/renderer/src/ssis-studio/SolutionExplorer'
import ProjectParamsTab from '../src/renderer/src/ssis-studio/ProjectParamsTab'
import VariablesDock from '../src/renderer/src/ssis-studio/VariablesDock'
import SemanticDiffView from '../src/renderer/src/ssis-studio/SemanticDiffView'

const cleanups: (() => void)[] = []
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

function mount(element: ReturnType<typeof createElement>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => { root.render(element) })
  cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
  return {
    host,
    rerender: (next: ReturnType<typeof createElement>) => { act(() => { root.render(next) }) }
  }
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

const sampleWorkspace: SsisWorkspaceSnapshot = {
  kind: 'solution',
  solutionId: 'sol-1',
  name: 'OrderingSolution',
  displayLocation: 'C:/work/OrderingSolution.sln',
  format: 'sln',
  trusted: true,
  startupProjectId: 'proj-z',
  vaultAvailable: true,
  hostState: { supported: false, status: 'unsupported' },
  projects: [
    {
      id: 'proj-z',
      name: 'ZetaStartup',
      projectKey: 'z-key',
      relativePath: 'ZetaStartup/ZetaStartup.dtproj',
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
        { id: 'pkg-10', name: 'Pkg10.dtsx', relativePath: 'Pkg10.dtsx', entryPoint: false, protectionLevel: 'DontSaveSensitive', executableCount: 1, hasLayoutSidecar: false },
        { id: 'pkg-2', name: 'pkg2.dtsx', relativePath: 'pkg2.dtsx', entryPoint: true, protectionLevel: 'DontSaveSensitive', executableCount: 1, hasLayoutSidecar: false },
        { id: 'pkg-1', name: 'Alpha.dtsx', relativePath: 'Alpha.dtsx', entryPoint: false, protectionLevel: 'DontSaveSensitive', executableCount: 1, hasLayoutSidecar: false }
      ],
      connectionManagers: [
        { id: 'cm-2', name: 'ZebraDb.conmgr', relativePath: 'ZebraDb.conmgr', creationName: 'OLEDB', hasSensitive: false },
        { id: 'cm-1', name: 'AnalyticsDb.conmgr', relativePath: 'AnalyticsDb.conmgr', creationName: 'OLEDB', hasSensitive: false }
      ],
      externalScripts: [],
      variaLayouts: []
    },
    {
      id: 'proj-a',
      name: 'AlphaProject',
      projectKey: 'a-key',
      relativePath: 'AlphaProject/AlphaProject.dtproj',
      isExternal: false,
      trusted: true,
      state: 'loaded',
      vaultUnlocked: false,
      startup: false,
      deploymentModel: 'Project',
      targetServerVersion: 'SQLServer2022',
      protectionLevel: 'DontSaveSensitive',
      requiresPassword: false,
      hasProjectParams: true,
      projectParamCount: 0,
      sensitiveParamCount: 0,
      packages: [],
      connectionManagers: [],
      externalScripts: [],
      variaLayouts: []
    }
  ]
}

describe('SSIS Studio lexicographical project and package ordering', () => {
  it('sorts names naturally case-insensitively with relativePath tie-break', () => {
    const sorted = sortSsisByName([
      { name: 'Pkg10.dtsx', relativePath: 'Pkg10.dtsx' },
      { name: 'pkg2.dtsx', relativePath: 'pkg2.dtsx' },
      { name: 'alpha.dtsx', relativePath: 'b/alpha.dtsx' },
      { name: 'Alpha.dtsx', relativePath: 'a/Alpha.dtsx' }
    ])
    expect(sorted.map(item => `${item.name}|${item.relativePath}`)).toEqual([
      'Alpha.dtsx|a/Alpha.dtsx',
      'alpha.dtsx|b/alpha.dtsx',
      'pkg2.dtsx|pkg2.dtsx',
      'Pkg10.dtsx|Pkg10.dtsx'
    ])
  })

  it('renders projects and packages alphabetically in SolutionExplorer even when startup project is Zeta', () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const { host } = mount(createElement(WorkbenchProvider, {
      workbench: fixture as unknown as Workbench,
      children: createElement(SolutionExplorer, {
        workspace: sampleWorkspace,
        recent: [],
        vault: { available: true, entries: [] },
        filter: '',
        selectedNodeKey: null,
        busy: false,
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
      })
    }))

    const projectLabels = [...host.querySelectorAll('[data-ssis-node-kind="project"] .ssis-tree-lbl')].map(el => el.textContent)
    expect(projectLabels).toEqual(['AlphaProject', 'ZetaStartup'])

    const pkgLabels = [...host.querySelectorAll('[data-ssis-node-kind="package"] .ssis-tree-lbl')].map(el => el.textContent)
    expect(pkgLabels).toEqual(['Alpha.dtsx', 'pkg2.dtsx', 'Pkg10.dtsx'])

    const pkgFolder = host.querySelector('[data-ssis-node-key="folder:proj-z:packages"]')
    expect(pkgFolder?.getAttribute('data-ssis-folder-kind')).toBe('packages')
    const connFolder = host.querySelector('[data-ssis-node-key="folder:proj-z:connections"]')
    expect(connFolder?.getAttribute('data-ssis-folder-kind')).toBe('connections')
  })
})

describe('SSIS Studio Solution Explorer context menus and strict schemas', () => {
  const buildContextIds = (target: Parameters<typeof targetKeys>[0]): string[] => {
    const keys = contextRecord('win32', {
      activeWorkspace: 'ssis',
      ssisStudioEnabled: true,
      ssisSolutionOpen: true,
      ...targetKeys(target)
    })
    const entries = buildMenuModel('ssisExplorer.context', 'win32', defaultRules('win32'))
    return entries
      .filter((e): e is Extract<typeof e, { kind: 'command' }> => e.kind === 'command')
      .filter(e => !e.when || evaluateWhen(e.when, keys))
      .map(e => e.id)
  }

  it('exposes full SSDT CRUD menu on SSIS Packages folder', () => {
    const ids = buildContextIds({
      kind: 'ssisExplorer',
      nodeKind: 'folder',
      folderKind: 'packages',
      folderKey: 'folder:proj-z:packages',
      folderExpanded: true,
      rootId: 'sol-1',
      projectId: 'proj-z'
    })
    expect(ids).toEqual([
      'ssisStudio.newPackage',
      'ssisStudio.addExistingPackage',
      'ssisStudio.importSsisdb',
      'ssisStudio.refreshProject',
      'ssisStudio.compareGitDiff',
      'ssisStudio.collapseFolder'
    ])
  })

  it('offers Stop only on package rows with a run, including standalone packages', () => {
    const target = { kind: 'ssisExplorer', nodeKind: 'package', rootId: 'solo', packageId: 'pkg-1' } as const
    expect(buildContextIds(target)).not.toContain('ssisStudio.stopPackage')
    const active = { ...target, packageRunId: 'run-1' }
    expect(buildContextIds(active)).toContain('ssisStudio.stopPackage')
    expect(buildContextIds({ ...active, projectId: 'proj-z' })).toContain('ssisStudio.stopPackage')
    expect(buildContextIds({ ...active, nodeKind: 'folder' })).not.toContain('ssisStudio.stopPackage')
  })

  it('exposes sibling folder, package, connection, and param context menus', () => {
    const connFolderIds = buildContextIds({
      kind: 'ssisExplorer',
      nodeKind: 'folder',
      folderKind: 'connections',
      folderKey: 'folder:proj-z:connections',
      folderExpanded: false,
      rootId: 'sol-1',
      projectId: 'proj-z'
    })
    expect(connFolderIds).toEqual([
      'ssisStudio.newConnectionManager',
      'ssisStudio.openConnectionManagers',
      'ssisStudio.refreshProject',
      'ssisStudio.expandFolder'
    ])

    const bpFolderIds = buildContextIds({
      kind: 'ssisExplorer',
      nodeKind: 'folder',
      folderKind: 'blueprints',
      folderKey: 'folder:blueprints',
      folderExpanded: true,
      rootId: 'sol-1'
    })
    expect(bpFolderIds).toEqual([
      'ssisStudio.checkBlueprintUpdates',
      'ssisStudio.collapseFolder'
    ])

    const pkgIds = buildContextIds({
      kind: 'ssisExplorer',
      nodeKind: 'package',
      rootId: 'sol-1',
      projectId: 'proj-z',
      packageId: 'pkg-1',
      packageEntryPoint: false
    })
    expect(pkgIds).toEqual([
      'ssisStudio.openPackage',
      'ssisStudio.openPackageVariables',
      'ssisStudio.renamePackage',
      'ssisStudio.duplicatePackage',
      'ssisStudio.deletePackage',
      'ssisStudio.setEntryPointPackage',
      'ssisStudio.checkBlueprintUpdates',
      'ssisStudio.compareGitDiff',
      'ssisStudio.openProperties'
    ])

    const connIds = buildContextIds({
      kind: 'ssisExplorer',
      nodeKind: 'connection',
      rootId: 'sol-1',
      projectId: 'proj-z',
      connectionId: 'cm-1'
    })
    expect(connIds).toEqual([
      'ssisStudio.editConnectionManager',
      'ssisStudio.testConnectionManager',
      'ssisStudio.openConnectionInSqlWorkbench',
      'ssis.findAllReferences',
      'ssisStudio.deleteConnectionManager',
      'ssisStudio.openProperties'
    ])

    // A row's menu holds at least the actions the row itself offers.
    expect(buildContextIds({ kind: 'ssisExplorer', nodeKind: 'script', rootId: 'sol-1', projectId: 'proj-z', projectState: 'loaded', relativePath: 'scripts/Load/Parse' })).toEqual([
      'ssisStudio.openScript',
      'ssis.findAllReferences',
      'ssisStudio.compareGitDiff'
    ])
    expect(buildContextIds({ kind: 'ssisExplorer', nodeKind: 'script', rootId: 'sol-1', relativePath: 'shared-scripts/Audit' })).toEqual([
      'ssisStudio.openScript',
      'ssisStudio.compareGitDiff'
    ])
    expect(buildContextIds({ kind: 'ssisExplorer', nodeKind: 'blueprint', rootId: 'sol-1', blueprintName: 'AuditStage' })).toEqual([
      'ssisStudio.insertBlueprint',
      'ssisStudio.checkBlueprintUpdates',
      'ssisStudio.deleteBlueprint'
    ])

    const paramIds = buildContextIds({
      kind: 'ssisExplorer',
      nodeKind: 'param',
      rootId: 'sol-1',
      projectId: 'proj-z'
    })
    expect(paramIds).toEqual([
      'ssisStudio.openProjectParams',
      'ssisStudio.compareGitDiff'
    ])
  })

  it('strictly validates package names in zod schemas', () => {
    const valid = ssisCreatePackageSchema.safeParse({
      projectId: '11111111-1111-4111-8111-111111111111',
      packageName: 'LoadSales.dtsx'
    })
    expect(valid.success).toBe(true)
    if (valid.success) expect(valid.data.packageName).toBe('LoadSales')

    expect(ssisCreatePackageSchema.safeParse({
      projectId: '11111111-1111-4111-8111-111111111111',
      packageName: '../Escape'
    }).success).toBe(false)

    expect(ssisRenamePackageSchema.safeParse({
      projectId: '11111111-1111-4111-8111-111111111111',
      packageId: '22222222-2222-4222-8222-222222222222',
      newName: 'CON'
    }).success).toBe(false)
  })
})

describe('SSIS Studio package designer keybindings and SSIS Canvas scope', () => {
  const resolveCommand = (chord: string, platform: 'win32' | 'linux' | 'darwin', overrides: Parameters<typeof contextRecord>[1]) => {
    const table = workbenchRules(defaultRules(platform))
    const keys = contextRecord(platform, overrides)
    return table.get(chord)?.find(rule => !rule.when || evaluateWhen(rule.when, keys))?.command
  }

  it('routes Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z / Cmd+Z / Cmd+Shift+Z on canvas without hijacking text inputs or designer buttons', () => {
    expect(resolveCommand('ctrl+z', 'win32', { activeWorkspace: 'ssis', ssisCanvasFocus: true, textInputFocus: false })).toBe('ssisCanvas.undo')
    expect(resolveCommand('ctrl+y', 'win32', { activeWorkspace: 'ssis', ssisCanvasFocus: true, textInputFocus: false })).toBe('ssisCanvas.redo')
    expect(resolveCommand('ctrl+shift+z', 'win32', { activeWorkspace: 'ssis', ssisCanvasFocus: true, textInputFocus: false })).toBe('ssisCanvas.redo')
    expect(resolveCommand('meta+z', 'darwin', { activeWorkspace: 'ssis', ssisCanvasFocus: true, textInputFocus: false })).toBe('ssisCanvas.undo')
    expect(resolveCommand('shift+meta+z', 'darwin', { activeWorkspace: 'ssis', ssisCanvasFocus: true, textInputFocus: false })).toBe('ssisCanvas.redo')

    expect(resolveCommand('ctrl+z', 'win32', { activeWorkspace: 'ssis', ssisCanvasFocus: true, textInputFocus: true })).toBeUndefined()
    expect(resolveCommand('ctrl+y', 'win32', { activeWorkspace: 'ssis', ssisCanvasFocus: true, textInputFocus: true })).toBeUndefined()
    expect(resolveCommand('ctrl+s', 'win32', { activeWorkspace: 'ssis', ssisCanvasFocus: true, textInputFocus: true })).toBe('ssisCanvas.save')

    expect(resolveCommand('f5', 'win32', { activeWorkspace: 'ssis', textInputFocus: false })).toBe('ssisCanvas.runPackage')
    expect(resolveCommand('shift+f5', 'win32', { activeWorkspace: 'ssis', textInputFocus: false })).toBe('ssisCanvas.stopExecution')
    expect(resolveCommand('ctrl+alt+0', 'win32', { activeWorkspace: 'ssis', ssisCanvasFocus: true, textInputFocus: false })).toBe('ssisCanvas.resetZoom')

    // Bare Enter and Arrow nudge keys fire ONLY on the canvas surface (ssisCanvasSurfaceFocus),
    // never when a toolbar button or sub-tab inside .ssis-package-designer has focus.
    expect(resolveCommand('enter', 'win32', { activeWorkspace: 'ssis', ssisCanvasFocus: true, ssisCanvasSurfaceFocus: false, textInputFocus: false })).toBeUndefined()
    expect(resolveCommand('up', 'win32', { activeWorkspace: 'ssis', ssisCanvasFocus: true, ssisCanvasSurfaceFocus: false, textInputFocus: false })).toBeUndefined()
    expect(resolveCommand('shift+right', 'win32', { activeWorkspace: 'ssis', ssisCanvasFocus: true, ssisCanvasSurfaceFocus: false, textInputFocus: false })).toBeUndefined()

    expect(resolveCommand('enter', 'win32', { activeWorkspace: 'ssis', ssisCanvasFocus: true, ssisCanvasSurfaceFocus: true, textInputFocus: false })).toBe('ssisCanvas.edit')
    expect(resolveCommand('up', 'win32', { activeWorkspace: 'ssis', ssisCanvasFocus: true, ssisCanvasSurfaceFocus: true, textInputFocus: false })).toBe('ssisCanvas.nudgeUp')
    expect(resolveCommand('shift+right', 'win32', { activeWorkspace: 'ssis', ssisCanvasFocus: true, ssisCanvasSurfaceFocus: true, textInputFocus: false })).toBe('ssisCanvas.nudgeRightLarge')
    for (const [key, command] of [['alt+down', 'ssisCanvas.selectNext'], ['alt+up', 'ssisCanvas.selectPrevious']] as const) {
      expect(resolveCommand(key, 'win32', { activeWorkspace: 'ssis', ssisCanvasFocus: true, ssisCanvasSurfaceFocus: true, textInputFocus: false })).toBe(command)
      expect(resolveCommand(key, 'win32', { activeWorkspace: 'ssis', ssisCanvasFocus: true, ssisCanvasSurfaceFocus: false, textInputFocus: false })).not.toBe(command)
    }

    // Verify DOM focusFacts separates canvas surface focus from toolbar buttons and sub-tabs.
    const designer = document.createElement('div')
    designer.setAttribute('data-ssis-designer', 'canvas')
    const toolbarBtn = document.createElement('button')
    const subTab = document.createElement('button')
    subTab.setAttribute('role', 'tab')
    const canvasSurface = document.createElement('div')
    canvasSurface.setAttribute('data-ssis-canvas', 'true')
    const overlayBtn = document.createElement('button')
    canvasSurface.appendChild(overlayBtn)
    designer.append(toolbarBtn, subTab, canvasSurface)
    document.body.appendChild(designer)

    expect(focusFacts(toolbarBtn, undefined)).toMatchObject({ ssisCanvasFocus: true, ssisCanvasSurfaceFocus: false })
    expect(focusFacts(subTab, undefined)).toMatchObject({ ssisCanvasFocus: true, ssisCanvasSurfaceFocus: false })
    expect(focusFacts(overlayBtn, undefined)).toMatchObject({ ssisCanvasFocus: true, ssisCanvasSurfaceFocus: false })
    expect(focusFacts(canvasSurface, undefined)).toMatchObject({ ssisCanvasFocus: true, ssisCanvasSurfaceFocus: true })
  })

  it('classifies SSIS canvas keybindings under the SSIS Canvas preset scope', () => {
    expect(scopeOfWhen('ssisCanvasFocus').id).toBe('ssisCanvas')
    expect(scopeOfWhen('ssisCanvasFocus && !textInputFocus').id).toBe('ssisCanvas')
  })

  it('updates openPackages name on case-only rename when package handle id is preserved', () => {
    const wb = workbenchFixture()
    cleanups.push(() => wb.dispose())
    wb.ssisStudio.openPackage({ id: 'pkg-1', name: 'Foo.dtsx', projectId: 'proj-z' })
    expect(wb.ssisStudio.getSnapshot().openPackages).toEqual([{ id: 'pkg-1', name: 'Foo.dtsx', projectId: 'proj-z' }])
    wb.ssisStudio.openPackage({ id: 'pkg-1', name: 'foo.dtsx', projectId: 'proj-z' })
    expect(wb.ssisStudio.getSnapshot().openPackages).toEqual([{ id: 'pkg-1', name: 'foo.dtsx', projectId: 'proj-z' }])
  })
})

describe('SSIS Studio wide-screen and narrow-pane parameter and variable editor layout', () => {
  it('renders proportional colgroup and flexible inputs without exceeding 100% width in ProjectParamsTab and VariablesDock', async () => {
    const { host: paramsHost } = mount(createElement(ProjectParamsTab, {
      projectId: 'proj-z',
      projectName: 'ZetaStartup',
      loadParams: async () => ({
        projectKey: 'z-key',
        projectName: 'ZetaStartup',
        protectionLevel: 'DontSaveSensitive' as const,
        requiresPassword: false,
        locked: false,
        parameters: [{
          id: 'p1',
          name: 'DestinationConnectionString',
          dataType: 18,
          dataTypeName: 'String',
          ssisType: 'String',
          sensitive: false,
          required: true,
          hasValue: true,
          value: 'Server=prod-sql.corp.local;Database=AnalyticsDW;Encrypt=True;',
          description: 'Primary warehouse destination'
        }]
      }),
      saveParams: async () => ({ projectKey: 'z-key', projectName: 'ZetaStartup', protectionLevel: 'DontSaveSensitive' as const, requiresPassword: false, locked: false, parameters: [] }),
      setSecret: async () => true
    }))

    await flushMicrotasks()
    await vi.waitFor(() => {
      expect(paramsHost.querySelectorAll('table.ssis-params-grid colgroup col').length).toBe(8)
      expect(paramsHost.querySelector('input.ssis-val-input')).not.toBeNull()
    })

    const { host: varsHost } = mount(createElement(VariablesDock, {
      projectId: 'proj-z',
      packageId: 'pkg-1',
      packageName: 'Alpha.dtsx',
      loadVariables: async () => ({
        packageName: 'Alpha.dtsx',
        protectionLevel: 'DontSaveSensitive' as const,
        requiresPassword: false,
        locked: false,
        scopes: [{ id: 'pkg', name: 'Alpha', kind: 'package' as const, path: 'Package' }, { id: 'loop', name: 'Load Regions', kind: 'container' as const, path: 'Package\\Load Regions' }],
        variables: [{
          id: 'v1',
          dtsId: '{11111111-1111-4111-8111-111111111111}',
          scopeId: 'pkg',
          scopeName: 'Alpha',
          scopeKind: 'package' as const,
          namespace: 'User',
          name: 'ArchiveDirectoryPath',
          dataType: 8,
          dataTypeName: 'String',
          ssisType: 'DT_WSTR(4000)',
          value: '\\\\fileserver\\etl\\archive\\2026\\sales',
          hasValue: true,
          sensitive: false,
          readOnly: false,
          raiseChangedEvent: false,
          evaluateAsExpression: false,
          expression: '',
          evaluatedPreview: '\\\\fileserver\\etl\\archive\\2026\\sales',
          evaluationError: null
        }],
        systemVariables: [],
        projectParameters: [],
        packageParameters: []
      }),
      saveVariables: async () => ({ packageName: 'Alpha.dtsx', protectionLevel: 'DontSaveSensitive' as const, requiresPassword: false, locked: false, scopes: [], variables: [], systemVariables: [], projectParameters: [], packageParameters: [] })
    }))

    await flushMicrotasks()
    await vi.waitFor(() => {
      expect(varsHost.querySelectorAll('table.ssis-vars-grid colgroup col').length).toBe(7)
      expect(varsHost.querySelector('input.ssis-val-input')).not.toBeNull()
    })
    // The scope is said once, by its list, and the pane's main action never folds into More actions.
    const scopeCell = varsHost.querySelector('.ssis-scope-cell')!
    expect(scopeCell.querySelector('.ssis-pill')).toBeNull()
    expect(scopeCell.querySelector('select')!.title).toBe('Package scope: Package')
    const add = [...varsHost.querySelectorAll('button')].find(button => button.textContent === 'Add Variable')!
    expect(add.hasAttribute('data-overflow-item')).toBe(false)

    const styles = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(styles).toMatch(/\.ssis-grid-input\s*\{[^}]*width:\s*100%;[^}]*min-width:\s*0;[^}]*flex:\s*1 1 0;/)
    expect(styles).not.toMatch(/\.ssis-grid-input\s*\{[^}]*width:\s*122px;/)
    expect(styles).toMatch(/\.ssis-col-param-value\s*\{\s*width:\s*auto;\s*\}/)
    expect(styles).toMatch(/\.ssis-col-var-value\s*\{\s*width:\s*auto;\s*\}/)
  })
})

describe('SSIS Studio PR Diff visibility containment', () => {
  it('hides SemanticDiffView when visible={false} and leaves closing to the document tab', () => {
    const { host, rerender } = mount(createElement(SemanticDiffView, {
      workspace: sampleWorkspace,
      visible: true
    }))

    const root = host.querySelector('[data-testid="ssis-semantic-diff-view"]') as HTMLElement
    expect(root).not.toBeNull()
    expect(root.classList.contains('is-hidden')).toBe(false)
    expect(root.getAttribute('aria-hidden')).toBeNull()

    expect([...host.querySelectorAll('button')].filter(button => /close/i.test(`${button.textContent} ${button.getAttribute('aria-label')}`))).toEqual([])

    rerender(createElement(SemanticDiffView, {
      workspace: sampleWorkspace,
      visible: false
    }))
    expect(root.classList.contains('is-hidden')).toBe(true)
    expect(root.getAttribute('aria-hidden')).toBe('true')

    const styles = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(styles).toContain('.ssis-dock .dv-render-overlay[style*="visibility: hidden"]')
    expect(styles).toContain('.ssis-diff-view.is-hidden')
  })
})
