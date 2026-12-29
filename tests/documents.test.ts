import { describe, expect, it, vi } from 'vitest'
import type { editor } from 'monaco-editor'
import { afterClose, kindInfo } from '../src/renderer/src/documents'
import { commandCatalog } from '../src/shared/commands/catalog'
import { gridLimits } from '../src/renderer/src/grid/constants'
import { closedQueryLimits, welcomeQueryText } from '../src/renderer/src/services/documents'
import { documentFixture, deferred, TestEditor, type SaveResponse } from './fixtures/documents'
import { bigQueryCommitTimeout } from '../src/shared/sessions'

describe('query documents', () => {
  it('reveals a captured line once a previously hidden group binds its editor, and rejects changed or invalid source', () => {
    const { documents, model } = documentFixture()
    const query = documents.create('source.sql', 'SELECT 1\nSELECT 2\nSELECT 3', 'master')
    const revision = documents.revision(query.id)
    documents.create('other.sql', 'SELECT other', 'master')
    expect(documents.revealLine(query.id, 2, revision)).toBe(true)
    const view = new TestEditor()
    documents.showIn(view.asEditor(), query.id)
    expect(view.position).toEqual({ lineNumber: 2, column: 1 })
    expect(view.revealedLine).toBe(2)
    expect(view.focused).toBeGreaterThan(0)
    model(query.id).edit('SELECT edited')
    expect(documents.revealLine(query.id, 1, revision)).toBe(false)
    for (const line of [0, -1, 2, 1.5, Number.NaN]) expect(documents.revealLine(query.id, line, documents.revision(query.id))).toBe(false)
    expect(documents.revealLine('gone', 1, revision)).toBe(false)
    documents.dispose()
  })
  it('cancels a pending source reveal when its query changes or the user chooses another target', () => {
    for (const cancel of ['edit', 'activate', 'focus'] as const) {
      const { documents, model } = documentFixture()
      const source = documents.create('source.sql', 'SELECT 1\nSELECT 2', 'master')
      const other = documents.create('other.sql', '', 'master')
      expect(documents.revealLine(source.id, 2, documents.revision(source.id))).toBe(true)
      if (cancel === 'edit') model(source.id).edit('SELECT changed')
      else if (cancel === 'activate') documents.activate(other.id)
      else documents.dropPendingFocus()
      const view = new TestEditor()
      documents.showIn(view.asEditor(), source.id)
      expect(view.position, cancel).toBeUndefined()
      expect(view.revealedLine, cancel).toBeUndefined()
      expect(view.focused, cancel).toBe(0)
      documents.dispose()
    }
  })
  it('reopens a closed SQL query as an unsaved disconnected copy with its name, database, line ending and first caret', async () => {
    const { documents, api, model } = documentFixture({ server: id => id === 'prod' ? 'prod.example' : undefined })
    const file = { id: 'registered', name: 'saved.sql', path: 'C:/saved.sql', encoding: 'utf8' as const, readOnly: false }
    const original = documents.create(file.name, 'SELECT 1\r\nSELECT 2', 'Orders', 'prod', false, file, 'crlf')
    documents.rename(original.id, 'Investigation')
    documents.update(original.id, { includeActualPlan: true })
    const editor = new TestEditor()
    documents.bindEditor(editor.asEditor())
    const state = { cursorState: [{ position: { lineNumber: 2, column: 5 } }, { position: { lineNumber: 1, column: 1 } }], viewState: { scrollTop: 40 }, contributionsState: { folding: 'discard this' } } as unknown as editor.ICodeEditorViewState
    editor.viewState = state
    await documents.close(original.id, 'rollback')
    expect(api.closeQuerySession).toHaveBeenCalledWith(original.id, { transaction: 'rollback' })
    expect(model(original.id).disposed).toBe(true)
    expect(documents.canReopenClosed()).toBe(true)
    const reopened = documents.reopenClosed()!
    expect(reopened.id).not.toBe(original.id)
    expect(reopened).toMatchObject({ name: 'Investigation', baseName: 'saved.sql', database: 'Orders', lastServer: 'prod.example', dirty: true, savedVersionId: null })
    expect([reopened.connectionId, reopened.file, reopened.includeActualPlan, reopened.pinned]).toEqual([undefined, undefined, undefined, undefined])
    expect(model(reopened.id).getValue()).toBe('SELECT 1\r\nSELECT 2')
    expect(model(reopened.id).getEOL()).toBe('\r\n')
    expect(editor.viewState).toEqual({ ...state, cursorState: state.cursorState.slice(0, 1), contributionsState: {} })
    expect(editor.focused).toBeGreaterThan(0)
    expect(documents.canReopenClosed()).toBe(false)
    documents.dispose()
  })
  it('keeps no history for failed closes, non-query values or disposed documents', async () => {
    const { documents, api } = documentFixture()
    const query = documents.create('a.sql', 'SELECT 1', 'master')
    api.closeQuerySession.mockResolvedValueOnce({ ok: false, error: 'Commit failed.' })
    await expect(documents.close(query.id, 'commit')).rejects.toThrow('Commit failed.')
    expect(documents.canReopenClosed()).toBe(false)
    const value = documents.openText({ name: 'value.xml', text: '<a/>', kind: 'xml' })
    await documents.close(value.id)
    expect(documents.canReopenClosed()).toBe(false)
    await documents.close(query.id)
    documents.dispose()
    expect(documents.canReopenClosed()).toBe(false)
    expect(documents.reopenClosed()).toBeUndefined()
  })
  it('bounds closed-query history by count and total characters, omitting oversized queries', async () => {
    const { documents } = documentFixture()
    for (let index = 0; index <= closedQueryLimits.count; index++) {
      const query = documents.create(`${index}.sql`, 'SELECT 1', 'master')
      await documents.close(query.id)
    }
    const names: string[] = []
    while (documents.canReopenClosed()) names.push(documents.reopenClosed()!.name)
    expect(names).toHaveLength(closedQueryLimits.count)
    expect(names[0]).toBe(`${closedQueryLimits.count}.sql`)
    expect(names.at(-1)).toBe('1.sql')
    const large = documents.create('large.sql', 'x'.repeat(closedQueryLimits.characters), 'master')
    await documents.close(large.id)
    const small = documents.create('small.sql', 'SELECT 1', 'master')
    await documents.close(small.id)
    expect(documents.reopenClosed()!.name).toBe('small.sql')
    expect(documents.canReopenClosed()).toBe(false)
    const oversized = documents.create('oversized.sql', 'x'.repeat(closedQueryLimits.characters + 1), 'master')
    await documents.close(oversized.id)
    expect(documents.canReopenClosed()).toBe(false)
    documents.dispose()
  })
  it('never saves an opening plan as a partial file, and a reload cancels its old pending chunks', async () => {
    const { documents, model, api, frames, frame } = documentFixture()
    const file = { id: 'plan-file', path: 'C:/large.sqlplan', name: 'large.sqlplan', encoding: 'utf8' as const, readOnly: false }
    const value = documents.openText({ name: file.name, text: 'x'.repeat(gridLimits.documentChunk * 3), kind: 'sqlplan', file })
    expect(documents.savable(value.id)).toBe(false)
    const saving = documents.save(value.id)
    await Promise.resolve()
    expect(api.saveSqlFile).not.toHaveBeenCalled()
    documents.reload(value.id, '<ShowPlanXML/>', 'lf', file)
    expect(await saving).toBe(true)
    expect(api.saveSqlFile.mock.calls[0][0].content).toBe('<ShowPlanXML/>')
    while (frames.length) frame()
    expect(model(value.id).getValue()).toBe('<ShowPlanXML/>')
    expect(documents.savable(value.id)).toBe(true)
  })
  it('keeps a recovered file dirty when its contents are empty or deleted after recovery', () => {
    const { documents, model } = documentFixture()
    const file = { id: 'registered', name: 'orders.sql', path: '/orders.sql', encoding: 'utf8' as const, readOnly: false }
    const blank = documents.restore(file.name, '', 'sql', 'lf', file)
    expect(blank).toMatchObject({ dirty: true, savedVersionId: null })
    const edited = documents.restore(file.name, 'SELECT changed', 'sql', 'lf', file)
    model(edited.id).edit('')
    expect(documents.get(edited.id)?.dirty).toBe(true)
    const untitled = documents.restore('SQLQuery1.sql', 'SELECT changed', 'sql', 'lf')
    model(untitled.id).edit('')
    expect(documents.get(untitled.id)?.dirty).toBe(false)
  })
  it('marks edits dirty and clears the marker when undo returns to saved content', () => {
    const { documents, model } = documentFixture()
    const tab = documents.create('query.sql', 'SELECT 1', 'master')
    const clean = documents.getSnapshot()
    expect(documents.get(tab.id)?.dirty).toBe(false)
    model(tab.id).edit('SELECT 2')
    const dirty = documents.getSnapshot()
    expect(dirty).not.toBe(clean)
    model(tab.id).edit('SELECT 3')
    expect(documents.getSnapshot()).toBe(dirty)
    expect('sql' in dirty.documents[0]).toBe(false)
    model(tab.id).undo(); model(tab.id).undo()
    expect(documents.get(tab.id)?.dirty).toBe(false)
    model(tab.id).redo()
    expect(documents.get(tab.id)?.dirty).toBe(true)
  })
  it('selects an adjacent tab and allows the last query to close', () => {
    const { documents } = documentFixture()
    const left = documents.create('left.sql', '', 'master', 'server-a')
    const right = documents.create('right.sql', '', 'analytics', 'server-b')
    const closed = afterClose([left, right], left.id, left.id)
    expect(closed.activeId).toBe(right.id)
    expect(closed.tabs[0].connectionId).toBe('server-b')
    expect(afterClose(closed.tabs, right.id, right.id)).toEqual({ tabs: [], activeId: '' })
  })
  it('moves a tab to an index, clamped to the strip, keeping the active tab and every model', () => {
    const { documents } = documentFixture()
    const [a, b, c] = ['a.sql', 'b.sql', 'c.sql'].map(name => documents.create(name, '', 'master'))
    documents.activate(b.id)
    const order = () => documents.getSnapshot().documents.map(document => document.name)
    expect(documents.move(a.id, 2)).toBe(true)
    expect(order()).toEqual(['b.sql', 'c.sql', 'a.sql'])
    expect(documents.getSnapshot().activeId).toBe(b.id)
    expect(documents.move(a.id, -5)).toBe(true)
    expect(order()).toEqual(['a.sql', 'b.sql', 'c.sql'])
    expect(documents.move(c.id, 99)).toBe(false)
    expect(documents.move('missing', 0)).toBe(false)
    expect(documents.move(b.id, Number.NaN)).toBe(false)
    const before = documents.getSnapshot()
    expect(documents.move(b.id, 1)).toBe(false)
    expect(documents.getSnapshot()).toBe(before)
    expect(documents.get(c.id)).toBeDefined()
  })
  it('reorders documents to the editor groups order, keeping the active one and those left out at the end', () => {
    const { documents } = documentFixture()
    const [a, b, c, d] = ['a.sql', 'b.sql', 'c.sql', 'd.sql'].map(name => documents.create(name, '', 'master'))
    documents.activate(b.id)
    const order = () => documents.getSnapshot().documents.map(document => document.name)
    expect(documents.reorder([c.id, a.id, b.id])).toBe(true)
    expect(order()).toEqual(['c.sql', 'a.sql', 'b.sql', 'd.sql'])
    expect(documents.getSnapshot().activeId).toBe(b.id)
    const before = documents.getSnapshot()
    expect(documents.reorder([c.id, a.id, b.id, d.id])).toBe(false)
    expect(documents.getSnapshot()).toBe(before)
  })
  it('shows documents in several group editors at once, each keeping its own view, and releases them', () => {
    const { documents } = documentFixture()
    const left = documents.create('left.sql', 'SELECT 1', 'master'), right = documents.create('right.sql', 'SELECT 2', 'master')
    const first = new TestEditor(), second = new TestEditor()
    documents.showIn(first.asEditor(), left.id)
    documents.showIn(second.asEditor(), right.id)
    expect(first.model).toBe(documents.getModel(left.id))
    expect(second.model).toBe(documents.getModel(right.id))
    expect(documents.editorOf(left.id)).toBe(first.asEditor())
    // The active document's editor is the group's that shows it.
    documents.activate(left.id)
    expect(documents.boundEditor).toBe(first.asEditor())
    documents.activate(right.id)
    expect(documents.boundEditor).toBe(second.asEditor())
    // Activating does not swap models in a group's editor: the group shows what it shows.
    expect(first.model).toBe(documents.getModel(left.id))
    // Execute reads the selection of the editor that shows the document, whichever is active.
    second.selection = { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9, selectionStartLineNumber: 1, selectionStartColumn: 8, positionLineNumber: 1, positionColumn: 9 }
    expect(documents.getExecuteText(right.id).sql).toBe('2')
    expect(documents.getExecuteText(left.id).sql).toBe('SELECT 1')
    // A group's editor keeps where it was in a document it shows again.
    const view = { cursorState: [], viewState: { scrollTop: 40 }, contributionsState: {} } as unknown as editor.ICodeEditorViewState
    first.viewState = view
    documents.showIn(first.asEditor(), right.id)
    documents.showIn(first.asEditor(), left.id)
    expect(first.viewState).toBe(view)
    documents.releaseEditor(first.asEditor())
    expect(first.model).toBeNull()
    expect(documents.editorOf(left.id)).toBeUndefined()
  })
  it('focuses a new document once its group editor shows it, and forgets the focus when another is chosen first', () => {
    const { documents } = documentFixture()
    const first = new TestEditor()
    const left = documents.create('left.sql', '', 'master')
    documents.showIn(first.asEditor(), left.id)
    // The panel for a new document renders after it is created: focus waits for the editor to show it.
    const right = documents.create('right.sql', '', 'master')
    documents.focusActive()
    expect(first.focused).toBe(0)
    documents.showIn(first.asEditor(), right.id)
    expect(first.focused).toBe(1)
    documents.focusActive()
    expect(first.focused).toBe(2)
    const later = documents.create('later.sql', '', 'master')
    documents.focusActive()
    documents.activate(left.id)
    documents.showIn(first.asEditor(), later.id)
    expect(first.focused).toBe(2)
  })
  it('lets a focus waiting for an editor lapse once focus goes elsewhere, so a group shown later takes no focus from there', () => {
    const { documents } = documentFixture()
    const first = new TestEditor()
    const left = documents.create('left.sql', '', 'master')
    documents.showIn(first.asEditor(), left.id)
    const right = documents.create('right.sql', '', 'master')
    documents.focusActive()
    // The editor area was hidden (its panel closed), and the user went on to Object Explorer before it showed again.
    documents.dropPendingFocus()
    documents.showIn(first.asEditor(), right.id)
    expect(first.focused).toBe(0)
    // However long the first render takes, a focus nothing took away waits for it.
    const later = documents.create('later.sql', '', 'master')
    documents.focusActive()
    documents.showIn(first.asEditor(), later.id)
    expect(first.focused).toBe(1)
  })
  it('focuses the visible plan view and waits for it even when its hidden editor already shows the model', () => {
    const { documents } = documentFixture()
    const editor = new TestEditor()
    const plan = documents.openText({ name: 'plan.sqlplan', text: '<ShowPlanXML/>', kind: 'sqlplan' })
    documents.showIn(editor.asEditor(), plan.id)
    let ready = false
    const focused: string[] = []
    const binding = documents.useTextFocus(id => { if (!ready) return false; focused.push(id); return true })
    documents.focusActive()
    documents.showIn(editor.asEditor(), plan.id)
    expect(editor.focused).toBe(0)
    expect(focused).toEqual([])
    ready = true
    documents.showIn(editor.asEditor(), plan.id)
    expect(focused).toEqual([plan.id])
    // A completed focus request stays completed when the same panel mounts again.
    documents.showIn(editor.asEditor(), plan.id)
    expect(focused).toEqual([plan.id])
    documents.focusActive()
    expect(focused).toEqual([plan.id, plan.id])
    binding.dispose()
    documents.focusActive()
    expect(editor.focused).toBe(1)
  })
  it('drops a deferred view focus when another document is chosen or focus leaves the editor area', () => {
    const { documents } = documentFixture()
    const editor = new TestEditor()
    const first = documents.create('first.sql', '', 'master'), second = documents.create('second.sql', '', 'master')
    let ready = false
    const focused: string[] = []
    documents.useTextFocus(id => { if (!ready) return false; focused.push(id); return true })
    documents.focusActive()
    documents.activate(first.id)
    ready = true
    documents.showIn(editor.asEditor(), second.id)
    expect(focused).toEqual([])
    ready = false
    documents.focusActive()
    documents.dropPendingFocus()
    ready = true
    documents.showIn(editor.asEditor(), first.id)
    expect(focused).toEqual([])
  })
  it('hands a closing active document over to the successor its editor group names, and to the next in order without one', async () => {
    const { documents } = documentFixture()
    const [a, b, c, d] = ['a.sql', 'b.sql', 'c.sql', 'd.sql'].map(name => documents.create(name, '', 'master'))
    // Groups [a, b] and [c, d]: closing b, the last in its group, shows a, not c (the next in order).
    const groups = [[a.id, b.id], [c.id, d.id]]
    const successor = documents.useCloseSuccessor(id => { const group = groups.find(ids => ids.includes(id))!; const index = group.indexOf(id); return group.length > 1 ? group[index + 1] ?? group[index - 1] : undefined })
    documents.activate(b.id)
    await documents.close(b.id)
    expect(documents.getSnapshot().activeId).toBe(a.id)
    groups[0] = [a.id]
    // A closing document that is not active leaves the active one alone.
    await documents.close(d.id)
    expect(documents.getSnapshot().activeId).toBe(a.id)
    groups[1] = [c.id]
    // Its group's only document: DocumentService's own order decides.
    await documents.close(a.id)
    expect(documents.getSnapshot().activeId).toBe(c.id)
    successor.dispose()
    const e = documents.create('e.sql', '', 'master')
    documents.activate(c.id)
    await documents.close(c.id)
    expect(documents.getSnapshot().activeId).toBe(e.id)
  })
  it('takes a closing document out of the group editor that shows it', async () => {
    const { documents } = documentFixture()
    const left = documents.create('left.sql', '', 'master'), right = documents.create('right.sql', '', 'master')
    const first = new TestEditor(), second = new TestEditor()
    documents.showIn(first.asEditor(), left.id); documents.showIn(second.asEditor(), right.id)
    await documents.close(left.id)
    expect(first.model).toBeNull()
    expect(second.model).toBe(documents.getModel(right.id))
    expect(documents.editorOf(left.id)).toBeUndefined()
  })
  it('owns models by URI and retains them and view state across switches and editor remounts', () => {
    const { documents, model, models } = documentFixture()
    const left = documents.create('left.sql', 'SELECT 1', 'master')
    const right = documents.create('right.sql', 'SELECT 2', 'master')
    const instance = new TestEditor(), binding = documents.bindEditor(instance.asEditor())
    documents.activate(left.id)
    const view = { cursorState: [], viewState: { scrollTop: 123 } } as unknown as editor.ICodeEditorViewState
    instance.viewState = view
    model(left.id).edit('SELECT 3')
    documents.activate(right.id); documents.activate(left.id)
    expect(instance.viewState).toBe(view)
    expect(instance.model).toBe(model(left.id))
    expect([...models.values()].some(value => value.disposed)).toBe(false)
    binding.dispose()
    const replacement = new TestEditor()
    documents.bindEditor(replacement.asEditor())
    expect(replacement.model).toBe(model(left.id))
    expect(replacement.viewState).toBe(view)
    model(left.id).undo()
    expect(model(left.id).getValue()).toBe('SELECT 1')
    documents.dispose()
    expect(replacement.model).toBeNull()
    expect([...models.values()].every(value => value.disposed)).toBe(true)
  })
  it('captures the saved revision while allowing later edits to remain dirty', async () => {
    const { documents, model, api } = documentFixture()
    const tab = documents.create('query.sql', '', 'master')
    model(tab.id).edit('SELECT 1')
    const pending = deferred<SaveResponse>()
    api.saveSqlFile.mockReturnValueOnce(pending.promise)
    const saving = documents.save(tab.id)
    expect(api.saveSqlFile).toHaveBeenCalledWith(expect.objectContaining({ content: 'SELECT 1' }))
    model(tab.id).edit('SELECT 2')
    pending.resolve({ ok: true, value: { id: 'file', name: 'saved.sql', path: 'C:/saved.sql', encoding: 'utf8', readOnly: false } })
    expect(await saving).toBe(true)
    expect(documents.get(tab.id)?.dirty).toBe(true)
    model(tab.id).undo()
    expect(documents.get(tab.id)?.dirty).toBe(false)
    model(tab.id).redo()
    expect(documents.get(tab.id)?.dirty).toBe(true)
  })
  it('keeps generated scripts dirty and preserves metadata when saving fails or is cancelled', async () => {
    const { documents, api, model } = documentFixture()
    const generated = documents.create('generated.sql', 'CREATE TABLE t(id int)', 'master', undefined, true)
    expect(documents.get(generated.id)?.dirty).toBe(true)
    api.saveSqlFile.mockResolvedValueOnce({ ok: true, value: null })
    expect(await documents.save(generated.id, true)).toBe(false)
    api.saveSqlFile.mockResolvedValueOnce({ ok: false, error: 'Disk full' })
    await expect(documents.save(generated.id)).rejects.toThrow('Disk full')
    expect(documents.get(generated.id)?.file).toBeUndefined()
    expect(documents.get(generated.id)?.dirty).toBe(true)
    model(generated.id).edit('')
    expect(documents.get(generated.id)?.dirty).toBe(false)
  })
  it('only disposes the closed model after session close succeeds, and detaches the last model', async () => {
    const { documents, api, model } = documentFixture()
    const left = documents.create('left.sql', '', 'master'), right = documents.create('right.sql', '', 'master')
    const instance = new TestEditor(); documents.bindEditor(instance.asEditor())
    api.closeQuerySession.mockResolvedValueOnce({ ok: false, error: 'Backend unavailable' })
    await expect(documents.close(right.id)).rejects.toThrow('Backend unavailable')
    expect(model(right.id).disposed).toBe(false)
    await documents.close(left.id)
    expect(api.closeQuerySession).toHaveBeenCalledWith(left.id)
    expect(model(left.id).disposed).toBe(true)
    expect(model(right.id).disposed).toBe(false)
    expect(instance.model).toBe(model(right.id))
    await documents.close(right.id)
    expect(instance.model).toBeNull()
    expect(documents.getSnapshot().activeId).toBe('')
  })
  it.each(['commit', 'leaveCommit'] as const)('refuses a stale %s on a newly locked tab without rolling back', async entry => {
    const { documents, api } = documentFixture()
    const tab = documents.create('orders.sql', '', 'master')
    documents.update(tab.id, { readOnlyLock: true })
    await expect(documents.close(tab.id, entry)).rejects.toThrow('Read-Only')
    expect(api.closeQuerySession).not.toHaveBeenCalled()
    expect(documents.get(tab.id)).toBeDefined()
    await documents.close(tab.id, entry === 'commit' ? 'rollback' : 'leaveRollback')
    expect(api.closeQuerySession).toHaveBeenCalledExactlyOnceWith(tab.id, { transaction: 'rollback' })
  })
  it("passes a close's options, returns a BigQuery note, and leaves a Messages line when BigQuery refuses", async () => {
    const { documents, api } = documentFixture()
    const message = vi.fn(), tab = documents.create('query.sql', 'SELECT 1', 'sales')
    documents.sessionHooks = { message, bigQuery: () => true }
    api.closeQuerySession.mockResolvedValueOnce({ ok: true, value: { closed: true, note: { code: 'sessionExpired' } } })
    expect(await documents.endSession(tab.id, 'rollback', { abortOnRefusedCommit: false })).toEqual({ code: 'sessionExpired' })
    expect(api.closeQuerySession).toHaveBeenLastCalledWith(tab.id, { transaction: 'rollback', abortOnRefusedCommit: false })
    api.closeQuerySession.mockResolvedValueOnce({ ok: false, error: 'A job is still running.', code: 'JOB_RUNNING' })
    await expect(documents.endSession(tab.id, 'commit')).rejects.toThrow('A job is still running.')
    expect(message).toHaveBeenCalledExactlyOnceWith(tab.id, 'A job is still running.', 'error', undefined)
    // Main's commit deadline won: the COMMIT may still run, so its outcome is unknown.
    api.closeQuerySession.mockResolvedValueOnce({ ok: false, error: 'The request timed out.', code: 'TIMEOUT' })
    await expect(documents.endSession(tab.id, 'commit')).rejects.toThrow(bigQueryCommitTimeout)
  })
  it('does not discard changes made while session close is pending', async () => {
    const { documents, api, model } = documentFixture()
    const tab = documents.create('query.sql', 'SELECT 1', 'master')
    const pending = deferred<Awaited<ReturnType<typeof api.closeQuerySession>>>()
    api.closeQuerySession.mockReturnValueOnce(pending.promise)
    const closing = documents.runTask(() => documents.close(tab.id))
    expect(documents.getSnapshot().busy).toBe(true)
    model(tab.id).edit('SELECT 2')
    pending.resolve({ ok: true, value: { closed: true } })
    await expect(closing).rejects.toThrow('query changed while closing')
    expect(documents.getSnapshot().busy).toBe(false)
    expect(model(tab.id).disposed).toBe(false)
  })
  it('shows the close note in the query that stays when it changed while its session ended', async () => {
    const { documents, api, model } = documentFixture()
    const note = vi.fn(), tab = documents.create('query.sql', 'SELECT 1', 'sales')
    documents.sessionHooks = { message: vi.fn(), bigQuery: () => true, note }
    const pending = deferred<Awaited<ReturnType<typeof api.closeQuerySession>>>()
    api.closeQuerySession.mockReturnValueOnce(pending.promise)
    const closing = documents.runTask(() => documents.close(tab.id, 'commit'))
    model(tab.id).edit('SELECT 2')
    pending.resolve({ ok: true, value: { closed: true, note: { code: 'commitNotApplied', message: 'No transaction is active.' } } })
    await expect(closing).rejects.toThrow('query changed while closing')
    expect(note).toHaveBeenCalledExactlyOnceWith(tab.id, { code: 'commitNotApplied', message: 'No transaction is active.' }, undefined)
  })
  it('executes any nonempty selection with its source line and otherwise uses the whole model', () => {
    const { documents } = documentFixture()
    documents.create('query.sql', '-- heading\nSELECT 1;\nSELECT 2;', 'master')
    const instance = new TestEditor(); documents.bindEditor(instance.asEditor())
    instance.selection = { startLineNumber: 3, startColumn: 1, endLineNumber: 3, endColumn: 10, selectionStartLineNumber: 3, selectionStartColumn: 1, positionLineNumber: 3, positionColumn: 10 }
    expect(documents.getExecuteText()).toEqual({ sql: 'SELECT 2;', startLine: 3, startColumn: 1 })
    // A whitespace-only selection executes nothing rather than the whole document.
    instance.selection = { startLineNumber: 2, startColumn: 7, endLineNumber: 2, endColumn: 8, selectionStartLineNumber: 2, selectionStartColumn: 7, positionLineNumber: 2, positionColumn: 8 }
    expect(documents.getExecuteText()).toEqual({ sql: ' ', startLine: 2, startColumn: 7 })
    instance.selection = { startLineNumber: 2, startColumn: 7, endLineNumber: 2, endColumn: 7, selectionStartLineNumber: 2, selectionStartColumn: 7, positionLineNumber: 2, positionColumn: 7 }
    expect(documents.getExecuteText()).toEqual({ sql: '-- heading\nSELECT 1;\nSELECT 2;', startLine: 1, startColumn: 1 })
  })
  it('opens a value as a text document in its language, with no connection or session, saved with its kind', async () => {
    const { documents, api, model } = documentFixture()
    const query = documents.create('query.sql', 'SELECT 1', 'AppData', 'server-a')
    const xml = documents.openText({ name: 'doc1.xml', text: '<a/>', kind: 'xml' })
    expect(documents.get(xml.id)).toMatchObject({ name: 'doc1.xml', kind: 'xml', database: '', dirty: false })
    expect(documents.get(xml.id)?.connectionId).toBeUndefined()
    expect(documents.getSnapshot().activeId).toBe(xml.id)
    expect([model(xml.id).language, model(query.id).language]).toEqual(['xml', 'sql'])
    expect(model(documents.openText({ name: 'ExecutionPlan1.sqlplan', text: '<ShowPlanXML/>', kind: 'sqlplan' }).id).language).toBe('xml')
    expect(model(documents.openText({ name: 'data1.json', text: '{}', kind: 'json' }).id).language).toBe('json')
    // A new query from a value's tab gets master, not the value's empty database.
    documents.activate(xml.id)
    expect(documents.newQuery().database).toBe('master')
    await documents.save(xml.id)
    expect(api.saveSqlFile).toHaveBeenLastCalledWith({ fileId: undefined, name: 'doc1.xml', content: '<a/>', saveAs: false, kind: 'xml' })
    await documents.save(query.id)
    expect(api.saveSqlFile).toHaveBeenLastCalledWith({ fileId: undefined, name: 'query.sql', content: 'SELECT 1', saveAs: false })
    // Only a query has a SQL session to end.
    await documents.close(xml.id)
    expect(api.closeQuerySession).not.toHaveBeenCalled()
    expect(model(xml.id).disposed).toBe(true)
    await documents.close(query.id)
    expect(api.closeQuerySession).toHaveBeenCalledWith(query.id)
  })
  it('fills a large value a chunk a frame, never splitting a surrogate pair or a CRLF, and counts it saved after the last chunk', () => {
    const { documents, model, frames, frame } = documentFixture()
    const first = gridLimits.documentFirstChunk, chunk = gridLimits.documentChunk
    // The small first chunk opens the tab at once. It would end inside the emoji, and the next between CR and LF.
    const text = 'a'.repeat(first - 1) + '😀' + 'b'.repeat(chunk - 3) + '\r\n' + 'c'.repeat(2 * chunk + 10)
    const changes: boolean[] = []
    const value = documents.openText({ name: 'big.xml', text, kind: 'xml' })
    expect(documents.isFilling(value.id)).toBe(true)
    documents.subscribe(() => changes.push(documents.get(value.id)!.dirty))
    expect(model(value.id).getValueLength()).toBe(first - 1)
    expect(frames).toHaveLength(1)
    frame()
    expect(model(value.id).getValueLength()).toBe(first + chunk - 2)
    expect(model(value.id).getValue() === text.slice(0, first + chunk - 2)).toBe(true)
    frame()
    expect(model(value.id).getValueLength()).toBe(first + 2 * chunk - 2)
    expect(documents.get(value.id)?.dirty).toBe(false)
    while (frames.length) frame()
    expect(documents.isFilling(value.id)).toBe(false)
    expect(model(value.id).getValue() === text).toBe(true)
    expect(documents.get(value.id)).toMatchObject({ dirty: false, savedVersionId: model(value.id).getAlternativeVersionId() })
    expect(changes.every(dirty => !dirty)).toBe(true)
    model(value.id).edit(text + '!')
    expect(documents.get(value.id)?.dirty).toBe(true)
  })
  it('keeps room in the gutter for a filling value\'s last line number, so no chunk widens it and wraps every line again', () => {
    const { documents, frames, frame } = documentFixture()
    const query = documents.create('query.sql', 'SELECT 1', 'master'), editor = new TestEditor()
    documents.bindEditor(editor.asEditor())
    const gutters = () => editor.options.flatMap(options => 'lineNumbersMinChars' in options ? [options.lineNumbersMinChars] : [])
    const fillAll = () => { while (frames.length) frame() }
    // 90,000 lines fit the gutter Monaco starts with.
    documents.openText({ name: 'five.xml', text: 'abcd\r\n'.repeat(89_999), kind: 'xml' })
    fillAll()
    expect(gutters()).toEqual([])
    const text = 'abc\n'.repeat(60_000) + 'abc\r\n'.repeat(60_000)
    const value = documents.openText({ name: 'six.xml', text, kind: 'xml' })
    frame()
    expect(documents.isFilling(value.id)).toBe(true)
    expect(gutters()).toEqual([6])
    // Another document shown meanwhile has its own gutter.
    documents.activate(query.id)
    expect(gutters()).toEqual([6, 5])
    documents.activate(value.id)
    expect(gutters()).toEqual([6, 5, 6])
    // The room stays once the value is all there.
    fillAll()
    expect(gutters()).toEqual([6, 5, 6])
  })
  it('keeps a value dirty when it is typed in while it fills, and stops filling when it closes', async () => {
    const { documents, model, frames, frame } = documentFixture()
    const text = 'x'.repeat(3 * gridLimits.documentChunk)
    const typed = documents.openText({ name: 'typed.json', text, kind: 'json' })
    model(typed.id).edit('typed ' + model(typed.id).getValue())
    expect(documents.get(typed.id)?.dirty).toBe(false)
    while (frames.length) frame()
    expect(model(typed.id).getValueLength()).toBe(text.length + 6)
    expect(documents.get(typed.id)?.dirty).toBe(true)
    const closed = documents.openText({ name: 'closed.json', text, kind: 'json' })
    await documents.close(closed.id)
    frame()
    expect(frames).toHaveLength(0)
    expect(model(closed.id).getValueLength()).toBe(gridLimits.documentFirstChunk)
  })
  it('saves a value still filling only once its last chunk is in, so it never writes part of it and marks it saved', async () => {
    const { documents, model, frames, frame, api } = documentFixture()
    const text = 'x'.repeat(3 * gridLimits.documentChunk)
    const value = documents.openText({ name: 'big.json', text, kind: 'json' })
    api.saveSqlFile.mockResolvedValue({ ok: true, value: { id: 'f1', name: 'big.json', path: 'C:/big.json', encoding: 'utf8', readOnly: false } })
    const saving = documents.save(value.id)
    await Promise.resolve()
    expect(api.saveSqlFile).not.toHaveBeenCalled()
    while (frames.length) frame()
    expect(await saving).toBe(true)
    expect(api.saveSqlFile).toHaveBeenCalledTimes(1)
    expect(api.saveSqlFile.mock.calls[0][0].content.length).toBe(text.length)
    expect(documents.get(value.id)).toMatchObject({ dirty: false, savedVersionId: model(value.id).getAlternativeVersionId() })
    // A value closed while it fills ends the wait without writing anything.
    const closed = documents.openText({ name: 'closed.json', text, kind: 'json' })
    const abandoned = documents.save(closed.id)
    await documents.close(closed.id)
    frame()
    expect(await abandoned).toBe(false)
    expect(api.saveSqlFile).toHaveBeenCalledTimes(1)
  })
  it('shows a large value without bracket matching or bracket colours, and turns matching back on for the others', () => {
    const { documents, model } = documentFixture()
    const query = documents.create('query.sql', 'SELECT (1)', 'master')
    const editor = new TestEditor()
    documents.bindEditor(editor.asEditor())
    const small = documents.openText({ name: 'small.json', text: '[' + '1,'.repeat(100) + '1]', kind: 'json' })
    const large = documents.openText({ name: 'large.xml', text: '<a>' + 'x'.repeat(gridLimits.documentBracketChars) + '</a>', kind: 'xml' })
    expect([model(query.id).options, model(small.id).options]).toEqual([{}, {}])
    expect(model(large.id).options).toEqual({ bracketColorizationOptions: { enabled: false, independentColorPoolPerBracketType: false } })
    // Matching is off before the large value is shown, and on again for the next document.
    expect(editor.options).toEqual([{ matchBrackets: 'never' }])
    expect(editor.model).toBe(model(large.id))
    documents.activate(small.id)
    documents.activate(query.id)
    expect(editor.options).toEqual([{ matchBrackets: 'never' }, { matchBrackets: 'always' }])
  })
  it('gives a value of 100,000 lines the width of its line numbers before its second chunk, and the default back to the others', () => {
    const { documents, model, frames, frame } = documentFixture()
    const query = documents.create('query.sql', 'SELECT 1', 'master')
    const editor = new TestEditor(), width = { lineNumbersMinChars: 6 }
    // What each width is applied to: a model in the editor, the last one or the next, would be wrapped again whole.
    const applied: unknown[] = []
    editor.updateOptions = options => { if ('lineNumbersMinChars' in options) applied.push([options, editor.model]) }
    documents.bindEditor(editor.asEditor())
    const long = documents.openText({ name: 'long.xml', text: '<a/>\n'.repeat(100_000), kind: 'xml' })
    expect(model(long.id).getValueLength()).toBe(gridLimits.documentFirstChunk)
    expect(applied).toEqual([[width, model(long.id)]])
    while (frames.length) frame()
    documents.activate(query.id)
    expect(applied.slice(1)).toEqual([[{ lineNumbersMinChars: 5 }, null]])
    expect([editor.model, editor.textFocus]).toEqual([model(query.id), false])
    editor.focus()
    documents.activate(long.id)
    expect(applied.slice(2)).toEqual([[width, null]])
    expect([editor.model, editor.textFocus]).toEqual([model(long.id), true])
    documents.openText({ name: 'short.xml', text: '<a>' + 'x'.repeat(gridLimits.documentFirstChunk) + '</a>', kind: 'xml' })
    expect(applied.slice(3)).toEqual([[{ lineNumbersMinChars: 5 }, null]])
    expect(editor.textFocus).toBe(true)
  })
  it('leaves bracket matching alone when a large value closes, until its editor shows the next document', () => {
    const { documents } = documentFixture(), editor = new TestEditor()
    const query = documents.create('query.sql', 'SELECT (1)', 'master')
    const large = documents.openText({ name: 'large.xml', text: '<a>' + 'x'.repeat(gridLimits.documentBracketChars) + '</a>', kind: 'xml' })
    // An editor group's editor: closing its document leaves it empty until the group shows another.
    documents.showIn(editor.asEditor(), large.id)
    expect(editor.options).toEqual([{ matchBrackets: 'never' }])
    void documents.close(large.id)
    expect(editor.model).toBeNull()
    expect(editor.options).toEqual([{ matchBrackets: 'never' }])
    documents.showIn(editor.asEditor(), query.id)
    expect(editor.options).toEqual([{ matchBrackets: 'never' }, { matchBrackets: 'always' }])
  })
  it('gives every model the indentation settings when it is created and whenever they change', () => {
    let indentation = { tabSize: 4, indentSize: 4, insertSpaces: false }
    const { documents, model } = documentFixture({ modelOptions: () => indentation })
    const first = documents.create('a.sql', '\tSELECT 1', 'master')
    const value = documents.openText({ name: 'v.json', text: '[1]', kind: 'json' })
    expect([model(first.id).options, model(value.id).options]).toEqual([indentation, indentation])
    indentation = { tabSize: 2, indentSize: 2, insertSpaces: true }
    documents.refreshOptions()
    expect([model(first.id).options, model(value.id).options]).toEqual([indentation, indentation])
  })
  it('matches brackets only while delimiter highlighting is on, and never in a large value', () => {
    let highlighting = false
    const { documents } = documentFixture({ matchBrackets: () => highlighting })
    const query = documents.create('query.sql', 'SELECT (1)', 'master')
    const editor = new TestEditor()
    documents.bindEditor(editor.asEditor())
    expect(editor.options).toEqual([{ matchBrackets: 'never' }])
    highlighting = true
    documents.refreshOptions()
    expect(editor.options.at(-1)).toEqual({ matchBrackets: 'always' })
    documents.openText({ name: 'large.xml', text: '<a>' + 'x'.repeat(gridLimits.documentBracketChars) + '</a>', kind: 'xml' })
    documents.refreshOptions()
    expect(editor.options.at(-1)).toEqual({ matchBrackets: 'never' })
    documents.activate(query.id)
    expect(editor.options.at(-1)).toEqual({ matchBrackets: 'always' })
  })
})

describe('custom documents', () => {
  function withProvider() {
    const fixture = documentFixture()
    const provider = { kind: 'tableDesigner' as const, inSaveAll: true, save: async () => true, canClose: () => undefined, revision: () => 7, focus: (id: string) => { focused.push(id) }, closed: (id: string) => { closed.push(id) }, follows: () => false }
    const focused: string[] = [], closed: string[] = []
    fixture.documents.registerProvider(provider)
    return { ...fixture, provider, focused, closed }
  }
  it('opens a designer with no model: the editor shows nothing while it is active, and the query again after', async () => {
    const { documents, model, focused, closed, api } = withProvider()
    const query = documents.create('query.sql', 'SELECT 1', 'master')
    const instance = new TestEditor()
    documents.bindEditor(instance.asEditor())
    const tab = documents.openCustom('tableDesigner', 'srv.db - dbo.Table_1', 'server-a', 'db')
    expect(documents.active).toMatchObject({ id: tab.id, kind: 'tableDesigner', dirty: false, connectionId: 'server-a', database: 'db' })
    expect(documents.isCustom(tab.id) && !documents.isCustom(query.id)).toBe(true)
    expect(instance.model).toBeNull()
    expect(documents.getModel(tab.id)).toBeUndefined()
    expect(documents.revision(tab.id)).toBe(7)
    expect(documents.revision(query.id)).toBe(model(query.id).getVersionId())
    documents.focusActive()
    expect(focused).toEqual([tab.id])
    documents.setDirty(tab.id, true)
    expect(documents.get(tab.id)?.dirty).toBe(true)
    documents.activate(query.id)
    expect(instance.model).toBe(model(query.id))
    await documents.close(tab.id)
    expect(closed).toEqual([tab.id])
    expect(documents.get(tab.id)).toBeUndefined()
    expect(api.closeQuerySession).not.toHaveBeenCalled()
  })
  it('needs a provider for the kind, and one provider per kind', () => {
    const { documents, provider } = withProvider()
    expect(() => documents.registerProvider(provider)).toThrow('already registered')
    const bare = documentFixture()
    expect(() => bare.documents.openCustom('tableDesigner', 'x', undefined, 'db')).toThrow('No tableDesigner provider')
  })
})

describe('cross-window transfer safety (detachDocument)', () => {
  it('saves and detaches primary and secondary editors so old-window unmount does not overwrite saved view state', () => {
    const { documents } = documentFixture()
    const query = documents.openMultiQuery({
      mode: 'cross',
      targets: [
        { targetId: 't-sql', provider: 'sqlserver', database: 'master', enabled: true },
        { targetId: 't-bq', provider: 'bigquery', database: 'ds', enabled: true }
      ],
      sql: 'SELECT 1\nSELECT 2',
      bigQuerySql: 'SELECT 3\nSELECT 4'
    })
    const primary = new TestEditor()
    const secondary = new TestEditor()
    const savedPrimary = { viewState: { firstPosition: { lineNumber: 2, column: 3 } } } as never
    const savedSecondary = { viewState: { firstPosition: { lineNumber: 1, column: 5 } } } as never
    documents.showIn(primary.asEditor(), query.id)
    const bindSecondary = documents.bindSecondaryEditor(secondary.asEditor(), query.id)
    primary.viewState = savedPrimary
    secondary.viewState = savedSecondary

    // Detach snapshots view states before the old window unmounts.
    documents.detachDocument(query.id)
    expect(primary.model).toBeNull()
    expect(secondary.model).toBeNull()
    // Simulate stale old-window editor state after detach, then unmount cleanup.
    primary.viewState = { viewState: { firstPosition: { lineNumber: 1, column: 1 } } } as never
    secondary.viewState = { viewState: { firstPosition: { lineNumber: 1, column: 1 } } } as never
    documents.releaseEditor(primary.asEditor())
    bindSecondary.dispose()

    // Rebinding in the new OS window restores the pre-detach view states, not the stale post-detach ones.
    const nextPrimary = new TestEditor()
    const nextSecondary = new TestEditor()
    documents.showIn(nextPrimary.asEditor(), query.id)
    documents.bindSecondaryEditor(nextSecondary.asEditor(), query.id)
    expect(nextPrimary.viewState).toBe(savedPrimary)
    expect(nextSecondary.viewState).toBe(savedSecondary)

    // A torn-down popout returning null or throwing on saveViewState/setModel never wipes the saved view state.
    nextPrimary.viewState = null
    nextPrimary.asEditor().setModel = () => { throw new Error('closed window') }
    expect(() => documents.detachDocument(query.id)).not.toThrow()
    const restoredPrimary = new TestEditor()
    documents.showIn(restoredPrimary.asEditor(), query.id)
    expect(restoredPrimary.viewState).toBe(savedPrimary)
  })
  it('resolves defaultDatabase and newQuery from the connection default database or BigQuery dataset', () => {
    let bqDataset = 'varia_fixture'
    const providers: Record<string, 'sqlserver' | 'bigquery'> = { bq: 'bigquery', bqEmpty: 'bigquery', sqlApp: 'sqlserver', sqlEmpty: 'sqlserver' }
    const databases: Record<string, () => string> = { bq: () => bqDataset, bqEmpty: () => '', sqlApp: () => 'AppData', sqlEmpty: () => '' }
    const { documents } = documentFixture({
      provider: id => providers[id],
      database: id => databases[id]?.()
    })
    const customProvider = (kind: 'objectSearch' | 'bigQueryJobs' | 'bigQueryPlan') => ({
      kind, inSaveAll: false, saves: false, save: async () => false, canClose: () => undefined, revision: () => 0, focus: () => {}, closed: () => {}, follows: () => false
    })
    documents.registerProvider(customProvider('objectSearch'))
    documents.registerProvider(customProvider('bigQueryJobs'))
    documents.registerProvider(customProvider('bigQueryPlan'))

    expect(documents.defaultDatabase('bq')).toBe('varia_fixture')
    expect(documents.defaultDatabase('bqEmpty')).toBe('')
    expect(documents.defaultDatabase('sqlApp')).toBe('AppData')
    expect(documents.defaultDatabase('sqlEmpty')).toBe('master')
    expect(documents.defaultDatabase(undefined)).toBe('master')
    expect(documents.defaultDatabase(undefined, 'bigquery')).toBe('')

    // BigQuery custom tabs with empty database fall back to the connection's default dataset.
    for (const kind of ['objectSearch', 'bigQueryJobs', 'bigQueryPlan'] as const) {
      documents.openCustom(kind, kind, 'bq', '')
      expect(documents.newQuery(), kind).toMatchObject({ connectionId: 'bq', database: 'varia_fixture', provider: 'bigquery' })
    }
    // Dynamic default-dataset changes on the connection are followed immediately by still-open custom tabs.
    const search = documents.openCustom('objectSearch', 'Search Objects', 'bq', '')
    bqDataset = 'analytics'
    expect(documents.newQuery()).toMatchObject({ connectionId: 'bq', database: 'analytics' })
    documents.activate(search.id)
    bqDataset = ''
    expect(documents.newQuery()).toMatchObject({ connectionId: 'bq', database: '' })
    bqDataset = 'varia_fixture'

    // BigQuery without a default dataset stays empty (never 'master').
    documents.openCustom('objectSearch', 'Search Objects', 'bqEmpty', '')
    expect(documents.newQuery()).toMatchObject({ connectionId: 'bqEmpty', database: '', provider: 'bigquery' })

    // Explicit target connection (different from active) uses that connection's default even when provider is passed.
    expect(documents.newQuery('', undefined, 'bq', undefined, false, 'bigquery')).toMatchObject({ connectionId: 'bq', database: 'varia_fixture', provider: 'bigquery' })
    // Explicit empty dataset is respected even when the connection has a default dataset.
    expect(documents.newQuery('', undefined, 'bq', '')).toMatchObject({ connectionId: 'bq', database: '', provider: 'bigquery' })
    // Explicit disconnected BigQuery query starts with no dataset.
    expect(documents.newQuery('', undefined, null, undefined, false, 'bigquery')).toMatchObject({ connectionId: undefined, database: '', provider: 'bigquery' })

    // SQL Server custom tabs fall back to the connection's default database, or master when none is set.
    documents.openCustom('objectSearch', 'Search Objects', 'sqlApp', '')
    expect(documents.newQuery()).toMatchObject({ connectionId: 'sqlApp', database: 'AppData' })
    documents.openCustom('objectSearch', 'Search Objects', 'sqlEmpty', '')
    expect(documents.newQuery()).toMatchObject({ connectionId: 'sqlEmpty', database: 'master' })

    // Disconnected custom tab (e.g. All Servers Search Objects or detached BigQuery Properties) opens a disconnected SQL Server query in master.
    documents.openCustom('objectSearch', 'Search Objects', undefined, '')
    expect(documents.newQuery()).toMatchObject({ connectionId: undefined, database: 'master' })
    documents.openCustom('bigQueryJobs', 'Detached', undefined, 'sales')
    const fromDetached = documents.newQuery()
    expect(fromDetached).toMatchObject({ connectionId: undefined, database: 'master' })
    expect(fromDetached.provider).toBeUndefined()
    // A page of a disconnected server keeps its target, and so its engine and its database or dataset.
    for (const [target, name, database, provider] of [['sqlApp', 'Orders', 'Orders', undefined], ['bq', 'sales', 'sales', 'bigquery'], ['bq', '', '', 'bigquery']] as const) {
      const page = documents.openCustom('objectSearch', 'Detached', undefined, name)
      documents.update(page.id, { targetId: target })
      const created = documents.newQuery()
      expect(created, target).toMatchObject({ connectionId: undefined, database })
      expect(created.provider, target).toBe(provider)
      // A T-SQL shortcut names SQL Server itself, and never takes a dataset for a database.
      documents.activate(page.id)
      const shortcut = documents.newQuery('EXEC sp_who;', undefined, undefined, undefined, false, 'sqlserver')
      expect(shortcut, target).toMatchObject({ connectionId: undefined, database: provider ? 'master' : 'Orders' })
      expect(shortcut.provider, target).toBeUndefined()
    }

    // A connected single-server BigQuery query tab with explicit <no default dataset> ('') keeps '' on Ctrl+N.
    const explicitEmpty = documents.newQuery('', undefined, 'bq', '')
    expect(explicitEmpty).toMatchObject({ connectionId: 'bq', database: '', provider: 'bigquery' })
    expect(documents.newQuery()).toMatchObject({ connectionId: 'bq', database: '', provider: 'bigquery' })

    // A disconnected BigQuery query tab preserves provider: 'bigquery' and its dataset (never producing a SQL Server tab with '').
    const disconnectedBq = documents.newQuery('', undefined, null, '', false, 'bigquery')
    expect(disconnectedBq).toMatchObject({ connectionId: undefined, database: '', provider: 'bigquery' })
    expect(documents.newQuery()).toMatchObject({ connectionId: undefined, database: '', provider: 'bigquery' })
    // Explicit sqlserver override (e.g. SSMS T-SQL shortcut) on a disconnected BigQuery query with a dataset starts in master as SQL Server (never leaks the BigQuery dataset).
    const disconnectedBqDataset = documents.newQuery('', undefined, null, 'varia_fixture', false, 'bigquery')
    expect(disconnectedBqDataset).toMatchObject({ connectionId: undefined, database: 'varia_fixture', provider: 'bigquery' })
    expect(documents.newQuery()).toMatchObject({ connectionId: undefined, database: 'varia_fixture', provider: 'bigquery' })
    const shortcutFromBq = documents.newQuery('EXEC sp_who;', undefined, undefined, undefined, false, 'sqlserver')
    expect(shortcutFromBq).toMatchObject({ connectionId: undefined, database: 'master' })
    expect(shortcutFromBq.provider).toBeUndefined()

    // Reverse cross-engine override: explicit bigquery provider on a disconnected SQL Server query never leaks SQL Server's database.
    documents.create('tsql.sql', '', 'AppData')
    expect(documents.newQuery('', undefined, undefined, undefined, false, 'bigquery')).toMatchObject({ connectionId: undefined, database: '', provider: 'bigquery' })

    // Live connection's provider takes precedence consistently over a conflicting explicit provider.
    documents.newQuery('', undefined, 'bq', '')
    expect(documents.newQuery('', undefined, 'bq', undefined, false, 'sqlserver')).toMatchObject({ connectionId: 'bq', database: '', provider: 'bigquery' })

    // Cross-engine inheritedDatabase calls on custom documents never leak a database/dataset across engines.
    const bqCustom = documents.openCustom('bigQueryJobs', 'BQ Custom', 'bq', 'sales')
    expect(documents.inheritedDatabase(bqCustom, 'sqlApp')).toBe('AppData')
    const sqlCustom = documents.openCustom('objectSearch', 'SQL Custom', 'sqlApp', 'AppData')
    expect(documents.inheritedDatabase(sqlCustom, 'bq')).toBe('varia_fixture')

    // A BigQuery query tab whose connection handle is no longer known keeps provider: 'bigquery' alongside database: ''.
    const orphanedBq = documents.create('orphan.sql', '', '', 'gone-bq', false, undefined, undefined, 'bigquery')
    expect(orphanedBq).toMatchObject({ connectionId: 'gone-bq', database: '', provider: 'bigquery' })
    expect(documents.newQuery()).toMatchObject({ connectionId: 'gone-bq', database: '', provider: 'bigquery' })
    documents.dispose()
  })
})

describe('document kinds', () => {
  it('open a Properties tab with the icon of the command that opens it, for both engines', () => {
    expect([kindInfo.tableProperties.icon, kindInfo.bigQueryProperties.icon]).toEqual([commandCatalog['explorer.properties'].icon, commandCatalog['explorer.bigQueryProperties'].icon])
    expect(kindInfo.bigQueryProperties.icon).toBe(kindInfo.tableProperties.icon)
  })
})

describe('recovery query numbering (UI-295)', () => {
  it('advances the new-query counter past recovered SQLQueryN.sql names for single-server and multi-server queries', () => {
    const { documents } = documentFixture()
    documents.restore('SQLQuery4.sql', 'SELECT 4', 'sql', 'lf')
    expect(documents.newQuery().name).toBe('SQLQuery5.sql')
    documents.restore('SQLQuery9.sql', 'SELECT 9', 'sql', 'lf', undefined, undefined, undefined, {
      multiMode: 'same',
      multiTargets: [{ targetId: 't1', provider: 'sqlserver', database: 'master', enabled: true }]
    })
    expect(documents.newQuery().name).toBe('SQLQuery10.sql')
  })

  it('replaces an untouched unconnected welcome SQLQuery1.sql on recovery without duplicating it or recording a closed query', () => {
    const { documents } = documentFixture()
    const welcome = documents.create('SQLQuery1.sql', welcomeQueryText, 'master')
    const recovered = documents.restore('SQLQuery1.sql', 'SELECT 42 AS recovered', 'sql', 'lf')
    expect(documents.get(welcome.id)).toBeUndefined()
    expect(documents.getSnapshot().documents.map(doc => doc.name)).toEqual(['SQLQuery1.sql'])
    expect(documents.getSnapshot().activeId).toBe(recovered.id)
    expect(documents.canReopenClosed()).toBe(false)
    expect(documents.newQuery().name).toBe('SQLQuery2.sql')
  })

  it('renumbers an untouched connected welcome tab on collision and leaves a user-edited SQLQuery1.sql intact', () => {
    const { documents, model } = documentFixture()
    const connectedWelcome = documents.create('SQLQuery1.sql', welcomeQueryText, 'master', 'conn-1')
    documents.restore('SQLQuery1.sql', 'SELECT 100', 'sql', 'lf')
    expect(documents.get(connectedWelcome.id)?.name).toBe('SQLQuery2.sql')
    expect(documents.get(connectedWelcome.id)?.connectionId).toBe('conn-1')
    // Recovering SQLQuery2.sql right after bumps the same untouched connected welcome tab again.
    documents.restore('SQLQuery2.sql', 'SELECT 200', 'sql', 'lf')
    expect(documents.get(connectedWelcome.id)?.name).toBe('SQLQuery3.sql')
    expect(new Set(documents.getSnapshot().documents.map(doc => doc.name)).size).toBe(3)
    expect(documents.newQuery().name).toBe('SQLQuery4.sql')

    // User-edited SQLQuery1.sql is never closed or renamed away on recovery.
    const editedFixture = documentFixture()
    const edited = editedFixture.documents.create('SQLQuery1.sql', welcomeQueryText, 'master')
    editedFixture.model(edited.id).edit('SELECT 1 AS user_edit')
    editedFixture.documents.restore('SQLQuery1.sql', 'SELECT 2 AS recovered', 'sql', 'lf')
    expect(editedFixture.documents.get(edited.id)).toBeDefined()
    expect(editedFixture.model(edited.id).getValue()).toBe('SELECT 1 AS user_edit')
    expect(model).toBeDefined()
  })
})
