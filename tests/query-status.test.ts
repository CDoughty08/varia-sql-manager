import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { defaultSettings } from '../src/shared/settings/catalog'
import { connectionAccent } from '../src/shared/theme/connection-colors'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import { checkingRun, multiTargetSummaryText, queryStatusModel, serverText, versionLabel, type QueryStatusInput } from '../src/renderer/src/results/query-status'
import { statusLeads } from '../src/renderer/src/results/status'
import { iconSpec } from '../src/shared/icons'
import QueryStatusBar, { deriveMultiStatus, markSqueezed } from '../src/renderer/src/QueryStatusBar'
import EditorStatus, { sqlStatusChip } from '../src/renderer/src/EditorStatus'
import { classifyQuerySourceHealth, extractBigQueryQuerySources, summarizeBigQueryWaves } from '../src/renderer/src/languages/IntelliSensePopover'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { QueryTab } from '../src/renderer/src/documents'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { stylesheetRules } from './fixtures/css-rules'
import { workbenchFixture } from './fixtures/workbench'

const settings = defaultSettings
const connection = { server: 'sql01', serverVersion: '16.00.4135', productVersion: '16.0.4135.4' }
const input = (patch: Partial<QueryStatusInput> = {}): QueryStatusInput => ({ connection, database: 'AppData', running: false, now: 10_000, settings, formatTime: time => `at ${time}`, ...patch })
const run = (status: NonNullable<QueryStatusInput['run']>['status'], patch: Partial<NonNullable<QueryStatusInput['run']>> = {}) => ({ status, startedAt: 1000, rowsRead: 1234, ...patch })
const texts = (model: ReturnType<typeof queryStatusModel>) => model.segments.map(segment => `${segment.label}: ${segment.text}`)

describe('the query status bar', () => {
  it('shows SSMS\'s segments in its order: server (version), login (SPID), database, elapsed time and rows', () => {
    const model = queryStatusModel(input({ session: { login: 'CONTOSO\\ana', spid: 57 }, run: run('completed', { summary: { status: 'completed', elapsedMs: 3_725_000 } }) }))
    expect(model).toMatchObject({ tone: 'ready', icon: 'pass', text: 'Query executed successfully.', place: 'sql01 (16.0) | CONTOSO\\ana (57) | AppData' })
    expect(texts(model)).toEqual(['Server: sql01 (16.0)', 'Login: CONTOSO\\ana (57)', 'Database: AppData', 'Elapsed Time: 01:02:05', 'Rows: 1,234 rows'])
  })
  it('shows a connected query\'s login before its first run, which adds only the SPID, in room kept for it', () => {
    const own = { ...connection, login: 'CONTOSO\\ana' }, login = (patch: Partial<QueryStatusInput>) => queryStatusModel(input({ connection: own, variant: 'segment', ...patch })).segments.find(segment => segment.key === 'login')
    expect(login({})).toEqual({ key: 'login', label: 'Login', text: 'CONTOSO\\ana', room: ' (000)' })
    expect(login({ session: { login: 'CONTOSO\\ana', spid: 57 } })).toEqual({ key: 'login', label: 'Login', text: 'CONTOSO\\ana (57)', room: '0' })
    expect([login({ session: { spid: 157 } })?.room, login({ session: { spid: 1157 } })?.room]).toEqual(['', ''])
    expect(login({ session: { spid: 57 } })?.text).toBe('CONTOSO\\ana (57)')
    expect([login({ connection: { ...own, lost: true } }), login({ connection: { ...own, disconnected: true } }), login({ connection })]).toEqual([undefined, undefined, undefined])
    // BigQuery has no SPID to keep room for, and the query window status bar ends at its right edge, after the time and rows.
    expect(login({ connection: { ...own, providerId: 'bigquery' } })).not.toHaveProperty('room')
    expect(login({ variant: 'bar' })).not.toHaveProperty('room')
    // The room is no part of the login, and gives way before any fact does.
    const value = (name: string, property: string) => stylesheetRules().find(({ selector }) => selector === name)?.declarations.find(declaration => declaration.property === property)?.value
    expect(value('.status-spid-room::before', 'content')).toBe("attr(data-room) '·'")
    for (const fact of ['.query-status-server', '.query-status-login']) expect(Number(value('.status-spid-room', 'flex-shrink')), fact).toBeGreaterThan(100 * Number(value(fact, 'flex-shrink')))
  })
  it('says what the query is doing, in SSMS\'s words, with its colours', () => {
    const lead = (patch: Partial<QueryStatusInput>) => { const model = queryStatusModel(input(patch)); return [model.tone, model.icon, model.text] }
    expect(lead({})).toEqual(['ready', 'plug', 'Connected.'])
    expect(lead({ connection: undefined })).toEqual(['disconnected', 'debug-disconnect', 'Disconnected.'])
    expect(lead({ running: true, run: run('running') })).toEqual(['executing', 'loading', 'Executing query…'])
    expect(lead({ running: true, canceling: true, run: run('running') })).toEqual(['executing', 'loading', 'Canceling query…'])
    expect(lead({ running: true, canceling: true, run: run('running'), multiMode: 'same', multiTargets: [{ provider: 'sqlserver', connected: true, enabled: true, phase: 'running' }] })).toEqual(['executing', 'loading', 'Canceling query…'])
    expect(lead({ run: run('completedWithErrors') })).toEqual(['ready', 'warning', 'Query completed with errors.'])
    expect(lead({ run: run('failed') })).toEqual(['error', 'error', 'Query failed.'])
    expect(lead({ run: run('cancelled') })).toEqual(['error', 'debug-stop', 'Query was canceled.'])
    expect(lead({ run: run('timedOut') })).toEqual(['error', 'watch', 'Query timed out.'])
    // The backend stopped mid-run, and Close Results keeps the sentence of how the run ended.
    expect(lead({ run: run('lost') })).toEqual(['error', 'error', 'Query failed.'])
    expect(lead({ run: run('closed', { summary: { status: 'cancelled', elapsedMs: 5 } }) })).toEqual(['error', 'debug-stop', 'Query was canceled.'])
    expect(lead({ run: run('closed') })).toEqual(['ready', 'pass', 'Query executed successfully.'])
    // A run the backend lost, or main failed without a summary, keeps that after Close Results, never "successfully".
    expect(lead({ run: run('closed', { closedFrom: 'lost' }) })).toEqual(['error', 'error', 'Query failed.'])
    expect(lead({ run: run('closed', { closedFrom: 'failed' }) })).toEqual(['error', 'error', 'Query failed.'])
    expect(lead({ connection: { ...connection, lost: true }, run: run('completed') })).toEqual(['error', 'debug-disconnect', 'Connection lost.'])
    // The sentences are the output pane's.
    expect(statusLeads.completed).toBe('Query executed successfully.')
  })
  it('shows only the connection\'s facts in the window\'s status bar: the results head says how the run went, its time and rows', () => {
    const segment = (patch: Partial<QueryStatusInput>) => { const model = queryStatusModel(input({ variant: 'segment', session: { login: 'sa', spid: 52 }, ...patch })); return [model.tone, model.icon, model.text, ...texts(model)] }
    const facts = ['Server: sql01 (16.0)', 'Login: sa (52)', 'Database: AppData']
    expect(segment({})).toEqual(['ready', 'plug', 'Connected.', ...facts])
    expect(segment({ running: true, run: run('running'), now: 63_500 })).toEqual(['ready', 'plug', 'Connected.', ...facts])
    for (const status of ['completed', 'completedWithErrors', 'failed', 'cancelled', 'timedOut', 'lost', 'closed'] as const) expect(segment({ run: run(status) }), status).toEqual(['ready', 'plug', 'Connected.', ...facts])
    expect(segment({ connection: { ...connection, lost: true }, run: run('failed') })).toEqual(['error', 'debug-disconnect', 'Connection lost.', 'Server: sql01', 'Database: AppData'])
    expect(segment({ connection: { ...connection, displayName: 'Reporting', disconnected: true } })).toEqual(['disconnected', 'debug-disconnect', 'Disconnected.', 'Server: Reporting', 'Database: AppData'])
    expect(segment({ connection: undefined })).toEqual(['disconnected', 'debug-disconnect', 'Disconnected.'])
    // Its time and row settings are the classic bar's; the segment ignores them.
    expect(segment({ settings: { ...settings, 'textEditor.statusBar.executionTime': 'end', 'textEditor.statusBar.showRowCount': true }, run: run('completed') })).toEqual(['ready', 'plug', 'Connected.', ...facts])
  })
  it('counts the rows the servers\' statements changed when they returned none', () => {
    const target = { provider: 'sqlserver' as const, connected: true, enabled: true, label: 'sql01' }
    const rows = (patch: object) => queryStatusModel(input({ multiMode: 'same', multiTargets: [target, target], multiStatus: 'completed', settings: { ...settings, 'textEditor.statusBar.showRowCount': true }, run: { ...run('completed'), ...patch } })).segments.find(item => item.key === 'rows')?.text
    const multi = { targets: [{ rowsAffected: 10 }, { rowsAffected: 35 }, { rowsAffected: -1 }] }
    expect(rows({ rowsRead: 0, multi })).toBe('45 rows affected')
    expect(rows({ rowsRead: 7, multi })).toBe('7 rows')
    expect(rows({ rowsRead: 0, multi: { targets: [] } })).toBe('0 rows')
  })
  it('calls the servers of a running query Running, never Ready, and leaves the other states alone', () => {
    const target = { provider: 'sqlserver' as const, connected: true, enabled: true }
    const servers = (patch: Partial<QueryStatusInput>) => queryStatusModel(input({ multiMode: 'same', multiTargets: [target, { ...target, environment: 'Production' }], variant: 'segment', ...patch }))
    expect(servers({ running: true, run: run('running') }).text).toBe('2 SQL Servers (1 PROD) · Running')
    expect(servers({ running: true, run: run('running') }).segments[0].text).toBe('2 SQL Servers (1 PROD) · Running')
    expect([servers({}).text, servers({ run: run('completed') }).text]).toEqual(Array(2).fill('2 SQL Servers (1 PROD) · Ready'))
    expect(servers({ running: true, canceling: true, run: run('running') }).text).toBe('2 SQL Servers (1 PROD) · Canceling…')
    expect(servers({ running: true, canceling: true, run: run('running') }).segments[0].text).toBe('2 SQL Servers (1 PROD) · Canceling…')
    expect(multiTargetSummaryText('same', [target, { ...target, connected: false }], true).label).toBe('2 SQL Servers · 1 of 2 connected')
  })
  it('names the prompt a run waits at in place of running, on one server or many', () => {
    const waiting = 'Waiting for safety confirmation'
    const bar = queryStatusModel(input({ waiting, run: run('completed') }))
    expect([bar.tone, bar.icon, bar.text]).toEqual(['ready', 'warning', 'Waiting for safety confirmation.'])
    const multi = queryStatusModel(input({ waiting, multiMode: 'same', multiTargets: [{ provider: 'sqlserver', connected: true, enabled: true }], multiStatus: 'completed' }))
    expect([multi.tone, multi.icon, multi.text]).toEqual(['ready', 'warning', 'Waiting for safety confirmation.'])
    const checking = queryStatusModel(input({ waiting: checkingRun, run: run('completed') }))
    expect([checking.tone, checking.icon, checking.text]).toEqual(['ready', 'loading', 'Checking the query…'])
    // The window's own status bar keeps to the connection's facts.
    expect(queryStatusModel(input({ waiting, variant: 'segment' })).text).toBe('Connected.')
  })
  it('counts elapsed time while a query runs, and shows the run\'s own time after', () => {
    // A run without a summary took until it ended, not until now.
    expect(texts(queryStatusModel(input({ run: run('closed', { closedFrom: 'lost', endedAt: 4500 }), now: 999_000 })))).toContain('Elapsed Time: 00:00:03')
    expect(texts(queryStatusModel(input({ running: true, run: run('running', { rowsRead: 1 }), now: 63_500 })))).toEqual(['Server: sql01 (16.0)', 'Database: AppData', 'Elapsed Time: 00:01:02', 'Rows: 1 row'])
    expect(texts(queryStatusModel(input({ run: run('failed', { rowsRead: 0, summary: { status: 'failed', elapsedMs: 900 } }) })))).toContain('Elapsed Time: 00:00:00')
    // Before the first run, as in SSMS.
    expect(texts(queryStatusModel(input()))).toEqual(['Server: sql01 (16.0)', 'Database: AppData', 'Elapsed Time: 00:00:00', 'Rows: 0 rows'])
    // Without a connection or a run there is nothing to time.
    expect(queryStatusModel(input({ connection: undefined })).segments).toEqual([])
  })
  it('follows Tools › Options › Text Editor › Editor Tab and Status Bar', () => {
    const off = { ...settings, 'textEditor.statusBar.showServer': false, 'textEditor.statusBar.showLogin': false, 'textEditor.statusBar.showDatabase': false, 'textEditor.statusBar.showRowCount': false, 'textEditor.statusBar.executionTime': 'none' } as const
    const session = { login: 'sa', spid: 52 }
    expect(queryStatusModel(input({ settings: off, session })).segments).toEqual([])
    // The tooltip keeps the whole place whatever the bar shows.
    expect(queryStatusModel(input({ settings: off, session })).place).toBe('sql01 (16.0) | sa (52) | AppData')
    for (const [key, label] of [['textEditor.statusBar.showServer', 'Server'], ['textEditor.statusBar.showLogin', 'Login'], ['textEditor.statusBar.showDatabase', 'Database'], ['textEditor.statusBar.showRowCount', 'Rows']] as const) {
      expect(queryStatusModel(input({ settings: { ...off, [key]: true }, session })).segments.map(segment => segment.label), key).toEqual([label])
    }
    // End: the time of day the last run ended; a running query still counts up.
    const end = { ...off, 'textEditor.statusBar.executionTime': 'end' } as const
    expect(texts(queryStatusModel(input({ settings: end, run: run('completed', { summary: { status: 'completed', elapsedMs: 2500 } }) })))).toEqual(['End Time: at 3500'])
    expect(texts(queryStatusModel(input({ settings: end, running: true, run: run('running'), now: 4000 })))).toEqual(['Elapsed Time: 00:00:03'])
    const completedAt = '2026-12-05T00:30:20.000-05:00'
    const finished = run('completed', { summary: { status: 'completed', elapsedMs: 2500, completedAt } })
    expect(texts(queryStatusModel(input({ settings: end, run: finished })))).toEqual(['End Time: 00:30:20'])
    expect(texts(queryStatusModel(input({ settings: end, run: finished, multiMode: 'same', multiStatus: 'completed',
      multiTargets: [{ provider: 'sqlserver', connected: true, enabled: true }] })))).toEqual(['End Time: 00:30:20'])
    const parsed = run('completed', { parseOnly: true, parseSummary: { elapsedMs: 5, completedAt } })
    expect(texts(queryStatusModel(input({ settings: end, run: parsed })))).toEqual(['End Time: 00:30:20'])
    const lost = run('lost', { startedAt: new Date(2026, 11, 5, 15, 0, 0).getTime(), endedAt: new Date(2026, 11, 5, 15, 0, 7).getTime() })
    expect(texts(queryStatusModel(input({ settings: end, formatTime: undefined, run: lost })))).toEqual(['End Time: 15:00:07'])
  })
  it('names the server as SSMS does, and a lost connection as lost', () => {
    expect(versionLabel({ productVersion: '16.0.4135.4' })).toBe('16.0')
    expect(versionLabel({ serverVersion: '15.00.2000' })).toBe('15.0')
    expect(versionLabel({ productVersion: 'unknown', serverVersion: '13.00.5026' })).toBe('13.0')
    expect(versionLabel({})).toBe('')
    expect(serverText({ server: 'sql01', displayName: 'Production', productVersion: '17.0.1000.7' })).toBe('Production (17.0)')
    expect(serverText({ server: 'sql01' })).toBe('sql01')
    expect(serverText({ server: 'sql01', productVersion: '17.0.1000.7', lost: true })).toBe('sql01 (connection lost)')
    // Beside a sentence about the run, only the server's segment says that its connection has gone; the tooltip always does.
    const gone = { ...connection, disconnected: true }, ended = queryStatusModel(input({ connection: gone, run: run('completed') }))
    expect([ended.text, texts(ended)[0]]).toEqual(['Query executed successfully.', 'Server: sql01 Disconnected'])
    const idle = queryStatusModel(input({ connection: gone }))
    expect([idle.text, texts(idle)[0], idle.place]).toEqual(['Disconnected.', 'Server: sql01', 'sql01 Disconnected | AppData'])
    // A lost connection has no session to show.
    expect(queryStatusModel(input({ connection: { ...connection, lost: true }, session: { login: 'sa', spid: 52 } })).segments.map(segment => segment.key)).toEqual(['server', 'database'])
  })
  it('uses codicons of the icon registry', () => {
    // The spinner spins with codicon-modifier-spin, which only the codicon font's glyphs take.
    for (const icon of ['plug', 'debug-disconnect', 'loading', 'pass', 'warning', 'error', 'debug-stop', 'watch', 'lock']) expect(iconSpec(icon)?.source, icon).toBe('codicon')
  })
})

describe('the query status facts\' environment tag', () => {
  const cleanups: (() => void)[] = []
  afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })
  /** The facts for a query on a Production connection, as the window's status bar segment and as the query window bar. */
  function render(variant: 'segment' | 'bar') {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const theme = { subscribe: () => () => {}, getSnapshot: () => 0, accent: (color?: string) => color }
    const workbench = { ...fixture, theme } as unknown as Workbench
    const tab: QueryTab = fixture.documents.create('SQLQuery1.sql', 'SELECT 1', 'master', 'c1')
    const connection: LiveConnection = { id: 'c1', server: 'sql01', database: 'master', serverVersion: '16.00.4135', generation: 1, options: { server: 'sql01', database: 'master', authentication: 'windows', trustServerCertificate: false, environment: 'Production' } }
    return renderToStaticMarkup(createElement(WorkbenchProvider, { workbench, children: createElement(QueryStatusBar, { tab, connection, variant }) }))
  }
  it('leads the server in the query window bar, and is left out of the window\'s status bar segment, which shows it after the backend\'s state', () => {
    expect(render('bar')).toContain('query-status-environment')
    expect(render('bar')).toContain('PROD')
    expect(render('segment')).not.toContain('query-status-environment')
    expect(render('segment')).not.toContain('PROD')
  })

  it('keeps an empty row for a document that is no query, and with none open, so the editor area stays where it is', () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const theme = { subscribe: () => () => {}, getSnapshot: () => 0, accent: (color?: string) => color }
    const workbench = { ...fixture, theme } as unknown as Workbench
    const query: QueryTab = fixture.documents.create('SQLQuery1.sql', 'SELECT 1', 'master', 'c1')
    const bar = (tab: QueryTab) => renderToStaticMarkup(createElement(WorkbenchProvider, { workbench, children: createElement(QueryStatusBar, { tab, variant: 'bar' }) }))
    expect(bar(query)).toContain('role="status"')
    for (const tab of [{ ...query, kind: 'activityMonitor' }, { ...query, id: '' }] as QueryTab[]) expect(bar(tab)).toBe('<div class="query-status-bar" data-location="bottom"></div>')
    // Its height is the filled bar's, and does not come from what is in it.
    expect(stylesheetRules().find(({ selector }) => selector === '.query-status-bar')?.declarations).toEqual(expect.arrayContaining([
      expect.objectContaining({ property: 'height', value: 'var(--varia-status)' }), expect.objectContaining({ property: 'flex-shrink', value: '0' })]))
  })

  it('says that the run waits at its prompt, without the running color, until the run is sent', () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const theme = { subscribe: () => () => {}, getSnapshot: () => 0, accent: (color?: string) => color }
    const tab: QueryTab = fixture.documents.create('SQLQuery1.sql', 'DELETE dbo.Orders', 'master', 'c1')
    const connection: LiveConnection = { id: 'c1', server: 'sql01', database: 'master', serverVersion: '16.00.4135', generation: 1, options: { server: 'sql01', database: 'master', authentication: 'windows', trustServerCertificate: false } }
    const running = (gated: boolean) => ({ [tab.id]: { running: { queryId: 'run-1', connectionId: 'c1', startedAt: 1, ...gated ? { gated } : {} } } }) as never
    const snapshot = vi.spyOn(fixture.queries, 'getSnapshot').mockReturnValue(running(true))
    vi.spyOn(fixture.queries, 'isRunning').mockReturnValue(true)
    const stop = new AbortController()
    void fixture.safetyPrompts.ask({ tabId: tab.id, sql: 'DELETE dbo.Orders', serverName: 'sql01', environment: 'Production', statements: [] } as never, stop.signal)
    const show = () => renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: { ...fixture, theme } as unknown as Workbench, children: createElement(QueryStatusBar, { tab, connection, variant: 'bar' }) }))
    const waiting = show()
    expect(waiting).toContain('Waiting for safety confirmation.')
    expect(waiting).not.toContain('data-tone="executing"')
    // The same prompt beside a run that was sent leaves it executing.
    snapshot.mockReturnValue(running(false))
    const sent = show()
    expect(sent).not.toContain('Waiting for')
    expect(sent).toContain('data-tone="executing"')
    stop.abort()
    // The checks before a prompt, or with none to ask, are not the run either.
    snapshot.mockReturnValue(running(true))
    const checking = show()
    expect(checking).toContain('Checking the query…')
    expect(checking).not.toContain('data-tone="executing"')
  })

  it('puts the open transaction chip after the window status bar\'s facts and before the query window bar\'s, so neither moves', () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const theme = { subscribe: () => () => {}, getSnapshot: () => 0, accent: (color?: string) => color }
    const connection: LiveConnection = { id: 'c1', server: 'sql01', database: 'master', serverVersion: '16.00.4135', generation: 1, options: { server: 'sql01', database: 'master', authentication: 'windows', trustServerCertificate: false } }
    const tab: QueryTab = fixture.documents.create('SQLQuery1.sql', 'SELECT 1', 'master', 'c1')
    const state = { [tab.id]: { transaction: { connectionId: 'c1', tranCount: 2, tranState: 'open' as const, xactState: 'committable' as const } } }
    vi.spyOn(fixture.queries, 'getSnapshot').mockReturnValue(state as never)
    vi.spyOn(fixture.connections, 'getSnapshot').mockReturnValue([connection])
    const workbench = { ...fixture, theme } as unknown as Workbench
    const order = (variant: 'segment' | 'bar') => {
      const html = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench, children: createElement(QueryStatusBar, { tab, connection, variant, compact: variant === 'segment' }) }))
      return [html.indexOf('query-status-server'), html.indexOf('query-txn-status-chip')]
    }
    const [server, chip] = order('segment'), [barServer, barChip] = order('bar')
    expect(chip).toBeGreaterThan(server)
    expect(barChip).toBeGreaterThan(-1)
    expect(barChip).toBeLessThan(barServer)
    // Outside the facts, which give way to it, it is never cut off by a long server name.
    expect(readFileSync('src/renderer/src/styles.css', 'utf8')).toMatch(/^\.query-status \.query-status-segments \{ flex-shrink: 1000000; margin-left: 0; overflow: hidden; \}$/m)
  })

  it('collapses the redundant plug icon and Connected label when compact is enabled for a ready connection, while keeping non-ready states prominent', () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const theme = { subscribe: () => () => {}, getSnapshot: () => 0, accent: (color?: string) => color }
    const workbench = { ...fixture, theme } as unknown as Workbench
    const tab: QueryTab = fixture.documents.create('SQLQuery1.sql', 'SELECT 1', 'master', 'c1')
    const live: LiveConnection = { id: 'c1', server: 'sql01', database: 'master', serverVersion: '16.00.4135', generation: 1, options: { server: 'sql01', database: 'master', authentication: 'windows', trustServerCertificate: false } }
    const renderStatus = (connection: LiveConnection | undefined, variant: 'segment' | 'bar', compact: boolean) =>
      renderToStaticMarkup(createElement(WorkbenchProvider, { workbench, children: createElement(QueryStatusBar, { tab, connection, variant, compact }) }))

    const compactReady = renderStatus(live, 'segment', true)
    expect(compactReady).toContain('data-compact="true"')
    expect(compactReady).toContain('query-status-state visually-hidden')
    expect(compactReady).toContain('Connected.')
    expect(compactReady).not.toContain('data-icon="plug"')
    expect(compactReady).toContain('sql01 (16.0)')

    // Non-ready backend (compact=false) keeps the full state visible alongside the backend's non-ready status.
    const nonReadyBackend = renderStatus(live, 'segment', false)
    expect(nonReadyBackend).not.toContain('data-compact="true"')
    expect(nonReadyBackend).not.toContain('query-status-state visually-hidden')
    expect(nonReadyBackend).toContain('data-icon="plug"')

    // Disconnected / lost connections always stay prominent even when compact=true.
    const disconnected = renderStatus(undefined, 'segment', true)
    expect(disconnected).not.toContain('data-compact="true"')
    expect(disconnected).not.toContain('query-status-state visually-hidden')
    expect(disconnected).toContain('Disconnected.')
    expect(disconnected).toContain('data-icon="debug-disconnect"')
    // A state shown in words can be cut short, so the tooltip has it too.
    expect(disconnected).toContain('title="Disconnected.')
    expect(compactReady).not.toContain('title="Connected.')

    // Classic SSMS bar ignores compact.
    const classic = renderStatus(live, 'bar', true)
    expect(classic).not.toContain('data-compact="true"')
    expect(classic).toContain('data-icon="plug"')
  })

  it('derives multi-server status without stale success after refuseReadOnly, backend loss, cancel, timeout, or IPC error', () => {
    const staleCompleted = { queryId: 'q1', mode: 'cross' as const, status: 'completed' as const, elapsedMs: 10, targets: [] }
    // Running always clears settled outcome.
    expect(deriveMultiStatus(true, { status: 'failed' }, { multiSummary: staleCompleted })).toBeUndefined()
    // After refuseReadOnly (run.status='failed', no run.multiSummary), never shows stale completed summary.
    expect(deriveMultiStatus(false, { status: 'failed' }, { multiSummary: staleCompleted })).toBe('failed')
    // Backend lost mid-run overrides any stale summary.
    expect(deriveMultiStatus(false, { status: 'lost' }, { multiSummary: staleCompleted })).toBe('failed')
    // Cancelled / timedOut runs without multiSummary map cleanly instead of falling back to stale summary.
    expect(deriveMultiStatus(false, { status: 'cancelled' }, { multiSummary: staleCompleted })).toBe('cancelled')
    expect(deriveMultiStatus(false, { status: 'timedOut' }, { multiSummary: staleCompleted })).toBe('timedOut')
    // Authoritative run.multiSummary (e.g. rolledBack / commitInDoubt) is preserved when run.status is 'failed'.
    expect(deriveMultiStatus(false, { status: 'failed', multiSummary: { ...staleCompleted, status: 'rolledBack' } }, { multiSummary: staleCompleted })).toBe('rolledBack')
    expect(deriveMultiStatus(false, { status: 'failed', multiSummary: { ...staleCompleted, status: 'commitInDoubt' } }, undefined)).toBe('commitInDoubt')
    // IPC error without multiSummary reports failed.
    expect(deriveMultiStatus(false, undefined, { error: 'IPC failed' })).toBe('failed')
  })

  it('matches multi-target live phases strictly by connectionId before falling back to label', () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const theme = { subscribe: () => () => {}, getSnapshot: () => 0, accent: (color?: string) => color }
    fixture.connections.add(
      { id: 'c1', server: 'sql01', displayName: 'SharedName', database: 'master', serverVersion: '16.0', generation: 1 },
      { server: 'sql01', displayName: 'SharedName', database: 'master', authentication: 'windows', trustServerCertificate: false }
    )
    fixture.connections.add(
      { id: 'c2', server: 'sql02', displayName: 'SharedName', database: 'master', serverVersion: '16.0', generation: 1 },
      { server: 'sql02', displayName: 'SharedName', database: 'master', authentication: 'windows', trustServerCertificate: false }
    )
    const tab = fixture.documents.openMultiQuery({
      mode: 'same',
      targets: [
        { connectionId: 'c1', provider: 'sqlserver', database: 'master', enabled: true },
        { connectionId: 'c2', provider: 'sqlserver', database: 'master', enabled: true }
      ]
    })
    // Only c2 is in multiTargets as succeeded; c1 has a connectionId so it must NOT borrow c2's phase by matching label 'SharedName'.
    const queries = new SnapshotStore({
      [tab.id]: {
        running: { queryId: 'q1', connectionId: 'c2', startedAt: 100 },
        multiTargets: [{ targetKey: 't2', connectionId: 'c2', label: 'SharedName', provider: 'sqlserver', database: 'master', phase: 'succeeded' }]
      }
    })
    const workbench = { ...fixture, queries, theme } as unknown as Workbench
    const html = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench, children: createElement(QueryStatusBar, { tab, variant: 'bar' }) }))
    // Only 1 target (c2) has a live phase, not 2!
    expect(html).toContain('Executing on 1 target (1/1 settled)')
  })

  it('R2 Finding 6: emits explicit engine-missing text on Cross-Engine tabs when all enabled targets are connected on only one engine', () => {
    const missingBq = multiTargetSummaryText('cross', [
      { provider: 'sqlserver', connected: true, enabled: true },
      { provider: 'sqlserver', connected: true, enabled: true }
    ])
    expect(missingBq.ready).toBe(false)
    expect(missingBq.label).toBe('2 SQL Servers + 0 BigQuery · Select a BigQuery project')

    const missingSql = multiTargetSummaryText('cross', [
      { provider: 'bigquery', connected: true, enabled: true }
    ])
    expect(missingSql.ready).toBe(false)
    expect(missingSql.label).toBe('0 SQL Servers + 1 BigQuery · Select a SQL Server')

    const model = queryStatusModel({
      database: '',
      running: false,
      multiMode: 'cross',
      multiTargets: [
        { provider: 'sqlserver', connected: true, enabled: true },
        { provider: 'sqlserver', connected: true, enabled: true }
      ],
      now: 1000,
      settings: {
        'textEditor.statusBar.executionTime': 'elapsed',
        'textEditor.statusBar.showServer': true,
        'textEditor.statusBar.showLogin': true,
        'textEditor.statusBar.showDatabase': true,
        'textEditor.statusBar.showRowCount': true
      }
    })
    expect(model.tone).toBe('disconnected')
    expect(model.text).toBe('2 SQL Servers + 0 BigQuery · Select a BigQuery project')
    expect(model.text).not.toContain('2 of 2 connected')
  })

  it('R3 Finding 7: deduplicates identical multi.label in variant="bar" when idle while keeping the Targets segment during execution or settled outcomes', () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const theme = { subscribe: () => () => {}, getSnapshot: () => 0, accent: (color?: string) => color }
    fixture.connections.add(
      { id: 'c1', server: 'sql01', displayName: 'SQL One', database: 'master', serverVersion: '16.0', generation: 1 },
      { server: 'sql01', displayName: 'SQL One', database: 'master', authentication: 'windows', trustServerCertificate: false }
    )
    fixture.connections.add(
      { id: 'c2', server: 'sql02', displayName: 'SQL Two', database: 'master', serverVersion: '16.0', generation: 1 },
      { server: 'sql02', displayName: 'SQL Two', database: 'master', authentication: 'windows', trustServerCertificate: false }
    )
    const tab = fixture.documents.openMultiQuery({
      mode: 'same',
      targets: [
        { connectionId: 'c1', provider: 'sqlserver', database: 'master', enabled: true },
        { connectionId: 'c2', provider: 'sqlserver', database: 'master', enabled: true }
      ]
    })

    // Idle bar: model.text already shows "2 SQL Servers · Ready" -> omit duplicate query-status-server segment.
    const idleWorkbench = { ...fixture, theme } as unknown as Workbench
    const idleHtml = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: idleWorkbench, children: createElement(QueryStatusBar, { tab, variant: 'bar' }) }))
    const idleVisibleText = idleHtml.replace(/<[^>]+>/g, '')
    expect(idleVisibleText.split('2 SQL Servers · Ready').length - 1).toBe(1)
    expect(idleHtml).not.toContain('query-status-server')

    // Settled outcome bar: model.text differs ("Query executed successfully.") -> keep query-status-server segment.
    const queries = new SnapshotStore({
      [tab.id]: { multiSummary: { queryId: 'q1', mode: 'same' as const, status: 'completed' as const, elapsedMs: 12, targets: [] } }
    })
    const settledWorkbench = { ...fixture, queries, theme } as unknown as Workbench
    const settledHtml = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: settledWorkbench, children: createElement(QueryStatusBar, { tab, variant: 'bar' }) }))
    expect(settledHtml).toContain('Query executed successfully.')
    expect(settledHtml).toContain('query-status-server')
    expect(settledHtml).toContain('2 SQL Servers · Ready')
  })

  it('R4 Finding 1: paints QueryStatusBar edge using real connectionAccent for Production (red) and Cross-Engine (purple) fallback presets', () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const activeTheme = resolveBuiltin('dark')
    const theme = { subscribe: () => () => {}, getSnapshot: () => ({ active: activeTheme }), accent: (color?: string) => connectionAccent(color, activeTheme) }
    fixture.connections.add(
      { id: 'c-prod', server: 'sql-prod', database: 'master', serverVersion: '16.0', generation: 1 },
      { server: 'sql-prod', database: 'master', authentication: 'windows', trustServerCertificate: false, environment: 'Production' }
    )
    fixture.connections.add(
      { id: 'c-dev', server: 'sql-dev', database: 'master', serverVersion: '16.0', generation: 1 },
      { server: 'sql-dev', database: 'master', authentication: 'windows', trustServerCertificate: false, environment: 'Development' }
    )
    fixture.connections.add(
      { id: 'bq-dev', providerId: 'bigquery', server: 'bq-dev', database: 'ds', serverVersion: '', generation: 1 },
      { provider: 'bigquery', projectId: 'bq-dev', defaultDataset: 'ds', environment: 'Development' } as never
    )

    const workbench = { ...fixture, theme } as unknown as Workbench
    const prodTab = fixture.documents.openMultiQuery({
      mode: 'same',
      targets: [
        { connectionId: 'c-prod', provider: 'sqlserver', database: 'master', enabled: true },
        { connectionId: 'c-dev', provider: 'sqlserver', database: 'master', enabled: true }
      ]
    })
    const prodHtml = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench, children: createElement(QueryStatusBar, { tab: prodTab, variant: 'bar' }) }))
    expect(prodHtml).toContain('data-connection-accent="" style="--status-accent:var(--varia-connection-red)"')

    const crossTab = fixture.documents.openMultiQuery({
      mode: 'cross',
      targets: [
        { connectionId: 'c-dev', provider: 'sqlserver', database: 'master', enabled: true },
        { connectionId: 'bq-dev', provider: 'bigquery', database: 'ds', enabled: true }
      ]
    })
    const crossHtml = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench, children: createElement(QueryStatusBar, { tab: crossTab, variant: 'bar' }) }))
    expect(crossHtml).toContain('data-connection-accent="" style="--status-accent:var(--varia-connection-purple)"')
  })
})

describe('grouped calm status bar and condensed SQL status chip', () => {
  const cleanups: (() => void)[] = []
  afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

  it('condenses IntelliSense off and SQL analysis paused into one chip while surfacing issues and full tooltip detail', () => {
    expect(sqlStatusChip(undefined, undefined)).toBeUndefined()
    const paused = sqlStatusChip(
      { label: 'IntelliSense off', detail: 'Language service is not configured.' },
      { label: 'SQL analysis paused', detail: 'Reconnect to restore analysis.' }
    )!
    expect(paused).toMatchObject({ label: 'SQL: Paused', icon: 'code', tone: 'muted' })
    expect(paused.detail).toContain('IntelliSense off: Language service is not configured.')
    expect(paused.detail).toContain('SQL analysis paused: Reconnect to restore analysis.')

    const errors = sqlStatusChip(
      { label: 'IntelliSense', detail: 'Active' },
      { label: 'SQL: 1 error, 1 warning', detail: 'Alt+F8 goes to the next issue.' }
    )!
    expect(errors).toMatchObject({ label: 'SQL: 1 error, 1 warning', icon: 'error', tone: 'error' })

    const unavailable = sqlStatusChip(
      { label: 'IntelliSense unavailable', detail: 'Provider crashed.' },
      { label: 'SQL analysis unavailable', detail: 'Provider crashed.' }
    )!
    expect(unavailable).toMatchObject({ label: 'SQL: Unavailable', icon: 'warning', tone: 'warning' })

    const refreshing = sqlStatusChip(
      { label: 'IntelliSense refreshing', detail: 'Refreshing' },
      undefined
    )!
    expect(refreshing).toMatchObject({ label: 'SQL: Refreshing', icon: 'sync', tone: 'normal' })
  })

  it('renders EditorStatus as calm groups with one clickable SQL chip and intact aria-live status regions', () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const tab = fixture.documents.create('Query1.sql', 'SELECT 1', 'master', 'c1')
    const workbench = {
      ...fixture,
      editorStatus: new SnapshotStore({ line: 9, column: 28, character: 28, eol: 'crlf' as const }),
      inputMode: new SnapshotStore({ mode: 'insert' as const, available: true }),
      sqlLanguage: Object.assign(new SnapshotStore({}), { availability: () => ({ label: 'IntelliSense off', detail: 'Disabled.' }) }),
      sqlDiagnostics: Object.assign(new SnapshotStore({}), { status: () => ({ label: 'SQL analysis paused', detail: 'Paused.' }) }),
      bigQueryCost: Object.assign(new SnapshotStore(new Map()), { status: () => undefined }),
      indexCompletion: Object.assign(new SnapshotStore({}), { availability: () => undefined })
    } as unknown as Workbench
    expect(tab.id).toBeTruthy()
    const html = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench, children: createElement(EditorStatus) }))
    expect(html).toContain('editor-status-caret')
    expect(html).toContain('data-reserve="OVR"')
    const multiple = { ...workbench, editorStatus: new SnapshotStore({ line: 9, column: 28, character: 28, eol: 'crlf', cursors: 4 }) } as unknown as Workbench
    const cursors = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: multiple, children: createElement(EditorStatus) }))
    expect(cursors).toContain('<span>4 cursors</span>')
    expect(cursors).toContain('aria-label="4 cursors. Line 9, column 28, character 28. Go to Line')
    expect(cursors).toContain('class="editor-status-coordinates" aria-hidden="true"')
    expect(html).toContain('editor-status-file')
    expect(html).toContain('editor-status-sql')
    expect(html).toContain('aria-haspopup="dialog"')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('SQL: Paused')
    expect(html).toContain('aria-live="polite"')
    expect(html).toContain('aria-label="SQL IntelliSense"')
    expect(html).toContain('aria-label="SQL query issues"')
    // The group ends at the right, so the chip, whose words change, comes first and moves nothing after it. Nor does typing
    // move the chip: the caret's place has room for three digits each.
    const order = ['editor-status-sql', 'editor-status-caret', 'editor-status-file'].map(part => html.indexOf(part))
    expect(order).toEqual([...order].sort((a, b) => a - b))
    for (const [text, room] of [['Ln 9', 'Ln 999'], ['Col 28', 'Col 999'], ['Ch 28', 'Ch 999']]) expect(html).toContain(`<span class="reserved-label"><span>${text}</span><span aria-hidden="true" data-reserve="${room}"></span></span>`)
  })

  it('extracts BigQuery query sources, summarizes PR #738 3-wave tiers, and classifies source health', () => {
    const sql = [
      'SELECT o.id, s.sid, w.word',
      'FROM sales.orders o',
      'JOIN `org-marketing.web.sessions` s ON o.sid = s.sid',
      'LEFT JOIN `bigquery-public-data.samples.shakespeare` w ON TRUE;',
      `SELECT * FROM \`analytics-prod.sales.${'x'.repeat(1025)}\`;`,
      'SELECT * FROM `analytics-prod.region-us`.INFORMATION_SCHEMA.TABLES;'
    ].join('\n')
    const sources = extractBigQueryQuerySources(sql, 'analytics-prod', 'sales')
    expect(sources.map(s => s.path)).toEqual([
      'analytics-prod.sales.orders',
      'org-marketing.web.sessions',
      'bigquery-public-data.samples.shakespeare'
    ])

    const unbuiltWaves = summarizeBigQueryWaves('analytics-prod', undefined, ['dw-shared'])
    expect(unbuiltWaves.state).toBe('none')
    expect(unbuiltWaves.billing).toEqual({ project: 'analytics-prod', state: 'none' })
    expect(unbuiltWaves.starred).toEqual({ count: 1, full: 0, namesOnly: 0 })
    expect(unbuiltWaves.discovered).toEqual({ count: 0, full: 0, namesOnly: 0 })

    const buildingWaves = summarizeBigQueryWaves(
      'analytics-prod',
      { connectionId: 'bq-1', requestId: 'req-1', phase: 'names', done: 1, total: 3, objects: 10 },
      ['dw-shared']
    )
    expect(buildingWaves.state).toBe('building')
    expect(buildingWaves.starred).toEqual({ count: 1, full: 0, namesOnly: 0 })

    const waves = summarizeBigQueryWaves(
      'analytics-prod',
      {
        connectionId: 'bq-1',
        done: 504,
        total: 504,
        objects: 12_400,
        status: {
          state: 'ready',
          databases: 90,
          indexed: 90,
          objects: 12_400,
          modules: 120,
          cut: 0,
          skipped: [],
          definitions: true,
          provider: 'bigquery',
          projects: 504,
          namesOnly: ['org-marketing', 'org-raw-09']
        }
      },
      ['dw-shared', 'bigquery-public-data', 'analytics-prod']
    )
    expect(waves.billing).toEqual({ project: 'analytics-prod', state: 'full' })
    expect(waves.starred).toEqual({ count: 2, full: 2, namesOnly: 0 })
    expect(waves.discovered).toEqual({ count: 501, full: 499, namesOnly: 2 })

    expect(classifyQuerySourceHealth({ state: 'ready', path: ['p', 'd', 't'], items: [], truncated: false, object: { name: 't', kind: 'bqTable', detailed: true } }, false)).toBe('indexed')
    expect(classifyQuerySourceHealth({ state: 'partial', path: ['p', 'd', 't'], items: [], truncated: false, object: { name: 't', kind: 'bqTable', detailed: false } }, true)).toBe('namesOnly')
    expect(classifyQuerySourceHealth({ state: 'loading', path: ['p', 'd', 't'], items: [], truncated: false }, false)).toBe('loading')
    expect(classifyQuerySourceHealth({ state: 'loading', path: ['p', 'd', 't'], items: [], truncated: false, object: { name: 't', kind: 'bqTable', detailed: false } }, true)).toBe('loading')
    expect(classifyQuerySourceHealth({ state: 'building', path: ['p', 'd', 't'], items: [], truncated: false }, false)).toBe('building')
    expect(classifyQuerySourceHealth({ state: 'absent', path: ['p', 'd', 't'], items: [], truncated: false }, false)).toBe('notIndexed')
  })

  it('replaces vertical pipe separators with calm dividers in the window status bar and clamps popover positioning', () => {
    const rules = stylesheetRules()
    expect(rules.some(rule => rule.selector === '.editor-status > * + *::before')).toBe(false)
    const querySeg = rules.find(rule => rule.selector === '.query-status .query-status-segment ~ .query-status-segment::before')
    expect(querySeg?.declarations.find(d => d.property === 'content')?.value).toBe("'·'")
    const groupDivider = rules.find(rule => rule.selector === '.editor-status-group + .editor-status-group::before')
    expect(groupDivider?.declarations.find(d => d.property === 'border-left')?.value).toBe('1px solid var(--varia-statusBar-separatorForeground)')
    const popover = rules.find(rule => rule.selector === '.intellisense-popover')
    expect(popover?.declarations.find(d => d.property === 'inset')?.value).toBe('auto clamp(8px, anchor(right), max(8px, calc(100vw - 432px))) anchor(top) auto')
    expect(popover?.declarations.find(d => d.property === 'width')?.value).toBe('min(424px, calc(100vw - 16px))')
  })

  it('draws a connection color over the bars, so their contents stay where a plain bar has them', () => {
    const rules = stylesheetRules().filter(rule => /^\.(?:query-)?status-bar\[data-connection-accent\]/.test(rule.selector))
    const on = (selector: string) => Object.fromEntries(rules.filter(rule => rule.selector === selector).flatMap(rule => rule.declarations.map(d => [d.property, d.value])))
    // The bar itself changes only its line's color: a border of another width would move what is in it.
    expect(on('.status-bar[data-connection-accent]')).toEqual({ 'border-top-color': 'var(--status-accent)' })
    expect(on('.query-status-bar[data-connection-accent]')).toEqual({})
    for (const [bar, width] of [['.status-bar', '1px'], ['.query-status-bar', '3px']]) {
      expect(on(`${bar}[data-connection-accent]::after`), bar).toMatchObject({ position: 'absolute', 'border-top': `${width} solid var(--status-accent)`, 'pointer-events': 'none' })
    }
  })

  it('marks a fact too narrow for any of its name, so that no lone separator shows, but not a short name shown whole', () => {
    const fact = (key: string, clientWidth: number, scrollWidth: number) => {
      const marks = new Set<string>()
      return { classList: { contains: (name: string) => name === `query-status-${key}` }, clientWidth, scrollWidth, toggleAttribute: (name: string, on: boolean) => { if (on) marks.add(name); else marks.delete(name) }, marks }
    }
    // The style of the separator a fact draws before itself: none, the status bar's dot or the query bar's line.
    let margin: number | undefined
    vi.stubGlobal('getComputedStyle', (element: { classList: { contains(name: string): boolean } }) => margin && !element.classList.contains('query-status-server') ? { content: '"|"', marginLeft: `${margin}px`, marginRight: `${margin}px` } : { content: 'none' })
    onTestFinished(() => { vi.unstubAllGlobals() })
    margin = 6
    const facts = [fact('server', 0, 70), fact('login', 30, 57), fact('database', 20, 20), fact('server', 40, 70), fact('login', 48, 90)]
    markSqueezed(facts as unknown as HTMLElement[])
    expect(facts.map(({ marks }) => [...marks])).toEqual([['data-squeezed'], ['data-squeezed'], [], [], []])
    facts[0]!.clientWidth = 70
    markSqueezed(facts as unknown as HTMLElement[])
    expect([...facts[0]!.marks]).toEqual([])
    // The query's own bar has wider separators, so its facts need more room to show a letter.
    margin = 10
    const wide = [fact('server', 30, 70), fact('login', 44, 90), fact('database', 50, 90)]
    markSqueezed(wide as unknown as HTMLElement[])
    expect(wide.map(({ marks }) => [...marks])).toEqual([[], ['data-squeezed'], []])
    const own = stylesheetRules().find(rule => rule.selector.startsWith('.query-status-bar [data-squeezed],'))
    expect(own?.selector).toContain('.query-status-bar .query-status-segment:not(.query-status-segment:not([data-squeezed]) ~ *)::before')
    expect(own?.declarations).toEqual([{ property: 'opacity', value: '0' }])
    const hidden = stylesheetRules().find(rule => rule.selector.startsWith('.query-status [data-squeezed],'))
    expect(hidden?.selector).toContain('.query-status-server[data-squeezed] + .query-status-segment::before')
    // Clear, not gone: nothing beside it moves, and screen readers still have it.
    expect(hidden?.declarations).toEqual([{ property: 'opacity', value: '0' }])
  })

  it('leaves the same room on both sides of every separator in the status bar', () => {
    const rules = stylesheetRules().filter(rule => !rule.at.length)
    const value = (selector: string, property: string) => rules.filter(rule => rule.selector.split(', ').includes(selector)).flatMap(rule => rule.declarations).filter(d => d.property === property).at(-1)?.value
    const step = 'var(--varia-space-1)', wide = 'var(--varia-space-2)'
    // A button's inner space reaches into the gap of its group, so its text stands where plain text would.
    expect(value('.editor-status-action', 'padding')).toBe(`0 ${step}`)
    expect(value('.editor-status-mode', 'margin-right')).toBe(`calc(-1 * ${step})`)
    for (const button of ['.editor-status-size-warning', '.editor-status-sql']) expect(value(button, 'margin'), button).toBe(`0 calc(-1 * ${step})`)
    // The first one, and a warning alone, stay inside their segment, whose margin is as much shorter.
    const declared = (selector: string) => rules.find(rule => rule.selector === selector)?.declarations
    expect(declared('.editor-status-group:first-child .editor-status-size-warning, .editor-status-group:first-child .editor-status-sql')).toEqual([{ property: 'margin-left', value: '0' }])
    expect(declared('.status-bar > .editor-status:has(> .editor-status-group:first-child :is(.editor-status-size-warning, .editor-status-sql))')).toEqual([{ property: 'margin-left', value: step }])
    expect(declared('.editor-status-group:last-child .editor-status-size-warning')).toEqual([{ property: 'margin-right', value: '0' }])
    expect(declared('.status-bar:not(.query-popout-footer) > .editor-status:has(> .editor-status-group:last-child .editor-status-size-warning)')).toEqual([{ property: 'margin-right', value: step }])
    // Short of room, the chip's words end in an ellipsis before anything after them is cut.
    expect([value('.editor-status-group', 'flex-shrink'), value('.editor-status-sql-group', 'flex-shrink'), value('.editor-status-sql > [data-icon] + span', 'text-overflow')]).toEqual(['0', '1', 'ellipsis'])
    // Before memory and the Agent items: the neighbor's own space and the item's margin; after: the same two again.
    expect([value('.memory-status', 'margin-left'), value('.memory-status::before', 'margin-right')]).toEqual([wide, wide])
    for (const button of ['.memory-indicator', '.discard-status-button', '.update-status > button', '.agent-job-status button', '.agent-stopped-status button']) {
      expect(value(button, 'border'), button).toBe('0')
      expect(value(button, 'padding'), button).toBe(`0 ${wide}`)
    }
    for (const item of ['.agent-job-status', '.agent-stopped-status']) expect([value(item, 'margin-left'), value(item, 'gap'), value(`${item}::before`, 'margin-right')], item).toEqual([wide, step, step])
  })

  it('keeps the server\'s name beside the dot in a narrow window, ahead of the login, line endings and encoding', () => {
    const rules = stylesheetRules()
    const value = (selector: string, property: string) => rules.find(rule => rule.selector === selector)?.declarations.find(d => d.property === property)?.value
    const shrink = (selector: string) => Number(value(selector, 'flex-shrink'))
    // One order in every bar: no window weighs the names its own way.
    expect(rules.filter(rule => /\.query-status-(server|login|database)$/.test(rule.selector) && rule.declarations.some(d => d.property === 'flex-shrink')).map(rule => rule.selector)).toEqual(['.query-status-server', '.query-status-login', '.query-status-database'])
    // A name that lost the fraction of a pixel to the one before it would end in an ellipsis with room to spare.
    expect(shrink('.query-status-server')).toBeGreaterThanOrEqual(1e6 * shrink('.query-status-login'))
    expect(shrink('.query-status-login')).toBeGreaterThanOrEqual(1e6 * shrink('.query-status-database'))
    // The server stops at a start of its name, or at the whole of a shorter one.
    expect(value('.query-status-server', 'min-width')).toBe('calc-size(max-content, min(size, 10em, 10cqi))')
    // Where the login is left out, that start would only take the database's room.
    const without = (rule: (typeof rules)[number], end: string) => `${rule.at.join()} ${rule.selector.slice(0, rule.selector.indexOf(end)).split(', ').at(-1)}`
    const hidden = rules.filter(rule => / \.query-status-server \+ \.query-status-login(,|$)/.test(rule.selector) && rule.declarations.some(d => d.property === 'display' && d.value === 'none')).map(rule => without(rule, ' .query-status-server'))
    const lifted = rules.filter(rule => rule.selector.endsWith(' .query-status-server') && rule.declarations.some(d => d.property === 'min-width' && d.value === '0')).map(rule => without(rule, ' .query-status-server'))
    expect(hidden).toHaveLength(4)
    expect(lifted).toEqual(hidden)
    // It can then lose its whole name, and the database's separator would stand alone after the dot.
    const alone = ' .query-status-server[data-squeezed] ~ .query-status-database::before'
    expect(rules.filter(rule => rule.selector.endsWith(alone) && rule.declarations.some(d => d.property === 'opacity' && d.value === '0')).map(rule => without(rule, alone))).toEqual(hidden)
    // The run's state gives way after them, with an ellipsis.
    expect(shrink('.query-status .query-status-segments')).toBeGreaterThan(100 * shrink('.query-status .query-status-state'))
    expect(value('.query-status .query-status-state', 'min-width')).toBe('0')
    expect(value('.query-status .query-status-text', 'text-overflow')).toBe('ellipsis')
    // The idle live region gives up its padding first, then the rest of its margin.
    expect(rules.find(rule => rule.at.includes('@media (max-width: 560px)') && rule.selector.endsWith('> .status-scripting:empty'))?.declarations).toEqual([{ property: 'margin', value: '0 4px' }, { property: 'padding', value: '0' }])
    expect(rules.find(rule => rule.at.includes('@media (max-width: 460px)') && rule.selector.endsWith('> .status-scripting:empty'))?.declarations).toEqual([{ property: 'margin', value: '0' }, { property: 'padding', value: '0' }])
    // The footer spreads its parts out; the connection stays at the dot.
    expect(value('.status-bar.query-popout-footer > .query-status', 'margin-right')).toBe('auto')
    const narrow = rules.filter(rule => rule.at.some(at => at.startsWith('@media (max-width')) && rule.selector.includes('.query-popout-footer .editor-status-file'))
    expect(narrow.flatMap(rule => rule.declarations.map(d => `${d.property}: ${d.value}`))).toContain('display: none')
  })

  it('folds today\'s BigQuery spend to its icon in every narrow bar, before the dataset loses its room', () => {
    const folds = stylesheetRules().filter(rule => rule.selector.endsWith('.bigquery-spend-label') && rule.declarations.some(d => d.property === 'display' && d.value === 'none'))
    expect(folds.map(rule => `${rule.at.join()} ${rule.selector}`)).toEqual([
      '@media (max-width: 940px) .status-bar .bigquery-spend-label',
      '@container (max-width: 620px) .query-status-bar .bigquery-spend-label'
    ])
    // The icon still takes room, and a BigQuery query's words in the SQL chip are long: those go next, then the position.
    const beside = stylesheetRules().filter(rule => rule.at.length && rule.selector.includes('.bigquery-spend-chip') && rule.declarations.some(d => d.property === 'display' && d.value === 'none'))
    expect(beside.map(rule => `${rule.at.join()} ${rule.selector}`)).toEqual([
      '@media (max-width: 860px) .status-bar:has(.bigquery-spend-chip) .editor-status-character, .status-bar:has(.bigquery-spend-chip) .editor-status-sql > [data-icon] + span',
      '@media (max-width: 520px) .status-bar:not(.query-popout-footer):has(.query-txn-status-chip, .bigquery-spend-chip, > .status-environment) .editor-status-position',
      // With INS gone too, the group's separator would stand alone.
      '@media (max-width: 520px) .status-bar:not(.query-popout-footer):has(.query-txn-status-chip, .bigquery-spend-chip, > .status-environment) .editor-status-caret:not(:has(> .editor-status-mode[aria-pressed="true"]))'
    ])
  })
})
