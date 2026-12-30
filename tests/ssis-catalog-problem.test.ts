// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisError } from '../src/shared/ssis/schema'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import CatalogProperties from '../src/renderer/src/ssis/CatalogProperties'
import { catalogPropertiesMessages, type CatalogPropertiesState } from '../src/renderer/src/ssis/CatalogPropertiesService'
import CreateCatalogDialog from '../src/renderer/src/ssis/CreateCatalogDialog'
import { createCatalogMessages } from '../src/renderer/src/ssis/CreateCatalogService'
import SsisProperties from '../src/renderer/src/ssis/SsisProperties'
import { settle } from './fixtures/settle'
import { expectStopped } from './fixtures/stopped'
import { stylesheetRules } from './fixtures/css-rules'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(run => run())
  document.body.innerHTML = ''
})
const settled = () => act(async () => { await settle() })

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
  const openCatalog = (fixture: ReturnType<typeof connected>) => fixture.ssisCatalogProperties.open({ id: 5, connectionId: 'c1', ref: { type: 'object', object: { kind: 'ssisCatalog', name: 'SSISDB' } }, kind: 'ssisCatalog', label: 'SSISDB', lost: false })
  const failed = async (error: SsisError) => {
    const fixture = connected()
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { error, elapsedMs: 1 } })
    const documentId = openCatalog(fixture)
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

  it('offers nothing where there is no catalog, as Operations does', async () => {
    const { problem } = await failed({ code: 'CATALOG_MISSING', message: 'This server has no SSIS Catalog.', retryable: false })
    expect(problem.querySelector('.empty-state-title')?.textContent).toBe('No SSIS Catalog')
    expect(problem.querySelector('button')).toBeNull()
  })

  it('keeps Copy details for a failure it cannot name, in the same place', async () => {
    const { container, problem } = await failed({ code: 'SQL_ERROR', message: 'The read failed.', retryable: true })
    expect(problem.querySelector('.inline-error [role="alert"]')?.textContent).toBe('The read failed.')
    expect([...problem.querySelectorAll('button')].map(button => button.textContent)).toEqual(['Refresh', 'Copy details'])
    expect(container.querySelectorAll('.inline-error')).toHaveLength(1)
  })

  it('says each thing once when the server went before the catalog was read', async () => {
    const fixture = connected()
    fixture.api.describeSsis.mockReturnValue(new Promise(() => {}))
    const service = fixture.ssisCatalogProperties, documentId = openCatalog(fixture), container = mount(fixture, createElement(CatalogProperties, { documentId }))
    act(() => { fixture.connections.remove('c1') })
    const problem = () => container.querySelector('.ssis-catalog-problem')!, banner = () => container.querySelector('.document-banner')?.textContent ?? ''
    const gone = `${service.get(documentId)!.serverLabel} is not connected. Connect to it again to change these properties.`
    // The read's own failure takes the middle of the page, so the connection is told above it.
    expect(problem().querySelector('[role="alert"]')?.textContent).toBe(catalogPropertiesMessages.readLost)
    expect(banner()).toBe(gone)
    // With no failure to name, the connection is the reason, and the only one; with neither, the page still says something.
    const patch = (change: Partial<CatalogPropertiesState>) => act(() => { (service as unknown as { patch(id: string, change: Partial<CatalogPropertiesState>): void }).patch(documentId, change) })
    for (const [change, reason] of [[{ error: undefined }, gone], [{ disconnected: false }, 'The catalog could not be read.']] as const) {
      patch(change)
      expect(problem().querySelector('[role="status"]')?.textContent).toBe(reason)
      expect(banner()).toBe('')
      expect([...problem().querySelectorAll('button')].map(item => item.textContent)).not.toContain('Refresh')
    }
  })

  it('reports a stopped read as a state, not as an alarm', async () => {
    const { problem } = await failed({ code: 'CANCELLED', message: 'The read was stopped.', retryable: true })
    expect(problem.querySelector('[role="status"]')?.textContent).toBe('The read was stopped.')
    expectStopped(problem.innerHTML, 'The read was stopped.')
  })

  it('uses the same centered CatalogProblem when an SSIS Properties page fails its initial load, and keeps the banner when a prior model is shown', async () => {
    const fixture = connected()
    const message = 'The package Daily.dtsx no longer exists in the SSIS Catalog.'
    fixture.api.describeSsis.mockResolvedValueOnce({ ok: true, value: { error: { code: 'NOT_FOUND', message, retryable: false }, elapsedMs: 1 } })
    const documentId = fixture.ssisProperties.open({ id: 7, connectionId: 'c1', ref: { type: 'object', object: { kind: 'ssisPackage', ssisFolder: 'Finance', ssisProject: 'Loads', name: 'Daily.dtsx' } }, kind: 'ssisPackage', label: 'Daily.dtsx', lost: false })
    const container = mount(fixture, createElement(SsisProperties, { documentId }))
    await settled()
    expect(container.querySelector('.document-banner')).toBeNull()
    const problem = container.querySelector('.ssis-catalog-problem')!
    expect(problem).not.toBeNull()
    expect(problem.textContent).toContain(message)
    expect([...problem.querySelectorAll('button')].map(btn => btn.textContent)).toEqual(['Close', 'Copy details'])

    // Disconnected initial load renders a neutral centered status (plug icon, no error icon or Copy details).
    const offFixture = connected()
    offFixture.api.describeSsis.mockReturnValue(new Promise(() => {}))
    const offId = offFixture.ssisProperties.open({ id: 8, connectionId: 'c1', ref: { type: 'object', object: { kind: 'ssisPackage', ssisFolder: 'Finance', ssisProject: 'Loads', name: 'Daily.dtsx' } }, kind: 'ssisPackage', label: 'Daily.dtsx', lost: false })
    const offContainer = mount(offFixture, createElement(SsisProperties, { documentId: offId }))
    act(() => { offFixture.connections.remove('c1') })
    const offProblem = offContainer.querySelector('.ssis-catalog-problem')!
    expect(offProblem.querySelector('.inline-error')?.hasAttribute('data-state')).toBe(true)
    expect(offProblem.querySelector('[data-icon="plug"]')).not.toBeNull()
    expect(offProblem.querySelector('[data-icon="error"]')).toBeNull()
    expect([...offProblem.querySelectorAll('button')].map(btn => btn.textContent)).toEqual(['Close'])
  })
})

describe('Create Catalog refusing a password', () => {
  const openDialog = async (clrEnabled: boolean) => {
    const fixture = connected()
    fixture.api.catalogSetupSsis.mockResolvedValue({ ok: true, value: { setup: { catalog: 'SSISDB', clrEnabled, startupDefault: false, backupFile: 'b.bak', dataFile: 'd.mdf', logFile: 'l.ldf' }, elapsedMs: 1 } })
    fixture.ssisCatalog.open({ id: 4, connectionId: 'c1', ref: { type: 'folder', owner: { kind: 'server' }, folder: 'integrationServicesCatalogs' }, kind: 'folder', folder: 'integrationServicesCatalogs', label: 'Integration Services Catalogs', lost: false })
    mount(fixture, createElement(CreateCatalogDialog))
    await settled()
    return fixture
  }

  it('marks and focuses the field it is about, says why in the footer, and takes it back once the field changes', async () => {
    const fixture = await openDialog(true)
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
    // Typing in the field it marks takes this one back too.
    type(retype, 'one more')
    expect(alert()).toBeNull()
    expect(invalid()).toEqual([null, null])
    expect(vi.mocked(fixture.api.executeSsis)).not.toHaveBeenCalled()
  })

  it('aligns each file label with the first line of its path', async () => {
    await openDialog(true)
    const selector = '.create-catalog-files'
    expect([...document.querySelectorAll(`${selector} dt + dd`)].map(path => path.textContent)).toEqual(['b.bak', 'd.mdf', 'l.ldf'])
    expect(stylesheetRules().find(rule => rule.selector === selector)?.declarations).toContainEqual({ property: 'align-items', value: 'baseline' })
  })

  // So a refusal is only ever about a password: there is no OK to refuse until CLR integration is agreed to.
  it('offers OK and the password fields only once Enable CLR integration is ticked', async () => {
    await openDialog(false)
    const dialog = document.querySelector<HTMLFormElement>('.create-catalog-dialog')!, clr = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    const ok = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!, fields = document.getElementById('create-catalog-password')!.closest('fieldset')!
    expect([clr.checked, clr.disabled, ok.disabled, fields.disabled]).toEqual([false, false, true, true])
    act(() => { dialog.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    expect(document.querySelector('.dialog-footer [role="alert"]')).toBeNull()
    act(() => { clr.click() })
    expect([clr.checked, ok.disabled, fields.disabled]).toEqual([true, false, false])
  })
})
