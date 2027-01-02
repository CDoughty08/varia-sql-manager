import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DatabaseInfo } from '../src/shared/contracts'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import QueryBar from '../src/renderer/src/QueryBar'
import { DocumentConnection, DocumentHeader } from '../src/renderer/src/kit/DocumentFrame'
import StandardToolbar from '../src/renderer/src/ShellToolbar'
import { formatElapsed, lostHint, planButtonState, queryContextModel, toolbarMove, toolbarRescue, toolbarReturn, toolbarStop, type QueryContextInput } from '../src/renderer/src/query-context'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import { densities, densityUse } from '../src/shared/theme/metrics'
import { connectionAccent, connectionColorNames } from '../src/shared/theme/connection-colors'
import { contrast, hexColor } from '../src/shared/theme/color'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import { compare, computed, selectorAlternatives, specificity } from './fixtures/css-cascade'
import { stylesheetRules } from './fixtures/css-rules'
import { documentUri } from '../src/renderer/src/services/documents'
import { EditorStatusService } from '../src/renderer/src/services/editor-status'
import type { BackendStatus } from '../src/shared/contracts'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'
import { connectionTargetOptions } from '../src/shared/connection-targets'
import { ConnectionTargetService } from '../src/renderer/src/services/connection-targets'
import { TargetService } from '../src/renderer/src/services/targets'
import { sessionCommandArgs } from '../src/renderer/src/BigQuerySessionChip'

// Server rendering reads a store through getServerSnapshot, which the services leave to their client snapshot.
vi.mock('react', async original => {
  const react = await original<typeof import('react')>()
  return { ...react, useSyncExternalStore: <T>(subscribe: (listener: () => void) => () => void, snapshot: () => T, server?: () => T) => react.useSyncExternalStore(subscribe, snapshot, server ?? snapshot) }
})

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

const live = (id: string, fields: Partial<LiveConnection> = {}): LiveConnection => ({ ...connectionInfo(id), options: connectionOptions, ...fields })
const databases = (...names: string[]): DatabaseInfo[] => names.map(name => ({ name, isSystem: name === 'master', isSnapshot: false }))
const input = (fields: Partial<QueryContextInput> = {}): QueryContextInput =>
  ({ connectionId: 'a', database: 'AppData', connections: [live('a'), live('b')], databases: databases('master', 'AppData'), query: true, running: false, busy: false, ...fields })

describe('query context lists', () => {
  it('distinguishes SQL logins, then their databases, on the current query and the other choices', () => {
    const sql = (id: string, login: string, database: string) => live(id, { server: 'db.example', login, database })
    const model = queryContextModel(input({ connections: [sql('a', 'reader', 'Sales'), sql('b', 'writer', 'Sales'), sql('c', 'reader', 'Ops')] }))
    const labels = ['db.example (reader, Sales)', 'db.example (writer)', 'db.example (reader, Ops)']
    expect(model.servers.slice(1).map(server => server.label)).toEqual(labels)
    expect(model.servers.slice(1).map(server => server.shortLabel)).toEqual(labels)
    expect(model.serverName).toBe(labels[0])
    expect(model.serverValue).toBe('a')
  })
  it('keeps alias collisions distinct without letting a login reorder its label', () => {
    const pair = ['reader\u202e', 'writer'].map((login, index) => live(index ? 'b' : 'a', { server: 'sql-01', displayName: 'Finance', login }))
    const model = queryContextModel(input({ connections: pair }))
    expect(model.servers[1]).toMatchObject({ shortLabel: 'Finance (reader⟨U+202E⟩)', label: 'Finance (sql-01) (reader⟨U+202E⟩)' })
    expect(model.servers[2]).toMatchObject({ shortLabel: 'Finance (writer)', label: 'Finance (sql-01) (writer)' })
  })
  it('matches SQL hosts across case differences and aliases by their visible spelling', () => {
    const sameHost = (first?: string, second?: string) => queryContextModel(input({ connections: [
      live('a', { server: 'sql-01', login: 'reader', displayName: first }), live('b', { server: 'SQL-01', login: 'writer', displayName: second })
    ] })).servers.slice(1).map(server => server.shortLabel)
    expect(sameHost()).toEqual(['sql-01 (reader)', 'SQL-01 (writer)'])
    expect(sameHost('Finance\u202e', 'Finance⟨U+202E⟩')).toEqual(['Finance⟨U+202E⟩ (reader)', 'Finance⟨U+202E⟩ (writer)'])
  })
  it('distinguishes BigQuery limits, locations and impersonated accounts without exposing credential paths', () => {
    const bq = (id: string, maximumBytesBilled?: number, location = 'US', impersonateServiceAccount?: string) => live(id, {
      server: 'analytics', providerId: 'bigquery', login: 'user@example.com',
      options: { provider: 'bigquery', project: 'analytics', authentication: 'gcloud', maximumBytesBilled, location, impersonateServiceAccount, keyFile: 'private.json' }
    })
    const capped = bq('a', 2 ** 30)
    const choices = (...connections: LiveConnection[]) => queryContextModel(input({ connections }))
    const cap = choices(capped, bq('b'))
    expect(cap.servers[1].shortLabel).toContain('1 GiB')
    expect(cap.servers[2].label).toContain('Options')
    expect(choices(capped).serverName).toContain('Maximum Bytes Billed: 1 GiB')
    expect(choices(capped).servers[1].shortLabel).toBe('analytics')
    expect(choices(capped, bq('b', 2 ** 30, 'EU')).servers[2].label).toContain('EU')
    const account = choices(capped, bq('b', 2 ** 30, 'US', 'reader@example.com'))
    expect(account.servers[2].label).toContain('reader@example.com')
    expect(JSON.stringify(account.servers)).not.toContain('private.json')
  })
  it('keeps the disconnecting query server as a disabled value and excludes other disconnecting choices', () => {
    const closing = (id: string) => live(id, { lifecycle: { state: 'disconnecting', attemptId: crypto.randomUUID(), handle: { id, generation: 1 } } })
    const cached = databases('AppData', 'LongerDatabaseName')
    const before = queryContextModel(input({ connections: [live('a'), live('c')], databases: cached }))
    const model = queryContextModel(input({ connections: [closing('a'), closing('b'), live('c')], databases: cached }))
    expect(model.live).toBe(false)
    expect(model.databaseDisabled).toBe(true)
    // Keep the choices until the server reports that it has disconnected.
    expect(model.serverName).toBe(before.serverName)
    expect(model.databases).toEqual(before.databases)
    expect(model.servers.map(server => [server.id, server.disabled])).toEqual([['', false], ['a', true], ['c', false]])
    const after = queryContextModel(input({ connections: [live('a', { lost: true }), live('c')], databases: cached }))
    expect(after.serverName).toBe('a.example Disconnected')
    expect(after.databases).toEqual(['AppData'])
  })
  it('list Disconnected and every live server, and the databases of the query\'s own one', () => {
    const model = queryContextModel(input({ connections: [live('a', { displayName: 'Orders' }), live('b')] }))
    expect(model.servers).toEqual([
      { id: '', label: 'Disconnected', shortLabel: 'Disconnected', disabled: false },
      { id: 'a', label: 'Orders (a.example)', shortLabel: 'Orders', disabled: false },
      { id: 'b', label: 'b.example', shortLabel: 'b.example', disabled: false }
    ])
    expect([model.live, model.serverDisabled, model.databaseDisabled, model.database, model.serverName]).toEqual([true, false, false, 'AppData', 'Orders (a.example)'])
    expect(model.databases).toEqual(['master', 'AppData'])
  })
  it('keep the query\'s database listed while the server\'s list lacks it', () => {
    expect(queryContextModel(input({ databases: [] })).databases).toEqual(['AppData'])
    expect(queryContextModel(input({ database: 'Dropped' })).databases).toEqual(['Dropped', 'master', 'AppData'])
  })
  it('show a lost connection only for its own query, where it cannot be chosen again', () => {
    const connections = [live('a', { lost: true }), live('b', { lost: true }), live('c')]
    const model = queryContextModel(input({ connections }))
    expect(model.servers.map(server => [server.id, server.label, server.disabled])).toEqual([['', 'Disconnected', false], ['a', 'a.example Disconnected', true], ['c', 'c.example', false]])
    // A lost query can still be moved to a live server, but lists no databases of its lost one.
    expect([model.live, model.serverDisabled, model.databaseDisabled, model.databases]).toEqual([false, false, true, ['AppData']])
  })
  it('lock both lists while the query runs or a document task is under way, and for documents that are not queries', () => {
    for (const fields of [{ running: true }, { busy: true }, { query: false }]) {
      const model = queryContextModel(input(fields))
      expect([model.serverDisabled, model.databaseDisabled], JSON.stringify(fields)).toEqual([true, true])
    }
    const disconnected = queryContextModel(input({ connectionId: undefined, database: 'master' }))
    expect([disconnected.connection, disconnected.serverDisabled, disconnected.databaseDisabled, disconnected.databases]).toEqual([undefined, false, true, ['master']])
  })
})

describe('query bar keyboard', () => {
  const controls = (...disabled: boolean[]) => disabled.map((value, index) => ({ name: index, disabled: value }))
  it('keeps one tab stop: the control used last while enabled, else the first enabled one', () => {
    const [execute, cancel, server, database] = controls(false, true, false, false)
    const all = [execute, cancel, server, database]
    expect(toolbarStop(all, undefined)).toBe(execute)
    expect(toolbarStop(all, database)).toBe(database)
    expect(toolbarStop(all, cancel)).toBe(execute)
    expect(toolbarStop(controls(true, true), undefined)).toBeUndefined()
  })
  it('moves with the arrow keys, Home and End over the enabled controls, wrapping at the ends', () => {
    const all = controls(false, true, false, false)
    expect(toolbarMove(all, all[0], 'ArrowRight')).toBe(all[2])
    expect(toolbarMove(all, all[3], 'ArrowRight')).toBe(all[0])
    expect(toolbarMove(all, all[0], 'ArrowLeft')).toBe(all[3])
    expect(toolbarMove(all, all[2], 'Home')).toBe(all[0])
    expect(toolbarMove(all, all[0], 'End')).toBe(all[3])
    expect(toolbarMove(all, all[0], 'ArrowDown')).toBeUndefined()
  })
  it('hands focus from a control that turns disabled to the nearest enabled one, the earlier when two are as near', () => {
    // Execute starts the query and turns disabled: Cancel takes focus. Cancel ends it: Execute takes focus back.
    const running = controls(true, false, true, true)
    expect(toolbarRescue(running, running[0])).toBe(running[1])
    const done = controls(false, true, false, false)
    expect(toolbarRescue(done, done[1])).toBe(done[0])
    expect(toolbarRescue(controls(true, true), controls(true)[0])).toBeUndefined()
  })
  it('waits while a document task disables every control, then gives focus back to the control that lost it', () => {
    // Choosing a server ends the query's session first: every control is disabled until that task ends.
    const all = controls(true, true, true, true)
    expect(toolbarReturn(all, all[2])).toBeUndefined()
    const done = controls(false, true, false, false)
    expect(toolbarReturn(done, done[2])).toBe(done[2])
    // Still disabled once the others are enabled again: the nearest enabled control takes it.
    const locked = controls(false, true, true, false)
    expect(toolbarReturn(locked, locked[2])).toBe(locked[3])
  })
})

describe('query bar', () => {
  function fixture() {
    const value = workbenchFixture({ platform: 'win32' })
    const registry = new ConnectionTargetService(), targets = new TargetService(value.documents, value.queries, value.connections, value.files, registry)
    cleanups.push(value.dispose)
    value.api.push(readyBackend())
    // Server rendering has no theme store: a connection colour is drawn as the theme would give it.
    const theme = { subscribe: () => () => {}, getSnapshot: () => 0, accent: (color: string | undefined) => color ? `var(--varia-connection-${color})` : undefined }
    const editorStatus = new EditorStatusService(callback => callback())
    cleanups.push(() => editorStatus.dispose())
    const workbench = { ...value, targets, theme, editorStatus } as unknown as Workbench
    const render = (element: ReactElement) => renderToStaticMarkup(createElement(WorkbenchProvider, { workbench, children: element }))
    const renderBar = (tabId: string) => render(createElement(QueryBar, { tabId }))
    return { ...value, targets, registry, render, renderBar, editorStatus }
  }
  it('shows the login belonging to the page even when a different connection is active', () => {
    const { connections, documents, render } = fixture()
    for (const login of ['reader', 'writer']) connections.add({ ...connectionInfo(login), server: 'sql-01', login }, { ...connectionOptions, server: 'sql-01', username: login })
    const doc = documents.openCustom('tableProperties', 'Properties', 'reader', 'Orders')
    documents.create('other.sql', 'SELECT 1', 'Orders', 'writer')
    const html = render(createElement(DocumentConnection, {
      documentId: doc.id, children: createElement(DocumentHeader, { id: 'properties', title: 'Orders', crumbs: [{ label: 'sql-01' }] })
    }))
    expect(html).toContain('sql-01 (reader)')
    expect(html).not.toContain('writer')
  })
  it('keeps the selected BigQuery server and the alternate option explicit about billing', () => {
    const { connections, documents, renderBar } = fixture()
    for (const id of ['capped', 'default']) connections.add({ ...connectionInfo(id), providerId: 'bigquery', server: 'billing-project' },
      { provider: 'bigquery', project: 'billing-project', authentication: 'gcloud', maximumBytesBilled: id === 'capped' ? 2 ** 30 : undefined })
    const html = renderBar(documents.create('cost.sql', 'SELECT 1', 'sales', 'capped').id)
    expect(html).toContain('title="Server: billing-project (1 GiB) · Maximum Bytes Billed: 1 GiB"')
    expect(html).toContain('title="billing-project (Use Options) · Maximum Bytes Billed: Use Options"')
  })
  it('shows a remembered disconnected target and its environment while preserving the unavailable database', () => {
    const { documents, registry, render, api } = fixture()
    const targetId = '00000000-0000-4000-8000-000000000001'
    registry.add({ id: targetId, options: connectionTargetOptions(connectionOptions), details: { displayName: 'Reporting', environment: 'Production', color: '#123456', autoReconnect: 'inherit' }, inExplorer: true, resumeWanted: true })
    const query = documents.create('restored.sql', '', 'Unavailable')
    documents.update(query.id, { targetId, attachWanted: true, lastServer: 'obsolete-server' })
    const html = render(createElement(QueryBar))
    expect(html).toContain('Production environment')
    expect(html).toContain(`<option value="remembered:${targetId}" disabled="" title="Reporting (server.example) Disconnected" selected="">Reporting Disconnected</option>`)
    expect(html).toContain('title="Server: Reporting (server.example) Disconnected"')
    expect(html).toContain('<option value="Unavailable" selected="">Unavailable</option>')
    expect(html).toContain('aria-label="Query Database" title="Database: Unavailable" disabled=""')
    expect(api.execute).not.toHaveBeenCalled()
  })
  it('formats live elapsed durations and computes unified Plan trigger states cleanly', () => {
    expect([formatElapsed(-50), formatElapsed(0), formatElapsed(1420), formatElapsed(59_940), formatElapsed(60_000), formatElapsed(124_500)])
      .toEqual(['0.0s', '0.0s', '1.4s', '59.9s', '1m 00s', '2m 04s'])
    expect(planButtonState(false, false)).toEqual({ active: false, label: 'Plan', icon: 'execution-plan' })
    expect(planButtonState(true, false)).toEqual({ active: true, label: 'Actual Plan', icon: 'execution-plan-actual' })
    expect(planButtonState(false, true)).toEqual({ active: true, label: 'Live Plan', icon: 'execution-plan-live' })
    expect(planButtonState(true, true)).toEqual({ active: true, label: 'Actual + Live', icon: 'execution-plan-live' })
  })
  it('is an ARIA toolbar with Execute, anchored scope pill, unified Plan menu and the connection pill', () => {
    const { connections, documents, render } = fixture()
    connections.add({ ...connectionInfo('prod'), color: 'red', displayName: 'Orders' }, { ...connectionOptions, color: 'red', displayName: 'Orders', environment: 'Production' })
    connections.add({ ...connectionInfo('stg'), color: 'blue', displayName: 'Staging ERP' }, { ...connectionOptions, server: 'stg.example', color: 'blue', displayName: 'Staging ERP', environment: 'Staging' })
    documents.create('a.sql', 'SELECT 1', 'AppData', 'prod')
    const html = render(createElement(QueryBar))
    // data-query-bar gives queryBarFocus, so F5, which Execute shows, runs the query from the bar too.
    expect(html).toMatch(/^<div class="query-bar" role="toolbar" aria-label="SQL Editor" data-query-bar="" data-connection-accent="" style="--query-bar-accent:var\(--varia-connection-red\)">/)
    // Idle Execute is the bar's only filled button, paired with the muted All scope pill; disabled Cancel is hidden.
    expect(html).toMatch(/<button type="button" class="ui-button query-bar-action query-run execute primary" aria-label="Execute" aria-keyshortcuts="F5" title="Execute \(F5\)"><span class="query-run-face">.*<kbd aria-hidden="true">F5<\/kbd><\/span>/)
    expect(html).toContain('<span class="query-scope" title="Execution scope: Entire query"><span class="query-scope-text">All</span></span>')
    expect(html).not.toContain('aria-label="Cancel"')
    // One unified Plan ▾ trigger replaces the three separate plan buttons on the modern QueryBar.
    expect(html).toMatch(/<button type="button" class="ui-button query-bar-action plan-menu-trigger" aria-label="Plan" aria-haspopup="menu" aria-expanded="false" title="Execution Plan Options">/)
    expect(html).not.toContain('aria-label="Include Actual Execution Plan"')
    expect(html).not.toContain('aria-label="Include Live Execution Plan"')
    expect(html).not.toContain('aria-label="Display Estimated Execution Plan"')
    const pill = html.slice(html.indexOf('<div class="query-connection"'))
    expect(pill).toMatch(/^<div class="query-connection" role="group" aria-label="Connection" data-connection-accent="" style="--query-bar-accent:var\(--varia-connection-red\)"><span class="connection-swatch" style="background:var\(--varia-connection-red\)" aria-hidden="true"><\/span>/)
    expect(pill).toContain('<span class="query-bar-environment"><span class="visually-hidden">Environment: </span><span class="environment-tag" data-place="query" data-tone="critical">')
    expect(pill).toContain('title="Orders (prod.example): Production environment"')
    // The collapsed selected option shows the friendly alias while other options and the tooltip keep the full host.
    expect(pill).toMatch(/<select id="query-server" class="ui-field" aria-label="Query Server" aria-description="Production environment" title="Server: Orders \(prod.example\)">.*<option value="prod" title="Orders \(prod.example\)" selected="">Orders<\/option><option value="stg">Staging ERP \(stg.example\)<\/option><\/select>/)
    expect(pill).toMatch(/<select id="query-database" class="ui-field" aria-label="Query Database" title="Database: AppData"><option value="AppData" selected="">AppData<\/option><\/select>/)
  })
  it('gives Execute, Run Selection and Cancel with its time the same room, whichever shows', () => {
    const { connections, documents, editorSelections, queries, render } = fixture()
    connections.add(connectionInfo('a'), connectionOptions)
    const tab = documents.create('a.sql', 'SELECT 1', 'master', 'a')
    const room = (html: string) => html.slice(html.indexOf('<span class="query-run-room"'), html.indexOf('</button>'))
    const idle = render(createElement(QueryBar))
    vi.spyOn(editorSelections, 'getSnapshot').mockReturnValue(new Map([[documentUri(tab.id), { uri: documentUri(tab.id), startLine: 1, endLine: 1 }]]))
    const selected = render(createElement(QueryBar))
    expect(selected).toContain('aria-label="Run Selection"')
    vi.spyOn(queries, 'getSnapshot').mockReturnValue({ [tab.id]: { running: { queryId: 'run-1', connectionId: 'a', startedAt: 1 } } })
    vi.spyOn(queries, 'isRunning').mockReturnValue(true)
    const running = render(createElement(QueryBar))
    expect(running).toContain('aria-label="Cancel"')
    // The unseen copies hold the widest of each face and are no part of the button's text.
    expect([...room(idle).matchAll(/data-text="([^"]+)"/g)].map(match => match[1])).toEqual(['Run Selection', 'F5', 'Cancel', '59m 59s'])
    expect(room(idle).replace(/<[^>]+>/g, '')).toBe('')
    for (const html of [selected, running]) expect(room(html)).toBe(room(idle))
    // A narrow bar drops what is marked long and shows Run, or the time alone.
    expect(selected).toContain('Run<span data-long=""> Selection</span>')
    expect(running).toContain('<span class="query-bar-label" data-long="">Cancel</span><span class="query-elapsed"')
  })
  it('says Canceling… in the same room once Cancel was pressed, and stays focusable', () => {
    const { connections, documents, queries, render } = fixture()
    connections.add(connectionInfo('a'), connectionOptions)
    const tab = documents.create('a.sql', 'SELECT 1', 'master', 'a')
    const show = (canceling?: true) => {
      vi.spyOn(queries, 'getSnapshot').mockReturnValue({ [tab.id]: { running: { queryId: 'run-1', connectionId: 'a', startedAt: 1, ...canceling ? { canceling } : {} } } })
      const html = render(createElement(QueryBar))
      return html.slice(html.indexOf('<button'), html.indexOf('</button>'))
    }
    vi.spyOn(queries, 'isRunning').mockReturnValue(true)
    const running = show(), canceling = show(true), room = (html: string) => html.slice(html.indexOf('<span class="query-run-room"'))
    expect(running).not.toContain('aria-disabled')
    expect(canceling).toContain('aria-label="Canceling…" aria-disabled="true"')
    expect(canceling).not.toMatch(/ disabled=/)
    expect(canceling).toContain('<span class="query-bar-label" data-long="">Canceling…</span></span>')
    expect(room(canceling)).toBe(room(running))
  })
  it('offers Close Connection only for a slow SQL cancellation and names the state it loses', () => {
    const { connections, documents, queries, render } = fixture()
    connections.add(connectionInfo('a'), connectionOptions)
    const tab = documents.create('a.sql', 'SELECT 1', 'master', 'a')
    vi.spyOn(queries, 'isRunning').mockReturnValue(true)
    vi.spyOn(queries, 'getSnapshot').mockReturnValue({ [tab.id]: { running: {
      queryId: 'run-1', connectionId: 'a', startedAt: 1, canceling: true,
      sqlStops: [{ type: 'query.stopping', rollingBack: true, spid: 61, closeId: crypto.randomUUID() }]
    } } })
    const html = render(createElement(QueryBar))
    const button = html.slice(html.indexOf('<button'), html.indexOf('</button>'))
    expect(button).toContain('aria-label="Close Connection"')
    expect(button).toContain('session 61')
    expect(button).toContain('open transaction, temporary tables and SET options')
    expect(button).not.toMatch(/disabled=|aria-keyshortcuts=/)
  })
  it('scopes per-tab QueryBars in split groups with unique IDs, independent connection tinting, morphing Cancel and Plan state', () => {
    const { connections, documents, queries, render } = fixture()
    connections.add({ ...connectionInfo('prod'), color: 'red', displayName: 'Production ERP' }, { ...connectionOptions, color: 'red', displayName: 'Production ERP', environment: 'Production' })
    connections.add({ ...connectionInfo('stg'), color: 'blue', displayName: 'Staging Analytics' }, { ...connectionOptions, server: 'stg.example', color: 'blue', displayName: 'Staging Analytics', environment: 'Staging' })
    const q1 = documents.create('prod.sql', 'SELECT 1', 'AppData', 'prod')
    const q2 = documents.create('stg.sql', 'SELECT 2', 'AnalyticsStg', 'stg')
    documents.update(q1.id, { includeActualPlan: true })
    documents.update(q2.id, { includeLivePlan: true })
    documents.activate(q1.id)
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(10_000)
    vi.spyOn(queries, 'getSnapshot').mockReturnValue({ [q1.id]: { running: { queryId: 'run-1', connectionId: 'prod', startedAt: 8_600 } } })
    vi.spyOn(queries, 'isRunning').mockImplementation(id => id === q1.id)
    const html1 = render(createElement(QueryBar, { tabId: q1.id }))
    const html2 = render(createElement(QueryBar, { tabId: q2.id }))
    nowSpy.mockRestore()
    expect(html1).toContain(`id="query-server-${q1.id}"`)
    expect(html1).toContain(`id="query-database-${q1.id}"`)
    expect(html2).toContain(`id="query-server-${q2.id}"`)
    expect(html2).toContain(`id="query-database-${q2.id}"`)
    expect(html1).toContain('--query-bar-accent:var(--varia-connection-red)')
    expect(html2).toContain('--query-bar-accent:var(--varia-connection-blue)')
    // Running tab 1 morphs Execute into error-tinted Cancel with live elapsed time and disables its Plan menu.
    expect(html1).not.toContain('aria-label="Execute"')
    expect(html1).toMatch(/<button type="button" class="ui-button query-bar-action query-run cancel" aria-label="Cancel" aria-keyshortcuts="Alt\+Pause" title="Cancel Executing Query \(Alt\+Pause\)">/)
    expect(html1).toContain('<span class="query-elapsed" aria-hidden="true">1.4s</span>')
    expect(html1).toMatch(/class="ui-button query-bar-action plan-menu-trigger" aria-label="Actual Plan"[^>]*data-active=""[^>]*disabled=""/)
    expect(html1).toContain('data-icon="execution-plan-actual"')
    // Idle tab 2 keeps Execute, hides Cancel, and shows its own enabled Live Plan state.
    expect(html2).not.toContain('aria-label="Cancel"')
    expect(html2).toMatch(/class="ui-button query-bar-action query-run execute primary" aria-label="Execute"/)
    expect(html2).not.toMatch(/aria-label="Execute"[^>]*disabled=""/)
    expect(html2).toMatch(/class="ui-button query-bar-action plan-menu-trigger" aria-label="Live Plan"[^>]*data-active=""/)
    expect(html2).not.toMatch(/plan-menu-trigger"[^>]*disabled=""/)
    expect(html2).toContain('data-icon="execution-plan-live"')
    expect(html1).toContain('<option value="prod" title="Production ERP (prod.example)" selected="">Production ERP</option>')
    expect(html1).toContain('<option value="stg">Staging Analytics (stg.example)</option>')
    expect(html2).toContain('<option value="stg" title="Staging Analytics (stg.example)" selected="">Staging Analytics</option>')
    expect(html2).toContain('<option value="prod">Production ERP (prod.example)</option>')
    // Even when a non-query tab is active, a visible SQL split group keeps its own enabled QueryBar.
    const xml = documents.openText({ name: 'result.xml', text: '<a/>', kind: 'xml' })
    expect(documents.active?.id).toBe(xml.id)
    const html2WithXmlActive = render(createElement(QueryBar, { tabId: q2.id }))
    expect(html2WithXmlActive).not.toMatch(/aria-label="Execute"[^>]*disabled=""/)
    expect(html2WithXmlActive).toContain('<option value="AnalyticsStg" selected="">AnalyticsStg</option>')
  })
  it('tints QueryBar and its connection pill for every preset and custom hex color, and stays neutral when unset', () => {
    const { connections, documents, render } = fixture()
    for (const color of [...connectionColorNames, '#2266aa']) {
      const id = `conn-${color}`
      connections.add({ ...connectionInfo(id), color }, { ...connectionOptions, server: `${id}.example`, color })
      const doc = documents.create(`${id}.sql`, 'SELECT 1', 'master', id)
      const html = render(createElement(QueryBar, { tabId: doc.id }))
      expect(html, color).toContain(`data-connection-accent="" style="--query-bar-accent:var(--varia-connection-${color})"`)
    }
    const plain = documents.create('plain.sql', 'SELECT 1', 'master')
    const plainHtml = render(createElement(QueryBar, { tabId: plain.id }))
    expect(plainHtml).not.toContain('data-connection-accent')
    expect(plainHtml).not.toContain('--query-bar-accent')
  })
  it('resolves multi-server Production red and Cross-Engine purple fallback accents through real connectionAccent', () => {
    const value = workbenchFixture({ platform: 'win32' })
    const registry = new ConnectionTargetService(), targets = new TargetService(value.documents, value.queries, value.connections, value.files, registry)
    cleanups.push(value.dispose)
    value.api.push(readyBackend())
    const activeTheme = resolveBuiltin('dark')
    const theme = { subscribe: () => () => {}, getSnapshot: () => ({ active: activeTheme }), accent: (color: string | undefined) => connectionAccent(color, activeTheme) }
    const editorStatus = new EditorStatusService(callback => callback())
    cleanups.push(() => editorStatus.dispose())
    const workbench = { ...value, targets, theme, editorStatus } as unknown as Workbench
    const render = (element: ReactElement) => renderToStaticMarkup(createElement(WorkbenchProvider, { workbench, children: element }))

    value.connections.add(connectionInfo('sql-prod'), { ...connectionOptions, server: 'prod.example', environment: 'Production' })
    value.connections.add(connectionInfo('sql-dev'), { ...connectionOptions, server: 'dev.example', environment: 'Development' })
    value.connections.add({ ...connectionInfo('bq-dev'), providerId: 'bigquery' }, { provider: 'bigquery', project: 'bq-dev', dataset: 'ds', authentication: 'gcloud', environment: 'Development' })

    const prodTab = value.documents.openMultiQuery({
      mode: 'same',
      targets: [
        { connectionId: 'sql-prod', provider: 'sqlserver', database: 'master', enabled: true },
        { connectionId: 'sql-dev', provider: 'sqlserver', database: 'master', enabled: true }
      ]
    })
    expect(render(createElement(QueryBar, { tabId: prodTab.id }))).toContain('data-connection-accent="" style="--query-bar-accent:var(--varia-connection-red)"')

    const crossTab = value.documents.openMultiQuery({
      mode: 'cross',
      targets: [
        { connectionId: 'sql-dev', provider: 'sqlserver', database: 'master', enabled: true },
        { connectionId: 'bq-dev', provider: 'bigquery', database: 'ds', enabled: true }
      ]
    })
    expect(render(createElement(QueryBar, { tabId: crossTab.id }))).toContain('data-connection-accent="" style="--query-bar-accent:var(--varia-connection-purple)"')
  })
  it('shows a BigQuery tab\'s Session chip, and the session\'s own default project in place of the Dataset box with Reset', () => {
    const { connections, documents, queries, render, settings, commands } = fixture()
    connections.add({ ...connectionInfo('bq'), providerId: 'bigquery' }, { provider: 'bigquery', project: 'acme-billing', authentication: 'gcloud' })
    const tab = documents.create('weekly.sql', 'SELECT 1', 'sales', 'bq')
    const plain = render(createElement(QueryBar, { tabId: tab.id }))
    expect(plain).toContain('class="ui-button state-button-trigger bigquery-session-chip"')
    expect(plain).toContain('aria-label="Session"')
    expect(plain).toContain('aria-label="Query Dataset"')
    expect(plain).toContain('data-query-dataset="true"')
    expect(plain).not.toContain('aria-label="Plan"')
    expect(plain).not.toContain('aria-label="Include Client Statistics"')
    expect(plain).not.toContain('query-session-override')
    const info = { defaultProject: 'acme-analytics', defaultProjectSet: true as const, tempTables: ['recent_orders', 'dim_cache'], tempTableCount: 2, transaction: 'none' as const }
    vi.spyOn(queries, 'getSnapshot').mockReturnValue({ [tab.id]: { bigQuerySession: { connectionId: 'bq', info } } })
    const changed = render(createElement(QueryBar, { tabId: tab.id }))
    expect(changed).toContain('data-changed=""')
    expect(changed).toContain('aria-label="Session: 3 kept"')
    // The count has the icon's place and width, so what follows it in the bar stays put as a transaction begins or ends.
    const face = (html: string) => /<button[^>]*bigquery-session-chip"[^>]*>(.*?)<\/button>/.exec(html)![1]!
    expect(face(plain)).toMatch(/^<[^>]*(codicon|icon)[^>]*>.*<span class="bigquery-session-chip-label">Session<\/span>$/)
    expect(face(changed)).toBe('<span class="bigquery-session-chip-count" aria-hidden="true">3</span><span class="bigquery-session-chip-label">Session</span>')
    const count = stylesheetRules().find(rule => rule.selector === '.bigquery-session-chip-count' && !rule.at.length)!.declarations
    expect(['box-sizing', 'min-width'].map(name => count.find(item => item.property === name)?.value)).toEqual(['border-box', 'var(--varia-glyph-md)'])
    expect(changed).toContain('aria-label="Session default: acme-analytics.&lt;no default dataset&gt;"')
    expect(changed).toContain('aria-label="Reset Session Default Project and Dataset (acme-analytics.&lt;no default dataset&gt;)"')
    expect(changed).not.toContain('aria-label="Query Dataset"')
    expect(changed).not.toContain('data-query-dataset')
    // A session reported on another connection is not this tab's.
    vi.spyOn(queries, 'getSnapshot').mockReturnValue({ [tab.id]: { bigQuerySession: { connectionId: 'other', info } } })
    expect(render(createElement(QueryBar, { tabId: tab.id }))).toContain('aria-label="Query Dataset"')
    // Fresh each run: a dashed chip, and the Dataset box as it is.
    settings.choose('queryExecution.bigQuery.queryMode', 'fresh')
    const fresh = render(createElement(QueryBar, { tabId: tab.id }))
    expect(fresh).toContain('data-fresh=""')
    expect(fresh).toContain('aria-label="Fresh each run"')
    // A session state left over from before the switch never overrides a Fresh tab's Dataset box: its jobs carry no session.
    vi.spyOn(queries, 'getSnapshot').mockReturnValue({ [tab.id]: { bigQuerySession: { connectionId: 'bq', info } } })
    const stale = render(createElement(QueryBar, { tabId: tab.id }))
    expect(stale).toContain('aria-label="Query Dataset"')
    expect(stale).not.toContain('query-session-override')
    expect(stale).toContain('aria-label="Fresh each run"')
    // The palette does not offer Reset on a Fresh tab: there is no session to reset.
    const args = sessionCommandArgs(tab.id, true, false)
    expect(commands.isEnabled('query.resetBigQuerySessionDefaults', args)).toBe(false)
    settings.choose('queryExecution.bigQuery.queryMode', 'session')
    expect(commands.isEnabled('query.resetBigQuerySessionDefaults', args)).toBe(true)
  })
  it('gives each database its exact name as the option\'s value, spaces and all', () => {
    const { connections, documents, render } = fixture()
    connections.add(connectionInfo('a'), connectionOptions)
    // An option's text has its spaces collapsed and trimmed when it has no value: this one would read "Sales 2024".
    documents.create('a.sql', '', 'Sales  2024', 'a')
    const html = render(createElement(QueryBar))
    expect(html).toContain('<option value="Sales  2024" selected="">Sales  2024</option>')
    expect(html).not.toContain('aria-description')
  })
  it('labels the execution selection in QueryBar and rejects stale metadata from another query', () => {
    const { documents, render, editorSelections } = fixture()
    const query = documents.create('a.sql', 'SELECT 1\nSELECT 2', 'master')
    vi.spyOn(editorSelections, 'getSnapshot').mockReturnValue(new Map([[documentUri(query.id), { uri: documentUri(query.id), startLine: 1, endLine: 2 }]]))
    const modernSelected = render(createElement(QueryBar))
    expect(modernSelected).toContain('aria-label="Run Selection"')
    expect(modernSelected).toContain('Run Selection · Lines 1–2 (F5)')
    expect(modernSelected).toContain('<span class="query-scope" data-selection="" title="Execution scope: Lines 1–2"><span class="query-scope-text">Lines 1–2</span></span>')
    // Single-line selection uses "Line N".
    vi.spyOn(editorSelections, 'getSnapshot').mockReturnValue(new Map([[documentUri(query.id), { uri: documentUri(query.id), startLine: 2, endLine: 2 }]]))
    expect(render(createElement(QueryBar))).toContain('<span class="query-scope" data-selection="" title="Execution scope: Line 2"><span class="query-scope-text">Line 2</span></span>')
    // The button carries it too, for the widths that hide the label and its own words.
    expect(modernSelected).toMatch(/<button[^>]*query-run[^>]* data-selection=""/)
    documents.create('b.sql', '', 'master')
    const html = render(createElement(QueryBar))
    expect(html).toContain('aria-label="Execute"')
    expect(html).toContain('<span class="query-scope" title="Execution scope: Entire query"><span class="query-scope-text">All</span></span>')
    expect(html).not.toContain('data-selection=""')
  })
  it('says in a split\'s other bar what its Execute runs: the selection its own editor kept', () => {
    const { connections, documents, editorSelections, renderBar } = fixture()
    connections.add(connectionInfo('a'), connectionOptions)
    const left = documents.create('a.sql', 'SELECT 1\nSELECT 2', 'master', 'a'), right = documents.create('b.sql', 'SELECT 3', 'master', 'a')
    expect(documents.active?.id).toBe(right.id)
    vi.spyOn(editorSelections, 'getSnapshot').mockReturnValue(new Map([[documentUri(left.id), { uri: documentUri(left.id), startLine: 2, endLine: 2 }]]))
    expect(renderBar(left.id)).toContain('aria-label="Run Selection"')
    expect(renderBar(left.id)).toContain('<span class="query-scope-text">Line 2</span>')
    expect(renderBar(right.id)).toContain('aria-label="Execute"')
    expect(renderBar(right.id)).toContain('<span class="query-scope-text">All</span>')
  })
  it('shows an open transaction in the scope label\'s room, so its chip moves no button', () => {
    const { connections, documents, queries, renderBar } = fixture()
    connections.add(connectionInfo('a'), connectionOptions)
    const tab = documents.create('a.sql', 'BEGIN TRAN', 'master', 'a')
    /** The bar without what is in the label's room. */
    const beside = (html: string) => { const start = html.indexOf('<span class="query-scope-room">'), end = html.indexOf('<span class="query-bar-sep"'); expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start); return [html.slice(0, start), html.slice(end)] }
    const idle = renderBar(tab.id)
    vi.spyOn(queries, 'getSnapshot').mockReturnValue({ [tab.id]: { transaction: { connectionId: 'a', tranCount: 1, tranState: 'open', xactState: 'committable', tranOpenedAt: 1 } } })
    const open = renderBar(tab.id)
    expect(idle).not.toContain('query-txn-chip')
    expect(open.match(/query-txn-chip[" ]/g)).toHaveLength(1)
    expect(beside(open)).toEqual(beside(idle))
  })
  it('names the lost connection on Execute, and shows no colour or tag for a disconnected query', () => {
    const { connections, documents, render, api } = fixture()
    connections.add(connectionInfo('a'), connectionOptions)
    documents.create('a.sql', '', 'master', 'a')
    api.push({ status: 'restarting', generation: 1, retryInMs: 0, lost: { generation: 1, reason: 'crash', connections: 1, queries: 0 } })
    const lost = render(createElement(QueryBar))
    const title = (backend: BackendStatus) => `title="${lostHint(backend).replaceAll("'", '&#x27;')}"`
    expect(lost).toContain(title('restarting'))
    expect(lost).toContain('data-lost="true"')
    expect(lost).toContain('<option value="a" disabled="" selected="">a.example Disconnected</option>')
    // Reconnect waits for the backend, so only a ready one makes it the thing to do.
    api.push(readyBackend(2))
    expect(render(createElement(QueryBar))).toContain(title('ready'))
    documents.create('b.sql', '', 'master')
    const disconnected = render(createElement(QueryBar))
    expect(disconnected).not.toContain('connection-swatch')
    expect(disconnected).not.toContain('environment-tag')
    expect(disconnected).toMatch(/<select id="query-database" class="ui-field" aria-label="Query Database" title="Database: master" disabled="">/)
    expect(disconnected).toContain('title="This query is not connected"')
  })
  it('leaves the header\'s Standard toolbar the file commands grouped by dividers, and marks Save from the main window\'s shown tab', () => {
    const { connections, documents, editorGroups, render } = fixture()
    connections.add(connectionInfo('a'), connectionOptions)
    const doc = documents.create('a.sql', '', 'master', 'a')
    const clean = render(createElement(StandardToolbar))
    expect([...clean.matchAll(/aria-label="([^"]+)"/g)].map(match => match[1])).toEqual(['Standard', 'Connect', 'New Query', 'Open', 'Save', 'Save All', 'Activity Monitor'])
    expect(clean.match(/class="toolbar-divider"/g)).toHaveLength(2)
    expect(clean).not.toContain('save-dirty-dot')
    expect(clean).not.toContain('<select')
    documents.markUnsaved(doc.id)
    const dirty = render(createElement(StandardToolbar))
    expect(dirty).toContain('save-dirty-dot')

    // While a dirty popped-out query is active, a clean query shown in main shows no Save dot; dirtying main's query shows it.
    const mainDoc = documents.create('b.sql', '', 'master', 'a')
    documents.activate(doc.id)
    editorGroups.update({
      groups: [
        { id: 'main:1', documents: [mainDoc.id], active: mainDoc.id, activeInWindow: true },
        { id: 'pop:1', windowId: 'pop', documents: [doc.id], active: doc.id, activeInWindow: true }
      ],
      activeGroup: 'pop:1'
    })
    expect(render(createElement(StandardToolbar))).not.toContain('save-dirty-dot')
    documents.markUnsaved(mainDoc.id)
    expect(render(createElement(StandardToolbar))).toContain('save-dirty-dot')
    // When every query is in a popout window (none in main), Save shows no dot.
    editorGroups.update({
      groups: [{ id: 'pop:1', windowId: 'pop', documents: [doc.id], active: doc.id, activeInWindow: true }],
      activeGroup: 'pop:1'
    })
    expect(render(createElement(StandardToolbar))).not.toContain('save-dirty-dot')
  })
  it('marks Save and document tabs with the same themed dot and a visible system color in forced colors', () => {
    for (const dot of ['.save-dirty-dot', '.dirty-dot']) {
      expect(computed([dot]).get('background-color')).toBe('var(--varia-documentTabs-modifiedIndicator)')
      const forced = computed([dot], true)
      expect([forced.get('background-color'), forced.get('forced-color-adjust')]).toEqual(['CanvasText', 'none'])
    }
    for (const type of ['light', 'dark'] as const) {
      const { colors } = resolveBuiltin(type)
      for (const surface of ['titleBar.activeBackground', 'tab.activeBackground', 'tab.inactiveBackground'] as const)
        expect(contrast(hexColor(colors['documentTabs.modifiedIndicator']), hexColor(colors[surface])), type + ' ' + surface).toBeGreaterThanOrEqual(3)
    }
  })
  it('sizes the bar and its controls from the density tokens, and gives way at narrow widths without wrapping', () => {
    expect(densityUse.bar).toContain('.query-bar')
    expect(densityUse.control).toContain('.query-connection')
    const rules = stylesheetRules()
    const value = (selector: string, property: string, at: string[] = []) => rules.find(rule => rule.selector === selector && rule.at.join(' ') === at.join(' ') && rule.declarations.some(item => item.property === property))
      ?.declarations.find(item => item.property === property)?.value
    expect([value('.query-bar', 'container-type'), value('.query-bar', 'overflow'), value('.query-connection', 'margin-left')]).toEqual(['inline-size', 'hidden', 'auto'])
    // Both lie in one grid cell, so the button is as wide as the widest.
    expect([value('.query-run', 'display'), value('.query-run-face, .query-run-room', 'grid-area'), value('.query-run-room', 'visibility'), value('.query-run-room [data-text]::before', 'content')])
      .toEqual(['inline-grid', '1 / 1', 'hidden', 'attr(data-text)'])
    // The label's room keeps its width whatever it holds and shrinks long before the connection's names do, or a BigQuery estimate.
    expect([value('.query-scope-room', 'grid-template-columns'), value('.query-scope-room', 'min-width'), value('.query-scope-face', 'container-type'), value('.query-bar-actions', 'flex')]).toEqual(['minmax(0, 18em)', '7em', 'inline-size', '0 1000000 auto'])
    const wide = ['@container query-bar (width > 700px)'], shared = ['@container query-scope (max-width: 15.5em)']
    expect([value('.query-bar[data-bigquery] .query-scope-room', 'flex-shrink', wide), value('.bigquery-cost-chip', 'flex')]).toEqual(['1000000', '0 1 auto'])
    // The estimate's room is a width of its own (a flex basis would not count in the actions' width), so no state of it moves a button.
    expect([value('.bigquery-cost-group', 'width'), value('.bigquery-cost-group', 'min-width'), value('.bigquery-cost-group', 'max-width')]).toEqual(['18.5em', '0', undefined])
    // Spare width follows the hint badge, keeping it next to the estimate and clear of Session.
    expect([value('.bigquery-cost-pair', 'justify-content'), value('.bigquery-cost-pair', 'gap')]).toEqual([undefined, 'var(--varia-space-1)'])
    expect([value('.bigquery-cost-pair', 'width'), value('.bigquery-cost-pair', 'display')]).toEqual([undefined, 'inline-flex'])
    expect(value('.bigquery-cost-pair > .bigquery-hygiene-trigger', 'margin-inline-start')).toBeUndefined()
    expect(value('.bigquery-cost-chip[data-stale] .status-pill', 'color')).toBe('var(--varia-descriptionForeground)')
    // Never over an open transaction's chip, nor by whether it is there: the room keeps its 7em either way, or a start would
    // move the buttons between it and the estimate. Where the bar has no room for it, no BigQuery rule reaches.
    expect(rules.filter(rule => rule.selector.startsWith('.query-bar[data-bigquery] .query-scope-room')).map(rule => [rule.at.join(' '), rule.selector.slice('.query-bar[data-bigquery] '.length)]))
      .toEqual([[wide[0], '.query-scope-room']])
    expect(rules.filter(rule => /^(?!.*bigquery-params-chip).*\.query-scope-room\S*:has\(/.test(rule.selector)).flatMap(rule => rule.declarations.map(item => [rule.at.join(' '), item.property, item.value])))
      .toEqual([['@container query-bar (max-width: 700px)', 'display', 'none']])
    expect([value('.query-scope-room', 'flex', ['@container query-bar (max-width: 700px)']), value('.query-scope-room', 'min-width', ['@container query-bar (max-width: 700px)'])]).toEqual(['none', '0'])
    // The slimmer chip of a short room wins over the chip's own padding.
    const slim = '.query-bar .state-chip-trigger.query-txn-chip'
    expect(value(slim, 'padding', shared)).toBe('0 var(--varia-space-1)')
    expect(compare(specificity(slim), specificity('.state-chip-trigger.query-txn-chip'))).toBeGreaterThan(0)
    // Beside the chip the label is whole or gone: what does not fit wraps onto a row that is clipped, and the chip stays at the end.
    expect([value('.query-scope-face', 'flex-wrap'), value('.query-scope-face', 'align-content'), value('.query-scope-face', 'height'), value('.query-scope-face', 'overflow-y'), value('.query-bar .query-scope', 'flex'), value('.query-bar .query-txn-chip', 'margin-inline-start')])
      .toEqual(['wrap', 'flex-end', 'var(--varia-control)', 'clip', '1 1 auto', 'auto'])
    // A previewed statement's lines outlast its other words.
    expect([value('.query-bar .query-scope:has(+ .query-txn-chip) .query-scope-more', 'display'), value('.query-bar .query-txn-chip-elapsed, .query-bar .query-scope-more', 'display', shared)]).toEqual(['none', 'none'])
    // Only a narrower run draws a pill; at rest it is plain text, not a disabled button.
    expect(value('.query-bar .query-scope', 'background')).toBeUndefined()
    // Not even a transparent border at rest: high contrast would paint it, and "All" would look like a text field.
    const label = (forced: boolean, ...states: string[]) => computed(['.query-bar .query-scope', '.query-scope', ...states], forced)
    for (const forced of [false, true]) expect([...label(forced).keys()].filter(name => name.startsWith('border') && name !== 'border-radius'), String(forced)).toEqual([])
    const drawn = '.query-bar .query-scope:is([data-selection], [data-statement-preview], [data-cross-scope])'
    expect([value('.query-bar .query-scope', 'border'), value('.query-bar .query-scope', 'padding'), value(drawn, 'border'), value(drawn, 'padding')]).toEqual([undefined, '1px', '1px solid transparent', '0'])
    // In the room's least width "Lines 100–130" is whole: the space around it gives way first.
    expect(value('.query-bar .query-scope-text', 'padding', ['@container query-scope (max-width: 10em)'])).toBe('0 var(--varia-space-1)')
    // Execute keeps a word down to a split's bar: its long ones go first, and not where a bar has fewer buttons beside it.
    const words = rules.filter(rule => rule.at.length && /\[data-long\]|\.query-bar-label$/.test(rule.selector) && !/toggle|has\(/.test(rule.selector) && rule.declarations.some(item => item.property === 'display' && item.value === 'none'))
    expect(words.map(rule => [rule.at.join(' '), rule.selector])).toEqual([
      ['@container (max-width: 680px)', '.plan-menu-trigger .query-bar-label'],
      ['@container (max-width: 560px)', '.query-bar:not([data-bigquery], [data-multi-server]) [data-long]'],
      ['@container (max-width: 500px)', '.query-bar-label'],
      ['@container (width < 1050px)', '.output-indicator .query-bar-label']
    ])
    // The Plan button is as wide whatever is on: its longest words hold the label's room, and a shorter bar says Plan in every state.
    const said = '@container (max-width: 1120px)'
    expect([value('.plan-menu-label', 'display'), value('.plan-menu-label > span, .plan-menu-label::before, .plan-menu-label::after', 'grid-area'), value('.plan-menu-label::before', 'content'), value('.plan-menu-label::after', 'content'), value('.plan-menu-label::before', 'font-weight'), value('.query-bar-action.plan-menu-trigger[data-active]', 'font-weight')])
      .toEqual(['inline-grid', '1 / 1', 'attr(data-both)', 'attr(data-actual)', '500', '500'])
    expect([value('.plan-menu-label::before', 'content', [said]), value('.plan-menu-label::after', 'content', [said]), value('.plan-menu-label > span', 'width', [said])]).toEqual(['attr(data-off)', 'attr(data-off)', '0'])
    // There the word seen has the button's weight, regular with no plan on, and the hidden one keeps the room of the heavier.
    expect([value('.plan-menu-label::before', 'font-weight', [said]), value('.plan-menu-label::before', 'visibility', [said]), value('.plan-menu-label::after', 'visibility', [said]), value('.plan-menu-label::after', 'font-weight', [said])]).toEqual(['inherit', 'visible', undefined, undefined])
    expect([value('.plan-menu-label::after', 'visibility'), value('.plan-menu-label::after', 'font-weight'), value('.query-bar-action', 'font-weight')]).toEqual(['hidden', '500', undefined])
    // No rule but the ring's asks whether a transaction is open: its start would change Execute under the pointer, or move
    // what is after it. Without the label's room the chip comes after the buttons, and gives up its own word first.
    expect(rules.filter(rule => /\.query-bar\S*:has\([^)]*query-txn-chip/.test(rule.selector)).map(rule => rule.selector)).toEqual(['.query-bar:has(.query-txn-chip) .query-run[data-selection]::after'])
    // The Parameters button takes a wider BigQuery bar's room for the label: the same rules, all of them, reach further there.
    const crowded = '.query-bar[data-bigquery]:has(.bigquery-params-chip) '
    const roomless = (at: string, own: (selector: string) => boolean) => rules.filter(rule => rule.at.join(' ') === at && own(rule.selector)).map(rule => rule.declarations.map(item => `${item.property}: ${item.value}`).join('; '))
    expect(roomless('@container query-bar (max-width: 860px)', selector => selector.startsWith(crowded))).toEqual(roomless('@container query-bar (max-width: 700px)', () => true))
    expect(roomless('@container query-bar (max-width: 860px)', selector => !selector.startsWith(crowded))).toEqual([])
    expect(value('.bigquery-params-chip-label, .query-bar:has(.bigquery-params-chip) .bigquery-session-chip-label', 'display', ['@container query-bar (max-width: 1100px)'])).toBe('none')
    // A BigQuery estimate, which shortens for it, stands between them, so no button is after what changes its width.
    const estimate = '.query-bar .bigquery-cost-group'
    expect(rules.filter(rule => /\.query-bar|\.query-scope|bigquery-cost/.test(rule.selector) && !rule.selector.startsWith(crowded)).flatMap(rule => rule.declarations.filter(item => item.property === 'order').map(item => [rule.at.join(' '), rule.selector, item.value])))
      .toEqual([['@container query-bar (max-width: 700px)', estimate, '1'], ['@container query-bar (max-width: 700px)', '.query-scope-room', '2']])
    expect(value('.query-bar .query-txn-chip > span:not(.codicon, .icon)', 'display', ['@container query-bar (max-width: 580px)'])).toBe('none')
    // Until then an icon button is a 16px icon between two 4px paddings: never narrower than in a split's bar.
    expect(value('.query-bar-action', 'padding', ['@container (max-width: 650px)'])).toBe('0 var(--varia-space-1)')
    // Wherever a bar hides its scope label, a ring on Execute says that only the selection runs. It lies over the button and takes no room.
    const shows = (part: string, display: string) => rules.filter(rule => rule.declarations.some(item => item.property === 'display' && item.value === display)).flatMap(rule => rule.selector.split(/,\s*(?=\.query)/).filter(item => item.endsWith(part)).map(item => [rule.at.join(' '), item.slice(0, -part.length)]))
    const narrow = '@container query-bar (max-width: 700px)'
    expect(shows('.query-scope', 'none').filter(([at]) => at !== '@container query-bar (max-width: 860px)').map(([at, bar]) => [at, bar.trim()])).toEqual([[narrow, '.query-bar']])
    // With an open transaction the label may give its room to the chip at any width.
    expect(shows('.query-run[data-selection]::after', 'block').map(([at, bar]) => [at, bar.trim()])).toEqual([['', '.query-bar:has(.query-txn-chip)'], [narrow, ''], ['@container query-bar (max-width: 860px)', crowded.trim()]])
    expect([value('.query-run[data-selection]::after', 'display'), value('.query-run[data-selection]::after', 'position'), value('.query-run[data-selection]::after', 'border')])
      .toEqual(['none', 'absolute', '2px solid var(--varia-warningForeground)'])
    expect(value('.query-run kbd', 'display', ['@container (max-width: 960px)'])).toBe('none')
    // In a split the time and the divider go first and the buttons keep 24px; only the narrowest bar narrows the icon buttons, by its own width and never by what the lists leave.
    const split = ['@container (max-width: 500px)'], tight = ['@container (max-width: 380px)']
    expect([value('.query-bar-sep, .query-elapsed', 'display', split), value('.query-bar-action', 'min-width', split), value('.query-bar-actions', 'gap', split)]).toEqual(['none', '24px', 'var(--varia-space-0)'])
    expect([value('.query-bar-action:is(.parse-button, .actual-plan-toggle, .query-lock-button)', 'width', tight), value('.query-bar-action', 'min-width', tight)]).toEqual(['clamp(16px, calc(16px + (100cqw - 332px) / 6), 24px)', 'var(--varia-space-4)'])
    expect(rules.filter(rule => rule.selector.startsWith('.query-bar-action') && rule.declarations.some(item => item.property === 'flex-grow'))).toEqual([])
    // The environment tag clears the box's border.
    expect(value('.query-connection', '--query-connection-start', ['@container (max-width: 420px)'])).toBe('calc(var(--varia-space-0) + 1px)')
    expect(value('.query-elapsed', 'font-variant-numeric')).toBe('tabular-nums')
    expect(value('.query-bar-action.cancel', 'background')).toBe('var(--varia-banner-errorBackground)')
    expect(value('.query-bar .query-scope[data-selection]', 'background')).toBe('var(--varia-banner-warningBackground)')
    expect(value('.query-bar-action.plan-menu-trigger[data-active]', 'background')).toBe('var(--varia-chip-activeBackground)')
    // The bar sets its own size, so the tag's 12em is as wide as on the status bar; the tag shrinks inside its wrapper
    // rather than running under the server list, and the lists give way first, by weight, down to their minimum.
    expect(value('.query-bar', 'font-size')).toBe('var(--varia-size-sm)')
    expect(value('.environment-tag[data-place="query"]', 'flex')).toBe('0 1 auto')
    expect([value('.query-connection select.ui-field', 'flex'), value('.query-connection select.ui-field', 'min-width')]).toEqual(['0 1000 auto', '64px'])
    // A three-way split can leave less than 128 px for the two lists. Each must still fit beside the other.
    expect(value('.query-connection select.ui-field', 'min-width', tight)).toBe('min(64px, 50%)')
    expect(value('.ui-field', 'height')).toBe('var(--ui-control-height)')
    expect(value('.ui-button, .dialog-footer > :where(button)', 'min-height')).toBe('var(--ui-control-height)')
    // Tabs sit above per-query bars: .query-bar-spacer is retired, and 2-line tabs use 40/44 px with a fixed 20 px Pin slot.
    expect(rules.some(rule => rule.selector === '.query-bar-spacer')).toBe(false)
    expect([densities.compact.documentTab, densities.comfortable.documentTab]).toEqual([40, 44])
    expect([value('.tab-pin, .tab-close', 'width'), value('.tab-pin, .tab-close', 'height')]).toEqual(['20px', '20px'])
    expect([value('.query-tab:not([data-pinned]) .tab-pin', 'opacity'), value('.query-tab:not([data-pinned]):hover .tab-pin', 'opacity'), value('.query-tab[data-pinned] .tab-pin', 'opacity')]).toEqual(['0.52', '1', '1'])
    expect([value('.query-bar[data-connection-accent]::before', 'opacity'), value(':root[data-theme-type="light"] .query-bar[data-connection-accent]::before', 'opacity')]).toEqual(['0.08', '0.065'])
    expect([value('.query-bar[data-connection-accent]::after', 'height'), value('.query-bar[data-connection-accent]::after', 'opacity'), value(':root[data-theme-type="light"] .query-bar[data-connection-accent]::after', 'opacity')]).toEqual(['1px', '0.38', '0.32'])
    expect(value('.query-connection[data-connection-accent]::before', 'opacity')).toBe('0.42')
  })
  it('names the container in every width rule for what is inside the scope label\'s room, itself a container', () => {
    const inRoom = stylesheetRules().flatMap(rule => rule.selector.split(/,\s*(?=\.query)/).map(part => [rule.at.at(-1) ?? '', part]))
      .filter(([at, part]) => at.startsWith('@container') && /\.query-(?:scope(?!-room|-face)|txn-chip)\S*(?: > \S+)?$/.test(part))
    expect(inRoom.length).toBeGreaterThan(3)
    for (const [at, part] of inRoom) expect(at, part).toMatch(/^@container query-(?:bar|scope) /)
  })
  it('keeps Cancel neutral while the run waits at a prompt, resting and under the pointer', () => {
    const cancel = ['button', '.ui-button', '.query-bar-action', '.query-run', '.cancel'], hover = [':hover', ':not(:disabled)']
    const running = computed(cancel), color = (states: string[], property: string) => computed([...cancel, '[data-waiting]', ...states]).get(property)
    expect(running.get('background-color')).toBe('var(--varia-banner-errorBackground)')
    for (const property of ['background-color', 'color', 'border-color']) for (const states of [[], hover]) expect(color(states, property), property).not.toMatch(/error/i)
    expect([color([], 'background-color'), color(hover, 'background-color')]).toEqual(['transparent', 'var(--varia-button-secondaryHoverBackground)'])
  })
  it('turns Execute into Cancel and back at once under the pointer', () => {
    const button = ['button', '.ui-button', '.query-bar-action', '.query-run', ':hover', ':not(:disabled)']
    const execute = computed([...button, '.execute', '.primary']), cancel = computed([...button, '.cancel'])
    expect(execute.get('background-color')).not.toBe(cancel.get('background-color'))
    expect([execute.get('transition'), cancel.get('transition')]).toEqual(['none', 'none'])
  })
  it('fills only the Plan menu row under the pointer or the keyboard, not one that is on', () => {
    const row = (...states: string[]) => computed(['button', '.plan-menu-item', ...states]), on = '[aria-checked="true"]'
    expect([row().get('background-color'), row(on).get('background-color')]).toEqual(['transparent', 'transparent'])
    expect(row(on).get('color')).toBe(row().get('color'))
    for (const state of [[':hover', ':not(:disabled)'], [':focus-visible']]) expect(row(on, ...state).get('background-color')).toBe('var(--varia-menu-selectionBackground)')
  })
  it('gives every list an opaque fill: Chromium draws an open list on its background, white for a transparent one', () => {
    // In Dark the options keep the list's light text, which on white is all but invisible.
    const targetsSelect = (selector: string) => selectorAlternatives(selector).some(part => /(^|[\s>+~])select(?![\w-])[^\s>+~]*$/.test(part.trim()))
    const clear = stylesheetRules().filter(rule => targetsSelect(rule.selector) && rule.declarations.some(item => /^background(-color)?$/.test(item.property) && /^(transparent|none)\b|rgba\([^)]*,\s*0\)/.test(item.value)))
    expect(clear.map(rule => rule.selector)).toEqual([])
    expect(stylesheetRules().find(rule => rule.selector === '.ui-field' && rule.declarations.some(item => item.property === 'background'))?.declarations.find(item => item.property === 'background')?.value).toBe('var(--varia-input-background)')
  })
})
