import { afterEach, describe, expect, it, vi } from 'vitest'
import { actionPromptBox } from '../src/shared/actions/prompts'
import { commandAllowsWorkspace, type CommandId } from '../src/shared/commands/catalog'
import { contextRecord } from '../src/shared/commands/context-keys'
import { defaultWorkspaceLayout, mergeHiddenPopoutLayout } from '../src/shared/layouts'
import { ssisReloadWarningSuffix } from '../src/main/action-prompts'
import { applicationMenuTemplate, type ApplicationMenuActions } from '../src/main/application-menu'
import { NativeMenuBridge, type MenuLike } from '../src/main/native-menu'
import { SsisScriptEditorHost } from '../src/main/ssis-studio/script-lang-ipc'
import { CommandService } from '../src/renderer/src/core/commands'
import { KeybindingService } from '../src/renderer/src/core/keybindings'
import { computeMenuState, MenuStatePublisher } from '../src/renderer/src/core/menu-state'
import { shouldPreventWorkbenchUnload, withSqlWorkspace } from '../src/renderer/src/services/workspace'
import { countLiveSqlConnections } from '../src/renderer/src/services/connection-availability'
import { editContribution } from '../src/renderer/src/contributions/edit'
import { filesContribution } from '../src/renderer/src/contributions/files'
import { helpContribution } from '../src/renderer/src/contributions/help'
import { paletteContribution } from '../src/renderer/src/contributions/palette'
import { updatesContribution } from '../src/renderer/src/contributions/updates'
import { MenuTargetService } from '../src/renderer/src/menus/targets'
import { MenuService } from '../src/renderer/src/menus/MenuService'
import { busyRequestNotice, planConnectRequest } from '../src/renderer/src/connect-form'
import { CatalogPropertiesService } from '../src/renderer/src/ssis/CatalogPropertiesService'
import { SsisWatchedService } from '../src/renderer/src/ssis/SsisWatchedService'
import { openWatchedSsisExecution } from '../src/renderer/src/ssis/SsisExecutionStatus'
import { openAgentJobActivity } from '../src/renderer/src/agent/AgentJobStatus'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import { registerSsisCanvasController } from '../src/renderer/src/ssis-studio/canvas/canvas-registry'
import { keepFocusIn } from '../src/renderer/src/ssis/SsisProperties'
import { LongRunService } from '../src/renderer/src/services/long-runs'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import type { SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'
import type { SsisExecutionEvent } from '../src/shared/ssis-studio/execution'
import type { ProviderConnectionOptions } from '../src/shared/contracts'
import { windows } from '../src/renderer/src/core/windows'
import { fakeDocument } from './fixtures/elements'
import { connectionInfo, connectionOptions, workbenchFixture } from './fixtures/workbench'

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).forEach(fn => fn())
  vi.restoreAllMocks()
})

const blankSql: ProviderConnectionOptions = {
  provider: 'sqlserver',
  server: '',
  database: '',
  authentication: 'windows',
  encrypt: 'mandatory',
  trustServerCertificate: false
}

const makeWorkspace = (overrides: Partial<SsisWorkspaceSnapshot> = {}): SsisWorkspaceSnapshot => ({
  kind: 'solution',
  solutionId: 'sol-1',
  name: 'ETL.sln',
  displayLocation: 'C:\\work',
  trusted: true,
  vaultAvailable: true,
  hostState: { supported: true, status: 'standby' },
  projects: [{
    id: 'proj-1',
    name: 'Orders',
    relativePath: 'Orders\\Orders.dtproj',
    projectKey: 'proj-key-1',
    isExternal: false,
    deploymentModel: 'Project',
    targetServerVersion: 'SQLServer2022',
    protectionLevel: 'DontSaveSensitive',
    state: 'loaded',
    startup: true,
    trusted: true,
    requiresPassword: false,
    vaultUnlocked: false,
    hasProjectParams: false,
    projectParamCount: 0,
    sensitiveParamCount: 0,
    packages: [{ id: 'pkg-1', name: 'Load.dtsx', relativePath: 'Load.dtsx', entryPoint: true, protectionLevel: 'DontSaveSensitive', executableCount: 1, hasLayoutSidecar: false }],
    connectionManagers: [],
    externalScripts: [],
    variaLayouts: []
  }],
  ...overrides
})

describe('C-01 & C-02: SSIS Studio workspace command scoping', () => {
  it('allows all LiveOutput DataViewerGrid output.* commands in SSIS Studio', () => {
    const liveOutputCommands: readonly CommandId[] = [
      'output.copy', 'output.copyWithHeaders', 'output.copyRaw', 'output.copyAsQuotedTsv',
      'output.copyAsCsv', 'output.copyAsJson', 'output.copyColumnName', 'output.selectAll',
      'output.saveResultsAs', 'output.showSpaces', 'output.showAllWhitespace',
      'output.sortAscending', 'output.sortDescending', 'output.thenSortAscending',
      'output.thenSortDescending', 'output.clearSort', 'output.fitColumn',
      'output.filterColumnValues', 'output.clearFilters'
    ]
    for (const id of liveOutputCommands) {
      expect(commandAllowsWorkspace(id, 'ssis'), id).toBe(true)
      expect(commandAllowsWorkspace(id, 'sql'), id).toBe(true)
    }
  })

  it('allows global Connect, Reconnect, Theme, AutoRecover, Restart Backend, and Help commands in SSIS Studio', () => {
    const globalCommands: readonly CommandId[] = [
      'connection.connect', 'connection.reconnect', 'connection.reconnectAll',
      'backend.restart', 'file.autoRecoverNow',
      'preferences.setTheme', 'preferences.colorTheme', 'preferences.createTheme',
      'preferences.openThemesFolder', 'preferences.reloadThemes',
      'help.gettingStarted', 'help.openGuide', 'help.about', 'help.openProject',
      'help.reportIssue', 'help.viewLicense', 'help.viewThirdPartyNotices', 'help.clearEntraTokenCache', 'help.copyDiagnostics',
      'help.checkForUpdates', 'help.downloadUpdate', 'help.restartToUpdate',
      'help.releaseNotes', 'help.openDownloads'
    ]
    for (const id of globalCommands) {
      expect(commandAllowsWorkspace(id, 'ssis'), id).toBe(true)
    }
  })

  it('switches to SQL workspace via withSqlWorkspace when Help or Release Notes tabs open from SSIS Studio', async () => {
    const workspace = {
      active: 'ssis' as 'sql' | 'ssis',
      switchTo(next: 'sql' | 'ssis') { this.active = next; return true }
    }
    const openedHelp: string[] = []
    const openedNotes: (string | undefined)[] = []
    const commands = new CommandService({ state: () => contextRecord('win32', { activeWorkspace: workspace.active }) })
    cleanups.push(() => commands.dispose())
    const h = helpContribution({
      commands,
      events: { emit: () => {} } as never,
      help: { open: withSqlWorkspace(workspace, (id?: string) => { openedHelp.push(id ?? '') }) }
    }, { clearEntraTokenCache: vi.fn(), openProductLink: vi.fn(), openProductDocument: vi.fn() })
    const u = updatesContribution({
      commands,
      notifications: { notify: () => {} } as never,
      updates: { getSnapshot: () => ({ status: 'idle' }), subscribe: () => () => {} } as never,
      releaseNotes: { open: withSqlWorkspace(workspace, (v?: string) => { openedNotes.push(v) }) } as never
    }, { checkForUpdates: vi.fn(), downloadUpdate: vi.fn(), restartToUpdate: vi.fn(), openReleasesPage: vi.fn() })
    cleanups.push(() => h.dispose(), () => u.dispose())

    expect(await commands.execute('help.gettingStarted', undefined, 'menu')).toBe(true)
    expect(workspace.active).toBe('sql')
    expect(openedHelp).toEqual([''])

    workspace.active = 'ssis'
    expect(await commands.execute('help.releaseNotes', { releaseVersion: '0.10.1' }, 'menu')).toBe(true)
    expect(workspace.active).toBe('sql')
    expect(openedNotes).toEqual(['0.10.1'])
  })
})

describe('C-03: Popout SQL window commands, keybindings, and context menus while main window is in SSIS Studio', () => {
  it('forwards popout workspace="sql" from KeybindingService into CommandService.execute', () => {
    let executedArgs: unknown
    const state = contextRecord('win32', { activeWorkspace: 'ssis', activeDocumentIsQuery: true, activeDocumentConnected: true, editorFocus: true, queryRunning: false })
    const commands = new CommandService({ state: () => state })
    commands.register('query.execute', { run: args => { executedArgs = args } })
    const keybindings = new KeybindingService({
      platform: 'win32',
      commands,
      context: { get: () => state },
      modalOpen: () => false,
      editorHasTextFocus: () => false,
      workspace: () => 'sql'
    })
    cleanups.push(() => { keybindings.dispose(); commands.dispose() })

    keybindings.handleKeyDown({
      key: 'F5', code: 'F5', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false,
      defaultPrevented: false, repeat: false, isComposing: false, keyCode: 116,
      preventDefault: () => {}, stopPropagation: () => {}
    })
    expect(executedArgs).toMatchObject({ state: { activeWorkspace: 'sql' } })
  })

  it('resolves popout context menus with activeWorkspace="sql" while keeping menubar menus on main window workspace', () => {
    const fixture = workbenchFixture({ platform: 'win32' })
    cleanups.push(fixture.dispose)
    const tab = fixture.documents.create('one.sql', 'SELECT 1', 'master', 'server-a')
    fixture.connections.add(connectionInfo('server-a'), connectionOptions)
    fixture.workspace.switchTo('ssis')

    const popoutDoc = fakeDocument()
    const items = fixture.menus.resolve('editor.context', { kind: 'editor', tabId: tab.id }, popoutDoc as unknown as Document)
    const executeItem = items.find(item => item.kind === 'command' && item.id === 'query.execute')
    expect(executeItem).toBeDefined()
    expect(executeItem?.kind === 'command' && executeItem.enabled).toBe(true)
    expect(executeItem?.kind === 'command' && executeItem.args?.state?.activeWorkspace).toBe('sql')

    // MenuStatePublisher still reflects main window's activeWorkspace ('ssis'), even if CommandService overrides for popouts.
    const sent: unknown[] = []
    const popoutCommands = new CommandService({
      state: () => fixture.context.getState(),
      workspace: () => 'sql'
    })
    cleanups.push(() => popoutCommands.dispose())
    const state = computeMenuState(popoutCommands, { activeWorkspace: 'ssis' })
    expect(state.checked).toContain('workspace.switchSsis')
    const publisher = new MenuStatePublisher({
      commands: popoutCommands,
      context: fixture.context,
      send: value => sent.push(value)
    })
    cleanups.push(() => publisher.dispose())
    publisher.flush()
    expect((sent[0] as { checked: string[] }).checked).toContain('workspace.switchSsis')
  })

  it('keeps popout file.save/saveAll/close and F1 Command Palette in SQL workspace while main is in SSIS Studio', async () => {
    const sqlSaved: string[] = []
    const ssisSaved: string[] = []
    let popoutActive = true
    const commands = new CommandService({
      state: () => contextRecord('win32', { activeWorkspace: 'ssis', hasActiveDocument: true, anyDocumentDirty: true, activeDocumentIsQuery: true, activeDocumentConnected: true, ssisSolutionOpen: true }),
      workspace: () => (popoutActive ? 'sql' : 'ssis')
    })
    cleanups.push(() => commands.dispose())
    const fSub = filesContribution({
      files: {
        canRun: () => true,
        canSave: () => true,
        save: async () => { sqlSaved.push('save'); return true },
        canSaveAll: () => true,
        saveAll: async () => { sqlSaved.push('saveAll'); return true },
        canClose: () => true,
        close: async () => { sqlSaved.push('close'); return true },
        closeMany: vi.fn(), newFile: vi.fn(), open: vi.fn(), openRecent: vi.fn()
      } as never,
      commands,
      documents: { getSnapshot: () => ({ documents: [{ id: 'tab-1' }], activeId: 'tab-1' }), get: () => undefined, active: { id: 'tab-1' }, canReopenClosed: () => false, reopenClosed: vi.fn(), defaultDatabase: () => 'master', focusActive: vi.fn() } as never,
      context: { get: () => contextRecord('win32', { activeWorkspace: 'ssis', ssisSolutionOpen: true, hasActiveDocument: true, anyDocumentDirty: true }) },
      explorer: { queryTarget: () => undefined, target: () => undefined },
      connections: { get: () => undefined, live: () => [] },
      ssisStudio: {
        canSaveActive: () => false,
        saveActive: async () => { ssisSaved.push('save'); return true },
        hasDirtyDocuments: () => false,
        saveAllDirty: async () => { ssisSaved.push('saveAll'); return true },
        canCloseActive: () => false,
        closeActiveTab: async () => { ssisSaved.push('close'); return true }
      }
    }, { writeClipboardText: vi.fn(), revealSqlFile: vi.fn() })
    cleanups.push(() => fSub.dispose())

    // Popout SQL window active: filesContribution must route to SQL files, never SSIS Studio.
    expect(commands.isEnabled('file.save')).toBe(true)
    expect(commands.titleFor('file.close')).toBeUndefined()
    expect(await commands.execute('file.save', undefined, 'toolbar')).toBe(true)
    expect(await commands.execute('file.saveAll', undefined, 'toolbar')).toBe(true)
    expect(await commands.execute('file.close', undefined, 'toolbar')).toBe(true)
    expect(sqlSaved).toEqual(['save', 'saveAll', 'close'])
    expect(ssisSaved).toEqual([])

    // Main window active in SSIS Studio: dynamic title becomes "Close Tab".
    popoutActive = false
    expect(commands.titleFor('file.close')).toBe('Close Tab')

    // Command Palette in popout SQL window lists SQL-only commands while main is in SSIS Studio.
    popoutActive = true
    commands.register('query.execute', { run: () => {} })
    const shownPalettes: Array<{ items: readonly { id: string }[] }> = []
    const pSub = paletteContribution({
      commands,
      keybindings: { lookup: () => undefined },
      quickInput: { show: (req: { items: readonly { id: string }[] }) => { shownPalettes.push(req) } },
      documents: { getSnapshot: () => ({ documents: [], activeId: '' }), subscribe: () => () => {} },
      connections: { getSnapshot: () => [], get: () => undefined },
      explorer: { getSnapshot: () => ({}) },
      events: { subscribe: () => ({ dispose: () => {} }) },
      history: { rank: () => 0, record: () => {} },
      recentFiles: { getSnapshot: () => [] },
      workspace: { active: 'ssis' }
    } as never)
    cleanups.push(() => pSub.dispose())
    expect(await commands.execute('workbench.showCommands', undefined, 'keybinding')).toBe(true)
    expect(shownPalettes[0]?.items.some(item => item.id === 'query.execute')).toBe(true)
  })

  it('pins main menubar resolution to SSIS workspace and renders File > Close Tab even after popout focus', async () => {
    const ssisService = new SsisStudioService({
      platform: 'win32',
      confirmClose: vi.fn(async () => ({ ok: true as const, value: 'discard' as const })),
      ssisStudio: {
        getWorkspace: async () => ({ ok: true as const, value: makeWorkspace() }),
        listRecent: async () => ({ ok: true as const, value: [] }),
        listVault: async () => ({ ok: true as const, value: { available: false, entries: [] } }),
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {}
      } as never
    })
    cleanups.push(() => ssisService.dispose())
    await vi.waitFor(() => expect(ssisService.getSnapshot().workspace.kind).toBe('solution'))
    ssisService.openPackage({ id: 'pkg-1', name: 'Load.dtsx', projectId: 'proj-1' })

    const baseState = contextRecord('win32', { activeWorkspace: 'ssis', ssisSolutionOpen: true, hasActiveDocument: true })
    // Simulate a popout SQL window having been focused right before clicking main menubar.
    const commands = new CommandService({ state: () => baseState, workspace: () => 'sql' })
    cleanups.push(() => commands.dispose())
    const fSub = filesContribution({
      files: { canRun: () => true, canSave: () => false, save: vi.fn(), canSaveAll: () => false, saveAll: vi.fn(), canClose: () => false, close: vi.fn(), closeMany: vi.fn(), newFile: vi.fn(), open: vi.fn(), openRecent: vi.fn() } as never,
      commands,
      documents: { getSnapshot: () => ({ documents: [], activeId: '' }), get: () => undefined, active: undefined, canReopenClosed: () => false, reopenClosed: vi.fn(), defaultDatabase: () => 'master', focusActive: vi.fn() } as never,
      context: { get: () => baseState },
      explorer: { queryTarget: () => undefined, target: () => undefined },
      connections: { get: () => undefined, live: () => [] },
      ssisStudio: ssisService
    }, { writeClipboardText: vi.fn(), revealSqlFile: vi.fn() })
    cleanups.push(() => fSub.dispose())

    const menus = new MenuService({
      platform: 'win32',
      commands,
      context: { getState: () => baseState },
      keybindings: { lookup: () => undefined },
      theme: { state: { revision: 0, preference: { version: 1, mode: 'dark', darkTheme: 'varia-dark', lightTheme: 'varia-light' }, active: { id: 'varia-dark', name: 'Varia Dark', type: 'dark', colors: {}, monaco: { base: 'vs-dark', inherit: true, rules: [], colors: {} } }, fallback: false, themes: [], problems: [], problemsOmitted: 0, noticeId: 0 }, preview: () => {}, endPreview: () => {}, receive: () => {}, reload: async () => {}, openFolder: async () => {} } as never,
      focus: { capture: () => undefined, restore: () => {} },
      modalOpen: () => false
    })
    cleanups.push(() => menus.dispose())

    const items = menus.resolve('file')
    const closeItem = items.find(item => item.kind === 'command' && item.id === 'file.close')
    expect(closeItem).toBeDefined()
    expect(closeItem?.kind === 'command' && closeItem.title).toBe('Close Tab')
    expect(closeItem?.kind === 'command' && closeItem.enabled).toBe(true)
    expect(closeItem?.kind === 'command' && closeItem.args?.state?.activeWorkspace).toBe('ssis')
  })
})

describe('M-27: Query menu disabled in SSIS Studio, SSIS File > Save/Save All/Close, and BigQuery count exclusion', () => {
  it('does not open the Query menu from the Windows/Linux menubar or with Alt+Q in SSIS Studio', () => {
    const fixture = workbenchFixture({ platform: 'win32' })
    cleanups.push(fixture.dispose)
    expect(fixture.menus.visibleMenubarIds()).toContain('query')

    fixture.workspace.switchTo('ssis')
    expect(fixture.menus.visibleMenubarIds()).not.toContain('query')

    const altQ = {
      key: 'q', code: 'KeyQ', ctrlKey: false, shiftKey: false, altKey: true, metaKey: false,
      defaultPrevented: false, repeat: false, isComposing: false, keyCode: 81,
      preventDefault: vi.fn(), stopPropagation: vi.fn()
    }
    expect(fixture.menus.handleAccessKey('alt+q', altQ)).toBe(false)
    expect(fixture.menus.controller.view.menubar.open).toBeNull()

    // ArrowRight from View skips Query and lands on Tools.
    fixture.menus.controller.focusMenubar('view')
    fixture.menus.controller.key({ key: 'ArrowRight', code: 'ArrowRight', alt: false, ctrl: false, meta: false, shift: false, repeat: false })
    expect(fixture.menus.controller.view.menubar.focused).toBe('tools')
  })

  it('omits menu.query in macOS native applicationMenuTemplate when workspace is ssis and rebuilds via NativeMenuBridge', () => {
    const actions: ApplicationMenuActions = {
      command: () => {}, zoom: () => {}, isChecked: () => false, pageHasKeyFocus: () => true, sendActionToFirstResponder: () => {},
      setTheme: () => {}, createTheme: () => {}, openThemesFolder: () => {}, reloadThemes: () => {}, openRecent: () => {}, clearRecent: () => {}
    }
    const theme = { preference: { version: 1 as const, mode: 'dark' as const, darkTheme: 'varia-dark', lightTheme: 'varia-light' }, themes: [] }
    const sqlMenus = applicationMenuTemplate({ theme, workspace: 'sql' }, actions, 'darwin')
    const ssisMenus = applicationMenuTemplate({ theme, workspace: 'ssis' }, actions, 'darwin')
    expect(sqlMenus.some(item => item.id === 'menu.query')).toBe(true)
    expect(ssisMenus.some(item => item.id === 'menu.query')).toBe(false)
    const sqlFileSub = (sqlMenus.find(item => item.id === 'menu.file')?.submenu ?? []) as { id?: string; label?: string }[]
    const ssisFileSub = (ssisMenus.find(item => item.id === 'menu.file')?.submenu ?? []) as { id?: string; label?: string }[]
    expect(sqlFileSub.find(item => item.id === 'file.close')?.label).toBe('Close Query')
    expect(ssisFileSub.find(item => item.id === 'file.close')?.label).toBe('Close Tab')

    const builtWorkspaces: string[] = []
    const bridge = new NativeMenuBridge({
      build: workspace => {
        builtWorkspaces.push(workspace)
        return { items: [] } as MenuLike
      },
      install: () => {}
    })
    bridge.rebuild()
    expect(builtWorkspaces).toEqual(['sql'])
    bridge.applyState({ disabled: [], checked: ['workspace.switchSsis'] })
    expect(builtWorkspaces).toEqual(['sql', 'ssis'])
    bridge.applyState({ disabled: [], checked: ['workspace.switchSql'] })
    expect(builtWorkspaces).toEqual(['sql', 'ssis', 'sql'])
  })

  it('delegates file.save, file.saveAll, and file.close to SsisStudioService when in SSIS Studio', async () => {
    const saved: string[] = []
    const closed: string[] = []
    const commands = new CommandService({ state: () => contextRecord('win32', { activeWorkspace: 'ssis', ssisSolutionOpen: true, hasActiveDocument: true, anyDocumentDirty: true }) })
    cleanups.push(() => commands.dispose())
    const ssisStudio = {
      canSaveActive: () => true,
      saveActive: async () => { saved.push('active'); return true },
      hasDirtyDocuments: () => true,
      saveAllDirty: async () => { saved.push('all'); return true },
      canCloseActive: () => true,
      closeActiveTab: async () => { closed.push('active'); return true }
    }
    const sub = filesContribution({
      files: { canRun: () => true, canSave: () => false, save: vi.fn(), canSaveAll: () => false, saveAll: vi.fn(), canClose: () => false, close: vi.fn(), closeMany: vi.fn(), newFile: vi.fn(), open: vi.fn(), openRecent: vi.fn() } as never,
      commands,
      documents: { getSnapshot: () => ({ documents: [], activeId: '' }), get: () => undefined, active: undefined, canReopenClosed: () => false, reopenClosed: vi.fn(), defaultDatabase: () => 'master', focusActive: vi.fn() } as never,
      context: { get: () => contextRecord('win32', { activeWorkspace: 'ssis', ssisSolutionOpen: true, hasActiveDocument: true, anyDocumentDirty: true }) },
      explorer: { queryTarget: () => undefined, target: () => undefined },
      connections: { get: () => undefined, live: () => [] },
      ssisStudio
    }, { writeClipboardText: vi.fn(), revealSqlFile: vi.fn() })
    cleanups.push(() => sub.dispose())

    expect(await commands.execute('file.save', undefined, 'menu')).toBe(true)
    expect(await commands.execute('file.saveAll', undefined, 'menu')).toBe(true)
    expect(await commands.execute('file.close', undefined, 'menu')).toBe(true)
    expect(saved).toEqual(['active', 'all'])
    expect(closed).toEqual(['active'])
  })

  it('excludes BigQuery live connections via countLiveSqlConnections used by Shell StartPage', () => {
    const sqlConn: LiveConnection = { ...connectionInfo('sql-1'), options: blankSql }
    const bqConn: LiveConnection = {
      ...connectionInfo('bq-1'),
      providerId: 'bigquery',
      options: { provider: 'bigquery', project: 'proj-a', authentication: 'gcloud' }
    }
    const lostSql: LiveConnection = { ...connectionInfo('sql-2'), lost: true, options: blankSql }
    expect(countLiveSqlConnections([sqlConn, bqConn, lostSql])).toBe(1)
  })

  it('routes SsisStudioService File > Save and File > Close Tab to the actual active Dockview panel', async () => {
    const savedDocs: string[] = []
    const closedPanels: string[] = []
    const service = new SsisStudioService({
      platform: 'win32',
      confirmClose: vi.fn(async () => ({ ok: true as const, value: 'discard' as const })),
      ssisStudio: {
        getWorkspace: async () => ({ ok: true, value: makeWorkspace() }),
        listRecent: async () => ({ ok: true, value: [] }),
        listVault: async () => ({ ok: true, value: { entries: [] } }),
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {}
      } as never
    })
    cleanups.push(() => service.dispose())
    const closeHandler = service.registerPanelCloseHandler(panelId => { closedPanels.push(panelId); return true })
    cleanups.push(() => closeHandler.dispose())

    await vi.waitFor(() => expect(service.getSnapshot().workspace.kind).toBe('solution'))
    service.openPackage({ id: 'pkg-1', name: 'Load.dtsx', projectId: 'proj-1' })
    service.setActiveScriptSession({ sessionId: 'sess-1', projectId: 'proj-1', scriptName: 'Main.cs', sourcePath: 'Main.cs', trusted: true, files: [], tier: 'A' } as never)
    const pkgDirty = service.registerDirtyDocument({ id: 'pkg:pkg-1', name: 'Load.dtsx', projectId: 'proj-1', revision: 1 }, async () => { savedDocs.push('pkg-1'); return true })
    const paramsDirty = service.registerDirtyDocument({ id: 'ssis-params:proj-1', name: 'Project.params', projectId: 'proj-1', revision: 1 }, async () => { savedDocs.push('params-1'); return true })
    cleanups.push(() => pkgDirty.dispose(), () => paramsDirty.dispose())

    // Focus package tab while Script session stays open in the background.
    service.setActivePanel('ssis-pkg-pkg-1')
    expect(service.canSaveActive()).toBe(true)
    expect(await service.saveActive()).toBe(true)
    expect(savedDocs).toEqual(['pkg-1'])
    expect(service.canCloseActive()).toBe(true)
    expect(await service.closeActiveTab()).toBe(true)
    expect(service.getSnapshot().openPackages).toEqual([])
    expect(service.getSnapshot().activeScriptSession?.sessionId).toBe('sess-1')

    // Focus Project.params panel: Save saves Project.params and Close Tab invokes panelCloseHandler.
    service.setActivePanel('ssis-params-proj-1')
    expect(service.canSaveActive()).toBe(true)
    expect(await service.saveActive()).toBe(true)
    expect(savedDocs).toEqual(['pkg-1', 'params-1'])
    expect(await service.closeActiveTab()).toBe(true)
    expect(closedPanels).toEqual(['ssis-params-proj-1'])

    // Start Page & Solution Explorer are permanent and cannot be closed.
    service.setActivePanel('ssis-start')
    expect(service.canSaveActive()).toBe(false)
    expect(service.canCloseActive()).toBe(false)
    expect(await service.closeActiveTab()).toBe(false)

    // openSearchDock / closeSearchDock sync activePanelId so canCloseActive/canSaveActive stay accurate.
    service.openPackage({ id: 'pkg-1', name: 'Load.dtsx', projectId: 'proj-1' })
    const dirtyAgain = service.registerDirtyDocument({ id: 'pkg:pkg-1', name: 'Load.dtsx', projectId: 'proj-1', revision: 2 }, async () => true)
    cleanups.push(() => dirtyAgain.dispose())
    service.openSearchDock({ mode: 'search' })
    expect(service.getSnapshot().activePanelId).toBe('ssis-search-dock')
    expect(service.canSaveActive()).toBe(false)
    expect(service.canCloseActive()).toBe(true)
    expect(await service.closeActiveTab()).toBe(true)
    expect(service.getSnapshot().searchDockOpen).toBe(false)
    expect(service.getSnapshot().activePanelId).toBe('ssis-pkg-pkg-1')
    expect(service.canSaveActive()).toBe(true)

    // Loading a tabbed layout must not replay the previous search's focus request.
    service.restoreSearchDock()
    expect(service.getSnapshot()).toMatchObject({ activePanelId: 'ssis-pkg-pkg-1', searchDockOpen: true, searchFocusToken: 0 })
    expect(service.canSaveActive()).toBe(true)
    service.openSearchDock({ mode: 'references' })
    service.restoreSearchDock()
    expect(service.getSnapshot()).toMatchObject({ activePanelId: 'ssis-search-dock', searchDockOpen: true, searchFocusToken: 1 })
  })
})

describe('H-26: Edit Delete / Select All routing for non-SQL Monaco editors and SSIS Canvas', () => {
  it('routes edit.selectAll and edit.delete to SSIS canvas and suppresses window-chrome fallback in SSIS Studio', async () => {
    const canvasCalls: string[] = []
    const unregister = registerSsisCanvasController({
      packageId: 'pkg-1',
      undo: () => {}, redo: () => {}, save: () => {},
      deleteSelection: () => { canvasCalls.push('delete') },
      selectAll: () => { canvasCalls.push('selectAll') },
      zoomFit: () => {}, zoomIn: () => {}, zoomOut: () => {}, autoLayout: () => {},
      renameSelected: () => {}, toggleDisable: () => {}, toggleCollapse: () => {},
      setConstraintValue: () => {}, toggleConstraintLogicalAnd: () => {}, openEventHandlers: () => {}
    })
    cleanups.push(unregister)

    const runRole = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const commands = new CommandService({ state: () => contextRecord('win32', { activeWorkspace: 'ssis' }) })
    cleanups.push(() => commands.dispose())

    const makeMockEl = (opts: { canvas?: boolean; textInput?: boolean }) => ({
      nodeType: 1,
      tagName: opts.textInput ? 'INPUT' : 'DIV',
      isContentEditable: false,
      ownerDocument: { body: null, querySelector: () => null },
      parentElement: null,
      querySelector: () => null,
      querySelectorAll: () => [],
      focus: () => {},
      matches: (sel: string) => !!opts.textInput && sel.includes('input'),
      closest: (sel: string) => (opts.canvas && sel.includes('[data-ssis-canvas="true"]') ? {} : null)
    })
    // The toolbar button holds no text to select.
    vi.stubGlobal('getComputedStyle', () => ({ userSelect: 'none' }))
    cleanups.push(() => { vi.unstubAllGlobals() })
    const mockDoc: { activeElement: unknown } = { activeElement: makeMockEl({ canvas: true }) }
    vi.spyOn(windows, 'activeDocument').mockReturnValue(mockDoc as unknown as Document)

    const sub = editContribution({
      commands,
      documents: { activeEditors: () => [], boundEditor: undefined, editorOf: () => undefined } as never,
      menuTargets: new MenuTargetService(),
      workspace: { active: 'ssis' }
    }, { runRole })
    cleanups.push(() => sub.dispose())

    expect(await commands.execute('edit.selectAll', undefined, 'menu')).toBe(true)
    expect(await commands.execute('edit.delete', undefined, 'menu')).toBe(true)
    expect(canvasCalls).toEqual(['selectAll', 'delete'])
    expect(runRole).not.toHaveBeenCalled()

    // Focus plain SSIS Studio chrome (toolbar button): must NOT call Electron runRole('selectAll').
    mockDoc.activeElement = makeMockEl({})
    expect(await commands.execute('edit.selectAll', undefined, 'menu')).toBe(true)
    expect(runRole).not.toHaveBeenCalled()

    // Focus a text input inside [data-ssis-canvas="true"] (e.g. inline on-canvas rename or constraint expression):
    // menubar Edit > Select All / Delete must run native text roles and NEVER delete canvas nodes.
    canvasCalls.length = 0
    mockDoc.activeElement = makeMockEl({ canvas: true, textInput: true })
    expect(await commands.execute('edit.selectAll', undefined, 'menu')).toBe(true)
    expect(await commands.execute('edit.delete', undefined, 'menu')).toBe(true)
    expect(canvasCalls).toEqual([])
    expect(runRole).toHaveBeenCalledWith('selectAll')
    expect(runRole).toHaveBeenCalledWith('delete')
  })
})

describe('H-01 & H-04 & H-08: SsisStudioService teardown, Roslyn reset, modal workspace switching, and launch files', () => {
  it('closes all Roslyn sessions on SsisScriptEditorHost.reset() and project-scoped sessions on closeSessionsForProject()', async () => {
    const requests: unknown[] = []
    const host = new SsisScriptEditorHost({
      scriptLang: {
        request: vi.fn(async (method, params) => {
          requests.push([method, params])
          return { sessionId: (params as { sessionId?: string }).sessionId ?? 'sess', closed: true } as never
        }),
        onNotification: () => () => {}
      } as never,
      registry: {} as never,
      trust: { isTrusted: async () => true }
    })
    const sessions = (host as unknown as { sessions: Map<string, { sessionId: string; generation: number; projectId: string }> }).sessions
    sessions.set('s1', { sessionId: 's1', generation: 1, projectId: 'p1' })
    sessions.set('s2', { sessionId: 's2', generation: 1, projectId: 'p2' })

    host.closeSessionsForProject('p1')
    expect(sessions.has('s1')).toBe(false)
    expect(sessions.has('s2')).toBe(true)
    expect(requests).toEqual([['scriptLang.closeSession', { sessionId: 's1' }]])

    host.reset()
    expect(sessions.size).toBe(0)
    expect(requests).toEqual([
      ['scriptLang.closeSession', { sessionId: 's1' }],
      ['scriptLang.closeSession', { sessionId: 's2' }]
    ])
  })

  it('stops active executions on closeSolution and ignores late zombie execution events', async () => {
    let execListener: ((event: SsisExecutionEvent) => void) | undefined
    const stopExecution = vi.fn(async () => ({ ok: true as const, value: { stopped: true } }))
    const closeSolution = vi.fn(async () => ({
      ok: true as const,
      value: { kind: 'none' as const, name: '', displayLocation: '', trusted: false, vaultAvailable: true, hostState: { supported: true, status: 'standby' as const }, projects: [] }
    }))
    const switched: string[] = []
    const longRuns = new LongRunService()
    const service = new SsisStudioService({
      platform: 'win32',
      confirmClose: vi.fn(async () => ({ ok: true as const, value: 'discard' as const })),
      ssisStudio: {
        getWorkspace: async () => ({ ok: true, value: makeWorkspace() }),
        listRecent: async () => ({ ok: true, value: [] }),
        listVault: async () => ({ ok: true, value: { entries: [] } }),
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {},
        closeSolution,
        stopExecution,
        onExecutionEvent: (cb: (event: SsisExecutionEvent) => void) => { execListener = cb; return () => { execListener = undefined } }
      } as never
    }, { switchTo: ws => { switched.push(ws); return true } })
    const lrSub = service.useLongRuns(longRuns)
    cleanups.push(() => { lrSub.dispose(); service.dispose(); longRuns.dispose() })

    await vi.waitFor(() => expect(service.getSnapshot().workspace.kind).toBe('solution'))
    execListener?.({ type: 'started', runId: 'run-1', packageId: 'pkg-1', packageName: 'Load.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1234, skippedExecutableIds: [] })
    expect(service.getSnapshot().executionsByPackage['pkg-1']?.status).toBe('running')
    expect(longRuns.getSnapshot().runs.length).toBe(1)

    await service.closeSolution()
    expect(stopExecution).toHaveBeenCalledWith({ runId: 'run-1' })
    expect(service.getSnapshot().executionsByPackage['pkg-1']).toBeUndefined()
    expect(longRuns.getSnapshot().runs.length).toBe(0)

    // Late zombie event after closeSolution must NOT resurrect executionsByPackage.
    execListener?.({
      type: 'log', runId: 'run-1', packageId: 'pkg-1',
      entries: [{ seq: 1, timestamp: '', level: 'info', source: 'pkg', message: 'late' }]
    })
    expect(service.getSnapshot().executionsByPackage['pkg-1']).toBeUndefined()

    // H-04: modal openers switch workspace to 'ssis'.
    switched.length = 0
    service.openDeployModal()
    service.openImportModal()
    service.openBlueprintUpdateModal()
    service.openSemanticDiff()
    service.openRemoteHostsModal()
    service.openPluginsModal()
    expect(switched).toEqual(['ssis', 'ssis', 'ssis', 'ssis', 'ssis', 'ssis'])
  })

  async function runningTab(answer: 'stop' | 'keepRunning' | 'cancel', startExecution?: () => Promise<unknown>) {
    let emit!: (event: SsisExecutionEvent) => void
    const confirmAction = vi.fn(async () => ({ ok: true as const, value: answer }))
    const renamePackage = vi.fn(), deletePackage = vi.fn()
    const confirmClose = vi.fn(async () => ({ ok: true as const, value: 'discard' as 'discard' | 'cancel' }))
    const stopExecution = vi.fn(async ({ runId }: { runId: string }) => ({ ok: true as const, value: { runId, stopped: true, found: true } }))
    const workspace = makeWorkspace()
    const project = workspace.projects[0]!
    const service = new SsisStudioService({
      platform: 'win32', confirmClose, confirmAction,
      ssisStudio: {
        getWorkspace: async () => ({ ok: true, value: { ...workspace, projects: [{ ...project, packages: [
          ...project.packages, { ...project.packages[0], id: 'pkg-2', name: 'Other.dtsx', relativePath: 'Other.dtsx' }
        ] }] } }),
        listRecent: async () => ({ ok: true, value: [] }),
        listVault: async () => ({ ok: true, value: { entries: [] } }),
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {},
        onExecutionEvent: (cb: typeof emit) => { emit = cb; return () => {} },
        startExecution, stopExecution, renamePackage, deletePackage
      } as never
    })
    cleanups.push(() => service.dispose())
    await vi.waitFor(() => expect(service.getSnapshot().workspace.kind).toBe('solution'))
    const start = (runId: string, packageId = 'pkg-1') => emit({
      type: 'started', runId, packageId, packageName: packageId === 'pkg-1' ? 'Load.dtsx' : 'Other.dtsx',
      scope: 'package', targetBand: '16.0', ssisHostPid: 1234, skippedExecutableIds: []
    })
    service.openPackage({ id: 'pkg-1', name: 'Load.dtsx', projectId: 'proj-1' })
    if (!startExecution) start('run-1')
    return { service, start, emit, confirmAction, confirmClose, stopExecution, renamePackage, deletePackage }
  }

  it.each(['cancel', 'keepRunning', 'stop'] as const)('asks before closing a running package tab and honors %s for that run alone', async answer => {
    const { service, start, confirmAction, stopExecution } = await runningTab(answer)
    start('run-2', 'pkg-2')
    const before = service.getSnapshot()
    expect(await service.closePackageGuarded('pkg-1')).toBe(answer !== 'cancel')
    expect(confirmAction).toHaveBeenCalledWith({ prompt: 'ssisCloseRunningTab', facts: { name: 'Load.dtsx' } })
    const snapshot = service.getSnapshot()
    expect(snapshot.openPackages).toHaveLength(answer === 'cancel' ? 1 : 0)
    expect(snapshot.executionsByPackage['pkg-2']?.status).toBe('running')
    if (answer === 'stop') {
      expect(stopExecution.mock.calls).toEqual([[{ runId: 'run-1' }]])
      expect(snapshot.executionsByPackage['pkg-1']?.status).toBe('cancelled')
    } else {
      expect(stopExecution).not.toHaveBeenCalled()
      expect(snapshot.executionsByPackage['pkg-1']).toEqual(before.executionsByPackage['pkg-1'])
      expect(snapshot.perfByPackage['pkg-1']).toEqual(before.perfByPackage['pkg-1'])
    }
  })

  it('keeps the tab and dirty changes when stopping fails and does not stop if the dirty question is canceled', async () => {
    const { service, confirmClose, stopExecution } = await runningTab('stop')
    const reg = service.registerDirtyDocument({ id: 'pkg:pkg-1', name: 'Load.dtsx', projectId: 'proj-1', revision: 1 }, async () => true)
    cleanups.push(() => reg.dispose())
    confirmClose.mockResolvedValueOnce({ ok: true, value: 'cancel' })
    expect(await service.closePackageGuarded('pkg-1')).toBe(false)
    expect(stopExecution).not.toHaveBeenCalled()
    stopExecution.mockResolvedValueOnce({ ok: true, value: { runId: 'run-1', stopped: false, found: true } })
    expect(await service.closePackageGuarded('pkg-1')).toBe(false)
    expect(service.getSnapshot().executionsByPackage['pkg-1']?.status).toBe('running')
    expect(service.getSnapshot().openPackages).toHaveLength(1)
    expect(service.getSnapshot().dirtyDocuments.map(doc => doc.id)).toEqual(['pkg:pkg-1'])
    expect(service.getSnapshot().error).toMatch(/stop/i)
    expect(await service.stopPackageRun('pkg-1', 'run-1')).toBe(true)
    expect(service.getSnapshot().error).toBe('')
  })

  it('protects the package identity while running with the tab closed, even for an already open menu', async () => {
    const { service, stopExecution, renamePackage, deletePackage } = await runningTab('keepRunning')
    expect(await service.closePackageGuarded('pkg-1')).toBe(true)
    await service.renamePackage({ packageId: 'pkg-1', projectId: 'proj-1', newName: 'Renamed' })
    expect(await service.deletePackage('proj-1', 'pkg-1', 'Load.dtsx')).toBe(false)
    expect(renamePackage).not.toHaveBeenCalled()
    expect(deletePackage).not.toHaveBeenCalled()
    expect(stopExecution).not.toHaveBeenCalled()
    expect(service.getSnapshot().executionsByPackage['pkg-1']?.status).toBe('running')
    expect(await service.stopPackageRun('pkg-1', 'run-1')).toBe(true)
    expect(service.canChangePackageIdentity('pkg-1')).toBe(true)
  })

  it('uses Cancel for Enter and Escape on a running tab', () => {
    const box = actionPromptBox({ prompt: 'ssisCloseRunningTab', facts: { name: 'Load.dtsx' } })
    expect(box.buttons).toEqual(['Stop and Close', 'Keep Running and Close', 'Cancel'])
    expect(box.answers).toEqual(['stop', 'keepRunning', 'cancel'])
    expect(box.defaultId).toBe(2)
    expect(box.cancelId).toBe(2)
    expect(box.message).toContain('Load.dtsx')
  })

  it('keeps accepting output after the tab closes, until Stop on that same run', async () => {
    const { service, stopExecution } = await runningTab('keepRunning')
    expect(await service.closePackageGuarded('pkg-1')).toBe(true)
    const log = { type: 'log' as const, runId: 'run-1', packageId: 'pkg-1',
      entries: [{ seq: 1, timestamp: '', level: 'info' as const, source: 'pkg', message: 'After close' }] }
    service.applyExecutionEvent(log)
    expect(service.getSnapshot().executionsByPackage['pkg-1']?.logs).toContainEqual(log.entries[0])
    expect(await service.stopPackageRun('pkg-1', 'wrong-run')).toBe(false)
    expect(stopExecution).not.toHaveBeenCalled()
    expect(await service.stopPackageRun('pkg-1', 'run-1')).toBe(true)
    service.applyExecutionEvent(log)
    expect(service.getSnapshot().executionsByPackage['pkg-1']?.status).toBe('cancelled')
    expect(service.getSnapshot().executionsByPackage['pkg-1']?.logs).toHaveLength(1)
    expect(service.getSnapshot().openPackages).toHaveLength(0)
  })

  it('shares an outstanding stop with the toolbar and allows another attempt after a failure', async () => {
    const { service, stopExecution } = await runningTab('stop')
    let reject!: (error: Error) => void
    stopExecution.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
    const first = service.stopPackageRun('pkg-1', 'run-1')
    const second = service.stopPackageRun('pkg-1', 'run-1')
    const toolbar = service.stopLocalExecution('run-1')
    reject(new Error('Stop failed'))
    await expect(toolbar).rejects.toThrow('Stop failed')
    expect(await Promise.all([first, second])).toEqual([false, false])
    expect(stopExecution).toHaveBeenCalledOnce()
    expect(service.getSnapshot().error).toBe('Stop failed')
    expect(await service.stopPackageRun('pkg-1', 'run-1')).toBe(true)
    expect(stopExecution).toHaveBeenCalledTimes(2)
    expect(service.getSnapshot().error).toBe('')
  })

  it('shares a pending Explorer Stop with a bulk shutdown', async () => {
    const { service, stopExecution } = await runningTab('stop')
    let finish!: () => void
    stopExecution.mockImplementationOnce(({ runId }) => new Promise(resolve => {
      finish = () => resolve({ ok: true, value: { runId, stopped: true, found: true } })
    }))
    const explorer = service.stopPackageRun('pkg-1', 'run-1')
    const closing = service.deactivate()
    finish()
    await Promise.all([explorer, closing])
    expect(stopExecution).toHaveBeenCalledOnce()
  })

  it('does not show a late stop error on a replacement run', async () => {
    const { service, start, stopExecution } = await runningTab('stop')
    stopExecution.mockImplementationOnce(async () => {
      start('replacement')
      throw new Error('Late failure')
    })
    const error = service.getSnapshot().error
    expect(await service.stopPackageRun('pkg-1', 'run-1')).toBe(false)
    expect(service.getSnapshot().executionsByPackage['pkg-1']?.runId).toBe('replacement')
    expect(service.getSnapshot().error).toBe(error)
  })

  it('retains final output queued while waiting for Stop even without a completion event', async () => {
    const { service, emit, stopExecution } = await runningTab('stop')
    stopExecution.mockImplementationOnce(async ({ runId }) => {
      emit({ type: 'log', runId, packageId: 'pkg-1',
        entries: [{ seq: 1, timestamp: '', level: 'info', source: 'pkg', message: 'Stopping' }] })
      return { ok: true, value: { runId, stopped: true, found: true } }
    })
    expect(await service.closePackageGuarded('pkg-1')).toBe(true)
    const run = service.getSnapshot().executionsByPackage['pkg-1']
    expect(run?.status).toBe('cancelled')
    expect(run?.logs.map(entry => entry.message)).toEqual(['Stopping'])
  })

  it('waits for a pending launch, asks once and keeps the starting run on Cancel', async () => {
    let respond!: (result: unknown) => void
    const launch = vi.fn<() => Promise<unknown>>().mockImplementationOnce(() => new Promise(resolve => { respond = resolve }))
      .mockRejectedValue(new Error('Duplicate start reached main'))
    const { service, confirmAction } = await runningTab('cancel', launch)
    const linked = vi.spyOn(service.packageLinks, 'whenNoneLeft')
    const launching = service.startLocalExecution({ packageId: 'pkg-1', scope: 'package', pauseAtStart: false }, 'Load.dtsx')
    await expect(service.startLocalExecution({ packageId: 'pkg-1', scope: 'package', pauseAtStart: false }, 'Load.dtsx')).rejects.toThrow(/already starting/)
    expect(launch).toHaveBeenCalledOnce()
    expect(service.canChangePackageIdentity('pkg-1')).toBe(false)
    const closing = service.closePackageGuarded('pkg-1')
    expect(await service.closePackageGuarded('pkg-1')).toBe(false)
    await vi.waitFor(() => expect(linked).toHaveBeenCalledWith('pkg-1'))
    expect(confirmAction).not.toHaveBeenCalled()
    respond({ ok: true, value: { supported: true, packageId: 'pkg-1', packageName: 'Load.dtsx', scope: 'package', runId: 'launch', pauseAtStart: false, targetBand: '16.0' } })
    await launching
    expect(await closing).toBe(false)
    expect(confirmAction).toHaveBeenCalledOnce()
    expect(service.getSnapshot().executionsByPackage['pkg-1']?.status).toBe('starting')
    expect(service.getSnapshot().openPackages).toHaveLength(1)
  })

  it('preserves a natural completion during the prompt and skips Stop', async () => {
    const { service, confirmAction, stopExecution } = await runningTab('stop')
    confirmAction.mockImplementationOnce(async () => {
      service.applyExecutionEvent({ type: 'completed', packageId: 'pkg-1', runId: 'run-1', status: 'succeeded',
        elapsedMs: 15, errorCount: 0, warningCount: 0, droppedEvents: 0, message: 'Done' })
      return { ok: true, value: 'stop' }
    })
    expect(await service.closePackageGuarded('pkg-1')).toBe(true)
    expect(stopExecution).not.toHaveBeenCalled()
    expect(service.getSnapshot().executionsByPackage['pkg-1']?.status).toBe('succeeded')
  })

  it('restores pending discards on Cancel and refuses to lose edits made during a question', async () => {
    const { service, confirmAction } = await runningTab('cancel')
    const onStay = vi.fn()
    const edit = (revision: number) => service.registerDirtyDocument({ id: 'pkg:pkg-1', name: 'Load.dtsx', revision }, async () => true, { onStay })
    edit(1)
    expect(await service.closePackageGuarded('pkg-1')).toBe(false)
    expect(onStay).toHaveBeenCalledOnce()
    confirmAction.mockImplementationOnce(async () => {
      edit(2)
      return { ok: true, value: 'keepRunning' }
    })
    expect(await service.closePackageGuarded('pkg-1')).toBe(false)
    expect(service.getSnapshot().dirtyDocuments[0]?.revision).toBe(2)
    expect(service.getSnapshot().openPackages).toHaveLength(1)
  })

  it('does not apply a stale tab answer to a replacement run', async () => {
    const { service, start, confirmAction, stopExecution } = await runningTab('stop')
    confirmAction.mockImplementationOnce(async () => {
      start('new-run')
      return { ok: true, value: 'stop' }
    })
    expect(await service.closePackageGuarded('pkg-1')).toBe(false)
    expect(stopExecution).not.toHaveBeenCalled()
    expect(service.getSnapshot().executionsByPackage['pkg-1']?.runId).toBe('new-run')
  })

  it('confirms before stopping active SSIS runs on close/unload/launch and keeps runs alive if launch fails', async () => {
    let execListener: ((event: SsisExecutionEvent) => void) | undefined
    const confirmAction = vi.fn(async () => ({ ok: true as const, value: 'cancel' as const }))
    const stopExecution = vi.fn(async () => ({ ok: true as const, value: { stopped: true } }))
    const closeSolution = vi.fn(async () => ({
      ok: true as const,
      value: { kind: 'none' as const, name: '', displayLocation: '', trusted: false, vaultAvailable: true, hostState: { supported: true, status: 'standby' as const }, projects: [] }
    }))
    const openLaunchFile = vi.fn(async () => ({ ok: false as const, error: 'Corrupt .sln file.' }))
    const discardLaunchFiles = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const service = new SsisStudioService({
      platform: 'win32',
      confirmClose: vi.fn(async () => ({ ok: true as const, value: 'discard' as const })),
      confirmAction,
      ssisStudio: {
        getWorkspace: async () => ({ ok: true, value: makeWorkspace() }),
        listRecent: async () => ({ ok: true, value: [] }),
        listVault: async () => ({ ok: true, value: { entries: [] } }),
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {},
        closeSolution,
        stopExecution,
        openLaunchFile,
        discardLaunchFiles,
        onExecutionEvent: (cb: (event: SsisExecutionEvent) => void) => { execListener = cb; return () => { execListener = undefined } }
      } as never
    })
    cleanups.push(() => service.dispose())

    await vi.waitFor(() => expect(service.getSnapshot().workspace.kind).toBe('solution'))
    execListener?.({ type: 'started', runId: 'run-1', packageId: 'pkg-1', packageName: 'Load.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1234, skippedExecutableIds: [] })

    // User cancels active-run confirmation on closeSolution -> run stays alive, closeSolution not called.
    const dirtyReg = service.registerDirtyDocument({ id: 'pkg:pkg-1', name: 'Load.dtsx', projectId: 'proj-1', revision: 1 }, async () => true)
    cleanups.push(() => dirtyReg.dispose())
    await service.closeSolution()
    expect(confirmAction).toHaveBeenCalledWith({ prompt: 'ssisStopRuns', facts: { count: 1, names: ['Load.dtsx'] } })
    expect(stopExecution).not.toHaveBeenCalled()
    expect(closeSolution).not.toHaveBeenCalled()
    expect(service.getSnapshot().executionsByPackage['pkg-1']?.status).toBe('running')
    expect(service.getSnapshot().dirtyDocuments.map(d => d.id)).toEqual(['pkg:pkg-1'])

    // Multi-solution launch opens additively (mode: 'add'); failed launch leaves existing run AND dirtyDocuments intact.
    await service.openLaunchFiles([{ token: 'bad-tok', kind: 'solution', name: 'Bad.sln' }])
    expect(openLaunchFile).toHaveBeenCalledWith('bad-tok', { mode: 'add' })
    expect(stopExecution).not.toHaveBeenCalled()
    expect(service.getSnapshot().executionsByPackage['pkg-1']?.status).toBe('running')
    expect(service.getSnapshot().dirtyDocuments.map(d => d.id)).toEqual(['pkg:pkg-1'])

    // Verify ssisStopRuns prompt defaults safely to Cancel.
    const box = actionPromptBox({ prompt: 'ssisStopRuns', facts: { count: 2, names: ['Load.dtsx', 'Dim.dtsx'] } })
    expect(box.defaultId).toBe(box.cancelId)
    expect(box.detail).toContain('Load.dtsx, Dim.dtsx')
  })

  it('keeps dirtyDocuments intact when openSolution dialog is cancelled and avoids double-prompting on .ispac drop', async () => {
    let execListener: ((event: SsisExecutionEvent) => void) | undefined
    const confirmClose = vi.fn(async () => ({ ok: true as const, value: 'discard' as const }))
    const confirmAction = vi.fn(async () => ({ ok: true as const, value: 'stop' as const }))
    const openSolutionDialog = vi.fn(async () => ({ ok: true as const, value: null }))
    const importProject = vi.fn(async () => ({ ok: true as const, value: { workspace: makeWorkspace({ name: 'Imported.sln' }) } }))
    const service = new SsisStudioService({
      platform: 'win32',
      confirmClose,
      confirmAction,
      ssisStudio: {
        getWorkspace: async () => ({ ok: true, value: makeWorkspace() }),
        listRecent: async () => ({ ok: true, value: [] }),
        listVault: async () => ({ ok: true, value: { entries: [] } }),
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {},
        openSolutionDialog,
        importProject,
        onExecutionEvent: (cb: (event: SsisExecutionEvent) => void) => { execListener = cb; return () => { execListener = undefined } }
      } as never
    })
    cleanups.push(() => service.dispose())

    await vi.waitFor(() => expect(service.getSnapshot().workspace.kind).toBe('solution'))
    const dirtyReg = service.registerDirtyDocument({ id: 'pkg:pkg-1', name: 'Load.dtsx', projectId: 'proj-1', revision: 1 }, async () => true)
    cleanups.push(() => dirtyReg.dispose())
    execListener?.({ type: 'started', runId: 'run-2', packageId: 'pkg-1', packageName: 'Load.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1234, skippedExecutableIds: [] })

    // User clicks Discard + Stop, then cancels OS file picker -> dirtyDocuments MUST remain intact.
    await service.openSolution()
    expect(openSolutionDialog).toHaveBeenCalledTimes(1)
    expect(service.getSnapshot().dirtyDocuments.map(d => d.id)).toEqual(['pkg:pkg-1'])

    // Dropping .ispac opens Import modal WITHOUT pre-prompting; cancelling modal preserves dirty state and avoids double prompt.
    confirmClose.mockClear()
    confirmAction.mockClear()
    await service.openLaunchFiles([{ token: 'ispac-tok-2', kind: 'ispac', name: 'Drop.ispac', byteLength: 2048 }])
    expect(service.getSnapshot().importModalOpen).toBe(true)
    expect(confirmAction).not.toHaveBeenCalled()
    expect(confirmClose).not.toHaveBeenCalled()
    expect(service.getSnapshot().dirtyDocuments.map(d => d.id)).toEqual(['pkg:pkg-1'])
    service.closeImportModal()
    expect(service.getSnapshot().dirtyDocuments.map(d => d.id)).toEqual(['pkg:pkg-1'])

    // Additive import (default mode: 'add') keeps existing runs and dirty documents intact without prompting.
    await service.importProject({ sourceKind: 'ispac', ispacFileId: 'ispac-tok-2', targetFolderId: 'f1', openAfterImport: true } as never)
    expect(confirmAction).not.toHaveBeenCalled()
    expect(confirmClose).not.toHaveBeenCalled()
    expect(service.getSnapshot().dirtyDocuments.map(d => d.id)).toEqual(['pkg:pkg-1'])

    // Explicit replace mode prompts active-runs + dirty docs exactly once and clears dirty state on replace.
    await service.importProject({ sourceKind: 'ispac', ispacFileId: 'ispac-tok-2', targetFolderId: 'f1', openAfterImport: true, mode: 'replace' } as never)
    expect(confirmAction).toHaveBeenCalledTimes(1)
    expect(confirmClose).toHaveBeenCalledTimes(1)
    expect(service.getSnapshot().dirtyDocuments).toEqual([])
  })

  it('routes OS-launched SSIS files through dirtyCloseGuard before switching workspace, discards cancelled tokens, and stages .ispac files', async () => {
    const confirmClose = vi.fn<() => Promise<{ ok: true; value: 'save' | 'discard' | 'cancel' }>>(async () => ({ ok: true, value: 'cancel' }))
    const openLaunchFile = vi.fn(async () => ({ ok: true as const, value: makeWorkspace({ name: 'Next.sln' }) }))
    const discardLaunchFiles = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const pickIspacFileIpc = vi.fn(async () => ({ ok: true as const, value: null }))
    const switched: string[] = []
    const service = new SsisStudioService({
      platform: 'win32',
      confirmClose,
      ssisStudio: {
        getWorkspace: async () => ({ ok: true, value: makeWorkspace() }),
        listRecent: async () => ({ ok: true, value: [] }),
        listVault: async () => ({ ok: true, value: { entries: [] } }),
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {},
        openLaunchFile,
        discardLaunchFiles,
        pickIspacFile: pickIspacFileIpc
      } as never
    }, { switchTo: ws => { switched.push(ws); return true }, ssisEnabled: true })
    cleanups.push(() => service.dispose())

    await vi.waitFor(() => expect(service.getSnapshot().workspace.kind).toBe('solution'))
    const dirtyReg = service.registerDirtyDocument({ id: 'pkg:pkg-1', name: 'Load.dtsx', projectId: 'proj-1', revision: 1 }, async () => true)
    cleanups.push(() => dirtyReg.dispose())

    // Multi-solution launch opens additively (mode: 'add'): switches to SSIS and keeps existing dirty docs intact without prompting.
    await service.openLaunchFiles([{ token: 'tok-1', kind: 'solution', name: 'Next.sln' }])
    expect(confirmClose).not.toHaveBeenCalled()
    expect(discardLaunchFiles).not.toHaveBeenCalled()
    expect(switched).toEqual(['ssis'])
    expect(openLaunchFile).toHaveBeenCalledWith('tok-1', { mode: 'add' })
    expect(service.getSnapshot().workspace.name).toBe('Next.sln')
    expect(service.getSnapshot().dirtyDocuments.map(d => d.id)).toEqual(['pkg:pkg-1'])

    // Dropped .ispac stages fileId so pickIspacFile() consumes it without opening an OS dialog, and closeImportModal() clears it.
    await service.openLaunchFiles([{ token: 'ispac-tok-1', kind: 'ispac', name: 'ETL.ispac', byteLength: 4096 }])
    expect(service.getSnapshot().importModalOpen).toBe(true)
    const staged = await service.pickIspacFile()
    expect(staged).toEqual({ fileId: 'ispac-tok-1', displayName: 'ETL.ispac', sizeBytes: 4096 })
    expect(pickIspacFileIpc).not.toHaveBeenCalled()
    // Next pick falls back to IPC dialog.
    await service.pickIspacFile()
    expect(pickIspacFileIpc).toHaveBeenCalledTimes(1)
  })
})

describe('H-02, H-05, H-06 & M-36: SSISDB reconnect rebinding, bridge ConnectDialog, and popout focus', () => {
  it('rebinds CatalogPropertiesService when its document is retargeted to a replacement connection', async () => {
    let connList: LiveConnection[] = [{ ...connectionInfo('conn-1'), targetId: 'target-1', options: blankSql }]
    const connListeners = new Set<() => void>()
    const docListeners = new Set<() => void>()
    let docConnId: string | undefined = 'conn-1'
    const describeSsis = vi.fn(async ({ connectionId }: { connectionId: string }) => ({
      ok: true as const,
      value: {
        revision: 'rev-' + connectionId,
        model: { view: 'catalog' as const, name: 'SSISDB', properties: [], loggingLevels: [], canWrite: true }
      }
    }))
    const service = new CatalogPropertiesService({
      api: { describeSsis, executeSsis: vi.fn(), cancelSsis: vi.fn(async () => ({ ok: true as const, value: undefined })), writeClipboardText: vi.fn() } as never,
      documents: {
        openCustom: () => ({ id: 'doc-1', connectionId: docConnId }),
        registerProvider: () => ({ dispose: () => {} }),
        get: () => ({ id: 'doc-1', connectionId: docConnId }),
        setDirty: () => {},
        activate: () => {},
        getSnapshot: () => ({ documents: [], activeId: 'doc-1' }),
        subscribe: (fn: () => void) => { docListeners.add(fn); return () => docListeners.delete(fn) },
        update: () => {}
      } as never,
      files: {} as never,
      connections: {
        getSnapshot: () => connList,
        subscribe: fn => { connListeners.add(fn); return () => connListeners.delete(fn) }
      },
      targetIdOf: id => id === 'conn-1' || id === 'conn-2' ? 'target-1' : undefined
    })
    cleanups.push(() => service.dispose())

    const docId = service.open({
      kind: 'ssisCatalog',
      connectionId: 'conn-1',
      ref: { type: 'object', object: { kind: 'ssisCatalog', name: 'SSISDB' } }
    } as never)
    await vi.waitFor(() => expect(service.get(docId)?.phase).toBe('ready'))

    // Disconnect conn-1, then retarget doc-1 to replacement conn-2 on the same target-1.
    connList = [{ ...connectionInfo('conn-2'), displayName: 'Server Reconnected', targetId: 'target-1', options: blankSql }]
    docConnId = 'conn-2'
    docListeners.forEach(fn => fn())

    await vi.waitFor(() => expect(service.get(docId)?.connectionId).toBe('conn-2'))
    expect(service.get(docId)?.disconnected).toBe(false)
    expect(service.get(docId)?.serverLabel).toBe('Server Reconnected')
    expect(describeSsis).toHaveBeenCalledWith(expect.objectContaining({ connectionId: 'conn-2' }))
  })

  it('rebinds SsisWatchedService entries by targetId on reconnect and resumes polling', () => {
    let connList: LiveConnection[] = [{ ...connectionInfo('conn-1'), targetId: 'target-1', options: blankSql }]
    const listeners = new Set<() => void>()
    const openLive = vi.fn(() => ({
      getSnapshot: () => ({ status: 'live' }),
      onTick: () => ({ dispose: () => {} }),
      subscribe: () => () => {},
      refresh: () => {},
      dispose: () => {}
    }))
    const watched = new SsisWatchedService({
      api: { executeSsis: vi.fn() },
      live: { open: openLive as never },
      connections: {
        getSnapshot: () => connList,
        subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) }
      }
    })
    cleanups.push(() => watched.dispose())

    watched.watch({ connectionId: 'conn-1', server: 'srv', label: 'srv', executionId: 42, folder: 'F', project: 'P', package: 'Pkg.dtsx' })
    expect(watched.getSnapshot().runs[0]).toMatchObject({ connectionId: 'conn-1', targetId: 'target-1', phase: 'running' })
    expect(openLive).toHaveBeenCalledTimes(1)

    // Disconnect conn-1 -> unknown.
    connList = []
    listeners.forEach(fn => fn())
    expect(watched.getSnapshot().runs[0].phase).toBe('unknown')

    // Reconnect on replacement conn-2 with same targetId -> rebound & resumed.
    connList = [{ ...connectionInfo('conn-2'), displayName: 'srv-new', targetId: 'target-1', options: blankSql }]
    listeners.forEach(fn => fn())
    expect(watched.getSnapshot().runs[0]).toMatchObject({ connectionId: 'conn-2', label: 'srv-new', phase: 'running' })
    expect(openLive).toHaveBeenCalledTimes(2)
  })

  it('resumes SsisWatchedService polling when LiveHandle ends before connectionsChanged and refreshes rebound connection on stop', async () => {
    let connList: LiveConnection[] = [{ ...connectionInfo('conn-1'), targetId: 'target-1', options: blankSql }]
    const connListeners = new Set<() => void>()
    const statusListeners: Array<() => void> = []
    let handleStatus: 'live' | 'ended' = 'live'
    const refreshCalls: string[] = []
    const openLive = vi.fn(({ connectionId }: { connectionId: string }) => ({
      getSnapshot: () => ({ status: handleStatus }),
      onTick: () => ({ dispose: () => {} }),
      subscribe: (fn: () => void) => { statusListeners.push(fn); return () => {} },
      refresh: () => { refreshCalls.push(connectionId) },
      dispose: () => {}
    }))
    let resolveStop!: () => void
    const executeSsis = vi.fn(() => new Promise<{ ok: true; value: { ok: true } }>(resolve => {
      resolveStop = () => resolve({ ok: true, value: { ok: true } })
    }))
    const watched = new SsisWatchedService({
      api: { executeSsis: executeSsis as never },
      live: { open: openLive as never },
      connections: {
        getSnapshot: () => connList,
        subscribe: fn => { connListeners.add(fn); return () => connListeners.delete(fn) }
      }
    })
    cleanups.push(() => watched.dispose())

    watched.watch({ connectionId: 'conn-1', server: 'srv', label: 'srv', executionId: 99, folder: 'F', project: 'P', package: 'Pkg.dtsx' })
    // LiveHandle ends BEFORE connectionsChanged runs.
    handleStatus = 'ended'
    statusListeners.forEach(fn => fn())
    await Promise.resolve()
    expect(watched.getSnapshot().runs[0].phase).toBe('unknown')

    // Reconnect on replacement conn-2 -> must resume polling despite stopStatus having flipped phase first.
    handleStatus = 'live'
    connList = [{ ...connectionInfo('conn-2'), displayName: 'srv-2', targetId: 'target-1', options: blankSql }]
    connListeners.forEach(fn => fn())
    expect(watched.getSnapshot().runs[0]).toMatchObject({ connectionId: 'conn-2', phase: 'running' })
    expect(openLive).toHaveBeenCalledTimes(2)

    // stop() while rebinding to conn-3 refreshes conn-3's live handle after await completes.
    const key = watched.getSnapshot().runs[0].key
    const stopPromise = watched.stop(key)
    expect(executeSsis).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: 'conn-2', action: { verb: 'stopOperation', operationId: 99, expectedExecution: { folder: 'F', project: 'P', package: 'Pkg.dtsx' } }
    }))
    connList = [{ ...connectionInfo('conn-3'), displayName: 'srv-3', targetId: 'target-1', options: blankSql }]
    connListeners.forEach(fn => fn())
    resolveStop()
    await stopPromise
    expect(refreshCalls).toEqual(['conn-3'])
  })

  it('plans bridge ConnectDialog requests with options & pendingBridgeSql even when ConnectDialog is already open', () => {
    const bridgeOptions: ProviderConnectionOptions = { ...blankSql, server: 'etl-prod', database: 'DW' }
    const opened = planConnectRequest(false, false, 1, {
      kind: 'bridge', engine: 'sqlserver', options: bridgeOptions, pendingBridgeSql: { sql: 'SELECT 1', database: 'DW' }
    }, blankSql)
    expect(opened).toMatchObject({ action: 'open', options: bridgeOptions, pendingBridgeSql: { sql: 'SELECT 1', database: 'DW' } })

    const incoming = planConnectRequest(true, false, 2, {
      kind: 'bridge', engine: 'sqlserver', options: bridgeOptions, pendingBridgeSql: { sql: 'SELECT 1', database: 'DW' }
    }, blankSql)
    expect(incoming).toMatchObject({ action: 'incoming', request: { kind: 'bridge', options: bridgeOptions, pendingBridgeSql: { sql: 'SELECT 1', database: 'DW' } } })

    const busy = planConnectRequest(true, true, 3, {
      kind: 'bridge', engine: 'sqlserver', options: bridgeOptions, pendingBridgeSql: { sql: 'SELECT 1', database: 'DW' }
    }, blankSql)
    expect(busy).toEqual({ action: 'raise', ignoredKind: 'bridge' })
    expect(busyRequestNotice('bridge')).toMatch(/open the connection in SQL Workbench again/)
  })

  it('keepFocusIn uses the frame ownerDocument so popped-out SSIS Properties restore focus in their popout window', () => {
    const popoutBody = {}
    const focused = vi.fn()
    const popoutDoc = { body: popoutBody, activeElement: popoutBody }
    const frame = {
      ownerDocument: popoutDoc,
      querySelector: (sel: string) => sel.includes('.document-actions') ? { focus: focused } : null
    }
    keepFocusIn(frame as unknown as HTMLElement)
    expect(focused).toHaveBeenCalledTimes(1)
  })
})

describe('C-04, H-03 & M-36: Unload guard, status bar SQL switching, and hidden DockWorkspace popout flush', () => {
  it('blocks workbench reload on dirty SSIS documents or active ssis.localRun long runs and appends SSIS reload warning', () => {
    const clean = { exiting: false, unsavedFill: false, hasDirtySqlDocuments: false, liveConnectionCount: 0, dirtySsisDocumentCount: 0, activeLongRunCount: 0 }
    expect(shouldPreventWorkbenchUnload(clean)).toBe(false)
    expect(shouldPreventWorkbenchUnload({ ...clean, dirtySsisDocumentCount: 1 })).toBe(true)
    expect(shouldPreventWorkbenchUnload({ ...clean, activeLongRunCount: 1 })).toBe(true)
    expect(shouldPreventWorkbenchUnload({ ...clean, dirtySsisDocumentCount: 2, activeLongRunCount: 1, exiting: true })).toBe(false)
    expect(ssisReloadWarningSuffix(false)).toBe('')
    expect(ssisReloadWarningSuffix(true)).toContain('Unsaved SSIS Studio edits')
    expect(ssisReloadWarningSuffix(true)).toContain('running SSIS packages will be stopped')
  })

  it('switches workspace to SQL before opening watched SSIS execution or Job Activity Monitor from status bar pills', () => {
    const workspace = { active: 'ssis', switchTo: vi.fn((id: 'sql' | 'ssis') => { workspace.active = id; return true }) }
    const openExecution = vi.fn()
    const reportError = vi.fn()
    openWatchedSsisExecution(workspace, { openExecution }, reportError, { connectionId: 'conn-1', executionId: 77 })
    expect(workspace.switchTo).toHaveBeenCalledWith('sql')
    expect(openExecution).toHaveBeenCalledWith('conn-1', 77)
    expect(reportError).not.toHaveBeenCalled()

    workspace.active = 'ssis'
    workspace.switchTo.mockClear()
    const openJobActivity = vi.fn(), focusActive = vi.fn()
    openAgentJobActivity(workspace, { open: openJobActivity }, { focusActive }, reportError, 'conn-2')
    expect(workspace.switchTo).toHaveBeenCalledWith('sql')
    expect(openJobActivity).toHaveBeenCalledWith('conn-2')
    expect(focusActive).toHaveBeenCalledOnce()
    expect(reportError).not.toHaveBeenCalled()
  })

  it('preserves hidden main-window SQL grid layout while updating or clearing popped-out windows', () => {
    const base = defaultWorkspaceLayout(1280, 720)
    delete base.panels.explorer
    if (Array.isArray(base.grid.root.data)) base.grid.root.data.shift()
    const popId = '11111111-1111-4111-8111-111111111111'
    const withPopout = mergeHiddenPopoutLayout(base, [{
      id: popId, panes: ['explorer'], active: 'explorer', bounds: { x: 100, y: 120, width: 640, height: 480 }
    }])
    expect(withPopout.grid).toEqual(base.grid)
    expect(withPopout.windows).toHaveLength(1)
    expect(withPopout.windows?.[0]?.id).toBe(popId)

    // Closing the last popout while main SQL workspace is hidden removes `windows` without touching `grid`.
    const cleared = mergeHiddenPopoutLayout(withPopout, [])
    expect(cleared.grid).toEqual(base.grid)
    expect(cleared.windows).toBeUndefined()
  })
})
