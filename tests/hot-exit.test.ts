import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RestoredSession, SessionWrite, SqlFile, VariaApi } from '../src/shared/contracts'
import { documentMaxChars, sessionLimits } from '../src/shared/files/session'
import { FileService } from '../src/renderer/src/services/files'
import { CommandService } from '../src/renderer/src/core/commands'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { windowContribution } from '../src/renderer/src/contributions/window'
import type { QueryService } from '../src/renderer/src/services/queries'
import { jsonStringUtf8Bytes, keptSession, reloadSession, requireKeptPins, restoreSession, utf8ByteLength, type KeptSessionCache } from '../src/renderer/src/services/session'
import { TabRenameService } from '../src/renderer/src/services/tab-rename'
import { TargetService } from '../src/renderer/src/services/targets'
import { ConnectionTargetService } from '../src/renderer/src/services/connection-targets'
import { connectionDefaults } from '../src/shared/connections'
import { connectionWorkspaceSchema } from '../src/shared/connection-targets'
import { deferred, documentFixture, TestEditor } from './fixtures/documents'

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })
const file = (name: string, id = name): SqlFile => ({ id, name, path: `C:/q/${name}`, encoding: 'utf8', readOnly: false })

function fixture(options: { hotExit?: boolean; budget?: number; connectionTargets?: ConnectionTargetService; ssis?: () => Parameters<typeof keptSession>[2] } = {}) {
  const doc = documentFixture()
  const kept: SessionWrite[] = []
  const api = {
    ...doc.api,
    openSqlFiles: vi.fn<VariaApi['openSqlFiles']>(async () => ({ ok: true, value: { files: [], errors: [] } })),
    releaseSqlFile: vi.fn<VariaApi['releaseSqlFile']>(async () => ({ ok: true, value: undefined })),
    confirmClose: vi.fn<VariaApi['confirmClose']>(async () => ({ ok: true, value: 'discard' })),
    closeWindow: vi.fn<VariaApi['closeWindow']>(async () => {}),
    closeWindowCancelled: vi.fn<VariaApi['closeWindowCancelled']>(),
    keepSession: vi.fn<VariaApi['keepSession']>(async session => { kept.push(session); return { ok: true, value: undefined } })
  }
  const queries = { isRunning: () => false, mayHaveTransaction: async () => false, confirmSessions: vi.fn<QueryService['confirmSessions']>(async () => new Map()) }
  const servers: Record<string, string> = { 'server-a': 'sql01' }
  const state = { hotExit: options.hotExit ?? true }
  const files = new FileService(doc.documents, queries, api, { hotExit: (_final = true, cache?: KeptSessionCache) => state.hotExit || doc.documents.getSnapshot().documents.some(tab => tab.pinned)
    ? keptSession(doc.documents, id => servers[id], { budget: options.budget, pinnedOnly: !state.hotExit, connectionTargets: options.connectionTargets, cache, ...options.ssis?.() }) : undefined })
  cleanups.push(() => { files.dispose(); doc.documents.dispose() })
  return { ...doc, api, files, kept, state, queries }
}

describe('Rename Tab', () => {
  it('names a tab without a file, takes the rename away for an empty name, and keeps it through Save and owners\' renames', async () => {
    const { documents, api } = fixture()
    const tab = documents.create('SQLQuery2.sql', 'SELECT 1', 'master')
    expect(documents.rename(tab.id, '  Month end\n')).toBe(true)
    expect(documents.get(tab.id)).toMatchObject({ name: 'Month end', baseName: 'SQLQuery2.sql' })
    expect(documents.rename(tab.id, 'Month end')).toBe(false)
    // Save As suggests the tab's name; the saved file's name goes under the rename.
    await documents.save(tab.id, true)
    expect(api.saveSqlFile).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'Month end', saveAs: true }))
    expect(documents.get(tab.id)).toMatchObject({ name: 'Month end', baseName: 'saved.sql', file: { name: 'saved.sql' } })
    documents.update(tab.id, { name: 'other.sql' })
    expect(documents.get(tab.id)).toMatchObject({ name: 'Month end', baseName: 'other.sql' })
    // Empty, or the name it would have anyway, takes the rename away.
    expect(documents.rename(tab.id, '   ')).toBe(true)
    expect(documents.get(tab.id)).toMatchObject({ name: 'other.sql', baseName: undefined })
    expect(documents.rename(tab.id, 'other.sql')).toBe(false)
    documents.rename(tab.id, 'x')
    expect(documents.rename(tab.id, 'other.sql')).toBe(true)
    expect(documents.get(tab.id)?.name).toBe('other.sql')
    // At most 128 characters.
    documents.rename(tab.id, 'y'.repeat(300))
    expect(documents.get(tab.id)?.name).toHaveLength(128)
  })
  it('edits one tab at a time in the strip: Enter or blur keeps the name, Escape the old one', () => {
    const { documents } = fixture()
    const tab = documents.create('SQLQuery2.sql', '', 'master'), rename = new TabRenameService(documents)
    expect(rename.start('missing')).toBe(false)
    expect(rename.start(tab.id)).toBe(true)
    expect(rename.getSnapshot().id).toBe(tab.id)
    rename.cancel()
    expect(rename.getSnapshot().id).toBe('')
    expect(documents.get(tab.id)?.name).toBe('SQLQuery2.sql')
    rename.start(tab.id)
    rename.commit(tab.id, 'Totals')
    expect(rename.getSnapshot().id).toBe('')
    expect(documents.get(tab.id)?.name).toBe('Totals')
    // A blur after Enter's commit does nothing more.
    rename.commit(tab.id, 'Ignored')
    expect(documents.get(tab.id)?.name).toBe('Totals')
  })
})

describe('hot exit', () => {
  it('keeps the window open if connection intent changes while the checkpoint write is pending', async () => {
    const connectionTargets = new ConnectionTargetService(), targetId = crypto.randomUUID()
    connectionTargets.add({ id: targetId, options: { ...connectionDefaults('win32'), server: 'sql01' }, details: { autoReconnect: 'inherit' }, inExplorer: true, resumeWanted: true })
    const f = fixture({ connectionTargets })
    f.documents.create('Draft.sql', 'SELECT 1', 'Sales')
    f.api.keepSession.mockImplementationOnce(async session => {
      f.kept.push(session)
      connectionTargets.removeFromExplorer(targetId)
      return { ok: true, value: undefined }
    })
    await f.files.closeWindow(async () => {})
    expect(f.files.getSnapshot().error).toContain('A connection target changed while closing the window')
    expect(f.api.closeWindow).not.toHaveBeenCalled()
    expect(f.api.closeWindowCancelled).toHaveBeenCalled()
    expect(f.documents.getSnapshot().documents).toHaveLength(1)
  })
  it('keeps Object Explorer\'s expansion with the workspace, and a change to it while closing does not stop the close', () => {
    const { documents } = fixture(), connectionTargets = new ConnectionTargetService(), targetId = crypto.randomUUID()
    connectionTargets.add({ id: targetId, options: { ...connectionDefaults('win32'), server: 'sql01' }, details: { autoReconnect: 'inherit' }, inExplorer: true, resumeWanted: true })
    documents.create('Draft.sql', 'SELECT 1', 'Sales')
    let expansion = new Map([[targetId, ['server-key', 'databases-key']]])
    const checkpoint = keptSession(documents, () => 'sql01', { connectionTargets, explorerExpansion: () => expansion })
    expect(checkpoint.session.workspace?.targets[0].explorerExpanded).toEqual(['server-key', 'databases-key'])
    expect(connectionWorkspaceSchema.safeParse(checkpoint.session.workspace).success).toBe(true)
    // The registry itself is unchanged: the expansion is the tree's, written only into what the close keeps.
    expect(connectionTargets.get(targetId)?.explorerExpanded).toBeUndefined()
    expansion = new Map([[targetId, ['server-key']]])
    expect(checkpoint.checkpointCurrent()).toBe(true)
  })
  it('revalidates captured query associations and target details by value after a checkpoint write', () => {
    const { documents } = fixture(), connectionTargets = new ConnectionTargetService(), targetId = crypto.randomUUID()
    const details = { displayName: 'Production', autoReconnect: 'inherit' as const }
    connectionTargets.add({ id: targetId, options: { ...connectionDefaults('win32'), server: 'sql01' }, details, inExplorer: true, resumeWanted: true })
    const tab = documents.create('Draft.sql', 'SELECT 1', 'Sales', 'handle-a')
    documents.update(tab.id, { targetId, attachWanted: true })
    const checkpoint = keptSession(documents, () => 'sql01', { connectionTargets })
    expect(checkpoint.checkpointCurrent()).toBe(true)
    // Registry exports are immutable new values; unchanged data does not invalidate the checkpoint.
    expect(connectionTargets.exportWorkspace()).not.toBe(checkpoint.session.workspace)
    expect(checkpoint.checkpointCurrent()).toBe(true)
    connectionTargets.setDetails(targetId, { ...details, displayName: 'Renamed production' })
    expect(checkpoint.checkpointCurrent()).toBe(false)
    connectionTargets.setDetails(targetId, details)
    expect(checkpoint.checkpointCurrent()).toBe(true)
    for (const patch of [{ database: 'Reports' }, { attachWanted: false }, { connectionId: 'handle-b' }, { targetId: crypto.randomUUID() }]) {
      documents.update(tab.id, patch)
      expect(checkpoint.checkpointCurrent()).toBe(false)
      documents.update(tab.id, { database: 'Sales', targetId, attachWanted: true, connectionId: 'handle-a' })
      expect(checkpoint.checkpointCurrent()).toBe(true)
    }
  })

  it('uses hot-exit eligibility for Reload Window, including unpinned queries only while query restore is enabled', () => {
    const { documents } = fixture()
    const first = documents.create('Draft.sql', 'SELECT 1', 'Sales')
    const pinned = documents.create('Pinned.sql', 'SELECT 2', 'Reports')
    documents.setPinned(pinned.id, true)
    const recoveryId = (id: string) => id === first.id ? 'draft-copy' : undefined
    const enabled = reloadSession(documents, () => undefined, { restoreQueries: true, recoveryId })!
    expect(enabled.session).toEqual(keptSession(documents, () => undefined).session)
    expect(enabled.session.documents.map(tab => tab.name)).toEqual(['Pinned.sql', 'Draft.sql'])
    expect(enabled.recoveryIds).toEqual([null, 'draft-copy'])
    const disabled = reloadSession(documents, () => undefined, { restoreQueries: false, recoveryId })!
    expect(disabled.session.documents.map(tab => tab.name)).toEqual(['Pinned.sql'])
    documents.setPinned(pinned.id, false)
    expect(reloadSession(documents, () => undefined, { restoreQueries: false, recoveryId })).toBeUndefined()
  })

  it('captures a target-only reload checkpoint and rejects a pin left outside the byte budget', () => {
    const { documents } = fixture(), connectionTargets = new ConnectionTargetService()
    connectionTargets.add({ id: crypto.randomUUID(), options: { ...connectionDefaults('win32'), server: 'sql01' }, details: { autoReconnect: 'inherit' }, inExplorer: true, resumeWanted: false })
    const checkpoint = reloadSession(documents, () => undefined, { restoreQueries: false, recoveryId: () => undefined, connectionTargets })!
    expect(checkpoint.session.documents).toEqual([])
    expect(checkpoint.session.workspace?.targets).toHaveLength(1)
    const pinned = documents.create('Large.sql', 'x'.repeat(1000), 'Sales')
    documents.setPinned(pinned.id, true)
    expect(() => reloadSession(documents, () => undefined, { restoreQueries: true, recoveryId: () => undefined, budget: 100 })).toThrow('Pinned tab “Large.sql”')
  })

  it('keeps and restores exact targets before queries, with each database and attachment preference unchanged', async () => {
    const { documents, files } = fixture(), connectionTargets = new ConnectionTargetService()
    const workspace = connectionWorkspaceSchema.parse({ version: 1, targets: [
      { id: crypto.randomUUID(), options: { ...connectionDefaults('win32'), server: 'sql01' }, details: { environment: 'Production' }, inExplorer: true, resumeWanted: true },
      { id: crypto.randomUUID(), options: { ...connectionDefaults('win32'), server: 'sql01' }, details: {}, inExplorer: false, resumeWanted: false }
    ] })
    const restored: RestoredSession = { activeIndex: 1, problems: [], workspace, documents: [
      { name: 'sales.sql', kind: 'sql', eol: 'lf', dirty: true, text: 'SELECT 1', targetId: workspace.targets[0].id, database: 'Sales', attachWanted: true },
      { name: 'reports.sql', kind: 'sql', eol: 'lf', dirty: true, text: 'SELECT 2', targetId: workspace.targets[0].id, database: 'Reports', attachWanted: false },
      { name: 'default.sql', kind: 'sql', eol: 'lf', dirty: false, text: 'SELECT 3', targetId: workspace.targets[1].id, database: '', attachWanted: true }
    ] }
    const original = documents.reopen.bind(documents)
    vi.spyOn(documents, 'reopen').mockImplementation(document => {
      expect(connectionTargets.get(document.targetId!)?.lifecycle.state).toBe('disconnected')
      return original(document)
    })
    const api = { hotExit: true, takeSession: vi.fn<VariaApi['takeSession']>(async () => ({ ok: true, value: restored })), finishSessionRestore: vi.fn<VariaApi['finishSessionRestore']>() }
    expect(await restoreSession({ api, documents, files, connectionTargets })).toBe(3)
    expect(documents.getSnapshot().documents.map(tab => [tab.targetId, tab.database, tab.attachWanted, tab.connectionId, tab.sessionNotice])).toEqual([
      [workspace.targets[0].id, 'Sales', true, undefined, 'restarted'],
      [workspace.targets[0].id, 'Reports', false, undefined, 'restarted'],
      [workspace.targets[1].id, '', true, undefined, 'restarted']
    ])
    const kept = keptSession(documents, () => undefined, { connectionTargets })
    expect(kept.session.workspace).toEqual(workspace)
    expect(kept.session.documents.map(tab => [tab.targetId, tab.database, tab.attachWanted])).toEqual(restored.documents.map(tab => [tab.targetId, tab.database, tab.attachWanted]))
    expect(JSON.stringify(kept.session)).not.toMatch(/connectionId|sessionNotice|lifecycle/)
  })

  it('keeps every text tab in order, with text unless a clean file reopens it, its rename, and the server it was on', () => {
    const { documents, model } = fixture()
    const untitled = documents.create('SQLQuery2.sql', '', 'Sales', 'server-a')
    model(untitled.id).edit('SELECT 2')
    const saved = documents.create('orders.sql', 'SELECT 3', 'master', undefined, false, file('orders.sql'))
    const edited = documents.create('edited.sql', 'SELECT 4', 'master', undefined, false, file('edited.sql'))
    model(edited.id).edit('SELECT 44')
    const value = documents.openText({ name: 'value.xml', text: '<a/>', kind: 'xml' })
    documents.rename(saved.id, 'Orders')
    documents.activate(saved.id)
    const { session, kept } = keptSession(documents, id => id === 'server-a' ? 'sql01' : undefined)
    expect(session).toEqual({
      activeIndex: 1,
      documents: [
        { name: 'SQLQuery2.sql', kind: 'sql', eol: 'lf', dirty: true, server: 'sql01', database: 'Sales', text: 'SELECT 2' },
        { name: 'Orders', baseName: 'orders.sql', kind: 'sql', eol: 'lf', dirty: false, fileId: 'orders.sql' },
        { name: 'edited.sql', kind: 'sql', eol: 'lf', dirty: true, fileId: 'edited.sql', text: 'SELECT 44' },
        { name: 'value.xml', kind: 'xml', eol: 'lf', dirty: false, text: '<a/>' }
      ]
    })
    expect([...kept]).toEqual([untitled.id, saved.id, edited.id, value.id])
    expect(JSON.stringify(session)).not.toMatch(/password|connectionId/i)
  })
  it('leaves out a tab past its byte budget, which is then asked about as before', async () => {
    const { documents, model, api, files, kept } = fixture({ budget: 400 })
    const small = documents.create('SQLQuery2.sql', '', 'master')
    model(small.id).edit('SELECT 1')
    const large = documents.create('SQLQuery3.sql', '', 'master')
    model(large.id).edit('x'.repeat(1000))
    await files.closeWindow(async () => {})
    expect(api.confirmClose.mock.calls).toEqual([['SQLQuery3.sql']])
    // The active tab was the one left out, so none is active when they reopen.
    expect(kept).toEqual([{ activeIndex: -1, documents: [expect.objectContaining({ name: 'SQLQuery2.sql', text: 'SELECT 1' })] }])
    expect(api.closeWindow).toHaveBeenCalledTimes(1)
  })
  it('stays open after Cancel the job went through main and reported something, and waits for it before closing', async () => {
    const { documents, api, files, queries } = fixture()
    documents.create('SQLQuery2.sql', '', 'master')
    let said = true
    Object.assign(queries, { restoredCancelsSettled: vi.fn(async () => said) })
    await files.closeWindow(async () => {})
    expect(files.getSnapshot().error).toContain('stayed open so you can read what became of the canceled BigQuery jobs')
    expect(api.closeWindow).not.toHaveBeenCalled()
    // The quit waits for cancels still under way before it closes.
    let settled!: (value: boolean) => void
    Object.assign(queries, { restoredCancelsSettled: vi.fn(() => new Promise<boolean>(resolve => { settled = resolve })) })
    const closing = files.closeWindow(async () => {})
    await new Promise(resolve => { setTimeout(resolve, 0) })
    expect(api.closeWindow).not.toHaveBeenCalled()
    said = false
    settled(said)
    await closing
    expect(api.closeWindow).toHaveBeenCalledTimes(1)
  })
  it('closes without asking about unsaved queries, keeping them, and still asks about open transactions', async () => {
    const { documents, model, api, files, kept, queries } = fixture()
    const tab = documents.create('SQLQuery2.sql', '', 'master')
    model(tab.id).edit('SELECT unsaved')
    await files.closeWindow(async () => {})
    expect(api.confirmClose).not.toHaveBeenCalled()
    expect(queries.confirmSessions).toHaveBeenCalledWith('exit', [tab.id])
    expect(kept).toHaveLength(1)
    expect(kept[0].documents[0]).toMatchObject({ name: 'SQLQuery2.sql', dirty: true, text: 'SELECT unsaved' })
    expect(api.keepSession.mock.invocationCallOrder[0]).toBeLessThan(api.closeWindow.mock.invocationCallOrder[0])
  })
  it('keeps the window open when a kept query changes while its session is written', async () => {
    const { documents, model, api, files, kept } = fixture()
    const tab = documents.create('SQLQuery2.sql', '', 'master')
    model(tab.id).edit('SELECT unsaved')
    let resolve!: () => void
    api.keepSession.mockImplementationOnce(session => new Promise(done => { kept.push(session); resolve = () => done({ ok: true, value: undefined }) }))
    const closing = files.closeWindow(async () => {})
    await vi.waitFor(() => expect(api.keepSession).toHaveBeenCalled())
    model(tab.id).edit('SELECT typed while kept')
    resolve(); await closing
    expect(api.closeWindow).not.toHaveBeenCalled()
    expect(files.getSnapshot().error).toContain('changed while closing the window')
    // Closing again keeps the latest text.
    await files.closeWindow(async () => {})
    expect(kept.at(-1)?.documents[0]).toMatchObject({ text: 'SELECT typed while kept' })
    expect(api.closeWindow).toHaveBeenCalledTimes(1)
  })
  it('asks as before while Restore open queries on startup is off', async () => {
    const { documents, model, api, files, kept, state } = fixture()
    state.hotExit = false
    const tab = documents.create('SQLQuery2.sql', '', 'master')
    model(tab.id).edit('SELECT unsaved')
    await files.closeWindow(async () => {})
    expect(api.confirmClose).toHaveBeenCalledWith('SQLQuery2.sql')
    expect(kept).toEqual([])
    expect(api.closeWindow).toHaveBeenCalledTimes(1)
  })
  it('keeps pinned tabs when startup restore is off and still asks about unpinned edits', async () => {
    const { documents, api, files, kept } = fixture({ hotExit: false })
    const unpinned = documents.create('Draft.sql', 'SELECT 1', 'master', undefined, true)
    const pinned = documents.create('Keep.sql', 'SELECT 2', 'master', undefined, true)
    expect(documents.setPinned(pinned.id, true)).toBe(true)
    expect(documents.move(pinned.id, 1)).toBe(false)
    expect(documents.getSnapshot().documents.map(tab => tab.id)).toEqual([pinned.id, unpinned.id])
    await files.closeWindow(async () => {})
    expect(api.confirmClose.mock.calls).toEqual([['Draft.sql']])
    expect(kept).toEqual([{ activeIndex: 0, documents: [{ name: 'Keep.sql', kind: 'sql', eol: 'lf', dirty: true, pinned: true, text: 'SELECT 2' }] }])
    expect(api.closeWindow).toHaveBeenCalledTimes(1)
  })
  it.each(['count', 'bytes'])('refuses to quit when the %s limit would drop a clean pin', async limit => {
    const { documents, api, files, kept } = fixture({ hotExit: false, budget: limit === 'bytes' ? 200 : undefined })
    const count = limit === 'count' ? sessionLimits.documents : 1
    for (let index = 0; index < count; index++) {
      const tab = documents.create(`Pinned ${index}.sql`, 'SELECT 1', 'master')
      documents.setPinned(tab.id, true)
    }
    const extra = documents.create('Overflow.sql', 'x'.repeat(limit === 'bytes' ? 500 : 8), 'master')
    documents.setPinned(extra.id, true)
    await files.closeWindow(async () => {})
    expect(kept).toEqual([])
    expect(api.closeWindow).not.toHaveBeenCalled()
    expect(api.closeWindowCancelled).toHaveBeenCalledTimes(1)
    expect(files.getSnapshot().error).toContain('Pinned tab “Overflow.sql”')
    documents.setPinned(extra.id, false)
    await files.closeWindow(async () => {})
    expect(kept[0].documents).toHaveLength(count)
    expect(api.closeWindow).toHaveBeenCalledTimes(1)
  })
  it('keeps the window open, losing nothing, when main cannot keep the session', async () => {
    const { documents, model, api, files } = fixture()
    const tab = documents.create('SQLQuery2.sql', '', 'master')
    model(tab.id).edit('SELECT unsaved')
    api.keepSession.mockResolvedValueOnce({ ok: false, error: 'The disk is full.' })
    await files.closeWindow(async () => {})
    expect(api.closeWindow).not.toHaveBeenCalled()
    expect(api.closeWindowCancelled).toHaveBeenCalledTimes(1)
    expect(files.getSnapshot().error).toContain('The open queries could not be kept for the next start: The disk is full.')
    expect(documents.get(tab.id)?.dirty).toBe(true)
  })

  it('reopens the kept tabs in order, the active one active, disconnected, numbering new queries after them', async () => {
    const { documents, files } = fixture()
    const restored: RestoredSession = {
      activeIndex: 1, problems: ['gone.sql could not be reopened: The file does not exist.'],
      documents: [
        { name: 'SQLQuery7.sql', kind: 'sql', eol: 'crlf', dirty: true, text: 'SELECT 7', server: 'sql01', database: 'Sales' },
        { name: 'Month end', baseName: 'orders.sql', kind: 'sql', eol: 'lf', dirty: false, text: 'SELECT 3', file: file('orders.sql') },
        { name: 'value.xml', kind: 'xml', eol: 'lf', dirty: false, text: '<a/>' }
      ]
    }
    const finishSessionRestore = vi.fn<VariaApi['finishSessionRestore']>(async () => {
      expect(documents.getSnapshot().documents.map(tab => tab.name)).toEqual(['SQLQuery7.sql', 'Month end', 'value.xml'])
      return { ok: true, value: undefined }
    })
    const api = { hotExit: true, takeSession: vi.fn<VariaApi['takeSession']>(async () => ({ ok: true, value: { ...restored, restoreGeneration: 7 } })), finishSessionRestore }
    expect(await restoreSession({ api, documents, files })).toBe(3)
    expect(finishSessionRestore).toHaveBeenCalledExactlyOnceWith(7)
    const tabs = documents.getSnapshot().documents
    expect(tabs.map(tab => [tab.name, tab.dirty, tab.connectionId, tab.database])).toEqual([['SQLQuery7.sql', true, undefined, 'Sales'], ['Month end', false, undefined, 'master'], ['value.xml', false, undefined, '']])
    expect(tabs[0]).toMatchObject({ lastServer: 'sql01' })
    expect(tabs[1]).toMatchObject({ baseName: 'orders.sql', file: { id: 'orders.sql' } })
    expect(documents.getSnapshot().activeId).toBe(tabs[1].id)
    expect(documents.getModel(tabs[0].id)?.getEOL()).toBe('\r\n')
    expect(files.getSnapshot()).toEqual({ error: 'gone.sql could not be reopened: The file does not exist.', kind: 'warning' })
    expect(documents.newQuery().name).toBe('SQLQuery8.sql')
    // Nothing more to reopen, and nothing at all in runs that keep the close prompts.
    expect(await restoreSession({ api: { ...api, hotExit: false }, documents, files })).toBe(0)
    expect(api.takeSession).toHaveBeenCalledTimes(1)
  })
  it.each([
    ['close', true], ['close', false], ['reload', true], ['reload', false]
  ] as const)('waits for pinned SSIS tabs and their layout on a quick %s without holding up SQL (restore all %s)', async (action, restoreAll) => {
    const release = deferred<void>()
    const solutionId = crypto.randomUUID(), packageId = crypto.randomUUID()
    const groups = {
      root: { type: 'branch' as const, children: [{ type: 'leaf' as const, views: [0], active: 0 }] },
      orientation: 'HORIZONTAL' as const, width: 800, height: 600, activeGroup: 0
    }
    const restored: RestoredSession = {
      documents: [{ name: 'Query.sql', kind: 'sql', eol: 'lf', dirty: true, text: 'SELECT 1', pinned: true }],
      activeIndex: 0, problems: [], restoreGeneration: 9, activeWorkspace: 'sql',
      ssisWorkspaces: [{ token: 'saved', name: 'Sales', kind: 'solution' }], ssisActiveWorkspaceIndex: 0,
      ssisDocuments: [{ workspaceIndex: 0, kind: 'package', relativePath: 'Sales.dtsx', pinned: true }],
      ssisActiveIndex: 0, ssisGroups: groups
    }
    let installed = false
    const ssis = () => installed ? {
      ssisActiveSolutionId: solutionId, hasOpenSsisWorkspaces: true,
      ssisDocuments: { getSnapshot: () => ({
        documents: [{ id: 'package', solutionId, packageId, kind: 'package' as const, name: 'Sales', pinned: true, dirty: false }],
        activeId: 'package', busy: false
      }) },
      ssisGroups: { capture: () => groups }
    } : {}
    const { documents, files, api, kept, model } = fixture({ ssis, hotExit: restoreAll })
    const finishSessionRestore = vi.fn<VariaApi['finishSessionRestore']>(async () => ({ ok: true, value: undefined }))
    const restoreSsisSession = vi.fn(async () => { await release.promise; installed = true })
    expect(await restoreSession({
      api: { hotExit: true, takeSession: async () => ({ ok: true, value: restored }), finishSessionRestore },
      documents, files, restoreSsisSession
    })).toBe(1)
    expect(restoreSsisSession).toHaveBeenCalledWith(expect.objectContaining({ ssisWorkspaces: restored.ssisWorkspaces, ssisDocuments: restored.ssisDocuments, ssisGroups: groups }))
    expect(files.canRun()).toBe(true)
    const commands = new CommandService()
    const runRole = vi.fn<VariaApi['runRole']>(async () => ({ ok: true, value: undefined }))
    const reload = () => reloadSession(documents, () => undefined, { restoreQueries: restoreAll, recoveryId: () => undefined, ...ssis() })
    const registration = windowContribution({ commands, files } as Workbench, { runRole }, reload)
    cleanups.push(() => { registration.dispose(); commands.dispose() })
    const done = action === 'close' ? files.closeWindow(async () => {}) : commands.execute('developer.reloadWindow', undefined, 'menu')
    await Promise.resolve()
    expect(finishSessionRestore).not.toHaveBeenCalled()
    expect(runRole).not.toHaveBeenCalled()
    expect(api.keepSession).not.toHaveBeenCalled()
    model(documents.getSnapshot().activeId).edit('SELECT 2')
    release.resolve()
    await done
    expect(finishSessionRestore).toHaveBeenCalledExactlyOnceWith(9)
    const session = action === 'close' ? kept[0] : runRole.mock.calls[0]?.[1]?.session
    expect(session).toMatchObject({
      documents: [{ text: 'SELECT 2', pinned: true }],
      ssisActiveSolutionId: solutionId,
      ssisDocuments: [{ solutionId, packageId, kind: 'package', pinned: true }], ssisActiveIndex: 0, ssisGroups: groups
    })
    expect(session?.keepAllSsisWorkspaces).toBe(restoreAll ? true : undefined)
    if (action === 'close') expect(api.closeWindow).toHaveBeenCalledOnce()
  })
  it.each(['throw', 'reject'])('contains an SSIS %s and still releases the saved generation for close', async failure => {
    const { documents, files, api } = fixture()
    const finishSessionRestore = vi.fn<VariaApi['finishSessionRestore']>(async () => ({ ok: true, value: undefined }))
    const welcome = vi.fn()
    expect(await restoreSession({
      api: { hotExit: true, takeSession: async () => ({ ok: true, value: { documents: [], activeIndex: -1, problems: [], restoreGeneration: 2, ssisRestoreToken: 'saved' } }), finishSessionRestore },
      documents, files, otherwise: welcome,
      restoreSsisWorkspace: () => {
        if (failure === 'throw') throw new Error('SSIS failed')
        return Promise.reject(new Error('SSIS failed'))
      }
    })).toBe(0)
    expect(welcome).toHaveBeenCalledOnce()
    await files.closeWindow(async () => {})
    expect(finishSessionRestore).toHaveBeenCalledExactlyOnceWith(2)
    expect(api.closeWindow).toHaveBeenCalledOnce()
  })
  it('reports a failed restore acknowledgement and releases the queued close even if it arrived during the read', async () => {
    const reading = deferred<Awaited<ReturnType<VariaApi['takeSession']>>>()
    const finishing = deferred<Awaited<ReturnType<VariaApi['finishSessionRestore']>>>()
    const { documents, files, api } = fixture()
    const reportError = vi.spyOn(files, 'reportError')
    const restoring = restoreSession({
      api: { hotExit: true, takeSession: () => reading.promise, finishSessionRestore: () => finishing.promise },
      documents, files, restoreSsisSession: async () => {}
    })
    const closing = files.closeWindow(async () => {})
    reading.resolve({ ok: true, value: { documents: [], activeIndex: -1, problems: [], restoreGeneration: 1, ssisRestoreToken: 'saved' } })
    expect(await restoring).toBe(0)
    expect(api.keepSession).not.toHaveBeenCalled()
    finishing.resolve({ ok: false, error: 'Cannot confirm this generation.' })
    await closing
    expect(reportError).toHaveBeenCalledWith('Cannot confirm this generation.')
    expect(api.closeWindow).toHaveBeenCalledOnce()
    expect(files.pendingSessionRestore).toBeUndefined()
  })
  it('keeps and restores the editor groups by the place of each kept tab', async () => {
    const { documents, files } = fixture()
    const first = documents.create('SQLQuery2.sql', 'SELECT 2', 'master')
    const second = documents.create('SQLQuery3.sql', 'SELECT 3', 'master')
    const layout = { root: { type: 'branch' as const, children: [{ type: 'leaf' as const, views: [0] }, { type: 'leaf' as const, views: [1] }] }, orientation: 'HORIZONTAL' as const, width: 800, height: 600 }
    const capture = vi.fn((place: (id: string) => number | undefined) => { expect([place(first.id), place(second.id), place('other')]).toEqual([0, 1, undefined]); return layout })
    expect(keptSession(documents, () => undefined, { groups: { capture } }).session.groups).toEqual(layout)
    expect(keptSession(documents, () => undefined).session).not.toHaveProperty('groups')
    const restored: RestoredSession = { activeIndex: 1, problems: [], groups: layout, documents: [
      { name: 'SQLQuery7.sql', kind: 'sql', eol: 'lf', dirty: true, text: 'SELECT 7' },
      { name: 'SQLQuery8.sql', kind: 'sql', eol: 'lf', dirty: true, text: 'SELECT 8' }
    ] }
    const api = { hotExit: true, takeSession: vi.fn<VariaApi['takeSession']>(async () => ({ ok: true, value: restored })), finishSessionRestore: vi.fn<VariaApi['finishSessionRestore']>() }
    const restore = vi.fn()
    expect(await restoreSession({ api, documents, files, groups: { restore } })).toBe(2)
    const reopened = documents.getSnapshot().documents.slice(2)
    expect(restore).toHaveBeenCalledWith(layout, expect.any(Function))
    expect([0, 1, 2].map(restore.mock.calls[0][1])).toEqual([reopened[0].id, reopened[1].id, undefined])
  })
  it('does not open a second tab for a file already open, and releases what no tab holds', async () => {
    const { documents, files, api: fileApi } = fixture()
    documents.create('orders.sql', 'SELECT 3', 'master', undefined, false, file('orders.sql'))
    const finishSessionRestore = vi.fn<VariaApi['finishSessionRestore']>()
    const api = { hotExit: true, takeSession: vi.fn<VariaApi['takeSession']>(async () => ({ ok: true, value: { activeIndex: 0, problems: [], documents: [{ name: 'orders.sql', kind: 'sql' as const, eol: 'lf' as const, dirty: false, text: 'SELECT 3', file: file('orders.sql') }] } })), finishSessionRestore }
    expect(await restoreSession({ api, documents, files })).toBe(0)
    expect(finishSessionRestore).not.toHaveBeenCalled()
    expect(documents.getSnapshot().documents).toHaveLength(1)
    expect(fileApi.releaseSqlFile).not.toHaveBeenCalled()
  })
  it('opens the welcome query inside its own file task, before a file the command line hands over during the restore', async () => {
    const { documents, files } = fixture()
    let release!: (value: Awaited<ReturnType<VariaApi['takeSession']>>) => void
    const api = { hotExit: true, takeSession: vi.fn<VariaApi['takeSession']>(() => new Promise(resolve => { release = resolve })), finishSessionRestore: vi.fn<VariaApi['finishSessionRestore']>() }
    const welcome = vi.fn(() => { documents.create('SQLQuery1.sql', 'SELECT 1', 'master') })
    const restoring = restoreSession({ api, documents, files, otherwise: welcome })
    await vi.waitFor(() => expect(api.takeSession).toHaveBeenCalled())
    const adopting = files.adopt({ files: [{ ...file('orders.sql'), content: 'SELECT 2', eol: 'lf', mixedEol: false }], errors: [] })
    release({ ok: true, value: { activeIndex: -1, problems: [], documents: [] } })
    expect(await restoring).toBe(0)
    await adopting
    expect(welcome).toHaveBeenCalledOnce()
    expect(documents.getSnapshot().documents.map(tab => tab.name)).toEqual(['SQLQuery1.sql', 'orders.sql'])
  })
  it('opens the welcome query when the restore fails, and not when it reopened tabs', async () => {
    const { documents, files } = fixture()
    const welcome = vi.fn()
    const failing = { hotExit: true, takeSession: vi.fn<VariaApi['takeSession']>(async () => ({ ok: false, error: 'Access is denied.' })), finishSessionRestore: vi.fn<VariaApi['finishSessionRestore']>() }
    // -1: the workbench then leaves the jobs without a tab unreviewed (their tabs may come back from previous.json).
    expect(await restoreSession({ api: failing, documents, files, otherwise: welcome })).toBe(-1)
    expect(welcome).toHaveBeenCalledOnce()
    const reopening = { ...failing, takeSession: vi.fn<VariaApi['takeSession']>(async () => ({ ok: true, value: { activeIndex: 0, problems: [], documents: [{ name: 'SQLQuery7.sql', kind: 'sql' as const, eol: 'lf' as const, dirty: true, text: 'SELECT 7' }] } })) }
    expect(await restoreSession({ api: reopening, documents, files, otherwise: welcome })).toBe(1)
    expect(welcome).toHaveBeenCalledOnce()
  })
  it('reports a session that could not be read in the file banner', async () => {
    const { documents, files } = fixture()
    const api = { hotExit: true, takeSession: vi.fn<VariaApi['takeSession']>(async () => ({ ok: false, error: 'Access is denied.' })), finishSessionRestore: vi.fn<VariaApi['finishSessionRestore']>() }
    expect(await restoreSession({ api, documents, files })).toBe(-1)
    expect(files.getSnapshot().error).toBe('The queries open when Varia SQL Manager last closed could not be reopened: Access is denied.')
  })
  it('does not infer a legacy query target or database from a matching server name', async () => {
    const { documents, files } = fixture()
    const connections: Record<string, { server: string }> = { a: { server: 'SQL01 ' }, b: { server: 'other' } }
    const targets = new TargetService(documents, { isRunning: () => false, mayHaveTransaction: async () => false, confirmSessions: async () => new Map() }, { get: id => connections[id] as never }, files)
    const kept = documents.reopen({ name: 'SQLQuery2.sql', kind: 'sql', eol: 'lf', dirty: true, text: 'SELECT 1', server: 'sql01', database: 'Sales' })
    targets.update(kept.id, { connectionId: 'a', database: 'master' })
    expect(documents.get(kept.id)).toMatchObject({ connectionId: 'a', database: 'master' })
    const other = documents.reopen({ name: 'SQLQuery3.sql', kind: 'sql', eol: 'lf', dirty: true, text: 'SELECT 1', server: 'sql01', database: 'Sales' })
    targets.update(other.id, { connectionId: 'b', database: 'master' })
    expect(documents.get(other.id)).toMatchObject({ connectionId: 'b', database: 'master' })
  })
})

describe('quitting with BigQuery jobs', () => {
  it("leaves a kept BigQuery tab's running job out of the prompt and its session alone, and tells main the kept tabs' job keys first", async () => {
    const f = fixture(), key = '6f2b8f84-2b7c-4b55-9c55-9d6f8c2a1b10', order: string[] = []
    const keepJobsAtQuit = vi.fn<VariaApi['keepJobsAtQuit']>(async () => { order.push('keep'); return { ok: true, value: undefined } })
    Object.assign(f.api, { keepJobsAtQuit })
    const bq = f.documents.restore('bq.sql', 'SELECT 1', 'sql', 'lf', undefined, 'bigquery', key), other = f.documents.create('other.sql', 'SELECT 2', 'master')
    Object.assign(f.queries, { holdsJob: vi.fn(async (id: string) => id === bq.id) })
    f.queries.confirmSessions.mockImplementation(async () => { order.push('ask'); return new Map() })
    await f.files.closeWindow(async () => {})
    expect(keepJobsAtQuit).toHaveBeenCalledExactlyOnceWith([key])
    expect(f.queries.confirmSessions).toHaveBeenCalledExactlyOnceWith('exit', [other.id])
    expect(order).toEqual(['keep', 'ask'])
    expect(f.api.closeWindow).toHaveBeenCalled()
  })
  it('asks about an unkept BigQuery tab, and keeps nothing for main when no BigQuery tab is kept', async () => {
    const f = fixture({ hotExit: false }), keepJobsAtQuit = vi.fn<VariaApi['keepJobsAtQuit']>(async () => ({ ok: true, value: undefined }))
    Object.assign(f.api, { keepJobsAtQuit })
    const bq = f.documents.restore('bq.sql', 'SELECT 1', 'sql', 'lf', undefined, 'bigquery', '6f2b8f84-2b7c-4b55-9c55-9d6f8c2a1b10')
    Object.assign(f.queries, { holdsJob: vi.fn(async () => true) })
    await f.files.closeWindow(async () => {})
    expect(keepJobsAtQuit).not.toHaveBeenCalled()
    expect(f.queries.confirmSessions).toHaveBeenCalledExactlyOnceWith('exit', [bq.id])
  })
})

describe('Close All with BigQuery jobs', () => {
  it('keeps a tab holding a job open and unasked, as it keeps a running query', async () => {
    const f = fixture()
    const bq = f.documents.restore('bq.sql', 'SELECT 1', 'sql', 'lf', undefined, 'bigquery'), other = f.documents.create('other.sql', 'SELECT 2', 'master')
    const holdsJob = vi.fn(async (id: string) => id === bq.id)
    Object.assign(f.queries, { holdsJob })
    await f.files.closeMany([bq.id, other.id])
    expect(f.queries.confirmSessions).toHaveBeenCalledExactlyOnceWith('closeAll', [other.id])
    expect(f.documents.get(bq.id)).toBeDefined()
    expect(f.documents.get(other.id)).toBeUndefined()
    expect(f.files.getSnapshot().error).toBe('1 query is still running and stayed open.')
  })
})

describe('query positions on hot exit', () => {
  function view(lineNumber: number, column: number, firstLine: number) {
    const cursor = { inSelectionMode: true, selectionStart: { lineNumber: 1, column: 1 }, position: { lineNumber, column } }
    return {
      cursorState: [cursor, cursor],
      viewState: { scrollLeft: 200, firstPosition: { lineNumber: firstLine, column: 4 }, firstPositionDeltaTop: -1 },
      contributionsState: { privateState: 'must stay in memory' }
    }
  }

  it('samples the primary caret and viewport again without rereading cached text or displacing a pin', () => {
    const { documents } = fixture()
    const query = documents.create('query.sql', 'one\ntwo\nthree', 'master')
    documents.setPinned(query.id, true)
    const editor = new TestEditor(), cache: KeptSessionCache = new Map()
    documents.showIn(editor.asEditor(), query.id)
    const read = vi.spyOn(documents, 'getText')
    const capture = (budget?: number) => keptSession(documents, () => undefined, { cache, budget, pinnedOnly: true }).session.documents[0]!
    editor.viewState = view(1, 3, 1)
    const first = capture()
    editor.viewState = view(1, 3, 3)
    const scrolled = capture()
    editor.viewState = view(2, 4, 3)
    const moved = capture()
    expect(first.position).toEqual({ line: 1, column: 3, firstLine: 1 })
    expect(scrolled.position).toEqual({ line: 1, column: 3, firstLine: 3 })
    expect(moved.position).toEqual({ line: 2, column: 4, firstLine: 3 })
    expect(JSON.stringify(moved)).not.toMatch(/selection|cursorState|privateState|scrollLeft|contributions/i)
    const bytes = utf8ByteLength(JSON.stringify(moved)) + 2
    expect(capture(bytes)).toEqual(moved)
    expect(capture(bytes - 1)).toEqual({ ...moved, position: undefined })
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('keeps an unseen query through another close, bounds it to reread text and applies it only on first display', () => {
    const { documents } = fixture()
    const query = documents.reopen({ name: 'short.sql', kind: 'sql', eol: 'lf', dirty: false, file: file('short.sql'), text: 'one\nx',
      position: { line: 50, column: 25, firstLine: 20 } })
    const other = documents.create('other.sql', 'SELECT 1', 'master')
    const editor = new TestEditor()
    documents.showIn(editor.asEditor(), other.id)
    const captured = keptSession(documents, () => undefined).session.documents[0]!
    expect(captured.position).toEqual({ line: 2, column: 2, firstLine: 2 })
    expect(captured.text).toBeUndefined()
    documents.showIn(editor.asEditor(), query.id)
    const caret = { lineNumber: 2, column: 2 }
    expect(editor.viewState?.cursorState).toEqual([{ inSelectionMode: false, selectionStart: caret, position: caret }])
    expect(editor.viewState?.viewState.firstPosition.lineNumber).toBe(2)
    expect(editor.focused).toBe(0)
    editor.viewState = view(1, 2, 1)
    documents.showIn(editor.asEditor(), other.id)
    documents.showIn(editor.asEditor(), query.id)
    expect(editor.viewState).toEqual(view(1, 2, 1))
  })

  it('inserts at an unseen restored caret without losing top padding on first display', () => {
    const { documents } = fixture()
    const query = documents.reopen({ name: 'query.sql', kind: 'sql', eol: 'lf', dirty: true, text: 'abc\ndef',
      position: { line: 1, column: 2, firstLine: 1 } })
    expect(documents.insertAtCaret(query.id, 'XYZ')).toBe(true)
    expect(documents.getText(query.id)).toBe('aXYZbc\ndef')
    const editor = new TestEditor()
    documents.showIn(editor.asEditor(), query.id)
    expect(editor.viewState?.viewState.firstPositionDeltaTop).toBe(editor.getTopForLineNumber(1))
    expect(editor.viewState?.cursorState[0].position).toEqual({ lineNumber: 1, column: 5 })
  })

  it('restores both split panes independently, preserving top padding and giving explicit navigation priority', () => {
    const { documents } = fixture()
    const split = documents.openMultiQuery({ mode: 'cross', targets: [], sql: 'one\ntwo', bigQuerySql: 'three\nfour\nfive' })
    const a = new TestEditor(), b = new TestEditor()
    documents.showIn(a.asEditor(), split.id)
    documents.showIn(b.asEditor(), split.id, 'secondary')
    a.viewState = view(2, 2, 1)
    b.viewState = view(3, 4, 2)
    documents.detachDocument(split.id)
    const saved = keptSession(documents, () => undefined).session.documents[0]!
    expect(saved.position).toEqual({ line: 2, column: 2, firstLine: 1 })
    expect(saved.secondaryPosition).toEqual({ line: 3, column: 4, firstLine: 2 })
    const next = documents.reopen({ ...saved, text: saved.text! })
    expect(documents.revealLine(next.id, 1, documents.revision(next.id), 'bigquery')).toBe(true)
    documents.showIn(a.asEditor(), next.id)
    documents.showIn(b.asEditor(), next.id, 'secondary')
    expect(a.viewState?.viewState.firstPositionDeltaTop).toBe(a.getTopForLineNumber(1))
    expect(a.viewState?.cursorState[0].position).toEqual({ lineNumber: 2, column: 2 })
    expect(b.viewState?.cursorState[0].position).toEqual({ lineNumber: 3, column: 4 })
    expect(b.position).toEqual({ lineNumber: 1, column: 1 })
    expect(b.revealedLine).toBe(1)
  })
})

describe('hot exit byte counting, per-close cache and maxChars guard', () => {
  it('measures UTF-8 and JSON-encoded string byte lengths identically to TextEncoder without large allocations', () => {
    const encoder = new TextEncoder()
    const samples = [
      '',
      'SELECT 1',
      'quotes " and \\ backslashes\n\r\t\b\f and controls \x00\x01\x1f',
      '2-byte café ñ ü and 3-byte 日本語 — €',
      '4-byte surrogate pairs 🚀𝄞😀 mixed with ASCII',
      'lone high \ud800 and lone low \udc00 and trailing high \udbff'
    ]
    for (const sample of samples) {
      expect(utf8ByteLength(sample)).toBe(encoder.encode(sample).length)
      expect(jsonStringUtf8Bytes(sample)).toBe(encoder.encode(JSON.stringify(sample)).length)
    }
  })
  it('reuses cached per-tab entries between hotExit(false) and hotExit(true) during closeWindow while invalidating on edits', async () => {
    const f = fixture()
    const tab = f.documents.create('Query1.sql', 'SELECT 1', 'master')
    const getText = vi.spyOn(f.documents, 'getText')
    await f.files.closeWindow(async () => {})
    expect(getText).toHaveBeenCalledTimes(1)
    expect(f.kept).toHaveLength(1)
    expect(f.kept[0]?.documents[0]?.text).toBe('SELECT 1')

    // Cache invalidates automatically when editRevision changes between two keptSession calls.
    const cache: KeptSessionCache = new Map()
    const first = keptSession(f.documents, () => undefined, { cache })
    expect(first.session.documents[0]?.text).toBe('SELECT 1')
    f.model(tab.id).edit('SELECT 2')
    const second = keptSession(f.documents, () => undefined, { cache })
    expect(second.session.documents[0]?.text).toBe('SELECT 2')
  })
  it('skips dirty tabs exceeding per-kind maxChars so closeWindow falls back to confirmClose instead of failing sessionWriteSchema', async () => {
    const f = fixture()
    const small = f.documents.create('Small.sql', 'SELECT 1', 'master')
    const huge = f.documents.create('Huge.sql', 'SELECT 2', 'master')
    const hugeXml = f.documents.restore('Huge.xml', '<a/>', 'xml', 'lf')
    f.model(huge.id).edit('SELECT 2 edited')
    f.model(hugeXml.id).edit('<a edited="1"/>')
    const realGetText = f.documents.getText.bind(f.documents)
    const oversizedSql = 'a'.repeat(documentMaxChars.sql + 1)
    const oversizedXml = 'b'.repeat(documentMaxChars.xml + 1)
    vi.spyOn(f.documents, 'getText').mockImplementation(id => id === huge.id ? oversizedSql : id === hugeXml.id ? oversizedXml : realGetText(id))

    const captured = keptSession(f.documents, () => undefined)
    expect([...captured.kept]).toEqual([small.id])
    expect(captured.session.documents.map(doc => doc.name)).toEqual(['Small.sql'])

    // Unpinned oversized dirty tabs prompt via confirmClose, while normal tabs are kept and closeWindow succeeds.
    await f.files.closeWindow(async () => {})
    expect(f.api.confirmClose).toHaveBeenCalledTimes(2)
    expect(f.api.keepSession).toHaveBeenCalledTimes(1)
    expect(f.kept[0]?.documents.map(doc => doc.name)).toEqual(['Small.sql'])
    expect(f.api.closeWindow).toHaveBeenCalledTimes(1)

    // A pinned oversized tab fails requireKeptPins clearly instead of silently skipping or failing schema validation.
    f.documents.setPinned(huge.id, true)
    expect(() => requireKeptPins(f.documents.getSnapshot().documents, captured.kept)).toThrow(/Huge\.sql/)
  })
  it('keeps dirty Table Designer drafts through hot exit, skips clean ones, and reopens or reports unreadable drafts', async () => {
    const connectionTargets = new ConnectionTargetService(), targetId = crypto.randomUUID()
    connectionTargets.add({ id: targetId, options: { ...connectionDefaults('win32'), server: 'sql01' }, details: { autoReconnect: 'inherit' }, inExplorer: true, resumeWanted: true })
    const f = fixture({ connectionTargets })
    const reopenedCalls: unknown[] = []
    let keptState = JSON.stringify({ version: 1, kind: 'tableDesigner', server: 'sql01', database: 'AppData', schema: 'dbo', name: 'Orders', nameChosen: false, rows: [{ name: 'Id', typeText: 'int', allowNulls: false }], primaryKey: [0] })
    f.documents.registerProvider({
      kind: 'tableDesigner', inSaveAll: true, save: async () => true, canClose: () => undefined, revision: () => 1,
      focus: () => {}, closed: () => {}, follows: () => false,
      keep: id => f.documents.get(id)?.dirty ? keptState : undefined,
      reopenKept: kept => {
        reopenedCalls.push(kept)
        if (kept.state === 'corrupt') throw new Error('bad')
        return f.documents.openKeptCustom('tableDesigner', kept.name, kept.database ?? 'AppData', kept.targetId)
      }
    })
    const clean = f.documents.openCustom('tableDesigner', 'sql01.AppData - dbo.Table_1', undefined, 'AppData')
    f.documents.update(clean.id, { targetId })
    const dirty = f.documents.openCustom('tableDesigner', 'sql01.AppData - dbo.Orders', undefined, 'AppData')
    f.documents.update(dirty.id, { targetId })
    f.documents.setDirty(dirty.id, true)
    f.documents.setPinned(dirty.id, true)

    const captured = keptSession(f.documents, () => 'sql01', { connectionTargets, pinnedOnly: true })
    expect([...captured.kept]).toEqual([dirty.id])
    expect(captured.session.documents).toHaveLength(1)
    expect(captured.session.documents[0]).toMatchObject({ kind: 'tableDesigner', name: 'sql01.AppData - dbo.Orders', dirty: true, pinned: true, targetId, attachWanted: true, database: 'AppData', text: keptState })

    // Restore valid (pinned) and corrupt Table Designer records.
    const f2 = fixture({ connectionTargets })
    f2.documents.registerProvider({
      kind: 'tableDesigner', inSaveAll: true, save: async () => true, canClose: () => undefined, revision: () => 1,
      focus: () => {}, closed: () => {}, follows: () => false,
      reopenKept: kept => {
        if (kept.state === 'corrupt') throw new Error('unreadable')
        return f2.documents.openKeptCustom('tableDesigner', kept.name, kept.database ?? 'AppData', kept.targetId)
      }
    })
    const takeSession = vi.fn(async (): Promise<{ ok: true; value: RestoredSession }> => ({
      ok: true,
      value: {
        documents: [
          { name: 'sql01.AppData - dbo.Orders', kind: 'tableDesigner', eol: 'lf', dirty: true, pinned: true, targetId, attachWanted: true, database: 'AppData', text: keptState },
          { name: 'sql01.AppData - dbo.Broken', kind: 'tableDesigner', eol: 'lf', dirty: true, targetId, attachWanted: true, database: 'AppData', text: 'corrupt' }
        ],
        activeIndex: 0,
        problems: []
      }
    }))
    const opened = await restoreSession({
      api: { hotExit: true, takeSession, finishSessionRestore: vi.fn(async () => ({ ok: true as const, value: undefined })) },
      documents: f2.documents,
      files: f2.files
    })
    expect(opened).toBe(1)
    expect(f2.documents.getSnapshot().documents).toHaveLength(1)
    expect(f2.documents.getSnapshot().documents[0]).toMatchObject({ kind: 'tableDesigner', dirty: true, pinned: true, targetId, database: 'AppData' })
    expect(f2.files.getSnapshot().error).toContain('Broken')
    expect(f2.files.getSnapshot().error).toContain('not a table design this version can read')
  })
})
