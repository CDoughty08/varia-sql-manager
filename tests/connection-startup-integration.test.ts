import { describe, expect, it } from 'vitest'
import { connectionTargetOptions, type PersistedConnectionTarget } from '../src/shared/connection-targets'
import { bindStartupReconnect } from '../src/renderer/src/services/connection-startup'
import { deferred } from './fixtures/documents'
import { connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
const target = (): PersistedConnectionTarget => ({ id: id(1), options: connectionTargetOptions(connectionOptions), details: { autoReconnect: 'inherit' }, inExplorer: true, resumeWanted: true,
  expectedPrincipal: { provider: 'sqlserver', authentication: 'sql', id: 'reader' }, credential: { profileId: id(200), revision: id(201) } })
function fixture(records: readonly PersistedConnectionTarget[] = [target()]) {
  const value = workbenchFixture(), ready = deferred<void>()
  value.connectionTargets.restore({ version: 1, targets: records })
  value.api.connect.mockImplementation(async (_options, context) => ({ ok: true, value: { id: id(50), targetId: context!.targetId, generation: 1, server: 'server.example', database: 'master', serverVersion: '17', authentication: { principal: target().expectedPrincipal!, credential: target().credential } } }))
  const binding = bindStartupReconnect({ ...value, api: value.api, ready: ready.promise })
  return { ...value, ready, binding, dispose: () => { binding.dispose(); value.dispose() } }
}

describe('workbench startup connection owner', () => {
  it('reconnects an explicitly disconnected target with startup reconnect off using its pinned account and credential', async () => {
    const record = { ...target(), resumeWanted: false, details: { autoReconnect: 'off' as const } }
    const value = fixture([record])
    try {
      const query = value.documents.create('sales.sql', 'SELECT 1', 'Sales')
      value.documents.update(query.id, { targetId: record.id, attachWanted: true })
      value.api.push(readyBackend(1))
      await value.settings.load()
      value.ready.resolve()
      await Promise.resolve()
      await value.binding.scheduler.whenIdle()
      expect(value.api.connect).not.toHaveBeenCalled()
      expect(await value.binding.scheduler.reconnect(record.id, 1)).toEqual({ status: 'connected', connectionId: id(50) })
      expect(value.api.connect).toHaveBeenCalledTimes(1)
      expect(value.api.connect.mock.calls[0][1]).toMatchObject({ targetId: record.id, mode: 'background', recordRecent: true, autoReconnect: 'off', expectedPrincipal: record.expectedPrincipal,
        credential: record.credential, credentialPolicy: 'preserve', credentialIntent: 'preserve' })
      expect(value.documents.get(query.id)).toMatchObject({ connectionId: id(50), database: 'Sales' })
      expect(value.api.execute).not.toHaveBeenCalled()
    } finally { value.dispose() }
  })

  it.each(['expectedPrincipal', 'credential'] as const)('prompts for a SQL reconnect before sending a request when %s is missing', async field => {
    const record = { ...target(), [field]: undefined, resumeWanted: false }
    const value = fixture([record])
    try {
      value.api.push(readyBackend(1))
      expect(await value.binding.scheduler.reconnect(record.id, 1)).toEqual({ status: 'prompt' })
      expect(value.api.connect).not.toHaveBeenCalled()
      expect(value.connectionTargets.get(record.id)).toMatchObject({ resumeWanted: false, lifecycle: { state: 'disconnected' } })
    } finally { value.dispose() }
  })

  it.each([false, true])('offers a dialog after a rejected reconnect only while the target remains in Explorer (removed=%s)', async removed => {
    const record = { ...target(), resumeWanted: false }
    const value = fixture([record]), reply = deferred<Awaited<ReturnType<typeof value.api.connect>>>()
    try {
      value.api.push(readyBackend(1))
      value.api.connect.mockImplementationOnce(() => reply.promise)
      const reconnect = value.binding.scheduler.reconnect(record.id, 1)
      expect(value.api.connect).toHaveBeenCalledTimes(1)
      if (removed) value.connectionTargets.removeFromExplorer(record.id)
      const error = 'The saved credential was rejected.'
      const failure = { ok: false as const, error, connectionFailure: 'credentials-required' as const }
      reply.resolve(failure)
      expect(await reconnect).toEqual(removed ? { status: 'cancelled' } : { status: 'prompt', failure })
      expect(value.api.acceptConnectionRequest).not.toHaveBeenCalled()
    } finally { value.dispose() }
  })

  it.each([false, true])('reports a failed receipt acknowledgement without attaching or retrying (ownership unknown=%s)', async unknown => {
    const record = target(), value = fixture([record])
    try {
      value.api.push(readyBackend(1))
      const query = value.documents.create('sales.sql', '', 'Sales')
      value.documents.update(query.id, { targetId: record.id, attachWanted: true })
      value.api.acceptConnectionRequest.mockResolvedValueOnce(unknown ? { ok: false, error: 'Acknowledgement unavailable.' } : { ok: true, value: { accepted: false, retained: false } })
      expect(await value.binding.scheduler.reconnect(record.id, 1)).toMatchObject({ status: 'failed' })
      expect(value.connections.isLive(id(50))).toBe(unknown)
      expect(value.documents.get(query.id)?.connectionId).toBeUndefined()
      expect(value.api.connect).toHaveBeenCalledTimes(1)
    } finally { value.dispose() }
  })

  it('hands conflicting labels to the picker before coalescing the original target and its tabs', async () => {
    const source = { ...target(), details: { autoReconnect: 'off' as const, environment: 'Production' } }
    const canonical = { ...target(), id: id(2), details: { autoReconnect: 'inherit' as const, environment: 'Test' } }
    const value = fixture([source, canonical])
    try {
      value.api.push(readyBackend(1))
      const query = value.documents.create('sales.sql', '', 'Sales')
      value.documents.update(query.id, { targetId: source.id, attachWanted: true })
      const info = { id: id(60), targetId: canonical.id, generation: 1, server: 'sql', database: 'master', serverVersion: '17',
        authentication: { principal: canonical.expectedPrincipal!, credential: canonical.credential } }
      value.api.connect.mockResolvedValue({ ok: true, value: info })
      const result = await value.binding.scheduler.reconnect(source.id, 1)
      expect(result).toMatchObject({ status: 'review', opened: { current: canonical.details, selected: source.details } })
      expect(value.api.acceptConnectionRequest).toHaveBeenCalledTimes(1)
      expect(value.connectionTargets.get(source.id)?.inExplorer).toBe(true)
      expect(value.documents.get(query.id)?.targetId).toBe(source.id)
      expect(() => value.connections.assertCheckpointReady(false)).not.toThrow()
      if (result.status !== 'review') throw new Error('Expected a connection details review')
      expect(result.opened.association?.current()).toBe(true)
      expect(() => value.connections.assertCheckpointReady()).not.toThrow()
      expect(result.opened.association?.current()).toBe(false)
    } finally { value.dispose() }
  })

  it('waits for restore, valid settings and backend-ready, then attaches only wanted queries without execution', async () => {
    const value = fixture()
    try {
      const wanted = value.documents.create('wanted.sql', 'SELECT 1', 'Sales')
      const detached = value.documents.create('detached.sql', 'SELECT 2', 'Archive')
      value.documents.update(wanted.id, { targetId: id(1), attachWanted: true })
      value.documents.update(detached.id, { targetId: id(1), attachWanted: false })
      value.api.push(readyBackend(1))
      await value.settings.load()
      expect(value.api.connect).not.toHaveBeenCalled()
      value.ready.resolve()
      await Promise.resolve()
      await value.binding.scheduler.whenIdle()
      expect(value.api.connect).toHaveBeenCalledTimes(1)
      expect(value.api.connect.mock.calls[0][1]).toMatchObject({ mode: 'background', targetId: id(1), credentialPolicy: 'preserve', credentialIntent: 'preserve' })
      expect(value.documents.get(wanted.id)).toMatchObject({ connectionId: id(50), database: 'Sales', attachWanted: true })
      expect(value.documents.get(detached.id)).toMatchObject({ connectionId: undefined, database: 'Archive', attachWanted: false })
      expect(value.api.execute).not.toHaveBeenCalled()
      value.api.push({ status: 'restarting', generation: 1, retryInMs: 0, lost: { generation: 1, reason: 'exit', connections: 1, queries: 0 } })
      value.api.push(readyBackend(2))
      await value.binding.scheduler.whenIdle()
      expect(value.api.connect).toHaveBeenCalledTimes(1)
      expect(value.connectionTargets.get(id(1))?.resumeWanted).toBe(true)
    } finally { value.dispose() }
  })

  it.each(['the automatic pass', 'Reconnect All', 'Reconnect All onto an equal server', 'Connect Folder'] as const)('brings open pages back with the server only when the user asks: %s', async by => {
    const record = target()
    // Main may prove the server is another one Explorer already has: its pages move there.
    const equal = by === 'Reconnect All onto an equal server' ? id(2) : undefined
    const value = fixture(equal ? [{ ...record, id: equal, resumeWanted: false }] : [])
    try {
      value.api.push(readyBackend(1))
      const authentication = { principal: record.expectedPrincipal!, credential: record.credential }
      const attempt = value.connections.beginConnect(connectionOptions, 1, record.id)!
      value.connections.accept({ id: id(40), targetId: record.id, generation: 1, server: 'server.example', database: 'master', serverVersion: '17', authentication }, connectionOptions, record.id, authentication, attempt)
      const monitor = value.activity.open(id(40)), store = value.queryStore.open(id(40), 'Sales'), deadlocks = value.deadlocks.open(id(40))
      value.api.push({ status: 'restarting', generation: 1, retryInMs: 0, lost: { generation: 1, reason: 'exit', connections: 1, queries: 0 } })
      value.api.push(readyBackend(2))
      expect(value.queryStore.getSnapshot().documents[store]).toMatchObject({ connectionId: id(40), disconnected: true })
      value.api.connect.mockImplementation(async (_options, context) => ({ ok: true, value: { id: id(50), targetId: equal ?? context!.targetId, generation: 2, server: 'server.example', database: 'master', serverVersion: '17', authentication } }))
      const moves = new Set<string | undefined>()
      value.documents.subscribe(() => { moves.add(value.documents.get(store)?.connectionId) })
      if (by === 'the automatic pass') { await value.settings.load(); value.ready.resolve(); await Promise.resolve() } else if (by !== 'Connect Folder') expect(value.binding.scheduler.reconnectAll(2)).toBe(1)
      else expect(value.binding.scheduler.reconnectTargets(2, [record.id])).toBe(1)
      await value.binding.scheduler.whenIdle()
      expect(value.api.connect).toHaveBeenCalledTimes(1)
      const back = by !== 'the automatic pass'
      for (const [page, name] of [[monitor, 'Activity Monitor'], [store, 'Query Store'], [deadlocks, 'Recent Deadlocks']] as const) expect(value.documents.get(page)?.connectionId === id(50), name).toBe(back)
      if (equal) expect(value.documents.get(monitor)?.targetId).toBe(equal)
      // In one step: a page left without a connection on the way would clear what it shows.
      if (back) expect([...moves].filter(connectionId => connectionId !== id(40))).toEqual([id(50)])
      expect(value.queryStore.getSnapshot().documents[store]).toMatchObject(back ? { connectionId: id(50), disconnected: false } : { connectionId: id(40), disconnected: true })
      expect(value.deadlocks.get(deadlocks)?.connectionId).toBe(back ? id(50) : id(40))
      // Opening the page again shows the one that came back, not a second beside it.
      if (back) expect([value.activity.open(id(50)), value.queryStore.open(id(50), 'Sales'), value.deadlocks.open(id(50))]).toEqual([monitor, store, deadlocks])
    } finally { value.dispose() }
  })

  it('fails closed for unreadable settings while leaving manual connection readiness independent', async () => {
    const value = fixture()
    try {
      value.api.getSettings.mockResolvedValue({ ok: false, error: 'Settings unavailable.' })
      value.api.push(readyBackend(1))
      value.ready.resolve()
      await value.settings.load()
      await Promise.resolve()
      expect(value.api.connect).not.toHaveBeenCalled()
      expect(value.connectionTargets.get(id(1))?.lifecycle.state).toBe('disconnected')
      const manual = value.binding.scheduler.beginManual()
      expect(value.connections.beginConnect(connectionOptions, 1, id(1))).toBeDefined()
      manual.dispose()
    } finally { value.dispose() }
  })

  it('invalidates a preempted background token synchronously and never accepts its late receipt over manual work', async () => {
    const value = fixture(), pending = deferred<Awaited<ReturnType<typeof value.api.connect>>>()
    try {
      value.api.connect.mockImplementation(() => pending.promise)
      value.api.push(readyBackend(1))
      await value.settings.load()
      value.ready.resolve()
      await Promise.resolve()
      const background = value.connectionTargets.operation(id(1))!
      expect(background).toBeDefined()
      const foreground = value.binding.scheduler.beginManual()
      expect(value.connectionTargets.operation(id(1))).toBeUndefined()
      expect(value.connectionTargets.get(id(1))?.resumeWanted).toBe(true)
      const manual = value.connections.beginConnect(connectionOptions, 1, id(1))!
      pending.resolve({ ok: true, value: { id: id(51), targetId: id(1), generation: 1, server: 'server.example', database: 'master', serverVersion: '17', authentication: { principal: target().expectedPrincipal! } } })
      foreground.dispose()
      await value.binding.scheduler.whenIdle()
      expect(value.connectionTargets.operation(id(1))).toBe(manual.operation)
      expect(value.api.acceptConnectionRequest).not.toHaveBeenCalled()
      expect(value.api.cancelConnectionRequests).toHaveBeenCalled()
    } finally { value.dispose() }
  })

  it('keeps an interrupted callback active until main acknowledges draining its owned credential work', async () => {
    const value = fixture(), reply = deferred<Awaited<ReturnType<typeof value.api.connect>>>()
    const drained = deferred<Awaited<ReturnType<typeof value.api.cancelConnectionRequests>>>()
    try {
      value.api.connect.mockImplementationOnce(() => reply.promise)
      value.api.cancelConnectionRequests.mockImplementationOnce(() => drained.promise)
      value.api.push(readyBackend(1))
      await value.settings.load()
      value.ready.resolve()
      await expect.poll(() => value.api.connect.mock.calls.length).toBe(1)
      const paused = value.binding.scheduler.beginManual()
      let settled = false
      const active = value.binding.scheduler.whenActiveSettled().then(() => { settled = true })
      reply.resolve({ ok: false, error: 'Canceled.', code: 'CANCELLED' })
      await Promise.resolve()
      await Promise.resolve()
      expect(value.api.cancelConnectionRequests).toHaveBeenCalledTimes(1)
      expect(settled).toBe(false)
      expect(value.connectionTargets.get(id(1))?.resumeWanted).toBe(true)
      drained.resolve({ ok: true, value: { cancelled: 1 } })
      await active
      expect(value.api.connect).toHaveBeenCalledTimes(1)
      paused.dispose()
      await value.binding.scheduler.whenIdle()
      expect(value.api.connect).toHaveBeenCalledTimes(2)
      expect(value.api.execute).not.toHaveBeenCalled()
    } finally { reply.resolve({ ok: false, error: 'Canceled.', code: 'CANCELLED' }); drained.resolve({ ok: true, value: { cancelled: 1 } }); value.dispose() }
  })

  it('defers receipts and queued servers across a busy document task, then attaches every wanted query once', async () => {
    const records = [1, 2, 3, 4, 5].map(index => ({ ...target(), id: id(index), options: { ...target().options, server: `server-${index}.example` } }))
    const value = fixture(records), busy = deferred<void>()
    type ConnectResult = Awaited<ReturnType<typeof value.api.connect>>
    const replies: ReturnType<typeof deferred<ConnectResult>>[] = []
    try {
      const wanted = records.map(record => {
        const document = value.documents.create(`wanted-${record.id}.sql`, 'SELECT 1', 'Sales')
        value.documents.update(document.id, { targetId: record.id, attachWanted: true })
        return document.id
      })
      value.api.connect.mockImplementation(() => {
        const reply = deferred<Awaited<ReturnType<typeof value.api.connect>>>()
        replies.push(reply)
        return reply.promise
      })
      const complete = (index: number) => replies[index].resolve({ ok: true, value: {
        id: id(50 + index), targetId: value.api.connect.mock.calls[index][1]!.targetId, generation: 1,
        server: 'server.example', database: 'master', serverVersion: '17', authentication: { principal: target().expectedPrincipal!, credential: target().credential }
      } })
      value.api.push(readyBackend(1))
      await value.settings.load()
      value.ready.resolve()
      await Promise.resolve()
      expect(replies).toHaveLength(2)
      const task = value.documents.runTask(() => busy.promise)
      complete(0)
      complete(1)
      await Promise.resolve()
      await Promise.resolve()
      expect(value.api.acceptConnectionRequest).not.toHaveBeenCalled()
      expect(value.api.connect).toHaveBeenCalledTimes(2)
      expect(wanted.every(document => !value.documents.get(document)?.connectionId)).toBe(true)
      busy.resolve()
      await task
      await expect.poll(() => replies.length).toBe(4)
      complete(2)
      complete(3)
      await expect.poll(() => replies.length).toBe(5)
      complete(4)
      await value.binding.scheduler.whenIdle()
      expect(value.api.connect).toHaveBeenCalledTimes(5)
      expect(value.api.acceptConnectionRequest).toHaveBeenCalledTimes(5)
      expect(wanted.map(document => value.documents.get(document)?.connectionId)).toEqual(records.map(record =>
        id(50 + value.api.connect.mock.calls.findIndex(([_options, context]) => context!.targetId === record.id))))
      expect(value.api.cancelConnectionRequests).not.toHaveBeenCalled()
      expect(value.api.execute).not.toHaveBeenCalled()
    } finally { busy.resolve(); value.dispose() }
  })

  it.each(['global policy', 'target policy', 'credential reference'] as const)('completes accepted attachment despite %s changes, manual priority and a busy document task', async change => {
    const value = fixture(), accepted = deferred<Awaited<ReturnType<typeof value.api.acceptConnectionRequest>>>(), busy = deferred<void>()
    try {
      const wanted = value.documents.create('wanted.sql', 'SELECT 1', 'Sales')
      value.documents.update(wanted.id, { targetId: id(1), attachWanted: true })
      value.api.acceptConnectionRequest.mockImplementation(() => accepted.promise)
      value.api.push(readyBackend(1))
      await value.settings.load()
      value.ready.resolve()
      await expect.poll(() => value.api.acceptConnectionRequest.mock.calls.length).toBe(1)
      expect(value.connectionTargets.get(id(1))?.lifecycle.state).toBe('connected')
      const task = value.documents.runTask(() => busy.promise), foreground = value.binding.scheduler.beginManual()
      if (change === 'global policy') await value.settings.update({ 'environment.connections.autoReconnect': false })
      else if (change === 'target policy') value.connectionTargets.setDetails(id(1), { autoReconnect: 'off' })
      else expect(value.connectionTargets.reconcileAuthentication({ id: id(50), generation: 1 }, { principal: target().expectedPrincipal!, credential: { ...target().credential!, revision: id(202) } })).toBe(true)
      accepted.resolve({ ok: true, value: { accepted: true, retained: true } })
      await Promise.resolve()
      await Promise.resolve()
      expect(value.documents.get(wanted.id)?.connectionId).toBeUndefined()
      expect(value.api.cancelConnectionRequests).not.toHaveBeenCalled()
      busy.resolve()
      await task
      await value.binding.scheduler.whenIdle()
      expect(value.documents.get(wanted.id)).toMatchObject({ connectionId: id(50), database: 'Sales', attachWanted: true })
      foreground.dispose()
      expect(value.api.connect).toHaveBeenCalledTimes(1)
    } finally { accepted.resolve({ ok: true, value: { accepted: true, retained: true } }); busy.resolve(); value.dispose() }
  })

  it.each(['SQL_ERROR', 'CONNECTION_LOST'] as const)('does not retry a completed %s failure whose reply was preempted by manual work', async code => {
    const value = fixture(), reply = deferred<Awaited<ReturnType<typeof value.api.connect>>>()
    try {
      value.api.connect.mockImplementation(() => reply.promise)
      value.api.push(readyBackend(1))
      await value.settings.load()
      value.ready.resolve()
      await Promise.resolve()
      reply.resolve({ ok: false, error: 'The database or transport is unavailable.', code, ...code === 'SQL_ERROR' ? { details: { number: 4060, state: 1, class: 11 } } : {} })
      const foreground = value.binding.scheduler.beginManual()
      foreground.dispose()
      await value.binding.scheduler.whenIdle()
      expect(value.api.connect).toHaveBeenCalledTimes(1)
      expect(value.api.acceptConnectionRequest).not.toHaveBeenCalled()
    } finally { reply.resolve({ ok: false, error: 'Canceled.', code: 'CANCELLED' }); value.dispose() }
  })

  it.each([false, true])('redirects accepted startup work to its canonical target while busy, respecting source removal=%s', async removeSource => {
    const value = fixture([target(), { ...target(), id: id(2) }]), accepted = deferred<Awaited<ReturnType<typeof value.api.acceptConnectionRequest>>>(), busy = deferred<void>()
    try {
      const wanted = value.documents.create('source-wanted.sql', 'SELECT 1', 'Sales')
      value.documents.update(wanted.id, { targetId: id(1), attachWanted: true })
      const canonical = { id: id(60), generation: 1, server: 'server.example', database: 'master', serverVersion: '17', targetId: id(2),
        authentication: { principal: target().expectedPrincipal!, credential: target().credential } }
      const manual = value.connections.beginConnect(connectionOptions, 1, id(2))!
      expect(value.connections.accept(canonical, connectionOptions, id(2), canonical.authentication, manual)).toEqual({ status: 'accepted' })
      value.api.connect.mockResolvedValue({ ok: true, value: canonical })
      value.api.acceptConnectionRequest.mockImplementation(() => accepted.promise)
      value.api.push(readyBackend(1))
      await value.settings.load()
      value.ready.resolve()
      await expect.poll(() => value.api.acceptConnectionRequest.mock.calls.length).toBe(1)
      expect(value.connectionTargets.get(id(1))?.lifecycle.state).toBe('disconnected')
      expect(value.documents.get(wanted.id)?.targetId).toBe(id(1))
      const task = value.documents.runTask(() => busy.promise)
      if (removeSource) expect(value.connectionTargets.removeFromExplorer(id(1))).toBe(true)
      accepted.resolve({ ok: true, value: { accepted: true, retained: true } })
      await Promise.resolve()
      expect(value.documents.get(wanted.id)?.connectionId).toBeUndefined()
      busy.resolve()
      await task
      await value.binding.scheduler.whenIdle()
      if (removeSource) {
        expect(value.documents.get(wanted.id)).toMatchObject({ targetId: id(1), connectionId: undefined, attachWanted: true })
        expect(value.api.cancelConnectionRequests).toHaveBeenCalledTimes(1)
      } else {
        expect(value.documents.get(wanted.id)).toMatchObject({ targetId: id(2), connectionId: id(60), database: 'Sales', attachWanted: true })
        expect(value.connectionTargets.get(id(1))?.inExplorer).toBeFalsy()
        expect(value.api.cancelConnectionRequests).not.toHaveBeenCalled()
      }
      expect(value.connections.isLive(id(60))).toBe(true)
      expect(value.api.connect).toHaveBeenCalledTimes(1)
      expect(value.api.execute).not.toHaveBeenCalled()
    } finally { accepted.resolve({ ok: true, value: { accepted: true, retained: true } }); busy.resolve(); value.dispose() }
  })

  it('respects explicit disconnect while an adopted receipt waits for acceptance', async () => {
    const value = fixture(), accepted = deferred<Awaited<ReturnType<typeof value.api.acceptConnectionRequest>>>()
    try {
      const wanted = value.documents.create('wanted.sql', 'SELECT 1', 'Sales')
      value.documents.update(wanted.id, { targetId: id(1), attachWanted: true })
      value.api.acceptConnectionRequest.mockImplementation(() => accepted.promise)
      value.api.push(readyBackend(1))
      await value.settings.load()
      value.ready.resolve()
      await expect.poll(() => value.api.acceptConnectionRequest.mock.calls.length).toBe(1)
      const disconnect = value.connectionTargets.beginDisconnect(id(1), id(300))!
      value.connectionTargets.completeDisconnect(disconnect)
      accepted.resolve({ ok: true, value: { accepted: true, retained: true } })
      await value.binding.scheduler.whenIdle()
      expect(value.documents.get(wanted.id)?.connectionId).toBeUndefined()
      expect(value.connectionTargets.get(id(1))).toMatchObject({ resumeWanted: false, lifecycle: { state: 'disconnected' } })
      expect(value.api.cancelConnectionRequests).toHaveBeenCalledTimes(1)
      expect(value.api.connect).toHaveBeenCalledTimes(1)
    } finally { accepted.resolve({ ok: true, value: { accepted: true, retained: true } }); value.dispose() }
  })

  it('lets a failed manual reconnect supersede its exact target while unrelated interrupted servers resume', async () => {
    const records = [1, 2, 3].map(index => ({ ...target(), id: id(index), options: { ...target().options, server: `server-${index}.example` } }))
    const value = fixture(records)
    type ConnectResult = Awaited<ReturnType<typeof value.api.connect>>
    const first = deferred<ConnectResult>(), second = deferred<ConnectResult>()
    try {
      const wanted = records.map(record => {
        const document = value.documents.create(`wanted-${record.id}.sql`, 'SELECT 1', 'Sales')
        value.documents.update(document.id, { targetId: record.id, attachWanted: true })
        return document.id
      })
      const calls = new Map<string, number>()
      const result = (targetId: string, handle: number): ConnectResult => ({ ok: true, value: {
        id: id(handle), targetId, generation: 1, server: 'server.example', database: 'master', serverVersion: '17',
        authentication: { principal: target().expectedPrincipal!, credential: target().credential }
      } })
      value.api.connect.mockImplementation(async (_options, context) => {
        const targetId = context!.targetId!, count = (calls.get(targetId) ?? 0) + 1
        calls.set(targetId, count)
        if (targetId === id(1)) return first.promise
        if (targetId === id(2) && count === 1) return second.promise
        return result(targetId, targetId === id(2) ? 52 : 53)
      })
      value.api.push(readyBackend(1))
      await value.settings.load()
      value.ready.resolve()
      await Promise.resolve()
      expect(calls.get(id(1))).toBe(1)
      expect(calls.get(id(2))).toBe(1)
      const foreground = value.binding.scheduler.beginManual()
      // ConnectDialog hands only the selected exact target to the manual attempt.
      value.binding.scheduler.cancel(id(1))
      const manual = value.connections.beginConnect({ ...connectionOptions, server: records[0].options.server }, 1, id(1))!
      value.connections.failAttempt(manual, 'credentials-required')
      first.resolve(result(id(1), 50))
      second.resolve(result(id(2), 51))
      foreground.dispose()
      await value.binding.scheduler.whenIdle()
      expect(calls).toEqual(new Map([[id(2), 2], [id(1), 1], [id(3), 1]]))
      expect(value.connectionTargets.get(id(1))).toMatchObject({ resumeWanted: true, lifecycle: { state: 'disconnected', reason: 'credentials-required' } })
      expect(value.documents.get(wanted[0])?.connectionId).toBeUndefined()
      expect(value.documents.get(wanted[1])?.connectionId).toBe(id(52))
      expect(value.documents.get(wanted[2])?.connectionId).toBe(id(53))
      expect(value.api.execute).not.toHaveBeenCalled()
    } finally { first.resolve({ ok: false, error: 'Canceled.' }); second.resolve({ ok: false, error: 'Canceled.' }); value.dispose() }
  })
})
