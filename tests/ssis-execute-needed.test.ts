// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import type { SsisPackageExecuteModel, SsisParameter } from '../src/shared/ssis/schema'
import { parameterOverrideKey } from '../src/shared/ssis/execute-script'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import SsisExecutePackageView from '../src/renderer/src/ssis/SsisExecutePackage'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(run => run())
  document.body.innerHTML = ''
})
const settled = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 0)) }
const parameter = (name: string, fields: Partial<SsisParameter> = {}): SsisParameter => ({ name, dataType: 'String', required: false, sensitive: false, valueType: 'V', valueSet: false, ...fields })
const model: SsisPackageExecuteModel = {
  view: 'packageExecute', id: 1, folder: 'Finance', project: 'Warehouse', name: 'LoadSales.dtsx', entryPoint: true, auth: 'integrated', cloud: false,
  scaleOutSupported: false, scaleOutWorkers: 0, defaultLoggingLevel: 1,
  projectParameters: [parameter('CM.Archive.ServerName', { valueSet: true, value: 'sql01' }), parameter('CM.Warehouse.Password', { sensitive: true, required: true })],
  packageParameters: [parameter('BatchSize', { valueSet: true, value: '10' }), parameter('ApiKey', { required: true })],
  references: [], environmentVariables: [], customizedLoggingLevels: [], truncated: false
}

async function open() {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model, elapsedMs: 1 } })
  fixture.connect(connectionInfo('c1'))
  const documentId = fixture.ssisExecute.open({ connectionId: 'c1', folder: model.folder, project: model.project, package: model.name })
  await settled()
  const container = document.body.appendChild(document.createElement('div')), root = createRoot(container)
  act(() => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(SsisExecutePackageView, { documentId }) })) })
  cleanups.push(() => act(() => { root.unmount() }))
  const chip = () => container.querySelector<HTMLButtonElement>('.ssis-exec-needed-chip')
  const choose = (name: string) => {
    act(() => { chip()!.click() })
    act(() => { [...document.querySelectorAll<HTMLButtonElement>('.ssis-exec-needed button')].find(item => item.title === name)!.click() })
  }
  return { fixture, documentId, container, chip, choose }
}

describe('Execute Package missing values', () => {
  it('lists each missing value in the header, and goes to its field through a filter, a tab and a connection manager', async () => {
    const { fixture, documentId, container, chip, choose } = await open()
    expect(chip()!.textContent).toBe('2 required')
    // The rows are marked for what they miss, not as Restore Database's unusable rows, which it dims.
    expect([...container.querySelectorAll('.ssis-exec-table tbody tr[data-missing] label')].map(item => item.textContent)).toEqual(['ApiKey'])
    expect(container.querySelector('[data-problem]')).toBeNull()
    // The chosen tab's label keeps the bold width whichever tab is chosen.
    expect([...container.querySelectorAll('.ssis-exec-tabs .ssis-view-label')].map(item => [item.textContent, item.getAttribute('data-label')]))
      .toEqual(['Parameters', 'Connection Managers', 'Advanced'].map(label => [label, label]))
    expect(container.querySelector('.ssis-notice')).toBeNull()
    act(() => { chip()!.click() })
    expect([...document.querySelectorAll<HTMLButtonElement>('.ssis-exec-needed button')].map(item => item.title)).toEqual(['ApiKey', 'CM.Warehouse.Password'])
    act(() => { chip()!.click() })

    // A filter that hides the row goes, and only then does the field take focus.
    const filter = container.querySelector<HTMLInputElement>('.ssis-exec-panel input')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(filter, 'Batch')
      filter.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(document.getElementById(`${documentId}-param-30-ApiKey`)).toBeNull()
    choose('ApiKey')
    expect(document.activeElement?.id).toBe(`${documentId}-param-30-ApiKey`)
    expect(document.querySelector('.ssis-exec-needed')).toBeNull()

    choose('CM.Warehouse.Password')
    expect(fixture.ssisExecute.get(documentId)!.activeTab).toBe('connections')
    expect(document.activeElement?.id).toBe(`${documentId}-cm-20-CM.Warehouse.Password`)

    // The last value takes the chip away and leaves the field where it is, focused.
    act(() => {
      fixture.ssisExecute.setOverride(documentId, parameterOverrideKey(30, 'ApiKey'), 'key')
      fixture.ssisExecute.setOverride(documentId, parameterOverrideKey(20, 'CM.Warehouse.Password'), 'secret')
    })
    expect(chip()).toBeNull()
    expect(document.activeElement?.id).toBe(`${documentId}-cm-20-CM.Warehouse.Password`)
  })
})
