// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { Window as HappyWindow } from 'happy-dom'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { windows } from '../src/renderer/src/core/windows'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import SsisColumnLineagePane from '../src/renderer/src/ssis-studio/properties/SsisColumnLineagePane'
import SsisPropertiesPane from '../src/renderer/src/ssis-studio/properties/SsisPropertiesPane'
import { SsisVariablesPane } from '../src/renderer/src/ssis-studio/SsisOuterPanes'
import { SsisPropertiesStore } from '../src/renderer/src/ssis-studio/properties/properties-store'
import { ColumnLineageStore, type ColumnLineageBinding } from '../src/renderer/src/ssis-studio/properties/column-lineage-store'
import { VariablesSessionStore } from '../src/renderer/src/ssis-studio/variables/VariablesSessionStore'
import { emptySsisWorkspace, initialSsisStudioSnapshot } from '../src/renderer/src/ssis-studio/services/types'
import { useSavePane } from '../src/renderer/src/ssis-studio/use-save-pane'
import { panePackagePlace } from '../src/renderer/src/ssis-studio/properties/pane-package'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const documents = [{ id: 'pkg:sales', packageId: 'sales' }, { id: 'pkg:demo', packageId: 'demo' }, { id: 'script:sales', packageId: 'sales' }, { id: 'overview' }]
const main = (active: string, ids = ['overview', 'pkg:demo']) => ({ id: 'g1', documents: ids, active })
const place = (groups: Parameters<typeof panePackagePlace>[2]['groups'], ownWindow = false, activeGroup = '') => panePackagePlace('sales', documents, { groups, activeGroup }, ownWindow)

it('says where the package a pane describes is', () => {
  expect(place([main('pkg:sales', ['pkg:sales', 'pkg:demo'])])).toBe('front')
  // One of its scripts in front is still that package.
  expect(place([main('script:sales', ['script:sales'])])).toBe('front')
  expect(place([main('pkg:demo', ['pkg:sales', 'pkg:demo'])])).toBe('behind')
  const popout = { id: 'g2', documents: ['pkg:sales'], active: 'pkg:sales', windowId: 'w1', activeInWindow: true }
  // The popout has the focus, but the panes stand beside the main window's documents.
  expect(place([main('pkg:demo'), popout], false, 'g2')).toBe('otherWindow')
  expect(place([main('overview'), popout])).toBe('otherWindow')
  expect(place([main('pkg:sales', ['pkg:sales'])], true)).toBe('behind')
  expect(place([main('pkg:demo'), { ...main('pkg:sales', ['pkg:sales']), id: 'g3' }], false, 'g3')).toBe('front')
  expect(place([])).toBe('behind')
})

it('names the package in Column Lineage and Variables, and in Properties unless the package is in front', () => {
  const store = <T,>(value: T) => ({ subscribe: () => () => {}, getSnapshot: () => value })
  const properties = new SsisPropertiesStore()
  properties.select({ kind: 'package', projectId: 'p', packageId: 'sales', packageName: 'LoadSales' } as never)
  const workspace = { ...emptySsisWorkspace, solutionId: 's', name: 'Contoso', kind: 'sln', projects: [{ id: 'p', name: 'Etl', packages: [{ id: 'sales', name: 'LoadSales.dtsx' }], connectionManagers: [], scripts: [] }] }
  const binding = { ownerKey: 'k', packageId: 'sales', components: [], tracesByLineageId: {}, diagnostics: [], activeLineageId: null, selectedComponentId: null, onSelectLineage: vi.fn(), onFocusComponent: vi.fn() }
  const variables = new VariablesSessionStore({ loadVariables: () => new Promise(() => {}), saveVariables: vi.fn(), registerDirtyDocument: () => ({ dispose: () => {} }), markDocumentClean: () => {} })
  const render = (groups: unknown[]) => {
    const host = document.createElement('div')
    const root = createRoot(host)
    const workbench = {
      ssisStudio: { ...store({ ...initialSsisStudioSnapshot(), workspace, workspaces: [workspace] }), setActivePanel: vi.fn(), activeProjectId: () => 'p', getPackageProperties: () => new Promise(() => {}) },
      ssisDocuments: { ...store({ documents, activeId: '', busy: false }), properties, columnLineage: store({ binding }), variables },
      ssisEditorGroups: store({ groups, activeGroup: 'g1' }), ssisPanes: { ...store({}), location: () => 'grid' }, panes: { location: () => 'grid' },
      menuTargets: { register: () => {} }, menus: { menuFor: store(null), register: () => ({ dispose: () => {} }) }, notifications: { notify: vi.fn() }
    }
    act(() => { root.render(createElement(WorkbenchProvider, { workbench: workbench as never, children: [createElement(SsisColumnLineagePane, { key: 'l' }), createElement(SsisPropertiesPane, { key: 'p', onRequestClose: vi.fn() }), createElement(SsisVariablesPane, { key: 'v', mounted: true, onRequestClose: vi.fn() })] })) })
    const text = ['.ssis-lineage-package', '.ssis-properties-pane .pane-header'].map(selector => host.querySelector(selector)?.textContent)
    const pane = host.querySelector('.ssis-variables-dock')!
    expect(pane.querySelector('.ssis-dock-title')?.textContent).toBe('Variables')
    const name = pane.querySelector('.ssis-dock-pkg-name')
    if (variables.boundTarget) {
      expect(name?.getAttribute('title')).toBe(variables.boundTarget.packageName)
      expect(pane.getAttribute('aria-label')).toBe(`Package Variables — ${variables.boundTarget.packageName}`)
      act(() => { pane.dispatchEvent(new FocusEvent('focusin', { bubbles: true })) })
      expect(workbench.ssisStudio.setActivePanel).toHaveBeenLastCalledWith('ssis-variables-dock')
    } else {
      expect(pane.getAttribute('aria-label')).toBe('Package Variables')
    }
    act(() => { root.unmount() })
    return [...text, name?.textContent]
  }
  expect(render([main('overview')])).toEqual(['LoadSales.dtsx', 'PropertiesLoadSales.dtsx', undefined])
  const packageName = 'DailySalesForAllStoresInTheRegion.dtsx'
  variables.followActivePackage({ projectId: 'p', packageId: 'sales', packageName })
  expect(render([main('pkg:sales', ['pkg:sales'])])).toEqual(['LoadSales.dtsx', 'Properties', packageName])
  // A tab that is no package, such as Overview or Project.params.
  expect(render([main('overview', ['overview', 'pkg:sales'])])).toEqual(['LoadSales.dtsx', 'PropertiesLoadSales.dtsx', packageName])
  expect(render([main('pkg:demo'), { id: 'g2', documents: ['pkg:sales'], active: 'pkg:sales', windowId: 'w1' }])).toEqual(['LoadSales.dtsx, in another window', 'PropertiesLoadSales.dtsx, in another window', packageName])
})

it('saves what is edited in Properties and Variables while the focus is there', () => {
  let activePanelId: string | null = 'ssis-pkg-sales'
  const ssisStudio = { getSnapshot: () => ({ activePanelId }), setActivePanel: (id: string | null) => { activePanelId = id } }
  const Pane = ({ id }: { id: 'ssis-properties-dock' | 'ssis-variables-dock' }) => createElement('section', { ...useSavePane(ssisStudio as never, id) }, createElement('input'))
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  act(() => { root.render([createElement(Pane, { key: 'p', id: 'ssis-properties-dock' }), createElement(Pane, { key: 'v', id: 'ssis-variables-dock' }), createElement('div', { key: 'm', role: 'menubar', tabIndex: 0 }), createElement('button', { key: 'b' })]) })
  const [properties, variables] = host.querySelectorAll('input')
  const focus = (element: HTMLElement) => { act(() => element.focus()); return activePanelId }
  expect([focus(properties!), focus(variables!), focus(host.querySelector<HTMLElement>('[role=menubar]')!)]).toEqual(['ssis-properties-dock', 'ssis-variables-dock', 'ssis-variables-dock'])
  expect([focus(variables!), focus(host.querySelector('button')!)]).toEqual(['ssis-variables-dock', null])
  focus(variables!)
  act(() => { root.unmount() })
  expect(activePanelId).toBeNull()
  host.remove()
})

it('goes back to saving the document once the user leaves Properties or Variables without the focus going straight to another element', async () => {
  const { SsisDirtyAndPanelsController } = await import('../src/renderer/src/ssis-studio/services/dirty-and-panels')
  for (const id of ['ssis-properties-dock', 'ssis-variables-dock'] as const) {
    let snapshot = { ...initialSsisStudioSnapshot(), activePackageId: 'a', openPackages: [{ id: 'a' }], dirtyDocuments: [{ id: 'pkg:a' }, { id: 'ssis-vars:a' }] }
    const controller = new SsisDirtyAndPanelsController({ getSnapshot: () => snapshot, patch: (next: object) => { snapshot = { ...snapshot, ...next } }, dirtyMap: new Map() } as never, undefined as never, undefined as never)
    const ssisStudio = { getSnapshot: () => snapshot, setActivePanel: (panel: string | null) => controller.setActivePanel(panel) }
    const Pane = () => createElement('section', { ...useSavePane(ssisStudio as never, id) }, createElement('input'))
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    act(() => { root.render([createElement(Pane, { key: 'p' }), createElement('div', { key: 'c', className: 'canvas', tabIndex: 0 }), createElement('div', { key: 's', className: 'splitter' }), createElement('div', { key: 'm', role: 'menubar' })]) })
    const input = host.querySelector('input')!
    const canvas = host.querySelector<HTMLElement>('.canvas')!
    const splitter = host.querySelector('.splitter')!
    const press = (element: Element, type = 'pointerdown') => { act(() => { element.dispatchEvent(new Event(type, { bubbles: true })) }) }
    const edit = () => { act(() => { input.blur(); input.focus() }); expect(snapshot.activePanelId).toBe(id) }

    // The focused control is gone, and the pane stays the one to save until the focus lands elsewhere.
    edit()
    act(() => input.blur())
    press(document.body, 'keydown')
    press(host.querySelector('[role=menubar]')!)
    expect(snapshot.activePanelId).toBe(id)
    act(() => canvas.focus())
    expect(snapshot.activePanelId).toBeNull()

    // A press on something that takes no focus leaves too, whether the focus goes with it or had gone before.
    edit()
    press(splitter)
    expect(snapshot.activePanelId, 'the focus is still in the pane').toBe(id)
    act(() => input.blur())
    expect(snapshot.activePanelId).toBeNull()
    edit()
    act(() => input.blur())
    press(splitter)
    expect(snapshot.activePanelId).toBeNull()

    // Another window of the workbench, where nothing has the focus.
    const other = new HappyWindow() as unknown as Window
    const popout = windows.add(other)
    for (const leave of [
      () => press(other.document.body, 'keydown'),
      () => { const button = other.document.createElement('button'); other.document.body.append(button); button.focus() }
    ]) {
      edit()
      act(leave)
      expect(snapshot.activePanelId).toBeNull()
    }
    popout.dispose()

    edit()
    act(() => input.blur())
    act(() => canvas.focus())
    const saved: string[] = []
    ;(controller as unknown as { dirtyCloseGuard: unknown }).dirtyCloseGuard = { saveDocument: async (doc: string) => { saved.push(doc); return true } }
    await controller.saveActive()
    expect(saved).toContain('pkg:a')
    act(() => { root.unmount() })
    host.remove()
  }
})

it('keeps the keyboard in Variables and Column Lineage as they turn to another package or are used', async () => {
  const store = <T,>(value: T) => ({ subscribe: () => () => {}, getSnapshot: () => value })
  const empty = { scopes: [{ id: 'root', name: 'Package', path: 'Package', kind: 'package' }], variables: [], systemVariables: [] } as never
  let saved = () => {}
  const variables = new VariablesSessionStore({ loadVariables: async () => empty, saveVariables: vi.fn(), registerDirtyDocument: () => ({ dispose: () => {} }), markDocumentClean: () => {} })
  const columnLineage = new ColumnLineageStore()
  const bind = (packageId: string) => columnLineage.bind({ ownerKey: packageId, packageId, components: [], tracesByLineageId: { a: { lineageId: 'a', columnName: 'Amount', originComponentName: 'Source', formattedType: 'DT_I4', hops: [], diagnostics: [], highlightedComponentIds: [], highlightedPathIds: [], errorBranchPathIds: [] } }, diagnostics: [], activeLineageId: null, selectedComponentId: null, onSelectLineage: vi.fn(), onFocusComponent: vi.fn() } as unknown as ColumnLineageBinding)
  const follow = (packageId: string) => variables.followActivePackage({ projectId: 'p', packageId, packageName: packageId })
  const workbench = {
    ssisStudio: { ...store({ ...initialSsisStudioSnapshot() }), setActivePanel: () => {}, getPackageVariables: async () => empty, savePackageVariables: () => new Promise(resolve => { saved = () => resolve(empty) }) }, ssisDocuments: { ...store({ documents, activeId: '', busy: false }), columnLineage, variables },
    ssisEditorGroups: store({ groups: [], activeGroup: '' }), ssisPanes: { ...store({}), location: () => 'grid' }, panes: { location: () => 'grid' },
    menuTargets: { register: () => {} }, menus: { menuFor: store(null), register: () => ({ dispose: () => {} }) }, notifications: { notify: vi.fn() }
  }
  const mount = (pane: string, content: Parameters<typeof createElement>[0], props = {}) => {
    const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
    Object.assign(host.dataset, { pane, paneWorkspace: 'ssis' })
    act(() => root.render(createElement(WorkbenchProvider, { workbench: workbench as never, children: createElement(content, props) })))
    return { host, end: () => { act(() => root.unmount()); host.remove() } }
  }
  act(() => { follow('sales'); bind('sales') })
  const vars = mount('variables', SsisVariablesPane as never, { mounted: true, onRequestClose: vi.fn() }), lineage = mount('columnLineage', SsisColumnLineagePane)
  try {
    const filter = () => vars.host.querySelector<HTMLElement>('[aria-label="Filter package variables"]')!, first = filter()
    // Both go as they are used, which only the dock in the pane knows of: a row's Delete with its row, and Save by being disabled.
    await act(async () => { await variables.load('p', 'sales', 'sales') })
    act(() => { variables.addVariable('sales') })
    for (const name of ['Delete variable', 'Save variables']) {
      const button = [...vars.host.querySelectorAll('button')].find(item => (item.getAttribute('aria-label') ?? item.title).startsWith(name))!
      button.focus()
      expect(document.activeElement).toBe(button)
      act(() => button.click())
      expect(button.isConnected && !button.disabled).toBe(false)
      expect(document.activeElement).toBe(filter())
    }
    await act(async () => saved())
    expect(filter()).toBe(first)
    act(() => follow('demo'))
    expect(filter()).not.toBe(first)
    expect(document.activeElement).toBe(filter())
    // Its tabs go with the Data Flow, not the pane.
    // A search with no match: Clear search goes as it is used, which only the panel in the pane knows of.
    const search = lineage.host.querySelector<HTMLInputElement>('[aria-label="Filter pipeline columns"]')!
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'zz'); search.dispatchEvent(new Event('input', { bubbles: true })) })
    const clear = [...lineage.host.querySelectorAll('button')].find(button => button.textContent === 'Clear search')!
    clear.focus()
    act(() => clear.click())
    expect(clear.isConnected).toBe(false)
    expect(document.activeElement).toBe(lineage.host.querySelector('section'))
    lineage.host.querySelector<HTMLElement>('[role="tab"]')!.focus()
    act(() => columnLineage.clear('sales'))
    expect(document.activeElement).toBe(lineage.host.querySelector('section'))
    // Focus elsewhere is left alone.
    act(() => { follow('sales'); bind('demo') })
    expect(document.activeElement).toBe(lineage.host.querySelector('section'))
  } finally { vars.end(); lineage.end() }
})

it('keeps the active popped-out package when interacting with docked SSIS follower panes, .dv-tab headers, follower-owned menus, and menubar', async () => {
  const { createSsisTabAdapter } = await import('../src/renderer/src/ssis-studio/SsisDocumentPanels')
  const store = <T,>(value: T) => ({ subscribe: () => () => {}, getSnapshot: () => value })
  let menuSource: 'menubar' | 'context' | null = null
  let menuAnchor: Element | undefined
  let menuOwnsKeyboard = false
  let menuRestore: Element | undefined
  let menuSurface: Document | undefined = document
  const adapter = createSsisTabAdapter({
    platform: 'win32',
    ssisDocuments: { ...store({ documents: [], activeId: '', busy: false }), get: () => undefined, canPopOut: () => true },
    ssisEditorGroups: store({ groups: [], activeGroup: '' }),
    ssisStudio: store(initialSsisStudioSnapshot()),
    menus: {
      controller: { get view() { return { source: menuSource } } },
      menuFor: { getSnapshot: () => menuAnchor },
      ownsKeyboard: () => menuOwnsKeyboard,
      restoreElement: () => menuRestore,
      surfaceDocument: () => menuSurface
    }
  } as never)
  expect(adapter.keepsActiveDocument).toBeTypeOf('function')
  const make = (html: string) => {
    const host = document.createElement('div')
    host.innerHTML = html
    document.body.append(host)
    return { host, probe: host.querySelector<HTMLElement>('[data-probe]')! }
  }
  const pointerDown = () => new MouseEvent('pointerdown', { bubbles: true, button: 0 })
  const check = (html: string, expected: boolean, event: Event | undefined = pointerDown()) => {
    const { host, probe } = make(html)
    try { expect(adapter.keepsActiveDocument!(probe, event), html).toBe(expected) }
    finally { host.remove() }
  }
  for (const html of [
    '<div class="dock-pane" data-pane="variables" data-pane-workspace="ssis"><input data-probe /></div>',
    '<div class="dock-pane" data-pane="properties" data-pane-workspace="ssis"><input data-probe /></div>',
    '<div class="dock-pane" data-pane="columnLineage" data-pane-workspace="ssis"><button data-probe></button></div>',
    '<div class="pane-tab" data-pane-tab="variables" data-pane-workspace="ssis"><span data-probe>Variables</span></div>',
    '<div class="pane-tab" data-pane-tab="properties" data-pane-workspace="ssis"><span data-probe>Properties</span></div>',
    '<div class="pane-tab" data-pane-tab="columnLineage" data-pane-workspace="ssis"><span data-probe>Column Lineage</span></div>',
    // Dockview's focusable .dv-tab sits ABOVE .pane-tab (keyboard focus / ArrowLeft / ArrowRight / Shift+F10).
    '<div class="dv-tab" role="tab" tabindex="0" data-probe><div class="pane-tab" data-pane-tab="variables" data-pane-workspace="ssis">Variables</div></div>',
    '<div class="dv-tab" role="tab" tabindex="0" data-probe><div class="pane-tab" data-pane-tab="properties" data-pane-workspace="ssis">Properties</div></div>',
    '<div class="dv-tab" role="tab" tabindex="0" data-probe><div class="pane-tab" data-pane-tab="columnLineage" data-pane-workspace="ssis">Column Lineage</div></div>',
    '<section class="ssis-variables-dock" tabindex="-1"><input data-probe /></section>',
    '<section class="ssis-properties-pane" tabindex="-1"><input data-probe /></section>',
    '<section class="ssis-column-lineage-pane" tabindex="-1"><button data-probe></button></section>',
    '<div class="ssis-selection-overflow" role="menu" data-ssis-follower-menu><button role="menuitem" data-probe>Reload</button></div>',
    '<div role="menubar"><button id="menubar-window" role="menuitem" data-probe>Window</button></div>'
  ]) {
    check(html, true)
  }
  for (const html of [
    '<div class="dock-pane" data-pane="solutionExplorer" data-pane-workspace="ssis"><div role="treeitem" data-probe></div></div>',
    '<div class="dv-tab" role="tab" tabindex="0" data-probe><div class="pane-tab" data-pane-tab="solutionExplorer" data-pane-workspace="ssis">Solution Explorer</div></div>',
    '<div class="dock-pane" data-pane="search" data-pane-workspace="ssis"><input data-probe /></div>',
    '<div role="menubar"><button id="menubar-file" role="menuitem" data-probe>File</button></div>',
    '<div class="ssis-run-target-menu" role="menu"><button role="menuitem" data-probe>Local</button></div>',
    '<div class="dock-pane" data-pane="explorer" data-pane-workspace="sql"><div data-probe></div></div>'
  ]) {
    check(html, false)
  }

  // Alt+W (including non-Latin layouts by physical code) and bare F10 keep the active popped-out package on
  // Windows/Linux, while AltGraph+W, Alt+Shift+W, and Shift+F10 do not.
  // happy-dom treats every Alt as AltGraph, so override getModifierState to match a real keyboard.
  const keyDown = (init: KeyboardEventInit, altGraph = false) => {
    const event = new KeyboardEvent('keydown', init)
    Object.defineProperty(event, 'getModifierState', { value: (name: string) => name === 'AltGraph' && altGraph })
    return event
  }
  check('<div class="dock-pane" data-pane="solutionExplorer" data-pane-workspace="ssis"><div data-probe></div></div>', true, keyDown({ key: 'w', code: 'KeyW', altKey: true }))
  check('<div class="dock-pane" data-pane="solutionExplorer" data-pane-workspace="ssis"><div data-probe></div></div>', true, keyDown({ key: 'ц', code: 'KeyW', altKey: true }))
  check('<div class="dock-pane" data-pane="solutionExplorer" data-pane-workspace="ssis"><div data-probe></div></div>', true, keyDown({ key: 'F10', code: 'F10' }))
  check('<div class="dock-pane" data-pane="solutionExplorer" data-pane-workspace="ssis"><div data-probe></div></div>', false, keyDown({ key: 'w', code: 'KeyW', altKey: true }, true))
  check('<div class="dock-pane" data-pane="solutionExplorer" data-pane-workspace="ssis"><div data-probe></div></div>', false, keyDown({ key: 'W', code: 'KeyW', altKey: true, shiftKey: true }))
  check('<div class="dock-pane" data-pane="solutionExplorer" data-pane-workspace="ssis"><div data-probe></div></div>', false, keyDown({ key: 'F10', code: 'F10', shiftKey: true }))

  // While focus is inside a follower pane (or menubar owns focus with restoreElement in a follower pane, e.g. F10 or
  // clicking #menubar-file twice), File/Edit menubar buttons and activateMainWindow() keep the active package.
  const vars = make('<section class="ssis-variables-dock"><input data-probe /></section>')
  const se = make('<div class="dock-pane" data-pane="solutionExplorer" data-pane-workspace="ssis"><button data-probe>Node</button></div>')
  try {
    vars.probe.focus()
    check('<div role="menubar"><button id="menubar-file" role="menuitem" data-probe>File</button></div>', true)
    check('<div role="menubar"><button id="menubar-edit" role="menuitem" data-probe>Edit</button></div>', true)
    // Simulate F10 / menubar taking focus while restoreElement still points at Variables input.
    menuOwnsKeyboard = true
    menuRestore = vars.probe
    se.probe.focus()
    check('<div role="menubar"><button id="menubar-file" role="menuitem" data-probe>File</button></div>', true)
    check('<div role="menubar"><button id="menubar-file" role="menuitem" data-probe>File</button></div>', true, new KeyboardEvent('keydown', { key: 'ArrowRight' }))
    check('<div role="menubar"><button id="menubar-window" role="menuitem" data-probe>Window</button></div>', true, new KeyboardEvent('keydown', { key: 's', ctrlKey: true }))
    expect(adapter.keepsActiveDocument!(document.body)).toBe(true)

    // When a menu is open in ANOTHER document (a popout context menu), its restoreElement does not override Main's focus.
    menuSurface = document.implementation.createHTMLDocument('popout')
    expect(adapter.keepsActiveDocument!(document.body)).toBe(false)
    check('<div role="menubar"><button id="menubar-file" role="menuitem" data-probe>File</button></div>', false)
    menuSurface = document

    // When restoreElement is outside follower panes (Solution Explorer):
    // - activateMainWindow() (no event) returns false so hovering Window -> File switches to Main's document,
    // - sequential menubar navigation (Alt tap -> W / ArrowLeft) keeps active package until a non-Window menu opens,
    // - Ctrl+S / Tab passthrough on #menubar-window or inside a menubar dropdown switches to Main's document.
    menuRestore = se.probe
    menuSource = 'menubar'
    expect(adapter.keepsActiveDocument!(document.body)).toBe(false)
    check('<div role="menubar"><button id="menubar-file" role="menuitem" data-probe>File</button></div>', true, new KeyboardEvent('keydown', { key: 'w' }))
    check('<div role="menubar"><button id="menubar-window" role="menuitem" data-probe>Window</button></div>', false, new KeyboardEvent('keydown', { key: 's', ctrlKey: true }))
    check('<div role="menubar"><button id="menubar-window" role="menuitem" data-probe>Window</button></div>', false, new KeyboardEvent('keydown', { key: 'Tab' }))
    check('<div class="menu-layer"><div role="menu"><button role="menuitem" data-probe>Variables</button></div></div>', true)
    check('<div class="menu-layer"><div role="menu"><button role="menuitem" data-probe>Variables</button></div></div>', false, new KeyboardEvent('keydown', { key: 's', ctrlKey: true }))
    menuRestore = vars.probe
    check('<div class="menu-layer"><div role="menu"><button role="menuitem" data-probe>Variables</button></div></div>', true, new KeyboardEvent('keydown', { key: 's', ctrlKey: true }))
  } finally {
    menuOwnsKeyboard = false
    menuRestore = undefined
    menuSurface = document
    vars.host.remove()
    se.host.remove()
  }

  // Context menus in MenuLayer keep the active package only when anchored in a follower pane.
  menuSource = 'context'
  const varsAnchor = make('<section class="ssis-variables-dock"><button data-probe>Menu</button></section>')
  const seAnchor = make('<div class="dock-pane" data-pane="solutionExplorer" data-pane-workspace="ssis"><div data-probe>Node</div></div>')
  try {
    menuAnchor = varsAnchor.probe
    check('<div class="menu-layer"><div role="menu"><button role="menuitem" data-probe>Move into New Window</button></div></div>', true)
    menuAnchor = seAnchor.probe
    check('<div class="menu-layer"><div role="menu"><button role="menuitem" data-probe>Open</button></div></div>', false)
  } finally {
    varsAnchor.host.remove()
    seAnchor.host.remove()
  }
})
