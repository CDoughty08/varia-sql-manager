import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ConnectionOpenService } from '../src/main/connection-open'
import { ConnectionAuthenticationGuard } from '../src/main/connection-authentication'
import { ConnectionStore } from '../src/main/connection-store'
import { SavedPasswordStore } from '../src/main/saved-passwords'
import { BigQueryConnectionStore } from '../src/main/bigquery-connection-store'
import { BigQueryKeyFiles } from '../src/main/bigquery-credentials'
import { connectionHistory } from '../src/main/connection-history'
import { BackendError } from '../src/main/backend/errors'
import { testCipher } from '../src/main/secret-cipher'
import type { BackendConnectionHandle } from '../src/shared/connection-targets'
import type { ConnectionBindingsChanged } from '../src/shared/connection-bindings'
import type { BigQueryConnectionOptions, ConnectionInfo } from '../src/shared/contracts'

const options: BigQueryConnectionOptions = { provider: 'bigquery', project: 'varia-alpha', dataset: 'sales', authentication: 'gcloud' }
const ada = 'bigquery:user:ada@example.com'
const directories: string[] = []
const services: ConnectionOpenService[] = []
afterEach(async () => {
  services.splice(0).forEach(service => service.reset())
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})
const answer = (generation: number, principalId: string | null): ConnectionInfo => ({ id: randomUUID(), generation, server: 'varia-alpha', database: 'sales', serverVersion: 'BigQuery', login: 'ada@example.com', providerId: 'bigquery', ...principalId ? { principalId } : {} })

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'varia-bigquery-open-'))
  directories.push(directory)
  const authentication = new ConnectionAuthenticationGuard(), savedPasswords = new SavedPasswordStore(join(directory, 'saved.json'), testCipher())
  const bigQuery = new BigQueryConnectionStore(join(directory, 'bigquery-connections.json'), new BigQueryKeyFiles())
  const connections = connectionHistory(new ConnectionStore(join(directory, 'connections.json')), bigQuery)
  let principal: string | null = ada
  const open = vi.fn(async (_params: unknown, generation: number, _signal: AbortSignal) => answer(generation, principal))
  const close = vi.fn(async (_handle: BackendConnectionHandle) => ({ disconnected: true }))
  const setBigQueryDataset = vi.fn(async (_handle: BackendConnectionHandle, dataset: string | undefined) => ({ dataset: dataset ?? '' }))
  const bindingsChanged = vi.fn((_event: ConnectionBindingsChanged) => {})
  const service = new ConnectionOpenService({ authentication, savedPasswords, connections, open, close, generation: () => 1, bindingsChanged, setBigQueryDataset })
  services.push(service)
  const request = (extra: Record<string, unknown> = {}) => ({ requestId: randomUUID(), targetId: randomUUID(), credentialPolicy: 'preserve', ...extra })
  return { service, open, close, authentication, bigQuery, request, setBigQueryDataset, bindingsChanged, signInAs: (value: string | null) => { principal = value } }
}

describe('BigQuery connections through the connection owner', () => {
  it('opens a BigQuery target, pins the verified Google account to it, and records the connect in BigQuery\'s history', async () => {
    const { service, open, authentication, bigQuery, request } = await fixture()
    const context = request()
    const result = await service.connect(options, context)
    expect(result).toMatchObject({ ok: true, value: { providerId: 'bigquery', authentication: { principal: { provider: 'bigquery', project: 'varia-alpha', principal: ada } } } })
    expect(open).toHaveBeenCalledTimes(1)
    // The backend got BigQuery's options as validated (main adds the credential material where it sends them).
    expect(open.mock.calls[0]![0]).toMatchObject(options)
    expect(authentication.resolve(context.targetId)?.expectedPrincipal).toEqual({ provider: 'bigquery', project: 'varia-alpha', principal: ada })
    expect((await bigQuery.load()).library.profiles).toEqual([expect.objectContaining({ options, lastConnected: expect.any(String) })])
  })

  it('records an explicit reconnect in History while preserving the saved BigQuery settings', async () => {
    const { service, bigQuery, request } = await fixture()
    const context = request(), settings = { ...options, displayName: 'Saved name', costThreshold: 5, costPrompt: false }
    expect(await service.connect(settings, context)).toMatchObject({ ok: true })
    await service.accept(context.requestId)
    const before = (await bigQuery.load()).library.profiles[0]
    service.reset()
    const reconnect = () => service.connect(options, { ...request(), targetId: context.targetId, mode: 'background', recordRecent: true, autoReconnect: 'off' })
    const again = await reconnect()
    expect(again).toMatchObject({ ok: true })
    const after = (await bigQuery.load()).library.profiles[0]
    expect(after.lastConnected! > before.lastConnected!).toBe(true)
    expect(after).toEqual({ ...before, lastConnected: after.lastConnected })
    service.reset()
    await bigQuery.remove(after.id)
    expect(await reconnect()).toMatchObject({ ok: true })
    expect((await bigQuery.load()).library.profiles).toEqual([expect.objectContaining({ autoReconnect: 'off', lastConnected: expect.any(String) })])
  })

  it('refuses another account on a pinned target and closes the handle it opened', async () => {
    const { service, close, request, signInAs } = await fixture()
    const context = request()
    expect(await service.connect(options, context)).toMatchObject({ ok: true })
    await service.accept(context.requestId)
    service.reset({ replaceRenderer: true })
    service.retainTargets([context.targetId])
    signInAs('bigquery:user:grace@example.com')
    const again = await service.connect(options, { ...request(), targetId: context.targetId, mode: 'background', expectedPrincipal: { provider: 'bigquery', project: 'varia-alpha', principal: ada } })
    expect(again).toMatchObject({ ok: false, connectionFailure: 'identity-changed' })
    expect(close).toHaveBeenCalled()
  })

  it('refuses an answer whose Google account could not be verified', async () => {
    const { service, close, request, signInAs } = await fixture()
    signInAs(null)
    const result = await service.connect(options, request())
    expect(result).toMatchObject({ ok: false, connectionFailure: 'identity-changed' })
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('keeps no password for BigQuery: Remember password and a credential reference are refused before signing in', async () => {
    const { service, open, request } = await fixture()
    expect(await service.connect(options, request({ remember: true }))).toMatchObject({ ok: false, connectionFailure: 'credentials-required' })
    expect(await service.connect(options, request({ credentialPolicy: 'remember' }))).toMatchObject({ ok: false, connectionFailure: 'credentials-required' })
    // A background reconnect needs the account it is pinned to.
    expect(await service.connect(options, request({ mode: 'background' }))).toMatchObject({ ok: false })
    // An expected account of another project is another connection.
    expect(await service.connect(options, request({ expectedPrincipal: { provider: 'bigquery', project: 'varia-beta', principal: ada } }))).toMatchObject({ ok: false, connectionFailure: 'identity-changed' })
    expect(open).not.toHaveBeenCalled()
  })

  it('maps BigQuery\'s failures to the target lifecycle: Google unreachable is a network failure, not backend loss', async () => {
    const { service, open, request } = await fixture()
    open.mockRejectedValueOnce(new BackendError('CONNECTION_LOST', 'BigQuery could not be reached.'))
    expect(await service.connect(options, request())).toMatchObject({ ok: false, connectionFailure: 'network' })
    open.mockRejectedValueOnce(new BackendError('AUTH_EXPIRED', 'Your Google sign-in has expired.'))
    expect(await service.connect(options, request())).toMatchObject({ ok: false, connectionFailure: 'sign-in-required' })
    open.mockRejectedValueOnce(new BackendError('AUTH_KEY_FILE', 'The key file could not be read.'))
    expect(await service.connect(options, request())).toMatchObject({ ok: false, connectionFailure: 'credentials-required' })
  })

  it('loads the project\'s datasets through the owner with BigQuery\'s options', async () => {
    const { service, request } = await fixture()
    const load = vi.fn(async (_options: unknown) => [{ name: 'sales', isSystem: false, isSnapshot: false, location: 'EU' }])
    const result = await service.databases(options, request(), load)
    expect(result).toMatchObject({ ok: true, value: [{ name: 'sales', location: 'EU' }] })
    expect(load.mock.calls[0]![0]).toMatchObject(options)
  })

  it('deduplicates equivalent live BigQuery connections, exposes verified live handles, and claims only matching target migrated projects', async () => {
    const { service, open, close, bigQuery, request } = await fixture()
    const first = request(), otherTarget = randomUUID()
    await bigQuery.addMigratedTargetProjects(first.targetId, ['varia-beta', 'bigquery-public-data'])
    await bigQuery.addMigratedTargetProjects(otherTarget, ['other-only-project'])
    const firstResult = await service.connect(options, first)
    expect(firstResult).toMatchObject({ ok: true })
    const liveId = (firstResult as { ok: true; value: ConnectionInfo }).value.id
    await service.accept(first.requestId)
    // Main exposes the verified live BigQuery handle and live principals for star IPC and bulk validation.
    expect(service.bigQueryHandle(liveId)).toEqual({ principal: ada, billingProject: 'varia-alpha' })
    expect(service.bigQueryHandle(randomUUID())).toBeUndefined()
    expect([...service.liveBigQueryPrincipals()]).toEqual([ada])
    // Only the matching target's migrated projects were claimed; the other target's remain untouched.
    expect(await bigQuery.loadStarredProjects()).toEqual({ byPrincipal: { [ada]: ['varia-beta', 'bigquery-public-data'] } })
    expect((await bigQuery.load()).library.migratedTargets).toEqual([{ targetId: otherTarget, projects: ['other-only-project'] }])
    // Connecting again with identical BigQuery settings and principal reuses the live handle and disposes the duplicate.
    const second = request()
    const secondResult = await service.connect(options, second)
    expect(secondResult).toMatchObject({ ok: true, value: { id: liveId, targetId: first.targetId } })
    expect(open).toHaveBeenCalledTimes(2)
    expect(close).toHaveBeenCalledTimes(1)
    // Disconnecting drops the handle from bigQueryHandle / liveBigQueryPrincipals.
    await service.disconnect(liveId)
    expect(service.bigQueryHandle(liveId)).toBeUndefined()
    expect([...service.liveBigQueryPrincipals()]).toEqual([])
  })

  it("changes a live connection's default dataset when a connect names another one, instead of opening a second target", async () => {
    const { service, close, authentication, bigQuery, request, setBigQueryDataset, bindingsChanged } = await fixture()
    const first = request()
    const opened = await service.connect(options, first) as { ok: true; value: ConnectionInfo }
    await service.accept(first.requestId)
    const handle = { id: opened.value.id, generation: 1 }
    const finance = request()
    expect(await service.connect({ ...options, dataset: 'finance' }, finance)).toMatchObject({ ok: true, value: { id: handle.id, targetId: first.targetId, database: 'finance' } })
    await service.accept(finance.requestId)
    // The duplicate handle Google signed in for is closed; the backend set the dataset on the live one.
    expect(close).toHaveBeenCalledTimes(1)
    expect(setBigQueryDataset).toHaveBeenCalledWith(handle, 'finance')
    expect(bindingsChanged).toHaveBeenLastCalledWith({ generation: 1, changes: [expect.objectContaining({ targetId: first.targetId, handle, options: expect.objectContaining({ project: 'varia-alpha', dataset: 'finance' }) })] })
    expect(authentication.resolve(first.targetId)?.options).toMatchObject({ dataset: 'finance' })
    // History records the dataset connected to, as a new connection's would be.
    expect((await bigQuery.load()).library.profiles.map(profile => profile.options.dataset)).toEqual(expect.arrayContaining(['sales', 'finance']))
    // The same dataset again changes nothing; none clears it.
    const again = request()
    expect(await service.connect({ ...options, dataset: 'finance' }, again)).toMatchObject({ ok: true, value: { id: handle.id, database: 'finance' } })
    await service.accept(again.requestId)
    expect(setBigQueryDataset).toHaveBeenCalledTimes(1)
    const { dataset: _dataset, ...none } = options, cleared = request()
    expect(await service.connect(none, cleared)).toMatchObject({ ok: true, value: { id: handle.id, targetId: first.targetId, database: '' } })
    await service.accept(cleared.requestId)
    expect(setBigQueryDataset).toHaveBeenLastCalledWith(handle, undefined)
    expect(authentication.resolve(first.targetId)?.options).not.toHaveProperty('dataset')
    // A dataset the backend cannot set fails the connect and leaves the connection's own.
    setBigQueryDataset.mockRejectedValueOnce(new BackendError('NOT_FOUND', 'Not found: Dataset varia-alpha:missing.'))
    expect(await service.connect({ ...options, dataset: 'missing' }, request())).toMatchObject({ ok: false })
    expect(authentication.resolve(first.targetId)?.options).not.toHaveProperty('dataset')
    // Disconnected, the target reconnects only with the dataset it had: another dataset opens its own target.
    await service.disconnect(handle.id)
    const other = request()
    expect(await service.connect(options, other)).toMatchObject({ ok: true, value: { targetId: other.targetId, database: 'sales' } })
  })

  it('changes the dataset only on an accepted connection, one connect at a time, and re-sends one the backend took that main did not record', async () => {
    const { service, authentication, request, setBigQueryDataset } = await fixture()
    const first = request()
    const opened = await service.connect(options, first) as { ok: true; value: ConnectionInfo }
    const handle = { id: opened.value.id, generation: 1 }
    // Its receipt is still with the renderer: changing the dataset now would hand the renderer the old one after the change.
    expect(await service.connect({ ...options, dataset: 'finance' }, request())).toMatchObject({ ok: false, error: { code: 'BUSY' } })
    expect(setBigQueryDataset).not.toHaveBeenCalled()
    await service.accept(first.requestId)
    // Two connects naming other datasets take turns: the second waits for the first's change and settlement, then finds
    // the first's receipt not yet accepted and is refused without asking the backend.
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    setBigQueryDataset.mockImplementationOnce(async (_handle, dataset) => { await held; return { dataset: dataset ?? '' } })
    const finance = request()
    const both = Promise.all([service.connect({ ...options, dataset: 'finance' }, finance), service.connect({ ...options, dataset: 'marketing' }, request())])
    await vi.waitFor(() => expect(setBigQueryDataset).toHaveBeenCalledTimes(1))
    release()
    expect(await both).toMatchObject([{ ok: true, value: { id: handle.id, database: 'finance' } }, { ok: false, error: { code: 'BUSY' } }])
    await service.accept(finance.requestId)
    const marketing = request()
    expect(await service.connect({ ...options, dataset: 'marketing' }, marketing)).toMatchObject({ ok: true, value: { id: handle.id, database: 'marketing' } })
    await service.accept(marketing.requestId)
    expect(setBigQueryDataset.mock.calls.map(call => call[1])).toEqual(['finance', 'marketing'])
    expect(authentication.resolve(first.targetId)?.options).toMatchObject({ dataset: 'marketing' })
    // A backend answer main cannot record leaves the dataset to be re-sent by the next connect, even one naming main's own.
    setBigQueryDataset.mockResolvedValueOnce({ dataset: 'staging' })
    expect(await service.connect({ ...options, dataset: 'finance' }, request())).toMatchObject({ ok: false })
    const resync = request()
    expect(await service.connect({ ...options, dataset: 'marketing' }, resync)).toMatchObject({ ok: true, value: { id: handle.id, database: 'marketing' } })
    expect(setBigQueryDataset).toHaveBeenLastCalledWith(handle, 'marketing')
    await service.accept(resync.requestId)
    const settled = setBigQueryDataset.mock.calls.length
    const quiet = request()
    expect(await service.connect({ ...options, dataset: 'marketing' }, quiet)).toMatchObject({ ok: true })
    await service.accept(quiet.requestId)
    expect(setBigQueryDataset).toHaveBeenCalledTimes(settled)
  })

  it('keeps a stopped change that reached the backend, answers later connects with it, and lets no pinned reconnect undo it', async () => {
    const { service, authentication, request, setBigQueryDataset } = await fixture()
    const first = request()
    const opened = await service.connect(options, first) as { ok: true; value: ConnectionInfo }
    await service.accept(first.requestId)
    const handle = { id: opened.value.id, generation: 1 }
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    setBigQueryDataset.mockImplementationOnce(async (_handle, dataset) => { await held; return { dataset: dataset ?? '' } })
    const stopped = request()
    const stopping = service.connect({ ...options, dataset: 'finance' }, stopped)
    await vi.waitFor(() => expect(setBigQueryDataset).toHaveBeenCalledTimes(1))
    service.cancel([stopped.requestId])
    expect(await stopping).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
    // Queued behind the change: a new target naming the same dataset, and a Reconnect of the root on its old one.
    const later = request(), reconnect = { ...request(), targetId: first.targetId }
    const both = Promise.all([service.connect({ ...options, dataset: 'finance' }, later), service.connect(options, reconnect)])
    release()
    const [joined, refused] = await both
    expect(joined).toMatchObject({ ok: true, value: { id: handle.id, database: 'finance' } })
    // Refused (its pin moved with the change, or the turn's pinned guard), never moving the handle back.
    expect(refused).toMatchObject({ ok: false })
    expect(setBigQueryDataset).toHaveBeenCalledTimes(1)
    expect(authentication.resolve(first.targetId)?.options).toMatchObject({ dataset: 'finance' })
    await service.accept(later.requestId)
    // A deadline may answer before the backend's change lands: the next connect re-sends main's dataset.
    setBigQueryDataset.mockRejectedValueOnce(new BackendError('TIMEOUT', 'The request timed out.'))
    expect(await service.connect({ ...options, dataset: 'marketing' }, request())).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } })
    const resync = request()
    expect(await service.connect({ ...options, dataset: 'finance' }, resync)).toMatchObject({ ok: true, value: { database: 'finance' } })
    expect(setBigQueryDataset).toHaveBeenLastCalledWith(handle, 'finance')
  })

  it('reconnects a second root of the same project on its own dataset while the other is live, moving neither', async () => {
    const { service, open, authentication, request, setBigQueryDataset } = await fixture()
    open.mockImplementation(async (params: unknown, generation: number) => ({ ...answer(generation, ada), database: (params as BigQueryConnectionOptions).dataset ?? '' }))
    const finance = request()
    const first = await service.connect({ ...options, dataset: 'finance' }, finance) as { ok: true; value: ConnectionInfo }
    await service.accept(finance.requestId)
    await service.disconnect(first.value.id)
    const sales = request()
    expect(await service.connect(options, sales)).toMatchObject({ ok: true, value: { targetId: sales.targetId, database: 'sales' } })
    await service.accept(sales.requestId)
    const pinned = { provider: 'bigquery', project: 'varia-alpha', principal: ada }
    const resumed = await service.connect({ ...options, dataset: 'finance' }, { ...request(), targetId: finance.targetId, mode: 'background', expectedPrincipal: pinned })
    expect(resumed).toMatchObject({ ok: true, value: { targetId: finance.targetId, database: 'finance' } })
    expect((resumed as { ok: true; value: ConnectionInfo }).value.id).not.toBe(first.value.id)
    expect(setBigQueryDataset).not.toHaveBeenCalled()
    expect(authentication.resolve(sales.targetId)?.options).toMatchObject({ dataset: 'sales' })
    expect(authentication.resolve(finance.targetId)?.options).toMatchObject({ dataset: 'finance' })
  })
})
