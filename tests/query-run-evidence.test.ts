import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { QueryOptions, QueryResult, ResultDescriptor } from '../src/shared/contracts'
import { validateRequest, validateResult } from '../src/main/validation'
import { reviewCte } from '../src/renderer/src/editor/query-hint-cte'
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
  const service = new QueryRunEvidenceService({
    documents, events, queries,
    connections: { get: () => connection, isLive: () => true, subscribe, bindingRevision: () => 1 },
    results: results as never, settings: { get: (() => 'fresh') as never, subscribe },
    hintOptions: () => options, hintBudget, revealGrid, openJob
  })
  const evidence = () => service.evidence(id, model(id).asModel())
  onTestFinished(() => { service.dispose(); queries.dispose(); documents.dispose() })
  return { id, documents, revealGrid, openJob, events, queries, api, service, options, publish, evidence, results, reply, connection, model: model(id),
    release: () => { released = true; publish() },
    replace: () => { entry = { ...entry, handle: { ...handle } as unknown as ResultSetEntry['handle'] }; publish() } }
}

describe('guarded statement dispatch', () => {
  function positioned(big = false) {
    const f = fixture(select, big)
    const proof = f.service.executionContext(f.id)!
    let current = true
    const lens = { kind: 'select' as const, current: () => current && proof.current(), request: proof.request }
    const run = () => f.queries.execute(f.id, undefined, undefined, { sql: select, startLine: 1, startColumn: 1, lens })
    return { ...f, run, invalidate: () => { current = false } }
  }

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

  function arrange(change = '') {
    const f = fixture(change === 'bidi' ? source.replace('5 AS price', '5 AS pr\u202Ece') : source, big)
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
    await f.run()
    expect(f.ask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'Run preview', sql,
      target: big ? 'BigQuery · varia-alpha / ds' : 'SQL Server · test / master' }))
    expect(f.proof).toHaveBeenCalledExactlyOnceWith({ sql, dialect: provider, connectionId: f.connection.id, startLine: 1, ctePreviewRows: 7 })
    expect(f.safety).toHaveBeenCalledExactlyOnceWith(f.id, sql, { line: 1, column: 1 }, expect.any(AbortSignal))
    expect(f.estimate).toHaveBeenCalledTimes(big ? 1 : 0)
    if (big) expect(f.estimate).toHaveBeenCalledWith(f.id, sql, 'select', true, false, expect.any(AbortSignal), expect.any(Function), undefined, true)
    expect(f.changed.size).toBe(0)
    expect(f.dispose).toHaveBeenCalledTimes(big ? 3 : 2)
    expect(f.api.execute).toHaveBeenCalledOnce()
    const submitted = f.api.execute.mock.calls[0][0]
    expect(submitted).toMatchObject({
      sql, connectionId: f.connection.id, sessionId: f.id, startLine: 1, readOnly: true,
      ...big ? { dataset: 'ds', noSession: true } : { database: 'master' },
      runHints: { guarded: true, schema: false, ...big && { estimateEpoch: 'b'.repeat(32) } }
    })
    expect(validateRequest('query.execute', submitted)).toEqual(submitted)
    expect(submitted.preview).toBeUndefined()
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
