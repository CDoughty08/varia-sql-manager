// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateRequest } from '../src/main/validation'
import { restoreStepTitles, type BackupSetRow, type RestoreModel, type RestoreServerFacts } from '../src/shared/actions/restore'
import type { RestoreRequest } from '../src/shared/actions/restore-schema'
import type { ActionDescribeResult, ActionExecuteResult, ActionProgress, ActionScriptResult } from '../src/shared/actions/schema'
import type { ApiResult } from '../src/shared/contracts'
import { longRunMessages } from '../src/shared/long-runs'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { setScriptOpen } from '../src/renderer/src/kit/document-frame'
import RestoreDatabase from '../src/renderer/src/restore/RestoreDatabase'
import { restoreServiceMessages } from '../src/renderer/src/restore/RestoreService'
import { closesConnections, draftProblems, restoreNeeds, sameDatabase } from '../src/renderer/src/restore/model'
import { confirmLines, confirmTabNames, outcomeOf, overallPercent, plannedSteps, restoredText, runSteps, sectionSummaries, setWhere, stopQuestion } from '../src/renderer/src/restore/run'
import { connectionInfo, queryOutput, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { while (cleanups.length) cleanups.pop()!() })
const settled = async () => { for (let turn = 0; turn < 12; turn++) await new Promise(resolve => setImmediate(resolve)) }
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }

const uuid = (n: number) => `0000000${n}-0000-4000-8000-000000000000`
const conn = '00000000-0000-4000-8000-0000000000c1'
const row = (id: string, name: string, type: BackupSetRow['type'], position: number, first: string, last: string, checkpoint: string, base: string, finish: string, devices: string[]): BackupSetRow => ({
  id, name, type, server: 'SQLHOST', database: 'Sales', position, firstLsn: first, lastLsn: last, checkpointLsn: checkpoint, databaseBackupLsn: base,
  start: `2026-10-29T${finish}`, finish: `2026-10-29T${finish}`, sizeBytes: 2 * 1024 * 1024, userName: 'CONTOSO\\dba', copyOnly: false, damaged: false, devices
})
// A full striped over two files, a differential, and two logs after it: the plan is full, differential and log3.
const history = [
  row(uuid(5), 'log3', 'log', 3, '56800001', '68800001', '68800001', '43200001', '21:05:46', ['B:\\Backup\\Sales_log.trn']),
  row(uuid(4), 'diff', 'differential', 1, '56800001', '68000001', '68000001', '43200001', '21:05:45', ['B:\\Backup\\Sales_diff.bak']),
  row(uuid(3), 'log2', 'log', 2, '51200001', '56800001', '56800001', '43200001', '21:05:44', ['B:\\Backup\\Sales_log.trn']),
  row(uuid(2), 'log1', 'log', 1, '43200001', '51200001', '51200001', '43200001', '21:05:41', ['B:\\Backup\\Sales_log.trn']),
  row(uuid(1), 'full', 'full', 1, '43200001', '45600001', '43200001', '0', '21:05:40', ['B:\\Backup\\Sales_full1.bak', 'B:\\Backup\\Sales_full2.bak'])
]
const sales = { name: 'Sales', id: 7, created: '2026-01-01T00:00:00.000', state: 'ONLINE', recoveryModel: 'FULL', sessions: 3, withTransaction: 1 }
const other = { name: 'Other', id: 9, created: '2026-01-02T00:00:00.000', state: 'ONLINE', recoveryModel: 'SIMPLE', sessions: 0 }
const server: RestoreServerFacts = {
  separator: '\\', dataPath: 'D:\\DATA\\', logPath: 'L:\\LOG\\', backupPath: 'B:\\Backup\\', canRestore: true, destinationsTruncated: false, filesTruncated: false,
  destinations: [sales, other], files: [{ database: 'Sales', path: 'D:\\DATA\\Sales.mdf' }, { database: 'Sales', path: 'L:\\LOG\\Sales_log.ldf' }]
}
const files = [{ logical: 'Sales', physical: 'D:\\DATA\\Sales.mdf', type: 'data' as const, filegroup: 'PRIMARY', sizeBytes: 8_388_608, fileId: 1 }, { logical: 'Sales_log', physical: 'L:\\LOG\\Sales_log.ldf', type: 'log' as const, sizeBytes: 8_388_608, fileId: 2 }]
const reply = (value: Partial<ActionExecuteResult>): ApiResult<ActionExecuteResult> => ({ ok: true, value: { steps: [], messages: [], elapsedMs: 1, ...value } })

/** A Restore Database document on Sales, read; `facts` answers the server reads once it returns a value (the run's own read, say). */
async function opened(options: { readonly facts?: () => RestoreServerFacts | undefined } = {}) {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  fixture.connect(connectionInfo(conn))
  fixture.api.describeObject.mockImplementation(async params => {
    const source = params.restore
    const facts = options.facts?.() ?? server
    const model: RestoreModel = !source ? {} : source.kind === 'history' ? (source.database ? { server: facts, historyDatabases: ['Sales'], sets: history, setsTruncated: false } : { server: facts, historyDatabases: ['Sales'], historyTruncated: false })
      : { files, filesTruncated: false }
    return { ok: true, value: { elapsedMs: 1, restore: model } as ActionDescribeResult }
  })
  fixture.api.scriptObjectAction.mockImplementation(async () => ({ ok: true, value: { text: 'USE [master]\n', database: 'master', warnings: [] } as ActionScriptResult }))
  const pending = deferred<ApiResult<ActionExecuteResult>>()
  fixture.api.executeObjectAction.mockImplementation(() => pending.promise)
  const reconcile = vi.spyOn(fixture.explorer, 'reconcile')
  const id = fixture.restore.open(conn, 'Sales', 41)
  await settled()
  const state = () => fixture.restore.get(id)!
  const sent = () => fixture.api.executeObjectAction.mock.calls.map(([request]) => request as RestoreRequest)
  // Main's varia:actions-progress, as the preload delivers it.
  const progress = (value: Omit<ActionProgress, 'type'>) => { for (const [listener] of fixture.api.onActionProgress.mock.calls) listener({ type: 'action.progress', ...value } as ActionProgress) }
  const keys = () => { const values = fixture.context.getState(); return { runnable: values.restoreRunnable, running: values.restoreRunning, refreshable: values.restoreRefreshable, active: values.activeDocumentIsRestore } }
  return { ...fixture, id, state, sent, pending, progress, keys, reconcile }
}

function mount(fixture: Awaited<ReturnType<typeof opened>>, strict = false): HTMLElement {
  const container = document.body.appendChild(document.createElement('div')), root = createRoot(container)
  const tree = createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(RestoreDatabase, { documentId: fixture.id }) })
  act(() => { root.render(strict ? createElement(StrictMode, null, tree) : tree) })
  cleanups.push(() => { act(() => { root.unmount() }); container.remove() })
  return container
}

describe('Restore Database\'s page while it checks', () => {
  it('gives focus back to the field the user was in when the check ends without a run, not one taken elsewhere meanwhile', async () => {
    const fixture = await opened(), page = mount(fixture)
    const field = () => page.querySelector<HTMLElement>('[data-restore-section] input:not(:disabled)')!
    /** A check that fails; the lock blurs the field, as the browser does with an inert one. */
    const check = async (meanwhile?: () => void) => {
      const held = deferred<ApiResult<ActionDescribeResult>>()
      fixture.api.describeObject.mockImplementation(() => held.promise)
      field().focus()
      await act(async () => { void fixture.restore.run(fixture.id); await settled() })
      expect(fixture.state().run?.phase).toBe('checking')
      field().blur()
      meanwhile?.()
      await act(async () => { held.resolve({ ok: false, error: 'The server could not be read.' }); await settled() })
      expect(fixture.state().run?.phase).not.toBe('checking')
      expect(fixture.state().run?.phase).not.toBe('running')
      return document.activeElement
    }
    expect(await check()).toBe(field())
    const elsewhere = document.body.appendChild(document.createElement('button'))
    cleanups.push(() => elsewhere.remove())
    expect(await check(() => elsewhere.focus())).toBe(elsewhere)
  })
  it('keeps its fields on screen, locked, and shows the summaries only once the restore runs', async () => {
    const fixture = await opened()
    const markup = () => renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(RestoreDatabase, { documentId: fixture.id }) }))
    const before = markup()
    expect(before).not.toContain('inert')
    const held = deferred<ApiResult<ActionDescribeResult>>()
    fixture.api.describeObject.mockImplementation(() => held.promise)
    void fixture.restore.run(fixture.id)
    await settled()
    expect(fixture.state().run?.phase).toBe('checking')
    const checking = markup()
    expect(checking).not.toContain('restore-summary')
    // What it reads is said in the header: a line above the page would push the page down and up again.
    expect(checking).toContain('Reading the server before the restore…')
    expect(checking).not.toContain('document-status')
    expect(checking.match(/ inert=""/g)).toHaveLength(3)
    expect(checking.match(/<input/g)).toHaveLength(before.match(/<input/g)!.length)
  })
  it.each(['files', 'options'])('goes back to %s, which the list still marks, once the sections are whole again after a run', async marked => {
    const fixture = await opened(), { restore, id, state, pending } = fixture
    restore.updateDraft(id, { closeConnections: false })
    const page = mount(fixture), column = page.querySelector<HTMLElement>('.document-sections')!
    // happy-dom lays nothing out: whole sections are 600 px each in a 500 px column, and lines all fit it.
    const brief = () => !!page.querySelector('.restore-summary'), order = ['general', 'files', 'options']
    for (const [index, name] of order.entries()) Object.defineProperty(page.querySelector(`.document-section[data-section="${name}"]`)!, 'offsetTop', { configurable: true, get: () => index * (brief() ? 50 : 600) })
    Object.defineProperties(column, { clientHeight: { get: () => 500 }, scrollHeight: { get: () => brief() ? 500 : 1800 } })
    const scrollTo = async (top: number) => { await act(async () => { column.scrollTop = top; column.dispatchEvent(new Event('scroll')); await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))) }) }
    const current = () => page.querySelector<HTMLElement>('.document-nav [aria-current]')?.dataset.section
    await scrollTo(order.indexOf(marked) * 600)
    expect(current()).toBe(marked)
    await act(async () => { void restore.run(id); await settled() })
    expect([state().run?.phase, brief()]).toEqual(['running', true])
    // The browser clamps the short column to its top and says it scrolled.
    await scrollTo(0)
    expect(current()).toBe(marked)
    await act(async () => { pending.resolve(reply({ steps: [{ status: 'failed', title: restoreStepTitles.full }], error: { code: 'SQL_ERROR', message: 'The database is in use.', retryable: true } })); await settled() })
    expect([state().run?.phase, current(), column.scrollTop]).toEqual(['failed', marked, order.indexOf(marked) * 600])
  })
})

describe('what a restore still needs', () => {
  it('asks for the backup files in the Device row, as an error only once the script was asked for', async () => {
    const fixture = await opened(), { restore, id, state } = fixture, page = mount(fixture)
    const device = () => page.querySelector<HTMLElement>(`[data-field="restore-${id}-device"]`)!
    const marks = () => [...page.querySelectorAll<HTMLElement>('.document-nav [data-section]')].filter(item => item.querySelector('[data-icon="error"], .codicon-error')).length
    act(() => restore.updateDraft(id, { source: 'device' }))
    // Nothing goes above the switch that was just pressed, so it stays under the pointer.
    expect(page.querySelector('.restore-problems')).toBeNull()
    expect([device().querySelector('.property-field-note')?.textContent, device().querySelector('.property-field-error'), marks()]).toEqual([restoreNeeds.devices, null, 0])
    act(() => restore.setFrame(id, setScriptOpen(state().frame, true)))
    expect([device().querySelector('.property-field-note'), device().querySelector('.property-field-error')?.textContent, marks()]).toEqual([null, restoreNeeds.devices, 1])
    expect(page.querySelector('.restore-problems')).toBeNull()
    // Another source starts again.
    act(() => restore.updateDraft(id, { source: 'database' }))
    act(() => restore.updateDraft(id, { source: 'device' }))
    expect([device().querySelector('.property-field-note')?.textContent, marks()]).toEqual([restoreNeeds.devices, 0])
    // One of the drawer's own ways out asks for the script as well.
    await act(async () => { await restore.deliver(id, 'newQuery') })
    expect([device().querySelector('.property-field-note'), device().querySelector('.property-field-error')?.textContent, marks()]).toEqual([null, restoreNeeds.devices, 1])
  })
  it('says the same of Restore Files and Filegroups\' own page', async () => {
    const fixture = await opened(), { restore } = fixture, id = restore.open(conn, 'Sales', 41, 'files')
    await settled()
    const page = mount({ ...fixture, id }), field = (name: string) => page.querySelector<HTMLElement>(`[data-field="restore-${id}-${name}"]`)!
    act(() => restore.updateDraft(id, { source: 'device' }))
    expect(page.querySelector('.restore-problems')).toBeNull()
    expect([field('device').querySelector('.property-field-note')?.textContent, field('device').querySelector('.property-field-error')]).toEqual([restoreNeeds.devices, null])
    act(() => restore.setFrame(id, setScriptOpen(restore.get(id)!.frame, true)))
    expect([field('device').querySelector('.property-field-note'), field('device').querySelector('.property-field-error')?.textContent]).toEqual([null, restoreNeeds.devices])
    act(() => restore.setFrame(id, setScriptOpen(restore.get(id)!.frame, false)))
    act(() => restore.updateDraft(id, { source: 'database' }))
    const destination = field('destination').querySelector('select')!
    destination.focus()
    act(() => restore.updateDraft(id, { destination: '' }))
    expect([field('destination').querySelector('.property-field-error'), field('destination').querySelector('.property-field-reserve')?.getAttribute('data-reserve')]).toEqual([null, restoreNeeds.filesDatabase])
    act(() => destination.blur())
    expect([field('destination').querySelector('.property-field-error')?.textContent, destination.getAttribute('aria-invalid')]).toEqual([restoreNeeds.filesDatabase, 'true'])
  })
  it('keeps each file\'s name in view: in Select backup devices, and at the end of the folder fields', async () => {
    const fixture = await opened(), { restore, id } = fixture, page = mount(fixture)
    act(() => restore.updateDraft(id, { source: 'device', devices: ['B:\\Backup\\Sales_full1.bak'] }))
    act(() => restore.openDialog(id, 'devices'))
    expect(document.querySelector('.server-files-label')?.textContent).toBe('Backup Media:')
    const row = [...document.querySelectorAll('[role="option"]')].find(item => item.textContent!.includes('Sales_full1.bak'))!
    expect([row.querySelector('.path-text-folder')?.textContent, row.querySelector('.path-text-name')?.textContent]).toEqual(['B:\\Backup\\', 'Sales_full1.bak'])
    act(() => restore.openDialog(id, undefined))
    act(() => restore.updateDraft(id, { relocate: true }))
    const folders = [...page.querySelectorAll('.restore-files .property-input, [data-restore-section="files"] .property-input')]
    expect(folders.length).toBeGreaterThan(2)
    expect(folders.filter(input => input.getAttribute('type') === 'text' && !input.classList.contains('end-input'))).toEqual([])
  })
  it('says that the destination is empty once its field is left', async () => {
    const fixture = await opened(), { restore, id } = fixture, page = mount(fixture)
    const field = () => page.querySelector<HTMLElement>(`[data-field="restore-${id}-destination"]`)!
    const input = field().querySelector('input')!
    input.focus()
    act(() => restore.updateDraft(id, { destination: '' }))
    expect([field().querySelector('.property-field-error'), field().querySelector('.property-field-reserve')?.getAttribute('data-reserve')]).toEqual([null, restoreNeeds.destination])
    act(() => input.blur())
    expect(field().querySelector('.property-field-error')?.textContent).toBe(restoreNeeds.destination)
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(page.querySelector('[data-restore-section="general"] .restore-problems')).toBeNull()
  })
})

describe('Restore Database\'s run, pure', () => {
  const request = (patch: Partial<RestoreRequest['restore']> = {}, identity = true): RestoreRequest => ({
    action: 'restore', connectionId: conn, requestId: uuid(9), target: { kind: 'database', name: 'Sales' }, ...identity ? { identity: { id: 7, created: '2026-01-01T00:00:00.000' } } : {},
    restore: {
      sets: [{ id: uuid(1), devices: ['B:\\Backup\\Sales_full1.bak', 'B:\\Backup\\Sales_full2.bak'], file: 1, type: 'full' }, { id: uuid(4), devices: ['B:\\Backup\\Sales_diff.bak'], file: 1, type: 'differential' },
        { id: uuid(2), devices: ['B:\\Backup\\Sales_log.trn'], file: 1, type: 'log' }, { id: uuid(3), devices: ['/var/opt/mssql/Sales_log.trn'], file: 2, type: 'log' }],
      relocate: [], replace: false, keepReplication: false, restrictedUser: false, recovery: 'recovery', closeConnections: true, tailLog: { file: 'B:\\Backup\\Sales_LogBackup.bak', noRecovery: true }, ...patch
    }
  })
  it('lists the steps RestoreRun.cs takes, in its order and with its titles: close, tail-log backup, a RESTORE per set, multi-user access', () => {
    expect(plannedSteps(request()).map(step => [step.title, step.detail ?? '', step.set])).toEqual([
      [restoreStepTitles.close, '', false], [restoreStepTitles.tailLog, 'Sales_LogBackup.bak', false], [restoreStepTitles.full, 'Sales_full1.bak (+1 files), position 1', true],
      [restoreStepTitles.differential, 'Sales_diff.bak, position 1', true], [`${restoreStepTitles.log} 1 of 2`, 'Sales_log.trn, position 1', true], [`${restoreStepTitles.log} 2 of 2`, 'Sales_log.trn, position 2', true],
      [restoreStepTitles.multiUser, '', false]
    ])
    // A new database has no connections to close, and NORECOVERY or Restrict access leaves its access alone; one log has no count.
    expect(plannedSteps(request({ tailLog: undefined, sets: request().restore.sets.slice(0, 3) }, false)).map(step => step.title)).toEqual([restoreStepTitles.full, restoreStepTitles.differential, restoreStepTitles.log])
    expect(plannedSteps(request({ recovery: 'norecovery' })).map(step => step.title)).not.toContain(restoreStepTitles.multiUser)
    expect(plannedSteps(request({ restrictedUser: true })).map(step => step.title)).not.toContain(restoreStepTitles.multiUser)
    expect(setWhere({ devices: ['C:\\a\\b.bak'] })).toBe('b.bak')
  })
  it('plans the main steps RestoreRun.cs builds for the shared cases (tests/fixtures/restore/run-steps.json)', () => {
    const fixture = JSON.parse(readFileSync('tests/fixtures/restore/run-steps.json', 'utf8')) as { cases: { name: string; exists: boolean; restore: RestoreRequest['restore']; steps: { kind: string; title: string; detail?: string }[] }[] }
    expect(fixture.cases.length).toBeGreaterThanOrEqual(4)
    for (const item of fixture.cases) {
      const planned = plannedSteps({ ...request({}, item.exists), restore: item.restore })
      expect(planned.map(step => ({ kind: 'main', title: step.title, ...step.detail ? { detail: step.detail } : {} })), item.name).toEqual(item.steps.filter(step => step.kind === 'main'))
    }
  })
  it('counts the sets done and the running set\'s percent alike for the overall percent, and shows the step in progress', () => {
    const planned = plannedSteps(request())
    expect(overallPercent(planned, undefined)).toBe(0)
    // Close and the tail-log backup count nothing; the full at 50 % is half of one set in four.
    expect(overallPercent(planned, { step: 1, percent: 100 })).toBe(0)
    expect(overallPercent(planned, { step: 2, percent: 50 })).toBe(13)
    expect(overallPercent(planned, { step: 5, percent: 100 })).toBe(100)
    const steps = runSteps(planned, undefined, { step: 2, percent: 40 }, true)
    expect(steps.map(step => step.state)).toEqual(['done', 'done', 'running', 'pending', 'pending', 'pending', 'pending'])
    expect(steps[2]).toMatchObject({ meta: '40 %', progress: 40, progressText: '40 percent processed' })
    // Before the first event, the first step runs; the reply's steps replace the plan, a stopped one keeping its percent.
    expect(runSteps(planned, undefined, undefined, true)[0]!.state).toBe('running')
    expect(runSteps(planned, [{ status: 'cancelled', title: restoreStepTitles.full, detail: 'Sales_full1.bak, position 1', progress: 30 }, { status: 'done', title: restoreStepTitles.remove, compensates: true }], undefined, false))
      .toEqual([{ state: 'cancelled', text: `${restoreStepTitles.full} (Sales_full1.bak, position 1)`, meta: '30 %' }, { state: 'done', text: restoreStepTitles.remove }])
  })
  it('names the outcome and the database\'s state as the run left it (critic A12)', () => {
    expect(outcomeOf(undefined, false)).toBe('done')
    expect(outcomeOf({ code: 'CANCELLED', message: 'Stopped.', retryable: true }, false)).toBe('stopped')
    expect(outcomeOf({ code: 'MEDIA', message: 'Bad.', retryable: false }, false)).toBe('failed')
    expect(outcomeOf(undefined, true)).toBe('unknown')
    const ran = [{ status: 'done' as const, title: restoreStepTitles.full }]
    expect(restoredText('Sales', { state: 0, userAccess: 0 }, ran)).toBe('Sales is online.')
    expect(restoredText('Sales', { state: 0, userAccess: 1 }, ran)).toBe('Sales is online, in single-user mode.')
    expect(restoredText('Sales', { state: 1, userAccess: 0 }, ran)).toBe('Sales is restoring and cannot be used until a restore finishes.')
    // A Stop over a database Close existing connections put in single-user mode leaves it so, and restoring: both are said.
    expect(restoredText('Sales', { state: 1, userAccess: 1 }, ran)).toBe('Sales is restoring, in single-user mode, and cannot be used until a restore finishes.')
    expect(restoredText('Sales', { state: 1, userAccess: 2 }, ran)).toBe('Sales is restoring, with access restricted (RESTRICTED_USER), and cannot be used until a restore finishes.')
    // "Removed" only when the reply lists the cleanup done: a new database the first RESTORE never created was not removed.
    const removed = [{ status: 'cancelled' as const, title: restoreStepTitles.full }, { status: 'done' as const, title: restoreStepTitles.remove, compensates: true }]
    expect(restoredText('New', { absent: true }, removed)).toBe('New is not on the server: the partly restored database was removed.')
    expect(restoredText('New', { absent: true, filesLeft: ['D:\\DATA\\New.mdf'] }, removed)).toBe('New is not on the server: the partly restored database was removed.')
    expect(restoredText('New', { absent: true }, [{ status: 'failed', title: restoreStepTitles.full }])).toBe('New is not on the server.')
    // Steps ran but the backend could not read the database afterwards: the page says so; before any step, nothing.
    expect(restoredText('Sales', undefined, ran)).toBe('How the restore left Sales could not be read: check its state in Object Explorer.')
    expect(restoredText('Sales', undefined, [])).toBeUndefined()
    expect(restoredText('Sales', undefined, undefined)).toBeUndefined()
    expect(stopQuestion('Sales', true)).toBe('Stop the restore? Stopping leaves Sales restoring and unusable until a restore finishes. Its previous contents are replaced as the restore runs (WITH REPLACE).')
  })
})

describe('Restore Database\'s question (owner decision 4, critic A7 and A11b)', () => {
  it('asks nothing for a new database, and only what applies over an existing one', async () => {
    const { restore, id, state } = await opened()
    const draft = state().draft!, facts = state().facts
    expect(confirmLines({ ...draft, destination: 'Brand_new', replace: true, closeConnections: true }, facts, { tabs: [] })).toEqual([])
    // Over itself with its tail-log backup and nothing to close: nothing to ask.
    expect(confirmLines({ ...draft, closeConnections: false }, facts, { tabs: [] })).toEqual([])
    expect(confirmLines({ ...draft, replace: true, tailLog: false, closeConnections: false }, facts, { tabs: [] })).toEqual([
      'Restoring over Sales replaces it. If the restore stops or fails part way, Sales is left restoring and cannot be used until a restore finishes.',
      'No tail-log backup is taken: changes to Sales since its last log backup will be lost.'
    ])
    // Another database replaced by Sales' backups: its contents are lost outright, and no tail-log backup is possible there.
    expect(confirmLines({ ...draft, destination: 'Other', replace: true, closeConnections: false }, facts, { tabs: [] })).toEqual([
      'Restoring over Other replaces it. If the restore stops or fails part way, Other is left restoring and cannot be used until a restore finishes.',
      'Other is not the database these backups are of (Sales): everything in it now is lost, and no tail-log backup can keep its recent changes.'
    ])
    // Closing connections names the sessions, those with open transactions, and Varia's own query windows in the database.
    const tabs = Array.from({ length: confirmTabNames + 2 }, (_, index) => `Query${index + 1}.sql`)
    expect(confirmLines({ ...draft, closeConnections: true }, facts, { tabs })).toEqual([
      'Closing existing connections ends 3 sessions in Sales; 1 of them has an open transaction, which is rolled back.',
      `Varia's query windows in Sales that are running or may have an open transaction: ${tabs.slice(0, confirmTabNames).join(', ')}, and 2 more.`
    ])
    const uncounted = { ...facts, server: { ...facts.server!, destinations: [{ ...sales, sessions: undefined, withTransaction: undefined }] } }
    expect(confirmLines({ ...draft, closeConnections: true }, uncounted, { tabs: [] })).toEqual(['Closing existing connections ends every session in Sales, and rolls back any open transaction.'])
    expect(restore.get(id)!.run).toBeUndefined()
  })
  it('says a same-named database of another family is lost outright (critic B7)', async () => {
    const { state } = await opened()
    const draft = { ...state().draft!, replace: true, tailLog: false, closeConnections: false }, facts = state().facts
    const family = (destination: string | undefined, backups: string | undefined) => ({ ...facts, server: { ...facts.server!, destinations: [{ ...sales, familyGuid: destination }, other] },
      sets: facts.sets?.map(set => ({ ...set, familyGuid: backups })) })
    expect(sameDatabase(draft, family('865a0569-836e-4acc-b574-cc22a56e3d74', '865A0569-836E-4ACC-B574-CC22A56E3D74'))).toBe(true)
    expect(sameDatabase(draft, family(undefined, '865a0569-836e-4acc-b574-cc22a56e3d74'))).toBe(true)
    const foreign = family('11111111-836e-4acc-b574-cc22a56e3d74', '865a0569-836e-4acc-b574-cc22a56e3d74')
    expect(sameDatabase(draft, foreign)).toBe(false)
    expect(confirmLines(draft, foreign, { tabs: [] })).toEqual([
      'Restoring over Sales replaces it. If the restore stops or fails part way, Sales is left restoring and cannot be used until a restore finishes.',
      'Sales is not the database these backups are of (Sales, from another server or an earlier database of that name): everything in it now is lost, and no tail-log backup can keep its recent changes.'
    ])
  })
  it('closes no connections of a destination that is not online, and refuses standby and tail-log files over database files (critic B4, B10)', async () => {
    const { state } = await opened()
    const draft = state().draft!, facts = state().facts
    const restoring = { ...facts, server: { ...facts.server!, destinations: [{ ...sales, state: 'RESTORING', sessions: undefined, withTransaction: undefined }, other] } }
    expect(closesConnections({ ...draft, closeConnections: true }, facts)).toBe(true)
    expect(closesConnections({ ...draft, closeConnections: true }, restoring)).toBe(false)
    expect(confirmLines({ ...draft, replace: true, closeConnections: true }, restoring, { tabs: ['Query1.sql'] }).join(' ')).not.toContain('Closing existing connections')
    // A standby file or tail-log backup written over a file of a database, under another spelling, or with a database file's extension.
    const problems = (patch: Partial<typeof draft>) => draftProblems({ ...draft, ...patch }, facts).options
    expect(problems({ recovery: 'standby', standbyFile: 'd:\\data\\.\\SALES.mdf' })).toEqual(['Standby File: The file is a file of the database Sales.'])
    expect(problems({ recovery: 'standby', standbyFile: 'D:\\DATA\\Sales_undo.ldf' })).toEqual(['Standby File: Choose a file without a database file\'s extension (.mdf, .ndf or .ldf).'])
    expect(problems({ tailLog: true, tailLogFile: 'L:\\LOG\\\\Sales_log.ldf ' })).toEqual(['Backup File: The file is a file of the database Sales.'])
    expect(problems({ tailLog: true, tailLogFile: 'B:\\Backup\\Sales_tail.bak' })).toEqual([])
  })
  it('reads the server again, waits on the question, runs on Restore, and withdraws it on Cancel or a change', async () => {
    const { restore, id, state, api, sent, documents, sessionStates, keys } = await opened()
    // A query of this window in Sales with an open transaction, which closing connections would roll back.
    documents.newQuery('BEGIN TRAN', 'Orders.sql', conn, 'Sales')
    sessionStates.set(documents.active!.id, 2)
    documents.activate(id)
    restore.updateDraft(id, { replace: true, closeConnections: true })
    expect(keys()).toMatchObject({ active: true, runnable: true, running: false })
    const reads = api.describeObject.mock.calls.length
    await restore.run(id)
    expect(api.describeObject.mock.calls.length).toBe(reads + 1)
    expect(api.describeObject.mock.calls.at(-1)![0].restore).toEqual({ kind: 'history' })
    expect(state().run).toMatchObject({ phase: 'confirm', database: 'Sales', existed: true, replace: true })
    // While it asks, Restore is not runnable again (a second run would withdraw the question under the user's answer).
    expect(restore.canRun(id)).toBe(false)
    expect(keys()).toMatchObject({ runnable: false })
    expect(state().run!.confirm).toEqual([
      'Restoring over Sales replaces it. If the restore stops or fails part way, Sales is left restoring and cannot be used until a restore finishes.',
      'Closing existing connections ends 3 sessions in Sales; 1 of them has an open transaction, which is rolled back.',
      'Varia\'s query windows in Sales that are running or may have an open transaction: Orders.sql.'
    ])
    expect(sent()).toEqual([])
    restore.cancelRun(id)
    expect(state().run).toBeUndefined()
    await restore.run(id)
    restore.updateDraft(id, { replace: false })
    expect(state().run).toBeUndefined()
    restore.updateDraft(id, { replace: true })
    await restore.run(id)
    void restore.confirmRun(id)
    await settled()
    expect(sent()).toHaveLength(1)
    expect(validateRequest('actions.execute', sent()[0])).toEqual(sent()[0])
    expect(sent()[0]).toMatchObject({ action: 'restore', target: { kind: 'database', name: 'Sales' }, identity: { id: 7 }, restore: { replace: true, closeConnections: true, tailLog: { noRecovery: true } } })
    expect(state().run).toMatchObject({ phase: 'running', requestId: sent()[0]!.requestId })
    expect(keys()).toMatchObject({ runnable: false, running: true, refreshable: false })
  })
})

describe('Restore Database\'s questions on the page', () => {
  const question = () => document.querySelector<HTMLElement>('[role="alertdialog"]')
  const answer = (label: string) => act(async () => { [...question()!.querySelectorAll('button')].find(button => button.textContent === label)!.click(); await settled() })
  const header = (page: HTMLElement) => page.querySelector('.document-header')!.textContent

  it('asks over the page, moving nothing in it, and takes leaving it for Cancel', async () => {
    const fixture = await opened(), { restore, id, state, sent } = fixture, page = mount(fixture)
    act(() => restore.updateDraft(id, { closeConnections: true }))
    const ask = () => act(async () => { await restore.run(id); await settled() })
    await ask()
    expect(question()!.getAttribute('aria-label')).toBe('Restore Database')
    expect(document.getElementById(question()!.getAttribute('aria-describedby')!)!.textContent).toContain('Closing existing connections ends 3 sessions in Sales')
    expect(page.contains(question())).toBe(false)
    expect(page.querySelector('.document-banner')?.childElementCount ?? 0).toBe(0)
    expect(page.querySelector('.document-outcome')).toBeNull()
    await answer('Cancel')
    expect([question(), state().run, sent()]).toEqual([null, undefined, []])
    // Another tab in front unmounts the document: the question does not wait where nobody sees it.
    await ask()
    expect(question()).not.toBeNull()
    await act(async () => { cleanups.pop()!() })
    expect([question(), state().run, sent()]).toEqual([null, undefined, []])
  })
  it('waits while the other workspace covers the document, and takes no focus there', async () => {
    const fixture = await opened(), { restore, id, state, sent } = fixture, page = mount(fixture)
    page.className = 'workspace-layer'
    const cover = (hidden: boolean) => act(async () => { if (hidden) page.dataset.workspaceHidden = 'true'; else delete page.dataset.workspaceHidden; await settled() })
    act(() => restore.updateDraft(id, { closeConnections: true }))
    // The user leaves while the server is read, so the question comes up in a hidden document.
    await cover(true)
    const elsewhere = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => elsewhere.remove())
    elsewhere.focus()
    await act(async () => { await restore.run(id); await settled() })
    expect([question(), state().run?.phase, document.activeElement]).toEqual([null, 'confirm', elsewhere])
    await cover(false)
    expect([state().run?.phase, question()?.contains(document.activeElement), document.activeElement?.textContent]).toEqual(['confirm', true, 'Cancel'])
    // Leaving once it is up answers it, as a press elsewhere does.
    await cover(true)
    expect([question(), state().run, sent()]).toEqual([null, undefined, []])
    await cover(false)
    expect(question()).toBeNull()
  })
  it('stays up under React\'s development double run, as npm run dev draws it', async () => {
    const fixture = await opened(), { restore, id, state, api } = fixture
    mount(fixture, true)
    await act(async () => { restore.updateDraft(id, { closeConnections: true }); await restore.run(id); await settled() })
    expect([state().run?.phase, document.activeElement?.textContent, question()?.contains(document.activeElement)]).toEqual(['confirm', 'Cancel', true])
    await answer('Restore')
    await act(async () => { void restore.stop(id); await settled() })
    expect([state().run?.phase, document.activeElement?.textContent, question()?.contains(document.activeElement)]).toEqual(['running', 'Keep restoring', true])
    await answer('Stop')
    expect([question(), api.cancelObjectActions.mock.calls.length]).toEqual([null, 1])
  })
  it('moves the focus to the Run panel also when the panel is drawn only after the first frame', async () => {
    const fixture = await opened(), { restore, id, state } = fixture
    mount(fixture)
    await act(async () => { restore.updateDraft(id, { closeConnections: true }); await restore.run(id); await settled() })
    // While the answer is handled, a frame runs at once, before React draws what it changed; what that frame asks for waits.
    const next = window.requestAnimationFrame.bind(window)
    let answering = true, inFrame = false
    const frames = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
      if (!answering || inFrame) return next(callback)
      inFrame = true
      try { callback(0) } finally { inFrame = false }
      return 0
    })
    cleanups.push(() => frames.mockRestore())
    await act(async () => { [...question()!.querySelectorAll('button')].find(button => button.textContent === 'Restore')!.click(); answering = false; await settled() })
    expect(state().run?.phase).toBe('running')
    await vi.waitFor(() => expect(document.activeElement?.id).toBe(`restore-${id}-run`))
  })
  it('asks before Stop the same way, and Keep restoring goes on', async () => {
    const fixture = await opened(), { restore, id, state, api } = fixture, page = mount(fixture)
    await act(async () => { restore.updateDraft(id, { closeConnections: true }); await restore.run(id); await settled() })
    await answer('Restore')
    expect([state().run?.phase, question()]).toEqual(['running', null])
    const stop = () => act(async () => { void restore.stop(id); await settled() })
    await stop()
    expect([question()!.getAttribute('aria-label'), page.contains(question())]).toEqual(['Stop the restore', false])
    await answer('Keep restoring')
    expect([question(), state().run?.phase, api.cancelObjectActions.mock.calls.length]).toEqual([null, 'running', 0])
    await stop()
    await answer('Stop')
    expect([question(), api.cancelObjectActions.mock.calls.length]).toEqual([null, 1])
  })
  it('gives way to the menus, which keep the focus: F10 answers it with the safe answer and stays on the menu bar', async () => {
    const fixture = await opened(), { restore, id, state, menus, sent } = fixture
    mount(fixture)
    const attached = menus.attach(window)
    // The menu bar's button, which the title bar focuses once it has drawn the menus' state.
    const bar = document.body.appendChild(document.createElement('nav')), file = bar.appendChild(document.createElement('button'))
    bar.className = 'title-bar-menus'
    file.dataset.menu = 'file'
    cleanups.push(() => { attached.dispose(); bar.remove() })
    const frames = () => act(async () => { for (let frame = 0; frame < 6; frame++) await new Promise(resolve => requestAnimationFrame(resolve)) })
    const f10 = async () => {
      expect(question()?.contains(document.activeElement)).toBe(true)
      await act(async () => { menus.handleAccessKey('f10', new KeyboardEvent('keydown', { key: 'F10' })); await settled() })
      expect([question(), menus.controller.view.menubar.focused]).toEqual([null, 'file'])
      file.focus()
      await frames()
      expect([menus.controller.view.menubar.focused, document.activeElement]).toEqual(['file', file])
      act(() => { menus.close('escape'); file.blur() })
    }
    await act(async () => { restore.updateDraft(id, { closeConnections: true }); await restore.run(id); await settled() })
    await f10()
    expect([state().run, sent()]).toEqual([undefined, []])
    await act(async () => { await restore.run(id); await settled() })
    await answer('Restore')
    await frames()
    await act(async () => { void restore.stop(id); await settled() })
    await f10()
    expect([state().run?.phase, state().run?.stopConfirm]).toEqual(['running', undefined])
  })
  it('says that it reads the server in the header, and what the check found under the form', async () => {
    const fixture = await opened(), { restore, id, state } = fixture, page = mount(fixture)
    const held = deferred<ApiResult<ActionDescribeResult>>()
    fixture.api.describeObject.mockImplementation(() => held.promise)
    await act(async () => { void restore.run(id); await settled() })
    expect(header(page)).toContain('Reading the server before the restore…')
    expect(page.querySelector('.document-banner')?.childElementCount ?? 0).toBe(0)
    await act(async () => { held.resolve({ ok: false, error: 'The server could not be read.' }); await settled() })
    expect(header(page)).not.toContain('Reading the server before the restore…')
    expect(state().draft).toBeDefined()
    expect(page.querySelector('.document-outcome')!.textContent).toContain('The server could not be read.')
    expect(page.querySelector('.document-banner')?.childElementCount ?? 0).toBe(0)
  })
})

describe('Restore Database\'s run and Stop', () => {
  it.each(['success', 'failure', 'stop', 'rejected IPC', 'without closing'] as const)('rechecks the destination only after a submitted restore that closes connections (%s)', async outcome => {
    const { restore, id, api, documents, queries, sessionStates, pending, sent } = await opened()
    const affected = documents.create('Sales.sql', 'BEGIN TRAN', 'Sales', conn)
    const other = documents.create('Other.sql', 'BEGIN TRAN', 'Other', conn)
    for (const [i, tab] of [affected, other].entries()) {
      api.execute.mockResolvedValueOnce({ ok: true, value: { ...queryOutput, database: tab.database, spid: 60 + i, tranState: 'open', tranCount: 1 } })
      await queries.execute(tab.id)
      sessionStates.set(tab.id, 1)
    }
    const message = vi.spyOn(queries, 'addSessionMessage')
    documents.activate(id)
    const closeConnections = outcome !== 'without closing'
    restore.updateDraft(id, { replace: true, closeConnections, destination: 'sales' })
    await restore.run(id)
    expect(sent()).toEqual([])
    expect(api.querySessionState.mock.calls.some(([, options]) => options?.inspectXactState)).toBe(false)
    api.querySessionState.mockClear()
    if (outcome === 'rejected IPC') api.executeObjectAction.mockRejectedValueOnce(new Error('No reply'))
    sessionStates.delete(affected.id)
    const done = restore.confirmRun(id)
    expect(sent()[0]?.restore.closeConnections).toBe(closeConnections)
    if (outcome === 'stop') {
      restore.stop(id)
      restore.answerStop(id, true)
      pending.resolve(reply({ error: { code: 'CANCELLED', message: 'Stopped.', retryable: false } }))
    } else pending.resolve(reply(outcome === 'failure' ? { error: { code: 'SQL_ERROR', message: 'Restore failed.', retryable: false } } : {}))
    await done
    await settled()
    expect(api.querySessionState.mock.calls).toEqual(closeConnections ? [[affected.id, { inspectXactState: true }]] : [])
    if (closeConnections) {
      expect(queries.getSnapshot()[affected.id]?.transaction).toBeUndefined()
      expect(queries.getSnapshot()[affected.id]?.session).toBeUndefined()
      expect(documents.get(affected.id)?.sessionNotice).toBe('lost')
      expect(message).toHaveBeenCalledWith(affected.id, expect.stringContaining('session was closed'))
    } else expect(queries.getSnapshot()[affected.id]?.transaction?.tranCount).toBe(1)
    expect(queries.getSnapshot()[other.id]?.session?.spid).toBe(61)
  })

  it('runs a new database at once as a long run, follows its progress, refuses a close, and on Stop shows the cleanup and reconciles the folder', async () => {
    const { restore, id, state, sent, pending, progress, keys, longRuns, api, documents, reconcile } = await opened()
    restore.updateDraft(id, { destination: 'Sales_copy' })
    await settled()
    void restore.run(id)
    await settled()
    expect(sent()).toHaveLength(1)
    const request = sent()[0]!
    expect(validateRequest('actions.execute', request)).toEqual(request)
    expect(request.identity).toBeUndefined()
    expect(state().run).toMatchObject({ phase: 'running', database: 'Sales_copy', existed: false })
    expect(state().run!.planned.map(step => step.title)).toEqual([restoreStepTitles.full, restoreStepTitles.differential, restoreStepTitles.log])
    // A long run: the window, a Disconnect of its server and the tab itself refuse to close while it restores.
    expect(longRuns.getSnapshot().runs).toMatchObject([{ kind: 'restore', connectionId: conn }])
    expect(longRuns.closeRefusal()).toBe(longRunMessages.close({ kind: 'restore', server: `${conn}.example` }))
    expect(state().refusal).toBe(longRunMessages.close({ kind: 'restore', server: `${conn}.example` }))
    expect(documents.closeRefusal(id)).toBe(restoreServiceMessages.running)
    expect(keys()).toMatchObject({ running: true, runnable: false })
    // The differential's STATS, and an event for a request nobody tracks, which changes nothing.
    progress({ requestId: request.requestId, step: 1, percent: 40 })
    progress({ requestId: uuid(8), step: 2, percent: 90 })
    expect(restore.isRunning(id)).toBe(true)
    expect(overallPercent(state().run!.planned, { step: 1, percent: 40 })).toBe(47)
    // Stop on a database the restore creates cancels at once: nothing of the user's is at stake.
    restore.stop(id)
    expect(api.cancelObjectActions).toHaveBeenCalledWith([request.requestId])
    expect(state().run).toMatchObject({ stopping: true })
    pending.resolve(reply({
      steps: [{ status: 'done', title: restoreStepTitles.full }, { status: 'cancelled', title: restoreStepTitles.differential, progress: 40 }, { status: 'done', title: restoreStepTitles.remove, compensates: true }],
      error: { code: 'CANCELLED', message: `The action was stopped at "${restoreStepTitles.differential}"; SQL Server canceled that statement.`, retryable: true }
    }))
    await settled()
    expect(state().run).toMatchObject({ phase: 'stopped', error: { code: 'CANCELLED' } })
    expect(state().run!.stopping).toBeUndefined()
    expect(state().run!.restored).toBeUndefined()
    expect(longRuns.getSnapshot().runs).toEqual([])
    expect(documents.closeRefusal(id)).toBeUndefined()
    expect(reconcile).toHaveBeenCalledWith(2, {})
    expect(keys()).toMatchObject({ running: false, runnable: true, refreshable: true })
  })
  it('asks before stopping over a database that existed, Keep restoring leaving it running (critic A11c)', async () => {
    const fixture = await opened(), { restore, id, state, sent, pending, api, reconcile } = fixture
    restore.updateDraft(id, { closeConnections: false })
    void restore.run(id)
    await settled()
    expect(state().run).toMatchObject({ phase: 'running', existed: true })
    restore.stop(id)
    expect(state().run).toMatchObject({ stopConfirm: true })
    expect(api.cancelObjectActions).not.toHaveBeenCalledWith([sent()[0]!.requestId])
    restore.answerStop(id, false)
    expect(state().run!.stopConfirm).toBeUndefined()
    expect(api.cancelObjectActions).not.toHaveBeenCalledWith([sent()[0]!.requestId])
    restore.stop(id)
    restore.answerStop(id, true)
    expect(api.cancelObjectActions).toHaveBeenCalledWith([sent()[0]!.requestId])
    pending.resolve(reply({ steps: [{ status: 'done', title: restoreStepTitles.tailLog }, { status: 'cancelled', title: restoreStepTitles.full }], error: { code: 'CANCELLED', message: 'Stopped.', retryable: true }, restored: { state: 1, userAccess: 0 } }))
    await settled()
    expect(state().run).toMatchObject({ phase: 'stopped', restored: { state: 1, userAccess: 0 } })
    // Stopped, not failed: the stop icon at the panel's title, beside its message and in the header's pill.
    const page = mount(fixture), icons = (selector: string) => [...page.querySelectorAll(`${selector} .codicon-stop-circle`)].length
    expect([icons('.restore-run-head'), icons('.restore-run-warning'), icons('.status-pill[data-tone="warning"]')]).toEqual([1, 1, 1])
    expect(page.querySelector('.status-pill[data-tone="warning"]')?.textContent).toBe('Stopped')
    expect(page.querySelector('[role="alert"]')).toBeNull()
    expect(restoredText('Sales', state().run!.restored, state().run!.steps)).toBe('Sales is restoring and cannot be used until a restore finishes.')
    expect(reconcile).toHaveBeenCalledWith(2, { select: { type: 'object', object: { kind: 'database', name: 'Sales' } } })
  })
  it('says how far it got is unknown when the backend goes, and that a restore which finished is online', async () => {
    const first = await opened()
    void first.restore.run(first.id)
    await settled()
    first.pending.resolve({ ok: false, error: 'The SQL backend stopped.', code: 'BACKEND_LOST' })
    await settled()
    expect(first.state().run).toMatchObject({ phase: 'unknown', error: { code: 'CONNECTION_LOST', message: restoreServiceMessages.unknown } })
    // Main stopped waiting for the job's reply (its Stop grace passed): the restore may still run or finish, so the outcome is unknown, not a Stop.
    const waited = await opened()
    void waited.restore.run(waited.id)
    await settled()
    waited.pending.resolve({ ok: false, error: 'The action was stopped.', code: 'CANCELLED' })
    await settled()
    expect(waited.state().run).toMatchObject({ phase: 'unknown', error: { code: 'CANCELLED', message: restoreServiceMessages.stoppedUnknown } })
    expect(waited.reconcile).toHaveBeenCalledWith(2, {})
    const second = await opened()
    void second.restore.run(second.id)
    await settled()
    second.pending.resolve(reply({ steps: [{ status: 'done', title: restoreStepTitles.full }], restored: { state: 0, userAccess: 0 } }))
    await settled()
    expect(second.state().run).toMatchObject({ phase: 'done', restored: { state: 0, userAccess: 0 } })
    expect(second.state().run!.error).toBeUndefined()
    // Restore again keeps the choices.
    expect(second.restore.canRun(second.id)).toBe(true)
    expect(second.state().draft).toMatchObject({ destination: 'Sales' })
  })
  it('starts nothing when the server, read again, no longer lets the choices restore', async () => {
    // Since the document read the server, another database took the path a file of the copy restores to.
    let later = false
    const { restore, id, state, sent } = await opened({ facts: () => later ? { ...server, files: [...server.files, { database: 'Taken', path: 'D:\\DATA\\Sales_copy.mdf' }] } : undefined })
    restore.updateDraft(id, { destination: 'Sales_copy' })
    await settled()
    later = true
    await restore.run(id)
    await settled()
    expect(sent()).toEqual([])
    expect(state().run).toBeUndefined()
    expect(state().runNotice).toBe('Sales: The file is in use by the database Taken.')
  })
  it('summarises each section in a line while it runs', async () => {
    const { state } = await opened()
    expect(sectionSummaries(state().draft!, state().facts)).toEqual({
      general: 'From Sales_full1.bak (+1 files) + 2 more · to Sales · the last backup taken', files: 'Default locations · 2 files', options: 'RESTORE WITH RECOVERY · tail-log backup on'
    })
  })
  it('opens from the Databases folder and from a user database, on SQL Server only (the smoke suite opens it from the real menus)', async () => {
    const { actions } = await opened()
    const folder = { id: 41, connectionId: conn, lost: false, kind: 'folder' as const, folder: 'databases' as const, label: 'Databases', ref: { type: 'folder' as const, owner: { kind: 'server' as const }, folder: 'databases' as const } }
    const database = { id: 42, connectionId: conn, lost: false, kind: 'database' as const, label: 'Sales', ref: { type: 'object' as const, object: { kind: 'database' as const, name: 'Sales' } } }
    expect(actions.canRun('restore', folder)).toBe(true)
    expect(actions.canRun('restore', { ...folder, engine: 'cloud' })).toBe(false)
    expect(actions.canRun('restore', { ...folder, folder: 'tables', ref: { ...folder.ref, folder: 'tables' } })).toBe(false)
    expect(actions.canRun('restore', database)).toBe(true)
    expect(actions.canRun('restore', { ...database, subtype: 'system' })).toBe(false)
    expect(actions.canRun('rename', folder)).toBe(false)
    expect(actions.canRun('restore', { ...folder, lost: true })).toBe(false)
  })
  it('names its tab after the destination, also when the Databases folder opened it with none', async () => {
    const fixture = await opened()
    expect(fixture.documents.get(fixture.id)?.name).toBe('Restore Database - Sales')
    const folderOpened = fixture.restore.open(conn, undefined, 41)
    expect(fixture.documents.get(folderOpened)?.name).toBe('Restore Database')
    await settled()
    expect(fixture.restore.get(folderOpened)?.draft?.destination).toBe('Sales')
    expect(fixture.documents.get(folderOpened)?.name).toBe('Restore Database - Sales')
    fixture.restore.updateDraft(folderOpened, { destination: 'Sales_copy' })
    expect(fixture.documents.get(folderOpened)?.name).toBe('Restore Database - Sales_copy')
  })
  it('resolves the live Databases folder on run completion when the stored folderNodeId is stale after reconnect', async () => {
    const { restore, explorer, id, pending, reconcile } = await opened()
    const folderNode = vi.spyOn(explorer, 'folderNode').mockReturnValue(91)
    void restore.run(id)
    await settled()
    pending.resolve(reply({ steps: [{ status: 'done', title: restoreStepTitles.full }], restored: { state: 0, userAccess: 0 } }))
    await settled()
    expect(folderNode).toHaveBeenCalledWith(conn, { kind: 'server' }, 'databases')
    expect(reconcile).toHaveBeenCalledWith(91, { select: { type: 'object', object: { kind: 'database', name: 'Sales' } } })
  })
})
