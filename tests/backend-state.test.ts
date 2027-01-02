import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BackendState } from '../src/shared/contracts'
import { BackendStateService, backendSeverity, liveGeneration } from '../src/renderer/src/services/backend'
import { ConnectionService } from '../src/renderer/src/services/connections'
import { noticeText } from '../src/renderer/src/BackendBanner'
import { stylesheetRules } from './fixtures/css-rules'
import { backendApi, connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })
function fixture() {
  const value = workbenchFixture()
  cleanups.push(value.dispose)
  return value
}
const restarting = (generation: number, reason: 'exit' | 'manual' | 'reload' | 'crash', connections: number, queries = 0): BackendState =>
  ({ status: 'restarting', generation, retryInMs: 0, lost: { generation, reason, connections, queries } })

describe('BackendStateService', () => {
  it('loads the state, then follows main\'s pushes', async () => {
    const api = backendApi(readyBackend(3))
    const service = new BackendStateService(api, new ConnectionService())
    cleanups.push(() => service.dispose())
    expect(service.getSnapshot().state.status).toBe('starting')
    await vi.waitFor(() => expect(service.getSnapshot().state).toEqual(readyBackend(3)))
    api.push({ status: 'unresponsive', generation: 3, silentMs: 15_000 })
    expect(service.getSnapshot().state.status).toBe('unresponsive')
    service.dispose()
    expect(api.listeners.size).toBe(0)
  })
  it('adds up undismissed losses, once each, and says when any was unexpected', () => {
    const service = new BackendStateService(backendApi(), new ConnectionService())
    cleanups.push(() => service.dispose())
    service.receive(restarting(1, 'manual', 0))
    expect(service.getSnapshot().notice).toBeUndefined()
    service.receive(restarting(2, 'manual', 2))
    service.receive(restarting(2, 'manual', 2))
    expect(service.getSnapshot().notice).toEqual({ unexpected: false, connections: 2, queries: 0 })
    service.receive({ status: 'failed', reason: 'crashLoop', message: 'm', details: 'd', lost: { generation: 3, reason: 'crash', connections: 1, queries: 1 } })
    expect(service.getSnapshot().notice).toEqual({ unexpected: true, connections: 3, queries: 1, details: 'd' })
    service.dismiss()
    expect(service.getSnapshot().notice).toBeUndefined()
    // A reload replaced the page that owned the connections; this page has nothing to reconnect.
    service.receive(restarting(4, 'reload', 2))
    expect(service.getSnapshot().notice).toBeUndefined()
    // A single unexpected crash keeps its details across recovery, and late stderr updates them without double-counting.
    service.receive({ status: 'restarting', generation: 5, retryInMs: 0, lost: { generation: 5, reason: 'crash', connections: 1, queries: 1 }, details: 'initial details' })
    expect(service.getSnapshot().notice).toEqual({ unexpected: true, connections: 1, queries: 1, details: 'initial details' })
    service.receive({ status: 'ready', generation: 6, pid: 2, runtime: '.NET 11', platform: 'win32' })
    expect(service.getSnapshot().notice).toEqual({ unexpected: true, connections: 1, queries: 1, details: 'initial details' })
    service.receive({ status: 'ready', generation: 6, pid: 2, runtime: '.NET 11', platform: 'win32', lastLoss: { generation: 5, details: 'updated stderr details' } })
    expect(service.getSnapshot().notice).toEqual({ unexpected: true, connections: 1, queries: 1, details: 'updated stderr details' })
  })
  it('marks the connections of every ended generation lost', () => {
    expect([readyBackend(2), { status: 'starting', generation: 2 }, { status: 'unresponsive', generation: 2, silentMs: 1 }, restarting(1, 'exit', 0)].map(state => liveGeneration(state as BackendState))).toEqual([2, 2, 2, 2])
    expect(liveGeneration({ status: 'failed', reason: 'spawn', message: '', details: '' })).toBe(0)
    expect(liveGeneration({ status: 'failed', reason: 'crashLoop', message: '', details: '', lost: { generation: 4, reason: 'exit', connections: 0, queries: 0 } })).toBe(5)
    const connections = new ConnectionService()
    const service = new BackendStateService(backendApi(), connections)
    cleanups.push(() => service.dispose())
    connections.add(connectionInfo('server-a', 1), { server: 'a', database: '', authentication: 'windows', trustServerCertificate: false })
    service.receive(readyBackend(1))
    expect(connections.live()).toHaveLength(1)
    // A page that missed the restart push still learns from the next generation's state.
    service.receive({ status: 'starting', generation: 2 })
    expect(connections.get('server-a')?.lost).toBe(true)
  })
  it('says once every connection a restart took is live again or removed, and not before', () => {
    const connections = new ConnectionService(), service = new BackendStateService(backendApi(), connections)
    cleanups.push(() => { service.dispose(); connections.dispose() })
    const options = { server: 'a', database: '', authentication: 'windows' as const, trustServerCertificate: false }
    const recovered = () => service.getSnapshot().notice?.recovered
    for (const server of ['server-a', 'server-b']) connections.add(connectionInfo(server, 1), options)
    service.receive({ ...restarting(1, 'crash', 2, 1), details: 'boom' } as BackendState)
    service.receive(readyBackend(2))
    connections.replace('server-a', connectionInfo('server-a2', 2), options)
    expect(recovered()).toBeUndefined()
    connections.remove('server-b')
    expect(recovered()).toBe(true)
    expect(noticeText(service.getSnapshot().notice!)).toMatch(/Nothing was re-run\. These connections no longer need reconnecting\.$/)
    // The next loss is news of its own: those counted before are all settled, their cause and details with them.
    service.receive(restarting(2, 'manual', 1))
    expect(service.getSnapshot().notice).toEqual({ unexpected: false, connections: 1, queries: 0 })
  })
  it('keeps waiting for a target whose reconnect is running or failed', () => {
    const connections = new ConnectionService(), service = new BackendStateService(backendApi(), connections)
    cleanups.push(() => { service.dispose(); connections.dispose() })
    const targetId = '00000000-0000-4000-8000-000000000001', options = { server: 'a', database: '', authentication: 'windows' as const, trustServerCertificate: false }
    const connect = (generation: number, handle: string) => connections.accept({ ...connectionInfo(handle), generation }, options, targetId,
      { principal: { provider: 'sqlserver', authentication: 'windows', id: 'DOMAIN\\a' } }, connections.beginConnect(options, generation, targetId)!)
    expect(connect(1, '00000000-0000-4000-8000-000000000010').status).toBe('accepted')
    service.receive(restarting(1, 'crash', 1))
    service.receive(readyBackend(2))
    const attempt = connections.beginConnect(options, 2, targetId)!
    expect(service.getSnapshot().notice?.recovered).toBeUndefined()
    connections.failAttempt(attempt, 'network')
    expect(service.getSnapshot().notice?.recovered).toBeUndefined()
    expect(connect(2, '00000000-0000-4000-8000-000000000011').status).toBe('accepted')
    expect(service.getSnapshot().notice?.recovered).toBe(true)
  })
  it('waits no more for a lost server taken out of Object Explorer, though a query still names it', () => {
    const connections = new ConnectionService(), service = new BackendStateService(backendApi(), connections)
    cleanups.push(() => { service.dispose(); connections.dispose() })
    const targetId = '00000000-0000-4000-8000-000000000001', options = { server: 'a', database: '', authentication: 'windows' as const, trustServerCertificate: false }
    connections.accept({ ...connectionInfo('00000000-0000-4000-8000-000000000010'), generation: 1 }, options, targetId,
      { principal: { provider: 'sqlserver', authentication: 'windows', id: 'DOMAIN\\a' } }, connections.beginConnect(options, 1, targetId)!)
    service.receive(restarting(1, 'crash', 1))
    service.receive(readyBackend(2))
    expect(service.getSnapshot().notice?.recovered).toBeUndefined()
    connections.remove(connections.getSnapshot()[0]!.id)
    expect(connections.connectionTargets.get(targetId)).toMatchObject({ inExplorer: false, lifecycle: { state: 'lost' } })
    expect(service.getSnapshot().notice?.recovered).toBe(true)
  })
  it('keeps waiting for a server from an earlier crash whose reconnect failed when another crash comes', () => {
    const connections = new ConnectionService(), service = new BackendStateService(backendApi(), connections)
    cleanups.push(() => { service.dispose(); connections.dispose() })
    const targets = { a: '00000000-0000-4000-8000-000000000001', b: '00000000-0000-4000-8000-000000000002' }
    const optionsOf = (server: string) => ({ server, database: '', authentication: 'windows' as const, trustServerCertificate: false })
    const connect = (server: 'a' | 'b', generation: number, handle: number) => connections.accept({ ...connectionInfo(`00000000-0000-4000-8000-0000000000${handle}`), generation }, optionsOf(server), targets[server],
      { principal: { provider: 'sqlserver', authentication: 'windows', id: 'DOMAIN\\a' } }, connections.beginConnect(optionsOf(server), generation, targets[server])!)
    connect('a', 1, 10)
    connect('b', 1, 11)
    service.receive(restarting(1, 'crash', 2))
    service.receive(readyBackend(2))
    connections.failAttempt(connections.beginConnect(optionsOf('a'), 2, targets.a)!, 'network')
    connect('b', 2, 12)
    service.receive(restarting(2, 'crash', 1))
    service.receive(readyBackend(3))
    connect('b', 3, 13)
    expect(service.getSnapshot().notice).toEqual({ unexpected: true, connections: 3, queries: 0 })
    connect('a', 3, 14)
    expect(service.getSnapshot().notice?.recovered).toBe(true)
    // A dismissed notice waits for nothing: the next one is only about its own losses.
    service.receive(restarting(3, 'crash', 2))
    service.receive(readyBackend(4))
    connections.failAttempt(connections.beginConnect(optionsOf('a'), 4, targets.a)!, 'network')
    connect('b', 4, 15)
    service.dismiss()
    service.receive(restarting(4, 'crash', 1))
    service.receive(readyBackend(5))
    connect('b', 5, 16)
    expect(service.getSnapshot().notice).toEqual({ unexpected: true, connections: 1, queries: 0, recovered: true })
  })
  it('waits only for what the restart took, not for a server that was offline before it', () => {
    const connections = new ConnectionService(), service = new BackendStateService(backendApi(), connections)
    cleanups.push(() => { service.dispose(); connections.dispose() })
    const targets = { a: '00000000-0000-4000-8000-000000000001', b: '00000000-0000-4000-8000-000000000002' }
    const optionsOf = (server: string) => ({ server, database: '', authentication: 'windows' as const, trustServerCertificate: false })
    const handleOf = (handle: number) => `00000000-0000-4000-8000-0000000000${handle}`
    const connect = (server: 'a' | 'b', generation: number, handle: number) => connections.accept({ ...connectionInfo(handleOf(handle)), generation }, optionsOf(server), targets[server],
      { principal: { provider: 'sqlserver', authentication: 'windows', id: 'DOMAIN\\a' } }, connections.beginConnect(optionsOf(server), generation, targets[server])!)
    const settled = { unexpected: true, connections: 1, queries: 0, recovered: true }
    connect('a', 1, 10)
    connect('b', 1, 11)
    service.receive(restarting(1, 'crash', 2))
    service.receive(readyBackend(2))
    // Dismissed, and nobody tried to reconnect a since.
    service.dismiss()
    connect('b', 2, 12)
    service.receive(restarting(2, 'crash', 1))
    service.receive(readyBackend(3))
    expect(service.getSnapshot().notice).toEqual({ unexpected: true, connections: 1, queries: 0 })
    connect('b', 3, 13)
    expect(service.getSnapshot().notice).toEqual(settled)
    // A reconnect of a that the next crash cuts off held no connection either.
    service.dismiss()
    connections.beginConnect(optionsOf('a'), 3, targets.a)
    service.receive(restarting(3, 'crash', 1))
    service.receive(readyBackend(4))
    connect('b', 4, 14)
    expect(service.getSnapshot().notice).toEqual(settled)
    // Nor did one whose own connection had dropped.
    service.dismiss()
    connect('a', 4, 15)
    expect(connections.connectionTargets.markHandleLost({ id: handleOf(15), generation: 4 })).toBe(true)
    service.receive(restarting(4, 'crash', 1))
    service.receive(readyBackend(5))
    connect('b', 5, 16)
    expect(service.getSnapshot().notice).toEqual(settled)
    // Back again, a counts again, also when its loss was marked before the backend's own report of it.
    service.dismiss()
    connect('a', 5, 17)
    connections.markLostBefore(6)
    service.receive(restarting(5, 'crash', 2))
    service.receive(readyBackend(6))
    connect('b', 6, 18)
    expect(service.getSnapshot().notice).toEqual({ unexpected: true, connections: 2, queries: 0 })
    connect('a', 6, 19)
    expect(service.getSnapshot().notice?.recovered).toBe(true)
  })
  it('gives each state one severity: a silent backend warns, a stopped one is an error', () => {
    expect((['starting', 'ready', 'unresponsive', 'restarting', 'failed', 'stopped'] as const).map(status => backendSeverity({ status } as BackendState)))
      .toEqual([undefined, undefined, 'warning', 'error', 'error', 'error'])
    // The status bar of either window and the backend's dot take it from there.
    for (const file of ['App.tsx', 'editor-groups/QueryPopoutWindow.tsx']) expect(readFileSync(join(__dirname, '..', 'src/renderer/src', file), 'utf8')).toContain('severity ?? (activeRunning')
    const fills = (selector: string) => stylesheetRules().find(rule => rule.selector === selector)?.declarations.find(item => item.property === 'background')?.value
    expect(['.status-bar[data-state="warning"]', '.status-bar[data-state="error"]', '.status-dot.warning', '.status-dot.error'].map(fills))
      .toEqual(['var(--varia-banner-warningBackground)', 'var(--varia-statusBar-errorBackground)', 'var(--varia-warningForeground)', 'var(--varia-errorForeground)'])
  })
  it('words the banner for unexpected and manual restarts', () => {
    expect(noticeText({ unexpected: true, connections: 1, queries: 0 })).toBe('The SQL backend stopped unexpectedly and was restarted. 1 connection was lost. Nothing was re-run.')
    expect(noticeText({ unexpected: true, connections: 0, queries: 2 })).toBe('The SQL backend stopped unexpectedly and was restarted. 2 running queries were stopped. Nothing was re-run.')
    expect(noticeText({ unexpected: true, connections: 0, queries: 0 })).toBe('The SQL backend stopped unexpectedly and was restarted. Nothing was re-run.')
    expect(noticeText({ unexpected: true, connections: 2, queries: 1 })).toBe('The SQL backend stopped unexpectedly and was restarted. 2 connections were lost and 1 running query was stopped. Nothing was re-run.')
    expect(noticeText({ unexpected: false, connections: 3, queries: 0 })).toBe('The SQL backend was restarted. 3 connections were closed.')
    expect(noticeText({ unexpected: false, connections: 0, queries: 1 })).toBe('The SQL backend was restarted. 1 running query was stopped.')
    // docs/ipc.md quotes the banner as shown: its quoted sentence, counts filled in, is the banner's.
    const row = readFileSync(join(__dirname, '..', 'docs', 'ipc.md'), 'utf8').split('\n').find(line => line.startsWith('| Banner: unexpected restart |'))
    const quoted = row?.match(/"([^"]+)"/)?.[1]
    expect(quoted?.replace('{n} connection(s) were', '2 connections were').replace('{m} running query(ies) were', '1 running query was'))
      .toBe(noticeText({ unexpected: true, connections: 2, queries: 1 }))
  })
})

describe('backend context keys and commands', () => {
  it('derive readiness and lost connections from the backend state', () => {
    const { context, api, connect, documents } = fixture()
    expect(context.getState()).toMatchObject({ backendStatus: 'starting', backendReady: false })
    api.push(readyBackend())
    connect(connectionInfo('server-a'))
    documents.create('a.sql', '', 'master', 'server-a')
    expect(context.getState()).toMatchObject({ backendStatus: 'ready', backendReady: true, hasConnection: true, activeDocumentConnected: true, hasLostConnection: false, activeConnectionLost: false })
    api.push({ status: 'unresponsive', generation: 1, silentMs: 15_000 })
    expect(context.getState()).toMatchObject({ backendStatus: 'unresponsive', backendReady: false, hasConnection: true })
    api.push(restarting(1, 'crash', 1, 0))
    expect(context.getState()).toMatchObject({ backendStatus: 'restarting', hasConnection: false, activeDocumentConnected: false, hasLostConnection: true, activeConnectionLost: true })
    documents.create('b.sql', '', 'master')
    expect(context.getState()).toMatchObject({ hasLostConnection: true, activeConnectionLost: false })
  })
  it('offer Reconnect only for a lost connection on a ready backend, and Restart always', async () => {
    const { commands, api, connect, documents, host, quickInput } = fixture()
    expect(commands.isEnabled('backend.restart')).toBe(true)
    await commands.execute('backend.restart', undefined, 'palette')
    expect(api.restartBackend).toHaveBeenCalledOnce()
    api.push(readyBackend())
    connect(connectionInfo('server-a'))
    connect(connectionInfo('server-b'))
    expect(commands.isEnabled('connection.reconnect')).toBe(false)
    api.push(restarting(1, 'exit', 2))
    expect(commands.isEnabled('connection.reconnect')).toBe(false)
    api.push(readyBackend(2))
    expect(commands.isEnabled('connection.reconnect')).toBe(true)
    // The active query's connection first.
    documents.create('a.sql', '', 'master', 'server-b')
    await commands.execute('connection.reconnect', undefined, 'menu')
    expect(host.reconnect).toHaveBeenCalledWith('server-b')
    // The backend's notice asks for the focus to stay with the document.
    await commands.execute('connection.reconnect', { keepFocus: true }, 'toolbar')
    expect(host.reconnect).toHaveBeenLastCalledWith('server-b', { keepFocus: true })
    // Otherwise a picker over the lost connections only.
    documents.create('b.sql', '', 'master')
    connect(connectionInfo('server-c', 2))
    await commands.execute('connection.reconnect', undefined, 'palette')
    expect(quickInput.getSnapshot()).toMatchObject({ visible: true, ariaLabel: 'Reconnect' })
    expect(quickInput.getSnapshot().rows.map(row => row.item.id)).toEqual(['server-a', 'server-b'])
    quickInput.accept()
    expect(host.reconnect).toHaveBeenLastCalledWith('server-a')
    // Picked after the notice's button, too, the focus stays with the document.
    await commands.execute('connection.reconnect', { keepFocus: true }, 'toolbar')
    quickInput.accept()
    expect(host.reconnect).toHaveBeenLastCalledWith('server-a', { keepFocus: true })
    api.restartBackend.mockResolvedValueOnce({ ok: false, error: 'Untrusted IPC sender.' })
    quickInput.hide('cancel')
    await commands.execute('backend.restart', undefined, 'palette')
    expect(commands.getSnapshot().error).toContain('Untrusted IPC sender.')
  })
  it('names the restored servers missing passwords and points to Reconnect in the command palette', async () => {
    const { commands, api, connections, quickInput } = fixture()
    api.push(readyBackend())
    const sql = (n: number) => ({
      id: `00000000-0000-4000-8000-00000000000${n}`,
      options: { server: `sql-${n}`, database: 'master', authentication: 'sql' as const, username: 'reader', trustServerCertificate: false },
      details: { autoReconnect: 'inherit' as const }, inExplorer: true, resumeWanted: true,
      expectedPrincipal: { provider: 'sqlserver' as const, authentication: 'sql' as const, id: 'sid:reader' }
    })
    const named = { ...sql(2), details: { ...sql(2).details, displayName: 'Payroll' } }
    connections.connectionTargets.restore({ version: 1, targets: [sql(1), named, { ...sql(3), resumeWanted: false }, { ...sql(4), inExplorer: false }] })
    expect(commands.isEnabled('connection.reconnectAll')).toBe(false)
    await commands.execute('workbench.showCommands', undefined, 'keybinding')
    quickInput.filter('>Reconnect All')
    const item = quickInput.getSnapshot().rows.find(row => row.item.id === 'connection.reconnectAll')?.item
    expect(item).toMatchObject({ disabled: true, disabledHint: 'sql-1, Payroll require a password. Select a server and choose Reconnect…' })
    quickInput.hide('cancel')
    connections.connectionTargets.restore({ version: 1, targets: [{
      ...sql(1), options: { server: 'sql-1', database: 'master', authentication: 'windows', trustServerCertificate: false }, expectedPrincipal: undefined
    }] })
    expect(commands.unavailableReason('connection.reconnectAll')).toBe('sql-1 requires interactive sign-in. Select a server and choose Reconnect…')
    connections.connectionTargets.restore({ version: 1, targets: [{ ...sql(1), resumeWanted: false }] })
    expect(commands.unavailableReason('connection.reconnectAll')).toBeUndefined()
  })
  it('enables Reconnect All only when lost Explorer servers keep resume intent on a ready backend', async () => {
    const { commands, context, api, connections, startupReconnect } = fixture()
    api.push(readyBackend(1))
    const targetId = '00000000-0000-4000-8000-000000000001'
    const disconnectedId = '00000000-0000-4000-8000-000000000002'
    connections.connectionTargets.restore({
      version: 1,
      targets: [
        {
          id: targetId,
          options: { server: 'sql-a', database: 'master', authentication: 'windows', trustServerCertificate: false },
          details: { autoReconnect: 'off' }, inExplorer: true, resumeWanted: true,
          expectedPrincipal: { provider: 'sqlserver', authentication: 'windows', id: 'DOMAIN\\a' }
        },
        {
          id: disconnectedId,
          options: { server: 'sql-b', database: 'master', authentication: 'windows', trustServerCertificate: false },
          details: { autoReconnect: 'on' }, inExplorer: true, resumeWanted: false,
          expectedPrincipal: { provider: 'sqlserver', authentication: 'windows', id: 'DOMAIN\\b' }
        }
      ]
    })
    expect(context.getState().hasReconnectableConnection).toBe(true)
    expect(commands.isEnabled('connection.reconnectAll')).toBe(true)
    const contextEvents: boolean[] = []
    const stopContext = context.subscribe(() => contextEvents.push(context.getState().hasReconnectableConnection))
    // Closing pause immediately notifies ContextKeyService and disables Reconnect All without any connection snapshot change.
    const closing = startupReconnect.beginManual(true)
    expect(context.getState().hasReconnectableConnection).toBe(false)
    expect(commands.isEnabled('connection.reconnectAll')).toBe(false)
    expect(contextEvents).toEqual([false])
    closing.dispose()
    expect(context.getState().hasReconnectableConnection).toBe(true)
    expect(commands.isEnabled('connection.reconnectAll')).toBe(true)
    expect(contextEvents).toEqual([false, true])
    stopContext()
    const spy = vi.spyOn(startupReconnect, 'reconnectAll').mockReturnValue(1)
    await commands.execute('connection.reconnectAll', undefined, 'palette')
    expect(spy).toHaveBeenCalledWith(1)
    spy.mockRestore()
    // Explicit Disconnect/removal clears resume intent so Reconnect All disables.
    connections.connectionTargets.removeFromExplorer(targetId)
    expect(context.getState().hasReconnectableConnection).toBe(false)
    expect(commands.isEnabled('connection.reconnectAll')).toBe(false)
  })
  it('leave lost connections out of the server pickers', async () => {
    const { commands, api, connect, documents, quickInput } = fixture()
    api.push(readyBackend())
    connect(connectionInfo('server-a'))
    api.push(restarting(1, 'exit', 1))
    api.push(readyBackend(2))
    connect(connectionInfo('server-b', 2))
    documents.create('a.sql', '', 'master')
    await commands.execute('query.changeConnection', undefined, 'palette')
    expect(quickInput.getSnapshot().rows.map(row => row.item.id)).toEqual(['', 'server-b'])
    quickInput.hide('cancel')
    await commands.execute('connection.disconnect', undefined, 'palette')
    expect(quickInput.getSnapshot().rows.map(row => row.item.id)).toEqual(['server-b'])
  })
})
