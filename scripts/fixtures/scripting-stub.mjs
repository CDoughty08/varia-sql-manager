// A deterministic SQL Server for scripts/scripting-smoke.mjs, installed in main in place of its request handler and its
// scripting cancel channel. Every request is recorded in `globalThis.variaStub.calls` and every cancelled id in
// `globalThis.variaStub.cancels`.
import { explorerStatics } from './explorer-tree.mjs'

/**
 * What the stub serves below each connected server: Databases › AppData with Tables (dbo.Orders; dbo.Slow, whose
 * scripts wait until cancelled; and dbo.Warned, whose scripts carry the backend's VIEW DEFINITION warning), Views (dbo.OrderSummary), Programmability › Stored Procedures (dbo.ShipOrder, and
 * dbo.Secret, which is encrypted), Security › Logins (sa), and SQL Server Agent › Jobs (Nightly backup), whose scripts are in msdb.
 * A script is `-- <verb> <object>`.
 */
export function scriptingStubData() {
  return { statics: explorerStatics() }
}
/** B10's ENCRYPTED message for an object. */
export const encryptedMessage = label => `${label} is encrypted (WITH ENCRYPTION), so its definition cannot be scripted. DROP and EXECUTE scripts still work.`
/** The preflight's warning for a table the login may read but not see whole. */
export const viewDefinitionWarning = label => `You do not have VIEW DEFINITION permission on ${label}; parts you cannot see (for example indexes or constraints) may be missing from the script.`

/** Installs the stub; pass it to `application.evaluate` with `scriptingStubData()`. Runs in main, so it is self-contained. */
export function installScriptingStub({ ipcMain }, { statics }) {
  const stub = globalThis.variaStub = { calls: [], cancels: [], held: new Map(), servers: new Map() }
  const ok = value => ({ ok: true, value })
  const folders = (owner, ids) => ids.map(folder => ({ ref: { type: 'folder', owner, folder }, label: statics.labels[folder], icon: 'folder', hasChildren: true }))
  const object = (value, label, icon, extra = {}) => ({ ref: { type: 'object', object: value }, label, icon, hasChildren: true, ...extra })
  const lists = {
    databases: () => [object({ kind: 'database', name: 'AppData' }, 'AppData', 'database')],
    tables: owner => ['Orders', 'Slow', 'Warned'].map(name => object({ kind: 'table', database: owner.name, schema: 'dbo', name }, `dbo.${name}`, 'table')),
    views: owner => [object({ kind: 'view', database: owner.name, schema: 'dbo', name: 'OrderSummary' }, 'dbo.OrderSummary', 'view')],
    storedProcedures: owner => ['ShipOrder', 'Secret'].map(name => object({ kind: 'procedure', database: owner.name, schema: 'dbo', name }, `dbo.${name}`, 'procedure', { subtype: 'sql' })),
    logins: () => [object({ kind: 'login', name: 'sa' }, 'sa', 'login', { hasChildren: false })],
    agentJobs: () => [object({ kind: 'agentJob', name: 'Nightly backup' }, 'Nightly backup', 'agent-job', { hasChildren: false })]
  }
  // The server's SQL Server Agent node, a singleton after its folders, as the backend lists it.
  const singletons = { server: () => [object({ kind: 'agent' }, 'SQL Server Agent', 'agent')] }
  function children({ node }) {
    if (node.type === 'object') {
      const ids = statics.objects[node.object.kind] ?? []
      const nodes = [...folders(node.object, ids), ...singletons[node.object.kind]?.() ?? []]
      return ok({ nodes, total: nodes.length, elapsedMs: 1 })
    }
    const nodes = [...folders(node.owner, statics.folders[node.folder] ?? []), ...lists[node.folder]?.(node.owner) ?? []]
    return ok({ nodes, total: nodes.length, elapsedMs: 1 })
  }
  async function script(params) {
    const [target] = params.targets, label = [target.schema, target.name].filter(Boolean).join('.')
    if (target.name === 'Slow') {
      const cancelled = await new Promise(resolve => { stub.held.set(params.requestId, resolve) })
      if (cancelled) return { ok: false, error: 'The operation was cancelled.', code: 'CANCELLED' }
    }
    const warnings = target.name === 'Warned' ? [`You do not have VIEW DEFINITION permission on ${label}; parts you cannot see (for example indexes or constraints) may be missing from the script.`] : []
    const result = { database: target.database ?? (target.kind.startsWith('agent') ? 'msdb' : 'master'), warnings, commands: 1, elapsedMs: 1 }
    if (target.name === 'Secret' && ['create', 'alter', 'createOrAlter', 'dropAndCreate'].includes(params.verb)) {
      return ok({ ...result, error: { code: 'ENCRYPTED', message: `${label} is encrypted (WITH ENCRYPTION), so its definition cannot be scripted. DROP and EXECUTE scripts still work.`, retryable: false } })
    }
    const server = stub.servers.get(params.connectionId)
    const suffix = server && server !== 'server-a' ? `\n-- ${server}` : ''
    return ok({ ...result, text: `-- ${params.verb} ${label}${suffix}` })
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
        const id = crypto.randomUUID()
        stub.servers.set(id, params.server)
        const principalId = params.authentication.startsWith('entra') ? 'entra:11111111-1111-1111-1111-111111111111:22222222-2222-2222-2222-222222222222' : 'sid:01020304'
        return ok({ id, server: params.server, database: params.database || 'master', serverVersion: '16.00.4135', productVersion: '16.0.4135.4', login: 'sa', engineEdition: 3, generation: 1,
          targetId: context?.targetId ?? crypto.randomUUID(), principalId, authentication: { principal: { provider: 'sqlserver', authentication: params.authentication, id: principalId } } })
      }
      case 'connections.disconnect': return ok({ disconnected: true })
      case 'databases.list': return ok([{ name: 'master', isSystem: true, isSnapshot: false }, { name: 'msdb', isSystem: true, isSnapshot: false }, { name: 'AppData', isSystem: false, isSnapshot: false }])
      case 'explorer.children': return children(params)
      case 'language.lookup': return ok({
        index: 'ready',
        answers: params.requests.map(req => ({
          state: 'ready',
          path: [...req.path],
          truncated: false,
          items: req.path.length === 0
            ? [{ name: 'AppData', kind: 'database' }]
            : [{ name: 'Orders', kind: 'table' }]
        }))
      })
      case 'explorer.search': return ok({
        hits: [{ object: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' }, folder: 'tables', label: 'dbo.Orders' }],
        total: 1, partial: false, elapsedMs: 1,
        index: { state: 'ready', databases: 1, indexed: 1, objects: 1, modules: 0, cut: 0, skipped: [], definitions: false }
      })
      case 'scripting.script': return script(params)
      case 'query.session.close': return ok({ closed: true })
      case 'query.session.state': return ok({ transactionCount: 0, checked: true })
      default: return { ok: false, error: 'Unsupported stub operation.' }
    }
  })
  ipcMain.removeHandler('varia:explorer-cancel')
  ipcMain.handle('varia:explorer-cancel', async () => ok({ cancelled: 0 }))
  ipcMain.removeHandler('varia:scripting-cancel')
  ipcMain.handle('varia:scripting-cancel', async (_event, { requestIds }) => {
    stub.cancels.push(...requestIds)
    for (const id of requestIds) { const resolve = stub.held.get(id); if (resolve) { stub.held.delete(id); resolve(true) } }
    return ok({ cancelled: requestIds.length })
  })
}
