import type { CommandId } from '../../../shared/commands/catalog'
import type { SettingsValues } from '../../../shared/settings/catalog'
import type { ContextKeys } from '../../../shared/commands/context-keys'
import type { KeybindingLabel, Platform } from '../../../shared/commands/keybindings'
import { menubarIds, menuForMnemonic, type ContextMenuId, type DynamicSubmenu, type MenubarId, type MenuId } from '../../../shared/commands/menus'
import type { RecentFile, VariaApi } from '../../../shared/contracts'
import { recentFilesMenuModel } from '../../../shared/files/recent'
import type { MenuStyle } from '../../../shared/menu-style'
import { themeMenuModel, type ThemeMenuItem } from '../../../shared/theme/menu'
import type { ThemeState } from '../../../shared/theme/types'
import type { WorkspaceId } from '../../../shared/workspace'
import type { CommandService } from '../core/commands'
import { onUnexpectedError } from '../core/errors'
import { Emitter } from '../core/events'
import { isElement, isNode, type FocusAdapter } from '../core/focus'
import type { KeyDownEvent } from '../core/keybindings'
import { focusUnlessTaken } from '../core/modal'
import { SnapshotStore } from '../core/store'
import type { Timers } from '../core/timers'
import type { CommandArgs, Disposable } from '../core/types'
import type { Anchor, Rect } from './geometry'
import { MenuController, type CloseReason, type MenuKey } from './MenuController'
import { MenubarAccess } from './menubar'
import { NativeMenuPresenter } from './native'
import { resolveMenu, type DynamicMenuItem, type ResolvedCommandItem, type ResolvedMenuItem } from './resolve'
import { argsFor, contextMenuLabel, menuForTarget, targetKeys, type MenuTarget, type MenuTargetService, type TargetHit } from './targets'
import { mainDocument, windows } from '../core/windows'

/**
 * File › Recent Files' items: each file runs Open Recent File with its id, after a separator Clear Recent Files, and an
 * empty list shows one disabled No Recent Files. Files have no icon.
 */
export function recentFileMenuItems(list: readonly RecentFile[], platform: Platform): DynamicMenuItem[] {
  return recentFilesMenuModel(list, platform).map((item): DynamicMenuItem => {
    if (item.kind === 'separator') return item
    if (item.kind === 'clear') return { kind: 'command', key: 'recent.clear', id: 'file.clearRecent', title: item.label, mnemonic: 'c', icon: null }
    if (item.kind === 'empty') return { kind: 'command', key: 'recent.empty', id: 'file.openRecent', title: item.label, mnemonic: null, enabled: false, icon: null }
    return { kind: 'command', key: 'recent.' + item.id, id: 'file.openRecent', args: { recentFile: item.id }, title: item.label, mnemonic: item.mnemonic ?? null, icon: null }
  })
}

/**
 * View › Theme's theme items as menu items: the mode and theme choices run `preferences.setTheme` with the choice as
 * arguments, and the theme-file actions run their commands. Theme names get no access key.
 */
export function themeMenuItems(theme: Pick<ThemeState, 'preference' | 'themes'>): DynamicMenuItem[] {
  const map = (items: readonly ThemeMenuItem[]): DynamicMenuItem[] => items.map((item): DynamicMenuItem => {
    if (item.kind === 'separator') return item
    if (item.kind === 'submenu') return { kind: 'submenu', key: item.id, title: item.label, mnemonic: item.mnemonic, items: map(item.items) }
    if (item.kind === 'action') return { kind: 'command', key: item.id, id: item.command, title: item.label, mnemonic: item.mnemonic }
    return {
      kind: 'command', key: item.id, id: 'preferences.setTheme', title: item.label, mnemonic: item.mnemonic ?? null, checked: item.checked, radio: true,
      enabled: item.enabled && !!item.patch, ...(item.patch ? { args: { theme: item.patch } } : {})
    }
  })
  return map(themeMenuModel(theme))
}

/** Where focus was before a press opened a menu, and the tab the menu is for, if it is for one. */
interface BeforeTabMenu { readonly focus: unknown; readonly tab?: TabPlace }
interface TabPlace { readonly id: string; readonly element: Element }

export interface MenuServiceOptions {
  readonly platform: Platform
  readonly commands: Pick<CommandService, 'isEnabled' | 'isToggled' | 'execute' | 'onWillExecute' | 'reportError'> & Partial<Pick<CommandService, 'titleFor' | 'unavailableReason' | 'reportWarning'>>
  /** Static and state keys, for menu conditions and enablement. */
  readonly context: { getState(workspace?: WorkspaceId): ContextKeys }
  /** Main window's workspace, so the menubar never flips when an opposite-workspace popout has focus. */
  readonly mainWorkspace?: () => WorkspaceId
  readonly keybindings: { lookup(id: CommandId): KeybindingLabel | undefined }
  readonly theme: { readonly state: Pick<ThemeState, 'preference' | 'themes'> }
  /** File › Recent Files' list, as main last sent it. */
  readonly recentFiles?: { getSnapshot(): readonly RecentFile[] }
  /** Context menus' dynamic submenus that read the workbench (a job step's On success ›, On failure › and Add step after ›). */
  readonly dynamic?: { readonly [K in DynamicSubmenu]?: (args?: CommandArgs) => readonly DynamicMenuItem[] }
  /** The settings titles follow (Select Top <n> Rows). */
  readonly settings?: () => SettingsValues
  readonly focus: FocusAdapter
  /** Whether a key runs, with the focus where it is now, a command that acts on the focused tab. */
  readonly keyActsOnTab?: (event: KeyDownEvent) => boolean
  /** Gives the keyboard to the document shown in the tab's window, while that is the window in use. */
  readonly focusBeside?: (tab: TabPlace) => void
  readonly modalOpen: () => boolean
  /** Whether focus is in the query editor's find widget, where Alt+W toggles Whole Word instead of opening Window. */
  readonly findWidgetFocused?: () => boolean
  /** Where a menubar button is: its dropdown opens below it. */
  readonly menubarRect?: (id: MenubarId) => Rect | undefined
  /** What context menus are for; without it, no context menu opens. */
  readonly targets?: MenuTargetService
  /** A target's menu is about to open, with the focus there: what its commands act on is settled before they are judged. */
  readonly opens?: (target: MenuTarget) => void
  /** For a target whose facts are still being read as its menu opens: the target with them, once they are (undefined when they could not be). */
  readonly settled?: (target: MenuTarget) => Promise<MenuTarget | undefined> | undefined
  /** The query editor's caret line, scrolled into view: a keyboard-opened editor menu opens below it. */
  readonly editorCaret?: () => Rect | undefined
  /** Whether `element` is inside the topmost open dialog, where text fields keep their menu. */
  readonly modalContains?: (element: Element) => boolean
  /** 'native' shows context menus through main (macOS), and the workbench's own only when main cannot. */
  readonly style?: MenuStyle
  readonly api?: Pick<VariaApi, 'showContextMenu' | 'onContextMenuCommand'>
  /** Runs right before resolving a menubar menu's items so enablement matches the active document. */
  readonly onMenubarOpen?: (id: MenubarId) => void
  /** Runs after focus returns and before executing a command chosen from the HTML menubar. */
  readonly onMenubarCommand?: (id: CommandId) => void
  /** Optional per-command arguments merged when resolving menubar items (e.g. Window's split/join targeting main's shown document). */
  readonly menubarCommandArgs?: (menu: MenubarId, id: CommandId, workspace: WorkspaceId) => CommandArgs | undefined
  readonly timers?: Timers
}

const guard = (action: () => void) => { try { action() } catch (error) { onUnexpectedError(error) } }
const hasItems = (items: readonly ResolvedMenuItem[]) => items.some(item => item.kind !== 'separator')
const inside = (target: EventTarget | null, selector: string) => typeof (target as Partial<Element> | null)?.closest === 'function' && !!(target as Element).closest(selector)
/** The banner's words for a menu item chosen after it stopped being available. */
const unavailableMessage = (title: string) => `“${title.replace(/…$/, '')}” is no longer available: something changed after the menu opened.`
/**
 * A one-line text field, whose own scrolling moves only its text: typing past its end scrolls it, and Chromium scrolls it back
 * to its start as its menu takes the focus, which is no reason to close that menu.
 */
const scrollsOnlyText = (target: EventTarget | null) => (target as Partial<Element> | null)?.tagName === 'INPUT'
/** The element whose scroll offsets `target` reports: a document's scrolling element for viewport scrolls, or the element itself. */
function scrollElement(target: EventTarget): Partial<Element> {
  const doc = target as Partial<Document>
  return doc.scrollingElement ?? doc.documentElement ?? (target as Partial<Element>)
}
/**
 * How far `element` (what the menu is for), what was pressed in it and its anchor (e.g. a grid's active cell inside `.rg-scroll`),
 * each element around them, and their document are scrolled, by event target.
 */
function scrollPositions(element: Element, ...parts: readonly (Element | undefined)[]): ReadonlyMap<EventTarget, readonly [number | undefined, number | undefined]> {
  const positions = new Map<EventTarget, readonly [number | undefined, number | undefined]>()
  for (const part of [element, ...parts]) for (let node: Element | null = part ?? null; node; node = node.parentElement) if (!positions.has(node)) positions.set(node, [node.scrollTop, node.scrollLeft])
  const doc = element.ownerDocument
  const root = doc ? doc.scrollingElement ?? doc.documentElement : null
  if (doc && root) positions.set(doc, [root.scrollTop, root.scrollLeft])
  return positions
}
/** The item a focused composite widget names as active (`aria-activedescendant`), when it is inside the widget. */
function activeDescendant(element: Element | null): Element | undefined {
  if (typeof element?.getAttribute !== 'function') return undefined
  const id = element.getAttribute('aria-activedescendant'), found = id ? element.ownerDocument?.getElementById(id) : null
  return found && element.contains(found) ? found : undefined
}
/** The menubar menu whose button `target` is in, if any. */
function menubarButton(target: EventTarget | null): MenubarId | undefined {
  if (typeof (target as Partial<Element> | null)?.closest !== 'function') return undefined
  const id = (target as Element).closest('.title-bar-menus [data-menu]')?.getAttribute('data-menu')
  return menubarIds.find(menu => menu === id)
}
function menuKey(event: KeyDownEvent, platform: Platform): MenuKey {
  // AltGr types characters (Ctrl+Alt on Windows), so it is neither a shortcut nor an access key here.
  const altGraph = platform !== 'darwin' && event.getModifierState?.('AltGraph') === true
  return { key: event.key, code: event.code, alt: event.altKey && !altGraph, ctrl: event.ctrlKey && !altGraph, meta: event.metaKey, shift: event.shiftKey, repeat: event.repeat }
}

/**
 * The title-bar menus (Windows and Linux) and context menus: resolves menus from the catalogue, owns the keyboard while
 * a menu is open or the menubar has focus (`KeybindingService` routes keys here first), and returns focus to where it
 * was before the menus took it. A chosen command runs only after the menus have closed and that focus is back, so Cut,
 * Undo, and Find act on the editor or field the menu was opened from.
 */
export class MenuService implements Disposable {
  readonly controller: MenuController
  readonly access: MenubarAccess
  private owned = false
  private replacing = false
  /** The menubar took the keyboard because Tab or Shift+Tab reached one of its buttons, so Tab also leaves it onward. */
  private tabbedIn = false
  /** Where focus goes back to: captured when the menus take the keyboard. */
  private restoreTarget: unknown
  /** The tab whose menu the open one replaced, which may still have the focus. */
  private restoreTab?: BeforeTabMenu['tab']
  /** Where focus was as the latest press began: the browser gives it to a pressed tab before the tab's menu opens. */
  private pressed?: { readonly focus: unknown }
  /** Where a tab's pointer menu closed without a choice returns focus: a right-click on a tab, shown or not, is not a move
   *  to it, and the next Backspace there would close it. A chosen command still finds its tab focused. */
  private dismissed?: BeforeTabMenu
  /** A pointer menu closed for a choice. Its tab keeps focus until the command has used it. */
  private chosenTab?: BeforeTabMenu
  private tabCommand = 0
  /** The document of the tab the open context menu is for. */
  private tab?: string
  private readonly leaveTab = new Emitter<Element>()
  /** The latest non-DOM focus token outside the menus, the menubar, and the quick input (for stateless fixtures). */
  private lastFocus: unknown
  /** The latest focused DOM element per window Document, so Main's menubar never restores focus to a popout window. */
  private readonly lastFocusByDocument = new WeakMap<Document, HTMLElement>()
  /** The element an open context menu is for, outlined while the menu shows. */
  private marked?: Element
  /** The same for an open native menu. */
  private nativeMarked?: Element
  /** The element an open context menu is for, so a menu button can say whether its menu is open (aria-expanded). */
  readonly menuFor = new (class extends SnapshotStore<Element | undefined> { set(value: Element | undefined) { if (value !== this.getSnapshot()) this.publish(value) } clear() { this.clearListeners() } })(undefined)
  /**
   * How far the open context menu's element and the elements around it were scrolled when it opened. Chromium dispatches
   * a scroll event with the next frame, so a scroll made before the menu opened (a keyboard menu revealing its tree row, a
   * script, or the wheel just before a right-click, on a window that draws few frames) can arrive while the menu shows:
   * only a scroll that moved one of them since closes it. A list that scrolls itself elsewhere leaves the menu open, and a
   * title-bar menu records nothing, since nothing scrolls its button.
   */
  private scrolled?: ReadonlyMap<EventTarget, readonly [number | undefined, number | undefined]>
  private readonly native?: NativeMenuPresenter
  private readonly subscriptions: Disposable[]
  private readonly detachers = new Set<() => void>()
  /** The document an open context menu shows in: the window its element is in (a popout's, or the main window's). */
  private surface?: Document

  constructor(private readonly options: MenuServiceOptions) {
    this.controller = new MenuController({
      ...(options.timers ? { timers: options.timers } : {}),
      menubar: id => { options.onMenubarOpen?.(id); return this.resolve(id) },
      menubarRect: id => options.menubarRect?.(id),
      menubarIds: () => this.visibleMenubarIds(),
      activate: (item, source) => this.activate(item, source),
      closed: reason => this.closed(reason)
    })
    this.access = new MenubarAccess(options.platform)
    if (options.style === 'native' && options.api) this.native = new NativeMenuPresenter({ api: options.api, commands: { execute: (id, args) => this.runChosen(id, args) }, ...(options.timers ? { timers: options.timers } : {}) })
    const unsubscribe = this.controller.subscribe(() => this.ownershipChanged())
    this.subscriptions = [
      { dispose: unsubscribe },
      // Another way of running a command (a key, the palette, a toolbar button) closes the menus first.
      options.commands.onWillExecute(event => { if (event.source !== 'menu' && this.ownsKeyboard()) this.close('command') })
    ]
  }

  private mainWorkspace(): WorkspaceId | undefined {
    if (this.options.mainWorkspace) return this.options.mainWorkspace()
    return windows.hasMainWorkspace() ? windows.workspaceOf(windows.main) : undefined
  }

  /** The menubar menus that open in the main window's active workspace: SSIS Studio disables the SQL-only Query menu. */
  visibleMenubarIds(): readonly MenubarId[] {
    const mainWs = this.mainWorkspace()
    return this.options.context.getState(mainWs).activeWorkspace === 'ssis'
      ? menubarIds.filter(id => id !== 'query')
      : menubarIds
  }

  /** A menu as it shows now; a context menu's items for `target`, whose commands run with it as their arguments. */
  resolve(menu: MenuId, target?: MenuTarget, surface?: Document): readonly ResolvedMenuItem[] {
    const { platform, commands, keybindings, theme } = this.options
    const isMenubar = (menubarIds as readonly MenuId[]).includes(menu)
    const mainWs = this.mainWorkspace()
    const isPopoutSurface = !isMenubar && (
      (surface !== undefined && surface !== mainDocument())
      || (surface === undefined && this.inPopout())
      || (target?.kind === 'dockTab' && !!target.popout)
      || (target?.kind === 'documentTab' && !!target.popout)
      || (target?.kind === 'explorerTools' && !!target.popout)
    )
    const targetWorkspace: WorkspaceId | undefined = (target?.kind === 'dockTab' || target?.kind === 'documentTab') && target.workspace
      ? target.workspace
      : target?.kind === 'explorerTools'
        ? 'sql'
        : undefined
    const effectiveWorkspace: WorkspaceId | undefined = isMenubar
      ? mainWs
      : targetWorkspace
        ?? (surface !== undefined && surface !== mainDocument()
          ? (surface.defaultView ? windows.workspaceOf(surface.defaultView) : 'sql')
          : surface === undefined && this.inPopout()
            ? windows.workspaceOf(windows.active())
            : isPopoutSurface ? 'sql' : undefined)
    const rawState = this.options.context.getState(effectiveWorkspace)
    const resolvedWorkspace = effectiveWorkspace ?? rawState.activeWorkspace
    const state = resolvedWorkspace !== rawState.activeWorkspace ? { ...rawState, activeWorkspace: resolvedWorkspace } : rawState
    const baseArgs = target ? argsFor(target) : undefined
    const activeWindowWs = this.options.context.getState().activeWorkspace
    const stampWorkspace = isMenubar
      ? (this.inPopout() || resolvedWorkspace !== 'sql')
      : (isPopoutSurface || resolvedWorkspace !== activeWindowWs || ((target?.kind === 'dockTab' || target?.kind === 'documentTab') && target.workspace !== undefined && target.workspace !== 'sql'))
    const args = stampWorkspace
      ? { ...baseArgs, state: { ...baseArgs?.state, activeWorkspace: resolvedWorkspace } }
      : baseArgs
    return resolveMenu(menu, {
      platform, state, commands, keybindings, dynamic: { ...this.options.dynamic, theme: () => themeMenuItems(theme.state), recentFiles: () => recentFileMenuItems(this.options.recentFiles?.getSnapshot() ?? [], platform) }, settings: this.options.settings?.(),
      ...(target ? { target: targetKeys(target) } : {}),
      ...(args ? { args } : {}),
      ...(isMenubar && this.options.menubarCommandArgs ? { itemArgs: id => this.options.menubarCommandArgs!(menu as MenubarId, id, resolvedWorkspace) } : {})
    })
  }
  ownsKeyboard(): boolean { return this.controller.ownsKeyboard() }
  menuTab(): string | undefined { return this.tab }
  /** Fires as focus is given back from a tab that had it only for its menu: the tab is not where the user was. */
  onDidLeaveTab(listener: (tab: Element) => void): Disposable { return this.leaveTab.subscribe(listener) }
  /** The DOM element focus will return to when the currently open menu closes, if any. */
  restoreElement(): Element | undefined { return this.ownsKeyboard() && isElement(this.restoreTarget) ? this.restoreTarget : undefined }
  close(reason: CloseReason): void { this.controller.close(reason) }

  /** Arms a bare-Alt tap, or cancels it; called for every key press, before the menus or the workbench handle it. */
  noteKeyDown(event: KeyDownEvent): void { this.access.noteKeyDown(event) }
  /** A key press while the menus own the keyboard; 'passthrough' lets the workbench dispatch it after they closed. */
  handleKeyDown(event: KeyDownEvent): 'consumed' | 'passthrough' {
    if (!this.ownsKeyboard()) return 'passthrough'
    // The browser moves focus on from the button in the page's order, as from any control, instead of back to where it
    // came from: otherwise Tab would bounce between the menubar and the control before it.
    if (this.tabbedIn && event.key === 'Tab' && !event.ctrlKey && !event.altKey && !event.metaKey && !this.controller.view.levels.length) {
      this.close('focus')
      return 'passthrough'
    }
    // Holding F10 must not toggle the menubar on every repeat.
    const { dismissed } = this
    const result = event.repeat && event.key === 'F10' ? 'consumed' : this.controller.key(menuKey(event, this.options.platform))
    // A shortcut pressed over a tab's menu is for that tab, as an item chosen in it is, when its command acts on one: it finds
    // the tab focused. Any other finds the focus where it was before the menu.
    if (result === 'passthrough' && dismissed && !this.options.keyActsOnTab?.(event)) this.giveBack(dismissed)
    if (result === 'consumed') { event.preventDefault(); event.stopPropagation() }
    return result
  }
  /** Releases go to the menus while they own the keyboard (the keyup of a key that opened or closed one included). */
  handleKeyUp(event: KeyDownEvent): void {
    const owned = this.ownsKeyboard()
    if (this.access.noteKeyUp(event)) {
      if (owned) this.close('escape')
      else if (this.accessAllowed()) this.controller.focusMenubar('file')
    }
    if (owned) { event.preventDefault(); event.stopPropagation() }
  }
  /**
   * F10 and Alt+F/E/V/Q/T/W on Windows and Linux: F10 focuses the menubar, and Alt plus a menu's letter opens that menu
   * with its first item active. Not while a dialog is open, nor Alt+W in the editor's find widget (Whole Word).
   */
  handleAccessKey(chord: string, event: KeyDownEvent): boolean {
    if (this.options.platform === 'darwin') return false
    const menu = chord.startsWith('alt+') ? menuForMnemonic(chord.slice('alt+'.length)) : undefined
    if (menu && !this.visibleMenubarIds().includes(menu)) return false
    if (chord !== 'f10' && !menu) return false
    if (this.inPopout()) return false
    if (menu === 'window' && this.options.findWidgetFocused?.()) return false
    // Chromium hands keys the page leaves alone to Windows, where F10 and Alt+letter would enter the system menu.
    event.preventDefault()
    if (this.options.modalOpen()) return true
    event.stopPropagation()
    if (event.repeat) return true
    if (menu) this.controller.openMenubar(menu, { keyboard: true, focus: 'first' })
    else this.controller.focusMenubar('file')
    return true
  }
  /**
   * The window's `contextmenu` event (right-click, Ctrl+click on macOS, or the context-menu key): the app owns every
   * context menu, so the browser's never shows. The menu opens at the pointer for whatever was clicked, if it has one.
   */
  openFromEvent(event: Pick<MouseEvent, 'target' | 'clientX' | 'clientY' | 'preventDefault'>): void {
    event.preventDefault()
    // Windows sends the context-menu key's event on its release, to the menu its press has already opened.
    if (inside(event.target, '.menu-layer')) return
    const from = this.pressed ?? { focus: this.options.focus.capture() }
    this.pressed = undefined
    this.openFor(event.target as Element | null, { kind: 'point', x: event.clientX, y: event.clientY }, false, undefined, from)
  }
  /** What has focus in `page`: a press in a window that was not in front can come before focus does. */
  private focusIn(page: Document): unknown {
    const focused = this.options.focus.capture()
    return isElement(focused) && focused.ownerDocument !== page ? this.lastFocusByDocument.get(page) : focused
  }
  /**
   * An element's menu, below it. Shift+F10 and the context-menu key open the focused element's, with its first item
   * active and access keys shown; a menu button (a panel's ⋯) opens its own the same way from the keyboard, and as a
   * pointer menu from a click. A widget that keeps focus on itself and names its active item with
   * `aria-activedescendant` (Object Explorer's tree) gets that item's menu.
   */
  openForElement(element: Element | null, how: { keyboard: boolean }): boolean {
    const item = activeDescendant(element)
    if (item && element && !this.options.targets?.reveal(element, item)) this.reveal(element, item)
    return this.openFor(item ?? element, undefined, how.keyboard, item ? element ?? undefined : undefined)
  }

  /** A menubar button activated without a pointer press (assistive technology): toggles its menu. */
  toggleMenubarMenu(id: MenubarId): void {
    const { source, menubar } = this.controller.view
    if (source === 'menubar' && menubar.open === id) this.controller.focusMenubar(id)
    else this.controller.openMenubar(id, { keyboard: true, focus: 'first' })
  }

  /**
   * Window listeners: a press outside the menus closes them, as do the wheel outside a menu, a scroll that moves what a
   * context menu is for, resizing, the window losing focus, and the page being hidden. Focus is tracked so the menus know where to return it.
   */
  attach(target: Window): Disposable {
    const options = { capture: true }
    const pointerDown = (event: Event) => guard(() => {
      this.access.disarm()
      // The menus and the menubar buttons handle their own presses.
      if (!inside(event.target, '.menu-layer') && !this.options.modalOpen()) this.tabCommand++
      if (this.ownsKeyboard() && !inside(event.target, '.menu-layer, .title-bar-menus')) this.close('outside')
      if (!inside(event.target, '.menu-layer')) this.pressed = { focus: this.focusIn(target.document) }
    })
    const pointerUp = (event: Event) => guard(() => {
      const pointer = event as PointerEvent
      // Items report their own release: a menubar press dragged onto an item activates it there.
      if (!inside(pointer.target, '.menu-layer .menu-item')) this.controller.pointerUp(-1, -1, { x: pointer.clientX, y: pointer.clientY }, pointer.button)
    })
    const scroll = (event: Event) => guard(() => { if (!scrollsOnlyText(event.target) && this.moved(event.target)) this.close('scroll') })
    // Alt with the wheel scrolls faster in the editor; it is not an Alt tap. The wheel is the user scrolling now.
    const wheel = (event: Event) => guard(() => { this.access.disarm(); if (this.controller.view.levels.length && !inside(event.target, '.menu')) this.close('scroll') })
    const resize = () => guard(() => this.close('resize'))
    const blur = () => guard(() => { this.access.disarm(); this.close('blur') })
    const visibility = () => guard(() => { if (target.document.visibilityState === 'hidden') this.close('blur') })
    // A context menu in a popout that closes goes with it, rather than reappearing in the main window.
    const gone = () => guard(() => { if (this.surface === target.document && this.controller.view.levels.length) this.close('blur') })
    const focusIn = (event: Event) => guard(() => {
      // Focus moving while Alt is down was something else (a window manager's Alt+drag moves it out and back).
      this.access.disarm()
      // Tab and Shift+Tab reach the menubar's buttons too: the menubar then takes the arrow and access keys, as after F10.
      const menubar = menubarButton(event.target)
      if (menubar) {
        if (!this.ownsKeyboard() && this.accessAllowed()) { this.controller.focusMenubar(menubar); this.tabbedIn = true }
        return
      }
      // Focus left the focused menubar without a key or a press (assistive technology, a script): keys follow focus.
      const { levels, menubar: bar } = this.controller.view
      if (bar.focused && !levels.length && !inside(event.target, '.menu-layer')) this.close('focus')
      const focused = this.options.focus.capture()
      if (focused !== undefined) {
        if (isElement(focused)) this.lastFocusByDocument.set(focused.ownerDocument, focused)
        else this.lastFocus = focused
      }
    })
    // Bubble phase: Monaco has already focused the editor and moved the caret to the click.
    const contextMenu = (event: Event) => guard(() => this.openFromEvent(event as MouseEvent))
    target.addEventListener('pointerdown', pointerDown, options)
    target.addEventListener('pointerup', pointerUp, options)
    target.addEventListener('wheel', wheel, options)
    target.addEventListener('scroll', scroll, options)
    target.addEventListener('focusin', focusIn, options)
    target.addEventListener('contextmenu', contextMenu)
    target.addEventListener('resize', resize)
    target.addEventListener('blur', blur)
    target.document.addEventListener('visibilitychange', visibility)
    target.addEventListener('pagehide', gone)
    const detach = () => {
      if (target !== windows.main) gone()
      target.removeEventListener('pointerdown', pointerDown, options)
      target.removeEventListener('pointerup', pointerUp, options)
      target.removeEventListener('wheel', wheel, options)
      target.removeEventListener('scroll', scroll, options)
      target.removeEventListener('focusin', focusIn, options)
      target.removeEventListener('contextmenu', contextMenu)
      target.removeEventListener('resize', resize)
      target.removeEventListener('blur', blur)
      target.document.removeEventListener('visibilitychange', visibility)
      target.removeEventListener('pagehide', gone)
      this.detachers.delete(detach)
    }
    this.detachers.add(detach)
    return { dispose: detach }
  }

  /**
   * Where the menus render: a context menu in its element's window, the menubar's menus in the main window, whose title
   * bar holds the menubar.
   */
  surfaceDocument(): Document | undefined {
    return this.controller.view.source === 'context' && this.surface && !this.surface.defaultView?.closed ? this.surface : mainDocument()
  }
  /**
   * Behind a dialog the menubar stays shut. Over the quick input it opens (as F10 did before), and the quick input closes.
   * A popout window has no menubar: its F10 and Alt keys are the system's.
   */
  private accessAllowed(): boolean { return !this.options.modalOpen() && !this.inPopout() }
  private inPopout(): boolean { return windows.activeDocument() !== mainDocument() }
  /**
   * Opens the context menu for `element`: at `anchor` for the pointer, else below the element (the caret in the query
   * editor) with its first item active. While a dialog is open only text fields in it have menus. Focus moves to what
   * the menu is for first, so the menu returns it there and its commands act on it; a tab's menu closed without a choice
   * returns it to where it was before the press (`from`).
   */
  private openFor(element: Element | null, anchor: Anchor | undefined, keyboard: boolean, widget?: Element, from?: { readonly focus: unknown }): boolean {
    const { targets } = this.options
    if (!targets || !element) return false
    const hit = targets.targetFor(element)
    if (!hit) return false
    if (this.options.modalOpen() && (hit.target.kind !== 'input' || !this.options.modalContains?.(hit.element))) return false
    // A native menu does not replace the workbench's own, so those close first and return focus before the target takes it.
    if (this.native && this.ownsKeyboard()) this.close('command')
    // Also undoes Monaco moving focus from its find widget's input to the editor on right-click, and switches activePane
    // synchronously before resolve() reads activeDocumentProvider.
    if (hit.onFocus) hit.onFocus()
    else hit.focus?.focus({ preventScroll: true })
    this.options.opens?.(hit.target)
    const target = targets.refresh(hit.target), menu = menuForTarget[target.kind]
    const items = this.resolve(menu, target, hit.element.ownerDocument)
    if (!hasItems(items)) return false
    const at = anchor ?? this.keyboardAnchor(hit, widget), before = target.kind === 'documentTab' && from ? { ...from, tab: { id: target.tabId, element: hit.element } } : undefined
    const open = () => {
      const positions = scrollPositions(hit.element, element, hit.anchor)
      if (!this.openContext(menu, items, at, keyboard, hit.mark, hit.element.ownerDocument, target)) return false
      this.dismissed = before
      this.scrolled = positions
      return true
    }
    if (!this.native) return open()
    this.showNative(this.native, menu, items, at, hit, before, open)
    return true
  }
  private openContext(menu: ContextMenuId, items: readonly ResolvedMenuItem[], anchor: Anchor, keyboard: boolean, mark: Element | undefined, surface?: Document, target?: MenuTarget): boolean {
    this.surface = surface
    this.controller.openContext(items, anchor, { keyboard, label: contextMenuLabel(menu, target) })
    if (this.controller.view.source !== 'context') return false
    if (mark) { mark.setAttribute('data-menu-target', ''); this.marked = mark }
    this.menuFor.set(mark)
    this.tab = target?.kind === 'documentTab' ? target.tabId : undefined
    const { id } = this.controller.view.levels[0]
    if (target) void this.options.settled?.(target)?.then(read => { if (read) this.controller.refreshContext(id, this.resolve(menu, read, surface)) }).catch(onUnexpectedError)
    return true
  }
  /** Main shows the menu at the pointer, or below what a keyboard-opened menu is for; if it cannot, `fallback` does. */
  private showNative(native: NativeMenuPresenter, menu: ContextMenuId, items: readonly ResolvedMenuItem[], anchor: Anchor, { mark, element, focus }: TargetHit, before: BeforeTabMenu | undefined, fallback: () => void): void {
    this.unmarkNative()
    mark?.setAttribute('data-menu-target', '')
    this.nativeMarked = mark
    this.menuFor.set(mark)
    const at = anchor.kind === 'point' ? anchor : anchor.kind === 'below' ? { x: anchor.rect.left, y: anchor.rect.bottom } : { x: anchor.rect.right, y: anchor.rect.top }
    const unmark = () => { if (mark && this.nativeMarked === mark) this.unmarkNative() }
    const revision = this.tabCommand
    let settled = false, returned = false, afterClose: unknown
    native.show(menu, items, at, {
      closed: () => {
        const latest = this.nativeMarked === mark, focused = this.options.focus.capture()
        unmark()
        // Unless a choice came first, another menu opened since, or the user has moved on.
        if (settled || !before || !latest || !element.contains((focused ?? null) as Node | null)) return
        returned = true
        this.giveBack(before)
        afterClose = this.options.focus.capture()
      },
      // macOS reports the close before the choice, whose command finds the tab focused all the same.
      chosen: () => {
        settled = true
        if (!before || revision !== this.tabCommand || this.options.modalOpen()) return
        if (returned) {
          if (this.options.focus.capture() !== afterClose) return
          focus?.focus({ preventScroll: true })
        }
        this.chosenTab = before
      },
      failed: () => { unmark(); fallback() }
    })
  }
  private unmarkNative(): void {
    this.nativeMarked?.removeAttribute('data-menu-target')
    if (this.nativeMarked && this.menuFor.getSnapshot() === this.nativeMarked) this.menuFor.set(undefined)
    this.nativeMarked = undefined
  }
  /** Below the item (the editor's caret), kept within the widget that names it as its active item. */
  private keyboardAnchor(hit: TargetHit, widget?: Element): Anchor {
    const caret = hit.target.kind === 'editor' ? this.options.editorCaret?.() : undefined
    if (caret) return { kind: 'below', rect: caret, caret: true }
    const element = hit.anchor ?? hit.element
    let rect = element.getBoundingClientRect()
    // An overflow entry can dismiss its popover while resolving the target. Its visible invoker remains the anchor.
    if (rect.left === rect.right && rect.top === rect.bottom && hit.focus && hit.focus !== element) rect = hit.focus.getBoundingClientRect()
    let { left, top, right, bottom } = rect
    if (widget) {
      const box = widget.getBoundingClientRect()
      top = Math.min(Math.max(top, box.top), box.bottom)
      bottom = Math.min(Math.max(bottom, top), box.bottom)
    }
    return { kind: 'below', rect: { left: left + 8, top, right, bottom } }
  }
  /** Scrolls a widget (Object Explorer's tree) just enough to show its active item, as a keyboard menu opens for it. */
  private reveal(widget: Element, item: Element): void {
    const box = widget.getBoundingClientRect(), rect = item.getBoundingClientRect()
    const top = box.top + widget.clientTop, bottom = top + widget.clientHeight
    const delta = rect.top < top ? rect.top - top : rect.bottom > bottom ? Math.min(rect.bottom - bottom, rect.top - top) : 0
    if (delta) widget.scrollTop += delta
  }
  /** Whether a scroll event's target is one the open context menu recorded, and no longer where it was when the menu opened. */
  private moved(target: EventTarget | null): boolean {
    const at = target ? this.scrolled?.get(target) : undefined
    if (!at || !target) return false
    const scrollable = scrollElement(target)
    return scrollable.scrollTop !== at[0] || scrollable.scrollLeft !== at[1]
  }
  /** The menus took the keyboard: remember where focus was, unless a menu replaced another one in the same document. */
  private ownershipChanged(): void {
    const owns = this.controller.ownsKeyboard()
    if (owns && !this.owned) {
      const doc = this.controller.view.source === 'context' ? (this.surface ?? mainDocument()) : mainDocument()
      const crossDocReplace = this.replacing && !!doc && isElement(this.restoreTarget) && this.restoreTarget.ownerDocument !== doc
      if (!this.replacing || crossDocReplace) {
        this.restoreTab = undefined
        const focused = this.options.focus.capture()
        if (focused !== undefined) {
          if (isElement(focused)) {
            if (!doc || focused.ownerDocument === doc) {
              if (doc) this.lastFocusByDocument.set(doc, focused)
              this.restoreTarget = focused
            } else {
              const saved = this.lastFocusByDocument.get(doc)
              this.restoreTarget = saved && saved.ownerDocument === doc && saved.isConnected ? saved : undefined
            }
          } else {
            this.lastFocus = focused
            this.restoreTarget = focused
          }
        } else if (doc) {
          const saved = this.lastFocusByDocument.get(doc)
          this.restoreTarget = saved && saved.ownerDocument === doc && saved.isConnected ? saved : undefined
        } else {
          this.restoreTarget = this.lastFocus
        }
      }
      this.replacing = false
    }
    this.owned = owns
  }
  /**
   * Order matters: the menus have closed, focus goes back synchronously, and only then does the command run. The item was
   * enabled when the menu showed; when something changed since (a reload moved the selection, the server went), the
   * banner says so rather than the choice doing nothing.
   */
  private activate(item: ResolvedCommandItem, source: 'menubar' | 'context' | null): void {
    this.giveBack({ focus: this.restoreTarget, tab: this.restoreTab })
    if (source === 'menubar') this.options.onMenubarCommand?.(item.id)
    void this.runChosen(item.id, item.args, item.title).catch(onUnexpectedError)
  }
  private async runChosen(id: CommandId, args: CommandArgs | undefined, title?: string): Promise<boolean> {
    const revision = ++this.tabCommand
    const input = windows.inputRevision
    let before = this.chosenTab
    this.chosenTab = undefined
    const { commands } = this.options
    try {
      if (title === undefined) {
        if (this.refused(id, args)) return false
      } else if (!commands.isEnabled(id, args)) {
        if (!this.refused(id, args)) commands.reportError(unavailableMessage(title))
        return false
      }
      // Inline Rename captures its return destination when it starts, then waits for Enter or Escape.
      if (id === 'document.rename' && before) { this.giveBack(before); before = undefined }
      return await commands.execute(id, args, 'menu')
    } finally {
      if (before?.tab && revision === this.tabCommand && !this.ownsKeyboard() && !this.options.modalOpen()) {
        const { element } = before.tab, page = element.ownerDocument, active = page.activeElement
        // Dockview may focus the newly shown tab when the menu's tab disappears.
        if (page === windows.activeDocument() && (!active || active === page.body || element.contains(active)
          || (input === windows.inputRevision && active.matches('.dv-tab[data-document-tab]')))) this.giveBack(before)
      }
    }
  }
  /** Whether a chosen item does not apply and its command says why: what the menu is for was still being read as it showed. */
  private refused(id: CommandId, args: CommandArgs | undefined): boolean {
    const { commands } = this.options, reason = commands.isEnabled(id, args) ? undefined : commands.unavailableReason?.(id, args)
    if (!reason || !commands.reportWarning) return false
    commands.reportWarning(reason)
    return true
  }
  private closed(reason: CloseReason): void {
    this.tabbedIn = false
    this.tab = undefined
    this.scrolled = undefined
    this.marked?.removeAttribute('data-menu-target')
    if (this.marked && this.menuFor.getSnapshot() === this.marked) this.menuFor.set(undefined)
    this.marked = undefined
    // Activation restores focus itself, just before its command; a menu replacing this one keeps the original target.
    const dismissed = this.dismissed
    this.dismissed = undefined
    if (reason === 'activate') { this.chosenTab = dismissed; return }
    if (reason === 'replace') { if (dismissed) { this.restoreTarget = dismissed.focus; this.restoreTab = dismissed.tab } this.replacing = true; return }
    // `handleKeyDown` decides whether a shortcut leaves the tab focused, once it is.
    if (reason !== 'focus') this.giveBack(dismissed && reason !== 'shortcut' ? dismissed : { focus: this.restoreTarget, tab: this.restoreTab })
  }
  /** Returns focus. When that place was nowhere, or cannot have it any more, the document shown beside a tab pressed for its
   *  menu gets it: it would be nowhere, or still on that tab, which the next Backspace would close. A press that closed the
   *  menu has yet to focus what it lands on, which keeps the focus. */
  private giveBack({ focus, tab }: BeforeTabMenu): void {
    focusUnlessTaken(() => {
      this.options.focus.restore(focus)
      if (!tab || this.options.modalOpen()) return
      const now = this.options.focus.capture()
      if (now !== undefined && (now === focus || (!tab.element.contains(now as Node)
        && !(isElement(now) && now.matches('.dv-tab[data-document-tab]'))))) return
      this.options.focusBeside?.(tab)
      // A document that takes the focus a frame later: the tab must not hold it meanwhile.
      if (isElement(now) && this.options.focus.capture() === now) now.blur()
    })
    if (tab && !(isNode(focus) && tab.element.contains(focus))) this.leaveTab.emit(tab.element)
  }
  dispose(): void {
    this.tabCommand++
    for (const detach of [...this.detachers]) detach()
    this.native?.dispose()
    this.unmarkNative()
    this.menuFor.clear()
    this.controller.dispose()
    this.leaveTab.dispose()
    this.subscriptions.forEach(subscription => subscription.dispose())
    this.access.dispose()
  }
}
