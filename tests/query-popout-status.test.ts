// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { EditorAreaController, QueryPopoutRecord } from '../src/renderer/src/editor-groups/EditorArea'
import QueryPopoutWindow from '../src/renderer/src/editor-groups/QueryPopoutWindow'
import { KeptLength } from '../src/renderer/src/popouts/kept-length'
import { EditorStatusService } from '../src/renderer/src/services/editor-status'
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
