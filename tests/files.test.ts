import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import type { editor } from 'monaco-editor'
import { createFormatOnSaveGate, SqlFormattingService } from '../src/renderer/src/services/sql-formatting'
import { defaultSettings } from '../src/shared/settings/catalog'
import type { ApiResult, OpenedFiles, OpenSqlFile, RecentFile, VariaApi } from '../src/shared/contracts'
import type { WorkspaceId } from '../src/shared/workspace'
import { FileService, type FileServiceOptions } from '../src/renderer/src/services/files'
import type { QueryService } from '../src/renderer/src/services/queries'
import { CommandService } from '../src/renderer/src/core/commands'
import { filesContribution, watchExternalChanges } from '../src/renderer/src/contributions/files'
import { windows } from '../src/renderer/src/core/windows'
import { deferred, documentFixture, type SaveResponse } from './fixtures/documents'
import { connectionInfo, connectionOptions, manualTimers } from './fixtures/workbench'
import { contextRecord } from '../src/shared/commands/context-keys'
import type { EditorGroupSnapshot } from '../src/renderer/src/services/editor-groups'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import { gridLimits } from '../src/renderer/src/grid/constants'

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })
const openedFile = (id = 'opened', path = 'C:/opened.sql'): OpenSqlFile => ({ id, path, name: path.split('/').at(-1)!, content: 'SELECT 1', encoding: 'utf8', readOnly: false, eol: 'lf', mixedEol: false })
function fixture(extraOptions: Pick<FileServiceOptions, 'beforeSave' | 'reviewUnsaved' | 'onSsisLaunchFiles'> & {
  recentFiles?: RecentFile[]
  pickRecent?: (options: unknown) => Promise<{ id: string } | undefined>
} = {}) {
  const extraConnections = new Map<string, LiveConnection>([
    ['server-b', { ...connectionInfo('server-b'), options: connectionOptions, database: 'sales' }]
  ])
  const liveConnections: LiveConnection[] = []
  const connections = {
    get: (id: string) => liveConnections.find(connection => connection.id === id) ?? extraConnections.get(id),
    live: () => liveConnections
  }
  const doc = documentFixture({ database: id => connections.get(id)?.database, provider: id => { const connection = connections.get(id); return connection ? connection.providerId ?? 'sqlserver' : undefined } })
  const api = {
    ...doc.api,
    openSqlFiles: vi.fn<VariaApi['openSqlFiles']>(async () => ({ ok: true, value: { files: [], errors: [] } })),
    releaseSqlFile: vi.fn<VariaApi['releaseSqlFile']>(async () => ({ ok: true, value: undefined })),
    confirmClose: vi.fn<VariaApi['confirmClose']>(async () => ({ ok: true, value: 'discard' })),
    closeWindow: vi.fn<VariaApi['closeWindow']>(async () => {}),
    closeWindowCancelled: vi.fn<VariaApi['closeWindowCancelled']>(),
    openRecentFile: vi.fn<VariaApi['openRecentFile']>(async () => ({ ok: true, value: { files: [], errors: [] } })),
    checkSqlFiles: vi.fn<VariaApi['checkSqlFiles']>(async () => ({ ok: true, value: [] })),
    reloadSqlFile: vi.fn<VariaApi['reloadSqlFile']>(async () => ({ ok: false, error: 'Not in this test.' })),
    keepSqlFile: vi.fn<VariaApi['keepSqlFile']>(async () => ({ ok: true, value: undefined })),
    confirmReload: vi.fn<VariaApi['confirmReload']>(async () => ({ ok: true, value: 'no' }))
  }
  // Reload modified files unless there are unsaved changes.
  const options = { autoReload: false }
  // Nothing to ask about unless a test says otherwise: every session ends plainly.
  const queries = { isRunning: vi.fn<(id: string) => boolean>(() => false), mayHaveTransaction: vi.fn<(id: string) => Promise<boolean>>(async () => false), confirmSessions: vi.fn<QueryService['confirmSessions']>(async () => new Map()), sessionNote: vi.fn<QueryService['sessionNote']>() }
  const { recentFiles: initialRecent, pickRecent, ...serviceOptions } = extraOptions
  const files = new FileService(doc.documents, queries, api, { autoReload: () => options.autoReload, ...serviceOptions })
  // Focus is in Object Explorer when `explorer.panel` says so; its selection is `explorer.target`.
  const explorer: { panel: '' | 'explorer'; target?: { connectionId: string; database?: string }; selected?: string; workspace: WorkspaceId } = { panel: '', workspace: 'sql' }
  const context = { get: () => contextRecord('win32', { activePanel: explorer.panel, activeWorkspace: explorer.workspace }) }
  const commands = new CommandService({ state: () => context.get() })
  const groups = { groups: [] as EditorGroupSnapshot['groups'], activeGroup: '' }
  const recent = initialRecent ?? []
  const recentStore = { getSnapshot: () => recent as readonly RecentFile[], subscribe: () => () => {} }
  const quickInput = pickRecent ? { pick: vi.fn(pickRecent) as never } : undefined
  const contribution = filesContribution({
    files, commands, documents: doc.documents, context, connections,
    explorer: { queryTarget: () => explorer.target, target: () => explorer.selected ? { connectionId: explorer.selected } as never : undefined }, editorGroups: { getSnapshot: () => groups },
    ...(initialRecent ? { recentFiles: recentStore } : {}),
    ...(quickInput ? { quickInput } : {})
  }, { writeClipboardText: async () => ({ ok: true, value: undefined }), revealSqlFile: async () => ({ ok: true, value: undefined }) })
  doc.documents.create('SQLQuery1.sql', '', 'master', 'server-a')
  cleanups.push(() => { contribution.dispose(); commands.dispose(); files.dispose(); doc.documents.dispose() })
  return { ...doc, api, queries, files, commands, contribution, explorer, options, groups, recent, quickInput, liveConnections, extraConnections }
}

describe('file commands', () => {
  it('preflights every dirty query before closing any and keeps an explicitly saved file if a later prompt cancels', async () => {
    const f = fixture(), first = f.documents.create('first.sql', 'SELECT 1', 'Sales', 'server-a', true), second = f.documents.create('second.sql', 'SELECT 2', 'Accounts', 'server-a', true)
    f.api.confirmClose.mockResolvedValueOnce({ ok: true, value: 'save' }).mockResolvedValueOnce({ ok: true, value: 'cancel' })
    expect(await f.files.prepareQueryClose([first.id, second.id])).toBeUndefined()
    expect(f.documents.get(first.id)?.dirty).toBe(false)
    expect(f.documents.get(second.id)?.dirty).toBe(true)
    expect(f.api.closeQuerySession).not.toHaveBeenCalled()
    expect(f.api.releaseSqlFile).not.toHaveBeenCalled()
  })
  it('rejects an edit to an earlier query during a later save prompt without closing anything', async () => {
    const f = fixture(), first = f.documents.create('first.sql', 'SELECT 1', 'Sales', 'server-a', true), second = f.documents.create('second.sql', 'SELECT 2', 'Accounts', 'server-a', true)
    f.api.confirmClose.mockResolvedValueOnce({ ok: true, value: 'discard' }).mockImplementationOnce(async () => {
      f.model(first.id).edit('SELECT 3')
      return { ok: true, value: 'discard' }
    })
    await expect(f.files.prepareQueryClose([first.id, second.id])).rejects.toThrow('changed while confirming disconnect')
    expect(f.documents.get(first.id)).toBeDefined()
    expect(f.documents.get(second.id)).toBeDefined()
    expect(f.api.closeQuerySession).not.toHaveBeenCalled()
  })
  it('rejects a changed connection, name or file after close approval, but not a database', async () => {
    const f = fixture(), first = f.documents.create('first.sql', 'SELECT 1', 'Sales', 'server-a')
    const prepared = await f.files.prepareQueryClose([first.id])
    f.documents.update(first.id, { database: 'Other', connectionId: 'server-b' })
    expect(() => f.files.validateQueryClose(prepared!)).toThrow('changed while confirming disconnect')
    // What a cancelled run leaves behind as it settles is no change of the user's; another name or file is.
    f.documents.update(first.id, { connectionId: 'server-a', sessionNotice: 'lost' })
    expect(() => f.files.validateQueryClose(prepared!)).not.toThrow()
    for (const [change, back] of [[{ name: 'second.sql' }, { name: 'first.sql' }], [{ file: openedFile() }, { file: undefined }]]) {
      f.documents.update(first.id, change)
      expect(() => f.files.validateQueryClose(prepared!)).toThrow('changed while confirming disconnect')
      f.documents.update(first.id, back)
    }
    expect(f.api.closeQuerySession).not.toHaveBeenCalled()
  })
  it('creates a group-header query on that group\'s shown server and database despite focus elsewhere', async () => {
    const { documents, commands, groups, explorer } = fixture()
    const shown = documents.create('group.sql', 'SELECT 1', 'Orders', 'server-b')
    documents.create('elsewhere.sql', '', 'master', 'server-a')
    groups.groups = [{ id: 'g2', active: shown.id, documents: [shown.id] }]
    explorer.panel = 'explorer'
    explorer.target = { connectionId: 'server-a', database: 'WrongDatabase' }
    await commands.run('file.new', { editorGroup: 'g2' })
    expect(documents.active).toMatchObject({ connectionId: 'server-b', database: 'Orders' })
    const before = documents.getSnapshot().documents.length
    await commands.run('file.new', { editorGroup: 'gone' })
    expect(documents.getSnapshot().documents).toHaveLength(before)
  })
  it('puts the keyboard in a new query at once, or once it is drawn or the palette or menu it was chosen in lets go of it', async () => {
    const { documents, commands } = fixture(), frames: (() => void)[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => frames.push(callback))
    cleanups.push(() => vi.unstubAllGlobals())
    const focused: (string | undefined)[] = []
    vi.spyOn(documents, 'focusActive').mockImplementation(() => { focused.push(documents.active?.name) })
    await commands.run('file.new')
    expect(focused).toEqual([documents.active!.name])
    // The Query Editor panel was closed: there was no editor to focus until the new query was drawn.
    frames.shift()!()
    expect(focused).toEqual([documents.active!.name, documents.active!.name])
    expect(frames).toEqual([])
    focused.length = 0
    // Focus still held, as by the palette: closing it gives focus back first.
    let held = true
    vi.stubGlobal('document', { querySelector: () => held ? {} : null, activeElement: null })
    await commands.run('file.new')
    expect(focused).toEqual([])
    held = false
    while (frames.length) frames.shift()!()
    expect(focused).toEqual([documents.active!.name])
  })
  it('opens the SSMS query-shortcut commands with their call wherever New Query would open', async () => {
    const { documents, commands, groups, explorer, model } = fixture()
    const shown = documents.create('group.sql', 'SELECT 1', 'Orders', 'server-b')
    documents.create('elsewhere.sql', '', 'master', 'server-a')
    groups.groups = [{ id: 'g2', active: shown.id, documents: [shown.id] }]
    // An editor group's +: that group's shown query.
    await commands.run('query.newSpWho', { editorGroup: 'g2' })
    expect(documents.active).toMatchObject({ connectionId: 'server-b', database: 'Orders', dirty: false })
    expect(model(documents.active!.id).getValue()).toBe('EXEC sp_who;')
    // Object Explorer focused: its selected node's server and database, or the server's database.
    explorer.panel = 'explorer'
    explorer.target = { connectionId: 'server-b', database: 'AppData' }
    await commands.run('query.newSpLock')
    expect(documents.active).toMatchObject({ connectionId: 'server-b', database: 'AppData', dirty: false })
    expect(model(documents.active!.id).getValue()).toBe('EXEC sp_lock;')
    explorer.target = { connectionId: 'server-b' }
    await commands.run('query.newSpHelp')
    expect(documents.active).toMatchObject({ connectionId: 'server-b', database: 'sales' })
    expect(model(documents.active!.id).getValue()).toBe('EXEC sp_help;')
  })
  it('reopens only a successful close as a detached copy, releases its file and keeps close guards', async () => {
    const { documents, commands, model, api } = fixture()
    const file = openedFile('closed-file')
    const original = documents.create(file.name, file.content, 'Orders', 'server-a', false, file)
    model(original.id).edit('SELECT changed')
    api.confirmClose.mockResolvedValueOnce({ ok: true, value: 'cancel' })
    await commands.run('file.close')
    expect(commands.canRun('file.reopenClosed')).toBe(false)
    await commands.run('file.close')
    expect(api.releaseSqlFile).toHaveBeenCalledWith('closed-file')
    expect(commands.canRun('file.reopenClosed')).toBe(true)
    await commands.run('file.reopenClosed')
    expect(documents.active).toMatchObject({ name: file.name, database: 'Orders', dirty: true })
    expect([documents.active?.file, documents.active?.connectionId]).toEqual([undefined, undefined])
    expect(model(documents.active!.id).getValue()).toBe('SELECT changed')
    expect(commands.canRun('file.reopenClosed')).toBe(false)
  })
  it.each(['Actual.SQLPLAN', 'Exported.xml'])('opens %s as a disconnected plan and keeps its file registration and line endings', async name => {
    const { documents, api, commands, model } = fixture()
    api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [{ ...openedFile('plan', 'C:/' + name), kind: 'sqlplan', content: '<ShowPlanXML/>', eol: 'crlf' }], errors: [] } })
    await commands.run('file.open')
    expect(documents.active).toMatchObject({ kind: 'sqlplan', database: '', connectionId: undefined, file: { id: 'plan' }, dirty: false })
    expect(model(documents.active!.id).language).toBe('xml')
    expect(api.releaseSqlFile).not.toHaveBeenCalled()
  })
  it('creates numbered queries with the active target and respects the document lock', async () => {
    const { documents, commands } = fixture()
    documents.update(documents.active!.id, { database: 'analytics' })
    await commands.run('file.new')
    expect(documents.active).toMatchObject({ name: 'SQLQuery2.sql', database: 'analytics', connectionId: 'server-a', dirty: false })
    const pending = deferred<void>(), busy = documents.runTask(() => pending.promise)
    await commands.run('file.new')
    expect(documents.getSnapshot().documents).toHaveLength(2)
    pending.resolve(); await busy
    await commands.run('file.new')
    expect(documents.active?.name).toBe('SQLQuery3.sql')
  })
  it('opens New Query on the selected Object Explorer node\'s server and database while the tree has focus, as SSMS does', async () => {
    const { documents, commands, explorer } = fixture()
    explorer.target = { connectionId: 'server-b', database: 'AppData' }
    // Elsewhere, the active query's target, whatever Object Explorer has selected.
    await commands.run('file.new')
    expect(documents.active).toMatchObject({ name: 'SQLQuery2.sql', connectionId: 'server-a', database: 'master' })
    explorer.panel = 'explorer'
    await commands.run('file.new')
    expect(documents.active).toMatchObject({ name: 'SQLQuery3.sql', connectionId: 'server-b', database: 'AppData' })
    // A server node: its connection's database.
    explorer.target = { connectionId: 'server-b' }
    await commands.run('file.new')
    expect(documents.active).toMatchObject({ connectionId: 'server-b', database: 'sales' })
    // Nothing selected: as anywhere else.
    explorer.target = undefined
    await commands.run('file.new')
    expect(documents.active).toMatchObject({ connectionId: 'server-b', database: 'sales', name: 'SQLQuery5.sql' })
  })
  it('does not inherit an active query or a sole live server over a hidden Explorer selection', async () => {
    const { documents, commands, explorer, groups, liveConnections, extraConnections } = fixture()
    liveConnections.push({ ...connectionInfo('server-a'), options: connectionOptions, database: 'Production' })
    extraConnections.set('hidden', { ...connectionInfo('hidden'), options: connectionOptions, database: 'Dev', inExplorer: false })
    // The tree can still expose a previous row while the connection is already hidden.
    explorer.target = { connectionId: 'hidden' }
    explorer.selected = 'hidden'
    explorer.panel = 'explorer'
    await commands.run('file.new')
    expect(documents.active?.connectionId).toBeUndefined()
    await commands.run('file.closeAll')
    explorer.panel = ''
    explorer.target = undefined
    groups.groups = [{ id: 'empty', documents: [] }]
    await commands.run('file.new', { editorGroup: 'empty' })
    expect(documents.active?.database).toBe('master')
    expect(documents.active?.connectionId).toBeUndefined()
  })

  it('opens New Query on Object Explorer\'s selected server or the only live connection when no query is open', async () => {
    const { documents, commands, explorer, liveConnections } = fixture()
    const serverA: LiveConnection = { ...connectionInfo('server-a'), options: connectionOptions, database: 'analytics' }
    const serverB: LiveConnection = { ...connectionInfo('server-b'), options: connectionOptions, database: 'sales' }
    // Close the last open query so the editor area is empty and Object Explorer does not have focus.
    await commands.run('file.close')
    expect(documents.active).toBeUndefined()
    expect(explorer.panel).toBe('')

    // Selected server node in Object Explorer (without tree focus): uses that server and its database.
    explorer.target = { connectionId: 'server-b' }
    await commands.run('file.new')
    expect(documents.active).toMatchObject({ connectionId: 'server-b', database: 'sales' })

    // Close again, select a database node in Object Explorer (without tree focus): preserves the node's database.
    await commands.run('file.close')
    explorer.target = { connectionId: 'server-b', database: 'AppData' }
    await commands.run('file.new')
    expect(documents.active).toMatchObject({ connectionId: 'server-b', database: 'AppData' })

    // Nothing usable selected in Object Explorer, exactly one live connection: uses that live connection.
    await commands.run('file.close')
    explorer.target = undefined
    liveConnections.push(serverA)
    await commands.run('file.new')
    expect(documents.active).toMatchObject({ connectionId: 'server-a', database: 'analytics' })

    // Nothing usable selected and two live connections: opens disconnected rather than picking arbitrarily.
    await commands.run('file.close')
    liveConnections.push(serverB)
    await commands.run('file.new')
    const disconnectedFirst = documents.active
    expect(disconnectedFirst).toMatchObject({ database: 'master' })
    expect(disconnectedFirst?.connectionId).toBeUndefined()

    // Active query disconnected on purpose: New Query copies the disconnected state while focus is outside the tree.
    explorer.target = { connectionId: 'server-b', database: 'AppData' }
    liveConnections.splice(1) // back to one live connection
    await commands.run('file.new')
    const disconnectedSecond = documents.active
    expect(disconnectedSecond?.id).not.toBe(disconnectedFirst?.id)
    expect(disconnectedSecond).toMatchObject({ database: 'master' })
    expect(disconnectedSecond?.connectionId).toBeUndefined()

    // With the tree focused and nothing selected, an intentionally disconnected active query still stays disconnected.
    explorer.panel = 'explorer'
    explorer.target = undefined
    await commands.run('file.new')
    const disconnectedThird = documents.active
    expect(disconnectedThird?.id).not.toBe(disconnectedSecond?.id)
    expect(disconnectedThird).toMatchObject({ database: 'master' })
    expect(disconnectedThird?.connectionId).toBeUndefined()

    // With the tree focused and a usable node selected, New Query uses that node as in SSMS.
    explorer.target = { connectionId: 'server-b', database: 'AppData' }
    await commands.run('file.new')
    expect(documents.active).toMatchObject({ connectionId: 'server-b', database: 'AppData' })
  })
  it('falls back from tabs of no server and empty groups, keeps the server of a custom tab, connected or lost, and enforces SQL-Server-only refusal on the resolved target', async () => {
    const { documents, commands, explorer, groups, liveConnections, extraConnections } = fixture()
    const bigQuery: LiveConnection = {
      ...connectionInfo('bq-1'),
      database: '',
      providerId: 'bigquery',
      options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' }
    }
    extraConnections.set('bq-1', bigQuery)
    const reportError = vi.spyOn(commands, 'reportError')

    // Close the initial query; register custom providers for a connectionless tab (help) and a connected tab (tableDesigner).
    await commands.run('file.close')
    const stubProvider = (kind: 'help' | 'tableDesigner') => ({ kind, inSaveAll: false, saves: false, save: async () => true, closed: () => {}, canClose: () => undefined, revision: () => 0, follows: () => false, focus: () => {} })
    const helpReg = documents.registerProvider(stubProvider('help'))
    const designerReg = documents.registerProvider(stubProvider('tableDesigner'))
    cleanups.push(() => { helpReg.dispose(); designerReg.dispose() })

    // Connectionless non-query tab (e.g. Getting Started): uses Object Explorer selection or the only live connection.
    const help = documents.openCustom('help', 'Getting Started', undefined, '')
    explorer.target = { connectionId: 'server-b', database: 'AppData' }
    await commands.run('file.new')
    expect(documents.active).toMatchObject({ connectionId: 'server-b', database: 'AppData' })
    await commands.run('file.close')
    documents.activate(help.id)
    explorer.target = undefined
    liveConnections.push({ ...connectionInfo('server-a'), options: connectionOptions, database: 'analytics' })
    await commands.run('file.new')
    expect(documents.active).toMatchObject({ connectionId: 'server-a', database: 'analytics' })

    // Connectionless value tab (XML): also falls back instead of opening disconnected.
    const xml = documents.openText({ name: 'value.xml', text: '<a/>', kind: 'xml' })
    documents.activate(xml.id)
    await commands.run('file.new')
    expect(documents.active).toMatchObject({ connectionId: 'server-a', database: 'analytics' })

    // Connected custom tab (Table Designer): copies that tab's connection and database over Explorer selection.
    const designer = documents.openCustom('tableDesigner', 'dbo.Orders', 'server-b', 'Orders')
    documents.activate(designer.id)
    explorer.target = { connectionId: 'server-a', database: 'WrongDb' }
    await commands.run('file.new')
    expect(documents.active).toMatchObject({ connectionId: 'server-b', database: 'Orders' })

    // Custom tab whose connection was lost: stays on its own server, though another is selected and one other is live,
    // from the toolbar and from its group's + button.
    extraConnections.set('dead-sql', { ...connectionInfo('dead-sql'), options: connectionOptions, database: 'Orders', lost: true })
    const lostDesigner = documents.openCustom('tableDesigner', 'dbo.Lost', 'dead-sql', 'Orders')
    documents.activate(lostDesigner.id)
    explorer.target = { connectionId: 'server-b', database: 'AppData' }
    groups.groups = [{ id: 'g-lost', active: lostDesigner.id, documents: [lostDesigner.id] }]
    expect(liveConnections).toHaveLength(1)
    for (const args of [undefined, { editorGroup: 'g-lost' }]) {
      documents.activate(lostDesigner.id)
      await commands.run('file.new', args)
      expect(documents.active?.id).not.toBe(lostDesigner.id)
      expect(documents.active).toMatchObject({ connectionId: 'dead-sql', database: 'Orders' })
    }
    // The focused tree's selection is an explicit choice, as it is from a query.
    documents.activate(lostDesigner.id)
    explorer.panel = 'explorer'
    await commands.run('file.new')
    expect(documents.active).toMatchObject({ connectionId: 'server-b', database: 'AppData' })
    explorer.panel = ''
    explorer.target = undefined

    // A tab that only remembers its server (disconnected from Object Explorer, or reopened at startup): opens disconnected.
    const keptDesigner = documents.openKeptCustom('tableDesigner', 'dbo.Kept', 'Orders', 'target-a')
    groups.groups = [{ id: 'g-kept', active: keptDesigner.id, documents: [keptDesigner.id] }]
    for (const args of [undefined, { editorGroup: 'g-kept' }]) {
      documents.activate(keptDesigner.id)
      await commands.run('file.new', args)
      expect(documents.active?.id).not.toBe(keptDesigner.id)
      expect(documents.active?.connectionId).toBeUndefined()
    }

    // SQL Server connection with an empty database string resolves to 'master'; BigQuery with a default dataset keeps it.
    await commands.run('file.closeAll')
    liveConnections.splice(0, liveConnections.length,
      { ...connectionInfo('sql-empty-db'), options: connectionOptions, database: '' },
      { ...connectionInfo('hidden-sql'), options: connectionOptions, database: 'HiddenDb', inExplorer: false })
    await commands.run('file.new')
    expect(documents.active).toMatchObject({ connectionId: 'sql-empty-db', database: 'master' })

    await commands.run('file.closeAll')
    const bigQueryWithDataset: LiveConnection = { ...bigQuery, id: 'bq-ds', database: 'sales' }
    extraConnections.set('bq-ds', bigQueryWithDataset)
    liveConnections.splice(0, liveConnections.length, bigQueryWithDataset)
    await commands.run('file.new')
    expect(documents.active).toMatchObject({ connectionId: 'bq-ds', database: 'sales' })

    // Empty editor area + BigQuery selected in Object Explorer (without tree focus): T-SQL procedure shortcut is refused.
    await commands.run('file.closeAll')
    expect(documents.active).toBeUndefined()
    explorer.panel = ''
    explorer.target = { connectionId: 'bq-1' }
    await commands.run('query.newSpWho')
    expect(documents.getSnapshot().documents).toHaveLength(0)
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenLastCalledWith('This is a SQL Server command. Select a SQL Server connection first.')

    // Empty editor area + nothing selected + BigQuery is the only live connection: T-SQL procedure shortcut is also refused.
    explorer.target = undefined
    liveConnections.splice(0, liveConnections.length, bigQuery)
    await commands.run('query.newSpHelp')
    expect(documents.getSnapshot().documents).toHaveLength(0)
    expect(reportError).toHaveBeenCalledTimes(2)

    // Empty editor group (+ button / strip double-click): uses the fallback target and enforces the same refusal.
    groups.groups = [{ id: 'g-empty', active: '', documents: [] }]
    await commands.run('query.newSpLock', { editorGroup: 'g-empty' })
    expect(documents.getSnapshot().documents).toHaveLength(0)
    expect(reportError).toHaveBeenCalledTimes(3)
    explorer.target = { connectionId: 'server-b', database: 'AppData' }
    await commands.run('file.new', { editorGroup: 'g-empty' })
    expect(documents.active).toMatchObject({ connectionId: 'server-b', database: 'AppData' })

    // Editor group showing an intentionally disconnected query stays disconnected even with a live server selected.
    const disconnectedQuery = documents.create('disconnected.sql', '', 'master', undefined)
    groups.groups = [{ id: 'g-disc', active: disconnectedQuery.id, documents: [disconnectedQuery.id] }]
    await commands.run('file.new', { editorGroup: 'g-disc' })
    expect(documents.active?.id).not.toBe(disconnectedQuery.id)
    expect(documents.active).toMatchObject({ database: 'master' })
    expect(documents.active?.connectionId).toBeUndefined()

    // Editor group showing a connectionless non-query tab uses the fallback target.
    const groupHelp = documents.openCustom('help', 'Getting Started', undefined, '')
    groups.groups = [{ id: 'g-help', active: groupHelp.id, documents: [groupHelp.id] }]
    await commands.run('file.new', { editorGroup: 'g-help' })
    expect(documents.active).toMatchObject({ connectionId: 'server-b', database: 'AppData' })

    // Stale group.active with no fallback must open disconnected instead of inheriting documents.active (e.g. BigQuery) or bypassing refusal.
    const activeBq = documents.create('bq.sql', '', '', 'bq-1')
    documents.activate(activeBq.id)
    explorer.target = undefined
    liveConnections.splice(0, liveConnections.length,
      { ...connectionInfo('server-a'), options: connectionOptions, database: 'analytics' },
      { ...connectionInfo('server-b'), options: connectionOptions, database: 'sales' })
    groups.groups = [{ id: 'g-stale', active: 'missing-doc-id', documents: [] }]
    await commands.run('query.newSpWho', { editorGroup: 'g-stale' })
    expect(documents.active?.id).not.toBe(activeBq.id)
    expect(documents.active).toMatchObject({ database: 'master' })
    expect(documents.active?.connectionId).toBeUndefined()
    expect(reportError).toHaveBeenCalledTimes(3)
  })
  it('captures the open-dialog target and opens multiple clean documents', async () => {
    const { documents, api, commands } = fixture()
    documents.update(documents.active!.id, { database: 'analytics' })
    const pending = deferred<ApiResult<OpenedFiles>>()
    api.openSqlFiles.mockReturnValueOnce(pending.promise)
    const opening = commands.run('file.open')
    documents.create('other.sql', '', 'other-database', 'server-b')
    pending.resolve({ ok: true, value: { files: [openedFile('first', 'C:/first.sql'), openedFile('second', 'C:/second.sql')], errors: [] } })
    await opening
    const opened = documents.getSnapshot().documents.filter(document => document.file)
    expect(opened.map(document => [document.connectionId, document.database, document.dirty])).toEqual([['server-a', 'analytics', false], ['server-a', 'analytics', false]])
    expect(documents.active?.file?.id).toBe('second')
    expect(api.releaseSqlFile).not.toHaveBeenCalled()
  })
  it('reopens an existing document without overwriting edits, replacing its model, or releasing its file', async () => {
    const { documents, model, api, commands, events } = fixture()
    const file = openedFile()
    const tab = documents.create(file.name, file.content, 'master', 'server-a', false, file)
    model(tab.id).edit('SELECT unsaved')
    const activate = vi.fn()
    events.subscribe(event => { if (event.type === 'documents.activated') activate(event.tabId) })
    api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [file], errors: [] } })
    await commands.run('file.open')
    expect(documents.getSnapshot().documents).toHaveLength(2)
    expect(model(tab.id).getValue()).toBe('SELECT unsaved')
    expect(model(tab.id).disposed).toBe(false)
    expect(activate).toHaveBeenCalledWith(tab.id)
    expect(api.releaseSqlFile).not.toHaveBeenCalled()
  })
  it('finds an open file\'s tab by the id main gave it, whatever path spelling main returns', async () => {
    const { documents, api, commands, events } = fixture()
    const tab = documents.create('Orders.sql', 'SELECT 1', 'master', 'server-a', false, openedFile('orders', 'C:/Orders.sql'))
    const activate = vi.fn()
    events.subscribe(event => { if (event.type === 'documents.activated') activate(event.tabId) })
    api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [openedFile('orders', 'C:/ORDERS.SQL')], errors: [] } })
    await commands.run('file.open')
    expect(documents.getSnapshot().documents.filter(document => document.file?.id === 'orders')).toHaveLength(1)
    expect(activate).toHaveBeenCalledWith(tab.id)
  })
  it('saves an explicit document and keeps that target when activation changes during Save As', async () => {
    const { documents, model, api, commands } = fixture()
    const left = documents.active!
    model(left.id).edit('SELECT left')
    const right = documents.newQuery('SELECT right')
    const pending = deferred<SaveResponse>()
    api.saveSqlFile.mockReturnValueOnce(pending.promise)
    const saving = commands.run('file.saveAs', { tabId: left.id })
    expect(api.saveSqlFile).toHaveBeenCalledWith(expect.objectContaining({ content: 'SELECT left', saveAs: true }))
    pending.resolve({ ok: true, value: openedFile('saved', 'C:/left.sql') })
    await saving
    expect(documents.get(left.id)).toMatchObject({ dirty: false, name: 'left.sql' })
    expect(documents.active?.id).toBe(right.id)
    expect(documents.get(right.id)?.file).toBeUndefined()
  })
  it('closes the explicit inactive tab after confirmation and then releases its file', async () => {
    const { documents, model, api, commands } = fixture()
    const file = openedFile()
    const tab = documents.create(file.name, file.content, 'master', 'server-a', false, file)
    model(tab.id).edit('SELECT changed')
    const other = documents.newQuery()
    const pending = deferred<Awaited<ReturnType<VariaApi['confirmClose']>>>()
    api.confirmClose.mockReturnValueOnce(pending.promise)
    api.releaseSqlFile.mockImplementation(async id => {
      expect(id).toBe(file.id)
      expect(documents.get(tab.id)).toBeUndefined()
      expect(model(tab.id).disposed).toBe(true)
      return { ok: true, value: undefined }
    })
    const closing = commands.run('file.close', { tabId: tab.id })
    documents.activate(documents.getSnapshot().documents[0].id)
    const active = documents.active!.id
    pending.resolve({ ok: true, value: 'discard' }); await closing
    expect(api.confirmClose).toHaveBeenCalledWith(file.name)
    expect(api.closeQuerySession).toHaveBeenCalledWith(tab.id)
    expect(documents.active?.id).toBe(active)
    expect(model(other.id).disposed).toBe(false)
    expect(api.releaseSqlFile).toHaveBeenCalledTimes(1)
  })
  it('closes many queries in tab order, stops at Cancel, and releases their files', async () => {
    const { documents, model, api, commands, files } = fixture()
    const [first] = documents.getSnapshot().documents
    const saved = documents.create('saved.sql', 'SELECT 1', 'master', undefined, false, { id: 'saved-file', name: 'saved.sql', path: 'C:/saved.sql', encoding: 'utf8', readOnly: false })
    const dirty = documents.create('dirty.sql', '', 'master'), kept = documents.create('kept.sql', '', 'master'), last = documents.create('last.sql', '', 'master')
    model(dirty.id).edit('SELECT dirty')
    model(kept.id).edit('SELECT kept')
    api.confirmClose.mockResolvedValueOnce({ ok: true, value: 'discard' }).mockResolvedValueOnce({ ok: true, value: 'cancel' })
    await commands.run('file.closeAll')
    // Visual Studio's Close All: Cancel keeps that query and every one after it.
    expect(documents.getSnapshot().documents.map(document => document.id)).toEqual([kept.id, last.id])
    expect(api.confirmClose.mock.calls).toEqual([['dirty.sql'], ['kept.sql']])
    expect(api.releaseSqlFile.mock.calls).toEqual([['saved-file']])
    expect(api.closeQuerySession.mock.calls.map(call => call[0])).toEqual([first.id, saved.id, dirty.id])
    expect(files.getSnapshot().error).toBe('')
  })
  it('lists the unsaved queries once when closing several: saves the chosen ones, closes the rest, and Cancel closes none', async () => {
    const reviewUnsaved = vi.fn<NonNullable<FileServiceOptions['reviewUnsaved']>>(async () => undefined)
    const { documents, model, api, commands, files } = fixture({ reviewUnsaved })
    const path = 'C:/saved.sql', saved = documents.create('saved.sql', 'SELECT 1', 'master', undefined, false, { id: 'saved-file', name: 'saved.sql', path, encoding: 'utf8', readOnly: false })
    const dirty = documents.create('dirty.sql', '', 'master')
    documents.create('clean.sql', '', 'master')
    for (const tab of [saved, dirty]) model(tab.id).edit(`SELECT '${tab.name}'`)
    const names = () => documents.getSnapshot().documents.map(document => document.name)
    const all = names()
    await commands.run('file.closeAll')
    expect(reviewUnsaved).toHaveBeenCalledExactlyOnceWith([{ id: saved.id, name: 'saved.sql', place: path }, { id: dirty.id, name: 'dirty.sql', place: 'Not saved to a file' }])
    expect(names()).toEqual(all)
    reviewUnsaved.mockResolvedValueOnce(new Set([saved.id]))
    await commands.run('file.closeAll')
    expect(api.saveSqlFile).toHaveBeenCalledOnce()
    expect(api.confirmClose).not.toHaveBeenCalled()
    expect(names()).toEqual([])
    expect(files.getSnapshot().error).toBe('')
  })
  it('stops at a save that is canceled, and keeps a query edited after it was reviewed', async () => {
    let review: (ids: readonly string[]) => ReadonlySet<string> | undefined = () => undefined
    const { documents, model, api, commands, files } = fixture({ reviewUnsaved: async list => review(list.map(item => item.id)) })
    const first = documents.create('first.sql', '', 'master'), second = documents.create('second.sql', '', 'master')
    for (const tab of [first, second]) model(tab.id).edit(`SELECT '${tab.name}'`)
    api.saveSqlFile.mockResolvedValueOnce({ ok: true, value: null })
    review = ids => new Set(ids)
    await commands.run('file.closeAll')
    expect(documents.getSnapshot().documents.map(document => document.id)).toEqual([first.id, second.id])
    review = () => { model(second.id).edit('SELECT later'); return new Set() }
    await commands.run('file.closeAll')
    expect(documents.getSnapshot().documents.map(document => document.id)).toEqual([second.id])
    expect(files.getSnapshot().error).toContain('changed while confirming close')
  })
  it('asks about a single unsaved query by its own prompt, not the list, before any query closes', async () => {
    const reviewUnsaved = vi.fn(async () => new Set<string>())
    const { documents, model, api, commands } = fixture({ reviewUnsaved })
    documents.create('clean.sql', '', 'master')
    model(documents.create('dirty.sql', '', 'master').id).edit('SELECT dirty')
    documents.create('last.sql', '', 'master')
    const names = () => documents.getSnapshot().documents.map(document => document.name), all = names()
    api.confirmClose.mockResolvedValueOnce({ ok: true, value: 'cancel' })
    await commands.run('file.closeAll')
    expect(names()).toEqual(all)
    expect(api.confirmClose).toHaveBeenCalledExactlyOnceWith('dirty.sql')
    await commands.run('file.closeAll')
    expect(names()).toEqual([])
    expect(api.confirmClose).toHaveBeenCalledTimes(2)
    expect(reviewUnsaved).not.toHaveBeenCalled()
  })
  it('asks once about open transactions when closing many, ends each as its query closes, and closes nothing on Cancel', async () => {
    const { documents, queries, api, commands } = fixture()
    const [first] = documents.getSnapshot().documents
    const open = documents.create('open.sql', '', 'master'), busy = documents.create('busy.sql', '', 'master')
    queries.isRunning.mockImplementation(id => id === busy.id)
    queries.confirmSessions.mockResolvedValueOnce(undefined)
    await commands.run('file.closeAll')
    // Running queries stay open, as before, so they are not asked about here.
    expect(queries.confirmSessions).toHaveBeenCalledExactlyOnceWith('closeAll', [first.id, open.id])
    expect(documents.getSnapshot().documents).toHaveLength(3)
    expect(api.closeQuerySession).not.toHaveBeenCalled()
    queries.confirmSessions.mockResolvedValueOnce(new Map([[open.id, 'rollback']]))
    await commands.run('file.closeAll')
    expect(api.closeQuerySession.mock.calls).toEqual([[first.id], [open.id, { transaction: 'rollback' }]])
    expect(documents.getSnapshot().documents.map(document => document.id)).toEqual([busy.id])
  })
  it('skips a query that closed while its save prompt was open when closing many', async () => {
    const { documents, api, commands, files } = fixture()
    const gone = documents.create('gone.sql', 'SELECT 1', 'master', 'server-a', true), after = documents.create('after.sql', '', 'master')
    api.confirmClose.mockImplementationOnce(async () => {
      await documents.close(gone.id)
      return { ok: true, value: 'discard' }
    })
    await commands.run('file.closeAll')
    expect(files.getSnapshot().error).toBeFalsy()
    expect(documents.get(gone.id)).toBeUndefined()
    expect(documents.get(after.id)).toBeUndefined()
  })
  it('keeps running queries open when closing many, and says how many', async () => {
    const { documents, queries, commands, files } = fixture()
    const running = [documents.create('a.sql', '', 'master'), documents.create('b.sql', '', 'master')]
    documents.create('c.sql', '', 'master')
    queries.isRunning.mockImplementation(id => running.some(document => document.id === id))
    await commands.run('file.closeAll')
    expect(documents.getSnapshot().documents.map(document => document.name)).toEqual(['a.sql', 'b.sql'])
    expect(files.getSnapshot().error).toBe('2 queries are still running and stayed open.')
    queries.isRunning.mockImplementation(id => id === running[0].id)
    await files.closeMany(running.map(document => document.id))
    expect(files.getSnapshot().error).toBe('1 query is still running and stayed open.')
    expect(documents.getSnapshot().documents.map(document => document.name)).toEqual(['a.sql'])
  })
  it('says which kept queries only wait at a check or prompt when closing many', async () => {
    const { documents, queries, commands, files } = fixture()
    const [sent, waiting] = [documents.create('a.sql', '', 'master'), documents.create('b.sql', '', 'master')]
    queries.isRunning.mockImplementation(id => id === sent.id || id === waiting.id)
    Object.assign(queries, { isGated: (id: string) => id === waiting.id })
    await commands.run('file.closeAll')
    expect(files.getSnapshot().error).toBe('1 query is still running and stayed open. 1 query is being checked or waits for your answer and stayed open.')
    await files.closeMany([waiting.id])
    expect(files.getSnapshot().error).toBe('1 query is being checked or waits for your answer and stayed open.')
    expect(documents.get(sent.id)).toBeDefined()
  })
  it('keeps open a query that finished with a transaction while Close All asked about the others', async () => {
    const { documents, queries, api, commands, files } = fixture()
    const [first] = documents.getSnapshot().documents
    const open = documents.create('open.sql', '', 'master'), late = documents.create('late.sql', '', 'master'), clean = documents.create('clean.sql', '', 'master')
    const running = new Set([late.id, clean.id])
    queries.isRunning.mockImplementation(id => running.has(id))
    // Both finish while the prompt about open.sql is open: late.sql with a transaction nobody was asked about.
    queries.confirmSessions.mockImplementationOnce(async () => {
      running.clear()
      queries.mayHaveTransaction.mockImplementation(async id => id === late.id || id === open.id)
      return new Map([[open.id, 'commit']])
    })
    await commands.run('file.closeAll')
    expect(queries.confirmSessions).toHaveBeenCalledExactlyOnceWith('closeAll', [first.id, open.id])
    expect(api.closeQuerySession.mock.calls).toEqual([[first.id], [open.id, { transaction: 'commit' }], [clean.id]])
    expect(documents.getSnapshot().documents.map(document => document.id)).toEqual([late.id])
    expect(files.getSnapshot().error).toBe('1 query finished with an open transaction while this ran and stayed open; run it again to be asked about it.')
    // Its session was read once it finished (only the queries the prompt did not cover are read again).
    expect(queries.mayHaveTransaction.mock.calls).toEqual([[late.id], [clean.id]])
  })
  it('saves retained XML with the execution-plan file kind, bypassing editor chunk filling and SQL file limits', async () => {
    const { api, files, documents } = fixture()
    const xml = '<ShowPlanXML>' + ' '.repeat(5_000_001) + '</ShowPlanXML>'
    await files.saveCopy('Actual Plan.sqlplan', xml, 'sqlplan')
    expect(api.saveSqlFile).toHaveBeenCalledWith({ name: 'Actual Plan.sqlplan', content: xml, kind: 'sqlplan', saveAs: true })
    expect(api.releaseSqlFile).toHaveBeenCalledWith('file-id')
    expect(documents.getSnapshot().documents).toHaveLength(1)
  })
  it('saves a copy to a file the user picks without opening it, and saves nothing on Cancel', async () => {
    const { documents, api, files } = fixture()
    await files.saveCopy('dbo.Orders.sql', 'CREATE TABLE dbo.Orders (Id int);')
    expect(api.saveSqlFile.mock.calls).toEqual([[{ name: 'dbo.Orders.sql', content: 'CREATE TABLE dbo.Orders (Id int);', saveAs: true }]])
    // Main keeps a handle for each saved file; nothing holds this one, so it is released at once.
    expect(api.releaseSqlFile.mock.calls).toEqual([['file-id']])
    expect(documents.getSnapshot()).toMatchObject({ busy: false, documents: [{ name: 'SQLQuery1.sql' }] })
    api.saveSqlFile.mockResolvedValueOnce({ ok: true, value: null })
    await files.saveCopy('dbo.Orders.sql', 'x')
    expect(api.releaseSqlFile).toHaveBeenCalledOnce()
    api.saveSqlFile.mockResolvedValueOnce({ ok: false, error: 'Disk full.' })
    await files.saveCopy('dbo.Orders.sql', 'x')
    expect(files.getSnapshot().error).toBe('Disk full.')
  })
  it('asks before closing a running query: Keep Running keeps it, and cancelling it closes it with its work rolled back', async () => {
    const { documents, queries, api, commands } = fixture()
    const tab = documents.active!
    queries.isRunning.mockReturnValue(true)
    queries.confirmSessions.mockResolvedValueOnce(undefined)
    await commands.run('file.close')
    expect(queries.confirmSessions).toHaveBeenCalledExactlyOnceWith('close', [tab.id])
    expect(documents.getSnapshot().documents).toHaveLength(1)
    expect(api.closeQuerySession).not.toHaveBeenCalled()
    queries.confirmSessions.mockResolvedValueOnce(new Map([[tab.id, 'rollback']]))
    await commands.run('file.close')
    expect(api.closeQuerySession.mock.calls).toEqual([[tab.id, { transaction: 'rollback' }]])
    expect(documents.getSnapshot().documents).toHaveLength(0)
  })
  it('asks about unsaved changes before an open transaction, and commits it in the query\'s session as it closes', async () => {
    const { documents, model, queries, api, commands, files, events } = fixture()
    const tab = documents.active!
    model(tab.id).edit('SELECT dirty')
    const order: string[] = []
    api.confirmClose.mockImplementation(async () => { order.push('save?'); return { ok: true, value: 'discard' } })
    queries.confirmSessions.mockImplementation(async () => { order.push('transaction?'); return new Map([[tab.id, 'commit']]) })
    // A commit that fails keeps the query open, with its transaction, and says why.
    api.closeQuerySession.mockResolvedValueOnce({ ok: false, error: 'The transaction was not committed, and the query stays open.', code: 'SQL_ERROR' })
    const ended: string[] = []
    events.subscribe(event => { if (event.type === 'session.ended') ended.push(event.tabId) })
    await commands.run('file.close')
    expect(order).toEqual(['save?', 'transaction?'])
    expect(documents.get(tab.id)).toBeDefined()
    expect(files.getSnapshot().error).toBe('The transaction was not committed, and the query stays open.')
    expect(ended).toEqual([])
    await commands.run('file.close')
    expect(api.closeQuerySession.mock.calls).toEqual([[tab.id, { transaction: 'commit' }], [tab.id, { transaction: 'commit' }]])
    expect(documents.get(tab.id)).toBeUndefined()
    expect(ended).toEqual([tab.id])
    // Cancel on the save prompt asks nothing more.
    const next = documents.newQuery('SELECT 2')
    model(next.id).edit('SELECT changed')
    api.confirmClose.mockImplementation(async () => ({ ok: true, value: 'cancel' }))
    await commands.run('file.close')
    expect(queries.confirmSessions).toHaveBeenCalledTimes(2)
  })
  it('counts a session found lost as ended, so its query is not asked about again', async () => {
    const { documents, api, files, events } = fixture()
    const tab = documents.active!, ended: string[] = []
    events.subscribe(event => { if (event.type === 'session.ended') ended.push(event.tabId) })
    api.closeQuerySession.mockResolvedValueOnce({ ok: false, error: 'The SQL session was lost, so SQL Server rolled back its transaction. Nothing was committed.', code: 'SESSION_LOST' })
    await documents.runTask(() => documents.close(tab.id, 'commit')).catch((error: Error) => files.reportError(error.message))
    expect(ended).toEqual([tab.id])
    expect(documents.get(tab.id)).toBeDefined()
    expect(files.getSnapshot().error).toContain('Nothing was committed.')
  })
  it.each(['cancel', 'save'] as const)('keeps the tab open when close %s is cancelled', async decision => {
    const { documents, model, api, commands, files } = fixture()
    const tab = documents.active!
    model(tab.id).edit('SELECT dirty')
    api.confirmClose.mockResolvedValueOnce({ ok: true, value: decision })
    api.saveSqlFile.mockResolvedValueOnce({ ok: true, value: null })
    await commands.run('file.close')
    expect(documents.get(tab.id)?.dirty).toBe(true)
    expect(api.closeQuerySession).not.toHaveBeenCalled()
    expect(files.getSnapshot().error).toBe('')
  })
  it('saves before releasing a query session when closing modified SQL', async () => {
    const { documents, model, api, commands } = fixture()
    const tab = documents.active!
    model(tab.id).edit('SELECT saved')
    api.confirmClose.mockResolvedValueOnce({ ok: true, value: 'save' })
    api.closeQuerySession.mockImplementation(async () => {
      expect(documents.get(tab.id)?.dirty).toBe(false)
      expect(api.saveSqlFile).toHaveBeenCalledWith(expect.objectContaining({ content: 'SELECT saved' }))
      return { ok: true, value: { closed: true } }
    })
    await commands.run('file.close')
    expect(documents.get(tab.id)).toBeUndefined()
    expect(api.releaseSqlFile).toHaveBeenCalledWith('file-id')
  })
  it('reports save failures and clears the error on a later successful command', async () => {
    const { documents, model, api, commands, files } = fixture()
    model(documents.active!.id).edit('SELECT dirty')
    api.saveSqlFile.mockResolvedValueOnce({ ok: false, error: 'Disk full' })
    await commands.run('file.save')
    expect(files.getSnapshot().error).toBe('Disk full')
    expect(documents.active?.dirty).toBe(true)
    await commands.run('file.save')
    expect(files.getSnapshot().error).toBe('')
    expect(documents.active?.dirty).toBe(false)
  })
  it('preserves edits made after the user was asked to discard them', async () => {
    const { documents, model, api, commands, files } = fixture()
    const tab = documents.active!
    model(tab.id).edit('SELECT before')
    const pending = deferred<Awaited<ReturnType<VariaApi['confirmClose']>>>()
    api.confirmClose.mockReturnValueOnce(pending.promise)
    const closing = commands.run('file.close')
    model(tab.id).edit('SELECT after')
    pending.resolve({ ok: true, value: 'discard' }); await closing
    expect(model(tab.id).disposed).toBe(false)
    expect(api.closeQuerySession).not.toHaveBeenCalled()
    expect(files.getSnapshot().error).toContain('changed while confirming close')
  })
  it('keeps a tab open when typing overlaps the open transaction prompt of its close', async () => {
    const { documents, model, queries, api, commands, files } = fixture()
    const tab = documents.active!
    const pending = deferred<Awaited<ReturnType<QueryService['confirmSessions']>>>()
    queries.confirmSessions.mockReturnValueOnce(pending.promise)
    const closing = commands.run('file.close')
    await vi.waitFor(() => expect(queries.confirmSessions).toHaveBeenCalled())
    model(tab.id).edit('SELECT typed while asked')
    pending.resolve(new Map()); await closing
    expect(model(tab.id).disposed).toBe(false)
    expect(api.closeQuerySession).not.toHaveBeenCalled()
    expect(files.getSnapshot().error).toContain('changed while confirming close')
  })
  it('keeps a tab open when typing overlaps the save requested by close', async () => {
    const { documents, model, api, commands, files } = fixture()
    const tab = documents.active!
    model(tab.id).edit('SELECT before')
    api.confirmClose.mockResolvedValueOnce({ ok: true, value: 'save' })
    const pending = deferred<SaveResponse>()
    api.saveSqlFile.mockImplementationOnce(async () => { model(tab.id).edit('SELECT after'); return pending.promise })
    const closing = commands.run('file.close')
    pending.resolve({ ok: true, value: openedFile('saved') }); await closing
    expect(documents.get(tab.id)?.dirty).toBe(true)
    expect(api.closeQuerySession).not.toHaveBeenCalled()
    expect(files.getSnapshot().error).toContain('changed while saving')
  })
  it('does not flush or quit when a window-close confirmation is cancelled, and tells main the close ended', async () => {
    const { documents, model, api, files } = fixture()
    model(documents.active!.id).edit('SELECT dirty')
    api.confirmClose.mockResolvedValueOnce({ ok: true, value: 'cancel' })
    const flush = vi.fn(async () => {})
    await files.closeWindow(flush)
    expect(flush).not.toHaveBeenCalled()
    expect(api.closeWindow).not.toHaveBeenCalled()
    // Main would otherwise hand the quit it asked for to the next page after a reload.
    expect(api.closeWindowCancelled).toHaveBeenCalledTimes(1)
  })
  it('refuses a window close that would cut work short before asking anything, and tells main the close ended', async () => {
    const { documents, model, api, files } = fixture()
    model(documents.active!.id).edit('SELECT dirty')
    const flush = vi.fn(async () => {})
    await files.closeWindow(flush, () => 'Create Catalog is running.')
    expect(api.confirmClose).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
    expect(api.closeWindow).not.toHaveBeenCalled()
    expect(api.closeWindowCancelled).toHaveBeenCalledTimes(1)
    expect(files.getSnapshot().error).toBe('Create Catalog is running.')
    // Work that starts while the user answers the questions refuses the close too, before anything is flushed.
    let running = false
    api.confirmClose.mockImplementationOnce(async () => { running = true; return { ok: true, value: 'discard' } })
    await files.closeWindow(flush, () => running ? 'Create Catalog is running.' : undefined)
    expect(flush).not.toHaveBeenCalled()
    expect(api.closeWindow).not.toHaveBeenCalled()
  })
  it('asks once about every open transaction before quitting, after the unsaved queries, and ends each before the window closes', async () => {
    const { documents, model, queries, api, files } = fixture()
    const [first] = documents.getSnapshot().documents
    const second = documents.create('second.sql', '', 'master', 'server-a')
    model(second.id).edit('SELECT dirty')
    const order: string[] = []
    api.confirmClose.mockImplementation(async name => { order.push('save ' + name); return { ok: true, value: 'discard' } })
    queries.confirmSessions.mockImplementation(async (action, ids) => { order.push(`${action} ${ids.length}`); return undefined })
    const flush = vi.fn(async () => {})
    await files.closeWindow(flush)
    expect(order).toEqual(['save second.sql', 'exit 2'])
    expect(flush).not.toHaveBeenCalled()
    expect(api.closeWindow).not.toHaveBeenCalled()
    expect(api.closeWindowCancelled).toHaveBeenCalledTimes(1)
    // Yes: each session commits in turn before the window closes; one that fails keeps the window open.
    queries.confirmSessions.mockImplementation(async () => new Map([[first.id, 'commit'], [second.id, 'commit']]))
    api.closeQuerySession.mockResolvedValueOnce({ ok: true, value: { closed: true } }).mockResolvedValueOnce({ ok: false, error: 'The transaction was not committed, and the query stays open.' })
    await files.closeWindow(flush)
    expect(api.closeQuerySession.mock.calls).toEqual([[first.id, { transaction: 'commit', abortOnRefusedCommit: false }], [second.id, { transaction: 'commit', abortOnRefusedCommit: false }]])
    expect(api.closeWindow).not.toHaveBeenCalled()
    expect(files.getSnapshot().error).toBe('The transaction was not committed, and the query stays open.')
    expect(api.closeWindowCancelled).toHaveBeenCalledTimes(2)
    queries.confirmSessions.mockImplementation(async () => new Map([[second.id, 'rollback']]))
    await files.closeWindow(flush)
    expect(api.closeQuerySession.mock.calls.at(-1)).toEqual([second.id, { transaction: 'rollback', abortOnRefusedCommit: false }])
    expect(api.closeWindow).toHaveBeenCalledTimes(1)
  })
  it('stops a quit to show a BigQuery note that matters, in the query, and quits on the next try', async () => {
    const { documents, queries, api, files } = fixture()
    const [first] = documents.getSnapshot().documents
    queries.confirmSessions.mockImplementation(async () => new Map([[first.id, 'commit']]))
    api.closeQuerySession.mockResolvedValueOnce({ ok: true, value: { closed: true, note: { code: 'outcomeUnknown', jobId: 'job_7' } } })
    await files.closeWindow(async () => {})
    expect(api.closeWindow).not.toHaveBeenCalled()
    expect(files.getSnapshot().error).toContain('close it again to quit')
    expect(files.getSnapshot().error).toContain('job job_7')
    expect(queries.sessionNote).toHaveBeenCalledExactlyOnceWith(first.id, { code: 'outcomeUnknown', jobId: 'job_7' })
    // The session has ended, so the next quit has nothing to ask and closes.
    queries.confirmSessions.mockImplementation(async () => new Map())
    await files.closeWindow(async () => {})
    expect(api.closeWindow).toHaveBeenCalledTimes(1)
  })
  it('still shows a quit note it collected when a later query refuses its close', async () => {
    const { documents, queries, api, files } = fixture()
    const [first] = documents.getSnapshot().documents, second = documents.create('second.sql', '', 'master')
    queries.confirmSessions.mockImplementation(async () => new Map([[first.id, 'commit'], [second.id, 'commit']]))
    api.closeQuerySession.mockResolvedValueOnce({ ok: true, value: { closed: true, note: { code: 'outcomeUnknown', jobId: 'job_7' } } })
      .mockResolvedValueOnce({ ok: false, error: 'The transaction was not committed, and the query stays open.', code: 'SQL_ERROR' })
    await files.closeWindow(async () => {})
    expect(api.closeWindow).not.toHaveBeenCalled()
    expect(files.getSnapshot().error).toContain('The transaction was not committed')
    expect(queries.sessionNote).toHaveBeenCalledExactlyOnceWith(first.id, { code: 'outcomeUnknown', jobId: 'job_7' })
  })
  it('quits past a note that needs no reading, and shows a close note once the query has closed', async () => {
    const { documents, queries, api, files } = fixture()
    const [first] = documents.getSnapshot().documents
    queries.confirmSessions.mockImplementation(async () => new Map([[first.id, 'rollback']]))
    api.closeQuerySession.mockResolvedValueOnce({ ok: true, value: { closed: true, note: { code: 'commitNotApplied', message: 'Boom' } } })
    await files.close(first.id)
    expect(documents.get(first.id)).toBeUndefined()
    expect(queries.sessionNote).toHaveBeenCalledExactlyOnceWith(first.id, { code: 'commitNotApplied', message: 'Boom' }, first.name, true)
    const second = documents.create('second.sql', '', 'master', 'server-a')
    queries.confirmSessions.mockImplementation(async () => new Map([[second.id, 'rollback']]))
    api.closeQuerySession.mockResolvedValueOnce({ ok: true, value: { closed: true, note: { code: 'sessionExpired' } } })
    await files.closeWindow(async () => {})
    expect(api.closeWindow).toHaveBeenCalledTimes(1)
  })
  it('tells main when its close fails, but not when the window closes', async () => {
    const { api, files } = fixture()
    api.closeWindow.mockRejectedValueOnce(new Error('The window is gone.'))
    await files.closeWindow(async () => {})
    expect(files.exiting).toBe(false)
    expect(api.closeWindowCancelled).toHaveBeenCalledTimes(1)
    await files.closeWindow(async () => {})
    expect(api.closeWindow).toHaveBeenCalledTimes(2)
    expect(api.closeWindowCancelled).toHaveBeenCalledTimes(1)
  })
  it('rechecks approved revisions after flushing the layout before quitting', async () => {
    const { documents, model, api, files } = fixture()
    const tab = documents.active!
    const pending = deferred<void>(), flush = vi.fn(() => pending.promise)
    const closing = files.closeWindow(flush)
    await vi.waitFor(() => expect(flush).toHaveBeenCalled())
    model(tab.id).edit('SELECT late')
    pending.resolve(); await closing
    expect(api.closeWindow).not.toHaveBeenCalled()
    expect(files.getSnapshot().error).toContain('changed while closing the window')
    await files.closeWindow(async () => {})
    expect(api.closeWindow).toHaveBeenCalledTimes(1)
  })
  it('rechecks approved revisions after committing open transactions before quitting', async () => {
    const { documents, model, queries, api, files } = fixture()
    const tab = documents.active!
    queries.confirmSessions.mockResolvedValueOnce(new Map([[tab.id, 'commit']]))
    const pending = deferred<Awaited<ReturnType<VariaApi['closeQuerySession']>>>()
    api.closeQuerySession.mockReturnValueOnce(pending.promise)
    const closing = files.closeWindow(async () => {})
    await vi.waitFor(() => expect(api.closeQuerySession).toHaveBeenCalled())
    model(tab.id).edit('SELECT typed while committing')
    pending.resolve({ ok: true, value: { closed: true } }); await closing
    expect(api.closeWindow).not.toHaveBeenCalled()
    expect(files.exiting).toBe(false)
    expect(model(tab.id).disposed).toBe(false)
    expect(files.getSnapshot().error).toContain('changed while closing the window')
  })
  it('serializes window-close requests and flushes before the final close', async () => {
    const { api, files, documents, model, commands } = fixture()
    model(documents.active!.id).edit('SELECT dirty')
    const pending = deferred<Awaited<ReturnType<VariaApi['confirmClose']>>>()
    api.confirmClose.mockReturnValueOnce(pending.promise)
    const flush = vi.fn(async () => { expect(api.closeWindow).not.toHaveBeenCalled() })
    const closing = files.closeWindow(flush)
    // A second request while the first asks is the same close, not a second round of prompts.
    expect(files.closeWindow(flush)).toBe(closing)
    await commands.run('file.new')
    expect(api.confirmClose).toHaveBeenCalledTimes(1)
    pending.resolve({ ok: true, value: 'discard' }); await closing
    expect(flush).toHaveBeenCalledTimes(1)
    expect(api.closeWindow).toHaveBeenCalledTimes(1)
    expect(api.closeWindowCancelled).not.toHaveBeenCalled()
    expect(documents.getSnapshot().documents).toHaveLength(1)
  })
  it('waits for a file task to end before closing the window, instead of dropping the close', async () => {
    const { api, files, documents, model } = fixture()
    model(documents.active!.id).edit('SELECT dirty')
    // A Script As File… whose save dialog waits in main's queue behind Save Grid Results.
    const save = deferred<SaveResponse>()
    api.saveSqlFile.mockReturnValueOnce(save.promise)
    const copy = files.saveCopy('dbo.Orders.sql', 'CREATE TABLE dbo.Orders (Id int);')
    await vi.waitFor(() => expect(documents.getSnapshot().busy).toBe(true))
    const flush = vi.fn(async () => {})
    const closing = files.closeWindow(flush)
    await new Promise(resolve => setImmediate(resolve))
    expect(api.confirmClose).not.toHaveBeenCalled()
    save.resolve({ ok: true, value: { id: 'file-id', name: 'dbo.Orders.sql', path: 'C:/dbo.Orders.sql', encoding: 'utf8', readOnly: false } })
    await copy
    await closing
    expect(api.confirmClose).toHaveBeenCalledTimes(1)
    expect(flush).toHaveBeenCalledTimes(1)
    expect(api.closeWindow).toHaveBeenCalledTimes(1)
  })
  it('releases unclaimed file handles after a late open result without releasing an owned handle', async () => {
    const { api, files, documents, commands } = fixture()
    const owned = openedFile('owned')
    documents.create(owned.name, owned.content, 'master', undefined, false, owned)
    const pending = deferred<ApiResult<OpenedFiles>>()
    api.openSqlFiles.mockReturnValueOnce(pending.promise)
    const opening = commands.run('file.open')
    files.dispose()
    pending.resolve({ ok: true, value: { files: [owned, openedFile('unclaimed', 'C:/late.sql')], errors: [] } }); await opening
    expect(api.releaseSqlFile).toHaveBeenCalledExactlyOnceWith('unclaimed')
    expect(documents.getSnapshot().documents).toHaveLength(2)
  })
  it('prompts before closing a filling large value edited in flight: cancel keeps the edit, save waits for all chunks, discard ignores background chunks', async () => {
    const { documents, files, model, api, frames, frame } = fixture()
    const text = 'x'.repeat(3 * gridLimits.documentChunk)
    const value = documents.openText({ name: 'big.json', text, kind: 'json' })
    model(value.id).edit('edited:' + model(value.id).getValue())
    expect(documents.get(value.id)?.dirty).toBe(false)
    expect(documents.hasUnsavedEdits(value.id)).toBe(true)
    expect(documents.getSnapshot().unsavedFill).toBe(true)
    expect(files.canSaveAll()).toBe(true)
    // Cancel keeps the tab open and preserves the edit once remaining chunks arrive.
    api.confirmClose.mockResolvedValueOnce({ ok: true, value: 'cancel' })
    await files.close(value.id)
    expect(api.confirmClose).toHaveBeenCalledWith('big.json')
    expect(documents.get(value.id)).toBeDefined()
    // Save waits for all remaining chunks and writes the complete document with the user edit.
    api.confirmClose.mockResolvedValueOnce({ ok: true, value: 'save' })
    api.saveSqlFile.mockResolvedValueOnce({ ok: true, value: { id: 'f1', name: 'big.json', path: 'C:/big.json', encoding: 'utf8', readOnly: false } })
    const savingClose = files.close(value.id)
    await vi.waitFor(() => expect(api.confirmClose).toHaveBeenCalledTimes(2))
    expect(api.saveSqlFile).not.toHaveBeenCalled()
    while (frames.length) frame()
    await savingClose
    expect(api.saveSqlFile).toHaveBeenCalledTimes(1)
    expect(api.saveSqlFile.mock.calls[0][0].content).toBe('edited:' + text)
    expect(documents.get(value.id)).toBeUndefined()
    // Don't Save ignores incoming background chunks during the prompt, without reporting a spurious change.
    const second = documents.openText({ name: 'second.json', text, kind: 'json' })
    model(second.id).edit('draft:' + model(second.id).getValue())
    const confirm = deferred<Awaited<ReturnType<VariaApi['confirmClose']>>>()
    api.confirmClose.mockReturnValueOnce(confirm.promise)
    const discarding = files.close(second.id)
    await vi.waitFor(() => expect(api.confirmClose).toHaveBeenCalledTimes(3))
    frame()
    confirm.resolve({ ok: true, value: 'discard' })
    await discarding
    expect(files.getSnapshot().error).toBe('')
    expect(documents.get(second.id)).toBeUndefined()
    // Disposing DocumentService while save() waits on fill.done resolves cleanly without hanging.
    const third = documents.openText({ name: 'third.json', text, kind: 'json' })
    const pendingSave = documents.save(third.id)
    documents.dispose()
    expect(await pendingSave).toBe(false)
  })
  it('unregisters file commands when the contribution is disposed', async () => {
    const { contribution, commands } = fixture()
    contribution.dispose()
    expect(commands.canRun('file.new')).toBe(false)
    await expect(commands.run('file.new')).rejects.toThrow('Unknown command')
  })
})

describe('Save All, line endings and file metadata', () => {
  const saved = (id: string, name: string): SaveResponse => ({ ok: true, value: { id, name, path: 'C:/' + name, encoding: 'utf8', readOnly: false } })
  it('saves the queries with unsaved changes in tab order, asking for an untitled query\'s file in turn', async () => {
    const { documents, api, commands, files, model } = fixture()
    const first = documents.active!
    const file = documents.create('saved.sql', 'SELECT 1', 'master', undefined, false, { id: 'file-1', name: 'saved.sql', path: 'C:/saved.sql', encoding: 'utf16le', readOnly: false })
    const clean = documents.create('clean.sql', 'SELECT 3', 'master', undefined, false, { id: 'file-3', name: 'clean.sql', path: 'C:/clean.sql', encoding: 'utf8', readOnly: false })
    expect(files.canSaveAll()).toBe(false)
    model(file.id).edit('SELECT 2')
    model(first.id).edit('SELECT 0')
    expect(files.canSaveAll()).toBe(true)
    api.saveSqlFile.mockImplementation(async options => saved(options.fileId ?? 'new-file', options.fileId ? 'saved.sql' : 'SQLQuery1.sql'))
    await commands.run('file.saveAll')
    // Tab order: the untitled first query (Save As, no file id), then the saved one; the clean one is left alone.
    expect(api.saveSqlFile.mock.calls.map(([options]) => [options.fileId, options.name, options.saveAs])).toEqual([[undefined, 'SQLQuery1.sql', false], ['file-1', 'saved.sql', false]])
    expect(documents.getSnapshot().documents.map(document => document.dirty)).toEqual([false, false, false])
    expect(documents.get(clean.id)?.file?.id).toBe('file-3')
    expect(files.canSaveAll()).toBe(false)
  })
  it('stops at a cancelled Save dialog, as SSMS does, and reports a failed save', async () => {
    const { documents, api, files, model } = fixture()
    const first = documents.active!, second = documents.newQuery('SELECT 2', undefined, undefined, 'master', true), third = documents.newQuery('SELECT 3', undefined, undefined, 'master', true)
    model(first.id).edit('SELECT 1')
    api.saveSqlFile.mockResolvedValueOnce({ ok: true, value: null })
    await files.saveAll()
    expect(api.saveSqlFile).toHaveBeenCalledTimes(1)
    expect([first, second, third].map(document => documents.get(document.id)?.dirty)).toEqual([true, true, true])
    api.saveSqlFile.mockResolvedValueOnce(saved('f1', 'one.sql')).mockResolvedValueOnce({ ok: false, error: 'Access is denied.' })
    await files.saveAll()
    expect(api.saveSqlFile).toHaveBeenCalledTimes(3)
    expect([first, second, third].map(document => documents.get(document.id)?.dirty)).toEqual([false, true, true])
    expect(files.getSnapshot()).toEqual({ error: 'Access is denied.', kind: 'error' })
  })
  it('opens a file with its line ending and keeps its encoding, and says when line endings were mixed', async () => {
    const { documents, api, commands, models } = fixture()
    const crlf = { ...openedFile('crlf', 'C:/crlf.sql'), content: 'SELECT 1\r\nGO\r\n', eol: 'crlf' as const, encoding: 'utf16be' as const, readOnly: true }
    const mixed = { ...openedFile('mixed', 'C:/mixed.sql'), content: 'SELECT 1\nGO\r\n', eol: 'lf' as const, mixedEol: true, encoding: 'legacy' as const, codePage: 'Windows-1252' }
    api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [crlf, mixed], errors: [] } })
    await commands.run('file.open')
    const [, first, second] = documents.getSnapshot().documents
    expect(first).toMatchObject({ dirty: false, file: { id: 'crlf', encoding: 'utf16be', readOnly: true } })
    expect(first.file).not.toHaveProperty('content')
    expect(second.file).toEqual({ id: 'mixed', name: 'mixed.sql', path: 'C:/mixed.sql', encoding: 'legacy', codePage: 'Windows-1252', readOnly: false })
    const modelOf = (id: string) => models.get(`varia-sql://query/${id}`)!
    expect([modelOf(first.id).getEOL(), modelOf(second.id).getEOL()]).toEqual(['\r\n', '\n'])
    // The line ending is set before the document counts as saved, so it opens clean and undoing an edit makes it clean
    // again; Monaco normalizes mixed text to it.
    expect(first.dirty).toBe(false)
    expect(second.dirty).toBe(false)
    modelOf(first.id).edit('SELECT 2\r\n')
    expect(documents.get(first.id)?.dirty).toBe(true)
    modelOf(first.id).undo()
    expect(documents.get(first.id)?.dirty).toBe(false)
    expect(documents.getSnapshot().busy).toBe(false)
  })
  it('shows the mixed line endings notice as a warning the next file task clears', async () => {
    const { api, commands, files } = fixture()
    api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [{ ...openedFile('mixed', 'C:/mixed.sql'), eol: 'crlf', mixedEol: true }], errors: [] } })
    await commands.run('file.open')
    expect(files.getSnapshot()).toEqual({ error: 'Line endings in mixed.sql were mixed; it will be saved with CRLF line endings.', kind: 'warning' })
    await commands.run('file.save')
    expect(files.getSnapshot()).toEqual({ error: '', kind: 'error' })
  })
  it('gives a new query the platform\'s line ending', () => {
    const windows = documentFixture({ newLineEnding: 'crlf' }), linux = documentFixture()
    const query = windows.documents.newQuery('SELECT 1\nGO')
    expect(windows.model(query.id).getEOL()).toBe('\r\n')
    expect(windows.model(query.id).getValue()).toBe('SELECT 1\r\nGO')
    expect(windows.documents.get(query.id)?.dirty).toBe(false)
    expect(linux.model(linux.documents.newQuery('SELECT 1').id).getEOL()).toBe('\n')
    // A value opened from the results keeps its own text.
    const value = windows.documents.openText({ name: 'v.xml', text: '<a>\n</a>', kind: 'xml' })
    expect(windows.model(value.id).getEOL()).toBe('\n')
    windows.documents.dispose(); linux.documents.dispose()
  })
})

describe('files main opened, Recent Files and changes made outside', () => {
  const registered = (id: string, name: string) => ({ id, name, path: 'C:/' + name, encoding: 'utf8' as const, readOnly: false })
  /** A query open on a file, after the query the fixture starts with. */
  const withFile = (documents: ReturnType<typeof fixture>['documents'], id: string, name: string, text = 'SELECT 1') => documents.create(name, text, 'master', undefined, false, registered(id, name))
  it('adopts files from the command line or a drop on the active query\'s connection, activating a file already open', async () => {
    const { documents, api, files } = fixture()
    const open = withFile(documents, 'kept', 'kept.sql')
    documents.activate(documents.getSnapshot().documents[0].id)
    await files.adopt({ files: [openedFile('new', 'C:/new.sql'), openedFile('kept', 'C:/kept.sql')], errors: [] })
    const created = documents.getSnapshot().documents.find(document => document.file?.id === 'new')!
    expect(created).toMatchObject({ connectionId: 'server-a', database: 'master', dirty: false })
    // The open file's tab is activated, keeps its text, and its id stays registered: the tab owns it.
    expect(documents.active?.id).toBe(open.id)
    expect(api.releaseSqlFile).not.toHaveBeenCalled()
    expect(documents.getSnapshot().documents).toHaveLength(3)
  })
  it('reports what main could not open, with the files it could', async () => {
    const { documents, files } = fixture()
    await files.adopt({ files: [openedFile('a', 'C:/a.sql')], errors: ['b.sql: The file does not exist.', 'c.sql: Access to the file was denied.'] })
    expect(documents.getSnapshot().documents.some(document => document.file?.id === 'a')).toBe(true)
    expect(files.getSnapshot()).toEqual({ error: 'b.sql: The file does not exist. c.sql: Access to the file was denied.', kind: 'error' })
  })
  it('opens the readable files of a File › Open selection and reports the one that could not be read', async () => {
    const { documents, files, api, commands } = fixture()
    api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [openedFile('a', 'C:/a.sql'), openedFile('c', 'C:/c.sql')], errors: ['b.sql: Access to the file was denied.'] } })
    await commands.run('file.open')
    expect(documents.getSnapshot().documents.filter(document => document.file).map(document => document.file!.id)).toEqual(['a', 'c'])
    expect(files.getSnapshot()).toEqual({ error: 'b.sql: Access to the file was denied.', kind: 'error' })
    expect(api.releaseSqlFile).not.toHaveBeenCalled()
  })
  it('waits behind a file task, as a script saved to a file does, instead of dropping the files', async () => {
    const { documents, files } = fixture()
    const pending = deferred<void>(), busy = documents.runTask(() => pending.promise)
    const adopting = files.adopt({ files: [openedFile('late', 'C:/late.sql')], errors: [] })
    await Promise.resolve()
    expect(documents.getSnapshot().documents.some(document => document.file?.id === 'late')).toBe(false)
    pending.resolve(); await busy; await adopting
    expect(documents.active?.file?.id).toBe('late')
  })
  it('opens a Recent Files entry by its id, finding the tab of a file already open and releasing nothing it owns', async () => {
    const { documents, api, files } = fixture()
    const open = withFile(documents, 'kept', 'kept.sql')
    documents.activate(documents.getSnapshot().documents[0].id)
    api.openRecentFile.mockResolvedValueOnce({ ok: true, value: { files: [openedFile('kept', 'C:/kept.sql')], errors: [] } })
    await files.openRecent('6f7f1d7a-3c0e-4b8e-9d55-2f0f0a6f0b11')
    expect(api.openRecentFile).toHaveBeenCalledWith('6f7f1d7a-3c0e-4b8e-9d55-2f0f0a6f0b11')
    expect(documents.active?.id).toBe(open.id)
    expect(documents.getSnapshot().documents).toHaveLength(2)
    expect(api.releaseSqlFile).not.toHaveBeenCalled()
    // A new file opens in a tab; one that is not claimed (the page went away meanwhile) is released.
    api.openRecentFile.mockResolvedValueOnce({ ok: true, value: { files: [openedFile('other', 'C:/other.sql')], errors: [] } })
    await files.openRecent('6f7f1d7a-3c0e-4b8e-9d55-2f0f0a6f0b12')
    expect(documents.active?.file?.id).toBe('other')
  })
  it('reloads a changed file only when the user says so, and Yes to All and No to All answer the rest of the check', async () => {
    const { documents, api, files, model } = fixture()
    const one = withFile(documents, 'f1', 'one.sql'), two = withFile(documents, 'f2', 'two.sql'), three = withFile(documents, 'f3', 'three.sql')
    model(two.id).edit('SELECT 2 -- edited here')
    api.checkSqlFiles.mockResolvedValue({ ok: true, value: [{ fileId: 'f3', change: 'modified' }, { fileId: 'f1', change: 'modified' }, { fileId: 'f2', change: 'modified' }] })
    api.reloadSqlFile.mockImplementation(async fileId => ({ ok: true, value: { ...openedFile(fileId, 'C:/' + fileId + '.sql'), content: `SELECT '${fileId} from disk'` } }))
    // Tab order: one (clean, more to ask), then Yes to All reloads two (dirty) and three without asking.
    api.confirmReload.mockResolvedValueOnce({ ok: true, value: 'yesToAll' })
    await files.checkExternalChanges()
    expect(api.confirmReload.mock.calls.map(([prompt]) => prompt)).toEqual([{ fileId: 'f1', dirty: false, more: true }])
    expect([one, two, three].map(document => [model(document.id).getValue(), documents.get(document.id)?.dirty])).toEqual([["SELECT 'f1 from disk'", false], ["SELECT 'f2 from disk'", false], ["SELECT 'f3 from disk'", false]])
    // No to All keeps every file as it is, asking once.
    api.confirmReload.mockClear(); api.reloadSqlFile.mockClear()
    api.confirmReload.mockResolvedValueOnce({ ok: true, value: 'noToAll' })
    await files.checkExternalChanges()
    expect(api.confirmReload).toHaveBeenCalledTimes(1)
    expect(api.reloadSqlFile).not.toHaveBeenCalled()
    // The last file asked about has no "All" buttons; No keeps the query's own text.
    api.confirmReload.mockClear()
    api.checkSqlFiles.mockResolvedValueOnce({ ok: true, value: [{ fileId: 'f2', change: 'modified' }] })
    model(two.id).edit('SELECT 2 -- edited again')
    api.confirmReload.mockResolvedValueOnce({ ok: true, value: 'no' })
    await files.checkExternalChanges()
    expect(api.confirmReload.mock.calls.map(([prompt]) => prompt)).toEqual([{ fileId: 'f2', dirty: true, more: false }])
    expect(model(two.id).getValue()).toBe('SELECT 2 -- edited again')
  })
  it('reloads a clean file without asking under Reload modified files unless there are unsaved changes, and still asks for a dirty one', async () => {
    const { documents, api, files, model, options } = fixture()
    options.autoReload = true
    const clean = withFile(documents, 'f1', 'clean.sql'), dirty = withFile(documents, 'f2', 'dirty.sql')
    model(dirty.id).edit('SELECT 2 -- mine')
    api.checkSqlFiles.mockResolvedValueOnce({ ok: true, value: [{ fileId: 'f1', change: 'modified' }, { fileId: 'f2', change: 'modified' }] })
    api.reloadSqlFile.mockImplementation(async fileId => ({ ok: true, value: { ...openedFile(fileId, 'C:/x.sql'), content: 'SELECT 9' } }))
    await files.checkExternalChanges()
    expect(model(clean.id).getValue()).toBe('SELECT 9')
    expect(api.confirmReload.mock.calls.map(([prompt]) => prompt)).toEqual([{ fileId: 'f2', dirty: true, more: false }])
    expect(model(dirty.id).getValue()).toBe('SELECT 2 -- mine')
  })
  it('asks before a reload replaces an edit made while the file was being read', async () => {
    const { documents, api, files, model, options } = fixture()
    options.autoReload = true
    const query = withFile(documents, 'f1', 'one.sql', 'SELECT 1')
    api.checkSqlFiles.mockResolvedValue({ ok: true, value: [{ fileId: 'f1', change: 'modified' }] })
    const read = deferred<Awaited<ReturnType<VariaApi['reloadSqlFile']>>>()
    api.reloadSqlFile.mockImplementationOnce(() => read.promise)
    // A clean file reloads without asking, but the user types while main reads it: No keeps the edit.
    api.confirmReload.mockResolvedValueOnce({ ok: true, value: 'no' })
    let checking = files.checkExternalChanges()
    await vi.waitFor(() => expect(api.reloadSqlFile).toHaveBeenCalledTimes(1))
    model(query.id).edit('SELECT 1 -- typed during the read')
    read.resolve({ ok: true, value: { ...openedFile('f1', 'C:/one.sql'), content: 'SELECT 9' } })
    await checking
    expect(api.confirmReload.mock.calls.map(([prompt]) => prompt)).toEqual([{ fileId: 'f1', dirty: true, more: false }])
    expect(model(query.id).getValue()).toBe('SELECT 1 -- typed during the read')
    expect(documents.get(query.id)?.dirty).toBe(true)
    // Main took the read as the file's baseline: keeping the text puts back the one before, so the next Save asks first.
    expect(api.keepSqlFile.mock.calls).toEqual([['f1']])
    api.keepSqlFile.mockClear()
    // Yes after an edit during an answered reload's read replaces it with what was read, leaving the query clean.
    const again = deferred<Awaited<ReturnType<VariaApi['reloadSqlFile']>>>()
    api.reloadSqlFile.mockImplementationOnce(() => again.promise)
    api.confirmReload.mockClear()
    api.confirmReload.mockResolvedValueOnce({ ok: true, value: 'yes' }).mockResolvedValueOnce({ ok: true, value: 'yes' })
    checking = files.checkExternalChanges()
    await vi.waitFor(() => expect(api.reloadSqlFile).toHaveBeenCalledTimes(2))
    model(query.id).edit('SELECT 1 -- typed again')
    again.resolve({ ok: true, value: { ...openedFile('f1', 'C:/one.sql'), content: 'SELECT 9' } })
    await checking
    expect(api.confirmReload).toHaveBeenCalledTimes(2)
    expect(api.reloadSqlFile).toHaveBeenCalledTimes(2)
    expect(model(query.id).getValue()).toBe('SELECT 9')
    expect(documents.get(query.id)?.dirty).toBe(false)
    expect(api.keepSqlFile).not.toHaveBeenCalled()
    // A silent reload whose question, asked after an edit during the read, fails: the text stays and main's baseline is
    // still put back.
    const third = deferred<Awaited<ReturnType<VariaApi['reloadSqlFile']>>>()
    api.reloadSqlFile.mockImplementationOnce(() => third.promise)
    api.confirmReload.mockResolvedValueOnce({ ok: false, error: 'The page went away.' })
    checking = files.checkExternalChanges()
    await vi.waitFor(() => expect(api.reloadSqlFile).toHaveBeenCalledTimes(3))
    model(query.id).edit('SELECT 9 -- typed a third time')
    third.resolve({ ok: true, value: { ...openedFile('f1', 'C:/one.sql'), content: 'SELECT 10' } })
    await checking
    expect(model(query.id).getValue()).toBe('SELECT 9 -- typed a third time')
    expect(api.keepSqlFile.mock.calls).toEqual([['f1']])
    expect(files.getSnapshot()).toEqual({ error: 'one.sql was not reloaded: The page went away.', kind: 'error' })
  })
  it('reloads without asking again after an edit undone during the read, and asks again under Yes to All without its All buttons', async () => {
    const { documents, api, files, model, options } = fixture()
    options.autoReload = true
    const query = withFile(documents, 'f1', 'one.sql', 'SELECT 1')
    api.checkSqlFiles.mockResolvedValueOnce({ ok: true, value: [{ fileId: 'f1', change: 'modified' }] })
    const read = deferred<Awaited<ReturnType<VariaApi['reloadSqlFile']>>>()
    api.reloadSqlFile.mockImplementationOnce(() => read.promise)
    let checking = files.checkExternalChanges()
    await vi.waitFor(() => expect(api.reloadSqlFile).toHaveBeenCalledTimes(1))
    // Typed and undone: back to the saved text, so the silent reload loses nothing.
    model(query.id).edit('SELECT 1 -- gone again')
    model(query.id).undo()
    read.resolve({ ok: true, value: { ...openedFile('f1', 'C:/one.sql'), content: 'SELECT 9' } })
    await checking
    expect(api.confirmReload).not.toHaveBeenCalled()
    expect(model(query.id).getValue()).toBe('SELECT 9')
    // Yes to All on the first file; an edit to the second during its read asks with only Yes and No, and No keeps it
    // while the third still reloads.
    options.autoReload = false
    const two = withFile(documents, 'f2', 'two.sql', 'SELECT 2'), three = withFile(documents, 'f3', 'three.sql', 'SELECT 3')
    api.checkSqlFiles.mockResolvedValueOnce({ ok: true, value: ['f1', 'f2', 'f3'].map(fileId => ({ fileId, change: 'modified' as const })) })
    const second = deferred<Awaited<ReturnType<VariaApi['reloadSqlFile']>>>()
    const disk = (fileId: string) => ({ ok: true as const, value: { ...openedFile(fileId, `C:/${fileId}.sql`), content: `SELECT '${fileId} from disk'` } })
    api.reloadSqlFile.mockImplementation(async fileId => disk(fileId))
    api.reloadSqlFile.mockImplementationOnce(async fileId => disk(fileId)).mockImplementationOnce(() => second.promise)
    api.confirmReload.mockResolvedValueOnce({ ok: true, value: 'yesToAll' }).mockResolvedValueOnce({ ok: true, value: 'no' })
    checking = files.checkExternalChanges()
    await vi.waitFor(() => expect(api.reloadSqlFile).toHaveBeenCalledTimes(3))
    model(two.id).edit('SELECT 2 -- mine')
    second.resolve(disk('f2'))
    await checking
    expect(api.confirmReload.mock.calls.map(([prompt]) => prompt)).toEqual([{ fileId: 'f1', dirty: false, more: true }, { fileId: 'f2', dirty: true, more: false }])
    expect([query, two, three].map(document => model(document.id).getValue())).toEqual(["SELECT 'f1 from disk'", 'SELECT 2 -- mine', "SELECT 'f3 from disk'"])
    expect(api.keepSqlFile.mock.calls).toEqual([['f2']])
  })
  it('counts typing into a large plan file still filling as unsaved, and its fill\'s chunks as no edit, when reloading it', async () => {
    const { documents, api, files, model, options, frame } = fixture()
    options.autoReload = true
    const big = 'SELECT 1\n'.repeat(gridLimits.documentFirstChunk)
    const filling = documents.openText({ name: 'big.sqlplan', text: big, kind: 'sqlplan', file: registered('f1', 'big.sqlplan') })
    expect(documents.isFilling(filling.id)).toBe(true)
    api.checkSqlFiles.mockResolvedValue({ ok: true, value: [{ fileId: 'f1', change: 'modified' }] })
    // A clean query still filling reloads without asking, though a chunk is appended while main reads the file (with
    // unsaved typing, below, the chunk is not counted as an edit either).
    const read = deferred<Awaited<ReturnType<VariaApi['reloadSqlFile']>>>()
    api.reloadSqlFile.mockImplementationOnce(() => read.promise)
    const checking = files.checkExternalChanges()
    await vi.waitFor(() => expect(api.reloadSqlFile).toHaveBeenCalledTimes(1))
    frame()
    read.resolve({ ok: true, value: { ...openedFile('f1', 'C:/big.sql'), content: 'SELECT 9' } })
    await checking
    expect(api.confirmReload).not.toHaveBeenCalled()
    expect(model(filling.id).getValue()).toBe('SELECT 9')
    expect(documents.get(filling.id)?.dirty).toBe(false)
    // Typing during a fill leaves the query clean until the last chunk, but it is still a change: File changed asks.
    const other = documents.openText({ name: 'other.sqlplan', text: big, kind: 'sqlplan', file: registered('f2', 'other.sqlplan') })
    model(other.id).edit('-- mine\n' + model(other.id).getValue())
    expect(documents.get(other.id)?.dirty).toBe(false)
    api.checkSqlFiles.mockResolvedValue({ ok: true, value: [{ fileId: 'f2', change: 'modified' }] })
    await files.checkExternalChanges()
    expect(api.confirmReload.mock.calls.map(([prompt]) => prompt)).toEqual([{ fileId: 'f2', dirty: true, more: false }])
    expect(model(other.id).getValue().startsWith('-- mine\n')).toBe(true)
    // Yes, then only the fill's chunks arrive while main reads the file: no edit, so it is not asked about again.
    const again = deferred<Awaited<ReturnType<VariaApi['reloadSqlFile']>>>()
    api.reloadSqlFile.mockImplementationOnce(() => again.promise)
    api.confirmReload.mockClear()
    api.confirmReload.mockResolvedValueOnce({ ok: true, value: 'yes' })
    const reloading = files.checkExternalChanges()
    await vi.waitFor(() => expect(api.reloadSqlFile).toHaveBeenCalledTimes(2))
    expect(documents.isFilling(other.id)).toBe(true)
    frame()
    again.resolve({ ok: true, value: { ...openedFile('f2', 'C:/other.sql'), content: 'SELECT 8' } })
    await reloading
    expect(api.confirmReload).toHaveBeenCalledTimes(1)
    expect(model(other.id).getValue()).toBe('SELECT 8')
    expect(api.keepSqlFile).not.toHaveBeenCalled()
  })
  it('reloads as one undoable edit of what changed, with the file\'s line ending, leaving the query clean', async () => {
    const { documents, api, files, model } = fixture()
    const query = withFile(documents, 'f1', 'one.sql', 'SELECT 1\nFROM a\nWHERE x = 1')
    api.checkSqlFiles.mockResolvedValueOnce({ ok: true, value: [{ fileId: 'f1', change: 'modified' }] })
    api.confirmReload.mockResolvedValueOnce({ ok: true, value: 'yes' })
    const reread = { ...openedFile('f1', 'C:/one.sql'), content: 'SELECT 1\r\nFROM b\r\nWHERE x = 1', eol: 'crlf' as const, encoding: 'utf8bom' as const }
    api.reloadSqlFile.mockResolvedValueOnce({ ok: true, value: reread })
    await files.checkExternalChanges()
    expect(model(query.id).getValue()).toBe('SELECT 1\r\nFROM b\r\nWHERE x = 1')
    expect(documents.get(query.id)).toMatchObject({ dirty: false, file: { encoding: 'utf8bom' } })
    model(query.id).undo()
    expect(model(query.id).getValue()).toBe('SELECT 1\nFROM a\nWHERE x = 1')
    expect(documents.get(query.id)?.dirty).toBe(true)
  })
  it('replaces only the part that changed, never splitting a line break or a surrogate pair', () => {
    const { documents, model } = fixture()
    const query = withFile(documents, 'f1', 'one.sql', 'A\r\nB 😀\r\nC')
    model(query.id).eol = '\r\n'
    const edits = vi.spyOn(model(query.id), 'pushEditOperations')
    documents.reload(query.id, 'A\r\nB 😁\r\nC', 'crlf', registered('f1', 'one.sql'))
    const [, [{ range, text }]] = edits.mock.calls[0] as unknown as [unknown, { range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }; text: string }[]]
    expect(text).toBe('😁')
    expect(range).toEqual({ startLineNumber: 2, startColumn: 3, endLineNumber: 2, endColumn: 5 })
    expect(model(query.id).getValue()).toBe('A\r\nB 😁\r\nC')
  })
  it('marks a query whose file was deleted as unsaved, with a notice and no question', async () => {
    const { documents, api, files } = fixture()
    const gone = withFile(documents, 'f1', 'gone.sql')
    api.checkSqlFiles.mockResolvedValueOnce({ ok: true, value: [{ fileId: 'f1', change: 'deleted' }] })
    await files.checkExternalChanges()
    expect(api.confirmReload).not.toHaveBeenCalled()
    expect(documents.get(gone.id)).toMatchObject({ dirty: true, file: { id: 'f1' } })
    expect(files.getSnapshot()).toEqual({ error: 'gone.sql was deleted or moved outside Varia SQL Manager. Save it to keep it.', kind: 'warning' })
  })
  it('asks about the rest of the files when one cannot be reloaded, and reports it with the deleted ones', async () => {
    const { documents, api, files, model } = fixture()
    const locked = withFile(documents, 'f1', 'locked.sql'), other = withFile(documents, 'f2', 'other.sql'), gone = withFile(documents, 'f3', 'gone.sql')
    // main has already moved every reported file's stamp: a file not asked about now is never asked about again.
    api.checkSqlFiles.mockResolvedValueOnce({ ok: true, value: [{ fileId: 'f1', change: 'modified' }, { fileId: 'f2', change: 'modified' }, { fileId: 'f3', change: 'deleted' }] })
    api.confirmReload.mockResolvedValue({ ok: true, value: 'yes' })
    api.reloadSqlFile.mockImplementation(async fileId => fileId === 'f1' ? { ok: false, error: 'EBUSY: resource busy or locked' } : { ok: true, value: { ...openedFile(fileId, 'C:/other.sql'), content: 'SELECT 9' } })
    await files.checkExternalChanges()
    expect(api.confirmReload.mock.calls.map(([prompt]) => prompt.fileId)).toEqual(['f1', 'f2'])
    expect(model(locked.id).getValue()).not.toBe('SELECT 9')
    expect(model(other.id).getValue()).toBe('SELECT 9')
    expect(documents.get(gone.id)?.dirty).toBe(true)
    expect(files.getSnapshot()).toEqual({ error: 'locked.sql was not reloaded: EBUSY: resource busy or locked gone.sql was deleted or moved outside Varia SQL Manager. Save it to keep it.', kind: 'error' })
  })
  it('checks only when a query has a file, once at a time, after a running file task', async () => {
    const { documents, api, files } = fixture()
    await files.checkExternalChanges()
    expect(api.checkSqlFiles).not.toHaveBeenCalled()
    withFile(documents, 'f1', 'one.sql')
    const pending = deferred<void>(), busy = documents.runTask(() => pending.promise)
    const first = files.checkExternalChanges(), second = files.checkExternalChanges()
    expect(second).toBe(first)
    await Promise.resolve()
    expect(api.checkSqlFiles).not.toHaveBeenCalled()
    pending.resolve(); await busy; await first
    expect(api.checkSqlFiles).toHaveBeenCalledTimes(1)
  })
})

describe('window focus checks', () => {
  it('checks once focus has settled for 500 ms, and only while Detect when file is changed outside the environment is on', () => {
    const { timers, advance } = manualTimers()
    const listeners = new Set<() => void>()
    const target = { addEventListener: (_type: string, listener: () => void) => { listeners.add(listener) }, removeEventListener: (_type: string, listener: () => void) => { listeners.delete(listener) } }
    const files = { checkExternalChanges: vi.fn(async () => {}) }
    let enabled = true
    const watch = watchExternalChanges(target as unknown as Window, files, () => enabled, timers)
    const focus = () => listeners.forEach(listener => listener())
    focus(); advance(300); focus(); advance(499)
    expect(files.checkExternalChanges).not.toHaveBeenCalled()
    advance(1)
    expect(files.checkExternalChanges).toHaveBeenCalledTimes(1)
    enabled = false
    focus(); advance(500)
    expect(files.checkExternalChanges).toHaveBeenCalledTimes(1)
    watch.dispose()
    expect(listeners.size).toBe(0)
    // A pending timer when disposed does not fire later.
    const watch2 = watchExternalChanges(target as unknown as Window, files, () => true, timers)
    focus()
    watch2.dispose()
    advance(500)
    expect(files.checkExternalChanges).toHaveBeenCalledTimes(1)
  })

  it('wires registerMonacoWindow and watchExternalChanges into workbench attachWindow before reducedMotion', () => {
    const workbench = readFileSync('src/renderer/src/core/workbench.ts', 'utf8')
    expect(workbench).toMatch(/attachWindow: \(?target[^)]*\)? => \{\s+const attached = \[[^\]]*registerMonacoWindow\(target\)[^\]]*watchExternalChanges\(target, files, \(\) => settings\.get\('environment\.documents\.detectExternalChanges'\)\)[^\]]*reducedMotion\.watch\(target\)\]/)
  })

  it('checks SSIS packages in the main window and in popouts too, and hands them the Detect option for their saves', () => {
    const workbench = readFileSync('src/renderer/src/core/workbench.ts', 'utf8')
    expect(workbench).toMatch(/const attached = \[[^\]]*watchExternalChanges\(target, ssisDocuments, \(\) => settings\.get\('environment\.documents\.detectExternalChanges'\)\)[^\]]*\]/)
    for (const service of ['files', 'ssisDocuments']) expect(workbench).toContain(`watchExternalChanges(window, ${service}, () => settings.getSnapshot().values['environment.documents.detectExternalChanges'])`)
    expect(workbench).toContain("new SsisStudioService(api, workspace, events, { detectExternalChanges: () => settings.get('environment.documents.detectExternalChanges') })")
    expect(workbench).toMatch(/new SsisDocumentService\(\{(?:(?!\n {2}\}\))[^])*autoReload: \(\) => settings\.get\('environment\.documents\.autoReload'\)/)
  })
})

describe('custom documents (the table designer\'s tab)', () => {
  /** A provider like TableDesignerService: saves through `save`, refuses to close while `refusal` is set, and a revision. */
  function designer() {
    const base = fixture()
    const state = { revision: 0, refusal: undefined as string | undefined, pending: undefined as ReturnType<typeof deferred<boolean>> | undefined }
    const provider = {
      kind: 'tableDesigner' as const, inSaveAll: true, revision: () => state.revision, canClose: () => state.refusal, focus: vi.fn(), closed: vi.fn(), follows: () => false,
      save: vi.fn(async (id: string) => { if (state.pending) return state.pending.promise; base.documents.setDirty(id, false); return true })
    }
    const registration = base.documents.registerProvider(provider)
    cleanups.push(() => registration.dispose())
    const tab = base.documents.openCustom('tableDesigner', 'srv.AppData - dbo.Table_1', 'server-a', 'AppData')
    const edit = () => { state.revision++; base.documents.setDirty(tab.id, true) }
    return { ...base, provider, state, tab, edit }
  }
  it('saves a designer through its provider without holding the document task, so other file work goes on', async () => {
    const { documents, files, commands, provider, state, tab, edit } = designer()
    edit()
    state.pending = deferred<boolean>()
    const saving = commands.run('file.save')
    await Promise.resolve()
    expect(provider.save).toHaveBeenCalledWith(tab.id, false)
    expect(documents.getSnapshot().busy).toBe(false)
    expect(files.canRun()).toBe(true)
    state.pending.resolve(true)
    await saving
    expect(provider.save).toHaveBeenCalledTimes(1)
  })
  it('asks to save a dirty designer when it closes, and checks its revision, not a model\'s', async () => {
    const { documents, api, files, tab, edit, provider } = designer()
    edit()
    api.confirmClose.mockImplementationOnce(async () => { edit(); return { ok: true, value: 'discard' } })
    await files.close(tab.id)
    expect(api.confirmClose).toHaveBeenCalledWith('srv.AppData - dbo.Table_1')
    expect(documents.get(tab.id)).toBeDefined()
    expect(files.getSnapshot().error).toBe('The table changed while confirming close. Review the latest changes before closing it.')
    api.confirmClose.mockResolvedValueOnce({ ok: true, value: 'discard' })
    await files.close(tab.id)
    expect(documents.get(tab.id)).toBeUndefined()
    expect(provider.closed).toHaveBeenCalledWith(tab.id)
    // A designer has no SQL session to end.
    expect(api.closeQuerySession).not.toHaveBeenCalled()
  })
  it('refuses to close a designer that is saving, with its reason', async () => {
    const { documents, files, tab, state, api } = designer()
    state.refusal = 'Wait for the table to be saved, or stop it first.'
    await files.close(tab.id)
    expect(documents.get(tab.id)).toBeDefined()
    expect(api.confirmClose).not.toHaveBeenCalled()
    expect(files.getSnapshot().error).toBe(state.refusal)
  })
  it('rechecks a provider refusal after the session prompt even if its revision stayed the same', async () => {
    const { files, queries, provider, tab, state } = designer()
    queries.confirmSessions.mockImplementationOnce(async () => { state.refusal = 'Wait for the operation to finish.'; return new Map() })
    await files.close(tab.id)
    expect(provider.closed).not.toHaveBeenCalled()
    expect(files.getSnapshot().error).toBe(state.refusal)
  })
  it('refuses Close All before prompting or closing an earlier tab when a provider is busy', async () => {
    const { files, documents, queries, tab, state } = designer()
    const query = documents.getSnapshot().documents[0]
    state.refusal = 'Wait for the operation to finish.'
    await files.closeMany([query.id, tab.id])
    expect(queries.confirmSessions).not.toHaveBeenCalled()
    expect(documents.get(query.id)).toBeDefined()
    expect(files.getSnapshot().error).toBe(state.refusal)
  })
  it('keeps a form edited while Close All was asking about sessions even when it has no Save prompt', async () => {
    const { files, queries, provider, tab, state, api } = designer()
    queries.confirmSessions.mockImplementationOnce(async () => { state.revision++; return new Map() })
    await files.closeMany([tab.id])
    expect(api.confirmClose).not.toHaveBeenCalled()
    expect(provider.closed).not.toHaveBeenCalled()
    expect(files.getSnapshot().error).toContain('changed while confirming close')
  })
  it('rechecks a provider refusal after a Close All discard prompt', async () => {
    const { files, provider, tab, state, api, edit } = designer()
    edit()
    api.confirmClose.mockImplementationOnce(async () => { state.refusal = 'Wait for the operation to finish.'; return { ok: true, value: 'discard' } })
    await files.closeMany([tab.id])
    expect(provider.closed).not.toHaveBeenCalled()
    expect(files.getSnapshot().error).toBe(state.refusal)
  })
  it('keeps a form changed during an earlier tab’s window close prompt', async () => {
    const { files, documents, model, state, api } = designer()
    model(documents.getSnapshot().documents[0].id).edit('SELECT dirty')
    api.confirmClose.mockImplementationOnce(async () => { state.revision++; return { ok: true, value: 'discard' } })
    const flush = vi.fn(async () => {})
    await files.closeWindow(flush)
    expect(flush).not.toHaveBeenCalled()
    expect(api.closeWindow).not.toHaveBeenCalled()
    expect(files.getSnapshot().error).toContain('changed while closing the window')
  })
  it('rechecks provider refusals after flushing the workspace before quitting', async () => {
    const { files, state, api } = designer()
    await files.closeWindow(async () => { state.refusal = 'Wait for the operation to finish.' })
    expect(api.closeWindow).not.toHaveBeenCalled()
    expect(api.closeWindowCancelled).toHaveBeenCalledTimes(1)
    expect(files.getSnapshot().error).toBe(state.refusal)
  })
  it('includes dirty designers in Save All and in the window close prompts', async () => {
    const { documents, files, commands, provider, tab, edit, api } = designer()
    edit()
    await commands.run('file.saveAll')
    expect(provider.save).toHaveBeenCalledWith(tab.id, false)
    expect(documents.get(tab.id)?.dirty).toBe(false)
    edit()
    api.confirmClose.mockResolvedValue({ ok: true, value: 'discard' })
    await files.closeWindow(async () => {})
    expect(api.confirmClose).toHaveBeenCalledWith('srv.AppData - dbo.Table_1')
    expect(api.closeWindow).toHaveBeenCalledTimes(1)
  })
})

describe('FileService beforeSave hook (formatOnSave)', () => {
  it('runs beforeSave before writing on Save, Save All, and close-prompt Save for saved files', async () => {
    const order: string[] = []
    const beforeSave = vi.fn(async (id: string) => {
      order.push(`beforeSave:${id}`)
      const m = f.model(id)
      m.edit(m.getValue().toUpperCase())
    })
    const f = fixture({ beforeSave })
    const savedPayloads: string[] = []
    f.api.saveSqlFile.mockImplementation(async req => {
      order.push(`save:${req.content}`)
      savedPayloads.push(req.content)
      return { ok: true, value: { id: req.fileId ?? ('file-' + savedPayloads.length), path: `C:/${req.name}`, name: req.name, encoding: 'utf8' as const, readOnly: false } }
    })

    // 1. Single Save on a file-backed query
    const firstFile = openedFile('first-file', 'C:/first.sql')
    const first = f.documents.create(firstFile.name, firstFile.content, 'master', 'server-a', false, firstFile)
    f.model(first.id).edit('select 1')
    await f.files.save(first.id)
    expect(beforeSave).toHaveBeenCalledWith(first.id)
    expect(savedPayloads.at(-1)).toBe('SELECT 1')
    expect(order.slice(0, 2)).toEqual([`beforeSave:${first.id}`, 'save:SELECT 1'])

    // 2. Save All across multiple dirty file-backed tabs
    const secondFile = openedFile('second-file', 'C:/second.sql')
    const second = f.documents.create(secondFile.name, secondFile.content, 'master', 'server-a', false, secondFile)
    f.model(first.id).edit('select a')
    f.model(second.id).edit('select b')
    await f.files.saveAll()
    expect(beforeSave).toHaveBeenCalledWith(first.id)
    expect(beforeSave).toHaveBeenCalledWith(second.id)
    expect(savedPayloads.slice(-2)).toEqual(['SELECT A', 'SELECT B'])

    // 3. confirmClose `'save'` branch (closing a dirty file-backed tab and choosing Save)
    const thirdFile = openedFile('third-file', 'C:/third.sql')
    const third = f.documents.create(thirdFile.name, thirdFile.content, 'master', 'server-a', false, thirdFile)
    f.model(third.id).edit('select c')
    f.api.confirmClose.mockResolvedValueOnce({ ok: true, value: 'save' })
    await f.files.close(third.id)
    expect(beforeSave).toHaveBeenCalledWith(third.id)
    expect(savedPayloads.at(-1)).toBe('SELECT C')
    expect(f.documents.get(third.id)).toBeUndefined()
  })

  it('does not reformat untitled or Save As buffers when the Save As dialog is cancelled (SF3)', async () => {
    const beforeSave = vi.fn(async (id: string) => {
      const m = f.model(id)
      m.edit(m.getValue().toUpperCase())
    })
    const f = fixture({ beforeSave })
    // Simulate cancelling the OS Save As dialog (`value: null`)
    f.api.saveSqlFile.mockResolvedValue({ ok: true, value: null })

    // 1. Cancelled first Save of an untitled query
    const untitled = f.documents.active!
    f.model(untitled.id).edit('select 1')
    await f.files.save(untitled.id)
    expect(beforeSave).not.toHaveBeenCalled()
    expect(f.model(untitled.id).getValue()).toBe('select 1')
    expect(f.documents.get(untitled.id)?.dirty).toBe(true)

    // 2. Cancelled Save All on an untitled query
    await f.files.saveAll()
    expect(beforeSave).not.toHaveBeenCalled()
    expect(f.model(untitled.id).getValue()).toBe('select 1')

    // 3. Cancelled close-prompt Save on an untitled query
    f.api.confirmClose.mockResolvedValueOnce({ ok: true, value: 'save' })
    await f.files.close(untitled.id)
    expect(beforeSave).not.toHaveBeenCalled()
    expect(f.model(untitled.id).getValue()).toBe('select 1')
    expect(f.documents.get(untitled.id)).toBeDefined()

    // 4. Cancelled Save As on an already-saved file
    const savedFile = openedFile('saved-file', 'C:/saved.sql')
    const savedDoc = f.documents.create(savedFile.name, savedFile.content, 'master', 'server-a', false, savedFile)
    f.model(savedDoc.id).edit('select 2')
    await f.files.save(savedDoc.id, true)
    expect(beforeSave).not.toHaveBeenCalled()
    expect(f.model(savedDoc.id).getValue()).toBe('select 2')
  })

  it('skips beforeSave on completed untitled first saves and Save As, then formats on the next plain Save (SF2)', async () => {
    const beforeSave = vi.fn(async (id: string) => {
      const m = f.model(id)
      m.edit(m.getValue().toUpperCase())
    })
    const f = fixture({ beforeSave })
    const savedPayloads: string[] = []
    f.api.saveSqlFile.mockImplementation(async req => {
      savedPayloads.push(req.content)
      return {
        ok: true,
        value: {
          id: req.fileId ?? `file-${savedPayloads.length}`,
          path: `C:/${req.name}`,
          name: req.name,
          encoding: 'utf8' as const,
          readOnly: false
        }
      }
    })

    // 1. Completed first Save of an untitled query skips beforeSave and writes unformatted SQL
    const untitled = f.documents.active!
    f.model(untitled.id).edit('select 1')
    await f.files.save(untitled.id)
    expect(beforeSave).not.toHaveBeenCalled()
    expect(savedPayloads.at(-1)).toBe('select 1')
    expect(f.documents.get(untitled.id)?.file).toBeDefined()
    expect(f.documents.get(untitled.id)?.dirty).toBe(false)

    // 2. Completed Save As on that now-saved file also skips beforeSave
    f.model(untitled.id).edit('select 2')
    await f.files.save(untitled.id, true)
    expect(beforeSave).not.toHaveBeenCalled()
    expect(savedPayloads.at(-1)).toBe('select 2')

    // 3. Subsequent plain Save on the file-backed tab runs beforeSave and writes formatted SQL
    f.model(untitled.id).edit('select 3')
    await f.files.save(untitled.id)
    expect(beforeSave).toHaveBeenCalledTimes(1)
    expect(beforeSave).toHaveBeenCalledWith(untitled.id)
    expect(savedPayloads.at(-1)).toBe('SELECT 3')
  })

  it('reverts formatOnSave edits when a file-backed save prompt is cancelled (read-only / changed-on-disk / encoding), without clobbering newer edits (SF2)', async () => {
    const settingsValues = { ...defaultSettings, 'textEditor.sqlFormatting.formatOnSave': true }
    const fmtApi = {
      formatSql: vi.fn(async (req: { sql: string }) => ({
        ok: true as const,
        value: {
          formattedSql: req.sql.toUpperCase(),
          changed: req.sql.toUpperCase() !== req.sql,
          aborted: false,
          wouldChange: req.sql.toUpperCase() !== req.sql,
          report: {
            dialect: 'tsql' as const,
            durationMs: 1,
            verified: true,
            idempotent: true,
            wouldChange: req.sql.toUpperCase() !== req.sql,
            changedTokensByClass: { layout: 0, casing: 1, normalize: 0, rewrite: 0 },
            inactiveRules: [],
            skippedSpans: [],
            conflicts: []
          }
        }
      }))
    }
    const fmtService = new SqlFormattingService(
      fmtApi as unknown as ConstructorParameters<typeof SqlFormattingService>[0],
      {
        getSnapshot: () => ({ revision: 1, loaded: true, values: settingsValues }),
        subscribe: () => () => {}
      } as unknown as ConstructorParameters<typeof SqlFormattingService>[1]
    )
    cleanups.push(() => fmtService.dispose())

    let f!: ReturnType<typeof fixture>
    f = fixture({
      beforeSave: createFormatOnSaveGate({
        settings: { getSnapshot: () => ({ revision: 1, loaded: true, values: settingsValues }) },
        documents: {
          get: id => f.documents.get(id),
          getModel: id => f.documents.getModel(id)
        },
        sqlFormatting: fmtService
      })
    })

    // 1. Read-only / changed-on-disk prompt Cancel (`value: null`) rolls back the format edit on Save
    const roFile: OpenSqlFile = { ...openedFile('ro-file', 'C:/readonly.sql'), content: 'select 1', readOnly: true }
    const roDoc = f.documents.create(roFile.name, roFile.content, 'master', 'server-a', false, roFile)
    f.api.saveSqlFile.mockResolvedValueOnce({ ok: true, value: null })
    await f.files.save(roDoc.id)
    expect(fmtApi.formatSql).toHaveBeenCalledTimes(1)
    expect(f.api.saveSqlFile).toHaveBeenCalledWith(expect.objectContaining({ content: 'SELECT 1', fileId: 'ro-file' }))
    expect(f.model(roDoc.id).getValue()).toBe('select 1')
    expect(f.documents.get(roDoc.id)?.dirty).toBe(false)

    // 2. Cancelled Save All on a dirty file-backed tab rolls back only the format edit and keeps the user's edit
    f.model(roDoc.id).edit('select 2')
    f.api.saveSqlFile.mockResolvedValueOnce({ ok: true, value: null })
    await f.files.saveAll()
    expect(f.model(roDoc.id).getValue()).toBe('select 2')
    expect(f.documents.get(roDoc.id)?.dirty).toBe(true)

    // 3. Cancelled close-prompt Save on a dirty file-backed tab rolls back the format edit and keeps the tab open
    f.api.confirmClose.mockResolvedValueOnce({ ok: true, value: 'save' })
    f.api.saveSqlFile.mockResolvedValueOnce({ ok: true, value: null })
    await f.files.close(roDoc.id)
    expect(f.documents.get(roDoc.id)).toBeDefined()
    expect(f.model(roDoc.id).getValue()).toBe('select 2')

    // 4. If a user edit happens while the save prompt is open, cancelling must NOT undo the user's newer edit
    const savePrompt = deferred<SaveResponse>()
    f.api.saveSqlFile.mockReturnValueOnce(savePrompt.promise)
    const saveTask = f.files.save(roDoc.id)
    await vi.waitFor(() => { expect(f.model(roDoc.id).getValue()).toBe('SELECT 2') })
    f.model(roDoc.id).edit('select 2 -- typed during prompt')
    savePrompt.resolve({ ok: true, value: null })
    await saveTask
    expect(f.model(roDoc.id).getValue()).toBe('select 2 -- typed during prompt')
  })

  it('mounted-editor rollback calls model.undo() directly (never global editor.trigger undo) and restores pre-apply selections (SF2)', async () => {
    const settingsValues = { ...defaultSettings, 'textEditor.sqlFormatting.formatOnSave': true }
    const formatReply = deferred<{
      ok: true
      value: {
        formattedSql: string
        changed: boolean
        aborted: boolean
        wouldChange: boolean
        report: {
          dialect: 'tsql'
          durationMs: number
          verified: boolean
          idempotent: boolean
          wouldChange: boolean
          changedTokensByClass: { layout: number; casing: number; normalize: number; rewrite: number }
          inactiveRules: []
          skippedSpans: []
          conflicts: []
        }
      }
    }>()
    const fmtApi = {
      formatSql: vi.fn(() => formatReply.promise)
    }
    const fmtService = new SqlFormattingService(
      fmtApi as unknown as ConstructorParameters<typeof SqlFormattingService>[0],
      {
        getSnapshot: () => ({ revision: 1, loaded: true, values: settingsValues }),
        subscribe: () => () => {}
      } as unknown as ConstructorParameters<typeof SqlFormattingService>[1]
    )
    cleanups.push(() => fmtService.dispose())

    let mountedEditor: editor.IStandaloneCodeEditor | undefined
    let f!: ReturnType<typeof fixture>
    f = fixture({
      beforeSave: createFormatOnSaveGate({
        settings: { getSnapshot: () => ({ revision: 1, loaded: true, values: settingsValues }) },
        documents: {
          get: id => f.documents.get(id),
          getModel: id => f.documents.getModel(id),
          editorOf: () => mountedEditor
        },
        sqlFormatting: fmtService
      })
    })

    const roFile: OpenSqlFile = { ...openedFile('mounted-ro', 'C:/mounted-ro.sql'), content: 'select 1', readOnly: true }
    const doc = f.documents.create(roFile.name, roFile.content, 'master', 'server-a', false, roFile)
    const testModel = f.model(doc.id)
    const undoSpy = vi.spyOn(testModel, 'undo')

    const initialSelection = { selectionStartLineNumber: 1, selectionStartColumn: 1, positionLineNumber: 1, positionColumn: 1 }
    const movedSelection = { selectionStartLineNumber: 1, selectionStartColumn: 8, positionLineNumber: 1, positionColumn: 9 }
    let currentSelections = [initialSelection]
    const triggerSpy = vi.fn()
    const setSelectionsSpy = vi.fn((next: typeof currentSelections) => { currentSelections = [...next] })
    mountedEditor = {
      getModel: () => testModel.asModel(),
      getSelections: () => currentSelections,
      setSelections: setSelectionsSpy,
      pushUndoStop: () => { testModel.pushStackElement(); return true },
      executeEdits: (_source: string, edits: { range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }; text: string }[]) => {
        testModel.pushEditOperations([], edits)
        return true
      },
      trigger: triggerSpy
    } as unknown as editor.IStandaloneCodeEditor

    f.api.saveSqlFile.mockResolvedValueOnce({ ok: true, value: null })
    const saveTask = f.files.save(doc.id)
    await vi.waitFor(() => { expect(fmtApi.formatSql).toHaveBeenCalledTimes(1) })
    // User moves caret while formatSql IPC is in flight; rollback must restore this pre-apply selection, not the stale pre-IPC one.
    currentSelections = [movedSelection]
    formatReply.resolve({
      ok: true,
      value: {
        formattedSql: 'SELECT 1',
        changed: true,
        aborted: false,
        wouldChange: true,
        report: {
          dialect: 'tsql',
          durationMs: 1,
          verified: true,
          idempotent: true,
          wouldChange: true,
          changedTokensByClass: { layout: 0, casing: 1, normalize: 0, rewrite: 0 },
          inactiveRules: [],
          skippedSpans: [],
          conflicts: []
        }
      }
    })
    await saveTask

    expect(undoSpy).toHaveBeenCalledTimes(1)
    expect(triggerSpy).not.toHaveBeenCalled()
    expect(testModel.getValue()).toBe('select 1')
    expect(f.documents.get(doc.id)?.dirty).toBe(false)
    expect(setSelectionsSpy).toHaveBeenLastCalledWith([movedSelection])
    expect(currentSelections).toEqual([movedSelection])
  })

  it('createFormatOnSaveGate calls maybeFormatOnSave only when textEditor.sqlFormatting.formatOnSave is enabled (SF10)', async () => {
    const f = fixture()
    const doc = f.documents.create('gate.sql', 'select 1', 'master', 'server-a')
    const model = f.documents.getModel(doc.id)
    const fakeEditor = { id: 'ed-1' } as unknown as editor.IStandaloneCodeEditor
    const maybeFormatOnSave = vi.fn(async () => {})
    let formatOnSave = false
    const gate = createFormatOnSaveGate({
      settings: {
        getSnapshot: () => ({
          revision: 1,
          loaded: true,
          values: { ...defaultSettings, 'textEditor.sqlFormatting.formatOnSave': formatOnSave }
        })
      },
      documents: {
        get: id => f.documents.get(id),
        getModel: id => f.documents.getModel(id),
        editorOf: id => id === doc.id ? fakeEditor : undefined
      },
      sqlFormatting: { maybeFormatOnSave }
    })

    // Disabled: returns undefined and never invokes maybeFormatOnSave
    expect(gate(doc.id)).toBeUndefined()
    expect(maybeFormatOnSave).not.toHaveBeenCalled()

    // Enabled: invokes maybeFormatOnSave with the tab's document, model, and mounted editor
    formatOnSave = true
    await gate(doc.id)
    expect(maybeFormatOnSave).toHaveBeenCalledTimes(1)
    expect(maybeFormatOnSave).toHaveBeenCalledWith(f.documents.get(doc.id), model, fakeEditor)
  })
})

describe('file open focus (UI-006)', () => {
  it('reports from FileService.open and openRecent whether a SQL document was opened or activated without SSIS taking over', async () => {
    let switchedToSsis = false
    const onSsisLaunchFiles = vi.fn(async () => { switchedToSsis = true })
    const f = fixture({ onSsisLaunchFiles })

    // Cancel returns false.
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [], errors: [] } })
    expect(await f.files.open()).toBe(false)

    // Opening a single file returns true.
    const a = openedFile('file-a', 'C:/long.sql')
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [a], errors: [] } })
    expect(await f.files.open()).toBe(true)

    // Re-activating an already-open file returns true.
    f.documents.activate(f.documents.getSnapshot().documents[0]!.id)
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [a], errors: [] } })
    expect(await f.files.open()).toBe(true)
    expect(f.documents.active?.file?.id).toBe('file-a')

    // Partial success (one SQL file opened, one sibling errored) still returns true and reports the error.
    const b = openedFile('file-b', 'C:/invoices.sql')
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [b], errors: ['Could not read missing.sql.'] } })
    expect(await f.files.open()).toBe(true)
    expect(f.documents.active?.file?.id).toBe('file-b')
    expect(f.files.getSnapshot().error).toContain('Could not read missing.sql.')

    // Pure error returns false.
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [], errors: ['Could not read bad.sql.'] } })
    expect(await f.files.open()).toBe(false)

    // IPC error returns false.
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: false, error: 'Dialog failed.' })
    expect(await f.files.open()).toBe(false)

    // Busy lock returns false without invoking IPC.
    const hold = deferred<void>(), busy = f.documents.runTask(() => hold.promise)
    expect(await f.files.open()).toBe(false)
    hold.resolve(); await busy

    // SSIS file alone returns false.
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [], errors: [], ssisFiles: [{ token: 't1', kind: 'solution', name: 'ETL.sln' }] } })
    expect(await f.files.open()).toBe(false)
    expect(switchedToSsis).toBe(true)

    // SQL + SSIS opened together: SSIS workspace takes over, so returns false.
    const c = openedFile('file-c', 'C:/mixed-launch.sql')
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [c], errors: [], ssisFiles: [{ token: 't2', kind: 'package', name: 'Load.dtsx' }] } })
    expect(await f.files.open()).toBe(false)
    expect(f.documents.active?.file?.id).toBe('file-c')

    // SQL + SSIS where SSIS launch fails (e.g. SSIS Studio disabled): SQL file opened in SQL workspace, so returns true.
    onSsisLaunchFiles.mockRejectedValueOnce(new Error('Enable SSIS Studio in Tools › Options to open SSIS files.'))
    const d = openedFile('file-d', 'C:/sql-wins.sql')
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [d], errors: [], ssisFiles: [{ token: 't3', kind: 'package', name: 'Disabled.dtsx' }] } })
    expect(await f.files.open()).toBe(true)
    expect(f.documents.active?.file?.id).toBe('file-d')

    // openRecent: returns true on open/activate, false on empty/error.
    f.api.openRecentFile.mockResolvedValueOnce({ ok: true, value: { files: [a], errors: [] } })
    expect(await f.files.openRecent('recent-a')).toBe(true)
    expect(f.documents.active?.file?.id).toBe('file-a')
    f.api.openRecentFile.mockResolvedValueOnce({ ok: true, value: { files: [], errors: ['File not found.'] } })
    expect(await f.files.openRecent('recent-missing')).toBe(false)
  })

  it('focuses the opened or re-activated file on file.open immediately and on next frame, respecting focusHeld and user input', async () => {
    const f = fixture(), frames: (() => void)[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => frames.push(callback))
    cleanups.push(() => vi.unstubAllGlobals())
    const focused: (string | undefined)[] = []
    vi.spyOn(f.documents, 'focusActive').mockImplementation(() => { focused.push(f.documents.active?.name) })

    // Opening from Object Explorer or focused tab puts focus in the newly opened file at once and after draw.
    f.explorer.panel = 'explorer'
    const first = openedFile('f1', 'C:/ledger.sql')
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [first], errors: [] } })
    await f.commands.run('file.open')
    expect(focused).toEqual(['ledger.sql'])
    expect(frames).toHaveLength(1)
    frames.shift()!()
    expect(focused).toEqual(['ledger.sql', 'ledger.sql'])

    // Re-activating an already-open file focuses it too.
    focused.length = 0
    f.documents.activate(f.documents.getSnapshot().documents[0]!.id)
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [first], errors: [] } })
    await f.commands.run('file.open')
    expect(focused).toEqual(['ledger.sql'])
    frames.shift()!()
    expect(focused).toEqual(['ledger.sql', 'ledger.sql'])

    // Opening multiple files focuses the last activated file.
    focused.length = 0
    const m1 = openedFile('m1', 'C:/one.sql'), m2 = openedFile('m2', 'C:/two.sql')
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [m1, m2], errors: [] } })
    await f.commands.run('file.open')
    expect(focused).toEqual(['two.sql'])
    frames.shift()!()
    expect(focused).toEqual(['two.sql', 'two.sql'])

    // While focus is held (e.g. palette/menu closing), immediate focus is skipped and next frame focuses once released.
    focused.length = 0
    let held = true
    vi.stubGlobal('document', { querySelector: () => held ? {} : null, activeElement: null })
    const third = openedFile('f3', 'C:/invoices.sql')
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [third], errors: [] } })
    await f.commands.run('file.open')
    expect(focused).toEqual([])
    held = false
    frames.shift()!()
    expect(focused).toEqual(['invoices.sql'])

    // If user input arrives before the deferred frame runs, preserveUserInput skips the frame focus.
    focused.length = 0
    const fourth = openedFile('f4', 'C:/after-input.sql')
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [fourth], errors: [] } })
    await f.commands.run('file.open')
    expect(focused).toEqual(['after-input.sql'])
    const revSpy = vi.spyOn(windows, 'inputRevision', 'get').mockReturnValue(windows.inputRevision + 1)
    try {
      frames.shift()!()
      expect(focused).toEqual(['after-input.sql'])
    } finally { revSpy.mockRestore() }
  })

  it('skips SQL focus when an SSIS file switches the workspace, including if SSIS fails after switching workspace', async () => {
    let switchWorkspace!: () => void
    const f = fixture({ onSsisLaunchFiles: async () => { switchWorkspace() } })
    switchWorkspace = () => { f.explorer.workspace = 'ssis' }
    const frames: (() => void)[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => frames.push(callback))
    cleanups.push(() => vi.unstubAllGlobals())
    const focusSpy = vi.spyOn(f.documents, 'focusActive')

    // SSIS file switches workspace: no SQL focus.
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [], errors: [], ssisFiles: [{ token: 's1', kind: 'solution', name: 'DW.sln' }] } })
    await f.commands.run('file.open')
    expect(focusSpy).not.toHaveBeenCalled()
    expect(frames).toEqual([])

    // Mixed SQL + SSIS where SSIS switches workspace and then throws: SQL focus is still skipped because workspace is 'ssis'.
    f.explorer.workspace = 'sql'
    switchWorkspace = () => { f.explorer.workspace = 'ssis'; throw new Error('Corrupt solution.') }
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [openedFile('mix', 'C:/mix.sql')], errors: [], ssisFiles: [{ token: 's2', kind: 'solution', name: 'Bad.sln' }] } })
    await f.commands.run('file.open')
    expect(focusSpy).not.toHaveBeenCalled()
    expect(frames).toEqual([])

    // Workspace switching to SSIS between open and next frame skips the deferred frame focus.
    f.explorer.workspace = 'sql'
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [openedFile('late', 'C:/late.sql')], errors: [] } })
    await f.commands.run('file.open')
    expect(focusSpy).toHaveBeenCalledTimes(1)
    f.explorer.workspace = 'ssis'
    frames.shift()!()
    expect(focusSpy).toHaveBeenCalledTimes(1)
  })

  it('returns focus to the active query on Cancel from the toolbar Open button without stealing focus from Object Explorer or tabs', async () => {
    const f = fixture(), frames: (() => void)[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => frames.push(callback))
    cleanups.push(() => vi.unstubAllGlobals())
    const focusSpy = vi.spyOn(f.documents, 'focusActive')

    const body: { [key: string]: unknown } = { nodeType: 1, tagName: 'BODY', closest: () => null }
    body.ownerDocument = { body }
    const toolbarButton = { nodeType: 1, tagName: 'BUTTON', ownerDocument: { body }, closest: (selector: string) => selector === '.header-toolbar' ? {} : null }
    const explorerTree = { nodeType: 1, tagName: 'DIV', ownerDocument: { body }, closest: () => null }
    let activeElement: unknown = explorerTree
    vi.stubGlobal('document', { querySelector: () => null, body, get activeElement() { return activeElement } })

    // Cancel from Object Explorer (Ctrl+O): does not steal focus.
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [], errors: [] } })
    await f.commands.run('file.open')
    expect(focusSpy).not.toHaveBeenCalled()
    expect(frames).toEqual([])

    // Cancel from toolbar Open button where focus stayed on the button: returns focus to active query.
    activeElement = toolbarButton
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [], errors: [] } })
    await f.commands.run('file.open')
    expect(focusSpy).toHaveBeenCalledTimes(1)
    frames.shift()!()
    expect(focusSpy).toHaveBeenCalledTimes(2)

    // Cancel from toolbar Open button where disabling it during busy dropped focus to body: returns focus to active query.
    focusSpy.mockClear()
    activeElement = toolbarButton
    f.api.openSqlFiles.mockImplementationOnce(async () => {
      activeElement = body
      return { ok: true, value: { files: [], errors: [] } }
    })
    await f.commands.run('file.open')
    expect(focusSpy).toHaveBeenCalledTimes(1)
    frames.shift()!()
    expect(focusSpy).toHaveBeenCalledTimes(2)

    // Cancel from toolbar Open button if focus moved elsewhere (e.g. user clicked Object Explorer while open): does not steal focus.
    focusSpy.mockClear()
    activeElement = toolbarButton
    f.api.openSqlFiles.mockImplementationOnce(async () => {
      activeElement = explorerTree
      return { ok: true, value: { files: [], errors: [] } }
    })
    await f.commands.run('file.open')
    expect(focusSpy).not.toHaveBeenCalled()
    expect(frames).toEqual([])

    // Cancel from toolbar Open button when no query is open: does not call focusActive.
    focusSpy.mockClear()
    await f.documents.close(f.documents.active!.id)
    activeElement = toolbarButton
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [], errors: [] } })
    await f.commands.run('file.open')
    expect(focusSpy).not.toHaveBeenCalled()
  })

  it('focuses the opened file for File › Recent Files and Open Recent File… from the palette', async () => {
    const recentFiles: RecentFile[] = [
      { id: 'r1', name: 'recent-a.sql', path: 'C:/recent-a.sql' },
      { id: 'r2', name: 'recent-b.sql', path: 'C:/recent-b.sql' }
    ]
    let picked: { id: string } | undefined = { id: 'r2' }
    const f = fixture({ recentFiles, pickRecent: async () => picked }), frames: (() => void)[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => frames.push(callback))
    cleanups.push(() => vi.unstubAllGlobals())
    const focused: (string | undefined)[] = []
    vi.spyOn(f.documents, 'focusActive').mockImplementation(() => { focused.push(f.documents.active?.name) })

    // Menu item with explicit recentFile id.
    f.api.openRecentFile.mockResolvedValueOnce({ ok: true, value: { files: [openedFile('r1-doc', 'C:/recent-a.sql')], errors: [] } })
    await f.commands.run('file.openRecent', { recentFile: 'r1' })
    expect(focused).toEqual(['recent-a.sql'])
    frames.shift()!()
    expect(focused).toEqual(['recent-a.sql', 'recent-a.sql'])

    // Palette pick opens and focuses the picked file.
    focused.length = 0
    f.api.openRecentFile.mockResolvedValueOnce({ ok: true, value: { files: [openedFile('r2-doc', 'C:/recent-b.sql')], errors: [] } })
    await f.commands.run('file.openRecent')
    expect(focused).toEqual(['recent-b.sql'])
    frames.shift()!()
    expect(focused).toEqual(['recent-b.sql', 'recent-b.sql'])

    // Palette dismissed (Escape): does not call openRecentFile or focusActive.
    focused.length = 0
    picked = undefined
    await f.commands.run('file.openRecent')
    expect(focused).toEqual([])
    expect(frames).toEqual([])

    // Failed openRecent does not steal focus.
    f.api.openRecentFile.mockResolvedValueOnce({ ok: true, value: { files: [], errors: ['Missing file.'] } })
    await f.commands.run('file.openRecent', { recentFile: 'r1' })
    expect(focused).toEqual([])
    expect(frames).toEqual([])
  })

  it('ignores stale args.state.activeWorkspace when workspace switches to SSIS, reports adopt/partial failures accurately, and avoids raising a popout on main toolbar Cancel', async () => {
    let switchWorkspace!: () => void
    const recentFiles: RecentFile[] = [{ id: 'r1', name: 'recent.sql', path: 'C:/recent.sql' }]
    const f = fixture({ onSsisLaunchFiles: async () => { switchWorkspace() }, recentFiles })
    switchWorkspace = () => { f.explorer.workspace = 'ssis'; throw new Error('Corrupt solution.') }
    const frames: (() => void)[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => frames.push(callback))
    cleanups.push(() => vi.unstubAllGlobals())
    const focusSpy = vi.spyOn(f.documents, 'focusActive')

    // Menu args stamped activeWorkspace: 'sql' before opening; SSIS switch must still suppress SQL focus.
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [openedFile('stale-1', 'C:/stale1.sql')], errors: [], ssisFiles: [{ token: 's1', kind: 'solution', name: 'Bad.sln' }] } })
    await f.commands.run('file.open', { state: { activeWorkspace: 'sql' } })
    expect(focusSpy).not.toHaveBeenCalled()
    expect(frames).toEqual([])

    f.explorer.workspace = 'sql'
    f.api.openRecentFile.mockResolvedValueOnce({ ok: true, value: { files: [openedFile('stale-2', 'C:/stale2.sql')], errors: [], ssisFiles: [{ token: 's2', kind: 'solution', name: 'Bad2.sln' }] } })
    await f.commands.run('file.openRecent', { recentFile: 'r1', state: { activeWorkspace: 'sql' } })
    expect(focusSpy).not.toHaveBeenCalled()
    expect(frames).toEqual([])

    // adopt returns true for SQL files and false for SSIS-only or empty payloads.
    f.explorer.workspace = 'sql'
    switchWorkspace = () => { f.explorer.workspace = 'ssis' }
    expect(await f.files.adopt({ files: [openedFile('ad-1', 'C:/adopted.sql')], errors: [] })).toBe(true)
    expect(await f.files.adopt({ files: [], errors: [], ssisFiles: [{ token: 's3', kind: 'solution', name: 'Drop.sln' }] })).toBe(false)
    expect(await f.files.adopt({ files: [], errors: [] })).toBe(false)

    // Partial failure where a second file fails during create still reports true because the first file opened.
    f.explorer.workspace = 'sql'
    const origCreate = f.documents.create.bind(f.documents)
    let creates = 0
    vi.spyOn(f.documents, 'create').mockImplementation((...args) => {
      creates++
      if (creates === 2) throw new Error('Second file failed.')
      return origCreate(...args)
    })
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [openedFile('p1', 'C:/p1.sql'), openedFile('p2', 'C:/p2.sql')], errors: [] } })
    expect(await f.files.open()).toBe(true)
    expect(f.documents.active?.file?.id).toBe('p1')
    expect(f.api.releaseSqlFile).toHaveBeenCalledWith('p2')

    // Cancel from main window's toolbar button must not raise a popped-out active document.
    focusSpy.mockClear()
    const body: { [key: string]: unknown } = { nodeType: 1, tagName: 'BODY', closest: () => null }
    body.ownerDocument = { body }
    const toolbarButton = { nodeType: 1, tagName: 'BUTTON', ownerDocument: { body }, closest: (selector: string) => selector === '.header-toolbar' ? {} : null }
    vi.stubGlobal('document', { querySelector: () => null, body, activeElement: toolbarButton })
    const poppedId = f.documents.active!.id
    f.groups.groups = [{ id: 'pop-1:1', windowId: 'pop-1', active: poppedId, documents: [poppedId] }]
    const popCommands = new CommandService({ state: () => contextRecord('win32', { activeWorkspace: 'sql' }) })
    const popSub = filesContribution({
      files: f.files,
      commands: popCommands,
      documents: f.documents,
      context: { get: () => contextRecord('win32', { activeWorkspace: 'sql' }) },
      connections: { get: () => undefined, live: () => [] },
      explorer: { queryTarget: () => undefined, target: () => undefined },
      editorGroups: { getSnapshot: () => f.groups, windowOf: id => id === poppedId ? 'pop-1' : undefined }
    }, { writeClipboardText: async () => ({ ok: true, value: undefined }), revealSqlFile: async () => ({ ok: true, value: undefined }) })
    cleanups.push(() => { popSub.dispose(); popCommands.dispose() })
    f.api.openSqlFiles.mockResolvedValueOnce({ ok: true, value: { files: [], errors: [] } })
    await popCommands.run('file.open')
    expect(focusSpy).not.toHaveBeenCalled()
  })
})
