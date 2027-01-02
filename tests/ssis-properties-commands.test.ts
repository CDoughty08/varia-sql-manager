import { afterEach, describe, expect, it, vi } from 'vitest'
import { commandAllowsWorkspace } from '../src/shared/commands/catalog'
import { contextRecord } from '../src/shared/commands/context-keys'
import { defaultRules, platforms, workbenchRules, type Platform } from '../src/shared/commands/keybindings'
import { buildMenuModel } from '../src/shared/commands/menus'
import { evaluateWhen } from '../src/shared/commands/when'
import { CommandService } from '../src/renderer/src/core/commands'
import { shellContribution, type ShellHost, type SsisShellHost } from '../src/renderer/src/contributions/shell'
import { ssisStudioContribution } from '../src/renderer/src/contributions/ssis-studio'
import { targetKeys, type SsisCanvasTarget, type SsisExplorerTarget } from '../src/renderer/src/menus/targets'
import { registerSsisCanvasController, registerSsisDataViewerFindHandler, type SsisCanvasCommandHandler } from '../src/renderer/src/ssis-studio/canvas/canvas-registry'
import { SsisPropertiesStore } from '../src/renderer/src/ssis-studio/properties/properties-store'
import type { SsisDocumentService } from '../src/renderer/src/ssis-studio/SsisDocumentService'
import type { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import { workbenchFixture } from './fixtures/workbench'

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).forEach(fn => fn())
  vi.restoreAllMocks()
})

function resolveKey(chord: string, platform: Platform, overrides: Parameters<typeof contextRecord>[1]) {
  const keys = contextRecord(platform, overrides)
  const rules = workbenchRules(defaultRules(platform)).get(chord) ?? []
  return rules.find(rule =>
    commandAllowsWorkspace(rule.command, keys.activeWorkspace)
    && (!rule.when || evaluateWhen(rule.when, keys))
  )?.command
}

function visibleMenuIds(menu: 'ssisCanvas.context' | 'ssisExplorer.context', target: SsisCanvasTarget | SsisExplorerTarget) {
  const keys = contextRecord('win32', {
    activeWorkspace: 'ssis',
    ssisStudioEnabled: true,
    ssisSolutionOpen: true,
    ...targetKeys(target)
  })
  return buildMenuModel(menu, 'win32', defaultRules('win32'))
    .filter((entry): entry is Extract<typeof entry, { kind: 'command' }> => entry.kind === 'command')
    .filter(entry => !entry.when || evaluateWhen(entry.when, keys))
    .map(entry => entry.id)
}

it('requires an open viewer for Find in Live Data Viewer even with a solution open (UI-771)', async () => {
  const commands = new CommandService({
    state: () => contextRecord('win32', { activeWorkspace: 'ssis', ssisStudioEnabled: true, ssisSolutionOpen: true }),
    workspace: () => 'ssis'
  })
  const contribution = ssisStudioContribution({ commands, ssisStudio: { getSnapshot: () => ({}), subscribe: () => () => {} } as unknown as SsisStudioService, ssisDocuments: {} as SsisDocumentService })
  cleanups.push(() => contribution.dispose())
  const id = 'ssisDataViewer.find'
  expect(commands.isEnabled(id)).toBe(false)
  const find = vi.fn()
  const close = registerSsisDataViewerFindHandler(find, { packageId: 'pkg' })
  cleanups.push(close)
  expect(commands.isEnabled(id)).toBe(true)
  expect(await commands.execute(id, undefined, 'palette')).toBe(true)
  close()
  expect(commands.isEnabled(id)).toBe(false)
  expect(await commands.execute(id, undefined, 'palette')).toBe(false)
  expect(find).toHaveBeenCalledTimes(1)
})

describe('the arrow keys of an SSIS canvas', () => {
  it('step and move in the direction of their name', async () => {
    const commands = new CommandService({ state: () => contextRecord('win32', { activeWorkspace: 'ssis', ssisStudioEnabled: true, ssisSolutionOpen: true, ssisCanvasFocus: true }), workspace: () => 'ssis' })
    const contribution = ssisStudioContribution({ commands, ssisStudio: { getSnapshot: () => ({}), subscribe: () => () => {} } as unknown as SsisStudioService, ssisDocuments: {} as SsisDocumentService })
    cleanups.push(() => contribution.dispose())
    const nudgeSelection = vi.fn(), selectBeside = vi.fn()
    cleanups.push(registerSsisCanvasController({ packageId: 'pkg-1', nudgeSelection, selectBeside } as unknown as SsisCanvasCommandHandler))
    const target: SsisCanvasTarget = { kind: 'ssisCanvas', packageId: 'pkg-1', scopeKey: 'Package', targetKind: 'canvas' }
    for (const id of ['ssisCanvas.selectNext', 'ssisCanvas.selectPrevious'] as const) await commands.execute(id, { target }, 'keybinding')
    expect(selectBeside.mock.calls).toEqual([[1], [-1]])
    for (const id of ['ssisCanvas.nudgeUp', 'ssisCanvas.nudgeRight', 'ssisCanvas.nudgeDownLarge', 'ssisCanvas.nudgeLeftLarge'] as const) await commands.execute(id, { target }, 'keybinding')
    await commands.execute('ssisCanvas.nudgeLeft', { target, repeat: true }, 'keybinding')
    expect(nudgeSelection.mock.calls).toEqual([[0, -8, undefined], [8, 0, undefined], [0, 32, undefined], [-32, 0, undefined], [-8, 0, true]])
  })
})

describe('SSIS Studio unified Properties commands & keybindings', () => {
  it('binds F4 and Alt+Enter to ssisWindow.properties only in SSIS Studio and keeps Alt+Enter out of editors and text inputs', () => {
    for (const platform of platforms) {
      expect(resolveKey('f4', platform, { activeWorkspace: 'ssis' })).toBe('ssisWindow.properties')
      expect(resolveKey('f4', platform, { activeWorkspace: 'ssis', ssisCanvasFocus: true })).toBe('ssisWindow.properties')
      expect(resolveKey('f4', platform, { activeWorkspace: 'sql' })).toBeUndefined()
      expect(resolveKey('f4', platform, { activeWorkspace: 'sql', designerFocus: true })).toBe('tableDesigner.properties')

      expect(resolveKey('alt+enter', platform, { activeWorkspace: 'ssis' })).toBe('ssisWindow.properties')
      expect(resolveKey('alt+enter', platform, { activeWorkspace: 'ssis', ssisCanvasFocus: true })).toBe('ssisWindow.properties')
      expect(resolveKey('alt+enter', platform, { activeWorkspace: 'ssis', editorFocus: true })).toBeUndefined()
      expect(resolveKey('alt+enter', platform, { activeWorkspace: 'ssis', textInputFocus: true })).toBeUndefined()
      expect(resolveKey('alt+enter', platform, { activeWorkspace: 'sql' })).toBeUndefined()
    }
  })

  it('reveals Properties with focus, Column Lineage with raise, and tabs panes with Properties or Column Lineage', async () => {
    const wb = workbenchFixture()
    cleanups.push(wb.dispose)
    const commands = new CommandService({
      state: () => contextRecord('win32', { activeWorkspace: 'ssis', ssisStudioEnabled: true, ssisSolutionOpen: true }),
      workspace: () => 'ssis'
    })
    const ssisHost: SsisShellHost = {
      reveal: vi.fn(),
      manageLayouts: vi.fn(),
      resetLayout: vi.fn(),
      closePane: vi.fn(),
      paneLocation: vi.fn(() => 'grid' as const),
      dockPaneAt: vi.fn(),
      tabPaneWith: vi.fn(),
      movePaneToWindow: vi.fn(),
      movePaneToMainWindow: vi.fn(),
      canPopOut: vi.fn(() => true)
    }
    const sqlHost = {
      disconnect: vi.fn(),
      removeConnection: vi.fn(),
      reveal: vi.fn(),
      manageLayouts: vi.fn(),
      resetLayout: vi.fn(),
      showConnect: vi.fn(),
      reconnect: vi.fn(),
      editEnvironment: vi.fn(),
      closePane: vi.fn(),
      paneLocation: vi.fn(() => 'grid' as const),
      dockPaneAt: vi.fn(),
      tabPaneWith: vi.fn(),
      movePaneToWindow: vi.fn(),
      movePaneToMainWindow: vi.fn()
    } satisfies ShellHost
    const reg = shellContribution({
      commands,
      documents: wb.documents,
      quickInput: wb.quickInput,
      connections: wb.connections,
      queries: wb.queries,
      output: wb.output,
      results: wb.results,
      notifications: wb.notifications,
      shellOptions: wb.shellOptions,
      longRuns: wb.longRuns,
      workspace: wb.workspace,
      ssisPanes: wb.ssisPanes
    }, sqlHost, () => ssisHost)
    cleanups.push(() => reg.dispose())

    await expect(commands.execute('ssisWindow.properties', undefined, 'keybinding')).resolves.toBe(true)
    expect(ssisHost.reveal).toHaveBeenCalledWith('properties', { focus: true })

    await expect(commands.execute('ssisWindow.columnLineage', undefined, 'menu')).resolves.toBe(true)
    expect(ssisHost.reveal).toHaveBeenCalledWith('columnLineage', { focus: true })
    // Every panel the Window menu opens has the keyboard.
    for (const pane of ['solutionExplorer', 'variables', 'search'] as const) {
      await expect(commands.execute(`ssisWindow.${pane}`, undefined, 'menu')).resolves.toBe(true)
      expect(ssisHost.reveal).toHaveBeenLastCalledWith(pane, { focus: true })
    }
    // When a pane is visible, invoking its ssisWindow.* command toggles it closed.
    wb.ssisPanes.set(
      { solutionExplorer: true, editor: true, variables: true, search: false, properties: true, columnLineage: false },
      { solutionExplorer: 'grid', editor: 'grid', variables: 'grid', search: 'closed', properties: 'grid', columnLineage: 'closed' }
    )
    await expect(commands.execute('ssisWindow.properties', undefined, 'menu')).resolves.toBe(true)
    expect(ssisHost.closePane).toHaveBeenCalledWith('properties')
    await expect(commands.execute('ssisWindow.variables', undefined, 'menu')).resolves.toBe(true)
    expect(ssisHost.closePane).toHaveBeenCalledWith('variables')

    const fromExplorer = { target: { kind: 'dockTab' as const, pane: 'solutionExplorer' as const, popout: false, workspace: 'ssis' as const } }
    const fromProperties = { target: { kind: 'dockTab' as const, pane: 'properties' as const, popout: false, workspace: 'ssis' as const } }
    const fromLineage = { target: { kind: 'dockTab' as const, pane: 'columnLineage' as const, popout: false, workspace: 'ssis' as const } }

    expect(commands.isEnabled('pane.tabWithProperties', fromProperties)).toBe(false)
    await expect(commands.execute('pane.tabWithProperties', fromExplorer, 'menu')).resolves.toBe(true)
    expect(ssisHost.tabPaneWith).toHaveBeenCalledWith('solutionExplorer', 'properties')

    expect(commands.isEnabled('pane.tabWithColumnLineage', fromLineage)).toBe(false)
    await expect(commands.execute('pane.tabWithColumnLineage', fromProperties, 'menu')).resolves.toBe(true)
    expect(ssisHost.tabPaneWith).toHaveBeenCalledWith('properties', 'columnLineage')
  })

  it('places ssisCanvas.openProperties in the last group for every canvas target kind and forwards to the canvas controller', async () => {
    for (const isDataFlow of [false, true]) {
      for (const targetKind of ['canvas', 'task', 'container', 'constraint'] as const) {
        const ids = visibleMenuIds('ssisCanvas.context', {
          kind: 'ssisCanvas',
          packageId: 'pkg-1',
          scopeKey: 'Package',
          targetKind,
          isDataFlow
        })
        expect(ids.at(-1), `isDataFlow=${isDataFlow} targetKind=${targetKind}`).toBe('ssisCanvas.openProperties')
      }
    }

    const commands = new CommandService()
    const openProperties = vi.fn()
    const controller: SsisCanvasCommandHandler = {
      packageId: 'pkg-1',
      undo: vi.fn(),
      redo: vi.fn(),
      save: vi.fn(),
      deleteSelection: vi.fn(),
      selectAll: vi.fn(),
      zoomFit: vi.fn(),
      zoomIn: vi.fn(),
      zoomOut: vi.fn(),
      autoLayout: vi.fn(),
      renameSelected: vi.fn(),
      toggleDisable: vi.fn(),
      toggleCollapse: vi.fn(),
      setConstraintValue: vi.fn(),
      toggleConstraintLogicalAnd: vi.fn(),
      openEventHandlers: vi.fn(),
      openProperties
    }
    cleanups.push(registerSsisCanvasController(controller, { activate: true }))
    const properties = new SsisPropertiesStore()
    cleanups.push(() => properties.dispose())
    const ssisStudio = { getSnapshot: () => ({ workspace: { kind: 'none', hostState: { supported: false } }, winFormsSession: null }) } as unknown as SsisStudioService
    const ssisDocuments = { properties } as unknown as SsisDocumentService
    const reg = ssisStudioContribution({ commands, ssisStudio, ssisDocuments })
    cleanups.push(() => reg.dispose())

    await commands.run('ssisCanvas.openProperties', {
      target: { kind: 'ssisCanvas', packageId: 'pkg-1', scopeKey: 'Package', targetKind: 'task', nodeId: 'exec-42', constraintId: 'pc-7' }
    })
    expect(openProperties).toHaveBeenCalledWith('exec-42', 'pc-7')
  })

  it('places ssisStudio.openProperties on project, package and connection nodes only and opens exact SsisPropertyTarget values', async () => {
    for (const nodeKind of ['project', 'package', 'connection'] as const) {
      const ids = visibleMenuIds('ssisExplorer.context', {
        kind: 'ssisExplorer',
        nodeKind,
        rootId: 'sol-1',
        projectId: 'proj-1',
        packageId: nodeKind === 'package' ? 'pkg-1' : undefined,
        connectionId: nodeKind === 'connection' ? 'cm-raw-id' : undefined,
        projectState: 'loaded'
      })
      expect(ids.at(-1), nodeKind).toBe('ssisStudio.openProperties')
    }
    for (const nodeKind of ['solution', 'folder', 'param', 'script', 'sidecar', 'blueprint', 'favorite'] as const) {
      const ids = visibleMenuIds('ssisExplorer.context', {
        kind: 'ssisExplorer',
        nodeKind,
        rootId: 'sol-1',
        folderKind: nodeKind === 'folder' ? 'packages' : undefined
      })
      expect(ids, nodeKind).not.toContain('ssisStudio.openProperties')
    }

    const commands = new CommandService()
    const properties = new SsisPropertiesStore()
    cleanups.push(() => properties.dispose())
    const openSpy = vi.spyOn(properties, 'open')

    const project = {
      id: 'proj-1',
      name: 'SalesEtl',
      packages: [{ id: 'pkg-1', name: 'LoadSales.dtsx' }],
      connectionManagers: [{ id: 'cm-summary-9', name: 'ReportingDb' }]
    }
    const ssisStudio = {
      projectById: (id: string) => (id === 'proj-1' ? project : undefined),
      solutionForPackage: (pkgId: string) => {
        if (pkgId === 'pkg-standalone') return { standalonePackage: { id: 'pkg-standalone', name: 'AdHoc.dtsx' }, projects: [] }
        if (pkgId === 'pkg-1') return { projects: [project] }
        return undefined
      }
    } as unknown as SsisStudioService
    const ssisDocuments = { properties } as unknown as SsisDocumentService
    const reg = ssisStudioContribution({ commands, ssisStudio, ssisDocuments })
    cleanups.push(() => reg.dispose())

    await commands.run('ssisStudio.openProperties', {
      target: { kind: 'ssisExplorer', nodeKind: 'project', rootId: 'sol-1', projectId: 'proj-1' }
    })
    expect(openSpy).toHaveBeenLastCalledWith({ kind: 'project', projectId: 'proj-1', projectName: 'SalesEtl' })

    await commands.run('ssisStudio.openProperties', {
      target: { kind: 'ssisExplorer', nodeKind: 'package', rootId: 'sol-1', projectId: 'proj-1', packageId: 'pkg-1' }
    })
    expect(openSpy).toHaveBeenLastCalledWith({ kind: 'package', packageId: 'pkg-1', projectId: 'proj-1', packageName: 'LoadSales.dtsx' })

    await commands.run('ssisStudio.openProperties', {
      target: { kind: 'ssisExplorer', nodeKind: 'package', rootId: 'sol-2', packageId: 'pkg-standalone' }
    })
    expect(openSpy).toHaveBeenLastCalledWith({ kind: 'package', packageId: 'pkg-standalone', packageName: 'AdHoc.dtsx' })
    expect(openSpy.mock.lastCall?.[0]).not.toHaveProperty('projectId')

    await commands.run('ssisStudio.openProperties', {
      target: { kind: 'ssisExplorer', nodeKind: 'connection', rootId: 'sol-1', projectId: 'proj-1', connectionId: 'cm-summary-9' }
    })
    expect(openSpy).toHaveBeenLastCalledWith({
      kind: 'connection',
      projectId: 'proj-1',
      connectionId: 'cm-summary-9',
      connectionName: 'ReportingDb'
    })
  })
})
