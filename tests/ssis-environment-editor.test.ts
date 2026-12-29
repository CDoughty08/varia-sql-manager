// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ssisLimits } from '../src/shared/ssis/catalog'
import type { SsisCatalogModel, SsisEnvironmentModel, SsisFolderModel, SsisProjectModel } from '../src/shared/ssis/schema'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { GridViewState } from '../src/renderer/src/results/ResultsService'
import { listTable, parameterSource, parameterValue, sensitiveMask, SsisList, yesNo } from '../src/renderer/src/ssis/properties-view'
import CatalogProperties from '../src/renderer/src/ssis/CatalogProperties'
import { ssisFocuser } from '../src/renderer/src/ssis/focus'
import SsisProperties from '../src/renderer/src/ssis/SsisProperties'
import { catalogWriteReadOnlyReason } from '../src/renderer/src/ssis/SsisPropertiesService'
import SsisReferences, { referencesText } from '../src/renderer/src/ssis/SsisReferences'
import SsisEnvironmentEditor, { SsisFolderActions, SsisParameterBindings } from '../src/renderer/src/ssis/SsisEnvironmentEditor'
import { stylesheetRules } from './fixtures/css-rules'
import type { LocalGridProps } from '../src/renderer/src/grid/LocalGrid'
import { deferred } from './fixtures/documents'
import { settle as settled } from './fixtures/settle'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

// Lightweight LocalGrid mock exposing row selection buttons so happy-dom tests can deterministically drive active row changes.
vi.mock('../src/renderer/src/grid/LocalGrid', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/renderer/src/grid/LocalGrid')>()
  return {
    ...actual,
    GrownGrid: ({ table, state, onActiveRow }: LocalGridProps) => {
      actual.useGrownColumns(table, state)
      return createElement('div', { 'data-testid': 'mock-local-grid' },
        table.rows.map((row, idx) =>
          createElement('button', {
            key: idx,
            type: 'button',
            'data-row-index': idx,
            onClick: () => onActiveRow?.(idx)
          }, row[0] ?? `row-${idx}`)
        )
      )
    }
  }
})

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  // Unmount the document before disposing its services, which notify their subscribers.
  cleanups.splice(0).reverse().forEach(fn => fn())
  document.body.innerHTML = ''
})

function mount(element: ReturnType<typeof createElement>): { readonly container: HTMLDivElement; readonly root: Root } {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => { root.render(element) })
  cleanups.push(() => {
    act(() => { root.unmount() })
    container.remove()
  })
  return { container, root }
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

const gridState = (): GridViewState => ({ topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false })

describe('SsisEnvironmentEditor & SsisParameterBindings UI behavior', () => {
  it('blocks Clone until every included sensitive variable has a value or is skipped, never prefills sensitive values, and keeps Edit bound to the captured variable across selection changes', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))

    const envModel: SsisEnvironmentModel = {
      view: 'environment',
      id: 1,
      folder: 'Finance',
      name: 'Prod',
      createdBy: 'CONTOSO\\etl',
      created: '2026-10-21T14:05:06+00:00',
      variables: [
        { name: 'Port', type: 'Int32', sensitive: false, value: '1433', description: 'SQL port' },
        { name: 'ApiSecret', type: 'String', sensitive: true, value: 'SHOULD_NEVER_PREFILL', description: 'Secret key' },
        { name: 'DbToken', type: 'String', sensitive: true, value: 'ALSO_NEVER_PREFILL', description: 'DB token' }
      ],
      truncated: false
    }
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model: envModel, elapsedMs: 1 } })

    const docId = fixture.ssisProperties.open({
      id: 1,
      connectionId: 'c1',
      lost: false,
      kind: 'ssisEnvironment',
      label: 'Prod',
      ref: { type: 'object', object: { kind: 'ssisEnvironment', ssisFolder: 'Finance', name: 'Prod' } }
    })
    await settled()

    const varTable = listTable(envModel.variables, [
      { title: 'Name', value: item => item.name },
      { title: 'Type', value: item => item.type },
      { title: 'Value', value: item => item.sensitive ? sensitiveMask : item.value ?? '' },
      { title: 'Sensitive', value: item => yesNo(item.sensitive) },
      { title: 'Description', value: item => item.description ?? '' }
    ])

    const { container } = mount(createElement(
      WorkbenchProvider,
      {
        workbench: fixture as unknown as Workbench,
        children: createElement(SsisEnvironmentEditor, {
          documentId: docId,
          model: envModel,
          label: 'Variables',
          table: varTable,
          empty: 'None',
          suggestedName: 'Prod-Variables',
          state: gridState()
        })
      }
    ))

    // 1. Select sensitive variable ApiSecret -> open Edit value -> value input MUST be empty (never prefilled) and password type.
    const rowButtons = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="mock-local-grid"] button')]
    act(() => { rowButtons[1].click() }) // ApiSecret
    const editValueBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.includes('Edit value'))!
    act(() => { editValueBtn.click() })

    const editPanel = container.querySelector<HTMLElement>('[aria-label="Edit variable value"]')!
    expect(editPanel.textContent).toContain('Edit value: ApiSecret')
    const editInput = editPanel.querySelector<HTMLInputElement>('input')!
    expect(editInput.type).toBe('password')
    expect(editInput.value).toBe('')
    expect(editPanel.textContent).not.toContain('SHOULD_NEVER_PREFILL')

    // 2. Change grid active row selection to Port (row 0) while Edit panel is open -> panel stays strictly bound to ApiSecret!
    act(() => { rowButtons[0].click() })
    expect(container.querySelector<HTMLElement>('[aria-label="Edit variable value"]')?.textContent).toContain('Edit value: ApiSecret')

    // Close Edit panel.
    const cancelBtn = [...editPanel.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent === 'Cancel')!
    act(() => { cancelBtn.click() })

    // 3. Open Clone Environment -> sensitive values must NOT be prefilled, and Clone button stays disabled until every sensitive var is filled or skipped.
    const cloneToolbarBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent === 'Clone environment…')!
    act(() => { cloneToolbarBtn.click() })

    const clonePanel = container.querySelector<HTMLElement>('[aria-label="Clone environment"]')!
    expect(clonePanel).not.toBeNull()
    const apiSecretInput = clonePanel.querySelector<HTMLInputElement>('input[aria-label="Sensitive value for ApiSecret"]')!
    const dbTokenInput = clonePanel.querySelector<HTMLInputElement>('input[aria-label="Sensitive value for DbToken"]')!
    expect(apiSecretInput.value).toBe('')
    expect(dbTokenInput.value).toBe('')
    expect(clonePanel.textContent).not.toContain('SHOULD_NEVER_PREFILL')
    expect(clonePanel.textContent).not.toContain('ALSO_NEVER_PREFILL')

    const cloneSubmitBtn = () => [...clonePanel.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent === 'Clone environment')!
    expect(cloneSubmitBtn().disabled).toBe(true)

    // Provide value for ApiSecret only -> still disabled because DbToken has neither a value nor Skip.
    act(() => { setInputValue(apiSecretInput, 'new-api-secret') })
    expect(cloneSubmitBtn().disabled).toBe(true)

    // Mark DbToken as Skip -> now Clone becomes enabled!
    const skipCheckboxes = [...clonePanel.querySelectorAll<HTMLInputElement>('tbody tr td:last-child input[type="checkbox"]')]
    expect(skipCheckboxes).toHaveLength(2)
    // What is left to do is one line above the buttons whatever is chosen, so Skip moves neither.
    const notes = () => [...clonePanel.children].filter(item => item.matches('.ssis-exec-table-wrap ~ .ssis-properties-note')).map(item => item.textContent)
    expect(notes()).toEqual(['Enter values for 1 sensitive variable or mark them Skip before cloning.'])
    act(() => { skipCheckboxes[1].click() })
    expect(notes()).toEqual(['2 variables will be copied; 1 sensitive variable will be skipped.'])
    expect(cloneSubmitBtn().disabled).toBe(false)

    // 4. Start Clone and verify Stop button appears in toolbar while writing and calls cancelSsis, then partial clone failure offers Delete partial target in popover.
    const inflight = deferred<Awaited<ReturnType<typeof fixture.api.executeSsis>>>()
    fixture.api.executeSsis.mockReturnValueOnce(inflight.promise)
    act(() => { cloneSubmitBtn().click() })

    const stopBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.includes('Stop'))!
    expect(stopBtn).toBeDefined()
    expect(container.querySelector('.ssis-env-status-chip')?.textContent).toBe('Cloning…')
    act(() => { stopBtn.click() })
    expect(fixture.api.cancelSsis).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.ssis-env-status-chip')?.textContent).toBe('Stopping…')

    await act(async () => {
      inflight.resolve({
        ok: true,
        value: {
          steps: [
            { status: 'done', title: 'Create environment Prod_Copy' },
            { status: 'cancelled', title: 'Create variable Port' }
          ],
          elapsedMs: 10,
          error: { code: 'CANCELLED', message: 'Clone canceled after creating environment.', retryable: true }
        }
      })
      await settled()
    })

    // Open the floating status chip popover -> Delete partial target button is offered.
    const chipBtn = container.querySelector<HTMLButtonElement>('.ssis-env-status-chip')!
    expect(chipBtn.textContent).toContain('Clone incomplete (1/2)')
    act(() => { chipBtn.click() })
    // Each step says its outcome in words, as every other run does, never the raw status.
    expect([...document.body.querySelectorAll('ul[aria-label="Step results"] .ssis-env-step-status')].map(status => status.textContent)).toEqual(['Done', 'Stopped'])
    const deletePartialBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.includes('Delete partial target'))
    expect(deletePartialBtn).toBeDefined()
  })

  it('derives SsisParameterBindings mode from valueSet/valueType, never prefills sensitive literals, and stays bound across selection changes', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))

    const projectModel: SsisProjectModel = {
      view: 'project',
      id: 7,
      folder: 'Finance',
      name: 'Warehouse',
      formatVersion: 1,
      deployedBy: 'CONTOSO\\etl',
      deployed: '2026-10-21T14:05:06+00:00',
      created: '2026-10-21T14:05:06+00:00',
      versionLsn: 1,
      validationStatus: 'N',
      packages: [],
      parameters: [
        { name: 'DefaultParam', dataType: 'Int32', required: false, sensitive: false, designDefault: '100', valueType: 'V', valueSet: false },
        { name: 'LiteralParam', dataType: 'String', required: false, sensitive: false, value: 'sql-prod', valueType: 'V', valueSet: true },
        { name: 'VarParam', dataType: 'String', required: false, sensitive: false, variable: 'EnvServer', valueType: 'R', valueSet: true },
        { name: 'SecretLit', dataType: 'String', required: true, sensitive: true, value: 'TOP_SECRET_NEVER_SHOW', valueType: 'V', valueSet: true }
      ],
      references: [],
      environments: [],
      bindings: [{ parameter: 'VarParam', variable: 'EnvServer' }],
      bindingVariables: [{ folder: 'Finance', environment: 'Prod', variable: 'EnvServer' }],
      truncated: false
    }
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model: projectModel, elapsedMs: 1 } })

    const docId = fixture.ssisProperties.open({
      id: 2,
      connectionId: 'c1',
      lost: false,
      kind: 'ssisProject',
      label: 'Warehouse',
      ref: { type: 'object', object: { kind: 'ssisProject', ssisFolder: 'Finance', name: 'Warehouse' } }
    })
    await settled()

    const table = listTable(projectModel.parameters, [
      { title: 'Name', value: p => p.name },
      { title: 'Data type', value: p => p.dataType },
      { title: 'Value', value: parameterValue },
      { title: 'Source', value: parameterSource }
    ])

    const { container } = mount(createElement(
      WorkbenchProvider,
      {
        workbench: fixture as unknown as Workbench,
        children: createElement(SsisParameterBindings, {
          documentId: docId,
          model: projectModel,
          label: 'Parameters',
          table,
          empty: 'None',
          suggestedName: 'Warehouse-Parameters',
          state: gridState()
        })
      }
    ))

    const rowButtons = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="mock-local-grid"] button')]
    const editBindingBtn = () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.includes('Edit binding'))!
    const radios = () => [...container.querySelectorAll<HTMLInputElement>('[role="radiogroup"] input[type="radio"]')]

    // 1. DefaultParam (valueSet: false) -> Design default radio checked.
    act(() => { rowButtons[0].click() })
    act(() => { editBindingBtn().click() })
    expect(radios().map(r => r.checked)).toEqual([true, false, false])

    // Selection change to LiteralParam while editing DefaultParam keeps panel bound to DefaultParam!
    act(() => { rowButtons[1].click() })
    expect(container.querySelector<HTMLElement>('[aria-label="Edit parameter binding"]')?.textContent).toContain('Bind parameter: DefaultParam')
    act(() => { ([...container.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent === 'Cancel')!).click() })

    // 2. LiteralParam (valueSet: true, valueType: 'V') -> Literal value radio checked and value prefilled.
    act(() => { rowButtons[1].click() })
    act(() => { editBindingBtn().click() })
    expect(radios().map(r => r.checked)).toEqual([false, true, false])
    expect((document.getElementById(`${docId}-bind-literal`) as HTMLInputElement | null)?.value).toBe('sql-prod')
    act(() => { ([...container.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent === 'Cancel')!).click() })

    // 3. VarParam (valueSet: true, valueType: 'R') -> Environment variable radio checked and variable name prefilled.
    act(() => { rowButtons[2].click() })
    act(() => { editBindingBtn().click() })
    expect(radios().map(r => r.checked)).toEqual([false, false, true])
    expect((document.getElementById(`${docId}-bind-var`) as HTMLInputElement | null)?.value).toBe('EnvServer')
    act(() => { ([...container.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent === 'Cancel')!).click() })

    // 4. SecretLit (sensitive: true, valueSet: true, valueType: 'V') -> Literal mode checked, password input empty (never prefilled).
    act(() => { rowButtons[3].click() })
    act(() => { editBindingBtn().click() })
    expect(radios().map(r => r.checked)).toEqual([false, true, false])
    const secretInput = document.getElementById(`${docId}-bind-literal`) as HTMLInputElement
    expect(secretInput.type).toBe('password')
    expect(secretInput.value).toBe('')
    expect(container.textContent).not.toContain('TOP_SECRET_NEVER_SHOW')
  })

  const button = (root: ParentNode, text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === text)!
  const press = (element: Element, key: string) => act(() => { element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
  /** Whether the element may act on Enter: a form submits and a button clicks only while the keydown keeps its default. */
  const takesEnter = (element: Element, repeat: boolean) => { let taken = true; act(() => { taken = element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true })) }); return taken }
  const environment: SsisEnvironmentModel = {
    view: 'environment', id: 1, folder: 'Finance', name: 'Prod', createdBy: 'CONTOSO\\etl', created: '2026-10-21T14:05:06+00:00',
    variables: [{ name: 'Port', type: 'Int32', sensitive: false, value: '1433' }], truncated: false
  }
  const project: SsisProjectModel = {
    view: 'project', id: 7, folder: 'Finance', name: 'Warehouse', formatVersion: 1, deployedBy: 'CONTOSO\\etl', deployed: '2026-10-21T14:05:06+00:00', created: '2026-10-21T14:05:06+00:00',
    versionLsn: 1, validationStatus: 'N', packages: [], references: [], environments: [], bindings: [], bindingVariables: [], truncated: false,
    parameters: [
      { name: 'Server', dataType: 'String', required: false, sensitive: false, value: 'sql-prod', valueType: 'V', valueSet: true },
      { name: 'Password', dataType: 'String', required: false, sensitive: true, valueType: 'V', valueSet: true },
      { name: 'Token', dataType: 'String', required: false, sensitive: true, variable: 'Token', valueType: 'R', valueSet: true },
      { name: 'Port', dataType: 'Int32', required: false, sensitive: false, valueType: 'V', valueSet: false }
    ]
  }
  const folder: SsisFolderModel = { view: 'folder', id: 3, name: 'Finance', createdBy: 'CONTOSO\\etl', created: '2026-10-21T14:05:06+00:00', projects: 1, environments: 1 }
  const catalog: SsisCatalogModel = {
    view: 'catalog', name: 'SSISDB', folders: 1, properties: [{ name: 'SCHEMA_VERSION', value: '8' }], truncated: false,
    profile: {
      band: 17, cloud: false, hostPlatform: 'Windows', auth: 'integrated', rcsi: false,
      features: { customizedLoggingLevels: true, scaleOut: true, eventMessageGuid: true, executedCount: true, operationLogSize: true, checkSchemaVersion: true },
      roles: { sysadmin: true, admin: true, ssisAdmin: false, ssisLogreader: false }
    }
  }
  const referencing: SsisProjectModel = { ...project, references: [{ id: 7, type: 'R', environment: 'Test', validationStatus: 'N' }], environments: [{ folder: 'Finance', name: 'Test', variables: 2 }, { folder: 'Finance', name: 'Dev', variables: 0 }] }
  type View = 'environment' | 'project' | 'references' | 'projectPage' | 'folder' | 'catalog'
  async function openEditor(view: View, environmentModel = environment, sqlLogin = false) {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('c1'), ...sqlLogin ? { engineEdition: 3, authentication: { principal: { provider: 'sqlserver', authentication: 'sql', id: 'reader' } } } : {} })
    const model = { environment: environmentModel, project, references: referencing, projectPage: referencing, folder, catalog }[view]
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model, elapsedMs: 1 } })
    fixture.api.executeSsis.mockResolvedValue({ ok: true, value: { steps: [{ status: 'done', title: 'Done' }], elapsedMs: 1 } })
    const kind = ({ environment: 'ssisEnvironment', project: 'ssisProject', references: 'ssisProject', projectPage: 'ssisProject', folder: 'ssisFolder', catalog: 'ssisCatalog' } as const)[view]
    const owner = kind === 'ssisEnvironment' || kind === 'ssisProject' ? { ssisFolder: 'Finance' } : {}
    const documentId = (view === 'catalog' ? fixture.ssisCatalogProperties : fixture.ssisProperties)
      .open({ id: 1, connectionId: 'c1', lost: false, kind, label: model.name, ref: { type: 'object', object: { kind, ...owner, name: model.name } } })
    await settled()
    const names = view === 'environment' ? environmentModel.variables.map(item => item.name) : view === 'project' ? project.parameters.map(item => item.name) : []
    const props = { documentId, label: 'List', table: listTable(names, [{ title: 'Name', value: name => name }]), empty: 'None', suggestedName: 'List', state: gridState() }
    const page = (projectModel = project) => createElement(WorkbenchProvider, {
      workbench: fixture as unknown as Workbench,
      children: view === 'environment' ? createElement(SsisEnvironmentEditor, { ...props, model: environmentModel })
        : view === 'project' ? createElement(SsisParameterBindings, { ...props, model: projectModel })
          : view === 'references' ? createElement(SsisReferences, { documentId, model: referencing, state: gridState() })
          : view === 'projectPage' ? createElement(SsisProperties, { documentId })
          : view === 'folder' ? createElement(SsisFolderActions, { documentId, model: folder }) : createElement(CatalogProperties, { documentId })
    })
    const { container, root } = mount(page())
    // The editors draw inside a document's frame; the whole pages draw their own.
    if (view !== 'catalog' && view !== 'projectPage') container.dataset.documentFrame = documentId
    const refresh = (projectModel: SsisProjectModel) => act(() => { root.render(page(projectModel)) })
    const choose = (name: string) => act(() => { [...container.querySelectorAll<HTMLButtonElement>('[data-row-index]')].find(item => item.textContent === name)!.click() })
    const open = (command: string) => { const trigger = button(container, command); act(() => { trigger.focus(); trigger.click() }); return trigger }
    return { fixture, documentId, container, choose, open, refresh }
  }

  it('sizes every catalog list again when a refresh brings a longer name than its columns were sized for', () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    const table = (name: string) => listTable([name], [{ title: 'Name', value: item => item }])
    const referring = (name: string): SsisProjectModel => ({ ...referencing, references: [{ id: 7, type: 'R', environment: name, validationStatus: 'N' }] })
    const lists: readonly [string, (name: string, state: GridViewState) => ReturnType<typeof createElement>][] = [
      ['a plain list', (name, state) => createElement(SsisList, { label: 'List', table: table(name), empty: 'None', suggestedName: 'List', state })],
      ['Variables', (name, state) => createElement(SsisEnvironmentEditor, { documentId: 'd', model: environment, label: 'List', table: table(name), empty: 'None', suggestedName: 'List', state })],
      ['Parameters', (name, state) => createElement(SsisParameterBindings, { documentId: 'd', model: project, label: 'List', table: table(name), empty: 'None', suggestedName: 'List', state })],
      ['References', (name, state) => createElement(SsisReferences, { documentId: 'd', model: referring(name), state })]
    ]
    for (const [label, list] of lists) {
      const state = gridState(), page = (name: string) => createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: list(name, state) })
      const { root } = mount(page('Test'))
      // As the grid leaves it once its first rows are drawn; a refresh with nothing longer keeps the widths, the user's too.
      state.sized = true
      act(() => { root.render(page('Prod')) })
      expect(state.sized, label).toBe(true)
      act(() => { root.render(page('Production of every warehouse')) })
      expect(state.sized, label).toBe(false)
    }
  })

  it.each([
    ['environment', 'Add variable', '[aria-label="Add environment variable"]', 'input'],
    ['environment', 'Edit value', '[aria-label="Edit variable value"]', 'input'],
    ['environment', 'Edit property', '[aria-label="Edit variable property"]', 'select'],
    ['environment', 'Clone environment…', '[aria-label="Clone environment"]', 'input'],
    ['environment', 'Delete environment', '[aria-label="Delete environment"]', 'button:not(.danger)'],
    ['project', 'Edit binding…', '[aria-label="Edit parameter binding"]', 'input:checked'],
    ['references', 'Add reference', '[aria-label="Add reference"]', 'input'],
    ['references', 'Remove', '[aria-label="Remove reference"]', 'button:not(.danger)'],
    ['folder', 'New environment…', '[aria-label="New environment"]', 'input'],
    ['folder', 'New folder…', '[aria-label="New folder"]', 'input'],
    ['catalog', 'New folder…', '[aria-label="New folder"]', 'input']
  ] as const)('opens the %s panel of %s with focus in it, also when it is chosen again, which keeps what was typed, and Escape returns focus to the button', async (view, command, panel, field) => {
    const { container, choose, open } = await openEditor(view)
    const row = { environment: 'Port', project: 'Server', references: 'Test', folder: undefined, catalog: undefined }[view]
    if (row) choose(row)
    const typed = () => container.querySelector(panel)!.querySelector<HTMLInputElement>('input:is([type="text"], [type="search"])')
    let trigger!: HTMLButtonElement, initial: string | undefined
    for (let turn = 0; turn < 2; turn++) {
      trigger = open(command)
      expect(document.activeElement).toBe(container.querySelector(panel)!.querySelector(field))
      // The Enter that opened it, still held, neither submits the form nor answers the question; a fresh one may.
      expect(takesEnter(document.activeElement!, true)).toBe(false)
      expect(takesEnter(document.activeElement!, false)).toBe(true)
      if (turn === 1) { expect(typed()?.value).toBe(typed() ? 'Typed' : undefined); break }
      initial = typed()?.value
      act(() => { if (typed()) setInputValue(typed()!, 'Typed') })
    }
    press(document.activeElement!, 'Escape')
    if (container.querySelector(`${panel} input[type="search"]`)) {
      // In a search box with text, the first Escape only clears it.
      expect(typed()!.value).toBe('')
      press(document.activeElement!, 'Escape')
    }
    expect(container.querySelector(panel)).toBeNull()
    expect(document.activeElement).toBe(trigger)
    // Nor does it press the button that a closed form gave focus back to.
    expect(takesEnter(trigger, true)).toBe(false)
    expect(takesEnter(trigger, false)).toBe(true)
    // Closed, the form starts over.
    open(command)
    expect(typed()?.value).toBe(initial)
  })

  it('keeps every value of a form chosen again, and starts over for another variable or parameter', async () => {
    const secrets = { ...environment, variables: [...environment.variables, { name: 'Token', type: 'String', sensitive: true }] }
    const clone = await openEditor('environment', secrets)
    clone.open('Clone environment…')
    const secret = () => clone.container.querySelector<HTMLInputElement>('[aria-label="Sensitive value for Token"]')!
    act(() => { setInputValue(secret(), 's3cret') })
    await act(async () => { await clone.fixture.commands.execute('ssis.cloneEnvironment', { tabId: clone.documentId }, 'palette'); await settled() })
    expect(secret().value).toBe('s3cret')

    const value = (container: HTMLElement) => container.querySelector<HTMLInputElement>('form input:is([type="text"], [type="password"])')!
    for (const [view, command, names, initial] of [['environment', 'Edit value', ['Port', 'Token'], ['1433', '']], ['project', 'Edit binding…', ['Server', 'Token'], ['sql-prod', 'Token']]] as const) {
      const { container, choose, open } = await openEditor(view, secrets)
      for (const at of [0, 1, 0]) {
        choose(names[at])
        open(command)
        expect(value(container).value).toBe(initial[at])
        act(() => { setInputValue(value(container), 'Typed') })
      }
    }
  })

  it('says in each toolbar why a SQL Server login cannot change the catalog', async () => {
    for (const view of ['environment', 'folder', 'project'] as const) {
      const { container } = await openEditor(view, environment, true)
      const bar = container.querySelector('[role="toolbar"]')!
      expect(bar.querySelector('.ssis-properties-note')?.textContent).toBe(catalogWriteReadOnlyReason)
      expect([...bar.querySelectorAll('button')].every(item => item.disabled)).toBe(true)
    }
  })

  // The menu and the palette open the panel and then show the document, whose own first control must not take focus from it.
  it.each([
    ['environment', 'ssis.cloneEnvironment', 'Clone environment', 'Clone environment…'],
    ['folder', 'ssis.newEnvironment', 'New environment', 'New environment…'],
    ['folder', 'ssis.newFolder', 'New folder', 'New folder…'],
    ['project', 'ssis.editParameterBinding', 'Edit parameter binding', 'Edit binding…'],
    ['catalog', 'ssis.newFolder', 'New folder', 'New folder…']
  ] as const)('keeps focus in the panel when %s runs %s on the document already open', async (view, command, label, opener) => {
    const { fixture, documentId, container, choose } = await openEditor(view)
    if (view === 'project') choose('Server')
    const nav = container.appendChild(document.createElement('button'))
    nav.className = 'document-nav-item'
    nav.tabIndex = 0
    const frames: (() => void)[] = []
    const focuser = ssisFocuser(fixture.ssisProperties, {
      root: () => container, activeElement: () => document.activeElement, body: () => document.body, focusHeld: () => false, input: () => 0, frame: callback => { frames.push(callback); return () => {} }
    })
    const show = () => { focuser.focus(documentId); frames.splice(0).forEach(frame => frame()) }
    show()
    expect(document.activeElement?.className).toContain('document-nav-item')
    const field = () => { const panel = container.querySelector(`[aria-label="${label}"]`)!; return panel.querySelector('input[type="radio"]:checked') ?? panel.querySelector('input') }
    for (const moved of [() => {}, () => nav.focus()]) {
      await act(async () => { await fixture.commands.execute(command, { tabId: documentId }, 'palette'); await settled() })
      moved()
      show()
      expect(document.activeElement).toBe(field())
    }
    // Focus already elsewhere in the panel stays where it is.
    const cancel = button(container, 'Cancel')
    cancel.focus()
    show()
    expect(document.activeElement).toBe(cancel)
    press(cancel, 'Escape')
    expect(container.querySelector(`[aria-label="${label}"]`)).toBeNull()
    expect(document.activeElement).toBe(button(container, opener))
  })

  // Its Parameters and References sections each open a form of their own, on one page.
  it('puts focus in the form or question opened last when a page has two open, and leaves it where the user works', async () => {
    const { fixture, documentId, container, choose, open } = await openEditor('projectPage')
    const frames: (() => void)[] = []
    const focuser = ssisFocuser(fixture.ssisProperties, {
      root: id => container.querySelector<HTMLElement>(`[data-ssis-document="${id}"]`), activeElement: () => document.activeElement, body: () => document.body, focusHeld: () => false, input: () => 0,
      frame: callback => { frames.push(callback); return () => {} }
    })
    const show = () => { focuser.focus(documentId); frames.splice(0).forEach(frame => frame()) }
    const panel = (label: string) => container.querySelector<HTMLElement>(`[data-catalog-panel][aria-label="${label}"]`)!
    const run = async (command: 'ssis.addReference' | 'ssis.removeReference' | 'ssis.editParameterBinding') => {
      await act(async () => { await fixture.commands.execute(command, { tabId: documentId }, 'palette'); await settled() })
      show()
    }
    choose('Server')
    open('Edit binding…')
    const literal = document.activeElement
    expect(panel('Edit parameter binding').contains(literal)).toBe(true)
    await run('ssis.addReference')
    expect(document.activeElement).toBe(panel('Add reference').querySelector('input'))
    act(() => { fixture.ssisProperties.selectReference(documentId, 7) })
    // The palette gives focus back to the binding form before the command runs.
    act(() => { (literal as HTMLElement).focus() })
    await run('ssis.removeReference')
    expect(panel('Edit parameter binding')).not.toBeNull()
    expect(document.activeElement).toBe(button(panel('Remove reference'), 'Cancel'))
    // Showing the document again leaves the user in the form they went back to, and returns there from elsewhere.
    const apply = button(panel('Edit parameter binding'), 'Apply binding')
    act(() => { apply.focus() })
    show()
    expect(document.activeElement).toBe(apply)
    act(() => { apply.blur() })
    show()
    expect(panel('Edit parameter binding').contains(document.activeElement)).toBe(true)
    await run('ssis.removeReference')
    expect(document.activeElement).toBe(button(panel('Remove reference'), 'Cancel'))
  })

  it.each([
    ['folder', 'New environment…', 'Create environment', { verb: 'createEnvironment', folder: 'Finance', environment: 'Nightly' }],
    ['folder', 'New folder…', 'Create folder', { verb: 'createFolder', folder: 'Nightly' }],
    ['catalog', 'New folder…', 'Create folder', { verb: 'createFolder', folder: 'Nightly' }]
  ] as const)('creates from the %s page\'s %s form on submit, keeping focus in it while the write runs', async (view, command, submit, action) => {
    const { fixture, container, open } = await openEditor(view)
    const write = deferred<Awaited<ReturnType<typeof fixture.api.executeSsis>>>()
    fixture.api.executeSsis.mockReturnValueOnce(write.promise)
    const opener = open(command)
    const form = container.querySelector('form')!, field = form.querySelector('input')!
    act(() => { setInputValue(field, 'Nightly') })
    act(() => { button(form, submit).focus(); button(form, submit).click() })
    expect(fixture.api.executeSsis.mock.calls[0][0].action).toMatchObject(action)
    // The write disables the button that had focus, which would leave it on the page's body.
    expect(button(form, submit).disabled).toBe(true)
    expect(document.activeElement).toBe(field)
    await act(async () => { write.resolve({ ok: true, value: { steps: [{ status: 'done', title: 'Done' }], elapsedMs: 1 } }); await settled() })
    expect(container.querySelector('form')).toBeNull()
    // The write had disabled the button that opened the form: focus is back on it now that it is enabled again.
    expect(document.activeElement).toBe(opener)
  })

  // A read can take long enough for the user to go elsewhere before the form it opens is drawn.
  it('leaves focus where the user went when a form opens after a slow read, and takes it when they are nowhere', async () => {
    const { fixture, documentId, container } = await openEditor('folder')
    const elsewhere = (className: string) => { const input = document.body.appendChild(document.createElement('div')).appendChild(document.createElement('input')); input.parentElement!.className = className; return input }
    const opens = async () => {
      await act(async () => { fixture.ssisProperties.requestPanel(documentId, 'newEnvironment'); await settled() })
      expect(container.querySelector('form[aria-label="New environment"]')).not.toBeNull()
    }
    for (const place of [elsewhere('quick-input'), elsewhere('explorer-tree')]) {
      place.focus()
      await opens()
      expect(document.activeElement).toBe(place)
      act(() => { button(container, 'Cancel').click() })
    }
    ;(document.activeElement as HTMLElement).blur()
    // A dialog over the page keeps the keys wherever its focus is.
    const dialog = document.body.appendChild(document.createElement('div'))
    dialog.setAttribute('aria-modal', 'true')
    await opens()
    expect(document.activeElement).toBe(document.body)
    act(() => { button(container, 'Cancel').click() })
    dialog.remove()
    ;(document.activeElement as HTMLElement).blur()
    await opens()
    expect(document.activeElement?.closest('form')).not.toBeNull()
    act(() => { button(container, 'Cancel').click() })
    // Another document is shown now, with focus nowhere in particular.
    ;(document.activeElement as HTMLElement).blur()
    act(() => { fixture.documents.newQuery() })
    await opens()
    expect(document.activeElement).toBe(document.body)
  })

  it('shows the project with focus in its References form when the palette runs the command', async () => {
    const { fixture, documentId } = await openEditor('project')
    const focused = vi.spyOn(fixture.documents, 'focusActive')
    await act(async () => { await fixture.commands.execute('ssis.addReference', { tabId: documentId }, 'palette') })
    expect(fixture.ssisProperties.get(documentId)?.references.adding).toBe(true)
    expect(focused).toHaveBeenCalled()
  })

  it('keeps the catalog keyboard focus on Stop, then Apply unless the user moved it', async () => {
    const { fixture, documentId, container, open } = await openEditor('catalog')
    const service = fixture.ssisCatalogProperties
    const read = (value: string) => fixture.api.describeSsis.mockResolvedValueOnce({ ok: true, value: {
      model: { ...catalog, properties: [{ name: 'RETENTION_WINDOW', value }] }, revision: 'b'.repeat(64), elapsedMs: 1
    } })
    read('365')
    await act(async () => { service.refresh(documentId); await settled() })
    for (const value of ['90', '30']) {
      const write = deferred<Awaited<ReturnType<typeof fixture.api.executeSsis>>>()
      fixture.api.executeSsis.mockReturnValueOnce(write.promise)
      act(() => service.setValue(documentId, 'RETENTION_WINDOW', value))
      open('Apply')
      expect(document.activeElement).toBe(button(container, 'Stop'))
      const other = button(container, 'Script')
      if (value === '30') act(() => other.focus())
      read(value)
      await act(async () => {
        write.resolve({ ok: true, value: { steps: [{ status: 'done', title: 'Retention' }], elapsedMs: 1 } })
        await settled()
      })
      expect(document.activeElement).toBe(value === '30' ? other : button(container, 'Apply'))
    }
  })

  it('keeps a place for a write\'s status in each toolbar, so a write that starts adds nothing to it', async () => {
    for (const [view, command] of [['environment', 'Delete environment'], ['folder', 'New folder…'], ['project', 'Edit binding…']] as const) {
      const { fixture, documentId, container } = await openEditor(view)
      const bar = container.querySelector('[role="toolbar"]')!, items = () => [...bar.children].map(item => item.tagName === 'DIV' ? item.className : item.textContent)
      const before = items()
      expect(before).toContain('ssis-env-status')
      expect(before).toContain(command)
      fixture.api.executeSsis.mockReturnValueOnce(deferred<Awaited<ReturnType<typeof fixture.api.executeSsis>>>().promise)
      act(() => { void fixture.ssisProperties.runCatalogAction(documentId, { verb: 'createFolder', folder: 'Nightly' }, 'Create folder Nightly') })
      expect(button(bar, 'Stop')).toBeDefined()
      expect(items()).toEqual(before)
    }
  })

  it('names its verbs in one case, and draws the ones that delete in the error colour, a running write\'s Stop too', async () => {
    const { fixture, documentId, container } = await openEditor('environment')
    const toolbar = container.querySelector('[role="toolbar"]')!
    const errorColoured = (bar = toolbar) => {
      const rules = stylesheetRules().filter(rule => !rule.at.length && rule.declarations.some(({ property, value }) => property === 'color' && value === 'var(--varia-errorForeground)'))
      return [...bar.querySelectorAll('button')].filter(item => rules.some(rule => item.matches(rule.selector))).map(item => item.textContent)
    }
    const words = [...toolbar.querySelectorAll('button')].map(item => item.textContent!)
    expect(words).toContain('Clone environment…')
    expect(words.filter(text => /^\S.*\s[A-Z]/.test(text))).toEqual([])
    expect(errorColoured()).toEqual(['Delete variable', 'Delete environment'])
    fixture.api.executeSsis.mockReturnValueOnce(deferred<Awaited<ReturnType<typeof fixture.api.executeSsis>>>().promise)
    act(() => { void fixture.ssisProperties.runCatalogAction(documentId, { verb: 'createFolder', folder: 'Nightly' }, 'Create folder Nightly') })
    expect(errorColoured()).toContain('Stop')
    // A project's references are taken off in the same colour.
    expect(errorColoured((await openEditor('references')).container.querySelector('[role="toolbar"][aria-label="References"]')!)).toEqual([referencesText.remove])
  })

  it('says in one line why a clone is too large, and clones nothing', async () => {
    const variables = (count: number, value: string): SsisEnvironmentModel['variables'] => Array.from({ length: count }, (_, index) => ({ name: `V${index}`, type: 'String', sensitive: false, value }))
    const clone = async (model: SsisEnvironmentModel) => {
      const { container, open } = await openEditor('environment', model)
      open('Clone environment…')
      const panel = container.querySelector<HTMLElement>('form[aria-label="Clone environment"]')!
      const status = () => [...panel.children].filter(item => item.matches('.ssis-exec-table-wrap ~ .ssis-properties-note')).map(item => item.textContent)
      return { panel, status, submit: button(panel, 'Clone environment') }
    }
    const many = await clone({ ...environment, variables: variables(ssisLimits.cloneVariables + 1, '1') })
    expect(many.submit.disabled).toBe(false)
    act(() => { [...many.panel.querySelectorAll<HTMLInputElement>('tbody tr td:first-child input')].at(-1)!.click() })
    expect(many.status()).toEqual([`Select at most ${ssisLimits.cloneVariables} variables before cloning (currently ${ssisLimits.cloneVariables + 1}).`])
    expect(many.submit.disabled).toBe(true)
    // Three bytes a character as the request sends it.
    const long = '€'.repeat(ssisLimits.value)
    const large = await clone({ ...environment, variables: variables(ssisLimits.cloneVariables, long) })
    expect(large.status()).toEqual([expect.stringMatching(/^Estimated request payload \(\d\.\d\d MiB\) exceeds the 4 MiB request frame limit/)])
    expect(large.submit.disabled).toBe(true)
  })

  it('moves focus from a question\'s answer to Cancel while its write runs', async () => {
    const { fixture, container, open } = await openEditor('environment')
    fixture.api.executeSsis.mockReturnValueOnce(deferred<Awaited<ReturnType<typeof fixture.api.executeSsis>>>().promise)
    open('Delete environment')
    const question = container.querySelector('[role="alertdialog"]')!, answer = button(question, 'Delete environment')
    act(() => { answer.focus(); answer.click() })
    expect(answer.disabled).toBe(true)
    expect(document.activeElement).toBe(button(question, 'Cancel'))
    expect(container.querySelector('.ssis-env-status-chip')?.textContent).toBe('Deleting…')
  })

  it('submits a panel as a form, so Enter in a field runs its command, and never an incomplete one', async () => {
    const { fixture, container, open } = await openEditor('environment')
    open('Add variable')
    const form = container.querySelector<HTMLFormElement>('form[aria-label="Add environment variable"]')!
    expect(button(form, 'Create variable').type).toBe('submit')
    expect(button(form, 'Cancel').type).toBe('button')
    const submit = () => act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await settled() })
    await submit()
    expect(fixture.api.executeSsis).not.toHaveBeenCalled()
    act(() => { setInputValue(form.querySelector('input')!, 'BatchSize') })
    fixture.api.executeSsis.mockReturnValueOnce(deferred<Awaited<ReturnType<typeof fixture.api.executeSsis>>>().promise)
    await submit()
    expect(fixture.api.executeSsis.mock.calls[0][0].action).toMatchObject({ verb: 'createEnvironmentVariable', variableName: 'BatchSize' })
    const chip = container.querySelector<HTMLButtonElement>('.ssis-env-status-chip')!
    expect(chip.textContent).toBe('Creating…')
    expect(chip.getAttribute('aria-label')).toBe('Creating… Create variable BatchSize')
    act(() => chip.click())
    expect(document.querySelector('[aria-label="Catalog write status"]')?.textContent).toContain('Create variable BatchSize…')
  })

  it('says under a typed value what its type takes, turns that into the error in place, and submits nothing the type refuses', async () => {
    const environmentWithType = { ...environment, variables: [...environment.variables, { name: 'Limit', type: 'Int32', sensitive: true }] }
    const { fixture, container, choose, open } = await openEditor('environment', environmentWithType)
    const whole = 'Enter a whole number from -2,147,483,648 to 2,147,483,647.'
    const field = (id: string) => container.querySelector<HTMLInputElement>(`input[id$="${id}"]`)!
    /** The line under the field, whether the field is marked, and whether the form can be submitted. */
    const read = (id: string) => [field(id).parentElement!.querySelector('p')?.textContent, field(id).getAttribute('aria-invalid'), container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.disabled]
    open('Add variable')
    act(() => { setInputValue(field('-var-name'), 'BatchSize') })
    // A type that takes any text keeps the line, empty, so choosing another type moves nothing.
    expect([...read('-var-value'), field('-var-value').parentElement!.querySelectorAll('p.property-field-reserve').length]).toEqual(['', null, false, 1])
    const type = container.querySelector<HTMLSelectElement>('select[id$="-var-type"]')!
    act(() => { type.value = 'Int32'; type.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(read('-var-value')).toEqual([whole, null, true])
    act(() => { setInputValue(field('-var-value'), 'abc') })
    expect(read('-var-value')).toEqual([whole, 'true', true])
    expect(document.getElementById(field('-var-value').getAttribute('aria-errormessage')!)?.textContent).toBe(whole)
    await act(async () => { container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await settled() })
    expect(fixture.api.executeSsis).not.toHaveBeenCalled()
    act(() => { setInputValue(field('-var-value'), ' 42 ') })
    expect(read('-var-value')).toEqual([whole, null, false])
    // Every type keeps the room of the longest note, which a narrow form wraps. Int64's limits are in the tooltip and for a screen reader.
    const line = () => field('-var-value').parentElement!.querySelector('p')!, room = () => container.querySelector<HTMLElement>('.ssis-value-rule > .property-field-reserve')!.dataset.reserve
    expect(room()).toBe(whole)
    act(() => { type.value = 'Int64'; type.dispatchEvent(new Event('change', { bubbles: true })) })
    const limits = 'Enter a whole number from -9,223,372,036,854,775,808 to 9,223,372,036,854,775,807.'
    expect([line().title, line().querySelector('.visually-hidden')?.textContent, line().querySelector('[aria-hidden="true"]:not(.codicon)')?.textContent, room()]).toEqual([limits, limits, 'Enter a whole number that fits Int64.', whole])

    act(() => button(container, 'Cancel').click())
    choose('Limit')
    open('Edit value')
    act(() => { setInputValue(field('-edit-val'), '1.5') })
    expect(read('-edit-val')).toEqual([whole, 'true', true])
    act(() => button(container, 'Cancel').click())
    open('Clone environment…')
    const secret = container.querySelector<HTMLInputElement>('[aria-label="Sensitive value for Limit"]')!
    // Spaces are text too, which the server takes for no number.
    for (const text of ['abc', '  ']) {
      act(() => { setInputValue(secret, text) })
      expect(container.querySelector('form')!.textContent).toContain(`Limit: ${whole}`)
      expect([secret.getAttribute('aria-invalid'), container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.disabled]).toEqual(['true', true])
    }

    const bindings = await openEditor('project')
    bindings.choose('Port')
    bindings.open('Edit binding…')
    act(() => { [...bindings.container.querySelectorAll<HTMLInputElement>('input[type="radio"]')][1].click() })
    const literal = bindings.container.querySelector<HTMLInputElement>('input[id$="-bind-literal"]')!
    act(() => { setInputValue(literal, 'abc') })
    expect([literal.getAttribute('aria-invalid'), button(bindings.container, 'Apply binding').disabled]).toEqual(['true', true])
    act(() => { setInputValue(literal, '1433') })
    expect([literal.getAttribute('aria-invalid'), button(bindings.container, 'Apply binding').disabled]).toEqual([null, false])
  })

  it('asks before Reset to default erases a stored sensitive value, with Cancel focused, and only then', async () => {
    const { fixture, container, choose, open } = await openEditor('project')
    const question = () => container.querySelector<HTMLElement>('[role="alertdialog"][aria-label="Reset to default"]')
    choose('Password')
    const trigger = open('Reset to default')
    expect(question()!.textContent).toContain('Password')
    expect(document.activeElement).toBe(button(question()!, 'Cancel'))
    expect(fixture.api.executeSsis).not.toHaveBeenCalled()
    press(document.activeElement!, 'Escape')
    expect(question()).toBeNull()
    expect(document.activeElement).toBe(trigger)
    // The question keeps its parameter when the selection moves.
    open('Reset to default')
    choose('Server')
    await act(async () => { button(question()!, 'Erase value and reset').click(); await settled() })
    expect(fixture.api.executeSsis.mock.calls.map(call => call[0].action)).toEqual([expect.objectContaining({ verb: 'clearObjectParameterValue', parameterName: 'Password' })])
    expect(question()).toBeNull()
    // A plain value and a binding show what they were, so they reset at once.
    for (const name of ['Server', 'Token']) {
      choose(name)
      await act(async () => { open('Reset to default'); await settled() })
      expect(question()).toBeNull()
    }
    expect(fixture.api.executeSsis).toHaveBeenCalledTimes(3)
  })

  it('asks the same before Edit binding applies Design default over a stored sensitive value', async () => {
    const { fixture, documentId, container, choose, open } = await openEditor('project')
    const question = () => container.querySelector<HTMLElement>('[role="alertdialog"][aria-label="Reset to default"]')
    const form = () => container.querySelector<HTMLFormElement>('form[aria-label="Edit parameter binding"]')
    const applyDefault = async () => {
      act(() => { form()!.querySelector<HTMLInputElement>('input[type="radio"]')!.click() })
      await act(async () => { form()!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await settled() })
    }
    choose('Password')
    const trigger = open('Edit binding…')
    // The question is about the form's parameter, not the one selected since.
    choose('Server')
    await applyDefault()
    expect(form()).toBeNull()
    expect(question()!.textContent).toContain('Password')
    expect(document.activeElement).toBe(button(question()!, 'Cancel'))
    expect(fixture.ssisProperties.get(documentId)?.catalogEditor?.scriptAction).toMatchObject({ verb: 'clearObjectParameterValue', parameterName: 'Password' })
    expect(fixture.api.executeSsis).not.toHaveBeenCalled()
    press(document.activeElement!, 'Escape')
    expect(question()).toBeNull()
    expect(document.activeElement).toBe(trigger)
    // A plain value and a binding to a variable show what they were, so they are cleared at once.
    for (const name of ['Server', 'Token']) {
      choose(name)
      open('Edit binding…')
      await applyDefault()
      expect(question()).toBeNull()
    }
    expect(fixture.api.executeSsis.mock.calls.map(call => call[0].action)).toEqual(['Server', 'Token'].map(parameterName => expect.objectContaining({ verb: 'clearObjectParameterValue', parameterName })))
  })

  it('shows either the Reset question or the binding form, and Apply binding never erases what the question was about', async () => {
    const { fixture, container, choose, open } = await openEditor('project')
    const shown = () => [...container.querySelectorAll('[data-catalog-panel]')].map(panel => panel.getAttribute('aria-label'))
    choose('Password')
    open('Edit binding…')
    open('Reset to default')
    expect(shown()).toEqual(['Reset to default'])
    open('Edit binding…')
    expect(shown()).toEqual(['Edit parameter binding'])
    act(() => { setInputValue(container.querySelector('input[type="password"]')!, 'fresh') })
    await act(async () => { button(container, 'Apply binding').click(); await settled() })
    expect(fixture.api.executeSsis.mock.calls.map(call => call[0].action)).toEqual([expect.objectContaining({ verb: 'setObjectParameterValue', parameterName: 'Password', valueType: 'V', value: 'fresh' })])
  })

  it('drops the Reset question and its script when a refresh finds the parameter or its stored value gone', async () => {
    const { fixture, documentId, container, choose, open, refresh } = await openEditor('project')
    const gone = [project.parameters.filter(item => item.name !== 'Password'), project.parameters.map(item => item.name === 'Password' ? { ...item, valueSet: false } : item)]
    for (const parameters of gone) {
      choose('Password')
      open('Reset to default')
      expect(fixture.ssisProperties.get(documentId)?.catalogEditor?.scriptAction).toMatchObject({ verb: 'clearObjectParameterValue', parameterName: 'Password' })
      refresh({ ...project, parameters })
      expect(container.querySelector('[role="alertdialog"]')).toBeNull()
      expect(fixture.ssisProperties.get(documentId)?.catalogEditor?.scriptAction).toBeUndefined()
      // The value coming back does not ask again by itself.
      refresh(project)
      expect(container.querySelector('[role="alertdialog"]')).toBeNull()
    }
  })
})
