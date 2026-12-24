// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import SsisColumnLineagePane from '../src/renderer/src/ssis-studio/properties/SsisColumnLineagePane'
import SsisPropertiesPane from '../src/renderer/src/ssis-studio/properties/SsisPropertiesPane'
import { SsisPropertiesStore } from '../src/renderer/src/ssis-studio/properties/properties-store'
import { emptySsisWorkspace, initialSsisStudioSnapshot } from '../src/renderer/src/ssis-studio/services/types'
import { panePackagePlace } from '../src/renderer/src/ssis-studio/properties/pane-package'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const documents = [{ id: 'pkg:sales', packageId: 'sales' }, { id: 'pkg:demo', packageId: 'demo' }, { id: 'script:sales', packageId: 'sales' }, { id: 'overview' }]
const main = (active: string, ids = ['overview', 'pkg:demo']) => ({ id: 'g1', documents: ids, active })
const place = (groups: Parameters<typeof panePackagePlace>[2]['groups'], ownWindow = false, activeGroup = '') => panePackagePlace('sales', documents, { groups, activeGroup }, ownWindow)

it('says where the package a pane describes is', () => {
  expect(place([main('pkg:sales', ['pkg:sales', 'pkg:demo'])])).toBe('front')
  // One of its scripts in front is still that package.
  expect(place([main('script:sales', ['script:sales'])])).toBe('front')
  expect(place([main('pkg:demo', ['pkg:sales', 'pkg:demo'])])).toBe('behind')
  const popout = { id: 'g2', documents: ['pkg:sales'], active: 'pkg:sales', windowId: 'w1', activeInWindow: true }
  // The popout has the focus, but the panes stand beside the main window's documents.
  expect(place([main('pkg:demo'), popout], false, 'g2')).toBe('otherWindow')
  expect(place([main('overview'), popout])).toBe('otherWindow')
  expect(place([main('pkg:sales', ['pkg:sales'])], true)).toBe('behind')
  expect(place([main('pkg:demo'), { ...main('pkg:sales', ['pkg:sales']), id: 'g3' }], false, 'g3')).toBe('front')
  expect(place([])).toBe('behind')
})

it('names that package in both panes, and in Properties only when it is not in front', () => {
  const store = <T,>(value: T) => ({ subscribe: () => () => {}, getSnapshot: () => value })
  const properties = new SsisPropertiesStore()
  properties.select({ kind: 'package', projectId: 'p', packageId: 'sales', packageName: 'LoadSales' } as never)
  const workspace = { ...emptySsisWorkspace, solutionId: 's', name: 'Contoso', kind: 'sln', projects: [{ id: 'p', name: 'Etl', packages: [{ id: 'sales', name: 'LoadSales.dtsx' }], connectionManagers: [], scripts: [] }] }
  const binding = { ownerKey: 'k', packageId: 'sales', components: [], tracesByLineageId: {}, diagnostics: [], activeLineageId: null, selectedComponentId: null, onSelectLineage: vi.fn(), onFocusComponent: vi.fn() }
  const render = (groups: unknown[]) => {
    const host = document.createElement('div')
    const root = createRoot(host)
    const workbench = {
      ssisStudio: { ...store({ ...initialSsisStudioSnapshot(), workspace, workspaces: [workspace] }), setActivePanel: vi.fn(), activeProjectId: () => 'p', getPackageProperties: () => new Promise(() => {}) },
      ssisDocuments: { ...store({ documents, activeId: '', busy: false }), properties, columnLineage: store({ binding }) },
      ssisEditorGroups: store({ groups, activeGroup: 'g1' }), ssisPanes: { ...store({}), location: () => 'grid' }, panes: { location: () => 'grid' },
      menuTargets: { register: () => {} }, menus: { menuFor: store(null), register: () => ({ dispose: () => {} }) }, notifications: { notify: vi.fn() }
    }
    act(() => { root.render(createElement(WorkbenchProvider, { workbench: workbench as never, children: [createElement(SsisColumnLineagePane, { key: 'l' }), createElement(SsisPropertiesPane, { key: 'p', onRequestClose: vi.fn() })] })) })
    const text = ['.ssis-lineage-package', '.ssis-properties-pane .pane-header'].map(selector => host.querySelector(selector)?.textContent)
    act(() => { root.unmount() })
    return text
  }
  expect(render([main('pkg:sales', ['pkg:sales'])])).toEqual(['LoadSales.dtsx', 'Properties'])
  expect(render([main('pkg:demo'), { id: 'g2', documents: ['pkg:sales'], active: 'pkg:sales', windowId: 'w1' }])).toEqual(['LoadSales.dtsx, in another window', 'PropertiesLoadSales.dtsx, in another window'])
})
