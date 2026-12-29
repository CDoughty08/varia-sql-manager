import { afterEach, describe, expect, it, vi } from 'vitest'
import { commandDescriptor, type CommandId } from '../src/shared/commands/catalog'
import { contextKeys, contextRecord } from '../src/shared/commands/context-keys'
import { compileWhen, evaluateWhen } from '../src/shared/commands/when'
import { menuCommandIds } from '../src/shared/commands/menus'
import { CommandService, type CommandSource } from '../src/renderer/src/core/commands'
import { computeContextKeys, ContextKeyService, focusFacts, type FocusElement } from '../src/renderer/src/core/contextkeys'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { noExplorerContext, type ExplorerContextState } from '../src/renderer/src/explorer/ExplorerService'
import { computeMenuState, MenuStatePublisher, type Timers } from '../src/renderer/src/core/menu-state'
import type { DocumentSnapshot } from '../src/renderer/src/services/documents'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'
import { deferred } from './fixtures/documents'

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()); vi.restoreAllMocks() })
function fixture(options: Parameters<typeof workbenchFixture>[0] = {}) {
  const value = workbenchFixture(options)
  cleanups.push(value.dispose)
  return value
}

describe('command execution', () => {
  it('offers Cancel Executing Query only until it is chosen, and says why while the query stops', async () => {
    const { api, commands, connections, context, documents, startQuery } = fixture()
    connections.add(connectionInfo('server-a'), connectionOptions)
    const tab = documents.create('first.sql', 'SELECT 1', 'master', 'server-a')
    const other = documents.create('second.sql', 'SELECT 1', 'master', 'server-a')
    documents.activate(tab.id)
    const running = startQuery(), here = { tabId: tab.id, state: { queryRunning: true } }
    expect([commands.isEnabled('query.cancel'), commands.unavailableReason('query.cancel')]).toEqual([true, undefined])
    // The menu bar reads its state again when a key changes.
    const changed = vi.fn(), stop = context.subscribe(changed)
    api.cancel.mockResolvedValueOnce({ ok: true, value: { cancelled: true } } as never)
    await commands.execute('query.cancel', undefined, 'menu')
    expect(changed).toHaveBeenCalled()
    stop()
    expect(context.get().queryCanceling).toBe(true)
    const reason = 'Canceling: waiting for the server to stop the query'
    for (const args of [undefined, here]) expect([commands.isEnabled('query.cancel', args), commands.unavailableReason('query.cancel', args)]).toEqual([false, reason])
    await commands.execute('query.cancel', undefined, 'keybinding')
    expect(commands.getSnapshot()).toEqual({ error: reason, kind: 'warning' })
    expect(api.cancel).toHaveBeenCalledOnce()
    // From another query, this one's own controls still mean this one, and the menu that one.
    documents.activate(other.id)
    expect([commands.isEnabled('query.cancel', here), commands.unavailableReason('query.cancel', here), commands.unavailableReason('query.cancel')]).toEqual([false, reason, undefined])
    expect(commands.getSnapshot().error).toBe(reason)
    await running.finish()
    expect(context.get().queryCanceling).toBe(false)
    // Nothing stops any more, so the notice is out of date.
    expect(commands.getSnapshot().error).toBe('')
  })

  it('runs nothing for a user that something waiting holds the target of (a query waiting at its cost prompt); the API still runs it', async () => {
    let holds = true
    const held = vi.fn(() => holds)
    const commands = new CommandService({ held }), run = vi.fn()
    commands.register('layout.reset', { run })
    expect(await commands.execute('layout.reset', { tabId: 't1' }, 'keybinding')).toBe(false)
    expect(await commands.execute('layout.reset', { tabId: 't1' }, 'palette')).toBe(false)
    expect(held).toHaveBeenCalledWith('layout.reset', { tabId: 't1' })
    expect(run).not.toHaveBeenCalled()
    expect(await commands.execute('layout.reset', { tabId: 't1' }, 'api')).toBe(true)
    holds = false
    expect(await commands.execute('layout.reset', { tabId: 't1' }, 'keybinding')).toBe(true)
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('runs enabled commands for every source and reports events in order', async () => {
    const commands = new CommandService(), seen: string[] = [], run = vi.fn()
    commands.register('layout.reset', { run: () => { seen.push('run'); run() } })
    commands.onWillExecute(event => seen.push(`will ${event.id} ${event.source}`))
    commands.onDidExecute(event => seen.push(`did ${event.id} ${event.source}`))
    for (const source of ['keybinding', 'menu', 'palette', 'toolbar', 'api'] as CommandSource[]) await expect(commands.execute('layout.reset', undefined, source)).resolves.toBe(true)
    expect(run).toHaveBeenCalledTimes(5)
    expect(seen.slice(0, 3)).toEqual(['will layout.reset keybinding', 'run', 'did layout.reset keybinding'])
  })
  it('refuses unknown ids and missing handlers, warning once per id', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const commands = new CommandService()
    await expect(commands.execute('nope' as CommandId, undefined, 'menu')).resolves.toBe(false)
    await expect(commands.execute('__proto__' as CommandId, undefined, 'menu')).resolves.toBe(false)
    await expect(commands.execute('file.new', undefined, 'menu')).resolves.toBe(false)
    await expect(commands.execute('file.new', undefined, 'menu')).resolves.toBe(false)
    expect(warn).toHaveBeenCalledTimes(3)
  })
  it('refuses user paths behind a modal, except for modal-safe commands and the API', async () => {
    let modal = true
    const commands = new CommandService({ modalOpen: () => modal }), ran: string[] = []
    for (const id of ['file.new', 'edit.undo', 'window.close'] as const) commands.register(id, { run: () => { ran.push(id) } })
    for (const source of ['keybinding', 'menu', 'palette', 'toolbar'] as CommandSource[]) await expect(commands.execute('file.new', undefined, source)).resolves.toBe(false)
    await expect(commands.execute('edit.undo', undefined, 'menu')).resolves.toBe(true)
    await expect(commands.execute('window.close', undefined, 'menu')).resolves.toBe(true)
    await expect(commands.execute('file.new', undefined, 'api')).resolves.toBe(true)
    modal = false
    await expect(commands.execute('file.new', undefined, 'keybinding')).resolves.toBe(true)
    expect(ran).toEqual(['edit.undo', 'window.close', 'file.new', 'file.new'])
  })
  it('checks the precondition and the handler\'s own condition with its arguments', async () => {
    const { commands, documents, files, startQuery, connections } = fixture()
    const save = vi.spyOn(files, 'save'), close = vi.spyOn(files, 'close')
    // No document is open, so Save is unavailable from every path, while run() still honours only the handler.
    await expect(commands.execute('file.save', undefined, 'menu')).resolves.toBe(false)
    expect(save).not.toHaveBeenCalled()
    connections.add(connectionInfo('server-a'), connectionOptions)
    const first = documents.create('first.sql', 'SELECT 1', 'master', 'server-a'), second = documents.create('second.sql', '', 'master')
    documents.activate(first.id)
    const running = startQuery()
    // The handler checks the tab its arguments name: one that is gone cannot close. A running query can (main asks to
    // cancel it first), but nothing can while the document lock is held.
    expect(commands.isEnabled('file.close')).toBe(true)
    expect(commands.isEnabled('file.close', { tabId: 'gone' })).toBe(false)
    await expect(commands.execute('file.close', { tabId: 'gone' }, 'toolbar')).resolves.toBe(false)
    expect(close).not.toHaveBeenCalled()
    const hold = deferred<void>(), task = documents.runTask(() => hold.promise)
    expect(commands.isEnabled('file.close', { tabId: first.id })).toBe(false)
    hold.resolve(); await task
    await running.finish()
    await expect(commands.execute('file.close', { tabId: second.id }, 'toolbar')).resolves.toBe(true)
    expect(close).toHaveBeenCalledWith(second.id)
  })
  it('says why a greyed command is unavailable, as a notice, when a key reaches it, and only then', async () => {
    const commands = new CommandService(), run = vi.fn()
    let reason: string | undefined = 'Rename is unavailable: the database must be online to be renamed.'
    commands.register('explorer.rename', { run, when: () => false, unavailable: () => reason })
    await expect(commands.execute('explorer.rename', undefined, 'keybinding')).resolves.toBe(false)
    expect(commands.getSnapshot()).toEqual({ error: reason, kind: 'warning' })
    expect(commands.unavailableReason('explorer.rename')).toBe(reason)
    commands.clearError()
    // A menu shows the item greyed and the palette its row with the reason (unavailableReason); the API path stays silent; a
    // command that cannot say why says nothing.
    for (const source of ['menu', 'toolbar', 'palette', 'api'] as const) await commands.execute('explorer.rename', undefined, source)
    expect(commands.getSnapshot().error).toBe('')
    reason = undefined
    await commands.execute('explorer.rename', undefined, 'keybinding')
    expect(commands.getSnapshot().error).toBe('')
    expect(run).not.toHaveBeenCalled()
  })
  it('connects a disconnected query first when Execute runs, but never infers identity from an obsolete unverified handle', async () => {
    const { commands, documents, connections, backend, events, api } = fixture()
    const requested: string[] = []
    events.subscribe(event => { if (event.type === 'query.connectRequested') requested.push(event.tabId) })
    const tab = documents.create('first.sql', 'SELECT 1', 'master')
    // Not until the backend is ready: the Connect dialog could not connect.
    expect(commands.isEnabled('query.execute')).toBe(false)
    backend.receive(readyBackend())
    expect(commands.isEnabled('query.execute')).toBe(true)
    await expect(commands.execute('query.execute', undefined, 'keybinding')).resolves.toBe(true)
    expect(requested).toEqual([tab.id])
    expect(api.execute).not.toHaveBeenCalled()
    // A connected query runs at once; one whose connection was lost waits for Reconnect; a value never executes.
    connections.add(connectionInfo('server-a'), connectionOptions)
    documents.update(tab.id, { connectionId: 'server-a' })
    await commands.execute('query.execute', undefined, 'keybinding')
    expect(api.execute).toHaveBeenCalledOnce()
    backend.receive({ status: 'restarting', generation: 1, retryInMs: 0 })
    backend.receive(readyBackend(2))
    expect(connections.get('server-a')?.lost).toBe(true)
    expect(commands.isEnabled('query.execute')).toBe(false)
    documents.openText({ name: 'doc1.xml', text: '<a/>', kind: 'xml' })
    expect(commands.isEnabled('query.execute')).toBe(false)
    expect(requested).toEqual([tab.id])
  })
  it.each(['restored', 'disconnected', 'backend-lost'] as const)('requests explicit reconnect for a %s target without executing SQL, and blocks changes in flight', async state => {
    const { commands, documents, connections, connectionTargets, targets, events, api } = fixture()
    const targetId = crypto.randomUUID(), handle = crypto.randomUUID(), requested: string[] = []
    const proof = { principal: { provider: 'sqlserver' as const, authentication: 'sql' as const, id: 'reader' } }
    api.push(readyBackend(1))
    const attempt = connections.beginConnect(connectionOptions, 1, targetId)!
    connections.accept({ ...connectionInfo(handle), targetId }, connectionOptions, targetId, proof, attempt)
    const tab = documents.create('remembered.sql', 'SELECT 1', 'Sales', handle)
    targets.rememberConnection(handle, targetId)
    events.subscribe(event => { if (event.type === 'query.connectRequested') requested.push(event.tabId) })
    if (state === 'backend-lost') {
      api.push({ status: 'restarting', generation: 1, retryInMs: 0 })
      api.push(readyBackend(2))
    } else {
      const operation = connectionTargets.beginDisconnect(targetId, crypto.randomUUID())!
      expect(commands.isEnabled('query.execute')).toBe(false)
      connectionTargets.completeDisconnect(operation)
      targets.detached(targetId, { id: handle, generation: 1 })
      if (state === 'restored') {
        const workspace = connectionTargets.exportWorkspace()
        connectionTargets.restore(workspace)
        documents.update(tab.id, { connectionId: undefined, attachWanted: false })
      }
    }
    expect(commands.isEnabled('query.execute')).toBe(true)
    expect(await commands.execute('query.execute', undefined, 'keybinding')).toBe(true)
    expect(requested).toEqual([tab.id])
    expect(api.execute).not.toHaveBeenCalled()
    expect(documents.get(tab.id)).toMatchObject({ targetId, database: 'Sales' })
    const generation = state === 'backend-lost' ? 2 : 1
    const pending = connectionTargets.beginConnect(targetId, generation, crypto.randomUUID())!
    expect(commands.isEnabled('query.execute')).toBe(false)
    expect(await commands.execute('query.execute', undefined, 'keybinding')).toBe(false)
    connectionTargets.failConnect(pending, 'credentials-required')
    const closing = deferred<void>(), busy = documents.runTask(() => closing.promise)
    expect(commands.isEnabled('query.execute')).toBe(false)
    closing.resolve()
    await busy
    expect(commands.isEnabled('query.execute')).toBe(true)
    expect(requested).toEqual([tab.id])
    expect(api.execute).not.toHaveBeenCalled()
  })
  it('turns a failing handler into the error banner and never rejects', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const commands = new CommandService({ modalOpen: () => { throw new Error('modal check') } })
    commands.register('layout.reset', { run: () => { throw new Error('x'.repeat(400)) } })
    commands.register('file.new', { run: async () => { throw new Error('No space left.') } })
    await expect(commands.execute('layout.reset', undefined, 'api')).resolves.toBe(false)
    expect([...commands.getSnapshot().error]).toHaveLength(300)
    expect(commands.getSnapshot().error.startsWith('Could not run “View: Reset Window Layout”: xxx')).toBe(true)
    await expect(commands.execute('file.new', undefined, 'api')).resolves.toBe(false)
    expect(commands.getSnapshot().error).toBe('Could not run “File: New Query”: No space left.')
    // The modal check itself throws: the command does not run and nothing rejects.
    await expect(commands.execute('file.new', undefined, 'menu')).resolves.toBe(false)
    commands.clearError()
    expect(commands.getSnapshot().error).toBe('')
    expect(error).toHaveBeenCalledTimes(3)
  })
  it('shows a warning in the banner as a warning, until an error or a dismissal replaces it', async () => {
    const commands = new CommandService()
    commands.register('file.new', { run: async () => { throw new Error('No space left.') } })
    commands.reportWarning('Scripted dbo.Orders with a warning.')
    expect(commands.getSnapshot()).toEqual({ error: 'Scripted dbo.Orders with a warning.', kind: 'warning' })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await commands.execute('file.new', undefined, 'api')
    expect(commands.getSnapshot()).toEqual({ error: 'Could not run “File: New Query”: No space left.' })
    commands.reportWarning('Again.')
    commands.clearError()
    expect(commands.getSnapshot()).toEqual({ error: '' })
  })
  it('treats a throwing condition as unavailable', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const commands = new CommandService()
    commands.register('file.new', { when: () => { throw new Error('broken') }, run: vi.fn() })
    expect(commands.isEnabled('file.new')).toBe(false)
    expect(error).toHaveBeenCalledOnce()
  })
  it('keeps run and canRun as the programmatic path', async () => {
    const commands = new CommandService({ state: () => contextRecord('win32', { documentBusy: true }) }), run = vi.fn()
    await expect(commands.run('file.new')).rejects.toThrow('Unknown command: file.new')
    commands.register('file.new', { when: context => context?.tabId !== 'blocked', run })
    expect(() => commands.register('file.new', { run })).toThrow('Command already registered: file.new')
    expect(commands.canRun('file.new')).toBe(true)
    expect(commands.canRun('file.new', { tabId: 'blocked' })).toBe(false)
    // The precondition (!documentBusy) is false, but run() only asks the handler.
    expect(commands.isEnabled('file.new')).toBe(false)
    await commands.run('file.new')
    await commands.run('file.new', { tabId: 'blocked' })
    expect(run).toHaveBeenCalledTimes(1)
  })
  it('reports toggled state and handler changes', () => {
    let wrap = false
    const commands = new CommandService({ state: () => contextRecord('linux', { editorWordWrap: wrap }) }), changed = vi.fn()
    commands.onDidChangeHandlers(changed)
    const registration = commands.register('editor.toggleWordWrap', { run: () => { wrap = !wrap } })
    expect(commands.isToggled('editor.toggleWordWrap')).toBe(false)
    wrap = true
    expect(commands.isToggled('editor.toggleWordWrap')).toBe(true)
    expect(commands.isToggled('file.new')).toBe(false)
    registration.dispose(); registration.dispose()
    expect(changed).toHaveBeenCalledTimes(2)
    expect(commands.has('editor.toggleWordWrap')).toBe(false)
  })
  it('switches between open queries in tab-strip order and toggles word wrap', async () => {
    const { commands, documents, editorOptions } = fixture()
    expect(commands.isEnabled('document.next')).toBe(false)
    const tabs = [documents.create('a.sql', '', 'master'), documents.create('b.sql', '', 'master'), documents.create('c.sql', '', 'master')]
    await commands.execute('document.next', undefined, 'keybinding')
    expect(documents.active?.id).toBe(tabs[0].id)
    await commands.execute('document.previous', undefined, 'keybinding')
    await commands.execute('document.previous', undefined, 'keybinding')
    expect(documents.active?.id).toBe(tabs[1].id)
    // Go to Query N, as a browser's Ctrl+1 to Ctrl+9: the query at that place, the last for Ctrl+9, none past the end.
    await commands.execute('document.goToQuery1', undefined, 'keybinding')
    expect(documents.active?.id).toBe(tabs[0].id)
    await commands.execute('document.goToLastQuery', undefined, 'keybinding')
    expect(documents.active?.id).toBe(tabs[2].id)
    expect(commands.isEnabled('document.goToQuery3')).toBe(true)
    expect(commands.isEnabled('document.goToQuery4')).toBe(false)
    expect(commands.unavailableReason('document.goToQuery4')).toBe('Open 4 queries first.')
    await commands.execute('document.goToQuery2', undefined, 'keybinding')
    expect(documents.active?.id).toBe(tabs[1].id)
    expect(commands.isToggled('editor.toggleWordWrap')).toBe(false)
    await commands.execute('editor.toggleWordWrap', undefined, 'menu')
    expect(editorOptions.getSnapshot().wordWrap).toBe(true)
    expect(commands.isToggled('editor.toggleWordWrap')).toBe(true)
  })
  it('opens SSMS\'s default query shortcuts as unrun New Queries on the active target, with no keys', async () => {
    const { commands, documents, model, api } = fixture()
    documents.create('active.sql', '', 'analytics', 'server-a')
    const expected = [['query.newSpHelp', 'EXEC sp_help;', 'SQLQuery2.sql'], ['query.newSpWho', 'EXEC sp_who;', 'SQLQuery3.sql'], ['query.newSpLock', 'EXEC sp_lock;', 'SQLQuery4.sql']] as const
    for (const [id, sql, name] of expected) {
      expect(commandDescriptor(id).keybindings).toBeUndefined()
      await commands.execute(id, undefined, 'palette')
      expect(documents.active).toMatchObject({ name, connectionId: 'server-a', database: 'analytics', dirty: false })
      expect(model(documents.active!.id).getValue()).toBe(sql)
    }
    expect(api.execute).not.toHaveBeenCalled()
  })
  it('changes the active tab shelf from the palette and disables stack commands after its layout goes', async () => {
    const { commands, documents, editorGroups } = fixture(), adjust = vi.fn()
    const pinned = documents.create('pinned.sql', '', 'master'), query = documents.create('query.sql', '', 'master')
    documents.setPinned(pinned.id, true)
    editorGroups.update({ groups: [{ id: 'g1', documents: [pinned.id, query.id], active: query.id }], activeGroup: 'g1' })
    expect(commands.isEnabled('editor.increaseTabRows')).toBe(false)
    const registration = editorGroups.registerTabRows('g1', adjust)
    await commands.execute('editor.increaseTabRows', undefined, 'palette')
    expect(adjust).toHaveBeenLastCalledWith(false, 1)
    documents.activate(pinned.id)
    await commands.execute('editor.decreaseTabRows', undefined, 'palette')
    expect(adjust).toHaveBeenLastCalledWith(true, -1)
    registration.dispose()
    expect(commands.isEnabled('editor.increaseTabRows')).toBe(false)
    await commands.execute('editor.increaseTabRows', undefined, 'palette')
    expect(adjust).toHaveBeenCalledTimes(2)
  })
  it('changes an inactive context tab stack in its own group and checks each direction against that stack', async () => {
    const { commands, documents, editorGroups } = fixture()
    const pinned = documents.create('pinned.sql', '', 'master'), query = documents.create('query.sql', '', 'master')
    documents.setPinned(pinned.id, true)
    editorGroups.update({ groups: [
      { id: 'queries', documents: [query.id], active: query.id },
      { id: 'pins', documents: [pinned.id], active: pinned.id }
    ], activeGroup: 'queries' })
    let pinnedRows = 1
    const queryAdjust = vi.fn(), pinnedAdjust = vi.fn((_pinned: boolean, delta: 1 | -1) => { pinnedRows += delta })
    editorGroups.registerTabRows('queries', queryAdjust, (_pinned, delta) => delta < 0)
    editorGroups.registerTabRows('pins', pinnedAdjust, (_pinned, delta) => delta > 0 ? pinnedRows < 3 : pinnedRows > 1)
    const target = { tabId: pinned.id }
    expect(documents.active?.id).toBe(query.id)
    expect(commands.isEnabled('editor.increaseTabRows')).toBe(false)
    expect(commands.isEnabled('editor.increaseTabRows', target)).toBe(true)
    expect(commands.isEnabled('editor.decreaseTabRows', target)).toBe(false)
    await expect(commands.execute('editor.increaseTabRows', target, 'menu')).resolves.toBe(true)
    expect(pinnedAdjust).toHaveBeenLastCalledWith(true, 1)
    expect(pinnedRows).toBe(2)
    expect(commands.isEnabled('editor.decreaseTabRows', target)).toBe(true)
    await expect(commands.execute('editor.decreaseTabRows', target, 'keybinding')).resolves.toBe(true)
    expect(pinnedAdjust).toHaveBeenLastCalledWith(true, -1)
    await expect(commands.execute('editor.increaseTabRows', undefined, 'palette')).resolves.toBe(false)
    await expect(commands.execute('editor.decreaseTabRows', undefined, 'palette')).resolves.toBe(true)
    expect(queryAdjust).toHaveBeenCalledExactlyOnceWith(false, -1)
    expect(documents.active?.id).toBe(query.id)
    expect(commands.isEnabled('editor.increaseTabRows', { tabId: 'gone' })).toBe(false)
  })
  it('keeps query cycling in tab focus across groups and wraps in both directions', async () => {
    const { commands, documents, editorGroups } = fixture()
    const tabs = [documents.create('a.sql', '', 'master'), documents.create('b.sql', '', 'master'), documents.create('c.sql', '', 'master')]
    editorGroups.update({
      groups: [{ id: 'g1', documents: [tabs[0].id, tabs[1].id], active: tabs[1].id }, { id: 'g2', documents: [tabs[2].id], active: tabs[2].id }],
      activeGroup: 'g1'
    })
    documents.activate(tabs[1].id)
    let focused = tabs[1].id
    vi.spyOn(editorGroups, 'focusedDocument').mockImplementation(() => focused)
    const focusTab = vi.spyOn(editorGroups, 'focusTab').mockImplementation(id => {
      expect(documents.active?.id).toBe(id)
      focused = id
    })
    for (const [command, index] of [['document.next', 2], ['document.previous', 1], ['document.previous', 0], ['document.previous', 2], ['document.next', 0]] as const) {
      await commands.execute(command, undefined, 'keybinding')
      expect(documents.active?.id).toBe(tabs[index].id)
      expect(focused).toBe(tabs[index].id)
    }
    expect(focusTab.mock.calls.map(([id]) => id)).toEqual([tabs[2].id, tabs[1].id, tabs[0].id, tabs[2].id, tabs[0].id])
    // A menu can have restored focus to an inactive tab. Cycling still starts from the shown document's place.
    focused = tabs[2].id
    await commands.execute('document.next', undefined, 'keybinding')
    expect([documents.active?.id, focused]).toEqual([tabs[1].id, tabs[1].id])
  })
  it.each(['document.next', 'document.previous'] as const)('leaves editor focus alone for %s', async command => {
    const { commands, documents, editorGroups } = fixture()
    const first = documents.create('a.sql', '', 'master')
    documents.create('b.sql', '', 'master')
    const focused = vi.spyOn(editorGroups, 'focusedDocument').mockReturnValue(undefined)
    const focusTab = vi.spyOn(editorGroups, 'focusTab')
    const focusActive = vi.spyOn(documents, 'focusActive')
    await commands.execute(command, undefined, 'keybinding')
    expect(documents.active?.id).toBe(first.id)
    expect(focused).toHaveBeenCalledOnce()
    expect(focusTab).not.toHaveBeenCalled()
    expect(focusActive).not.toHaveBeenCalled()
  })
  it('saves word wrap through settings with Alt+Z, and editorWordWrap follows the stored setting', async () => {
    const { commands, keybindings, api, context, settings } = fixture({ platform: 'linux', settings: { 'textEditor.sql.wordWrap': true } })
    expect(context.getState().editorWordWrap).toBe(true)
    const prevented = vi.fn()
    keybindings.handleKeyDown({ key: 'z', code: 'KeyZ', altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, repeat: false, isComposing: false, keyCode: 90, defaultPrevented: false, preventDefault: prevented, stopPropagation: () => {} })
    expect(prevented).toHaveBeenCalled()
    await vi.waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ 'textEditor.sql.wordWrap': false }))
    await vi.waitFor(() => expect(context.getState().editorWordWrap).toBe(false))
    expect(commands.isToggled('editor.toggleWordWrap')).toBe(false)
    // A change saved elsewhere (the Options dialog) reaches the key too.
    api.onSettingsChanged.mock.calls[0][0]({ revision: 9, values: { ...settings.getSnapshot().values, 'textEditor.sql.wordWrap': true } })
    expect(context.getState().editorWordWrap).toBe(true)
  })
  it('runs the shell commands through the host', async () => {
    const { commands, host, connections, api } = fixture()
    expect(commands.isEnabled('connection.connect')).toBe(false)
    api.push(readyBackend())
    await commands.execute('connection.connect', undefined, 'menu')
    expect(commands.isEnabled('explorer.refresh')).toBe(false)
    connections.add(connectionInfo('server-a'), connectionOptions)
    await commands.execute('explorer.refresh', undefined, 'keybinding')
    for (const id of ['window.explorer', 'layout.save', 'layout.load', 'layout.reset'] as const) await commands.execute(id, undefined, 'menu')
    await commands.execute('window.close', undefined, 'menu')
    expect([host.showConnect, host.resetLayout, host.flushLayout].map(fn => vi.mocked(fn).mock.calls.length)).toEqual([1, 1, 1])
    // Object Explorer also takes focus (SSMS's F8), so a following F5 refreshes it.
    expect(vi.mocked(host.reveal).mock.calls).toEqual([['explorer', { focus: true }]])
    // Search Objects' Reveal shows it and leaves focus in its hits, raising a popout that holds it without activating it.
    await commands.execute('window.explorer', { keepFocus: true }, 'toolbar')
    expect(vi.mocked(host.reveal).mock.lastCall).toEqual(['explorer', { raiseInactive: true }])
    expect(vi.mocked(host.manageLayouts).mock.calls).toEqual([['save'], ['load']])
    expect(api.closeWindow).toHaveBeenCalledOnce()
    // The window closed: its popouts' closing leaves the layout written before it.
    expect(host.layoutCloseCancelled).not.toHaveBeenCalled()
  })
  it('tells the layout when a close it was written for does not happen', async () => {
    const { commands, host, api } = fixture()
    api.push(readyBackend())
    vi.mocked(api.closeWindow).mockRejectedValueOnce(new Error('The window could not close.'))
    await commands.execute('window.close', undefined, 'menu').catch(() => {})
    expect(vi.mocked(host.flushLayout).mock.calls.length).toBe(1)
    expect(host.layoutCloseCancelled).toHaveBeenCalledOnce()
  })
})

const snapshot = (patch: Partial<DocumentSnapshot> = {}): DocumentSnapshot => ({ documents: [], activeId: '', busy: false, ...patch })
const doc = (id: string, connectionId?: string) => ({ id, name: `${id}.sql`, database: 'master', connectionId, dirty: false, savedVersionId: 1 })
describe('context keys', () => {
  it('uses target lifecycle for progress and restored-query recovery without attaching a deliberately detached query', () => {
    const base = { platform: 'win32' as const, queries: {}, quickInputVisible: false, wordWrap: false, backendStatus: 'ready' as const }
    const targetId = crypto.randomUUID(), handle = { id: crypto.randomUUID(), generation: 1 }
    const attached = snapshot({ documents: [{ ...doc('a', handle.id), targetId }], activeId: 'a' })
    const connection = { ...handle, targetId, lifecycle: { state: 'disconnecting' as const, handle, attemptId: crypto.randomUUID() } }
    expect(computeContextKeys({ ...base, documents: attached, connections: [connection] })).toMatchObject({ hasConnection: false, hasLostConnection: false, activeDocumentConnected: false, anyDocumentConnected: false })
    const restored = snapshot({ documents: [{ ...doc('a'), targetId, attachWanted: false }], activeId: 'a' })
    expect(computeContextKeys({ ...base, documents: restored, connections: [{ ...connection, lost: true, lifecycle: { state: 'disconnected' } }] })).toMatchObject({ hasConnection: false, hasLostConnection: true, activeDocumentConnected: false, activeConnectionLost: true })
    expect(computeContextKeys({ ...base, documents: restored, connections: [{ ...connection, lifecycle: { state: 'connected', handle } }] })).toMatchObject({ hasConnection: true, activeDocumentConnected: false, activeConnectionLost: false })
    expect(computeContextKeys({ ...base, documents: restored, connections: [{ ...connection, lost: true, lifecycle: { state: 'connecting', attemptId: crypto.randomUUID() } }] })).toMatchObject({ hasLostConnection: false, activeConnectionLost: false })
  })
  it('derive state keys from service snapshots', () => {
    const base = { platform: 'win32' as const, queries: {}, connections: [], quickInputVisible: false, wordWrap: false, backendStatus: 'starting' as const }
    expect(computeContextKeys({ ...base, documents: snapshot() })).toMatchObject({ isWindows: true, hasActiveDocument: false, multipleDocuments: false, documentBusy: false, hasConnection: false, activeDocumentConnected: false, queryRunning: false, editorFocus: false, activePanel: '', activeDocumentIsMultiServer: false, activeDocumentCrossFile: false })
    const documents = snapshot({ documents: [doc('a', 'server-a'), doc('b', 'gone')], activeId: 'a', busy: true })
    const running = { a: { running: { queryId: 'q', connectionId: 'server-a', startedAt: 0 } } }
    expect(computeContextKeys({ ...base, documents, queries: running, connections: [connectionInfo('server-a')], quickInputVisible: true, wordWrap: true, backendStatus: 'ready' })).toMatchObject({
      hasActiveDocument: true, multipleDocuments: true, documentBusy: true, hasConnection: true, activeDocumentConnected: true, queryRunning: true, quickInputVisible: true, editorWordWrap: true, backendReady: true
    })
    // The active query's server was disconnected; a stale running entry for another tab does not count.
    expect(computeContextKeys({ ...base, documents: { ...documents, activeId: 'b' }, queries: running, connections: [connectionInfo('server-a')] })).toMatchObject({ activeDocumentConnected: false, queryRunning: false })
    expect(computeContextKeys({ ...base, documents: snapshot({ documents: [doc('a')], activeId: 'missing' }) })).toMatchObject({ hasActiveDocument: false })
    // Check for Updates waits on whatever main is doing, unpacking a release included (minutes, on a slow disk).
    expect(contextKeys.updateBusy.description).toContain('unpacked')
    const update = { currentVersion: '1.0.0', kind: 'nsis', enabled: true } as const
    for (const busy of [{ status: 'checking', manual: false }, { status: 'downloading', version: '1.1.0', received: 1, total: 2 }, { status: 'preparing', version: '1.1.0' }] as const) expect(computeContextKeys({ ...base, documents: snapshot(), update: { ...update, ...busy } }), busy.status).toMatchObject({ updateBusy: true, updateReady: false })
    expect(computeContextKeys({ ...base, documents: snapshot(), update: { ...update, status: 'ready', version: '1.1.0' } })).toMatchObject({ updateBusy: false, updateReady: true })
    // Editor groups: without them the documents are one group.
    expect(computeContextKeys({ ...base, documents })).toMatchObject({ multipleEditorGroups: false })
    const editorGroups = { groups: [{ id: 'g1', documents: ['b'] }, { id: 'g2', documents: ['a'], active: 'a' }], activeGroup: 'g2' }
    expect(computeContextKeys({ ...base, documents, editorGroups })).toMatchObject({ multipleEditorGroups: true })
    // Results are the active query's own.
    expect(computeContextKeys({ ...base, documents, results: { a: true } })).toMatchObject({ hasResults: true })
    expect(computeContextKeys({ ...base, documents, results: { b: true } })).toMatchObject({ hasResults: false })
    expect(computeContextKeys({ ...base, documents })).toMatchObject({ hasResults: false })
    // Result sets a grid shows are a key of their own: captured plans alone keep hasResults but not hasResultSets.
    expect(computeContextKeys({ ...base, documents, results: { a: true }, resultSets: { a: true } })).toMatchObject({ hasResults: true, hasResultSets: true })
    expect(computeContextKeys({ ...base, documents, results: { a: true } })).toMatchObject({ hasResults: true, hasResultSets: false })
    expect(computeContextKeys({ ...base, documents, results: { a: true }, resultSets: { b: true } })).toMatchObject({ hasResultSets: false })
    // A value opened from the results is a document but not a query: Change Connection is off there.
    expect(computeContextKeys({ ...base, documents })).toMatchObject({ activeDocumentIsQuery: true })
    expect(computeContextKeys({ ...base, documents: snapshot() })).toMatchObject({ activeDocumentIsQuery: false })
    const values = snapshot({ documents: [doc('a'), { ...doc('x'), kind: 'xml' as const, database: '' }], activeId: 'x' })
    const keys = computeContextKeys({ ...base, documents: values, connections: [connectionInfo('server-a')] })
    expect(keys).toMatchObject({ hasActiveDocument: true, activeDocumentIsQuery: false, activeDocumentConnected: false })
    expect(evaluateWhen(compileWhen(commandDescriptor('query.changeConnection').precondition!), keys)).toBe(false)
    expect(evaluateWhen(compileWhen(commandDescriptor('query.changeConnection').precondition!), computeContextKeys({ ...base, documents: { ...documents, busy: false } }))).toBe(true)
  })
  it('derive focus keys from the focused element', () => {
    const element = (tag: 'input' | 'textarea' | 'button' | 'div', options: { pane?: string; editorOwner?: string; editable?: boolean; grid?: boolean; designer?: boolean; queryBar?: boolean; monitor?: boolean; tab?: boolean; hits?: boolean; messages?: boolean; strip?: boolean; live?: boolean; liveGrid?: boolean; tree?: 'idle' | 'typing' | 'server' | 'server-true' | 'server-false'; options?: boolean; picker?: boolean; steps?: boolean; flow?: boolean; monaco?: boolean } = {}): FocusElement & { tag: string } => ({
      tag, matches: selector => selector.split(', ').includes(tag),
      closest: selector => selector === '[data-pane]' ? options.pane === undefined ? null : { getAttribute: () => options.pane! }
        : selector === '[data-output-owner]' ? options.picker || ['results', 'plan', 'messages'].includes(options.pane ?? '') ? { getAttribute: name => name === 'data-output-panel' ? options.pane ?? 'results' : 'query' } : null
        : selector === '[data-query-editor-id]' ? options.editorOwner === undefined ? null : { getAttribute: () => options.editorOwner! }
        : selector === '[data-result-grid]' ? options.grid ? { getAttribute: () => '' } : null : selector === '[data-designer]' ? options.designer ? { getAttribute: () => 'tab' } : null
          : selector === '[data-query-bar]' ? options.queryBar ? { getAttribute: () => '' } : null
          : selector === '[data-activity-monitor]' ? options.monitor ? { getAttribute: () => 'tab' } : null
          : selector === '[data-document-tab]' ? options.tab ? { getAttribute: () => '' } : null
          : selector === '[data-search-hits]' ? options.hits ? { getAttribute: () => '' } : null
          : selector === '[data-output-view="messages"]' ? options.messages ? { getAttribute: () => 'messages' } : null
          : selector === '[data-messages-strip]' ? options.strip ? { getAttribute: () => '' } : null
          : selector === '[data-output-view="live"]' ? options.live ? { getAttribute: () => 'live' } : null
          : selector === '[data-live-probe]' ? options.live || options.liveGrid ? { getAttribute: () => 'probe' } : null
          : selector === '[data-explorer-tree]' ? options.tree ? { getAttribute: (name: string) => name === 'data-type-ahead' && options.tree === 'typing' ? '' : name === 'data-server-focused' ? (options.tree === 'server' ? '' : options.tree === 'server-true' ? 'true' : options.tree === 'server-false' ? 'false' : null) : name === 'data-explorer-tree' ? '' : null } : null
          : selector === '[data-options-dialog]' ? options.options ? { getAttribute: () => '' } : null
          : selector === '[data-results-picker]' ? options.picker ? { getAttribute: () => '' } : null
          : selector === '[data-agent-steps]' ? options.steps ? { getAttribute: () => '' } : null
          : selector === '[data-agent-flow]' ? options.flow ? { getAttribute: () => '' } : null
          : selector === '.monaco-editor' ? options.monaco ? { getAttribute: () => null } : null
          : selector === 'button, a, input, select, textarea' ? selector.split(', ').includes(tag) ? { getAttribute: () => '' } : null
          : options.editable ? { getAttribute: () => 'true' } : null
    })
    const textArea = element('textarea', { pane: 'editor' }), findInput = element('input', { pane: 'editor' })
    const editor = (focusedText: boolean) => ({ getContainerDomNode: () => ({ contains: (node: FocusElement) => node === textArea || node === findInput }), hasTextFocus: () => focusedText })
    // A query tab in the strip, and its rename box, whose input is an input like any other.
    expect(focusFacts(element('button', { pane: 'editor', tab: true }), editor(false))).toMatchObject({ documentTabFocus: true, inputFocus: false, activePanel: 'editor' })
    expect(focusFacts(element('input', { pane: 'editor', tab: true }), editor(false))).toMatchObject({ documentTabFocus: true, inputFocus: true })
    expect(focusFacts(textArea, editor(true))).toEqual({ editorFocus: true, editorTextFocus: true, inputFocus: false, activePanel: 'editor', outputGridFocus: false, liveGridFocus: false, searchHitsFocus: false, planOutlineFocus: false, designerFocus: false, queryBarFocus: false, activityMonitorFocus: false, documentTabFocus: false, messagesFocus: false, resultsFocus: false, explorerFocus: false, explorerTypeAhead: false, explorerServerFocus: false, optionsDialogFocus: false, peekFocus: false, peekTabFocus: false, peekEditorFocus: false, objectInspectorFocus: false, agentStepsFocus: false, agentFlowFocus: false, ssisCanvasFocus: false, ssisCanvasSurfaceFocus: false })
    expect(focusFacts(findInput, editor(false))).toEqual({ editorFocus: true, editorTextFocus: false, inputFocus: true, activePanel: 'editor', outputGridFocus: false, liveGridFocus: false, searchHitsFocus: false, planOutlineFocus: false, designerFocus: false, queryBarFocus: false, activityMonitorFocus: false, documentTabFocus: false, messagesFocus: false, resultsFocus: false, explorerFocus: false, explorerTypeAhead: false, explorerServerFocus: false, optionsDialogFocus: false, peekFocus: false, peekTabFocus: false, peekEditorFocus: false, objectInspectorFocus: false, agentStepsFocus: false, agentFlowFocus: false, ssisCanvasFocus: false, ssisCanvasSurfaceFocus: false })
    // A job's Steps section moves steps with Alt+Up/Down (AG-10), but not from the step's command editor, whose Monaco keeps them.
    expect(focusFacts(element('div', { pane: 'editor', steps: true }), undefined)).toMatchObject({ agentStepsFocus: true, inputFocus: false })
    expect(focusFacts(element('div', { pane: 'editor', steps: true, monaco: true }), undefined)).toMatchObject({ agentStepsFocus: false })
    // The Flow view's graph is inside the Steps section: Alt+Up/Down move the selected step there too, and Enter and Delete are the graph's.
    expect(focusFacts(element('div', { pane: 'editor', steps: true, flow: true }), undefined)).toMatchObject({ agentStepsFocus: true, agentFlowFocus: true })
    expect(focusFacts(element('div', { pane: 'editor', steps: true }), undefined)).toMatchObject({ agentFlowFocus: false })
    const externalWidget = element('div', { editorOwner: 'active-editor' }), externalInput = element('input', { editorOwner: 'active-editor' })
    const externalWidgetEditor = { ...editor(false), getId: () => 'active-editor', hasWidgetFocus: () => true }
    expect(focusFacts(externalWidget, externalWidgetEditor)).toMatchObject({ editorFocus: true, editorTextFocus: false, inputFocus: false, activePanel: 'editor' })
    expect(focusFacts(externalInput, externalWidgetEditor)).toMatchObject({ editorFocus: true, editorTextFocus: false, inputFocus: true, activePanel: 'editor' })
    // Monaco defers widget blur. The focused element already belongs to another surface when its next key arrives.
    expect(focusFacts(element('div', { pane: 'explorer', tree: 'idle' }), externalWidgetEditor)).toMatchObject({ editorFocus: false, editorTextFocus: false, activePanel: 'explorer' })
    expect(focusFacts(element('div', { pane: 'results', grid: true }), externalWidgetEditor)).toMatchObject({ editorFocus: false, editorTextFocus: false, activePanel: 'output' })
    expect(focusFacts(element('input', { options: true }), externalWidgetEditor)).toMatchObject({ editorFocus: false, inputFocus: true, activePanel: '' })
    expect(focusFacts(element('div', { editorOwner: 'other-editor' }), externalWidgetEditor)).toMatchObject({ editorFocus: false, activePanel: '' })
    expect(focusFacts(element('button', { pane: 'explorer' }), editor(false))).toEqual({ editorFocus: false, editorTextFocus: false, inputFocus: false, activePanel: 'explorer', outputGridFocus: false, liveGridFocus: false, searchHitsFocus: false, planOutlineFocus: false, designerFocus: false, queryBarFocus: false, activityMonitorFocus: false, documentTabFocus: false, messagesFocus: false, resultsFocus: false, explorerFocus: false, explorerTypeAhead: false, explorerServerFocus: false, optionsDialogFocus: false, peekFocus: false, peekTabFocus: false, peekEditorFocus: false, objectInspectorFocus: false, agentStepsFocus: false, agentFlowFocus: false, ssisCanvasFocus: false, ssisCanvasSurfaceFocus: false })
    // Object Explorer's Peek card is drawn into the body, outside every pane: Explorer's Delete, F2 and F5 never reach the
    // tree's selection from inside it.
    expect(focusFacts(element('div'), editor(false))).toMatchObject({ activePanel: '', inputFocus: false })
    // Ctrl+Shift+C copies with headers only in a results grid, not in Messages.
    expect(focusFacts(element('div', { pane: 'results', grid: true }), editor(false))).toEqual({ editorFocus: false, editorTextFocus: false, inputFocus: false, activePanel: 'output', outputGridFocus: true, liveGridFocus: false, searchHitsFocus: false, planOutlineFocus: false, designerFocus: false, queryBarFocus: false, activityMonitorFocus: false, documentTabFocus: false, messagesFocus: false, resultsFocus: true, explorerFocus: false, explorerTypeAhead: false, explorerServerFocus: false, optionsDialogFocus: false, peekFocus: false, peekTabFocus: false, peekEditorFocus: false, objectInspectorFocus: false, agentStepsFocus: false, agentFlowFocus: false, ssisCanvasFocus: false, ssisCanvasSurfaceFocus: false })
    // A live view's grid with Query Output's menu (an Activity Monitor pane) takes the results grid's keys too.
    expect(focusFacts(element('div', { pane: 'editor', monitor: true, live: true }), editor(false))).toMatchObject({ activityMonitorFocus: true, outputGridFocus: true })
    expect(focusFacts(element('div', { pane: 'editor', monitor: true }), editor(false))).toMatchObject({ activityMonitorFocus: true, outputGridFocus: false, liveGridFocus: false })
    // A live grid with its owner's own menu (Job History): its Enter, not Query Output's keys.
    expect(focusFacts(element('div', { pane: 'editor', liveGrid: true }), editor(false))).toMatchObject({ liveGridFocus: true, outputGridFocus: false })
    // A button drawn in a live view's frame takes Enter itself: it is not the grid.
    expect(focusFacts(element('button', { pane: 'editor', liveGrid: true }), editor(false))).toMatchObject({ liveGridFocus: false })
    expect(focusFacts(element('div', { pane: 'editor', monitor: true, live: true }), editor(false))).toMatchObject({ liveGridFocus: true })
    // Each output panel (Results, Messages, Execution plan) is the output to the keybindings.
    expect(focusFacts(element('div', { pane: 'messages' }), editor(false))).toMatchObject({ activePanel: 'output', outputGridFocus: false })
    // A Search Objects result, in the tab or Object Explorer's search: Ctrl+Shift+C copies its fully qualified name.
    expect(focusFacts(element('div', { pane: 'editor', hits: true }), editor(false))).toMatchObject({ activePanel: 'editor', searchHitsFocus: true, planOutlineFocus: false, outputGridFocus: false })
    expect(focusFacts(element('div', { pane: 'explorer', hits: true }), editor(false))).toMatchObject({ activePanel: 'explorer', searchHitsFocus: true })
    // Messages' own Select All, the tree's Space (not while type-ahead collects a name), and the Options dialog's Ctrl+E.
    expect(focusFacts(element('div', { pane: 'messages', messages: true }), editor(false))).toMatchObject({ activePanel: 'output', messagesFocus: true, outputGridFocus: false, resultsFocus: false })
    // The Results pane's tabs and its picker, drawn over the page outside any pane, take the results' browser tab keys.
    expect(focusFacts(element('button', { pane: 'results' }), editor(false))).toMatchObject({ activePanel: 'output', resultsFocus: true })
    // The Messages strip in the Results pane takes the query keys, as the Messages pane does.
    expect(focusFacts(element('div', { pane: 'results', strip: true, messages: true }), editor(false))).toMatchObject({ activePanel: 'output', messagesFocus: true, resultsFocus: false })
    // Its toggle too, the strip's one focusable element while it is collapsed.
    expect(focusFacts(element('button', { pane: 'results', strip: true }), editor(false))).toMatchObject({ activePanel: 'output', resultsFocus: false })
    expect(focusFacts(element('input', { picker: true }), editor(false))).toMatchObject({ activePanel: 'output', inputFocus: true, resultsFocus: true })
    expect(focusFacts(element('div', { pane: 'plan' }), editor(false))).toMatchObject({ activePanel: 'output', resultsFocus: false })
    expect(focusFacts(element('div', { pane: 'explorer', tree: 'idle' }), editor(false))).toMatchObject({ activePanel: 'explorer', explorerFocus: true, explorerTypeAhead: false, explorerServerFocus: false })
    expect(focusFacts(element('div', { pane: 'explorer', tree: 'typing' }), editor(false))).toMatchObject({ explorerFocus: true, explorerTypeAhead: true, explorerServerFocus: false })
    expect(focusFacts(element('div', { pane: 'explorer', tree: 'server' }), editor(false))).toMatchObject({ explorerFocus: true, explorerServerFocus: true })
    expect(focusFacts(element('div', { pane: 'explorer', tree: 'server-true' }), editor(false))).toMatchObject({ explorerFocus: true, explorerServerFocus: true })
    expect(focusFacts(element('div', { pane: 'explorer', tree: 'server-false' }), editor(false))).toMatchObject({ explorerFocus: true, explorerServerFocus: false })
    expect(focusFacts(element('input', { options: true }), editor(false))).toMatchObject({ optionsDialogFocus: true, inputFocus: true, activePanel: '' })
    expect(focusFacts(element('div', { pane: 'plan', editable: true }), undefined)).toMatchObject({ inputFocus: true, activePanel: 'output' })
    expect(focusFacts(element('input', { pane: 'unknown' }), undefined)).toMatchObject({ inputFocus: true, activePanel: '' })
    // A table designer's grid is in the editor pane, outside the query editor: F4 opens its Properties there.
    expect(focusFacts(element('div', { pane: 'editor', designer: true }), editor(false))).toEqual({ editorFocus: false, editorTextFocus: false, inputFocus: false, activePanel: 'editor', outputGridFocus: false, liveGridFocus: false, searchHitsFocus: false, planOutlineFocus: false, designerFocus: true, queryBarFocus: false, activityMonitorFocus: false, documentTabFocus: false, messagesFocus: false, resultsFocus: false, explorerFocus: false, explorerTypeAhead: false, explorerServerFocus: false, optionsDialogFocus: false, peekFocus: false, peekTabFocus: false, peekEditorFocus: false, objectInspectorFocus: false, agentStepsFocus: false, agentFlowFocus: false, ssisCanvasFocus: false, ssisCanvasSurfaceFocus: false })
    // The query's bar is in the editor pane, outside the query editor: F5, which its Execute button shows, runs from there.
    expect(focusFacts(element('input', { pane: 'editor', queryBar: true }), editor(false))).toEqual({ editorFocus: false, editorTextFocus: false, inputFocus: true, activePanel: 'editor', outputGridFocus: false, liveGridFocus: false, searchHitsFocus: false, planOutlineFocus: false, designerFocus: false, queryBarFocus: true, activityMonitorFocus: false, documentTabFocus: false, messagesFocus: false, resultsFocus: false, explorerFocus: false, explorerTypeAhead: false, explorerServerFocus: false, optionsDialogFocus: false, peekFocus: false, peekTabFocus: false, peekEditorFocus: false, objectInspectorFocus: false, agentStepsFocus: false, agentFlowFocus: false, ssisCanvasFocus: false, ssisCanvasSurfaceFocus: false })
    // An Activity Monitor is in the editor pane too: F5 refreshes it and F6 moves between its panels there.
    expect(focusFacts(element('button', { pane: 'editor', monitor: true }), editor(false))).toEqual({ editorFocus: false, editorTextFocus: false, inputFocus: false, activePanel: 'editor', outputGridFocus: false, liveGridFocus: false, searchHitsFocus: false, planOutlineFocus: false, designerFocus: false, queryBarFocus: false, activityMonitorFocus: true, documentTabFocus: false, messagesFocus: false, resultsFocus: false, explorerFocus: false, explorerTypeAhead: false, explorerServerFocus: false, optionsDialogFocus: false, peekFocus: false, peekTabFocus: false, peekEditorFocus: false, objectInspectorFocus: false, agentStepsFocus: false, agentFlowFocus: false, ssisCanvasFocus: false, ssisCanvasSurfaceFocus: false })
    expect(focusFacts(null, editor(true))).toEqual({ editorFocus: false, editorTextFocus: false, inputFocus: false, activePanel: '', outputGridFocus: false, liveGridFocus: false, searchHitsFocus: false, planOutlineFocus: false, designerFocus: false, queryBarFocus: false, activityMonitorFocus: false, documentTabFocus: false, messagesFocus: false, resultsFocus: false, explorerFocus: false, explorerTypeAhead: false, explorerServerFocus: false, optionsDialogFocus: false, peekFocus: false, peekTabFocus: false, peekEditorFocus: false, objectInspectorFocus: false, agentStepsFocus: false, agentFlowFocus: false, ssisCanvasFocus: false, ssisCanvasSurfaceFocus: false })
    const keys = computeContextKeys({ platform: 'darwin', focus: focusFacts(findInput, editor(false)), documents: snapshot(), queries: {}, connections: [], quickInputVisible: false, wordWrap: false, backendStatus: '' })
    expect(keys).toMatchObject({ isMac: true, editorFocus: true, inputFocus: true, textInputFocus: true })
  })
  it('take the Object Explorer selection\'s keys from its store, and hear its changes', () => {
    const { documents, queries, connections, backend, editorOptions } = fixture()
    const explorer = new (class extends SnapshotStore<ExplorerContextState> { set(value: ExplorerContextState) { this.publish(value) } })(noExplorerContext)
    const context = new ContextKeyService({ platform: 'linux', documents, queries, connections, backend, editorOptions, explorer })
    cleanups.push(() => context.dispose())
    const listener = vi.fn()
    context.subscribe(listener)
    expect(context.getState()).toMatchObject({ explorerHasSelection: false, explorerSelectionKind: '', explorerSelectionFolder: '', explorerLoading: false })
    explorer.set({ ...noExplorerContext, explorerHasSelection: true, explorerSelectionKind: 'folder', explorerSelectionFolder: 'tables', explorerSelectionFilterable: true, explorerLoading: true })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(context.getState()).toMatchObject({ explorerHasSelection: true, explorerSelectionKind: 'folder', explorerSelectionFolder: 'tables', explorerSelectionFilterable: true, explorerLoading: true })
    expect(context.get()).toMatchObject({ explorerSelectionKind: 'folder' })
    // Without the input, the keys keep their defaults.
    expect(computeContextKeys({ platform: 'linux', documents: snapshot(), queries: {}, connections: [], quickInputVisible: false, wordWrap: false, backendStatus: '' })).toMatchObject({ explorerHasSelection: false, explorerSelectionKind: '' })
  })
  it('cache state between snapshot changes and notify subscribers', () => {
    const { context, documents, connections, editorOptions, api } = fixture()
    const listener = vi.fn()
    const unsubscribe = context.subscribe(listener)
    const first = context.getState()
    expect(context.getState()).toBe(first)
    documents.create('a.sql', '', 'master')
    connections.add(connectionInfo('server-a'), connectionOptions)
    editorOptions.toggleWordWrap()
    api.push(readyBackend())
    expect(listener.mock.calls.length).toBeGreaterThanOrEqual(4)
    const second = context.getState()
    expect(second).not.toBe(first)
    expect(second).toMatchObject({ hasActiveDocument: true, hasConnection: true, editorWordWrap: true, backendReady: true })
    expect(context.get()).toMatchObject({ hasActiveDocument: true, editorFocus: false })
    unsubscribe()
    const calls = listener.mock.calls.length
    documents.create('b.sql', '', 'master')
    expect(listener).toHaveBeenCalledTimes(calls)
  })
})

function fakeTimers() {
  let next = 1
  const pending = new Map<number, () => void>()
  const timers: Timers = { setTimeout: callback => { pending.set(next, callback); return next++ }, clearTimeout: handle => { pending.delete(handle as number) } }
  const fire = () => { const callbacks = [...pending.values()]; pending.clear(); callbacks.forEach(callback => callback()) }
  return { timers, pending, fire }
}
describe('menu state publisher', () => {
  it('publishes closed-query availability even when the computed context keys stay unchanged', async () => {
    const { commands, context, documents } = fixture()
    const inactive = documents.create('a.sql', '', 'master')
    documents.create('b.sql', '', 'master')
    const active = documents.create('c.sql', '', 'master')
    const before = context.getState(), availability: boolean[] = []
    const unsubscribe = context.subscribe(() => availability.push(commands.isEnabled('file.reopenClosed')))
    const { timers, pending, fire } = fakeTimers(), send = vi.fn()
    const publisher = new MenuStatePublisher({ commands, context, send, timers })
    cleanups.push(() => { unsubscribe(); publisher.dispose() })
    publisher.start()
    expect(send.mock.lastCall![0].disabled).toContain('file.reopenClosed')
    // Three clean query tabs become two, and the same clean query stays active: none of the computed keys changes.
    await documents.close(inactive.id)
    expect(documents.active?.id).toBe(active.id)
    expect(context.getState()).toEqual(before)
    expect(availability.at(-1)).toBe(true)
    expect(pending.size).toBe(1)
    fire()
    expect(send.mock.lastCall![0].disabled).not.toContain('file.reopenClosed')
    await commands.execute('file.reopenClosed', undefined, 'keybinding')
    expect(context.getState()).toEqual(before)
    expect(availability.at(-1)).toBe(false)
    expect(pending.size).toBe(1)
    fire()
    expect(send.mock.lastCall![0].disabled).toContain('file.reopenClosed')
    expect(send).toHaveBeenCalledTimes(3)
  })
  it('sends at once, then coalesces changes and sends only differences', () => {
    const { commands, context, documents, connections } = fixture()
    const { timers, pending, fire } = fakeTimers(), send = vi.fn()
    const publisher = new MenuStatePublisher({ commands, context, send, timers })
    const started = publisher.start()
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0][0].disabled).toEqual(expect.arrayContaining(['file.save', 'query.execute', 'query.cancel', 'connection.connect', 'document.next']))
    expect(send.mock.calls[0][0].disabled).not.toContain('file.new')
    documents.create('a.sql', '', 'master')
    connections.add(connectionInfo('server-a'), connectionOptions)
    expect(pending.size).toBe(1)
    expect(send).toHaveBeenCalledOnce()
    fire()
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.lastCall![0].disabled).not.toContain('file.save')
    // A change that leaves the menu as it was sends nothing.
    connections.add(connectionInfo('server-b'), connectionOptions)
    fire()
    expect(send).toHaveBeenCalledTimes(2)
    started.dispose()
    documents.create('b.sql', '', 'master')
    expect(pending.size).toBe(0)
    publisher.dispose()
  })
  it('flushes synchronously and recomputes when handlers change', () => {
    const { context, editorOptions } = fixture()
    const commands = new CommandService({ state: () => context.getState() })
    const { timers, pending, fire } = fakeTimers(), send = vi.fn()
    const publisher = new MenuStatePublisher({ commands, context, send, timers })
    cleanups.push(() => publisher.dispose())
    publisher.start()
    expect(send.mock.lastCall![0].disabled).toContain('layout.reset')
    const registration = commands.register('layout.reset', { run: vi.fn() })
    expect(pending.size).toBe(1)
    fire()
    expect(send.mock.lastCall![0].disabled).not.toContain('layout.reset')
    commands.register('editor.toggleWordWrap', { run: () => editorOptions.toggleWordWrap() })
    editorOptions.toggleWordWrap()
    expect(pending.size).toBe(1)
    publisher.flush()
    expect(pending.size).toBe(0)
    // SQL Workbench, line numbers, results as tabs and row size are on by default, so their toggles are checked too.
    expect(send.mock.lastCall![0].checked).toEqual(['workspace.switchSql', 'editor.toggleWordWrap', 'editor.toggleLineNumbers', 'output.toggleResultsTabs', 'output.toggleRowSize'])
    registration.dispose()
    publisher.dispose()
    expect(pending.size).toBe(0)
  })
  it('lists every menu command without a handler as disabled', () => {
    const commands = new CommandService()
    expect(computeMenuState(commands)).toEqual({ disabled: [...menuCommandIds], checked: ['workspace.switchSql'] })
  })
})

/**
 * Before PR2 the toolbar and selects computed their own `disabled` flags, and the menu ran whatever was clicked through
 * `files` and `queries` guards. Enablement now comes from the catalogue; it must match in every state.
 */
describe('enablement parity with the pre-registry toolbar', () => {
  const cases = [0, 1, 2].flatMap(count => [false, true].flatMap(busy => [false, true].flatMap(connected => [false, true].flatMap(running =>
    count === 0 && running ? [] : !connected && running ? [] : [{ count, busy, connected, running }]))))
  it.each(cases)('%o', async ({ count, busy, connected, running }) => {
    const { commands, api, documents, connections, queries, files, startQuery } = fixture()
    api.push(readyBackend())
    for (let index = 0; index < count; index++) documents.create(`q${index}.sql`, 'SELECT 1', 'master', 'server-a')
    if (connected) connections.add(connectionInfo('server-a'), connectionOptions)
    const query = running ? startQuery() : undefined
    const hold = deferred<void>(), task = busy ? documents.runTask(() => hold.promise) : undefined
    const { activeId } = documents.getSnapshot(), activeRunning = queries.isRunning(activeId), connection = connections.get(documents.active?.connectionId ?? '')
    expect(activeRunning).toBe(running)
    const legacy: Partial<Record<CommandId, boolean>> = {
      'connection.connect': true,
      'file.new': !busy, 'file.open': !busy,
      'file.save': !(!activeId || busy), 'file.saveAs': !(!activeId || busy),
      'query.execute': !(!connection || activeRunning || busy),
      'query.cancel': activeRunning,
      'explorer.refresh': connections.getSnapshot().length > 0
    }
    for (const [id, expected] of Object.entries(legacy) as [CommandId, boolean][]) expect(commands.isEnabled(id), id).toBe(expected)
    expect(commands.isEnabled('file.new')).toBe(files.canRun())
    expect(commands.isEnabled('file.save')).toBe(files.canSave())
    expect(commands.isEnabled('file.close')).toBe(files.canClose())
    expect(commands.isEnabled('query.execute')).toBe(queries.canExecute())
    hold.resolve(); await task; await query?.finish()
  })
})
