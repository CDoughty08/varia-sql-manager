// @vitest-environment happy-dom
import { act, createElement, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ActionDescribeResult } from '../src/shared/actions/schema'
import type { TablePropertiesModel } from '../src/shared/actions/tables'
import type { ObjectRef } from '../src/shared/explorer/refs'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { setOption } from '../src/renderer/src/dialogs/database-properties'
import type { ExplorerMenuNode } from '../src/renderer/src/menus/targets'
import NewDatabase from '../src/renderer/src/new-database/NewDatabase'
import { newDatabaseMessages } from '../src/renderer/src/new-database/NewDatabaseService'
import DatabaseProperties from '../src/renderer/src/properties/DatabaseProperties'
import { propertiesMessages } from '../src/renderer/src/properties/DatabasePropertiesService'
import TableProperties from '../src/renderer/src/properties/TableProperties'
import { tablePropertiesMessages } from '../src/renderer/src/properties/TablePropertiesService'
import RestoreDatabase from '../src/renderer/src/restore/RestoreDatabase'
import { restoreServiceMessages } from '../src/renderer/src/restore/RestoreService'
import { databaseModel } from './fixtures/database-properties'
import { connectionInfo, connectionOptions, manualTimers, readyBackend, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).reverse().forEach(cleanup => cleanup()); document.body.replaceChildren(); vi.restoreAllMocks() })
const settled = () => act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) })

const table: TablePropertiesModel = {
  general: { name: 'Orders', schema: 'dbo', created: '2026-01-01T00:00:00.000', systemObject: false, ansiNulls: true, replicated: false, lockEscalation: 'TABLE', memoryOptimized: false, fileTable: false, external: false, id: 901 },
  storage: { rowCount: 1200, dataSpaceKb: 72, indexSpaceKb: 16, compression: 'PAGE', filegroup: 'PRIMARY', partitioned: false, partitions: [], partitionsTruncated: false },
  changeTracking: { databaseEnabled: true, enabled: true, trackColumnsUpdated: false, primaryKey: true },
  permissions: [], permissionsTruncated: false, securityPredicates: [], securityPredicatesTruncated: false, extendedProperties: [], extendedPropertiesTruncated: false, level: 16
}
const server = { separator: '\\' as const, dataPath: 'D:\\DATA\\', logPath: 'L:\\LOG\\', backupPath: 'B:\\Backup\\', canRestore: true, destinations: [], destinationsTruncated: false, files: [], filesTruncated: false }

type Fixture = ReturnType<typeof workbenchFixture>
interface Page { readonly name: string; readonly message: string; readonly component: ComponentType<{ documentId: string }>; open(fixture: Fixture, connectionId: string): string; readonly verbs: readonly string[] }
const node = (connectionId: string, object: ObjectRef): ExplorerMenuNode => ({ id: 12, connectionId, ref: { type: 'object', object }, kind: object.kind, label: object.name ?? '', lost: false })
const pages: readonly Page[] = [
  { name: 'Database Properties', message: propertiesMessages.disconnected, component: DatabaseProperties, open: (fixture, id) => fixture.properties.open(node(id, { kind: 'database', name: 'AppData' })), verbs: ['databaseProperties.refresh', 'databaseProperties.apply'] },
  { name: 'Table Properties', message: tablePropertiesMessages.disconnected, component: TableProperties, open: (fixture, id) => fixture.tableProperties.open(node(id, { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' })), verbs: ['tableProperties.refresh', 'tableProperties.apply'] },
  { name: 'New Database', message: newDatabaseMessages.disconnected, component: NewDatabase, open: (fixture, id) => fixture.newDatabase.open({ id: 3, connectionId: id, ref: { type: 'folder', folder: 'databases', owner: { kind: 'server' } }, kind: 'folder', label: 'Databases', lost: false }), verbs: ['newDatabase.ok'] },
  { name: 'Restore Database', message: restoreServiceMessages.disconnected, component: RestoreDatabase, open: (fixture, id) => fixture.restore.open(id, 'AppData', 41), verbs: ['restoreDatabase.refresh', 'restoreDatabase.run'] }
]

/** The page on a connected server, read and idle. */
async function shown(page: Page) {
  const fixture = workbenchFixture({ timers: manualTimers().timers })
  cleanups.push(() => fixture.dispose())
  const connectionId = crypto.randomUUID(), targetId = crypto.randomUUID()
  const connect = (id: string) => {
    const attempt = fixture.connections.beginConnect(connectionOptions, 1, targetId)!
    fixture.connections.accept(connectionInfo(id), connectionOptions, targetId, { principal: { provider: 'sqlserver', authentication: 'sql', id: 'sid:reader' } }, attempt)
  }
  fixture.api.push(readyBackend())
  connect(connectionId)
  fixture.api.describeObject.mockImplementation(async params => ({ ok: true, value: {
    elapsedMs: 1, databaseProperties: databaseModel(), tableProperties: table, newDatabase: { model: databaseModel(), canCreate: true, linux: false, dataPath: 'D:\\DATA', logPath: 'L:\\LOG' },
    restore: params.restore?.kind === 'history' ? { server, historyDatabases: ['AppData'], sets: [], setsTruncated: false } : {}
  } as unknown as ActionDescribeResult }))
  const id = page.open(fixture, connectionId)
  const container = document.body.appendChild(document.createElement('div')), root = createRoot(container)
  await settled()
  await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(page.component, { documentId: id }) })) })
  cleanups.push(() => { act(() => root.unmount()); container.remove() })
  await settled()
  const chip = () => [...container.querySelectorAll<HTMLButtonElement>('.document-heading button')].find(button => button.textContent === 'Disconnected')
  const status = () => container.querySelector('.document-heading [role="status"]')?.textContent
  const verb = (command: string) => container.querySelector<HTMLButtonElement>(`[data-command="${command}"]`)!
  const redraw = () => act(async () => { root.render(null); root.render(createElement(WorkbenchProvider, { key: 'again', workbench: fixture as unknown as Workbench, children: createElement(page.component, { documentId: id }) })) })
  return { ...fixture, id, container, connectionId, targetId, connect, chip, status, verb, redraw }
}

describe('a page whose server goes while it is idle', () => {
  it.each(pages)('$name says so in its header, gives the reason on its buttons, and goes back once the server is there', async page => {
    const view = await shown(page)
    expect(view.chip()).toBeUndefined()
    expect(view.status()).toBe('')
    const pills = () => [...view.container.querySelectorAll('.document-heading .status-pill[data-tone="success"]')].map(pill => pill.textContent)
    const before = pills()
    if (page.component === DatabaseProperties) expect(before).toEqual(['Normal'])

    await act(async () => view.connections.disconnected(view.connectionId))
    expect(view.chip()?.title).toBe(page.message)
    // Straight in the heading, whose rules keep the chips on its line and short.
    expect(view.chip()!.parentElement!.className).toMatch(/^document-(heading|state-room)$/)
    expect(view.status()).toBe(page.message)
    // Normal, or the table's own states, is what was read before: it does not stand beside Disconnected.
    expect(pills()).toEqual([])
    for (const command of page.verbs) {
      expect(view.verb(command).disabled).toBe(true)
      expect(view.verb(command).title).toContain(page.message)
    }

    const next = crypto.randomUUID()
    await act(async () => { view.connect(next); view.targets.attachTarget(view.targetId, next, true) })
    await settled()
    expect(view.chip()).toBeUndefined()
    expect(view.status()).toBe('')
    expect(pills()).toEqual(before)
    for (const command of page.verbs) expect(view.verb(command).title).not.toContain(page.message)
  })
  it('offers Reconnect for its server in the chip, and hands the focus on when the chip goes', async () => {
    const view = await shown(pages[0])
    const execute = vi.spyOn(view.commands, 'execute').mockResolvedValue(true)
    vi.spyOn(view.commands, 'isEnabled').mockImplementation(() => true)
    await act(async () => view.connections.disconnected(view.connectionId))
    act(() => { view.chip()!.focus(); view.chip()!.click() })
    const reconnect = [...document.querySelectorAll<HTMLButtonElement>('.state-chip-popover button')].find(button => button.textContent === 'Reconnect')!
    await act(async () => reconnect.click())
    expect(execute).toHaveBeenCalledWith('connection.reconnect', expect.objectContaining({ target: { kind: 'explorer', node: expect.objectContaining({ kind: 'server', lost: true, connectionId: view.connections.get(view.targetId)!.id }) } }), 'toolbar')

    act(() => view.chip()!.focus())
    const next = crypto.randomUUID()
    await act(async () => { view.connect(next); view.targets.attachTarget(view.targetId, next, true) })
    await act(async () => { await vi.waitFor(() => expect(document.activeElement).not.toBe(document.body)) })
    expect(view.container.querySelector('.document-actions')?.contains(document.activeElement)).toBe(true)
  })
  it('hands the focus on from the chip of a page that was drawn while it was disconnected', async () => {
    const view = await shown(pages[0])
    await act(async () => view.connections.disconnected(view.connectionId))
    const drawn = view.chip()
    await view.redraw()
    expect(view.chip()).not.toBe(drawn)
    act(() => view.chip()!.focus())
    const next = crypto.randomUUID()
    await act(async () => { view.connect(next); view.targets.attachTarget(view.targetId, next, true) })
    await act(async () => { await vi.waitFor(() => expect(document.activeElement).not.toBe(document.body)) })
    expect(view.container.querySelector('.document-actions')?.contains(document.activeElement)).toBe(true)
  })
  it('says a lost backend the same way, and keeps the changes', async () => {
    const view = await shown(pages[0])
    const { properties, id } = view
    await act(async () => view.connections.markLostBefore(2))
    expect(view.chip()).toBeDefined()
    expect(properties.canEdit(id)).toBe(true)
    await act(async () => properties.updateDraft(id, setOption(properties.get(id)!.draft!, 'autoClose', 'true')))
    expect(view.verb('databaseProperties.apply').textContent).toBe('Apply · 1')
    expect(view.verb('databaseProperties.apply').title).toContain(propertiesMessages.disconnected)
  })
})
