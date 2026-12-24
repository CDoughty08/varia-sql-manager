// @vitest-environment happy-dom
import { globSync, readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CommandService } from '../src/renderer/src/core/commands'
import { ContextKeyService } from '../src/renderer/src/core/contextkeys'
import { MenuStatePublisher } from '../src/renderer/src/core/menu-state'
import { WindowRegistry, windows } from '../src/renderer/src/core/windows'
import { useCommandEnabled, useCommandsEnabled } from '../src/renderer/src/core/useCommand'
import { observeWorkspaceFocusChanges, type Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider, WorkspaceScope } from '../src/renderer/src/core/WorkbenchContext'
import { editContribution } from '../src/renderer/src/contributions/edit'
import { shellContribution, type SsisShellHost } from '../src/renderer/src/contributions/shell'
import { MenuService } from '../src/renderer/src/menus/MenuService'
import { WorkspaceService } from '../src/renderer/src/services/workspace'
import { popoutLimits } from '../src/shared/popouts'
import type { WorkspaceId } from '../src/shared/workspace'
import { workbenchFixture } from './fixtures/workbench'

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  vi.restoreAllMocks()
})

function makeFakeWindow(name = '') {
  const listeners = new Map<string, Set<EventListener>>()
  const doc = document.implementation.createHTMLDocument(name || 'Window')
  let focused = false
  Object.defineProperty(doc, 'hasFocus', { value: () => focused, configurable: true })
  const win = {
    name,
    closed: false,
    document: doc,
    addEventListener: (type: string, fn: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    },
    removeEventListener: (type: string, fn: EventListener) => { listeners.get(type)?.delete(fn) },
    focus: () => { focused = true; for (const fn of [...(listeners.get('focus') ?? [])]) fn(new Event('focus')) }
  }
  Object.defineProperty(doc, 'defaultView', { value: win, configurable: true })
  return {
    window: win as unknown as Window,
    doc,
    setFocused(value: boolean) {
      focused = value
      if (value) for (const fn of [...(listeners.get('focus') ?? [])]) fn(new Event('focus'))
    },
    pointerDown() {
      for (const fn of [...(listeners.get('pointerdown') ?? [])]) fn(new Event('pointerdown'))
    },
    close() { win.closed = true }
  }
}

describe('WindowRegistry workspace scope & global popout counts', () => {
  it('tracks workspace scope per child window, follows main workspace, and counts popouts globally by kind', () => {
    let mainWs: WorkspaceId = 'sql'
    const main = makeFakeWindow('main')
    const sqlPop = makeFakeWindow('varia-popout-1')
    const ssisPop = makeFakeWindow('varia-popout-2')
    const edPop = makeFakeWindow('varia-editor-1')
    const registry = new WindowRegistry(main.window)
    const bindMain = registry.setMainWorkspace(() => mainWs)
    const activeChanges = vi.fn()
    registry.onDidChangeActive(activeChanges)

    expect(registry.workspaceOf(main.window)).toBe('sql')
    expect(registry.activeWorkspace()).toBe('sql')

    const dSql = registry.add(sqlPop.window, { workspace: 'sql', popoutKind: 'panel' })
    const dSsis = registry.add(ssisPop.window, { workspace: 'ssis', popoutKind: 'panel' })
    const dEd = registry.add(edPop.window, { workspace: 'sql', popoutKind: 'editor' })

    expect(registry.popoutCount('panel')).toBe(2)
    expect(registry.popoutCount('editor')).toBe(1)
    expect(registry.workspaceOf(sqlPop.window)).toBe('sql')
    expect(registry.workspaceOf(ssisPop.window)).toBe('ssis')

    ssisPop.setFocused(true)
    expect(registry.active()).toBe(ssisPop.window)
    expect(registry.activeWorkspace()).toBe('ssis')
    expect(activeChanges).toHaveBeenCalled()

    // Switching Main workspace does not alter an SSIS or SQL popout's scope.
    mainWs = 'ssis'
    expect(registry.workspaceOf(main.window)).toBe('ssis')
    expect(registry.workspaceOf(sqlPop.window)).toBe('sql')

    ssisPop.setFocused(false)
    sqlPop.setFocused(true)
    expect(registry.activeWorkspace()).toBe('sql')

    dSql.dispose()
    expect(registry.popoutCount('panel')).toBe(1)
    ssisPop.close()
    expect(registry.popoutCount('panel')).toBe(0)
    dSsis.dispose()
    dEd.dispose()
    bindMain.dispose()
  })
})

describe('Workspace-scoped ContextKeyService, CommandService, MenuService, and MenuStatePublisher', () => {
  it('caches ContextKeyService per effective workspace and reacts to window focus transitions without stale cross-workspace leakage', () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const main = makeFakeWindow('main')
    const ssisPop = makeFakeWindow('varia-popout-ssis')
    const registry = new WindowRegistry(main.window)
    registry.setMainWorkspace(() => f.workspace.active)

    const context = new ContextKeyService({
      platform: 'win32',
      documents: f.documents,
      queries: f.queries,
      connections: f.connections,
      backend: f.backend,
      editorOptions: f.editorOptions,
      workspace: f.workspace,
      windows: registry
    })
    cleanups.push(() => context.dispose())

    const onChange = vi.fn()
    context.subscribe(onChange)

    // Interleaved explicit workspace overrides never pollute each other's cache.
    const sqlKeys = context.getState('sql')
    const ssisKeys = context.getState('ssis')
    expect(sqlKeys.activeWorkspace).toBe('sql')
    expect(ssisKeys.activeWorkspace).toBe('ssis')
    expect(context.getState('sql')).toBe(sqlKeys)
    expect(context.getState('ssis')).toBe(ssisKeys)

    // Focusing an SSIS popout flips default get()/getState() to 'ssis' and fires change listeners.
    const dPop = registry.add(ssisPop.window, { workspace: 'ssis', popoutKind: 'panel' })
    ssisPop.setFocused(true)
    expect(context.getState().activeWorkspace).toBe('ssis')
    expect(context.get().activeWorkspace).toBe('ssis')
    expect(onChange).toHaveBeenCalled()

    // Explicit main workspace query stays 'sql' even while SSIS popout is focused.
    expect(context.getState(registry.workspaceOf(registry.main)).activeWorkspace).toBe('sql')

    dPop.dispose()
  })

  it('passes effectiveWorkspace into CommandService.state and keeps Main menubar & MenuStatePublisher pinned to Main workspace', () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const main = makeFakeWindow('main')
    const ssisPop = makeFakeWindow('varia-popout-ssis')
    const origHasFocus = document.hasFocus.bind(document)
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    cleanups.push(() => { document.hasFocus = origHasFocus })

    const bindMain = windows.setMainWorkspace(() => f.workspace.active)
    cleanups.push(() => bindMain.dispose())
    const dSsis = windows.add(ssisPop.window, { workspace: 'ssis', popoutKind: 'panel' })
    cleanups.push(() => dSsis.dispose())

    const stateSpy = vi.fn((ws?: WorkspaceId) => f.context.getState(ws))
    const commands = new CommandService({
      state: stateSpy,
      workspace: () => windows.activeWorkspace()
    })
    cleanups.push(() => commands.dispose())
    commands.register('query.execute', { run: () => {} })
    commands.register('ssisWindow.variables', { run: () => {} })

    // Main is on SQL; focus SSIS popout -> active window is 'ssis'.
    ssisPop.setFocused(true)
    expect(windows.activeWorkspace()).toBe('ssis')
    expect(commands.isEnabled('ssisWindow.variables')).toBe(true)
    expect(stateSpy).toHaveBeenCalledWith('ssis')
    expect(commands.isEnabled('query.execute')).toBe(false)

    // MenuService menubar stays pinned to Main Window ('sql') even while SSIS popout has focus.
    const menus = new MenuService({
      platform: 'win32',
      commands,
      context: f.context,
      mainWorkspace: () => windows.workspaceOf(windows.main),
      keybindings: { lookup: () => undefined },
      theme: { state: { preference: { version: 1, mode: 'dark', darkTheme: 'varia-dark', lightTheme: 'varia-light' }, themes: [] } },
      focus: { capture: () => undefined, restore: () => {} },
      modalOpen: () => false
    })
    cleanups.push(() => menus.dispose())
    expect(menus.visibleMenubarIds()).toContain('query')

    // MenuStatePublisher keeps native menu enablement pinned to Main Window ('sql').
    const sent: { disabled: string[]; checked: string[] }[] = []
    const publisher = new MenuStatePublisher({
      commands,
      context: f.context,
      mainWorkspace: () => windows.workspaceOf(windows.main),
      send: state => sent.push(state)
    })
    cleanups.push(() => publisher.dispose())
    publisher.flush()
    expect(sent).toHaveLength(1)
    expect(sent[0].disabled).toContain('ssisWindow.variables')

    // Context menu for SSIS dockTab shows SSIS panes only (never SQL Results/Query Editor).
    const ssisHost: SsisShellHost = {
      reveal: vi.fn(),
      manageLayouts: vi.fn(),
      resetLayout: vi.fn(),
      closePane: vi.fn(),
      paneLocation: pane => pane === 'solutionExplorer' || pane === 'editor' ? 'grid' : 'closed',
      dockPaneAt: vi.fn(),
      tabPaneWith: vi.fn(),
      movePaneToWindow: vi.fn(),
      movePaneToMainWindow: vi.fn(),
      canPopOut: () => false
    }
    const shellCommands = new CommandService({
      state: ws => f.context.getState(ws),
      workspace: () => windows.activeWorkspace()
    })
    cleanups.push(() => shellCommands.dispose())
    const reg = shellContribution({ ...f, commands: shellCommands } as unknown as Parameters<typeof shellContribution>[0], f.host, () => ssisHost)
    cleanups.push(() => reg.dispose())

    const ssisMenus = new MenuService({
      platform: 'win32',
      commands: shellCommands,
      context: f.context,
      mainWorkspace: () => windows.workspaceOf(windows.main),
      keybindings: { lookup: () => undefined },
      theme: { state: { preference: { version: 1, mode: 'dark', darkTheme: 'varia-dark', lightTheme: 'varia-light' }, themes: [] } },
      focus: { capture: () => undefined, restore: () => {} },
      modalOpen: () => false
    })
    cleanups.push(() => ssisMenus.dispose())

    const items = ssisMenus.resolve('dockTab.context', { kind: 'dockTab', pane: 'solutionExplorer', popout: false, workspace: 'ssis' })
    const titles = items.filter(item => item.kind === 'command').map(item => item.title)
    expect(titles).toContain('Tab with SSIS Editor')
    expect(titles).toContain('Tab with Variables')
    expect(titles).toContain('Tab with Find in Solution')
    expect(titles).not.toContain('Tab with Results')
    expect(titles).not.toContain('Tab with Query Editor')
    expect(titles).not.toContain('Tab with Object Explorer')

    // Move into New Window is disabled for SSIS panes in PR 1 (canPopOut returns false).
    const moveItem = items.find(item => item.kind === 'command' && item.id === 'pane.moveToNewWindow')
    expect(moveItem && moveItem.kind === 'command' ? moveItem.enabled : undefined).toBe(false)

    // layout.reset dispatches to SSIS host when activeWorkspace is 'ssis', and to SQL host when 'sql'.
    void shellCommands.execute('layout.reset', { state: { activeWorkspace: 'ssis' } }, 'menu')
    expect(ssisHost.resetLayout).toHaveBeenCalledTimes(1)
    expect(f.host.resetLayout).not.toHaveBeenCalled()

    void shellCommands.execute('layout.reset', { state: { activeWorkspace: 'sql' } }, 'menu')
    expect(f.host.resetLayout).toHaveBeenCalledTimes(1)
    void main
  })

  it('prevents Undo/Redo and Delete/Select All in an SSIS popout from leaking into Main SQL editor or Chromium chrome roles', async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const ssisPop = makeFakeWindow('varia-popout-ssis')
    const chromeBtn = ssisPop.doc.createElement('button')
    chromeBtn.setAttribute('data-workspace', 'ssis-popout')
    ssisPop.doc.body.append(chromeBtn)
    Object.defineProperty(ssisPop.doc, 'activeElement', { value: chromeBtn, configurable: true })

    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    const bindMain = windows.setMainWorkspace(() => 'sql')
    cleanups.push(() => bindMain.dispose())
    const dSsis = windows.add(ssisPop.window, { workspace: 'ssis', popoutKind: 'panel' })
    cleanups.push(() => dSsis.dispose())
    ssisPop.setFocused(true)

    const triggerSpy = vi.fn()
    const focusSpy = vi.fn()
    const editorHost = document.createElement('div')
    document.body.append(editorHost)
    const fakeDocuments = {
      ...f.documents,
      boundEditor: {
        getContainerDomNode: () => editorHost,
        hasTextFocus: () => false,
        focus: focusSpy,
        trigger: triggerSpy
      },
      activeEditors: () => [],
      getSnapshot: () => ({ documents: [{ id: 'q1' }], activeId: 'q1', busy: false }),
      isCustom: () => false
    }
    const runRole = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const commands = new CommandService({
      state: ws => f.context.getState(ws),
      workspace: () => windows.activeWorkspace()
    })
    cleanups.push(() => commands.dispose())
    const regShell = shellContribution({ ...f, commands, documents: fakeDocuments as unknown as typeof f.documents } as unknown as Parameters<typeof shellContribution>[0], f.host)
    const regEdit = editContribution({ commands, documents: fakeDocuments as unknown as typeof f.documents, menuTargets: f.menuTargets, workspace: { active: 'sql' } }, { runRole })
    cleanups.push(() => { regShell.dispose(); regEdit.dispose() })

    await commands.execute('edit.undo', undefined, 'menu')
    expect(triggerSpy).not.toHaveBeenCalled()
    expect(focusSpy).not.toHaveBeenCalled()

    await commands.execute('edit.selectAll', undefined, 'menu')
    expect(runRole).not.toHaveBeenCalled()
    expect(triggerSpy).not.toHaveBeenCalled()
  })

  it('notifies CommandService when Main switches sql -> ssis and then a sql popout gains focus', () => {
    const main = makeFakeWindow('main')
    const sqlPop = makeFakeWindow('varia-popout-sql-focus')
    const registry = new WindowRegistry(main.window)
    const workspace = new WorkspaceService()
    const bindMain = registry.setMainWorkspace(() => workspace.active)
    const commands = new CommandService({ workspace: () => registry.activeWorkspace() })
    const onMainSsis = vi.fn()
    const observer = observeWorkspaceFocusChanges(registry, workspace, commands, onMainSsis)
    const dPop = registry.add(sqlPop.window, { workspace: 'sql', popoutKind: 'panel' })
    cleanups.push(() => { dPop.dispose(); observer.dispose(); commands.dispose(); bindMain.dispose(); workspace.dispose() })

    main.setFocused(true)
    const notifySpy = vi.spyOn(commands, 'notifyWorkspaceChanged')

    // Switch Main from 'sql' -> 'ssis' while Main stays focused.
    expect(workspace.switchTo('ssis')).toBe(true)
    expect(registry.activeWorkspace()).toBe('ssis')
    expect(onMainSsis).toHaveBeenCalledTimes(1)

    // Focus the SQL popout: effective workspace transitions 'ssis' -> 'sql' and MUST notify commands.
    main.setFocused(false)
    sqlPop.setFocused(true)
    expect(registry.activeWorkspace()).toBe('sql')
    expect(notifySpy).toHaveBeenCalledTimes(1)
  })

  it('enforces pane.close when SSIS host is null, rejects foreign pane ids in sqlPaneOf, caps pane.moveToNewWindow at maxWindows, and reads injected windows.activeElement in ContextKeyService.get()', () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    let currentSsisHost: SsisShellHost | null = null
    const commands = new CommandService({
      state: ws => f.context.getState(ws),
      workspace: () => windows.activeWorkspace()
    })
    cleanups.push(() => commands.dispose())
    const reg = shellContribution({ ...f, commands } as unknown as Parameters<typeof shellContribution>[0], f.host, () => currentSsisHost)
    cleanups.push(() => reg.dispose())

    // 1. pane.close disabled when SSIS host is null.
    expect(commands.isEnabled('pane.close', { target: { kind: 'dockTab', pane: 'solutionExplorer', popout: false, workspace: 'ssis' }, state: { activeWorkspace: 'ssis' } })).toBe(false)

    // 2. sqlPaneOf rejects non-SQL pane IDs (e.g. 'variables' without workspace: 'ssis').
    expect(commands.isEnabled('pane.close', { target: { kind: 'dockTab', pane: 'variables', popout: false } })).toBe(false)
    expect(commands.isEnabled('pane.moveToNewWindow', { target: { kind: 'dockTab', pane: 'variables', popout: false } })).toBe(false)

    // 3. pane.moveToNewWindow disables once global panel popout count reaches popoutLimits.maxWindows.
    expect(commands.isEnabled('pane.moveToNewWindow', { target: { kind: 'dockTab', pane: 'explorer', popout: false, workspace: 'sql' } })).toBe(true)
    const disposables: { dispose(): void }[] = []
    for (let i = 0; i < popoutLimits.maxWindows; i++) {
      const pop = makeFakeWindow(`varia-popout-cap-${i}`)
      disposables.push(windows.add(pop.window, { workspace: i % 2 === 0 ? 'sql' : 'ssis', popoutKind: 'panel' }))
    }
    cleanups.push(() => disposables.forEach(d => d.dispose()))
    expect(windows.popoutCount('panel')).toBe(popoutLimits.maxWindows)
    expect(commands.isEnabled('pane.moveToNewWindow', { target: { kind: 'dockTab', pane: 'explorer', popout: false, workspace: 'sql' } })).toBe(false)

    // 4. ContextKeyService.get() reads injected options.windows.activeElement(), not global windows.activeElement().
    const injectedMain = makeFakeWindow('injected-main')
    const injectedChild = makeFakeWindow('injected-child')
    const injectedInput = injectedChild.doc.createElement('input')
    injectedChild.doc.body.append(injectedInput)
    Object.defineProperty(injectedChild.doc, 'activeElement', { value: injectedInput, configurable: true })
    const regWin = new WindowRegistry(injectedMain.window)
    const dInjected = regWin.add(injectedChild.window, { workspace: 'sql', popoutKind: 'panel' })
    injectedChild.setFocused(true)
    const ctx = new ContextKeyService({
      platform: 'win32',
      documents: f.documents,
      queries: f.queries,
      connections: f.connections,
      backend: f.backend,
      editorOptions: f.editorOptions,
      windows: regWin
    })
    cleanups.push(() => { ctx.dispose(); dInjected.dispose() })
    expect(ctx.get().inputFocus).toBe(true)
  })
})

describe('WorkspaceScope', () => {
  it('keeps the commands of a query window as they were while the main window shows SSIS Studio', () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    let main: WorkspaceId = 'sql'
    const bind = windows.setMainWorkspace(() => main)
    cleanups.push(() => bind.dispose())
    const context = new ContextKeyService({ platform: 'win32', documents: f.documents, queries: f.queries, connections: f.connections, backend: f.backend, editorOptions: f.editorOptions, workspace: f.workspace, windows })
    cleanups.push(() => context.dispose())
    const commands = new CommandService({ state: ws => context.getState(ws), workspace: () => windows.activeWorkspace() })
    commands.register('file.new', { run: () => {} })
    const State = () => {
      const [again] = useCommandsEnabled([{ id: 'file.new' }])
      return createElement('span', null, `${useCommandEnabled('file.new')} ${useCommandEnabled('file.new', { target: { kind: 'editor' } } as never)} ${again}`)
    }
    const host = document.createElement('div'), root = createRoot(host)
    cleanups.push(() => act(() => { root.unmount() }))
    const workbench = { commands, context } as unknown as Workbench
    act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: [createElement(State, { key: 'free' }), createElement(WorkspaceScope, { key: 'sql', workspace: 'sql', children: createElement(State) })] })) })
    const shown = () => [...host.children].map(element => element.textContent)
    expect(shown()).toEqual(['true true true', 'true true true'])
    act(() => { main = 'ssis'; f.workspace.switchTo('ssis') })
    expect(shown()).toEqual(['false false false', 'true true true'])
  })

  it('is passed by every component that asks for a command\'s state itself while it draws', () => {
    const calls = globSync('src/renderer/src/**/*.tsx').flatMap(file => readFileSync(file, 'utf8').split('\n').flatMap(line =>
      // A test in a handler runs in the active window, which is the one that was clicked.
      /^\s*if \(/.test(line) ? [] : [...line.matchAll(/\bcommands\.is(?:Enabled|Toggled)\((?:'[^']*'|[^,()]+)(.{0,9})/g)].map(match => ({ file: file.replaceAll('\\', '/'), args: match[1] }))))
    expect(calls.length).toBeGreaterThan(3)
    expect(calls.filter(({ args }) => args !== ', scoped(')).toEqual([])
  })
})
