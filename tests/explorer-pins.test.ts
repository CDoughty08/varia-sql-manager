import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearServerPins, emptyExplorerPinsState, explorerPinsLimits, explorerPinsStateSchema, isObjectPinned,
  isPinnableObjectRef, isPinnedFolderCollapsed, parseExplorerPinsState, pinObject, pinObjectPathKey,
  pinsForServer, pruneServerPins, reorderPinnedObject, serializedExplorerPinsBytes, serverTargetKey,
  setPinnedFolderCollapsed, setPinnedFoldersCollapsed, unpinObject
} from '../src/shared/explorer/pins'
import type { ObjectRef } from '../src/shared/explorer/refs'
import { explorerLimits } from '../src/shared/explorer/catalog'
import { ExplorerPinsStore, explorerPinsSentences } from '../src/main/explorer-pins-store'
import { ExplorerPinsService } from '../src/renderer/src/services/explorer-pins'
import { ExplorerService } from '../src/renderer/src/explorer/ExplorerService'
import { pinnedServerBands, rowLayout, RowKind, syntheticId } from '../src/renderer/src/explorer/tree-model'
import { ConnectionService } from '../src/renderer/src/services/connections'
import { EventBus } from '../src/renderer/src/core/events'
import { workbenchFixture } from './fixtures/workbench'
import { heavyTimeout, meterWork } from './fixtures/work-meter'
import { cpuNow } from './fixtures/cpu-clock'

const tableRef = (name: string, database = 'Sales', schema = 'dbo'): ObjectRef => ({
  kind: 'table', database, schema, name
})

const dbRef = (name: string): ObjectRef => ({ kind: 'database', name })

const bqTableRef = (name: string): ObjectRef => ({
  kind: 'bqTable', project: 'analytics-prod', dataset: 'core', name
})

describe('shared explorer pins model & schema', () => {
  it('computes durable, connection-free server target keys without secrets', () => {
    const keyA = serverTargetKey({
      options: { server: '  Prod-SQL-01,1433 ', authentication: 'sql', username: 'Reporter' },
      targetId: '11111111-1111-4111-8111-111111111111'
    })
    const keyB = serverTargetKey({
      options: { server: 'prod-sql-01,1433', authentication: 'sql', username: 'reporter' },
      targetId: '22222222-2222-4222-8222-222222222222'
    })
    expect(keyA).toBe('sqlserver:prod-sql-01,1433|sql|reporter')
    expect(keyA).toBe(keyB)

    const bqKey = serverTargetKey({
      options: { provider: 'bigquery', project: 'My-Project-1', authentication: 'gcloud', impersonateServiceAccount: 'SA@Example.com' }
    })
    expect(bqKey).toBe('bigquery:my-project-1|gcloud|sa@example.com')

    const fallback = serverTargetKey({ targetId: '11111111-1111-4111-8111-111111111111' })
    expect(fallback).toBe('target:11111111-1111-4111-8111-111111111111')

    // Strips ALL control/formatting chars (global regex), strips username for identity auth modes, escapes `|`, and includes BigQuery keyFile.
    expect(serverTargetKey({ options: { server: '\u0007Srv\u0000One\u200b', authentication: 'windows', username: 'CONTOSO\\alice' } })).toBe('sqlserver:srvone|windows')
    expect(serverTargetKey({ options: { server: 'SrvOne', authentication: 'entraIntegrated', username: 'alice@contoso.com' } })).toBe('sqlserver:srvone|entraintegrated')
    const pipeA = serverTargetKey({ options: { server: 'a|b', authentication: 'sql', username: 'c' } })
    const pipeB = serverTargetKey({ options: { server: 'a', authentication: 'b|sql', username: 'c' } })
    expect(pipeA).not.toBe(pipeB)
    const bqKey1 = serverTargetKey({ options: { provider: 'bigquery', project: 'proj', authentication: 'serviceAccountKey', keyFile: '/keys/Alpha.json' } })
    const bqKey2 = serverTargetKey({ options: { provider: 'bigquery', project: 'proj', authentication: 'serviceAccountKey', keyFile: '/keys/Beta.json' } })
    expect(bqKey1).not.toBe(bqKey2)
    expect(bqKey1).toContain('/keys/Alpha.json')
  })

  it('distinguishes pinnable objects from servers and folders', () => {
    expect(isPinnableObjectRef({ type: 'object', object: tableRef('Orders') })).toBe(true)
    expect(isPinnableObjectRef({ type: 'object', object: dbRef('Sales') })).toBe(true)
    expect(isPinnableObjectRef({ type: 'object', object: bqTableRef('events') })).toBe(true)
    expect(isPinnableObjectRef({ type: 'object', object: { kind: 'server' } })).toBe(false)
    expect(isPinnableObjectRef({ type: 'folder', owner: { kind: 'server' }, folder: 'databases' })).toBe(false)
  })

  it('pins, deduplicates, enforces 64-pin cap per server, reorders, prunes, and clears', () => {
    const serverKey = 'sqlserver:prod|windows'
    const fixedNow = () => new Date('2026-12-13T00:00:00.000Z')
    let state = emptyExplorerPinsState()

    const first = pinObject(state, serverKey, { ref: tableRef('Orders'), label: 'dbo.Orders', icon: 'table', sublabel: '(Sales)' }, fixedNow)
    expect(first.added).toBe(true)
    state = first.state
    expect(isObjectPinned(state, serverKey, tableRef('Orders'))).toBe(true)

    // Deduplicates same object ref
    const dup = pinObject(state, serverKey, { ref: tableRef('Orders'), label: 'dbo.Orders', icon: 'table' }, fixedNow)
    expect(dup.added).toBe(false)
    expect(pinsForServer(state, serverKey)).toHaveLength(1)

    // Pin a second & third object, then reorder
    state = pinObject(state, serverKey, { ref: tableRef('Customers'), label: 'dbo.Customers', icon: 'table' }, fixedNow).state
    state = pinObject(state, serverKey, { ref: dbRef('Sales'), label: 'Sales', icon: 'database' }, fixedNow).state
    const moved = reorderPinnedObject(state, serverKey, pinObjectPathKey(dbRef('Sales')), 0)
    expect(moved.moved).toBe(true)
    state = moved.state
    expect(pinsForServer(state, serverKey).map(pin => pin.label)).toEqual(['Sales', 'dbo.Orders', 'dbo.Customers'])

    // Collapse state round-trips
    state = setPinnedFolderCollapsed(state, serverKey, true)
    expect(isPinnedFolderCollapsed(state, serverKey)).toBe(true)

    // Prune drops matching pins
    const pruned = pruneServerPins(state, serverKey, pin => pin.ref.kind !== 'database')
    expect(pruned.removed).toBe(1)
    state = pruned.state
    expect(pinsForServer(state, serverKey).map(pin => pin.label)).toEqual(['dbo.Orders', 'dbo.Customers'])

    // Unpin one
    const unpinned = unpinObject(state, serverKey, pinObjectPathKey(tableRef('Orders')))
    expect(unpinned.removed).toBe(true)
    state = unpinned.state
    expect(pinsForServer(state, serverKey).map(pin => pin.label)).toEqual(['dbo.Customers'])

    // Clear removes server entry and its collapsed state
    const cleared = clearServerPins(state, serverKey)
    expect(cleared.cleared).toBe(1)
    state = cleared.state
    expect(pinsForServer(state, serverKey)).toEqual([])
    expect(isPinnedFolderCollapsed(state, serverKey)).toBe(false)

    // Enforce max 64 pins per server
    for (let i = 0; i < explorerPinsLimits.maxPinsPerServer; i++) {
      const added = pinObject(state, serverKey, { ref: tableRef(`T${i}`), label: `dbo.T${i}`, icon: 'table' }, fixedNow)
      expect(added.added).toBe(true)
      state = added.state
    }
    const overflow = pinObject(state, serverKey, { ref: tableRef('T64'), label: 'dbo.T64', icon: 'table' }, fixedNow)
    expect(overflow.added).toBe(false)
    expect(overflow.limitReached).toBe(true)
    expect(overflow.limitReason).toBe('maxPinsPerServer')
    expect(pinsForServer(state, serverKey)).toHaveLength(64)

    // Empty label never throws (safeParse)
    const emptyLabel = pinObject(emptyExplorerPinsState(), serverKey, { ref: tableRef('Orders'), label: '', icon: 'table' }, fixedNow)
    expect(emptyLabel.added).toBe(false)

    // Enforce max 256 servers with distinct limitReason
    let multiServer = emptyExplorerPinsState()
    for (let i = 0; i < explorerPinsLimits.maxServers; i++) {
      const added = pinObject(multiServer, `sqlserver:srv-${i}|windows`, { ref: tableRef('Orders'), label: 'dbo.Orders', icon: 'table' }, fixedNow)
      expect(added.added).toBe(true)
      multiServer = added.state
    }
    const serverOverflow = pinObject(multiServer, 'sqlserver:srv-overflow|windows', { ref: tableRef('Orders'), label: 'dbo.Orders', icon: 'table' }, fixedNow)
    expect(serverOverflow.added).toBe(false)
    expect(serverOverflow.limitReached).toBe(true)
    expect(serverOverflow.limitReason).toBe('maxServers')
  })

  it('rejects prototype pollution keys, server roots, mismatched keys, and oversized payloads', () => {
    const validEntry = {
      key: pinObjectPathKey(tableRef('Orders')),
      ref: tableRef('Orders'),
      label: 'dbo.Orders',
      icon: 'table',
      pinnedAt: '2026-12-13T00:00:00.000Z'
    }
    expect(explorerPinsStateSchema.safeParse({ version: 1, byServer: { 'sqlserver:a|windows': [validEntry] } }).success).toBe(true)

    // Prototype pollution keys rejected (parsed from JSON so __proto__ is an own property)
    const protoPayload = JSON.parse(`{"version":1,"byServer":{"__proto__":[${JSON.stringify(validEntry)}]}}`)
    expect(explorerPinsStateSchema.safeParse(protoPayload).success).toBe(false)
    expect(explorerPinsStateSchema.safeParse({ version: 1, byServer: { constructor: [validEntry] } }).success).toBe(false)
    expect(explorerPinsStateSchema.safeParse({ version: 1, byServer: { prototype: [validEntry] } }).success).toBe(false)

    // Server kind rejected
    expect(explorerPinsStateSchema.safeParse({
      version: 1,
      byServer: { 'sqlserver:a|windows': [{ ...validEntry, key: pinObjectPathKey({ kind: 'server' }), ref: { kind: 'server' } }] }
    }).success).toBe(false)

    // Mismatched key rejected
    expect(explorerPinsStateSchema.safeParse({
      version: 1,
      byServer: { 'sqlserver:a|windows': [{ ...validEntry, key: pinObjectPathKey(tableRef('Other')) }] }
    }).success).toBe(false)

    // Duplicate pin key rejected
    expect(explorerPinsStateSchema.safeParse({
      version: 1,
      byServer: { 'sqlserver:a|windows': [validEntry, validEntry] }
    }).success).toBe(false)

    // >64 pins rejected
    const tooMany = Array.from({ length: 65 }, (_, i) => ({
      key: pinObjectPathKey(tableRef(`T${i}`)),
      ref: tableRef(`T${i}`),
      label: `dbo.T${i}`,
      icon: 'table',
      pinnedAt: '2026-12-13T00:00:00.000Z'
    }))
    expect(explorerPinsStateSchema.safeParse({ version: 1, byServer: { 'sqlserver:a|windows': tooMany } }).success).toBe(false)

    // Parsed state uses null-prototype records
    const parsed = parseExplorerPinsState({ version: 1, byServer: { 'sqlserver:a|windows': [validEntry] } })
    expect(Object.getPrototypeOf(parsed.byServer)).toBeNull()
  })
})

describe('ExplorerPinsStore persistence & smoke guard', () => {
  const dirs: string[] = []
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  })
  const makeDir = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'varia-pins-'))
    dirs.push(dir)
    return dir
  }

  it('loads older foreign key icons without losing other pins or accepting unknown icons', async () => {
    const file = join(await makeDir(), 'explorer-pins.json')
    const column: ObjectRef = { kind: 'column', database: 'Sales', parent: { kind: 'table', schema: 'dbo', name: 'Orders' }, name: 'CustomerId' }
    const pin = (ref: ObjectRef, label: string, icon: string) => ({ key: pinObjectPathKey(ref), ref, label, icon, pinnedAt: '2026-12-13T00:00:00.000Z' })
    const table = pin(tableRef('Orders'), 'dbo.Orders', 'table')
    const state = (icon: string) => ({ version: 1, byServer: { 'sqlserver:a|windows': [table, pin(column, 'CustomerId', icon)] } })
    await writeFile(file, JSON.stringify(state('references')))
    const loaded = await new ExplorerPinsStore(file).load()
    expect(loaded.warning).toBeUndefined()
    expect(loaded.state).toEqual(state('key-arrow'))
    expect(explorerPinsStateSchema.safeParse(state('unknown-icon')).success).toBe(false)
  })

  it('atomically saves and reloads pinned objects', async () => {
    const dir = await makeDir()
    const file = join(dir, 'explorer-pins.json')
    const store = new ExplorerPinsStore(file)
    expect((await store.load()).state.byServer).toEqual({})

    const pinned = pinObject(emptyExplorerPinsState(), 'sqlserver:srv-a|windows', {
      ref: tableRef('Orders'), label: 'dbo.Orders', icon: 'table', sublabel: '(Sales)'
    }, () => new Date('2026-12-13T00:00:00.000Z')).state
    await store.save(pinned)

    const reloaded = await new ExplorerPinsStore(file).load()
    expect(reloaded.warning).toBeUndefined()
    expect(pinsForServer(reloaded.state, 'sqlserver:srv-a|windows')).toHaveLength(1)
    expect(pinsForServer(reloaded.state, 'sqlserver:srv-a|windows')[0]!.label).toBe('dbo.Orders')
  })

  it('quarantines corrupt JSON and preserves the original file', async () => {
    const dir = await makeDir()
    const file = join(dir, 'explorer-pins.json')
    await writeFile(file, '{not-json', 'utf8')
    const store = new ExplorerPinsStore(file)
    const loaded = await store.load()
    expect(loaded.warning).toContain('not valid JSON')
    expect(Object.keys(loaded.state.byServer)).toEqual([])
    const files = await readdir(dir)
    expect(files.some(name => name.startsWith('explorer-pins.json.invalid-'))).toBe(true)
  })

  it('refuses to overwrite an unreadable file even when save() is called before load()', async () => {
    const writeSpy = vi.fn(async () => {})
    const store = new ExplorerPinsStore('/secret/server-prod/explorer-pins.json', {
      io: {
        readJsonFile: async () => { throw new Error('EACCES /secret/server-prod') },
        quarantine: async () => {},
        writeBytesAtomic: writeSpy
      }
    })
    await expect(store.save(emptyExplorerPinsState())).rejects.toThrow(explorerPinsSentences.unreadable)
    expect(writeSpy).not.toHaveBeenCalled()
    await expect(store.load()).rejects.toThrow(explorerPinsSentences.unreadable)
  })

  it('queues pre-load ExplorerPinsService mutations and replays them onto loaded state without overwriting disk', async () => {
    let resolveLoad!: (value: { ok: true; value: { state: ReturnType<typeof emptyExplorerPinsState> } }) => void
    const loadPromise = new Promise<{ ok: true; value: { state: ReturnType<typeof emptyExplorerPinsState> } }>(resolve => { resolveLoad = resolve })
    const saveSpy = vi.fn(async (state: ReturnType<typeof emptyExplorerPinsState>) => ({ ok: true as const, value: state }))
    const service = new ExplorerPinsService({
      api: {
        loadExplorerPins: () => loadPromise,
        saveExplorerPins: saveSpy
      },
      now: () => new Date('2026-12-13T00:00:00.000Z')
    })

    const loading = service.load()
    // User pins B while disk load (holding A) is still in flight
    service.pin('sqlserver:srv-a|windows', { ref: tableRef('B'), label: 'dbo.B', icon: 'table' })
    expect(service.pinsFor('sqlserver:srv-a|windows').map(p => p.label)).toEqual(['dbo.B'])
    expect(saveSpy).not.toHaveBeenCalled()

    const diskState = pinObject(emptyExplorerPinsState(), 'sqlserver:srv-a|windows', {
      ref: tableRef('A'), label: 'dbo.A', icon: 'table'
    }, () => new Date('2026-12-12T00:00:00.000Z')).state
    resolveLoad({ ok: true, value: { state: diskState } })
    await loading
    await Promise.resolve()

    expect(service.pinsFor('sqlserver:srv-a|windows').map(p => p.label)).toEqual(['dbo.A', 'dbo.B'])
    expect(saveSpy).toHaveBeenCalledTimes(1)
    expect(pinsForServer(saveSpy.mock.calls[0]![0], 'sqlserver:srv-a|windows').map(p => p.label)).toEqual(['dbo.A', 'dbo.B'])
    service.dispose()
  })

  it('honors profilePathsRefused(smokeProfile): never reads or writes disk', async () => {
    const dir = await makeDir()
    const file = join(dir, 'explorer-pins.json')
    const readSpy = vi.fn()
    const writeSpy = vi.fn()
    const store = new ExplorerPinsStore(file, {
      pathsRefused: true,
      io: { readJsonFile: readSpy, quarantine: vi.fn(), writeBytesAtomic: writeSpy }
    })
    const initial = await store.load()
    expect(Object.keys(initial.state.byServer)).toEqual([])
    const pinned = pinObject(emptyExplorerPinsState(), 'sqlserver:srv-a|windows', {
      ref: tableRef('Orders'), label: 'dbo.Orders', icon: 'table'
    }, () => new Date('2026-12-13T00:00:00.000Z')).state
    await store.save(pinned)
    const again = await store.load()
    expect(pinsForServer(again.state, 'sqlserver:srv-a|windows')).toHaveLength(1)
    expect(readSpy).not.toHaveBeenCalled()
    expect(writeSpy).not.toHaveBeenCalled()
    expect(await readdir(dir)).toEqual([])
  })
})

describe('Object Explorer synthetic Pinned folder & ExplorerPinnedBand sync', () => {
  const makeServerInfo = (id: string, server: string) => ({
    id, server, database: 'master', serverVersion: '16.0.4135', productVersion: '16.0.4135.4', login: 'sa', engineEdition: 3, generation: 1
  })
  const makeOptions = (server: string) => ({
    server, database: 'master', authentication: 'sql' as const, username: 'sa', trustServerCertificate: true
  })

  it('renders a collapsible Pinned folder under the server root and keeps counts and ExplorerPinnedBand serverIndices in sync', async () => {
    const pins = new ExplorerPinsService({})
    const connections = new ConnectionService()
    const events = new EventBus()
    const explorerChildren = vi.fn(async ({ node }: { node: { type: string; object?: ObjectRef } }) => {
      if (node.type === 'object' && node.object?.kind === 'server') {
        return {
          ok: true as const,
          value: {
            nodes: [
              { ref: { type: 'folder' as const, owner: { kind: 'server' as const }, folder: 'databases' as const }, label: 'Databases', icon: 'folder' as const, hasChildren: true },
              { ref: { type: 'folder' as const, owner: { kind: 'server' as const }, folder: 'serverSecurity' as const }, label: 'Security', icon: 'folder' as const, hasChildren: true }
            ],
            elapsedMs: 1
          }
        }
      }
      if (node.type === 'object' && node.object?.kind === 'table') {
        return {
          ok: true as const,
          value: {
            nodes: [
              { ref: { type: 'folder' as const, owner: node.object, folder: 'columns' as const }, label: 'Columns', icon: 'folder' as const, hasChildren: true }
            ],
            elapsedMs: 1
          }
        }
      }
      return { ok: true as const, value: { nodes: [], elapsedMs: 1 } }
    })

    const explorer = new ExplorerService({
      api: { explorerChildren, explorerCancel: vi.fn(async () => ({ ok: true as const, value: { cancelled: 0 } })) },
      connections,
      events,
      pins,
      schedule: cb => cb()
    })

    connections.add(makeServerInfo('11111111-1111-4111-8111-111111111111', 'srv-a'), makeOptions('srv-a'))
    connections.add(makeServerInfo('22222222-2222-4222-8222-222222222222', 'srv-b'), makeOptions('srv-b'))
    await Promise.resolve()
    await Promise.resolve()

    const snapBefore = explorer.settle()
    const layoutBefore = rowLayout(snapBefore.rows)
    // Two servers, each expanded with 2 folders: srv-a at 0, srv-b at 3
    expect(layoutBefore.serverIndices).toEqual([0, 3])

    // Pin two objects on srv-a
    const serverKeyA = explorer.serverKeyOf(explorer.rootIds[0])!
    pins.pin(serverKeyA, { ref: tableRef('Orders'), label: 'dbo.Orders', icon: 'table', sublabel: '(Sales)' })
    pins.pin(serverKeyA, { ref: tableRef('Invoices'), label: 'dbo.Invoices', icon: 'table', sublabel: '(Sales)' })

    const snapPinned = explorer.settle()
    const labelsPinned = snapPinned.rows.nodes.map(n => n?.label)
    expect(labelsPinned).toEqual(['srv-a', 'Pinned', 'dbo.Orders', 'dbo.Invoices', 'Databases', 'Security', 'srv-b', 'Databases', 'Security'])

    // Server index of srv-b shifted from 3 -> 6, and pinnedServerBands tracks the exact new offset!
    const layoutPinned = rowLayout(snapPinned.rows)
    expect(layoutPinned.serverIndices).toEqual([0, 6])
    const expectedSrvBTop = explorerLimits.serverRowHeight + 5 * explorerLimits.rowHeight
    expect(layoutPinned.top(6)).toBe(expectedSrvBTop)
    const bandsScrolled = pinnedServerBands(layoutPinned, expectedSrvBTop + 10, 400, 2, 2)
    expect(bandsScrolled.top.headers).toEqual([0, 6])
    const bandsTight = pinnedServerBands(layoutPinned, expectedSrvBTop + 10, 200, 2, 2)
    expect(bandsTight.top.headers).toEqual([6])
    expect(bandsTight.top.overflow).toEqual([0])

    // Collapsing Pinned shifts srv-b from 6 to 4 and keeps the count.
    const pinnedFolderRow = snapPinned.rows.nodes[1]!
    expect(pinnedFolderRow).toMatchObject({ syntheticKind: 'pinnedFolder', total: 2 })
    explorer.collapse(pinnedFolderRow.id)
    const snapCollapsed = explorer.settle()
    expect(snapCollapsed.rows.nodes.map(n => n?.label)).toEqual(['srv-a', 'Pinned', 'Databases', 'Security', 'srv-b', 'Databases', 'Security'])
    expect(snapCollapsed.rows.nodes[1]?.total).toBe(2)
    expect(rowLayout(snapCollapsed.rows).serverIndices).toEqual([0, 4])

    // Expand Pinned and then the table dbo.Orders inside it.
    explorer.expand(pinnedFolderRow.id)
    const ordersNode = explorer.settle().rows.nodes.find(n => n?.pinnedItem && n.label === 'dbo.Orders')!
    expect(explorer.insertText(ordersNode.id)).toBe('[dbo].[Orders]')
    expect(explorer.copyText(ordersNode.id)).toBe('[dbo].[Orders]')
    expect(explorer.menuNode(ordersNode.id)).toMatchObject({ pinnable: true, pinned: true, pinnedItem: true, kind: 'table' })

    explorer.expand(ordersNode.id)
    await Promise.resolve()
    await Promise.resolve()
    const afterExpandTable = explorer.settle()
    expect(afterExpandTable.rows.nodes.map(n => n?.label)).toContain('Columns')
    expect(rowLayout(afterExpandTable.rows).serverIndices).toEqual([0, 7])

    // Count only direct pins, even when a pin has expanded children. The last removal hides the folder.
    expect(afterExpandTable.rows.nodes[1]?.total).toBe(2)
    pins.unpin(serverKeyA, pinObjectPathKey(tableRef('Invoices')))
    expect(explorer.settle().rows.nodes[1]).toMatchObject({ id: pinnedFolderRow.id, label: 'Pinned', total: 1 })
    pins.clearServer(serverKeyA)
    const snapCleared = explorer.settle()
    expect(snapCleared.rows.nodes.map(n => n?.label)).toEqual(['srv-a', 'Databases', 'Security', 'srv-b', 'Databases', 'Security'])
    expect(rowLayout(snapCleared.rows).serverIndices).toEqual([0, 3])

    explorer.dispose()
    pins.dispose()
  })

  it('wires explorer.pinObject, explorer.unpinObject, and explorer.clearPinnedObjects commands', async () => {
    const fixture = workbenchFixture()
    try {
      fixture.connect({ id: '11111111-1111-4111-8111-111111111111', server: 'srv-cmd', database: 'master', serverVersion: '16.0', generation: 1 })
      await Promise.resolve()
      await Promise.resolve()
      const rootId = fixture.explorer.rootIds[0]!
      const key = fixture.explorer.serverKeyOf(rootId)!
      fixture.explorerPins.pin(key, { ref: tableRef('Orders'), label: 'dbo.Orders', icon: 'table' })
      const pinnedRow = fixture.explorer.settle().rows.nodes.find(n => n?.pinnedItem)!
      const menuNode = fixture.explorer.menuNode(pinnedRow.id)!
      expect(menuNode.pinnable).toBe(true)
      expect(menuNode.pinned).toBe(true)

      await fixture.commands.execute('explorer.unpinObject', { target: { kind: 'explorer', node: menuNode } }, 'api')
      expect(fixture.explorerPins.pinsFor(key)).toHaveLength(0)

      fixture.explorerPins.pin(key, { ref: tableRef('Orders'), label: 'dbo.Orders', icon: 'table' })
      const folderRow = fixture.explorer.settle().rows.nodes.find(n => n?.syntheticKind === 'pinnedFolder')!
      const folderMenu = fixture.explorer.menuNode(folderRow.id)!
      expect(folderMenu.pinnedFolder).toBe(true)

      await fixture.commands.execute('explorer.clearPinnedObjects', { target: { kind: 'explorer', node: folderMenu } }, 'api')
      expect(fixture.explorerPins.pinsFor(key)).toHaveLength(0)
    } finally {
      fixture.dispose()
    }
  })

  it('preserves Explorer invariants: listingFolderOf, agentNodeOf, folderNode, live metadata sync, delete/rename/NOT_FOUND pruning, failed() partial keep, collapseAll sync, and reset()', async () => {
    const pins = new ExplorerPinsService({})
    const connections = new ConnectionService()
    const events = new EventBus()
    let failServerPartial = false
    let failPinnedTableNotFound = false
    const explorerChildren = vi.fn(async ({ node }: { node: { type: string; object?: ObjectRef; owner?: ObjectRef; folder?: string } }) => {
      if (node.type === 'object' && node.object?.kind === 'server') {
        const nodes = [
          { ref: { type: 'folder' as const, owner: { kind: 'server' as const }, folder: 'databases' as const }, label: 'Databases', icon: 'folder' as const, hasChildren: true },
          { ref: { type: 'object' as const, object: { kind: 'agent' as const } }, label: 'SQL Server Agent', icon: 'agent' as const, hasChildren: true }
        ]
        if (failServerPartial) {
          return { ok: true as const, value: { nodes, error: { code: 'SQL_ERROR' as const, message: 'Partial failure', retryable: true }, elapsedMs: 1 } }
        }
        return { ok: true as const, value: { nodes, elapsedMs: 1 } }
      }
      if (node.type === 'folder' && node.folder === 'databases') {
        return { ok: true as const, value: { nodes: [{ ref: { type: 'object' as const, object: dbRef('Sales') }, label: 'Sales', icon: 'database' as const, hasChildren: true }], elapsedMs: 1 } }
      }
      if (node.type === 'object' && node.object?.kind === 'database') {
        return { ok: true as const, value: { nodes: [{ ref: { type: 'folder' as const, owner: node.object, folder: 'tables' as const }, label: 'Tables', icon: 'folder' as const, hasChildren: true }], elapsedMs: 1 } }
      }
      if (node.type === 'folder' && node.folder === 'tables') {
        return { ok: true as const, value: { nodes: [{ ref: { type: 'object' as const, object: tableRef('Orders') }, label: 'dbo.Orders', icon: 'table' as const, hasChildren: true }], elapsedMs: 1 } }
      }
      if (node.type === 'object' && node.object?.kind === 'agent') {
        return { ok: true as const, value: { nodes: [{ ref: { type: 'folder' as const, owner: { kind: 'agent' as const }, folder: 'agentJobs' as const }, label: 'Jobs', icon: 'folder' as const, hasChildren: true }], elapsedMs: 1 } }
      }
      if (node.type === 'folder' && node.folder === 'agentJobs') {
        return { ok: true as const, value: { nodes: [{ ref: { type: 'object' as const, object: { kind: 'agentJob' as const, name: 'Nightly' } }, label: 'Nightly', icon: 'agent-job' as const, hasChildren: false, jobId: 'job-guid-123', status: 'disabled' as const }], elapsedMs: 1 } }
      }
      if (node.type === 'object' && node.object?.kind === 'table' && failPinnedTableNotFound) {
        return { ok: true as const, value: { nodes: [], error: { code: 'NOT_FOUND' as const, message: 'Gone', retryable: false }, elapsedMs: 1 } }
      }
      return { ok: true as const, value: { nodes: [], elapsedMs: 1 } }
    })

    const explorer = new ExplorerService({
      api: { explorerChildren, explorerCancel: vi.fn(async () => ({ ok: true as const, value: { cancelled: 0 } })) },
      connections,
      events,
      pins,
      schedule: cb => cb()
    })

    const connId = '11111111-1111-4111-8111-111111111111'
    connections.add(makeServerInfo(connId, 'srv-inv'), makeOptions('srv-inv'))
    await Promise.resolve(); await Promise.resolve()

    const serverKey = explorer.serverKeyOf(explorer.rootIds[0])!
    const canonicalAgentId = explorer.agentNodeOf(connId)!.id

    // Pin SQL Server Agent, Sales database, Orders table, and Nightly job
    pins.pin(serverKey, { ref: { kind: 'agent' }, label: 'SQL Server Agent', icon: 'agent' })
    pins.pin(serverKey, { ref: dbRef('Sales'), label: 'Sales', icon: 'database' })
    pins.pin(serverKey, { ref: tableRef('Orders'), label: 'dbo.Orders', icon: 'table', sublabel: '(Sales)' })
    pins.pin(serverKey, { ref: { kind: 'agentJob', name: 'Nightly' }, label: 'Nightly', icon: 'agent-job' })

    // 1. Pinning & unpinning SQL Server Agent never hijacks or clears agentNodeOf()
    expect(explorer.agentNodeOf(connId)?.id).toBe(canonicalAgentId)
    pins.unpin(serverKey, pinObjectPathKey({ kind: 'agent' }))
    expect(explorer.agentNodeOf(connId)?.id).toBe(canonicalAgentId)

    // 2. listingFolderOf() never returns pinnedFolder; resolves canonical folder once loaded
    const pinnedOrders = explorer.settle().rows.nodes.find(n => n?.pinnedItem && n.label === 'dbo.Orders')!
    expect(explorer.listingFolderOf(pinnedOrders.id)).toBeUndefined()

    // Expand pinned Sales database -> its Tables folder must NOT hijack folderNode()
    const pinnedSales = explorer.settle().rows.nodes.find(n => n?.pinnedItem && n.label === 'Sales')!
    explorer.expand(pinnedSales.id)
    await Promise.resolve(); await Promise.resolve()
    expect(explorer.folderNode(connId, dbRef('Sales'), 'tables')).toBeUndefined()

    // Now expand real Databases -> Sales -> Tables
    const dbsFolder = explorer.settle().rows.nodes.find(n => !n?.syntheticKind && n?.folder === 'databases')!
    explorer.expand(dbsFolder.id); await Promise.resolve(); await Promise.resolve()
    const realSales = explorer.settle().rows.nodes.find(n => !n?.pinnedItem && n?.kind === 'database' && n.label === 'Sales')!
    explorer.expand(realSales.id); await Promise.resolve(); await Promise.resolve()
    const realTablesFolder = explorer.folderNode(connId, dbRef('Sales'), 'tables')
    expect(realTablesFolder).toBeDefined()
    expect(explorer.listingFolderOf(pinnedOrders.id)).toBe(realTablesFolder)

    // 3. Expanding real Agent -> Jobs syncs live jobId & status onto the pinned Nightly job row!
    explorer.expand(canonicalAgentId); await Promise.resolve(); await Promise.resolve()
    const jobsFolder = explorer.folderNode(connId, { kind: 'agent' }, 'agentJobs')!
    explorer.expand(jobsFolder); await Promise.resolve(); await Promise.resolve()
    const pinnedJob = explorer.settle().rows.nodes.find(n => n?.pinnedItem && n.kind === 'agentJob')!
    expect(pinnedJob.jobId).toBe('job-guid-123')
    expect(pinnedJob.status).toBe('disabled')

    // 4. collapseAll() syncs pinnedFolder collapsed state to ExplorerPinsService
    expect(pins.isCollapsed(serverKey)).toBe(false)
    explorer.collapseAll()
    expect(pins.isCollapsed(serverKey)).toBe(true)
    // Expand pinned folder back
    const pinnedFolder = explorer.settle().rows.nodes.find(n => n?.syntheticKind === 'pinnedFolder')!
    explorer.expand(pinnedFolder.id)
    expect(pins.isCollapsed(serverKey)).toBe(false)

    // 5. Rename updates pinned object + child objects (renaming database Sales -> Commerce updates both Sales & dbo.Orders!)
    explorer.objectRenamed(connId, dbRef('Sales'), 'Commerce')
    expect(pins.pinsFor(serverKey).find(p => p.ref.kind === 'database')?.label).toBe('Commerce')
    expect(pins.pinsFor(serverKey).find(p => p.ref.kind === 'table')?.ref.database).toBe('Commerce')
    expect(pins.pinsFor(serverKey).find(p => p.ref.kind === 'table')?.sublabel).toBe('(Commerce)')

    // 6. NOT_FOUND on expanding pinned table keeps the pin non-destructively, marks it missing, and removes only on explicit action
    failPinnedTableNotFound = true
    const renamedPinnedOrders = explorer.settle().rows.nodes.find(n => n?.pinnedItem && n.kind === 'table')!
    explorer.expand(renamedPinnedOrders.id)
    await Promise.resolve(); await Promise.resolve()
    expect(pins.pinsFor(serverKey).some(p => p.ref.kind === 'table')).toBe(true)
    const missingNode = explorer.node(renamedPinnedOrders.id)!
    expect(missingNode.load).toBe('error')
    expect(missingNode.error?.action).toBe('removePin')
    expect(missingNode.note?.label).toBe('(missing)')
    const errorRowId = syntheticId(missingNode.id, RowKind.Error)
    expect(explorer.rowText(errorRowId)).toContain('remove missing pin')
    // Explicit recovery action removes the missing pin
    explorer.retry(errorRowId)
    expect(pins.pinsFor(serverKey).some(p => p.ref.kind === 'table')).toBe(false)

    // 7. Delete prunes matching pin
    explorer.objectDeleted(connId, dbRef('Commerce'))
    expect(pins.pinsFor(serverKey).some(p => p.ref.kind === 'database')).toBe(false)

    // 8. reset() + partial server load failure (`failed()` with partial nodes) preserves Pinned
    failServerPartial = true
    explorer.reset()
    await Promise.resolve(); await Promise.resolve()
    const afterReset = explorer.settle().rows.nodes.find(n => n?.syntheticKind === 'pinnedFolder')
    expect(afterReset).toMatchObject({ label: 'Pinned', total: 1 })

    explorer.dispose()
    pins.dispose()
  })

  it('keeps pins intact on transient NOT_FOUND (offline DB / 911), notifies with Remove Pin action, and clears (missing) once accessible again', async () => {
    const connections = new ConnectionService()
    const connId = '99999999-9999-4999-8999-999999999999'
    connections.add(
      { id: connId, server: 'offline-db-sql', database: 'master', serverVersion: '16.0', generation: 1 },
      { server: 'offline-db-sql', database: 'master', authentication: 'sql', username: 'sa', trustServerCertificate: true }
    )
    const pins = new ExplorerPinsService({})
    const serverKey = serverTargetKey({ options: { server: 'offline-db-sql', authentication: 'sql', username: 'sa' } })
    pins.pin(serverKey, { ref: dbRef('OfflineDb'), label: 'OfflineDb', icon: 'database' })

    let offline = true
    const missingCallbacks: { label: string; serverKey: string; pinKey: string }[] = []
    const explorer = new ExplorerService({
      api: {
        explorerChildren: vi.fn(async params => {
          if (params.node.type === 'object' && params.node.object.kind === 'server') {
            return { ok: true as const, value: { nodes: [{ ref: { type: 'folder' as const, owner: { kind: 'server' as const }, folder: 'databases' as const }, label: 'Databases', icon: 'folder' as const, hasChildren: true }], elapsedMs: 1 } }
          }
          if (params.node.type === 'object' && params.node.object.kind === 'database' && params.node.object.name === 'OfflineDb') {
            if (offline) return { ok: true as const, value: { nodes: [], elapsedMs: 1, error: { code: 'NOT_FOUND' as const, message: 'Database OfflineDb is not accessible.', retryable: false } } }
            return { ok: true as const, value: { nodes: [{ ref: { type: 'folder' as const, owner: dbRef('OfflineDb'), folder: 'tables' as const }, label: 'Tables', icon: 'folder' as const, hasChildren: true }], elapsedMs: 1 } }
          }
          return { ok: true as const, value: { nodes: [], elapsedMs: 1 } }
        }),
        explorerCancel: vi.fn(async () => ({ ok: true as const, value: { cancelled: 0 } }))
      },
      connections,
      events: new EventBus(),
      pins,
      onMissingPin: info => { missingCallbacks.push(info) },
      schedule: cb => cb()
    })
    await Promise.resolve(); await Promise.resolve()

    const pinnedDb = explorer.settle().rows.nodes.find(n => n?.pinnedItem && n.label === 'OfflineDb')!
    explorer.expand(pinnedDb.id)
    await Promise.resolve(); await Promise.resolve()

    // Pin is preserved, marked missing, and notifies caller so a Remove Pin toast can be raised
    expect(pins.pinsFor(serverKey)).toHaveLength(1)
    expect(explorer.node(pinnedDb.id)?.note?.label).toBe('(missing)')
    expect(explorer.node(pinnedDb.id)?.error?.action).toBe('removePin')
    expect(missingCallbacks).toHaveLength(1)
    expect(missingCallbacks[0]).toMatchObject({ label: 'OfflineDb', serverKey })

    // Once the database comes back online, Refresh reloads it and clears the (missing) marker
    offline = false
    explorer.refresh(pinnedDb.id)
    await Promise.resolve(); await Promise.resolve()
    expect(explorer.node(pinnedDb.id)?.load).toBe('loaded')
    expect(explorer.node(pinnedDb.id)?.note).toBeUndefined()
    expect(pins.pinsFor(serverKey)).toHaveLength(1)

    explorer.dispose()
    pins.dispose()
    connections.dispose()
  })

  it('propagates child-folder NOT_FOUND on a pinned table (e.g. Columns) to the owning pinned item with Remove missing pin recovery and ignores detached pinned folders in collapseAll', async () => {
    const connections = new ConnectionService()
    const connId = '99999999-9999-4999-8999-999999999998'
    const conn2Id = '99999999-9999-4999-8999-999999999997'
    connections.add(
      { id: connId, server: 'child-notfound-sql', database: 'master', serverVersion: '16.0', generation: 1 },
      { server: 'child-notfound-sql', database: 'master', authentication: 'sql', username: 'sa', trustServerCertificate: true }
    )
    connections.add(
      { id: conn2Id, server: 'disconnect-sql', database: 'master', serverVersion: '16.0', generation: 1 },
      { server: 'disconnect-sql', database: 'master', authentication: 'sql', username: 'sa', trustServerCertificate: true }
    )
    const pins = new ExplorerPinsService({})
    const serverKey = serverTargetKey({ options: { server: 'child-notfound-sql', authentication: 'sql', username: 'sa' } })
    const server2Key = serverTargetKey({ options: { server: 'disconnect-sql', authentication: 'sql', username: 'sa' } })
    const orders = tableRef('Orders', 'Sales', 'dbo')
    pins.pin(serverKey, { ref: orders, label: 'dbo.Orders', icon: 'table', sublabel: '(Sales)' })
    pins.pin(server2Key, { ref: dbRef('AppData'), label: 'AppData', icon: 'database' })

    let columnsMissing = true
    const missingEvents: { label: string; serverKey: string; pinKey: string }[] = []
    const explorer = new ExplorerService({
      api: {
        explorerChildren: vi.fn(async params => {
          if (params.node.type === 'object' && params.node.object.kind === 'server') {
            return { ok: true as const, value: { nodes: [{ ref: { type: 'folder' as const, owner: { kind: 'server' as const }, folder: 'databases' as const }, label: 'Databases', icon: 'folder' as const, hasChildren: true }], elapsedMs: 1 } }
          }
          if (params.node.type === 'object' && params.node.object.kind === 'table') {
            return { ok: true as const, value: { nodes: [{ ref: { type: 'folder' as const, owner: orders, folder: 'columns' as const }, label: 'Columns', icon: 'folder' as const, hasChildren: true }], elapsedMs: 1 } }
          }
          if (params.node.type === 'folder' && params.node.folder === 'columns') {
            if (columnsMissing) {
              return { ok: true as const, value: { nodes: [], elapsedMs: 1, error: { code: 'NOT_FOUND' as const, message: 'Table dbo.Orders no longer exists.', retryable: false, action: 'refreshParent' as const } } }
            }
            return { ok: true as const, value: { nodes: [{ ref: { type: 'object' as const, object: { kind: 'column' as const, database: 'Sales', parent: { kind: 'table' as const, schema: 'dbo', name: 'Orders' }, name: 'Id' } }, label: 'Id', icon: 'symbol-field' as const, hasChildren: false }], elapsedMs: 1 } }
          }
          return { ok: true as const, value: { nodes: [], elapsedMs: 1 } }
        }),
        explorerCancel: vi.fn(async () => ({ ok: true as const, value: { cancelled: 0 } }))
      },
      connections,
      events: new EventBus(),
      pins,
      onMissingPin: info => { missingEvents.push(info) },
      schedule: cb => cb()
    })
    await Promise.resolve(); await Promise.resolve()

    // L1: Disconnecting server 2 detaches its pinnedFolder; collapseAll must NOT mark server 2's pinned folder collapsed
    connections.disconnected(conn2Id)
    explorer.collapseAll()
    expect(pins.isCollapsed(server2Key)).toBe(false)
    expect(pins.isCollapsed(serverKey)).toBe(true)

    // Re-expand server 1's Pinned -> pinned dbo.Orders -> Columns (which gets NOT_FOUND)
    const pinnedFolder = explorer.settle().rows.nodes.find(n => n?.syntheticKind === 'pinnedFolder' && n.connectionId === connId)!
    explorer.expand(pinnedFolder.id)
    const pinnedTable = explorer.settle().rows.nodes.find(n => n?.pinnedItem && n.label === 'dbo.Orders')!
    explorer.expand(pinnedTable.id)
    await Promise.resolve(); await Promise.resolve()
    const columnsFolder = explorer.settle().rows.nodes.find(n => n?.kind === 'folder' && n.folder === 'columns' && n.parent === pinnedTable.id)!
    explorer.expand(columnsFolder.id)
    await Promise.resolve(); await Promise.resolve()

    // M1: Pin stays intact, owning pinned table is marked (missing), Columns error row offers removePin, and onMissingPin fired
    expect(pins.pinsFor(serverKey)).toHaveLength(1)
    expect(explorer.node(pinnedTable.id)?.note?.label).toBe('(missing)')
    expect(explorer.node(columnsFolder.id)?.error?.action).toBe('removePin')
    const colsErrorRowId = syntheticId(columnsFolder.id, RowKind.Error)
    expect(explorer.rowText(colsErrorRowId)).toContain('remove missing pin')
    expect(missingEvents).toHaveLength(1)
    expect(missingEvents[0]).toMatchObject({ label: 'dbo.Orders', serverKey, pinKey: pinnedTable.pinKey })

    // Refreshing Columns once table is accessible clears (missing) on the owning pinned table
    columnsMissing = false
    explorer.refresh(columnsFolder.id)
    await Promise.resolve(); await Promise.resolve()
    expect(explorer.node(pinnedTable.id)?.note).toBeUndefined()
    expect(explorer.node(columnsFolder.id)?.load).toBe('loaded')

    // Triggering NOT_FOUND again and executing the error row's recovery action removes the missing pin
    columnsMissing = true
    explorer.refresh(columnsFolder.id)
    await Promise.resolve(); await Promise.resolve()
    expect(explorer.node(columnsFolder.id)?.error?.action).toBe('removePin')
    explorer.retry(colsErrorRowId)
    expect(pins.pinsFor(serverKey)).toHaveLength(0)

    explorer.dispose()
    pins.dispose()
    connections.dispose()
  })

  it('fits the full documented limit (256 servers × 64 pins) in compact JSON, survives collapsing all servers, and refuses oversized states in pinObject', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'varia-pins-full-limit-'))
    try {
      const file = join(dir, 'explorer-pins.json')
      const store = new ExplorerPinsStore(file)
      let state = emptyExplorerPinsState()
      const fixedNow = () => new Date('2026-12-13T00:00:00.000Z')
      for (let s = 0; s < explorerPinsLimits.maxServers; s++) {
        const key = `sqlserver:prod-sql-${String(s).padStart(3, '0')}.corp.local|sql|app_reader`
        for (let p = 0; p < explorerPinsLimits.maxPinsPerServer; p++) {
          const added = pinObject(state, key, {
            ref: tableRef(`Orders_${p}`, `AppDb_${s % 8}`, 'dbo'),
            label: `dbo.Orders_${p}`,
            icon: 'table',
            sublabel: `(AppDb_${s % 8})`
          }, fixedNow)
          expect(added.added, `server ${s} pin ${p}`).toBe(true)
          state = added.state
        }
      }
      expect(Object.keys(state.byServer)).toHaveLength(explorerPinsLimits.maxServers)
      expect(serializedExplorerPinsBytes(state)).toBeLessThanOrEqual(explorerPinsLimits.fileBytes)

      // Persist full documented limit and collapse every server's Pinned folder: must still save cleanly
      await store.save(state)
      const collapsedAll = setPinnedFoldersCollapsed(state, Object.keys(state.byServer), true)
      await store.save(collapsedAll)
      const reloaded = await store.load()
      expect(reloaded.warning).toBeUndefined()
      expect(Object.keys(reloaded.state.byServer)).toHaveLength(explorerPinsLimits.maxServers)
      expect(Object.keys(reloaded.state.collapsed ?? {})).toHaveLength(explorerPinsLimits.maxServers)

      // Oversized pins approaching fileBytes must be refused by pinObject with limitReason: 'fileBytes'
      let bigState = emptyExplorerPinsState()
      const bigName = 'T'.repeat(120)
      const bigDb = 'D'.repeat(120)
      const bigLabel = 'L'.repeat(explorerPinsLimits.maxLabelChars)
      const bigSublabel = 'S'.repeat(explorerPinsLimits.maxSublabelChars)
      let hitFileBytes = false
      outer: for (let s = 0; s < explorerPinsLimits.maxServers; s++) {
        const key = `sqlserver:${'h'.repeat(480)}-${String(s).padStart(3, '0')}|sql|u`
        for (let p = 0; p < explorerPinsLimits.maxPinsPerServer; p++) {
          const res = pinObject(bigState, key, {
            ref: tableRef(`${bigName}_${p}`, bigDb, 'dbo'),
            label: bigLabel,
            icon: 'table',
            sublabel: bigSublabel
          }, fixedNow)
          if (!res.added) {
            expect(res.limitReached).toBe(true)
            expect(res.limitReason).toBe('fileBytes')
            hitFileBytes = true
            break outer
          }
          bigState = res.state
        }
      }
      expect(hitFileBytes).toBe(true)
      // And the accepted state right up to the refusal still saves cleanly even with all servers collapsed
      const storeBig = new ExplorerPinsStore(join(dir, 'explorer-pins-big.json'))
      await storeBig.save(setPinnedFoldersCollapsed(bigState, Object.keys(bigState.byServer), true))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, heavyTimeout)

  it('keeps Pinned toggle, unpin, and Collapse All O(pins) with 100k loaded rows and 64 unloaded pins across 4 servers', async () => {
    const serverCount = 4
    const tablesPerServer = 25_000
    const pageSize = 5_000
    const connections = new ConnectionService()
    const pins = new ExplorerPinsService({})
    const serverIds: string[] = []
    const serverKeys: string[] = []

    for (let s = 0; s < serverCount; s++) {
      const id = `00000000-0000-4000-8000-${String(s + 1).padStart(12, '0')}`
      const name = `scale-sql-${s + 1}`
      serverIds.push(id)
      connections.add(
        { id, server: name, database: 'master', serverVersion: '16.0', generation: 1 },
        { server: name, database: 'master', authentication: 'sql', username: 'sa', trustServerCertificate: true }
      )
      const key = serverTargetKey({ options: { server: name, authentication: 'sql', username: 'sa' } })
      serverKeys.push(key)
      for (let p = 0; p < explorerPinsLimits.maxPinsPerServer; p++) {
        pins.pin(key, {
          ref: tableRef(`UnloadedPin_${s}_${p}`, 'UnloadedDb', 'dbo'),
          label: `dbo.UnloadedPin_${s}_${p}`,
          icon: 'table',
          sublabel: '(UnloadedDb)'
        })
      }
    }

    const explorer = new ExplorerService({
      api: {
        explorerChildren: vi.fn(async params => {
          if (params.node.type === 'object' && params.node.object.kind === 'server') {
            return { ok: true as const, value: { nodes: [{ ref: { type: 'folder' as const, owner: { kind: 'server' as const }, folder: 'databases' as const }, label: 'Databases', icon: 'folder' as const, hasChildren: true }], elapsedMs: 1 } }
          }
          if (params.node.type === 'folder' && params.node.folder === 'databases') {
            return { ok: true as const, value: { nodes: [{ ref: { type: 'object' as const, object: dbRef('BigDb') }, label: 'BigDb', icon: 'database' as const, hasChildren: true }], elapsedMs: 1 } }
          }
          if (params.node.type === 'object' && params.node.object.kind === 'database') {
            return { ok: true as const, value: { nodes: [{ ref: { type: 'folder' as const, owner: dbRef('BigDb'), folder: 'tables' as const }, label: 'Tables', icon: 'folder' as const, hasChildren: true }], elapsedMs: 1 } }
          }
          if (params.node.type === 'folder' && params.node.folder === 'tables') {
            const offset = params.cursor ? Number(params.cursor) : 0
            const end = Math.min(tablesPerServer, offset + pageSize)
            const nodes = []
            for (let i = offset; i < end; i++) {
              nodes.push({
                ref: { type: 'object' as const, object: tableRef(`Table_${i}`, 'BigDb', 'dbo') },
                label: `dbo.Table_${i}`,
                icon: 'table' as const,
                hasChildren: false
              })
            }
            return { ok: true as const, value: { nodes, total: tablesPerServer, ...(end < tablesPerServer ? { cursor: String(end) } : {}), elapsedMs: 1 } }
          }
          return { ok: true as const, value: { nodes: [], elapsedMs: 1 } }
        }),
        explorerCancel: vi.fn(async () => ({ ok: true as const, value: { cancelled: 0 } }))
      },
      connections,
      events: new EventBus(),
      pins,
      limits: { pageSize, folderCap: tablesPerServer + 100, nodeBudget: serverCount * tablesPerServer + 50_000 },
      schedule: cb => cb()
    })

    const flushAll = async () => {
      for (let i = 0; i < 40; i++) await Promise.resolve()
    }
    await flushAll()

    // Expand Databases -> BigDb -> Tables on all 4 servers so 100,000 table nodes are loaded in this.nodes
    for (const connId of serverIds) {
      const dbs = explorer.folderNode(connId, { kind: 'server' }, 'databases')!
      explorer.expand(dbs)
      await flushAll()
      const dbNode = explorer.node(dbs)!.children![0]!
      explorer.expand(dbNode.id)
      await flushAll()
      const tablesFolder = explorer.folderNode(connId, dbRef('BigDb'), 'tables')!
      explorer.expand(tablesFolder)
      await flushAll()
      expect(explorer.node(tablesFolder)!.children!.length).toBe(tablesPerServer)
    }
    // Collapse Tables folders so flatten() stays small while all 100,000 nodes remain in ExplorerService's node table
    for (const connId of serverIds) {
      explorer.collapse(explorer.folderNode(connId, dbRef('BigDb'), 'tables')!)
    }
    explorer.settle()
    expect(explorer.size).toBeGreaterThanOrEqual(serverCount * tablesPerServer)

    const pinnedFolder0 = explorer.settle().rows.nodes.find(n => n?.syntheticKind === 'pinnedFolder' && n.connectionId === serverIds[0])!
    expect(pinnedFolder0.expanded).toBe(true)

    // 1. Meter Pinned toggle (collapse + expand): must NOT scan the 100k nodes
    let tableLookups = 0
    const origGet = explorer.table.get
    explorer.table.get = function (id: number) { tableLookups++; return origGet.call(this, id) }
    try {
      tableLookups = 0
      const toggleMeter = meterWork(() => {
        explorer.collapse(pinnedFolder0.id)
        explorer.expand(pinnedFolder0.id)
        explorer.settle()
      })
      expect(tableLookups).toBeLessThan(1_000)
      expect(toggleMeter.work.elements).toBeLessThan(5_000)

      // 2. Meter single unpin on server 0: must only sync server 0 in O(pins), never scanning 100k nodes
      tableLookups = 0
      const firstPinKey = pins.pinsFor(serverKeys[0])[0]!.key
      const unpinMeter = meterWork(() => {
        pins.unpin(serverKeys[0], firstPinKey)
        explorer.settle()
      })
      expect(tableLookups).toBeLessThan(1_000)
      expect(unpinMeter.work.elements).toBeLessThan(5_000)

      // 3. Meter Collapse All across all 4 servers: must batch pinned-folder collapse into ONE pins publish
      let pinPublishes = 0
      const unsub = pins.subscribe(() => { pinPublishes++ })
      tableLookups = 0
      const collapseStart = cpuNow()
      const collapseMeter = meterWork(() => {
        explorer.collapseAll()
        explorer.settle()
      })
      const collapseMs = cpuNow() - collapseStart
      unsub()
      expect(pinPublishes).toBe(1)
      expect(tableLookups).toBeLessThan(1_000)
      expect(collapseMeter.work.elements).toBeLessThan(5_000)
      expect(collapseMs).toBeLessThan(250)
      for (const key of serverKeys) expect(pins.isCollapsed(key)).toBe(true)
    } finally {
      explorer.table.get = origGet
      explorer.dispose()
      pins.dispose()
      connections.dispose()
    }
  }, heavyTimeout)
})
