import type { MenuItemConstructorOptions } from 'electron'
import type { CommandId } from '../shared/commands/catalog'
import { defaultRules, toAccelerator, toPlatform, type Platform, type ResolvedRule } from '../shared/commands/keybindings'
import { applicationMenus, buildMenuModel, menuMayShowChords, pruneMenu, type MenuEntry, type MenuId } from '../shared/commands/menus'
import { themeMenuModel, type ThemeMenuItem } from '../shared/theme/menu'
import { recentFilesMenuModel, type RecentMenuItem } from '../shared/files/recent'
import type { ThemePreferencePatch, ThemeState } from '../shared/theme/types'
import type { WorkspaceId } from '../shared/workspace'

/** A macOS app can remain open after its last workbench window closes. About must still answer there. */
export function dispatchApplicationCommand(id: CommandId, window: { readonly webContents: { send(channel: string, id: CommandId): void } } | null, showAbout: () => void): void {
  if (window) window.webContents.send('varia:command', id)
  else if (id === 'help.about') showAbout()
}

export interface ApplicationMenuModel {
  theme: Pick<ThemeState, 'preference' | 'themes'>
  /** A command's title with its setting filled in (`commandTitle` over main's validated settings); the catalogue's otherwise. */
  title?(id: CommandId, title: string): string
  /** File › Recent Files' items (`recentFilesMenuModel`); No Recent Files when left out. */
  recentFiles?: readonly RecentMenuItem[]
  /** The effective rules (`effectiveRules(platform, file).rules`, from main's own ShortcutStore); the catalogue's when left out. */
  rules?: readonly ResolvedRule[]
  /** Active workbench workspace; SSIS Studio omits the SQL-only Query top-level menu. */
  workspace?: WorkspaceId
}
export type ZoomRole = 'zoomIn' | 'zoomOut' | 'resetZoom'
const zoomRoles: ReadonlySet<string> = new Set(['zoomIn', 'zoomOut', 'resetZoom'])

export interface ApplicationMenuActions {
  command(id: CommandId): void
  /** Runs a zoom role on the main window, syncing popouts and the title-bar overlay height. */
  zoom(role: ZoomRole): void
  /** Whether the renderer last reported the command as checked. */
  isChecked(id: CommandId): boolean
  /** macOS: whether the page has the keyboard: its window is key (no sheet over it) and DevTools is not focused. */
  pageHasKeyFocus(): boolean
  /** macOS: sends an action selector to the key window's first responder, as a role item does. */
  sendActionToFirstResponder(action: string): void
  setTheme(patch: ThemePreferencePatch): void
  createTheme(): void
  openThemesFolder(): void
  reloadThemes(): void
  /** A Recent Files item, by the id main gave its path. */
  openRecent(id: string): void
  clearRecent(): void
}

const mnemonicSafe = (label: string, platform: NodeJS.Platform) => platform === 'darwin' ? label : label.replaceAll('&', '&&')
const themeActions: Readonly<Record<Extract<ThemeMenuItem, { kind: 'action' }>['id'], (actions: ApplicationMenuActions) => void>> = {
  'theme.create': actions => actions.createTheme(), 'theme.openFolder': actions => actions.openThemesFolder(), 'theme.reload': actions => actions.reloadThemes()
}

/** View › Theme's theme items as native items, keeping PR1's ids; theme names are escaped where Electron reads mnemonics. */
function themeItems(items: readonly ThemeMenuItem[], actions: ApplicationMenuActions, platform: NodeJS.Platform): MenuItemConstructorOptions[] {
  return items.map((item): MenuItemConstructorOptions => {
    if (item.kind === 'separator') return { type: 'separator' }
    if (item.kind === 'submenu') return { id: item.id, label: item.label, submenu: themeItems(item.items, actions, platform) }
    if (item.kind === 'action') return { id: item.id, label: item.label, click: () => themeActions[item.id](actions) }
    const { patch } = item
    return { id: item.id, label: mnemonicSafe(item.label, platform), type: 'radio', checked: item.checked, enabled: item.enabled, ...(patch ? { click: () => actions.setTheme(patch) } : {}) }
  })
}

/** File › Recent Files as native items; paths are escaped where Electron reads access keys, and an item's digit is its key. */
function recentItems(items: readonly RecentMenuItem[], actions: ApplicationMenuActions, platform: NodeJS.Platform): MenuItemConstructorOptions[] {
  return items.map((item, index): MenuItemConstructorOptions => {
    if (item.kind === 'separator') return { type: 'separator' }
    if (item.kind === 'empty') return { id: 'file.recent.empty', label: item.label, enabled: false }
    if (item.kind === 'clear') return { id: 'file.recent.clear', label: item.label, click: () => actions.clearRecent() }
    // The number before the path holds no '&', so the access key's position survives the escaping.
    const label = mnemonicSafe(item.label, platform), at = item.mnemonic ? item.label.indexOf(item.mnemonic) : -1
    return { id: `file.recent.${index + 1}`, label: at < 0 ? label : label.slice(0, at) + '&' + label.slice(at), click: () => actions.openRecent(item.id) }
  })
}

/**
 * Role commands whose handlers reach the query editor and the results grid, which their roles cannot (Delete and Select
 * All act on the page's DOM selection, not Monaco's), with their roles' actions. The macOS menu bar runs the handlers, as
 * it does Undo's: an NSMenu leaves DOM focus where it was. ⌘A is still the item's key equivalent (Electron cannot show a
 * key without one), so while a Save sheet or DevTools has the keyboard the item sends its role's action there instead.
 * Elsewhere this menu is hidden and serves only the roles' keys.
 */
const macHandlerRoles: Readonly<Partial<Record<CommandId, string>>> = { 'edit.delete': 'delete:', 'edit.selectAll': 'selectAll:' }
/** A role command's further keys (Zoom In's Ctrl+Shift+=): an item has one accelerator, so hidden copies carry the rest. */
const extraAccelerators = (id: CommandId, platform: Platform, rules: readonly ResolvedRule[]): string[] => rules
  .filter(rule => rule.command === id && rule.chords.length === 1 && menuMayShowChords(rule.chords, platform)).slice(1)
  .flatMap(rule => toAccelerator(rule.chords, platform) ?? [])

function commandItems(entry: Extract<MenuEntry, { kind: 'command' }>, actions: ApplicationMenuActions, platform: NodeJS.Platform, title: string, rules: readonly ResolvedRule[]): MenuItemConstructorOptions[] {
  const { id, toggle, role } = entry
  const nativeAction = platform === 'darwin' ? macHandlerRoles[id] : undefined
  // Zoom items run through main's zoom handler rather than Electron's built-in role so keyboard shortcuts
  // (Ctrl+=, Ctrl+Shift+=, Ctrl+-, Ctrl+0) also sync popout zoom and rescale the title-bar overlay height.
  if (role && zoomRoles.has(role)) {
    const zoomRole = role as ZoomRole
    const hidden = extraAccelerators(id, toPlatform(platform), rules).map((accelerator): MenuItemConstructorOptions =>
      ({ label: title, accelerator, visible: false, ...(platform === 'darwin' ? { acceleratorWorksWhenHidden: true } : {}), click: () => actions.zoom(zoomRole) }))
    return [{ id: entry.nativeId, label: title, accelerator: entry.accelerator ?? '', click: () => actions.zoom(zoomRole) }, ...hidden]
  }
  // Electron performs a role natively. Its accelerator is always the effective rules', or none: Electron's own defaults would
  // give Reload Ctrl+R and ⌘R, which toggle the results pane.
  if (role && !nativeAction) {
    const hidden = extraAccelerators(id, toPlatform(platform), rules).map((accelerator): MenuItemConstructorOptions =>
      ({ role, accelerator, visible: false, ...(platform === 'darwin' ? { acceleratorWorksWhenHidden: true } : {}) }))
    return [{ id: entry.nativeId, label: title, role, accelerator: entry.accelerator ?? '' }, ...hidden]
  }
  // Main never resolves keys (the renderer's dispatcher owns them), so the accelerator is only a label.
  return [{
    id: entry.nativeId, label: title, ...(entry.accelerator ? { accelerator: entry.accelerator } : {}), registerAccelerator: false, type: toggle ? 'checkbox' : 'normal',
    // Electron flips a checkbox before calling click; the renderer owns the state, so the item keeps showing what it last sent.
    click: item => {
      if (toggle) item.checked = actions.isChecked(id)
      if (nativeAction && !actions.pageHasKeyFocus()) actions.sendActionToFirstResponder(nativeAction)
      else actions.command(id)
    }
  }]
}

function menuItems(menu: MenuId, model: ApplicationMenuModel, actions: ApplicationMenuActions, platform: NodeJS.Platform): MenuItemConstructorOptions[] {
  const rules = model.rules ?? defaultRules(toPlatform(platform))
  const entries = (id: MenuId) => buildMenuModel(id, toPlatform(platform), rules)
  // Menubar placements have no `when`, so pruning only leaves out submenus with nothing in them.
  return pruneMenu(entries(menu), () => true, entries).flatMap((entry): MenuItemConstructorOptions[] => {
    if (entry.kind === 'separator') return [{ type: 'separator' }]
    if (entry.kind === 'role') return [{ role: entry.role }]
    if (entry.kind === 'command') {
      const workspaceTitle = model.workspace === 'ssis' && entry.id === 'file.close' ? 'Close Tab' : entry.title
      return commandItems(entry, actions, platform, model.title?.(entry.id, workspaceTitle) ?? workspaceTitle, rules)
    }
    const commands = menuItems(entry.id, model, actions, platform)
    const dynamic = entry.dynamic === 'theme' ? themeItems(themeMenuModel(model.theme), actions, platform) : entry.dynamic === 'recentFiles' ? recentItems(model.recentFiles ?? recentFilesMenuModel([], platform), actions, platform) : []
    return [{ id: entry.nativeId, label: entry.title, submenu: [...commands, ...(commands.length && dynamic.length ? [{ type: 'separator' as const }] : []), ...dynamic] }]
  })
}

/**
 * The application menu, generated from the command catalogue. On Windows and Linux the title bar shows its submenus as
 * popups; on macOS it is the menu bar, after the app menu. Labels are catalogue constants or sanitized theme names.
 */
export function applicationMenuTemplate(model: ApplicationMenuModel, actions: ApplicationMenuActions, platform: NodeJS.Platform): MenuItemConstructorOptions[] {
  const menus = applicationMenus
    .filter(menu => !(model.workspace === 'ssis' && menu.id === 'query'))
    .map((menu): MenuItemConstructorOptions => ({
      id: 'menu.' + menu.id, label: menu.label, ...(platform === 'darwin' && menu.id === 'window' ? { role: 'window' as const } : {}), submenu: menuItems(menu.id, model, actions, platform)
    }))
  if (platform !== 'darwin') return menus
  // Keep the standard system actions, but send the app menu's About item to Varia's own dialog too.
  const about = menuItems('help', model, actions, platform).find(item => item.id === 'help.about')!
  return [{ role: 'appMenu', submenu: [
    { ...about, id: 'help.about@app' }, { type: 'separator' }, { role: 'services' }, { type: 'separator' },
    { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }
  ] }, ...menus]
}
