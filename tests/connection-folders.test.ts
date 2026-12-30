// @vitest-environment happy-dom
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, createElement, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assignConnectionToFolder, connectionFolderLimits, connectionFolderMemberKey, connectionFoldersStateSchema,
  createConnectionFolder, deleteConnectionFolder, emptyConnectionFoldersState, folderIdOfConnection, folderOfConnection,
  groupConnectionsByFolder, parseConnectionFoldersState, pruneConnectionFolderAssignments, renameConnectionFolder,
  reorderConnectionFolder, reorderConnectionInFolder, setConnectionFolderCollapsed,
  type ConnectionFoldersState
} from '../src/shared/connection-folders'
import { connectionDefaults, connectionKey, type ConnectionLibrary, type ConnectionProfile, type ConnectionProfileInput } from '../src/shared/connections'
import type { VariaApi } from '../src/shared/contracts'
import { explorerLimits } from '../src/shared/explorer/catalog'
import { connectionTargetOptions, type PersistedConnectionTarget } from '../src/shared/connection-targets'
import { ConnectionFoldersStore, connectionFoldersSentences } from '../src/main/connection-folders-store'
import ConnectDialog from '../src/renderer/src/ConnectDialog'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { ConnectionFoldersService } from '../src/renderer/src/services/connection-folders'
import { ExplorerService } from '../src/renderer/src/explorer/ExplorerService'
import { rowStatus } from '../src/renderer/src/explorer/ExplorerStatusService'
import ExplorerTree from '../src/renderer/src/explorer/ExplorerTree'
import { pinnedServerBands, rowLayout } from '../src/renderer/src/explorer/tree-model'
import { AgentTreeLive } from '../src/renderer/src/agent/AgentTreeLive'
import { SsisTreeProbe } from '../src/renderer/src/ssis/SsisTreeProbe'
import { ConnectionService } from '../src/renderer/src/services/connections'
import { ConnectionTargetService } from '../src/renderer/src/services/connection-targets'
import { EventBus } from '../src/renderer/src/core/events'
import { fakeLive } from './fixtures/live-handle'
import { deferred, type TestModel } from './fixtures/documents'
import { readyBackend, workbenchFixture } from './fixtures/workbench'
import { autoHides, notificationLimits } from '../src/renderer/src/core/notifications'
import { folderConnectKey, folderConnectNotice } from '../src/renderer/src/services/folder-connect'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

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

  it('counts a folder\'s saved connections that are not open, as Connect does, but none whose saved entry is gone', async () => {
    const library = (servers: readonly string[]) => ({ library: { version: 1 as const, profiles: servers.map(server => ({ id: crypto.randomUUID(), options: makeOptions(server), favorite: false, registered: false })) }, bigQuery: { profiles: [] } })
    const reply = deferred<Awaited<ReturnType<VariaApi['loadConnectionLibrary']>>>()
    const loadConnectionLibrary = vi.fn<VariaApi['loadConnectionLibrary']>(() => reply.promise)
    const loadConnectionFolders = vi.fn<VariaApi['loadConnectionFolders']>(), warned = vi.fn()
    const folders = new ConnectionFoldersService({ api: { loadConnectionFolders, loadConnectionLibrary }, onWarning: warned })
    const connections = new ConnectionService(), events = new EventBus()
    const explorer = new ExplorerService({
      api: { explorerChildren: vi.fn(async () => ({ ok: true as const, value: { nodes: [], elapsedMs: 1 } })), explorerCancel: vi.fn(async () => ({ ok: true as const, value: { cancelled: 0 } })) },
      connections, events, connectionFolders: folders, groupConnectionsByFolder: { get: () => true, subscribe: () => () => {} }, schedule: cb => cb()
    })
    const counts = () => { const node = explorer.settle().rows.nodes.find(item => item?.syntheticKind === 'connectionFolder')!; return [node.connectionFolderLiveCount, node.connectionFolderTotal, node.total] }
    try {
      let state: ConnectionFoldersState = { version: 1, folders: [{ id: folderAId, name: 'Production EU' }], assignments: {} }
      for (const server of ['eu-1', 'eu-2', 'eu-3', 'deleted']) state = assignConnectionToFolder(state, connectionFolderMemberKey({ options: makeOptions(server) }), folderAId).state
      loadConnectionFolders.mockResolvedValue({ ok: true, value: { state } })
      connections.add(makeServerInfo('11111111-1111-4111-8111-111111111111', 'outside'), makeOptions('outside'))
      await folders.load()
      expect(counts()).toEqual([0, 4, 0])
      // The library, once read, leaves out the member whose saved connection was deleted. It is read once for the same members.
      reply.resolve({ ok: true, value: { ...library(['outside', 'eu-1', 'eu-2', 'eu-3']), savedPasswords: [], windowsIdentity: '', passwordStorage: { available: true }, warning: 'Set aside.' } })
      await vi.waitFor(() => expect(counts()).toEqual([0, 3, 0]))
      expect(warned).toHaveBeenCalledExactlyOnceWith('Set aside.')
      folders.setCollapsed(folderAId, true)
      expect(loadConnectionLibrary).toHaveBeenCalledOnce()

      connections.add(makeServerInfo('22222222-2222-4222-8222-222222222222', 'eu-2'), makeOptions('eu-2'))
      await vi.waitFor(() => expect(counts()).toEqual([1, 3, 1]))
      // One deleted while it is open stays in the folder with its server.
      folders.setSaved(library(['outside', 'eu-1']))
      expect(counts()).toEqual([1, 2, 1])
      // One saved since the library was read, by connecting to it, is looked for once it is closed, and only then.
      expect(loadConnectionLibrary).toHaveBeenCalledOnce()
      loadConnectionLibrary.mockResolvedValue({ ok: true, value: { ...library(['eu-1', 'eu-2']), savedPasswords: [], windowsIdentity: '', passwordStorage: { available: true } } })
      connections.remove('22222222-2222-4222-8222-222222222222')
      await vi.waitFor(() => expect(counts()).toEqual([0, 2, 0]))
      folders.setCollapsed(folderAId, false)
      folders.setCollapsed(folderAId, true)
      expect(loadConnectionLibrary).toHaveBeenCalledTimes(2)
    } finally {
      explorer.dispose()
      folders.dispose()
    }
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
      const serverKey = fixture.explorer.folderMemberKeyOf(fixture.explorer.rootIds[0])!
      fixture.connectionFolders.createFolder('Ops', folderAId)
      fixture.connectionFolders.assignConnection(serverKey, folderAId)

      const folderNode = fixture.explorer.settle().rows.nodes.find(n => n?.syntheticKind === 'connectionFolder')!
      const folderMenu = fixture.explorer.menuNode(folderNode.id)!
      expect(folderMenu.connectionFolder).toBe(true)
      expect(folderMenu.connectionFolderId).toBe(folderAId)
      expect(fixture.explorer.folderServerNodes(folderAId)).toHaveLength(1)

      // Connect Folder is off, and says why, while every connection of the folder is connected or it has none.
      const onFolder = { target: { kind: 'explorer' as const, node: folderMenu } }
      const offered = () => [fixture.commands.isEnabled('explorer.connectFolder', onFolder), fixture.commands.unavailableReason('explorer.connectFolder', onFolder)]
      expect(offered()).toEqual([false, 'Every connection in this folder is already connected or connecting.'])
      // One saved in the folder and not open turns it on.
      const saved = connectionFolderMemberKey({ options: { server: 'srv-saved', database: '', authentication: 'windows', trustServerCertificate: false } })
      fixture.connectionFolders.assignConnection(saved, folderAId)
      expect(offered()[0]).toBe(true)
      fixture.connectionFolders.assignConnection(saved, undefined)
      expect(offered()[0]).toBe(false)
      fixture.connectionFolders.assignConnection(serverKey, undefined)
      expect(offered()).toEqual([false, 'This folder has no connections.'])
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
      const k1 = fixture.explorer.folderMemberKeyOf(r1)!
      const k2 = fixture.explorer.folderMemberKeyOf(r2)!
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
      standaloneFolders.assignConnection(standaloneExplorer.folderMemberKeyOf(s1)!, folderAId)
      standaloneFolders.assignConnection(standaloneExplorer.folderMemberKeyOf(s2)!, folderAId)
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
        fixture.connectionFolders.assignConnection(connectionFolderMemberKey({ options: { server: srv, database: 'master', authentication: 'windows', trustServerCertificate: true } }), folderAId)
      }

      const folderNode = fixture.explorer.settle().rows.nodes.find(n => n?.syntheticKind === 'connectionFolder')!
      const folderMenu = fixture.explorer.menuNode(folderNode.id)!

      // With t1 and t2 connected and t3 on its way, there is nothing to connect until they are disconnected.
      const canConnect = () => fixture.commands.isEnabled('explorer.connectFolder', { target: { kind: 'explorer', node: folderMenu } })
      expect(canConnect()).toBe(false)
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
      expect(canConnect()).toBe(true)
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

  /** Servers 1 to `count` of one folder in Object Explorer, those of `online` connected, each with a query, and those of `signIn` without the account they had. */
  async function folderOfServers(count: number, online: readonly number[], signIn: readonly number[] = []) {
    const fixture = workbenchFixture({ startupReady: Promise.resolve() })
    const uuid = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
    const principal = { provider: 'sqlserver' as const, authentication: 'windows' as const, id: 'CONTOSO\\dba' }, auth = { principal }
    const optionsOf = (value: number) => ({ server: `srv-${value}`, database: 'master', authentication: 'windows' as const, trustServerCertificate: true })
    const info = (value: number) => ({ id: uuid(100 + value), targetId: uuid(value), generation: 1, server: `srv-${value}`, database: 'master', serverVersion: '16.0', authentication: auth })
    const servers = Array.from({ length: count }, (_, index) => index + 1)
    fixture.connectionTargets.restore({ version: 1, targets: servers.map(value => ({ id: uuid(value), options: connectionTargetOptions(optionsOf(value)), details: { autoReconnect: 'off' as const }, inExplorer: true, resumeWanted: true, ...signIn.includes(value) ? {} : { expectedPrincipal: principal } })) })
    await fixture.settings.load()
    fixture.api.push(readyBackend(1))
    await fixture.commands.execute('explorer.groupConnectionsByFolder', undefined, 'api')
    const accept = (value: number) => fixture.connections.accept(info(value), optionsOf(value), uuid(value), auth, fixture.connections.beginConnect(optionsOf(value), 1, uuid(value))!)
    for (const value of online) {
      accept(value)
      fixture.documents.update(fixture.documents.newQuery('SELECT 1').id, { connectionId: info(value).id, targetId: uuid(value) })
    }
    const keyOf = (value: number) => connectionFolderMemberKey({ options: optionsOf(value) })
    fixture.connectionFolders.createFolder('Batch', folderAId)
    for (const value of servers) fixture.connectionFolders.assignConnection(keyOf(value), folderAId)
    const folder = () => fixture.explorer.settle().rows.nodes.find(n => n?.syntheticKind === 'connectionFolder')!
    const node = fixture.explorer.menuNode(folder().id)!
    return {
      ...fixture, info, folder, keyOf, accept, targetIdOf: uuid,
      canConnect: () => fixture.commands.isEnabled('explorer.connectFolder', { target: { kind: 'explorer', node } }),
      states: () => servers.map(value => fixture.connectionTargets.get(uuid(value))?.lifecycle.state),
      run: (command: 'explorer.connectFolder' | 'explorer.disconnectFolder') => fixture.commands.execute(command, { target: { kind: 'explorer', node } }, 'api'),
      answer: (choice: 'keep-tabs' | 'cancel') => fixture.disconnectPrompts.answer(fixture.disconnectPrompts.getSnapshot()!.promptId, choice)
    }
  }

  it('the Disconnect prompt carries a remembered answer about running BigQuery jobs, and none while Varia asks', async () => {
    const view = await folderOfServers(1, [1])
    try {
      for (const [remembered, jobs] of [['ask', undefined], ['leave', 'leave'], ['cancel', 'cancel']] as const) {
        await view.settings.choose('queryExecution.bigQuery.closeRunningJob', remembered)
        const disconnecting = view.run('explorer.disconnectFolder')
        await vi.waitFor(() => expect(view.disconnectPrompts.getSnapshot()).toBeDefined())
        expect([remembered, view.disconnectPrompts.getSnapshot()!.jobs]).toEqual([remembered, jobs])
        view.answer('cancel')
        await disconnecting
      }
    } finally { view.dispose() }
  })
  it('Disconnect Folder ends the reconnects Connect Folder started, answered, running or still queued', async () => {
    const view = await folderOfServers(4, [1]), answer = deferred<void>()
    try {
      // The first of them answers during the question, the second never, and the third waits for its turn.
      view.api.connect.mockImplementation(async options => {
        if ((options as { server: string }).server !== 'srv-2') return new Promise(() => {})
        await answer.promise
        return { ok: true, value: view.info(2) }
      })
      await view.run('explorer.connectFolder')
      await vi.waitFor(() => expect(view.api.connect).toHaveBeenCalledTimes(2))
      const disconnecting = view.run('explorer.disconnectFolder')
      await vi.waitFor(() => expect(view.disconnectPrompts.getSnapshot()).toBeDefined())
      const waits = vi.spyOn(view.documents, 'subscribe')
      answer.resolve()
      await vi.waitFor(() => expect(waits).toHaveBeenCalled())
      expect(view.states()).toEqual(['connected', 'connecting', 'connecting', 'disconnected'])
      view.answer('keep-tabs')
      await disconnecting
      await vi.waitFor(() => expect(view.states()).toEqual(['disconnected', 'disconnected', 'disconnected', 'disconnected']))
      expect(view.api.connect).toHaveBeenCalledTimes(2)
    } finally {
      view.dispose()
    }
  })

  it('Connect Folder sums up offline servers it reconnects in one notice, which Disconnect Folder takes away while it runs', async () => {
    const view = await folderOfServers(4, [1])
    const notices = () => view.notifications.getSnapshot().visible.map(item => [item.key, item.severity, item.message])
    try {
      view.api.connect.mockImplementation(async options => {
        const server = (options as { server: string }).server
        return server === 'srv-2' ? { ok: true, value: view.info(2) } : { ok: false, error: `Refused by ${server}.` }
      })
      await view.run('explorer.connectFolder')
      expect(notices()).toEqual([[folderConnectKey(folderAId), 'info', 'Connecting 3 connections in Batch…']])
      await vi.waitFor(() => expect(notices()).toEqual([[folderConnectKey(folderAId), 'error', 'Connected 1 connection in Batch, and 2 did not connect.\nsrv-3: Refused by srv-3.\nsrv-4: Refused by srv-4.']]))
      view.api.connect.mockImplementation(() => new Promise(() => {}))
      await view.run('explorer.connectFolder')
      expect(notices()).toEqual([[folderConnectKey(folderAId), 'info', 'Connecting 2 connections in Batch…']])
      const disconnecting = view.run('explorer.disconnectFolder')
      await vi.waitFor(() => expect(view.disconnectPrompts.getSnapshot()).toBeDefined())
      view.answer('keep-tabs')
      await disconnecting
      await vi.waitFor(() => expect(view.states()).toEqual(Array(4).fill('disconnected')))
      expect(notices()).toEqual([])
    } finally {
      view.dispose()
    }
  })
  it('Connect Folder chosen again leaves the servers still waiting for their turn to the run they are in, never to a sign-in', async () => {
    const view = await folderOfServers(6, [])
    const notices = () => view.notifications.getSnapshot().visible.map(item => [item.severity, item.message, item.autoHide])
    try {
      const hold = deferred<void>()
      let refused = 0
      view.api.connect.mockImplementation(async options => {
        const value = Number((options as { server: string }).server.slice(4))
        if (value === 1 && !refused++) return { ok: false, error: 'Refused.' }
        await hold.promise
        return { ok: true, value: view.info(value) }
      })
      await view.run('explorer.connectFolder')
      // The first is refused at once, two are connecting and three wait.
      await vi.waitFor(() => expect(view.states()).toEqual(['disconnected', 'connecting', 'connecting', 'disconnected', 'disconnected', 'disconnected']))
      await view.run('explorer.connectFolder')
      expect(notices()).toEqual([['info', 'Connecting 6 connections in Batch…', false]])
      // Nothing is left to start: the command is off, and run all the same it keeps the notice.
      expect(view.canConnect()).toBe(false)
      await view.run('explorer.connectFolder')
      expect(notices()).toEqual([['info', 'Connecting 6 connections in Batch…', false]])
      hold.resolve()
      await vi.waitFor(() => expect(notices()).toEqual([['info', 'Connected 6 connections in Batch.', undefined]]))
    } finally { view.dispose() }
  })
  it('Connect Folder keeps "Connecting…" when chosen again for a server that only a sign-in opens', async () => {
    const view = await folderOfServers(3, [], [3])
    const notices = () => view.notifications.getSnapshot().visible.map(item => [item.message, item.autoHide])
    try {
      const hold = deferred<void>()
      view.api.connect.mockImplementation(async options => { await hold.promise; return { ok: true, value: view.info(Number((options as { server: string }).server.slice(4))) } })
      const connecting = [['Connecting 2 connections in Batch… (1 require interactive sign-in)', false]]
      await view.run('explorer.connectFolder')
      expect(notices()).toEqual(connecting)
      expect(view.canConnect()).toBe(true)
      await view.run('explorer.connectFolder')
      expect(notices()).toEqual(connecting)
      hold.resolve()
      await vi.waitFor(() => expect(notices()).toEqual([['Connected 2 connections in Batch (1 require interactive sign-in).', undefined]]))
    } finally { view.dispose() }
  })
  it('Connect Folder leaves no "Connecting…" behind when the only server it connects is removed meanwhile', async () => {
    const view = await folderOfServers(2, [1])
    try {
      const answer = deferred<void>()
      view.api.connect.mockImplementation(async () => { await answer.promise; return { ok: false, code: 'CANCELLED', error: 'The request was canceled.' } })
      await view.run('explorer.connectFolder')
      expect(view.notifications.getSnapshot().visible.map(item => item.message)).toEqual(['Connecting 1 connection in Batch…'])
      view.connectionTargets.removeFromExplorer(view.targetIdOf(2))
      answer.resolve()
      await vi.waitFor(() => expect(view.notifications.getSnapshot().visible).toEqual([]))
    } finally { view.dispose() }
  })
  it('Connect Folder counts a server that turns out to be one that is open already', async () => {
    for (const others of [0, 1]) {
      const view = await folderOfServers(2 + others, [1])
      try {
        view.api.connect.mockImplementation(async options => (options as { server: string }).server === 'srv-2' ? { ok: true, value: view.info(1) } : { ok: false, error: 'Refused.' })
        await view.run('explorer.connectFolder')
        await vi.waitFor(() => expect(view.notifications.getSnapshot().visible.map(item => item.message)).toEqual([others ? 'Connected 1 connection in Batch, and 1 did not connect.\nsrv-3: Refused.' : 'Connected 1 connection in Batch.']))
        expect(view.connectionTargets.get(view.targetIdOf(2))?.inExplorer).toBeFalsy()
      } finally { view.dispose() }
    }
  })
  it('Connect Folder counts a waiting server that Reconnect connected first', async () => {
    const view = await folderOfServers(4, [])
    try {
      const hold = deferred<void>()
      view.api.connect.mockImplementation(async (options, request) => {
        const value = Number((options as { server: string }).server.slice(4))
        if (value < 3 && !(request as { recordRecent?: boolean }).recordRecent) await hold.promise
        return { ok: true, value: view.info(value) }
      })
      await view.run('explorer.connectFolder')
      await vi.waitFor(() => expect(view.api.connect).toHaveBeenCalledTimes(2))
      const reconnecting = view.startupReconnect.reconnect(view.targetIdOf(4), 1)
      hold.resolve()
      expect(await reconnecting).toMatchObject({ status: 'connected' })
      await vi.waitFor(() => expect(view.notifications.getSnapshot().visible.map(item => [item.severity, item.message])).toEqual([['info', 'Connected 4 connections in Batch.']]))
    } finally { view.dispose() }
  })
  it('Connect Folder counts a waiting server that Connect connected first', async () => {
    const view = await folderOfServers(3, [])
    try {
      const hold = deferred<void>()
      view.api.connect.mockImplementation(async options => { await hold.promise; return { ok: true, value: view.info(Number((options as { server: string }).server.slice(4))) } })
      await view.run('explorer.connectFolder')
      await vi.waitFor(() => expect(view.api.connect).toHaveBeenCalledTimes(2))
      view.startupReconnect.cancel(view.targetIdOf(3))
      view.accept(3)
      hold.resolve()
      await vi.waitFor(() => expect(view.notifications.getSnapshot().visible.map(item => [item.severity, item.message])).toEqual([['info', 'Connected 3 connections in Batch.']]))
    } finally { view.dispose() }
  })
  it('Connect Folder names the servers whose attempts a restart of the backend cut short', async () => {
    const view = await folderOfServers(3, [1])
    try {
      view.api.connect.mockImplementation(async () => ({ ok: false, code: 'CANCELLED', error: 'The request was canceled.' }))
      await view.run('explorer.connectFolder')
      await vi.waitFor(() => expect(view.notifications.getSnapshot().visible.map(item => [item.severity, item.message.split('\n').sort()])).toEqual([['error', ['2 connections in Batch did not connect.', 'srv-2: The connection was interrupted.', 'srv-3: The connection was interrupted.']]]))
    } finally { view.dispose() }
  })
  it('names every failed connection of a large folder, cutting the reasons rather than the list', () => {
    const outcomes = Array.from({ length: 60 }, (_, index) => ({ name: `Reporting node ${index}`, connected: false, error: 'A network-related or instance-specific error occurred. '.repeat(8) }))
    const { message, severity, whole } = folderConnectNotice('Production EU', [{ name: 'Main', connected: true }, ...outcomes])
    expect([severity, whole]).toEqual(['error', true])
    expect(message.length).toBeLessThanOrEqual(notificationLimits.fullMessage)
    const lines = message.split('\n')
    expect(lines[0]).toBe('Connected 1 connection in Production EU, and 60 did not connect.')
    expect(outcomes.every(({ name }, index) => lines[index + 1].startsWith(`${name}: A network`))).toBe(true)
    // One the user canceled is no failure, and not connected either.
    expect(folderConnectNotice('Production EU', [{ name: 'Main', connected: true }, { name: 'Other', connected: false }])).toEqual({ severity: 'info', message: 'Connected 1 connection in Production EU, and 1 did not connect.' })
    // Nor does a run say "0 of 1" beside a folder that shows 2/3.
    expect(folderConnectNotice('Production EU', [{ name: 'Other', connected: false, error: 'Refused.' }], 1).message).toBe('1 connection in Production EU did not connect (1 require interactive sign-in).\nOther: Refused.')
  })

  it('Disconnect Folder ends a reconnect an earlier Connect Folder still has under way', async () => {
    const view = await folderOfServers(4, [1])
    try {
      view.api.connect.mockImplementation(async options => (options as { server: string }).server === 'srv-2' ? new Promise(() => {}) : { ok: false, error: 'Refused.' })
      await view.run('explorer.connectFolder')
      await vi.waitFor(() => { expect(view.api.connect).toHaveBeenCalledTimes(3); expect(view.states()).toEqual(['connected', 'connecting', 'disconnected', 'disconnected']) })
      // Again, for the two that were refused.
      await view.run('explorer.connectFolder')
      await vi.waitFor(() => { expect(view.api.connect).toHaveBeenCalledTimes(5); expect(view.states()).toEqual(['connected', 'connecting', 'disconnected', 'disconnected']) })
      const disconnecting = view.run('explorer.disconnectFolder')
      await vi.waitFor(() => expect(view.disconnectPrompts.getSnapshot()).toBeDefined())
      view.answer('keep-tabs')
      await disconnecting
      await vi.waitFor(() => expect(view.states()).toEqual(['disconnected', 'disconnected', 'disconnected', 'disconnected']))
    } finally {
      view.dispose()
    }
  })

  it('Disconnect Folder leaves the reconnect of a server moved out of the folder alone', async () => {
    const view = await folderOfServers(2, [1])
    try {
      view.api.connect.mockResolvedValueOnce({ ok: false, error: 'Refused.' })
      await view.run('explorer.connectFolder')
      await vi.waitFor(() => { expect(view.api.connect).toHaveBeenCalledTimes(1); expect(view.states()).toEqual(['connected', 'disconnected']) })
      view.connectionFolders.createFolder('Other', folderBId)
      view.connectionFolders.assignConnection(view.keyOf(2), folderBId)
      view.api.connect.mockImplementation(() => new Promise(() => {}))
      void view.startupReconnect.reconnect('00000000-0000-4000-8000-000000000002', 1)
      await vi.waitFor(() => expect(view.states()).toEqual(['connected', 'connecting']))
      const disconnecting = view.run('explorer.disconnectFolder')
      await vi.waitFor(() => expect(view.disconnectPrompts.getSnapshot()).toBeDefined())
      expect(view.disconnectPrompts.getSnapshot()!.servers.map(server => server.name)).toEqual(['srv-1'])
      view.answer('keep-tabs')
      await disconnecting
      expect(view.states()).toEqual(['disconnected', 'connecting'])
    } finally {
      view.dispose()
    }
  })

  it('Disconnect Folder lists its servers in the order the folder shows them', async () => {
    const view = await folderOfServers(3, [1, 2, 3])
    try {
      view.connectionFolders.reorderConnection(folderAId, view.keyOf(3), 0, [1, 2, 3].map(view.keyOf))
      const shown = view.folder().children!.map(child => child.label)
      expect(shown).toEqual(['srv-3', 'srv-1', 'srv-2'])
      const disconnecting = view.run('explorer.disconnectFolder')
      await vi.waitFor(() => expect(view.disconnectPrompts.getSnapshot()).toBeDefined())
      expect(view.disconnectPrompts.getSnapshot()!.servers.map(server => server.name)).toEqual(shown)
      view.answer('cancel')
      await disconnecting
    } finally {
      view.dispose()
    }
  })

  it('keys folder membership per profile so two profiles on the same server have independent folder assignment and reorder slots', () => {
    const salesKey = connectionFolderMemberKey({ options: { server: 'prod-sql', database: 'Sales', authentication: 'sql', username: 'app' } })
    const hrKey = connectionFolderMemberKey({ options: { server: 'prod-sql', database: 'HR', authentication: 'sql', username: 'app' } })
    const strictKey = connectionFolderMemberKey({ options: { server: 'prod-sql', database: 'Sales', authentication: 'sql', username: 'app', encrypt: 'strict' } })
    const readOnlyAdvKey = connectionFolderMemberKey({ options: { server: 'prod-sql', database: 'Sales', authentication: 'sql', username: 'app', advanced: { applicationIntent: 'ReadOnly' } } })
    const aliasKey = connectionFolderMemberKey({ options: { server: 'prod-sql', database: 'Sales', authentication: 'sql', username: 'app', displayName: 'Sales Primary' } })
    const bqSalesKey = connectionFolderMemberKey({ options: { provider: 'bigquery', project: 'analytics', dataset: 'sales', authentication: 'gcloud' } })
    const bqHrKey = connectionFolderMemberKey({ options: { provider: 'bigquery', project: 'analytics', dataset: 'hr', authentication: 'gcloud' } })

    expect(new Set([salesKey, hrKey, strictKey, readOnlyAdvKey, aliasKey]).size).toBe(5)
    expect(bqSalesKey).not.toBe(bqHrKey)

    let state = emptyConnectionFoldersState()
    const fA = createConnectionFolder(state, 'Finance', folderAId)
    if (!fA.ok) throw new Error('expected folder')
    const fB = createConnectionFolder(fA.state, 'HR', folderBId)
    if (!fB.ok) throw new Error('expected folder')
    state = fB.state

    // Assigning Sales to Finance leaves HR ungrouped
    state = assignConnectionToFolder(state, salesKey, folderAId).state
    expect(folderIdOfConnection(state, salesKey)).toBe(folderAId)
    expect(folderIdOfConnection(state, hrKey)).toBeUndefined()

    // Placing both in Finance gives them separate reorder slots
    state = assignConnectionToFolder(state, hrKey, folderAId).state
    const reordered = reorderConnectionInFolder(state, folderAId, hrKey, 0, [salesKey, hrKey])
    expect(reordered.moved).toBe(true)
    expect(reordered.state.itemOrder?.[folderAId]).toEqual([hrKey, salesKey])

    // Pruning drops stale assignments and order entries while preserving active keys
    const pruned = pruneConnectionFolderAssignments(reordered.state, new Set([salesKey]))
    expect(pruned.removed).toBe(1)
    expect(folderIdOfConnection(pruned.state, hrKey)).toBeUndefined()
    expect(pruned.state.itemOrder?.[folderAId]).toEqual([salesKey])
  })

  it('maps cross-folder drops from visible Explorer slots into full persisted itemOrder without displacing saved-only members', () => {
    const fA = createConnectionFolder(emptyConnectionFoldersState(), 'Folder F', folderAId)
    if (!fA.ok) throw new Error('expected folder F')
    const fB = createConnectionFolder(fA.state, 'Folder G', folderBId)
    if (!fB.ok) throw new Error('expected folder G')
    let state = fB.state
    const x = 'sqlserver:saved-only|sql|sa'
    const b = 'sqlserver:srv-b|sql|sa'
    const c = 'sqlserver:srv-c|sql|sa'
    const a = 'sqlserver:srv-a|sql|sa'
    state = assignConnectionToFolder(state, x, folderAId).state
    state = assignConnectionToFolder(state, b, folderAId).state
    state = assignConnectionToFolder(state, c, folderAId).state
    state = assignConnectionToFolder(state, a, folderBId).state
    expect(state.itemOrder?.[folderAId]).toEqual([x, b, c])

    // Explorer shows only [b, c] in Folder F. Dropping `a` after `c` (visible dest = 2) must land after `c`, not between `b` and `c`.
    const afterC = assignConnectionToFolder(state, a, folderAId, 2, [b, c])
    expect(afterC.changed).toBe(true)
    expect(afterC.state.itemOrder?.[folderAId]).toEqual([x, b, c, a])
    expect(groupConnectionsByFolder(afterC.state, [b, c, a], key => key).groups[0]!.items).toEqual([b, c, a])

    // Dropping `a` before `b` (visible dest = 0) lands before `b` while preserving `x`
    const beforeB = assignConnectionToFolder(state, a, folderAId, 0, [b, c])
    expect(beforeB.state.itemOrder?.[folderAId]).toEqual([x, a, b, c])
    expect(groupConnectionsByFolder(beforeB.state, [b, c, a], key => key).groups[0]!.items).toEqual([a, b, c])

    // Dropping `a` between `b` and `c` (visible dest = 1) lands between `b` and `c`
    const betweenBC = assignConnectionToFolder(state, a, folderAId, 1, [b, c])
    expect(betweenBC.state.itemOrder?.[folderAId]).toEqual([x, b, a, c])
    expect(groupConnectionsByFolder(betweenBC.state, [b, c, a], key => key).groups[0]!.items).toEqual([b, a, c])
  })

  it('preserves rowStatus (including SSIS running count) and AgentTreeLive / SsisTreeProbe Refresh retries for servers grouped under Connection Folders', async () => {
    const connections = new ConnectionService()
    const connId = '55555555-5555-4555-8555-555555555555'
    const opts = { server: 'grouped-sql', database: 'master', authentication: 'sql' as const, username: 'sa', trustServerCertificate: true }
    connections.add({ id: connId, server: 'grouped-sql', database: 'master', serverVersion: '16.0', generation: 1 }, opts)
    const folders = new ConnectionFoldersService({})
    folders.createFolder('Prod', folderAId)
    folders.assignConnection(connectionFolderMemberKey({ options: opts }), folderAId)
    const events = new EventBus()
    const explorer = new ExplorerService({
      api: {
        explorerChildren: vi.fn(async params => {
          if (params.node.type === 'object' && params.node.object.kind === 'server') {
            return {
              ok: true as const,
              value: {
                nodes: [
                  { ref: { type: 'folder' as const, owner: { kind: 'server' as const }, folder: 'integrationServicesCatalogs' as const }, label: 'Integration Services Catalogs', icon: 'folder' as const, hasChildren: true },
                  { ref: { type: 'object' as const, object: { kind: 'agent' as const } }, label: 'SQL Server Agent', icon: 'agent' as const, hasChildren: true }
                ],
                elapsedMs: 1
              }
            }
          }
          if (params.node.type === 'folder' && params.node.folder === 'integrationServicesCatalogs') {
            return { ok: true as const, value: { nodes: [{ ref: { type: 'object' as const, object: { kind: 'ssisCatalog' as const, name: 'SSISDB' } }, label: 'SSISDB', icon: 'database' as const, hasChildren: true }], elapsedMs: 1 } }
          }
          if (params.node.type === 'object' && params.node.object.kind === 'agent') {
            return { ok: true as const, value: { nodes: [{ ref: { type: 'folder' as const, owner: { kind: 'agent' as const }, folder: 'agentJobs' as const }, label: 'Jobs', icon: 'folder' as const, hasChildren: true }], elapsedMs: 1 } }
          }
          return { ok: true as const, value: { nodes: [], elapsedMs: 1 } }
        }),
        explorerCancel: vi.fn(async () => ({ ok: true as const, value: { cancelled: 0 } }))
      },
      connections,
      events,
      connectionFolders: folders,
      groupConnectionsByFolder: { get: () => true, subscribe: () => () => {} },
      schedule: cb => cb()
    })
    await Promise.resolve(); await Promise.resolve()

    const serverNode = explorer.node(explorer.rootIds[0]!)!
    // Server is re-parented beneath the Connection Folder (parent !== 0)
    expect(serverNode.parent).not.toBe(0)
    expect(serverNode.kind).toBe('server')

    // 1. rowStatus still returns server status words, chips, and merged SSIS running count
    const serverStatus = { server: { live: true, words: 'Paused', chips: [{ id: 'paused', tone: 'neutral' as const, label: 'Paused', title: 'Live status paused', words: 'Paused' }] }, databases: new Map(), complete: true }
    const ssisMock = {
      serverRunningCount: (id: string) => id === connId ? 2 : 0,
      catalog: () => undefined,
      folder: () => undefined,
      project: () => undefined,
      package: () => undefined
    }
    const statusWithoutSsis = rowStatus(serverStatus, serverNode)
    expect(statusWithoutSsis).toEqual(serverStatus.server)
    const statusWithSsis = rowStatus(serverStatus, serverNode, undefined, ssisMock)
    expect(statusWithSsis?.words).toContain('Paused')
    expect(statusWithSsis?.chips.some(c => c.label.includes('2'))).toBe(true)

    // 2. AgentTreeLive retries a stopped view when the grouped server is refreshed
    const agentNode = explorer.agentNodeOf(connId)!
    explorer.expand(agentNode.id)
    await Promise.resolve(); await Promise.resolve()
    const agentLive = fakeLive()
    const agentTree = new AgentTreeLive({
      explorer,
      live: agentLive,
      settings: { get: () => true, getSnapshot: () => ({ values: { 'liveData.explorerStatus': true } }), subscribe: () => () => {} } as never,
      events,
      explorerVisible: { visible: () => true, subscribe: () => () => {}, popout: () => false }
    })
    expect(agentLive.handles).toHaveLength(1)
    agentLive.handles[0]!.set({ status: 'ended', error: { code: 'PERMISSION_DENIED', message: 'Denied' } })
    expect(agentLive.handles).toHaveLength(1)
    explorer.refresh(serverNode.id)
    await Promise.resolve()
    expect(agentLive.handles).toHaveLength(2)

    // 3. SsisTreeProbe retries a stopped catalog view when the grouped server is refreshed
    const catalogsFolder = explorer.folderNode(connId, { kind: 'server' }, 'integrationServicesCatalogs')!
    explorer.expand(catalogsFolder)
    await Promise.resolve(); await Promise.resolve()
    const ssisCatalog = explorer.node(catalogsFolder)!.children![0]!
    explorer.expand(ssisCatalog.id)
    await Promise.resolve(); await Promise.resolve()
    const ssisLive = fakeLive()
    const ssisProbe = new SsisTreeProbe({
      explorer,
      live: ssisLive,
      settings: { get: () => true, getSnapshot: () => ({ values: { 'integrationServices.treeLive': true, 'integrationServices.treeIntervalMs': 5000 } }), subscribe: () => () => {} } as never,
      events,
      explorerVisible: { visible: () => true, subscribe: () => () => {}, popout: () => false }
    })
    expect(ssisLive.handles).toHaveLength(1)
    ssisLive.handles[0]!.set({ status: 'ended', error: { code: 'PERMISSION_DENIED', message: 'Denied' } })
    expect(ssisLive.handles).toHaveLength(1)
    explorer.refresh(serverNode.id)
    await Promise.resolve()
    expect(ssisLive.handles).toHaveLength(2)

    ssisProbe.dispose()
    agentTree.dispose()
    explorer.dispose()
    folders.dispose()
    connections.dispose()
  })

  it('Connect Folder connects saved profiles assigned to the folder even when they are not open as Explorer roots', async () => {
    const fixture = workbenchFixture({ startupReady: Promise.resolve() })
    const savedWinId = '66666666-6666-4666-8666-666666666661'
    const savedPromptId = '66666666-6666-4666-8666-666666666662'
    const winProfile: ConnectionProfile = {
      id: savedWinId,
      options: { server: 'unopened-win', database: 'Sales', authentication: 'windows', trustServerCertificate: true },
      favorite: true,
      registered: false
    }
    const interactiveProfile: ConnectionProfile = {
      id: savedPromptId,
      options: { server: 'unopened-sql-nopw', database: 'HR', authentication: 'sql', username: 'sa', trustServerCertificate: true },
      favorite: false,
      registered: false
    }
    try {
      fixture.api.loadConnectionLibrary.mockResolvedValue({
        ok: true,
        value: {
          library: { version: 1, profiles: [winProfile, interactiveProfile] },
          savedPasswords: [],
          windowsIdentity: 'CONTOSO\\dba',
          passwordStorage: { available: true },
          bigQuery: { profiles: [] }
        }
      })
      const principal = { provider: 'sqlserver' as const, authentication: 'windows' as const, id: 'CONTOSO\\dba' }
      fixture.api.connect.mockImplementation(async (options, context) => ({
        ok: true,
        value: {
          id: '77777777-7777-4777-8777-777777777771',
          targetId: context!.targetId,
          generation: 1,
          server: options.provider === 'bigquery' ? options.project : options.server,
          database: options.provider === 'bigquery' ? options.dataset ?? '' : options.database,
          serverVersion: '16.0',
          authentication: { principal }
        }
      }))
      fixture.api.acceptConnectionRequest.mockResolvedValue({ ok: true, value: { accepted: true, retained: true } })
      await fixture.settings.load()
      fixture.api.push(readyBackend(1))
      await fixture.commands.execute('explorer.groupConnectionsByFolder', undefined, 'api')

      fixture.connectionFolders.createFolder('Production', folderAId)
      fixture.connectionFolders.assignConnection(connectionFolderMemberKey({ options: winProfile.options }), folderAId)
      fixture.connectionFolders.assignConnection(connectionFolderMemberKey({ options: interactiveProfile.options }), folderAId)

      // Zero Explorer roots currently open in Production
      expect(fixture.explorer.folderServerNodes(folderAId)).toHaveLength(0)
      const folderNode = fixture.explorer.settle().rows.nodes.find(n => n?.syntheticKind === 'connectionFolder')!
      const folderMenu = fixture.explorer.menuNode(folderNode.id)!

      await fixture.commands.execute('explorer.connectFolder', { target: { kind: 'explorer', node: folderMenu } }, 'api')
      const notice = () => fixture.notifications.getSnapshot().visible.find(item => item.key === folderConnectKey(folderAId))
      expect(notice()).toMatchObject({ message: 'Connecting 1 connection in Production… (1 require interactive sign-in)', autoHide: false })
      const shown = notice()!.id
      await vi.waitFor(() => {
        expect(fixture.api.connect).toHaveBeenCalledTimes(1)
        expect(fixture.connections.live().some(c => c.server === 'unopened-win')).toBe(true)
        expect(notice()?.message).toBe('Connected 1 connection in Production (1 require interactive sign-in).')
      })
      // The same notice says how it ended, and then leaves by itself.
      expect(notice()).toMatchObject({ id: shown, severity: 'info' })
      expect(notice()!.autoHide).toBeUndefined()
      expect(fixture.notifications.getSnapshot().queued + fixture.notifications.getSnapshot().visible.length).toBe(1)
    } finally {
      fixture.dispose()
    }
  })

  it('ConnectDialog keeps Folder dropdown in draft state until Save/Connect, supports folder CRUD, and prunes orphaned assignments on profile delete', async () => {
    const workbench = workbenchFixture()
    workbench.api.push(readyBackend())
    const profile1: ConnectionProfile = {
      id: '88888888-8888-4888-8888-888888888881',
      options: { ...connectionDefaults('win32'), server: 'saved-sql-1', database: 'Sales', displayName: 'Saved 1' },
      favorite: true,
      registered: false
    }
    let library: ConnectionLibrary = { version: 1, profiles: [profile1] }
    const loadConnectionLibrary = vi.fn<VariaApi['loadConnectionLibrary']>(async () => ({
      ok: true,
      value: { library, savedPasswords: [], windowsIdentity: 'DOMAIN\\reader', passwordStorage: { available: true }, bigQuery: { profiles: [] } }
    }))
    const saveConnectionProfile = vi.fn<VariaApi['saveConnectionProfile']>(async value => {
      const input = value as ConnectionProfileInput
      const target = input.id ?? library.profiles.find(p => connectionKey(p.options) === connectionKey(input.options))?.id
      if (target) {
        library = { ...library, profiles: library.profiles.map(p => p.id === target ? { ...p, options: input.options, favorite: input.favorite ?? p.favorite, registered: input.registered ?? p.registered, saved: input.saved ?? p.saved } : p) }
      } else {
        library = { ...library, profiles: [...library.profiles, { id: '88888888-8888-4888-8888-888888888882', options: input.options, favorite: !!input.favorite, registered: !!input.registered, saved: input.saved }] }
      }
      return { ok: true, value: { library, savedPasswords: [] } }
    })
    const removeConnectionProfile = vi.fn<VariaApi['removeConnectionProfile']>(async id => {
      library = { ...library, profiles: library.profiles.filter(p => p.id !== id) }
      return { ok: true, value: { library, savedPasswords: [] } }
    })
    const original = Object.getOwnPropertyDescriptor(window, 'varia')
    Object.defineProperty(window, 'varia', { configurable: true, value: { ...workbench.api, loadConnectionLibrary, saveConnectionProfile, removeConnectionProfile } })
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const onClose = vi.fn()
    const onConnected = vi.fn<ComponentProps<typeof ConnectDialog>['onConnected']>(async () => {})
    const theme = { ...workbench.theme, getSnapshot: () => workbench.theme.state, subscribe: () => () => {}, accent: (color?: string) => color }
    const renderer = { ...workbench, platform: 'win32', theme } as unknown as Workbench
    try {
      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench: renderer,
          children: createElement(ConnectDialog, { initial: connectionDefaults('win32'), onConnected, onClose })
        }))
      })
      await vi.waitFor(() => expect(loadConnectionLibrary).toHaveBeenCalled())

      // 1. Create folder via + Folder button and check duplicate-name validation (folderError)
      const newFolderBtn = host.querySelector<HTMLButtonElement>('button[aria-label="New Connection Folder"]')!
      await act(async () => newFolderBtn.click())
      const folderInput = host.querySelector<HTMLInputElement>('input[aria-label="New Folder Name"]')!
      const setNativeValue = (el: HTMLInputElement | HTMLSelectElement, val: string) => {
        const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
        Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, val)
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
      }
      await act(async () => { setNativeValue(folderInput, 'Production') })
      const createBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Create')!
      await act(async () => createBtn.click())
      expect(workbench.connectionFolders.getSnapshot().folders.map(f => f.name)).toEqual(['Production'])
      const prodFolderId = workbench.connectionFolders.getSnapshot().folders[0]!.id

      // Duplicate name displays folderError
      await act(async () => newFolderBtn.click())
      const dupInput = host.querySelector<HTMLInputElement>('input[aria-label="New Folder Name"]')!
      await act(async () => { setNativeValue(dupInput, 'production') })
      const createBtn2 = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Create')!
      await act(async () => createBtn2.click())
      // Beside the field it is about, which names it, and not down at the form's foot.
      const refusal = host.querySelector('#connect-folder-name-error')!
      expect(refusal.textContent).toBe('A folder with this name already exists.')
      expect(refusal.getAttribute('role')).toBe('alert')
      expect(refusal.getAttribute('data-tone')).toBe('error')
      expect(refusal.closest('.connect-folder-form')).toBe(dupInput.closest('.connect-folder-form'))
      expect(dupInput.getAttribute('aria-describedby')).toBe(refusal.id)
      expect(dupInput.getAttribute('aria-invalid')).toBe('true')
      expect(host.querySelector('.connect-outcome')).toBeNull()
      await act(async () => { setNativeValue(dupInput, 'production 2') })
      expect(refusal.textContent).toBe('')
      expect(dupInput.hasAttribute('aria-invalid')).toBe(false)
      const cancelCreate = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Cancel')!
      await act(async () => cancelCreate.click())

      // Renaming a folder to a name another has is refused the same way, under the field.
      act(() => { workbench.connectionFolders.createFolder('Reports') })
      const renameBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Rename Folder Reports"]')!
      await act(async () => renameBtn.click())
      const renameInput = host.querySelector<HTMLInputElement>('input[aria-label="Rename Folder Reports"]')!
      await act(async () => { setNativeValue(renameInput, 'production') })
      await act(async () => renameInput.closest('.connect-folder-rename')!.querySelector<HTMLButtonElement>('.primary')!.click())
      const renameRefusal = renameInput.closest('.connect-folder-rename')!.querySelector('[role="alert"]')!
      expect([renameRefusal.textContent, renameRefusal.getAttribute('data-tone')]).toEqual(['A folder with this name already exists.', 'error'])
      expect([renameInput.getAttribute('aria-describedby'), renameInput.getAttribute('aria-invalid')]).toEqual([renameRefusal.id, 'true'])
      expect(workbench.connectionFolders.getSnapshot().folders.map(f => f.name)).toEqual(['Production', 'Reports'])
      // Deleting the folder that has the name leaves nothing to say about it on an open New folder box.
      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="New Connection Folder"]')!.click())
      const againInput = host.querySelector<HTMLInputElement>('input[aria-label="New Folder Name"]')!
      await act(async () => { setNativeValue(againInput, 'reports') })
      await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Create')!.click())
      expect([host.querySelector('#connect-folder-name-error')!.textContent, againInput.getAttribute('aria-invalid')]).toEqual(['A folder with this name already exists.', 'true'])
      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Delete Folder Reports"]')!.click())
      expect([host.querySelector('#connect-folder-name-error')!.textContent, againInput.getAttribute('aria-invalid'), againInput.value]).toEqual(['', null, 'reports'])
      const cancelRename = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Cancel')!
      await act(async () => cancelRename.click())

      // 2. Typing a new unsaved server and choosing a folder keeps it in draft (NOT persisted yet!)
      const serverInput = host.querySelector<HTMLInputElement>('#connect-server')!
      await act(async () => { setNativeValue(serverInput, 'draft-only-server') })
      const folderSelect = host.querySelector<HTMLSelectElement>('#connect-folder')!
      await act(async () => { setNativeValue(folderSelect, prodFolderId) })
      expect(folderSelect.value).toBe(prodFolderId)
      expect(Object.keys(workbench.connectionFolders.getSnapshot().assignments)).toHaveLength(0)

      // 3. Clicking Save commits the draft folder assignment
      const saveBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Save')!
      await act(async () => saveBtn.click())
      const draftKey = connectionFolderMemberKey({ options: { ...connectionDefaults('win32'), server: 'draft-only-server' } })
      await vi.waitFor(() => {
        expect(workbench.connectionFolders.folderIdOf(draftKey)).toBe(prodFolderId)
      })

      // 4. Deleting the saved profile prunes its orphaned folder assignment
      const removeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Remove Saved draft-only-server"]')!
      await act(async () => removeBtn.click())
      await vi.waitFor(() => {
        expect(workbench.connectionFolders.folderIdOf(draftKey)).toBeUndefined()
        expect(Object.keys(workbench.connectionFolders.getSnapshot().assignments)).toHaveLength(0)
      })
    } finally {
      act(() => root.unmount())
      host.remove()
      workbench.dispose()
      if (original) Object.defineProperty(window, 'varia', original)
      else Reflect.deleteProperty(window, 'varia')
    }
  })

  it('ExplorerTree renders grouped folders, pins a table, unpins via inline Unpin button, and handles cross-folder drag-drop with hidden saved members', async () => {
    const workbench = workbenchFixture()
    workbench.api.push(readyBackend())
    workbench.api.loadConnectionLibrary.mockResolvedValue({ ok: true, value: { library: { version: 1, profiles: [{ id: '99999999-9999-4999-8999-000000000009', options: { server: 'hidden-saved', database: '', authentication: 'sql', username: 'sa', trustServerCertificate: false }, favorite: false, registered: false }] },
      savedPasswords: [], windowsIdentity: '', passwordStorage: { available: true }, bigQuery: { profiles: [] } } })
    const optsA = { server: 'tree-srv-a', database: 'master', authentication: 'sql' as const, username: 'sa', trustServerCertificate: true }
    const optsB = { server: 'tree-srv-b', database: 'master', authentication: 'sql' as const, username: 'sa', trustServerCertificate: true }
    const optsC = { server: 'tree-srv-c', database: 'master', authentication: 'sql' as const, username: 'sa', trustServerCertificate: true }
    workbench.connections.add({ id: '99999999-9999-4999-8999-000000000001', server: 'tree-srv-a', database: 'master', serverVersion: '16.0', generation: 1 }, optsA)
    workbench.connections.add({ id: '99999999-9999-4999-8999-000000000002', server: 'tree-srv-b', database: 'master', serverVersion: '16.0', generation: 1 }, optsB)
    workbench.connections.add({ id: '99999999-9999-4999-8999-000000000003', server: 'tree-srv-c', database: 'master', serverVersion: '16.0', generation: 1 }, optsC)

    const savedHiddenKey = 'sqlserver:hidden-saved|sql|sa'
    const keyA = connectionFolderMemberKey({ options: optsA })
    const keyB = connectionFolderMemberKey({ options: optsB })
    const keyC = connectionFolderMemberKey({ options: optsC })
    workbench.connectionFolders.createFolder('Alpha', folderAId)
    workbench.connectionFolders.createFolder('Beta', folderBId)
    workbench.connectionFolders.assignConnection(savedHiddenKey, folderAId)
    workbench.connectionFolders.assignConnection(keyB, folderAId)
    workbench.connectionFolders.assignConnection(keyC, folderAId)
    workbench.connectionFolders.assignConnection(keyA, folderBId)
    await workbench.commands.execute('explorer.groupConnectionsByFolder', undefined, 'api')

    const pinServerKey = workbench.explorer.serverKeyFor('99999999-9999-4999-8999-000000000002')!
    workbench.explorerPins.pin(pinServerKey, {
      ref: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' },
      label: 'dbo.Orders',
      icon: 'table',
      sublabel: '(AppData)'
    })
    await vi.waitFor(() => {
      expect(workbench.explorer.settle().rows.nodes.some(n => n?.pinnedItem && n.label === 'dbo.Orders')).toBe(true)
    })

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const theme = { ...workbench.theme, getSnapshot: () => workbench.theme.state, subscribe: () => () => {}, accent: (color?: string) => color }
    const emptyStatusSnap = { servers: new Map() }
    const emptyObjSnap = {}
    const emptyPeekSnap = { open: undefined }
    const stubExplorerStatus = { getSnapshot: () => emptyStatusSnap, subscribe: () => () => {} }
    const stubAgentTree = { getSnapshot: () => emptyObjSnap, subscribe: () => () => {}, job: () => undefined }
    const stubSsisExplorer = {
      getSnapshot: () => emptyObjSnap, subscribe: () => () => {},
      serverRunningCount: () => 0, catalog: () => undefined, folder: () => undefined,
      project: () => undefined, package: () => undefined, runningExecutionId: () => undefined
    }
    const renderer = {
      ...workbench,
      platform: 'win32',
      theme,
      explorerStatus: stubExplorerStatus,
      agentTree: stubAgentTree,
      ssisExplorer: stubSsisExplorer,
      peek: { hover: () => {}, cancelHover: () => {}, pointer: () => {}, close: () => {}, getSnapshot: () => emptyPeekSnap, armed: { getSnapshot: () => false, subscribe: () => () => {} } },
      serverDrop: { start: () => {}, end: () => {} }
    } as unknown as Workbench
    try {
      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench: renderer,
          children: createElement(ExplorerTree, { activeConnectionId: undefined, activeQueryId: undefined })
        }))
      })
      const tree = host.querySelector<HTMLElement>('[role="tree"]')!
      expect(tree).toBeTruthy()

      // The folder's count names its connected servers and every connection it has, as Connect's does.
      const count = host.querySelector('.oe-folder-count')!
      expect([count.textContent, count.getAttribute('title')]).toEqual(['2/3', '2 of 3 connections connected'])

      // 1. Click inline Unpin button on pinned dbo.Orders row
      const unpinBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Unpin dbo.Orders"]')!
      expect(unpinBtn).toBeTruthy()
      await act(async () => unpinBtn.click())
      expect(workbench.explorerPins.pinsFor(pinServerKey)).toHaveLength(0)

      // 2. Drag server A (in Beta) onto bottom half of server C (in Alpha, which also has hidden savedHiddenKey) -> lands after C
      const snap = workbench.explorer.settle()
      const nodeA = snap.rows.nodes.find(n => n?.kind === 'server' && n.label === 'tree-srv-a')!
      const nodeC = snap.rows.nodes.find(n => n?.kind === 'server' && n.label === 'tree-srv-c')!
      // Collapse C so its bottom half accepts 'after' edge
      await act(async () => { workbench.explorer.collapse(nodeC.id); workbench.explorer.settle() })
      const rowA = host.querySelector<HTMLElement>(`[data-row-id="${nodeA.id}"]`)!
      const rowC = host.querySelector<HTMLElement>(`[data-row-id="${nodeC.id}"]`)!
      const dataMap = new Map<string, string>()
      const fakeDataTransfer = {
        types: [] as string[],
        effectAllowed: 'none',
        dropEffect: 'none',
        setData: (t: string, v: string) => { dataMap.set(t, v); if (!fakeDataTransfer.types.includes(t)) fakeDataTransfer.types.push(t) },
        getData: (t: string) => dataMap.get(t) ?? ''
      }
      rowC.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 100, width: 300, height: 44 })
      await act(async () => {
        const startEvent = new Event('dragstart', { bubbles: true, cancelable: true })
        Object.defineProperty(startEvent, 'dataTransfer', { value: fakeDataTransfer })
        rowA.dispatchEvent(startEvent)
      })
      await act(async () => {
        const overEvent = new MouseEvent('dragover', { clientY: 138, bubbles: true, cancelable: true })
        Object.defineProperty(overEvent, 'dataTransfer', { value: fakeDataTransfer })
        rowC.dispatchEvent(overEvent)
      })
      await act(async () => {
        const dropEvent = new Event('drop', { bubbles: true, cancelable: true })
        Object.defineProperty(dropEvent, 'dataTransfer', { value: fakeDataTransfer })
        tree.dispatchEvent(dropEvent)
      })
      expect(workbench.connectionFolders.getSnapshot().itemOrder?.[folderAId]).toEqual([savedHiddenKey, keyB, keyC, keyA])
    } finally {
      act(() => root.unmount())
      host.remove()
      workbench.dispose()
    }
  })

  it('Connect Folder deduplicates in-flight saved profiles, cancels on Disconnect Folder / dispose, and names every failure in one notice that stays', async () => {
    const fixture = workbenchFixture({ startupReady: Promise.resolve() })
    const p1: ConnectionProfile = {
      id: '77777777-7777-4777-8777-000000000001',
      options: { server: 'slow-srv-1', database: 'Sales', authentication: 'windows', trustServerCertificate: true },
      favorite: true,
      registered: false
    }
    const p2: ConnectionProfile = {
      id: '77777777-7777-4777-8777-000000000002',
      options: { server: 'fail-srv-2', database: 'HR', authentication: 'windows', trustServerCertificate: true },
      favorite: true,
      registered: false
    }
    const p3: ConnectionProfile = {
      id: '77777777-7777-4777-8777-000000000003',
      options: { server: 'fail-srv-3', database: 'Ops', authentication: 'windows', trustServerCertificate: true },
      favorite: true,
      registered: false
    }
    try {
      fixture.api.loadConnectionLibrary.mockResolvedValue({
        ok: true,
        value: {
          library: { version: 1, profiles: [p1, p2, p3] },
          savedPasswords: [],
          windowsIdentity: 'CONTOSO\\dba',
          passwordStorage: { available: true },
          bigQuery: { profiles: [] }
        }
      })
      let releaseSlow!: () => void
      let slowGate = new Promise<void>(resolve => { releaseSlow = resolve })
      fixture.api.connect.mockImplementation(async options => {
        const srv = options.provider === 'bigquery' ? options.project : options.server
        if (srv === 'slow-srv-1') {
          await slowGate
          return { ok: false, error: 'Login timeout\r\nexpired.' }
        }
        return { ok: false, error: `Cannot reach ${srv}.` }
      })
      await fixture.settings.load()
      fixture.api.push(readyBackend(1))
      await fixture.commands.execute('explorer.groupConnectionsByFolder', undefined, 'api')

      fixture.connectionFolders.createFolder('Batch', folderAId)
      fixture.connectionFolders.assignConnection(connectionFolderMemberKey({ options: p1.options }), folderAId)
      fixture.connectionFolders.assignConnection(connectionFolderMemberKey({ options: p2.options }), folderAId)
      fixture.connectionFolders.assignConnection(connectionFolderMemberKey({ options: p3.options }), folderAId)

      const folderNode = fixture.explorer.settle().rows.nodes.find(n => n?.syntheticKind === 'connectionFolder')!
      const folderMenu = fixture.explorer.menuNode(folderNode.id)!

      // Trigger Connect Folder twice rapidly: p1 must NOT be connected twice while in-flight
      await fixture.commands.execute('explorer.connectFolder', { target: { kind: 'explorer', node: folderMenu } }, 'api')
      await vi.waitFor(() => expect(fixture.api.connect).toHaveBeenCalledTimes(3))
      await fixture.commands.execute('explorer.connectFolder', { target: { kind: 'explorer', node: folderMenu } }, 'api')
      // p1 is still connecting (in-flight), so it wasn't started a second time
      const slowCalls = fixture.api.connect.mock.calls.filter(c => c[0].provider !== 'bigquery' && c[0].server === 'slow-srv-1')
      expect(slowCalls).toHaveLength(1)

      // While one is still connecting there is one notice, and it says so.
      const notices = () => fixture.notifications.getSnapshot().visible.filter(item => item.key?.startsWith('explorer.folder.connect'))
      expect(notices()).toHaveLength(1)
      expect(notices()[0]).toMatchObject({ message: expect.stringMatching(/^Connecting [23] connections in Batch…$/), autoHide: false })
      releaseSlow()
      await vi.waitFor(() => expect(notices()[0]?.severity).toBe('error'))
      expect(notices()).toHaveLength(1)
      expect(notices()[0].message.split('\n').sort()).toEqual(['3 connections in Batch did not connect.', 'fail-srv-2: Cannot reach fail-srv-2.', 'fail-srv-3: Cannot reach fail-srv-3.', 'slow-srv-1: Login timeout expired.'])
      expect(autoHides(notices()[0])).toBe(false)

      // Disposing cancels the still-in-flight p1 request via cancelConnectionRequests
      slowGate = new Promise<void>(resolve => { releaseSlow = resolve })
      fixture.api.cancelConnectionRequests.mockClear()
      await fixture.commands.execute('explorer.connectFolder', { target: { kind: 'explorer', node: folderMenu } }, 'api')
      await vi.waitFor(() => expect(fixture.api.connect.mock.calls.filter(c => c[0].provider !== 'bigquery' && c[0].server === 'slow-srv-1')).toHaveLength(2))
      fixture.dispose()
      expect(fixture.api.cancelConnectionRequests).toHaveBeenCalled()
      releaseSlow()
    } finally {
      fixture.dispose()
    }
  })

  it.each(['no answer yet', 'an answer during the question', 'an answer while the folder disconnects, with nothing to ask'] as const)('keeps a running Connect Folder when Disconnect Folder is canceled or its review no longer holds, and ends it once the folder disconnects: %s', async answer => {
    const fixture = workbenchFixture({ startupReady: Promise.resolve() })
    const targetId = '11111111-1111-4111-8111-111111111111', handle = '00000000-0000-4000-8000-000000000010'
    const connected = { server: 'srv-one', database: 'master', authentication: 'windows' as const, trustServerCertificate: true }
    const slow: ConnectionProfile = {
      id: '77777777-7777-4777-8777-000000000001',
      options: { server: 'slow-srv', database: 'Sales', authentication: 'windows', trustServerCertificate: true },
      favorite: true,
      registered: false
    }
    try {
      fixture.api.loadConnectionLibrary.mockResolvedValue({
        ok: true,
        value: { library: { version: 1, profiles: [slow] }, savedPasswords: [], windowsIdentity: 'CONTOSO\\dba', passwordStorage: { available: true }, bigQuery: { profiles: [] } }
      })
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const auth = { principal: { provider: 'sqlserver' as const, authentication: 'windows' as const, id: 'CONTOSO\\dba' } }
      fixture.api.connect.mockImplementation(async (_options, context) => {
        await gate
        return answer === 'no answer yet' ? { ok: false, error: 'Canceled.', code: 'CANCELLED' }
          : { ok: true, value: { id: '00000000-0000-4000-8000-000000000020', targetId: context!.targetId, server: 'slow-srv', database: 'Sales', serverVersion: '16.0', generation: 1, authentication: auth } }
      })
      const slowState = () => fixture.connectionTargets.getSnapshot().find(target => 'server' in target.options && target.options.server === 'slow-srv')?.lifecycle.state
      await fixture.settings.load()
      fixture.api.push(readyBackend(1))
      await fixture.commands.execute('explorer.groupConnectionsByFolder', undefined, 'api')
      fixture.connections.accept({ id: handle, targetId, server: 'srv-one', database: 'master', serverVersion: '16.0', generation: 1, authentication: auth }, connected, targetId, auth, fixture.connections.beginConnect(connected, 1, targetId)!)
      fixture.connectionFolders.createFolder('Batch', folderAId)
      for (const options of [connected, slow.options]) fixture.connectionFolders.assignConnection(connectionFolderMemberKey({ options }), folderAId)
      const query = fixture.documents.newQuery('SELECT 1')
      fixture.documents.update(query.id, { connectionId: handle, targetId })

      const node = fixture.explorer.menuNode(fixture.explorer.settle().rows.nodes.find(n => n?.syntheticKind === 'connectionFolder')!.id)!
      const run = (command: 'explorer.connectFolder' | 'explorer.disconnectFolder') => fixture.commands.execute(command, { target: { kind: 'explorer', node } }, 'api')
      await run('explorer.connectFolder')
      await vi.waitFor(() => expect(fixture.api.connect).toHaveBeenCalledTimes(1))

      /** The slow server connects at last, and waits for the disconnect to be over. */
      const answerNow = async () => {
        const waits = vi.spyOn(fixture.documents, 'subscribe')
        release()
        await vi.waitFor(() => expect(waits).toHaveBeenCalled())
        expect(slowState()).toBe('connecting')
      }
      for (const [choice, edited] of [['cancel', false], ['keep-tabs', true]] as const) {
        const disconnecting = run('explorer.disconnectFolder')
        await vi.waitFor(() => expect(fixture.disconnectPrompts.getSnapshot()).toBeDefined())
        expect(fixture.disconnectPrompts.getSnapshot()!.folder).toBe('Batch')
        if (edited) fixture.documents.update(query.id, { name: 'Renamed.sql' })
        fixture.disconnectPrompts.answer(fixture.disconnectPrompts.getSnapshot()!.promptId, choice)
        await disconnecting
        expect(fixture.connectionTargets.get(targetId)?.lifecycle.state).toBe('connected')
        expect(fixture.api.cancelConnectionRequests).not.toHaveBeenCalled()
      }
      const asks = answer !== 'an answer while the folder disconnects, with nothing to ask'
      if (!asks) {
        fixture.documents.update(query.id, { connectionId: undefined })
        fixture.api.disconnect.mockImplementationOnce(async () => {
          expect(fixture.api.cancelConnectionRequests).toHaveBeenCalledOnce()
          release()
          return { ok: true, value: { disconnected: true } }
        })
      }
      const disconnecting = run('explorer.disconnectFolder')
      if (asks) {
        await vi.waitFor(() => expect(fixture.disconnectPrompts.getSnapshot()).toBeDefined())
        if (answer === 'an answer during the question') await answerNow()
        fixture.disconnectPrompts.answer(fixture.disconnectPrompts.getSnapshot()!.promptId, 'keep-tabs')
      }
      await disconnecting
      expect(fixture.connectionTargets.get(targetId)?.lifecycle.state).toBe('disconnected')
      expect(fixture.api.cancelConnectionRequests).toHaveBeenCalled()
      release()
      await vi.waitFor(() => expect(slowState()).not.toBe('connecting'))
      expect(slowState()).not.toBe('connected')
    } finally {
      fixture.dispose()
    }
  })

  it.each([['keep-tabs', false], ['close-query-tabs', false], ['keep-tabs', true], ['close-query-tabs', true]] as const)('disconnects every server of a folder whose queries are open: %s, typing meanwhile: %s', async (choice, typing) => {
    const fixture = workbenchFixture({ startupReady: Promise.resolve() })
    const uuid = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
    try {
      await fixture.settings.load()
      fixture.api.push(readyBackend(1))
      await fixture.commands.execute('explorer.groupConnectionsByFolder', undefined, 'api')
      fixture.connectionFolders.createFolder('Batch', folderAId)
      const auth = { principal: { provider: 'sqlserver' as const, authentication: 'windows' as const, id: 'CONTOSO\\dba' } }
      const queries = [1, 2, 3].map(value => {
        const options = { server: `srv-${value}`, database: 'master', authentication: 'windows' as const, trustServerCertificate: true }, targetId = uuid(value), connectionId = uuid(value + 10)
        fixture.connections.accept({ id: connectionId, targetId, server: options.server, database: 'master', serverVersion: '16.0', generation: 1, authentication: auth }, options, targetId, auth, fixture.connections.beginConnect(options, 1, targetId)!)
        fixture.connectionFolders.assignConnection(connectionFolderMemberKey({ options }), folderAId)
        const query = fixture.documents.create(`${options.server}.sql`, 'SELECT 1', 'master', connectionId)
        fixture.documents.update(query.id, { targetId })
        return query.id
      })
      const node = fixture.explorer.menuNode(fixture.explorer.settle().rows.nodes.find(n => n?.syntheticKind === 'connectionFolder')!.id)!
      // Typed into the second server's query while the first disconnects.
      if (typing) fixture.api.disconnect.mockImplementationOnce(async () => {
        ;(fixture.documents.getModel(queries[1]!) as unknown as TestModel).edit('SELECT 2')
        return { ok: true, value: { disconnected: true } }
      })
      const disconnecting = fixture.commands.execute('explorer.disconnectFolder', { target: { kind: 'explorer', node } }, 'api')
      await vi.waitFor(() => expect(fixture.disconnectPrompts.getSnapshot()).toBeDefined())
      const asked = fixture.disconnectPrompts.getSnapshot()!
      fixture.disconnectPrompts.answer(asked.promptId, choice)
      await disconnecting
      // The first server's tabs changed when it left: the others' review is still good.
      expect([1, 2, 3].map(value => fixture.connectionTargets.get(uuid(value))?.lifecycle.state)).toEqual(['disconnected', 'disconnected', 'disconnected'])
      expect(fixture.commands.getSnapshot().error).toBe(typing && choice === 'close-query-tabs' ? 'srv-2: An affected document changed during disconnect. The server disconnected, and all query tabs stayed open.' : '')
      expect(queries.map(query => fixture.documents.get(query) && 'open')).toEqual(queries.map((_, index) => choice === 'keep-tabs' || typing && index === 1 ? 'open' : undefined))
      expect(queries.map(query => fixture.documents.get(query)?.connectionId)).toEqual([undefined, undefined, undefined])
    } finally {
      fixture.dispose()
    }
  })

  it('ConnectDialog inherits folder on Connect after key edit, marks folder draft unsaved, and clears draft on deleteFolder & incomingRequest', async () => {
    const workbench = workbenchFixture()
    workbench.api.push(readyBackend())
    const profile1: ConnectionProfile = {
      id: '88888888-8888-4888-8888-888888888891',
      options: { ...connectionDefaults('win32'), server: 'edit-sql', database: 'Sales', displayName: 'Edit SQL' },
      favorite: true,
      registered: false
    }
    const library: ConnectionLibrary = { version: 1, profiles: [profile1] }
    const loadConnectionLibrary = vi.fn<VariaApi['loadConnectionLibrary']>(async () => ({
      ok: true,
      value: { library, savedPasswords: [], windowsIdentity: 'DOMAIN\\reader', passwordStorage: { available: true }, bigQuery: { profiles: [] } }
    }))
    const saveConnectionProfile = vi.fn<VariaApi['saveConnectionProfile']>(async () => ({
      ok: true,
      value: { library, savedPasswords: [] }
    }))
    workbench.api.connect.mockImplementation(async (options, context) => ({
      ok: true,
      value: {
        id: '88888888-8888-4888-8888-888888888899',
        targetId: context!.targetId,
        generation: 1,
        server: options.provider === 'bigquery' ? options.project : options.server,
        database: options.provider === 'bigquery' ? options.dataset ?? '' : options.database,
        serverVersion: '16.0',
        authentication: { principal: { provider: 'sqlserver', authentication: 'windows', id: 'DOMAIN\\reader' } }
      }
    }))
    workbench.connectionFolders.createFolder('Prod', folderAId)
    workbench.connectionFolders.createFolder('Temp', folderBId)
    const oldKey = connectionFolderMemberKey({ options: profile1.options })
    workbench.connectionFolders.assignConnection(oldKey, folderAId)

    const original = Object.getOwnPropertyDescriptor(window, 'varia')
    Object.defineProperty(window, 'varia', { configurable: true, value: { ...workbench.api, loadConnectionLibrary, saveConnectionProfile } })
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const onClose = vi.fn()
    const onConnected = vi.fn<ComponentProps<typeof ConnectDialog>['onConnected']>(async () => {})
    const theme = { ...workbench.theme, getSnapshot: () => workbench.theme.state, subscribe: () => () => {}, accent: (color?: string) => color }
    const renderer = { ...workbench, platform: 'win32', theme } as unknown as Workbench
    const setNativeValue = (el: HTMLInputElement | HTMLSelectElement, val: string) => {
      const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, val)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    }
    const renderDialog = async (extra: Partial<ComponentProps<typeof ConnectDialog>> = {}) => {
      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench: renderer,
          children: createElement(ConnectDialog, { initial: connectionDefaults('win32'), onConnected, onClose, ...extra })
        }))
      })
    }
    try {
      await renderDialog()
      await vi.waitFor(() => expect(loadConnectionLibrary).toHaveBeenCalled())

      // Select profile1 (assigned to Prod)
      const rowBtn = [...host.querySelectorAll('button')].find(b => b.querySelector('strong')?.textContent === 'Edit SQL')!
      await act(async () => rowBtn.click())
      const folderSelect = host.querySelector<HTMLSelectElement>('#connect-folder')!
      expect(folderSelect.value).toBe(folderAId)

      // M4: Selecting Temp as draft and then deleting Temp clears the draft cleanly
      await act(async () => { setNativeValue(folderSelect, folderBId) })
      expect(folderSelect.value).toBe(folderBId)
      const deleteTempBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Delete Folder Temp"]')!
      await act(async () => deleteTempBtn.click())
      expect(folderSelect.value).toBe(folderAId)

      // L6: Changing ONLY the Folder select to None (Ungrouped) marks the form unsaved so Close prompts instead of silently closing
      await act(async () => { setNativeValue(folderSelect, '') })
      const closeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Close Connection Dialog"]')!
      await act(async () => closeBtn.click())
      expect(onClose).not.toHaveBeenCalled()
      // Dismiss confirm-close with Cancel so dialog stays open
      const cancelPrompt = [...document.body.querySelectorAll<HTMLButtonElement>('.sub-dialog button')].find(b => b.textContent?.trim() === 'Cancel')!
      await act(async () => cancelPrompt.click())

      // M4: applyIncomingRequest resets sqlFolderDraft so the incoming server doesn't inherit stale draft
      await renderDialog({
        incomingRequest: { seq: 1, kind: 'reconnect', options: { ...connectionDefaults('win32'), server: 'incoming-srv', database: '' } }
      })
      // Confirm replacing unsaved form via "Don't Save"
      await act(async () => [...document.body.querySelectorAll<HTMLButtonElement>('.sub-dialog button')].find(b => b.textContent === "Don't Save")!.click())
      expect(host.querySelector<HTMLSelectElement>('#connect-folder')!.value).toBe('')

      // M3: Re-select profile1 (assigned to Prod), edit database Sales -> Finance (changes member key), verify Folder still shows Prod, and Connect inherits Prod + prunes old key
      const rowBtn2 = [...host.querySelectorAll('button')].find(b => b.querySelector('strong')?.textContent === 'Edit SQL')!
      await act(async () => rowBtn2.click())
      const dbInput = host.querySelector<HTMLInputElement>('#connect-database')!
      await act(async () => { setNativeValue(dbInput, 'Finance') })
      expect(host.querySelector<HTMLSelectElement>('#connect-folder')!.value).toBe(folderAId)
      const connectBtn = host.querySelector<HTMLButtonElement>('button[type="submit"]')!
      await act(async () => connectBtn.click())
      const newKey = connectionFolderMemberKey({ options: { ...profile1.options, database: 'Finance' } })
      await vi.waitFor(() => {
        expect(onConnected).toHaveBeenCalled()
        expect(workbench.connectionFolders.folderIdOf(newKey)).toBe(folderAId)
        expect(workbench.connectionFolders.folderIdOf(oldKey)).toBeUndefined()
      })
    } finally {
      act(() => root.unmount())
      host.remove()
      workbench.dispose()
      if (original) Object.defineProperty(window, 'varia', original)
      else Reflect.deleteProperty(window, 'varia')
    }
  })

  it('saves 500 max-length per-profile folder assignments cleanly in compact JSON under ConnectionFoldersStore', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'varia-folders-max-'))
    try {
      const store = new ConnectionFoldersStore(join(dir, 'connection-folders.json'))
      let state = emptyConnectionFoldersState()
      const folderIds = [folderAId, folderBId, folderCId]
      for (let f = 0; f < folderIds.length; f++) {
        const created = createConnectionFolder(state, `Folder ${f}`, folderIds[f]!)
        if (!created.ok) throw new Error(created.error)
        state = created.state
      }
      for (let i = 0; i < connectionFolderLimits.maxAssignments; i++) {
        const key = `sqlserver:${'h'.repeat(490)}-${String(i).padStart(4, '0')}|sql|sa`.slice(0, connectionFolderLimits.maxMemberKeyChars)
        const targetFolder = folderIds[Math.floor(i / connectionFolderLimits.maxItemsPerFolder)]!
        const res = assignConnectionToFolder(state, key, targetFolder)
        expect(res.changed, `assignment ${i}`).toBe(true)
        state = res.state
      }
      expect(Object.keys(state.assignments)).toHaveLength(connectionFolderLimits.maxAssignments)
      await store.save(state)
      const loaded = await store.load()
      expect(loaded.warning).toBeUndefined()
      expect(Object.keys(loaded.state.assignments)).toHaveLength(connectionFolderLimits.maxAssignments)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
