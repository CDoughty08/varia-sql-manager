import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ExplorerNodeRef } from '../src/shared/explorer/refs'
import ExplorerRow, { PinnedServerRow, rowClick, changedSentence, connectionState, itemCount, Label, liveDatabase, liveJob, recoveryLabel, RowEnd, rowDescription, rowName, rowTooltip, schemaPrefix, shownSublabel, waitingNote, type RowActions, type RowProps } from '../src/renderer/src/explorer/ExplorerRow'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import ExplorerPinnedBand from '../src/renderer/src/explorer/ExplorerPinnedBand'
import { onlineStatus, type RowStatus } from '../src/renderer/src/explorer/ExplorerStatusService'
import { agentChips, agentJobChips, databaseChips, serverChips } from '../src/shared/explorer/status'
import { RowKind } from '../src/renderer/src/explorer/tree-model'
import type { TreeNode } from '../src/renderer/src/explorer/tree-model'
import { stylesheetRules } from './fixtures/css-rules'
import { computed, selectorParts } from './fixtures/css-cascade'
import { colorKeys, cssVariable } from '../src/shared/theme/registry'
import { contrastPairs } from '../src/shared/theme/contrast-pairs'
import { serverNameParts } from '../src/shared/server-name'
import { serverConnectionStatus } from '../src/renderer/src/explorer/connection-state'

// A server row draws its connection colour through the theme, which server rendering has no store for.
vi.mock('../src/renderer/src/core/WorkbenchContext', async original => ({ ...await original<object>(), useConnectionAccent: () => undefined }))

const tableRef: ExplorerNodeRef = { type: 'object', object: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' } }
/** A loaded node as ExplorerService keeps it, with `fields` over a table's defaults. */
function node(fields: Partial<TreeNode> = {}): TreeNode {
  return {
    id: 7, parent: 3, connectionId: 'c', ref: tableRef, kind: 'table', folder: undefined, level: 5, label: 'dbo.Orders', lower: 'dbo.orders', sublabel: undefined, detail: undefined,
    icon: 'table', subtype: undefined, status: undefined, created: undefined, hasChildren: true, expanded: false, children: undefined, staticCount: 0, total: undefined,
    cursor: undefined, load: 'none', more: 'none', error: undefined, connectionError: undefined, filtered: false, lost: false, showLoading: false, generation: 0, rev: 0,
    lastUsed: 0, descendants: 0, ...fields
  }
}

describe('Object Explorer rows', () => {
  it('offers the recovery action as a mouse button without adding another tree tab stop, and leaves loading rows inert', () => {
    const actions: RowActions = { select: vi.fn(), toggle: vi.fn(), activate: vi.fn(), reconnect: vi.fn(), remove: vi.fn(), dragStart: vi.fn(() => true), commitRename: vi.fn(async () => true), cancelRename: vi.fn(), peekHover: vi.fn(), click: vi.fn(), dragOver: vi.fn(), dragEnd: vi.fn() }
    for (const [kind, action, label] of [[RowKind.Error, 'retry', 'Retry'], [RowKind.MoreError, 'retry', 'Retry'], [RowKind.Stopped, 'continue', 'Continue loading'], [RowKind.Paused, 'continue', 'Continue loading'], [RowKind.Capped, 'filter', 'Filter…']] as const) {
      expect(recoveryLabel({ type: action, id: 7 })).toBe(label)
      const html = renderToStaticMarkup(createElement(ExplorerRow, {
        rowId: -7, kind, top: 0, level: 3, posinset: 0, setsize: 0, node: undefined, rev: 0, text: 'Recovery message', selected: false, draggable: false, active: false, color: undefined,
        actions, menuTarget: () => {}, recovery: { label, run: vi.fn() }
      }))
      expect(html).toContain(`class="oe-recovery-action" tabindex="-1" title="${label} (Enter)"`)
      expect(html).not.toContain('aria-disabled')
    }
    const loading = renderToStaticMarkup(createElement(ExplorerRow, {
      rowId: -7, kind: RowKind.Loading, top: 0, level: 3, posinset: 0, setsize: 0, node: undefined, rev: 0, text: 'Loading…', selected: false, draggable: false, active: false, color: undefined,
      actions, menuTarget: () => {}, recovery: { label: 'Retry', run: vi.fn() }
    }))
    expect(loading).toContain('aria-disabled="true"')
    expect(loading).not.toContain('<button')
    expect(recoveryLabel({ type: 'none' })).toBeUndefined()
  })

  it("pass a row's click to Open Peek as Tab's gesture, but not an arrow's or a double-click's second click", () => {
    const actions = { click: vi.fn() }
    const target = (twistie: boolean) => ({ closest: (selector: string) => twistie && selector === '.oe-twistie' ? {} : null }) as unknown as EventTarget
    rowClick(actions, 7, { ctrlKey: true, detail: 1, target: target(false) }, true)
    rowClick(actions, 7, { ctrlKey: true, detail: 2, target: target(false) }, true)
    rowClick(actions, 7, { ctrlKey: true, detail: 1, target: target(true) }, true)
    expect(actions.click).toHaveBeenCalledTimes(1)
    expect(actions.click).toHaveBeenCalledWith(7, expect.objectContaining({ ctrlKey: true }))
    // A row that does not expand has no arrow: its empty slot is the row's.
    rowClick(actions, 8, { ctrlKey: true, detail: 1, target: target(true) }, false)
    expect(actions.click).toHaveBeenLastCalledWith(8, expect.anything())
  })
  it('name a row by its label and sublabel as shown, then its state', () => {
    expect(rowName(node({ sublabel: '(System-Versioned)' }))).toBe('dbo.Orders (System-Versioned)')
    expect(rowName(node({ kind: 'folder', folder: 'tables', label: 'Tables', filtered: true }))).toBe('Tables (filtered)')
    expect(rowName(node({ kind: 'database', label: 'Legacy', sublabel: '(Offline)', status: 'unavailable' }))).toBe('Legacy (Offline), unavailable')
    expect(rowName(node({ kind: 'database', label: 'Locked', status: 'noAccess' }))).toBe('Locked, no access')
    expect(rowName(node({ kind: 'trigger', label: 'trg', status: 'disabled' }))).toBe('trg, disabled')
    expect(rowName(node({ kind: 'database', label: 'Archive', sublabel: '(Read-Only)', status: 'readOnly' }))).toBe('Archive (Read-Only)')
    expect(rowName(node({ load: 'error', error: { code: 'PERMISSION_DENIED', message: 'Denied.', retryable: true } }))).toBe('dbo.Orders, could not load')
    expect(rowName(node({ kind: 'server', label: 'crash-server', sublabel: '(SQL Server 16.0)', lost: true }))).toBe('crash-server (Disconnected)')
    // Characters that are invisible or reorder text are shown as markers, never acted on.
    expect(rowName(node({ label: 'dbo.‮sredro' }))).toBe('dbo.⟨U+202E⟩sredro')
  })
  it('give a tooltip with the kind, creation date, facts, status, and any error, within the detail limit', () => {
    expect(rowTooltip(node({ sublabel: '(System-Versioned)', created: '2024-05-01T09:30:00', detail: 'Owner dbo' }))).toBe('dbo.Orders (System-Versioned)\nTable · Created 2024-05-01 09:30\nOwner dbo')
    expect(rowTooltip(node({ kind: 'folder', folder: 'audits', label: 'Audits', load: 'error', error: { code: 'PERMISSION_DENIED', message: 'You do not have permission to view Audits.', retryable: true } })))
      .toBe('Audits\nCould not load: You do not have permission to view Audits.')
    expect(rowTooltip(node({ kind: 'database', label: 'Legacy', status: 'unavailable' }))).toBe('Legacy\nDatabase\nThe database is not available. Bring it online, then refresh Databases.')
    expect(rowTooltip(node({ kind: 'server', label: 'crash-server', sublabel: '(SQL Server 16.0)', lost: true })))
      .toBe('crash-server (Disconnected)\nServer\n(SQL Server 16.0)\nThis server is disconnected. Reconnect to browse fresh metadata, or remove it from Object Explorer.')
    expect(rowTooltip(node({ load: 'error', error: { code: 'NOT_FOUND', message: 'dbo.a\u202eb\nc no longer exists.', retryable: false } })))
      .toBe('dbo.Orders\nTable\nCould not load: dbo.a⟨U+202E⟩b⟨U+000A⟩c no longer exists.')
    const long = rowTooltip(node({ detail: 'x'.repeat(2000) }))
    expect(long).toHaveLength(512)
    expect(long.endsWith('…')).toBe(true)
  })
  it('describe a row with its tooltip after the name, which the accessible name already says', () => {
    expect(rowDescription(node({ sublabel: '(System-Versioned)', created: '2024-05-01T09:30:00', detail: 'Owner dbo' }))).toBe('Table · Created 2024-05-01 09:30\nOwner dbo')
    expect(rowDescription(node({ kind: 'database', label: 'Legacy', sublabel: '(Offline)', status: 'unavailable' })))
      .toBe('Database\nThe database is not available. Bring it online, then refresh Databases.')
    expect(rowDescription(node({ kind: 'folder', folder: 'tables', label: 'Tables' }))).toBeUndefined()
    expect(rowDescription(node({ detail: 'x'.repeat(2000) }))).toHaveLength(512)
  })
  it('shows automatic reconnect progress and actionable failure reasons from the target lifecycle', () => {
    const pending = node({ kind: 'server', label: 'Reporting', lost: true, connectionLifecycle: { state: 'connecting', attemptId: '00000000-0000-4000-8000-000000000001' } })
    expect(rowName(pending)).toBe('Reporting (Connecting…)')
    expect(connectionState(pending)).toBe('connecting')
    expect(rowDescription(pending)).toContain('A connection attempt is in progress.')
    const missing = { ...pending, connectionLifecycle: { state: 'disconnected' as const, reason: 'credentials-required' as const } }
    expect(shownSublabel(missing)).toBe('(Disconnected · Credentials required)')
    expect(rowTooltip(missing)).toContain('Choose Reconnect to enter credentials')
    expect(serverConnectionStatus(missing)?.action).toBe('Enter credentials')
    const signin = { ...missing, connectionLifecycle: { state: 'disconnected' as const, reason: 'sign-in-required' as const } }
    expect(rowName(signin)).toContain('Sign-in required')
    expect(serverConnectionStatus(signin)?.action).toBe('Sign in')
    expect(serverConnectionStatus({ ...pending, lost: false, connectionLifecycle: { state: 'disconnecting', attemptId: '00000000-0000-4000-8000-000000000002', handle: { id: '00000000-0000-4000-8000-000000000003', generation: 1 } } })?.label).toBe('Disconnecting…')
  })
  it('show a note another service keeps on a node after its sublabel, and its sentence in the tooltip and description', () => {
    const noted = node({ kind: 'ssisCatalog', label: 'SSISDB', note: { label: '(not updating)', sentence: 'Live updates stopped. This login cannot read the SSIS Catalog.' } })
    expect(rowName(noted)).toBe('SSISDB (not updating)')
    expect(rowTooltip(noted)).toBe('SSISDB (not updating)\nIntegration Services Catalog\nLive updates stopped. This login cannot read the SSIS Catalog.')
    expect(rowDescription(noted)).toBe('Integration Services Catalog\nLive updates stopped. This login cannot read the SSIS Catalog.')
    const html = renderToStaticMarkup(createElement(ExplorerRow, {
      rowId: 7, kind: RowKind.Node, top: 0, level: 3, posinset: 1, setsize: 1, node: noted, rev: 0, text: '', selected: false, draggable: false, active: false, color: undefined,
      actions: { select: vi.fn(), toggle: vi.fn(), activate: vi.fn(), reconnect: vi.fn(), remove: vi.fn(), dragStart: vi.fn(() => true), commitRename: vi.fn(async () => true), cancelRename: vi.fn(), peekHover: vi.fn(), click: vi.fn(), dragOver: vi.fn(), dragEnd: vi.fn() }, menuTarget: () => {}
    }))
    expect(html).toContain('<span class="oe-sublabel">(not updating)</span>')
  })
  it('render the inline Rename box in place of the label: the name after its schema, at most 128 units, named for the kind', () => {
    const actions: RowActions = { select: vi.fn(), toggle: vi.fn(), activate: vi.fn(), reconnect: vi.fn(), remove: vi.fn(), dragStart: vi.fn(() => true), commitRename: vi.fn(async () => true), cancelRename: vi.fn(), peekHover: vi.fn(), click: vi.fn(), dragOver: vi.fn(), dragEnd: vi.fn() }
    const render = (renaming: boolean, fields: Partial<TreeNode> = {}) => renderToStaticMarkup(createElement(ExplorerRow, {
      rowId: 7, kind: RowKind.Node, top: 0, level: 5, posinset: 1, setsize: 1, node: node(fields), rev: 0, text: '', selected: true, draggable: true, active: false, color: undefined, actions, menuTarget: () => {}, renaming
    }))
    const editing = render(true)
    expect(editing).toContain('<span class="explorer-rename"><bdi>dbo.</bdi><input maxLength="128" aria-label="Rename Table"')
    expect(editing).toContain('value="Orders"')
    expect(editing).not.toContain('oe-label')
    // While editing, the row cannot be dragged into a query, so selecting text in the box never starts a drag.
    expect(editing).not.toContain('draggable')
    // Under a schema's own folder the label is the name alone.
    expect(render(true, { label: 'Orders' })).toContain('<span class="explorer-rename"><input')
    expect([schemaPrefix('Sales.dbo.Orders', 'Orders'), schemaPrefix('corp.ann', 'corp.ann'), schemaPrefix('Orders', undefined)]).toEqual(['Sales.dbo.', '', ''])
    const plain = render(false)
    expect(plain).toContain('<bdi class="oe-label">dbo.Orders</bdi>')
    expect(plain).not.toContain('explorer-rename')
  })
  it('end a server row with its environment tag, and say it in the row name and tooltip', () => {
    const actions: RowActions = { select: vi.fn(), toggle: vi.fn(), activate: vi.fn(), reconnect: vi.fn(), remove: vi.fn(), dragStart: vi.fn(() => false), commitRename: vi.fn(async () => true), cancelRename: vi.fn(), peekHover: vi.fn(), click: vi.fn(), dragOver: vi.fn(), dragEnd: vi.fn() }
    const render = (fields: Partial<TreeNode>, environment?: string) => renderToStaticMarkup(
      createElement(ExplorerRow, { rowId: 1, kind: RowKind.Node, top: 0, level: 1, posinset: 1, setsize: 1, node: node(fields), rev: 0, text: '', selected: false, draggable: false, active: false, color: undefined, environment, actions, menuTarget: () => {} }))
    const server = { id: 1, parent: 0, kind: 'server' as const, ref: { type: 'object' as const, object: { kind: 'server' as const } }, label: 'sql-prod-01', sublabel: '(SQL Server 17.0 - dba)', level: 1 }
    const prod = render(server, 'Production')
    // In the row's end (RowEnd's indicator slot), before the connection dot.
    expect(prod).toContain('<span class="oe-end"><span class="environment-tag" data-place="explorer" data-tone="critical"><span class="status-pill tag small" data-tone="critical" title="Production environment"><span class="status-pill-label">PROD</span></span></span><span class="oe-dot" data-state="online"')
    expect(prod).toContain('aria-label="sql-prod-01 (SQL Server 17.0 - dba), Production environment"')
    expect(prod).toContain('title="sql-prod-01 (SQL Server 17.0 - dba)\nServer\nProduction environment"')
    expect(render(server, 'UAT')).toContain('data-tone="neutral" title="UAT environment"><span class="status-pill-label">UAT</span>')
    expect(render(server)).not.toContain('environment-tag')
    // Only a server row has one.
    expect(render({}, 'Production')).not.toContain('environment-tag')
  })
})

describe('Object Explorer row visuals', () => {
  const actions: RowActions = { select: vi.fn(), toggle: vi.fn(), activate: vi.fn(), reconnect: vi.fn(), remove: vi.fn(), dragStart: vi.fn(() => true), commitRename: vi.fn(async () => true), cancelRename: vi.fn(), peekHover: vi.fn(), click: vi.fn(), dragOver: vi.fn(), dragEnd: vi.fn() }
  // Folder and object rows need no workbench (server rows read the theme for their connection color).
  const render = (value: TreeNode, props: Partial<RowProps> = {}) => renderToStaticMarkup(createElement(ExplorerRow, {
    rowId: value.id, kind: RowKind.Node, top: 52, level: value.level, posinset: 1, setsize: 1, node: value, rev: 0, text: '', selected: false, draggable: false, active: false,
    color: undefined, actions, menuTarget: () => {}, ...props
  }))
  const tables = (fields: Partial<TreeNode> = {}) => node({ kind: 'folder', folder: 'tables', label: 'Tables', lower: 'tables', ref: { type: 'folder', owner: { kind: 'database', name: 'AppData' }, folder: 'tables' }, ...fields })
  const server = (fields: Partial<TreeNode> = {}) => node({ parent: 0, level: 1, kind: 'server', label: 'localhost', sublabel: '(SQL Server 17.0.1000.7 - sa)', brief: '17.0 · sa', ...fields })
  it('uses the folder colour and open glyph for Agent proxy subsystem folders', () => {
    const proxy = (expanded: boolean) => render(node({ kind: 'agentProxySubsystem', label: 'PowerShell', icon: 'folder', expanded }))
    expect(proxy(false)).toContain('class="oe-icon folder"')
    expect(proxy(false)).toContain('data-icon="folder"')
    expect(proxy(true)).toContain('class="oe-icon folder"')
    expect(proxy(true)).toContain('data-icon="folder-opened"')
  })
  it('count the objects a listing folder holds, without its static subfolders, once it has loaded', () => {
    expect(itemCount(tables({ total: 72, staticCount: 1 }))).toBe(71)
    expect(itemCount(tables())).toBeUndefined()
    expect(itemCount(node({ total: 3 }))).toBeUndefined()
    // A folder that lists nothing of its own (Security) has no count.
    expect(itemCount(node({ kind: 'folder', folder: 'serverSecurity', total: 2 }))).toBeUndefined()
    const markup = render(tables({ total: 1_235, staticCount: 1 }))
    expect(markup).toContain('<span class="oe-end"><span class="oe-count" aria-hidden="true">1,234</span></span>')
    expect(rowTooltip(tables({ total: 2, staticCount: 1 }))).toBe('Tables\n1 item')
    expect(rowDescription(tables({ total: 1_235, staticCount: 1 }))).toBe('1,234 items')
    // Placed by its offset, so rows below a taller server row sit lower; a row with nothing at its end has an empty one.
    expect(markup).toContain('transform:translateY(52px)')
    expect(render(node())).toContain('<span class="oe-end"></span>')
  })
  it('gives Pinned one pin icon and the same count and description as a listing folder', () => {
    const pinned = node({ kind: 'folder', syntheticKind: 'pinnedFolder', icon: 'folder', label: 'Pinned', total: 2 })
    for (const expanded of [false, true]) {
      const markup = render({ ...pinned, expanded })
      expect(markup).toContain('class="explorer-row folder oe-pinned-folder counted"')
      expect(markup.match(/data-icon="[^"]+"/g)).toEqual(['data-icon="pinned"'])
      expect(markup).toContain('aria-label="Pinned"')
      expect(markup).toContain('aria-description="2 items"')
      expect(markup).toContain('<span class="oe-end"><span class="oe-count" aria-hidden="true">2</span></span>')
    }
    expect(rowTooltip({ ...pinned, total: 1 })).toBe('Pinned\n1 item')
    expect(itemCount({ ...pinned, syntheticKind: 'connectionFolder' })).toBeUndefined()
    const item = render(node({ pinnedItem: true }), { actions: { ...actions, unpin: vi.fn() } })
    expect(item).toContain('title="Unpin Object"')
    expect(item).toContain('aria-label="Unpin dbo.Orders"')
  })
  it('mark a row that ends with a count, and say its indent, which its name\'s room depends on', () => {
    const markup = render(tables({ level: 4, total: 13 }))
    expect(markup).toContain('class="explorer-row folder counted"')
    expect(markup).toContain('--oe-indent:48px')
    expect(render(tables({ level: 4 }))).not.toContain('counted')
    expect(render(tables({ level: 4 }))).toContain('--oe-indent:48px')
  })
  it('mark a filtered folder in its name, its tooltip and with the badge that stands in for the word', () => {
    const markup = render(tables({ filtered: true }))
    expect(markup).toContain('class="explorer-row folder filtered"')
    expect(markup).toMatch(/<span class="oe-filtered">\(filtered\)<span class="oe-badge [^"]*codicon-filter-filled" data-badge="filtered" aria-hidden="true"><\/span><\/span>/)
    expect(rowTooltip(tables({ filtered: true, total: 3 }))).toBe('Tables (filtered)\n3 items')
    expect(render(tables())).not.toContain('filtered')
  })
  it('show a server\'s version and login in brief, keeping SSMS\'s text for its name and tooltip, and end with its connection', () => {
    expect(shownSublabel(server())).toBe('17.0 · sa')
    expect(shownSublabel(server({ lost: true }))).toBe('(Disconnected)')
    expect(shownSublabel(node({ sublabel: '(int, not null)' }))).toBe('(int, not null)')
    expect(rowName(server())).toBe('localhost (SQL Server 17.0.1000.7 - sa)')
    expect(rowTooltip(server())).toBe('localhost (SQL Server 17.0.1000.7 - sa)\nServer')
    expect([connectionState(server()), connectionState(server({ connectionError: { code: 'CONNECTION_LOST', message: 'x', retryable: true } })), connectionState(server({ lost: true }))]).toEqual(['online', 'error', 'lost'])
    const end = (props: Parameters<typeof RowEnd>[0]) => renderToStaticMarkup(createElement(RowEnd, props))
    expect(end({ connection: 'online' })).toBe('<span class="oe-end"><span class="oe-dot" data-state="online" title="Connected" aria-hidden="true"></span></span>')
    expect(end({ connection: 'error' })).toContain('data-state="error" title="Connection failed"')
    // Later indicators come first, then the count and dot, then a lost server's buttons.
    expect(end({ connection: 'lost', count: 3, children: createElement('i', null, 'PROD'), actions: createElement('b', null, 'Reconnect') }))
      .toBe('<span class="oe-end"><i>PROD</i><span class="oe-count" aria-hidden="true">3</span><span class="oe-dot" data-state="lost" title="Disconnected" aria-hidden="true"></span><b>Reconnect</b></span>')
    // The active query's server is marked by a glyph before its dot, not by a fill that would pass for a selection.
    expect(end({ connection: 'online', active: true })).toBe('<span class="oe-end"><span class="oe-active" title="Server of the active query" aria-hidden="true"><span class="codicon codicon-file-code" data-icon="file-code" aria-hidden="true"></span></span><span class="oe-dot" data-state="online" title="Connected" aria-hidden="true"></span></span>')
  })
  it('fill the connection dot only while a server is connected', () => {
    const dot = (state: string, forcedColors: boolean) => computed(['.oe-dot', `[data-state="${state}"]`], forcedColors)
    for (const forcedColors of [false, true]) {
      expect(dot('online', forcedColors).get('background-color')).toBe(forcedColors ? 'CanvasText' : 'var(--varia-objectExplorer-connectedIndicator)')
      for (const state of ['connecting', 'disconnecting', 'lost', 'error']) expect(dot(state, forcedColors).get('background-color'), `${state} ${forcedColors}`).toBe(forcedColors ? 'Canvas' : 'transparent')
    }
    expect(dot('connecting', false).get('border-color')).toBe('var(--varia-objectExplorer-disconnectedIndicator)')
    // Selected rows in forced colors draw the same shapes.
    for (const state of ['connecting', 'disconnecting', 'lost', 'error']) for (const row of ['.explorer-row[aria-selected="true"]', '.explorer-pinned-server[data-selected]'])
      expect(stylesheetRules().flatMap(rule => rule.selector.startsWith(`${row} .oe-dot`) && rule.selector.includes(`[data-state="${state}"]`) ? rule.declarations.map(value => `${value.property}: ${value.value}`) : [])).toContain('background: Highlight')
  })
  it('show a database\'s live state as chips in place of its listed sublabel, and say when it differs from the list', () => {
    const database = (fields: Partial<TreeNode> = {}) => node({ kind: 'database', label: 'Sales', lower: 'sales', ref: { type: 'object', object: { kind: 'database', name: 'Sales' } }, icon: 'database', level: 3, ...fields })
    const restoring: RowStatus = { chips: databaseChips({ name: 'Sales', state: 1, userAccess: 1, readOnly: false, standby: false }, { name: 'Sales', command: 'RESTORE DATABASE', percent: 42 }), live: true, words: 'Restoring 42 %, Single user', state: 'unavailable' }
    // Listed online, now restoring: chips at the row's end, no sublabel, dimmed with the unavailable badge, and a note.
    const markup = render(database(), { status: restoring })
    expect(markup).toContain('<span class="oe-end"><span class="oe-chips" aria-hidden="true" style="--oe-chip-digits:4"><span class="status-pill small" data-tone="running" title="The database is being restored, or waits for more backups to restore (WITH NORECOVERY). RESTORE DATABASE: 42 % done.">')
    // The percentage never gives way: the word beside it goes first, and the pill still reads the whole label.
    expect(markup).toContain('<span class="status-pill-label">RESTORING </span><span class="status-pill-value">42 %</span>')
    expect(markup).toContain('<span class="status-pill-label">SINGLE USER</span>')
    expect(markup).not.toContain('oe-sublabel')
    expect(markup).toContain('class="explorer-row dimmed has-chips"')
    expect(markup).toContain('aria-label="Sales (Restoring 42 %, Single user), unavailable"')
    expect(markup).toContain(`aria-description="Database\nThe database is not available. Bring it online, then refresh Databases.\n${changedSentence}"`)
    // Listed offline, now online: no chips, no sublabel, not dimmed, and the note says to refresh.
    const online = render(database({ sublabel: '(Offline)', status: 'unavailable', hasChildren: false }), { status: onlineStatus })
    expect(online).toContain('<span class="oe-end"></span>')
    expect(online).not.toContain('Offline')
    expect(online).not.toContain('dimmed')
    expect(online).toContain(`title="Sales\nDatabase\n${changedSentence}"`)
    // Listed as it is: no note. A login without access keeps noAccess while the database is usable.
    expect(render(database({ sublabel: '(Read-Only)', status: 'readOnly' }), { status: { chips: databaseChips({ name: 'Sales', state: 0, userAccess: 0, readOnly: true, standby: false }), live: true, words: 'Read-only', state: 'readOnly' } }))
      .toContain('title="Sales (Read-only)\nDatabase"')
    expect(liveDatabase(database({ status: 'noAccess' }), onlineStatus)).toMatchObject({ node: { status: 'noAccess' }, changed: false })
    expect(liveDatabase(database({ status: 'noAccess' }), restoring)).toMatchObject({ node: { status: 'unavailable' }, changed: true })
    // Without live status (no sample yet, the probe failing, or the setting off) the row is as listed.
    expect(render(database({ sublabel: '(Offline)', status: 'unavailable' }))).toContain('<span class="oe-sublabel">(Offline)</span>')
    // Other rows take no database state from a status.
    expect(render(node(), { status: restoring })).not.toMatch(/Restoring|RESTORING|oe-chips/)
  })
  it('show SQL Server Agent\'s state chips and Agent XPs sublabel, and say them in its accessible name and tooltip (AG-1)', () => {
    const agent = node({ kind: 'agent', label: 'SQL Server Agent', lower: 'sql server agent', ref: { type: 'object', object: { kind: 'agent' } }, icon: 'agent', level: 2, parent: 1 })
    const { chips, sublabel } = agentChips({ xps: 0, state: 1 }, undefined)
    const status: RowStatus = { chips, live: true, words: 'Stopped, Agent XPs disabled', ...sublabel ? { sublabel } : {} }
    const markup = render(agent, { status })
    expect(markup).toContain('aria-label="SQL Server Agent, Stopped, Agent XPs disabled"')
    expect(markup).toContain('title="SQL Server Agent\nSQL Server Agent\nStopped, Agent XPs disabled"')
    expect(markup).toContain('<span class="oe-sublabel">Agent XPs disabled</span>')
    expect(markup).toContain('<span class="status-pill-label">STOPPED</span>')
    // Without a status (no sample, unknown state) the row is as listed.
    expect(render(agent)).not.toMatch(/oe-chips|oe-sublabel/)
  })
  it('show a job\'s live state chip, say it in its accessible name and tooltip, and dim it as the read finds it disabled (AG-12)', () => {
    const job = (fields: Partial<TreeNode> = {}) => node({ kind: 'agentJob', label: 'Index maintenance', lower: 'index maintenance', ref: { type: 'object', object: { kind: 'agentJob', name: 'Index maintenance' } }, icon: 'agent-job', level: 4, parent: 9, hasChildren: false, jobId: 'a', ...fields })
    const running = agentJobChips({ enabled: 'Yes', status: 'Executing', step: 'Step 2 of 4 · Rebuild', lastOutcome: 'Succeeded' }, true)
    const markup = render(job(), { status: { chips: running.chips, live: true, words: 'Running, step 2 of 4', enabled: true } })
    expect(markup).toContain('aria-label="Index maintenance, Running, step 2 of 4"')
    expect(markup).toContain('Running, step 2 of 4"')
    expect(markup).toContain('<span class="status-pill-label">Running · step 2/4</span>')
    expect(markup).not.toContain('dimmed')
    // Listed enabled, read disabled: dimmed and badged as disabled, and says so; listed disabled, read enabled: neither.
    const disabled = render(job(), { status: { chips: [], live: true, words: '', enabled: false } })
    expect(disabled).toContain('dimmed')
    expect(disabled).toContain('aria-label="Index maintenance, disabled"')
    const enabled = render(job({ status: 'disabled' }), { status: { chips: [], live: true, words: '', enabled: true } })
    expect(enabled).not.toContain('dimmed')
    expect(liveJob(job({ status: 'disabled' }), { chips: [], live: true, words: '' }).status).toBe('disabled')
    const listed = job()
    expect(liveJob(listed, { chips: [], live: true, words: '', enabled: true })).toBe(listed)
    // A row listed after the read (a Disable re-lists it at once) keeps its listing's state until a newer read.
    const relisted = job({ status: 'disabled', listedAt: 2000 })
    expect(liveJob(relisted, { chips: [], live: true, words: '', enabled: true, enabledAt: 1000 })).toBe(relisted)
    expect(liveJob(relisted, { chips: [], live: true, words: '', enabled: true, enabledAt: 3000 }).status).toBeUndefined()
    expect(liveJob(job({ listedAt: 2000 }), { chips: [], live: true, words: '', enabled: false, enabledAt: 1000 }).status).toBeUndefined()
    // Without a status (Jobs folder's view not sampling) the row is as listed.
    expect(render(job())).not.toMatch(/oe-chips/)
    // While its view waits for a live slot: the last read's chip, faded, and said as of when in the name and tooltips.
    const since = new Date(2026, 10, 30, 14, 2, 7).getTime()
    const waiting = render(job(), { status: { chips: running.chips, live: true, words: 'Running, step 2 of 4', enabled: true, waiting: { since } } })
    expect(waiting).toContain('class="oe-chips waiting"')
    expect(waiting).toContain('aria-label="Index maintenance, Running, step 2 of 4 (as of 14:02:07; live status is waiting for a free slot)"')
    expect(waiting).toContain('As of 14:02:07; live status is waiting for a free slot.')
    expect(waitingNote({})).toBe('live status is waiting for a free slot')
    expect(waitingNote(undefined)).toBeUndefined()
    expect(markup).not.toContain('waiting')
  })
  it('show a login\'s Disabled or Connect denied as a static chip beside its badge, and say it in words', () => {
    const login = (name: string, fields: Partial<TreeNode> = {}) => node({ kind: 'login', label: name, lower: name.toLowerCase(), ref: { type: 'object', object: { kind: 'login', name } }, icon: 'login', level: 4, hasChildren: false, subtype: 'sql', ...fields })
    const sa = login('sa', { subtype: 'sa', status: 'disabled', detail: 'SQL Server authentication · Disabled · Password policy enforced' })
    const denied = login('Denied', { status: 'noAccess', detail: 'SQL Server authentication · Permission to connect denied' })
    const plain = login('AppUser', { detail: 'SQL Server authentication' })
    // The chip's words replace the generic state words, as a server's chips say theirs.
    expect(rowName(sa)).toBe('sa, Disabled')
    expect(rowName(denied)).toBe('Denied, Permission to connect denied')
    expect(rowName(plain)).toBe('AppUser')
    // The tooltip's state is the chip's sentence: a database's "cannot open this database" would be wrong for a login.
    expect(rowTooltip(denied)).toBe('Denied\nLogin\nSQL Server authentication · Permission to connect denied\nCONNECT SQL is denied: the login cannot connect.')
    expect(rowDescription(sa)).toBe('Login\nSQL Server authentication · Disabled · Password policy enforced\nThe login is disabled: new connections are refused; open sessions continue.')
    const disabledRow = render(sa), deniedRow = render(denied), plainRow = render(plain)
    expect(disabledRow).toContain('<span class="oe-chips" aria-hidden="true"><span class="status-pill small" data-tone="neutral" title="The login is disabled: new connections are refused; open sessions continue.">')
    expect(disabledRow).toContain('<span class="status-pill-label">DISABLED</span>')
    expect(disabledRow).toContain('data-badge="disabled"')
    expect(deniedRow).toContain('data-tone="warning"')
    expect(deniedRow).toContain('<span class="status-pill-label">CONNECT DENIED</span>')
    expect(deniedRow).toContain('data-badge="noAccess"')
    // A row with static chips keeps its name whole up to 65 % of the row while the chips give way (styles.css, M5).
    for (const markup of [disabledRow, deniedRow]) expect(markup).toContain('class="explorer-row dimmed has-chips static-chips"')
    expect(plainRow).not.toMatch(/oe-chips|dimmed|data-badge|static-chips|has-chips/)
    expect(plainRow).toContain('aria-label="AppUser"')
    // Disabled and denied permission to connect: the disabled badge, both chips and both phrases, since Enable alone would
    // leave it unable to connect.
    const both = login('Retired', { status: 'disabled', connectDenied: true, detail: 'SQL Server authentication · Disabled · Permission to connect denied' })
    expect(rowName(both)).toBe('Retired, Permission to connect denied, Disabled')
    expect(rowDescription(both)).toBe('Login\nSQL Server authentication · Disabled · Permission to connect denied\nCONNECT SQL is denied: the login cannot connect.\nThe login is disabled: new connections are refused; open sessions continue.')
    const bothRow = render(both)
    expect(bothRow).toContain('data-badge="disabled"')
    expect([...bothRow.matchAll(/<span class="status-pill-label">([^<]*)<\/span>/g)].map(match => match[1])).toEqual(['CONNECT DENIED', 'DISABLED'])
    // connectDenied alone is what the status already says for a login only denied; it adds nothing to a database.
    expect(rowName(login('Denied', { status: 'noAccess', connectDenied: true }))).toBe('Denied, Permission to connect denied')
    // Other kinds keep their status words and no chip: a disabled trigger, a database the login cannot open.
    expect(render(node({ kind: 'trigger', label: 'trg', status: 'disabled' }))).not.toContain('oe-chips')
    expect(rowName(node({ kind: 'database', label: 'Locked', status: 'noAccess' }))).toBe('Locked, no access')
  })
  it('end a server row with its live chips before its environment tag, and say them after its name', () => {
    const chips = serverChips(2, [{ name: 'AG‮1', health: 1, role: 1 }])
    const status: RowStatus = { chips, live: true, words: chips.map(chip => chip.words).join(', ') }
    const markup = render(server(), { status })
    expect(markup).toContain('<span class="status-pill-value">2</span><span class="status-pill-label"> Agent jobs</span>')
    // Group names are the server's text: markers for hidden characters, in the chip and its tooltip.
    expect(markup).toContain('<span class="status-pill-label">AG⟨U+202E⟩1 partially healthy</span>')
    expect(markup).toContain('title="Availability groups\nAG⟨U+202E⟩1: partially healthy, primary"')
    expect(markup).toContain('aria-label="localhost (SQL Server 17.0.1000.7 - sa), Availability groups: AG⟨U+202E⟩1 partially healthy, SQL Server Agent: 2 jobs running"')
    expect(markup).toContain('<span class="oe-sublabel">17.0 · sa</span>')
  })
  it('shows the label whole, with markers for hidden characters', () => {
    expect(render(node())).toContain('<bdi class="oe-label">dbo.Orders</bdi>')
    expect(renderToStaticMarkup(createElement(Label, { text: 'dbo.a\u202eorders' }))).toBe('<bdi class="oe-label">dbo.a⟨U+202E⟩orders</bdi>')
  })
  it('uses only the server for ellipsis and keeps the login when the row changes state', () => {
    for (const name of ['sql', '127.0.0.1,14517']) {
      const brief = 'long_explorer_login', label = `${name} (${brief})`
      const row = server({ label, serverName: { name }, brief, sqlIdentity: brief })
      const html = render(row, { environment: 'Production' })
      expect(html).toContain(`data-name="${label}"`)
      expect(html).toContain(`aria-label="${label} `)
      expect(html).toContain(`<span class="oe-sublabel">${brief}</span>`)
      const top = html.split(`data-name="${label}">`)[1].split('</bdi>')[0]
      expect(top.replace(/<[^>]*>/g, '')).toBe(name)
      expect(render({ ...row, connectionLifecycle: { state: 'connecting', attemptId: '12345678-1234-4567-8123-123456789012' } })).toContain(`${brief} · Connecting…`)
    }
  })
  it('renders flush 2-line server bands with line 1 identity/ENV/dot and line 2 sublabel/chips/active glyph', () => {
    const chips = serverChips(2, [])
    const status: RowStatus = { chips, live: true, words: chips.map(chip => chip.words).join(', ') }
    const markup = render(server({ label: 'Production ERP', brief: 'prod-sql-01 · 16.0 · sa' }), { active: true, environment: 'Production', status })
    expect(markup).toContain('<span class="oe-server-top">')
    expect(markup).toContain('<span class="oe-server-sub">')
    expect(markup).not.toContain('oe-accent')
    expect(markup).toContain('<bdi class="oe-label">Production ERP</bdi>')
    expect(markup).toContain('<span class="status-pill-label">PROD</span>')
    expect(markup).toContain('<span class="oe-sublabel">prod-sql-01 · 16.0 · sa</span>')
    expect(markup).toContain('<span class="oe-active" title="Server of the active query"')
    expect(markup).toContain('Agent jobs</span>')
  })
  it('shortens a server\'s own name in its middle, with its domain on the second line, and leaves a custom name as given', () => {
    const own = server({ label: 'PROD-SQLCLUSTER-EU-WEST-01.corp.contoso.local', brief: 'corp.contoso.local · 16.0', serverName: serverNameParts('PROD-SQLCLUSTER-EU-WEST-01.corp.contoso.local') })
    const markup = render(own)
    expect(markup).toContain('<bdi class="oe-label" data-name="PROD-SQLCLUSTER-EU-WEST-01.corp.contoso.local"><span class="middle-ellipsis"><span>PROD-SQLCLUSTER-EU</span><span>-WEST-01</span></span></bdi>')
    expect(markup).toContain('<span class="oe-sublabel">corp.contoso.local · 16.0</span>')
    expect(markup).toMatch(/aria-label="PROD-SQLCLUSTER-EU-WEST-01\.corp\.contoso\.local \(SQL Server/)
    expect(markup).toMatch(/title="PROD-SQLCLUSTER-EU-WEST-01\.corp\.contoso\.local /)
    // A connection's state reads the same with and without a domain; the accessible name keeps its parentheses.
    const connecting = { connectionLifecycle: { state: 'connecting' } } as Partial<TreeNode>, withDomain = render({ ...own, ...connecting }), plain = render(server(connecting))
    expect(withDomain).toContain('<span class="oe-sublabel">corp.contoso.local · Connecting…</span>')
    expect(plain).toContain('<span class="oe-sublabel">Connecting…</span>')
    expect([withDomain, plain].map(text => /aria-label="[^"]* \(Connecting…\)"/.test(text))).toEqual([true, true])
    expect(render(server({ label: 'Reporting for everyone in the west' }))).toContain('<bdi class="oe-label">Reporting for everyone in the west</bdi>')
  })
  it('puts the check box in the icon\'s place while servers are picked, so names stay where they are', () => {
    const icons = (markup: string) => (markup.match(/class="oe-icon[ "]/g) ?? []).length
    expect([icons(render(server())), render(server()).includes('oe-server-check')]).toEqual([1, false])
    const picking = render(server(), { inMultiSelect: true })
    expect([icons(picking), picking.includes('oe-server-check')]).toEqual([0, true])
  })
  it('renders a compact PK badge on primary-key columns and marks column rows and static system folders', () => {
    const pkCol = node({ kind: 'column', label: 'OrderId', icon: 'key', sublabel: '(PK, int, not null)', level: 6, hasChildren: false })
    const plainCol = node({ kind: 'column', label: 'CustomerName', icon: 'symbol-field', sublabel: '(nvarchar(50), null)', level: 6, hasChildren: false })
    const sysFolder = node({ kind: 'folder', folder: 'systemTables', label: 'System Tables', icon: 'folder', level: 5 })
    const pkHtml = render(pkCol)
    expect(pkHtml).toContain('class="explorer-row column"')
    expect(pkHtml).toContain('<span class="oe-pk-badge" aria-hidden="true">PK</span>')
    expect(pkHtml).toContain('<span class="oe-sublabel">(int, not null)</span>')
    expect(pkHtml).toContain('aria-label="OrderId (PK, int, not null)"')
    const plainHtml = render(plainCol)
    expect(plainHtml).toContain('class="explorer-row column"')
    expect(plainHtml).not.toContain('oe-pk-badge')
    expect(plainHtml).toContain('<span class="oe-sublabel">(nvarchar(50), null)</span>')
    expect(render(sysFolder)).toContain('class="explorer-row folder system-folder"')
  })
})

describe('Object Explorer row styles', () => {
  const rules = stylesheetRules().filter(rule => !rule.at.length)
  /** The top-level declarations of `property` on rules that list `selector` (one part of a selector list, exactly). */
  const declared = (selector: string, property: string) => rules.filter(rule => selectorParts(rule.selector).includes(selector))
    .flatMap(rule => rule.declarations.filter(declaration => declaration.property === property).map(declaration => declaration.value))
  it('let a server\'s chips give way before its address, by whole words, down to a glyph and a count', () => {
    const shrink = (selector: string) => Number(declared(selector, 'flex')[0].split(' ')[1])
    expect([shrink('.oe-server-sub .oe-sublabel'), declared('.oe-server-sub .oe-chips', 'flex')]).toEqual([1, ['1 0 var(--oe-chip-least)']])
    expect(declared('.oe-server-sub .oe-chips', 'flex-wrap')).toEqual(['wrap'])
    expect(declared('.oe-server-sub .oe-chips > .status-pill > .status-pill-label', 'width')).toEqual(['calc-size(max-content, clamp(0px, (100cqi - var(--oe-chip-least) + 1px - size) * 9999, size))'])
    // The end's parts share the line with the address; as one box they would hold their whole width.
    expect(declared('.oe-server-sub-end', 'display')).toEqual(['contents'])
  })
  it('show a one-line row\'s chip whole, or as its glyph and count: never part of its word', () => {
    // Its most is its own width or the glyph's, by the room the chips have; live-smoke sweeps the widths.
    expect(declared('.oe-end > .oe-chips > .status-pill', 'max-width')).toEqual(['calc-size(max-content, clamp(var(--oe-chip-least), max(100% + 0.5px - size, 1px - 100%) * 9999, size))'])
    // Where the word does not fit, the end wraps over the room the name leaves for the glyph and count, so no other space is left.
    const row = '.explorer-row.has-chips'
    expect([declared(row, 'flex-wrap'), declared(row, 'overflow'), declared('.oe-chips-room', 'width'), declared(row + ' > .oe-end', 'margin')]).toEqual([['wrap'], ['clip'], ['var(--oe-room)'], ['calc(-1 * var(--varia-row)) 0 0 calc(-1 * var(--oe-room) - var(--varia-space-1))']])
    expect([declared('.oe-chips > .status-pill', 'flex'), declared('.oe-end > .oe-chips', 'flex-wrap')]).toEqual([['none'], ['wrap']])
  })
  it('show an item count whole or not at all, and cut a deep row\'s name inside the pane', () => {
    // The end wraps below the row, which clips it; explorer-smoke measures it in the narrowest pane.
    const row = '.explorer-row:is(.counted, .filtered)'
    expect([declared(row, 'flex-wrap'), declared(row, 'align-content'), declared(row, 'overflow'), declared('.oe-count', 'flex')]).toEqual([['wrap'], ['flex-start'], ['clip'], ['none']])
    expect([declared('.oe-label', 'width'), declared('.explorer-row', '--oe-label-room')]).toEqual([['var(--oe-label-share)'], ['max(0px, 100cqw - var(--oe-indent, 0px) - 49px)']])
    // The name asks for all its text, so the count and "(filtered)" never come back at its cost.
    expect(declared(`${row} > .oe-label`, 'width')).toEqual(['calc-size(max-content, min(size, var(--oe-label-room)))'])
    expect(declared('.oe-filtered', 'flex')).toEqual(['none'])
  })
  it('leave out a pinned row\'s chip glyph beside its word at every width, as its return in a wider pane could take the word away', () => {
    const pinned = stylesheetRules().filter(rule => rule.selector.startsWith('.oe-pinned-item .oe-chips'))
    expect(pinned.flatMap(rule => rule.declarations)).toContainEqual({ property: 'position', value: 'absolute' })
    expect(pinned.flatMap(rule => rule.at)).toEqual([])
    // The least width is the first chip's: a later chip measured by it lost a word shorter than the first one's count.
    expect(pinned.filter(rule => rule.declarations.some(({ value }) => value.includes('--oe-chip-least'))).flatMap(rule => selectorParts(rule.selector)).filter(selector => !selector.includes('.status-pill:first-child'))).toEqual([])
  })
  it('give a sublabel beside chips room only once the name is whole, and before the row\'s end', () => {
    const grow = (selector: string) => Number(declared(selector, 'flex')[0].split(' ')[0])
    const row = '.explorer-row.has-chips', sublabel = Number(declared(`${row} > .oe-sublabel`, 'flex-grow')[0]), lead = grow('.oe-label') / grow('.oe-sublabel')
    expect([grow(`${row} > .oe-label`) / sublabel, grow(`${row} > .explorer-rename`) / sublabel]).toEqual([lead, lead])
    expect(sublabel / grow(`${row} > .oe-end`)).toBeGreaterThanOrEqual(100)
  })
  it('leave a chip its word at any width it fits in: no width hides it', () => {
    expect(stylesheetRules().filter(({ selector, declarations }) => selector.includes('.oe-chips') && selector.includes('.status-pill-label') && declarations.some(({ property }) => property === 'display'))).toEqual([])
  })
  it('put a live status notice before the listing\'s name and age in the footer, which wrap away from it', () => {
    const footer = '.explorer-footer:has(> .explorer-live)'
    expect([declared('.explorer-footer', 'flex-wrap'), declared(footer, 'flex-wrap'), declared(footer, 'align-content')]).toEqual([['nowrap'], ['wrap-reverse'], ['flex-end']])
    // Beside it the listing's age asks for its least, so it wraps away whole, past the footer's padding too, rather than
    // pushing the notice. The name wraps away from the age in turn; explorer-smoke sweeps the widths.
    const freshness = footer + ' .explorer-freshness'
    expect([declared(footer, 'row-gap'), declared(freshness, 'flex-basis'), declared(freshness, 'flex-wrap'), declared(freshness, 'align-content')]).toEqual([['var(--varia-space-2)'], ['min-content'], ['wrap-reverse'], ['flex-end']])
    expect(declared(freshness + ' > .stale-badge', 'max-width')).toEqual(['100%'])
  })
  it('keep a preset environment whole at any width: the server\'s name gives way beside it', () => {
    expect([declared('.oe-end > .environment-tag:not([data-custom])', 'flex'), declared('.oe-end > .environment-tag:not([data-custom])', 'max-width')]).toEqual([['none'], ['none']])
    const top = '.oe-server-top:has(> .oe-end > .environment-tag:not([data-custom]))'
    expect([declared(top + ' > .oe-end', 'flex-shrink'), declared(top + ' > .oe-label', 'min-width')]).toEqual([['0'], ['0']])
  })
  it('open the list of further pinned servers against the row that was clicked', () => {
    for (const [edge, side] of [['top', 'bottom'], ['bottom', 'top']]) {
      const menu = `.explorer-pin-band[data-edge="${edge}"] .explorer-pin-menu`
      const anchor = declared(`.explorer-pin-band[data-edge="${edge}"] .explorer-pin-more`, 'anchor-name')
      expect(anchor).toHaveLength(1)
      expect([declared(menu, 'position-anchor'), declared(menu, 'position-area')]).toEqual([anchor, [side]])
    }
    // The row it opens from stays in view, so the list has the rest of the tree's height.
    expect(declared('.explorer-pin-menu', 'max-height')).toEqual(['calc(var(--explorer-tree-height) - var(--varia-row))'])
  })
  it('give the picking check box the icon\'s width, so nothing beside it moves', () => {
    expect([...declared('.oe-server-check', 'width'), ...declared('.oe-server-check', 'margin'), ...declared('.oe-icon', 'width')]).toEqual(['14px', '0 1px', '16px'])
    expect(rules.filter(rule => rule.selector.includes('data-has-check'))).toEqual([])
  })
  it('draw a server\'s hairlines from the edges its row names, in the connection\'s color when it has one', () => {
    const line = '.explorer-row.server::after', first = '.explorer-row.server:is([data-lines~="above"], [data-accent][data-lines~="pane"])::after'
    expect([declared(line, 'border'), declared(first, 'border-top-width'), declared('.explorer-row.server[data-lines~="below"]::after', 'border-bottom-width')])
      .toEqual([['0 solid var(--varia-sideBarSectionHeader-border)'], ['1px'], ['1px']])
    expect(declared('.explorer-row.server[data-accent]::after', 'border-color')).toEqual(['var(--server-accent)'])
    // The row's own outline, its focus ring, is painted over them and the color's wash, so the ring keeps one color.
    expect([declared(line, 'z-index'), declared('.explorer-row.server[data-accent]::before', 'z-index'), declared('.explorer-row.server', 'isolation')]).toEqual([['-1'], ['-1'], ['isolate']])
    // In high contrast the lines are the system's text color, a connection's too, and the Rename box keeps the system's colors.
    const forced = (selector: string) => stylesheetRules().filter(rule => rule.at.join(' ') === '@media (forced-colors: active)' && selectorParts(rule.selector).includes(selector)).flatMap(rule => rule.declarations)
    for (const server of [line, ':root[data-theme-type] .explorer-row.server[data-accent]::after']) expect(forced(server)).toEqual([{ property: 'border-color', value: 'CanvasText' }, { property: 'opacity', value: '1' }])
    expect(forced('.explorer-rename')).toEqual([{ property: 'forced-color-adjust', value: 'auto' }])
    // The row over further pinned servers draws its line only where no server beside it draws one.
    expect(rules.filter(rule => /\.explorer-pin-(more|overflow)/.test(rule.selector) && rule.declarations.some(({ property, value }) => property === 'box-shadow' && value !== 'none' || /^border-(top|bottom)/.test(property))).map(rule => rule.selector))
      .toEqual(['.explorer-pin-more[data-lined]', '.explorer-pin-band[data-edge="bottom"] .explorer-pin-more[data-lined]'])
    const lined = (edge: 'top' | 'bottom', first: number) => renderToStaticMarkup(createElement(ExplorerPinnedBand, { edge, band: { headers: [1], offsets: [first], overflow: [0], overflowHeight: 22, height: 66 }, onWheel: () => {}, renderServer: () => null })).includes('data-lined')
    expect([lined('top', 22), lined('top', 10), lined('bottom', 0)]).toEqual([false, true, true])
    const others = rules.filter(rule => /\.explorer-pinned-server|\.explorer-row\.server(?!::after)/.test(rule.selector) && !rule.selector.includes('::after') && rule.declarations.some(({ property, value }) => property === 'box-shadow' && value !== 'none' || /^border-(top|bottom)/.test(property)))
    expect(others.map(rule => rule.selector)).toEqual([])
    const html = renderToStaticMarkup(createElement(ExplorerRow, { rowId: 1, kind: RowKind.Node, top: 0, level: 1, posinset: 1, setsize: 1, lines: 'above below', node: node({ id: 1, kind: 'server', ref: { type: 'object', object: { kind: 'server' } }, label: 'server-a', level: 1 }), rev: 0, text: '',
      selected: false, draggable: false, active: false, color: undefined, actions: {} as RowActions, menuTarget: () => {} }))
    expect(html).toContain('data-lines="above below"')
  })
  it('hold the ends of the rows still when the scrollbar appears', () => {
    expect(declared('.explorer-tree', 'scrollbar-gutter')).toEqual(['stable'])
  })
  it('show a primary key as a fact, not in the amber of a state that needs attention', () => {
    expect([declared('.oe-pk-badge', 'background'), declared('.oe-pk-badge', 'color')]).toEqual([['var(--varia-statusPill-neutralBackground)'], ['var(--varia-statusPill-neutralForeground)']])
  })
  it('start the Rename box its border and padding before the label, so the name stays where it was', () => {
    const [padding, border, margin] = ['padding', 'border', 'margin-inline-start'].map(property => declared('.explorer-rename', property)[0])
    expect(parseInt(margin)).toBe(-(parseInt(padding.split(' ')[1]) + parseInt(border)))
    // The row's own font size, and a selection in the theme's colors.
    expect([declared('.explorer-rename', 'font-size'), declared('.explorer-rename > input', 'font')]).toEqual([[], ['inherit']])
    // It never asks for more than the row has, which focusing it would scroll the tree sideways for.
    expect([declared('.explorer-rename', 'min-width'), declared('.explorer-rename > input', 'flex')]).toEqual([['0'], ['1 1000 80px']])
    const selection = stylesheetRules().find(rule => selectorParts(rule.selector).includes('input::selection'))
    expect([selection?.at, selection?.declarations]).toEqual([['@media (forced-colors: none)'], [{ property: 'background', value: 'var(--varia-editor-selectionBackground)' }]])
  })
  it('fill a pinned server only when it is selected, not when it is the section above the rows', () => {
    expect(rules.filter(rule => rule.selector.includes('data-current-section'))).toEqual([])
    expect(declared('.explorer-pinned-server.explorer-row[data-selected]', 'background')).toEqual(['var(--varia-list-inactiveSelectionBackground)'])
    expect(declared('.explorer-tree-frame:focus-within .explorer-pinned-server.explorer-row[data-selected]', 'background')).toEqual(['var(--varia-list-activeSelectionBackground)'])
  })
  it('keeps the unplugged mark within the server icon and clear of the name', () => {
    expect(declared('.oe-icon .oe-badge[data-badge="lost"]', 'right')).toEqual(['0'])
  })
  it('colour each status badge by its state, a denied login and a database the login cannot open in amber', () => {
    const colours = Object.fromEntries(['disabled', 'error', 'unavailable', 'lost', 'noAccess', 'loading'].map(badge => [badge, declared(`.oe-badge[data-badge="${badge}"]`, 'color')]))
    expect(colours).toEqual({
      disabled: ['var(--varia-errorForeground)'], error: ['var(--varia-errorForeground)'], unavailable: ['var(--varia-descriptionForeground)'], lost: ['var(--varia-descriptionForeground)'],
      noAccess: ['var(--varia-warningForeground)'], loading: []
    })
  })
  it('fill a badge\'s disc with its row\'s fill over the side bar, on every row state and in the row rules\' order', () => {
    const states = ['.explorer-row.active-connection', '.explorer-row:hover', '.explorer-row[aria-selected="true"]', '.explorer-tree:focus .explorer-row[aria-selected="true"]']
    const order = (selector: string) => rules.findIndex(rule => selectorParts(rule.selector).includes(selector))
    const keyOf = new Map(colorKeys.map(key => [`var(${cssVariable(key)})`, key]))
    for (const state of states) {
      const [fill] = declared(state, 'background')
      expect(fill, state).toMatch(/^var\(--varia-[\w-]+\)$/)
      expect(declared(`${state} .oe-badge`, 'background'), state).toEqual([`linear-gradient(${fill}, ${fill}) var(--varia-sideBar-background)`])
      // The red, amber and gray badges are contrast-checked on that disc, as on the plain side bar.
      for (const foreground of ['errorForeground', 'warningForeground', 'descriptionForeground'] as const) {
        for (const background of [['sideBar.background'], ['sideBar.background', keyOf.get(fill)]]) {
          expect(contrastPairs.some(pair => pair.foreground === foreground && pair.background.join() === background.join()), `${foreground} on ${background.join(' + ')}`).toBe(true)
        }
      }
    }
    const rowOrder = states.map(order), badgeOrder = states.map(state => order(`${state} .oe-badge`))
    expect(badgeOrder.every(at => at >= 0)).toBe(true)
    expect([...badgeOrder].sort((a, b) => a - b)).toEqual(badgeOrder)
    expect([...rowOrder].sort((a, b) => a - b)).toEqual(rowOrder)
  })
  it('keep a selected row\'s badge and dot in the system selection colors under forced colors, focused or not, in the tree and pinned', () => {
    const row = ['.explorer-row', '[aria-selected="true"]', ':hover'], pinned = ['.explorer-pinned-server', '.explorer-row', '[data-selected]', ':hover']
    const places = { row: [['.explorer-tree'], row], 'focused row': [['.explorer-tree', ':focus'], row], pinned: [['.explorer-tree-frame'], pinned], 'focused pinned': [['.explorer-tree-frame', ':focus-within'], pinned] }
    for (const [place, ancestors] of Object.entries(places)) {
      const drawn = (simple: string[], ...parents: string[][]) => { const style = computed(simple, true, [...ancestors, ...parents]); return ['background-color', 'color', 'border-color'].map(property => style.get(property)) }
      // A folder's filter badge sits beside its icon; a server has none.
      for (const parent of ancestors[1] === row ? ['.oe-icon', '.oe-filtered'] : ['.oe-icon']) {
        for (const badge of ['disabled', 'unavailable', 'noAccess']) expect(drawn(['.oe-badge', `[data-badge="${badge}"]`], [parent]).slice(0, 2), `${place} ${parent} ${badge}`).toEqual(['Highlight', 'HighlightText'])
      }
      expect([drawn(['.oe-dot']), drawn(['.oe-dot', '[data-state="error"]'])].map(([background, , border]) => [background, border]), place).toEqual([['HighlightText', 'HighlightText'], ['Highlight', 'HighlightText']])
    }
  })
  it('draw a selected row\'s name and second line in the selection\'s color when it is dimmed too, in the tree and pinned', () => {
    // The dimmed rules' own :not() that hold for a row: those naming none of its selectors.
    const dimmed = rules.flatMap(rule => [...rule.selector.matchAll(/\.explorer-row\.dimmed(:not\([^)]*\))/g)].map(match => match[1]))
    expect(dimmed.length).toBeGreaterThan(0)
    const holding = (row: string[]) => [...row, ...new Set(dimmed.filter(not => !selectorParts(not.slice(5, -1)).some(inner => row.includes(inner))))]
    const treeRow = ['.explorer-row', '.dimmed', '.server'], pinnedRow = ['.explorer-pinned-server', ...treeRow]
    const places = { row: ['.explorer-tree', treeRow, '[aria-selected="true"]', ':focus'], pinned: ['.explorer-tree-frame', pinnedRow, '[data-selected]', ':focus-within'] } as const
    for (const [place, [frame, row, selected, focus]] of Object.entries(places)) {
      const color = (part: string, forced: boolean, state: string[], frameState: string[] = []) => computed([part], forced, [[frame, ...frameState], holding([...row, ...state])]).get('color')
      for (const part of ['.oe-label', '.oe-sublabel']) {
        expect([color(part, false, []), color(part, true, [])], `${place} ${part}`).toEqual(['var(--varia-disabledForeground)', 'GrayText'])
        for (const frameState of [[], [focus]]) {
          // The name takes the row's own color; the second line keeps its color, HighlightText under forced colors.
          expect(color(part, false, [selected], frameState) ?? 'inherit', `${place} ${part} selected ${frameState}`).toBe(part === '.oe-label' ? 'inherit' : 'var(--varia-objectExplorer-sublabelForeground)')
          expect(color(part, true, [selected], frameState) ?? 'inherit', `${place} ${part} selected ${frameState}, forced colors`).toBe(part === '.oe-label' ? 'inherit' : 'HighlightText')
        }
      }
    }
  })
  it('keep a login\'s name whole up to 65 % of its row while its static chips give way first (M5)', () => {
    expect(declared('.explorer-row.static-chips', '--oe-label-share')).toEqual(['65cqw'])
    // The row's share reaches the name only while the name declares none of its own.
    const own = (...row: string[]) => computed(['.oe-label'], false, [['.explorer-row', ...row]]), held = (...row: string[]) => computed(['.explorer-row', ...row])
    expect([own().has('--oe-label-share'), own('.has-chips', '.static-chips').has('--oe-label-share')]).toEqual([false, false])
    expect([held().get('--oe-label-share'), held('.has-chips', '.static-chips').get('--oe-label-share')]).toEqual(['min(35cqw, 10em, var(--oe-label-room))', '65cqw'])
    expect(declared('.explorer-row.has-chips > .oe-label', 'width')).toEqual(['calc-size(max-content, min(size, var(--oe-label-share), max(0px, var(--oe-label-most))))'])
    expect(declared('.explorer-row.has-chips > .oe-label', 'min-width')).toEqual(['0'])
  })
  it('drop a one-line row\'s sublabel whole below 4em instead of cutting it to a stray "(" (UI-193)', () => {
    expect(declared('.oe-sublabel', 'min-width')).toEqual(['calc-size(max-content, min(size, 4em))'])
    expect(declared('.oe-server-sub .oe-sublabel', 'min-width')).toEqual(['0'])
    expect(declared('.explorer-row.has-chips > .oe-sublabel', 'min-width')).toEqual(['0'])
    const subRow = '.explorer-row:not(.server, .has-chips):has(> .oe-sublabel)'
    expect([declared(subRow, 'flex-wrap'), declared(subRow, 'align-content'), declared(subRow, 'overflow')]).toEqual([['wrap'], ['flex-start'], ['clip']])
    expect([declared(`${subRow} > .oe-label`, 'flex'), declared(`${subRow} > .oe-label`, 'width'), declared(`${subRow} > .oe-label`, 'min-width')])
      .toEqual([['1000 1 auto'], ['calc-size(max-content, min(size, var(--oe-label-room)))'], ['0']])
    expect(declared('.explorer-row.column .oe-label', 'width')).toEqual(['calc-size(max-content, min(size, var(--oe-label-room)))'])
    expect(declared('.explorer-row:not(.server, .has-chips):has(> .oe-sublabel):has(> .oe-end > .oe-actions) > .oe-end', 'position')).toEqual(['absolute'])
  })
  it('draw jump arrows (arrow-up / arrow-down) instead of expand chevrons on pinned server bands (UI-292)', () => {
    const server = node({ id: 1, kind: 'server', ref: { type: 'object', object: { kind: 'server' } }, label: 'prod-sql-02', level: 1, expanded: false })
    const pinned = (edge: 'top' | 'bottom', level = 1) => renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench: {
        explorer: { menuNode: () => undefined, settle: () => ({ multiSelected: [] }) },
        gestures: { matches: () => false },
        menus: { registerTarget: () => ({ dispose: () => {} }) },
        theme: { getSnapshot: () => ({ resolved: { type: 'dark', colors: {} } }), subscribe: () => () => {} }
      } as unknown as Workbench,
      children: createElement(PinnedServerRow, { node: { ...server, level }, edge, current: false, selected: false, active: false, color: undefined, menu: false, jump: () => {} })
    }))
    const topHtml = pinned('top'), bottomHtml = pinned('bottom')
    expect(topHtml).toContain('data-icon="arrow-up"')
    expect(topHtml).not.toContain('data-icon="chevron-up"')
    expect(bottomHtml).toContain('data-icon="arrow-down"')
    expect(bottomHtml).not.toContain('data-icon="chevron-down"')
    expect(topHtml + bottomHtml).not.toContain('oe-grouped-server')
    for (const edge of ['top', 'bottom'] as const) expect(pinned(edge, 2)).toContain('oe-grouped-server')
  })
})
