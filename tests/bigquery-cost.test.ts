import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import type * as Monaco from 'monaco-editor'
import type { BigQueryDryRunResult } from '../src/shared/bigquery/dry-run'
import { serializeCrossEngineSql } from '../src/shared/multi-query'
import { defaultSettings } from '../src/shared/settings/catalog'
import { formatBytes, formatDollars, processedFact } from '../src/shared/bigquery/cost'
import { runSummary } from '../src/renderer/src/results/status'
import { BigQueryCostService, costOptOut, dryRunMarkerOwner, type CostPromptRequest } from '../src/renderer/src/services/bigquery-cost'
import { CostPromptService, costPromptText, multiCostPromptText } from '../src/renderer/src/services/bigquery-cost-prompt'
import { costChip } from '../src/renderer/src/BigQueryCostChip'
import { computeContextKeys } from '../src/renderer/src/core/contextkeys'
import { commandAllowsProvider } from '../src/shared/commands/catalog'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import { executeMultiTab, MultiExecutePromptService } from '../src/renderer/src/services/multi-execute'
import { documentFixture, TestModel } from './fixtures/documents'

/** The prompt on screen longest (each query tab shows its own; one that belongs to no tab shows over the main window). */
const shownSingle = (prompts: CostPromptService) => { const item = prompts.shown()[0]; return item?.kind === 'single' ? item : undefined }
const shownMulti = (prompts: CostPromptService) => { const item = prompts.shown()[0]; return item?.kind === 'multi' ? item : undefined }

// The backend's BigQueryCost reads the same file (BigQueryExecutionChecks), so both write the same text.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/bigquery/cost.json', import.meta.url), 'utf8')) as { cases: { bytes: number; text: string; dollars: string }[] }

describe('BigQuery cost text', () => {
  it('writes bytes in binary units and on-demand dollars as the backend does', () => {
    expect(fixture.cases.length).toBeGreaterThan(10)
    for (const { bytes, text, dollars } of fixture.cases) {
      expect(formatBytes(bytes), String(bytes)).toBe(text)
      expect(formatDollars(bytes), String(bytes)).toBe(dollars)
    }
  })

  it('shows the bytes processed beside the row count in the Results status', () => {
    const base = { status: 'completed' as const, elapsedMs: 1200, rows: 3, completedBatches: 1, totalBatches: 1 }
    expect(runSummary(base).facts.some(fact => fact.includes('processed'))).toBe(false)
    const facts = runSummary({ ...base, bytesProcessed: 1331439862 }).facts
    expect(facts[1]).toBe(processedFact(1331439862))
    expect(facts[1]).toBe('1.24 GiB processed · < $0.01')
    expect(runSummary({ ...base, bytesProcessed: 0 }).facts[1]).toBe('0 B processed · $0.00')
  })
})

describe('BigQueryCostService: multi-server and Cross-Engine live diagnostics (Finding 1)', () => {
  const bqUuid = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`
  const sqlUuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

  function createCostHarness(conns: readonly LiveConnection[], dryRunImpl: (req: Parameters<BigQueryCostService['deps']['api']['bigQueryDryRun']>[0]) => Promise<{ ok: true; value: BigQueryDryRunResult } | { ok: false; error: string; code?: string }>) {
    const f = documentFixture()
    const connMap = new Map(conns.map(c => [c.id, c]))
    const markers = new Map<unknown, Monaco.editor.IMarkerData[]>()
    const setModelMarkers = vi.fn((model: unknown, _owner: string, list: Monaco.editor.IMarkerData[]) => {
      markers.set(model, list)
    })
    const timers: (() => void)[] = []
    const dryRun = vi.fn(dryRunImpl)
    const settingValues = { ...defaultSettings, 'textEditor.googleSql.dryRunDiagnostics': true }
    const service = new BigQueryCostService({
      api: { bigQueryDryRun: dryRun as never },
      documents: f.documents,
      connections: {
        get: id => connMap.get(id),
        isLive: id => connMap.has(id),
        subscribe: () => () => {}
      },
      settings: {
        get: key => settingValues[key],
        subscribe: () => () => {},
        choose: async () => {}
      },
      events: { subscribe: () => ({ dispose() {} }) },
      monaco: { MarkerSeverity: { Error: 8 } as typeof Monaco.MarkerSeverity, editor: { setModelMarkers } },
      ask: vi.fn(async () => ({ run: true })),
      optOut: costOptOut({ loadConnectionLibrary: async () => ({ ok: false, error: 'none' }), setBigQueryCostPrompt: async () => ({ ok: true, value: true }) }),
      schedule: cb => { timers.push(cb); return timers.length as unknown as ReturnType<typeof setTimeout> }
    })
    const runTimers = async () => {
      for (const cb of timers.splice(0)) cb()
      await new Promise(resolve => { setTimeout(resolve, 0) })
    }
    return { f, service, dryRun, markers, setModelMarkers, runTimers }
  }

  it('dry-runs multi-server BigQuery tabs using first enabled live target dataset and omitting sessionId', async () => {
    const bq1: LiveConnection = { id: bqUuid(1), server: 'proj-1', database: 'ds_one', serverVersion: '', generation: 1, providerId: 'bigquery', options: { provider: 'bigquery', project: 'proj-1', authentication: 'gcloud' } } as LiveConnection
    const bq2: LiveConnection = { id: bqUuid(2), server: 'proj-2', database: 'ds_two', serverVersion: '', generation: 1, providerId: 'bigquery', options: { provider: 'bigquery', project: 'proj-2', authentication: 'gcloud' } } as LiveConnection
    const h = createCostHarness([bq1, bq2], async () => ({ ok: true, value: { bytesProcessed: 4096 } }))

    const doc = h.f.documents.openMultiQuery({
      mode: 'same',
      provider: 'bigquery',
      sql: 'SELECT 1',
      targets: [
        { targetId: bqUuid(10), connectionId: bq1.id, database: 'ds_one', enabled: false, provider: 'bigquery' },
        { targetId: bqUuid(20), connectionId: bq2.id, database: 'ds_two', enabled: true, provider: 'bigquery' }
      ]
    })

    h.f.model(doc.id).edit('SELECT * FROM ds_two.orders')
    await h.runTimers()

    expect(h.dryRun).toHaveBeenCalledTimes(1)
    expect(h.dryRun).toHaveBeenCalledWith({ connectionId: bq2.id, sql: 'SELECT * FROM ds_two.orders', dataset: 'ds_two' })
    expect('sessionId' in h.dryRun.mock.calls[0]![0]).toBe(false)
    expect(h.service.getSnapshot().get(doc.id)).toEqual({ phase: 'estimate', bytes: 4096 })
    h.service.dispose()
  })

  it('dry-runs Cross-Engine Split secondary model and maps Cross-Engine File errors using bigQueryStartLine', async () => {
    const sql1: LiveConnection = { id: sqlUuid(1), server: 'sql-1', database: 'Sales', serverVersion: '16.0', generation: 1, providerId: 'sqlserver', options: { provider: 'sqlserver', server: 'sql-1', database: 'Sales', authentication: 'sql', trustServerCertificate: true } } as LiveConnection
    const bq1: LiveConnection = { id: bqUuid(1), server: 'proj-1', database: 'analytics', serverVersion: '', generation: 1, providerId: 'bigquery', options: { provider: 'bigquery', project: 'proj-1', authentication: 'gcloud' } } as LiveConnection
    const h = createCostHarness([sql1, bq1], async req => {
      if ('sql' in req && req.sql.includes('BAD_COL')) {
        return { ok: false, code: 'SQL_ERROR', error: 'Unrecognized name: BAD_COL at [2:8]' }
      }
      return { ok: true, value: { bytesProcessed: 2048 } }
    })

    const doc = h.f.documents.openMultiQuery({
      mode: 'cross',
      sql: 'SELECT 1\nFROM dbo.Sales',
      bigQuerySql: 'SELECT 2',
      targets: [
        { targetId: sqlUuid(10), connectionId: sql1.id, database: 'Sales', enabled: true, provider: 'sqlserver' },
        { targetId: bqUuid(10), connectionId: bq1.id, database: 'analytics', enabled: true, provider: 'bigquery' }
      ]
    })

    // 1. Split mode observes the secondary GoogleSQL model.
    const secModel = h.f.documents.getSecondaryModel(doc.id) as unknown as TestModel
    secModel.edit('SELECT 20 FROM analytics.events')
    await h.runTimers()
    expect(h.dryRun).toHaveBeenCalledTimes(1)
    expect(h.dryRun).toHaveBeenCalledWith({ connectionId: bq1.id, sql: 'SELECT 20 FROM analytics.events', dataset: 'analytics' })
    expect(h.service.getSnapshot().get(doc.id)).toEqual({ phase: 'estimate', bytes: 2048 })

    // 2. Switch to File mode: extracts GoogleSQL block and offsets [2:8] by bigQueryStartLine!
    expect(h.f.documents.setCrossView(doc.id, 'file')).toEqual({ ok: true })
    expect(h.service.getSnapshot().get(doc.id)).toBeUndefined()
    // Line 1: -- #Dialect="sqlserver"
    // Line 2: SELECT 1
    // Line 3: FROM dbo.Sales
    // Line 4: -- #Dialect="bigquery"
    // Line 5: SELECT 1
    // Line 6: SELECT BAD_COL
    const fileText = serializeCrossEngineSql('SELECT 1\nFROM dbo.Sales', 'SELECT 1\nSELECT BAD_COL')
    h.f.model(doc.id).edit(fileText)
    await h.runTimers()

    expect(h.dryRun).toHaveBeenCalledTimes(2)
    expect(h.dryRun.mock.calls[1]![0]).toEqual({ connectionId: bq1.id, sql: 'SELECT 1\nSELECT BAD_COL', dataset: 'analytics' })
    expect(h.service.getSnapshot().get(doc.id)).toMatchObject({ phase: 'refused' })
    const primaryModel = h.f.documents.getModel(doc.id)!
    const placed = h.markers.get(primaryModel) ?? []
    expect(placed).toHaveLength(1)
    // bigQueryStartLine is 5; error at [2:8] maps to line 5 + 2 - 1 = 6!
    expect(placed[0]!.startLineNumber).toBe(6)
    expect(placed[0]!.startColumn).toBe(8)
    expect(h.setModelMarkers).toHaveBeenCalledWith(primaryModel, dryRunMarkerOwner, expect.any(Array))

    // 3. Malformed File mode clears markers and estimate without sending a dry run.
    h.f.model(doc.id).edit('SELECT 1 -- broken headers')
    await h.runTimers()
    expect(h.dryRun).toHaveBeenCalledTimes(2)
    expect(h.markers.get(primaryModel)).toEqual([])
    expect(h.service.getSnapshot().get(doc.id)).toBeUndefined()

    h.service.dispose()
  })

  it('R3 Finding 1: connectionForRemote never falls back to first multiMode target when connectionForResult is absent or becomes closed mid-dry-run', async () => {
    const bq1: LiveConnection = { id: bqUuid(1), server: 'proj-1', database: 'ds_one', serverVersion: '', generation: 1, providerId: 'bigquery', options: { provider: 'bigquery', project: 'proj-1', authentication: 'gcloud' } } as LiveConnection
    const bq2: LiveConnection = { id: bqUuid(2), server: 'proj-2', database: 'ds_two', serverVersion: '', generation: 1, providerId: 'bigquery', options: { provider: 'bigquery', project: 'proj-2', authentication: 'gcloud' } } as LiveConnection
    const f = documentFixture()
    const liveIds = new Set([bq1.id, bq2.id])
    const connMap = new Map([[bq1.id, bq1], [bq2.id, bq2]])
    const resultOwners = new Map<number, string>([[10, bq1.id], [20, bq2.id]])
    let resolveDryRun!: (value: { ok: true; value: BigQueryDryRunResult }) => void
    const dryRun = vi.fn(() => new Promise<{ ok: true; value: BigQueryDryRunResult }>(resolve => { resolveDryRun = resolve }))
    const ask = vi.fn(async () => ({ run: true }))

    const service = new BigQueryCostService({
      api: { bigQueryDryRun: dryRun as never },
      documents: f.documents,
      connections: { get: id => connMap.get(id), isLive: id => liveIds.has(id), subscribe: () => () => {} },
      settings: { get: key => defaultSettings[key], subscribe: () => () => {}, choose: async () => {} },
      events: { subscribe: () => ({ dispose() {} }) },
      monaco: { MarkerSeverity: { Error: 8 } as typeof Monaco.MarkerSeverity, editor: { setModelMarkers: vi.fn() } },
      ask,
      optOut: costOptOut({ loadConnectionLibrary: async () => ({ ok: false, error: 'none' }), setBigQueryCostPrompt: async () => ({ ok: true, value: true }) }),
      connectionForResult: (_tabId, resultId) => resultOwners.get(resultId)
    })

    const doc = f.documents.openMultiQuery({
      mode: 'same',
      provider: 'bigquery',
      sql: 'SELECT 1',
      targets: [
        { targetId: bqUuid(10), connectionId: bq1.id, database: 'ds_one', enabled: true, provider: 'bigquery' },
        { targetId: bqUuid(20), connectionId: bq2.id, database: 'ds_two', enabled: true, provider: 'bigquery' }
      ]
    })

    // 1. Unmapped resultId must NOT fall back to bq1 (zero dry-run IPC).
    await expect(service.estimateRemote(doc.id, { resultId: 999, generation: 1, kind: 'sample', rows: 10, method: 'first' }))
      .rejects.toThrow('no longer connected')
    await expect(service.beforeRemote(doc.id, { resultId: 999, generation: 1, kind: 'view', sort: [] }))
      .rejects.toThrow('no longer connected')
    expect(dryRun).not.toHaveBeenCalled()

    // 2. Mapped resultId whose connection is not live must NOT fall back to bq1.
    liveIds.delete(bq2.id)
    await expect(service.beforeRemote(doc.id, { resultId: 20, generation: 1, kind: 'view', sort: [] }))
      .rejects.toThrow('no longer connected')
    expect(dryRun).not.toHaveBeenCalled()

    // 3. Result on first target (bq1) closes while beforeRemote dry-run is in flight -> returns undefined WITHOUT prompting!
    const remotePending = service.beforeRemote(doc.id, { resultId: 10, generation: 1, kind: 'view', sort: [] })
    expect(dryRun).toHaveBeenCalledTimes(1)
    resultOwners.delete(10)
    resolveDryRun({ ok: true, value: { bytesProcessed: 50 * 2 ** 30 } })
    await expect(remotePending).resolves.toBeUndefined()
    expect(ask).not.toHaveBeenCalled()

    service.dispose()
  })

  it('R3 Finding 5: shares incompleteEstimateWarning opt-out tracking synchronously between BigQueryCostService and executeMultiTab', async () => {
    const bq1: LiveConnection = { id: bqUuid(1), server: 'proj-1', database: 'ds_one', serverVersion: '', generation: 1, providerId: 'bigquery', options: { provider: 'bigquery', project: 'proj-1', authentication: 'gcloud' } } as LiveConnection
    const f = documentFixture()
    const connMap = new Map([[bq1.id, bq1]])
    let settingValues = { ...defaultSettings, 'queryExecution.bigQuery.incompleteEstimateWarning': true }
    let releaseSave!: () => void
    let saveGate = new Promise<void>(resolve => { releaseSave = resolve })
    const settings = {
      get: <K extends keyof typeof defaultSettings>(key: K) => settingValues[key],
      subscribe: () => () => {},
      choose: async <K extends keyof typeof defaultSettings>(key: K, value: (typeof defaultSettings)[K]) => {
        await saveGate
        settingValues = { ...settingValues, [key]: value }
      }
    }
    const costPrompts = new CostPromptService()
    const optOut = costOptOut({ loadConnectionLibrary: async () => ({ ok: false, error: 'none' }), setBigQueryCostPrompt: async () => ({ ok: true, value: true }) })
    const dryRun = vi.fn(async () => ({ ok: true as const, value: { bytesProcessed: 0, incomplete: 'zeroBytes' as const } }))

    const costService = new BigQueryCostService({
      api: { bigQueryDryRun: dryRun as never },
      documents: f.documents,
      connections: { get: id => connMap.get(id), isLive: id => connMap.has(id), subscribe: () => () => {} },
      settings,
      events: { subscribe: () => ({ dispose() {} }) },
      monaco: { MarkerSeverity: { Error: 8 } as typeof Monaco.MarkerSeverity, editor: { setModelMarkers: vi.fn() } },
      ask: (req, signal, stillAsks, onAnswer) => costPrompts.ask(req, signal, stillAsks, onAnswer),
      optOut
    })

    const singleDoc = f.documents.create('single.sql', 'SELECT 1', 'ds_one', bq1.id)
    const multiDoc = f.documents.openMultiQuery({
      mode: 'same',
      provider: 'bigquery',
      sql: 'SELECT 2',
      targets: [{ targetId: bqUuid(10), connectionId: bq1.id, database: 'ds_one', enabled: true, provider: 'bigquery' }]
    })
    const executeMulti = vi.fn(async () => {})
    const multiDeps = {
      documents: f.documents,
      connections: { get: (id: string) => connMap.get(id), isLive: (id: string) => connMap.has(id) },
      queries: { isRunning: () => false, executeMulti, refuseReadOnly: vi.fn() },
      settings,
      api: { bigQueryDryRun: dryRun as never },
      optOut,
      costPrompts,
      multiExecutePrompts: new MultiExecutePromptService(),
      notify: vi.fn(),
      disableIncompleteWarning: () => settings.choose('queryExecution.bigQuery.incompleteEstimateWarning', false)
    }

    // Direction A: BigQueryCostService opts out while settings.choose is in flight -> the executeMultiTab tab's prompt on screen beside it closes as moot synchronously.
    const singleRun = costService.beforeExecute(singleDoc.id, 'SELECT 1')
    const multiRun = executeMultiTab(multiDoc.id, multiDeps)
    await new Promise(resolve => { setTimeout(resolve, 0) })
    expect(costPrompts.shown()).toHaveLength(2)
    const first = shownSingle(costPrompts)!
    expect(first.request.prompt.kind).toBe('incomplete')
    costPrompts.answer(first.id, { run: true, dontAskAgain: true })
    expect(shownSingle(costPrompts)).toBeUndefined()
    releaseSave()
    await expect(singleRun).resolves.toBe(true)
    await expect(multiRun).resolves.toMatchObject({ status: 'executed' })

    // Direction B: executeMultiTab opts out while disableIncompleteWarning is in flight -> the BigQueryCostService tab's prompt on screen beside it closes as moot synchronously.
    settingValues = { ...defaultSettings, 'queryExecution.bigQuery.incompleteEstimateWarning': true }
    saveGate = new Promise<void>(resolve => { releaseSave = resolve })
    const singleDoc2 = f.documents.create('single2.sql', 'SELECT 3', 'ds_one', bq1.id)
    const multiRun2 = executeMultiTab(multiDoc.id, multiDeps)
    const singleRun2 = costService.beforeExecute(singleDoc2.id, 'SELECT 3')
    await new Promise(resolve => { setTimeout(resolve, 0) })
    const second = shownSingle(costPrompts)!
    expect(second.request.prompt.kind).toBe('incomplete')
    costPrompts.answer(second.id, { run: true, dontAskAgain: true })
    expect(shownSingle(costPrompts)).toBeUndefined()
    releaseSave()
    await expect(multiRun2).resolves.toMatchObject({ status: 'executed' })
    await expect(singleRun2).resolves.toBe(true)

    costService.dispose()
    costPrompts.dispose()
  })

  it('R4 D1 #1: status() returns undefined in Cross-Engine Split when primary T-SQL pane is focused, shows BigQuery status on secondary pane, and preserves status in File mode', async () => {
    const sql1: LiveConnection = { id: sqlUuid(1), server: 'sql-1', database: 'Sales', serverVersion: '16.0', generation: 1, providerId: 'sqlserver', options: { provider: 'sqlserver', server: 'sql-1', database: 'Sales', authentication: 'sql', trustServerCertificate: true } } as LiveConnection
    const bq1: LiveConnection = { id: bqUuid(1), server: 'proj-1', database: 'analytics', serverVersion: '', generation: 1, providerId: 'bigquery', options: { provider: 'bigquery', project: 'proj-1', authentication: 'gcloud' } } as LiveConnection
    const h = createCostHarness([sql1, bq1], async () => ({ ok: true, value: { bytesProcessed: 1024 } }))

    const doc = h.f.documents.openMultiQuery({
      mode: 'cross',
      sql: 'SELECT 1',
      bigQuerySql: 'SELECT 2',
      targets: [
        { targetId: sqlUuid(10), connectionId: sql1.id, database: 'Sales', enabled: true, provider: 'sqlserver' },
        { targetId: bqUuid(10), connectionId: bq1.id, database: 'analytics', enabled: true, provider: 'bigquery' }
      ]
    })

    // Produce a BigQuery dry-run estimate on the secondary GoogleSQL model.
    const secModel = h.f.documents.getSecondaryModel(doc.id) as unknown as TestModel
    secModel.edit('SELECT 42 FROM analytics.events')
    await h.runTimers()
    expect(h.service.getSnapshot().get(doc.id)).toEqual({ phase: 'estimate', bytes: 1024 })

    // Primary T-SQL pane focused (default or explicit): BigQuery status must NOT shadow T-SQL diagnostics.
    expect(h.service.status(doc.id)).toBeUndefined()
    h.f.documents.setActivePane(doc.id, 'primary')
    expect(h.service.status(doc.id)).toBeUndefined()

    // Secondary GoogleSQL pane focused: BigQuery status is returned.
    h.f.documents.setActivePane(doc.id, 'secondary')
    expect(h.service.status(doc.id)).toMatchObject({ label: 'BigQuery: no issues' })

    // Returning to primary hides BigQuery status again.
    h.f.documents.setActivePane(doc.id, 'primary')
    expect(h.service.status(doc.id)).toBeUndefined()

    // Cross-Engine File mode preserves BigQuery dry-run status regardless of activePane.
    expect(h.f.documents.setCrossView(doc.id, 'file')).toEqual({ ok: true })
    h.f.model(doc.id).edit(serializeCrossEngineSql('SELECT 1', 'SELECT 99 FROM analytics.events'))
    await h.runTimers()
    expect(h.service.status(doc.id)).toMatchObject({ label: 'BigQuery: no issues' })

    h.service.dispose()
  })

  it('R7 #5: CostPromptService short-circuits ask() and askMulti() immediately after dispose()', async () => {
    const prompts = new CostPromptService()
    const pendingBefore = prompts.ask({
      prompt: { kind: 'threshold', bytes: 15 * 1024 ** 3 },
      connection: 'proj-before',
      thresholdBytes: 10 * 1024 ** 3,
      prices: true
    })
    prompts.dispose()
    await expect(pendingBefore).resolves.toEqual({ run: false })

    const afterSingle = await prompts.ask({
      prompt: { kind: 'threshold', bytes: 15 * 1024 ** 3 },
      connection: 'proj-after',
      thresholdBytes: 10 * 1024 ** 3,
      prices: true
    })
    const afterMulti = await prompts.askMulti({
      kind: 'multi',
      prices: true,
      totalBytes: 20 * 1024 ** 3,
      projects: [{ connectionId: 'c1', label: 'proj-after', prompt: { kind: 'threshold', bytes: 20 * 1024 ** 3 }, thresholdBytes: 10 * 1024 ** 3 }]
    })
    expect(afterSingle).toEqual({ run: false })
    expect(afterMulti).toEqual({ run: false })
    expect(prompts.getSnapshot()).toEqual({ tabs: new Map() })
  })
})

describe("BigQuery cost prompt: Don't ask again in this tab", () => {
  const GiB = 2 ** 30
  const bqUuid = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`
  const bq = (n: number): LiveConnection => ({ id: bqUuid(n), server: `proj-${n}`, database: 'ds', serverVersion: '', generation: 1, providerId: 'bigquery', options: { provider: 'bigquery', project: `proj-${n}`, authentication: 'gcloud' } }) as LiveConnection

  function harness(conns: readonly LiveConnection[], settingValues: Record<string, unknown> = { ...defaultSettings }) {
    const f = documentFixture()
    const connMap = new Map(conns.map(c => [c.id, c]))
    const saved = vi.fn(async () => ({ ok: true as const, value: true }))
    const optOut = costOptOut({ loadConnectionLibrary: async () => ({ ok: false, error: 'none' }), setBigQueryCostPrompt: saved })
    const costPrompts = new CostPromptService()
    const resultOwners = new Map<number, string>()
    const connectionListeners = new Set<() => void>()
    const publishConnections = () => { for (const listener of connectionListeners) listener() }
    const bytesFor = new Map<string, number>()
    const dryRun = vi.fn(async (req: { connectionId: string }) => ({ ok: true as const, value: { bytesProcessed: bytesFor.get(req.connectionId) ?? 20 * GiB } }))
    const settings = { get: (key: string) => settingValues[key], subscribe: () => () => {}, choose: async () => {} } as never
    const service = new BigQueryCostService({
      api: { bigQueryDryRun: dryRun as never },
      documents: f.documents,
      connections: { get: id => connMap.get(id) ?? [...connMap.values()].find(c => c.targetId === id), isLive: id => connMap.has(id), subscribe: listener => { connectionListeners.add(listener); return () => connectionListeners.delete(listener) } },
      settings,
      events: { subscribe: () => ({ dispose() {} }) },
      monaco: { MarkerSeverity: { Error: 8 } as typeof Monaco.MarkerSeverity, editor: { setModelMarkers: vi.fn() } },
      ask: (req, signal, stillAsks, onAnswer) => costPrompts.ask(req, signal, stillAsks, onAnswer),
      optOut,
      connectionForResult: (_tabId, resultId) => resultOwners.get(resultId)
    })
    const answerNext = async (answer: Parameters<CostPromptService['answer']>[1]) => {
      await vi.waitFor(() => expect(costPrompts.shown()[0]).toBeDefined())
      const shown = costPrompts.shown()[0]!
      costPrompts.answer(shown.id, answer)
      return shown.request
    }
    const multiDeps = (tabId: string, executeMulti = vi.fn(async () => {})) => ({
      documents: f.documents,
      connections: { get: (id: string) => connMap.get(id), isLive: (id: string) => connMap.has(id) },
      queries: { isRunning: () => false, executeMulti, refuseReadOnly: vi.fn() },
      settings,
      api: { bigQueryDryRun: dryRun as never },
      optOut: service.optOutForTab(tabId),
      costPrompts,
      multiExecutePrompts: new MultiExecutePromptService(),
      notify: vi.fn()
    })
    return { f, service, costPrompts, saved, dryRun, bytesFor, answerNext, settings, connMap, optOut, multiDeps, publishConnections, resultOwners }
  }

  it('stops asking in that tab only, keeps the connection asking elsewhere, and saves nothing', async () => {
    const conn = bq(1)
    const h = harness([conn])
    const first = h.f.documents.create('a.sql', 'SELECT 1', 'ds', conn.id)
    const second = h.f.documents.create('b.sql', 'SELECT 2', 'ds', conn.id)
    expect(h.service.tabPrompt(first.id)).toBe('asks')

    const run = h.service.beforeExecute(first.id, 'SELECT 1')
    const request = await h.answerNext({ run: true, dontAskAgain: true, scope: 'tab' })
    expect(request.tabScope).toBe(true)
    await expect(run).resolves.toBe(true)
    expect(h.saved).not.toHaveBeenCalled()
    expect(h.service.tabPrompt(first.id)).toBe('skipped')
    expect(h.service.tabPrompts.getSnapshot()).toEqual({ [first.id]: 'skipped', [second.id]: 'asks' })
    expect(h.service.asksAboveThreshold(first.id)).toBe('tab')
    expect(h.costPrompts.lastScope).toBe('tab')

    // The same tab runs without a prompt; the other tab on the same connection still asks.
    await expect(h.service.beforeExecute(first.id, 'SELECT 1 + 1')).resolves.toBe(true)
    expect(shownSingle(h.costPrompts)).toBeUndefined()
    const other = h.service.beforeExecute(second.id, 'SELECT 2')
    await h.answerNext({ run: false })
    await expect(other).resolves.toBe(false)
    h.service.dispose()
  })

  it('keeps the connection-wide choice when the connection scope is picked', async () => {
    const conn = bq(1)
    const h = harness([conn])
    const tab = h.f.documents.create('a.sql', 'SELECT 1', 'ds', conn.id)
    const run = h.service.beforeExecute(tab.id, 'SELECT 1')
    await h.answerNext({ run: true, dontAskAgain: true, scope: 'connection' })
    await expect(run).resolves.toBe(true)
    expect(h.saved).toHaveBeenCalledTimes(1)
    expect(h.service.tabPrompt(tab.id)).toBe('off')
    expect(h.costPrompts.lastScope).toBe('connection')
    h.service.dispose()
  })

  it('ends when the tab changes connection or closes, and the toggle turns it off and on', async () => {
    const one = bq(1), two = bq(2)
    const h = harness([one, two])
    const tab = h.f.documents.create('a.sql', 'SELECT 1', 'ds', one.id)
    h.service.toggleTabPrompt(tab.id)
    expect(h.service.tabPrompt(tab.id)).toBe('skipped')
    h.service.toggleTabPrompt(tab.id)
    expect(h.service.tabPrompt(tab.id)).toBe('asks')

    h.service.dontAskInTab(tab.id, [one.id])
    h.f.documents.update(tab.id, { connectionId: two.id })
    expect(h.service.tabPrompt(tab.id)).toBe('asks')
    // Back on the first connection, the old choice is gone.
    h.f.documents.update(tab.id, { connectionId: one.id })
    expect(h.service.skipsInTab(tab.id, one.id)).toBe(false)

    h.service.dontAskInTab(tab.id, [one.id])
    await h.f.documents.close(tab.id)
    expect(h.service.skipsInTab(tab.id, one.id)).toBe(false)
    expect(h.service.tabPrompts.getSnapshot()).toEqual({})
    h.service.dispose()
  })

  it("is 'off' when Options turns the prompt off, so the toggle does nothing", () => {
    const conn = bq(1)
    const h = harness([conn], { ...defaultSettings, 'queryExecution.bigQuery.costPrompt': false })
    const tab = h.f.documents.create('a.sql', 'SELECT 1', 'ds', conn.id)
    expect(h.service.tabPrompt(tab.id)).toBe('off')
    h.service.toggleTabPrompt(tab.id)
    expect(h.service.skipsInTab(tab.id, conn.id)).toBe(false)
    h.service.dispose()
  })

  it('offers only the connection scope where no tab owns the prompt (Script As)', async () => {
    const conn = bq(1)
    const h = harness([conn])
    const run = h.service.beforeScript(conn.id, { bytesProcessed: 20 * GiB })
    const request = await h.answerNext({ run: false })
    expect(request.tabScope).toBeUndefined()
    expect(costPromptText(request as CostPromptRequest).scopes).toBeUndefined()
    await expect(run).resolves.toEqual({ run: false })
    h.service.dispose()
  })

  it('records a multi-server tab scope for its flagged targets through optOutForTab', async () => {
    const one = bq(1), two = bq(2)
    const h = harness([one, two])
    const doc = h.f.documents.openMultiQuery({
      mode: 'same', provider: 'bigquery', sql: 'SELECT 9',
      targets: [{ targetId: bqUuid(10), connectionId: one.id, database: 'ds', enabled: true, provider: 'bigquery' }]
    })
    const executeMulti = vi.fn(async () => {})
    const deps = h.multiDeps(doc.id, executeMulti)
    const run = executeMultiTab(doc.id, deps)
    const request = await h.answerNext({ run: true, dontAskAgain: true, scope: 'tab' })
    expect(request.tabScope).toBe(true)
    await expect(run).resolves.toMatchObject({ status: 'executed' })
    expect(h.saved).not.toHaveBeenCalled()
    expect(h.service.skipsInTab(doc.id, one.id)).toBe(true)
    expect(deps.optOut.asks(one)).toBe(false)
    // The second run asks nothing.
    await expect(executeMultiTab(doc.id, deps)).resolves.toMatchObject({ status: 'executed' })
    expect(executeMulti).toHaveBeenCalledTimes(2)
    h.service.dispose()
  })

  it('in a Cross-Engine tab, covers every BigQuery target that asks, not only the one over the threshold', async () => {
    const sql = { id: '00000000-0000-4000-8000-000000000001', server: 'sql-1', database: 'Sales', serverVersion: '16.0', generation: 1, providerId: 'sqlserver', options: { provider: 'sqlserver', server: 'sql-1', database: 'Sales', authentication: 'sql', trustServerCertificate: true } } as LiveConnection
    const over = bq(1), under = bq(2)
    const h = harness([sql, over, under])
    h.bytesFor.set(under.id, GiB)
    const doc = h.f.documents.openMultiQuery({
      mode: 'cross', sql: 'SELECT 1 FROM dbo.Orders', bigQuerySql: 'SELECT 2',
      targets: [
        { targetId: '00000000-0000-4000-8000-000000000010', connectionId: sql.id, database: 'Sales', enabled: true, provider: 'sqlserver' },
        { targetId: bqUuid(10), connectionId: over.id, database: 'ds', enabled: true, provider: 'bigquery' },
        { targetId: bqUuid(20), connectionId: under.id, database: 'ds', enabled: true, provider: 'bigquery' }
      ]
    })
    const executeMulti = vi.fn(async () => {})
    const deps = h.multiDeps(doc.id, executeMulti)
    const run = executeMultiTab(doc.id, deps)
    const request = await h.answerNext({ run: true, dontAskAgain: true, scope: 'tab' })
    expect(request.tabScope).toBe(true)
    await expect(run).resolves.toMatchObject({ status: 'executed' })
    expect(h.saved).not.toHaveBeenCalled()
    expect(h.service.skipsInTab(doc.id, over.id)).toBe(true)
    expect(h.service.skipsInTab(doc.id, under.id)).toBe(true)
    // The menu and the chip agree: the tab no longer asks.
    expect(h.service.tabPrompt(doc.id)).toBe('skipped')
    expect(h.service.asksAboveThreshold(doc.id)).toBe('tab')
    // The target that was under the threshold goes over; the tab still does not ask.
    h.bytesFor.set(under.id, 30 * GiB)
    await expect(executeMultiTab(doc.id, deps)).resolves.toMatchObject({ status: 'executed' })
    expect(shownMulti(h.costPrompts)).toBeUndefined()
    expect(executeMulti).toHaveBeenCalledTimes(2)
    h.service.dispose()
  })

  it('survives a reconnect, a disconnect and connect, and a target turned off and on', () => {
    const target = bqUuid(90)
    const before = { ...bq(1), targetId: target } as LiveConnection
    const after = { ...bq(2), server: 'proj-1', targetId: target } as LiveConnection
    const h = harness([before])
    const tab = h.f.documents.create('a.sql', 'SELECT 1', 'ds', before.id)
    h.f.documents.update(tab.id, { targetId: target })
    h.service.toggleTabPrompt(tab.id)
    expect(h.service.tabPrompt(tab.id)).toBe('skipped')
    // A reconnect: the connection publishes its new id first, and the document follows later.
    h.connMap.delete(before.id)
    h.connMap.set(after.id, after)
    h.publishConnections()
    h.f.documents.update(tab.id, { connectionId: after.id })
    expect(h.service.skipsInTab(tab.id, after.id)).toBe(true)
    expect(h.service.tabPrompt(tab.id)).toBe('skipped')
    // A disconnect clears the document's connection but keeps its target; connecting again keeps the choice.
    h.f.documents.update(tab.id, { connectionId: undefined })
    h.f.documents.update(tab.id, { connectionId: after.id })
    expect(h.service.tabPrompt(tab.id)).toBe('skipped')
    // Another target ends it.
    const other = { ...bq(3), targetId: bqUuid(91) } as LiveConnection
    h.connMap.set(other.id, other)
    h.f.documents.update(tab.id, { connectionId: other.id, targetId: other.targetId })
    h.f.documents.update(tab.id, { connectionId: after.id, targetId: target })
    expect(h.service.tabPrompt(tab.id)).toBe('asks')

    // A multi-server target turned off and on keeps the choice.
    const doc = h.f.documents.openMultiQuery({
      mode: 'same', provider: 'bigquery', sql: 'SELECT 9',
      targets: [{ targetId: target, connectionId: after.id, database: 'ds', enabled: true, provider: 'bigquery' }, { targetId: other.targetId, connectionId: other.id, database: 'ds', enabled: true, provider: 'bigquery' }]
    })
    h.service.toggleTabPrompt(doc.id)
    h.f.documents.updateMultiTarget(doc.id, 1, { enabled: false })
    h.f.documents.updateMultiTarget(doc.id, 1, { enabled: true })
    expect(h.service.tabPrompt(doc.id)).toBe('skipped')
    expect(h.service.asksAboveThreshold(doc.id)).toBe('tab')
    h.service.dispose()
  })

  it('survives a reconnect that merges the target into an equal one, and a tab that had no target', () => {
    const before = { ...bq(1), targetId: bqUuid(90) } as LiveConnection
    const merged = { ...bq(2), server: 'proj-1', options: before.options, targetId: bqUuid(91) } as LiveConnection
    const h = harness([before])
    const tab = h.f.documents.create('a.sql', 'SELECT 1', 'ds', before.id)
    h.service.toggleTabPrompt(tab.id)
    // The canonical target replaces both the id and the target; the project and account stay.
    h.connMap.delete(before.id)
    h.connMap.set(merged.id, merged)
    h.publishConnections()
    h.f.documents.update(tab.id, { connectionId: merged.id, targetId: merged.targetId })
    expect(h.service.tabPrompt(tab.id)).toBe('skipped')
    h.service.dispose()
  })

  it('honours the choice for a sort or filter in a multi-server tab whose targets are all turned off', async () => {
    const one = bq(1)
    const h = harness([one])
    const doc = h.f.documents.openMultiQuery({
      mode: 'same', provider: 'bigquery', sql: 'SELECT 9',
      targets: [{ targetId: bqUuid(10), connectionId: one.id, database: 'ds', enabled: true, provider: 'bigquery' }]
    })
    h.service.toggleTabPrompt(doc.id)
    h.f.documents.updateMultiTarget(doc.id, 0, { enabled: false })
    h.resultOwners.set(7, one.id)
    await expect(h.service.beforeRemote(doc.id, { resultId: 7, generation: 1, kind: 'view', sort: [] })).resolves.toEqual({ bytesProcessed: 20 * GiB })
    expect(shownSingle(h.costPrompts)).toBeUndefined()
    h.service.dispose()
  })

  it('is available in a Cross-Engine tab whose file view or T-SQL pane counts as SQL Server', () => {
    expect(commandAllowsProvider('query.askBeforeCostlyQueries', { activeDocumentProvider: 'sqlserver', explorerSelectionProvider: '' })).toBe(true)
    expect(commandAllowsProvider('query.askBeforeCostlyQueries', { activeDocumentProvider: 'bigquery', explorerSelectionProvider: '' })).toBe(true)
  })

  it("keeps the chip on its own target's choice when a target that asks joins later, while the menu says the tab asks", () => {
    const one = bq(1), two = bq(2)
    const h = harness([one, two])
    const doc = h.f.documents.openMultiQuery({
      mode: 'same', provider: 'bigquery', sql: 'SELECT 9',
      targets: [{ targetId: bqUuid(10), connectionId: one.id, database: 'ds', enabled: true, provider: 'bigquery' }]
    })
    h.service.toggleTabPrompt(doc.id)
    expect(h.service.asksAboveThreshold(doc.id)).toBe('tab')
    h.f.documents.setMultiTargets(doc.id, [
      { targetId: bqUuid(10), connectionId: one.id, database: 'ds', enabled: true, provider: 'bigquery' },
      { targetId: bqUuid(20), connectionId: two.id, database: 'ds', enabled: true, provider: 'bigquery' }
    ])
    expect(h.service.tabPrompt(doc.id)).toBe('asks')
    expect(h.service.asksAboveThreshold(doc.id)).toBe('tab')
    h.service.dispose()
  })

  it('covers a target that is off or disconnected when the choice is made', () => {
    const one = bq(1), two = bq(2), three = bq(3)
    const h = harness([one, two])
    const doc = h.f.documents.openMultiQuery({
      mode: 'same', provider: 'bigquery', sql: 'SELECT 9',
      targets: [
        { targetId: bqUuid(10), connectionId: one.id, database: 'ds', enabled: true, provider: 'bigquery' },
        { targetId: bqUuid(20), connectionId: two.id, database: 'ds', enabled: false, provider: 'bigquery' },
        { targetId: bqUuid(30), connectionId: three.id, database: 'ds', enabled: true, provider: 'bigquery' }
      ]
    })
    h.service.toggleTabPrompt(doc.id)
    h.f.documents.updateMultiTarget(doc.id, 1, { enabled: true })
    h.connMap.set(three.id, three)
    h.publishConnections()
    expect(h.service.skipsInTab(doc.id, two.id)).toBe(true)
    expect(h.service.skipsInTab(doc.id, three.id)).toBe(true)
    expect(h.service.tabPrompt(doc.id)).toBe('skipped')
    h.service.dispose()
  })

  it("does not offer in this tab for a result whose connection the tab no longer has", async () => {
    const one = bq(1), gone = bq(2)
    const h = harness([one, gone])
    const doc = h.f.documents.openMultiQuery({
      mode: 'same', provider: 'bigquery', sql: 'SELECT 9',
      targets: [{ targetId: bqUuid(10), connectionId: one.id, database: 'ds', enabled: true, provider: 'bigquery' }]
    })
    h.resultOwners.set(8, gone.id)
    const run = h.service.beforeRemote(doc.id, { resultId: 8, generation: 1, kind: 'view', sort: [] })
    const request = await h.answerNext({ run: false })
    expect(request.tabScope).toBeUndefined()
    await expect(run).resolves.toBeUndefined()
    h.service.dispose()
  })

  it('words the scopes in the single and multi-project prompts', () => {
    const prompt = { kind: 'threshold' as const, bytes: 20 * GiB }
    const single = costPromptText({ prompt, connection: 'acme', thresholdBytes: 10 * GiB, prices: false, tabScope: true })
    expect(single.optOut).toBe("Don't ask again")
    expect(single.scopes).toMatchObject({ tab: 'in this tab', connection: 'for acme' })
    expect(single.scopes!.notes.tab).toBe('Until this tab closes or changes connection. Other tabs still ask.')
    expect(costPromptText({ prompt, connection: 'acme', thresholdBytes: 10 * GiB, prices: false }).optOut).toBe("Don't ask again for acme")
    // The incomplete-estimate warning keeps its app-wide opt-out.
    expect(costPromptText({ prompt: { kind: 'incomplete', bytes: 0, reason: 'zeroBytes' }, connection: 'acme', thresholdBytes: 10 * GiB, prices: false, tabScope: true }).scopes).toBeUndefined()

    const entry = (label: string) => ({ connectionId: label, label, prompt, thresholdBytes: 10 * GiB })
    const multi = multiCostPromptText({ kind: 'multi', projects: [entry('a'), entry('b')], prices: false, totalBytes: 40 * GiB, tabScope: true })
    expect(multi.scopes).toMatchObject({ tab: 'in this tab', connection: 'for these 2 projects' })
    expect(multiCostPromptText({ kind: 'multi', projects: [entry('a')], prices: false, totalBytes: 20 * GiB }).optOut).toBe("Don't ask again for a")
  })

  it('marks the chip with a muted bell over the threshold when the tab does not ask', () => {
    const values = { ...defaultSettings }
    const state = { phase: 'estimate' as const, bytes: 20 * GiB }
    expect(costChip(state, values, true).icon).toBeUndefined()
    const skipped = costChip(state, values, 'tab')
    expect(skipped).toMatchObject({ tone: 'warning', icon: 'bell-slash' })
    expect(skipped.title).toContain('does not ask in this tab')
    expect(costChip(state, values, false).icon).toBe('bell-slash')
    expect(costChip({ phase: 'estimate', bytes: GiB }, values, 'tab').icon).toBeUndefined()
  })

  it("feeds the active tab's state to activeTabCostPrompt", () => {
    const base = { platform: 'linux' as const, documents: { documents: [{ id: 't1', kind: 'query' }], activeId: 't1', busy: false }, queries: {}, connections: [], quickInputVisible: false, wordWrap: false }
    expect(computeContextKeys({ ...base, tabCostPrompts: { t1: 'skipped' } } as never).activeTabCostPrompt).toBe('skipped')
    expect(computeContextKeys(base as never).activeTabCostPrompt).toBe('')
  })
})
