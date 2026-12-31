// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import type { SsisConnectionManagerView } from '../src/shared/ssis-studio/connections'
import type { SsisExecutableDto } from '../src/shared/ssis-studio/graph'
import type { SsisDataFlowComponentDto } from '../src/shared/ssis-studio/dataflow'
import { registerExpressionEditorHook, type SsisExpressionEditorRequest } from '../src/shared/ssis-studio/expression-hook'
import { registerSqlModel, unregisterSqlModel } from '../src/renderer/src/explorer/peek-editor'
import { SqlLanguageService } from '../src/renderer/src/languages/SqlLanguageService'
import { SnapshotStore } from '../src/renderer/src/core/store'
import SsisEditorModal from '../src/renderer/src/ssis-studio/editors/SsisEditorModal'
import { mergeExecutableEdit } from '../src/renderer/src/ssis-studio/editors/editor-merge'
import ExecuteSqlEditor from '../src/renderer/src/ssis-studio/editors/ExecuteSqlEditor'
import { ForEachLoopEditor } from '../src/renderer/src/ssis-studio/editors/LoopEditors'
import GenericPropertyGrid from '../src/renderer/src/ssis-studio/editors/GenericPropertyGrid'
import ConditionalSplitEditor from '../src/renderer/src/ssis-studio/editors/ConditionalSplitEditor'
import { packageVariableOptions } from '../src/renderer/src/ssis-studio/editors/variable-options'
import DerivedColumnEditor from '../src/renderer/src/ssis-studio/editors/DerivedColumnEditor'
import ScriptComponentEditor from '../src/renderer/src/ssis-studio/editors/ScriptComponentEditor'
import OleDbEditor from '../src/renderer/src/ssis-studio/editors/OleDbEditor'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

function mount(element: ReturnType<typeof createElement>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
  act(() => { root.render(element) })
  return {
    host,
    rerender: (next: ReturnType<typeof createElement>) => act(() => { root.render(next) })
  }
}

function setInputValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
}

function makeExec(overrides: Partial<SsisExecutableDto> = {}): SsisExecutableDto {
  return {
    id: '{11111111-1111-1111-1111-111111111111}',
    refId: 'Package\\Exec1',
    dtsId: '{11111111-1111-1111-1111-111111111111}',
    objectName: 'Exec1',
    creationName: 'Microsoft.ExecuteSQLTask',
    executableType: 'Microsoft.ExecuteSQLTask',
    kind: 'ExecuteSql',
    isContainer: false,
    disabled: false,
    delayValidation: false,
    hasDataFlow: false,
    dataFlowComponentCount: 0,
    propertyExpressions: [],
    executables: [],
    precedenceConstraints: [],
    eventHandlers: [],
    ...overrides
  }
}

function makeComponent(overrides: Partial<SsisDataFlowComponentDto> = {}): SsisDataFlowComponentDto {
  return {
    id: 'comp-1',
    refId: 'Package\\DFT\\Comp',
    name: 'Comp',
    componentClassId: 'Microsoft.DerivedColumn',
    kind: 'DerivedColumn',
    role: 'Transform',
    displayLabel: 'Derived Column',
    inputs: [{ id: 'in-1', refId: 'in-1', name: 'Input', isErrorOut: false, columnCount: 0 }],
    outputs: [{ id: 'out-1', refId: 'out-1', name: 'Output', isErrorOut: false, columnCount: 0 }],
    columns: [],
    ...overrides
  }
}

describe('P1-04 & P1-06: SsisEditorModal Escape guard, target keying, and dirty confirmation', () => {
  it('ignores defaultPrevented Escape so dismissing Monaco popups never closes the modal', () => {
    const onClose = vi.fn()
    const exec = makeExec()
    const { host } = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable: exec, onApply: vi.fn() },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))

    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!
    // Child handler calls preventDefault() before bubbling (simulating Monaco suggest/find Escape)
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!
    input.addEventListener('keydown', e => { if (e.key === 'Escape') e.preventDefault() }, { once: true })
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(onClose).not.toHaveBeenCalled()

    // Non-prevented Escape closes when clean
    act(() => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('offers the connections of the package in the editor of a task without one of its own', () => {
    const connections = [['Child.dtsx', 'file'], ['Mail', 'smtp']].map(([name, kind]) => ({ id: name, dtsId: `{${name}}`, name, kind, scope: 'package' })) as unknown as Parameters<typeof SsisEditorModal>[0]['connections']
    const executable = makeExec({ creationName: 'Microsoft.ExecutePackageTask', kind: 'ExecutePackage' })
    const { host } = mount(createElement(SsisEditorModal, { target: { kind: 'executable', executable, onApply: vi.fn() }, packageId: 'pkg-1', connections, onClose: vi.fn() }))
    const list = host.querySelector<HTMLSelectElement>('select[aria-label="Connection"]')!
    expect([...list.options].map(option => option.text)).toEqual(['(None)', 'Child.dtsx'])
  })

  it.each([
    ['Execute SQL', { executable: {} }, ['Connection', 'TimeOut', 'SqlStatementSource', 'Description']],
    ['Script Task', { executable: { creationName: 'Microsoft.ScriptTask', kind: 'ScriptTask' } }, ['Description']],
    ['For Loop', { executable: { creationName: 'STOCK:FORLOOP', kind: 'ForLoop', isContainer: true } }, ['InitExpression', 'EvalExpression', 'AssignExpression']],
    ['Foreach Loop', { executable: { creationName: 'STOCK:FOREACHLOOP', kind: 'ForEachLoop', isContainer: true } }, ['Directory', 'FileSpec', 'Description']],
    ['Derived Column', { component: { properties: [], outputDetails: [{ id: 'o1', refId: 'o1', name: 'Out', isErrorOut: false, outputColumns: [{ name: 'Tag', dataType: 'i4', lineageId: 'l1' }], externalMetadataColumns: [] }] } }, ['Tag']],
    ['Conditional Split', { component: { creationName: 'Microsoft.ConditionalSplit', componentClassId: 'Microsoft.ConditionalSplit', kind: 'ConditionalSplit', outputDetails: [{ id: 'o1', refId: 'o1', name: 'Big', isErrorOut: false, properties: [{ name: 'FriendlyExpression', value: '1 == 1' }, { name: 'EvaluationOrder', value: '0' }], outputColumns: [], externalMetadataColumns: [] }] } }, ['Big']],
    ['Precedence Constraint', { constraint: 'Package\\Seq.PrecedenceConstraints[Constraint]' }, ['Expression']]
  ] as [string, { executable?: Partial<SsisExecutableDto>; component?: object; constraint?: string }, string[]][])('says where the expressions of %s stand', async (_name, item, properties) => {
    const requests: SsisExpressionEditorRequest[] = []
    cleanups.push(registerExpressionEditorHook(async request => { requests.push(request); return { accepted: false, expression: '' } }))
    const onApply = vi.fn()
    const target = (item.executable
      ? { kind: 'executable', executable: makeExec({ refId: 'Package\\Seq\\Task', propertyExpressions: [{ name: 'Description', expression: '"x"' }], ...item.executable }), onApply }
      : item.component
        ? { kind: 'component', component: makeComponent({ refId: 'Package\\Seq\\DFT\\Comp', ...item.component }), upstreamColumns: [], onApply }
        : { kind: 'constraint', constraint: { id: 'c1', refId: item.constraint!, dtsId: '{C1}', objectName: 'Constraint', fromRefId: 'Package\\Seq\\A', toRefId: 'Package\\Seq\\B', value: 'Success', evalOp: 'ExpressionAndConstraint', expression: '1 == 1', logicalAnd: true }, onApply }) as unknown as Parameters<typeof SsisEditorModal>[0]['target']
    const { host } = mount(createElement(SsisEditorModal, { target, packageId: 'pkg-1', connections: [], onClose: vi.fn() }))
    const openAll = async () => { for (const fx of host.querySelectorAll<HTMLButtonElement>('.ssis-ed-fx-btn')) await act(async () => { fx.click(); await Promise.resolve() }) }
    const tabs = [...host.querySelectorAll<HTMLElement>('[role="tab"]')]
    if (!tabs.length) await openAll()
    for (const tab of tabs) {
      act(() => { tab.click() })
      await openAll()
    }
    expect([...new Set(requests.map(request => request.propertyName))].sort()).toEqual([...properties].sort())
    const scopeId = item.executable ? 'Package\\Seq\\Task' : item.component ? 'Package\\Seq\\DFT\\Comp' : 'Package\\Seq'
    expect(requests.map(request => request.scopeId)).toEqual(requests.map(() => scopeId))
  })

  it.each([
    ['a setting of a task without an editor of its own', { creationName: 'Microsoft.SendMailTask', kind: 'SendMail' }, 'Subject'],
    ['a field of an editor', {}, 'Execute SQL Task Name']
  ] as const)('keeps the first character typed into %s', (_name, more, label) => {
    const { host } = mount(createElement(SsisEditorModal, { target: { kind: 'executable', executable: makeExec({ ...more, objectName: '' }), onApply: vi.fn() }, packageId: 'pkg-1', connections: [], onClose: vi.fn() }))
    const field = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
    // For a real key press, unlike a dispatched event, React draws what the capture handlers changed before it calls the others.
    field.addEventListener('input', () => { flushSync(() => {}) })
    act(() => { setInputValue(field, 'a') })
    expect(field.value).toBe('a')
    act(() => { setInputValue(field, 'ab') })
    expect(field.value).toBe('ab')
    expect(host.textContent).toContain('Unsaved')
  })

  it('re-mounts child editor on target switch and prompts confirmation before switching view or closing when dirty', () => {
    const onClose = vi.fn()
    const execA = makeExec({ id: 'exec-a', refId: 'Package\\TaskA', objectName: 'Task A' })
    const execB = makeExec({ id: 'exec-b', refId: 'Package\\TaskB', objectName: 'Task B' })

    const { host, rerender } = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable: execA, onApply: vi.fn() },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))

    const nameInputA = host.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!
    expect(nameInputA.value).toBe('Task A')

    // Changing the unsubmitted "Add property expression" picker must NOT mark the modal dirty
    const exprTabBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Expressions'))!
    act(() => { exprTabBtn.click() })
    const addExprSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Property to Add Expression For"]')!
    act(() => { setInputValue(addExprSelect, 'TimeOut') })
    expect(host.textContent).not.toContain('Unsaved')
    const generalTabBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('General'))!
    act(() => { generalTabBtn.click() })

    // Dirty the form
    const nameInputAfterTab = host.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!
    act(() => { setInputValue(nameInputAfterTab, 'Task A Edited') })
    expect(host.textContent).toContain('Unsaved')

    // A wrapped action bar belongs to the child editor. The separately mounted question must reserve both rows.
    const actions = host.querySelector<HTMLElement>('.ssis-ed-footer')!
    Object.defineProperty(actions, 'offsetHeight', { configurable: true, value: 77 })
    const toggleBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Properties Grid'))!
    act(() => { toggleBtn.click() })
    expect(host.querySelector<HTMLElement>('.dialog-footer.is-confirming[role="alert"]')?.style.minHeight).toBe('77px')
    expect(document.activeElement?.textContent).toBe('Keep Editing')
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')?.value).toBe('Task A Edited')

    // Clicking "Keep Editing" dismisses prompt and preserves edits
    const keepBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Keep Editing'))!
    act(() => { keepBtn.click() })
    expect(host.querySelector('.dialog-footer.is-confirming[role="alert"]')).toBeNull()

    // A second confirmation measures the current height if the editor has since widened.
    Object.defineProperty(actions, 'offsetHeight', { configurable: true, value: 43 })
    const closeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Close Editor"]')!
    act(() => { closeBtn.click() })
    expect(onClose).not.toHaveBeenCalled()
    expect(host.querySelector('.dialog-footer.is-confirming[role="alert"]')?.textContent).toContain('Closing discards your unsaved changes.')
    expect(host.querySelector<HTMLElement>('.dialog-footer.is-confirming')?.style.minHeight).toBe('43px')

    // Confirm Discard & Close closes the modal
    const discardCloseBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Discard & Close'))!
    act(() => { discardCloseBtn.click() })
    expect(onClose).toHaveBeenCalledTimes(1)

    // Retargeting modal to execB resets form state cleanly via target key
    rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable: execB, forceGeneric: true, onApply: vi.fn() },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))
    const nameInputB = host.querySelector<HTMLInputElement>('input[aria-label="Name"]')!
    expect(nameInputB.value).toBe('Task B')

    // Filtering in Properties Grid search input must NOT mark the modal dirty
    const filterInput = host.querySelector<HTMLInputElement>('input[aria-label="Filter Properties"]')!
    act(() => { setInputValue(filterInput, 'Transaction') })
    expect(host.textContent).not.toContain('Unsaved')
  })
})

describe('A name the package does not take', () => {
  const nameProblem = (name: string) => name === 'Taken' ? 'An item named "Taken" already exists in this scope.' : null
  const button = (host: HTMLElement, text: string) => [...host.querySelectorAll('button')].find(item => item.textContent?.includes(text))!
  const alert = (host: HTMLElement) => host.querySelector('[role="alert"]')?.textContent
  const executable = (over: Partial<SsisExecutableDto> = {}) => ({ kind: 'executable', executable: makeExec(over) }) as const
  const component = (kind: SsisDataFlowComponentDto['kind'], role: SsisDataFlowComponentDto['role'] = 'Transform') => ({ kind: 'component', component: makeComponent({ kind, role }), upstreamColumns: [] }) as const

  it.each([
    ['Execute SQL Task', executable(), 'Parameter Mapping'],
    ['Script Task', executable({ kind: 'ScriptTask', creationName: 'Microsoft.ScriptTask' }), 'Expressions'],
    ['For Loop', executable({ kind: 'ForLoop', creationName: 'STOCK:FORLOOP', isContainer: true }), ''],
    ['Foreach Loop', executable({ kind: 'ForEachLoop', creationName: 'STOCK:FOREACHLOOP', isContainer: true }), 'Variable Mappings'],
    ['Derived Column', component('DerivedColumn'), ''],
    ['Conditional Split', component('ConditionalSplit'), ''],
    ['Lookup', component('Lookup'), 'Columns'],
    ['Script Component', component('ScriptComponent'), 'Connections'],
    ['OLE DB Source', component('OleDbSource', 'Source'), 'Columns'],
    ['OLE DB Destination', component('OleDbDestination', 'Destination'), 'Mappings'],
    ['Flat File Source', component('FlatFileSource', 'Source'), ''],
    ['Flat File Destination', component('FlatFileDestination', 'Destination'), '']
  ] as const)('keeps the editor of the %s open and says why at the name', (_name, item, otherTab) => {
    const onApply = vi.fn(), onClose = vi.fn()
    const { host } = mount(createElement(SsisEditorModal, { target: { ...item, nameProblem, onApply }, packageId: 'pkg-1', connections: [], onClose }))
    const field = () => host.querySelector<HTMLInputElement>('.ssis-ed-name-field input')!
    act(() => setInputValue(field(), 'Taken'))
    expect(alert(host)).toBe('An item named "Taken" already exists in this scope.')
    if (otherTab) {
      act(() => [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find(tab => tab.textContent?.includes(otherTab))!.click())
      expect(field()).toBeNull()
    }
    const shown = vi.fn()
    HTMLElement.prototype.scrollIntoView = function () { shown(this) }
    act(() => (button(host, 'Apply Changes') ?? button(host, 'Apply')).click())
    expect([onApply.mock.calls.length, onClose.mock.calls.length]).toEqual([0, 0])
    expect(document.activeElement).toBe(field())
    // In a low editor the message can be below what is in view, also when it was there before.
    expect(shown).toHaveBeenLastCalledWith(host.querySelector('[role="alert"]'))
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    expect(field().getAttribute('aria-invalid')).toBe('true')
    expect(document.getElementById(field().getAttribute('aria-describedby')!)?.textContent).toBe(alert(host))
    act(() => setInputValue(field(), 'Free'))
    expect(alert(host)).toBeUndefined()
  })

  it.each([['task', executable({ kind: 'ExecuteProcess' }), 'objectName'], ['component', component('Sort'), 'name']] as const)('keeps the property grid of a %s open when Apply is what ends the typing', (_name, item, key) => {
    const onApply = vi.fn()
    const { host } = mount(createElement(SsisEditorModal, { target: { ...item, nameProblem, onApply }, packageId: 'pkg-1', connections: [], onClose: vi.fn() }))
    const field = host.querySelector<HTMLInputElement>('input[aria-label="Name"]')!, before = field.value
    const type = (value: string) => act(() => { field.focus(); setInputValue(field, value) })
    const pressApply = () => {
      const apply = button(host, 'Apply Changes')
      act(() => { apply.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
      act(() => { field.blur() })
      act(() => { apply.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
    }
    type('Taken')
    pressApply()
    expect(onApply).not.toHaveBeenCalled()
    expect(alert(host)).toBe('Name: An item named "Taken" already exists in this scope.')
    expect(field.value).toBe(before)
    type('Free')
    pressApply()
    expect(onApply.mock.calls.map(([updated]) => updated[key])).toEqual(['Free'])
  })
})

describe('An expression that is missing', () => {
  const constraint = {
    id: 'c1', refId: 'Package.PrecedenceConstraints[Constraint]', dtsId: 'c1', objectName: 'Constraint', fromRefId: 'Package\\A', toRefId: 'Package\\B', value: 'Success', evalOp: 'Constraint', logicalAnd: true, disabled: false
  } as const
  const loop = makeExec({ kind: 'ForLoop', creationName: 'STOCK:FORLOOP', isContainer: true })

  it('is marked in the property grid of a For Loop too, until something is typed', () => {
    const onApply = vi.fn()
    const target = { kind: 'executable', forceGeneric: true, executable: loop, onApply } as Parameters<typeof SsisEditorModal>[0]['target']
    const { host } = mount(createElement(SsisEditorModal, { target, packageId: 'pkg-1', connections: [], onClose: vi.fn() }))
    const field = () => host.querySelector<HTMLInputElement>('[data-descriptor-id="forLoop:evalExpression"] .ssis-props-val :is(input, textarea)')!
    expect(field().getAttribute('aria-invalid')).toBeNull()
    act(() => [...host.querySelectorAll('button')].find(item => item.textContent === 'Apply Changes')!.click())
    expect(onApply).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(field())
    expect(field().getAttribute('aria-invalid')).toBe('true')
    expect(document.getElementById(field().getAttribute('aria-describedby')!)?.textContent).toBe('EvalExpression: Enter the condition that keeps the loop running.')
    act(() => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field()), 'value')!.set!.call(field(), '@[User::Rows] > 0')
      field().dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(field().getAttribute('aria-invalid')).toBeNull()
  })

  it.each([
    ['a constraint', { kind: 'constraint', constraint }, 'textarea[aria-label="Precedence Constraint Expression"]', 'Enter the expression that decides whether the constraint is met.', 'ExpressionOrConstraint'],
    ['a For Loop', { kind: 'executable', executable: loop }, 'input[aria-label="EvalExpression"]', 'Enter the condition that keeps the loop running.', '']
  ] as const)('is asked for when %s is applied, not before', (_name, item, selector, message, operation) => {
    const onApply = vi.fn(), onClose = vi.fn()
    const { host } = mount(createElement(SsisEditorModal, { target: { ...item, onApply } as Parameters<typeof SsisEditorModal>[0]['target'], packageId: 'pkg-1', connections: [], onClose }))
    const field = host.querySelector<HTMLTextAreaElement | HTMLInputElement>(selector)!
    const alert = () => host.querySelector('[role="alert"]')?.textContent
    const apply = () => act(() => [...host.querySelectorAll('button')].find(item => item.textContent === 'Apply Changes')!.click())
    const type = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(field.placeholder).toMatch(/^e\.g\. /)
    if (operation) act(() => setInputValue(host.querySelector<HTMLSelectElement>('select[aria-label="Evaluation Operation"]')!, operation))
    type('  ')
    expect(alert()).toBeUndefined()
    apply()
    expect([onApply.mock.calls.length, onClose.mock.calls.length]).toEqual([0, 0])
    expect(alert()).toBe(message)
    expect(document.activeElement).toBe(field)
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(document.getElementById(field.getAttribute('aria-describedby')!)?.textContent).toBe(message)
    type('@[User::Rows] > 0')
    expect(alert()).toBeUndefined()
    apply()
    expect(onApply).toHaveBeenCalledTimes(1)
  })

  it('is not missing from a For Loop whose condition a property expression sets', () => {
    const onApply = vi.fn()
    const set = { ...loop, propertyExpressions: [{ name: 'evalexpression', expression: '"@[User::Rows] < 10"' }] }
    const { host } = mount(createElement(SsisEditorModal, { target: { kind: 'executable', executable: set, onApply }, packageId: 'pkg-1', connections: [], onClose: vi.fn() }))
    const field = host.querySelector<HTMLInputElement>('input[aria-label="EvalExpression"]')!
    expect([field.getAttribute('aria-required'), field.closest('label')!.textContent]).toEqual(['false', 'EvalExpression (continue condition, set by a property expression)'])
    act(() => [...host.querySelectorAll('button')].find(item => item.textContent === 'Apply Changes')!.click())
    expect(onApply).toHaveBeenCalledTimes(1)
    expect(onApply.mock.calls[0]![0].propertyExpressions).toEqual(set.propertyExpressions)
  })

  it('does not matter to a constraint that evaluates only its value', () => {
    const onApply = vi.fn()
    const { host } = mount(createElement(SsisEditorModal, { target: { kind: 'constraint', constraint, onApply }, packageId: 'pkg-1', connections: [], onClose: vi.fn() }))
    act(() => [...host.querySelectorAll('button')].find(item => item.textContent === 'Apply Changes')!.click())
    expect(onApply).toHaveBeenCalledTimes(1)
  })
})

describe('A shared script that cannot be linked', () => {
  it.each([
    ['there is none', 'CSharp', [], 'There is no shared script to link.'],
    ['the task is Visual Basic', 'VisualBasic', [{ name: 'Audit', kind: 'scriptTask', sourcePath: 'shared-scripts/Audit', tier: 'tierA', usageSummary: '', usages: [] }], 'Only a C# script can be linked, and this one is Visual Basic.']
  ])('keeps the Script Task editor open and says that %s', async (_name, language, sharedScripts, message) => {
    const onApply = vi.fn(), onClose = vi.fn()
    const executable = makeExec({ kind: 'ScriptTask', creationName: 'Microsoft.ScriptTask', objectDataXml: `<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts"><ScriptProject Name="ST_1" Language="${language}" EntryPoint="Main" /></DTS:ObjectData>` })
    const { host } = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable, onApply }, packageId: 'pkg-1', connections: [], sharedScripts: sharedScripts as unknown as Parameters<typeof SsisEditorModal>[0]['sharedScripts'], onLinkSharedTaskScript: vi.fn(), onClose
    }))
    const card = (name: string) => [...host.querySelectorAll<HTMLElement>('[role="radio"]')].find(item => item.textContent?.includes(name))!
    const apply = () => act(async () => [...host.querySelectorAll<HTMLElement>('.ssis-ed-footer button')].find(item => item.textContent === 'Apply')!.click())
    act(() => card('Link Shared Script').click())
    act(() => [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find(tab => tab.textContent?.includes('Expressions'))!.click())
    await apply()
    expect([onApply.mock.calls.length, onClose.mock.calls.length]).toEqual([0, 0])
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(message)
    expect(document.activeElement).toBe(card('Link Shared Script'))
    act(() => card('Package-Local Script').click())
    await apply()
    // Nothing else was changed.
    expect([onApply.mock.calls.length, onClose.mock.calls.length]).toEqual([0, 1])
  })
})

describe('A For Loop in the property grid', () => {
  it('is not applied without a condition, and shows where to enter it', () => {
    const onApply = vi.fn()
    const { host } = mount(createElement(GenericPropertyGrid, { mode: 'executable', executable: makeExec({ kind: 'ForLoop', creationName: 'STOCK:FORLOOP', isContainer: true }), packageId: 'pkg-1', onApply, onCancel: vi.fn() }))
    const apply = () => act(() => [...host.querySelectorAll('button')].find(item => item.textContent?.includes('Apply Changes'))!.click())
    const field = () => host.querySelector<HTMLInputElement>('input[aria-label="EvalExpression"]')
    act(() => setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="Filter Properties"]')!, 'Description'))
    expect(field()).toBeNull()
    for (let press = 0; press < 2; press++) {
      ;(document.activeElement as HTMLElement | null)?.blur()
      apply()
      expect(onApply).not.toHaveBeenCalled()
      expect(host.querySelector('[role="alert"]')?.textContent).toBe('EvalExpression: Enter the condition that keeps the loop running.')
      expect(document.activeElement).toBe(field())
    }
    act(() => { setInputValue(field()!, '@i < 10'); field()!.blur() })
    expect(host.querySelector('[role="alert"]')).toBeNull()
    apply()
    expect((onApply.mock.calls[0]![0] as SsisExecutableDto).attributes?.['DTS:EvalExpression']).toBe('@i < 10')
  })

  it('is applied when a property expression sets its condition', async () => {
    let expression = '"@[User::Rows] < 10"'
    cleanups.push(registerExpressionEditorHook(async () => ({ accepted: true, expression })))
    const onApply = vi.fn()
    const { host } = mount(createElement(GenericPropertyGrid, { mode: 'executable', executable: makeExec({ kind: 'ForLoop', creationName: 'STOCK:FORLOOP', isContainer: true }), packageId: 'pkg-1', onApply, onCancel: vi.fn() }))
    const apply = () => act(() => [...host.querySelectorAll('button')].find(item => item.textContent?.includes('Apply Changes'))!.click())
    const enter = (next: string) => act(async () => { expression = next; host.querySelector<HTMLElement>('[data-descriptor-id="forLoop:evalExpression"] button[aria-label*="xpression"]')!.click() })
    apply()
    expect(host.querySelector('[role="alert"]')).not.toBeNull()
    await enter(expression)
    expect(host.querySelector('[role="alert"]')).toBeNull()
    apply()
    expect((onApply.mock.calls[0]![0] as SsisExecutableDto).propertyExpressions).toEqual([{ name: 'EvalExpression', expression }])
    await enter('')
    apply()
    expect(onApply).toHaveBeenCalledTimes(1)
  })
})

describe('Rows added to a mapping or a column list', () => {
  const availableVariables = [
    { name: 'User::BatchDate', dataType: 'String', readOnly: false },
    { name: 'User::Fixed', dataType: 'String', readOnly: true },
    { name: '$Project::BatchName', dataType: 'String', readOnly: true }
  ]
  const press = (host: HTMLElement, text: string) => act(() => { [...host.querySelectorAll('button')].find(item => (item.getAttribute('aria-label') ?? item.textContent)?.includes(text))!.click() })
  const suggested = (input: HTMLInputElement) => [...document.getElementById(input.getAttribute('list')!)!.querySelectorAll('option')].map(option => option.value)
  const note = (input: HTMLInputElement) => document.getElementById(input.getAttribute('aria-describedby') ?? '')?.textContent
  const foreach = { creationName: 'STOCK:FOREACHLOOP', kind: 'ForEachLoop', isContainer: true } as const

  it.each([
    ['a parameter', {}, 'Parameter Mapping', 'Add Parameter', 'Parameter Variable Name', ['User::BatchDate', 'User::Fixed', '$Project::BatchName']],
    ['a result', {}, 'Result Set', 'Add Result Mapping', 'Result Target Variable', ['User::BatchDate']],
    ['a Foreach value', foreach, 'Variable Mappings', 'Add Mapping', 'Mapped Variable', ['User::BatchDate']]
  ] as const)('starts %s without a variable, offers those of the package and marks one it does not have', (_name, over, tab, add, label, offered) => {
    const onApply = vi.fn()
    const target = { kind: 'executable', executable: makeExec(over), onApply } as const
    const { host, rerender } = mount(createElement(SsisEditorModal, { target, packageId: 'pkg-1', connections: [], availableVariables, onClose: vi.fn() }))
    press(host, tab)
    press(host, add)
    press(host, add)
    const inputs = [...host.querySelectorAll<HTMLInputElement>(`input[aria-label="${label}"]`)]
    expect(inputs.map(input => input.value)).toEqual(['', ''])
    expect(suggested(inputs[0]!)).toEqual(offered)
    expect(note(inputs[0]!)).toBeUndefined()

    const type = (value: string) => {
      act(() => { inputs[0]!.focus(); setInputValue(inputs[0]!, value) })
      expect(note(inputs[0]!)).toBeUndefined()
      act(() => { inputs[0]!.blur() })
    }
    type('User::Param1')
    expect(note(inputs[0]!)).toBe('The package has no variable named User::Param1.')
    type('')
    expect(note(inputs[0]!)).toBe('Choose a variable, or remove this row.')
    for (const known of ['user::batchdate', 'BatchDate', '$Project::BatchName']) { type(known); expect(note(inputs[0]!)).toBeUndefined() }
    type('User::Later')
    // Nothing is marked while the variables of the package are not known.
    rerender(createElement(SsisEditorModal, { target, packageId: 'pkg-1', connections: [], onClose: vi.fn() }))
    expect(note(inputs[0]!)).toBeUndefined()
    // The second row is still empty: another tab does not hide it, and each try leads to it.
    const other = [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find(item => item.getAttribute('aria-selected') === 'false')!
    const second = () => [...host.querySelectorAll<HTMLInputElement>(`input[aria-label="${label}"]`)][1]!
    for (let attempt = 0; attempt < 2; attempt++) {
      act(() => other.click())
      press(host, 'Apply Changes')
      expect(onApply).not.toHaveBeenCalled()
      expect(document.activeElement).toBe(second())
      expect(host.querySelector('[role="alert"]')?.textContent).toBe('Choose a variable, or remove this row.')
      expect(note(second())).toBe('Choose a variable, or remove this row.')
    }
    // The message lies over the row below, so it gives way when the focus goes there. The field stays marked.
    act(() => inputs[0]!.isConnected ? inputs[0]!.focus() : host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!.focus())
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect([second().getAttribute('aria-invalid'), note(second())]).toEqual(['true', 'Choose a variable, or remove this row.'])
    expect(second().parentElement!.querySelector('[data-icon]')?.getAttribute('data-icon')).toBe('error')
    act(() => second().focus())
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Choose a variable, or remove this row.')
    act(() => setInputValue(second(), 'BatchDate'))
    expect(host.querySelector('[role="alert"]')).toBeNull()
    press(host, 'Apply Changes')
    const applied = onApply.mock.calls[0]![0] as SsisExecutableDto
    expect(applied.objectDataXml ?? applied.forEachXml).toContain('User::Later')
    expect(applied.objectDataXml ?? applied.forEachXml).not.toMatch(/User::(Param1|ResultSet|CurrentItem)/)
  })

  it('marks a mapping of the package that has no variable at once, and does not take the focus for it', () => {
    const objectDataXml = '<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts"><SQLTask:SqlTaskData xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask" SQLTask:SqlStatementSource="SELECT ?"><SQLTask:ParameterBinding SQLTask:ParameterName="0" SQLTask:DtsVariableName="" SQLTask:ParameterDirection="Input" SQLTask:DataType="3" SQLTask:ParameterSize="-1" /></SQLTask:SqlTaskData></DTS:ObjectData>'
    const { host } = mount(createElement(SsisEditorModal, { target: { kind: 'executable', executable: makeExec({ objectDataXml }), onApply: vi.fn() }, packageId: 'pkg-1', connections: [], availableVariables, onClose: vi.fn() }))
    press(host, 'Parameter Mapping')
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Parameter Variable Name"]')!
    expect(note(input)).toBe('Choose a variable, or remove this row.')
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(document.activeElement).not.toBe(input)
  })

  it('knows the variables of the Variables pane before they are saved', () => {
    const snapshot = { variables: [{ namespace: 'User', name: 'Old', dataTypeName: 'Int32', readOnly: false }], systemVariables: [{ name: 'PackageName', dataTypeName: 'String' }], packageParameters: [], projectParameters: [] } as unknown as Parameters<typeof packageVariableOptions>[0]
    const rows = [{ namespace: 'User', name: 'New', dataType: 3, readOnly: false }, { namespace: 'User', name: ' ', dataType: 3, readOnly: false }] as unknown as Parameters<typeof packageVariableOptions>[1]
    expect(packageVariableOptions(snapshot).map(option => option.name)).toEqual(['User::Old', 'System::PackageName'])
    expect(packageVariableOptions(snapshot, rows)).toEqual([{ name: 'User::New', dataType: 'Int32', readOnly: false }, { name: 'System::PackageName', dataType: 'String', readOnly: true }])
  })

  it('gives a new connection of a Script Component a name that is not in use', () => {
    const { host } = mount(createElement(ScriptComponentEditor, { component: makeComponent({ kind: 'ScriptComponent' }), upstreamColumns: [], packageId: 'pkg-1', connections: [], onApply: vi.fn(), onCancel: vi.fn() }))
    act(() => [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find(tab => tab.textContent?.includes('Connections'))!.click())
    const names = () => [...host.querySelectorAll<HTMLInputElement>('input[aria-label="Script Connection Name"]')].map(input => input.value)
    for (let count = 0; count < 3; count += 1) press(host, 'Add Connection')
    const added = names()
    expect(new Set(added).size).toBe(3)
    press(host, 'Remove Connection')
    press(host, 'Add Connection')
    expect(names().slice(0, 2)).toEqual(added.slice(1))
    expect(new Set(names()).size).toBe(3)
  })

  it('gives a new column or case a name that is not in use', () => {
    const derived = mount(createElement(DerivedColumnEditor, { component: makeComponent(), upstreamColumns: [], packageId: 'pkg-1', onApply: vi.fn(), onCancel: vi.fn() })).host
    const split = mount(createElement(ConditionalSplitEditor, { component: makeComponent({ kind: 'ConditionalSplit' }), upstreamColumns: [], packageId: 'pkg-1', onApply: vi.fn(), onCancel: vi.fn() })).host
    for (const [host, add, remove, prefix] of [[derived, 'Add Derived Column', 'Remove Derived Column', 'DerivedColumn'], [split, 'Add Branch', 'Delete Case 1', 'Case ']] as const) {
      for (let count = 0; count < 3; count += 1) press(host, add)
      press(host, remove)
      press(host, add)
      const names = [...host.querySelectorAll<HTMLInputElement>('tbody input')].map(input => input.value).filter(value => value.startsWith(prefix))
      expect(names).toEqual([2, 3, 4].map(number => `${prefix}${number}`))
    }
  })
})

describe('P0-08 UI: ExecuteSqlEditor & ForEachLoopEditor parse-error read-only banner & enumerator fx routing', () => {
  it.each([
    ['File', '<ForEachFileEnumeratorProperties><FEFEProperty FileNameRetrievalFormat="1" /></ForEachFileEnumeratorProperties>', 'FileNameRetrievalType="1"'],
    ['File', '<ForEachFileEnumeratorProperties><FEFEProperty Name="FileNameRetrievalFormat" Value="2" /></ForEachFileEnumeratorProperties>', 'FileNameRetrievalType="2"'],
    ['File', '<ForEachFileEnumeratorProperties><FileNameRetrievalFormat>1</FileNameRetrievalFormat></ForEachFileEnumeratorProperties>', 'FileNameRetrievalType="1"'],
    ['File', '<ForEachFileEnumeratorProperties><FEFEProperty FileNameRetrievalType="2" /><FEFEProperty FileNameRetrievalFormat="1" /></ForEachFileEnumeratorProperties>', 'FileNameRetrievalType="2"'],
    ['ADO', '<FEEADO EnumType="EnumerateAllTables" VarName="User::Rows" />', 'EnumType="EnumerateTables"'],
    ['NodeList', '<FEENodeList SourceData="User::Doc" OuterXPathString="//Item" />', 'SourceDocument="User::Doc"'],
    ['NodeList', '<FEENODELIST SourceDocument="User::Doc" OuterXPathStringSourceType="Variable" OuterXPathString="User::Path" />', 'OuterXPathSourceType="Variable"'],
    ['ADO', '<FEEADO EnumType="EnumerateTables" VarName="User::Rows" />', '']
  ])('Apply Changes upgrades only legacy Foreach %s XML without needing to toggle a setting', (kind, data, upgraded) => {
    const forEachXml = '<DTS:ForEachEnumerator DTS:CreationName="Microsoft.ForEach' + kind + 'Enumerator">'
      + '<DTS:ObjectData>' + data + '</DTS:ObjectData></DTS:ForEachEnumerator>'
    const base = makeExec({ kind: 'ForEachLoop', creationName: 'STOCK:FOREACHLOOP', isContainer: true, forEachXml })
    const onApply = vi.fn()
    const target = { kind: 'executable', executable: base, onApply } as const
    const { host } = mount(createElement(SsisEditorModal, { target, packageId: 'pkg-1', connections: [], onClose: vi.fn() }))
    act(() => [...host.querySelectorAll('button')].find(item => item.textContent?.includes('Apply Changes'))!.click())
    const [updated, opened] = onApply.mock.calls[0]!
    const merged = mergeExecutableEdit(base, { base, opened, updated })
    if (upgraded) expect(merged.forEachXml).toContain(upgraded)
    else expect(merged.forEachXml).toBe(forEachXml)
  })

  it('ExecuteSqlEditor shows read-only warning banner and preserves raw XML untouched on malformed ObjectData', () => {
    const rawBroken = '<DTS:ObjectData><SQLTask:SqlTaskData SQLTask:SqlStatementSource="SELECT 1"'
    const onApply = vi.fn()
    const { host } = mount(createElement(ExecuteSqlEditor, {
      executable: makeExec({ objectDataXml: rawBroken }),
      packageId: 'pkg-1',
      connections: [],
      onApply,
      onCancel: vi.fn()
    }))

    expect(host.querySelector('[role="alert"]')?.textContent).toContain('could not be parsed')
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="Connection Manager"]')?.disabled).toBe(true)

    // Renaming task and clicking Apply preserves rawBroken untouched
    const nameInput = host.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!
    act(() => { setInputValue(nameInput, 'Renamed SQL Task') })
    const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Apply Changes'))!
    act(() => { applyBtn.click() })
    expect(onApply).toHaveBeenCalledWith(expect.objectContaining({
      objectName: 'Renamed SQL Task',
      objectDataXml: rawBroken
    }))
  })

  it('ForEachLoopEditor routes Directory/FileSpec fx buttons to <DTS:ForEachEnumerator> and preserves malformed forEachXml', async () => {
    const disposeFx = registerExpressionEditorHook(async req => ({
      accepted: true,
      expression: req.propertyName === 'Directory' ? '@[User::RootFolder]' : '@[User::Mask]'
    }))
    cleanups.push(disposeFx)

    const onApply = vi.fn()
    const feExec = makeExec({
      kind: 'ForEachLoop',
      creationName: 'STOCK:FOREACHLOOP',
      isContainer: true,
      objectName: 'Loop Files'
    })
    const { host } = mount(createElement(ForEachLoopEditor, {
      executable: feExec,
      packageId: 'pkg-1',
      onApply,
      onCancel: vi.fn()
    }))

    const dirFxBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Edit Directory Expression"]')!
    const specFxBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Edit FileSpec Expression"]')!
    await act(async () => { dirFxBtn.click(); await Promise.resolve() })
    await act(async () => { specFxBtn.click(); await Promise.resolve() })

    const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Apply Changes'))!
    act(() => { applyBtn.click() })
    const updated = onApply.mock.calls[0]![0] as SsisExecutableDto
    // Must NOT pollute outer container propertyExpressions
    expect(updated.propertyExpressions).toHaveLength(0)
    // Must serialize inside <DTS:ForEachEnumerator>
    expect(updated.forEachXml).toContain('<DTS:PropertyExpression DTS:Name="Directory">@[User::RootFolder]</DTS:PropertyExpression>')
    expect(updated.forEachXml).toContain('<DTS:PropertyExpression DTS:Name="FileSpec">@[User::Mask]</DTS:PropertyExpression>')

    // Malformed forEachXml displays read-only warning and preserves raw XML
    const brokenXml = '<DTS:ForEachConfig><DTS:ForEachEnumerator'
    const onApplyBroken = vi.fn()
    const { host: host2 } = mount(createElement(ForEachLoopEditor, {
      executable: makeExec({ kind: 'ForEachLoop', creationName: 'STOCK:FOREACHLOOP', isContainer: true, forEachXml: brokenXml }),
      packageId: 'pkg-1',
      onApply: onApplyBroken,
      onCancel: vi.fn()
    }))
    expect(host2.querySelector('[role="alert"]')?.textContent).toContain('could not be parsed')
    const applyBtn2 = [...host2.querySelectorAll('button')].find(b => b.textContent?.includes('Apply Changes'))!
    act(() => { applyBtn2.click() })
    expect(onApplyBroken).toHaveBeenCalledWith(expect.objectContaining({ forEachXml: brokenXml }))
  })
})

describe('P2-01 & P2-19: GenericPropertyGrid search, normalization, inline validation, and empty-value preservation', () => {
  it('filters General/PropertyExpressions/values, normalizes lowercase booleans/enums, validates inline, and separates empty attr from delete', () => {
    const onApply = vi.fn()
    const exec = makeExec({
      objectName: 'MySpecialTask',
      description: 'Processes nightly invoices',
      attributes: {
        'DTS:FailPackageOnFailure': 'true',
        'DTS:TransactionOption': 'required',
        'DTS:CustomKeep': 'abc'
      },
      propertyExpressions: [{ name: 'Description', expression: '@[User::DynamicQuery]' }]
    })
    const { host } = mount(createElement(GenericPropertyGrid, {
      mode: 'executable',
      executable: exec,
      packageId: 'pkg-1',
      onApply,
      onCancel: vi.fn()
    }))

    // Normalized boolean & enum selects (DTS:TransactionOption serializes 0/1/2 codes)
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="FailPackageOnFailure"]')?.value).toBe('True')
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="TransactionOption"]')?.value).toBe('2')

    // Search matches General values & Property Expressions
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Filter Properties"]')!
    act(() => { setInputValue(search, 'DynamicQuery') })
    expect(host.textContent).toContain('@[User::DynamicQuery]')
    expect(host.querySelector('input[aria-label="Name"]')).toBeNull()

    act(() => { setInputValue(search, 'nightly invoices') })
    expect(host.querySelector('input[aria-label="Description"]')).toBeTruthy()
    act(() => { setInputValue(search, '') })

    // Invalid / reserved custom attribute shows inline role="alert" validation error
    const keyInput = host.querySelector<HTMLInputElement>('input[aria-label="New Attribute Name"]')!
    act(() => { setInputValue(keyInput, 'DTS:ObjectName') })
    const addBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Add Attribute'))!
    act(() => { addBtn.click() })
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('reserved')

    // Clearing a custom attribute's input keeps the key with empty value (does NOT delete the row!)
    const customInput = host.querySelector<HTMLInputElement>('input[aria-label="DTS:CustomKeep"]')!
    act(() => {
      setInputValue(customInput, '')
      customInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(host.querySelector<HTMLInputElement>('input[aria-label="DTS:CustomKeep"]')).toBeTruthy()

    const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Apply Changes'))!
    act(() => { applyBtn.click() })
    const updated = onApply.mock.calls[0]![0] as SsisExecutableDto
    expect(updated.attributes?.['DTS:CustomKeep']).toBe('')
  })

  it('allows clearing numeric fields cleanly in ExecuteSqlEditor, OleDbEditor, and DerivedColumnEditor without mid-edit snap', () => {
    const { host: sqlHost } = mount(createElement(ExecuteSqlEditor, {
      executable: makeExec(),
      packageId: 'pkg-1',
      connections: [],
      onApply: vi.fn(),
      onCancel: vi.fn()
    }))
    const timeoutInput = sqlHost.querySelector<HTMLInputElement>('input[aria-label="Command Timeout Seconds"]')!
    act(() => { setInputValue(timeoutInput, '') })
    expect(timeoutInput.value).toBe('')
    act(() => { setInputValue(timeoutInput, '45') })
    expect(timeoutInput.value).toBe('45')

    const { host: oleHost } = mount(createElement(OleDbEditor, {
      component: makeComponent({ kind: 'OleDbDestination', role: 'Destination', componentClassId: 'Microsoft.OLEDBDestination' }),
      upstreamColumns: [],
      connections: [],
      onApply: vi.fn(),
      onCancel: vi.fn()
    }))
    const commitInput = oleHost.querySelector<HTMLInputElement>('input[aria-label="Maximum Insert Commit Size"]')!
    act(() => { setInputValue(commitInput, '') })
    expect(commitInput.value).toBe('')

    const dcComp = makeComponent({
      outputDetails: [{
        id: 'o1', refId: 'o1', name: 'Out', isErrorOut: false,
        outputColumns: [{ name: 'AnsiCol', dataType: 'str', length: 20, codePage: 1252, lineageId: 'l1' }],
        externalMetadataColumns: []
      }]
    })
    const { host: dcHost } = mount(createElement(DerivedColumnEditor, {
      component: dcComp,
      upstreamColumns: [],
      packageId: 'pkg-1',
      onApply: vi.fn(),
      onCancel: vi.fn()
    }))
    const cpInput = dcHost.querySelector<HTMLInputElement>('input[aria-label="Column Code Page"]')!
    act(() => { setInputValue(cpInput, '') })
    expect(cpInput.value).toBe('')
  })
})

describe('P2-13: SqlLanguageService active external editable model & reconcile on unregisterSqlModel', () => {
  it('marks external editable SQL models active: true for cold index loads and closes stale backend context on reconcile()', async () => {
    const languageDiagnostics = vi.fn(async () => ({ ok: true as const, value: { version: 1, items: [] } }))
    const languageClose = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const api = {
      languageStatus: vi.fn(async () => ({
        ok: true as const,
        value: { providers: [{ id: 'sqlserver' as const, configured: true, completion: true, hover: true, refresh: true, diagnostics: true }] }
      })),
      languageComplete: vi.fn(),
      languageHover: vi.fn(),
      languageClose,
      languageRefresh: vi.fn(),
      languageDiagnostics
    }
    const fakeMonaco = {
      languages: {
        registerCompletionItemProvider: () => ({ dispose() {} }),
        registerHoverProvider: () => ({ dispose() {} }),
        registerDefinitionProvider: () => ({ dispose() {} })
      }
    } as never
    const documents = Object.assign(new SnapshotStore({ activeId: 'some-other-tab' }), {
      get: () => undefined,
      getModel: () => undefined,
      languageContext: () => undefined
    }) as never
    const liveConn = {
      id: 'conn-1',
      server: 'localhost',
      database: 'RetailDW',
      generation: 1,
      providerId: 'sqlserver',
      options: { provider: 'sqlserver', server: 'localhost', database: 'RetailDW', authentication: 'windows' }
    }
    const connections = Object.assign(new SnapshotStore([liveConn]), {
      get: (id: string) => id === 'conn-1' ? liveConn : undefined,
      isLive: (id: string) => id === 'conn-1'
    }) as never

    const svc = new SqlLanguageService(fakeMonaco, api as never, documents, connections)
    cleanups.push(() => svc.dispose())
    await svc.refresh()

    const fakeModel = {
      getLanguageId: () => 'sql',
      getValueLength: () => 8,
      getValue: () => 'SELECT 1',
      getVersionId: () => 1,
      isDisposed: () => false,
      onWillDispose: () => ({ dispose() {} })
    } as never

    registerSqlModel(fakeModel, { documentId: 'ext-doc-1', connectionId: 'conn-1', database: 'RetailDW', editable: true })
    const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never
    await svc.diagnostics(fakeModel, token)

    expect(languageDiagnostics).toHaveBeenCalledWith(expect.objectContaining({
      documentId: 'ext-doc-1',
      active: true
    }))

    // Unregistering and calling reconcile() closes the stale backend language document immediately.
    unregisterSqlModel(fakeModel)
    svc.reconcile()
    await Promise.resolve()
    expect(languageClose).toHaveBeenCalledWith('ext-doc-1')
  })
})

describe('P1-03: ExecuteSqlEditor -> SsisEditorModal -> PackageDesignerTab initialSql SQL Workbench handoff', () => {
  const sqlConn: SsisConnectionManagerView = {
    id: 'conn-sql-1',
    projectId: 'proj-1',
    projectName: 'RetailETL',
    scope: 'project',
    dtsId: '{AAAA-BBBB-CCCC}',
    name: 'RetailDW',
    creationName: 'OLEDB',
    kind: 'oledb',
    delayValidation: false,
    retainSameConnection: false,
    sanitizedConnectionString: 'Data Source=localhost;Initial Catalog=RetailDW;Integrated Security=SSPI;',
    hasPassword: false,
    secretSlotOwnerId: 'proj-1:conn-sql-1',
    parsedFields: { server: 'localhost', database: 'RetailDW', integratedSecurity: true },
    propertyExpressions: [],
    isSqlServerTarget: true
  }

  function makeSqlObjectDataXml(sourceType: string, sqlSource: string): string {
    return `<DTS:ObjectData><SQLTask:SqlTaskData SQLTask:Connection="{AAAA-BBBB-CCCC}" SQLTask:SqlStmtSourceType="${sourceType}" SQLTask:SqlStatementSource="${sqlSource}" SQLTask:ResultType="ResultSetType_None" SQLTask:TimeOut="30" SQLTask:BypassPrepare="False" xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask" /></DTS:ObjectData>`
  }

  it('forwards DirectInput sqlStatementSource through SsisEditorModal -> ExecuteSqlEditor on Open in SQL Workbench', async () => {
    const onOpenInSqlWorkbench = vi.fn(async () => {})
    const executable = makeExec({
      objectDataXml: makeSqlObjectDataXml('DirectInput', 'SELECT TOP 5 * FROM dbo.Orders')
    })
    const { host } = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable, onApply: vi.fn() },
      projectId: 'proj-1',
      packageId: 'pkg-1',
      connections: [sqlConn],
      onClose: vi.fn(),
      onOpenInSqlWorkbench
    }))

    const jumpBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .find(btn => btn.textContent?.includes('Open in SQL Workbench'))
    expect(jumpBtn).toBeTruthy()
    expect(jumpBtn?.disabled).toBe(false)

    await act(async () => {
      jumpBtn!.click()
      await Promise.resolve()
    })

    expect(onOpenInSqlWorkbench).toHaveBeenCalledTimes(1)
    expect(onOpenInSqlWorkbench).toHaveBeenCalledWith(sqlConn, 'SELECT TOP 5 * FROM dbo.Orders')
  })

  it('omits initialSql when SQL Source Type is Variable, FileConnection, or whitespace-only DirectInput', async () => {
    const cases = [
      { sourceType: 'Variable', sqlSource: 'User::DynamicSql' },
      { sourceType: 'FileConnection', sqlSource: 'SqlFileConn' },
      { sourceType: 'DirectInput', sqlSource: '   \n\t  ' }
    ] as const

    for (const tc of cases) {
      const onOpenInSqlWorkbench = vi.fn(async () => {})
      const executable = makeExec({
        objectDataXml: makeSqlObjectDataXml(tc.sourceType, tc.sqlSource)
      })
      const { host } = mount(createElement(ExecuteSqlEditor, {
        executable,
        projectId: 'proj-1',
        packageId: 'pkg-1',
        connections: [sqlConn],
        onApply: vi.fn(),
        onCancel: vi.fn(),
        onOpenInSqlWorkbench
      }))

      const jumpBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
        .find(btn => btn.textContent?.includes('Open in SQL Workbench'))
      expect(jumpBtn).toBeTruthy()

      await act(async () => {
        jumpBtn!.click()
        await Promise.resolve()
      })

      expect(onOpenInSqlWorkbench).toHaveBeenCalledTimes(1)
      expect(onOpenInSqlWorkbench).toHaveBeenCalledWith(sqlConn, undefined)
    }
  })

  it('forwards initialSql inside the single SsisOpenInSqlWorkbenchInput object in PackageDesignerTab and reads plan.initialSql cleanly in App', () => {
    const pkgSrc = readFileSync(resolve('src/renderer/src/ssis-studio/canvas/PackageDesignerTab.tsx'), 'utf8')
    const appSrc = readFileSync(resolve('src/renderer/src/App.tsx'), 'utf8')

    expect(pkgSrc).toContain('...(initialSql !== undefined ? { initialSql } : {})')
    expect(pkgSrc).not.toContain('extraSql?: string')
    expect(appSrc).toContain("const initialSql = plan.initialSql ?? ''")
  })
})
