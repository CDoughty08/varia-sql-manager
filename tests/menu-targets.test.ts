import { describe, expect, it, vi } from 'vitest'
import { commandDescriptor, commandIds } from '../src/shared/commands/catalog'
import { contextRecord } from '../src/shared/commands/context-keys'
import { buildMenuModel, contextMenuIds, type MenuId } from '../src/shared/commands/menus'
import { evaluateWhen } from '../src/shared/commands/when'
import { argsFor, contextMenuLabels, editableText, inputTarget, isEditableText, menuForTarget, MenuTargetService, onGridHeader, registerLiveOutput, targetKeys, type ExplorerMenuNode, type LiveOutput, type MenuTarget, type OutputTarget } from '../src/renderer/src/menus/targets'
import { registerGridAnchor, registerGridTarget, type GridTarget } from '../src/renderer/src/grid/anchor'
import { fakeDocument, FakeElement } from './fixtures/elements'

const element = (tag: string, init?: ConstructorParameters<typeof FakeElement>[2]) => new FakeElement(document, tag, init)
const document = fakeDocument()
const dom = (value: FakeElement) => value as unknown as Element

describe('menu targets', () => {
  it('offer every Agent object under New on the SQL Server Agent node, and one Compare on a job', () => {
    const shown = (menu: MenuId, node: ExplorerMenuNode) => {
      const keys = { ...contextRecord('win32'), ...targetKeys({ kind: 'explorer', node }), explorerScriptCreate: 'enabled' }
      return buildMenuModel(menu, 'win32').flatMap(entry => entry.kind === 'command' && (!entry.when || evaluateWhen(entry.when, keys)) ? [entry.title] : [])
    }
    const agent = { id: 1, lost: false, kind: 'agent', engine: 'box', connectionId: 'c', label: 'SQL Server Agent', ref: { type: 'object', object: { kind: 'agent' } } } as unknown as ExplorerMenuNode
    expect(shown('explorer.new', agent)).toEqual(['Job…', 'Alert…', 'Operator…', 'Proxy…', 'Schedule…'])
    // Agent alerts are SQL Server on Windows only.
    expect(shown('explorer.new', { ...agent, linux: true })).toEqual(['Job…', 'Operator…', 'Proxy…', 'Schedule…'])
    const job = { ...agent, kind: 'agentJob', label: 'Nightly', ref: { type: 'object', object: { kind: 'agentJob', name: 'Nightly' } } } as unknown as ExplorerMenuNode
    expect(shown('explorer.context', job).filter(title => title.startsWith('Compare'))).toEqual(['Compare Job…'])
  })
  it('draw one icon for one action: every New of an Agent object, Delete, the test e-mail and both Recycles', () => {
    const created = ['agent.newJob', 'agent.newJobOnAgent', 'agent.newAlert', 'agent.newAlertOnAgent', 'agent.newOperator', 'agent.newOperatorOnAgent', 'agent.newProxy', 'agent.newProxyOnAgent', 'agent.newSchedule'] as const
    expect(created.map(id => commandDescriptor(id).icon)).toEqual(created.map(() => 'add'))
    expect(commandIds.filter(id => commandDescriptor(id).menus?.some(menu => menu.menu === 'explorer.new' && menu.group === '2_agent')).filter(id => !(created as readonly string[]).includes(id))).toEqual([])
    expect((['explorer.delete', 'agentOperator.sendTest', 'agent.recycleErrorLog', 'server.recycleErrorLog'] as const).map(id => commandDescriptor(id).icon)).toEqual(['trash', 'mail', 'archive', 'archive'])
    expect((['explorer.enable', 'agent.enableJobs', 'explorer.disable', 'agent.disableJobs'] as const).map(id => commandDescriptor(id).icon)).toEqual(['pass', 'pass', 'circle-slash', 'circle-slash'])
  })
  it('map every kind of target to its context menu and keys', () => {
    const input = inputTarget(element('input', { value: 'a' }).dom, () => true)
    const hitObject = { kind: 'table', database: 'd', schema: 'dbo', name: 'Orders' } as const
    const targets: MenuTarget[] = [
      { kind: 'editor', tabId: 't1' }, { kind: 'explorer', node: { id: 7, lost: false, kind: 'table', connectionId: 'c', label: 's.n', ref: { type: 'object', object: { kind: 'table', database: 'd', schema: 's', name: 'n' } } } },
      { kind: 'explorerTools', pane: 'explorer', popout: false }, { kind: 'tableDesigner', tabId: 't4' },
      { kind: 'documentTab', tabId: 't2' }, { kind: 'output', tabId: 't3', view: 'messages', selectedText: '', element: element('div').dom }, { kind: 'dockTab', pane: 'explorer', popout: true }, input, { kind: 'ssisOperations', tabId: 't5' }, { kind: 'ssisExplorer', nodeKind: 'project', rootId: 'r1', projectId: 'p1', projectState: 'locked', isStartup: false, trusted: false }, { kind: 'ssisCanvas', packageId: 'pkg1', scopeKey: 'Package', targetKind: 'container', nodeId: 'n1', multiSelected: false, disabled: false, collapsed: true }, { kind: 'jobHistory', tabId: 't7' },
      { kind: 'searchHit', searchId: 's', index: 0, hit: { object: hitObject, folder: 'tables', label: 'dbo.Orders' }, pane: false, node: { lost: false, kind: 'table', connectionId: 'c', label: 'dbo.Orders', ref: { type: 'object', object: hitObject } }, state: { explorerScriptTitle: 'table' } },
      { kind: 'resultsTools', tabId: 't6' }, { kind: 'peekProperties', text: 'x' }, { kind: 'planOutline' }, { kind: 'planProperties', facts: [] }, { kind: 'jobActivity', tabId: 't8' },
      { kind: 'agentStep', tabId: 't9', key: 's1' }, { kind: 'columnProfile', tabId: 't10' }, { kind: 'cellPreview', tabId: 't11' }
    ]
    expect(targets.map(target => menuForTarget[target.kind])).toEqual(contextMenuIds)
    const none = { explorerNode: '', explorerServerLost: false, explorerMultiSelected: false, explorerSameEngineMultiple: false, explorerFolderFilterable: false, explorerFolderFiltered: false, explorerFolder: '', explorerFolderInsertable: false, explorerNodeNameless: false, explorerNodePeekable: false, explorerNodeDependencies: false, explorerNodePinnable: false, explorerNodePinned: false, explorerPinnedFolder: false, explorerConnectionFolder: false, explorerNodeStatus: '', explorerPackageRunning: false, explorerServerEngine: '', explorerServerLinux: false, explorerProvider: '', explorerBigQueryProjectRole: '', outputView: '', outputGridTransposable: false, outputGridBare: false, outputGridHeader: false, outputLiveFilterable: false, outputLiveRows: '', outputLiveSortable: false, pane: '', panePopout: false, documentTabPopout: false, explorerToolsLost: false, explorerToolsPopout: false, searchHitSchema: false, searchHitQualified: false, searchHitBracketed: false, searchHitBigQuery: false, ssisNodeKind: '', ssisFolderKind: '', ssisFolderExpanded: false, ssisPackageEntryPoint: false, ssisPackageHasProject: false, ssisProjectState: '', ssisProjectStartup: false, ssisProjectTrusted: false, ssisSolutionFavorite: false, ssisCanvasTargetKind: '', ssisCanvasMultiSelected: false, ssisCanvasNodeDisabled: false, ssisCanvasContainerCollapsed: false, ssisCanvasConstraintValue: '', ssisCanvasConstraintOr: false, ssisCanvasIsDataFlow: false, ssisCanvasTargetIsScript: false, outputToolsBigQuery: false, outputGridComparison: false }
    expect(targets.map(targetKeys)).toEqual([none, { ...none, explorerNode: 'table', explorerNodePeekable: true, explorerNodeDependencies: true, explorerProvider: 'sqlserver' }, none, none, none, { ...none, outputView: 'messages' }, { ...none, pane: 'explorer', panePopout: true }, none, none, { ...none, ssisNodeKind: 'project', ssisProjectState: 'locked', ssisProjectStartup: false, ssisProjectTrusted: false }, { ...none, ssisCanvasTargetKind: 'container', ssisCanvasMultiSelected: false, ssisCanvasNodeDisabled: false, ssisCanvasContainerCollapsed: true }, none, { ...none, searchHitSchema: true, searchHitQualified: true, searchHitBracketed: true }, none, none, none, none, none, none, none, none])
    expect(targetKeys(undefined)).toEqual(none)
    expect(targetKeys({ kind: 'ssisCanvas', packageId: 'pkg1', scopeKey: 'Package', targetKind: 'task', nodeId: 'script1', multiSelected: false, disabled: false, isScript: true })).toEqual({ ...none, ssisCanvasTargetKind: 'task', ssisCanvasTargetIsScript: true })
    expect(targetKeys({ kind: 'ssisExplorer', nodeKind: 'favorite', rootId: 'r1', recentId: 'rec-1', favorite: true, trusted: false })).toEqual({ ...none, ssisNodeKind: 'favorite', ssisSolutionFavorite: true })
    // The empty area below the servers, and a server lost with its backend generation.
    expect(targetKeys({ kind: 'explorer' })).toEqual({ ...none, explorerNode: 'background' })
    const lost = { id: 1, lost: true, kind: 'server', connectionId: 'c', label: 'c', ref: { type: 'object', object: { kind: 'server' } } } as const
    expect(targetKeys({ kind: 'explorer', node: lost })).toEqual({ ...none, explorerProvider: 'sqlserver', explorerNode: 'server', explorerServerLost: true })
    expect(targetKeys({ kind: 'explorerTools', pane: 'explorer', popout: true, node: lost })).toEqual({ ...none, explorerToolsLost: true, explorerToolsPopout: true })
    const multiServer = { id: 1, lost: false, kind: 'server', connectionId: 'c', label: 'c', multiSelected: true, sameEngineMultiple: true, ref: { type: 'object', object: { kind: 'server' } } } as const
    expect(targetKeys({ kind: 'explorer', node: multiServer })).toEqual({ ...none, explorerProvider: 'sqlserver', explorerNode: 'server', explorerMultiSelected: true, explorerSameEngineMultiple: true })
    expect(targetKeys({ kind: 'explorerTools', pane: 'explorer', popout: false, node: multiServer })).toEqual(none)
    // Peek's menu item follows the Peek catalogue: a login peeks, a user does not.
    const principal = (kind: 'login' | 'user') => ({ id: 4, lost: false, kind, connectionId: 'c', label: 'p', ref: { type: 'object', object: kind === 'login' ? { kind, name: 'p' } : { kind, database: 'd', name: 'p' } } } as const)
    expect(targetKeys({ kind: 'explorer', node: principal('login') }).explorerNodePeekable).toBe(true)
    expect(targetKeys({ kind: 'explorer', node: principal('user') }).explorerNodePeekable).toBe(false)
    // Copy Name shows only for a node with a name to copy: an Agent job has one, an Agent error log (a numbered file) none.
    const agentRow = (kind: 'agentJob' | 'agentErrorLog') => ({ id: 5, lost: false, kind, connectionId: 'c', label: 'a', ref: { type: 'object', object: { kind, name: kind === 'agentJob' ? 'Nightly' : '0' } } } as const)
    expect(targetKeys({ kind: 'explorer', node: principal('login') }).explorerNodeNameless).toBe(false)
    expect(targetKeys({ kind: 'explorer', node: agentRow('agentJob') }).explorerNodeNameless).toBe(false)
    expect(targetKeys({ kind: 'explorer', node: agentRow('agentErrorLog') }).explorerNodeNameless).toBe(true)
    expect(targetKeys({ kind: 'dockTab', pane: 'editor', popout: false }).panePopout).toBe(false)
    expect(targetKeys({ kind: 'dockTab', pane: 'explorer', popout: true }).panePopout).toBe(true)
    const ssisHit = { kind: 'searchHit' as const, searchId: 's', index: 0, hit: { object: { kind: 'ssisPackage' as const, ssisFolder: 'Finance', ssisProject: 'Loads', name: 'Daily.dtsx' }, folder: 'ssisPackages' as const, label: 'Finance.Loads.Daily.dtsx' }, pane: false, node: { lost: false, kind: 'ssisPackage' as const, connectionId: 'c', label: 'Daily.dtsx', ref: { type: 'object' as const, object: { kind: 'ssisPackage' as const, ssisFolder: 'Finance', ssisProject: 'Loads', name: 'Daily.dtsx' } } }, state: {} }
    expect(targetKeys(ssisHit)).toMatchObject({ searchHitSchema: false, searchHitQualified: true, searchHitBracketed: false, searchHitBigQuery: false })
    const stepHit = { kind: 'searchHit' as const, searchId: 's', index: 1, hit: { object: { kind: 'agentJobStep' as const, schema: 'Nightly', name: 'Step 1' }, folder: 'agentJobs' as const, label: 'Nightly.Step 1' }, pane: false, node: { lost: false, kind: 'agentJob' as const, connectionId: 'c', label: 'Nightly.Step 1', ref: { type: 'object' as const, object: { kind: 'agentJob' as const, name: 'Nightly' } } }, state: {} }
    expect(targetKeys(stepHit)).toMatchObject({ searchHitSchema: false, searchHitQualified: true, searchHitBracketed: false, searchHitBigQuery: false })
    expect(targetKeys({ kind: 'documentTab', tabId: 't2', popout: false }).documentTabPopout).toBe(false)
    expect(targetKeys({ kind: 'documentTab', tabId: 't2', popout: true }).documentTabPopout).toBe(true)
    // Folders Filter Settings can narrow, with or without a filter; folders that list nothing to filter.
    const folder = (id: 'tables' | 'programmability', filtered?: boolean) => ({ id: 2, lost: false, kind: 'folder', folder: id, connectionId: 'c', label: id, ref: { type: 'folder', owner: { kind: 'database', name: 'd' }, folder: id }, ...(filtered ? { filtered } : {}) } as const)
    // explorerFolder names the folder, so only Tables offers New › Table….
    expect(targetKeys({ kind: 'explorer', node: folder('tables') })).toEqual({ ...none, explorerProvider: 'sqlserver', explorerNode: 'folder', explorerFolder: 'tables', explorerFolderFilterable: true })
    expect(targetKeys({ kind: 'explorer', node: folder('tables', true) })).toEqual({ ...none, explorerProvider: 'sqlserver', explorerNode: 'folder', explorerFolder: 'tables', explorerFolderFilterable: true, explorerFolderFiltered: true })
    expect(targetKeys({ kind: 'explorer', node: folder('programmability') })).toEqual({ ...none, explorerProvider: 'sqlserver', explorerNode: 'folder', explorerFolder: 'programmability' })
    // A fully loaded Columns folder has names to copy.
    const columns = { id: 3, lost: false, kind: 'folder', folder: 'columns', connectionId: 'c', label: 'Columns', ref: { type: 'folder', owner: { kind: 'table', database: 'd', schema: 's', name: 'n' }, folder: 'columns' }, insertable: true } as const
    expect(targetKeys({ kind: 'explorer', node: columns })).toEqual({ ...none, explorerProvider: 'sqlserver', explorerNode: 'folder', explorerFolder: 'columns', explorerFolderInsertable: true })
    // File commands act on the tab the menu is for.
    expect(targets.map(target => argsFor(target).tabId)).toEqual(['t1', undefined, undefined, 't4', 't2', 't3', undefined, undefined, 't5', undefined, undefined, 't7', undefined, 't6', undefined, undefined, undefined, 't8', 't9', 't10', 't11'])
    // The results toolbar's ⋯ runs its items as the toolbar's buttons do: the query, and no target to read a grid from.
    expect(argsFor(targets[13])).toEqual({ tabId: 't6' })
    expect(argsFor(targets[6])).toEqual({ target: targets[6] })
    // A Search Objects result's commands read its own selection keys over the tree's.
    expect(argsFor(targets[12])).toEqual({ target: targets[12], state: { explorerScriptTitle: 'table' } })
    expect(Object.keys(contextMenuLabels)).toEqual([...contextMenuIds])
  })
  it('treat text inputs, text areas, and editable content as text fields, but not the editor\'s own input', () => {
    for (const type of ['text', 'search', 'email', 'url', 'tel', 'number', 'password', 'TEXT']) expect(isEditableText(element('input', { type }).dom), type).toBe(true)
    expect(isEditableText(element('input').dom)).toBe(true)
    for (const type of ['checkbox', 'color', 'button', 'range']) expect(isEditableText(element('input', { type }).dom), type).toBe(false)
    expect(isEditableText(element('textarea').dom)).toBe(true)
    for (const tag of ['select', 'button', 'div']) expect(isEditableText(element(tag).dom), tag).toBe(false)
    const span = element('span'), editable = element('div', { attributes: { contenteditable: 'true' } }).append(span)
    expect(editableText(dom(span))).toBe(editable)
    expect(isEditableText(dom(element('div', { attributes: { contenteditable: 'false' } }).append(element('span')).children[0]))).toBe(false)
    expect(isEditableText(element('div', { className: 'native-edit-context', attributes: { contenteditable: 'true' } }).dom)).toBe(false)
    expect(isEditableText(element('textarea', { className: 'inputarea' }).dom)).toBe(false)
  })
  it('read a text field\'s facts: read-only, password, selection, empty, undo and redo', () => {
    const facts = (field: FakeElement, enabled: (command: 'undo' | 'redo') => boolean = () => true) => {
      const { kind, readOnly, secret, hasSelection, empty, canUndo, canRedo } = inputTarget(field.dom, enabled)
      return { kind, readOnly, secret, hasSelection, empty, canUndo, canRedo }
    }
    expect(facts(element('input', { value: 'abc', selectionStart: 1, selectionEnd: 3 }))).toEqual({ kind: 'input', readOnly: false, secret: false, hasSelection: true, empty: false, canUndo: true, canRedo: true })
    expect(facts(element('input', { type: 'password', value: 'x', selectionStart: 1, selectionEnd: 1 }), command => command === 'redo'))
      .toEqual({ kind: 'input', readOnly: false, secret: true, hasSelection: false, empty: false, canUndo: false, canRedo: true })
    expect(facts(element('textarea', { value: '', readOnly: true }))).toMatchObject({ readOnly: true, empty: true, hasSelection: false })
    expect(facts(element('input', { value: 'x', disabled: true }))).toMatchObject({ readOnly: true })
    // Number inputs have no selection range; the document's selection says whether text is selected.
    document.selection = '42'
    expect(facts(element('input', { type: 'number', value: '42', selectionStart: null, selectionEnd: null }))).toMatchObject({ hasSelection: true })
    document.selection = ''
    expect(facts(element('div', { attributes: { contenteditable: 'true' }, isContentEditable: true, textContent: 'text' }))).toMatchObject({ readOnly: false, empty: false, hasSelection: false })
    // An undo check that throws counts as possible: the command itself does nothing harmful.
    expect(facts(element('input', { value: 'x' }), () => { throw new Error('unsupported') })).toMatchObject({ canUndo: true, canRedo: true })
  })
})

/**
 * A window's worth of elements: a query tab with a button, a Dockview tab around a panel's tab content, the query
 * editor with its find widget, the quick input, and a dialog with fields.
 */
function page() {
  const doc = fakeDocument(), make = (tag: string, init?: ConstructorParameters<typeof FakeElement>[2]) => new FakeElement(doc, tag, init)
  const tabName = make('span', { className: 'tab-name' }), tabButton = make('button', { className: 'tab-select' }).append(tabName)
  const queryTab = make('div', { className: 'query-tab', attributes: { 'data-tab-id': 't1' } }).append(tabButton)
  const paneTitle = make('div', { className: 'dv-default-tab-content' }), paneClose = make('button')
  const paneTab = make('div', { className: 'pane-tab', attributes: { 'data-pane-tab': 'explorer' } }).append(paneTitle, paneClose)
  const dvTab = make('div', { className: 'dv-tab', attributes: { tabindex: '0' } }).append(paneTab)
  const line = make('span'), scrollbar = make('div', { className: 'scrollbar' }), findInput = make('textarea', { className: 'input', value: 'find' }), findToggle = make('div', { className: 'toggle' })
  const editContext = make('div', { className: 'native-edit-context' })
  const editor = make('div', { className: 'editor-host' }).append(make('div', { className: 'monaco-editor' }).append(
    make('div', { className: 'view-lines' }).append(line), scrollbar, editContext, make('div', { className: 'overlayWidgets' }).append(make('div', { className: 'find-widget' }).append(findInput, findToggle))))
  const paletteInput = make('input'), quickInput = make('div', { className: 'quick-input' }).append(paletteInput)
  const plain = make('div', { className: 'status-bar' })
  const body = make('body').append(queryTab, dvTab, editor, quickInput, plain)
  return { doc, body, tabName, tabButton, queryTab, paneTitle, paneClose, paneTab, dvTab, line, scrollbar, findInput, findToggle, editContext, editor, paletteInput, plain }
}

describe('menu target service', () => {
  function setup(tabId = 't1') {
    const elements = page()
    const service = new MenuTargetService({ editor: () => ({ container: dom(elements.editor), tabId }), commandEnabled: () => true })
    service.register(dom(elements.queryTab), registered => ({ kind: 'documentTab', tabId: (registered as unknown as FakeElement).dataset.tabId }))
    service.register(dom(elements.paneTab), () => ({ kind: 'dockTab', pane: 'explorer', popout: false }))
    return { service, ...elements }
  }
  it('finds the document tab of an editor group from the Dockview tab element around it (Shift+F10)', () => {
    const doc = fakeDocument(), make = (tag: string, init?: ConstructorParameters<typeof FakeElement>[2]) => new FakeElement(doc, tag, init)
    const documentTab = make('div', { className: 'query-tab', attributes: { 'data-tab-id': 't2' } })
    const host = make('div', { className: 'dv-tab', attributes: { tabindex: '0', role: 'tab' } }).append(documentTab)
    make('body').append(host)
    const service = new MenuTargetService({ commandEnabled: () => true })
    service.register(dom(documentTab), registered => ({ kind: 'documentTab', tabId: (registered as unknown as FakeElement).dataset.tabId }))
    expect(service.targetFor(dom(host))).toEqual({ target: { kind: 'documentTab', tabId: 't2' }, element: host, mark: host, focus: host })
  })
  it('finds registered elements from anything inside them, focusing the part that was clicked', () => {
    const { service, tabName, tabButton, queryTab } = setup()
    expect(service.targetFor(dom(tabName))).toEqual({ target: { kind: 'documentTab', tabId: 't1' }, element: queryTab, mark: queryTab, focus: tabButton })
    // The tab itself is not focusable, so a click on its padding moves no focus.
    expect(service.targetFor(dom(queryTab))).toEqual({ target: { kind: 'documentTab', tabId: 't1' }, element: queryTab, mark: queryTab })
  })
  it('hands the provider the element the menu was asked for on, so a grid can name the pressed row', () => {
    const doc = fakeDocument(), cell = new FakeElement(doc, 'div'), grid = new FakeElement(doc, 'div').append(cell)
    const service = new MenuTargetService()
    service.register(grid.dom, (_registered, from) => ({ kind: 'jobHistory', tabId: 'h1', ...from === cell.dom ? { row: 3 } : {} }))
    expect(service.targetFor(cell.dom)?.target).toEqual({ kind: 'jobHistory', tabId: 'h1', row: 3 })
    expect(service.targetFor(grid.dom)?.target).toEqual({ kind: 'jobHistory', tabId: 'h1' })
  })
  it('keeps a registered composite widget as the focus owner when an inner action opens its menu', () => {
    const doc = fakeDocument(), button = new FakeElement(doc, 'button', { attributes: { tabindex: '-1' } })
    const row = new FakeElement(doc, 'div').append(button), tree = new FakeElement(doc, 'div', { attributes: { tabindex: '0' } }).append(row)
    const service = new MenuTargetService()
    let owner: HTMLElement | undefined = tree.dom
    service.register(row.dom, () => ({ kind: 'explorer' }), () => owner)
    expect(service.targetFor(button.dom)).toEqual({ target: { kind: 'explorer' }, element: row, mark: row, focus: tree })
    expect(service.targetFor(row.dom)?.focus).toBe(tree)
    // Text fields keep their own focus and text menu, including an inline rename field inside this widget.
    const rename = new FakeElement(doc, 'input', { value: 'NewName' })
    row.append(rename)
    expect(service.targetFor(rename.dom)).toMatchObject({ target: { kind: 'input', element: rename }, focus: rename })
    // The resolver runs when the menu opens, falling back to the clicked control if the owner is no longer available.
    owner = undefined
    expect(service.targetFor(button.dom)?.focus).toBe(button)
  })
  it('resolves panel tabs inside Dockview\'s tab element, from the tab and from keyboard focus on it', () => {
    const { service, paneTitle, paneClose, dvTab } = setup()
    const expected = { target: { kind: 'dockTab', pane: 'explorer', popout: false }, element: dvTab, mark: dvTab }
    expect(service.targetFor(dom(paneTitle))).toEqual({ ...expected, focus: dvTab })
    expect(service.targetFor(dom(paneClose))).toEqual({ ...expected, focus: paneClose })
    expect(service.targetFor(dom(dvTab))).toEqual({ ...expected, focus: dvTab })
  })
  it('gives the query editor its menu, except on its scroll bars and widgets, and text fields theirs', () => {
    const { service, line, scrollbar, findInput, findToggle, editContext, editor } = setup()
    expect(service.targetFor(dom(line))).toEqual({ target: { kind: 'editor', tabId: 't1' }, element: editor })
    expect(service.targetFor(dom(editContext))).toEqual({ target: { kind: 'editor', tabId: 't1' }, element: editor })
    expect(service.targetFor(dom(scrollbar))).toBeNull()
    expect(service.targetFor(dom(findToggle))).toBeNull()
    // The find widget's input is a text field, which takes focus back from the editor before its menu opens, and is
    // outlined while the menu shows (its selection is not, without focus).
    expect(service.targetFor(dom(findInput))).toMatchObject({ target: { kind: 'input', element: findInput, empty: false }, element: findInput, focus: findInput, mark: findInput })
    const closed = setup('')
    expect(closed.service.targetFor(dom(closed.line))).toBeNull()
  })
  it('shows no menu in the quick input or where nothing registered, and survives a throwing provider', () => {
    const { service, paletteInput, plain, body } = setup()
    expect(service.targetFor(dom(paletteInput))).toBeNull()
    expect(service.targetFor(dom(plain))).toBeUndefined()
    expect(service.targetFor(null)).toBeUndefined()
    expect(service.targetFor({ nodeType: 9 } as unknown as Element)).toBeUndefined()
    service.register(dom(plain), () => null)
    expect(service.targetFor(dom(plain))).toBeNull()
    service.register(dom(body), () => { throw new Error('provider') })
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(service.targetFor(dom(body))).toBeUndefined()
      expect(report).toHaveBeenCalledOnce()
    } finally { report.mockRestore() }
  })
  it('resolves Query Output\'s views: the grid below its active cell, and Messages with their selected text', () => {
    const doc = fakeDocument(), make = (tag: string, init?: ConstructorParameters<typeof FakeElement>[2]) => new FakeElement(doc, tag, init)
    const view = (kind: string, attributes: Record<string, string> = {}) => make('div', { attributes: { 'data-output-view': kind, 'data-tab-id': 't1', ...attributes } })
    const number = make('div', { className: 'rg-rh' }), first = make('div', { className: 'rg-c' })
    const active = make('div', { className: 'rg-c is-act' })
    const grid = view('grid', { 'data-result-grid': '', 'data-result-entry': 'e3' }).append(make('div', { className: 'rg-scroll' }).append(make('div', { className: 'rg-row' }).append(number, first), make('div', { className: 'rg-row' }).append(active)))
    const text = make('pre', { textContent: 'hello' }), messages = view('messages').append(text), plan = view('plan').append(make('pre'))
    make('body').append(grid, messages, plan)
    const service = new MenuTargetService()
    const output = { kind: 'output', tabId: 't1', selectedText: '' }
    // A grid's target names its result by the entry key the grid carries; Messages name none.
    expect(service.targetFor(dom(number))).toEqual({ target: { ...output, view: 'grid', entry: 'e3', element: grid }, element: grid, focus: grid, anchor: active })
    active.classes.delete('is-act')
    expect(service.targetFor(dom(active))?.anchor).toBe(first)
    // A mounted grid names its anchor at event time, after painting a pending frame (a click just before Shift+F10
    // has not been painted yet); the DOM decides only without one.
    const painted = make('div', { className: 'rg-c' })
    const unregister = registerGridAnchor(dom(grid), () => dom(painted))
    expect(service.targetFor(dom(first))?.anchor).toBe(painted)
    unregister()
    expect(service.targetFor(dom(first))?.anchor).toBe(first)
    // Selected text counts only inside the view.
    doc.selection = 'hello'
    expect(service.targetFor(dom(text))?.target).toEqual({ ...output, view: 'messages', element: messages })
    doc.selectionIn = text
    expect(service.targetFor(dom(text))).toEqual({ target: { ...output, view: 'messages', selectedText: 'hello', element: messages }, element: messages, focus: messages })
    // Execution plans open as documents now; there is no plan view.
    expect(service.targetFor(dom(plan))).toBeUndefined()
    // The grid's cells are selected, not its text.
    doc.selectionIn = first
    expect(service.targetFor(dom(first))?.target).toMatchObject({ view: 'grid', selectedText: '' })
    for (const attributes of [{ 'data-output-view': 'chart' }, { 'data-tab-id': '' }] as Record<string, string>[]) {
      expect(service.targetFor(dom(make('div').append(view('messages', attributes)).children[0])), JSON.stringify(attributes)).toBeUndefined()
    }
    // A grid that names no entry is no target: no command could say which result it means.
    for (const attributes of [{}, { 'data-result-entry': '' }] as Record<string, string>[]) {
      expect(service.targetFor(dom(make('div').append(view('grid', attributes)).children[0])), JSON.stringify(attributes)).toBeUndefined()
    }
  })
  it('captures the clicked column and result identity, or the keyboard menu\'s active column', () => {
    const doc = fakeDocument(), make = (tag: string, init?: ConstructorParameters<typeof FakeElement>[2]) => new FakeElement(doc, tag, init)
    const text = make('span'), header = make('div', { attributes: { 'aria-colindex': '3' } }).append(text)
    const active = make('div', { className: 'rg-c is-act', attributes: { 'aria-colindex': '4' } })
    const grid = make('div', { attributes: { 'data-output-view': 'grid', 'data-tab-id': 'query', 'data-result-entry': 'e2', 'data-result-generation': '2', 'data-result-id': '7' } }).append(header, active)
    const service = new MenuTargetService()
    const clicked = service.targetFor(dom(text))!.target
    expect(clicked).toMatchObject({ kind: 'output', tabId: 'query', entry: 'e2', column: 1, result: { generation: 2, resultId: 7 } })
    expect(service.targetFor(dom(grid))!.target).toMatchObject({ column: 2 })
    header.setAttribute('aria-colindex', '5')
    expect(clicked).toMatchObject({ column: 1 })
    active.setAttribute('aria-colindex', '1')
    expect(service.targetFor(dom(grid))!.target).not.toHaveProperty('column')
    // Its result kind offers Transpose for a query's rows and a pivot, never a comparison, a plan set or a kind
    // it does not know, as the stored transpose's was (or an unmarked grid).
    expect(targetKeys(service.targetFor(dom(grid))!.target).outputGridTransposable).toBe(false)
    const transposable = (kind: string) => { grid.setAttribute('data-result-kind', kind); return targetKeys(service.targetFor(dom(grid))!.target).outputGridTransposable }
    expect(['rows', 'pivot', 'transpose', 'diff', 'executionPlan'].map(transposable)).toEqual([true, true, false, false, false])
    // A grid drawn transposed says so, and its menu's commands read that grid's own orientation as the toggle's state.
    grid.setAttribute('data-result-kind', 'rows')
    expect(service.targetFor(dom(grid))!.target).not.toHaveProperty('transposed')
    expect(argsFor(service.targetFor(dom(grid))!.target).state).toEqual({ resultsGridTransposed: false, resultsGridComparison: false, comparisonInputsOpen: false })
    grid.setAttribute('data-orientation', 'transposed')
    expect(service.targetFor(dom(grid))!.target).toMatchObject({ transposed: true })
    expect(argsFor(service.targetFor(dom(grid))!.target).state).toEqual({ resultsGridTransposed: true, resultsGridComparison: false, comparisonInputsOpen: false })
    grid.removeAttribute('data-orientation')
    // A comparison's grid is one for its menu's commands and target keys, with its inputs open only while the grid says so.
    grid.setAttribute('data-result-kind', 'diff')
    expect(targetKeys(service.targetFor(dom(grid))!.target).outputGridComparison).toBe(true)
    expect(argsFor(service.targetFor(dom(grid))!.target).state).toEqual({ resultsGridTransposed: false, resultsGridComparison: true, comparisonInputsOpen: false })
    grid.setAttribute('data-comparison-inputs', 'open')
    expect(argsFor(service.targetFor(dom(grid))!.target).state).toEqual({ resultsGridTransposed: false, resultsGridComparison: true, comparisonInputsOpen: true })
    grid.setAttribute('data-comparison-inputs', 'closed')
    expect(argsFor(service.targetFor(dom(grid))!.target).state).toMatchObject({ comparisonInputsOpen: false })
    grid.removeAttribute('data-comparison-inputs')
    grid.setAttribute('data-result-kind', 'rows')
    grid.setAttribute('data-orientation', 'transposed')
    // A grid drawn bare (Peek's rows) says so, which takes Pivot, Compare and the close commands out of its menu.
    expect(service.targetFor(dom(grid))!.target).not.toHaveProperty('bare')
    expect(targetKeys(service.targetFor(dom(grid))!.target).outputGridBare).toBe(false)
    // On a column's header, not a cell or a row number, the menu leaves out what More results tools also has for the whole result.
    const place = (at: Partial<OutputTarget>) => targetKeys({ kind: 'output', tabId: '1', view: 'grid', selectedText: '', element: dom(grid) as HTMLElement, ...at }).outputGridHeader
    expect([place({ column: 1 }), place({ column: 0 }), place({ column: 1, row: 0 }), place({ row: 0 }), place({}), place({ column: 1, bare: true }), place({ column: 1, view: 'live' })]).toEqual([true, true, false, false, false, false, false])
    grid.setAttribute('data-result-bare', '')
    expect(service.targetFor(dom(grid))!.target).toMatchObject({ bare: true })
    expect(targetKeys(service.targetFor(dom(grid))!.target).outputGridBare).toBe(true)
  })
  it('resolves a live view\'s grid as Query Output\'s view `live`, with its commands and the clicked or active column', () => {
    const doc = fakeDocument(), make = (tag: string, init?: ConstructorParameters<typeof FakeElement>[2]) => new FakeElement(doc, tag, init)
    const header = make('div', { attributes: { 'aria-colindex': '3' } })
    const active = make('div', { className: 'rg-c is-act', attributes: { 'aria-colindex': '4' } })
    const grid = make('div', { attributes: { 'data-output-view': 'live', 'aria-label': 'Sessions' } }).append(header, active)
    make('body').append(grid)
    const service = new MenuTargetService()
    // Until its grid registers its commands it has no menu (a stopped view's grid unmounted them).
    expect(service.targetFor(dom(header))).toBeUndefined()
    const live = { sortable: true, filterable: false } as LiveOutput
    const unregister = registerLiveOutput(dom(grid), live)
    const hit = service.targetFor(dom(header))!
    expect(hit).toMatchObject({ target: { kind: 'output', view: 'live', tabId: '', column: 1, live }, element: grid, anchor: active })
    expect(menuForTarget[hit.target.kind]).toBe('output.context')
    expect(service.targetFor(dom(grid))!.target).toMatchObject({ column: 2 })
    // It names no query, so File commands and Close Results have no tab to act on.
    expect(argsFor(hit.target).tabId).toBeUndefined()
    expect(targetKeys(hit.target)).toMatchObject({ outputView: 'live', outputLiveSortable: true, outputLiveFilterable: false, outputGridTransposable: false })
    // Only a grid whose source filters columns shows the Filter items.
    expect(targetKeys({ ...hit.target, live: { sortable: true, filterable: true } as LiveOutput } as MenuTarget).outputLiveFilterable).toBe(true)
    expect(targetKeys({ ...hit.target, live: { sortable: false } as LiveOutput } as MenuTarget).outputLiveSortable).toBe(false)
    unregister()
    expect(service.targetFor(dom(header))).toBeUndefined()
  })
  it("keeps a live grid's keys under an owner's own menu (Job Activity Monitor's row menu, AG-10)", () => {
    const doc = fakeDocument(), make = (tag: string, init?: ConstructorParameters<typeof FakeElement>[2]) => new FakeElement(doc, tag, init)
    const active = make('div', { className: 'rg-c is-act', attributes: { 'aria-colindex': '4' } })
    const grid = make('div', { attributes: { 'data-output-view': 'live', 'aria-label': 'Jobs' } }).append(active)
    const owner = make('div').append(grid)
    make('body').append(owner)
    const service = new MenuTargetService()
    const live = { sortable: true, filterable: true } as LiveOutput
    const unregister = registerLiveOutput(dom(grid), live)
    service.register(dom(owner), () => ({ kind: 'jobActivity', tabId: 't8' }))
    // The menu is the owner's; Query Output's keys (Alt+Down, Ctrl+S) still find the grid, with its active column.
    expect(service.targetFor(dom(active))!.target).toEqual({ kind: 'jobActivity', tabId: 't8' })
    expect(service.outputFor(dom(active))).toMatchObject({ kind: 'output', view: 'live', live, column: 2 })
    expect(service.outputFor(dom(owner))).toBeUndefined()
    unregister()
  })
  it("opens a job list's keyboard menu where its grid's own would, not below the whole list", () => {
    const doc = fakeDocument(), make = (tag: string, init?: ConstructorParameters<typeof FakeElement>[2]) => new FakeElement(doc, tag, init)
    const active = make('div', { className: 'rg-c is-act' }), head = make('div', { className: 'rg-head' })
    const grid = make('div', { attributes: { role: 'grid', 'data-output-view': 'live', 'aria-label': 'Jobs' } }).append(head, active), beside = make('button')
    const list = make('div').append(grid, beside)
    make('body').append(list)
    let anchor = active
    const unanchor = registerGridAnchor(dom(grid), () => dom(anchor)), service = new MenuTargetService()
    service.register(dom(list), () => ({ kind: 'jobActivity', tabId: 't8', fleet: true }))
    try {
      // Focus is on the grid itself, whose picked cell the grid names; with none picked it names its header.
      expect(service.targetFor(dom(grid))).toMatchObject({ target: { kind: 'jobActivity' }, element: list })
      expect(service.targetFor(dom(grid))!.anchor).toBe(active)
      anchor = head
      expect(service.targetFor(dom(grid))!.anchor).toBe(head)
      expect(service.targetFor(dom(beside))).not.toHaveProperty('anchor')
    } finally { unanchor() }
  })
  it("gives a job monitor's column headers the grid's own menu, with Sort and Fit Column and no job command, and its rows the jobs'", () => {
    const doc = fakeDocument(), make = (tag: string, init?: ConstructorParameters<typeof FakeElement>[2]) => new FakeElement(doc, tag, init)
    const header = make('div', { className: 'rg-ch' }), cell = make('div', { className: 'rg-c' })
    const grid = make('div', { attributes: { 'data-output-view': 'live', 'aria-label': 'Jobs' } }).append(header, cell)
    const list = make('div').append(grid)
    make('body').append(list)
    const facts = new Map<Element, GridTarget>([[dom(header), { column: 3 }], [dom(cell), { row: 1, column: 3 }]])
    const untarget = registerGridTarget(dom(grid), element => facts.get(element)), unregister = registerLiveOutput(dom(grid), { sortable: true, filterable: false } as LiveOutput)
    const service = new MenuTargetService()
    service.register(dom(list), (_list, from) => onGridHeader(from) ? undefined : { kind: 'jobActivity', tabId: 't8', fleet: true })
    const items = (from: FakeElement) => {
      const { target } = service.targetFor(dom(from))!
      const keys = { ...contextRecord('win32'), ...targetKeys(target) }
      return buildMenuModel(menuForTarget[target.kind], 'win32').flatMap(entry => entry.kind === 'command' && (!entry.when || evaluateWhen(entry.when, keys)) ? [entry.id] : [])
    }
    try {
      expect(service.targetFor(dom(header))!.target).toMatchObject({ kind: 'output', view: 'live', column: 3 })
      expect(items(header)).toEqual(expect.arrayContaining(['output.sortAscending', 'output.sortDescending', 'output.fitColumn']))
      expect(items(header).filter(id => id.startsWith('agent.'))).toEqual([])
      // A row, the area below the rows and the keyboard's menu (from the grid itself) are about the jobs.
      for (const from of [cell, grid, list]) expect(service.targetFor(dom(from))!.target).toMatchObject({ kind: 'jobActivity', fleet: true })
      expect(items(cell)).toContain('agent.startJobs')
    } finally { untarget(); unregister() }
  })
  it('reads a text field\'s facts again once it has focus', () => {
    let undo = false
    const doc = fakeDocument(), field = new FakeElement(doc, 'input', { value: 'x' })
    const service = new MenuTargetService({ commandEnabled: () => undo })
    const hit = service.targetFor(dom(field))!
    expect(hit.target).toMatchObject({ kind: 'input', canUndo: false })
    undo = true
    expect(service.refresh(hit.target)).toMatchObject({ kind: 'input', canUndo: true })
    const tab: MenuTarget = { kind: 'documentTab', tabId: 't1' }
    expect(service.refresh(tab)).toBe(tab)
  })
})

describe("a comparison grid's row menu", () => {
  it('passes whether the row it opened on has a possible match, else leaves the focused grid\'s to the state', () => {
    const base = { kind: 'output', tabId: 't1', view: 'grid', entry: 'e1', resultKind: 'diff', selectedText: '', element: {} as HTMLElement } as const
    expect(argsFor({ ...base, row: 2, rowHasPartner: true }).state).toMatchObject({ comparisonRowHasPartner: true })
    expect(argsFor({ ...base, row: 2 }).state).toMatchObject({ comparisonRowHasPartner: false })
    expect(argsFor(base).state).not.toHaveProperty('comparisonRowHasPartner')
    expect(argsFor({ ...base, resultKind: 'rows', row: 2 }).state).not.toHaveProperty('comparisonRowHasPartner')
  })
  it('gives a keyboard menu the active cell\'s possible match, and a clicked row number its own', () => {
    const doc = fakeDocument(), make = (tag: string, init?: ConstructorParameters<typeof FakeElement>[2]) => new FakeElement(doc, tag, init)
    const number = make('div', { className: 'rg-rn' }), plain = make('div', { className: 'rg-c' }), marked = make('div', { className: 'rg-c' })
    const grid = make('div', { attributes: { 'data-output-view': 'grid', 'data-tab-id': 'query', 'data-result-entry': 'e1', 'data-result-kind': 'diff' } }).append(number, plain, marked)
    make('body').append(grid)
    // The grid's answers (GridView.targetOf): row 3 is marked ? (a possible match), row 0 is not.
    const facts = new Map<Element, GridTarget>([[dom(number), { row: 0 }], [dom(plain), { row: 0, column: 1 }], [dom(marked), { row: 3, column: 2, partner: true }]])
    let active = marked
    const untarget = registerGridTarget(dom(grid), element => facts.get(element)), unanchor = registerGridAnchor(dom(grid), () => dom(active))
    const service = new MenuTargetService(), menu = (from: FakeElement) => service.targetFor(dom(from))!.target
    try {
      // Shift+F10 or the Menu key on a ? row offers Go to Possible Match, as a right click on its cell does.
      expect(menu(grid)).toMatchObject({ row: 3, column: 2, rowHasPartner: true })
      expect(argsFor(menu(grid)).state).toMatchObject({ comparisonRowHasPartner: true })
      expect(argsFor(menu(marked)).state).toMatchObject({ comparisonRowHasPartner: true })
      // A clicked row number keeps its own row and match: none here, though the active cell's row has one.
      expect(menu(number)).toMatchObject({ row: 0, column: 2 })
      expect(menu(number)).not.toHaveProperty('rowHasPartner')
      expect(argsFor(menu(number)).state).toMatchObject({ comparisonRowHasPartner: false })
      // On a row with no possible match the keyboard's menu offers none.
      active = plain
      expect(menu(grid)).toMatchObject({ row: 0, column: 1 })
      expect(menu(grid)).not.toHaveProperty('rowHasPartner')
      expect(argsFor(menu(grid)).state).toMatchObject({ comparisonRowHasPartner: false })
      // A clicked ? row number keeps its match while the active cell's row has none.
      facts.set(dom(number), { row: 3, partner: true })
      expect(menu(number)).toMatchObject({ row: 3, column: 1, rowHasPartner: true })
    } finally { untarget(); unanchor() }
  })
})
