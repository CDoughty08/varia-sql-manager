// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { EditorAreaController, QueryPopoutRecord } from '../src/renderer/src/editor-groups/EditorArea'
import QueryPopoutWindow from '../src/renderer/src/editor-groups/QueryPopoutWindow'
import ExplorerTree from '../src/renderer/src/explorer/ExplorerTree'
import { GestureService } from '../src/renderer/src/core/gestures'
import { KeptLength } from '../src/renderer/src/popouts/kept-length'
import { EditorStatusService } from '../src/renderer/src/services/editor-status'
import { mainWindowDocument } from '../src/renderer/src/services/editor-groups'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

vi.mock('../src/renderer/src/editor-groups/EditorArea', () => ({ EditorAreaPane: () => null }))
vi.mock('../src/renderer/src/EditorStatus', () => ({ default: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).reverse().forEach(cleanup => cleanup()) })

it('shows a query window\'s connection as the main window does: a dot and the server while connected, the state in words otherwise', async () => {
  const f = workbenchFixture()
  cleanups.push(f.dispose)
  f.api.push(readyBackend())
  f.connect(connectionInfo('c1'))
  const tab = f.documents.create('Popout.sql', 'SELECT 1', 'master', 'c1')
  f.editorGroups.update({ activeGroup: 'g', groups: [{ id: 'g', windowId: 'w', activeInWindow: true, documents: [tab.id], active: tab.id }] })
  const theme = { getSnapshot: () => 0, subscribe: () => () => {}, accent: () => undefined }
  const record: QueryPopoutRecord = { id: 'w', name: 'w', window, root: document.body, status: new EditorStatusService(), bounds: { x: 0, y: 0, width: 800, height: 600 }, keptSize: { width: new KeptLength(800, 800, 16, 80), height: new KeptLength(600, 600, 16, 80) }, title: () => {}, dispose: () => {} }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  await act(async () => {
    root.render(createElement(WorkbenchProvider, {
      workbench: { ...f, theme } as unknown as Workbench,
      children: createElement(QueryPopoutWindow, { record, controller: {} as EditorAreaController })
    }))
  })
  const status = () => host.querySelector<HTMLElement>('footer .query-status')!

  expect(host.querySelector('footer .backend-status.compact .status-dot.online')).not.toBeNull()
  expect(host.querySelector('footer .backend-status')!.nextElementSibling).toBe(status())
  expect(status().dataset.compact).toBe('true')
  expect(status().querySelector('.query-status-state')!.classList.contains('visually-hidden')).toBe(true)
  expect(status().querySelector('.query-status-server')!.textContent).toContain('c1.example')

  // The bar takes the running color only once a query has run long enough to see it.
  const query = vi.spyOn(f.queries, 'getSnapshot'), bar = () => host.querySelector<HTMLElement>('footer')!.dataset.state
  const showRun = async (startedAt: number) => {
    query.mockReturnValue({ [tab.id]: { running: { queryId: 'run', connectionId: 'c1', startedAt } } })
    await act(async () => { f.documents.rename(tab.id, `Popout ${startedAt}.sql`) })
  }
  await showRun(Date.now() + 60_000)
  expect(bar()).toBe('ready')
  await showRun(1)
  expect(bar()).toBe('executing')
  query.mockRestore()

  await act(async () => { f.connections.markLostBefore(Number.MAX_SAFE_INTEGER) })
  expect(host.querySelector('footer .backend-status')).toBeNull()
  expect(status().dataset.compact).toBeUndefined()
  expect(status().querySelector('.query-status-state')!.classList.contains('visually-hidden')).toBe(false)
})

it('marks the main window query\'s server as active in Object Explorer while a popped-out query on another server is active (UI-290)', async () => {
  const f = workbenchFixture()
  cleanups.push(f.dispose)
  f.api.push(readyBackend())
  f.connect({ ...connectionInfo('c-local'), server: 'localhost' })
  f.connect({ ...connectionInfo('c-b'), server: 'server-b' })
  const popoutTab = f.documents.create('Local.sql', 'SELECT 1', 'master', 'c-local')
  const mainTab = f.documents.create('ServerB.sql', 'SELECT 2', 'master', 'c-b')
  // Activate the popped-out query on localhost while server-b remains shown in the main window.
  f.documents.activate(popoutTab.id)
  f.editorGroups.update({
    activeGroup: 'g-popout',
    groups: [
      { id: 'g-main', activeInWindow: true, documents: [mainTab.id], active: mainTab.id },
      { id: 'g-popout', windowId: 'w-popout', activeInWindow: true, documents: [popoutTab.id], active: popoutTab.id }
    ]
  })

  const shownId = mainWindowDocument(f.editorGroups.getSnapshot(), f.documents.getSnapshot().activeId)
  expect(shownId).toBe(mainTab.id)
  const shownConnectionId = f.documents.get(shownId)?.connectionId
  expect(shownConnectionId).toBe('c-b')

  const host = document.createElement('div')
  document.body.append(host)
  const prevHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 400 })
  const root = createRoot(host)
  cleanups.push(() => {
    act(() => root.unmount())
    host.remove()
    if (prevHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', prevHeight)
    else delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight
  })
  const statusSnap = { servers: new Map(), revision: 0 }
  const noopStore = { getSnapshot: () => statusSnap, subscribe: () => () => {} }
  const emptyObj = {}
  const theme = { getSnapshot: () => 0, subscribe: () => () => {}, accent: () => undefined }
  const workbench = {
    ...f,
    theme,
    gestures: new GestureService('win32'),
    explorerStatus: noopStore,
    agentTree: noopStore,
    ssisExplorer: { ...noopStore, serverRunningCount: () => 0 },
    peek: { armed: { getSnapshot: () => false, subscribe: () => () => {} }, pointer: () => {} },
    serverDrop: { getSnapshot: () => emptyObj, subscribe: () => () => {} }
  } as unknown as Workbench
  await act(async () => {
    root.render(createElement(WorkbenchProvider, {
      workbench,
      children: createElement(ExplorerTree, { activeConnectionId: shownConnectionId, activeQueryId: shownId })
    }))
  })
  const rows = [...host.querySelectorAll<HTMLElement>('[role="treeitem"]')]
  const serverBRow = rows.find(row => row.textContent?.includes('server-b'))
  const localRow = rows.find(row => row.textContent?.includes('localhost'))
  expect(serverBRow).toBeDefined()
  expect(localRow).toBeDefined()
  expect(serverBRow!.querySelector('.oe-active')).not.toBeNull()
  expect(localRow!.querySelector('.oe-active')).toBeNull()

  // App.tsx derives ExplorerPane's active query and connection from useMainWindowDocument(), matching AppStatusBar.
  const appSource = readFileSync('src/renderer/src/App.tsx', 'utf8')
  expect(appSource).toMatch(/const mainShownId = useMainWindowDocument\(\)[\s\S]*?tab\.id === mainShownId && !tab\.multiMode\)\?\.connectionId/)
})
