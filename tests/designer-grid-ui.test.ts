// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import TableDesigner from '../src/renderer/src/designer/TableDesigner'
import { TableDesignerService } from '../src/renderer/src/designer/TableDesignerService'
import type { ExplorerMenuNode } from '../src/renderer/src/menus/targets'
import { commandDescriptor } from '../src/shared/commands/catalog'
import { designerStrings, tablePropertySpecs } from '../src/shared/designer/catalog'
import { keptDesignerText } from '../src/shared/designer/kept'
import type { TableDesignerModel } from '../src/shared/designer/schema'
import { stylesheetRules } from './fixtures/css-rules'
import { connectionInfo, connectionOptions, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const settled = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)) }
const model: TableDesignerModel = { database: 'AppData', band: 16, schemas: ['dbo', 'sales'], schemasTruncated: false, defaultSchema: 'dbo', defaultFilegroup: 'PRIMARY', canCreate: true }
const tablesNode: ExplorerMenuNode = {
  id: 5, lost: false, kind: 'folder', folder: 'tables', connectionId: 'c1', label: 'Tables',
  ref: { type: 'folder', owner: { kind: 'database', name: 'AppData' }, folder: 'tables' }
}

describe('Table Designer UI fixes (H6b, M21, M22, M25, P12)', () => {
  let host: HTMLElement
  let root: Root

  let cleanups: (() => void)[] = []

  beforeEach(() => {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    cleanups.splice(0).forEach(fn => fn())
    host.remove()
    vi.restoreAllMocks()
  })

  async function mountDesigner(columns: readonly string[] = ['Id', 'Name']) {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { tableDesigner: model, elapsedMs: 1 } }))
    const id = fixture.designers.open(tablesNode)
    await settled()
    columns.forEach((name, index) => fixture.designers.setCell(id, index, 'name', name))
    fixture.designers.setCurrent(id, 0, 'name')
    const wb = {
      designers: fixture.designers,
      commands: fixture.commands,
      context: fixture.context,
      keybindings: fixture.keybindings,
      menuTargets: { register: () => ({ dispose() {} }) },
      platform: 'win32'
    } as unknown as Workbench
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(TableDesigner, { documentId: id }) }))
    })
    return { fixture, id, state: () => fixture.designers.get(id)! }
  }

  it('keeps the server and database in the designer location even when the tab is narrow', async () => {
    const { state } = await mountDesigner(['Id'])
    const path = host.querySelector('nav[aria-label="Location"]')
    expect(path?.textContent).toContain(state().server)
    expect(path?.textContent).toContain(state().database)
  })

  function setInputValue(input: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }

  it('keeps editing keyed by stable row.key and commits before row commands so blur never corrupts adjacent columns (H6b)', async () => {
    const { fixture, id, state } = await mountDesigner(['Id', 'Name'])
    const nameCellRow1 = document.getElementById(`${id}-cell-1-name`)!
    await act(async () => { nameCellRow1.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    const editor = host.querySelector<HTMLInputElement>('input.designer-editor')!
    expect(editor).not.toBeNull()
    await act(async () => { setInputValue(editor, 'Title') })
    // Insert Column above row 1 while editor is open: uncommitted edit commits to 'Name' (now row 2), not the newly inserted row 1.
    await act(async () => { fixture.designers.insertColumn(id) })
    expect(state().rows.map(r => r.name)).toEqual(['Id', '', 'Title'])
    // A late blur from the old input must not overwrite row 1.
    await act(async () => { editor.dispatchEvent(new FocusEvent('focusout', { bubbles: true })) })
    expect(state().rows.map(r => r.name)).toEqual(['Id', '', 'Title'])

    // Delete Column while editing row 1: uncommitted edit does not bleed into shifted 'Title' row.
    const row1Name = document.getElementById(`${id}-cell-1-name`)!
    await act(async () => { row1Name.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    const editor2 = host.querySelector<HTMLInputElement>('input.designer-editor')!
    await act(async () => { setInputValue(editor2, 'TempCol') })
    await act(async () => {
      fixture.designers.deleteColumns(id)
      editor2.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    })
    expect(state().rows.map(r => r.name)).toEqual(['Id', 'Title'])
  })

  it('keeps its toolbar as the design allows while a query in another group is the active document', async () => {
    const { fixture, id, state } = await mountDesigner(['Id', 'Name'])
    const button = (command: 'insertColumn' | 'setPrimaryKey') => host.querySelector<HTMLButtonElement>(`.table-designer-toolbar button[aria-label="${commandDescriptor(`tableDesigner.${command}`).title}"]`)!
    const query = fixture.documents.create('Test.sql', 'SELECT 1', 'master')
    await act(async () => { await settled() })
    expect([fixture.documents.getSnapshot().activeId, button('insertColumn').disabled, button('setPrimaryKey').disabled]).toEqual([query.id, false, false])
    await act(async () => { button('insertColumn').click(); await settled() })
    expect([fixture.designers.get(id), state().rows.map(row => row.name)]).toEqual([state(), ['', 'Id', 'Name']])
  })

  it('says a stopped save in a warning and a failed one in an error, as notifications that go with the next edit', async () => {
    const { fixture, id, state } = await mountDesigner(['Id'])
    type Reply = Awaited<ReturnType<typeof fixture.api.executeObjectAction>>
    const answered = (code: 'CANCELLED' | 'SQL_ERROR'): Reply => ({ ok: true, value: { steps: [], messages: [], elapsedMs: 1, error: { code, message: 'No.', retryable: true } } })
    const save = async (reply: Reply) => {
      fixture.api.executeObjectAction.mockResolvedValueOnce(reply)
      await act(async () => { const saving = fixture.designers.save(id); fixture.designers.answerName(id, 'Orders'); await saving })
    }
    const shown = () => fixture.notifications.getSnapshot().visible.map(({ severity, message, autoHide, report }) => ({ severity, message, autoHide, code: report?.code }))
    // Also when the backend could not confirm in time that SQL Server ended it: that one waits to be read.
    for (const [reply, message, autoHide] of [[answered('CANCELLED'), `dbo.Orders: ${designerStrings.stopped}`, true], [{ ok: false, error: 'Canceled.', code: 'CANCELLED' }, `dbo.Orders: ${designerStrings.stoppedUnknown}`, false]] as const) {
      await save(reply)
      expect(shown()).toEqual([{ severity: 'warning', message, autoHide, code: 'CANCELLED' }])
      await save(answered('SQL_ERROR'))
      expect(shown()).toEqual([{ severity: 'error', message: 'dbo.Orders: No.', autoHide: false, code: 'SQL_ERROR' }])
    }
    await act(async () => { fixture.designers.setCell(id, 0, 'name', 'OrderId') })
    expect([shown(), state().error]).toEqual([[], undefined])
  })

  it('keeps the location header and grid in place while the toolbar shows save progress, Stop and read-only status', async () => {
    const { fixture, id } = await mountDesigner(['Id'])
    const parts = () => [...host.querySelector('.table-designer')!.children].map(element => element.className)
    const toolbar = host.querySelector('.table-designer-toolbar')!
    const button = (text: string) => [...toolbar.querySelectorAll('button')].find(item => item.textContent === text)
    const status = toolbar.querySelector('[role="status"]')!
    const still = ['document-header', 'table-designer-toolbar', 'table-designer-main']
    expect([parts(), status.textContent, button('Stop')]).toEqual([still, '', undefined])
    let answer!: (reply: Awaited<ReturnType<typeof fixture.api.executeObjectAction>>) => void
    fixture.api.executeObjectAction.mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
    let saving!: Promise<boolean>
    await act(async () => { saving = fixture.designers.save(id); fixture.designers.answerName(id, 'Orders'); await settled() })
    expect([parts(), status.textContent, !!button('Stop')]).toEqual([still, designerStrings.savingStatus, true])
    await act(async () => { answer({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } }); await saving })
    expect([parts(), status.textContent, button('Stop')]).toEqual([still, '', undefined])
    expect(fixture.notifications.getSnapshot().visible).toMatchObject([{ severity: 'success', message: designerStrings.saved('dbo.Orders') }])
    await act(async () => { button(designerStrings.savedChip)!.click() })
    expect(document.querySelector('.state-chip-popover')?.textContent).toBe(designerStrings.savedDetail('dbo.Orders'))
  })

  it('says on the toolbar that a kept design waits for its server, and names each design that is ready once it connects', async () => {
    const { fixture, id } = await mountDesigner(['Id'])
    const targetId = '00000000-0000-4000-8000-000000000077', handle = '00000000-0000-4000-8000-000000000102'
    const kept = ['Orders', 'Items'].map(name => {
      fixture.designers.setTableProperty(id, 'tableName', name)
      return fixture.designers.reopenKept({ name, state: fixture.documents.keepCustom(id)!, targetId }).id
    })
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(TableDesigner, { documentId: kept[0] }) })) })
    const chip = () => [...host.querySelectorAll<HTMLButtonElement>('.table-designer-toolbar button')].find(item => item.textContent === designerStrings.restoredChip)
    await act(async () => { chip()!.click() })
    expect(document.querySelector('.state-chip-popover .table-designer-chip-detail')?.textContent).toBe(keptDesignerText.restored(fixture.designers.get(kept[0])!.server))
    expect([...document.querySelectorAll('.state-chip-popover button')].map(button => button.textContent?.trim())).toEqual(['Connect'])
    await act(async () => {
      const attempt = fixture.connections.beginConnect(connectionOptions, 1, targetId)!
      fixture.connections.accept(connectionInfo(handle, 1), connectionOptions, targetId, { principal: { provider: 'sqlserver', authentication: 'sql', id: 'sa' } }, attempt)
      fixture.targets.attachTarget(targetId, handle, false)
      await settled()
    })
    expect([chip(), document.querySelector('.state-chip-popover')]).toEqual([undefined, null])
    expect(fixture.notifications.getSnapshot().visible.map(toast => toast.message)).toEqual(['dbo.Orders', 'dbo.Items'].map(keptDesignerText.reconnected))
  })

  it('says in the grid\'s own place that the database could not be read', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockResolvedValueOnce({ ok: false, error: 'No access.' })
    const id = fixture.designers.open(tablesNode)
    await settled()
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(TableDesigner, { documentId: id }) })) })
    expect(host.querySelector('.table-designer-top .inline-error-message')?.textContent).toBe('No access.')
    expect(fixture.notifications.getSnapshot().visible).toEqual([])
  })

  it('renders .designer-grid-head sticky inside .designer-grid-body so headers align with scrolled rows (M21)', async () => {
    await mountDesigner(['Id', 'Name'])
    const body = host.querySelector('.designer-grid-body')
    const head = host.querySelector('.designer-grid-head')
    expect(body).not.toBeNull()
    expect(head).not.toBeNull()
    expect(body!.contains(head!)).toBe(true)
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toMatch(/\.designer-grid-head\s*\{[^}]*position:\s*sticky;\s*top:\s*0;/)
  })

  it('commits the bottom placeholder row on blur without hijacking current selection back from the clicked cell (M22)', async () => {
    const { id, state } = await mountDesigner(['Id', 'Name'])
    const placeholderName = document.getElementById(`${id}-cell-2-name`)!
    await act(async () => { placeholderName.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    const editor = host.querySelector<HTMLInputElement>('input.designer-editor')!
    expect(editor).not.toBeNull()
    await act(async () => { editor.focus(); setInputValue(editor, 'Email') })
    // User clicks row 0's Data Type cell: pointerdown moves current to (0, 'type'), then blur commits the placeholder row.
    const row0Type = document.getElementById(`${id}-cell-0-type`)!
    await act(async () => {
      row0Type.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      editor.blur()
    })
    expect(state().rows.map(r => r.name)).toEqual(['Id', 'Name', 'Email'])
    expect(state().current).toEqual({ row: 0, column: 'type' })
  })

  it('displays Table Properties (F4) descriptions on focus and keeps Identity Specification parent row non-disabled in CSS (M25)', async () => {
    const { fixture, id } = await mountDesigner(['Id'])
    await act(async () => { fixture.designers.toggleProperties(id) })
    const aside = host.querySelector<HTMLElement>('aside.table-designer-properties')!
    expect(aside).not.toBeNull()
    const tableNameInput = aside.querySelector<HTMLInputElement>('input[data-setting="tableName"]')!
    await act(async () => { tableNameInput.focus() })
    expect(aside.querySelector('.table-designer-description')?.textContent).toBe(tablePropertySpecs.find(s => s.id === 'tableName')?.description)

    // Clicking a read-only row (Database Name) updates the description box too.
    const dbRow = aside.querySelector<HTMLElement>('[data-setting="databaseName"]')?.closest('.options-row')!
    await act(async () => { dbRow.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })) })
    expect(aside.querySelector('.table-designer-description')?.textContent).toBe(tablePropertySpecs.find(s => s.id === 'databaseName')?.description)

    // In a narrow panel the names keep at least 96 px, the values give up the space, and a long name wraps.
    const rules = stylesheetRules()
    const declared = (selector: string) => rules.filter(rule => rule.selector === selector && rule.at.length === 0).flatMap(rule => rule.declarations)
    expect(declared('.table-designer-properties .options-row')).toContainEqual({ property: 'grid-template-columns', value: 'minmax(96px, 1fr) minmax(80px, 50%)' })
    expect(declared('.table-designer-properties .options-row label')).toContainEqual({ property: 'white-space', value: 'normal' })

    // Identity Specification parent row in Column Properties has data-parent so .options-row:not([data-parent]):has(:disabled) does not grey it out.
    const identityRow = host.querySelector('.table-designer-column-properties [data-setting="identitySpecification"]')?.closest('.options-row')
    expect(identityRow?.getAttribute('data-parent')).toBe('true')
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toContain('.options-row:not([data-parent]):has(:disabled) .options-row-name')
  })

  it('avoids global context publishes and full design validation during arrow-key navigation (P12)', async () => {
    const cols = Array.from({ length: 40 }, (_, i) => `Col_${i}`)
    const { fixture, id } = await mountDesigner(cols)
    await act(async () => { fixture.designers.toggleProperties(id) })
    let contextPublishes = 0
    const unsub = fixture.designers.context.subscribe(() => { contextPublishes++ })
    const designSpy = vi.spyOn(TableDesignerService, 'design')

    for (let i = 1; i <= 20; i++) {
      await act(async () => { fixture.designers.setCurrent(id, i, i % 2 === 0 ? 'name' : 'type') })
    }
    expect(contextPublishes).toBe(0)
    expect(designSpy).not.toHaveBeenCalled()
    unsub()
  })

  it('ends row selection when clicking a cell, clicking the already-current cell, or moving with arrow keys so Delete Column and Set Primary Key act on the current row (UI-005)', async () => {
    const { fixture, id, state } = await mountDesigner(['OrderId', 'CustomerName', 'Notes'])
    const grid = host.querySelector<HTMLElement>('[role="grid"]')!
    const rowHeader = (index: number) => host.querySelectorAll<HTMLElement>('[role="rowheader"]')[index]!
    const rowElement = (index: number) => host.querySelectorAll<HTMLElement>('.designer-row')[index]!

    // Click row 0's grey row header, then click row 2's Name cell: selection ends and Delete Column removes Notes.
    await act(async () => { rowHeader(0).dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true })) })
    expect(state().selected).toEqual([state().rows[0].key])
    expect(rowElement(0).getAttribute('data-selected')).toBe('true')
    const notesCell = document.getElementById(`${id}-cell-2-name`)!
    await act(async () => { notesCell.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true })) })
    expect(state().selected).toEqual([])
    expect(state().current).toEqual({ row: 2, column: 'name' })
    expect(rowElement(0).getAttribute('data-selected')).toBeNull()
    await act(async () => { fixture.designers.deleteColumns(id) })
    expect(state().rows.map(r => r.name)).toEqual(['OrderId', 'CustomerName'])

    // Re-add Notes, select row 0, then move down with ArrowDown twice: selection clears and Set Primary Key / Delete Column act on Notes.
    await act(async () => { fixture.designers.setCell(id, 2, 'name', 'Notes') })
    await act(async () => { rowHeader(0).dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true })) })
    expect(state().selected).toEqual([state().rows[0].key])
    await act(async () => { grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    await act(async () => { grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    expect(state().selected).toEqual([])
    expect(state().current).toEqual({ row: 2, column: 'name' })
    await act(async () => { fixture.designers.setPrimaryKey(id) })
    expect(state().primaryKey).toEqual([state().rows[2].key])

    // Clicking the cell that is already current still clears the earlier row selection.
    await act(async () => { rowHeader(0).dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true })) })
    expect(state().current).toEqual({ row: 0, column: 'name' })
    expect(state().selected).toEqual([state().rows[0].key])
    await act(async () => { document.getElementById(`${id}-cell-0-name`)!.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true })) })
    expect(state().selected).toEqual([])
    expect(rowElement(0).getAttribute('data-selected')).toBeNull()

    // Clicking an Allow Nulls cell also ends any prior row selection, and disabled checkboxes pass pointer events through to the cell.
    await act(async () => { rowHeader(0).dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true })) })
    expect(state().selected).toEqual([state().rows[0].key])
    await act(async () => { document.getElementById(`${id}-cell-1-nulls`)!.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true })) })
    expect(state().selected).toEqual([])
    expect(state().current).toEqual({ row: 1, column: 'nulls' })
    // Pressing Space on Allow Nulls while rows are selected also ends the row selection and toggles the current row.
    await act(async () => { rowHeader(0).dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true })) })
    await act(async () => { rowHeader(1).dispatchEvent(new PointerEvent('pointerdown', { button: 0, shiftKey: true, bubbles: true })) })
    expect(state().selected).toHaveLength(2)
    expect(state().rows[1].allowNulls).toBe(true)
    await act(async () => { grid.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true })) })
    expect(state().selected).toEqual([])
    expect(state().rows[1].allowNulls).toBe(false)
    const rules = stylesheetRules()
    expect(rules.filter(rule => rule.selector === '.designer-nulls input:disabled' && rule.at.length === 0).flatMap(rule => rule.declarations))
      .toContainEqual({ property: 'pointer-events', value: 'none' })
  })

  it('preserves multi-row selection on right-click inside a selected row and ends it on right-click of an unselected cell (UI-005)', async () => {
    const { fixture, id, state } = await mountDesigner(['OrderId', 'CustomerName', 'Notes'])
    const rowHeader = (index: number) => host.querySelectorAll<HTMLElement>('[role="rowheader"]')[index]!
    const [orderId, customerName, notes] = state().rows

    // Select rows 0 and 1 via row headers.
    await act(async () => { rowHeader(0).dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true })) })
    await act(async () => { rowHeader(1).dispatchEvent(new PointerEvent('pointerdown', { button: 0, shiftKey: true, bubbles: true })) })
    expect(state().selected).toEqual([orderId.key, customerName.key])

    // Right-clicking cells on selected rows (name, type, nulls) preserves both selected rows and makes the pressed cell current.
    for (const [row, column] of [[0, 'name'], [1, 'nulls'], [0, 'type']] as const) {
      await act(async () => { document.getElementById(`${id}-cell-${row}-${column}`)!.dispatchEvent(new PointerEvent('pointerdown', { button: 2, bubbles: true })) })
      expect(state().selected).toEqual([orderId.key, customerName.key])
      expect(state().anchor).toBe(orderId.key)
      expect(state().current).toEqual({ row, column })
    }
    // Middle-click on an unselected cell does nothing.
    await act(async () => { document.getElementById(`${id}-cell-2-name`)!.dispatchEvent(new PointerEvent('pointerdown', { button: 1, bubbles: true })) })
    expect(state().selected).toEqual([orderId.key, customerName.key])

    // Right-clicking a cell on unselected row 2 clears the prior selection and moves current to row 2.
    await act(async () => { document.getElementById(`${id}-cell-2-name`)!.dispatchEvent(new PointerEvent('pointerdown', { button: 2, bubbles: true })) })
    expect(state().selected).toEqual([])
    expect(state().current).toEqual({ row: 2, column: 'name' })
    await act(async () => { fixture.designers.deleteColumns(id) })
    expect(state().rows.map(r => r.key)).toEqual([orderId.key, customerName.key])
    expect(state().rows.some(r => r.key === notes.key)).toBe(false)
  })

  it('inserts a column above the row right-clicked inside a multi-row selection (UI-005)', async () => {
    const { fixture, id, state } = await mountDesigner(['OrderId', 'CustomerName', 'Notes'])
    const rowHeader = (index: number) => host.querySelectorAll<HTMLElement>('[role="rowheader"]')[index]!
    await act(async () => { rowHeader(0).dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true })) })
    await act(async () => { rowHeader(2).dispatchEvent(new PointerEvent('pointerdown', { button: 0, shiftKey: true, bubbles: true })) })
    expect(state().current.row).toBe(2)
    await act(async () => { document.getElementById(`${id}-cell-1-name`)!.dispatchEvent(new PointerEvent('pointerdown', { button: 2, bubbles: true })) })
    expect(state().selected).toHaveLength(3)
    await act(async () => { fixture.designers.insertColumn(id) })
    expect(state().rows.map(row => row.name)).toEqual(['OrderId', '', 'CustomerName', 'Notes'])
  })

  it('commits and moves only the cell on Tab and Enter inside an edit (UI-005)', async () => {
    const { fixture, id, state } = await mountDesigner(['OrderId', 'CustomerName', 'Notes'])
    const grid = host.querySelector<HTMLElement>('[role="grid"]')!

    // Double-clicking starts editing; Tab commits and moves to Data Type.
    await act(async () => { document.getElementById(`${id}-cell-0-name`)!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    const editor1 = host.querySelector<HTMLInputElement>('input.designer-editor')!
    await act(async () => { setInputValue(editor1, 'OrderKey') })
    await act(async () => { grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })) })
    expect(state().rows[0].name).toBe('OrderKey')
    expect(state().current).toEqual({ row: 0, column: 'type' })
    expect(state().selected).toEqual([])

    // Shift+Tab while editing (0, 'name') commits and stays at (0, 'name') instead of wrapping forward to Allow Nulls.
    await act(async () => { document.getElementById(`${id}-cell-0-name`)!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    const editorAtStart = host.querySelector<HTMLInputElement>('input.designer-editor')!
    await act(async () => { setInputValue(editorAtStart, 'OrderId') })
    await act(async () => { grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true })) })
    expect(state().rows[0].name).toBe('OrderId')
    expect(state().current).toEqual({ row: 0, column: 'name' })
    expect(state().selected).toEqual([])

    // Enter inside an edit commits and stays on the edited cell without selecting a row.
    await act(async () => { fixture.designers.setCurrent(id, 0, 'type') })
    await act(async () => { grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true })) })
    const editor2 = host.querySelector<HTMLInputElement>('input.designer-editor')!
    await act(async () => { setInputValue(editor2, 'int') })
    await act(async () => { grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect(state().rows[0].typeText).toBe('int')
    expect(state().current).toEqual({ row: 0, column: 'type' })
    expect(state().selected).toEqual([])

    // Starting an edit from a selected row ends row selection, and Tab/Shift+Tab inside an edit only move the cell.
    await act(async () => { fixture.designers.setCurrent(id, 1, 'name'); fixture.designers.select(id, 1) })
    expect(state().selected).toEqual([state().rows[1].key])
    await act(async () => { grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true })) })
    expect(state().selected).toEqual([])
    await act(async () => { grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })) })
    expect(state().current).toEqual({ row: 1, column: 'type' })
    expect(state().selected).toEqual([])

    await act(async () => { document.getElementById(`${id}-cell-1-name`)!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    await act(async () => { grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true })) })
    expect(state().current).toEqual({ row: 0, column: 'nulls' })
    expect(state().selected).toEqual([])
  })
})
