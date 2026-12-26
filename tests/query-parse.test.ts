import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateRequest, validateResult } from '../src/main/validation'
import { deadlineFor, methodAllows, methodPolicies, methodProviders } from '../src/shared/ipc/methods'
import { queryParseLimits, tooLargeParseScript, type QueryParseResult } from '../src/shared/query-parse'
import { commandDescriptor } from '../src/shared/commands/catalog'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import QueryBar from '../src/renderer/src/QueryBar'
import { messageTail } from '../src/renderer/src/results/MessagesView'
import { queryStatusModel } from '../src/renderer/src/results/query-status'
import { runSummary } from '../src/renderer/src/results/status'
import { defaultSettings } from '../src/shared/settings/catalog'
import { EditorStatusService } from '../src/renderer/src/services/editor-status'
import { ConnectionTargetService } from '../src/renderer/src/services/connection-targets'
import { TargetService } from '../src/renderer/src/services/targets'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'

vi.mock('react', async original => {
  const react = await original<typeof import('react')>()
  return { ...react, useSyncExternalStore: <T>(subscribe: (listener: () => void) => () => void, snapshot: () => T, server?: () => T) => react.useSyncExternalStore(subscribe, snapshot, server ?? snapshot) }
})

const cleanups: (() => void)[] = []
afterEach(() => { vi.useRealTimers(); cleanups.splice(0).forEach(cleanup => cleanup()) })

const validRequest = {
  connectionId: crypto.randomUUID(),
  sessionId: crypto.randomUUID(),
  requestId: crypto.randomUUID(),
  database: ' x ',
  sql: 'SELECT 1',
  startLine: 12
}

const okParseResult: QueryParseResult = {
  status: 'completed',
  messages: [{ text: 'Commands completed successfully.', kind: 'info' }],
  messagesTruncated: false,
  completedBatches: 1,
  totalBatches: 1,
  elapsedMs: 4,
  completedAt: '2026-12-06T04:00:00.0000000+00:00',
  database: 'master'
}

describe('query.parse IPC contract', () => {
  it('validates strict request bounds, SQL Server-only policy, and 35 s deadline', () => {
    expect(validateRequest('query.parse', validRequest)).toEqual(validRequest)
    expect(methodPolicies['query.parse']).toMatchObject({ kind: 'unary', lane: 'query', deadlineMs: queryParseLimits.deadlineMs })
    expect(deadlineFor('query.parse', validRequest).deadlineMs).toBe(queryParseLimits.deadlineMs)
    expect(methodProviders('query.parse')).toEqual(['sqlserver'])
    expect(methodAllows('query.parse', 'sqlserver')).toBe(true)
    expect(methodAllows('query.parse', 'bigquery')).toBe(false)

    expect(() => validateRequest('query.parse', { ...validRequest, sql: 'x'.repeat(queryParseLimits.maxScriptCharacters + 1) })).toThrow(tooLargeParseScript)
    for (const invalid of [
      { sql: '' },
      { sql: '   \n\t  ' },
      { database: '' },
      { database: '   ' },
      { database: 'a'.repeat(129) },
      { startLine: 0 },
      { startLine: 1_000_001 },
      { connectionId: 'not-a-uuid' },
      { sessionId: 'not-a-uuid' },
      { requestId: 'not-a-uuid' },
      { timeoutSeconds: 10 },
      { mode: 'session' }
    ]) {
      expect(() => validateRequest('query.parse', { ...validRequest, ...invalid }), JSON.stringify(invalid)).toThrow('Invalid request')
    }
  })

  it('bounds query.parse responses and rejects unknown fields', () => {
    expect(validateResult('query.parse', okParseResult)).toEqual(okParseResult)
    const withError: QueryParseResult = {
      ...okParseResult,
      status: 'completedWithErrors',
      messages: [{ text: "Msg 102, Level 15, State 1, Line 14\nIncorrect syntax near 'FROM'.", kind: 'error', line: 14 }]
    }
    expect(validateResult('query.parse', withError)).toEqual(withError)
    expect(() => validateResult('query.parse', { ...okParseResult, extra: true })).toThrow()
    expect(() => validateResult('query.parse', { ...okParseResult, messages: Array(queryParseLimits.maxMessages + 1).fill({ text: 'a', kind: 'info' }) })).toThrow()
    expect(() => validateResult('query.parse', { ...okParseResult, messages: [{ text: 'a'.repeat(queryParseLimits.maxMessageCharacters + 1), kind: 'info' }] })).toThrow()
    expect(() => validateResult('query.parse', { ...okParseResult, messages: [{ text: 'a', kind: 'error', line: 0 }] })).toThrow()
  })
})

describe('query.parse command, service, and QueryBar', () => {
  function setup(platform: 'win32' | 'darwin' = 'win32') {
    const value = workbenchFixture({ platform })
    const registry = new ConnectionTargetService()
    const targets = new TargetService(value.documents, value.queries, value.connections, value.files, registry)
    cleanups.push(value.dispose)
    value.api.push(readyBackend())
    const theme = { subscribe: () => () => {}, getSnapshot: () => 0, accent: (color: string | undefined) => color ? `var(--varia-connection-${color})` : undefined }
    const editorStatus = new EditorStatusService(callback => callback())
    cleanups.push(() => editorStatus.dispose())
    const workbench = { ...value, targets, theme, editorStatus } as unknown as Workbench
    const render = (element: ReactElement) => renderToStaticMarkup(createElement(WorkbenchProvider, { workbench, children: element }))
    return { ...value, targets, registry, render, editorStatus }
  }

  it('registers Ctrl+F5 / Option+Cmd+F5 on SQL Server only and shows Parse in QueryBar', () => {
    const descriptor = commandDescriptor('query.parse')
    expect(descriptor.title).toBe('Parse')
    expect(descriptor.icon).toBe('parse')
    expect(descriptor.keybindings).toEqual([{ win: 'ctrl+f5', linux: 'ctrl+f5', mac: 'alt+mod+f5', when: 'editorFocus || queryBarFocus' }])
    expect(descriptor.providers).toBeUndefined()

    const { connections, documents, render } = setup('win32')
    connections.add(connectionInfo('sql-1'), connectionOptions)
    connections.add({ ...connectionInfo('bq-1'), providerId: 'bigquery' }, { provider: 'bigquery', project: 'p1', authentication: 'gcloud' })
    const sqlTab = documents.create('a.sql', 'SELECT 1', 'AppData', 'sql-1')
    const sqlHtml = render(createElement(QueryBar, { tabId: sqlTab.id }))
    expect(sqlHtml).toMatch(/<button type="button" class="ui-button query-bar-action parse-button" aria-label="Parse" aria-keyshortcuts="Control\+F5" title="Parse T-SQL syntax without executing \(Ctrl\+F5\)">.*data-icon="parse".*<span class="query-bar-label">Parse<\/span><\/button>/)
    expect(sqlHtml).not.toMatch(/aria-label="Parse"[^>]*disabled=""/)

    const bqTab = documents.create('b.sql', 'SELECT 1', 'dataset1', 'bq-1')
    const bqHtml = render(createElement(QueryBar, { tabId: bqTab.id }))
    expect(bqHtml).not.toContain('aria-label="Parse"')
  })

  it('runs Parse on the active selection, shows Commands completed successfully., and keeps the tab session untouched', async () => {
    vi.useFakeTimers()
    const { api, connections, documents, queries, results, commands } = setup('win32')
    connections.add(connectionInfo('sql-1'), connectionOptions)
    const tab = documents.create('query.sql', 'SELECT 1\nSELECT 2\nSELECT 3', 'AppData', 'sql-1')
    await queries.execute(tab.id)
    documents.update(tab.id, { database: 'AppData' })
    const sessionBefore = queries.getSnapshot()[tab.id]?.session

    const eventSub = api.parseQuery.mockResolvedValueOnce({ ok: true, value: { ...okParseResult, database: 'AppData' } })
    expect(eventSub).toBeDefined()

    const spy = vi.spyOn(documents, 'getExecuteText').mockReturnValue({ sql: 'SELECT 2\nSELECT 3', startLine: 2, startColumn: 1 })
    await commands.execute('query.parse', undefined, 'keybinding')
    spy.mockRestore()

    expect(api.parseQuery).toHaveBeenCalledTimes(1)
    expect(api.parseQuery).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: 'sql-1',
      sessionId: tab.id,
      database: 'AppData',
      sql: 'SELECT 2\nSELECT 3',
      startLine: 2
    }))
    vi.advanceTimersByTime(350)
    const tabResults = results.getSnapshot()[tab.id]
    expect(tabResults?.status).toBe('completed')
    expect(tabResults?.parseOnly).toBe(true)
    expect(tabResults?.view).toBe('messages')
    expect(tabResults?.messages).toEqual([{ text: 'Commands completed successfully.', kind: 'info' }])
    expect(tabResults?.parseSummary).toEqual({ elapsedMs: 4, completedAt: okParseResult.completedAt })
    expect(tabResults?.announcement).toBe('Query parsed successfully.')
    expect(messageTail(tabResults!)).toEqual(['', 'Completion time: ' + okParseResult.completedAt])
    expect(runSummary({ status: tabResults!.status, elapsedMs: 4, rows: 0, completedBatches: 1, totalBatches: 1, completedAt: okParseResult.completedAt, parseOnly: tabResults!.parseOnly })).toEqual({
      tone: 'success',
      icon: 'pass',
      outcome: 'Parsed',
      facts: ['0.004 s', 'at 04:00:00'],
      sentence: 'Query parsed successfully. · 0.004 s · ended at 04:00:00'
    })
    const status = queryStatusModel({
      connection: { server: 'sql-1' },
      database: 'AppData',
      run: tabResults!,
      running: false,
      now: tabResults!.startedAt + 12_000,
      settings: defaultSettings
    })
    expect(status.text).toBe('Query parsed successfully.')
    expect(status.segments.find(segment => segment.key === 'rows')).toBeUndefined()
    expect(status.segments.find(segment => segment.key === 'time')?.text).toBe('00:00:00')
    expect(queries.getSnapshot()[tab.id]?.session).toEqual(sessionBefore)
    expect(queries.getSnapshot()[tab.id]?.running).toBeUndefined()
  })

  it('surfaces mapped SQL error lines with Go to line enabled until the document is edited', async () => {
    const { api, connections, documents, queries, results } = setup('win32')
    connections.add(connectionInfo('sql-1'), connectionOptions)
    const tab = documents.create('broken.sql', 'SELECT 1\nGO\nSELECT FROM\nSELECT 2', 'master', 'sql-1')
    api.parseQuery.mockResolvedValueOnce({
      ok: true,
      value: {
        status: 'completedWithErrors',
        messages: [{ text: "Msg 156, Level 15, State 1, Line 3\nIncorrect syntax near the keyword 'FROM'.", kind: 'error', line: 3 }],
        messagesTruncated: false,
        completedBatches: 2,
        totalBatches: 2,
        elapsedMs: 3,
        completedAt: okParseResult.completedAt,
        database: 'master'
      }
    })

    await queries.parse(tab.id)
    const tabResults = results.getSnapshot()[tab.id]!
    expect(tabResults.status).toBe('completedWithErrors')
    expect(tabResults.view).toBe('messages')
    expect(tabResults.messages[0]).toMatchObject({ kind: 'error', line: 3 })
    expect(queries.sourceLine(tab.id, tabResults.queryId, 3)).toBe(3)

    // Editing the document invalidates Go to line for the prior parse.
    documents.getModel(tab.id)!.applyEdits([{ range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }, text: '-- edit\n' }])
    expect(queries.sourceLine(tab.id, tabResults.queryId, 3)).toBeUndefined()
  })

  it('maps cancelled and timed-out parses to cancelled/timedOut with parse-specific wording and refuses BigQuery tabs', async () => {
    vi.useFakeTimers()
    const { api, connections, documents, queries, results, commands } = setup('win32')
    connections.add(connectionInfo('sql-1'), connectionOptions)
    connections.add({ ...connectionInfo('bq-1'), providerId: 'bigquery' }, { provider: 'bigquery', project: 'p1', authentication: 'gcloud' })

    const bqTab = documents.create('bq.sql', 'SELECT 1', 'ds', 'bq-1')
    expect(commands.isEnabled('query.parse')).toBe(false)
    await queries.parse(bqTab.id)
    expect(api.parseQuery).not.toHaveBeenCalled()

    const sqlTab = documents.create('slow.sql', 'SELECT 1', 'master', 'sql-1')
    let settle!: (value: { ok: false; error: string; code: 'CANCELLED' }) => void
    api.parseQuery.mockImplementationOnce(() => new Promise(resolve => { settle = resolve }))
    const pending = queries.parse(sqlTab.id)
    const running = queries.getSnapshot()[sqlTab.id]?.running
    expect(running?.kind).toBe('parse')
    expect(commands.isEnabled('query.cancel')).toBe(true)

    // While parsing, status surfaces say Parsing rather than Executing.
    const whileRunning = results.getSnapshot()[sqlTab.id]!
    expect(whileRunning.parseOnly).toBe(true)
    expect(runSummary({ status: 'running', elapsedMs: 1200, rows: 0, completedBatches: 0, totalBatches: 0, parseOnly: true })).toMatchObject({
      outcome: 'Parsing',
      facts: ['00:00:01'],
      sentence: 'Parsing query… · 00:00:01'
    })
    expect(queryStatusModel({ connection: { server: 'sql-1' }, database: 'master', run: whileRunning, running: true, now: whileRunning.startedAt + 1000, settings: defaultSettings }).text).toBe('Parsing query…')

    // prepareSessions treats an in-flight isolated parse like an isolated estimate (never prompts as an executing transaction,
    // still checks the tab's real session, and puts the parse request into `stopping`).
    api.querySessionState.mockResolvedValueOnce({ ok: true, value: { transactionCount: 0, checked: true } })
    const prepared = await queries.prepareSessions('close', [sqlTab.id])
    expect(prepared?.stopping).toEqual([{ id: sqlTab.id, queryId: running!.queryId }])

    await queries.cancel(sqlTab.id)
    expect(api.cancel).toHaveBeenCalledWith(running!.queryId)
    settle({ ok: false, error: 'Parse was canceled. No submitted SQL was executed.', code: 'CANCELLED' })
    await pending

    vi.advanceTimersByTime(350)
    expect(queries.getSnapshot()[sqlTab.id]?.running).toBeUndefined()
    const cancelledTab = results.getSnapshot()[sqlTab.id]!
    expect(cancelledTab.status).toBe('cancelled')
    expect(cancelledTab.announcement).toBe('Parse was canceled.')
    expect(cancelledTab.messages[0]?.text).toBe('Parse was canceled. No submitted SQL was executed.')

    // Timeout maps to 'timedOut' with parse-specific announcement and status wording.
    api.parseQuery.mockResolvedValueOnce({ ok: false, error: 'Parse exceeded its 30-second limit. No submitted SQL was executed.', code: 'TIMEOUT' })
    await queries.parse(sqlTab.id)
    vi.advanceTimersByTime(350)
    const timedOutTab = results.getSnapshot()[sqlTab.id]!
    expect(timedOutTab.status).toBe('timedOut')
    expect(timedOutTab.announcement).toBe('Parse timed out.')
    expect(queryStatusModel({ connection: { server: 'sql-1' }, database: 'master', run: timedOutTab, running: false, now: timedOutTab.startedAt + 30_000, settings: defaultSettings }).text).toBe('Parse timed out.')
  })
})
