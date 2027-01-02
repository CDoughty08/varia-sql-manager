import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import type { RecoveryEntry } from '../src/shared/contracts'
import { savedAgo } from '../src/renderer/src/services/recovery'
import { queryConnectHints } from '../src/renderer/src/connect-form'
import { connectionDefaults } from '../src/shared/connections'
import { keptSession } from '../src/renderer/src/services/session'
import { deferred } from './fixtures/documents'
import { connectionInfo, connectionOptions, workbenchFixture } from './fixtures/workbench'

const minute = 60_000
const entry = (id: string, name: string, patch: Partial<RecoveryEntry> = {}): RecoveryEntry => ({ id, name, kind: 'sql', savedAt: '2026-10-19T09:00:00.000Z', characters: 10, ...patch })
/** A query with unsaved changes: opened clean, then edited. */
function dirtyQuery(fixture: ReturnType<typeof workbenchFixture>, text = 'SELECT 2', name = 'SQLQuery2.sql') {
  const document = fixture.documents.create(name, 'SELECT 1', 'master')
  fixture.model(document.id).edit(text)
  return document.id
}
/** The timer's flush and the calls queued behind it have finished: each awaits only answers that are already there. */
async function settled(_fixture: ReturnType<typeof workbenchFixture>) { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }

describe('AutoRecover in the workbench', () => {
  it('saves, every 5 minutes, each query with unsaved changes whose text changed since its last copy', async () => {
    const fixture = workbenchFixture()
    try {
      const { api, documents, recoveryTimers } = fixture
      fixture.connect(connectionInfo('c1'))
      documents.create('clean.sql', 'SELECT 0', 'master')
      const id = dirtyQuery(fixture, 'SELECT 2\r\nGO')
      fixture.targets.update(id, { connectionId: 'c1', database: 'Sales' })
      recoveryTimers.advance(5 * minute - 1)
      await settled(fixture)
      expect(api.writeRecovery).not.toHaveBeenCalled()
      recoveryTimers.advance(1)
      await settled(fixture)
      expect(api.writeRecovery).toHaveBeenCalledTimes(1)
      const [record] = api.writeRecovery.mock.calls[0]
      expect(record).toEqual({ id: expect.any(String), name: 'SQLQuery2.sql', kind: 'sql', eol: 'lf', server: 'c1.example', database: 'Sales', text: 'SELECT 2\r\nGO' })
      // Unchanged since: nothing is written again.
      recoveryTimers.advance(5 * minute)
      await settled(fixture)
      expect(api.writeRecovery).toHaveBeenCalledTimes(1)
      // Changed: the same copy is replaced.
      fixture.model(id).edit('SELECT 3')
      recoveryTimers.advance(5 * minute)
      await settled(fixture)
      expect(api.writeRecovery).toHaveBeenCalledTimes(2)
      expect(api.writeRecovery.mock.calls[1][0]).toMatchObject({ id: record.id, text: 'SELECT 3' })
      expect([...api.written.keys()]).toEqual([record.id])
    } finally { fixture.dispose() }
  })

  it('saves every unsaved query at once when main says Windows is ending the session, whatever the interval', async () => {
    const fixture = workbenchFixture()
    try {
      const { api, commands } = fixture
      dirtyQuery(fixture, 'SELECT 7 AS before_shutdown')
      // A native dialog (a close prompt) may be open: main's command still runs.
      expect(await commands.execute('file.autoRecoverNow', undefined, 'menu')).toBe(true)
      await settled(fixture)
      expect(api.writeRecovery.mock.calls.map(([record]) => record.text)).toEqual(['SELECT 7 AS before_shutdown'])
    } finally { fixture.dispose() }
  })

  it('deletes a copy once its query is saved, changed back, or closed', async () => {
    const fixture = workbenchFixture()
    try {
      const { api, documents, files } = fixture
      const saved = dirtyQuery(fixture), reverted = dirtyQuery(fixture), closed = dirtyQuery(fixture)
      await fixture.recovery.flush()
      expect(api.written.size).toBe(3)
      await files.save(saved)
      await settled(fixture)
      expect(api.written.size).toBe(2)
      fixture.model(reverted).undo()
      expect(documents.get(reverted)?.dirty).toBe(false)
      await settled(fixture)
      expect(api.written.size).toBe(1)
      await files.close(closed)
      expect(documents.get(closed)).toBeUndefined()
      await settled(fixture)
      expect(api.written.size).toBe(0)
      expect(api.discardRecovery).toHaveBeenCalledTimes(3)
    } finally { fixture.dispose() }
  })

  it('deletes a copy written while its query was being saved, after the write', async () => {
    const fixture = workbenchFixture()
    try {
      const { api, files } = fixture
      const id = dirtyQuery(fixture)
      const write = deferred<Awaited<ReturnType<typeof api.writeRecovery>>>()
      api.writeRecovery.mockImplementationOnce(async record => { api.written.set(record.id, record); return write.promise })
      const flushing = fixture.recovery.flush()
      await files.save(id)
      expect(api.discardRecovery).not.toHaveBeenCalled()
      write.resolve({ ok: true, value: undefined })
      await flushing
      await settled(fixture)
      expect(api.discardRecovery).toHaveBeenCalledTimes(1)
      expect(api.written.size).toBe(0)
    } finally { fixture.dispose() }
  })

  it('writes nothing while Options turns it off, deletes this page\'s copies then, and follows a new interval', async () => {
    const fixture = workbenchFixture()
    try {
      const { api, settings, recoveryTimers } = fixture
      const id = dirtyQuery(fixture)
      await fixture.recovery.flush()
      expect(api.written.size).toBe(1)
      await settings.update({ 'environment.autoRecover.enabled': false })
      await settled(fixture)
      expect(api.written.size).toBe(0)
      fixture.model(id).edit('SELECT 9')
      recoveryTimers.advance(60 * minute)
      await fixture.recovery.flush()
      expect(api.writeRecovery).toHaveBeenCalledTimes(1)
      expect(recoveryTimers.pending.size).toBe(0)
      // Back on, every minute: the interval counts from the change.
      await settings.update({ 'environment.autoRecover.enabled': true, 'environment.autoRecover.intervalMinutes': 1 })
      recoveryTimers.advance(minute)
      await settled(fixture)
      expect(api.writeRecovery).toHaveBeenCalledTimes(2)
      expect(recoveryTimers.pending.size).toBe(1)
      await settings.update({ 'environment.autoRecover.intervalMinutes': 10 })
      fixture.model(id).edit('SELECT 10')
      recoveryTimers.advance(9 * minute)
      await settled(fixture)
      expect(api.writeRecovery).toHaveBeenCalledTimes(2)
      recoveryTimers.advance(minute)
      await settled(fixture)
      expect(api.writeRecovery).toHaveBeenCalledTimes(3)
      expect(recoveryTimers.pending.size).toBe(1)
    } finally { fixture.dispose() }
  })

  it('reports the first failed write of a session as a warning, and keeps saving', async () => {
    const fixture = workbenchFixture()
    try {
      const { api, commands, recoveryTimers } = fixture
      const id = dirtyQuery(fixture)
      api.writeRecovery.mockResolvedValueOnce({ ok: false, error: 'AutoRecover keeps at most 64 documents (256 MB).' }).mockResolvedValueOnce({ ok: false, error: 'Disk full.' })
      recoveryTimers.advance(5 * minute)
      await settled(fixture)
      expect(commands.getSnapshot()).toEqual({ error: 'AutoRecover could not save SQLQuery2.sql: AutoRecover keeps at most 64 documents (256 MB).', kind: 'warning' })
      commands.clearError()
      // The next try fails too, silently; the one after succeeds.
      recoveryTimers.advance(5 * minute)
      await settled(fixture)
      expect(api.writeRecovery).toHaveBeenCalledTimes(2)
      expect(api.written.size).toBe(0)
      recoveryTimers.advance(5 * minute)
      await settled(fixture)
      expect(api.writeRecovery).toHaveBeenCalledTimes(3)
      expect(commands.getSnapshot().error).toBe('')
      expect(api.written.size).toBe(1)
      fixture.model(id).edit('SELECT 4')
      api.writeRecovery.mockRejectedValueOnce(new Error('IPC closed.'))
      await fixture.recovery.flush()
      expect(commands.getSnapshot().error).toBe('')
    } finally { fixture.dispose() }
  })

  it('stops once the window is closing, and a page that unloads deletes nothing', async () => {
    const fixture = workbenchFixture()
    try {
      const { api, documents, files } = fixture
      const id = dirtyQuery(fixture)
      await fixture.recovery.flush()
      files.exiting = true
      fixture.model(id).edit('SELECT 5')
      await fixture.recovery.flush()
      expect(api.writeRecovery).toHaveBeenCalledTimes(1)
      // A reload or a crash's reload disposes the workbench, closing its documents: the copies stay to be offered.
      fixture.recovery.dispose()
      documents.dispose()
      expect(api.discardRecovery).not.toHaveBeenCalled()
      expect(api.written.size).toBe(1)
    } finally { fixture.dispose() }
    // The workbench disposes AutoRecover before the documents, whose disposal closes every query.
    const workbench = readFileSync('src/renderer/src/core/workbench.ts', 'utf8')
    expect(workbench.indexOf('recovery.dispose()')).toBeGreaterThan(0)
    expect(workbench.indexOf('recovery.dispose()')).toBeLessThan(workbench.indexOf('documents.dispose()'))
  })

  it.each([true, false])('recovers in the restored tab with one Undo, preserving its file (%s)', async linked => {
    const id = crypto.randomUUID(), name = 'Orders.sql'
    const file = linked ? { id: crypto.randomUUID(), path: 'C:/Queries/Orders.sql', name, encoding: 'utf8' as const, readOnly: false } : undefined
    const fixture = workbenchFixture({ recovery: [entry(id, name, file ? { path: file.path } : {})] })
    try {
      const { api, documents, recovery } = fixture
      const original = documents.reopen({ kind: 'sql', name, text: 'older', file, dirty: true, eol: 'lf', pinned: true })
      recovery.resumeSession(original.id, id, 'pending')
      api.texts.set(id, { text: 'latest\r\nchange', eol: 'crlf', file })
      await recovery.start()
      await recovery.flush()
      expect(api.writeRecovery).not.toHaveBeenCalled()
      await recovery.recover([id])
      expect(documents.getSnapshot().documents).toHaveLength(1)
      expect(documents.get(original.id)).toMatchObject({ name, dirty: true, pinned: true })
      expect(documents.get(original.id)?.file).toEqual(file)
      expect(documents.getText(original.id)).toBe('latest\r\nchange')
      fixture.model(original.id).undo()
      expect(documents.getText(original.id)).toBe('older')
      await recovery.flush()
      expect(api.writeRecovery).toHaveBeenCalledWith(expect.objectContaining({ id, text: 'older' }))
    } finally { fixture.dispose() }
  })

  it.each(['match', 'different account', 'server', 'database', 'legacy copy'])('only keeps the restored association on an exact target match (%s)', async change => {
    const id = crypto.randomUUID(), targetId = crypto.randomUUID(), handle = crypto.randomUUID(), name = 'Orders.sql'
    const fixture = workbenchFixture({ recovery: [entry(id, name)] })
    try {
      const { api, documents, recovery } = fixture
      const attempt = fixture.connections.beginConnect(connectionOptions, 1, targetId)!
      expect(fixture.connections.accept({ ...connectionInfo(handle), server: connectionOptions.server }, connectionOptions, targetId,
        { principal: { provider: 'sqlserver', authentication: 'sql', id: 'reader' } }, attempt).status).toBe('accepted')
      const tab = documents.reopen({ kind: 'sql', name, text: 'old', dirty: true, eol: 'lf' })
      documents.update(tab.id, { connectionId: handle, targetId, database: 'Sales', attachWanted: true })
      const server = change === 'server' ? 'other.example' : connectionOptions.server
      const database = change === 'database' ? 'sales' : 'Sales'
      recovery.resumeSession(tab.id, id, 'pending')
      api.texts.set(id, { text: 'latest', server, database,
        targetId: change === 'different account' ? crypto.randomUUID() : change === 'legacy copy' ? undefined : targetId })
      await recovery.recover([id])
      const recovered = documents.get(tab.id)!
      expect(documents.getText(tab.id)).toBe('latest')
      expect(recovered.database).toBe(database)
      if (change === 'match') {
        expect(recovered).toMatchObject({ connectionId: handle, targetId, attachWanted: true })
        expect(queryConnectHints(recovered, connectionDefaults('win32'))).toBeUndefined()
      } else {
        expect(recovered.connectionId).toBeUndefined()
        expect(recovered.targetId).toBeUndefined()
        expect(recovered.lastServer).toBe(server)
        expect(queryConnectHints(recovered, connectionDefaults('win32'))).toEqual({ ...connectionDefaults('win32'), server, database })
      }
      await recovery.flush()
      expect(api.written.get(id)).toMatchObject({ server, database })
      expect(api.written.get(id)?.targetId).toBe(change === 'match' ? targetId : undefined)
    } finally { fixture.dispose() }
  })

  it('offers the project and dataset on a standalone recovered BigQuery query without attaching it', async () => {
    const id = crypto.randomUUID(), name = 'Warehouse.sql'
    const fixture = workbenchFixture({ recovery: [entry(id, name)] })
    try {
      const { api, documents, recovery } = fixture
      api.texts.set(id, { provider: 'bigquery', targetId: crypto.randomUUID(), server: 'my-project', database: 'Sales' })
      await recovery.recover([id])
      const tab = documents.get(documents.getSnapshot().activeId)!
      expect(tab.targetId).toBeUndefined()
      expect(queryConnectHints(tab, connectionDefaults('win32'))).toMatchObject({ provider: 'bigquery', project: 'my-project', dataset: 'Sales' })
    } finally { fixture.dispose() }
  })

  it('keeps the same file after an engine change without running recovered text on the old connection', async () => {
    const id = crypto.randomUUID(), name = 'Orders.sql', jobKey = crypto.randomUUID()
    const file = { id: crypto.randomUUID(), path: 'C:/Queries/Orders.sql', name, encoding: 'utf8' as const, readOnly: false }
    const fixture = workbenchFixture({ recovery: [entry(id, name, { path: file.path })] })
    try {
      const { api, documents, recovery } = fixture
      fixture.connect(connectionInfo('prod'))
      const tab = documents.reopen({ kind: 'sql', name, text: 'old', file, dirty: true, eol: 'lf' })
      documents.update(tab.id, { connectionId: 'prod', targetId: 'prod-target', attachWanted: true, database: 'Production' })
      recovery.resumeSession(tab.id, id, 'pending')
      api.texts.set(id, { text: 'SELECT 42', eol: 'lf', file, provider: 'bigquery', jobKey })
      await recovery.recover([id])
      expect(documents.getSnapshot().documents).toHaveLength(1)
      expect(documents.get(tab.id)).toMatchObject({ file, provider: 'bigquery', jobKey, database: '', dirty: true })
      expect(documents.get(tab.id)?.connectionId).toBeUndefined()
      expect(documents.get(tab.id)?.targetId).toBeUndefined()
      expect(documents.get(tab.id)?.attachWanted).toBeUndefined()
      expect(documents.getText(tab.id)).toBe('SELECT 42')
      await fixture.files.save(tab.id)
      expect(api.saveSqlFile).toHaveBeenCalledWith(expect.objectContaining({ fileId: file.id, content: 'SELECT 42', saveAs: false }))
    } finally { fixture.dispose() }
  })

  it('leaves a blocked query pending while recovering the other selected copies', async () => {
    const id = crypto.randomUUID(), name = 'Orders.sql', other = crypto.randomUUID()
    const fixture = workbenchFixture({ recovery: [entry(id, name), entry(other, 'Other.sql')] })
    try {
      const { api, documents, recovery } = fixture
      fixture.connect(connectionInfo('prod'))
      const tab = documents.reopen({ kind: 'sql', name, text: 'old', dirty: true, eol: 'lf' })
      documents.update(tab.id, { connectionId: 'prod' })
      recovery.resumeSession(tab.id, id, 'pending')
      api.closeQuerySession.mockResolvedValueOnce({ ok: false, error: 'Session still active' })
      await recovery.recover([id, other])
      expect(api.takeRecovery.mock.calls).toEqual([[other]])
      expect(documents.getText(tab.id)).toBe('old')
      expect(recovery.getSnapshot().entries.map(item => item.id)).toEqual([id])
    } finally { fixture.dispose() }
  })

  it('replaces live multi-server targets with the recovered hints only', async () => {
    const id = crypto.randomUUID(), name = 'Many.sql'
    const fixture = workbenchFixture({ recovery: [entry(id, name)] })
    try {
      const { api, documents, recovery } = fixture
      const tab = documents.openMultiQuery({ name, sql: 'old', mode: 'same', unsaved: true, targets: [
        { provider: 'sqlserver', connectionId: 'prod', targetId: 'prod-target', database: 'Prod', enabled: true }
      ] })
      recovery.resumeSession(tab.id, id, 'pending')
      const hints = [{ provider: 'sqlserver' as const, lastServer: 'Test', database: 'Test', enabled: true }]
      api.texts.set(id, { text: 'new', multiMode: 'same', multiTargets: hints })
      await recovery.recover([id])
      expect(documents.getSnapshot().documents).toHaveLength(1)
      expect(documents.get(tab.id)?.multiTargets).toEqual(hints)
      expect(documents.getText(tab.id)).toBe('new')
    } finally { fixture.dispose() }
  })

  it('updates the restored session only after Save or explicit Close, including Don’t Save', async () => {
    const fixture = workbenchFixture()
    try {
      const { api, documents, recovery, files } = fixture
      const recoveryId = crypto.randomUUID(), name = 'saved.sql'
      const file = { id: crypto.randomUUID(), path: 'C:/saved.sql', name, encoding: 'utf8' as const, readOnly: false }
      const tab = documents.reopen({ kind: 'sql', name, text: 'earlier', dirty: true, file, eol: 'lf' })
      recovery.resumeSession(tab.id, recoveryId, 'new')
      fixture.model(tab.id).edit('later')
      api.saveSqlFile.mockResolvedValueOnce({ ok: true, value: null })
      await files.save(tab.id)
      expect(api.settleSessionDocument).not.toHaveBeenCalled()
      api.saveSqlFile.mockResolvedValueOnce({ ok: true, value: { ...file } })
      await files.save(tab.id)
      const saved = { recoveryId, fileId: file.id, query: { database: 'master' } }
      expect(api.settleSessionDocument.mock.calls).toEqual([[saved]])
      fixture.model(tab.id).edit('discard')
      api.confirmClose.mockResolvedValueOnce({ ok: true, value: 'discard' })
      await files.close(tab.id)
      expect(api.settleSessionDocument.mock.calls).toEqual([[saved], [{ recoveryId }]])
    } finally { fixture.dispose() }
  })

  it('backs up edits after postponing recovery and rebinds them for another crash on discard', async () => {
    const id = crypto.randomUUID(), name = 'Late.sql'
    const fixture = workbenchFixture({ recovery: [entry(id, name)] })
    try {
      const { api, documents, recovery } = fixture
      const tab = documents.reopen({ kind: 'sql', name, text: 'saved session', dirty: true, eol: 'lf' })
      recovery.resumeSession(tab.id, id, 'pending')
      await recovery.start()
      recovery.closeDialog()
      fixture.model(tab.id).edit('edit after restart')
      await recovery.flush()
      const fresh = recovery.copyId(tab.id)!
      expect(fresh).not.toBe(id)
      expect(api.written.get(fresh)?.text).toBe('edit after restart')
      expect(api.written.has(id)).toBe(false)
      await recovery.discard([id])
      expect(api.written.has(fresh)).toBe(false)
      expect(api.written.get(id)?.text).toBe('edit after restart')
      expect(recovery.copyId(tab.id)).toBe(id)
    } finally { fixture.dispose() }
  })

  it('reserves an id even before the first timer and reuses it for edits after restore', async () => {
    const fixture = workbenchFixture()
    try {
      const { api, documents, recovery } = fixture
      const tabId = dirtyQuery(fixture)
      const capture = () => keptSession(documents, () => undefined, { recoveryId: tab => recovery.sessionId(tab) }).session.documents[0].recoveryId
      const id = capture()
      expect(id).toBeTruthy()
      expect(capture()).toBe(id)
      await recovery.flush()
      expect(api.writeRecovery).toHaveBeenCalledWith(expect.objectContaining({ id }))
      const restored = documents.create('After.sql', 'clean', 'master')
      const fresh = crypto.randomUUID()
      recovery.resumeSession(restored.id, fresh, 'new')
      expect(recovery.reloadId(restored.id)).toBe(fresh)
      fixture.model(tabId).edit('other')
      fixture.model(restored.id).edit('dirty')
      await recovery.flush()
      expect(api.writeRecovery).toHaveBeenCalledWith(expect.objectContaining({ id: fresh, text: 'dirty' }))
    } finally { fixture.dispose() }
  })

  it('refreshes an owned pre-reload copy at the next timer tick without another edit', async () => {
    const fixture = workbenchFixture()
    try {
      const { api, documents, recovery } = fixture
      const tab = documents.reopen({ kind: 'sql', name: 'Orders.sql', text: 'edited before reload', dirty: true, eol: 'lf' })
      const id = crypto.randomUUID()
      recovery.resumeSession(tab.id, id)
      await recovery.flush()
      expect(api.written.get(id)?.text).toBe('edited before reload')
    } finally { fixture.dispose() }
  })

  it('offers what earlier pages left, opens the selected ones as unsaved queries, and discards the rest', async () => {
    const fixture = workbenchFixture({ recovery: [entry('r1', 'orders.sql', { path: 'C:\\Queries\\orders.sql' }), entry('r2', 'SQLQuery3.sql'), entry('r3', 'value.xml', { kind: 'xml' })] })
    try {
      const { api, documents, context, commands, recovery } = fixture
      const file = { id: crypto.randomUUID(), name: 'orders.sql', path: 'C:\\Queries\\orders.sql', encoding: 'utf16le' as const, readOnly: false }
      api.texts.set('r1', { text: 'SELECT 1\r\nGO', eol: 'crlf', file })
      expect(context.getState().hasRecoveryFiles).toBe(false)
      expect(commands.isEnabled('file.recoverUnsaved')).toBe(false)
      await recovery.start()
      expect(recovery.getSnapshot()).toMatchObject({ open: true, entries: [{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }] })
      expect(context.getState().hasRecoveryFiles).toBe(true)
      recovery.closeDialog()
      await recovery.recover(['r1', 'r3'])
      const opened = documents.getSnapshot().documents
      expect(opened.map(document => [document.name, document.dirty, document.connectionId, document.kind, document.file?.id])).toEqual([
        ['orders.sql', true, undefined, undefined, file.id], ['value.xml', true, undefined, 'xml', undefined]
      ])
      expect(fixture.model(opened[0].id).getValue()).toBe('SELECT 1\r\nGO')
      expect(fixture.model(opened[0].id).getEOL()).toBe('\r\n')
      // The file stays registered for its tab.
      expect(api.releaseSqlFile).not.toHaveBeenCalled()
      expect(recovery.getSnapshot().entries.map(item => item.id)).toEqual(['r2'])
      // A recovered query keeps its copy until it is saved: the same record, not a new one.
      await fixture.recovery.flush()
      expect(api.writeRecovery).not.toHaveBeenCalled()
      fixture.model(opened[1].id).edit('<changed/>')
      await fixture.recovery.flush()
      expect(api.writeRecovery.mock.calls.map(([record]) => [record.id, record.kind])).toEqual([['r3', 'xml']])
      await fixture.files.save(opened[0].id)
      await settled(fixture)
      expect(api.discardRecovery).toHaveBeenCalledWith(['r1'])
      // File › Recover Unsaved Documents… lists again and shows the rest; Discard deletes them for good.
      expect(await commands.execute('file.recoverUnsaved', undefined, 'palette')).toBe(true)
      expect(recovery.getSnapshot().open).toBe(true)
      await recovery.discard(['r2'])
      expect(recovery.getSnapshot().entries).toEqual([])
      expect(context.getState().hasRecoveryFiles).toBe(false)
      expect(commands.isEnabled('file.recoverUnsaved')).toBe(false)
    } finally { fixture.dispose() }
  })

  it('rewrites an AutoRecover copy when the tab name or database changes without a text edit', async () => {
    const fixture = workbenchFixture()
    try {
      const { api, documents, recovery, targets } = fixture
      fixture.connect(connectionInfo('c1'))
      const tab = documents.create('before.sql', 'SELECT 1', 'Sales', 'c1')
      fixture.model(tab.id).edit('SELECT 2')
      await recovery.flush()
      expect(api.writeRecovery).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'before.sql', server: 'c1.example', database: 'Sales', text: 'SELECT 2' }))
      documents.rename(tab.id, 'after.sql')
      targets.changeDatabase(tab.id, 'Payroll')
      await recovery.flush()
      expect(api.writeRecovery).toHaveBeenCalledTimes(2)
      expect(api.writeRecovery).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'after.sql', server: 'c1.example', database: 'Payroll', text: 'SELECT 2' }))
      // A second flush with unchanged metadata is a no-op.
      await recovery.flush()
      expect(api.writeRecovery).toHaveBeenCalledTimes(2)
      // Resuming a copy after a reload (without verified metadata) refreshes the same copy on the next flush.
      const reloaded = documents.create('renamed.sql', 'SELECT 2', 'Payroll', 'c1', true)
      recovery.resume(reloaded.id, 'r-reloaded')
      await recovery.flush()
      expect(api.writeRecovery).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'r-reloaded', name: 'renamed.sql', server: 'c1.example', database: 'Payroll', text: 'SELECT 2' }))
    } finally { fixture.dispose() }
  })

  it('opens what it can take, and reports the rest in the file banner', async () => {
    const fixture = workbenchFixture({ recovery: [entry('r1', 'a.sql'), entry('r2', 'b.sql')] })
    try {
      const { api, documents, files, recovery } = fixture
      await recovery.refresh()
      api.takeRecovery.mockResolvedValueOnce({ ok: false, error: 'The AutoRecover copy of this document could not be read.' })
      await recovery.recover(['r1', 'r2'])
      expect(documents.getSnapshot().documents.map(document => document.name)).toEqual(['b.sql'])
      expect(files.getSnapshot()).toEqual({ error: 'The AutoRecover copy of this document could not be read.', kind: 'error' })
    } finally { fixture.dispose() }
  })

  it('adopts a waiting Open into the recovered file tab without replacing the recovered edits', async () => {
    const fixture = workbenchFixture({ recovery: [entry('r1', 'orders.sql')] })
    try {
      const { recovery, api, documents, files } = fixture
      const file = { id: crypto.randomUUID(), name: 'orders.sql', path: 'C:/orders.sql', encoding: 'utf8' as const, readOnly: false }
      const started = deferred<void>(), finish = deferred<void>()
      api.takeRecovery.mockImplementationOnce(async () => {
        started.resolve()
        await finish.promise
        return { ok: true, value: { text: 'recovered edit', name: file.name, kind: 'sql', eol: 'lf', file } }
      })
      const recovering = recovery.recover(['r1'])
      await started.promise
      const opening = files.adopt({ files: [{ ...file, content: 'external bytes', eol: 'lf', mixedEol: false }], errors: [] })
      finish.resolve()
      await Promise.all([recovering, opening])
      const owners = documents.getSnapshot().documents.filter(document => document.file?.id === file.id)
      expect(owners).toHaveLength(1)
      expect(documents.getModel(owners[0]!.id)?.getValue()).toBe('recovered edit')
    } finally { fixture.dispose() }
  })
  it('opens a copy once when Recover Selected runs again for a query it already opened', async () => {
    const fixture = workbenchFixture({ recovery: [entry('r1', 'a.sql')] })
    try {
      const { api, documents, recovery } = fixture
      await recovery.refresh()
      // Main hands the record over every time it is asked, and the second Recover Selected was chosen from the same list
      // while the first waited behind a file task.
      api.takeRecovery.mockResolvedValue({ ok: true, value: { text: '-- a.sql', name: 'a.sql', kind: 'sql', eol: 'crlf' } })
      const first = recovery.recover(['r1']), second = recovery.recover(['r1'])
      await Promise.all([first, second])
      expect(documents.getSnapshot().documents.map(document => document.name)).toEqual(['a.sql'])
      expect(api.takeRecovery).toHaveBeenCalledTimes(1)
    } finally { fixture.dispose() }
  })

  it("keeps a BigQuery query's job key in its copy, and a recovered copy brings back its key and the jobs to re-attach to", async () => {
    const fixture = workbenchFixture({ recovery: [entry('r1', 'a.sql')] })
    try {
      const { api, documents, recovery, queries } = fixture, jobKey = '6f2b8f84-2b7c-4b55-9c55-9d6f8c2a1b10'
      const kept = documents.restore('k.sql', 'SELECT 1', 'sql', 'lf', undefined, 'bigquery', jobKey)
      await recovery.flush()
      expect(api.writeRecovery.mock.calls.find(([record]) => record.name === 'k.sql')?.[0]).toMatchObject({ provider: 'bigquery', jobKey })
      await recovery.refresh()
      const job = { jobId: 'job_1', project: 'example-project', state: 'running' as const, transaction: 'none' as const, createdAt: 1 }
      api.takeRecovery.mockResolvedValueOnce({ ok: true, value: { text: 'SELECT 2', name: 'a.sql', kind: 'sql', eol: 'lf', provider: 'bigquery', jobKey, jobs: [job] } })
      await recovery.recover(['r1'])
      const recovered = documents.getSnapshot().documents.find(document => document.name === 'a.sql')!
      expect(recovered.jobKey).toBe(jobKey)
      expect(queries.getSnapshot()[recovered.id].jobs).toEqual([job])
      expect(kept.jobKey).toBe(jobKey)
    } finally { fixture.dispose() }
  })

  it('says when a copy was saved as SSMS-style relative time', () => {
    const now = Date.parse('2026-10-19T12:00:00Z')
    expect(['2026-10-19T11:59:30Z', '2026-10-19T11:55:00Z', '2026-10-19T09:00:00Z', '2026-10-18T11:00:00Z', '2026-10-16T12:00:00Z', 'x'].map(at => savedAgo(at, now)))
      .toEqual(['just now', '5 minutes ago', '3 hours ago', 'yesterday', '3 days ago', ''])
  })
})
