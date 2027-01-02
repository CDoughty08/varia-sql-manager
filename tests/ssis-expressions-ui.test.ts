// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openExpressionEditor, registerExpressionEditorHook, type SsisExpressionEditorRequest, type SsisExpressionRequestScope, type SsisExpressionVariableRef } from '../src/shared/ssis-studio/expression-hook'
import {
  ssisEvaluateExpressionSchema,
  ssisExpressionLimits,
  ssisSavePackageVariablesSchema,
  ssisSaveProjectParamsSchema,
  tokenizeSsisExpressionForHighlight,
  type SsisEvaluateExpressionInput,
  type SsisEvaluateExpressionResult,
  type SsisPackageVariablesSnapshot,
  type SsisProjectParamSaveItem,
  type SsisProjectParamsSnapshot,
  type SsisVariableSaveItem
} from '../src/shared/ssis-studio/expressions'
import { expressionOverrides } from '../src/shared/ssis-studio/expression-overrides'
import { ssisProjectParamType, ssisVariableType } from '../src/shared/ssis-studio/data-types'
import { expressionVariableRefs, nearestScopeId, removedVariables, scopeItemsAround, scopePosition, type SsisExpressionScope } from '../src/shared/ssis-studio/expression-scope'
import { validateSsisName } from '../src/shared/ssis-studio/variable-validation'
import { ProjectParamsSessionStore } from '../src/renderer/src/ssis-studio/params/ProjectParamsSessionStore'
import type { SsisEventHandlerDto, SsisExecutableDto, SsisPackageGraphDto } from '../src/shared/ssis-studio/graph'
import { reparentExecutables, type PackageDesignerModel } from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import { createPackageLivePropertySource } from '../src/renderer/src/ssis-studio/properties/package-live-source'
import { SsisPropertiesStore } from '../src/renderer/src/ssis-studio/properties/properties-store'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import ExpressionEditorModal from '../src/renderer/src/ssis-studio/ExpressionEditorModal'
import ProjectParamsTab from '../src/renderer/src/ssis-studio/ProjectParamsTab'
import VariablesDock from '../src/renderer/src/ssis-studio/VariablesDock'
import { gridExpressionScope } from '../src/renderer/src/ssis-studio/variables/variable-previews'
import { VariablesSessionStore, type EditableVariableRow } from '../src/renderer/src/ssis-studio/variables/VariablesSessionStore'
import { packageLinks } from './fixtures/package-links'

vi.mock('../src/renderer/src/PaneMenuButton', () => ({ default: () => null }))

const cleanups: (() => void)[] = []
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.innerHTML = ''
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function mount(element: ReturnType<typeof createElement>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => { root.render(element) })
  cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
  return host
}

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('PR 2B schemas & tokenizer', () => {
  it('refuses plaintext values on sensitive parameters and variables in zod schemas', () => {
    const projectId = '11111111-1111-4111-8111-111111111111'
    const packageId = '22222222-2222-4222-8222-222222222222'

    const badParam = ssisSaveProjectParamsSchema.safeParse({
      projectId,
      parameters: [{
        name: 'ApiKey',
        dataType: 18,
        sensitive: true,
        required: true,
        value: 'SHOULD_BE_REJECTED',
        clearSecret: false,
        description: ''
      }]
    })
    expect(badParam.success).toBe(false)

    const okParam = ssisSaveProjectParamsSchema.safeParse({
      projectId,
      parameters: [{
        name: 'ApiKey',
        dataType: 18,
        sensitive: true,
        required: true,
        clearSecret: false,
        description: ''
      }]
    })
    expect(okParam.success).toBe(true)

    const badSysVar = ssisSavePackageVariablesSchema.safeParse({
      projectId,
      packageId,
      variables: [{
        scopeId: 'Package',
        namespace: 'System',
        name: 'PackageName',
        dataType: 8,
        value: 'Tampered',
        sensitive: false,
        clearSecret: false,
        readOnly: true,
        raiseChangedEvent: false,
        evaluateAsExpression: false,
        expression: ''
      }]
    })
    expect(badSysVar.success).toBe(false)

    const tooLongExpr = ssisEvaluateExpressionSchema.safeParse({
      expression: 'a'.repeat(4_001)
    })
    expect(tooLongExpr.success).toBe(false)

    // Unsupported dataType codes are rejected by strict zod schemas (#12)
    const badParamType = ssisSaveProjectParamsSchema.safeParse({
      projectId,
      parameters: [{
        name: 'BadType',
        dataType: 99,
        sensitive: false,
        required: false,
        value: 'x',
        clearSecret: false,
        description: ''
      }]
    })
    expect(badParamType.success).toBe(false)

    const badVarType = ssisSavePackageVariablesSchema.safeParse({
      projectId,
      packageId,
      variables: [{
        scopeId: 'Package',
        namespace: 'User',
        name: 'BadVarType',
        dataType: 99,
        value: 'x',
        sensitive: false,
        clearSecret: false,
        readOnly: false,
        raiseChangedEvent: false,
        evaluateAsExpression: false,
        expression: ''
      }]
    })
    expect(badVarType.success).toBe(false)
  })

  it('tokenizes SSIS variables, casts, functions, strings, numbers, and keywords accurately', () => {
    const segs = tokenizeSsisExpressionForHighlight('REPLACENULL((DT_WSTR, 10)@[$Project::BatchDate], "2026-12-03") + [Col] == NULL')
    expect(segs.some(s => s.kind === 'fn' && s.text === 'REPLACENULL')).toBe(true)
    expect(segs.some(s => s.kind === 'type' && s.text === 'DT_WSTR')).toBe(true)
    expect(segs.some(s => s.kind === 'var' && s.text === '@[$Project::BatchDate]')).toBe(true)
    expect(segs.some(s => s.kind === 'str' && s.text === '"2026-12-03"')).toBe(true)
    expect(segs.some(s => s.kind === 'col' && s.text === '[Col]')).toBe(true)
    expect(segs.some(s => s.kind === 'kw' && s.text === 'NULL')).toBe(true)
  })
})

describe('ProjectParamsTab', () => {
  it('renders masked sensitive parameters, routes secret edits strictly through setSecret, and never sends secret text in saveParams', async () => {
    const snapshot: SsisProjectParamsSnapshot = {
      projectKey: 'proj-key',
      protectionLevel: 'EncryptSensitiveWithPassword',
      requiresPassword: true,
      locked: false,
      parameters: [
        { id: '{1}', name: 'TargetBatchDate', dataType: 18, dataTypeName: 'String', sensitive: false, required: true, hasValue: true, value: '2026-12-03', description: 'Batch date' },
        { id: '{2}', name: 'ApiKey', dataType: 18, dataTypeName: 'String', sensitive: true, required: true, hasValue: true, value: null, description: 'Partner key' }
      ]
    }
    const loadParams = vi.fn(async (_projectId: string) => snapshot)
    const saveParams = vi.fn(async (_input: { readonly projectId: string; readonly parameters: readonly SsisProjectParamSaveItem[] }) => snapshot)
    const setSecret = vi.fn(async (_input: { readonly projectId: string; readonly slotKind: 'projectParam'; readonly ownerId: string; readonly secretName: string; readonly value: string }) => true)
    const onDirtyChange = vi.fn((_dirty: boolean, _save: () => Promise<boolean>, _revision?: number) => {})

    const host = mount(createElement(ProjectParamsTab, {
      projectId: 'proj-1',
      projectName: 'RetailDW',
      loadParams,
      saveParams,
      setSecret,
      onDirtyChange
    }))

    await act(async () => { await Promise.resolve() })

    expect(host.textContent).toContain('$Project::')
    expect(host.textContent).toContain('Masked (has value)')
    expect(host.textContent).toContain('Required')
    // Defaults to Design Defaults (Local) — zero hardcoded RetailDW mock overrides
    expect(host.textContent).toContain('(Design default)')
    expect(host.textContent).not.toContain('RetailDW_Prod')
    // A narrow bar cuts the list, so its tooltip names the choice
    const presetSelect = host.querySelector<HTMLSelectElement>('select[aria-label="SSISDB Environment Override Preview"]')!
    expect(presetSelect.title).toBe('Design Defaults (Local)')
    act(() => { presetSelect.value = 'simulated'; presetSelect.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(presetSelect.title).toBe('Preview Env Bindings (Simulated)')
    act(() => { presetSelect.value = 'none'; presetSelect.dispatchEvent(new Event('change', { bubbles: true })) })

    // Toggling Sensitive off then back on preserves existing persisted secret state (#6)
    const sensToggle = host.querySelector<HTMLInputElement>('input[aria-label="Sensitive toggle for ApiKey"]')!
    act(() => { sensToggle.click() })
    expect(host.textContent).not.toContain('Masked (has value)')
    act(() => { sensToggle.click() })
    expect(host.textContent).toContain('Masked (has value)')

    // Click Replace on ApiKey -> enter write-only secret -> click Set
    const replaceBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Replace')!
    expect(replaceBtn).toBeTruthy()
    act(() => { replaceBtn.click() })

    const secretInput = host.querySelector<HTMLInputElement>('input[type="password"]')!
    expect(secretInput).toBeTruthy()
    act(() => { setInputValue(secretInput, 'NEW_WRITE_ONLY_SECRET_42') })

    const setBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Set')!
    await act(async () => { setBtn.click(); await Promise.resolve() })

    expect(setSecret).toHaveBeenCalledWith({
      projectId: 'proj-1',
      slotKind: 'projectParam',
      ownerId: 'Project.params',
      secretName: 'ApiKey',
      value: 'NEW_WRITE_ONLY_SECRET_42'
    })
    // Secret input is closed & plaintext never lingers in DOM
    expect(host.textContent).not.toContain('NEW_WRITE_ONLY_SECRET_42')
    expect(host.textContent).toContain('Staged (write-only)')

    // Adding a new sensitive param, staging its secret, then renaming it before Save sends previousName (#6)
    const addBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Add Parameter'))!
    act(() => { addBtn.click() })
    const newSensToggle = host.querySelector<HTMLInputElement>('input[aria-label="Sensitive toggle for NewParam_1"]')!
    act(() => { newSensToggle.click() })
    const setSecretBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Set Secret')!
    act(() => { setSecretBtn.click() })
    const newSecretInput = host.querySelector<HTMLInputElement>('input[aria-label="New Secret Value for NewParam_1"]')!
    act(() => { setInputValue(newSecretInput, 'NEW_PARAM_SECRET') })
    const confirmNewSetBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Set')!
    await act(async () => { confirmNewSetBtn.click(); await Promise.resolve() })
    const newNameInput = host.querySelector<HTMLInputElement>('input[aria-label="Parameter Name NewParam_1"]')!
    act(() => { setInputValue(newNameInput, 'RenamedSecretParam') })

    // Verify dirty revision incremented across consecutive edits (#10)
    const dirtyRevisions = onDirtyChange.mock.calls.filter(c => c[0] === true).map(c => c[2] ?? 0)
    expect(dirtyRevisions.length).toBeGreaterThanOrEqual(2)
    expect(dirtyRevisions[dirtyRevisions.length - 1]).toBeGreaterThan(dirtyRevisions[0]!)

    // Save Project.params -> verify sensitive row value is omitted and previousName is carried for renamed staged param
    const saveBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Save Changes'))!
    await act(async () => { saveBtn.click(); await Promise.resolve() })

    expect(saveParams).toHaveBeenCalledTimes(1)
    const savedPayload = saveParams.mock.calls[0]![0]
    const apiKeyItem = savedPayload.parameters.find(p => p.name === 'ApiKey')
    expect(apiKeyItem?.value).toBeUndefined()
    const renamedItem = savedPayload.parameters.find(p => p.name === 'RenamedSecretParam')
    expect(renamedItem?.previousName).toBe('NewParam_1')
    expect(renamedItem?.value).toBeUndefined()
    expect(JSON.stringify(savedPayload)).not.toContain('NEW_WRITE_ONLY_SECRET_42')
    expect(JSON.stringify(savedPayload)).not.toContain('NEW_PARAM_SECRET')
  })
})

describe('Project.params of a project that keeps secrets out of its files', () => {
  it.each(['DontSaveSensitive', 'ServerStorage'] as const)('says so on the value, after Set Secret and after saving (%s)', async protectionLevel => {
    const snapshot = (hasSecret: boolean): SsisProjectParamsSnapshot => ({
      projectKey: 'proj-key', protectionLevel, requiresPassword: false, locked: false,
      parameters: [
        { id: '{1}', name: 'BatchName', dataType: 18, dataTypeName: 'String', sensitive: false, required: false, hasValue: true, value: 'Daily', description: '' },
        { id: '{2}', name: 'ApiToken', dataType: 18, dataTypeName: 'String', sensitive: true, required: false, hasValue: hasSecret, value: null, description: '' }
      ]
    })
    const notify = vi.fn(), setSecret = async () => true, saveParams = async () => snapshot(true), loadParams = async () => snapshot(false)
    const store = new ProjectParamsSessionStore({ loadParams, saveParams, setSecret, registerDirtyDocument: () => ({ dispose: () => {} }), markDocumentClean: () => {}, notify })
    cleanups.push(() => store.disposeAll())
    const host = mount(createElement(ProjectParamsTab, { projectId: 'proj-1', projectName: 'SalesEtl', loadParams, saveParams, setSecret, sessionStore: store }))
    await act(async () => { await Promise.resolve() })
    const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim().startsWith(label))!
    const secret = () => host.querySelector<HTMLElement>('.ssis-secret-cell > .ssis-pill')!
    expect(secret().textContent).toBe('Unset')

    act(() => { button('Set Secret').click() })
    act(() => { setInputValue(host.querySelector<HTMLInputElement>('input[type="password"]')!, 'S3CRET') })
    await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Set')!.click(); await Promise.resolve() })
    expect(secret().textContent).toBe('Has value, not saved to file')
    expect(secret().title).toBe(`Kept only while the project is open. ${protectionLevel} does not write secrets to the file.`)
    expect(store.get('proj-1')?.notice).toContain(`${protectionLevel} does not write secrets to the file.`)

    await act(async () => { button('Save').click(); await Promise.resolve() })
    expect(notify.mock.calls).toEqual([[{ key: 'ssis:params-saved:proj-1', severity: 'info', message: `Saved 2 parameters. 1 secret was not written, because the protection level is ${protectionLevel}.` }]])
    expect(secret().textContent).toBe('Has value, not saved to file')
    expect(store.get('proj-1')?.notice).toBe('')

    // With no secret left there is nothing to say.
    act(() => { host.querySelector<HTMLButtonElement>('button[aria-label="Clear Secret for ApiToken"]')!.click() })
    await act(async () => { button('Save').click(); await Promise.resolve() })
    expect(notify).toHaveBeenCalledTimes(1)
  })
})

const varsSnapshot: SsisPackageVariablesSnapshot = {
  packageName: 'DailyWarehouseLoad',
  protectionLevel: 'DontSaveSensitive',
  scopes: [
    { id: 'Package', name: 'DailyWarehouseLoad', kind: 'package', path: 'DailyWarehouseLoad', parentScopeId: null },
    { id: 'Package\\Seq', name: 'Load Sequence', kind: 'container', path: 'DailyWarehouseLoad / Load Sequence', parentScopeId: 'Package' },
    { id: 'Package\\OtherSeq', name: 'Sibling Sequence', kind: 'container', path: 'DailyWarehouseLoad / Sibling Sequence', parentScopeId: 'Package' },
    { id: 'Package\\Seq\\DF', name: 'Transform Sales', kind: 'dataFlow', path: 'DailyWarehouseLoad / Load Sequence / Transform Sales', parentScopeId: 'Package\\Seq' }
  ],
  variables: [
    {
      id: 'v1', dtsId: '{V1}', scopeId: 'Package', scopeName: 'DailyWarehouseLoad', scopeKind: 'package',
      namespace: 'User', name: 'StagingRowCount', dataType: 3, dataTypeName: 'Int32', ssisType: 'DT_I4',
      value: '142800', hasValue: true, sensitive: false, readOnly: false, raiseChangedEvent: false,
      evaluateAsExpression: false, expression: '', evaluatedPreview: '142800', evaluationError: null
    },
    {
      id: 'v2', dtsId: '{V2}', scopeId: 'Package\\Seq', scopeName: 'Load Sequence', scopeKind: 'container',
      namespace: 'User', name: 'ArchivePath', dataType: 8, dataTypeName: 'String', ssisType: 'DT_WSTR(4000)',
      value: '', hasValue: false, sensitive: false, readOnly: false, raiseChangedEvent: false,
      evaluateAsExpression: true, expression: '"\\\\archive\\\\" + @[$Project::TargetBatchDate]',
      evaluatedPreview: '\\archive\\2026-12-03', evaluationError: null
    },
    {
      id: 'v3', dtsId: '{V3}', scopeId: 'Package\\OtherSeq', scopeName: 'Sibling Sequence', scopeKind: 'container',
      namespace: 'User', name: 'SiblingSecretVar', dataType: 8, dataTypeName: 'String', ssisType: 'DT_WSTR(4000)',
      value: 'sibling-only', hasValue: true, sensitive: false, readOnly: false, raiseChangedEvent: false,
      evaluateAsExpression: false, expression: '', evaluatedPreview: 'sibling-only', evaluationError: null
    }
  ],
  systemVariables: [
    { name: 'PackageName', dataTypeName: 'String', ssisType: 'DT_WSTR(260)', previewValue: 'DailyWarehouseLoad', description: 'Package name' }
  ],
  projectParameters: [
    { name: 'TargetBatchDate', dataTypeName: 'String', ssisType: 'DT_WSTR(4000)', sensitive: false, previewValue: '2026-12-03' }
  ],
  packageParameters: []
}

describe('VariablesDock', () => {
  it('saves user variables without resending system rows and lets the handler change only Propagate', async () => {
    const packageId = '22222222-2222-4222-8222-222222222222'
    const handler = { id: 'Package.EventHandlers[OnError]', kind: 'eventHandler' as const, name: 'OnError', path: 'DailyWarehouseLoad / OnError' }
    const variable = varsSnapshot.variables[0]!
    const propagate = {
      ...variable, id: 'prop', dtsId: '{PROP}', scopeId: handler.id, scopeName: handler.name, scopeKind: handler.kind,
      namespace: 'System', name: 'Propagate', dataType: 11, dataTypeName: 'Boolean', ssisType: 'DT_BOOL',
      value: '-1', evaluatedPreview: '-1'
    }
    const other = { ...propagate, id: 'code', dtsId: '{CODE}', name: 'ErrorCode', dataType: 3, dataTypeName: 'Int32', ssisType: 'DT_I4', value: '42', evaluatedPreview: '42' }
    const snapshot = { ...varsSnapshot, scopes: [...varsSnapshot.scopes, handler], variables: [propagate, other, variable] }
    const saveVariables = vi.fn(async (input: { variables: readonly SsisVariableSaveItem[] }) => ({
      ...snapshot, variables: snapshot.variables.map(v => {
        const update = input.variables.find(item => item.name === v.name)
        return update ? { ...v, value: update.value ?? '', evaluatedPreview: update.value ?? '' } : v
      })
    }))
    const host = mount(createElement(VariablesDock, {
      packageId, packageName: snapshot.packageName, loadVariables: async () => snapshot, saveVariables
    }))
    await act(async () => { await Promise.resolve() })
    const save = async () => {
      await act(async () => { host.querySelector<HTMLButtonElement>('button[title="Save Variables"]')!.click() })
      const sent = saveVariables.mock.calls.at(-1)![0]
      expect(ssisSavePackageVariablesSchema.safeParse(sent).success).toBe(true)
      return sent.variables
    }
    expect(host.querySelector('tr[data-var-name="System::Propagate"]')).toBeNull()
    act(() => setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="Value for StagingRowCount"]')!, '7'))
    expect((await save()).map(row => row.name)).toEqual(['StagingRowCount'])
    const show = host.querySelector<HTMLInputElement>('input[aria-label="Show System variables"]')!
    act(() => { show.click() })
    const row = host.querySelector('tr[data-var-name="System::Propagate"]')!
    expect(row.querySelector('input,button')).toBeNull()
    expect(row.querySelectorAll('select')).toHaveLength(1)
    expect(row.querySelector('td:nth-child(6)')!.textContent).toBe('True')
    expect(host.querySelector('tr[data-var-name="System::ErrorCode"]')!.querySelector('input,select,button')).toBeNull()
    act(() => {
      const value = row.querySelector('select')!
      value.value = 'False'
      value.dispatchEvent(new Event('change', { bubbles: true }))
      show.click()
    })
    const changes = await save()
    expect(changes).toHaveLength(2)
    expect(changes[0]).toMatchObject({ name: 'Propagate', namespace: 'System', value: 'False', scopeId: handler.id })
    for (const patch of [{ dataType: 8 }, { readOnly: true }, { name: 'Other' }, { sensitive: true }, { expression: 'TRUE', evaluateAsExpression: true }]) {
      expect(ssisSavePackageVariablesSchema.safeParse({ packageId, variables: [{ ...changes[0], ...patch }] }).success).toBe(false)
    }
    act(() => setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="Value for StagingRowCount"]')!, '8'))
    expect((await save()).map(item => item.name)).toEqual(['StagingRowCount'])
  })

  it('lands on the variable a problem names, also when the filters hide it', async () => {
    const store = new VariablesSessionStore({ loadVariables: async () => varsSnapshot, saveVariables: async () => varsSnapshot, registerDirtyDocument: () => ({ dispose: () => {} }), markDocumentClean: () => {} })
    cleanups.push(() => store.dispose())
    await store.bindTarget({ projectId: 'proj-1', packageId: 'pkg-1', packageName: 'DailyWarehouseLoad' })
    store.revealVariable('pkg-1', 'User::StagingRowCount')
    const host = mount(createElement(VariablesDock, { projectId: 'proj-1', packageId: 'pkg-1', packageName: 'DailyWarehouseLoad', sessionStore: store, loadVariables: async () => varsSnapshot, saveVariables: async () => varsSnapshot }))
    const named = () => host.ownerDocument.activeElement?.getAttribute('aria-label')
    await act(async () => { await Promise.resolve() })
    expect(named()).toBe('Variable Name StagingRowCount')

    act(() => { store.setFilter('pkg-1', 'archive'); store.setScopeFilter('pkg-1', 'kind:container') })
    expect(host.querySelector('input[aria-label="Variable Name StagingRowCount"]')).toBeNull()
    // One the filters already show leaves them alone.
    act(() => store.revealVariable('pkg-1', 'User::ArchivePath'))
    expect([named(), store.get('pkg-1')!.filter]).toEqual(['Variable Name ArchivePath', 'archive'])
    act(() => store.revealVariable('pkg-1', 'User::StagingRowCount'))
    expect([named(), store.get('pkg-1')!.filter, store.get('pkg-1')!.scopeFilter]).toEqual(['Variable Name StagingRowCount', '', 'all'])

    // The same one again, from elsewhere; what is typed next stays.
    act(() => (document.activeElement as HTMLElement).blur())
    act(() => store.revealVariable('pkg-1', 'User::StagingRowCount'))
    expect(named()).toBe('Variable Name StagingRowCount')
    act(() => (document.activeElement as HTMLElement).blur())
    act(() => { store.setFilter('pkg-1', 'archive') })
    expect([named(), store.get('pkg-1')!.filter]).toEqual([null, 'archive'])
  })

  it('filters by scope, toggles System:: vars, and invokes the PR 2A expression-hook seam on fx click', async () => {
    const loadVariables = vi.fn(async (_projectId: string | undefined, _packageId: string) => varsSnapshot)
    const saveVariables = vi.fn(async (_input: { readonly projectId?: string; readonly packageId: string; readonly variables: readonly SsisVariableSaveItem[] }) => varsSnapshot)
    const evaluateExpression = vi.fn(async (_input: SsisEvaluateExpressionInput): Promise<SsisEvaluateExpressionResult> => ({
      valid: true,
      resultType: 'DT_WSTR(4000)',
      resultValue: '\\new\\2026-12-03',
      isNull: false,
      tokens: [],
      diagnostics: [],
      referencedVariables: []
    }))
    const exprHook = vi.fn(async (_req: SsisExpressionEditorRequest) => ({ accepted: true, expression: '"\\\\new\\\\" + @[$Project::TargetBatchDate]' }))
    cleanups.push(registerExpressionEditorHook(exprHook))

    const host = mount(createElement(VariablesDock, {
      projectId: 'proj-1',
      packageId: 'pkg-1',
      packageName: 'DailyWarehouseLoad.dtsx',
      loadVariables,
      saveVariables,
      evaluateExpression
    }))

    await act(async () => { await Promise.resolve() })

    expect(host.querySelector<HTMLInputElement>('input[aria-label="Variable Name StagingRowCount"]')?.value).toBe('StagingRowCount')
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Variable Name ArchivePath"]')?.value).toBe('ArchivePath')
    expect(host.textContent).not.toContain('PackageName')

    // Filter to Container scope -> hides Package-scoped StagingRowCount and keeps Container-scoped ArchivePath
    const scopeSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Filter Variables by Scope"]')!
    expect(scopeSelect.title).toMatch(/^All Scopes \d+$/)
    act(() => {
      scopeSelect.value = 'kind:container'
      scopeSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(scopeSelect.title).toBe('Containers')
    expect(host.querySelector('input[aria-label="Variable Name StagingRowCount"]')).toBeNull()
    expect(host.querySelector('input[aria-label="Variable Name ArchivePath"]')).not.toBeNull()

    // Reset scope filter to all
    act(() => {
      scopeSelect.value = 'all'
      scopeSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })

    // Toggle System:: variables on
    const sysCheckbox = host.querySelector<HTMLInputElement>('input[aria-label="Show System variables"]')!
    act(() => { sysCheckbox.click() })
    expect(host.textContent).toContain('PackageName')
    expect(host.textContent).toContain('read-only')

    // Click inline fx button -> opens expression hook with scopeId + ancestor-only refs, evaluates preview without auto-saving (#2, #7)
    const fxBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Edit Expression for User::ArchivePath"]')!
    await act(async () => { fxBtn.click(); await Promise.resolve(); await Promise.resolve() })
    expect(exprHook).toHaveBeenCalledTimes(1)
    const hookReq = exprHook.mock.calls[0]![0]
    expect(hookReq.targetLabel).toBe('User::ArchivePath')
    expect(hookReq.scopeId).toBe('Package\\Seq')
    expect(hookReq.variables?.some(v => v.name === 'StagingRowCount')).toBe(true)
    expect(hookReq.variables?.some(v => v.name === 'SiblingSecretVar')).toBe(false)
    expect(saveVariables).toHaveBeenCalledTimes(0)
    expect(evaluateExpression).toHaveBeenCalledWith(expect.objectContaining({
      packageId: 'pkg-1',
      scopeId: 'Package\\Seq',
      expression: '"\\\\new\\\\" + @[$Project::TargetBatchDate]'
    }))
    expect(host.textContent).toContain('\\new\\2026-12-03')

    // Explicit Save persists the updated expression
    const saveBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Save')!
    await act(async () => { saveBtn.click(); await Promise.resolve() })
    expect(saveVariables).toHaveBeenCalledTimes(1)
    expect(saveVariables.mock.calls[0]![0].variables.find(v => v.name === 'ArchivePath')?.expression)
      .toBe('"\\\\new\\\\" + @[$Project::TargetBatchDate]')
  })
})

describe('Unsaved variables in an expression', () => {
  const evaluated = (resultValue: string): SsisEvaluateExpressionResult => ({ valid: true, resultType: 'DT_WSTR(8)', resultValue, isNull: false, tokens: [], diagnostics: [], referencedVariables: [] })

  it('evaluates with the values the grid shows, in the editor and after Apply', async () => {
    const evaluateExpression = vi.fn(async (input: SsisEvaluateExpressionInput) => evaluated(`${input.overrides?.['@[User::StagingRowCount]']?.value ?? 'saved'} rows`))
    const expression = '(DT_WSTR, 10) @[User::StagingRowCount] + " rows"'
    const exprHook = vi.fn(async (_req: SsisExpressionEditorRequest) => ({ accepted: true, expression }))
    cleanups.push(registerExpressionEditorHook(exprHook))
    const host = mount(createElement(VariablesDock, {
      projectId: 'proj-1', packageId: 'pkg-1', packageName: 'DailyWarehouseLoad.dtsx',
      loadVariables: async () => varsSnapshot, saveVariables: async () => varsSnapshot, evaluateExpression
    }))
    await act(async () => { await Promise.resolve() })
    const openArchivePath = () => act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Edit Expression for User::ArchivePath"]')!.click()
      await Promise.resolve(); await Promise.resolve()
    })
    await openArchivePath()
    expect(exprHook.mock.lastCall![0].variables!.filter(variable => variable.unsaved)).toEqual([])
    expect(evaluateExpression.mock.lastCall![0].overrides?.['@[User::StagingRowCount]']).toBeUndefined()

    act(() => { setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="Value for StagingRowCount"]')!, '999') })
    await openArchivePath()
    expect(exprHook.mock.lastCall![0].variables!.find(variable => variable.name === 'StagingRowCount')).toEqual({ scope: 'User', name: 'StagingRowCount', dataType: 'DT_I4', valuePreview: '999', unsaved: true })
    expect(evaluateExpression.mock.lastCall![0].overrides?.['@[User::StagingRowCount]']).toEqual({ value: '999', isNull: false, dataType: 'DT_I4' })
    expect(host.querySelector('tr[data-var-name="User::ArchivePath"] .ssis-eval-preview-text')!.textContent).toBe('999 rows')

    vi.useFakeTimers()
    const evaluate = vi.fn(async (_input: SsisEvaluateExpressionInput) => evaluated('999 rows'))
    mount(createElement(ExpressionEditorModal, { request: { ...exprHook.mock.lastCall![0], initialExpression: expression }, evaluate, onApply: vi.fn(), onCancel: vi.fn() }))
    await act(async () => { vi.advanceTimersByTime(300); await Promise.resolve() })
    expect(evaluate.mock.lastCall![0].overrides?.['@[User::StagingRowCount]']?.value).toBe('999')
  })

  describe('that other expressions name', () => {
    const [count, path] = varsSnapshot.variables, scopeId = 'Package\\Seq'
    const expression = (id: string, name: string, text: string, evaluatedPreview: string) => ({ ...path!, id, dtsId: `{${id}}`, name, expression: text, evaluatedPreview })
    const snapshot = { ...varsSnapshot, variables: [
      count!, expression('v4', 'Outer', '@[User::Inner] + "!"', 'old!'), expression('v5', 'Inner', '"old"', 'old'), expression('v6', 'Alone', '"alone"', 'alone'), expression('v7', 'Ring', '@[User::Ring]', 'ring')
    ] } as SsisPackageVariablesSnapshot

    /** The grid with an unsaved expression in Inner, which the backend can only know as an override. */
    async function openGrid() {
      vi.useFakeTimers()
      const evaluateExpression = vi.fn(async (input: SsisEvaluateExpressionInput): Promise<SsisEvaluateExpressionResult> => {
        const count = input.overrides?.['@[User::StagingRowCount]']?.value ?? 'saved', inner = input.overrides?.['@[User::Inner]']?.expression
        return input.expression.includes('Inner') ? evaluated(inner?.includes('StagingRowCount') ? `inner ${count}!` : 'saved!') : input.expression.includes('StagingRowCount') ? evaluated(`inner ${count}`) : evaluated('other')
      })
      const exprHook = vi.fn(async (_req: SsisExpressionEditorRequest) => ({ accepted: false, expression: '' }))
      exprHook.mockResolvedValueOnce({ accepted: true, expression: '"inner " + @StagingRowCount' })
      cleanups.push(registerExpressionEditorHook(exprHook))
      let savedPreviews: Readonly<Record<string, string>> = {}
      const saveVariables = async ({ variables }: { readonly variables: readonly SsisVariableSaveItem[] }): Promise<SsisPackageVariablesSnapshot> => ({ ...snapshot, variables: snapshot.variables.map(saved => {
        const { value, expression } = variables.find(variable => variable.name === saved.name)!
        return { ...saved, value: value ?? null, expression: expression ?? '', evaluatedPreview: savedPreviews[saved.name] ?? saved.evaluatedPreview }
      }) } as SsisPackageVariablesSnapshot)
      const host = mount(createElement(VariablesDock, { projectId: 'proj-1', packageId: 'pkg-1', packageName: 'Nightly.dtsx', loadVariables: async () => snapshot, saveVariables, evaluateExpression }))
      const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
      await settle()
      expect(evaluateExpression).not.toHaveBeenCalled()
      const openEditor = async (name: string) => {
        await act(async () => { host.querySelector<HTMLButtonElement>(`button[aria-label="Edit Expression for User::${name}"]`)!.click(); await vi.advanceTimersByTimeAsync(0) })
        return exprHook.mock.lastCall![0].variables!
      }
      await openEditor('Inner')
      await settle()
      evaluateExpression.mockClear()
      return {
        evaluateExpression, exprHook, settle, openEditor,
        savesPreviews: (previews: Readonly<Record<string, string>>) => { savedPreviews = previews },
        save: () => act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent?.trim().startsWith('Sav'))!.click(); await vi.advanceTimersByTimeAsync(0) }),
        type: (value: string) => act(() => { setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="Value for StagingRowCount"]')!, value) }),
        preview: (name: string) => host.querySelector(`tr[data-var-name="User::${name}"] .ssis-eval-preview-text`)?.textContent
      }
    }

    it('are calculated again after each edit', async () => {
      const { evaluateExpression, type, preview, settle } = await openGrid()
      expect([preview('Inner'), preview('Outer'), preview('Alone')]).toEqual(['inner saved', 'inner saved!', 'alone'])
      type('7')
      await settle()
      expect([preview('Inner'), preview('Outer'), preview('Alone')]).toEqual(['inner 7', 'inner 7!', 'alone'])
      expect(evaluateExpression).toHaveBeenCalledTimes(2)
      const outer = evaluateExpression.mock.calls.find(([input]) => input.expression.includes('Inner'))![0]
      expect(outer).toMatchObject({ scopeId, overrides: { '@[User::StagingRowCount]': { value: '7' } } })
      expect(outer.overrides!['@[User::Inner]']).toEqual({ value: '', isNull: false, dataType: 'DT_WSTR', expression: '"inner " + @StagingRowCount' })
      type('8')
      await settle()
      expect([preview('Inner'), preview('Outer')]).toEqual(['inner 8', 'inner 8!'])
      expect(evaluateExpression).toHaveBeenCalledTimes(4)
      await settle()
      expect(evaluateExpression).toHaveBeenCalledTimes(4)
    })

    it('do not hold up the editor, which lists them as they are calculated', async () => {
      const { type, openEditor, evaluateExpression, exprHook, settle } = await openGrid()
      const answers: (() => void)[] = []
      evaluateExpression.mockImplementation(input => new Promise(resolve => { answers.push(() => resolve(evaluated(input.expression.includes('Inner') ? 'inner 9!' : 'inner 9'))) }))
      type('9')
      const variables = await openEditor('Alone')
      expect(answers).toHaveLength(1)
      // Not the value of before the edit.
      expect(variables.find(variable => variable.name === 'Inner')).toMatchObject({ valuePreview: '', unsaved: true, expression: '"inner " + @StagingRowCount' })
      expect(variables.find(variable => variable.name === 'Alone')).toMatchObject({ valuePreview: 'alone' })
      const evaluate = vi.fn(async (_input: SsisEvaluateExpressionInput) => evaluated('alone'))
      mount(createElement(ExpressionEditorModal, { request: { ...exprHook.mock.lastCall![0], initialExpression: '@[User::Inner]' }, evaluate, onApply: vi.fn(), onCancel: vi.fn() }))
      await settle()
      const listed = (name: string) => [...document.querySelectorAll('.ssis-expr-ref-item')].find(item => item.querySelector('code')!.textContent === `@[User::${name}]`)!.querySelector('.ssis-expr-ref-meta')!.textContent
      expect([listed('Inner'), listed('Outer'), listed('Alone')]).toEqual([path!.ssisType, path!.ssisType, 'alone'])
      for (let next = 0; next < answers.length; next++) await act(async () => { answers[next]!(); await vi.advanceTimersByTimeAsync(300) })
      expect([listed('Inner'), listed('Outer'), listed('Alone')]).toEqual(['inner 9', 'inner 9!', 'alone'])
      expect(evaluate).toHaveBeenCalledTimes(1)
    })

    /** The previews an open editor lists for the variables it opened without one. */
    const previewsOf = (scope: SsisExpressionRequestScope | undefined) => Object.fromEntries(scope?.variables?.flatMap(({ name, valuePreview }) => ['Inner', 'Outer'].includes(name) ? [[name, valuePreview]] : []) ?? [])
    const follow = (exprHook: Awaited<ReturnType<typeof openGrid>>['exprHook']) => {
      const shown = vi.fn((_scope: SsisExpressionRequestScope) => {})
      cleanups.push(exprHook.mock.lastCall![0].followScope!(shown))
      return shown
    }

    it.each([['1', { Inner: 'saved 1', Outer: 'saved 1!' }], ['2', { Inner: '', Outer: '' }]])('that an open editor still waits for come from a save only if it has the values of when it opened: %s', async (value, expected) => {
      const { type, openEditor, evaluateExpression, exprHook, settle, save, preview, savesPreviews } = await openGrid()
      const held: (() => void)[] = []
      evaluateExpression.mockImplementation(() => new Promise(resolve => { held.push(() => resolve(evaluated('late'))) }))
      type('1')
      await openEditor('Alone')
      const shown = follow(exprHook)
      type('2')
      await settle()
      expect(shown).not.toHaveBeenCalled()
      type(value)
      savesPreviews({ Inner: `saved ${value}`, Outer: `saved ${value}!` })
      await save()
      expect(preview('Inner')).toBe(`saved ${value}`)
      expect(previewsOf(shown.mock.lastCall![0])).toEqual(expected)
      evaluateExpression.mockImplementation(async () => evaluated('later'))
      held.forEach(answer => answer())
      type('3')
      await settle()
      expect(preview('Inner')).toBe('later')
      expect(previewsOf(shown.mock.lastCall![0])).toEqual(expected)
    })

    it('stay listed in an open editor when the grid is edited again and saved', async () => {
      const { type, openEditor, exprHook, settle, save, preview, savesPreviews } = await openGrid()
      type('1')
      await openEditor('Alone')
      const shown = follow(exprHook)
      await settle()
      const opened = { Inner: 'inner 1', Outer: 'inner 1!' }
      expect(previewsOf(shown.mock.lastCall![0])).toEqual(opened)
      type('2')
      await settle()
      expect(preview('Inner')).toBe('inner 2')
      expect(previewsOf(shown.mock.lastCall![0])).toEqual(opened)
      savesPreviews({ Inner: 'saved 2' })
      await save()
      expect(preview('Inner')).toBe('saved 2')
      expect(previewsOf(shown.mock.lastCall![0])).toEqual(opened)
    })

    it('are evaluated in an open editor with the values it opened with, also after others are saved', async () => {
      const { type, openEditor, exprHook, settle, save } = await openGrid()
      await save()
      await openEditor('Alone')
      const evaluate = vi.fn(async (_input: SsisEvaluateExpressionInput) => evaluated('alone'))
      mount(createElement(ExpressionEditorModal, { request: { ...exprHook.mock.lastCall![0], initialExpression: '@[User::StagingRowCount]' }, evaluate, onApply: vi.fn(), onCancel: vi.fn() }))
      await settle()
      expect(evaluate.mock.lastCall![0].overrides).toBeUndefined()
      type('4')
      await settle()
      expect(evaluate).toHaveBeenCalledTimes(1)
      await save()
      await settle()
      expect(evaluate).toHaveBeenCalledTimes(2)
      expect(evaluate.mock.lastCall![0].overrides?.['@[User::StagingRowCount]']).toEqual({ value: count!.value, isNull: false, dataType: 'DT_I4' })
    })

    it.each(['Total', ' Total '])('come from a save to an open editor also for a variable renamed to "%s"', async name => {
      let current = snapshot
      const store = new VariablesSessionStore({ loadVariables: async () => snapshot, saveVariables: async () => current, registerDirtyDocument: () => ({ dispose: () => {} }), markDocumentClean: () => {} })
      await store.load('proj-1', 'pkg-1', 'Nightly.dtsx')
      const update = (old: string, changes: Partial<EditableVariableRow>) => store.updateRow('pkg-1', store.get('pkg-1')!.rows.find(row => row.name === old)!.localKey, changes)
      update('Inner', { name, expression: '"new"' })
      update('Outer', { expression: '@[User::Total] + "!"' })
      const shown = vi.fn((_scope: SsisExpressionRequestScope) => {})
      cleanups.push(gridExpressionScope(store, 'pkg-1', scopeId).followScope!(shown))
      const saved: Readonly<Record<string, object>> = { Inner: { name: 'Total', expression: '"new"', evaluatedPreview: 'new' }, Outer: { expression: '@[User::Total] + "!"', evaluatedPreview: 'new!' } }
      current = { ...snapshot, variables: snapshot.variables.map(variable => ({ ...variable, ...saved[variable.name] })) }
      await store.save('pkg-1')
      const listed = (of: string) => shown.mock.lastCall![0].variables!.find(variable => variable.name === of)?.valuePreview
      expect([listed('Total'), listed('Outer')]).toEqual(['new', 'new!'])
    })

    it('are still followed by an open editor after the pane was closed and shown again', async () => {
      let current = snapshot
      const host = { loadVariables: async () => ({ ...current }), saveVariables: async () => current, registerDirtyDocument: () => ({ dispose: () => {} }), markDocumentClean: () => {} }
      const store = new VariablesSessionStore(host)
      const load = () => store.load('proj-1', 'pkg-1', 'Nightly.dtsx')
      const setCount = (value: string) => store.updateRow('pkg-1', store.get('pkg-1')!.rows.find(row => row.name === 'StagingRowCount')!.localKey, { value })
      await load()
      const shown = vi.fn((_scope: SsisExpressionRequestScope) => {})
      const stop = gridExpressionScope(store, 'pkg-1', scopeId).followScope!(shown)
      const listed = () => shown.mock.lastCall![0].variables!.find(variable => variable.name === 'StagingRowCount')
      store.discardPackage('pkg-1')
      await load()
      expect(listed()).toMatchObject({ valuePreview: count!.value })
      expect(listed()!.unsaved).toBeFalsy()
      setCount('6')
      current = { ...snapshot, variables: snapshot.variables.map(variable => variable.name === 'StagingRowCount' ? { ...variable, value: '6', evaluatedPreview: '6' } : variable) }
      await store.save('pkg-1')
      expect(listed()).toMatchObject({ valuePreview: count!.value, unsaved: true })
      stop()
      const calls = shown.mock.calls.length
      await store.reload('pkg-1')
      expect(shown).toHaveBeenCalledTimes(calls)
    })

    it('are shown together when there are many, without another round for each', async () => {
      vi.useFakeTimers()
      const many = { ...varsSnapshot, variables: [count!, ...Array.from({ length: 200 }, (_, index) => expression(`c${index}`, `Chain${index}`, index ? `@[User::Chain${index - 1}] + "x"` : '@[User::StagingRowCount]', 'old'))] } as SsisPackageVariablesSnapshot
      const store = new VariablesSessionStore({ loadVariables: async () => many, saveVariables: async () => many, registerDirtyDocument: () => ({ dispose: () => {} }), markDocumentClean: () => {} })
      const evaluateExpression = vi.fn(async (_input: SsisEvaluateExpressionInput) => { await new Promise(resolve => setTimeout(resolve, 10)); return evaluated('new') })
      mount(createElement(VariablesDock, { projectId: 'proj-1', packageId: 'pkg-1', packageName: 'Nightly.dtsx', sessionStore: store, loadVariables: async () => many, saveVariables: async () => many, evaluateExpression }))
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      act(() => store.updateRow('pkg-1', store.get('pkg-1')!.rows[0]!.localKey, { value: '5' }))
      const changed = vi.fn()
      cleanups.push(store.subscribe('pkg-1', changed))
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
      expect(evaluateExpression).toHaveBeenCalledTimes(200)
      expect(store.get('pkg-1')!.rows.slice(1).every(row => row.evaluatedPreview === 'new')).toBe(true)
      // Two seconds of answers.
      expect(changed.mock.calls.length).toBeGreaterThan(3)
      expect(changed.mock.calls.length).toBeLessThan(15)
    })

    it('begin with the variable that was just given its expression', async () => {
      const { type, openEditor, evaluateExpression, exprHook, settle } = await openGrid()
      exprHook.mockResolvedValueOnce({ accepted: true, expression: '"mine"' })
      type('3')
      evaluateExpression.mockImplementationOnce(() => new Promise(resolve => { setTimeout(() => resolve(evaluated('late')), 50) }))
      await openEditor('Alone')
      await settle()
      expect(evaluateExpression.mock.calls.map(([input]) => input.expression)[1]).toBe('"mine"')
    })

    it('are taken from the latest edit, also when it comes while they are calculated', async () => {
      const answers: (() => void)[] = []
      const { evaluateExpression, type, preview, settle } = await openGrid()
      evaluateExpression.mockImplementation(input => new Promise(resolve => { answers.push(() => resolve(evaluated(`${input.overrides?.['@[User::StagingRowCount]']?.value}`))) }))
      type('1')
      await settle()
      expect(answers).toHaveLength(1)
      type('2')
      await settle()
      for (let next = 0; next < answers.length; next++) await act(async () => { answers[next]!(); await vi.advanceTimersByTimeAsync(0) })
      expect([preview('Inner'), preview('Outer')]).toEqual(['2', '2'])
    })

    it('are sent with their expression, whatever it gives or whether it can be evaluated', async () => {
      const { type, openEditor, evaluateExpression, settle } = await openGrid()
      const failed = { code: 'EXPR_TYPE_MISMATCH', severity: 'error' as const, message: 'No.', start: 0, length: 1 }
      for (const [value, result] of [['7', { resultValue: null, isNull: true }], ['8', { valid: false, diagnostics: [failed] }]] as const) {
        evaluateExpression.mockImplementation(async () => ({ ...evaluated('done'), ...result }))
        type(value)
        await settle()
        const inner = (await openEditor('Alone')).find(variable => variable.name === 'Inner')!
        expect(inner.valuePreview).toBe(value === '7' ? 'NULL' : '')
        expect(expressionOverrides({ expression: '@Inner', variables: [inner], savedPackage: true }).overrides).toEqual({ '@[User::Inner]': { value: '', isNull: false, dataType: 'DT_WSTR', expression: '"inner " + @StagingRowCount' } })
      }
    })

    it('are tried once for each edit when they cannot be calculated', async () => {
      const { type, evaluateExpression, settle } = await openGrid()
      evaluateExpression.mockRejectedValue(new Error('No backend.'))
      type('7')
      await settle()
      await settle()
      expect(evaluateExpression).toHaveBeenCalledTimes(2)
    })

    it('are not calculated from the saved value when the new one is too long to send', async () => {
      const { type, evaluateExpression, settle } = await openGrid()
      type('x'.repeat(ssisExpressionLimits.maxOverrideValueChars + 1))
      await settle()
      expect(evaluateExpression.mock.calls.filter(([input]) => input.expression.includes('StagingRowCount'))).toEqual([])
      expect(document.body.innerHTML).toContain('This expression uses more unsaved values than a preview can take.')
    })
  })

  it.each(['renamed', 'deleted'])('does not evaluate with the saved value of a %s variable, in the grid or the editor', async change => {
    vi.useFakeTimers()
    const snapshot = { ...varsSnapshot, variables: varsSnapshot.variables.map(variable => variable.name === 'ArchivePath' ? { ...variable, expression: '(DT_WSTR, 10) @[User::StagingRowCount] + " rows"' } : variable) }
    const missing = "Variable or parameter '@[User::StagingRowCount]' was not found."
    const evaluateExpression = vi.fn(async (input: SsisEvaluateExpressionInput): Promise<SsisEvaluateExpressionResult> => input.removedVariables?.includes('User::StagingRowCount')
      ? { ...evaluated(''), valid: false, resultValue: null, diagnostics: [{ code: 'EXPR_UNRESOLVED_REF', severity: 'error', message: missing, start: 0, length: 24 }] }
      : evaluated('500 rows'))
    const exprHook = vi.fn(async (_req: SsisExpressionEditorRequest) => ({ accepted: false, expression: '' }))
    cleanups.push(registerExpressionEditorHook(exprHook))
    const host = mount(createElement(VariablesDock, { projectId: 'proj-1', packageId: 'pkg-1', packageName: 'Nightly.dtsx', loadVariables: async () => snapshot, saveVariables: async () => snapshot, evaluateExpression }))
    const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    await settle()
    const row = () => host.querySelector('tr[data-var-name="User::ArchivePath"]')!
    const rename = (from: string, to: string) => act(() => setInputValue(host.querySelector<HTMLInputElement>(`input[aria-label="Variable Name ${from}"]`)!, to))
    const editor = async () => {
      await act(async () => { row().querySelector<HTMLButtonElement>('button[aria-label^="Edit Expression"]')!.click(); await vi.advanceTimersByTimeAsync(0) })
      return exprHook.mock.lastCall![0]
    }
    expect((await editor()).removedVariables).toEqual([])
    if (change === 'renamed') rename('StagingRowCount', 'RowLimit')
    else act(() => host.querySelector<HTMLButtonElement>('tr[data-var-name="User::StagingRowCount"] .ssis-col-actions button:last-of-type')!.click())
    await settle()
    expect(row().textContent).toContain(missing)
    const request = await editor()
    expect(request.removedVariables).toEqual(['User::StagingRowCount'])
    const modal = mount(createElement(ExpressionEditorModal, { request, evaluate: evaluateExpression, onApply: vi.fn(), onCancel: vi.fn() }))
    await settle()
    expect(modal.ownerDocument.querySelector('.ssis-expr-modal')!.textContent).toContain(missing)
    if (change === 'deleted') return
    rename('RowLimit', 'StagingRowCount')
    await settle()
    expect(row().textContent).not.toContain(missing)
    expect(evaluateExpression.mock.lastCall![0]).not.toHaveProperty('removedVariables')
  })

  it('names the saved variables that are out of reach, by an edit of their name, scope or the row itself', () => {
    const [count, path] = varsSnapshot.variables
    const removed = (variables: Parameters<typeof removedVariables>[2], scopeId = 'Package\\Seq') => removedVariables(varsSnapshot, { scopeId }, variables)
    expect(removed([...varsSnapshot.variables])).toEqual([])
    expect(removed([{ ...count!, value: '7', ssisType: 'DT_I8' }, path!])).toEqual([])
    expect(removed([{ ...count!, name: 'RowLimit' }, path!])).toEqual(['User::StagingRowCount'])
    expect(removed([{ ...count!, name: 'stagingrowcount' }, path!])).toEqual([])
    expect(removed([])).toEqual(['User::StagingRowCount', 'User::ArchivePath'])
    // Moved into a container, the container still sees it and the package does not.
    const moved = [{ ...count!, scopeId: 'Package\\Seq' }, path!]
    expect([removed(moved), removed(moved, 'Package')]).toEqual([[], ['User::StagingRowCount']])
  })

  it('goes by the names as they are saved, and by the variable of the package while another one has its name', () => {
    const [count, path] = varsSnapshot.variables
    const stored = ({ scopeId, namespace, name }: typeof count & object) => ({ scopeId, namespace, name })
    const rows = [{ ...count!, stored: stored(count!) }, { ...path!, stored: stored(path!) }]
    const added = { ...count!, name: 'Limit', value: '5', evaluatedPreview: '5' }
    const refs = (variables: Parameters<typeof removedVariables>[2]) => expressionVariableRefs(varsSnapshot, { scopeId: 'Package\\Seq' }, variables)
      .filter(({ scope }) => scope === 'User').map(({ name, valuePreview, unsaved }) => [name, valuePreview, unsaved ?? false])
    const removed = (variables: Parameters<typeof removedVariables>[2]) => removedVariables(varsSnapshot, { scopeId: 'Package\\Seq' }, variables)
    const saved = refs(rows)
    // A new one on the way to its name, wherever it stands in the grid.
    for (const variables of [[...rows, { ...added, name: 'stagingrowcount' }], [{ ...added, name: ' StagingRowCount ' }, ...rows]]) expect(refs(variables)).toEqual(saved)
    expect(removed([...rows, { ...added, name: 'StagingRowCount' }])).toEqual([])
    // The name of one that was renamed goes to the new one.
    const renamed = [{ ...rows[0]!, name: ' Former ' }, rows[1]!, { ...added, name: 'StagingRowCount' }]
    expect(refs(renamed)).toEqual([['Former', '142800', true], saved[1], ['StagingRowCount', '5', true]])
    expect(removed(renamed)).toEqual([])
    // Without a name it is out of reach, and so is the one it had.
    const nameless = [{ ...rows[0]!, name: ' ' }, rows[1]!]
    expect(refs(nameless)).toEqual([saved[1]])
    expect(removed(nameless)).toEqual(['User::StagingRowCount'])
  })

  it('takes the expression for a variable that was added, saved and read again while its editor was open', async () => {
    let current = varsSnapshot
    const saveVariables = async ({ variables }: { readonly variables: readonly SsisVariableSaveItem[] }) => current = { ...varsSnapshot, variables: [
      ...varsSnapshot.variables, { ...varsSnapshot.variables[0]!, id: 'v9', dtsId: '{V9}', name: variables.at(-1)!.name, value: '', evaluatedPreview: '' }
    ] }
    const store = new VariablesSessionStore({ loadVariables: async () => current, saveVariables, registerDirtyDocument: () => ({ dispose: () => {} }), markDocumentClean: () => {} })
    const notify = vi.fn(), { WorkbenchProvider } = await import('../src/renderer/src/core/WorkbenchContext')
    const host = mount(createElement(WorkbenchProvider, { workbench: { notifications: { notify, dismissByKey: () => {} } } as never, children: createElement(VariablesDock, { projectId: 'proj-1', packageId: 'pkg-1', packageName: 'Nightly.dtsx', sessionStore: store, loadVariables: async () => current, saveVariables }) }))
    await act(async () => {})
    let accept: (result: { accepted: boolean; expression: string }) => void = () => {}
    cleanups.push(registerExpressionEditorHook(() => new Promise(resolve => { accept = resolve })))
    const open = (action: 'Add' | 'Edit') => act(async () => { host.querySelector<HTMLButtonElement>(`button[aria-label="${action} Expression for User::Added"]`)!.click() })
    let key = ''
    act(() => { key = store.addVariable('pkg-1')!; store.updateRow('pkg-1', key, { name: 'Added' }) })
    await open('Add')
    await act(async () => { await store.save('pkg-1') })
    const added = () => store.get('pkg-1')!.rows.find(row => row.name === 'Added')
    expect(added()!.localKey).toBe(key)
    await act(async () => { await store.reload('pkg-1') })
    expect(added()!.localKey).toBe('v9')
    await act(async () => { accept({ accepted: true, expression: '"mine"' }) })
    expect(added()).toMatchObject({ expression: '"mine"', evaluateAsExpression: true })

    // Renamed as well, while another variable took the name it had.
    await open('Edit')
    act(() => {
      store.updateRow('pkg-1', 'v9', { name: 'Renamed' })
      store.updateRow('pkg-1', store.addVariable('pkg-1')!, { name: 'Added' })
    })
    current = { ...varsSnapshot, variables: [...varsSnapshot.variables, ...[['v9', 'Renamed'], ['v10', 'Added']].map(([id, name]) => ({ ...varsSnapshot.variables[0]!, id: id!, dtsId: `{${id}}`.toUpperCase(), name: name!, value: '', expression: '', evaluateAsExpression: false }))] }
    await act(async () => { await store.reload('pkg-1') })
    await act(async () => { accept({ accepted: true, expression: '"renamed"' }) })
    expect([store.get('pkg-1')!.rows.find(row => row.name === 'Renamed')!.expression, added()!.expression]).toEqual(['"renamed"', ''])
    expect(notify).not.toHaveBeenCalled()

    // One that is gone takes nothing, the pane has nothing to save for it, and the user is told.
    await open('Add')
    await act(async () => { current = varsSnapshot; await store.reload('pkg-1') })
    await act(async () => { accept({ accepted: true, expression: '"late"' }) })
    expect([added(), store.isDirty('pkg-1')]).toEqual([undefined, false])
    expect(notify.mock.calls).toEqual([[{ severity: 'warning', message: 'The expression was not applied: User::Added is no longer in the Package Variables grid.' }]])
  })

  describe('with an Expression Editor that outlives the pane on its package', () => {
    async function openedEditor() {
      const other = { ...varsSnapshot, packageId: 'pkg-2', packageName: 'Other.dtsx' }
      const loadVariables = vi.fn(async (_projectId: string | undefined, packageId: string): Promise<SsisPackageVariablesSnapshot> => packageId === 'pkg-1' ? varsSnapshot : other)
      const saveVariables = async ({ packageId }: { readonly packageId: string }) => packageId === 'pkg-1' ? varsSnapshot : other
      const store = new VariablesSessionStore({ loadVariables, saveVariables, registerDirtyDocument: () => ({ dispose: () => {} }), markDocumentClean: () => {} })
      cleanups.push(() => store.dispose())
      const notify = vi.fn(), requestOpenPackageVariables = vi.fn(), { WorkbenchProvider } = await import('../src/renderer/src/core/WorkbenchContext')
      const pane = { location: 'bottom' }, studio = { open: true }
      const workbench = { notifications: { notify, dismissByKey: () => {} }, ssisStudio: { requestOpenPackageVariables, getSnapshot: () => ({}), solutionForPackage: () => studio.open ? {} : undefined }, ssisPanes: { location: () => pane.location } } as never
      const target = (packageId: string) => ({ projectId: 'proj-1', packageId, packageName: packageId === 'pkg-1' ? 'Nightly.dtsx' : 'Other.dtsx' })
      const Pane = () => {
        const bound = useSyncExternalStore(listener => store.subscribeTarget(listener), () => store.boundTarget)
        return bound ? createElement(VariablesDock, { key: bound.packageId, ...bound, sessionStore: store, loadVariables, saveVariables }) : null
      }
      store.followActivePackage(target('pkg-1'))
      const host = mount(createElement(WorkbenchProvider, { workbench, children: createElement(Pane) }))
      await act(async () => {})
      let accept: (result: { accepted: boolean; expression: string }) => void = () => {}
      cleanups.push(registerExpressionEditorHook(() => new Promise(resolve => { accept = resolve })))
      await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Add Expression for User::StagingRowCount"]')!.click() })
      return {
        host, store, loadVariables, notify, pane, studio, requestOpenPackageVariables,
        follow: (packageId: string) => act(async () => { store.followActivePackage(target(packageId)) }),
        apply: () => act(async () => { accept({ accepted: true, expression: '7*8' }) }),
        count: () => store.get('pkg-1')?.rows.find(row => row.name === 'StagingRowCount')
      }
    }

    it('takes the expression after the pane moved to another package, and shows the package until it is saved', async () => {
      const { host, store, follow, apply, count, notify } = await openedEditor()
      await follow('pkg-2')
      expect([store.boundTarget?.packageId, count()]).toEqual(['pkg-2', undefined])
      await apply()
      expect(count()).toMatchObject({ expression: '7*8', evaluateAsExpression: true })
      expect([store.isDirty('pkg-1'), store.boundTarget?.packageId]).toEqual([true, 'pkg-1'])
      expect(host.querySelector('section')!.getAttribute('aria-label')).toContain('Nightly.dtsx')
      expect(notify).not.toHaveBeenCalled()
      await act(async () => { await store.save('pkg-1') })
      expect(store.boundTarget?.packageId).toBe('pkg-2')
    })

    it('leaves the unsaved edits of the other package in view and says where the expression went', async () => {
      const { store, follow, apply, count, notify, requestOpenPackageVariables } = await openedEditor()
      await follow('pkg-2')
      act(() => { store.addVariable('pkg-2') })
      await apply()
      expect(count()?.expression).toBe('7*8')
      expect([store.boundTarget?.packageId, store.isDirty('pkg-2')]).toEqual(['pkg-2', true])
      expect(notify.mock.calls.map(([toast]) => toast.message)).toEqual(['The expression was applied to User::StagingRowCount in Nightly.dtsx. The variables of this package are not saved yet.'])
      notify.mock.calls[0]![0].actions[0].run()
      expect(requestOpenPackageVariables).toHaveBeenCalledWith('proj-1', 'pkg-1', 'Nightly.dtsx')
      // Saved out of view, it is read again on return like any package the pane is not on.
      await act(async () => { await store.save('pkg-1') })
      expect(store.get('pkg-1')).toMatchObject({ dirty: false, loaded: false, rows: [] })
    })

    it('takes the expression after the pane was closed', async () => {
      const { store, pane, apply, count, notify } = await openedEditor()
      act(() => { store.discardPackage('pkg-1') })
      pane.location = 'closed'
      await apply()
      expect(count()?.expression).toBe('7*8')
      expect(notify.mock.calls.map(([toast]) => toast.actions[0].label)).toEqual(['Show Variables'])
    })

    it('applies to the rows of the last read when the pane comes back or moves on meanwhile', async () => {
      const { store, loadVariables, follow, apply, count } = await openedEditor()
      await follow('pkg-2')
      const reads: (() => void)[] = []
      loadVariables.mockImplementation(async (_projectId, packageId) => {
        if (packageId === 'pkg-1') await new Promise<void>(resolve => { reads.push(resolve) })
        return varsSnapshot
      })
      await apply()
      await follow('pkg-1')
      await follow('pkg-2')
      for (let next = 0; next < reads.length; next++) await act(async () => { reads[next]!() })
      expect(count()?.expression).toBe('7*8')
      expect(store.isDirty('pkg-1')).toBe(true)
    })

    it('says that the package is gone after its solution was closed', async () => {
      const { store, studio, loadVariables, follow, apply, notify } = await openedEditor()
      await follow('pkg-2')
      studio.open = false
      loadVariables.mockRejectedValue(new Error('Project handle is not registered in the active workspace.'))
      await apply()
      expect(notify.mock.calls.map(([toast]) => toast.message)).toEqual(['The expression was not applied: Nightly.dtsx was closed, unloaded or deleted in SSIS Studio.'])
      expect(store.isDirty('pkg-1')).toBe(false)
    })

    it.each(['cannot be read', 'no longer has the variable'])('says why when the package %s', async reason => {
      const { store, loadVariables, follow, apply, notify } = await openedEditor()
      await follow('pkg-2')
      if (reason === 'cannot be read') loadVariables.mockRejectedValue(new Error('The package file was not found.'))
      else loadVariables.mockResolvedValue({ ...varsSnapshot, variables: [] })
      await apply()
      expect(notify.mock.calls.map(([toast]) => toast.message)).toEqual([`The expression was not applied: ${reason === 'cannot be read' ? 'The package file was not found.' : 'User::StagingRowCount is no longer in the Package Variables grid.'}`])
      expect([store.boundTarget?.packageId, store.isDirty('pkg-1'), store.get('pkg-1')?.loaded]).toEqual(['pkg-2', false, false])
    })
  })

  it('takes the expression for a new variable that was renamed, saved and read again while its editor was open', async () => {
    let current = varsSnapshot
    const saveVariables = async ({ variables }: { readonly variables: readonly SsisVariableSaveItem[] }) => current = { ...varsSnapshot, variables: [
      ...varsSnapshot.variables, { ...varsSnapshot.variables[0]!, id: 'v9', dtsId: '{V9}', name: variables.at(-1)!.name, value: '', evaluatedPreview: '' }
    ] }
    const store = new VariablesSessionStore({ loadVariables: async () => current, saveVariables, registerDirtyDocument: () => ({ dispose: () => {} }), markDocumentClean: () => {} })
    cleanups.push(() => store.dispose())
    await store.load('proj-1', 'pkg-1', 'Nightly.dtsx')
    const key = store.addVariable('pkg-1')!, followed = store.followRow('pkg-1', key)
    store.updateRow('pkg-1', key, { name: 'BBB' })
    await store.save('pkg-1')
    await store.reload('pkg-1')
    expect(followed.current()).toMatchObject({ localKey: 'v9', name: 'BBB' })

    // An unsaved name goes with the read; a variable without an id is known by its name in the file.
    store.updateRow('pkg-1', 'v9', { name: 'CCC' })
    await store.reload('pkg-1')
    expect(followed.current()?.name).toBe('BBB')
    followed.dispose()
    current = { ...current, variables: current.variables.map(({ dtsId: _, ...variable }) => ({ ...variable, id: `Package::${variable.name}`, dtsId: '' })) }
    await store.reload('pkg-1')
    const nameless = store.followRow('pkg-1', 'Package::BBB')
    current = { ...current, variables: current.variables.map(variable => ({ ...variable, id: `${variable.name}-again` })) }
    await store.reload('pkg-1')
    expect(nameless.current()?.localKey).toBe('BBB-again')

    // Never saved, so it is gone after the read, whatever has its name then.
    const lost = store.addVariable('pkg-1')!, ghost = store.followRow('pkg-1', lost)
    store.updateRow('pkg-1', lost, { name: 'StagingRowCount' })
    await store.reload('pkg-1')
    expect(ghost.current()).toBeUndefined()
  })

  it.each([false, true])('gives an expression to its variable only once no link runs in the package, the next one asked for first: %s', async linkFirst => {
    const links = packageLinks(), ends: (() => void)[] = [], link = () => links.run('pkg-1', () => new Promise<void>(resolve => { ends.push(resolve) }))
    const store = new VariablesSessionStore({
      loadVariables: async () => varsSnapshot, saveVariables: async () => varsSnapshot, registerDirtyDocument: () => ({ dispose: () => {} }), markDocumentClean: () => {},
      isLinking: id => links.runs(id), whenUnlocked: id => links.whenFree(id)
    })
    cleanups.push(() => store.dispose())
    await store.load('proj-1', 'pkg-1', 'Nightly.dtsx')
    const followed = store.followRow('pkg-1', store.get('pkg-1')!.rows[0]!.localKey), runs = [link()], during: boolean[] = []
    if (linkFirst) runs.push(link())
    const applying = store.editFollowed({ projectId: 'proj-1', packageId: 'pkg-1', packageName: 'Nightly.dtsx' }, followed, () => { during.push(links.isLocked('pkg-1')); return { expression: '7*8' } })
    if (!linkFirst) runs.push(link())
    for (const n of [0, 1]) {
      await vi.waitFor(() => expect(ends).toHaveLength(n + 1))
      ends[n]!()
      await runs[n]
    }
    expect((await applying).applied).toBe(true)
    expect(during).toEqual([false])
  })

  it('never gives the expression for one of two variables with one id to the other', async () => {
    const variable = (name: string, id = '{1}') => ({ ...varsSnapshot.variables[0]!, id, dtsId: id, name })
    const both = [variable('First'), variable('Copy')]
    const opened = async (name: string) => {
      const file = { variables: both }
      const read = async () => ({ ...varsSnapshot, variables: file.variables })
      // A save writes no id twice.
      const saveVariables = async ({ variables }: { readonly variables: readonly SsisVariableSaveItem[] }) => {
        file.variables = variables.map((item, index) => variable(item.name, variables.findIndex(other => other.dtsId === item.dtsId) === index ? item.dtsId : `{${index + 1}}`))
        return read()
      }
      const store = new VariablesSessionStore({ loadVariables: read, saveVariables, registerDirtyDocument: () => ({ dispose: () => {} }), markDocumentClean: () => {} })
      cleanups.push(() => store.dispose())
      await store.load('proj-1', 'pkg-1', 'Nightly.dtsx')
      const key = (of: string) => store.get('pkg-1')!.rows.find(row => row.name === of)!.localKey
      const followed = store.followRow('pkg-1', key(name))
      const apply = async () => {
        const { applied } = await store.editFollowed({ projectId: 'proj-1', packageId: 'pkg-1', packageName: 'Nightly.dtsx' }, followed, () => ({ expression: '7*8' }))
        const changed = store.get('pkg-1')!.rows.filter(row => row.expression === '7*8').map(row => row.name)
        expect(applied).toBe(changed.length > 0)
        return changed
      }
      return { store, file, key, apply }
    }
    for (const [name, other] of [['First', 'Copy'], ['Copy', 'First']] as const) {
      const removed = await opened(name)
      removed.store.removeVariable('pkg-1', removed.key(name))
      expect(await removed.apply()).toEqual([])
      await removed.store.save('pkg-1')
      expect(await removed.apply()).toEqual([])
      await removed.store.reload('pkg-1')
      expect(await removed.apply()).toEqual([])

      // Deleted outside, where the other one takes over its key.
      const gone = await opened(name)
      gone.file.variables = [variable(other)]
      await gone.store.reload('pkg-1')
      expect(await gone.apply()).toEqual([])

      for (const variables of [[variable('Front', '{0}'), ...both], [...both].reverse(), [variable(name)]]) {
        const moved = await opened(name)
        moved.file.variables = variables
        await moved.store.reload('pkg-1')
        expect(await moved.apply()).toEqual([name])
      }

      const renamed = await opened(name)
      renamed.store.updateRow('pkg-1', renamed.key(name), { name: 'Renamed' })
      await renamed.store.save('pkg-1')
      await renamed.store.reload('pkg-1')
      expect(await renamed.apply()).toEqual(['Renamed'])
    }
  })

  it('marks what the saved package has otherwise, and leaves its expressions to the backend', () => {
    const [count, path] = varsSnapshot.variables
    const unsaved = (variables: Parameters<typeof expressionVariableRefs>[2]) => expressionVariableRefs(varsSnapshot, { scopeId: 'Package\\Seq' }, variables).filter(variable => variable.unsaved).map(variable => variable.name)
    expect(unsaved([...varsSnapshot.variables])).toEqual([])
    expect(unsaved([{ ...count!, ssisType: 'DT_I8' }, path!])).toEqual(['StagingRowCount'])
    expect(unsaved([{ ...count!, name: 'Renamed' }, path!])).toEqual(['Renamed'])
    expect(unsaved([{ ...count!, scopeId: 'Package\\Seq' }, path!])).toEqual([])
    expect(unsaved([count!, { ...path!, evaluatedPreview: 'other' }])).toEqual([])
    expect(unsaved([count!, { ...path!, expression: '"new"' }])).toEqual(['ArchivePath'])
    // Its design value counts when the expression fails.
    expect(unsaved([count!, { ...path!, value: 'other' }])).toEqual(['ArchivePath'])
    expect(unsaved([count!, { ...path!, evaluateAsExpression: false, expression: '' }])).toEqual(['ArchivePath'])
    expect(unsaved([{ ...count!, sensitive: true, value: null }, path!])).toEqual(['StagingRowCount'])
  })

  it('masks an unsaved sensitive variable that took the name of a deleted one', () => {
    const [count, path] = varsSnapshot.variables
    const secret = { ...count!, name: 'Secret', ssisType: 'DT_WSTR(4000)', sensitive: true, value: null, evaluatedPreview: null }
    const saved = { ...varsSnapshot, variables: [secret, count!, path!] }
    const evaluate = (variables: Parameters<typeof expressionVariableRefs>[2], typed = {}) =>
      expressionOverrides({ expression: '@[User::StagingRowCount]', variables: expressionVariableRefs(saved, { scopeId: 'Package\\Seq' }, variables), savedPackage: true, typed }).overrides
    expect(evaluate(saved.variables)).toEqual({})
    const renamed = [{ ...secret, name: count!.name }, path!]
    const overrides = evaluate(renamed)
    expect(overrides).toEqual({ '@[User::StagingRowCount]': { isNull: false, dataType: 'DT_WSTR', sensitive: true } })
    expect(ssisEvaluateExpressionSchema.safeParse({ expression: '1', overrides }).success).toBe(true)
    expect(ssisEvaluateExpressionSchema.safeParse({ expression: '1', overrides: { X: { value: 'secret', sensitive: true } } }).success).toBe(false)
    // A test value still counts.
    expect(evaluate(renamed, { '@[User::StagingRowCount]': { value: 'test' } })).toEqual({ '@[User::StagingRowCount]': { value: 'test' } })
  })

  it('previews DateTime variables and parameters as DT_DATE and retains a database timestamp column', () => {
    expect(ssisVariableType(7).ssisType).toBe('DT_DATE')
    expect(ssisProjectParamType(16).ssisType).toBe('DT_DATE')
    const variables = [
      { scope: 'User', name: 'At', dataType: 'DateTime', valuePreview: '2024-03-05 07:08:09' },
      { scope: 'Column', name: 'Stamp', dataType: 'dbTimeStamp', valuePreview: '2024-03-05 07:08:09' }
    ]
    const { overrides } = expressionOverrides({ expression: '@At == [Stamp]', variables, savedPackage: false })
    expect(overrides['@[User::At]']?.dataType).toBe('DT_DATE')
    expect(overrides['[Stamp]']?.dataType).toBe('DT_DBTIMESTAMP')
  })

  it('lets a test value win however the variable is spelled, and stays within the limits of a request', () => {
    const variable = (name: string, valuePreview = '1') => ({ scope: 'User', name, dataType: 'DT_I4', valuePreview, unsaved: true as const })
    for (const token of ['@[user::x]', '@X', '@[X]']) {
      expect(expressionOverrides({ expression: token, variables: [variable('X')], savedPackage: true, typed: { [token]: { value: '7' } } }).overrides).toEqual({ [token]: { value: '7' } })
    }
    const { overrides: many, problem } = expressionOverrides({ expression: '@[User::Last]', variables: [...Array.from({ length: 200 }, (_, index) => variable(`V${index}`)), variable('Last'), variable('Long', 'x'.repeat(5_000))], savedPackage: true })
    expect(Object.keys(many)).toHaveLength(128)
    expect(many['@[User::Last]']).toBeDefined()
    expect(problem).toBeUndefined()
  })

  it('sends a value as long as a variable can have, and says so when those the expression uses do not all fit', () => {
    const variable = (name: string, valuePreview = '1') => ({ scope: 'User', name, dataType: 'DT_WSTR', valuePreview, unsaved: true as const })
    const long = 'x'.repeat(ssisExpressionLimits.maxDesignValueChars)
    const sent = (expression: string, variables: readonly SsisExpressionVariableRef[], typed = {}) => expressionOverrides({ expression, variables, savedPackage: true, typed })
    expect(sent('@Long', [variable('Long', long)]).overrides['@[User::Long]']!.value).toHaveLength(long.length)
    const tooMany = Array.from({ length: 129 }, (_, index) => variable(`V${index}`))
    const tooLong = Array.from({ length: 20 }, (_, index) => variable(`L${index}`, long))
    const plus = (variables: readonly { readonly name: string }[]) => variables.map(item => `@${item.name}`).join('+')
    for (const variables of [tooMany, tooLong, [variable('Longer', `${long}x`)]]) {
      expect(sent(plus(variables), variables)).toEqual({ overrides: {}, problem: expect.stringContaining('more unsaved values') })
      // What the expression does not use is left out without a word: @V1280 is not @V128, nor @L190 @L19.
      expect(sent(`@${variables.at(-1)!.name}0`, variables).problem).toBeUndefined()
      // A test value takes the place of the variable's own.
      expect(sent(`@${variables.at(-1)!.name}`, variables, { [`@[User::${variables.at(-1)!.name}]`]: { value: '' } }).problem).toBeUndefined()
    }
    const object = { ...variable('Any'), dataType: 'DT_UNKNOWN' }
    expect([object, { ...object, scope: 'Column' }].map(item => Object.values(sent('@Any + [Any]', [item]).overrides)[0]!.dataType)).toEqual(['Object', 'DT_UNKNOWN'])
    const own = (expression: string) => ({ ...variable('Own'), expression, designValue: '5' })
    expect(sent('@Own', [own('1 + 1')]).overrides).toEqual({ '@[User::Own]': { value: '5', isNull: false, dataType: 'DT_WSTR', expression: '1 + 1' } })
    expect(sent('@Own', [own('1'.repeat(ssisExpressionLimits.maxExpressionChars + 1))]).problem).toBeDefined()
    expect(sent('@Own', [own('@[User::V128]'), ...tooMany]).overrides['@[User::V128]']).toBeDefined()
    const saved = { scope: 'User', name: 'Path', dataType: 'DT_WSTR', valuePreview: '', expression: '@[User::Folder] + "x"' }
    const folder = { ...saved, name: 'Folder', expression: '@[User::V128]' }
    expect(sent('@[User::Path]', [...tooMany, saved, folder]).overrides['@[User::V128]']).toBeDefined()
    expect(sent('@[User::Path]', [variable('V128', `${long}x`), saved, folder]).problem).toBeDefined()
  })
})

describe('ExpressionEditorModal', () => {
  it('does not evaluate with a saved value where the unsaved one cannot be sent', async () => {
    vi.useFakeTimers()
    const evaluate = vi.fn(async (_input: SsisEvaluateExpressionInput): Promise<SsisEvaluateExpressionResult> => ({
      valid: true, resultType: 'DT_WSTR', resultValue: 'old', isNull: false, tokens: [], diagnostics: [], referencedVariables: []
    }))
    const variables = [{ scope: 'User', name: 'Long', dataType: 'DT_WSTR', valuePreview: 'x'.repeat(ssisExpressionLimits.maxOverrideValueChars + 1), unsaved: true as const }]
    mount(createElement(ExpressionEditorModal, { request: { projectId: 'proj-1', packageId: 'pkg-1', targetLabel: 'Task', propertyName: 'Expression', initialExpression: '@[User::Long]', variables }, evaluate, onApply: vi.fn(), onCancel: vi.fn() }))
    await act(async () => { vi.advanceTimersByTime(300); await Promise.resolve() })
    expect(evaluate).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('Evaluation unavailable')
    expect(document.body.textContent).toContain('This expression uses more unsaved values than a preview can take.')
  })

  it('evaluates an assignment as one only where the caller accepts it', async () => {
    vi.useFakeTimers()
    const evaluate = vi.fn(async (_input: SsisEvaluateExpressionInput): Promise<SsisEvaluateExpressionResult> => ({
      valid: true, resultType: 'DT_I4', resultValue: '1', isNull: false, tokens: [], diagnostics: [], referencedVariables: []
    }))
    for (const allowAssignment of [true, false]) {
      mount(createElement(ExpressionEditorModal, { request: { projectId: 'proj-1', packageId: 'pkg-1', targetLabel: 'Task', propertyName: 'Expression', initialExpression: '@[User::X] = 1', allowAssignment }, evaluate, onApply: vi.fn(), onCancel: vi.fn() }))
      await act(async () => { vi.advanceTimersByTime(300); await Promise.resolve() })
      expect(evaluate.mock.lastCall![0].allowAssignment).toBe(allowAssignment || undefined)
    }
  })

  it('evaluates live with test overrides and supports double-click insert from 3-column picker', async () => {
    vi.useFakeTimers()
    const evalMock = vi.fn(async (input: SsisEvaluateExpressionInput): Promise<SsisEvaluateExpressionResult> => {
      const ov = input.overrides?.['@[User::StagingRowCount]']
      const count = ov?.isNull ? null : (ov?.value ?? '142800')
      return {
        valid: true,
        resultType: 'DT_WSTR(40)',
        resultValue: count === null ? null : `Rows: ${count}`,
        isNull: count === null,
        tokens: [],
        diagnostics: [],
        referencedVariables: [{
          token: '@[User::StagingRowCount]',
          namespace: 'User',
          name: 'StagingRowCount',
          isColumn: false,
          dataType: 'DT_I4',
          sensitive: false,
          resolvedValue: count ?? 'NULL',
          isOverride: !!ov
        }]
      }
    })
    const onApply = vi.fn()
    const onCancel = vi.fn()

    const host = mount(createElement(ExpressionEditorModal, {
      request: {
        projectId: 'proj-1',
        packageId: 'pkg-1',
        scopeId: 'Package\\Seq',
        targetLabel: 'User::SummaryText',
        propertyName: 'DT_WSTR(100)',
        initialExpression: '"Rows: " + (DT_WSTR, 10)@[User::StagingRowCount]',
        variables: [
          { scope: 'User', name: 'StagingRowCount', dataType: 'DT_I4', valuePreview: '142800' },
          { scope: '$Project', name: 'TargetBatchDate', dataType: 'DT_WSTR(4000)', valuePreview: '2026-12-03' }
        ]
      },
      evaluate: evalMock,
      onApply,
      onCancel
    }))

    await act(async () => {
      vi.advanceTimersByTime(150)
      await Promise.resolve()
    })

    // Single overlaid syntax-highlighted editor: highlight layer is aria-hidden overlay, no duplicate stacked highlight bar (#1)
    expect(host.querySelector('.ssis-expr-highlight-bar')).toBeNull()
    expect(host.querySelector('.ssis-expr-highlight-layer')?.getAttribute('aria-hidden')).toBe('true')
    expect(evalMock).toHaveBeenCalledWith(expect.objectContaining({ scopeId: 'Package\\Seq' }))
    expect(host.textContent).toContain('Valid · DT_WSTR(40)')
    expect(host.textContent).toContain('Rows: 142800')

    // Change interactive test override -> live re-evaluation
    const overrideInput = host.querySelector<HTMLInputElement>('input[aria-label="Test Override for @[User::StagingRowCount]"]')!
    expect(overrideInput).toBeTruthy()
    act(() => { setInputValue(overrideInput, '500') })
    await act(async () => {
      vi.advanceTimersByTime(150)
      await Promise.resolve()
    })
    expect(host.textContent).toContain('Rows: 500')

    // Toggle NULL checkbox on override -> shows NULL badge
    const nullCheck = host.querySelector<HTMLInputElement>('input[aria-label="Set @[User::StagingRowCount] to NULL"]')!
    act(() => { nullCheck.click() })
    await act(async () => {
      vi.advanceTimersByTime(150)
      await Promise.resolve()
    })
    expect(host.querySelector('.ssis-expr-live-value')?.textContent).toContain('NULL')

    // Double-click a function in picker -> inserts into textarea
    const fnBtn = [...host.querySelectorAll('.ssis-expr-ref-item')].find(b => b.querySelector('code')?.textContent === 'UPPER') as HTMLButtonElement
    expect(fnBtn).toBeTruthy()
    act(() => { fnBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    const ta = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="SSIS Expression Input"]')!
    expect(ta.value).toContain('UPPER()')

    // Apply expression
    const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply Expression')!
    act(() => { applyBtn.click() })
    expect(onApply).toHaveBeenCalledWith(ta.value)
  })

  it('formats and inserts Data Flow columns as [Name] and supports keyboard Enter/Space and focus tips (P0-10 & P2-09)', async () => {
    vi.useFakeTimers()
    const evalMock = vi.fn(async (): Promise<SsisEvaluateExpressionResult> => ({
      valid: true,
      resultType: 'DT_R8',
      resultValue: '42',
      isNull: false,
      tokens: [],
      diagnostics: [],
      referencedVariables: []
    }))
    const host = mount(createElement(ExpressionEditorModal, {
      request: {
        projectId: 'proj-1',
        propertyName: 'DerivedColumn1',
        targetLabel: 'Derived Column',
        initialExpression: '',
        variables: [
          { scope: 'Column', name: 'GrossAmt', dataType: 'DT_NUMERIC', valuePreview: '12.50' },
          { scope: 'User', name: 'TaxRate', dataType: 'DT_R8', valuePreview: '0.08' }
        ]
      },
      evaluate: evalMock,
      onApply: vi.fn(),
      onCancel: vi.fn()
    }))

    const items = [...host.querySelectorAll<HTMLButtonElement>('.ssis-expr-ref-item')]
    const colBtn = items.find(b => b.querySelector('code')?.textContent === '[GrossAmt]')
    const badColBtn = items.find(b => b.querySelector('code')?.textContent === '@[Column::GrossAmt]')
    const varBtn = items.find(b => b.querySelector('code')?.textContent === '@[User::TaxRate]')
    expect(colBtn).toBeTruthy()
    expect(badColBtn).toBeUndefined()
    expect(varBtn).toBeTruthy()

    // Focus updates footer tip for variable/column items
    act(() => { colBtn!.focus() })
    expect(host.querySelector('.ssis-expr-tip')?.textContent).toContain('[GrossAmt] (DT_NUMERIC) = 12.50')

    // Double-click inserts [GrossAmt] and focuses the textarea synchronously so immediate Space typing goes to the editor
    act(() => { colBtn!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    const ta = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="SSIS Expression Input"]')!
    expect(ta.value).toBe('[GrossAmt]')
    expect(document.activeElement).toBe(ta)

    // Keyboard Enter and Space insert snippets in picker
    act(() => { varBtn!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect(ta.value).toContain('@[User::TaxRate]')
    const fnBtn = items.find(b => b.querySelector('code')?.textContent === 'TRIM')!
    act(() => { fnBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true })) })
    expect(ta.value).toContain('TRIM()')
  })

  it('delays spinner, gates underlines to evaluatedExpression, parses DT_BOOL 1/-1, and ignores post-unmount evals (P2-09)', async () => {
    vi.useFakeTimers()
    let resolvePending: ((res: SsisEvaluateExpressionResult) => void) | null = null
    const evalMock = vi.fn((input: SsisEvaluateExpressionInput) => new Promise<SsisEvaluateExpressionResult>(resolve => {
      if (input.expression === 'BAD') {
        resolve({
          valid: false,
          resultType: '',
          resultValue: null,
          isNull: false,
          tokens: [],
          diagnostics: [{ code: 'EXPR001', severity: 'error', message: 'Syntax error', start: 0, length: 3 }],
          referencedVariables: [
            { token: '@[User::FlagOne]', namespace: 'User', name: 'FlagOne', isColumn: false, dataType: 'DT_BOOL', sensitive: false, resolvedValue: '1', isOverride: false },
            { token: '@[User::FlagNeg]', namespace: 'User', name: 'FlagNeg', isColumn: false, dataType: 'DT_BOOL', sensitive: false, resolvedValue: '-1', isOverride: false }
          ]
        })
      } else {
        resolvePending = resolve
      }
    }))

    const host = mount(createElement(ExpressionEditorModal, {
      request: { projectId: 'proj-1', propertyName: 'Expression', targetLabel: 'Expr', initialExpression: 'BAD' },
      evaluate: evalMock,
      onApply: vi.fn(),
      onCancel: vi.fn()
    }))

    // No spinner immediately on mount
    expect(host.querySelector('.ssis-expr-diag-area')!.childElementCount).toBe(0)
    expect(host.querySelector('.ssis-expr-eval-spinner')).toBeNull()

    // Fast eval resolves at 110ms -> error underline applied & no spinner flashed
    await act(async () => {
      vi.advanceTimersByTime(120)
      await Promise.resolve()
    })
    expect(host.querySelector('.ssis-expr-eval-spinner')).toBeNull()
    expect(host.querySelector('.is-diag-error')).not.toBeNull()
    // The message is said once, in the list, which is there (and announced) before it has anything to say.
    expect(host.querySelector('.ssis-expr-live-main')!.textContent!.split('Syntax error')).toHaveLength(2)
    expect(host.querySelector('.ssis-expr-diag-area')!.getAttribute('aria-live')).toBe('polite')

    // DT_BOOL "1" and "-1" both render as True
    const flagOne = host.querySelector<HTMLSelectElement>('select[aria-label="Test Override for @[User::FlagOne]"]')!
    const flagNeg = host.querySelector<HTMLSelectElement>('select[aria-label="Test Override for @[User::FlagNeg]"]')!
    expect(flagOne.value).toBe('True')
    expect(flagNeg.value).toBe('True')

    // Typing clears stale underlines immediately (evaluatedExpression !== expression) and does not show spinner yet
    const ta = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="SSIS Expression Input"]')!
    act(() => { setInputValue(ta, 'BAD + 1') })
    expect(host.querySelector('.is-diag-error')).toBeNull()
    expect(host.querySelector('.ssis-expr-eval-spinner')).toBeNull()

    // Pending eval past 250ms shows delayed spinner
    await act(async () => {
      vi.advanceTimersByTime(260)
      await Promise.resolve()
    })
    expect(host.querySelector('.ssis-expr-eval-spinner')).not.toBeNull()
    expect(resolvePending).not.toBeNull()

    // Unmount before pending eval resolves: resolving afterwards must not throw or warn
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const fn of cleanups.splice(0)) fn()
    await act(async () => {
      resolvePending!({
        valid: true,
        resultType: 'DT_I4',
        resultValue: '1',
        isNull: false,
        tokens: [],
        diagnostics: [],
        referencedVariables: []
      })
      await Promise.resolve()
    })
    expect(errorSpy).not.toHaveBeenCalled()
  })
})

describe('what the Expression Editor lists', () => {
  const evaluate = vi.fn(async (_input: SsisEvaluateExpressionInput): Promise<SsisEvaluateExpressionResult> => ({
    valid: true, resultType: 'DT_I4', resultValue: '1', isNull: false, tokens: [], diagnostics: [], referencedVariables: []
  }))
  const open = (request: Partial<SsisExpressionEditorRequest>, loadScope: (request: SsisExpressionEditorRequest) => Promise<SsisExpressionScope>) => {
    evaluate.mockClear()
    const host = mount(createElement(ExpressionEditorModal, {
      request: { projectId: 'proj-1', packageId: 'pkg-1', targetLabel: 'Task', propertyName: 'Expression', initialExpression: '1', ...request }, loadScope, evaluate, onApply: vi.fn(), onCancel: vi.fn()
    }))
    return { list: () => host.querySelector('.ssis-expr-ref-col')!.textContent!.replace('Variables & parametersDouble-click to insert', ''), filter: (text: string) => act(() => { setInputValue(host.querySelector<HTMLInputElement>('input[type="search"]')!, text) }) }
  }
  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(300) })
  const studioWith = (api: object) => {
    const studio = new SsisStudioService({ platform: 'win32', ...api } as unknown as ConstructorParameters<typeof SsisStudioService>[0])
    cleanups.push(() => studio.dispose())
    return studio
  }

  it('reads the variables of the package for a request without them, and evaluates where they are', async () => {
    vi.useFakeTimers()
    let answer: (scope: SsisExpressionScope) => void = () => {}
    const loadScope = vi.fn((_request: SsisExpressionEditorRequest) => new Promise<SsisExpressionScope>(resolve => { answer = resolve }))
    const { list, filter } = open({ scopeId: 'Package\\Seq\\New Task' }, loadScope)
    expect(loadScope).toHaveBeenCalledOnce()
    await settle()
    expect(list()).toBe('Loading variables…')
    expect(evaluate).not.toHaveBeenCalled()
    await act(async () => { answer({ variables: [{ scope: 'User', name: 'Score', dataType: 'DT_I4', valuePreview: '7' }], scopeId: 'Package\\Seq' }) })
    await settle()
    expect(list()).toBe('@[User::Score]7')
    expect(evaluate.mock.lastCall![0]).toMatchObject({ scopeId: 'Package\\Seq', packageId: 'pkg-1' })
    expect(evaluate.mock.lastCall![0]).not.toHaveProperty('parentScopeIds')
    // The backend has the values of the package itself.
    expect(evaluate.mock.lastCall![0].overrides).toBeUndefined()
    filter('nothing like it')
    expect(list()).toBe('No matching variables.')
    const moved = open({ scopeId: 'Package\\Other\\Seq' }, async () => ({ variables: [], scopeId: 'Package\\Seq', parentScopeIds: ['Package\\Other', 'Package'] }))
    await settle()
    await settle()
    expect(moved.list()).toBe('No variables or parameters here.')
    expect(evaluate.mock.lastCall![0]).toMatchObject({ scopeId: 'Package\\Seq', parentScopeIds: ['Package\\Other', 'Package'] })
  })

  it('says why its list is empty', async () => {
    vi.useFakeTimers()
    const none = open({}, async () => ({ variables: [] })), failed = open({ scopeId: 'Package\\Seq' }, async () => { throw new Error('locked') })
    await settle()
    expect(none.list()).toBe('No variables or parameters here.')
    expect(failed.list()).toBe('The variables of the package could not be read.')
    expect(evaluate.mock.lastCall![0].scopeId).toBeUndefined()
  })

  it('lists the package\'s variables after the columns of a Data Flow, and keeps a list that is already whole', async () => {
    vi.useFakeTimers()
    const loadScope = vi.fn(async () => ({ variables: [{ scope: 'User', name: 'Rate', dataType: 'DT_R8' }] }))
    const flow = open({ variables: [{ scope: 'Column', name: 'Amount', dataType: 'DT_I4' }] }, loadScope)
    await settle()
    expect(flow.list()).toBe('[Amount]DT_I4@[User::Rate]DT_R8')
    loadScope.mockClear()
    const whole = open({ variables: [{ scope: 'System', name: 'PackageName', dataType: 'DT_WSTR' }] }, loadScope)
    await settle()
    expect(whole.list()).toBe('@[System::PackageName]DT_WSTR')
    expect(loadScope).not.toHaveBeenCalled()
  })

  it('finds the closest scope the saved package has', () => {
    const at = (refId: string | undefined) => nearestScopeId(varsSnapshot.scopes, refId)
    expect(['package\\seq', 'Package\\Seq\\New Task', 'Package\\Seq\\DF\\Derived Column', 'Package\\New', 'Package'].map(at)).toEqual(['Package\\Seq', 'Package\\Seq', 'Package\\Seq\\DF', 'Package', 'Package'])
    expect([undefined, '', '{4444}'].map(at)).toEqual([undefined, undefined, undefined])
    // A handler stands in the item it is for, at any depth.
    expect(['Package.EventHandlers[OnError]\\Mail', 'Package\\Seq.EventHandlers[OnError]', 'Package\\Seq.EventHandlers[OnError]\\Mail', 'Package\\Seq\\DF.EventHandlers[OnError]\\New\\Mail'].map(at)).toEqual(['Package', 'Package\\Seq', 'Package\\Seq', 'Package\\Seq\\DF'])
    const names = (scopeId?: string) => expressionVariableRefs(varsSnapshot, { scopeId }).map(item => `${item.scope}::${item.name}`)
    expect(names()).toEqual(['$Project::TargetBatchDate', 'User::StagingRowCount', 'System::PackageName'])
    expect(names('Package\\Seq\\DF')).toEqual(['$Project::TargetBatchDate', 'User::StagingRowCount', 'User::ArchivePath', 'System::PackageName'])
  })

  // The open package the snapshot was saved from, with the DTSIDs both have.
  const item = (refId: string, dtsId: string, executables: readonly SsisExecutableDto[] = [], eventHandlers: readonly SsisEventHandlerDto[] = []): SsisExecutableDto => ({
    id: dtsId, refId, dtsId, objectName: refId.split('\\').at(-1)!, creationName: 'STOCK:SEQUENCE', kind: 'Sequence', isContainer: true, disabled: false, delayValidation: false,
    hasDataFlow: false, dataFlowComponentCount: 0, propertyExpressions: [], executables, precedenceConstraints: [], eventHandlers
  })
  const handler = (refId: string, executables: readonly SsisExecutableDto[]): SsisEventHandlerDto => ({ id: '{EH}', refId, dtsId: '{EH}', eventName: 'OnError', disabled: false, executables, precedenceConstraints: [] })
  const savedIds: Record<string, string> = { Package: '{P}', 'Package\\Seq': '{S}', 'Package\\OtherSeq': '{O}', 'Package\\Seq\\DF': '{D}' }
  const saved = { ...varsSnapshot, scopes: varsSnapshot.scopes.map(scope => ({ ...scope, dtsId: savedIds[scope.id]! })) }
  const model = (executables: readonly SsisExecutableDto[]): PackageDesignerModel => ({ executables, precedenceConstraints: [], eventHandlers: [], layout: { version: 1, controlFlow: { nodes: {}, annotations: [] }, dataFlows: {}, eventHandlers: {} } as unknown as PackageDesignerModel['layout'] })

  it('keeps the variables of a container that was renamed or moved and not saved', () => {
    const at = (executables: readonly SsisExecutableDto[], refId: string) => {
      const position = scopePosition(saved.scopes, refId, scopeItemsAround(model(executables), refId))
      return [position.scopeId, position.parentScopeIds, expressionVariableRefs(saved, position).filter(ref => ref.scope === 'User').map(ref => ref.name)]
    }
    const flow = (parent: string) => item(`${parent}\\DF`, '{D}'), other = item('Package\\OtherSeq', '{O}')
    const own = ['StagingRowCount', 'ArchivePath']
    // As saved, and renamed: the data flow, a component in it, a new task and a task in a new handler.
    expect(at([item('Package\\Seq', '{S}', [flow('Package\\Seq')]), other], 'Package\\Seq\\DF')).toEqual(['Package\\Seq\\DF', undefined, own])
    const renamed = [item('Package\\Renamed', '{S}', [flow('Package\\Renamed'), item('Package\\Renamed\\New', '{N}')], [handler('Package\\Renamed.EventHandlers[OnError]', [item('Package\\Renamed.EventHandlers[OnError]\\Mail', '{M}')])]), other]
    for (const refId of ['Package\\Renamed\\DF', 'package\\renamed\\df\\Derived Column']) expect(at(renamed, refId)).toEqual(['Package\\Seq\\DF', undefined, own])
    for (const refId of ['Package\\Renamed', 'Package\\Renamed\\New', 'Package\\Renamed.EventHandlers[OnError]\\Mail']) expect(at(renamed, refId)).toEqual(['Package\\Seq', undefined, own])
    // Another container that took the name has none of its variables, and neither has one whose name only starts alike.
    expect(at([item('Package\\Renamed', '{S}'), item('Package\\Seq', '{X}', [item('Package\\Seq\\Task', '{T}')])], 'Package\\Seq\\Task')).toEqual(['Package', undefined, ['StagingRowCount']])
    expect(at([item('Package\\Seq', '{S}'), item('Package\\Seq.2', '{X}')], 'Package\\Seq.2')).toEqual(['Package', undefined, ['StagingRowCount']])
    // Moved, it has its own variables and those of its new surroundings.
    const start = { executables: [item('Package\\Seq', '{S}', [flow('Package\\Seq')]), other], precedenceConstraints: [], layout: { nodes: {}, annotations: [] } }
    const moved = reparentExecutables(start, new Set(['{S}']), '{O}', 0, 0).state.executables
    expect(at(moved, 'Package\\OtherSeq\\Seq\\DF')).toEqual(['Package\\Seq\\DF', ['Package\\Seq', 'Package\\OtherSeq', 'Package'], ['StagingRowCount', 'ArchivePath', 'SiblingSecretVar']])
    const left = reparentExecutables(start, new Set(['{D}']), null, 0, 0).state.executables
    expect(at(left, 'Package\\DF')).toEqual(['Package\\Seq\\DF', ['Package'], ['StagingRowCount']])
    expect(ssisEvaluateExpressionSchema.safeParse({ expression: '1', parentScopeIds: ['Package'] }).success).toBe(true)
    expect(ssisEvaluateExpressionSchema.safeParse({ expression: '1', parentScopeIds: Array(129).fill('Package') }).success).toBe(false)
    expect([['User::X'], [''], ['x'.repeat(261)], Array(1_025).fill('User::X')].map(removedVariables => ssisEvaluateExpressionSchema.safeParse({ expression: '1', removedVariables }).success)).toEqual([true, false, false, false])
  })

  it('reads a package, or the parameters of a project, without counting as an editor of it', async () => {
    const getPackageVariables = vi.fn(async () => ({ ok: true, value: { ...varsSnapshot, fileSha256: 'a'.repeat(64) } }))
    const getProjectParams = vi.fn(async () => ({ ok: true, value: { parameters: [
      { id: '1', name: 'Tag', dataType: 9, dataTypeName: 'Int32', sensitive: false, required: false, hasValue: true, value: '3', description: '' },
      { id: '2', name: 'Key', dataType: 18, dataTypeName: 'String', sensitive: true, required: false, hasValue: true, value: null, description: '' }
    ] } }))
    const studio = studioWith({ ssisStudio: { getPackageVariables, getProjectParams, onWorkspaceChanged: () => () => {}, onRecentChanged: () => () => {} } })
    const give = vi.spyOn((studio as unknown as { connPkgCtrl: { changes: { give(): void } } }).connPkgCtrl.changes, 'give')
    const request = { projectId: 'proj-1', targetLabel: '', propertyName: '', initialExpression: '' }
    const scope = await studio.getExpressionScope({ ...request, packageId: 'pkg-1', scopeId: 'Package\\Seq\\New Task' })
    expect(scope.scopeId).toBe('Package\\Seq')
    expect(scope.variables.map(item => item.name)).toContain('ArchivePath')
    expect(give).not.toHaveBeenCalled()
    expect(await studio.getExpressionScope(request)).toEqual({ variables: [
      { scope: '$Project', name: 'Tag', dataType: 'DT_I4', valuePreview: '3' }, { scope: '$Project', name: 'Key', dataType: 'DT_WSTR(4000)', valuePreview: '[SENSITIVE]' }
    ] })
  })

  it('gets its scope from the studio', async () => {
    const { default: SsisStudioModals } = await import('../src/renderer/src/ssis-studio/SsisStudioModals')
    const { WorkbenchProvider } = await import('../src/renderer/src/core/WorkbenchContext')
    vi.useFakeTimers()
    evaluate.mockClear()
    const studio = studioWith({ ssisStudio: { getPackageVariables: async () => ({ ok: true, value: saved }), onWorkspaceChanged: () => () => {}, onRecentChanged: () => () => {} } })
    vi.spyOn(studio, 'evaluateExpression').mockImplementation(evaluate)
    // The package is open in its designer, where the container is renamed and not saved.
    let open = model([item('Package\\Seq', '{S}', [item('Package\\Seq\\DF', '{D}')])])
    const properties = new SsisPropertiesStore(), source = createPackageLivePropertySource({
      packageId: 'pkg-1', getModel: () => open, getGraphMeta: () => ({ packageName: 'Nightly', refId: 'Package' }) as SsisPackageGraphDto, getAuthoritativeDataFlows: () => ({}), getProjectProtectionLevel: () => undefined,
      getRevision: () => 1, subscribe: () => () => {}, commitModel: next => { open = next }, isDirty: () => true, save: async () => true
    })
    cleanups.push(() => properties.dispose())
    properties.registerLiveSource(source)
    const target = { kind: 'executable' as const, packageId: 'pkg-1', executableId: '{S}' } as Parameters<typeof source.apply>[0]
    expect(source.apply(target, source.describe(target)!.find(row => row.value === 'Seq')!.id, 'Renamed')).toBe(true)
    mount(createElement(WorkbenchProvider, { workbench: { ssisStudio: studio, ssisDocuments: { properties } } as never, children: createElement(SsisStudioModals, { liveConnections: [] as never }) }))
    const request = { projectId: 'proj-1', packageId: 'pkg-1', targetLabel: 'Task', propertyName: 'Expression', initialExpression: '@[User::ArchivePath]' }
    for (const [scopeId, listed] of [['Package\\Renamed\\DF', true], ['Package', false]] as const) {
      await act(async () => { void openExpressionEditor({ ...request, scopeId }) })
      await settle()
      expect(document.querySelector('[role="listbox"][aria-label="Variables and parameters"]')!.textContent!.includes('@[User::ArchivePath]')).toBe(listed)
      expect(evaluate.mock.lastCall![0].scopeId).toBe(listed ? 'Package\\Seq\\DF' : 'Package')
    }
  })
})

describe('UI-009: SSIS variable and Project.params validation', () => {
  type Host = ConstructorParameters<typeof VariablesSessionStore>[0]
  type ParamsHost = ConstructorParameters<typeof ProjectParamsSessionStore>[0]
  const documents = { registerDirtyDocument: () => ({ dispose: () => {} }), markDocumentClean: () => {} }
  const variablesStore = (loadVariables: Host['loadVariables'], saveVariables: Host['saveVariables']) =>
    new VariablesSessionStore({ loadVariables, saveVariables, ...documents })
  const paramsStore = (loadParams: ParamsHost['loadParams'], saveParams: ParamsHost['saveParams'], setSecret: ParamsHost['setSecret']) =>
    new ProjectParamsSessionStore({ loadParams, saveParams, setSecret, ...documents })
  const refusal = (row: number, field: 'name' | 'value') => Object.assign(new Error(`Row ${row} ('x'): refused`), { code: 'INVALID_PARAMS', details: { row, field } })

  it('marks the row the backend refused until that field is edited, and leaves its save to the backend', async () => {
    const base = { scopeId: 'Package', scopeName: 'DailyWarehouseLoad', scopeKind: 'package' as const, namespace: 'Contoso.Etl', readOnly: false, raiseChangedEvent: false, evaluateAsExpression: false, expression: '', evaluationError: null }
    const loaded: SsisPackageVariablesSnapshot = { ...varsSnapshot, variables: [
      { ...base, id: 'v1', dtsId: '{V1}', name: 'Order Count', dataType: 3, dataTypeName: 'Int32', ssisType: 'DT_I4', value: '5', hasValue: true, sensitive: false, evaluatedPreview: '5' },
      { ...base, id: 'v2', dtsId: '{V2}', name: 'RunAt', dataType: 7, dataTypeName: 'DateTime', ssisType: 'DT_DATE', value: '2026-12-28', hasValue: true, sensitive: false, evaluatedPreview: '2026-12-28' },
      { ...base, id: 'v3', dtsId: '{V3}', name: 'Port', dataType: 3, dataTypeName: 'Int32', ssisType: 'DT_I4', value: null, hasValue: true, sensitive: true, evaluatedPreview: '[SENSITIVE]' }
    ] }
    const saveVariables = vi.fn<Host['saveVariables']>(async () => loaded)
    const store = variablesStore(async () => loaded, saveVariables)
    const host = mount(createElement(VariablesDock, { projectId: 'p', packageId: 'k', packageName: 'LoadSales.dtsx', loadVariables: async () => loaded, saveVariables, sessionStore: store }))
    await act(async () => { await Promise.resolve() })
    // Neither the name with a space nor a namespace of the package's own stops the save of another variable.
    expect(host.querySelectorAll('[aria-invalid="true"]')).toHaveLength(0)
    const save = async () => { await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Save')!.click(); await Promise.resolve() }) }
    const runAt = host.querySelector<HTMLInputElement>('input[aria-label="Value for RunAt"]')!, row = runAt.closest('tr')!
    // A date only the backend refuses.
    act(() => { setInputValue(runAt, 'Fri, 01/01/32') })
    expect(runAt.getAttribute('aria-invalid')).toBeNull()

    saveVariables.mockRejectedValueOnce(refusal(2, 'value'))
    await save()
    expect(runAt.title).toBe('Value is not a valid DateTime (DT_DATE).')
    expect(runAt.getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(runAt)
    expect(row.querySelector('.ssis-eval-preview-text')).toBeNull()
    expect(host.querySelector('.ssis-inline-banner')).toBeNull()
    expect(store.get('k')!.error).toBe('Cannot save package variables: Contoso.Etl::RunAt — Value is not a valid DateTime (DT_DATE).')

    // Another row's edit keeps the mark, and the next save asks the backend again.
    act(() => { setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="Value for Order Count"]')!, '6') })
    expect(runAt.getAttribute('aria-invalid')).toBe('true')
    saveVariables.mockRejectedValueOnce(refusal(3, 'value'))
    await save()
    expect(saveVariables).toHaveBeenCalledTimes(2)
    // A masked value has no field: its type is marked, and the row refused before no longer is.
    const portType = host.querySelector<HTMLSelectElement>('select[aria-label="Data Type for Port"]')!
    expect(runAt.getAttribute('aria-invalid')).toBeNull()
    expect(portType.title).toBe('The secret value is not a valid Int32 (DT_I4).')
    expect(document.activeElement).toBe(portType)
    act(() => {
      portType.value = '8'
      portType.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(host.querySelectorAll('[aria-invalid="true"]')).toHaveLength(0)

    saveVariables.mockRejectedValueOnce(refusal(1, 'name'))
    await save()
    expect(host.querySelector('input[aria-label="Variable Name Order Count"]')?.getAttribute('aria-invalid')).toBe('true')

    // Any other failure marks no row.
    act(() => { setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="Variable Name Order Count"]')!, 'Orders') })
    saveVariables.mockRejectedValueOnce(new Error('The file is read-only.'))
    await save()
    expect(store.get('k')!.error).toBe('The file is read-only.')
    expect(host.querySelectorAll('[aria-invalid="true"]')).toHaveLength(0)
  })

  it('says that an encrypted Project.params cannot be read instead of showing no parameters, and sends no save', async () => {
    const params: SsisProjectParamsSnapshot = { projectKey: 'p', protectionLevel: 'EncryptAllWithUserKey', requiresPassword: false, locked: false, unreadable: true, parameters: [] }
    const saveParams = vi.fn(async () => params)
    const store = paramsStore(async () => params, saveParams, async () => true)
    const host = mount(createElement(ProjectParamsTab, { projectId: 'p', projectName: 'SalesETL', loadParams: async () => params, saveParams, setSecret: async () => true, sessionStore: store }))
    await act(async () => { await Promise.resolve() })
    expect(host.textContent).toContain('Project.params cannot be read')
    expect(host.textContent).toContain('Parameters unknown')
    expect(host.textContent).not.toContain('No project parameters defined yet')
    expect(host.textContent).not.toContain('0 parameters')
    expect(host.querySelector<HTMLButtonElement>('button[title="Add Parameter"]')!.disabled).toBe(true)
    // Not by the button, but by a caller of the store.
    act(() => { store.addRow('p') })
    expect(await store.save('p')).toBe(false)
    expect(saveParams).not.toHaveBeenCalled()
  })

  it('says only the latest refusal, and nothing once a secret that was refused is typed anew', async () => {
    const params: SsisProjectParamsSnapshot = { projectKey: 'p', protectionLevel: 'DontSaveSensitive', requiresPassword: false, locked: false, parameters: [
      { id: '{P1}', name: 'Rows', dataType: 9, dataTypeName: 'Int32', sensitive: false, required: false, hasValue: true, value: '1', description: '' },
      { id: '{P2}', name: 'Port', dataType: 9, dataTypeName: 'Int32', sensitive: true, required: false, hasValue: false, value: null, description: '' }
    ] }
    const store = paramsStore(async () => params, async () => { throw new Error('The file is read-only.') }, async () => true)
    await store.load('p', 'SalesETL')
    const session = store.get('p')!, set = (value: string) => store.updateRow('p', session.rows[0]!.localKey, { value })
    set('2')
    await store.save('p')
    expect(session.error).toBe('The file is read-only.')
    // The document is still unsaved, so typing or cancelling a secret keeps what the save said.
    store.secretDraftChanged('p')
    expect(session.error).toBe('The file is read-only.')
    expect(await store.stageSecret('p', session.rows[1]!.localKey, 'abc')).toBe(false)
    expect(session.error).toBe('$Project::Port — Value is not a valid Int32 (DT_I4).')
    store.secretDraftChanged('p')
    expect(session.error).toBe('')
    set('abc')
    expect(await store.save('p')).toBe(false)
    expect(session.error).toBe('Cannot save Project.params: $Project::Rows — Value is not a valid Int32 (DT_I4).')
    // The same holds when the save fails after a secret was refused.
    set('3')
    expect(await store.stageSecret('p', session.rows[1]!.localKey, 'abc')).toBe(false)
    await store.save('p')
    store.secretDraftChanged('p')
    expect(session.error).toBe('The file is read-only.')
  })

  it('shows the refused field whoever asked for the save, and takes no focus for a refused secret', async () => {
    const saves = new Map<string, () => Promise<boolean>>()
    const registered = {
      registerDirtyDocument: (doc: { readonly id: string }, save: () => Promise<boolean>) => { saves.set(doc.id, save); return { dispose: () => {} } },
      markDocumentClean: () => {}
    }
    const filterOf = (host: HTMLElement, label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
    const button = (host: HTMLElement, text: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === text)!

    const base = varsSnapshot.variables[0]!
    const vars: SsisPackageVariablesSnapshot = { ...varsSnapshot, variables: [
      { ...base, id: 'v1', dtsId: '{V1}', name: 'Rows', dataType: 3, value: '5', sensitive: false, evaluateAsExpression: false, expression: '' },
      { ...base, id: 'v2', dtsId: '{V2}', name: 'BatchDate', dataType: 8, value: 'x', sensitive: false, evaluateAsExpression: false, expression: '' }
    ] }
    const saveVariables = vi.fn<Host['saveVariables']>(async () => { throw refusal(1, 'value') })
    const variables = new VariablesSessionStore({ loadVariables: async () => vars, saveVariables, ...registered })
    const pane = mount(createElement(VariablesDock, { projectId: 'p', packageId: 'k', packageName: 'LoadSales.dtsx', loadVariables: async () => vars, saveVariables, sessionStore: variables }))
    await act(async () => { await Promise.resolve() })
    const rows = () => pane.querySelector<HTMLInputElement>('input[aria-label="Value for Rows"]')
    const varFilter = filterOf(pane, 'Filter Package Variables')
    act(() => { setInputValue(rows()!, 'abc') })
    // Twice without an edit between: each refusal is shown. Then one that only the backend finds.
    for (const wrong of ['abc', 'abc', '7']) {
      if (wrong === '7') act(() => { setInputValue(rows()!, wrong) })
      act(() => { setInputValue(varFilter, 'batch'); variables.setScopeFilter('k', 'kind:package'); varFilter.focus() })
      expect(rows()).toBeNull()
      await act(async () => { expect(await saves.get('ssis-vars:k')!()).toBe(false) })
      expect(varFilter.value).toBe('')
      expect(rows()?.getAttribute('aria-invalid')).toBe('true')
      expect(document.activeElement).toBe(rows())
    }
    expect(saveVariables).toHaveBeenCalledTimes(1)
    // Neither an edit nor a filter after it takes the focus back.
    act(() => { varFilter.focus(); setInputValue(varFilter, 'row') })
    expect(document.activeElement).toBe(varFilter)

    const params: SsisProjectParamsSnapshot = { projectKey: 'p', protectionLevel: 'DontSaveSensitive', requiresPassword: false, locked: false, parameters: [
      { id: '{P1}', name: 'Rows', dataType: 9, dataTypeName: 'Int32', sensitive: false, required: false, hasValue: true, value: '1', description: '' },
      { id: '{P2}', name: 'Port', dataType: 9, dataTypeName: 'Int32', sensitive: true, required: false, hasValue: false, value: null, description: '' }
    ] }
    const store = new ProjectParamsSessionStore({ loadParams: async () => params, saveParams: async () => params, setSecret: async () => true, ...registered })
    const tab = mount(createElement(ProjectParamsTab, { projectId: 'p', projectName: 'SalesETL', loadParams: async () => params, saveParams: async () => params, setSecret: async () => true, sessionStore: store }))
    await act(async () => { await Promise.resolve() })
    const value = () => tab.querySelector<HTMLInputElement>('input[aria-label="Value for Rows"]')
    const paramFilter = filterOf(tab, 'Filter Project Parameters')
    act(() => { setInputValue(value()!, 'abc') })
    act(() => { setInputValue(paramFilter, 'Port'); paramFilter.focus() })
    expect(value()).toBeNull()
    await act(async () => { expect(await saves.get('ssis-params:p')!()).toBe(false) })
    expect(paramFilter.value).toBe('')
    expect(document.activeElement).toBe(value())

    act(() => { button(tab, 'Set Secret').click() })
    const secret = tab.querySelector<HTMLInputElement>('input[aria-label="New Secret Value for Port"]')!
    act(() => { setInputValue(secret, 'abc'); secret.focus() })
    await act(async () => {
      secret.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await Promise.resolve()
    })
    expect(document.activeElement).toBe(secret)
  })

  it('focuses the field the notification names, also when another wrong row passes the filter or the pane is behind another tab', async () => {
    const registered = { registerDirtyDocument: () => ({ dispose: () => {} }), markDocumentClean: () => {} }
    const mountPane = (draw: (visible: boolean) => ReturnType<typeof createElement>) => {
      const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
      const show = (visible: boolean) => act(async () => { root.render(draw(visible)) })
      cleanups.push(() => { act(() => { root.unmount() }) })
      return { host, show }
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] })
    const frame = () => act(async () => { vi.advanceTimersByTime(50) })

    const base = varsSnapshot.variables[0]!
    const variable = { ...base, dataType: 3, value: '5', sensitive: false, evaluateAsExpression: false, expression: '' }
    const vars: SsisPackageVariablesSnapshot = { ...varsSnapshot, variables: [
      { ...variable, id: 'v1', dtsId: '{V1}', name: 'BatchDate' },
      { ...variable, id: 'v2', dtsId: '{V2}', name: 'RowThreshold' }
    ] }
    const variables = new VariablesSessionStore({ loadVariables: async () => vars, saveVariables: async () => vars, ...registered })
    const pane = mountPane(visible => createElement(VariablesDock, { projectId: 'p', packageId: 'k', packageName: 'LoadSales.dtsx', visible, loadVariables: async () => vars, saveVariables: async () => vars, sessionStore: variables }))
    const parameter = { dataType: 9, dataTypeName: 'Int32', sensitive: false, required: false, hasValue: true, value: '1', description: '' }
    const params: SsisProjectParamsSnapshot = { projectKey: 'p', protectionLevel: 'DontSaveSensitive', requiresPassword: false, locked: false, parameters: [
      { ...parameter, id: '{P1}', name: 'BatchDate' },
      { ...parameter, id: '{P2}', name: 'RowThreshold' }
    ] }
    const store = new ProjectParamsSessionStore({ loadParams: async () => params, saveParams: async () => params, setSecret: async () => true, ...registered })
    const tab = mountPane(visible => createElement(ProjectParamsTab, { projectId: 'p', projectName: 'SalesETL', visible, loadParams: async () => params, saveParams: async () => params, setSecret: async () => true, sessionStore: store }))

    for (const { pane: { host, show }, name, filterLabel, save } of [
      { pane, name: 'Variable Name', filterLabel: 'Filter Package Variables', save: () => variables.save('k') },
      { pane: tab, name: 'Parameter Name', filterLabel: 'Filter Project Parameters', save: () => store.save('p') }
    ]) {
      await show(true)
      const input = (label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
      const filter = input(filterLabel)!, wrongName = () => input(`${name} BatchDate]`)
      const refuse = () => act(async () => { expect(await save()).toBe(false) })
      act(() => { setInputValue(input(`${name} BatchDate`)!, 'BatchDate]') })
      act(() => { setInputValue(input('Value for RowThreshold')!, 'abc') })
      act(() => { setInputValue(filter, 'RowThreshold') })
      expect(wrongName()).toBeNull()
      await refuse()
      expect(filter.value).toBe('')
      expect(document.activeElement).toBe(wrongName())

      // Behind another tab the request waits, and the press that shows the pane moves the focus before the field takes it.
      const elsewhere = document.body.appendChild(document.createElement('button'))
      elsewhere.focus()
      await show(false)
      await refuse()
      await frame()
      expect(document.activeElement).toBe(elsewhere)
      await show(true)
      elsewhere.focus()
      await frame()
      expect(document.activeElement).toBe(wrongName())

      // Once only, and not after an edit.
      elsewhere.focus()
      await show(false); await show(true); await frame()
      expect(document.activeElement).toBe(elsewhere)
      await show(false)
      await refuse()
      act(() => { setInputValue(wrongName()!, 'BatchDate') })
      await show(true); await frame()
      expect(document.activeElement).toBe(elsewhere)
    }
  })

  it('does not mark a row that was edited while the backend was refusing it', async () => {
    const loaded: SsisPackageVariablesSnapshot = { ...varsSnapshot, variables: varsSnapshot.variables.slice(0, 1) }
    let refuse!: () => void
    const store = variablesStore(async () => loaded, () => new Promise((_, reject) => { refuse = () => reject(refusal(1, 'value')) }))
    await store.load('p', 'k', 'LoadSales.dtsx')
    const key = store.get('k')!.rows[0]!.localKey, saved = store.save('k')
    store.updateRow('k', key, { value: '7' })
    refuse()
    expect(await saved).toBe(false)
    expect(store.get('k')!.rows[0]!.refusal).toBeUndefined()
    expect(store.get('k')!.showRefusal).toBeUndefined()
  })

  it('marks a refused row whose preview was calculated while the save ran, until it gets another expression', async () => {
    const loaded: SsisPackageVariablesSnapshot = { ...varsSnapshot, variables: varsSnapshot.variables.slice(0, 1) }
    let refuse!: () => void
    const store = variablesStore(async () => loaded, () => new Promise((_, reject) => { refuse = () => reject(refusal(1, 'value')) }))
    await store.load('p', 'k', 'LoadSales.dtsx')
    const key = store.get('k')!.rows[0]!.localKey, saved = store.save('k')
    store.showPreviews('k', store.get('k')!.rows.map(row => ({ ...row, evaluatedPreview: '7', previewBasis: '0' })))
    refuse()
    expect(await saved).toBe(false)
    expect(store.get('k')!.rows[0]).toMatchObject({ evaluatedPreview: '7', refusal: { field: 'value' } })
    expect(store.get('k')!.showRefusal).toMatchObject({ localKey: key, field: 'value' })

    const followed = store.followRow('k', key)
    expect(await store.editFollowed({ projectId: 'p', packageId: 'k', packageName: 'LoadSales.dtsx' }, followed, () => ({ expression: '1', evaluateAsExpression: true }))).toEqual({ applied: true })
    followed.dispose()
    expect(store.get('k')!.rows[0]!.refusal).toBeUndefined()
  })

  it('marks the data type of a project parameter whose secret the backend refused, until the type or the secret changes', async () => {
    const loaded: SsisProjectParamsSnapshot = { projectKey: 'p', protectionLevel: 'DontSaveSensitive', requiresPassword: false, locked: false, parameters: [
      { id: '{P1}', name: 'ApiToken', dataType: 18, dataTypeName: 'String', sensitive: true, required: false, hasValue: true, value: null, description: '' }
    ] }
    const saveParams = vi.fn<ParamsHost['saveParams']>(async () => { throw refusal(1, 'value') })
    const store = paramsStore(async () => loaded, saveParams, async () => true)
    const host = mount(createElement(ProjectParamsTab, { projectId: 'p', projectName: 'SalesETL', loadParams: async () => loaded, saveParams, setSecret: async () => true, sessionStore: store }))
    await act(async () => { await Promise.resolve() })
    const type = host.querySelector<HTMLSelectElement>('select[aria-label="Data Type for ApiToken"]')!
    const refuse = async () => {
      act(() => {
        type.value = '9'
        type.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Save Changes'))!.click(); await Promise.resolve() })
      expect(type.title).toBe('The secret value is not a valid Int32 (DT_I4).')
      expect(document.activeElement).toBe(type)
    }
    await refuse()
    expect(host.querySelector('.ssis-inline-banner')).toBeNull()
    expect(store.get('p')!.error).toBe('Cannot save Project.params: $Project::ApiToken — The secret value is not a valid Int32 (DT_I4).')
    act(() => { setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="Description for ApiToken"]')!, 'Port') })
    expect(type.getAttribute('aria-invalid')).toBe('true')
    await act(async () => { await store.stageSecret('p', store.get('p')!.rows[0]!.localKey, '42') })
    expect(type.getAttribute('aria-invalid')).toBeNull()
    await refuse()
    act(() => {
      type.value = '18'
      type.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(type.getAttribute('aria-invalid')).toBeNull()
  })

  it('enforces SSIS identifier rules and typed design values in Zod save schemas', () => {
    const projectId = '11111111-1111-4111-8111-111111111111'
    const packageId = '22222222-2222-4222-8222-222222222222'

    // Invalid names rejected
    for (const badName of ['Row]Bad::x', 'a::b', 'Bad[0', 'Tab\there', '']) {
      expect(ssisSavePackageVariablesSchema.safeParse({
        packageId,
        variables: [{
          scopeId: 'Package', namespace: 'User', name: badName, dataType: 8, value: 'ok',
          sensitive: false, clearSecret: false, readOnly: false, raiseChangedEvent: false,
          evaluateAsExpression: false, expression: ''
        }]
      }).success, `var name ${badName}`).toBe(false)

      expect(ssisSaveProjectParamsSchema.safeParse({
        projectId,
        parameters: [{
          name: badName, dataType: 18, sensitive: false, required: false,
          value: 'ok', clearSecret: false, description: ''
        }]
      }).success, `param name ${badName}`).toBe(false)
    }

    // Any other name is written in brackets, and only the backend knows which namespaces a package already has.
    for (const name of ['Order Count', 'Load-Date', 'Rows#', '1st', 'a:b']) {
      expect(ssisSavePackageVariablesSchema.safeParse({
        packageId,
        variables: [{
          scopeId: 'Package', namespace: 'Contoso.Etl [old]', name, dataType: 8, value: 'ok',
          sensitive: false, clearSecret: false, readOnly: false, raiseChangedEvent: false,
          evaluateAsExpression: false, expression: ''
        }]
      }).success, `var name ${name}`).toBe(true)
      expect(ssisSaveProjectParamsSchema.safeParse({
        projectId,
        parameters: [{ name, dataType: 18, sensitive: false, required: false, value: 'ok', clearSecret: false, description: '' }]
      }).success, `param name ${name}`).toBe(true)
    }

    // Invalid typed values rejected
    const badVarValues: readonly (readonly [number, string])[] = [
      [3, 'not a number'],
      [3, '2147483648'],
      [11, 'maybe'],
      [7, '2026-02-30'],
      [72, 'not-a-guid'],
      [14, '1e5'],
      [17, '-1']
    ]
    for (const [dataType, value] of badVarValues) {
      expect(ssisSavePackageVariablesSchema.safeParse({
        packageId,
        variables: [{
          scopeId: 'Package', namespace: 'User', name: 'RowThreshold', dataType, value,
          sensitive: false, clearSecret: false, readOnly: false, raiseChangedEvent: false,
          evaluateAsExpression: false, expression: ''
        }]
      }).success, `var type ${dataType} value ${value}`).toBe(false)
    }

    const badParamValues: readonly (readonly [number, string])[] = [
      [9, 'not a number'],
      [3, 'maybe'],
      [16, '2026-02-30'],
      [15, 'abc']
    ]
    for (const [dataType, value] of badParamValues) {
      expect(ssisSaveProjectParamsSchema.safeParse({
        projectId,
        parameters: [{
          name: 'RowThreshold', dataType, sensitive: false, required: false,
          value, clearSecret: false, description: ''
        }]
      }).success, `param type ${dataType} value ${value}`).toBe(false)
    }

    // Valid values and expression-driven variables pass
    expect(ssisSavePackageVariablesSchema.safeParse({
      packageId,
      variables: [
        { scopeId: 'Package', namespace: 'User', name: 'RowThreshold', dataType: 3, value: '500', sensitive: false, clearSecret: false, readOnly: false, raiseChangedEvent: false, evaluateAsExpression: false, expression: '' },
        { scopeId: 'Package', namespace: 'User', name: 'RunAt', dataType: 7, value: '2026-12-03 14:30:00', sensitive: false, clearSecret: false, readOnly: false, raiseChangedEvent: false, evaluateAsExpression: false, expression: '' },
        { scopeId: 'Package', namespace: 'User', name: 'BatchGuid', dataType: 72, value: '{12345678-1234-1234-1234-1234567890AB}', sensitive: false, clearSecret: false, readOnly: false, raiseChangedEvent: false, evaluateAsExpression: false, expression: '' },
        { scopeId: 'Package', namespace: 'User', name: 'ExprVar', dataType: 3, value: 'ignored', sensitive: false, clearSecret: false, readOnly: false, raiseChangedEvent: false, evaluateAsExpression: true, expression: '1 + 2' }
      ]
    }).success).toBe(true)
  })

  it('VariablesDock marks invalid values and names, suppresses green preview, refuses save, and opens pre-existing bad packages cleanly', async () => {
    const preExistingBadSnapshot: SsisPackageVariablesSnapshot = {
      ...varsSnapshot,
      variables: [
        {
          id: 'v-bad-int', dtsId: '{BI}', scopeId: 'Package', scopeName: 'DailyWarehouseLoad', scopeKind: 'package',
          namespace: 'User', name: 'RowThreshold', dataType: 3, dataTypeName: 'Int32', ssisType: 'DT_I4',
          value: 'not a number', hasValue: true, sensitive: false, readOnly: false, raiseChangedEvent: false,
          evaluateAsExpression: false, expression: '', evaluatedPreview: null,
          evaluationError: 'Value is not a valid Int32 (DT_I4).'
        },
        {
          id: 'v-bad-bool', dtsId: '{BB}', scopeId: 'Package', scopeName: 'DailyWarehouseLoad', scopeKind: 'package',
          namespace: 'User', name: 'BadFlag', dataType: 11, dataTypeName: 'Boolean', ssisType: 'DT_BOOL',
          value: 'maybe', hasValue: true, sensitive: false, readOnly: false, raiseChangedEvent: false,
          evaluateAsExpression: false, expression: '', evaluatedPreview: null,
          evaluationError: 'Value is not a valid Boolean (DT_BOOL).'
        },
        {
          id: 'v-bad-name', dtsId: '{BN}', scopeId: 'Package', scopeName: 'DailyWarehouseLoad', scopeKind: 'package',
          namespace: 'User', name: 'Row]Bad::x', dataType: 8, dataTypeName: 'String', ssisType: 'DT_WSTR(4000)',
          value: 'hello', hasValue: true, sensitive: false, readOnly: false, raiseChangedEvent: false,
          evaluateAsExpression: false, expression: '', evaluatedPreview: 'hello', evaluationError: null
        }
      ]
    }
    const loadVariables = vi.fn(async () => preExistingBadSnapshot)
    const saveVariables = vi.fn(async (input: { readonly projectId?: string; readonly packageId: string; readonly variables: readonly SsisVariableSaveItem[] }) => ({
      ...preExistingBadSnapshot,
      variables: input.variables.map((v, i) => ({
        id: `saved-${i}`, dtsId: v.dtsId ?? `{S${i}}`, scopeId: v.scopeId, scopeName: 'DailyWarehouseLoad', scopeKind: 'package' as const,
        namespace: v.namespace, name: v.name, dataType: v.dataType, dataTypeName: 'Int32', ssisType: 'DT_I4',
        value: v.value ?? '', hasValue: Boolean(v.value), sensitive: v.sensitive, readOnly: v.readOnly,
        raiseChangedEvent: v.raiseChangedEvent, evaluateAsExpression: v.evaluateAsExpression,
        expression: v.expression, evaluatedPreview: v.value ?? '', evaluationError: null
      }))
    }))

    const store = variablesStore(loadVariables, saveVariables)
    const host = mount(createElement(VariablesDock, {
      projectId: 'proj-1',
      packageId: 'pkg-bad',
      packageName: 'LoadSales.dtsx',
      sessionStore: store,
      loadVariables,
      saveVariables
    }))
    await act(async () => { await Promise.resolve() })

    // Pre-existing bad rows open cleanly with aria-invalid, tooltips, and NO green preview on bad values
    const thresholdRow = host.querySelector<HTMLTableRowElement>('tr[data-var-name="User::RowThreshold"]')!
    const thresholdVal = thresholdRow.querySelector<HTMLInputElement>('input[aria-label="Value for RowThreshold"]')!
    expect(thresholdVal.getAttribute('aria-invalid')).toBe('true')
    expect(thresholdVal.title).toContain('Int32')
    expect(thresholdRow.querySelector('.ssis-eval-preview-text')).toBeNull()
    expect(thresholdRow.querySelector('.ssis-pill.error')?.textContent).toContain('Int32')

    const badFlagSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Value for BadFlag"]')!
    expect(badFlagSelect.getAttribute('aria-invalid')).toBe('true')
    expect(badFlagSelect.title).toContain('Boolean')

    const badNameInput = host.querySelector<HTMLInputElement>('input[aria-label="Variable Name Row]Bad::x"]')!
    expect(badNameInput.getAttribute('aria-invalid')).toBe('true')
    expect(badNameInput.title).toContain('cannot contain [ ] :: or control characters')

    // In the name, the message stands at the field, as in the task editors.
    act(() => { badNameInput.focus() })
    const told = document.getElementById(badNameInput.getAttribute('aria-describedby')!)!
    expect([told.textContent, told.getAttribute('role'), badNameInput.title]).toEqual(['Variable name cannot contain [ ] :: or control characters.', 'alert', ''])
    act(() => { badNameInput.blur() })
    expect(told.isConnected).toBe(false)
    expect(badNameInput.title).toContain('cannot contain [ ] ::')

    // Fix RowThreshold -> green preview returns and aria-invalid clears, while remaining errors still refuse Save
    act(() => { setInputValue(thresholdVal, '100') })
    expect(thresholdVal.getAttribute('aria-invalid')).toBeNull()
    expect(thresholdRow.querySelector('.ssis-eval-preview-text')?.textContent).toBe('100')

    const saveBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Save')!
    await act(async () => { saveBtn.click(); await Promise.resolve() })
    expect(saveVariables).toHaveBeenCalledTimes(0)
    // The first edit takes what the notification says away.
    expect(store.get('pkg-bad')!.error).toBe("Cannot save package variables (2 issues): User::BadFlag — Value is not a valid Boolean (DT_BOOL).")

    // Changing RowThreshold back to invalid text immediately strips green preview
    act(() => { setInputValue(thresholdVal, 'bad text') })
    expect(store.get('pkg-bad')!.error).toBe('')
    expect(thresholdVal.getAttribute('aria-invalid')).toBe('true')
    expect(thresholdRow.querySelector('.ssis-eval-preview-text')).toBeNull()

    // Fix all 3 invalid rows -> Save succeeds
    act(() => {
      setInputValue(thresholdVal, '250')
      badFlagSelect.value = 'True'
      badFlagSelect.dispatchEvent(new Event('change', { bubbles: true }))
      setInputValue(badNameInput, 'RowGood')
    })
    expect(host.querySelectorAll('[aria-invalid="true"]').length).toBe(0)
    await act(async () => { saveBtn.click(); await Promise.resolve() })
    expect(saveVariables).toHaveBeenCalledTimes(1)
    expect(saveVariables.mock.calls[0]![0].variables.map(v => `${v.name}=${v.value}`)).toEqual([
      'RowThreshold=250',
      'BadFlag=True',
      'RowGood=hello'
    ])
  })

  it('ProjectParamsTab marks invalid values and names, refuses save and bad sensitive staging, and opens pre-existing bad Project.params cleanly', async () => {
    const badParamsSnapshot: SsisProjectParamsSnapshot = {
      projectKey: 'proj-bad',
      protectionLevel: 'DontSaveSensitive',
      requiresPassword: false,
      locked: false,
      parameters: [
        { id: '{P1}', name: 'RowThreshold', dataType: 9, dataTypeName: 'Int32', sensitive: false, required: false, hasValue: true, value: 'not a number', description: '' },
        { id: '{P2}', name: 'Row]Bad::x', dataType: 18, dataTypeName: 'String', sensitive: false, required: false, hasValue: true, value: 'ok', description: '' },
        { id: '{P3}', name: 'SecretPort', dataType: 9, dataTypeName: 'Int32', sensitive: true, required: false, hasValue: false, value: null, description: '' }
      ]
    }
    const loadParams = vi.fn(async () => badParamsSnapshot)
    const saveParams = vi.fn(async (input: { readonly projectId: string; readonly parameters: readonly SsisProjectParamSaveItem[] }) => ({
      ...badParamsSnapshot,
      parameters: input.parameters.map((p, i) => ({
        id: p.id ?? `{S${i}}`, name: p.name, dataType: p.dataType, dataTypeName: 'Int32',
        sensitive: p.sensitive, required: p.required, hasValue: Boolean(p.value), value: p.sensitive ? null : (p.value ?? ''), description: p.description
      }))
    }))
    const setSecret = vi.fn(async () => true)

    const store = paramsStore(loadParams, saveParams, setSecret)
    const host = mount(createElement(ProjectParamsTab, {
      projectId: 'proj-bad-id',
      projectName: 'SalesETL',
      sessionStore: store,
      loadParams,
      saveParams,
      setSecret
    }))
    await act(async () => { await Promise.resolve() })

    // Pre-existing invalid value and name open cleanly with aria-invalid + tooltip
    const valInput = host.querySelector<HTMLInputElement>('input[aria-label="Value for RowThreshold"]')!
    expect(valInput.getAttribute('aria-invalid')).toBe('true')
    expect(valInput.title).toContain('Int32')

    const badNameInput = host.querySelector<HTMLInputElement>('input[aria-label="Parameter Name Row]Bad::x"]')!
    expect(badNameInput.getAttribute('aria-invalid')).toBe('true')
    expect(badNameInput.title).toContain('cannot contain [ ] :: or control characters')

    // Trying to stage a non-integer secret for sensitive Int32 parameter refuses without echoing the secret
    const setSecretBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Set Secret')!
    act(() => { setSecretBtn.click() })
    const secretInput = host.querySelector<HTMLInputElement>('input[aria-label="New Secret Value for SecretPort"]')!
    act(() => { setInputValue(secretInput, 'SECRET_NOT_INT_XYZ') })
    expect(secretInput.getAttribute('aria-invalid')).toBe('true')
    const setBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Set')!
    await act(async () => { setBtn.click(); await Promise.resolve() })
    expect(setSecret).toHaveBeenCalledTimes(0)
    expect(store.get('proj-bad-id')!.error).toContain('Int32')
    expect(store.get('proj-bad-id')!.error).not.toContain('SECRET_NOT_INT_XYZ')
    // Correcting the secret takes the notice away before Set is pressed.
    act(() => { setInputValue(secretInput, '42') })
    expect(store.get('proj-bad-id')!.error).toBe('')

    // Editing one field makes dirty -> clicking Save refuses while the other row is still invalid
    act(() => { setInputValue(valInput, '42') })
    expect(valInput.getAttribute('aria-invalid')).toBeNull()
    const saveBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Save Changes'))!
    await act(async () => { saveBtn.click(); await Promise.resolve() })
    expect(saveParams).toHaveBeenCalledTimes(0)
    expect(host.querySelector('.ssis-inline-banner')).toBeNull()
    expect(store.get('proj-bad-id')!.error).toContain('Cannot save Project.params')

    // Fixing the invalid name lets Save succeed
    act(() => { setInputValue(badNameInput, 'RowGood') })
    await act(async () => { saveBtn.click(); await Promise.resolve() })
    expect(saveParams).toHaveBeenCalledTimes(1)
    expect(saveParams.mock.calls[0]![0].parameters.find(p => p.name === 'RowThreshold')?.value).toBe('42')
    expect(saveParams.mock.calls[0]![0].parameters.find(p => p.name === 'RowGood')?.previousName).toBe('Row]Bad::x')
  })

  it('takes the names C# SsisDesignValidation takes', () => {
    const taken = (name: string) => validateSsisName(name, 'Name') === null
    expect(['_ok_1', 'Übersicht_2', 'Order Count', 'Load-Date', 'Rows#', 'a:b', '😀', 'a'.repeat(256)].filter(name => !taken(name))).toEqual([])
    expect(['', ' ', 'a'.repeat(257), 'Row]Bad', 'Row[Bad', 'a::b', 'a\u0001b', '\uD800', '\uFFFF'].filter(taken)).toEqual([])
    const tooLongParam = ssisSaveProjectParamsSchema.safeParse({
      projectId: '11111111-1111-4111-8111-111111111111',
      parameters: [{ name: 'a'.repeat(257), dataType: 18, sensitive: false, required: false, value: '', clearSecret: false, description: '' }]
    })
    expect(tooLongParam.success).toBe(false)
    if (!tooLongParam.success) {
      expect(tooLongParam.error.issues[0]?.message).toContain('256')
    }
  })

  it('handles type switches, clearing fx on bad design value, duplicates, and reveals hidden filtered invalid rows on Save', async () => {
    const snapshot: SsisPackageVariablesSnapshot = {
      ...varsSnapshot,
      variables: [
        {
          id: 'v-str', dtsId: '{S1}', scopeId: 'Package', scopeName: 'DailyWarehouseLoad', scopeKind: 'package',
          namespace: 'User', name: 'TextVar', dataType: 8, dataTypeName: 'String', ssisType: 'DT_WSTR(4000)',
          value: 'not-a-number', hasValue: true, sensitive: false, readOnly: false, raiseChangedEvent: false,
          evaluateAsExpression: false, expression: '', evaluatedPreview: 'not-a-number', evaluationError: null
        },
        {
          id: 'v-fx', dtsId: '{S2}', scopeId: 'Package', scopeName: 'DailyWarehouseLoad', scopeKind: 'package',
          namespace: 'User', name: 'FxInt', dataType: 3, dataTypeName: 'Int32', ssisType: 'DT_I4',
          value: 'bad-under-fx', hasValue: true, sensitive: false, readOnly: false, raiseChangedEvent: false,
          evaluateAsExpression: true, expression: '1 + 2', evaluatedPreview: '3', evaluationError: null
        },
        {
          id: 'v-cy', dtsId: '{S3}', scopeId: 'Package\\Seq', scopeName: 'Load Sequence', scopeKind: 'container',
          namespace: 'User', name: 'Budget', dataType: 6, dataTypeName: 'Decimal', ssisType: 'DT_CY',
          value: '10.50', hasValue: true, sensitive: false, readOnly: false, raiseChangedEvent: false,
          evaluateAsExpression: false, expression: '', evaluatedPreview: '10.50', evaluationError: null
        }
      ]
    }
    const exprHook = vi.fn(async () => ({ accepted: true, expression: '' }))
    cleanups.push(registerExpressionEditorHook(exprHook))
    const saveVariables = vi.fn(async () => snapshot)

    const host = mount(createElement(VariablesDock, {
      projectId: 'proj-1',
      packageId: 'pkg-trans',
      packageName: 'LoadSales.dtsx',
      loadVariables: async () => snapshot,
      saveVariables
    }))
    await act(async () => { await Promise.resolve() })

    // DT_CY fallback option has a distinct label from Decimal (code 14)
    const cySelect = host.querySelector<HTMLSelectElement>('select[aria-label="Data Type for Budget"]')!
    const optionTexts = [...cySelect.options].map(o => o.textContent)
    expect(optionTexts).toContain('Decimal (DT_CY)')
    expect(optionTexts.filter(t => t === 'Decimal').length).toBe(1)

    // Switching TextVar from String (8) -> Int32 (3) immediately marks value invalid & removes green preview
    const textTypeSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Data Type for TextVar"]')!
    const textRow = host.querySelector<HTMLTableRowElement>('tr[data-var-name="User::TextVar"]')!
    act(() => {
      textTypeSelect.value = '3'
      textTypeSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(textRow.querySelector<HTMLInputElement>('input[aria-label="Value for TextVar"]')?.getAttribute('aria-invalid')).toBe('true')
    expect(textRow.querySelector('.ssis-eval-preview-text')).toBeNull()

    // Filter hides TextVar -> clicking Save resets filter, reveals TextVar, and focuses the invalid input!
    const filterInput = host.querySelector<HTMLInputElement>('input[aria-label="Filter Package Variables"]')!
    act(() => { setInputValue(filterInput, 'Budget') })
    expect(host.querySelector('input[aria-label="Value for TextVar"]')).toBeNull()

    const saveBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Save')!
    await act(async () => { saveBtn.click(); await Promise.resolve() })
    expect(saveVariables).toHaveBeenCalledTimes(0)
    const revealedRow = host.querySelector<HTMLTableRowElement>('tr[data-var-name="User::TextVar"]')!
    const revealedVal = revealedRow.querySelector<HTMLInputElement>('input[aria-label="Value for TextVar"]')!
    const revealedTypeSelect = revealedRow.querySelector<HTMLSelectElement>('select[aria-label="Data Type for TextVar"]')!
    expect(revealedVal).not.toBeNull()
    expect(document.activeElement).toBe(revealedVal)

    // Switching TextVar back to String (8) clears aria-invalid and restores green preview
    act(() => {
      revealedTypeSelect.value = '8'
      revealedTypeSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(revealedVal.getAttribute('aria-invalid')).toBeNull()
    expect(revealedRow.querySelector('.ssis-eval-preview-text')?.textContent).toBe('not-a-number')

    // Clearing fx on FxInt exposes its invalid underlying design value -> aria-invalid + no green preview
    const fxBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Edit Expression for User::FxInt"]')!
    await act(async () => { fxBtn.click(); await Promise.resolve() })
    const fxRow = host.querySelector<HTMLTableRowElement>('tr[data-var-name="User::FxInt"]')!
    expect(fxRow.querySelector<HTMLInputElement>('input[aria-label="Value for FxInt"]')?.getAttribute('aria-invalid')).toBe('true')
    expect(fxRow.querySelector('.ssis-eval-preview-text')).toBeNull()

    // Duplicate name in same scope marks both name inputs invalid
    const fxNameInput = fxRow.querySelector<HTMLInputElement>('input[aria-label="Variable Name FxInt"]')!
    act(() => { setInputValue(fxNameInput, 'TextVar') })
    expect(fxNameInput.getAttribute('aria-invalid')).toBe('true')
    expect(fxNameInput.title).toBe('There is more than one variable User::TextVar in the scope DailyWarehouseLoad. Rename or remove all but one.')
  })

  it('ProjectParamsTab guards Enter on empty secret draft and focuses row fields (not open secret draft) on failed Save', async () => {
    const snap: SsisProjectParamsSnapshot = {
      projectKey: 'proj-focus',
      protectionLevel: 'DontSaveSensitive',
      requiresPassword: false,
      locked: false,
      parameters: [
        { id: '{S1}', name: 'SecretPort', dataType: 9, dataTypeName: 'Int32', sensitive: true, required: false, hasValue: false, value: null, description: '' },
        { id: '{S2}', name: 'RowThreshold', dataType: 9, dataTypeName: 'Int32', sensitive: false, required: false, hasValue: true, value: '10', description: '' }
      ]
    }
    const setSecret = vi.fn(async () => true)
    const saveParams = vi.fn(async () => snap)
    const host = mount(createElement(ProjectParamsTab, {
      projectId: 'proj-focus-id',
      projectName: 'SalesETL',
      loadParams: async () => snap,
      saveParams,
      setSecret
    }))
    await act(async () => { await Promise.resolve() })

    // Open secret editor and press Enter while empty -> must NOT call setSecret
    const setSecretBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Set Secret')!
    act(() => { setSecretBtn.click() })
    const secretInput = host.querySelector<HTMLInputElement>('input[aria-label="New Secret Value for SecretPort"]')!
    await act(async () => {
      secretInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await Promise.resolve()
    })
    expect(setSecret).toHaveBeenCalledTimes(0)

    // Type invalid secret draft (Row 1 password input becomes aria-invalid) AND make Row 2 value invalid
    act(() => { setInputValue(secretInput, 'bad-secret') })
    expect(secretInput.getAttribute('aria-invalid')).toBe('true')
    const row2Val = host.querySelector<HTMLInputElement>('input[aria-label="Value for RowThreshold"]')!
    act(() => { setInputValue(row2Val, 'not-an-int') })
    expect(row2Val.getAttribute('aria-invalid')).toBe('true')

    // Clicking Save Changes must focus Row 2's invalid row field, NOT Row 1's ephemeral password input
    const saveBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Save Changes'))!
    await act(async () => { saveBtn.click(); await Promise.resolve() })
    expect(saveParams).toHaveBeenCalledTimes(0)
    expect(document.activeElement).toBe(row2Val)
  })
})

describe('the name of a new row', () => {
  const typed = (host: HTMLElement, text: string) => {
    const input = document.activeElement as HTMLInputElement
    expect([input.tagName, host.contains(input), input.value.slice(input.selectionStart!, input.selectionEnd!)]).toEqual(['INPUT', true, input.value])
    act(() => { setInputValue(input, text) })
    expect(document.activeElement).toBe(input)
    expect(input.value).toBe(text)
  }

  it('takes the focus after Add Variable, whatever the filters hide', async () => {
    const host = mount(createElement(VariablesDock, {
      projectId: 'proj-1', packageId: 'pkg-1', packageName: 'DailyWarehouseLoad.dtsx',
      loadVariables: async () => varsSnapshot, saveVariables: async () => varsSnapshot
    }))
    await act(async () => { await Promise.resolve() })
    const scope = host.querySelector<HTMLSelectElement>('select[aria-label="Filter Variables by Scope"]')!
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Filter Package Variables"]')!
    const add = () => act(() => { [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Add Variable'))!.click() })
    const filterScope = (value: string) => act(() => { scope.value = value; scope.dispatchEvent(new Event('change', { bubbles: true })) })
    const scopeOf = (name: string) => host.querySelector<HTMLSelectElement>(`select[aria-label="Scope for ${name}"]`)!.value

    act(() => { setInputValue(search, 'Variable') })
    add()
    typed(host, 'Row Count')
    expect(search.value).toBe('')
    expect(scopeOf('Row Count')).toBe('Package')

    // A filter by kind gets a variable in a scope of that kind; one that no scope has is dropped.
    filterScope('kind:dataFlow')
    add()
    typed(host, 'InDataFlow')
    expect([scope.value, scopeOf('InDataFlow')]).toEqual(['kind:dataFlow', 'Package\\Seq\\DF'])
    filterScope('kind:eventHandler')
    add()
    typed(host, 'InPackage')
    expect([scope.value, scopeOf('InPackage')]).toEqual(['all', 'Package'])
  })

  it('takes the focus after Add Parameter', async () => {
    const snapshot: SsisProjectParamsSnapshot = {
      projectKey: 'proj-key', protectionLevel: 'DontSaveSensitive', requiresPassword: false, locked: false,
      parameters: [{ id: '{1}', name: 'BatchName', dataType: 18, dataTypeName: 'String', sensitive: false, required: false, hasValue: true, value: 'Daily', description: '' }]
    }
    const host = mount(createElement(ProjectParamsTab, { projectId: 'proj-1', projectName: 'SalesEtl', loadParams: async () => snapshot, saveParams: async () => snapshot, setSecret: async () => true }))
    await act(async () => { await Promise.resolve() })
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Filter Project Parameters"]')!
    act(() => { setInputValue(search, 'Batch') })
    act(() => { [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Add Parameter'))!.click() })
    typed(host, 'Region')
    expect(search.value).toBe('')
  })

  /** Saves as the key does, without a click that takes the focus: refused, then accepted with a new id, then again with that id. */
  const keepsFocus = async (host: HTMLElement, save: () => Promise<boolean>, saved: () => string[]) => {
    const input = document.activeElement as HTMLInputElement
    for (const name of ['', 'Later', 'Latest']) {
      act(() => { setInputValue(input, name) })
      await act(async () => { expect(await save()).toBe(name !== '') })
      expect(document.activeElement).toBe(input)
      if (name) expect([saved().at(-1), input.value]).toEqual([name, name])
    }
    // A stored row without an id is known by its name, which a save can change.
    const old = host.querySelector<HTMLInputElement>('input[aria-label$=" Name NoId"]')!
    old.focus()
    act(() => { setInputValue(old, 'Renamed') })
    await act(async () => { await save() })
    expect(document.activeElement).toBe(old)
    expect([saved().includes('Renamed'), old.value]).toEqual([true, 'Renamed'])
    const keys = [...host.querySelectorAll<HTMLElement>('tr[data-row-key]')].map(row => row.dataset.rowKey)
    expect(new Set(keys).size).toBe(saved().length)
  }

  it('keeps the focus while a variable is saved', async () => {
    let stored: SsisPackageVariablesSnapshot = { ...varsSnapshot, variables: [...varsSnapshot.variables, { ...varsSnapshot.variables[0]!, id: '', dtsId: '', name: 'NoId' }] }
    const store = new VariablesSessionStore({
      loadVariables: async () => stored,
      saveVariables: async input => stored = {
        ...stored,
        variables: input.variables.map((item, index) => {
          const scope = stored.scopes.find(s => s.id === item.scopeId)!, id = item.dtsId ?? (item.name.startsWith('Late') ? `{NEW-${index}}` : '')
          return { ...varsSnapshot.variables[0]!, ...item, id, dtsId: id, scopeName: scope.name, scopeKind: scope.kind, value: item.value ?? null }
        })
      },
      registerDirtyDocument: () => ({ dispose: () => {} }),
      markDocumentClean: () => {}
    })
    const host = mount(createElement(VariablesDock, {
      projectId: 'proj-1', packageId: 'pkg-1', packageName: 'DailyWarehouseLoad.dtsx', sessionStore: store,
      loadVariables: async () => stored, saveVariables: async () => stored
    }))
    await act(async () => { await Promise.resolve() })
    act(() => { [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Add Variable'))!.click() })
    await keepsFocus(host, () => store.save('pkg-1'), () => stored.variables.map(v => v.name))
  })

  it('keeps the focus while a parameter is saved', async () => {
    const parameter = { id: '{1}', name: 'BatchName', dataType: 18, dataTypeName: 'String', sensitive: false, required: false, hasValue: true, value: 'Daily', description: '' }
    let stored: SsisProjectParamsSnapshot = {
      projectKey: 'proj-key', protectionLevel: 'DontSaveSensitive', requiresPassword: false, locked: false,
      parameters: [parameter, { ...parameter, id: '', name: 'NoId' }]
    }
    const store = new ProjectParamsSessionStore({
      loadParams: async () => stored,
      saveParams: async input => stored = {
        ...stored,
        parameters: input.parameters.map((item, index) => ({ ...parameter, ...item, id: item.id ?? (item.name.startsWith('Late') ? `{NEW-${index}}` : ''), value: item.value ?? null }))
      },
      setSecret: async () => true,
      registerDirtyDocument: () => ({ dispose: () => {} }),
      markDocumentClean: () => {}
    })
    const host = mount(createElement(ProjectParamsTab, {
      projectId: 'proj-1', projectName: 'SalesEtl', sessionStore: store,
      loadParams: async () => stored, saveParams: async () => stored, setSecret: async () => true
    }))
    await act(async () => { await Promise.resolve() })
    act(() => { [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Add Parameter'))!.click() })
    await keepsFocus(host, () => store.save('proj-1'), () => stored.parameters.map(p => p.name))
  })
})
