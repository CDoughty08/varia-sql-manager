import { describe, expect, it, vi } from 'vitest'
import { estimatedPlanCacheCharacters, estimatedPlanLimits } from '../src/shared/estimated-plans'
import type { ApiResult, BigQuerySessionInfo, ConnectionInfo, QueryMultiResult, QueryResult, VariaApi } from '../src/shared/contracts'
import type { ClassifiedStatement } from '../src/shared/safety/guardrails'
import { bigQueryDisconnectedSessionMessage, bigQueryLostSessionMessage, cancelSettleMs, disconnectedSessionMessage, lostSessionMessage, newSessionMessage, QueryService, sessionRequests, stateBudgetMs, type QueryApi } from '../src/renderer/src/services/queries'
import { BigQuerySpendService } from '../src/renderer/src/bigquery/BigQuerySpendService'
import { CommandService } from '../src/renderer/src/core/commands'
import type { WorkbenchEvent } from '../src/renderer/src/core/types'
import type { ResultsService } from '../src/renderer/src/results/ResultsService'
import { EventBus } from '../src/renderer/src/core/events'
import { deferred, documentFixture } from './fixtures/documents'
import { executePendingQuery } from '../src/renderer/src/services/connection-opening'
import { defaultSettings, type SettingsValues } from '../src/shared/settings/catalog'

const output = (patch: Partial<QueryResult> = {}): QueryResult => ({
  status: 'completed', resultSets: [], discardedResultSets: 0, messages: [], recordsAffected: 0, elapsedMs: 1, completedBatches: 1, totalBatches: 1, database: 'master', messagesTruncated: false,
  budget: { usedBytes: 0, globalBytes: 1, queryBytes: 1, generation: 1, seq: 1 }, completedAt: '2026-10-08T21:48:01.1234567+00:00', ...patch
})
/** `commandTimeout` is the profile's Advanced property; `settings` are Tools › Options'. */
function fixture(commandTimeout?: number, wait?: (ms: number) => Promise<void>, settings: Partial<SettingsValues> = {}, isEstimateOnScreen?: (tabId: string, requestId: string) => boolean) {
  const docs = documentFixture()
  // The backend reports the connection string's timeout (0 unless the profile set one); queries read the profile's.
  const connection: ConnectionInfo & { lost?: true; options: { advanced?: { commandTimeout?: number } } } = {
    id: 'server-a', server: 'localhost', database: 'master', serverVersion: '17', commandTimeout: commandTimeout ?? 0, generation: 1, options: commandTimeout === undefined ? {} : { advanced: { commandTimeout } }
  }
  const api = {
    estimatePlan: vi.fn<VariaApi['estimatePlan']>(async () => ({ ok: true, value: { plans: [], database: 'master' } })),
    execute: vi.fn<QueryApi['execute']>(async () => ({ ok: true, value: output() })),
    cancel: vi.fn<VariaApi['cancel']>(async () => ({ ok: true, value: { cancelled: true } })),
    confirmSessions: vi.fn<VariaApi['confirmSessions']>(async () => ({ ok: true, value: 'cancel' })),
    // No session until a test says otherwise, as the backend answers for a query that never ran.
    querySessionState: vi.fn<VariaApi['querySessionState']>(async () => ({ ok: false, error: 'This query has no open SQL session.', code: 'SESSION_CLOSED' }))
  }
  const calls: string[] = []
  const results = { begin: vi.fn<ResultsService['begin']>(tabId => { calls.push('begin ' + tabId) }), finish: vi.fn() }
  api.execute.mockImplementation(async () => { calls.push('execute'); return { ok: true, value: output() } })
  const queries = new QueryService(docs.documents, api, id => id === connection.id ? connection : undefined, docs.events, results, () => 1000, wait, () => ({ ...defaultSettings, ...settings }), undefined, isEstimateOnScreen)
  const tab = docs.documents.create('query.sql', 'SELECT 1', 'master', connection.id)
  const events: WorkbenchEvent[] = []
  docs.events.subscribe(event => { events.push(event) })
  return { ...docs, bus: docs.events, queries, queryApi: api, connection, tab, events, results, calls }
}
const fullEstimate = estimatedPlanLimits.characters
const fullSlots = estimatedPlanCacheCharacters / fullEstimate
const estimateResponse = (...sizes: number[]): Awaited<ReturnType<VariaApi['estimatePlan']>> => ({
  ok: true, value: { database: 'master', plans: sizes.map((size, index) => ({ batchNumber: index + 1, iteration: 1, xml: 'x'.repeat(size) })) }
})
function estimateFixture() {
  const onScreen = vi.fn<(tabId: string, requestId: string) => boolean>(() => false)
  const f = fixture(undefined, undefined, {}, onScreen)
  const create = () => f.documents.create('estimate.sql', 'SELECT 1', 'master', f.connection.id).id
  const state = (id: string) => f.queries.getSnapshot()[id].estimated!
  const characters = () => Object.values(f.queries.getSnapshot()).reduce((sum, tab) =>
    sum + (tab.estimated?.result?.plans.reduce((total, plan) => total + plan.xml.length, 0) ?? 0), 0)
  f.queryApi.estimatePlan.mockResolvedValue(estimateResponse(fullEstimate))
  const fill = async (count: number) => {
    const ids = Array.from({ length: count }, create)
    for (const id of ids) await f.queries.estimate(id)
    return ids
  }
  return { ...f, onScreen, create, state, characters, fill }
}
describe('query orchestration', () => {
  it.each(['execute', 'parse', 'estimate'] as const)('notifies version observers once for %s on whitespace without clearing previous output', async operation => {
    const f = fixture()
    await f.queries.execute()
    const before = f.queries.getSnapshot()
    const versions: number[] = []
    const stop = f.queries.subscribe(() => versions.push(f.queries.executionVersion(f.tab.id)))
    vi.spyOn(f.documents, 'getExecuteText').mockReturnValue({ sql: ' ', startLine: 1, startColumn: 7 })
    const skipped = f.queries[operation](f.tab.id)
    expect(versions).toEqual([2])
    await skipped
    expect(versions).toEqual([2])
    expect(f.queries.getSnapshot()).toBe(before)
    expect(f.results.begin).toHaveBeenCalledOnce()
    expect(f.queryApi.execute).toHaveBeenCalledOnce()
    expect(f.queryApi.estimatePlan).not.toHaveBeenCalled()
    stop()
    f.queries.dispose()
  })

  it.each([[true, 'second'], [false, 'first']] as const)('leaves Next at the statement after the one a refused run brought into view (%s: the %s)', async (shown, next) => {
    const f = fixture()
    const statement = (line: number): ClassifiedStatement => ({ category: 'dmlUnscoped', kind: 'DELETE', startLine: line, startColumn: 1, endLine: line, endColumn: 9, batchNumber: 1, tempOnly: false, readOnlyAllowed: false, summary: `DELETE ${line}` })
    const blocked = [statement(2), statement(5)]
    f.queries.setSafetyGate(async () => ({ allowed: false, blocked, summary: 'DELETE is blocked in Read-Only mode.' }))
    // An editor that shows other text by now is not moved.
    const reveal = vi.spyOn(f.documents, 'revealLine').mockReturnValue(shown)
    await f.queries.execute()
    expect(f.queryApi.execute).not.toHaveBeenCalled()
    expect(reveal).toHaveBeenCalledOnce()
    expect(reveal.mock.calls[0].slice(0, 2)).toEqual([f.tab.id, 2])
    expect(f.queries.nextReadOnlyBlockedStatement(f.tab.id)).toBe(blocked[next === 'second' ? 1 : 0])
    // A user who went on to something else during the check is not pulled back.
    reveal.mockClear().mockReturnValue(true)
    const events: string[] = []
    f.queries.followUser = id => { events.push(`follows ${id === f.tab.id}`); return () => { events.push('asks'); return false } }
    f.queries.setSafetyGate(async () => { events.push('checks'); return { allowed: false, blocked, summary: 'DELETE is blocked in Read-Only mode.' } })
    await f.queries.execute()
    expect(events).toEqual(['follows true', 'checks', 'asks'])
    expect(reveal).not.toHaveBeenCalled()
    expect(f.queries.nextReadOnlyBlockedStatement(f.tab.id)).toBe(blocked[0])
    f.queries.dispose()
  })

  it('keeps the newer BigQuery run registered when a version listener starts it during a skipped run', async () => {
    const f = fixture(), pending = deferred<ApiResult<QueryResult>>()
    Object.assign(f.connection, { providerId: 'bigquery' })
    const confirmRunningJob = vi.fn<VariaApi['confirmRunningJob']>(async () => ({ ok: true, value: 'cancel' }))
    Object.assign(f.queryApi, { confirmRunningJob })
    f.queryApi.execute.mockReturnValueOnce(pending.promise)
    vi.spyOn(f.documents, 'getExecuteText').mockReturnValueOnce({ sql: ' ', startLine: 1, startColumn: 7 })
    let newer: Promise<void> | undefined
    const versions: number[] = []
    const stop = f.queries.subscribe(() => {
      versions.push(f.queries.executionVersion(f.tab.id))
      if (versions.length === 1) newer = f.queries.execute()
    })
    await f.queries.execute()
    stop()
    expect(versions).toEqual([1, 2])
    expect(f.queryApi.execute).toHaveBeenCalledOnce()
    f.results.begin.mock.calls[0][3]?.onJob?.({ type: 'query.job', project: 'example-project', jobId: 'job_1',
      state: 'running', transaction: 'none', auxiliary: false })
    await f.queries.closeRunningJob(f.tab.id)
    expect(confirmRunningJob).toHaveBeenCalledOnce()
    pending.resolve({ ok: true, value: output() })
    await newer
    f.queries.dispose()
  })

  it('announces an estimate only after publishing its outcome and ignores a forgotten request', async () => {
    const f = fixture(), finished: string[] = []
    f.bus.subscribe(event => {
      if (event.type !== 'query.estimateFinished') return
      const state = f.queries.getSnapshot()[event.tabId]
      if (!state?.running && state?.estimated?.requestId === event.requestId) finished.push(event.requestId)
    })
    await f.queries.estimate(f.tab.id)
    const pending = deferred<Awaited<ReturnType<VariaApi['estimatePlan']>>>()
    f.queryApi.estimatePlan.mockReturnValueOnce(pending.promise)
    const run = f.queries.estimate(f.tab.id)
    f.queries.forget(f.tab.id)
    pending.resolve(estimateResponse(32))
    await run
    expect(finished).toEqual([f.queryApi.estimatePlan.mock.calls[0][0].requestId])
    expect(f.events.filter(event => event.type === 'query.estimateFinished')).toHaveLength(1)
  })
  it('collects session choices without cancelling an execution until the complete preflight is applied', async () => {
    const f = fixture(), pending = deferred<ApiResult<QueryResult>>()
    f.queryApi.execute.mockReturnValueOnce(pending.promise)
    const run = f.queries.execute()
    f.queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'proceed' })
    const prepared = await f.queries.prepareSessions('disconnect', [f.tab.id])
    expect(prepared?.plan.get(f.tab.id)).toBe('rollback')
    expect(f.queryApi.cancel).not.toHaveBeenCalled()
    let shown: unknown
    f.queryApi.cancel.mockImplementationOnce(async () => {
      shown = f.queries.getSnapshot()[f.tab.id].running
      pending.resolve({ ok: true, value: output({ status: 'cancelled' }) })
      return { ok: true, value: { cancelled: true } }
    })
    await f.queries.cancelPreparedSessions(prepared!)
    await run
    expect(f.queryApi.cancel).toHaveBeenCalledTimes(1)
    // Shown as canceling meanwhile, as by Cancel.
    expect(shown).toMatchObject({ canceling: true })
    expect(f.queries.isRunning(f.tab.id)).toBe(false)
  })
  it.each(['response', 'rejection'] as const)('fails strict cancellation on %s without treating acknowledgement as completion', async kind => {
    const f = fixture(), pending = deferred<ApiResult<QueryResult>>()
    f.queryApi.execute.mockReturnValueOnce(pending.promise)
    const run = f.queries.execute()
    f.queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'proceed' })
    const prepared = await f.queries.prepareSessions('disconnect', [f.tab.id])
    if (kind === 'response') f.queryApi.cancel.mockResolvedValueOnce({ ok: false, error: 'Cancel transport failed.' })
    else f.queryApi.cancel.mockRejectedValueOnce(new Error('Cancel transport failed.'))
    await expect(f.queries.cancelPreparedSessions(prepared!)).rejects.toThrow('outcome may be unknown')
    expect(f.queries.isRunning(f.tab.id)).toBe(true)
    expect(f.queries.getSnapshot()[f.tab.id].running).not.toHaveProperty('canceling')
    pending.resolve({ ok: true, value: output() })
    await run
  })
  it('retains tabs when cancellation settles without execution completion and rejects a superseded preflight', async () => {
    const f = fixture(undefined, ms => ms === cancelSettleMs ? Promise.resolve() : new Promise(() => {})), pending = deferred<ApiResult<QueryResult>>()
    f.queryApi.execute.mockReturnValueOnce(pending.promise)
    const run = f.queries.execute()
    f.queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'proceed' })
    const prepared = await f.queries.prepareSessions('disconnect', [f.tab.id])
    await expect(f.queries.cancelPreparedSessions(prepared!)).rejects.toThrow('has not reported completion')
    expect(f.documents.get(f.tab.id)).toBeDefined()
    pending.resolve({ ok: true, value: output() })
    await run
    await f.queries.execute()
    expect(prepared?.current()).toBe(false)
    await expect(f.queries.cancelPreparedSessions(prepared!)).rejects.toThrow('session changed')
  })
  it('preserves original result provenance after disconnect and reconnect until another execution replaces it', async () => {
    const f = fixture()
    f.queryApi.execute.mockResolvedValueOnce({ ok: true, value: output({ spid: 53 }) })
    await f.queries.execute()
    const before = f.queries.getSnapshot()[f.tab.id], provenance = before.provenance
    f.queries.sessionEnded(f.tab.id)
    Object.assign(f.connection, { generation: 2 })
    expect(f.queries.getSnapshot()[f.tab.id]).toMatchObject({ summary: before.summary, provenance })
    expect(f.queries.getSnapshot()[f.tab.id].session).toBeUndefined()
    expect(provenance).toMatchObject({ generation: 1, connectionId: 'server-a', database: 'master' })
    expect(f.results.finish).toHaveBeenCalledTimes(1)
    await f.queries.execute()
    expect(f.queries.getSnapshot()[f.tab.id].provenance).toMatchObject({ generation: 2 })
    expect(f.queries.getSnapshot()[f.tab.id].provenance?.queryId).not.toBe(provenance?.queryId)
  })
  it('requests session estimation explicitly, publishes its SPID and preserves grids, toggles and statistics', async () => {
    const f = fixture()
    f.documents.update(f.tab.id, { includeActualPlan: true, includeClientStatistics: true, includeLivePlan: true })
    await f.queries.execute()
    const previous = f.queries.getSnapshot()[f.tab.id], statistics = f.queries.statistics.getSnapshot()
    f.queryApi.estimatePlan.mockResolvedValueOnce({ ok: true, value: { database: 'tempdb', plans: [], session: { spid: 55, login: 'reader' } } })
    await f.queries.estimate(f.tab.id, 'session')
    expect(f.queryApi.estimatePlan).toHaveBeenCalledWith(expect.objectContaining({ mode: 'session' }))
    expect(f.queries.getSnapshot()[f.tab.id]).toMatchObject({ summary: previous.summary, session: { connectionId: f.connection.id, spid: 55 }, estimated: { mode: 'session' } })
    expect(f.documents.get(f.tab.id)).toMatchObject({ database: 'master', includeActualPlan: true, includeLivePlan: true, includeClientStatistics: true })
    expect(f.queries.statistics.getSnapshot()).toBe(statistics)
    expect(f.results.begin).toHaveBeenCalledTimes(1)
    expect(f.results.finish).toHaveBeenCalledTimes(1)
  })
  it('forgets a session lost during estimate cleanup, keeps grids, and marks the next execution as a new session', async () => {
    const f = fixture()
    f.queryApi.execute.mockResolvedValueOnce({ ok: true, value: output({ spid: 51 }) })
    await f.queries.execute()
    const summary = f.queries.getSnapshot()[f.tab.id].summary
    f.queryApi.estimatePlan.mockResolvedValueOnce({ ok: false, code: 'SESSION_LOST', error: 'Capture cleanup failed; session closed.' })
    await f.queries.estimate(f.tab.id, 'session')
    expect(f.queries.getSnapshot()[f.tab.id]).toMatchObject({ summary, estimated: { error: expect.stringContaining('session closed') } })
    expect(f.queries.getSnapshot()[f.tab.id].session).toBeUndefined()
    expect(f.documents.get(f.tab.id)?.sessionNotice).toBe('lost')
  })
  it('uses the running-query close prompt while session estimation owns the session, without trying to read its transaction', async () => {
    const f = fixture()
    const pending = deferred<Awaited<ReturnType<VariaApi['estimatePlan']>>>()
    f.queryApi.estimatePlan.mockReturnValueOnce(pending.promise)
    const run = f.queries.estimate(f.tab.id, 'session')
    expect(await f.queries.confirmSessions('close', [f.tab.id])).toBeUndefined()
    expect(f.queryApi.querySessionState).not.toHaveBeenCalled()
    expect(f.queryApi.confirmSessions).toHaveBeenCalledWith({ action: 'close', tabs: [{ name: 'query.sql', running: true, transactions: 0 }] })
    expect(f.queryApi.cancel).not.toHaveBeenCalled()
    f.queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'proceed' })
    f.queryApi.cancel.mockImplementationOnce(async () => {
      pending.resolve({ ok: false, code: 'CANCELLED', error: 'Canceled; capture cleanup completed.' })
      return { ok: true, value: { cancelled: true } }
    })
    expect(await f.queries.confirmSessions('close', [f.tab.id])).toEqual(new Map([[f.tab.id, 'rollback']]))
    await run
  })
  it('requests live capture per query tab and retains run identity until the next execution', async () => {
    const f = fixture()
    f.documents.update(f.tab.id, { includeLivePlan: true })
    await f.queries.execute()
    const args = f.queryApi.execute.mock.calls[0][0]
    expect(args.includeLivePlan).toBe(true)
    expect(args).not.toHaveProperty('includeActualPlan')
    expect(args).not.toHaveProperty('includeClientStatistics')
    expect(f.queries.getSnapshot()[f.tab.id].livePlan?.queryId).toBe(args.queryId)
    f.documents.update(f.tab.id, { includeLivePlan: false })
    await f.queries.execute()
    expect(f.queryApi.execute.mock.calls[1][0]).not.toHaveProperty('includeLivePlan')
    expect(f.queries.getSnapshot()[f.tab.id].livePlan).toBeUndefined()
  })
  it('keeps client statistics opt-in independent and separates comparisons when live capture changes', async () => {
    const f = fixture()
    f.documents.update(f.tab.id, { includeClientStatistics: true })
    await f.queries.execute()
    expect(f.queryApi.execute.mock.calls[0][0]).toMatchObject({ includeClientStatistics: true })
    expect(f.queryApi.execute.mock.calls[0][0]).not.toHaveProperty('includeLivePlan')
    f.documents.update(f.tab.id, { includeLivePlan: true })
    await f.queries.execute()
    expect(f.queryApi.execute.mock.calls[1][0]).toMatchObject({ includeClientStatistics: true, includeLivePlan: true })
    f.documents.update(f.tab.id, { includeLivePlan: false, includeActualPlan: true })
    await f.queries.execute()
    expect(f.queries.statistics.getSnapshot()[f.tab.id].map(run => [run.scope, run.actualPlan, run.livePlan])).toEqual([[1, false, false], [2, true, true], [3, true, false]])
  })
  it('preserves an estimate output choice through completion and opens each new estimate on its plan', async () => {
    const { queries, queryApi, tab, bus } = fixture()
    bus.emit({ type: 'query.outputSelected', tabId: tab.id, view: 'messages' })
    expect(queries.getSnapshot()[tab.id]).toBeUndefined()
    const pending = deferred<Awaited<ReturnType<VariaApi['estimatePlan']>>>()
    queryApi.estimatePlan.mockReturnValueOnce(pending.promise)
    const run = queries.estimate()
    expect(queries.getSnapshot()[tab.id].estimated?.view).toBe('plan')
    bus.emit({ type: 'query.outputSelected', tabId: tab.id, view: 'messages' })
    pending.resolve({ ok: true, value: { plans: [], database: 'master' } })
    await run
    expect(queries.getSnapshot()[tab.id].estimated?.view).toBe('messages')
    await queries.estimate()
    expect(queries.getSnapshot()[tab.id].estimated?.view).toBe('plan')
  })
  it('keeps the ordinary transaction decision when closing during an isolated estimate', async () => {
    const { queries, queryApi, tab } = fixture()
    const pending = deferred<Awaited<ReturnType<VariaApi['estimatePlan']>>>()
    queryApi.estimatePlan.mockReturnValueOnce(pending.promise)
    queryApi.querySessionState.mockResolvedValueOnce({ ok: true, value: { transactionCount: 1, checked: true } })
    const run = queries.estimate()
    queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'commit' })
    queryApi.cancel.mockImplementationOnce(async () => {
      pending.resolve({ ok: false, error: 'Estimate canceled.', code: 'CANCELLED' })
      return { ok: true, value: { cancelled: true } }
    })
    expect(await queries.confirmSessions('close', [tab.id])).toEqual(new Map([[tab.id, 'commit']]))
    expect(queryApi.querySessionState).toHaveBeenCalledExactlyOnceWith(tab.id)
    expect(queryApi.confirmSessions.mock.calls).toEqual([
      [{ action: 'close', tabs: [{ name: 'query.sql', transactions: 1, running: false }] }]
    ])
    await run
  })
  it('keeps an estimate running when the transaction prompt is cancelled, and stops it on close without a transaction', async () => {
    const { queries, queryApi, tab } = fixture()
    const pending = deferred<Awaited<ReturnType<VariaApi['estimatePlan']>>>()
    queryApi.estimatePlan.mockReturnValueOnce(pending.promise)
    queryApi.querySessionState.mockResolvedValueOnce({ ok: true, value: { transactionCount: 1, checked: true } })
    const run = queries.estimate()
    expect(await queries.confirmSessions('close', [tab.id])).toBeUndefined()
    expect(queryApi.cancel).not.toHaveBeenCalled()
    expect(queries.isRunning(tab.id)).toBe(true)
    queryApi.querySessionState.mockResolvedValueOnce({ ok: true, value: { transactionCount: 0, checked: true } })
    queryApi.cancel.mockImplementationOnce(async () => {
      pending.resolve({ ok: false, error: 'Estimate canceled.', code: 'CANCELLED' })
      return { ok: true, value: { cancelled: true } }
    })
    expect(await queries.confirmSessions('close', [tab.id])).toEqual(new Map())
    expect(queryApi.confirmSessions).toHaveBeenCalledOnce()
    expect(queryApi.cancel).toHaveBeenCalledOnce()
    await run
  })
  it('estimates the selected text without streaming results or changing the ordinary session and actual-plan toggle', async () => {
    const f = fixture()
    f.documents.update(f.tab.id, { includeActualPlan: true, includeClientStatistics: true, includeLivePlan: true })
    f.queryApi.execute.mockResolvedValueOnce({ ok: true, value: output({ spid: 47, login: 'reader' }) })
    await f.queries.execute()
    const statistics = f.queries.statistics.getSnapshot()
    vi.spyOn(f.documents, 'getExecuteText').mockReturnValue({ sql: 'SELECT selected', startLine: 9, startColumn: 1 })
    f.results.begin.mockClear(); f.results.finish.mockClear(); f.queryApi.execute.mockClear()
    const previous = f.queries.getSnapshot()[f.tab.id]
    const deferredPlan = deferred<Awaited<ReturnType<VariaApi['estimatePlan']>>>()
    f.queryApi.estimatePlan.mockReturnValue(deferredPlan.promise)
    const pending = f.queries.estimate()
    expect(f.queries.isRunning(f.tab.id)).toBe(true)
    expect(f.queries.canExecute()).toBe(false)
    await f.queries.estimate(); await f.queries.execute()
    expect(f.queryApi.estimatePlan).toHaveBeenCalledTimes(1)
    expect(f.queryApi.estimatePlan).toHaveBeenCalledWith({ connectionId: f.connection.id, sessionId: f.tab.id, database: 'master', sql: 'SELECT selected', startLine: 9, requestId: expect.any(String) })
    await f.queries.cancel()
    expect(f.queryApi.cancel).toHaveBeenCalledWith(f.queryApi.estimatePlan.mock.calls[0][0].requestId)
    expect(f.queries.isRunning(f.tab.id)).toBe(true)
    deferredPlan.resolve({ ok: true, value: { plans: [{ xml: '<ShowPlanXML/>', batchNumber: 1, iteration: 1 }], database: 'tempdb' } })
    await pending
    expect(f.queries.getSnapshot()[f.tab.id]).toMatchObject({ summary: previous.summary, session: previous.session, estimated: { result: { database: 'tempdb' } } })
    expect(f.queries.statistics.getSnapshot()).toBe(statistics)
    expect(f.documents.active).toMatchObject({ database: 'master', includeActualPlan: true, includeClientStatistics: true })
    expect(f.results.begin).not.toHaveBeenCalled(); expect(f.results.finish).not.toHaveBeenCalled(); expect(f.queryApi.execute).not.toHaveBeenCalled()
    await f.queries.execute()
    expect(f.queries.getSnapshot()[f.tab.id].estimated).toBeUndefined()
    expect(f.queryApi.execute).toHaveBeenCalledWith(expect.objectContaining({ includeActualPlan: true }))
  })
  it('shows estimate failures separately and skips blank SQL', async () => {
    const f = fixture()
    f.queryApi.estimatePlan.mockResolvedValue({ ok: false, error: 'SHOWPLAN permission denied', code: 'SQL_ERROR' })
    await f.queries.estimate()
    expect(f.queries.getSnapshot()[f.tab.id].estimated?.error).toBe('SHOWPLAN permission denied')
    expect(f.queries.isRunning(f.tab.id)).toBe(false)
    vi.spyOn(f.documents, 'getExecuteText').mockReturnValue({ sql: '  ', startLine: 1, startColumn: 1 })
    await f.queries.estimate()
    expect(f.queryApi.estimatePlan).toHaveBeenCalledTimes(1)
    f.queries.dispose()
  })
  it('does not resurrect a closed tab when its cancelled estimate answers late', async () => {
    const f = fixture(undefined, async () => {})
    const pending = deferred<Awaited<ReturnType<VariaApi['estimatePlan']>>>()
    f.queryApi.estimatePlan.mockReturnValue(pending.promise)
    const run = f.queries.estimate()
    f.queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'proceed' })
    await f.queries.confirmSessions('close', [f.tab.id])
    await f.documents.runTask(() => f.documents.close(f.tab.id, 'rollback'))
    f.queries.forget(f.tab.id)
    pending.resolve({ ok: true, value: { plans: [], database: 'master' } })
    await run
    expect(f.queries.getSnapshot()[f.tab.id]).toBeUndefined()
    expect(f.results.begin).not.toHaveBeenCalled(); expect(f.results.finish).not.toHaveBeenCalled()
  })
  it('does not finalize an estimate forgotten while notifying subscribers of session loss', async () => {
    const f = fixture(), id = f.tab.id
    f.queryApi.execute.mockResolvedValueOnce({ ok: true, value: output({ spid: 47 }) })
    await f.queries.execute(id)
    const unsubscribe = f.queries.subscribe(() => {
      const state = f.queries.getSnapshot()[id]
      if (state?.running?.kind === 'estimate' && !state.session) f.queries.forget(id)
    })
    f.queryApi.estimatePlan.mockResolvedValueOnce({ ok: false, code: 'SESSION_LOST', error: 'Session closed.' })
    await f.queries.estimate(id, 'session')
    unsubscribe()
    expect(f.queries.getSnapshot()[id]).toBeUndefined()
  })
  it('checks visibility by request at completion, keeping the requester and releasing a hidden estimate only above the XML cap', async () => {
    const f = estimateFixture()
    const shown = f.tab.id, hidden = f.create()
    await f.queries.estimate(shown)
    await f.queries.execute(hidden)
    const summary = f.queries.getSnapshot()[hidden].summary
    await f.queries.estimate(hidden, 'session')
    const requestId = f.state(hidden).requestId
    f.bus.emit({ type: 'query.outputSelected', tabId: hidden, view: 'results' })
    await f.fill(fullSlots - 2)
    expect(f.characters()).toBe(estimatedPlanCacheCharacters)
    const requester = f.create(), response = deferred<Awaited<ReturnType<VariaApi['estimatePlan']>>>()
    f.onScreen.mockImplementation(id => id === hidden)
    f.queryApi.estimatePlan.mockReturnValueOnce(response.promise)
    const pending = f.queries.estimate(requester)
    expect(f.onScreen).not.toHaveBeenCalled()
    f.onScreen.mockImplementation((id, request) => id === shown && request === f.state(shown).requestId)
    response.resolve(estimateResponse(1))
    await pending
    expect(f.state(shown).result?.plans.length).toBe(1)
    expect(f.state(requester).result?.plans[0].xml).toBe('x')
    expect(f.characters()).toBe(estimatedPlanCacheCharacters - fullEstimate + 1)
    expect(f.queries.getSnapshot()[hidden].summary).toBe(summary)
    expect(f.state(hidden)).toEqual({ requestId, connectionId: f.connection.id, mode: 'session', view: 'results', released: true })
  })
  it('falls back to the oldest completed visible estimate, even after a new estimate in an older tab', async () => {
    const f = estimateFixture()
    await f.queries.estimate(f.tab.id)
    const [oldest] = await f.fill(fullSlots - 1)
    await f.queries.estimate(f.tab.id)
    const requester = f.create()
    f.onScreen.mockImplementation(id => id !== requester)
    await f.queries.estimate(requester)
    expect(f.state(f.tab.id).result?.plans.length).toBe(1)
    expect(f.state(oldest).released).toBe(true)
    expect(f.state(requester).result?.plans.length).toBe(1)
    expect(f.characters()).toBe(estimatedPlanCacheCharacters)
  })
  it('releases only enough whole estimates across visibility tiers and leaves empty, failed and pending outcomes alone', async () => {
    const f = estimateFixture()
    const empty = f.tab.id, failed = f.create(), loading = f.create()
    f.queryApi.estimatePlan.mockResolvedValueOnce(estimateResponse()).mockResolvedValueOnce({ ok: false, error: 'No SHOWPLAN access', code: 'SQL_ERROR' })
    await f.queries.estimate(empty)
    await f.queries.estimate(failed)
    const response = deferred<Awaited<ReturnType<VariaApi['estimatePlan']>>>()
    f.queryApi.estimatePlan.mockReturnValueOnce(response.promise)
    const pending = f.queries.estimate(loading)
    const prior = [empty, failed, loading].map(f.state)
    const visible = f.create(), hidden = f.create()
    f.queryApi.estimatePlan.mockResolvedValueOnce(estimateResponse(fullEstimate / 2)).mockResolvedValueOnce(estimateResponse(1, fullEstimate / 2 - 1))
    await f.queries.estimate(visible)
    await f.queries.estimate(hidden)
    await f.fill(fullSlots - 1)
    f.onScreen.mockImplementation(id => id !== hidden)
    await f.queries.estimate(f.create())
    expect(f.characters()).toBe(estimatedPlanCacheCharacters)
    expect([empty, failed, loading].map(f.state)).toEqual(prior)
    expect([visible, hidden].map(id => f.state(id).released)).toEqual([true, true])
    response.resolve(estimateResponse())
    await pending
  })
  it.each([false, true])('keeps estimates in the budget through preflight cancellation (multi=%s)', async multi => {
    const f = estimateFixture()
    const id = f.tab.id
    await f.queries.estimate(id)
    const requestId = f.state(id).requestId
    await f.fill(fullSlots - 1)
    const prompt = deferred<{ allowed: false }>()
    f.queries.setSafetyGate(() => prompt.promise)
    if (multi) f.documents.toMultiServer(id, [{ provider: 'sqlserver', connectionId: f.connection.id, database: 'master', enabled: true }])
    const signal = multi ? f.queries.beginMultiGate(id) : undefined
    const pending = multi ? undefined : f.queries.execute(id)
    expect(f.queries.isGated(id)).toBe(true)
    f.bus.emit({ type: 'query.outputSelected', tabId: id, view: 'results' })
    await f.queries.estimate(f.create())
    if (multi) f.queries.endMultiGate(id, true, signal)
    else prompt.resolve({ allowed: false })
    await pending
    expect(f.characters()).toBe(estimatedPlanCacheCharacters)
    expect(f.state(id)).toMatchObject({ requestId, view: 'results', released: true })
    expect(f.queryApi.execute).not.toHaveBeenCalled()
  })
  it('keeps explicit estimate view changes through cancelled preflight and clears the prior estimate on dispatch', async () => {
    const f = estimateFixture(), id = f.tab.id
    await f.queries.estimate(id)
    const requestId = f.state(id).requestId
    f.queries.setSafetyGate(async () => ({ allowed: false }))
    const cancelled = f.queries.execute(id)
    f.bus.emit({ type: 'query.outputSelected', tabId: id, view: 'messages' })
    await cancelled
    expect(f.state(id)).toMatchObject({ requestId, view: 'messages' })
    f.queries.setSafetyGate(async () => ({ allowed: true }))
    let estimateOnDispatch = true
    f.results.begin.mockImplementation(() => { estimateOnDispatch = !!f.state(id) })
    await f.queries.execute(id)
    expect(estimateOnDispatch).toBe(false)
    expect(f.queryApi.execute).toHaveBeenCalledOnce()
    expect(f.state(id)).toBeUndefined()
  })
  it('reserves execution before notifying statistics listeners, preventing a reentrant second execution', async () => {
    const { documents, queries, queryApi, tab } = fixture()
    documents.update(tab.id, { includeClientStatistics: true })
    const unsub = queries.statistics.subscribe(() => { if (queries.statistics.getSnapshot()[tab.id]?.at(-1)?.status === 'running') void queries.execute() })
    await queries.execute()
    expect(queryApi.execute).toHaveBeenCalledOnce()
    expect(queries.statistics.getSnapshot()[tab.id]).toHaveLength(1)
    unsub()
  })
  it('collects only included executions, retains comparisons across result replacement, and forgets closed tabs', async () => {
    const { documents, queries, queryApi, tab, bus } = fixture()
    await queries.execute()
    expect(queryApi.execute.mock.calls[0][0]).not.toHaveProperty('includeClientStatistics')
    expect(queries.statistics.getSnapshot()).toEqual({})
    documents.update(tab.id, { includeClientStatistics: true })
    queryApi.execute.mockResolvedValue({ ok: true, value: output({ spid: 50, clientStatistics: { counters: { BytesReceived: 400 } } }) })
    await queries.execute(); await queries.execute()
    expect(queryApi.execute.mock.calls[1][0]).toHaveProperty('includeClientStatistics', true)
    expect(queries.statistics.getSnapshot()[tab.id]).toHaveLength(2)
    bus.emit({ type: 'session.ended', tabId: tab.id }); await queries.execute()
    expect(queries.statistics.getSnapshot()[tab.id].at(-1)?.scope).toBe(2)
    bus.emit({ type: 'documents.closed', tabId: tab.id })
    expect(queries.statistics.getSnapshot()).toEqual({})
  })
  it.each([0, 7, undefined])('uses the document session and preserves timeout %s', async timeout => {
    const { queries, queryApi, tab } = fixture(timeout)
    await queries.execute()
    // Rows are bounded by the backend's memory budget only, and every result set up to 1,000 is kept.
    expect(queryApi.execute).toHaveBeenCalledWith(expect.objectContaining({ sessionId: tab.id, sql: 'SELECT 1', startLine: 1, timeoutSeconds: timeout ?? 0, maxRows: 0, maxResultSets: 1000 }))
    expect(queryApi.execute.mock.calls[0][0]).not.toHaveProperty('stopOnError')
  })
  it('takes the execution time-out from Tools › Options unless the profile sets a command timeout', async () => {
    const options = { 'queryExecution.executionTimeout': 30 }
    const fromSettings = fixture(undefined, undefined, options)
    await fromSettings.queries.execute()
    expect(fromSettings.queryApi.execute.mock.calls[0][0].timeoutSeconds).toBe(30)
    // An explicit 0 in the profile means no timeout, whatever Options says.
    for (const timeout of [0, 7]) {
      const fromProfile = fixture(timeout, undefined, options)
      await fromProfile.queries.execute()
      expect(fromProfile.queryApi.execute.mock.calls[0][0].timeoutSeconds).toBe(timeout)
    }
  })
  it('sends stopOnError only when it is on, and the result-set limit Options sets', async () => {
    const { queries, queryApi } = fixture(undefined, undefined, { 'queryExecution.stopOnError': true, 'queryResults.grid.maxResultSets': 5 })
    await queries.execute()
    expect(queryApi.execute.mock.calls[0][0]).toMatchObject({ stopOnError: true, maxResultSets: 5, maxRows: 0 })
  })
  it('sends the limit on rows kept that Options sets, and none by default', async () => {
    const limited = fixture(undefined, undefined, { 'queryResults.grid.maxRows': 250_000 })
    await limited.queries.execute()
    expect(limited.queryApi.execute.mock.calls[0][0]).toMatchObject({ maxRows: 250_000 })
    const plain = fixture()
    await plain.queries.execute()
    expect(plain.queryApi.execute.mock.calls[0][0]).toMatchObject({ maxRows: 0 })
    // Discard results after execution is asked of the backend only when on.
    expect(plain.queryApi.execute.mock.calls[0][0]).not.toHaveProperty('discardResults')
    const discarding = fixture(undefined, undefined, { 'queryResults.grid.discardResults': true })
    await discarding.queries.execute()
    expect(discarding.queryApi.execute.mock.calls[0][0]).toMatchObject({ discardResults: true })
  })
  it('sends the per-cell character and binary caps that Options sets', async () => {
    const custom = fixture(undefined, undefined, {
      'queryResults.grid.maxTextChars': 200_000,
      'queryResults.grid.maxDocumentChars': 3_000_000,
      'queryResults.grid.maxBinaryBytes': 512_000
    })
    await custom.queries.execute()
    expect(custom.queryApi.execute.mock.calls[0][0]).toMatchObject({
      maxTextChars: 200_000,
      maxDocumentChars: 3_000_000,
      maxBinaryBytes: 512_000
    })
    expect(custom.results.begin.mock.calls[0][3]).toMatchObject({
      cellCaps: { text: 200_000, document: 3_000_000, binary: 512_000 }
    })
    const defaults = fixture()
    await defaults.queries.execute()
    expect(defaults.queryApi.execute.mock.calls[0][0]).toMatchObject({
      maxTextChars: 65_535,
      maxDocumentChars: 2_097_152,
      maxBinaryBytes: 32_766
    })
    expect(defaults.results.begin.mock.calls[0][3]).not.toHaveProperty('cellCaps')
  })
  it('tells the results a run discards, and the next run after the setting is turned off keeps its rows', async () => {
    const settings: { -readonly [K in keyof SettingsValues]?: SettingsValues[K] } = { 'queryResults.grid.discardResults': true }
    const f = fixture(undefined, undefined, settings)
    await f.queries.execute()
    expect(f.results.begin.mock.calls[0][3]).toEqual({ discard: true, onStopping: expect.any(Function) })
    settings['queryResults.grid.discardResults'] = false
    await f.queries.execute()
    expect(f.results.begin.mock.calls[1][3]).toEqual({ discard: false, onStopping: expect.any(Function) })
    expect(f.queryApi.execute.mock.calls[1][0]).not.toHaveProperty('discardResults')
  })
  it('delivers events to later listeners when an earlier one throws', () => {
    const bus = new EventBus(), received: string[] = []
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    bus.subscribe(() => { throw new Error('listener failure') })
    bus.subscribe(event => { received.push(event.type) })
    bus.emit({ type: 'documents.changed' })
    expect(received).toEqual(['documents.changed'])
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })
  it('keeps running state consistent when a listener throws', async () => {
    const { queries, queryApi, tab, events } = fixture()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    events.length = 0
    queries.subscribe(() => { throw new Error('listener failure') })
    await queries.execute()
    expect(queryApi.execute).toHaveBeenCalledTimes(1)
    expect(queries.isRunning(tab.id)).toBe(false)
    expect(events.map(event => event.type).filter(type => type.startsWith('query.'))).toEqual(['query.started', 'query.finished'])
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })
  it('reserves execution synchronously and routes completion back to the original tab', async () => {
    const { documents, queries, queryApi, tab, events } = fixture()
    const pending = deferred<ApiResult<QueryResult>>()
    queryApi.execute.mockReturnValueOnce(pending.promise)
    const first = queries.execute()
    await queries.execute()
    expect(queryApi.execute).toHaveBeenCalledTimes(1)
    const other = documents.create('other.sql', 'SELECT 2', 'master', 'server-a')
    pending.resolve({ ok: true, value: output({ database: 'changed' }) })
    await first
    expect(queries.getSnapshot()[tab.id].summary?.database).toBe('changed')
    expect(documents.get(tab.id)?.database).toBe('changed')
    expect(documents.active?.id).toBe(other.id)
    expect(queries.getSnapshot()[other.id]).toBeUndefined()
    const started = events.find(event => event.type === 'query.started')
    expect(events.find(event => event.type === 'query.finished')).toMatchObject({ tabId: tab.id, queryId: started && 'queryId' in started ? started.queryId : undefined })
  })
  it('blocks commands during asynchronous close/retarget work and ignores empty or disconnected documents', async () => {
    const { documents, queries, queryApi, tab, model } = fixture()
    const commands = new CommandService()
    commands.register('query.execute', { when: () => queries.canExecute(), run: () => queries.execute() })
    const pending = deferred<void>(), transition = documents.runTask(() => pending.promise)
    await commands.run('query.execute'); await queries.execute()
    expect(queryApi.execute).not.toHaveBeenCalled()
    pending.resolve(); await transition
    model(tab.id).edit('   ')
    await commands.run('query.execute')
    documents.update(tab.id, { connectionId: undefined })
    model(tab.id).edit('SELECT 1')
    await commands.run('query.execute')
    expect(queryApi.execute).not.toHaveBeenCalled()
  })
  it('cancels the currently active execution while retaining running state until completion', async () => {
    const { documents, queries, queryApi, tab } = fixture()
    const first = deferred<ApiResult<QueryResult>>(), second = deferred<ApiResult<QueryResult>>()
    queryApi.execute.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const left = queries.execute()
    const other = documents.create('other.sql', 'SELECT 2', 'master', 'server-a'), right = queries.execute()
    const rightId = queries.getSnapshot()[other.id].running!.queryId
    await queries.cancel()
    expect(queryApi.cancel).toHaveBeenLastCalledWith(rightId)
    expect(queries.isRunning(other.id)).toBe(true)
    documents.activate(tab.id)
    await queries.cancel()
    expect(queryApi.cancel).toHaveBeenLastCalledWith(queries.getSnapshot()[tab.id].running!.queryId)
    first.resolve({ ok: true, value: output({ status: 'cancelled' }) })
    second.resolve({ ok: true, value: output({ status: 'cancelled' }) })
    await Promise.all([left, right])
    expect(queries.isConnectionRunning('server-a')).toBe(false)
  })
  it('marks a run as canceling at once and until it ends, sends one cancel, and takes the mark back when the cancel fails', async () => {
    const f = fixture(), execute = deferred<ApiResult<QueryResult>>(), cancel = deferred<ApiResult<{ cancelled: boolean }>>()
    const announce = vi.fn(), running = () => f.queries.getSnapshot()[f.tab.id].running
    const notify = f.queries.notify = vi.fn()
    Object.assign(f.results, { announce })
    f.queryApi.execute.mockReturnValueOnce(execute.promise)
    const run = f.queries.execute()
    expect(running()).not.toHaveProperty('canceling')
    f.queryApi.cancel.mockResolvedValueOnce({ ok: false, error: 'Cancel transport failed.' })
    await f.queries.cancel()
    expect(f.queries.getSnapshot()[f.tab.id].error).toBe('Cancel transport failed.')
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/query\.sql could still be running.*Cancel transport failed/))
    expect(running()).not.toHaveProperty('canceling')
    // Nothing found to stop: it can be asked again.
    f.queryApi.cancel.mockResolvedValueOnce({ ok: true, value: { cancelled: false } })
    await f.queries.cancel()
    expect(running()).not.toHaveProperty('canceling')
    f.queryApi.cancel.mockReturnValueOnce(cancel.promise)
    const canceled = f.queries.cancel()
    expect(running()).toMatchObject({ canceling: true })
    expect(announce).toHaveBeenLastCalledWith(f.tab.id, 'Canceling the query.')
    await f.queries.cancel()
    cancel.resolve({ ok: true, value: { cancelled: true } })
    await canceled
    await f.queries.cancel()
    expect(f.queryApi.cancel).toHaveBeenCalledTimes(3)
    // A cancel can reach the backend before the request it stops. A false acknowledgement is not a failure.
    expect(notify).toHaveBeenCalledTimes(1)
    expect(running()).toMatchObject({ canceling: true })
    execute.resolve({ ok: true, value: output({ status: 'cancelled' }) })
    await run
    expect(running()).toBeUndefined()
  })
  it('ignores a late cancel failure after the tab has started another execution', async () => {
    const f = fixture(), execute = deferred<ApiResult<QueryResult>>(), next = deferred<ApiResult<QueryResult>>()
    const cancel = deferred<ApiResult<{ cancelled: boolean }>>(), notify = f.queries.notify = vi.fn()
    f.queryApi.execute.mockReturnValueOnce(execute.promise).mockReturnValueOnce(next.promise)
    f.queryApi.cancel.mockReturnValueOnce(cancel.promise)
    const first = f.queries.execute(), stopping = f.queries.cancel()
    execute.resolve({ ok: true, value: output() })
    await first
    const second = f.queries.execute()
    cancel.resolve({ ok: false, error: 'Cancel transport failed.' })
    await stopping
    expect(notify).not.toHaveBeenCalled()
    expect(f.queries.getSnapshot()[f.tab.id].error).toBeUndefined()
    next.resolve({ ok: true, value: output() })
    await second
  })
  it('retains failed-script partial output and reports transport errors separately', async () => {
    const { queries, queryApi, tab } = fixture()
    const partial = output({ status: 'failed', messages: [{ text: 'Earlier batch output', kind: 'info' }], error: { code: 'SQL_ERROR', message: 'Bad SQL', batchNumber: 2, iteration: 1 } })
    queryApi.execute.mockResolvedValueOnce({ ok: true, value: partial })
    await queries.execute()
    expect(queries.getSnapshot()[tab.id]).toEqual({ summary: partial, error: undefined, session: undefined, provenance: expect.objectContaining({ connectionId: 'server-a', generation: 1, database: 'master' }) })
    queryApi.execute.mockResolvedValueOnce({ ok: false, error: 'Backend unavailable', code: 'BACKEND_LOST' })
    await queries.execute()
    expect(queries.getSnapshot()[tab.id]).toEqual({ summary: undefined, error: 'Backend unavailable', session: undefined, provenance: expect.objectContaining({ connectionId: 'server-a', generation: 1 }) })
  })
  it('does not let a late cancel failure overwrite a completed result', async () => {
    const { queries, queryApi, tab } = fixture()
    const execute = deferred<ApiResult<QueryResult>>(), cancel = deferred<ApiResult<{ cancelled: boolean }>>()
    queryApi.execute.mockReturnValueOnce(execute.promise); queryApi.cancel.mockReturnValueOnce(cancel.promise)
    const execution = queries.execute(), cancellation = queries.cancel()
    execute.resolve({ ok: true, value: output() }); await execution
    cancel.resolve({ ok: false, error: 'Old cancellation failed' }); await cancellation
    expect(queries.getSnapshot()[tab.id].error).toBeUndefined()
  })
  it('ignores completion after disposal', async () => {
    const { queries, queryApi, events } = fixture()
    const pending = deferred<ApiResult<QueryResult>>()
    queryApi.execute.mockReturnValueOnce(pending.promise)
    const execution = queries.execute()
    queries.dispose()
    pending.resolve({ ok: true, value: output() }); await execution
    expect(events.some(event => event.type === 'query.finished')).toBe(false)
  })
  it('follows the run\'s results before the script is sent, and ends them with the summary or main\'s failure', async () => {
    const { queries, queryApi, tab, results, calls } = fixture()
    await queries.execute()
    expect(calls).toEqual(['begin ' + tab.id, 'execute'])
    const queryId = results.begin.mock.calls[0][1]
    expect(results.finish).toHaveBeenLastCalledWith(tab.id, queryId, { summary: output(), error: undefined, code: undefined, notice: undefined })
    expect(queries.getSnapshot()[tab.id].running).toBeUndefined()
    queryApi.execute.mockResolvedValueOnce({ ok: false, error: 'The SQL backend stopped while this script was running. It was not re-run.', code: 'BACKEND_LOST' })
    await queries.execute()
    expect(results.finish).toHaveBeenLastCalledWith(tab.id, results.begin.mock.calls[1][1], { summary: undefined, error: 'The SQL backend stopped while this script was running. It was not re-run.', code: 'BACKEND_LOST', notice: undefined })
  })
  it('says once that a query runs in a new session after a reconnect, before its own messages', async () => {
    const { documents, queries, tab, results } = fixture()
    documents.update(tab.id, { sessionNotice: 'restarted' })
    await queries.execute()
    expect(results.finish.mock.calls[0][2]).toMatchObject({ notice: newSessionMessage })
    expect(documents.get(tab.id)?.sessionNotice).toBeUndefined()
    await queries.execute()
    expect(results.finish.mock.calls[1][2]).toMatchObject({ notice: undefined })
  })
  it('counts a run\'s time from its dispatch, not from the prompt it waited for', async () => {
    const f = fixture()
    let now = 1000
    const queries = new QueryService(f.documents, f.queryApi, () => f.connection, f.bus, f.results, () => now)
    const prompt = deferred<{ allowed: true }>(), sent = deferred<ApiResult<QueryResult>>()
    queries.setSafetyGate(() => prompt.promise)
    f.queryApi.execute.mockReturnValueOnce(sent.promise)
    const execution = queries.execute(f.tab.id)
    expect(queries.getSnapshot()[f.tab.id].running).toMatchObject({ gated: true, startedAt: 1000 })
    const seen: unknown[] = [], watch = queries.subscribe(() => { const running = queries.getSnapshot()[f.tab.id]?.running; if (running) seen.push([running.gated, running.startedAt]) })
    now = 61_000
    prompt.resolve({ allowed: true })
    await vi.waitFor(() => expect(f.queryApi.execute).toHaveBeenCalledOnce())
    watch()
    expect(queries.isGated(f.tab.id)).toBe(false)
    // The gate ends in the update that sets the time: no bar can show the earlier one.
    expect(new Set(seen.map(String))).toEqual(new Set([',61000']))
    // When Execute was pressed stays known: the running look tells from it whether the checks were seen (useRunLook).
    expect(queries.getSnapshot()[f.tab.id].running?.requestedAt).toBe(1000)
    sent.resolve({ ok: true, value: output() })
    await execution
    queries.dispose()
  })
  it('records when a run started', async () => {
    const { queries, queryApi, tab } = fixture()
    const pending = deferred<ApiResult<QueryResult>>()
    queryApi.execute.mockReturnValueOnce(pending.promise)
    const execution = queries.execute()
    expect(queries.getSnapshot()[tab.id].running).toEqual({ queryId: expect.any(String), connectionId: 'server-a', startedAt: 1000 })
    pending.resolve({ ok: true, value: output() })
    await execution
    expect(queries.getSnapshot()[tab.id]).toEqual({ summary: output(), error: undefined, session: undefined, provenance: expect.objectContaining({ connectionId: 'server-a', generation: 1 }) })
  })
  it('keeps the SPID and login the summary reports, for the connection it ran on, and reads no transaction while executing', async () => {
    const { queries, queryApi, tab, documents, bus } = fixture()
    queryApi.execute.mockResolvedValueOnce({ ok: true, value: output({ spid: 53, login: 'sa' }) })
    await queries.execute()
    expect(queries.getSnapshot()[tab.id].session).toEqual({ connectionId: 'server-a', spid: 53, login: 'sa' })
    // A run under way keeps it; a failure that leaves the session alone keeps it too.
    const pending = deferred<ApiResult<QueryResult>>()
    queryApi.execute.mockReturnValueOnce(pending.promise)
    const running = queries.execute()
    expect(queries.getSnapshot()[tab.id].session).toEqual({ connectionId: 'server-a', spid: 53, login: 'sa' })
    pending.resolve({ ok: false, error: 'A query is already running in this tab.', code: 'SESSION_BUSY' }); await running
    expect(queries.getSnapshot()[tab.id].session).toEqual({ connectionId: 'server-a', spid: 53, login: 'sa' })
    // A session that ended, or one the backend found lost, has none; nor does a summary without a SPID (the session closed
    // during the script, or never opened).
    bus.emit({ type: 'session.ended', tabId: tab.id })
    expect(queries.getSnapshot()[tab.id].session).toBeUndefined()
    queryApi.execute.mockResolvedValueOnce({ ok: true, value: output({ spid: 53, login: 'sa' }) })
    await queries.execute()
    queryApi.execute.mockResolvedValueOnce({ ok: false, error: 'The SQL session was lost.', code: 'SESSION_LOST' })
    await queries.execute()
    expect(queries.getSnapshot()[tab.id].session).toBeUndefined()
    queryApi.execute.mockResolvedValueOnce({ ok: true, value: output({ spid: 54, login: 'sa' }) })
    await queries.execute()
    queryApi.execute.mockResolvedValueOnce({ ok: true, value: output({ status: 'failed' }) })
    await queries.execute()
    expect(queries.getSnapshot()[tab.id].session).toBeUndefined()
    // As in SSMS, nothing asks the session about its transaction after a script: only ending it does.
    expect(queryApi.querySessionState).not.toHaveBeenCalled()
    documents.update(tab.id, { connectionId: 'server-a' })
    expect(queryApi.querySessionState).not.toHaveBeenCalled()
  })
  it('shows a first run\'s SID immediately and ignores its late event after the summary closed the session', async () => {
    const { queries, queryApi, tab, results } = fixture()
    const pending = deferred<ApiResult<QueryResult>>()
    queryApi.execute.mockReturnValueOnce(pending.promise)
    const running = queries.execute()
    const opened = results.begin.mock.calls[0][2]!
    const event = { type: 'session.opened', spid: 51, login: 'reader' } as const
    opened(event)
    expect(queries.getSnapshot()[tab.id]).toMatchObject({ running: expect.any(Object), session: { connectionId: 'server-a', spid: 51, login: 'reader' } })
    pending.resolve({ ok: true, value: output({ status: 'failed' }) })
    await running
    opened(event)
    expect(queries.getSnapshot()[tab.id].session).toBeUndefined()
  })
  it('reads an idle session\'s transaction on demand, and treats what it cannot read as one that may be open', async () => {
    const { queries, queryApi, tab, documents, connection } = fixture()
    queryApi.execute.mockResolvedValueOnce({ ok: true, value: output({ spid: 53, login: 'sa' }) })
    await queries.execute()
    queryApi.querySessionState.mockResolvedValueOnce({ ok: true, value: { transactionCount: 2, checked: true } })
    expect(await queries.transactionState(tab.id)).toEqual({ transactions: 2 })
    expect(queryApi.querySessionState).toHaveBeenLastCalledWith(tab.id)
    // SET SHOWPLAN_*, NOEXEC, PARSEONLY or FMTONLY ON kept the SELECT from returning a count.
    queryApi.querySessionState.mockResolvedValueOnce({ ok: true, value: { transactionCount: 0, checked: false } })
    expect(await queries.transactionState(tab.id)).toEqual({ transactions: 0, unchecked: true })
    // A busy session, no answer in time, or a failed request: it may hold one.
    for (const failure of [{ ok: false, error: 'busy', code: 'SESSION_BUSY' }, { ok: false, error: 'late', code: 'TIMEOUT' }, { ok: false, error: 'Too many pending backend requests.', code: 'TOO_MANY_REQUESTS' }, { ok: false, error: 'no code' }] as const) {
      queryApi.querySessionState.mockResolvedValueOnce(failure)
      expect(await queries.transactionState(tab.id), failure.error).toEqual({ transactions: 0, unchecked: true })
    }
    queryApi.querySessionState.mockRejectedValueOnce(new Error('IPC failed'))
    expect(await queries.mayHaveTransaction(tab.id)).toBe(true)
    // No session, or one lost (SQL Server rolled it back): nothing open, and the status bar forgets it.
    for (const code of ['SESSION_LOST', 'SESSION_CLOSED', 'BACKEND_LOST', 'CONNECTION_LOST', 'NOT_CONNECTED'] as const) {
      queryApi.querySessionState.mockResolvedValueOnce({ ok: false, error: code, code })
      expect(await queries.transactionState(tab.id), code).toEqual({ transactions: 0 })
    }
    expect(queries.getSnapshot()[tab.id].session).toBeUndefined()
    // A query moved off its connection, a lost connection, or no connection at all is not asked.
    const calls = queryApi.querySessionState.mock.calls.length
    connection.lost = true
    expect(await queries.mayHaveTransaction(tab.id)).toBe(false)
    delete connection.lost
    documents.update(tab.id, { connectionId: undefined })
    expect(await queries.mayHaveTransaction(tab.id)).toBe(false)
    expect(await queries.mayHaveTransaction('gone')).toBe(false)
    expect(queryApi.querySessionState).toHaveBeenCalledTimes(calls)
  })
  it('reads the sessions a few at a time before one prompt, and sends only those that need asking', async () => {
    const { queries, queryApi, documents } = fixture()
    const tabs = Array.from({ length: 20 }, (_, index) => documents.create(`q${index}.sql`, 'SELECT 1', 'master', 'server-a'))
    let reading = 0, most = 0
    queryApi.querySessionState.mockImplementation(async id => {
      most = Math.max(most, ++reading)
      await new Promise(resolve => { setTimeout(resolve, 1) })
      reading--
      const index = tabs.findIndex(tab => tab.id === id)
      return index === 3 ? { ok: true, value: { transactionCount: 1, checked: true } } : index === 7 ? { ok: true, value: { transactionCount: 0, checked: false } }
        : index === 9 ? { ok: false, error: 'No session.', code: 'SESSION_CLOSED' } : { ok: true, value: { transactionCount: 0, checked: true } }
    })
    queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'rollback' })
    expect(await queries.confirmSessions('closeAll', tabs.map(tab => tab.id))).toEqual(new Map([[tabs[3].id, 'rollback'], [tabs[7].id, 'rollback']]))
    expect(queryApi.querySessionState).toHaveBeenCalledTimes(20)
    expect(most).toBe(sessionRequests)
    expect(queryApi.confirmSessions).toHaveBeenCalledExactlyOnceWith({ action: 'closeAll', tabs: [{ name: 'q3.sql', transactions: 1, running: false }, { name: 'q7.sql', transactions: 0, running: false, unchecked: true }] })
  })
  it('hands a run that settles after its tab closed to the results, so its sets are released', async () => {
    const waited: number[] = []
    const { queries, queryApi, tab, documents, results } = fixture(undefined, async ms => { waited.push(ms) })
    const pending = deferred<ApiResult<QueryResult>>()
    queryApi.execute.mockReturnValueOnce(pending.promise)
    const run = queries.execute()
    queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'proceed' })
    expect(await queries.confirmSessions('close', [tab.id])).toEqual(new Map([[tab.id, 'rollback']]))
    expect(waited).toEqual([])
    await documents.runTask(() => documents.close(tab.id, 'rollback'))
    queries.forget(tab.id)
    const late = output({ status: 'cancelled', resultSets: [{ resultId: 7, generation: 1, index: 0, columns: [], rowsRead: 1, rowsStored: 1, rowsAvailable: 1, bytesStored: 1, truncatedCells: 0, state: 'complete' }] as unknown as QueryResult['resultSets'] })
    pending.resolve({ ok: true, value: late }); await run
    expect(results.finish).toHaveBeenLastCalledWith(tab.id, expect.any(String), { summary: late, error: undefined, code: undefined })
    expect(queries.getSnapshot()[tab.id]).toBeUndefined()
  })
  it('asks main only about open transactions and running queries, cancels the running ones, and plans how each session ends', async () => {
    const { queries, queryApi, tab, documents } = fixture()
    const other = documents.create('other.sql', 'SELECT 2', 'master', 'server-a'), idle = documents.create('idle.sql', 'SELECT 3', 'master', 'server-a')
    expect(await queries.confirmSessions('exit', [tab.id, other.id, idle.id])).toEqual(new Map())
    expect(queryApi.confirmSessions).not.toHaveBeenCalled()
    await queries.execute(tab.id)
    queryApi.querySessionState.mockClear()
    queryApi.querySessionState.mockImplementation(async id => id === tab.id ? { ok: true, value: { transactionCount: 1, checked: true } } : { ok: false, error: 'No session.', code: 'SESSION_CLOSED' })
    const pending = deferred<ApiResult<QueryResult>>()
    queryApi.execute.mockReturnValueOnce(pending.promise)
    const run = queries.execute(other.id)
    // The cancel lands, and the query stops with a transaction it had opened: it is rolled back, never committed.
    queryApi.cancel.mockImplementationOnce(async () => { pending.resolve({ ok: true, value: output({ status: 'cancelled' }) }); return { ok: true, value: { cancelled: true } } })
    // As SSMS asks each window, the executing query is asked about first (Keep Running is the default) and the open
    // transaction then (Yes is the default), so Enter never cancels a running query.
    queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'proceed' }).mockResolvedValueOnce({ ok: true, value: 'commit' })
    const plan = await queries.confirmSessions('exit', [tab.id, other.id, idle.id, 'gone'])
    expect(queryApi.confirmSessions.mock.calls).toEqual([[{ action: 'exit', tabs: [{ name: 'other.sql', transactions: 0, running: true }] }], [{ action: 'exit', tabs: [{ name: 'query.sql', transactions: 1, running: false }] }]])
    expect(queryApi.cancel).toHaveBeenCalledOnce()
    // An executing query's session is not read: it is busy, and is cancelled and rolled back whatever it holds.
    expect(queryApi.querySessionState.mock.calls.map(([id]) => id)).toEqual([tab.id, idle.id])
    expect(queries.isRunning(other.id)).toBe(false)
    expect(plan).toEqual(new Map([[tab.id, 'commit'], [other.id, 'rollback']]))
    await run
    queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'rollback' })
    expect(await queries.confirmSessions('close', [tab.id])).toEqual(new Map([[tab.id, 'rollback']]))
  })
  it('separates Read-Only and writable transactions, applying Yes only to the latter', async () => {
    const { queries, queryApi, tab, documents } = fixture()
    const locked = documents.create('locked.sql', '', 'master', 'server-a')
    documents.update(locked.id, { readOnlyLock: true })
    queryApi.querySessionState.mockImplementation(async id => ({ ok: true, value: { transactionCount: id === tab.id ? 1 : 0, checked: id === tab.id } }))
    queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'rollback' }).mockResolvedValueOnce({ ok: true, value: 'commit' })
    expect(await queries.confirmSessions('closeAll', [tab.id, locked.id])).toEqual(new Map([[tab.id, 'commit'], [locked.id, 'rollback']]))
    expect(queryApi.confirmSessions.mock.calls).toEqual([
      [{ action: 'closeAll', tabs: [{ name: 'locked.sql', transactions: 0, running: false, unchecked: true, readOnlyLock: true }] }],
      [{ action: 'closeAll', tabs: [{ name: 'query.sql', transactions: 1, running: false }] }]
    ])
  })
  it('requires explicit rollback on a Read-Only transaction and retains all sessions on any Cancel', async () => {
    const { queries, queryApi, tab, documents, api } = fixture()
    const other = documents.create('other.sql', '', 'master', 'server-a')
    documents.update(tab.id, { readOnlyLock: true })
    queryApi.querySessionState.mockResolvedValue({ ok: true, value: { transactionCount: 1, checked: true } })
    for (const value of ['cancel', 'commit', 'proceed', 'leave'] as const) {
      queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value })
      expect(await queries.confirmSessions('changeConnection', [tab.id])).toBeUndefined()
    }
    queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'rollback' }).mockResolvedValueOnce({ ok: true, value: 'cancel' })
    expect(await queries.confirmSessions('exit', [tab.id, other.id])).toBeUndefined()
    expect(api.closeQuerySession).not.toHaveBeenCalled()
    queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'rollback' })
    expect(await queries.confirmSessions('close', [tab.id])).toEqual(new Map([[tab.id, 'rollback']]))
  })
  it('invalidates a commit when a tab locks during state reads, confirmation, or after disconnect preflight', async () => {
    const { queries, queryApi, tab, documents } = fixture()
    const open = { ok: true, value: { transactionCount: 1, checked: true } } as const
    queryApi.querySessionState.mockResolvedValue(open).mockImplementationOnce(async () => {
      documents.update(tab.id, { readOnlyLock: true })
      return open
    })
    expect(await queries.confirmSessions('close', [tab.id])).toBeUndefined()
    expect(queryApi.confirmSessions).not.toHaveBeenCalled()
    documents.update(tab.id, { readOnlyLock: false })
    queryApi.confirmSessions.mockImplementationOnce(async () => {
      documents.update(tab.id, { readOnlyLock: true })
      return { ok: true, value: 'commit' }
    })
    expect(await queries.confirmSessions('exit', [tab.id])).toBeUndefined()
    documents.update(tab.id, { readOnlyLock: false })
    queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'commit' })
    const prepared = await queries.prepareSessions('disconnect', [tab.id])
    expect(prepared?.current()).toBe(true)
    documents.update(tab.id, { readOnlyLock: true })
    expect(prepared?.current()).toBe(false)
    await expect(queries.cancelPreparedSessions(prepared!)).rejects.toThrow('session changed')
  })
  it('discards a pending commit if the tab locks while another query stops', async () => {
    const { queries, queryApi, tab, documents } = fixture()
    const other = documents.create('other.sql', 'SELECT 2', 'master', 'server-a'), pending = deferred<ApiResult<QueryResult>>()
    queryApi.execute.mockReturnValueOnce(pending.promise)
    const run = queries.execute(other.id)
    queryApi.querySessionState.mockResolvedValue({ ok: true, value: { transactionCount: 1, checked: true } })
    queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'proceed' }).mockResolvedValueOnce({ ok: true, value: 'commit' })
    queryApi.cancel.mockImplementationOnce(async () => {
      documents.update(tab.id, { readOnlyLock: true })
      pending.resolve({ ok: true, value: output({ status: 'cancelled' }) })
      return { ok: true, value: { cancelled: true } }
    })
    expect(await queries.confirmSessions('exit', [tab.id, other.id])).toBeUndefined()
    await run
  })
  it.each([false, true])('stops a run that still waits at a prompt without calling it executing, whatever its session holds (open transaction: %s)', async open => {
    const { queries, queryApi, tab } = fixture()
    queries.setSafetyGate(() => new Promise(() => {}))
    const run = queries.execute()
    expect(queries.isGated(tab.id)).toBe(true)
    queryApi.querySessionState.mockResolvedValue({ ok: true, value: { transactionCount: open ? 1 : 0, checked: true } })
    if (open) {
      // Cancel keeps the run at its prompt: nothing stops before every question is answered.
      expect(await queries.confirmSessions('close', [tab.id])).toBeUndefined()
      expect(queries.isGated(tab.id)).toBe(true)
      queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'commit' })
    }
    expect(await queries.confirmSessions('close', [tab.id])).toEqual(new Map(open ? [[tab.id, 'commit']] : []))
    for (const [request] of queryApi.confirmSessions.mock.calls) expect(request).toEqual({ action: 'close', tabs: [{ name: 'query.sql', transactions: 1, running: false }] })
    expect(queryApi.confirmSessions).toHaveBeenCalledTimes(open ? 2 : 0)
    await run
    expect(queries.isRunning(tab.id)).toBe(false)
    expect(queryApi.execute).not.toHaveBeenCalled()
    expect(queryApi.cancel).not.toHaveBeenCalled()
  })
  it('stays current for a disconnect once it stopped the waiting run', async () => {
    const { queries, tab } = fixture()
    queries.setSafetyGate(() => new Promise(() => {}))
    const run = queries.execute()
    const prepared = await queries.prepareSessions('disconnect', [tab.id])
    expect(prepared?.stopping).toHaveLength(1)
    await queries.cancelPreparedSessions(prepared!)
    await run
    expect(prepared?.current()).toBe(true)
  })
  it.each(['read', 'answer'] as const)('asks again, as about an executing query, when the waiting run is sent before the %s is in', async when => {
    const { queries, queryApi, tab } = fixture()
    const gate = deferred<{ allowed: true }>(), pending = deferred<ApiResult<QueryResult>>()
    queries.setSafetyGate(() => gate.promise)
    queryApi.execute.mockReturnValueOnce(pending.promise)
    const run = queries.execute()
    const send = async () => { gate.resolve({ allowed: true }); await vi.waitFor(() => expect(queryApi.execute).toHaveBeenCalledOnce()) }
    queryApi.querySessionState.mockImplementationOnce(async () => {
      if (when === 'read') await send()
      return { ok: true, value: { transactionCount: 1, checked: true } }
    })
    // A Yes given while the run was sent must not commit what the run is doing.
    if (when === 'answer') queryApi.confirmSessions.mockImplementationOnce(async () => { await send(); return { ok: true, value: 'commit' } })
    queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'cancel' })
    expect(await queries.confirmSessions('close', [tab.id])).toBeUndefined()
    expect(queryApi.confirmSessions).toHaveBeenCalledTimes(when === 'read' ? 1 : 2)
    expect(queryApi.confirmSessions).toHaveBeenLastCalledWith({ action: 'close', tabs: [{ name: 'query.sql', transactions: 0, running: true }] })
    expect(queryApi.cancel).not.toHaveBeenCalled()
    pending.resolve({ ok: true, value: output() })
    await run
  })
  it('still lets a tab close when its connection was already lost before prompting', async () => {
    const { connection, queries, tab } = fixture()
    connection.lost = true
    expect(await queries.confirmSessions('close', [tab.id])).toEqual(new Map())
  })
  it('changes nothing on Cancel, and reports a prompt that failed', async () => {
    const { queries, queryApi, tab } = fixture()
    queryApi.querySessionState.mockResolvedValue({ ok: true, value: { transactionCount: 1, checked: true } })
    expect(await queries.confirmSessions('changeConnection', [tab.id])).toBeUndefined()
    expect(queryApi.confirmSessions).toHaveBeenLastCalledWith({ action: 'changeConnection', tabs: [{ name: 'query.sql', transactions: 1, running: false }] })
    queryApi.confirmSessions.mockResolvedValueOnce({ ok: false, error: 'Untrusted IPC sender.' })
    await expect(queries.confirmSessions('changeConnection', [tab.id])).rejects.toThrow('Untrusted IPC sender.')
  })
  it('cancels nothing until both prompts are answered: Keep Running, or Cancel on the transactions, keeps everything', async () => {
    const { queries, queryApi, tab, documents } = fixture()
    const other = documents.create('other.sql', 'SELECT 2', 'master', 'server-a')
    queryApi.querySessionState.mockResolvedValue({ ok: true, value: { transactionCount: 1, checked: true } })
    const pending = deferred<ApiResult<QueryResult>>()
    queryApi.execute.mockReturnValueOnce(pending.promise)
    const run = queries.execute(other.id)
    queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'cancel' })
    expect(await queries.confirmSessions('exit', [tab.id, other.id])).toBeUndefined()
    expect(queryApi.confirmSessions).toHaveBeenCalledExactlyOnceWith({ action: 'exit', tabs: [{ name: 'other.sql', transactions: 0, running: true }] })
    queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'proceed' }).mockResolvedValueOnce({ ok: true, value: 'cancel' })
    expect(await queries.confirmSessions('exit', [tab.id, other.id])).toBeUndefined()
    expect(queryApi.confirmSessions).toHaveBeenCalledTimes(3)
    expect(queryApi.cancel).not.toHaveBeenCalled()
    expect(queries.isRunning(other.id)).toBe(true)
    pending.resolve({ ok: true, value: output() }); await run
  })
  it('keeps only a few cancels in flight, so main\'s reserve for the control lane is never exceeded', async () => {
    const { queries, queryApi, documents } = fixture(undefined, async () => {})
    const tabs = Array.from({ length: 20 }, (_, index) => documents.create(`q${index}.sql`, 'WAITFOR DELAY', 'master', 'server-a'))
    const runs = tabs.map(tab => {
      const pending = deferred<ApiResult<QueryResult>>()
      queryApi.execute.mockReturnValueOnce(pending.promise)
      return { run: queries.execute(tab.id), pending }
    })
    let cancelling = 0, most = 0
    queryApi.cancel.mockImplementation(async () => {
      most = Math.max(most, ++cancelling)
      await new Promise(resolve => { setTimeout(resolve, 1) })
      cancelling--
      return { ok: true, value: { cancelled: true } }
    })
    queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'proceed' })
    expect(await queries.confirmSessions('closeAll', tabs.map(tab => tab.id))).toEqual(new Map(tabs.map(tab => [tab.id, 'rollback'])))
    expect(queryApi.cancel).toHaveBeenCalledTimes(20)
    expect(most).toBe(sessionRequests)
    for (const { run, pending } of runs) { pending.resolve({ ok: true, value: output({ status: 'cancelled' }) }); await run }
  })
  it('asks once the state reads\' time budget is spent, treating the sessions not read as ones that may be open', async () => {
    const budget = deferred<void>(), waited: number[] = []
    const { queries, queryApi, documents, tab } = fixture(undefined, ms => { waited.push(ms); return budget.promise })
    const tabs = [tab, ...Array.from({ length: 11 }, (_, index) => documents.create(`q${index}.sql`, 'SELECT 1', 'master', 'server-a'))]
    // An unresponsive backend or server: no read ever answers.
    queryApi.querySessionState.mockImplementation(() => new Promise(() => {}))
    const asking = queries.confirmSessions('exit', tabs.map(item => item.id))
    await new Promise(resolve => { setTimeout(resolve, 1) })
    expect(waited).toEqual([stateBudgetMs])
    expect(queryApi.querySessionState).toHaveBeenCalledTimes(sessionRequests)
    expect(queryApi.confirmSessions).not.toHaveBeenCalled()
    budget.resolve()
    expect(await asking).toBeUndefined()
    expect(queryApi.querySessionState).toHaveBeenCalledTimes(sessionRequests)
    expect(queryApi.confirmSessions).toHaveBeenCalledExactlyOnceWith({ action: 'exit', tabs: tabs.map(item => ({ name: item.name, transactions: 0, running: false, unchecked: true })) })
  })
  it('says that a query runs in a new session when a state read found its session lost', async () => {
    const { queries, queryApi, tab, documents, results } = fixture()
    queryApi.execute.mockResolvedValueOnce({ ok: true, value: output({ spid: 53, login: 'sa' }) })
    await queries.execute()
    // Killed, or the server failed over: Close All reads it (nothing open), and the user keeps the query.
    queryApi.querySessionState.mockResolvedValueOnce({ ok: false, error: 'The SQL session was lost, so SQL Server rolled back its transaction.', code: 'SESSION_LOST' })
    expect(await queries.confirmSessions('closeAll', [tab.id])).toEqual(new Map())
    expect(documents.get(tab.id)?.sessionNotice).toBe('lost')
    await queries.execute()
    expect(results.finish.mock.calls[1][2]).toMatchObject({ notice: lostSessionMessage })
    expect(documents.get(tab.id)?.sessionNotice).toBeUndefined()
    // A notice already waiting (a Reconnect after the backend restarted) is the one shown.
    documents.update(tab.id, { sessionNotice: 'restarted' })
    queryApi.querySessionState.mockResolvedValueOnce({ ok: false, error: 'lost', code: 'SESSION_LOST' })
    await queries.transactionState(tab.id)
    expect(documents.get(tab.id)?.sessionNotice).toBe('restarted')
  })
  it.each(['CANCEL_UNCONFIRMED', 'TIMEOUT', 'STREAM_PROTOCOL'] as const)('keeps an unconfirmed execution visible when a close requested cancellation (%s)', async code => {
    const { queries, queryApi, tab, documents } = fixture(), pending = deferred<ApiResult<QueryResult>>()
    queryApi.execute.mockReturnValueOnce(pending.promise)
    const run = queries.execute()
    queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'proceed' })
    queryApi.cancel.mockImplementationOnce(async () => {
      const message = 'The server did not confirm that the query stopped.'
      pending.resolve(code === 'CANCEL_UNCONFIRMED'
        ? { ok: true, value: output({ status: 'failed', error: { code, message, batchNumber: 1, iteration: 1 } }) }
        : { ok: false, code, error: message })
      return { ok: true, value: { cancelled: true } }
    })
    await expect(queries.confirmSessions('close', [tab.id])).rejects.toThrow('may still be running')
    await run
    expect(documents.get(tab.id)).toBeDefined()
    // The user can review the failure and choose to close again.
    expect(await queries.confirmSessions('close', [tab.id])).toEqual(new Map())
  })
  it.each(['pending', 'failed', 'commitInDoubt'] as const)('keeps a multi-server tab open when cancellation is unconfirmed (%s)', async outcome => {
    const { queries, queryApi, documents, connection } = fixture(undefined, async () => {})
    const pending = deferred<ApiResult<QueryMultiResult>>(), targetKey = crypto.randomUUID()
    const tab = documents.openMultiQuery({ mode: 'same', sql: 'SELECT 1', targets: [
      { targetId: targetKey, connectionId: connection.id, database: 'master', enabled: true, provider: 'sqlserver', attachWanted: true }
    ] })
    Object.assign(queryApi, { executeMulti: () => pending.promise })
    const mode = outcome === 'commitInDoubt' ? 'transaction' : 'fireAndForget'
    const run = queries.executeMulti(tab.id, { mode })
    queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'proceed' })
    queryApi.cancel.mockImplementationOnce(async () => {
      if (outcome !== 'pending') {
        pending.resolve({ ok: true, value: { ...output(), mode, status: outcome, targets: [{
          targetKey, provider: 'sqlserver', label: 'SQL', status: outcome, batchesCompleted: 0, batchesTotal: 1,
          rowsAffected: -1, elapsedMs: 1, resultSetIds: [], error: { code: 'CANCEL_UNCONFIRMED', message: 'Unconfirmed stop.' }
        }] } })
        await run
      }
      return { ok: true, value: { cancelled: outcome !== 'pending' } }
    })
    await expect(queries.confirmSessions('close', [tab.id])).rejects.toThrow('may still be running')
    expect(queryApi.cancel).toHaveBeenCalledOnce()
    expect(documents.get(tab.id)).toBeDefined()
    if (outcome === 'pending') pending.resolve({ ok: true, value: { ...output(), mode, status: 'cancelled', targets: [] } })
    await run
  })
  it('hands an acknowledged SQL multi-server cancellation to its readers without waiting on rollback', async () => {
    const { queries, queryApi, documents, connection, results } = fixture(undefined, async () => { throw new Error('unexpected wait') })
    const pending = deferred<ApiResult<QueryMultiResult>>(), targetKey = crypto.randomUUID()
    const tab = documents.openMultiQuery({ mode: 'same', sql: 'SELECT 1', targets: [
      { targetId: targetKey, connectionId: connection.id, database: 'master', enabled: true, provider: 'sqlserver', attachWanted: true }
    ] })
    Object.assign(queryApi, { executeMulti: () => pending.promise })
    const run = queries.executeMulti(tab.id, { mode: 'fireAndForget' })
    const stop = results.begin.mock.calls[0][3]!.onStopping!
    stop({ type: 'query.stopping', targetKey, rollingBack: true, spid: 61, closeId: crypto.randomUUID() })
    // A single target's timeout must leave Cancel available for the rest.
    expect(queries.getSnapshot()[tab.id].running?.canceling).toBeUndefined()
    expect(queries.getSnapshot()[tab.id].running?.sqlStops?.[0].targetKey).toBe(targetKey)
    queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'proceed' })
    expect(await queries.confirmSessions('close', [tab.id])).toEqual(new Map())
    expect(queryApi.cancel).toHaveBeenCalledOnce()
    pending.resolve({ ok: true, value: { ...output(), mode: 'fireAndForget', status: 'cancelled', targets: [] } })
    await run
  })
  it('limits Close Connection to the offered SQL batch and ignores an old event after a new execution', async () => {
    const { queries, queryApi, results, tab } = fixture()
    const pending = deferred<ApiResult<QueryResult>>()
    queryApi.execute.mockReturnValueOnce(pending.promise)
    const run = queries.execute()
    const [, queryId, , options] = results.begin.mock.calls[0]
    const closeId = crypto.randomUUID()
    const event = { type: 'query.stopping' as const, rollingBack: true, closeId, spid: 61 }
    options!.onStopping!(event)
    expect(queries.getSnapshot()[tab.id].running).toMatchObject({ canceling: true, sqlStops: [event] })
    await queries.closeStoppingConnection(tab.id, crypto.randomUUID())
    expect(queryApi.cancel).not.toHaveBeenCalled()
    queryApi.cancel.mockResolvedValueOnce({ ok: true, value: { cancelled: false } })
    await queries.closeStoppingConnection(tab.id, closeId)
    expect(queryApi.cancel).toHaveBeenCalledExactlyOnceWith(queryId, { closeId })
    expect(queries.getSnapshot()[tab.id].running?.sqlStops).toEqual([event])
    await queries.closeStoppingConnection(tab.id, closeId)
    expect(queries.getSnapshot()[tab.id].running?.sqlStops).toEqual([])
    pending.resolve({ ok: true, value: output({ status: 'timedOut' }) })
    await run
    const next = queries.execute()
    options!.onStopping!(event)
    expect(queries.getSnapshot()[tab.id].running?.canceling).toBeUndefined()
    await next
  })
  it.each(['close', 'closeAll', 'exit'] as const)('hands an acknowledged pending SQL rollback to the backend on %s', async action => {
    const waited: number[] = []
    const { queries, queryApi, tab } = fixture(undefined, async ms => { waited.push(ms) })
    const pending = deferred<ApiResult<QueryResult>>()
    queryApi.execute.mockReturnValueOnce(pending.promise)
    const run = queries.execute()
    queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'proceed' })
    expect(await queries.confirmSessions(action, [tab.id])).toEqual(new Map([[tab.id, 'rollback']]))
    expect(waited).toEqual([])
    expect(queries.isRunning(tab.id)).toBe(true)
    pending.resolve({ ok: true, value: output({ status: 'cancelled' }) }); await run
  })
})

describe('BigQuery execution', () => {
  it("sends a BigQuery tab's dataset and none of SQL Server's options, whatever the settings and the tab hold", async () => {
    const f = fixture(undefined, undefined, { 'queryExecution.stopOnError': true })
    Object.assign(f.connection, { providerId: 'bigquery' })
    f.documents.update(f.tab.id, { database: 'sales_2026', includeActualPlan: true, includeLivePlan: true, includeClientStatistics: true })
    await f.queries.execute(f.tab.id)
    const sent = f.queryApi.execute.mock.calls[0][0]
    expect(sent).toMatchObject({ connectionId: 'server-a', sessionId: f.tab.id, dataset: 'sales_2026' })
    for (const option of ['database', 'stopOnError', 'includeActualPlan', 'includeLivePlan', 'includeClientStatistics']) expect(sent, option).not.toHaveProperty(option)
    // No live plan is expected from a run that never asked for one.
    expect(f.queries.getSnapshot()[f.tab.id]?.livePlan).toBeUndefined()
    // A tab with no dataset leaves it to the connection's.
    f.documents.update(f.tab.id, { database: '' })
    await f.queries.execute(f.tab.id)
    expect(f.queryApi.execute.mock.calls[1][0]).not.toHaveProperty('dataset')
    expect(f.queryApi.execute.mock.calls[1][0]).not.toHaveProperty('database')
  })
  it("names the provider of each BigQuery query it asks about, and the location of its session's last job", async () => {
    const f = fixture()
    Object.assign(f.connection, { providerId: 'bigquery' })
    f.queryApi.execute.mockResolvedValueOnce({ ok: true, value: output({ job: { project: 'demo', jobId: 'job_1', location: 'US' } }) })
    await f.queries.execute(f.tab.id)
    expect(f.queries.sessionLocation(f.tab.id)).toBe('US')
    f.queryApi.querySessionState.mockResolvedValueOnce({ ok: true, value: { transactionCount: 0, checked: false } })
    f.queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'rollback' })
    await f.queries.confirmSessions('close', [f.tab.id])
    expect(f.queryApi.confirmSessions).toHaveBeenCalledExactlyOnceWith({ action: 'close', tabs: [{ name: 'query.sql', transactions: 0, running: false, unchecked: true, provider: 'bigquery' }] })
    // An ended session has no location left to switch away from.
    f.bus.emit({ type: 'session.ended', tabId: f.tab.id })
    expect(f.queries.sessionLocation(f.tab.id)).toBeUndefined()
  })
  it('knows when a table name may mean another table in its BigQuery session, until that session ends', async () => {
    const f = fixture(), info = { tempTables: [], tempTableCount: 0, transaction: 'none' as const }
    Object.assign(f.connection, { providerId: 'bigquery' })
    const run = async (sql: string, session = true) => {
      f.documents.getModel(f.tab.id)?.setValue(sql)
      f.queryApi.execute.mockResolvedValueOnce({ ok: true, value: output(session ? { bigQuerySession: info } : {}) })
      await f.queries.execute(f.tab.id)
      return f.queries.sessionNamesChanged(f.tab.id)
    }
    expect(await run('SELECT 1')).toBe(false)
    expect(await run("SET @@dataset_id = 'other'")).toBe(true)
    // What a later run sends does not take it back; the end of the session does.
    expect(await run('SELECT 1')).toBe(true)
    f.bus.emit({ type: 'session.ended', tabId: f.tab.id })
    expect(f.queries.sessionNamesChanged(f.tab.id)).toBe(false)
    expect(await run('CREATE TEMP TABLE t AS SELECT 1')).toBe(true)
    expect(await run('SELECT 1', false)).toBe(false)
    // A run outside any session changes none.
    f.documents.update(f.tab.id, { bigQueryMode: 'fresh' })
    expect(await run('CREATE TEMP TABLE t AS SELECT 1', false)).toBe(false)
  })
  it("sends a selection's first column so BigQuery's [line:column] positions map back to the editor", async () => {
    const f = fixture()
    Object.assign(f.connection, { providerId: 'bigquery' })
    vi.spyOn(f.documents, 'getExecuteText').mockReturnValue({ sql: 'SELECT 1', startLine: 4, startColumn: 9 })
    await f.queries.execute(f.tab.id)
    expect(f.queryApi.execute.mock.calls[0][0]).toMatchObject({ startLine: 4, startColumn: 9 })
    // SQL Server reports lines only.
    Object.assign(f.connection, { providerId: undefined })
    await f.queries.execute(f.tab.id)
    expect(f.queryApi.execute.mock.calls[1][0]).not.toHaveProperty('startColumn')
  })
  it('runs Preview Rows without the cost prompt, sending its table, and never for SQL Server', async () => {
    const f = fixture()
    Object.assign(f.connection, { providerId: 'bigquery' })
    const gate = vi.fn(async () => true)
    f.queries.setCostGate(gate)
    const preview = { project: 'varia-alpha', dataset: 'sales', table: 'orders' }
    await f.queries.execute(f.tab.id, preview)
    expect(gate).not.toHaveBeenCalled()
    expect(f.queryApi.execute.mock.calls[0][0]).toMatchObject({ preview })
    // An ordinary run still asks, and sends no preview.
    await f.queries.execute(f.tab.id)
    expect(gate).toHaveBeenCalledOnce()
    expect(f.queryApi.execute.mock.calls[1][0]).not.toHaveProperty('preview')
    Object.assign(f.connection, { providerId: undefined })
    await f.queries.execute(f.tab.id, preview)
    expect(f.queryApi.execute).toHaveBeenCalledTimes(2)
  })
  it('says a session ended because the user disconnected, but not on the run that belonged to it', async () => {
    const f = fixture(), pending = deferred<ApiResult<QueryResult>>()
    Object.assign(f.connection, { providerId: 'bigquery' })
    // Disconnect with Leave it running: the run answers after its tab was detached.
    f.queryApi.execute.mockReturnValueOnce(pending.promise)
    const run = f.queries.execute(f.tab.id)
    await vi.waitFor(() => expect(f.queryApi.execute).toHaveBeenCalledOnce())
    f.documents.update(f.tab.id, { sessionNotice: 'disconnected' })
    pending.resolve({ ok: true, value: output() })
    await run
    expect(f.results.finish.mock.calls[0][2]).toMatchObject({ notice: undefined })
    expect(f.documents.get(f.tab.id)?.sessionNotice).toBe('disconnected')
    await f.queries.execute(f.tab.id)
    expect(f.results.finish.mock.calls[1][2]).toMatchObject({ notice: bigQueryDisconnectedSessionMessage })
    Object.assign(f.connection, { providerId: undefined })
    f.documents.update(f.tab.id, { sessionNotice: 'disconnected' })
    await f.queries.execute(f.tab.id)
    expect(f.results.finish.mock.calls[2][2]).toMatchObject({ notice: disconnectedSessionMessage })
    expect(disconnectedSessionMessage).not.toContain('restarted')
  })
  it('gives each run the reason its own session is new, whatever ends that session while it runs', async () => {
    const f = fixture(), pending = deferred<ApiResult<QueryResult>>()
    const said = () => f.results.finish.mock.lastCall?.[2]?.notice, waiting = () => f.documents.get(f.tab.id)?.sessionNotice
    Object.assign(f.connection, { providerId: 'bigquery' })
    // The first run after a restart, left running at Disconnect.
    f.documents.update(f.tab.id, { sessionNotice: 'restarted' })
    f.queryApi.execute.mockReturnValueOnce(pending.promise)
    const run = f.queries.execute(f.tab.id)
    await vi.waitFor(() => expect(f.queryApi.execute).toHaveBeenCalledOnce())
    expect(waiting()).toBeUndefined()
    f.documents.update(f.tab.id, { sessionNotice: 'disconnected' })
    pending.resolve({ ok: true, value: output() })
    await run
    expect([said(), waiting()]).toEqual([newSessionMessage, 'disconnected'])
    // The backend stops under the first run after that Disconnect: that ended the session, so the reconnect says why.
    f.queryApi.execute.mockResolvedValueOnce({ ok: false, error: 'The SQL backend stopped.', code: 'BACKEND_LOST' })
    await f.queries.execute(f.tab.id)
    expect([said(), waiting()]).toEqual([undefined, undefined])
    // A run that never got a session leaves the reason to the next one, unless the query has moved on meanwhile.
    f.documents.update(f.tab.id, { sessionNotice: 'disconnected' })
    f.queryApi.execute.mockResolvedValueOnce({ ok: false, error: 'Login failed.', code: 'SQL_ERROR' })
    await f.queries.execute(f.tab.id)
    expect([said(), waiting()]).toEqual([undefined, 'disconnected'])
    f.queryApi.execute.mockImplementationOnce(async () => { f.documents.update(f.tab.id, { connectionId: 'server-b' }); return { ok: false, error: 'Login failed.', code: 'SQL_ERROR' } })
    await f.queries.execute(f.tab.id)
    expect(waiting()).toBeUndefined()
  })
  it('says nothing about a session to a query that runs fresh each time', async () => {
    const f = fixture()
    Object.assign(f.connection, { providerId: 'bigquery' })
    for (const sessionNotice of ['restarted', 'disconnected'] as const) {
      f.documents.update(f.tab.id, { bigQueryMode: 'fresh', sessionNotice })
      await f.queries.execute(f.tab.id)
      expect(f.results.finish.mock.lastCall?.[2]).toMatchObject({ notice: undefined })
      expect(f.documents.get(f.tab.id)?.sessionNotice).toBeUndefined()
    }
  })
  it("says BigQuery ended a lost session, not SQL Server", async () => {
    const f = fixture()
    Object.assign(f.connection, { providerId: 'bigquery' })
    f.documents.update(f.tab.id, { sessionNotice: 'lost' })
    await f.queries.execute(f.tab.id)
    expect(f.results.finish.mock.calls[0][2]).toMatchObject({ notice: bigQueryLostSessionMessage })
    expect(bigQueryLostSessionMessage).not.toContain('SQL Server')
  })
  it('shows a close note in the Messages of a query that stays, and as a notification once it has closed', () => {
    const docs = documentFixture()
    const addMessage = vi.fn<ResultsService['addMessage']>()
    const queries = new QueryService(docs.documents, {} as QueryApi, () => undefined, docs.events, { begin: vi.fn(), finish: vi.fn(), addMessage })
    const notify = vi.fn<(text: string) => void>(); queries.notify = notify
    const tab = docs.documents.create('orders.sql', 'SELECT 1', 'sales')
    queries.addSessionMessage(tab.id, 'Waiting for the job.')
    expect(addMessage).toHaveBeenLastCalledWith(tab.id, 'Waiting for the job.', 'info', false)
    queries.sessionNote(tab.id, { code: 'abortFailed', message: 'Access Denied' })
    expect(addMessage).toHaveBeenLastCalledWith(tab.id, expect.stringMatching(/^orders\.sql: Varia could not end the BigQuery session \(Access Denied\)/), 'error', false)
    expect(notify).not.toHaveBeenCalled()
    queries.sessionNote('gone', { code: 'commitNotApplied', message: 'Boom' }, 'old.sql')
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^old\.sql: the commit was not applied/))
    // A query that closed gets no Messages line.
    queries.addSessionMessage('gone', 'x')
    expect(addMessage).toHaveBeenCalledTimes(2)
  })
  it('asks the location question with the one BigQuery query and answers true only for Switch', async () => {
    const f = fixture()
    const location = { dataset: 'sales_eu', from: 'US', to: 'EU' }
    f.queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'proceed' })
    expect(await f.queries.confirmLocationSwitch(f.tab.id, location)).toBe(true)
    expect(f.queryApi.confirmSessions).toHaveBeenLastCalledWith({ action: 'switchLocation', tabs: [{ name: 'query.sql', transactions: 0, running: false, provider: 'bigquery' }], location })
    f.queryApi.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'cancel' })
    expect(await f.queries.confirmLocationSwitch(f.tab.id, location)).toBe(false)
  })
})

describe('BigQuery cost gate', () => {
  it('gates a query that runs once the Connect its Execute opened is ready, as any Execute is', async () => {
    const f = fixture()
    Object.assign(f.connection, { providerId: 'bigquery' })
    const { id, generation } = f.connection
    const pending = () => executePendingQuery({
      tabId: f.tab.id, opened: { id, targetId: 'target', generation, bindingRevision: 1 } as never,
      connections: { get: () => ({ ...f.connection, targetId: 'target' }), isLive: () => true, bindingRevision: () => 1 } as never,
      documents: { get: () => ({ kind: 'sql', connectionId: id, targetId: 'target', attachWanted: true }), getSnapshot: () => ({ busy: false }) } as never,
      targets: { changeConnection: vi.fn() } as never, queries: f.queries
    })
    const declined = vi.fn(async () => false)
    f.queries.setCostGate(declined)
    await pending()
    await vi.waitFor(() => expect(declined).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(f.queries.getSnapshot()[f.tab.id]?.running).toBeUndefined())
    expect(f.queryApi.execute).not.toHaveBeenCalled()
    f.queries.setCostGate(async () => true)
    await pending()
    await vi.waitFor(() => expect(f.queryApi.execute).toHaveBeenCalledOnce())
  })
  it('sends nothing when the cost prompt is declined, and leaves the tab as it was', async () => {
    const f = fixture()
    Object.assign(f.connection, { providerId: 'bigquery' })
    const gate = vi.fn(async () => false)
    f.queries.setCostGate(gate)
    await f.queries.execute(f.tab.id)
    expect(gate).toHaveBeenCalledWith(f.tab.id, 'SELECT 1', { line: 1, column: 1 }, expect.any(AbortSignal), undefined)
    expect(f.queryApi.execute).not.toHaveBeenCalled()
    expect(f.results.begin).not.toHaveBeenCalled()
    expect(f.queries.getSnapshot()[f.tab.id]).toBeUndefined()
  })
  it('Cancel while the estimate runs stops locally; an accepted gate runs with Options\' cap and Bytes only', async () => {
    const f = fixture(undefined, undefined, { 'queryExecution.bigQuery.maximumBytesBilled': 5, 'queryExecution.bigQuery.showCost': 'bytes' })
    Object.assign(f.connection, { providerId: 'bigquery' })
    const pending = deferred<boolean>()
    let signal: AbortSignal | undefined
    f.queries.setCostGate((_tab, _sql, _origin, stop) => { signal = stop; return pending.promise })
    const run = f.queries.execute(f.tab.id)
    expect(f.queries.isRunning(f.tab.id)).toBe(true)
    await f.queries.cancel(f.tab.id)
    // Cancel is immediate: the tab is as it was and the gate (its dry run, its prompt) is told to stop, before it settles.
    expect(f.queries.isRunning(f.tab.id)).toBe(false)
    expect(signal?.aborted).toBe(true)
    await run
    pending.resolve(true)
    await Promise.resolve()
    expect(f.queryApi.cancel).not.toHaveBeenCalled()
    expect(f.queryApi.execute).not.toHaveBeenCalled()
    expect(f.queries.isRunning(f.tab.id)).toBe(false)
    f.queries.setCostGate(async () => true)
    await f.queries.execute(f.tab.id)
    expect(f.queryApi.execute.mock.calls[0][0]).toMatchObject({ maximumBytesBilled: 5 * 2 ** 30, prices: false })
  })
  it("records the text's version before the gate, and Cancel keeps a session that ended while it waited", async () => {
    const f = fixture()
    Object.assign(f.connection, { providerId: 'bigquery' })
    const versions: number[] = []
    const revision = vi.spyOn(f.documents, 'revision').mockImplementation(() => { versions.push(versions.length + 1); return versions.length })
    const pending = deferred<boolean>()
    let readBeforeGate = -1
    f.queries.setCostGate(async () => { readBeforeGate = versions.length; await pending.promise; return true })
    const run = f.queries.execute(f.tab.id)
    pending.resolve(true)
    await run
    expect(readBeforeGate).toBeGreaterThan(0)
    // The run's error locations are tied to the version read before the gate, not one read after it (an edit while the
    // prompt was open would make them point into the edited text).
    expect((f.queries as unknown as { sources: Map<string, { revision: number }> }).sources.get(f.tab.id)?.revision).toBe(readBeforeGate)
    revision.mockRestore()
    // A session the tab had ends while the next run waits on its estimate: Cancel does not bring it back.
    const live = { connectionId: f.connection.id, spid: 51, login: 'reader' }
    f.queries['update'](f.tab.id, { ...f.queries.getSnapshot()[f.tab.id], session: live })
    const waiting = deferred<boolean>()
    f.queries.setCostGate(() => waiting.promise)
    const next = f.queries.execute(f.tab.id)
    expect(f.queries.getSnapshot()[f.tab.id]?.session).toEqual(live)
    f.bus.emit({ type: 'session.ended', tabId: f.tab.id } as never)
    await f.queries.cancel(f.tab.id)
    await next
    expect(f.queries.getSnapshot()[f.tab.id]?.session).toBeUndefined()
    waiting.resolve(true)
  })
  it("hands the gate a selection's start, so dry-run markers land in the document", async () => {
    const f = fixture()
    Object.assign(f.connection, { providerId: 'bigquery' })
    vi.spyOn(f.documents, 'getExecuteText').mockReturnValue({ sql: 'SELECT x', startLine: 12, startColumn: 5 })
    const gate = vi.fn(async () => false)
    f.queries.setCostGate(gate)
    await f.queries.execute(f.tab.id)
    expect(gate).toHaveBeenCalledWith(f.tab.id, 'SELECT x', { line: 12, column: 5 }, expect.any(AbortSignal), undefined)
  })
  it('never gates or sends BigQuery options for SQL Server', async () => {
    const f = fixture(undefined, undefined, { 'queryExecution.bigQuery.maximumBytesBilled': 5, 'queryExecution.bigQuery.showCost': 'bytes' })
    const gate = vi.fn(async () => false)
    f.queries.setCostGate(gate)
    await f.queries.execute(f.tab.id)
    expect(gate).not.toHaveBeenCalled()
    expect(f.queryApi.execute.mock.calls[0][0]).not.toHaveProperty('maximumBytesBilled')
    expect(f.queryApi.execute.mock.calls[0][0]).not.toHaveProperty('prices')
    expect(f.queryApi.execute.mock.calls[0][0]).not.toHaveProperty('residence')
    expect(f.queryApi.execute.mock.calls[0][0]).not.toHaveProperty('windowCacheMiB')
  })
  it("sends Options' Keep results and block cache with every BigQuery query", async () => {
    const f = fixture(undefined, undefined, { 'queryResults.bigQuery.residence': 'windowed', 'queryResults.bigQuery.windowCacheMiB': 256 })
    Object.assign(f.connection, { providerId: 'bigquery' })
    f.queries.setCostGate(async () => true)
    await f.queries.execute(f.tab.id)
    expect(f.queryApi.execute.mock.calls[0][0]).toMatchObject({ residence: 'windowed', windowCacheMiB: 256 })
  })
})

describe('BigQuery session state (docs/bigquery.md, Session defaults)', () => {
  const info = { defaultProject: 'acme-analytics', defaultProjectSet: true as const, tempTables: ['recent_orders'], tempTableCount: 1, transaction: 'none' as const }
  const bigQuery = (settings: Partial<SettingsValues> = {}) => {
    const f = fixture(undefined, undefined, settings)
    Object.assign(f.connection, { providerId: 'bigquery' })
    return f
  }
  it('keeps the session a run reports, carries it through the next run, and drops it when the session ends', async () => {
    const f = bigQuery()
    f.queryApi.execute.mockResolvedValueOnce({ ok: true, value: output({ bigQuerySession: info }) })
    await f.queries.execute(f.tab.id)
    expect(f.queryApi.execute.mock.calls[0][0]).not.toHaveProperty('noSession')
    expect(f.queries.getSnapshot()[f.tab.id]?.bigQuerySession).toEqual({ connectionId: 'server-a', info })
    // A run that reports none in a session (it opened none) clears it; one that fails ending the session does too.
    const pending = deferred<ApiResult<QueryResult>>()
    f.queryApi.execute.mockReturnValueOnce(pending.promise)
    const run = f.queries.execute(f.tab.id)
    await vi.waitFor(() => expect(f.queryApi.execute).toHaveBeenCalledTimes(2))
    expect(f.queries.getSnapshot()[f.tab.id]?.bigQuerySession?.info).toEqual(info)
    pending.resolve({ ok: true, value: output({ bigQuerySession: { ...info, tempTables: [], tempTableCount: 0 } }) })
    await run
    expect(f.queries.getSnapshot()[f.tab.id]?.bigQuerySession?.info.tempTableCount).toBe(0)
    f.queries.sessionEnded(f.tab.id)
    expect(f.queries.getSnapshot()[f.tab.id]?.bigQuerySession).toBeUndefined()
  })
  it('runs Fresh each run outside any session, keeps the mode of the first run, and leaves no session state', async () => {
    const f = bigQuery({ 'queryExecution.bigQuery.queryMode': 'fresh' })
    await f.queries.execute(f.tab.id)
    expect(f.queryApi.execute.mock.calls[0][0]).toMatchObject({ noSession: true })
    expect(f.documents.get(f.tab.id)).toMatchObject({ bigQueryMode: 'fresh' })
    expect(f.queries.getSnapshot()[f.tab.id]?.bigQuerySession).toBeUndefined()
    // In a session by default: the tab keeps that mode once it has run, whatever the setting later says.
    const g = bigQuery()
    await g.queries.execute(g.tab.id)
    expect(g.documents.get(g.tab.id)).toMatchObject({ bigQueryMode: 'session' })
    expect(g.queryApi.execute.mock.calls[0][0]).not.toHaveProperty('noSession')
  })
  it('takes the mode as it is when the cost prompt lets the run go, not as it was at Execute', async () => {
    const f = bigQuery()
    const gate = deferred<boolean>()
    f.queries.setCostGate(() => gate.promise)
    const run = f.queries.execute(f.tab.id)
    await vi.waitFor(() => expect(f.documents.get(f.tab.id)?.bigQueryMode).toBe('session'))
    f.documents.update(f.tab.id, { bigQueryMode: 'fresh' })
    gate.resolve(true)
    await run
    expect(f.queryApi.execute.mock.calls[0][0]).toMatchObject({ noSession: true })
  })
  it('keeps a session that ended while the run waited at the cost prompt ended, whether the run goes or is stopped', async () => {
    for (const go of [true, false]) {
      const f = bigQuery()
      f.queryApi.execute.mockResolvedValueOnce({ ok: true, value: output({ bigQuerySession: info }) })
      await f.queries.execute(f.tab.id)
      const gate = deferred<boolean>()
      f.queries.setCostGate(() => gate.promise)
      const run = f.queries.execute(f.tab.id)
      await vi.waitFor(() => expect(f.queries.getSnapshot()[f.tab.id]?.running).toBeDefined())
      // Switching to Fresh each run ends the session while the prompt is open.
      f.documents.update(f.tab.id, { bigQueryMode: 'fresh' })
      f.queries.sessionEnded(f.tab.id)
      if (go) gate.resolve(true)
      else await f.queries.cancel(f.tab.id)
      await run
      expect(f.queries.getSnapshot()[f.tab.id]?.bigQuerySession).toBeUndefined()
    }
  })
  it('clears a Reset that ended while a run waited at the cost prompt, even when that run is stopped, so Reset works again', async () => {
    const f = bigQuery()
    const pending = deferred<ApiResult<BigQuerySessionInfo>>()
    const reset = vi.fn<NonNullable<QueryApi['bigQueryResetSessionDefaults']>>(() => pending.promise)
    Object.assign(f.queryApi, { bigQueryResetSessionDefaults: reset })
    f.queryApi.execute.mockResolvedValueOnce({ ok: true, value: output({ bigQuerySession: info }) })
    await f.queries.execute(f.tab.id)
    const first = f.queries.resetBigQueryDefaults(f.tab.id)
    f.queries.setCostGate(() => new Promise<boolean>(() => {}))
    void f.queries.execute(f.tab.id)
    await vi.waitFor(() => expect(f.queries.getSnapshot()[f.tab.id]?.running).toBeDefined())
    pending.resolve({ ok: true, value: { tempTables: [], tempTableCount: 0, transaction: 'none' } })
    await first
    await f.queries.cancel(f.tab.id)
    expect(f.queries.getSnapshot()[f.tab.id]).not.toHaveProperty('resettingBigQuery')
    reset.mockResolvedValueOnce({ ok: true, value: { tempTables: [], tempTableCount: 0, transaction: 'none' } })
    expect(await f.queries.resetBigQueryDefaults(f.tab.id)).toBeUndefined()
    expect(reset).toHaveBeenCalledTimes(2)
  })
  it('runs Preview Rows outside any session in a Fresh each run tab', async () => {
    const f = bigQuery({ 'queryExecution.bigQuery.queryMode': 'fresh' })
    await f.queries.execute(f.tab.id, { project: 'acme', dataset: 'sales', table: 'orders' } as never)
    expect(f.queryApi.execute.mock.calls[0][0]).toHaveProperty('preview')
    expect(f.queryApi.execute.mock.calls[0][0]).toMatchObject({ noSession: true })
    const g = bigQuery()
    await g.queries.execute(g.tab.id, { project: 'acme', dataset: 'sales', table: 'orders' } as never)
    expect(g.queryApi.execute.mock.calls[0][0]).not.toHaveProperty('noSession')
  })
  it("never sends noSession for SQL Server", async () => {
    const f = fixture(undefined, undefined, { 'queryExecution.bigQuery.queryMode': 'fresh' })
    await f.queries.execute(f.tab.id)
    expect(f.queryApi.execute.mock.calls[0][0]).not.toHaveProperty('noSession')
    expect(f.documents.get(f.tab.id)?.bigQueryMode).toBeUndefined()
  })
  it('Reset sends the tab and connection, keeps what the session reports, and ends the session on SESSION_CLOSED', async () => {
    const f = bigQuery()
    const reset = vi.fn<NonNullable<QueryApi['bigQueryResetSessionDefaults']>>(async () => ({ ok: true, value: { tempTables: [], tempTableCount: 0, transaction: 'none' } }))
    Object.assign(f.queryApi, { bigQueryResetSessionDefaults: reset })
    f.queryApi.execute.mockResolvedValueOnce({ ok: true, value: output({ bigQuerySession: info }) })
    await f.queries.execute(f.tab.id)
    expect(await f.queries.resetBigQueryDefaults(f.tab.id)).toBeUndefined()
    expect(reset).toHaveBeenCalledExactlyOnceWith({ connectionId: 'server-a', sessionId: f.tab.id })
    expect(f.queries.getSnapshot()[f.tab.id]?.bigQuerySession?.info).toEqual({ tempTables: [], tempTableCount: 0, transaction: 'none' })
    reset.mockResolvedValueOnce({ ok: false, error: 'This query has no open BigQuery session.', code: 'SESSION_CLOSED' })
    expect(await f.queries.resetBigQueryDefaults(f.tab.id)).toBe('This query has no open BigQuery session.')
    expect(f.queries.getSnapshot()[f.tab.id]?.bigQuerySession).toBeUndefined()
  })
  it('sends one Reset at a time: a second while the first is in flight waits for it instead of failing as busy', async () => {
    const f = bigQuery()
    const pending = deferred<ApiResult<BigQuerySessionInfo>>()
    const reset = vi.fn<NonNullable<QueryApi['bigQueryResetSessionDefaults']>>(() => pending.promise)
    Object.assign(f.queryApi, { bigQueryResetSessionDefaults: reset })
    f.queryApi.execute.mockResolvedValueOnce({ ok: true, value: output({ bigQuerySession: info }) })
    await f.queries.execute(f.tab.id)
    const first = f.queries.resetBigQueryDefaults(f.tab.id)
    expect(f.queries.getSnapshot()[f.tab.id]?.resettingBigQuery).toBe(true)
    expect(await f.queries.resetBigQueryDefaults(f.tab.id)).toBeUndefined()
    // A run started meanwhile (the backend queues it behind the Reset) keeps the Reset marked in flight.
    await f.queries.execute(f.tab.id)
    expect(f.queries.getSnapshot()[f.tab.id]?.resettingBigQuery).toBe(true)
    pending.resolve({ ok: true, value: { tempTables: [], tempTableCount: 0, transaction: 'none' } })
    expect(await first).toBeUndefined()
    expect(reset).toHaveBeenCalledOnce()
    expect(f.queries.getSnapshot()[f.tab.id]).not.toHaveProperty('resettingBigQuery')
    expect(f.queries.getSnapshot()[f.tab.id]?.bigQuerySession?.info.tempTableCount).toBe(0)
  })
  it('emits attach origin/adopt metadata on query.finished for jobHistory and restore attaches, and emits multiSummary on executeMulti', async () => {
    const f = bigQuery()
    const attachMock = vi.fn<NonNullable<QueryApi['attach']>>(async () => ({
      ok: true,
      value: output({
        job: { project: 'acme', jobId: 'job_hist_1', location: 'US', bytesBilled: 10 * 1024 * 1024, endedAt: 1_700_000_000_000 }
      })
    }))
    Object.assign(f.queryApi, { attach: attachMock })

    // 1. Job History Open Results (adopt: false, origin: 'jobHistory')
    f.queries.restoreJobs(f.tab.id, [{ jobId: 'job_hist_1', project: 'acme', location: 'US', state: 'done', transaction: 'none', createdAt: 1000, adopt: false }], 'jobHistory')
    await vi.waitFor(() => {
      expect(f.events.some(e => e.type === 'query.finished' && e.attach?.origin === 'jobHistory')).toBe(true)
    })
    const openResultsEv = f.events.find(e => e.type === 'query.finished' && e.attach?.origin === 'jobHistory')
    expect(openResultsEv).toMatchObject({ type: 'query.finished', attach: { adopt: false, origin: 'jobHistory' } })

    // 2. Hot Exit restore (adopt: true, origin: 'restore')
    const tab2 = f.documents.create('restored.sql', 'SELECT 1', 'ds', f.connection.id)
    f.queries.restoreJobs(tab2.id, [{ jobId: 'job_rest_1', project: 'acme', location: 'US', state: 'running', transaction: 'none', createdAt: 2000 }], 'restore')
    await vi.waitFor(() => {
      expect(f.events.some(e => e.type === 'query.finished' && e.tabId === tab2.id)).toBe(true)
    })
    const restoreEv = f.events.find(e => e.type === 'query.finished' && e.tabId === tab2.id)
    expect(restoreEv).toMatchObject({ type: 'query.finished', attach: { adopt: true, origin: 'restore' } })

    // 3. Multi-target executeMulti emits multiSummary on query.finished
    const multiTab = f.documents.create('multi.sql', 'SELECT 1', 'ds', f.connection.id)
    f.documents.update(multiTab.id, { multiMode: 'combined' } as never)
    const multiSummary = {
      status: 'completed' as const,
      mode: 'combined' as const,
      targets: [{
        targetKey: 't1', provider: 'bigquery' as const, label: 'BQ', status: 'succeeded' as const,
        batchesCompleted: 1, batchesTotal: 1, rowsAffected: 1, elapsedMs: 12, resultSetIds: [],
        job: { project: 'acme', jobId: 'multi_job_1', location: 'US', bytesBilled: 10 * 1024 * 1024, endedAt: 1_700_000_000_000 }
      }],
      resultSets: [], discardedResultSets: 0, messages: [], messagesTruncated: false, elapsedMs: 12,
      budget: { usedBytes: 0, globalBytes: 1, queryBytes: 1, generation: 1, seq: 1 }, completedAt: '2026-10-08T21:48:01.1234567+00:00'
    }
    Object.assign(f.queryApi, { executeMulti: vi.fn(async () => ({ ok: true as const, value: multiSummary })) })
    await f.queries.executeMulti(multiTab.id, {
      mode: 'combined',
      targets: [{ key: 't1', label: 'BQ', provider: 'bigquery', connectionId: f.connection.id, database: 'ds' }],
      sql: 'SELECT 1'
    } as never)
    const multiEv = f.events.find(e => e.type === 'query.finished' && e.tabId === multiTab.id)
    expect(multiEv).toMatchObject({ type: 'query.finished', multiSummary })
  })
  it('tags in-session BACKEND_LOST recovery attaches as origin recover and counts them exactly once in BigQuerySpendService', async () => {
    const nowMs = new Date(2026, 11, 14, 12, 0, 0).getTime()
    const f = bigQuery()
    const spend = new BigQuerySpendService({ events: f.bus, now: () => nowMs, enableTimers: false })

    const billed = 15 * 1024 * 1024
    let onJobCb: ((job: { type: 'query.job'; jobId: string; project: string; location?: string; state: 'running' | 'done'; transaction: 'none' | 'open' | 'unknown' }) => void) | undefined
    const origBegin = f.results.begin.bind(f.results)
    f.results.begin = vi.fn(((tabId: string, queryId: string, onSession: unknown, options: { onJob?: typeof onJobCb } | undefined) => {
      onJobCb = options?.onJob
      return origBegin(tabId, queryId, onSession as never, options as never)
    }) as ResultsService['begin'])

    f.queryApi.execute.mockImplementationOnce(async () => {
      onJobCb?.({ type: 'query.job', jobId: 'job_rec_1', project: 'acme', location: 'US', state: 'running', transaction: 'none' })
      f.connection.lost = true
      return { ok: false as const, code: 'BACKEND_LOST' as const, error: 'The SQL backend restarted.' }
    })
    const attachMock = vi.fn<NonNullable<QueryApi['attach']>>(async () => ({
      ok: true as const,
      value: output({
        job: { project: 'acme', jobId: 'job_rec_1', location: 'US', bytesBilled: billed, endedAt: nowMs, cacheHit: false }
      })
    }))
    Object.assign(f.queryApi, { attach: attachMock })

    // 1. Run fails mid-job with BACKEND_LOST after reporting the job id; spend is still 0.
    await f.queries.execute(f.tab.id)
    expect(spend.getSnapshot().jobCount).toBe(0)

    // 2. Connection reconnects on a new generation -> reattach() recovers the job with origin 'recover' and counts it once.
    f.connection.lost = undefined
    f.connection.generation += 1
    f.queries.reattach()
    await vi.waitFor(() => {
      expect(f.events.some(e => e.type === 'query.finished' && e.attach?.origin === 'recover')).toBe(true)
    })
    const recoverEv = f.events.find(e => e.type === 'query.finished' && e.attach?.origin === 'recover')
    expect(recoverEv).toMatchObject({ type: 'query.finished', attach: { adopt: true, origin: 'recover' } })
    expect(attachMock).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'job_rec_1', owned: true }))
    expect(spend.getSnapshot().jobCount).toBe(1)
    expect(spend.getSnapshot().totalBytesBilled).toBe(billed)

    // 3. A duplicate settled notification for the same job does not double-count.
    expect(spend.recordSummaryJob({ project: 'acme', jobId: 'job_rec_1', location: 'US', bytesBilled: billed, endedAt: nowMs, cacheHit: false })).toBe(false)
    expect(spend.getSnapshot().jobCount).toBe(1)
    expect(spend.getSnapshot().totalBytesBilled).toBe(billed)
    spend.dispose()
  })
})
