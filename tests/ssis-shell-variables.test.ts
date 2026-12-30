// @vitest-environment happy-dom
// SSIS Studio's shell around a dock that only lays its Variables pane out: what a request to show a variable reaches.
import { act, createElement, forwardRef, useImperativeHandle, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { SsisPackageVariablesSnapshot, SsisPackageVariableView } from '../src/shared/ssis-studio/expressions'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import SsisStudioShell from '../src/renderer/src/ssis-studio/Shell'
import { emptySsisWorkspace } from '../src/renderer/src/ssis-studio/services/types'
import { settle } from './fixtures/settle'
import { workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const reveal = vi.hoisted(() => vi.fn())
vi.mock('../src/renderer/src/dock/DockShell', () => ({
  default: forwardRef(function Dock({ panes }: { readonly panes: Readonly<Record<string, ReactNode>> }, ref) {
    useImperativeHandle(ref, () => ({ reveal, getApi: () => undefined, close: () => {}, forceClose: () => {} }))
    return panes.variables
  })
}))
vi.mock('../src/renderer/src/ssis-studio/SsisStudioModals', () => ({ default: () => null }))

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).reverse().forEach(run => run()); vi.restoreAllMocks() })

it('shows the variable that a request to open the Variables pane names', async () => {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  const variable = (name: string) => ({
    id: name, name, namespace: 'User', scopeId: 'Package', scopeName: 'Nightly', scopeKind: 'package', dataType: 8, ssisType: 'DT_WSTR(4000)', value: '', hasValue: true, sensitive: false, readOnly: false,
    raiseChangedEvent: false, evaluateAsExpression: false, expression: '', evaluatedPreview: '', evaluationError: null
  }) as unknown as SsisPackageVariableView
  const snapshot = { packageId: 'pkg-1', packageName: 'Nightly', scopes: [{ id: 'Package', name: 'Nightly', kind: 'package' }], variables: [variable('Region'), variable('BatchDate')], systemVariables: [] } as unknown as SsisPackageVariablesSnapshot
  vi.spyOn(fixture.ssisStudio, 'getPackageVariables').mockResolvedValue(snapshot)
  fixture.ssisPanes.set({ ...fixture.ssisPanes.getSnapshot(), variables: true }, { variables: 'grid' } as never)
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: { ...fixture, platform: 'win32' } as unknown as Workbench, children: createElement(SsisStudioShell, { active: true }) })); await settle() })
  // The pane drops a package that no open workspace holds.
  const workspace = { ...emptySsisWorkspace(), kind: 'standalone', solutionId: 'file-1', name: 'Nightly', standalonePackage: { id: 'pkg-1', name: 'Nightly' } }
  act(() => (fixture.ssisStudio as unknown as { patch(update: object): void }).patch({ workspace, workspaces: [workspace], activeSolutionId: 'file-1' }))
  const ask = (name?: string) => act(async () => { fixture.ssisStudio.requestOpenPackageVariables(undefined, 'pkg-1', 'Nightly', name); await settle() })
  await ask('User::BatchDate')
  expect(reveal).toHaveBeenLastCalledWith('variables', { focus: true })
  await vi.waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('Variable Name BatchDate'))
  await ask('User::Region')
  await vi.waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('Variable Name Region'))
})
