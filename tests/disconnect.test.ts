import { describe, expect, it, vi } from 'vitest'
import { connectionTargetOptions } from '../src/shared/connection-targets'
import { ConnectionTargetService } from '../src/renderer/src/services/connection-targets'
import { DisconnectCoordinator, type DisconnectDocument, type DisconnectHost } from '../src/renderer/src/services/disconnect'
import type { ApiResult, QueryResult } from '../src/shared/contracts'
import { deferred, type TestModel } from './fixtures/documents'
import { connectionInfo, connectionOptions, queryOutput, readyBackend, workbenchFixture } from './fixtures/workbench'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
function fixture() {
  const targets = new ConnectionTargetService(), handle = { id: id(50), generation: 1 }
  targets.markLostBefore(1)
  targets.add({ id: id(1), options: connectionTargetOptions({ server: 'same-server', database: 'Sales', authentication: 'sql', username: 'alex', trustServerCertificate: false }), details: { autoReconnect: 'inherit' }, inExplorer: true, resumeWanted: true })
  targets.completeConnect(targets.beginConnect(id(1), 1, id(10))!, handle, { principal: { provider: 'sqlserver', authentication: 'sql', id: 'alex' } })
  const state = { docs: [
    { id: 'query-1', name: 'dirty.sql', targetId: id(1), connectionId: handle.id, database: 'Sales', revision: 1, dirty: true, query: true, running: false },
    { id: 'query-2', name: 'results.sql', targetId: id(1), connectionId: handle.id, database: 'Accounts', revision: 2, dirty: false, query: true, running: false },
    { id: 'designer', name: 'draft table', targetId: id(1), connectionId: handle.id, database: 'Sales', revision: 4, dirty: true, query: false, running: false }
  ] as DisconnectDocument[] }
  const order: string[] = [], plan = { plan: new Map<'query-1', 'commit'>([['query-1', 'commit']]), stopping: [], current: vi.fn((_ids?: ReadonlySet<string>) => true) }
  const host = {
    targets, documents: () => state.docs, busy: vi.fn(() => false),
    runTask: vi.fn<DisconnectHost['runTask']>(async action => { await action() }),
    refusal: vi.fn<DisconnectHost['refusal']>(() => undefined),
    confirm: vi.fn<DisconnectHost['confirm']>(async () => { order.push('confirm'); return 'close-query-tabs' }),
    prepareClose: vi.fn<DisconnectHost['prepareClose']>(async () => { order.push('saves'); return { documents: [] } }),
    validateClose: vi.fn<DisconnectHost['validateClose']>(),
    prepareSessions: vi.fn<DisconnectHost['prepareSessions']>(async () => { order.push('sessions'); return plan }),
    cancelSessions: vi.fn<DisconnectHost['cancelSessions']>(async () => { order.push('cancel') }),
    endSession: vi.fn<DisconnectHost['endSession']>(async () => { order.push('transaction'); return undefined }),
    disconnect: vi.fn<DisconnectHost['disconnect']>(async () => { order.push('disconnect') }),
    detached: vi.fn<DisconnectHost['detached']>(() => { order.push('detach'); state.docs = state.docs.map(doc => doc.targetId === id(1) ? { ...doc, connectionId: undefined } : doc) }),
    closeQueries: vi.fn<DisconnectHost['closeQueries']>(() => { order.push('close'); state.docs = state.docs.filter(doc => !doc.query) })
  }
  return { targets, handle, state, host, plan, order, coordinator: new DisconnectCoordinator(host, () => id(11)) }
}

describe('server disconnect coordinator', () => {
  it('names the exact login from the active handle in the disconnect prompt', async () => {
    const f = fixture()
    const connectionName = vi.fn(() => 'same-server (alex)')
    f.host.confirm.mockResolvedValue('cancel')
    await new DisconnectCoordinator({ ...f.host, connectionName }).disconnect(id(1))
    expect(connectionName).toHaveBeenCalledWith(f.handle.id)
    expect(f.host.confirm.mock.calls[0]![0].servers[0]!.name).toBe('same-server (alex)')
  })
  it('reviews every choice before mutation, disconnects before local close and preserves custom drafts', async () => {
    const f = fixture(), result = await f.coordinator.disconnect(id(1))
    expect(result).toEqual({ status: 'disconnected', closed: ['query-1', 'query-2'], removed: false })
    expect(f.order).toEqual(['confirm', 'saves', 'sessions', 'cancel', 'transaction', 'disconnect', 'close', 'detach'])
    expect(f.host.prepareClose).toHaveBeenCalledWith(['query-1', 'query-2'])
    expect(f.state.docs).toEqual([expect.objectContaining({ id: 'designer', targetId: id(1), database: 'Sales', dirty: true, connectionId: undefined })])
    expect(f.targets.get(id(1))).toMatchObject({ inExplorer: true, resumeWanted: false, lifecycle: { state: 'disconnected' } })
  })
  it('names a query whose run was not sent yet as such, never as running', async () => {
    const f = fixture()
    f.state.docs = f.state.docs.map(doc => doc.id === 'query-1' ? { ...doc, running: true, unsent: true } : doc.id === 'query-2' ? { ...doc, running: true, unsent: false } : doc)
    await f.coordinator.disconnect(id(1))
    expect(f.host.confirm.mock.calls[0]![0].servers[0]!.tabs).toEqual([
      { id: 'query-1', name: 'dirty.sql', dirty: true, running: false, unsent: true }, { id: 'query-2', name: 'results.sql', dirty: false, running: true }
    ])
  })
  it('marks a query that runs a BigQuery job, which can be left running', async () => {
    const f = fixture()
    f.state.docs = f.state.docs.map(doc => doc.id === 'query-1' ? { ...doc, running: true, job: true } : doc.id === 'query-2' ? { ...doc, running: true, unsent: true, job: false } : doc)
    await f.coordinator.disconnect(id(1))
    expect(f.host.confirm.mock.calls[0]![0].servers[0]!.tabs).toEqual([
      { id: 'query-1', name: 'dirty.sql', dirty: true, running: true, job: true }, { id: 'query-2', name: 'results.sql', dirty: false, running: false, unsent: true }
    ])
  })
  it('names the multi-server tabs that lose the server as a target beside its own queries', async () => {
    const f = fixture()
    const multi = (tab: string, more: Partial<DisconnectDocument> = {}): DisconnectDocument => ({ id: tab, name: `${tab}.sql`, database: '', revision: 1, dirty: false, query: true, running: false, multiMode: 'same',
      multiTargets: [{ targetId: id(1), connectionId: f.handle.id, database: 'Sales', enabled: true, provider: 'sqlserver' }, { targetId: id(2), connectionId: id(60), database: 'Sales', enabled: true, provider: 'sqlserver' }], ...more })
    f.host.confirm.mockResolvedValue('cancel')
    f.state.docs = [f.state.docs[0]!, multi('idle'), multi('cross', { multiMode: 'cross', dirty: true, running: true, runningConnectionIds: [f.handle.id] }), multi('gated', { running: true, unsent: true }),
      // Its run is on another server; and one whose targets are all elsewhere.
      multi('other-run', { running: true, runningConnectionIds: [id(60)] }),
      multi('elsewhere', { multiTargets: [{ targetId: id(2), connectionId: id(60), database: 'Sales', enabled: true, provider: 'sqlserver' }] })]
    await f.coordinator.disconnect(id(1))
    expect(f.host.confirm.mock.calls[0]![0].servers[0]).toMatchObject({ tabs: [{ id: 'query-1' }], targetOf: [
      { id: 'idle', name: 'idle.sql', dirty: false, running: false }, { id: 'cross', name: 'cross.sql', dirty: true, running: true },
      { id: 'gated', name: 'gated.sql', dirty: false, running: false, unsent: true }, { id: 'other-run', name: 'other-run.sql', dirty: false, running: false }
    ] })
    // Without one, the question says nothing about them.
    f.state.docs = [f.state.docs[0]!]
    await f.coordinator.disconnect(id(1))
    expect(f.host.confirm.mock.calls[1]![0].servers[0]).not.toHaveProperty('targetOf')
  })
  it('shows each BigQuery close note after the disconnect, naming its query, even once the tabs closed', async () => {
    const f = fixture(), sessionNote = vi.fn<NonNullable<DisconnectHost['sessionNote']>>()
    Object.assign(f.host, { sessionNote })
    f.host.endSession.mockResolvedValueOnce({ code: 'outcomeUnknown', jobId: 'job_9' })
    f.host.disconnect.mockImplementationOnce(async () => { expect(sessionNote).not.toHaveBeenCalled() })
    expect(await f.coordinator.disconnect(id(1))).toMatchObject({ status: 'disconnected' })
    expect(sessionNote).toHaveBeenCalledExactlyOnceWith('query-1', { code: 'outcomeUnknown', jobId: 'job_9' }, 'dirty.sql')
    // A failed disconnect still shows the notes of the sessions that already ended.
    const g = fixture(), failed = vi.fn<NonNullable<DisconnectHost['sessionNote']>>()
    Object.assign(g.host, { sessionNote: failed })
    g.host.endSession.mockResolvedValueOnce({ code: 'abortFailed', message: 'Denied' })
    g.host.disconnect.mockRejectedValueOnce(new Error('Teardown failed.'))
    expect(await g.coordinator.disconnect(id(1))).toMatchObject({ status: 'failed' })
    expect(failed).toHaveBeenCalledExactlyOnceWith('query-1', { code: 'abortFailed', message: 'Denied' }, 'dirty.sql')
  })
  it('keeps tabs and databases without asking to save drafts or releasing output', async () => {
    const f = fixture(), before = f.state.docs
    f.host.confirm.mockResolvedValue('keep-tabs')
    expect(await f.coordinator.disconnect(id(1))).toMatchObject({ status: 'disconnected', closed: [] })
    expect(f.host.prepareClose).not.toHaveBeenCalled()
    expect(f.host.closeQueries).not.toHaveBeenCalled()
    expect(f.state.docs).toEqual(before.map(doc => ({ ...doc, connectionId: undefined })))
  })
  it('does not prompt for or close a remembered query that was already disconnected on purpose', async () => {
    const f = fixture()
    f.state.docs = [...f.state.docs, { ...f.state.docs[0], id: 'remembered-only', connectionId: undefined }]
    f.host.closeQueries.mockImplementation(() => { f.state.docs = f.state.docs.filter(document => !['query-1', 'query-2'].includes(document.id)) })
    await f.coordinator.disconnect(id(1))
    expect(f.host.confirm.mock.calls[0]![0].servers[0]!.tabs.map(tab => tab.id)).toEqual(['query-1', 'query-2'])
    expect(f.host.prepareClose).toHaveBeenCalledWith(['query-1', 'query-2'])
    expect(f.state.docs.some(document => document.id === 'remembered-only')).toBe(true)
  })
  it('still revalidates remembered query references while save choices change only the actual close plan', async () => {
    const f = fixture()
    f.state.docs = [...f.state.docs, { ...f.state.docs[0], id: 'remembered-only', connectionId: undefined }]
    f.host.prepareClose.mockImplementationOnce(async () => {
      f.state.docs = f.state.docs.map(document => document.id === 'remembered-only' ? { ...document, revision: document.revision + 1 } : document)
      return { documents: [] }
    })
    expect(await f.coordinator.disconnect(id(1))).toMatchObject({ status: 'failed', error: expect.stringContaining('dependent document changed') })
    expect(f.host.disconnect).not.toHaveBeenCalled()
    expect(f.host.closeQueries).not.toHaveBeenCalled()
  })
  it.each(['choice', 'save', 'session'] as const)('cancellation at %s leaves connection and every tab present', async stage => {
    const f = fixture(), before = f.state.docs
    if (stage === 'choice') f.host.confirm.mockResolvedValue('cancel')
    if (stage === 'save') f.host.prepareClose.mockResolvedValue(undefined)
    if (stage === 'session') f.host.prepareSessions.mockResolvedValue(undefined)
    expect(await f.coordinator.disconnect(id(1))).toEqual({ status: 'cancelled' })
    expect(f.state.docs).toBe(before)
    expect(f.targets.get(id(1))).toMatchObject({ resumeWanted: true, lifecycle: { state: 'connected' } })
    expect(f.host.cancelSessions).not.toHaveBeenCalled()
    expect(f.host.endSession).not.toHaveBeenCalled()
    expect(f.host.disconnect).not.toHaveBeenCalled()
  })
  it.each(['prepareClose', 'cancelSessions', 'endSession', 'disconnect'] as const)('%s failure never closes a tab', async step => {
    const f = fixture(), before = f.state.docs
    f.host[step].mockRejectedValueOnce(new Error(`${step} failed`))
    expect(await f.coordinator.disconnect(id(1))).toMatchObject({ status: 'failed', error: expect.stringContaining(`${step} failed`) })
    expect(f.state.docs).toBe(before)
    expect(f.host.closeQueries).not.toHaveBeenCalled()
    expect(f.targets.get(id(1))?.lifecycle.state).toBe('connected')
    expect(f.targets.get(id(1))?.resumeWanted).toBe(true)
  })
  it('reports already completed transactions if a later commit fails without claiming a rollback', async () => {
    const f = fixture()
    f.plan.plan.set('query-2' as 'query-1', 'commit')
    f.host.endSession.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Commit failed; transaction remains open.'))
    const result = await f.coordinator.disconnect(id(1))
    expect(result).toMatchObject({ error: expect.stringContaining('1 query session already ended as selected; those changes cannot be undone.') })
    expect(f.host.disconnect).not.toHaveBeenCalled()
    expect(f.host.closeQueries).not.toHaveBeenCalled()
    expect(f.state.docs).toHaveLength(3)
  })
  it('rejects edits, new documents, and changed associations during the prompt', async () => {
    for (const mutate of [
      (f: ReturnType<typeof fixture>) => { f.state.docs = f.state.docs.map(doc => doc.id === 'query-1' ? { ...doc, revision: 2 } : doc) },
      (f: ReturnType<typeof fixture>) => { f.state.docs = [...f.state.docs, { ...f.state.docs[0], id: 'new-query' }] },
      (f: ReturnType<typeof fixture>) => { f.state.docs = f.state.docs.map(doc => doc.id === 'query-1' ? { ...doc, database: 'other' } : doc) }
    ]) {
      const f = fixture()
      f.host.confirm.mockImplementation(async () => { mutate(f); return 'close-query-tabs' })
      expect(await f.coordinator.disconnect(id(1))).toMatchObject({ status: 'failed' })
      expect(f.host.disconnect).not.toHaveBeenCalled()
      expect(f.host.closeQueries).not.toHaveBeenCalled()
    }
  })
  it('rechecks management blockers after the prompt and after session cancellation', async () => {
    for (const step of ['confirm', 'cancelSessions'] as const) {
      const f = fixture()
      if (step === 'confirm') f.host.confirm.mockImplementationOnce(async () => { f.host.refusal.mockReturnValue('Stop Restore Database first.'); return 'close-query-tabs' })
      else f.host.cancelSessions.mockImplementationOnce(async () => { f.host.refusal.mockReturnValue('Stop Restore Database first.') })
      expect(await f.coordinator.disconnect(id(1))).toMatchObject({ error: 'Stop Restore Database first.' })
      expect(f.host.disconnect).not.toHaveBeenCalled()
      expect(f.host.closeQueries).not.toHaveBeenCalled()
    }
  })
  it('rejects backend loss during a prompt or during teardown without touching tabs or a replacement generation', async () => {
    for (const step of ['confirm', 'disconnect'] as const) {
      const f = fixture()
      if (step === 'confirm') f.host.confirm.mockImplementationOnce(async () => { f.targets.markLostBefore(2); return 'keep-tabs' })
      else f.host.disconnect.mockImplementationOnce(async () => { f.targets.markLostBefore(2) })
      expect(await f.coordinator.disconnect(id(1))).toMatchObject({ status: 'stale' })
      expect(f.host.closeQueries).not.toHaveBeenCalled()
      expect(f.host.detached).not.toHaveBeenCalled()
      expect(f.targets.get(id(1))?.lifecycle.state).toBe('lost')
    }
  })
  it('joins identical requests across popouts and refuses a different removal intent', async () => {
    const f = fixture(), answer = deferred<'keep-tabs'>()
    f.host.confirm.mockReturnValue(answer.promise)
    const first = f.coordinator.disconnect(id(1))
    expect(f.coordinator.disconnect(id(1))).toBe(first)
    expect(await f.coordinator.disconnect(id(1), 'remove-from-explorer')).toEqual({ status: 'busy' })
    answer.resolve('keep-tabs')
    await first
    expect(f.host.disconnect).toHaveBeenCalledTimes(1)
  })
  it('revalidates edits after backend teardown and retains every query if any changed', async () => {
    const f = fixture()
    f.host.disconnect.mockImplementation(async () => { f.state.docs = f.state.docs.map(doc => doc.id === 'query-2' ? { ...doc, revision: 3 } : doc) })
    expect(await f.coordinator.disconnect(id(1))).toMatchObject({ status: 'disconnected', closed: [], warning: expect.stringContaining('all query tabs stayed open') })
    expect(f.host.closeQueries).not.toHaveBeenCalled()
    expect(f.host.detached).toHaveBeenCalled()
  })
  it('disconnects although a query was typed in while the sessions ended, and keeps the tabs it would have closed', async () => {
    for (const choice of ['keep-tabs', 'close-query-tabs'] as const) {
      const f = fixture()
      f.host.confirm.mockResolvedValue(choice)
      f.host.endSession.mockImplementationOnce(async () => { f.state.docs = f.state.docs.map(doc => doc.id === 'query-2' ? { ...doc, revision: 3, dirty: true } : doc); return undefined })
      const result = await f.coordinator.disconnect(id(1))
      expect(result).toEqual({ status: 'disconnected', closed: [], removed: false, ...choice === 'keep-tabs' ? {} : { warning: 'An affected document changed during disconnect. The server disconnected, and all query tabs stayed open.' } })
      expect(f.state.docs.map(doc => doc.id)).toEqual(['query-1', 'query-2', 'designer'])
    }
  })
  it('removes only Explorer membership after success and retains hidden references', async () => {
    const f = fixture()
    f.host.confirm.mockResolvedValue('keep-tabs')
    expect(await f.coordinator.disconnect(id(1), 'remove-from-explorer')).toMatchObject({ status: 'disconnected', removed: true })
    expect(f.targets.get(id(1))).toMatchObject({ inExplorer: false, resumeWanted: false })
    expect(f.state.docs).toHaveLength(3)
  })
  it('does not close tabs or remove a newer reconnect operation started as disconnect completes', async () => {
    const f = fixture()
    const stop = f.targets.subscribe(() => {
      if (f.targets.get(id(1))?.lifecycle.state === 'disconnected') f.targets.beginConnect(id(1), 1, id(12))
    })
    expect(await f.coordinator.disconnect(id(1), 'remove-from-explorer')).toMatchObject({ status: 'disconnected', closed: [], removed: false, warning: expect.stringContaining('target changed again') })
    expect(f.host.closeQueries).not.toHaveBeenCalled()
    expect(f.targets.get(id(1))).toMatchObject({ inExplorer: true, resumeWanted: true, lifecycle: { state: 'connecting' } })
    expect(f.targets.operation(id(1))?.attemptId).toBe(id(12))
    stop()
  })
  it('does not include another exact target even when its stale transport field matches', async () => {
    const f = fixture()
    f.state.docs = [...f.state.docs, { ...f.state.docs[0], id: 'another-account', targetId: id(2) }]
    f.host.confirm.mockResolvedValue('keep-tabs')
    await f.coordinator.disconnect(id(1))
    expect(f.host.prepareSessions).toHaveBeenCalledWith(['query-1', 'query-2'])
    expect(f.state.docs.find(doc => doc.id === 'another-account')?.connectionId).toBe(f.handle.id)
  })
  it('blocks active management operations before asking and does nothing while file work is busy', async () => {
    const f = fixture()
    f.host.busy.mockReturnValueOnce(true)
    expect(await f.coordinator.disconnect(id(1))).toEqual({ status: 'busy' })
    f.host.refusal.mockReturnValue('Stop Apply first.')
    expect(await f.coordinator.disconnect(id(1))).toEqual({ status: 'blocked', error: 'Stop Apply first.' })
    expect(f.host.confirm).not.toHaveBeenCalled()
  })
  it('leaves idle multi-target tabs open without prompting or closing, and detaches only the disconnected target', async () => {
    const f = fixture()
    f.state.docs = [{
      id: 'multi-1', name: 'Multi.sql', database: '', revision: 1, dirty: true, query: true, running: false,
      multiMode: 'same', executionVersion: 0,
      multiTargets: [
        { targetId: id(1), connectionId: f.handle.id, database: 'Sales', enabled: true, provider: 'sqlserver', attachWanted: true },
        { targetId: id(2), connectionId: id(51), database: 'Sales', enabled: true, provider: 'sqlserver', attachWanted: true }
      ]
    }]
    f.host.prepareSessions.mockResolvedValueOnce({ plan: new Map(), stopping: [], current: () => true })
    const result = await f.coordinator.disconnect(id(1))
    expect(result).toEqual({ status: 'disconnected', closed: [], removed: false })
    expect(f.host.confirm).not.toHaveBeenCalled()
    expect(f.host.prepareClose).not.toHaveBeenCalled()
    expect(f.host.closeQueries).not.toHaveBeenCalled()
    expect(f.host.endSession).not.toHaveBeenCalled()
    expect(f.host.detached).toHaveBeenCalledWith(id(1), f.handle)
  })
  it('cancels a running multi-target tab via prepareSessions/cancelSessions without Close Query Tabs or endSession, tolerating running->false while catching executionVersion bumps', async () => {
    const f = fixture()
    f.state.docs = [{
      id: 'multi-run', name: 'MultiRun.sql', database: '', revision: 1, dirty: false, query: true, running: true,
      multiMode: 'same', executionVersion: 1,
      multiTargets: [
        { targetId: id(1), connectionId: f.handle.id, database: 'Sales', enabled: true, provider: 'sqlserver', attachWanted: true },
        { targetId: id(2), connectionId: id(51), database: 'Sales', enabled: true, provider: 'sqlserver', attachWanted: true }
      ]
    }]
    // cancelSessions flips running true -> false while keeping executionVersion constant: validate(sessions) must succeed.
    f.host.prepareSessions.mockResolvedValueOnce({ plan: new Map([['multi-run', 'rollback']]), stopping: [{ id: 'multi-run', queryId: 'q1' }], current: () => true })
    f.host.cancelSessions.mockImplementationOnce(async () => {
      f.state.docs = f.state.docs.map(doc => ({ ...doc, running: false }))
    })
    const ok = await f.coordinator.disconnect(id(1))
    expect(ok).toEqual({ status: 'disconnected', closed: [], removed: false })
    expect(f.host.confirm).not.toHaveBeenCalled()
    expect(f.host.prepareSessions).toHaveBeenCalledWith(['multi-run'])
    expect(f.host.cancelSessions).toHaveBeenCalledTimes(1)
    expect(f.host.endSession).not.toHaveBeenCalled()

    // An idle multi-target tab that starts running during confirm (bumping executionVersion) must fail validation.
    const g = fixture()
    g.state.docs = [
      g.state.docs[0],
      {
        id: 'multi-idle', name: 'MultiIdle.sql', database: '', revision: 1, dirty: false, query: true, running: false,
        multiMode: 'same', executionVersion: 0,
        multiTargets: [{ targetId: id(1), connectionId: g.handle.id, database: 'Sales', enabled: true, provider: 'sqlserver', attachWanted: true }]
      }
    ]
    g.host.confirm.mockImplementationOnce(async () => {
      g.state.docs = g.state.docs.map(doc => doc.id === 'multi-idle' ? { ...doc, running: true, executionVersion: 1 } : doc)
      return 'keep-tabs'
    })
    expect(await g.coordinator.disconnect(id(1))).toMatchObject({ status: 'failed' })
    expect(g.host.disconnect).not.toHaveBeenCalled()
  })
  it('matches runningConnectionIds when a target was removed from multiTargets mid-run and skips unrelated running multi tabs', async () => {
    // 1. Target 1 was removed from multiTargets while the multi-server query is still executing on handle 1.
    const f = fixture()
    f.state.docs = [{
      id: 'multi-removed-target', name: 'MultiRemoved.sql', database: '', revision: 1, dirty: false, query: true, running: true,
      multiMode: 'same', executionVersion: 1,
      multiTargets: [
        { targetId: id(2), connectionId: id(51), database: 'Sales', enabled: true, provider: 'sqlserver', attachWanted: true }
      ],
      runningConnectionIds: [f.handle.id, id(51)]
    }]
    f.host.prepareSessions.mockResolvedValueOnce({ plan: new Map(), stopping: [{ id: 'multi-removed-target', queryId: 'q1' }], current: () => true })
    f.host.cancelSessions.mockImplementationOnce(async () => {
      f.state.docs = f.state.docs.map(doc => ({ ...doc, running: false, runningConnectionIds: undefined }))
    })
    expect(await f.coordinator.disconnect(id(1))).toEqual({ status: 'disconnected', closed: [], removed: false })
    expect(f.host.prepareSessions).toHaveBeenCalledWith(['multi-removed-target'])
    expect(f.host.cancelSessions).toHaveBeenCalledTimes(1)
    expect(f.host.endSession).not.toHaveBeenCalled()

    // 2. Target 1 is still listed in multiTargets (e.g. disabled), but the active run only executes on handle 2.
    const g = fixture()
    g.state.docs = [{
      id: 'multi-other-handle', name: 'MultiOther.sql', database: '', revision: 1, dirty: false, query: true, running: true,
      multiMode: 'same', executionVersion: 1,
      multiTargets: [
        { targetId: id(1), connectionId: g.handle.id, database: 'Sales', enabled: false, provider: 'sqlserver', attachWanted: true },
        { targetId: id(2), connectionId: id(51), database: 'Sales', enabled: true, provider: 'sqlserver', attachWanted: true }
      ],
      runningConnectionIds: [id(51)]
    }]
    g.host.prepareSessions.mockResolvedValueOnce({ plan: new Map(), stopping: [], current: () => true })
    expect(await g.coordinator.disconnect(id(1))).toEqual({ status: 'disconnected', closed: [], removed: false })
    expect(g.host.prepareSessions).toHaveBeenCalledWith([])
  })
  describe('several targets', () => {
    /** Two connected servers with a query each, a query on both, and a third server still connecting. */
    function several() {
      const f = fixture(), handle2 = { id: id(52), generation: 1 }
      const add = (n: number, server: string) => f.targets.add({ id: id(n), options: connectionTargetOptions({ server, database: 'Sales', authentication: 'sql', username: 'alex', trustServerCertificate: false }), details: { autoReconnect: 'inherit' }, inExplorer: true, resumeWanted: true })
      add(2, 'second-server')
      f.targets.completeConnect(f.targets.beginConnect(id(2), 1, id(20))!, handle2, { principal: { provider: 'sqlserver', authentication: 'sql', id: 'alex' } })
      add(3, 'connecting-server')
      f.targets.beginConnect(id(3), 1, id(30))
      const target = (n: number, connectionId: string) => ({ targetId: id(n), connectionId, database: 'Sales', enabled: true, provider: 'sqlserver' as const, attachWanted: true })
      f.state.docs = [
        { ...f.state.docs[0]!, id: 'one', name: 'one.sql' },
        { ...f.state.docs[0]!, id: 'two', name: 'two.sql', targetId: id(2), connectionId: handle2.id },
        { id: 'both', name: 'both.sql', database: '', revision: 1, dirty: false, query: true, running: false, multiMode: 'same', multiTargets: [target(1, f.handle.id), target(2, handle2.id)] }
      ]
      f.plan.plan.clear()
      f.host.prepareClose.mockImplementation(async ids => { f.order.push('saves'); return { documents: ids.map(id => ({ document: f.state.docs.find(doc => doc.id === id) as never, revision: 1 })) } })
      f.host.disconnect.mockImplementation(async handle => { f.order.push(`disconnect ${handle.id === f.handle.id ? 1 : 2}`) })
      f.host.closeQueries.mockImplementation(plan => {
        const closing = new Set(plan.documents.map(({ document }) => document.id))
        f.order.push(`close ${[...closing].join()}`)
        f.state.docs = f.state.docs.filter(doc => !closing.has(doc.id))
      })
      // As the workbench detaches: the server's own fields go, and its place in a multi-target query.
      f.host.detached.mockImplementation(targetId => {
        f.state.docs = f.state.docs.map(doc => doc.targetId === targetId ? { ...doc, connectionId: undefined }
          : doc.multiTargets ? { ...doc, multiTargets: doc.multiTargets.map(item => item.targetId === targetId ? { ...item, connectionId: undefined } : item) } : doc)
      })
      const states = () => [1, 2, 3].map(n => f.targets.get(id(n))!.lifecycle.state)
      return { ...f, states }
    }
    const everyone = [id(1), id(2), id(1), id(3)]

    it('asks every question once for all of them, then disconnects each', async () => {
      const f = several()
      const results = await f.coordinator.disconnectMany(everyone, { folder: 'Finance', leaving: () => { f.order.push('leaving') } })
      const targetOf = [{ id: 'both', name: 'both.sql', dirty: false, running: false }]
      expect(f.host.confirm).toHaveBeenCalledExactlyOnceWith({ folder: 'Finance', servers: [
        { targetId: id(1), name: 'same-server', tabs: [{ id: 'one', name: 'one.sql', dirty: true, running: false }], targetOf },
        { targetId: id(2), name: 'second-server', tabs: [{ id: 'two', name: 'two.sql', dirty: true, running: false }], targetOf }
      ] })
      expect(f.host.prepareClose).toHaveBeenCalledExactlyOnceWith(['one', 'two'])
      expect(f.host.prepareSessions).toHaveBeenCalledExactlyOnceWith(['one', 'two'])
      expect(f.order).toEqual(['confirm', 'saves', 'sessions', 'cancel', 'leaving', 'disconnect 1', 'close one', 'disconnect 2', 'close two'])
      expect([...results]).toEqual([
        [id(1), { status: 'disconnected', closed: ['one'], removed: false }], [id(2), { status: 'disconnected', closed: ['two'], removed: false }], [id(3), { status: 'disconnected', closed: [], removed: false }]
      ])
      expect(f.states()).toEqual(['disconnected', 'disconnected', 'disconnected'])
      expect(f.state.docs.map(doc => doc.id)).toEqual(['both'])
    })
    it.each(['choice', 'save', 'session'] as const)('a cancel at %s leaves every one as it was', async stage => {
      const f = several(), before = f.state.docs
      if (stage === 'choice') f.host.confirm.mockResolvedValue('cancel')
      if (stage === 'save') f.host.prepareClose.mockResolvedValue(undefined)
      if (stage === 'session') f.host.prepareSessions.mockResolvedValue(undefined)
      const leaving = vi.fn(), results = await f.coordinator.disconnectMany(everyone, { leaving })
      expect([...results.values()].map(result => result.status)).toEqual(['cancelled', 'cancelled', 'cancelled'])
      expect(leaving).not.toHaveBeenCalled()
      expect(f.states()).toEqual(['connected', 'connected', 'connecting'])
      expect(f.host.disconnect).not.toHaveBeenCalled()
      expect(f.state.docs).toBe(before)
    })
    it('disconnects none when one refuses or changes, naming it', async () => {
      const f = several(), leaving = vi.fn()
      f.host.refusal.mockImplementation(targetId => targetId === id(2) ? 'Stop Restore Database first.' : undefined)
      expect([...await f.coordinator.disconnectMany(everyone, { leaving })]).toEqual([[id(1), { status: 'cancelled' }], [id(2), { status: 'blocked', error: 'second-server: Stop Restore Database first.' }], [id(3), { status: 'cancelled' }]])
      expect(f.host.confirm).not.toHaveBeenCalled()
      f.host.refusal.mockReturnValue(undefined)
      f.host.confirm.mockImplementationOnce(async () => { f.state.docs = f.state.docs.map(doc => doc.id === 'two' ? { ...doc, revision: 2 } : doc); return 'keep-tabs' })
      expect((await f.coordinator.disconnectMany(everyone, { leaving })).get(id(1))).toMatchObject({ status: 'failed', error: expect.stringMatching(/^second-server: An affected document/) })
      expect(leaving).not.toHaveBeenCalled()
      expect(f.states()).toEqual(['connected', 'connected', 'connecting'])
    })
    it('keeps the answers for the others when one fails to disconnect, and checks only its own sessions again', async () => {
      const f = several()
      f.plan.plan.set('one' as 'query-1', 'commit').set('two' as 'query-1', 'commit')
      f.host.confirm.mockResolvedValue('keep-tabs')
      f.host.disconnect.mockRejectedValueOnce(new Error('Teardown failed.'))
      const results = await f.coordinator.disconnectMany(everyone)
      expect(results.get(id(1))).toMatchObject({ status: 'failed', error: expect.stringMatching(/^same-server: Teardown failed\..* 1 query session already ended as selected/) })
      expect(results.get(id(2))).toMatchObject({ status: 'disconnected' })
      expect(f.plan.current.mock.lastCall).toEqual([new Set(['two'])])
    })
    it.each(['keep-tabs', 'close-query-tabs'] as const)('goes on when a later one is typed in or gets a new query while an earlier one disconnects: %s', async choice => {
      const f = several()
      f.plan.plan.set('two' as 'query-1', 'commit')
      f.host.confirm.mockResolvedValue(choice)
      f.host.disconnect.mockImplementationOnce(async () => {
        f.state.docs = [...f.state.docs.map(doc => doc.id === 'two' ? { ...doc, revision: 2 } : doc), { ...f.state.docs.find(doc => doc.id === 'two')!, id: 'new', name: 'new.sql' }]
      })
      const results = await f.coordinator.disconnectMany(everyone)
      const closes = choice === 'close-query-tabs'
      expect(results.get(id(1))).toEqual({ status: 'disconnected', closed: closes ? ['one'] : [], removed: false })
      expect(results.get(id(2))).toEqual({ status: 'disconnected', closed: [], removed: false, ...closes ? { warning: 'second-server: An affected document changed during disconnect. The server disconnected, and all query tabs stayed open.' } : {} })
      expect(f.states()).toEqual(['disconnected', 'disconnected', 'disconnected'])
      expect(f.state.docs.map(doc => doc.id)).toEqual([...closes ? [] : ['one'], 'two', 'both', 'new'])
    })
    it('leaves a later one connected when a query ran on it meanwhile, and names it once', async () => {
      const f = several()
      f.plan.plan.set('two' as 'query-1', 'commit')
      f.host.confirm.mockResolvedValue('keep-tabs')
      f.host.disconnect.mockImplementationOnce(async () => { f.state.docs = f.state.docs.map(doc => doc.id === 'two' ? { ...doc, executionVersion: 1 } : doc) })
      const result = (await f.coordinator.disconnectMany(everyone)).get(id(2))!
      expect(result).toEqual({ status: 'failed', error: 'second-server: An affected document or query session changed while confirming disconnect. Review the latest state before trying again. 1 query session already ended as selected; those changes cannot be undone.' })
      expect(f.states()).toEqual(['disconnected', 'connected', 'disconnected'])
    })
    it('waits for one that is already being disconnected instead of asking about it again', async () => {
      const f = several(), answer = deferred<'keep-tabs'>()
      f.host.confirm.mockReturnValueOnce(answer.promise)
      const first = f.coordinator.disconnect(id(1)), many = f.coordinator.disconnectMany([id(1), id(2)])
      answer.resolve('keep-tabs')
      expect((await many).get(id(1))).toBe(await first)
      expect(f.host.confirm.mock.calls.map(([request]) => request.servers.map(server => server.name))).toEqual([['same-server'], ['second-server']])
      expect(f.states()).toEqual(['disconnected', 'disconnected', 'connecting'])
    })
    it('ends what is still connecting before the first one leaves, and not while a question is open', async () => {
      const f = several()
      f.host.confirm.mockImplementationOnce(async () => { expect(f.states()[2]).toBe('connecting'); return 'keep-tabs' })
      f.host.disconnect.mockImplementationOnce(async () => { expect(f.states()[2]).toBe('disconnected') })
      expect((await f.coordinator.disconnectMany(everyone)).get(id(3))).toMatchObject({ status: 'disconnected' })
      expect(f.host.disconnect).toHaveBeenCalledTimes(2)
    })
    it('says one that connected during the question stayed connected', async () => {
      const f = several()
      f.targets.cancelConnect(id(3))
      f.host.confirm.mockImplementationOnce(async () => {
        f.targets.completeConnect(f.targets.beginConnect(id(3), 1, id(31))!, { id: id(53), generation: 1 }, { principal: { provider: 'sqlserver', authentication: 'sql', id: 'alex' } })
        return 'keep-tabs'
      })
      expect((await f.coordinator.disconnectMany(everyone)).get(id(3))).toEqual({ status: 'stale', error: expect.stringContaining('The connection changed while confirming disconnect.') })
      expect(f.states()).toEqual(['disconnected', 'disconnected', 'connected'])
    })
    it('asks nothing more once the disconnect it waited for is canceled', async () => {
      const f = several(), answer = deferred<'cancel'>(), leaving = vi.fn()
      f.host.confirm.mockReturnValueOnce(answer.promise)
      const first = f.coordinator.disconnect(id(1)), many = f.coordinator.disconnectMany([id(1), id(2)], { leaving })
      answer.resolve('cancel')
      expect([...await many]).toEqual([[id(1), await first]])
      expect(f.host.confirm).toHaveBeenCalledOnce()
      expect(f.host.disconnect).not.toHaveBeenCalled()
      expect(leaving).not.toHaveBeenCalled()
    })
    it('goes ahead with the disconnects it only waits for: before one leaves, or at once when it is leaving already', async () => {
      const f = several(), answer = deferred<'keep-tabs'>(), teardown = deferred<void>(), called: string[] = []
      f.host.confirm.mockReturnValueOnce(answer.promise)
      f.host.disconnect.mockImplementationOnce(async () => { called.push('disconnect'); await teardown.promise })
      const first = f.coordinator.disconnect(id(1)), waiting = f.coordinator.disconnectMany([id(1)], { leaving: () => { called.push('waiting') } })
      expect(called).toEqual([])
      answer.resolve('keep-tabs')
      await vi.waitFor(() => expect(called).toEqual(['waiting', 'disconnect']))
      const late = f.coordinator.disconnectMany([id(1)], { leaving: () => { called.push('late') } })
      expect(called).toEqual(['waiting', 'disconnect', 'late'])
      teardown.resolve()
      expect((await waiting).get(id(1))).toBe(await first)
      expect((await late).get(id(1))).toBe(await first)
      expect(called).toHaveLength(3)
    })
  })
})

describe('Close Query Tabs with a query still running, through the services that own it', () => {
  it.each(['a summary naming another database', 'no summary, so its notice comes back', 'an edit meanwhile'] as const)('its cancelled run ends with %s', async outcome => {
    const f = workbenchFixture(), run = deferred<ApiResult<QueryResult>>(), handle = id(50)
    try {
      f.api.push(readyBackend(1))
      f.connections.accept(connectionInfo(handle), connectionOptions, id(1), { principal: { provider: 'sqlserver', authentication: 'sql', id: 'reader' } }, f.connections.beginConnect(connectionOptions, 1, id(1))!)
      const tab = f.documents.create('running.sql', 'WAITFOR DELAY 1', 'Sales', handle)
      // Its first run after a reconnect has something to say, and says it once the run has a session.
      f.documents.update(tab.id, { sessionNotice: 'restarted' })
      f.api.confirmClose.mockResolvedValue({ ok: true, value: 'discard' })
      f.api.confirmSessions.mockResolvedValue({ ok: true, value: 'proceed' })
      f.api.execute.mockReturnValueOnce(run.promise)
      f.api.cancel.mockImplementationOnce(async () => {
        if (outcome === 'an edit meanwhile') (f.documents.getModel(tab.id) as unknown as TestModel).edit('SELECT 2')
        run.resolve(outcome === 'no summary, so its notice comes back' ? { ok: false, error: 'Canceled.', code: 'CANCELLED' } : { ok: true, value: { ...queryOutput, status: 'cancelled', database: 'Accounts' } })
        return { ok: true, value: { cancelled: true } }
      })
      const running = f.queries.execute(tab.id)
      await vi.waitFor(() => expect(f.api.execute).toHaveBeenCalled())
      const disconnecting = f.disconnectCoordinator.disconnect(id(1))
      await vi.waitFor(() => expect(f.disconnectPrompts.getSnapshot()).toBeDefined())
      f.disconnectPrompts.answer(f.disconnectPrompts.getSnapshot()!.promptId, 'close-query-tabs')
      const result = await disconnecting
      await running
      if (outcome === 'an edit meanwhile') {
        expect(result).toMatchObject({ status: 'disconnected', closed: [], warning: expect.stringContaining('all query tabs stayed open') })
        expect(f.documents.get(tab.id)).toBeDefined()
      } else {
        expect(result).toEqual({ status: 'disconnected', closed: [tab.id], removed: false })
        expect(f.documents.get(tab.id)).toBeUndefined()
      }
      expect(f.api.disconnect).toHaveBeenCalledExactlyOnceWith(handle)
    } finally { f.dispose() }
  })
})
