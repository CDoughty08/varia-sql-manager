import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { ApiResult, VariaApi } from '../src/shared/contracts'
import { costPrompt, dryRunLimits, errorPosition, gibibytes, pricedBytes, type BigQueryDryRunResult } from '../src/shared/bigquery/dry-run'
import * as dryRun from '../src/shared/bigquery/dry-run'
import { methodAllows, optionsAllow } from '../src/shared/ipc/methods'
import { validateRequest, validateResult } from '../src/main/validation'
import { defaultSettings, type SettingKey, type SettingsValues } from '../src/shared/settings/catalog'
import { BigQueryParameterService } from '../src/renderer/src/bigquery/BigQueryParameterService'
import { BigQueryCostService, costOptOut, dryRunDebounceMs, dryRunMarkerOwner, type BigQueryCostDeps, type CostPromptAnswer, type CostPromptRequest } from '../src/renderer/src/services/bigquery-cost'
import { CostPromptService, costPromptText, createCostPrompts } from '../src/renderer/src/services/bigquery-cost-prompt'
import { costPromptNoticeKey, showWaitingQuery, watchCostPromptNotices } from '../src/renderer/src/services/cost-prompt-notices'
import type { ToastInput } from '../src/renderer/src/core/notifications'
import { costChip } from '../src/renderer/src/BigQueryCostChip'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import { deferred, documentFixture } from './fixtures/documents'
import { bigQueryWelcomeQueryText, welcomeQueryText } from '../src/renderer/src/services/documents'
import { QueryService, type QueryApi, type QueryState } from '../src/renderer/src/services/queries'

const connectionId = '6f1e3c1a-8b8e-4c5e-9a43-1d2b3c4d5e6f'
const GiB = 2 ** 30

describe('bigquery.dryRun contract', () => {
  it('is BigQuery-only, bounded in zod, and checks its answer', () => {
    expect(methodAllows('bigquery.dryRun', 'bigquery')).toBe(true)
    expect(methodAllows('bigquery.dryRun', 'sqlserver')).toBe(false)
    expect(() => validateRequest('bigquery.dryRun', { connectionId, sql: 'SELECT 1', dataset: 'sales' })).not.toThrow()
    expect(() => validateRequest('bigquery.dryRun', { connectionId, sql: 'SELECT 1', noDefaultDataset: true })).not.toThrow()
    expect(() => validateRequest('bigquery.dryRun', { connectionId, sql: 'SELECT 1', dataset: 'sales', noDefaultDataset: true })).toThrow()
    expect(() => validateRequest('bigquery.dryRun', { connectionId, sql: '' })).toThrow()
    expect(() => validateRequest('bigquery.dryRun', { connectionId, sql: 'x'.repeat(1_000_001) })).toThrow()
    expect(() => validateRequest('bigquery.dryRun', { connectionId, sql: 'SELECT 1', dataset: 'a-b' })).toThrow()
    // The tab's session id (F1): a uuid, and only with text (a remote estimate runs on the result's own connection).
    expect(() => validateRequest('bigquery.dryRun', { connectionId, sql: 'SELECT 1', sessionId: connectionId })).not.toThrow()
    expect(() => validateRequest('bigquery.dryRun', { connectionId, sql: 'SELECT 1', sessionId: 'tab-1' })).toThrow()
    expect(() => validateRequest('bigquery.dryRun', { connectionId, remote: { resultId: 1, generation: 1, kind: 'view' }, sessionId: connectionId })).toThrow()
    expect(validateResult('bigquery.dryRun', { bytesProcessed: 10, incomplete: 'script', statementType: 'SCRIPT' })).toMatchObject({ incomplete: 'script' })
    expect(() => validateResult('bigquery.dryRun', { bytesProcessed: -1 })).toThrow()
    expect(() => validateResult('bigquery.dryRun', { bytesProcessed: 1, incomplete: 'maybe' })).toThrow()
  })
  it("takes Options' cap and Bytes only for BigQuery runs only", () => {
    const base = { connectionId, sessionId: connectionId, sql: 'SELECT 1', queryId: connectionId, maxRows: 0, timeoutSeconds: 0 }
    expect(() => validateRequest('query.execute', { ...base, maximumBytesBilled: 10 * GiB, prices: false })).not.toThrow()
    expect(() => validateRequest('query.execute', { ...base, maximumBytesBilled: 0 })).toThrow()
    expect(optionsAllow('query.execute', 'bigquery', { ...base, maximumBytesBilled: GiB, prices: false })).toBe(true)
    expect(optionsAllow('query.execute', 'sqlserver', { ...base, database: 'master', maximumBytesBilled: GiB })).toBe(false)
    expect(optionsAllow('query.execute', 'sqlserver', { ...base, database: 'master', prices: false })).toBe(false)
  })
})

describe('cost rules', () => {
  const rules = { askAboveThreshold: true, thresholdBytes: 10 * GiB, warnIncomplete: true }
  it('asks above the threshold, then for an incomplete estimate, and never for a faked one', () => {
    expect(costPrompt({ bytesProcessed: 10 * GiB }, rules)).toBeUndefined()
    expect(costPrompt({ bytesProcessed: 10 * GiB + 1 }, rules)).toEqual({ kind: 'threshold', bytes: 10 * GiB + 1 })
    expect(costPrompt({ bytesProcessed: 20 * GiB, incomplete: 'script' }, rules)).toMatchObject({ kind: 'threshold' })
    expect(costPrompt({ bytesProcessed: GiB, incomplete: 'zeroBytes' }, rules)).toEqual({ kind: 'incomplete', bytes: GiB, reason: 'zeroBytes' })
    expect(costPrompt({ bytesProcessed: 20 * GiB }, { ...rules, askAboveThreshold: false })).toBeUndefined()
    expect(costPrompt({ bytesProcessed: GiB, incomplete: 'script' }, { ...rules, warnIncomplete: false })).toBeUndefined()
    expect(costPrompt({ bytesProcessed: 0, faked: true, incomplete: 'unknown' }, rules)).toBeUndefined()
  })
  it("reads BigQuery's last [line:column] and writes figures with or without dollars", () => {
    expect(errorPosition('Unrecognized name: order_totl at [5:7]')).toEqual({ line: 5, column: 7 })
    expect(errorPosition('Query error: x at [2:1]; caused by y at [9:14]')).toEqual({ line: 9, column: 14 })
    expect(errorPosition('No position here')).toBeUndefined()
    expect(errorPosition('at [0:3]')).toBeUndefined()
    expect(pricedBytes(1_331_439_862, true)).toBe('1.24 GiB · < $0.01')
    expect(pricedBytes(1_331_439_862, false)).toBe('1.24 GiB')
    expect(gibibytes(0)).toBeUndefined()
    expect(gibibytes(10)).toBe(10 * GiB)
  })
  it("words both prompts with the figure, its price and the job's cap", () => {
    const threshold = costPromptText({ prompt: { kind: 'threshold', bytes: 1.41 * 2 ** 40 }, connection: 'acme-analytics', thresholdBytes: 10 * GiB, prices: true })
    expect(threshold.sentence).toBe('This query will process 1.41 TiB (about $8.81 on demand), more than the 10.00 GiB threshold.')
    expect(threshold.note).toContain('No maximum bytes billed is set')
    expect(threshold.optOut).toBe("Don't ask again for acme-analytics")
    const incomplete = costPromptText({ prompt: { kind: 'incomplete', bytes: 0, reason: 'zeroBytes' }, connection: 'x', thresholdBytes: GiB, cap: 500 * GiB, prices: false })
    expect(incomplete.sentence).toContain('may be low')
    expect(incomplete.sentence).not.toContain('Run it?')
    expect(incomplete.sentence).toContain('external tables')
    expect(incomplete.sentence).not.toContain('$')
    expect(incomplete.note).toContain('500.00 GiB')
    expect(incomplete.optOut).toBe("Don't warn me about incomplete estimates again")
  })
  it('draws the chip neutral, amber above the threshold, and as ran after a run', () => {
    const values = { ...defaultSettings }
    expect(costChip({ phase: 'estimate', bytes: GiB }, values)).toMatchObject({ tone: 'neutral', label: '≈ 1.00 GiB · < $0.01' })
    expect(costChip({ phase: 'estimate', bytes: 11 * GiB }, values)).toMatchObject({ tone: 'warning' })
    expect(costChip({ phase: 'estimate', bytes: 11 * GiB }, { ...values, 'queryExecution.bigQuery.costPrompt': false }).tone).toBe('neutral')
    expect(costChip({ phase: 'ran', bytes: 2 ** 40 }, values)).toMatchObject({ tone: 'success', label: '1.00 TiB · $6.25 processed' })
    expect(costChip({ phase: 'ran', bytes: 2 ** 40 }, { ...values, 'queryExecution.bigQuery.showCost': 'bytes' }).label).toBe('1.00 TiB processed')
    expect(costChip({ phase: 'estimate', bytes: GiB, incomplete: 'script' }, values).title).toContain('first DDL or control statement')
    expect(costChip({ phase: 'estimate', bytes: 0, faked: true }, values).label).toBe('No estimate')
  })
})

function fixture(settings: Partial<SettingsValues> = {}, hintOptions?: () => { enabled: boolean; schema: boolean },
  integration?: 'parameters' | 'queries' | BigQueryCostDeps['parameters']) {
  const docs = documentFixture({ provider: () => 'bigquery' })
  const values: Record<string, unknown> = { ...defaultSettings, ...settings }
  const listeners = new Set<() => void>()
  const connection = { id: connectionId, generation: 1, server: 'acme-analytics', providerId: 'bigquery', targetId: 'target-1', options: { provider: 'bigquery', project: 'acme-analytics', authentication: 'gcloud' } } as unknown as LiveConnection
  let live = true
  const connections = { get: (id: string) => id === connectionId ? connection : undefined, isLive: (id: string) => live && id === connectionId,
    bindingRevision: vi.fn(() => 1), subscribe: () => () => {} }
  const replies: ApiResult<BigQueryDryRunResult>[] = []
  const pending: ReturnType<typeof deferred<ApiResult<BigQueryDryRunResult>>>[] = []
  const api = { bigQueryDryRun: vi.fn<VariaApi['bigQueryDryRun']>(async () => { if (replies.length) return replies.shift()!; const next = deferred<ApiResult<BigQueryDryRunResult>>(); pending.push(next); return next.promise }) }
  const markers = vi.fn()
  const timers: (() => void)[] = []
  let timerIds = 0
  const asked: CostPromptRequest[] = []
  let answer: CostPromptAnswer | Promise<CostPromptAnswer> = { run: true }
  const signals: (AbortSignal | undefined)[] = []
  const declined = new Set<string>()
  // Connections' own thresholds (GiB), as Advanced Properties saves them.
  const thresholds = new Map<string, number>()
  let queries: Record<string, QueryState> = {}
  const notify = () => listeners.forEach(listener => listener())
  const warning = vi.fn()
  const parameters = integration === 'parameters' ? new BigQueryParameterService(docs.documents, { connections }) : undefined
  const execute = vi.fn<QueryApi['execute']>()
  const runs = integration === 'queries' ? new QueryService(docs.documents, {
    execute, cancel: vi.fn(), confirmSessions: vi.fn(), querySessionState: vi.fn()
  }, connections.get, docs.events, { begin: vi.fn(), finish: vi.fn() }) : undefined
  const service = new BigQueryCostService({
    hintOptions, parameters: typeof integration === 'object' ? integration : parameters, queries: runs ?? {
      executionVersion: () => 0, sessionLocation: () => undefined, notify: warning,
      getSnapshot: () => queries, subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) }
    },
    api, documents: docs.documents, connections, events: docs.events, monaco: { MarkerSeverity: { Error: 8 } as never, editor: { setModelMarkers: markers } },
    settings: { get: key => values[key] as never, subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) }, choose: async (key: SettingKey, value: unknown) => { values[key] = value; listeners.forEach(listener => listener()) } },
    // As CostPromptService does: the answer is applied (onAnswer) before the promise settles.
    ask: async (request, signal, _stillAsks, onAnswer) => { asked.push(request); signals.push(signal); const given = await answer; onAnswer?.(given); return given },
    optOut: { asks: c => !declined.has(c.id), refresh: async () => {}, dontAsk: async c => { declined.add(c.id) }, named: () => {}, threshold: c => thresholds.get(c.id), namedThreshold: () => {} },
    schedule: (callback, ms) => { expect(ms).toBe(dryRunDebounceMs); timers.push(callback); return ++timerIds as unknown as ReturnType<typeof setTimeout> }
  })
  const tab = docs.documents.create('daily.sql', 'SELECT 1', 'sales', connectionId)
  const model = docs.model(tab.id)
  const tick = () => { for (const timer of timers.splice(0)) timer() }
  const settle = () => new Promise(resolve => { setTimeout(resolve, 0) })
  const evidence = () => service.hintEvidence(tab.id, docs.documents.getModel(tab.id)!)
  const queryState = (state: QueryState) => { queries = { [tab.id]: state }; notify() }
  if (parameters) onTestFinished(() => { service.dispose(); parameters.dispose(); docs.documents.dispose() })
  return { parameters, connection, connections, queryState, runs, execute, notify, warning, evidence, docs, service, api, markers, timers, tick, settle, tab, model, replies, pending, asked, signals, values, declined, thresholds, setAnswer: (value: CostPromptAnswer | Promise<CostPromptAnswer>) => { answer = value }, setLive: (value: boolean) => { live = value } }
}
const estimate = (bytesProcessed: number, extra: Partial<BigQueryDryRunResult> = {}): ApiResult<BigQueryDryRunResult> => ({ ok: true, value: { bytesProcessed, ...extra } })

it('sends nothing to Google as an untouched welcome query connects, whose text becomes BigQuery\'s sample', () => {
  const f = fixture()
  const connect = [(id: string) => f.docs.documents.update(id, { connectionId, database: '' }), (id: string) => f.docs.documents.toMultiServer(id, [{ connectionId, provider: 'bigquery', database: '', enabled: true }])]
  for (const attach of connect) {
    const query = f.docs.documents.create('SQLQuery1.sql', welcomeQueryText, 'master')
    attach(query.id)
    const model = f.docs.model(query.id)
    expect(model.getValue()).toBe(bigQueryWelcomeQueryText)
    f.tick()
    expect(f.api.bigQueryDryRun).not.toHaveBeenCalled()
    // The user's own edit is estimated.
    model.edit('SELECT 1 AS edited')
    f.tick()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(1)
    f.api.bigQueryDryRun.mockClear()
  }
  f.service.dispose()
})

describe('matching BigQuery query hint evidence', () => {
  const epoch = '7'.repeat(64)
  const leaf = { name: 'value', mode: 'NULLABLE', type: 'INT64' } as const
  const schema = [{ name: 'items', mode: 'REPEATED', type: 'STRUCT', fields: [leaf] }] as const
  const result: BigQueryDryRunResult = {
    bytesProcessed: GiB, statementType: 'SELECT', bytesPresent: true, contextEpoch: epoch, inSession: false, schema, schemaComplete: true
  }
  const ok = (overrides: Partial<BigQueryDryRunResult> = {}): ApiResult<BigQueryDryRunResult> => ({ ok: true, value: { ...result, ...overrides } })

  it.each(['approved', 'declined', 'failed'])('retires diagnostics for older text when Run supersedes an edit (%s)', async outcome => {
    const f = fixture()
    f.model.edit('SELECT missing')
    f.replies.push({ ok: false, code: 'SQL_ERROR', error: 'Unrecognized name: missing at [1:8]' })
    f.tick()
    await f.settle()
    expect(f.markers.mock.calls.at(-1)?.[2]).toHaveLength(1)
    expect(f.service.status(f.tab.id)?.label).toBe('BigQuery: 1 error')

    f.model.edit('SELECT 42')
    f.setAnswer({ run: outcome === 'approved' })
    f.replies.push(outcome === 'failed' ? { ok: false, error: 'No estimate' } : ok({ bytesProcessed: 20 * GiB }))
    const receipt = await f.service.approveStatement(f.tab.id, 'SELECT 42', 'select', false, false, new AbortController().signal, () => true)
    expect(!!receipt).toBe(outcome === 'approved')
    f.tick()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(2)
    expect(f.markers).toHaveBeenLastCalledWith(expect.anything(), dryRunMarkerOwner, [])
    expect(f.service.getSnapshot().get(f.tab.id)).toBeUndefined()
    if (receipt) {
      f.docs.events.emit({ type: 'query.finished', tabId: f.tab.id, queryId: 'q', summary: { job: { bytesProcessed: 42 } } as never })
      expect(f.service.getSnapshot().get(f.tab.id)).toEqual({ phase: 'ran', bytes: 42 })
    }
    f.service.dispose()
  })

  it.each(['SELECT 42', 'SELECT 42;\nSELECT missing'])('only replaces an existing source error for a full statement in %s', async sql => {
    const f = fixture()
    const whole = sql === 'SELECT 42'
    f.model.edit(sql)
    f.replies.push({ ok: false, code: 'SQL_ERROR', error: whole ? 'Previous error at [1:8]' : 'Unrecognized name: missing at [2:8]' })
    f.tick()
    await f.settle()
    expect(f.markers.mock.calls.at(-1)?.[2]).toHaveLength(1)
    f.replies.push(ok())
    const receipt = await f.service.approveStatement(f.tab.id, whole ? sql : 'SELECT 42;', 'select', false, false, new AbortController().signal, () => true)
    expect(receipt?.current()).toBe(true)
    f.docs.events.emit({ type: 'query.finished', tabId: f.tab.id, queryId: 'q', summary: { job: { bytesProcessed: 42 } } as never })
    expect(f.markers.mock.calls.at(-1)?.[2]).toHaveLength(whole ? 0 : 1)
    expect(f.service.getSnapshot().get(f.tab.id)?.phase).toBe(whole ? 'ran' : 'refused')
    f.service.dispose()
  })

  it.each(['parameters', 'unavailable'] as const)('keeps the document diagnostic after a partial run (%s)', async phase => {
    const f = fixture({}, undefined, {
      parameterRevision: () => 0,
      buildForSql: (_id, sql) => phase === 'parameters' && sql.includes('@missing')
        ? { ok: false, reason: 'unset', error: 'Missing query parameter' }
        : { ok: true, signature: '' },
      onDidChangeParameters: () => ({ dispose() {} })
    })
    f.model.edit('SELECT 42;\nSELECT @missing')
    if (phase === 'unavailable') f.replies.push({ ok: false, error: 'Could not estimate this document' })
    f.tick()
    await f.settle()
    const before = f.service.getSnapshot().get(f.tab.id)
    expect(before?.phase).toBe(phase)
    f.replies.push(ok())
    const receipt = await f.service.approveStatement(f.tab.id, 'SELECT 42;', 'select', false, false, new AbortController().signal, () => true)
    expect(receipt?.current()).toBe(true)
    f.docs.events.emit({ type: 'query.finished', tabId: f.tab.id, queryId: 'q', summary: { job: { bytesProcessed: 42 } } as never })
    expect(f.service.getSnapshot().get(f.tab.id)).toEqual(before)
    f.service.dispose()
  })

  it('never changes a global warning setting during guarded approval and keeps the tab threshold choice', async () => {
    const f = fixture()
    const current = () => f.values['queryExecution.bigQuery.incompleteEstimateWarning'] === true
    const approve = () => f.service.approveStatement(f.tab.id, 'SELECT 1', 'select', false, false, new AbortController().signal, current)
    // Even a synthetic response carrying the hidden preference cannot change the reviewed settings.
    f.setAnswer({ run: true, dontAskAgain: true })
    f.replies.push(ok({ incomplete: 'lowerBound' }))
    expect((await approve())?.current()).toBe(true)
    expect(f.asked[0]).toMatchObject({ prompt: { kind: 'incomplete' }, hideOptOut: true })
    expect(current()).toBe(true)
    f.setAnswer({ run: true, dontAskAgain: true, scope: 'tab' })
    f.replies.push(ok({ bytesProcessed: 20 * GiB }))
    expect((await approve())?.current()).toBe(true)
    expect(f.asked[1]).toMatchObject({ prompt: { kind: 'threshold' }, tabScope: true })
    expect(f.asked[1]!.hideOptOut).toBeUndefined()
    expect(f.service.skipsInTab(f.tab.id, connectionId)).toBe(true)
    f.service.dispose()
  })

  it('requires a fresh positioned dry run even with display off, and expires the receipt at the next edit', async () => {
    const f = fixture({ 'queryExecution.bigQuery.showCost': 'bytes', 'textEditor.googleSql.dryRunDiagnostics': false })
    const signal = new AbortController().signal
    f.replies.push(ok(), ok())
    const approve = () => f.service.approveStatement(f.tab.id, 'SELECT 1', 'select', false, false, signal, () => true)
    const first = await approve()
    expect(first?.epoch).toBe(epoch)
    expect(first?.current()).toBe(true)
    const next = await approve()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(2)
    expect(f.api.bigQueryDryRun).toHaveBeenCalledWith({ connectionId, sessionId: f.tab.id, sql: 'SELECT 1', dataset: 'sales', hintEvidence: 'execute' })
    expect(first?.current()).toBe(false)
    expect(next?.current()).toBe(true)
    f.model.edit('SELECT 2')
    expect(next?.current()).toBe(false)
    f.service.dispose()
  })

  it('returns preview bytes without caching generated SQL for normal execution', async () => {
    const f = fixture()
    const sql = 'WITH c AS (SELECT 1 AS n) SELECT * FROM c LIMIT 7'
    f.replies.push(ok())
    const receipt = await f.service.approveStatement(f.tab.id, sql, 'select', true, false, new AbortController().signal, () => true, undefined, { generated: true })
    expect(receipt?.bytes).toBe(GiB)
    expect(f.service.estimateFor(f.tab.id, sql)).toBeUndefined()
    f.replies.push(ok({ incomplete: 'lowerBound', bytesPresent: false, bytesProcessed: 0 }))
    const incomplete = await f.service.approveStatement(f.tab.id, sql, 'select', true, false, new AbortController().signal, () => true, undefined, { generated: true })
    expect(f.asked).toHaveLength(1)
    expect(receipt?.current()).toBe(false)
    expect(incomplete?.current()).toBe(true)
    expect(incomplete?.bytes).toBeUndefined()
    f.service.dispose()
  })

  it.each(['refused', 'scheduled', 'checking'])('keeps %s source diagnostics independent of a generated CTE execution', async phase => {
    const f = fixture({ 'textEditor.googleSql.dryRunDiagnostics': true })
    const source = 'WITH c AS (SELECT 1 AS n) SELECT missing FROM c'
    const generated = 'WITH\nc AS (SELECT 1 AS n)\nSELECT * FROM `c` LIMIT 7;'
    const error = 'Unrecognized name: missing at [1:34]'
    const refusal = { ok: false, code: 'SQL_ERROR', error } as ApiResult<BigQueryDryRunResult>
    f.model.edit(source)
    if (phase !== 'scheduled') f.tick()
    if (phase === 'refused') {
      f.pending[0].resolve(refusal)
      await f.settle()
    }
    const state = () => f.service.getSnapshot().get(f.tab.id)
    const prior = state(), markers = f.markers.mock.calls.length
    expect(prior?.phase).toBe(phase === 'scheduled' ? undefined : phase)
    f.replies.push(ok())
    const receipt = await f.service.approveStatement(f.tab.id, generated, 'select', true, false, new AbortController().signal, () => true, undefined, { generated: true })
    expect(receipt?.current()).toBe(true)
    expect(state()).toBe(prior)
    f.docs.events.emit({ type: 'query.finished', tabId: f.tab.id, queryId: 'preview',
      summary: { job: { project: 'acme-analytics', jobId: 'j', bytesProcessed: 0 } } as never })
    expect(state()).toBe(prior)
    expect(f.markers).toHaveBeenCalledTimes(markers)
    if (phase === 'scheduled') f.tick()
    if (phase !== 'refused') {
      expect(f.pending).toHaveLength(1)
      f.pending[0].resolve(refusal)
      await f.settle()
    }
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(2)
    expect(f.api.bigQueryDryRun).toHaveBeenCalledWith(expect.objectContaining({ sql: source }))
    expect(state()).toEqual({ phase: 'refused', message: error })
    expect(f.service.status(f.tab.id)?.label).toBe('BigQuery: 1 error')
    expect(f.markers.mock.calls.at(-1)?.[2]).toEqual([expect.objectContaining({ startColumn: 34 })])
    f.service.dispose()
  })

  it('rejects failed, stale, incompatible or incomplete execution evidence without an approval', async () => {
    const f = fixture()
    const stop = new AbortController()
    const approve = () => f.service.approveStatement(f.tab.id, 'SELECT 1', 'select', false, false, stop.signal, () => true)
    for (const reply of [{ ok: false as const, error: 'no estimate' }, ok({ contextEpoch: undefined }), ok({ statementType: 'DELETE' }),
      ok({ faked: true }), ok({ inSession: true }), ok({ sessionFallback: true }), ok({ bytesPresent: false }), ok({ incomplete: 'script' })]) {
      f.replies.push(reply)
      expect(await approve()).toBeUndefined()
      expect(f.warning.mock.calls).toEqual([['Varia could not verify the BigQuery estimate. The statement was not run.']])
      f.warning.mockClear()
    }
    expect(f.asked).toEqual([])
    f.api.bigQueryDryRun.mockRejectedValueOnce(new Error('private diagnostic'))
    expect(await approve()).toBeUndefined()
    expect(f.warning.mock.calls).toEqual([['Varia could not verify the BigQuery estimate. The statement was not run.']])
    f.warning.mockClear()
    const stale = approve()
    f.model.edit('SELECT 2')
    f.pending[0].resolve({ ok: false, error: 'private diagnostic' })
    expect(await stale).toBeUndefined()
    const pending = approve()
    stop.abort()
    f.pending[1].resolve({ ok: false, error: 'private diagnostic' })
    expect(await pending).toBeUndefined()
    expect(f.warning).not.toHaveBeenCalled()
    f.service.dispose()
  })

  it('asks about an incomplete estimate once and denies a late answer', async () => {
    const f = fixture()
    const decision = deferred<CostPromptAnswer>()
    f.setAnswer(decision.promise)
    f.replies.push(ok({ incomplete: 'lowerBound' }))
    let current = true
    const pending = f.service.approveStatement(f.tab.id, 'SELECT 1', 'select', true, false, new AbortController().signal, () => current)
    await f.settle()
    expect(f.asked).toHaveLength(1)
    current = false
    decision.resolve({ run: true })
    expect(await pending).toBeUndefined()
    expect(f.asked).toHaveLength(1)
    // A stale approval cannot mark the next run's incomplete-estimate warning as seen.
    f.setAnswer({ run: false })
    f.replies.push(ok({ incomplete: 'lowerBound' }))
    expect(await f.service.approveStatement(f.tab.id, 'SELECT 1', 'select', true, false,
      new AbortController().signal, () => true)).toBeUndefined()
    expect(f.asked).toHaveLength(2)
    expect(f.warning).not.toHaveBeenCalled()
    f.service.dispose()
  })
  it('cannot turn repeated moot cost prompts into permission for a guarded statement', async () => {
    const f = fixture()
    f.setAnswer({ run: false, moot: true })
    f.replies.push(ok({ incomplete: 'lowerBound' }))
    expect(await f.service.approveStatement(f.tab.id, 'SELECT 1', 'select', true, false,
      new AbortController().signal, () => true)).toBeUndefined()
    expect(f.asked.length).toBeGreaterThan(1)
    f.service.dispose()
  })
  const enabled = () => ({ enabled: true, schema: true })

  it('requests and returns a validated schema only for opted-in editor dry runs', () => {
    const request = { connectionId, sql: 'SELECT 1', sessionId: connectionId, hintEvidence: 'schema' }
    expect(validateRequest('bigquery.dryRun', request)).toEqual(request)
    const remote = { connectionId, remote: { resultId: 1, generation: 1, kind: 'view' } }
    expect(() => validateRequest('bigquery.dryRun', { ...remote, hintEvidence: 'schema' })).toThrow()
    expect(() => validateRequest('bigquery.dryRun', { ...request, sql: request.sql.padEnd(250_001) })).toThrow()
    expect(() => validateResult('bigquery.dryRun', result, remote)).toThrow()
    expect(validateResult('bigquery.dryRun', result, request)).toEqual(result)
    expect(validateResult('bigquery.dryRun', result, { ...request, hintEvidence: 'estimate' })).not.toHaveProperty('schema')
    let deep: unknown = leaf
    for (let i = 0; i < 15; i++) deep = { ...schema[0], fields: [deep] }
    for (const invalid of [null, [], [deep], Array(1025).fill(leaf), Array(150).fill({ ...leaf, name: 'a'.repeat(300) }),
      [{ ...leaf, type: 'STRUCT' }], [{ ...leaf, name: 'bad\nname' }], [{ ...leaf, description: 'private' }],
      [{ ...leaf, type: 'UNKNOWN' }], [{ ...leaf, mode: 'OTHER' }], [leaf, { ...schema[0], fields: [null] }]]) {
      const answer = validateResult('bigquery.dryRun', { ...result, schema: invalid }, request)
      expect(answer).toMatchObject({ bytesProcessed: GiB, schemaComplete: false })
      expect(answer).not.toHaveProperty('schema')
    }
  })

  it('attests a repeated named parameter and drops evidence immediately after value-only changes, even when undone', async () => {
    const f = fixture({}, enabled, 'parameters'), owner = f.parameters!
    const sql = 'SELECT @label AS first, @LABEL AS second'
    f.model.edit(sql)
    owner.updateBinding(f.tab.id, 'named:label', { value: 'private-value' })
    f.replies.push(ok())
    f.tick()
    await f.settle()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(1)
    const request = f.api.bigQueryDryRun.mock.calls[0][0]
    expect(request).toMatchObject({ sql, hintEvidence: 'schema', parameters: [{ name: 'label', type: 'STRING', value: 'private-value' }] })
    expect(validateRequest('bigquery.dryRun', request)).toEqual(request)
    expect(request).not.toHaveProperty('proof')
    expect(f.evidence()).toEqual({ id: 1, kind: 'document', contextEpoch: epoch, bytesProcessed: GiB,
      schema, span: { start: 0, end: sql.length } })
    const revision = owner.parameterRevision(f.tab.id)!
    vi.spyOn(owner, 'parameterRevision').mockReturnValueOnce(revision + 1)
    expect(f.evidence()).toBeUndefined()
    owner.updateBinding(f.tab.id, 'named:label', { value: 'changed' })
    expect(f.evidence()).toBeUndefined()
    f.tick()
    owner.updateBinding(f.tab.id, 'named:label', { value: 'private-value' })
    f.pending[0].resolve(ok())
    await f.settle()
    expect(f.evidence()).toBeUndefined()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(2)
  })

  it.each(['scheduled', 'shown'])('keeps a newer %s binding diagnostic when Execute prices a parameter-free selection', async phase => {
    const f = fixture({}, enabled, 'parameters'), owner = f.parameters!, id = f.tab.id
    const selection = 'SELECT 1;', sql = selection + ' SELECT @p;'
    f.model.edit(sql)
    owner.updateBinding(id, 'named:p', { value: 'original' })
    const sent = owner.buildForSql(id, selection, { startLine: 1, startColumn: 1 }, 'observe')
    if (!sent.ok) throw new Error('Expected a parameter-free selection')
    // The user clears the second statement's binding while Execute is still in the safety gate.
    owner.clearTab(id)
    if (phase === 'shown') f.tick()
    const prior = f.service.getSnapshot().get(id)
    f.setAnswer({ run: false })
    f.replies.push(estimate(15 * GiB))
    expect(await f.service.beforeExecute(id, selection, undefined, undefined, undefined, undefined, sent)).toBe(false)
    expect(f.asked).toHaveLength(1)
    expect(f.service.getSnapshot().get(id)).toBe(prior)
    f.tick()
    await f.settle()
    expect(f.service.getSnapshot().get(id)).toMatchObject({ phase: 'parameters', unset: true })
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(1)
    const request = f.api.bigQueryDryRun.mock.calls[0][0]
    expect(request).toMatchObject({ sql: selection })
    expect(request).not.toHaveProperty('parameters')
    expect(request).not.toHaveProperty('bindingRevision')
    expect(request).not.toHaveProperty('hintEvidence')
  })

  it.each([
    { phase: 'scheduled', count: 1 }, { phase: 'estimate', count: 1 }, { phase: 'error', count: 1 },
    { phase: 'scheduled', count: 257 }, { phase: 'estimate', count: 257 }
  ])('keeps the new parameter diagnostic ($phase, $count occurrences) while Execute prices the original payload', async ({ phase, count }) => {
    const f = fixture({}, enabled, 'parameters'), owner = f.parameters!, sql = 'SELECT ' + Array(count).fill('@p').join(', ')
    const id = f.tab.id, chip = () => f.service.getSnapshot().get(id)
    f.model.edit(sql)
    owner.updateBinding(id, 'named:p', { value: 'original' })
    const sent = owner.buildForSql(id, sql, undefined, 'observe')
    if (!sent.ok) throw new Error('Expected bound parameters')
    if (count === 1) expect(sent.proof?.slots).toHaveLength(1)
    else {
      expect(sent.proof).toBeUndefined()
      expect(sent.bindingRevision).toBe(owner.parameterRevision(id))
    }
    // Execute has captured its wire, but the asynchronous safety check has not yet released it to the cost gate.
    owner.updateBinding(id, 'named:p', { value: 'current' })
    const refresh = async () => {
      f.replies.push(phase === 'error' ? { ok: false, code: 'SQL_ERROR', error: 'Invalid expression at [1:8]' } : ok({ bytesProcessed: 17 }))
      f.tick()
      await f.settle()
      expect(chip()?.phase).toBe(phase === 'error' ? 'refused' : 'estimate')
    }
    if (phase !== 'scheduled') await refresh()
    const prior = chip(), markers = f.markers.mock.calls.length, evidence = f.evidence()
    f.setAnswer({ run: phase !== 'scheduled' })
    const decision = f.service.beforeExecute(id, sql, undefined, undefined, undefined, undefined, sent)
    const request = f.api.bigQueryDryRun.mock.calls.at(-1)![0]
    expect(request).toMatchObject({ sql, parameters: [{ name: 'p', type: 'STRING', value: 'original' }] })
    expect(request).not.toHaveProperty('hintEvidence')
    expect(request).not.toHaveProperty('bindingRevision')
    f.pending[0].resolve(estimate(15 * GiB))
    expect(await decision).toBe(phase !== 'scheduled')
    expect(f.asked).toHaveLength(1)
    expect(f.evidence()).toBe(evidence)
    if (phase !== 'scheduled') {
      // Execution retires the inline evidence for the session, but its bytes belong to the older parameters.
      f.docs.events.emit({ type: 'query.finished', tabId: id, queryId: 'q', summary: { job: { bytesProcessed: 999 } } as never })
      expect(f.evidence()).toBeUndefined()
    }
    expect(chip()).toBe(prior)
    expect(f.markers.mock.calls).toHaveLength(markers)
    expect(f.service.estimateFor(id, sql, undefined, sent)).toBeUndefined()
    if (phase === 'scheduled') await refresh()
    expect(f.service.estimateFor(id, sql)).toBe(phase === 'error' ? undefined : 17)
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(2)
  })

  it('retires a pending preview on a value edit and refreshes only the document estimate after the pause', async () => {
    const f = fixture({}, enabled, 'parameters'), owner = f.parameters!, sql = 'SELECT @label'
    const id = f.tab.id, chip = () => f.service.getSnapshot().get(id)
    f.model.edit(sql)
    owner.updateBinding(id, 'named:label', { value: 'first' })
    f.replies.push(ok({ bytesProcessed: 10 }))
    f.tick()
    await f.settle()
    expect(chip()).toEqual({ phase: 'estimate', bytes: 10 })
    f.service.previewStatement(id, sql, undefined, 1, 1)
    owner.updateBinding(id, 'named:label', { value: 'next' })
    expect(chip()).toEqual({ phase: 'checking', last: { phase: 'estimate', bytes: 10 } })
    expect(f.service.estimateFor(id, sql)).toBeUndefined()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(2)

    f.replies.push(ok({ bytesProcessed: 20 }))
    f.tick()
    await f.settle()
    expect(f.api.bigQueryDryRun.mock.calls[2][0]).toMatchObject({ parameters: [{ name: 'label', value: 'next' }] })
    expect(chip()).toEqual({ phase: 'estimate', bytes: 20 })
    f.pending[0].resolve(ok({ bytesProcessed: 99 }))
    await f.settle()
    expect(chip()).toEqual({ phase: 'estimate', bytes: 20 })
    f.service.clearStatementPreview(id)
    expect(chip()).toEqual({ phase: 'estimate', bytes: 20 })
    expect(f.evidence()).toMatchObject({ kind: 'document', bytesProcessed: 20 })
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(3)
  })

  it('keeps a chip that asks for parameters while their values are typed, then estimates', async () => {
    const f = fixture({}, enabled, 'parameters'), owner = f.parameters!, id = f.tab.id
    f.model.edit('SELECT @region, @b')
    f.tick()
    await f.settle()
    const asks = f.service.getSnapshot().get(id)
    expect(asks).toMatchObject({ phase: 'parameters', unset: true })
    const seen: unknown[] = []
    onTestFinished(f.service.subscribe(() => { seen.push(f.service.getSnapshot().get(id)?.phase) }))
    for (const value of ['E', 'EU']) owner.updateBinding(id, 'named:region', { value })
    expect(f.service.getSnapshot().get(id)).toBe(asks)
    f.tick()
    await f.settle()
    expect(f.service.getSnapshot().get(id)).toMatchObject({ phase: 'parameters', unset: true })
    // The last value makes the query one that can be estimated.
    owner.updateBinding(id, 'named:b', { value: 'x' })
    expect(f.service.getSnapshot().get(id)).toEqual({ phase: 'checking' })
    f.replies.push(ok({ bytesProcessed: 10 }))
    f.tick()
    await f.settle()
    expect(f.service.getSnapshot().get(id)).toEqual({ phase: 'estimate', bytes: 10 })
    expect(seen).not.toContain(undefined)
  })

  it('drops the cached preview across a type change and back, even with diagnostics switched off', async () => {
    const f = fixture({}, enabled, 'parameters'), owner = f.parameters!, sql = 'SELECT ?'
    const id = f.tab.id
    f.model.edit(sql)
    owner.updateBinding(id, 'pos:0', { type: 'STRING', value: '42' })
    f.replies.push(ok({ bytesProcessed: 10 }))
    f.service.previewStatement(id, sql, undefined, 1, 1)
    await f.settle()
    expect(f.evidence()).toMatchObject({ kind: 'statement', bytesProcessed: 10 })
    f.values['textEditor.googleSql.dryRunDiagnostics'] = false
    f.notify()
    owner.updateBinding(id, 'pos:0', { type: 'INT64' })
    owner.updateBinding(id, 'pos:0', { type: 'STRING' })
    f.service.clearStatementPreview(id)
    f.tick()
    expect(f.service.getSnapshot().get(id)).toBeUndefined()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(1)
    f.replies.push(ok({ bytesProcessed: 20 }))
    expect(await f.service.beforeExecute(id, sql)).toBe(true)
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(2)
    expect(f.service.estimateFor(id, sql)).toBe(20)
  })

  it('uses a proved positional slice beyond the first page and never rebuilds its submitted payload for approval', async () => {
    const f = fixture({}, enabled, 'parameters'), owner = f.parameters!
    const prefix = 'SELECT ?;\r\n'.repeat(130), sql = 'SELECT ?'
    const map = [{ sourceStartLine: 131, effectiveStartLine: 1, lineCount: 1 }]
    f.model.edit(prefix + sql)
    owner.updateBinding(f.tab.id, 'pos:130', { type: 'INT64', value: '42' })
    f.replies.push(ok(), ok())
    f.service.previewStatement(f.tab.id, sql, map, 1, 131)
    await f.settle()
    expect(f.evidence()).toMatchObject({ kind: 'statement', span: { start: prefix.length, end: prefix.length + sql.length } })
    const built = owner.buildForSql(f.tab.id, sql, { startLine: 131, startColumn: 1, lineMap: map }, true)
    if (!built.ok) throw new Error('Expected exact positional bindings')
    expect(built.proof?.slots[0].ordinal).toBe(130)
    const resolve = vi.spyOn(owner, 'buildForSql')
    const approved = await f.service.approveStatement(f.tab.id, sql, 'select', false, false, new AbortController().signal, () => true, map, built)
    expect(approved?.current()).toBe(true)
    expect(approved?.bytes).toBe(GiB)
    expect(resolve).not.toHaveBeenCalled()
    const request = f.api.bigQueryDryRun.mock.calls[1][0]
    expect(request).toMatchObject({ sql, lineMap: map, hintEvidence: 'execute', parameters: [{ type: 'INT64', value: '42' }] })
    expect('parameters' in request && request.parameters).toBe(built.parameters)
    expect(request).not.toHaveProperty('proof')
    expect(request).not.toHaveProperty('signature')
    expect(f.service.estimateFor(f.tab.id, sql, undefined, built)).toBeUndefined()
    owner.updateBinding(f.tab.id, 'pos:130', { value: '43' })
    expect(approved?.current()).toBe(false)
  })

  it('cannot approve a repeated statement with another occurrence’s payload or a changed SQL slice', async () => {
    const f = fixture({}, enabled, 'parameters'), owner = f.parameters!, sql = 'SELECT ?;'
    f.model.edit(sql + ' ' + sql + '\n' + sql)
    owner.updateBinding(f.tab.id, 'pos:0', { value: 'first' })
    owner.updateBinding(f.tab.id, 'pos:1', { value: 'second' })
    owner.updateBinding(f.tab.id, 'pos:2', { value: 'third' })
    const built = owner.buildForSql(f.tab.id, sql, { startLine: 1, startColumn: 1 }, true)
    if (!built.ok) throw new Error('Expected exact positional bindings')
    const approve = (sourceStartLine: number, sourceStartColumn: number, text = sql) =>
      f.service.approveStatement(f.tab.id, text, 'select', false, false, new AbortController().signal, () => true,
        [{ effectiveStartLine: 1, sourceStartLine, sourceStartColumn, lineCount: 1 }], built)
    f.replies.push(ok())
    expect(await approve(1, sql.length + 2)).toBeUndefined()
    expect(await approve(2, 1)).toBeUndefined()
    expect(await approve(1, 1, 'SELECT ? + 1;')).toBeUndefined()
    expect(f.api.bigQueryDryRun).not.toHaveBeenCalled()
    expect((await approve(1, 1))?.current()).toBe(true)
  })

  it('requires complete, current proof for parameterized hints and approvals while leaving ordinary costs alone', async () => {
    const f = fixture({}, enabled, 'parameters'), owner = f.parameters!, sql = 'SELECT ? + ?'
    f.model.edit(sql)
    owner.updateBinding(f.tab.id, 'pos:0', { type: 'INT64', value: '1' })
    owner.updateBinding(f.tab.id, 'pos:1', { type: 'INT64', value: '2' })
    const built = owner.buildForSql(f.tab.id, sql, undefined, true)
    if (!built.ok || !built.proof) throw new Error('Expected exact positional bindings')
    const { revision, origin, slots: [a, b] } = built.proof
    const approve = (proof?: typeof built.proof) => f.service.approveStatement(f.tab.id, sql, 'select', false, false,
      new AbortController().signal, () => true, undefined, { parameters: built.parameters, proof })
    for (const proof of [undefined, { revision: revision + 1, origin, slots: [a, b] }, ...[
      [a], [a, a], [a, { ...b, ordinal: a.ordinal }], [a, { ...b, ordinal: 5 }],
      [{ ...a, ordinal: 3 }, { ...b, ordinal: 4 }], [a, { ...b, array: true }], [a, { ...b, start: b.start - 1 }]
    ].map(slots => ({ revision, origin, slots }))]) expect(await approve(proof)).toBeUndefined()
    expect(f.api.bigQueryDryRun).not.toHaveBeenCalled()
    f.replies.push(ok())
    const resolve = vi.spyOn(owner, 'buildForSql')
    expect(await f.service.beforeExecute(f.tab.id, sql, undefined, undefined, undefined, undefined, { ...built, proof: undefined })).toBe(true)
    expect(resolve).not.toHaveBeenCalled()
    expect(f.api.bigQueryDryRun.mock.calls[0][0]).not.toHaveProperty('hintEvidence')
    expect(f.evidence()).toBeUndefined()
    expect(f.service.estimateFor(f.tab.id, sql, undefined, built)).toBe(GiB)
    const decision = deferred<CostPromptAnswer>()
    f.setAnswer(decision.promise)
    f.replies.push(ok({ bytesProcessed: 15 * GiB }))
    const pending = approve(built.proof)
    await f.settle()
    expect(f.asked).toHaveLength(1)
    owner.updateBinding(f.tab.id, 'pos:1', { value: '3' })
    decision.resolve({ run: true })
    expect(await pending).toBeUndefined()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(2)
  })

  it('publishes only a value-free projection for the right model with no new dry runs or gate changes', async () => {
    const f = fixture({}, enabled), listener = vi.fn()
    const stop = f.service.subscribeHintEvidence(listener)
    expect(f.api.bigQueryDryRun).not.toHaveBeenCalled()
    const sql = "SELECT 'private text; ?' AS items; -- comment"
    f.model.edit(sql)
    f.replies.push(ok({ bytesProcessed: 15 * GiB, incomplete: 'lowerBound' }))
    f.tick()
    await f.settle()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledWith({ connectionId, sessionId: f.tab.id, sql, dataset: 'sales', hintEvidence: 'schema' })
    expect(f.evidence()).toEqual({ id: 1, kind: 'document', contextEpoch: epoch, bytesProcessed: 15 * GiB, incomplete: 'lowerBound',
      schema, span: { start: 0, end: sql.length } })
    expect(f.service.hintEvidence(f.tab.id, {} as never)).toBeUndefined()
    expect(listener).toHaveBeenCalledWith(f.tab.id)
    f.setAnswer({ run: false })
    expect(await f.service.beforeExecute(f.tab.id, sql)).toBe(false)
    expect(f.asked[0].prompt.kind).toBe('threshold')
    expect(f.evidence()).toBeUndefined()
    expect(listener).toHaveBeenCalledTimes(2)
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(1)
    stop()
    f.service.dispose()
  })

  it('retires editor evidence immediately when Execute skips a whitespace selection', async () => {
    const f = fixture({}, enabled, 'queries')
    const sql = 'SELECT 1 AS items'
    f.model.edit(sql)
    f.replies.push(ok())
    f.tick()
    await f.settle()
    expect(f.evidence()?.schema).toEqual(schema)
    const changed = vi.fn()
    f.service.subscribeHintEvidence(changed)
    vi.spyOn(f.docs.documents, 'getExecuteText').mockReturnValue({ sql: ' ', startLine: 1, startColumn: 7 })
    const skipped = f.runs!.execute(f.tab.id)
    expect(changed).toHaveBeenCalledExactlyOnceWith(f.tab.id)
    expect(f.evidence()).toBeUndefined()
    await skipped
    expect(changed).toHaveBeenCalledOnce()
    expect(f.execute).not.toHaveBeenCalled()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledOnce()
    expect(f.service.estimateFor(f.tab.id, sql)).toBe(GiB)
    f.service.dispose()
    f.runs!.dispose()
  })

  it('keeps a completed estimate when schema visibility changes without resurrecting discarded fields', async () => {
    const options = enabled()
    const f = fixture({}, () => options)
    f.model.edit('SELECT 1 AS items')
    f.replies.push(ok({ bytesProcessed: 20 * GiB }))
    f.tick()
    await f.settle()
    expect(f.evidence()?.schema).toEqual(schema)
    options.schema = false
    f.service.reconcileHintOptions(f.tab.id)
    expect(f.evidence()?.bytesProcessed).toBe(20 * GiB)
    expect(f.evidence()).not.toHaveProperty('schema')
    options.schema = true
    f.notify()
    expect(f.evidence()?.bytesProcessed).toBe(20 * GiB)
    expect(f.evidence()).not.toHaveProperty('schema')
    f.setAnswer({ run: false })
    expect(await f.service.beforeExecute(f.tab.id, 'SELECT 1 AS items')).toBe(false)
    expect(f.asked[0].prompt).toMatchObject({ kind: 'threshold', bytes: 20 * GiB })
    expect(f.api.bigQueryDryRun).toHaveBeenCalledOnce()
    f.service.dispose()
  })

  it('revokes in-flight claims on revision, session, defaults, connection and mute changes, even if reversed', async () => {
    const options = enabled()
    const f = fixture({}, () => options)
    const change = (apply: () => void, undo: () => void) => { apply(); f.notify(); undo(); f.notify() }
    for (const invalidate of [
      () => change(() => { options.enabled = false }, () => { options.enabled = true }),
      () => change(() => { options.schema = false }, () => { options.schema = true }),
      () => change(() => { f.values['textEditor.googleSql.dryRunDiagnostics'] = false }, () => { f.values['textEditor.googleSql.dryRunDiagnostics'] = true }),
      () => change(() => f.docs.documents.update(f.tab.id, { bigQueryMode: 'fresh' }), () => f.docs.documents.update(f.tab.id, { bigQueryMode: 'session' })),
      () => change(() => f.docs.documents.update(f.tab.id, { database: 'other' }), () => f.docs.documents.update(f.tab.id, { database: 'sales' })),
      () => change(() => { Object.assign(f.connection.options, { project: 'test-prj', location: 'EU' }) }, () => { Object.assign(f.connection.options, { project: 'acme-analytics', location: undefined }) }),
      () => change(() => { Object.assign(f.connection, { generation: 2 }) }, () => { Object.assign(f.connection, { generation: 1 }) }),
      () => { f.queryState({ resettingBigQuery: true }); f.queryState({}) },
      () => { f.docs.events.emit({ type: 'session.ended', tabId: f.tab.id }) },
      () => { f.docs.events.emit({ type: 'query.started', tabId: f.tab.id, queryId: 'job' }) },
      () => f.model.edit('SELECT changed')
    ]) {
      f.model.edit('SELECT 1')
      f.tick()
      invalidate()
      f.pending.at(-1)!.resolve(ok())
      await f.settle()
      expect(f.evidence()).toBeUndefined()
    }
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(11)
  })

  it('withholds evidence on conflicting targets and on same-handle binding changes', async () => {
    const f = fixture({}, enabled)
    f.docs.documents.update(f.tab.id, { targetId: 'other-target' })
    f.model.edit('SELECT 1')
    f.replies.push(ok())
    f.tick()
    await f.settle()
    expect(f.api.bigQueryDryRun.mock.calls[0][0]).not.toHaveProperty('hintEvidence')
    expect(f.service.getSnapshot().get(f.tab.id)).toMatchObject({ phase: 'estimate', bytes: GiB })
    expect(f.evidence()).toBeUndefined()
    f.docs.documents.update(f.tab.id, { targetId: f.connection.targetId })
    f.model.edit('SELECT 2')
    f.tick()
    expect(f.api.bigQueryDryRun.mock.calls[1][0]).toHaveProperty('hintEvidence', 'schema')
    f.connections.bindingRevision.mockReturnValue(2)
    f.pending[0].resolve(ok())
    await f.settle()
    expect(f.evidence()).toBeUndefined()
    f.model.edit('SELECT 3')
    f.replies.push(ok())
    f.tick()
    await f.settle()
    expect(f.evidence()?.schema).toEqual(schema)
    Object.assign(f.connection, { bindingRevision: 3 })
    expect(f.evidence()).toBeUndefined()
    f.service.dispose()
  })

  it.each([false, true])('does not lend optional schema or context to execution approval (edited = %s)', async edited => {
    const prompt = vi.spyOn(dryRun, 'costPrompt')
    const f = fixture({}, enabled)
    try {
      const run = f.service.beforeExecute(f.tab.id, 'SELECT 1')
      expect(f.api.bigQueryDryRun.mock.calls[0][0]).toHaveProperty('hintEvidence', 'schema')
      if (edited) f.model.edit('SELECT 2')
      f.pending[0].resolve(ok({ bytesProcessed: 20 * GiB }))
      expect(await run).toBe(true)
      expect(prompt.mock.calls[0][0]).toEqual({ bytesProcessed: 20 * GiB, statementType: 'SELECT' })
      expect(f.asked[0].prompt).toMatchObject({ kind: 'threshold', bytes: 20 * GiB })
      expect(f.evidence()?.schema).toEqual(edited ? undefined : schema)
    } finally {
      prompt.mockRestore()
      f.service.dispose()
    }
  })

  it('binds execution slices to a proven session and withholds a canceled completion', async () => {
    const f = fixture({}, enabled)
    const state = { bigQuerySession: { connectionId, info: { tempTables: [], tempTableCount: 0, transaction: 'none' as const } } }
    f.queryState(state)
    f.model.edit('SELECT 2; SELECT 3')
    f.replies.push(ok({ inSession: true }))
    expect(await f.service.beforeExecute(f.tab.id, 'SELECT 3', { line: 1, column: 11 })).toBe(true)
    expect(f.evidence()).toMatchObject({ kind: 'execution', span: { start: 10, end: 18 }, schema })
    f.queryState({ bigQuerySession: { ...state.bigQuerySession } })
    expect(f.evidence()).toBeUndefined()
    const controller = new AbortController()
    const pending = f.service.beforeExecute(f.tab.id, 'SELECT 2', { line: 1, column: 1 }, controller.signal)
    controller.abort()
    f.pending[0].resolve(ok({ inSession: true }))
    expect(await pending).toBe(false)
    expect(f.evidence()).toBeUndefined()
  })

  it('proves an adjacent delimiter without extending the execution slice or accepting a comment', async () => {
    for (const [selected, after, extra] of [
      ['SELECT 1', '; SELECT 2', 1],
      ['SELECT 1', ' \r\n; SELECT 2', 4],
      ['SELECT 1', '0; SELECT 2', 0],
      ['SELECT 1', ' FROM orders;', 0],
      ['SELECT 1 -- comment', '; SELECT 2', 0],
      ['SELECT 1;', '; SELECT 2', 0]
    ] as const) {
      const f = fixture({}, enabled)
      f.model.edit(selected + after)
      f.replies.push(ok())
      expect(await f.service.beforeExecute(f.tab.id, selected)).toBe(true)
      expect(f.api.bigQueryDryRun.mock.calls[0][0]).toMatchObject({ sql: selected })
      expect(f.evidence()?.span).toEqual({ start: 0, end: selected.length, ...extra ? { terminatorEnd: selected.length + extra } : {} })
      f.service.dispose()
    }
  })

  it.each(['close', 'edit', 'session', 'settings', 'replacement'] as const)('holds only the inspected preview across blur until %s', async change => {
    const f = fixture({}, enabled)
    const id = f.tab.id, model = f.docs.documents.getModel(id)!
    f.model.edit('SELECT 1; SELECT 2')
    f.replies.push(ok())
    f.service.previewStatement(id, 'SELECT 1;', undefined, 1, 1)
    await f.settle()
    const estimate = f.evidence()!
    expect(estimate.kind).toBe('statement')
    expect(f.service.holdStatementEstimate(id, model, { ...estimate })).toBeUndefined()
    const list = f.service.holdStatementEstimate(id, model, estimate)!
    f.service.clearStatementPreview(id)
    expect(f.service.getSnapshot().get(id)).toBeUndefined()
    expect(f.evidence()).toBe(estimate)
    const details = f.service.holdStatementEstimate(id, model, estimate)!
    list()
    expect(f.evidence()).toBe(estimate)
    if (change === 'close') details()
    if (change === 'edit') f.model.edit('SELECT 3')
    if (change === 'session') f.docs.events.emit({ type: 'session.ended', tabId: id })
    if (change === 'settings') { f.values['textEditor.googleSql.dryRunDiagnostics'] = false; f.notify() }
    if (change === 'replacement') {
      f.replies.push(ok({ bytesProcessed: 99 }))
      f.service.previewStatement(id, 'SELECT 2', undefined, 11, 1)
    }
    expect(f.evidence()).toBeUndefined()
    await f.settle()
    details()
    if (change === 'replacement') expect(f.evidence()?.bytesProcessed).toBe(99)
    else expect(f.evidence()).toBeUndefined()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(change === 'replacement' ? 2 : 1)
    f.service.dispose()
  })

  it('keeps a pending statement ticket while the edit debounce diagnoses the script', async () => {
    const f = fixture({}, enabled)
    const id = f.tab.id
    f.model.edit('SELECT bad; SELECT 2')
    f.service.previewStatement(id, 'SELECT 2', undefined, 13, 1)
    f.tick()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(2)
    expect(f.api.bigQueryDryRun.mock.calls[0][0]).toMatchObject({ sql: 'SELECT 2', hintEvidence: 'schema' })
    expect(f.api.bigQueryDryRun.mock.calls[1][0]).toMatchObject({ sql: 'SELECT bad; SELECT 2' })
    f.pending[1].resolve({ ok: false, code: 'SQL_ERROR', error: 'Unrecognized name: bad at [1:8]' })
    await f.settle()
    f.pending[0].resolve(ok())
    await f.settle()
    expect(f.evidence()).toMatchObject({ kind: 'statement', span: { start: 12, end: 20 }, bytesProcessed: GiB })
    expect(f.service.getSnapshot().get(id)).toEqual({ phase: 'estimate', bytes: GiB })
    f.service.clearStatementPreview(id)
    expect(f.evidence()).toBeUndefined()
    expect(f.service.getSnapshot().get(id)).toMatchObject({ phase: 'refused' })
    expect(f.markers).toHaveBeenLastCalledWith(expect.anything(), dryRunMarkerOwner,
      [expect.objectContaining({ startLineNumber: 1, startColumn: 8 })])
    f.service.dispose()
  })

  it('updates the document estimate without replacing a statement still open in the inspector', async () => {
    const f = fixture({}, enabled)
    const id = f.tab.id, sql = 'SELECT 2'
    f.model.edit(sql)
    f.service.previewStatement(id, sql, undefined, 1, 1)
    f.pending[0].resolve(ok())
    await f.settle()
    const preview = f.evidence()!
    const release = f.service.holdStatementEstimate(id, f.docs.documents.getModel(id)!, preview)!
    f.service.clearStatementPreview(id)
    const changed = vi.fn()
    f.service.subscribeHintEvidence(changed)
    f.tick()
    expect(f.evidence()).toBe(preview)
    expect(f.api.bigQueryDryRun.mock.calls[1][0]).not.toHaveProperty('hintEvidence')
    f.pending[1].resolve(estimate(2 * GiB))
    await f.settle()
    expect(f.service.getSnapshot().get(id)).toEqual({ phase: 'estimate', bytes: 2 * GiB })
    expect(f.service.estimateFor(id, sql)).toBe(2 * GiB)
    expect(f.evidence()).toBe(preview)
    expect(changed).not.toHaveBeenCalled()
    release()
    expect(changed).toHaveBeenCalledExactlyOnceWith(id)
    expect(f.evidence()).toBeUndefined()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(2)
    f.service.dispose()
  })

  it('requires the latest issue and the exact occurrence, even if the published chip cache matches the text', async () => {
    const f = fixture({}, enabled)
    const sql = 'SELECT 2'
    f.model.edit(sql + ';\r\n  ' + sql)
    f.tick()
    const map = [{ effectiveStartLine: 1, sourceStartLine: 2, sourceStartColumn: 3, lineCount: 1 }]
    f.service.previewStatement(f.tab.id, sql, map, 3, 2)
    f.pending[1].resolve(ok({ bytesProcessed: 20 }))
    await f.settle()
    expect(f.evidence()).toMatchObject({ kind: 'statement', span: { start: 13, end: 21 }, bytesProcessed: 20 })
    f.pending[0].resolve(ok({ bytesProcessed: 10 }))
    await f.settle()
    expect(f.evidence()?.bytesProcessed).toBe(20)
    f.service.clearStatementPreview(f.tab.id)
    expect(f.evidence()).toBeUndefined()
    f.service.previewStatement(f.tab.id, sql, undefined, 1, 1)
    expect(f.evidence()).toBeUndefined()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(2)
  })

  it('suppresses scripts, synthetic preambles, invalid maps, bindings and oversized text while keeping the normal requests', async () => {
    const f = fixture({}, enabled)
    for (const sql of ['SELECT 1; SELECT 2', 'SELECT ?', 'SELECT @id', 'DECLARE n INT64; SELECT n', 'SELECT 1'.padEnd(250_001)]) {
      f.model.edit(sql)
      f.replies.push(ok())
      f.tick()
      await f.settle()
      expect(f.evidence()).toBeUndefined()
    }
    f.model.edit('SELECT 1')
    f.replies.push(ok(), ok())
    f.service.previewStatement(f.tab.id, 'SELECT 1', [{ effectiveStartLine: 1, sourceStartLine: 2, lineCount: 1 }], 1, 1)
    await f.settle()
    await f.service.beforeExecute(f.tab.id, 'SELECT 2')
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(7)
    for (const [request] of f.api.bigQueryDryRun.mock.calls) expect(request).not.toHaveProperty('hintEvidence')
    expect(f.evidence()).toBeUndefined()
  })

  it('renders neither absent nor simulated bytes and suppresses fallback or context-mismatched estimates', async () => {
    const f = fixture({}, () => ({ enabled: true, schema: false }))
    const receive = async (extra: Partial<BigQueryDryRunResult>) => {
      f.model.edit('SELECT 0')
      f.replies.push(ok(extra))
      f.tick()
      await f.settle()
      expect(f.api.bigQueryDryRun.mock.calls.at(-1)![0]).toMatchObject({ hintEvidence: 'estimate' })
      return f.evidence()
    }
    expect(await receive({ bytesProcessed: 0 })).toMatchObject({ bytesProcessed: 0 })
    expect(f.evidence()).not.toHaveProperty('schema')
    expect(await receive({ bytesPresent: false })).not.toHaveProperty('bytesProcessed')
    expect(await receive({ faked: true })).toMatchObject({ faked: true })
    expect(f.evidence()).not.toHaveProperty('bytesProcessed')
    for (const invalid of [{ fallback: true }, { sessionFallback: true }, { inSession: true }, { contextEpoch: 'unsafe provider id' },
      { incomplete: 'script' }, { statementType: 'SCRIPT' }] as const) expect(await receive(invalid)).toBeUndefined()
    f.docs.documents.update(f.tab.id, { bigQueryMode: 'fresh' })
    expect(await receive({})).toBeUndefined()
    expect(await receive({ contextEpoch: epoch.slice(0, 32) })).toMatchObject({ bytesProcessed: GiB })
    expect(f.api.bigQueryDryRun.mock.calls.at(-1)![0]).not.toHaveProperty('sessionId')
  })
})

describe('dry-run diagnostics', () => {
  it('dry-runs only after an edit and a pause, then shows the estimate and clears markers', async () => {
    const f = fixture()
    // Opening or restoring a tab runs nothing, not even a free estimate the user did not ask for.
    expect(f.timers).toHaveLength(0)
    expect(f.api.bigQueryDryRun).not.toHaveBeenCalled()
    f.model.edit('SELECT * FROM orders')
    expect(f.api.bigQueryDryRun).not.toHaveBeenCalled()
    f.replies.push(estimate(GiB))
    f.tick()
    await f.settle()
    // The tab's id goes along, so text using the tab's temp tables estimates in its BigQuery session once it has one.
    expect(f.api.bigQueryDryRun).toHaveBeenCalledWith({ connectionId, sql: 'SELECT * FROM orders', dataset: 'sales', sessionId: f.tab.id })
    expect(f.service.getSnapshot().get(f.tab.id)).toEqual({ phase: 'estimate', bytes: GiB })
    expect(f.markers).toHaveBeenLastCalledWith(expect.anything(), dryRunMarkerOwner, [])
    expect(f.service.status(f.tab.id)?.label).toBe('BigQuery: no issues')
  })
  it('dry-runs a Fresh each run tab outside its session, as its next run will be', async () => {
    const f = fixture()
    f.docs.documents.update(f.tab.id, { bigQueryMode: 'fresh' })
    f.model.edit('SELECT * FROM orders')
    f.replies.push(estimate(GiB))
    f.tick()
    await f.settle()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledWith({ connectionId, sql: 'SELECT * FROM orders', dataset: 'sales' })
  })
  it("marks a refused query at BigQuery's [line:column], on the word there", async () => {
    const f = fixture()
    f.model.edit('SELECT\n  SUM(order_totl) AS revenue\nFROM orders')
    f.replies.push({ ok: false, code: 'SQL_ERROR', error: 'Unrecognized name: order_totl; Did you mean order_total? at [2:7]' } as ApiResult<BigQueryDryRunResult>)
    f.tick()
    await f.settle()
    const [, owner, list] = f.markers.mock.calls.at(-1)!
    expect(owner).toBe(dryRunMarkerOwner)
    expect(list).toEqual([expect.objectContaining({ startLineNumber: 2, startColumn: 7, endLineNumber: 2, endColumn: 17, severity: 8, source: 'BigQuery dry run' })])
    expect(f.service.getSnapshot().get(f.tab.id)).toMatchObject({ phase: 'refused' })
    expect(f.service.status(f.tab.id)?.label).toBe('BigQuery: 1 error')
  })
  it('keeps one dry run in flight per document, and the latest text wins', async () => {
    const f = fixture()
    f.model.edit('SELECT 1 AS a')
    f.tick()
    await f.settle()
    f.model.edit('SELECT 2 AS b')
    f.tick()
    await f.settle()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(1)
    f.pending[0].resolve(estimate(5))
    await f.settle()
    // The first answer is for older text: dropped, and the newer text is dry-run next.
    expect(f.service.getSnapshot().get(f.tab.id)).toEqual({ phase: 'checking' })
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(2)
    expect(f.api.bigQueryDryRun.mock.calls[1][0]).toMatchObject({ sql: 'SELECT 2 AS b' })
    f.pending[1].resolve(estimate(7))
    await f.settle()
    expect(f.service.getSnapshot().get(f.tab.id)).toEqual({ phase: 'estimate', bytes: 7 })
  })
  it('keeps the last figure while it estimates again, and drops it when no dry run will come', async () => {
    const f = fixture(), chip = () => f.service.getSnapshot().get(f.tab.id), last = { phase: 'estimate', bytes: 5 }
    f.model.edit('SELECT 1 AS a')
    f.replies.push(estimate(5))
    f.tick()
    await f.settle()
    f.model.edit('SELECT 2 AS b')
    f.tick()
    await f.settle()
    expect(chip()).toEqual({ phase: 'checking', last })
    // The next edit's answer replaces one for older text; the figure stays through both.
    f.model.edit('SELECT 3 AS c')
    f.pending[0].resolve(estimate(6))
    await f.settle()
    expect(chip()).toEqual({ phase: 'checking', last })
    await f.service['deps'].settings.choose('textEditor.googleSql.dryRunDiagnostics', false)
    await f.settle()
    expect(chip()).toBeUndefined()
  })
  it('says that a query too long for a dry run has no estimate when it is executed, rather than estimating on or showing an older figure', async () => {
    for (const estimating of [true, false]) {
      const f = fixture(), chip = () => f.service.getSnapshot().get(f.tab.id), long = `SELECT 1 -- ${'x'.repeat(dryRunLimits.characters)}`
      f.model.edit('SELECT 1 AS a')
      f.replies.push(estimate(5))
      f.tick()
      await f.settle()
      if (estimating) { f.model.edit('SELECT 2 AS b'); f.tick(); await f.settle() }
      f.model.edit(long)
      f.pending.shift()?.resolve(estimate(6))
      await f.settle()
      expect(chip()?.phase).toBe(estimating ? 'checking' : 'estimate')
      const calls = f.api.bigQueryDryRun.mock.calls.length
      expect(await f.service.beforeExecute(f.tab.id, long)).toBe(true)
      f.tick()
      await f.settle()
      expect(chip()).toEqual({ phase: 'unavailable', message: expect.stringContaining('Dry runs are limited to') })
      expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(calls)
    }
  })
  it('draws the last figure dimmed while it estimates again, and says so', () => {
    const settings = { 'queryExecution.bigQuery.costPrompt': true, 'queryExecution.bigQuery.costThreshold': 10, 'queryExecution.bigQuery.showCost': 'bytes' } as const
    const last = { phase: 'estimate', bytes: 5 * GiB } as const
    expect(costChip({ phase: 'checking', last }, settings)).toMatchObject({ tone: 'neutral', label: 'Estimating…', figure: costChip(last, settings).label, icon: 'loading', title: expect.stringContaining('The figure is the last one.') })
    expect(costChip({ phase: 'checking' }, settings)).toMatchObject({ tone: 'running', label: 'Estimating…' })
    expect(costChip({ phase: 'checking' }, settings).figure).toBeUndefined()
  })
  it('sends nothing while the setting is off or the tab is not connected', async () => {
    const off = fixture({ 'textEditor.googleSql.dryRunDiagnostics': false })
    off.model.edit('SELECT 3')
    expect(off.timers).toHaveLength(0)
    const lost = fixture()
    lost.setLive(false)
    lost.docs.documents.update(lost.tab.id, { database: 'other' })
    lost.model.edit('SELECT 4')
    lost.tick()
    await lost.settle()
    expect(off.api.bigQueryDryRun).not.toHaveBeenCalled()
    expect(lost.api.bigQueryDryRun).not.toHaveBeenCalled()
  })
  it('clears the estimate and markers when the dataset changes, without dry-running', async () => {
    const f = fixture()
    f.model.edit('SELECT 5')
    f.replies.push(estimate(GiB))
    f.tick()
    await f.settle()
    f.docs.documents.update(f.tab.id, { database: 'archive' })
    expect(f.service.getSnapshot().get(f.tab.id)).toBeUndefined()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(1)
  })
  it('drops the dry run an edit queued behind one in flight when the dataset changes or the setting goes off', async () => {
    for (const change of ['dataset', 'setting'] as const) {
      const f = fixture()
      f.model.edit('SELECT 1')
      f.tick()
      f.model.edit('SELECT 2')
      f.tick()
      if (change === 'dataset') f.docs.documents.update(f.tab.id, { database: 'archive' })
      else await f.service['deps'].settings.choose('textEditor.googleSql.dryRunDiagnostics', false)
      f.pending.shift()!.resolve(estimate(GiB))
      await f.settle()
      await f.settle()
      expect(f.api.bigQueryDryRun, change).toHaveBeenCalledTimes(1)
    }
  })
  it('does not stay on "checking" when a value changes during a dry run and the setting then goes off', async () => {
    const f = fixture({}, undefined, 'parameters'), chip = () => f.service.getSnapshot().get(f.tab.id)
    const type = (value: string) => f.parameters!.updateBinding(f.tab.id, 'pos:0', { value })
    f.model.edit('SELECT ?')
    type('1')
    f.tick()
    await f.settle()
    expect(chip()?.phase).toBe('checking')
    type('2')
    await f.service['deps'].settings.choose('textEditor.googleSql.dryRunDiagnostics', false)
    // The one in flight still answers; its answer is for the old value.
    expect(chip()?.phase).toBe('checking')
    f.pending.shift()!.resolve(estimate(GiB))
    await f.settle()
    expect(chip()).toBeUndefined()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(1)
  })
  it('does not stay on "checking" when an edit drops the answer and no dry run follows', async () => {
    const f = fixture({ 'textEditor.googleSql.dryRunDiagnostics': false })
    const run = f.service.beforeExecute(f.tab.id, 'SELECT 1')
    expect(f.service.getSnapshot().get(f.tab.id)).toEqual({ phase: 'checking' })
    f.model.edit('SELECT 2')
    f.pending.shift()!.resolve(estimate(GiB))
    await run
    expect(f.service.getSnapshot().get(f.tab.id)).toBeUndefined()
    expect(f.service.status(f.tab.id)).toBeUndefined()
  })
})

describe('the estimate before Execute', () => {
  it('reuses the diagnostics estimate for the same text, and runs without asking under the threshold', async () => {
    const f = fixture()
    f.model.edit('SELECT 6')
    f.replies.push(estimate(GiB))
    f.tick()
    await f.settle()
    await expect(f.service.beforeExecute(f.tab.id, 'SELECT 6')).resolves.toBe(true)
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(1)
    expect(f.asked).toHaveLength(0)
  })
  it("shows a statement's held estimate when Execute drops the dry run the chip was waiting for", async () => {
    const f = fixture(), chip = () => f.service.getSnapshot().get(f.tab.id)
    f.replies.push(estimate(20 * GiB))
    f.service.previewStatement(f.tab.id, 'SELECT 1')
    await f.settle()
    f.service.clearStatementPreview(f.tab.id)
    f.model.edit('SELECT 1; SELECT 2')
    f.tick()
    f.model.edit('SELECT 1; SELECT 3')
    f.pending.shift()!.resolve(estimate(6))
    await f.settle()
    expect(chip()?.phase).toBe('checking')
    f.setAnswer({ run: false })
    await expect(f.service.beforeExecute(f.tab.id, 'SELECT 1')).resolves.toBe(false)
    expect(chip()).toEqual({ phase: 'estimate', bytes: 20 * GiB })
    // Also with that dry run still out: its answer is for other text.
    f.model.edit('SELECT 1; SELECT 4')
    f.tick()
    expect(chip()?.phase).toBe('checking')
    await f.service.beforeExecute(f.tab.id, 'SELECT 1')
    f.pending.shift()!.resolve(estimate(7))
    await f.settle()
    expect(chip()).toEqual({ phase: 'estimate', bytes: 20 * GiB })
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(3)
  })
  it('dry-runs first when there is no estimate, dropping a pending diagnostics run, and asks above the threshold', async () => {
    const f = fixture()
    f.model.edit('SELECT * FROM events')
    expect(f.timers).toHaveLength(1)
    f.replies.push(estimate(1.41 * 2 ** 40))
    f.setAnswer({ run: false })
    await expect(f.service.beforeExecute(f.tab.id, 'SELECT * FROM events')).resolves.toBe(false)
    expect(f.asked).toEqual([expect.objectContaining({ prompt: { kind: 'threshold', bytes: 1.41 * 2 ** 40 }, connection: 'acme-analytics', thresholdBytes: 10 * GiB, prices: true })])
    // The prompt names its tab, so it shows over that query's editor, in its window.
    expect(f.asked[0]?.tabId).toBe(f.tab.id)
    f.tick()
    await f.settle()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(1)
  })
  it("asks Script As › CREATE's prompts for its estimate, and sends Options' cap only when the connection has none of its own", async () => {
    const bytes = (value: number) => ({ bytesProcessed: value })
    const f = fixture()
    f.setAnswer({ run: true })
    await expect(f.service.beforeScript(connectionId, bytes(20 * GiB))).resolves.toMatchObject({ run: true })
    expect(f.asked).toEqual([expect.objectContaining({ prompt: { kind: 'threshold', bytes: 20 * GiB }, connection: 'acme-analytics' })])
    // No tab owns it: it shows over the main window.
    expect(f.asked[0]).not.toHaveProperty('tabId')
    f.setAnswer({ run: false })
    await expect(f.service.beforeScript(connectionId, bytes(20 * GiB))).resolves.toMatchObject({ run: false })
    // An aborted prompt or a lost connection runs nothing.
    const aborted = new AbortController(); aborted.abort()
    await expect(f.service.beforeScript(connectionId, bytes(20 * GiB), aborted.signal)).resolves.toMatchObject({ run: false })
    f.setLive(false)
    await expect(f.service.beforeScript(connectionId, bytes(1024))).resolves.toEqual({ run: false })
    expect(f.asked).toHaveLength(2)
    // Options' cap goes with a small estimate's run, unasked, when the connection has no cap of its own.
    const capped = fixture({ 'queryExecution.bigQuery.maximumBytesBilled': 2 } as never)
    await expect(capped.service.beforeScript(connectionId, bytes(1024))).resolves.toEqual({ run: true, maximumBytesBilled: 2 * GiB })
    expect(capped.asked).toHaveLength(0)
  })
  it("never asks again for a connection the user opted out of", async () => {
    const f = fixture()
    f.replies.push(estimate(20 * GiB), estimate(20 * GiB))
    f.setAnswer({ run: true, dontAskAgain: true })
    await expect(f.service.beforeExecute(f.tab.id, 'SELECT big')).resolves.toBe(true)
    expect(f.declined.has(connectionId)).toBe(true)
    await expect(f.service.beforeExecute(f.tab.id, 'SELECT big2')).resolves.toBe(true)
    expect(f.asked).toHaveLength(1)
  })
  it('warns about an incomplete estimate once per tab, and the global opt-out turns it off', async () => {
    const f = fixture()
    f.replies.push(estimate(GiB, { incomplete: 'script' }), estimate(GiB, { incomplete: 'script' }))
    await f.service.beforeExecute(f.tab.id, 'DECLARE x INT64; SELECT x')
    await f.service.beforeExecute(f.tab.id, 'DECLARE y INT64; SELECT y')
    expect(f.asked.map(request => request.prompt.kind)).toEqual(['incomplete'])
    const g = fixture()
    g.replies.push(estimate(GiB, { incomplete: 'lowerBound' }))
    g.setAnswer({ run: true, dontAskAgain: true })
    await g.service.beforeExecute(g.tab.id, 'SELECT * FROM ext')
    expect(g.values['queryExecution.bigQuery.incompleteEstimateWarning']).toBe(false)
  })
  it('runs when the dry run fails: the cap is the hard guard, and the run reports the error', async () => {
    const f = fixture()
    f.replies.push({ ok: false, code: 'CONNECTION_LOST', error: 'Varia could not reach Google Cloud.' } as ApiResult<BigQueryDryRunResult>)
    await expect(f.service.beforeExecute(f.tab.id, 'SELECT 7')).resolves.toBe(true)
    expect(f.service.getSnapshot().get(f.tab.id)).toMatchObject({ phase: 'unavailable' })
  })
  it("names the job's cap: the connection's, else Options'", () => {
    const f = fixture({ 'queryExecution.bigQuery.maximumBytesBilled': 50 })
    const connection = { options: { provider: 'bigquery' } } as unknown as LiveConnection
    expect(f.service.cap(connection)).toBe(50 * GiB)
    expect(f.service.cap({ options: { provider: 'bigquery', maximumBytesBilled: 1000 } } as unknown as LiveConnection)).toBe(1000)
  })
  it('shows what a finished run processed, unless the text changed while it ran', async () => {
    const f = fixture()
    const finished = () => f.docs.events.emit({ type: 'query.finished', tabId: f.tab.id, queryId: 'q', summary: { job: { project: 'p', jobId: 'j', bytesProcessed: 42 } } as never })
    f.replies.push(estimate(GiB))
    expect(await f.service.beforeExecute(f.tab.id, 'SELECT 1')).toBe(true)
    finished()
    expect(f.service.getSnapshot().get(f.tab.id)).toEqual({ phase: 'ran', bytes: 42 })
    // Edited while the next run ran (the same text: its estimate is reused), and the edit's dry run found an error: the
    // run's figure does not hide it.
    expect(await f.service.beforeExecute(f.tab.id, 'SELECT 1')).toBe(true)
    f.model.edit('SELECT nope')
    f.replies.push({ ok: false, code: 'SQL_ERROR', error: 'Unrecognized name: nope at [1:8]' } as ApiResult<BigQueryDryRunResult>)
    f.tick()
    await f.settle()
    finished()
    expect(f.service.getSnapshot().get(f.tab.id)).toMatchObject({ phase: 'refused' })
    expect(f.service.status(f.tab.id)?.label).toBe('BigQuery: 1 error')
  })
  it("keeps the newer estimate when the text is edited while Execute's own dry run is out", async () => {
    const f = fixture()
    const run = f.service.beforeExecute(f.tab.id, 'SELECT 1')
    f.model.edit('SELECT 2')
    f.pending.shift()!.resolve(estimate(GiB))
    expect(await run).toBe(true)
    f.replies.push(estimate(3 * GiB))
    f.tick()
    await f.settle()
    f.docs.events.emit({ type: 'query.finished', tabId: f.tab.id, queryId: 'q', summary: { job: { project: 'p', jobId: 'j', bytesProcessed: 42 } } as never })
    expect(f.service.getSnapshot().get(f.tab.id)).toEqual({ phase: 'estimate', bytes: 3 * GiB })
  })
  it('drops a diagnostics run queued behind one in flight when Execute dry-runs the text itself', async () => {
    const f = fixture()
    f.model.edit('SELECT 1')
    f.tick()
    f.model.edit('SELECT 2')
    f.tick()
    f.replies.push(estimate(GiB))
    expect(await f.service.beforeExecute(f.tab.id, 'SELECT 2')).toBe(true)
    f.pending.shift()!.resolve(estimate(GiB))
    await f.settle()
    await f.settle()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(2)
  })
  it('clears the figure when the text is edited with diagnostics off', async () => {
    const f = fixture({ 'textEditor.googleSql.dryRunDiagnostics': false })
    f.replies.push(estimate(20 * GiB))
    f.setAnswer({ run: false })
    await f.service.beforeExecute(f.tab.id, 'SELECT 1')
    expect(f.service.getSnapshot().get(f.tab.id)).toMatchObject({ phase: 'estimate' })
    f.model.edit('SELECT 2')
    expect(f.service.getSnapshot().get(f.tab.id)).toBeUndefined()
  })
  it("clears an executed query's error marker when the text is edited with diagnostics off", async () => {
    const f = fixture({ 'textEditor.googleSql.dryRunDiagnostics': false })
    f.replies.push({ ok: false, error: 'Unrecognized name: x at [1:8]', code: 'SQL_ERROR' } as never)
    await f.service.beforeExecute(f.tab.id, 'SELECT x')
    expect(f.markers.mock.calls.at(-1)?.[2]).toHaveLength(1)
    f.model.edit('SELECT y')
    expect(f.markers.mock.calls.at(-1)?.[2]).toEqual([])
  })
  it('asks nothing when the tab lost its connection while the dry run was out', async () => {
    const f = fixture()
    const run = f.service.beforeExecute(f.tab.id, 'SELECT 1')
    f.setLive(false)
    f.pending.shift()!.resolve(estimate(20 * GiB))
    expect(await run).toBe(true)
    expect(f.asked).toHaveLength(0)
  })
  it("waits for Execute's own dry run before the diagnostics one an edit asks for", async () => {
    const f = fixture()
    const run = f.service.beforeExecute(f.tab.id, 'SELECT 1')
    f.model.edit('SELECT 2')
    f.tick()
    await f.settle()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(1)
    f.replies.push(estimate(GiB))
    f.pending.shift()!.resolve(estimate(GiB))
    expect(await run).toBe(true)
    await f.settle()
    await f.settle()
    expect(f.api.bigQueryDryRun).toHaveBeenCalledTimes(2)
    expect(f.api.bigQueryDryRun).toHaveBeenLastCalledWith(expect.objectContaining({ sql: 'SELECT 2' }))
  })
  it("marks an executed selection's error in the document, from the selection's start", async () => {
    const f = fixture()
    f.model.edit('-- daily\n-- totals\nSELECT 1; SELECT x\nFROM orders')
    // The selection starts at line 3, column 11 ("SELECT x\nFROM orders"): BigQuery's [1:8] is line 3, column 18.
    f.replies.push({ ok: false, code: 'SQL_ERROR', error: 'Unrecognized name: x at [1:8]' } as ApiResult<BigQueryDryRunResult>)
    expect(await f.service.beforeExecute(f.tab.id, 'SELECT x\nFROM orders', { line: 3, column: 11 })).toBe(true)
    expect(f.markers.mock.calls.at(-1)![2]).toEqual([expect.objectContaining({ startLineNumber: 3, startColumn: 18 })])
    f.replies.push({ ok: false, code: 'SQL_ERROR', error: 'Not found: Table orders at [2:6]' } as ApiResult<BigQueryDryRunResult>)
    expect(await f.service.beforeExecute(f.tab.id, 'SELECT x\nFROM orders ', { line: 3, column: 11 })).toBe(true)
    expect(f.markers.mock.calls.at(-1)![2]).toEqual([expect.objectContaining({ startLineNumber: 4, startColumn: 6 })])
  })
  it('stops at once when Execute is cancelled: during the dry run nothing asks, and an open prompt closes', async () => {
    const f = fixture()
    const stop = new AbortController()
    const run = f.service.beforeExecute(f.tab.id, 'SELECT * FROM big', undefined, stop.signal)
    stop.abort()
    f.pending.shift()!.resolve(estimate(11 * GiB))
    expect(await run).toBe(false)
    expect(f.asked).toHaveLength(0)
    // Cancelled while the prompt is open: the prompt gets the signal, and Don't ask again is not kept.
    const open = new AbortController(), reply = deferred<CostPromptAnswer>()
    f.setAnswer(reply.promise)
    const asking = f.service.beforeExecute(f.tab.id, 'SELECT * FROM big', undefined, open.signal)
    await f.settle()
    expect(f.signals.at(-1)).toBe(open.signal)
    open.abort()
    reply.resolve({ run: true, dontAskAgain: true })
    expect(await asking).toBe(false)
    expect(f.declined.size).toBe(0)
  })
  it("applies Don't ask again as the answer is given, so another tab's waiting prompt sees it", async () => {
    const f = fixture()
    f.replies.push(estimate(20 * GiB))
    let check: (() => boolean) | undefined
    ;(f.service as unknown as { deps: { ask: BigQueryCostDepsAsk } }).deps.ask = async (_request, _signal, stillAsks, onAnswer) => {
      check = stillAsks
      const given = { run: true, dontAskAgain: true }
      onAnswer?.(given)
      // What the queue checks for the next prompt, before this answer's promise settles.
      expect(stillAsks?.()).toBe(false)
      return given
    }
    expect(await f.service.beforeExecute(f.tab.id, 'SELECT 1')).toBe(true)
    expect(check).toBeDefined()
    expect(f.declined.size).toBe(1)
  })
  it("holds Don't warn me about incomplete estimates while its setting is being written", async () => {
    const f = fixture()
    f.replies.push(estimate(GiB, { incomplete: 'script' }))
    let write!: () => void
    const deps = (f.service as unknown as { deps: { ask: BigQueryCostDepsAsk; settings: { choose: (key: SettingKey, value: unknown) => Promise<void> } } }).deps
    const choose = deps.settings.choose
    deps.settings.choose = (key, value) => new Promise(resolve => { write = () => { void choose(key, value).then(resolve) } })
    deps.ask = async (_request, _signal, stillAsks, onAnswer) => {
      const given = { run: true, dontAskAgain: true }
      onAnswer?.(given)
      // The setting still reads on until the write lands; a waiting incomplete prompt must not show meanwhile.
      expect(f.values['queryExecution.bigQuery.incompleteEstimateWarning']).toBe(true)
      expect(stillAsks?.()).toBe(false)
      write()
      return given
    }
    expect(await f.service.beforeExecute(f.tab.id, 'SELECT 1')).toBe(true)
    expect(f.values['queryExecution.bigQuery.incompleteEstimateWarning']).toBe(false)
  })
  it('keeps asking what applies while prompts turn moot one after another', async () => {
    const f = fixture()
    f.replies.push(estimate(20 * GiB, { incomplete: 'script' }))
    const kinds: string[] = []
    ;(f.service as unknown as { deps: { ask: BigQueryCostDepsAsk } }).deps.ask = async request => {
      kinds.push(request.prompt.kind)
      // Threshold moot (Don't ask again elsewhere), then incomplete moot (its prompt turned back on in Options, which
      // puts the threshold prompt first again), then the threshold prompt is answered.
      if (kinds.length === 1) { f.declined.add(connectionId); return { run: true, moot: true } }
      if (kinds.length === 2) { f.declined.delete(connectionId); return { run: true, moot: true } }
      return { run: false }
    }
    expect(await f.service.beforeExecute(f.tab.id, 'SELECT 1')).toBe(false)
    expect(kinds).toEqual(['threshold', 'incomplete', 'threshold'])
  })
  it("asks the incomplete-estimate warning a moot threshold prompt was hiding", async () => {
    const f = fixture()
    f.replies.push(estimate(20 * GiB, { incomplete: 'script' }))
    const kinds: string[] = []
    ;(f.service as unknown as { deps: { ask: BigQueryCostDepsAsk } }).deps.ask = async request => {
      kinds.push(request.prompt.kind)
      // Another tab's Don't ask again for this connection while this threshold prompt waited.
      if (request.prompt.kind === 'threshold') { f.declined.add(connectionId); return { run: true, moot: true } }
      return { run: false }
    }
    expect(await f.service.beforeExecute(f.tab.id, 'SELECT 1')).toBe(false)
    expect(kinds).toEqual(['threshold', 'incomplete'])
  })
  it("uses the connection's own threshold for Execute, Re-run, a windowed result's sort or filter, and Script As", async () => {
    const f = fixture()
    f.thresholds.set(connectionId, 50)
    expect(f.service.thresholdFor(f.tab.id)).toBe(50)
    // Execute (and Job History's Re-run, which goes through it): 20 GiB is under the connection's 50 GiB, though over Options' 10.
    f.replies.push(estimate(20 * GiB))
    await expect(f.service.beforeExecute(f.tab.id, 'SELECT 20')).resolves.toBe(true)
    f.replies.push(estimate(60 * GiB))
    await expect(f.service.beforeExecute(f.tab.id, 'SELECT 60', undefined, undefined, 'job_1')).resolves.toBe(true)
    expect(f.asked).toEqual([expect.objectContaining({ prompt: { kind: 'threshold', bytes: 60 * GiB }, thresholdBytes: 50 * GiB, rerunOf: 'job_1', ownThreshold: true })])
    expect(costPromptText(f.asked[0]!).note).toContain("this connection's own")
    // A sort, filter, value list or sample of a windowed result.
    const remote = { resultId: 1, generation: 1, kind: 'view' } as never
    f.replies.push(estimate(20 * GiB))
    await expect(f.service.beforeRemote(f.tab.id, remote)).resolves.toEqual({ bytesProcessed: 20 * GiB })
    f.replies.push(estimate(60 * GiB))
    await expect(f.service.beforeRemote(f.tab.id, remote)).resolves.toEqual({ bytesProcessed: 60 * GiB })
    expect(f.asked).toHaveLength(2)
    // A windowed result's prompt is its query tab's, shown over that query's editor in its own window.
    expect(f.asked[1]).toMatchObject({ thresholdBytes: 50 * GiB, tabId: f.tab.id })
    // Script As › CREATE, Peek and Properties' DDL, and the search index (beforeScript).
    await expect(f.service.beforeScript(connectionId, { bytesProcessed: 20 * GiB })).resolves.toMatchObject({ run: true })
    expect(f.asked).toHaveLength(2)
    await expect(f.service.beforeScript(connectionId, { bytesProcessed: 60 * GiB })).resolves.toMatchObject({ run: true })
    expect(f.asked).toHaveLength(3)
    // A lower threshold of its own asks below Options'; none follows Options' again.
    f.thresholds.set(connectionId, 2)
    await f.service.beforeScript(connectionId, { bytesProcessed: 5 * GiB })
    expect(f.asked.at(-1)).toMatchObject({ thresholdBytes: 2 * GiB })
    f.thresholds.delete(connectionId)
    expect(f.service.thresholdFor(f.tab.id)).toBe(10)
    await f.service.beforeScript(connectionId, { bytesProcessed: 5 * GiB })
    expect(f.asked).toHaveLength(4)
    await f.service.beforeScript(connectionId, { bytesProcessed: 20 * GiB })
    expect(f.asked.at(-1)).not.toHaveProperty('ownThreshold')
    expect(costPromptText(f.asked.at(-1)!).note).not.toContain('own')
  })
  it("draws the chip against the connection's own threshold", () => {
    expect(costChip({ phase: 'estimate', bytes: 11 * GiB }, defaultSettings, true, 50).tone).toBe('neutral')
    expect(costChip({ phase: 'estimate', bytes: 3 * GiB }, defaultSettings, true, 2).tone).toBe('warning')
  })
  it("says on the chip when the connection's prompt is off", () => {
    const over = costChip({ phase: 'estimate', bytes: 11 * GiB }, defaultSettings, false)
    expect(over.tone).toBe('warning')
    expect(over.title).toContain('Execute does not ask on this connection')
    expect(over.title).not.toContain('Execute asks first')
  })
})

type BigQueryCostDepsAsk = (request: CostPromptRequest, signal?: AbortSignal, stillAsks?: () => boolean, onAnswer?: (answer: CostPromptAnswer) => void) => Promise<CostPromptAnswer>

describe('the saved prompt choice', () => {
  const options = { provider: 'bigquery', project: 'acme-analytics', authentication: 'gcloud' } as const
  const connection = { id: connectionId, generation: 1, server: 'acme-analytics', providerId: 'bigquery', options } as unknown as LiveConnection
  it("reads the saved entry's choice, and Don't ask again writes it there", async () => {
    let saved: unknown = undefined
    const library = (costPrompt?: false) => ({ ok: true, value: { bigQuery: { profiles: [{ id: 'p', options: { ...options, ...costPrompt === false ? { costPrompt } : {} }, favorite: false }] } } })
    const api = {
      loadConnectionLibrary: vi.fn(async () => library(saved === false ? false : undefined) as never),
      setBigQueryCostPrompt: vi.fn(async (input: { costPrompt: boolean }) => { saved = input.costPrompt; return { ok: true as const, value: true } })
    }
    const changed = vi.fn()
    const optOut = costOptOut(api, changed)
    await optOut.refresh(connection)
    expect(optOut.asks(connection)).toBe(true)
    await optOut.dontAsk(connection)
    expect(api.setBigQueryCostPrompt).toHaveBeenCalledWith({ options, costPrompt: false })
    expect(optOut.asks(connection)).toBe(false)
    expect(changed).toHaveBeenCalled()
    // Another window or session reads it from the saved entry; turned back on there (Advanced Properties), it asks again.
    const fresh = costOptOut(api)
    await fresh.refresh(connection)
    expect(fresh.asks(connection)).toBe(false)
    saved = undefined
    await fresh.refresh(connection)
    expect(fresh.asks(connection)).toBe(true)
  })
  it("holds a choice made here against other connections' reads until a connect names one", async () => {
    let release!: () => void
    const api = {
      loadConnectionLibrary: vi.fn(() => new Promise(resolve => { release = () => resolve({ ok: true, value: { bigQuery: { profiles: [{ id: 'p', options, favorite: false }] } } }) }) as never),
      setBigQueryCostPrompt: vi.fn(async () => ({ ok: false as const, error: 'The connection could not be kept in the saved connections.', code: 'INTERNAL' as never }))
    }
    const changed = vi.fn()
    const optOut = costOptOut(api, changed)
    await optOut.dontAsk(connection)
    // Another connection with the same settings would read saved entries that still ask: the choice made here stands
    // without a read.
    // (the read still looks for the connection's threshold).
    const other = { ...connection, id: 'b2d6c1aa-0000-4000-8000-000000000001', generation: 3 } as LiveConnection
    const reading = optOut.refresh(other)
    release()
    await reading
    expect(optOut.asks(connection)).toBe(false)
    // Advanced Properties turns the prompt back on at Connect and main saves it: it asks at once, and reads resume.
    changed.mockClear()
    optOut.named({ ...options, costPrompt: true }, true, true)
    expect(optOut.asks(connection)).toBe(true)
    expect(changed).toHaveBeenCalled()
    // A read that began before a later named choice does not undo it.
    const before = optOut.refresh(connection)
    expect(api.loadConnectionLibrary).toHaveBeenCalledTimes(2)
    optOut.named({ ...options, costPrompt: false }, false, true)
    release()
    await before
    expect(optOut.asks(connection)).toBe(false)
    // A named choice main could not save holds for the session: the saved entry (which asks) does not undo it.
    optOut.named({ ...options, costPrompt: false }, false, false)
    const after = optOut.refresh(connection)
    release()
    await after
    expect(optOut.asks(connection)).toBe(false)
  })
  it('follows the choice and threshold a connect names, and ignores connects that name none', () => {
    const f = fixture()
    const named = vi.fn(), namedThreshold = vi.fn()
    Object.assign((f.service as unknown as { deps: { optOut: object } }).deps.optOut, { named, namedThreshold })
    f.service.connectedWith({ provider: 'bigquery', project: 'acme-analytics', authentication: 'gcloud' })
    expect(named).not.toHaveBeenCalled()
    expect(namedThreshold).not.toHaveBeenCalled()
    f.service.connectedWith({ provider: 'bigquery', project: 'acme-analytics', authentication: 'gcloud', costPrompt: true })
    expect(named).toHaveBeenCalledWith(expect.objectContaining({ costPrompt: true }), true, true)
    f.service.connectedWith({ provider: 'bigquery', project: 'acme-analytics', authentication: 'gcloud', costThreshold: 0 }, false)
    expect(namedThreshold).toHaveBeenCalledWith(expect.objectContaining({ costThreshold: 0 }), 0, false)
  })
  it("reads the connection's own threshold from its saved entries, and follows one a connect names", async () => {
    let saved: number | undefined = 50
    let hold = false
    let release = () => {}
    const api = {
      loadConnectionLibrary: vi.fn(() => {
        const value = { ok: true, value: { bigQuery: { profiles: [{ id: 'p', options: { ...options, ...saved ? { costThreshold: saved } : {} }, favorite: false }, { id: 'q', options: { ...options, dataset: 'other', costThreshold: 7 }, favorite: false }] } } }
        return (hold ? new Promise(resolve => { release = () => resolve(value) }) : Promise.resolve(value)) as never
      }),
      setBigQueryCostPrompt: vi.fn(async () => ({ ok: true as const, value: true }))
    }
    const changed = vi.fn()
    const optOut = costOptOut(api, changed)
    expect(optOut.threshold(connection)).toBeUndefined()
    await optOut.refresh(connection)
    // Its own entry's, never another entry's (another dataset is another connection).
    expect(optOut.threshold(connection)).toBe(50)
    expect(changed).toHaveBeenCalled()
    saved = undefined
    await optOut.refresh(connection)
    expect(optOut.threshold(connection)).toBeUndefined()
    // A connect names one: it applies at once; 0 is Options' again.
    optOut.namedThreshold({ ...options, costThreshold: 25 }, 25, true)
    expect(optOut.threshold(connection)).toBe(25)
    optOut.namedThreshold({ ...options, costThreshold: 0 }, 0, true)
    expect(optOut.threshold(connection)).toBeUndefined()
    // A read that began before a named threshold does not undo it.
    saved = 50
    hold = true
    const reading = optOut.refresh(connection)
    optOut.namedThreshold({ ...options, costThreshold: 30 }, 30, true)
    release()
    await reading
    expect(optOut.threshold(connection)).toBe(30)
    hold = false
    // A choice named while a read is out does not drop the threshold that read finds.
    hold = true
    const choiceRace = optOut.refresh(connection)
    optOut.named({ ...options, costPrompt: true }, true, true)
    release()
    await choiceRace
    expect(optOut.threshold(connection)).toBe(50)
    hold = false
    // One main could not save holds for the session against the saved entry.
    optOut.namedThreshold({ ...options, costThreshold: 4 }, 4, false)
    await optOut.refresh(connection)
    expect(optOut.threshold(connection)).toBe(4)
  })
  it('keeps the threshold last read when the saved connections cannot be read, rather than falling back to Options\'', async () => {
    let unreadable = false
    const api = {
      loadConnectionLibrary: vi.fn(async () => (unreadable
        ? { ok: true, value: { bigQuery: { profiles: [] }, bigQueryUnreadable: true, warning: 'The saved BigQuery connections could not be read.' } }
        : { ok: true, value: { bigQuery: { profiles: [{ id: 'p', options: { ...options, costThreshold: 2, costPrompt: false }, favorite: false }] } } }) as never),
      setBigQueryCostPrompt: vi.fn(async () => ({ ok: true as const, value: true }))
    }
    const optOut = costOptOut(api)
    await optOut.refresh(connection)
    expect(optOut.threshold(connection)).toBe(2)
    unreadable = true
    await optOut.refresh(connection)
    expect(optOut.threshold(connection)).toBe(2)
    expect(optOut.asks(connection)).toBe(false)
  })
  it("drops a read of the saved entries that began before Don't ask again", async () => {
    let release!: () => void
    const api = {
      loadConnectionLibrary: vi.fn(() => new Promise(resolve => { release = () => resolve({ ok: true, value: { bigQuery: { profiles: [{ id: 'p', options, favorite: false }] } } }) }) as never),
      setBigQueryCostPrompt: vi.fn(async () => ({ ok: true as const, value: true }))
    }
    const optOut = costOptOut(api)
    const reading = optOut.refresh(connection)
    await optOut.dontAsk(connection)
    release()
    await reading
    expect(optOut.asks(connection)).toBe(false)
  })
  it("holds Don't ask again for the session when it could not be saved", async () => {
    const api = {
      loadConnectionLibrary: vi.fn(async () => ({ ok: true, value: { bigQuery: { profiles: [] } } }) as never),
      setBigQueryCostPrompt: vi.fn(async () => ({ ok: false as const, error: 'The connection could not be kept in the saved connections.', code: 'INTERNAL' as never }))
    }
    const optOut = costOptOut(api)
    await optOut.dontAsk(connection)
    await optOut.refresh(connection)
    expect(optOut.asks(connection)).toBe(false)
  })
})

describe('the cost prompt', () => {
  const connectionShownFor = (prompts: CostPromptService, tabId: string) => { const item = prompts.shownFor(tabId); return item?.kind === 'single' ? item.request.connection : undefined }
  it("answers one prompt at a time over the main window when no tab owns it: the next waits its turn instead of replacing the one on screen", async () => {
    const prompts = new CostPromptService()
    const request = { prompt: { kind: 'threshold', bytes: 1 }, connection: 'c', thresholdBytes: 0, prices: true } as const
    const first = prompts.ask(request), second = prompts.ask({ ...request, connection: 'd' })
    expect(prompts.getSnapshot().pending?.request.connection).toBe('c')
    const firstId = prompts.getSnapshot().pending!.id
    prompts.answer(firstId, { run: true })
    await expect(first).resolves.toEqual({ run: true })
    expect(prompts.getSnapshot().pending?.request.connection).toBe('d')
    // A second click on the first prompt's Run never answers the one now on screen.
    prompts.answer(firstId, { run: true })
    expect(prompts.getSnapshot().pending?.request.connection).toBe('d')
    prompts.answer(prompts.getSnapshot().pending!.id, { run: false })
    await expect(second).resolves.toEqual({ run: false })
    expect(prompts.getSnapshot().pending).toBeUndefined()
    // A waiting prompt whose run is cancelled leaves the queue without showing.
    const stop = new AbortController()
    const shown = prompts.ask(request), waiting = prompts.ask({ ...request, connection: 'e' }, stop.signal)
    stop.abort()
    await expect(waiting).resolves.toEqual({ run: false })
    prompts.answer(prompts.getSnapshot().pending!.id, { run: true })
    await expect(shown).resolves.toEqual({ run: true })
    expect(prompts.getSnapshot().pending).toBeUndefined()
  })
  it("shows each query tab's prompt over its own editor at once: another tab's run neither waits behind it nor replaces it", async () => {
    const prompts = new CostPromptService()
    const request = { prompt: { kind: 'threshold', bytes: 1 }, connection: 'c', thresholdBytes: 0, prices: true } as const
    const a = prompts.ask({ ...request, tabId: 'tab-a' }), b = prompts.ask({ ...request, connection: 'd', tabId: 'tab-b' })
    // Neither shows over the main window: each is drawn by its own query (QueryCostPrompt), in that query's window.
    expect(prompts.getSnapshot().pending).toBeUndefined()
    expect(connectionShownFor(prompts, 'tab-a')).toBe('c')
    expect(connectionShownFor(prompts, 'tab-b')).toBe('d')
    expect(prompts.shown().map(item => item.id)).toEqual([prompts.shownFor('tab-a')!.id, prompts.shownFor('tab-b')!.id])
    // Answering the second tab's first leaves the first tab's on screen.
    prompts.answer(prompts.shownFor('tab-b')!.id, { run: false })
    await expect(b).resolves.toEqual({ run: false })
    expect(prompts.shownFor('tab-a')).toBeDefined()
    expect(prompts.shownFor('tab-b')).toBeUndefined()
    // A tab-less prompt shows over the main window beside the tabs' own.
    const script = prompts.ask(request)
    expect(prompts.getSnapshot().pending?.request.connection).toBe('c')
    expect(prompts.shownFor('tab-a')).toBeDefined()
    prompts.answer(prompts.getSnapshot().pending!.id, { run: true })
    await expect(script).resolves.toEqual({ run: true })
    prompts.answer(prompts.shownFor('tab-a')!.id, { run: true })
    await expect(a).resolves.toEqual({ run: true })
    expect(prompts.shown()).toEqual([])
    expect(prompts.getSnapshot().tabs.size).toBe(0)
  })
  it("queues a tab's second prompt behind its first, and a cancelled run's prompt leaves only its own tab", async () => {
    const prompts = new CostPromptService()
    const request = { prompt: { kind: 'threshold', bytes: 1 }, connection: 'c', thresholdBytes: 0, prices: true, tabId: 'tab-a' } as const
    const first = prompts.ask(request), second = prompts.ask({ ...request, connection: 'd' })
    const firstId = prompts.shownFor('tab-a')!.id
    expect(prompts.shown()).toHaveLength(1)
    prompts.answer(firstId, { run: true })
    await expect(first).resolves.toEqual({ run: true })
    expect(connectionShownFor(prompts, 'tab-a')).toBe('d')
    // A second click on the first prompt's Run never answers the one now on screen.
    prompts.answer(firstId, { run: true })
    expect(prompts.shownFor('tab-a')).toBeDefined()
    // Cancel in tab B closes tab B's prompt only.
    const stop = new AbortController()
    const other = prompts.ask({ ...request, tabId: 'tab-b' }, stop.signal)
    stop.abort()
    await expect(other).resolves.toEqual({ run: false })
    expect(prompts.shownFor('tab-b')).toBeUndefined()
    expect(prompts.shownFor('tab-a')).toBeDefined()
    prompts.answer(prompts.shownFor('tab-a')!.id, { run: false })
    await expect(second).resolves.toEqual({ run: false })
  })
  it("closes another tab's prompt on screen that an opt-out made moot, but not on a plain answer", async () => {
    const prompts = new CostPromptService()
    const request = { prompt: { kind: 'threshold', bytes: 1 }, connection: 'c', thresholdBytes: 0, prices: true } as const
    let asks = true
    const apply = (given: CostPromptAnswer) => { if (given.dontAskAgain) asks = false }
    const a = prompts.ask({ ...request, tabId: 'tab-a' }, undefined, () => asks, apply)
    const b = prompts.ask({ ...request, tabId: 'tab-b' }, undefined, () => asks, apply)
    const c = prompts.ask({ ...request, tabId: 'tab-c' }, undefined, () => asks, apply)
    // A plain Run in one tab leaves the others asking.
    prompts.answer(prompts.shownFor('tab-a')!.id, { run: true })
    await expect(a).resolves.toEqual({ run: true })
    expect(prompts.shownFor('tab-b')).toBeDefined()
    expect(prompts.shownFor('tab-c')).toBeDefined()
    // Don't ask again for the connection in tab B: tab C's prompt, already on screen, no longer asks and closes as moot.
    prompts.answer(prompts.shownFor('tab-b')!.id, { run: true, dontAskAgain: true, scope: 'connection' })
    await expect(b).resolves.toEqual({ run: true, dontAskAgain: true, scope: 'connection' })
    await expect(c).resolves.toEqual({ run: true, moot: true })
    expect(prompts.shown()).toEqual([])
  })
  it('shows a prompt for a tab that cannot draw one over the main window, so it is never left unseen', async () => {
    const prompts = new CostPromptService({ hostsTab: tabId => tabId === 'query' })
    const request = { prompt: { kind: 'threshold', bytes: 1 }, connection: 'c', thresholdBytes: 0, prices: true } as const
    const gone = prompts.ask({ ...request, tabId: 'closed' })
    const own = prompts.ask({ ...request, tabId: 'query' })
    expect(prompts.getSnapshot().pending).toBeDefined()
    expect(prompts.shownFor('closed')).toBeUndefined()
    expect(prompts.shownFor('query')).toBeDefined()
    // A throwing check is no host either.
    const broken = new CostPromptService({ hostsTab: () => { throw new Error('gone') } })
    void broken.ask({ ...request, tabId: 'query' })
    expect(broken.getSnapshot().pending).toBeDefined()
    broken.dispose()
    prompts.dispose()
    await expect(gone).resolves.toEqual({ run: false })
    await expect(own).resolves.toEqual({ run: false })
  })
  it('moves the prompts of a tab that went away to the main window, after a stop the same change makes, and still closes them on Cancel', async () => {
    const open = new Set(['tab-a', 'tab-b'])
    const prompts = new CostPromptService({ hostsTab: tabId => open.has(tabId) })
    const request = { prompt: { kind: 'threshold', bytes: 1 }, connection: 'c', thresholdBytes: 0, prices: true } as const
    const stopA = new AbortController(), stopB = new AbortController()
    const a = prompts.ask({ ...request, tabId: 'tab-a' }, stopA.signal), b = prompts.ask({ ...request, tabId: 'tab-b' }, stopB.signal)
    // Tab A closes and stops its run in the same change: nothing moves, nothing flashes over the main window.
    open.delete('tab-a')
    prompts.rehome()
    stopA.abort()
    await expect(a).resolves.toEqual({ run: false })
    await Promise.resolve()
    expect(prompts.getSnapshot().pending).toBeUndefined()
    // Tab B stops being a query without stopping its run: its prompt shows over the main window instead.
    open.delete('tab-b')
    prompts.rehome()
    expect(prompts.shownFor('tab-b')).toBeDefined()
    await Promise.resolve()
    expect(prompts.shownFor('tab-b')).toBeUndefined()
    expect(prompts.getSnapshot().pending?.request.tabId).toBe('tab-b')
    stopB.abort()
    await expect(b).resolves.toEqual({ run: false })
    expect(prompts.shown()).toEqual([])
  })
  it("keeps an open prompt's Don't ask again choice until it is answered, and only for a prompt on screen", async () => {
    const prompts = new CostPromptService()
    const request = { prompt: { kind: 'threshold', bytes: 1 }, connection: 'c', thresholdBytes: 0, prices: true, tabId: 'tab-a' } as const
    const first = prompts.ask(request), second = prompts.ask(request)
    const shown = prompts.shownFor('tab-a')!.id
    prompts.setDraft(shown, { checked: true, scope: 'connection' })
    prompts.setDraft(shown + 1, { checked: true, scope: 'tab' })
    expect(prompts.draft(shown)).toEqual({ checked: true, scope: 'connection' })
    expect(prompts.draft(shown + 1)).toBeUndefined()
    prompts.answer(shown, { run: false })
    await expect(first).resolves.toEqual({ run: false })
    expect(prompts.draft(shown)).toBeUndefined()
    prompts.dispose()
    await expect(second).resolves.toEqual({ run: false })
  })
  it("runs a waiting prompt without showing it once the one before it made it moot (Don't ask again)", async () => {
    const prompts = new CostPromptService()
    const request = { prompt: { kind: 'threshold', bytes: 1 }, connection: 'c', thresholdBytes: 0, prices: true } as const
    // The opt-out is applied only by the answer's own handler, as beforeExecute applies it.
    let asks = true
    const apply = (given: CostPromptAnswer) => { if (given.dontAskAgain) asks = false }
    const first = prompts.ask(request, undefined, () => asks, apply), second = prompts.ask(request, undefined, () => asks, apply)
    prompts.answer(prompts.getSnapshot().pending!.id, { run: true, dontAskAgain: true })
    await expect(first).resolves.toEqual({ run: true, dontAskAgain: true })
    await expect(second).resolves.toEqual({ run: true, moot: true })
    expect(prompts.getSnapshot().pending).toBeUndefined()
  })
  it('closes the open prompt as Cancel when its run is cancelled', async () => {
    const prompts = new CostPromptService()
    const request = { prompt: { kind: 'threshold', bytes: 1 }, connection: 'c', thresholdBytes: 0, prices: true } as const
    const stop = new AbortController()
    const asking = prompts.ask(request, stop.signal)
    expect(prompts.getSnapshot().pending).toBeDefined()
    stop.abort()
    await expect(asking).resolves.toEqual({ run: false })
    expect(prompts.getSnapshot().pending).toBeUndefined()
    // Already cancelled, it never opens.
    await expect(prompts.ask(request, stop.signal)).resolves.toEqual({ run: false })
    expect(prompts.getSnapshot().pending).toBeUndefined()
  })
})

describe("a query's cost prompt where it is drawn", () => {
  type Deps = { ask: BigQueryCostDepsAsk; recheck?: () => void; settings: { choose: (key: SettingKey, value: unknown) => Promise<void> } }
  const request = (tabId?: string) => ({ prompt: { kind: 'threshold', bytes: 1 }, connection: 'c', thresholdBytes: 0, prices: true, ...tabId ? { tabId } : {} }) as const
  const promptsFor = (f: ReturnType<typeof fixture>) => {
    const prompts = new CostPromptService()
    const deps = (f.service as unknown as { deps: Deps }).deps
    deps.ask = (asked, signal, stillAsks, onAnswer) => prompts.ask(asked, signal, stillAsks, onAnswer)
    deps.recheck = () => prompts.recheck()
    return { prompts, deps }
  }

  it("closes a prompt on screen that a choice made elsewhere made moot: Don't ask again in this tab, or the prompt turned off in Options", async () => {
    const f = fixture()
    const { prompts, deps } = promptsFor(f)
    f.replies.push(estimate(60 * GiB))
    const first = f.service.beforeExecute(f.tab.id, 'SELECT 60')
    await vi.waitFor(() => expect(prompts.shownFor(f.tab.id)).toBeDefined())
    // Query › Ask Before Costly Queries in This Tab, from the menu bar while the tab's own prompt is up.
    f.service.dontAskInTab(f.tab.id, [connectionId])
    await expect(first).resolves.toBe(true)
    expect(prompts.shownFor(f.tab.id)).toBeUndefined()
    f.service.askInTab(f.tab.id)
    f.replies.push(estimate(61 * GiB))
    const second = f.service.beforeExecute(f.tab.id, 'SELECT 61')
    await vi.waitFor(() => expect(prompts.shownFor(f.tab.id)).toBeDefined())
    // A setting the question does not depend on checks nothing; turning the prompt off closes it.
    const recheck = vi.spyOn(prompts, 'recheck')
    await deps.settings.choose('queryExecution.bigQuery.showCost', 'bytes')
    expect(recheck).not.toHaveBeenCalled()
    expect(prompts.shownFor(f.tab.id)).toBeDefined()
    await deps.settings.choose('queryExecution.bigQuery.costPrompt', false)
    await expect(second).resolves.toBe(true)
    expect(prompts.shownFor(f.tab.id)).toBeUndefined()
  })

  it("checks a prompt on screen again when Options' threshold or incomplete-estimate warning changes: in place while it asks, closed once moot", async () => {
    const f = fixture()
    const { prompts, deps } = promptsFor(f)
    f.replies.push(estimate(60 * GiB))
    const first = f.service.beforeExecute(f.tab.id, 'SELECT 60')
    await vi.waitFor(() => expect(prompts.shownFor(f.tab.id)).toBeDefined())
    const shown = prompts.shownFor(f.tab.id)!
    prompts.setDraft(shown.id, { checked: true, scope: 'connection' })
    // A threshold the estimate is still over: the same prompt, its Don't ask again choice kept.
    await deps.settings.choose('queryExecution.bigQuery.costThreshold', 50)
    expect(prompts.shownFor(f.tab.id)?.id).toBe(shown.id)
    expect(prompts.draft(shown.id)).toEqual({ checked: true, scope: 'connection' })
    // Over the estimate: moot, and the query runs.
    await deps.settings.choose('queryExecution.bigQuery.costThreshold', 100)
    await expect(first).resolves.toBe(true)
    expect(prompts.shownFor(f.tab.id)).toBeUndefined()
    // An incomplete estimate's warning, turned off.
    f.replies.push(estimate(GiB, { incomplete: 'zeroBytes' }))
    const second = f.service.beforeExecute(f.tab.id, 'SELECT 1')
    await vi.waitFor(() => expect(prompts.shownFor(f.tab.id)).toBeDefined())
    await deps.settings.choose('queryExecution.bigQuery.incompleteEstimateWarning', false)
    await expect(second).resolves.toBe(true)
    expect(prompts.shownFor(f.tab.id)).toBeUndefined()
  })

  it('rechecks a prompt on screen only for whether it still asks, keeping its id and Don\'t ask again choice; a waiting one is built again', async () => {
    const prompts = new CostPromptService()
    const seen: boolean[] = []
    let asks = true
    const first = prompts.ask(request('t1'), undefined, onScreen => { seen.push(onScreen); return asks })
    const waiting = prompts.ask(request('t1'), undefined, onScreen => { seen.push(onScreen); return true })
    // Checked as it comes to show.
    expect(seen).toEqual([false])
    const shown = prompts.shownFor('t1')!
    prompts.setDraft(shown.id, { checked: true, scope: 'connection' })
    prompts.recheck()
    expect(seen).toEqual([false, true])
    expect(prompts.shownFor('t1')?.id).toBe(shown.id)
    expect(prompts.draft(shown.id)).toEqual({ checked: true, scope: 'connection' })
    asks = false
    prompts.recheck()
    await expect(first).resolves.toEqual({ run: true, moot: true })
    // The waiting one's turn: checked as a waiting prompt, then shown.
    expect(seen).toEqual([false, true, true, false])
    prompts.answer(prompts.shownFor('t1')!.id, { run: false })
    await expect(waiting).resolves.toEqual({ run: false })
    prompts.dispose()
  })

  it('does not run when the prompt keeps changing until the turns run out: it fails closed', async () => {
    const f = fixture({ 'queryExecution.bigQuery.costThreshold': 0.5 })
    const { prompts, deps } = promptsFor(f)
    f.replies.push(estimate(GiB, { incomplete: 'script' }))
    const run = f.service.beforeExecute(f.tab.id, 'BEGIN SELECT 1; END')
    await vi.waitFor(() => expect(prompts.shownFor(f.tab.id)).toBeDefined())
    // Each flip of Prompt above threshold swaps the question (threshold, then the incomplete estimate's warning).
    for (let flip = 0; flip < 20; flip++) {
      const before = prompts.shownFor(f.tab.id)?.id
      await deps.settings.choose('queryExecution.bigQuery.costPrompt', flip % 2 === 1)
      await vi.waitFor(() => expect(prompts.shownFor(f.tab.id)?.id ?? -1).not.toBe(before))
      if (!prompts.shownFor(f.tab.id)) break
    }
    await expect(run).resolves.toBe(false)
    prompts.dispose()
  })

  it("shows a prompt over its query only while it is an open query, and moves its waiting prompts to the main window when it is not", async () => {
    const docs = documentFixture({ provider: () => 'bigquery' })
    const { costPrompts, dispose } = createCostPrompts(docs.documents)
    const tab = docs.documents.create('daily.sql', 'SELECT 1', 'sales')
    const owned = costPrompts.ask(request(tab.id))
    expect(costPrompts.shownFor(tab.id)).toBeDefined()
    // A tab that is not an open query has nothing to draw it: it shows over the main window.
    const stray = costPrompts.ask(request('no-such-tab'))
    expect(costPrompts.getSnapshot().pending).toBeDefined()
    costPrompts.answer(costPrompts.getSnapshot().pending!.id, { run: false })
    await expect(stray).resolves.toEqual({ run: false })
    // The tab closes while its prompt asks (its run not stopped): the prompt goes to the main window, where it is answered.
    await docs.documents.close(tab.id)
    await vi.waitFor(() => expect(costPrompts.getSnapshot().pending).toBeDefined())
    expect(costPrompts.shownFor(tab.id)).toBeUndefined()
    costPrompts.answer(costPrompts.getSnapshot().pending!.id, { run: true })
    await expect(owned).resolves.toEqual({ run: true })
    // After dispose the documents no longer move prompts: a closed tab's prompt stays where it was asked.
    dispose()
    const other = docs.documents.create('weekly.sql', 'SELECT 2', 'sales')
    const left = costPrompts.ask(request(other.id))
    await docs.documents.close(other.id)
    await Promise.resolve()
    expect(costPrompts.shownFor(other.id)).toBeDefined()
    expect(costPrompts.getSnapshot().pending).toBeUndefined()
    costPrompts.dispose()
    await expect(left).resolves.toEqual({ run: false })
  })

  it("Show brings the query into view and focuses it: the SQL workspace for one in the main window, its own window's for one in a query window", () => {
    const calls: string[] = []
    const deps = (windowId: string | undefined, active: 'sql' | 'ssis') => ({
      documents: { activate: (id: string) => { calls.push(`activate ${id}`) }, focusActive: () => { calls.push('focus') } },
      editorGroups: { windowOf: () => windowId },
      workspace: { active, switchTo: (to: 'sql' | 'ssis') => { calls.push(`workspace ${to}`); return true } }
    })
    showWaitingQuery(deps(undefined, 'ssis'), 't1')
    expect(calls.splice(0)).toEqual(['workspace sql', 'activate t1', 'focus'])
    showWaitingQuery(deps('popout-1', 'ssis'), 't2')
    expect(calls.splice(0)).toEqual(['activate t2', 'focus'])
    showWaitingQuery(deps(undefined, 'sql'), 't3')
    expect(calls.splice(0)).toEqual(['activate t3', 'focus'])
  })

  it('tells the window the user is in about a prompt that opens out of sight, with Show, and takes the notice down when it is answered', async () => {
    const prompts = new CostPromptService()
    const toasts = new Map<string, ToastInput>()
    const told: string[] = []
    const notifications = { notify: (input: ToastInput) => { told.push(input.key!); toasts.set(input.key!, input); return 1 }, dismissByKey: (key: string) => { toasts.delete(key) } }
    const shown: string[] = []
    const onScreen = new Map<string, boolean>()
    const unregister = ['a', 'b', 'c'].map(tabId => prompts.present(tabId, () => onScreen.get(tabId) ?? false))
    const stop = watchCostPromptNotices({ costPrompts: prompts, notifications, name: tabId => 'Query ' + tabId, show: tabId => { shown.push(tabId) } })
    // In view, in the window the user is in: no notice (the prompt itself is there).
    onScreen.set('a', true)
    const a = prompts.ask(request('a'))
    expect(toasts.size).toBe(0)
    // A tab not in view, or a window the user is not in: a notice names the query, and Show goes to it.
    const b = prompts.ask(request('b'))
    const notice = toasts.get(costPromptNoticeKey('b'))!
    expect(notice).toMatchObject({ severity: 'warning', autoHide: false, message: 'Query b is waiting for cost confirmation.' })
    notice.actions![0]!.run()
    expect(shown).toEqual(['b'])
    // The same prompt is not told twice, though the prompts change around it (another query asks and is answered), and a
    // notice the user closed stays closed; answering it takes the notice down.
    toasts.delete(costPromptNoticeKey('b'))
    onScreen.set('d', true)
    const offD = prompts.present('d', () => onScreen.get('d') ?? false)
    const d = prompts.ask(request('d'))
    prompts.answer(prompts.shownFor('d')!.id, { run: true })
    await d
    offD()
    expect(told).toEqual([costPromptNoticeKey('b')])
    expect(toasts.size).toBe(0)
    prompts.answer(prompts.shownFor('b')!.id, { run: false })
    await expect(b).resolves.toEqual({ run: false })
    expect(toasts.size).toBe(0)
    // A query with no window drawing it (its tab hidden) is out of sight; a check that throws counts as out of sight.
    unregister[2]!()
    let c = prompts.ask(request('c'))
    expect(toasts.has(costPromptNoticeKey('c'))).toBe(true)
    // A prompt answered while its notice is up (its run stopped from the Query Bar) takes the notice down, and the query's
    // next prompt out of sight is told again.
    prompts.answer(prompts.shownFor('c')!.id, { run: false })
    await expect(c).resolves.toEqual({ run: false })
    expect(toasts.has(costPromptNoticeKey('c'))).toBe(false)
    c = prompts.ask(request('c'))
    expect(toasts.has(costPromptNoticeKey('c'))).toBe(true)
    expect(told).toEqual([costPromptNoticeKey('b'), costPromptNoticeKey('c'), costPromptNoticeKey('c')])
    prompts.present('c', () => { throw new Error('gone') })
    expect(prompts.onScreen('c')).toBe(false)
    // Stopping the watch takes its notices down.
    stop()
    expect(toasts.size).toBe(0)
    prompts.answer(prompts.shownFor('a')!.id, { run: true })
    prompts.answer(prompts.shownFor('c')!.id, { run: true })
    await Promise.all([a, c])
    unregister.forEach(off => off())
    expect(prompts.onScreen('a')).toBe(false)
  })
})
