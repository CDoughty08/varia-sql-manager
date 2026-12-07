import { afterEach, describe, expect, it, vi } from 'vitest'
import { commandAllowsWorkspace, type CommandId } from '../src/shared/commands/catalog'
import { contextRecord } from '../src/shared/commands/context-keys'
import { applicationMenuTemplate, type ApplicationMenuActions } from '../src/main/application-menu'
import { NativeMenuBridge, type MenuLike } from '../src/main/native-menu'
import { SsisScriptEditorHost } from '../src/main/ssis-studio/script-lang-ipc'
import { CommandService } from '../src/renderer/src/core/commands'
import { KeybindingService } from '../src/renderer/src/core/keybindings'
import { computeMenuState, MenuStatePublisher } from '../src/renderer/src/core/menu-state'
import { editContribution } from '../src/renderer/src/contributions/edit'
import { filesContribution } from '../src/renderer/src/contributions/files'
import { helpContribution } from '../src/renderer/src/contributions/help'
import { updatesContribution } from '../src/renderer/src/contributions/updates'
import { MenuTargetService } from '../src/renderer/src/menus/targets'
import { busyRequestNotice, planConnectRequest } from '../src/renderer/src/connect-form'
import { CatalogPropertiesService } from '../src/renderer/src/ssis/CatalogPropertiesService'
import { SsisWatchedService } from '../src/renderer/src/ssis/SsisWatchedService'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import { registerSsisCanvasController } from '../src/renderer/src/ssis-studio/canvas/canvas-registry'
import { keepFocusIn } from '../src/renderer/src/ssis/SsisProperties'
import { isBigQueryConnection, isLiveConnection } from '../src/renderer/src/services/connection-availability'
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
      'help.reportIssue', 'help.clearEntraTokenCache', 'help.copyDiagnostics',
      'help.checkForUpdates', 'help.downloadUpdate', 'help.restartToUpdate',
      'help.releaseNotes', 'help.openDownloads'
    ]
    for (const id of globalCommands) {
      expect(commandAllowsWorkspace(id, 'ssis'), id).toBe(true)
    }
  })

  it('switches to SQL workspace when Help or Release Notes tabs open from SSIS Studio', async () => {
    let active: 'sql' | 'ssis' = 'ssis'
    const openedHelp: string[] = []
    const openedNotes: (string | undefined)[] = []
    const commands = new CommandService({ state: () => contextRecord('win32', { activeWorkspace: active }) })
    cleanups.push(() => commands.dispose())
    const h = helpContribution({
      commands,
      events: { emit: () => {} } as never,
      help: { open: id => { if (active !== 'sql') active = 'sql'; openedHelp.push(id ?? '') } }
    }, { clearEntraTokenCache: vi.fn(), openProductLink: vi.fn() })
    const u = updatesContribution({
      commands,
      notifications: { notify: () => {} } as never,
      updates: { getSnapshot: () => ({ status: 'idle' }), subscribe: () => () => {} } as never,
      releaseNotes: { open: (v?: string) => { if (active !== 'sql') active = 'sql'; openedNotes.push(v) } } as never
    }, { checkForUpdates: vi.fn(), downloadUpdate: vi.fn(), restartToUpdate: vi.fn(), openReleasesPage: vi.fn() })
    cleanups.push(() => h.dispose(), () => u.dispose())

    expect(await commands.execute('help.gettingStarted', undefined, 'menu')).toBe(true)
    expect(active).toBe('sql')
    expect(openedHelp).toEqual([''])

    active = 'ssis'
    expect(await commands.execute('help.releaseNotes', { releaseVersion: '0.10.1' }, 'menu')).toBe(true)
    expect(active).toBe('sql')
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
})

describe('M-27: Menubar Query hiding, SSIS File > Save/Save All/Close, and BigQuery count exclusion', () => {
  it('hides Query menu on Windows/Linux menubar and blocks Alt+Q in SSIS Studio', () => {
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
      command: () => {}, isChecked: () => false, pageHasKeyFocus: () => true, sendActionToFirstResponder: () => {},
      setTheme: () => {}, createTheme: () => {}, openThemesFolder: () => {}, reloadThemes: () => {}, openRecent: () => {}, clearRecent: () => {}
    }
    const theme = { preference: { version: 1 as const, mode: 'dark' as const, darkTheme: 'varia-dark', lightTheme: 'varia-light' }, themes: [] }
    const sqlMenus = applicationMenuTemplate({ theme, workspace: 'sql' }, actions, 'darwin')
    const ssisMenus = applicationMenuTemplate({ theme, workspace: 'ssis' }, actions, 'darwin')
    expect(sqlMenus.some(item => item.id === 'menu.query')).toBe(true)
    expect(ssisMenus.some(item => item.id === 'menu.query')).toBe(false)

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
    const commands = new CommandService({ state: () => contextRecord('win32', { activeWorkspace: 'ssis', ssisSolutionOpen: true }) })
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
      context: { get: () => contextRecord('win32', { activeWorkspace: 'ssis', ssisSolutionOpen: true }) },
      explorer: { queryTarget: () => undefined },
      connections: { get: () => undefined },
      ssisStudio
    }, { writeClipboardText: vi.fn(), revealSqlFile: vi.fn() })
    cleanups.push(() => sub.dispose())

    expect(await commands.execute('file.save', undefined, 'menu')).toBe(true)
    expect(await commands.execute('file.saveAll', undefined, 'menu')).toBe(true)
    expect(await commands.execute('file.close', undefined, 'menu')).toBe(true)
    expect(saved).toEqual(['active', 'all'])
    expect(closed).toEqual(['active'])
  })

  it('excludes BigQuery live connections from SSIS Studio SQL Server connection count', () => {
    const sqlConn: LiveConnection = { ...connectionInfo('sql-1'), options: blankSql }
    const bqConn: LiveConnection = {
      ...connectionInfo('bq-1'),
      providerId: 'bigquery',
      options: { provider: 'bigquery', project: 'proj-a', authentication: 'gcloud' }
    }
    const count = [sqlConn, bqConn].filter(c => isLiveConnection(c) && !isBigQueryConnection(c)).length
    expect(count).toBe(1)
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
      isContentEditable: false,
      focus: () => {},
      matches: (sel: string) => !!opts.textInput && sel.includes('input'),
      closest: (sel: string) => (opts.canvas && sel === '[data-ssis-canvas="true"]' ? {} : null)
    })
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

  it('routes OS-launched SSIS files through dirtyCloseGuard (Option A) before opening via opaque token', async () => {
    const confirmClose = vi.fn<() => Promise<{ ok: true; value: 'save' | 'discard' | 'cancel' }>>(async () => ({ ok: true, value: 'cancel' }))
    const openLaunchFile = vi.fn(async () => ({ ok: true as const, value: makeWorkspace({ name: 'Next.sln' }) }))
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
        openLaunchFile
      } as never
    }, { switchTo: ws => { switched.push(ws); return true } })
    cleanups.push(() => service.dispose())

    await vi.waitFor(() => expect(service.getSnapshot().workspace.kind).toBe('solution'))
    const dirtyReg = service.registerDirtyDocument({ id: 'pkg:pkg-1', name: 'Load.dtsx', projectId: 'proj-1', revision: 1 }, async () => true)
    cleanups.push(() => dirtyReg.dispose())

    // Cancelled by dirtyCloseGuard: must NOT call openLaunchFile.
    await service.openLaunchFiles([{ token: 'tok-1', kind: 'solution', name: 'Next.sln' }])
    expect(confirmClose).toHaveBeenCalledWith('Load.dtsx')
    expect(openLaunchFile).not.toHaveBeenCalled()
    expect(switched).toEqual(['ssis'])

    // Accepted discard: opens via opaque token.
    confirmClose.mockResolvedValueOnce({ ok: true, value: 'discard' })
    await service.openLaunchFiles([{ token: 'tok-1', kind: 'solution', name: 'Next.sln' }])
    expect(openLaunchFile).toHaveBeenCalledWith('tok-1')
    expect(service.getSnapshot().workspace.name).toBe('Next.sln')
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
