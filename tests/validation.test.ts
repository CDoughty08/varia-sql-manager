import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { bigQuerySetDefaultDatasetParams, bigQuerySetDefaultDatasetResultSchema, bigQuerySetDefaultDatasetSchema, connectionAcceptSchema, connectionCancelSchema, connectionPruneSchema, requestSchemas, resultsCopyRequestSchema, resultsSaveRequestSchema, validateRequest, validateResult } from '../src/main/validation'
import { jumpLookupLimits, languageHydrateLimits } from '../src/shared/language-lookup'
import { connectContext } from '../src/main/connection-requests'
import { jobProgressSchema, portRequestSchema, queryEventSchema, queryResultSchema, sessionCloseResultSchema } from '../src/shared/ipc/port-messages'
import { explorerCancelParamsSchema } from '../src/shared/explorer/schema'
import { deadlineFor, mainOnlyMethods, methodAllows, methodPolicies, methodProviders, providerParamMethods, requestProvider } from '../src/shared/ipc/methods'
import { scriptCancelSchema } from '../src/shared/scripting/schema'
import { actionCancelSchema, type ActionDescribeRequest } from '../src/shared/actions/schema'
import { defaultScriptingOptions } from '../src/shared/scripting/options'
import { limits } from '../src/shared/ipc/wire/protocol'
import { ssisHostMethods, ssisHostSensitiveMethods, ssisHostSensitiveResponseMethods } from '../src/shared/ssis-host/methods'
import { scriptLangMethods } from '../src/shared/ssis-lang-host/methods'
import { readdirSync } from 'node:fs'

describe('IPC validation', () => {
  it('rejects arbitrary or inherited backend method names', () => {
    for (const method of ['shell.execute', 'toString', '__proto__']) expect(() => validateRequest(method, {})).toThrow('Unsupported backend method')
  })
  it('rejects extra connection string fields and invalid authentication', () => {
    const valid = { server: 'localhost', database: 'master', authentication: 'windows', trustServerCertificate: false }
    expect(validateRequest('connections.connect', valid)).toEqual(valid)
    expect(() => validateRequest('connections.connect', { ...valid, connectionString: 'unexpected' })).toThrow('Invalid request')
    expect(() => validateRequest('connections.connect', { ...valid, authentication: 'sql' })).toThrow('Invalid request')
  })
  it('enforces the query timeout, ID, and row limits', () => {
    const valid = { connectionId: crypto.randomUUID(), sessionId: crypto.randomUUID(), queryId: crypto.randomUUID(), database: 'master', sql: 'SELECT 1', maxRows: 1000, timeoutSeconds: 30 }
    expect(validateRequest('query.execute', valid)).toEqual(valid)
    expect(validateRequest('query.execute', { ...valid, timeoutSeconds: 0 })).toMatchObject({ timeoutSeconds: 0 })
    expect(validateRequest('query.execute', { ...valid, includeActualPlan: true })).toMatchObject({ includeActualPlan: true })
    expect(() => validateRequest('query.execute', { ...valid, includeActualPlan: 'true' })).toThrow('Invalid request')
    // maxRows 0 stores up to the memory budget only; maxResultSets keeps 1 to 1000 result sets.
    // stopOnError (SQLCMD's :on error exit) is an optional boolean; without it the next batch runs after an error.
    for (const patch of [{ maxRows: 0 }, { maxRows: 2 ** 31 - 1 }, { maxResultSets: 1 }, { maxResultSets: 1000 }, { maxTextChars: 1 }, { maxTextChars: 2_097_152 }, { maxDocumentChars: 1 }, { maxDocumentChars: 4_194_304 }, { maxBinaryBytes: 1 }, { maxBinaryBytes: 4_194_304 }, { stopOnError: true }, { stopOnError: false }, { discardResults: true }, { discardResults: false }]) expect(validateRequest('query.execute', { ...valid, ...patch })).toEqual({ ...valid, ...patch })
    for (const patch of [{ maxRows: -1 }, { maxRows: 2 ** 31 }, { maxRows: 1.5 }, { maxResultSets: 0 }, { maxResultSets: 1001 }, { maxTextChars: 0 }, { maxTextChars: 2_097_153 }, { maxTextChars: 1.5 }, { maxDocumentChars: 0 }, { maxDocumentChars: 4_194_305 }, { maxBinaryBytes: 0 }, { maxBinaryBytes: 4_194_305 }, { timeoutSeconds: -1 }, { timeoutSeconds: 86401 }, { queryId: 'invalid' }, { sessionId: 'invalid' }, { startLine: 0 }, { sql: '' }, { stopOnError: 'true' }, { stopOnError: 1 }, { stopOnError: null }, { discardResults: 'true' }, { discardResults: 1 }]) expect(() => validateRequest('query.execute', { ...valid, ...patch })).toThrow('Invalid request')
  })
  it('passes identifiers verbatim and explains oversized scripts', () => {
    const connectionId = crypto.randomUUID()
    const table = { connectionId, database: ' padded ', schema: 'dbo', name: 'Orders' }
    expect(validateRequest('tables.columns', table)).toEqual(table)
    expect(() => validateRequest('tables.columns', { ...table, database: '   ' })).toThrow('Invalid request')
    // IPC can deliver a cloneable non-string whose property key coerces to a real method name.
    expect(() => validateRequest(['tables.columns'] as unknown as string, table)).toThrow('Unsupported backend method')
    const query = { connectionId, sessionId: crypto.randomUUID(), queryId: crypto.randomUUID(), database: 'master', sql: 'x'.repeat(1_000_001), maxRows: 1000, timeoutSeconds: 30 }
    expect(() => validateRequest('query.execute', query)).toThrow('too large to execute')
  })
  it('takes a table\'s columns by connection, database, schema, and name only', () => {
    const valid = { connectionId: crypto.randomUUID(), database: 'AppData', schema: 'dbo', name: "Order ]Lines'" }
    expect(validateRequest('tables.columns', valid)).toEqual(valid)
    for (const patch of [{ name: '' }, { name: ' ' }, { schema: 'x'.repeat(129) }, { database: '' }, { connectionId: 'server-a' }, { sql: 'SELECT 1' }]) {
      expect(() => validateRequest('tables.columns', { ...valid, ...patch }), JSON.stringify(patch)).toThrow('Invalid request')
    }
    expect(validateRequest('tables.columns', { ...valid, name: 'x'.repeat(128) })).toMatchObject({ name: 'x'.repeat(128) })
  })
  it('rejects the v1 catalog and table script methods that Object Explorer and Script As replaced', () => {
    const connectionId = crypto.randomUUID()
    expect(() => validateRequest('tables.list', { connectionId, database: 'master' })).toThrow('Unsupported backend method')
    expect(() => validateRequest('server.objects.list', { connectionId, kind: 'logins' })).toThrow('Unsupported backend method')
    expect(() => validateRequest('tables.script', { connectionId, database: 'master', schema: 'dbo', name: 'Orders' })).toThrow('Unsupported backend method')
    for (const method of ['tables.list', 'server.objects.list', 'tables.script']) expect(Object.hasOwn(methodPolicies, method), method).toBe(false)
  })
  it('takes Object Explorer loads only in their strict catalogue shape', () => {
    const connectionId = crypto.randomUUID(), requestId = crypto.randomUUID()
    const valid = { connectionId, requestId, node: { type: 'folder', owner: { kind: 'database', name: ' Sales ' }, folder: 'tables' }, pageSize: 2000, filter: { name: { op: 'contains', value: '50%_' } } }
    expect(validateRequest('explorer.children', valid)).toEqual(valid)
    for (const patch of [
      { node: { type: 'folder', owner: { kind: 'server' }, folder: 'tables' } }, { node: { type: 'object', object: { kind: 'table', database: 'x', name: 'y' } } },
      { requestId: 'r1' }, { pageSize: 2001 }, { cursor: 'v1.logins.AQ' }, { filter: { owner: { op: 'equals', value: 'dbo' }, created: { op: 'between', value: '2020-01-01' } } },
      { sql: 'SELECT 1' }, { node: { type: 'object', object: { kind: 'server' } }, subtype: 'history' }
    ]) expect(() => validateRequest('explorer.children', { ...valid, ...patch }), JSON.stringify(patch)).toThrow('Invalid request')
    // Loads run on the explorer lane under the backend's own gates; main keeps the default 45 s deadline.
    // BigQuery's tree loads through the same method.
    expect(methodPolicies['explorer.children']).toEqual({ kind: 'unary', lane: 'explorer', deadlineMs: 45_000, providers: ['sqlserver', 'bigquery'] })
    // Cancellation is main's own channel (varia:explorer-cancel), not a backend method.
    expect(() => validateRequest('explorer.cancel', { requestIds: [requestId] })).toThrow('Unsupported backend method')
    expect(explorerCancelParamsSchema.parse({ requestIds: [requestId] })).toEqual({ requestIds: [requestId] })
    for (const params of [{ requestIds: [] }, { requestIds: [requestId, requestId] }, { requestIds: Array.from({ length: 257 }, () => crypto.randomUUID()) }, { requestIds: ['x'] }, { requestIds: [requestId], extra: 1 }])
      expect(explorerCancelParamsSchema.safeParse(params).success, JSON.stringify(params).slice(0, 80)).toBe(false)
  })
  it('takes Script As requests for one scriptable object, a verb it offers, and every option', () => {
    const valid = { connectionId: crypto.randomUUID(), requestId: crypto.randomUUID(), targets: [{ kind: 'view', database: 'Sales', schema: 'dbo', name: ' v]1 ' }], verb: 'alter', options: defaultScriptingOptions }
    expect(validateRequest('scripting.script', valid)).toEqual(valid)
    expect(validateRequest('scripting.script', { ...valid, targets: [{ kind: 'trigger', database: 'd', name: 't', parent: { kind: 'view', schema: 'dbo', name: 'v' } }] })).toBeTruthy()
    const { scriptOwner: _, ...missing } = defaultScriptingOptions
    for (const patch of [
      { targets: [] }, { targets: [valid.targets[0], valid.targets[0]] }, { targets: [{ ...valid.targets[0], name: 'x'.repeat(129) }] }, { targets: [{ ...valid.targets[0], name: 'a\u0000b' }] },
      { targets: [{ kind: 'certificate', database: 'd', name: 'c' }] }, { targets: [{ kind: 'column', database: 'd', name: 'c', parent: { kind: 'table', schema: 'dbo', name: 't' } }] },
      { targets: [{ kind: 'index', database: 'd', name: 'i', parent: { kind: 'tableType', schema: 'dbo', name: 't' } }] }, { verb: 'execute' }, { verb: 'Create' },
      { options: missing }, { options: { ...defaultScriptingOptions, extra: true } }, { options: { ...defaultScriptingOptions, targetServerVersion: '120' } }, { options: { ...defaultScriptingOptions, includeHeaders: 'true' } },
      { requestId: 'r1' }, { extra: 1 }
    ]) expect(() => validateRequest('scripting.script', { ...valid, ...patch }), JSON.stringify(patch).slice(0, 80)).toThrow('Invalid request')
    // SMO can run for a while: a 60 s deadline around the backend's own 55 s budget, on the metadata lane.
    expect(methodPolicies['scripting.script']).toEqual({ kind: 'unary', lane: 'metadata', deadlineMs: 60_000, providers: ['sqlserver', 'bigquery'] })
    // Cancellation is main's own channel (varia:scripting-cancel), not a backend method.
    expect(() => validateRequest('scripting.cancel', { requestIds: [valid.requestId] })).toThrow('Unsupported backend method')
    expect(scriptCancelSchema.parse({ requestIds: [valid.requestId] })).toEqual({ requestIds: [valid.requestId] })
    for (const params of [{ requestIds: [] }, { requestIds: [valid.requestId, valid.requestId] }, { requestIds: Array.from({ length: 65 }, () => crypto.randomUUID()) }, { requestIds: ['x'] }, { requestIds: [valid.requestId], extra: 1 }])
      expect(scriptCancelSchema.safeParse(params).success, JSON.stringify(params).slice(0, 80)).toBe(false)
  })
  it('takes object action requests for kinds that offer the action, with names used verbatim', () => {
    const target = { kind: 'table', database: 'Sales', schema: 'dbo', name: ' o]1 ' }
    const ids = { connectionId: crypto.randomUUID(), requestId: crypto.randomUUID() }
    const rename = { action: 'rename', ...ids, target, newName: "q]'); DROP TABLE x; --" }, remove = { action: 'delete', ...ids, target, closeConnections: false, deleteHistory: false }
    const describe = { ...ids, dialog: 'deleteObject', target }
    const properties = { action: 'properties', ...ids, target: { kind: 'database', name: 'master' }, closeConnections: false, changes: { options: { autoUpdateStatistics: 'false' }, owner: ' o]1 ' } }
    expect(validateRequest('actions.execute', properties)).toEqual(properties)
    expect(validateRequest('actions.describe', { ...describe, dialog: 'databaseProperties', target: { kind: 'database', name: 'master' } })).toMatchObject({ dialog: 'databaseProperties' })
    expect(validateRequest('actions.execute', rename)).toEqual(rename)
    expect(validateRequest('actions.script', remove)).toEqual(remove)
    // A login's Delete runs only for the login Delete Object read (D4c); its script may leave the identity out.
    const removeLogin = { ...remove, target: { kind: 'login', name: 'AppUser' }, dropMappedUsers: true }
    expect(() => validateRequest('actions.execute', removeLogin)).toThrow('Invalid request')
    expect(validateRequest('actions.execute', { ...removeLogin, loginIdentity: { sid: '01', created: '2026-01-02T03:04:05.000' } })).toMatchObject({ loginIdentity: { sid: '01' } })
    expect(validateRequest('actions.script', removeLogin)).toEqual(removeLogin)
    expect(validateRequest('actions.describe', describe)).toEqual(describe)
    for (const [method, value] of [
      ['actions.execute', { ...rename, newName: ' o]1 ' }], ['actions.execute', { ...rename, newName: 'x'.repeat(129) }], ['actions.execute', { ...rename, closeConnections: false }],
      ['actions.execute', { ...remove, closeConnections: true }], ['actions.execute', { ...remove, target: { kind: 'login', name: '##MS_PolicyTsqlExecutionLogin##' } }], ['actions.execute', { ...remove, dropMappedUsers: true }], ['actions.execute', { ...remove, action: 'drop' }],
      ['actions.script', { ...rename, target: { kind: 'database', name: 'master' } }], ['actions.describe', { ...describe, dialog: 'loginProperties' }], ['actions.describe', { ...describe, dialog: 'databaseProperties' }],
      ['actions.describe', { ...describe, extra: 1 }], ['actions.execute', { ...properties, changes: {} }], ['actions.execute', { ...properties, changes: { options: { autoClose: 'yes' } } }],
      ['actions.execute', { ...properties, closeConnections: true }], ['actions.script', { ...properties, target }]
    ] as const) expect(() => validateRequest(method, value), JSON.stringify(value).slice(0, 80)).toThrow('Invalid request')
    // Take Offline and Bring Online (D3a): a user database, Drop All Active Connections only for Take Offline, and the identity the describe wrote.
    const database = { kind: 'database', name: "q]'); --" }, identity = { id: 7, created: '2026-01-02T03:04:05.678' }
    const takeOffline = { action: 'takeOffline', ...ids, target: database, dropConnections: false, identity }, bringOnline = { action: 'bringOnline', ...ids, target: database }
    expect(validateRequest('actions.execute', takeOffline)).toEqual(takeOffline)
    expect(validateRequest('actions.script', { ...takeOffline, dropConnections: true })).toMatchObject({ dropConnections: true })
    expect(validateRequest('actions.execute', bringOnline)).toEqual(bringOnline)
    for (const dialog of ['takeOffline', 'bringOnline']) expect(validateRequest('actions.describe', { ...ids, dialog, target: database })).toMatchObject({ dialog })
    for (const [method, value] of [
      ['actions.execute', { ...takeOffline, dropConnections: undefined }], ['actions.execute', { ...takeOffline, target: { kind: 'database', name: 'master' } }],
      ['actions.execute', { ...takeOffline, target }], ['actions.execute', { ...takeOffline, newName: 'x' }], ['actions.execute', { ...takeOffline, closeConnections: true }],
      ['actions.execute', { ...bringOnline, dropConnections: true }], ['actions.execute', { ...bringOnline, target: { kind: 'database', name: 'tempdb' } }],
      ['actions.execute', { ...takeOffline, identity: { ...identity, id: 0 } }], ['actions.execute', { ...bringOnline, identity: { ...identity, created: '2026-01-02T03:04:05' } }],
      ['actions.execute', { ...bringOnline, identity: { ...identity, created: identity.created + '\n' } }], ['actions.execute', { ...remove, dropConnections: true }],
      ['actions.execute', { ...rename, dropConnections: false }], ['actions.execute', { ...properties, dropConnections: false }],
      ['actions.describe', { ...ids, dialog: 'takeOffline', target }], ['actions.describe', { ...ids, dialog: 'bringOnline', target: { kind: 'database', name: 'msdb' } }]
    ] as const) expect(() => validateRequest(method, value), JSON.stringify(value).slice(0, 80)).toThrow('Invalid request')
    // A database's rename (D3c): closeConnections and the identity its describe read, on databases only; the describe of its facts likewise.
    const renameDatabase = { action: 'rename', ...ids, target: database, newName: 'b', closeConnections: true, identity }
    expect(validateRequest('actions.execute', renameDatabase)).toEqual(renameDatabase)
    expect(validateRequest('actions.script', { ...renameDatabase, closeConnections: false, identity: undefined })).toMatchObject({ closeConnections: false })
    expect(validateRequest('actions.describe', { ...ids, dialog: 'renameDatabase', target: database })).toMatchObject({ dialog: 'renameDatabase' })
    for (const [method, value] of [
      ['actions.execute', { ...rename, identity }], ['actions.execute', { ...renameDatabase, identity: { ...identity, id: 0 } }], ['actions.execute', { ...renameDatabase, dropConnections: true }],
      ['actions.execute', { ...renameDatabase, deleteHistory: false }], ['actions.execute', { ...renameDatabase, closeConnections: 'yes' }],
      ['actions.describe', { ...ids, dialog: 'renameDatabase', target }], ['actions.describe', { ...ids, dialog: 'renameDatabase', target: { kind: 'database', name: 'model' } }],
      ['actions.describe', { ...ids, dialog: 'renameDatabase', target: { kind: 'login', name: 'sa' } }]
    ] as const) expect(() => validateRequest(method, value), JSON.stringify(value).slice(0, 80)).toThrow('Invalid request')
    // Its reply carries the database's identity under the new name (MODIFY NAME gives it a new create_date), checked as a request's is.
    const renamedReply = { steps: [{ status: 'done', title: 'Rename' }], messages: [], elapsedMs: 1, identity }
    expect(validateResult('actions.execute', renamedReply)).toEqual(renamedReply)
    for (const bad of [{ ...identity, id: 0 }, { ...identity, created: '2026-01-02 03:04:05' }, { ...identity, extra: 1 }])
      expect(() => validateResult('actions.execute', { ...renamedReply, identity: bad }), JSON.stringify(bad)).toThrow()
    // Detach (D3b): both boxes, Detach while offline when the describe asked for it, and the identity; nothing else takes them.
    const detach = { action: 'detach', ...ids, target: database, dropConnections: true, updateStatistics: false, identity }
    expect(validateRequest('actions.execute', detach)).toEqual(detach)
    expect(validateRequest('actions.execute', { ...detach, detachOffline: true })).toMatchObject({ detachOffline: true })
    expect(validateRequest('actions.script', { ...detach, updateStatistics: true })).toMatchObject({ updateStatistics: true })
    expect(validateRequest('actions.describe', { ...ids, dialog: 'detachDatabase', target: database })).toMatchObject({ dialog: 'detachDatabase' })
    for (const [method, value] of [
      ['actions.execute', { ...detach, updateStatistics: undefined }], ['actions.execute', { ...detach, dropConnections: undefined }], ['actions.execute', { ...detach, target }],
      ['actions.execute', { ...detach, target: { kind: 'database', name: 'model' } }], ['actions.execute', { ...detach, newName: 'x' }], ['actions.execute', { ...detach, closeConnections: true }],
      ['actions.execute', { ...detach, detachOffline: 'yes' }], ['actions.execute', { ...detach, identity: { ...identity, id: 0 } }],
      ['actions.execute', { ...takeOffline, updateStatistics: false }], ['actions.execute', { ...bringOnline, detachOffline: true }], ['actions.execute', { ...remove, updateStatistics: true }],
      ['actions.describe', { ...ids, dialog: 'detachDatabase', target }], ['actions.describe', { ...ids, dialog: 'detachDatabase', target: { kind: 'database', name: 'tempdb' } }]
    ] as const) expect(() => validateRequest(method, value), JSON.stringify(value).slice(0, 80)).toThrow('Invalid request')
    // The table designer: describe and createTable take a database, SQL Server's own included; main refuses malformed designs.
    const design = { schema: 'dbo', name: "q]'); DROP TABLE x; --", columns: [{ name: 'Id', type: { system: 'int' }, allowNulls: false, identity: { seed: '1', increment: '1' } }], primaryKey: [0] }
    const createTable = { action: 'createTable', ...ids, target: { kind: 'database', name: 'master' }, design }
    expect(validateRequest('actions.execute', createTable)).toEqual(createTable)
    expect(validateRequest('actions.script', createTable)).toEqual(createTable)
    expect(validateRequest('actions.describe', { ...ids, dialog: 'tableDesigner', target: { kind: 'database', name: 'tempdb' } })).toMatchObject({ dialog: 'tableDesigner' })
    for (const [method, value] of [
      ['actions.execute', { ...createTable, target }], ['actions.execute', { ...createTable, newName: 'x' }], ['actions.execute', { ...createTable, design: { ...design, columns: [] } }],
      ['actions.execute', { ...createTable, design: { ...design, columns: [{ ...design.columns[0], allowNulls: true }] } }], ['actions.script', { ...createTable, design: { ...design, extra: 1 } }],
      ['actions.execute', { ...createTable, design: { ...design, columns: [{ ...design.columns[0], type: { system: 'varchar', length: 8001 } }] } }],
      ['actions.describe', { ...ids, dialog: 'tableDesigner', target }]
    ] as const) expect(() => validateRequest(method, value), JSON.stringify(value).slice(0, 80)).toThrow('Invalid request')
    // DDL runs on its own lane, without a deadline (Stop ends a lock wait); reads keep metadata deadlines around their budgets.
    // A long action (D1c) also lets a closing backend finish its cleanup (drainMs; tests/action-progress.test.ts).
    expect(methodPolicies['actions.execute']).toEqual({ kind: 'unary', lane: 'actions', deadlineMs: 0, sensitive: true, drainMs: expect.any(Function) })
    expect(methodPolicies['actions.describe']).toMatchObject({ kind: 'unary', lane: 'metadata' })
    expect(deadlineFor('actions.describe', describe as ActionDescribeRequest).deadlineMs).toBe(45_000)
    // The server file picker: one folder of the server, typed paths verbatim, a 15 s deadline around the backend's 10 s budget.
    const files = { ...ids, dialog: 'serverFiles', target: { kind: 'server' }, files: { purpose: 'backup', path: "\\\\files\\O'Brien ]] --\\", allFiles: true } }
    expect(validateRequest('actions.describe', files)).toEqual(files)
    expect(validateRequest('actions.describe', { ...files, files: { purpose: 'folder' } })).toEqual({ ...files, files: { purpose: 'folder' } })
    expect(validateRequest('actions.describe', { ...files, files: { purpose: 'database', path: '/var/opt/mssql/data/' } })).toBeTruthy()
    // A check of one path, for a typed name the listing does not show: a path, and no type filter.
    const exists = { ...files, files: { purpose: 'backup', path: 'D:\\Backups\\x.bak', exists: true } }
    expect(validateRequest('actions.describe', exists)).toEqual(exists)
    expect(deadlineFor('actions.describe', files as ActionDescribeRequest).deadlineMs).toBe(15_000)
    for (const value of [
      { ...files, files: undefined }, { ...describe, files: files.files }, { ...files, target }, { ...files, target: { kind: 'database', name: 'master' } },
      { ...files, files: { purpose: 'archive' } }, { ...files, files: { purpose: 'folder', allFiles: true } }, { ...files, files: { ...files.files, extra: 1 } },
      { ...files, files: { purpose: 'backup', path: 'Backups' } }, { ...files, files: { purpose: 'backup', path: 'C:\\*.bak' } }, { ...files, files: { purpose: 'backup', path: 'C:\\a\nb' } },
      { ...files, files: { purpose: 'backup', path: 'C:\\' + 'x'.repeat(258) } }, { ...files, files: { purpose: 'backup', path: '' } }, { ...files, files: { purpose: 'backup', path: 'C:\\\uD800' } },
      { ...files, files: { purpose: 'backup', exists: true } }, { ...files, files: { ...exists.files, allFiles: false } }, { ...files, files: { ...exists.files, exists: 'yes' } }
    ]) expect(() => validateRequest('actions.describe', value), JSON.stringify(value).slice(0, 120)).toThrow('Invalid request')
    expect(methodPolicies['actions.script']).toEqual({ kind: 'unary', lane: 'metadata', deadlineMs: 30_000 })
    // Stop is main's own channel (varia:actions-cancel), not a backend method.
    expect(() => validateRequest('actions.cancel', { requestIds: [ids.requestId] })).toThrow('Unsupported backend method')
    expect(actionCancelSchema.parse({ requestIds: [ids.requestId] })).toEqual({ requestIds: [ids.requestId] })
    for (const params of [{ requestIds: [] }, { requestIds: [ids.requestId, ids.requestId] }, { requestIds: Array.from({ length: 17 }, () => crypto.randomUUID()) }, { requestIds: ['x'] }, { requestIds: [ids.requestId], extra: 1 }])
      expect(actionCancelSchema.safeParse(params).success, JSON.stringify(params).slice(0, 80)).toBe(false)
  })
  it('validates results port requests strictly', () => {
    const read = { t: 'read', rid: 1, generation: 1, resultId: 1, firstRow: 0, maxRows: 65_536, credit: 16 * 1024 * 1024 }
    expect(portRequestSchema.parse(read)).toEqual(read)
    for (const message of [{ t: 'credit', rid: 2 ** 31 - 1, bytes: 1 }, { t: 'cancel', rid: 1 }, { t: 'close', rid: 1, generation: 3, resultIds: Array.from({ length: 1024 }, (_, index) => index + 1) }]) expect(portRequestSchema.safeParse(message).success).toBe(true)
    for (const message of [
      { ...read, extra: 1 }, { ...read, rid: 0 }, { ...read, rid: 2 ** 31 }, { ...read, generation: 0 }, { ...read, resultId: 2 ** 32 }, { ...read, firstRow: Number.MAX_SAFE_INTEGER + 1 },
      { ...read, maxRows: 0 }, { ...read, maxRows: 65_537 }, { ...read, credit: 65_535 }, { ...read, credit: 16 * 1024 * 1024 + 1 }, { ...read, firstRow: 1.5 },
      { t: 'credit', rid: 1, bytes: 0 }, { t: 'cancel', rid: 1, reason: 3 }, { t: 'close', rid: 1, generation: 1, resultIds: [] }, { t: 'close', rid: 1, generation: 1, resultIds: Array.from({ length: 1025 }, (_, index) => index + 1) },
      { t: 'invoke', rid: 1 }, null, 'read'
    ]) expect(portRequestSchema.safeParse(message).success, JSON.stringify(message)).toBe(false)
  })
  it('takes row size requests for 1 to 16,384 rows of one result, on the control lane, as C# bounds them', () => {
    const sizes = { t: 'rowBytes', rid: 1, generation: 1, resultId: 0xffffffff, firstRow: Number.MAX_SAFE_INTEGER, count: limits.rowSizes.maxRows }
    expect(portRequestSchema.parse(sizes)).toEqual(sizes)
    for (const message of [
      { ...sizes, count: 0 }, { ...sizes, count: limits.rowSizes.maxRows + 1 }, { ...sizes, count: 1.5 }, { ...sizes, firstRow: -1 }, { ...sizes, resultId: 0 }, { ...sizes, generation: 0 },
      { ...sizes, extra: 1 }, { t: 'rowBytes', rid: 1, generation: 1, resultId: 1, firstRow: 0 }
    ]) expect(portRequestSchema.safeParse(message).success, JSON.stringify(message)).toBe(false)
    expect(methodPolicies['results.rowBytes']).toMatchObject({ kind: 'unary', lane: 'control' })
    expect(readFileSync('backend/Varia.Backend/SqlService.cs', 'utf8')).toContain(`public const int MaxRowBytesRows = ${limits.rowSizes.maxRows.toLocaleString('en-US').replace(',', '_')};`)
  })
  it('takes a character column\'s collation in a descriptor only in its strict shape', () => {
    const column = { name: 'n', dataType: 'varchar', wire: 'text', nullable: true, collation: { lcid: 1041, sortId: 0, codePage: 932, utf8: false, options: 25 } }
    const descriptor = { resultId: 1, index: 0, batchNumber: 1, iteration: 1, kind: 'rows', columns: [column], rowsRead: 0, rowsStored: 0, rowsAvailable: 0, bytesStored: 0, truncatedCells: 0, state: 'open', incomplete: false }
    expect(queryEventSchema.safeParse({ type: 'resultSet.opened', descriptor }).success).toBe(true)
    expect(queryEventSchema.safeParse({ type: 'resultSet.opened', descriptor: { ...descriptor, columns: [{ ...column, collation: { lcid: 1033, sortId: 52, codePage: 1252, utf8: false, options: 1 | 2 | 8 | 16 | 16384 | 32768 } }] } }).success).toBe(true)
    for (const collation of [{ ...column.collation, extra: 1 }, { ...column.collation, options: 4 }, { ...column.collation, sortId: 256 }, { ...column.collation, codePage: 65536 }, { ...column.collation, utf8: 1 }, { lcid: 1033 }])
      expect(queryEventSchema.safeParse({ type: 'resultSet.opened', descriptor: { ...descriptor, columns: [{ ...column, collation }] } }).success, JSON.stringify(collation)).toBe(false)
  })
  it('validates query events from the backend strictly', () => {
    // A BigQuery job's start and end, with the session's tracked transaction; never a session id.
    const job = { type: 'query.job', jobId: 'job_abc', project: 'demo-project', location: 'US', state: 'running', auxiliary: false, transaction: 'open' }
    expect(queryEventSchema.safeParse(job).success).toBe(true)
    expect(queryEventSchema.safeParse({ ...job, location: undefined, state: 'done', transaction: 'unknown' }).success).toBe(true)
    for (const patch of [{ sessionId: 's' }, { state: 'pending' }, { transaction: 'maybe' }, { jobId: '' }, { jobId: 'j'.repeat(1025) }, { project: 'p'.repeat(129) }, { location: 'l'.repeat(65) }, { auxiliary: 'no' }])
      expect(queryEventSchema.safeParse({ ...job, ...patch }).success, JSON.stringify(patch).slice(0, 60)).toBe(false)
    // query.session.close's answer: a note's code is one of five, its message bounded.
    expect(sessionCloseResultSchema.safeParse({ closed: true, note: { code: 'outcomeUnknown', jobId: 'job_abc' } }).success).toBe(true)
    expect(sessionCloseResultSchema.safeParse({ closed: false }).success).toBe(true)
    for (const result of [{ closed: true, note: { code: 'other' } }, { closed: true, note: { code: 'abortFailed', message: 'x'.repeat(2002) } }, { closed: true, note: { code: 'abortFailed', extra: 1 } }, { closed: true, extra: 1 }, {}])
      expect(sessionCloseResultSchema.safeParse(result).success, JSON.stringify(result).slice(0, 60)).toBe(false)
    expect(queryEventSchema.safeParse({ type: 'messages', messages: [{ text: 'SQL error', kind: 'error', line: 16 }] }).success).toBe(true)
    for (const line of [0, -1, 1.5, 2_147_483_648, '16', null])
      expect(queryEventSchema.safeParse({ type: 'messages', messages: [{ text: 'SQL error', kind: 'error', line }] }).success).toBe(false)
    expect(queryEventSchema.safeParse({ type: 'messages', messages: [{ text: 'a', kind: 'info' }, { text: 'printed', kind: 'print' }, { text: 'Warning: Null value is eliminated by an aggregate or other SET operation.', kind: 'server' }, { text: 'Msg 8134, Level 16, State 1, Line 1\nDivide by zero error encountered.', kind: 'error' }] }).success).toBe(true)
    for (const messages of [[], ['a'], [{ text: 'a', kind: 'warning' }], [{ text: 'a', kind: 'info', extra: 1 }], [{ text: 'x'.repeat(1_000_001), kind: 'info' }]])
      expect(queryEventSchema.safeParse({ type: 'messages', messages }).success, JSON.stringify(messages).slice(0, 60)).toBe(false)
    expect(queryEventSchema.safeParse({ type: 'progress', completedBatches: 0, totalBatches: 1, batchNumber: 1, iteration: 1, results: [], extra: true }).success).toBe(false)
    const progressOf = (result: object) => queryEventSchema.safeParse({ type: 'progress', completedBatches: 0, totalBatches: 1, batchNumber: 1, iteration: 1, results: [{ resultId: 1, rowsRead: 9, rowsStored: 5, rowsAvailable: 5, bytesStored: 50, ...result }] }).success
    expect(progressOf({})).toBe(true)
    for (const truncated of ['rowLimit', 'queryBudget', 'globalBudget', 'systemMemory']) expect(progressOf({ truncated }), truncated).toBe(true)
    for (const truncated of ['', 'full', null, 1]) expect(progressOf({ truncated }), String(truncated)).toBe(false)
    expect(queryEventSchema.safeParse({ type: 'session.opened', spid: 51, login: 'reader' }).success).toBe(true)
    expect(queryEventSchema.safeParse({ type: 'session.opened', spid: 32768 }).success).toBe(false)
    expect(queryEventSchema.safeParse({ type: 'resultSet.opened', descriptor: { resultId: 1, generation: 1 } }).success).toBe(false)
  })
  it('accepts a summary with message entries and its completion time, and nothing looser', () => {
    const summary = {
      resultSets: [], discardedResultSets: 0, messages: [{ text: '(1 row affected)', kind: 'info' }], recordsAffected: 1, elapsedMs: 1, status: 'completed', completedBatches: 1, totalBatches: 1,
      database: 'master', messagesTruncated: false, budget: { usedBytes: 0, globalBytes: 1, queryBytes: 1, seq: 1 }, completedAt: '2026-10-09T12:34:56.1234567+02:00'
    }
    expect(queryResultSchema.safeParse(summary).success).toBe(true)
    // The session's smallint @@SPID, login name, and out-of-band transaction snapshot (never touching the user session by default).
    expect(queryResultSchema.safeParse({ ...summary, spid: 32767, login: 'x'.repeat(128), tranCount: 2, tranState: 'open', xactState: 'unknown', tranOpenedAt: 1_790_000_000_000 }).success).toBe(true)
    for (const patch of [{ transactionCount: 0 }, { spid: 32768 }, { spid: 1.5 }, { login: 'x'.repeat(129) }, { login: 1 }, { tranState: 'bad' }, { xactState: 'bad' }, { tranCount: -1 }])
      expect(queryResultSchema.safeParse({ ...summary, ...patch }).success, JSON.stringify(patch)).toBe(false)
    // The budget's seq orders it with the results.memory events; main adds the generation.
    for (const patch of [{ completedAt: undefined }, { completedAt: 'x'.repeat(41) }, { messages: ['(1 row affected)'] }, { budget: { usedBytes: 0, globalBytes: 1, queryBytes: 1 } },
      { budget: { usedBytes: 0, globalBytes: 1, queryBytes: 1, seq: 1, generation: 1 } }, { budget: { usedBytes: 0, globalBytes: 1, queryBytes: 1, seq: -1 } }])
      expect(queryResultSchema.safeParse({ ...summary, ...patch }).success, JSON.stringify(patch).slice(0, 60)).toBe(false)
  })
  it('ends a query session plainly, or with its transaction committed or rolled back', () => {
    const sessionId = crypto.randomUUID()
    for (const transaction of [undefined, 'commit', 'rollback']) expect(validateRequest('query.session.close', { sessionId, ...transaction ? { transaction } : {} })).toEqual({ sessionId, ...transaction ? { transaction } : {} })
    for (const params of [{ sessionId, transaction: 'save' }, { sessionId, transaction: null }, { sessionId, commit: true }]) expect(() => validateRequest('query.session.close', params)).toThrow()
    expect(deadlineFor('query.session.close', { sessionId, transaction: 'commit' }).deadlineMs).toBe(60_000)
    // Every close but a commit has 30 s, enough for a BigQuery session's wait for DONE and its abort.
    expect(deadlineFor('query.session.close', { sessionId, transaction: 'rollback' }).deadlineMs).toBe(30_000)
    expect(deadlineFor('query.session.close', { sessionId }).deadlineMs).toBe(30_000)
    // A BigQuery commit refused at quit keeps the session (abortOnRefusedCommit false); nothing else is accepted.
    expect(validateRequest('query.session.close', { sessionId, transaction: 'commit', abortOnRefusedCommit: false })).toEqual({ sessionId, transaction: 'commit', abortOnRefusedCommit: false })
    for (const abortOnRefusedCommit of ['false', 0, null]) expect(() => validateRequest('query.session.close', { sessionId, abortOnRefusedCommit })).toThrow()
  })
  it('accepts a selection first column for BigQuery error positions, within bounds', () => {
    const base = { connectionId: crypto.randomUUID(), sessionId: crypto.randomUUID(), queryId: crypto.randomUUID(), database: 'master', sql: 'SELECT 1', maxRows: 1000, timeoutSeconds: 30, startLine: 3 }
    expect(validateRequest('query.execute', { ...base, startColumn: 7 })).toMatchObject({ startColumn: 7 })
    for (const startColumn of [0, 1.5, 1_000_001, '7']) expect(() => validateRequest('query.execute', { ...base, startColumn })).toThrow()
  })
  it('reads a query session\'s transaction on the control lane, and supports query.transactionAction and probeTransactionFallback', () => {
    const sessionId = crypto.randomUUID(), connectionId = crypto.randomUUID()
    expect(validateRequest('query.session.state', { sessionId })).toEqual({ sessionId })
    expect(validateRequest('query.session.state', { sessionId, inspectXactState: true })).toEqual({ sessionId, inspectXactState: true })
    for (const params of [{}, { sessionId: 'tab-1' }, { sessionId, transaction: 'commit' }, { sessionId: 'x'.repeat(4096) }]) expect(() => validateRequest('query.session.state', params)).toThrow()
    expect(methodPolicies['query.session.state']).toMatchObject({ kind: 'unary', lane: 'control' })
    expect(deadlineFor('query.session.state', { sessionId })).toEqual({ deadlineMs: 5000, backstopMs: 10_000 })
    expect(validateRequest('query.transactionAction', { connectionId, sessionId, action: 'rollback' })).toEqual({ connectionId, sessionId, action: 'rollback' })
    expect(methodPolicies['query.transactionAction']).toMatchObject({ kind: 'unary', lane: 'control', deadlineMs: 60_000, providers: ['sqlserver', 'bigquery'] })
    const execBase = { connectionId, sessionId, queryId: crypto.randomUUID(), database: 'master', sql: 'SELECT 1', maxRows: 100, timeoutSeconds: 30, probeTransactionFallback: true }
    expect(validateRequest('query.execute', execBase)).toMatchObject({ probeTransactionFallback: true })
  })
  it('takes the shown results as at most limits.visibility.maxResults distinct ids with an ordered source, on the control lane', () => {
    const most = Array.from({ length: limits.visibility.maxResults }, (_, at) => at + 1), source = crypto.randomUUID()
    for (const visible of [[], [7], [0xffffffff], most]) expect(validateRequest('results.visibility', { source, seq: 1, visible })).toEqual({ source, seq: 1, visible })
    expect(validateRequest('results.visibility', { source, seq: 2 ** 31 - 1, visible: [] })).toEqual({ source, seq: 2 ** 31 - 1, visible: [] })
    for (const params of [{}, { source, seq: 1 }, { seq: 1, visible: [7] }, { source: 'tab-1', seq: 1, visible: [7] }, { source, visible: [7] }, { source, seq: 0, visible: [7] }, { source, seq: 2 ** 31, visible: [7] },
      { source, seq: 1.5, visible: [7] }, { source, seq: 1, visible: [0] }, { source, seq: 1, visible: [7, 7] }, { source, seq: 1, visible: [1.5] }, { source, seq: 1, visible: [-1] }, { source, seq: 1, visible: [2 ** 32] },
      { source, seq: 1, visible: ['7'] }, { source, seq: 1, visible: [...most, most.length + 1] }, { source, seq: 1, visible: [7], generation: 1 }])
      expect(() => validateRequest('results.visibility', params), JSON.stringify(params).slice(0, 80)).toThrow()
    expect(methodPolicies['results.visibility']).toEqual({ kind: 'unary', lane: 'control', deadlineMs: 10_000, providers: ['sqlserver', 'bigquery'] })
  })
  it('validates copy and save requests strictly', () => {
    const copy = { jobId: crypto.randomUUID(), generation: 1, resultId: 7, headers: true, parts: [{ rows: [[0, 9], [20, Number.MAX_SAFE_INTEGER]], columns: [[0, 0], [2, 4095]] }] }
    expect(resultsCopyRequestSchema.parse(copy)).toEqual(copy)
    const part = copy.parts[0]
    for (const patch of [
      { jobId: 'x' }, { generation: 0 }, { resultId: 2 ** 32 }, { headers: 'yes' }, { parts: [] }, { parts: Array.from({ length: 65 }, () => part) }, { extra: 1 },
      { parts: [{ ...part, rows: [[5, 4]] }] }, { parts: [{ ...part, rows: [[0, 9], [9, 12]] }] }, { parts: [{ ...part, rows: [[10, 12], [0, 2]] }] },
      { parts: [{ ...part, rows: [[0, Number.MAX_SAFE_INTEGER + 1]] }] }, { parts: [{ ...part, columns: [[0, 4096]] }] }, { parts: [{ ...part, columns: [] }] },
      { parts: [{ ...part, rows: Array.from({ length: 65 }, (_, i) => [2 * i, 2 * i]) }] }, { parts: [{ ...part, rows: [[0.5, 1]] }] }, { parts: [{ ...part, extra: 1 }] },
      // A sorted grid's view (results.view) is a backend id: a positive u32.
      { viewId: 0 }, { viewId: 2 ** 32 }, { viewId: 1.5 }, { viewId: '3' }
    ]) expect(resultsCopyRequestSchema.safeParse({ ...copy, ...patch }).success, JSON.stringify(patch).slice(0, 80)).toBe(false)
    expect(resultsCopyRequestSchema.parse({ ...copy, viewId: 3 })).toEqual({ ...copy, viewId: 3 })
    // A grid drawn transposed says so, and may name the column whose values head its fields: a column index, with it only.
    for (const turned of [{ transposed: true }, { transposed: false }, { transposed: true, headerColumn: 0 }, { transposed: true, headerColumn: limits.page.maxColumns - 1 }]) {
      expect(resultsCopyRequestSchema.parse({ ...copy, ...turned })).toEqual({ ...copy, ...turned })
      expect(resultsSaveRequestSchema.parse({ jobId: copy.jobId, generation: 1, resultId: 7, suggestedName: 'Query1-Result1', ...turned })).toMatchObject(turned)
    }
    for (const patch of [{ headerColumn: 0 }, { transposed: false, headerColumn: 0 }, { transposed: 'yes' }, { transposed: 1 }, { transposed: true, headerColumn: -1 }, { transposed: true, headerColumn: limits.page.maxColumns },
      { transposed: true, headerColumn: 1.5 }, { transposed: true, headerColumn: '1' }, { transposed: true, headerColumn: null }]) {
      expect(resultsCopyRequestSchema.safeParse({ ...copy, ...patch }).success, JSON.stringify(patch)).toBe(false)
      expect(resultsSaveRequestSchema.safeParse({ jobId: copy.jobId, generation: 1, resultId: 7, suggestedName: 'Query1-Result1', ...patch }).success, JSON.stringify(patch)).toBe(false)
    }
    const save = { jobId: crypto.randomUUID(), generation: 1, resultId: 7, format: 'csv', suggestedName: 'Query1-Result1' }
    expect(resultsSaveRequestSchema.parse(save)).toEqual(save)
    expect(resultsSaveRequestSchema.safeParse({ ...save, format: undefined }).success).toBe(true)
    expect(resultsSaveRequestSchema.parse({ ...save, viewId: 3 })).toEqual({ ...save, viewId: 3 })
    for (const patch of [{ format: 'xml' }, { suggestedName: '' }, { suggestedName: 'x'.repeat(129) }, { path: '/tmp/x.csv' }, { generation: 2 ** 31 }, { viewId: 0 }, { viewId: -1 }])
      expect(resultsSaveRequestSchema.safeParse({ ...save, ...patch }).success, JSON.stringify(patch)).toBe(false)
    expect(jobProgressSchema.safeParse({ type: 'job.progress', rowsDone: 1, rowsTotal: 2, bytes: 3 }).success).toBe(true)
    expect(jobProgressSchema.safeParse({ type: 'job.progress', rowsDone: -1, rowsTotal: 2, bytes: 3 }).success).toBe(false)
  })
  it('keeps the methods only main sends out of every renderer and port schema', () => {
    for (const method of mainOnlyMethods) {
      expect(Object.hasOwn(requestSchemas, method), method).toBe(false)
      expect(() => validateRequest(method, {}), method).toThrow('Unsupported backend method')
      expect(portRequestSchema.safeParse({ t: method, rid: 1 }).success).toBe(false)
    }
    expect(methodPolicies['results.copy']).toMatchObject({ kind: 'stream', lane: 'results', deadlineMs: 120_000 })
    expect(methodPolicies['results.export']).toMatchObject({ kind: 'unary', lane: 'results', deadlineMs: 0 })
    // Help › Clear Entra ID Token Cache is main's, after its own confirmation: the renderer cannot clear the cache silently.
    expect(mainOnlyMethods).toContain('entra.cache.clear')
    expect(methodPolicies['entra.cache.clear']).toMatchObject({ kind: 'unary', lane: 'control', deadlineMs: 10_000 })
  })
  it('gives a Microsoft Entra MFA connect and Load databases 3 more minutes for the browser sign-in', () => {
    const options = { server: 'contoso.database.windows.net', database: '', authentication: 'entraMfa' as const, trustServerCertificate: false }
    expect(deadlineFor('connections.connect', options).deadlineMs).toBe(225_000)
    expect(deadlineFor('connections.connect', { ...options, authentication: 'entraDefault' }).deadlineMs).toBe(45_000)
    expect(deadlineFor('connections.connect', { ...options, advanced: { connectTimeout: 0 } }).deadlineMs).toBe(0)
    expect(deadlineFor('connections.connect', { ...options, advanced: { connectTimeout: 30 } }).deadlineMs).toBe(240_000)
    expect(deadlineFor('connections.databases', options).deadlineMs).toBe(225_000)
    expect(deadlineFor('connections.databases', { ...options, authentication: 'sql' }).deadlineMs).toBe(45_000)
    expect(methodPolicies['connections.databases']).toMatchObject({ lane: 'metadata', sensitive: true })
  })
  it('zeroes the same requests in the backend as in main (SqlService.SensitiveMethods), so a secret is never left in only one side\'s frame', () => {
    const source = readFileSync('backend/Varia.Backend/SqlService.cs', 'utf8')
    const match = /internal static readonly string\[\] SensitiveMethods = \[([^\]]*)\];/.exec(source)
    if (!match) throw new Error('SqlService.SensitiveMethods not found')
    const backend = [...match[1].matchAll(/"([^"]+)"/g)].map(item => item[1])
    const main = Object.entries(methodPolicies).filter(([, policy]) => (policy as { sensitive?: boolean }).sensitive).map(([method]) => method)
    expect(backend.sort()).toEqual(main.sort())
    expect(main).toContain('ssis.execute')
  })
  it('declares the same methods for both engines in the backend (Providers.BothMethods) as in main, and every other for SQL Server only', () => {
    const source = readFileSync('backend/Varia.Backend/Providers.cs', 'utf8')
    const both = /internal static readonly string\[\] BothMethods = \[([^\]]*)\];/.exec(source)
    const parameters = /internal static readonly string\[\] ParameterMethods = \[([^\]]*)\];/.exec(source)
    if (!both || !parameters) throw new Error('Providers.BothMethods or ParameterMethods not found')
    const names = (list: string) => [...list.matchAll(/"([^"]+)"/g)].map(item => item[1]).sort()
    const bigQueryOnly = /internal static readonly string\[\] BigQueryMethods = \[([^\]]*)\];/.exec(source)
    if (!bigQueryOnly) throw new Error('Providers.BigQueryMethods not found')
    const methods = Object.keys(methodPolicies) as (keyof typeof methodPolicies)[]
    const main = methods.filter(method => methodProviders(method).join() === 'sqlserver,bigquery')
    expect(names(both[1])).toEqual(main.sort())
    // BigQuery's own methods (Providers.BigQueryMethods), and no other combination.
    expect(names(bigQueryOnly[1])).toEqual(methods.filter(method => methodProviders(method).join() === 'bigquery').sort())
    // docs/ipc.md's Providers paragraph names each of them.
    const docs = readFileSync('docs/ipc.md', 'utf8')
    const paragraph = docs.slice(docs.indexOf('serve BigQuery alone (`Providers.BigQueryMethods`)') - 500, docs.indexOf('serve BigQuery alone (`Providers.BigQueryMethods`)'))
    expect(paragraph.length).toBe(500)
    expect(names(bigQueryOnly[1]).filter(method => !paragraph.includes('`' + method + '`') && !paragraph.includes('`' + method.replace(/^connections/, '') + '`'))).toEqual([])
    expect(methods.filter(method => !['sqlserver', 'sqlserver,bigquery', 'bigquery'].includes(methodProviders(method).join()))).toEqual([])
    expect(names(parameters[1])).toEqual([...providerParamMethods].sort())
    // Connect and disconnect serve both (connect by its options' provider); the pre-connect methods are BigQuery's alone.
    expect(main).toEqual(expect.arrayContaining(['connections.connect', 'connections.disconnect']))
    expect(methodProviders('bigquery.account')).toEqual(['bigquery'])
    expect(methodProviders('connections.preview')).toEqual(['sqlserver'])
    expect(main).not.toContain('plans.estimate')
    expect(main).toEqual(expect.arrayContaining(['system.health', 'query.execute', 'query.cancel', 'query.session.close', 'query.session.state', 'query.transactionAction', 'results.read', 'results.close', 'results.copy', 'results.export']))
  })
  it('resolves a request\'s provider as main can tell it, and refuses a method for another engine', () => {
    const providers = new Map([['bq-handle', 'bigquery' as const], ['sql-handle', 'sqlserver' as const]])
    const lookup = (id: string) => providers.get(id)
    expect(requestProvider('connections.connect', { server: 'a' }, lookup)).toBe('sqlserver')
    expect(requestProvider('connections.preview', { provider: 'bigquery' }, lookup)).toBe('bigquery')
    expect(requestProvider('databases.list', { connectionId: 'bq-handle' }, lookup)).toBe('bigquery')
    expect(requestProvider('databases.list', { connectionId: 'unknown' }, lookup)).toBeUndefined()
    expect(requestProvider('language.complete', { text: '', context: { providerId: 'sqlserver', connectionId: 'bq-handle' } }, lookup)).toBe('bigquery')
    expect(methodAllows('language.complete', 'bigquery')).toBe(false)
    expect(requestProvider('results.close', { resultIds: [1] }, lookup)).toBeUndefined()
    expect(methodAllows('connections.connect', 'bigquery')).toBe(true)
    expect(methodAllows('connections.preview', 'bigquery')).toBe(false)
    expect(methodAllows('bigquery.projects', 'sqlserver')).toBe(false)
    expect(methodAllows('bigquery.connectionProjects', 'bigquery')).toBe(true)
    expect(methodAllows('bigquery.connectionProjects', 'sqlserver')).toBe(false)
    expect(requestProvider('bigquery.connectionProjects', { connectionId: 'bq-handle' }, lookup)).toBe('bigquery')
    expect(requestProvider('bigquery.account', { authentication: 'gcloud' }, lookup)).toBeUndefined()
    // Load datasets and the query tab's dataset box use the database methods for BigQuery too.
    expect(methodAllows('databases.list', 'bigquery')).toBe(true)
    expect(methodAllows('connections.databases', 'bigquery')).toBe(true)
    expect(methodAllows('databases.list', 'sqlserver')).toBe(true)
    expect(methodAllows('results.close', 'bigquery')).toBe(true)
    // Main cannot tell: C# checks.
    expect(methodAllows('explorer.children', undefined)).toBe(true)
    // Connect and Load databases take either engine's options (main adds BigQuery's credential); the others stay SQL Server's.
    const options = { server: 'sql.example', database: '', authentication: 'windows', trustServerCertificate: false }
    const bigQuery = { provider: 'bigquery', project: 'my-project-1', authentication: 'gcloud' }
    expect(() => validateRequest('connections.connect', { ...options, provider: 'sqlserver' })).not.toThrow()
    expect(() => validateRequest('connections.connect', bigQuery)).not.toThrow()
    // The renderer can never supply credential material, a key file path, or SQL Server's fields on BigQuery's branch.
    expect(() => validateRequest('connections.connect', { ...bigQuery, credential: { source: 'adc', json: '{}' } })).toThrow()
    expect(() => validateRequest('connections.connect', { ...bigQuery, authentication: 'serviceAccountKey', keyFile: 'C:/keys/sa.json' })).toThrow()
    expect(() => validateRequest('connections.connect', { ...bigQuery, server: 'sql.example' })).toThrow()
    expect(() => validateRequest('connections.databases', bigQuery)).not.toThrow()
    expect(() => validateRequest('connections.databases', { ...bigQuery, credential: { source: 'adc', json: '{}' } })).toThrow()
    expect(() => validateRequest('connections.preview', bigQuery)).toThrow()
  })
  it('takes the Connect dialog\'s context, with the request id Stop uses, only for connect, Load databases, and changePassword', () => {
    const requestId = crypto.randomUUID()
    for (const method of ['connections.connect', 'connections.databases', 'connections.changePassword']) expect(connectContext(method, { requestId, remember: false })).toEqual({ requestId, remember: false })
    for (const method of ['connections.preview', 'explorer.children', 'query.execute']) expect(() => connectContext(method, { requestId }), method).toThrow('Invalid request.')
    expect(() => connectContext('connections.connect', { requestId: 'not-a-uuid' })).toThrow('Invalid request.')
    expect(() => connectContext('connections.connect', requestId)).toThrow('Invalid request.')
  })
  it('validates connections.changePassword strictly with SQL-only auth, max lengths, sensitive policy and bounded deadline', () => {
    const base = { server: 'localhost', database: 'master', authentication: 'sql' as const, username: 'reader', password: 'old', trustServerCertificate: false, encrypt: 'mandatory' as const }
    const valid = { options: base, newPassword: 'New#Password1' }
    expect(validateRequest('connections.changePassword', valid)).toEqual(valid)
    expect(validateRequest('connections.changePassword', { options: { ...base, password: '' }, newPassword: 'x'.repeat(128) })).toMatchObject({ newPassword: 'x'.repeat(128) })
    for (const bad of [
      { options: { ...base, authentication: 'windows' }, newPassword: 'New#1' },
      { options: { ...base, authentication: 'entraPassword' }, newPassword: 'New#1' },
      { options: { provider: 'bigquery', project: 'my-project-1', authentication: 'gcloud' }, newPassword: 'New#1' },
      { options: base, newPassword: '' },
      { options: base, newPassword: 'x'.repeat(129) },
      { options: { ...base, server: 's'.repeat(257) }, newPassword: 'New#1' },
      { options: { ...base, username: 'u'.repeat(129) }, newPassword: 'New#1' },
      { options: { ...base, password: 'p'.repeat(1025) }, newPassword: 'New#1' },
      { ...valid, extra: true }
    ]) expect(() => validateRequest('connections.changePassword', bad), JSON.stringify(bad).slice(0, 80)).toThrow('Invalid request')
    expect(validateResult('connections.changePassword', { changed: true })).toEqual({ changed: true })
    for (const bad of [{}, { changed: 'yes' }, { changed: true, extra: 1 }]) expect(() => validateResult('connections.changePassword', bad)).toThrow('invalid answer')
    expect(methodPolicies['connections.changePassword']).toMatchObject({ kind: 'unary', lane: 'metadata', sensitive: true })
    expect(methodProviders('connections.changePassword')).toEqual(['sqlserver'])
    expect(deadlineFor('connections.changePassword', valid).deadlineMs).toBe(45_000)
    expect(deadlineFor('connections.changePassword', { ...valid, options: { ...base, advanced: { connectTimeout: 0 } } }).deadlineMs).toBe(45_000)
    expect(deadlineFor('connections.changePassword', { ...valid, options: { ...base, advanced: { connectTimeout: 30 } } }).deadlineMs).toBe(60_000)
  })
  it('cancels connects by 1 to 16 request ids', () => {
    const ids = (count: number) => Array.from({ length: count }, () => crypto.randomUUID())
    expect(connectionCancelSchema.safeParse({ requestIds: ids(1) }).success).toBe(true)
    expect(connectionCancelSchema.safeParse({ requestIds: ids(16) }).success).toBe(true)
    for (const value of [{ requestIds: [] }, { requestIds: ids(17) }, { requestIds: ['stop'] }, { requestIds: ids(1), all: true }, ids(1)]) expect(connectionCancelSchema.safeParse(value).success, JSON.stringify(value).slice(0, 40)).toBe(false)
  })
  it('bounds and strictly validates connection receipt acknowledgement and target pruning', () => {
    const id = crypto.randomUUID()
    expect(connectionAcceptSchema.parse({ requestId: id })).toEqual({ requestId: id })
    for (const value of [{ requestId: 'server' }, { requestId: id, retained: true }, id]) expect(connectionAcceptSchema.safeParse(value).success).toBe(false)
    expect(connectionPruneSchema.safeParse({ targetIds: [id] }).success).toBe(true)
    expect(connectionPruneSchema.safeParse({ targetIds: Array.from({ length: 200 }, () => crypto.randomUUID()) }).success).toBe(true)
    for (const value of [{ targetIds: [] }, { targetIds: ['server'] }, { targetIds: [id], force: true }, { targetIds: Array.from({ length: 201 }, () => id) }]) expect(connectionPruneSchema.safeParse(value).success).toBe(false)
  })
  it('validates explorer.index, bigquery.indexEstimate and bigquery.connectionProjects schemas strictly', () => {
    const connectionId = crypto.randomUUID(), requestId = crypto.randomUUID()
    expect(validateRequest('explorer.index', { connectionId, requestId, definitions: true, allProjects: true, starredProjects: ['varia-alpha', 'varia-beta'] }))
      .toEqual({ connectionId, requestId, definitions: true, allProjects: true, starredProjects: ['varia-alpha', 'varia-beta'] })
    for (const bad of [
      { connectionId, requestId, extraDetails: true }, { connectionId, requestId, allProjects: 'true' },
      { connectionId, requestId, starredProjects: ['Bad Project'] },
      { connectionId, requestId, starredProjects: Array.from({ length: 201 }, (_, i) => `varia-proj-${i}`) }
    ]) expect(() => validateRequest('explorer.index', bad), JSON.stringify(bad).slice(0, 80)).toThrow('Invalid request')

    expect(validateRequest('bigquery.indexEstimate', { connectionId, definitions: false, starredProjects: ['varia-alpha'] }))
      .toEqual({ connectionId, definitions: false, starredProjects: ['varia-alpha'] })
    for (const bad of [
      { connectionId, extraDetails: true }, { connectionId, starredProjects: ['Bad Project'] },
      { connectionId, starredProjects: Array.from({ length: 201 }, (_, i) => `varia-proj-${i}`) }
    ]) expect(() => validateRequest('bigquery.indexEstimate', bad), JSON.stringify(bad).slice(0, 80)).toThrow('Invalid request')

    expect(validateRequest('bigquery.connectionProjects', { connectionId })).toEqual({ connectionId })
    expect(validateRequest('bigquery.connectionProjects', { connectionId, pageToken: 'next-page-1' })).toEqual({ connectionId, pageToken: 'next-page-1' })
    expect(methodPolicies['bigquery.connectionProjects']).toEqual({ kind: 'unary', lane: 'metadata', deadlineMs: 30_000, providers: ['bigquery'] })
    for (const bad of [{}, { connectionId: 'not-a-uuid' }, { connectionId, pageToken: '' }, { connectionId, authentication: 'gcloud' }, { connectionId, extra: 1 }])
      expect(() => validateRequest('bigquery.connectionProjects', bad), JSON.stringify(bad).slice(0, 80)).toThrow('Invalid request')
    expect(validateResult('bigquery.connectionProjects', { projects: [{ id: 'varia-alpha', friendlyName: 'Alpha' }], nextPageToken: 'tok' }))
      .toEqual({ projects: [{ id: 'varia-alpha', friendlyName: 'Alpha' }], nextPageToken: 'tok' })

    // bigquery.setDefaultDataset is main's own: a reused BigQuery connect's other dataset, or none.
    expect(mainOnlyMethods).toContain('bigquery.setDefaultDataset')
    expect(methodPolicies['bigquery.setDefaultDataset']).toEqual({ kind: 'unary', lane: 'metadata', deadlineMs: 30_000, providers: ['bigquery'] })
    expect(bigQuerySetDefaultDatasetParams(connectionId, 'finance')).toEqual({ connectionId, dataset: 'finance' })
    expect(bigQuerySetDefaultDatasetParams(connectionId, undefined)).toEqual({ connectionId })
    expect(bigQuerySetDefaultDatasetParams(connectionId, '')).toEqual({ connectionId })
    for (const bad of [{ connectionId: 'not-a-uuid' }, { connectionId, dataset: '' }, { connectionId, dataset: 'not a dataset' }, { connectionId, dataset: 'd'.repeat(1025) }, { connectionId, project: 'varia-alpha' }])
      expect(bigQuerySetDefaultDatasetSchema.safeParse(bad).success, JSON.stringify(bad).slice(0, 80)).toBe(false)
    expect(bigQuerySetDefaultDatasetSchema.safeParse({ connectionId, dataset: 'd'.repeat(1024) }).success).toBe(true)
    expect(bigQuerySetDefaultDatasetResultSchema.parse({ dataset: '' })).toEqual({ dataset: '' })
    for (const bad of [{}, { dataset: 'not a dataset' }, { dataset: 'sales', location: 'EU' }]) expect(bigQuerySetDefaultDatasetResultSchema.safeParse(bad).success).toBe(false)
  })
  it('rejects an oversized array at its bound without one issue per element (GHSA-mrhx-c7xc-m3w5)', () => {
    const oversized = connectionCancelSchema.safeParse({ requestIds: Array.from({ length: 2000 }, () => null) })
    expect(oversized.success).toBe(false)
    expect(oversized.error?.issues).toEqual([expect.objectContaining({ code: 'too_big', path: ['requestIds'], maximum: 16 })])
    // Within the bound, each invalid element is still reported.
    const invalid = connectionCancelSchema.safeParse({ requestIds: [crypto.randomUUID(), null, 'stop'] })
    expect(invalid.success).toBe(false)
    expect(invalid.error?.issues.map(issue => issue.path)).toEqual([['requestIds', 1], ['requestIds', 2]])
  })
  it('validates language.lookup jump mode and language.hydrate strictly and mirrors C# limits', () => {
    const connectionId = crypto.randomUUID()
    expect(validateRequest('language.lookup', { connectionId, requests: [{ path: [], prefix: 'daily_rev', mode: 'jump', limit: 50, dataset: 'sales' }] }))
      .toEqual({ connectionId, requests: [{ path: [], prefix: 'daily_rev', mode: 'jump', limit: 50, dataset: 'sales' }] })
    for (const bad of [
      { path: ['varia-alpha'], prefix: 'da', mode: 'jump' },
      { path: [], prefix: 'd', mode: 'jump' },
      { path: [], prefix: '   ', mode: 'jump' },
      { path: [], prefix: 'a'.repeat(jumpLookupLimits.maxPrefixChars + 1), mode: 'jump' },
      { path: [], prefix: 'da', exact: true, mode: 'jump' },
      { path: [], prefix: 'da', limit: jumpLookupLimits.items + 1, mode: 'jump' },
      { path: [], prefix: 'da', dataset: 'sales' },
      { path: [], prefix: 'da', mode: 'fuzzy' }
    ]) expect(() => validateRequest('language.lookup', { connectionId, requests: [bad] }), JSON.stringify(bad)).toThrow('Invalid request')

    const validHydrate = {
      connectionId,
      targets: [
        { project: 'varia-alpha', dataset: 'sales', name: 'orders' },
        { project: 'bigquery-public-data', dataset: 'samples', name: 'shakespeare', kind: 'table', allowExternal: true },
        { project: 'varia-alpha', dataset: 'sales', name: 'to_cents', kind: 'routine' }
      ]
    }
    expect(validateRequest('language.hydrate', validHydrate)).toEqual(validHydrate)
    expect(methodPolicies['language.hydrate']).toEqual({ kind: 'unary', lane: 'metadata', deadlineMs: 15_000, providers: ['bigquery'] })
    expect(methodAllows('language.hydrate', 'bigquery')).toBe(true)
    expect(methodAllows('language.hydrate', 'sqlserver')).toBe(false)
    for (const bad of [
      { connectionId: 'not-a-uuid', targets: [{ project: 'varia-alpha', dataset: 'sales', name: 'orders' }] },
      { connectionId, targets: [] },
      { connectionId, targets: Array.from({ length: languageHydrateLimits.targets + 1 }, (_, i) => ({ project: 'varia-alpha', dataset: 'sales', name: `t_${i}` })) },
      { connectionId, targets: [{ project: 'Bad Project!', dataset: 'sales', name: 'orders' }] },
      { connectionId, targets: [{ project: 'varia-alpha', dataset: 'bad-dataset', name: 'orders' }] },
      { connectionId, targets: [{ project: 'varia-alpha', dataset: 'sales', name: 'bad`table' }] },
      { connectionId, targets: [{ project: 'varia-alpha', dataset: 'sales', name: 'bad-routine name', kind: 'routine' }] },
      { connectionId, targets: [{ project: 'varia-alpha', dataset: 'sales', name: 'a'.repeat(300), kind: 'routine' }] },
      { connectionId, targets: [{ project: 'varia-alpha', dataset: 'sales', name: 'orders', kind: 'view' }] },
      { connectionId, targets: [{ project: 'varia-alpha', dataset: 'sales', name: 'orders', extra: 1 }] }
    ]) expect(() => validateRequest('language.hydrate', bad), JSON.stringify(bad).slice(0, 80)).toThrow('Invalid request')

    expect(validateResult('language.hydrate', {
      outcomes: [
        { project: 'varia-alpha', dataset: 'sales', name: 'orders', status: 'hydrated' },
        { project: 'bigquery-public-data', dataset: 'samples', name: 'shakespeare', status: 'external' },
        { project: 'varia-alpha', dataset: 'sales', name: 'missing', status: 'notFound', code: 'NOT_FOUND' }
      ]
    })).toBeTruthy()
    for (const bad of [
      { outcomes: [] },
      { outcomes: [{ project: 'varia-alpha', dataset: 'sales', name: 'orders', status: 'unknown' }] },
      { outcomes: [{ project: 'varia-alpha', dataset: 'sales', name: 'orders', status: 'hydrated', extra: true }] }
    ]) expect(() => validateResult('language.hydrate', bad)).toThrow('invalid answer')

    // Parity between TS jumpLookupLimits / languageHydrateLimits and C# EditorLookup.cs constants.
    const source = readFileSync('backend/Varia.Backend/Search/EditorLookup.cs', 'utf8')
    const parseConsts = (className: string) => {
      const match = new RegExp(`class ${className}\\s*\\{\\s*public const int ([^;]+);`).exec(source)
      if (!match) throw new Error(`${className} not found`)
      return Object.fromEntries(match[1].split(',').map(entry => entry.split('=').map(part => part.trim())).map(([k, v]) => [k, Number(v.replaceAll('_', ''))]))
    }
    expect(parseConsts('JumpLookupLimits')).toEqual({
      MinPrefixChars: jumpLookupLimits.minPrefixChars,
      MaxPrefixChars: jumpLookupLimits.maxPrefixChars,
      Items: jumpLookupLimits.items,
      MaxScanObjects: jumpLookupLimits.maxScanObjects
    })
    expect(parseConsts('LanguageHydrateLimits')).toEqual({
      Targets: languageHydrateLimits.targets,
      MaxNegativeEntries: languageHydrateLimits.maxNegativeEntries,
      MaxPerMinute: languageHydrateLimits.maxPerMinute,
      MaxConcurrent: languageHydrateLimits.maxConcurrent
    })
  })
  it('keeps Varia.SsisHost sidecar methods out of Varia.Backend schemas/policies and mirrors SensitiveMethods in C#', () => {
    expect(ssisHostMethods.length).toBeGreaterThan(0)
    for (const method of ssisHostMethods) {
      expect(Object.hasOwn(requestSchemas, method), `requestSchemas.${method}`).toBe(false)
      expect(Object.hasOwn(methodPolicies, method), `methodPolicies.${method}`).toBe(false)
      expect(() => validateRequest(method, {})).toThrow('Unsupported backend method')
      expect(portRequestSchema.safeParse({ t: method, rid: 1 }).success, `portRequestSchema.${method}`).toBe(false)
    }
    const dispatcherSource = readFileSync('backend/Varia.SsisHost/SsisHostDispatcher.cs', 'utf8')
    const match = /SensitiveMethods\s*=\s*new\([^)]*\)\s*\{([^}]+)\}/.exec(dispatcherSource)
    expect(match).not.toBeNull()
    const csharpSensitive = [...match![1].matchAll(/"([^"]+)"/g)].map(item => item[1]).sort()
    expect([...ssisHostSensitiveMethods].sort()).toEqual(csharpSensitive)
    const handlerDir = 'backend/Varia.SsisHost/Handlers'
    const csharpSensitiveResponses = readdirSync(handlerDir)
      .filter(name => name.endsWith('.cs'))
      .flatMap(name => {
        const src = readFileSync(`${handlerDir}/${name}`, 'utf8')
        return [...src.matchAll(/class\s+\w+\s*:\s*ISsisHostHandler[\s\S]*?MethodName\s*=\s*"([^"]+)"[\s\S]*?IsSensitiveResponse\s*=>\s*(true|false)/g)]
          .filter(entry => entry[2] === 'true')
          .map(entry => entry[1])
      })
      .sort()
    expect([...ssisHostSensitiveResponseMethods].sort()).toEqual(csharpSensitiveResponses)
    expect([...ssisHostSensitiveResponseMethods].sort()).toEqual([
      'ssisHost.dpapi.unprotect',
      'ssisHost.extensions.applyAndValidate',
      'ssisHost.extensions.inspect',
      'ssisHost.winforms.clipboard',
      'ssisHost.winforms.open'
    ])
  })
  it('keeps all ssisStudio.* backend methods main-only on the ssisStudio lane with matching SensitiveMethods', () => {
    const ssisStudioMethods = [
      'ssisStudio.openSolution',
      'ssisStudio.openProject',
      'ssisStudio.createProject',
      'ssisStudio.closeSolution',
      'ssisStudio.loadProject',
      'ssisStudio.unloadProject',
      'ssisStudio.unlockProject',
      'ssisStudio.openStandalonePackage',
      'ssisStudio.createPackage',
      'ssisStudio.addExistingPackage',
      'ssisStudio.renamePackage',
      'ssisStudio.duplicatePackage',
      'ssisStudio.deletePackage',
      'ssisStudio.setEntryPointPackage',
      'ssisStudio.setSecret',
      'ssisStudio.scripts.inspect',
      'ssisStudio.scripts.extract',
      'ssisStudio.scripts.stageTierA',
      'ssisStudio.scripts.finalizeTierA',
      'ssisStudio.scripts.stageTierB',
      'ssisStudio.scripts.finalizeTierB',
      'ssisStudio.scripts.discoverRefs',
      'ssisStudio.scripts.indexShared',
      'ssisStudio.scripts.scanContract',
      'ssisStudio.scripts.updateBindings',
      'ssisStudio.scripts.detach',
      'ssisStudio.getProjectParams',
      'ssisStudio.saveProjectParams',
      'ssisStudio.getPackageVariables',
      'ssisStudio.savePackageVariables',
      'ssisStudio.evaluateExpression',
      'ssisStudio.listConnections',
      'ssisStudio.saveConnection',
      'ssisStudio.deleteConnection',
      'ssisStudio.moveConnectionScope',
      'ssisStudio.testConnection',
      'ssisStudio.loadPackageGraph',
      'ssisStudio.savePackageGraph',
      'ssisStudio.savePackageLayout',
      'ssisStudio.checkPackageFiles',
      'ssisStudio.getProjectProperties',
      'ssisStudio.saveProjectProperties',
      'ssisStudio.getPackageProperties',
      'ssisStudio.savePackageProperties',
      'ssisStudio.readPackageXml',
      'ssisStudio.applyPackageXml',
      'ssisStudio.loadDataFlow',
      'ssisStudio.saveDataFlow',
      'ssisStudio.refreshMetadata',
      'ssisStudio.planSchemaPropagation',
      'ssisStudio.applySchemaPropagation',
      'ssisStudio.diagnostics.lintPackage',
      'ssisStudio.diagnostics.buildValidationProjectStream',
      'ssisStudio.diagnostics.readValidationProjectStreamChunk',
      'ssisStudio.search.query',
      'ssisStudio.search.references',
      'ssisStudio.envMatrix.load',
      'ssisStudio.envMatrix.generateSyncScript',
      'ssisStudio.envMatrix.applySync',
      'ssisStudio.blueprints.list',
      'ssisStudio.blueprints.get',
      'ssisStudio.blueprints.save',
      'ssisStudio.blueprints.instantiate',
      'ssisStudio.blueprints.delete',
      'ssisStudio.blueprints.insertSharedScript',
      'ssisStudio.blueprints.checkUpdates',
      'ssisStudio.blueprints.previewReapply',
      'ssisStudio.blueprints.reapply',
      'ssisStudio.perf.listRuns',
      'ssisStudio.perf.loadRun',
      'ssisStudio.portability.analyze',
      'ssisStudio.portability.applyTierBMigration',
      'ssisStudio.plugins.list',
      'ssisStudio.plugins.install',
      'ssisStudio.plugins.remove',
      'ssisStudio.plugins.pin',
      'ssisStudio.plugins.probeTools'
    ] as const
    for (const method of ssisStudioMethods) {
      expect((mainOnlyMethods as readonly string[]).includes(method), `mainOnlyMethods.${method}`).toBe(true)
      expect(Object.hasOwn(requestSchemas, method), `requestSchemas.${method}`).toBe(false)
      expect(() => validateRequest(method, {})).toThrow('Unsupported backend method')
      expect(portRequestSchema.safeParse({ t: method, rid: 1 }).success, `portRequestSchema.${method}`).toBe(false)
      expect(methodPolicies[method].lane, `${method}.lane`).toBe('ssisStudio')
      expect(methodProviders(method), `${method}.providers`).toEqual(['sqlserver'])
    }
    // Providers.cs SQL-Server-only parity for ssisStudio.testConnection when connectionId is supplied.
    const lookup = (id: string) => id === 'bq-1' ? 'bigquery' as const : 'sqlserver' as const
    expect(requestProvider('ssisStudio.testConnection', { connectionId: 'bq-1' }, lookup)).toBe('bigquery')
    expect(methodAllows('ssisStudio.testConnection', 'bigquery')).toBe(false)
    expect(methodAllows('ssisStudio.testConnection', 'sqlserver')).toBe(true)
    expect(requestProvider('ssisStudio.refreshMetadata', { connectionId: 'bq-1' }, lookup)).toBe('bigquery')
    expect(methodAllows('ssisStudio.refreshMetadata', 'bigquery')).toBe(false)
    expect(methodAllows('ssisStudio.refreshMetadata', 'sqlserver')).toBe(true)
    expect(methodPolicies['ssisStudio.createProject'].sensitive).toBe(true)
    expect(methodPolicies['ssisStudio.unlockProject'].sensitive).toBe(true)
    expect(methodPolicies['ssisStudio.setSecret'].sensitive).toBe(true)
    expect(methodPolicies['ssisStudio.saveProjectProperties'].sensitive).toBe(true)
    expect(methodPolicies['ssisStudio.getProjectProperties'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.getPackageProperties'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.savePackageProperties'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.openProject'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.loadProject'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.openStandalonePackage'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.testConnection'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.readPackageXml'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.readPackageXml'].sensitiveResponse).toBe(true)
    expect(methodPolicies['ssisStudio.diagnostics.buildValidationProjectStream'].sensitiveResponse).toBe(true)
    expect(methodPolicies['ssisStudio.diagnostics.readValidationProjectStreamChunk'].sensitiveResponse).toBe(true)
    expect(methodPolicies['ssisStudio.diagnostics.lintPackage'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.diagnostics.lintPackage'].sensitiveResponse).toBeUndefined()
    expect(methodPolicies['ssisStudio.applyPackageXml'].sensitive).toBe(true)
    expect(methodPolicies['ssisStudio.search.query'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.search.references'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.envMatrix.load'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.envMatrix.generateSyncScript'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.envMatrix.applySync'].sensitive).toBe(true)
    expect(requestProvider('ssisStudio.envMatrix.load', { connectionId: 'bq-1' }, lookup)).toBe('bigquery')
    expect(methodAllows('ssisStudio.envMatrix.load', 'bigquery')).toBe(false)
    expect(methodAllows('ssisStudio.envMatrix.load', 'sqlserver')).toBe(true)
    expect(requestProvider('ssisStudio.envMatrix.applySync', { connectionId: 'bq-1' }, lookup)).toBe('bigquery')
    expect(methodAllows('ssisStudio.envMatrix.applySync', 'bigquery')).toBe(false)
    expect(methodAllows('ssisStudio.envMatrix.applySync', 'sqlserver')).toBe(true)
    expect(methodPolicies['ssisStudio.blueprints.list'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.blueprints.get'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.blueprints.save'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.blueprints.instantiate'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.blueprints.delete'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.blueprints.insertSharedScript'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.blueprints.checkUpdates'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.blueprints.previewReapply'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.blueprints.reapply'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.perf.listRuns'].sensitive).toBeUndefined()
    expect(methodPolicies['ssisStudio.perf.loadRun'].sensitive).toBeUndefined()
    expect(requestProvider('ssisStudio.perf.listRuns', { connectionId: 'bq-1' }, lookup)).toBe('bigquery')
    expect(methodAllows('ssisStudio.perf.listRuns', 'bigquery')).toBe(false)
    expect(methodAllows('ssisStudio.perf.listRuns', 'sqlserver')).toBe(true)
    expect(requestProvider('ssisStudio.perf.loadRun', { connectionId: 'bq-1' }, lookup)).toBe('bigquery')
    expect(methodAllows('ssisStudio.perf.loadRun', 'bigquery')).toBe(false)
    expect(methodAllows('ssisStudio.perf.loadRun', 'sqlserver')).toBe(true)

    // Parity between TS methodPolicies sensitiveResponse entries and C# SqlService.SensitiveResponseMethods.
    const sqlServiceSource = readFileSync('backend/Varia.Backend/SqlService.cs', 'utf8')
    const respMatch = /SensitiveResponseMethods\s*=\s*\[([^\]]+)\]/.exec(sqlServiceSource)
    expect(respMatch).not.toBeNull()
    const csharpSensitiveResponses = [...respMatch![1].matchAll(/"([^"]+)"/g)].map(item => item[1]).sort()
    const tsSensitiveResponses = Object.entries(methodPolicies)
      .filter(([, policy]) => policy.sensitiveResponse === true)
      .map(([name]) => name)
      .sort()
    expect(tsSensitiveResponses).toEqual(csharpSensitiveResponses)
    expect(tsSensitiveResponses).toEqual([
      'ssisStudio.diagnostics.buildValidationProjectStream',
      'ssisStudio.diagnostics.readValidationProjectStreamChunk',
      'ssisStudio.readPackageXml'
    ])
  })
  it('keeps Varia.Ssis.ScriptLangHost sidecar methods isolated from Varia.Backend schemas and matching C# ScriptLangMethodNames', () => {
    expect(scriptLangMethods.length).toBeGreaterThan(0)
    for (const method of scriptLangMethods) {
      expect(Object.hasOwn(requestSchemas, method), `requestSchemas.${method}`).toBe(false)
      expect(Object.hasOwn(methodPolicies, method), `methodPolicies.${method}`).toBe(false)
      expect(portRequestSchema.safeParse({ t: method, rid: 1 }).success, `portRequestSchema.${method}`).toBe(false)
    }
    const contractsSource = readFileSync('backend/Varia.Ssis.ScriptLangHost/ScriptLangContracts.cs', 'utf8')
    const csharpMethods = [...contractsSource.matchAll(/public const string \w+ = "(scriptLang\.[^"]+)"/g)].map(m => m[1]).sort()
    expect([...scriptLangMethods].sort()).toEqual(csharpMethods)
  })
})
