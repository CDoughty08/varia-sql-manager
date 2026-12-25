import { describe, expect, expectTypeOf, it } from 'vitest'
import { actsOnTab, commandAllowsWorkspace, commandCatalog, commandDescriptor, commandIds, isCommandId, paletteLabel, type CommandId } from '../src/shared/commands/catalog'
import { workspaceIds } from '../src/shared/workspace'
import { findConflicts, focusSamples } from '../src/shared/commands/conflicts'
import { contextKeyNames, contextKeys, contextKeyValues, contextRecord, isContextKey, keysOfScope, targetKeyMenu, whenProblems, type ContextKey, type ContextKeys } from '../src/shared/commands/context-keys'
import { defaultRules, platforms, resolveKeybinding, specForPlatform, type Platform, type ResolvedRule } from '../src/shared/commands/keybindings'
import { assignMnemonics, buildMenuModel, contextMenuIds, maxSubmenuDepth, menubarIds, menuIds, menuRoots, menuTitle, mnemonicIndex, submenuIds, submenus, type MenuId } from '../src/shared/commands/menus'
import { evaluateWhen, parseWhen, referencedKeys } from '../src/shared/commands/when'
import { actionContextValues, actionMenuState, actionStatuses } from '../src/shared/actions/catalog'
import { ssisVerbContextKey, ssisVerbContextValues, ssisVerbMenuState, ssisVerbs } from '../src/shared/ssis/catalog'
import { themeMenuModel } from '../src/shared/theme/menu'
import type { KeybindingSpec } from '../src/shared/commands/catalog'
import { isIconId } from '../src/shared/icons'
import type { CommandId as RendererCommandId } from '../src/renderer/src/core/types'
import { workbenchFixture } from './fixtures/workbench'
import { folderIds, kindSpecs, nodeKinds, nodeStatuses, serverEngines } from '../src/shared/explorer/catalog'
import { isDependencyKind } from '../src/shared/explorer/dependencies'
import { noExplorerContext } from '../src/renderer/src/explorer/ExplorerService'
import { scriptAsTitleKeys, scriptCommandIds, scriptVerbContextKey, scriptVerbs } from '../src/shared/scripting/catalog'

const rule = (command: CommandId, spec: KeybindingSpec, platform: Platform = 'win32') => resolveKeybinding(command, spec, platform)!
const kinds = (rules: ResolvedRule[], platform: Platform = 'win32') => findConflicts(rules, platform).map(conflict => [conflict.kind, conflict.chord, ...conflict.commands])

/**
 * Object Explorer's selection keys for each kind of node its menu can open on, as ExplorerService publishes them: every
 * subtype, with no status and each status the kind's actions change with, on each kind of server.
 */
const explorerSelections: Partial<ContextKeys>[] = [
  ...nodeKinds.flatMap(kind => [undefined, ...kindSpecs[kind].subtypes ?? []].flatMap(subtype => [undefined, ...actionStatuses(kind)].flatMap(status => serverEngines.map((engine): Partial<ContextKeys> => ({
    // An object node's menu has no folder (src/renderer/src/menus/targets.ts), so a folder's items never show on it.
    ...noExplorerContext, explorerNode: kind, explorerFolder: '', explorerFolderFilterable: false, explorerFolderFiltered: false, explorerFolderInsertable: false, explorerHasSelection: true, explorerSelectionKind: kind, explorerNodeStatus: status ?? '', explorerSelectionStatus: status ?? '',
    explorerNodePinnable: kind !== 'server', explorerPinnedFolder: false, explorerConnectionFolder: false,
    explorerServerEngine: engine, explorerSelectionServerEngine: engine, explorerNodeDependencies: isDependencyKind(kind), explorerSelectionDependencies: isDependencyKind(kind), ...actionContextValues(actionMenuState({ kind, subtype, status, engine })), ...ssisVerbContextValues(ssisVerbMenuState(kind))
  }))))),
  ...serverEngines.map((engine): Partial<ContextKeys> => ({ ...noExplorerContext, explorerNode: 'folder', explorerHasSelection: true, explorerSelectionKind: 'folder', explorerNodePinnable: false, explorerNodePinned: false, explorerPinnedFolder: false, explorerConnectionFolder: false, explorerNodePeekable: false, explorerNodeDependencies: false, explorerServerEngine: engine, explorerSelectionServerEngine: engine })),
  { ...noExplorerContext, explorerNode: 'folder', explorerFolder: '', explorerFolderFilterable: false, explorerFolderFiltered: false, explorerFolderInsertable: false, explorerNodePeekable: false, explorerNodeDependencies: false, explorerHasSelection: true, explorerSelectionKind: 'folder', explorerNodePinnable: false, explorerNodePinned: false, explorerPinnedFolder: true, explorerConnectionFolder: false },
  { ...noExplorerContext, explorerNode: 'folder', explorerFolder: '', explorerFolderFilterable: false, explorerFolderFiltered: false, explorerFolderInsertable: false, explorerNodePeekable: false, explorerNodeDependencies: false, explorerHasSelection: true, explorerSelectionKind: 'folder', explorerNodePinnable: false, explorerNodePinned: false, explorerPinnedFolder: false, explorerConnectionFolder: true },
  { ...noExplorerContext, explorerNode: 'background', explorerNodePinnable: false, explorerNodePinned: false, explorerPinnedFolder: false, explorerConnectionFolder: false }
]
const explorerSelectionRecords = explorerSelections.map(selection => ({ selection, record: contextRecord('win32', selection) }))
const defaultSelectionRecords = [{ selection: {} as Partial<ContextKeys>, record: contextRecord('win32') }]
const parsedWhenCache = new Map<string, { ast: ReturnType<typeof parseWhen>; keys: readonly string[] }>()
function cachedWhen(clause: string) {
  let entry = parsedWhenCache.get(clause)
  if (!entry) {
    const ast = parseWhen(clause)
    entry = { ast, keys: referencedKeys(ast) }
    parsedWhenCache.set(clause, entry)
  }
  return entry
}
/**
 * Menu items left without an access key. The result grid's menu shows more items than its titles have letters (none has
 * k, q or x), so Pivot goes without; every other item keeps the key users know. More results tools has used every letter of Column Profile: Dock on Left, and Edit › Advanced has used all 15 distinct letters appearing in Format Statement at Caret and Format With Profile… while keeping every existing item's key, so those go without too.
 */
const keylessItems: Partial<Record<MenuId, readonly string[]>> = { window: ['Toggle Output Position'], 'documentTab.context': ['Pin Tab'], 'editor.context': ['Format Document'], 'edit.advanced': ['Format Statement at Caret', 'Format With Profile…'], 'output.context': ['View Live Plan', 'View Cached Plan', 'Go to Previous Difference', 'Go to Possible Match', 'Preview Cell', 'Export All Results to Excel…', 'Pivot'], 'output.tools': ['Choose Columns…', 'Pin as Baseline…', 'Go to Next Difference', 'Go to Previous Difference', 'Cell Preview Panel', 'Column Profile: Dock on Left', 'Export All Results to Excel…'], 'explorer.tools': ['Reconnect All'] }
/** Whether two placements' `when` clauses can both hold: for Object Explorer's menu, on some node, with any other keys. */
function showTogether(menu: MenuId, ...clauses: (string | undefined)[]): boolean {
  const entries = clauses.flatMap(clause => clause === undefined ? [] : [cachedWhen(clause)])
  if (entries.length === 0) return true
  const asts = entries.map(entry => entry.ast)
  const allKeys = [...new Set(entries.flatMap(entry => entry.keys))] as ContextKey[]
  // Object Explorer's submenus (New, Tasks, Script … as) open on the same node as its menu.
  const selections = menuRoots(menu).includes('explorer.context') ? explorerSelectionRecords : defaultSelectionRecords
  let scratch: Record<string, boolean | string> | undefined
  for (const { selection, record } of selections) {
    const free = allKeys.filter(key => !Object.hasOwn(selection, key))
    if (free.length > 12) throw new Error(`${menu}: too many keys to enumerate (${free.join(', ')})`)
    if (free.length === 0) {
      if (asts.every(ast => evaluateWhen(ast, record))) return true
      continue
    }
    const domain = free.map(key => contextKeyValues(key))
    scratch ??= Object.create(null) as Record<string, boolean | string>
    // The two clauses only read these keys. Copying the whole context for every possible Explorer node
    // can time out on a busy runner. Reset all referenced values before enumerating this node's free keys.
    for (const key of allKeys) scratch[key] = record[key]
    const search = (index: number): boolean => {
      if (index === free.length) return asts.every(ast => evaluateWhen(ast, scratch!))
      const key = free[index]
      for (const value of domain[index]) {
        scratch![key] = value
        if (search(index + 1)) return true
      }
      return false
    }
    if (search(0)) return true
  }
  return false
}

/** The results grid's menu, with its submenus. */
const gridMenus = menuIds.filter(menu => menuRoots(menu).includes('output.context'))

describe('command catalogue', () => {
  it('lets keys on a focused tab name it only to the query tab menu’s commands', () => {
    // Close, Rename and the moves act on the focused tab, as its menu would; Execute and the rest follow the shown query.
    for (const id of ['file.close', 'file.save', 'document.rename', 'editor.splitRight', 'editor.increaseTabRows', 'editor.decreaseTabRows'] as const) expect(actsOnTab(id)).toBe(true)
    for (const id of ['query.execute', 'file.new'] as const) expect(actsOnTab(id)).toBe(false)
  })
  it('is the renderer\'s command id type', () => {
    expectTypeOf<CommandId>().toEqualTypeOf<RendererCommandId>()
    // Includes generated Script As commands and internal lifecycle commands.
    expect(commandIds).toHaveLength(705)
    expect(commandIds.filter(id => id.startsWith('explorer.script') && id.includes('To'))).toEqual([...scriptCommandIds])
  })
  it('has a handler for every command once all contributions have run', () => {
    const fixture = workbenchFixture()
    try { expect(commandIds.filter(id => !fixture.commands.has(id))).toEqual([]) }
    finally { fixture.dispose() }
  })
  it('uses dotted camelCase ids outside the theme menu namespace', () => {
    for (const id of commandIds) {
      // A place number may end the last part, as Go to Result 1 to 8 do (output.goToResult1).
      expect(id, id).toMatch(/^[a-z][A-Za-z]*(\.[a-z][A-Za-z]*)*\.[a-z][A-Za-z]*\d?$/)
      // PR1's theme.mode.*, theme.dark.*, theme.light.*, theme.create, theme.openFolder, and theme.reload are themeMenuModel's item ids.
      expect(id.startsWith('theme.'), id).toBe(false)
    }
  })
  it('has titles without mnemonics or stray whitespace, and distinct palette labels', () => {
    const labels = commandIds.filter(id => commandDescriptor(id).palette !== false).map(paletteLabel)
    expect(new Set(labels).size).toBe(labels.length)
    for (const id of submenuIds) expect(submenus[id].title, id).toMatch(/^[^\s&](.*[^\s&])?$/)
    for (const id of commandIds) {
      const command = commandDescriptor(id)
      for (const title of [command.title, ...Object.values(command.platformTitles ?? {}), ...(command.menus ?? []).flatMap(placement => placement.title ?? [])]) {
        expect(title, id).toMatch(/^\S(.*\S)?$/)
        expect(title.includes('&'), id).toBe(false)
      }
      for (const keyword of command.keywords ?? []) expect(keyword, id).toMatch(/^[a-z]+$/)
    }
    expect(paletteLabel('file.new')).toBe('File: New Query')
    expect(paletteLabel('window.close')).toBe('Close Window')
  })
  it('accepts only its own ids', () => {
    expect(isCommandId('file.new')).toBe(true)
    for (const value of ['__proto__', 'toString', 'constructor', 'file.New', 'theme.mode.dark', '', 1, null, undefined, {}]) expect(isCommandId(value), String(value)).toBe(false)
  })
  it('gives both split commands an icon, and the window layout commands none, in the Window menu', () => {
    const icon = (id: CommandId) => commandDescriptor(id).icon
    expect([icon('editor.splitRight'), icon('editor.splitDown')]).toEqual(['split-horizontal', 'split-vertical'])
    expect([icon('layout.save'), icon('layout.load'), icon('layout.reset')]).toEqual([undefined, undefined, undefined])
    // Moving a window back in is not drawn as opening one.
    expect(icon('editor.moveToMainWindow')).not.toBe(icon('editor.moveToNewWindow'))
  })
  it('keeps the check mark in a menu for what is switched on, and gives paired commands an icon each', () => {
    // A menu draws the check mark of an on item where it draws a plain command's own icon.
    const plain = commandIds.filter(id => { const command = commandDescriptor(id); return command.icon === 'check' && command.toggled === undefined && command.menus?.length })
    expect(plain).toEqual([])
    for (const id of ['query.parse', 'query.commitTransaction', 'edit.cut', 'edit.copy', 'edit.paste'] as const) expect([undefined, 'check'], id).not.toContain(commandDescriptor(id).icon)
  })
  it('gives a command one name in the grid menu and in More results tools', () => {
    const names = (...menus: MenuId[]) => new Map(commandIds.flatMap(id => (commandDescriptor(id).menus ?? []).filter(placement => menus.includes(placement.menu)).map(placement => [id, placement.title ?? commandDescriptor(id).title] as const)))
    const grid = names(...gridMenus), tools = names('output.tools'), shared = [...grid.keys()].filter(id => tools.has(id))
    expect(shared.length).toBeGreaterThan(8)
    expect(shared.filter(id => grid.get(id) !== tools.get(id))).toEqual([])
    // Preview Cell acts on a cell; the switch beside it says that it is a panel.
    expect([grid.get('output.previewCell'), grid.get('output.toggleCellPreview')]).toEqual(['Preview Cell', 'Cell Preview Panel'])
  })
  it('leaves out of a column header\'s menu only what More results tools, a cell or a Pivot\'s caption offers', () => {
    const hidden = commandIds.filter(id => (commandDescriptor(id).menus ?? []).some(placement => gridMenus.includes(placement.menu) && placement.when?.includes('!outputGridHeader')))
    expect(hidden.length).toBeGreaterThan(8)
    expect(hidden.filter(id => !(commandDescriptor(id).menus ?? []).some(placement => placement.menu === 'output.tools'))).toEqual(['output.updatePivot', 'output.previewCell'])
  })
  it('names icons of the registry', () => {
    // tests/icons.test.ts checks the registry against the bundled codicon font.
    expect(commandIds.filter(id => commandDescriptor(id).icon !== undefined && !isIconId(commandDescriptor(id).icon))).toEqual([])
  })
  it('lets exactly window close, the text-editing commands, the context-menu key, main’s AutoRecover save and the Options search run behind a modal', () => {
    // Text fields in dialogs keep Undo, Redo, the clipboard, and their context menu. A Windows session end saves AutoRecover's copies whatever is open.
    // The Options dialog's Ctrl+E (⌘E) focuses its search box.
    expect(commandIds.filter(id => commandDescriptor(id).allowInModal)).toEqual(['file.autoRecoverNow', 'window.close', 'edit.undo', 'edit.redo', 'edit.cut', 'edit.copy', 'edit.paste', 'edit.delete', 'edit.selectAll',
      'workbench.showContextMenu', 'options.focusSearch'])
    for (const platform of platforms) for (const rule of defaultRules(platform).filter(rule => rule.modal)) expect(commandDescriptor(rule.command).allowInModal, rule.command).toBe(true)
    expect(defaultRules('win32').filter(rule => rule.modal).map(rule => rule.chords.join(' '))).toEqual(['shift+f10', 'contextmenu', 'ctrl+e'])
    expect(defaultRules('darwin').filter(rule => rule.modal).map(rule => rule.chords.join(' '))).toEqual(['shift+f10', 'meta+e'])
  })
  it('gives role-backed commands only native keys, and platform titles without access keys', () => {
    for (const id of commandIds) if (commandDescriptor(id).role) for (const spec of commandDescriptor(id).keybindings ?? []) expect(spec.native, id).toBe(true)
    expect(commandIds.filter(id => commandDescriptor(id).role)).toEqual(['window.close', 'edit.cut', 'edit.copy', 'edit.paste', 'edit.delete', 'edit.selectAll',
      'view.zoomIn', 'view.zoomOut', 'view.resetZoom', 'view.toggleFullScreen', 'developer.toggleDevTools'])
    for (const id of commandIds) for (const title of Object.values(commandDescriptor(id).platformTitles ?? {})) expect(title.includes('&'), id).toBe(false)
    expect(commandDescriptor('window.close').platformTitles).toEqual({ win32: 'Exit', linux: 'Quit' })
    // Ctrl+R and ⌘R toggle the results pane, as in SSMS; reloading the window has no key.
    expect(commandDescriptor('developer.reloadWindow').keybindings).toBeUndefined()
    expect(commandDescriptor('view.toggleResultsPane').keybindings).toEqual([{ key: 'mod+r' }])
  })
  it('uses only declared context keys, with state and static keys for enablement', () => {
    for (const id of commandIds) {
      const command = commandDescriptor(id)
      for (const source of [command.precondition, command.toggled]) if (source !== undefined) expect(whenProblems(source, ['static', 'state']), id).toEqual([])
      for (const spec of command.keybindings ?? []) if (spec.when !== undefined) expect(whenProblems(spec.when, ['static', 'state', 'focus']), id).toEqual([])
      if (command.unavailableHint) expect(command.precondition, `${id} has a hint but is always available`).toBeDefined()
    }
  })
  it('limits placement conditions to context menus, and target keys to their own menu', () => {
    const placements = [
      ...commandIds.flatMap(id => (commandDescriptor(id).menus ?? []).map(placement => ({ name: `${id} in ${placement.menu}`, ...placement }))),
      ...submenuIds.flatMap(id => submenus[id].placements.map(placement => ({ name: `submenu ${id} in ${placement.menu}`, ...placement })))
    ]
    for (const { name, menu, when } of placements) {
      const roots = menuRoots(menu)
      // Native menus (the menubar and its submenus) cannot evaluate a condition, so only context-menu trees have them.
      if (roots.some(root => menubarIds.includes(root as never))) { expect(when, name).toBeUndefined(); continue }
      if (when === undefined) continue
      expect(whenProblems(when, ['static', 'state', 'target']), name).toEqual([])
      for (const key of referencedKeys(parseWhen(when))) {
        const own = isContextKey(key) ? targetKeyMenu(key) : undefined
        if (own) expect(roots, `${name} uses ${key}`).toEqual([own])
      }
    }
    for (const key of keysOfScope('target')) expect(contextMenuIds, key).toContain(targetKeyMenu(key))
    expect(whenProblems("explorerNode == 'table'", ['static', 'state'])).toEqual([`"explorerNode == 'table'": target key "explorerNode" is not allowed here`])
    expect(whenProblems("explorerNode == 'grid'", ['target'])).toEqual([`"explorerNode == 'grid'": "explorerNode" is never "grid"`])
  })
  it('nests submenus at most three deep, each reachable from a menu', () => {
    const depth = (menu: MenuId, seen: readonly MenuId[] = []): number => {
      if (seen.includes(menu)) return Infinity
      const parents = (submenuIds as readonly MenuId[]).includes(menu) ? submenus[menu as typeof submenuIds[number]].placements.map(placement => placement.menu) : []
      return parents.length ? Math.max(...parents.map(parent => depth(parent, [...seen, menu]) + 1)) : 0
    }
    for (const id of submenuIds) {
      expect(depth(id), id).toBeLessThanOrEqual(maxSubmenuDepth)
      expect(menuRoots(id).length, id).toBeGreaterThan(0)
      expect(menuIds.indexOf(id), id).toBeGreaterThan(Math.min(...submenus[id].placements.map(placement => menuIds.indexOf(placement.menu))))
    }
  })
  it('shows each command at most once in a context menu, and at most 200 items in a menu', () => {
    for (const root of contextMenuIds) {
      const tree = menuIds.filter(menu => menuRoots(menu).includes(root))
      const placed = commandIds.flatMap(id => (commandDescriptor(id).menus ?? []).filter(placement => tree.includes(placement.menu)).map(() => id))
      expect(new Set(placed).size, root).toBe(placed.length)
    }
    for (const platform of platforms) for (const menu of menuIds) expect(buildMenuModel(menu, platform).length, menu).toBeLessThanOrEqual(200)
  })
  // macOS menus show no access keys, so "Reveal in Finder" may lack the letter of "&Open Containing Folder".
  it.each(['win32', 'linux'] as const)('gives every menu item a mnemonic, unique among the items its menu shows at once, with explicit ones in their titles on %s', platform => {
    // View › Theme's fixed theme items share its level with the catalogue's.
    const themeItems = themeMenuModel({ preference: { version: 1, mode: 'dark', darkTheme: 'varia-dark', lightTheme: 'varia-light' }, themes: [] })
    for (const ws of workspaceIds) {
      for (const menu of menuIds) {
        const items = [
          ...commandIds.filter(id => commandAllowsWorkspace(id, ws)).flatMap(id => (commandDescriptor(id).menus ?? []).filter(placement => placement.menu === menu && (!placement.platforms || placement.platforms.includes(platform)))
            .map(placement => ({ title: menuTitle(id, platform, placement.title), mnemonic: placement.mnemonic, when: placement.when }))),
          ...submenuIds.flatMap(id => submenus[id].placements.filter(placement => placement.menu === menu).map(placement => ({ title: submenus[id].title, mnemonic: placement.mnemonic, when: placement.when }))),
          ...(menu === 'theme' ? themeItems.flatMap(item => item.kind === 'separator' ? [] : [{ title: item.label, mnemonic: item.mnemonic, when: undefined }]) : [])
        ]
        for (const { title, mnemonic } of items) {
          if (mnemonic === undefined) continue
          expect(mnemonic, `${ws} ${menu}: ${title}`).toMatch(/^[a-z0-9]$/)
          expect(mnemonicIndex(title, mnemonic), `${ws} ${menu}: ${title} has no "${mnemonic}"`).toBeGreaterThanOrEqual(0)
        }
        const assigned = assignMnemonics(items)
        const letters = assigned.map((index, position) => index < 0 ? undefined : items[position].title[index].toLowerCase())
        // An item goes without an access key, as Windows allows, only where it is named here and its menu has run out of
        // letters: every letter in its title is another item's key, shown with it.
        const keyless = items.flatMap((item, position) => assigned[position] < 0 ? [item.title] : [])
        if (ws === 'sql') expect(keyless, `${ws} ${menu}`).toEqual(keylessItems[menu] ?? [])
        else for (const title of keyless) expect(keylessItems[menu] ?? [], `${ws} ${menu}`).toContain(title)
        for (const [position, item] of items.entries()) {
          if (assigned[position] >= 0) continue
          for (const character of new Set([...item.title.toLowerCase()].filter(character => /^[a-z0-9]$/.test(character)))) {
            expect(items.some((other, at) => letters[at] === character && showTogether(menu, item.when, other.when)), `${ws} ${menu}: ${item.title} could take "${character}"`).toBe(true)
          }
        }
        // A menu assigns access keys over the items it shows, so only items that never show together may share one (an SSIS
        // folder's Properties and a database's).
        for (let first = 0; first < items.length; first++) for (let second = first + 1; second < items.length; second++) {
          if (letters[first] === undefined || letters[first] !== letters[second]) continue
          expect(showTogether(menu, items[first].when, items[second].when), `${ws} ${menu}: ${items[first].title} and ${items[second].title} share "${letters[first]}"`).toBe(false)
        }
      }
    }
  })
  it('places commands in named groups, once per menu, in a fixed order', () => {
    for (const id of commandIds) {
      const placements = commandDescriptor(id).menus ?? []
      expect(new Set(placements.map(placement => placement.menu)).size, id).toBe(placements.length)
      for (const placement of placements) {
        expect(placement.group, id).toMatch(/^(\d|z)_[a-z]+$/)
        expect(Number.isInteger(placement.order) && placement.order > 0, id).toBe(true)
      }
    }
  })
  it('gives every keybinding a key on at least one platform, and unique keys per command', () => {
    for (const id of commandIds) for (const spec of commandDescriptor(id).keybindings ?? []) {
      expect(platforms.some(platform => specForPlatform(spec, platform) !== undefined), id).toBe(true)
    }
    for (const platform of platforms) {
      const keys = defaultRules(platform).map(resolved => `${resolved.command} ${resolved.chords.join(' ')} ${resolved.whenSource ?? ''}`)
      expect(new Set(keys).size, platform).toBe(keys.length)
    }
  })
  it.each(platforms)('has no keybinding conflicts or reserved keys on %s', platform => {
    const first = findConflicts(defaultRules(platform), platform)
    expect(first).toEqual([])
    // Memoized default-rule checks must return a fresh array so callers cannot poison the cache.
    first.push({ kind: 'reserved', chord: 'ctrl+c', commands: ['file.new'], message: 'mutated' })
    expect(findConflicts(defaultRules(platform), platform)).toEqual([])
  })
  it('stays a plain data object', () => {
    expect(Object.getPrototypeOf(commandCatalog)).toBe(Object.prototype)
    expect(JSON.parse(JSON.stringify(commandCatalog))).toEqual(commandCatalog)
  })
})

describe('context keys', () => {
  it('build complete records without a prototype', () => {
    const record = contextRecord('darwin', { queryRunning: true, activePanel: 'explorer' })
    expect(Object.getPrototypeOf(record)).toBeNull()
    expect(Object.keys(record).sort()).toEqual([...contextKeyNames].sort())
    expect(record).toMatchObject({ isMac: true, isWindows: false, isLinux: false, queryRunning: true, activePanel: 'explorer', editorFocus: false })
    expect(contextRecord('win32')).toMatchObject({ isWindows: true, activePanel: '', hasActiveDocument: false, explorerNode: '', outputView: '' })
    expect(contextRecord('linux', { explorerNode: 'table', panePopout: true })).toMatchObject({ explorerNode: 'table', outputView: '', panePopout: true })
    expect(Object.hasOwn(contextRecord('linux', { notARealKey: true } as Partial<ContextKeys>), 'notARealKey')).toBe(false)
    expect(contextRecord('darwin', { isMac: false })).toMatchObject({ isMac: false, isWindows: false, isLinux: false })
    expect(contextRecord('darwin')).toMatchObject({ isMac: true, isWindows: false, isLinux: false })
    expect(keysOfScope('target')).toEqual([
      'explorerNode', 'explorerServerLost', 'explorerMultiSelected', 'explorerSameEngineMultiple', 'explorerFolderFilterable', 'explorerFolderFiltered', 'explorerFolder', 'explorerNodePeekable', 'explorerNodeDependencies', 'explorerFolderInsertable', 'explorerNodeNameless', 'explorerNodeStatus', 'explorerPackageRunning', 'explorerServerEngine', 'explorerServerLinux', 'explorerProvider', 'explorerBigQueryProjectRole', 'explorerNodePinnable', 'explorerNodePinned', 'explorerPinnedFolder', 'explorerConnectionFolder',
      'outputView', 'outputGridTransposable', 'outputGridBare', 'outputLiveFilterable', 'outputLiveRows', 'outputLiveSortable', 'pane', 'panePopout', 'explorerToolsLost', 'explorerToolsPopout', 'documentTabPopout', 'searchHitSchema', 'searchHitQualified', 'searchHitBracketed', 'searchHitBigQuery', 'ssisNodeKind', 'ssisFolderKind', 'ssisFolderExpanded', 'ssisPackageEntryPoint', 'ssisPackageHasProject', 'ssisProjectState', 'ssisProjectStartup', 'ssisProjectTrusted', 'ssisSolutionFavorite', 'ssisCanvasTargetKind', 'ssisCanvasMultiSelected', 'ssisCanvasNodeDisabled', 'ssisCanvasContainerCollapsed', 'ssisCanvasConstraintValue', 'ssisCanvasConstraintOr', 'ssisCanvasIsDataFlow', 'ssisCanvasTargetIsScript', 'outputToolsBigQuery', 'outputGridHeader', 'outputGridComparison'
    ])
    expect(isContextKey('__proto__')).toBe(false)
    expect(isContextKey('constructor')).toBe(false)
  })
  it('keep focus samples consistent with the key definitions', () => {
    for (const sample of focusSamples) {
      const record = contextRecord('linux', sample.keys)
      expect(record.textInputFocus, sample.name).toBe(record.editorTextFocus || record.inputFocus || record.peekEditorFocus)
      if (record.editorTextFocus) expect(record.editorFocus, sample.name).toBe(true)
      expect(Object.keys(sample.keys).every(key => contextKeys[key as keyof typeof contextKeys].scope === 'focus'), sample.name).toBe(true)
    }
  })
  it('keep Object Explorer selection keys in step with the catalogue and out of keybinding conditions', () => {
    expect(contextKeys.explorerSelectionKind.values).toEqual(['', 'folder', ...nodeKinds])
    expect(contextKeys.explorerSelectionFolder.values).toEqual(['', ...folderIds])
    for (const key of ['explorerSelectionStatus', 'explorerNodeStatus'] as const) expect(contextKeys[key].values).toEqual(['', ...nodeStatuses])
    for (const key of ['explorerSelectionServerEngine', 'explorerServerEngine'] as const) expect(contextKeys[key].values).toEqual(['', ...serverEngines])
    // The SSIS verb keys (ssisVerb<Verb>) describe the selection too.
    const explorerKeys = contextKeyNames.filter(key => (key.startsWith('explorer') || key.startsWith('ssisVerb')) && contextKeys[key].scope === 'state')
    expect(explorerKeys.sort()).toEqual(Object.keys(noExplorerContext).sort())
    // Script As's keys are among them; scriptingRunning, though not Object Explorer's, stays out of keys too.
    expect(explorerKeys).toEqual(expect.arrayContaining(['explorerScriptTitle', 'explorerScriptCreate', 'explorerScriptExecute', 'explorerSelectionModifiable']))
    expect(contextKeys.explorerScriptTitle.values).toEqual(['', ...scriptAsTitleKeys])
    for (const verb of scriptVerbs) expect(contextKeys[scriptVerbContextKey(verb)]).toMatchObject({ type: 'enum', scope: 'state', values: ['', 'disabled', 'enabled'] })
    for (const verb of ssisVerbs) expect(contextKeys[ssisVerbContextKey(verb)]).toMatchObject({ type: 'enum', scope: 'state', values: ['', 'disabled', 'enabled'] })
    explorerKeys.push('scriptingRunning')
    // findConflicts enumerates every value of the keys two clauses share; these enums would make that explode.
    for (const id of commandIds) for (const spec of commandDescriptor(id).keybindings ?? []) {
      if (spec.when !== undefined) expect(referencedKeys(parseWhen(spec.when)).filter(key => explorerKeys.includes(key as never)), id).toEqual([])
    }
  })
  it('report clauses that use unknown keys, the wrong scope, or impossible values', () => {
    expect(whenProblems('hasConnection && !queryRunning', ['state'])).toEqual([])
    expect(whenProblems('editorFocus', ['static', 'state'])).toEqual(['"editorFocus": focus key "editorFocus" is not allowed here'])
    expect(whenProblems('nope || isMac', ['static'])).toEqual(['"nope || isMac": unknown context key "nope"'])
    expect(whenProblems("activePanel == 'explorer'", ['focus'])).toEqual([])
    expect(whenProblems("activePanel == 'grid'", ['focus'])).toEqual([`"activePanel == 'grid'": "activePanel" is never "grid"`])
    expect(whenProblems("queryRunning == 'true'", ['state'])).toEqual([`"queryRunning == 'true'": "queryRunning" is never "true"`])
    expect(whenProblems('queryRunning != false', ['state'])).toEqual([])
    expect(whenProblems('a &&', ['state'])).toEqual(['"a &&": Expected a context key.'])
  })
})

describe('keybinding conflicts', () => {
  it('report two commands that can match the same key press', () => {
    expect(kinds([rule('file.new', { key: 'f6' }), rule('file.open', { key: 'f6' })])).toEqual([['overlap', 'f6', 'file.new', 'file.open']])
    expect(kinds([rule('file.new', { key: 'f6', when: 'queryRunning' }), rule('file.open', { key: 'f6', when: 'hasConnection' })])).toEqual([['overlap', 'f6', 'file.new', 'file.open']])
    expect(kinds([rule('file.new', { key: 'f6', when: 'editorTextFocus' }), rule('file.open', { key: 'f6', when: 'inputFocus' })])).toEqual([])
    expect(kinds([rule('file.new', { key: 'f6', when: 'queryRunning' }), rule('file.open', { key: 'f6', when: '!queryRunning' })])).toEqual([])
    expect(kinds([rule('file.new', { key: 'f6', when: 'editorFocus' }), rule('file.open', { key: 'f6', when: "activePanel == 'explorer' && !inputFocus" })])).toEqual([])
    expect(kinds([rule('file.new', { key: 'f6', when: 'editorFocus' }), rule('file.open', { key: 'f6', when: 'inputFocus' })])).toEqual([['overlap', 'f6', 'file.new', 'file.open']])
    expect(kinds([rule('file.new', { key: 'f6', when: 'isMac' }), rule('file.open', { key: 'f6' })], 'win32')).toEqual([])
    expect(kinds([rule('file.new', { key: 'f6', when: 'isMac' }), rule('file.open', { key: 'f6' })], 'darwin')).toEqual([['overlap', 'f6', 'file.new', 'file.open']])
    expect(kinds([rule('edit.undo', { key: 'f6', native: true }), rule('file.open', { key: 'f6' })])).toEqual([])
  })
  it('report reserved chords per platform', () => {
    expect(kinds([rule('file.new', { key: 'ctrl+c' })])).toEqual([['reserved', 'ctrl+c', 'file.new']])
    expect(kinds([rule('file.new', { key: 'ctrl+alt+n' }, 'linux')], 'linux')).toEqual([['reserved', 'ctrl+alt+n', 'file.new']])
    expect(kinds([rule('file.new', { key: 'ctrl+e' }, 'darwin')], 'darwin')).toEqual([['reserved', 'ctrl+e', 'file.new']])
    expect(kinds([rule('file.new', { key: 'ctrl+e' })])).toEqual([])
  })
  it('free clipboard and editor chords only for rules that never match where text or the query editor has focus', () => {
    // A results grid, Messages, and the Options dialog (whose search box keeps the clipboard, but has no find widget).
    expect(kinds([rule('file.new', { key: 'ctrl+c', when: 'outputGridFocus' })])).toEqual([])
    expect(kinds([rule('file.new', { key: 'ctrl+a', when: 'messagesFocus' })])).toEqual([])
    expect(kinds([rule('file.new', { key: 'meta+e', when: 'optionsDialogFocus' }, 'darwin')], 'darwin')).toEqual([])
    expect(kinds([rule('edit.undo', { key: 'ctrl+c', when: 'optionsDialogFocus', modal: true })])).toEqual([['reserved', 'ctrl+c', 'edit.undo']])
    // Surfaces that hold text fields of their own: the table designer's cell editors and the Activity Monitor's filter.
    for (const when of ['designerFocus', 'activityMonitorFocus', "activePanel == 'explorer'", 'explorerFocus', "activePanel == 'output'", 'documentTabFocus', 'queryBarFocus']) {
      expect(kinds([rule('file.new', { key: 'ctrl+a', when })]), when).toEqual([['reserved', 'ctrl+a', 'file.new']])
    }
    expect(kinds([rule('file.new', { key: 'meta+e', when: 'editorFocus' }, 'darwin')], 'darwin')).toEqual([['reserved', 'meta+e', 'file.new']])
  })
  it('require !textInputFocus on keys that type', () => {
    for (const key of ['x', 'shift+x', '5', '/', 'space', 'enter', 'backspace', 'shift+delete', 'up']) {
      const chord = rule('file.new', { key }).chords[0]
      expect(kinds([rule('file.new', { key })]).filter(([kind]) => kind === 'typing'), key).toEqual([['typing', chord, 'file.new']])
      expect(kinds([rule('file.new', { key, when: "activePanel == 'explorer' && !textInputFocus" })]).filter(([kind]) => kind === 'typing'), key).toEqual([])
    }
    // Object Explorer's search box is in the explorer pane too, so a typing key there needs !textInputFocus.
    expect(kinds([rule('file.new', { key: 'x', when: "activePanel == 'explorer'" })])).toEqual([['typing', 'x', 'file.new']])
    // So is a row's inline rename box, inside the tree.
    expect(kinds([rule('file.new', { key: 'x', when: 'explorerFocus' })])).toEqual([['typing', 'x', 'file.new']])
    expect(kinds([rule('file.new', { key: 'x', when: 'explorerFocus && !textInputFocus' })])).toEqual([])
    expect(kinds([rule('file.new', { key: 'x', when: "activePanel == 'output'" })])).toEqual([['typing', 'x', 'file.new']])
    expect(kinds([rule('file.new', { key: 'x', when: 'editorFocus' })])).toEqual([['typing', 'x', 'file.new']])
    for (const key of ['f6', 'ctrl+shift+x', 'alt+x', 'meta+x', 'pause']) expect(kinds([rule('file.new', { key })]), key).toEqual([])
  })
  it('match only modal rules inside a modal dialog', () => {
    // Options holds the window modal, so a Global Ctrl+E (Execute, say) never reaches it and does not conflict with its search key.
    const search = rule('options.focusSearch', { key: 'ctrl+e', when: 'optionsDialogFocus', modal: true })
    expect(kinds([rule('query.execute', { key: 'ctrl+e' }), search])).toEqual([])
    expect(kinds([rule('edit.undo', { key: 'ctrl+e', modal: true }), search])).toEqual([['overlap', 'ctrl+e', 'options.focusSearch', 'edit.undo']])
    // A typing key that works only inside the dialog and is not modal never runs, so it types nothing there.
    expect(kinds([rule('file.new', { key: 'x', when: 'optionsDialogFocus' })])).toEqual([])
    expect(kinds([rule('edit.undo', { key: 'x', when: 'optionsDialogFocus', modal: true })])).toEqual([['typing', 'x', 'edit.undo']])
  })
  it('keep workbench keys off commands that run behind a modal unless the key is marked modal', () => {
    expect(kinds([rule('edit.undo', { key: 'f6' })])).toEqual([['modal', 'f6', 'edit.undo']])
    expect(kinds([rule('edit.undo', { key: 'f6', native: true })])).toEqual([])
    expect(kinds([rule('edit.undo', { key: 'f6', modal: true })])).toEqual([])
    expect(kinds([rule('file.new', { key: 'f6', modal: true })])).toEqual([['modal', 'f6', 'file.new']])
    expect(rule('edit.undo', { key: 'f6', modal: true }).modal).toBe(true)
    expect(rule('edit.undo', { key: 'f6' }).modal).toBe(false)
  })
})
