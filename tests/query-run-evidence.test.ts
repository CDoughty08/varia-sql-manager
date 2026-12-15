import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { QueryOptions, QueryResult, ResultDescriptor } from '../src/shared/contracts'
import { validateRequest, validateResult } from '../src/main/validation'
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
function fixture(sql = select, big = false, hintBudget?: HintCacheBudget) {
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
  const options = { enabled: true, schema: true }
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
  const queries = new QueryService(documents, api, () => connection, events, results)
  if (big) documents.update(id, { bigQueryMode: 'fresh' })
  const revealGrid = vi.fn((_id: string, _key: string, current: () => boolean) => current())
  const openJob = vi.fn(async () => true)
  const openJobPlan = vi.fn(async () => true)
  const service = new QueryRunEvidenceService({
    documents, events, queries,
    connections: { get: () => connection, isLive: () => true, subscribe, bindingRevision: () => 1 },
    results: results as never, settings: { get: (() => 'fresh') as never, subscribe },
    hintOptions: () => options, hintBudget, revealGrid, openJob, openJobPlan
  })
  const evidence = () => service.evidence(id, model(id).asModel())
  onTestFinished(() => { service.dispose(); queries.dispose(); documents.dispose() })
  return { id, revealGrid, openJob, openJobPlan, events, queries, api, service, options, publish, evidence, results, reply, connection, model: model(id),
    release: () => { released = true; publish() },
    replace: () => { entry = { ...entry, handle: { ...handle } as unknown as ResultSetEntry['handle'] }; publish() } }
}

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
