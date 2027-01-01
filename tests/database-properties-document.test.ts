import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { noScriptNotice } from '../src/shared/actions/database'
import type { ActionDescribeResult, ActionExecuteResult, ActionRequest, ActionScriptResult } from '../src/shared/actions/schema'
import type { Platform } from '../src/shared/commands/keybindings'
import type { ApiResult } from '../src/shared/contracts'
import type { ObjectRef } from '../src/shared/explorer/refs'
import { GeneralSection } from '../src/renderer/src/properties/DatabaseProperties'
import type { KeyDownEvent } from '../src/renderer/src/core/keybindings'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { setOption } from '../src/renderer/src/dialogs/database-properties'
import { selectSection, setScriptOpen } from '../src/renderer/src/kit/document-frame'
import type { ExplorerMenuNode } from '../src/renderer/src/menus/targets'
import DatabaseProperties from '../src/renderer/src/properties/DatabaseProperties'
import { previewDelayMs, propertiesMessages } from '../src/renderer/src/properties/DatabasePropertiesService'
import { databaseStatusPill, shownModel } from '../src/renderer/src/properties/fields'
import type { ConnectionService } from '../src/renderer/src/services/connections'
import { databaseModel } from './fixtures/database-properties'
import { deferred } from './fixtures/documents'
import { expectStopped } from './fixtures/stopped'
import { connectionInfo, connectionOptions, explorerAnswer, manualTimers, queryOutput, readyBackend, workbenchFixture } from './fixtures/workbench'

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

const appData: ObjectRef = { kind: 'database', name: 'AppData' }
const node = (object: ObjectRef = appData, connectionId = 'c1', id = 12): ExplorerMenuNode => ({ id, connectionId, ref: { type: 'object', object }, kind: 'database', label: object.name ?? '', lost: false })
const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
const done: ApiResult<ActionExecuteResult> = { ok: true, value: { steps: [{ status: 'done', title: 'Set the options' }], messages: [], elapsedMs: 1 } }
const inUse = { code: 'IN_USE', message: 'Other connections use the database.', retryable: true } as const
/** Connects `id` to `server`, as the Connect dialog does (a new connection, even to a server connected before). */
const connectionsAdd = (connections: ConnectionService, id: string, server: string) => connections.add({ ...connectionInfo(id), server }, connectionOptions)

/** A workbench whose describe answers Database Properties' model, on manual timers so the Script preview's delay is the test's. */
function opened(model = databaseModel(), canonical = false) {
  const clock = manualTimers()
  const fixture = workbenchFixture({ timers: clock.timers })
  cleanups.push(() => fixture.dispose())
  const connectionId = canonical ? crypto.randomUUID() : 'c1', targetId = crypto.randomUUID()
  if (canonical) {
    fixture.api.push(readyBackend())
    const attempt = fixture.connections.beginConnect(connectionOptions, 1, targetId)!
    fixture.connections.accept(connectionInfo(connectionId), connectionOptions, targetId, { principal: { provider: 'sqlserver', authentication: 'sql', id: 'sid:reader' } }, attempt)
  } else fixture.connect(connectionInfo(connectionId))
  fixture.api.describeObject.mockImplementation(async params => ({ ok: true, value: (params.dialog === 'databaseProperties' ? { databaseProperties: { ...model, general: { ...model.general, name: params.target.name ?? '' } }, elapsedMs: 1 } : { elapsedMs: 1 }) as ActionDescribeResult }))
  fixture.api.scriptObjectAction.mockImplementation(async params => ({ ok: true, value: { text: `ALTER DATABASE -- ${JSON.stringify(params.action === 'properties' ? params.changes : {})}`, database: 'master', warnings: [] } as ActionScriptResult }))
  const listing = vi.spyOn(fixture.explorer, 'listingFolderOf').mockReturnValue(3)
  const refresh = vi.spyOn(fixture.explorer, 'refresh').mockImplementation(() => {})
  // After Apply, the listing folder changes in place (not deep), as Rename, Delete and the Table Designer do.
  const reconcile = vi.spyOn(fixture.explorer, 'reconcile').mockImplementation(() => {})
  const { properties, documents } = fixture
  const id = properties.open(node(appData, connectionId))
  const state = () => properties.get(id)!
  const draft = () => state().draft!
  const edit = (key: string, value: string) => properties.updateDraft(id, setOption(draft(), key, value))
  const executes = () => fixture.api.executeObjectAction.mock.calls.map(([request]) => request as ActionRequest)
  const scripts = () => fixture.api.scriptObjectAction.mock.calls.map(([request]) => request as ActionRequest)
  return { ...fixture, properties, documents, id, state, draft, edit, executes, scripts, clock, listing, refresh, reconcile, connectionId, targetId }
}

describe('Database Properties as a document', () => {
  it('blocks Apply as teardown begins, preserving the exact attached handle and dirty draft until disconnect completes', async () => {
    const f = opened(undefined, true)
    await settled()
    f.edit('recoveryModel', 'SIMPLE')
    const draft = f.draft()
    expect(f.properties.canApply(f.id)).toBe(true)
    const operation = f.connectionTargets.beginDisconnect(f.targetId, crypto.randomUUID())!
    expect(f.properties.canApply(f.id)).toBe(false)
    expect(f.properties.context.getSnapshot().byDocument[f.id].applicable).toBe(false)
    await f.properties.apply(f.id)
    expect(f.api.executeObjectAction).not.toHaveBeenCalled()
    expect(f.documents.get(f.id)).toMatchObject({ connectionId: f.connectionId, targetId: f.targetId, dirty: true })
    expect(f.draft()).toBe(draft)
    f.connectionTargets.failDisconnect(operation)
    expect(f.properties.canApply(f.id)).toBe(true)
    expect(f.properties.context.getSnapshot().byDocument[f.id].applicable).toBe(true)
  })
  it('keeps the draft through a completed disconnect, and Refresh and Apply return on exact reattachment to its own target', async () => {
    const f = opened(undefined, true)
    await settled()
    f.edit('recoveryModel', 'SIMPLE')
    const draft = f.draft()
    const operation = f.connectionTargets.beginDisconnect(f.targetId, crypto.randomUUID())!
    f.connectionTargets.completeDisconnect(operation)
    f.targets.detached(f.targetId, { id: f.connectionId, generation: 1 })
    expect(f.properties.canRefresh(f.id)).toBe(false)
    expect(f.properties.canApply(f.id)).toBe(false)
    const next = crypto.randomUUID(), attempt = f.connections.beginConnect(connectionOptions, 1, f.targetId)!
    expect(f.connections.accept(connectionInfo(next), connectionOptions, f.targetId, { principal: { provider: 'sqlserver', authentication: 'sql', id: 'sid:reader' } }, attempt).status).toBe('accepted')
    f.targets.attachTarget(f.targetId, next, true)
    expect(f.documents.get(f.id)).toMatchObject({ connectionId: next, targetId: f.targetId, dirty: true })
    expect(f.draft()).toBe(draft)
    expect(f.properties.canApply(f.id)).toBe(true)
    f.edit('recoveryModel', 'FULL')
    await settled()
    expect(f.properties.canRefresh(f.id)).toBe(true)
  })
  it('opens a clean tab at once, reads the database, and brings an open one forward rather than opening it twice', async () => {
    const { properties, documents, id, state, api } = opened()
    expect(documents.active).toMatchObject({ id, kind: 'databaseProperties', name: 'Database Properties - AppData', dirty: false, connectionId: 'c1', database: 'AppData' })
    expect(state()).toMatchObject({ phase: 'loading', label: 'AppData', server: 'c1.example', frame: { section: 'general', scriptOpen: false } })
    await settled()
    expect(api.describeObject.mock.calls).toEqual([[expect.objectContaining({ connectionId: 'c1', dialog: 'databaseProperties', target: appData })]])
    expect(state()).toMatchObject({ phase: 'ready', changed: false, model: { general: { name: 'AppData' } }, draft: { owner: 'sa', options: { recoveryModel: 'FULL' } } })
    expect(properties.canEdit(id)).toBe(true)
    // Properties again on AppData: the same tab comes forward and nothing is read again.
    documents.newQuery()
    expect(properties.open(node())).toBe(id)
    expect(documents.getSnapshot().activeId).toBe(id)
    expect(api.describeObject).toHaveBeenCalledTimes(1)
    // Another database is another document.
    const other = properties.open(node({ kind: 'database', name: 'Sales' }, 'c1', 13))
    expect(other).not.toBe(id)
    expect(documents.getSnapshot().documents.filter(document => document.kind === 'databaseProperties')).toHaveLength(2)
  })
  it('is dirty while the draft differs from the database, and Discard Changes puts it back', async () => {
    const { properties, documents, id, state, edit } = opened()
    await settled()
    const revision = documents.revision(id)
    edit('recoveryModel', 'SIMPLE')
    expect(state()).toMatchObject({ changed: true })
    expect(documents.get(id)?.dirty).toBe(true)
    expect(documents.revision(id)).toBe(revision + 1)
    // Refresh would lose the change, so it waits for Apply or Discard.
    expect(properties.canRefresh(id)).toBe(false)
    expect(properties.canApply(id)).toBe(true)
    edit('recoveryModel', 'FULL')
    expect(documents.get(id)?.dirty).toBe(false)
    edit('autoClose', 'true')
    properties.updateDraft(id, { owner: 'AppUser' })
    properties.discard(id)
    expect(state()).toMatchObject({ changed: false, draft: { owner: 'sa', options: { autoClose: 'false' } } })
    expect(documents.get(id)?.dirty).toBe(false)
    expect(properties.canRefresh(id)).toBe(true)
  })
  it('applies only what changed, stays open, reloads Databases and reads the database again', async () => {
    const { properties, documents, id, state, edit, executes, api, refresh, reconcile } = opened()
    await settled()
    // Nothing changed: Apply sends nothing and succeeds.
    expect(await properties.apply(id)).toBe(true)
    expect(api.executeObjectAction).not.toHaveBeenCalled()
    edit('recoveryModel', 'SIMPLE')
    edit('autoClose', 'true')
    const applied = properties.apply(id)
    expect(state().phase).toBe('applying')
    expect(await applied).toBe(true)
    expect(executes()).toEqual([{ action: 'properties', target: appData, closeConnections: false, changes: { options: { recoveryModel: 'SIMPLE', autoClose: 'true' } }, connectionId: 'c1', requestId: expect.any(String) }])
    expect(reconcile.mock.calls).toEqual([[2]])
    expect(refresh).not.toHaveBeenCalled()
    expect(api.describeObject).toHaveBeenCalledTimes(2)
    expect(state()).toMatchObject({ phase: 'ready', changed: false, notice: propertiesMessages.applied, steps: [{ status: 'done' }] })
    expect(documents.get(id)).toMatchObject({ dirty: false })
    expect(documents.getSnapshot().documents.some(document => document.id === id)).toBe(true)
  })
  it('rechecks idle sessions after a confirmed exclusive change', async () => {
    const { properties, id, edit, api, documents, queries, connectionId } = opened()
    await settled()
    const tab = documents.create('Active.sql', 'SELECT 1', 'AppData', connectionId)
    api.execute.mockResolvedValueOnce({ ok: true, value: { ...queryOutput, database: 'AppData', spid: 60 } })
    await queries.execute(tab.id)
    expect(queries.getSnapshot()[tab.id]?.session?.spid).toBe(60)
    edit('restrictAccess', 'SINGLE_USER')
    api.confirmOpenConnections.mockResolvedValueOnce({ ok: true, value: true })
    expect(await properties.apply(id)).toBe(true)
    await vi.waitFor(() => expect(queries.getSnapshot()[tab.id]?.session).toBeUndefined())
    expect(documents.get(tab.id)?.sessionNotice).toBe('lost')
  })
  it('asks Open Connections before an exclusive change: No and a failed prompt send nothing, Yes closes the connections', async () => {
    const { properties, id, state, edit, executes, api } = opened()
    await settled()
    edit('restrictAccess', 'SINGLE_USER')
    expect(await properties.apply(id)).toBe(false)
    expect(api.confirmOpenConnections).toHaveBeenCalledTimes(1)
    expect(executes()).toEqual([])
    expect(state()).toMatchObject({ phase: 'ready', changed: true })
    api.confirmOpenConnections.mockRejectedValueOnce(new Error('The window closed.'))
    expect(await properties.apply(id)).toBe(false)
    expect(executes()).toEqual([])
    api.confirmOpenConnections.mockResolvedValueOnce({ ok: true, value: true })
    expect(await properties.apply(id)).toBe(true)
    expect(executes()).toEqual([expect.objectContaining({ closeConnections: true, changes: { options: { restrictAccess: 'SINGLE_USER' } } })])
  })
  it('asks at once when connections joined after it counted none (IN_USE before anything ran), as SSMS counts them at OK', async () => {
    const { properties, id, edit, executes, api } = opened(databaseModel({ sessions: 0 }))
    await settled()
    edit('restrictAccess', 'SINGLE_USER')
    api.executeObjectAction.mockResolvedValueOnce({ ok: true, value: { steps: [], messages: [], elapsedMs: 1, error: inUse } })
    api.confirmOpenConnections.mockResolvedValueOnce({ ok: true, value: true })
    expect(await properties.apply(id)).toBe(true)
    expect(api.confirmOpenConnections).toHaveBeenCalledTimes(1)
    expect(executes().map(request => request.action === 'properties' && request.closeConnections)).toEqual([false, true])
  })
  it('refuses a change it cannot apply, says why, and marks the section that holds it', async () => {
    const { properties, id, state, edit, api } = opened()
    await settled()
    edit('readOnly', 'true')
    properties.updateDraft(id, { owner: 'AppUser' })
    expect(properties.errors(id).has('owner')).toBe(true)
    expect(await properties.apply(id)).toBe(false)
    expect(api.executeObjectAction).not.toHaveBeenCalled()
    expect(state().error).toMatchObject({ code: 'NOT_SUPPORTED', message: expect.stringContaining('Owner cannot change in the same Apply') })
  })
  it('Stop cancels the running Apply in SQL Server and says so; a lost server leaves the outcome unknown until a Refresh', async () => {
    const fixture = opened(), { properties, id, state, edit, api, connections, commands } = fixture
    await settled()
    edit('autoClose', 'true')
    const execute = deferred<ApiResult<ActionExecuteResult>>()
    api.executeObjectAction.mockReturnValueOnce(execute.promise)
    const applied = properties.apply(id)
    await vi.waitFor(() => expect(state().phase).toBe('applying'))
    expect(commands.isEnabled('databaseProperties.stop', { tabId: id })).toBe(true)
    expect(commands.isEnabled('databaseProperties.apply', { tabId: id })).toBe(false)
    expect(properties.canClose(id)).toBe(propertiesMessages.applying)
    const requestId = (api.executeObjectAction.mock.calls[0][0] as ActionRequest).requestId
    properties.stop(id)
    expect(api.cancelObjectActions.mock.calls.at(-1)).toEqual([[requestId]])
    execute.resolve({ ok: true, value: { steps: [{ status: 'cancelled', title: 'Set the options' }], messages: [], elapsedMs: 1, error: { code: 'CANCELLED', message: 'Stopped.', retryable: true } } })
    expect(await applied).toBe(false)
    expect(state()).toMatchObject({ phase: 'ready', error: { code: 'CANCELLED' }, stale: false, changed: true })
    expectStopped(renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(DatabaseProperties, { documentId: id }) })), 'Stopped.')
    // The server goes while the next Apply runs: whether it ran is unknown, so fields lock until the database is read again.
    const second = deferred<ApiResult<ActionExecuteResult>>()
    api.executeObjectAction.mockReturnValueOnce(second.promise)
    const again = properties.apply(id)
    await vi.waitFor(() => expect(state().phase).toBe('applying'))
    connections.remove('c1')
    expect(state()).toMatchObject({ phase: 'ready', stale: true, error: { code: 'CONNECTION_LOST', message: propertiesMessages.connectionLost } })
    second.resolve(done)
    expect(await again).toBe(false)
    expect(properties.canEdit(id)).toBe(false)
    expect(properties.canApply(id)).toBe(false)
    expect(properties.canRefresh(id)).toBe(false)
    properties.discard(id)
    expect(properties.canRefresh(id)).toBe(false)
  })
  it('previews the script only while the drawer is open, once per pause in typing, and delivers what it shows', async () => {
    const { properties, id, state, edit, scripts, clock, api, documents } = opened()
    await settled()
    edit('autoClose', 'true')
    clock.advance(previewDelayMs)
    expect(scripts()).toEqual([])
    // Opening the drawer asks at once; nothing changed yet would say so without a request.
    properties.setFrame(id, setScriptOpen(state().frame, true))
    clock.advance(0)
    await settled()
    expect(scripts()).toEqual([expect.objectContaining({ action: 'properties', changes: { options: { autoClose: 'true' } } })])
    expect(state().script).toEqual({ state: 'ready', text: 'ALTER DATABASE -- {"options":{"autoClose":"true"}}' })
    // Typing: one request after the pause, not one a key.
    edit('autoShrink', 'true')
    edit('recoveryModel', 'SIMPLE')
    clock.advance(previewDelayMs - 1)
    expect(scripts()).toHaveLength(1)
    clock.advance(1)
    await settled()
    expect(scripts()).toHaveLength(2)
    expect(scripts()[1]).toMatchObject({ changes: { options: { autoClose: 'true', autoShrink: 'true', recoveryModel: 'SIMPLE' } } })
    // The preview is current, so delivering sends nothing new.
    await properties.deliver(id, 'clipboard')
    expect(api.writeClipboardText).toHaveBeenCalledWith(state().script.state === 'ready' ? (state().script as { text: string }).text : '')
    expect(state().scriptNotice).toBe('Script copied to the clipboard.')
    expect(scripts()).toHaveLength(2)
    // An edit the preview has not caught up with yet is scripted again before it is delivered.
    edit('autoShrink', 'false')
    await properties.deliver(id, 'newQuery')
    expect(scripts()).toHaveLength(3)
    expect(documents.active).toMatchObject({ connectionId: 'c1', database: 'master' })
    expect(documents.active?.kind).toBeUndefined()
    // No changes, and a change it cannot apply, say so without asking the backend.
    documents.activate(id)
    properties.discard(id)
    clock.advance(previewDelayMs)
    await settled()
    expect(state().script).toEqual({ state: 'idle', message: noScriptNotice })
    edit('readOnly', 'true')
    properties.updateDraft(id, { owner: 'AppUser' })
    clock.advance(previewDelayMs)
    await settled()
    expect(state().script).toMatchObject({ state: 'idle', message: expect.stringContaining('Owner cannot change') })
    expect(scripts()).toHaveLength(3)
  })
  it('drops a preview that an edit overtook, and cancels it in the backend', async () => {
    const { properties, id, state, edit, clock, api } = opened()
    await settled()
    properties.setFrame(id, setScriptOpen(state().frame, true))
    const slow = deferred<ApiResult<ActionScriptResult>>()
    api.scriptObjectAction.mockReturnValueOnce(slow.promise)
    edit('autoClose', 'true')
    clock.advance(previewDelayMs)
    expect(state().script).toEqual({ state: 'loading' })
    const first = (api.scriptObjectAction.mock.calls[0][0] as ActionRequest).requestId
    edit('autoShrink', 'true')
    clock.advance(previewDelayMs)
    expect(api.cancelObjectActions.mock.calls.at(-1)).toEqual([[first]])
    await settled()
    slow.resolve({ ok: true, value: { text: 'stale', database: 'master', warnings: [] } })
    await settled()
    expect(state().script).toMatchObject({ state: 'ready', text: expect.stringContaining('autoShrink') })
  })
  it('keeps its section, collapsed sections and drawer while other tabs are active', async () => {
    const { properties, documents, id, state } = opened()
    await settled()
    properties.setFrame(id, setScriptOpen(selectSection(state().frame, [{ id: 'general' }, { id: 'files' }, { id: 'filegroups' }, { id: 'options' }], 'options'), true))
    documents.newQuery()
    documents.activate(id)
    expect(state().frame).toMatchObject({ section: 'options', scriptOpen: true })
  })
  it('applies on File › Save and from the close prompt\'s Save, and closes only once nothing runs', async () => {
    const { id, edit, executes, commands, api, documents, state } = opened()
    await settled()
    edit('autoClose', 'true')
    await commands.execute('file.save', undefined, 'keybinding')
    expect(executes()).toHaveLength(1)
    await settled()
    expect(state()).toMatchObject({ changed: false, notice: propertiesMessages.applied })
    edit('autoShrink', 'true')
    api.confirmClose.mockResolvedValueOnce({ ok: true, value: 'save' })
    await commands.execute('file.close', { tabId: id }, 'toolbar')
    expect(executes()).toHaveLength(2)
    expect(documents.get(id)).toBeUndefined()
  })
  it('cancels what it has in flight when its tab closes', async () => {
    const { properties, id, api, documents, commands } = opened()
    const describe = deferred<ApiResult<ActionDescribeResult>>()
    api.describeObject.mockReturnValueOnce(describe.promise)
    properties.open(node({ kind: 'database', name: 'Slow' }, 'c1', 14))
    const slow = documents.getSnapshot().activeId
    const requestId = api.describeObject.mock.calls.at(-1)![0].requestId
    await commands.execute('file.close', { tabId: slow }, 'toolbar')
    expect(api.cancelObjectActions.mock.calls.at(-1)).toEqual([[requestId]])
    expect(properties.get(slow)).toBeUndefined()
    expect(properties.get(id)).toBeDefined()
  })
  it('offers its verbs through the catalogue: Apply needs changes, Refresh needs none, and both need the server', async () => {
    const { id, edit, commands, connections } = opened()
    await settled()
    expect(['databaseProperties.apply', 'databaseProperties.discard', 'databaseProperties.refresh', 'databaseProperties.stop'].map(command => commands.isEnabled(command as never, { tabId: id }))).toEqual([false, false, true, false])
    edit('autoClose', 'true')
    expect(['databaseProperties.apply', 'databaseProperties.discard', 'databaseProperties.refresh'].map(command => commands.isEnabled(command as never, { tabId: id }))).toEqual([true, true, false])
    connections.remove('c1')
    expect(commands.isEnabled('databaseProperties.apply', { tabId: id })).toBe(false)
    expect(commands.isEnabled('databaseProperties.discard', { tabId: id })).toBe(true)
  })
  it('keeps Refresh disabled after a name-only reconnect without durable target evidence', async () => {
    const { id, commands, connections, targets, documents } = opened()
    await settled()
    connections.markLostBefore(2)
    connections.replace('c1', { ...connectionInfo('c2', 2), server: 'c1.example' }, connectionOptions)
    targets.retarget('c1', 'c2')
    expect(documents.get(id)?.connectionId).toBe('c1')
    expect(commands.isEnabled('databaseProperties.refresh', { tabId: id })).toBe(false)
  })
  it('keeps a dirty properties draft separate from a new connection with the same server name', async () => {
    const { id, properties, connections, documents, state, edit } = opened()
    await settled()
    edit('autoClose', 'true')
    const draft = state().draft
    connections.remove('c1')
    connectionsAdd(connections, 'c2', 'c1.example')
    const other = properties.open(node(appData, 'c2', 21))
    expect(other).not.toBe(id)
    expect(documents.get(id)?.connectionId).toBe('c1')
    expect(documents.get(id)?.dirty).toBe(true)
    expect(state().draft).toEqual(draft)
    expect(properties.canApply(id)).toBe(false)
  })
  it('preserves an unknown Apply outcome and its draft when another same-name connection opens', async () => {
    const { id, properties, connections, documents, api, state, edit } = opened()
    await settled()
    edit('autoClose', 'true')
    const execute = deferred<ApiResult<ActionExecuteResult>>()
    api.executeObjectAction.mockReturnValueOnce(execute.promise)
    const applied = properties.apply(id)
    await vi.waitFor(() => expect(state().phase).toBe('applying'))
    connections.remove('c1')
    execute.resolve(done)
    expect(await applied).toBe(false)
    const draft = state().draft
    connectionsAdd(connections, 'c2', 'c1.example')
    expect(properties.open(node(appData, 'c2', 22))).not.toBe(id)
    expect(state()).toMatchObject({ stale: true, changed: true, error: { message: propertiesMessages.connectionLost } })
    expect(state().draft).toEqual(draft)
    expect(documents.get(id)?.connectionId).toBe('c1')
  })
  it('applies only to the database it read, and keeps the way to read it again when another has taken its name', async () => {
    const { properties, id, state, edit, api, executes, scripts, commands } = opened(databaseModel({ general: { ...databaseModel().general, id: 7 } }))
    await settled()
    edit('autoClose', 'true')
    properties.setFrame(id, setScriptOpen(state().frame, true))
    const replaced = { code: 'NOT_FOUND', message: 'The database [AppData] is not the one these properties were read from: it was renamed, dropped or replaced since. Read its properties again.', retryable: true } as const
    api.executeObjectAction.mockResolvedValueOnce({ ok: true, value: { steps: [], messages: [], elapsedMs: 1, error: replaced } })
    expect(await properties.apply(id)).toBe(false)
    const identity = { id: 7, created: '2026-01-02T03:04:05.000' }
    expect(executes()).toEqual([expect.objectContaining({ identity })])
    expect(state()).toMatchObject({ phase: 'ready', error: replaced })
    // Discard Changes keeps the message, as Refresh is still to come; Refresh reads whatever database has the name now.
    await commands.execute('databaseProperties.discard', { tabId: id }, 'toolbar')
    expect(state().error).toEqual(replaced)
    await commands.execute('databaseProperties.refresh', { tabId: id }, 'toolbar')
    await settled()
    expect(state().error).toBeUndefined()
    // The Script preview names it too.
    edit('autoShrink', 'true')
    await properties.deliver(id, 'clipboard')
    expect(scripts().at(-1)).toMatchObject({ identity })
  })
  it('makes Apply agree with what it shows: a row another edit greys goes back to what was read, so the document is clean', async () => {
    const { properties, id, state, edit, api, documents, commands } = opened(databaseModel({}, { autoCreateStatistics: 'false', autoCreateIncrementalStatistics: 'false' }))
    await settled()
    edit('autoCreateStatistics', 'true')
    edit('autoCreateIncrementalStatistics', 'true')
    expect(state()).toMatchObject({ changed: true })
    // Auto Create Statistics back to False greys incremental statistics, whose change Apply would never send.
    edit('autoCreateStatistics', 'false')
    expect(state()).toMatchObject({ changed: false, draft: { options: { autoCreateStatistics: 'false', autoCreateIncrementalStatistics: 'false' } } })
    expect(documents.get(id)?.dirty).toBe(false)
    expect(properties.canApply(id)).toBe(false)
    expect(properties.canRefresh(id)).toBe(true)
    // Closing asks nothing and fails nothing.
    await commands.execute('file.close', { tabId: id }, 'toolbar')
    expect(api.confirmClose).not.toHaveBeenCalled()
    expect(api.executeObjectAction).not.toHaveBeenCalled()
    expect(documents.get(id)).toBeUndefined()
  })
  it('does not hold up closing the window when a clean document\'s read completes meanwhile', async () => {
    const { properties, api, files, documents } = opened()
    await settled()
    const describe = deferred<ApiResult<ActionDescribeResult>>()
    api.describeObject.mockReturnValueOnce(describe.promise)
    properties.open(node({ kind: 'database', name: 'Sales' }, 'c1', 13))
    const hold = deferred<void>()
    const closing = files.closeWindow(() => hold.promise)
    await settled()
    describe.resolve({ ok: true, value: { databaseProperties: databaseModel({ general: { ...databaseModel().general, name: 'Sales' } }), elapsedMs: 1 } as ActionDescribeResult })
    await settled()
    hold.resolve()
    await closing
    expect(files.getSnapshot().error).toBe('')
    expect(api.closeWindow).toHaveBeenCalledTimes(1)
    expect(documents.getSnapshot().documents.some(document => document.kind === 'databaseProperties')).toBe(true)
  })
  it('keeps Object Explorer\'s Disconnect from cutting its Apply short, as for a running query', async () => {
    const { properties, id, state, edit, api, connections, commands, quickInput } = opened()
    await settled()
    connectionsAdd(connections, 'c2', 'c2.example')
    const server = (connectionId: string) => ({ target: { kind: 'explorer' as const, node: { ...node({ kind: 'server' }, connectionId, 1), kind: 'server' as const, label: 'server' } } })
    expect(commands.isEnabled('connection.disconnect', server('c1'))).toBe(true)
    edit('autoClose', 'true')
    const execute = deferred<ApiResult<ActionExecuteResult>>()
    api.executeObjectAction.mockReturnValueOnce(execute.promise)
    const applied = properties.apply(id)
    await vi.waitFor(() => expect(state().phase).toBe('applying'))
    expect(commands.isEnabled('connection.disconnect', server('c1'))).toBe(false)
    expect(commands.isEnabled('connection.disconnect', server('c2'))).toBe(true)
    await commands.execute('connection.disconnect', undefined, 'palette')
    expect(quickInput.getSnapshot().rows.map(row => [row.item.id, row.item.disabled, row.item.disabledHint])).toEqual([['c1', true, propertiesMessages.applying], ['c2', undefined, undefined]])
    quickInput.hide('cancel')
    execute.resolve(done)
    expect(await applied).toBe(true)
    expect(commands.isEnabled('connection.disconnect', server('c1'))).toBe(true)
  })
  it('names the way out of an unknown outcome that is enabled: Discard Changes while the draft has changes, then Refresh', async () => {
    const { properties, id, state, edit, api, commands } = opened()
    await settled()
    edit('autoClose', 'true')
    api.executeObjectAction.mockResolvedValueOnce({ ok: false, error: 'The backend stopped.', code: 'BACKEND_LOST' })
    expect(await properties.apply(id)).toBe(false)
    expect(state()).toMatchObject({ stale: true, changed: true, error: { message: propertiesMessages.backendLost } })
    // The message says Discard Changes, then Refresh: Discard Changes is what can run now, and Refresh only after it.
    expect(state().error?.message).toMatch(/Discard Changes, then Refresh/)
    expect(['databaseProperties.apply', 'databaseProperties.discard', 'databaseProperties.refresh'].map(command => commands.isEnabled(command as never, { tabId: id }))).toEqual([false, true, false])
    await commands.execute('databaseProperties.discard', { tabId: id }, 'toolbar')
    // The message stays, since the database still has to be read again, and Refresh can run now.
    expect(state()).toMatchObject({ stale: true, changed: false, error: { message: propertiesMessages.backendLost } })
    expect(commands.isEnabled('databaseProperties.refresh', { tabId: id })).toBe(true)
    await commands.execute('databaseProperties.refresh', { tabId: id }, 'toolbar')
    await settled()
    expect(state()).toMatchObject({ phase: 'ready', stale: false, changed: false })
    expect(state().error).toBeUndefined()
    expect(properties.canEdit(id)).toBe(true)
    // Stop without an answer and Apply while stale give the same advice.
    for (const message of [propertiesMessages.stopped, propertiesMessages.stale, propertiesMessages.connectionLost]) expect(message).toMatch(/Discard Changes(,| and) (then )?Refresh/)
  })
  it('says a lost server, not a stopped backend, when the server disconnects while it applies', async () => {
    const { properties, id, state, edit, api, connections } = opened()
    await settled()
    edit('autoClose', 'true')
    const execute = deferred<ApiResult<ActionExecuteResult>>()
    api.executeObjectAction.mockReturnValueOnce(execute.promise)
    const applied = properties.apply(id)
    await vi.waitFor(() => expect(state().phase).toBe('applying'))
    connections.remove('c1')
    expect(state().error).toMatchObject({ code: 'CONNECTION_LOST', message: propertiesMessages.connectionLost })
    expect(state().error?.message).not.toMatch(/backend/)
    execute.resolve(done)
    expect(await applied).toBe(false)
    // A server's request that answers CONNECTION_LOST says the same.
    const other = opened()
    await settled()
    other.edit('autoClose', 'true')
    other.api.executeObjectAction.mockResolvedValueOnce({ ok: false, error: 'Lost.', code: 'CONNECTION_LOST' })
    expect(await other.properties.apply(other.id)).toBe(false)
    expect(other.state().error?.message).toBe(propertiesMessages.connectionLost)
  })
  it('says the changes were applied when the read after Apply fails', async () => {
    const { properties, id, state, edit, api, commands } = opened()
    await settled()
    edit('autoClose', 'true')
    api.describeObject.mockResolvedValueOnce({ ok: false, error: 'Database is already open and can only have one user at a time.' })
    expect(await properties.apply(id)).toBe(true)
    expect(state()).toMatchObject({ phase: 'ready', stale: true, changed: false, error: { message: `${propertiesMessages.appliedUnread} Database is already open and can only have one user at a time.` } })
    expect(commands.isEnabled('databaseProperties.refresh', { tabId: id })).toBe(true)
    // A Refresh that fails says only that it failed.
    api.describeObject.mockResolvedValueOnce({ ok: false, error: 'Still busy.' })
    properties.refresh(id)
    await settled()
    expect(state().error?.message).toBe('Still busy.')
  })
  it('delivers the latest script when its debounced preview fires while the delivery waits for its own', async () => {
    const { properties, id, state, edit, clock, api, scripts } = opened()
    await settled()
    properties.setFrame(id, setScriptOpen(state().frame, true))
    clock.advance(0)
    await settled()
    expect(state().script).toMatchObject({ state: 'idle' })
    // An edit, then Copy before the preview's pause is over: the delivery scripts the edit itself, and the pending preview is not sent too.
    const own = deferred<ApiResult<ActionScriptResult>>()
    api.scriptObjectAction.mockReturnValueOnce(own.promise)
    edit('autoClose', 'true')
    clock.advance(100)
    const delivering = properties.deliver(id, 'clipboard')
    clock.advance(previewDelayMs)
    expect(scripts()).toHaveLength(1)
    expect(api.cancelObjectActions).not.toHaveBeenCalled()
    own.resolve({ ok: true, value: { text: 'ALTER DATABASE -- own', database: 'master', warnings: [] } })
    await delivering
    expect(api.writeClipboardText.mock.calls.at(-1)).toEqual(['ALTER DATABASE -- own'])
    expect(state().scriptNotice).toBe('Script copied to the clipboard.')
    // An edit while the delivery waits: that edit's preview replaces the delivery's request, and the delivery takes its script.
    const replaced = deferred<ApiResult<ActionScriptResult>>()
    api.scriptObjectAction.mockReturnValueOnce(replaced.promise)
    edit('autoShrink', 'true')
    const second = properties.deliver(id, 'clipboard')
    const first = (api.scriptObjectAction.mock.calls.at(-1)![0] as ActionRequest).requestId
    edit('recoveryModel', 'SIMPLE')
    clock.advance(previewDelayMs)
    expect(api.cancelObjectActions.mock.calls.at(-1)).toEqual([[first]])
    replaced.resolve({ ok: true, value: { text: 'stale', database: 'master', warnings: [] } })
    await second
    expect(api.writeClipboardText.mock.calls.at(-1)).toEqual([expect.stringContaining('"recoveryModel":"SIMPLE"')])
    expect(state().scriptNotice).toBe('Script copied to the clipboard.')
  })
  it('says why when a delivery gets no script, rather than doing nothing', async () => {
    const { properties, id, state, edit, api } = opened()
    await settled()
    properties.setFrame(id, setScriptOpen(state().frame, true))
    edit('autoClose', 'true')
    api.scriptObjectAction.mockResolvedValueOnce({ ok: false, error: 'The script could not be made.' })
    await properties.deliver(id, 'clipboard')
    expect(api.writeClipboardText).not.toHaveBeenCalled()
    expect(state().scriptNotice).toBe('The script could not be made.')
  })
  it('stays out of File › Save All, which would hold every file command while its Apply waits on locks', async () => {
    const { id, edit, executes, commands, files, documents } = opened()
    await settled()
    edit('autoClose', 'true')
    expect(documents.get(id)?.dirty).toBe(true)
    expect(commands.isEnabled('file.saveAll')).toBe(false)
    await files.saveAll()
    expect(executes()).toEqual([])
    expect(documents.getSnapshot().busy).toBe(false)
  })
  it('comes forward with its Stop when the close prompt\'s Save applies it from behind another tab', async () => {
    const { id, edit, commands, api, documents, state } = opened()
    await settled()
    edit('autoClose', 'true')
    const query = documents.newQuery()
    expect(documents.getSnapshot().activeId).toBe(query.id)
    const execute = deferred<ApiResult<ActionExecuteResult>>()
    api.executeObjectAction.mockReturnValueOnce(execute.promise)
    api.confirmClose.mockResolvedValueOnce({ ok: true, value: 'save' })
    const closing = commands.execute('file.closeAll', undefined, 'toolbar')
    await vi.waitFor(() => expect(state().phase).toBe('applying'))
    expect(documents.getSnapshot().activeId).toBe(id)
    expect(commands.isEnabled('databaseProperties.stop')).toBe(true)
    execute.resolve(done)
    await closing
    expect(documents.get(id)).toBeUndefined()
  })
  it('follows Take Offline and Bring Online: a clean document reads the database again, one with changes keeps them until it is back', async () => {
    const { properties, id, state, edit, api, dialogs, connections } = opened()
    await settled()
    const identity = { id: 7, created: '2026-01-02T03:04:05.678' }
    api.describeObject.mockImplementation(async params => ({ ok: true, value: (params.dialog === 'databaseProperties'
      ? { databaseProperties: databaseModel({ readOnlyReason: 'The database is offline.' }), elapsedMs: 1 }
      : { databaseState: { name: 'AppData', identity, state: params.dialog === 'takeOffline' ? 0 : 6, userAccess: 0, readOnly: false, standby: false, sessions: 0, withTransaction: 0, sessionList: [], sessionsTruncated: false, warnings: [] }, elapsedMs: 1 }) as ActionDescribeResult }))
    api.executeObjectAction.mockResolvedValue({ ok: true, value: { steps: [{ status: 'done', title: 'Take database offline' }], messages: [], elapsedMs: 1 } })
    // Taken offline through the dialog: the clean document reads the database again (now read-only, as its describe says).
    dialogs.open('takeOffline', node())
    await settled()
    await dialogs.ok()
    await settled()
    expect(dialogs.current?.phase).toBe('succeeded')
    expect(api.describeObject.mock.calls.filter(([params]) => params.dialog === 'databaseProperties')).toHaveLength(2)
    expect(state()).toMatchObject({ phase: 'ready', model: { readOnlyReason: 'The database is offline.' } })
    expect(state().offline).toBeUndefined()
    dialogs.close()
    // A document with changes keeps them, marked offline (its status reads Offline, as its banner says); other databases and
    // other servers are not touched.
    api.describeObject.mockImplementation(async params => ({ ok: true, value: { databaseProperties: { ...databaseModel(), general: { ...databaseModel().general, name: params.target.name ?? '' } }, elapsedMs: 1 } as ActionDescribeResult }))
    properties.refresh(id)
    await settled()
    edit('recoveryModel', 'SIMPLE')
    properties.databaseStateChanged('c1', 'AppData', true)
    expect(state()).toMatchObject({ changed: true, offline: true })
    expect(databaseStatusPill(shownModel(state().model!, state().offline))).toEqual({ tone: 'critical', label: 'Offline' })
    expect(databaseStatusPill(shownModel(state().model!, undefined))).toEqual({ tone: 'success', label: 'Normal' })
    expect(propertiesMessages.offline).toBe('The database was taken offline. Bring it online before you apply these changes, or discard them.')
    // Apply is not held back by the mark: the database can come online another way (a query, another tool), and Apply's
    // preflight refuses one that is still offline.
    expect(properties.canApply(id)).toBe(true)
    connectionsAdd(connections, 'c2', 'c2.example')
    properties.databaseStateChanged('c1', 'Sales', false)
    properties.databaseStateChanged('c2', 'AppData', false)
    expect(state().offline).toBe(true)
    // A server-name match without exact target identity cannot change this draft.
    connectionsAdd(connections, 'c3', 'c1.example')
    properties.databaseStateChanged('c3', 'AppData', false)
    expect(state()).toMatchObject({ changed: true, offline: true })
    expect(properties.canApply(id)).toBe(true)
    // Discard Changes reads nothing by itself; a Refresh then clears the mark too.
    properties.databaseStateChanged('c1', 'AppData', true)
    properties.discard(id)
    properties.refresh(id)
    await settled()
    expect(state().offline).toBeUndefined()
  })
  it('opens read-only for a database that cannot change, with nothing to apply', async () => {
    const { properties, id } = opened(databaseModel({ readOnlyReason: 'The database is a snapshot, so its properties cannot change.' }))
    await settled()
    expect(properties.canEdit(id)).toBe(false)
    properties.updateDraft(id, { owner: 'AppUser' })
    expect(properties.get(id)?.changed).toBe(false)
  })
  it('resolves the live database folder on apply when the stored listingFolder id is stale after reconnect', async () => {
    const { properties, explorer, id, edit, reconcile } = opened()
    await settled()
    const folderNode = vi.spyOn(explorer, 'folderNode').mockReturnValue(88)
    edit('autoClose', 'true')
    expect(await properties.apply(id)).toBe(true)
    expect(folderNode).toHaveBeenCalledWith('c1', { kind: 'server' }, 'databases')
    expect(reconcile.mock.calls).toEqual([[88]])
  })
})

describe('Object Explorer: Properties key', () => {
  const press = (platform: Platform): KeyDownEvent => ({
    key: 'i', code: 'KeyI', ctrlKey: platform !== 'darwin', metaKey: platform === 'darwin', altKey: false, shiftKey: false, repeat: false, isComposing: false, keyCode: 73, defaultPrevented: false,
    preventDefault: () => {}, stopPropagation: () => {}
  })
  async function explorerWith(platform: Platform) {
    const fixture = workbenchFixture({ platform })
    cleanups.push(fixture.dispose)
    fixture.api.explorerChildren.mockImplementation(async params => ({ ok: true, value: explorerAnswer(params) }))
    fixture.api.push(readyBackend())
    fixture.connections.add(connectionInfo('server-a'), connectionOptions)
    const find = async (label: string) => {
      let id: number | undefined
      await vi.waitFor(() => { id = fixture.explorer.getSnapshot().rows.nodes.find(row => row?.label === label)?.id; expect(id, label).toBeDefined() })
      return id!
    }
    fixture.explorer.expand(await find('Databases'))
    fixture.explorer.select(await find('AppData'))
    fixture.focused.panel = 'explorer'
    return fixture
  }
  it('opens Database Properties with Cmd+I on macOS while Object Explorer has focus, and a second press brings the same document forward', async () => {
    const { keybindings, documents, api, properties } = await explorerWith('darwin')
    keybindings.handleKeyDown(press('darwin'))
    await vi.waitFor(() => expect(documents.active?.kind).toBe('databaseProperties'))
    expect(api.describeObject.mock.calls[0][0]).toMatchObject({ dialog: 'databaseProperties', target: { kind: 'database', name: 'AppData' } })
    const id = documents.getSnapshot().activeId
    keybindings.handleKeyDown(press('darwin'))
    await settled()
    expect(api.describeObject).toHaveBeenCalledTimes(1)
    expect(documents.getSnapshot().activeId).toBe(id)
    expect(properties.get(id)?.label).toBe('AppData')
  })
  it.each(['win32', 'linux'] as const)('has no Properties key on %s, where Alt+Enter stays reserved', async platform => {
    const { keybindings, documents, api } = await explorerWith(platform)
    keybindings.handleKeyDown(press(platform))
    keybindings.handleKeyDown({ ...press(platform), key: 'i', ctrlKey: false, metaKey: true })
    expect(documents.getSnapshot().documents.some(document => document.kind === 'databaseProperties')).toBe(false)
    expect(api.describeObject).not.toHaveBeenCalled()
  })
})

describe('Database Properties General', () => {
  it('names and writes the creation date as Peek does', () => {
    expect(renderToStaticMarkup(createElement(GeneralSection, { model: databaseModel() })).replace(/<[^>]+>/g, '|')).toMatch(/\|Created\|+2026-01-02 03:04\|/)
  })
})
