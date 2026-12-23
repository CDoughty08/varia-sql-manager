// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisEnvironmentModel, SsisProjectModel } from '../src/shared/ssis/schema'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { GridViewState } from '../src/renderer/src/results/ResultsService'
import { listTable, parameterSource, parameterValue, sensitiveMask, yesNo } from '../src/renderer/src/ssis/properties-view'
import SsisEnvironmentEditor, { SsisParameterBindings } from '../src/renderer/src/ssis/SsisEnvironmentEditor'
import { deferred } from './fixtures/documents'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

// Lightweight LocalGrid mock exposing row selection buttons so happy-dom tests can deterministically drive active row changes.
vi.mock('../src/renderer/src/grid/LocalGrid', () => ({
  LocalGrid: ({ table, onActiveRow }: {
    readonly table: { readonly rows: readonly (readonly string[])[] }
    readonly onActiveRow?: (row: number | undefined) => void
  }) => createElement('div', { 'data-testid': 'mock-local-grid' },
    table.rows.map((row, idx) =>
      createElement('button', {
        key: idx,
        type: 'button',
        'data-row-index': idx,
        onClick: () => onActiveRow?.(idx)
      }, row[0] ?? `row-${idx}`)
    )
  )
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).forEach(fn => fn())
  document.body.innerHTML = ''
})

const settled = async () => {
  for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 0))
}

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
    const cloneToolbarBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.includes('Clone Environment'))!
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
    act(() => { skipCheckboxes[1].click() })
    expect(cloneSubmitBtn().disabled).toBe(false)

    // 4. Start Clone and verify Stop button appears in toolbar while writing and calls cancelSsis, then partial clone failure offers Delete partial target in popover.
    const inflight = deferred<Awaited<ReturnType<typeof fixture.api.executeSsis>>>()
    fixture.api.executeSsis.mockReturnValueOnce(inflight.promise)
    act(() => { cloneSubmitBtn().click() })

    const stopBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.includes('Stop'))!
    expect(stopBtn).toBeDefined()
    act(() => { stopBtn.click() })
    expect(fixture.api.cancelSsis).toHaveBeenCalledTimes(1)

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
})
