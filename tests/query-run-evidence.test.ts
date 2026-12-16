import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { QueryOptions, QueryResult, ResultDescriptor } from '../src/shared/contracts'
import { validateRequest, validateResult } from '../src/main/validation'
import { RetainedPlansService } from '../src/renderer/src/plans/RetainedPlansService'
import { reviewCte } from '../src/renderer/src/editor/query-hint-cte'
import { SafetyGuardService } from '../src/renderer/src/services/safety-guard'
import { defaultSettings } from '../src/shared/settings/catalog'
import { HintCacheBudget } from '../src/renderer/src/languages/HintCacheBudget'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import type { ResultSetEntry } from '../src/renderer/src/results/ResultsService'
import { QueryRunEvidenceService } from '../src/renderer/src/services/query-run-evidence'
import { QueryService, type QueryApi } from '../src/renderer/src/services/queries'
import { deferred, documentFixture } from './fixtures/documents'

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
  const extra: ResultSetEntry[] = []
  const results = {
    begin: vi.fn((_tabId: string, queryId: string) => { query = queryId }), finish: vi.fn(), subscribe,
    getSnapshot: () => ({ [id]: { queryId: query, sets: [entry, ...extra] } }),
    currentEntry: (_id: string, key: string) => [entry, ...extra].find(item => item.key === key)
  }
  const options = { enabled: true, schema: true, history: false, historyBatch: false, actual: false, estimated: false }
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
  const openJobPlan = vi.fn(async (_job: unknown, _statement: string, current: () => boolean) => current())
  const params = { revision: 1 }
  const service = new QueryRunEvidenceService({
    parameterRevision: () => params.revision,
    documents, events, queries,
    connections: { get: () => connection, isLive: () => true, subscribe, bindingRevision: () => 1 },
    results: results as never, settings: { get: (() => 'fresh') as never, subscribe },
    hintOptions: () => options, hintBudget, revealGrid, openJob, openJobPlan, retainedPlans, revealHistory, revealPlan
  })
  const evidence = () => service.evidence(id, model(id).asModel())
  onTestFinished(() => { service.dispose(); queries.dispose(); retainedPlans.dispose(); documents.dispose() })
  return { id, documents, retainedPlans, revealHistory, revealPlan, revealGrid, openJob, openJobPlan, events, queries, api, service, options, publish, evidence, results, reply, connection, params, model: model(id),
    add: (descriptor: ResultDescriptor, key = 'e2') => extra.push({ ...entry, key, descriptor,
      handle: { ...handle } as unknown as ResultSetEntry['handle'] }),
    update: (descriptor: ResultDescriptor) => { entry = { ...entry, descriptor }; publish() },
    release: () => { released = true; publish() },
    replace: () => { entry = { ...entry, handle: { ...handle } as unknown as ResultSetEntry['handle'] }; publish() } }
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
    f.service.releaseHistory(id)
    stored(id)
    expect(await f.service.openHistory(f.id, q, () => true)).toBe(false)
    expect(f.evidence()?.elapsedMs).toBe(95)
    expect(f.api.execute).toHaveBeenCalledTimes(2)
  })

  it('keeps whole-run history opt-in and separate from unsupported statement timings', async () => {
    for (const enabled of [false, true]) {
      const f = fixture('SELECT 1; SELECT 2')
      const id = crypto.randomUUID()
      f.options.history = true
      f.options.historyBatch = enabled
      f.queries.onQueryRecorded = (_record, receipt) => receipt?.(id)
      f.api.execute.mockImplementationOnce(async req => ({ ok: true, value: f.reply(req, { runProof: undefined }) }))
      await f.queries.execute(f.id)
      if (!enabled) expect(f.evidence()).toBeUndefined()
      else {
        expect(f.evidence()).toMatchObject({ historyId: id, kind: 'run' })
        expect(f.evidence()?.elapsedMs).toBeUndefined()
        f.options.historyBatch = false
        expect(await f.service.openHistory(f.id, f.evidence()!.queryId, () => true)).toBe(false)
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

  it.each(['GO', 'preamble'])('keeps plans and history for a whole run without attaching plan rows to SELECTs, %s', async mode => {
    const declare = 'SET NOCOUNT ON;'
    const mapped = mode === 'preamble', batches = mapped ? 1 : 2
    const sql = mapped ? declare + '   ' + select : select + '\nGO\n' + select
    const budget = new HintCacheBudget(2048), f = fixture(sql, false, budget)
    const historyId = crypto.randomUUID()
    f.documents.update(f.id, { includeActualPlan: true })
    f.options.actual = f.options.history = f.options.historyBatch = true
    f.queries.onQueryRecorded = (_, receipt) => receipt?.(historyId)
    f.api.execute.mockImplementationOnce(async req => {
      const value = f.reply(req, {
        completedBatches: batches, totalBatches: batches,
        runProof: { queryId: req.queryId, session: 'initial', contextEpoch: epoch, kind: 'batch', start: 0, end: req.sql.length, batches },
        planSets: [{ ...set, kind: 'executionPlan', resultId: 25, rowsRead: 1, rowsStored: 1, rowsAvailable: 1,
          batchNumber: batches, truncated: undefined, columns: [{ ...set.columns[0], role: 'plan' }] }]
      })
      await f.retainedPlans.capture({
        executionId: req.queryId, tabId: f.id, name: 'query', connectionId: f.connection.id, database: 'master',
        sql: req.sql, sqlScope: 'document', startLine: 1, startedAt: 1, includeActualPlan: true, includeLivePlan: false
      }, { status: 'completed', endedAt: 2, spid: 42, database: 'master', completedAt: value.completedAt }, [{
        key: '1:25:0', label: 'Actual', captureType: 'actual', generation: 1, resultId: 25, row: 0,
        batchNumber: batches, iteration: 1, read: async () => ({ text: '<secret/>' })
      }])
      return { ok: true, value }
    })
    const startColumn = declare.length + 4
    await f.queries.execute(f.id, undefined, undefined, mapped ? {
      sql: declare + '\n' + select, startLine: 1, startColumn, lineMap: [
        { effectiveStartLine: 1, sourceStartLine: 1, lineCount: 1 },
        { effectiveStartLine: 2, sourceStartLine: 1, sourceStartColumn: startColumn, lineCount: 1 }
      ]
    } : undefined)
    const run = f.evidence()!, id = f.retainedPlans.getSnapshot().entries[0].id
    expect(run).toMatchObject({ kind: 'batch', historyId, elapsedMs: 95, span: { start: 0, end: sql.length },
      plans: [{ id, kind: 'actual', batch: batches, wholeRun: true }] })
    expect(run.parts).toBeUndefined()
    expect(run.returnedRows).toBeUndefined()
    expect(await f.service.openGrid(f.id, run.queryId, undefined, 0)).toBe(false)
    expect(f.service.openPlan(f.id, run.queryId, id, () => true)).toBe(true)
    f.retainedPlans.remove(id)
    expect(f.service.openPlan(f.id, run.queryId, id, () => true)).toBe(false)
    const bytes = new TextEncoder().encode(JSON.stringify(f.evidence())).length
    expect(budget.retain({}, { v: 'x'.repeat(2048 - bytes - 8) }, () => {})).toBe(true)
    expect(await f.service.openHistory(f.id, run.queryId, () => true)).toBe(true)
    budget.retain({}, { v: 'x'.repeat(2000) }, () => {})
    expect(f.evidence()).toBeUndefined()
    expect(await f.service.openHistory(f.id, run.queryId, () => true)).toBe(false)
  })

  it('does not request run facts just to present SQL Server estimates or inactive actual captures', async () => {
    const f = fixture()
    f.options.enabled = false
    f.options.actual = f.options.estimated = true
    await f.queries.execute(f.id)
    expect(f.api.execute.mock.calls[0][0].runHints).toBeUndefined()
    expect(f.evidence()).toBeUndefined()
  })

  it('rejects estimated plan anchors inside a UTF-16 surrogate or line separator', async () => {
    for (const prefix of ['-- 😀', '-- line\r\n']) {
      const f = fixture(prefix + '\n' + select)
      f.options.estimated = true
      f.api.estimatePlan = async req => ({ ok: true, value: { database: 'master',
        plans: [{ xml: '<secret/>', batchNumber: 1, iteration: 1 }],
        scope: { requestId: req.requestId, start: prefix.length - 1, end: req.sql.length, wholeRun: false } } })
      await f.queries.estimate(f.id)
      expect(f.evidence()).toBeUndefined()
    }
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
})

describe('guarded statement dispatch', () => {
  it.each(['verified', 'missing', 'changed'])('uses one exact wire for approval and execution (%s)', async state => {
    const sql = 'SELECT ? AS a'
    const f = fixture(sql, true)
    const session = f.service.executionContext(f.id)!
    const lens = { kind: 'select' as const, current: session.current, request: session.request }
    const parameters = [{ type: 'STRING' as const, value: 'internal-only' }]
    const proof = { revision: 1, origin: { line: 1, column: 1 }, slots: [{ start: 7, end: 8, ordinal: 0, type: 'STRING' as const, array: false }] }
    const build = vi.fn(() => ({ ok: true as const, parameters, signature: JSON.stringify(parameters),
      proof: state === 'missing' ? undefined : proof }))
    f.queries.bigQueryParametersForSql = build
    f.queries.setSafetyGate(async () => ({ allowed: true }))
    f.queries.setCostGate(async () => true)
    let approved: unknown, observedBytes: number | undefined
    const cached = vi.fn(() => 1234)
    f.queries.estimateOf = cached
    f.api.execute.mockImplementationOnce(async request => {
      observedBytes = f.queries.getSnapshot()[f.id]?.running?.estimateBytes
      return { ok: true, value: f.reply(request) }
    })
    f.queries.statementEstimate = async (...args) => {
      approved = args[8]?.parameters
      if (state === 'changed') f.params.revision++
      return { epoch: 'a'.repeat(32), bytes: 5678, current: () => true }
    }
    await f.queries.execute(f.id, undefined, undefined, { sql, startLine: 1, startColumn: 1, lens })
    expect(build).toHaveBeenCalledExactlyOnceWith(f.id, sql, { startLine: 1, startColumn: 1 }, true)
    expect(f.api.execute).toHaveBeenCalledTimes(state === 'verified' ? 1 : 0)
    if (state === 'verified') {
      expect(approved).toBe(parameters)
      expect(observedBytes).toBe(5678)
      expect(cached).not.toHaveBeenCalled()
      expect(f.api.execute.mock.calls[0][0].parameters).toBe(approved)
      expect(f.evidence()?.job?.jobId).toBe('job_1')
      expect(JSON.stringify(f.evidence())).not.toContain('internal-only')
      f.params.revision++
      expect(f.evidence()).toBeUndefined()
    }
  })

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
    const tools = {
      api: { classifySafety: vi.fn(async () => {
        next('proof')
        return { ok: true, value: {
          dialect: provider, verifiedCteRead: change !== 'no-proof', readOnlySafe: true, hasSyntaxErrors: false,
          statements: [{ category: 'readOnly', readOnlyAllowed: true, kind: big ? 'WITH ... SELECT' : 'SELECT', batchNumber: 1,
            startLine: 1, startColumn: 1 }]
        } }
      }) },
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
    const args = [owner, tools, { ask }, f.service, id, provider, editor, f.model.asModel(),
      { ...anchor, verifiedDependencies: change !== 'unverified' }, () => current] as unknown as Parameters<typeof reviewCte>
    return { ...f, run: () => reviewCte(...args), proof: tools.api.classifySafety, safety, history, show, ask, estimate, dispose, changed }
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
    if (big) expect(f.estimate).toHaveBeenCalledWith(f.id, sql, 'select', true, false, expect.any(AbortSignal), expect.any(Function), undefined, { generated: true })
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

  it('keeps a stricter grid row limit without changing the reviewed SQL', async () => {
    const f = arrange('', 3)
    await f.run()
    expect(f.api.execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sql, maxRows: 3 }))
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

  it.each(['cancel', 'selected', 'unverified', 'bidi', 'target-bidi', 'no-gate', ...big ? ['no-estimate'] : []])('inspection has no side effects (%s)', async change => {
    const f = arrange(change)
    await f.run()
    expect(f.ask).toHaveBeenCalledOnce()
    if (change !== 'cancel') expect(f.ask.mock.calls[0][0]).not.toHaveProperty('action')
    for (const spy of [f.proof, f.safety, f.estimate, f.api.execute, f.history, f.results.begin]) expect(spy).not.toHaveBeenCalled()
  })

  it.each(['no-proof', 'blocked', 'swap-review', 'reconnect-proof', 'swap-safety', 'reconnect-safety', 'selection-review', 'settings-review', 'target-review', 'edit-proof', 'owner-proof',
    'selection-safety', 'settings-safety', 'edit-safety', 'target-safety', ...big ? ['parameters-review', 'parameters-estimate',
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
  const other = { ...set, resultId: 15, index: 1, rowsRead: 14, rowsStored: 14, truncated: undefined }
  const pair = select + '; ' + select + ';'
  const parts = [
    { start: 0, end: select.length + 1, batchNumber: 1, index: 0, width: 1, resultId: 12, schema: [{ ordinal: 1, name: 'a', type: 'int' }] },
    { start: select.length + 2, end: pair.length, batchNumber: 1, index: 1, width: 1, resultId: 15 }
  ]
  const batch = (request: QueryOptions) => ({
    queryId: request.queryId, session: request.runHints!.session, contextEpoch: epoch, kind: 'batch' as const,
    start: 0, end: pair.length, batches: 1, parts
  })

  it.each(['before dispatch', 'after completion'])('ties script history, child jobs and results to the submitted parameter revision (%s)', async edit => {
    const f = fixture(pair.replace('1', '?'), true)
    f.add(other)
    f.options.history = f.options.historyBatch = true
    const id = crypto.randomUUID()
    f.queries.onQueryRecorded = (_record, receipt) => receipt?.(id)
    const parameters = [{ type: 'INT64' as const, value: '126387412345' }]
    f.queries.bigQueryParametersForSql = () => ({
      ok: true, parameters, signature: JSON.stringify(parameters),
      proof: { revision: f.params.revision, origin: { line: 1, column: 1 }, slots: [{ start: 7, end: 8, ordinal: 0, type: 'INT64', array: false }] }
    })
    f.queries.setCostGate(async () => {
      if (edit === 'before dispatch') f.params.revision++
      return true
    })
    f.api.execute.mockImplementationOnce(async request => ({ ok: true, value: f.reply(request, {
      resultSets: [set, other], job: { project: 'varia-alpha', jobId: 'parent', location: 'US', statementType: 'SCRIPT' },
      runProof: request.runHints ? { ...batch(request), jobVerified: true,
        parts: parts.map(part => ({ ...part, jobId: 'child' + part.index })) } : undefined
    }) }))
    await f.queries.execute(f.id)
    expect(f.api.execute).toHaveBeenCalledOnce()
    expect(f.api.execute.mock.calls[0][0].parameters).toBe(parameters)
    if (edit === 'before dispatch') {
      expect(f.api.execute.mock.calls[0][0].runHints).toBeUndefined()
      expect(f.evidence()).toBeUndefined()
      return
    }
    const value = f.evidence()!
    expect(value.historyId).toBe(id)
    expect(value.parts?.[1]).toMatchObject({ grid: { entryKey: 'e2' }, job: { jobId: 'child1' } })
    expect(JSON.stringify(value)).not.toContain(parameters[0].value)
    f.params.revision++
    expect(f.evidence()).toBeUndefined()
    expect(await f.service.openJob(f.id, value.queryId, undefined, 1)).toBe(false)
    expect(await f.service.openGrid(f.id, value.queryId, undefined, 1)).toBe(false)
    expect(await f.service.openHistory(f.id, value.queryId, () => true)).toBe(false)
  })

  it('does not pick a duplicate result, share an entry key, or follow a reassigned descriptor', async () => {
    for (const mode of ['duplicate id', 'duplicate key', 'late duplicate', 'changed index', 'incomplete']) {
      const f = fixture(pair)
      f.add(other, mode === 'duplicate key' ? 'e1' : 'e2')
      if (mode === 'duplicate id') f.add(set, 'copy')
      f.api.execute.mockImplementationOnce(async request => ({ ok: true, value: f.reply(request, {
        resultSets: [set, other], runProof: batch(request)
      }) }))
      await f.queries.execute(f.id)
      if (mode === 'late duplicate') f.add(set, 'copy')
      if (mode === 'changed index') f.update({ ...set, index: 1 })
      if (mode === 'incomplete') f.update({ ...set, incomplete: true })
      const value = f.evidence()!
      expect(value.returnedRows).toBe(26)
      expect(value.parts?.[0].grid, mode).toBeUndefined()
      expect(await f.service.openGrid(f.id, value.queryId, undefined, 0)).toBe(false)
      expect(await f.service.openGrid(f.id, value.queryId, undefined, 1)).toBe(mode !== 'duplicate key')
    }
  })

  it('keeps batch receipt permission separate from results, even across delayed history writes', async () => {
    for (const mode of ['disabled', 'revoked', 'saved']) {
      const f = fixture(pair)
      f.add(other)
      f.options.history = true
      f.options.historyBatch = mode !== 'disabled'
      const record = vi.fn<NonNullable<QueryService['onQueryRecorded']>>()
      f.queries.onQueryRecorded = record
      f.api.execute.mockImplementationOnce(async request => ({ ok: true, value: f.reply(request, {
        resultSets: [set, other], runProof: batch(request)
      }) }))
      await f.queries.execute(f.id)
      const receipt = record.mock.calls[0][1], id = crypto.randomUUID()
      expect(!!receipt).toBe(mode !== 'disabled')
      if (mode === 'revoked') { f.options.historyBatch = false; f.publish() }
      f.options.historyBatch = true
      f.publish()
      receipt?.(id)
      const run = f.evidence()!
      expect(run.historyId).toBe(mode === 'saved' ? id : undefined)
      expect(await f.service.openHistory(f.id, run.queryId, () => true)).toBe(mode === 'saved')
      f.options.historyBatch = false
      f.publish()
      expect(f.evidence()?.historyId).toBeUndefined()
      expect(await f.service.openGrid(f.id, run.queryId, undefined, 1)).toBe(true)
    }
  })

  it('reclaims shared observation space as batch schema and grid permissions retire', async () => {
    const limit = 2048, budget = new HintCacheBudget(limit)
    const f = fixture(pair, false, budget)
    const historyId = crypto.randomUUID()
    f.options.history = f.options.historyBatch = true
    f.queries.onQueryRecorded = (_, receipt) => receipt?.(historyId)
    f.add(other)
    f.api.execute.mockImplementationOnce(async request => ({ ok: true, value: f.reply(request, {
      resultSets: [set, other], runProof: batch(request)
    }) }))
    await f.queries.execute(f.id)
    for (const drop of [() => f.service.releaseHistory(historyId), () => { f.options.schema = false; f.publish() }, f.replace]) {
      const previous = f.evidence()!
      drop()
      const current = f.evidence()!
      expect(current).not.toBe(previous)
      const bytes = new TextEncoder().encode(JSON.stringify(current)).length
      const sibling = {}
      expect(budget.retain(sibling, { v: 'x'.repeat(limit - bytes - 8) }, () => {})).toBe(true)
      expect(f.evidence()).toBe(current)
      budget.release(sibling)
    }
  })

  it('binds same-line duplicate shapes by exact span and grid and retires each independently', async () => {
    const prefix = "SELECT N'😀';  "
    const f = fixture(prefix + pair)
    f.add(other)
    f.api.execute.mockImplementationOnce(async request => ({ ok: true, value: f.reply(request, {
      resultSets: [set, other], runProof: batch(request)
    }) }))
    await f.queries.execute(f.id, undefined, undefined, { sql: pair, startLine: 1, startColumn: prefix.length + 1 })
    const value = f.evidence()!
    expect(value).toMatchObject({ kind: 'batch', returnedRows: 26, retainedRows: 19, truncated: true,
      parts: [{ grid: { entryKey: 'e1' }, span: { start: prefix.length }, schema: [{ type: 'int' }] },
        { grid: { entryKey: 'e2' }, span: { start: prefix.length + select.length + 2 }, truncated: false }] })
    expect(value.parts![0]).not.toHaveProperty('elapsedMs')
    expect(await f.service.openGrid(f.id, value.queryId)).toBe(false)
    expect(await f.service.openGrid(f.id, value.queryId, undefined, 1)).toBe(true)
    expect(f.revealGrid).toHaveBeenLastCalledWith(f.id, 'e2', expect.any(Function))
    f.replace()
    expect(f.evidence()?.parts?.[0].grid).toBeUndefined()
    expect(await f.service.openGrid(f.id, value.queryId, undefined, 0)).toBe(false)
    expect(await f.service.openGrid(f.id, value.queryId, undefined, 1)).toBe(true)
    f.options.schema = false
    f.publish()
    expect(f.evidence()?.parts?.[0].schema).toBeUndefined()
    expect(f.evidence()?.parts?.[1].grid?.entryKey).toBe('e2')
    f.model.edit('SELECT 1')
    expect(await f.service.openGrid(f.id, value.queryId, undefined, 1)).toBe(false)
    expect(f.api.execute).toHaveBeenCalledOnce()
  })

  it('maps an exact preamble, including a same-line primary, without treating omitted SQL as whitespace', async () => {
    const declare = "DECLARE @x nvarchar(2) = N'😀';"
    const effective = declare + '\n' + select
    for (const gap of ['  ', '\n', ' SELECT 0; ', ' -- comment\n', ' DELETE FROM t; ']) {
      const raw = declare + gap + select
      const column = raw.lastIndexOf(select) - raw.lastIndexOf('\n'), line = raw.split('\n').length
      const f = fixture(raw)
      f.api.execute.mockImplementationOnce(async request => ({ ok: true, value: f.reply(request, {
        runProof: { ...batch(request), end: effective.length,
          parts: [{ ...parts[0], start: declare.length + 1, end: effective.length }] }
      }) }))
      await f.queries.execute(f.id, undefined, undefined, { sql: effective, startLine: line, startColumn: column,
        lineMap: gap === '\n' ? [{ effectiveStartLine: 1, sourceStartLine: 1, lineCount: 2 }] :
          [{ effectiveStartLine: 1, sourceStartLine: 1, lineCount: 1 }, { effectiveStartLine: 2, sourceStartLine: line, sourceStartColumn: column, lineCount: 1 }] })
      if (gap.trim()) {
        expect(f.api.execute.mock.calls[0][0].runHints).toBeUndefined()
        expect(f.evidence()).toBeUndefined()
      } else expect(f.evidence()?.parts?.[0].span).toEqual({ start: raw.lastIndexOf(select), end: raw.length })
    }
  })

  it.each([
    "DECLARE @v varchar(8) = '|SELECT 1'; SELECT @v;",
    'DECLARE @v int; SELECT (|SELECT 1) AS a;',
    'DECLARE @v int; |SELECT 1; SELECT 2;',
    'DECLARE @v int; SELECT 1; |SELECT 2;'
  ])('rejects a false primary even without individual SELECT receipts, %s', async marked => {
    const sql = marked.replace('|', '')
    const f = fixture(sql)
    f.options.history = f.options.historyBatch = true
    f.queries.onQueryRecorded = (_, receipt) => receipt?.(crypto.randomUUID())
    f.api.execute.mockImplementationOnce(async request => ({ ok: true, value: f.reply(request, {
      runProof: request.runHints ? { ...batch(request), end: sql.length, parts: undefined } : undefined
    }) }))
    await f.queries.execute(f.id, undefined, undefined, { sql, startLine: 1, startColumn: marked.indexOf('|') + 1,
      lineMap: [{ effectiveStartLine: 1, sourceStartLine: 1, lineCount: 1 }] })
    expect(f.api.execute.mock.calls[0][0].runHints).toBeUndefined()
    expect(f.evidence()).toBeUndefined()
  })

  it.each([false, true])('requires complete top-level result offsets for a split batch, BigQuery=%s', async big => {
    const first = 'SELECT (SELECT 1) AS a;'
    const sql = first + ' ' + select + ';'
    for (const [start, end] of [[0, first.length], [1, first.length], [first.lastIndexOf('SELECT'), first.length], [0, first.length - 3]]) {
      const f = fixture(sql, big)
      f.add(other)
      const job = { project: 'varia-alpha', jobId: 'parent', location: 'US', statementType: 'SCRIPT' }
      f.api.execute.mockImplementationOnce(async request => ({ ok: true, value: f.reply(request, {
        resultSets: [set, other], ...big ? { job } : {},
        runProof: { ...batch(request), end: sql.length, ...big ? { jobVerified: true } : {},
          parts: [{ ...parts[0], start, end }, { ...parts[1], start: first.length + 1, end: sql.length }]
            .map(part => big ? { ...part, jobId: 'child' + part.index } : part) }
      }) }))
      await f.queries.execute(f.id)
      const run = f.evidence()
      if (start === 0 && end === first.length) expect(run?.parts).toHaveLength(2)
      else {
        expect(run?.parts).toBeUndefined()
        expect(run?.returnedRows).toBeUndefined()
        expect(await f.service.openGrid(f.id, f.api.execute.mock.calls[0][0].queryId, undefined, 0)).toBe(false)
      }
    }
  })

  it('keeps an exact CTE result followed by an unrepeated GO batch', async () => {
    const first = 'WITH source AS (' + select + ') SELECT a FROM source;'
    const sql = first + '\r\nGO\r\n' + select
    const f = fixture(sql)
    const second = { ...other, batchNumber: 2 }
    f.add(second)
    f.api.execute.mockImplementationOnce(async request => ({ ok: true, value: f.reply(request, {
      completedBatches: 2, totalBatches: 2, resultSets: [set, second],
      runProof: { ...batch(request), batches: 2, end: sql.length, parts: [
        { ...parts[0], end: first.length }, { ...parts[1], start: sql.lastIndexOf(select), end: sql.length, batchNumber: 2 }
      ] }
    }) }))
    await f.queries.execute(f.id)
    expect(f.evidence()?.parts?.map(part => part.span)).toEqual([
      { start: 0, end: first.length }, { start: sql.lastIndexOf(select), end: sql.length }
    ])
  })

  it('requires a whole set of matching descriptors before offering any aggregate, links or schemas', async () => {
    for (const patch of [{ resultSets: [set] }, { resultSets: [set, { ...other, batchNumber: 2 }] },
      { resultSets: [set, { ...other, generation: 2 }] }, { resultSets: [set, { ...other, columns: [] }] },
      { resultSets: [set, { ...other, incomplete: true }] }, { resultSets: [set, { ...other, resultId: 18 }] },
      { planSets: [other] }, { discardedResultSets: 1 }]) {
      const f = fixture(pair)
      f.api.execute.mockImplementationOnce(async request => ({ ok: true, value: f.reply(request, {
        resultSets: [set, other], runProof: batch(request), ...patch
      }) }))
      await f.queries.execute(f.id)
      expect(f.evidence()?.kind).toBe('batch')
      for (const field of ['parts', 'grid', 'returnedRows', 'schema']) expect(f.evidence()).not.toHaveProperty(field)
    }
  })

  it('rejects whitespace maps that change a quoted value or expose commented SQL', async () => {
    for (const [prefix, suffix] of [["DECLARE @x nvarchar(9) = N'abc;", "d'; SELECT @x;"], ['SELECT 1; -- ;', 'SELECT 2;']]) {
      const f = fixture(prefix + suffix)
      await f.queries.execute(f.id, undefined, undefined, { sql: prefix + '\n' + suffix, startLine: 1, startColumn: prefix.length + 1,
        lineMap: [{ effectiveStartLine: 1, sourceStartLine: 1, lineCount: 1 },
          { effectiveStartLine: 2, sourceStartLine: 1, sourceStartColumn: prefix.length + 1, lineCount: 1 }] })
      expect(f.api.execute.mock.calls[0][0].runHints).toBeUndefined()
      expect(f.evidence()).toBeUndefined()
    }
  })

  it('does not retain batch summaries starting inside a surrogate pair or CRLF', async () => {
    for (const prefix of ['-- 😀', '-- line\r\n']) {
      const f = fixture(prefix + pair)
      f.api.execute.mockImplementationOnce(async request => ({ ok: true, value: f.reply(request, {
        runProof: { ...batch(request), start: prefix.length - 1, end: request.sql.length, parts: undefined }
      }) }))
      await f.queries.execute(f.id)
      expect(f.evidence()).toBeUndefined()
    }
  })

  it('validates all nested bounds, identities, position permutations and schema budgets before delivery', async () => {
    const f = fixture(pair)
    await f.queries.execute(f.id)
    const req = f.api.execute.mock.calls[0][0]
    const valid = batch(req)
    const check = (patch: object) => validateResult('query.execute', { ...f.reply(req), runProof: { ...valid, ...patch } }, req)
    expect(check({})).toHaveProperty('runProof', valid)
    const [a, b] = parts
    for (const patch of [{ batches: 2 }, { batches: 0 }, { resultId: 12 }, { parts: Array(17).fill(a) },
      { jobVerified: true }, { parts: [{ ...a, jobId: 'child' }, b] }, { parts: [{ ...a, schema: Array(257).fill({ ordinal: 1 }) }, b] },
      { parts: [{ ...a, width: 2 }, b] }, { parts: [a, { ...b, index: 0 }] }, { parts: [a, { ...b, resultId: 12 }] },
      { parts: [a, { ...b, start: 1 }] }, { parts: [a, { ...b, end: pair.length + 1 }] },
      { jobVerified: true, parts: parts.map(p => ({ ...p, jobId: 'same' })) }]) {
      expect(check(patch)).not.toHaveProperty('runProof')
      expect(check(patch)).toHaveProperty('resultSets')
    }
  })

  it('matches a child to the verified parent and actual result ID even when source order differs', async () => {
    const f = fixture(pair, true)
    f.add(other)
    const job = { project: 'varia-alpha', jobId: 'parent', location: 'US', statementType: 'SCRIPT' }
    f.api.execute.mockImplementationOnce(async request => ({ ok: true, value: f.reply(request, {
      resultSets: [set, { ...other, residence: 'remote', rowsTotal: 555 }], job,
      runProof: { ...batch(request), jobVerified: true, parts: [
        { ...parts[0], index: 1, resultId: 15, jobId: 'child_A' }, { ...parts[1], index: 0, resultId: 12, jobId: 'child_B' }
      ] }
    }) }))
    await f.queries.execute(f.id)
    const value = f.evidence()!
    expect(value.job).toMatchObject({ script: true, jobId: 'parent' })
    expect(value.parts?.[0]).toMatchObject({ index: 1, grid: { entryKey: 'e2' }, remoteRows: 555 })
    expect(value).not.toHaveProperty('planStatement')
    for (const part of value.parts!) expect(part).not.toHaveProperty('planStatement')
    expect(await f.service.openJobPlan(f.id, value.queryId)).toBe(false)
    expect(f.openJobPlan).not.toHaveBeenCalled()
    expect(value.returnedRows).toBeUndefined()
    expect(value.remoteRows).toBeUndefined()
    expect(await f.service.openJob(f.id, value.queryId, undefined, 1)).toBe(true)
    expect(f.openJob).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'child_A', parentJobId: 'parent', location: 'US' }), expect.any(Function))
    expect(await f.service.openJob(f.id, value.queryId, undefined, 9)).toBe(false)
    f.openJob.mockImplementationOnce(async () => { f.connection.generation++; f.publish(); return true })
    expect(await f.service.openJob(f.id, value.queryId, undefined, 0)).toBe(false)
    expect(f.api.execute).toHaveBeenCalledOnce()
  })

  it('checks sparse destination metadata against the child grid and rejects child-as-parent scripts', async () => {
    for (const mode of ['matching', 'wrong job', 'wrong location', 'nested', 'legacy']) {
      const f = fixture(pair, true)
      f.add(other)
      const job = { project: 'varia-alpha', jobId: 'parent', location: 'US', statementType: 'SCRIPT',
        parentJobId: mode === 'nested' ? 'other_parent' : undefined, useLegacySql: mode === 'legacy',
        childTables: [{ resultIndex: 2, jobId: mode === 'wrong job' ? 'child0' : 'child1', location: mode === 'wrong location' ? 'EU' : 'US',
          destination: { project: 'varia-alpha', dataset: 'ds', table: 't', temporary: true } }] }
      f.api.execute.mockImplementationOnce(async request => ({ ok: true, value: f.reply(request, {
        resultSets: [set, other], job, runProof: { ...batch(request), jobVerified: true,
          parts: parts.map(part => ({ ...part, jobId: 'child' + part.index })) }
      }) }))
      await f.queries.execute(f.id)
      const value = f.evidence()
      if (mode === 'nested' || mode === 'legacy') expect(value, mode).toBeUndefined()
      else {
        expect(value?.job?.jobId).toBe('parent')
        expect(value?.parts?.length, mode).toBe(mode === 'matching' ? 2 : undefined)
      }
    }
  })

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

  it('retains only a verified candidate and rechecks it after a click, independently of the grid and job history', async () => {
    const f = fixture(select, true)
    await f.queries.execute(f.id)
    const queryId = f.evidence()!.queryId
    expect(f.evidence()?.planStatement).toBe('SELECT')
    f.release()
    expect(await f.service.openJobPlan(f.id, queryId, () => false)).toBe(false)
    expect(await f.service.openJobPlan(f.id, 'wrong')).toBe(false)
    expect(f.openJobPlan).not.toHaveBeenCalled()
    expect(await f.service.openJobPlan(f.id, queryId)).toBe(true)
    expect(f.openJobPlan).toHaveBeenCalledWith({ connectionId: f.connection.id, project: 'varia-alpha', jobId: 'job_1', location: 'US' },
      'SELECT', expect.any(Function))
    f.openJobPlan.mockImplementationOnce(async () => { f.connection.generation++; return true })
    expect(await f.service.openJobPlan(f.id, queryId)).toBe(false)
    expect(f.api.execute).toHaveBeenCalledOnce()
    expect(f.openJob).not.toHaveBeenCalled()
  })

  it('revokes an in-flight BigQuery plan lookup when a parameter changes without editing the SQL', async () => {
    const f = fixture('SELECT ? AS a', true)
    const parameters = [{ type: 'INT64' as const, value: '126387412345' }]
    f.queries.bigQueryParametersForSql = () => ({
      ok: true, parameters, signature: JSON.stringify(parameters),
      proof: { revision: f.params.revision, origin: { line: 1, column: 1 }, slots: [{ start: 7, end: 8, ordinal: 0, type: 'INT64', array: false }] }
    })
    await f.queries.execute(f.id)
    const value = f.evidence()!
    expect(value.planStatement).toBe('SELECT')
    expect(f.api.execute.mock.calls[0][0].parameters).toBe(parameters)
    expect(JSON.stringify(value)).not.toContain(parameters[0].value)
    const gate = deferred<boolean>()
    f.openJobPlan.mockReturnValueOnce(gate.promise)
    const opening = f.service.openJobPlan(f.id, value.queryId)
    const current = f.openJobPlan.mock.calls[0][2]
    expect(current()).toBe(true)
    f.params.revision++
    expect(current()).toBe(false)
    gate.resolve(true)
    expect(await opening).toBe(false)
    expect(await f.service.openJobPlan(f.id, value.queryId)).toBe(false)
    expect(f.openJobPlan).toHaveBeenCalledOnce()
    expect(f.api.execute).toHaveBeenCalledOnce()
  })

  it('checks a verified DML job by its exact kind even when it returned no grid', async () => {
    const f = fixture('DELETE FROM t WHERE flag', true)
    f.api.execute.mockImplementationOnce(async request => ({ ok: true, value: f.reply(request, {
      resultSets: [], recordsAffected: 1,
      job: { project: 'varia-alpha', jobId: 'job_delete', location: 'EU', statementType: 'DELETE' },
      runProof: { queryId: request.queryId, contextEpoch: epoch, session: request.runHints!.session,
        kind: 'dml', jobVerified: true, start: 0, end: request.sql.length }
    }) }))
    await f.queries.execute(f.id)
    expect(f.evidence()?.grid).toBeUndefined()
    expect(await f.service.openJobPlan(f.id, f.evidence()!.queryId)).toBe(true)
    expect(f.openJobPlan).toHaveBeenCalledWith({ connectionId: f.connection.id, project: 'varia-alpha', jobId: 'job_delete', location: 'EU' },
      'DELETE', expect.any(Function))
  })

  it('withholds plan candidates for cache hits, script parents and jobs with no reference proof', async () => {
    for (const reason of ['cache', 'script', 'unverified', 'unknown location', 'wrong project']) {
      const f = fixture(select, true)
      f.api.execute.mockImplementationOnce(async request => {
        const value = f.reply(request)
        if (reason === 'cache') value.job!.cacheHit = true
        if (reason === 'script') value.job!.statementType = 'SCRIPT'
        if (reason === 'unverified') delete value.runProof!.jobVerified
        if (reason === 'unknown location') delete value.job!.location
        if (reason === 'wrong project') value.job!.project = 'varia-other'
        return { ok: true, value }
      })
      await f.queries.execute(f.id)
      if (reason === 'cache') expect(f.evidence()?.job?.jobId).toBe('job_1')
      expect(f.evidence()?.planStatement, reason).toBeUndefined()
      expect(await f.service.openJobPlan(f.id, f.api.execute.mock.calls[0][0].queryId)).toBe(false)
      expect(f.openJobPlan).not.toHaveBeenCalled()
    }
  })

  it('keeps BigQuery job and windowed counts independent from output disposal and from cost approval', async () => {
    const f = fixture(select, true)
    const gate = vi.fn(async () => true)
    f.queries.setCostGate(gate)
    f.api.execute.mockImplementationOnce(async request => ({ ok: true, value: f.reply(request, {
      resultSets: [{ ...set, residence: 'remote', rowsTotal: 100, rowsStored: 0, rowsRead: 0, truncated: undefined }]
    }) }))
    await f.queries.execute(f.id)
    expect(gate).toHaveBeenCalledOnce()
    expect(f.api.execute).toHaveBeenCalledOnce()
    expect(f.api.execute.mock.calls[0][0].runHints).toEqual({ session: 'fresh', schema: true })
    expect(f.evidence()).toMatchObject({ job: { project: 'varia-alpha', location: 'US', jobId: 'job_1' },
      remoteRows: 100, schema: [{ name: 'a', type: 'INT64' }] })
    expect(f.evidence()?.returnedRows).toBeUndefined()
    expect(f.evidence()?.retainedRows).toBeUndefined()
    f.release()
    expect(f.evidence()?.job?.jobId).toBe('job_1')
    f.connection.generation++
    f.publish()
    expect(f.evidence()).toBeUndefined()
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
    for (const patch of [{ queryId: crypto.randomUUID() }, { session: 'reuse' }, { end: 1000 }, { sql: select },
      { schema: [{ ordinal: 2 }] }, { schema: [{ ordinal: 1, type: 'decimal(2,6)' }] }, { schema: [{ ordinal: 1, type: '<img>' }] }, { schema: [{ ordinal: 1, name: 'a\nb' }] },
      { schema: Array(257).fill({ ordinal: 1 }) }]) {
      const validated = validateResult('query.execute', { ...result, runProof: { ...result.runProof, ...patch } }, req)
      expect(validated).not.toHaveProperty('runProof')
      expect(validated).toHaveProperty('resultSets')
    }
    expect(validateResult('query.execute', result, { ...req, runHints: undefined })).not.toHaveProperty('runProof')
  })
})
