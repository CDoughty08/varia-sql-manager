import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ExplorerChildrenResult, ExplorerNode } from '../src/shared/contracts'
import { folderSpecs, kindSpecs } from '../src/shared/explorer/catalog'
import type { ExplorerChildrenParams, ObjectRef } from '../src/shared/explorer/refs'
import type { SsisCatalogModel, SsisExecuteRequest } from '../src/shared/ssis/schema'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

const properties = [
  { name: 'ENCRYPTION_ALGORITHM', value: 'AES_256' }, { name: 'MAX_PROJECT_VERSIONS', value: '10' }, { name: 'OPERATION_CLEANUP_ENABLED', value: 'TRUE' },
  { name: 'RETENTION_WINDOW', value: '365' }, { name: 'SCHEMA_VERSION', value: '8' }, { name: 'SERVER_CUSTOMIZED_LOGGING_LEVEL', value: '' }, { name: 'SERVER_LOGGING_LEVEL', value: '1' },
  { name: 'VERSION_CLEANUP_ENABLED', value: 'TRUE' }
]
const profile: SsisCatalogModel['profile'] = { band: 17, cloud: false, hostPlatform: 'Windows', auth: 'integrated', rcsi: false, features: { checkSchemaVersion: true, customizedLoggingLevels: true, eventMessageGuid: true, executedCount: true, operationLogSize: true, scaleOut: true }, roles: { sysadmin: true, admin: true, ssisAdmin: false, ssisLogreader: false } }
const catalogModel = (overrides: Partial<SsisCatalogModel> = {}) => ({ view: 'catalog', name: 'SSISDB', profile, folders: 0, properties, truncated: false, ...overrides }) as unknown as SsisCatalogModel
const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

function tree(params: ExplorerChildrenParams): ExplorerChildrenResult {
  const { node } = params
  const ssisdb: ObjectRef = { kind: 'ssisCatalog', name: 'SSISDB' }
  const nodes: ExplorerNode[] = node.type === 'object' && node.object.kind === 'server'
    ? [{ ref: { type: 'folder', owner: node.object, folder: 'integrationServicesCatalogs' }, label: folderSpecs.integrationServicesCatalogs.label, icon: 'folder', hasChildren: true }]
    : node.type === 'folder' && node.folder === 'integrationServicesCatalogs' ? [{ ref: { type: 'object', object: ssisdb }, label: 'SSISDB', icon: kindSpecs.ssisCatalog.icon, hasChildren: false }] : []
  return { nodes, total: nodes.length, elapsedMs: 1 }
}

async function opened(model = catalogModel()) {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.api.explorerChildren.mockImplementation(async params => ({ ok: true, value: tree(params) }))
  fixture.api.describeSsis.mockImplementation(async () => ({ ok: true, value: { model, revision: 'a'.repeat(64), elapsedMs: 1 } }))
  fixture.connect(connectionInfo('c1'))
  const find = async (label: string) => {
    let id: number | undefined
    await vi.waitFor(() => { id = fixture.explorer.getSnapshot().rows.nodes.find(item => item?.label === label)?.id; expect(id, label).toBeDefined() })
    return id!
  }
  fixture.explorer.expand(await find('c1.example'))
  fixture.explorer.expand(await find('Integration Services Catalogs'))
  fixture.explorer.select(await find('SSISDB'))
  const node = fixture.explorer.menuNode(fixture.explorer.getSnapshot().selected)!
  expect(fixture.commands.isEnabled('ssis.catalogProperties', { target: { kind: 'explorer', node } })).toBe(true)
  await fixture.commands.execute('ssis.catalogProperties', { target: { kind: 'explorer', node } }, 'menu')
  await settled()
  const id = fixture.documents.getSnapshot().activeId!
  return { ...fixture, id, state: () => fixture.ssisCatalogProperties.get(id)!, service: fixture.ssisCatalogProperties }
}

describe('Catalog Properties document', () => {
  it('opens from SSISDB › Properties as one tab per connection, and reads the catalog', async () => {
    const { documents, id, state, context, api, commands, explorer, ssisCatalogProperties } = await opened()
    expect(documents.active).toMatchObject({ id, kind: 'ssisCatalogProperties', name: 'Catalog Properties - SSISDB', connectionId: 'c1', database: 'SSISDB', dirty: false })
    expect(state()).toMatchObject({ phase: 'ready', revision: 'a'.repeat(64), draft: { RETENTION_WINDOW: '365', OPERATION_CLEANUP_ENABLED: 'TRUE' } })
    expect(context.getState().activeDocumentIsSsisCatalog).toBe(true)
    expect(api.describeSsis).toHaveBeenCalledWith(expect.objectContaining({ connectionId: 'c1', view: 'catalog', target: { kind: 'ssisCatalog', name: 'SSISDB' } }))
    await commands.execute('ssis.catalogProperties', { target: { kind: 'explorer', node: explorer.menuNode(explorer.getSnapshot().selected)! } }, 'menu')
    expect(documents.getSnapshot().activeId).toBe(id)
    expect(Object.keys(ssisCatalogProperties.getSnapshot().documents)).toEqual([id])
  })

  it('applies the changed properties with the revision it read, then reads the catalog again', async () => {
    const { id, state, service, api, documents, commands } = await opened()
    expect(commands.isEnabled('ssisCatalogProperties.apply', { tabId: id })).toBe(false)
    service.setValue(id, 'RETENTION_WINDOW', '90')
    service.setValue(id, 'VERSION_CLEANUP_ENABLED', 'FALSE')
    expect(documents.get(id)?.dirty).toBe(true)
    expect(commands.isEnabled('ssisCatalogProperties.refresh', { tabId: id })).toBe(false)
    api.executeSsis.mockResolvedValueOnce({ ok: true, value: { steps: [{ status: 'done', title: 'Set Retention period (days)' }, { status: 'done', title: 'Set Clean logs periodically' }], elapsedMs: 1 } })
    api.describeSsis.mockResolvedValueOnce({ ok: true, value: { model: catalogModel({ properties: properties.map(item => item.name === 'RETENTION_WINDOW' ? { ...item, value: '90' } : item.name === 'VERSION_CLEANUP_ENABLED' ? { ...item, value: 'FALSE' } : item) }), revision: 'b'.repeat(64), elapsedMs: 1 } })
    await commands.execute('ssisCatalogProperties.apply', { tabId: id }, 'toolbar')
    await settled()
    expect(api.executeSsis.mock.calls[0][0] as SsisExecuteRequest).toMatchObject({
      connectionId: 'c1', revision: 'a'.repeat(64), action: { verb: 'configureCatalog', properties: [{ name: 'RETENTION_WINDOW', value: '90' }, { name: 'VERSION_CLEANUP_ENABLED', value: 'FALSE' }] }
    })
    expect(state()).toMatchObject({ phase: 'ready', revision: 'b'.repeat(64), notice: 'Applied 2 changes to the catalog.', draft: { RETENTION_WINDOW: '90', VERSION_CLEANUP_ENABLED: 'FALSE' } })
    expect(state().steps?.map(step => step.title)).toEqual(['Set Retention period (days) to 90', 'Set Periodically remove old versions to False'])
    expect(service.changes(id)).toEqual([])
    expect(documents.get(id)?.dirty).toBe(false)
  })

  it('keeps the draft on CONFLICT and offers nothing to apply while a value is out of range', async () => {
    const { id, state, service, api } = await opened()
    service.setValue(id, 'RETENTION_WINDOW', '4000')
    expect(service.problems(id)).toEqual({ RETENTION_WINDOW: 'Enter a whole number from 1 to 3,650 days.' })
    expect(service.canApply(id)).toBe(false)
    service.setValue(id, 'RETENTION_WINDOW', '30')
    api.executeSsis.mockResolvedValueOnce({ ok: true, value: { steps: [], elapsedMs: 1, error: { code: 'CONFLICT', message: 'The catalog\'s properties changed.', retryable: false } } })
    expect(await service.apply(id)).toBe(false)
    expect(state()).toMatchObject({ phase: 'ready', error: { code: 'CONFLICT' }, draft: { RETENTION_WINDOW: '30' } })
    expect(api.describeSsis).toHaveBeenCalledTimes(1)
    service.discard(id)
    expect(state().draft?.RETENTION_WINDOW).toBe('365')
    expect(service.canRefresh(id)).toBe(true)
  })

  it('is read-only for a SQL Server login on a box server, and for a login that is not an SSIS admin', async () => {
    const sql = await opened(catalogModel({ profile: { ...profile, auth: 'sql' } }))
    expect(sql.service.readOnly(sql.id)).toMatch(/only for Windows logins/)
    expect(sql.service.canEdit(sql.id)).toBe(false)
    sql.service.setValue(sql.id, 'RETENTION_WINDOW', '90')
    expect(sql.service.changes(sql.id)).toEqual([])
    const reader = await opened(catalogModel({ properties: undefined, profile: { ...profile, roles: { sysadmin: false, admin: false, ssisAdmin: false, ssisLogreader: true } } }))
    expect(reader.service.readOnly(reader.id)).toMatch(/ssis_admin or sysadmin/)
  })
})
