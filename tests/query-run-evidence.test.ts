import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { QueryOptions, QueryResult, ResultDescriptor } from '../src/shared/contracts'
import { validateRequest, validateResult } from '../src/main/validation'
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
  const options = { enabled: true, schema: true, includeTruncated: true }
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
    results: results as never, settings: {
      get: ((key: string) => key === 'textEditor.queryHints.viewResults.truncated' ? options.includeTruncated : 'fresh') as never, subscribe
    },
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
    f.queries.setSafetyGate(async () => ({ allowed: true }))
    const startColumn = prefix.length + 1
    await f.queries.execute(f.id, undefined, undefined, {
      sql: select, startLine: 1, startColumn,
      lineMap: [{ effectiveStartLine: 1, sourceStartLine: 1, sourceStartColumn: startColumn, lineCount: 1 }],
      lens: { kind: 'select', ...f.service.executionContext(f.id)! }
    })
    expect(f.api.execute.mock.calls[0][0].runHints).toMatchObject({ session: 'initial', guarded: true, schema: false })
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

  it.each(['schema', 'grid'] as const)('returns released %s bytes to the cache without evicting the run', async facet => {
    const limit = 2048, budget = new HintCacheBudget(limit)
    const f = fixture(select, false, budget)
    await f.queries.execute(f.id)
    const prior = f.evidence()!
    expect(prior[facet]).toBeDefined()
    if (facet === 'grid') f.release()
    else { f.options.schema = false; f.service.optionsChanged(f.id) }
    const remaining = f.evidence()!
    expect(remaining[facet]).toBeUndefined()
    const other = { pad: '' }
    other.pad = ' '.repeat(limit - new TextEncoder().encode(JSON.stringify(remaining) + JSON.stringify(other)).length)
    expect(budget.retain(other, other, vi.fn())).toBe(true)
    expect(f.evidence()?.queryId).toBe(prior.queryId)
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
