// @vitest-environment happy-dom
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
async function mount(element: ReactNode) {
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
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
  return { host, button, type, press, unmount, banners: () => host.querySelectorAll('.ssis-inline-banner, [role="alert"]').length }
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

describe('a grid document of SSIS Studio', () => {
  it('marks two variables of one name, says it in a toast with the name of the scope, and takes it back with the next edit', async () => {
    const saveVariables = vi.fn(async () => variables)
    const { host, type, press, banners, unmount } = await mount(createElement(VariablesDock, { projectId: 'p', packageId: 'pkg', packageName: 'LoadSales', loadVariables: async () => variables, saveVariables }))
    const marked = () => [...host.querySelectorAll<HTMLInputElement>('input[aria-invalid="true"]')].map(input => input.closest('tr')!.querySelector('select')!.selectedOptions[0]!.textContent + '.' + input.value)
    // The same name in another scope is no duplicate.
    expect(marked()).toEqual([])
    type('Variable name RowThreshold', 'batchdate')
    expect(marked()).toEqual(['LoadSales.BatchDate', 'LoadSales.batchdate'])
    expect(toasts()).toEqual([])

    await press('Save')
    expect(saveVariables).not.toHaveBeenCalled()
    const message = 'There is more than one variable User::BatchDate in the scope LoadSales. Rename or remove all but one.'
    expect(toasts()).toEqual([{ severity: 'error', message }])
    expect(document.activeElement).toBe(host.querySelector('input[aria-invalid="true"]'))
    expect(host.querySelector<HTMLInputElement>('input[aria-invalid="true"]')!.title).toBe(message)
    expect(banners()).toBe(0)

    type('Variable name batchdate', 'BatchEnd')
    expect([marked(), toasts()]).toEqual([[], []])
    await press('Save')
    expect(saveVariables).toHaveBeenCalledTimes(1)
    unmount()
  })

  it.each([
    ['variable', 'Variable name RowThreshold', 'Variable name ', 'Filter package variables', 'Save', (save: () => Promise<never>) => createElement(VariablesDock, { projectId: 'p', packageId: 'pkg', packageName: 'LoadSales', loadVariables: async () => variables, saveVariables: save })],
    ['parameter', 'Parameter name BatchName', 'Parameter name ', 'Filter project parameters', 'Save Changes', (save: () => Promise<never>) => createElement(ProjectParamsTab, { projectId: 'p', projectName: 'SalesEtl', loadParams: async () => batchParams, saveParams: save, setSecret: async () => true })]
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

  it('keeps a failed save in one toast while the document is in front, until it is dismissed', async () => {
    const saveVariables = async () => { throw new Error('The package is read-only.') }
    const { type, press, unmount } = await mount(createElement(VariablesDock, { projectId: 'p', packageId: 'pkg', packageName: 'LoadSales', loadVariables: async () => variables, saveVariables }))
    type('Variable name RowThreshold', 'Rows')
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
    const { host } = await mount(element())
    expect(host.querySelector('tbody .inline-error [role="alert"]')?.textContent).toBe('The file is in use.')
    expect(host.querySelector('tbody')!.textContent).not.toMatch(/No (?:user variables|project parameters)/)
    expect(toasts()).toEqual([])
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
    type('Parameter name BatchName', 'Batch')
    await press('Save Changes')
    expect(button('Saved')).toBeDefined()
    expect([toasts(), banners(), table.previousElementSibling === above]).toEqual([[], 0, true])

    fail = true
    type('Parameter name BatchName', 'Batch')
    await press('Save Changes')
    expect(toasts()).toEqual([{ severity: 'error', message: 'Access is denied.' }])
    type('Parameter name Batch', 'BatchId')
    expect(toasts()).toEqual([])

    await press('Set Secret')
    act(() => { const input = host.querySelector<HTMLInputElement>('input[type="password"]')!; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'secret'); input.dispatchEvent(new Event('input', { bubbles: true })) })
    act(() => [...host.querySelectorAll('button')].find(each => each.textContent?.trim() === 'Set')!.click())
    await settle()
    expect(toasts()).toEqual([{ severity: 'info', message: 'Staged encrypted secret for $Project::ApiToken. Save Project.params to persist.' }])
    expect([banners(), table.previousElementSibling === above]).toEqual([0, true])
  })

  it("says Env Matrix's failures and outcomes in toasts, and what holds for the whole matrix on a chip in its toolbar", async () => {
    const key = makeServerColumnKey('c1', 'Finance', 'Dev', 'Finance', 'SalesEtl')
    const matrix = {
      catalogAvailable: true, projectExists: true, folderName: 'Finance', projectName: 'SalesEtl', warnings: ['The catalog has another version of the project.'], windowsAuthBlocked: true,
      environments: [], folders: [], columns: [{ columnId: 'Finance/Dev', folderName: 'Finance', environmentName: 'Dev', displayLabel: 'Dev', isReferenced: true, referenceType: 'R', referenceId: 1, existsInCatalog: true, variableCount: 0 }], rows: [],
      summary: {}
    } as unknown as SsisEnvMatrixLoadView
    const store = new EnvMatrixSessionStore()
    cleanups.push(() => store.dispose())
    const { host, banners } = await mount(createElement(EnvMatrixTab, {
      projectId: 'p', projectName: 'SalesEtl', trusted: true, connections: [{ id: 'c1', server: 'SQL-DEV', displayName: 'SQL-DEV', database: 'SSISDB', serverVersion: '16.0', generation: 1, options: { server: 'SQL-DEV', database: 'SSISDB', authentication: 'sql', trustServerCertificate: true } }],
      initialColumns: [{ key, connectionId: 'c1', serverLabel: 'SQL-DEV', folderName: 'Finance', environmentName: 'Dev', projectFolderName: 'Finance', projectName: 'SalesEtl' }],
      initialResultsByGroup: { [makeLoadGroupKey('c1', 'Finance', 'SalesEtl')]: matrix },
      onLoadMatrix: async () => matrix, sessionStore: store
    } as never))
    const chip = host.querySelector('[role="toolbar"] .notices-chip')!
    expect(chip.getAttribute('aria-label')).toBe('2 Matrix Notices, warning')
    expect(banners()).toBe(0)

    act(() => store.update('p', session => { session.error = 'The catalog did not answer.' }))
    expect(toasts()).toEqual([{ severity: 'error', message: 'The catalog did not answer.' }])
    act(() => store.update('p', session => { session.error = ''; session.notice = 'Applied 2 operations.' }))
    expect(toasts()).toEqual([{ severity: 'info', message: 'Applied 2 operations.' }])
    expect(store.get('p')?.notice).toBe('')
    expect(banners()).toBe(0)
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
