import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { BigQueryJobSummary, QueryOptions, QueryResult, ResultDescriptor } from '../src/shared/contracts'
import { validateRequest, validateResult } from '../src/main/validation'
import { BigQuerySpendService } from '../src/renderer/src/bigquery/BigQuerySpendService'
import { RetainedPlansService } from '../src/renderer/src/plans/RetainedPlansService'
import { reviewCte } from '../src/renderer/src/editor/query-hint-cte'
import { SafetyGuardService } from '../src/renderer/src/services/safety-guard'
import { defaultSettings } from '../src/shared/settings/catalog'
import { HintCacheBudget } from '../src/renderer/src/languages/HintCacheBudget'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import type { ResultSetEntry } from '../src/renderer/src/results/ResultsService'
import { QueryRunEvidenceService } from '../src/renderer/src/services/query-run-evidence'
import { runOverlay } from '../src/renderer/src/editor/query-hint-runs'
import { queryHintGraphSchema } from '../src/shared/query-hints/facts'
import { QueryService, type QueryApi } from '../src/renderer/src/services/queries'
import { deferred, documentFixture, TestEditor } from './fixtures/documents'

const epoch = crypto.randomUUID()
const select = 'SELECT 1 AS a'
const set: ResultDescriptor = {
  generation: 1, resultId: 12, index: 0, iteration: 1, batchNumber: 1, kind: 'rows', state: 'complete',
  columns: [{ name: 'a', dataType: 'formatted', nullable: true, wire: 'text' }], rowsRead: 12, rowsStored: 5,
  rowsAvailable: 5, truncatedCells: 0, bytesStored: 32, incomplete: false, truncated: 'rowLimit'
}
function fixture(sql = select, big = false, hintBudget?: HintCacheBudget, maxRows = 0) {
  const { documents, events, model } = documentFixture()
  const provider = big ? 'bigquery' : 'sqlserver', database = big ? 'ds' : 'master'
  const connection = { generation: 1, server: 'test', providerId: provider, id: crypto.randomUUID(), database, serverVersion: '17',
    options: big ? { provider, project: 'varia-alpha' } : {} } as LiveConnection
  const { id } = documents.create('query.sql', sql, database, connection.id, false, undefined, undefined, provider)
  const listeners = new Set<() => void>()
  const subscribe = (f: () => void) => { listeners.add(f); return () => listeners.delete(f) }
  const publish = () => { for (const f of listeners) f() }
  let query = '', released = false
  const handle = { subscribe, getSnapshot: () => ({ state: released ? 'released' : 'complete' }) }
  let entry = { handle, key: 'e1', number: 1, descriptor: set } as unknown as ResultSetEntry
  const results = {
    begin: vi.fn((_tabId: string, queryId: string) => { query = queryId }), finish: vi.fn(), subscribe,
    getSnapshot: () => ({ [id]: { queryId: query, sets: [entry] } }), currentEntry: () => entry
  }
  const options = { enabled: true, schema: true, includeTruncated: true, history: false, historyBatch: false, actual: false, estimated: false }
  function reply(request: QueryOptions, patch: Partial<QueryResult> = {}): QueryResult {
    return {
      resultSets: [set], discardedResultSets: 0, status: 'completed', completedBatches: 1, totalBatches: 1, database,
      messages: [{ text: 'private server message', kind: 'server' }], messagesTruncated: false, recordsAffected: -1,
      elapsedMs: 95, completedAt: '2026-10-08T21:48:01.1234567+00:00',
      budget: { generation: 1, seq: 1, usedBytes: 0, queryBytes: 1, globalBytes: 1 },
      ...big ? { job: { project: 'varia-alpha', jobId: 'job_1', location: 'US', statementType: 'SELECT' } } : { spid: 42 },
      runProof: {
        queryId: request.queryId, session: request.runHints?.session ?? 'initial', contextEpoch: epoch, kind: 'select',
        start: 0, end: request.sql.length, resultId: set.resultId, ...big ? { jobVerified: true } : {},
        ...request.runHints?.schema ? { schema: [{ ordinal: 1, name: 'a', type: big ? 'INT64' : 'decimal(38,12)' }] } : {}
      },
      ...patch
    }
  }
  const api = {
    execute: vi.fn<QueryApi['execute']>(async request => ({ ok: true, value: reply(request) })),
    cancel: vi.fn(async () => ({ ok: true, value: { cancelled: true } })), confirmSessions: vi.fn(), querySessionState: vi.fn()
  } as QueryApi & { execute: ReturnType<typeof vi.fn<QueryApi['execute']>> }
  const retainedPlans = new RetainedPlansService()
  const queries = new QueryService(documents, api, () => connection, events, results, undefined, undefined,
    () => ({ ...defaultSettings, 'queryResults.grid.maxRows': maxRows }), retainedPlans)
  const revealHistory = vi.fn(async (_entry: string, current: () => boolean) => current())
  const revealPlan = vi.fn((_plan: string, current: () => boolean) => current())
  if (big) documents.update(id, { bigQueryMode: 'fresh' })
  const revealGrid = vi.fn((_id: string, _key: string, current: () => boolean) => current())
  const openJob = vi.fn(async () => true)
  const service = new QueryRunEvidenceService({
    documents, events, queries,
    connections: { get: () => connection, isLive: () => true, subscribe, bindingRevision: () => 1 },
    results: results as never, settings: {
      get: ((key: string) => key === 'textEditor.queryHints.viewResults.truncated' ? options.includeTruncated : 'fresh') as never, subscribe
    },
    hintOptions: () => options, hintBudget, revealGrid, openJob, retainedPlans, revealHistory, revealPlan
  })
  const evidence = () => service.evidence(id, model(id).asModel())
  onTestFinished(() => { service.dispose(); queries.dispose(); retainedPlans.dispose(); documents.dispose() })
  return { id, documents, retainedPlans, revealHistory, revealPlan, revealGrid, openJob, events, queries, api, service, options, publish, evidence, results, reply, connection, model: model(id),
    release: () => { released = true; publish() },
    replace: () => { entry = { ...entry, handle: { ...handle } as unknown as ResultSetEntry['handle'] }; publish() } }
}

/** Observe the same two spend inputs as the workbench. A cancelled job may report processed
 * bytes at dispatch completion and settle its bill later, after the query has left the editor. */
function watchSpend(f: ReturnType<typeof fixture>, delayed = false) {
  const endedAt = Date.parse('2026-10-08T21:48:01.123Z')
  const pending = { project: 'varia-alpha', jobId: 'job_1', location: 'US', statementType: 'SELECT', bytesProcessed: 4096 }
  const job = { ...pending, endedAt, bytesBilled: 10 * 1024 * 1024, cacheHit: false }
  let settle!: (job: BigQueryJobSummary) => void
  const spend = new BigQuerySpendService({
    events: f.events, now: () => endedAt, enableTimers: false,
    onJobSettled: callback => { settle = callback; return () => {} }
  })
  onTestFinished(() => spend.dispose())
  f.api.execute.mockImplementationOnce(async request => ({
    ok: true, value: f.reply(request, delayed
      ? { status: 'cancelled', resultSets: [], runProof: undefined, job: pending }
      : { job })
  }))
  const check = (count: 0 | 1) => {
    expect(spend.getSnapshot()).toMatchObject({ jobCount: count, totalBytesBilled: count * job.bytesBilled })
  }
  return { job, settle, check }
}

describe('independent retained execution links', () => {
  it.each([false, true])('accepts only the stored ID for the current dispatch, even without a grid, BigQuery=%s', async big => {
    const f = fixture(select, big)
    f.options.history = true
    const record = vi.fn<NonNullable<QueryService['onQueryRecorded']>>()
    f.queries.onQueryRecorded = record
    await f.queries.execute(f.id)
    const [input, late] = record.mock.calls[0]
    expect(input).not.toHaveProperty('queryId')
    expect(f.evidence()?.historyId).toBeUndefined()
    await f.queries.execute(f.id)
    const q = f.evidence()!.queryId, stored = record.mock.calls[1][1]!, id = crypto.randomUUID()
    late!(id)
    stored('not an ID')
    expect(f.evidence()?.historyId).toBeUndefined()
    f.release()
    stored(id)
    expect(f.evidence()?.historyId).toBe(id)
    expect(JSON.stringify(f.evidence())).not.toContain(select)
    expect(await f.service.openHistory(f.id, q, () => false)).toBe(false)
    expect(f.revealHistory).not.toHaveBeenCalled()
    expect(await f.service.openHistory(f.id, q, () => true)).toBe(true)
    expect(f.revealHistory).toHaveBeenCalledWith(id, expect.any(Function))
    f.service.releaseHistory(new Set([crypto.randomUUID()]))
    expect(f.evidence()?.historyId).toBe(id)
    f.service.releaseHistory(new Set([id]))
    stored(id)
    expect(await f.service.openHistory(f.id, q, () => true)).toBe(false)
    expect(f.evidence()?.elapsedMs).toBe(95)
    expect(f.api.execute).toHaveBeenCalledTimes(2)
  })

  it.each(['sqlserver', 'bigquery'])('keeps %s whole-run history opt-in and separate from statement timings', async provider => {
    for (const enabled of [false, true]) {
      const f = fixture('SELECT 1; SELECT 2', provider === 'bigquery')
      const id = crypto.randomUUID()
      f.options.history = true
      f.options.historyBatch = enabled
      f.queries.onQueryRecorded = (_record, receipt) => receipt?.(id)
      const script = provider === 'bigquery' ? { job: {
        project: 'varia-alpha', jobId: 'script_1', location: 'US', statementType: 'SCRIPT',
        childTables: [{ resultIndex: 1, name: 'Result 1', jobId: 'child_1', location: 'US', rows: 1, bytesProcessed: 512,
          destination: { project: 'varia-alpha', dataset: '_script_1', table: 'anon_1', temporary: true } }]
      } } : {}
      f.api.execute.mockImplementationOnce(async req => ({ ok: true, value: f.reply(req, { runProof: undefined, ...script }) }))
      await f.queries.execute(f.id)
      if (!enabled) expect(f.evidence()).toBeUndefined()
      else {
        expect(f.evidence()).toMatchObject({ historyId: id, kind: 'run' })
        expect(f.evidence()?.elapsedMs).toBeUndefined()
        f.options.historyBatch = false
        expect(await f.service.openHistory(f.id, f.evidence()!.queryId, () => true)).toBe(false)
        f.publish()
        expect(f.evidence()).toBeUndefined()
      }
    }
  })

  it.each(['ok', 'plan only', 'wrong owner', 'wrong handle', 'truncated', 'disabled during capture', 'disabled after capture'])('verifies a captured actual plan by execution and handle, %s', async mode => {
    const f = fixture()
    f.documents.update(f.id, { includeActualPlan: true })
    f.options.actual = true
    if (mode === 'plan only') f.options.enabled = f.options.schema = false
    f.api.execute.mockImplementationOnce(async req => {
      if (mode === 'disabled during capture') {
        f.options.actual = false
        f.publish()
        f.options.actual = true
        f.publish()
      }
      const value = f.reply(req, { planSets: [{ ...set, kind: 'executionPlan', resultId: 25, rowsRead: 1, rowsStored: 1, rowsAvailable: 1,
        truncated: undefined, columns: [{ ...set.columns[0], role: 'plan' }] }] })
      const resultId = mode === 'wrong handle' ? 26 : 25
      await f.retainedPlans.capture({
        executionId: mode === 'wrong owner' ? crypto.randomUUID() : req.queryId, tabId: f.id, name: 'query',
        connectionId: f.connection.id, database: 'master', sql: req.sql, sqlScope: 'document',
        startLine: 1, startedAt: 1, includeActualPlan: true, includeLivePlan: false
      }, { status: 'completed', endedAt: 2, spid: 42, database: 'master', completedAt: value.completedAt }, [{
        key: '1:' + resultId + ':0', label: 'Actual', captureType: 'actual', generation: 1, resultId, row: 0,
        batchNumber: 1, iteration: 1, read: async () => ({ text: '<secret/>', truncated: mode === 'truncated' })
      }])
      return { ok: true, value }
    })
    await f.queries.execute(f.id)
    expect(f.evidence()?.elapsedMs).toBe(95)
    if (mode !== 'ok' && mode !== 'plan only' && mode !== 'disabled after capture') return expect(f.evidence()?.plans).toBeUndefined()
    const q = f.evidence()!.queryId, id = f.retainedPlans.getSnapshot().entries[0].id
    f.release()
    expect(f.evidence()?.plans).toMatchObject([{ id, kind: 'actual', wholeRun: false }])
    expect(JSON.stringify(f.evidence())).not.toContain('secret')
    f.retainedPlans.pin(id, true)
    expect(f.service.openPlan(f.id, q, id, () => true)).toBe(true)
    expect(f.revealPlan).toHaveBeenCalledWith(id, expect.any(Function))
    if (mode === 'disabled after capture') {
      f.options.actual = false
      f.publish()
      f.options.actual = true
      f.publish()
    } else f.retainedPlans.remove(id)
    expect(f.service.openPlan(f.id, q, id, () => true)).toBe(false)
    expect(f.evidence()?.plans).toBeUndefined()
    expect(f.evidence()?.elapsedMs).toBe(95)
  })

  it('does not request run facts just to present SQL Server estimates or inactive actual captures', async () => {
    const f = fixture()
    f.options.enabled = false
    f.options.actual = f.options.estimated = true
    await f.queries.execute(f.id)
    expect(f.api.execute.mock.calls[0][0].runHints).toBeUndefined()
    expect(f.evidence()).toBeUndefined()
  })

  it.each(['isolated', 'session', 'whole', 'late', 'wrong request', 'generation', 'off', 'missing', 'mismatched batch'])('anchors an estimate independently, %s', async mode => {
    const f = fixture()
    f.options.enabled = false
    f.options.estimated = mode !== 'off'
    const api = vi.fn<NonNullable<QueryApi['estimatePlan']>>(async req => {
      if (mode === 'late') { f.model.edit('SELECT 3'); f.model.undo() }
      if (mode === 'generation') f.connection.generation++
      return { ok: true, value: { database: 'master', ...mode === 'session' ? { session: { spid: 42 } } : {},
        plans: [{ xml: '<secret/>', batchNumber: mode === 'mismatched batch' ? 2 : 1, iteration: 1 }],
        scope: mode === 'missing' ? undefined : { requestId: mode === 'wrong request' ? crypto.randomUUID() : req.requestId,
          start: 0, end: req.sql.length, wholeRun: mode === 'whole' } } }
    })
    f.api.estimatePlan = api
    await f.queries.estimate(f.id, mode === 'session' ? 'session' : 'isolated')
    const req = api.mock.calls[0][0]
    expect(req.observeScope).toBe(mode === 'off' ? undefined : true)
    expect(f.queries.getSnapshot()[f.id].estimated?.result).not.toHaveProperty('scope')
    expect(f.api.execute).not.toHaveBeenCalled()
    if (!['session', 'isolated', 'whole'].includes(mode)) return expect(f.evidence()).toBeUndefined()
    const id = f.retainedPlans.getSnapshot().entries[0].id
    expect(f.evidence()).toMatchObject({ kind: 'estimate', queryId: req.requestId, plans: [{ id, kind: 'estimated', wholeRun: mode === 'whole' }] })
    expect(f.evidence()?.completedAt).toBeUndefined()
    expect(JSON.stringify(f.evidence())).not.toContain('secret')
    expect(f.service.openPlan(f.id, req.requestId, id, () => true)).toBe(true)
    if (mode === 'whole') f.retainedPlans.remove(id)
    else {
      f.options.estimated = false
      f.publish()
    }
    expect(f.evidence()).toBeUndefined()
    expect(f.service.openPlan(f.id, req.requestId, id, () => true)).toBe(false)
    expect(api).toHaveBeenCalledOnce()
  })

  it.each(['off', 'actual only', 'both', 'missing scope', 'disabled during estimate'])('keeps a verified session through a successful estimate, %s', async mode => {
    const f = fixture()
    await f.queries.execute(f.id)
    const reuse = { session: 'reuse', schema: false, contextEpoch: epoch }
    expect(f.service.executionContext(f.id)?.request).toEqual(reuse)
    f.options.enabled = false
    f.options.actual = mode === 'actual only' || mode === 'both'
    const observe = mode !== 'off' && mode !== 'actual only'
    f.options.estimated = observe
    const api = vi.fn<NonNullable<QueryApi['estimatePlan']>>(async req => {
      if (mode === 'disabled during estimate') { f.options.estimated = false; f.publish() }
      return { ok: true, value: { database: 'master', session: { spid: 42 },
        plans: [{ xml: '<plan/>', batchNumber: 1, iteration: 1 }],
        ...req.observeScope && mode !== 'missing scope' && { scope: { requestId: req.requestId, start: 0, end: req.sql.length, wholeRun: false } } } }
    })
    f.api.estimatePlan = api
    const published: unknown[] = []
    const stop = f.queries.subscribe(() => {
      if (f.queries.getSnapshot()[f.id]?.estimated?.result) published.push(f.service.executionContext(f.id)?.request)
    })
    await f.queries.estimate(f.id, 'session')
    stop()
    expect(api).toHaveBeenCalledOnce()
    expect(api.mock.calls[0][0].observeScope).toBe(observe ? true : undefined)
    expect(published).toEqual([reuse])
    expect(f.service.executionContext(f.id)?.request).toEqual(reuse)
    expect(f.evidence()?.kind).toBe(mode === 'both' ? 'estimate' : undefined)
  })

  it.each(['new', 'unverified', 'ended', 'replaced', 'missing', 'spid', 'login', 'generation', 'binding'])('never infers session proof from a plan or a matching SPID, %s', async change => {
    const f = fixture()
    if (change === 'unverified') f.api.execute.mockImplementationOnce(async req => ({ ok: true, value: f.reply(req, { runProof: undefined }) }))
    if (change !== 'new') await f.queries.execute(f.id)
    const prior = f.queries.getSnapshot()[f.id]?.session
    if (change !== 'new' && change !== 'unverified') expect(f.service.executionContext(f.id)?.request.session).toBe('reuse')
    f.options.estimated = true
    f.api.estimatePlan = async req => {
      if (change === 'ended') f.queries.sessionEnded(f.id)
      if (change === 'replaced') Object.assign(f.queries.getSnapshot()[f.id], { session: { ...prior } })
      if (change === 'generation') f.connection.generation++
      if (change === 'binding') f.connection.bindingRevision = 2
      return { ok: true, value: { database: 'master',
        session: change === 'missing' ? undefined : { spid: change === 'spid' ? 43 : 42, ...change === 'login' && { login: 'other' } },
        plans: [{ xml: '<plan/>', batchNumber: 1, iteration: 1 }],
        scope: { requestId: req.requestId, start: 0, end: req.sql.length, wholeRun: false } } }
    }
    await f.queries.estimate(f.id, 'session')
    expect(f.queries.getSnapshot()[f.id].session?.spid).toBe(change === 'missing' ? undefined : change === 'spid' ? 43 : 42)
    expect(f.service.executionContext(f.id)).toBeUndefined()
    if (change === 'new' || change === 'unverified') expect(f.evidence()?.kind).toBe('estimate')
    else expect(f.evidence()).toBeUndefined()
  })
})

describe('guarded statement dispatch', () => {
  function positioned(big = false) {
    const f = fixture(select, big)
    const proof = f.service.executionContext(f.id)!
    let current = true
    const lens = { kind: 'select' as const, current: () => current && proof.current(), request: proof.request }
    const run = () => f.queries.execute(f.id, undefined, undefined, { sql: select, startLine: 1, startColumn: 1, lens })
    return { ...f, run, invalidate: () => { current = false } }
  }

  it.each(['sqlserver', 'bigquery'])('keeps Run independent of disabled display hints on consecutive %s statements', async provider => {
    const big = provider === 'bigquery'
    const f = fixture(select, big)
    f.options.enabled = f.options.schema = false
    f.queries.setSafetyGate(async () => ({ allowed: true }))
    if (big) {
      f.documents.update(f.id, { bigQueryMode: 'session' })
      f.queries.setCostGate(async () => true)
      f.queries.bigQueryParametersForSql = () => ({ ok: true, signature: '' })
      f.queries.statementEstimate = async () => ({ epoch: 'a'.repeat(64), current: () => true })
      f.api.execute.mockImplementation(async request => ({ ok: true, value: f.reply(request, {
        bigQuerySession: { tempTables: [], tempTableCount: 0, transaction: 'none' }
      }) }))
    }
    for (const session of ['initial', 'reuse']) {
      const proof = f.service.executionContext(f.id)!
      expect(proof.request.session).toBe(session)
      await f.queries.execute(f.id, undefined, undefined, {
        sql: select, startLine: 1, startColumn: 1, lens: { kind: 'select', ...proof }
      })
      expect(f.evidence()).toBeUndefined()
      expect(f.api.execute.mock.calls.at(-1)?.[0].runHints).toMatchObject({ session, guarded: true, schema: false })
      expect(f.service.executionContext(f.id)?.request).toEqual({ session: 'reuse', contextEpoch: epoch, schema: false })
    }
    expect(f.api.execute).toHaveBeenCalledTimes(2)
    f.options.enabled = true
    expect(f.evidence()).toBeUndefined()
  })

  it('keeps the session after a positioned SELECT following a write without broadening display evidence', async () => {
    const prefix = 'DELETE FROM t; '
    const f = fixture(prefix + select)
    f.options.history = f.options.historyBatch = f.options.actual = true
    f.documents.update(f.id, { includeActualPlan: true })
    const record = f.queries.onQueryRecorded = vi.fn<NonNullable<QueryService['onQueryRecorded']>>()
    f.queries.setSafetyGate(async () => ({ allowed: true }))
    const startColumn = prefix.length + 1
    await f.queries.execute(f.id, undefined, undefined, {
      sql: select, startLine: 1, startColumn,
      lineMap: [{ effectiveStartLine: 1, sourceStartLine: 1, sourceStartColumn: startColumn, lineCount: 1 }],
      lens: { kind: 'select', ...f.service.executionContext(f.id)! }
    })
    expect(f.api.execute.mock.calls[0][0].runHints).toMatchObject({ session: 'initial', guarded: true, schema: false })
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sqlText: select }))
    expect(f.evidence()).toBeUndefined()
    expect(f.service.executionContext(f.id)?.request).toMatchObject({ session: 'reuse', contextEpoch: epoch })
  })

  it('does not assume a session after a guarded run without a matching proof', async () => {
    const f = positioned()
    f.options.enabled = false
    f.queries.setSafetyGate(async () => ({ allowed: true }))
    f.api.execute.mockImplementationOnce(async request => ({ ok: true, value: f.reply(request, { runProof: undefined }) }))
    await f.run()
    expect(f.queries.getSnapshot()[f.id]?.session).toBeDefined()
    expect(f.service.executionContext(f.id)).toBeUndefined()
  })

  it.each(['environment', 'lock'])('rejects a changed %s while safety approval is pending', async change => {
    const f = positioned()
    f.queries.setSafetyGate(async () => {
      if (change === 'lock') f.documents.update(f.id, { readOnlyLock: true })
      else Object.assign(f.connection, { environment: 'Production' })
      return { allowed: true }
    })
    await f.run()
    expect(f.api.execute).not.toHaveBeenCalled()
    expect(f.results.begin).not.toHaveBeenCalled()
  })

  it('requires a safety gate and abandons an approval that outlives the clicked scope', async () => {
    const f = positioned()
    await f.run()
    expect(f.api.execute).not.toHaveBeenCalled()
    f.queries.setSafetyGate(async () => { f.invalidate(); return { allowed: true } })
    await f.run()
    expect(f.api.execute).not.toHaveBeenCalled()
    expect(f.results.begin).not.toHaveBeenCalled()
    expect(f.queries.getSnapshot()[f.id]?.running).toBeUndefined()
  })

  it.each(['reservation', 'results', 'started'])('stops a local cancellation during %s before submitting SQL', async phase => {
    const f = positioned()
    f.queries.setSafetyGate(async () => ({ allowed: true }))
    const history = vi.fn()
    f.queries.onQueryRecorded = history
    let cancelled = false
    const cancel = () => {
      if (cancelled) return
      cancelled = true
      void f.queries.cancel(f.id)
    }
    if (phase === 'reservation') f.queries.subscribe(() => { if (f.queries.isRunning(f.id)) cancel() })
    if (phase === 'results') f.results.begin.mockImplementationOnce(cancel)
    if (phase === 'started') f.events.subscribe(event => { if (event.type === 'query.started') cancel() })
    await f.run()
    expect(cancelled).toBe(true)
    expect(f.api.execute).not.toHaveBeenCalled()
    expect(f.api.cancel).not.toHaveBeenCalled()
    expect(history).not.toHaveBeenCalled()
    expect(f.queries.getSnapshot()[f.id]?.running).toBeUndefined()
  })

  it('requires the verified session to belong to the current connection', async () => {
    const f = fixture()
    await f.queries.execute(f.id)
    const proof = f.service.executionContext(f.id)!
    expect(proof.current()).toBe(true)
    const session = f.queries.getSnapshot()[f.id]!.session!
    Object.assign(session, { connectionId: crypto.randomUUID() })
    expect(proof.current()).toBe(false)
    expect(f.service.executionContext(f.id)).toBeUndefined()
  })

  it.each(['approval', 'dispatch'])('does not record a statement cancelled before submission during %s', async step => {
    const f = positioned(true)
    const history = vi.fn()
    f.queries.onQueryRecorded = history
    f.queries.setSafetyGate(async () => ({ allowed: true }))
    f.queries.setCostGate(async () => true)
    f.queries.bigQueryParametersForSql = () => ({ ok: true, signature: '' })
    f.queries.statementEstimate = async () => {
      if (step === 'approval') f.invalidate()
      return { epoch: 'a'.repeat(64), current: () => true }
    }
    f.events.subscribe(event => { if (step === 'dispatch' && event.type === 'query.started') f.invalidate() })
    await f.run()
    expect(f.api.execute).not.toHaveBeenCalled()
    expect(history).not.toHaveBeenCalled()
    expect(f.queries.getSnapshot()[f.id]?.running).toBeUndefined()
  })

  it('explains how to run a bound BigQuery statement without silently dropping parameters', async () => {
    const sql = 'SELECT @x'
    const f = fixture(sql, true)
    const notify = vi.fn()
    f.queries.notify = notify
    f.queries.setCostGate(async () => true)
    f.queries.setSafetyGate(async () => ({ allowed: true }))
    f.queries.statementEstimate = vi.fn(async () => undefined)
    f.queries.bigQueryParametersForSql = () => ({ ok: true, signature: 'x', parameters: [{ name: 'x', type: 'INT64', value: '42' }] })
    await f.queries.execute(f.id, undefined, undefined, {
      sql, startLine: 1, startColumn: 1, lens: { kind: 'select', ...f.service.executionContext(f.id)! }
    })
    expect(notify).toHaveBeenCalledWith('Use Execute to run a statement with BigQuery parameters.')
    expect(f.queries.statementEstimate).not.toHaveBeenCalled()
    expect(f.api.execute).not.toHaveBeenCalled()
  })

  it.each([false, true])('counts the billed BigQuery Run once across completion, navigation and late settlement (delayed %s)', async delayed => {
    const f = positioned(true)
    const { job, settle, check } = watchSpend(f, delayed)
    f.queries.setSafetyGate(async () => ({ allowed: true }))
    f.queries.setCostGate(async () => true)
    f.queries.estimateOf = () => 8192
    f.queries.bigQueryParametersForSql = () => ({ ok: true, signature: '' })
    f.queries.statementEstimate = async () => ({ epoch: 'a'.repeat(32), current: () => true })
    await f.run()
    expect(f.api.execute).toHaveBeenCalledOnce()
    check(delayed ? 0 : 1)
    if (!delayed) {
      const { queryId } = f.evidence()!
      expect(await f.service.openGrid(f.id, queryId)).toBe(true)
      expect(await f.service.openJob(f.id, queryId)).toBe(true)
      expect(f.api.execute).toHaveBeenCalledOnce()
    }
    settle({ ...job, jobId: 'child_1', parentJobId: 'script_1' })
    check(delayed ? 0 : 1)
    settle(job)
    check(1)
    settle(job)
    check(1)
  })

  it.each(['missing', 'stale', 'denied', 'valid'])('requires exact BigQuery approval even with an affirmative ordinary gate (%s)', async state => {
    const f = positioned(true)
    const normal = vi.fn(async () => true)
    f.queries.setCostGate(normal)
    f.queries.setSafetyGate(async () => ({ allowed: true }))
    f.queries.bigQueryParametersForSql = () => ({ ok: true, signature: '' })
    const epoch = 'a'.repeat(32)
    if (state !== 'missing') f.queries.statementEstimate = async () => state === 'denied' ? undefined
      : { epoch, current: () => state !== 'stale' }
    await f.run()
    expect(normal).not.toHaveBeenCalled()
    expect(f.api.execute).toHaveBeenCalledTimes(state === 'valid' ? 1 : 0)
    if (state === 'valid') expect(f.api.execute.mock.calls[0][0]).toMatchObject({
      sql: select, noSession: true, runHints: { session: 'fresh', guarded: true, estimateEpoch: epoch }
    })
    expect(f.queries.getSnapshot()[f.id]?.running).toBeUndefined()
  })
})

describe.each(['sqlserver', 'bigquery'] as const)('owned %s CTE preview', provider => {
  const big = provider === 'bigquery'
  const definition = 'prices AS (SELECT 5 AS price)'
  const write = 'INSERT INTO Orders '
  const source = (big ? write : '') + 'WITH ' + definition + ' ' + (big ? '' : write) + 'SELECT * FROM prices'
  const start = source.indexOf('prices')
  const span = { start, end: start + definition.length }
  const anchor = { name: 'prices', identifier: { start, end: start + 6 }, span, statement: { start: 0, end: source.length },
    definitions: [span], verifiedDependencies: true }
  const sql = 'WITH\n' + definition + '\n' + (big ? 'SELECT * FROM `prices` LIMIT 7;' : 'SELECT TOP (7) * FROM [prices];')

  function arrange(change = '', maxRows = 0) {
    const f = fixture(change === 'bidi' ? source.replace('5 AS price', '5 AS pr\u202Ece') : source, big, undefined, maxRows)
    const { queries, documents, id } = f
    if (change === 'wrong-target') documents.update(id, { targetId: crypto.randomUUID() })
    const ownerLost = new AbortController()
    let generation = 0
    let revision = 1, select = () => {}, swap = () => {}, parameters = (_id: string) => {}, current = true, connected = true
    const changed = new Set<() => void>()
    const next = (phase: string) => {
      if (change === 'selection-' + phase) select()
      if (change === 'swap-' + phase) swap()
      if (change === 'reconnect-' + phase) {
        connected = false
        for (const notify of changed) notify()
        connected = true
      }
      if (change === 'settings-' + phase) revision++
      if (change === 'edit-' + phase) f.model.edit('SELECT 0')
      if (change === 'target-' + phase) documents.update(id, { database: 'other' })
      if (change === 'parameters-' + phase) parameters(id)
      if (change === 'owner-' + phase) current = false
      if (change === 'retired-' + phase) ownerLost.abort()
      if (change === 'replaced-' + phase) generation++
      if (change === 'revision-' + phase) f.connection.bindingRevision = 2
      if (change === 'region-' + phase) Object.assign(f.connection.options, { location: 'EU' })
    }
    const dispose = vi.fn(), history = vi.fn(), show = vi.fn()
    queries.onQueryRecorded = history
    queries.showGeneratedLine = show
    const safety = vi.fn(async () => { next('safety'); return { allowed: change !== 'blocked' } })
    if (change !== 'no-gate') queries.setSafetyGate(safety)
    const estimate = vi.fn(async () => {
      next('estimate')
      return change === 'denied' ? undefined : { epoch: 'b'.repeat(32), current: () => change !== 'stale' }
    })
    queries.setCostGate(async () => true)
    queries.bigQueryParametersForSql = () => ({ ok: true, signature: '' })
    if (change !== 'no-estimate') queries.statementEstimate = estimate
    const answer = { ok: true, value: {
      dialect: provider, ...change !== 'no-proof' && { verifiedCteRead: true as const }, readOnlySafe: true, hasSyntaxErrors: false,
      statements: [{ category: 'readOnly', readOnlyAllowed: true, kind: big ? 'WITH ... SELECT' : 'SELECT', batchNumber: 1,
        startLine: 1, startColumn: 1, endLine: 3, endColumn: sql.split('\n')[2].length + 1, tempOnly: false, summary: 'Read' }]
    } } as const
    const proof = vi.fn<NonNullable<QueryApi['classifySafety']>>(async () => { next('proof'); return answer })
    if (change !== 'no-classifier') f.api.classifySafety = proof
    const tools = {
      api: f.api,
      parameters: { onDidChangeParameters: (fn: typeof parameters) => { parameters = fn; return { dispose } } }
    }
    const owner = {
      documents, queries, settings: { getSnapshot: () => ({ revision, values: { 'textEditor.queryHints.ctePreview.rows': 7 } }) },
      connections: {
        get: () => change === 'target-bidi' ? { ...f.connection, server: 'demo\u202E', options: { project: 'demo\u202E' } } : f.connection,
        isLive: () => connected, subscribe: (fn: () => void) => { changed.add(fn); return () => changed.delete(fn) }
      }, notifications: { notify: vi.fn() }
    }
    const editor = {
      onDidChangeCursorSelection: (fn: () => void) => { select = fn; return { dispose } },
      onWillChangeModel: (fn: () => void) => { swap = fn; return { dispose } },
      getSelections: () => [{ isEmpty: () => change !== 'selected' }], getModel: () => f.model.asModel()
    }
    const ask = vi.fn(async (_request: unknown) => { next('review'); return change !== 'cancel' })
    const args = [owner, tools, { ask, get generation() { return generation } }, f.service, id, provider, editor, f.model.asModel(),
      { ...anchor, verifiedDependencies: change !== 'unverified' }, () => current, ownerLost.signal] as unknown as Parameters<typeof reviewCte>
    return { ...f, run: () => reviewCte(...args), proof, answer, safety, history, show, ask, estimate, dispose, changed }
  }

  it('submits exactly the displayed bounded read to the source tab with its own coordinates, history and output', async () => {
    const f = arrange()
    f.options.history = f.options.historyBatch = true
    if (!big) {
      f.options.actual = true
      f.documents.update(f.id, { includeActualPlan: true })
    }
    await f.run()
    expect(f.ask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'Run preview', sql,
      target: big ? 'BigQuery · varia-alpha / ds' : 'SQL Server · test / master' }))
    expect(f.proof).toHaveBeenCalledExactlyOnceWith({ sql, dialect: provider, connectionId: f.connection.id, startLine: 1,
      allowDeclareInReadOnly: false, ctePreviewRows: 7 })
    expect(f.safety).toHaveBeenCalledExactlyOnceWith(f.id, sql, { line: 1, column: 1 }, expect.any(AbortSignal), undefined, {
      kind: 'select', current: expect.any(Function), request: { session: big ? 'fresh' : 'initial', schema: false },
      cte: { anchor, rows: 7, provider, target: expect.any(String) }
    })
    expect(f.estimate).toHaveBeenCalledTimes(big ? 1 : 0)
    if (big) expect(f.estimate).toHaveBeenCalledWith(f.id, sql, 'select', true, false, expect.any(AbortSignal), expect.any(Function), undefined, true)
    expect(f.changed.size).toBe(0)
    expect(f.dispose).toHaveBeenCalledTimes(big ? 3 : 2)
    expect(f.api.execute).toHaveBeenCalledOnce()
    const submitted = f.api.execute.mock.calls[0][0]
    expect(submitted).toMatchObject({
      sql, connectionId: f.connection.id, sessionId: f.id, startLine: 1, readOnly: true, maxRows: 7,
      ...big ? { dataset: 'ds', noSession: true } : { database: 'master' },
      runHints: { guarded: true, schema: false, ...big && { estimateEpoch: 'b'.repeat(32) } }
    })
    expect(validateRequest('query.execute', submitted)).toEqual(submitted)
    expect(submitted.preview).toBeUndefined()
    expect(submitted.includeActualPlan).toBeUndefined()
    expect(f.retainedPlans.getSnapshot().entries).toHaveLength(0)
    expect(submitted.allowDeclareInReadOnly).toBeUndefined()
    expect(f.history).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sqlText: sql }))
    expect(f.evidence()).toBeUndefined()
    expect(f.results.finish).toHaveBeenCalledOnce()
    expect(f.service.executionContext(f.id)?.request.session).toBe(big ? 'fresh' : 'reuse')
    expect(f.model.getValue()).toBe(source)
    expect(f.queries.sourceLine(f.id, submitted.queryId, 3)).toBe(3)
    expect(f.queries.sourceLine(f.id, submitted.queryId, 4)).toBeUndefined()
    expect(f.queries.revealGeneratedLine(f.id, submitted.queryId, 3)).toBe(true)
    expect(f.show).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sql, line: 3 }))
    f.model.edit('SELECT 2')
    expect(f.queries.sourceLine(f.id, submitted.queryId, 3)).toBeUndefined()
    expect(f.queries.revealGeneratedLine(f.id, submitted.queryId, 3)).toBe(true)
    expect(f.show).toHaveBeenCalledOnce()
  })

  if (big) it.each(['unverified', 'cancel', 'denied', 'completed', 'delayed'])('counts only the executed preview’s terminal bill (%s)', async state => {
    const f = arrange(state)
    const { job, settle, check } = watchSpend(f, state === 'delayed')
    const inspectOnly = state === 'unverified' || state === 'cancel'
    const submitted = state === 'completed' || state === 'delayed'
    const approval = { epoch: 'b'.repeat(32), current: () => true, bytes: 8192 }
    if (submitted) f.estimate.mockResolvedValueOnce(approval)
    await f.run()
    expect(f.ask).toHaveBeenCalledOnce()
    expect(f.estimate).toHaveBeenCalledTimes(inspectOnly ? 0 : 1)
    check(state === 'completed' ? 1 : 0)
    if (!submitted) {
      expect(f.api.execute).not.toHaveBeenCalled()
      return
    }
    expect(f.api.execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sql, readOnly: true }))
    expect(f.evidence()).toBeUndefined()
    settle(job)
    check(1)
    settle(job)
    check(1)
  })

  it('cancels during the first preview check and ignores its late success', async () => {
    const f = arrange()
    const started = deferred<void>(), pending = deferred<typeof f.answer>()
    f.proof.mockImplementationOnce(() => { started.resolve(); return pending.promise })
    const preview = f.run()
    await started.promise
    expect(f.ask).toHaveBeenCalledOnce()
    expect(f.queries.isRunning(f.id)).toBe(true)
    await f.queries.cancel(f.id)
    await preview
    expect(f.queries.isRunning(f.id)).toBe(false)
    expect(f.changed.size).toBe(0)
    expect(f.api.cancel).not.toHaveBeenCalled()
    pending.resolve(f.answer)
    await pending.promise
    for (const spy of [f.safety, f.estimate, f.api.execute, f.history, f.results.begin]) expect(spy).not.toHaveBeenCalled()
    await f.run()
    expect(f.proof).toHaveBeenCalledTimes(2)
    expect(f.safety).toHaveBeenCalledOnce()
    expect(f.api.execute).toHaveBeenCalledOnce()
  })

  it('keeps a stricter grid row limit without changing the reviewed SQL', async () => {
    const f = arrange('', 3)
    await f.run()
    expect(f.api.execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sql, maxRows: 3 }))
  })

  it.each(['edit', 'unlock'])('keeps source Read-Only markers through refused and successful previews until %s', async change => {
    const { id, documents, queries, connection, events, model, api, run } = arrange()
    const classifySafety = vi.fn(), setModelMarkers = vi.fn()
    const guard = new SafetyGuardService({
      api: { classifySafety }, monaco: { MarkerSeverity: { Error: 8 }, editor: { setModelMarkers } } as never,
      documents, queries, events, connections: { get: () => connection },
      settings: { getSnapshot: () => ({ values: defaultSettings }) }, safetyPrompts: { ask: vi.fn() }
    })
    onTestFinished(() => guard.dispose())
    queries.setSafetyGate((...args) => guard.beforeExecute(...args))
    documents.update(id, { readOnlyLock: true })
    queries.setReadOnlyBlocked(id, [{
      category: 'dmlScoped', kind: 'INSERT', readOnlyAllowed: false, tempOnly: false, batchNumber: 1,
      startLine: 1, startColumn: 1, endLine: 1, endColumn: source.length + 1, summary: 'Blocked INSERT'
    }], 'Blocked INSERT')
    const blocked = queries.getSnapshot()[id].readOnlyBlocked
    expect(blocked).toBeDefined()
    expect(setModelMarkers.mock.calls.at(-1)?.[2]).toHaveLength(1)
    classifySafety.mockResolvedValueOnce({ ok: false, error: 'Preview unavailable' }).mockResolvedValueOnce({
      ok: true, value: { dialect: provider, readOnlySafe: true, verifiedCteRead: true, hasSyntaxErrors: false,
        statements: [{ category: 'readOnly', readOnlyAllowed: true, kind: big ? 'WITH ... SELECT' : 'SELECT',
          batchNumber: 1, startLine: 1, startColumn: 1 }] }
    })
    await run()
    expect(api.execute).not.toHaveBeenCalled()
    expect(queries.getSnapshot()[id].readOnlyBlocked).toBe(blocked)
    await run()
    expect(api.execute).toHaveBeenCalledOnce()
    expect(queries.getSnapshot()[id].readOnlyBlocked).toBe(blocked)
    expect(setModelMarkers.mock.calls.every(call => call[2].length === 1)).toBe(true)
    if (change === 'edit') model.edit('SELECT 1')
    else documents.update(id, { readOnlyLock: false })
    expect(queries.getSnapshot()[id].readOnlyBlocked).toBeUndefined()
    expect(setModelMarkers.mock.calls.at(-1)?.[2]).toEqual([])
  })

  it('preserves an exact session across consecutive approved previews without source annotations', async () => {
    const f = arrange()
    if (big) f.documents.update(f.id, { bigQueryMode: 'session' })
    f.api.execute.mockImplementation(async request => {
      const value = f.reply(request, big ? { bigQuerySession: { tempTables: [], tempTableCount: 0, transaction: 'none' } } : {})
      if (big) value.runProof = { ...value.runProof!, totalVerified: true }
      return { ok: true, value }
    })
    await f.run()
    expect(f.service.executionContext(f.id)?.request).toEqual({ session: 'reuse', contextEpoch: epoch, schema: false })
    await f.run()
    expect(f.api.execute).toHaveBeenCalledTimes(2)
    expect(f.api.execute.mock.calls[1][0]).toMatchObject({
      sql, connectionId: f.connection.id, sessionId: f.id, readOnly: true,
      runHints: { guarded: true, session: 'reuse', contextEpoch: epoch, schema: false }
    })
    expect(f.evidence()).toBeUndefined()
  })

  it('does not carry a preview session forward on a partial or inconsistent proof', async () => {
    for (const incomplete of [false, true]) {
      const f = arrange()
      if (big) f.documents.update(f.id, { bigQueryMode: 'session' })
      f.api.execute.mockImplementationOnce(async request => {
        const value = f.reply(request, big ? { bigQuerySession: { tempTables: [], tempTableCount: 0, transaction: 'none' } } : {})
        const extra = incomplete ? { runProof: { ...value.runProof!, end: request.sql.length - 1 } }
          : big ? { job: { ...value.job!, parentJobId: 'parent_job' } } : { totalBatches: 2 }
        return { ok: true, value: { ...value, ...extra } }
      })
      await f.run()
      expect(f.api.execute).toHaveBeenCalledOnce()
      expect(f.queries.getSnapshot()[f.id].summary?.status).toBe('completed')
      expect(f.service.executionContext(f.id)).toBeUndefined()
    }
  })

  it('does not offer execution while transaction state is unknown at count zero', async () => {
    const f = arrange()
    f.api.execute.mockImplementationOnce(async request => ({ ok: true, value: f.reply(request, { tranState: 'unknown', tranCount: 0 }) }))
    await f.queries.execute(f.id)
    expect(f.queries.canRunCte(f.id)).toBe(false)
    await f.run()
    expect(f.ask.mock.calls[0][0]).not.toHaveProperty('action')
    expect(f.api.execute).toHaveBeenCalledOnce()
  })

  it.each([false, true])('requires another verified bounded read even with prompts disabled (lock %s)', async readOnlyLock => {
    const f = arrange()
    f.documents.update(f.id, { readOnlyLock })
    const classifySafety = vi.fn()
    const guard = new SafetyGuardService({
      api: { classifySafety }, monaco: {} as never, documents: f.documents, queries: f.queries, events: f.events,
      connections: { get: () => f.connection }, safetyPrompts: { ask: vi.fn() },
      settings: { getSnapshot: () => ({ values: { ...defaultSettings,
        'queryExecution.safety.enabled': false, 'queryExecution.safety.allowDeclareInReadOnly': true } }) }
    })
    onTestFinished(() => guard.dispose())
    f.queries.setSafetyGate((...args) => guard.beforeExecute(...args))
    const read = {
      dialect: provider, readOnlySafe: true, hasSyntaxErrors: false,
      statements: [{ category: 'readOnly', readOnlyAllowed: true, kind: big ? 'WITH ... SELECT' : 'SELECT',
        batchNumber: 1, startLine: 1, startColumn: 1 }]
    }
    classifySafety.mockResolvedValueOnce({ ok: true, value: read })
    await f.run()
    expect(f.api.execute).not.toHaveBeenCalled()
    expect(f.estimate).not.toHaveBeenCalled()
    expect(classifySafety).toHaveBeenCalledExactlyOnceWith({
      sql, connectionId: f.connection.id, dialect: provider, startLine: 1, allowDeclareInReadOnly: false, ctePreviewRows: 7
    })
    classifySafety.mockResolvedValueOnce({ ok: true, value: { ...read, verifiedCteRead: true } })
    await f.run()
    expect(f.api.execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sql, readOnly: true, maxRows: 7 }))
  })

  it.each(['cancel', 'selected', 'unverified', 'bidi', 'target-bidi', 'wrong-target', 'no-gate', 'no-classifier', ...big ? ['no-estimate'] : []])('inspection has no side effects (%s)', async change => {
    const f = arrange(change)
    await f.run()
    expect(f.ask).toHaveBeenCalledOnce()
    if (change !== 'cancel') expect(f.ask.mock.calls[0][0]).not.toHaveProperty('action')
    for (const spy of [f.proof, f.safety, f.estimate, f.api.execute, f.history, f.results.begin]) expect(spy).not.toHaveBeenCalled()
  })

  it.each(['no-proof', 'blocked', 'swap-review', 'reconnect-proof', 'swap-safety', 'reconnect-safety', 'selection-review', 'settings-review', 'target-review', 'edit-proof', 'owner-proof',
    'retired-proof', 'replaced-proof', 'replaced-safety', 'revision-review', 'revision-safety',
    'selection-safety', 'settings-safety', 'edit-safety', 'target-safety', ...big ? ['parameters-review', 'parameters-estimate', 'region-estimate',
      'no-estimate', 'stale', 'denied', 'target-estimate', 'edit-estimate'] : []])('never dispatches after %s', async change => {
    const f = arrange(change)
    await f.run()
    expect(f.api.execute).not.toHaveBeenCalled()
    expect(f.history).not.toHaveBeenCalled()
    expect(f.changed.size).toBe(0)
    expect(f.results.begin).not.toHaveBeenCalled()
    expect(f.queries.getSnapshot()[f.id]?.running).toBeUndefined()
  })
})

describe('exact run evidence', () => {
  it('records a bounded typed observation, independently retires the grid and proves session continuity', async () => {
    const f = fixture()
    const changed = vi.fn()
    f.service.subscribe(changed)
    await f.queries.execute(f.id)
    const req = f.api.execute.mock.calls[0][0]
    expect(req.runHints).toEqual({ session: 'initial', schema: true })
    expect(f.evidence()).toEqual({
      queryId: req.queryId, provider: 'sqlserver', kind: 'select', span: { start: 0, end: select.length },
      grid: { entryKey: 'e1', generation: 1, resultId: 12 }, truncated: true, returnedRows: 12, retainedRows: 5,
      schema: [{ name: 'a', type: 'decimal(38,12)' }], completedAt: Date.parse('2026-10-08T21:48:01.123Z'), elapsedMs: 95
    })
    expect(f.queries.getSnapshot()[f.id].summary).not.toHaveProperty('runProof')
    expect(JSON.stringify(f.results.finish.mock.calls)).not.toContain(epoch)
    f.replace()
    expect(f.evidence()).not.toHaveProperty('grid')
    expect(f.service.current(f.id, req.queryId)).toBe(true)
    await f.queries.execute(f.id)
    expect(f.api.execute.mock.calls[1][0].runHints).toEqual({ session: 'reuse', contextEpoch: epoch, schema: true })
    expect(f.service.current(f.id, req.queryId)).toBe(false)
    f.release()
    expect(f.evidence()).not.toHaveProperty('grid')
    expect(f.evidence()?.elapsedMs).toBe(95)
    f.events.emit({ type: 'session.ended', tabId: f.id })
    expect(f.evidence()).toBeUndefined()
    expect(changed).toHaveBeenCalled()
  })

  it.each(['execute', 'parse', 'estimate'] as const)('retires evidence synchronously on %s of whitespace without changing the query snapshot', async command => {
    const f = fixture()
    const editor = new TestEditor()
    f.documents.bindEditor(editor.asEditor())
    await f.queries.execute(f.id)
    expect(f.evidence()?.grid).toBeDefined()
    const version = f.queries.executionVersion(f.id)
    editor.selection = { startLineNumber: 1, startColumn: 7, endLineNumber: 1, endColumn: 8,
      selectionStartLineNumber: 1, selectionStartColumn: 7, positionLineNumber: 1, positionColumn: 8 }
    const before = f.queries.getSnapshot()
    const changed = vi.fn(), published = vi.fn()
    f.service.subscribe(changed)
    f.queries.subscribe(published)
    f.api.parseQuery = vi.fn()
    f.api.estimatePlan = vi.fn()
    const pending = f.queries[command](f.id)
    expect(changed).toHaveBeenCalledExactlyOnceWith(f.id)
    expect(f.queries.executionVersion(f.id)).toBe(version + 1)
    expect(f.evidence()).toBeUndefined()
    await pending
    expect(published).toHaveBeenCalledOnce()
    expect(f.queries.getSnapshot()).toBe(before)
    expect(f.api.execute).toHaveBeenCalledOnce()
    expect(f.api.parseQuery).not.toHaveBeenCalled()
    expect(f.api.estimatePlan).not.toHaveBeenCalled()
    f.release()
    expect(changed).toHaveBeenCalledOnce()
    await f.queries[command](f.id)
    expect(changed).toHaveBeenCalledOnce()
    expect(published).toHaveBeenCalledTimes(2)
    expect(f.queries.getSnapshot()).toBe(before)
  })

  it.each(['parse', 'execute'] as const)('stops %s if an invalidation listener starts a newer execution', async command => {
    const f = fixture()
    await f.queries.execute(f.id)
    expect(f.evidence()?.grid).toBeDefined()
    let newer: Promise<void> | undefined
    f.service.subscribe(vi.fn().mockImplementationOnce(() => { newer = f.queries.execute(f.id) }))
    f.api.parseQuery = vi.fn()
    await f.queries[command](f.id)
    await newer
    expect(f.api.parseQuery).not.toHaveBeenCalled()
    expect(f.api.execute).toHaveBeenCalledTimes(2)
    expect(f.evidence()?.queryId).toBe(f.api.execute.mock.calls[1][0].queryId)
  })

  it('dispatches only the newer BigQuery run when a job key observer executes before reservation', async () => {
    const f = fixture(select, true)
    let newer: Promise<void> | undefined
    const stop = f.documents.subscribe(() => {
      if (!f.documents.get(f.id)?.jobKey) return
      stop()
      newer = f.queries.execute(f.id)
    })
    await f.queries.execute(f.id)
    expect(newer).toBeDefined()
    await newer
    expect(f.api.execute).toHaveBeenCalledOnce()
    expect(f.evidence()?.queryId).toBe(f.api.execute.mock.calls[0][0].queryId)
  })

  it('holds the original SQL through the safety gate but never labels an edited then undone model', async () => {
    const f = fixture()
    const gate = deferred<{ allowed: true }>()
    f.queries.setSafetyGate(() => gate.promise)
    const run = f.queries.execute(f.id)
    f.model.edit('SELECT 2')
    f.model.undo()
    gate.resolve({ allowed: true })
    await run
    expect(f.api.execute.mock.calls[0][0].sql).toBe(select)
    expect(f.api.execute.mock.calls[0][0].runHints).toBeUndefined()
    expect(f.evidence()).toBeUndefined()
  })

  it('checks exact boundaries at UTF-16 positions and rejects context omitted before the executed slice', async () => {
    for (const prefix of ["SELECT N'😀';  ", 'USE b; ', 'USE b\nGO\n', 'SET NOCOUNT ON; ', 'SELECT * INTO #t FROM t; ', 'SELECT 1; -- ']) {
      const f = fixture(prefix + select + '; SELECT 3')
      const lines = prefix.split('\n'), column = lines.at(-1)!.length + 1
      await f.queries.execute(f.id, undefined, undefined, { sql: select, startLine: lines.length, startColumn: column,
        lineMap: [{ effectiveStartLine: 1, sourceStartLine: lines.length, sourceStartColumn: column, lineCount: 1 }] })
      expect(f.evidence()?.span, prefix).toEqual(prefix.startsWith("SELECT N'") ? { start: prefix.length, end: prefix.length + select.length } : undefined)
    }
  })

  it.each([false, true])('requires an actual delimiter after a selection (BigQuery %s)', async big => {
    for (const marker of ['--', ...big ? ['#'] : []]) {
      const sql = select + ' ' + marker
      const f = fixture(sql + ' ; note\nUNION ALL SELECT 2', big)
      await f.queries.execute(f.id, undefined, undefined, { sql, startLine: 1, startColumn: 1 })
      expect(f.api.execute.mock.calls[0][0].sql).toBe(sql)
      expect(f.api.execute.mock.calls[0][0].runHints).toBeUndefined()
      expect(f.evidence()).toBeUndefined()
    }
    for (const sql of [select, select + ' ;']) {
      const f = fixture(select + ' ; SELECT 2', big)
      await f.queries.execute(f.id, undefined, undefined, { sql, startLine: 1, startColumn: 1 })
      expect(f.api.execute.mock.calls[0][0].runHints).toBeDefined()
    }
  })

  it.each([false, true])('matches only a proved adjacent terminator without extending the run span (BigQuery %s)', async big => {
    const prefix = 'SELECT 0; ', start = prefix.length, end = start + select.length
    for (const [gap, include, accepted] of [
      [';', false, true], [' \r\n;', false, true], [' ;', true, true], [';', true, true],
      [' + 2;', true, false], [' /* comment */;', true, false], [';;', true, false]
    ] as const) {
      const source = prefix + select + gap + ' SELECT 2;'
      const f = fixture(source, big)
      f.api.execute.mockImplementationOnce(async request => {
        const value = f.reply(request)
        return { ok: true, value: { ...value, runProof: { ...value.runProof!, end: select.length } } }
      })
      await f.queries.execute(f.id, undefined, undefined, {
        sql: select + (include ? gap : ''), startLine: 1, startColumn: start + 1
      })
      const run = f.evidence()!
      expect(run.span).toEqual({ start, end })
      const facts = { version: 1, ...queryHintGraphSchema(source).parse({
        provider: run.provider, isIncomplete: false, reasons: [], edges: [],
        items: [
          { kind: 'scope', id: 0, span: { start, end: end + gap.length }, returnsRows: true },
          { kind: 'output', id: 1, ordinal: 1, scope: 0, span: { start: start + 7, end: start + 8 },
            name: { value: 'a', evidence: 'syntax' } }
        ]
      }) }
      const observed = runOverlay(facts, run)?.get(1)
      if (accepted) expect(observed?.type).toMatchObject({ evidence: 'observed', value: { base: big ? 'INT64' : 'decimal' } })
      else expect(observed).toBeUndefined()
    }
  })

  it('keeps provider-reported DML separate from results even when a trigger returns rows', async () => {
    const f = fixture('DELETE FROM t')
    for (const recordsAffected of [-1, 0, 11]) {
      f.api.execute.mockImplementationOnce(async request => ({ ok: true, value: f.reply(request, {
        recordsAffected, runProof: { queryId: request.queryId, contextEpoch: epoch, session: request.runHints!.session,
          kind: 'dml', start: 0, end: request.sql.length }
      }) }))
      await f.queries.execute(f.id)
      expect(f.evidence()?.kind).toBe('dml')
      expect(f.evidence()?.affectedRows).toBe(recordsAffected < 0 ? undefined : recordsAffected)
      expect(f.evidence()?.grid).toBeUndefined()
      expect(f.evidence()?.schema).toBeUndefined()
    }
  })

  it('rechecks handles across reveal and jobs after the asynchronous action without ever executing SQL again', async () => {
    const f = fixture(select, true)
    await f.queries.execute(f.id)
    const queryId = f.evidence()!.queryId
    expect(await f.service.openGrid(f.id, crypto.randomUUID())).toBe(false)
    expect(await f.service.openGrid(f.id, queryId, () => false)).toBe(false)
    expect(await f.service.openJob(f.id, queryId, () => false)).toBe(false)
    expect(f.openJob).not.toHaveBeenCalled()
    expect(f.revealGrid).not.toHaveBeenCalled()
    expect(await f.service.openGrid(f.id, queryId)).toBe(true)
    expect(f.revealGrid).toHaveBeenCalledWith(f.id, 'e1', expect.any(Function))
    f.revealGrid.mockImplementationOnce(() => { f.replace(); return true })
    expect(await f.service.openGrid(f.id, queryId)).toBe(false)
    expect(await f.service.openJob(f.id, queryId)).toBe(true)
    f.openJob.mockImplementationOnce(async () => { f.model.edit('SELECT 2'); return true })
    expect(await f.service.openJob(f.id, queryId)).toBe(false)
    expect(f.api.execute).toHaveBeenCalledOnce()
  })

  it('keeps BigQuery job and windowed counts independent from output disposal and from cost approval', async () => {
    const f = fixture(select, true)
    const gate = vi.fn(async () => true)
    f.queries.setCostGate(gate)
    f.api.execute.mockImplementationOnce(async request => {
      const result = f.reply(request, {
        resultSets: [{ ...set, residence: 'remote', rowsTotal: 100, rowsStored: 0, rowsRead: 100, rowsAvailable: 100, truncated: undefined }]
      })
      return { ok: true, value: { ...result, runProof: { ...result.runProof!, totalVerified: true } } }
    })
    await f.queries.execute(f.id)
    expect(gate).toHaveBeenCalledOnce()
    expect(f.api.execute).toHaveBeenCalledOnce()
    expect(f.api.execute.mock.calls[0][0].runHints).toEqual({ session: 'fresh', schema: true })
    expect(f.evidence()).toMatchObject({ job: { project: 'varia-alpha', location: 'US', jobId: 'job_1', statement: 'SELECT' },
      remoteRows: 100, schema: [{ name: 'a', type: 'INT64' }] })
    expect(f.evidence()?.returnedRows).toBeUndefined()
    expect(f.evidence()?.retainedRows).toBeUndefined()
    f.release()
    expect(f.evidence()?.job?.jobId).toBe('job_1')
    f.connection.generation++
    f.publish()
    expect(f.evidence()).toBeUndefined()
  })

  it.each(['memory', 'remote'] as const)('keeps BigQuery column loss separate from row and cell limits in %s results', async residence => {
    const f = fixture(select, true)
    f.options.schema = false
    f.api.execute.mockImplementationOnce(async request => {
      const result = f.reply(request, { resultSets: [{ ...set, residence, truncated: undefined,
        rowsTotal: 5, rowsRead: 5, rowsStored: residence === 'remote' ? 0 : 5 }] })
      return { ok: true, value: { ...result, runProof: { ...result.runProof!, columnsTruncated: true, totalVerified: true } } }
    })
    await f.queries.execute(f.id)
    const run = f.evidence()!
    expect(run).toMatchObject({ columnsTruncated: true, truncated: true, grid: { resultId: set.resultId }, remoteRows: 5 })
    expect(run.returnedRows).toBe(residence === 'memory' ? 5 : undefined)
    expect(run.cellsTruncated).toBeUndefined()
    expect(run.schema).toBeUndefined()
    f.options.includeTruncated = false
    expect(await f.service.openGrid(f.id, run.queryId)).toBe(false)
    expect(f.revealGrid).not.toHaveBeenCalled()
    expect(await f.service.openJob(f.id, run.queryId)).toBe(true)
    f.options.includeTruncated = true
    expect(await f.service.openGrid(f.id, run.queryId)).toBe(true)
    f.options.includeTruncated = false
    expect(f.revealGrid.mock.calls[0][2]()).toBe(false)
    f.release()
    expect(f.evidence()).toMatchObject({ columnsTruncated: true, truncated: true, remoteRows: 5 })
    expect(f.evidence()?.grid).toBeUndefined()
  })

  it('does not attach the column limit to a different result', async () => {
    const f = fixture(select, true)
    f.api.execute.mockImplementationOnce(async request => {
      const result = f.reply(request)
      result.runProof = { ...result.runProof!, schema: undefined, columnsTruncated: true, resultId: set.resultId + 1 }
      return { ok: true, value: result }
    })
    await f.queries.execute(f.id)
    expect(f.evidence()).toMatchObject({ truncated: false, elapsedMs: 95 })
    expect(f.evidence()?.columnsTruncated).toBeUndefined()
    expect(f.evidence()?.grid).toBeUndefined()
  })

  it('does not attribute shortened cell values to omitted columns', async () => {
    const f = fixture(select, true)
    f.api.execute.mockImplementationOnce(async request => ({ ok: true,
      value: f.reply(request, { resultSets: [{ ...set, rowsRead: 5, truncated: undefined, truncatedCells: 1 }] }) }))
    await f.queries.execute(f.id)
    expect(f.evidence()).toMatchObject({ truncated: true, cellsTruncated: true, returnedRows: 5, schema: [{ type: 'INT64' }] })
    expect(f.evidence()?.columnsTruncated).toBeUndefined()
  })

  it('never confuses a truncated BigQuery count or an unverified first page with rows actually read', async () => {
    for (const residence of ['memory', 'remote'] as const) {
      const f = fixture(select, true)
      for (const known of [true, false]) {
        f.api.execute.mockImplementationOnce(async request => {
          const total = known ? 100 : 5
          const result = f.reply(request, {
            resultSets: [{ ...set, residence, rowsTotal: total, rowsRead: total, rowsStored: residence === 'memory' ? 5 : 0 }]
          })
          if (known) result.runProof = { ...result.runProof!, totalVerified: true }
          return { ok: true, value: result }
        })
        await f.queries.execute(f.id)
        expect(f.evidence()?.returnedRows).toBeUndefined()
        expect(f.evidence()?.remoteRows).toBe(known ? 100 : undefined)
        expect(f.evidence()?.retainedRows).toBe(residence === 'memory' ? 5 : undefined)
        expect(f.evidence()?.grid?.resultId).toBe(set.resultId)
      }
    }
  })

  it('requires a matching target, backend binding revision and region even when the handle stays live', async () => {
    const target = fixture()
    target.documents.update(target.id, { targetId: crypto.randomUUID() })
    expect(target.service.executionContext(target.id)).toBeUndefined()
    await target.queries.execute(target.id)
    expect(target.api.execute.mock.calls[0][0].runHints).toBeUndefined()
    expect(target.evidence()).toBeUndefined()
    for (const kind of ['binding', 'region']) {
      const f = fixture(select, kind === 'region')
      await f.queries.execute(f.id)
      expect(f.evidence()?.elapsedMs).toBe(95)
      if (kind === 'binding') Object.assign(f.connection, { bindingRevision: 2 })
      else Object.assign(f.connection.options, { location: 'EU' })
      f.publish()
      expect(f.evidence()).toBeUndefined()
    }
    const mismatch = fixture(select, true)
    Object.assign(mismatch.connection.options, { location: 'EU' })
    await mismatch.queries.execute(mismatch.id)
    expect(mismatch.evidence()).toBeUndefined()
  })

  it('rejects contradictions in a purported fresh top-level GoogleSQL job', async () => {
    for (const job of [{ session: true }, { parentJobId: 'parent_1' }, { useLegacySql: true }]) {
      const f = fixture(select, true)
      f.api.execute.mockImplementationOnce(async request => {
        const value = f.reply(request)
        return { ok: true, value: { ...value, job: { ...value.job!, ...job } } }
      })
      await f.queries.execute(f.id)
      expect(f.evidence()).toBeUndefined()
      expect(f.queries.getSnapshot()[f.id].summary?.status).toBe('completed')
    }
  })

  it('rejects incomplete or extra results, unsuccessful executions and late responses after Stop', async () => {
    for (const patch of [{ resultSets: [{ ...set, incomplete: true }] }, { resultSets: [set, set] }, { status: 'cancelled' as const }]) {
      const f = fixture()
      f.api.execute.mockImplementationOnce(async request => ({ ok: true, value: f.reply(request, patch) }))
      await f.queries.execute(f.id)
      if ('status' in patch) expect(f.evidence()).toBeUndefined()
      else {
        expect(f.evidence()?.grid).toBeUndefined()
        expect(f.evidence()?.schema).toBeUndefined()
      }
    }
    const f = fixture()
    const later = deferred<void>()
    f.api.execute.mockImplementationOnce(async request => { await later.promise; return { ok: true, value: f.reply(request) } })
    const run = f.queries.execute(f.id)
    await f.queries.cancel(f.id)
    later.resolve()
    await run
    expect(f.evidence()).toBeUndefined()
  })

  it('drops only the observed schema when its controls are turned off and never restores discarded fields', async () => {
    const f = fixture()
    await f.queries.execute(f.id)
    expect(f.evidence()?.schema).toHaveLength(1)
    f.options.schema = false
    f.service.optionsChanged(f.id)
    expect(f.evidence()?.schema).toBeUndefined()
    expect(f.evidence()?.grid?.entryKey).toBe('e1')
    f.options.schema = true
    f.publish()
    expect(f.evidence()?.schema).toBeUndefined()
    expect(f.evidence()?.elapsedMs).toBe(95)
    await f.queries.execute(f.id)
    expect(f.evidence()?.schema).toHaveLength(1)
  })

  it('drops a parked observation immediately when an already dirty model changes', async () => {
    const f = fixture('SELECT 0')
    f.model.edit(select)
    await f.queries.execute(f.id)
    expect(f.evidence()?.grid).toBeDefined()
    const changed = vi.fn()
    f.service.subscribe(changed)
    f.model.edit('SELECT 2')
    expect(changed).toHaveBeenCalledExactlyOnceWith(f.id)
    f.model.undo()
    f.release()
    expect(changed).toHaveBeenCalledTimes(1)
    expect(f.evidence()).toBeUndefined()
  })

  it.each(['schema', 'grid', 'historyId'] as const)('returns released %s bytes to the cache without evicting the run', async facet => {
    const limit = 2048, budget = new HintCacheBudget(limit)
    const f = fixture(select, false, budget)
    if (facet === 'historyId') {
      f.options.history = true
      f.queries.onQueryRecorded = (_record, receipt) => receipt?.(crypto.randomUUID())
    }
    await f.queries.execute(f.id)
    const prior = f.evidence()!
    expect(prior[facet]).toBeDefined()
    if (facet === 'grid') f.release()
    else if (facet === 'historyId') f.service.releaseHistory(prior.historyId)
    else { f.options.schema = false; f.service.optionsChanged(f.id) }
    const remaining = f.evidence()!
    expect(remaining[facet]).toBeUndefined()
    const other = { pad: '' }
    other.pad = ' '.repeat(limit - new TextEncoder().encode(JSON.stringify(remaining) + JSON.stringify(other)).length)
    expect(budget.retain(other, other, vi.fn())).toBe(true)
    expect(f.evidence()?.queryId).toBe(prior.queryId)
  })

  it.each(['schema', 'history'] as const)('keeps a synchronous %s revocation when charging a late history receipt', async change => {
    const limit = 1024, budget = new HintCacheBudget(limit)
    const f = fixture(select, false, budget)
    f.options.history = true
    const record = vi.fn<NonNullable<QueryService['onQueryRecorded']>>()
    f.queries.onQueryRecorded = record
    await f.queries.execute(f.id)
    const receipt = record.mock.calls[0][1]!, id = crypto.randomUUID()
    const size = (value: object) => new TextEncoder().encode(JSON.stringify(value)).length
    const pad = (bytes: number) => ({ pad: ' '.repeat(bytes - size({ pad: '' })) })
    const revoke = vi.fn(() => {
      f.options[change] = false
      f.publish()
      f.options[change] = true
      f.publish()
    })
    expect(budget.retain({}, pad(limit - size(f.evidence()!)), revoke)).toBe(true)
    receipt(id)
    expect(revoke).toHaveBeenCalledOnce()
    const value = f.evidence()!
    expect(value.historyId).toBe(change === 'history' ? undefined : id)
    expect(!!value.schema).toBe(change !== 'schema')
    expect(value.grid).toBeDefined()
    expect(budget.retain({}, pad(limit - size(value)), vi.fn())).toBe(true)
    expect(f.evidence()).toBe(value)
  })

  it('keeps a valid result when its optional receipt would exceed the entire cache', async () => {
    const f = fixture(select, false, new HintCacheBudget(340))
    f.options.history = true
    f.queries.onQueryRecorded = (_input, receipt) => receipt?.(crypto.randomUUID())
    await f.queries.execute(f.id)
    expect(f.evidence()?.grid).toBeDefined()
    expect(f.evidence()?.historyId).toBeUndefined()
  })

  it.each(['estimate', 'whole run'])('does not let a superseded %s evict the query started by an eviction listener', async kind => {
    const budget = new HintCacheBudget(512)
    const f = fixture(select, false, budget)
    f.options.history = f.options.historyBatch = f.options.estimated = true
    let newer: Promise<void> | undefined
    expect(budget.retain({}, { pad: ' '.repeat(500) }, () => { newer = f.queries.execute(f.id) })).toBe(true)
    if (kind === 'estimate') {
      f.api.estimatePlan = async req => ({ ok: true, value: {
        database: 'master', plans: [{ xml: '<plan/>', batchNumber: 1, iteration: 1 }],
        scope: { requestId: req.requestId, start: 0, end: req.sql.length, wholeRun: false }
      } })
      await f.queries.estimate(f.id)
    } else {
      f.api.execute.mockImplementationOnce(async req => ({ ok: true, value: f.reply(req, { runProof: undefined }) }))
      await f.queries.execute(f.id)
    }
    expect(newer).toBeDefined()
    await newer
    expect(f.evidence()?.queryId).toBe(f.api.execute.mock.calls.at(-1)![0].queryId)
  })

  it.each(['rerun', 'schema', 'grid'])('honors a synchronous %s change during shared-cache eviction', async change => {
    const budget = new HintCacheBudget(570)
    const first = fixture(select, false, budget), second = fixture(select, false, budget)
    await first.queries.execute(first.id)
    let newer: Promise<void> | undefined
    first.service.subscribe(() => {
      if (change === 'rerun') newer = second.queries.execute(second.id)
      else if (change === 'grid') second.release()
      else {
        second.options.schema = false
        second.publish()
        second.options.schema = true
        second.publish()
      }
    })
    await second.queries.execute(second.id)
    await newer
    expect(first.evidence()).toBeUndefined()
    expect(second.api.execute).toHaveBeenCalledTimes(change === 'rerun' ? 2 : 1)
    const changed = vi.fn()
    second.service.subscribe(changed)
    const evidence = second.evidence()
    expect(evidence?.queryId).toBe(second.api.execute.mock.calls.at(-1)![0].queryId)
    if (change !== 'rerun') expect(evidence).not.toHaveProperty(change)
    expect(changed).not.toHaveBeenCalled()
  })

  it('keeps settings opt-in and drops the least recently used model on eviction', async () => {
    const budget = new HintCacheBudget(570)
    const first = fixture(select, false, budget), second = fixture(select, false, budget)
    first.options.schema = false
    await first.queries.execute(first.id)
    expect(first.evidence()?.kind).toBe('select')
    expect(first.evidence()?.schema).toBeUndefined()
    await second.queries.execute(second.id)
    expect(second.evidence()?.kind).toBe('select')
    expect(first.evidence()).toBeUndefined()
    second.options.enabled = false
    second.publish()
    await second.queries.execute(second.id)
    expect(second.api.execute.mock.calls.at(-1)![0].runHints).toBeUndefined()
    expect(second.evidence()).toBeUndefined()
  })

  it('discards gated and in-flight captures on cancellation, edits, target changes or synthetic line maps', async () => {
    const rejected = fixture()
    rejected.queries.setSafetyGate(async () => ({ allowed: false }))
    await rejected.queries.execute(rejected.id)
    expect(rejected.api.execute).not.toHaveBeenCalled()
    expect(rejected.evidence()).toBeUndefined()
    for (const mode of ['edit', 'generation', 'map']) {
      const f = fixture()
      f.api.execute.mockImplementationOnce(async request => {
        if (mode === 'edit') f.model.edit('SELECT 2')
        if (mode === 'generation') f.connection.generation++
        return { ok: true, value: f.reply(request) }
      })
      await f.queries.execute(f.id, undefined, undefined, mode === 'map'
        ? { sql: select, startLine: 1, startColumn: 1, lineMap: [{ effectiveStartLine: 1, sourceStartLine: 2, lineCount: 1 }] }
        : undefined)
      expect(f.evidence(), mode).toBeUndefined()
      expect(f.api.execute.mock.calls[0][0].sql).toBe(select)
    }
  })

  it('strips mistyped and unsolicited proof fields before IPC without rejecting normal output', async () => {
    const f = fixture()
    await f.queries.execute(f.id)
    const req = f.api.execute.mock.calls[0][0]
    expect(validateRequest('query.execute', req)).toMatchObject({ runHints: { schema: true, session: 'initial' } })
    expect(() => validateRequest('query.execute', { ...req, runHints: { schema: true, session: 'reuse' } })).toThrow()
    const result = f.reply(req)
    expect(validateResult('query.execute', result, req)).toEqual(result)
    expect(validateResult('query.execute', { ...result, runProof: {
      ...result.runProof, schema: undefined, columnsTruncated: true
    } }, req)).not.toHaveProperty('runProof')
    for (const patch of [{ queryId: crypto.randomUUID() }, { session: 'reuse' }, { end: 1000 }, { sql: select },
      { schema: [{ ordinal: 2 }] }, { schema: [{ ordinal: 1, type: 'decimal(2,6)' }] }, { schema: [{ ordinal: 1, type: '<img>' }] }, { schema: [{ ordinal: 1, name: 'a\nb' }] },
      { jobVerified: true }, { totalVerified: true }, { schema: [{ ordinal: 1, type: 'INT64' }] }, { schema: Array(257).fill({ ordinal: 1 }) }]) {
      const validated = validateResult('query.execute', { ...result, runProof: { ...result.runProof, ...patch } }, req)
      expect(validated).not.toHaveProperty('runProof')
      expect(validated).toHaveProperty('resultSets')
    }
    expect(validateResult('query.execute', result, { ...req, runHints: undefined })).not.toHaveProperty('runProof')
    const big = fixture(select, true)
    await big.queries.execute(big.id)
    const request = big.api.execute.mock.calls[0][0]
    const response = big.reply(request)
    expect(validateResult('query.execute', response, request)).toEqual(response)
    const clipped = { ...response.runProof, schema: undefined, jobVerified: undefined, columnsTruncated: true }
    expect(validateResult('query.execute', { ...response, runProof: clipped }, request)).toHaveProperty('runProof.columnsTruncated', true)
    for (const invalid of [{ columnsTruncated: false }, { schema: response.runProof!.schema }, { resultId: undefined }, { kind: 'dml' }]) {
      const checked = validateResult('query.execute', { ...response, runProof: { ...clipped, ...invalid } }, request)
      expect(checked).not.toHaveProperty('runProof')
      expect(checked).toHaveProperty('resultSets', response.resultSets)
    }
    expect(validateResult('query.execute', { ...response, runProof: {
      ...response.runProof, resultId: undefined, schema: undefined, totalVerified: true
    } }, request)).not.toHaveProperty('runProof')
    expect(validateResult('query.execute', { ...response, runProof: {
      ...response.runProof, schema: [{ ordinal: 1, type: 'varchar(50)' }]
    } }, request)).not.toHaveProperty('runProof')
  })
})
