import { describe, expect, it, vi } from 'vitest'
import type { BigQueryConnectionOptions, ConnectionInfo, ConnectionOptions } from '../src/shared/contracts'
import { ConnectionService, detailsOf } from '../src/renderer/src/services/connections'
import { acceptConnectionReceipt, acceptInteractiveConnection } from '../src/renderer/src/services/connection-receipts'
import { deferred } from './fixtures/documents'
import { bigQueryTargetOptions, type BigQueryTargetOptions, type SqlServerTargetOptions } from '../src/shared/connection-targets'

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
const options: ConnectionOptions = { server: 'sql-prod-01', database: 'Sales', authentication: 'sql', username: 'alex', password: 'sample', trustServerCertificate: false }
const info = (targetId: string, handle = id(50)): ConnectionInfo => ({ id: handle, targetId, generation: 1, server: 'sql-prod-01', database: 'Sales', serverVersion: '17', authentication: { principal: { provider: 'sqlserver', authentication: 'sql', id: 'alex' } } })
function fixture() {
  const connections = new ConnectionService()
  const attempt = connections.beginConnect(options, 1, id(1))!
  const api = { acceptConnectionRequest: vi.fn(async (_id: string) => ({ ok: true as const, value: { accepted: true, retained: true } })), cancelConnectionRequests: vi.fn(async (_ids: string[]) => ({ ok: true })) }
  return { connections, attempt, api, info: info(id(1)), options, details: detailsOf(options), requestId: id(100) }
}

describe('authenticated connection receipt adoption', () => {
  it('waits for ownership acknowledgement without applying selected details or executing a query', async () => {
    const setup = fixture(), pending = deferred<Awaited<ReturnType<typeof setup.api.acceptConnectionRequest>>>()
    setup.api.acceptConnectionRequest.mockImplementation(() => pending.promise)
    const accepting = acceptConnectionReceipt(setup)
    expect(setup.connections.isLive(setup.info.id)).toBe(true)
    pending.resolve({ ok: true, value: { accepted: true, retained: true } })
    expect(await accepting).toMatchObject({ targetId: id(1), id: setup.info.id })
    expect(setup.api.cancelConnectionRequests).not.toHaveBeenCalled()
  })

  it('rejects a legacy or stale UI receipt through its request owner instead of disconnecting its handle', async () => {
    const setup = fixture()
    expect(await acceptConnectionReceipt({ ...setup, info: { ...setup.info, authentication: undefined } })).toBeUndefined()
    expect(setup.api.acceptConnectionRequest).not.toHaveBeenCalled()
    expect(setup.api.cancelConnectionRequests).toHaveBeenCalledWith([setup.requestId])
    expect(setup.connections.getSnapshot()).toEqual([])
    const stale = fixture()
    expect(await acceptConnectionReceipt({ ...stale, current: () => false })).toBeUndefined()
    expect(stale.api.cancelConnectionRequests).toHaveBeenCalledWith([stale.requestId])
  })

  it('marks loss only when main proves the returned handle was not retained', async () => {
    const setup = fixture()
    setup.api.acceptConnectionRequest.mockResolvedValue({ ok: true, value: { accepted: false, retained: false } })
    expect(await acceptConnectionReceipt(setup)).toBeUndefined()
    expect(setup.connections.get(id(1))?.lifecycle).toEqual({ state: 'lost', reason: 'cancelled' })
    expect(setup.connections.connectionTargets.get(id(1))?.resumeWanted).toBe(true)
    const shared = fixture()
    shared.api.acceptConnectionRequest.mockResolvedValue({ ok: true, value: { accepted: false, retained: true } })
    expect(await acceptConnectionReceipt(shared)).toBeUndefined()
    expect(shared.connections.isLive(shared.info.id)).toBe(true)
  })

  it('does not infer shared handle loss from a failed or unknown acknowledgement', async () => {
    const setup = fixture()
    const api = { ...setup.api, acceptConnectionRequest: vi.fn(async () => ({ ok: false as const, error: 'Receipt response unavailable.' })) }
    await expect(acceptConnectionReceipt({ ...setup, api })).rejects.toThrow('Receipt response unavailable.')
    expect(setup.connections.isLive(setup.info.id)).toBe(true)
  })

  it('persists explicit Stop only when main proves the adopted transport had no retaining caller', async () => {
    const setup = fixture(), pending = deferred<Awaited<ReturnType<typeof setup.api.acceptConnectionRequest>>>()
    setup.api.acceptConnectionRequest.mockImplementation(() => pending.promise)
    let stopped = false
    const accepting = acceptConnectionReceipt({ ...setup, current: () => !stopped, explicitlyCancelled: () => stopped })
    stopped = true
    pending.resolve({ ok: true, value: { accepted: false, retained: false } })
    expect(await accepting).toBeUndefined()
    expect(setup.connections.connectionTargets.get(id(1))).toMatchObject({ resumeWanted: false, inExplorer: false, lifecycle: { state: 'disconnected' } })
    const joined = fixture(), accepted = deferred<Awaited<ReturnType<typeof joined.api.acceptConnectionRequest>>>()
    joined.api.acceptConnectionRequest.mockImplementation(() => accepted.promise)
    stopped = false
    const sharing = acceptConnectionReceipt({ ...joined, current: () => !stopped, explicitlyCancelled: () => stopped })
    stopped = true
    accepted.resolve({ ok: true, value: { accepted: false, retained: true } })
    expect(await sharing).toBeUndefined()
    expect(joined.connections.connectionTargets.get(id(1))).toMatchObject({ resumeWanted: true, inExplorer: true, lifecycle: { state: 'connected' } })
  })

  it('cannot continue after backend loss or a document-close lock changes while acknowledgement awaits', async () => {
    const setup = fixture(), pending = deferred<Awaited<ReturnType<typeof setup.api.acceptConnectionRequest>>>()
    setup.api.acceptConnectionRequest.mockImplementation(() => pending.promise)
    let current = true
    const accepting = acceptConnectionReceipt({ ...setup, current: () => current })
    current = false
    setup.connections.markLostBefore(2)
    pending.resolve({ ok: true, value: { accepted: true, retained: true } })
    expect(await accepting).toBeUndefined()
    expect(setup.connections.get(id(1))?.lifecycle?.state).toBe('lost')
  })

  it('cannot continue when an authoritative binding revision changes before acknowledgement, even on the same handle', async () => {
    const setup = fixture(), pending = deferred<Awaited<ReturnType<typeof setup.api.acceptConnectionRequest>>>()
    setup.api.acceptConnectionRequest.mockImplementation(() => pending.promise)
    const accepting = acceptConnectionReceipt(setup)
    expect(setup.connections.bindingRevision({ id: setup.info.id, generation: 1 })).toBe(0)
    setup.connections.bindingsChanged({ generation: 1, changes: [{ targetId: id(1), handle: { id: setup.info.id, generation: 1 }, revision: 1,
      options: setup.connections.connectionTargets.get(id(1))!.options as SqlServerTargetOptions, authentication: setup.info.authentication! }] })
    pending.resolve({ ok: true, value: { accepted: true, retained: true } })
    expect(await accepting).toBeUndefined()
    expect(setup.connections.bindingRevision({ id: setup.info.id, generation: 1 })).toBe(1)
    expect(setup.connections.isLive(setup.info.id)).toBe(true)
  })

  it('updates remembered credential references on already-live reuse only with main explicit proof', async () => {
    const setup = fixture()
    await acceptConnectionReceipt(setup)
    const first = setup.connections.connectionTargets.get(id(1))!
    const reference = { profileId: id(200), revision: id(201) }
    const attempt = setup.connections.beginConnect(options, 1, id(2))!
    const changed = { ...info(id(1)), authentication: { ...setup.info.authentication!, credential: reference }, credentialUpdated: true as const }
    expect(await acceptConnectionReceipt({ ...setup, attempt, info: changed })).toMatchObject({ targetId: id(1), reused: true })
    expect(setup.connections.connectionTargets.get(id(1))?.credential).toEqual(reference)
    expect(first.credential).toBeUndefined()
    const unchanged = setup.connections.beginConnect(options, 1, id(3))!
    expect(await acceptConnectionReceipt({ ...setup, attempt: unchanged, info: { ...changed, credentialUpdated: undefined, authentication: { ...changed.authentication, credential: null } } })).toBeDefined()
    expect(setup.connections.connectionTargets.get(id(1))?.credential).toEqual(reference)
  })

  it('keeps a connect that main reuses for a live twin out of Explorer, and shows one main accepts as its own', async () => {
    const setup = fixture()
    await acceptConnectionReceipt(setup)
    const explorer = () => setup.connections.connectionTargets.getSnapshot().filter(target => target.inExplorer).map(target => target.id)
    const reusing = setup.connections.beginConnect(options, 1, id(2))!
    expect(explorer()).toEqual([id(1)])
    expect(await acceptConnectionReceipt({ ...setup, attempt: reusing, info: info(id(1)) })).toMatchObject({ targetId: id(1), reused: true })
    expect(explorer()).toEqual([id(1)])
    const distinct = setup.connections.beginConnect(options, 1, id(3))!
    expect(explorer()).toEqual([id(1)])
    expect(await acceptConnectionReceipt({ ...setup, attempt: distinct, info: { ...info(id(3), id(51)), authentication: { principal: { provider: 'sqlserver', authentication: 'sql', id: 'blake' } } } })).toMatchObject({ targetId: id(3) })
    expect(explorer()).toEqual([id(1), id(3)])
    // Settings no live target has still show their provisional root while connecting.
    setup.connections.beginConnect({ ...options, database: 'Billing' }, 1, id(4))
    expect(explorer()).toEqual([id(1), id(3), id(4)])
  })

  it('moves a live BigQuery target to the default dataset main set, keeping a connect to another dataset out of Explorer', async () => {
    const bigQuery: BigQueryConnectionOptions = { provider: 'bigquery', project: 'varia-alpha', dataset: 'sales', authentication: 'gcloud' }
    const principal = { provider: 'bigquery' as const, project: 'varia-alpha', principal: 'bigquery:user:ada@example.com' }
    const bigQueryInfo = (targetId: string): ConnectionInfo => ({ id: id(60), targetId, generation: 1, server: 'varia-alpha', database: 'sales', serverVersion: 'BigQuery', providerId: 'bigquery', authentication: { principal } })
    const setup = fixture(), connections = setup.connections
    const first = connections.beginConnect(bigQuery, 1, id(5))!
    await acceptConnectionReceipt({ ...setup, attempt: first, options: bigQuery, details: detailsOf(bigQuery), info: bigQueryInfo(id(5)) })
    const finance = connections.beginConnect({ ...bigQuery, dataset: 'finance' }, 1, id(6))!
    expect(connections.connectionTargets.get(id(6))?.inExplorer).toBe(false)
    const change = (options: BigQueryTargetOptions, revision = 1) => ({ generation: 1, changes: [{ targetId: id(5), handle: { id: id(60), generation: 1 }, revision, options, authentication: { principal } }] })
    // Another project is not a dataset change.
    expect(connections.bindingsChanged(change(bigQueryTargetOptions({ ...bigQuery, project: 'varia-beta', dataset: 'finance' })))).toBe(false)
    // Nor is another location or billing cap: a BigQuery change may move only the dataset.
    expect(connections.bindingsChanged(change(bigQueryTargetOptions({ ...bigQuery, dataset: 'finance', location: 'EU' })))).toBe(false)
    expect(connections.bindingsChanged(change(bigQueryTargetOptions({ ...bigQuery, dataset: 'finance', maximumBytesBilled: 1_000_000 })))).toBe(false)
    expect(connections.bindingsChanged(change(bigQueryTargetOptions({ ...bigQuery, dataset: 'finance' })))).toBe(true)
    expect(connections.connectionTargets.get(id(5))?.options).toMatchObject({ dataset: 'finance' })
    expect(connections.get(id(60))?.database).toBe('finance')
    expect(await acceptConnectionReceipt({ ...setup, attempt: finance, options: bigQuery, details: detailsOf(bigQuery), info: { ...bigQueryInfo(id(5)), database: 'finance' } })).toMatchObject({ targetId: id(5), reused: true })
    expect(connections.connectionTargets.get(id(5))?.inExplorer).toBe(true)
    expect(connections.connectionTargets.get(id(6))?.inExplorer ?? false).toBe(false)
  })

  it('drops a hidden twin connect on failure, cancellation or backend loss, and shows the offline target main chose for it', async () => {
    const bigQuery: BigQueryConnectionOptions = { provider: 'bigquery', project: 'varia-alpha', dataset: 'sales', authentication: 'gcloud' }
    const principal = { provider: 'bigquery' as const, project: 'varia-alpha', principal: 'bigquery:user:ada@example.com' }
    const answer = (targetId: string, handle: string, database: string): ConnectionInfo => ({ id: handle, targetId, generation: 1, server: 'varia-alpha', database, serverVersion: 'BigQuery', providerId: 'bigquery', authentication: { principal } })
    const setup = fixture(), connections = setup.connections, registry = connections.connectionTargets
    const adopt = (attempt: NonNullable<ReturnType<typeof connections.beginConnect>>, options: BigQueryConnectionOptions, info: ConnectionInfo) =>
      acceptConnectionReceipt({ ...setup, attempt, options, details: detailsOf(options), info })
    const finance = { ...bigQuery, dataset: 'finance' }
    // A finance root, disconnected, and a live sales root of the same project and account.
    await adopt(connections.beginConnect(finance, 1, id(7))!, finance, answer(id(7), id(61), 'finance'))
    connections.disconnected(id(61))
    await adopt(connections.beginConnect(bigQuery, 1, id(5))!, bigQuery, answer(id(5), id(60), 'sales'))
    const explorer = () => registry.getSnapshot().filter(target => target.inExplorer).map(target => target.id).sort()
    const shown = explorer()
    expect(shown).toEqual(expect.arrayContaining([id(5), id(7)]))
    // Failure and Stop remove the hidden target without it ever showing.
    const failing = connections.beginConnect(finance, 1, id(8))!
    expect(registry.get(id(8))?.inExplorer).toBe(false)
    connections.failAttempt(failing, 'network')
    expect(registry.get(id(8))).toBeUndefined()
    const stopped = connections.beginConnect(finance, 1, id(9))!
    connections.cancelAttempt(stopped)
    expect(registry.get(id(9))).toBeUndefined()
    expect(explorer()).toEqual(shown)
    // Main's offline affinity answers with the disconnected finance root: it reconnects and the hidden target goes.
    const redirected = connections.beginConnect(finance, 1, id(10))!
    expect(await adopt(redirected, finance, answer(id(7), id(62), 'finance'))).toMatchObject({ targetId: id(7), reused: true, sourceTargetId: id(10) })
    expect(registry.get(id(7))?.lifecycle).toMatchObject({ state: 'connected', handle: { id: id(62) } })
    expect(registry.get(id(10))).toBeUndefined()
    expect(explorer()).toEqual(shown)
    // Backend loss mid-connect leaves the hidden target lost, never in Explorer, until pruning collects it.
    connections.beginConnect({ ...bigQuery, dataset: 'marketing' }, 1, id(11))
    connections.markLostBefore(2)
    expect(registry.get(id(11))).toMatchObject({ inExplorer: false, lifecycle: { state: 'lost' } })
    registry.pruneUnreferenced(new Set(registry.getSnapshot().filter(target => target.inExplorer).map(target => target.id)))
    expect(registry.get(id(11))).toBeUndefined()
  })

  it('uses verified offline affinity to retain the old target while reconciling an explicit vault change', async () => {
    const setup = fixture(), before = { profileId: id(200), revision: id(201) }, after = { profileId: id(200), revision: id(202) }
    await acceptConnectionReceipt({ ...setup, info: { ...setup.info, login: 'Friendly account', authentication: { ...setup.info.authentication!, credential: before } } })
    setup.connections.disconnected(setup.info.id)
    const attempt = setup.connections.beginConnect(options, 1, id(3))!
    const changed = { ...info(id(1), id(51)), login: 'Friendly account', authentication: { ...setup.info.authentication!, credential: after }, credentialUpdated: true as const }
    expect(await acceptConnectionReceipt({ ...setup, attempt, info: changed })).toMatchObject({ targetId: id(1), reused: true, sourceTargetId: id(3) })
    expect(setup.connections.connectionTargets.getSnapshot()).toHaveLength(1)
    expect(setup.connections.connectionTargets.get(id(1))?.credential).toEqual(after)
    expect(setup.connections.get(id(1))?.login).toBe('Friendly account')
  })

  it('interactive connect waits for a busy main-window document task before accepting the receipt', async () => {
    const setup = fixture()
    let busy = true
    const listeners = new Set<() => void>()
    const documents = {
      getSnapshot: () => ({ documents: [], activeId: '', busy }),
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
    }
    const controller = new AbortController()
    const pending = acceptInteractiveConnection({ ...setup, documents, signal: controller.signal })
    await Promise.resolve()
    // While documents are busy, the receipt is neither accepted nor cancelled yet.
    expect(setup.api.acceptConnectionRequest).not.toHaveBeenCalled()
    expect(setup.api.cancelConnectionRequests).not.toHaveBeenCalled()
    busy = false
    for (const listener of [...listeners]) listener()
    const opened = await pending
    expect(opened).toMatchObject({ targetId: id(1), id: setup.info.id })
    expect(setup.api.acceptConnectionRequest).toHaveBeenCalledWith(setup.requestId)
    expect(setup.api.cancelConnectionRequests).not.toHaveBeenCalled()
  })

  it('interactive connect cancels cleanly if Stop aborts while waiting for busy documents, and returns undefined on non-abort decline', async () => {
    const aborted = fixture()
    const busyDocs = { getSnapshot: () => ({ documents: [], activeId: '', busy: true }), subscribe: () => () => {} }
    const controller = new AbortController()
    const waiting = acceptInteractiveConnection({ ...aborted, documents: busyDocs, signal: controller.signal })
    controller.abort()
    expect(await waiting).toBeUndefined()
    expect(aborted.api.cancelConnectionRequests).toHaveBeenCalledWith([aborted.requestId])
    expect(aborted.api.acceptConnectionRequest).not.toHaveBeenCalled()

    const declined = fixture()
    declined.api.acceptConnectionRequest.mockResolvedValueOnce({ ok: true, value: { accepted: false, retained: false } })
    const idleDocs = { getSnapshot: () => ({ documents: [], activeId: '', busy: false }), subscribe: () => () => {} }
    const liveSignal = new AbortController().signal
    expect(await acceptInteractiveConnection({ ...declined, documents: idleDocs, signal: liveSignal })).toBeUndefined()
    expect(liveSignal.aborted).toBe(false)
  })

  it('interactive connect returns undefined and abandons association if the connection drops during a post-receipt busy wait', async () => {
    const setup = fixture()
    let busy = false
    const listeners = new Set<() => void>()
    const documents = {
      getSnapshot: () => ({ documents: [], activeId: '', busy }),
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
    }
    const pendingAck = deferred<Awaited<ReturnType<typeof setup.api.acceptConnectionRequest>>>()
    setup.api.acceptConnectionRequest.mockImplementationOnce(() => pendingAck.promise)
    const controller = new AbortController()
    const connecting = acceptInteractiveConnection({ ...setup, documents, signal: controller.signal })
    await Promise.resolve()
    // Documents become busy while acceptConnectionRequest is in flight, forcing the post-receipt idle wait.
    busy = true
    pendingAck.resolve({ ok: true, value: { accepted: true, retained: true } })
    await Promise.resolve()
    await Promise.resolve()
    // Connection drops before the document task finishes.
    setup.connections.disconnected(setup.info.id)
    busy = false
    for (const listener of [...listeners]) listener()
    expect(await connecting).toBeUndefined()
    expect(setup.connections.isLive(setup.info.id)).toBe(false)
  })
})
