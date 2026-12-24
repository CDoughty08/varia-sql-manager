// @vitest-environment happy-dom
// The filter boxes of SSIS Studio; the two Toolboxes, which also share what a filter matches, are in ssis-extensions.test.ts.
import { act, createElement, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import ColumnLineagePanel, { type ColumnLineagePanelProps } from '../src/renderer/src/ssis-studio/canvas/ColumnLineagePanel'
import ConnectionManagersTab, { type ConnectionManagersTabProps } from '../src/renderer/src/ssis-studio/ConnectionManagersTab'
import SolutionExplorerPane, { type SolutionExplorerProps } from '../src/renderer/src/ssis-studio/explorer/SolutionExplorerPane'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

const idle = (value: unknown = {}) => ({ getSnapshot: () => value, subscribe: () => () => {}, location: () => 'grid' })
const workbench = { menuTargets: { register: vi.fn() }, menus: { menuFor: idle(null) }, panes: idle(), ssisPanes: idle(), ssisStudio: idle({ sharedScripts: [], blueprints: [], folderToggleRequest: null, librariesLoading: [] }) }
const project = { id: 'p', name: 'Etl', packages: [], connectionManagers: [], externalScripts: [], variaLayouts: [], state: 'loaded' }
const connection = { id: 'c', projectId: 'p', projectName: 'Etl', scope: 'project', dtsId: '{c}', name: 'Warehouse', creationName: 'OLEDB', kind: 'oledb', connectionString: '', parsedFields: {}, propertyExpressions: [] }

function Explorer() {
  const [filter, setFilter] = useState('')
  return createElement(SolutionExplorerPane, {
    workspace: { kind: 'solution', solutionId: 's', name: 'Etl.sln', displayLocation: 'Etl.sln', trusted: true, hostState: { supported: false }, projects: [project] },
    recent: [], vault: { available: true, entries: [] }, filter, selectedNodeKey: null, busy: false, onFilterChange: setFilter
  } as unknown as SolutionExplorerProps)
}

it.each<[string, string, () => ReactNode]>([
  ['Connection Managers', 'Filter connection managers', () => createElement(ConnectionManagersTab, { project, connections: [connection], testResults: {}, testingIds: new Set(), trusted: true, loading: false } as unknown as ConnectionManagersTabProps)],
  ['Column Lineage', 'Search pipeline columns', () => createElement(ColumnLineagePanel, { taskKey: 't', components: [], tracesByLineageId: {}, diagnostics: [], activeLineageId: null, selectedComponentId: null } as unknown as ColumnLineagePanelProps)],
  ['Solution Explorer', 'Filter solution items', () => createElement(Explorer)]
])('clearing the filter of %s keeps the keyboard in its box', (_surface, label, view) => {
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  act(() => root.render(createElement(WorkbenchProvider, { workbench: workbench as never, children: view() })))
  const input = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'ware')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const clear = host.querySelector<HTMLButtonElement>('.ssis-search-clear')!
  act(() => { clear.focus(); clear.click() })
  expect(input.value).toBe('')
  expect(clear.isConnected).toBe(false)
  expect(document.activeElement).toBe(input)
})
