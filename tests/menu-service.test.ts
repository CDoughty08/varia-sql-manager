import { afterEach, describe, expect, it, vi } from 'vitest'
import { actsOnTab } from '../src/shared/commands/catalog'
import type { Platform } from '../src/shared/commands/keybindings'
import type { ThemeSummary } from '../src/shared/theme/types'
import type { FocusAdapter } from '../src/renderer/src/core/focus'
import type { KeyDownEvent } from '../src/renderer/src/core/keybindings'
import { windows } from '../src/renderer/src/core/windows'
import { computeMenuState } from '../src/renderer/src/core/menu-state'
import { MenuService, themeMenuItems } from '../src/renderer/src/menus/MenuService'
import type { ResolvedMenuItem } from '../src/renderer/src/menus/resolve'
import { MenuTargetService } from '../src/renderer/src/menus/targets'
import { fakeDocument, FakeElement } from './fixtures/elements'
import { connectionInfo, connectionOptions, manualTimers, readyBackend, workbenchFixture } from './fixtures/workbench'
import { effectiveRules } from '../src/shared/commands/effective'
import { emptyShortcutFile } from '../src/shared/commands/shortcut-schema'

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

type FakeKey = KeyDownEvent & { prevented: boolean; stopped: boolean }
function key(value: string, modifiers: { ctrl?: boolean; shift?: boolean; alt?: boolean; meta?: boolean; repeat?: boolean } = {}): FakeKey {
  const event: FakeKey = {
    key: value, code: /^[a-z]$/i.test(value) ? `Key${value.toUpperCase()}` : value, ctrlKey: !!modifiers.ctrl, shiftKey: !!modifiers.shift, altKey: !!modifiers.alt, metaKey: !!modifiers.meta,
    repeat: !!modifiers.repeat, defaultPrevented: false, prevented: false, stopped: false,
    preventDefault: () => { event.prevented = true }, stopPropagation: () => { event.stopped = true }
  }
  return event
}
/** A menu service over the workbench fixture, with focus as a variable and every close, restore, and command recorded in order. */
function setup(options: { platform?: Platform } = {}) {
  const platform = options.platform ?? 'win32', state = { modal: false, findWidget: false, focused: 'editor' as unknown }
  const { timers, pending } = manualTimers()
  const fixture = workbenchFixture({ platform, modal: () => state.modal, timers })
  const order: string[] = []
  const focus: FocusAdapter = { capture: () => state.focused, restore: target => { order.push(`restore ${String(target)}`); state.focused = target } }
  const menus = new MenuService({ platform, commands: fixture.commands, context: fixture.context, keybindings: fixture.keybindings, theme: fixture.theme, focus, modalOpen: () => state.modal,
    findWidgetFocused: () => state.findWidget, timers })
  fixture.commands.onWillExecute(event => order.push(`execute ${event.id} from ${event.source}`))
  let owned = false
  menus.controller.subscribe(() => { if (owned && !menus.ownsKeyboard()) order.push('closed'); owned = menus.ownsKeyboard() })
  cleanups.push(() => { menus.dispose(); fixture.dispose() })
  return { fixture, menus, state, order, pending }
}
const indexOf = (items: readonly ResolvedMenuItem[], id: string) => items.findIndex(item => item.kind === 'command' ? item.id === id : item.kind === 'submenu' && item.key === id)
const titles = (items: readonly ResolvedMenuItem[]) => items.map(item => item.kind === 'separator' ? '-' : item.title)

describe('menu service', () => {
  it('resolves the title-bar menus from the catalogue, with the workbench\'s enablement and keys', () => {
    const { menus, fixture } = setup()
    fixture.documents.create('SQLQuery1.sql', '', 'master')
    const file = menus.resolve('file')
    expect(file.at(-1)).toMatchObject({ kind: 'command', id: 'window.close', title: 'Exit', keybinding: { text: 'Alt+F4' }, enabled: true })
    const connection = menus.resolve('query').find(item => item.key === 'query.connection')
    if (connection?.kind !== 'submenu') throw new Error('Query › Connection is missing')
    expect(connection.items.map(item => item.kind === 'command' ? [item.title, item.enabled] : '-')).toEqual([['Connect…', false], ['Disconnect', false], ['Disconnect All Queries', false], ['Reconnect…', false], '-', ['Change Connection…', true], ['Environment…', false]])
    fixture.api.push(readyBackend())
    expect(menus.resolve('query').find(item => item.key === 'query.connection')).toMatchObject({ items: [{ title: 'Connect…', enabled: true }, {}, {}, {}, {}, {}, {}] })
  })
  it('closes, returns focus, and only then runs the chosen command', () => {
    const { menus, state, order } = setup()
    menus.controller.openMenubar('file', { keyboard: true, focus: 'first' })
    // Focus moved into the menu; it goes back to the editor the menu was opened from.
    state.focused = 'menu item'
    const items = menus.controller.view.levels[0].items
    menus.controller.click(0, indexOf(items, 'file.new'))
    expect(order).toEqual(['closed', 'restore editor', 'execute file.new from menu'])
  })
  it('says so in the banner, and runs nothing, when a chosen item stopped being available after the menu opened', async () => {
    const { menus, fixture, order } = setup()
    const document = fixture.documents.create('SQLQuery1.sql', '', 'master')
    menus.controller.openMenubar('file', { keyboard: true, focus: 'first' })
    const items = menus.controller.view.levels[0].items
    expect(items[indexOf(items, 'file.save')]).toMatchObject({ enabled: true })
    await fixture.documents.close(document.id)
    menus.controller.click(0, indexOf(items, 'file.save'))
    expect(order).toEqual(['closed', 'restore editor'])
    expect(fixture.commands.getSnapshot().error).toBe('“Save” is no longer available: something changed after the menu opened.')
  })
  it('says why instead when the command knows, as one whose menu opened before it had read what it is for', async () => {
    const { menus, fixture } = setup()
    let reason: string | undefined
    vi.spyOn(fixture.commands, 'isEnabled').mockImplementation(() => !reason)
    vi.spyOn(fixture.commands, 'unavailableReason').mockImplementation(() => reason)
    menus.controller.openContext(menus.resolve('ssis.operation.context', { kind: 'ssisOperations', tabId: 't1' }), { kind: 'point', x: 0, y: 0 }, { keyboard: true, label: 'Operation' })
    const { items } = menus.controller.view.levels[0]
    expect(items[indexOf(items, 'ssis.stopOperation')]).toMatchObject({ enabled: true })
    reason = 'Operation 103 cannot be stopped.'
    menus.controller.click(0, indexOf(items, 'ssis.stopOperation'))
    expect(fixture.commands.getSnapshot()).toEqual({ error: reason, kind: 'warning' })
  })
  it('returns focus when the menus close without a choice, but not when one menu replaces another', () => {
    const { menus, state, order } = setup()
    menus.controller.focusMenubar('edit')
    state.focused = 'Edit button'
    expect(menus.handleKeyDown(key('Escape'))).toBe('consumed')
    expect(order).toEqual(['closed', 'restore editor'])
    order.length = 0
    menus.controller.openMenubar('file', { keyboard: false, focus: 'none' })
    state.focused = 'File menu'
    menus.controller.openContext(menus.resolve('edit'), { kind: 'point', x: 1, y: 1 }, { keyboard: false, label: 'Text field' })
    expect(menus.controller.view.source).toBe('context')
    menus.close('escape')
    expect(order).toEqual(['closed', 'closed', 'restore editor'])
  })
  it('closes before a command from anywhere else runs', async () => {
    const { menus, fixture, order } = setup()
    menus.controller.openMenubar('view', { keyboard: true, focus: 'first' })
    await fixture.commands.execute('file.new', undefined, 'keybinding')
    expect(order).toEqual(['closed', 'restore editor', 'execute file.new from keybinding'])
    // A native menu click (macOS) runs from 'menu' and leaves custom menus alone.
    menus.controller.openMenubar('view', { keyboard: true, focus: 'first' })
    await fixture.commands.execute('file.new', undefined, 'menu')
    expect(menus.ownsKeyboard()).toBe(true)
  })
  it('passes shortcuts through after closing, and consumes every other key while it owns the keyboard', () => {
    const { menus, order } = setup()
    expect(menus.handleKeyDown(key('ArrowDown'))).toBe('passthrough')
    menus.controller.focusMenubar('file')
    const right = key('ArrowRight')
    expect(menus.handleKeyDown(right)).toBe('consumed')
    expect([right.prevented, right.stopped, menus.controller.view.menubar.focused]).toEqual([true, true, 'edit'])
    const save = key('s', { ctrl: true })
    expect(menus.handleKeyDown(save)).toBe('passthrough')
    expect([save.prevented, menus.ownsKeyboard()]).toEqual([false, false])
    expect(order).toEqual(['closed', 'restore editor'])
    // Holding F10 does not toggle the menubar on every repeat.
    menus.controller.focusMenubar('file')
    expect(menus.handleKeyDown(key('F10', { repeat: true }))).toBe('consumed')
    expect(menus.ownsKeyboard()).toBe(true)
    expect(menus.handleKeyDown(key('F10'))).toBe('consumed')
    expect(menus.ownsKeyboard()).toBe(false)
  })
})

describe('menu access keys', () => {
  it('focuses the menubar with F10 and opens a menu with Alt and its letter, first item active', () => {
    const { menus } = setup()
    const f10 = key('F10')
    expect(menus.handleAccessKey('f10', f10)).toBe(true)
    expect([f10.prevented, f10.stopped]).toEqual([true, true])
    expect(menus.controller.view).toMatchObject({ levels: [], mnemonics: true, menubar: { focused: 'file', open: null } })
    menus.close('escape')
    expect(menus.handleAccessKey('alt+q', key('q', { alt: true }))).toBe(true)
    const [query] = menus.controller.view.levels
    expect(menus.controller.view).toMatchObject({ source: 'menubar', mnemonics: true, menubar: { focused: 'query', open: 'query' } })
    expect(query.items[query.active]).toMatchObject({ kind: 'submenu', title: 'Connection' })
    expect(titles(query.items)).toEqual(['Connection', 'Change Database…', '-', 'Execute', 'Execute Current Statement', 'Cancel Executing Query', 'Parse', 'Include Actual Execution Plan', 'Include Live Execution Plan', 'Display Estimated Execution Plan', 'Display Estimated Plan in Query Session', 'Include Client Statistics', 'Reset Client Statistics', '-', 'Ask Before Costly Queries in This Tab'])
  })
  it('opens Tools with Alt+T, where Options… opens the Options dialog once the stored settings are in', async () => {
    const { menus, fixture, order } = setup()
    expect(menus.handleAccessKey('alt+t', key('t', { alt: true }))).toBe(true)
    const [tools] = menus.controller.view.levels
    expect(menus.controller.view.menubar).toEqual({ focused: 'tools', open: 'tools' })
    expect(titles(tools.items)).toEqual(['Options…', '-', 'SSIS Saved Passwords…', 'SSIS Remote Execution Hosts…'])
    expect(tools.items[tools.active]).toMatchObject({ kind: 'command', id: 'preferences.options', enabled: true, mnemonic: 0 })
    expect(menus.handleKeyDown(key('o'))).toBe('consumed')
    expect(order).toEqual(['closed', 'restore editor', 'execute preferences.options from menu'])
    await vi.waitFor(() => expect(fixture.settings.dialog.getSnapshot()).toEqual({ open: true, page: 'environment.general' }))
    expect(fixture.api.getSettings).toHaveBeenCalledTimes(1)
  })
  it('leaves other keys alone, and Alt+W to Monaco\'s find widget', () => {
    const { menus, state } = setup()
    for (const [chord, event] of [['alt+x', key('x', { alt: true })], ['shift+alt+f', key('f', { alt: true, shift: true })], ['ctrl+f10', key('F10', { ctrl: true })]] as const) {
      expect(menus.handleAccessKey(chord, event), chord).toBe(false)
      expect(event.prevented, chord).toBe(false)
    }
    state.findWidget = true
    const altW = key('w', { alt: true })
    expect(menus.handleAccessKey('alt+w', altW)).toBe(false)
    expect([altW.prevented, menus.ownsKeyboard()]).toEqual([false, false])
    expect(menus.handleAccessKey('alt+v', key('v', { alt: true }))).toBe(true)
  })
  it('opens nothing behind a dialog, but still keeps the key from Windows\' system menu', () => {
    const { menus, state } = setup()
    state.modal = true
    for (const [chord, event] of [['f10', key('F10')], ['alt+f', key('f', { alt: true })]] as const) {
      expect(menus.handleAccessKey(chord, event), chord).toBe(true)
      // The dialog's own handlers still see the key.
      expect([event.prevented, event.stopped], chord).toEqual([true, false])
    }
    expect(menus.ownsKeyboard()).toBe(false)
  })
  it('works over the quick input, which closes as focus moves to the menubar', () => {
    const { menus, fixture } = setup()
    fixture.quickInput.show({ ariaLabel: 'Command Palette', placeholder: '', noun: 'commands', items: [], onDidAccept: () => {} })
    expect(fixture.context.getState().quickInputVisible).toBe(true)
    expect(menus.handleAccessKey('f10', key('F10'))).toBe(true)
    expect(menus.controller.view.menubar.focused).toBe('file')
  })
  it('toggles the menubar with a bare Alt tap, also over the quick input, but not behind a dialog', () => {
    const { menus, state, fixture, order } = setup()
    const altTap = () => { menus.noteKeyDown(key('Alt')); const up = key('Alt'); menus.handleKeyUp(up); return up }
    altTap()
    expect(menus.controller.view.menubar.focused).toBe('file')
    const leave = altTap()
    expect([menus.ownsKeyboard(), leave.prevented, leave.stopped]).toEqual([false, true, true])
    expect(order).toEqual(['closed', 'restore editor'])
    // An Alt tap also closes an open menu.
    menus.controller.openMenubar('edit', { keyboard: false, focus: 'none' })
    altTap()
    expect(menus.ownsKeyboard()).toBe(false)
    // Alt with another key in between is not a tap.
    menus.noteKeyDown(key('Alt'))
    menus.noteKeyDown(key('z', { alt: true }))
    menus.handleKeyUp(key('Alt'))
    expect(menus.ownsKeyboard()).toBe(false)
    state.modal = true
    altTap()
    expect(menus.ownsKeyboard()).toBe(false)
    state.modal = false
    // As F10 and Alt+letter do: the quick input closes as focus moves to the menubar.
    fixture.quickInput.show({ ariaLabel: 'Command Palette', placeholder: '', noun: 'commands', items: [], onDidAccept: () => {} })
    altTap()
    expect(menus.controller.view.menubar.focused).toBe('file')
  })
  it('does nothing on macOS, whose menu bar is native', () => {
    const { menus } = setup({ platform: 'darwin' })
    expect(menus.handleAccessKey('f10', key('F10'))).toBe(false)
    expect(menus.handleAccessKey('alt+f', key('f', { alt: true }))).toBe(false)
    menus.noteKeyDown(key('Alt'))
    menus.handleKeyUp(key('Alt'))
    expect(menus.ownsKeyboard()).toBe(false)
  })
})

/** A window that records the listeners MenuService attaches, and fires them. */
function fakeWindow() {
  const listeners = new Map<string, (event?: unknown) => void>()
  const document = { visibilityState: 'visible', addEventListener: (type: string, listener: () => void) => { listeners.set('document ' + type, listener) }, removeEventListener: (type: string) => { listeners.delete('document ' + type) } }
  const window = { document, addEventListener: (type: string, listener: () => void) => { listeners.set(type, listener) }, removeEventListener: (type: string) => { listeners.delete(type) } }
  return { window: window as unknown as Window, document, listeners, fire: (type: string, event: unknown = {}) => listeners.get(type)!(event) }
}

describe('menu window listeners', () => {
  /** An element inside the given containers (selectors as MenuService asks for them). */
  const element = (...containers: string[]) => ({ closest: (selectors: string) => selectors.split(', ').some(selector => containers.some(container => selector.endsWith(container))) ? {} : null })

  it('closes on a press outside the menus, the wheel outside a menu, resizing, blur, and hiding', () => {
    const { menus } = setup()
    const fake = fakeWindow()
    const attached = menus.attach(fake.window)
    const open = () => menus.controller.openMenubar('file', { keyboard: false, focus: 'none' })
    open()
    fake.fire('pointerdown', { target: element('.title-bar-menus') })
    fake.fire('pointerdown', { target: element('.menu-layer') })
    fake.fire('wheel', { target: element('.menu') })
    expect(menus.ownsKeyboard()).toBe(true)
    for (const [type, event] of [['pointerdown', { target: element() }], ['wheel', { target: element() }], ['resize', {}], ['blur', {}]] as const) {
      open()
      fake.fire(type, event)
      expect(menus.ownsKeyboard(), type).toBe(false)
    }
    open()
    // Nothing scrolls the title bar: a list that scrolls itself (a column profile whose figures arrive) leaves its menu open.
    fake.fire('scroll', { target: element() })
    expect(menus.ownsKeyboard()).toBe(true)
    fake.document.visibilityState = 'hidden'
    fake.fire('document visibilitychange')
    expect(menus.ownsKeyboard()).toBe(false)
    attached.dispose()
    expect(fake.listeners.size).toBe(0)
  })
  it('cancels a bare Alt tap on a pointer press, the wheel, focus moving, or blur, and remembers focus outside the menus', () => {
    const { menus, state, order } = setup()
    const fake = fakeWindow()
    menus.attach(fake.window)
    // Alt+wheel scrolls the editor faster; a window manager's Alt+drag moves focus out of the page and back.
    for (const type of ['pointerdown', 'wheel', 'focusin', 'blur']) {
      menus.noteKeyDown(key('Alt'))
      fake.fire(type, { target: element() })
      menus.handleKeyUp(key('Alt'))
      expect(menus.ownsKeyboard(), type).toBe(false)
    }
    state.focused = 'server field'
    fake.fire('focusin')
    // Focus in a transient surface (the quick input) is not remembered: the menus go back to the field before it.
    state.focused = undefined
    fake.fire('focusin')
    menus.controller.focusMenubar('file')
    menus.close('escape')
    expect(order).toEqual(['closed', 'restore server field'])
  })
  it('takes the keyboard when Tab reaches a menubar button, and lets Tab move on from it', () => {
    const { menus, state, order } = setup()
    const fake = fakeWindow()
    menus.attach(fake.window)
    const button = (id: string) => ({ closest: (selector: string) => selector === '.title-bar-menus [data-menu]' ? { getAttribute: () => id } : null })
    state.focused = 'toolbar button'
    fake.fire('focusin', { target: element() })
    // The button itself is never a place to return to (capture skips the menubar).
    state.focused = undefined
    fake.fire('focusin', { target: button('file') })
    expect(menus.controller.view).toMatchObject({ levels: [], mnemonics: true, menubar: { focused: 'file', open: null } })
    menus.handleKeyDown(key('ArrowRight'))
    expect(menus.controller.view.menubar.focused).toBe('edit')
    // Moving between buttons, the menubar already owns the keyboard.
    fake.fire('focusin', { target: button('edit') })
    menus.handleKeyDown(key('ArrowDown'))
    expect(menus.controller.view).toMatchObject({ source: 'menubar', menubar: { open: 'edit' } })
    menus.handleKeyDown(key('Escape'))
    menus.handleKeyDown(key('Escape'))
    expect(order).toEqual(['closed', 'restore toolbar button'])
    // Tab and Shift+Tab leave it as from any control: the browser moves focus on from the button, and nothing moves it
    // back, also after a menu opened and closed back to the button.
    for (const tab of [key('Tab'), key('Tab', { shift: true })]) {
      order.length = 0
      fake.fire('focusin', { target: button('file') })
      menus.handleKeyDown(key('ArrowDown'))
      menus.handleKeyDown(key('Escape'))
      expect(menus.controller.view.menubar.focused).toBe('file')
      expect(menus.handleKeyDown(tab)).toBe('passthrough')
      expect([tab.prevented, tab.stopped, menus.ownsKeyboard()]).toEqual([false, false, false])
      expect(order).toEqual(['closed'])
    }
    // Reached with F10 instead, the menubar gives focus back on Tab, as on Escape.
    order.length = 0
    menus.handleAccessKey('f10', key('F10'))
    const tab = key('Tab')
    expect(menus.handleKeyDown(tab)).toBe('consumed')
    expect(order).toEqual(['closed', 'restore toolbar button'])
    // Not behind a dialog.
    state.modal = true
    fake.fire('focusin', { target: button('view') })
    expect(menus.ownsKeyboard()).toBe(false)
  })
  it('lets the keys follow focus that leaves the focused menubar by itself, and leaves focus there', () => {
    const { menus, order } = setup()
    const fake = fakeWindow()
    menus.attach(fake.window)
    menus.handleAccessKey('f10', key('F10'))
    // Its own menus keep it.
    fake.fire('focusin', { target: element('.menu-layer') })
    expect(menus.ownsKeyboard()).toBe(true)
    // A screen reader or a script focuses the editor.
    fake.fire('focusin', { target: element() })
    expect(menus.ownsKeyboard()).toBe(false)
    expect(order).toEqual(['closed'])
    expect(menus.handleKeyDown(key('q'))).toBe('passthrough')
    // An open menu keeps the keyboard until it closes.
    menus.handleAccessKey('alt+q', key('q', { alt: true }))
    fake.fire('focusin', { target: element() })
    expect(menus.controller.view.menubar.open).toBe('query')
  })
  it('clears its timers and listeners when disposed', () => {
    const { menus, pending } = setup()
    const fake = fakeWindow()
    menus.attach(fake.window)
    menus.controller.openMenubar('view', { keyboard: false, focus: 'none' })
    const theme = indexOf(menus.controller.view.levels[0].items, 'view.theme')
    menus.controller.pointerEnterItem(0, theme, { x: 1, y: 1 })
    expect(pending.size).toBeGreaterThan(0)
    menus.dispose()
    expect([pending.size, fake.listeners.size, menus.ownsKeyboard()]).toEqual([0, 0, false])
  })
})

describe('View › Theme items', () => {
  const summary = (id: string, name: string, types: ThemeSummary['types'], source: ThemeSummary['source'] = 'user'): ThemeSummary => ({ id, name, source, types, usable: true, errors: 0, warnings: 0 })
  const theme = {
    preference: { version: 1 as const, mode: 'dark' as const, darkTheme: 'dusk', lightTheme: 'gone' },
    themes: [summary('varia-dark', 'Varia Dark', ['dark'], 'builtin'), summary('varia-light', 'Varia Light', ['light'], 'builtin'), summary('dusk', 'Dusk', ['dark'])]
  }
  it('choose modes and themes through preferences.setTheme, with the choice as arguments', () => {
    const items = themeMenuItems(theme)
    expect(items.slice(0, 3)).toEqual([
      { kind: 'command', key: 'theme.mode.dark', id: 'preferences.setTheme', title: 'Dark', mnemonic: 'd', checked: true, radio: true, enabled: true, args: { theme: { mode: 'dark' } } },
      { kind: 'command', key: 'theme.mode.light', id: 'preferences.setTheme', title: 'Light', mnemonic: 'l', checked: false, radio: true, enabled: true, args: { theme: { mode: 'light' } } },
      { kind: 'command', key: 'theme.mode.system', id: 'preferences.setTheme', title: 'Follow System', mnemonic: 's', checked: false, radio: true, enabled: true, args: { theme: { mode: 'system' } } }
    ])
    const [dark, light] = items.filter(item => item.kind === 'submenu')
    expect(dark).toMatchObject({ key: 'theme.dark', title: 'Dark Theme', mnemonic: 'k' })
    expect(dark.kind === 'submenu' && dark.items.map(item => item.kind === 'command' && [item.title, item.mnemonic, item.checked, item.args])).toEqual([
      ['Varia Dark', null, false, { theme: { darkTheme: 'varia-dark' } }], ['Dusk', null, true, { theme: { darkTheme: 'dusk' } }]
    ])
    // A chosen theme that is gone is shown, checked and disabled, with nothing to choose.
    expect(light.kind === 'submenu' && light.items.at(-1)).toEqual({ kind: 'command', key: 'theme.light.gone', id: 'preferences.setTheme', title: 'gone (missing: using Varia Light)', mnemonic: null, checked: true, radio: true, enabled: false })
    expect(items.slice(-3).map(item => item.kind === 'command' && [item.key, item.id, item.mnemonic])).toEqual([
      ['theme.create', 'preferences.createTheme', 't'], ['theme.openFolder', 'preferences.openThemesFolder', 'o'], ['theme.reload', 'preferences.reloadThemes', 'r']
    ])
  })
  it('apply a choice from the menu and show main\'s new state', async () => {
    const { menus, fixture } = setup()
    const view = menus.resolve('view'), submenu = view.find(item => item.key === 'view.theme')
    if (submenu?.kind !== 'submenu') throw new Error('View › Theme is missing')
    expect(titles(submenu.items)).toEqual(['Color Theme…', '-', 'Dark', 'Light', 'Follow System', '-', 'Dark Theme', 'Light Theme', '-', 'Create Custom Theme…', 'Open Themes Folder', 'Reload Themes'])
    const light = submenu.items[3]
    expect(light).toMatchObject({ kind: 'command', id: 'preferences.setTheme', args: { theme: { mode: 'light' } }, enabled: true, radio: true, checked: false })
    const state = { ...fixture.theme.state, preference: { ...fixture.theme.state.preference, mode: 'light' as const } }
    fixture.api.setThemePreference.mockResolvedValueOnce({ ok: true, value: state })
    if (light.kind !== 'command') throw new Error('Light is not a command')
    expect(await fixture.commands.execute(light.id, light.args, 'menu')).toBe(true)
    expect(fixture.api.setThemePreference).toHaveBeenCalledWith({ mode: 'light' })
    expect(fixture.theme.receive).toHaveBeenCalledWith(state)
    // Without a choice there is nothing to run; a failure reaches the command banner.
    expect(fixture.commands.isEnabled('preferences.setTheme')).toBe(false)
    expect(await fixture.commands.execute('preferences.setTheme', { theme: { mode: 'dark' } }, 'menu')).toBe(false)
    expect(fixture.commands.getSnapshot().error).toBe('Could not run “Preferences: Set Color Theme”: Not in this fixture.')
    vi.restoreAllMocks()
  })
})

describe('context menus', () => {
  /**
   * Context menus over fake elements: two query tabs, the editor, a dialog with a field, a password field, and a
   * button, and a field outside it. Focus is the fake document's; restores and commands are recorded in order.
   */
  function setup() {
    const state = { modal: false }
    const fixture = workbenchFixture({ modal: () => state.modal })
    const doc = fakeDocument(), make = (tag: string, init?: ConstructorParameters<typeof FakeElement>[2]) => new FakeElement(doc, tag, init)
    const first = fixture.documents.create('one.sql', 'SELECT 1', 'master'), second = fixture.documents.create('two.sql', 'SELECT 2', 'master')
    const tab = (id: string) => { const button = make('button', { className: 'tab-select' }); return { button, tab: make('div', { className: 'query-tab', attributes: { 'data-tab-id': id } }).append(button) } }
    const one = tab(first.id), two = tab(second.id)
    one.tab.rect = { left: 100, top: 40, right: 200, bottom: 68 }
    const line = make('span'), editor = make('div', { className: 'editor-host' }).append(line)
    const field = make('input', { value: 'localhost', selectionStart: 0, selectionEnd: 5 }), password = make('input', { type: 'password', value: 'secret', selectionStart: 0, selectionEnd: 6 })
    const dialog = make('form', { attributes: { 'aria-modal': 'true' } }).append(field, password, make('button'))
    const outside = make('input', { value: 'x' }), layer = make('div', { className: 'menu-layer' }).append(make('div', { className: 'menu-item' }))
    make('body').append(one.tab, two.tab, editor, dialog, outside, layer)
    const targets = new MenuTargetService({ editor: () => ({ container: editor.dom, tabId: fixture.documents.getSnapshot().activeId }), commandEnabled: () => true })
    for (const element of [one.tab, two.tab]) targets.register(element.dom, registered => ({ kind: 'documentTab', tabId: (registered as unknown as FakeElement).dataset.tabId }))
    const names = new Map<unknown, string>([[one.button, 'tab one'], [two.button, 'tab two'], [line, 'editor text'], [field, 'server field'], [password, 'password field'], [outside, 'outside field']])
    const order: string[] = []
    const focus: FocusAdapter = { capture: () => doc.activeElement ?? undefined, restore: target => { order.push(`restore ${names.get(target) ?? String(target)}`); (target as FakeElement | undefined)?.focus() } }
    const caret = { left: 300, top: 120, right: 300, bottom: 139 }
    const menus = new MenuService({ platform: 'win32', commands: fixture.commands, context: fixture.context, keybindings: fixture.keybindings, theme: fixture.theme, focus, modalOpen: () => state.modal,
      keyActsOnTab: event => { const command = fixture.keybindings.commandFor(event); return !!command && actsOnTab(command) },
      focusBeside: ({ id }) => { order.push(`beside ${id === first.id ? 'one' : 'two'}`); line.focus() },
      targets, editorCaret: () => caret, modalContains: element => dialog.contains(element as unknown as FakeElement) })
    fixture.commands.onWillExecute(event => order.push(`execute ${event.id} from ${event.source}`))
    cleanups.push(() => { menus.dispose(); fixture.dispose() })
    doc.activeElement = line
    const event = (target: FakeElement, x = 10, y = 20) => ({ target: target as unknown as EventTarget, clientX: x, clientY: y, prevented: false, preventDefault() { this.prevented = true } })
    return { fixture, menus, state, doc, order, one, two, line, editor, field, password, outside, layer, caret, event, first, second, targets }
  }
  const level = (menus: MenuService) => menus.controller.view.levels[0]
  const enablement = (items: readonly ResolvedMenuItem[]) => items.map(item => item.kind === 'command' ? `${item.title} ${item.enabled ? '+' : '-'}` : '-')

  it('returns to the editor when closing another tab moves focus to the remaining tab', async () => {
    const { fixture, menus, one, line, doc, event } = setup()
    const active = vi.spyOn(windows, 'activeDocument').mockReturnValue(doc as unknown as Document)
    try {
      const fake = fakeWindow()
      menus.attach(fake.window)
      fake.fire('pointerdown', { target: one.button.dom })
      doc.activeElement = one.button
      menus.openFromEvent(event(one.button))
      const shown = new FakeElement(doc, 'div', { className: 'dv-tab', attributes: { 'data-document-tab': '' } })
      vi.spyOn(fixture.commands, 'execute').mockImplementation(async () => { shown.focus(); return true })
      menus.controller.click(0, indexOf(level(menus).items, 'file.close'))
      await Promise.resolve()
      expect(doc.activeElement).toBe(line)
    } finally { active.mockRestore() }
  })

  it('opens at the pointer for what was right-clicked, focusing it first and outlining it while open', () => {
    const { menus, one, doc, order, event } = setup()
    const click = event(one.button, 120, 50)
    menus.openFromEvent(click)
    expect(click.prevented).toBe(true)
    expect(doc.activeElement).toBe(one.button)
    expect(menus.controller.view).toMatchObject({ source: 'context', mnemonics: false })
    expect(level(menus)).toMatchObject({ label: 'Query tab', active: -1, anchor: { kind: 'point', x: 120, y: 50 } })
    expect(enablement(level(menus).items)).toEqual(['Save +', 'Save As… +', '-', 'Close +', 'Close All But This +', 'Close to the Right +', 'Close All +', 'Reopen Closed Query -', '-', 'Copy Full Path -', 'Open Containing Folder -', '-', 'Pin Tab +', 'Move Left -', 'Move Right +', 'Rename Tab… +', '-', 'Increase Tab Stack Height -', 'Decrease Tab Stack Height -', '-', 'Split Right -', 'Split Down -', 'Move to Next Group -', 'Move to Previous Group -', 'Move into New Window -'])
    expect(one.tab.hasAttribute('data-menu-target')).toBe(true)
    menus.close('escape')
    expect(one.tab.hasAttribute('data-menu-target')).toBe(false)
    expect(order).toEqual(['restore editor text'])
  })
  it('gives focus back to where it was before a right-click on a tab, once its menu closes without a choice', () => {
    const { menus, one, two, line, outside, doc, order, event } = setup(), fake = fakeWindow()
    menus.attach(fake.window)
    /** Chromium gives the pressed tab the focus after the press, and before the menu's own event. */
    const rightClick = (tab: typeof one) => { fake.fire('pointerdown', { target: tab.button.dom }); doc.activeElement = tab.button; menus.openFromEvent(event(tab.button)) }
    rightClick(one)
    menus.close('escape')
    expect(doc.activeElement).toBe(line)
    // Another tab's menu right after the first: still the editor. So does a press elsewhere, which then moves focus itself.
    rightClick(one)
    rightClick(two)
    expect(doc.activeElement).toBe(two.button)
    menus.close('escape')
    expect(doc.activeElement).toBe(line)
    // A tab that had the focus before the click keeps it.
    doc.activeElement = one.button
    rightClick(one)
    menus.close('escape')
    expect(doc.activeElement).toBe(one.button)
    // A chosen command finds its tab focused, as before.
    doc.activeElement = outside
    order.length = 0
    rightClick(two)
    menus.controller.click(0, indexOf(level(menus).items, 'document.pin'))
    expect(order).toEqual(['restore tab two', 'execute document.pin from menu'])
    // The keyboard's menu belongs to the focused tab.
    doc.activeElement = one.button
    menus.openForElement(one.button.dom, { keyboard: true })
    menus.close('escape')
    expect(doc.activeElement).toBe(one.button)
  })
  it('gives the shown document the focus when nothing had it before a right-click on a tab, never leaving it on the tab', () => {
    const { menus, state, one, line, password, doc, order, event } = setup(), fake = fakeWindow()
    menus.attach(fake.window)
    const rightClick = (before: FakeElement | null) => {
      doc.activeElement = before
      fake.fire('pointerdown', { target: one.button.dom })
      doc.activeElement = one.button
      menus.openFromEvent(event(one.button))
      order.length = 0
    }
    rightClick(null)
    menus.close('escape')
    expect([order, doc.activeElement === line]).toEqual([['restore undefined', 'beside one'], true])
    // As before a shortcut that is not for a tab, and past the menu when the menubar replaces it.
    rightClick(null)
    menus.handleKeyDown(key('n', { ctrl: true }))
    expect([order.at(-1), doc.activeElement === line]).toEqual(['beside one', true])
    for (const leave of [() => menus.close('escape'), () => menus.controller.click(0, indexOf(level(menus).items, 'file.new'))]) {
      rightClick(null)
      menus.controller.menubarPointerDown('file', { x: 10, y: 10 })
      leave()
      expect([order.slice(0, 2), doc.activeElement === line]).toEqual([['restore undefined', 'beside one'], true])
    }
    // What had it can no longer take it.
    password.focus = () => {}
    rightClick(password)
    menus.close('escape')
    expect([order, doc.activeElement === line]).toEqual([['restore password field', 'beside one'], true])
    // A chosen command still finds its tab focused, a tab that had the focus keeps it, and a dialog open by then is left alone.
    rightClick(null)
    menus.controller.click(0, indexOf(level(menus).items, 'document.pin'))
    expect(order).toEqual(['restore tab one', 'execute document.pin from menu'])
    rightClick(one.button)
    menus.close('escape')
    expect(order).toEqual(['restore tab one'])
    rightClick(null)
    state.modal = true
    menus.close('blur')
    expect(order).toEqual(['restore undefined'])
  })
  it('leaves a shortcut pressed over a tab\'s menu to that tab when its command acts on one, and else gives focus back first', () => {
    const { menus, one, line, doc, event } = setup(), fake = fakeWindow()
    menus.attach(fake.window)
    /** What has the focus as the key's command runs: the names keep a failure readable. */
    const focused = () => doc.activeElement === one.button ? 'tab' : doc.activeElement === line ? 'editor' : 'elsewhere'
    const pressed = (...press: Parameters<typeof key>) => {
      doc.activeElement = line
      fake.fire('pointerdown', { target: one.button.dom })
      doc.activeElement = one.button
      menus.openFromEvent(event(one.button))
      expect([menus.handleKeyDown(key(...press)), menus.ownsKeyboard()]).toEqual(['passthrough', false])
      return focused()
    }
    expect(pressed('w', { ctrl: true })).toBe('tab')
    expect(pressed('s', { ctrl: true })).toBe('tab')
    // New Query, Switch Workspace, and a key with no command.
    expect(pressed('n', { ctrl: true })).toBe('editor')
    expect(pressed('w', { ctrl: true, shift: true })).toBe('editor')
    expect(pressed('j', { ctrl: true, alt: true })).toBe('editor')
    // The keyboard's menu belongs to the focused tab, whatever the key.
    doc.activeElement = one.button
    menus.openForElement(one.button.dom, { keyboard: true })
    menus.handleKeyDown(key('n', { ctrl: true }))
    expect(focused()).toBe('tab')
  })
  it('names the tab its menu is for while that is open, for a chord begun over it', () => {
    const { menus, one, two, line, first, second, event } = setup()
    expect(menus.menuTab()).toBeUndefined()
    menus.openFromEvent(event(one.button))
    expect(menus.menuTab()).toBe(first.id)
    menus.openFromEvent(event(two.button))
    expect(menus.menuTab()).toBe(second.id)
    menus.openFromEvent(event(line))
    expect(menus.menuTab()).toBeUndefined()
    menus.openFromEvent(event(one.button))
    menus.close('escape')
    expect(menus.menuTab()).toBeUndefined()
  })
  it('gives focus back past a tab\'s menu when the menubar replaces it', () => {
    const { menus, one, line, doc, event } = setup(), fake = fakeWindow()
    menus.attach(fake.window)
    fake.fire('pointerdown', { target: one.button.dom })
    doc.activeElement = one.button
    menus.openFromEvent(event(one.button))
    menus.controller.menubarPointerDown('file', { x: 10, y: 10 })
    expect(menus.controller.view.source).toBe('menubar')
    menus.close('escape')
    expect(doc.activeElement).toBe(line)
  })
  it('gives focus back in the window of the tab, when the press there came before its focus', () => {
    const { fixture, line, doc, targets } = setup(), front = fakeWindow(), back = fakeWindow()
    const popout = fakeDocument(), editor = new FakeElement(popout, 'span'), button = new FakeElement(popout, 'button')
    const tab = new FakeElement(popout, 'div', { className: 'query-tab' }).append(button)
    targets.register(tab.dom, () => ({ kind: 'documentTab', tabId: fixture.documents.getSnapshot().activeId, popout: true }))
    Object.assign(front.window, { document: Object.assign(doc, front.window.document) })
    Object.assign(back.window, { document: Object.assign(popout, back.window.document) })
    let used = popout
    vi.stubGlobal('HTMLElement', FakeElement)
    cleanups.push(() => { vi.unstubAllGlobals() })
    const restored: unknown[] = [], menus = new MenuService({ platform: 'win32', commands: fixture.commands, context: fixture.context, keybindings: fixture.keybindings, theme: fixture.theme, modalOpen: () => false, targets,
      focus: { capture: () => used.activeElement ?? undefined, restore: target => { restored.push(target) } } })
    cleanups.push(() => menus.dispose())
    for (const { window: view } of [front, back]) menus.attach(view)
    popout.activeElement = editor
    back.fire('focusin', { target: { closest: () => null } })
    used = doc
    expect(doc.activeElement).toBe(line)
    // The other window is still the one in use as the press arrives.
    back.fire('pointerdown', { target: button.dom })
    used = popout
    popout.activeElement = button
    menus.openFromEvent({ target: button as unknown as EventTarget, clientX: 1, clientY: 1, preventDefault() {} })
    menus.close('escape')
    expect([restored.length, restored[0] === editor]).toEqual([1, true])
  })
  it('runs a chosen command with the target as its arguments, after focus is back', async () => {
    const { menus, fixture, one, order, event, first } = setup()
    menus.openFromEvent(event(one.button))
    const items = level(menus).items
    expect(items[indexOf(items, 'file.closeOthers')]).toMatchObject({ args: { tabId: first.id, target: { kind: 'documentTab', tabId: first.id } } })
    menus.controller.click(0, indexOf(items, 'file.closeOthers'))
    expect(order).toEqual(['restore tab one', 'execute file.closeOthers from menu'])
    expect(one.tab.hasAttribute('data-menu-target')).toBe(false)
    await vi.waitFor(() => expect(fixture.documents.getSnapshot().documents.map(document => document.id)).toEqual([first.id]))
  })
  it('opens the focused element\'s menu from the keyboard, below it, first item active with access keys', () => {
    const { menus, one, line, doc, caret } = setup()
    doc.activeElement = one.button
    expect(menus.openForElement(one.button.dom, { keyboard: true })).toBe(true)
    expect(menus.controller.view.mnemonics).toBe(true)
    expect(level(menus)).toMatchObject({ active: 0, anchor: { kind: 'below', rect: { left: 108, top: 40, right: 200, bottom: 68 } } })
    menus.close('escape')
    // The query editor's menu opens below the caret line.
    doc.activeElement = line
    expect(menus.openForElement(line.dom, { keyboard: true })).toBe(true)
    expect(level(menus)).toMatchObject({ label: 'Query Editor', active: 0, anchor: { kind: 'below', rect: caret } })
    expect(level(menus).anchor).toHaveProperty('caret', true)
    expect(titles(level(menus).items)).toEqual(['Insert Snippet…', 'Surround With…', 'Quick Fix…', '-', 'Connection', '-', 'Go To Definition', 'Peek Definition', 'Open Definition in Peek Tab', '-', 'Execute', 'Execute Current Statement', 'Cancel Executing Query', 'Parse', 'Display Estimated Execution Plan', 'Display Estimated Plan in Query Session', '-', 'Query Hints', '-', 'Cut', 'Copy', 'Paste', '-', 'Toggle Brackets', 'Move Commas to Front', 'Move Commas to End', 'Format Document', 'Format With Profile…', '-', 'Command Palette…'])
    expect(menus.openForElement(null, { keyboard: true })).toBe(false)
  })
  it('opens a menu button\'s menu below it as a pointer menu from a click, and names what the open menu is for', () => {
    const { menus, one, doc } = setup()
    doc.activeElement = one.button
    expect(menus.menuFor.getSnapshot()).toBeUndefined()
    expect(menus.openForElement(one.button.dom, { keyboard: false })).toBe(true)
    expect(menus.controller.view.mnemonics).toBe(false)
    expect(level(menus)).toMatchObject({ active: -1, anchor: { kind: 'below', rect: { left: 108, top: 40, right: 200, bottom: 68 } } })
    expect(menus.menuFor.getSnapshot()).toBe(one.tab.dom)
    menus.close('escape')
    expect(menus.menuFor.getSnapshot()).toBeUndefined()
  })
  it('anchors a keyboard menu to the visible invoker when resolving its overflow entry hides the original element', () => {
    const { menus, one, doc, targets, first } = setup()
    const invoker = new FakeElement(doc, 'button')
    invoker.rect = { left: 200, top: 320, right: 420, bottom: 342 }
    targets.register(one.tab.dom, () => {
      one.tab.rect = { left: 0, top: 0, right: 0, bottom: 0 }
      return { kind: 'documentTab', tabId: first.id }
    }, () => invoker.dom)
    expect(menus.openForElement(one.button.dom, { keyboard: true })).toBe(true)
    expect(level(menus)).toMatchObject({ anchor: { kind: 'below', rect: { left: 208, top: 320, right: 420, bottom: 342 } } })
    menus.close('escape')
    expect(doc.activeElement).toBe(invoker)
  })
  it('opens a tree\'s menu from the keyboard for its active row, below that row, with focus left on the tree', async () => {
    const { menus, doc, fixture, targets } = setup()
    const fake = fakeWindow()
    menus.attach(fake.window)
    fixture.api.push(readyBackend())
    fixture.connections.add(connectionInfo('server-a'), connectionOptions)
    const root = fixture.explorer.rootIds[0]
    const row = new FakeElement(doc, 'div', { attributes: { id: `oe-${root}`, 'data-row-id': String(root) } }), other = new FakeElement(doc, 'div')
    row.rect = { left: 10, top: 100, right: 260, bottom: 122 }
    const tree = new FakeElement(doc, 'div', { attributes: { tabindex: '0', 'aria-activedescendant': `oe-${root}` } }).append(row)
    tree.rect = { left: 0, top: 50, right: 300, bottom: 400 }
    const view = Object.assign(tree, { scrollTop: 0, clientTop: 0, clientHeight: 350 })
    targets.register(row.dom, element => { const node = fixture.explorer.menuNode(Number(element.getAttribute('data-row-id'))); return node ? { kind: 'explorer', node } : null })
    targets.register(tree.dom, () => ({ kind: 'explorer' }))
    doc.activeElement = tree
    expect(menus.openForElement(tree.dom, { keyboard: true })).toBe(true)
    expect(level(menus)).toMatchObject({ label: 'Object Explorer', active: 0, anchor: { kind: 'below', rect: { left: 18, top: 100, right: 260, bottom: 122 } } })
    expect(titles(level(menus).items)).toEqual(['Connect…', 'Disconnect', 'Disconnect and Remove from Explorer', 'Environment…', '-', 'New Query', 'Activity Monitor', 'Search Objects…', 'New Cross-Engine SELECT…', 'View Recent Deadlocks…', '-', 'Copy Name', '-', 'Move Up', 'Move Down', '-', 'Refresh'])
    expect([row.hasAttribute('data-menu-target'), tree.hasAttribute('data-menu-target'), doc.activeElement]).toEqual([true, false, tree])
    expect(view.scrollTop).toBe(0)
    menus.close('escape')
    // A row scrolled out of the tree's view: the tree scrolls it back into view, and the menu stays within the tree.
    row.rect = { left: 10, top: 500, right: 260, bottom: 522 }
    expect(menus.openForElement(tree.dom, { keyboard: true })).toBe(true)
    expect(view.scrollTop).toBe(122)
    // Chromium dispatches that scroll's event with the next frame, once the menu shows: it does not close the menu.
    fake.fire('scroll', { target: tree.dom })
    expect(menus.ownsKeyboard()).toBe(true)
    expect(level(menus)).toMatchObject({ label: 'Object Explorer', anchor: { kind: 'below', rect: { left: 18, top: 400, right: 260, bottom: 400 } } })
    menus.close('escape')
    row.rect = { left: 10, top: -40, right: 260, bottom: -18 }
    expect(menus.openForElement(tree.dom, { keyboard: true })).toBe(true)
    expect(view.scrollTop).toBe(32)
    expect(level(menus)).toMatchObject({ anchor: { kind: 'below', rect: { left: 18, top: 50, right: 260, bottom: 50 } } })
    menus.close('escape')
    row.rect = { left: 10, top: 100, right: 260, bottom: 122 }
    // An active descendant outside the tree, or none, leaves the tree's own menu: the empty area's.
    tree.setAttribute('aria-activedescendant', 'elsewhere')
    doc.ids.set('elsewhere', other)
    expect(menus.openForElement(tree.dom, { keyboard: true })).toBe(true)
    expect(titles(level(menus).items)).toEqual(['Connect…', '-', 'Refresh'])
    expect(tree.hasAttribute('data-menu-target')).toBe(true)
  })
  it('stays open for a scroll made before it opened, and closes once what it is for scrolls', () => {
    const { menus, one, doc, event } = setup()
    const fake = fakeWindow()
    menus.attach(fake.window)
    const strip = Object.assign(one.tab.parentElement!, { scrollTop: 0, scrollLeft: 40 }), elsewhere = new FakeElement(doc, 'div')
    // A right-click just after a script or the wheel scrolled the tab into view: that scroll's event comes after the menu opened.
    menus.openFromEvent(event(one.button))
    fake.fire('scroll', { target: strip.dom })
    expect(menus.ownsKeyboard()).toBe(true)
    strip.scrollLeft = 56
    fake.fire('scroll', { target: strip.dom })
    expect(menus.ownsKeyboard()).toBe(false)
    // The wheel is the user scrolling now, wherever it is; a list elsewhere that scrolls itself moves nothing the menu is for.
    menus.openFromEvent(event(one.button))
    fake.fire('wheel', { target: strip.dom })
    expect(menus.ownsKeyboard()).toBe(false)
    menus.openFromEvent(event(one.button))
    Object.assign(elsewhere, { scrollTop: 0 })
    fake.fire('scroll', { target: elsewhere.dom })
    Object.assign(elsewhere, { scrollTop: 90 })
    fake.fire('scroll', { target: elsewhere.dom })
    expect(menus.ownsKeyboard()).toBe(true)
    fake.fire('wheel', { target: elsewhere.dom })
    expect(menus.ownsKeyboard()).toBe(false)
    // A menu opened again records the strip where it is now.
    menus.openFromEvent(event(one.button))
    fake.fire('scroll', { target: strip.dom })
    expect(menus.ownsKeyboard()).toBe(true)
    // A pre-open viewport scroll dispatches on `document` on the next frame: ignore it while the viewport has not moved since.
    const root = Object.assign(new FakeElement(doc, 'html'), { scrollTop: 0, scrollLeft: 240 })
    Object.assign(doc, { scrollingElement: root.dom })
    menus.openFromEvent(event(one.button))
    fake.fire('scroll', { target: doc as unknown as EventTarget })
    expect(menus.ownsKeyboard()).toBe(true)
    root.scrollLeft = 280
    fake.fire('scroll', { target: doc as unknown as EventTarget })
    expect(menus.ownsKeyboard()).toBe(false)
  })
  it('closes as a list inside what the menu is for scrolls what was pressed, not as it scrolls beside a pressed button', () => {
    const { menus, doc, event, targets } = setup()
    const fake = fakeWindow()
    menus.attach(fake.window)
    const card = new FakeElement(doc, 'div'), button = new FakeElement(doc, 'button')
    const list = Object.assign(new FakeElement(doc, 'div'), { scrollTop: 0, scrollLeft: 0 }).append(card)
    const panel = new FakeElement(doc, 'div').append(button, list)
    targets.register(panel.dom, () => ({ kind: 'dockTab', pane: 'explorer', popout: false }))
    for (const [pressed, open] of [[button, true], [card, false]] as const) {
      list.scrollTop = 0
      menus.openFromEvent(event(pressed))
      expect(menus.ownsKeyboard()).toBe(true)
      list.scrollTop = 80
      fake.fire('scroll', { target: list.dom })
      expect(menus.ownsKeyboard()).toBe(open)
      menus.close('escape')
    }
  })
  it('stays open as a text field scrolls back to its start, which Chromium does when the menu takes its focus', () => {
    const { menus, doc, event } = setup()
    const fake = fakeWindow()
    menus.attach(fake.window)
    const input = Object.assign(new FakeElement(doc, 'input'), { scrollTop: 0, scrollLeft: 128 })
    menus.openFromEvent(event(input))
    expect(menus.ownsKeyboard()).toBe(true)
    input.scrollLeft = 0
    fake.fire('scroll', { target: input.dom })
    expect(menus.ownsKeyboard()).toBe(true)
    // The wheel over the field is the user scrolling, as anywhere outside the menu.
    fake.fire('wheel', { target: input.dom })
    expect(menus.ownsKeyboard()).toBe(false)
  })
  it('opens a results grid\'s menu from the keyboard below its active cell, with focus in the grid', () => {
    const { menus, doc, first } = setup()
    const cell = new FakeElement(doc, 'div', { className: 'rg-c is-act', attributes: { role: 'gridcell' } })
    cell.rect = { left: 400, top: 300, right: 480, bottom: 324 }
    const grid = new FakeElement(doc, 'div', { attributes: { 'data-output-view': 'grid', 'data-tab-id': first.id, 'data-result-entry': 'e1', 'data-result-kind': 'rows' } }).append(cell)
    expect(menus.openForElement(grid.dom, { keyboard: true })).toBe(true)
    expect(level(menus)).toMatchObject({ label: 'Query output', active: 0, anchor: { kind: 'below', rect: { left: 408, top: 300, right: 480, bottom: 324 } } })
    expect(titles(level(menus).items)).toEqual(['Copy', 'Copy with Headers', 'Copy Special', 'Copy Column Name', '-', 'Preview Cell', '-', 'Select All', '-', 'Sort Ascending', 'Sort Descending', 'Then Sort', 'Clear Sort', 'Filter', 'Highlight', 'Compare with Previous Result', 'Compare Results…', 'Pin as Baseline…', 'Pivot', 'Transpose', '-', 'Fit Column', 'Columns', 'View', '-', 'Save Results As…', 'Export All Results to Excel…', '-', 'Close Just This Result', 'Close Results'])
    expect(doc.activeElement).toBe(grid)
    expect(grid.hasAttribute('data-menu-target')).toBe(false)
  })
  it('keeps a keyboard-opened grid menu open on a delayed scroll event from revealing its active cell, and closes on later scrolls', () => {
    const { menus, doc, first } = setup()
    const fake = fakeWindow()
    menus.attach(fake.window)
    const cell = new FakeElement(doc, 'div', { className: 'rg-c is-act', attributes: { role: 'gridcell' } })
    cell.rect = { left: 400, top: 300, right: 480, bottom: 324 }
    const scroller = Object.assign(new FakeElement(doc, 'div', { className: 'rg-scroll' }), { scrollTop: 24, scrollLeft: 0 }).append(cell)
    const grid = new FakeElement(doc, 'div', { attributes: { 'data-output-view': 'grid', 'data-tab-id': first.id, 'data-result-entry': 'e1', 'data-result-kind': 'rows' } }).append(scroller)
    expect(menus.openForElement(grid.dom, { keyboard: true })).toBe(true)
    // A delayed scroll event queued by GridView revealing the clicked cell before Shift+F10 has the same offsets.
    fake.fire('scroll', { target: scroller.dom })
    expect(menus.ownsKeyboard()).toBe(true)
    // A genuine scroll after the menu opened moves scrollTop and closes the menu.
    scroller.scrollTop = 64
    fake.fire('scroll', { target: scroller.dom })
    expect(menus.ownsKeyboard()).toBe(false)
  })
  it('ignores events in the menus themselves, and shows nothing (not even the browser\'s menu) where nothing has one', () => {
    const { menus, layer, event, doc } = setup()
    for (const target of [layer.children[0], new FakeElement(doc, 'div')]) {
      const click = event(target)
      menus.openFromEvent(click)
      expect(click.prevented).toBe(true)
      expect(menus.ownsKeyboard()).toBe(false)
    }
  })
  it('gives text fields Undo, the clipboard, Delete, and Select All, by what the field allows', () => {
    const { menus, outside, password, state, doc, event } = setup()
    menus.openFromEvent(event(outside))
    expect(level(menus).label).toBe('Text field')
    expect(enablement(level(menus).items)).toEqual(['Undo +', 'Redo +', '-', 'Cut -', 'Copy -', 'Paste +', 'Delete -', '-', 'Select All +'])
    expect(level(menus).items.find(item => item.kind === 'command' && item.id === 'edit.copy')).toMatchObject({ args: { target: { kind: 'input', element: outside, hasSelection: false } } })
    // The field is outlined while its menu is open, since its selection does not show without focus.
    expect(outside.hasAttribute('data-menu-target')).toBe(true)
    menus.close('escape')
    expect(outside.hasAttribute('data-menu-target')).toBe(false)
    state.modal = true
    menus.openFromEvent(event(password))
    expect(doc.activeElement).toBe(password)
    // Nothing is copied out of a password field.
    expect(enablement(level(menus).items)).toEqual(['Undo +', 'Redo +', '-', 'Cut -', 'Copy -', 'Paste +', 'Delete +', '-', 'Select All +'])
  })
  it('opens only for text fields of the open dialog while a dialog is open', () => {
    const { menus, state, field, outside, one, line, event, order } = setup()
    state.modal = true
    for (const target of [outside, one.button, line]) {
      menus.openFromEvent(event(target))
      expect(menus.ownsKeyboard()).toBe(false)
    }
    expect(menus.openForElement(field.dom, { keyboard: true })).toBe(true)
    const items = level(menus).items
    expect(items[indexOf(items, 'edit.cut')]).toMatchObject({ enabled: true })
    // Cut runs behind the dialog: it is a text-editing command, and focus is back in the field first.
    menus.controller.click(0, indexOf(items, 'edit.cut'))
    expect(order).toEqual(['restore server field', 'execute edit.cut from menu'])
  })
  it('opens nothing when everything in the menu is hidden', () => {
    const { fixture, doc, event } = setup()
    const background = new FakeElement(doc, 'div'), targets = new MenuTargetService()
    targets.register(background.dom, () => ({ kind: 'explorer' }))
    const menus = new MenuService({ platform: 'win32', commands: fixture.commands, context: fixture.context, keybindings: fixture.keybindings, theme: fixture.theme,
      focus: { capture: () => undefined, restore: () => {} }, modalOpen: () => false, targets })
    cleanups.push(() => menus.dispose())
    // Every context menu has items for some target today, so resolution is made to hide them all.
    vi.spyOn(menus, 'resolve').mockReturnValue([{ kind: 'separator', key: 'sep:0' }])
    expect(menus.openForElement(background.dom, { keyboard: true })).toBe(false)
    menus.openFromEvent(event(background))
    expect([menus.ownsKeyboard(), background.hasAttribute('data-menu-target')]).toEqual([false, false])
  })
  it('opens from the window\'s contextmenu event, and stops listening when detached', () => {
    const { menus, one, event } = setup()
    const listeners = new Map<string, (event: unknown) => void>()
    const document = { addEventListener: () => {}, removeEventListener: () => {} }
    const window = { document, addEventListener: (type: string, listener: (event: unknown) => void) => { listeners.set(type, listener) }, removeEventListener: (type: string) => { listeners.delete(type) } }
    const attached = menus.attach(window as unknown as Window)
    listeners.get('contextmenu')!(event(one.button))
    expect(level(menus).label).toBe('Query tab')
    attached.dispose()
    expect(listeners.has('contextmenu')).toBe(false)
  })
  it('runs onMenubarOpen before resolving, runs onMenubarCommand after restoring focus, and never restores a popout element from Main menubar', () => {
    const { fixture, one, targets, event } = setup()
    const order: string[] = []
    const menus = new MenuService({
      platform: 'win32', commands: fixture.commands, context: fixture.context, keybindings: fixture.keybindings, theme: fixture.theme,
      focus: { capture: () => 'saved', restore: target => { order.push(`restore:${target}`) } },
      modalOpen: () => false, targets,
      menubarRect: () => ({ left: 0, top: 0, right: 40, bottom: 24, width: 40, height: 24 }),
      onMenubarOpen: id => { order.push(`open:${id}`) },
      onMenubarCommand: id => { order.push(`menubar:${id}`) }
    })
    cleanups.push(() => menus.dispose())
    const stopExec = fixture.commands.onWillExecute(({ id, source }) => { order.push(`exec:${id}:${source}`) })
    cleanups.push(() => stopExec.dispose())

    menus.controller.menubarPointerDown('window', { x: 10, y: 10 })
    menus.controller.menubarPointerEnter('file')
    const fileItems = menus.controller.view.levels[0]!.items
    menus.controller.click(0, indexOf(fileItems, 'file.new'))
    expect(order).toEqual(['open:window', 'open:file', 'restore:saved', 'menubar:file.new', 'exec:file.new:menu'])

    order.length = 0
    menus.openFromEvent(event(one.button))
    const ctxItems = menus.controller.view.levels[0]!.items
    const ctxIndex = ctxItems.findIndex(item => item.kind === 'command' && item.enabled)
    expect(ctxIndex).toBeGreaterThanOrEqual(0)
    menus.controller.click(0, ctxIndex)
    expect(order.some(entry => entry.startsWith('exec:'))).toBe(true)
    expect(order.some(entry => entry.startsWith('menubar:'))).toBe(false)

    // Cross-document focus isolation: a popout element focused before clicking Main's menubar must never become Main's restoreTarget.
    const mainDoc = fakeDocument()
    const popDoc = fakeDocument()
    const popField = new FakeElement(popDoc, 'input')
    vi.stubGlobal('HTMLElement', FakeElement)
    vi.stubGlobal('document', mainDoc)
    try {
      const restored: unknown[] = []
      let currentFocus: unknown = popField.dom
      const isolated = new MenuService({
        platform: 'win32', commands: fixture.commands, context: fixture.context, keybindings: fixture.keybindings, theme: fixture.theme,
        focus: { capture: () => currentFocus, restore: target => { restored.push(target) } },
        modalOpen: () => false, targets,
        menubarRect: () => ({ left: 0, top: 0, right: 40, bottom: 24, width: 40, height: 24 })
      })
      cleanups.push(() => isolated.dispose())
      const popListeners = new Map<string, (e: unknown) => void>()
      const popWin = { document: Object.assign(popDoc, { addEventListener: () => {}, removeEventListener: () => {} }), addEventListener: (t: string, fn: (e: unknown) => void) => popListeners.set(t, fn), removeEventListener: () => {} }
      const detachPop = isolated.attach(popWin as unknown as Window)
      cleanups.push(() => detachPop.dispose())
      popListeners.get('focusin')?.({ target: { closest: () => null } })
      currentFocus = undefined
      isolated.controller.menubarPointerDown('file', { x: 10, y: 10 })
      expect(isolated.restoreElement()).toBeUndefined()
      isolated.close('escape')
      expect(restored).toEqual([undefined])

      // Cross-document menu replacement: replacing an open popout context menu with Main's menubar must NOT retain popField.
      restored.length = 0
      const popTargets = new MenuTargetService()
      popTargets.register(popField.dom, () => ({ kind: 'documentTab', tabId: fixture.documents.getSnapshot().activeId, popout: true }))
      const repl = new MenuService({
        platform: 'win32', commands: fixture.commands, context: fixture.context, keybindings: fixture.keybindings, theme: fixture.theme,
        focus: { capture: () => currentFocus, restore: target => { restored.push(target) } },
        modalOpen: () => false, targets: popTargets,
        menubarRect: () => ({ left: 0, top: 0, right: 40, bottom: 24, width: 40, height: 24 })
      })
      cleanups.push(() => repl.dispose())
      currentFocus = popField.dom
      repl.openFromEvent(event(popField))
      expect(repl.restoreElement()).toBe(popField.dom)
      repl.controller.menubarPointerDown('file', { x: 10, y: 10 })
      expect(repl.restoreElement()).toBeUndefined()
      repl.close('escape')
      expect(restored).toEqual([undefined])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('resolves Window split/join enablement for main\'s shown document via menubarCommandArgs and computeMenuState without switching activeId', () => {
    const { fixture, doc, line } = setup()
    const third = fixture.documents.create('three.sql', 'SELECT 3', 'master')
    // Pop third out alone into its own window while first + second share Main's group, and leave third active.
    const host = {
      move: vi.fn(),
      focusGroup: vi.fn(),
      join: vi.fn(),
      capture: () => undefined,
      restore: () => {},
      focusedDocument: () => undefined,
      focusTab: () => {}
    }
    const detachHost = fixture.editorGroups.attach(host)
    cleanups.push(() => detachHost.dispose())
    fixture.editorGroups.update({
      groups: [
        { id: 'main:g1', documents: [fixture.documents.getSnapshot().documents[0].id, fixture.documents.getSnapshot().documents[1].id], active: fixture.documents.getSnapshot().documents[1].id, activeInWindow: true },
        { id: 'w1:g1', documents: [third.id], active: third.id, windowId: 'w1', activeInWindow: true }
      ],
      activeGroup: 'w1:g1'
    })
    fixture.documents.activate(third.id)
    const mainShown = fixture.documents.getSnapshot().documents[1].id
    const windowGroupCommands = new Set(['editor.splitRight', 'editor.splitDown', 'editor.joinGroups'])
    const menus = new MenuService({
      platform: 'win32', commands: fixture.commands, context: fixture.context, keybindings: fixture.keybindings, theme: fixture.theme,
      focus: { capture: () => line, restore: () => {} },
      modalOpen: () => false,
      menubarCommandArgs: (menu, id) => menu === 'window' && windowGroupCommands.has(id) ? { tabId: mainShown } : undefined
    })
    cleanups.push(() => menus.dispose())
    const windowItems = menus.resolve('window')
    const item = (id: string) => windowItems.find(entry => entry.kind === 'command' && entry.id === id)
    expect(item('editor.splitRight')).toMatchObject({ enabled: true, args: { tabId: mainShown } })
    expect(item('editor.splitDown')).toMatchObject({ enabled: true, args: { tabId: mainShown } })
    expect(item('editor.joinGroups')).toMatchObject({ enabled: false, args: { tabId: mainShown } })
    const nextItem = item('document.next')
    expect(nextItem).toMatchObject({ enabled: true })
    expect(nextItem?.kind === 'command' ? nextItem.args?.tabId : undefined).toBeUndefined()
    // Active document stays on the popped-out query while Window menu resolves.
    expect(fixture.documents.getSnapshot().activeId).toBe(third.id)

    // Native menu state (macOS MenuStatePublisher) gets the same enablement via commandArgs.
    const withoutArgs = computeMenuState(fixture.commands)
    expect(withoutArgs.disabled).toContain('editor.splitRight')
    expect(withoutArgs.disabled).toContain('editor.splitDown')
    const withArgs = computeMenuState(fixture.commands, undefined, id => windowGroupCommands.has(id) ? { tabId: mainShown } : undefined)
    expect(withArgs.disabled).not.toContain('editor.splitRight')
    expect(withArgs.disabled).not.toContain('editor.splitDown')

    // Split Main into two groups while third remains active in popout: Join All Editor Groups enables for Main's window.
    fixture.editorGroups.update({
      groups: [
        { id: 'main:g1', documents: [fixture.documents.getSnapshot().documents[0].id], active: fixture.documents.getSnapshot().documents[0].id },
        { id: 'main:g2', documents: [mainShown], active: mainShown, activeInWindow: true },
        { id: 'w1:g1', documents: [third.id], active: third.id, windowId: 'w1', activeInWindow: true }
      ],
      activeGroup: 'w1:g1'
    })
    const splitWindowItems = menus.resolve('window')
    expect(splitWindowItems.find(entry => entry.kind === 'command' && entry.id === 'editor.splitRight')).toMatchObject({ enabled: false, args: { tabId: mainShown } })
    expect(splitWindowItems.find(entry => entry.kind === 'command' && entry.id === 'editor.joinGroups')).toMatchObject({ enabled: true, args: { tabId: mainShown } })
    expect(doc.activeElement).toBe(line)
  })
})

describe('menu service with remapped keys', () => {
  it.each(['win32', 'darwin'] as const)('labels items with the effective rules once they change, on %s', platform => {
    const { menus, fixture } = setup({ platform })
    const newQuery = () => menus.resolve('file').find(item => item.kind === 'command' && item.id === 'file.new')
    expect(newQuery()).toMatchObject({ keybinding: { text: platform === 'darwin' ? '⌘N' : 'Ctrl+N' } })
    const effective = effectiveRules(platform, { ...emptyShortcutFile, bindings: [{ command: 'file.new', key: 'mod+n', remove: true }, { command: 'file.new', key: 'mod+shift+f9' }] })
    fixture.keybindings.setRules(effective.rules)
    expect(newQuery()).toMatchObject({ keybinding: { text: platform === 'darwin' ? '⇧⌘F9' : 'Ctrl+Shift+F9' } })
    // A removal with nothing in its place leaves the item without a key.
    fixture.keybindings.setRules(effectiveRules(platform, { ...emptyShortcutFile, bindings: [{ command: 'file.new', key: 'mod+n', remove: true }] }).rules)
    const item = newQuery()
    expect(item?.kind === 'command' && item.keybinding).toBeFalsy()
  })
})
