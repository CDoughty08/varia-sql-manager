// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import ConnectedOpenTransactionChip, { OpenTransactionChip, formatElapsedMmSs } from '../src/renderer/src/OpenTransactionPopover'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { CommandService } from '../src/renderer/src/core/commands'
import { computeContextKeys } from '../src/renderer/src/core/contextkeys'
import { queryContribution } from '../src/renderer/src/contributions/query'
import { windows } from '../src/renderer/src/core/windows'
import { EventBus } from '../src/renderer/src/core/events'
import { contextRecord } from '../src/shared/commands/context-keys'
import { commandCatalog } from '../src/shared/commands/catalog'
import { defaultSettings, settingDef } from '../src/shared/settings/catalog'
import { queryResultSchema } from '../src/shared/ipc/port-messages'
import { methodPolicies, optionsAllow } from '../src/shared/ipc/methods'
import { validateRequest, validateResult } from '../src/main/validation'
import type { ApiResult, QueryResult, SessionState, TransactionActionParams, TransactionActionResult } from '../src/shared/contracts'
import { DocumentService } from '../src/renderer/src/services/documents'
import { QueryService, type QueryApi, type TransactionIndicatorState } from '../src/renderer/src/services/queries'
import type { MultiResultsSink } from '../src/renderer/src/results/multi-results-contract'
import { deferred } from './fixtures/documents'

const createStubModel = (text: string, uri: string, language: string) => ({
  getValue: () => text, setValue: () => {}, uri: { toString: () => uri },
  getLanguageId: () => language, getVersionId: () => 1, getAlternativeVersionId: () => 1,
  onDidChangeContent: () => ({ dispose: () => {} }), updateOptions: () => {}, dispose: () => {}
}) as never

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(fn => fn())
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function mountChip(element: ReturnType<typeof createElement>) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const dispose = () => { act(() => { root.unmount() }); host.remove() }
  cleanups.push(dispose)
  act(() => { root.render(element) })
  return { host, root, dispose }
}

function makeQueryResult(overrides: Partial<QueryResult> = {}): QueryResult {
  return {
    resultSets: [],
    discardedResultSets: 0,
    messages: [],
    recordsAffected: 0,
    elapsedMs: 12,
    status: 'completed',
    completedBatches: 1,
    totalBatches: 1,
    database: 'master',
    messagesTruncated: false,
    budget: { usedBytes: 0, globalBytes: 1024, queryBytes: 1024, generation: 1, seq: 1 },
    completedAt: '2026-12-12T00:00:00.0000000+00:00',
    spid: 54,
    login: 'sa',
    ...overrides
  }
}

describe('Open transaction IPC, settings, and command catalog', () => {
  it('validates extended QueryResult transaction fields strictly', () => {
    const backendSummary = {
      ...makeQueryResult({ tranCount: 2, tranState: 'open', xactState: 'unknown', tranOpenedAt: 1_790_000_000_000 }),
      budget: { usedBytes: 0, globalBytes: 1024, queryBytes: 1024, seq: 1 }
    }
    expect(queryResultSchema.parse(backendSummary)).toMatchObject({ tranCount: 2, tranState: 'open', xactState: 'unknown' })
    expect(queryResultSchema.safeParse({ ...backendSummary, tranState: 'invalid' }).success).toBe(false)
    expect(queryResultSchema.safeParse({ ...backendSummary, xactState: 'broken' }).success).toBe(false)
    expect(queryResultSchema.safeParse({ ...backendSummary, tranCount: -1 }).success).toBe(false)
  })

  it('registers query.transactionAction with 60 s control policy on both providers', () => {
    const connId = crypto.randomUUID()
    const sessId = crypto.randomUUID()
    expect(methodPolicies['query.transactionAction']).toMatchObject({ kind: 'unary', lane: 'control', deadlineMs: 60_000, providers: ['sqlserver', 'bigquery'] })
    expect(validateRequest('query.transactionAction', { connectionId: connId, sessionId: sessId, action: 'rollback' })).toMatchObject({ action: 'rollback' })
    expect(validateRequest('query.transactionAction', { connectionId: connId, tabId: sessId, action: 'commitAll' })).toMatchObject({ action: 'commitAll' })
    expect(() => validateRequest('query.transactionAction', { connectionId: connId, action: 'commit' })).toThrow('Invalid request')
    expect(() => validateRequest('query.transactionAction', { connectionId: connId, sessionId: sessId, action: 'commit', extra: true })).toThrow('Invalid request')
    expect(validateResult('query.transactionAction', { tranCount: 0, tranState: 'none', xactState: 'none' })).toMatchObject({ tranCount: 0, tranState: 'none' })
    expect(validateRequest('query.session.state', { sessionId: sessId, inspectXactState: true })).toEqual({ sessionId: sessId, inspectXactState: true })
    expect(validateResult('query.session.state', { transactionCount: 1, checked: true, xactState: 'committable' })).toMatchObject({ xactState: 'committable' })
  })

  it('gates probeTransactionFallback to SQL Server in optionsAllow', () => {
    const base = { connectionId: crypto.randomUUID(), sessionId: crypto.randomUUID(), queryId: crypto.randomUUID(), sql: 'SELECT 1', maxRows: 0, timeoutSeconds: 0, probeTransactionFallback: true }
    expect(validateRequest('query.execute', base)).toMatchObject({ probeTransactionFallback: true })
    expect(optionsAllow('query.execute', 'sqlserver', base)).toBe(true)
    expect(optionsAllow('query.execute', 'bigquery', base)).toBe(false)
  })

  it('defines warning minutes (0-240, default 10) and fallback probe (default false) settings and chordless commands', () => {
    const warning = settingDef('queryExecution.sqlServer.openTransactionWarningMinutes')
    const fallback = settingDef('queryExecution.sqlServer.openTransactionFallbackProbe')
    expect(warning).toMatchObject({ type: 'integer', min: 0, max: 240, default: 10 })
    expect(fallback).toMatchObject({ type: 'boolean', default: false })
    expect(fallback.description).toContain('@@ROWCOUNT')
    expect(fallback.description).toContain('@@ERROR')
    expect(commandCatalog['query.commitTransaction'].providers).toEqual(['sqlserver', 'bigquery'])
    expect('keybindings' in commandCatalog['query.commitTransaction']).toBe(false)
    expect(commandCatalog['query.rollbackTransaction'].providers).toEqual(['sqlserver', 'bigquery'])
    expect('keybindings' in commandCatalog['query.rollbackTransaction']).toBe(false)
  })
})

describe('QueryService transaction lifecycle, lazy inspect, and idle warning', () => {
  function setupQueryService(options?: { providerId?: 'sqlserver' | 'bigquery'; warningMinutes?: number; fallbackProbe?: boolean; initialNow?: number }) {
    let clock = options?.initialNow ?? 1_700_000_000_000
    const connectionId = crypto.randomUUID()
    const providerId = options?.providerId ?? 'sqlserver'
    const events = new EventBus()
    const documents = new DocumentService(createStubModel, {} as never, events, cb => cb())
    let currentSettings = {
      ...defaultSettings,
      'queryExecution.sqlServer.openTransactionWarningMinutes': options?.warningMinutes ?? 10,
      'queryExecution.sqlServer.openTransactionFallbackProbe': options?.fallbackProbe ?? false
    }
    const executeSpy = vi.fn<QueryApi['execute']>()
    const stateSpy = vi.fn<QueryApi['querySessionState']>()
    const actionSpy = vi.fn<(params: TransactionActionParams) => Promise<ApiResult<TransactionActionResult>>>()
    const notifySpy = vi.fn<(text: string) => void>()
    const addMessage = vi.fn<NonNullable<MultiResultsSink['addMessage']>>()

    const resultsSink: MultiResultsSink = {
      addMessage,
      begin: (_tabId, _queryId, onEvent) => { onEvent?.({ type: 'session.opened', spid: 54, login: 'sa' }) },
      finish: vi.fn(async () => {})
    }
    const api: QueryApi = {
      execute: executeSpy,
      cancel: vi.fn(async () => ({ ok: true as const, value: { cancelled: true } })),
      confirmSessions: vi.fn(async () => ({ ok: true as const, value: 'proceed' as const })),
      querySessionState: stateSpy,
      transactionAction: actionSpy
    }
    const connection = { id: connectionId, server: 'sql-prod', database: 'master', serverVersion: '16.0', providerId, generation: 1 }
    const service = new QueryService(documents, api, id => id === connectionId ? connection : undefined, events, resultsSink, () => clock, async () => {}, () => currentSettings)
    service.notify = notifySpy
    cleanups.push(() => { service.dispose(); documents.dispose(); events.dispose() })

    const tab = documents.create('SQLQuery1.sql', 'BEGIN TRANSACTION;', 'master', connectionId, false, undefined, undefined, providerId)

    return {
      tab, connectionId, connection, service, documents, executeSpy, stateSpy, actionSpy, notifySpy, addMessage,
      advanceClock: (ms: number) => { clock += ms },
      setSettings: (patch: Partial<typeof currentSettings>) => {
        currentSettings = { ...currentSettings, ...patch }
        service.reconcileTransactionWarnings()
      }
    }
  }

  it('tracks open transactions without calling query.session.state until inspectTransaction, and preserves tranOpenedAt', async () => {
    const h = setupQueryService()
    const openedAt = 1_700_000_000_000
    h.executeSpy.mockResolvedValueOnce({ ok: true, value: makeQueryResult({ tranCount: 1, tranState: 'open', xactState: 'unknown', tranOpenedAt: openedAt }) })
    await h.service.execute(h.tab.id)

    expect(h.stateSpy).not.toHaveBeenCalled()
    expect(h.executeSpy.mock.calls[0][0].probeTransactionFallback).toBeUndefined()
    expect(h.service.getSnapshot()[h.tab.id]?.transaction).toEqual({
      connectionId: h.connectionId, tranCount: 1, tranState: 'open', xactState: 'unknown', tranOpenedAt: openedAt
    })

    // Second batch nests another transaction and keeps original tranOpenedAt.
    h.advanceClock(30_000)
    h.executeSpy.mockResolvedValueOnce({ ok: true, value: makeQueryResult({ tranCount: 2, tranState: 'open', xactState: 'unknown', tranOpenedAt: openedAt }) })
    await h.service.execute(h.tab.id)
    expect(h.service.getSnapshot()[h.tab.id]?.transaction).toMatchObject({ tranCount: 2, tranOpenedAt: openedAt })

    // Lazy XACT_STATE() inspection only runs when popover requests it.
    h.stateSpy.mockResolvedValueOnce({ ok: true, value: { transactionCount: 2, checked: true, xactState: 'committable' } satisfies SessionState })
    await h.service.inspectTransaction(h.tab.id)
    expect(h.stateSpy).toHaveBeenCalledWith(h.tab.id, { inspectXactState: true })
    expect(h.service.getSnapshot()[h.tab.id]?.transaction).toMatchObject({ tranCount: 2, xactState: 'committable', inspected: true })
  })

  it.each([
    ['sqlserver', 'inspect', 'SESSION_LOST', 'The SQL session was lost, so SQL Server rolled back its transaction.'],
    ['sqlserver', 'commit', 'SESSION_LOST', 'The SQL session was lost. Nothing was committed.'],
    ['sqlserver', 'commitAll', 'SESSION_LOST', 'It is not known whether its transaction was committed. Check the data before running the work again.'],
    ['sqlserver', 'rollback', 'SESSION_CLOSED', 'This query has no open SQL session.'],
    ['bigquery', 'inspect', 'SESSION_CLOSED', 'This query has no open BigQuery session.'],
    ['bigquery', 'commit', 'SESSION_LOST', 'The BigQuery session expired. Nothing was committed.'],
    ['bigquery', 'rollback', 'SESSION_LOST', 'The BigQuery session expired. Nothing was committed.']
  ] as const)('reveals the %s session error in Messages before %s clears the transaction chip', async (providerId, action, code, error) => {
    const { tab, service, executeSpy, stateSpy, actionSpy, addMessage } = setupQueryService({ providerId })
    executeSpy.mockResolvedValueOnce({ ok: true, value: makeQueryResult({
      tranCount: action === 'commitAll' ? 2 : 1, tranState: 'open',
      ...providerId === 'bigquery' ? { spid: undefined, bigQuerySession: { tempTables: [], tempTableCount: 0, transaction: 'open' } } : {}
    }) })
    await service.execute(tab.id)
    addMessage.mockImplementationOnce(() => { expect(service.getSnapshot()[tab.id]?.transaction).toBeDefined() })
    if (action === 'inspect') {
      stateSpy.mockResolvedValueOnce({ ok: false, code, error })
      await service.inspectTransaction(tab.id)
    } else {
      actionSpy.mockResolvedValueOnce({ ok: false, code, error })
      expect(await service.executeTransactionAction(tab.id, action)).toBe(error)
    }
    expect(addMessage.mock.calls).toEqual([[tab.id, error, 'error', true]])
    expect(service.getSnapshot()[tab.id]?.transaction).toBeUndefined()
    expect(service.getSnapshot()[tab.id]?.session).toBeUndefined()
    expect(service.getSnapshot()[tab.id]?.bigQuerySession).toBeUndefined()
  })

  it('reports a late commit failure without clearing a replacement session in the same query', async () => {
    const { tab, service, executeSpy, actionSpy, addMessage } = setupQueryService()
    executeSpy.mockResolvedValueOnce({ ok: true, value: makeQueryResult({ tranCount: 1, tranState: 'open' }) })
    await service.execute(tab.id)
    const pending = deferred<ApiResult<TransactionActionResult>>()
    actionSpy.mockReturnValueOnce(pending.promise)
    const commit = service.executeTransactionAction(tab.id, 'commit')
    executeSpy.mockResolvedValueOnce({ ok: true, value: makeQueryResult({ spid: 77, tranCount: 2, tranState: 'open' }) })
    await service.execute(tab.id)
    const error = 'The SQL session was lost while committing.'
    pending.resolve({ ok: false, code: 'SESSION_LOST', error })
    expect(await commit).toBe(error)
    expect(addMessage).toHaveBeenCalledWith(tab.id, error, 'error', true)
    expect(service.getSnapshot()[tab.id]).toMatchObject({ session: { spid: 77 }, transaction: { tranCount: 2 } })
  })

  it('forwards probeTransactionFallback only when opt-in setting is enabled', async () => {
    const h = setupQueryService({ fallbackProbe: true })
    h.executeSpy.mockResolvedValueOnce({ ok: true, value: makeQueryResult({ tranCount: 0, tranState: 'none', xactState: 'none' }) })
    await h.service.execute(h.tab.id)
    expect(h.executeSpy.mock.calls[0][0].probeTransactionFallback).toBe(true)
    expect(h.service.getSnapshot()[h.tab.id]?.transaction).toBeUndefined()
  })

  it.each(['sqlserver', 'bigquery'] as const)('gates unknown zero-count %s transactions in context and real palette commands', async providerId => {
    const { tab, connection, documents, service: queries, executeSpy, actionSpy, stateSpy } = setupQueryService({ providerId })
    const context = () => computeContextKeys({
      platform: 'win32', backendStatus: 'ready', wordWrap: false, quickInputVisible: false,
      documents: documents.getSnapshot(), queries: queries.getSnapshot(), connections: [connection]
    })
    const commands = new CommandService({ state: context })
    const connections = { isLive: (id: string) => id === connection.id, get: (id: string) => id === connection.id ? connection : undefined }
    const contribution = queryContribution({ commands, queries, documents, connections } as never, {} as never)
    cleanups.push(() => { contribution.dispose(); commands.dispose() })
    const bigQuery = providerId === 'bigquery'
    const session = (transaction: 'open' | 'unknown') => bigQuery ? { tempTables: [], tempTableCount: 0, transaction } : undefined
    executeSpy.mockResolvedValueOnce({ ok: true, value: makeQueryResult({
      tranCount: 1, tranState: 'open', xactState: 'committable', bigQuerySession: session('open')
    }) })
    await queries.execute(tab.id)
    expect(commands.isEnabled('query.commitTransaction')).toBe(true)
    executeSpy.mockResolvedValueOnce({ ok: true, value: makeQueryResult({
      status: 'failed', tranCount: 0, tranState: 'unknown', xactState: 'unknown', bigQuerySession: session('unknown')
    }) })
    await queries.execute(tab.id)
    stateSpy.mockResolvedValueOnce({ ok: true, value: { transactionCount: 0, checked: false, xactState: 'unknown' } })
    await queries.inspectTransaction(tab.id)
    expect(context().activeTabHasOpenTransaction).toBe(bigQuery)
    expect(commands.isEnabled('query.commitTransaction')).toBe(bigQuery)
    expect(commands.isEnabled('query.rollbackTransaction')).toBe(bigQuery)
    if (!bigQuery) return
    const changedConnection = { ...connection, id: crypto.randomUUID() }
    expect(computeContextKeys({
      platform: 'win32', backendStatus: 'ready', wordWrap: false, quickInputVisible: false,
      documents: { ...documents.getSnapshot(), documents: [{ ...tab, connectionId: changedConnection.id }] },
      queries: queries.getSnapshot(), connections: [changedConnection]
    }).activeTabHasOpenTransaction).toBe(false)
    actionSpy.mockResolvedValueOnce({ ok: false, code: 'SQL_ERROR', error: 'Commit refused.' })
    await commands.execute('query.commitTransaction', undefined, 'palette')
    expect(actionSpy).toHaveBeenCalledWith({ connectionId: connection.id, sessionId: tab.id, tabId: tab.id, action: 'commit' })
    expect(queries.getSnapshot()[tab.id]?.transaction).toMatchObject({ tranState: 'unknown', actionError: 'Commit refused.' })
    documents.update(tab.id, { readOnlyLock: true })
    expect(commands.isEnabled('query.commitTransaction')).toBe(false)
    expect(commands.isEnabled('query.rollbackTransaction')).toBe(true)
    actionSpy.mockResolvedValueOnce({ ok: true, value: { tranCount: 0, tranState: 'none', xactState: 'none' } })
    await commands.execute('query.rollbackTransaction', undefined, 'palette')
    expect(actionSpy).toHaveBeenLastCalledWith({ connectionId: connection.id, sessionId: tab.id, tabId: tab.id, action: 'rollback' })
    expect(queries.getSnapshot()[tab.id]?.bigQuerySession?.info.transaction).toBe('none')
    expect(context().activeTabHasOpenTransaction).toBe(false)
    expect(commands.isEnabled('query.rollbackTransaction')).toBe(false)
  })

  it('updates and clears transaction state on executeTransactionAction and Error 3930', async () => {
    const h = setupQueryService({ providerId: 'bigquery' })
    h.executeSpy.mockResolvedValueOnce({
      ok: true,
      value: makeQueryResult({
        bigQuerySession: { tempTables: [], tempTableCount: 0, transaction: 'open' },
        tranCount: 1, tranState: 'open', xactState: 'committable', tranOpenedAt: 1_700_000_000_000
      })
    })
    await h.service.execute(h.tab.id)
    expect(h.service.getSnapshot()[h.tab.id]?.transaction).toMatchObject({ tranCount: 1, tranState: 'open' })

    // Refused commit with 3930 marks uncommittable.
    h.actionSpy.mockResolvedValueOnce({ ok: false, error: 'Msg 3930, Level 16, State 1\nCannot commit.', code: 'SQL_ERROR' })
    const err = await h.service.executeTransactionAction(h.tab.id, 'commit')
    expect(err).toContain('3930')
    expect(h.service.getSnapshot()[h.tab.id]?.transaction).toMatchObject({ tranState: 'uncommittable', xactState: 'uncommittable' })

    // Rollback clears transaction and updates BigQuery session transaction to none.
    h.actionSpy.mockResolvedValueOnce({ ok: true, value: { tranCount: 0, tranState: 'none', xactState: 'none' } })
    const rollbackErr = await h.service.executeTransactionAction(h.tab.id, 'rollback')
    expect(rollbackErr).toBeUndefined()
    expect(h.service.getSnapshot()[h.tab.id]?.transaction).toBeUndefined()
    expect(h.service.getSnapshot()[h.tab.id]?.bigQuerySession?.info.transaction).toBe('none')
  })

  it.each(['bigquery', 'sqlserver'] as const)('warns once about an uncertain BigQuery transaction, excluding an unavailable SQL Server observer (%s)', async providerId => {
    vi.useFakeTimers()
    const h = setupQueryService({ providerId, warningMinutes: 1 })
    const unknown = () => makeQueryResult({ tranCount: 0, tranState: 'unknown', xactState: 'unknown' })
    h.executeSpy.mockResolvedValue({ ok: true, value: unknown() })
    await h.service.execute(h.tab.id)
    h.advanceClock(30_000)
    await vi.advanceTimersByTimeAsync(30_000)
    await h.service.execute(h.tab.id)
    expect(h.notifySpy).not.toHaveBeenCalled()
    h.advanceClock(30_000)
    await vi.advanceTimersByTimeAsync(30_000)
    h.service.reconcileTransactionWarnings()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.notifySpy).toHaveBeenCalledTimes(providerId === 'bigquery' ? 1 : 0)
    if (providerId === 'bigquery') expect(h.notifySpy).toHaveBeenCalledWith(expect.stringContaining('may hold an open transaction'))
  })

  it('re-arms the warning if a rollback request fails while the idle warning is due', async () => {
    vi.useFakeTimers()
    const h = setupQueryService({ providerId: 'bigquery', warningMinutes: 1 })
    h.executeSpy.mockResolvedValueOnce({ ok: true, value: makeQueryResult({ tranCount: 0, tranState: 'unknown', xactState: 'unknown' }) })
    await h.service.execute(h.tab.id)
    let reject!: (error: Error) => void
    h.actionSpy.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
    const rollback = h.service.executeTransactionAction(h.tab.id, 'rollback')
    h.advanceClock(60_000)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.notifySpy).not.toHaveBeenCalled()
    reject(new Error('Connection interrupted'))
    expect(await rollback).toContain('Connection interrupted')
    await vi.advanceTimersByTimeAsync(1)
    expect(h.notifySpy).toHaveBeenCalledWith(expect.stringContaining('may hold an open transaction'))
  })

  it('starts a new BigQuery warning interval after an uncertain transaction, even if it already warned', async () => {
    vi.useFakeTimers()
    const start = 1_700_000_000_000
    const h = setupQueryService({ providerId: 'bigquery', warningMinutes: 1, initialNow: start })
    for (const tranState of ['open', 'unknown'] as const) {
      h.executeSpy.mockResolvedValueOnce({ ok: true, value: makeQueryResult({
        tranCount: tranState === 'open' ? 1 : 0, tranState, tranOpenedAt: start, xactState: 'unknown'
      }) })
      await h.service.execute(h.tab.id)
    }
    h.advanceClock(60_000)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.notifySpy).toHaveBeenCalledWith(expect.stringContaining('may hold an open transaction'))
    h.executeSpy.mockResolvedValueOnce({ ok: true, value: makeQueryResult({
      tranCount: 1, tranState: 'open', tranOpenedAt: start + 60_000, xactState: 'committable'
    }) })
    await h.service.execute(h.tab.id)
    expect(h.service.getSnapshot()[h.tab.id]?.transaction?.tranOpenedAt).toBe(start + 60_000)
    await vi.advanceTimersByTimeAsync(59_999)
    expect(h.notifySpy).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(h.notifySpy).toHaveBeenLastCalledWith(expect.stringContaining('has held an open transaction'))
  })

  it('fires an idle warning toast after openTransactionWarningMinutes and cancels if rolled back', async () => {
    vi.useFakeTimers()
    const h = setupQueryService({ warningMinutes: 1, initialNow: 1_700_000_000_000 })
    h.executeSpy.mockResolvedValueOnce({ ok: true, value: makeQueryResult({ tranCount: 1, tranState: 'open', xactState: 'unknown', tranOpenedAt: 1_700_000_000_000 }) })
    await h.service.execute(h.tab.id)

    await vi.advanceTimersByTimeAsync(59_000)
    expect(h.notifySpy).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.notifySpy).toHaveBeenCalledTimes(1)
    expect(h.notifySpy.mock.calls[0][0]).toContain('open transaction')

    // New transaction cancelled before deadline does not warn.
    h.executeSpy.mockResolvedValueOnce({ ok: true, value: makeQueryResult({ tranCount: 1, tranState: 'open', xactState: 'unknown', tranOpenedAt: 1_700_000_100_000 }) })
    await h.service.execute(h.tab.id)
    h.service.sessionEnded(h.tab.id)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(h.notifySpy).toHaveBeenCalledTimes(1)
  })

  it('preserves open transaction, warning timer, and readOnlyBlocked across stopGated cancellation', async () => {
    vi.useFakeTimers()
    const h = setupQueryService({ warningMinutes: 1, initialNow: 1_700_000_000_000 })
    h.executeSpy.mockResolvedValueOnce({
      ok: true,
      value: makeQueryResult({ tranCount: 1, tranState: 'open', xactState: 'committable', tranOpenedAt: 1_700_000_000_000 })
    })
    await h.service.execute(h.tab.id)
    // Gate records readOnlyBlocked while gated and cancels execution (triggers stopGated).
    h.service.setSafetyGate(async tabId => {
      h.service.setReadOnlyBlocked(tabId, [], 'DELETE is blocked in Read-Only mode.')
      return { allowed: false }
    })
    await h.service.execute(h.tab.id)

    const snap = h.service.getSnapshot()[h.tab.id]
    expect(snap?.transaction).toMatchObject({ connectionId: h.connectionId, tranCount: 1, tranState: 'open', xactState: 'committable' })
    expect(snap?.readOnlyBlocked?.summary).toBe('DELETE is blocked in Read-Only mode.')
    expect(h.executeSpy).toHaveBeenCalledTimes(1)

    // Warning timer remains armed after stopGated and fires on schedule.
    await vi.advanceTimersByTimeAsync(61_000)
    expect(h.notifySpy).toHaveBeenCalledTimes(1)
  })

  it('blocks Commit and Commit All while tab is Read-Only locked, but still allows Roll Back', async () => {
    const h = setupQueryService()
    h.executeSpy.mockResolvedValueOnce({
      ok: true,
      value: makeQueryResult({ tranCount: 2, tranState: 'open', xactState: 'committable', tranOpenedAt: 1_700_000_000_000 })
    })
    await h.service.execute(h.tab.id)
    h.documents.update(h.tab.id, { readOnlyLock: true })

    const commitErr = await h.service.executeTransactionAction(h.tab.id, 'commit')
    expect(commitErr).toContain('Read-Only')
    expect(h.actionSpy).not.toHaveBeenCalled()
    expect(h.service.getSnapshot()[h.tab.id]?.transaction?.actionError).toContain('Read-Only')

    const commitAllErr = await h.service.executeTransactionAction(h.tab.id, 'commitAll')
    expect(commitAllErr).toContain('Read-Only')
    expect(h.actionSpy).not.toHaveBeenCalled()

    h.actionSpy.mockResolvedValueOnce({ ok: true, value: { tranCount: 0, tranState: 'none', xactState: 'none' } })
    const rollbackErr = await h.service.executeTransactionAction(h.tab.id, 'rollback')
    expect(rollbackErr).toBeUndefined()
    expect(h.actionSpy).toHaveBeenCalledTimes(1)
    expect(h.service.getSnapshot()[h.tab.id]?.transaction).toBeUndefined()
  })
})

describe('OpenTransactionChip & OpenTransactionPopover UI', () => {
  it('keeps both BigQuery transaction chips actionable when a statement leaves the session transaction unknown', async () => {
    for (const variant of ['toolbar', 'status'] as const) {
      const onAction = vi.fn(async () => undefined)
      const { host, dispose } = mountChip(createElement(OpenTransactionChip, {
        transaction: { connectionId: 'conn-1', tranCount: 0, tranState: 'unknown', xactState: 'unknown', tranOpenedAt: Date.now() - 65_000 },
        provider: 'bigquery', running: false, placement: variant === 'status' ? 'above' : 'below', variant,
        onInspect: vi.fn(), onAction, onCopyRollback: vi.fn()
      }))
      const trigger = host.querySelector<HTMLButtonElement>('button.query-txn-chip')!
      expect(trigger?.textContent).toBe('TXN (?)')
      await act(async () => { trigger.click() })
      const popover = document.body.querySelector('.query-txn-popover')!
      expect(popover.textContent).toContain('Transaction State Unknown')
      expect(popover.textContent).not.toMatch(/Commit All|@@TRANCOUNT|XACT_STATE|Open for/)
      const buttons = [...popover.querySelectorAll('button')].filter(button => ['Commit', 'Roll Back'].includes(button.textContent ?? ''))
      expect(buttons.map(button => button.disabled)).toEqual([false, false])
      await act(async () => { buttons[variant === 'toolbar' ? 0 : 1].click() })
      expect(onAction).toHaveBeenCalledWith(variant === 'toolbar' ? 'commit' : 'rollback')
      dispose()
    }
  })

  it('renders nothing for a missing transaction or unknown SQL Server state without a live SPID, and formats elapsed MM:SS', () => {
    expect(formatElapsedMmSs(10_000, 75_000)).toBe('01:05')
    expect(formatElapsedMmSs(0, 3_661_000)).toBe('1:01:01')
    const { host: emptyHost } = mountChip(createElement(OpenTransactionChip, {
      transaction: undefined, running: false, placement: 'below',
      onInspect: vi.fn(), onAction: vi.fn(async () => undefined), onCopyRollback: vi.fn()
    }))
    expect(emptyHost.innerHTML).toBe('')

    const { host: unknownHost } = mountChip(createElement(OpenTransactionChip, {
      transaction: { connectionId: 'conn-1', tranCount: 0, tranState: 'unknown', xactState: 'unknown' },
      provider: 'sqlserver', running: false, placement: 'below',
      onInspect: vi.fn(), onAction: vi.fn(async () => undefined), onCopyRollback: vi.fn()
    }))
    expect(unknownHost.innerHTML).toBe('')
  })

  it('opens popover on click, triggers lazy inspect, disables Commit when uncommittable, shows rollback spinner, and returns focus on Escape', async () => {
    const onInspect = vi.fn(async () => {})
    const onAction = vi.fn(async () => undefined)
    const onCopyRollback = vi.fn()
    const txn: TransactionIndicatorState = {
      connectionId: 'conn-1', tranCount: 2, tranState: 'open', xactState: 'unknown', tranOpenedAt: Date.now() - 65_000
    }
    const { host, root } = mountChip(createElement(OpenTransactionChip, {
      transaction: txn, provider: 'sqlserver', serverLabel: 'localhost', database: 'AdventureWorks', spid: 58,
      running: false, placement: 'below', onInspect, onAction, onCopyRollback
    }))

    const trigger = host.querySelector('button.query-txn-chip') as HTMLButtonElement
    expect(trigger).toBeTruthy()
    expect(trigger.textContent).toContain('TXN (2)')

    await act(async () => { trigger.click() })
    expect(onInspect).toHaveBeenCalledTimes(1)
    const popover = document.body.querySelector('.state-chip-popover.query-txn-popover')!
    expect(popover).toBeTruthy()
    expect(popover.textContent).toContain('Commit All (2)')
    expect(popover.textContent).toContain('AdventureWorks')
    expect(popover.textContent).toContain('58')

    // The query bar's chip can be anywhere in the bar: its popover starts under it, and covers no more of the bar's start.
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({ left: 300, right: 372, top: 80, bottom: 100, width: 72, height: 20 } as DOMRect)
    act(() => { window.dispatchEvent(new Event('resize')) })
    expect((popover as HTMLElement).style.left).toBe('300px')

    // Copy ROLLBACK
    const copyBtn = [...popover.querySelectorAll('button')].find(b => b.textContent?.includes('Copy ROLLBACK'))!
    act(() => { copyBtn.click() })
    expect(onCopyRollback).toHaveBeenCalledTimes(1)

    // Switch to uncommittable + rollback in flight: Commit & Commit All disabled, spinner visible.
    act(() => {
      root.render(createElement(OpenTransactionChip, {
        transaction: { ...txn, tranState: 'uncommittable', xactState: 'uncommittable', actionInFlight: 'rollback' },
        provider: 'sqlserver', serverLabel: 'localhost', database: 'AdventureWorks', spid: 58,
        running: false, placement: 'below', onInspect, onAction, onCopyRollback
      }))
    })
    const commitBtn = [...popover.querySelectorAll('button')].find(b => b.textContent === 'Commit') as HTMLButtonElement
    const commitAllBtn = [...popover.querySelectorAll('button')].find(b => b.textContent?.startsWith('Commit All')) as HTMLButtonElement
    expect(commitBtn.disabled).toBe(true)
    expect(commitAllBtn.disabled).toBe(true)
    expect(popover.textContent).toContain('Rolling back transaction…')

    // Escape closes popover and restores focus to trigger pill.
    act(() => { copyBtn.focus() })
    act(() => { copyBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(document.body.querySelector('.state-chip-popover.query-txn-popover')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it.each(['sqlserver', 'bigquery'] as const)('identifies the selected %s connection in transaction details when aliases and hosts coincide', async provider => {
    const bigQuery = provider === 'bigquery'
    const connection = (id: string, login: string, cap: number) => ({
      id, targetId: 'target-' + id, providerId: provider, displayName: 'Warehouse',
      server: bigQuery ? 'analytics' : 'sql01', database: 'sales', login: bigQuery ? 'etl' : login,
      options: bigQuery ? { provider, maximumBytesBilled: cap * 2 ** 30 } : { provider, username: login }
    })
    const active = connection('b', 'writer', 2)
    const transaction = { connectionId: active.id, tranCount: bigQuery ? 0 : 1, tranState: bigQuery ? 'unknown' : 'open', xactState: 'unknown' }
    const inspectTransaction = vi.fn()
    const snapshot = (value: unknown) => ({ getSnapshot: () => value, subscribe: () => () => {} })
    const workbench = {
      connections: snapshot([connection('a', 'reader', 1), active]), targets: snapshot([]),
      documents: snapshot({ documents: [{ id: 'query', connectionId: active.id, targetId: active.targetId, database: active.database }] }),
      queries: { ...snapshot({ query: { transaction } }), inspectTransaction }
    }
    const { host } = mountChip(createElement(WorkbenchProvider, {
      workbench: workbench as never,
      children: createElement(ConnectedOpenTransactionChip, { tabId: 'query', placement: 'above', variant: 'status' })
    }))
    await act(async () => { host.querySelector('button')!.click() })
    const popup = document.body.querySelector('.query-txn-popover')!
    const label = [...popup.querySelectorAll('dt')].find(item => item.textContent === (bigQuery ? 'Project' : 'Server'))?.nextElementSibling
    const expected = bigQuery ? 'Warehouse (analytics) (2 GiB)' : 'Warehouse (sql01) (writer)'
    expect(label?.textContent).toBe(expected)
    expect(label?.getAttribute('title')).toBe(expected)
    expect(inspectTransaction).toHaveBeenCalledWith('query')
  })

  it('keeps focus in the query through a press, gives it back after a key press ends the transaction, and to the button when that fails', async () => {
    let settle: (error: string | undefined) => void = () => {}
    const onAction = vi.fn(() => new Promise<string | undefined>(resolve => { settle = resolve })), onReturnFocus = vi.fn()
    const txn: TransactionIndicatorState = { connectionId: 'conn-1', tranCount: 2, tranState: 'open', xactState: 'committable', tranOpenedAt: Date.now() }
    const chip = (patch: Partial<TransactionIndicatorState> = {}) => createElement(OpenTransactionChip, {
      transaction: { ...txn, ...patch }, provider: 'sqlserver', running: false, placement: 'below',
      onInspect: vi.fn(async () => {}), onAction, onCopyRollback: vi.fn(), onReturnFocus
    })
    const { host, root } = mountChip(chip())
    const open = () => act(async () => { host.querySelector<HTMLButtonElement>('button.query-txn-chip')!.click() })
    const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('.query-txn-actions button')].find(b => b.textContent!.trim() === text)!
    const loseFocus = () => { (document.activeElement as HTMLElement).blur() }

    await open()
    for (const text of ['Commit', 'Commit All (2)', 'Roll Back', 'Copy ROLLBACK']) {
      const press = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })
      button(text).dispatchEvent(press)
      expect(press.defaultPrevented, text).toBe(true)
    }

    // Failed from the keyboard: Chromium drops the focus of the button the action disabled; it comes back with the button.
    const commit = button('Commit')
    await act(async () => { commit.focus(); commit.click(); root.render(chip({ actionInFlight: 'commit' })) })
    loseFocus()
    await act(async () => { settle('Timed out'); root.render(chip({ actionError: 'Timed out' })) })
    expect(document.activeElement).toBe(button('Commit'))
    expect(onReturnFocus).not.toHaveBeenCalled()

    // Another action clicked while a key press had left the focus on Commit: it goes back there, or, where Commit is no longer
    // offered, to the first action that is.
    for (const [after, target] of [[{}, 'Commit'], [{ tranState: 'uncommittable' }, 'Roll Back']] as const) {
      button('Commit').focus()
      await act(async () => { button('Commit All (2)').click(); root.render(chip({ actionInFlight: 'commitAll' })) })
      loseFocus()
      await act(async () => { settle('Timed out'); root.render(chip({ actionError: 'Timed out', ...after })) })
      expect(document.activeElement).toBe(button(target))
    }
    act(() => { root.render(chip()) })
    loseFocus()

    // Done: the popover goes, and the query has focus again.
    await act(async () => { button('Commit').click() })
    await act(async () => { settle(undefined) })
    expect(document.querySelector('.query-txn-popover')).toBeNull()
    expect(onReturnFocus).toHaveBeenCalledOnce()

    // Failed because the session is gone: the popover goes with it, and the query has the focus, not a button that is no more.
    onReturnFocus.mockClear()
    await open()
    await act(async () => { button('Commit').focus(); button('Commit').click(); root.render(chip({ actionInFlight: 'commit' })) })
    loseFocus()
    await act(async () => { root.render(chip({ tranState: 'none', tranCount: 0 })); settle('The session is gone.') })
    expect(document.querySelector('.query-txn-popover, .query-txn-chip')).toBeNull()
    expect(onReturnFocus).toHaveBeenCalledOnce()
    act(() => { root.render(chip()) })

    // The user went elsewhere meanwhile: focus stays there.
    const elsewhere = document.body.appendChild(document.createElement('input'))
    await open()
    await act(async () => { button('Roll Back').click() })
    elsewhere.focus()
    await act(async () => { settle(undefined) })
    expect(document.activeElement).toBe(elsewhere)
    expect(onReturnFocus).toHaveBeenCalledOnce()
    // To another window: this one keeps no focus of its own, and the query has it only as they come back.
    elsewhere.remove()
    await open()
    await act(async () => { button('Roll Back').focus(); button('Roll Back').click() })
    loseFocus()
    const active = vi.spyOn(windows, 'active').mockReturnValue({} as Window)
    await act(async () => { settle(undefined) })
    expect(onReturnFocus).toHaveBeenCalledOnce()
    active.mockRestore()
    window.dispatchEvent(new Event('focus'))
    expect(onReturnFocus).toHaveBeenCalledTimes(2)
    // Once only.
    window.dispatchEvent(new Event('focus'))
    expect(onReturnFocus).toHaveBeenCalledTimes(2)
  })

  it.each(['below', 'above'] as const)('keeps its actions in place while one runs and after it fails, opening %s its chip', async placement => {
    const txn: TransactionIndicatorState = { connectionId: 'conn-1', tranCount: 2, tranState: 'open', xactState: 'committable', tranOpenedAt: Date.now() }
    const chip = (patch: Partial<TransactionIndicatorState> = {}) => createElement(OpenTransactionChip, {
      transaction: { ...txn, ...patch }, provider: 'sqlserver', running: false, placement, onInspect: vi.fn(async () => {}), onAction: vi.fn(async () => undefined), onCopyRollback: vi.fn()
    })
    const { host, root } = mountChip(chip())
    await act(async () => { host.querySelector<HTMLButtonElement>('button.query-txn-chip')!.click() })
    const popover = document.querySelector('.query-txn-popover')!, actions = popover.querySelector('.query-txn-actions')!
    // What takes room in the popover, in order: hidden text and a spinner inside a button take none.
    const parts = () => [...popover.children].filter(part => !part.classList.contains('visually-hidden')).map(part => part.className)
    const resting = parts()
    act(() => { root.render(chip({ actionInFlight: 'commitAll' })) })
    expect(parts()).toEqual(resting)
    const busy = [...actions.querySelectorAll('[data-busy]')]
    expect(busy.map(button => button.textContent)).toEqual(['Commit All (2)'])
    expect(busy[0].querySelector('[data-icon="loading"], .codicon-loading')).not.toBeNull()
    expect(popover.querySelector('[role="status"]')!.textContent).toBe('Committing transaction…')
    // The popover grows away from its chip, so the error goes on that side of the actions.
    act(() => { root.render(chip({ actionError: 'Timed out' })) })
    expect(parts()).toEqual(placement === 'below' ? [...resting, 'query-txn-error'] : [...resting.slice(0, -1), 'query-txn-error', resting.at(-1)])
    // "Copied" keeps its button's width, and an error wraps in the popover's.
    expect(actions.querySelector('.query-txn-copy')!.getAttribute('data-room')).toBe('Copy ROLLBACK')
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toMatch(/^\.query-txn-copy::after \{ content: attr\(data-room\);/m)
    expect(css).toMatch(/^\.query-txn-error \{ width: 0; min-width: 100%;/m)
    // The spinner lies over the label, which is unseen but keeps its room.
    expect(css).toMatch(/^\.query-txn-actions \[data-busy\] \{ position: relative; \}/m)
    expect(css).toMatch(/^\.query-txn-actions \[data-busy\] \.codicon \{ position: absolute; inset: 0;/m)
    expect(css).toMatch(/^\.query-txn-actions \[data-busy\] \.query-txn-action-label \{ opacity: 0; \}/m)
    // At 360px Copy ROLLBACK goes to a second row beside Commit All.
    expect(css).toMatch(/^\.state-chip-popover\.query-txn-popover \{ min-width: 260px; max-width: min\(400px, calc\(100vw - 16px\)\);/m)
  })

  it('hides Commit All on BigQuery and exposes CommandService enablement via activeTabHasOpenTransaction', async () => {
    const txn: TransactionIndicatorState = {
      connectionId: 'bq-1', tranCount: 1, tranState: 'open', xactState: 'committable', tranOpenedAt: Date.now() - 5_000
    }
    const { host } = mountChip(createElement(OpenTransactionChip, {
      transaction: txn, provider: 'bigquery', serverLabel: 'my-project', database: 'analytics',
      running: false, placement: 'below', onInspect: vi.fn(), onAction: vi.fn(async () => undefined), onCopyRollback: vi.fn()
    }))
    const trigger = host.querySelector('button.query-txn-chip') as HTMLButtonElement
    await act(async () => { trigger.click() })
    const popover = document.body.querySelector('.state-chip-popover.query-txn-popover')!
    expect(popover.textContent).not.toContain('Commit All')
    expect(popover.textContent).not.toContain('XACT_STATE()')
    // UI-276: BigQuery has no nested transactions, so the @@TRANCOUNT / "Session 1" row is omitted.
    expect([...popover.querySelectorAll('.query-txn-details dt')].map(el => el.textContent)).toEqual(['Open for', 'Project', 'Dataset'])
    expect(popover.textContent).not.toContain('Session')

    const commands = new CommandService({ state: () => contextRecord('win32', { activeDocumentIsQuery: true, activeDocumentProvider: 'sqlserver', activeDocumentConnected: true, queryRunning: false, documentBusy: false, activeDocumentIsMultiServer: false, activeTabHasOpenTransaction: true }) })
    commands.register('query.commitTransaction', { run: () => {} })
    commands.register('query.rollbackTransaction', { run: () => {} })
    expect(commands.isEnabled('query.commitTransaction')).toBe(true)
    expect(commands.isEnabled('query.rollbackTransaction')).toBe(true)
  })

  it('disables Commit/Commit All in popover and CommandService while readOnlyLocked, keeping Roll Back enabled', async () => {
    const txn: TransactionIndicatorState = {
      connectionId: 'conn-1', tranCount: 2, tranState: 'open', xactState: 'committable', tranOpenedAt: Date.now() - 10_000
    }
    const { host } = mountChip(createElement(OpenTransactionChip, {
      transaction: txn, provider: 'sqlserver', serverLabel: 'prod-sql', database: 'SalesDB', spid: 64,
      running: false, readOnlyLocked: true, placement: 'below',
      onInspect: vi.fn(), onAction: vi.fn(async () => undefined), onCopyRollback: vi.fn()
    }))
    const trigger = host.querySelector('button.query-txn-chip') as HTMLButtonElement
    await act(async () => { trigger.click() })
    const popover = document.body.querySelector('.state-chip-popover.query-txn-popover')!
    expect(popover.textContent).toContain('Tab is Read-Only — Roll Back or unlock tab to commit')
    const commitBtn = [...popover.querySelectorAll('button')].find(b => b.textContent === 'Commit') as HTMLButtonElement
    const commitAllBtn = [...popover.querySelectorAll('button')].find(b => b.textContent?.startsWith('Commit All')) as HTMLButtonElement
    const rollbackBtn = [...popover.querySelectorAll('button')].find(b => b.textContent === 'Roll Back') as HTMLButtonElement
    expect(commitBtn.disabled).toBe(true)
    expect(commitAllBtn.disabled).toBe(true)
    expect(rollbackBtn.disabled).toBe(false)

    const lockedCommands = new CommandService({
      state: () => contextRecord('win32', {
        activeDocumentIsQuery: true, activeDocumentProvider: 'sqlserver', activeDocumentConnected: true,
        queryRunning: false, documentBusy: false, activeDocumentIsMultiServer: false,
        activeTabHasOpenTransaction: true, activeTabReadOnlyLocked: true
      })
    })
    lockedCommands.register('query.commitTransaction', { run: () => {} })
    lockedCommands.register('query.rollbackTransaction', { run: () => {} })
    expect(lockedCommands.isEnabled('query.commitTransaction')).toBe(false)
    expect(lockedCommands.isEnabled('query.rollbackTransaction')).toBe(true)
  })

  it('allows inspecting details and Copy ROLLBACK while running, and auto-closes when running transitions false -> true', async () => {
    const onInspect = vi.fn(async () => {})
    const onCopyRollback = vi.fn()
    const txn: TransactionIndicatorState = {
      connectionId: 'conn-1', tranCount: 1, tranState: 'open', xactState: 'committable', tranOpenedAt: Date.now() - 5_000
    }
    const { host, root } = mountChip(createElement(OpenTransactionChip, {
      transaction: txn, provider: 'sqlserver', serverLabel: 'prod-sql', database: 'SalesDB', spid: 64,
      running: true, placement: 'below', onInspect, onAction: vi.fn(async () => undefined), onCopyRollback
    }))
    const trigger = host.querySelector('button.query-txn-chip') as HTMLButtonElement
    await act(async () => { trigger.click() })
    // Opening while running stays open (no flash-close), skips onInspect, disables actions, keeps Copy ROLLBACK working.
    const popover = document.body.querySelector('.state-chip-popover.query-txn-popover')!
    expect(popover).toBeTruthy()
    expect(onInspect).not.toHaveBeenCalled()
    const commitBtn = [...popover.querySelectorAll('button')].find(b => b.textContent === 'Commit') as HTMLButtonElement
    const rollbackBtn = [...popover.querySelectorAll('button')].find(b => b.textContent === 'Roll Back') as HTMLButtonElement
    const copyBtn = [...popover.querySelectorAll('button')].find(b => b.textContent?.includes('Copy ROLLBACK')) as HTMLButtonElement
    expect(commitBtn.disabled).toBe(true)
    expect(rollbackBtn.disabled).toBe(true)
    expect(copyBtn.disabled).toBe(false)
    act(() => { copyBtn.click() })
    expect(onCopyRollback).toHaveBeenCalledTimes(1)

    // Transition running true -> false keeps popover open, then false -> true auto-closes it.
    act(() => {
      root.render(createElement(OpenTransactionChip, {
        transaction: txn, provider: 'sqlserver', serverLabel: 'prod-sql', database: 'SalesDB', spid: 64,
        running: false, placement: 'below', onInspect, onAction: vi.fn(async () => undefined), onCopyRollback
      }))
    })
    expect(document.body.querySelector('.state-chip-popover.query-txn-popover')).toBeTruthy()
    act(() => {
      root.render(createElement(OpenTransactionChip, {
        transaction: txn, provider: 'sqlserver', serverLabel: 'prod-sql', database: 'SalesDB', spid: 64,
        running: true, placement: 'below', onInspect, onAction: vi.fn(async () => undefined), onCopyRollback
      }))
    })
    expect(document.body.querySelector('.state-chip-popover.query-txn-popover')).toBeNull()
  })

  it('disables the toolbar trigger and closes an open popover when busy transitions false -> true', async () => {
    const txn: TransactionIndicatorState = {
      connectionId: 'conn-1', tranCount: 1, tranState: 'open', xactState: 'committable', tranOpenedAt: Date.now() - 1_000
    }
    const { host, root } = mountChip(createElement(OpenTransactionChip, {
      transaction: txn, provider: 'sqlserver', serverLabel: 'prod-sql', database: 'SalesDB', spid: 64,
      running: false, busy: false, variant: 'toolbar', placement: 'below',
      onInspect: vi.fn(), onAction: vi.fn(async () => undefined), onCopyRollback: vi.fn()
    }))
    const trigger = host.querySelector('button.query-txn-chip') as HTMLButtonElement
    expect(trigger.disabled).toBe(false)
    await act(async () => { trigger.click() })
    expect(document.body.querySelector('.state-chip-popover.query-txn-popover')).toBeTruthy()
    expect(trigger.getAttribute('aria-expanded')).toBe('true')

    act(() => {
      root.render(createElement(OpenTransactionChip, {
        transaction: txn, provider: 'sqlserver', serverLabel: 'prod-sql', database: 'SalesDB', spid: 64,
        running: false, busy: true, variant: 'toolbar', placement: 'below',
        onInspect: vi.fn(), onAction: vi.fn(async () => undefined), onCopyRollback: vi.fn()
      }))
    })
    expect(trigger.disabled).toBe(true)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.body.querySelector('.state-chip-popover.query-txn-popover')).toBeNull()

    act(() => {
      root.render(createElement(OpenTransactionChip, {
        transaction: txn, provider: 'sqlserver', serverLabel: 'prod-sql', database: 'SalesDB', spid: 64,
        running: false, busy: false, variant: 'toolbar', placement: 'below',
        onInspect: vi.fn(), onAction: vi.fn(async () => undefined), onCopyRollback: vi.fn()
      }))
    })
    expect(trigger.disabled).toBe(false)
    expect(document.body.querySelector('.state-chip-popover.query-txn-popover')).toBeNull()
  })
})
