import { afterEach, describe, expect, it } from 'vitest'
import { noScriptNotice } from '../src/shared/actions/database'
import { validateRequest } from '../src/main/validation'
import { restoreMessages, type BackupSetRow, type RestoreModel, type RestoreServerFacts } from '../src/shared/actions/restore'
import { restoreOptionsProblems, type RestoreRequest } from '../src/shared/actions/restore-schema'
import type { ActionDescribeResult, ActionScriptResult } from '../src/shared/actions/schema'
import { setScriptOpen } from '../src/renderer/src/kit/document-frame'
import { checkable, destinationNote, deviceDatabases, draftPlan, draftProblems, fileRows, lastBackupOf, restoreRequest, restoreToText, setCells, setColumns, setManual, setReason, sourceSets, tailLogPossible, timelineCoverage, timelinePointAllowed, toggleSet, type RestoreDraft } from '../src/renderer/src/restore/model'
import { restorePreviewDelayMs, restoreServiceMessages } from '../src/renderer/src/restore/RestoreService'
import { restoreTestHook } from '../src/renderer/src/restore/test-hook'
import { coverage, followPoint, stepPoint, timeMs, timelineWindow, timeText } from '../src/renderer/src/restore/timeline'
import { connectionInfo, connectionOptions, manualTimers, readyBackend, workbenchFixture } from './fixtures/workbench'

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })
const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }

const uuid = (n: number) => `0000000${n}-0000-4000-8000-000000000000`
const conn = '00000000-0000-4000-8000-0000000000c1'
const row = (id: string, name: string, type: BackupSetRow['type'], position: number, first: string, last: string, checkpoint: string, base: string, finish: string, devices: string[]): BackupSetRow => ({
  id, name, type, server: 'SQLHOST', database: 'Sales', position, firstLsn: first, lastLsn: last, checkpointLsn: checkpoint, databaseBackupLsn: base,
  start: `2026-10-29T${finish}`, finish: `2026-10-29T${finish}`, sizeBytes: 2 * 1024 * 1024, userName: 'CONTOSO\\dba', copyOnly: false, damaged: false, devices, backupSetGuid: id
})
const history = [
  row(uuid(5), 'log3', 'log', 3, '56800001', '68800001', '68800001', '43200001', '21:05:46', ['B:\\Backup\\Sales_log.trn']),
  row(uuid(4), 'diff', 'differential', 1, '56800001', '68000001', '68000001', '43200001', '21:05:45', ['B:\\Backup\\Sales_diff.bak']),
  row(uuid(3), 'log2', 'log', 2, '51200001', '56800001', '56800001', '43200001', '21:05:44', ['B:\\Backup\\Sales_log.trn']),
  row(uuid(2), 'log1', 'log', 1, '43200001', '51200001', '51200001', '43200001', '21:05:41', ['B:\\Backup\\Sales_log.trn']),
  row(uuid(1), 'full', 'full', 1, '43200001', '45600001', '43200001', '0', '21:05:40', ['B:\\Backup\\Sales_full1.bak', 'B:\\Backup\\Sales_full2.bak'])
]
const media = history.map((set, index) => ({ ...set, id: `${index + 1}:${set.position}` }))
const server: RestoreServerFacts = {
  separator: '\\', dataPath: 'D:\\DATA\\', logPath: 'L:\\LOG\\', backupPath: 'B:\\Backup\\', canRestore: true, destinationsTruncated: false, filesTruncated: false,
  destinations: [{ name: 'Sales', id: 7, created: '2026-01-01T00:00:00.000', state: 'ONLINE', recoveryModel: 'FULL', sessions: 0 }, { name: 'model', id: 3, created: '2026-01-01T00:00:00.000', state: 'ONLINE', recoveryModel: 'FULL' }],
  files: [{ database: 'Sales', path: 'D:\\DATA\\Sales.mdf' }, { database: 'Sales', path: 'L:\\LOG\\Sales_log.ldf' }, { database: 'Other', path: 'D:\\DATA\\Taken.mdf' }]
}
const requestIds = { connectionId: conn, requestId: '00000000-0000-4000-8000-000000000009' }
const files = [{ logical: 'Sales', physical: 'D:\\DATA\\Sales.mdf', type: 'data' as const, filegroup: 'PRIMARY', sizeBytes: 8_388_608, fileId: 1 }, { logical: 'Sales_log', physical: 'L:\\LOG\\Sales_log.ldf', type: 'log' as const, sizeBytes: 8_388_608, fileId: 2 }]

interface Options { readonly sets?: readonly BackupSetRow[]; readonly media?: readonly BackupSetRow[]; readonly server?: RestoreServerFacts; readonly failFiles?: string }
function opened(database: string | undefined = 'Sales', options: Options = {}, canonical = false) {
  const facts = options.server ?? server
  const clock = manualTimers()
  const fixture = workbenchFixture({ timers: clock.timers })
  cleanups.push(() => fixture.dispose())
  const targetId = crypto.randomUUID()
  if (canonical) {
    fixture.api.push(readyBackend())
    const attempt = fixture.connections.beginConnect(connectionOptions, 1, targetId)!
    fixture.connections.accept(connectionInfo(conn), connectionOptions, targetId, { principal: { provider: 'sqlserver', authentication: 'sql', id: 'sid:reader' } }, attempt)
  } else fixture.connect(connectionInfo(conn))
  fixture.api.describeObject.mockImplementation(async params => {
    const source = params.restore
    if (source?.kind === 'historyFiles' && source.setId === options.failFiles) return { ok: true, value: { elapsedMs: 1, error: { code: 'SQL_ERROR', message: 'The read failed.' } } as ActionDescribeResult }
    const model: RestoreModel = !source ? {} : source.kind === 'history' ? (source.database ? { server: facts, historyDatabases: ['Sales', 'msdb'], sets: options.sets ?? history, setsTruncated: false } : { server: facts, historyDatabases: ['Sales', 'msdb'], historyTruncated: false })
      : source.kind === 'devices' ? { server: facts, sets: options.media ?? media, setsTruncated: false } : { files, filesTruncated: false }
    return { ok: true, value: { elapsedMs: 1, restore: model } as ActionDescribeResult }
  })
  fixture.api.scriptObjectAction.mockImplementation(async () => ({ ok: true, value: { text: 'USE [master]\nRESTORE DATABASE [Sales]\n\nGO\n', database: 'master', warnings: [] } as ActionScriptResult }))
  const { restore, documents, api } = fixture
  const id = restore.open(conn, database)
  const state = () => restore.get(id)!
  const scripts = () => api.scriptObjectAction.mock.calls.map(([request]) => request as RestoreRequest)
  const describes = () => api.describeObject.mock.calls.map(([request]) => request.restore)
  return { ...fixture, restore, documents, id, state, scripts, describes, clock, targetId }
}

describe('Restore Database as a document', () => {
  it('offers Script exactly while the restore can be scripted, and says why not', async () => {
    const { restore, id, connections } = opened()
    expect(restore.scriptBlocked(id)).toBe(noScriptNotice)
    await settled()
    expect(restore.scriptBlocked(id)).toBeUndefined()
    restore.updateDraft(id, { destination: '' })
    const reason = restore.scriptBlocked(id)
    expect(reason).toBeTruthy()
    expect(reason).not.toBe(noScriptNotice)
    restore.updateDraft(id, { destination: 'Sales_copy' })
    expect(restore.scriptBlocked(id)).toBeUndefined()
    connections.markLostBefore(2)
    expect(restore.scriptBlocked(id)).toBe(restoreServiceMessages.disconnected)
  })
  it('blocks Restore as teardown begins and keeps the loaded choices attached until completion', async () => {
    const f = opened('Sales', {}, true)
    await settled()
    const draft = f.state().draft
    expect(f.restore.canRun(f.id)).toBe(true)
    const operation = f.connectionTargets.beginDisconnect(f.targetId, crypto.randomUUID())!
    expect(f.restore.canRun(f.id)).toBe(false)
    expect(f.restore.context.getSnapshot().byDocument[f.id].runnable).toBe(false)
    await f.restore.run(f.id)
    expect(f.api.executeObjectAction).not.toHaveBeenCalled()
    expect(f.documents.get(f.id)).toMatchObject({ connectionId: conn, targetId: f.targetId })
    expect(f.state().draft).toBe(draft)
    f.connectionTargets.failDisconnect(operation)
    expect(f.restore.canRun(f.id)).toBe(true)
    expect(f.restore.context.getSnapshot().byDocument[f.id].runnable).toBe(true)
  })
  it('opens a tab, reads the server, the database\'s history and its full backup\'s files, and plans the last backup', async () => {
    const { documents, id, state, describes, api } = opened()
    expect(documents.active).toMatchObject({ id, kind: 'restoreDatabase', name: 'Restore Database - Sales', connectionId: conn, database: 'master', dirty: false })
    expect(state()).toMatchObject({ phase: 'loading', frame: { section: 'general', scriptOpen: false } })
    await settled()
    expect(describes()).toEqual([{ kind: 'history' }, { kind: 'history', database: 'Sales' }, { kind: 'historyFiles', setId: uuid(1) }])
    expect(state()).toMatchObject({ phase: 'ready', sets: 'ready', files: 'ready', draft: { source: 'database', database: 'Sales', destination: 'Sales', tailLog: true, leaveRestoring: true } })
    expect(draftPlan(state().draft!, state().facts).ids).toEqual([uuid(1), uuid(4), uuid(5)])
    // Each read went to the backend as the describe schema has it, under the restore deadline.
    for (const [request] of api.describeObject.mock.calls) expect(validateRequest('actions.describe', request)).toEqual(request)
  })
  it('scripts the restore through actions.script once the drawer opens: over the source with its tail-log backup, then as a copy with its files moved', async () => {
    const { restore, id, state, scripts, clock } = opened()
    await settled()
    restore.setFrame(id, setScriptOpen(state().frame, true))
    clock.advance(0)
    await settled()
    const [request] = scripts()
    expect(validateRequest('actions.script', request)).toEqual(request)
    expect(request).toMatchObject({ action: 'restore', target: { kind: 'database', name: 'Sales' }, identity: { id: 7, created: '2026-01-01T00:00:00.000' },
      restore: { sets: [{ id: uuid(1), devices: ['B:\\Backup\\Sales_full1.bak', 'B:\\Backup\\Sales_full2.bak'], file: 1, type: 'full', guid: uuid(1) }, { id: uuid(4), type: 'differential', guid: uuid(4) }, { id: uuid(5), file: 3, type: 'log', guid: uuid(5) }],
        relocate: [], replace: false, recovery: 'recovery', tailLog: { file: 'B:\\Backup\\Sales_LogBackup_2026-10-30_12-00-00.bak', noRecovery: true }, closeConnections: false } })
    expect(state().script).toEqual({ state: 'ready', text: 'USE [master]\nRESTORE DATABASE [Sales]\n\nGO\n' })
    // A copy: no tail-log backup (the destination is not the source), and the files go to the default folders under its name.
    restore.updateDraft(id, { destination: 'Sales_copy' })
    expect(state().draft).toMatchObject({ tailLog: false })
    clock.advance(restorePreviewDelayMs)
    await settled()
    const copy = scripts().at(-1)!
    expect(validateRequest('actions.script', copy)).toEqual(copy)
    expect(copy.identity).toBeUndefined()
    expect(copy.restore.tailLog).toBeUndefined()
    expect(copy.restore.relocate).toEqual([{ logical: 'Sales', physical: 'D:\\DATA\\Sales_copy.mdf' }, { logical: 'Sales_log', physical: 'L:\\LOG\\Sales_copy_log.ldf' }])
    // Relocate all files to folder keeps the names and changes the folders.
    restore.updateDraft(id, { relocate: true, dataFolder: 'E:\\Data', logFolder: 'F:\\Logs\\' })
    expect(fileRows(state().draft!, state().facts).map(item => item.restoreAs)).toEqual(['E:\\Data\\Sales_copy.mdf', 'F:\\Logs\\Sales_copy_log.ldf'])
  })
  it('refuses SQL Server\'s own databases as the destination in any case, says why (critic A19), and scripts nothing for them', async () => {
    const { restore, id, state, scripts, clock } = opened()
    await settled()
    restore.setFrame(id, setScriptOpen(state().frame, true))
    for (const name of ['MSDB', 'Master', 'TempDB']) {
      restore.updateDraft(id, { destination: name })
      expect(draftProblems(state().draft!, state().facts).general, name).toContain(restoreMessages.systemDatabase)
      expect(restoreRequest(state().draft!, state().facts, requestIds), name).toEqual({ problem: restoreMessages.systemDatabase })
    }
    restore.updateDraft(id, { destination: 'msdb' })
    clock.advance(restorePreviewDelayMs)
    await settled()
    expect(scripts().every(request => !['msdb', 'master', 'tempdb'].includes(request.target.name.toLowerCase()))).toBe(true)
    expect(state().script).toEqual({ state: 'idle', message: restoreMessages.systemDatabase })
    expect(draftProblems(state().draft!, state().facts).general).toContain(restoreMessages.systemDatabase)
  })
  it('restores to a point in time and follows Manual Selection, unchecking the sets that depend on one', async () => {
    const { restore, id, state } = opened()
    await settled()
    restore.updateDraft(id, { stopAt: '2026-10-29T21:05:43' })
    const ids = { connectionId: conn, requestId: '00000000-0000-4000-8000-000000000009' }
    const pointed = restoreRequest(state().draft!, state().facts, ids) as RestoreRequest
    expect(pointed.restore.sets.map(set => set.id)).toEqual([uuid(1), uuid(2), uuid(3)])
    expect(pointed.restore.stopAt).toBe('2026-10-29T21:05:43')
    expect(pointed.restore.sets.map(set => set.guid)).toEqual([uuid(1), uuid(2), uuid(3)])
    // A header without a BackupSetGUID sends no guid (not an undefined one), so the backend expects none at the position either.
    const unpinned = restoreRequest(state().draft!, { ...state().facts, sets: state().facts.sets.map(({ backupSetGuid: _, ...set }) => set) }, ids) as RestoreRequest
    expect(unpinned.restore.sets.every(set => !('guid' in set))).toBe(true)
    expect(validateRequest('actions.execute', unpinned)).toEqual(unpinned)
    restore.updateDraft(id, { stopAt: undefined })
    expect(state().draft!.stopAt).toBeUndefined()
    // The grid's checkboxes wait for Manual Selection, which starts from the plan the grid shows.
    expect(history.some(set => checkable(state().draft!, set))).toBe(false)
    restore.updateDraft(id, setManual(state().draft!, state().facts, true))
    expect(state().draft!.manual).toEqual([uuid(1), uuid(4), uuid(5)])
    expect(history.every(set => checkable(state().draft!, set))).toBe(true)
    // Unchecking the differential unchecks the log after it; checking log1 then makes a valid chain from the full.
    restore.updateDraft(id, toggleSet(state().draft!, state().facts, uuid(4), false))
    expect(draftPlan(state().draft!, state().facts)).toMatchObject({ ids: [uuid(1)], manual: true })
    restore.updateDraft(id, toggleSet(state().draft!, state().facts, uuid(2), true))
    expect(draftPlan(state().draft!, state().facts)).toEqual({ ids: [uuid(1), uuid(2)], manual: true })
    restore.updateDraft(id, toggleSet(state().draft!, state().facts, uuid(3), false))
    restore.updateDraft(id, toggleSet(state().draft!, state().facts, uuid(5), true))
    expect(draftPlan(state().draft!, state().facts).problem).toBe(restoreMessages.invalidPlan)
    expect('problem' in restoreRequest(state().draft!, state().facts, ids)).toBe(true)
    // Unchecking Manual Selection brings the planner's plan back.
    restore.updateDraft(id, setManual(state().draft!, state().facts, false))
    expect(draftPlan(state().draft!, state().facts)).toEqual({ ids: [uuid(1), uuid(4), uuid(5)], manual: false })
  })
  it('keeps a point in time under Manual Selection only when the checked sets stop at it, and says so otherwise', async () => {
    const { restore, id, state } = opened()
    await settled()
    restore.updateDraft(id, { manual: [uuid(1)] })
    // The Timeline then picks a point inside log2: the full alone cannot stop there, which is a problem, never a dropped point.
    restore.updateDraft(id, { stopAt: '2026-10-29T21:05:43' })
    expect(draftPlan(state().draft!, state().facts)).toEqual({ ids: [uuid(1)], problem: restoreMessages.notReached, manual: true })
    expect(draftProblems(state().draft!, state().facts).general).toContain(restoreMessages.notReached)
    expect(restoreRequest(state().draft!, state().facts, requestIds)).toEqual({ problem: restoreMessages.notReached })
    // Checking log1 and log2 reaches it: the request stops there.
    restore.updateDraft(id, { manual: [uuid(1), uuid(2), uuid(3)] })
    expect(draftPlan(state().draft!, state().facts)).toEqual({ ids: [uuid(1), uuid(2), uuid(3)], stopAt: '2026-10-29T21:05:43', manual: true })
    expect((restoreRequest(state().draft!, state().facts, requestIds) as RestoreRequest).restore.stopAt).toBe('2026-10-29T21:05:43')
    // With log2 unchecked, it no longer does.
    restore.updateDraft(id, { manual: [uuid(1), uuid(2)] })
    expect(draftPlan(state().draft!, state().facts).problem).toBe(restoreMessages.notReached)
    // A point at the full's own finish needs no log.
    restore.updateDraft(id, { manual: [uuid(1)], stopAt: '2026-10-29T21:05:40' })
    expect(draftPlan(state().draft!, state().facts)).toEqual({ ids: [uuid(1)], manual: true })
  })
  it('gives the Backup Timeline the points the document will accept, and the last backup taken whatever point is set', async () => {
    const { restore, id, state } = opened()
    await settled()
    const at = (second: number) => `2026-10-29T21:05:${String(second).padStart(2, '0')}`
    // A point already set no longer makes Last backup taken that point's plan's last log: the planner's last is log3 at :46.
    restore.updateDraft(id, { stopAt: at(43) })
    expect(lastBackupOf(state().draft!, state().facts)).toBe(at(46))
    restore.updateDraft(id, { manual: [uuid(1), uuid(2), uuid(3)] })
    expect(lastBackupOf(state().draft!, state().facts)).toBe(at(44))
    // Under Manual Selection the band is the stretch the checked sets' last log stops in, and only it (or a last base's finish) is allowed.
    expect(timelineCoverage(state().draft!, state().facts)).toEqual([{ from: at(41), to: at(44) }])
    expect([40, 41, 43, 44, 45, 46].map(second => timelinePointAllowed(state().draft!, state().facts, at(second)))).toEqual([false, true, true, true, false, false])
    restore.updateDraft(id, { manual: [uuid(1), uuid(4)] })
    expect(timelineCoverage(state().draft!, state().facts)).toEqual([])
    expect([40, 45, 46].map(second => timelinePointAllowed(state().draft!, state().facts, at(second)))).toEqual([false, true, false])
    // OK is allowed exactly where draftPlan then has no problem, for every valid selection and the planner alike.
    for (const manual of [undefined, [], [1], [1, 2], [1, 2, 3], [1, 2, 3, 5], [1, 4], [1, 4, 5]]) {
      restore.updateDraft(id, { manual: manual?.map(uuid), stopAt: undefined })
      const draft = state().draft!, facts = state().facts, covered = timelineCoverage(draft, facts)
      for (let second = 35; second <= 50; second++) {
        const plan = draftPlan({ ...draft, stopAt: at(second) }, facts), label = `${manual?.join() ?? 'planner'} @${second}`
        const accepted = plan.ids.length > 0 && !plan.problem
        expect(timelinePointAllowed(draft, facts, at(second), covered), label).toBe(accepted)
        if (covered.some(stretch => stretch.from <= at(second) && at(second) <= stretch.to)) expect(accepted, label).toBe(true)
      }
    }
  })
  it('disables the checkboxes of sets the planner never uses, with the reason', () => {
    const draft = { manual: [] } as unknown as RestoreDraft
    expect(setReason(history[0])).toBeUndefined()
    expect(setReason({ ...history[0], damaged: true })).toBe(restoreMessages.damaged)
    expect(setReason({ ...history[0], copyOnly: true })).toBe(restoreMessages.copyOnlyLog)
    expect(setReason({ ...history[4], type: 'file' })).toBe(restoreMessages.notPlanned)
    expect(setReason({ ...history[4], problem: restoreMessages.notDisk })).toBe(restoreMessages.notDisk)
    expect([history[0], { ...history[0], damaged: true }, { ...history[4], type: 'partial' as const }].map(set => checkable(draft, set))).toEqual([true, false, false])
  })
  it('scripts nothing while the plan\'s full backup\'s files are not read, as when their read fails after the full changes', async () => {
    const older = row(uuid(6), 'full0', 'full', 1, '30000001', '31000001', '30000001', '0', '21:05:30', ['B:\\Backup\\Sales_full0.bak'])
    const { restore, id, state, describes } = opened('Sales', { sets: [...history, older], failFiles: uuid(6) })
    await settled()
    expect(state().facts.filesFor).toBe(uuid(1))
    // The point at the older full's finish plans it alone; its files' read fails, so the newer full's files must not be used.
    restore.updateDraft(id, { stopAt: '2026-10-29T21:05:30' })
    await settled()
    expect(describes().at(-1)).toEqual({ kind: 'historyFiles', setId: uuid(6) })
    expect(draftPlan(state().draft!, state().facts).ids).toEqual([uuid(6)])
    expect(state()).toMatchObject({ files: 'failed', facts: { filesFor: uuid(1) } })
    expect(draftProblems(state().draft!, state().facts).files).toContain(restoreMessages.filesNotRead)
    expect(restoreRequest(state().draft!, state().facts, requestIds)).toEqual({ problem: restoreMessages.filesNotRead })
  })
  it('offers no tail-log backup over a destination in SIMPLE recovery, offline or restoring', async () => {
    for (const destination of [{ recoveryModel: 'SIMPLE' }, { state: 'OFFLINE' }, { state: 'RESTORING' }]) {
      const facts = { ...server, destinations: [{ ...server.destinations[0], ...destination }, server.destinations[1]] } as RestoreServerFacts
      const { restore, id, state } = opened('Sales', { server: facts })
      await settled()
      restore.updateDraft(id, { tailLog: true })
      expect(tailLogPossible(state().draft!, state().facts), JSON.stringify(destination)).toBe(false)
      const request = restoreRequest(state().draft!, state().facts, requestIds) as RestoreRequest
      expect(request.restore.tailLog, JSON.stringify(destination)).toBeUndefined()
    }
  })
  it('notes a destination the restore creates', async () => {
    const { restore, id, state } = opened()
    await settled()
    expect(destinationNote(state().draft!, state().facts)).toBeUndefined()
    restore.updateDraft(id, { destination: 'Sales_copy' })
    expect(destinationNote(state().draft!, state().facts)).toBe('Sales_copy does not exist yet: the restore creates it.')
    restore.updateDraft(id, { destination: 'MSDB' })
    expect(destinationNote(state().draft!, state().facts)).toBeUndefined()
  })
  it('restores msdb\'s backups as another database: system databases are refused only as the destination', async () => {
    const { restore, id, state } = opened('msdb')
    await settled()
    restore.updateDraft(id, { destination: 'msdb_copy' })
    expect(draftProblems(state().draft!, state().facts).general).not.toContain(restoreMessages.systemDatabase)
    const request = restoreRequest(state().draft!, state().facts, requestIds) as RestoreRequest
    expect(validateRequest('actions.script', request)).toEqual(request)
    expect(request.target.name).toBe('msdb_copy')
  })
  it('reads backup files from Device: the headers, then the full backup\'s files from its media', async () => {
    const { restore, id, state, describes } = opened()
    await settled()
    restore.updateDraft(id, { source: 'device', devices: ['B:\\Backup\\Sales_full1.bak', 'B:\\Backup\\Sales_full2.bak', 'B:\\Backup\\Sales_log.trn'] })
    await settled()
    expect(describes().slice(3)).toEqual([{ kind: 'devices', devices: ['B:\\Backup\\Sales_full1.bak', 'B:\\Backup\\Sales_full2.bak', 'B:\\Backup\\Sales_log.trn'] },
      { kind: 'mediaFiles', devices: ['B:\\Backup\\Sales_full1.bak', 'B:\\Backup\\Sales_full2.bak'], file: 1 }])
    expect(state()).toMatchObject({ sets: 'ready', files: 'ready', draft: { destination: 'Sales' } })
    expect(draftPlan(state().draft!, state().facts).ids).toEqual(['5:1', '2:1', '1:3'])
  })
  it('plans one database of media that hold several, chosen as Source › Device › Database', async () => {
    // One file holds Sales's full, HR's later full and Sales's log, whose LSNs overlap HR's: a chain never crosses databases.
    const hr = { ...media[4], id: '1:2', name: 'hr', database: 'HR', position: 2, finish: '2026-10-29T21:05:42' }
    const mixed = [{ ...media[4], id: '1:1', position: 1 }, hr, { ...media[3], id: '1:3', position: 3 }]
    const { restore, id, state, describes } = opened('Sales', { media: mixed })
    await settled()
    restore.updateDraft(id, { source: 'device', devices: ['B:\\Backup\\Mixed.bak'] })
    await settled()
    expect(deviceDatabases(state().facts)).toEqual(['Sales', 'HR'])
    expect(sourceSets(state().draft!, state().facts).map(set => set.id)).toEqual(['1:1', '1:3'])
    expect(draftPlan(state().draft!, state().facts).ids).toEqual(['1:1', '1:3'])
    restore.updateDraft(id, { deviceDatabase: 'HR' })
    await settled()
    expect(state().draft).toMatchObject({ deviceDatabase: 'HR', destination: 'HR' })
    expect(draftPlan(state().draft!, state().facts).ids).toEqual(['1:2'])
    expect(describes().at(-1)).toMatchObject({ kind: 'mediaFiles', file: 2 })
  })
  it('marks a Restore As path another database holds, or two files on one path', async () => {
    const { restore, id, state } = opened()
    await settled()
    restore.updateDraft(id, { destination: 'Sales_copy', restoreAs: { Sales: 'D:\\DATA\\Taken.mdf' } })
    expect(fileRows(state().draft!, state().facts)[0]).toMatchObject({ typed: true, problem: 'The file is in use by the database Other.' })
    restore.updateDraft(id, { restoreAs: { Sales: 'L:\\LOG\\Sales_copy_log.ldf' } })
    expect(fileRows(state().draft!, state().facts).map(item => item.problem)).toEqual(['Another file is restored to this path.', 'Another file is restored to this path.'])
    expect(draftProblems(state().draft!, state().facts).files).toHaveLength(2)
    // Forward-slash and backslash Windows spellings of the same file are detected as duplicates.
    restore.updateDraft(id, { restoreAs: { Sales: 'C:\\Data\\sales.mdf', Sales_log: 'C:/Data/sales.mdf' } })
    expect(fileRows(state().draft!, state().facts).map(item => item.problem)).toEqual(['Another file is restored to this path.', 'Another file is restored to this path.'])
    // A valid logical file name matching an Object.prototype property (e.g. constructor) does not break Restore As lookup.
    const protoFacts = { ...state().facts, files: [{ ...state().facts.files[0], logical: 'constructor' }] }
    const protoRow = fileRows({ ...state().draft!, restoreAs: {} }, protoFacts)[0]
    expect(protoRow.typed).toBe(false)
    expect(protoRow.problem).toBeUndefined()
    // When a later copy-only log is skipped, Restore to names the latest supported recovery point rather than calling the older set the last backup.
    const copyOnlyLog = { ...history[0], id: uuid(99), name: 'copy_log', firstLsn: '68800001', lastLsn: '70000001', checkpointLsn: '70000001', finish: '2026-10-29T21:06:00', start: '2026-10-29T21:06:00', copyOnly: true }
    const copyFacts = { ...state().facts, sets: [copyOnlyLog, ...state().facts.sets] }
    const copyDraft = { ...state().draft!, stopAt: undefined }
    expect(restoreToText(copyDraft, copyFacts, draftPlan(copyDraft, copyFacts))).toBe('Latest supported recovery point (2026-10-29 21:05:46; skips later copy-only log)')
    // Under Manual Selection, unchecking a later normal log does not mislabel the older set as the latest supported recovery point.
    const manualDraft = { ...copyDraft, manual: [history[2].id] }
    expect(restoreToText(manualDraft, copyFacts, draftPlan(manualDraft, copyFacts))).toBe('The last backup taken (2026-10-29 21:05:44)')
    // Mixed-slash UNC MOVE paths normalize to the same Windows path and are rejected as duplicates.
    expect(restoreOptionsProblems({
      sets: [{ id: history[2].id, devices: history[2].devices, file: 1, type: 'full' }],
      relocate: [{ logical: 'Sales', physical: '/\\files\\share\\same.mdf' }, { logical: 'Sales_log', physical: '\\\\files\\share\\same.mdf' }],
      replace: false, recovery: 'recovery', keepReplication: false, restrictedUser: false, closeConnections: false
    }).some(problem => problem.path === 'relocate')).toBe(true)
  })
  it('says when the server goes while it reads, and the test hook opens it only on a live connection', async () => {
    const { restore, state, connections } = opened()
    connections.markLostBefore(2)
    await settled()
    expect(state()).toMatchObject({ phase: 'loadFailed', error: { code: 'CONNECTION_LOST', message: restoreServiceMessages.disconnected } })
    expect(restoreTestHook(restore, connections).open('Sales')).toBeUndefined()
  })
  it('names the grid\'s sixteen columns as SSMS does (recalled), with a cell for each', () => {
    expect(setColumns).toEqual(['Restore', 'Name', 'Component', 'Type', 'Server', 'Database', 'Position', 'First LSN', 'Last LSN', 'Checkpoint LSN', 'Full LSN', 'Start Date', 'Finish Date', 'Size', 'User Name', 'Expiration'])
    expect(setCells(history[0])).toEqual(['log3', 'Database', 'Transaction Log', 'SQLHOST', 'Sales', '3', '56800001', '68800001', '68800001', '43200001', '2026-10-29 21:05:46', '2026-10-29 21:05:46', '2.00 MB', 'CONTOSO\\dba', ''])
    expect(setCells(history[0])).toHaveLength(setColumns.length - 1)
  })
  it('does not cancel or re-fire RESTORE FILELISTONLY on unrelated draft keystrokes while loading or after failure, and retries on Refresh or set change (H4)', async () => {
    const f = opened('Sales')
    let releaseFiles: (() => void) | undefined
    const fileCalls = () => f.describes().filter(item => item?.kind === 'historyFiles' || item?.kind === 'mediaFiles')
    await settled()
    // Switch to Device with a held mediaFiles read.
    f.api.describeObject.mockImplementation(async params => {
      const source = params.restore
      if (source?.kind === 'mediaFiles') {
        await new Promise<void>(resolve => { releaseFiles = resolve })
        return { ok: true, value: { elapsedMs: 1, restore: { files, filesTruncated: false } } as ActionDescribeResult }
      }
      if (source?.kind === 'devices') return { ok: true, value: { elapsedMs: 1, restore: { server, sets: media, setsTruncated: false } } as ActionDescribeResult }
      return { ok: true, value: { elapsedMs: 1, restore: { server, historyDatabases: ['Sales'], sets: history, setsTruncated: false } } as ActionDescribeResult }
    })
    const beforeFiles = fileCalls().length
    f.restore.updateDraft(f.id, { source: 'device', devices: ['B:\\Backup\\Sales.bak'] })
    await settled()
    expect(f.state().files).toBe('loading')
    expect(fileCalls().length).toBe(beforeFiles + 1)
    f.api.cancelObjectActions.mockClear()
    // Typing Destination or toggling options while FILELISTONLY is in flight must not cancel or restart it.
    f.restore.updateDraft(f.id, { destination: 'Sales_1' })
    f.restore.updateDraft(f.id, { destination: 'Sales_12' })
    f.restore.updateDraft(f.id, { replace: true })
    await settled()
    expect(fileCalls().length).toBe(beforeFiles + 1)
    expect(f.api.cancelObjectActions).not.toHaveBeenCalled()
    releaseFiles?.()
    await settled()
    expect(f.state().files).toBe('ready')
    // When FILELISTONLY fails, typing unrelated draft fields must not hammer the server; explicit Refresh retries.
    let shouldFail = true
    f.api.describeObject.mockImplementation(async params => {
      const source = params.restore
      if (source?.kind === 'mediaFiles') {
        if (shouldFail) return { ok: true, value: { elapsedMs: 1, error: { code: 'SQL_ERROR', message: 'FILELISTONLY failed.' } } as ActionDescribeResult }
        return { ok: true, value: { elapsedMs: 1, restore: { files, filesTruncated: false } } as ActionDescribeResult }
      }
      return { ok: true, value: { elapsedMs: 1, restore: { server, sets: media, setsTruncated: false } } as ActionDescribeResult }
    })
    f.restore.refresh(f.id)
    await settled()
    expect(f.state().files).toBe('failed')
    const afterFail = fileCalls().length
    f.restore.updateDraft(f.id, { destination: 'Sales_new' })
    f.restore.updateDraft(f.id, { restrictedUser: true })
    await settled()
    expect(fileCalls().length).toBe(afterFail)
    shouldFail = false
    f.restore.refresh(f.id)
    await settled()
    expect(fileCalls().length).toBe(afterFail + 1)
    expect(f.state().files).toBe('ready')
  })
  it('refreshes server facts when refreshing in Device mode with or without devices (H4)', async () => {
    const f = opened('Sales')
    await settled()
    let currentServer: RestoreServerFacts = server
    f.api.describeObject.mockImplementation(async params => {
      const source = params.restore
      if (source?.kind === 'devices') return { ok: true, value: { elapsedMs: 1, restore: { server: currentServer, sets: media, setsTruncated: false } } as ActionDescribeResult }
      if (source?.kind === 'mediaFiles') return { ok: true, value: { elapsedMs: 1, restore: { files, filesTruncated: false } } as ActionDescribeResult }
      return { ok: true, value: { elapsedMs: 1, restore: { server: currentServer, historyDatabases: ['Sales'], sets: history, setsTruncated: false } } as ActionDescribeResult }
    })
    f.restore.updateDraft(f.id, { source: 'device', devices: ['B:\\Backup\\Sales.bak'] })
    await settled()
    expect(f.state().facts.server?.destinations.map(d => d.name)).toEqual(['Sales', 'model'])
    // Server gains a new database while in Device mode; Refresh must pick up the updated server facts.
    currentServer = {
      ...server,
      destinations: [...server.destinations, { name: 'FreshDb', id: 9, created: '2026-02-01T00:00:00.000', state: 'ONLINE', recoveryModel: 'FULL', sessions: 0 }]
    }
    f.restore.refresh(f.id)
    await settled()
    expect(f.state().facts.server?.destinations.map(d => d.name)).toEqual(['Sales', 'model', 'FreshDb'])
    // Refresh in Device mode with no devices selected still refreshes server facts and clears any stale error on success.
    let failServer = true
    f.api.describeObject.mockImplementation(async params => {
      const source = params.restore
      if (failServer && source?.kind === 'history') return { ok: true, value: { elapsedMs: 1, error: { code: 'SQL_ERROR', message: 'Transient error.' } } as ActionDescribeResult }
      return { ok: true, value: { elapsedMs: 1, restore: { server: currentServer, historyDatabases: ['Sales'], sets: history, setsTruncated: false } } as ActionDescribeResult }
    })
    f.restore.updateDraft(f.id, { devices: [] })
    await settled()
    f.restore.refresh(f.id)
    await settled()
    expect(f.state().error?.message).toBe('Transient error.')
    failServer = false
    currentServer = {
      ...currentServer,
      destinations: [...currentServer.destinations, { name: 'AfterEmpty', id: 10, created: '2026-03-01T00:00:00.000', state: 'ONLINE', recoveryModel: 'FULL', sessions: 0 }]
    }
    f.restore.refresh(f.id)
    await settled()
    expect(f.state().error).toBeUndefined()
    expect(f.state().facts.server?.destinations.map(d => d.name)).toEqual(['Sales', 'model', 'FreshDb', 'AfterEmpty'])
  })
})

describe('the Backup Timeline', () => {
  it('keeps server-local times on a zone-free clock and moves the point by a minute, or an hour with Shift', () => {
    const at = timeMs('2026-10-29T21:05:43')!
    expect(timeText(at)).toBe('2026-10-29T21:05:43')
    expect([timeMs('2026-02-30T00:00:00'), timeMs('2026-10-29 21:05:43')]).toEqual([undefined, undefined])
    // A year Date.UTC would read as 19xx (one still being typed, 0002) is refused, not moved to 1902.
    expect(timeMs('0002-10-29T00:00:00')).toBeUndefined()
    expect(timeText(timeMs('1902-10-29T00:00:00')!)).toBe('1902-10-29T00:00:00')
    const span = timelineWindow(history, 'hour')
    expect([timeText(span.from), timeText(span.to)]).toEqual(['2026-10-29T20:05:46', '2026-10-29T21:05:46'])
    expect(timeText(stepPoint('ArrowRight', false, at, span)!)).toBe('2026-10-29T21:06:43')
    expect(timeText(stepPoint('ArrowLeft', true, at, span)!)).toBe('2026-10-29T20:05:43')
    expect(timeText(stepPoint('Home', false, at, span)!)).toBe('2026-10-29T20:05:46')
    expect(stepPoint('a', false, at, span)).toBeUndefined()
    // A point after the last backup moves the window's end with it.
    expect(timeText(timelineWindow(history, 'day', timeMs('2026-10-30T09:00:00')).to)).toBe('2026-10-30T09:00:00')
    // A point before the interval (a Manual Selection's older sets) ends the window there, so it still shows; one inside keeps the last backup's end.
    expect(timeText(timelineWindow(history, 'hour', timeMs('2026-10-29T19:00:00')).to)).toBe('2026-10-29T19:00:00')
    expect(timeText(timelineWindow(history, 'hour', timeMs('2026-10-29T20:30:00')).to)).toBe('2026-10-29T21:05:46')
    // Once open, the window stays while the point moves inside it, and slides only as far as the point leaves it, either way.
    const open = { from: timeMs('2026-10-29T20:00:00')!, to: timeMs('2026-10-29T21:00:00')! }, text = (window: { from: number, to: number }) => [timeText(window.from), timeText(window.to)]
    expect(followPoint(open, timeMs('2026-10-29T20:30:00')!)).toEqual(open)
    expect(followPoint(open, open.from)).toEqual(open)
    expect(text(followPoint(open, timeMs('2026-10-29T19:59:00')!))).toEqual(['2026-10-29T19:59:00', '2026-10-29T20:59:00'])
    expect(text(followPoint(open, timeMs('2026-10-29T21:01:00')!))).toEqual(['2026-10-29T20:01:00', '2026-10-29T21:01:00'])
    // The logs cover from the full backup's finish to the last log's, as one stretch at the end of an hour's window.
    const stretches = coverage(history, span)
    expect(stretches).toHaveLength(1)
    expect(stretches[0].to).toBe(1)
    expect(stretches[0].from).toBeCloseTo(1 - 6 / 3600, 6)
  })
})
