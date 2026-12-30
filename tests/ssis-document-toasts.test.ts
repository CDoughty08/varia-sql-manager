// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SsisPackageVariablesSnapshot, SsisProjectParamsSnapshot } from '../src/shared/ssis-studio/expressions'
import type { SsisEnvMatrixLoadView } from '../src/shared/ssis-studio/env-matrix'
import { NotificationService } from '../src/renderer/src/core/notifications'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import EnvMatrixTab from '../src/renderer/src/ssis-studio/EnvMatrixTab'
import { EnvMatrixSessionStore } from '../src/renderer/src/ssis-studio/env-matrix/EnvMatrixSessionStore'
import { makeLoadGroupKey, makeServerColumnKey } from '../src/renderer/src/ssis-studio/env-matrix-merge'
import ProjectParamsTab from '../src/renderer/src/ssis-studio/ProjectParamsTab'
import SsisSearchDock from '../src/renderer/src/ssis-studio/SsisSearchDock'
import VariablesDock from '../src/renderer/src/ssis-studio/VariablesDock'
import { ProjectParamsSessionStore } from '../src/renderer/src/ssis-studio/params/ProjectParamsSessionStore'
import { VariablesSessionStore } from '../src/renderer/src/ssis-studio/variables/VariablesSessionStore'

vi.mock('../src/renderer/src/PaneMenuButton', () => ({ default: () => null }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
let notifications: NotificationService
beforeEach(() => { notifications = new NotificationService() })
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  notifications.dispose()
})

const toasts = () => notifications.getSnapshot().visible.map(({ severity, message }) => ({ severity, message }))
const settle = () => act(async () => { for (let turn = 0; turn < 4; turn++) await Promise.resolve() })

/** Renders the document in a workbench that holds the notifications. */
async function mount(element: ReactNode, pane?: string) {
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
  // What the dock puts around a pane, which PaneKeyboard finds it by.
  if (pane) Object.assign(host.dataset, { pane, paneWorkspace: 'ssis' })
  let mounted = true
  const unmount = () => { if (mounted) act(() => root.unmount()); mounted = false; host.remove() }
  cleanups.push(unmount)
  act(() => root.render(createElement(WorkbenchProvider, { workbench: { notifications } as unknown as Workbench, children: element })))
  await settle()
  const button = (label: string) => [...host.querySelectorAll('button')].find(each => each.textContent?.trim().startsWith(label))!
  const type = (label: string, value: string) => act(() => {
    const input = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const press = async (label: string) => { act(() => button(label).click()); await settle() }
  return { host, button, type, press, unmount, banners: () => [...host.querySelectorAll('.ssis-inline-banner, [role="alert"]')].filter(item => !item.closest('.ssis-grid-name-field')).length }
}

const variable = (id: string, name: string, scopeId: string, scopeName: string) => ({
  id, dtsId: `{${id}}`, scopeId, scopeName, scopeKind: scopeId === 'Package' ? 'package' : 'container', namespace: 'User', name, dataType: 8, dataTypeName: 'String', ssisType: 'DT_WSTR(4000)',
  value: '', hasValue: false, sensitive: false, readOnly: false, raiseChangedEvent: false, evaluateAsExpression: false, expression: '', evaluatedPreview: '', evaluationError: null
})
const variables = {
  packageName: 'LoadSales', protectionLevel: 'DontSaveSensitive', systemVariables: [], projectParameters: [], packageParameters: [],
  scopes: [{ id: 'Package', name: 'LoadSales', kind: 'package', path: 'LoadSales', parentScopeId: null }, { id: 'Package\\Seq', name: 'Stage', kind: 'container', path: 'LoadSales / Stage', parentScopeId: 'Package' }],
  variables: [variable('1', 'BatchDate', 'Package', 'LoadSales'), variable('2', 'RowThreshold', 'Package', 'LoadSales'), variable('3', 'BatchDate', 'Package\\Seq', 'Stage')]
} as unknown as SsisPackageVariablesSnapshot

const batchParams: SsisProjectParamsSnapshot = {
  projectKey: 'k', protectionLevel: 'EncryptSensitiveWithPassword', requiresPassword: false, locked: false,
  parameters: [{ id: '{1}', name: 'BatchName', dataType: 18, dataTypeName: 'String', sensitive: false, required: false, hasValue: true, value: 'Daily', description: '' }]
}

const matrixKey = makeServerColumnKey('c1', 'Finance', 'Dev', 'Finance', 'SalesEtl')
const matrixRow = {
  rowId: '20::BatchName', rowKind: 'parameter', objectType: 20, objectName: 'SalesEtl', parameterName: 'BatchName', dataType: 'String', isSupportedType: true, sensitive: false, required: true, hasLocalDefinition: true, hasRemoteDefinition: true, localDisplayValue: 'Daily',
  cells: [{ columnId: 'Finance/Dev', folderName: 'Finance', environmentName: 'Dev', status: 'MissingRequired', isBoundReference: false, hasVariable: false, needsBinding: true, detail: 'Missing.' }]
}
const matrix = {
  catalogAvailable: true, projectExists: true, folderName: 'Finance', projectName: 'SalesEtl', warnings: ['The catalog has another version of the project.'], windowsAuthBlocked: true,
  environments: [], folders: [], columns: [{ columnId: 'Finance/Dev', folderName: 'Finance', environmentName: 'Dev', displayLabel: 'Dev', isReferenced: true, referenceType: 'R', referenceId: 1, existsInCatalog: true, variableCount: 0 }], rows: [matrixRow],
  summary: {}
} as unknown as SsisEnvMatrixLoadView
const matrixTab = {
  projectId: 'p', projectName: 'SalesEtl', trusted: true, connections: [{ id: 'c1', server: 'SQL-DEV', displayName: 'SQL-DEV', database: 'SSISDB', serverVersion: '16.0', generation: 1, options: { server: 'SQL-DEV', database: 'SSISDB', authentication: 'sql', trustServerCertificate: true } }],
  initialColumns: [{ key: matrixKey, connectionId: 'c1', serverLabel: 'SQL-DEV', folderName: 'Finance', environmentName: 'Dev', projectFolderName: 'Finance', projectName: 'SalesEtl' }],
  initialResultsByGroup: { [makeLoadGroupKey('c1', 'Finance', 'SalesEtl')]: matrix }
}

describe('a grid document of SSIS Studio', () => {
  it('marks two variables of one name, says it in a toast with the name of the scope, and takes it back with the next edit', async () => {
    const saveVariables = vi.fn(async () => variables)
    const { host, type, press, banners, unmount } = await mount(createElement(VariablesDock, { projectId: 'p', packageId: 'pkg', packageName: 'LoadSales', loadVariables: async () => variables, saveVariables }))
    const marked = () => [...host.querySelectorAll<HTMLInputElement>('input[aria-invalid="true"]')].map(input => input.closest('tr')!.querySelector('select')!.selectedOptions[0]!.textContent + '.' + input.value)
    // The same name in another scope is no duplicate.
    expect(marked()).toEqual([])
    type('Variable Name RowThreshold', 'batchdate')
    expect(marked()).toEqual(['LoadSales.BatchDate', 'LoadSales.batchdate'])
    expect(toasts()).toEqual([])

    await press('Save')
    expect(saveVariables).not.toHaveBeenCalled()
    const message = 'There is more than one variable User::BatchDate in the scope LoadSales. Rename or remove all but one.'
    expect(toasts()).toEqual([{ severity: 'error', message }])
    expect(document.activeElement).toBe(host.querySelector('input[aria-invalid="true"]'))
    // Beside the field while it has the focus, its tooltip otherwise.
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(message)
    expect(banners()).toBe(0)

    type('Variable Name batchdate', 'BatchEnd')
    expect([marked(), toasts()]).toEqual([[], []])
    await press('Save')
    expect(saveVariables).toHaveBeenCalledTimes(1)
    unmount()
  })

  it.each([
    ['variable', 'Variable Name RowThreshold', 'Variable Name ', 'Filter Package Variables', 'Save', (save: () => Promise<never>) => createElement(VariablesDock, { projectId: 'p', packageId: 'pkg', packageName: 'LoadSales', loadVariables: async () => variables, saveVariables: save })],
    ['parameter', 'Parameter Name BatchName', 'Parameter Name ', 'Filter Project Parameters', 'Save Changes', (save: () => Promise<never>) => createElement(ProjectParamsTab, { projectId: 'p', projectName: 'SalesEtl', loadParams: async () => batchParams, saveParams: save, setSecret: async () => true })]
  ])('asks for the name of a %s without one before anything is sent, and keeps its field in sight', async (kind, field, cleared, filter, saveLabel, element) => {
    const save = vi.fn(async (): Promise<never> => { throw new Error('Sent.') })
    const { host, type, press } = await mount(element(save))
    const invalid = () => host.querySelector<HTMLInputElement>('input[aria-invalid="true"]')
    expect(invalid()).toBeNull()
    type(filter, field.split(' ').at(-1)!)
    type(field, '   ')
    expect(invalid()!.title).toBe(`Enter a name for the ${kind}.`)
    await press(saveLabel)
    expect(save).not.toHaveBeenCalled()
    expect(toasts()).toEqual([{ severity: 'error', message: `Enter a name for the ${kind}.` }])
    expect(document.activeElement).toBe(invalid())

    type(`${cleared}   `, 'Renamed')
    expect([invalid(), toasts()]).toEqual([null, []])
  })

  it.each([
    ['text', 'zzz'],
    ['scope', 'kind:container']
  ])('brings two variables of one name back into sight when a %s filter hides them and a save by key is refused, and puts the cursor there', async (_kind, filter) => {
    let saveByKey!: () => Promise<boolean>
    const saveVariables = vi.fn(async () => variables)
    const store = new VariablesSessionStore({ loadVariables: async () => variables, saveVariables, registerDirtyDocument: (_doc, save) => { saveByKey = save; return { dispose() {} } }, markDocumentClean() {} })
    cleanups.push(() => store.dispose())
    const { host, type } = await mount(createElement(VariablesDock, { projectId: 'p', packageId: 'pkg', packageName: 'LoadSales', loadVariables: async () => variables, saveVariables, sessionStore: store }))
    const invalid = () => host.querySelector<HTMLInputElement>('input[aria-invalid="true"]')
    type('Variable Name RowThreshold', 'BatchDate')
    act(() => { if (filter === 'zzz') store.setFilter('pkg', filter); else store.setScopeFilter('pkg', filter) })
    expect(invalid()).toBeNull()
    await act(async () => { expect(await saveByKey()).toBe(false) })
    expect(saveVariables).not.toHaveBeenCalled()
    expect(invalid()).not.toBeNull()
    expect(document.activeElement).toBe(invalid())
    // The first letter that makes the name right does not take its row away.
    act(() => store.updateRow('pkg', store.get('pkg')!.rows[0]!.localKey, { name: 'X' }))
    expect([invalid(), (document.activeElement as HTMLInputElement).value]).toEqual([null, 'X'])
  })

  it('puts the cursor in the new one of two variables with one name, not in the one the package already uses', async () => {
    const saveVariables = vi.fn(async () => variables)
    const { host, type, press } = await mount(createElement(VariablesDock, { projectId: 'p', packageId: 'pkg', packageName: 'LoadSales', loadVariables: async () => variables, saveVariables }))
    await press('Add Variable')
    type('Variable Name Variable_1', 'BatchDate')
    act(() => host.querySelector<HTMLElement>('input[aria-label="Filter Package Variables"]')!.focus())
    await press('Save')
    expect(saveVariables).not.toHaveBeenCalled()
    const names = [...host.querySelectorAll<HTMLInputElement>('input[aria-label^="Variable Name"]')]
    expect(names.map(input => [input.value, input.getAttribute('aria-invalid')])).toEqual([['BatchDate', 'true'], ['RowThreshold', null], ['BatchDate', null], ['BatchDate', 'true']])
    expect(document.activeElement).toBe(names.at(-1))
  })

  it('marks two parameters of one name, and puts the cursor in the new one', async () => {
    const saveParams = vi.fn(async () => batchParams)
    const { host, type, press } = await mount(createElement(ProjectParamsTab, { projectId: 'p', projectName: 'SalesEtl', loadParams: async () => batchParams, saveParams, setSecret: async () => true }))
    await press('Add Parameter')
    type('Parameter Name NewParam_1', 'batchname')
    act(() => host.querySelector<HTMLElement>('input[aria-label="Filter Project Parameters"]')!.focus())
    await press('Save Changes')
    expect(saveParams).not.toHaveBeenCalled()
    const names = [...host.querySelectorAll<HTMLInputElement>('input[aria-label^="Parameter Name"]')]
    expect(names.map(input => [input.value, input.getAttribute('aria-invalid')])).toEqual([['BatchName', 'true'], ['batchname', 'true']])
    expect(document.activeElement).toBe(names[1])
    expect(toasts()).toEqual([{ severity: 'error', message: 'There is more than one parameter batchname. Rename or remove all but one.' }])
  })

  it('says a value that does not fit its type in a toast, until the next edit', async () => {
    const numbers = { ...variables, variables: [{ ...variables.variables[1]!, dataType: 3, value: '5' }] } as SsisPackageVariablesSnapshot
    const { host, type, press, banners } = await mount(createElement(VariablesDock, { projectId: 'p', packageId: 'pkg', packageName: 'LoadSales', loadVariables: async () => numbers, saveVariables: async () => numbers }))
    type('Value for RowThreshold', 'abc')
    await press('Save')
    expect(toasts()).toEqual([{ severity: 'error', message: 'Cannot save package variables: User::RowThreshold — Value is not a valid Int32 (DT_I4).' }])
    expect([banners(), document.activeElement]).toEqual([0, host.querySelector('input[aria-label="Value for RowThreshold"]')])
    type('Value for RowThreshold', '6')
    expect(toasts()).toEqual([])
  })

  it.each([
    ['variable', 'Variable Name', 'Delete Variable User::BatchDate', { ...variables, variables: [variables.variables[0]!, { ...variables.variables[1]!, id: '1', dtsId: '{1}' }] }, 'BatchDate', 'RowThreshold', (snapshot: unknown) => createElement(VariablesDock, { projectId: 'p', packageId: 'pkg', packageName: 'LoadSales', loadVariables: async () => snapshot as SsisPackageVariablesSnapshot, saveVariables: async () => snapshot as SsisPackageVariablesSnapshot })],
    ['parameter', 'Parameter Name', 'Delete Parameter BatchName', { ...batchParams, parameters: [batchParams.parameters[0]!, { ...batchParams.parameters[0]!, name: 'BatchSize' }] }, 'BatchName', 'BatchSize', (snapshot: unknown) => createElement(ProjectParamsTab, { projectId: 'p', projectName: 'SalesEtl', loadParams: async () => snapshot as SsisProjectParamsSnapshot, saveParams: async () => snapshot as SsisProjectParamsSnapshot, setSecret: async () => true })]
  ])('edits and deletes one %s of two that a file holds with one id', async (_kind, label, remove, snapshot, first, second, element) => {
    const { host, type } = await mount(element(snapshot))
    const names = () => [...host.querySelectorAll<HTMLInputElement>(`input[aria-label^="${label}"]`)].map(input => input.value)
    type(`${label} ${second}`, 'Changed')
    expect(names()).toEqual([first, 'Changed'])
    act(() => host.querySelector<HTMLButtonElement>(`button[aria-label="${remove}"]`)!.click())
    expect(names()).toEqual(['Changed'])
  })

  it('puts the cursor in the empty name of a parameter when a save by key is refused', async () => {
    let saveByKey!: () => Promise<boolean>
    const saveParams = vi.fn(async () => batchParams)
    const store = new ProjectParamsSessionStore({ loadParams: async () => batchParams, saveParams, setSecret: async () => true, registerDirtyDocument: (_doc, save) => { saveByKey = save; return { dispose() {} } }, markDocumentClean() {} })
    cleanups.push(() => store.dispose())
    const { host, type } = await mount(createElement(ProjectParamsTab, { projectId: 'p', projectName: 'SalesEtl', loadParams: async () => batchParams, saveParams, setSecret: async () => true, sessionStore: store }))
    type('Parameter Name BatchName', '')
    expect(document.activeElement).toBe(document.body)
    const scrolled: Element[] = []
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { if (this.matches('input')) scrolled.push(this) })
    cleanups.push(() => vi.restoreAllMocks())
    const field = host.querySelector('input[aria-invalid="true"]')
    await act(async () => { expect(await saveByKey()).toBe(false) })
    expect([document.activeElement, scrolled]).toEqual([field, [field]])
    // Scrolled away since, it has the focus already, which brings nothing back by itself.
    await act(async () => { expect(await saveByKey()).toBe(false) })
    expect([document.activeElement, scrolled]).toEqual([field, [field, field]])
  })

  const oneVariable = { ...variables, variables: [variables.variables[0]!] } as SsisPackageVariablesSnapshot
  it.each([
    ['variable', 'Delete Variable User::BatchDate', 'Save', (load: () => Promise<never>, save: () => Promise<never>, onConfirmDirtyReload: () => Promise<boolean>) => createElement(VariablesDock, { projectId: 'p', packageId: 'pkg', packageName: 'LoadSales', loadVariables: load, saveVariables: save, onConfirmDirtyReload }), oneVariable],
    ['parameter', 'Delete Parameter BatchName', 'Save Changes', (load: () => Promise<never>, save: () => Promise<never>, onConfirmDirtyReload: () => Promise<boolean>) => createElement(ProjectParamsTab, { projectId: 'p', projectName: 'SalesEtl', loadParams: load, saveParams: save, setSecret: async () => true, onConfirmDirtyReload }), batchParams]
  ])('offers no Retry that would read the last deleted %s back when saving fails', async (_kind, remove, saveLabel, element, snapshot) => {
    const load = vi.fn(async () => snapshot as never), save = vi.fn(async (): Promise<never> => { throw new Error('Access is denied.') })
    const { host, press, button } = await mount(element(load, save, async () => false))
    act(() => host.querySelector<HTMLButtonElement>(`button[aria-label="${remove}"]`)!.click())
    await press(saveLabel)
    expect(save).toHaveBeenCalledTimes(1)
    expect(toasts()).toEqual([{ severity: 'error', message: expect.stringContaining('Access is denied.') }])
    expect([host.querySelector('.inline-error'), button('Retry')]).toEqual([null, undefined])
    // Saving again is still there, and nothing was read over the change.
    expect(button(saveLabel).disabled).toBe(false)
    expect([load.mock.calls.length, host.querySelectorAll('tbody input').length]).toEqual([1, 0])
  })

  it('keeps a failed save in one toast while the document is in front, until it is dismissed', async () => {
    const saveVariables = async () => { throw new Error('The package is read-only.') }
    const { type, press, unmount } = await mount(createElement(VariablesDock, { projectId: 'p', packageId: 'pkg', packageName: 'LoadSales', loadVariables: async () => variables, saveVariables }))
    type('Variable Name RowThreshold', 'Rows')
    await press('Save')
    await press('Save')
    expect(toasts().map(toast => toast.message)).toEqual([expect.stringContaining('The package is read-only.')])
    act(() => notifications.dismiss(notifications.getSnapshot().visible[0]!.id))
    await press('Save')
    expect(toasts()).toHaveLength(1)
    unmount()
    expect(toasts()).toEqual([])
  })

  it.each([
    ['variables', () => createElement(VariablesDock, { projectId: 'p', packageId: 'pkg', packageName: 'LoadSales', loadVariables: async () => { throw new Error('The file is in use.') }, saveVariables: async () => variables })],
    ['parameters', () => createElement(ProjectParamsTab, { projectId: 'p', projectName: 'SalesEtl', loadParams: async () => { throw new Error('The file is in use.') }, saveParams: async () => { throw new Error() }, setSecret: async () => true })]
  ])('says in the empty grid that the %s could not be read, not that there are none', async (_name, element) => {
    const { host, button, press } = await mount(element())
    const said = () => host.querySelector('tbody .inline-error [role="alert"]')?.textContent
    expect(said()).toBe('The file is in use.')
    // A row added to what was never read would replace the whole file with it.
    expect([button('Add').disabled, button('Saved').disabled]).toEqual([true, true])
    await press('Add')
    expect(said()).toBe('The file is in use.')
    expect(host.querySelector('tbody')!.textContent).not.toMatch(/No (?:user variables|project parameters)/)
    expect(toasts()).toEqual([])
  })

  it.each([
    ['variables', 'Loading variables…', 'Filter Package Variables', (read: () => Promise<unknown>) => createElement(VariablesDock, { projectId: 'p', packageId: 'pkg', packageName: 'LoadSales', loadVariables: read as never, saveVariables: async () => variables })],
    ['parameters', 'Loading Project.params…', 'Parameter Name BatchName', (read: () => Promise<unknown>) => createElement(ProjectParamsTab, { projectId: 'p', projectName: 'SalesEtl', loadParams: read as never, saveParams: async () => batchParams, setSecret: async () => true })]
  ])('keeps the focus on Retry while the %s are read again, and hands it on once they are there', async (name, loadingText, field, element) => {
    const reads: { resolve: (value: unknown) => void; reject: (error: Error) => void }[] = []
    const { host, button, press } = await mount(element(() => new Promise((resolve, reject) => { reads.push({ resolve, reject }) })), name === 'variables' ? name : undefined)
    const failed = async () => { reads.at(-1)!.reject(new Error('The file is in use.')); await settle() }
    await failed()
    const retry = button('Retry')
    retry.focus()
    await press('Retry')
    expect([reads.length, document.activeElement === retry, retry.getAttribute('aria-disabled'), host.querySelector('.ssis-grid-rereading')!.textContent]).toEqual([2, true, 'true', loadingText])
    await press('Retry')
    expect(reads).toHaveLength(2)
    await failed()
    expect([document.activeElement === retry, retry.getAttribute('aria-disabled'), host.querySelector('.ssis-grid-rereading')!.textContent]).toEqual([true, null, ''])

    await press('Retry')
    reads.at(-1)!.resolve(name === 'variables' ? variables : batchParams)
    await settle()
    expect([document.activeElement?.getAttribute('aria-label'), host.querySelector('.inline-error')]).toEqual([field, null])
  })

  it('keeps the reason within what can be seen of a grid wider than its pane', () => {
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toMatch(/\.ssis-grid-scroll \{ container: ssis-grid \/ inline-size;/)
    expect(css).toMatch(/\.ssis-grid-empty\.is-error > \.inline-error \{[^}]*position: sticky; left: 0; width: 100cqw;/)
  })

  it('shows the message about a name in the top layer, where it neither scrolls the grid nor is cut off by it, until the other workspace covers it', async () => {
    const shown: Element[] = [], scrolled: Element[] = [], proto = HTMLElement.prototype as { showPopover?: () => void }, own = Object.getOwnPropertyDescriptor(proto, 'showPopover')
    Object.defineProperty(proto, 'showPopover', { configurable: true, value(this: Element) { shown.push(this) } })
    cleanups.push(() => { if (own) Object.defineProperty(proto, 'showPopover', own); else delete proto.showPopover })
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { scrolled.push(this) })
    cleanups.push(() => vi.restoreAllMocks())
    const { host, type } = await mount(createElement(VariablesDock, { projectId: 'p', packageId: 'pkg', packageName: 'LoadSales', loadVariables: async () => variables, saveVariables: vi.fn(async () => variables) }))
    host.className = 'workspace-layer'
    act(() => host.querySelector<HTMLInputElement>('input[aria-label="Variable Name RowThreshold"]')!.focus())
    type('Variable Name RowThreshold', 'a]')
    const message = host.querySelector('.ssis-grid-name-field [role="alert"]')!
    expect([message.getAttribute('popover'), shown, scrolled]).toEqual(['manual', [message], []])
    await act(async () => { host.dataset.workspaceHidden = 'true'; await new Promise(resolve => setImmediate(resolve)) })
    expect(message.isConnected).toBe(false)
  })

  it('keeps the message at its name and every refused field, a drop-down too, clear of the sticky header', () => {
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    const rule = (selector: string) => css.split('\n').find(line => line.startsWith(selector + ' {')) ?? ''
    expect(rule('.ssis-studio-grid thead th')).toContain('position: sticky; top: 0; z-index: 2; height: 26px;')
    expect(rule('.ssis-grid-scroll:has(> .ssis-studio-grid)')).toContain('scroll-padding-top: 26px;')
    expect(rule('.ssis-studio-grid [data-row-field][aria-invalid="true"]')).toContain('scroll-margin-block: 30px 4px;')
    expect(rule('.ssis-grid-name-field')).toContain('anchor-scope: --ssis-grid-name;')
    expect(rule('.ssis-grid-name-field > input')).toContain('anchor-name: --ssis-grid-name;')
    expect(rule('.ssis-grid-name-field > .ssis-inline-rename-error')).toMatch(/position: fixed; inset: auto; position-anchor: --ssis-grid-name; position-area: bottom span-right; position-try-fallbacks: flip-block,/)
  })

  it('neither adds to nor saves parameters that were never read', async () => {
    const saveParams = vi.fn(async () => batchParams), registerDirtyDocument = vi.fn(() => ({ dispose() {} }))
    const store = new ProjectParamsSessionStore({ loadParams: async () => { throw new Error('The file is in use.') }, saveParams, setSecret: async () => true, registerDirtyDocument, markDocumentClean() {} })
    cleanups.push(() => store.dispose())
    await store.load('p', 'SalesEtl')
    expect(store.addRow('p')).toBeUndefined()
    store.setProtectionLevel('p', 'ServerStorage')
    expect([store.isDirty('p'), store.get('p')!.error, await store.save('p')]).toEqual([false, 'The file is in use.', false])
    expect([saveParams.mock.calls.length, registerDirtyDocument.mock.calls.length]).toEqual([0, 0])
  })

  it('saves Project.params without a sentence, and says a failure or a secret in a toast', async () => {
    const params: SsisProjectParamsSnapshot = {
      projectKey: 'k', protectionLevel: 'EncryptSensitiveWithPassword', requiresPassword: false, locked: false,
      parameters: [
        { id: '{1}', name: 'BatchName', dataType: 18, dataTypeName: 'String', sensitive: false, required: false, hasValue: true, value: 'Daily', description: '' },
        { id: '{2}', name: 'ApiToken', dataType: 18, dataTypeName: 'String', sensitive: true, required: false, hasValue: false, value: null, description: '' }
      ]
    }
    let fail = false
    const saveParams = async () => { if (fail) throw new Error('Access is denied.'); return params }
    const { host, type, press, button, banners } = await mount(createElement(ProjectParamsTab, { projectId: 'p', projectName: 'SalesEtl', loadParams: async () => params, saveParams, setSecret: async () => true }))
    const table = host.querySelector('.ssis-grid-scroll')!, above = table.previousElementSibling
    type('Parameter Name BatchName', 'Batch')
    await press('Save Changes')
    expect(button('Saved')).toBeDefined()
    expect([toasts(), banners(), table.previousElementSibling === above]).toEqual([[], 0, true])

    fail = true
    type('Parameter Name BatchName', 'Batch')
    await press('Save Changes')
    expect(toasts()).toEqual([{ severity: 'error', message: 'Access is denied.' }])
    type('Parameter Name Batch', 'BatchId')
    expect(toasts()).toEqual([])

    await press('Set Secret')
    act(() => { const input = host.querySelector<HTMLInputElement>('input[type="password"]')!; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'secret'); input.dispatchEvent(new Event('input', { bubbles: true })) })
    act(() => [...host.querySelectorAll('button')].find(each => each.textContent?.trim() === 'Set')!.click())
    await settle()
    expect(toasts()).toEqual([{ severity: 'info', message: 'Staged encrypted secret for $Project::ApiToken. Save Project.params to persist.' }])
    expect([banners(), table.previousElementSibling === above]).toEqual([0, true])
  })

  it("says Env Matrix's failures and outcomes in toasts, and what holds for the whole matrix on a chip in its toolbar", async () => {
    const store = new EnvMatrixSessionStore()
    cleanups.push(() => store.dispose())
    const { host, banners, press } = await mount(createElement(EnvMatrixTab, {
      ...matrixTab, onLoadMatrix: async () => matrix, sessionStore: store
    } as never))
    const chip = host.querySelector('[role="toolbar"] .notices-chip')!
    expect(chip.getAttribute('aria-label')).toBe('2 Matrix Notices, warning')
    // It takes its room from the spacer, not from the buttons after it, and gives up its word before one of them folds.
    expect(chip.compareDocumentPosition(host.querySelector('[role="toolbar"] .ssis-toolbar-grow')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(chip.querySelector('[data-overflow-label="1"]')?.textContent).toBe(' Notices')
    expect(banners()).toBe(0)

    act(() => store.update('p', session => { session.error = 'The catalog did not answer.' }))
    expect(toasts()).toEqual([{ severity: 'error', message: 'The catalog did not answer.' }])
    // It goes with the next change of the queue.
    await press('Select Syncable')
    expect([Object.keys(store.get('p')!.queuedMap).length, toasts()]).toEqual([1, []])
    act(() => store.update('p', session => { session.notice = 'Applied 2 operations.' }))
    expect(toasts()).toEqual([{ severity: 'info', message: 'Applied 2 operations.' }])
    expect(store.get('p')?.notice).toBe('')
    expect(banners()).toBe(0)
  })

  it('says in an empty Env Matrix why it could not be read, and reads it again on Retry without dropping the queue', async () => {
    const store = new EnvMatrixSessionStore()
    cleanups.push(() => store.dispose())
    let fail!: () => void
    const onLoadMatrix = vi.fn(() => new Promise<never>((_resolve, reject) => { fail = () => reject(new Error('No answer.')) }))
    const { host, press } = await mount(createElement(EnvMatrixTab, { ...matrixTab, onLoadMatrix, sessionStore: store } as never))
    const said = () => host.querySelector('tbody .inline-error [role="alert"]')?.textContent
    await press('Select Syncable')
    await act(async () => { host.querySelector<HTMLInputElement>('.ssis-sys-toggle input')!.click() })
    await act(async () => { fail() })
    expect(said()).toBe('SQL-DEV: No answer.')
    expect(host.querySelector('tbody')!.textContent).not.toContain('No parameters')
    expect(toasts()).toEqual([])

    await press('Retry')
    // Being read is not being empty.
    expect([onLoadMatrix.mock.calls.length, said(), host.querySelector('.ssis-grid-rereading')!.textContent]).toEqual([2, 'SQL-DEV: No answer.', 'Loading SSISDB Environment Matrix…'])
    await act(async () => { fail() })
    expect(said()).toBe('SQL-DEV: No answer.')
    expect(Object.keys(store.get('p')!.queuedMap)).toHaveLength(1)

    host.querySelectorAll('button').forEach(each => { if (each.textContent === 'Retry') each.focus() })
    onLoadMatrix.mockResolvedValueOnce(matrix as never)
    await press('Retry')
    expect([said(), document.activeElement?.closest('tbody') !== null, document.activeElement?.tagName]).toEqual([undefined, true, 'INPUT'])
  })

  it('puts a failed Find in Solution in the place of its results, not above them', async () => {
    const result = { matches: [], totalMatches: 0, truncated: false, filesIndexed: 3, filesTruncated: false, timedOut: false, fromCache: false, elapsedMs: 1, lockedProjectsSkipped: [], normalizedSymbol: null, symbolKind: null }
    const { host } = await mount(createElement(SsisSearchDock, {
      mode: 'search', query: '[', categories: [], solutionId: null, projectId: null, workspaces: [], projects: [], caseSensitive: false, wholeWord: false, useRegex: true, symbolKind: 'auto',
      loading: false, error: 'The regular expression is not valid.', result, focusToken: 0, onOptionsChange: () => {}, onRunSearch: () => {}, onNavigate: () => {}, onFindReferencesForSymbol: () => {}
    } as never))
    expect([...host.querySelectorAll('[role="alert"]')].map(alert => [alert.closest('.ssis-search-results') !== null, alert.textContent])).toEqual([[true, 'The regular expression is not valid.']])
    // The matches of the search before it are not its answer.
    expect(host.textContent).not.toContain('No matches found')
  })
})
