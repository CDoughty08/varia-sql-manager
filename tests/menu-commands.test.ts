import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectionInfo, connectionOptions, queryOutput, readyBackend, workbenchFixture } from './fixtures/workbench'
import { deferred, TestEditor } from './fixtures/documents'
import type { QueryResult, ResultColumn, VariaApi } from '../src/shared/contracts'
import { connectionTargetOptions } from '../src/shared/connection-targets'
import { descriptor } from './fixtures/results'
import { contextRecord } from '../src/shared/commands/context-keys'
import type { Platform } from '../src/shared/commands/keybindings'
import { KeybindingService, type KeyDownEvent } from '../src/renderer/src/core/keybindings'
import type { SsisShellHost } from '../src/renderer/src/contributions/shell'
import type { CommandArgs } from '../src/renderer/src/core/types'
import { selectAll, type GridSelection } from '../src/renderer/src/grid/selection'
import { argsFor, outputTarget, type ExplorerMenuNode, type InputTarget, type LiveOutput, type OutputTarget, type OutputView } from '../src/renderer/src/menus/targets'
import type { ExplorerNodeRef, ObjectRef } from '../src/shared/explorer/refs'
import { fakeDocument, FakeElement } from './fixtures/elements'
import * as windowTools from '../src/renderer/src/core/windows'
import { keyAt } from './fixtures/entries'
import { stackReveals } from '../src/renderer/src/grid/result-picker'
import type { RemoteViews } from '../src/renderer/src/results/remote-views'
import { summaryEntryKey } from '../src/renderer/src/results/ResultsService'

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })
function setup(options: Parameters<typeof workbenchFixture>[0] = {}) {
  const fixture = workbenchFixture(options)
  cleanups.push(fixture.dispose)
  return fixture
}
/** The bound query editor, with or without text focus, recording the Monaco commands it is asked to run. */
class FocusableEditor extends TestEditor {
  textFocus = true
  trigger = vi.fn()
  focus = vi.fn()
  hasTextFocus(): boolean { return this.textFocus }
}

describe('role-backed commands', () => {
  it('run Electron\'s roles through main, after the menu has put focus back', async () => {
    const { commands, api } = setup()
    const roles = [['edit.cut', 'cut'], ['edit.copy', 'copy'], ['edit.paste', 'paste'], ['edit.delete', 'delete'], ['edit.selectAll', 'selectAll'], ['view.zoomIn', 'zoomIn'], ['view.zoomOut', 'zoomOut'],
      ['view.resetZoom', 'resetZoom'], ['view.toggleFullScreen', 'togglefullscreen'], ['developer.reloadWindow', 'reload'], ['developer.toggleDevTools', 'toggleDevTools']] as const
    for (const [id, role] of roles) {
      api.runRole.mockClear()
      expect(await commands.execute(id, undefined, 'menu'), id).toBe(true)
      expect(api.runRole.mock.calls, id).toEqual([[role]])
    }
  })
  it('delete and select all in the query editor with its own commands, which no role reaches', async () => {
    const { commands, api, documents } = setup()
    const editor = new FocusableEditor()
    documents.create('SQLQuery1.sql', 'SELECT 1', 'master')
    cleanups.push(() => binding.dispose())
    const binding = documents.bindEditor(editor.asEditor())
    await commands.execute('edit.delete', undefined, 'menu')
    await commands.execute('edit.selectAll', undefined, 'menu')
    expect(editor.trigger.mock.calls).toEqual([['menu', 'deleteRight', null], ['menu', 'editor.action.selectAll', null]])
    expect(api.runRole).not.toHaveBeenCalled()
    // Cut, Copy, and Paste reach the editor's EditContext through the role.
    await commands.execute('edit.paste', undefined, 'menu')
    expect(api.runRole.mock.calls).toEqual([['paste']])
    editor.textFocus = false
    await commands.execute('edit.selectAll', undefined, 'menu')
    expect(api.runRole.mock.calls).toEqual([['paste'], ['selectAll']])
  })
  it('report a failed role in the command banner', async () => {
    const { commands, api } = setup()
    api.runRole.mockResolvedValueOnce({ ok: false, error: 'Untrusted IPC sender.' })
    expect(await commands.execute('view.zoomIn', undefined, 'palette')).toBe(false)
    expect(commands.getSnapshot().error).toBe('Could not run “View: Zoom In”: Untrusted IPC sender.')
  })
  it('keep working behind a dialog only for text editing', async () => {
    const fixture = workbenchFixture({ modal: () => true })
    cleanups.push(fixture.dispose)
    expect(await fixture.commands.execute('edit.copy', undefined, 'menu')).toBe(true)
    expect(await fixture.commands.execute('view.zoomIn', undefined, 'menu')).toBe(false)
    expect(fixture.api.runRole.mock.calls).toEqual([['copy']])
  })
})

describe('query output commands', () => {
  it('shows and hides just the targeted query, preserving unrelated focus and per-query check marks', async () => {
    const { commands, documents, context, output } = setup()
    const editor = new FocusableEditor()
    const first = documents.create('SQLQuery1.sql', 'SELECT 1', 'master')
    const second = documents.create('SQLQuery2.sql', 'SELECT 2', 'master')
    const binding = documents.bindEditor(editor.asEditor())
    cleanups.push(() => binding.dispose())
    expect(context.getState().outputPaneVisible).toBe(false)
    await commands.execute('view.toggleResultsPane', undefined, 'keybinding')
    expect(context.getState().outputPaneVisible).toBe(true)
    expect(commands.isToggled('view.toggleResultsPane')).toBe(true)
    expect(commands.isToggled('view.toggleResultsPane', { tabId: first.id })).toBe(false)
    expect(output.get(second.id)).toMatchObject({ shown: true, available: [] })
    documents.activate(first.id)
    expect(context.getState().outputPaneVisible).toBe(false)
    await commands.execute('view.toggleResultsPane', { tabId: second.id }, 'toolbar')
    expect(output.get(second.id).shown).toBe(false)
    expect(documents.active?.id).toBe(first.id)
    expect(editor.focus).not.toHaveBeenCalled()
  })
  it('pins an implicit command before an observer changes the active query', async () => {
    const { commands, documents, output } = setup()
    const first = documents.create('left.sql', '', 'master')
    const second = documents.create('right.sql', '', 'master')
    const hook = commands.onWillExecute(() => documents.activate(first.id))
    cleanups.push(() => hook.dispose())
    expect(await commands.execute('window.results', undefined, 'menu')).toBe(true)
    expect(output.get(first.id).shown).toBe(false)
    expect(output.get(second.id).shown).toBe(true)
  })
  it('requires an open query, rejects stale targets and keeps positions while hidden', async () => {
    const { commands, documents, output } = setup()
    for (const id of ['window.results', 'window.messages', 'window.statistics', 'window.plan', 'window.switchPane', 'view.toggleResultsPane', 'view.toggleOutputPosition'] as const) {
      expect(commands.isEnabled(id)).toBe(false)
      expect(commands.unavailableReason(id)).toBe('Open a query first.')
    }
    const tab = documents.create('query.sql', '', 'master')
    expect(commands.isEnabled('window.results', { tabId: 'closed' })).toBe(false)
    expect(commands.isEnabled('window.plan')).toBe(false)
    expect(commands.isEnabled('window.statistics')).toBe(false)
    expect(commands.unavailableReason('window.plan')).toContain('Display Estimated Execution Plan')
    expect(commands.unavailableReason('window.statistics')).toContain('Include Client Statistics')
    expect(await commands.execute('query.includeClientStatistics', undefined, 'menu')).toBe(true)
    expect(documents.active?.includeClientStatistics).toBe(true)
    expect(output.get(tab.id).shown).toBe(false)
    expect(await commands.execute('view.toggleOutputPosition', undefined, 'menu')).toBe(true)
    expect(output.get(tab.id)).toMatchObject({ position: 'right', shown: false })
    await commands.execute('window.messages', undefined, 'palette')
    expect(output.get(tab.id)).toMatchObject({ position: 'right', shown: true, available: [] })
    documents.openMultiQuery({ mode: 'cross', targets: [] })
    expect(commands.isEnabled('view.toggleOutputPosition')).toBe(false)
    expect(commands.unavailableReason('window.plan')).toContain('Cross-Engine')
  })
  it('publishes pane visibility only when it changes, including Explorer moving into a window', () => {
    const { panes } = setup()
    const listener = vi.fn()
    panes.subscribe(listener)
    expect(panes.location('explorer')).toBe('closed')
    const visible = { explorer: true, editor: true }
    panes.set(visible, { explorer: 'grid', editor: 'grid' })
    panes.set({ ...visible }, { explorer: 'grid', editor: 'grid' })
    expect(listener).toHaveBeenCalledOnce()
    expect(panes.getSnapshot()).toEqual(visible)
    panes.set(visible, { explorer: 'window', editor: 'grid' })
    expect(listener).toHaveBeenCalledTimes(2)
    expect(panes.location('explorer')).toBe('window')
    panes.set({ explorer: true, editor: false })
    expect(panes.location('explorer')).toBe('window')
  })
})

describe('connection and document commands', () => {
  it('disconnect the active query, or every query that is not running', async () => {
    const { commands, documents, connections, api, context, startQuery, files, queries } = setup()
    connections.add(connectionInfo('server-a'), connectionOptions)
    connections.add(connectionInfo('server-b'), connectionOptions)
    const idle = documents.create('idle.sql', 'SELECT 2', 'master', 'server-b')
    const offline = documents.create('offline.sql', '', 'master')
    const active = documents.create('active.sql', 'SELECT 1', 'master', 'server-a')
    expect(context.getState()).toMatchObject({ anyDocumentConnected: true, activeDocumentConnected: true })
    await commands.execute('query.disconnect', undefined, 'menu')
    expect(documents.get(active.id)?.connectionId).toBeUndefined()
    expect(api.closeQuerySession.mock.calls).toEqual([[active.id]])
    // Disconnect All leaves a running query connected and says so.
    documents.activate(idle.id)
    const running = startQuery()
    documents.create('another.sql', '', 'master', 'server-a')
    api.closeQuerySession.mockClear()
    await commands.execute('query.disconnectAll', undefined, 'menu')
    expect(documents.get(idle.id)?.connectionId).toBe('server-b')
    expect(documents.getSnapshot().documents.filter(document => document.connectionId).map(document => document.id)).toEqual([idle.id])
    expect(api.closeQuerySession).toHaveBeenCalledOnce()
    expect(files.getSnapshot().error).toBe('1 query is still running and stayed connected.')
    // One that only waits at a prompt was not sent, so it is not called running.
    const gated = vi.spyOn(queries, 'isGated').mockImplementation(id => id === idle.id)
    await commands.execute('query.disconnectAll', undefined, 'menu')
    expect(files.getSnapshot().error).toBe('1 query is being checked or waits for your answer and stayed connected.')
    gated.mockRestore()
    expect(documents.get(offline.id)?.connectionId).toBeUndefined()
    await running.finish()
    expect(context.getState().anyDocumentConnected).toBe(true)
    await commands.execute('query.disconnectAll', undefined, 'menu')
    expect(context.getState().anyDocumentConnected).toBe(false)
    expect(commands.isEnabled('query.disconnectAll')).toBe(false)
  })
  it('end each session under the document lock, one task for all queries', async () => {
    const { targets, documents, connections, api } = setup()
    connections.add(connectionInfo('server-a'), connectionOptions)
    documents.create('one.sql', '', 'master', 'server-a')
    documents.create('two.sql', '', 'master', 'server-a')
    const closing = deferred<Awaited<ReturnType<typeof api.closeQuerySession>>>()
    api.closeQuerySession.mockReturnValueOnce(closing.promise)
    const task = targets.disconnectAll()
    expect(documents.getSnapshot().busy).toBe(true)
    closing.resolve({ ok: true, value: { closed: true } })
    await task
    expect(documents.getSnapshot()).toMatchObject({ busy: false })
    expect(api.closeQuerySession).toHaveBeenCalledTimes(2)
  })
  it('close every query from Window › Close All Documents', async () => {
    const { commands, documents } = setup()
    expect(commands.isEnabled('file.closeAll')).toBe(false)
    documents.create('one.sql', '', 'master')
    documents.create('two.sql', '', 'master')
    expect(commands.isEnabled('file.closeAll')).toBe(true)
    expect(await commands.execute('file.closeAll', undefined, 'menu')).toBe(true)
    expect(documents.getSnapshot().documents).toEqual([])
  })
})

describe('context menu commands', () => {
  const field = (facts: Partial<Omit<InputTarget, 'kind' | 'element'>> = {}): CommandArgs => ({
    target: { kind: 'input', element: {} as HTMLElement, readOnly: false, secret: false, hasSelection: true, empty: false, canUndo: true, canRedo: true, ...facts }
  })
  it('enable a text field\'s editing commands by what the field allows', () => {
    const { commands } = setup()
    const enabled = (args?: CommandArgs) => (['edit.undo', 'edit.redo', 'edit.cut', 'edit.copy', 'edit.paste', 'edit.delete', 'edit.selectAll'] as const).filter(id => commands.isEnabled(id, args))
    expect(enabled()).toEqual(['edit.undo', 'edit.redo', 'edit.cut', 'edit.copy', 'edit.paste', 'edit.delete', 'edit.selectAll'])
    expect(enabled(field())).toEqual(['edit.undo', 'edit.redo', 'edit.cut', 'edit.copy', 'edit.paste', 'edit.delete', 'edit.selectAll'])
    expect(enabled(field({ hasSelection: false }))).toEqual(['edit.undo', 'edit.redo', 'edit.paste', 'edit.selectAll'])
    expect(enabled(field({ secret: true }))).toEqual(['edit.undo', 'edit.redo', 'edit.paste', 'edit.delete', 'edit.selectAll'])
    expect(enabled(field({ readOnly: true }))).toEqual(['edit.undo', 'edit.redo', 'edit.copy', 'edit.selectAll'])
    expect(enabled(field({ empty: true, hasSelection: false, canUndo: false, canRedo: false }))).toEqual(['edit.paste'])
    // Other targets (the editor's menu) leave them enabled.
    expect(enabled({ target: { kind: 'editor', tabId: 'x' }, tabId: 'x' })).toHaveLength(7)
  })
  it('undo and redo in the field the menu was opened for, the editor\'s find inputs included', async () => {
    const { commands, documents } = setup()
    const editor = new FocusableEditor()
    documents.create('SQLQuery1.sql', 'SELECT 1', 'master')
    const binding = documents.bindEditor(editor.asEditor())
    cleanups.push(() => binding.dispose())
    const execCommand = vi.fn()
    vi.stubGlobal('document', { execCommand, activeElement: null })
    cleanups.push(() => vi.unstubAllGlobals())
    expect(await commands.execute('edit.undo', field(), 'menu')).toBe(true)
    expect(await commands.execute('edit.redo', field(), 'menu')).toBe(true)
    expect(execCommand.mock.calls).toEqual([['undo'], ['redo']])
    expect(editor.trigger).not.toHaveBeenCalled()
    expect(await commands.execute('edit.undo', field({ canUndo: false }), 'menu')).toBe(false)
  })
  it('close every query but the one whose tab the menu is for', async () => {
    const { commands, documents, startQuery, files, connections } = setup()
    const one = documents.create('one.sql', '', 'master'), two = documents.create('two.sql', '', 'master')
    expect(commands.isEnabled('file.closeOthers', { tabId: one.id })).toBe(true)
    expect(commands.isEnabled('file.closeOthers', { tabId: 'gone' })).toBe(false)
    connections.add(connectionInfo('server-a'), connectionOptions)
    const three = documents.create('three.sql', 'SELECT 3', 'master', 'server-a')
    const running = startQuery()
    expect(await commands.execute('file.closeOthers', { tabId: one.id }, 'menu')).toBe(true)
    // The running query stays open and is reported; without a tab, the active query is kept.
    expect(documents.getSnapshot().documents.map(document => document.id)).toEqual([one.id, three.id])
    expect(files.getSnapshot().error).toBe('1 query is still running and stayed open.')
    await running.finish()
    expect(await commands.execute('file.closeOthers', undefined, 'palette')).toBe(true)
    expect(documents.getSnapshot().documents.map(document => document.id)).toEqual([three.id])
    expect(commands.isEnabled('file.closeOthers')).toBe(false)
    expect(documents.get(two.id)).toBeUndefined()
  })
  it('keep pinned queries when closing every query but one, and have nothing to close when only they are left', async () => {
    const { commands, documents } = setup()
    const one = documents.create('one.sql', '', 'master'), pinned = documents.create('pinned.sql', '', 'master'), three = documents.create('three.sql', '', 'master')
    documents.setPinned(pinned.id, true)
    const open = () => documents.getSnapshot().documents.map(document => document.id).sort()
    expect(await commands.execute('file.closeOthers', { tabId: one.id }, 'menu')).toBe(true)
    expect(open()).toEqual([one.id, pinned.id].sort())
    expect(documents.get(three.id)).toBeUndefined()
    expect(commands.isEnabled('file.closeOthers', { tabId: one.id })).toBe(false)
    expect(commands.isEnabled('file.closeOthers', { tabId: pinned.id })).toBe(true)
  })
  it('close only the queries of the tab\'s own editor group, whether beside it or to its right', async () => {
    const { commands, documents, editorGroups } = setup()
    const [one, two, three, other, last] = ['one', 'two', 'three', 'other', 'last'].map(name => documents.create(`${name}.sql`, '', 'master').id)
    editorGroups.update({ activeGroup: 'g1', groups: [{ id: 'g1', documents: [one, two, three], active: two }, { id: 'g2', documents: [other], active: other }, { id: 'g3', windowId: 'p1', documents: [last], active: last }] })
    expect([one, other, last].map(tabId => commands.isEnabled('file.closeOthers', { tabId }))).toEqual([true, false, false])
    expect(await commands.execute('file.closeToRight', { tabId: two }, 'menu')).toBe(true)
    expect(documents.getSnapshot().documents.map(document => document.id)).toEqual([one, two, other, last])
    expect(await commands.execute('file.closeOthers', { tabId: two }, 'menu')).toBe(true)
    expect(documents.getSnapshot().documents.map(document => document.id)).toEqual([two, other, last])
  })
  it('copy a saved query\'s path and show it in its folder through main, and stay disabled for an unsaved one', async () => {
    const { commands, documents, api } = setup()
    const saved = documents.create('saved.sql', '', 'master', undefined, false, { id: '6f0c9a77-0d3b-4c39-9a2e-36c4a1f5e6a1', name: 'saved.sql', path: '/queries/saved.sql', encoding: 'utf8', readOnly: false })
    const unsaved = documents.create('SQLQuery2.sql', '', 'master')
    for (const id of ['file.copyPath', 'file.revealInFolder'] as const) {
      expect(commands.isEnabled(id), id).toBe(false)
      expect(commands.isEnabled(id, { tabId: saved.id }), id).toBe(true)
    }
    expect(await commands.execute('file.copyPath', { tabId: saved.id }, 'menu')).toBe(true)
    expect(await commands.execute('file.revealInFolder', { tabId: saved.id }, 'menu')).toBe(true)
    expect(await commands.execute('file.copyPath', { tabId: unsaved.id }, 'menu')).toBe(false)
    expect(api.writeClipboardText.mock.calls).toEqual([['/queries/saved.sql']])
    expect(api.revealSqlFile.mock.calls).toEqual([['6f0c9a77-0d3b-4c39-9a2e-36c4a1f5e6a1']])
    api.revealSqlFile.mockResolvedValueOnce({ ok: false, error: 'This SQL file is no longer open. Use Save As to select a file.' })
    expect(await commands.execute('file.revealInFolder', { tabId: saved.id }, 'menu')).toBe(false)
    expect(commands.getSnapshot().error).toBe('Could not run “File: Open Containing Folder”: This SQL file is no longer open. Use Save As to select a file.')
  })
  it('moves Explorer to a window, docks it back and closes either SQL panel by its tab', async () => {
    const { commands, host } = setup()
    const tab = (pane: 'explorer' | 'editor'): CommandArgs => ({ target: { kind: 'dockTab', pane, popout: false } })
    const enabled = (args?: CommandArgs) => (['pane.moveToNewWindow', 'pane.moveToMainWindow', 'pane.close', 'pane.closeEditor'] as const).filter(id => commands.isEnabled(id, args))
    expect(enabled(tab('explorer'))).toEqual(['pane.moveToNewWindow', 'pane.close', 'pane.closeEditor'])
    expect(enabled(tab('editor'))).toEqual(['pane.close', 'pane.closeEditor'])
    expect(enabled()).toEqual([])
    await commands.execute('pane.moveToNewWindow', tab('explorer'), 'menu')
    vi.mocked(host.paneLocation).mockImplementation(pane => pane === 'explorer' ? 'window' : 'grid')
    expect(enabled(tab('explorer'))).toEqual(['pane.moveToMainWindow', 'pane.close', 'pane.closeEditor'])
    await commands.execute('pane.moveToMainWindow', tab('explorer'), 'menu')
    await commands.execute('pane.closeEditor', tab('editor'), 'menu')
    expect([vi.mocked(host.movePaneToWindow).mock.calls, vi.mocked(host.movePaneToMainWindow).mock.calls, vi.mocked(host.closePane).mock.calls]).toEqual([[['explorer']], [['explorer']], [['editor']]])
    vi.mocked(host.paneLocation).mockReturnValue('closed')
    expect(enabled(tab('explorer'))).toEqual([])
  })
  it('closes SSIS Studio\'s editor panel from its own menu, and leaves SQL Workbench\'s alone', async () => {
    const ssisHost = { paneLocation: vi.fn(() => 'grid' as const), closePane: vi.fn() }
    const { commands, host, menus, workspace } = setup({ ssisHost: ssisHost as unknown as SsisShellHost })
    workspace.switchTo('ssis')
    const target = { kind: 'dockTab', pane: 'editor', workspace: 'ssis', popout: false } as const
    expect(menus.resolve('dockTab.context', target).flatMap(item => item.kind === 'command' && item.title.startsWith('Close') ? [item.title] : [])).toEqual(['Close SSIS Editor Panel'])
    expect(await commands.execute('pane.closeSsisEditor', { target }, 'menu')).toBe(true)
    expect(ssisHost.closePane.mock.calls).toEqual([['editor']])
    expect(host.closePane).not.toHaveBeenCalled()
  })
  it('docks SQL panels together only when both are present', async () => {
    const { commands, host, menus } = setup()
    const tab = (pane: 'explorer' | 'editor'): CommandArgs => ({ target: { kind: 'dockTab', pane, popout: false } })
    vi.mocked(host.paneLocation).mockImplementation(pane => pane === 'editor' ? 'closed' : 'grid')
    const ids = ['pane.dockLeft', 'pane.dockRight', 'pane.dockTop', 'pane.dockBottom', 'pane.tabWithExplorer', 'pane.tabWithEditor'] as const
    const enabled = (args?: CommandArgs) => ids.filter(id => commands.isEnabled(id, args))
    expect(enabled(tab('explorer'))).toEqual(['pane.dockLeft', 'pane.dockRight', 'pane.dockTop', 'pane.dockBottom'])
    expect(enabled(tab('editor'))).toEqual([])
    expect(enabled()).toEqual([])
    vi.mocked(host.paneLocation).mockReturnValue('grid')
    const titles = (pane: 'explorer' | 'editor') => menus.resolve('dockTab.context', { kind: 'dockTab', pane, popout: false }).flatMap(item => item.kind === 'command' && item.id.startsWith('pane.tabWith') ? [item.title] : [])
    expect(titles('explorer')).toEqual(['Tab with Query Editor'])
    expect(titles('editor')).toEqual(['Tab with Object Explorer'])
    await commands.execute('pane.dockRight', tab('explorer'), 'menu')
    await commands.execute('pane.dockTop', tab('editor'), 'menu')
    await commands.execute('pane.tabWithExplorer', tab('editor'), 'menu')
    expect([vi.mocked(host.dockPaneAt).mock.calls, vi.mocked(host.tabPaneWith).mock.calls]).toEqual([[['explorer', 'right'], ['editor', 'top']], [['editor', 'explorer']]])
  })
  it('show and hide the tabs of panels alone in their group from Window › Panel Tabs, and remember it', async () => {
    const { commands, context, shellOptions, api } = setup()
    expect([context.getState().panelTabsVisible, shellOptions.getSnapshot().panelTabs]).toEqual([false, false])
    await commands.execute('window.togglePanelTabs', undefined, 'menu')
    expect([context.getState().panelTabsVisible, shellOptions.getSnapshot().panelTabs]).toEqual([true, true])
    expect(api.updateSettings).toHaveBeenLastCalledWith({ 'environment.layout.panelTabs': true })
    await commands.execute('window.togglePanelTabs', undefined, 'menu')
    expect(context.getState().panelTabsVisible).toBe(false)
  })
  it('open the focused element\'s menu for Shift+F10, except over the quick input', async () => {
    const { commands, menus, quickInput } = setup()
    const open = vi.spyOn(menus, 'openForElement').mockReturnValue(true)
    const focused = {}
    vi.stubGlobal('document', { activeElement: focused })
    cleanups.push(() => vi.unstubAllGlobals())
    expect(await commands.execute('workbench.showContextMenu', undefined, 'keybinding')).toBe(true)
    expect(open.mock.calls).toEqual([[focused, { keyboard: true }]])
    quickInput.show({ ariaLabel: 'Command Palette', placeholder: '', noun: 'commands', items: [], onDidAccept: () => {} })
    expect(commands.isEnabled('workbench.showContextMenu')).toBe(false)
  })
})

describe('Object Explorer commands', () => {
  let ids = 1000
  /** A context menu's target: a node of server-a (unless named), as the tree captures it when the menu opens. */
  const at = (ref: ExplorerNodeRef, connectionId = 'server-a', lost = false): CommandArgs => ({ target: { kind: 'explorer', node: {
    id: ++ids, lost, connectionId, ref, label: 'node', kind: ref.type === 'folder' ? 'folder' : ref.object.kind, ...(ref.type === 'folder' ? { folder: ref.folder } : {})
  } } })
  const on = (object: ObjectRef, connectionId?: string, lost?: boolean) => at({ type: 'object', object }, connectionId, lost)
  const appDataRef: ObjectRef = { kind: 'database', name: 'AppData' }
  const server = on({ kind: 'server' }), appData = on(appDataRef), orders = on({ kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' })
  const tables = at({ type: 'folder', owner: appDataRef, folder: 'tables' }), background: CommandArgs = { target: { kind: 'explorer' } }
  function connected(options: Parameters<typeof workbenchFixture>[0] = {}) {
    const fixture = setup(options)
    fixture.api.push(readyBackend())
    fixture.connections.add(connectionInfo('server-a'), connectionOptions)
    return fixture
  }
  /** The tree's node with this label, once loaded. */
  const find = async (fixture: ReturnType<typeof setup>, label: string) => {
    let id: number | undefined
    await vi.waitFor(() => { id = fixture.explorer.getSnapshot().rows.nodes.find(node => node?.label === label)?.id; expect(id, label).toBeDefined() })
    return id!
  }
  /** Selects dbo.Orders, as a right-click on it does, and returns its menu's arguments. */
  const selectOrders = async (fixture: ReturnType<typeof setup>): Promise<CommandArgs> => {
    for (const label of ['Databases', 'AppData', 'Tables']) fixture.explorer.expand(await find(fixture, label))
    const id = await find(fixture, 'dbo.Orders')
    fixture.explorer.select(id)
    return { target: { kind: 'explorer', node: fixture.explorer.menuNode(id)! } }
  }
  it('open a new query on a server\'s or database\'s connection and put focus in its editor', async () => {
    const { commands, documents } = connected()
    const editor = new FocusableEditor()
    documents.create('SQLQuery1.sql', '', 'master')
    const binding = documents.bindEditor(editor.asEditor())
    cleanups.push(() => binding.dispose())
    expect(await commands.execute('explorer.newQuery', server, 'menu')).toBe(true)
    expect(documents.active).toMatchObject({ connectionId: 'server-a', database: 'master', dirty: false })
    expect(await commands.execute('explorer.newQuery', appData, 'menu')).toBe(true)
    expect(documents.active).toMatchObject({ connectionId: 'server-a', database: 'AppData' })
    expect(editor.focus).toHaveBeenCalledTimes(2)
    for (const args of [on({ kind: 'server' }, 'gone'), on({ kind: 'server' }, 'server-a', true), orders, tables, background]) expect(commands.isEnabled('explorer.newQuery', args)).toBe(false)
  })
  it('act on the selected node from F5, the toolbar, and the palette', async () => {
    const fixture = connected(), { commands, documents, explorer, api } = fixture
    // Connecting selects and expands the server.
    expect(explorer.target()).toMatchObject({ kind: 'server', connectionId: 'server-a' })
    expect(commands.isEnabled('explorer.newQuery')).toBe(true)
    expect(await commands.execute('explorer.copyName', undefined, 'palette')).toBe(true)
    explorer.select(await find(fixture, 'Databases'))
    explorer.expand(await find(fixture, 'Databases'))
    expect(commands.isEnabled('explorer.newQuery')).toBe(false)
    expect(commands.isEnabled('explorer.copyName')).toBe(false)
    explorer.select(await find(fixture, 'AppData'))
    expect(await commands.execute('explorer.newQuery', undefined, 'palette')).toBe(true)
    expect(documents.active).toMatchObject({ connectionId: 'server-a', database: 'AppData' })
    expect(commands.isEnabled('explorer.selectTopRows')).toBe(false)
    explorer.expand(await find(fixture, 'AppData'))
    explorer.expand(await find(fixture, 'Tables'))
    explorer.select(await find(fixture, 'dbo.Orders'))
    expect(await commands.execute('explorer.scriptCreateToClipboard', undefined, 'palette')).toBe(true)
    expect(await commands.execute('explorer.copyName', undefined, 'palette')).toBe(true)
    expect(api.writeClipboardText.mock.calls).toEqual([['server-a.example'], ['-- create dbo.Orders'], ['[dbo].[Orders]']])
    expect(api.scriptObjects.mock.calls.map(([params]) => [params.connectionId, params.targets, params.verb])).toEqual([['server-a', [{ kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' }], 'create']])
  })
  it('select as many rows as Tools › Options says', async () => {
    const fixture = connected({ settings: { 'objectExplorer.selectTopRows': 50 } }), { commands, documents, model } = fixture
    expect(await commands.execute('explorer.selectTopRows', await selectOrders(fixture), 'menu')).toBe(true)
    expect(model(documents.active!.id).getValue()).toContain('SELECT TOP (50) [Id]')
  })
  it('select the top 1000 rows of a table by its columns and run them on its database', async () => {
    const fixture = connected(), { commands, documents, api, model } = fixture
    const menu = await selectOrders(fixture)
    expect(await commands.execute('explorer.selectTopRows', menu, 'menu')).toBe(true)
    expect(api.tableColumns.mock.calls).toEqual([['server-a', 'AppData', 'dbo', 'Orders']])
    const script = ['/****** Script for SelectTopNRows command from Varia SQL Manager ******/', 'SELECT TOP (1000) [Id]', '      ,[CustomerName]', '  FROM [AppData].[dbo].[Orders]'].join('\n')
    const tab = documents.active!
    expect(model(tab.id).getValue()).toBe(script)
    // The menu can make it again, so closing it asks nothing. It ran on AppData (the result then names the database).
    expect(tab).toMatchObject({ connectionId: 'server-a', dirty: false })
    expect(api.execute.mock.calls.map(([options]) => [options.sql, options.database, options.sessionId])).toEqual([[script, 'AppData', tab.id]])
    api.tableColumns.mockResolvedValueOnce({ ok: false, error: 'The table or view no longer exists.' })
    expect(await commands.execute('explorer.selectTopRows', menu, 'menu')).toBe(false)
    expect(commands.getSnapshot().error).toBe('Could not run “Object Explorer: Select Top 1000 Rows”: The table or view no longer exists.')
    expect(documents.getSnapshot().documents).toHaveLength(1)
    expect(commands.isEnabled('explorer.selectTopRows', tables)).toBe(false)
  })
  it('script a table from its menu to a new query, a file, or the clipboard, and report a failure in the banner', async () => {
    const fixture = connected(), { commands, documents, api, model } = fixture
    const menu = await selectOrders(fixture)
    expect(await commands.execute('explorer.scriptCreateToNewQuery', menu, 'menu')).toBe(true)
    expect(documents.active).toMatchObject({ name: expect.stringMatching(/^SQLQuery\d+\.sql$/), connectionId: 'server-a', database: 'AppData', dirty: false })
    expect(model(documents.active!.id).getValue()).toBe('-- create dbo.Orders')
    expect(await commands.execute('explorer.scriptDropToFile', menu, 'menu')).toBe(true)
    expect(api.saveSqlFile.mock.calls).toEqual([[{ name: 'dbo.Orders.sql', content: '-- drop dbo.Orders', saveAs: true }]])
    expect(api.releaseSqlFile.mock.calls).toEqual([['file-id']])
    expect(await commands.execute('explorer.scriptSelectToClipboard', menu, 'menu')).toBe(true)
    expect(api.writeClipboardText.mock.calls).toEqual([['-- select dbo.Orders']])
    expect(api.scriptObjects.mock.calls.map(([params]) => params.verb)).toEqual(['create', 'drop', 'select'])
    // A table has no ALTER or EXECUTE script, and the empty area's menu scripts nothing.
    for (const id of ['explorer.scriptAlterToNewQuery', 'explorer.scriptExecuteToClipboard', 'explorer.modify'] as const) expect(commands.isEnabled(id, menu), id).toBe(false)
    expect(commands.isEnabled('explorer.scriptCreateToClipboard', background)).toBe(false)
    expect(documents.getSnapshot().documents).toHaveLength(1)
    api.scriptObjects.mockResolvedValueOnce({ ok: true, value: { database: 'AppData', warnings: [], commands: 1, elapsedMs: 1, error: { code: 'NOT_FOUND', message: 'dbo.Orders no longer exists.', retryable: false } } })
    expect(await commands.execute('explorer.scriptCreateToNewQuery', menu, 'menu')).toBe(false)
    expect(commands.getSnapshot().error).toBe('Could not run “Object Explorer: Script as CREATE to New Query Editor Window”: dbo.Orders no longer exists.')
  })
  it('copy a node\'s name: the server as connected to, or the quoted object name', async () => {
    const { commands, api } = connected()
    const column = on({ kind: 'column', database: 'AppData', parent: { kind: 'table', schema: 'dbo', name: 'Orders' }, name: 'Id' })
    const parameter = on({ kind: 'parameter', database: 'AppData', parent: { kind: 'procedure', schema: 'dbo', name: 'Ship' }, name: '@id' })
    for (const args of [server, appData, on({ kind: 'login', name: 'sa' }), orders, column, parameter]) expect(await commands.execute('explorer.copyName', args, 'menu')).toBe(true)
    expect(api.writeClipboardText.mock.calls).toEqual([['server-a.example'], ['[AppData]'], ['[sa]'], ['[dbo].[Orders]'], ['[Id]'], ['@id']])
    const returnValue = on({ kind: 'returnValue', database: 'AppData', parent: { kind: 'function', schema: 'dbo', name: 'Total' } })
    for (const args of [tables, background, returnValue, on({ kind: 'server' }, 'gone'), on({ kind: 'server' }, 'server-a', true)]) expect(commands.isEnabled('explorer.copyName', args)).toBe(false)
  })
  it('refresh the node the menu is for, else the selected node; the empty area refreshes everything', async () => {
    const { commands, explorer } = connected()
    const refresh = vi.spyOn(explorer, 'refresh')
    await commands.execute('explorer.refresh', tables, 'menu')
    await commands.execute('explorer.refresh', background, 'menu')
    await commands.execute('explorer.refresh', undefined, 'keybinding')
    const root = explorer.rootIds[0]
    expect(refresh.mock.calls).toEqual([[(tables.target as { node: { id: number } }).node.id], [undefined], [root]])
  })
  it('open Filter Settings for a folder that can be filtered, and remove a folder\'s filter', async () => {
    const fixture = connected(), { commands, explorer } = fixture
    const filtered: CommandArgs = { target: { kind: 'explorer', node: { ...(tables.target as { node: ExplorerMenuNode }).node, filtered: true } } }
    // From the menu's node (this one is not in the tree, so it fails with a message); the server, a database and the
    // empty area cannot be filtered.
    expect(await commands.execute('explorer.filter', tables, 'menu')).toBe(false)
    expect(commands.getSnapshot().error).toBe('Could not run “Object Explorer: Filter Settings…”: Select a folder that can be filtered.')
    for (const args of [server, appData, background, on({ kind: 'server' }, 'server-a', true)]) expect(commands.isEnabled('explorer.filter', args)).toBe(false)
    expect(commands.isEnabled('explorer.removeFilter', tables)).toBe(false)
    expect(commands.isEnabled('explorer.removeFilter', filtered)).toBe(true)
    // From the selection: the toolbar, the palette, and the capped row's Enter.
    expect(commands.isEnabled('explorer.filter')).toBe(false)
    explorer.expand(await find(fixture, 'Databases'))
    const databases = await find(fixture, 'Databases')
    explorer.select(databases)
    expect(await commands.execute('explorer.filter', undefined, 'toolbar')).toBe(true)
    expect(explorer.filterDialog.getSnapshot()).toBe(databases)
    explorer.closeFilter()
    explorer.setFilter(databases, { name: { op: 'contains', value: 'App' } })
    expect(commands.isEnabled('explorer.removeFilter')).toBe(true)
    expect(await commands.execute('explorer.removeFilter', undefined, 'palette')).toBe(true)
    expect(explorer.filter(databases)).toBeUndefined()
    expect(commands.isEnabled('explorer.removeFilter')).toBe(false)
  })
  it('stop every load and collapse everything below the servers', async () => {
    const { commands, explorer } = connected()
    const stop = vi.spyOn(explorer, 'stop'), collapse = vi.spyOn(explorer, 'collapseAll')
    expect(commands.isEnabled('explorer.collapseAll')).toBe(true)
    await commands.execute('explorer.stop', undefined, 'toolbar')
    await commands.execute('explorer.collapseAll', undefined, 'toolbar')
    expect([stop.mock.calls.length, collapse.mock.calls.length]).toEqual([1, 1])
  })
  it('send both server disconnect actions through the host preflight, including a running query', async () => {
    const { commands, documents, host, quickInput, startQuery } = connected()
    expect(await commands.execute('connection.disconnect', server, 'menu')).toBe(true)
    expect(vi.mocked(host.disconnect).mock.calls).toEqual([['server-a']])
    expect(quickInput.getSnapshot()).toMatchObject({ visible: false })
    documents.create('SQLQuery1.sql', 'SELECT 1', 'master', 'server-a')
    const running = startQuery()
    expect(commands.isEnabled('connection.disconnect', server)).toBe(true)
    expect(await commands.execute('connection.disconnectAndRemove', server, 'menu')).toBe(true)
    expect(vi.mocked(host.disconnect).mock.calls).toEqual([['server-a'], ['server-a', true]])
    expect(commands.isEnabled('connection.disconnect', on({ kind: 'server' }, 'gone'))).toBe(false)
    expect(commands.isEnabled('connection.disconnectAndRemove', on({ kind: 'server' }, 'gone'))).toBe(false)
    // The picker delegates the same preflight for the server the user chooses.
    expect(commands.isEnabled('connection.disconnect')).toBe(true)
    await running.finish()
    expect(commands.isEnabled('connection.disconnect', server)).toBe(true)
  })
  it('label a server node\'s server with an environment, else the active query\'s server, else one the user picks', async () => {
    const { commands, documents, host, quickInput, connections } = connected()
    expect(await commands.execute('connection.environment', server, 'menu')).toBe(true)
    expect(vi.mocked(host.editEnvironment).mock.calls).toEqual([['server-a']])
    // Not for a lost server, nor one that went away while its menu was open.
    connections.add(connectionInfo('server-l', 0), connectionOptions)
    for (const args of [on({ kind: 'server' }, 'server-l', true), on({ kind: 'server' }, 'gone')]) expect(commands.isEnabled('connection.environment', args)).toBe(false)
    expect(await commands.execute('connection.environment', undefined, 'palette')).toBe(true)
    expect(quickInput.getSnapshot()).toMatchObject({ visible: true, ariaLabel: 'Set Connection Environment', rows: [{ item: { id: 'server-a' } }] })
    quickInput.hide('cancel')
    documents.create('SQLQuery1.sql', 'SELECT 1', 'master', 'server-a')
    expect(await commands.execute('connection.environment', undefined, 'menu')).toBe(true)
    expect(vi.mocked(host.editEnvironment).mock.calls).toEqual([['server-a'], ['server-a']])
  })
  it('offer disconnect and removal separately, preserving long-operation blockers in both paths', async () => {
    const { commands, host, menus, longRuns, quickInput } = connected()
    const connectionItems = menus.resolve('explorer.context', server.target).filter(item => item.kind === 'command' && item.id.startsWith('connection.'))
    expect(connectionItems.map(item => item.kind === 'command' ? item.title : '')).toEqual(['Connect…', 'Disconnect', 'Disconnect and Remove from Explorer', 'Environment…'])
    expect(commands.isEnabled('connection.removeFromExplorer', server)).toBe(false)
    const run = longRuns.begin({ kind: 'restore', connectionId: 'server-a', server: 'sql.example.test' })
    for (const command of ['connection.disconnect', 'connection.disconnectAndRemove'] as const) {
      expect(commands.isEnabled(command, server)).toBe(false)
      expect(await commands.execute(command, undefined, 'palette')).toBe(true)
      expect(quickInput.getSnapshot().rows[0].item).toMatchObject({ id: 'server-a', disabled: true })
      quickInput.hide('cancel')
    }
    expect(host.disconnect).not.toHaveBeenCalled()
    run.dispose()
    expect(await commands.execute('connection.disconnectAndRemove', undefined, 'palette')).toBe(true)
    quickInput.accept()
    expect(host.disconnect).toHaveBeenCalledWith('server-a', true)
  })
  it('reconnect or remove a lost server from its menu, and pick among the lost ones elsewhere', async () => {
    const { commands, host, connections, quickInput } = connected()
    connections.add(connectionInfo('server-l', 0), connectionOptions)
    expect(connections.get('server-l')).toMatchObject({ lost: true })
    const lost = on({ kind: 'server' }, 'server-l', true)
    expect(await commands.execute('connection.reconnect', lost, 'menu')).toBe(true)
    expect(await commands.execute('connection.removeFromExplorer', lost, 'menu')).toBe(true)
    expect([vi.mocked(host.reconnect).mock.calls, vi.mocked(host.removeConnection).mock.calls]).toEqual([[['server-l']], [['server-l']]])
    expect(host.disconnect).not.toHaveBeenCalled()
    // Not for a live server, nor for a lost one that was reconnected or removed meanwhile.
    for (const args of [server, on({ kind: 'server' }, 'server-x', true)]) {
      expect(commands.isEnabled('connection.reconnect', args)).toBe(false)
      expect(commands.isEnabled('connection.removeLost', args)).toBe(false)
      expect(commands.isEnabled('connection.removeFromExplorer', args)).toBe(false)
      expect(commands.isEnabled('connection.disconnectAndRemove', lost)).toBe(false)
    }
    expect(await commands.execute('connection.removeLost', undefined, 'palette')).toBe(true)
    expect(quickInput.getSnapshot()).toMatchObject({ visible: true, ariaLabel: 'Remove from Explorer', rows: [{ item: { id: 'server-l' } }] })
  })
  it('reject stale offline menus during a connection attempt and after Explorer removal', async () => {
    const { commands, connectionTargets, host } = connected()
    const targetId = crypto.randomUUID()
    connectionTargets.add({ id: targetId, options: connectionTargetOptions(connectionOptions), details: { autoReconnect: 'inherit' }, inExplorer: true, resumeWanted: false })
    const offline = on({ kind: 'server' }, targetId, true)
    for (const id of ['connection.reconnect', 'connection.removeFromExplorer'] as const) expect(commands.isEnabled(id, offline)).toBe(true)
    expect(connectionTargets.beginConnect(targetId, 1, crypto.randomUUID())).toBeDefined()
    for (const id of ['connection.reconnect', 'connection.removeFromExplorer'] as const) expect(commands.isEnabled(id, offline)).toBe(false)
    connectionTargets.cancelConnect(targetId)
    connectionTargets.removeFromExplorer(targetId)
    // The workspace collector forgets an Explorer-removed target with no document references.
    await Promise.resolve()
    expect(connectionTargets.get(targetId)).toBeUndefined()
    for (const id of ['connection.reconnect', 'connection.removeFromExplorer'] as const) {
      expect(commands.isEnabled(id, offline)).toBe(false)
      expect(await commands.execute(id, undefined, 'palette')).toBe(false)
    }
    expect(host.reconnect).not.toHaveBeenCalled()
    expect(host.removeConnection).not.toHaveBeenCalled()
  })
  it('leave a server lost with a backend restart alone, even when the restart comes while a command waits', async () => {
    const fixture = connected(), { commands, documents, api, connections } = fixture
    const menu = await selectOrders(fixture)
    const columns = deferred<Awaited<ReturnType<typeof api.tableColumns>>>(), script = deferred<Awaited<ReturnType<typeof api.scriptObjects>>>()
    api.tableColumns.mockReturnValueOnce(columns.promise)
    api.scriptObjects.mockReturnValueOnce(script.promise)
    const selecting = commands.execute('explorer.selectTopRows', orders, 'menu'), scripting = commands.execute('explorer.scriptCreateToNewQuery', menu, 'menu')
    // The backend restarts: server-a's generation is gone, and Object Explorer shows it as lost.
    api.push({ status: 'restarting', generation: 1, lost: { generation: 1, reason: 'crash', connections: 1, queries: 0 }, retryInMs: 0 })
    expect(connections.get('server-a')).toMatchObject({ lost: true })
    columns.resolve({ ok: true, value: { columns: [{ name: 'Id', dataType: 'int' }], truncated: false } })
    script.resolve({ ok: true, value: { text: 'CREATE TABLE [dbo].[Orders] (Id int);', database: 'AppData', warnings: [], commands: 1, elapsedMs: 1 } })
    expect(await selecting).toBe(true)
    // The script's server went away while it ran: nothing opens, and the banner says why.
    expect(await scripting).toBe(false)
    expect(commands.getSnapshot().error).toContain('The server was disconnected before scripting finished.')
    expect(documents.getSnapshot().documents).toHaveLength(0)
    expect(api.execute).not.toHaveBeenCalled()
    api.push(readyBackend(2))
    for (const id of ['explorer.newQuery', 'explorer.copyName', 'connection.disconnect'] as const) expect(commands.isEnabled(id, server), id).toBe(false)
    for (const id of ['explorer.selectTopRows', 'explorer.scriptCreateToNewQuery', 'explorer.scriptCreateToFile', 'explorer.scriptCreateToClipboard', 'explorer.copyName'] as const) expect(commands.isEnabled(id, orders), id).toBe(false)
    for (const id of ['explorer.scriptCreateToNewQuery', 'explorer.scriptCreateToClipboard'] as const) expect(commands.isEnabled(id, menu), id).toBe(false)
    expect(await commands.execute('explorer.newQuery', server, 'menu')).toBe(false)
    expect(documents.getSnapshot().documents).toHaveLength(0)
  })
  it('reconnect or remove a server lost with a backend restart from its node\'s menu, and reconnect a lost query from Query › Connection', async () => {
    const { commands, documents, api, connections, host, menus, quickInput } = connected()
    const tab = documents.create('SQLQuery1.sql', 'SELECT 1', 'master', 'server-a')
    connections.add(connectionInfo('server-b'), connectionOptions)
    api.push({ status: 'restarting', generation: 1, lost: { generation: 1, reason: 'crash', connections: 2, queries: 0 }, retryInMs: 0 })
    api.push(readyBackend(2))
    const lost = on({ kind: 'server' }, 'server-b', true)
    const items = (resolved: ReturnType<typeof menus.resolve>) => resolved.map(item => item.kind === 'command' ? [item.title, item.enabled] : item.kind)
    expect(items(menus.resolve('explorer.context', lost.target))).toEqual([['Connect…', true], ['Reconnect…', true], ['Remove from Explorer', true], 'separator', ['Move Up', false], ['Move Down', false]])
    // A lost server's node acts on that server, not on the active query's lost one.
    expect(await commands.execute('connection.reconnect', lost, 'menu')).toBe(true)
    expect(await commands.execute('connection.removeLost', lost, 'menu')).toBe(true)
    expect([vi.mocked(host.reconnect).mock.calls, vi.mocked(host.removeConnection).mock.calls]).toEqual([[['server-b']], [['server-b']]])
    const connection = menus.resolve('query').find(item => item.key === 'query.connection')
    if (connection?.kind !== 'submenu') throw new Error('Query › Connection is missing')
    expect(items(connection.items)).toEqual([['Connect…', true], ['Disconnect', false], ['Disconnect All Queries', false], ['Reconnect…', true], 'separator', ['Change Connection…', true], ['Environment…', false]])
    expect(await commands.execute('connection.reconnect', { tabId: tab.id }, 'menu')).toBe(true)
    expect(vi.mocked(host.reconnect).mock.calls.at(-1)).toEqual(['server-a'])
    expect(quickInput.getSnapshot()).toMatchObject({ visible: false })
    // Once the server is reconnected or removed, its node can do neither.
    connections.remove('server-b')
    for (const id of ['connection.reconnect', 'connection.removeLost'] as const) expect(commands.isEnabled(id, lost), id).toBe(false)
  })
})

describe('Query Output commands', () => {
  const results: QueryResult = { ...queryOutput, messages: [{ text: 'hello', kind: 'info' }], resultSets: [descriptor(1), descriptor(2, { index: 1 })] }
  /** A query that has run and shows `value`, and targets for its views, each over an element of the fake document. */
  async function ran(platform: Platform = 'win32', value: QueryResult = results, settings: NonNullable<Parameters<typeof workbenchFixture>[0]>['settings'] = {}) {
    const fixture = workbenchFixture({ platform, settings })
    cleanups.push(fixture.dispose)
    fixture.connections.add(connectionInfo('server-a'), connectionOptions)
    const tab = fixture.documents.create('SQLQuery1.sql', 'SELECT 1', 'master', 'server-a')
    fixture.api.execute.mockResolvedValueOnce({ ok: true, value })
    await fixture.queries.execute()
    const unmountOutput = fixture.output.mount(tab.id, new EventTarget() as Document)
    cleanups.push(unmountOutput)
    fixture.output.show(tab.id, 'results')
    const doc = fakeDocument()
    /** The key of the run's result at `place`, which its grid carries and its targets name it by. */
    const key = (place = 0) => keyAt(fixture.results, tab.id, place)
    const block = (place = 0): GridSelection => ({ entry: key(place), blocks: [{ kind: 'cells', anchor: { row: 0, column: 0 }, focus: { row: 1, column: 1 } }], active: { row: 1, column: 1 } })
    const element = (view: OutputView, place = 0, text = '') => new FakeElement(doc, 'div', { textContent: text, attributes: { 'data-output-view': view, 'data-tab-id': tab.id, ...(view === 'grid' ? { 'data-result-entry': key(place) } : {}) } })
    const on = (view: OutputView, options: { place?: number; selectedText?: string; text?: string } = {}): CommandArgs => ({ tabId: tab.id, target: {
      kind: 'output', tabId: tab.id, view, ...(view === 'grid' ? { entry: key(options.place) } : {}), selectedText: options.selectedText ?? '', element: element(view, options.place, options.text).dom
    } })
    return { ...fixture, tab, doc, element, on, key, block, unmountOutput }
  }
  it.each([true, false])('preserves focus when switching views unless the focused control vanished (removed=%s)', async removed => {
    const { commands, doc, tab, output } = await ran()
    const previous = new FakeElement(doc, 'button')
    const target = Object.assign(new FakeElement(doc, 'button', { attributes: { 'data-output-tab': 'messages', 'aria-selected': 'true' } }), { checkVisibility: () => true, offsetWidth: 64, offsetHeight: 20 })
    const panel = new FakeElement(doc, 'section', { attributes: { 'data-output-owner': tab.id, 'data-output-panel': 'results' } }).append(target, previous)
    cleanups.push(output.register(tab.id, panel.dom))
    const active = vi.spyOn(windowTools.windows, 'activeElement').mockReturnValue(previous.dom)
    const frames: (() => void)[] = []
    const frame = vi.spyOn(windowTools, 'requestFrame').mockImplementation(callback => { frames.push(callback); return () => {} })
    cleanups.push(() => { active.mockRestore(); frame.mockRestore() })
    previous.focus()
    expect(await commands.execute('window.messages', undefined, 'menu')).toBe(true)
    panel.setAttribute('data-output-panel', 'messages')
    if (removed) previous.blur()
    while (frames.length) frames.shift()!()
    expect(doc.activeElement).toBe(removed ? target : previous)
  })
  it.each(['ready', 'pending', 'gone', 'clipped'] as const)('F6 targets the last focused grid in a virtual stack (%s)', async state => {
    const { commands, results, output, tab, doc, key } = await ran()
    const frames: (() => void)[] = []
    const frame = vi.spyOn(windowTools, 'requestFrame').mockImplementation(callback => { frames.push(callback); return () => {} })
    const active = vi.spyOn(windowTools.windows, 'activeElement').mockReturnValue(null)
    vi.stubGlobal('CSS', { escape: (key: string) => key })
    cleanups.push(() => { frame.mockRestore(); active.mockRestore(); vi.unstubAllGlobals() })
    const usable = (node: FakeElement) => Object.assign(node, { checkVisibility: () => true, offsetWidth: 100, offsetHeight: 20 })
    const grid = (place: number) => {
      const entry = results.currentEntry(tab.id, key(place))!
      return usable(new FakeElement(doc, 'div', { attributes: {
        'data-result-grid': '', 'data-result-entry': entry.key, 'data-result-generation': String(entry.handle.key.generation),
        'data-result-id': String(entry.handle.key.resultId)
      } }))
    }
    const selected = usable(new FakeElement(doc, 'button', { attributes: { 'data-output-tab': 'results', 'aria-selected': 'true' } }))
    const hide = usable(new FakeElement(doc, 'button', { attributes: { 'data-output-hide': '' } }))
    const first = grid(0), second = grid(1)
    const stack = new FakeElement(doc, 'div', { className: 'rs-stack' }).append(first)
    const panel = new FakeElement(doc, 'section', { attributes: { 'data-output-owner': tab.id, 'data-output-panel': 'results' } }).append(selected, hide, stack)
    cleanups.push(output.register(tab.id, panel.dom))
    if (state === 'ready') stack.append(second)
    if (state === 'clipped') selected.offsetHeight = second.offsetHeight = 0
    results.focusEntry(tab.id, key(1))
    expect(await commands.execute('window.switchPane', undefined, 'keybinding')).toBe(true)
    expect(stackReveals.take(tab.id)).toBe(key(1))
    if (state === 'gone') results.removeEntry(tab.id, key(1))
    if (state === 'pending' || state === 'clipped') stack.append(second)
    while (frames.length) frames.shift()!()
    expect(first.focusCalls).toBe(0)
    expect(doc.activeElement).toBe(state === 'clipped' ? hide : state === 'gone' ? selected : second)
  })
  it.each(['window.switchPane', 'view.toggleResultsPane'] as const)('%s returns focus from a query-owned portal to its editor', async id => {
    const { documents, commands, tab, output, doc } = await ran()
    const portal = new FakeElement(doc, 'input', { attributes: { 'data-output-owner': tab.id } })
    const active = vi.spyOn(windowTools.windows, 'activeElement').mockReturnValue(portal.dom)
    const container = Object.assign(new FakeElement(doc, 'div'), { checkVisibility: () => true, offsetWidth: 120, offsetHeight: 24 })
    const editor = Object.assign(new TestEditor(), { getContainerDomNode: () => container.dom })
    const view = vi.spyOn(documents, 'editorOf').mockReturnValue(editor.asEditor())
    const focus = vi.spyOn(documents, 'focusActive').mockImplementation(() => {})
    cleanups.push(() => { active.mockRestore(); view.mockRestore(); focus.mockRestore() })
    expect(await commands.execute(id, undefined, 'keybinding')).toBe(true)
    expect(focus).toHaveBeenCalledOnce()
    expect(view).toHaveBeenCalledWith(tab.id)
    expect(output.get(tab.id).shown).toBe(id === 'window.switchPane')
  })
  /** The toolbar's overflow menu and a grid menu opened on the same result. */
  function capture(results: ReturnType<typeof setup>['results'], tabId: string) {
    const queryId = results.getSnapshot()[tabId].queryId
    const { key, handle } = results.focusedEntry(tabId)!
    const tools = argsFor({ kind: 'resultsTools', tabId, queryId, entry: { key, result: handle.key } })
    const doc = fakeDocument()
    const grid = new FakeElement(doc, 'div', { attributes: {
      'data-output-view': 'grid', 'data-tab-id': tabId, 'data-result-entry': key,
      'data-result-generation': String(handle.key.generation), 'data-result-id': String(handle.key.resultId)
    } })
    new FakeElement(doc, 'section', { attributes: { 'data-output-panel': 'results', 'data-query-id': queryId } }).append(grid)
    return { tools, grid: argsFor(outputTarget(grid.dom)!) }
  }
  it.each(['tools', 'grid'] as const)('keeps the %s menu on the original result when another grid or query gets focus', async origin => {
    const { api, commands, documents, results, tab, key, pivot, compare, editorGroups, unmountOutput } = await ran()
    const first = key(0), second = key(1)
    results.focusEntry(tab.id, first)
    const args = capture(results, tab.id)[origin]
    results.focusEntry(tab.id, second)
    expect(await commands.execute('output.compare', args, 'menu')).toBe(true)
    expect(compare.getSnapshot().pickers[tab.id]).toMatchObject({ active: first, target: second })
    compare.close(tab.id)
    results.focusEntry(tab.id, second)
    const other = documents.create('Other.sql', 'SELECT 2', 'master', 'server-b')
    results.begin(other.id, 'other')
    results.finish(other.id, 'other', { summary: { ...queryOutput, resultSets: [descriptor(10)] } })
    // Another query can be active beside this one. Compare needs its own Results view on screen.
    editorGroups.update({ activeGroup: 'right', groups: [
      { id: 'left', active: tab.id, documents: [tab.id] }, { id: 'right', active: other.id, documents: [other.id] }
    ] })
    expect(commands.isEnabled('output.compare', args)).toBe(true)
    const hidden = api.onMainWindowHidden.mock.calls[0][0]
    hidden(true)
    expect(commands.isEnabled('output.compare', args)).toBe(false)
    hidden(false)
    expect(commands.isEnabled('output.compare', args)).toBe(true)
    unmountOutput()
    expect(commands.isEnabled('output.compare', args)).toBe(false)
    expect(await commands.execute('output.transpose', args, 'menu')).toBe(true)
    expect(results.orientation(tab.id, first).transposed).toBe(true)
    expect(results.orientation(tab.id, second).transposed).toBe(false)
    expect(await commands.execute('output.pivot', args, 'menu')).toBe(true)
    expect(pivot.getSnapshot().tabs[tab.id]).toMatchObject({ source: first, open: true })
    expect(results.getSnapshot()[other.id].sets).toHaveLength(1)
    expect(documents.getSnapshot().activeId).toBe(other.id)
  })
  const windowed = (id: number) => descriptor(id, { rowsStored: 0, rowsAvailable: 5_000, rowsTotal: 5_000, residence: 'remote' })
  function remoteWorkbench() {
    const f = setup({ remote: { rerun: async () => windowed(3) } as unknown as RemoteViews })
    const remoteQuery = vi.fn<VariaApi['remoteQuery']>(async () => ({ ok: true, value: queryOutput }))
    Object.assign(f.api, { remoteQuery })
    return { ...f, remoteQuery }
  }
  async function crossResults(windowedBigQuery = false) {
    const f = remoteWorkbench()
    const targets = (['sqlserver', 'bigquery'] as const).map(provider => ({ targetKey: provider, label: provider, connectionId: provider, provider }))
    const tab = f.documents.openMultiQuery({
      mode: 'cross', sql: 'SELECT 1', bigQuerySql: 'SELECT 2',
      targets: targets.map(target => ({ ...target, targetId: target.targetKey, database: 'sales', enabled: true, attachWanted: true }))
    })
    const queryId = 'cross', mode = 'crossEngineReadOnly'
    f.results.begin(tab.id, queryId, undefined, { multi: { mode, targets } })
    await f.results.finish(tab.id, queryId, { multiSummary: {
      ...queryOutput, status: 'completed', mode,
      targets: targets.map((target, index) => ({ ...target, status: 'succeeded', batchesCompleted: 1, batchesTotal: 1, rowsAffected: 0, elapsedMs: 1, resultSetIds: [index + 1] })),
      resultSets: targets.map((target, index) => ({ ...(windowedBigQuery && index === 1 ? windowed(2) : descriptor(index + 1)), targetKey: target.targetKey, statementSlot: 0 }))
    } })
    cleanups.push(f.output.mount(tab.id, new EventTarget() as Document))
    f.output.show(tab.id, 'results')
    return { ...f, tab, queryId, key: (place: number) => keyAt(f.results, tab.id, place) }
  }
  it('keeps Compare on the default Summary pair and never redirects a Summary menu to a newly focused grid', async () => {
    const { commands, results, compare, tab, key, queryId } = await crossResults()
    results.focusEntry(tab.id, summaryEntryKey)
    const summary = argsFor({ kind: 'resultsTools', tabId: tab.id, queryId, entry: null })
    expect(commands.isEnabled('output.pivot', summary)).toBe(false)
    expect(await commands.execute('output.compare', summary, 'menu')).toBe(true)
    expect(compare.getSnapshot().pickers[tab.id]).toMatchObject({ active: key(1), target: key(0), exact: true })
    compare.close(tab.id)
    results.focusEntry(tab.id, key(0))
    const fresh = capture(results, tab.id).tools
    for (const id of ['output.compare', 'output.pivot', 'output.transpose', 'output.saveResultsAs'] as const) {
      expect(commands.isEnabled(id, fresh), id).toBe(true)
      expect(commands.isEnabled(id, summary), id).toBe(false)
    }
  })
  it('enables Load and Sample for a Cross-Engine BigQuery grid while its SQL Server editor is active', async () => {
    const { commands, results, tab, key, context } = await crossResults(true)
    results.focusEntry(tab.id, key(1))
    expect(context.getState().activeDocumentProvider).toBe('sqlserver')
    const { tools } = capture(results, tab.id)
    expect(commands.isEnabled('output.loadIntoMemory', tools)).toBe(true)
    expect(commands.isEnabled('output.loadSample', tools)).toBe(true)
  })
  it('compares the grid with its previous result after focus moves to another query', async () => {
    const { commands, results, documents, tab, key } = await ran()
    results.focusEntry(tab.id, key(1))
    const { grid } = capture(results, tab.id)
    results.focusEntry(tab.id, key(0))
    const other = documents.create('Other.sql', 'SELECT 2', 'master', 'server-b')
    expect(await commands.execute('output.compareWithPrevious', grid, 'menu')).toBe(true)
    expect(results.getSnapshot()[tab.id].sets.at(-1)?.descriptor.kind).toBe('diff')
    expect(documents.getSnapshot().activeId).toBe(other.id)
  })
  it('pins and compares the first result from the palette before any grid was used, and says why it cannot', async () => {
    const pinned = await ran()
    expect(pinned.results.getSnapshot()[pinned.tab.id].focused).toBeUndefined()
    expect(await pinned.commands.execute('output.pinBaseline', undefined, 'palette')).toBe(true)
    expect(pinned.compare.getSnapshot().pinPicker).toMatchObject({ tabId: pinned.tab.id, entryKey: pinned.key(0) })
    pinned.output.hide(pinned.tab.id)
    expect(pinned.commands.isEnabled('output.pinBaseline')).toBe(false)
    expect(pinned.commands.unavailableReason('output.pinBaseline')).toBe('Show the query’s results first.')
    const { commands, results, compare, tab, key } = await ran()
    expect(commands.isEnabled('output.compareWithPrevious')).toBe(false)
    expect(commands.unavailableReason('output.compareWithPrevious')).toBe('Click the result to compare first.')
    expect(await commands.execute('output.compare', undefined, 'palette')).toBe(true)
    expect(compare.getSnapshot().pickers[tab.id]).toMatchObject({ active: key(0), target: key(1) })
    // Result 1 is the one in use now, and has nothing before it.
    expect(commands.unavailableReason('output.compareWithPrevious')).toBe('No earlier result has a column in common with this one.')
    results.focusEntry(tab.id, key(1))
    expect(await commands.execute('output.compareWithPrevious', undefined, 'palette')).toBe(true)
    expect(results.getSnapshot()[tab.id].sets.at(-1)?.descriptor.kind).toBe('diff')
    results.begin(tab.id, 'alone')
    expect(commands.isEnabled('output.compare')).toBe(false)
    results.finish(tab.id, 'alone', { summary: { ...queryOutput, resultSets: [descriptor(12)] } })
    expect(commands.unavailableReason('output.compare')).toBe('No other result has a column in common with this one.')
  })
  it('says why there is nothing to compare or pin, whichever result is shown and however its run stands', async () => {
    const { commands, results, resultClient, compare, pivot, output, documents, tab, key } = await ran('win32', undefined, { 'queryResults.grid.layout': 'tabs' })
    const ids = ['output.compare', 'output.compareWithPrevious', 'output.pinBaseline'] as const
    /** The reason the palette shows for each: it takes the grid in use with it, as it opens. */
    const reasons = () => ids.map(id => {
      const { grid } = capture(results, tab.id)
      return [commands.unavailableReason(id), commands.unavailableReason(id, grid)]
    }).map(([now, captured]) => { expect(captured).toBe(now); return now })
    await compare.compare(tab.id, key(1))
    results.focusEntry(tab.id, key(2))
    expect(results.getSnapshot()[tab.id].sets[2].descriptor.kind).toBe('diff')
    const tables = 'Only a query result table can be compared. Select one first.'
    expect(reasons()).toEqual([tables, tables, 'Only a query result table can be pinned as a baseline.'])
    pivot.open(tab.id, key(0))
    await pivot.run(tab.id)
    const built = results.getSnapshot()[tab.id].groups[0].pivot!.key
    results.focusEntry(tab.id, built)
    expect(reasons()).toEqual([tables, tables, 'Only a query result table can be pinned as a baseline.'])
    results.focusEntry(tab.id, key(0))
    output.hide(tab.id)
    expect(commands.unavailableReason('output.compare')).toBe('Show the query’s results first.')
    output.show(tab.id, 'results')
    // While the next run goes on, with its first result already there or not.
    results.begin(tab.id, 'next')
    expect(ids.map(id => commands.unavailableReason(id))).toEqual(Array(3).fill('Wait for the query to finish first.'))
    resultClient.emit('next', { type: 'resultSet.opened', descriptor: descriptor(21, { index: 0 }) })
    expect(ids.map(id => commands.unavailableReason(id))).toEqual(Array(3).fill('Wait for the query to finish first.'))
    // Windowed in BigQuery, beside a result it could be compared with.
    results.finish(tab.id, 'next', { summary: { ...queryOutput, resultSets: [descriptor(21, { index: 0 }), descriptor(22, { index: 1 })] } })
    results.focusEntry(tab.id, key(0))
    resultClient.handle(21)!.snapshot = { ...resultClient.handle(21)!.snapshot, residence: 'remote', state: 'complete' }
    expect(commands.unavailableReason('output.compare')).toBe('Load result into memory first.')
    // Its rows are still being read, though the run has ended.
    results.focusEntry(tab.id, key(1))
    const loading = resultClient.handle(22)!
    loading.snapshot = { ...loading.snapshot, state: 'open' }
    expect(commands.unavailableReason('output.compare')).toBe('Wait for the result to finish loading first.')
    // Closed, a run without results, and a document that never ran.
    results.closeResults(tab.id)
    expect(ids.map(id => commands.unavailableReason(id))).toEqual(Array(3).fill('Execute a query that returns results first.'))
    results.begin(tab.id, 'none')
    results.finish(tab.id, 'none', { summary: { ...queryOutput, resultSets: [] } })
    expect(ids.map(id => commands.unavailableReason(id))).toEqual(Array(3).fill('Execute a query that returns results first.'))
    documents.create('Other.sql', 'SELECT 2', 'master', 'server-a')
    expect(ids.map(id => commands.unavailableReason(id))).toEqual(Array(3).fill('Execute a query that returns results first.'))
  })
  it('says a result lost with the backend is gone, not that no other shares a column', async () => {
    const { commands, results, resultClient, tab, key } = await ran()
    results.focusEntry(tab.id, key(1))
    const { grid } = capture(results, tab.id)
    resultClient.lose()
    expect(results.getSnapshot()[tab.id].sets).toHaveLength(2)
    for (const id of ['output.compare', 'output.compareWithPrevious', 'output.pinBaseline'] as const) {
      expect(commands.isEnabled(id, grid), id).toBe(false)
      expect(commands.unavailableReason(id, grid), id).toBe('This result is no longer available. Execute the query again.')
      expect(commands.unavailableReason(id), id).toBe('This result is no longer available. Execute the query again.')
    }
  })
  it('shows the captured comparison for Match Rows By and expires its controls after swapping sides', async () => {
    const { commands, results, compare, tab, key } = await ran('win32', undefined, { 'queryResults.grid.layout': 'tabs' })
    await compare.compare(tab.id, key(1))
    const slot = key(2)
    results.focusEntry(tab.id, slot)
    const before = capture(results, tab.id)
    results.focusEntry(tab.id, key(0))
    expect(await commands.execute('output.compareMatch', before.tools, 'menu')).toBe(true)
    stackReveals.take(tab.id)
    expect(compare.getSnapshot().matchMenu).toMatchObject({ tabId: tab.id, key: slot })
    expect(results.getSnapshot()[tab.id].focused).toBe(slot)
    compare.closeMatchMenu()
    expect(await compare.replace(tab.id, slot, { swap: true })).toMatchObject({ key: slot })
    const fresh = capture(results, tab.id)
    expect(fresh.tools.outputEntry?.result).not.toEqual(before.tools.outputEntry?.result)
    expect(commands.isEnabled('output.compareChangesOnly', fresh.tools)).toBe(true)
    expect(commands.isEnabled('output.compareChangesOnly', before.tools)).toBe(false)
    expect(commands.isEnabled('output.compareChangesOnly', before.grid)).toBe(false)
  })
  it('rechecks the toolbar target during dispatch and rejects a previous run even when the new one offers the same commands', async () => {
    const { commands, results, tab, key } = await ran()
    const before = capture(results, tab.id)
    const replaced = commands.onWillExecute(() => {
      results.begin(tab.id, 'replacement')
      results.finish(tab.id, 'replacement', { summary: { ...queryOutput, resultSets: [descriptor(10, { index: 0 }), descriptor(11, { index: 1 })] } })
    })
    await commands.execute('output.transpose', before.tools, 'toolbar')
    replaced.dispose()
    expect(results.getSnapshot()[tab.id].queryId).toBe('replacement')
    expect(results.orientation(tab.id, key()).transposed).toBe(false)
    const fresh = capture(results, tab.id)
    for (const id of ['output.compare', 'output.pivot', 'output.transpose'] as const) {
      expect(commands.isEnabled(id, fresh.tools), id).toBe(true)
      expect(commands.isEnabled(id, before.tools), id).toBe(false)
      expect(commands.isEnabled(id, before.grid), id).toBe(false)
    }
  })
  it('ignores a pending header choice and menu actions when a rebuilt Pivot reuses the entry', async () => {
    const { commands, results, tab, quickInput } = await ran()
    const build = (id: number) => results.addSet(tab.id, descriptor(id, { kind: 'pivot' }), 'Pivot', ['1:1'])!
    const key = build(3)
    results.focusEntry(tab.id, key)
    const { tools, grid } = capture(results, tab.id)
    expect(await commands.execute('output.transposeChooseHeaders', tools, 'toolbar')).toBe(true)
    expect(quickInput.getSnapshot().rows[1].item.id).toBe('0')
    expect(build(4)).toBe(key)
    quickInput.accept(1)
    expect(results.orientation(tab.id, key)).toEqual({ transposed: false })
    const fresh = capture(results, tab.id)
    for (const id of ['output.pivot', 'output.transpose', 'output.transposeChooseHeaders'] as const) {
      expect(commands.isEnabled(id, fresh.grid), id).toBe(true)
      expect(commands.isEnabled(id, tools), id).toBe(false)
      expect(commands.isEnabled(id, grid), id).toBe(false)
    }
  })
  async function windowedResults() {
    const f = remoteWorkbench()
    f.connections.add({ ...connectionInfo('bq'), server: 'example-project', providerId: 'bigquery' }, { provider: 'bigquery', project: 'example-project', authentication: 'gcloud' })
    const tab = f.documents.create('Job.sql', 'SELECT 1', 'sales', 'bq')
    f.results.begin(tab.id, 'job')
    await f.results.finish(tab.id, 'job', { summary: { ...queryOutput, resultSets: [windowed(1), windowed(2)] } })
    return { ...f, tab }
  }
  it('loads or samples the captured BigQuery result while a SQL Server query is active', async () => {
    const { commands, results, tab, connections, documents, remoteQuery, sampleDialog } = await windowedResults()
    const { tools } = capture(results, tab.id)
    expect(commands.isEnabled('output.loadSample', tools)).toBe(true)
    expect(commands.isEnabled('output.loadIntoMemory', tools)).toBe(true)
    results.focusEntry(tab.id, keyAt(results, tab.id, 1))
    connections.add(connectionInfo('server-b'), connectionOptions)
    const other = documents.create('Other.sql', 'SELECT 2', 'master', 'server-b')
    expect(await commands.execute('output.loadSample', tools, 'menu')).toBe(true)
    expect(sampleDialog.getSnapshot().request).toMatchObject({ tabId: tab.id, resultId: 1 })
    sampleDialog.close()
    expect(await commands.execute('output.loadIntoMemory', tools, 'menu')).toBe(true)
    expect(remoteQuery).toHaveBeenCalledWith(expect.objectContaining({ kind: 'load', resultId: 1 }))
    expect(documents.getSnapshot().activeId).toBe(other.id)
  })
  it('rejects stale Load and Sample requests after a BigQuery re-run replaces the result in place', async () => {
    const { commands, results, tab, remoteQuery, sampleDialog } = await windowedResults()
    const before = capture(results, tab.id), key = keyAt(results, tab.id, 0)
    await results.rerun(tab.id, key)
    expect(results.focusedEntry(tab.id)).toMatchObject({ key, descriptor: { resultId: 3 } })
    const fresh = capture(results, tab.id)
    for (const id of ['output.loadIntoMemory', 'output.loadSample'] as const) {
      expect(commands.isEnabled(id, fresh.tools), id).toBe(true)
      expect([await commands.execute(id, before.tools, 'menu'), await commands.execute(id, before.grid, 'menu')], id).toEqual([false, false])
    }
    expect(remoteQuery).not.toHaveBeenCalled()
    expect(sampleDialog.getSnapshot().request).toBeUndefined()
  })
  it('Keep Selected Rows filters the menu\'s grid to its selected rows, and needs a selection there', async () => {
    const { commands, results, resultSelection, tab, on, block, key } = await ran()
    expect(commands.isEnabled('output.keepSelectedRows', on('grid'))).toBe(false)
    expect(commands.isEnabled('output.keepSelectedRows', on('messages'))).toBe(false)
    resultSelection.set(tab.id, block())
    expect(commands.isEnabled('output.keepSelectedRows', on('grid'))).toBe(true)
    // Each grid keeps its own selection.
    expect(commands.isEnabled('output.keepSelectedRows', on('grid', { place: 1 }))).toBe(false)
    const keep = vi.spyOn(results, 'keepSelectedRows')
    expect(await commands.execute('output.keepSelectedRows', on('grid'), 'menu')).toBe(true)
    expect(keep.mock.calls).toEqual([[tab.id, key()]])
    expect(keep.mock.results[0].value).toBe(true)
  })
  it('copy the grid\'s selected cells through the backend, with or without headers', async () => {
    const { commands, api, resultSelection, tab, on, element, block, key } = await ran()
    const enabled = (args: CommandArgs) => (['output.copy', 'output.copyWithHeaders', 'output.selectAll'] as const).filter(id => commands.isEnabled(id, args))
    expect(enabled(on('grid'))).toEqual(['output.selectAll'])
    resultSelection.set(tab.id, block())
    expect(enabled(on('grid'))).toEqual(['output.copy', 'output.copyWithHeaders', 'output.selectAll'])
    expect(await commands.execute('output.copy', on('grid'), 'menu')).toBe(true)
    expect(await commands.execute('output.copyWithHeaders', on('grid'), 'menu')).toBe(true)
    // The renderer names the result and the parts; main and the backend format the text and write the clipboard.
    const parts = [{ rows: [[0, 1]], columns: [[0, 1]] }]
    expect(api.copyResults.mock.calls.map(([request]) => ({ ...request, jobId: typeof request.jobId }))).toEqual([
      { jobId: 'string', generation: 1, resultId: 1, headers: false, parts }, { jobId: 'string', generation: 1, resultId: 1, headers: true, parts }
    ])
    expect(api.writeClipboardText).not.toHaveBeenCalled()
    // Each grid keeps its own selection: one in another result set leaves this one with nothing to copy, and a closed
    // query's results have nothing either.
    resultSelection.clear(tab.id)
    resultSelection.set(tab.id, block(1))
    expect(enabled(on('grid'))).toEqual(['output.selectAll'])
    expect(enabled(on('grid', { place: 1 }))).toEqual(['output.copy', 'output.copyWithHeaders', 'output.selectAll'])
    expect(enabled({ target: { kind: 'output', tabId: 'gone', view: 'grid', entry: key(), selectedText: '', element: element('grid').dom } })).toEqual([])
    const all = await ran('linux')
    all.resultSelection.set(all.tab.id, selectAll(all.key()))
    expect(await all.commands.execute('output.copyWithHeaders', all.on('grid'), 'menu')).toBe(true)
    expect(all.api.copyResults.mock.calls[0][0]).toMatchObject({ headers: true, parts: [{ rows: [[0, Number.MAX_SAFE_INTEGER]], columns: [[0, 1]] }] })
  })
  it('act on a live view\'s grid through its own commands: the items it takes, at the menu\'s column', async () => {
    // No query has run: the Activity Monitor's grids have rows without any query's results (no hasResults).
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const { commands } = fixture, doc = fakeDocument()
    const calls: unknown[][] = []
    let selection = false, sorted = false, filtered = false
    const live: LiveOutput = {
      sortable: true, filterable: true, hasRows: () => true, hasSelection: () => selection, activeColumn: () => 0, columnName: column => ['session_id', 'login'][column],
      canSort: column => column === 1, canFilter: column => column === 1, sorted: () => sorted, filtered: () => filtered,
      copy: headers => calls.push(['copy', headers]), selectAll: () => calls.push(['selectAll']), sort: (...args) => calls.push(['sort', ...args]), clearSort: () => calls.push(['clearSort']),
      fitColumn: column => calls.push(['fit', column]), filterColumn: column => calls.push(['filter', column]), clearFilters: () => calls.push(['clearFilters']), save: () => calls.push(['save']),
      canFind: () => true, find: () => calls.push(['find'])
    }
    const on = (column?: number): CommandArgs => ({ target: { kind: 'output', tabId: '', view: 'live', selectedText: '', element: new FakeElement(doc, 'div').dom, live, ...column === undefined ? {} : { column } } })
    const ids = ['output.find', 'output.copy', 'output.copyWithHeaders', 'output.copyColumnName', 'output.selectAll', 'output.saveResultsAs', 'output.sortAscending', 'output.thenSortDescending', 'output.clearSort',
      'output.fitColumn', 'output.filterColumnValues', 'output.clearFilters', 'output.filterSelection', 'output.highlightYellow', 'output.closeResults', 'output.openValue', 'output.transpose'] as const
    const enabled = (args: CommandArgs) => ids.filter(id => commands.isEnabled(id, args))
    // The active cell's column (0) neither sorts nor filters; the result-set items never act on a live grid.
    expect(enabled(on())).toEqual(['output.find', 'output.copyColumnName', 'output.selectAll', 'output.saveResultsAs', 'output.fitColumn'])
    selection = sorted = filtered = true
    expect(enabled(on(1))).toEqual(['output.find', 'output.copy', 'output.copyWithHeaders', 'output.copyColumnName', 'output.selectAll', 'output.saveResultsAs', 'output.sortAscending', 'output.thenSortDescending',
      'output.clearSort', 'output.fitColumn', 'output.filterColumnValues', 'output.clearFilters'])
    for (const id of ['output.find', 'output.copy', 'output.copyWithHeaders', 'output.selectAll', 'output.saveResultsAs', 'output.sortAscending', 'output.thenSortDescending', 'output.clearSort', 'output.fitColumn', 'output.filterColumnValues', 'output.clearFilters'] as const) {
      expect(await commands.execute(id, on(1), 'menu'), id).toBe(true)
    }
    expect(calls).toEqual([['find'], ['copy', false], ['copy', true], ['selectAll'], ['save'], ['sort', 1, false, false], ['sort', 1, true, true], ['clearSort'], ['fit', 1], ['filter', 1], ['clearFilters']])
    // A snapshot table sorts; a log keeps its arrival order.
    expect(commands.isEnabled('output.sortAscending', { target: { ...on(1).target!, live: { ...live, sortable: false } } as CommandArgs['target'] })).toBe(false)
  })
  it('copy with headers when Tools › Options › Results to Grid says so', async () => {
    const { commands, api, resultSelection, tab, on, block } = await ran('win32', results, { 'queryResults.grid.copyColumnHeaders': true })
    resultSelection.set(tab.id, block())
    expect(await commands.execute('output.copy', on('grid'), 'menu')).toBe(true)
    expect(api.copyResults.mock.calls[0][0]).toMatchObject({ headers: true })
  })
  it('copy without headers when only saving includes them: copy and save have their own settings', async () => {
    const { commands, api, resultSelection, tab, on, block } = await ran('win32', results, { 'queryResults.grid.copyColumnHeaders': false, 'queryResults.grid.saveColumnHeaders': true })
    resultSelection.set(tab.id, block())
    expect(await commands.execute('output.copy', on('grid'), 'menu')).toBe(true)
    expect(api.copyResults.mock.calls[0][0]).toMatchObject({ headers: false })
  })
  it('copy nothing from results the backend lost, and report a copy the backend refused in the banner', async () => {
    const { commands, api, resultSelection, resultClient, tab, on, block } = await ran()
    resultSelection.set(tab.id, block())
    api.copyResults.mockResolvedValueOnce({ ok: false, code: 'TOO_LARGE', error: 'The selection is too large to copy (70 MB; the limit is 64 MB). Use Save Results As instead.' })
    expect(await commands.execute('output.copy', on('grid'), 'menu')).toBe(true)
    expect(commands.getSnapshot().error).toBe('The selection is too large to copy (70 MB; the limit is 64 MB). Use Save Results As instead.')
    commands.clearError()
    api.copyResults.mockResolvedValueOnce({ ok: false, code: 'CANCELLED', error: 'The operation was canceled.' })
    expect(await commands.execute('output.copy', on('grid'), 'menu')).toBe(true)
    expect(commands.getSnapshot().error).toBe('')
    api.copyResults.mockResolvedValueOnce({ ok: false, code: 'RESULT_UNAVAILABLE', error: 'These results are no longer available.' })
    expect(await commands.execute('output.copy', on('grid'), 'menu')).toBe(true)
    expect(commands.getSnapshot().error).toBe('Could not copy the results: These results are no longer available.')
    resultClient.lose()
    expect(commands.isEnabled('output.copy', on('grid'))).toBe(false)
    expect(commands.isEnabled('output.selectAll', on('grid'))).toBe(false)
  })
  it('save the menu\'s grid, else the one that last had focus, and close the results when no query runs', async () => {
    const { commands, api, results, resultClient, queries, tab, on, startQuery, key } = await ran()
    expect(commands.isEnabled('output.saveResultsAs')).toBe(true)
    expect(commands.isEnabled('output.closeResults')).toBe(true)
    expect(await commands.execute('output.saveResultsAs', on('grid', { place: 1 }), 'menu')).toBe(true)
    // From the palette (or Messages), the grid that last had focus.
    results.viewState(tab.id).focused = key(1)
    expect(await commands.execute('output.saveResultsAs', undefined, 'palette')).toBe(true)
    results.viewState(tab.id).focused = key(0)
    expect(await commands.execute('output.saveResultsAs', on('messages'), 'menu')).toBe(true)
    expect(api.saveResults.mock.calls.map(([request]) => [request.resultId, request.suggestedName, request.format])).toEqual([[2, 'SQLQuery1-Result2', undefined], [2, 'SQLQuery1-Result2', undefined], [1, 'SQLQuery1-Result1', undefined]])
    api.saveResults.mockResolvedValueOnce({ ok: false, code: 'EXPORT_FAILED', error: 'Could not save the results: access to out.csv is denied.' })
    expect(await commands.execute('output.saveResultsAs', on('grid'), 'menu')).toBe(true)
    expect(commands.getSnapshot().error).toBe('Could not save the results: access to out.csv is denied.')
    expect(await commands.execute('output.closeResults', undefined, 'palette')).toBe(true)
    expect(results.getSnapshot()[tab.id].status).toBe('closed')
    for (const id of ['output.saveResultsAs', 'output.closeResults'] as const) expect(commands.isEnabled(id), id).toBe(false)
    // While a query runs, its streamed sets can be saved (once complete) but not closed.
    const running = startQuery()
    resultClient.emit(queries.getSnapshot()[tab.id].running!.queryId, { type: 'resultSet.opened', descriptor: descriptor(7, { index: 0, state: 'open' }) })
    expect(commands.isEnabled('output.saveResultsAs')).toBe(true)
    expect(commands.isEnabled('output.closeResults')).toBe(false)
    await running.finish()
    expect(commands.isEnabled('output.closeResults')).toBe(true)
  })
  it('saves only the addressed query and rejects a replaced result even during dispatch', async () => {
    const { commands, documents, results, api, tab, on } = await ran()
    const other = documents.create('Other.sql', 'SELECT 2', 'master', 'server-b')
    results.begin(other.id, 'other')
    results.finish(other.id, 'other', { summary: { ...queryOutput, resultSets: [descriptor(10)] } })
    expect(await commands.execute('output.saveResultsAs', { tabId: tab.id }, 'toolbar')).toBe(true)
    expect(api.saveResults.mock.lastCall![0]).toMatchObject({ resultId: 1, suggestedName: 'SQLQuery1-Result1' })
    expect(commands.isEnabled('output.saveResultsAs', { tabId: 'missing' })).toBe(false)
    const messages = on('messages')
    expect(commands.isEnabled('output.saveResultsAs', { target: { ...messages.target as OutputTarget, queryId: 'expired' } })).toBe(false)
    const key = results.addSet(tab.id, descriptor(3, { kind: 'pivot' }), 'Pivot', ['1:1'])!
    const args: CommandArgs = { target: { ...on('grid').target as OutputTarget, entry: key, result: { generation: 1, resultId: 3 } } }
    const overflow = argsFor({ kind: 'resultsTools', tabId: tab.id, queryId: results.getSnapshot()[tab.id].queryId, entry: { key, result: { generation: 1, resultId: 3 } } })
    expect(commands.isEnabled('output.saveResultsAs', overflow)).toBe(true)
    expect(commands.isEnabled('output.saveResultsAs', { ...overflow, outputQueryId: 'expired' })).toBe(false)
    expect(commands.isEnabled('output.saveResultsAs', args)).toBe(true)
    const replacement = commands.onWillExecute(() => { results.addSet(tab.id, descriptor(4, { kind: 'pivot' }), 'Pivot', ['1:1']) })
    await commands.execute('output.saveResultsAs', args, 'menu')
    replacement.dispose()
    expect(commands.isEnabled('output.saveResultsAs', args)).toBe(false)
    expect(await commands.execute('output.saveResultsAs', overflow, 'menu')).toBe(false)
    expect(api.saveResults).toHaveBeenCalledOnce()
    expect(documents.getSnapshot().activeId).toBe(other.id)
  })
  it('copies only the raw column name and fits the captured column of the addressed grid', async () => {
    const columns: ResultColumn[] = [{ name: ' Total ] net\t', dataType: 'int', wire: 'text', nullable: false }, { name: '', dataType: 'nvarchar', wire: 'text', nullable: true }]
    const { commands, documents, api, results, resultSelection, tab, on, key, block } = await ran('win32', { ...queryOutput, resultSets: [descriptor(1), descriptor(2, { index: 1, columns })] })
    const controller = { selectAll: vi.fn(), repaint: vi.fn(), fitColumn: vi.fn() }
    const registration = results.registerGrid(tab.id, key(1), controller)
    resultSelection.set(tab.id, block(1))
    const captured = on('grid', { place: 1 })
    if (captured.target?.kind !== 'output') throw new Error('Output target missing')
    const args: CommandArgs = { ...captured, target: { ...captured.target, column: 0, result: { generation: 1, resultId: 2 } } }
    // A different active document and cell do not replace the menu's captured tab, result or column.
    documents.create('Other.sql', 'SELECT 2', 'master', 'server-a')
    expect(await commands.execute('output.copyColumnName', args, 'menu')).toBe(true)
    expect(api.writeClipboardText.mock.calls).toEqual([[' Total ] net\t']])
    expect(api.copyResults).not.toHaveBeenCalled()
    expect(await commands.execute('output.fitColumn', args, 'menu')).toBe(true)
    expect(controller.fitColumn.mock.calls).toEqual([[0]])
    // Keyboard commands use the active cell; an unnamed column copies its actual empty alias.
    expect(await commands.execute('output.copyColumnName', captured, 'keybinding')).toBe(true)
    expect(api.writeClipboardText.mock.calls.at(-1)).toEqual([''])
    expect(commands.isEnabled('output.copyColumnName', on('messages'))).toBe(false)
    const stale: CommandArgs = { ...args, target: { ...args.target as OutputTarget, result: { generation: 1, resultId: 99 } } }
    for (const id of ['output.copyColumnName', 'output.fitColumn'] as const) expect(commands.isEnabled(id, stale)).toBe(false)
    registration.dispose()
    expect(commands.isEnabled('output.fitColumn', args)).toBe(false)
    results.closeResults(tab.id)
    expect(commands.isEnabled('output.copyColumnName', args)).toBe(false)
  })
  it('enables both clear commands only for a result with highlights', async () => {
    const { commands, resultSelection, tab, on, block } = await ran('win32', { ...queryOutput, resultSets: [descriptor(1), descriptor(2, { index: 1 })] })
    const first = on('grid'), second = on('grid', { place: 1 })
    const enabled = (args: CommandArgs) => [commands.isEnabled('output.clearHighlight', args), commands.isEnabled('output.clearAllHighlights', args)]
    resultSelection.set(tab.id, block())
    expect(enabled(first)).toEqual([false, false])
    expect(await commands.execute('output.highlightRows', first, 'menu')).toBe(true)
    expect(enabled(first)).toEqual([true, true])
    expect(enabled(second)).toEqual([false, false])
    expect(await commands.execute('output.clearHighlight', first, 'menu')).toBe(true)
    expect(enabled(first)).toEqual([false, false])
  })
  it('act on the result a target was opened on after a result before it has gone, and on nothing for the one that went', async () => {
    const { commands, api, results, resultSelection, tab, on, key, block } = await ran('win32', { ...queryOutput, resultSets: [descriptor(1), descriptor(2, { index: 1 }), descriptor(3, { index: 2 })] })
    // Menus opened on Result 2 and Result 3, with cells selected in Result 3, before Result 2 goes.
    const second = on('grid', { place: 1 }), third = on('grid', { place: 2 }), gone = key(1), kept = key(2)
    resultSelection.set(tab.id, block(2))
    expect(results.removeEntry(tab.id, gone)).toBe(true)
    // Result 3 stands second now. Its target still names it: its selection, its name, its stored result.
    expect(key(1)).toBe(kept)
    expect(commands.isEnabled('output.copy', third)).toBe(true)
    expect(await commands.execute('output.copy', third, 'menu')).toBe(true)
    expect(await commands.execute('output.saveResultsAs', third, 'menu')).toBe(true)
    expect(api.copyResults.mock.calls.map(([request]) => request.resultId)).toEqual([3])
    expect(api.saveResults.mock.calls.map(([request]) => [request.resultId, request.suggestedName])).toEqual([[3, 'SQLQuery1-Result3']])
    // The menu left open on Result 2 does nothing to the result that took its place.
    for (const id of ['output.copy', 'output.selectAll', 'output.clearSort', 'output.transpose', 'output.highlightRows'] as const) expect(commands.isEnabled(id, second), id).toBe(false)
    await commands.execute('output.saveResultsAs', second, 'menu')
    await commands.execute('output.selectAll', second, 'menu')
    expect(api.saveResults).toHaveBeenCalledOnce()
    expect(resultSelection.get(tab.id, kept)).toEqual(block(1))
    expect(resultSelection.get(tab.id, key(0))).toBeUndefined()
    // Select All from Result 3's own menu selects Result 3.
    expect(await commands.execute('output.selectAll', third, 'menu')).toBe(true)
    expect(resultSelection.get(tab.id, kept)).toEqual(selectAll(kept, block(1).active))
    // A grid that reports another stored result than the one the menu opened on is stale, as before.
    const stale: CommandArgs = { ...third, target: { ...third.target as OutputTarget, result: { generation: 1, resultId: 2 } } }
    expect(commands.isEnabled('output.copy', stale)).toBe(false)
  })
  it('Pivot acts on a group from the menu, the palette and a key and never makes a pivot of a Pivot, and is off for comparisons, plan sets and Peek grids', async () => {
    const { commands, results, resultClient, pivot, compare, output, tab, on, key, element } = await ran('win32', { ...queryOutput, resultSets: [descriptor(1), descriptor(2, { index: 1 }), descriptor(3, { index: 2, kind: 'executionPlan' })] })
    const builder = () => pivot.getSnapshot().tabs[tab.id]
    const build = async () => { pivot.setDraft(tab.id, { rows: [0], values: [{ aggregate: 'count' }] }); await pivot.run(tab.id) }
    const pivots = () => results.getSnapshot()[tab.id].sets.filter(set => set.descriptor.kind === 'pivot')
    // The menu of Result 2's grid: the builder is Result 2's.
    expect(commands.isEnabled('output.pivot', on('grid', { place: 1 }))).toBe(true)
    expect(await commands.execute('output.pivot', on('grid', { place: 1 }), 'menu')).toBe(true)
    expect(builder()).toMatchObject({ open: true, source: key(1), sourceName: 'Result 2' })
    expect(results.getSnapshot()[tab.id].focused).toBe(key(1))
    await build()
    expect(results.getSnapshot()[tab.id].sets.map(set => set.label ?? set.number)).toEqual([1, 2, 'Pivot of Result 2', 3])
    const made = key(2)
    // The menu of the Pivot's own grid edits the group's Pivot: the source is still the Table, and building replaces.
    expect(commands.isEnabled('output.pivot', on('grid', { place: 2 }))).toBe(true)
    expect(await commands.execute('output.pivot', on('grid', { place: 2 }), 'menu')).toBe(true)
    expect(builder()).toMatchObject({ source: key(1), pivot: made })
    vi.mocked(resultClient.handle(2)!.pivot).mockResolvedValueOnce({ descriptor: descriptor(812, { index: 1, kind: 'pivot' }), rows: 3, rowGroups: 2, columnGroups: 0, approximate: false })
    await build()
    // Replaced in place: the same slot and key now show the new result.
    expect(pivots().map(set => [set.label, set.descriptor.resultId])).toEqual([['Pivot of Result 2', 812]])
    expect(key(2)).toBe(made)
    expect(resultClient.handle(2)!.pivot).toHaveBeenCalledTimes(2)
    expect(resultClient.handle(802)!.pivot).not.toHaveBeenCalled()
    // A key, with the focus in the Pivot's grid: the same. (The focused view is read only where there is a document.)
    vi.stubGlobal('document', { activeElement: null })
    cleanups.push(() => vi.unstubAllGlobals())
    const active = vi.spyOn(windowTools.windows, 'activeElement').mockReturnValue(element('grid', 2).dom)
    cleanups.push(() => active.mockRestore())
    expect(commands.isEnabled('output.pivot')).toBe(true)
    expect(await commands.execute('output.pivot', undefined, 'keybinding')).toBe(true)
    expect(builder()).toMatchObject({ source: key(1), pivot: key(2) })
    await build()
    expect(pivots()).toHaveLength(1)
    expect(resultClient.handle(2)!.pivot).toHaveBeenCalledTimes(3)
    // The palette and the toolbar name no grid: the builder opens on the group it follows.
    active.mockReturnValue(null)
    pivot.close(tab.id)
    expect(await commands.execute('output.pivot', { tabId: tab.id }, 'palette')).toBe(true)
    expect(builder()).toMatchObject({ open: true, source: key(1) })
    await build()
    expect(pivots()).toHaveLength(1)
    // A comparison and a plan set offer no Pivot, from a menu or a key; nor does Compare take a Pivot or a plan set.
    await compare.compare(tab.id, key(1))
    // It took the focus, which the builder follows: back to the group it was on.
    results.focusEntry(tab.id, key(1))
    const sets = results.getSnapshot()[tab.id].sets
    expect(sets.map(set => set.label ?? set.number)).toEqual([1, 2, 'Pivot of Result 2', 3, 'Differences: Result 1 → Result 2'])
    for (const place of [3, 4]) {
      expect(commands.isEnabled('output.pivot', on('grid', { place })), String(place)).toBe(false)
      expect(await commands.execute('output.pivot', on('grid', { place }), 'menu')).toBe(false)
      active.mockReturnValue(element('grid', place).dom)
      expect(commands.isEnabled('output.pivot'), String(place)).toBe(false)
      active.mockReturnValue(null)
    }
    expect(builder().source).toBe(key(1))
    expect([0, 1, 2, 3, 4].map(place => commands.isEnabled('output.compareWithPrevious', on('grid', { place })))).toEqual([false, true, false, false, false])
    // Compare Results… is offered for a Table another Table shares a column with, never for a Pivot, a plan set or a comparison;
    // it opens the popover on the menu's grid, beside that grid (the toolbar passes its button as the anchor).
    expect([0, 1, 2, 3, 4].map(place => commands.isEnabled('output.compare', on('grid', { place })))).toEqual([true, true, false, false, false])
    expect(await commands.execute('output.compare', on('grid', { place: 0 }), 'menu')).toBe(true)
    expect(compare.getSnapshot().pickers[tab.id]).toMatchObject({ active: key(0), target: key(1), anchor: 'grid' })
    expect(results.getSnapshot()[tab.id].focused).toBe(key(0))
    // It is a popover, not the builder's slot: the builder stays open.
    expect(builder().open).toBe(true)
    // Drawn in the Results panel, it is not offered while that panel is hidden.
    output.hide(tab.id)
    expect(commands.isEnabled('output.compare', on('grid', { place: 0 }))).toBe(false)
    output.show(tab.id, 'results')
    // The toolbar passes its button as the anchor, so the popover is drawn under it.
    active.mockReturnValue(element('grid', 0).dom)
    expect(await commands.execute('output.compare', { tabId: tab.id, anchor: {} as Element }, 'toolbar')).toBe(true)
    expect(compare.getSnapshot().pickers[tab.id]).toMatchObject({ active: key(0), anchor: 'toolbar' })
    active.mockReturnValue(null)
    // Pivot Results… closes it.
    expect(await commands.execute('output.pivot', on('grid', { place: 0 }), 'menu')).toBe(true)
    expect(compare.getSnapshot().pickers[tab.id]).toBeUndefined()
    // The toolbar names its tab: a grid focused in another tab is not the one it acts on.
    active.mockReturnValue(element('grid', 0).dom)
    expect(commands.isEnabled('output.compare', { tabId: tab.id })).toBe(true)
    expect(commands.isEnabled('output.compare', { tabId: 'another-tab' })).toBe(false)
    active.mockReturnValue(null)
    // A Peek grid says it is bare: Pivot, Compare, Close Result and Close Results are off for it, though its run is like any other.
    const bare = (place: number): CommandArgs => { const args = on('grid', { place }); return { ...args, target: { ...args.target as OutputTarget, bare: true } } }
    for (const id of ['output.pivot', 'output.compare', 'output.compareWithPrevious', 'output.compareWithPreviousExact', 'output.closeResult', 'output.closeResults'] as const) expect(commands.isEnabled(id, bare(1)), id).toBe(false)
    expect(commands.isEnabled('output.copy', bare(1))).toBe(commands.isEnabled('output.copy', on('grid', { place: 1 })))
    // A comparison's toolbar controls, in More results tools and the palette: offered for a comparison only, and while one
    // of its inputs is closed, unavailable with the reason (D10).
    const changes = ['output.compareMatch', 'output.compareChangesOnly', 'output.compareOneRow', 'output.compareExactText', 'output.compareSwapSides'] as const
    for (const id of [...changes, 'output.compareGoToOld', 'output.compareGoToNew'] as const) expect([0, 1, 2, 3, 4].map(place => commands.isEnabled(id, on('grid', { place }))), id).toEqual([false, false, false, false, true])
    expect(await commands.execute('output.compareMatch', on('grid', { place: 4 }), 'menu')).toBe(true)
    expect(compare.getSnapshot().matchMenu).toMatchObject({ tabId: tab.id, from: 'more' })
    // Its grid is drawn first (the menu is its toolbar's): a collapsed or scrolled-away stacked one is opened to.
    expect(stackReveals.take(tab.id)).toBe(compare.getSnapshot().matchMenu?.key)
    compare.closeMatchMenu()
    results.removeEntry(tab.id, key(0))
    const at = results.getSnapshot()[tab.id].sets.findIndex(set => set.descriptor.kind === 'diff')
    for (const id of [...changes, 'output.compareGoToOld'] as const) {
      expect(commands.isEnabled(id, on('grid', { place: at })), id).toBe(false)
      expect(commands.unavailableReason(id, on('grid', { place: at })), id).toBe('Result 1 is closed')
    }
    expect(commands.isEnabled('output.compareGoToNew', on('grid', { place: at }))).toBe(true)
    expect(await commands.execute('output.compareMatch', on('grid', { place: at }), 'menu')).toBe(false)
    expect(compare.getSnapshot().matchMenu).toBeUndefined()
  })
  it("Update Pivot is offered for a group's Pivot or Table while the Pivot is out of date, and builds it again from its own recipe", async () => {
    const { commands, results, resultClient, pivot, tab, on, key } = await ran('win32', { ...queryOutput, resultSets: [descriptor(1), descriptor(2, { index: 1 })] })
    pivot.open(tab.id, key(0))
    pivot.setDraft(tab.id, { rows: [0], values: [{ aggregate: 'count' }] })
    await pivot.run(tab.id)
    const table = resultClient.handle(1)!
    const offered = () => [0, 1, 2].map(place => commands.isEnabled('output.updatePivot', on('grid', { place })))
    // Up to date: not offered anywhere (Result 2 has no Pivot at all).
    expect(offered()).toEqual([false, false, false])
    // Result 1's grid is filtered: its Pivot is out of date, and Update is offered on the Pivot and its Table.
    const view = { ...table, viewId: 1, base: table, keys: [], filters: [{ op: 'in', column: 0, rows: [1], nulls: false }], rows: 1, baseRows: 3, complete: true, approximate: false, close: vi.fn(async () => {}), pivot: vi.fn() }
    vi.mocked(table.sort).mockResolvedValueOnce(view as never)
    results.sortBy(tab.id, key(0), 0, 'ascending')
    await vi.waitFor(() => expect(results.sortOf(tab.id, key(0))?.view).toBe(view))
    results.viewShown(tab.id, key(0), view as never)
    expect(offered()).toEqual([true, true, false])
    // The palette names no grid: the focused one's group.
    results.focusEntry(tab.id, key(1))
    expect(commands.isEnabled('output.updatePivot', { tabId: tab.id })).toBe(true)
    results.focusEntry(tab.id, key(2))
    expect(commands.isEnabled('output.updatePivot', { tabId: tab.id })).toBe(false)
    // The draft changed since: Update still builds what the Pivot was built with.
    pivot.setDraft(tab.id, { rows: [0], values: [{ aggregate: 'count' }, { aggregate: 'max', column: 0 }] })
    view.pivot.mockResolvedValueOnce({ descriptor: descriptor(831, { index: 0, kind: 'pivot' }), rows: 1, rowGroups: 1, columnGroups: 0, approximate: false })
    expect(await commands.execute('output.updatePivot', on('grid', { place: 1 }), 'toolbar')).toBe(true)
    await vi.waitFor(() => expect(results.getSnapshot()[tab.id].groups[0].pivot).toMatchObject({ revision: 2, pivot: { filters: view.filters } }))
    expect(view.pivot).toHaveBeenCalledWith({ rows: [0], values: [{ aggregate: 'count' }] }, expect.anything())
    expect(offered()).toEqual([false, false, false])
    // A Peek grid is never a target.
    const bare: CommandArgs = { ...on('grid', { place: 1 }), target: { ...on('grid', { place: 1 }).target as OutputTarget, bare: true } }
    expect(commands.isEnabled('output.updatePivot', bare)).toBe(false)
  })
  it('Close Result closes the view the grid shows: a Table with its group, a Pivot or a comparison alone, and nothing while the query runs', async () => {
    const { commands, results, resultClient, queries, pivot, compare, tab, on, key, element, startQuery } = await ran('win32', { ...queryOutput, resultSets: [descriptor(1), descriptor(2, { index: 1 })] })
    const names = () => results.getSnapshot()[tab.id].sets.map(set => set.label ?? set.number)
    // Until a grid has been used, the palette and a key have none to close: never the first result for want of one.
    expect(results.getSnapshot()[tab.id].focused).toBeUndefined()
    expect(commands.isEnabled('output.closeResult', { tabId: tab.id })).toBe(false)
    expect(await commands.execute('output.closeResult', { tabId: tab.id }, 'palette')).toBe(false)
    expect(names()).toEqual([1, 2])
    expect(commands.isEnabled('output.closeResult', on('grid'))).toBe(true)
    const build = async (place: number) => { pivot.open(tab.id, key(place)); pivot.setDraft(tab.id, { rows: [0], values: [{ aggregate: 'count' }] }); await pivot.run(tab.id) }
    await build(0)
    await build(2)
    await compare.compare(tab.id, key(2))
    expect(names()).toEqual([1, 'Pivot of Result 1', 2, 'Pivot of Result 2', 'Differences: Result 1 → Result 2'])
    expect(commands.isEnabled('output.closeResult', on('messages'))).toBe(false)
    // The Pivot's menu closes the Pivot alone.
    expect(await commands.execute('output.closeResult', on('grid', { place: 3 }), 'menu')).toBe(true)
    expect(names()).toEqual([1, 'Pivot of Result 1', 2, 'Differences: Result 1 → Result 2'])
    // The Table's closes its group, and the comparison made from it stays.
    expect(await commands.execute('output.closeResult', on('grid', { place: 0 }), 'menu')).toBe(true)
    expect(names()).toEqual([2, 'Differences: Result 1 → Result 2'])
    expect(resultClient.released()).toEqual([802, 1, 801])
    // The palette closes the view that last had the focus.
    results.focusEntry(tab.id, key(1))
    expect(await commands.execute('output.closeResult', { tabId: tab.id }, 'palette')).toBe(true)
    expect(names()).toEqual([2])
    // With the focus in Messages a key or the palette names no grid: the view last used closes, as from the editor.
    vi.stubGlobal('document', { activeElement: null })
    cleanups.push(() => vi.unstubAllGlobals())
    const active = vi.spyOn(windowTools.windows, 'activeElement').mockReturnValue(element('messages').dom)
    cleanups.push(() => active.mockRestore())
    expect(commands.isEnabled('output.closeResult')).toBe(true)
    // The Messages menu itself offers no Close Result.
    expect(commands.isEnabled('output.closeResult', on('messages'))).toBe(false)
    // A menu left open on a view that has gone closes nothing (checked below, once it has gone).
    const last = on('grid')
    expect(await commands.execute('output.closeResult', undefined, 'keybinding')).toBe(true)
    active.mockReturnValue(null)
    expect(results.getSnapshot()[tab.id]).toMatchObject({ sets: [], emptied: true })
    expect(commands.isEnabled('output.closeResult', last)).toBe(false)
    const releases = resultClient.release.mock.calls.length
    expect(await commands.execute('output.closeResult', last, 'menu')).toBe(false)
    expect(resultClient.release.mock.calls).toHaveLength(releases)
    expect(commands.isEnabled('output.closeResult')).toBe(false)
    // While a query runs nothing closes one at a time.
    const running = startQuery()
    resultClient.emit(queries.getSnapshot()[tab.id].running!.queryId, { type: 'resultSet.opened', descriptor: descriptor(7, { index: 0 }) })
    expect(commands.isEnabled('output.closeResult', { tabId: tab.id })).toBe(false)
    await running.finish()
  })
  it('a run emptied one result at a time with captured plans left has results to close but no result sets: Find, Save, Pivot, Compare and Transpose are off', async () => {
    const plan = { name: 'Plan', dataType: 'xml', wire: 'text', nullable: true, role: 'plan' } as ResultColumn
    const { commands, context, results, documents, tab, on, key, element } = await ran('win32', { ...queryOutput, resultSets: [descriptor(1), descriptor(2, { index: 1 })], planSets: [descriptor(7, { index: 0, columns: [plan] })] })
    const gridIds = ['output.find', 'output.findNext', 'output.findPrevious', 'output.saveResultsAs', 'output.pivot', 'output.compare', 'output.compareWithPrevious', 'output.compareWithPreviousExact', 'output.transpose', 'output.closeResult'] as const
    // With result sets every one of them is offered for the palette (a grid has had the focus).
    results.focusEntry(tab.id, key(1))
    expect(context.getState()).toMatchObject({ hasResults: true, hasResultSets: true })
    for (const id of gridIds) expect(commands.isEnabled(id, { tabId: tab.id }), id).toBe(true)
    const first = on('grid'), second = on('grid', { place: 1 })
    results.removeEntry(tab.id, key(0))
    results.removeEntry(tab.id, key(0))
    expect(results.getSnapshot()[tab.id]).toMatchObject({ sets: [], emptied: true, planSets: [{ descriptor: { resultId: 7 } }] })
    // The captured plans keep hasResults (Close Results still has them to release); no grid is left, so hasResultSets is off.
    expect(context.getState()).toMatchObject({ hasResults: true, hasResultSets: false })
    expect(commands.isEnabled('output.closeResults', { tabId: tab.id })).toBe(true)
    // Disabled, not merely a no-op: from the palette, the toolbar's tab, a menu left open on a closed grid, and a key in Messages.
    const active = vi.spyOn(windowTools.windows, 'activeElement').mockReturnValue(element('messages').dom)
    cleanups.push(() => active.mockRestore())
    for (const args of [undefined, { tabId: tab.id }, first, second, on('messages')]) {
      for (const id of gridIds) expect(commands.isEnabled(id, args), `${id} ${JSON.stringify(args?.target ? (args.target as OutputTarget).view : args)}`).toBe(false)
    }
    for (const id of gridIds) expect(await commands.execute(id, { tabId: tab.id }, 'palette'), id).toBe(false)
    // Find Next and Previous read the tab they step through (the output a menu or the focus names), not only the active
    // query, which the catalogue's precondition reads.
    active.mockReturnValue(null)
    const other = documents.create('Other.sql', 'SELECT 2', 'master', 'server-a')
    results.begin(other.id, 'other-run')
    void results.finish(other.id, 'other-run', { summary: { ...queryOutput, resultSets: [descriptor(9, { index: 0 })] } })
    expect(documents.getSnapshot().activeId).toBe(other.id)
    for (const id of ['output.findNext', 'output.findPrevious'] as const) {
      expect(commands.isEnabled(id), id).toBe(true)
      expect(commands.isEnabled(id, on('messages')), id).toBe(false)
    }
    documents.activate(tab.id)
    // Close Results releases the plans too: then neither key holds.
    expect(await commands.execute('output.closeResults', { tabId: tab.id }, 'palette')).toBe(true)
    expect(context.getState()).toMatchObject({ hasResults: false, hasResultSets: false })
  })
  it('a run whose only result left is a comparison has result sets: Find and Save are on, Pivot and Compare are off', async () => {
    const { commands, context, results, compare, tab, key } = await ran('win32', { ...queryOutput, resultSets: [descriptor(1), descriptor(2, { index: 1 })] })
    await compare.compare(tab.id, key(1))
    expect(results.getSnapshot()[tab.id].sets.map(set => set.label ?? set.number)).toEqual([1, 2, 'Differences: Result 1 → Result 2'])
    results.removeEntry(tab.id, key(0))
    results.removeEntry(tab.id, key(0))
    expect(results.getSnapshot()[tab.id].sets.map(set => set.label ?? set.number)).toEqual(['Differences: Result 1 → Result 2'])
    results.focusEntry(tab.id, key(0))
    expect(context.getState()).toMatchObject({ hasResults: true, hasResultSets: true })
    for (const id of ['output.find', 'output.findNext', 'output.findPrevious', 'output.saveResultsAs'] as const) expect(commands.isEnabled(id, { tabId: tab.id }), id).toBe(true)
    for (const id of ['output.pivot', 'output.compare', 'output.compareWithPrevious', 'output.transpose'] as const) expect(commands.isEnabled(id, { tabId: tab.id }), id).toBe(false)
  })
  it('closes the contextual or toolbar query\'s results without requiring that query to be active', async () => {
    const { commands, documents, results, tab, on } = await ran()
    const other = documents.create('Other.sql', 'SELECT 2', 'master', 'server-a')
    results.begin(other.id, 'other-run')
    results.finish(other.id, 'other-run', { summary: { ...queryOutput, resultSets: [descriptor(9, { index: 0 })] } })
    expect(await commands.execute('output.closeResults', on('grid', { place: 1 }), 'menu')).toBe(true)
    expect(results.getSnapshot()[tab.id]).toMatchObject({ status: 'closed', messages: [{ text: 'hello', kind: 'info' }] })
    expect(results.getSnapshot()[other.id].status).toBe('completed')
    expect(await commands.execute('output.closeResults', { tabId: other.id }, 'toolbar')).toBe(true)
    expect(results.getSnapshot()[other.id].status).toBe('closed')
    expect(commands.isEnabled('output.closeResults', { tabId: tab.id })).toBe(false)
  })
  function runningJob() {
    const f = setup(), prompt = deferred<Awaited<ReturnType<VariaApi['confirmRunningJob']>>>()
    const confirmRunningJob = vi.fn<VariaApi['confirmRunningJob']>(() => prompt.promise)
    Object.assign(f.api, { confirmRunningJob })
    f.connections.add({ ...connectionInfo('bq'), server: 'example-project', providerId: 'bigquery' }, { provider: 'bigquery', project: 'example-project', authentication: 'gcloud' })
    const tab = f.documents.create('Job.sql', 'SELECT 1', 'sales', 'bq')
    const pending = deferred<Awaited<ReturnType<VariaApi['execute']>>>()
    f.api.execute.mockReturnValueOnce(pending.promise)
    const run = f.queries.execute(tab.id)
    const queryId = f.queries.getSnapshot()[tab.id].running!.queryId
    f.output.hide(tab.id)
    const reveal = vi.spyOn(f.output, 'show')
    const reportJob = () => f.resultClient.emit(queryId, { type: 'query.job', project: 'example-project', jobId: 'job_1', state: 'running', transaction: 'none', auxiliary: false })
    const finish = async (value: QueryResult = queryOutput) => { pending.resolve({ ok: true, value }); await run }
    return { ...f, tab, queryId, reportJob, finish, prompt, confirmRunningJob, reveal }
  }
  it.each(['proceed', 'leave'] as const)('closes a running BigQuery job from hidden output before the first set (%s)', async choice => {
    const f = runningJob()
    expect(f.output.get(f.tab.id).shown).toBe(false)
    expect(f.commands.isEnabled('output.closeResults')).toBe(false)
    f.reportJob()
    expect(f.commands.isEnabled('output.closeResults')).toBe(true)
    const closing = f.commands.execute('output.closeResults', undefined, 'palette')
    expect(f.commands.isEnabled('output.closeResults')).toBe(false)
    expect(await f.commands.execute('output.closeResults', undefined, 'palette')).toBe(false)
    expect(f.confirmRunningJob).toHaveBeenCalledOnce()
    f.prompt.resolve({ ok: true, value: choice })
    await f.finish({ ...queryOutput, status: choice === 'leave' ? 'detached' : 'cancelled' })
    expect(await closing).toBe(true)
    expect(f.api.cancel.mock.calls).toEqual([choice === 'leave' ? [f.queryId, { detach: true }] : [f.queryId]])
    expect(f.results.getSnapshot()[f.tab.id]).toMatchObject({ queryId: f.queryId, status: 'closed', view: 'results' })
    expect(f.reveal).not.toHaveBeenCalled()
    expect(f.output.get(f.tab.id).shown).toBe(false)
  })
  it.each(['leave', 'cancel', 'failed', 'selection', 'hide', 'input', 'replacement'] as const)('defers a finish during Close Results and replays only a current, unclosed result (%s)', async action => {
    const f = runningJob()
    f.reportJob()
    const cancellation = deferred<Awaited<ReturnType<VariaApi['cancel']>>>()
    if (action === 'failed') f.api.cancel.mockReturnValueOnce(cancellation.promise)
    const closing = f.commands.execute('output.closeResults', { tabId: f.tab.id }, 'toolbar')
    if (action === 'failed') f.prompt.resolve({ ok: true, value: 'proceed' })
    await f.finish(results)
    expect(f.results.getSnapshot()[f.tab.id].status).toBe('completed')
    expect(f.reveal).not.toHaveBeenCalled()
    expect(f.commands.isEnabled('output.closeResults')).toBe(false)
    if (action === 'hide') f.output.hide(f.tab.id)
    if (action === 'selection') f.results.setView(f.tab.id, 'messages')
    if (action === 'input') {
      const revision = vi.spyOn(windowTools.windows, 'inputRevision', 'get').mockReturnValue(windowTools.windows.inputRevision + 1)
      cleanups.push(() => revision.mockRestore())
    }
    if (action === 'replacement') {
      f.api.execute.mockResolvedValueOnce({ ok: true, value: { ...queryOutput, resultSets: [descriptor(3)] } })
      await f.queries.execute(f.tab.id)
      expect(f.results.context.getSnapshot()[f.tab.id]).toBe(true)
      expect(f.reveal).toHaveBeenCalledOnce()
      f.reveal.mockClear()
    }
    if (action === 'failed') cancellation.resolve({ ok: false, code: 'TIMEOUT', error: 'No answer.' })
    else f.prompt.resolve({ ok: true, value: action === 'leave' || action === 'replacement' ? 'leave' : 'cancel' })
    await closing
    expect(f.api.cancel).toHaveBeenCalledTimes(action === 'failed' ? 1 : 0)
    expect(f.results.getSnapshot()[f.tab.id].status).toBe(action === 'leave' ? 'closed' : 'completed')
    expect(f.reveal).toHaveBeenCalledTimes(action === 'cancel' || action === 'failed' || action === 'input' ? 1 : 0)
  })
  it('refuses a Messages menu opened on a previous run, even when its log element was reused', async () => {
    const f = await ran()
    const log = f.element('messages')
    const panel = new FakeElement(f.doc, 'section', { attributes: { 'data-output-panel': 'messages', 'data-query-id': f.results.getSnapshot()[f.tab.id].queryId } }).append(log)
    const args = { target: f.menuTargets.targetFor(log.dom)!.target }
    expect(f.commands.isEnabled('output.closeResults', args)).toBe(true)
    f.api.execute.mockResolvedValueOnce({ ok: true, value: { ...queryOutput, resultSets: [descriptor(3)] } })
    await f.queries.execute(f.tab.id)
    panel.setAttribute('data-query-id', f.results.getSnapshot()[f.tab.id].queryId)
    expect(f.results.context.getSnapshot()[f.tab.id]).toBe(true)
    expect(await f.commands.execute('output.closeResults', args, 'menu')).toBe(false)
    expect(f.results.getSnapshot()[f.tab.id].status).toBe('completed')
    expect(f.commands.isEnabled('output.closeResults', { target: f.menuTargets.targetFor(log.dom)!.target })).toBe(true)
  })
  it('restores focus after a running close only while the same output still owns it', async () => {
    const active = vi.spyOn(windowTools.windows, 'activeElement')
    cleanups.push(() => active.mockRestore())
    for (const move of [false, true]) {
      const f = runningJob(), doc = fakeDocument()
      f.reportJob()
      const tab = Object.assign(new FakeElement(doc, 'button', { attributes: { role: 'tab', 'data-output-tab': 'results', 'aria-selected': 'true' } }), { checkVisibility: () => true, offsetWidth: 64, offsetHeight: 20 })
      const button = new FakeElement(doc, 'button')
      const panel = new FakeElement(doc, 'section', { attributes: { 'data-output-owner': f.tab.id, 'data-tab-id': f.tab.id, 'data-output-panel': 'results' } }).append(tab, button)
      cleanups.push(f.output.mount(f.tab.id, new EventTarget() as Document), f.output.register(f.tab.id, panel.dom))
      f.output.show(f.tab.id)
      active.mockReturnValue(button.dom)
      const closing = f.commands.execute('output.closeResults', { tabId: f.tab.id }, 'toolbar')
      if (move) active.mockReturnValue(new FakeElement(doc, 'input').dom)
      f.prompt.resolve({ ok: true, value: 'proceed' })
      await f.finish({ ...queryOutput, status: 'cancelled' })
      await closing
      expect(f.results.getSnapshot()[f.tab.id].status).toBe('closed')
      expect(tab.focusCalls).toBe(move ? 0 : 1)
    }
  })
  it('closes the original results without revealing or discarding a separate estimated plan', async () => {
    const f = await ran()
    await f.queries.estimate(f.tab.id)
    const estimate = f.queries.getSnapshot()[f.tab.id].estimated
    expect(estimate?.view).toBe('plan')
    const reveals = vi.fn()
    const listener = f.events.subscribe(event => { if (event.type === 'query.outputSelected') reveals() })
    cleanups.push(() => listener.dispose())
    expect(await f.commands.execute('output.closeResults', { tabId: f.tab.id }, 'palette')).toBe(true)
    expect(f.queries.getSnapshot()[f.tab.id].estimated).toEqual({ ...estimate, view: 'results' })
    expect(reveals).not.toHaveBeenCalled()
  })
  it('releases only finished query results in bulk without changing focus or opening output', async () => {
    const f = runningJob()
    f.reportJob()
    const other = f.documents.create('Other.sql', 'SELECT 2', 'master')
    for (const tabId of [other.id, 'peek']) {
      f.results.begin(tabId, tabId, undefined, { bare: tabId === 'peek' })
      await f.results.finish(tabId, tabId, { summary: { ...queryOutput, resultSets: [descriptor(tabId === 'peek' ? 31 : 32)] } })
    }
    f.resultClient.emit(f.queryId, { type: 'resultSet.opened', descriptor: descriptor(33, { index: 0, state: 'open' }) })
    const focus = vi.spyOn(f.documents, 'focusActive')
    expect(f.results.closeAllResults(id => f.queries.isRunning(id))).toBe(1)
    expect(f.results.getSnapshot()[other.id].status).toBe('closed')
    expect(f.results.getSnapshot()[f.tab.id].status).toBe('running')
    expect(f.results.getSnapshot().peek.status).toBe('completed')
    expect(focus).not.toHaveBeenCalled()
    expect(f.output.get(f.tab.id).shown).toBe(false)
    await f.finish()
    expect(f.reveal).toHaveBeenCalledOnce()
    expect(f.output.get(f.tab.id).shown).toBe(true)
    expect(f.output.get(other.id).shown).toBe(false)
    expect(f.documents.active?.id).toBe(other.id)
  })
  it('returns focus to the surviving Results tab of the owning output after close', async () => {
    const { commands, doc, element, tab, output } = await ran()
    const resultsTab = Object.assign(new FakeElement(doc, 'button', { attributes: { role: 'tab', 'data-output-tab': 'results', 'aria-selected': 'true' } }), { checkVisibility: () => true, offsetWidth: 64, offsetHeight: 20 })
    const button = new FakeElement(doc, 'button')
    const panel = new FakeElement(doc, 'section', { attributes: { 'data-output-owner': tab.id, 'data-output-panel': 'results' } })
      .append(resultsTab, new FakeElement(doc, 'div').append(button), element('grid'))
    cleanups.push(output.register(tab.id, panel.dom))
    const active = vi.spyOn(windowTools.windows, 'activeElement').mockReturnValue(button.dom)
    cleanups.push(() => active.mockRestore())
    expect(await commands.execute('output.closeResults', { tabId: tab.id }, 'toolbar')).toBe(true)
    expect(resultsTab.focusCalls).toBe(1)
    expect(doc.activeElement).toBe(resultsTab)
  })
  it.each(['none', 'input', 'activation', 'run', 'move'] as const)('waits for Results to mount and yields deferred focus after %s', async cancel => {
    const frames: (() => void)[] = []
    const frame = vi.spyOn(windowTools, 'requestFrame').mockImplementation(callback => { frames.push(callback); return () => {} })
    const active = vi.spyOn(windowTools.windows, 'activeElement')
    cleanups.push(() => { frame.mockRestore(); active.mockRestore() })
    const { commands, doc, tab, on, output, results, documents, editorGroups } = await ran()
    output.show(tab.id, 'messages')
    const target = Object.assign(new FakeElement(doc, 'button', { attributes: { 'data-output-tab': 'results', 'aria-selected': 'true' } }), { checkVisibility: () => true, offsetWidth: 64, offsetHeight: 20 })
    const oldTab = new FakeElement(doc, 'button')
    const panel = new FakeElement(doc, 'section', { attributes: { 'data-output-owner': tab.id, 'data-output-panel': 'messages' } }).append(oldTab, target)
    cleanups.push(output.register(tab.id, panel.dom))
    active.mockReturnValue(oldTab.dom)
    expect(await commands.execute('output.closeResults', on('messages'), 'menu')).toBe(true)
    expect(results.getSnapshot()[tab.id].status).toBe('closed')
    panel.setAttribute('data-output-panel', 'results')
    if (cancel === 'input') {
      const revision = vi.spyOn(windowTools.windows, 'inputRevision', 'get').mockReturnValue(windowTools.windows.inputRevision + 1)
      cleanups.push(() => revision.mockRestore())
    }
    if (cancel === 'activation') documents.newQuery()
    if (cancel === 'run') results.begin(tab.id, 'later-run')
    if (cancel === 'move') editorGroups.update({ groups: [{ id: 'g2', active: tab.id, documents: [tab.id] }], activeGroup: 'g2' })
    frames.shift()!()
    expect(target.focusCalls).toBe(cancel === 'none' ? 1 : 0)
    expect(frames).toEqual([])
  })
  it('open an XML, JSON or plan value from a click or Enter in a new tab, and focus the editor there', async () => {
    const columns: ResultColumn[] = [{ name: 'Id', dataType: 'int', wire: 'text', nullable: false }, { name: 'XML_F52E2B61-18A1-11d1-B105-00805F49916B', dataType: 'ntext', wire: 'text', role: 'xml', nullable: true }]
    const { commands, documents, resultClient, resultSelection, tab, on, key } = await ran('win32', { ...results, resultSets: [descriptor(1, { columns })] })
    const editor = new TestEditor(), focus = vi.fn()
    documents.bindEditor(Object.assign(editor, { focus }).asEditor())
    resultClient.handle(1)!.getCell.mockResolvedValue({ text: '<a>\n  <b />\n</a>', isNull: false, truncated: false, error: false, formatted: true })
    const cell = (column: number): CommandArgs => ({ tabId: tab.id, cell: { entry: key(), row: 1, column } })
    // Only a value column opens; the grid makes only those cells links.
    expect(commands.isEnabled('output.openValue', cell(0))).toBe(false)
    expect(await commands.execute('output.openValue', cell(1), 'keybinding')).toBe(true)
    expect(resultClient.handle(1)!.getCell).toHaveBeenCalledWith(1, 1, { format: 'xml' })
    const opened = documents.active!
    expect(opened).toMatchObject({ name: 'XML_F52E2B61-18A1-11d1-B105-00805F49916B1.xml', kind: 'xml', dirty: false })
    expect(opened.connectionId).toBeUndefined()
    expect(focus).toHaveBeenCalledOnce()
    // Without a cell, the grid's active cell; a value that opened unformatted says why in the banner.
    resultSelection.set(tab.id, { entry: key(), blocks: [{ kind: 'cells', anchor: { row: 0, column: 1 }, focus: { row: 0, column: 1 } }], active: { row: 0, column: 1 } })
    resultClient.handle(1)!.getCell.mockResolvedValueOnce({ text: '<a><b>', isNull: false, truncated: true, error: false, formatted: false })
    expect(await commands.execute('output.openValue', on('grid'), 'menu')).toBe(true)
    expect(documents.active!.name).toBe('XML_F52E2B61-18A1-11d1-B105-00805F49916B2.xml')
    expect(commands.getSnapshot().error).toBe('This XML value was truncated at 2,097,152 characters, so it opened unformatted.')
    // A value tab runs nothing and changes no connection.
    expect(commands.isEnabled('query.execute')).toBe(false)
    expect(commands.isEnabled('query.changeConnection')).toBe(false)
  })
  it('copy and select the text of Messages', async () => {
    const { commands, api, doc, on } = await ran()
    const messages = on('messages', { selectedText: 'hello', text: 'hello\nCompleted.' })
    expect((['output.copy', 'output.copyWithHeaders', 'output.selectAll'] as const).filter(id => commands.isEnabled(id, messages))).toEqual(['output.copy', 'output.selectAll'])
    expect(await commands.execute('output.copy', messages, 'menu')).toBe(true)
    expect(api.writeClipboardText.mock.calls).toEqual([['hello']])
    // Select All selects only that view's text.
    expect(await commands.execute('output.selectAll', on('messages', { text: 'hello' }), 'menu')).toBe(true)
    expect(doc.selection).toBe('hello')
    expect(commands.isEnabled('output.selectAll', on('messages'))).toBe(false)
  })
  it('select every cell from the menu, and from Edit › Select All while the grid has focus', async () => {
    const { commands, api, resultSelection, tab, on, element, key } = await ran()
    expect(await commands.execute('output.selectAll', on('grid'), 'menu')).toBe(true)
    expect(resultSelection.get(tab.id, key())).toEqual(selectAll(key()))
    resultSelection.clear(tab.id)
    vi.stubGlobal('document', { activeElement: element('grid') })
    cleanups.push(() => vi.unstubAllGlobals())
    expect(await commands.execute('edit.selectAll', undefined, 'menu')).toBe(true)
    expect(resultSelection.get(tab.id, key())).toEqual(selectAll(key()))
    expect(api.runRole).not.toHaveBeenCalled()
    // A text field's own menu still selects the field's text.
    const input = new FakeElement(fakeDocument(), 'input', { value: 'x' })
    expect(await commands.execute('edit.selectAll', { target: { kind: 'input', element: input.dom, readOnly: false, secret: false, hasSelection: false, empty: false, canUndo: true, canRedo: true } }, 'menu')).toBe(true)
    expect(api.runRole.mock.calls).toEqual([['selectAll']])
  })
  it('copy with headers from Ctrl+Shift+C in a focused grid, and leave the key alone elsewhere', async () => {
    const { commands, api, resultSelection, tab, element, block } = await ran()
    resultSelection.set(tab.id, block())
    vi.stubGlobal('document', { activeElement: element('grid') })
    cleanups.push(() => vi.unstubAllGlobals())
    const focus = { grid: true }
    const keybindings = new KeybindingService({ platform: 'win32', commands, context: { get: () => contextRecord('win32', { activePanel: 'output', outputGridFocus: focus.grid }) }, modalOpen: () => false, editorHasTextFocus: () => false })
    const press = () => {
      const event = { key: 'C', code: 'KeyC', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, repeat: false, defaultPrevented: false, preventDefault: vi.fn(), stopPropagation: vi.fn() }
      keybindings.handleKeyDown(event satisfies KeyDownEvent)
      return event.preventDefault.mock.calls.length > 0
    }
    expect(press()).toBe(true)
    await vi.waitFor(() => expect(api.copyResults.mock.calls.map(([request]) => request.headers)).toEqual([true]))
    focus.grid = false
    expect(press()).toBe(false)
  })
})
