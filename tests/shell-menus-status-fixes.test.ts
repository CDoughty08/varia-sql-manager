// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { contextRecord } from '../src/shared/commands/context-keys'
import { defaultSettings } from '../src/shared/settings/catalog'
import { builtinThemes } from '../src/shared/theme/palette'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import type { ThemeState } from '../src/shared/theme/types'
import { CommandService } from '../src/renderer/src/core/commands'
import { NotificationService } from '../src/renderer/src/core/notifications'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { themeContribution } from '../src/renderer/src/contributions/theme'
import BackendBanner from '../src/renderer/src/BackendBanner'
import { DockingGuides, guideCells } from '../src/renderer/src/docking-guides'
import EditorStatus, { sqlStatusChip } from '../src/renderer/src/EditorStatus'
import ServerDropLayer, { bindServerDrop } from '../src/renderer/src/editor-groups/ServerDropLayer'
import { ServerDropService } from '../src/renderer/src/editor-groups/server-drop'
import { serverConnectionStatus } from '../src/renderer/src/explorer/connection-state'
import { rowDescription, rowTooltip } from '../src/renderer/src/explorer/ExplorerRow'
import type { TreeNode } from '../src/renderer/src/explorer/tree-model'
import NotificationBell from '../src/renderer/src/kit/NotificationBell'
import Toasts from '../src/renderer/src/kit/Toasts'
import { MenuController } from '../src/renderer/src/menus/MenuController'
import MenuLayer from '../src/renderer/src/menus/MenuLayer'
import { resolveMenu } from '../src/renderer/src/menus/resolve'
import { argsFor, targetKeys } from '../src/renderer/src/menus/targets'
import { lostHint } from '../src/renderer/src/query-context'
import OutputPane from '../src/renderer/src/results/OutputPane'
import MemoryIndicator from '../src/renderer/src/results/MemoryIndicator'
import { BackendStateService } from '../src/renderer/src/services/backend'
import { ConnectionService } from '../src/renderer/src/services/connections'
import { EditorStatusService } from '../src/renderer/src/services/editor-status'
import { CommandCentre } from '../src/renderer/src/ShellToolbar'
import TitleBar from '../src/renderer/src/TitleBar'
import { stylesheetRules } from './fixtures/css-rules'
import { backendApi, connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(cleanup => cleanup())
  vi.restoreAllMocks()
})

function mount(element: ReturnType<typeof createElement>) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanups.push(() => {
    act(() => { root.unmount() })
    host.remove()
  })
  return {
    host,
    render: (next = element) => act(async () => { root.render(next) })
  }
}

describe('Batch 4 UI fixes (title bar, menus, docking, status bar, notifications)', () => {
  it('UI-134: colors only the SQL status chip icon for error and warning tones while leaving text neutral', () => {
    expect(sqlStatusChip({ label: 'IntelliSense', detail: '' }, { label: 'SQL: 1 error', detail: '' })).toMatchObject({ icon: 'error', tone: 'error' })
    expect(sqlStatusChip({ label: 'IntelliSense', detail: '' }, { label: 'SQL: 1 warning', detail: '' })).toMatchObject({ icon: 'warning', tone: 'warning' })
    expect(sqlStatusChip({ label: 'IntelliSense', detail: '' }, { label: 'SQL analysis incomplete', detail: '' })).toMatchObject({ icon: 'warning', tone: 'warning' })
    expect(sqlStatusChip({ label: 'IntelliSense unavailable', detail: '' }, undefined)).toMatchObject({ icon: 'warning', tone: 'warning' })

    const rules = stylesheetRules()
    const errorRule = rules.find(rule => rule.selector === '.editor-status-sql[data-tone="error"]:not([aria-expanded="true"]) > [data-icon]')
    const warningRule = rules.find(rule => rule.selector === '.editor-status-sql[data-tone="warning"]:not([aria-expanded="true"]) > [data-icon]')
    expect(errorRule?.declarations).toEqual([{ property: 'color', value: 'var(--varia-errorForeground)' }])
    expect(warningRule?.declarations).toEqual([{ property: 'color', value: 'var(--varia-warningForeground)' }])
    // Ensure the button itself does not override its text color for error/warning tones.
    expect(rules.some(rule => rule.selector === '.editor-status-sql[data-tone="error"]')).toBe(false)
    expect(rules.some(rule => rule.selector === '.editor-status-sql[data-tone="warning"]')).toBe(false)
  })

  it('UI-164: Reload Themes shows a transient info notification on clean reload and skips it when a warning notice exists', async () => {
    const commands = new CommandService({ state: () => contextRecord('win32', {}), modalOpen: () => false })
    const notifications = new NotificationService()
    const cleanState: ThemeState = {
      revision: 1,
      preference: { version: 1, mode: 'dark', darkTheme: builtinThemes.dark.id, lightTheme: builtinThemes.light.id },
      active: resolveBuiltin('dark'),
      fallback: false,
      themes: [],
      problems: [],
      problemsOmitted: 0,
      noticeId: 0
    }
    let nextState = cleanState
    const theme = {
      get state() { return nextState },
      preview: vi.fn(),
      endPreview: vi.fn(),
      receive: vi.fn(),
      openFolder: vi.fn(async () => {}),
      reload: vi.fn(async () => nextState)
    }
    const contribution = themeContribution({ commands, quickInput: {} as Workbench['quickInput'], theme, notifications }, {
      previewTheme: vi.fn(),
      setThemePreference: vi.fn(),
      createCustomTheme: vi.fn()
    })
    cleanups.push(() => { contribution.dispose(); commands.dispose(); notifications.dispose() })

    await commands.execute('preferences.reloadThemes', undefined, 'palette')
    expect(notifications.getSnapshot().visible).toMatchObject([{ severity: 'info', message: 'Themes reloaded.', key: 'theme:reloaded' }])

    notifications.clear()
    nextState = { ...cleanState, notice: 'Reloaded 1 theme; 1 has problems.', noticeId: 1 }
    await commands.execute('preferences.reloadThemes', undefined, 'palette')
    expect(notifications.getSnapshot().visible).toEqual([])
  })

  it('UI-167: greyed Object Explorer menu items carry the unavailable reason as title and aria-description', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.connections.add(connectionInfo('srv-1', 1), { server: 'srv-1', database: 'master', authentication: 'windows', trustServerCertificate: false })
    const offlineDb = {
      id: 42,
      kind: 'database' as const,
      connectionId: 'srv-1',
      label: 'Archive',
      lost: false,
      engine: 'box' as const,
      ref: { type: 'object' as const, object: { kind: 'database' as const, name: 'Archive' } },
      database: { state: 6, userAccess: 0, readOnly: false, standby: false }
    }
    const target = { kind: 'explorer' as const, node: offlineDb }
    const items = resolveMenu('explorer.context', {
      platform: 'win32',
      state: {
        ...fixture.context.getState(),
        explorerActionRename: 'disabled',
        explorerActionTakeOffline: 'disabled',
        explorerActionBringOnline: 'enabled'
      },
      target: targetKeys(target),
      args: argsFor(target),
      commands: fixture.commands,
      keybindings: fixture.keybindings
    })
    const rename = items.find(item => item.kind === 'command' && item.id === 'explorer.rename')
    expect(rename).toMatchObject({ kind: 'command', enabled: false, reason: 'Rename is unavailable: the database must be online to be renamed.' })
    const tasks = items.find(item => item.kind === 'submenu' && item.title === 'Tasks')
    expect(tasks?.kind).toBe('submenu')
    const takeOffline = tasks?.kind === 'submenu' ? tasks.items.find(item => item.kind === 'command' && item.id === 'explorer.takeOffline') : undefined
    expect(takeOffline).toMatchObject({ kind: 'command', enabled: false, reason: 'Take Offline is unavailable: the database is offline.' })

    const controller = new MenuController({
      menubar: () => [],
      menubarRect: () => ({ left: 0, top: 0, right: 40, bottom: 28 }),
      activate: () => {},
      closed: () => {}
    })
    cleanups.push(() => controller.dispose())
    controller.openContext(items, { kind: 'point', x: 10, y: 10 }, { keyboard: false, label: 'Database' })
    const workbench = {
      menus: { controller, surfaceDocument: () => document, close: () => {} },
      commands: fixture.commands
    } as unknown as Workbench
    const { render } = mount(createElement(WorkbenchProvider, { workbench, children: createElement(MenuLayer) }))
    await render()
    const row = [...document.body.querySelectorAll<HTMLElement>('.menu-item[aria-disabled="true"]')].find(el => el.textContent?.includes('Rename'))
    expect(row?.getAttribute('title')).toBe('Rename is unavailable: the database must be online to be renamed.')
    expect(row?.getAttribute('aria-description')).toBe('Rename is unavailable: the database must be online to be renamed.')
  })

  it('UI-170: queued error behind three warnings turns the bell red and names waiting errors below the stack', async () => {
    const notifications = new NotificationService()
    cleanups.push(() => notifications.dispose())
    for (let i = 0; i < 3; i++) {
      notifications.notify({ severity: 'warning', message: `Warning ${i}`, actions: [{ label: 'Act', run: () => {} }] })
    }
    notifications.notify({ severity: 'error', message: 'Something broke.' })

    const snap = notifications.getSnapshot()
    expect(snap.visible).toHaveLength(3)
    expect(snap.queued).toBe(1)
    expect(snap.queuedErrors).toBe(1)
    expect(snap.highestSeverity).toBe('error')

    const workbench = { notifications } as unknown as Workbench
    const { host, render } = mount(createElement(WorkbenchProvider, { workbench, children: createElement(NotificationBell) }))
    await render()
    expect(host.querySelector('.notification-bell')?.getAttribute('data-tone')).toBe('error')

    const markup = renderToStaticMarkup(createElement(Toasts, { snapshot: snap, notifications }))
    expect(markup).toContain('1 more notification, 1 error')
    expect(markup).toContain('toast-more-icon')

    await act(async () => { notifications.notify({ severity: 'error', message: 'Second error.' }) })
    const markup2 = renderToStaticMarkup(createElement(Toasts, { snapshot: notifications.getSnapshot(), notifications }))
    expect(markup2).toContain('2 more notifications, 2 errors')
  })

  it('UI-171: TitleBar marks the keyboard-focused menubar button with data-menubar-focused and styles it like :focus-visible', async () => {
    const controller = new MenuController({
      menubar: () => [{ kind: 'command', key: 'file.new', id: 'file.new', title: 'New Query', mnemonic: 0, enabled: true }],
      menubarRect: () => ({ left: 0, top: 0, right: 40, bottom: 28 }),
      activate: () => {},
      closed: () => {}
    })
    const workbench = {
      platform: 'win32' as const,
      workspace: new SnapshotStore({ active: 'sql' as const, ssisEnabled: true }),
      menus: {
        controller,
        access: new SnapshotStore({ altHeld: false }),
        toggleMenubarMenu: () => {}
      }
    } as unknown as Workbench
    cleanups.push(() => controller.dispose())
    const { host, render } = mount(createElement(WorkbenchProvider, { workbench, children: createElement(TitleBar, { title: 'Varia' }) }))
    await render()

    const fileBtn = () => host.querySelector<HTMLButtonElement>('#menubar-file')!
    expect(fileBtn().hasAttribute('data-menubar-focused')).toBe(false)

    await act(async () => { controller.focusMenubar('file') })
    expect(fileBtn().hasAttribute('data-menubar-focused')).toBe(true)

    await act(async () => { controller.openMenubar('file', { keyboard: true, focus: 'first' }) })
    expect(fileBtn().hasAttribute('data-menubar-focused')).toBe(false)

    const rules = stylesheetRules()
    expect(rules.some(rule => rule.selector.includes('.title-bar-menus button[data-menubar-focused]') && rule.declarations.some(d => d.property === 'background' && d.value === 'var(--varia-menubar-selectionBackground)'))).toBe(true)
    expect(rules.some(rule => rule.selector.includes('.title-bar-menus button[data-menubar-focused]') && rule.at.some(a => a.includes('forced-colors: active')))).toBe(true)
  })

  // results-smoke measures the ring itself, at each side of a pane.
  it('UI-172: a resting dock divider covers nothing beyond its separator, and rings that fill a pane start inside that pixel', () => {
    const rules = stylesheetRules().filter(rule => !rule.at.length)
    const theme = rules.find(rule => rule.selector === '.varia-dock.dockview-theme-dark, .varia-dock.dockview-theme-light')!.declarations
    const set = (name: string) => theme.filter(({ property }) => property === name).map(({ value }) => value)
    expect(set('--dv-separator-border')).toEqual(['var(--varia-editorGroup-border)'])
    // Nothing paints a sash at rest, nor changes when Dockview's hover color comes: a pointer passing over lights nothing up.
    expect(rules.filter(rule => rule.selector.includes('.dv-sash')).map(rule => [rule.selector, rule.declarations])).toEqual([
      ['.varia-dock .dv-split-view-container > .dv-sash-container > .dv-sash', [{ property: '--dv-sash-color', value: 'transparent' }]]
    ])
    expect(theme.some(({ property }) => property.startsWith('--dv-active-sash-transition'))).toBe(false)
    const ring = rules.find(rule => rule.selector.includes('.varia-dock .rg:focus-visible::after'))
    expect(ring?.selector).toContain('.page-tab, .document-sections, .document-nav-item, .messages, .messages-strip-toggle)')
    expect(ring?.declarations).toEqual([{ property: 'outline-offset', value: '-3px' }])
    // The plan's operator rows paint over an outline of their tree, so the tree's frame draws the ring; estimated-plans-smoke measures it.
    expect(ring?.selector).toContain('.plan-outline-list:has(> .plan-operator-tree:focus-visible)::after')
    expect(rules.find(rule => rule.selector === '.plan-operator-tree:focus-visible')?.declarations).toEqual([{ property: 'outline', value: 'none' }])
    // A panel's own tab has Dockview's 1 px ring, which would lie on that pixel; layout-smoke measures it.
    const tab = rules.find(rule => rule.selector.startsWith('.varia-dock .dv-tab:focus-visible::after'))
    expect(tab?.declarations).toContainEqual({ property: 'outline-offset', value: '-2px' })
  })

  it('UI-240: the backend chip starts at the same place whether compact or not, since its notice is anchored there', () => {
    const chip = stylesheetRules().filter(rule => rule.selector.includes('.backend-status.state-chip-trigger'))
    expect(chip.length).toBeGreaterThan(0)
    const start = (rule: typeof chip[number]) => rule.declarations.some(({ property }) => ['margin', 'margin-left', 'margin-inline', 'margin-inline-start'].includes(property))
    expect(chip.filter(rule => rule.selector.includes('.compact') && start(rule)).map(rule => rule.selector)).toEqual([])
  })

  it('UI-174: EditorStatus SQL chip returns focus to the editor after mouse-open + Esc or second click, and to trigger after keyboard-open', async () => {
    const watchers: EventTarget[] = []
    const origCW = (globalThis as { CloseWatcher?: unknown }).CloseWatcher
    ;(globalThis as { CloseWatcher?: unknown }).CloseWatcher = class extends EventTarget {
      constructor() { super(); watchers.push(this) }
      destroy() {}
    }
    cleanups.push(() => { (globalThis as { CloseWatcher?: unknown }).CloseWatcher = origCW })

    const focusActive = vi.fn()
    const editorStatus = new EditorStatusService(cb => cb())
    const docSnapshot = { documents: [{ id: 'q1', name: 'SQLQuery1.sql', dirty: false, savedVersionId: 1, database: 'master' }], activeId: 'q1', busy: false }
    const noopStore = <T,>(value: T) => new SnapshotStore(value)
    const workbench = {
      editorStatus,
      inputMode: noopStore({ mode: 'insert' as const, available: true }),
      documents: {
        getSnapshot: () => docSnapshot,
        subscribe: () => () => {},
        get: (id: string) => docSnapshot.documents.find(d => d.id === id),
        getModel: () => undefined,
        getSecondaryModel: () => undefined,
        onDidChangeContent: () => ({ dispose: () => {} }),
        activate: vi.fn(),
        focusActive
      },
      settings: noopStore({ values: defaultSettings }),
      commands: { isEnabled: () => true, execute: vi.fn(), subscribe: () => () => {}, onDidChangeHandlers: () => ({ dispose: () => {} }) },
      connections: noopStore([]),
      context: { subscribe: () => () => {}, subscribeKeys: () => () => {} },
      keybindings: { label: () => undefined, lookup: () => undefined, getRevision: () => 0, subscribe: () => () => {} },
      sqlLanguage: { ...noopStore({}), availability: () => ({ label: 'IntelliSense', detail: '' }) },
      sqlDiagnostics: { ...noopStore({}), status: () => ({ label: 'SQL: no issues', detail: '' }) },
      bigQueryCost: { ...noopStore({}), status: () => undefined },
      indexCompletion: { ...noopStore({}), availability: () => undefined },
      menus: { ownsKeyboard: () => false, controller: noopStore({ levels: [] }) }
    } as unknown as Workbench
    editorStatus.bindEditor({
      getModel: () => ({ uri: { toString: () => 'varia-sql://query/q1' }, getLineContent: () => 'SELECT 1', getOptions: () => ({ tabSize: 4 }), getEOL: () => '\n', getValueLength: () => 8, getValueLengthInRange: () => 0 }),
      getPosition: () => ({ lineNumber: 1, column: 1 }),
      getSelection: () => null,
      onDidChangeCursorPosition: () => ({ dispose: () => {} }),
      onDidChangeCursorSelection: () => ({ dispose: () => {} }),
      onDidChangeModel: () => ({ dispose: () => {} }),
      onDidChangeModelContent: () => ({ dispose: () => {} }),
      onDidChangeModelOptions: () => ({ dispose: () => {} })
    } as never)
    cleanups.push(() => editorStatus.dispose())

    const { host, render } = mount(createElement(WorkbenchProvider, { workbench, children: createElement(EditorStatus) }))
    await render()
    const chip = host.querySelector<HTMLButtonElement>('.editor-status-sql')!

    // Mouse open -> Esc returns to editor.
    await act(async () => { chip.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
    expect(chip.getAttribute('aria-expanded')).toBe('true')
    await act(async () => { watchers.at(-1)!.dispatchEvent(new Event('close')) })
    expect(chip.getAttribute('aria-expanded')).toBe('false')
    expect(focusActive).toHaveBeenCalledTimes(1)

    // Mouse open -> second mouse click returns to editor.
    await act(async () => { chip.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
    await act(async () => { chip.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
    expect(focusActive).toHaveBeenCalledTimes(2)

    // Keyboard open -> Esc keeps focus on the chip trigger and does not call focusActive.
    await act(async () => { chip.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 })) })
    await act(async () => { watchers.at(-1)!.dispatchEvent(new Event('close')) })
    expect(document.activeElement).toBe(chip)
    expect(focusActive).toHaveBeenCalledTimes(2)
  })

  it('UI-174: MemoryIndicator returns focus to the query after mouse-open from a query + Esc or second click, but not from outside a query', async () => {
    const watchers: EventTarget[] = []
    const origCW = (globalThis as { CloseWatcher?: unknown }).CloseWatcher
    ;(globalThis as { CloseWatcher?: unknown }).CloseWatcher = class extends EventTarget {
      constructor() { super(); watchers.push(this) }
      destroy() {}
    }
    cleanups.push(() => { (globalThis as { CloseWatcher?: unknown }).CloseWatcher = origCW })

    const focusActive = vi.fn()
    const editorHost = document.createElement('div')
    editorHost.className = 'editor-container'
    const editorInput = document.createElement('textarea')
    editorHost.append(editorInput)
    const outsideButton = document.createElement('button')
    document.body.append(editorHost, outsideButton)
    cleanups.push(() => { editorHost.remove(); outsideButton.remove() })

    const noopStore = <T,>(value: T) => new SnapshotStore(value)
    const workbench = {
      indexMemory: noopStore({ usedBytes: 0, globalBytes: 512 * 1024 * 1024 }),
      resultMemory: noopStore({ usedBytes: 0, globalBytes: 256 * 1024 * 1024 }),
      settings: noopStore({ values: defaultSettings }),
      results: noopStore({}),
      documents: { getSnapshot: () => ({ documents: [], activeId: '' }), subscribe: () => () => {}, focusActive },
      menus: { ownsKeyboard: () => false, controller: noopStore({ levels: [] }) }
    } as unknown as Workbench
    const { host, render } = mount(createElement(WorkbenchProvider, { workbench, children: createElement(MemoryIndicator) }))
    await render()
    const trigger = host.querySelector<HTMLButtonElement>('.memory-indicator')!

    // Mouse click while focus is in query -> Esc returns focus to query.
    editorInput.focus()
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      trigger.focus()
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    })
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    await act(async () => { watchers.at(-1)!.dispatchEvent(new Event('close')) })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(focusActive).toHaveBeenCalledTimes(1)

    // Mouse click while focus is in query -> second click returns focus to query.
    editorInput.focus()
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      trigger.focus()
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    })
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    })
    expect(focusActive).toHaveBeenCalledTimes(2)

    // Mouse click while focus is OUTSIDE a query -> Esc does not steal focus to query.
    outsideButton.focus()
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      trigger.focus()
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    })
    await act(async () => { watchers.at(-1)!.dispatchEvent(new Event('close')) })
    expect(focusActive).toHaveBeenCalledTimes(2)

    // Mouse click from query -> clicking non-focusable popover text drops activeElement to body -> Esc still returns to query.
    editorInput.focus()
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      trigger.focus()
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    })
    const heading = document.body.querySelector<HTMLElement>('.memory-heading')!
    await act(async () => {
      heading.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      trigger.blur()
    })
    expect(document.activeElement).toBe(document.body)
    await act(async () => { watchers.at(-1)!.dispatchEvent(new Event('close')) })
    expect(focusActive).toHaveBeenCalledTimes(3)

    // Hover preview from query -> clicking non-focusable popover text pins and drops activeElement to body -> Esc returns to query.
    editorInput.focus()
    const statusWrap = host.querySelector<HTMLElement>('.memory-status')!
    await act(async () => { statusWrap.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })) })
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    await act(async () => {
      heading.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      editorInput.blur()
    })
    expect(document.activeElement).toBe(document.body)
    await act(async () => { watchers.at(-1)!.dispatchEvent(new Event('close')) })
    expect(focusActive).toHaveBeenCalledTimes(4)

    // From the query's results: Esc and a second click both go back to the grid, not to the editor.
    const output = document.createElement('div')
    output.className = 'query-output-slot'
    output.innerHTML = '<div role="grid" tabindex="0"></div>'
    document.body.append(output)
    cleanups.push(() => output.remove())
    const grid = output.firstElementChild as HTMLElement
    const press = () => act(async () => {
      trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      trigger.focus()
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    })
    grid.focus()
    await press()
    expect(document.activeElement).toBe(trigger)
    await act(async () => { watchers.at(-1)!.dispatchEvent(new Event('close')) })
    expect(document.activeElement).toBe(grid)
    await press()
    await press()
    expect(document.activeElement).toBe(grid)
    expect(focusActive).toHaveBeenCalledTimes(4)
    // The results went meanwhile: the query's editor takes the keyboard.
    await press()
    output.remove()
    await act(async () => { watchers.at(-1)!.dispatchEvent(new Event('close')) })
    expect(focusActive).toHaveBeenCalledTimes(5)
  })

  it('UI-240: BackendBanner renders Reconnect All and Reconnect… disabled while restarting with a notice so the row never grows when ready', async () => {
    const api = backendApi(readyBackend(1))
    const connections = new ConnectionService()
    const backend = new BackendStateService(api, connections)
    let ready = false
    const listeners = new Set<() => void>()
    const commands = new CommandService({
      state: () => contextRecord('win32', { backendReady: ready, hasLostConnection: true, hasReconnectableConnection: true }),
      modalOpen: () => false
    })
    commands.register('connection.reconnectAll', { run: () => {} })
    commands.register('connection.reconnect', { run: () => {} })
    const workbench = {
      backend,
      commands,
      startupReconnect: { canReconnectAll: () => true },
      context: { subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } } }
    } as unknown as Workbench
    cleanups.push(() => { backend.dispose(); commands.dispose(); connections.dispose() })

    const { render } = mount(createElement(WorkbenchProvider, { workbench, children: createElement(BackendBanner) }))
    await render()

    await act(async () => {
      connections.add(connectionInfo('prod-a', 1), { server: 'prod-a', database: '', authentication: 'windows', trustServerCertificate: false })
      api.push({ status: 'restarting', generation: 1, retryInMs: 0, lost: { generation: 1, reason: 'crash', connections: 1, queries: 0 }, details: 'boom' })
    })
    const buttonsWhileRestarting = [...document.body.querySelectorAll<HTMLButtonElement>('.backend-banner button')]
    expect(buttonsWhileRestarting.map(btn => [btn.textContent, btn.disabled])).toEqual([
      ['Reconnect All', true],
      ['Reconnect…', true],
      ['Copy details', false],
      ['Dismiss', false]
    ])

    await act(async () => {
      ready = true
      api.push(readyBackend(2))
      for (const listener of listeners) listener()
    })
    const buttonsWhenReady = [...document.body.querySelectorAll<HTMLButtonElement>('.backend-banner button')]
    expect(buttonsWhenReady.map(btn => [btn.textContent, btn.disabled])).toEqual([
      ['Reconnect All', false],
      ['Reconnect…', false],
      ['Copy details', false],
      ['Dismiss', false]
    ])

    // App.tsx renders statusEnvironmentTag only once, always before BackendBanner.
    const appSource = readFileSync(resolve('src/renderer/src/App.tsx'), 'utf8')
    const footerBlock = appSource.slice(appSource.indexOf('<footer className="status-bar"'), appSource.indexOf('</footer>'))
    expect(footerBlock.match(/statusEnvironmentTag/g)).toHaveLength(1)
    expect(footerBlock.indexOf('statusEnvironmentTag')).toBeLessThan(footerBlock.indexOf('<BackendBanner'))
  })

  it('UI-242: DockingGuides sets data-dock-landing on inner compass cells even without DropSizes', () => {
    const root = document.createElement('div')
    const groupEl = document.createElement('div')
    root.append(groupEl)
    document.body.append(root)
    cleanups.push(() => root.remove())
    const rect = { x: 0, y: 0, left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300, toJSON: () => ({}) } as DOMRect
    root.getBoundingClientRect = () => rect
    groupEl.getBoundingClientRect = () => rect
    let dragPanelHandler: ((event: { panel: unknown; nativeEvent: PointerEvent }) => void) | undefined
    const group = { element: groupEl, panels: [{ id: 'other' }], api: { isVisible: true } }
    const api = {
      groups: [group],
      onWillDragPanel: (fn: (event: { panel: unknown; nativeEvent: PointerEvent }) => void) => { dragPanelHandler = fn; return { dispose: () => {} } },
      onWillDragGroup: () => ({ dispose: () => {} }),
      onWillShowOverlay: () => ({ dispose: () => {} }),
      onWillDrop: () => ({ dispose: () => {} })
    }
    const guides = new DockingGuides(api as never, root, () => {})
    cleanups.push(() => guides.dispose())
    const innerBottom = guideCells({ x: 0, y: 0, width: 400, height: 300 }).find(cell => !cell.edge && cell.position === 'bottom')!
    const cx = innerBottom.x + innerBottom.width / 2
    const cy = innerBottom.y + innerBottom.height / 2
    dragPanelHandler!({ panel: { id: 'dragged' }, nativeEvent: new PointerEvent('pointerdown', { clientX: cx, clientY: cy, buttons: 1 }) })
    expect(root.hasAttribute('data-dock-landing')).toBe(true)

    // Moving off the compass cells clears data-dock-landing (e.g. over a tab strip).
    guides.dragOver(['dragged'], 5, 5)
    expect(root.hasAttribute('data-dock-landing')).toBe(false)
  })

  it('UI-245: switching from an open menubar menu to another marks it data-switched with animation: none while the first keeps its fade', async () => {
    const controller = new MenuController({
      menubar: id => [{ kind: 'command', key: `${id}.a`, id: 'file.new', title: `${id} item`, mnemonic: 0, enabled: true }],
      menubarRect: () => ({ left: 0, top: 0, right: 40, bottom: 28 }),
      activate: () => {},
      closed: () => {}
    })
    const commands = new CommandService({ state: () => contextRecord('win32', {}), modalOpen: () => false })
    const workbench = { menus: { controller, surfaceDocument: () => document, close: () => {} }, commands } as unknown as Workbench
    cleanups.push(() => { controller.dispose(); commands.dispose() })
    const { render } = mount(createElement(WorkbenchProvider, { workbench, children: createElement(MenuLayer) }))
    await render()

    await act(async () => { controller.openMenubar('file', { keyboard: false, focus: 'none' }) })
    expect(controller.view.levels[0]?.switched).toBeUndefined()
    expect(document.body.querySelector('.menu')?.hasAttribute('data-switched')).toBe(false)

    await act(async () => { controller.menubarPointerEnter('edit') })
    expect(controller.view.levels[0]?.switched).toBe(true)
    expect(document.body.querySelector('.menu')?.hasAttribute('data-switched')).toBe(true)

    const switchedRule = stylesheetRules().find(rule => rule.selector === '.menu[data-switched]')
    expect(switchedRule?.declarations).toEqual([{ property: 'animation', value: 'none' }])
  })

  it('UI-250: server row, results and Execute tooltip say stopped and tell you to restart the backend when unavailable', () => {
    const lostNode = {
      id: 1, kind: 'server' as const, label: 'server-a', icon: 'server' as const, connectionId: 'c1',
      ref: { type: 'server' as const }, hasChildren: false, expanded: false, load: 'idle' as const,
      lost: true, connectionLifecycle: { state: 'lost' as const, reason: 'backend-lost' as const }
    } as unknown as TreeNode
    expect(serverConnectionStatus(lostNode)).toMatchObject({
      label: 'Disconnected · Backend stopped',
      sentence: 'The SQL backend stopped. Choose Reconnect to open a new session.'
    })
    expect(serverConnectionStatus(lostNode, { backend: 'failed' })).toMatchObject({
      label: 'Disconnected · Backend stopped',
      sentence: 'The SQL backend stopped. Restart the SQL backend, then reconnect.'
    })
    expect(rowTooltip(lostNode, undefined, 'failed')).toContain('Restart the SQL backend, then reconnect.')
    expect(rowDescription(lostNode, undefined, 'failed')).toContain('Restart the SQL backend, then reconnect.')
    // While Varia restarts it by itself there is nothing to restart, only to wait for.
    for (const [backend, doing] of [['restarting', 'restarting'], ['starting', 'starting'], ['unresponsive', 'not responding']] as const) {
      const advice = `is ${doing}. Reconnect once it is ready.`
      expect(serverConnectionStatus(lostNode, { backend })?.sentence).toBe(`The SQL backend stopped. It ${advice}`)
      expect(serverConnectionStatus({ lost: true }, { backend })?.sentence).toBe(`The SQL backend ${advice}`)
      expect(lostHint(backend)).toBe(`This query's connection was lost because the SQL backend stopped. It ${advice}`)
    }
    expect(lostHint('ready')).toBe("This query's connection was lost because the SQL backend stopped. Reconnect to run queries.")
    expect(lostHint('failed')).toBe("This query's connection was lost because the SQL backend stopped. Restart the SQL backend, then reconnect.")
  })

  it('UI-250: the empty output pane says to wait for a restart, to restart a backend that gave up, then to reconnect', async () => {
    const f = workbenchFixture()
    cleanups.push(() => f.dispose())
    f.connections.add(connectionInfo('srv-1', 1), { server: 'srv-1', database: 'master', authentication: 'windows', trustServerCertificate: false })
    const tab = f.documents.create('Orders.sql', 'SELECT 1', 'master', 'srv-1')
    const { host, render } = mount(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench,
      children: createElement(OutputPane, { tabId: tab.id, name: tab.name, cross: false, axis: 'below', activate: () => {} }) }))
    await render()
    const text = () => host.querySelector('.output-empty')?.textContent
    await act(async () => { f.api.push({ status: 'restarting', generation: 1, retryInMs: 0, lost: { generation: 1, reason: 'crash', connections: 1, queries: 0 } }) })
    expect(text()).toContain(lostHint('restarting'))
    await act(async () => { f.api.push({ status: 'failed', reason: 'crashLoop', message: 'The SQL backend stopped repeatedly and was not restarted again.', details: '' }) })
    expect(text()).toContain(lostHint('failed'))
    await act(async () => { f.api.push(readyBackend(2)) })
    expect(text()).toContain(lostHint('ready'))
  })

  it('UI-266: header search box and quick search hint match SSIS Studio workspace', async () => {
    class MutableStore<T> extends SnapshotStore<T> { set(next: T) { this.publish(next) } }
    const workspace = new MutableStore({ active: 'sql' as 'sql' | 'ssis', ssisEnabled: true })
    const commands = new CommandService({ state: () => contextRecord('win32', { activeWorkspace: workspace.getSnapshot().active }), modalOpen: () => false })
    const workbench = {
      workspace,
      commands,
      keybindings: { lookup: () => undefined, getRevision: () => 0, subscribe: () => () => {} }
    } as unknown as Workbench
    cleanups.push(() => commands.dispose())
    const { host, render } = mount(createElement(WorkbenchProvider, { workbench, children: createElement(CommandCentre) }))
    await render()
    expect(host.querySelector('.command-centre-text')?.textContent).toBe('Search commands, queries and objects')
    expect(host.querySelector('button')?.title).toBe('Search open queries, commands and objects')

    await act(async () => { workspace.set({ active: 'ssis', ssisEnabled: true }) })
    expect(host.querySelector('.command-centre-text')?.textContent).toBe('Search commands and the solution')
    expect(host.querySelector('button')?.title).toBe('Search commands and the solution')

    const fixture = workbenchFixture({ settings: { 'ssisStudio.enabled': true } })
    cleanups.push(() => fixture.dispose())
    fixture.workspace.switchTo('ssis')
    await fixture.commands.execute('workbench.search', undefined, 'palette')
    expect(fixture.quickInput.getSnapshot().placeholder).toBe('Search the solution and commands (type > for commands, ? for help)')
  })

  it('UI-269 & UI-319: refused drop on non-query hides Shift hint, strip card anchors near pointer, and server-drag CSS beats tab-style rules', async () => {
    const connections = new ConnectionService()
    connections.add(connectionInfo('server-a', 1), { server: 'server-a', database: 'master', authentication: 'windows', trustServerCertificate: false })
    connections.add(connectionInfo('server-b', 1), { server: 'server-b', database: 'master', authentication: 'windows', trustServerCertificate: false })
    const docs = [
      { id: 'monitor-1', name: 'Activity Monitor', kind: 'activityMonitor' as const, connectionId: 'server-b', database: 'master', dirty: false, savedVersionId: 1 },
      { id: 'query-1', name: 'SQLQuery1.sql', kind: 'sql' as const, connectionId: 'server-b', database: 'master', dirty: false, savedVersionId: 1 }
    ]
    const serverDrop = new ServerDropService({
      documents: {
        get: id => docs.find(d => d.id === id) as never,
        activate: vi.fn(),
        newQuery: vi.fn(),
        getSnapshot: () => ({ documents: docs, activeId: 'monitor-1', busy: false }) as never
      },
      queries: { isRunning: () => false },
      targets: { changeConnection: vi.fn(), changeDatabase: vi.fn() },
      connections
    })
    const workbench = {
      serverDrop,
      connections,
      documents: { get: (id: string) => docs.find(d => d.id === id), getSnapshot: () => ({ documents: docs, activeId: 'monitor-1', busy: false }) },
      gestures: { modifiers: () => ['shift'], phrase: () => 'shift-drag' },
      queries: new SnapshotStore({}),
      tabPrompts: new SnapshotStore({}),
      costPrompts: new SnapshotStore({})
    } as unknown as Workbench
    cleanups.push(() => connections.dispose())

    const areaRoot = document.createElement('div')
    document.body.append(areaRoot)
    cleanups.push(() => areaRoot.remove())
    const { render } = mount(createElement(WorkbenchProvider, { workbench, children: createElement(ServerDropLayer, { root: areaRoot }) }))
    await render()

    const drag = { connectionId: 'server-a', label: 'server-a', server: 'server-a' }
    const rect = { left: 100, top: 40, width: 140, height: 32 }
    await act(async () => {
      serverDrop.start(drag)
      serverDrop.hover({ place: 'tab', tabId: 'monitor-1', verdict: serverDrop.verdict('monitor-1', drag, undefined, false), insert: false, shift: false, rect })
    })
    const card = () => document.body.querySelector<HTMLElement>('.server-drop-card')!
    expect(card().textContent).toContain('Only a query can move to another server')
    expect(card().textContent).not.toContain('Shift-drag')

    await act(async () => {
      serverDrop.hover({ place: 'tab', tabId: 'monitor-1', verdict: serverDrop.verdict('monitor-1', drag, undefined, true), insert: false, shift: true, rect })
    })
    expect(card().textContent).not.toContain('Release the key')

    // On a valid single-server query, the Shift hint still appears.
    await act(async () => {
      serverDrop.hover({ place: 'tab', tabId: 'query-1', verdict: serverDrop.verdict('query-1', drag, undefined, false), insert: false, shift: false, rect })
    })
    expect(card().textContent).toContain('Shift-drag to keep server-b.example and add server-a instead.')

    // UI-319: hovering an empty strip anchors the card near the pointer's x instead of the strip's left edge.
    const strip = document.createElement('div')
    strip.className = 'dv-tabs-and-actions-container'
    strip.getBoundingClientRect = () => ({ left: 278, top: 40, right: 1500, bottom: 80, width: 1222, height: 40, x: 278, y: 40, toJSON: () => ({}) } as DOMRect)
    areaRoot.append(strip)
    const binding = bindServerDrop(areaRoot, serverDrop, {
      insertHeld: () => false,
      addHeld: () => false,
      activateGroupOf: () => {},
      reportError: () => {}
    })
    cleanups.push(() => binding.dispose())
    const overEvent = new Event('dragover', { bubbles: true, cancelable: true }) as DragEvent
    Object.defineProperties(overEvent, {
      clientX: { value: 1100 },
      clientY: { value: 60 },
      dataTransfer: { value: { types: ['application/x-varia-explorer-target'], dropEffect: 'none' } }
    })
    await act(async () => { strip.dispatchEvent(overEvent) })
    const anchor = document.body.querySelector<HTMLElement>('.server-drop-anchor')!
    expect(Number.parseFloat(anchor.style.left)).toBeGreaterThan(900)

    // UI-319 CSS specificity and positioning rules.
    const rules = stylesheetRules()
    const dragLine = rules.find(rule => rule.selector === '.editor-groups-root[data-server-drag] .editor-groups[data-tab-style] .dv-tabs-container .query-tab[data-query]::after')
    const dragDim = rules.find(rule => rule.selector === '.editor-groups-root[data-server-drag] .editor-groups[data-tab-style] .dv-tabs-container .query-tab:not([data-query])')
    const dragAccept = rules.find(rule => rule.selector === '.editor-groups-root[data-server-drag] .editor-groups[data-tab-style] .dv-tabs-container .dv-tab[data-server-drop="accept"] .query-tab::after')
    expect(dragLine?.declarations).toEqual(expect.arrayContaining([
      { property: 'inset', value: 'auto var(--varia-space-2) 3px' },
      { property: 'box-shadow', value: 'none' },
      { property: 'opacity', value: '0.7' }
    ]))
    expect(dragDim?.declarations).toEqual([{ property: 'opacity', value: '0.5' }])
    expect(dragAccept?.declarations).toEqual(expect.arrayContaining([
      { property: 'opacity', value: '1' },
      { property: 'box-shadow', value: 'none' }
    ]))
  })

  it('UI-285: tab reorder drop target draws a 2 px edge line instead of a half-tab fill', () => {
    const rules = stylesheetRules()
    const base = rules.find(rule => rule.selector === '.editor-groups .dv-tab > .dv-drop-target-dropzone > .dv-drop-target-selection')
    const left = rules.find(rule => rule.selector === '.editor-groups .dv-tab > .dv-drop-target-dropzone > .dv-drop-target-selection.dv-drop-target-left')
    const right = rules.find(rule => rule.selector === '.editor-groups .dv-tab > .dv-drop-target-dropzone > .dv-drop-target-selection.dv-drop-target-right')
    expect(base?.declarations).toEqual(expect.arrayContaining([
      { property: 'background-color', value: 'transparent' },
      { property: 'border', value: '0' }
    ]))
    // Beside a pane divider the line starts where the tab's own ring does, clear of the separator.
    expect(left?.declarations).toEqual([{ property: 'margin-left', value: 'var(--tab-ring-left, 0px)' }, { property: 'border-left', value: '2px solid var(--varia-focusBorder)' }])
    expect(right?.declarations).toEqual([{ property: 'border-right', value: '2px solid var(--varia-focusBorder)' }])
  })

  it('UI-327: SSIS Studio status product label gets margin, padding and divider after update, indexing and Agent status segments', () => {
    const rules = stylesheetRules()
    const rule = rules.find(entry => entry.selector.includes('.ssis-status-product') && entry.selector.includes('.index-status'))
    expect(rule).toBeDefined()
    expect(rule!.selector).toContain('.update-status + .ssis-status-product')
    expect(rule!.selector).toContain('.watching-status')
    expect(rule!.selector).toContain('.agent-stopped-status')
    expect(rule!.declarations).toEqual(expect.arrayContaining([
      { property: 'margin-left', value: 'var(--varia-space-3)' },
      { property: 'padding-left', value: 'var(--varia-space-3)' },
      { property: 'border-left', value: '1px solid var(--varia-toolbar-separatorBackground)' }
    ]))
  })
})
