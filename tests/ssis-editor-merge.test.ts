import { describe, expect, it } from 'vitest'
import type { SsisDataFlowColumnDetailDto, SsisDataFlowComponentDto } from '../src/shared/ssis-studio/dataflow'
import {
  applyDerivedColumnConfig,
  applyForLoopConfig,
  applyScriptComponentConfig,
  extractScriptComponentConfig,
  parseDerivedColumnConfig,
  parseExecuteSqlConfig,
  parseForEachLoopConfig,
  parseScriptTaskConfigResult,
  serializeExecuteSqlConfig,
  serializeForEachLoopConfig,
  serializeScriptTaskConfig,
  type ExecuteSqlConfig
} from '../src/shared/ssis-studio/editor-codecs'
import type { SsisExecutableDto, SsisPrecedenceConstraintDto } from '../src/shared/ssis-studio/graph'
import { applyExecutablePropertyChange } from '../src/shared/ssis-studio/properties'
import { DataFlowHistory, renameDataFlowComponent, withRefreshedColumns, type DataFlowComponentIdentity, type DataFlowModelState } from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import { mergeComponentEdit, mergeConstraintEdit, mergeExecutableEdit, takeLinkedComponentProject, takeLinkedTaskProject } from '../src/renderer/src/ssis-studio/editors/editor-merge'

const task = (more: Partial<SsisExecutableDto> = {}): SsisExecutableDto => ({
  id: '{1}', refId: 'Package\\Load', dtsId: '{1}', objectName: 'Load', creationName: 'Microsoft.ExecuteSQLTask', kind: 'ExecuteSql', isContainer: false, disabled: false, delayValidation: false,
  hasDataFlow: false, dataFlowComponentCount: 0, propertyExpressions: [], executables: [], precedenceConstraints: [], eventHandlers: [], ...more
})
const rawSql = '<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts"><SQLTask:SqlTaskData SQLTask:Connection="{C}" SQLTask:TimeOut="0" SQLTask:SqlStatementSource="SELECT 1" xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask"><SQLTask:ParameterBinding SQLTask:ParameterName="0" SQLTask:DtsVariableName="User::A" SQLTask:ParameterDirection="Input" SQLTask:DataType="3" SQLTask:ParameterSize="-1" /></SQLTask:SqlTaskData></DTS:ObjectData>'

describe('what an editor changed, over an item that changed meanwhile', () => {
  const base = task({ objectDataXml: rawSql, description: 'Old', propertyExpressions: [{ name: 'Disable', expression: 'false' }, { name: 'TimeOut', expression: '1' }] })
  const sql = (change: Partial<ExecuteSqlConfig> = {}) => serializeExecuteSqlConfig({ ...parseExecuteSqlConfig(rawSql), ...change })
  const opened = { ...base, objectDataXml: sql() }

  it('takes the editor\'s item when nothing else changed, but not XML it only wrote in another form', () => {
    const updated = { ...opened, objectName: 'Load 2' }
    expect(mergeExecutableEdit(base, { base, opened, updated })).toEqual({ ...updated, objectDataXml: rawSql })
  })

  it('keeps the other settings of a task, down to those of its SQL and its expressions', () => {
    let live = applyExecutablePropertyChange(base, 'exec:description', 'New')
    live = applyExecutablePropertyChange(live, 'sqlTask:timeOut', '30')
    live = { ...live, propertyExpressions: [{ name: 'Disable', expression: 'true' }, { name: 'TimeOut', expression: '1' }, { name: 'Description', expression: '"x"' }] }
    const updated = { ...opened, objectName: 'Load 2', objectDataXml: sql({ sqlStatementSource: 'SELECT 2' }), propertyExpressions: [{ name: 'Disable', expression: 'false' }, { name: 'TimeOut', expression: '2' }] }
    const merged = mergeExecutableEdit(live, { base, opened, updated })
    expect(merged).toMatchObject({ objectName: 'Load 2', description: 'New' })
    expect(parseExecuteSqlConfig(merged.objectDataXml)).toMatchObject({ sqlStatementSource: 'SELECT 2', timeOut: 30, connection: '{C}', parameterMappings: [{ variableName: 'User::A' }] })
    expect(merged.propertyExpressions).toEqual([{ name: 'Disable', expression: 'true' }, { name: 'TimeOut', expression: '2' }, { name: 'Description', expression: '"x"' }])
  })

  it('leaves the task\'s XML as it is now when the editor did not touch it, and lets the editor win on the same setting', () => {
    const live = applyExecutablePropertyChange(applyExecutablePropertyChange(base, 'exec:description', 'Pane'), 'sqlTask:timeOut', '30')
    const merged = mergeExecutableEdit(live, { base, opened, updated: { ...opened, description: 'Editor' } })
    expect(merged.description).toBe('Editor')
    expect(merged.objectDataXml).toBe(live.objectDataXml)
  })

  it('removes what either side removed', () => {
    const live = { ...base, propertyExpressions: [{ name: 'Disable', expression: 'false' }] }
    const updated = { ...opened, propertyExpressions: [{ name: 'TimeOut', expression: '1' }] }
    expect(mergeExecutableEdit(live, { base, opened, updated }).propertyExpressions).toEqual([])
  })

  it('merges a loop\'s attributes, whichever prefix they have, and its enumerator', () => {
    const loop = task({ kind: 'ForLoop', attributes: { InitExpression: '@i = 0', MaxErrorCount: '1' } })
    const asOpened = { ...loop, attributes: applyForLoopConfig(loop.attributes, { initExpression: '@i = 0', evalExpression: '', assignExpression: '' }) }
    const updated = { ...loop, attributes: applyForLoopConfig(loop.attributes, { initExpression: '@i = 1', evalExpression: '', assignExpression: '' }) }
    expect(mergeExecutableEdit({ ...loop, attributes: { InitExpression: '@i = 0', MaxErrorCount: '5' } }, { base: loop, opened: asOpened, updated }).attributes)
      .toEqual({ 'DTS:InitExpression': '@i = 1', MaxErrorCount: '5' })

    const files = (change: object) => serializeForEachLoopConfig({ ...parseForEachLoopConfig(undefined), enumeratorKind: 'File', directory: 'C:/in', ...change })
    const each = task({ kind: 'ForEachLoop', forEachXml: files({}) })
    const merged = mergeExecutableEdit({ ...each, forEachXml: files({ fileSpec: '*.csv' }) }, { base: each, opened: each, updated: { ...each, forEachXml: files({ directory: 'C:/out' }) } })
    expect(parseForEachLoopConfig(merged.forEachXml)).toMatchObject({ directory: 'C:/out', fileSpec: '*.csv' })
  })

  it('keeps the comments of a task\'s XML', () => {
    const xml = (a: string, b: string) => `<Data A="${a}"><!--kept--><Item B="${b}" /></Data>`
    const mail = task({ kind: 'SendMail', objectDataXml: xml('1', '1') })
    const merged = mergeExecutableEdit({ ...mail, objectDataXml: xml('2', '1') }, { base: mail, opened: mail, updated: { ...mail, objectDataXml: xml('1', '2') } })
    expect(merged.objectDataXml!.replace(/\n\s*/g, '')).toBe('<Data A="2"><!--kept--><Item B="2" /></Data>')
  })

  it('keeps a constraint\'s tasks after one of them got another name', () => {
    const pc: SsisPrecedenceConstraintDto = { id: 'pc', refId: 'r', dtsId: 'pc', objectName: 'C', fromRefId: 'Package\\A', toRefId: 'Package\\B', value: 'Success', evalOp: 'Constraint', logicalAnd: true, disabled: false }
    expect(mergeConstraintEdit({ ...pc, fromRefId: 'Package\\A2', disabled: true }, { base: pc, opened: { ...pc }, updated: { ...pc, value: 'Failure' } }))
      .toEqual({ ...pc, fromRefId: 'Package\\A2', disabled: true, value: 'Failure' })
  })

  const ref = 'Package\\DFT\\Derived'
  const column = (name: string, expression: string): SsisDataFlowColumnDetailDto => ({
    id: `${ref}.Outputs[O].Columns[${name}]`, refId: `${ref}.Outputs[O].Columns[${name}]`, lineageId: `${ref}.Outputs[O].Columns[${name}]`, name, dataType: 'wstr', length: 10,
    properties: [{ name: 'Expression', value: expression }, { name: 'FriendlyExpression', value: expression }]
  })
  const derived: SsisDataFlowComponentDto = {
    id: ref, refId: ref, name: 'Derived', componentClassId: 'Microsoft.DerivedColumn', kind: 'DerivedColumn', role: 'Transform', displayLabel: 'Derived Column', columns: [],
    inputs: [{ id: `${ref}.Inputs[I]`, refId: `${ref}.Inputs[I]`, name: 'I', isErrorOut: false, columnCount: 0 }], outputs: [{ id: `${ref}.Outputs[O]`, refId: `${ref}.Outputs[O]`, name: 'O', isErrorOut: false, columnCount: 2 }],
    inputDetails: [{ id: `${ref}.Inputs[I]`, refId: `${ref}.Inputs[I]`, name: 'I', inputColumns: [], externalMetadataColumns: [] }],
    outputDetails: [{ id: `${ref}.Outputs[O]`, refId: `${ref}.Outputs[O]`, name: 'O', isErrorOut: false, outputColumns: [column('A', '1'), column('B', '1')], externalMetadataColumns: [] }]
  }

  it('keeps a component\'s new name, columns and input, with the editor\'s own changes under that name', () => {
    const config = parseDerivedColumnConfig(derived), opened = applyDerivedColumnConfig(derived, config)
    const [a, b] = config.entries
    const updated = applyDerivedColumnConfig(derived, { ...config, entries: [{ ...a!, expression: '2' }, b!, { ...b!, id: 'new', name: 'C', lineageId: undefined }] })
    const renamed = renameDataFlowComponent({ components: [derived], paths: [], layout: { nodes: {}, annotations: [] } }, ref, 'Totals').components[0]!
    const read: SsisDataFlowColumnDetailDto = { id: 'in', refId: 'in', name: 'Id', lineageId: 'src.Id' }
    const output = renamed.outputDetails![0]!
    const live = {
      ...renamed, inputDetails: [{ ...renamed.inputDetails![0]!, inputColumns: [read] }],
      outputDetails: [{ ...output, outputColumns: [output.outputColumns[0]!, { ...output.outputColumns[1]!, length: 50 }] }]
    }
    const merged = mergeComponentEdit(live, { base: derived, opened, updated }), columns = merged.outputDetails![0]!.outputColumns
    expect(merged).toMatchObject({ id: ref, name: 'Totals', refId: 'Package\\DFT\\Totals' })
    expect(merged.inputDetails![0]!.inputColumns).toEqual([read])
    expect(columns.map(item => [item.name, item.length, item.properties!.find(property => property.name === 'Expression')!.value])).toEqual([['A', 10, '2'], ['B', 50, '1'], ['C', 10, '1']])
    expect(columns.map(item => item.refId)).toEqual(['A', 'B', 'C'].map(name => `Package\\DFT\\Totals.Outputs[O].Columns[${name}]`))
  })

  it('lays an edited column over the one that a rename on the canvas gave another id', () => {
    const shown = (name: string) => ({
      lineageId: `${ref}.Outputs[O].Columns[${name}]`, name, formattedType: 'i4', componentId: ref, componentName: 'Derived', originComponentId: ref, originComponentName: 'Derived',
      isErrorColumn: false, isRenamed: false, hasBrokenLineage: false
    })
    const base = { ...derived, columns: [shown('A'), shown('B')] }
    const live = renameDataFlowComponent({ components: [base], paths: [], layout: { nodes: {}, annotations: [] } }, ref, 'Totals').components[0]!
    const merged = mergeComponentEdit(live, { base, opened: base, updated: { ...base, columns: [{ ...shown('A'), formattedType: 'r8' }, shown('B')] } })
    expect(merged.columns.map(item => [item.lineageId, item.componentName, item.formattedType]))
      .toEqual([['A', 'r8'], ['B', 'i4']].map(([name, type]) => [`Package\\DFT\\Totals.Outputs[O].Columns[${name}]`, 'Totals', type]))
  })

  it.each([
    ['no project name', []],
    ['an empty project name', [{ name: 'VSTAProjectName', value: '' }]]
  ])('keeps the project name a link wrote into a script component with %s while its variables were edited', (_, project) => {
    const base: SsisDataFlowComponentDto = { ...derived, name: 'Script', kind: 'ScriptComponent', properties: [{ name: 'UserComponentTypeName', value: 'Microsoft.ScriptComponentHost' }, ...project, { name: 'ScriptLanguage', value: 'CSharp' }] }
    const config = extractScriptComponentConfig(base), opened = applyScriptComponentConfig(base, config)
    const updated = applyScriptComponentConfig(base, { ...config, readOnlyVariables: ['User::A'] })
    const live = { ...base, properties: [...base.properties!.filter(property => property.name !== 'VSTAProjectName'), { name: 'VSTAProjectName', value: 'SC_linked' }, { name: 'ReadWriteVariables', value: 'User::B' }] }
    const properties = mergeComponentEdit(live, { base, opened, updated }).properties!
    expect(Object.fromEntries(properties.map(property => [property.name, property.value]))).toEqual({
      UserComponentTypeName: 'Microsoft.ScriptComponentHost', ScriptLanguage: 'CSharp', VSTAProjectName: 'SC_linked', ReadOnlyVariables: 'User::A', ReadWriteVariables: 'User::B'
    })
    expect(properties).toHaveLength(5)
  })

  it('takes a column\'s type and its sizes from one side', () => {
    const config = parseDerivedColumnConfig(derived), opened = applyDerivedColumnConfig(derived, config)
    const updated = applyDerivedColumnConfig(derived, { ...config, entries: [{ ...config.entries[0]!, dataType: 'i4' }, config.entries[1]!] })
    const output = derived.outputDetails![0]!
    const live = { ...derived, outputDetails: [{ ...output, outputColumns: [{ ...output.outputColumns[0]!, length: 50 }, output.outputColumns[1]!] }] }
    const [first] = mergeComponentEdit(live, { base: derived, opened, updated }).outputDetails![0]!.outputColumns
    expect(first).toMatchObject({ dataType: 'i4' })
    expect(first!.length).toBeUndefined()
  })
})

describe('the script project that a link wrote', () => {
  const config = (readOnlyVariables: readonly string[], projectName = '', entryPoint = 'Main') => serializeScriptTaskConfig({ ...parseScriptTaskConfigResult('').config, projectName, entryPoint, readOnlyVariables })
  const script = (objectDataXml?: string, more: Partial<SsisExecutableDto> = {}) => task({ kind: 'ScriptTask', ...more, ...(objectDataXml === undefined ? {} : { objectDataXml }) })
  const component = (values: Readonly<Record<string, string>>, name = 'Script'): SsisDataFlowComponentDto => ({
    id: 'S', refId: `T\\${name}`, name, componentClassId: 'Microsoft.ManagedComponentHost', kind: 'ScriptComponent', role: 'Transform', displayLabel: 'Script', inputs: [], outputs: [], columns: [],
    properties: Object.entries(values).map(([key, value]) => ({ name: key, value }))
  })
  const values = (item: SsisDataFlowComponentDto) => Object.fromEntries(item.properties!.map(property => [property.name, property.value]))

  it('is all that is taken over, without anything else that differs in the file', () => {
    const taken = (live: SsisExecutableDto) => takeLinkedTaskProject(live, script(config(['User::Saved'], 'ST_1', 'Run'), { objectName: 'Saved', description: 'Saved' }))
    const read = (item: SsisExecutableDto) => { const { projectName, entryPoint, readOnlyVariables } = parseScriptTaskConfigResult(item.objectDataXml).config; return { name: item.objectName, description: item.description, projectName, entryPoint, readOnlyVariables } }
    const project = { projectName: 'ST_1', entryPoint: 'Run' }
    expect(read(taken(script()))).toEqual({ name: 'Load', description: undefined, ...project, readOnlyVariables: [] })
    expect(read(taken(script(config(['User::Later']), { objectName: 'Later' })))).toEqual({ name: 'Later', description: undefined, ...project, readOnlyVariables: ['User::Later'] })

    const linked = component({ VSTAProjectName: 'SC_1', ScriptLanguage: 'CSharp', ReadOnlyVariables: 'User::Saved', Other: 'Saved' }, 'Saved')
    const early = takeLinkedComponentProject(component({ Other: '1' }), linked)
    expect(early.name).toBe('Script')
    expect(values(early)).toEqual({ Other: '1', VSTAProjectName: 'SC_1', ScriptLanguage: 'CSharp', ReadOnlyVariables: '' })
    expect(values(takeLinkedComponentProject(component({ Other: '2', ReadOnlyVariables: 'User::Later' }), linked))).toMatchObject({ Other: '2', VSTAProjectName: 'SC_1', ReadOnlyVariables: 'User::Later' })
  })

  it('keeps the variables the item had before the link, together with the editor\'s own changes', () => {
    const unnamed = script(config(['User::Rows'])), opened = { ...unnamed }
    const live = takeLinkedTaskProject(unnamed, script(config(['User::Rows'], 'ST_1', 'Run')))
    for (const updated of [opened, { ...opened, description: 'Typed' }]) {
      const merged = mergeExecutableEdit(live, { base: unnamed, opened, updated })
      expect(merged.description).toBe(updated.description)
      expect(parseScriptTaskConfigResult(merged.objectDataXml).config).toMatchObject({ projectName: 'ST_1', entryPoint: 'Run', readOnlyVariables: ['User::Rows'] })
    }

    const comp = component({ VSTAProjectName: '', ReadOnlyVariables: 'User::Rows', ReadWriteVariables: 'User::Total' })
    const taken = takeLinkedComponentProject(comp, component({ VSTAProjectName: 'SC_1', ReadOnlyVariables: 'User::Rows', ReadWriteVariables: 'User::Total' }))
    for (const updated of [comp, { ...comp, description: 'Typed' }]) {
      const merged = mergeComponentEdit(taken, { base: comp, opened: comp, updated })
      expect(merged.description).toBe(updated.description)
      expect(values(merged)).toEqual({ VSTAProjectName: 'SC_1', ReadOnlyVariables: 'User::Rows', ReadWriteVariables: 'User::Total' })
    }
  })

  it('is nothing for an item that had one already, or when the file has none', () => {
    const had = script(config([], 'ST_0')), live = script()
    expect(takeLinkedTaskProject(had, script(config([], 'ST_1')))).toBe(had)
    expect(takeLinkedTaskProject(live, script(config(['User::Saved'])))).toBe(live)
    const comp = component({}), named = component({ VSTAProjectName: 'SC_0' })
    expect(takeLinkedComponentProject(named, component({ VSTAProjectName: 'SC_1' }))).toBe(named)
    expect(takeLinkedComponentProject(comp, component({ ScriptLanguage: 'CSharp' }))).toBe(comp)
  })
})

describe('a component across saves', () => {
  const component = (id: string, name = id): SsisDataFlowComponentDto => ({
    id, refId: `T\\${name}`, name, componentClassId: 'Microsoft.Sort', kind: 'Sort', role: 'Transform', displayLabel: 'Sort', inputs: [], outputs: [], columns: []
  })
  const model = (...components: SsisDataFlowComponentDto[]): DataFlowModelState => ({ components, paths: [], layout: { nodes: {}, annotations: [] } })
  /** Like the backend, which knows a component by its RefId. */
  const save = (history: DataFlowHistory) => {
    const sent = history.current.components, components = sent.map(comp => ({ ...comp, id: comp.refId }))
    history.markLogicalSaved()
    history.adoptSavedIds(sent, components)
    history.replaceCanonicalModelInPlace({ components })
  }
  const found = (history: DataFlowHistory, identity: DataFlowComponentIdentity) => {
    const comp = history.componentOf(identity)
    return comp && [comp.id, comp.name]
  }

  it('does not redirect an unsaved exact mapping to a surviving folded match on refresh', () => {
    const destination = (...names: string[]): SsisDataFlowComponentDto => ({
      ...component('dest'), kind: 'OleDbDestination', role: 'Destination',
      inputDetails: [{
        id: 'in', name: 'Input', inputColumns: [{ name: 'Source', externalMetadataColumnId: 'ExternalColumns[id]' }],
        externalMetadataColumns: names.map(name => ({ name, id: `ExternalColumns[${name}]` }))
      }]
    })
    expect(() => withRefreshedColumns(destination('id', 'ID'), destination('ID'))).toThrow('mapped destination column')
    expect(() => withRefreshedColumns(destination('ID'), destination('ID'))).not.toThrow()
  })

  it('remembers the target that first supplied destination columns, without passing it to a replacement', () => {
    const destination = (table: string): SsisDataFlowComponentDto => ({
      ...component('dest'), kind: 'OleDbDestination', role: 'Destination', openRowset: table,
      inputDetails: [{ id: 'in', name: 'Input', inputColumns: [], externalMetadataColumns: table ? [{ name: 'Id' }] : [] }]
    })
    const history = new DataFlowHistory(model(destination('')))
    history.pushLogical(model(destination('First')))
    history.pushLogical(model(destination('Second')))
    expect(history.destinationTargetOf('dest')?.openRowset).toBe('First')
    history.pushLogical(model())
    history.pushLogical(model(destination('Replacement')))
    expect(history.destinationTargetOf('dest')?.openRowset).toBe('Replacement')
    history.undo()
    history.undo()
    expect(history.destinationTargetOf('dest')?.openRowset).toBe('First')
    history.pushLogical(model(destination('Second')), {
      component: destination('Second'), tableName: ' Third ', sqlCommand: ''
    })
    expect(history.destinationTargetOf('dest')?.openRowset).toBe('Third')
    save(history)
    expect(history.destinationTargetOf('T\\dest')?.openRowset).toBe('Third')
    history.undo()
    expect(history.destinationTargetOf('T\\dest')?.openRowset).toBe('First')
    history.redo()
    expect(history.destinationTargetOf('T\\dest')?.openRowset).toBe('Third')
  })

  it('is followed through a new name, a save, its undo and a new name of the task', () => {
    const history = new DataFlowHistory(model(component('T\\A', 'A'))), opened = history.identityOf('T\\A')
    history.pushLogical(model(component('T\\A', 'B')))
    save(history)
    expect(found(history, opened)).toEqual(['T\\B', 'B'])
    expect(history.identityOf('T\\B')).toBe(opened)
    history.undo()
    // The package has it under the new name now, so what Undo brings back is still that one.
    expect(found(history, opened)).toEqual(['T\\B', 'A'])
    history.redo()
    history.rekeyTaskRefIdInPlace('T', 'U')
    expect(found(history, opened)).toEqual(['U\\B', 'B'])
    expect(history.packageId(opened)).toBe('U\\B')
  })

  it('is not taken for a new one under its old name', () => {
    const history = new DataFlowHistory(model(component('T\\A', 'A'))), opened = history.identityOf('T\\A')
    history.pushLogical(model(component('T\\A', 'B')))
    save(history)
    history.pushLogical(model(component('T\\B', 'B'), component('T\\A', 'A')))
    expect(found(history, opened)).toEqual(['T\\B', 'B'])
    const added = history.identityOf('T\\A')
    history.undo(); history.undo()
    expect(history.componentOf(added)).toBeUndefined()
  })

  it.each([['and another one got its name', true], ['', false]])('is not found once it was deleted %s, also not in a new one with its id, until Undo brings it back', (_, renamed) => {
    const history = new DataFlowHistory(model(component('T\\A', 'A'), component('T\\B', 'B'))), opened = history.identityOf('T\\B'), other = history.identityOf('T\\A')
    history.pushLogical(model(component('T\\A', 'A')))
    if (renamed) history.pushLogical(model(component('T\\A', 'B')))
    save(history)
    expect(history.componentOf(opened)).toBeUndefined()
    const free = renamed ? 'A' : 'B'
    history.pushLogical(model(...history.current.components, component(`T\\${free}`, free)))
    expect(history.current.components).toHaveLength(2)
    expect(history.componentOf(opened)).toBeUndefined()
    expect(history.componentOf(other)).toBe(history.current.components[0])
    // Nor when the package is read again with the new one in it.
    save(history)
    expect(history.packageId(opened)).toBeUndefined()
    expect(history.packageId(other)).toBe(history.current.components[0]!.id)
    while (history.canUndo) history.undo()
    expect(history.componentOf(opened)?.name).toBe('B')
    expect(history.componentOf(other)?.name).toBe('A')
  })

  it('alone gets what is changed in every snapshot, not an earlier one with its id', () => {
    const history = new DataFlowHistory(model(component('T\\A', 'A')))
    history.pushLogical(model())
    history.pushLogical(model(component('T\\A', 'A')))
    history.updateComponentInPlace(history.identityOf('T\\A'), comp => ({ ...comp, description: 'Linked' }))
    expect(history.current.components[0]!.description).toBe('Linked')
    history.undo(); history.undo()
    expect(history.current.components[0]!.description).toBeUndefined()
  })
})
