// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { actionLimits } from '../src/shared/actions/catalog'
import {
  changedFrom, defaultFileName, fileNameProblem, filegroupChanges, newDatabaseBaseline, newDatabaseProblems, newDatabaseStatements, sanitiseFileName, type NewDatabaseDesign, type NewDatabaseFacts,
  type NewDatabaseModel
} from '../src/shared/actions/new-database'
import { actionRequestSchema, type ActionDescribeResult, type ActionExecuteResult, type ActionRequest, type ActionScriptResult } from '../src/shared/actions/schema'
import type { ApiResult } from '../src/shared/contracts'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { setScriptOpen } from '../src/renderer/src/kit/document-frame'
import type { ExplorerMenuNode } from '../src/renderer/src/menus/targets'
import NewDatabase from '../src/renderer/src/new-database/NewDatabase'
import { filegroupsFor, fileTypesFor, newDatabaseDesign, newDatabaseKey, newDatabaseMessages, newDatabaseShownProblems, newDatabaseStateProblems, previewDelayMs } from '../src/renderer/src/new-database/NewDatabaseService'
import { databaseModel } from './fixtures/database-properties'
import { deferred } from './fixtures/documents'
import { expectStopped } from './fixtures/stopped'
import { connectionInfo, manualTimers, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })
const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }

const windows: NewDatabaseFacts = { level: 16, separator: '\\', linux: false, filestreamLevel: 0, containedAuthentication: false }
const linux: NewDatabaseFacts = { ...windows, separator: '/', linux: true }
/** The design New Database starts with for Sales on a Windows server. */
const design = (patch: Partial<NewDatabaseDesign> = {}): NewDatabaseDesign => ({
  files: [
    { name: 'Sales', type: 'rows', filegroup: 'PRIMARY', sizeMb: 8, growth: { enabled: true, unit: 'mb', by: 64 }, path: 'C:\\Data', fileName: 'Sales.mdf' },
    { name: 'Sales_log', type: 'log', sizeMb: 8, growth: { enabled: true, unit: 'mb', by: 64 }, path: 'C:\\Data', fileName: 'Sales_log.ldf' }
  ],
  filegroups: [{ name: 'PRIMARY', type: 'rows', isDefault: true }], containment: 'NONE', options: {}, scoped: {}, ...patch
})
const messages = (name: string, value: NewDatabaseDesign, facts?: NewDatabaseFacts) => newDatabaseProblems(name, value, facts).map(problem => problem.message)

describe('New Database without the DOM', () => {
  it('names files as SSMS does, made safe for the server\'s platform (critic A23)', () => {
    expect(defaultFileName('Sales', 'rows', true, '\\')).toBe('Sales.mdf')
    expect(defaultFileName('Sales2', 'rows', false, '\\')).toBe('Sales2.ndf')
    expect(defaultFileName('Sales_log', 'log', false, '/')).toBe('Sales_log.ldf')
    expect(defaultFileName('Stream', 'filestream', false, '\\')).toBe('Stream')
    // Windows refuses \ / : * ? " < > |, trailing dots and spaces, and device names; Linux / and \ (SQL Server on Linux reads
    // it as a separator, so a\b would land in a folder a), * ? " < > | and what ServerPath refuses.
    expect(sanitiseFileName('a\\b/c:d*e?"<>|', '\\')).toBe('a_b_c_d_e_____')
    expect(sanitiseFileName('a\\b:c', '/')).toBe('a_b:c')
    expect(sanitiseFileName('a/b', '/')).toBe('a_b')
    expect(sanitiseFileName('name. ', '\\')).toBe('name__')
    expect(sanitiseFileName('CON', '\\')).toBe('_CON')
    expect(sanitiseFileName('con.txt', '\\')).toBe('_con.txt')
    expect(sanitiseFileName('CON', '/')).toBe('CON')
    expect(sanitiseFileName('..', '/')).toBe('_')
    expect(sanitiseFileName('a\u0001b\uD800', '\\')).toBe('a_b_')
    // The extension always fits; a long name is cut, never between the halves of a pair.
    const long = defaultFileName('x'.repeat(actionLimits.serverPath - 5) + '\u{1F600}', 'rows', true, '\\')
    expect(long.endsWith('.mdf')).toBe(true)
    expect(long.length).toBeLessThanOrEqual(actionLimits.serverPath)
    expect(/[\uD800-\uDBFF]\.mdf$/.test(long)).toBe(false)
    expect(fileNameProblem('a:b.mdf', '\\')).toMatch(/cannot contain/)
    expect(fileNameProblem('a:b.mdf', '/')).toBeUndefined()
    expect(fileNameProblem('a\\b.mdf', '/')).toMatch(/cannot contain/)
    expect(fileNameProblem('NUL', '\\')).toMatch(/device name/)
    expect(fileNameProblem('x.', '\\')).toMatch(/dot or a space/)
  })
  it('accepts the starting design and refuses what SQL Server or the document would', () => {
    expect(newDatabaseProblems('Sales', design(), windows)).toEqual([])
    expect(messages('', design())).toContain('Enter a database name.')
    expect(messages('tempdb', design())).toContain('tempdb is a system database\'s name.')
    expect(messages('Sales', design({ files: [design().files[0]] }))).toContain('A database needs a log file.')
    const twice = design({ files: [...design().files, { ...design().files[1], name: 'SALES_LOG' }] })
    expect(messages('Sales', twice)).toEqual(expect.arrayContaining(['Two files are named SALES_LOG.']))
    const samePath = design({ files: [...design().files, { ...design().files[1], name: 'other', fileName: 'sales_log.LDF' }] })
    expect(messages('Sales', samePath, windows)).toEqual(['Two files have the path C:\\Data\\sales_log.LDF.'])
    // A filegroup needs a file; Linux has no FILESTREAM; ledger needs 2022; Partial needs contained authentication.
    const empty = design({ filegroups: [...design().filegroups, { name: 'Archive', type: 'rows' }] })
    expect(messages('Sales', empty)).toEqual(['The filegroup Archive has no files. Add a file to it, or remove it.'])
    const stream = design({ files: [...design().files, { name: 'Stream', type: 'filestream', filegroup: 'FS', growth: { enabled: false }, path: '/var/opt', fileName: 'Stream' }], filegroups: [...design().filegroups, { name: 'FS', type: 'filestream' }] })
    expect(messages('Sales', stream, linux)).toContain('SQL Server on Linux has no FILESTREAM.')
    expect(messages('Sales', stream, windows)).toContain('FILESTREAM is not enabled on this server.')
    expect(messages('Sales', design({ ledger: true }), { ...windows, level: 15 })).toEqual(['A ledger database needs SQL Server 2022 or later.'])
    expect(messages('Sales', design({ containment: 'PARTIAL' }), windows)).toEqual(['Partial containment needs the server option contained database authentication.'])
    // Limits.
    const big = design({ files: [{ ...design().files[0], sizeMb: actionLimits.dataFileMb + 1 }, design().files[1]] })
    expect(messages('Sales', big)[0]).toMatch(/initial size is a whole number of MB from 1 to 16,777,215/)
    const log = design({ files: [design().files[0], { ...design().files[1], sizeMb: actionLimits.logFileMb + 1 }] })
    expect(messages('Sales', log)[0]).toMatch(/from 1 to 2,097,152/)
    const growth = design({ files: [{ ...design().files[0], growth: { enabled: true, unit: 'percent', by: 101 } }, design().files[1]] })
    expect(messages('Sales', growth)[0]).toMatch(/percent is a whole number from 1 to 100/)
    const max = design({ files: [{ ...design().files[0], growth: { enabled: true, unit: 'mb', by: 1, maxMb: 4 } }, design().files[1]] })
    expect(messages('Sales', max)[0]).toMatch(/maximum file size/)
    // SQL Server refuses a growth in MB larger than the maximum (5169); in percent it does not.
    const grows = (growth: NewDatabaseDesign['files'][number]['growth']) => design({ files: [{ ...design().files[0], growth }, design().files[1]] })
    expect(messages('Sales', grows({ enabled: true, unit: 'mb', by: 65, maxMb: 64 }))).toEqual(['The file Sales: File growth cannot be larger than the maximum file size.'])
    expect(messages('Sales', grows({ enabled: true, unit: 'mb', by: 64, maxMb: 64 }))).toEqual([])
    expect(messages('Sales', grows({ enabled: true, unit: 'percent', by: 100, maxMb: 64 }))).toEqual([])
  })
  it('orders the filegroup changes after CREATE and counts every statement', () => {
    const value = design({
      files: [...design().files, { ...design().files[0], name: 'a', filegroup: 'A', fileName: 'a.ndf' }, { ...design().files[0], name: 'b', filegroup: 'B', fileName: 'b.ndf' }],
      filegroups: [{ name: 'PRIMARY', type: 'rows' }, { name: 'A', type: 'rows', isDefault: true, autogrowAllFiles: true }, { name: 'B', type: 'rows', readOnly: true }],
      owner: 'AppUser', options: { recoveryModel: 'SIMPLE', autoCreateStatistics: 'true', autoCreateIncrementalStatistics: 'true' }, scoped: { maxDop: '4' }
    })
    expect(filegroupChanges(value)).toEqual([{ kind: 'autogrowAll', filegroup: 'A' }, { kind: 'default', filegroup: 'A' }, { kind: 'readOnly', filegroup: 'B' }])
    // CREATE, two option statements (incremental statistics shares one), a scoped one, three filegroup changes and the owner.
    expect(newDatabaseStatements(value)).toBe(1 + 2 + 1 + 3 + 1)
    expect(newDatabaseProblems('Sales', value, windows)).toEqual([])
  })
  it('starts from model\'s options and sends only what differs from them', () => {
    const model = databaseModel()
    const baseline = newDatabaseBaseline(model)
    expect(baseline.options).toMatchObject({ recoveryModel: 'FULL', autoClose: 'false' })
    // CREATE DATABASE writes collation and containment itself, and what cannot be set is never sent.
    expect(baseline.options).not.toHaveProperty('collation')
    expect(baseline.options).not.toHaveProperty('containmentType')
    expect(changedFrom(baseline.options, { ...baseline.options, recoveryModel: 'SIMPLE' })).toEqual({ recoveryModel: 'SIMPLE' })
    // CREATE DATABASE enables Service Broker whatever model says, so leaving it on sends nothing and turning it off is a change.
    const brokerOff = newDatabaseBaseline({ ...model, options: { ...model.options, brokerEnabled: 'false' } })
    expect(brokerOff.options.brokerEnabled).toBe('true')
    expect(changedFrom(brokerOff.options, brokerOff.options)).toEqual({})
    expect(changedFrom(brokerOff.options, { ...brokerOff.options, brokerEnabled: 'false' })).toEqual({ brokerEnabled: 'false' })
  })
  it('routes Enter and Escape as SSMS\'s dialog does, leaving the focused control its own keys (finding 6)', () => {
    const element = (tagName: string, inside: string[] = [], attributes: string[] = []) =>
      ({ tagName, closest: (selector: string) => selector.split(', ').some(item => inside.includes(item)) ? {} : null, hasAttribute: (name: string) => attributes.includes(name) })
    expect(newDatabaseKey('Enter', element('INPUT'))).toBe('ok')
    expect(newDatabaseKey('Escape', element('INPUT'))).toBe('cancel')
    expect(newDatabaseKey('Escape', element('INPUT', ['table']))).toBe('cancel')
    // A grid cell edits in place, a button presses itself, a drop-down opens, and a field with suggestions picks one.
    expect(newDatabaseKey('Enter', element('INPUT', ['table']))).toBeUndefined()
    expect(newDatabaseKey('Enter', element('BUTTON'))).toBeUndefined()
    expect(newDatabaseKey('Enter', element('SELECT'))).toBeUndefined()
    expect(newDatabaseKey('Enter', element('INPUT', [], ['list']))).toBeUndefined()
    // The Script drawer's editor keeps both.
    expect(newDatabaseKey('Enter', element('TEXTAREA', ['.monaco-editor']))).toBeUndefined()
    expect(newDatabaseKey('Escape', element('TEXTAREA', ['.monaco-editor']))).toBeUndefined()
    expect(newDatabaseKey('a', element('INPUT'))).toBeUndefined()
  })
  it('validates OK\'s request in main as the backend does', () => {
    const request = { action: 'createDatabase', connectionId: crypto.randomUUID(), requestId: crypto.randomUUID(), target: { kind: 'database', name: 'Sales' }, design: design() }
    expect(actionRequestSchema.safeParse(request).success).toBe(true)
    expect(actionRequestSchema.safeParse({ ...request, target: { kind: 'database', name: 'Sales', database: 'master' } }).success).toBe(false)
    expect(actionRequestSchema.safeParse({ ...request, design: { ...design(), filestream: true } }).success).toBe(false)
    expect(actionRequestSchema.safeParse({ ...request, target: { kind: 'database', name: 'model' } }).success).toBe(false)
    expect(actionRequestSchema.safeParse({ ...request, design: design({ options: { collation: 'Latin1_General_BIN2' } }) }).success).toBe(false)
    expect(actionRequestSchema.safeParse({ ...request, design: design({ files: Array.from({ length: actionLimits.newDatabaseFiles + 1 }, () => design().files[0]) }) }).success).toBe(false)
  })
})

const folderNode = (connectionId = 'c1', id = 3): ExplorerMenuNode => ({
  id, connectionId, ref: { type: 'folder', owner: { kind: 'server' }, folder: 'databases' }, kind: 'folder', folder: 'databases', label: 'Databases', lost: false, engine: 'box'
} as ExplorerMenuNode)
const newDatabaseModel = (patch: Partial<NewDatabaseModel> = {}): NewDatabaseModel => ({
  model: databaseModel(), dataPath: 'C:\\Data\\', logPath: 'C:\\Logs', serverCollation: 'Latin1_General_CI_AS', canCreate: true, masterLevel: 160, linux: false, ...patch
})
const created: ApiResult<ActionExecuteResult> = { ok: true, value: { steps: [{ status: 'done', title: 'Create the database' }], messages: [], elapsedMs: 1 } }

function opened(model = newDatabaseModel(), readFails = false) {
  const clock = manualTimers()
  const fixture = workbenchFixture({ timers: clock.timers })
  cleanups.push(() => fixture.dispose())
  fixture.connect(connectionInfo('c1'))
  fixture.api.describeObject.mockImplementation(async params => ({ ok: true, value: (params.dialog === 'newDatabase' ? { newDatabase: model, elapsedMs: 1 } : { elapsedMs: 1 }) as ActionDescribeResult }))
  fixture.api.scriptObjectAction.mockImplementation(async () => ({ ok: true, value: { text: 'CREATE DATABASE [Sales]', database: 'master', warnings: [] } as ActionScriptResult }))
  if (readFails) fixture.api.describeObject.mockResolvedValueOnce({ ok: false, error: 'The server could not be read.' })
  const reconcile = vi.spyOn(fixture.explorer, 'reconcile').mockImplementation(() => {})
  const begin = vi.spyOn(fixture.longRuns, 'begin')
  const { newDatabase, documents } = fixture
  const id = newDatabase.open(folderNode())
  const state = () => newDatabase.get(id)!
  const executes = () => fixture.api.executeObjectAction.mock.calls.map(([request]) => request as ActionRequest)
  return { ...fixture, newDatabase, documents, id, state, executes, clock, reconcile, begin }
}

/** The document drawn in the page, for what only real focus shows. */
function mount(fixture: ReturnType<typeof opened>): HTMLElement {
  const container = document.body.appendChild(document.createElement('div')), root = createRoot(container)
  act(() => { root.render(createElement(WorkbenchProvider, { workbench: { ...fixture, platform: 'win32' } as unknown as Workbench, children: createElement(NewDatabase, { documentId: fixture.id }) })) })
  cleanups.push(() => { act(() => { root.unmount() }); container.remove() })
  return container
}

describe('New Database as a document', () => {
  it('offers Script exactly while the database can be scripted, and says why not', async () => {
    const { newDatabase, id, state, connections } = opened()
    expect(newDatabase.scriptBlocked(id)).toBe(newDatabaseMessages.noScript)
    await settled()
    expect(state().name).toBe('')
    expect(newDatabase.scriptBlocked(id)).toBe(newDatabaseMessages.noScript)
    newDatabase.setName(id, 'x'.repeat(129))
    expect(newDatabase.scriptBlocked(id)).toMatch(/128/)
    newDatabase.setName(id, 'Sales')
    expect(newDatabase.scriptBlocked(id)).toBeUndefined()
    connections.markLostBefore(2)
    expect(newDatabase.scriptBlocked(id)).toBe(newDatabaseMessages.disconnected)
  })
  it('says what is wrong with an added row once its name is left or OK is pressed, at its own table', async () => {
    const fixture = opened(), { newDatabase, id, state } = fixture
    await settled()
    const page = mount(fixture)
    const shown = () => [...page.querySelectorAll('.property-field-error')].map(item => item.textContent)
    const marks = () => [...page.querySelectorAll<HTMLElement>('.document-nav [data-section]')].filter(item => item.querySelector('[data-icon="error"], .codicon-error')).map(item => item.dataset.section)
    const field = (label: string) => page.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
    const press = (label: string) => act(async () => { [...page.querySelectorAll('button')].find(item => (item.getAttribute('aria-label') ?? item.textContent) === label)!.click() })
    // The end of a name that does not fit shows, as of a path.
    expect([...page.querySelectorAll('input[aria-label^="Logical Name of"]')].map(input => input.classList.contains('end-input'))).toEqual([true, true])
    // The database's name is not an error either while another field is filled in first, but it is once it is left empty: OK
    // waits for it. The files that follow it say nothing of their own.
    act(() => newDatabase.setOwner(id, 'sa'))
    expect([shown(), newDatabase.canCreate(id)]).toEqual([[], false])
    const name = page.querySelector<HTMLInputElement>('[data-new-database-focus]')!, room = () => name.closest('.property-field')!.querySelector('.property-field-reserve')?.getAttribute('data-reserve')
    expect(room()).toBe('Enter a database name.')
    act(() => name.focus())
    act(() => name.blur())
    expect([shown(), marks(), room(), page.querySelectorAll('.new-database-problems').length]).toEqual([['Enter a database name.'], ['general'], undefined, 0])
    expect(name.getAttribute('aria-invalid')).toBe('true')
    // What is wrong with their other fields is said, name or not.
    const [data, log] = state().files
    act(() => { newDatabase.setFile(id, data.key, { sizeMb: 0 }); newDatabase.setFile(id, log.key, { path: 'relative' }) })
    expect(shown()).toEqual(['Enter a database name.', 'File 1: the initial size is a whole number of MB from 1 to 16,777,215.', expect.stringContaining('_log: Enter a full path')])
    expect([...page.querySelectorAll('table [aria-invalid="true"]')].map(item => item.getAttribute('aria-label'))).toEqual(['Initial Size (MB) of File 1', 'Path of _log'])
    act(() => { newDatabase.setFile(id, data.key, { sizeMb: data.sizeMb }); newDatabase.setFile(id, log.key, { path: log.path }) })
    expect(shown()).toEqual(['Enter a database name.'])
    act(() => newDatabase.setName(id, 'Sales'))
    expect([shown(), room()]).toEqual([[], 'Enter a database name.'])
    await press('Add Filegroup to Rows')
    expect(document.activeElement).toBe(field('Name of filegroup 2'))
    expect([shown(), marks(), newDatabase.canCreate(id)]).toEqual([[], [], true])
    // The line's room is there already, in the words it will have, so the click that leaves the field finds everything in place.
    const rows = () => page.querySelector(`[aria-labelledby="${id}-new-filegroups-rows"][role="group"]`)!
    expect(rows().querySelector('.property-field-reserve')?.getAttribute('data-reserve')).toBe('Enter a name for the filegroup.')
    act(() => field('Name of filegroup 2').blur())
    expect(shown()).toEqual(['Enter a name for the filegroup.'])
    expect(rows().textContent).toContain('Enter a name for the filegroup.')
    expect(rows().querySelector('.property-field-reserve')).toBeNull()
    const described = field('Name of filegroup 2').getAttribute('aria-describedby')!
    expect(document.getElementById(described)?.textContent).toBe('Enter a name for the filegroup.')
    // A press on OK leaves the field first, so OK stays for it, and goes to what is wrong.
    expect([marks(), newDatabase.canCreate(id)]).toEqual([['filegroups'], true])
    const ok = () => page.querySelector<HTMLButtonElement>('[data-command="newDatabase.ok"]')!
    expect(ok().disabled).toBe(false)
    act(() => ok().focus())
    await act(async () => { ok().click(); await new Promise(resolve => requestAnimationFrame(resolve)) })
    expect(document.activeElement).toBe(field('Name of filegroup 2'))
    act(() => newDatabase.removeFilegroup(id, state().filegroups[1].key))
    // An added file alike; OK, pressed with the caret still in the row, says it too.
    await press('Add')
    expect([document.activeElement === field('Logical Name of File 3'), shown(), marks(), newDatabase.canCreate(id)]).toEqual([true, [], [], true])
    await act(async () => { expect(await newDatabase.create(id)).toBe(false) })
    expect(fixture.executes()).toEqual([])
    expect(shown()).toEqual(['File 3: enter a logical name.'])
    expect(marks()).toEqual(['general'])
    // Once on the whole page: at the files, and not under the form too.
    expect([page.textContent!.split('File 3: enter a logical name.').length - 1, page.querySelector('.document-outcome')]).toEqual([1, null])
    // And so does Script.
    act(() => newDatabase.removeFile(id, state().files[2].key))
    await press('Add')
    expect(shown()).toEqual([])
    act(() => newDatabase.setFrame(id, setScriptOpen(state().frame, true)))
    expect(shown()).toEqual(['File 3: enter a logical name.'])
  })
  it('says a failure once, under the form, lists the steps by title from two, and dismisses all of it', async () => {
    const fixture = opened(), { newDatabase, id, api, state } = fixture
    const page = mount(fixture), header = () => page.querySelector('.document-header')!.textContent
    expect(header()).toContain('Reading the server…')
    await act(async () => { await settled() })
    expect(header()).not.toContain('Reading the server…')
    act(() => newDatabase.setName(id, 'Sales'))
    const message = 'Directory lookup for the file failed with the operating system error 2.', error = { code: 'SQL_ERROR' as const, message, retryable: false }
    const run = async (steps: ActionExecuteResult['steps']) => {
      const answer = deferred<ApiResult<ActionExecuteResult>>()
      api.executeObjectAction.mockReturnValueOnce(answer.promise)
      let ran!: Promise<boolean>
      await act(async () => { ran = newDatabase.create(id); await settled() })
      expect(header()).toContain('Creating the database…')
      expect(page.querySelector('.document-banner, .document-outcome')).toBeNull()
      await act(async () => { answer.resolve({ ok: true, value: { steps, messages: [], elapsedMs: 1, error } }); await ran })
    }
    const count = () => page.textContent!.split(message).length - 1
    const outcome = () => page.querySelector('.document-outcome')
    const steps = () => [...outcome()!.querySelectorAll('li')].map(item => item.textContent)
    const dismiss = () => act(() => { [...outcome()!.querySelectorAll('button')].find(button => button.textContent === 'Dismiss')!.click() })
    await run([{ status: 'failed', title: 'Create the database', message }])
    expect([count(), steps(), page.querySelector('.document-banner')]).toEqual([1, [], null])
    expect(page.querySelector('.document-body')!.compareDocumentPosition(outcome()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    dismiss()
    expect([count(), outcome(), state().steps]).toEqual([0, null, undefined])
    expect(document.activeElement).toBe(page.querySelector('.document-sections'))
    await run([{ status: 'done', title: 'Create the database' }, { status: 'failed', title: 'Set the owner', message }])
    expect(count()).toBe(1)
    expect(steps()).toEqual([expect.stringContaining('Create the database'), expect.stringContaining('Set the owner')])
    // Both stay while what failed is corrected, until something else is said.
    act(() => newDatabase.setOwner(id, 'sa'))
    expect([count(), steps().length]).toEqual([1, 2])
    // Here a name OK finds missing, which its field says.
    let added: number | undefined
    act(() => { added = newDatabase.addFile(id) })
    await act(async () => { expect(await newDatabase.create(id)).toBe(false) })
    expect([outcome(), state().steps, page.textContent!.includes('enter a logical name.')]).toEqual([null, undefined, true])
    act(() => newDatabase.removeFile(id, added!))
    await run([{ status: 'done', title: 'Create the database' }, { status: 'failed', title: 'Set the owner', message }])
    act(() => { const key = newDatabase.addFilegroup(id, 'rows')!; newDatabase.setFilegroup(id, key, { name: 'Archive' }); newDatabase.setFile(id, newDatabase.addFile(id)!, { filegroup: 'Archive' }); newDatabase.removeFilegroup(id, key) })
    expect([outcome()!.textContent?.includes(newDatabaseMessages.emptyFilegroup), count(), steps()]).toEqual([true, 0, []])
    // What the document itself refused goes with the next edit.
    act(() => newDatabase.setOwner(id, 'dba'))
    expect(outcome()).toBeNull()
  })
  it('explains why OK is disabled in its tooltip on open and when another section has a blocking problem (UI-144)', async () => {
    const fixture = opened(), { newDatabase, id, state } = fixture
    const page = mount(fixture)
    await act(async () => { await settled() })
    const ok = () => page.querySelector<HTMLButtonElement>('[data-command="newDatabase.ok"]')!
    expect(ok().disabled).toBe(true)
    expect(ok().title).toContain('Enter a database name.')
    // With a valid name, OK is enabled and has no disabled reason appended.
    act(() => newDatabase.setName(id, 'Sales'))
    expect(ok().disabled).toBe(false)
    expect(ok().title).toBe('OK')
    // A blocking problem in Options (outside General) disables OK and explains why in its tooltip.
    act(() => newDatabase.setOptions(id, { options: { ...state().options, targetRecoveryTimeSeconds: '999999' }, scoped: state().scoped }))
    expect(ok().disabled).toBe(true)
    expect(ok().title).not.toBe('OK')
    expect(ok().title).toContain('OK\n')
  })
  it('opens a tab on master at once, reads model in master, and starts from model\'s files in the default folders', async () => {
    const { newDatabase, documents, id, state, api } = opened()
    expect(documents.active).toMatchObject({ id, kind: 'newDatabase', name: 'New Database', dirty: false, connectionId: 'c1', database: 'master' })
    expect(state()).toMatchObject({ phase: 'loading', server: 'c1.example', folderNodeId: 3 })
    await settled()
    expect(api.describeObject.mock.calls).toEqual([[expect.objectContaining({ connectionId: 'c1', dialog: 'newDatabase', target: { kind: 'server' } })]])
    expect(state()).toMatchObject({ phase: 'ready', name: '', owner: '', collation: '', containment: 'NONE' })
    expect(state().files.map(row => [row.type, row.sizeMb, row.path])).toEqual([['rows', 8, 'C:\\Data'], ['log', 8, 'C:\\Logs']])
    // The logical names follow the database's name until they are typed, and File Name follows the logical name.
    newDatabase.setName(id, 'Sales')
    expect(newDatabaseDesign(state()).files.map(file => [file.name, file.fileName])).toEqual([['Sales', 'Sales.mdf'], ['Sales_log', 'Sales_log.ldf']])
    newDatabase.setFile(id, state().files[1].key, { name: 'SalesLog' })
    newDatabase.setName(id, 'Sales2')
    expect(newDatabaseDesign(state()).files.map(file => [file.name, file.fileName])).toEqual([['Sales2', 'Sales2.mdf'], ['SalesLog', 'SalesLog.ldf']])
    // Never dirty: nothing to save, and Save All passes it by.
    expect(documents.get(id)?.dirty).toBe(false)
    expect(newDatabase.inSaveAll).toBe(false)
    // A database name a Windows server cannot use in a file name.
    newDatabase.setName(id, 'a:b')
    expect(newDatabaseDesign(state()).files[0].fileName).toBe('a_b.mdf')
  })
  it('sends only the options that differ from model', async () => {
    const { newDatabase, id, state } = opened()
    await settled()
    newDatabase.setName(id, 'Sales')
    expect(newDatabaseDesign(state())).toMatchObject({ options: {}, scoped: {}, containment: 'NONE' })
    expect(newDatabaseDesign(state())).not.toHaveProperty('owner')
    newDatabase.setOptions(id, { options: { ...state().options, recoveryModel: 'SIMPLE' }, scoped: state().scoped })
    newDatabase.setOwner(id, 'AppUser')
    newDatabase.setCollation(id, 'Latin1_General_BIN2')
    expect(newDatabaseDesign(state())).toMatchObject({ options: { recoveryModel: 'SIMPLE' }, owner: 'AppUser', collation: 'Latin1_General_BIN2' })
  })
  it('creates the database as a long run, closes the tab and selects the new database in Databases', async () => {
    const { newDatabase, documents, id, state, executes, api, reconcile, begin } = opened()
    await settled()
    expect(newDatabase.canCreate(id)).toBe(false)
    newDatabase.setName(id, 'Sales')
    expect(newDatabase.canCreate(id)).toBe(true)
    const answer = deferred<ApiResult<ActionExecuteResult>>()
    api.executeObjectAction.mockReturnValueOnce(answer.promise)
    const running = newDatabase.create(id)
    expect(state().phase).toBe('creating')
    expect(begin.mock.calls).toEqual([[expect.objectContaining({ kind: 'newDatabase', connectionId: 'c1', server: 'c1.example', refused: expect.any(Function) })]])
    expect(api.setLongRuns).toHaveBeenCalled()
    // It never holds the document task, and the tab cannot close while it runs.
    expect(documents.getSnapshot().busy).toBeFalsy()
    expect(newDatabase.canClose(id)).toBe(newDatabaseMessages.creating)
    expect(executes()).toEqual([{ action: 'createDatabase', connectionId: 'c1', requestId: expect.any(String), target: { kind: 'database', name: 'Sales' }, design: newDatabaseDesign(state()) }])
    answer.resolve(created)
    expect(await running).toBe(true)
    expect(documents.getSnapshot().documents.some(document => document.id === id)).toBe(false)
    expect(reconcile.mock.calls).toEqual([[2, { select: { type: 'object', object: { kind: 'database', name: 'Sales' } } }]])
    expect(newDatabase.get(id)).toBeUndefined()
  })
  it('keeps the tab with the steps and the error when a later step fails, and reloads Databases for what was created', async () => {
    const { newDatabase, id, state, api, reconcile } = opened()
    await settled()
    newDatabase.setName(id, 'Sales')
    newDatabase.setOwner(id, 'Nobody')
    const failed: ApiResult<ActionExecuteResult> = { ok: true, value: { steps: [{ status: 'done', title: 'Create the database' }, { status: 'failed', title: 'Set the owner', message: 'Cannot find the principal.' }], messages: [], elapsedMs: 1, error: { code: 'SQL_ERROR', message: 'Cannot find the principal.', retryable: true } } }
    api.executeObjectAction.mockResolvedValueOnce(failed)
    expect(await newDatabase.create(id)).toBe(false)
    expect(state()).toMatchObject({ phase: 'ready', error: { message: 'Cannot find the principal.' }, steps: [{ status: 'done' }, { status: 'failed' }] })
    expect(reconcile).toHaveBeenCalledTimes(1)
    // Nothing created: nothing to reload.
    api.executeObjectAction.mockResolvedValueOnce({ ok: true, value: { steps: [{ status: 'failed', title: 'Create the database' }], messages: [], elapsedMs: 1, error: { code: 'NAME_IN_USE', message: 'In use.', retryable: true } } })
    expect(await newDatabase.create(id)).toBe(false)
    expect(reconcile).toHaveBeenCalledTimes(1)
  })
  it('refuses OK with a problem and marks the fields, and Stop cancels the run in SQL Server', async () => {
    const fixture = opened(), { newDatabase, id, state, api, executes } = fixture
    await settled()
    expect(await newDatabase.create(id)).toBe(false)
    expect(executes()).toEqual([])
    expect(state()).toMatchObject({ touched: true, fresh: [] })
    expect([state().error, newDatabaseShownProblems(state()).shown.map(problem => problem.message)]).toEqual([undefined, ['Enter a database name.']])
    newDatabase.setName(id, 'Sales')
    const answer = deferred<ApiResult<ActionExecuteResult>>()
    api.executeObjectAction.mockReturnValueOnce(answer.promise)
    const running = newDatabase.create(id)
    newDatabase.stop(id)
    expect(api.cancelObjectActions.mock.calls.at(-1)?.[0]).toEqual([executes()[0].requestId])
    answer.resolve({ ok: false, error: 'Canceled.', code: 'CANCELLED' })
    expect(await running).toBe(false)
    expect(state()).toMatchObject({ phase: 'ready', error: { code: 'CANCELLED', message: newDatabaseMessages.stopped } })
    expectStopped(renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(NewDatabase, { documentId: id }) })), newDatabaseMessages.stopped)
  })
  it('does not take the second press of a double-click on OK for Stop, which can stand in its place', async () => {
    const fixture = opened(), { newDatabase, id, state, api } = fixture
    await settled()
    newDatabase.setName(id, 'Sales')
    const answer = deferred<ApiResult<ActionExecuteResult>>()
    api.executeObjectAction.mockReturnValueOnce(answer.promise)
    const page = mount(fixture)
    act(() => { void newDatabase.create(id) })
    const stop = vi.fn()
    ;(fixture.commands as { execute: unknown }).execute = stop
    const press = (detail: number) => act(() => { page.querySelector('[data-command="newDatabase.stop"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail })) })
    press(2)
    expect([stop.mock.calls.length, state().phase]).toEqual([0, 'creating'])
    // One press, and Enter or Space on it (no press at all), stop the run.
    press(1)
    press(0)
    expect(stop.mock.calls.map(([command]) => command)).toEqual(['newDatabase.stop', 'newDatabase.stop'])
    await act(async () => { answer.resolve({ ok: false, error: 'Canceled.', code: 'CANCELLED' }); await settled() })
  })
  it('gives the File Type and Filegroup of an added file the classes that keep their words whole', async () => {
    const fixture = opened(), { newDatabase, id } = fixture
    await settled()
    newDatabase.addFile(id)
    const html = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(NewDatabase, { documentId: id }) }))
    const classes = (name: string) => [...html.matchAll(new RegExp(`<select class="([^"]*)" aria-label="${name} of `, 'g'))].map(match => match[1])
    // The two rows data and log start with keep their Filegroup as text.
    expect([classes('File Type'), classes('Filegroup')]).toEqual([Array(2).fill('new-database-cell new-database-type'), ['new-database-cell new-database-filegroup']])
  })
  it('says the outcome is unknown when its server disconnects while it runs', async () => {
    const { newDatabase, connections, id, state, api } = opened()
    await settled()
    newDatabase.setName(id, 'Sales')
    const answer = deferred<ApiResult<ActionExecuteResult>>()
    api.executeObjectAction.mockReturnValueOnce(answer.promise)
    const running = newDatabase.create(id)
    connections.remove('c1')
    expect(state()).toMatchObject({ phase: 'ready', error: { code: 'CONNECTION_LOST' } })
    answer.resolve(created)
    expect(await running).toBe(false)
    expect(newDatabase.canCreate(id)).toBe(false)
  })
  it('previews the script of the current design once the drawer opens, after a pause in typing', async () => {
    const { newDatabase, id, state, api, clock } = opened()
    await settled()
    newDatabase.setFrame(id, setScriptOpen(state().frame, true))
    clock.advance(0)
    await settled()
    expect(state().script).toEqual({ state: 'idle', message: newDatabaseMessages.noScript })
    expect(api.scriptObjectAction).not.toHaveBeenCalled()
    newDatabase.setName(id, 'Sales')
    clock.advance(previewDelayMs)
    await settled()
    expect(api.scriptObjectAction.mock.calls).toEqual([[expect.objectContaining({ action: 'createDatabase', target: { kind: 'database', name: 'Sales' } })]])
    expect(state().script).toEqual({ state: 'ready', text: 'CREATE DATABASE [Sales]' })
  })
  it('numbers a second New Database tab, so tabs that read alike can be told apart (finding 11)', async () => {
    const { newDatabase, documents, id, state } = opened()
    expect(state().title).toBe('New Database')
    const second = newDatabase.open(folderNode()), third = newDatabase.open(folderNode())
    expect([second, third].map(item => [newDatabase.get(item)?.title, documents.get(item)?.name])).toEqual([['New Database (2)', 'New Database (2)'], ['New Database (3)', 'New Database (3)']])
    // A closed tab's title is free again.
    await documents.close(id)
    expect(newDatabase.get(newDatabase.open(folderNode()))?.title).toBe('New Database')
  })
  it('creates on Save (Ctrl+S), as D1 binds it, from any tab (finding 6)', async () => {
    const { newDatabase, documents, files, id, executes, api } = opened()
    await settled()
    newDatabase.setName(id, 'Sales')
    const other = newDatabase.open(folderNode())
    expect(documents.getSnapshot().activeId).toBe(other)
    expect(files.canSave(id)).toBe(true)
    api.executeObjectAction.mockResolvedValueOnce(created)
    await files.save(id)
    expect(executes().map(request => request.target)).toEqual([{ kind: 'database', name: 'Sales' }])
    expect(documents.get(id)).toBeUndefined()
  })
  it('says the backend stopped, not the server, when its connection is lost with its backend (finding 3)', async () => {
    const { newDatabase, connections, id, state, api } = opened()
    await settled()
    newDatabase.setName(id, 'Sales')
    const answer = deferred<ApiResult<ActionExecuteResult>>()
    api.executeObjectAction.mockReturnValueOnce(answer.promise)
    const running = newDatabase.create(id)
    connections.markLostBefore(2)
    expect(state()).toMatchObject({ phase: 'ready', error: { code: 'CONNECTION_LOST', message: newDatabaseMessages.backendLost } })
    answer.resolve({ ok: false, error: 'The backend stopped.', code: 'BACKEND_LOST' })
    expect(await running).toBe(false)
  })
  it('selects the new database in Databases when opened from a database under System Databases (finding 13)', async () => {
    const { newDatabase, explorer, executes, api } = opened()
    const master = { id: 9, connectionId: 'c1', ref: { type: 'object', object: { kind: 'database', name: 'master' } }, kind: 'database', label: 'master', lost: false, engine: 'box' } as ExplorerMenuNode
    const folder = vi.spyOn(explorer, 'databasesFolderOf').mockReturnValue(3)
    const reconcile = vi.mocked(explorer.reconcile)
    const id = newDatabase.open(master)
    expect(folder.mock.calls).toEqual([[9]])
    await settled()
    newDatabase.setName(id, 'Sales')
    api.executeObjectAction.mockResolvedValueOnce(created)
    expect(await newDatabase.create(id)).toBe(true)
    expect(executes()).toHaveLength(1)
    expect(reconcile.mock.calls).toEqual([[2, { select: { type: 'object', object: { kind: 'database', name: 'Sales' } } }]])
  })
  it('offers a memory-optimized filegroup\'s container where FILESTREAM is off, Linux included, and keeps the last log (finding 14)', async () => {
    const { newDatabase, id, state } = opened(newDatabaseModel({ linux: true, dataPath: '/var/opt/mssql/data', logPath: '/var/opt/mssql/log' }))
    await settled()
    newDatabase.setName(id, 'Sales')
    expect(fileTypesFor(state(), { type: 'rows' })).toEqual(['rows', 'log'])
    expect(filegroupsFor(state(), 'filestream')).toEqual([])
    const group = newDatabase.addFilegroup(id, 'memoryOptimized')
    expect(group).toBe(state().filegroups.at(-1)?.key)
    newDatabase.setFilegroup(id, group!, { name: 'Memory' })
    expect(fileTypesFor(state(), { type: 'rows' })).toEqual(['rows', 'log', 'filestream'])
    expect(filegroupsFor(state(), 'filestream').map(item => item.name)).toEqual(['Memory'])
    expect(filegroupsFor(state(), 'rows').map(item => item.name)).toEqual(['PRIMARY'])
    const container = newDatabase.addFile(id)!
    newDatabase.setFile(id, container, { name: 'Memory_c', type: 'filestream' })
    expect(state().files.at(-1)).toMatchObject({ type: 'filestream', filegroup: 'Memory' })
    expect(newDatabaseStateProblems(state())).toEqual([])
    // The primary data file and the only log file stay; a second log can go.
    const [primary, log] = state().files
    expect([newDatabase.removable(id, primary.key), newDatabase.removable(id, log.key), newDatabase.removable(id, container)]).toEqual([false, false, true])
    const second = newDatabase.addFile(id, 'log')!
    expect([newDatabase.removable(id, log.key), newDatabase.removable(id, second)]).toEqual([true, true])
    newDatabase.removeFile(id, log.key)
    newDatabase.removeFile(id, second)
    expect(state().files.filter(row => row.type === 'log')).toHaveLength(1)
  })
  it('refuses a read that fails as a value, and Retry reads again', async () => {
    const { newDatabase, id, state } = opened(newDatabaseModel(), true)
    await settled()
    expect(state()).toMatchObject({ phase: 'loadFailed', error: { message: 'The server could not be read.' } })
    newDatabase.retry(id)
    await settled()
    expect(state().phase).toBe('ready')
  })
  it('resolves the live Databases folder on the current connection when the stored folder id is stale after reconnect', async () => {
    const { newDatabase, explorer, id, api, reconcile } = opened()
    await settled()
    newDatabase.setName(id, 'Sales')
    const folderNode = vi.spyOn(explorer, 'folderNode').mockReturnValue(77)
    api.executeObjectAction.mockResolvedValueOnce(created)
    expect(await newDatabase.create(id)).toBe(true)
    expect(folderNode).toHaveBeenCalledWith('c1', { kind: 'server' }, 'databases')
    expect(reconcile.mock.calls).toEqual([[77, { select: { type: 'object', object: { kind: 'database', name: 'Sales' } } }]])
  })
})
