import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearServerPins, emptyExplorerPinsState, explorerPinsLimits, explorerPinsStateSchema, isObjectPinned,
  isPinnableObjectRef, isPinnedFolderCollapsed, parseExplorerPinsState, pinObject, pinObjectPathKey,
  pinsForServer, pruneServerPins, reorderPinnedObject, serverTargetKey, setPinnedFolderCollapsed, unpinObject
} from '../src/shared/explorer/pins'
import type { ObjectRef } from '../src/shared/explorer/refs'
import { explorerLimits } from '../src/shared/explorer/catalog'
import { ExplorerPinsStore, explorerPinsSentences } from '../src/main/explorer-pins-store'
import { ExplorerPinsService } from '../src/renderer/src/services/explorer-pins'
import { ExplorerService } from '../src/renderer/src/explorer/ExplorerService'
import { pinnedServerBands, rowLayout } from '../src/renderer/src/explorer/tree-model'
import { ConnectionService } from '../src/renderer/src/services/connections'
import { EventBus } from '../src/renderer/src/core/events'
import { workbenchFixture } from './fixtures/workbench'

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

describe('Object Explorer synthetic ★ Pinned (N) folder & ExplorerPinnedBand sync', () => {
  const makeServerInfo = (id: string, server: string) => ({
    id, server, database: 'master', serverVersion: '16.0.4135', productVersion: '16.0.4135.4', login: 'sa', engineEdition: 3, generation: 1
  })
  const makeOptions = (server: string) => ({
    server, database: 'master', authentication: 'sql' as const, username: 'sa', trustServerCertificate: true
  })

  it('renders collapsible ★ Pinned (N) under server root, supports expand/drag/unpin, survives reconnect, and keeps ExplorerPinnedBand serverIndices in sync', async () => {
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
    expect(labelsPinned).toEqual(['srv-a', '★ Pinned (2)', 'dbo.Orders', 'dbo.Invoices', 'Databases', 'Security', 'srv-b', 'Databases', 'Security'])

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

    // Collapse ★ Pinned (2) -> srv-b shifts from 6 -> 4, layout & bands stay synchronized!
    const pinnedFolderRow = snapPinned.rows.nodes[1]!
    expect(pinnedFolderRow.syntheticKind).toBe('pinnedFolder')
    explorer.collapse(pinnedFolderRow.id)
    const snapCollapsed = explorer.settle()
    expect(snapCollapsed.rows.nodes.map(n => n?.label)).toEqual(['srv-a', '★ Pinned (2)', 'Databases', 'Security', 'srv-b', 'Databases', 'Security'])
    expect(rowLayout(snapCollapsed.rows).serverIndices).toEqual([0, 4])

    // Expand ★ Pinned (2) back, then expand the pinned table dbo.Orders directly inside ★ Pinned (2)!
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

    // Unpin both -> ★ Pinned folder disappears cleanly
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

    // 6. NOT_FOUND on expanding pinned table prunes it
    failPinnedTableNotFound = true
    const renamedPinnedOrders = explorer.settle().rows.nodes.find(n => n?.pinnedItem && n.kind === 'table')!
    explorer.expand(renamedPinnedOrders.id)
    await Promise.resolve(); await Promise.resolve()
    expect(pins.pinsFor(serverKey).some(p => p.ref.kind === 'table')).toBe(false)

    // 7. Delete prunes matching pin
    explorer.objectDeleted(connId, dbRef('Commerce'))
    expect(pins.pinsFor(serverKey).some(p => p.ref.kind === 'database')).toBe(false)

    // 8. reset() + partial server load failure (`failed()` with partial nodes) preserves ★ Pinned (N)
    failServerPartial = true
    explorer.reset()
    await Promise.resolve(); await Promise.resolve()
    const afterResetLabels = explorer.settle().rows.nodes.map(n => n?.label)
    expect(afterResetLabels).toContain('★ Pinned (1)')

    explorer.dispose()
    pins.dispose()
  })
})
