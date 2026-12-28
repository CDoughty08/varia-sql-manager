// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openExpressionEditor, registerExpressionEditorHook, type SsisExpressionEditorRequest } from '../src/shared/ssis-studio/expression-hook'
import {
  ssisEvaluateExpressionSchema,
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
import { expressionVariableRefs, nearestScopeId, scopeItemsAround, scopePosition, type SsisExpressionScope } from '../src/shared/ssis-studio/expression-scope'
import type { SsisEventHandlerDto, SsisExecutableDto, SsisPackageGraphDto } from '../src/shared/ssis-studio/graph'
import { reparentExecutables, type PackageDesignerModel } from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import { createPackageLivePropertySource } from '../src/renderer/src/ssis-studio/properties/package-live-source'
import { SsisPropertiesStore } from '../src/renderer/src/ssis-studio/properties/properties-store'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import ExpressionEditorModal from '../src/renderer/src/ssis-studio/ExpressionEditorModal'
import ProjectParamsTab from '../src/renderer/src/ssis-studio/ProjectParamsTab'
import { ProjectParamsSessionStore } from '../src/renderer/src/ssis-studio/params/ProjectParamsSessionStore'
import VariablesDock from '../src/renderer/src/ssis-studio/VariablesDock'
import { VariablesSessionStore } from '../src/renderer/src/ssis-studio/variables/VariablesSessionStore'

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
    const newSecretInput = host.querySelector<HTMLInputElement>('input[aria-label="New secret value for NewParam_1"]')!
    act(() => { setInputValue(newSecretInput, 'NEW_PARAM_SECRET') })
    const confirmNewSetBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Set')!
    await act(async () => { confirmNewSetBtn.click(); await Promise.resolve() })
    const newNameInput = host.querySelector<HTMLInputElement>('input[aria-label="Parameter name NewParam_1"]')!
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
    act(() => { host.querySelector<HTMLButtonElement>('button[aria-label="Clear secret for ApiToken"]')!.click() })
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
  it('lands on the variable a problem names, also when the filters hide it', async () => {
    const store = new VariablesSessionStore({ loadVariables: async () => varsSnapshot, saveVariables: async () => varsSnapshot, registerDirtyDocument: () => ({ dispose: () => {} }), markDocumentClean: () => {} })
    cleanups.push(() => store.dispose())
    await store.bindTarget({ projectId: 'proj-1', packageId: 'pkg-1', packageName: 'DailyWarehouseLoad' })
    store.revealVariable('pkg-1', 'User::StagingRowCount')
    const host = mount(createElement(VariablesDock, { projectId: 'proj-1', packageId: 'pkg-1', packageName: 'DailyWarehouseLoad', sessionStore: store, loadVariables: async () => varsSnapshot, saveVariables: async () => varsSnapshot }))
    const named = () => host.ownerDocument.activeElement?.getAttribute('aria-label')
    await act(async () => { await Promise.resolve() })
    expect(named()).toBe('Variable name StagingRowCount')

    act(() => { store.setFilter('pkg-1', 'archive'); store.setScopeFilter('pkg-1', 'kind:container') })
    expect(host.querySelector('input[aria-label="Variable name StagingRowCount"]')).toBeNull()
    // One the filters already show leaves them alone.
    act(() => store.revealVariable('pkg-1', 'User::ArchivePath'))
    expect([named(), store.get('pkg-1')!.filter]).toEqual(['Variable name ArchivePath', 'archive'])
    act(() => store.revealVariable('pkg-1', 'User::StagingRowCount'))
    expect([named(), store.get('pkg-1')!.filter, store.get('pkg-1')!.scopeFilter]).toEqual(['Variable name StagingRowCount', '', 'all'])

    // The same one again, from elsewhere; what is typed next stays.
    act(() => (document.activeElement as HTMLElement).blur())
    act(() => store.revealVariable('pkg-1', 'User::StagingRowCount'))
    expect(named()).toBe('Variable name StagingRowCount')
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

    expect(host.querySelector<HTMLInputElement>('input[aria-label="Variable name StagingRowCount"]')?.value).toBe('StagingRowCount')
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Variable name ArchivePath"]')?.value).toBe('ArchivePath')
    expect(host.textContent).not.toContain('PackageName')

    // Filter to Container scope -> hides Package-scoped StagingRowCount and keeps Container-scoped ArchivePath
    const scopeSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Filter variables by scope"]')!
    expect(scopeSelect.title).toMatch(/^All Scopes \(\d+\)$/)
    act(() => {
      scopeSelect.value = 'kind:container'
      scopeSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(scopeSelect.title).toBe('Containers')
    expect(host.querySelector('input[aria-label="Variable name StagingRowCount"]')).toBeNull()
    expect(host.querySelector('input[aria-label="Variable name ArchivePath"]')).not.toBeNull()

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
    const fxBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Edit expression for User::ArchivePath"]')!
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

describe('ExpressionEditorModal', () => {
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
    const overrideInput = host.querySelector<HTMLInputElement>('input[aria-label="Test override for @[User::StagingRowCount]"]')!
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
    const flagOne = host.querySelector<HTMLSelectElement>('select[aria-label="Test override for @[User::FlagOne]"]')!
    const flagNeg = host.querySelector<HTMLSelectElement>('select[aria-label="Test override for @[User::FlagNeg]"]')!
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
    return { list: () => host.querySelector('.ssis-expr-ref-col')!.textContent!.replace('Variables & ParametersDouble-click to insert', ''), filter: (text: string) => act(() => { setInputValue(host.querySelector<HTMLInputElement>('input[type="search"]')!, text) }) }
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
    const scope = host.querySelector<HTMLSelectElement>('select[aria-label="Filter variables by scope"]')!
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Filter package variables"]')!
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
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Filter project parameters"]')!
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
    const old = host.querySelector<HTMLInputElement>('input[aria-label$=" name NoId"]')!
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
