// @vitest-environment happy-dom
// The property grid's rows for tasks and components that have no editor of their own.
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisDataFlowComponentDto } from '../src/shared/ssis-studio/dataflow'
import { registerExpressionEditorHook, type SsisExpressionEditorRequest } from '../src/shared/ssis-studio/expression-hook'
import { ssisEvaluateExpressionSchema } from '../src/shared/ssis-studio/expressions'
import { ssisGraphLimits, type SsisExecutableDto, type SsisExecutableKind } from '../src/shared/ssis-studio/graph'
import { applyDataFlowComponentPropertyChange, applyExecutablePropertyChange, buildDataFlowComponentPropertyDescriptors, buildExecutablePropertyDescriptors, executablePropertyProblem } from '../src/shared/ssis-studio/properties'
import { readTaskSettings } from '../src/shared/ssis-studio/task-settings'
import { applyDataFlowPropertyEditToModel } from '../src/renderer/src/ssis-studio/canvas/dataflow-properties'
import { unlistedSettingsNote } from '../src/renderer/src/ssis-studio/editors/editor-router'
import { ControlFlowHistory, type PackageDesignerModel } from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import { addDataFlowExtensionFromToolbox, DataFlowHistory, toComponentEdits, type DataFlowModelState } from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import GenericPropertyGrid from '../src/renderer/src/ssis-studio/editors/GenericPropertyGrid'
import { ForLoopEditor } from '../src/renderer/src/ssis-studio/editors/LoopEditors'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => { while (cleanups.length) cleanups.pop()!() })

const task = (kind: SsisExecutableKind, objectDataXml?: string, over?: Partial<SsisExecutableDto>): SsisExecutableDto => ({
  id: 't1', refId: 'Package\\Task', dtsId: '{T1}', objectName: 'Task', creationName: `Microsoft.${kind}`, kind, isContainer: false, disabled: false, delayValidation: false,
  hasDataFlow: false, dataFlowComponentCount: 0, propertyExpressions: [], executables: [], precedenceConstraints: [], eventHandlers: [], ...(objectDataXml ? { objectDataXml } : {}), ...over
})
const component = (kind: SsisDataFlowComponentDto['kind'], over?: Partial<SsisDataFlowComponentDto>): SsisDataFlowComponentDto => ({
  id: 'c1', refId: 'Package\\DFT\\C', name: 'C', componentClassId: `Microsoft.${kind}`, kind, role: 'Transform', displayLabel: kind, inputs: [], outputs: [], columns: [], ...over
})
const rows = (exec: SsisExecutableDto) => Object.fromEntries(buildExecutablePropertyDescriptors(exec).filter(item => item.category === 'Task Properties').map(item => [item.label, item.value]))
const dts = 'xmlns:DTS="www.microsoft.com/SqlServer/Dts"'
const mount = (element: ReturnType<typeof createElement>) => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  act(() => root.render(element))
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  return host
}
const button = (host: HTMLElement, label: string) => [...host.querySelectorAll('button')].find(item => (item.getAttribute('aria-label') ?? item.textContent) === label)!

describe('settings of tasks without an editor', () => {
  it('reads what SSIS wrote', () => {
    expect(rows(task('ExpressionTask', `<DTS:ObjectData ${dts}><ExpressionTask Expression="@[User::X] = 1" /></DTS:ObjectData>`))).toEqual({ Expression: '@[User::X] = 1' })
    expect(rows(task('FileSystem', `<DTS:ObjectData ${dts}><FileSystemData TaskOperationType="DeleteFile" TaskIsSourceVariable="True" TaskSourcePath="User::File" /></DTS:ObjectData>`))).toEqual({
      Operation: 'DeleteFile', IsSourcePathVariable: 'True', Source: 'User::File', IsDestinationPathVariable: 'False', Destination: '', OverwriteDestination: 'False', Attributes: 'Normal'
    })
    expect(rows(task('SendMail', `<DTS:ObjectData ${dts}><SendMailTask:SendMailTaskData SendMailTask:SMTPServer="Smtp" SendMailTask:To="ops@example.test" SendMailTask:Subject="Done" xmlns:SendMailTask="www.microsoft.com/sqlserver/dts/tasks/sendmailtask" /></DTS:ObjectData>`)))
      .toMatchObject({ SmtpConnection: 'Smtp', To: 'ops@example.test', Subject: 'Done', From: '', MessageSourceType: 'DirectInput', Priority: 'Normal' })
    expect(rows(task('ExecutePackage', `<DTS:ObjectData ${dts}><ExecutePackageTask><UseProjectReference>True</UseProjectReference><PackageName>Child.dtsx</PackageName><ParameterAssignment><ParameterName>Tag</ParameterName><BindedVariableOrParameterName>User::Tag</BindedVariableOrParameterName></ParameterAssignment></ExecutePackageTask></DTS:ObjectData>`)))
      .toEqual({ ExecuteOutOfProcess: 'False', UseProjectReference: 'True', PackageName: 'Child.dtsx', Connection: '', ParameterAssignments: 'Tag = User::Tag' })
  })

  it('writes one setting and leaves the rest of the task as it was', () => {
    const mail = task('SendMail', `<DTS:ObjectData ${dts}><!-- kept --><SendMailTask:SendMailTaskData SendMailTask:To="a@example.test" SendMailTask:Custom="kept" xmlns:SendMailTask="www.microsoft.com/sqlserver/dts/tasks/sendmailtask" /></DTS:ObjectData>`)
    const edited = applyExecutablePropertyChange(applyExecutablePropertyChange(mail, 'task:To', 'b@example.test'), 'task:Subject', 'Rows & more')
    expect(edited.objectDataXml).toContain('<!-- kept -->')
    expect(edited.objectDataXml).toContain('SendMailTask:Custom="kept"')
    expect(edited.objectDataXml).toContain('SendMailTask:To="b@example.test"')
    expect(edited.objectDataXml).toContain('SendMailTask:Subject="Rows &amp; more"')
    expect(rows(edited)).toMatchObject({ To: 'b@example.test', Subject: 'Rows & more' })

    const child = task('ExecutePackage', `<DTS:ObjectData ${dts}><ExecutePackageTask><PackageName>Child.dtsx</PackageName><ParameterAssignment><ParameterName>Tag</ParameterName><BindedVariableOrParameterName>User::Tag</BindedVariableOrParameterName></ParameterAssignment></ExecutePackageTask></DTS:ObjectData>`)
    const referenced = applyExecutablePropertyChange(child, 'task:UseProjectReference', 'True').objectDataXml!
    expect(referenced.indexOf('<UseProjectReference>True<')).toBeGreaterThan(0)
    expect(referenced.indexOf('<UseProjectReference>')).toBeLessThan(referenced.indexOf('<PackageName>Child.dtsx<'))
    expect(referenced).toContain('<BindedVariableOrParameterName>User::Tag<')
  })

  it('keeps attachments where SSIS reads them', () => {
    // As Microsoft's runtime saves a task with attachments.
    const saved = `<DTS:ObjectData ${dts}><SendMailTask:SendMailTaskData SendMailTask:Subject="s" xmlns:SendMailTask="www.microsoft.com/sqlserver/dts/tasks/sendmailtask"><SendMailTask:Attachments SendMailTask:FileName="C:\\a.txt|C:\\b.txt" /></SendMailTask:SendMailTaskData></DTS:ObjectData>`
    const mail = task('SendMail', saved)
    expect(rows(mail)).toMatchObject({ Subject: 's', Attachments: 'C:\\a.txt|C:\\b.txt' })
    expect(applyExecutablePropertyChange(mail, 'task:FileAttachments', 'C:\\a.txt|C:\\b.txt')).toBe(mail)
    const edited = applyExecutablePropertyChange(mail, 'task:FileAttachments', 'C:\\c.txt')
    expect(edited.objectDataXml).toContain('<SendMailTask:Attachments SendMailTask:FileName="C:\\c.txt" />')
    expect(edited.objectDataXml).not.toContain('FileAttachments')
    expect(rows(applyExecutablePropertyChange(edited, 'task:FileAttachments', undefined))).toMatchObject({ Subject: 's', Attachments: '' })
    expect(applyExecutablePropertyChange(task('SendMail'), 'task:FileAttachments', 'C:\\a.txt').objectDataXml).toContain('<SendMailTask:Attachments SendMailTask:FileName="C:\\a.txt" />')
    // The attribute SSIS ignores is still read, and gone after an edit.
    const attribute = task('SendMail', saved.replace(/<SendMailTask:Attachments[^>]*>/, '').replace('Subject="s"', 'Subject="s" SendMailTask:FileAttachments="old.txt"'))
    expect(rows(attribute)).toMatchObject({ Attachments: 'old.txt' })
    const moved = applyExecutablePropertyChange(attribute, 'task:FileAttachments', 'new.txt')
    expect(moved.objectDataXml).not.toContain('old.txt')
    expect(moved.objectDataXml).toContain('SendMailTask:FileName="new.txt"')
  })

  it('offers the file attributes SetAttributes sets, however they are ordered', () => {
    const file = task('FileSystem', `<DTS:ObjectData ${dts}><FileSystemData TaskOperationType="SetAttributes" TaskFileAttributes="readonly,Archive" /></DTS:ObjectData>`)
    const row = buildExecutablePropertyDescriptors(file).find(item => item.label === 'Attributes')!
    expect(row).toMatchObject({ type: 'enum', value: 'Archive, ReadOnly', defaultValue: 'Normal' })
    expect(row.options!.map(option => option.value)).toEqual(expect.arrayContaining(['Normal', 'Archive', 'Hidden', 'ReadOnly', 'System', 'Hidden, ReadOnly', 'Archive, Hidden, ReadOnly, System']))
    expect(row.options).toHaveLength(16)
    expect(applyExecutablePropertyChange(file, row.id, 'Hidden, ReadOnly').objectDataXml).toContain('TaskFileAttributes="Hidden, ReadOnly"')
  })

  it('names expressions as the runtime does', () => {
    // The names Microsoft's tasks accept; SSIS drops an expression on any other when it opens the package.
    const names = (kind: SsisExecutableKind) => buildExecutablePropertyDescriptors(task(kind)).filter(item => item.category === 'Task Properties').map(item => item.expressionName)
    expect(names('FileSystem')).toEqual(['Operation', 'IsSourcePathVariable', 'Source', 'IsDestinationPathVariable', 'Destination', 'OverwriteDestinationFile', 'Attributes'])
    expect(names('SendMail')).toEqual(['SmtpConnection', 'FromLine', 'ToLine', 'CCLine', 'BCCLine', 'Subject', 'MessageSourceType', 'MessageSource', 'Priority', 'FileAttachments'])
    expect(names('ExecutePackage')).toEqual(['UseProjectReference', 'ExecuteOutOfProcess', 'PackageName', 'Connection'])
  })

  it('offers every kind of connection a setting can use, and only those', () => {
    const connections = [['Child.dtsx', 'file'], ['SqlServer', 'oledb'], ['Mail', 'smtp']].map(([name, kind]) => ({ id: name, dtsId: `{${name}}`, name, kind, scope: 'package' })) as unknown as Parameters<typeof buildExecutablePropertyDescriptors>[1]
    const offered = (kind: SsisExecutableKind, label: string) => buildExecutablePropertyDescriptors(task(kind), connections).find(item => item.label === label)!.options!.map(option => option.label)
    expect(offered('ExecutePackage', 'Connection')).toEqual(['(None)', 'Child.dtsx', 'SqlServer'])
    expect(offered('FileSystem', 'Source')).toEqual(['(None)', 'Child.dtsx'])
    expect(offered('SendMail', 'SmtpConnection')).toEqual(['(None)', 'Mail'])
  })

  it('tells a project connection from the package connection of the same name', () => {
    const both = (['package', 'project'] as const).map(scope => ({ id: `cm-${scope}`, dtsId: `{${scope}}`, name: 'DW', kind: 'file', scope })) as unknown as NonNullable<Parameters<typeof buildExecutablePropertyDescriptors>[1]>
    const shown = (path: string, connections: typeof both) => {
      const source = buildExecutablePropertyDescriptors(task('FileSystem', `<DTS:ObjectData ${dts}><FileSystemData TaskSourcePath="${path}" /></DTS:ObjectData>`), connections).find(item => item.label === 'Source')!
      return source.options!.find(option => option.value === source.value)!.label
    }
    for (const connections of [both, [...both].reverse()]) {
      expect(shown('Project.ConnectionManagers[DW]', connections)).toBe('DW (Project)')
      expect(shown('Package.ConnectionManagers[DW]', connections)).toBe('DW (Package)')
    }
    // Where only the other scope has the name, that one is still shown.
    expect(shown('Project.ConnectionManagers[DW]', [both[0]!])).toBe('DW')
  })

  it('starts the settings of a task that has none yet, and writes nothing for a default', () => {
    const fresh = task('ExpressionTask')
    expect(rows(fresh)).toEqual({ Expression: '' })
    expect(applyExecutablePropertyChange(fresh, 'task:Expression', '')).toBe(fresh)
    const edited = applyExecutablePropertyChange(fresh, 'task:Expression', '@[User::X] = 2')
    expect(edited.objectDataXml).toBe(`<DTS:ObjectData ${dts}>\n  <ExpressionTask Expression="@[User::X] = 2" />\n</DTS:ObjectData>`)
    expect(rows(applyExecutablePropertyChange(edited, 'task:Expression', undefined))).toEqual({ Expression: '' })
    expect(applyExecutablePropertyChange(task('SendMail'), 'task:To', 'a@example.test').objectDataXml).toContain('<SendMailTask:SendMailTaskData xmlns:SendMailTask="www.microsoft.com/sqlserver/dts/tasks/sendmailtask" SendMailTask:To="a@example.test" />')
  })

  it('never makes the data of a task longer than a package may have, and can say so first', () => {
    const fresh = task('SendMail'), most = ssisGraphLimits.maxObjectDataXmlChars
    const frame = applyExecutablePropertyChange(fresh, 'task:MessageSource', 'x').objectDataXml!.length - 1
    const full = applyExecutablePropertyChange(fresh, 'task:MessageSource', 'x'.repeat(most - frame))
    expect(full.objectDataXml).toHaveLength(most)
    expect(executablePropertyProblem(fresh, 'task:MessageSource', 'x'.repeat(most - frame))).toBeNull()
    for (const [exec, id, value] of [[fresh, 'task:MessageSource', 'x'.repeat(most - frame + 1)], [full, 'task:To', 'a'], [fresh, 'task:MessageSource', '"'.repeat(most / 4)]] as const) {
      expect(applyExecutablePropertyChange(exec, id, value)).toBe(exec)
      expect(executablePropertyProblem(exec, id, value)).toMatch(/^Too long/)
    }
    // A shorter text is taken again, and other properties have nothing to do with this limit.
    expect(executablePropertyProblem(full, 'task:MessageSource', 'x')).toBeNull()
    expect(executablePropertyProblem(full, 'exec:description', 'x')).toBeNull()
  })

  it('refuses values the setting cannot have and leaves unreadable or encrypted settings alone', () => {
    const file = task('FileSystem')
    expect(applyExecutablePropertyChange(file, 'task:TaskOperationType', 'Nonsense')).toBe(file)
    expect(applyExecutablePropertyChange(file, 'task:Unknown', 'x')).toBe(file)
    for (const exec of [task('FileSystem', '<DTS:ObjectData'), task('FileSystem', undefined, { hasProtectedObjectData: true }), task('Ftp')]) {
      expect(readTaskSettings(exec)).toBeNull()
      expect(rows(exec)).toEqual({})
      expect(applyExecutablePropertyChange(exec, 'task:TaskSourcePath', 'x')).toBe(exec)
    }
  })
})

describe('properties of components without an editor', () => {
  it('offers the settings of a component just added and stores only what differs from the default', () => {
    const join = component('MergeJoin')
    const joinType = buildDataFlowComponentPropertyDescriptors(join).find(item => item.label === 'JoinType')!
    expect(joinType).toMatchObject({ type: 'enum', value: '2', category: 'Component Properties' })
    expect(joinType.options?.map(option => option.label)).toEqual(['Inner join', 'Left outer join', 'Full outer join'])
    expect(applyDataFlowComponentPropertyChange(join, joinType.id, '2')).toBe(join)
    const left = applyDataFlowComponentPropertyChange(join, joinType.id, '1')
    expect(left.properties).toEqual([{ name: 'JoinType', dataType: 'System.Int32', value: '1' }])
    expect(applyDataFlowComponentPropertyChange(left, joinType.id, undefined).properties?.[0]?.value).toBe('2')
    expect(applyDataFlowComponentPropertyChange(component('Sort'), 'dfProp:EliminateDuplicates', 'True').properties).toEqual([{ name: 'EliminateDuplicates', dataType: 'System.Boolean', value: 'true' }])
  })

  it('knows a Row Count and a Copy Column added from the installed components, in any version', () => {
    const empty = { components: [], paths: [], layout: { nodes: {}, annotations: [] }, tracesByLineageId: {}, diagnostics: [] } satisfies DataFlowModelState
    const add = (name: string, creationName: string) => addDataFlowExtensionFromToolbox(empty, { id: name, name, creationName, role: 'transform', isThirdParty: false }, { x: 0, y: 0 }, 'Package\\DFT').created
    for (const creationName of ['DTSTransform.RowCount.9', 'DTSTransform.RowCount.8', 'DTSTransform.RowCount']) {
      const count = add('Row Count', creationName)
      expect(count).toMatchObject({ kind: 'RowCount', componentClassId: creationName, displayLabel: 'Row Count' })
      expect(count.outputs.map(output => output.isErrorOut)).toEqual([false])
      const variable = buildDataFlowComponentPropertyDescriptors(count).find(item => item.label === 'VariableName')!
      expect(applyDataFlowComponentPropertyChange(count, variable.id, 'User::Rows').properties).toEqual([{ name: 'VariableName', dataType: 'System.String', value: 'User::Rows' }])
      expect(unlistedSettingsNote({ component: count, descriptors: buildDataFlowComponentPropertyDescriptors(count) })).toBeNull()
    }
    const copy = add('Copy Column', 'DTSTransform.CopyMap.9')
    expect(unlistedSettingsNote({ component: copy, descriptors: buildDataFlowComponentPropertyDescriptors(copy) })).toMatch(/columns to copy.*Visual Studio/)
    expect(add('Pivot', 'DTSTransform.Pivot.9').kind).toBe('Other')
  })

  it('does not offer a Merge the settings of a Merge Join', () => {
    const merge = component('MergeJoin', { componentClassId: 'Microsoft.Merge' }), listed = buildDataFlowComponentPropertyDescriptors(merge)
    expect(listed.some(item => item.category === 'Component Properties')).toBe(false)
    expect(unlistedSettingsNote({ component: merge, descriptors: listed })).toMatch(/inputs line up/)
  })

  const aggregate = component('Aggregate', {
    outputDetails: [{
      id: 'o1', name: 'Aggregate Output 1', isErrorOut: false, properties: [{ name: 'Keys', dataType: 'System.Int32', value: '0' }], externalMetadataColumns: [],
      outputColumns: [{ name: 'Region', properties: [{ name: 'AggregationType', dataType: 'System.Int32', value: '0' }] }, { name: 'Total', properties: [{ name: 'AggregationType', dataType: 'System.Int32', value: '4' }] }]
    }]
  })

  it('lists and edits the properties of outputs and columns', () => {
    const listed = buildDataFlowComponentPropertyDescriptors(aggregate).filter(item => item.category === 'Input & Output Properties')
    expect(listed.map(item => item.label)).toEqual(['Aggregate Output 1: Keys', 'Region: AggregationType', 'Total: AggregationType'])
    expect(listed[2]).toMatchObject({ type: 'enum', value: '4' })
    expect(listed[2]!.options!.find(option => option.value === '4')!.label).toBe('Sum')
    const state = { components: [aggregate], paths: [], layout: { nodes: {}, annotations: [] } } as unknown as Parameters<typeof applyDataFlowPropertyEditToModel>[0]
    const edited = applyDataFlowPropertyEditToModel(state, { kind: 'dfComponent', packageId: 'p', taskId: 't', componentId: 'c1' } as unknown as Parameters<typeof applyDataFlowPropertyEditToModel>[1], listed[2]!.id, '7')
    expect(edited.applied).toBe(true)
    const columns = edited.state.components[0]!.outputDetails![0]!.outputColumns
    expect(columns[1]!.properties![0]!.value).toBe('7')
    expect(columns[0]).toBe(aggregate.outputDetails![0]!.outputColumns[0])
    expect(applyDataFlowComponentPropertyChange(aggregate, listed[2]!.id, 'many')).toBe(aggregate)
  })

  it('bounds the list, and leaves components with an editor to it', () => {
    const wide = component('Aggregate', { outputDetails: [{ ...aggregate.outputDetails![0]!, outputColumns: Array.from({ length: 700 }, (_, index) => ({ name: `C${index}`, properties: [{ name: 'AggregationType', value: '0' }] })) }] })
    const listed = buildDataFlowComponentPropertyDescriptors(wide).filter(item => item.category === 'Input & Output Properties')
    expect(listed).toHaveLength(501)
    expect(listed.at(-1)).toMatchObject({ label: 'More properties', value: '201 not shown', readOnly: true })
    expect(buildDataFlowComponentPropertyDescriptors({ ...aggregate, kind: 'DerivedColumn' }).some(item => item.category === 'Input & Output Properties')).toBe(false)
  })
})

describe('the property grid editor', () => {
  it('edits the expression of an Expression Task as its value, as an assignment', async () => {
    const requests: SsisExpressionEditorRequest[] = []
    cleanups.push(registerExpressionEditorHook(async request => { requests.push(request); return { accepted: true, expression: '@[User::X] = 3' } }))
    const onApply = vi.fn()
    const host = mount(createElement(GenericPropertyGrid, { mode: 'executable', packageId: 'p', executable: task('ExpressionTask', `<DTS:ObjectData ${dts}><ExpressionTask Expression="@[User::X] = 1" /></DTS:ObjectData>`), onApply, onCancel: vi.fn() }))
    await act(async () => { button(host, 'Edit expression for Expression').click(); await Promise.resolve() })
    expect(requests[0]).toMatchObject({ scopeId: 'Package\\Task', propertyName: 'Expression', initialExpression: '@[User::X] = 1', allowAssignment: true })
    act(() => { button(host, 'Apply Changes').click() })
    const applied = onApply.mock.calls[0]![0] as SsisExecutableDto
    expect(applied.propertyExpressions).toEqual([])
    expect(applied.objectDataXml).toContain('Expression="@[User::X] = 3"')
    expect(ssisEvaluateExpressionSchema.parse({ expression: 'x', allowAssignment: true })).toMatchObject({ allowAssignment: true })
  })

  it('accepts assignments where a For Loop makes them, and not in its condition', async () => {
    const requests: SsisExpressionEditorRequest[] = []
    cleanups.push(registerExpressionEditorHook(async request => { requests.push(request); return { accepted: false, expression: '' } }))
    const host = mount(createElement(ForLoopEditor, { packageId: 'p', executable: task('ForLoop', undefined, { isContainer: true }), onApply: vi.fn(), onCancel: vi.fn() }))
    for (const field of ['InitExpression', 'EvalExpression', 'AssignExpression']) await act(async () => { button(host, `Edit ${field}`).click(); await Promise.resolve() })
    expect(requests.map(request => [request.allowAssignment, request.scopeId])).toEqual([true, false, true].map(allow => [allow, 'Package\\Task']))
  })

  it('says when the settings of an item are not listed', () => {
    const note = (executable: SsisExecutableDto, nativeEditor = false) => unlistedSettingsNote({ executable, descriptors: buildExecutablePropertyDescriptors(executable), nativeEditor })
    expect(note(task('Ftp'), true)).toMatch(/not its own settings.*Windows SSIS editor/)
    expect(note(task('Ftp'))).not.toMatch(/Windows SSIS editor/)
    expect(note(task('SendMail', undefined, { hasProtectedObjectData: true }))).toMatch(/encrypted/)
    for (const exec of [task('SendMail'), task('Sequence', undefined, { isContainer: true }), task('ScriptTask')]) expect(note(exec)).toBeNull()
    const componentNote = (item: SsisDataFlowComponentDto) => unlistedSettingsNote({ component: item, descriptors: buildDataFlowComponentPropertyDescriptors(item) })
    expect(componentNote(component('Multicast'))).toMatch(/common properties.*Visual Studio/)
    expect(componentNote(component('Sort'))).toMatch(/Sort keys.*Visual Studio/)
    expect(componentNote(component('MergeJoin'))).toMatch(/output columns.*Visual Studio/)
    expect(componentNote(component('DataConversion'))).toMatch(/data types.*Visual Studio/)
    expect(componentNote(component('Aggregate'))).toMatch(/group by/)
    expect(componentNote(component('Sort', { inputDetails: [{ name: 'Sort Input', inputColumns: [{ name: 'Region', properties: [{ name: 'NewSortKeyPosition', dataType: 'System.Int32', value: '1' }] }] }] } as unknown as Partial<SsisDataFlowComponentDto>))).toBeNull()
    // Their settings and columns are listed, but never the connection.
    const columns = { outputDetails: [{ id: 'o1', name: 'Out', isErrorOut: false, externalMetadataColumns: [], outputColumns: [{ name: 'Id', properties: [{ name: 'Custom', dataType: 'System.Int32', value: '1' }] }] }] } as unknown as Partial<SsisDataFlowComponentDto>
    for (const over of [undefined, columns]) {
      expect(componentNote(component('AdoNetSource', { role: 'Source', ...over }))).toMatch(/connection and the columns.*Visual Studio/)
      expect(componentNote(component('AdoNetDestination', { role: 'Destination', ...over }))).toMatch(/connection and the column mappings.*Visual Studio/)
    }
    expect(componentNote(component('DerivedColumn'))).toBeNull()
    const host = mount(createElement(GenericPropertyGrid, { mode: 'executable', packageId: 'p', executable: task('Ftp'), onApply: vi.fn(), onCancel: vi.fn() }))
    expect(host.querySelector('.ssis-ed-unlisted')?.textContent).toMatch(/common properties of this task/)
    // The Properties Grid is the only editor these components have, so its dialog has to say it.
    const said = (item: SsisDataFlowComponentDto) => mount(createElement(GenericPropertyGrid, { mode: 'component', component: item, onApply: vi.fn(), onCancel: vi.fn() })).querySelector('.ssis-ed-unlisted')?.textContent
    expect(said(component('Sort'))).toMatch(/Sort keys.*Visual Studio/)
    expect(said(component('MergeJoin'))).toMatch(/output columns.*Visual Studio/)
    expect(said(component('DataConversion'))).toMatch(/data types.*Visual Studio/)
    expect(said(component('DerivedColumn'))).toBeUndefined()
  })

  const type = (field: HTMLTextAreaElement | HTMLInputElement, value: string) => act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const press = (field: HTMLElement, init: KeyboardEventInit) => {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
    act(() => { field.dispatchEvent(event) })
    return event
  }
  const mail = (message: string, attribute = 'MessageSource') => task('SendMail', `<DTS:ObjectData ${dts}><SendMailTask:SendMailTaskData SendMailTask:${attribute}="${message}" xmlns:SendMailTask="www.microsoft.com/sqlserver/dts/tasks/sendmailtask" /></DTS:ObjectData>`)
  const editorOf = (executable: SsisExecutableDto, label: string) => {
    const onApply = vi.fn()
    const host = mount(createElement(GenericPropertyGrid, { mode: 'executable', packageId: 'p', executable, onApply, onCancel: vi.fn() }))
    const field = host.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)
    return { host, field, onApply, apply: () => { act(() => { button(host, 'Apply Changes').click() }); return onApply.mock.calls[0]![0] as SsisExecutableDto } }
  }

  // A one-line field drops line breaks as soon as it holds the value.
  it.each([['&#xD;&#xA;', '&#xD;&#xA;'], ['&#xA;', '&#xA;']])('keeps the line breaks of a message (%s)', (saved, written) => {
    const { field, apply } = editorOf(mail(`Dear team,${saved}done.`), 'MessageSource')
    expect(field!.value).toBe('Dear team,\ndone.')
    type(field!, 'Dear team,\nall done.\nRegards')
    expect(press(field!, { key: 'Enter' }).defaultPrevented).toBe(false)
    press(field!, { key: 'Enter', ctrlKey: true })
    expect(apply().objectDataXml).toContain(`MessageSource="Dear team,${written}all done.${written}Regards"`)
  })

  it('takes a message of several lines for a task that has none, and leaves one only looked at', () => {
    const fresh = editorOf(task('SendMail'), 'MessageSource')
    type(fresh.field!, 'One\nTwo')
    act(() => { fresh.field!.dispatchEvent(new FocusEvent('focusout', { bubbles: true })) })
    expect(fresh.apply().objectDataXml).toContain('MessageSource="One&#xD;&#xA;Two"')

    const seen = editorOf(mail('One&#xD;&#xA;Two'), 'MessageSource')
    type(seen.field!, 'One\nTwo!')
    press(seen.field!, { key: 'Escape' })
    expect(seen.field!.value).toBe('One\nTwo')
    type(seen.field!, 'One\nTwo')
    press(seen.field!, { key: 'Enter', ctrlKey: true })
    expect(seen.onApply).not.toHaveBeenCalled()
    expect(seen.field!.value).toBe('One\nTwo')
  })

  it('keeps line breaks in a setting that usually has none, and in an expression', () => {
    const subject = editorOf(mail('One&#xD;&#xA;Two', 'Subject'), 'Subject')
    type(subject.field!, 'One\n2')
    press(subject.field!, { key: 'Enter', ctrlKey: true })
    expect(subject.apply().objectDataXml).toContain('Subject="One&#xD;&#xA;2"')
    expect(editorOf(mail('One', 'Subject'), 'Subject').field).toBeNull()
    const expression = editorOf(task('ExpressionTask', `<DTS:ObjectData ${dts}><ExpressionTask Expression="@[User::X]&#xD;&#xA;= 1" /></DTS:ObjectData>`), 'Expression')
    type(expression.field!, '@[User::X]\n= 2')
    press(expression.field!, { key: 'Enter', ctrlKey: true })
    expect(expression.apply().objectDataXml).toContain('Expression="@[User::X]&#xD;&#xA;= 2"')
  })

  const tooMuch = 'x'.repeat(ssisGraphLimits.maxObjectDataXmlChars)
  it('says at once that a text is too long for the task, and keeps the earlier one', () => {
    const { field, apply, host } = editorOf(mail('Before'), 'MessageSource')
    const message = () => host.querySelector('[role="alert"]')?.textContent
    type(field!, tooMuch)
    expect(message()).toMatch(/^MessageSource: Too long.*2,097,152 characters.*earlier value stays/)
    expect(field!.getAttribute('aria-invalid')).toBe('true')
    expect(document.getElementById(field!.getAttribute('aria-describedby')!)?.textContent).toBe(message())
    press(field!, { key: 'Enter', ctrlKey: true })
    expect(field!.value).toBe('Before')
    expect(field!.hasAttribute('aria-invalid')).toBe(false)
    expect(message()).toMatch(/Too long/)
    // A text that only its XML makes too long, then one that fits.
    type(field!, '"'.repeat(400_000))
    expect(message()).toMatch(/Too long/)
    type(field!, 'After')
    expect(message()).toBeUndefined()
    press(field!, { key: 'Enter', ctrlKey: true })
    expect(apply().objectDataXml).toContain('MessageSource="After"')
  })

  it('does not hide that message in a closed description, nor keep it once the text is given up', () => {
    const { field, host } = editorOf(mail('Before'), 'MessageSource')
    const toggle = host.querySelector<HTMLButtonElement>('.ssis-props-desc-toggle')!
    act(() => { toggle.click() })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    type(field!, tooMuch)
    expect([toggle.getAttribute('aria-expanded'), Boolean(host.querySelector('[role="alert"]'))]).toEqual(['true', true])
    press(field!, { key: 'Escape' })
    expect([toggle.getAttribute('aria-expanded'), field!.value, host.querySelector('[role="alert"]')]).toEqual(['false', 'Before', null])
  })

  it('says the same of what the Expression Editor gives back', async () => {
    cleanups.push(registerExpressionEditorHook(async () => ({ accepted: true, expression: tooMuch })))
    const { host, apply } = editorOf(task('ExpressionTask', `<DTS:ObjectData ${dts}><ExpressionTask Expression="@[User::X] = 1" /></DTS:ObjectData>`), 'Expression')
    await act(async () => { button(host, 'Edit expression for Expression').click(); await Promise.resolve() })
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/^Expression: Too long/)
    expect(apply().objectDataXml).toContain('Expression="@[User::X] = 1"')
  })
})

// Saving updates what a package has and removes nothing it is not told about.
describe('undoing the first change of a setting after a save', () => {
  it('goes back to the default of a component in the file too', () => {
    const flow = (item: SsisDataFlowComponentDto) => ({ components: [item], paths: [], layout: { nodes: {}, annotations: [] } }) as DataFlowModelState
    const history = new DataFlowHistory(flow(component('MergeJoin')))
    history.pushLogical(flow({ ...component('MergeJoin'), name: 'Renamed' }))
    history.pushLogical(flow(applyDataFlowComponentPropertyChange(history.current.components[0]!, 'dfProp:JoinType', '0')))
    history.markLogicalSaved()
    history.undo()
    expect(history.isLogicalDirty).toBe(true)
    const sent = () => toComponentEdits(history.current.components)[0]!.properties
    expect(sent()).toEqual([expect.objectContaining({ name: 'JoinType', value: '2' })])
    expect(history.current.components[0]!.name).toBe('Renamed')
    history.undo()
    expect(sent()).toEqual([expect.objectContaining({ name: 'JoinType', value: '2' })])
    history.redo()
    history.redo()
    expect(sent()).toEqual([expect.objectContaining({ name: 'JoinType', value: '0' })])
  })

  it('leaves other components, and what the file already had, as they were', () => {
    const other = component('Sort', { id: 'c2' }), join = component('MergeJoin', { properties: [{ name: 'JoinType', dataType: 'System.Int32', value: '1' }] })
    const flow = (item: SsisDataFlowComponentDto) => ({ components: [item, other], paths: [], layout: { nodes: {}, annotations: [] } }) as DataFlowModelState
    const history = new DataFlowHistory(flow(join))
    history.pushLogical(flow(applyDataFlowComponentPropertyChange(join, 'dfProp:JoinType', '0')))
    expect(history.undo()!.components).toEqual([join, other])
  })

  it('says that a task had no settings, at every level', () => {
    const inner = task('SendMail', undefined, { id: 'mail' })
    const nested = (item: SsisExecutableDto) => ({ executables: [task('Sequence', undefined, { id: 'box', isContainer: true, executables: [item] }), task('Ftp', undefined, { id: 'ftp' })], eventHandlers: [] }) as unknown as PackageDesignerModel
    const handled = (item: SsisExecutableDto) => ({ executables: [], eventHandlers: [{ id: 'h', eventName: 'OnError', executables: [item] }] }) as unknown as PackageDesignerModel
    for (const model of [nested, handled]) {
      const history = new ControlFlowHistory(model(inner))
      history.pushLogical(model(applyExecutablePropertyChange(inner, 'task:To', 'ops@example.test')))
      history.markLogicalSaved()
      const before = history.undo()!
      const found = (before.executables[0]?.executables ?? before.eventHandlers[0]!.executables)[0]!
      expect(found.objectDataXml).toBe('')
      expect(rows(found)).toMatchObject({ To: '', MessageSource: '' })
      expect(applyExecutablePropertyChange(found, 'task:To', 'b@example.test').objectDataXml).toContain('SendMailTask:To="b@example.test"')
      expect(before.executables[1]?.objectDataXml).toBeUndefined()
      expect((history.redo()!.executables[0]?.executables ?? history.current.eventHandlers[0]!.executables)[0]!.objectDataXml).toContain('ops@example.test')
    }
  })
})
