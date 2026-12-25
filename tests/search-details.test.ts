import { describe, expect, it, vi } from 'vitest'
import type { ApiResult } from '../src/shared/contracts'
import type { PeekResult } from '../src/shared/explorer/peek'
import type { ObjectSearchHit } from '../src/shared/explorer/search'
import type { ScriptingOptions } from '../src/shared/scripting/options'
import { PeekService } from '../src/renderer/src/explorer/PeekService'
import { detailsDrag, detailsKey, scriptable, searchDetailsLimits, SearchDetailsService } from '../src/renderer/src/search/SearchDetailsService'
import { stylesheetRules } from './fixtures/css-rules'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { peekSpecs } from '../src/shared/explorer/peek'
import { googleSqlLanguage } from '../src/renderer/src/languages/googlesql'
import { Columns, sqlScopeOf, colouredEnd, shownChars, shownText, hitKindSpec, hitNameEnds, hitProperties, matchedLine, Properties, scrollKey } from '../src/renderer/src/search/SearchDetails'
import { agentAlertDetails, agentJobFacts, agentScheduleDetails, agentJobStepFacts, agentJobStepsTable, agentOperatorDetails, sensitiveMask, ssisModelFacts, ssisParametersTable, ssisReferencesTable, ssisRunsTable, ssisVariablesTable } from '../src/renderer/src/search/agent-ssis-details'

const ok = <T>(value: T): ApiResult<T> => ({ ok: true, value })
const flush = () => new Promise(resolve => setImmediate(resolve))
const connectionId = 'server-a'
const table: ObjectSearchHit = { object: { kind: 'table', database: 'Sales', schema: 'dbo', name: 'Orders' }, folder: 'tables', label: 'dbo.Orders' }
const procedure: ObjectSearchHit = {
  object: { kind: 'procedure', database: 'Sales', schema: 'dbo', name: 'usp_Ship' }, folder: 'storedProcedures', label: 'dbo.usp_Ship', subtype: 'sql',
  definition: { line: 3, column: 5, preview: '  UPDATE dbo.Orders SET Shipped = 1', range: [9, 10], before: false, after: false, matches: 1, cut: false }
}
const trigger: ObjectSearchHit = { object: { kind: 'trigger', database: 'Sales', parent: { kind: 'table', schema: 'dbo', name: 'Orders' }, name: 'trg_Audit' }, folder: 'tableTriggers', label: 'dbo.Orders.trg_Audit' }
// A rule is a kind Script As writes and Peek does not describe.
const rule: ObjectSearchHit = { object: { kind: 'rule', database: 'Sales', schema: 'dbo', name: 'rl_Positive' }, folder: 'rules', label: 'dbo.rl_Positive' }
const column: ObjectSearchHit = { object: { kind: 'column', database: 'Sales', parent: { kind: 'table', schema: 'dbo', name: 'Orders' }, name: 'Id' }, folder: 'columns', label: 'dbo.Orders.Id' }

function setup() {
  const pending: { peek: ((value: ApiResult<PeekResult>) => void)[]; script: ((value: ApiResult<{ text?: string }>) => void)[] } = { peek: [], script: [] }
  const api = {
    explorerPeek: vi.fn(() => new Promise<ApiResult<PeekResult>>(resolve => { pending.peek.push(resolve) })),
    explorerCancel: vi.fn(async () => ok({ cancelled: 1 })),
    scriptObjects: vi.fn(() => new Promise(resolve => { pending.script.push(resolve as never) })),
    cancelScripting: vi.fn(async () => ok({ cancelled: 1 })),
    explorerChildren: vi.fn(),
    writeClipboardText: vi.fn(async () => ok(undefined))
  }
  let live = [{ id: connectionId }]
  const connectionListeners = new Set<() => void>()
  const connections = { getSnapshot: () => live, subscribe: (listener: () => void) => { connectionListeners.add(listener); return () => connectionListeners.delete(listener) } }
  let documents: Record<string, unknown> = { tab: {} }
  const searchListeners = new Set<() => void>()
  const searches = { getSnapshot: () => ({ documents }), subscribe: (listener: () => void) => { searchListeners.add(listener); return () => searchListeners.delete(listener) } }
  const scriptingOptions = { getSnapshot: () => ({ options: {} as ScriptingOptions }), subscribe: () => () => {} }
  const timers: { callback?: () => void; ms?: number; cleared: number } = { cleared: 0 }
  const fakeTimers = { setTimeout: (callback: () => void, ms: number) => { timers.callback = callback; timers.ms = ms; return 1 }, clearTimeout: () => { timers.callback = undefined; timers.cleared++ } }
  let ids = 0
  const newId = () => `id-${++ids}`
  const peek = new PeekService({ api: api as never, connections, scriptingOptions, newId })
  const service = new SearchDetailsService({ api: api as never, peek, connections, searches, scriptingOptions, timers: fakeTimers, newId })
  const settle = () => { const callback = timers.callback; timers.callback = undefined; callback?.() }
  return {
    service, api, pending, timers, settle,
    lose: () => { live = []; for (const listener of connectionListeners) listener() },
    restore: () => { live = [{ id: connectionId }]; for (const listener of connectionListeners) listener() },
    close: () => { documents = {}; for (const listener of searchListeners) listener() }
  }
}

describe('Search Objects details pane', () => {
  it('colours GoogleSQL as T-SQL: both grammars end their tokens with .sql, which the scope drops', () => {
    expect(googleSqlLanguage.tokenPostfix).toBe('.sql')
    expect(sqlScopeOf('keyword.sql')).toBe('keyword')
    expect(sqlScopeOf('string.sql')).toBe('string')
    expect(sqlScopeOf('keyword.googlesql')).toBe('keyword.googlesql')
  })
  it('shows the hit at once and reads it only once the selection settles, so arrowing past hits reads nothing', () => {
    const { service, api, timers, settle } = setup()
    service.show('tab', connectionId, table)
    expect(service.getSnapshot().documents.tab).toMatchObject({ hit: table, kind: 'table', facts: { status: 'loading' }, definition: { status: 'loading' } })
    expect(timers.ms).toBe(searchDetailsLimits.settleMs)
    service.show('tab', connectionId, procedure)
    expect(timers.cleared).toBe(1)
    expect(api.explorerPeek).not.toHaveBeenCalled()
    settle()
    // Only the hit the selection rested on is read; a procedure's text comes with its facts, as Peek reads it.
    expect(api.explorerPeek).toHaveBeenCalledTimes(1)
    expect(api.explorerPeek).toHaveBeenCalledWith(expect.objectContaining({ connectionId, target: procedure.object }))
    expect(api.scriptObjects).not.toHaveBeenCalled()
    // The hit already shown reads nothing again.
    service.show('tab', connectionId, procedure)
    expect(timers.callback).toBeUndefined()
  })

  it('fills a module\'s facts and text, and a table\'s CREATE script, through Peek\'s reads', async () => {
    const { service, api, pending, settle } = setup()
    service.show('tab', connectionId, procedure)
    settle()
    pending.peek[0]!(ok({ facts: { schema: 'dbo', executeAs: 'CALLER' }, definition: 'CREATE PROCEDURE dbo.usp_Ship AS\nBEGIN\n  UPDATE dbo.Orders SET Shipped = 1\nEND', elapsedMs: 2 }))
    await flush()
    expect(service.getSnapshot().documents.tab).toMatchObject({ facts: { status: 'ready', value: { executeAs: 'CALLER' } }, definition: { status: 'ready', value: { text: expect.stringContaining('UPDATE dbo.Orders') } } })
    service.show('tab', connectionId, table)
    settle()
    expect(api.scriptObjects).toHaveBeenCalledWith(expect.objectContaining({ verb: 'create', targets: [table.object] }))
    pending.script[0]!(ok({ text: 'CREATE TABLE [dbo].[Orders]' }))
    await flush()
    expect(service.getSnapshot().documents.tab?.definition).toEqual({ status: 'ready', value: { text: 'CREATE TABLE [dbo].[Orders]' } })
  })

  it('reads a long module only as far as the pane shows, keeping its whole length for the note', async () => {
    const { service, pending, settle } = setup()
    service.show('tab', connectionId, procedure)
    settle()
    const start = 'x'.repeat(shownChars)
    // No further page is asked for: the fake api has no explorerPeekDefinition, so asking would fail the read.
    pending.peek[0]!(ok({ facts: {}, definition: start, definitionLength: shownChars * 50, definitionStamp: 7, elapsedMs: 2 }))
    await flush()
    expect(service.getSnapshot().documents.tab?.definition).toEqual({ status: 'ready', value: { text: start, length: shownChars * 50 } })
  })
  it('scripts any other kind Script As can write, and says when a kind has no definition', async () => {
    const { service, api, pending, settle } = setup()
    expect(scriptable(rule)).toBe(true)
    expect(scriptable(column)).toBe(false)
    service.show('tab', connectionId, rule)
    expect(service.getSnapshot().documents.tab).not.toHaveProperty('facts')
    settle()
    expect(api.explorerPeek).not.toHaveBeenCalled()
    expect(api.scriptObjects).toHaveBeenCalledWith(expect.objectContaining({ verb: 'create', targets: [rule.object] }))
    pending.script[0]!(ok({ error: { code: 'SCRIPT_FAILED', message: 'The rule could not be scripted.' } } as never))
    await flush()
    expect(service.getSnapshot().documents.tab?.definition).toEqual({ status: 'error', message: 'The rule could not be scripted.' })
    service.show('tab', connectionId, column)
    settle()
    expect(service.getSnapshot().documents.tab?.definition).toEqual({ status: 'none' })
    expect(api.scriptObjects).toHaveBeenCalledTimes(1)
  })

  it('shows only the facts of a hit\'s subtype, and says why a refused group is missing', () => {
    const render = (hit: ObjectSearchHit, kind: 'type' | 'index', facts: Record<string, string | number | boolean | null>, refused?: string[]) =>
      renderToStaticMarkup(createElement(Properties, { details: { id: 1, key: 'k', connectionId, hit, kind, facts: { status: 'ready', value: facts }, definition: { status: 'none' }, ...(refused ? { refused } : {}) } }))
    const alias: ObjectSearchHit = { object: { kind: 'type', database: 'Sales', schema: 'dbo', name: 'Phone' }, folder: 'userDefinedDataTypes', label: 'dbo.Phone', subtype: 'alias' }
    const markup = render(alias, 'type', { schema: 'dbo', baseType: 'nvarchar(20)', assembly: null, className: null })
    expect(markup).toContain('<dl class="fact-grid compact" aria-label="Properties">')
    expect(markup).toContain('aria-label="Copy Data type"')
    expect(markup).toContain('nvarchar(20)')
    expect(markup).not.toContain('Assembly')
    // Null Peek fact renders muted dash without a copy button.
    const emptyBase = render(alias, 'type', { schema: 'dbo', baseType: null })
    expect(emptyBase).not.toContain('aria-label="Copy Data type"')
    const index: ObjectSearchHit = { object: { kind: 'index', database: 'Sales', parent: { kind: 'table', schema: 'dbo', name: 'Orders' }, name: 'IX' }, folder: 'indexes', label: 'dbo.Orders.IX', subtype: 'nonclustered' }
    const usage = peekSpecs.index.groups.find(group => group.id === 'usage')!
    expect(render(index, 'index', { indexType: 'Nonclustered' }, ['usage'])).toContain(usage.refused)
    expect(render(index, 'index', { indexType: 'Nonclustered', userSeeks: 3 })).not.toContain(usage.refused)
  })

  it('announces a failed Peek read once: Properties alerts, Columns only repeats the words', () => {
    const hit: ObjectSearchHit = { object: { kind: 'table', database: 'Sales', schema: 'dbo', name: 'Orders' }, folder: 'tables', label: 'dbo.Orders' }
    const details = { id: 1, key: 'k', connectionId, hit, kind: 'table' as const, facts: { status: 'error' as const, message: 'Query timeout expired.' }, definition: { status: 'none' as const } }
    const markup = renderToStaticMarkup(createElement('div', null, createElement(Properties, { details }), createElement(Columns, { details })))
    expect(markup.split('Query timeout expired.')).toHaveLength(3)
    expect(markup.split('role="alert"')).toHaveLength(2)
  })

  it('reads a trigger\'s facts and text through Peek, as the tree peeks it', async () => {
    const { service, api, pending, settle } = setup()
    service.show('tab', connectionId, trigger)
    settle()
    expect(api.explorerPeek).toHaveBeenCalledWith(expect.objectContaining({ connectionId, target: trigger.object }))
    expect(api.scriptObjects).not.toHaveBeenCalled()
    pending.peek[0]!(ok({ facts: { disabled: false }, definition: 'CREATE TRIGGER trg_Audit ON dbo.Orders AFTER INSERT AS SELECT 1', elapsedMs: 1 }))
    await flush()
    expect(service.getSnapshot().documents.tab).toMatchObject({ facts: { status: 'ready', value: { disabled: false } }, definition: { status: 'ready', value: { text: expect.stringContaining('CREATE TRIGGER') } } })
  })

  it('shows a table\'s columns from Peek\'s Columns list, which comes with its facts: choosing Columns reads nothing', async () => {
    const { service, api, pending, settle } = setup()
    service.show('tab', connectionId, table)
    settle()
    const rows = [['Id', 'int', false, 'PK', '1, 1', null, null, '[Id] int IDENTITY(1,1) NOT NULL'], ['Note', 'nvarchar(50)', true, null, null, null, null, '[Note] nvarchar(50) NULL']]
    pending.peek[0]!(ok({ facts: { schema: 'dbo' }, lists: { columns: { rows, truncated: true } }, elapsedMs: 1 }))
    await flush()
    expect(service.getSnapshot().documents.tab).toMatchObject({ facts: { status: 'ready' }, lists: { columns: { rows, truncated: true } } })
    service.setView('columns')
    service.setView('definition')
    service.setView('columns')
    expect(service.getSnapshot().view).toBe('columns')
    expect(api.explorerChildren).not.toHaveBeenCalled()
    expect(api.explorerPeek).toHaveBeenCalledTimes(1)
    // A new hit starts without the last one's list.
    service.show('tab', connectionId, procedure)
    expect(service.getSnapshot().documents.tab?.lists).toBeUndefined()
  })

  it('cancels a tab\'s reads on a new hit, a closed tab, a hidden pane or a lost server', async () => {
    const { service, api, settle, close, lose } = setup()
    service.show('tab', connectionId, rule)
    settle()
    service.show('tab', connectionId, procedure)
    expect(api.cancelScripting).toHaveBeenCalledWith(['id-1'])
    settle()
    // Hiding the pane ends its reads and keeps nothing; showing it reads the selection again (SearchPanel shows it).
    service.setHidden(true)
    expect(api.explorerCancel).toHaveBeenCalledWith(['id-2'])
    expect(service.getSnapshot().documents).toEqual({})
    service.show('tab', connectionId, procedure)
    expect(service.getSnapshot().documents).toEqual({})
    service.setHidden(false)
    service.show('tab', connectionId, procedure)
    settle()
    lose()
    expect(api.explorerCancel).toHaveBeenLastCalledWith(['id-3'])
    expect(service.getSnapshot().documents.tab).toMatchObject({ facts: { status: 'error', message: 'The server is not connected.' }, definition: { status: 'error' } })
    close()
    expect(service.getSnapshot().documents).toEqual({})
    service.dispose()
  })

  it('takes a new answer\'s hit for the same object, reads columns with its facts, and reads a lost hit again on reconnect', async () => {
    const { service, api, settle, lose, restore } = setup()
    service.show('tab', connectionId, procedure)
    settle()
    // Another query matches the same procedure on another line: the pane shows that match, without reading again.
    const again: ObjectSearchHit = { ...procedure, definition: { ...procedure.definition!, line: 9, preview: 'RETURN 0' } }
    service.show('tab', connectionId, again)
    expect(service.getSnapshot().documents.tab?.hit).toBe(again)
    expect(api.explorerPeek).toHaveBeenCalledTimes(1)
    // Columns chosen while a table settles read nothing of their own: its columns come with the settled read's facts.
    service.show('tab', connectionId, table)
    service.setView('columns')
    settle()
    expect(api.explorerPeek).toHaveBeenCalledTimes(2)
    expect(api.explorerChildren).not.toHaveBeenCalled()
    // A lost server marks the hit once; its return reads the hit again.
    lose()
    expect(service.getSnapshot().documents.tab).toMatchObject({ lost: true, facts: { status: 'error', message: 'The server is not connected.' } })
    const marked = service.getSnapshot()
    lose()
    expect(service.getSnapshot()).toBe(marked)
    restore()
    expect(service.getSnapshot().documents.tab).toMatchObject({ facts: { status: 'loading' } })
    expect(service.getSnapshot().documents.tab?.lost).toBeUndefined()
    expect(api.explorerPeek).toHaveBeenCalledTimes(3)
    service.dispose()
  })

  it('sizes the pane by its sash, within its limits', () => {
    expect(detailsDrag(600, 0, 1000)).toBe(0.4)
    expect(detailsDrag(50, 0, 1000)).toBe(searchDetailsLimits.maximum)
    expect(detailsDrag(990, 0, 1000)).toBe(searchDetailsLimits.minimum)
    expect(detailsKey(0.45, 'ArrowLeft')).toBe(0.5)
    expect(detailsKey(0.45, 'ArrowRight')).toBe(0.4)
    expect(detailsKey(0.45, 'Home')).toBe(searchDetailsLimits.maximum)
    expect(detailsKey(0.45, 'Enter')).toBeUndefined()
    const { service } = setup()
    service.setSize(2)
    expect(service.getSnapshot().size).toBe(searchDetailsLimits.maximum)
    service.setSize(undefined)
    expect(service.getSnapshot().size).toBeUndefined()
  })

  it('marks the matched line: the module\'s own line, or the preview\'s line nearest it in a script', () => {
    const module = 'CREATE PROCEDURE dbo.usp_Ship AS\nBEGIN\n  UPDATE dbo.Orders SET Shipped = 1\nEND'
    expect(matchedLine(module, procedure, true)).toBe(3)
    // SMO's script adds header lines above the module's text.
    const script = 'SET ANSI_NULLS ON\nGO\nSET QUOTED_IDENTIFIER ON\nGO\n' + module
    expect(matchedLine(script, procedure, false)).toBe(7)
    expect(matchedLine(module, table, true)).toBeUndefined()
    expect(matchedLine('SELECT 1', procedure, true)).toBeUndefined()
    // A new answer's hit for the same object (same read) matching another line scrolls again; the same line does not.
    const later: ObjectSearchHit = { ...procedure, definition: { ...procedure.definition!, line: 1, preview: 'CREATE PROCEDURE' } }
    expect(scrollKey(1, matchedLine(module, later, true))).not.toBe(scrollKey(1, matchedLine(module, procedure, true)))
    expect(scrollKey(1, 3)).toBe(scrollKey(1, matchedLine(module, procedure, true)))
  })

  it('locates tab-separated SQL using the index preview, preferring the reported line over duplicates', () => {
    const module = 'CREATE PROCEDURE dbo.p AS\nSELECT\t42 AS value;\nSELECT 42 AS value;'
    const hit = { ...procedure, definition: { ...procedure.definition!, line: 2, preview: 'SELECT 42 AS value;' } }
    expect(matchedLine(module, hit, true)).toBe(2)
    expect(matchedLine('SET NOCOUNT ON\n' + module, hit, false)).toBe(3)
    expect(matchedLine(module.replaceAll('42', '41'), hit, true)).toBeUndefined()
  })

  it('sets the pane in the UI\'s text size: the document area around it has none of its own', () => {
    expect(stylesheetRules().find(rule => rule.selector === '.search-details' && !rule.at.length)?.declarations).toContainEqual({ property: 'font', value: 'var(--varia-size-sm)/var(--varia-line-sm) var(--varia-font-ui)' })
  })
  it('writes the dates of Agent and SSIS hits as those of tables: Last modified, year first, to the minute', () => {
    const modified = '2025-10-21T12:52:20', shown = '2025-10-21 12:52'
    const job = { id: 'j', name: 'Load', enabled: true, category: '', owner: 'sa', modified, lastRun: modified }
    const fact = (facts: readonly { label: string; value?: unknown }[], label: string) => facts.find(item => item.label === label)?.value
    const jobFacts = agentJobFacts({ job, steps: [] } as unknown as Parameters<typeof agentJobFacts>[0])
    expect([fact(jobFacts, 'Last modified'), fact(jobFacts, 'Last run')]).toEqual([shown, shown])
    const schedule = { id: 1, name: 'Nightly', enabled: true, owner: 'sa', jobCount: 0, modified, freqType: 1, freqInterval: 0, freqSubdayType: 0, freqSubdayInterval: 0, freqRelativeInterval: 0, freqRecurrenceFactor: 0, activeStartDate: 20260101, activeEndDate: 99991231, activeStartTime: 0, activeEndTime: 235959 }
    expect(fact(agentScheduleDetails({ schedules: [schedule] } as unknown as Parameters<typeof agentScheduleDetails>[0], 'Nightly').facts, 'Last modified')).toBe(shown)
    const alert = { enabled: true, kind: 'event', messageId: 1, severity: 0, occurrences: 1, lastOccurred: modified }
    expect(fact(agentAlertDetails({ alert, notifications: [] } as unknown as Parameters<typeof agentAlertDetails>[0]).facts, 'Last occurred')).toBe(shown)
    // A time with an offset (SSISDB's) shows in this computer's time, in the same format.
    const local = new Date(2025, 9, 21, 12, 52, 20)
    const folder = { view: 'folder', createdBy: 'sa', created: local.toISOString(), projects: 0, environments: 0 } as unknown as Parameters<typeof ssisModelFacts>[0]
    expect(fact(ssisModelFacts(folder, { object: { kind: 'ssisFolder', name: 'Finance' }, folder: 'ssisCatalog', label: 'Finance' } as unknown as ObjectSearchHit), 'Created')).toBe(shown)
  })
  it('lists a hit\'s type and place before anything is read', () => {
    // In the header a long parent gives way, so the column that was searched for stays; a table has nothing to give way for.
    expect(hitNameEnds(column)).toEqual({ start: 'dbo.Orders.', end: 'Id' })
    expect(hitNameEnds(trigger)).toEqual({ start: 'dbo.Orders.', end: 'trg_Audit' })
    expect(hitNameEnds(table)).toEqual({ start: 'dbo.Orders', end: '' })
    // A BigQuery column names its table apart, and a job step its job.
    const bigQueryColumn: ObjectSearchHit = { object: { kind: 'bqColumn', project: 'p', dataset: 'sales', table: 'orders', name: 'amount' }, folder: 'bqColumns', label: 'sales.orders.amount' } as unknown as ObjectSearchHit
    expect(hitNameEnds(bigQueryColumn)).toEqual({ start: 'sales.orders.', end: 'amount' })
    expect(hitNameEnds({ object: { kind: 'agentJobStep', schema: 'Nightly', name: 'Load' }, label: 'Nightly.Load' })).toEqual({ start: 'Nightly.', end: 'Load' })
    expect(hitProperties(table)).toEqual([{ label: 'Type', value: 'Table' }, { label: 'Database', value: 'Sales' }, { label: 'Schema', value: 'dbo' }])
    expect(hitProperties(trigger)).toEqual([{ label: 'Type', value: 'Trigger' }, { label: 'Database', value: 'Sales' }, { label: 'Schema', value: 'dbo' }, { label: 'Table', value: 'Orders' }])
    expect(hitProperties({ object: { kind: 'login', name: 'app_reader' }, folder: 'logins', label: 'app_reader' })).toEqual([{ label: 'Type', value: 'Login' }])
  })

  it('shows a hit whose kind this build does not know (from a newer backend) as a plain object rather than failing the pane', () => {
    const future = { object: { kind: 'futureKind', database: 'Sales', schema: 'dbo', name: 'X', parent: { kind: 'futureParent', schema: 'dbo', name: 'P' } }, folder: 'tables', label: 'dbo.X' } as unknown as ObjectSearchHit
    expect(hitProperties(future)).toEqual([{ label: 'Type', value: 'Object' }, { label: 'Database', value: 'Sales' }, { label: 'Schema', value: 'dbo' }, { label: 'Object', value: 'P' }])
    expect(hitKindSpec('futureKind')).toMatchObject({ title: 'Object', icon: 'file' })
    expect(hitKindSpec('toString')).toMatchObject({ title: 'Object' })
    expect(hitKindSpec('table')).toMatchObject({ title: 'Table', icon: 'table' })
  })
})

describe('Search Objects details definition colouring', () => {
  it('colours at most 3,000 lines or 1,000,000 characters of a definition that is never cut, never splitting a surrogate pair', () => {
    expect(colouredEnd('SELECT 1')).toBe(8)
    expect(colouredEnd('a\n'.repeat(5000))).toBe(6000)
    expect(colouredEnd('x'.repeat(3_000_000))).toBe(1_000_000)
    expect(colouredEnd('x'.repeat(999_999) + '\u{1F600}' + 'y'.repeat(10))).toBe(999_999)
    expect(colouredEnd(('x'.repeat(1000) + '\n').repeat(3000))).toBe(1_000_000)
  })
  it('shows at most 1,000,000 characters of a longer definition, never splitting a surrogate pair', () => {
    expect(shownChars).toBe(1_000_000)
    expect(shownText('SELECT 1')).toBe('SELECT 1')
    expect(shownText('x'.repeat(3_000_000))).toHaveLength(1_000_000)
    expect(shownText('x'.repeat(999_999) + '\u{1F600}')).toHaveLength(999_999)
  })
})

describe('Agent and SSISDB search details', () => {
  it('fetches Agent job step details and populates the step command as definition, cancelling cleanly on switch', async () => {
    const { api, connections, searches, scriptingOptions, timers, fakeTimers, newId, settle } = (() => {
      const base = setup()
      const describeObject = vi.fn(async (_params: { requestId: string }) => ok({
        agentJobDocument: {
          login: 'sa', sysadmin: true, platform: 'windows' as const, categories: [], alertsEditable: true, mail: { checked: false, sysadmin: true },
          job: { jobId: 'j1', name: 'Nightly', enabled: true, description: 'ETL job', category: 'ETL', owner: 'sa', emailLevel: 0 as const, emailOperator: '', pageLevel: 0 as const, pageOperator: '', netSendLevel: 0 as const, netSendOperator: '', eventLogLevel: 0 as const, deleteLevel: 0 as const, created: '2026-01-01T00:00:00', modified: '2026-01-02T00:00:00', version: 1, startStepId: 1 },
          steps: [{ id: 2, name: 'Run Billing', subsystem: 'TSQL', databaseName: 'Sales', command: 'EXEC dbo.usp_Bill;', onSuccessAction: 1, onFailAction: 2 }]
        }
      }))
      const cancelObjectActions = vi.fn(async () => ok({ cancelled: 1 }))
      const describeSsis = vi.fn(async (_params: { requestId: string }) => ok({
        model: {
          view: 'package' as const, id: 1, folder: 'Finance', project: 'BillingETL', name: 'Load.dtsx', formatVersion: 8, version: '1.0', entryPoint: true, validationStatus: 'N', truncated: false,
          parameters: [{ name: 'SecretKey', dataType: 'String', required: true, sensitive: true, valueType: 'V' as const, valueSet: true, value: 'SHOULD_NEVER_DISPLAY' }]
        }, elapsedMs: 1
      }))
      const packageRunsSsis = vi.fn(async (_params: { requestId: string }) => ok({ model: { folder: 'Finance', project: 'BillingETL', package: 'Load.dtsx', runs: [{ id: 101, status: 7, errors: 0, warnings: 1 }], truncated: false, now: '2026-01-01T00:00:00Z' }, elapsedMs: 1 }))
      const cancelSsis = vi.fn(async () => ok({ cancelled: 1 }))
      const fullApi = { ...base.api, describeObject, cancelObjectActions, describeSsis, packageRunsSsis, cancelSsis }
      let live = [{ id: connectionId }]
      const conn = { getSnapshot: () => live, subscribe: () => () => {} }
      const searchStore = { getSnapshot: () => ({ documents: { tab: {} } }), subscribe: () => () => {} }
      const optStore = { getSnapshot: () => ({ options: {} as ScriptingOptions }), subscribe: () => () => {} }
      let t: (() => void) | undefined
      const ft = { setTimeout: (cb: () => void) => { t = cb; return 1 }, clearTimeout: () => { t = undefined } }
      let seq = 0
      return { api: fullApi, connections: conn, searches: searchStore, scriptingOptions: optStore, timers: () => t, fakeTimers: ft, newId: () => `req-${++seq}`, settle: () => { const cb = t; t = undefined; cb?.() } }
    })()
    const peek = new PeekService({ api: api as never, connections, scriptingOptions, newId })
    const service = new SearchDetailsService({ api: api as never, peek, connections, searches, scriptingOptions, timers: fakeTimers, newId })

    const stepHit: ObjectSearchHit = { object: { kind: 'agentJobStep', schema: 'Nightly', name: 'Run Billing' }, folder: 'agentJobs', label: 'Nightly.Run Billing', subtype: 'TSQL' }
    service.show('tab', connectionId, stepHit)
    settle()
    await flush()
    expect(api.describeObject).toHaveBeenCalledWith(expect.objectContaining({ dialog: 'agentJob', target: { kind: 'agentJob', name: 'Nightly' } }))
    const stepDetails = service.getSnapshot().documents.tab!
    expect(stepDetails.definition).toEqual({ status: 'ready', value: { text: 'EXEC dbo.usp_Bill;' } })
    expect(stepDetails.agentJob?.status).toBe('ready')
    if (stepDetails.agentJob?.status === 'ready') {
      expect(agentJobStepFacts(stepDetails.agentJob.value, 'Run Billing')).toEqual(expect.arrayContaining([
        expect.objectContaining({ label: 'Step', value: '#2' }),
        expect.objectContaining({ label: 'Database', value: 'Sales' })
      ]))
    }

    const pkgHit: ObjectSearchHit = { object: { kind: 'ssisPackage', ssisFolder: 'Finance', ssisProject: 'BillingETL', name: 'Load.dtsx' }, folder: 'ssisPackages', label: 'Finance.BillingETL.Load.dtsx', subtype: 'entryPoint' }
    service.show('tab', connectionId, pkgHit)
    settle()
    await flush()
    expect(api.describeSsis).toHaveBeenCalledWith(expect.objectContaining({ view: 'package', target: pkgHit.object }))
    expect(api.packageRunsSsis).toHaveBeenCalledWith(expect.objectContaining({ folder: 'Finance', project: 'BillingETL', package: 'Load.dtsx' }))
    const pkgDetails = service.getSnapshot().documents.tab!
    expect(pkgDetails.ssis?.status).toBe('ready')
    expect(pkgDetails.ssisRuns?.status).toBe('ready')
    // Sensitive parameters and variables are ALWAYS masked even if a value were somehow passed, and validation status is human-readable.
    if (pkgDetails.ssis?.status === 'ready' && pkgDetails.ssis.value.view === 'package') {
      const table = ssisParametersTable(pkgDetails.ssis.value.parameters)
      expect(table.rows[0]?.[3]).toBe(sensitiveMask)
      expect(JSON.stringify(table)).not.toContain('SHOULD_NEVER_DISPLAY')
      expect(ssisModelFacts(pkgDetails.ssis.value, pkgHit)).toEqual(expect.arrayContaining([
        expect.objectContaining({ label: 'Validation', value: 'Not validated' })
      ]))
    }

    // Disabled Agent jobs, alerts, operators and proxies remain scriptable (status 'disabled' is not a catalog subtype).
    for (const kind of ['agentJob', 'agentAlert', 'agentOperator', 'agentProxy'] as const) {
      expect(scriptable({ object: { kind, name: 'DisabledItem' }, folder: 'agentJobs', label: 'DisabledItem', subtype: 'disabled' }), kind).toBe(true)
    }

    // Operator details filter jobs to those notifying the selected operator only.
    const opDetails = agentOperatorDetails({
      login: 'sa', sysadmin: true, platform: 'windows', mail: { checked: true, sysadmin: true }, alerts: [], notifications: [],
      operator: { id: 1, name: 'DBA Team', enabled: true, email: 'dba@example.test', pager: '', netSend: '', pagerDays: 0, weekday: { start: 0, end: 0 }, saturday: { start: 0, end: 0 }, sunday: { start: 0, end: 0 }, lastEmail: '2026-11-25T18:14:01' },
      jobs: [
        { id: 'j1', name: 'Nightly', email: 'DBA Team', page: 'dba team', netSend: '' },
        { id: 'j2', name: 'OtherJob', email: 'On Call', page: '', netSend: '' }
      ]
    })
    expect(opDetails.jobsTable?.rows).toEqual([['Nightly', 'E-mail, Pager']])
    // The operator's own tab calls it the same.
    expect(opDetails.facts.at(-1)).toMatchObject({ label: 'Last e-mail', value: '2026-11-25 18:14' })

    // Numeric table columns carry kind: 'number' and SSIS references format validation status.
    expect(agentJobStepsTable({ login: 'sa', sysadmin: true, platform: 'windows', categories: [], alertsEditable: true, mail: { checked: false, sysadmin: true }, steps: [] }).columns[0]).toEqual({ name: '#', kind: 'number' })
    expect(ssisRunsTable({ folder: 'F', project: 'P', package: 'Pkg.dtsx', runs: [], truncated: false, now: '2026-01-01T00:00:00Z' }).columns.filter(c => c.kind === 'number').map(c => c.name)).toEqual(['Execution', 'Errors', 'Warnings'])
    expect(ssisReferencesTable({ view: 'project', id: 1, folder: 'Finance', name: 'Loads', formatVersion: 1, deployedBy: 'sa', deployed: '2026-01-01T00:00:00Z', created: '2026-01-01T00:00:00Z', versionLsn: 1, validationStatus: 'N', packages: [], parameters: [], references: [{ id: 1, type: 'R', environment: 'Test', validationStatus: 'N' }], environments: [], bindings: [], bindingVariables: [], truncated: false }).rows[0]?.[3]).toBe('Not validated')

    // Switching away while describeObject / describeSsis + packageRunsSsis are in flight actually cancels them.
    let resolveAgent: ((v: ApiResult<unknown>) => void) | undefined
    let resolveSsis: ((v: ApiResult<unknown>) => void) | undefined
    let resolveRuns: ((v: ApiResult<unknown>) => void) | undefined
    api.describeObject.mockImplementationOnce(() => new Promise(r => { resolveAgent = r }) as never)
    const jobHit: ObjectSearchHit = { object: { kind: 'agentJob', name: 'InFlightJob' }, folder: 'agentJobs', label: 'InFlightJob' }
    service.show('tab', connectionId, jobHit)
    settle()
    const inFlightActionReq = (api.describeObject.mock.calls.at(-1)?.[0] as unknown as { requestId: string } | undefined)?.requestId
    api.describeSsis.mockImplementationOnce(() => new Promise(r => { resolveSsis = r }) as never)
    api.packageRunsSsis.mockImplementationOnce(() => new Promise(r => { resolveRuns = r }) as never)
    const pkgHit2: ObjectSearchHit = { object: { kind: 'ssisPackage', ssisFolder: 'Finance', ssisProject: 'BillingETL', name: 'Other.dtsx' }, folder: 'ssisPackages', label: 'Finance.BillingETL.Other.dtsx' }
    service.show('tab', connectionId, pkgHit2)
    expect(api.cancelObjectActions).toHaveBeenCalledWith([inFlightActionReq])
    settle()
    const inFlightSsisReq = (api.describeSsis.mock.calls.at(-1)?.[0] as unknown as { requestId: string } | undefined)?.requestId
    const inFlightRunsReq = (api.packageRunsSsis.mock.calls.at(-1)?.[0] as unknown as { requestId: string } | undefined)?.requestId
    service.show('tab', connectionId, undefined)
    expect(api.cancelSsis).toHaveBeenCalledWith([inFlightSsisReq, inFlightRunsReq])
    resolveAgent?.(ok({}))
    resolveSsis?.(ok({}))
    resolveRuns?.(ok({}))
    service.dispose()
    const envModel = { view: 'environment' as const, id: 1, folder: 'Finance', name: 'Prod', createdBy: 'sa', created: '2026-01-01T00:00:00Z', truncated: false,
      variables: [{ name: 'Token', type: 'String', sensitive: true, value: 'TOP_SECRET' }, { name: 'Server', type: 'String', sensitive: false, value: 'sql-prod' }] }
    const varTable = ssisVariablesTable(envModel)
    expect(varTable.rows[0]?.[3]).toBe(sensitiveMask)
    expect(varTable.rows[1]?.[3]).toBe('sql-prod')
    expect(JSON.stringify(varTable)).not.toContain('TOP_SECRET')
    const varHit: ObjectSearchHit = { object: { kind: 'ssisEnvironmentVariable', ssisFolder: 'Finance', schema: 'Prod', name: 'Token' }, folder: 'ssisEnvironments', label: 'Finance.Prod.Token', subtype: 'sensitive' }
    expect(ssisModelFacts(envModel, varHit)).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'Value', value: sensitiveMask })]))
    expect(timers()).toBeUndefined()
    service.dispose()
  })
})
