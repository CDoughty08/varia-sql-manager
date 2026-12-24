// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import {
  assignConnectionToFolder, connectionDropSlot, connectionFolderMemberKey, createConnectionFolder, emptyConnectionFoldersState,
  groupConnectionsByFolder, reorderConnectionFolder, reorderConnectionInFolder, type ConnectionFoldersState
} from '../src/shared/connection-folders'
import { connectionDefaults, type ConnectionLibrary, type ConnectionProfile } from '../src/shared/connections'
import type { VariaApi } from '../src/shared/contracts'
import ConnectDialog from '../src/renderer/src/ConnectDialog'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import ExplorerTree from '../src/renderer/src/explorer/ExplorerTree'
import { connectionFolderEndingAt, flatten, lastConnectionFolderRow, type NodeTable, type TreeNode } from '../src/renderer/src/explorer/tree-model'
import { readyBackend, workbenchFixture } from './fixtures/workbench'
import { stylesheetRules } from './fixtures/css-rules'
import { compare, selectorParts, specificity } from './fixtures/css-cascade'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const folderAId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const folderBId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const folderCId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

function folders(...ids: readonly string[]): ConnectionFoldersState {
  let state = emptyConnectionFoldersState()
  for (const [index, id] of ids.entries()) {
    const created = createConnectionFolder(state, `Folder ${index + 1}`, id)
    if (!created.ok) throw new Error('expected a folder')
    state = created.state
  }
  return state
}
/** The folder's members in shown order. */
function shown(state: ConnectionFoldersState, folderId: string, keys: readonly string[]): string[] {
  return groupConnectionsByFolder(state, keys, key => key).groups.find(group => group.folder.id === folderId)?.items.slice() ?? []
}

describe('connectionDropSlot', () => {
  const keys = ['a', 'b', 'c', 'd']
  it('drops before a row over its upper half and after it over its lower half, the dragged one left out', () => {
    expect(connectionDropSlot(keys, 'd', { key: 'a', edge: 'before' })).toBe(0)
    expect(connectionDropSlot(keys, 'd', { key: 'b', edge: 'after' })).toBe(2)
    // Moving down: removing the dragged row first shifts the rows below it up by one.
    expect(connectionDropSlot(keys, 'a', { key: 'c', edge: 'before' })).toBe(1)
    expect(connectionDropSlot(keys, 'a', { key: 'c', edge: 'after' })).toBe(2)
  })
  it('has a slot after the last row and below it, for a moved row and one from elsewhere', () => {
    expect(connectionDropSlot(keys, 'a', { key: 'd', edge: 'after' })).toBe(3)
    expect(connectionDropSlot(keys, 'a')).toBe(3)
    expect(connectionDropSlot(keys, 'x', { key: 'd', edge: 'after' })).toBe(4)
    expect(connectionDropSlot(keys, 'x')).toBe(4)
    expect(connectionDropSlot([], 'x')).toBe(0)
  })
  it('moves nothing for a drop on the dragged row itself, and drops last for a row no longer listed', () => {
    expect(connectionDropSlot(keys, 'b', { key: 'b', edge: 'after' })).toBeUndefined()
    expect(connectionDropSlot(keys, 'b', { key: 'gone', edge: 'before' })).toBe(3)
  })
})

describe('dropping at the end of a folder', () => {
  const members = ['a', 'b', 'c']
  const filled = (order: boolean) => {
    let state = folders(folderAId)
    for (const key of members) state = assignConnectionToFolder(state, key, folderAId).state
    // Members assigned before the folder kept an order are listed by the list's order, not the saved one.
    return order ? state : { ...state, itemOrder: {} }
  }
  for (const order of [true, false]) {
    it(`reorders top, middle, last and below the last row ${order ? 'with' : 'without'} a saved order`, () => {
      const state = filled(order)
      const move = (key: string, target?: { readonly key: string; readonly edge: 'before' | 'after' }) =>
        shown(reorderConnectionInFolder(state, folderAId, key, connectionDropSlot(members, key, target)!, members).state, folderAId, members)
      expect(move('c', { key: 'a', edge: 'before' })).toEqual(['c', 'a', 'b'])
      expect(move('a', { key: 'b', edge: 'after' })).toEqual(['b', 'a', 'c'])
      expect(move('a', { key: 'c', edge: 'after' })).toEqual(['b', 'c', 'a'])
      expect(move('a')).toEqual(['b', 'c', 'a'])
      expect(move('b')).toEqual(['a', 'c', 'b'])
    })
    it(`adds a connection from elsewhere last ${order ? 'with' : 'without'} a saved order`, () => {
      const state = filled(order)
      const added = assignConnectionToFolder(state, 'x', folderAId, connectionDropSlot(members, 'x'), members)
      expect(shown(added.state, folderAId, [...members, 'x'])).toEqual(['a', 'b', 'c', 'x'])
      const afterLast = assignConnectionToFolder(state, 'x', folderAId, connectionDropSlot(members, 'x', { key: 'c', edge: 'after' }), members)
      expect(shown(afterLast.state, folderAId, [...members, 'x'])).toEqual(['a', 'b', 'c', 'x'])
    })
  }
  it('moves a folder to the last place', () => {
    const state = folders(folderAId, folderBId, folderCId), ids = [folderAId, folderBId, folderCId]
    const moved = reorderConnectionFolder(state, folderAId, connectionDropSlot(ids, folderAId, { key: folderCId, edge: 'after' })!)
    expect(moved.state.folders.map(folder => folder.id)).toEqual([folderBId, folderCId, folderAId])
    expect(reorderConnectionFolder(state, folderAId, connectionDropSlot(ids, folderAId)!).state.folders.map(folder => folder.id)).toEqual([folderBId, folderCId, folderAId])
  })
})

describe('Object Explorer folder ends', () => {
  // Folder 1 holds server 2 (open, two children) and server 5; folder 6 holds server 7; server 8 is ungrouped.
  const node = (id: number, level: number, extra: Partial<TreeNode> = {}) => ({ id, level, expanded: false, ...extra }) as TreeNode
  const table = (open: boolean): Map<number, TreeNode> => {
    const s2 = node(2, 2, { kind: 'server', expanded: open, children: [node(3, 3), node(4, 3)] })
    const nodes = [
      node(1, 1, { syntheticKind: 'connectionFolder', expanded: true, children: [s2, node(5, 2, { kind: 'server' })] }), s2,
      node(6, 1, { syntheticKind: 'connectionFolder', expanded: true, children: [node(7, 2, { kind: 'server' })] }),
      node(8, 1, { kind: 'server' })
    ]
    const byId = new Map<number, TreeNode>()
    const add = (item: TreeNode) => { byId.set(item.id, item); for (const child of item.children ?? []) add(child) }
    nodes.forEach(add)
    return byId
  }
  it('finds the folder whose shown rows end at a row, whatever is open below its last server', () => {
    const rows = flatten(table(true) as NodeTable, [1, 6, 8])
    expect([...rows.ids.slice(0, rows.count)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect([...rows.ids.slice(0, rows.count)].map((_, index) => connectionFolderEndingAt(rows, index))).toEqual([-1, -1, -1, -1, 0, -1, 5, -1])
    expect(lastConnectionFolderRow(rows)).toBe(5)
    // An open last server: its last child is the folder's last row.
    const twisted = table(true)
    const folder = twisted.get(1)!
    folder.children = [twisted.get(5)!, twisted.get(2)!]
    const rows2 = flatten(twisted, [1])
    expect([...rows2.ids.slice(0, rows2.count)]).toEqual([1, 5, 2, 3, 4])
    expect(connectionFolderEndingAt(rows2, 4)).toBe(0)
    expect(connectionFolderEndingAt(rows2, 2)).toBe(-1)
    expect(connectionFolderEndingAt(rows2, 9)).toBe(-1)
  })
})

function dataTransfer() {
  const data = new Map<string, string>()
  const transfer = {
    types: [] as string[],
    effectAllowed: 'none',
    dropEffect: 'none',
    setData: (type: string, value: string) => { data.set(type, value); if (!transfer.types.includes(type)) transfer.types.push(type) },
    getData: (type: string) => data.get(type) ?? ''
  }
  return transfer
}
type Transfer = ReturnType<typeof dataTransfer>
async function fire(target: Element, type: 'dragstart' | 'dragover' | 'drop' | 'dragend', transfer: Transfer, clientY = 0) {
  await act(async () => {
    const event = new MouseEvent(type, { clientY, bubbles: true, cancelable: true })
    Object.defineProperty(event, 'dataTransfer', { value: transfer })
    target.dispatchEvent(event)
  })
}
const box = (element: Element, top: number, height: number) => { element.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: top, width: 300, height }) }

describe('Connect dialog drops at the end of the list', () => {
  it('drops a connection after a folder\'s last row, below it, out of the folder from the space below the list, and a folder last', async () => {
    const workbench = workbenchFixture()
    workbench.api.push(readyBackend())
    const profile = (n: number): ConnectionProfile => ({
      id: `88888888-8888-4888-8888-88888888888${n}`, options: { ...connectionDefaults('win32'), server: `drop-sql-${n}` }, favorite: false, registered: false, saved: true
    })
    const profiles = [profile(1), profile(2), profile(3)]
    const keys = profiles.map(item => connectionFolderMemberKey({ options: item.options }))
    const library: ConnectionLibrary = { version: 1, profiles }
    const loadConnectionLibrary = vi.fn<VariaApi['loadConnectionLibrary']>(async () => ({
      ok: true, value: { library, savedPasswords: [], windowsIdentity: 'DOMAIN\\reader', passwordStorage: { available: true }, bigQuery: { profiles: [] } }
    }))
    const service = workbench.connectionFolders
    service.createFolder('Alpha', folderAId)
    service.createFolder('Beta', folderBId)
    for (const key of keys) service.assignConnection(key, folderAId)
    const original = Object.getOwnPropertyDescriptor(window, 'varia')
    Object.defineProperty(window, 'varia', { configurable: true, value: { ...workbench.api, loadConnectionLibrary } })
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const theme = { ...workbench.theme, getSnapshot: () => workbench.theme.state, subscribe: () => () => {}, accent: (color?: string) => color }
    const renderer = { ...workbench, platform: 'win32', theme } as unknown as Workbench
    const row = (n: number) => host.querySelector(`button[aria-label="Remove saved drop-sql-${n}"]`)!.closest('.connection-list-row')!
    const order = () => service.getSnapshot().itemOrder?.[folderAId]
    try {
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: renderer, children: createElement(ConnectDialog, { initial: connectionDefaults('win32'), onConnected: async () => {}, onClose: () => {} }) }))
      })
      await vi.waitFor(() => expect(host.querySelector('button[aria-label="Remove saved drop-sql-3"]')).toBeTruthy())
      expect(order()).toEqual(keys)

      // The last row's lower half: the first connection goes last, and the row shows the line below it.
      let transfer = dataTransfer()
      box(row(3), 100, 30)
      await fire(row(1), 'dragstart', transfer)
      await fire(row(3), 'dragover', transfer, 125)
      expect(row(3).classList.contains('connect-folder-drop-after')).toBe(true)
      await fire(row(3), 'drop', transfer, 125)
      expect(order()).toEqual([keys[1], keys[2], keys[0]])

      // Over its own row a drag moves nothing: the row refuses it without letting it reach the folder, so the folder's outline
      // (which promises a move last in it) clears rather than staying on, and releasing there keeps the order.
      transfer = dataTransfer()
      await fire(row(2), 'dragstart', transfer)
      box(row(2), 40, 30)
      const folderOfRow = row(2).closest('details')!
      await fire(folderOfRow, 'dragover', transfer)
      expect(folderOfRow.classList.contains('connect-folder-drop-active')).toBe(true)
      const ownRow = new MouseEvent('dragover', { clientY: 45, bubbles: true, cancelable: true })
      Object.defineProperty(ownRow, 'dataTransfer', { value: transfer })
      await act(async () => { row(2).dispatchEvent(ownRow) })
      expect(ownRow.defaultPrevented).toBe(false)
      expect(folderOfRow.classList.contains('connect-folder-drop-active')).toBe(false)
      expect(row(2).classList.contains('connect-folder-drop-before') || row(2).classList.contains('connect-folder-drop-after')).toBe(false)
      await fire(row(2), 'drop', transfer, 45)
      expect(order()).toEqual([keys[1], keys[2], keys[0]])
      await fire(row(2), 'dragend', transfer)

      // Below the last row, in the folder's own space: last.
      transfer = dataTransfer()
      await fire(row(2), 'dragstart', transfer)
      const alpha = row(2).closest('details')!
      await fire(alpha, 'dragover', transfer)
      expect(alpha.classList.contains('connect-folder-drop-active')).toBe(true)
      await fire(alpha, 'drop', transfer)
      expect(order()).toEqual([keys[2], keys[0], keys[1]])

      // The empty space under the lists takes a connection out of its folder. A gap between the lists drops nothing, so
      // passing over it clears the outline the folder above drew.
      const rail = host.querySelector('#connection-sources')!
      box(rail.lastElementChild!, 0, 300)
      transfer = dataTransfer()
      await fire(row(1), 'dragstart', transfer)
      await fire(alpha, 'dragover', transfer)
      expect(alpha.classList.contains('connect-folder-drop-active')).toBe(true)
      await fire(rail, 'dragover', transfer, 250)
      expect(alpha.classList.contains('connect-folder-drop-active')).toBe(false)
      expect(service.folderIdOf(keys[0])).toBe(folderAId)
      await fire(rail, 'drop', transfer, 250)
      expect(service.folderIdOf(keys[0])).toBe(folderAId)
      await fire(rail, 'dragover', transfer, 320)
      expect(rail.lastElementChild!.classList.contains('connect-folder-drop-active')).toBe(true)
      await fire(rail, 'drop', transfer, 320)
      expect(service.folderIdOf(keys[0])).toBeUndefined()

      // A folder dragged below everything goes last, its line under the last folder.
      transfer = dataTransfer()
      await fire(host.querySelector(`[data-folder-summary="${folderAId}"]`)!, 'dragstart', transfer)
      await fire(rail, 'dragover', transfer, 320)
      expect(host.querySelector(`[data-folder-summary="${folderBId}"]`)!.closest('details')!.classList.contains('connect-folder-drop-after')).toBe(true)
      await fire(rail, 'drop', transfer, 320)
      expect(service.getSnapshot().folders.map(folder => folder.id)).toEqual([folderBId, folderAId])
      await fire(host.querySelector(`[data-folder-summary="${folderAId}"]`)!, 'dragend', transfer)

      // The last folder dragged below everything is refused: no line under it, as Object Explorer refuses it too.
      transfer = dataTransfer()
      const alphaSection = () => host.querySelector(`[data-folder-summary="${folderAId}"]`)!.closest('details')!
      await fire(host.querySelector(`[data-folder-summary="${folderAId}"]`)!, 'dragstart', transfer)
      const refused = new MouseEvent('dragover', { clientY: 320, bubbles: true, cancelable: true })
      Object.defineProperty(refused, 'dataTransfer', { value: transfer })
      await act(async () => { rail.dispatchEvent(refused) })
      expect(refused.defaultPrevented).toBe(false)
      expect(alphaSection().classList.contains('connect-folder-drop-after')).toBe(false)
      expect(host.querySelector('.connect-folder-drop-after')).toBeNull()
      await fire(rail, 'drop', transfer, 320)
      expect(service.getSnapshot().folders.map(folder => folder.id)).toEqual([folderBId, folderAId])
    } finally {
      act(() => root.unmount())
      host.remove()
      workbench.dispose()
      if (original) Object.defineProperty(window, 'varia', original)
      else Reflect.deleteProperty(window, 'varia')
    }
  })
})

describe('Object Explorer drops at the end of a folder', () => {
  it('keeps a server dropped below the tree\'s last row in that row\'s folder, and moves a folder below everything last', async () => {
    const workbench = workbenchFixture()
    workbench.api.push(readyBackend())
    const options = (server: string) => ({ server, database: 'master', authentication: 'sql' as const, username: 'sa', trustServerCertificate: true })
    const servers = ['end-srv-a', 'end-srv-b', 'end-srv-c']
    servers.forEach((server, index) => workbench.connections.add({ id: `99999999-9999-4999-8999-00000000001${index}`, server, database: 'master', serverVersion: '16.0', generation: 1 }, options(server)))
    const [keyA, keyB, keyC] = servers.map(server => connectionFolderMemberKey({ options: options(server) }))
    const service = workbench.connectionFolders
    service.createFolder('Alpha', folderAId)
    service.createFolder('Beta', folderBId)
    service.assignConnection(keyB, folderAId)
    service.assignConnection(keyC, folderAId)
    service.assignConnection(keyA, folderBId)
    await workbench.commands.execute('explorer.groupConnectionsByFolder', undefined, 'api')

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const theme = { ...workbench.theme, getSnapshot: () => workbench.theme.state, subscribe: () => () => {}, accent: (color?: string) => color }
    const snapshot = { servers: new Map() }, empty = {}, peekSnapshot = { open: undefined }
    const renderer = {
      ...workbench,
      platform: 'win32',
      theme,
      explorerStatus: { getSnapshot: () => snapshot, subscribe: () => () => {} },
      agentTree: { getSnapshot: () => empty, subscribe: () => () => {}, job: () => undefined },
      ssisExplorer: {
        getSnapshot: () => empty, subscribe: () => () => {},
        serverRunningCount: () => 0, catalog: () => undefined, folder: () => undefined,
        project: () => undefined, package: () => undefined, runningExecutionId: () => undefined
      },
      peek: { hover: () => {}, cancelHover: () => {}, pointer: () => {}, close: () => {}, getSnapshot: () => peekSnapshot, armed: { getSnapshot: () => false, subscribe: () => () => {} } },
      serverDrop: { start: () => {}, end: () => {} }
    } as unknown as Workbench
    try {
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: renderer, children: createElement(ExplorerTree, { activeConnectionId: undefined, activeQueryId: undefined }) }))
      })
      const rows = () => workbench.explorer.settle().rows
      for (const node of rows().nodes) if (node?.kind === 'server' && node.expanded) await act(async () => { workbench.explorer.collapse(node.id) })
      const rowOf = (label: string) => {
        const node = rows().nodes.find(item => item?.label === label)!
        return host.querySelector<HTMLElement>(`[data-row-id="${node.id}"]`)!
      }
      const tree = host.querySelector<HTMLElement>('[role="tree"]')!
      // Alpha (b, c), Beta (a): the tree's last row is server a, inside Beta.
      expect(rows().nodes.slice(0, rows().count).map(node => node?.label)).toEqual(['Alpha', 'end-srv-b', 'end-srv-c', 'Beta', 'end-srv-a'])

      // A server dropped on its own row, either half, stays where it is in its folder rather than going last.
      expect(service.getSnapshot().itemOrder?.[folderAId]).toEqual([keyB, keyC])
      let transfer = dataTransfer()
      box(rowOf('end-srv-b'), 40, 44)
      for (const clientY of [45, 80]) {
        transfer = dataTransfer()
        await fire(rowOf('end-srv-b'), 'dragstart', transfer)
        await fire(rowOf('end-srv-b'), 'dragover', transfer, clientY)
        await fire(tree, 'drop', transfer)
        await fire(rowOf('end-srv-b'), 'dragend', transfer)
        expect(service.folderIdOf(keyB)).toBe(folderAId)
        expect(service.getSnapshot().itemOrder?.[folderAId]).toEqual([keyB, keyC])
      }

      transfer = dataTransfer()
      box(rowOf('end-srv-a'), 200, 44)
      await fire(rowOf('end-srv-b'), 'dragstart', transfer)
      await fire(rowOf('end-srv-a'), 'dragover', transfer, 238)
      expect(rowOf('end-srv-a').getAttribute('data-drop')).toBe('after')
      await fire(tree, 'drop', transfer)
      expect(service.folderIdOf(keyB)).toBe(folderBId)
      expect(service.getSnapshot().itemOrder?.[folderBId]).toEqual([keyA, keyB])

      // A folder dragged below everything goes last.
      transfer = dataTransfer()
      box(tree.firstElementChild!, 0, 300)
      await fire(rowOf('Alpha'), 'dragstart', transfer)
      await fire(tree, 'dragover', transfer, 400)
      expect(rowOf('end-srv-b').getAttribute('data-drop')).toBe('after')
      await fire(tree, 'drop', transfer)
      expect(service.getSnapshot().folders.map(folder => folder.id)).toEqual([folderBId, folderAId])

      // Below an open folder's last row (its header drops only above it), a folder goes after it.
      transfer = dataTransfer()
      expect(rows().nodes.slice(0, rows().count).map(node => node?.label)).toEqual(['Beta', 'end-srv-a', 'end-srv-b', 'Alpha', 'end-srv-c'])
      box(rowOf('end-srv-c'), 100, 44)
      await fire(rowOf('Beta'), 'dragstart', transfer)
      await fire(rowOf('end-srv-c'), 'dragover', transfer, 138)
      expect(rowOf('end-srv-c').getAttribute('data-drop')).toBe('after')
      await fire(tree, 'drop', transfer)
      expect(service.getSnapshot().folders.map(folder => folder.id)).toEqual([folderAId, folderBId])
      expect(service.getSnapshot().itemOrder?.[folderAId]).toEqual([keyC])

      // A server over an open folder's header goes last in it: the header is outlined, with no line beside it that would
      // point into the folder above.
      expect(rows().nodes.slice(0, rows().count).map(node => node?.label)).toEqual(['Alpha', 'end-srv-c', 'Beta', 'end-srv-a', 'end-srv-b'])
      transfer = dataTransfer()
      box(rowOf('Beta'), 100, 22)
      await fire(rowOf('end-srv-c'), 'dragstart', transfer)
      await fire(rowOf('Beta'), 'dragover', transfer, 120)
      expect(rowOf('Beta').getAttribute('data-drop')).toBe('into')
      expect(rowOf('Beta').querySelector('.oe-drop-line')).toBeNull()
      expect(rowOf('end-srv-c').hasAttribute('data-drop')).toBe(false)
      await fire(tree, 'drop', transfer)
      expect(service.getSnapshot().itemOrder?.[folderBId]).toEqual([keyA, keyB, keyC])

      // Every server is in a folder and the last folder ends the tree. Below its last row a server goes last in that folder,
      // its line at the folder's indent; the row of background kept below the tree takes it out of its folder, its line full width.
      expect(rows().nodes.slice(0, rows().count).map(node => node?.label)).toEqual(['Alpha', 'Beta', 'end-srv-a', 'end-srv-b', 'end-srv-c'])
      const gutter = () => tree.querySelector<HTMLElement>('.explorer-drop-gutter')
      expect(gutter()).not.toBeNull()
      transfer = dataTransfer()
      box(rowOf('end-srv-c'), 200, 44)
      await fire(rowOf('end-srv-a'), 'dragstart', transfer)
      await fire(rowOf('end-srv-c'), 'dragover', transfer, 238)
      expect(rowOf('end-srv-c').getAttribute('data-drop')).toBe('after')
      expect(rowOf('end-srv-c').querySelector<HTMLElement>('.oe-drop-line')!.style.insetInlineStart).toBe('16px')
      await fire(gutter()!, 'dragover', transfer, 310)
      expect(rowOf('end-srv-c').getAttribute('data-drop')).toBe('after')
      expect(rowOf('end-srv-c').querySelector<HTMLElement>('.oe-drop-line')!.style.insetInlineStart).toBe('')
      await fire(tree, 'drop', transfer)
      expect(service.folderIdOf(keyA)).toBeUndefined()
      expect(rows().nodes.slice(0, rows().count).map(node => node?.label)).toEqual(['Alpha', 'Beta', 'end-srv-b', 'end-srv-c', 'end-srv-a'])
      // An ungrouped server ends the tree now: the lower half of its last row drops last among them, so no row is kept.
      expect(gutter()).toBeNull()
      transfer = dataTransfer()
      box(rowOf('end-srv-a'), 200, 44)
      await fire(rowOf('end-srv-b'), 'dragstart', transfer)
      await fire(rowOf('end-srv-a'), 'dragover', transfer, 238)
      expect(rowOf('end-srv-a').getAttribute('data-drop')).toBe('after')
      expect(rowOf('end-srv-a').querySelector<HTMLElement>('.oe-drop-line')!.style.insetInlineStart).toBe('')
      await fire(tree, 'drop', transfer)
      expect(service.folderIdOf(keyB)).toBeUndefined()
      expect(rows().nodes.slice(0, rows().count).map(node => node?.label)).toEqual(['Alpha', 'Beta', 'end-srv-c', 'end-srv-a', 'end-srv-b'])

      // A folder over a collapsed or empty folder's header drops above it over the upper half and below it over the lower half.
      expect(rows().nodes.find(node => node?.label === 'Alpha')!.children ?? []).toEqual([])
      transfer = dataTransfer()
      box(rowOf('Alpha'), 0, 22)
      await fire(rowOf('Beta'), 'dragstart', transfer)
      await fire(rowOf('Alpha'), 'dragover', transfer, 5)
      expect(rowOf('Alpha').getAttribute('data-drop')).toBe('before')
      await fire(tree, 'drop', transfer)
      expect(service.getSnapshot().folders.map(folder => folder.id)).toEqual([folderBId, folderAId])
      const beta = rows().nodes.find(node => node?.label === 'Beta')!
      await act(async () => { workbench.explorer.collapse(beta.id) })
      expect(rows().nodes.slice(0, rows().count).map(node => node?.label)).toEqual(['Beta', 'Alpha', 'end-srv-a', 'end-srv-b'])
      transfer = dataTransfer()
      box(rowOf('Beta'), 0, 22)
      await fire(rowOf('Alpha'), 'dragstart', transfer)
      await fire(rowOf('Beta'), 'dragover', transfer, 5)
      expect(rowOf('Beta').getAttribute('data-drop')).toBe('before')
      await fire(tree, 'drop', transfer)
      expect(service.getSnapshot().folders.map(folder => folder.id)).toEqual([folderAId, folderBId])
      transfer = dataTransfer()
      box(rowOf('Beta'), 22, 22)
      await fire(rowOf('Alpha'), 'dragstart', transfer)
      await fire(rowOf('Beta'), 'dragover', transfer, 40)
      expect(rowOf('Beta').getAttribute('data-drop')).toBe('after')
      await fire(tree, 'drop', transfer)
      expect(service.getSnapshot().folders.map(folder => folder.id)).toEqual([folderBId, folderAId])

      // A server dropped on a collapsed folder opens it and is selected there, so it is seen to have moved.
      expect(rows().nodes.slice(0, rows().count).map(node => node?.label)).toEqual(['Beta', 'Alpha', 'end-srv-a', 'end-srv-b'])
      transfer = dataTransfer()
      box(rowOf('Beta'), 0, 22)
      await fire(rowOf('end-srv-a'), 'dragstart', transfer)
      await fire(rowOf('Beta'), 'dragover', transfer, 11)
      expect(rowOf('Beta').getAttribute('data-drop')).toBe('into')
      await fire(tree, 'drop', transfer)
      expect(rows().nodes.slice(0, rows().count).map(node => node?.label)).toEqual(['Beta', 'end-srv-c', 'end-srv-a', 'Alpha', 'end-srv-b'])
      expect(workbench.explorer.node(workbench.explorer.getSnapshot().selected!)?.label).toBe('end-srv-a')

      // Servers picked with Ctrl stay picked when one is dropped into a folder.
      const idOf = (label: string) => rows().nodes.find(node => node?.label === label)!.id
      const picked = [idOf('end-srv-a'), idOf('end-srv-c')]
      await act(async () => { for (const server of picked) workbench.explorer.toggleMultiSelect(server) })
      expect(workbench.explorer.getSnapshot().multiSelected).toEqual(picked)
      transfer = dataTransfer()
      box(rowOf('Alpha'), 100, 22)
      await fire(rowOf('end-srv-a'), 'dragstart', transfer)
      await fire(rowOf('Alpha'), 'dragover', transfer, 111)
      await fire(tree, 'drop', transfer)
      expect(service.folderIdOf(keyA)).toBe(folderAId)
      expect(workbench.explorer.node(workbench.explorer.getSnapshot().selected!)?.label).toBe('end-srv-a')
      expect(workbench.explorer.getSnapshot().multiSelected).toEqual(picked)

      // One the folder does not take stays where it is, and so does the selection.
      await act(async () => { workbench.explorer.select(rows().nodes.find(node => node?.label === 'end-srv-c')!.id) })
      const assign = vi.spyOn(service, 'assignConnection').mockReturnValue(false)
      transfer = dataTransfer()
      box(rowOf('Beta'), 0, 22)
      await fire(rowOf('end-srv-b'), 'dragstart', transfer)
      await fire(rowOf('Beta'), 'dragover', transfer, 11)
      await fire(tree, 'drop', transfer)
      expect(assign).toHaveBeenCalledOnce()
      assign.mockRestore()
      expect(workbench.explorer.node(workbench.explorer.getSnapshot().selected!)?.label).toBe('end-srv-c')
    } finally {
      act(() => root.unmount())
      host.remove()
      workbench.dispose()
    }
  })
})

describe('Connect rail drop targets', () => {
  // happy-dom lays nothing out, so the drops above cannot see a margin no handler covers: the stylesheet is checked instead.
  const rules = stylesheetRules().filter(rule => rule.at.length === 0)
  /** The winning value of `property` (or its `margin` shorthand) among the rules whose selector is one of `selectors`. */
  const winner = (selectors: readonly string[], property: string) => {
    let best: { value: string; rank: [number, number, number] } | undefined
    for (const rule of rules) {
      for (const part of selectorParts(rule.selector)) {
        if (!selectors.includes(part.replace(/\s+/g, ' '))) continue
        for (const declaration of rule.declarations) {
          if (declaration.property !== property && declaration.property !== property.split('-')[0]) continue
          const rank = specificity(part)
          if (!best || compare(rank, best.rank) >= 0) best = { value: declaration.value, rank }
        }
      }
    }
    return best?.value
  }
  it('leave no margin under a folder\'s last row, where a connection drops last in it', () => {
    // A margin is outside the folder's box: a drop there reached no folder and was refused.
    const folder = ['.connection-sources details', '.connect-folder-section', 'details.connect-folder-section', '.connection-sources details.connect-folder-section', '.connection-sources .connect-folder-section']
    expect(winner(folder, 'margin-bottom')).toBe('0')
    expect(winner(folder, 'padding-bottom')).toMatch(/(^|\s)[1-9]\d*px$/)
  })
  it('keep the first ungrouped list\'s top margin inside the ungrouped drop target', () => {
    // Without a new formatting context the margin collapses through the target into a gap that drops nothing.
    expect(winner(['.connect-ungrouped-drop'], 'display')).toBe('flow-root')
  })
})
