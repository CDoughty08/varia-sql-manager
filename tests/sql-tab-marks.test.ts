// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { DockviewGroupPanel } from 'dockview-react'
import { expect, it, vi } from 'vitest'
import { GestureService } from '../src/renderer/src/core/gestures'
import { SnapshotStore } from '../src/renderer/src/core/store'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { createSqlTabAdapter } from '../src/renderer/src/editor-groups/EditorArea'
import type { SqlEditorHost } from '../src/renderer/src/editor-groups/SqlEditorHost'
import TabShelves from '../src/renderer/src/editor-groups/TabShelves'
import { CostPromptService } from '../src/renderer/src/services/bigquery-cost-prompt'
import { ConnectionTargetService } from '../src/renderer/src/services/connection-targets'
import { TargetService } from '../src/renderer/src/services/targets'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'

class RunStore extends SnapshotStore<Record<string, unknown>> {
  set(value: Record<string, unknown>): void { this.publish(value) }
}

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('keeps a query tab\'s environment, run, prompt and language in the list of tabs out of view', async () => {
  const fx = workbenchFixture({ platform: 'win32' }), { documents, connections, queries } = fx
  fx.api.push(readyBackend())
  const targets = new TargetService(documents, queries, connections, fx.files, new ConnectionTargetService()), costPrompts = new CostPromptService(), runs = new RunStore({})
  connections.add(connectionInfo('prod'), { ...connectionOptions, environment: 'Production' })
  const first = documents.newQuery('SELECT 0', 'first.sql', null, 'master')
  const production = documents.newQuery('SELECT 1', 'orders.sql', 'prod', 'master')
  const waiting = documents.restore('events.sql', 'SELECT 1', 'sql', 'lf', undefined, 'bigquery')
  const multi = documents.openMultiQuery({ mode: 'cross', name: 'reconcile.sql', targets: [
    { targetId: 't1', connectionId: 'prod', provider: 'sqlserver', database: 'master', lastServer: 'prod', enabled: true },
    { targetId: 't2', provider: 'bigquery', database: '', lastServer: 'analytics', enabled: true }
  ] })
  const plain = documents.newQuery('SELECT 2', 'plain.sql', null, 'master')
  const order = [first, production, waiting, multi, plain]

  // A strip one tab wide: every query but the active one is out of view.
  const element = document.createElement('div'), header = document.createElement('div'), list = document.createElement('div')
  header.className = 'dv-tabs-and-actions-container'
  element.append(header); header.append(list); document.body.append(element)
  Object.defineProperty(list, 'clientWidth', { value: 196 })
  Object.defineProperty(element, 'clientHeight', { value: 600 })
  const panels = order.map(tab => {
    const node = document.createElement('div'), content = document.createElement('div')
    node.className = 'dv-tab'; content.dataset.tabId = tab.id
    node.append(content); list.append(node)
    return { id: tab.id }
  })
  const group = { id: 'g1', element, header: { element: header }, model: { tabsListElement: list }, panels, activePanel: panels[0], relayout: vi.fn(), api: { onDidActivePanelChange: () => ({ dispose: () => {} }) } } as unknown as DockviewGroupPanel
  const workbench = {
    ...fx, queries: runs, targets, costPrompts, tabRename: new SnapshotStore({ id: '' }), gestures: new GestureService('win32'), keybindings: {},
    theme: { subscribe: () => () => {}, getSnapshot: () => 0, accent: () => undefined }
  } as unknown as Workbench
  const adapter = createSqlTabAdapter(workbench, {} as SqlEditorHost)
  const host = document.createElement('div'), root = createRoot(host)
  document.body.append(host)
  try {
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(TabShelves, { group, adapter }) })) })
    const row = (name: string) => host.querySelector<HTMLElement>(`.tab-strip-more button[aria-label="${name}"]`)!
    const marks = (name: string) => ({
      about: row(name).getAttribute('aria-description'), dialect: row(name).dataset.dialect, icon: row(name).querySelector<HTMLElement>('.tab-icon')?.dataset.icon,
      environment: row(name).querySelector('.environment-tag')?.textContent, running: !!row(name).querySelector('.tab-running'), waiting: !!row(name).querySelector('.tab-prompt-waiting')
    })
    expect(row('first.sql')).toBeNull()
    expect(marks('orders.sql')).toEqual({ about: expect.stringContaining('Production environment'), dialect: 'tsql', icon: 'query-tsql', environment: 'PROD', running: false, waiting: false })
    expect(marks('events.sql')).toMatchObject({ dialect: 'bigquery', icon: 'query-bigquery', environment: undefined, running: false })
    expect(marks('reconcile.sql')).toMatchObject({ about: expect.stringContaining('1 Production: Production environment'), dialect: 'cross', icon: 'query-cross-engine', environment: 'PROD' })
    expect(marks('plain.sql')).toMatchObject({ dialect: 'tsql', environment: undefined, running: false, waiting: false })

    // They change with the query while it stays out of view.
    const running = { queryId: 'run-1', connectionId: 'prod', startedAt: 1 }
    act(() => { runs.set({ [production.id]: { running }, [waiting.id]: { running } }) })
    expect(marks('orders.sql')).toMatchObject({ about: expect.stringContaining('Executing'), running: true, waiting: false })
    act(() => { void costPrompts.ask({ prompt: { kind: 'threshold', bytes: 2 ** 34 }, connection: 'c', thresholdBytes: 2 ** 33, prices: true, tabId: waiting.id }) })
    expect(marks('events.sql')).toMatchObject({ about: expect.stringContaining('Waiting for cost confirmation'), running: true, waiting: true })
    expect(marks('orders.sql').waiting).toBe(false)
    expect(marks('plain.sql').running).toBe(false)
  } finally {
    act(() => { root.unmount() })
    costPrompts.dispose()
    fx.dispose()
    document.body.replaceChildren()
  }
})
