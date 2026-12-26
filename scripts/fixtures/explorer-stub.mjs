// A deterministic SQL Server for scripts/explorer-smoke.mjs, installed in main in place of its request handler and its
// Object Explorer cancel channel. Every request is recorded in `globalThis.variaStub.calls` and every cancelled id in
// `globalThis.variaStub.cancels`; the suite steers it through `globalThis.variaStub`'s fields.
import { explorerStatics } from './explorer-tree.mjs'

/**
 * What the stub serves below each connected server (both look the same):
 * - Databases: System Databases, Database Snapshots, AppData, and Legacy (offline: no chevron).
 * - AppData › Tables: the five static subfolders, then dbo.Orders and `tables - 1` synthetic tables (dbo.table1…), in
 *   pages of `pageSize` with `total`, after `pageDelayMs`, filtered by name when asked; its first page fails with the
 *   error code `tablesError` while that is set. dbo.Orders › Columns has
 *   `Id (PK, int, not null)` and `CustomerName (nvarchar(50), null)`, which Peek's Columns list (with the facts) shows too.
 * - AppData › Views: `views` expandable views (dbo.view0…), paged the same way.
 * - Security › Audits fails with PERMISSION_DENIED until `auditsOk` is set.
 * - Server Objects › Linked Servers is held until `release()` or a cancel for its request.
 * - AppData › Programmability › Stored Procedures: System Stored Procedures (empty), then `procedures` procedures
 *   (dbo.usp_ShipOrders first), each with an empty Parameters folder, held while `holdParameters` is set.
 * - Peek's Preview Rows (query.execute with maxRows 10): fail once, then answer ten synthetic W1 rows (the backend's test hooks).
 * - The object index (explorer.index, explorer.search) holds dbo.Orders, dbo.usp_ShipOrders, dbo.Orders.trg_Orders, dbo.table1 and
 *   dbo.table2; while `indexLeftOut` is set, a build's status says definitions were left out for memory.
 */
export function explorerStubData() {
  return { statics: explorerStatics() }
}

/** Installs the stub; pass it to `application.evaluate` with `explorerStubData()`. Runs in main, so it is self-contained. */
export function installExplorerStub({ ipcMain }, { statics }) {
  const stub = globalThis.variaStub = {
    calls: [], cancels: [], held: new Map(), connections: {},
    tables: 120_000, views: 10_000, pageSize: 2000, pageDelayMs: 0, holdTablePages: false, auditsOk: false, holdLinked: true, tablesError: undefined, procedures: 0, holdParameters: false,
    // holdSearch: explorer.search answers only on release(); searchHidden: names the index leaves out of its answers.
    holdSearch: false, searchHidden: [],
    // indexLeftOut: { leftOut, leftOutIn } makes the next builds' status report definitions left out for memory.
    indexLeftOut: undefined,
    release() { for (const [id, resolve] of [...stub.held]) { stub.held.delete(id); resolve() } }
  }
  const ok = value => ({ ok: true, value })
  const folders = (owner, ids) => ids.map(folder => ({ ref: { type: 'folder', owner, folder }, label: statics.labels[folder], icon: 'folder', hasChildren: true }))
  const object = (value, label, icon, extra = {}) => ({ ref: { type: 'object', object: value }, label, icon, hasChildren: true, ...extra })
  const matches = (name, filter) => {
    if (!filter?.name) return true
    const value = filter.name.value.toLowerCase(), text = name.toLowerCase()
    return filter.name.op === 'equals' ? text === value : filter.name.op === 'contains' ? text.includes(value) : !text.includes(value)
  }
  /** A listing folder: static subfolders first, then rows `0..count` in pages with a cursor. */
  async function paged(params, owner, count, row) {
    const offset = params.cursor ? Number(params.cursor.split('.')[2].slice(1)) : 0
    if (params.cursor && params.node.folder === 'tables' && stub.holdTablePages) {
      const cancelled = await new Promise(resolve => stub.held.set(params.requestId, resolve))
      if (cancelled) return { ok: false, error: 'The operation was canceled.', code: 'CANCELLED' }
    }
    if (params.cursor && stub.pageDelayMs) await new Promise(resolve => setTimeout(resolve, stub.pageDelayMs))
    const fixed = params.cursor ? [] : folders(owner, statics.folders[params.node.folder] ?? [])
    // A name filter lists the first ten matches in one page; the synthetic names never contain "ord".
    if (params.filter) {
      const found = []
      for (let index = 0; index < count && found.length < 10; index++) { const node = row(index); if (matches(node.label.split('.').pop(), params.filter)) found.push(node) }
      return ok({ nodes: [...fixed, ...found], total: fixed.length + found.length, elapsedMs: 1 })
    }
    const end = Math.min(count, offset + stub.pageSize), nodes = [...fixed]
    for (let index = offset; index < end; index++) nodes.push(row(index))
    return ok({ nodes, ...params.cursor ? {} : { total: fixed.length + count }, ...end < count ? { cursor: `v1.${params.node.folder}.p${end}` } : {}, elapsedMs: 1 })
  }
  async function children(params) {
    const { node } = params
    if (node.type === 'object') {
      const value = node.object
      return ok({ nodes: folders(value, statics.objects[value.kind] ?? []), total: (statics.objects[value.kind] ?? []).length, elapsedMs: 1 })
    }
    const owner = node.owner
    switch (node.folder) {
      case 'databases': {
        const rows = [object({ kind: 'database', name: 'AppData' }, 'AppData', 'database'), object({ kind: 'database', name: 'Legacy' }, 'Legacy', 'database', { sublabel: '(Offline)', status: 'unavailable', hasChildren: false })]
        const nodes = [...folders(owner, statics.folders.databases), ...rows.filter(row => matches(row.label, params.filter))]
        return ok({ nodes, total: nodes.length, elapsedMs: 1 })
      }
      case 'tables':
        if (stub.tablesError && !params.cursor) return ok({ nodes: [], elapsedMs: 1, error: { code: stub.tablesError, message: 'The stub failed this listing.', retryable: true } })
        return paged(params, owner, stub.tables, index => {
          const name = index === 0 ? 'Orders' : `table${index}`
          return object({ kind: 'table', database: owner.name, schema: 'dbo', name }, `dbo.${name}`, 'table')
        })
      case 'views': return paged(params, owner, stub.views, index => object({ kind: 'view', database: owner.name, schema: 'dbo', name: `view${index}` }, `dbo.view${index}`, 'view'))
      case 'columns': {
        const parent = { kind: owner.kind, schema: owner.schema, name: owner.name }
        const column = (name, sublabel, icon) => object({ kind: 'column', database: owner.database, parent, name }, name, icon, { sublabel, hasChildren: false })
        const nodes = owner.name === 'Orders' ? [column('Id', '(PK, int, not null)', 'key'), column('CustomerName', '(nvarchar(50), null)', 'symbol-field')] : [column('Id', '(int, not null)', 'symbol-field')]
        return ok({ nodes, total: nodes.length, elapsedMs: 1 })
      }
      case 'logins': return ok({ nodes: [object({ kind: 'login', name: 'sa' }, 'sa', 'login', { hasChildren: false })], total: 1, elapsedMs: 1 })
      case 'audits':
        if (!stub.auditsOk) return ok({ nodes: [], elapsedMs: 1, error: { code: 'PERMISSION_DENIED', message: 'You do not have permission to view Audits.', retryable: true } })
        return ok({ nodes: [object({ kind: 'audit', name: 'LoginAudit' }, 'LoginAudit', 'shield', { hasChildren: false })], total: 1, elapsedMs: 1 })
      case 'storedProcedures': {
        const procedure = index => { const name = index === 0 ? 'usp_ShipOrders' : `usp_${index}`; return object({ kind: 'procedure', database: owner.name, schema: 'dbo', name }, `dbo.${name}`, 'procedure') }
        const nodes = [...folders(owner, statics.folders.storedProcedures), ...Array.from({ length: stub.procedures }, (_, index) => procedure(index))]
        return ok({ nodes, total: nodes.length, elapsedMs: 1 })
      }
      case 'parameters': {
        if (stub.holdParameters) {
          const cancelled = await new Promise(resolve => { stub.held.set(params.requestId, resolve) })
          if (cancelled) return { ok: false, error: 'The operation was canceled.', code: 'CANCELLED' }
        }
        return ok({ nodes: [], total: 0, elapsedMs: 1 })
      }
      case 'linkedServers': {
        if (stub.holdLinked) {
          const cancelled = await new Promise(resolve => { stub.held.set(params.requestId, resolve) })
          if (cancelled) return { ok: false, error: 'The operation was canceled.', code: 'CANCELLED' }
        }
        return ok({ nodes: [object({ kind: 'linkedServer', name: 'REMOTE1' }, 'REMOTE1', 'remote', { hasChildren: false })], total: 1, elapsedMs: 1 })
      }
      default: {
        const nodes = folders(owner, statics.folders[node.folder] ?? [])
        return ok({ nodes, total: nodes.length, elapsedMs: 1 })
      }
    }
  }
  // The object index: AppData's dbo.Orders, a procedure that names it, its trigger, and two tables Enter walks between,
  // searched with the real options.
  const searchObjects = [
    { object: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' }, folder: 'tables', label: 'dbo.Orders' },
    { object: { kind: 'procedure', database: 'AppData', schema: 'dbo', name: 'usp_ShipOrders' }, folder: 'storedProcedures', label: 'dbo.usp_ShipOrders',
      definition: 'CREATE PROCEDURE dbo.usp_ShipOrders AS\n  UPDATE dbo.Orders SET shipped = 1;' },
    { object: { kind: 'trigger', database: 'AppData', name: 'trg_Orders', parent: { kind: 'table', schema: 'dbo', name: 'Orders' } }, folder: 'tableTriggers', label: 'dbo.Orders.trg_Orders' },
    { object: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'table1' }, folder: 'tables', label: 'dbo.table1' },
    { object: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'table2' }, folder: 'tables', label: 'dbo.table2' }
  ]
  const indexStatus = definitions => ({ state: 'ready', databases: 2, indexed: 2, objects: searchObjects.length, modules: definitions ? 1 : 0, cut: stub.indexLeftOut?.leftOut ?? 0, skipped: [], definitions, builtAt: '2026-11-03T12:00:00Z',
    ...stub.indexLeftOut ?? {} })
  // Fuzzy Match stands in as a subsequence: a name holding the text's letters in order, but not the text, is approximate.
  const approximately = (name, text) => { let at = 0; for (const c of name.toLowerCase()) if (c === text[at]?.toLowerCase()) at++; return at === text.length }
  function search({ text, caseSensitive, wholeWord, regex, in: scope = 'all', kinds, match: mode, database }) {
    let pattern
    try { pattern = new RegExp(regex ? text : text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'gm' : 'gim') }
    catch { return { hits: [], total: 0, partial: false, elapsedMs: 0, index: indexStatus(true), problem: 'The regular expression is not valid.' } }
    const find = value => {
      for (const match of value.matchAll(pattern)) {
        const before = value[match.index - 1] ?? '', after = value[match.index + match[0].length] ?? ''
        if (!wholeWord || (!/[\w@#$]/.test(before) && !/[\w@#$]/.test(after))) return match
      }
    }
    const hits = searchObjects.flatMap(({ definition, ...item }) => {
      if ((database !== undefined && item.object.database !== database) || (kinds && !kinds.includes(item.object.kind)) || stub.searchHidden.includes(item.object.name)) return []
      const name = scope !== 'definitions' ? find(item.object.name) : undefined
      const body = scope !== 'names' && definition ? find(definition) : undefined
      if (!name && !body && mode === 'fuzzy' && !regex && scope !== 'definitions' && approximately(item.object.name, text))
        return [{ ...item, range: [item.label.length - item.object.name.length, item.object.name.length], approximate: true }]
      if (!name && !body) return []
      const start = body ? definition.lastIndexOf('\n', body.index - 1) + 1 : 0, stop = body ? definition.indexOf('\n', body.index) : -1
      const end = stop < 0 ? definition?.length ?? 0 : stop
      return [{ ...item, ...name ? { range: [item.label.length - item.object.name.length + name.index, name[0].length] } : {},
        ...body ? { definition: { line: definition.slice(0, body.index).split('\n').length, column: body.index - start + 1, preview: definition.slice(start, end), range: [body.index - start, body[0].length], before: false, after: false, matches: 1, cut: false } } : {} }]
    })
    return { hits, total: hits.length, partial: false, elapsedMs: 1, index: indexStatus(true) }
  }
  // This UI fixture replaces the request owner, so its verified receipts are acknowledged within the same fixture.
  ipcMain.removeHandler('varia:connections-accept')
  ipcMain.handle('varia:connections-accept', () => ok({ accepted: true, retained: true }))
  ipcMain.removeHandler('varia:request')
  ipcMain.handle('varia:request', async (_event, method, params, context) => {
    stub.calls.push({ method, params: method === 'connections.connect' ? { server: params.server } : params })
    switch (method) {
      case 'system.health': return ok({ protocolVersion: 2, runtime: 'stub', platform: process.platform, smoVersion: 'stub', sqlClientVersion: 'stub', sqliteVersion: '3.0.0' })
      case 'connections.connect': {
        const principalId = params.authentication.startsWith('entra') ? 'entra:11111111-1111-1111-1111-111111111111:22222222-2222-2222-2222-222222222222' : 'sid:01020304'
        const info = { id: crypto.randomUUID(), server: params.server, database: params.database || 'master', serverVersion: '16.00.4135', productVersion: '16.0.4135.4', login: 'sa', engineEdition: 3, generation: 1,
          targetId: context?.targetId ?? crypto.randomUUID(), principalId, authentication: { principal: { provider: 'sqlserver', authentication: params.authentication, id: principalId } } }
        stub.connections[info.id] = info
        return ok(info)
      }
      case 'connections.disconnect': delete stub.connections[params.connectionId]; return ok({ disconnected: true })
      case 'databases.list': return ok([{ name: 'master', isSystem: true, isSnapshot: false }, { name: 'AppData', isSystem: false, isSnapshot: false }])
      case 'explorer.children': return children(params)
      case 'explorer.index': return ok({ status: indexStatus(params.definitions !== false), elapsedMs: 1 })
      case 'explorer.search':
        if (stub.holdSearch) await new Promise(resolve => { stub.held.set(params.requestId, resolve) })
        return ok(search(params))
      // A login's facts and lists, as the backend reads them on the server (Peek P4).
      case 'explorer.peek': if (params.target.kind === 'login') return ok({
        facts: { loginType: 'SQL Server authentication', created: '2024-01-02T03:04:05', modified: '2024-02-03T04:05:06', defaultDatabase: 'master', defaultLanguage: 'us_english',
          disabled: false, connectDenied: false, enforcePolicy: true, enforceExpiration: false },
        lists: { serverRoles: { rows: [['sysadmin', true]] }, userMapping: { rows: [['AppData', 'dbo', 'dbo']], unread: 1 } },
        elapsedMs: 1
      })
      return ok({
        facts: { schema: params.target.schema ?? null, created: '2024-01-02T03:04:05', modified: '2024-02-03T04:05:06', systemObject: false, replicated: false, lockEscalation: 'TABLE',
          memoryOptimized: false, temporal: 'NON_TEMPORAL_TABLE', ledger: 'NON_LEDGER_TABLE', rowCount: 12345, dataSpace: 2048, indexSpace: 64, filegroup: 'PRIMARY', textFilegroup: null,
          partitioned: false, compression: 'NONE' },
        // A table's or view's Columns list (and a table's Indexes & keys list) comes with its facts.
        ...params.target.kind === 'table' || params.target.kind === 'view' ? { lists: { columns: { rows: params.target.name === 'Orders'
          ? [['Id', 'int', false, 'PK', '1, 1', null, null, '[Id] int IDENTITY(1,1) NOT NULL'], ['CustomerName', 'nvarchar(50)', true, null, null, null, "(N'')", "[CustomerName] nvarchar(50) NULL DEFAULT (N'')"]]
          : [['Id', 'int', false, null, null, null, null, '[Id] int NOT NULL']] },
          ...params.target.kind === 'table' ? { tableObjects: { rows: params.target.name === 'Orders'
            ? [['Primary key', 'PK_Orders', 'Clustered ([Id])', 'Active']] : [] } } : {} } } : {},
        // A module's text comes with its facts, as the backend reads it from sys.sql_modules (Peek's followed view has its own).
        ...(() => {
          const definition = searchObjects.find(item => item.object.kind === params.target.kind && item.object.name === params.target.name)?.definition
            ?? (params.target.kind === 'view' ? 'CREATE VIEW dbo.vOrders AS SELECT Id FROM dbo.Orders' : undefined)
          return definition ? { definition } : {}
        })(),
        elapsedMs: 1
      })
      case 'explorer.peekDependencies': return ok(params.target.kind === 'view' ? { uses: [{ name: 'Orders', schema: 'dbo', kind: 'table' }], usedBy: [], elapsedMs: 1 }
        : { uses: [{ name: 'Customers', schema: 'dbo', database: 'Crm' }], usedBy: [{ name: 'OrderLines', schema: 'dbo', kind: 'table', foreignKey: true }, { name: 'vOrders', schema: 'dbo', kind: 'view' }], elapsedMs: 1 })
      // View Dependencies: what depends on dbo.Orders is a view (which depends on Orders again: a cycle) and a foreign key; Orders
      // depends on another database's table.
      case 'explorer.dependencies': return ok(params.direction === 'uses'
        ? { items: params.target.name === 'Orders' ? [{ name: 'Customers', schema: 'dbo', database: 'Crm' }] : [{ name: 'Orders', schema: 'dbo', kind: 'table', type: 'U' }], elapsedMs: 1 }
        : { items: params.target.name === 'Orders' ? [{ name: 'OrderLines', schema: 'dbo', kind: 'table', type: 'U', foreignKey: true }, { name: 'vOrders', schema: 'dbo', kind: 'view', type: 'V', schemaBound: true }]
          : params.target.name === 'vOrders' ? [{ name: 'Orders', schema: 'dbo', kind: 'table', type: 'U' }] : [], elapsedMs: 1 })
      case 'tables.columns': return ok({ columns: [{ name: 'Id', dataType: 'int' }, { name: 'CustomerName', dataType: 'nvarchar' }], truncated: false })
      case 'actions.describe': if (params.dialog === 'tableProperties') return ok({
        tableProperties: {
          general: { name: params.target.name ?? 'Orders', schema: params.target.schema ?? 'dbo', created: '2024-01-02T03:04:05.000', modified: '2024-02-03T04:05:06.000', systemObject: false, ansiNulls: true, replicated: false, lockEscalation: 'TABLE', memoryOptimized: false, fileTable: false, external: false, id: 901 },
          storage: { rowCount: 12345, dataSpaceKb: 2048, indexSpaceKb: 64, compression: 'NONE', filegroup: 'PRIMARY', partitioned: false, partitions: [{ number: 1, rows: 12345, compression: 'NONE', filegroup: 'PRIMARY' }], partitionsTruncated: false },
          changeTracking: { databaseEnabled: true, enabled: false, trackColumnsUpdated: false, primaryKey: true },
          permissions: [], permissionsTruncated: false, securityPredicates: [], securityPredicatesTruncated: false,
          extendedProperties: [], extendedPropertiesTruncated: false, level: 16
        },
        elapsedMs: 1
      })
      return { ok: false, error: 'Unsupported stub operation.' }
      case 'scripting.script': return ok({ text: `CREATE TABLE [${params.targets[0].schema}].[${params.targets[0].name}](\n\t[Id] [int] NOT NULL\n)\nGO\n`, database: params.targets[0].database ?? 'master', warnings: [], commands: 1, elapsedMs: 1 })
      case 'query.session.close': return ok({ closed: true })
      case 'query.session.state': return ok({ transactionCount: 0, checked: true })
      case 'query.execute': {
        const summary = {
          resultSets: [], discardedResultSets: 0, messages: [{ text: `Executed in ${params.database}`, kind: 'info' }], recordsAffected: -1, elapsedMs: 1, status: 'completed', completedBatches: 1, totalBatches: 1,
          database: params.database, messagesTruncated: false, budget: { usedBytes: 0, globalBytes: 1, queryBytes: 1, generation: 1, seq: 1 }
        }
        // Peek's Preview Rows (one result set of at most 10 rows): the first run fails, so the smoke walks Retry; later ones store ten
        // synthetic rows with the backend's test hooks, which the real results grid then reads through the results port.
        if (params.maxResultSets !== 1 || params.maxRows !== 10) return ok(summary)
        if (stub.calls.filter(call => call.method === 'query.execute' && call.params.maxRows === 10).length === 1)
          return ok({ ...summary, status: 'failed', messages: [], error: { code: 'SQL_ERROR', message: 'Query timeout expired.', batchNumber: 1, iteration: 1 } })
        return ok({ ...summary, messages: [], resultSets: [await globalThis.__variaTest.synthesize('W1', 10)] })
      }
      default: return { ok: false, error: 'Unsupported stub operation.' }
    }
  })
  ipcMain.removeHandler('varia:explorer-cancel')
  ipcMain.handle('varia:explorer-cancel', async (_event, { requestIds }) => {
    stub.cancels.push(...requestIds)
    for (const id of requestIds) { const resolve = stub.held.get(id); if (resolve) { stub.held.delete(id); resolve(true) } }
    return ok({ cancelled: requestIds.length })
  })
}
