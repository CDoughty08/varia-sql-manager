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
import { designerStrings, tablePropertySpecs } from '../src/shared/designer/catalog'
import type { TableDesignerModel } from '../src/shared/designer/schema'
import { connectionInfo, workbenchFixture } from './fixtures/workbench'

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

  it('shows a stopped save as a status with the stop icon, and only a failed one as an error', async () => {
    const { fixture, id } = await mountDesigner(['Id'])
    type Reply = Awaited<ReturnType<typeof fixture.api.executeObjectAction>>
    const answered = (code: 'CANCELLED' | 'SQL_ERROR'): Reply => ({ ok: true, value: { steps: [], messages: [], elapsedMs: 1, error: { code, message: 'No.', retryable: true } } })
    const save = async (reply: Reply) => {
      fixture.api.executeObjectAction.mockResolvedValueOnce(reply)
      await act(async () => { const saving = fixture.designers.save(id); fixture.designers.answerName(id, 'Orders'); await saving })
    }
    // Also when the backend could not confirm in time that SQL Server ended it.
    for (const [reply, message] of [[answered('CANCELLED'), designerStrings.stopped], [{ ok: false, error: 'Canceled.', code: 'CANCELLED' }, designerStrings.stoppedUnknown]] as const) {
      await save(reply)
      const bar = host.querySelector('.table-designer-bar.warning')!
      expect([bar.getAttribute('role'), bar.querySelector('.codicon-stop-circle') !== null, bar.querySelector('span:not(.codicon)')?.textContent]).toEqual(['status', true, message])
      expect(host.querySelector('.table-designer-bar.error')).toBeNull()
      await save(answered('SQL_ERROR'))
      expect(host.querySelector('.table-designer-bar.warning')).toBeNull()
    }
    expect(host.querySelector('.table-designer-bar.error')?.getAttribute('role')).toBe('alert')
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
})
