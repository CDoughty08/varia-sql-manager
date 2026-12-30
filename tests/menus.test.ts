import { describe, expect, it, vi } from 'vitest'
import type { MenuItemConstructorOptions } from 'electron'
import { applicationMenuTemplate, dispatchApplicationCommand, type ApplicationMenuActions } from '../src/main/application-menu'
import { applyMenuState, indexCommandItems, NativeMenuBridge, type MenuItemLike, type MenuLike } from '../src/main/native-menu'
import { commandIds, type CommandId } from '../src/shared/commands/catalog'
import { platforms, type Platform } from '../src/shared/commands/keybindings'
import { commandDescriptor } from '../src/shared/commands/catalog'
import {
  applicationMenus, assignMnemonics, buildMenuModel, contextCommandIds, contextMenuIds, contextMenuRequestSchema, createContextMenuRequestSchema, menuAccelerator, menuCommandIds, menuForMnemonic, menuIds,
  menuRoots, menuStateSchema, menuTitle, mnemonicIndex, nativeItemId, nativeMenuIds, pruneMenu, toggleCommandIds, trimSeparators, type ContextMenuId, type MenuEntry, type MenuId, type SubmenuId
} from '../src/shared/commands/menus'
import { compileWhen, evaluateWhen } from '../src/shared/commands/when'
import { scriptCommandIds } from '../src/shared/scripting/catalog'

const brief = (entry: MenuEntry) => entry.kind === 'command' ? entry.nativeId : entry.kind === 'separator' ? '-' : entry.kind === 'role' ? `role:${entry.role}` : `submenu:${entry.nativeId}`
const raw = (menu: MenuId, platform: Platform) => buildMenuModel(menu, platform).map(brief)
/** What a native menu shows: the model without empty submenus. */
const outline = (menu: MenuId, platform: Platform) => pruneMenu(buildMenuModel(menu, platform), () => true, id => buildMenuModel(id, platform)).map(brief)

describe('menu model', () => {
  it('builds the menubar from the catalogue and the extras', () => {
    const windowMenu = ['window.explorer', 'ssisWindow.solutionExplorer', 'window.editor', 'ssisWindow.variables', 'ssisWindow.search', 'window.results', 'window.messages', 'ssisWindow.properties', 'ssisWindow.columnLineage', 'window.plan', 'window.planHistory', 'view.toggleResultsPane', 'view.toggleOutputPosition', 'window.togglePanelTabs', 'window.statistics', 'output.toggleResultsTabs', 'output.goToResult', '-', 'document.next', 'document.previous', 'file.closeAll', '-', 'editor.splitRight', 'editor.splitDown', 'editor.joinGroups', '-', 'layout.save@window', 'layout.load@window', 'layout.reset@window']
    for (const platform of ['win32', 'linux'] as const) {
      // Exit (Windows) and Quit (Linux): macOS quits from its app menu.
      expect(outline('file', platform)).toEqual(['connection.connect', 'connection.disconnect', 'connection.reconnect', 'connection.reconnectAll', '-', 'file.new', 'file.open', 'file.save', 'file.saveAs', 'file.saveAll', '-', 'ssisStudio.openSolution', 'ssisStudio.newProject', 'ssisStudio.openStandalone', 'ssisStudio.closeSolution', '-', 'file.close', 'file.reopenClosed', '-', 'submenu:file.recent', '-', 'window.close'])
      expect(outline('window', platform)).toEqual(windowMenu)
    }
    expect(outline('file', 'darwin')).toEqual(['connection.connect', 'connection.disconnect', 'connection.reconnect', 'connection.reconnectAll', '-', 'file.new', 'file.open', 'file.save', 'file.saveAs', 'file.saveAll', '-', 'ssisStudio.openSolution', 'ssisStudio.newProject', 'ssisStudio.openStandalone', 'ssisStudio.closeSolution', '-', 'file.close', 'file.reopenClosed', '-', 'submenu:file.recent'])
    expect(outline('window', 'darwin')).toEqual([...windowMenu, '-', 'role:minimize', 'role:zoom'])
    for (const platform of platforms) {
      // SSMS's Edit menu: its submenus in the Visual Studio shell's order, Advanced before Bookmarks.
      expect(outline('edit', platform)).toEqual(['edit.undo', 'edit.redo', '-', 'edit.cut', 'edit.copy', 'edit.paste', 'edit.delete', 'edit.selectAll', '-', 'submenu:edit.findReplace', 'edit.goToLine', '-',
        'submenu:edit.advanced', 'submenu:edit.bookmarks', 'submenu:edit.intellisense'])
      expect(outline('edit.findReplace', platform)).toEqual(['edit.find', 'edit.replace', '-', 'edit.findNext', 'edit.findPrevious'])
      // Word Wrap is here, where SSMS has it, and not in View.
      expect(outline('edit.advanced', platform)).toEqual(['edit.makeUppercase', 'edit.makeLowercase', '-', 'editor.toggleWhitespace', 'editor.toggleWordWrap', '-', 'edit.commentLines', 'edit.uncommentLines',
        'edit.toggleLineComment', '-', 'edit.increaseIndent', 'edit.decreaseIndent', '-', 'edit.toggleBrackets', 'edit.commasToFront', 'edit.commasToEnd', 'edit.formatDocument', 'edit.formatSelection', 'edit.formatStatementAtCaret', 'edit.formatWithProfile', '-',
        'edit.moveLinesUp', 'edit.moveLinesDown', 'edit.copyLinesUp', 'edit.copyLinesDown', '-', 'edit.addSelectionToNextMatch', 'edit.changeAllOccurrences'])
      expect(outline('edit.bookmarks', platform)).toEqual(['edit.toggleBookmark', '-', 'edit.previousBookmark', 'edit.nextBookmark', '-', 'edit.clearBookmarks', '-', 'edit.previousBookmarkInDocument', 'edit.nextBookmarkInDocument'])
      expect(outline('edit.intellisense', platform)).toEqual(['edit.insertSnippet', 'edit.surroundWith', 'edit.quickFix', '-', 'edit.refreshIntelliSense', '-', 'edit.nextSqlIssue', 'edit.previousSqlIssue'])
      expect(outline('view', platform)).toEqual(['workbench.showCommands', 'workbench.quickOpen', 'workbench.search', 'explorer.searchObjects', 'view.queryHistory', '-', 'workspace.switchSql', 'workspace.switchSsis', '-', 'layout.save', 'layout.load', 'layout.reset', '-', 'activity.open', 'ssis.allOperations', 'deadlocks.recent', 'agent.jobActivity', 'agent.fleetJobActivity', '-', 'submenu:view.theme', '-',
        'view.zoomIn', 'view.zoomOut', 'view.resetZoom', 'view.toggleFullScreen', '-', 'developer.reloadWindow', 'developer.toggleDevTools'])
      expect(outline('query', platform)).toEqual(['submenu:query.connection', 'query.changeDatabase', '-', 'query.execute', 'query.executeStatementAtCaret', 'query.cancel', 'query.parse', 'query.includeActualPlan', 'query.includeLivePlan', 'query.estimatePlan', 'query.estimateSessionPlan', 'query.includeClientStatistics', 'query.resetClientStatistics', '-', 'query.askBeforeCostlyQueries'])
      expect(raw('query', platform)).toEqual(outline('query', platform))
      expect(outline('query.connection', platform)).toEqual(['connection.connect@query.connection', 'query.disconnect', 'query.disconnectAll', 'connection.reconnect@query.connection', '-', 'query.changeConnection', 'connection.environment'])
      expect(outline('theme', platform)).toEqual(['preferences.colorTheme'])
      expect(outline('tools', platform)).toEqual(['preferences.options', '-', 'ssisStudio.manageVault', 'ssisStudio.manageRemoteHosts'])
    }
    expect(buildMenuModel('file', 'win32').at(-1)).toMatchObject({ id: 'window.close', title: 'Exit', role: 'quit', accelerator: 'Alt+F4' })
    expect(buildMenuModel('file', 'linux').at(-1)).toMatchObject({ id: 'window.close', title: 'Quit', role: 'quit', accelerator: 'Ctrl+Q' })
    expect(buildMenuModel('file', 'linux').at(-1)).not.toHaveProperty('mnemonic')
    expect(applicationMenus.map(menu => menu.id)).toEqual(['file', 'edit', 'view', 'query', 'tools', 'window', 'help'])
  })
  it('places submenus like commands, with their own native ids', () => {
    const submenu = (menu: MenuId, platform: Platform) => buildMenuModel(menu, platform).filter(entry => entry.kind === 'submenu')
    expect(submenu('view', 'linux')).toEqual([{ kind: 'submenu', id: 'theme', nativeId: 'view.theme', title: 'Theme', mnemonic: 'h', dynamic: 'theme' }])
    expect(submenu('editor.context', 'win32')).toEqual([
      { kind: 'submenu', id: 'query.connection', nativeId: 'query.connection@editor.context', title: 'Connection', mnemonic: 'o' },
      { kind: 'submenu', id: 'editor.queryHints', nativeId: 'editor.queryHints', title: 'Query Hints', mnemonic: 'h', when: expect.any(Object) }
    ])
    expect(submenu('edit', 'darwin').map(entry => entry.kind === 'submenu' && [entry.nativeId, entry.title, entry.mnemonic])).toEqual([
      ['edit.findReplace', 'Find and Replace', 'f'], ['edit.advanced', 'Advanced', 'v'], ['edit.bookmarks', 'Bookmarks', 'k'], ['edit.intellisense', 'IntelliSense', 'i']
    ])
    // New (Tables only) comes first, then Script as.
    const [newMenu, scriptAs] = submenu('explorer.context', 'darwin')
    expect(newMenu).toMatchObject({ id: 'explorer.new', nativeId: 'explorer.new', title: 'New', mnemonic: 'n' })
    expect(newMenu.kind === 'submenu' && newMenu.when && [evaluateWhen(newMenu.when, { explorerNode: 'folder', explorerFolder: 'tables' }), evaluateWhen(newMenu.when, { explorerNode: 'folder', explorerFolder: 'views' }), evaluateWhen(newMenu.when, { explorerNode: 'database', explorerFolder: 'tables' })]).toEqual([true, false, false])
    expect(scriptAs).toMatchObject({ id: 'explorer.scriptAs', nativeId: 'explorer.scriptAs', title: 'Script as', dynamicTitle: 'scriptAs' })
    expect(scriptAs.kind === 'submenu' && scriptAs.when && [evaluateWhen(scriptAs.when, { explorerScriptTitle: 'table', explorerNode: 'table' }), evaluateWhen(scriptAs.when, { explorerScriptTitle: '', explorerNode: 'database' }),
      evaluateWhen(scriptAs.when, { explorerScriptTitle: 'table', explorerNode: 'background' })]).toEqual([true, false, false])
    expect(submenu('explorer.scriptAs', 'win32').map(entry => entry.kind === 'submenu' && [entry.nativeId, entry.title, entry.mnemonic])).toEqual([
      ['explorer.scriptAs.create', 'CREATE To', 'c'], ['explorer.scriptAs.alter', 'ALTER To', 'a'], ['explorer.scriptAs.createOrAlter', 'CREATE OR ALTER To', 'r'],
      ['explorer.scriptAs.drop', 'DROP To', 'd'], ['explorer.scriptAs.dropAndCreate', 'DROP And CREATE To', 'n'], ['explorer.scriptAs.select', 'SELECT To', 's'],
      ['explorer.scriptAs.insert', 'INSERT To', 'i'], ['explorer.scriptAs.update', 'UPDATE To', 'u'], ['explorer.scriptAs.delete', 'DELETE To', 'e'], ['explorer.scriptAs.execute', 'EXECUTE To', 'x']
    ])
    expect(buildMenuModel('explorer.scriptAs', 'linux').map(entry => entry.kind)).toEqual(['submenu', 'submenu', 'submenu', 'submenu', 'submenu', 'separator', 'submenu', 'submenu', 'submenu', 'submenu', 'separator', 'submenu'])
    // Search Objects' result menu offers the same Script as submenu.
    expect(menuRoots('explorer.scriptAs.create')).toEqual(['explorer.context', 'search.hit.context'])
    expect(menuRoots('search.copy')).toEqual(['search.hit.context'])
    expect(menuRoots('query.connection')).toEqual(['query', 'editor.context'])
    expect(menuRoots('theme')).toEqual(['view'])
    expect(menuRoots('file')).toEqual(['file'])
    expect(nativeMenuIds).toEqual(['file', 'file.recent', 'edit', 'edit.findReplace', 'edit.advanced', 'edit.bookmarks', 'edit.intellisense', 'view', 'theme', 'query', 'query.connection', 'tools', 'window', 'help'])
    expect(menuRoots('edit.bookmarks')).toEqual(['edit'])
  })
  it('carries placement mnemonics, platform titles, and compiled when clauses', () => {
    expect(buildMenuModel('file', 'win32').find(entry => entry.kind === 'command' && entry.id === 'file.saveAs')).toMatchObject({ title: 'Save As…', mnemonic: 'a' })
    expect(buildMenuModel('window', 'linux').find(entry => entry.kind === 'command' && entry.nativeId === 'layout.load@window')).toMatchObject({ title: 'Load Window Layout…', mnemonic: 'a' })
    for (const platform of platforms) for (const menu of menuIds) for (const entry of buildMenuModel(menu, platform)) {
      if (entry.kind !== 'command') continue
      const command = commandDescriptor(entry.id)
      expect(entry.title, entry.nativeId).toBe(command.menus!.find(placement => placement.menu === menu)!.title ?? command.platformTitles?.[platform] ?? command.title)
      expect(entry.role, entry.nativeId).toBe(command.role)
      const when = command.menus!.find(placement => placement.menu === menu)!.when
      expect(entry.when, entry.nativeId).toEqual(when === undefined ? undefined : compileWhen(when))
    }
    const moveToMain = buildMenuModel('dockTab.context', 'linux').find(entry => entry.kind === 'command' && entry.id === 'pane.moveToMainWindow')
    expect(moveToMain?.kind === 'command' && moveToMain.when && [evaluateWhen(moveToMain.when, { panePopout: false }), evaluateWhen(moveToMain.when, { panePopout: true })]).toEqual([false, true])
  })
  it('prunes hidden entries, empty submenus, and stray separators', () => {
    const command = (id: CommandId, when?: string): MenuEntry => ({ kind: 'command', id, nativeId: id, title: id, toggle: false, ...(when ? { when: compileWhen(when) } : {}) })
    const submenu = (id: SubmenuId, when?: string, dynamic?: 'theme'): MenuEntry => ({ kind: 'submenu', id, nativeId: id, title: id, ...(when ? { when: compileWhen(when) } : {}), ...(dynamic ? { dynamic } : {}) })
    const separator: MenuEntry = { kind: 'separator' }
    const trees: Partial<Record<SubmenuId, MenuEntry[]>> = {
      'explorer.scriptAs': [submenu('explorer.scriptAs.create')], 'explorer.scriptAs.create': [command('file.save', 'queryRunning')],
      'query.connection': [command('file.open')], theme: []
    }
    const children = (id: SubmenuId) => trees[id] ?? []
    const keep = (context: Record<string, boolean>) => (entry: MenuEntry) => entry.kind !== 'command' && entry.kind !== 'submenu' || !entry.when || evaluateWhen(entry.when, context)
    const entries = [separator, command('file.new', 'hasConnection'), separator, submenu('explorer.scriptAs'), separator, separator, command('file.close'), submenu('query.connection', '!hasConnection'), separator, submenu('theme', undefined, 'theme'), separator]
    expect(pruneMenu(entries, keep({}), children).map(brief)).toEqual(['file.close', 'submenu:query.connection', '-', 'submenu:theme'])
    expect(pruneMenu(entries, keep({ hasConnection: true, queryRunning: true }), children).map(brief)).toEqual(['file.new', '-', 'submenu:explorer.scriptAs', '-', 'file.close', '-', 'submenu:theme'])
    expect(pruneMenu([command('file.new', 'queryRunning'), separator, command('file.open', 'queryRunning')], keep({}), children)).toEqual([])
    // Nesting deeper than maxSubmenuDepth counts as empty, so a cycle cannot recurse forever.
    const cycle = (id: SubmenuId) => id === 'theme' ? [submenu('query.connection')] : [submenu('theme'), command('file.new')]
    expect(pruneMenu([submenu('theme')], () => true, cycle, 0).map(brief)).toEqual(['submenu:theme'])
    expect(pruneMenu([submenu('query.connection')], () => true, () => [submenu('query.connection')], 0)).toEqual([])
    expect(trimSeparators([separator, separator])).toEqual([])
  })
  it('never starts, ends, or doubles a separator', () => {
    for (const platform of platforms) for (const menu of menuIds) {
      const entries = raw(menu, platform)
      expect(entries[0], `${platform} ${menu}`).not.toBe('-')
      expect(entries.at(-1), `${platform} ${menu}`).not.toBe('-')
      expect(entries.some((entry, index) => entry === '-' && entries[index + 1] === '-'), `${platform} ${menu}`).toBe(false)
    }
  })
  it('labels commands with menu titles and platform accelerators', () => {
    const find = (menu: Parameters<typeof buildMenuModel>[0], platform: Platform, nativeId: string) => buildMenuModel(menu, platform).find(entry => entry.kind === 'command' && entry.nativeId === nativeId)
    expect(find('file', 'win32', 'file.open')).toEqual({ kind: 'command', id: 'file.open', nativeId: 'file.open', title: 'Open…', mnemonic: 'o', toggle: false, accelerator: 'Ctrl+O' })
    expect(find('file', 'darwin', 'file.saveAs')).toMatchObject({ title: 'Save As…', accelerator: 'Cmd+Shift+S' })
    expect(find('edit', 'linux', 'edit.redo')).toMatchObject({ accelerator: 'Ctrl+Y' })
    expect(find('edit', 'darwin', 'edit.redo')).toMatchObject({ accelerator: 'Cmd+Shift+Z' })
    expect(find('edit.findReplace', 'darwin', 'edit.replace')).toMatchObject({ title: 'Quick Replace', accelerator: 'Cmd+Alt+F' })
    expect(find('edit.findReplace', 'win32', 'edit.findNext')).toMatchObject({ title: 'Find Next', accelerator: 'F3' })
    expect(find('edit.advanced', 'win32', 'edit.commentLines')).toEqual({ kind: 'command', id: 'edit.commentLines', nativeId: 'edit.commentLines', title: 'Comment Selection', mnemonic: 'm', toggle: false })
    // A bridge chord shows as a label in custom menus, but is no accelerator: Electron accelerators are single chords.
    expect(find('edit.bookmarks', 'win32', 'edit.toggleBookmark')).not.toHaveProperty('accelerator')
    expect(find('edit.advanced', 'linux', 'edit.makeUppercase')).toMatchObject({ accelerator: 'Ctrl+Shift+U' })
    expect(find('edit', 'darwin', 'edit.goToLine')).not.toHaveProperty('accelerator')
    expect(find('query', 'linux', 'query.execute')).toMatchObject({ title: 'Execute', accelerator: 'F5' })
    // On macOS a key equivalent without ⌘ would reach the menu before the page, running Execute from any pane.
    for (const [menu, id] of [['query', 'query.execute'], ['window', 'window.explorer'], ['window', 'document.next'], ['window', 'document.previous']] as const) {
      expect(find(menu, 'darwin', id), id).toMatchObject({ kind: 'command', id })
      expect(find(menu, 'darwin', id), id).not.toHaveProperty('accelerator')
    }
    expect(find('query', 'win32', 'query.cancel')).not.toHaveProperty('accelerator')
    expect(find('edit.advanced', 'linux', 'editor.toggleWordWrap')).toEqual({ kind: 'command', id: 'editor.toggleWordWrap', nativeId: 'editor.toggleWordWrap', title: 'Word Wrap', mnemonic: 'w', toggle: true, accelerator: 'Alt+Z' })
    expect(find('edit.advanced', 'darwin', 'editor.toggleWordWrap')).not.toHaveProperty('accelerator')
    expect(find('window', 'win32', 'layout.reset@window')).toMatchObject({ id: 'layout.reset', title: 'Reset Window Layout' })
    expect(find('window', 'win32', 'window.explorer')).toEqual({ kind: 'command', id: 'window.explorer', nativeId: 'window.explorer', title: 'Object Explorer', mnemonic: 'o', toggle: false, accelerator: 'F8' })
    expect(find('window', 'linux', 'document.next')).toMatchObject({ accelerator: 'Ctrl+Tab' })
    expect(find('view', 'win32', 'workbench.showCommands')).toEqual({ kind: 'command', id: 'workbench.showCommands', nativeId: 'workbench.showCommands', title: 'Command Palette…', mnemonic: 'c', toggle: false, accelerator: 'Ctrl+Shift+P' })
    expect(find('view', 'darwin', 'workbench.quickOpen')).toMatchObject({ title: 'Go to Query…', accelerator: 'Cmd+P' })
    expect(find('query', 'linux', 'query.changeDatabase')).toMatchObject({ title: 'Change Database…', accelerator: 'Ctrl+U' })
    // Tools › Options… carries macOS's settings key, ⌘,; Windows and Linux have none.
    expect(find('tools', 'darwin', 'preferences.options')).toEqual({ kind: 'command', id: 'preferences.options', nativeId: 'preferences.options', title: 'Options…', mnemonic: 'o', toggle: false, accelerator: 'Cmd+,' })
    expect(find('tools', 'win32', 'preferences.options')).not.toHaveProperty('accelerator')
    expect(find('file', 'darwin', 'connection.disconnect')).toEqual({ kind: 'command', id: 'connection.disconnect', nativeId: 'connection.disconnect', title: 'Disconnect from Server…', mnemonic: 'd', toggle: false })
  })
  it('gives each command and submenu item a unique native id, the first placement keeping the bare id', () => {
    for (const platform of platforms) {
      const ids = menuIds.flatMap(menu => buildMenuModel(menu, platform).flatMap(entry => entry.kind === 'command' || entry.kind === 'submenu' ? [entry.nativeId] : []))
      expect(new Set(ids).size, platform).toBe(ids.length)
      for (const legacy of ['file.new', 'file.open', 'file.save', 'file.saveAs', 'file.close', 'edit.undo', 'edit.redo', 'window.explorer', 'window.editor', 'window.results', 'layout.save', 'layout.load', 'layout.reset', 'view.theme']) {
        expect(ids, `${platform} ${legacy}`).toContain(legacy)
      }
    }
    expect(nativeItemId('layout.save', 'view')).toBe('layout.save')
    expect(nativeItemId('layout.save', 'window')).toBe('layout.save@window')
    expect(() => nativeItemId('file.new', 'edit')).toThrow('file.new has no placement in the edit menu')
  })
  it('finds menus by mnemonic', () => {
    expect(['f', 'E', 'v', 'q', 't', 'W'].map(menuForMnemonic)).toEqual(['file', 'edit', 'view', 'query', 'tools', 'window'])
    expect(['x', '', 'fi', 'alt+f', 'f10'].map(menuForMnemonic)).toEqual([undefined, undefined, undefined, undefined, undefined])
  })
})

describe('mnemonics', () => {
  it('underline the first occurrence that starts a word, else the first occurrence', () => {
    expect(mnemonicIndex('Save As…', 'a')).toBe(5)
    expect(mnemonicIndex('Save As…', 'S')).toBe(0)
    expect(mnemonicIndex('Connect to server…', 'e')).toBe(4)
    expect(mnemonicIndex('Toggle Line Comment', 'l')).toBe(7)
    expect(mnemonicIndex('Create Custom Theme…', 't')).toBe(14)
    expect(mnemonicIndex('Cut', 't')).toBe(2)
    expect(mnemonicIndex('Select Top 1000 Rows', '1')).toBe(11)
    expect(mnemonicIndex('Execute', 'q')).toBe(-1)
  })
  it('assign explicit letters first, then free letters that start words, then any free letter', () => {
    const items = [{ title: 'Connect to server…', mnemonic: 'e' }, { title: 'Exit' }, null, { title: 'Quit' }, { title: 'New Query', mnemonic: 'n' }, { title: 'Next Query' }]
    expect(assignMnemonics(items)).toEqual([4, 1, -1, 0, 0, 3])
    // Explicit duplicates both keep their letter; theme names (null) and titles without a free letter get none.
    expect(assignMnemonics([{ title: 'Copy', mnemonic: 'c' }, { title: 'Cut', mnemonic: 'c' }, { title: 'Dark Theme Ünïcode', mnemonic: null }, { title: 'C' }, { title: '…' }])).toEqual([0, 0, -1, -1, -1])
    expect(assignMnemonics([{ title: 'Missing', mnemonic: 'z' }, { title: 'Zoom' }])).toEqual([-1, 0])
    expect(assignMnemonics([{ title: 'Ünïcode' }, { title: '𝒜b' }, { title: '2 Up' }])).toEqual([0, 2, 0])
  })
})

describe('context menu model', () => {
  it('lists each context menu\'s commands through its submenus', () => {
    // The editor menu's Connection submenu is Query › Connection.
    expect(contextCommandIds('editor.context')).toEqual(['edit.cut', 'edit.copy', 'edit.paste', 'query.execute', 'query.executeStatementAtCaret', 'query.cancel', 'query.parse', 'query.estimatePlan', 'query.estimateSessionPlan', 'workbench.showCommands', 'connection.connect', 'connection.environment', 'connection.reconnect',
      'query.changeConnection', 'query.disconnect', 'query.disconnectAll',
      'editor.inspectQueryHints', 'editor.showQueryHints', 'editor.previewQueryCte',
      'editor.traceQueryColumn', 'editor.inspectQueryTrace', 'editor.nextQueryTrace', 'editor.previousQueryTrace', 'editor.returnQueryTrace', 'editor.clearQueryTrace',
      'editor.toggleQueryHints', 'editor.setQueryHintMode', 'editor.hideQueryHint', 'editor.resetQueryHints', 'editor.configureQueryHint',
      'edit.quickFix', 'edit.insertSnippet', 'edit.surroundWith', 'edit.goToDefinition', 'edit.peekDefinition', 'edit.openPeekTab', 'edit.toggleBrackets', 'edit.commasToFront', 'edit.commasToEnd', 'edit.formatDocument', 'edit.formatWithProfile'])
    expect(contextCommandIds('documentTab.context')).toEqual(['file.save', 'file.saveAs', 'file.close', 'file.closeOthers', 'file.closeToRight', 'file.closeAll', 'file.reopenClosed', 'file.copyPath', 'file.revealInFolder', 'document.pin', 'document.moveLeft', 'document.moveRight', 'document.rename', 'editor.splitRight', 'editor.splitDown', 'editor.moveToNextGroup', 'editor.moveToPreviousGroup', 'editor.increaseTabRows', 'editor.decreaseTabRows', 'editor.moveToNewWindow', 'editor.moveToMainWindow'])
    expect(contextCommandIds('dockTab.context')).toEqual(['pane.dockLeft', 'pane.dockRight', 'pane.dockTop', 'pane.dockBottom', 'pane.tabWithExplorer', 'pane.tabWithEditor', 'pane.tabWithSolutionExplorer', 'pane.tabWithSsisEditor', 'pane.tabWithVariables', 'pane.tabWithSearch', 'pane.tabWithProperties', 'pane.tabWithColumnLineage', 'pane.moveToNewWindow', 'pane.moveToMainWindow', 'pane.close', 'pane.closeEditor', 'pane.closeSsisEditor', 'window.togglePanelTabs'])
    expect(contextCommandIds('input.context')).toEqual(['edit.undo', 'edit.redo', 'edit.cut', 'edit.copy', 'edit.paste', 'edit.delete', 'edit.selectAll'])
    // Ownership is static: avoid rewalking the whole menu graph for every command in every context menu.
    const rootsByMenu = new Map(menuIds.map(menu => [menu, new Set(menuRoots(menu))] as const))
    for (const menu of contextMenuIds) expect(contextCommandIds(menu), menu).toEqual(commandIds.filter(id => commandDescriptor(id).menus?.some(placement => rootsByMenu.get(placement.menu)?.has(menu))))
    expect(contextMenuRequestSchema.safeParse({ token: 1, menu: 'editor.context', x: 0, y: 0, visible: ['query.execute'], disabled: [], checked: [] }).success).toBe(true)
    expect(contextMenuRequestSchema.safeParse({ token: 1, menu: 'editor.context', x: 0, y: 0, visible: ['file.save'], disabled: [], checked: [] }).success).toBe(false)
  })
  const trees: Partial<Record<ContextMenuId, CommandId[]>> = { 'editor.context': ['query.execute', 'query.cancel', 'editor.toggleWordWrap'], 'documentTab.context': ['file.save', 'file.close'] }
  const schema = createContextMenuRequestSchema(menu => trees[menu] ?? [])
  const request = { token: 7, menu: 'editor.context', x: 10, y: 32767, visible: ['query.execute', 'query.cancel', 'editor.toggleWordWrap'], disabled: ['query.cancel'], checked: ['editor.toggleWordWrap'] }
  it('accepts a request for commands of its own menu', () => {
    expect(schema.parse(request)).toEqual(request)
    expect(schema.safeParse({ ...request, token: 2 ** 31 - 1, x: 0, disabled: [], checked: [] }).success).toBe(true)
  })
  it('rejects foreign ids, ids that are not visible, duplicates, too many, and malformed numbers', () => {
    for (const change of [
      { visible: ['file.save'] }, { visible: ['file.new'] }, { visible: ['__proto__'] }, { visible: [] }, { disabled: ['file.save'] }, { visible: ['query.execute'], disabled: ['query.cancel'], checked: [] },
      { visible: ['query.execute'], disabled: [], checked: ['editor.toggleWordWrap'] }, { checked: ['query.execute'] }, { visible: ['query.execute', 'query.execute'] }, { disabled: ['query.cancel', 'query.cancel'] },
      { visible: Array(65).fill('query.execute') }, { menu: 'documentTab.context' }, { menu: 'nope.context' }, { x: -1 }, { y: 32768 }, { x: 1.5 }, { token: 0 }, { token: 2 ** 31 }, { token: 1.5 },
      { token: '7' }, { extra: true }
    ]) expect(schema.safeParse({ ...request, ...change }).success, JSON.stringify(change)).toBe(false)
    for (const key of ['token', 'menu', 'x', 'y', 'visible', 'disabled', 'checked']) {
      const partial: Record<string, unknown> = { ...request }
      delete partial[key]
      expect(schema.safeParse(partial).success, key).toBe(false)
    }
  })
})

const themeModel = { theme: { preference: { version: 1, mode: 'dark', darkTheme: 'varia-dark', lightTheme: 'varia-light' }, themes: [] } } as const
function template(platform: NodeJS.Platform, checked: readonly CommandId[] = []) {
  const actions = { command: vi.fn<ApplicationMenuActions['command']>(), zoom: vi.fn<ApplicationMenuActions['zoom']>(), isChecked: vi.fn<ApplicationMenuActions['isChecked']>(id => checked.includes(id)), pageHasKeyFocus: () => true, sendActionToFirstResponder: vi.fn(), setTheme: vi.fn(), createTheme: vi.fn(), openThemesFolder: vi.fn(), reloadThemes: vi.fn(), openRecent: vi.fn(), clearRecent: vi.fn() }
  return { actions, items: applicationMenuTemplate({ theme: { ...themeModel.theme, themes: [] } }, actions, platform) }
}
function flatten(items: readonly MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return items.flatMap(item => [item, ...Array.isArray(item.submenu) ? flatten(item.submenu) : []])
}
const item = (items: readonly MenuItemConstructorOptions[], id: string) => flatten(items).find(entry => entry.id === id)!
const click = (entry: MenuItemConstructorOptions, target: Partial<Electron.MenuItem> = {}) => (entry.click as (menuItem: Partial<Electron.MenuItem>) => void)(target)

describe('application menu template', () => {
  it('follows the model on every platform, with the app menu and Window role on macOS', () => {
    for (const platform of platforms) {
      const { items } = template(platform)
      const menubar = items.filter(entry => entry.id)
      expect(menubar.map(entry => entry.id), platform).toEqual(['menu.file', 'menu.edit', 'menu.view', 'menu.query', 'menu.tools', 'menu.window', 'menu.help'])
      expect(items.map(entry => entry.id ?? entry.role), platform).toEqual(platform === 'darwin' ? ['appMenu', 'menu.file', 'menu.edit', 'menu.view', 'menu.query', 'menu.tools', 'menu.window', 'menu.help'] : menubar.map(entry => entry.id))
      expect(item(items, 'menu.window').role, platform).toBe(platform === 'darwin' ? 'window' : undefined)
      for (const top of menubar) {
        const menu = top.id!.slice('menu.'.length) as Parameters<typeof buildMenuModel>[0]
        // Hidden copies of role items only carry further keys (Zoom In's Ctrl+Shift+=).
        const entries = (top.submenu as MenuItemConstructorOptions[]).filter(entry => entry.visible !== false)
          .map(entry => entry.type === 'separator' ? '-' : entry.role && !entry.id ? `role:${entry.role}` : entry.submenu ? `submenu:${entry.id}` : entry.id)
        expect(entries, `${platform} ${menu}`).toEqual(outline(menu, platform))
      }
    }
  })
  it('routes the macOS application menu and Help to the same About command and updates both aliases', () => {
    const { items, actions } = template('darwin')
    const appAbout = item(items, 'help.about@app'), helpAbout = item(items, 'help.about')
    expect(appAbout.label).toBe('About Varia')
    appAbout.click!({} as never, {} as never, {} as never)
    helpAbout.click!({} as never, {} as never, {} as never)
    expect(actions.command.mock.calls).toEqual([['help.about'], ['help.about']])
    const index = indexCommandItems({ items: [appAbout, helpAbout] } as unknown as MenuLike)
    applyMenuState(index, { disabled: ['help.about'], checked: [] })
    expect([appAbout.enabled, helpAbout.enabled]).toEqual([false, false])
  })
  it('answers both macOS About entries through the native panel when no workbench window remains', () => {
    const { items, actions } = template('darwin'), showAbout = vi.fn()
    actions.command.mockImplementation(id => dispatchApplicationCommand(id, null, showAbout))
    item(items, 'help.about@app').click!({} as never, {} as never, {} as never)
    item(items, 'help.about').click!({} as never, {} as never, {} as never)
    expect(showAbout).toHaveBeenCalledTimes(2)
    dispatchApplicationCommand('file.new', null, showAbout)
    expect(showAbout).toHaveBeenCalledTimes(2)
  })
  it('keeps About and other menu commands in the renderer while a workbench window exists', () => {
    const window = { webContents: { send: vi.fn() } }, showAbout = vi.fn()
    dispatchApplicationCommand('help.about', window, showAbout)
    dispatchApplicationCommand('file.new', window, showAbout)
    expect(window.webContents.send.mock.calls).toEqual([['varia:command', 'help.about'], ['varia:command', 'file.new']])
    expect(showAbout).not.toHaveBeenCalled()
  })
  it('labels command items and never registers their accelerators', () => {
    const zoomCommands = new Set<string>(['view.zoomIn', 'view.zoomOut', 'view.resetZoom'])
    for (const platform of platforms) {
      const commands = flatten(template(platform).items).filter(entry => entry.id && !entry.role && !zoomCommands.has(entry.id) && commandIds.includes(entry.id.split('@')[0] as CommandId))
      expect(commands.length, platform).toBeGreaterThan(20)
      for (const entry of commands) expect(entry.registerAccelerator, `${platform} ${entry.id}`).toBe(false)
    }
    const { items } = template('win32')
    expect(item(items, 'file.new')).toMatchObject({ label: 'New Query', accelerator: 'Ctrl+N', type: 'normal' })
    expect(item(items, 'layout.save@window')).toMatchObject({ label: 'Save Window Layout…' })
    expect(item(items, 'layout.save@window')).not.toHaveProperty('accelerator')
    expect(item(items, 'editor.toggleWordWrap')).toMatchObject({ label: 'Word Wrap', type: 'checkbox', accelerator: 'Alt+Z' })
    expect(item(template('darwin').items, 'file.new')).toMatchObject({ accelerator: 'Cmd+N' })
    expect(item(items, 'view.theme').submenu).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'theme.mode.dark' })]))
  })
  it('renders role-backed commands as Electron roles (and zoom roles via actions.zoom) with the catalogue\'s accelerator or none', () => {
    for (const platform of platforms) {
      const built = template(platform)
      const roles = flatten(built.items).filter(entry => entry.role && entry.id && commandIds.includes(entry.id.split('@')[0] as CommandId))
      // The macOS menu bar runs Delete and Select All through their handlers, which reach the query editor;
      // zoom commands run through actions.zoom so keyboard zoom also updates popouts and the title-bar overlay height.
      expect(roles.map(entry => entry.id), platform).toEqual([...platform === 'darwin' ? [] : ['window.close'], 'edit.cut', 'edit.copy', 'edit.paste', ...platform === 'darwin' ? [] : ['edit.delete', 'edit.selectAll'],
        'view.toggleFullScreen', 'developer.toggleDevTools'])
      for (const entry of roles) {
        const id = entry.id as CommandId
        const label = menuTitle(id, platform, commandDescriptor(id).menus?.[0]?.title)
        expect(entry, `${platform} ${id}`).toEqual({ id, label, role: commandDescriptor(id).role, accelerator: menuAccelerator(id, platform) ?? '' })
      }
      for (const [id, zoomRole] of [['view.zoomIn', 'zoomIn'], ['view.zoomOut', 'zoomOut'], ['view.resetZoom', 'resetZoom']] as const) {
        const entry = item(built.items, id)
        expect(entry, `${platform} ${id}`).toMatchObject({ id, label: menuTitle(id, platform, commandDescriptor(id).menus?.[0]?.title), accelerator: menuAccelerator(id, platform) ?? '' })
        expect(entry.role).toBeUndefined()
        expect(entry.registerAccelerator).toBeUndefined()
        click(entry)
        expect(built.actions.zoom).toHaveBeenLastCalledWith(zoomRole)
      }
      // Electron's own role accelerators never apply: every role item names its accelerator, if only as none.
      for (const entry of flatten(built.items)) if (entry.role && !['appMenu', 'window', 'minimize', 'zoom', 'services', 'hide', 'hideOthers', 'unhide', 'quit'].includes(entry.role)) expect(entry, `${platform} ${entry.role}`).toHaveProperty('accelerator')
    }
    const { items } = template('linux')
    expect(item(items, 'edit.copy')).toMatchObject({ role: 'copy', accelerator: 'Ctrl+C' })
    expect(item(items, 'edit.delete')).toMatchObject({ role: 'delete', accelerator: 'Delete' })
    expect(item(items, 'view.zoomIn')).toMatchObject({ label: 'Zoom In', accelerator: 'Ctrl+=' })
    // macOS menus show only keys with ⌘, so Delete has none there.
    expect(item(template('darwin').items, 'edit.delete')).toMatchObject({ label: 'Delete', type: 'normal' })
    expect(item(template('darwin').items, 'edit.delete')).not.toHaveProperty('accelerator')
    expect(item(template('darwin').items, 'edit.selectAll')).toMatchObject({ label: 'Select All', accelerator: 'Cmd+A', type: 'normal' })
    expect(item(template('darwin').items, 'view.toggleFullScreen')).toMatchObject({ role: 'togglefullscreen', accelerator: 'Cmd+Ctrl+F' })
    expect(item(template('win32').items, 'window.close')).toMatchObject({ label: 'Exit', role: 'quit', accelerator: 'Alt+F4' })
    expect(item(template('linux').items, 'window.close')).toMatchObject({ label: 'Quit', role: 'quit', accelerator: 'Ctrl+Q' })
  })
  it('never gives Reload a key: Ctrl/⌘+R toggles results and Ctrl/⌘+Shift+R refreshes IntelliSense', () => {
    const reloadKeys = /^(?:Ctrl|Cmd|CmdOrCtrl|CommandOrControl|Control|Command)\+(?:Shift\+)?R$/i
    for (const platform of platforms) {
      const entries = flatten(template(platform).items)
      const reload = entries.filter(entry => entry.role === 'reload' || entry.role === 'forceReload' || entry.id?.startsWith('developer.reloadWindow'))
      expect(reload.map(entry => [entry.id, entry.role, entry.accelerator]), platform).toEqual([['developer.reloadWindow', undefined, undefined]])
      const keyed = entries.filter(entry => typeof entry.accelerator === 'string' && reloadKeys.test(entry.accelerator))
      expect(keyed.map(entry => [entry.id, entry.role, entry.registerAccelerator]), platform).toEqual([['edit.refreshIntelliSense', undefined, false], ['view.toggleResultsPane', undefined, false]])
      expect(item(template(platform).items, 'edit.refreshIntelliSense')).toMatchObject({ accelerator: platform === 'darwin' ? 'Cmd+Shift+R' : 'Ctrl+Shift+R', registerAccelerator: false })
    }
    expect(item(template('darwin').items, 'view.toggleResultsPane')).toMatchObject({ label: 'Show Results Pane', type: 'checkbox', accelerator: 'Cmd+R' })
  })
  it('sends clicks as command ids, and keeps checkboxes on the renderer\'s state', () => {
    const { items, actions } = template('linux', ['editor.toggleWordWrap'])
    click(item(items, 'layout.load@window'))
    click(item(items, 'query.execute'))
    click(item(items, 'developer.reloadWindow'))
    const target: Partial<Electron.MenuItem> = { checked: false }
    click(item(items, 'editor.toggleWordWrap'), target)
    expect(target.checked).toBe(true)
    expect(actions.command.mock.calls).toEqual([['layout.load'], ['query.execute'], ['developer.reloadWindow'], ['editor.toggleWordWrap']])
    const plain: Partial<Electron.MenuItem> = { checked: false }
    click(item(template('linux').items, 'editor.toggleWordWrap'), plain)
    expect(plain.checked).toBe(false)
  })
})

describe('menu state', () => {
  it('covers every command in a native menu, except Electron roles, and every toggle', () => {
    // The other theme commands are in the palette only: the native Theme submenu keeps PR1's items for them.
    const roles = ['window.close', 'edit.cut', 'edit.copy', 'edit.paste', 'edit.delete', 'edit.selectAll', 'view.zoomIn', 'view.zoomOut', 'view.resetZoom', 'view.toggleFullScreen', 'developer.toggleDevTools']
    // Context-menu commands and the keyboard-only ones are not in the native menu bar either.
    const unplaced = ['query.newSpHelp', 'query.newSpWho', 'query.newSpLock', 'file.closeOthers', 'file.closeToRight', 'file.copyPath', 'file.revealInFolder', 'document.pin', 'document.moveLeft', 'document.moveRight', 'document.rename', 'editor.moveToNextGroup', 'editor.moveToPreviousGroup', 'workbench.showContextMenu', 'explorer.refresh', 'preferences.createTheme', 'preferences.openThemesFolder',
      // Only a visible, single-use hint action can invoke this internal command.
      'editor.activateQueryHint',
      // SQL Server only, available from a statement action and the Command Palette.
      'editor.describeOutputSchema',
      // Query Hints is an editor context submenu.
      'editor.inspectQueryHints', 'editor.showQueryHints', 'editor.previewQueryCte',
      'editor.traceQueryColumn', 'editor.inspectQueryTrace', 'editor.nextQueryTrace', 'editor.previousQueryTrace', 'editor.returnQueryTrace', 'editor.clearQueryTrace',
      'editor.toggleQueryHints', 'editor.setQueryHintMode', 'editor.hideQueryHint', 'editor.resetQueryHints', 'editor.configureQueryHint',
      'preferences.reloadThemes', 'preferences.setTheme', 'pane.dockLeft', 'pane.dockRight', 'pane.dockTop', 'pane.dockBottom', 'pane.tabWithExplorer', 'pane.tabWithEditor', 'pane.moveToNewWindow', 'pane.moveToMainWindow', 'pane.close', 'pane.closeEditor', 'explorer.newQuery', 'explorer.selectTopRows', 'explorer.rename', 'explorer.delete', 'explorer.properties', 'explorer.disable', 'explorer.enable', 'explorer.unlock', 'explorer.startJob', 'explorer.stopJob', 'explorer.startAgent', 'explorer.stopAgent', 'explorer.restartAgent', 'agent.refreshJobs', 'agent.refreshFleetJobs', 'agent.suspendJobs', 'agent.startJobs', 'agent.stopJobs', 'agent.enableJobs', 'agent.disableJobs', 'agent.scriptJob', 'agent.changeJobOwner', 'agent.attachJobSchedule', 'agent.changeJobCategory', 'explorer.changeJobCategory', 'explorer.setJobCategoryFilter', 'explorer.filterJobsByCategory', 'agent.openJob', 'agent.newJob', 'agentJob.save', 'agentJob.start', 'agentJob.startAtStep', 'agentJob.stop', 'agentJob.reload', 'agentJob.moveStepUp', 'agentJob.moveStepDown', 'agentJob.editStep', 'agentJob.startAtThisStep', 'agentJob.makeStartStep', 'agentJob.setStepAction', 'agentJob.pickStepOnSuccess', 'agentJob.pickStepOnFailure', 'agentJob.addStepAfter', 'agentJob.pickStepToAdd', 'agentJob.deleteStep', 'agent.viewHistory', 'agent.refreshHistory', 'agent.deleteHistory', 'agent.viewAgentLog', 'agent.recycleErrorLog', 'agent.newAlert', 'agent.newAlertOnAgent', 'agent.openAlert', 'agent.addRecommendedAlerts', 'agentAlert.save', 'agentAlert.reload', 'agent.newOperator', 'agent.newOperatorOnAgent', 'agent.newJobOnAgent', 'agent.openOperator', 'agent.operators', 'agentOperator.save', 'agentOperator.reload', 'agentOperator.sendTest', 'agentOperators.save', 'agentOperators.reload', 'explorer.restoreDatabase', 'explorer.tasks.restoreDatabase', 'explorer.restoreFiles', 'explorer.tasks.restoreFiles', 'explorer.newTable', 'explorer.newDatabase', 'explorer.newDatabaseOnDatabase', 'explorer.createCatalog', 'explorer.attachDatabase', 'explorer.takeOffline', 'explorer.bringOnline', 'explorer.detachDatabase', 'explorer.newLogin', 'explorer.newLoginOnSecurity', ...scriptCommandIds,
      'preferences.reloadThemes', 'preferences.setTheme', 'pane.dockLeft', 'pane.dockRight', 'pane.dockTop', 'pane.dockBottom', 'pane.tabWithExplorer', 'pane.tabWithEditor', 'pane.moveToNewWindow', 'pane.moveToMainWindow', 'pane.close', 'pane.closeEditor', 'explorer.newQuery', 'explorer.selectTopRows', 'explorer.rename', 'explorer.delete', 'explorer.properties', 'explorer.disable', 'explorer.enable', 'explorer.unlock', 'explorer.startJob', 'explorer.stopJob', 'explorer.startAgent', 'explorer.stopAgent', 'explorer.restartAgent', 'agent.refreshJobs', 'agent.refreshFleetJobs', 'agent.suspendJobs', 'agent.startJobs', 'agent.stopJobs', 'agent.enableJobs', 'agent.disableJobs', 'agent.scriptJob', 'agent.changeJobOwner', 'agent.attachJobSchedule', 'agent.changeJobCategory', 'explorer.changeJobCategory', 'explorer.setJobCategoryFilter', 'explorer.filterJobsByCategory', 'agent.openJob', 'agent.newJob', 'agentJob.save', 'agentJob.start', 'agentJob.startAtStep', 'agentJob.stop', 'agentJob.reload', 'agentJob.moveStepUp', 'agentJob.moveStepDown', 'agentJob.editStep', 'agentJob.startAtThisStep', 'agentJob.makeStartStep', 'agentJob.setStepAction', 'agentJob.pickStepOnSuccess', 'agentJob.pickStepOnFailure', 'agentJob.addStepAfter', 'agentJob.pickStepToAdd', 'agentJob.deleteStep', 'agent.newProxy', 'agent.newProxyOnAgent', 'agentProxy.save', 'agentProxy.reload', 'agent.newCredential', 'credential.save', 'credential.reload', 'agent.viewHistory', 'agent.refreshHistory', 'agent.deleteHistory', 'agent.viewAgentLog', 'agent.recycleErrorLog', 'agent.schedules', 'agent.newSchedule', 'agent.newJobOnAgent', 'agentSchedules.save', 'agentSchedules.refresh', 'agentSchedules.delete', 'agent.createJobLike', 'agent.overview', 'agent.refreshOverview', 'explorer.restoreDatabase', 'explorer.tasks.restoreDatabase', 'explorer.restoreFiles', 'explorer.tasks.restoreFiles', 'explorer.newTable', 'explorer.newDatabase', 'explorer.newDatabaseOnDatabase', 'explorer.createCatalog', 'explorer.attachDatabase', 'explorer.takeOffline', 'explorer.bringOnline', 'explorer.detachDatabase', 'explorer.newLogin', 'explorer.newLoginOnSecurity', ...scriptCommandIds,
      'explorer.scriptAs', 'explorer.modify', 'explorer.peek', 'explorer.openPeekTab', 'explorer.viewDependencies', 'peek.refresh', 'explorer.cancelScripting', 'explorer.copyName', 'search.revealHit', 'search.copyName', 'search.copySchemaName', 'search.copyQualifiedName', 'search.copyBracketedName', 'peek.copyProperties', 'plan.copyOperator', 'plan.copyProperties', 'plan.copyPropertyValues', 'output.copy', 'output.copyWithHeaders', 'output.selectAll', 'options.focusSearch', 'backend.restart',
      'connection.removeLost', 'connection.removeFromExplorer', 'connection.disconnectAndRemove', 'explorer.stop', 'explorer.collapseAll', 'explorer.filter', 'explorer.focusSearch', 'explorer.removeFilter', 'window.switchPane',
      'bigquery.starProjectPrompt', 'bigquery.starProject', 'bigquery.unstarProject', 'bigquery.removeSessionProject',
      'output.saveResultsAs', 'output.exportAllExcel', 'output.closeResults', 'output.copyColumnName', 'output.fitColumn', 'output.revealError', 'output.openValue', 'editor.toggleOvertype', 'file.openRecent', 'file.clearRecent', 'file.recoverUnsaved', 'editor.toggleLineNumbers',
      // Main runs AutoRecover's save as Windows ends the session; no menu shows it.
      'file.autoRecoverNow',
      // Toasts are reached from the palette, as in VS Code.
      'notifications.focus', 'notifications.clearAll',
      // Download Update is offered by the status bar and its toast while Automatically download updates is off.
      'help.downloadUpdate',
      'help.openDownloads',
      'help.openGuide',
      'help.openProject',
      'help.reportIssue',
      // About's License and Third-Party Notices buttons, and the palette.
      'help.viewLicense', 'help.viewThirdPartyNotices',
      // The table designer's menu and toolbar strip; its menubar menu is a follow-up.
      'tableDesigner.setPrimaryKey', 'tableDesigner.removePrimaryKey', 'tableDesigner.insertColumn', 'tableDesigner.deleteColumn', 'tableDesigner.generateChangeScript', 'tableDesigner.properties', 'tableDesigner.stop',
      // The SSIS Catalog's Properties on its tree nodes, and the properties documents' Refresh (their header and F5).
      'ssis.folderProperties', 'ssis.projectProperties', 'ssis.packageProperties', 'ssis.environmentProperties', 'ssis.refreshProperties', 'ssis.addReference', 'ssis.removeReference',
      'ssis.editVariableValue', 'ssis.editVariableProperty', 'ssis.deleteVariable',
      // SSISDB's Properties (its node's menu) and the Catalog Properties document's own verbs.
      'ssis.catalogProperties', 'ssisCatalogProperties.apply', 'ssisCatalogProperties.discard', 'ssisCatalogProperties.refresh', 'ssisCatalogProperties.stop',
      // The Database Properties document's header verbs.
      'databaseProperties.apply', 'databaseProperties.discard', 'databaseProperties.refresh', 'databaseProperties.stop',
      // The Table Properties document's header verbs.
      'tableProperties.apply', 'tableProperties.discard', 'tableProperties.refresh', 'tableProperties.stop',
      // The New Database document's header verbs.
      'newDatabase.ok', 'newDatabase.cancel', 'newDatabase.stop',
      // The Restore Database document's header verbs.
      'restoreDatabase.run', 'restoreDatabase.stop', 'restoreDatabase.refresh',
      // Go To Definition and Peek Definition: the query editor's menu and its keys, as in SSMS.
      'edit.goToDefinition', 'edit.peekDefinition', 'edit.openPeekTab',
      // The Activity Monitor's header verbs and keys; only opening it is in the menu bar.
      'activity.togglePause', 'activity.refresh', 'activity.setInterval', 'activity.setChartWindow', 'activity.toggleSplit', 'activity.nextPane', 'activity.previousPane', 'activity.sessionDetails', 'activity.killProcess', 'activity.openJob', 'activity.stopJob', 'activity.viewLivePlan', 'activity.viewCachedPlan', 'activity.close',
      // The SSISDB node's Active Operations and reports, a package's Executions and Last Execution, the Integration Services document's
      // list menu, header and history (Back, Forward); View has All Operations.
      'ssis.activeOperations', 'ssis.allExecutions', 'ssis.allValidations', 'ssis.stopOperation', 'ssis.refreshOperations', 'ssis.pauseOperations', 'ssis.copyOperations', 'ssis.copyOperationsWithHeaders', 'ssis.openExecution', 'ssis.openRunTab', 'ssis.openRunBeside', 'ssis.goBack', 'ssis.goForward', 'ssis.executePackage', 'ssis.runExecutePackage', 'ssis.stopExecutePackage', 'ssis.refreshExecutePackage', 'ssis.packageExecutions', 'ssis.lastRun', 'ssis.currentExecution',
      // Search Objects' header and status bar verbs; Search Objects… itself is in View.
      'explorer.rebuildIndex', 'explorer.stopIndexing', 'explorer.clearSavedIndexes',
      // Object Explorer's Group by Schema: its toolbar button and the palette.
      'explorer.groupBySchema',
      // Reordering servers: the server's menu, Alt+Up/Down in the tree, dragging and the palette.
      'explorer.moveServerUp', 'explorer.moveServerDown',
      // BigQuery's Preview Rows and Properties: Object Explorer's menu on its tables and views, and the palette.
      'explorer.previewRows', 'explorer.bigQueryProperties',
      // BigQuery Job History: Object Explorer's menu on a BigQuery server and its billing project, the palette, a Messages job id,
      // and the document's own grid menu, header and keys.
      'bigquery.jobHistory', 'bigquery.openJobResults', 'bigquery.reattachJob', 'bigquery.openJobSql', 'bigquery.rerunJob', 'bigquery.cancelJob', 'bigquery.copyJobId', 'bigquery.copyJobLink',
      'bigquery.jobDetails', 'bigquery.refreshJobs', 'bigquery.pauseJobs',
      // Focusing editor groups: keys in editor text and the palette.
      'editor.focusNextGroup', 'editor.focusPreviousGroup',
      // Tab stack height and OS query popout windows: the query tab menu and palette.
      'editor.increaseTabRows', 'editor.decreaseTabRows', 'editor.moveToNewWindow', 'editor.moveToMainWindow',
      // The results toolbar's White space choices, also in the grid's menu.
      'output.showSpaces', 'output.showAllWhitespace',
      // Sorting a grid: its menu and its headers' sort buttons; Sort text by is the results toolbar's and the palette's.
      'output.sortAscending', 'output.sortDescending', 'output.thenSortAscending', 'output.thenSortDescending', 'output.clearSort', 'output.sortTextByChars', 'output.sortTextByBytes',
      // The grid menu's Filter submenu.
      'output.filterColumnValues', 'output.filterSelection', 'output.excludeSelection', 'output.filterBetween', 'output.excludeNulls', 'output.filterDuplicates', 'output.filterDuplicateRows', 'output.keepSelectedRows', 'output.clearFilters',
      // The grid menu's Highlight submenu and its key.
      'output.highlightRows', 'output.highlightYellow', 'output.highlightGreen', 'output.highlightBlue', 'output.highlightPurple', 'output.highlightRed', 'output.clearHighlight', 'output.clearAllHighlights',
      // Search in results: the results toolbar's search box, its keys in a grid, and the palette.
      'output.find', 'output.findNext', 'output.findPrevious',
      // The results toolbar's Cell Preview Panel, Column Profile and Row Size toggles, also in the grid's menu.
      'output.copyRaw', 'output.copyAsQuotedTsv', 'output.copyAsCsv', 'output.copyAsJson', 'output.copyAsSqlIn', 'output.copyAsSqlInDistinct', 'output.copyAsSqlInsert', 'output.copyAsMarkdown',
      'output.previewCell', 'output.toggleCellPreview', 'output.closeCellPreview', 'output.toggleCellPreviewLeft', 'output.moveCellPreviewLeft', 'output.moveCellPreviewRight',
      'output.toggleColumnProfile', 'output.toggleRowSize', 'output.compareWithPrevious', 'output.compareWithPreviousExact', 'output.compare', 'output.pinBaseline', 'output.pivot', 'output.closeResult',
      // The column profile's Selected Columns Only button, also in the results toolbar's ⋯ menu.
      'output.toggleProfileSelectedColumns',
      // The column profile's side: its head's Move button and right-click menu, the results toolbar's ⋯ menu and the palette.
      'output.toggleProfileLeft', 'output.moveProfileLeft', 'output.moveProfileRight', 'output.closeColumnProfile',
      // An out-of-date Pivot's caption offers Update, also in the grid's menu.
      'output.updatePivot',
      // The grid menu's Transpose submenu, also the results toolbar's Transposed and Headers.
      'output.transpose', 'output.transposeSelectedRows', 'output.transposeWithHeaders', 'output.transposeChooseHeaders',
      // A BigQuery tab's Session chip and Dataset override in the query bar, also the palette.
      'query.toggleBigQuerySessionMode', 'query.resetBigQuerySessionDefaults',
      // A windowed BigQuery result's strip offers Load into Memory and Load Sample…, also in the results toolbar's ⋯ menu.
      'output.loadIntoMemory', 'output.loadSample',
      // Grid column pinning and visibility picker: toolbar Columns button, grid context menu Columns submenu, More results tools, and palette.
      'output.columnPicker', 'output.pinColumn', 'output.pinColumnsUpToHere', 'output.unpinAllColumns', 'output.hideColumn', 'output.showAllColumns',
      // A comparison's toolbar controls, also in the results toolbar's More results tools.
      'output.compareMatch', 'output.compareChangesOnly', 'output.compareOneRow', 'output.compareExactText', 'output.compareSwapSides', 'output.compareGoToOld', 'output.compareGoToNew',
      // Moving between a comparison's differences: keys, its toolbar, the grid's menu, More results tools and the palette.
      'output.compareNextDifference', 'output.comparePreviousDifference', 'output.compareGoToPossibleMatch',
      // Stepping through the results' tabs: keys, the tabs' own arrow keys and the palette; Window › Go to Result… lists them.
      'output.nextResult', 'output.previousResult', 'output.nextResultView', 'output.previousResultView',
      'explorer.newMultiServerQuery', 'explorer.newCrossEngineQuery', 'explorer.refreshSelected', 'explorer.clearMultiSelect', 'explorer.disconnectSelected', 'explorer.selectAllSqlServers', 'explorer.selectAllBigQueryProjects', 'explorer.toggleMultiSelect', 'explorer.compareWith',
      'explorer.pinObject', 'explorer.unpinObject', 'explorer.clearPinnedObjects', 'explorer.groupConnectionsByFolder', 'explorer.connectFolder', 'explorer.disconnectFolder',
      // Line and multi-cursor commands available from the F1 command palette (and Shortcuts) without crowding Edit › Advanced.
      'edit.deleteLines', 'edit.duplicateSelection', 'edit.insertLineAbove', 'edit.insertLineBelow', 'edit.joinLines', 'edit.sortLinesAscending', 'edit.sortLinesDescending', 'edit.removeDuplicateLines', 'edit.trimTrailingWhitespace', 'edit.moveSelectionToNextMatch', 'edit.addCursorAbove', 'edit.addCursorBelow', 'edit.addCursorsToLineEnds',
      // Browser tab keys and the palette: Go to Result 1 to 8 and the last, the same for query tabs and object inspector sections.
      'output.goToResult1', 'output.goToResult2', 'output.goToResult3', 'output.goToResult4', 'output.goToResult5', 'output.goToResult6', 'output.goToResult7', 'output.goToResult8', 'output.goToLastResult',
      'document.goToQuery1', 'document.goToQuery2', 'document.goToQuery3', 'document.goToQuery4', 'document.goToQuery5', 'document.goToQuery6', 'document.goToQuery7', 'document.goToQuery8', 'document.goToLastQuery',
      'inspector.goToTab1', 'inspector.goToTab2', 'inspector.goToTab3', 'inspector.goToTab4', 'inspector.goToTab5', 'inspector.goToTab6', 'inspector.goToTab7', 'inspector.goToTab8', 'inspector.goToLastTab',
      'workspace.toggle',
      'ssisStudio.openOverview', 'ssisStudio.openFavoriteItem', 'ssisStudio.setSolutionAppearance', 'ssisStudio.addSolutionFavorite', 'ssisStudio.removeSolutionFavorite', 'ssisStudio.openFavoriteSolution', 'ssisStudio.buildDeploy',
      'ssisStudio.loadProject', 'ssisStudio.unloadProject', 'ssisStudio.unlockProject', 'ssisStudio.setStartupProject', 'ssisStudio.trustFolder', 'ssisStudio.revokeTrust',
      'ssisStudio.newPackage', 'ssisStudio.addExistingPackage', 'ssisStudio.importSsisdb', 'ssisStudio.refreshProject', 'ssisStudio.expandFolder', 'ssisStudio.collapseFolder', 'ssisStudio.newConnectionManager', 'ssisStudio.openConnectionManagers', 'ssisStudio.openPackage', 'ssisStudio.openPackageVariables', 'ssisStudio.stopPackage', 'ssisStudio.renamePackage', 'ssisStudio.duplicatePackage', 'ssisStudio.deletePackage', 'ssisStudio.setEntryPointPackage', 'ssisStudio.editConnectionManager', 'ssisStudio.testConnectionManager', 'ssisStudio.openConnectionInSqlWorkbench', 'ssisStudio.deleteConnectionManager', 'ssisStudio.openScript', 'ssisStudio.insertBlueprint', 'ssisStudio.deleteBlueprint', 'ssisStudio.openProjectParams', 'ssisStudio.openProperties',
      'ssisCanvas.undo', 'ssisCanvas.redo', 'ssisCanvas.save', 'ssisCanvas.delete', 'ssisCanvas.selectAll', 'ssisCanvas.zoomFit', 'ssisCanvas.zoomIn', 'ssisCanvas.zoomOut', 'ssisCanvas.resetZoom', 'ssisCanvas.runPackage', 'ssisCanvas.stopExecution', 'ssisCanvas.nudgeUp', 'ssisCanvas.nudgeDown', 'ssisCanvas.nudgeLeft', 'ssisCanvas.nudgeRight', 'ssisCanvas.nudgeUpLarge', 'ssisCanvas.nudgeDownLarge', 'ssisCanvas.nudgeLeftLarge', 'ssisCanvas.nudgeRightLarge', 'ssisCanvas.selectNext', 'ssisCanvas.selectPrevious', 'ssisCanvas.rename', 'ssisCanvas.disable', 'ssisCanvas.enable', 'ssisCanvas.collapseContainer', 'ssisCanvas.expandContainer', 'ssisCanvas.openEventHandlers', 'ssisCanvas.autoLayout', 'ssisCanvas.constraintSuccess', 'ssisCanvas.constraintFailure', 'ssisCanvas.constraintCompletion', 'ssisCanvas.constraintLogicalOr', 'ssisCanvas.constraintLogicalAnd', 'ssisCanvas.editScript', 'ssisCanvas.edit', 'ssisCanvas.openWinFormsEditor', 'ssisCanvas.openProperties', 'ssisCanvas.saveAsBlueprint', 'ssisCanvas.insertBlueprint', 'ssisCanvas.detachScriptToLocalCopy', 'ssisCanvas.linkSharedScript', 'ssisCanvas.promoteScriptToShared', 'ssisCanvas.attachDataViewer',
      'ssis.findInSolution', 'ssis.findAllReferences', 'ssisDataViewer.find', 'ssisStudio.compareGitDiff', 'ssisStudio.checkBlueprintUpdates',
      'pane.tabWithSolutionExplorer', 'pane.tabWithSsisEditor', 'pane.closeSsisEditor', 'pane.tabWithVariables', 'pane.tabWithSearch', 'pane.tabWithProperties', 'pane.tabWithColumnLineage',
      'ssis.newFolder', 'ssis.newEnvironment', 'ssis.cloneEnvironment', 'ssis.editParameterBinding', 'ssis.compareExecutions',
      'query.commitTransaction', 'query.rollbackTransaction', 'bigquery.openParameters', 'bigquery.resetTodaySpend', 'agent.manageSuspendSnapshots', 'agent.compareJob', 'agent.copyJobToServer',
      'server.viewErrorLog', 'server.recycleErrorLog', 'queryStore.open', 'deadlocks.openFile',
      // Context-only BigQuery actions (Job History row, Object Explorer table, and active result grid) stay out of the macOS menubar.
      'bigquery.viewJobPlan', 'explorer.bigQueryTimeTravelQuery', 'explorer.bigQueryTimeTravelClone', 'bigquery.saveResultsToTable']
    expect(menuCommandIds).toEqual(commandIds.filter(id => ![...roles, ...unplaced].includes(id)))
    // Query › Connection is a native submenu too.
    for (const id of ['preferences.colorTheme', 'connection.connect', 'query.disconnect', 'query.disconnectAll', 'query.changeConnection', 'file.closeAll', 'view.toggleResultsPane'] as const) expect(menuCommandIds).toContain(id)
    for (const id of commandIds) {
      const placed = commandDescriptor(id).menus?.some(placement => nativeMenuIds.includes(placement.menu)) ?? false
      expect(menuCommandIds.includes(id), id).toBe(placed && !commandDescriptor(id).role)
    }
    expect(toggleCommandIds).toEqual(['view.toggleResultsPane', 'query.includeActualPlan', 'query.includeLivePlan', 'query.includeClientStatistics', 'query.askBeforeCostlyQueries', 'workspace.switchSql', 'workspace.switchSsis', 'explorer.groupBySchema', 'explorer.groupConnectionsByFolder', 'ssis.pauseOperations', 'bigquery.pauseJobs', 'editor.toggleWordWrap', 'editor.toggleOvertype', 'editor.toggleWhitespace', 'editor.toggleLineNumbers', 'activity.togglePause', 'activity.toggleSplit', 'output.showSpaces', 'output.showAllWhitespace', 'output.sortTextByChars', 'output.sortTextByBytes', 'output.transpose', 'output.compareChangesOnly', 'output.compareOneRow', 'output.compareExactText', 'output.toggleCellPreview', 'output.toggleCellPreviewLeft', 'output.toggleColumnProfile', 'output.toggleProfileSelectedColumns', 'output.toggleProfileLeft', 'output.toggleResultsTabs', 'output.toggleRowSize', 'window.togglePanelTabs', 'ssisWindow.solutionExplorer', 'ssisWindow.variables', 'ssisWindow.search', 'ssisWindow.properties', 'ssisWindow.columnLineage', 'ssisCanvas.constraintSuccess', 'ssisCanvas.constraintFailure', 'ssisCanvas.constraintCompletion'])
    // Main checks only toggles the schema names.
    expect(menuStateSchema.safeParse({ disabled: [], checked: ['editor.toggleWhitespace', 'editor.toggleLineNumbers'] }).success).toBe(true)
  })
  it('accepts unique catalogue ids only', () => {
    expect(menuStateSchema.parse({ disabled: ['file.save', 'query.cancel'], checked: ['editor.toggleWordWrap'] })).toEqual({ disabled: ['file.save', 'query.cancel'], checked: ['editor.toggleWordWrap'] })
    expect(menuStateSchema.safeParse({ disabled: [...menuCommandIds], checked: [] }).success).toBe(true)
    for (const value of [
      { disabled: ['file.nope'], checked: [] }, { disabled: ['window.close'], checked: [] }, { disabled: ['__proto__'], checked: [] }, { disabled: [], checked: ['file.new'] },
      { disabled: ['file.save', 'file.save'], checked: [] }, { disabled: [...menuCommandIds, 'file.new'], checked: [] }, { disabled: [], checked: [], extra: true },
      { disabled: [], checked: ['editor.toggleWordWrap', 'editor.toggleWordWrap'] }, { disabled: ['explorer.refresh'], checked: [] },
      { disabled: [] }, { checked: [] }, { disabled: 'file.save', checked: [] }, { disabled: [1], checked: [] }, null, [], 'file.save'
    ]) expect(menuStateSchema.safeParse(value).success, JSON.stringify(value)).toBe(false)
  })
})

/** A native menu shaped like Electron's: items with ids, enabled and checked flags, and submenus. */
function fakeMenu(): MenuLike & { all: MenuItemLike[] } {
  const entry = (id: string, submenu?: MenuLike): MenuItemLike => ({ id, enabled: true, checked: false, ...(submenu ? { submenu } : {}) })
  const theme = { items: [entry('theme.mode.dark'), entry('theme.reload')] }
  const items = [
    entry('menu.file', { items: [entry('file.new'), entry('file.save'), entry('')] }),
    entry('menu.view', { items: [entry('layout.save'), entry('editor.toggleWordWrap'), entry('view.theme', theme)] }),
    entry('menu.window', { items: [entry('layout.save@window'), entry('query.cancel')] })
  ]
  const all = flattenLike(items)
  return { items, all }
}
const flattenLike = (items: readonly MenuItemLike[]): MenuItemLike[] => items.flatMap(entry => [entry, ...entry.submenu ? flattenLike(entry.submenu.items) : []])
const states = (menu: { all: MenuItemLike[] }) => Object.fromEntries(menu.all.filter(entry => entry.id).map(entry => [entry.id, [entry.enabled, entry.checked]]))

describe('native menu bridge', () => {
  it('indexes command items, including duplicates and submenus', () => {
    const index = indexCommandItems(fakeMenu())
    expect([...index.keys()].sort()).toEqual(['editor.toggleWordWrap', 'file.new', 'file.save', 'layout.save', 'query.cancel'])
    expect(index.get('layout.save')!.map(entry => entry.id)).toEqual(['layout.save', 'layout.save@window'])
  })
  it('applies state in place and enables everything without one', () => {
    const menu = fakeMenu(), index = indexCommandItems(menu)
    applyMenuState(index, { disabled: ['file.save', 'layout.save'], checked: ['editor.toggleWordWrap'] })
    expect(states(menu)).toMatchObject({ 'file.new': [true, false], 'file.save': [false, false], 'layout.save': [false, false], 'layout.save@window': [false, false], 'editor.toggleWordWrap': [true, true], 'theme.mode.dark': [true, false] })
    applyMenuState(index, null)
    expect(menu.all.every(entry => entry.enabled && !entry.checked)).toBe(true)
  })
  it('validates renderer state, re-applies it after a rebuild, and resets', () => {
    let built = fakeMenu()
    const install = vi.fn()
    const bridge = new NativeMenuBridge({ build: () => (built = fakeMenu()), install })
    bridge.rebuild()
    expect(install).toHaveBeenCalledWith(built)
    expect(bridge.applyState({ disabled: ['query.cancel'], checked: ['editor.toggleWordWrap'] })).toBe(true)
    expect(states(built)).toMatchObject({ 'query.cancel': [false, false], 'editor.toggleWordWrap': [true, true] })
    expect(bridge.isChecked('editor.toggleWordWrap')).toBe(true)
    expect(bridge.applyState({ disabled: ['query.cancel'], checked: [], extra: 1 })).toBe(false)
    expect(bridge.applyState({ disabled: ['not.a.command'], checked: [] })).toBe(false)
    expect(bridge.isChecked('editor.toggleWordWrap')).toBe(true)
    const before = built
    bridge.rebuild()
    expect(built).not.toBe(before)
    expect(states(built)).toMatchObject({ 'query.cancel': [false, false], 'editor.toggleWordWrap': [true, true], 'file.new': [true, false] })
    bridge.reset()
    expect(built.all.every(entry => entry.enabled && !entry.checked)).toBe(true)
    expect(bridge.isChecked('editor.toggleWordWrap')).toBe(false)
  })
})
