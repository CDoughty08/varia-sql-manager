// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisError } from '../src/shared/ssis/schema'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import CatalogProperties from '../src/renderer/src/ssis/CatalogProperties'
import CreateCatalogDialog from '../src/renderer/src/ssis/CreateCatalogDialog'
import { createCatalogMessages } from '../src/renderer/src/ssis/CreateCatalogService'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(run => run())
  document.body.innerHTML = ''
})
const settled = () => act(async () => { for (let turn = 0; turn < 6; turn++) await new Promise(resolve => setTimeout(resolve, 0)) })

function connected() {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.connect(connectionInfo('c1'))
  return fixture
}
function mount(fixture: ReturnType<typeof connected>, view: ReturnType<typeof createElement>): HTMLElement {
  const container = document.body.appendChild(document.createElement('div')), root = createRoot(container)
  act(() => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: view })) })
  cleanups.push(() => act(() => { root.unmount() }))
  return container
}

describe('Catalog Properties that cannot be read', () => {
  const failed = async (error: SsisError) => {
    const fixture = connected()
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { error, elapsedMs: 1 } })
    const documentId = fixture.ssisCatalogProperties.open({ id: 5, connectionId: 'c1', ref: { type: 'object', object: { kind: 'ssisCatalog', name: 'SSISDB' } }, kind: 'ssisCatalog', label: 'SSISDB', lost: false })
    const container = mount(fixture, createElement(CatalogProperties, { documentId }))
    await settled()
    return { fixture, container, problem: container.querySelector('.ssis-catalog-problem')! }
  }

  it('says why once, in the middle of the page, with one Refresh there', async () => {
    const { fixture, container, problem } = await failed({ code: 'PERMISSION_DENIED', message: 'This login cannot read the SSIS Catalog.', retryable: false })
    expect(problem.querySelector('.empty-state-title')?.textContent).toBe('No access to the SSIS Catalog')
    expect(problem.querySelector('[role="alert"]')?.textContent).toBe('This login cannot read the SSIS Catalog.')
    expect(container.textContent!.split('This login cannot read the SSIS Catalog.')).toHaveLength(2)
    expect(container.querySelector('.document-banner')?.textContent ?? '').toBe('')
    expect([...problem.querySelectorAll('button')].map(button => button.textContent)).toEqual(['Refresh'])
    act(() => { problem.querySelector('button')!.click() })
    await settled()
    expect(fixture.api.describeSsis).toHaveBeenCalledTimes(2)
  })

  it('keeps Copy details for a failure it cannot name, in the same place', async () => {
    const { container, problem } = await failed({ code: 'SQL_ERROR', message: 'The read failed.', retryable: true })
    expect(problem.querySelector('.inline-error [role="alert"]')?.textContent).toBe('The read failed.')
    expect([...problem.querySelectorAll('button')].map(button => button.textContent)).toEqual(['Refresh', 'Copy details'])
    expect(container.querySelectorAll('.inline-error')).toHaveLength(1)
  })
})

describe('Create Catalog refusing a password', () => {
  it('marks and focuses the field it is about, says why in the footer, and takes it back once the field changes', async () => {
    const fixture = connected()
    fixture.api.catalogSetupSsis.mockResolvedValue({ ok: true, value: { setup: { catalog: 'SSISDB', clrEnabled: true, startupDefault: false, backupFile: 'b.bak', dataFile: 'd.mdf', logFile: 'l.ldf' }, elapsedMs: 1 } })
    fixture.ssisCatalog.open({ id: 4, connectionId: 'c1', ref: { type: 'folder', owner: { kind: 'server' }, folder: 'integrationServicesCatalogs' }, kind: 'folder', folder: 'integrationServicesCatalogs', label: 'Integration Services Catalogs', lost: false })
    mount(fixture, createElement(CreateCatalogDialog))
    await settled()
    const field = (id: string) => document.getElementById(id) as HTMLInputElement
    const password = field('create-catalog-password'), retype = field('create-catalog-retype'), ok = document.querySelector<HTMLButtonElement>('.create-catalog-dialog button[type="submit"]')!
    const type = (input: HTMLInputElement, value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const press = () => act(() => { ok.focus(); ok.click() })
    const alert = () => document.querySelector('.dialog-footer [role="alert"]')
    const invalid = () => [password, retype].map(input => input.getAttribute('aria-invalid'))

    press()
    expect(alert()?.textContent).toBe(createCatalogMessages.empty)
    expect(invalid()).toEqual(['true', null])
    expect(document.activeElement).toBe(password)

    type(password, 'one')
    expect(alert()).toBeNull()
    expect(invalid()).toEqual([null, null])
    type(retype, 'two')
    // Said twice, it goes back to the field twice.
    for (let turn = 0; turn < 2; turn++) {
      press()
      expect(alert()?.textContent).toBe(createCatalogMessages.mismatch)
      expect(alert()?.id).toBe(retype.getAttribute('aria-describedby'))
      expect(invalid()).toEqual([null, 'true'])
      expect(document.activeElement).toBe(retype)
    }
    expect(vi.mocked(fixture.api.executeSsis)).not.toHaveBeenCalled()
  })
})
