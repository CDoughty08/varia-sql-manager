import { afterEach, describe, expect, it, vi } from 'vitest'
import { unknownOutcomeMessage } from '../src/shared/actions/catalog'
import type { ActionExecuteResult, ActionRequest, ActionScriptResult } from '../src/shared/actions/schema'
import type { ApiResult } from '../src/shared/contracts'
import { commandDescriptor, commandIds } from '../src/shared/commands/catalog'
import { contextRecord } from '../src/shared/commands/context-keys'
import { compileWhen, evaluateWhen } from '../src/shared/commands/when'
import { designerStrings, designerTableLabel } from '../src/shared/designer/catalog'
import { decodeKeptDesignerState, keptDesignerText } from '../src/shared/designer/kept'
import type { TableDesignerModel } from '../src/shared/designer/schema'
import { sessionWriteSchema } from '../src/main/session-store'
import { recoveryWriteSchema } from '../src/main/recovery-store'
import { keptSession, restoreSession } from '../src/renderer/src/services/session'
import type { ConnectionAuthentication } from '../src/shared/connection-targets'
import type { RestoredSession } from '../src/shared/contracts'
import { CommandService } from '../src/renderer/src/core/commands'
import { designerContribution } from '../src/renderer/src/contributions/designer'
import { cellPress, selectorPress, TableDesignerService } from '../src/renderer/src/designer/TableDesignerService'
import { columnGroups } from '../src/renderer/src/designer/TableDesigner'
import type { ExplorerMenuNode } from '../src/renderer/src/menus/targets'
import { tempTableMessage } from '../src/shared/designer/schema'
import { deferred, TestEditor } from './fixtures/documents'
import { fakeDocument, FakeElement } from './fixtures/elements'
import { connectionInfo, connectionOptions, workbenchFixture } from './fixtures/workbench'

/** The bound query editor, recording the Monaco commands it is asked to run. */
class FocusableEditor extends TestEditor {
  trigger = vi.fn()
  focus = vi.fn()
  hasTextFocus(): boolean { return false }
}

const model: TableDesignerModel = { database: 'AppData', band: 16, schemas: ['dbo', 'sales'], schemasTruncated: false, defaultSchema: 'dbo', defaultFilegroup: 'PRIMARY', canCreate: true }
const tables = (connectionId: string, database = 'AppData'): ExplorerMenuNode => ({
  id: 5, lost: false, kind: 'folder', folder: 'tables', connectionId, label: 'Tables', ref: { type: 'folder', owner: { kind: 'database', name: database }, folder: 'tables' }
})
const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

function designer() {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  fixture.connect(connectionInfo('c1'))
  fixture.api.describeObject.mockImplementation(async params => ({ ok: true, value: params.dialog === 'tableDesigner' ? { tableDesigner: { ...model, database: params.target.name ?? '' }, elapsedMs: 1 } : { elapsedMs: 1 } }))
  const reconcile = vi.spyOn(fixture.explorer, 'reconcile').mockImplementation(() => {})
  const { designers, documents } = fixture
  const id = designers.open(tables('c1'))
  const state = () => designers.get(id)!
  const requests = () => fixture.api.executeObjectAction.mock.calls.map(([request]) => request as ActionRequest)
  return { ...fixture, designers, documents, id, state, reconcile, requests }
}

describe('table designer', () => {
  it('opens at once as a clean tab, describes the database, and starts with the empty last row', async () => {
    const { designers, documents, id, state, api } = designer()
    expect(documents.active).toMatchObject({ id, kind: 'tableDesigner', name: 'c1.example.AppData - dbo.Table_1', dirty: false, connectionId: 'c1', database: 'AppData' })
    expect(state()).toMatchObject({ phase: 'loading', rows: [], name: 'Table_1' })
    await settled()
    expect(api.describeObject).toHaveBeenCalledWith(expect.objectContaining({ dialog: 'tableDesigner', target: { kind: 'database', name: 'AppData' }, connectionId: 'c1' }))
    expect(state()).toMatchObject({ phase: 'ready', schema: 'dbo', model })
    expect(designers.canEdit(id)).toBe(true)
    // A second designer in the session is Table_2.
    expect(designers.get(designers.open(tables('c1')))?.name).toBe('Table_2')
  })
  it('starts in the schema whose Tables folder it opened from (Group by Schema), when the login may use it', async () => {
    const { designers, documents, api } = designer()
    await settled()
    const below = (schema: string): ExplorerMenuNode => ({ ...tables('c1'), id: 6, ref: { type: 'folder', owner: { kind: 'schema', database: 'AppData', name: schema }, folder: 'tables' } })
    const sales = designers.open(below('sales'))
    expect(documents.active).toMatchObject({ id: sales, name: 'c1.example.AppData - sales.Table_2', database: 'AppData' })
    const hidden = designers.open(below('hidden'))
    await settled()
    expect(api.describeObject).toHaveBeenLastCalledWith(expect.objectContaining({ dialog: 'tableDesigner', target: { kind: 'database', name: 'AppData' } }))
    expect(designers.get(sales)).toMatchObject({ phase: 'ready', schema: 'sales', folderNodeId: 6 })
    // A schema the describe does not offer falls back to the login's default schema.
    expect(designers.get(hidden)).toMatchObject({ phase: 'ready', schema: 'dbo' })
  })
  it('adds a column from the empty last row with SSMS\'s defaults, and every edit is dirty and moves the revision', async () => {
    const { designers, documents, id, state } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    expect(state().rows).toMatchObject([{ name: 'Id', typeText: 'nchar(10)', type: { system: 'nchar', length: 10 }, allowNulls: true }])
    expect(documents.get(id)?.dirty).toBe(true)
    const revision = documents.revision(id)
    designers.setCell(id, 0, 'type', 'INT')
    expect(state().rows[0]).toMatchObject({ typeText: 'int', type: { system: 'int' } })
    expect(documents.revision(id)).toBe(revision + 1)
    designers.setCell(id, 0, 'type', 'varchar2')
    expect(state().rows[0]).toMatchObject({ typeText: 'varchar2', typeError: 'varchar2 is not a data type the table designer offers.' })
    designers.setCell(id, 0, 'type', 'nvarchar(max)')
    expect(state().rows[0].typeText).toBe('nvarchar(MAX)')
    // Column Properties' Data Type changes with every key: what is typed stays as typed, and still names the type.
    designers.setColumnProperty(id, 0, 'dataType', 'nvarchar')
    expect(state().rows[0]).toMatchObject({ typeText: 'nvarchar', type: { system: 'nvarchar', length: 50 } })
  })
  it('sets the primary key on the selection (Allow Nulls off and greyed), removes it, inserts above and deletes columns', async () => {
    const { designers, id, state } = designer()
    await settled()
    for (const name of ['a', 'b', 'c']) designers.setCell(id, state().rows.length, 'name', name)
    designers.select(id, 0)
    designers.select(id, 1, 'toggle')
    designers.setPrimaryKey(id)
    const [a, b, c] = state().rows
    expect(state().primaryKey).toEqual([a.key, b.key])
    expect(state().rows.map(row => row.allowNulls)).toEqual([false, false, true])
    expect(designers.nullsLocked(state(), a) && !designers.nullsLocked(state(), c)).toBe(true)
    designers.toggleNulls(id, 0)
    expect(state().rows[0].allowNulls).toBe(false)
    designers.removePrimaryKey(id)
    expect(state().primaryKey).toEqual([])
    designers.setCurrent(id, 1, 'name')
    designers.insertColumn(id)
    expect(state().rows.map(row => row.name)).toEqual(['a', '', 'b', 'c'])
    // An empty inserted row is not a column of the design.
    expect(TableDesignerService.design(state()).design.columns.map(column => column.name)).toEqual(['a', 'b', 'c'])
    designers.select(id, 2)
    designers.deleteColumns(id)
    expect(state().rows.map(row => row.name)).toEqual(['a', '', 'c'])
    expect(state().rows.some(row => row.key === b.key)).toBe(false)
  })
  it('makes an identity column not allow nulls, keeps one identity per table, and drops it for a type that cannot be one', async () => {
    const { designers, id, state } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'a')
    designers.setCell(id, 0, 'type', 'int')
    designers.setCell(id, 1, 'name', 'b')
    designers.setCell(id, 1, 'type', 'bigint')
    designers.setColumnProperty(id, 0, 'isIdentity', 'Yes')
    expect(state().rows[0]).toMatchObject({ identity: { seed: '1', increment: '1' }, allowNulls: false })
    designers.setColumnProperty(id, 1, 'isIdentity', 'Yes')
    expect(state().rows.map(row => !!row.identity)).toEqual([false, true])
    designers.setColumnProperty(id, 1, 'identitySeed', ' 100 ')
    designers.setColumnProperty(id, 1, 'identityIncrement', '')
    // A blank increment means 1, as in SSMS.
    expect(TableDesignerService.design(state()).design.columns[1].identity).toEqual({ seed: '100', increment: '1' })
    designers.setCell(id, 1, 'type', 'varchar(10)')
    expect(state().rows[1].identity).toBeUndefined()
    designers.setColumnProperty(id, 0, 'length', '20')
    expect(state().rows[0].typeText).toBe('int')
    designers.setCell(id, 0, 'type', 'nvarchar(10)')
    designers.setColumnProperty(id, 0, 'length', 'max')
    expect(state().rows[0].typeText).toBe('nvarchar(MAX)')
  })
  it('keeps Column Properties length, precision, and scale editable through empty/intermediate states without losing sibling parameters', async () => {
    const { designers, id, state } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Title')
    designers.setCell(id, 0, 'type', 'varchar(50)')

    // Clearing length then typing MAX character-by-character must not freeze on empty or 'M'.
    designers.setColumnProperty(id, 0, 'length', '')
    expect(state().rows[0]).toMatchObject({ typeText: 'varchar()', type: undefined })
    designers.setColumnProperty(id, 0, 'length', 'M')
    expect(state().rows[0]).toMatchObject({ typeText: 'varchar(M)', type: undefined })
    designers.setColumnProperty(id, 0, 'length', 'MA')
    expect(state().rows[0]).toMatchObject({ typeText: 'varchar(MA)', type: undefined })
    designers.setColumnProperty(id, 0, 'length', 'MAX')
    expect(state().rows[0]).toMatchObject({ typeText: 'varchar(MAX)', type: { system: 'varchar', max: true }, typeError: undefined })

    // Clearing length then typing 100 works cleanly.
    designers.setColumnProperty(id, 0, 'length', '')
    designers.setColumnProperty(id, 0, 'length', '1')
    designers.setColumnProperty(id, 0, 'length', '100')
    expect(state().rows[0]).toMatchObject({ typeText: 'varchar(100)', type: { system: 'varchar', length: 100 } })

    // Clearing Precision on decimal(18, 2) preserves Scale (2) and stays editable.
    designers.setCell(id, 0, 'type', 'decimal(18, 2)')
    designers.setColumnProperty(id, 0, 'precision', '')
    expect(state().rows[0]).toMatchObject({ typeText: 'decimal(, 2)', type: undefined })
    const propVal = (key: string) => columnGroups(state(), state().rows[0], true, false)[0].rows.find(r => r.key === key)?.value
    expect(propVal('precision')).toBe('')
    expect(propVal('scale')).toBe('2')
    designers.setColumnProperty(id, 0, 'precision', '1')
    expect(state().rows[0]).toMatchObject({ typeText: 'decimal(1, 2)', type: undefined })
    designers.setColumnProperty(id, 0, 'precision', '10')
    expect(state().rows[0]).toMatchObject({ typeText: 'decimal(10, 2)', type: { system: 'decimal', precision: 10, scale: 2 } })

    // Clearing Scale on decimal(10, 2) preserves Precision (10) and stays editable.
    designers.setColumnProperty(id, 0, 'scale', '')
    expect(state().rows[0]).toMatchObject({ typeText: 'decimal(10, )', type: undefined })
    expect(propVal('precision')).toBe('10')
    expect(propVal('scale')).toBe('')
    designers.setColumnProperty(id, 0, 'scale', '4')
    expect(state().rows[0]).toMatchObject({ typeText: 'decimal(10, 4)', type: { system: 'decimal', precision: 10, scale: 4 } })

    // Invalid single-argument decimal(99) does not mirror precision into Scale, and editing Precision recovers decimal(18, 0).
    designers.setCell(id, 0, 'type', 'decimal(99)', true)
    expect(propVal('precision')).toBe('99')
    expect(propVal('scale')).toBe('')
    designers.setColumnProperty(id, 0, 'precision', '18')
    expect(state().rows[0]).toMatchObject({ typeText: 'decimal(18, 0)', type: { system: 'decimal', precision: 18, scale: 0 } })

    // Single-parameter scale type (datetime2) clears and recovers cleanly.
    designers.setCell(id, 0, 'type', 'datetime2(7)')
    designers.setColumnProperty(id, 0, 'scale', '')
    expect(state().rows[0]).toMatchObject({ typeText: 'datetime2()', type: undefined })
    expect(propVal('scale')).toBe('')
    designers.setColumnProperty(id, 0, 'scale', '3')
    expect(state().rows[0]).toMatchObject({ typeText: 'datetime2(3)', type: { system: 'datetime2', scale: 3 } })
  })
  it('asks Choose Name on the first save only; Cancel sends nothing and leaves it dirty', async () => {
    const { designers, documents, id, state, requests } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    let saving = designers.save(id)
    expect(state().prompt).toEqual({ kind: 'chooseName', value: 'Table_1' })
    designers.answerName(id, undefined)
    expect(await saving).toBe(false)
    expect(requests()).toEqual([])
    expect(documents.get(id)?.dirty).toBe(true)
    saving = designers.save(id)
    designers.answerName(id, '')
    expect(state().prompt).toMatchObject({ kind: 'chooseName', error: 'Enter a name for the table.' })
    designers.answerName(id, 'x'.repeat(129))
    expect(state().prompt).toMatchObject({ kind: 'chooseName', error: 'At most 128 UTF-16 code units.' })
    designers.answerName(id, 'Orders')
    expect(await saving).toBe(true)
    expect(requests()).toEqual([{
      action: 'createTable', connectionId: 'c1', requestId: expect.any(String), target: { kind: 'database', name: 'AppData' },
      design: { schema: 'dbo', name: 'Orders', columns: [{ name: 'Id', type: { system: 'nchar', length: 10 }, allowNulls: true }], primaryKey: [] }
    }])
    expect(documents.get(id)?.name).toBe('c1.example.AppData - dbo.Orders')
  })
  it('keeps a draft and saves into the renamed database', async () => {
    const { designers, documents, id, state, requests } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    designers.databaseRenamed(new Set(['other']), 'AppData', 'Elsewhere')
    expect(state().database).toBe('AppData')
    designers.databaseRenamed(new Set(['c1']), 'AppData', 'Sales')
    expect(state()).toMatchObject({ database: 'Sales', model: { database: 'Sales' }, dirty: true, rows: [{ name: 'Id' }] })
    expect(documents.get(id)).toMatchObject({ database: 'Sales', dirty: true, name: 'c1.example.Sales - dbo.Table_1' })
    const saving = designers.save(id)
    designers.answerName(id, 'Orders')
    await saving
    expect(requests()[0]).toMatchObject({ action: 'createTable', target: { kind: 'database', name: 'Sales' } })
    expect(state().phase).toBe('saved')
  })
  it('after a save: clean, read-only with SSMS\'s notice, and Object Explorer reconciles Tables with the new table selected', async () => {
    const { designers, documents, id, state, reconcile } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    const saving = designers.save(id)
    designers.answerName(id, 'Orders')
    await saving
    expect(state()).toMatchObject({ phase: 'saved', dirty: false, notice: designerStrings.savedDetail('dbo.Orders') })
    expect(documents.get(id)?.dirty).toBe(false)
    expect(designers.canEdit(id)).toBe(false)
    designers.setCell(id, 0, 'name', 'Other')
    expect(state().rows[0].name).toBe('Id')
    expect(reconcile).toHaveBeenCalledWith(5, { select: { type: 'object', object: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' } } })
  })
  it('stays dirty and editable when SQL Server refuses, and the second save keeps the chosen name', async () => {
    const { designers, documents, id, state, api, requests } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    api.executeObjectAction.mockResolvedValueOnce({ ok: true, value: { steps: [], messages: [], elapsedMs: 1, error: { code: 'NAME_IN_USE', message: 'An object named Orders already exists in schema dbo.', retryable: false } } })
    const saving = designers.save(id)
    designers.answerName(id, 'Orders')
    expect(await saving).toBe(false)
    expect(state()).toMatchObject({ phase: 'ready', error: 'An object named Orders already exists in schema dbo.', nameChosen: true })
    expect(documents.get(id)?.dirty).toBe(true)
    expect(await designers.save(id)).toBe(true)
    expect(state().prompt).toBeUndefined()
    expect(requests()).toHaveLength(2)
  })
  it('makes the name cell current when the preflight finds a column name the catalog collation repeats', async () => {
    const { designers, id, state, api, requests } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    designers.setCell(id, 1, 'name', 'ID')
    designers.setCurrent(id, 0, 'type')
    api.executeObjectAction.mockResolvedValueOnce({ ok: true, value: { steps: [], messages: [], elapsedMs: 1, error: { code: 'NAME_IN_USE', message: 'The column name ID is used twice.', retryable: false, column: 1 } } })
    const saving = designers.save(id)
    designers.answerName(id, 'Orders')
    expect(await saving).toBe(false)
    expect(state()).toMatchObject({ phase: 'ready', error: 'The column name ID is used twice.', current: { row: 1, column: 'name' }, nameChosen: true })
    // Renaming the column and saving again sends the chosen name without asking.
    designers.setCell(id, 1, 'name', 'Name')
    expect(await designers.save(id)).toBe(true)
    expect(state().prompt).toBeUndefined()
    expect(requests()).toHaveLength(2)
  })
  it('refuses a design with problems before anything is sent, showing the first one at its cell', async () => {
    const { designers, id, state, requests } = designer()
    await settled()
    expect(await designers.save(id)).toBe(false)
    expect(state().error).toBe(designerStrings.noColumns)
    designers.setCell(id, 0, 'name', 'a')
    designers.setCell(id, 1, 'name', 'a')
    expect(await designers.save(id)).toBe(false)
    expect(state()).toMatchObject({ error: 'The column name a is used twice.', current: { row: 1, column: 'name' } })
    expect(requests()).toEqual([])
  })
  it('brings a background designer forward when Save All needs its Choose Name or refuses its design', async () => {
    const { designers, documents, files, id, state, requests } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    const other = designers.open(tables('c1'))
    await settled()
    designers.setCell(other, 0, 'name', 'a')
    designers.setCell(other, 1, 'name', 'a')
    const query = documents.newQuery('SELECT 1', 'Query.sql', undefined, 'master')
    expect(documents.active?.id).toBe(query.id)
    // Only the active designer renders, so a prompt in a hidden one would wait unseen while Save All holds the task.
    const saving = files.saveAll()
    await settled()
    expect(documents.active?.id).toBe(id)
    expect(state().prompt).toEqual({ kind: 'chooseName', value: 'Table_1' })
    designers.answerName(id, 'Orders')
    await saving
    expect(requests()).toHaveLength(1)
    // The second design names a column twice: Save All stops there, showing it with the first problem.
    expect(documents.active?.id).toBe(other)
    expect(designers.get(other)).toMatchObject({ error: 'The column name a is used twice.' })
    expect(documents.getSnapshot().busy).toBe(false)
  })
  it('sends one request for concurrent saves, and Stop cancels it in SQL Server', async () => {
    const { designers, id, state, api, requests } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    const pending = deferred<ApiResult<ActionExecuteResult>>()
    api.executeObjectAction.mockReturnValueOnce(pending.promise)
    const first = designers.save(id), second = designers.save(id)
    expect(second).toBe(first)
    designers.answerName(id, 'Orders')
    await settled()
    expect(requests()).toHaveLength(1)
    expect(state().phase).toBe('saving')
    expect(designers.anySaving).toBe(true)
    expect(designers.canClose(id)).toBe(designerStrings.saving)
    designers.stop(id)
    expect(api.cancelObjectActions).toHaveBeenCalledWith([requests()[0].requestId])
    pending.resolve({ ok: true, value: { steps: [{ status: 'cancelled', title: 'Create the table' }], messages: [], elapsedMs: 1, error: { code: 'CANCELLED', message: 'stopped', retryable: true } } })
    expect(await first).toBe(false)
    expect(state()).toMatchObject({ phase: 'ready', error: designerStrings.stopped })
    expect(designers.anySaving).toBe(false)
  })
  it('says the outcome is unknown when the server disconnects or the backend stops while it saves', async () => {
    const { designers, id, state, api, connections } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    const pending = deferred<ApiResult<ActionExecuteResult>>()
    api.executeObjectAction.mockReturnValueOnce(pending.promise)
    const saving = designers.save(id)
    designers.answerName(id, 'Orders')
    await settled()
    connections.remove('c1')
    expect(state()).toMatchObject({ phase: 'ready', error: unknownOutcomeMessage })
    expect(api.cancelObjectActions).toHaveBeenCalled()
    pending.resolve({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } })
    expect(await saving).toBe(false)
    expect(state()).toMatchObject({ phase: 'ready', dirty: true })
    expect(designers.canSubmit(id)).toBe(false)
    expect(await designers.save(id)).toBe(false)
    expect(state().error).toBe(designerStrings.disconnected)
  })
  it('names its table in every error, in front or behind another tab, and takes the error with it when it closes', async () => {
    const { designers, documents, notifications, connections, connect, id, api } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    api.executeObjectAction.mockReturnValueOnce(new Promise(() => {}))
    void designers.save(id)
    designers.answerName(id, 'Orders')
    await settled()
    documents.activate(documents.create('Other.sql', '', 'master').id)
    connections.remove('c1')
    const errors = () => notifications.getSnapshot().visible.filter(toast => toast.severity === 'error').map(toast => toast.message)
    expect(errors()).toEqual([`dbo.Orders: ${unknownOutcomeMessage}`])
    designers.closed(id)
    expect(errors()).toEqual([])
    // One raised in front stays when the person moves on, beside another designer's.
    connect(connectionInfo('c2'))
    const [first, second] = [designers.open(tables('c2')), designers.open(tables('c2'))]
    await settled()
    for (const one of [first, second]) { documents.activate(one); expect(await designers.save(one)).toBe(false) }
    expect(errors()).toEqual([first, second].map(one => `dbo.${designers.get(one)!.name}: ${designerStrings.noColumns}`))
    expect(new Set(errors()).size).toBe(2)
  })
  it.each([
    ['dbo', '', 'Unnamed table in dbo: The table name cannot be empty.', 'an unnamed table in dbo'],
    ['', 'Orders', 'Orders: The schema name cannot be empty.', 'Orders'],
    ['', '', 'Unnamed table: The table name cannot be empty.', 'an unnamed table'],
    // A pasted script must not push the reason past what a notification shows; the longest name SQL Server takes stays whole.
    ['dbo', 'x'.repeat(600), `dbo.${'x'.repeat(127)}…: The table name is longer than 128 characters.`, `dbo.${'x'.repeat(127)}…`],
    ['s'.repeat(600), 'x'.repeat(600), `${'s'.repeat(127)}….${'x'.repeat(127)}…: The table name is longer than 128 characters.`, `${'s'.repeat(127)}….${'x'.repeat(127)}…`],
    ['s'.repeat(600), 'x'.repeat(128), `${'s'.repeat(127)}….${'x'.repeat(128)}: The schema name is longer than 128 characters.`, `${'s'.repeat(127)}….${'x'.repeat(128)}`],
    ['s'.repeat(600), '', `Unnamed table in ${'s'.repeat(127)}…: The table name cannot be empty.`, `an unnamed table in ${'s'.repeat(127)}…`]
  ])('names a table readably when Properties emptied or overfilled its schema or name (%j, %j)', async (schema, name, message, label) => {
    const { designers, notifications, id } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    designers.setTableProperty(id, 'schema', schema)
    designers.setTableProperty(id, 'tableName', name)
    expect(await designers.save(id)).toBe(false)
    expect(notifications.getSnapshot().visible.map(toast => toast.message)).toEqual([message])
    expect(designerTableLabel(schema, name)).toBe(label)
  })
  it.each([
    ['SELECT 1; '.repeat(80), `"${'SELECT 1; '.repeat(13).slice(0, 127)}…" is not a data type.`],
    ['y'.repeat(600), `${'y'.repeat(127)}… is not a data type the table designer offers.`]
  ])('says why a pasted Data Type is refused, however long it is (%#)', async (typed, reason) => {
    const { designers, notifications, id } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    designers.setCell(id, 0, 'type', typed)
    designers.setTableProperty(id, 'schema', 's'.repeat(128))
    designers.setTableProperty(id, 'tableName', 'x'.repeat(128))
    expect(await designers.save(id)).toBe(false)
    expect(notifications.getSnapshot().visible.map(toast => toast.message)).toEqual([`${'s'.repeat(128)}.${'x'.repeat(128)}: ${reason}`])
  })
  it('shows an error again after it was dismissed, and forgets one that was', async () => {
    const { designers, notifications, id, state } = designer()
    await settled()
    const shown = () => notifications.getSnapshot().visible
    for (let turn = 0; turn < 2; turn++) {
      expect(await designers.save(id)).toBe(false)
      expect(shown().map(toast => toast.message)).toEqual([`dbo.${state().name}: ${designerStrings.noColumns}`])
      notifications.dismiss(shown()[0].id)
      expect([shown(), state().error]).toEqual([[], undefined])
    }
  })
  it('a backend loss mid-save is an unknown outcome too', async () => {
    const { designers, id, state, api } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    api.executeObjectAction.mockResolvedValueOnce({ ok: false, error: 'The SQL backend stopped.', code: 'BACKEND_LOST' })
    const saving = designers.save(id)
    designers.answerName(id, 'Orders')
    expect(await saving).toBe(false)
    expect(state().error).toBe(unknownOutcomeMessage)
  })
  it('a failed describe leaves a clean tab that closes without asking', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockResolvedValue({ ok: true, value: { elapsedMs: 1, error: { code: 'DATABASE_UNAVAILABLE', message: 'The database AppData is offline.', retryable: true } } })
    const id = fixture.designers.open(tables('c1'))
    await settled()
    expect(fixture.designers.get(id)).toMatchObject({ phase: 'loadFailed', error: 'The database AppData is offline.' })
    await fixture.files.close(id)
    expect(fixture.documents.get(id)).toBeUndefined()
    expect(fixture.api.confirmClose).not.toHaveBeenCalled()
  })
  it('shows the change script with its warnings, and Yes saves it to a file the user picks', async () => {
    const { designers, id, state, api, files } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    api.scriptObjectAction.mockResolvedValueOnce({ ok: true, value: { text: 'CREATE TABLE dbo.Table_1', database: 'AppData', warnings: ['An object named Table_1 already exists in schema dbo.'] } })
    await designers.generateScript(id)
    expect(api.scriptObjectAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'createTable', design: expect.objectContaining({ name: 'Table_1' }) }))
    expect(state().prompt).toEqual({ kind: 'script', text: 'CREATE TABLE dbo.Table_1', warnings: ['An object named Table_1 already exists in schema dbo.'] })
    const saveCopy = vi.spyOn(files, 'saveCopy').mockResolvedValue(undefined)
    await designers.answerScript(id, true)
    expect(saveCopy).toHaveBeenCalledWith('Table_1.sql', 'CREATE TABLE dbo.Table_1')
    expect(state().prompt).toBeUndefined()
  })
  it('keeps Save\'s Choose Name prompt owned when overlapping with Generate Change Script in either reply order', async () => {
    // Order 1: Generate Change Script starts, Save opens Choose Name, then the script reply arrives before Choose Name is answered.
    const first = designer()
    await settled()
    first.designers.setCell(first.id, 0, 'name', 'Id')
    let resolveScript1!: (value: ApiResult<ActionScriptResult>) => void
    first.api.scriptObjectAction.mockImplementationOnce(() => new Promise(resolve => { resolveScript1 = resolve }))
    const scripting1 = first.designers.generateScript(first.id)
    const saving1 = first.designers.save(first.id)
    expect(first.state().prompt?.kind).toBe('chooseName')
    expect(first.state().scripting).toBe(false)
    expect(first.api.cancelObjectActions).toHaveBeenCalledTimes(1)
    // Calling Generate Change Script while Choose Name is active does not replace the prompt.
    await first.designers.generateScript(first.id)
    expect(first.state().prompt?.kind).toBe('chooseName')
    resolveScript1({ ok: true, value: { text: 'CREATE TABLE dbo.Table_1', database: 'AppData', warnings: [] } })
    await scripting1
    expect(first.state().prompt?.kind).toBe('chooseName')
    first.designers.answerName(first.id, 'Orders')
    expect(await saving1).toBe(true)
    expect(first.api.executeObjectAction).toHaveBeenCalledTimes(1)
    expect(first.state().phase).toBe('saved')

    // Order 2: Choose Name is answered and createTable starts before the cancelled script reply settles.
    const second = designer()
    await settled()
    second.designers.setCell(second.id, 0, 'name', 'Id')
    let resolveScript2!: (value: ApiResult<ActionScriptResult>) => void
    second.api.scriptObjectAction.mockImplementationOnce(() => new Promise(resolve => { resolveScript2 = resolve }))
    const scripting2 = second.designers.generateScript(second.id)
    const saving2 = second.designers.save(second.id)
    expect(second.state().prompt?.kind).toBe('chooseName')
    second.designers.answerName(second.id, 'Invoices')
    expect(await saving2).toBe(true)
    resolveScript2({ ok: true, value: { text: 'CREATE TABLE dbo.Table_1', database: 'AppData', warnings: [] } })
    await scripting2
    expect(second.state().prompt).toBeUndefined()
    expect(second.state().phase).toBe('saved')

    // Order 3: a dropped script reply arriving after a newer Generate Change Script started never clears the newer request's scripting flag.
    const third = designer()
    await settled()
    third.designers.setCell(third.id, 0, 'name', 'Id')
    let resolveLate!: (value: ApiResult<ActionScriptResult>) => void
    let resolveFresh!: (value: ApiResult<ActionScriptResult>) => void
    third.api.scriptObjectAction
      .mockImplementationOnce(() => new Promise(resolve => { resolveLate = resolve }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveFresh = resolve }))
    const firstScript = third.designers.generateScript(third.id)
    const cancelledSave = third.designers.save(third.id)
    third.designers.answerName(third.id, undefined)
    expect(await cancelledSave).toBe(false)
    const freshScript = third.designers.generateScript(third.id)
    expect(third.state().scripting).toBe(true)
    resolveLate({ ok: true, value: { text: 'STALE', database: 'AppData', warnings: [] } })
    await firstScript
    expect(third.state().scripting).toBe(true)
    expect(third.state().prompt).toBeUndefined()
    resolveFresh({ ok: true, value: { text: 'FRESH', database: 'AppData', warnings: [] } })
    await freshScript
    expect(third.state().scripting).toBe(false)
    expect(third.state().prompt).toMatchObject({ kind: 'script', text: 'FRESH' })

    // Order 4: Save with nameChosen already true clears an open Change Script prompt, and a refused Save drops an in-flight script.
    const fourth = designer()
    await settled()
    fourth.designers.setCell(fourth.id, 0, 'name', 'Id')
    fourth.api.executeObjectAction.mockResolvedValueOnce({ ok: false, error: 'Temporary error' })
    const failedSave = fourth.designers.save(fourth.id)
    fourth.designers.answerName(fourth.id, 'NamedOnce')
    expect(await failedSave).toBe(false)
    expect(fourth.state().nameChosen).toBe(true)
    await fourth.designers.generateScript(fourth.id)
    expect(fourth.state().prompt?.kind).toBe('script')
    fourth.api.executeObjectAction.mockResolvedValueOnce({ ok: true, value: { elapsedMs: 1, steps: [], messages: [] } })
    expect(await fourth.designers.save(fourth.id)).toBe(true)
    expect(fourth.state().prompt).toBeUndefined()
  })
  it('resolves a pending Choose Name as Cancel when it closes or the service goes', async () => {
    const { designers, id } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    const saving = designers.save(id)
    designers.dispose()
    expect(await saving).toBe(false)
  })
  it('keeps a disconnected draft and refuses server-name-only reassociation', async () => {
    const fixture = designer(), { designers, id, api, recovery, targets, documents, connections, state, requests } = fixture
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    await recovery.flush()
    expect(api.writeRecovery).not.toHaveBeenCalled()
    // A designer has a connection but no SQL session: closing the window never reads one for it.
    expect(await fixture.queries.confirmSessions('exit', [id])).toEqual(new Map())
    expect(api.querySessionState).not.toHaveBeenCalledWith(id)
    connections.markLostBefore(2)
    connections.replace('c1', { ...connectionInfo('c3', 2), server: 'C1.EXAMPLE', login: 'another-account' }, connectionOptions)
    targets.retarget('c1', 'c3')
    expect(documents.get(id)?.connectionId).toBe('c1')
    expect(documents.get(id)?.name).toBe('c1.example.AppData - dbo.Table_1')
    expect(documents.get(id)?.dirty).toBe(true)
    expect(state().rows[0].name).toBe('Id')
    expect(await designers.save(id)).toBe(false)
    expect(state().error).toBe(designerStrings.disconnected)
    expect(requests()).toEqual([])
  })
  it('commits a cell being edited before Save or Generate Change Script reads the design', async () => {
    const { designers, id, state, api, requests } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    // The grid's editor holds "Extra" in the empty last row; Ctrl+S reaches the workbench before the field blurs.
    let pending: string | undefined = 'Extra'
    const registration = designers.registerEditor(id, () => { if (pending) designers.setCell(id, state().rows.length, 'name', pending); pending = undefined })
    api.executeObjectAction.mockResolvedValueOnce({ ok: true, value: { steps: [], messages: [], elapsedMs: 1, error: { code: 'NAME_IN_USE', message: 'An object named Taken already exists in schema dbo.', retryable: false } } })
    const saving = designers.save(id)
    designers.answerName(id, 'Taken')
    expect(await saving).toBe(false)
    // The retry save, with no Choose Name to blur the field, sends what is typed too.
    pending = 'More'
    designers.setTableProperty(id, 'tableName', 'Orders')
    expect(await designers.save(id)).toBe(true)
    expect(requests().map(request => request.action === 'createTable' ? request.design.columns.map(column => column.name) : [])).toEqual([['Id', 'Extra'], ['Id', 'Extra', 'More']])
    registration.dispose()
    // Generate Change Script commits it too.
    const other = designers.open(tables('c1'))
    await settled()
    pending = 'Only'
    const editor = designers.registerEditor(other, () => { if (pending) designers.setCell(other, 0, 'name', pending); pending = undefined })
    await designers.generateScript(other)
    expect(api.scriptObjectAction).toHaveBeenCalledWith(expect.objectContaining({ design: expect.objectContaining({ columns: [expect.objectContaining({ name: 'Only' })] }) }))
    editor.dispose()
  })
  it('refuses column names only trailing spaces tell apart, and a temporary table\'s name', async () => {
    const { designers, id, state, requests } = designer()
    await settled()
    // Even in AppData's case-insensitive catalog, Id and ID are the backend preflight's to refuse (Czech_100_CI_AS tells
    // ch from cH): the designer flags only trailing spaces, which no collation counts.
    designers.setCell(id, 0, 'name', 'Id')
    designers.setCell(id, 1, 'name', 'ID')
    expect(TableDesignerService.design(state()).problems.filter(problem => problem.property === 'name')).toEqual([])
    designers.setCell(id, 1, 'name', 'Id  ')
    expect(await designers.save(id)).toBe(false)
    expect(state()).toMatchObject({ error: 'The column name Id   is used twice.', current: { row: 1, column: 'name' } })
    designers.setCell(id, 1, 'name', 'Name')
    const saving = designers.save(id)
    designers.answerName(id, '##Orders')
    expect(state().prompt).toMatchObject({ kind: 'chooseName', error: tempTableMessage })
    designers.answerName(id, '#Orders')
    expect(state().prompt).toMatchObject({ kind: 'chooseName', error: tempTableMessage })
    designers.answerName(id, undefined)
    expect(await saving).toBe(false)
    // Properties' Name refuses it at Save too, showing Properties.
    designers.setTableProperty(id, 'tableName', '#Orders')
    expect(await designers.save(id)).toBe(false)
    expect(state()).toMatchObject({ error: tempTableMessage, propertiesVisible: true })
    expect(state().prompt).toBeUndefined()
    expect(requests()).toEqual([])
  })
  it('classifies a press on a row selector as the results grid does on each platform', () => {
    const press = (button: number, keys: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean } = {}) => ({ button, ctrlKey: false, metaKey: false, shiftKey: false, ...keys })
    // macOS: Control+click opens the menu, which keeps a selected row's selection; ⌘ adds a row.
    expect(selectorPress(press(0, { ctrlKey: true }), 'darwin', true)).toBeUndefined()
    expect(selectorPress(press(0, { ctrlKey: true }), 'darwin', false)).toBe('single')
    expect(selectorPress(press(0, { metaKey: true }), 'darwin', true)).toBe('toggle')
    expect(selectorPress(press(2), 'darwin', true)).toBeUndefined()
    // Windows and Linux: Ctrl adds; the Windows key does nothing special.
    expect(selectorPress(press(0, { ctrlKey: true }), 'win32', true)).toBe('toggle')
    expect(selectorPress(press(0, { metaKey: true }), 'linux', false)).toBe('single')
    expect(selectorPress(press(0, { shiftKey: true }), 'win32', false)).toBe('range')
    expect(selectorPress(press(2), 'win32', true)).toBeUndefined()
    expect(selectorPress(press(2), 'win32', false)).toBe('single')
    expect(selectorPress(press(1), 'win32', false)).toBeUndefined()
  })
  it('classifies a press on a grid cell so secondary click keeps a selected row and primary click always moves', () => {
    const press = (button: number, ctrlKey = false) => ({ button, ctrlKey })
    expect(cellPress(press(0), 'win32', true)).toBe('move')
    expect(cellPress(press(0), 'win32', false)).toBe('move')
    expect(cellPress(press(0, true), 'win32', true)).toBe('move')
    expect(cellPress(press(0, true), 'linux', true)).toBe('move')
    expect(cellPress(press(2), 'win32', true)).toBe('moveKeepingSelection')
    expect(cellPress(press(2), 'win32', false)).toBe('move')
    expect(cellPress(press(1), 'win32', false)).toBeUndefined()
    // macOS: Control+click is a secondary click, keeping selection on a selected row and moving on an unselected one.
    expect(cellPress(press(0, true), 'darwin', true)).toBe('moveKeepingSelection')
    expect(cellPress(press(0, true), 'darwin', false)).toBe('move')
    expect(cellPress(press(2), 'darwin', true)).toBe('moveKeepingSelection')
    expect(cellPress(press(2), 'darwin', false)).toBe('move')
    expect(cellPress(press(0), 'darwin', true)).toBe('move')
  })
  it('turns the text-only commands off while a designer is active, and the editor keys with them', async () => {
    const { context, designers, id, commands } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    const keys = context.getState()
    expect(keys).toMatchObject({ activeDocumentIsDesigner: true, activeDocumentIsText: false, activeDocumentIsQuery: false, designerEditable: true, designerRowSelected: true, hasActiveDocument: true })
    for (const id of ['edit.find', 'edit.replace', 'edit.findNext', 'edit.goToLine', 'edit.toggleBookmark', 'edit.makeUppercase', 'editor.toggleOvertype', 'window.switchPane', 'file.saveAs', 'query.execute'] as const) {
      expect(evaluateWhen(compileWhen(commandDescriptor(id).precondition ?? 'true'), keys), id).toBe(false)
    }
    // Every key bound to the editor (editorFocus, editorTextFocus, or the editor panel) is off or inert in a focused designer.
    const focused = contextRecord('win32', { ...keys, activePanel: 'editor', designerFocus: true, editorFocus: false, editorTextFocus: false })
    const editorBound = commandIds.filter(command => (commandDescriptor(command).keybindings ?? []).some(binding => /editorFocus|editorTextFocus|activePanel == 'editor'/.test(binding.when ?? '')))
    expect(editorBound.length).toBeGreaterThan(3)
    for (const command of editorBound) {
      const descriptor = commandDescriptor(command)
      const live = descriptor.keybindings!.filter(binding => /editorFocus|editorTextFocus|activePanel == 'editor'/.test(binding.when ?? '')).some(binding => evaluateWhen(compileWhen(binding.when!), focused))
      expect(live && evaluateWhen(compileWhen(descriptor.precondition ?? 'true'), focused), command).toBe(false)
    }
    // The Query menu acts on the active query, its keys (Ctrl+U) included: a designer is connected but is not one.
    const queryCommands = commandIds.filter(command => commandDescriptor(command).category === 'Query' && !command.startsWith('output.'))
    expect(queryCommands).toEqual(expect.arrayContaining(['query.changeDatabase', 'query.disconnect', 'query.disconnectAll', 'query.changeConnection', 'query.execute']))
    for (const command of queryCommands) expect(evaluateWhen(compileWhen(commandDescriptor(command).precondition ?? 'true'), focused), command).toBe(false)
    // Output actions validate their addressed result/source in their handlers, including from another panel's menu.
    for (const command of ['output.closeResults', 'output.revealError'] as const) expect(commands.isEnabled(command), command).toBe(false)
  })
  it('leaves a designer out of Disconnect All Queries: it has no session to close and keeps its server', async () => {
    const { designers, id, documents, targets, api, context } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    expect(context.getState().anyDocumentConnected).toBe(false)
    const query = documents.newQuery('SELECT 1', 'Query.sql', 'c1', 'master')
    expect(context.getState().anyDocumentConnected).toBe(true)
    await targets.disconnectAll()
    expect(api.closeQuerySession.mock.calls).toEqual([[query.id]])
    expect(documents.get(id)?.connectionId).toBe('c1')
    expect(documents.get(query.id)?.connectionId).toBeUndefined()
  })
  it('keeps Edit › Undo and Redo away from the hidden query editor while a designer is active', async () => {
    const { id, documents, commands } = designer()
    await settled()
    const editor = new FocusableEditor()
    const binding = documents.bindEditor(editor.asEditor())
    cleanups.push(() => binding.dispose())
    expect(documents.getSnapshot().activeId).toBe(id)
    const doc = fakeDocument(), grid = new FakeElement(doc, 'div', { className: 'designer-grid', attributes: { role: 'grid' } })
    grid.focus()
    vi.stubGlobal('document', Object.assign(doc, { execCommand: vi.fn(), querySelector: () => null }))
    vi.stubGlobal('HTMLElement', FakeElement)
    cleanups.push(() => vi.unstubAllGlobals())
    expect(await commands.execute('edit.undo', undefined, 'menu')).toBe(true)
    expect(await commands.execute('edit.redo', undefined, 'keybinding')).toBe(true)
    expect([editor.focus.mock.calls.length, editor.trigger.mock.calls.length]).toEqual([0, 0])
    expect(doc.activeElement).toBe(grid)
  })
  it('reconciles the live Tables folder resolved on the current connection after a reconnect', async () => {
    const { designers, id, documents, explorer, reconcile } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    // Simulate a reconnect moving the document to a new connection whose Tables folder has a new node id (42 instead of stale 5).
    const folderNode = vi.spyOn(explorer, 'folderNode').mockImplementation((connectionId, owner, folder) =>
      connectionId === 'c1' && owner.kind === 'database' && owner.name === 'AppData' && folder === 'tables' ? 42 : undefined
    )
    const saving = designers.save(id)
    designers.answerName(id, 'Orders')
    expect(await saving).toBe(true)
    expect(folderNode).toHaveBeenCalledWith('c1', { kind: 'database', name: 'AppData' }, 'tables')
    expect(reconcile).toHaveBeenCalledWith(42, { select: { type: 'object', object: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' } } })
    expect(documents.get(id)?.dirty).toBe(false)
  })
  it('persists dirty drafts for hot exit and AutoRecover, reopens disconnected, and refreshes metadata on target reconnect', async () => {
    const targetId = '00000000-0000-4000-8000-000000000077'
    const handle1 = '00000000-0000-4000-8000-000000000101'
    const handle2 = '00000000-0000-4000-8000-000000000102'
    const auth: ConnectionAuthentication = { principal: { provider: 'sqlserver', authentication: 'sql', id: 'sa' } }
    const f1 = workbenchFixture()
    cleanups.push(() => f1.dispose())
    f1.api.describeObject.mockImplementation(async params => ({ ok: true, value: params.dialog === 'tableDesigner' ? { tableDesigner: { ...model, database: params.target.name ?? '' }, elapsedMs: 1 } : { elapsedMs: 1 } }))
    const attempt1 = f1.connections.beginConnect(connectionOptions, 1, targetId)!
    expect(f1.connections.accept(connectionInfo(handle1, 1), connectionOptions, targetId, auth, attempt1).status).toBe('accepted')

    const id = f1.designers.open(tables(handle1))
    await settled()
    // Clean designer is not kept.
    expect(f1.documents.keepCustom(id)).toBeUndefined()

    // Edit columns, primary key, identity, schema and table name.
    f1.designers.setCell(id, 0, 'name', 'OrderId')
    f1.designers.setCell(id, 0, 'type', 'int')
    f1.designers.setColumnProperty(id, 0, 'isIdentity', 'Yes')
    f1.designers.setColumnProperty(id, 0, 'identitySeed', '10')
    f1.designers.setColumnProperty(id, 0, 'identityIncrement', '5')
    f1.designers.select(id, 0)
    f1.designers.setPrimaryKey(id)
    f1.designers.setCell(id, 1, 'name', 'Total')
    f1.designers.setCell(id, 1, 'type', 'decimal(18, 2)')
    f1.designers.setTableProperty(id, 'tableName', 'Orders')
    f1.designers.setTableProperty(id, 'schema', 'sales')

    const keptJson = f1.documents.keepCustom(id)
    expect(keptJson).toBeDefined()
    const decoded = decodeKeptDesignerState(keptJson!)!
    expect(decoded).toMatchObject({
      version: 1, kind: 'tableDesigner', database: 'AppData', schema: 'sales', name: 'Orders',
      primaryKey: [0],
      rows: [
        { name: 'OrderId', typeText: 'int', allowNulls: false, identity: { seed: '10', increment: '5' } },
        { name: 'Total', typeText: 'decimal(18, 2)', allowNulls: true }
      ]
    })

    // Passes both main's sessionWriteSchema and recoveryWriteSchema.
    const workspace = f1.connectionTargets.exportWorkspace()
    const session = keptSession(f1.documents, cid => f1.connections.get(cid)?.server, {
      connectionTargets: f1.connectionTargets, recoveryId: tab => f1.recovery.sessionId(tab)
    })
    const recoveryId = session.session.documents.find(doc => doc.kind === 'tableDesigner')!.recoveryId!
    expect(recoveryId).toBeTruthy()
    expect(session.kept.has(id)).toBe(true)
    expect(sessionWriteSchema.safeParse(session.session).success).toBe(true)
    expect(recoveryWriteSchema.safeParse({
      id: '00000000-0000-4000-8000-000000000999', name: f1.documents.get(id)!.name, kind: 'tableDesigner',
      eol: 'lf', targetId, database: 'AppData', text: keptJson!
    }).success).toBe(true)

    // AutoRecover flush writes the dirty designer draft.
    await f1.recovery.flush()
    expect(f1.api.writeRecovery).toHaveBeenCalledWith(expect.objectContaining({
      id: recoveryId, kind: 'tableDesigner', targetId, database: 'AppData', text: keptJson
    }))

    // Restore into a fresh workbench: opens disconnected, editable locally, dirty, with restore notice.
    const f2 = workbenchFixture()
    cleanups.push(() => f2.dispose())
    f2.api.describeObject.mockImplementation(async params => ({ ok: true, value: params.dialog === 'tableDesigner' ? { tableDesigner: { ...model, schemas: ['dbo', 'sales', 'archive'], database: params.target.name ?? '' }, elapsedMs: 1 } : { elapsedMs: 1 } }))
    const takeSession = vi.fn(async (): Promise<{ ok: true; value: RestoredSession }> => ({
      ok: true,
      value: {
        documents: session.session.documents.map(doc => ({ ...doc, text: doc.text ?? '', recoveryState: 'pending' as const })),
        activeIndex: session.session.activeIndex,
        workspace,
        problems: []
      }
    }))
    const opened = await restoreSession({
      api: { hotExit: true, takeSession, finishSessionRestore: vi.fn(async () => ({ ok: true as const, value: undefined })) },
      documents: f2.documents, files: f2.files, connectionTargets: f2.connectionTargets,
      resumeRecovery: (tab, copy, status) => f2.recovery.resumeSession(tab, copy, status)
    })
    expect(opened).toBe(1)
    const restoredDoc = f2.documents.getSnapshot().documents[0]!
    expect(restoredDoc).toMatchObject({ kind: 'tableDesigner', dirty: true, targetId, database: 'AppData' })
    expect(restoredDoc.connectionId).toBeUndefined()
    const restoredState = f2.designers.get(restoredDoc.id)!
    expect(restoredState).toMatchObject({
      phase: 'ready', dirty: true, restored: true, name: 'Orders', schema: 'sales', database: 'AppData',
      notice: keptDesignerText.restored(decoded.server)
    })
    expect(restoredState.rows).toMatchObject([
      { name: 'OrderId', typeText: 'int', allowNulls: false, identity: { seed: '10', increment: '5' } },
      { name: 'Total', typeText: 'decimal(18, 2)', allowNulls: true }
    ])
    expect(restoredState.primaryKey).toEqual([restoredState.rows[0]!.key])
    // A newer crash copy is not overwritten by the earlier session's timer. Replace
    // the model in place, including the mounted editor, instead of adding another tab.
    f2.documents.setPinned(restoredDoc.id, true)
    f2.api.recoveryState.offered = [{ id: recoveryId, name: restoredDoc.name, kind: 'tableDesigner',
      savedAt: '2026-11-22T10:00:00.000Z', characters: keptJson!.length }]
    f2.api.texts.set(recoveryId, { text: keptJson!.replace('OrderId', 'InvoiceId'), eol: 'lf', targetId })
    await f2.recovery.flush()
    expect(f2.api.writeRecovery).not.toHaveBeenCalled()
    await f2.recovery.recover([recoveryId])
    expect(f2.documents.getSnapshot().documents).toHaveLength(1)
    expect(f2.documents.get(restoredDoc.id)).toMatchObject({ pinned: true, targetId, dirty: true, draftGeneration: 1 })
    expect(f2.designers.get(restoredDoc.id)?.rows[0].name).toBe('InvoiceId')
    expect(f2.recovery.copyId(restoredDoc.id)).toBe(recoveryId)
    f2.designers.setCell(restoredDoc.id, 0, 'name', 'OrderId')
    expect(f2.designers.canEdit(restoredDoc.id)).toBe(true)
    expect(f2.designers.canSubmit(restoredDoc.id)).toBe(false)
    expect(f2.designers.attachesOnReconnect(restoredDoc.id)).toBe(true)
    // Local edit commands stay enabled while disconnected; Generate Change Script stays disabled until reconnect.
    f2.api.push({ status: 'ready', generation: 1, pid: 1, runtime: '.NET 11', platform: 'win32' })
    f2.designers.select(restoredDoc.id, 0)
    expect(f2.commands.isEnabled('tableDesigner.removePrimaryKey')).toBe(true)
    expect(f2.commands.isEnabled('tableDesigner.insertColumn')).toBe(true)
    expect(f2.commands.isEnabled('tableDesigner.deleteColumn')).toBe(true)
    expect(f2.commands.isEnabled('tableDesigner.generateChangeScript')).toBe(false)
    f2.designers.select(restoredDoc.id, 1)
    expect(f2.commands.isEnabled('tableDesigner.setPrimaryKey')).toBe(true)

    // Reconnecting the same target reattaches the restored designer and refreshes its database model while keeping user edits.
    f2.designers.setTableProperty(restoredDoc.id, 'tableName', '')
    const attempt2 = f2.connections.beginConnect(connectionOptions, 1, targetId)!
    expect(f2.connections.accept(connectionInfo(handle2, 1), connectionOptions, targetId, auth, attempt2).status).toBe('accepted')
    const oldRead = deferred<ApiResult<{ tableDesigner: TableDesignerModel; elapsedMs: number }>>()
    f2.api.describeObject.mockReturnValueOnce(oldRead.promise)
    f2.targets.attachTarget(targetId, handle2, false)
    await settled()
    expect(f2.api.describeObject.mock.calls.at(-1)?.[0].target.name).toBe('AppData')
    f2.designers.databaseRenamed(new Set([handle2]), 'AppData', 'Renamed')
    await settled()
    oldRead.resolve({ ok: true, value: { tableDesigner: model, elapsedMs: 1 } })
    await settled()
    expect(f2.designers.get(restoredDoc.id)?.model?.database).toBe('Renamed')
    expect(f2.documents.get(restoredDoc.id)?.connectionId).toBe(handle2)
    expect(f2.designers.canSubmit(restoredDoc.id)).toBe(true)
    expect(f2.commands.isEnabled('tableDesigner.generateChangeScript')).toBe(true)
    expect(f2.designers.get(restoredDoc.id)?.model?.schemas).toContain('archive')
    expect(f2.designers.get(restoredDoc.id)?.rows).toHaveLength(2)
    expect(f2.designers.get(restoredDoc.id)?.notice).toBeUndefined()
    expect(f2.notifications.getSnapshot().visible).toMatchObject([{ severity: 'info', message: keptDesignerText.reconnected('an unnamed table in sales') }])
    expect(f2.designers.get(restoredDoc.id)?.restored).toBeUndefined()

    // WIP drafts with inline validation errors (over-128-char column name, invalid data type) still persist and restore cleanly.
    const overlongName = 'Col_' + 'x'.repeat(160)
    f2.designers.setCell(restoredDoc.id, 1, 'name', overlongName)
    f2.designers.setCell(restoredDoc.id, 1, 'type', 'not_a_real_type(999)', true)
    const wipKept = f2.documents.keepCustom(restoredDoc.id)
    expect(wipKept).toBeDefined()
    const wipReopened = f2.designers.reopenKept({ name: 'wip', state: wipKept!, targetId })
    const wipState = f2.designers.get(wipReopened.id)!
    expect(wipState.rows[1]?.name).toBe(overlongName)
    expect(wipState.rows[1]?.typeText).toBe('not_a_real_type(999)')
    expect(wipState.rows[1]?.typeError).toBeTruthy()

    // Corrupt kept state throws cleanly on reopenKept.
    expect(() => f2.designers.reopenKept({ name: 'bad', state: '{"version":1,"kind":"tableDesigner","rows":"nope"}', targetId })).toThrow(/not a table design/)
  })
  it('commits an active cell editor before insertColumn, deleteColumns, setPrimaryKey and removePrimaryKey (H6b)', async () => {
    const { designers, id, state } = designer()
    await settled()
    designers.setCell(id, 0, 'name', 'Id')
    designers.setCell(id, 1, 'name', 'Name')
    let pending: { rowKey: number; value: string } | undefined
    const reg = designers.registerEditor(id, () => {
      if (!pending) return
      const cur = pending
      pending = undefined
      const idx = state().rows.findIndex(r => r.key === cur.rowKey)
      if (idx >= 0) designers.setCell(id, idx, 'name', cur.value)
    })
    cleanups.push(() => reg.dispose())

    // insertColumn commits uncommitted edit to row 1 before inserting above it.
    designers.setCurrent(id, 1, 'name')
    pending = { rowKey: state().rows[1].key, value: 'Title' }
    designers.insertColumn(id)
    expect(pending).toBeUndefined()
    expect(state().rows.map(r => r.name)).toEqual(['Id', '', 'Title'])

    // setPrimaryKey commits uncommitted edit to newly inserted row before setting PK.
    pending = { rowKey: state().rows[1].key, value: 'Code' }
    designers.setPrimaryKey(id)
    expect(pending).toBeUndefined()
    expect(state().rows[1].name).toBe('Code')
    expect(state().primaryKey).toEqual([state().rows[1].key])

    // removePrimaryKey commits uncommitted edit before clearing PK.
    pending = { rowKey: state().rows[1].key, value: 'Sku' }
    designers.removePrimaryKey(id)
    expect(pending).toBeUndefined()
    expect(state().rows[1].name).toBe('Sku')
    expect(state().primaryKey).toEqual([])

    // deleteColumns commits before deleting so blur cannot write into an adjacent row.
    pending = { rowKey: state().rows[1].key, value: 'Doomed' }
    designers.select(id, 1)
    designers.deleteColumns(id)
    expect(pending).toBeUndefined()
    expect(state().rows.map(r => r.name)).toEqual(['Id', 'Title'])
  })
  it('does not publish designer context when moving current cell within rows that keep the same context keys (P12)', async () => {
    const { designers, id } = designer()
    await settled()
    for (let i = 0; i < 5; i++) designers.setCell(id, i, 'name', `Col${i}`)
    designers.setCurrent(id, 0, 'name')
    let publishes = 0
    const unsub = designers.context.subscribe(() => { publishes++ })
    cleanups.push(unsub)
    designers.setCurrent(id, 1, 'name')
    designers.setCurrent(id, 1, 'type')
    designers.setCurrent(id, 2, 'type')
    designers.setCurrent(id, 3, 'nulls')
    expect(publishes).toBe(0)
    // Moving to the empty placeholder row flips rowSelected from true to false -> 1 publish.
    designers.setCurrent(id, 5, 'name')
    expect(publishes).toBe(1)
  })
  it('recovers a Table Designer draft after a crash when the server was added since last clean quit, refusing silent cross-login rebind and supporting explicit rebind', async () => {
    const oldTargetId = '00000000-0000-4000-8000-000000000201'
    const newTargetId = '00000000-0000-4000-8000-000000000202'
    const diffTargetId = '00000000-0000-4000-8000-000000000203'
    const handle1 = '00000000-0000-4000-8000-000000000211'
    const handle2 = '00000000-0000-4000-8000-000000000212'
    const handle3 = '00000000-0000-4000-8000-000000000213'

    const f1 = workbenchFixture()
    cleanups.push(() => f1.dispose())
    f1.api.describeObject.mockImplementation(async params => ({ ok: true, value: params.dialog === 'tableDesigner' ? { tableDesigner: { ...model, database: params.target.name ?? '' }, elapsedMs: 1 } : { elapsedMs: 1 } }))
    const attempt1 = f1.connections.beginConnect(connectionOptions, 1, oldTargetId)!
    expect(f1.connections.accept({ ...connectionInfo(handle1, 1), server: connectionOptions.server, login: 'sa' }, connectionOptions, oldTargetId, { principal: { provider: 'sqlserver', authentication: 'sql', id: 'sa' } }, attempt1).status).toBe('accepted')
    const openId = f1.designers.open(tables(handle1))
    await settled()
    f1.designers.setCell(openId, 0, 'name', 'CustomerId')
    f1.designers.setCell(openId, 0, 'type', 'int')
    await f1.recovery.flush()
    const written = f1.api.writeRecovery.mock.calls.map(([record]) => record).find(record => record.kind === 'tableDesigner')!
    expect(written.targetId).toBe(oldTargetId)
    expect(written.target).toMatchObject({
      options: { server: connectionOptions.server, authentication: 'sql', username: connectionOptions.username },
      expectedPrincipal: { provider: 'sqlserver', authentication: 'sql', id: 'sa' }
    })

    // 1. Exact target match on a fresh workspace without oldTargetId -> automatically attaches & refreshes metadata.
    const f2 = workbenchFixture()
    cleanups.push(() => f2.dispose())
    f2.api.describeObject.mockImplementation(async params => ({ ok: true, value: params.dialog === 'tableDesigner' ? { tableDesigner: { ...model, schemas: ['dbo', 'sales', 'reporting'], database: params.target.name ?? '' }, elapsedMs: 1 } : { elapsedMs: 1 } }))
    f2.api.recoveryState.offered = [{ id: written.id, name: written.name, kind: 'tableDesigner', savedAt: '2026-11-22T10:00:00.000Z', characters: written.text.length, server: written.server }]
    f2.api.texts.set(written.id, { text: written.text, kind: 'tableDesigner', eol: 'lf', targetId: written.targetId, target: written.target })
    await f2.recovery.recover([written.id])
    const doc2 = f2.documents.getSnapshot().documents.find(doc => doc.kind === 'tableDesigner')!
    expect(f2.designers.canSubmit(doc2.id)).toBe(false)
    expect(f2.designers.get(doc2.id)?.restored).toBe(true)

    const attempt2 = f2.connections.beginConnect(connectionOptions, 1, newTargetId)!
    expect(f2.connections.accept({ ...connectionInfo(handle2, 1), server: connectionOptions.server, login: 'sa' }, connectionOptions, newTargetId, { principal: { provider: 'sqlserver', authentication: 'sql', id: 'sa' } }, attempt2).status).toBe('accepted')
    f2.targets.rememberConnection(handle2, newTargetId)
    f2.targets.attachTarget(newTargetId, handle2, true)
    await settled()
    expect(f2.designers.live(doc2.id)).toBe(true)
    expect(f2.designers.canSubmit(doc2.id)).toBe(true)
    expect(f2.designers.get(doc2.id)?.restored).toBeUndefined()
    expect(f2.designers.get(doc2.id)?.notice).toBeUndefined()
    expect(f2.designers.get(doc2.id)?.model?.schemas).toEqual(['dbo', 'sales', 'reporting'])
    expect(f2.designers.get(doc2.id)?.rows[0]?.name).toBe('CustomerId')

    // 2. Different login on the same server -> must NOT silently rebind; explicit rebind attaches and refreshes.
    const f3 = workbenchFixture()
    cleanups.push(() => f3.dispose())
    f3.api.describeObject.mockImplementation(async params => ({ ok: true, value: params.dialog === 'tableDesigner' ? { tableDesigner: { ...model, database: params.target.name ?? '' }, elapsedMs: 1 } : { elapsedMs: 1 } }))
    f3.api.recoveryState.offered = [{ id: written.id, name: written.name, kind: 'tableDesigner', savedAt: '2026-11-22T10:00:00.000Z', characters: written.text.length, server: written.server }]
    f3.api.texts.set(written.id, { text: written.text, kind: 'tableDesigner', eol: 'lf', targetId: written.targetId, target: written.target })
    await f3.recovery.recover([written.id])
    const doc3 = f3.documents.getSnapshot().documents.find(doc => doc.kind === 'tableDesigner')!
    const diffOptions = { ...connectionOptions, username: 'appuser' }
    const attempt3 = f3.connections.beginConnect(diffOptions, 1, diffTargetId)!
    expect(f3.connections.accept({ ...connectionInfo(handle3, 1), server: diffOptions.server, login: 'appuser' }, diffOptions, diffTargetId, { principal: { provider: 'sqlserver', authentication: 'sql', id: 'appuser' } }, attempt3).status).toBe('accepted')
    f3.targets.rememberConnection(handle3, diffTargetId)
    f3.targets.attachTarget(diffTargetId, handle3, true)
    await settled()
    expect(f3.designers.live(doc3.id)).toBe(false)
    expect(f3.designers.get(doc3.id)?.restored).toBe(true)

    expect(f3.targets.rebindKeptDocument(doc3.id, handle3)).toBe(true)
    await settled()
    expect(f3.designers.live(doc3.id)).toBe(true)
    expect(f3.designers.canSubmit(doc3.id)).toBe(true)
    expect(f3.designers.get(doc3.id)?.restored).toBeUndefined()
    expect(f3.designers.get(doc3.id)?.rows[0]?.name).toBe('CustomerId')
  })
  it('clears row selection in setCurrent (also on the already-current cell) so Delete Column and Set Primary Key act on the current row (UI-005)', async () => {
    const { designers, commands, id, state, api } = designer()
    await settled()
    for (const name of ['OrderId', 'CustomerName', 'Notes']) designers.setCell(id, state().rows.length, 'name', name)

    // Select row 0, set current to row 2, delete: row 2 (Notes) is gone, not row 0.
    designers.select(id, 0)
    expect(state().selected).toEqual([state().rows[0].key])
    designers.setCurrent(id, 2, 'name')
    expect(state().selected).toEqual([])
    expect(state().anchor).toBeUndefined()
    expect(state().current).toEqual({ row: 2, column: 'name' })
    designers.deleteColumns(id)
    expect(state().rows.map(row => row.name)).toEqual(['OrderId', 'CustomerName'])

    // Re-add Notes, make OrderId primary key, select row 0, then move to row 2: Set Primary Key targets row 2, and context flips from Remove to Set.
    designers.setCell(id, 2, 'name', 'Notes')
    designers.select(id, 0)
    designers.setPrimaryKey(id)
    expect(commands.isEnabled('tableDesigner.removePrimaryKey')).toBe(true)
    designers.setCurrent(id, 2, 'name')
    expect(commands.isEnabled('tableDesigner.removePrimaryKey')).toBe(false)
    expect(commands.isEnabled('tableDesigner.setPrimaryKey')).toBe(true)
    designers.setPrimaryKey(id)
    expect(state().primaryKey).toEqual([state().rows[2].key])

    // Calling setCurrent on the cell that is already current still clears selection and anchor.
    designers.select(id, 0)
    expect(state().current).toEqual({ row: 0, column: 'name' })
    expect(state().selected).toEqual([state().rows[0].key])
    expect(state().anchor).toBe(state().rows[0].key)
    designers.setCurrent(id, 0, 'name')
    expect(state().selected).toEqual([])
    expect(state().anchor).toBeUndefined()
    // Shift-clicking row 2 afterwards does not resurrect row 0 as anchor, and sets row 2 as the new anchor for later range clicks.
    designers.select(id, 2, 'range')
    expect(state().selected).toEqual([state().rows[2].key])
    expect(state().anchor).toBe(state().rows[2].key)
    designers.select(id, 0, 'range')
    expect(state().selected).toEqual(state().rows.map(row => row.key))

    // Moving to the empty placeholder row clears selection and disables row commands.
    designers.setCurrent(id, 3, 'name')
    expect(state().selected).toEqual([])
    expect(commands.isEnabled('tableDesigner.deleteColumn')).toBe(false)
    designers.deleteColumns(id)
    expect(state().rows.map(row => row.name)).toEqual(['OrderId', 'CustomerName', 'Notes'])

    // Refusing Save on a problem column clears stale selection when jumping to that column.
    designers.setCell(id, 2, 'type', 'bogus_type')
    designers.select(id, 0)
    expect(await designers.save(id)).toBe(false)
    expect(state().current).toEqual({ row: 2, column: 'type' })
    expect(state().selected).toEqual([])
    expect(state().anchor).toBeUndefined()

    // Preflight column error from the backend also clears stale selection when jumping to that column.
    designers.setCell(id, 2, 'type', 'int')
    designers.select(id, 0)
    api.executeObjectAction.mockResolvedValueOnce({ ok: true, value: { steps: [], messages: [], elapsedMs: 1, error: { code: 'NAME_IN_USE', message: 'The column name Notes is used twice.', retryable: false, column: 2 } } })
    const saving = designers.save(id)
    designers.answerName(id, 'Orders')
    expect(await saving).toBe(false)
    expect(state().current).toEqual({ row: 2, column: 'name' })
    expect(state().selected).toEqual([])
    expect(state().anchor).toBeUndefined()
  })
  it('starts a new range after the empty row, Delete Column or Save ended the selection (UI-005)', async () => {
    const { designers, id, state } = designer()
    await settled()
    for (const name of ['OrderId', 'CustomerName', 'Notes', 'Total']) { designers.setCell(id, state().rows.length, 'name', name); designers.setCell(id, state().rows.length - 1, 'type', 'int') }
    const names = () => state().rows.filter(row => state().selected.includes(row.key)).map(row => row.name)

    // A click on the empty row's selector.
    designers.select(id, 0)
    designers.select(id, state().rows.length)
    designers.select(id, 2, 'range')
    expect(names()).toEqual(['Notes'])

    // Delete Column, when the last row toggled is one that stays.
    designers.select(id, 0)
    designers.select(id, 3, 'toggle')
    designers.select(id, 3, 'toggle')
    designers.deleteColumns(id)
    expect(state().rows.map(row => row.name)).toEqual(['CustomerName', 'Notes', 'Total'])
    designers.select(id, 0, 'range')
    expect(names()).toEqual(['CustomerName'])

    // A successful Save.
    const saving = designers.save(id)
    designers.answerName(id, 'Orders')
    expect(await saving).toBe(true)
    expect(names()).toEqual([])
    designers.select(id, 2, 'range')
    expect(names()).toEqual(['Total'])
  })
})

describe('New › Table…', () => {
  it('runs only on a Tables folder of a database on a live server', async () => {
    const commands = new CommandService()
    const opened: ExplorerMenuNode[] = []
    const live = new Set(['c1'])
    const contribution = designerContribution({
      commands, explorer: { menuNode: () => undefined, getSnapshot: () => ({ selected: undefined }) } as never,
      designers: { open: (node: ExplorerMenuNode) => { opened.push(node); return 'tab' }, get: () => undefined } as never,
      documents: { getSnapshot: () => ({ activeId: '' }), focusActive: () => {} } as never, connections: { isLive: (id: string) => live.has(id) } as never
    })
    cleanups.push(() => { contribution.dispose(); commands.dispose() })
    const views = { ...tables('c1'), folder: 'views', ref: { type: 'folder', owner: { kind: 'database', name: 'AppData' }, folder: 'views' } } as ExplorerMenuNode
    expect(commands.canRun('explorer.newTable', { target: { kind: 'explorer', node: tables('c1') } })).toBe(true)
    expect(commands.canRun('explorer.newTable', { target: { kind: 'explorer', node: views } })).toBe(false)
    expect(commands.canRun('explorer.newTable', { target: { kind: 'explorer', node: tables('c2') } })).toBe(false)
    expect(commands.canRun('explorer.newTable', { target: { kind: 'explorer', node: { ...tables('c1'), lost: true } } })).toBe(false)
    expect(commands.canRun('explorer.newTable')).toBe(false)
    await commands.run('explorer.newTable', { target: { kind: 'explorer', node: tables('c1') } })
    expect(opened.map(node => node.id)).toEqual([5])
  })
})
