import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assignConnectionToFolder, connectionFolderLimits, connectionFolderMemberKey, connectionFoldersStateSchema,
  createConnectionFolder, deleteConnectionFolder, emptyConnectionFoldersState, folderIdOfConnection, folderOfConnection,
  groupConnectionsByFolder, parseConnectionFoldersState, renameConnectionFolder, reorderConnectionFolder,
  reorderConnectionInFolder, setConnectionFolderCollapsed
} from '../src/shared/connection-folders'
import { explorerLimits } from '../src/shared/explorer/catalog'
import { connectionTargetOptions, type PersistedConnectionTarget } from '../src/shared/connection-targets'
import { ConnectionFoldersStore, connectionFoldersSentences } from '../src/main/connection-folders-store'
import { ConnectionFoldersService } from '../src/renderer/src/services/connection-folders'
import { ExplorerService } from '../src/renderer/src/explorer/ExplorerService'
import { pinnedServerBands, rowLayout } from '../src/renderer/src/explorer/tree-model'
import { ConnectionService } from '../src/renderer/src/services/connections'
import { ConnectionTargetService } from '../src/renderer/src/services/connection-targets'
import { EventBus } from '../src/renderer/src/core/events'
import { readyBackend, workbenchFixture } from './fixtures/workbench'

const folderAId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const folderBId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const folderCId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

describe('shared connection folders model & schema', () => {
  it('supports CRUD, duplicate-name checks, max bounds, reorder, assignment, and grouping', () => {
    let state = emptyConnectionFoldersState()

    // Create two folders
    const createdA = createConnectionFolder(state, '  Production  ', folderAId)
    expect(createdA.ok).toBe(true)
    if (!createdA.ok) return
    expect(createdA.folder.name).toBe('Production')
    state = createdA.state

    // Reject duplicate name case-insensitively
    expect(createConnectionFolder(state, 'production', folderBId).ok).toBe(false)
    // Reject blank or control chars
    expect(createConnectionFolder(state, '   ', folderBId).ok).toBe(false)
    expect(createConnectionFolder(state, 'Prod\u0007', folderBId).ok).toBe(false)

    const createdB = createConnectionFolder(state, 'Staging', folderBId)
    expect(createdB.ok).toBe(true)
    if (!createdB.ok) return
    state = createdB.state

    // Rename folder
    const renamed = renameConnectionFolder(state, folderBId, 'Staging & QA')
    expect(renamed.ok).toBe(true)
    if (!renamed.ok) return
    state = renamed.state
    expect(state.folders[1]!.name).toBe('Staging & QA')
    // Duplicate rename rejected
    expect(renameConnectionFolder(state, folderBId, 'PRODUCTION').ok).toBe(false)

    // Assign connections & reorder inside folder
    const key1 = connectionFolderMemberKey({ options: { server: 'prod-1', authentication: 'windows' } })
    const key2 = connectionFolderMemberKey({ options: { server: 'prod-2', authentication: 'windows' } })
    const key3 = connectionFolderMemberKey({ options: { server: 'dev-1', authentication: 'windows' } })

    state = assignConnectionToFolder(state, key1, folderAId).state
    state = assignConnectionToFolder(state, key2, folderAId).state
    expect(folderOfConnection(state, key1)?.name).toBe('Production')
    expect(folderIdOfConnection(state, key3)).toBeUndefined()

    const reorderedMember = reorderConnectionInFolder(state, folderAId, key2, 0)
    expect(reorderedMember.moved).toBe(true)
    state = reorderedMember.state

    const items = [
      { name: 'prod-1', key: key1 },
      { name: 'prod-2', key: key2 },
      { name: 'dev-1', key: key3 }
    ]
    const grouped = groupConnectionsByFolder(state, items, item => item.key)
    expect(grouped.groups.map(g => g.folder.name)).toEqual(['Production', 'Staging & QA'])
    expect(grouped.groups[0]!.items.map(i => i.name)).toEqual(['prod-2', 'prod-1'])
    expect(grouped.groups[1]!.items).toEqual([])
    expect(grouped.ungrouped.map(i => i.name)).toEqual(['dev-1'])

    // Reorder folders
    const reorderedFolder = reorderConnectionFolder(state, folderBId, 0)
    expect(reorderedFolder.moved).toBe(true)
    state = reorderedFolder.state
    expect(state.folders.map(f => f.id)).toEqual([folderBId, folderAId])

    // Collapse state
    state = setConnectionFolderCollapsed(state, folderAId, true)
    expect(state.folders.find(f => f.id === folderAId)?.collapsed).toBe(true)

    // Delete folder moves its assigned connections back to ungrouped
    const deleted = deleteConnectionFolder(state, folderAId)
    expect(deleted.removed).toBe(true)
    state = deleted.state
    expect(folderIdOfConnection(state, key1)).toBeUndefined()
    expect(folderIdOfConnection(state, key2)).toBeUndefined()
    expect(state.folders.map(f => f.id)).toEqual([folderBId])
  })

  it('enforces maxFolders and rejects prototype pollution & inconsistent folder ids in schema', () => {
    let state = emptyConnectionFoldersState()
    for (let i = 0; i < connectionFolderLimits.maxFolders; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
      const created = createConnectionFolder(state, `Folder ${i}`, id)
      expect(created.ok).toBe(true)
      if (created.ok) state = created.state
    }
    expect(createConnectionFolder(state, 'Overflow', folderCId).ok).toBe(false)

    // Prototype pollution rejected
    const protoPayload = JSON.parse(`{"version":1,"folders":[{"id":"${folderAId}","name":"Prod"}],"assignments":{"__proto__":"${folderAId}"}}`)
    expect(connectionFoldersStateSchema.safeParse(protoPayload).success).toBe(false)
    expect(connectionFoldersStateSchema.safeParse({
      version: 1,
      folders: [{ id: folderAId, name: 'Prod' }],
      assignments: { constructor: folderAId }
    }).success).toBe(false)

    // Unknown folder ID in assignments rejected
    expect(connectionFoldersStateSchema.safeParse({
      version: 1,
      folders: [{ id: folderAId, name: 'Prod' }],
      assignments: { 'sqlserver:a|windows': folderBId }
    }).success).toBe(false)

    // Null-prototype records on parsed state
    const parsed = parseConnectionFoldersState({
      version: 1,
      folders: [{ id: folderAId, name: 'Prod' }],
      assignments: { 'sqlserver:a|windows': folderAId }
    })
    expect(Object.getPrototypeOf(parsed.assignments)).toBeNull()
  })
})

describe('ConnectionFoldersStore persistence & smoke guard', () => {
  const dirs: string[] = []
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  })
  const makeDir = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'varia-folders-'))
    dirs.push(dir)
    return dir
  }

  it('atomically persists and reloads folder definitions and assignments', async () => {
    const dir = await makeDir()
    const file = join(dir, 'connection-folders.json')
    const store = new ConnectionFoldersStore(file)
    expect((await store.load()).state.folders).toEqual([])

    let state = emptyConnectionFoldersState()
    const created = createConnectionFolder(state, 'Analytics', folderAId)
    if (!created.ok) throw new Error('expected ok')
    state = assignConnectionToFolder(created.state, 'bigquery:my-proj|gcloud', folderAId).state
    await store.save(state)

    const reloaded = await new ConnectionFoldersStore(file).load()
    expect(reloaded.warning).toBeUndefined()
    expect(reloaded.state.folders).toEqual([{ id: folderAId, name: 'Analytics' }])
    expect(reloaded.state.assignments['bigquery:my-proj|gcloud']).toBe(folderAId)
  })

  it('quarantines invalid JSON files and preserves originals', async () => {
    const dir = await makeDir()
    const file = join(dir, 'connection-folders.json')
    await writeFile(file, '{"version":1,"folders":"bad"}', 'utf8')
    const store = new ConnectionFoldersStore(file)
    const loaded = await store.load()
    expect(loaded.warning).toContain('unsupported values')
    expect(loaded.state.folders).toEqual([])
    const files = await readdir(dir)
    expect(files.some(name => name.startsWith('connection-folders.json.invalid-'))).toBe(true)
  })

  it('refuses to overwrite unreadable files even when save() is called before load()', async () => {
    const writeSpy = vi.fn(async () => {})
    const store = new ConnectionFoldersStore('/private/connection-folders.json', {
      io: {
        readJsonFile: async () => { throw new Error('EPERM /private/connection-folders.json') },
        quarantine: async () => {},
        writeBytesAtomic: writeSpy
      }
    })
    await expect(store.save(emptyConnectionFoldersState())).rejects.toThrow(connectionFoldersSentences.unreadable)
    expect(writeSpy).not.toHaveBeenCalled()
    await expect(store.load()).rejects.toThrow(connectionFoldersSentences.unreadable)
  })

  it('queues pre-load ConnectionFoldersService mutations and replays onto loaded state without overwriting disk', async () => {
    let resolveLoad!: (value: { ok: true; value: { state: ReturnType<typeof emptyConnectionFoldersState> } }) => void
    const loadPromise = new Promise<{ ok: true; value: { state: ReturnType<typeof emptyConnectionFoldersState> } }>(resolve => { resolveLoad = resolve })
    const saveSpy = vi.fn(async (state: ReturnType<typeof emptyConnectionFoldersState>) => ({ ok: true as const, value: state }))
    const service = new ConnectionFoldersService({
      api: {
        loadConnectionFolders: () => loadPromise,
        saveConnectionFolders: saveSpy
      }
    })

    const loading = service.load()
    const created = service.createFolder('Staging', folderBId)
    expect(created.ok).toBe(true)
    service.assignConnection('sqlserver:stage-1|windows', folderBId)
    expect(saveSpy).not.toHaveBeenCalled()

    const diskCreated = createConnectionFolder(emptyConnectionFoldersState(), 'Production', folderAId)
    if (!diskCreated.ok) throw new Error('expected ok')
    const diskState = assignConnectionToFolder(diskCreated.state, 'sqlserver:prod-1|windows', folderAId).state
    resolveLoad({ ok: true, value: { state: diskState } })
    await loading
    await Promise.resolve()

    expect(service.getSnapshot().folders.map(f => f.name)).toEqual(['Production', 'Staging'])
    expect(service.folderIdOf('sqlserver:prod-1|windows')).toBe(folderAId)
    expect(service.folderIdOf('sqlserver:stage-1|windows')).toBe(folderBId)
    expect(saveSpy).toHaveBeenCalledTimes(1)
    service.dispose()
  })

  it('surfaces a warning when assignConnection hits maxItemsPerFolder cap', () => {
    const warnings: string[] = []
    const service = new ConnectionFoldersService({ onWarning: message => warnings.push(message) })
    service.createFolder('Full', folderAId)
    for (let i = 0; i < connectionFolderLimits.maxItemsPerFolder; i++) {
      expect(service.assignConnection(`sqlserver:srv-${i}|windows`, folderAId)).toBe(true)
    }
    expect(service.assignConnection('sqlserver:srv-overflow|windows', folderAId)).toBe(false)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(`${connectionFolderLimits.maxItemsPerFolder}`)
    // Silent mode returns the warning text for ConnectDialog's own .connect-outcome without firing main-window toast
    const silentOutcome = service.assignConnectionOutcome('sqlserver:srv-overflow-2|windows', folderAId, undefined, { silent: true })
    expect(silentOutcome.changed).toBe(false)
    expect(silentOutcome.warning).toContain(`${connectionFolderLimits.maxItemsPerFolder}`)
    expect(warnings).toHaveLength(1)
    service.dispose()
  })

  it('reorders visible-subset slots in reorderConnectionInFolder and end-to-end via ExplorerService.moveServer without displacing offline saved items', () => {
    let state = emptyConnectionFoldersState()
    const created = createConnectionFolder(state, 'Production', folderAId)
    if (!created.ok) throw new Error('expected ok')
    state = created.state
    state = assignConnectionToFolder(state, 'offline-1', folderAId).state
    state = assignConnectionToFolder(state, 'online-A', folderAId).state
    state = assignConnectionToFolder(state, 'online-B', folderAId).state
    expect(state.itemOrder?.[folderAId]).toEqual(['offline-1', 'online-A', 'online-B'])

    const moved = reorderConnectionInFolder(state, folderAId, 'online-A', 1, ['online-A', 'online-B'])
    expect(moved.moved).toBe(true)
    expect(moved.state.itemOrder?.[folderAId]).toEqual(['offline-1', 'online-B', 'online-A'])

    // End-to-end via ExplorerService.moveServer when an offline saved profile occupies slot 0 in itemOrder
    const targetRegistry = new ConnectionTargetService()
    targetRegistry.markLostBefore(1)
    const connections = new ConnectionService(targetRegistry)
    const folders = new ConnectionFoldersService({})
    const events = new EventBus()
    const offlineKey = connectionFolderMemberKey({ options: { server: 'offline-1', authentication: 'sql', username: 'sa' } })
    const onlineAOpts = { server: 'online-A', database: 'master', authentication: 'sql' as const, username: 'sa', trustServerCertificate: true }
    const onlineBOpts = { server: 'online-B', database: 'master', authentication: 'sql' as const, username: 'sa', trustServerCertificate: true }
    const onlineAKey = connectionFolderMemberKey({ options: onlineAOpts })
    const onlineBKey = connectionFolderMemberKey({ options: onlineBOpts })

    folders.createFolder('Production', folderAId)
    folders.assignConnection(offlineKey, folderAId)
    folders.assignConnection(onlineAKey, folderAId)
    folders.assignConnection(onlineBKey, folderAId)

    const explorer = new ExplorerService({
      api: {
        explorerChildren: vi.fn(async () => ({ ok: true as const, value: { nodes: [], elapsedMs: 1 } })),
        explorerCancel: vi.fn(async () => ({ ok: true as const, value: { cancelled: 0 } }))
      },
      connections,
      events,
      targets: targetRegistry,
      connectionFolders: folders,
      groupConnectionsByFolder: { get: () => true, subscribe: () => () => {} },
      schedule: cb => cb()
    })

    const idA = '11111111-1111-4111-8111-111111111111'
    const idB = '22222222-2222-4222-8222-222222222222'
    const auth = { principal: { provider: 'sqlserver' as const, authentication: 'sql' as const, id: 'sa' } }
    const attA = connections.beginConnect(onlineAOpts, 1, idA)!
    connections.accept({ id: idA, targetId: idA, server: 'online-A', database: 'master', serverVersion: '16.0', generation: 1, authentication: auth }, onlineAOpts, idA, auth, attA)
    const attB = connections.beginConnect(onlineBOpts, 1, idB)!
    connections.accept({ id: idB, targetId: idB, server: 'online-B', database: 'master', serverVersion: '16.0', generation: 1, authentication: auth }, onlineBOpts, idB, auth, attB)

    const [rowA, rowB] = explorer.rootIds
    explorer.settle()
    expect(explorer.serverPlace(rowA)).toEqual({ index: 0, count: 2 })
    expect(explorer.moveServer(rowA, 1)).toBe(true)
    expect(folders.getSnapshot().itemOrder?.[folderAId]).toEqual([offlineKey, onlineBKey, onlineAKey])
    const folderNode = explorer.settle().rows.nodes.find(n => n?.syntheticKind === 'connectionFolder')!
    expect(folderNode.children?.map(child => child.id)).toEqual([rowB, rowA])

    explorer.dispose()
    folders.dispose()
    connections.dispose()
    targetRegistry.dispose()
  })

  it('honors profilePathsRefused(smokeProfile): strictly in-memory without disk I/O', async () => {
    const dir = await makeDir()
    const file = join(dir, 'connection-folders.json')
    const readSpy = vi.fn()
    const writeSpy = vi.fn()
    const store = new ConnectionFoldersStore(file, {
      pathsRefused: true,
      io: { readJsonFile: readSpy, quarantine: vi.fn(), writeBytesAtomic: writeSpy }
    })
    expect((await store.load()).state.folders).toEqual([])
    const created = createConnectionFolder(emptyConnectionFoldersState(), 'Prod', folderAId)
    if (!created.ok) throw new Error('expected ok')
    await store.save(created.state)
    expect((await store.load()).state.folders).toHaveLength(1)
    expect(readSpy).not.toHaveBeenCalled()
    expect(writeSpy).not.toHaveBeenCalled()
    expect(await readdir(dir)).toEqual([])
  })
})

describe('Object Explorer Connection Folder grouping & ExplorerPinnedBand sync', () => {
  const makeServerInfo = (id: string, server: string) => ({
    id, server, database: 'master', serverVersion: '16.0.4135', productVersion: '16.0.4135.4', login: 'sa', engineEdition: 3, generation: 1
  })
  const makeOptions = (server: string) => ({
    server, database: 'master', authentication: 'sql' as const, username: 'sa', trustServerCertificate: true
  })

  it('groups server roots by folder when enabled, updates rowLayout/pinnedServerBands accurately, and supports collapse/reorder', async () => {
    const folders = new ConnectionFoldersService({})
    const connections = new ConnectionService()
    const events = new EventBus()
    let groupedSetting = false
    const groupListeners = new Set<() => void>()
    const setGrouped = (value: boolean) => { groupedSetting = value; groupListeners.forEach(fn => fn()) }

    const explorer = new ExplorerService({
      api: {
        explorerChildren: vi.fn(async () => ({
          ok: true as const,
          value: { nodes: [{ ref: { type: 'folder' as const, owner: { kind: 'server' as const }, folder: 'databases' as const }, label: 'Databases', icon: 'folder' as const, hasChildren: true }], elapsedMs: 1 }
        })),
        explorerCancel: vi.fn(async () => ({ ok: true as const, value: { cancelled: 0 } }))
      },
      connections,
      events,
      connectionFolders: folders,
      groupConnectionsByFolder: {
        get: () => groupedSetting,
        subscribe: listener => { groupListeners.add(listener); return () => { groupListeners.delete(listener) } }
      },
      schedule: cb => cb()
    })

    connections.add(makeServerInfo('11111111-1111-4111-8111-111111111111', 'prod-sql'), makeOptions('prod-sql'))
    connections.add(makeServerInfo('22222222-2222-4222-8222-222222222222', 'dev-sql'), makeOptions('dev-sql'))
    await Promise.resolve()
    await Promise.resolve()

    const prodKey = connectionFolderMemberKey({ options: makeOptions('prod-sql') })
    folders.createFolder('Production', folderAId)
    folders.assignConnection(prodKey, folderAId)

    // With setting OFF, flat server roots at level 1
    const snapFlat = explorer.settle()
    expect(snapFlat.rows.nodes.map(n => n?.label)).toEqual(['prod-sql', 'Databases', 'dev-sql', 'Databases'])
    expect(rowLayout(snapFlat.rows).serverIndices).toEqual([0, 2])

    // Enable objectExplorer.groupConnectionsByFolder
    setGrouped(true)
    const snapGrouped = explorer.settle()
    expect(snapGrouped.rows.nodes.map(n => n?.label)).toEqual(['Production', 'prod-sql', 'Databases', 'dev-sql', 'Databases'])
    expect(Array.from(snapGrouped.rows.levels)).toEqual([1, 2, 3, 1, 2])

    // rowLayout identifies ONLY actual server rows (index 1 grouped at level 2, index 3 ungrouped at level 1)
    // and gives Production header normal rowHeight (24px) while giving server rows serverRowHeight (44px)
    const layoutGrouped = rowLayout(snapGrouped.rows)
    expect(layoutGrouped.serverIndices).toEqual([1, 3])
    expect(layoutGrouped.height(0)).toBe(explorerLimits.rowHeight)
    expect(layoutGrouped.height(1)).toBe(explorerLimits.serverRowHeight)
    expect(layoutGrouped.height(3)).toBe(explorerLimits.serverRowHeight)
    expect(layoutGrouped.top(1)).toBe(explorerLimits.rowHeight)
    expect(layoutGrouped.top(3)).toBe(explorerLimits.rowHeight * 2 + explorerLimits.serverRowHeight)

    // Pinned server bands pin ONLY real server rows, never the Connection Folder header
    const bands = pinnedServerBands(layoutGrouped, layoutGrouped.top(3) + 10, 400, 2, 2)
    expect(bands.top.headers).toEqual([1, 3])
    const bandsTight = pinnedServerBands(layoutGrouped, layoutGrouped.top(3) + 10, 200, 2, 2)
    expect(bandsTight.top.headers).toEqual([3])
    expect(bandsTight.top.overflow).toEqual([1])

    // Collapsing Production hides prod-sql and shifts dev-sql up cleanly
    const folderRow = snapGrouped.rows.nodes[0]!
    expect(folderRow.syntheticKind).toBe('connectionFolder')
    expect(explorer.menuNode(folderRow.id)).toMatchObject({ connectionFolder: true, connectionFolderId: folderAId })
    explorer.collapse(folderRow.id)
    const snapCollapsed = explorer.settle()
    expect(snapCollapsed.rows.nodes.map(n => n?.label)).toEqual(['Production', 'dev-sql', 'Databases'])
    expect(rowLayout(snapCollapsed.rows).serverIndices).toEqual([1])

    // Expanding restores grouped server
    explorer.expand(folderRow.id)
    expect(explorer.settle().rows.nodes.map(n => n?.label)).toEqual(['Production', 'prod-sql', 'Databases', 'dev-sql', 'Databases'])

    // Turn setting OFF -> returns cleanly to flat roots with no leaked folder nodes
    setGrouped(false)
    const snapFlatAgain = explorer.settle()
    expect(snapFlatAgain.rows.nodes.map(n => n?.label)).toEqual(['prod-sql', 'Databases', 'dev-sql', 'Databases'])
    expect(Array.from(snapFlatAgain.rows.levels)).toEqual([1, 2, 1, 2])
    expect(rowLayout(snapFlatAgain.rows).serverIndices).toEqual([0, 2])

    explorer.dispose()
    folders.dispose()
  })

  it('wires explorer.groupConnectionsByFolder, explorer.connectFolder, and explorer.disconnectFolder commands', async () => {
    const fixture = workbenchFixture()
    try {
      fixture.api.push(readyBackend())
      expect(fixture.settings.get('objectExplorer.groupConnectionsByFolder')).toBe(false)
      await fixture.commands.execute('explorer.groupConnectionsByFolder', undefined, 'api')
      expect(fixture.settings.get('objectExplorer.groupConnectionsByFolder')).toBe(true)

      fixture.connect({ id: '11111111-1111-4111-8111-111111111111', server: 'srv-folder', database: 'master', serverVersion: '16.0', generation: 1 })
      await Promise.resolve()
      const serverKey = fixture.explorer.serverKeyOf(fixture.explorer.rootIds[0])!
      fixture.connectionFolders.createFolder('Ops', folderAId)
      fixture.connectionFolders.assignConnection(serverKey, folderAId)

      const folderNode = fixture.explorer.settle().rows.nodes.find(n => n?.syntheticKind === 'connectionFolder')!
      const folderMenu = fixture.explorer.menuNode(folderNode.id)!
      expect(folderMenu.connectionFolder).toBe(true)
      expect(folderMenu.connectionFolderId).toBe(folderAId)
      expect(fixture.explorer.folderServerNodes(folderAId)).toHaveLength(1)

      // Connect Folder notifies calmly when all connections in the folder are already connected
      await fixture.commands.execute('explorer.connectFolder', { target: { kind: 'explorer', node: folderMenu } }, 'api')
      expect(fixture.notifications.getSnapshot().visible.some(item => item.message.includes('already connected'))).toBe(true)
    } finally {
      fixture.dispose()
    }
  })

  it('supports multi-server selection, folder-aware moveServer (Alt+Up/Down), reveal expanding collapsed folder, and reset() while groupConnectionsByFolder is ON', async () => {
    const fixture = workbenchFixture()
    const targetIds = [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      '33333333-3333-4333-8333-333333333333',
      '44444444-4444-4444-8444-444444444444'
    ]
    const names = ['prod-1', 'prod-2', 'dev-1', 'dev-2']
    const optsFor = (server: string) => ({ server, database: 'master', authentication: 'sql' as const, username: 'sa', trustServerCertificate: true })
    try {
      fixture.api.push(readyBackend())
      await fixture.commands.execute('explorer.groupConnectionsByFolder', undefined, 'api')

      for (let i = 0; i < 4; i++) {
        fixture.connections.add(
          { id: targetIds[i]!, server: names[i]!, database: 'master', serverVersion: '16.0', generation: 1 },
          optsFor(names[i]!)
        )
      }
      await Promise.resolve()

      const [r1, r2] = fixture.explorer.rootIds
      const k1 = fixture.explorer.serverKeyOf(r1)!
      const k2 = fixture.explorer.serverKeyOf(r2)!
      fixture.connectionFolders.createFolder('Production', folderAId)
      fixture.connectionFolders.assignConnection(k1, folderAId)
      fixture.connectionFolders.assignConnection(k2, folderAId)

      const groupedSnap = fixture.explorer.settle()
      // 1. Multi-server selection works for grouped servers inside Connection Folders!
      expect(fixture.explorer.serverProvider(r1)).toBe('sqlserver')
      expect(fixture.explorer.serverProvider(r2)).toBe('sqlserver')
      expect(groupedSnap.canMultiSelect).toBe(true)
      const toggle1 = fixture.explorer.toggleMultiSelect(r1)
      expect(toggle1.changed).toBe(true)
      const toggle2 = fixture.explorer.toggleMultiSelect(r2)
      expect(toggle2.changed).toBe(true)
      expect(fixture.explorer.multiSelectedTargets().map(t => t.rowId)).toEqual([r1, r2])
      fixture.explorer.clearMultiSelect()

      expect(fixture.commands.isEnabled('explorer.selectAllSqlServers')).toBe(true)
      await fixture.commands.execute('explorer.selectAllSqlServers', undefined, 'api')
      expect(fixture.explorer.multiSelectedTargets()).toHaveLength(4)
      fixture.explorer.clearMultiSelect()

      // 2. Folder-aware serverPlace & moveServer (Alt+Up/Alt+Down): reorders within folder AND among ungrouped separately
      const targetRegistry = new ConnectionTargetService()
      targetRegistry.markLostBefore(1)
      const standaloneConnections = new ConnectionService(targetRegistry)
      const standaloneFolders = new ConnectionFoldersService({})
      standaloneFolders.createFolder('Production', folderAId)
      const standaloneEvents = new EventBus()
      const standaloneExplorer = new ExplorerService({
        api: {
          explorerChildren: vi.fn(async () => ({ ok: true as const, value: { nodes: [], elapsedMs: 1 } })),
          explorerCancel: vi.fn(async () => ({ ok: true as const, value: { cancelled: 0 } }))
        },
        connections: standaloneConnections,
        events: standaloneEvents,
        targets: targetRegistry,
        connectionFolders: standaloneFolders,
        groupConnectionsByFolder: { get: () => true, subscribe: () => () => {} },
        schedule: cb => cb()
      })
      for (let i = 0; i < 4; i++) {
        const opts = optsFor(names[i]!)
        const attempt = standaloneConnections.beginConnect(opts, 1, targetIds[i]!)!
        const auth = { principal: { provider: 'sqlserver' as const, authentication: 'sql' as const, id: 'sa' } }
        standaloneConnections.accept({
          id: targetIds[i]!, targetId: targetIds[i]!, server: names[i]!, database: 'master', serverVersion: '16.0', generation: 1,
          authentication: auth
        }, opts, targetIds[i]!, auth, attempt)
      }
      const [s1, s2, s3, s4] = standaloneExplorer.rootIds
      standaloneFolders.assignConnection(standaloneExplorer.serverKeyOf(s1)!, folderAId)
      standaloneFolders.assignConnection(standaloneExplorer.serverKeyOf(s2)!, folderAId)
      standaloneExplorer.settle()

      expect(standaloneExplorer.serverPlace(s1)).toEqual({ index: 0, count: 2 })
      expect(standaloneExplorer.serverPlace(s2)).toEqual({ index: 1, count: 2 })
      expect(standaloneExplorer.serverPlace(s3)).toEqual({ index: 0, count: 2 })
      expect(standaloneExplorer.serverPlace(s4)).toEqual({ index: 1, count: 2 })

      expect(standaloneExplorer.moveServer(s2, 0)).toBe(true)
      const afterFolderMove = standaloneExplorer.settle()
      const prodFolder = afterFolderMove.rows.nodes.find(n => n?.syntheticKind === 'connectionFolder')!
      expect(prodFolder.children?.map(c => c.id)).toEqual([s2, s1])

      expect(standaloneExplorer.moveServer(s4, 0)).toBe(true)
      const ungroupedOrder = standaloneExplorer.displayRootIds.filter(id => standaloneExplorer.node(id)?.kind === 'server')
      expect(ungroupedOrder).toEqual([s4, s3])

      // 3. select(groupedRoot, { reveal: true }) expands collapsed Connection Folder parent
      standaloneExplorer.collapse(prodFolder.id)
      expect(standaloneExplorer.settle().rows.nodes.some(n => n?.id === s1)).toBe(false)
      standaloneExplorer.select(s1, { reveal: true })
      expect(standaloneExplorer.settle().rows.nodes.some(n => n?.id === s1)).toBe(true)

      // 4. reset() buries/clears connectionFolderNodes and rebuilds cleanly
      standaloneExplorer.reset()
      const afterReset = standaloneExplorer.settle()
      expect(afterReset.rows.nodes.filter(n => n?.syntheticKind === 'connectionFolder')).toHaveLength(1)

      standaloneExplorer.dispose()
      standaloneFolders.dispose()
      standaloneConnections.dispose()
      targetRegistry.dispose()
    } finally {
      fixture.dispose()
    }
  })

  it('Disconnect Folder followed by Connect Folder reconnects eligible targets while skipping connecting/disconnecting targets', async () => {
    const t1 = '11111111-1111-4111-8111-111111111111'
    const t2 = '22222222-2222-4222-8222-222222222222'
    const t3 = '33333333-3333-4333-8333-333333333333'
    const principal = { provider: 'sqlserver' as const, authentication: 'windows' as const, id: 'CONTOSO\\dba' }
    const makeTarget = (id: string, server: string): PersistedConnectionTarget => ({
      id,
      options: connectionTargetOptions({ server, database: 'master', authentication: 'windows', trustServerCertificate: true }),
      details: { autoReconnect: 'off' },
      inExplorer: true,
      resumeWanted: true,
      expectedPrincipal: principal
    })
    const fixture = workbenchFixture({ startupReady: Promise.resolve() })
    let nextConn = 10
    try {
      fixture.api.connect.mockImplementation(async (options, context) => {
        const handleId = `00000000-0000-4000-8000-${String(++nextConn).padStart(12, '0')}`
        return {
          ok: true,
          value: {
            id: handleId,
            targetId: context!.targetId,
            generation: 1,
            server: options.provider === 'bigquery' ? options.project : options.server,
            database: 'master',
            serverVersion: '16.0',
            authentication: { principal }
          }
        }
      })
      fixture.connectionTargets.restore({ version: 1, targets: [makeTarget(t1, 'srv-one'), makeTarget(t2, 'srv-two'), makeTarget(t3, 'srv-connecting')] })
      await fixture.settings.load()
      fixture.api.push(readyBackend(1))
      await fixture.commands.execute('explorer.groupConnectionsByFolder', undefined, 'api')

      // Connect t1 and t2 initially; put t3 into 'connecting' state
      for (const [tid, srv] of [[t1, 'srv-one'], [t2, 'srv-two']] as const) {
        const opts = { server: srv, database: 'master', authentication: 'windows' as const, trustServerCertificate: true }
        const attempt = fixture.connections.beginConnect(opts, 1, tid)!
        const auth = { principal }
        fixture.connections.accept({
          id: `00000000-0000-4000-8000-${String(++nextConn).padStart(12, '0')}`,
          targetId: tid, server: srv, database: 'master', serverVersion: '16.0', generation: 1,
          authentication: auth
        }, opts, tid, auth, attempt)
      }
      fixture.connections.beginConnect({ server: 'srv-connecting', database: 'master', authentication: 'windows', trustServerCertificate: true }, 1, t3)

      fixture.connectionFolders.createFolder('Prod', folderAId)
      for (const srv of ['srv-one', 'srv-two', 'srv-connecting']) {
        fixture.connectionFolders.assignConnection(connectionFolderMemberKey({ options: { server: srv, authentication: 'windows' } }), folderAId)
      }

      const folderNode = fixture.explorer.settle().rows.nodes.find(n => n?.syntheticKind === 'connectionFolder')!
      const folderMenu = fixture.explorer.menuNode(folderNode.id)!

      // Disconnect Folder disconnects t1 & t2 and clears resumeWanted = false
      await fixture.commands.execute('explorer.disconnectFolder', { target: { kind: 'explorer', node: folderMenu } }, 'api')
      expect(fixture.connectionTargets.get(t1)?.lifecycle.state).toBe('disconnected')
      expect(fixture.connectionTargets.get(t1)?.resumeWanted).toBe(false)
      expect(fixture.connectionTargets.get(t2)?.lifecycle.state).toBe('disconnected')
      expect(fixture.connectionTargets.get(t2)?.resumeWanted).toBe(false)
      // t3 stays connecting
      expect(fixture.connectionTargets.get(t3)?.lifecycle.state).toBe('connecting')

      // Connect Folder explicitly reconnects t1 & t2 (despite resumeWanted: false) and excludes t3 (connecting)!
      const reconnectSpy = vi.spyOn(fixture.startupReconnect, 'reconnectTargets')
      await fixture.commands.execute('explorer.connectFolder', { target: { kind: 'explorer', node: folderMenu } }, 'api')
      expect(reconnectSpy).toHaveBeenCalledTimes(1)
      expect(reconnectSpy.mock.calls[0]![1]).toEqual([t1, t2])
      expect(reconnectSpy.mock.results[0]?.value).toBe(2)
      await fixture.startupReconnect.whenIdle()
      expect(fixture.connectionTargets.get(t1)?.lifecycle.state).toBe('connected')
      expect(fixture.connectionTargets.get(t2)?.lifecycle.state).toBe('connected')
    } finally {
      fixture.dispose()
    }
  })
})
