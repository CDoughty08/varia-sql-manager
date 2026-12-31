import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ExplorerChildrenResult, ExplorerNode } from '../src/shared/contracts'
import { folderSpecs, kindSpecs } from '../src/shared/explorer/catalog'
import type { ExplorerChildrenParams, ObjectRef } from '../src/shared/explorer/refs'
import type { SsisCatalogModel, SsisExecuteRequest } from '../src/shared/ssis/schema'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import CatalogProperties from '../src/renderer/src/ssis/CatalogProperties'
import { expectStopped } from './fixtures/stopped'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'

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

/** Catalog Properties on SSISDB, whose read answers with `model`, or with a failure for null. */
async function opened(model: ReturnType<typeof catalogModel> | null = catalogModel(), read: Promise<unknown> = Promise.resolve()) {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.api.explorerChildren.mockImplementation(async params => ({ ok: true, value: tree(params) }))
  fixture.api.describeSsis.mockImplementation(async () => { await read; return model ? { ok: true, value: { model, revision: 'a'.repeat(64), elapsedMs: 1 } } : { ok: false, code: 'TIMEOUT', error: 'The server did not answer in time.' } })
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
    expect(documents.active).toMatchObject({ id, kind: 'ssisCatalogProperties', name: 'Catalog Properties - c1.example', connectionId: 'c1', database: 'SSISDB', dirty: false })
    expect(state()).toMatchObject({ phase: 'ready', revision: 'a'.repeat(64), draft: { RETENTION_WINDOW: '365', OPERATION_CLEANUP_ENABLED: 'TRUE' } })
    expect(context.getState().activeDocumentIsSsisCatalog).toBe(true)
    expect(api.describeSsis).toHaveBeenCalledWith(expect.objectContaining({ connectionId: 'c1', view: 'catalog', target: { kind: 'ssisCatalog', name: 'SSISDB' } }))
    await commands.execute('ssis.catalogProperties', { target: { kind: 'explorer', node: explorer.menuNode(explorer.getSnapshot().selected)! } }, 'menu')
    expect(documents.getSnapshot().activeId).toBe(id)
    expect(Object.keys(ssisCatalogProperties.getSnapshot().documents)).toEqual([id])
  })

  it('names each server\'s Catalog Properties tab after the server while keeping SSISDB in the page header', async () => {
    const fixture = await opened()
    const { documents, ssisCatalogProperties, id: firstId } = fixture
    fixture.connect({ ...connectionInfo('c2'), displayName: 'Analytics Prod' })
    const secondId = ssisCatalogProperties.open({ id: 2, connectionId: 'c2', ref: { type: 'object', object: { kind: 'ssisCatalog', name: 'SSISDB' } }, kind: 'ssisCatalog', label: 'SSISDB', lost: false })
    await settled()
    expect(documents.get(firstId)?.name).toBe('Catalog Properties - c1.example')
    expect(documents.get(secondId)?.name).toBe('Catalog Properties - Analytics Prod')
    const html = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(CatalogProperties, { documentId: secondId }) }))
    expect(html).toContain('<h1 class="document-title" id="ssis-catalog-' + secondId + '-title" title="SSISDB\nCatalog Properties\nAnalytics Prod">SSISDB</h1>')

    // Renaming a live connection's display name updates both state.serverLabel and the tab title in place.
    fixture.connections.replace('c2', { ...connectionInfo('c2'), displayName: 'Analytics Primary' }, connectionOptions)
    await settled()
    expect(ssisCatalogProperties.get(secondId)?.serverLabel).toBe('Analytics Primary')
    expect(documents.get(secondId)?.name).toBe('Catalog Properties - Analytics Primary')
  })

  it('has its facts line and says what it reads in the header while the catalog is read, with no line above the page', async () => {
    let answer = () => {}
    const fixture = await opened(catalogModel(), new Promise<void>(resolve => { answer = resolve }))
    const shape = () => {
      const html = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(CatalogProperties, { documentId: fixture.id }) }))
      return { facts: [...html.matchAll(/<dt>([^<]*)<\/dt><dd[^>]*>([^<]*)</g)].map(([, label, value]) => [label, value]), reading: html.includes('Reading the catalog…</span></span></span>'), line: html.includes('document-status') }
    }
    expect(fixture.state().phase).toBe('loading')
    expect(shape()).toEqual({ facts: [['Folders', '—'], ['Signed In With', '—'], ['Role', '—']], reading: true, line: false })
    answer()
    await settled()
    expect(shape().facts.map(([label]) => label)).toEqual(['Folders', 'Signed In With', 'Role'])
    expect(shape()).toMatchObject({ reading: false, line: false })
  })
  it('keeps the dashes of its facts line when the catalog could not be read, so nothing below moves', async () => {
    const fixture = await opened(null)
    expect(fixture.state()).toMatchObject({ phase: 'loadFailed' })
    const html = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(CatalogProperties, { documentId: fixture.id }) }))
    expect([...html.matchAll(/<dt>([^<]*)<\/dt><dd[^>]*>([^<]*)</g)].map(([, label, value]) => [label, value])).toEqual([['Folders', '—'], ['Signed In With', '—'], ['Role', '—']])
  })

  it('applies the changed properties with the revision it read, then reads the catalog again', async () => {
    const { id, state, service, api, documents, commands } = await opened()
    expect(commands.isEnabled('ssisCatalogProperties.apply', { tabId: id })).toBe(false)
    service.setValue(id, 'RETENTION_WINDOW', '90')
    service.setValue(id, 'VERSION_CLEANUP_ENABLED', 'FALSE')
    expect(documents.get(id)?.dirty).toBe(true)
    expect(commands.isEnabled('ssisCatalogProperties.refresh', { tabId: id })).toBe(false)
    api.executeSsis.mockResolvedValueOnce({ ok: true, value: { steps: [{ status: 'done', title: 'Set Retention Period (days)' }, { status: 'done', title: 'Set Clean logs periodically' }], elapsedMs: 1 } })
    api.describeSsis.mockResolvedValueOnce({ ok: true, value: { model: catalogModel({ properties: properties.map(item => item.name === 'RETENTION_WINDOW' ? { ...item, value: '90' } : item.name === 'VERSION_CLEANUP_ENABLED' ? { ...item, value: 'FALSE' } : item) }), revision: 'b'.repeat(64), elapsedMs: 1 } })
    await commands.execute('ssisCatalogProperties.apply', { tabId: id }, 'toolbar')
    await settled()
    expect(api.executeSsis.mock.calls[0][0] as SsisExecuteRequest).toMatchObject({
      connectionId: 'c1', revision: 'a'.repeat(64), action: { verb: 'configureCatalog', properties: [{ name: 'RETENTION_WINDOW', value: '90' }, { name: 'VERSION_CLEANUP_ENABLED', value: 'FALSE' }] }
    })
    expect(state()).toMatchObject({ phase: 'ready', revision: 'b'.repeat(64), notice: 'The changes were applied.', draft: { RETENTION_WINDOW: '90', VERSION_CLEANUP_ENABLED: 'FALSE' } })
    expect(state().steps?.map(step => step.title)).toEqual(['Set Retention Period (days) to 90', 'Set Periodically remove old versions to False'])
    expect(service.changes(id)).toEqual([])
    expect(documents.get(id)?.dirty).toBe(false)
  })

  it('on CONFLICT keeps the draft, turns Apply off, and lays the edits on a fresh read with Refresh', async () => {
    const { id, state, service, api, commands } = await opened()
    service.setValue(id, 'RETENTION_WINDOW', '4000')
    expect(service.problems(id)).toEqual({ RETENTION_WINDOW: 'Enter a whole number from 1 to 3,650 days.' })
    expect(service.canApply(id)).toBe(false)
    service.setValue(id, 'RETENTION_WINDOW', '30')
    api.executeSsis.mockResolvedValueOnce({ ok: true, value: { steps: [], elapsedMs: 1, error: { code: 'CONFLICT', message: 'The catalog\'s properties changed.', retryable: false } } })
    expect(await service.apply(id)).toBe(false)
    expect(state()).toMatchObject({ phase: 'ready', stale: true, error: { code: 'CONFLICT' }, draft: { RETENTION_WINDOW: '30' } })
    expect(service.canApply(id)).toBe(false)
    expect(commands.isEnabled('ssisCatalogProperties.refresh', { tabId: id })).toBe(true)
    // Another session set the versions; Refresh reads that and keeps the user's retention.
    api.describeSsis.mockResolvedValueOnce({ ok: true, value: { model: catalogModel({ properties: properties.map(item => item.name === 'MAX_PROJECT_VERSIONS' ? { ...item, value: '50' } : item) }), revision: 'c'.repeat(64), elapsedMs: 1 } })
    service.refresh(id)
    await settled()
    expect(state()).toMatchObject({ phase: 'ready', revision: 'c'.repeat(64), draft: { RETENTION_WINDOW: '30', MAX_PROJECT_VERSIONS: '50' } })
    expect(state().stale).toBeUndefined()
    expect(state().error).toBeUndefined()
    expect(service.changes(id)).toEqual([{ name: 'RETENTION_WINDOW', value: '30' }])
    expect(service.canApply(id)).toBe(true)
  })

  it('offers only Stop while applying, and Stop cancels the Apply\'s request', async () => {
    const fixture = await opened(), { id, state, service, api, commands } = fixture
    service.setValue(id, 'RETENTION_WINDOW', '90')
    let finish: (value: Awaited<ReturnType<typeof api.executeSsis>>) => void = () => {}
    api.executeSsis.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const applying = service.apply(id)
    expect(state().phase).toBe('applying')
    expect(service.canClose(id)).toBe('The changes are being applied. Stop them, or wait for them to finish.')
    for (const command of ['ssisCatalogProperties.apply', 'ssisCatalogProperties.discard', 'ssisCatalogProperties.refresh'] as const) expect(commands.isEnabled(command, { tabId: id }), command).toBe(false)
    expect(commands.isEnabled('ssisCatalogProperties.stop', { tabId: id })).toBe(true)
    await commands.execute('ssisCatalogProperties.stop', { tabId: id }, 'toolbar')
    const request = api.executeSsis.mock.calls[0][0] as SsisExecuteRequest
    expect(api.cancelSsis).toHaveBeenCalledWith([request.requestId])
    finish({ ok: true, value: { steps: [{ status: 'cancelled', title: 'Set Retention Period (days)' }], elapsedMs: 1, error: { code: 'CANCELLED', message: 'Stopped.', retryable: false } } })
    expect(await applying).toBe(false)
    // Nothing went through: the draft stays, and Apply is offered again.
    expect(state()).toMatchObject({ phase: 'ready', error: { code: 'CANCELLED' }, draft: { RETENTION_WINDOW: '90' } })
    expectStopped(renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(CatalogProperties, { documentId: id }) })), 'Stopped.')
    expect(state().stale).toBeUndefined()
    expect(service.canApply(id)).toBe(true)
    expect(commands.isEnabled('ssisCatalogProperties.stop', { tabId: id })).toBe(false)
  })

  it('keeps the edits that did not go through when the catalog refuses one, and reads back the ones that did', async () => {
    const { id, state, service, api, documents } = await opened()
    service.setValue(id, 'RETENTION_WINDOW', '90')
    service.setValue(id, 'MAX_PROJECT_VERSIONS', '25')
    api.executeSsis.mockResolvedValueOnce({ ok: true, value: { steps: [{ status: 'done', title: 'a' }, { status: 'failed', title: 'b', message: 'Msg 27101' }], elapsedMs: 1, error: { code: 'SQL_ERROR', message: 'Msg 27101: not valid.', retryable: false } } })
    api.describeSsis.mockResolvedValueOnce({ ok: true, value: { model: catalogModel({ properties: properties.map(item => item.name === 'RETENTION_WINDOW' ? { ...item, value: '90' } : item) }), revision: 'b'.repeat(64), elapsedMs: 1 } })
    expect(await service.apply(id)).toBe(false)
    await settled()
    expect(state()).toMatchObject({ phase: 'ready', revision: 'b'.repeat(64), error: { code: 'SQL_ERROR' }, draft: { RETENTION_WINDOW: '90', MAX_PROJECT_VERSIONS: '25' } })
    expect(state().steps?.map(step => step.status)).toEqual(['done', 'failed'])
    expect(state().notice).toBeUndefined()
    expect(service.changes(id)).toEqual([{ name: 'MAX_PROJECT_VERSIONS', value: '25' }])
    expect(documents.get(id)?.dirty).toBe(true)
  })

  it('is stale when Apply went through but the catalog could not be read back: Apply off, Refresh on, then the read rebases the draft', async () => {
    const { id, state, service, api, documents } = await opened()
    service.setValue(id, 'RETENTION_WINDOW', '90')
    api.executeSsis.mockResolvedValueOnce({ ok: true, value: { steps: [{ status: 'done', title: 'a' }], elapsedMs: 1 } })
    api.describeSsis.mockResolvedValueOnce({ ok: false, error: 'The backend stopped.', code: 'BACKEND_LOST' })
    expect(await service.apply(id)).toBe(true)
    await settled()
    expect(state()).toMatchObject({ phase: 'ready', stale: true, error: { code: 'BACKEND_LOST' } })
    expect(service.canApply(id)).toBe(false)
    expect(service.canRefresh(id)).toBe(true)
    expect(documents.get(id)?.dirty).toBe(true)
    api.describeSsis.mockResolvedValueOnce({ ok: true, value: { model: catalogModel({ properties: properties.map(item => item.name === 'RETENTION_WINDOW' ? { ...item, value: '90' } : item) }), revision: 'b'.repeat(64), elapsedMs: 1 } })
    service.refresh(id)
    await settled()
    expect(state()).toMatchObject({ phase: 'ready', draft: { RETENTION_WINDOW: '90' }, revision: 'b'.repeat(64) })
    expect(state().stale).toBeUndefined()
    expect(service.changes(id)).toEqual([])
    expect(documents.get(id)?.dirty).toBe(false)
  })

  it('is stale when main loses the Apply, since what went through is unknown', async () => {
    const { id, state, service, api } = await opened()
    service.setValue(id, 'RETENTION_WINDOW', '90')
    api.executeSsis.mockResolvedValueOnce({ ok: false, error: 'The SQL backend stopped.', code: 'BACKEND_LOST' })
    expect(await service.apply(id)).toBe(false)
    expect(state()).toMatchObject({ phase: 'ready', stale: true, error: { code: 'BACKEND_LOST' }, draft: { RETENTION_WINDOW: '90' } })
    expect(service.canApply(id)).toBe(false)
    expect(service.canRefresh(id)).toBe(true)
  })

  it('does not count a value the catalog already holds out of range as the user\'s to fix', async () => {
    const { id, service, commands } = await opened(catalogModel({ properties: properties.map(item => item.name === 'RETENTION_WINDOW' ? { ...item, value: '0' } : item) }))
    expect(service.problems(id)).toEqual({})
    expect(service.changed(id)).toBe(false)
    expect(commands.isEnabled('ssisCatalogProperties.refresh', { tabId: id })).toBe(true)
    service.setValue(id, 'RETENTION_WINDOW', '5000')
    expect(Object.keys(service.problems(id))).toEqual(['RETENTION_WINDOW'])
  })

  it('offers no Discard while a Refresh over a stale draft reads, so the read cannot bring discarded edits back', async () => {
    const { id, state, service, api, commands, documents } = await opened()
    service.setValue(id, 'RETENTION_WINDOW', '30')
    api.executeSsis.mockResolvedValueOnce({ ok: true, value: { steps: [], elapsedMs: 1, error: { code: 'CONFLICT', message: 'Changed.', retryable: false } } })
    await service.apply(id)
    let finish: (value: Awaited<ReturnType<typeof api.describeSsis>>) => void = () => {}
    api.describeSsis.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    service.refresh(id)
    expect(state().phase).toBe('loading')
    expect(commands.isEnabled('ssisCatalogProperties.discard', { tabId: id })).toBe(false)
    service.discard(id)
    finish({ ok: true, value: { model: catalogModel(), revision: 'c'.repeat(64), elapsedMs: 1 } })
    await settled()
    expect(state().draft).toMatchObject({ RETENTION_WINDOW: '30' })
    expect(documents.get(id)?.dirty).toBe(true)
    // Once read, Discard is offered and stays discarded.
    service.discard(id)
    expect(service.changed(id)).toBe(false)
    expect(documents.get(id)?.dirty).toBe(false)
  })

  it('says why Save cannot apply: a value to fix, a stale read, a lost connection; with nothing changed Save succeeds', async () => {
    const { id, state, service, api, connections } = await opened()
    expect(await service.save(id)).toBe(true)
    service.setValue(id, 'RETENTION_WINDOW', '0')
    expect(await service.save(id)).toBe(false)
    expect(state().error).toMatchObject({ message: 'Fix the values marked in red before applying.' })
    service.setValue(id, 'RETENTION_WINDOW', '30')
    api.executeSsis.mockResolvedValueOnce({ ok: true, value: { steps: [], elapsedMs: 1, error: { code: 'CONFLICT', message: 'Changed.', retryable: false } } })
    await service.apply(id)
    expect(await service.save(id)).toBe(false)
    expect(state().error?.message).toMatch(/Refresh to read it again/)
    expect(api.executeSsis).toHaveBeenCalledTimes(1)
    connections.remove('c1')
    expect(await service.save(id)).toBe(false)
    expect(state().error).toMatchObject({ code: 'CONNECTION_LOST' })
  })

  it('cancels a running Apply when the connection goes, and is stale since what went through is unknown', async () => {
    const { id, state, service, api, connections } = await opened()
    service.setValue(id, 'RETENTION_WINDOW', '90')
    let finish: (value: Awaited<ReturnType<typeof api.executeSsis>>) => void = () => {}
    api.executeSsis.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const applying = service.apply(id)
    const request = api.executeSsis.mock.calls[0][0] as SsisExecuteRequest
    connections.remove('c1')
    expect(api.cancelSsis).toHaveBeenCalledWith([request.requestId])
    expect(state()).toMatchObject({ phase: 'ready', stale: true, disconnected: true, error: { code: 'CONNECTION_LOST' }, draft: { RETENTION_WINDOW: '90' } })
    finish({ ok: true, value: { steps: [{ status: 'done', title: 'a' }], elapsedMs: 1 } })
    expect(await applying).toBe(false)
    expect(state().phase).toBe('ready')
    expect(service.canApply(id)).toBe(false)
  })

  it('lays a customized logging level edit back on a fresh read', async () => {
    const { id, state, service, api } = await opened()
    service.setLoggingLevel(id, 'custom:Diagnostics')
    expect(service.changes(id)).toEqual([{ name: 'SERVER_CUSTOMIZED_LOGGING_LEVEL', value: 'Diagnostics' }])
    api.executeSsis.mockResolvedValueOnce({ ok: true, value: { steps: [], elapsedMs: 1, error: { code: 'CONFLICT', message: 'Changed.', retryable: false } } })
    await service.apply(id)
    service.refresh(id)
    await settled()
    expect(state().stale).toBeUndefined()
    expect(service.changes(id)).toEqual([{ name: 'SERVER_CUSTOMIZED_LOGGING_LEVEL', value: 'Diagnostics' }])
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
