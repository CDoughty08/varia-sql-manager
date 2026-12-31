import { describe, expect, it, vi } from 'vitest'
import type { PersistedConnectionTarget } from '../src/shared/connection-targets'
import { defaultSettings } from '../src/shared/settings/catalog'
import { bindStartupReconnect } from '../src/renderer/src/services/connection-startup'
import { queryStatusModel } from '../src/renderer/src/results/query-status'
import { queryContextModel } from '../src/renderer/src/query-context'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import { executePendingQuery } from '../src/renderer/src/services/connection-opening'
import { connectBigQueryProfile } from '../src/renderer/src/services/connect-profile'
import { BigQueryPropertiesService } from '../src/renderer/src/explorer/BigQueryPropertiesService'
import { revealPaths } from '../src/renderer/src/search/ObjectSearchService'
import type { ExplorerNode, VariaApi } from '../src/shared/contracts'
import { deferred, TestEditor } from './fixtures/documents'
import { readyBackend, workbenchFixture } from './fixtures/workbench'

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
const principal = { provider: 'bigquery' as const, project: 'varia-alpha', principal: 'bigquery:user:ada@example.com' }
const target = (): PersistedConnectionTarget => ({ id: id(1), options: { provider: 'bigquery', project: 'varia-alpha', dataset: 'sales', authentication: 'gcloud' },
  details: { autoReconnect: 'inherit', environment: 'Production' }, inExplorer: true, resumeWanted: true, expectedPrincipal: principal })

describe('BigQuery connections in the workbench', () => {
  // The comma commands read GoogleSQL by its own tokens (editing-commands.test.ts runs them). A command that targets a SQL Server
  // object still edits the bound GoogleSQL model by GoogleSQL's rules, so both stay enabled in either engine's query.
  it('offers Move Commas in a GoogleSQL query, from its own tab or a command that targets a SQL Server object', () => {
    const value = workbenchFixture()
    try {
      const sql = 'SELECT a # total,\n  b\nFROM t\n, u', query = value.documents.restore('commas.sql', sql, 'sql', 'lf', undefined, 'bigquery')
      value.documents.bindEditor(new TestEditor().asEditor())
      expect(value.documents.getModel(query.id)?.getLanguageId()).toBe('googlesql')
      const node = { id: 1, connectionId: 'sql-server', kind: 'server', label: 'server', ref: { type: 'object', object: { kind: 'server' } }, lost: false } as const
      for (const id of ['edit.commasToFront', 'edit.commasToEnd'] as const) {
        expect(value.commands.isEnabled(id), id).toBe(true)
        expect(value.commands.unavailableReason(id), id).toBeUndefined()
        expect(value.commands.isEnabled(id, { target: { kind: 'explorer' as const, node } }), id).toBe(true)
      }
      // A SQL Server query keeps both commands, with no reason to grey them.
      const tsql = value.documents.restore('commas-tsql.sql', 'SELECT a,\n  b\nFROM t', 'sql', 'lf')
      expect(value.documents.boundEditor?.getModel()).toBe(value.documents.getModel(tsql.id))
      expect(value.documents.boundEditor?.getModel()?.getLanguageId()).toBe('sql')
      for (const id of ['edit.commasToFront', 'edit.commasToEnd'] as const) {
        expect(value.commands.isEnabled(id), id).toBe(true)
        expect(value.commands.unavailableReason(id), id).toBeUndefined()
      }
    } finally { value.dispose() }
  })

  it('keeps Toggle Brackets from rewriting the bound GoogleSQL model when a command targets a SQL Server object', async () => {
    const value = workbenchFixture()
    try {
      const sql = 'SELECT [1] AS items', query = value.documents.restore('arrays.sql', sql, 'sql', 'lf', undefined, 'bigquery')
      const editor = new TestEditor()
      value.documents.bindEditor(editor.asEditor())
      expect(value.documents.getModel(query.id)?.getLanguageId()).toBe('googlesql')
      const node = { id: 1, connectionId: 'sql-server', kind: 'server', label: 'server', ref: { type: 'object', object: { kind: 'server' } }, lost: false } as const
      const args = { target: { kind: 'explorer' as const, node } }
      expect(value.commands.isEnabled('edit.toggleBrackets', args)).toBe(false)
      expect(await value.commands.execute('edit.toggleBrackets', args, 'toolbar')).toBe(false)
      expect(value.documents.getModel(query.id)?.getValue()).toBe(sql)
    } finally { value.dispose() }
  })

  it('lists a restored BigQuery target by its project and dataset, and reconnects it at startup with its pinned account', async () => {
    const value = workbenchFixture(), ready = deferred<void>()
    try {
      value.connectionTargets.restore({ version: 1, targets: [target()] })
      // Before reconnecting: the project where SQL Server shows the server, the dataset as the database.
      expect(value.connections.get(id(1))).toMatchObject({ server: 'varia-alpha', database: 'sales', providerId: 'bigquery', environment: 'Production', lost: true })
      value.api.connect.mockImplementation(async (_options, context) => ({ ok: true, value: { id: id(50), targetId: context!.targetId, generation: 1, server: 'varia-alpha', database: 'sales', serverVersion: 'BigQuery', login: 'ada@example.com', providerId: 'bigquery', authentication: { principal } } }))
      const binding = bindStartupReconnect({ ...value, api: value.api, ready: ready.promise })
      try {
        value.api.push(readyBackend(1))
        await value.settings.load()
        ready.resolve()
        await Promise.resolve()
        await binding.scheduler.whenIdle()
        expect(value.api.connect).toHaveBeenCalledTimes(1)
        const [options, context] = value.api.connect.mock.calls[0]!
        expect(options).toEqual({ provider: 'bigquery', project: 'varia-alpha', dataset: 'sales', authentication: 'gcloud', environment: 'Production' })
        expect(context).toMatchObject({ mode: 'background', targetId: id(1), expectedPrincipal: principal })
        expect(value.connections.get(id(1))).toMatchObject({ id: id(50), server: 'varia-alpha', login: 'ada@example.com' })
        expect(value.connections.isLive(id(50))).toBe(true)
      } finally { binding.dispose() }
    } finally { value.dispose() }
  })

  // Show in Job History for a project the page is not connected to: the records' saved connection, with no Connect dialog.
  it('connects a saved BigQuery connection by its id for Show in Job History, onto its disconnected target', async () => {
    const value = workbenchFixture()
    try {
      value.connectionTargets.restore({ version: 1, targets: [target()] })
      value.api.push(readyBackend(1))
      const profile = { id: id(300), favorite: false, autoReconnect: 'on' as const, options: { provider: 'bigquery' as const, project: 'varia-alpha', dataset: 'sales', authentication: 'gcloud' as const, environment: 'Production' } }
      const loadConnectionLibrary = vi.fn<VariaApi['loadConnectionLibrary']>(async () => ({ ok: true, value: { bigQuery: { profiles: [profile] } } }) as unknown as Awaited<ReturnType<VariaApi['loadConnectionLibrary']>>)
      const api = Object.assign(value.api, { loadConnectionLibrary }) as typeof value.api & Pick<VariaApi, 'loadConnectionLibrary'>
      value.api.connect.mockImplementation(async (_options, context) => ({ ok: true, value: { id: id(50), targetId: context!.targetId, generation: 1, server: 'varia-alpha', database: 'sales', serverVersion: 'BigQuery', login: 'ada@example.com', providerId: 'bigquery', authentication: { principal } } }))
      const signal = new AbortController().signal, deps = { ...value, api, signal }
      expect(await connectBigQueryProfile(deps, id(300))).toEqual({ ok: true, connectionId: id(50) })
      const [options, context] = value.api.connect.mock.calls[0]!
      expect(options).toEqual(profile.options)
      // Interactive, as Connect is (a sign-in can still be asked for); main records it in the saved entry.
      expect(context).toMatchObject({ mode: 'interactive', targetId: id(1), selectedProfileId: id(300), credentialIntent: 'preserve', autoReconnect: 'on', expectedPrincipal: principal })
      expect(value.connections.isLive(id(50))).toBe(true)
      expect(value.connections.get(id(1))).toMatchObject({ id: id(50), server: 'varia-alpha' })
      // A removed entry, a library that cannot be read and a failed connect each say why, and connect nothing.
      expect(await connectBigQueryProfile(deps, id(301))).toEqual({ ok: false, error: 'The saved BigQuery connection these jobs ran on was removed.' })
      loadConnectionLibrary.mockResolvedValueOnce({ ok: false, error: 'Unreadable.' })
      expect(await connectBigQueryProfile(deps, id(300))).toEqual({ ok: false, error: 'Unreadable.' })
      expect(value.api.connect).toHaveBeenCalledTimes(1)
    } finally { value.dispose() }
  })

  it('waits for an unrelated document operation to finish before accepting a saved BigQuery profile connect', async () => {
    const value = workbenchFixture()
    try {
      value.connectionTargets.restore({ version: 1, targets: [target()] })
      value.api.push(readyBackend(1))
      const profile = { id: id(300), favorite: false, autoReconnect: 'on' as const, options: { provider: 'bigquery' as const, project: 'varia-alpha', dataset: 'sales', authentication: 'gcloud' as const } }
      const loadConnectionLibrary = vi.fn<VariaApi['loadConnectionLibrary']>(async () => ({ ok: true, value: { bigQuery: { profiles: [profile] } } }) as unknown as Awaited<ReturnType<VariaApi['loadConnectionLibrary']>>)
      const api = Object.assign(value.api, { loadConnectionLibrary }) as typeof value.api & Pick<VariaApi, 'loadConnectionLibrary'>
      let finishDocTask!: () => void
      const docTask = value.documents.runTask(() => new Promise<void>(resolve => { finishDocTask = resolve }))
      value.api.connect.mockImplementation(async (_options, context) => ({ ok: true, value: { id: id(50), targetId: context!.targetId, generation: 1, server: 'varia-alpha', database: 'sales', serverVersion: 'BigQuery', login: 'ada@example.com', providerId: 'bigquery', authentication: { principal } } }))
      const signal = new AbortController().signal, deps = { ...value, api, signal }
      const connecting = connectBigQueryProfile(deps, id(300))
      await vi.waitFor(() => expect(value.api.connect).toHaveBeenCalledTimes(1))
      expect(value.api.cancelConnectionRequests).not.toHaveBeenCalled()
      finishDocTask()
      await docTask
      expect(await connecting).toEqual({ ok: true, connectionId: id(50) })
      expect(value.api.cancelConnectionRequests).not.toHaveBeenCalled()
      expect(value.connections.isLive(id(50))).toBe(true)
    } finally { value.dispose() }
  })

  it('shows the project, account and default dataset in the query status bar', () => {
    const connection = { server: 'varia-alpha', serverVersion: 'BigQuery', providerId: 'bigquery', login: 'ada@example.com' }
    const model = queryStatusModel({ connection, database: 'sales', running: false, now: 0, settings: defaultSettings, variant: 'segment' })
    expect(model.segments.map(segment => `${segment.label}: ${segment.text}`)).toEqual(['Project: varia-alpha', 'Account: ada@example.com', 'Dataset: sales'])
    expect(queryStatusModel({ connection, database: '', running: false, now: 0, settings: defaultSettings, variant: 'segment' }).place).toBe('varia-alpha | ada@example.com | No default dataset')
  })

  it('lists the project\'s datasets in the query tab\'s database box, with no default dataset as a choice', () => {
    const connection = { id: id(50), generation: 1, server: 'varia-alpha', database: 'sales', serverVersion: 'BigQuery', providerId: 'bigquery', options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' } } as LiveConnection
    const input = { connectionId: id(50), connections: [connection], databases: [{ name: 'sales', isSystem: false, isSnapshot: false }, { name: 'staging', isSystem: false, isSnapshot: false }], query: true, running: false, busy: false }
    expect(queryContextModel({ ...input, database: 'sales' })).toMatchObject({ datasets: true, databases: ['', 'sales', 'staging'], database: 'sales' })
    expect(queryContextModel({ ...input, database: '' })).toMatchObject({ databases: ['', 'sales', 'staging'] })
    // SQL Server's box is unchanged.
    const sql = { ...connection, providerId: undefined, options: { server: 'sql01', database: '', authentication: 'windows', trustServerCertificate: false } } as LiveConnection
    expect(queryContextModel({ ...input, connections: [sql], database: 'master', databases: [{ name: 'master', isSystem: true, isSnapshot: false }] })).toMatchObject({ datasets: false, databases: ['master'] })
  })

  it('keeps SQL Server-only tools off a BigQuery connection: Activity Monitor, Integration Services, Search Objects', async () => {
    const value = workbenchFixture()
    value.api.push(readyBackend())
    try {
      const info = { id: id(60), generation: 1, server: 'varia-alpha', database: 'sales', serverVersion: 'BigQuery', providerId: 'bigquery' }
      value.connections.add(info as never, { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' } as never)
      expect(value.connections.isLive(id(60))).toBe(true)
      expect(value.connections.isLiveSqlServer(id(60))).toBe(false)
      expect(value.connections.liveSqlServer()).toEqual([])
      expect(() => value.activity.open(id(60))).toThrow('Activity Monitor is available for SQL Server connections only.')
      // With only BigQuery connected, Activity Monitor asks for a SQL Server connection rather than opening on it.
      const asked: string[] = []
      const off = value.events.subscribe(event => { asked.push(event.type) })
      try { await value.commands.execute('activity.open', undefined, 'palette') } finally { off.dispose() }
      expect(asked).toContain('activity.connectRequested')
      expect(Object.values(value.documents.getSnapshot().documents ?? {}).some(document => (document as { kind?: string }).kind === 'activityMonitor')).toBe(false)
    } finally { value.dispose() }
  })

  it('runs a waiting query on the BigQuery connection its Execute made, as a SQL Server one runs', async () => {
    const connection = { id: id(61), targetId: id(2), generation: 1, providerId: 'bigquery', options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' } }
    const execute = vi.fn(async () => {})
    await executePendingQuery({
      tabId: 'tab', opened: { id: id(61), targetId: id(2), generation: 1, bindingRevision: 1 } as never,
      connections: { get: () => connection, isLive: () => true, bindingRevision: () => 1 } as never,
      documents: { get: () => ({ kind: 'sql', connectionId: id(61), targetId: id(2), attachWanted: true }), getSnapshot: () => ({ busy: false }) } as never,
      targets: { changeConnection: vi.fn() } as never, queries: { isRunning: () => false, execute, holdsUnattachedJobs: () => false } as never
    })
    // Execute itself asks for the estimate and the cost prompt (tests/queries.test.ts, BigQuery cost gate).
    expect(execute).toHaveBeenCalledExactlyOnceWith('tab')
  })

  it('opens a new query on BigQuery with no default dataset, and never opens the SSMS T-SQL shortcuts there', async () => {
    const value = workbenchFixture()
    value.api.push(readyBackend())
    try {
      value.connections.add({ id: id(62), generation: 1, server: 'varia-alpha', database: '', serverVersion: 'BigQuery', providerId: 'bigquery' } as never, { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' } as never)
      const first = value.documents.newQuery('', undefined, id(62))
      expect(first.database).toBe('')
      // Ctrl+N from it: the same connection, still no dataset (SQL Server's would start in master).
      expect(value.documents.newQuery().database).toBe('')
      const count = value.documents.getSnapshot().documents.length
      await value.commands.execute('query.newSpWho', undefined, 'palette')
      expect(value.documents.getSnapshot().documents.length).toBe(count)
      expect(value.documents.newQuery('', undefined, undefined, undefined).connectionId).toBe(id(62))
      // A file opened from it takes its connection, and no dataset either.
      value.api.openRecentFile.mockResolvedValueOnce({ ok: true, value: { files: [{ id: 'opened', path: 'C:/opened.sql', name: 'opened.sql', content: 'SELECT 1', encoding: 'utf8', readOnly: false, eol: 'lf', mixedEol: false }], errors: [] } })
      await value.files.openRecent('6f7f1d7a-3c0e-4b8e-9d55-2f0f0a6f0b11')
      expect(value.documents.active).toMatchObject({ name: 'opened.sql', connectionId: id(62), database: '' })
    } finally { value.dispose() }
  })

  it('opens New Query in the connection default dataset from BigQuery Search Objects, Job History, Query Plan and Object Diff', async () => {
    const value = workbenchFixture()
    value.api.push(readyBackend())
    try {
      const bqDefaultId = id(70), bqNoneId = id(72), sqlMasterId = id(73), sqlAppId = id(74)
      value.connections.add(
        { id: bqDefaultId, generation: 1, server: 'varia-alpha', database: 'varia_fixture', serverVersion: 'BigQuery', providerId: 'bigquery' } as never,
        { provider: 'bigquery', project: 'varia-alpha', dataset: 'varia_fixture', authentication: 'gcloud' } as never
      )
      const bqTargetId = value.connections.get(bqDefaultId)!.targetId!
      value.connections.add(
        { id: bqNoneId, generation: 1, server: 'varia-beta', database: '', serverVersion: 'BigQuery', providerId: 'bigquery' } as never,
        { provider: 'bigquery', project: 'varia-beta', authentication: 'gcloud' } as never
      )
      value.connections.add(
        { id: sqlMasterId, generation: 1, server: 'sql01', database: 'master', serverVersion: '16.0' } as never,
        { server: 'sql01', database: '', authentication: 'windows', trustServerCertificate: false } as never
      )
      value.connections.add(
        { id: sqlAppId, generation: 1, server: 'sql02', database: 'AppData', serverVersion: '16.0' } as never,
        { server: 'sql02', database: 'AppData', authentication: 'windows', trustServerCertificate: false } as never
      )

      // Search Objects on BigQuery with default dataset: tab itself holds no fixed database, and Ctrl+N starts in varia_fixture (never 'master').
      const bqSearchId = value.objectSearch.open(bqDefaultId)!
      expect(value.documents.get(bqSearchId)).toMatchObject({ kind: 'objectSearch', connectionId: bqDefaultId, database: '' })
      await value.commands.execute('file.new', undefined, 'keybinding')
      expect(value.documents.active).toMatchObject({ connectionId: bqDefaultId, database: 'varia_fixture', provider: 'bigquery' })

      // Editor-group '+' New Query and File -> Open Recent from BigQuery Search Objects also start in varia_fixture.
      value.documents.activate(bqSearchId)
      value.editorGroups.update({ groups: [{ id: 'g1', documents: [bqSearchId], active: bqSearchId, activeInWindow: true }], activeGroup: 'g1' })
      await value.commands.execute('file.new', { editorGroup: 'g1' }, 'toolbar')
      expect(value.documents.active).toMatchObject({ connectionId: bqDefaultId, database: 'varia_fixture', provider: 'bigquery' })

      value.documents.activate(bqSearchId)
      value.api.openRecentFile.mockResolvedValueOnce({ ok: true, value: { files: [{ id: 'recent-bq', path: 'C:/recent-bq.sql', name: 'recent-bq.sql', content: 'SELECT * FROM orders', encoding: 'utf8', readOnly: false, eol: 'lf', mixedEol: false }], errors: [] } })
      await value.files.openRecent('9a0f1d7a-3c0e-4b8e-9d55-2f0f0a6f0b12')
      expect(value.documents.active).toMatchObject({ name: 'recent-bq.sql', connectionId: bqDefaultId, database: 'varia_fixture', provider: 'bigquery' })

      // Job History and Query Plan on BigQuery with default dataset both start Ctrl+N in varia_fixture.
      const jobsId = value.jobHistory.open(bqDefaultId)
      expect(value.documents.get(jobsId)).toMatchObject({ kind: 'bigQueryJobs', connectionId: bqDefaultId, database: '' })
      await value.commands.execute('file.new', undefined, 'keybinding')
      expect(value.documents.active).toMatchObject({ connectionId: bqDefaultId, database: 'varia_fixture', provider: 'bigquery' })

      const planId = value.bigQueryPlans.open({ connectionId: bqDefaultId, jobId: 'job-1', location: 'US' })
      expect(value.documents.get(planId)).toMatchObject({ kind: 'bigQueryPlan', connectionId: bqDefaultId, database: '' })
      await value.commands.execute('file.new', undefined, 'keybinding')
      expect(value.documents.active).toMatchObject({ connectionId: bqDefaultId, database: 'varia_fixture', provider: 'bigquery' })

      // Object Diff on BigQuery uses the billing-project dataset (never 'project.dataset') and falls back to the connection default for external projects.
      const billingLeft = { connectionId: bqDefaultId, targetId: bqTargetId, provider: 'bigquery' as const, serverLabel: 'varia-alpha', database: 'varia-alpha.sales', ref: { kind: 'bqTable' as const, project: 'varia-alpha', dataset: 'sales', name: 'orders' }, displayName: 'sales.orders' }
      const externalLeft = { connectionId: bqDefaultId, targetId: bqTargetId, provider: 'bigquery' as const, serverLabel: 'varia-alpha', database: 'other-proj.public_ds', ref: { kind: 'bqTable' as const, project: 'other-proj', dataset: 'public_ds', name: 'events' }, displayName: 'public_ds.events' }
      const sqlRight = { connectionId: sqlAppId, provider: 'sqlserver' as const, serverLabel: 'sql02', database: 'AppData', ref: { kind: 'table' as const, database: 'AppData', schema: 'dbo', name: 'Orders' }, displayName: 'dbo.Orders' }
      const diffSameId = value.objectDiff.openDiff(billingLeft, externalLeft)
      expect(value.documents.get(diffSameId)).toMatchObject({ kind: 'objectDiff', connectionId: bqDefaultId, database: 'sales' })
      await value.commands.execute('file.new', undefined, 'keybinding')
      expect(value.documents.active).toMatchObject({ connectionId: bqDefaultId, database: 'sales', provider: 'bigquery' })

      // Swapping sides updates the Object Diff tab's connectionId and database to the new left side.
      value.documents.activate(diffSameId)
      value.objectDiff.swapSides(diffSameId)
      expect(value.documents.get(diffSameId)).toMatchObject({ kind: 'objectDiff', connectionId: bqDefaultId, database: '' })
      await value.commands.execute('file.new', undefined, 'keybinding')
      expect(value.documents.active).toMatchObject({ connectionId: bqDefaultId, database: 'varia_fixture', provider: 'bigquery' })

      // Cross-engine swapSides (SQL Server <-> BigQuery) moves the document context to the new left engine and connection.
      const crossDiffId = value.objectDiff.openDiff(sqlRight, billingLeft)
      expect(value.documents.get(crossDiffId)).toMatchObject({ kind: 'objectDiff', connectionId: sqlAppId, database: 'AppData' })
      value.objectDiff.swapSides(crossDiffId)
      expect(value.documents.get(crossDiffId)).toMatchObject({ kind: 'objectDiff', connectionId: bqDefaultId, database: 'sales' })
      await value.commands.execute('file.new', undefined, 'keybinding')
      expect(value.documents.active).toMatchObject({ connectionId: bqDefaultId, database: 'sales', provider: 'bigquery' })

      // openDiff with a stale connectionId whose targetId rebound to a live BigQuery connection binds the tab to the live handle.
      const reboundLeft = { ...externalLeft, connectionId: id(999) }
      const diffReboundId = value.objectDiff.openDiff(reboundLeft, billingLeft)
      expect(value.documents.get(diffReboundId)).toMatchObject({ kind: 'objectDiff', connectionId: bqDefaultId, database: '' })
      await value.commands.execute('file.new', undefined, 'keybinding')
      expect(value.documents.active).toMatchObject({ connectionId: bqDefaultId, database: 'varia_fixture', provider: 'bigquery' })

      // Cross-engine swapSides when the BigQuery side is disconnected clears connectionId/database instead of binding to a dead handle.
      const disconnectedBqTarget = { connectionId: id(998), targetId: id(996), provider: 'bigquery' as const, serverLabel: 'varia-gone', database: 'varia-gone.sales', ref: { kind: 'bqTable' as const, project: 'varia-gone', dataset: 'sales', name: 'orders' }, displayName: 'sales.orders' }
      const diffDisconnectedRightId = value.objectDiff.openDiff(sqlRight, disconnectedBqTarget)
      value.objectDiff.swapSides(diffDisconnectedRightId)
      expect(value.documents.get(diffDisconnectedRightId)).toMatchObject({ kind: 'objectDiff', connectionId: undefined, database: '' })
      await value.commands.execute('file.new', undefined, 'keybinding')
      expect(value.documents.active).toMatchObject({ connectionId: undefined, database: 'master' })
      expect(value.documents.active?.provider).toBeUndefined()

      // Opened with the disconnected side on the left, New Query does not move to a connected server either, from the key or the group's +.
      const diffDisconnectedLeftId = value.objectDiff.openDiff(disconnectedBqTarget, sqlRight)
      expect(value.documents.get(diffDisconnectedLeftId)).toMatchObject({ connectionId: undefined, targetId: id(996), database: '' })
      for (const args of [undefined, { editorGroup: 'g-diff' }]) {
        value.documents.activate(diffDisconnectedLeftId)
        value.editorGroups.update({ groups: [{ id: 'g-diff', documents: [diffDisconnectedLeftId], active: diffDisconnectedLeftId, activeInWindow: true }], activeGroup: 'g-diff' })
        await value.commands.execute('file.new', args, 'toolbar')
        expect(value.documents.active).toMatchObject({ connectionId: undefined, database: 'master' })
      }

      // BigQuery Properties tabs: billing-project table/dataset keep their dataset; external-project and anonymous temp tables fall back to varia_fixture.
      const bigQueryProperties = new BigQueryPropertiesService({
        api: { bigQueryProperties: vi.fn(() => new Promise(() => {})) } as never,
        documents: value.documents,
        connections: value.connections,
        targetIdOf: connId => value.targets.targetForConnection(connId)
      })
      try {
        const propBillingId = bigQueryProperties.open({ id: 1, connectionId: bqDefaultId, lost: false, kind: 'bqTable', label: 'orders', ref: { type: 'object', object: { kind: 'bqTable', project: 'varia-alpha', dataset: 'sales', name: 'orders' } } })!
        expect(value.documents.get(propBillingId)).toMatchObject({ kind: 'bigQueryProperties', connectionId: bqDefaultId, database: 'sales' })
        await value.commands.execute('file.new', undefined, 'keybinding')
        expect(value.documents.active).toMatchObject({ connectionId: bqDefaultId, database: 'sales', provider: 'bigquery' })

        const propExternalId = bigQueryProperties.open({ id: 2, connectionId: bqDefaultId, lost: false, kind: 'bqTable', label: 'events', ref: { type: 'object', object: { kind: 'bqTable', project: 'other-proj', dataset: 'public_ds', name: 'events' } } })!
        expect(value.documents.get(propExternalId)).toMatchObject({ kind: 'bigQueryProperties', connectionId: bqDefaultId, database: '' })
        await value.commands.execute('file.new', undefined, 'keybinding')
        expect(value.documents.active).toMatchObject({ connectionId: bqDefaultId, database: 'varia_fixture', provider: 'bigquery' })

        const propAnonId = bigQueryProperties.open({ id: 3, connectionId: bqDefaultId, lost: false, kind: 'bqTable', label: 'anon_res', ref: { type: 'object', object: { kind: 'bqTable', project: 'varia-alpha', dataset: '_anon123', name: 'anon_res' } } })!
        expect(value.documents.get(propAnonId)).toMatchObject({ kind: 'bigQueryProperties', connectionId: bqDefaultId, database: '' })
        await value.commands.execute('file.new', undefined, 'keybinding')
        expect(value.documents.active).toMatchObject({ connectionId: bqDefaultId, database: 'varia_fixture', provider: 'bigquery' })

        // A BigQuery page of a disconnected server gives a disconnected BigQuery query in its dataset, from the key, the group's + and an opened file.
        value.documents.update(propBillingId, { connectionId: undefined, targetId: bqTargetId })
        value.documents.activate(propBillingId)
        value.editorGroups.update({ groups: [{ id: 'g2', documents: [propBillingId], active: propBillingId, activeInWindow: true }], activeGroup: 'g2' })
        for (const args of [undefined, { editorGroup: 'g2' }]) {
          value.documents.activate(propBillingId)
          expect(await value.commands.execute('file.new', args, 'toolbar')).toBe(true)
          expect(value.documents.active).toMatchObject({ connectionId: undefined, database: 'sales', provider: 'bigquery' })
          // A T-SQL shortcut from the same page stays SQL Server.
          value.documents.activate(propBillingId)
          expect(await value.commands.execute('query.newSpWho', args, 'palette')).toBe(true)
          expect(value.documents.active).toMatchObject({ connectionId: undefined, database: 'master' })
          expect(value.documents.active?.provider).toBeUndefined()
        }
        value.documents.activate(propBillingId)
        value.api.openRecentFile.mockResolvedValueOnce({ ok: true, value: { files: [{ id: 'recent-page', path: 'C:/recent-page.sql', name: 'recent-page.sql', content: 'SELECT 1', encoding: 'utf8', readOnly: false, eol: 'lf', mixedEol: false }], errors: [] } })
        await value.files.openRecent('9a0f1d7a-3c0e-4b8e-9d55-2f0f0a6f0b15')
        expect(value.documents.active).toMatchObject({ name: 'recent-page.sql', connectionId: undefined, database: 'sales', provider: 'bigquery' })
      } finally { bigQueryProperties.dispose() }

      // An active BigQuery query tab whose dataset was explicitly cleared to <no default dataset> ('') preserves '' on Ctrl+N, editor-group '+', and Open Recent.
      const explicitEmptyQuery = value.documents.newQuery('', undefined, bqDefaultId, '')
      expect(explicitEmptyQuery).toMatchObject({ connectionId: bqDefaultId, database: '', provider: 'bigquery' })
      await value.commands.execute('file.new', undefined, 'keybinding')
      expect(value.documents.active).toMatchObject({ connectionId: bqDefaultId, database: '', provider: 'bigquery' })

      value.documents.activate(explicitEmptyQuery.id)
      value.editorGroups.update({ groups: [{ id: 'g3', documents: [explicitEmptyQuery.id], active: explicitEmptyQuery.id, activeInWindow: true }], activeGroup: 'g3' })
      await value.commands.execute('file.new', { editorGroup: 'g3' }, 'toolbar')
      expect(value.documents.active).toMatchObject({ connectionId: bqDefaultId, database: '', provider: 'bigquery' })

      value.documents.activate(explicitEmptyQuery.id)
      value.api.openRecentFile.mockResolvedValueOnce({ ok: true, value: { files: [{ id: 'recent-bq-empty', path: 'C:/recent-bq-empty.sql', name: 'recent-bq-empty.sql', content: 'SELECT 1', encoding: 'utf8', readOnly: false, eol: 'lf', mixedEol: false }], errors: [] } })
      await value.files.openRecent('9a0f1d7a-3c0e-4b8e-9d55-2f0f0a6f0b13')
      expect(value.documents.active).toMatchObject({ name: 'recent-bq-empty.sql', connectionId: bqDefaultId, database: '', provider: 'bigquery' })

      // Orphaned BigQuery query tab preserves provider: 'bigquery' (never produces T-SQL with database: '') via Open Recent and inactive editor-group '+'.
      const orphanedBq = value.documents.create('orphan-bq.sql', '', '', id(997), false, undefined, undefined, 'bigquery')
      value.api.openRecentFile.mockResolvedValueOnce({ ok: true, value: { files: [{ id: 'recent-orphan', path: 'C:/recent-orphan.sql', name: 'recent-orphan.sql', content: 'SELECT 1', encoding: 'utf8', readOnly: false, eol: 'lf', mixedEol: false }], errors: [] } })
      await value.files.openRecent('9a0f1d7a-3c0e-4b8e-9d55-2f0f0a6f0b14')
      expect(value.documents.active).toMatchObject({ name: 'recent-orphan.sql', connectionId: id(997), database: '', provider: 'bigquery' })

      value.documents.activate(bqSearchId)
      value.editorGroups.update({
        groups: [
          { id: 'g-active', documents: [bqSearchId], active: bqSearchId, activeInWindow: true },
          { id: 'g-orphan', documents: [orphanedBq.id], active: orphanedBq.id, activeInWindow: false }
        ],
        activeGroup: 'g-active'
      })
      await value.commands.execute('file.new', { editorGroup: 'g-orphan' }, 'toolbar')
      expect(value.documents.active).toMatchObject({ connectionId: id(997), database: '', provider: 'bigquery' })

      // Disconnected BigQuery query with a dataset: provider gate disables SSMS T-SQL shortcuts directly,
      // and running one against an editor group holding that tab still opens SQL Server in master (never leaks the BigQuery dataset).
      const disconnectedBqWithDataset = value.documents.newQuery('', undefined, null, 'varia_fixture', false, 'bigquery')
      expect(disconnectedBqWithDataset).toMatchObject({ connectionId: undefined, database: 'varia_fixture', provider: 'bigquery' })
      expect(await value.commands.execute('query.newSpWho', undefined, 'palette')).toBe(false)
      const sqlActive = value.documents.newQuery('', undefined, sqlMasterId)
      value.editorGroups.update({
        groups: [
          { id: 'g-sql', documents: [sqlActive.id], active: sqlActive.id, activeInWindow: true },
          { id: 'g-disc-bq', documents: [disconnectedBqWithDataset.id], active: disconnectedBqWithDataset.id, activeInWindow: false }
        ],
        activeGroup: 'g-sql'
      })
      expect(await value.commands.execute('query.newSpWho', { editorGroup: 'g-disc-bq' }, 'palette')).toBe(true)
      expect(value.documents.active).toMatchObject({ connectionId: undefined, database: 'master' })
      expect(value.documents.active?.provider).toBeUndefined()

      // BigQuery without a default dataset starts in '' (<no default dataset>) from Search Objects, Job History and Query Plan.
      value.objectSearch.open(bqNoneId)
      await value.commands.execute('file.new', undefined, 'keybinding')
      expect(value.documents.active).toMatchObject({ connectionId: bqNoneId, database: '', provider: 'bigquery' })

      value.jobHistory.open(bqNoneId)
      await value.commands.execute('file.new', undefined, 'keybinding')
      expect(value.documents.active).toMatchObject({ connectionId: bqNoneId, database: '', provider: 'bigquery' })

      value.bigQueryPlans.open({ connectionId: bqNoneId, jobId: 'job-2', location: 'US' })
      await value.commands.execute('file.new', undefined, 'keybinding')
      expect(value.documents.active).toMatchObject({ connectionId: bqNoneId, database: '', provider: 'bigquery' })

      // SQL Server Search Objects gives the connection's default database, and follows the tab to another server.
      const sqlMasterSearchId = value.objectSearch.open(sqlMasterId)!
      await value.commands.execute('file.new', undefined, 'keybinding')
      expect(value.documents.active).toMatchObject({ connectionId: sqlMasterId, database: 'master' })

      value.objectSearch.open(sqlAppId)
      await value.commands.execute('file.new', undefined, 'keybinding')
      expect(value.documents.active).toMatchObject({ connectionId: sqlAppId, database: 'AppData' })

      value.documents.activate(sqlMasterSearchId)
      value.objectSearch.setConnection(sqlMasterSearchId, bqDefaultId)
      expect(value.documents.get(sqlMasterSearchId)).toMatchObject({ connectionId: bqDefaultId, database: '' })
      await value.commands.execute('file.new', undefined, 'keybinding')
      expect(value.documents.active).toMatchObject({ connectionId: bqDefaultId, database: 'varia_fixture', provider: 'bigquery' })

      value.documents.activate(sqlMasterSearchId)
      value.objectSearch.setAllServers(sqlMasterSearchId)
      expect(value.documents.get(sqlMasterSearchId)).toMatchObject({ connectionId: undefined, database: '' })
      await value.commands.execute('file.new', undefined, 'keybinding')
      // Searching all servers belongs to none, so New Query takes the server selected in Object Explorer, with its own default.
      expect(value.explorer.queryTarget()?.connectionId).toBe(bqDefaultId)
      expect(value.documents.active).toMatchObject({ connectionId: bqDefaultId, database: 'varia_fixture', provider: 'bigquery' })
    } finally { value.dispose() }
  })

  it.each([
    ['varia-alpha', '', 'varia_fixture'],
    ['varia-alpha', 'sales', 'varia_fixture'],
    ['varia-beta', '', ''],
    ['varia-beta', 'sales', 'sales']
  ])('resolves Ctrl+N from a dataset and its table under %s with connection default "%s"', async (project, database, expected) => {
    const value = workbenchFixture()
    const { api, connections, explorer, commands, documents, focused } = value
    const connectionId = id(83)
    const dataset = { kind: 'bqDataset', project, name: 'varia_fixture' } as const
    const table = { kind: 'bqTable', project, dataset: dataset.name, name: 'orders' } as const
    try {
      api.push(readyBackend())
      api.explorerChildren.mockImplementation(async ({ node }) => {
        const nodes: ExplorerNode[] = []
        if (node.type === 'object' && node.object.kind === 'bqProject' && node.object.name === project) {
          nodes.push({ ref: { type: 'object', object: dataset }, label: dataset.name, icon: 'database', hasChildren: true })
        } else if (node.type === 'object' && node.object.kind === 'bqDataset') {
          nodes.push({ ref: { type: 'folder', owner: dataset, folder: 'bqTables' }, label: 'Tables', icon: 'folder', hasChildren: true })
        } else if (node.type === 'folder' && node.folder === 'bqTables') {
          nodes.push({ ref: { type: 'object', object: table }, label: table.name, icon: 'table', hasChildren: true })
        }
        return { ok: true, value: { nodes, total: nodes.length, elapsedMs: 1 } }
      })
      connections.add({ id: connectionId, generation: 1, server: principal.project, database, serverVersion: 'BigQuery', providerId: 'bigquery' },
        { provider: 'bigquery', project: principal.project, authentication: 'gcloud', ...(database ? { dataset: database } : {}) })
      explorer.ensureBigQueryProject(connectionId, project)
      for (const hit of [{ object: dataset, folder: '', label: dataset.name }, { object: table, folder: 'bqTables', label: table.name }] as const) {
        const found = await explorer.seek(connectionId, revealPaths(hit))
        if (!found.ok) throw new Error(found.message)
        expect(explorer.menuNode(found.nodeId)?.kind).toBe(hit.object.kind)
        const previous = documents.newQuery('', undefined, connectionId, 'unrelated')
        explorer.select(found.nodeId)
        expect(explorer.queryTarget()?.database).toBe(project === principal.project ? dataset.name : undefined)
        focused.panel = 'explorer'
        expect(await commands.execute('file.new', undefined, 'keybinding')).toBe(true)
        expect(documents.active).not.toBe(previous)
        expect.soft(documents.active, hit.object.kind).toMatchObject({ connectionId, database: expected, provider: 'bigquery' })
        expect(documents.getModel(documents.active!.id)?.getLanguageId()).toBe('googlesql')
      }
      expect(connections.get(connectionId)?.database).toBe(database)
      expect(api.execute).not.toHaveBeenCalled()
    } finally { value.dispose() }
  })

  it('keeps Ctrl+N on the selected SQL Server table’s database in Object Explorer', async () => {
    const value = workbenchFixture()
    const { api, connections, explorer, commands, documents, focused } = value
    const connectionId = id(84)
    try {
      api.push(readyBackend())
      connections.add({ id: connectionId, generation: 1, server: 'sql-dev', database: 'master', serverVersion: '17' },
        { server: 'sql-dev', database: 'master', authentication: 'windows', trustServerCertificate: false })
      const found = await explorer.seek(connectionId, revealPaths({
        object: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' }, folder: 'tables', label: 'dbo.Orders'
      }))
      if (!found.ok) throw new Error(found.message)
      explorer.select(found.nodeId)
      focused.panel = 'explorer'
      expect(await commands.execute('file.new', undefined, 'keybinding')).toBe(true)
      expect(documents.active).toMatchObject({ connectionId, database: 'AppData' })
      expect(documents.getModel(documents.active!.id)?.getLanguageId()).toBe('sql')
    } finally { value.dispose() }
  })

  it.each(['disconnected', 'lost', 'connecting'])('keeps Ctrl+N off Production when the selected Dev server is %s', async state => {
    const value = workbenchFixture()
    const { connections, explorer, commands, documents } = value
    value.api.push(readyBackend())
    try {
      await commands.execute('file.closeAll', undefined, 'palette')
      const dev = { server: 'dev', database: 'Sandbox', authentication: 'sql' as const, username: 'reader', trustServerCertificate: true }
      const attempt = connections.beginConnect(dev, 1, id(80))!
      if (state !== 'connecting') {
        connections.accept({ id: id(81), generation: 1, server: dev.server, database: dev.database, serverVersion: '17' }, dev, id(80),
          { principal: { provider: 'sqlserver', authentication: 'sql', id: 'reader' } }, attempt)
        if (state === 'disconnected') connections.disconnected(id(81))
      }
      if (state === 'lost') connections.markLostBefore(2)
      connections.add({ id: id(82), generation: state === 'lost' ? 2 : 1, server: 'production', database: 'Orders', serverVersion: '17' },
        { ...dev, server: 'production', database: 'Orders' })
      expect(connections.get(id(80))?.lifecycle?.state).toBe(state)
      expect(connections.live().map(c => c.id)).toEqual([id(82)])
      const row = explorer.getSnapshot().rows.ids.find(rowId => explorer.node(rowId)?.connectionId === connections.get(id(80))?.id)
      expect(row).toBeDefined()
      explorer.select(row!)
      expect(await commands.execute('file.new', undefined, 'keybinding')).toBe(true)
      expect(documents.active?.connectionId).toBeUndefined()
      expect(documents.active?.database).toBe('master')
      expect(value.api.execute).not.toHaveBeenCalled()
    } finally { value.dispose() }
  })

  it('resolves New Query from Object Explorer or the sole live connection when no query is open, across SQL Server and BigQuery', async () => {
    const value = workbenchFixture()
    value.api.push(readyBackend())
    const reportError = vi.spyOn(value.commands, 'reportError')
    try {
      await value.commands.execute('file.closeAll', undefined, 'palette')
      expect(value.documents.active).toBeUndefined()

      // Only BigQuery connected, empty editor area, tree not focused: New Query opens GoogleSQL with no default dataset, and sp_who is refused.
      value.connections.add({ id: id(63), generation: 1, server: 'varia-alpha', database: '', serverVersion: 'BigQuery', providerId: 'bigquery' } as never, { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' } as never)
      await value.commands.execute('query.newSpWho', undefined, 'palette')
      expect(value.documents.getSnapshot().documents).toHaveLength(0)
      expect(reportError).toHaveBeenCalledExactlyOnceWith('This is a SQL Server command. Select a SQL Server connection first.')

      await value.commands.execute('file.new', undefined, 'toolbar')
      expect(value.documents.active).toMatchObject({ connectionId: id(63), database: '', provider: 'bigquery' })
      await value.commands.execute('file.closeAll', undefined, 'palette')

      // Add a live SQL Server connection and disconnect BigQuery; select the disconnected BigQuery node in Object Explorer.
      value.connections.add({ id: id(64), generation: 1, server: 'sql-live', database: 'Sales', serverVersion: '17.0' }, { server: 'sql-live', database: 'Sales', authentication: 'sql', username: 'sa', trustServerCertificate: true })
      value.connections.disconnected(id(63))
      const bqRow = value.explorer.getSnapshot().rows.ids.find(rowId => value.explorer.node(rowId)?.connectionId === id(63))
      expect(bqRow).toBeDefined()
      // A second target is still connecting, leaving SQL Server as the only live connection.
      const pending = value.connections.beginConnect({ server: 'sql-connecting', database: 'Temp', authentication: 'sql', username: 'sa', trustServerCertificate: true }, 1)
      expect(pending).toBeDefined()
      value.explorer.select(bqRow!)
      expect(value.explorer.queryTarget()).toBeUndefined()

      // The disconnected BigQuery selection takes precedence over the sole live SQL Server.
      await value.commands.execute('query.newSpWho', undefined, 'palette')
      expect(value.documents.active).toBeUndefined()
      expect(reportError).toHaveBeenCalledTimes(2)
      await value.commands.execute('file.new', undefined, 'toolbar')
      expect(value.documents.active).toMatchObject({ database: '', provider: 'bigquery' })
      expect(value.documents.active?.connectionId).toBeUndefined()
      await value.commands.execute('file.closeAll', undefined, 'palette')
      value.connections.cancelAttempt(pending!)

      // Two live connections and a disconnected node selected: New Query opens disconnected rather than guessing.
      value.connections.add({ id: id(65), generation: 1, server: 'sql-other', database: 'Ops', serverVersion: '17.0' }, { server: 'sql-other', database: 'Ops', authentication: 'sql', username: 'sa', trustServerCertificate: true })
      value.explorer.select(bqRow!)
      await value.commands.execute('file.new', undefined, 'toolbar')
      expect(value.documents.getSnapshot().documents).toHaveLength(1)
      expect(value.documents.active).toMatchObject({ database: '', provider: 'bigquery' })
      expect(value.documents.active?.connectionId).toBeUndefined()
    } finally { value.dispose() }
  })

  it('takes an Object Diff tab\'s database from its left side, connected or not', async () => {
    const value = workbenchFixture()
    value.api.push(readyBackend())
    try {
      value.connections.add({ id: id(80), generation: 1, server: 'sql-one', database: 'AppData', serverVersion: '17.0' }, { server: 'sql-one', database: 'AppData', authentication: 'windows', trustServerCertificate: false })
      value.connections.add({ id: id(81), generation: 1, server: 'varia-alpha', database: 'varia_fixture', serverVersion: 'BigQuery', providerId: 'bigquery' } as never,
        { provider: 'bigquery', project: 'varia-alpha', dataset: 'varia_fixture', authentication: 'gcloud' } as never)
      const sql = { connectionId: id(80), targetId: value.connections.get(id(80))!.targetId!, provider: 'sqlserver' as const, serverLabel: 'sql-one' }
      const bq = { connectionId: id(81), targetId: value.connections.get(id(81))!.targetId!, provider: 'bigquery' as const, serverLabel: 'varia-alpha' }
      const orders = { ...sql, database: 'Sales', ref: { kind: 'table' as const, database: 'Sales', schema: 'dbo', name: 'Orders' }, displayName: 'dbo.Orders' }
      const wholeDatabase = { ...sql, database: 'Archive', ref: { kind: 'database' as const, name: 'Archive' }, displayName: 'Archive' }
      const bqTable = (dataset: string) => ({ ...bq, database: `varia-alpha.${dataset}`, ref: { kind: 'bqTable' as const, project: 'varia-alpha', dataset, name: 'orders' }, displayName: `${dataset}.orders` })
      const database = (tab: string) => value.documents.get(tab)?.database
      expect(database(value.objectDiff.openDiff(wholeDatabase, orders))).toBe('Archive')
      // An anonymous dataset is no place to start a query in.
      expect(database(value.objectDiff.openDiff(bqTable('_anon123'), bqTable('sales')))).toBe('')

      const sqlDiff = value.objectDiff.openDiff(orders, bqTable('sales')), bqDiff = value.objectDiff.openDiff(bqTable('sales'), orders)
      value.connections.disconnected(id(80))
      value.connections.disconnected(id(81))
      for (const [tab, expected] of [[sqlDiff, 'Sales'], [bqDiff, 'sales'], [value.objectDiff.openDiff(orders, bqTable('sales')), 'Sales']] as const) {
        value.objectDiff.swapSides(tab)
        value.objectDiff.swapSides(tab)
        expect(database(tab)).toBe(expected)
        value.documents.activate(tab)
        await value.commands.execute('file.new', undefined, 'keybinding')
        expect(value.documents.active).toMatchObject({ connectionId: undefined, database: expected })
        expect(value.documents.active?.provider).toBe(tab === bqDiff ? 'bigquery' : undefined)
      }
    } finally { value.dispose() }
  })

  it('names Search Objects by its server in Go to Query and leaves out the server for an all-server search', async () => {
    const value = workbenchFixture()
    value.api.push(readyBackend())
    try {
      value.connections.add({ id: id(82), generation: 1, server: 'sql-one', database: 'AppData', serverVersion: '17.0' }, { server: 'sql-one', database: 'AppData', authentication: 'windows', trustServerCertificate: false })
      const search = value.objectSearch.open(id(82))!, everywhere = value.objectSearch.open(id(82), undefined, true)!
      const query = value.documents.newQuery('', undefined, id(82), 'Sales')
      await value.commands.execute('workbench.quickOpen', undefined, 'keybinding')
      const described = Object.fromEntries(value.quickInput.getSnapshot().rows.map(row => [row.item.id, row.item.description]))
      expect(described).toMatchObject({ [search]: 'sql-one', [everywhere]: '', [query.id]: 'sql-one · Sales' })
    } finally { value.dispose() }
  })

  it('never moves New Query from a page of a disconnected server to the other connected one', async () => {
    const value = workbenchFixture()
    value.api.push(readyBackend())
    try {
      const options = { authentication: 'sql' as const, username: 'sa', trustServerCertificate: true }
      value.connections.add({ id: id(66), generation: 1, server: 'sql-one', database: 'Sales', serverVersion: '17.0' }, { server: 'sql-one', database: 'Sales', ...options })
      value.connections.add({ id: id(67), generation: 1, server: 'sql-two', database: 'Ops', serverVersion: '17.0' }, { server: 'sql-two', database: 'Ops', ...options })
      const page = value.documents.openCustom('databaseProperties', 'Database Properties - Orders', id(66), 'Orders')
      value.connections.disconnected(id(66))
      expect(value.connections.live().map(connection => connection.id)).toEqual([id(67)])
      const group = value.editorGroups.getSnapshot().activeGroup
      for (const args of [undefined, { editorGroup: group }]) {
        value.documents.activate(page.id)
        await value.commands.execute('file.new', args, 'toolbar')
        expect(value.documents.active?.id).not.toBe(page.id)
        expect(value.documents.active).toMatchObject({ connectionId: id(66), database: 'Orders' })
      }
    } finally { value.dispose() }
  })
})
