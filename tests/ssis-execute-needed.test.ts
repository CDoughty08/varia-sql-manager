// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisPackageExecuteModel, SsisParameter } from '../src/shared/ssis/schema'
import { parameterOverrideKey } from '../src/shared/ssis/execute-script'
import type { SsisExecutePreset } from '../src/shared/ssis/presets'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import SsisExecutePackageView from '../src/renderer/src/ssis/SsisExecutePackage'
import { settle } from './fixtures/settle'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(run => run())
  document.body.innerHTML = ''
})
const parameter = (name: string, fields: Partial<SsisParameter> = {}): SsisParameter => ({ name, dataType: 'String', required: false, sensitive: false, valueType: 'V', valueSet: false, ...fields })
const model: SsisPackageExecuteModel = {
  view: 'packageExecute', id: 1, folder: 'Finance', project: 'Warehouse', name: 'LoadSales.dtsx', entryPoint: true, auth: 'integrated', cloud: false,
  scaleOutSupported: false, scaleOutWorkers: 0, defaultLoggingLevel: 1,
  projectParameters: [parameter('CM.Archive.ServerName', { valueSet: true, value: 'sql01' }), parameter('CM.Warehouse.Password', { sensitive: true, required: true })],
  packageParameters: [parameter('BatchSize', { valueSet: true, value: '10' }), parameter('ApiKey', { required: true })],
  references: [], environmentVariables: [], customizedLoggingLevels: [], truncated: false
}

/** Loads a saved preset that leaves out these sensitive parameters' values. */
async function loadPreset(fixture: ReturnType<typeof workbenchFixture>, documentId: string, sensitiveOverrides: readonly string[], propertyOverrides: SsisExecutePreset['propertyOverrides'] = []) {
  const preset: SsisExecutePreset = {
    id: '6f0c2f0e-7f0a-4b55-9d0e-1c2d3e4f5a6b', name: 'Nightly', folder: model.folder, project: model.project, package: model.name, updatedAt: '2026-10-21T14:05:06.000Z', useEnvironment: false, use32bit: false,
    runInScaleOut: false, useAnyWorker: true, retryCount: 0, openLiveMonitor: true, loggingLevel: 1, dumpOnError: false, dumpOnEvent: false, overrides: {}, sensitiveOverrides, strippedSecretOverrides: [], propertyOverrides
  }
  fixture.api.listSsisExecutePresets.mockResolvedValue({ ok: true, value: [preset] })
  await fixture.ssisExecute.loadPresets(documentId)
  fixture.ssisExecute.applyPreset(documentId, preset.id)
}

async function open(secrets: readonly string[] = [], shown = model) {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model: shown, elapsedMs: 1 } })
  fixture.connect(connectionInfo('c1'))
  const documentId = fixture.ssisExecute.open({ connectionId: 'c1', folder: model.folder, project: model.project, package: model.name })
  await settle()
  if (secrets.length) await loadPreset(fixture, documentId, secrets)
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

/** The rows marked for what they miss, and those marked as Restore Database's unusable rows, which it dims. */
const marked = (container: HTMLElement) => ({ missing: container.querySelectorAll('.ssis-exec-table tr[data-missing]').length, dimmed: container.querySelectorAll('[data-problem]').length })

describe('Execute Package missing values', () => {
  it('lists each missing value in the header, and goes to its field through a filter, a tab and a connection manager', async () => {
    const { fixture, documentId, container, chip, choose } = await open()
    expect(chip()!.textContent).toBe('2 required')
    expect([...container.querySelectorAll('.ssis-exec-table tbody tr[data-missing] label')].map(item => item.textContent)).toEqual(['ApiKey'])
    expect(marked(container)).toEqual({ missing: 1, dimmed: 0 })
    // The chosen tab's label keeps the bold width whichever tab is chosen.
    expect([...container.querySelectorAll('.ssis-exec-tabs .tab-label')].map(item => [item.textContent, item.getAttribute('data-label')]))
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
    expect(marked(container)).toEqual({ missing: 1, dimmed: 0 })

    // The last value takes the chip away and leaves the field where it is, focused.
    act(() => {
      fixture.ssisExecute.setOverride(documentId, parameterOverrideKey(30, 'ApiKey'), 'key')
      fixture.ssisExecute.setOverride(documentId, parameterOverrideKey(20, 'CM.Warehouse.Password'), 'secret')
    })
    expect(chip()).toBeNull()
    expect(document.activeElement?.id).toBe(`${documentId}-cm-20-CM.Warehouse.Password`)
  })

  it('marks a value its parameter cannot take, says why in the row and the header, and holds Execute until it fits', async () => {
    const { fixture, documentId, chip, choose } = await open([], { ...model, packageParameters: [parameter('RetentionDays', { dataType: 'Int32', valueSet: true, value: '30' }), parameter('AsOfDate', { dataType: 'DateTime' }), parameter('FullLoad', { dataType: 'Boolean' })], projectParameters: [parameter('CM.Archive.Timeout', { dataType: 'Int32' })] })
    const service = fixture.ssisExecute, set = (type: 20 | 30, name: string, value?: string) => act(() => { service.setOverride(documentId, parameterOverrideKey(type, name), value) })
    const field = () => document.getElementById(`${documentId}-param-30-RetentionDays`)!, source = () => field().closest('tr')!.querySelector('[data-column="source"]')!
    expect([chip(), service.canExecute(documentId), field().getAttribute('aria-invalid'), source().textContent]).toEqual([null, true, null, 'Configured'])
    set(30, 'RetentionDays', 'abc')
    // The row has room for a few words; the tooltip and a screen reader have the whole rule.
    const whole = 'Enter a whole number from -2,147,483,648 to 2,147,483,647.'
    const shown = (cell: Element) => cell.querySelector('[aria-hidden="true"]')?.textContent, rule = (control: Element) => document.getElementById(control.getAttribute('aria-errormessage')!)
    expect([chip()!.textContent, service.canExecute(documentId), field().getAttribute('aria-invalid'), shown(source()), (source() as HTMLElement).title]).toEqual(['1 value to correct', false, 'true', 'Enter a whole number', whole])
    expect([rule(field())?.textContent, source().contains(rule(field()))]).toEqual([whole, true])
    // A list of True and False too, for text a preset kept from another type; -1 is True.
    const list = document.getElementById(`${documentId}-param-30-FullLoad`) as HTMLSelectElement
    set(30, 'FullLoad', 'yes')
    expect([list.value, list.getAttribute('aria-invalid'), list.title, rule(list)?.textContent]).toEqual(['', 'true', 'Enter True or False.', 'Enter True or False.'])
    set(30, 'FullLoad', '-1')
    expect([list.value, list.getAttribute('aria-invalid'), list.title]).toEqual(['True', null, ''])
    set(30, 'AsOfDate', 'next week')
    set(20, 'CM.Archive.Timeout', '')
    act(() => { chip()!.click() })
    expect([...document.querySelectorAll('.ssis-exec-needed button')].map(item => item.textContent)).toEqual(['RetentionDaysInvalid', 'AsOfDateInvalid', 'CM.Archive.TimeoutInvalid'])
    act(() => { chip()!.click() })
    choose('CM.Archive.Timeout')
    expect(document.activeElement?.id).toBe(`${documentId}-cm-20-CM.Archive.Timeout`)
    set(20, 'CM.Archive.Timeout', '15')
    set(30, 'AsOfDate', '2026-10-21')
    expect(service.canExecute(documentId)).toBe(false)
    set(30, 'RetentionDays')
    expect([chip(), service.canExecute(documentId)]).toEqual([null, true])
  })

  it('keeps keyboard focus in the form when a refresh or a lost connection takes the chip, and takes it from nothing else', async () => {
    const { fixture, documentId, container, chip } = await open()
    const page = container.querySelector<HTMLElement>('.ssis-exec-body')!
    /** Reads the package again: what has focus while the header says so, and once the chip is back. */
    const refresh = async () => {
      let finish!: () => void
      fixture.api.describeSsis.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ ok: true, value: { model, elapsedMs: 1 } }) }))
      act(() => { fixture.ssisExecute.refresh(documentId) })
      expect(chip()).toBeNull()
      const during = document.activeElement
      await act(async () => { finish(); await settle() })
      expect(chip()).not.toBeNull()
      return [during, document.activeElement]
    }
    chip()!.focus()
    expect(await refresh()).toEqual([page, page])
    act(() => { chip()!.click() })
    document.querySelector<HTMLElement>('.ssis-exec-needed button')!.focus()
    expect(await refresh()).toEqual([page, page])
    expect(document.querySelector('.ssis-exec-needed')).toBeNull()
    const field = document.getElementById(`${documentId}-param-30-ApiKey`)!
    field.focus()
    expect(await refresh()).toEqual([field, field])
    // The connection goes.
    chip()!.focus()
    act(() => { fixture.connections.remove('c1') })
    expect(fixture.ssisExecute.get(documentId)!.disconnected).toBe(true)
    expect(document.activeElement).toBe(page)
  })

  it('leaves focus with the package that had it when two side by side lose their server or one scrolls', async () => {
    const two = async () => {
      const fixture = workbenchFixture()
      cleanups.push(() => fixture.dispose())
      fixture.api.push(readyBackend())
      fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model, elapsedMs: 1 } })
      fixture.connect(connectionInfo('c1'))
      const ids = [model.name, 'LoadStock.dtsx'].map(name => fixture.ssisExecute.open({ connectionId: 'c1', folder: model.folder, project: model.project, package: name }))
      await settle()
      const container = document.body.appendChild(document.createElement('div')), root = createRoot(container)
      act(() => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: ids.map(documentId => createElement(SsisExecutePackageView, { key: documentId, documentId })) })) })
      cleanups.push(() => act(() => { root.unmount() }))
      return { fixture, pages: [...container.querySelectorAll<HTMLElement>('.ssis-exec-body')], chips: [...container.querySelectorAll<HTMLButtonElement>('.ssis-exec-needed-chip')] }
    }
    const listItem = () => document.querySelector<HTMLElement>('.ssis-exec-needed button')!
    for (const index of [0, 1]) for (const inList of [false, true]) {
      const { fixture, pages, chips } = await two()
      expect(chips).toHaveLength(2)
      if (inList) act(() => { chips[index].click() })
      ;(inList ? listItem() : chips[index]).focus()
      const focused: EventTarget[] = [], note = (event: Event) => { focused.push(event.target!) }
      document.addEventListener('focusin', note)
      act(() => { fixture.connections.remove('c1') })
      document.removeEventListener('focusin', note)
      expect(document.querySelector('.ssis-exec-needed-chip')).toBeNull()
      expect(document.activeElement).toBe(pages[index])
      // The other page never has it, even in passing: focus would make its tab the active one.
      expect(focused).toEqual([pages[index]])
    }

    // The first page's Presets go out of view while the second one's list has focus.
    const { pages, chips } = await two()
    const trigger = pages[0].querySelector<HTMLButtonElement>('.ssis-exec-presets-trigger')!
    pages[0].getBoundingClientRect = () => new DOMRect(0, 100, 800, 300)
    trigger.getBoundingClientRect = () => new DOMRect(40, 60, 200, 26)
    await act(async () => { trigger.click() })
    act(() => { chips[1].click() })
    const item = listItem()
    item.focus()
    act(() => { pages[0].dispatchEvent(new Event('scroll')) })
    expect(document.querySelector('.ssis-exec-presets-popover')).toBeNull()
    expect(document.activeElement).toBe(item)
  })

  it('tells a screen reader how many values are missing, and shows a cut source or preset name whole in its tooltip', async () => {
    const { fixture, documentId, container } = await open()
    const status = () => container.querySelector('.ssis-exec-state [role="status"]')?.textContent
    expect(status()).toBe('2 required')
    const sources = () => [...container.querySelectorAll<HTMLElement>('.ssis-exec-table td[data-column="source"]')]
    const whole = () => { expect(sources().length).toBeGreaterThan(0); for (const cell of sources()) expect(cell.title).toBe(cell.textContent) }
    whole()
    act(() => { fixture.ssisExecute.setOverride(documentId, parameterOverrideKey(30, 'ApiKey'), 'key') })
    expect(status()).toBe('1 required')
    act(() => { fixture.ssisExecute.setActiveTab(documentId, 'connections') })
    whole()
    const presets = container.querySelector<HTMLElement>('.ssis-exec-presets-trigger')!
    expect(presets.title).toBe('')
    await act(async () => { await loadPreset(fixture, documentId, []) })
    expect(presets.title).toBe('Presets: Nightly')
  })

  it('leaves the list open under an Enter still held from opening it, instead of choosing its first value', async () => {
    const { chip } = await open()
    act(() => { chip()!.click() })
    const first = document.querySelector<HTMLButtonElement>('.ssis-exec-needed button')!
    const takesEnter = (repeat: boolean) => first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true }))
    expect([takesEnter(true), takesEnter(false)]).toEqual([false, true])
  })

  it('keeps an option\'s popover at its button while the page scrolls, and closes it once the button has left the page', async () => {
    const { container, chip } = await open()
    const page = container.querySelector<HTMLElement>('.ssis-exec-body')!, trigger = container.querySelector<HTMLButtonElement>('.ssis-exec-presets-trigger')!
    const popover = () => document.querySelector<HTMLElement>('.ssis-exec-presets-popover')
    page.getBoundingClientRect = () => new DOMRect(0, 100, 800, 300)
    let top = 120
    trigger.getBoundingClientRect = () => new DOMRect(40, top, 200, 26)
    const scrollTo = (next: number) => { top = next; act(() => { page.dispatchEvent(new Event('scroll')) }) }
    await act(async () => { trigger.click() })
    expect(popover()!.style.top).toBe('150px')
    act(() => { popover()!.querySelector('input')!.focus() })
    scrollTo(90)
    expect(popover()!.style.top).toBe('120px')
    scrollTo(60)
    expect(popover()).toBeNull()
    expect(document.activeElement).toBe(trigger)
    // The header's own list is not in the page, so it stays.
    act(() => { chip()!.click() })
    scrollTo(120)
    expect(document.querySelector('.ssis-exec-needed')).not.toBeNull()
  })

  it('goes to a preset\'s property override on the Advanced tab, and does not come back open once it has gone', async () => {
    const { fixture, documentId, container, chip, choose } = await open()
    const path = '\\Package.Properties[Password]'
    await act(async () => { await loadPreset(fixture, documentId, [], [{ path: '\\Package.Properties[Name]', value: 'Load', sensitive: false }, { path, value: '', sensitive: true }]) })
    choose(path)
    expect(fixture.ssisExecute.get(documentId)!.activeTab).toBe('advanced')
    const row = [...container.querySelectorAll('.ssis-exec-table tbody tr')].at(-1)!
    expect(row.querySelector<HTMLInputElement>('[aria-label="Property path"]')!.value).toBe(path)
    expect(document.activeElement).toBe(row.querySelector('[aria-label="Override value"]'))
    expect(marked(container)).toEqual({ missing: 1, dimmed: 0 })

    act(() => { chip()!.click() })
    expect(document.querySelector('.ssis-exec-needed')).not.toBeNull()
    const keys = [parameterOverrideKey(30, 'ApiKey'), parameterOverrideKey(20, 'CM.Warehouse.Password')], fill = (value: string | undefined) => act(() => { keys.forEach(key => fixture.ssisExecute.setOverride(documentId, key, value)) })
    act(() => { fixture.ssisExecute.updatePropertyOverride(documentId, fixture.ssisExecute.get(documentId)!.draft.propertyOverrides[1].id, { value: 'secret' }) })
    fill('typed')
    expect(chip()).toBeNull()
    fill(undefined)
    expect(chip()).not.toBeNull()
    expect(document.querySelector('.ssis-exec-needed')).toBeNull()
  })

  it('offers Reset overrides from the start, once there is something to reset', async () => {
    const { fixture, documentId, container } = await open()
    const reset = () => [...container.querySelectorAll('button')].find(item => item.textContent === 'Reset overrides')!
    expect(reset().disabled).toBe(true)
    act(() => { fixture.ssisExecute.setOverride(documentId, parameterOverrideKey(30, 'BatchSize'), '20') })
    expect(reset().disabled).toBe(false)
    act(() => { reset().click() })
    expect(fixture.ssisExecute.get(documentId)!.draft.overrides).toEqual({})
    expect(reset().disabled).toBe(true)
  })

  it('hands focus to the next Remove or Add override, without a held Enter pressing it', async () => {
    const { fixture, documentId, container } = await open()
    act(() => { fixture.ssisExecute.setActiveTab(documentId, 'advanced') })
    const add = [...container.querySelectorAll('button')].find(item => item.textContent === 'Add override')!
    for (let count = 0; count < 3; count++) act(() => { add.click() })
    const [first, middle, last] = [...container.querySelectorAll('button')].filter(button => button.textContent === 'Remove')
    for (const [button, next] of [[middle, last], [last, add], [first, add]]) {
      act(() => { button.focus(); button.click() })
      expect(document.activeElement).toBe(next)
      expect(next.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }))).toBe(false)
    }
  })

  it('goes to the row Add override adds, which a full table would show only once scrolled', async () => {
    const { fixture, documentId, container } = await open()
    act(() => { fixture.ssisExecute.setActiveTab(documentId, 'advanced') })
    const scrolled: Element[] = []
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { scrolled.push(this) })
    cleanups.push(() => scroll.mockRestore())
    for (let count = 1; count <= 3; count++) {
      act(() => { [...container.querySelectorAll('button')].find(item => item.textContent === 'Add override')!.click() })
      const rows = [...container.querySelectorAll('.ssis-exec-table tbody tr')]
      expect(rows).toHaveLength(count)
      expect(scrolled.at(-1)).toBe(rows.at(-1))
      expect(document.activeElement).toBe(rows.at(-1)!.querySelector('[aria-label="Property path"]'))
    }
    // Rows that a preset brings, or that go, leave focus where it is.
    await act(async () => { await loadPreset(fixture, documentId, [], [{ path: '\\Package.Properties[Name]', value: 'Load', sensitive: false }]) })
    expect(scrolled).toHaveLength(3)
  })

  it('counts every value it lists, whether a loaded preset left it out or the package requires it', async () => {
    const { fixture, documentId, chip } = await open([parameterOverrideKey(20, 'CM.Warehouse.Password')])
    const kinds = () => { act(() => { chip()!.click() }); const list = [...document.querySelectorAll('.ssis-exec-needed-kind')].map(item => item.textContent), note = document.querySelector('.state-chip-popover .ssis-properties-note')!.textContent!; act(() => { chip()!.click() }); return { list, note } }
    expect(chip()!.textContent).toBe('2 values needed')
    expect(kinds().list).toEqual(['Required', 'Secret'])
    expect(kinds().note).toMatch(/preset leaves out secrets.*required parameters/)
    act(() => { fixture.ssisExecute.setOverride(documentId, parameterOverrideKey(30, 'ApiKey'), 'key') })
    expect(chip()!.textContent).toBe('1 preset secret needed')
    expect(kinds().note).not.toContain('required')
    act(() => { fixture.ssisExecute.setOverride(documentId, parameterOverrideKey(30, 'ApiKey'), undefined) })
    act(() => { fixture.ssisExecute.setOverride(documentId, parameterOverrideKey(20, 'CM.Warehouse.Password'), 'secret') })
    expect(chip()!.textContent).toBe('1 required')
  })

  it('keeps a preset secret\'s badge once its value is typed or skipped, so its row never loses a line', async () => {
    const key = parameterOverrideKey(20, 'CM.Warehouse.Password')
    const { fixture, documentId, container } = await open([key])
    act(() => { fixture.ssisExecute.setActiveTab(documentId, 'connections') })
    act(() => { [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(item => item.textContent!.includes('Warehouse'))!.click() })
    const badges = () => [...container.querySelectorAll<HTMLElement>('.ssis-exec-table .ssis-exec-badge')].map(item => [item.textContent, item.dataset.tone])
    expect(badges()).toEqual([['Sensitive', undefined], ['Preset secret', 'critical']])
    act(() => { fixture.ssisExecute.setOverride(documentId, key, 's') })
    expect(badges()).toEqual([['Sensitive', undefined], ['Preset secret', undefined]])
    await act(async () => { await loadPreset(fixture, documentId, [key]) })
    act(() => { [...container.querySelectorAll<HTMLButtonElement>('.ssis-exec-table button')].find(item => item.textContent === 'Use default')!.click() })
    expect(badges()).toEqual([['Sensitive', undefined], ['Preset secret', undefined]])

    // Deleting the preset takes the mark of an answered secret with it. One still asked for keeps it, also as it is typed.
    fixture.api.deleteSsisExecutePreset.mockResolvedValue({ ok: true, value: { deleted: true } })
    const remove = () => act(async () => { await fixture.ssisExecute.deletePreset(documentId, fixture.ssisExecute.get(documentId)!.activePresetId!) })
    await remove()
    expect(badges()).toEqual([['Sensitive', undefined]])
    await act(async () => { await loadPreset(fixture, documentId, [key]) })
    await remove()
    expect(badges()).toEqual([['Sensitive', undefined], ['Preset secret', 'critical']])
    act(() => { fixture.ssisExecute.setOverride(documentId, key, 's') })
    expect(badges()).toEqual([['Sensitive', undefined], ['Preset secret', undefined]])
  })

  it('drops the preset\'s marks with its values when another start is prepared', async () => {
    const key = parameterOverrideKey(30, 'ApiKey')
    const { fixture, documentId, container } = await open([key])
    const marks = () => [...container.querySelectorAll('.ssis-exec-table .ssis-exec-badge')].filter(item => item.textContent === 'Preset secret').length
    act(() => { [key, parameterOverrideKey(20, 'CM.Warehouse.Password')].forEach(item => fixture.ssisExecute.setOverride(documentId, item, 's')) })
    expect(marks()).toBe(1)
    fixture.api.executeSsis.mockResolvedValueOnce({ ok: true, value: {
      startDisposition: 'unknown', startSettled: true, executionId: 42, elapsedMs: 1, steps: [{ title: 'Create', status: 'done' }, { title: 'Start', status: 'cancelled' }],
      error: { code: 'CANCELLED', message: 'Start cancelled.', retryable: false }
    } })
    await act(async () => { await fixture.ssisExecute.execute(documentId) })
    await act(async () => { fixture.ssisExecute.prepareAnother(documentId, fixture.ssisExecute.get(documentId)!.unconfirmed!.requestId); await settle() })
    expect(container.querySelector('.ssis-exec-table')).not.toBeNull()
    expect(marks()).toBe(0)
  })

  it('never says Ready while an Advanced option (customized logging level or dump event code) disables Execute, and jumps to its field', async () => {
    const readyModel: SsisPackageExecuteModel = {
      ...model,
      projectParameters: [parameter('CM.Archive.ServerName', { valueSet: true, value: 'sql01' })],
      packageParameters: [parameter('BatchSize', { valueSet: true, value: '10' })]
    }
    const { fixture, documentId, container, chip, choose } = await open([], readyModel)
    const pill = () => container.querySelector('.document-heading .status-pill')?.textContent
    expect([pill(), fixture.ssisExecute.canExecute(documentId)]).toEqual(['Ready', true])

    // Invalid dump event code on Advanced disables Execute and replaces Ready with a warning chip that jumps to the field.
    act(() => { fixture.ssisExecute.updateDraft(documentId, { dumpOnEvent: true, dumpEventCode: 'zz' }) })
    expect([pill(), chip()?.textContent, fixture.ssisExecute.canExecute(documentId)]).toEqual(['1 value to correct', '1 value to correct', false])
    choose('Event code')
    expect(fixture.ssisExecute.get(documentId)!.activeTab).toBe('advanced')
    expect(document.activeElement?.id).toBe(`${documentId}-dump-code`)

    act(() => { fixture.ssisExecute.updateDraft(documentId, { dumpEventCode: '0xC0010001' }) })
    expect([pill(), chip(), fixture.ssisExecute.canExecute(documentId)]).toEqual(['Ready', null, true])

    // Customized logging level (100) with empty name disables Execute and replaces Ready with a warning chip that jumps to the field.
    act(() => {
      fixture.ssisExecute.setActiveTab(documentId, 'parameters')
      fixture.ssisExecute.updateDraft(documentId, { loggingLevel: 100, customizedLoggingLevel: '' })
    })
    expect([pill(), chip()?.textContent, fixture.ssisExecute.canExecute(documentId)]).toEqual(['1 required', '1 required', false])
    choose('Customized level')
    expect(fixture.ssisExecute.get(documentId)!.activeTab).toBe('advanced')
    expect(document.activeElement?.id).toBe(`${documentId}-custom-logging`)

    act(() => { fixture.ssisExecute.updateDraft(documentId, { customizedLoggingLevel: 'DiagLevel' }) })
    expect([pill(), chip(), fixture.ssisExecute.canExecute(documentId)]).toEqual(['Ready', null, true])
  })

  it('keeps Ready while a file dialog holds Execute for a moment, and names a start of the same package that is still pending', async () => {
    const { fixture, documentId, container } = await open([], { ...model, projectParameters: [], packageParameters: [] })
    const pill = () => container.querySelector('.document-heading .status-pill')?.textContent, service = fixture.ssisExecute
    // The page does not follow the window's file dialogs: a render during one must not leave its header without a state.
    const documents = fixture.documents.getSnapshot(), busy = vi.spyOn(fixture.documents, 'getSnapshot').mockReturnValue({ ...documents, busy: true })
    act(() => { service.updateDraft(documentId, { use32bit: true }) })
    expect([service.canExecute(documentId), pill()]).toEqual([false, 'Ready'])
    busy.mockRestore()
    expect([service.canExecute(documentId), pill()]).toEqual([true, 'Ready'])

    const other = vi.spyOn(service, 'hasOtherStart').mockReturnValue(true)
    act(() => { service.updateDraft(documentId, { use32bit: false }) })
    expect(pill()).toBe('Previous start pending')
    other.mockRestore()
  })

  it('shows stars only for a sensitive parameter that actually has a value, never for an unset one', async () => {
    const sensitiveModel: SsisPackageExecuteModel = {
      ...model,
      projectParameters: [
        parameter('CM.Warehouse.Password', { sensitive: true, required: true, valueSet: false }),
        parameter('CM.Archive.Token', { sensitive: true, required: false, valueSet: true })
      ],
      packageParameters: [
        parameter('UnsetRequiredSecret', { sensitive: true, required: true, valueSet: false }),
        parameter('UnsetOptionalSecret', { sensitive: true, required: false, valueSet: false }),
        parameter('SetSecret', { sensitive: true, required: false, valueSet: true })
      ]
    }
    const { fixture, documentId, container } = await open([], sensitiveModel)
    const input = (id: string) => document.getElementById(id) as HTMLInputElement
    expect(input(`${documentId}-param-30-UnsetRequiredSecret`).placeholder).toBe('Required value')
    expect(input(`${documentId}-param-30-UnsetOptionalSecret`).placeholder).toBe('')
    expect(input(`${documentId}-param-30-SetSecret`).placeholder).toBe('********')

    act(() => { fixture.ssisExecute.setActiveTab(documentId, 'connections') })
    const managers = [...container.querySelectorAll<HTMLButtonElement>('.ssis-exec-cm-item')]
    const warehouse = managers.find(item => item.textContent!.includes('Warehouse'))!
    const archive = managers.find(item => item.textContent!.includes('Archive'))!
    act(() => { warehouse.click() })
    expect(input(`${documentId}-cm-20-CM.Warehouse.Password`).placeholder).toBe('Required value')
    act(() => { archive.click() })
    expect(input(`${documentId}-cm-20-CM.Archive.Token`).placeholder).toBe('********')
  })

  it('moves focus and selection with arrow keys, Home and End on Execute Package tabs and the connection manager list', async () => {
    const { fixture, documentId, container } = await open()
    const tabs = [...container.querySelectorAll<HTMLButtonElement>('.ssis-exec-tabs [role="tab"]')]
    expect(tabs.map(tab => tab.tabIndex)).toEqual([0, -1, -1])

    const press = (target: HTMLElement, key: string) => act(() => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    })
    tabs[0]!.focus()
    press(tabs[0]!, 'ArrowRight')
    expect([fixture.ssisExecute.get(documentId)!.activeTab, document.activeElement]).toEqual(['connections', tabs[1]])
    expect(tabs.map(tab => tab.tabIndex)).toEqual([-1, 0, -1])
    press(tabs[1]!, 'End')
    expect([fixture.ssisExecute.get(documentId)!.activeTab, document.activeElement]).toEqual(['advanced', tabs[2]])
    press(tabs[2]!, 'ArrowLeft')
    expect([fixture.ssisExecute.get(documentId)!.activeTab, document.activeElement]).toEqual(['connections', tabs[1]])
    press(tabs[1]!, 'Home')
    expect([fixture.ssisExecute.get(documentId)!.activeTab, document.activeElement]).toEqual(['parameters', tabs[0]])

    // Connection manager listbox: roving tabIndex and Up/Down/Home/End.
    act(() => { fixture.ssisExecute.setActiveTab(documentId, 'connections') })
    const managers = () => [...container.querySelectorAll<HTMLButtonElement>('.ssis-exec-cm-list [role="option"]')]
    expect(managers().map(item => [item.getAttribute('aria-selected'), item.tabIndex])).toEqual([['true', 0], ['false', -1]])
    managers()[0]!.focus()
    press(managers()[0]!, 'ArrowDown')
    expect([managers()[1]!.getAttribute('aria-selected'), document.activeElement]).toEqual(['true', managers()[1]])
    expect(managers().map(item => item.tabIndex)).toEqual([-1, 0])
    press(managers()[1]!, 'Home')
    expect([managers()[0]!.getAttribute('aria-selected'), document.activeElement]).toEqual(['true', managers()[0]])
    press(managers()[0]!, 'End')
    expect([managers()[1]!.getAttribute('aria-selected'), document.activeElement]).toEqual(['true', managers()[1]])
  })

  it('reports a deleted package once in a centered CatalogProblem on Execute Package, never twice with a banner', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    const message = 'The package LoadSales.dtsx no longer exists in the SSIS Catalog.'
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { error: { code: 'NOT_FOUND', message, retryable: false }, elapsedMs: 1 } })
    fixture.connect(connectionInfo('c1'))
    const documentId = fixture.ssisExecute.open({ connectionId: 'c1', folder: model.folder, project: model.project, package: model.name })
    await settle()
    const container = document.body.appendChild(document.createElement('div')), root = createRoot(container)
    act(() => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(SsisExecutePackageView, { documentId }) })) })
    cleanups.push(() => act(() => { root.unmount() }))

    expect(container.querySelector('.document-banner')).toBeNull()
    const problem = container.querySelector('.ssis-catalog-problem')!
    expect(problem).not.toBeNull()
    expect(problem.textContent).toContain(message)
    expect(container.textContent!.split(message)).toHaveLength(2)
    expect([...problem.querySelectorAll('button')].map(btn => btn.textContent)).toEqual(['Close', 'Copy details'])

    // Disconnected before initial load completes: neutral centered status without error icon or Copy details.
    const offFixture = workbenchFixture()
    cleanups.push(() => offFixture.dispose())
    offFixture.api.push(readyBackend())
    offFixture.api.describeSsis.mockReturnValue(new Promise(() => {}))
    offFixture.connect(connectionInfo('c1'))
    const offId = offFixture.ssisExecute.open({ connectionId: 'c1', folder: model.folder, project: model.project, package: model.name })
    const offContainer = document.body.appendChild(document.createElement('div')), offRoot = createRoot(offContainer)
    act(() => { offRoot.render(createElement(WorkbenchProvider, { workbench: offFixture as unknown as Workbench, children: createElement(SsisExecutePackageView, { documentId: offId }) })) })
    cleanups.push(() => act(() => { offRoot.unmount() }))
    act(() => { offFixture.connections.remove('c1') })
    const offProblem = offContainer.querySelector('.ssis-catalog-problem')!
    expect(offProblem.querySelector('.inline-error')?.hasAttribute('data-state')).toBe(true)
    expect(offProblem.querySelector('[data-icon="plug"]')).not.toBeNull()
    expect(offProblem.querySelector('[data-icon="error"]')).toBeNull()
    expect([...offProblem.querySelectorAll('button')].map(btn => btn.textContent)).toEqual(['Close'])
  })
})
