import { describe, expect, it } from 'vitest'
import {
  applyConditionalSplitConfig,
  applyConstraintConfig,
  applyDerivedColumnConfig,
  applyFlatFileDestinationConfig,
  applyFlatFileSourceConfig,
  applyForLoopConfig,
  applyGenericExecutableState,
  applyLookupConfig,
  applyOleDbDestinationConfig,
  applyOleDbSourceConfig,
  extractGenericExecutableState,
  formatDfConnectionManagerId,
  normalizeDerivedColumnFacets,
  parseConditionalSplitConfig,
  parseConstraintConfig,
  parseDerivedColumnConfig,
  parseExecuteSqlConfig,
  parseFastLoadOptions,
  parseFlatFileDestinationConfig,
  parseFlatFileSourceConfig,
  parseForEachLoopConfig,
  parseForLoopConfig,
  parseLookupConfig,
  parseOleDbDestinationConfig,
  parseOleDbSourceConfig,
  parseXmlElement,
  serializeDataFlowComponentXml,
  serializeExecuteSqlConfig,
  serializeFastLoadOptions,
  serializeForEachLoopConfig
} from '../src/shared/ssis-studio/editor-codecs'
import {
  ssisSaveDataFlowSchema,
  type SsisDataFlowComponentDto,
  type SsisDataFlowPathDto
} from '../src/shared/ssis-studio/dataflow'
import {
  ssisSavePackageGraphSchema,
  type SsisExecutableDto,
  type SsisPrecedenceConstraintDto
} from '../src/shared/ssis-studio/graph'
import {
  resolveConstraintEditorRoute,
  resolveDataFlowEditorRoute,
  resolveExecutableEditorRoute
} from '../src/renderer/src/ssis-studio/editors/editor-router'
import {
  ControlFlowHistory,
  replaceConstraintInScope,
  replaceExecutableInScope,
  type GraphScopeState
} from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import {
  collectUpstreamColumns,
  DataFlowHistory,
  replaceDataFlowComponent,
  toComponentEdits
} from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'

function baseExecutable(overrides: Partial<SsisExecutableDto> = {}): SsisExecutableDto {
  return {
    id: '{11111111-1111-1111-1111-111111111111}',
    refId: 'Package\\Execute SQL Task',
    dtsId: '{11111111-1111-1111-1111-111111111111}',
    objectName: 'Execute SQL Task',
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

function baseComponent(overrides: Partial<SsisDataFlowComponentDto> = {}): SsisDataFlowComponentDto {
  return {
    id: 'Package\\DFT\\Comp',
    refId: 'Package\\DFT\\Comp',
    name: 'Comp',
    componentClassId: 'Microsoft.DerivedColumn',
    kind: 'DerivedColumn',
    role: 'Transform',
    displayLabel: 'Derived Column',
    inputs: [{ id: 'Package\\DFT\\Comp.Inputs[Input]', refId: 'Package\\DFT\\Comp.Inputs[Input]', name: 'Input', isErrorOut: false, columnCount: 0 }],
    outputs: [{ id: 'Package\\DFT\\Comp.Outputs[Output]', refId: 'Package\\DFT\\Comp.Outputs[Output]', name: 'Output', isErrorOut: false, columnCount: 0 }],
    columns: [],
    ...overrides
  }
}

describe('PR 3C-1 XML security & canonical codecs', () => {
  it('rejects DTD and ENTITY declarations in XML fragments', () => {
    expect(() => parseXmlElement('<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><a/>')).toThrow(/DTD|ENTITY/i)
  })

  it('round-trips Execute SQL <SQLTask:SqlTaskData> losslessly including parameters, result bindings, and unknown XML', () => {
    const incoming = [
      '<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:VendorTag="keep-wrapper">',
      '  <SQLTask:SqlTaskData xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask"',
      '    SQLTask:Connection="{AAAA-BBBB}"',
      '    SQLTask:SqlStmtSourceType="DirectInput"',
      '    SQLTask:SqlStatementSource="SELECT TOP 1 * FROM dbo.Orders WHERE Amount &gt; ? AND Note &lt;&gt; &quot;test&quot;;"',
      '    SQLTask:ResultType="ResultSetType_SingleRow"',
      '    SQLTask:TimeOut="45"',
      '    SQLTask:BypassPrepare="False"',
      '    SQLTask:CodePage="1252"',
      '    SQLTask:VendorExtra="preserve-me">',
      '    <SQLTask:ParameterBinding SQLTask:ParameterName="0" SQLTask:DtsVariableName="User::MinAmount" SQLTask:ParameterDirection="Input" SQLTask:DataType="131" SQLTask:ParameterSize="-1" />',
      '    <SQLTask:ParameterBinding SQLTask:ParameterName="1" SQLTask:DtsVariableName="User::OutTotal" SQLTask:ParameterDirection="Output" SQLTask:DataType="3" SQLTask:ParameterSize="4" />',
      '    <SQLTask:ResultBinding SQLTask:ResultName="OrderId" SQLTask:DtsVariableName="User::TopOrderId" />',
      '    <SQLTask:CustomVendorChild flag="1">retained</SQLTask:CustomVendorChild>',
      '  </SQLTask:SqlTaskData>',
      '  <CustomSibling attr="yes" />',
      '</DTS:ObjectData>'
    ].join('\n')

    const parsed = parseExecuteSqlConfig(incoming)
    expect(parsed.connection).toBe('{AAAA-BBBB}')
    expect(parsed.sqlSourceType).toBe('DirectInput')
    expect(parsed.sqlStatementSource).toBe('SELECT TOP 1 * FROM dbo.Orders WHERE Amount > ? AND Note <> "test";')
    expect(parsed.resultSet).toBe('SingleRow')
    expect(parsed.timeOut).toBe(45)
    expect(parsed.bypassPrepare).toBe(false)
    expect(parsed.parameterMappings).toHaveLength(2)
    expect(parsed.parameterMappings[0]!.direction).toBe('Input')
    expect(parsed.parameterMappings[1]!.direction).toBe('Output')
    expect(parsed.resultMappings).toHaveLength(1)
    expect(parsed.resultMappings[0]!.resultName).toBe('OrderId')

    const updated = {
      ...parsed,
      sqlStatementSource: 'EXEC dbo.usp_Load @Batch = ?;\nSELECT COUNT(*) AS Cnt FROM dbo.Orders WHERE Total > 0;',
      resultSet: 'FullResultSet' as const,
      timeOut: 90
    }
    const xml = serializeExecuteSqlConfig(updated)
    expect(xml).toContain('ResultSetType_Rowset')
    expect(xml).toContain('SQLTask:CodePage="1252"')
    expect(xml).toContain('SQLTask:VendorExtra="preserve-me"')
    expect(xml).toContain('<SQLTask:CustomVendorChild flag="1">retained</SQLTask:CustomVendorChild>')
    expect(xml).toContain('<CustomSibling attr="yes" />')
    expect(xml).toContain('DTS:VendorTag="keep-wrapper"')

    const reparsed = parseExecuteSqlConfig(xml)
    expect(reparsed.sqlStatementSource).toBe(updated.sqlStatementSource)
    expect(reparsed.resultSet).toBe('FullResultSet')
    expect(reparsed.timeOut).toBe(90)
    expect(reparsed.bypassPrepare).toBe(false)
    expect(reparsed.parameterMappings).toHaveLength(2)
    expect(reparsed.resultMappings).toHaveLength(1)
  })

  it('round-trips For Loop expressions while preserving unrelated attributes', () => {
    const attrs = {
      'DTS:InitExpression': '@Counter = 0',
      'DTS:EvalExpression': '@Counter < 5',
      'DTS:AssignExpression': '@Counter = @Counter + 1',
      'DTS:MaxErrorCount': '3'
    }
    const cfg = parseForLoopConfig(attrs)
    expect(cfg).toEqual({
      initExpression: '@Counter = 0',
      evalExpression: '@Counter < 5',
      assignExpression: '@Counter = @Counter + 1'
    })
    const next = applyForLoopConfig(attrs, {
      initExpression: '@Counter = 1',
      evalExpression: '@Counter <= 10',
      assignExpression: '@Counter = @Counter + 2'
    })
    expect(next['DTS:InitExpression']).toBe('@Counter = 1')
    expect(next['DTS:EvalExpression']).toBe('@Counter <= 10')
    expect(next['DTS:AssignExpression']).toBe('@Counter = @Counter + 2')
    expect(next['DTS:MaxErrorCount']).toBe('3')
  })

  it('round-trips ForEach Loop File & ADO enumerators and variable mappings losslessly', () => {
    const xml = serializeForEachLoopConfig({
      enumeratorKind: 'File',
      creationName: 'Microsoft.ForEachFileEnumerator',
      directory: 'C:\\Inbound\\Sales',
      fileSpec: '*.csv',
      retrieveFileName: 'NameAndExtension',
      traverseSubfolders: true,
      adoSourceVariable: '',
      adoEnumerationMode: 'RowsInFirstTable',
      fromVariableName: '',
      nodelistSourceVariable: '',
      nodelistXPath: '',
      enumeratorDtsId: '{22222222-2222-2222-2222-222222222222}',
      variableMappings: [
        { id: 'm0', variableName: 'User::CurrentFile', valueIndex: 0, dtsId: '{33333333-3333-3333-3333-333333333333}' }
      ]
    })

    const reparsed = parseForEachLoopConfig(xml)
    expect(reparsed.enumeratorKind).toBe('File')
    expect(reparsed.directory).toBe('C:\\Inbound\\Sales')
    expect(reparsed.fileSpec).toBe('*.csv')
    expect(reparsed.retrieveFileName).toBe('NameAndExtension')
    expect(reparsed.traverseSubfolders).toBe(true)
    expect(reparsed.enumeratorDtsId).toBe('{22222222-2222-2222-2222-222222222222}')
    expect(reparsed.variableMappings).toHaveLength(1)
    expect(reparsed.variableMappings[0]!.variableName).toBe('User::CurrentFile')
    expect(reparsed.variableMappings[0]!.valueIndex).toBe(0)

    const adoXml = serializeForEachLoopConfig({
      ...reparsed,
      enumeratorKind: 'ADO',
      creationName: 'Microsoft.ForEachADOEnumerator',
      adoSourceVariable: 'User::BatchRows',
      adoEnumerationMode: 'RowsInAllTables'
    })
    const reparsedAdo = parseForEachLoopConfig(adoXml)
    expect(reparsedAdo.enumeratorKind).toBe('ADO')
    expect(reparsedAdo.adoSourceVariable).toBe('User::BatchRows')
    expect(reparsedAdo.adoEnumerationMode).toBe('RowsInAllTables')
  })

  it('round-trips Precedence Constraint evalOp, value, expression, and logicalAnd', () => {
    const pc: SsisPrecedenceConstraintDto = {
      id: 'pc-1',
      refId: 'Package.PrecedenceConstraints[Constraint]',
      dtsId: '{44444444-4444-4444-4444-444444444444}',
      objectName: 'Constraint',
      fromRefId: 'Package\\A',
      toRefId: 'Package\\B',
      value: 'Success',
      evalOp: 'Constraint',
      logicalAnd: true,
      disabled: false
    }
    const cfg = parseConstraintConfig(pc)
    const updated = applyConstraintConfig(pc, {
      ...cfg,
      evalOp: 'ExpressionOrConstraint',
      value: 'Completion',
      expression: '@[User::Rows] > 0',
      logicalAnd: false
    })
    expect(updated.evalOp).toBe('ExpressionOrConstraint')
    expect(updated.value).toBe('Completion')
    expect(updated.expression).toBe('@[User::Rows] > 0')
    expect(updated.logicalAnd).toBe(false)

    // Switching back to pure Constraint clears stale expression cleanly.
    const pure = applyConstraintConfig(updated, { ...parseConstraintConfig(updated), evalOp: 'Constraint' })
    expect(pure.expression).toBeUndefined()
  })

  it('round-trips GenericPropertyGrid while preserving unknown ObjectData & custom attributes', () => {
    const exec = baseExecutable({
      kind: 'FileSystem',
      creationName: 'Microsoft.FileSystemTask',
      objectName: 'Archive Files',
      objectDataXml: '<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts"><FileSystemData Operation="MoveFile" /></DTS:ObjectData>',
      attributes: { 'DTS:MaxErrorCount': '2', 'DTS:VendorAttr': 'keep' },
      propertyExpressions: [{ name: 'Description', expression: '"Dynamic"' }]
    })
    const extracted = extractGenericExecutableState(exec)
    const updated = applyGenericExecutableState(exec, {
      ...extracted,
      description: 'Updated via grid',
      delayValidation: true,
      attributes: { ...extracted.attributes, 'DTS:TransactionOption': 'Required' },
      propertyExpressions: [...extracted.propertyExpressions, { name: 'Disable', expression: '@[User::SkipArchive]' }]
    })
    expect(updated.objectDataXml).toBe(exec.objectDataXml)
    expect(updated.attributes?.['DTS:VendorAttr']).toBe('keep')
    expect(updated.attributes?.['DTS:TransactionOption']).toBe('Required')
    expect(updated.propertyExpressions).toHaveLength(2)
  })
})

describe('PR 3C-1 Data Flow component codecs & canonical XML', () => {
  it('round-trips Derived Column (Add new + Replace existing + dispositions + data types)', () => {
    const comp = baseComponent({ kind: 'DerivedColumn', componentClassId: 'Microsoft.DerivedColumn', name: 'Calc Margin' })
    const updated = applyDerivedColumnConfig(comp, {
      name: 'Calc Margin',
      description: 'Computes margin and normalizes code',
      entries: [
        {
          id: 'e1',
          name: 'NetMargin',
          action: 'add',
          expression: '[GrossAmt] - [CostAmt]',
          dataType: 'numeric',
          precision: 18,
          scale: 2,
          errorRowDisposition: 'RedirectRow',
          truncationRowDisposition: 'FailComponent'
        },
        {
          id: 'e2',
          name: 'RegionCode',
          action: 'replace',
          replaceColumnLineageId: 'Package\\DFT\\Src.Outputs[Out].Columns[RegionCode]',
          replaceColumnName: 'RegionCode',
          expression: 'UPPER(TRIM([RegionCode]))',
          dataType: 'wstr',
          length: 10,
          errorRowDisposition: 'IgnoreFailure',
          truncationRowDisposition: 'RedirectRow'
        }
      ]
    })
    const reparsed = parseDerivedColumnConfig(updated)
    expect(reparsed.entries).toHaveLength(2)
    expect(reparsed.entries[0]!.action).toBe('add')
    expect(reparsed.entries[0]!.precision).toBe(18)
    expect(reparsed.entries[0]!.scale).toBe(2)
    expect(reparsed.entries[0]!.errorRowDisposition).toBe('RedirectRow')
    expect(reparsed.entries[1]!.action).toBe('replace')
    expect(reparsed.entries[1]!.expression).toBe('UPPER(TRIM([RegionCode]))')

    const xml = serializeDataFlowComponentXml(updated)
    expect(xml).toContain('usageType="readWrite"')
    expect(xml).toContain('errorRowDisposition="RedirectRow"')
    expect(xml).toContain('[GrossAmt] - [CostAmt]')
  })

  it('round-trips Lookup (cache mode, connection type, SQL, no-match behavior, joins, add/replace outputs)', () => {
    const comp = baseComponent({
      kind: 'Lookup',
      componentClassId: 'Microsoft.Lookup',
      name: 'Lookup Customer',
      outputs: [
        { id: 'out-match', refId: 'out-match', name: 'Lookup Match Output', isErrorOut: false, columnCount: 0 },
        { id: 'out-nomatch', refId: 'out-nomatch', name: 'Lookup No Match Output', isErrorOut: false, columnCount: 0 }
      ]
    })
    const updated = applyLookupConfig(comp, {
      name: 'Lookup Customer',
      description: 'Enrich CustomerKey',
      cacheMode: 'Partial',
      connectionType: 'OLE DB',
      connectionManagerRef: 'Project.ConnectionManagers[DW_Prod]',
      queryMode: 'sql',
      sqlCommand: 'SELECT CustomerId, CustomerKey, Tier FROM dw.DimCustomer WHERE IsActive = 1',
      tableName: '',
      noMatchBehavior: 'RedirectRowsToNoMatchOutput',
      joins: [{ id: 'j1', inputColumnLineageId: 'lid-cust', inputColumnName: 'CustomerId', lookupColumnName: 'CustomerId' }],
      outputs: [
        { id: 'o1', lookupColumnName: 'CustomerKey', mode: 'add', outputAlias: 'CustomerKey', dataType: 'i4' },
        { id: 'o2', lookupColumnName: 'Tier', mode: 'replace', outputAlias: 'RegionTier', replaceColumnLineageId: 'lid-tier', dataType: 'wstr', length: 30 }
      ]
    })

    const reparsed = parseLookupConfig(updated)
    expect(reparsed.cacheMode).toBe('Partial')
    expect(reparsed.connectionType).toBe('OLE DB')
    expect(reparsed.noMatchBehavior).toBe('RedirectRowsToNoMatchOutput')
    expect(reparsed.joins).toHaveLength(1)
    expect(reparsed.joins[0]!.lookupColumnName).toBe('CustomerId')
    expect(reparsed.outputs).toHaveLength(2)

    const xml = serializeDataFlowComponentXml(updated)
    expect(xml).toContain('name="CacheType"')
    expect(xml).toContain('name="NoMatchBehavior"')
    expect(xml).toContain('JoinToReferenceColumn')
    expect(xml).toContain('CopyFromReferenceColumn')
  })

  it('round-trips Conditional Split ordered branches, default output, and preserves error output', () => {
    const comp = baseComponent({
      kind: 'ConditionalSplit',
      componentClassId: 'Microsoft.ConditionalSplit',
      name: 'Route Orders',
      outputDetails: [
        { id: 'err-out', refId: 'err-out', name: 'Conditional Split Error Output', isErrorOut: true, outputColumns: [], externalMetadataColumns: [] }
      ]
    })
    const updated = applyConditionalSplitConfig(comp, {
      name: 'Route Orders',
      description: '',
      branches: [
        { id: 'b1', outputName: 'HighValue', condition: '[Amount] >= 10000' },
        { id: 'b2', outputName: 'International', condition: '[Country] != "US"' }
      ],
      defaultOutputName: 'StandardOrders'
    })

    const reparsed = parseConditionalSplitConfig(updated)
    expect(reparsed.branches.map(b => b.outputName)).toEqual(['HighValue', 'International'])
    expect(reparsed.branches[0]!.condition).toBe('[Amount] >= 10000')
    expect(reparsed.defaultOutputName).toBe('StandardOrders')
    expect(updated.outputDetails?.some(o => o.isErrorOut)).toBe(true)

    const xml = serializeDataFlowComponentXml(updated)
    expect(xml).toContain('EvaluationOrder')
    expect(xml).toContain('IsDefaultOut')
    expect(xml).toContain('StandardOrders')
  })

  it('round-trips OLE DB Source and OLE DB Destination (with Fast Load options preservation)', () => {
    const src = baseComponent({ kind: 'OleDbSource', role: 'Source', componentClassId: 'Microsoft.OLEDBSource', name: 'Read Sales', inputs: [] })
    const updatedSrc = applyOleDbSourceConfig(src, {
      name: 'Read Sales',
      description: '',
      connectionManagerRef: 'Project.ConnectionManagers[Stage_SQL]',
      accessMode: 'SqlCommand',
      openRowset: '',
      openRowsetVariable: '',
      sqlCommand: 'SELECT OrderId, Amount FROM stg.Sales',
      sqlCommandVariable: '',
      commandTimeout: 60,
      outputColumns: [{ name: 'OrderId', dataType: 'i4', lineageId: 'lid-1' }]
    })
    const parsedSrc = parseOleDbSourceConfig(updatedSrc)
    expect(parsedSrc.accessMode).toBe('SqlCommand')
    expect(parsedSrc.sqlCommand).toContain('SELECT OrderId')
    expect(parsedSrc.commandTimeout).toBe(60)

    const flParsed = parseFastLoadOptions('TABLOCK,CHECK_CONSTRAINTS,ROWS_PER_BATCH = 50000,ORDER(OrderId)')
    expect(flParsed).toEqual({
      tableLock: true,
      checkConstraints: true,
      rowsPerBatch: '50000',
      extraTokens: ['ORDER(OrderId)']
    })
    expect(serializeFastLoadOptions(flParsed)).toBe('TABLOCK,CHECK_CONSTRAINTS,ROWS_PER_BATCH = 50000,ORDER(OrderId)')

    const dst = baseComponent({
      kind: 'OleDbDestination',
      role: 'Destination',
      componentClassId: 'Microsoft.OLEDBDestination',
      name: 'Write FactSales',
      properties: [{ name: 'FastLoadOptions', value: 'TABLOCK,ORDER(OrderId)' }]
    })
    const updatedDst = applyOleDbDestinationConfig(dst, {
      name: 'Write FactSales',
      description: '',
      connectionManagerRef: 'Project.ConnectionManagers[DW_Prod]',
      accessMode: 'FastLoad',
      openRowset: '[dw].[FactSales]',
      commandTimeout: 120,
      fastLoadKeepIdentity: true,
      fastLoadKeepNulls: true,
      fastLoadTableLock: true,
      fastLoadCheckConstraints: false,
      fastLoadRowsPerBatch: '25000',
      fastLoadMaxInsertCommitSize: 50000,
      mappings: [{ id: 'm1', inputColumnLineageId: 'lid-1', inputColumnName: 'OrderId', externalColumnId: '', externalColumnName: 'OrderId' }],
      externalColumns: []
    })
    const parsedDst = parseOleDbDestinationConfig(updatedDst)
    expect(parsedDst.accessMode).toBe('FastLoad')
    expect(parsedDst.fastLoadKeepIdentity).toBe(true)
    expect(parsedDst.fastLoadKeepNulls).toBe(true)
    expect(parsedDst.fastLoadTableLock).toBe(true)
    expect(parsedDst.fastLoadCheckConstraints).toBe(false)
    expect(parsedDst.fastLoadRowsPerBatch).toBe('25000')
    expect(parsedDst.fastLoadMaxInsertCommitSize).toBe(50000)
    expect(parsedDst.mappings).toHaveLength(1)
    expect(updatedDst.properties?.find(p => p.name === 'FastLoadOptions')?.value).toContain('ORDER(OrderId)')
  })

  it('round-trips Flat File Source and Flat File Destination', () => {
    const ffSrc = baseComponent({ kind: 'FlatFileSource', role: 'Source', componentClassId: 'Microsoft.FlatFileSource', name: 'Read CSV', inputs: [] })
    const updatedFfSrc = applyFlatFileSourceConfig(ffSrc, {
      name: 'Read CSV',
      description: '',
      connectionManagerRef: 'Package.ConnectionManagers[InboundCsv]',
      retainNulls: true,
      fileNameColumnName: 'SourceFile',
      outputColumns: [{ name: 'CustomerId', dataType: 'str', length: 50, codePage: 1252 }]
    })
    const parsedFfSrc = parseFlatFileSourceConfig(updatedFfSrc)
    expect(parsedFfSrc.retainNulls).toBe(true)
    expect(parsedFfSrc.fileNameColumnName).toBe('SourceFile')

    const ffDst = baseComponent({ kind: 'FlatFileDestination', role: 'Destination', componentClassId: 'Microsoft.FlatFileDestination', name: 'Write Rejects' })
    const updatedFfDst = applyFlatFileDestinationConfig(ffDst, {
      name: 'Write Rejects',
      description: '',
      connectionManagerRef: 'Package.ConnectionManagers[ErrorCsv]',
      overwrite: false,
      header: 'CustomerId,ErrorCode',
      mappings: [{ id: 'm1', inputColumnLineageId: 'lid-c', inputColumnName: 'CustomerId', externalColumnId: '', externalColumnName: 'CustomerId' }],
      externalColumns: []
    })
    const parsedFfDst = parseFlatFileDestinationConfig(updatedFfDst)
    expect(parsedFfDst.overwrite).toBe(false)
    expect(parsedFfDst.header).toBe('CustomerId,ErrorCode')
    expect(parsedFfDst.mappings).toHaveLength(1)
  })
})

describe('PR 3C-1 Inspector Router & Undo/Redo graph integration', () => {
  it('routes every Control Flow executable, Precedence Constraint, and Data Flow component accurately', () => {
    expect(resolveExecutableEditorRoute(baseExecutable({ kind: 'ExecuteSql' })).editor).toBe('executeSql')
    expect(resolveExecutableEditorRoute(baseExecutable({ kind: 'ForLoop' })).editor).toBe('forLoop')
    expect(resolveExecutableEditorRoute(baseExecutable({ kind: 'ForEachLoop' })).editor).toBe('forEachLoop')
    expect(resolveExecutableEditorRoute(baseExecutable({ kind: 'DataFlow', hasDataFlow: true })).editor).toBe('dataFlowCanvas')
    expect(resolveExecutableEditorRoute(baseExecutable({ kind: 'DataFlow', hasDataFlow: true }), { forceModal: true }).editor).toBe('genericPropertyGrid')
    expect(resolveExecutableEditorRoute(baseExecutable({ kind: 'FileSystem' })).editor).toBe('genericPropertyGrid')
    expect(resolveExecutableEditorRoute(baseExecutable({ kind: 'SendMail' })).editor).toBe('genericPropertyGrid')
    expect(resolveExecutableEditorRoute(baseExecutable({ kind: 'Other' })).editor).toBe('genericPropertyGrid')

    expect(resolveConstraintEditorRoute('Constraint 1').editor).toBe('constraint')

    expect(resolveDataFlowEditorRoute(baseComponent({ kind: 'DerivedColumn' })).editor).toBe('derivedColumn')
    expect(resolveDataFlowEditorRoute(baseComponent({ kind: 'Lookup' })).editor).toBe('lookup')
    expect(resolveDataFlowEditorRoute(baseComponent({ kind: 'ConditionalSplit' })).editor).toBe('conditionalSplit')
    expect(resolveDataFlowEditorRoute(baseComponent({ kind: 'OleDbSource', role: 'Source' })).editor).toBe('oleDbSource')
    expect(resolveDataFlowEditorRoute(baseComponent({ kind: 'OleDbDestination', role: 'Destination' })).editor).toBe('oleDbDestination')
    expect(resolveDataFlowEditorRoute(baseComponent({ kind: 'FlatFileSource', role: 'Source' })).editor).toBe('flatFileSource')
    expect(resolveDataFlowEditorRoute(baseComponent({ kind: 'FlatFileDestination', role: 'Destination' })).editor).toBe('flatFileDestination')
    expect(resolveDataFlowEditorRoute(baseComponent({ kind: 'Aggregate' })).editor).toBe('genericPropertyGrid')
    expect(resolveDataFlowEditorRoute(baseComponent({ kind: 'Sort' })).editor).toBe('genericPropertyGrid')
    expect(resolveDataFlowEditorRoute(baseComponent({ kind: 'Other' })).editor).toBe('genericPropertyGrid')
  })

  it('integrates Control Flow & Data Flow edits cleanly with Undo/Redo and dirty state', () => {
    const exec = baseExecutable({ objectName: 'Truncate Staging' })
    const scope: GraphScopeState = {
      executables: [exec],
      precedenceConstraints: [],
      layout: { nodes: { [exec.refId]: { x: 40, y: 40, width: 228, height: 64 } }, annotations: [] }
    }
    const cfHist = new ControlFlowHistory({
      executables: scope.executables,
      precedenceConstraints: [],
      eventHandlers: [],
      layout: { schemaVersion: 1, packageName: 'Pkg', seededFromDesignTime: false, controlFlow: scope.layout, dataFlows: {}, eventHandlers: {} }
    })
    expect(cfHist.isLogicalDirty).toBe(false)

    const nextScope = replaceExecutableInScope(scope, {
      ...exec,
      objectName: 'Truncate Sales',
      objectDataXml: serializeExecuteSqlConfig({
        connection: '{CONN-1}',
        sqlSourceType: 'DirectInput',
        sqlStatementSource: 'TRUNCATE TABLE stg.Sales;',
        resultSet: 'None',
        timeOut: 30,
        bypassPrepare: true,
        parameterMappings: [],
        resultMappings: []
      })
    })
    cfHist.pushLogical({
      ...cfHist.current,
      executables: nextScope.executables,
      precedenceConstraints: nextScope.precedenceConstraints,
      layout: { ...cfHist.current.layout, controlFlow: nextScope.layout }
    })
    expect(cfHist.isLogicalDirty).toBe(true)
    expect(cfHist.current.executables[0]!.objectName).toBe('Truncate Sales')
    expect(cfHist.current.executables[0]!.refId).toBe('Package\\Truncate Sales')

    const undone = cfHist.undo()
    expect(undone?.executables[0]!.objectName).toBe('Truncate Staging')
    expect(cfHist.isLogicalDirty).toBe(false)

    const pc: SsisPrecedenceConstraintDto = {
      id: 'pc-1', refId: 'Package.PrecedenceConstraints[C1]', dtsId: '{55555555-5555-5555-5555-555555555555}',
      objectName: 'C1', fromRefId: 'Package\\A', toRefId: 'Package\\B', value: 'Success', evalOp: 'Constraint', logicalAnd: true, disabled: false
    }
    const pcUpdated = replaceConstraintInScope({ ...scope, precedenceConstraints: [pc] }, { ...pc, value: 'Failure', logicalAnd: false })
    expect(pcUpdated.precedenceConstraints[0]!.value).toBe('Failure')

    // Data Flow undo/redo + upstream column collection + toComponentEdits forwarding
    const src = baseComponent({
      id: 'c-src', refId: 'Package\\DFT\\Src', name: 'Src', kind: 'OleDbSource', role: 'Source', componentClassId: 'Microsoft.OLEDBSource',
      columns: [{
        lineageId: 'lid-1', name: 'Amount', dataType: 'numeric', precision: 18, scale: 2, formattedType: 'numeric(18,2)',
        componentId: 'c-src', componentName: 'Src', originComponentId: 'c-src', originComponentName: 'Src',
        isErrorColumn: false, isRenamed: false, hasBrokenLineage: false
      }]
    })
    const dc = baseComponent({ id: 'c-dc', refId: 'Package\\DFT\\DC', name: 'DC' })
    const paths: SsisDataFlowPathDto[] = [{
      id: 'p1', refId: 'p1', name: 'Src -> DC', startId: 's-out', endId: 'dc-in',
      sourceComponentId: 'c-src', sourceOutputId: 's-out', sourceOutputName: 'Out',
      targetComponentId: 'c-dc', targetInputId: 'dc-in', targetInputName: 'In',
      isErrorOutput: false, carriedLineageIds: ['lid-1']
    }]
    expect(collectUpstreamColumns([src, dc], paths, 'c-dc').map(c => c.name)).toEqual(['Amount'])

    const dfHist = new DataFlowHistory({ components: [src, dc], paths, layout: { nodes: {}, annotations: [] } })
    const editedDc = applyDerivedColumnConfig(dc, {
      name: 'DC',
      description: 'Add Tax',
      entries: [{ id: 'e1', name: 'Tax', action: 'add', expression: '[Amount] * 0.08', dataType: 'numeric', precision: 18, scale: 2, errorRowDisposition: 'FailComponent', truncationRowDisposition: 'FailComponent' }]
    })
    dfHist.pushLogical(replaceDataFlowComponent(dfHist.current, editedDc))
    expect(dfHist.isLogicalDirty).toBe(true)
    const edits = toComponentEdits(dfHist.current.components)
    expect(edits[1]!.outputDetails?.[0]?.outputColumns[0]?.name).toBe('Tax')
    dfHist.undo()
    expect(dfHist.isLogicalDirty).toBe(false)
  })

  it('validates extended Control Flow and Data Flow zod schemas with bounds', () => {
    const pkgValid = ssisSavePackageGraphSchema.safeParse({
      packageId: '11111111-1111-4111-8111-111111111111',
      executables: [baseExecutable({
        objectDataXml: '<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts" />',
        attributes: { 'DTS:MaxErrorCount': '1' },
        forEachXml: '<DTS:ForEachConfig xmlns:DTS="www.microsoft.com/SqlServer/Dts" />'
      })],
      precedenceConstraints: [],
      eventHandlers: []
    })
    expect(pkgValid.success).toBe(true)

    const dfValid = ssisSaveDataFlowSchema.safeParse({
      packageId: '11111111-1111-4111-8111-111111111111',
      taskId: 'Package\\DFT',
      components: [{
        id: 'c1',
        name: 'Lookup',
        componentClassId: 'Microsoft.Lookup',
        properties: [{ name: 'CacheType', value: '0', dataType: 'System.Int32' }],
        connections: [{ name: 'OleDbConnection', connectionManagerRefId: 'Project.ConnectionManagers[DW]' }],
        inputDetails: [{
          id: 'in1', name: 'Lookup Input',
          inputColumns: [{ name: 'Id', lineageId: 'lid-1', properties: [{ name: 'JoinToReferenceColumn', value: 'Id' }] }],
          externalMetadataColumns: []
        }],
        outputDetails: [{
          id: 'out1', name: 'Lookup Match Output', isErrorOut: false,
          outputColumns: [{ name: 'Key', lineageId: 'lid-2', dataType: 'i4', properties: [{ name: 'CopyFromReferenceColumn', value: 'Key' }] }],
          externalMetadataColumns: []
        }]
      }],
      paths: []
    })
    expect(dfValid.success).toBe(true)
  })

  it('parses and emits real SSDT attribute-keyed Foreach File <FEFEProperty> XML with Recurse=-1', () => {
    const ssdtForEachXml = [
      '<DTS:ForEachConfig xmlns:DTS="www.microsoft.com/SqlServer/Dts">',
      '  <DTS:ForEachEnumerator DTS:CreationName="Microsoft.ForEachFileEnumerator" DTS:DTSID="{FE-SSDT-1}" DTS:ObjectName="{FE-SSDT-1}">',
      '    <DTS:ObjectData>',
      '      <ForEachFileEnumeratorProperties>',
      '        <FEFEProperty Folder="C:\\ETL\\DropZone" />',
      '        <FEFEProperty FileSpec="orders_*.csv" />',
      '        <FEFEProperty FileNameRetrievalFormat="2" />',
      '        <FEFEProperty Recurse="-1" />',
      '      </ForEachFileEnumeratorProperties>',
      '    </DTS:ObjectData>',
      '  </DTS:ForEachEnumerator>',
      '  <DTS:ForEachVariableMappings>',
      '    <DTS:ForEachVariableMapping DTS:VariableName="User::DropFile" DTS:ValueIndex="0" />',
      '  </DTS:ForEachVariableMappings>',
      '</DTS:ForEachConfig>'
    ].join('')

    const parsed = parseForEachLoopConfig(ssdtForEachXml)
    expect(parsed.enumeratorKind).toBe('File')
    expect(parsed.directory).toBe('C:\\ETL\\DropZone')
    expect(parsed.fileSpec).toBe('orders_*.csv')
    expect(parsed.retrieveFileName).toBe('NameOnly')
    expect(parsed.traverseSubfolders).toBe(true)
    expect(parsed.variableMappings[0]!.variableName).toBe('User::DropFile')

    const serialized = serializeForEachLoopConfig(parsed)
    expect(serialized).toContain('Folder="C:\\ETL\\DropZone"')
    expect(serialized).toContain('FileSpec="orders_*.csv"')
    expect(serialized).toContain('FileNameRetrievalFormat="2"')
    expect(serialized).toContain('Recurse="-1"')
    expect(serialized).not.toContain('Name="Folder"')
    const reparsed = parseForEachLoopConfig(serialized)
    expect(reparsed.directory).toBe('C:\\ETL\\DropZone')
    expect(reparsed.traverseSubfolders).toBe(true)
    expect(reparsed.retrieveFileName).toBe('NameOnly')
  })

  it('clears inapplicable Derived Column facets across wstr(50) -> i4 -> numeric(18,2) -> str transitions', () => {
    expect(normalizeDerivedColumnFacets('i4', { length: 50, precision: 18, scale: 2, codePage: 1252 })).toEqual({})
    expect(normalizeDerivedColumnFacets('str', { length: 50, precision: 18, scale: 2 }, true)).toEqual({ length: 50, codePage: 1252 })
    expect(normalizeDerivedColumnFacets('numeric', { length: 50, codePage: 1252 }, true)).toEqual({ precision: 18, scale: 0 })
    expect(normalizeDerivedColumnFacets('decimal', { length: 50, precision: 18, scale: 4 }, true)).toEqual({ scale: 4 })
    expect(normalizeDerivedColumnFacets('dbTimeStampOffset', { length: 50, precision: 18, scale: 7 }, true)).toEqual({ scale: 7 })

    const base = baseComponent({ id: 'dc-facets', refId: 'Package\\DFT\\DC', name: 'DC', kind: 'DerivedColumn' })
    const step1 = applyDerivedColumnConfig(base, {
      name: 'DC',
      description: '',
      entries: [{
        id: 'e1', name: 'Val', action: 'add', expression: '"abc"',
        dataType: 'wstr', length: 50, errorRowDisposition: 'FailComponent', truncationRowDisposition: 'FailComponent'
      }]
    })
    expect(step1.outputDetails?.[0]?.outputColumns[0]?.length).toBe(50)

    const step2 = applyDerivedColumnConfig(step1, {
      name: 'DC',
      description: '',
      entries: [{
        id: 'e1', name: 'Val', action: 'add', expression: '42',
        dataType: 'i4', length: 50, errorRowDisposition: 'FailComponent', truncationRowDisposition: 'FailComponent'
      }]
    })
    const col2 = step2.outputDetails?.[0]?.outputColumns[0]!
    expect(col2.dataType).toBe('i4')
    expect(col2.length).toBeUndefined()
    expect(col2.precision).toBeUndefined()
    expect(col2.scale).toBeUndefined()
    expect(col2.codePage).toBeUndefined()

    const step3 = applyDerivedColumnConfig(step2, {
      name: 'DC',
      description: '',
      entries: [{
        id: 'e1', name: 'Val', action: 'add', expression: '42.50',
        dataType: 'numeric', length: 50, precision: 18, scale: 2, codePage: 1252,
        errorRowDisposition: 'FailComponent', truncationRowDisposition: 'FailComponent'
      }]
    })
    const col3 = step3.outputDetails?.[0]?.outputColumns[0]!
    expect(col3.dataType).toBe('numeric')
    expect(col3.precision).toBe(18)
    expect(col3.scale).toBe(2)
    expect(col3.length).toBeUndefined()
    expect(col3.codePage).toBeUndefined()
  })

  it('preserves Lookup output lineageId/refId, connectionManagerId GUIDs, ConditionalSplit defaultOutputRefId, and unique DataFlow names', () => {
    const lkpComp = baseComponent({
      id: 'lkp-1',
      refId: 'Package\\DFT\\Lookup Cust',
      name: 'Lookup Cust',
      kind: 'Lookup',
      componentClassId: 'Microsoft.Lookup',
      connections: [{
        name: 'OleDbConnection',
        connectionManagerRefId: 'Project.ConnectionManagers[DW_Prod]',
        connectionManagerId: '{C2222222-2222-2222-2222-222222222222}:external'
      }],
      outputDetails: [{
        id: 'lkp-out',
        refId: 'Package\\DFT\\Lookup Cust.Outputs[Lookup Match Output]',
        name: 'Lookup Match Output',
        isErrorOut: false,
        outputColumns: [{
          id: 'orig-col-id',
          refId: 'Package\\DFT\\Lookup Cust.Outputs[Lookup Match Output].Columns[CustomerSK]',
          name: 'CustomerSK',
          lineageId: '4201',
          dataType: 'i4',
          properties: [{ name: 'CopyFromReferenceColumn', value: 'CustomerSK' }]
        }],
        externalMetadataColumns: []
      }]
    })
    const lkpParsed = parseLookupConfig(lkpComp)
    expect(lkpParsed.outputs[0]!.lineageId).toBe('4201')
    expect(lkpParsed.connectionManagerId).toBe('{C2222222-2222-2222-2222-222222222222}:external')
    const lkpApplied = applyLookupConfig(lkpComp, lkpParsed)
    expect(lkpApplied.outputDetails?.[0]?.outputColumns[0]?.lineageId).toBe('4201')
    expect(lkpApplied.outputDetails?.[0]?.outputColumns[0]?.id).toBe('orig-col-id')
    expect(lkpApplied.connections?.[0]?.connectionManagerId).toBe('{C2222222-2222-2222-2222-222222222222}:external')

    expect(formatDfConnectionManagerId({ dtsId: '{AAA}', scope: 'project', name: 'DW' })).toBe('{AAA}:external')
    expect(formatDfConnectionManagerId({ dtsId: '{BBB}', scope: 'package', name: 'Local' })).toBe('{BBB}')

    const csComp = baseComponent({
      id: 'cs-1',
      refId: 'Package\\DFT\\Split',
      name: 'Split',
      kind: 'ConditionalSplit',
      componentClassId: 'Microsoft.ConditionalSplit',
      outputDetails: [{
        id: 'cs-def-id',
        refId: 'Package\\DFT\\Split.Outputs[Original Default Ref]',
        name: 'Default Rows',
        isErrorOut: false,
        properties: [{ name: 'IsDefaultOut', value: 'true' }],
        outputColumns: [],
        externalMetadataColumns: []
      }]
    })
    const csParsed = parseConditionalSplitConfig(csComp)
    expect(csParsed.defaultOutputRefId).toBe('Package\\DFT\\Split.Outputs[Original Default Ref]')
    const csApplied = applyConditionalSplitConfig(csComp, { ...csParsed, defaultOutputName: 'Renamed Default' })
    const defOut = csApplied.outputDetails?.find(o => o.id === 'cs-def-id')
    expect(defOut?.name).toBe('Renamed Default')
    expect(defOut?.refId).toBe('Package\\DFT\\Split.Outputs[Original Default Ref]')

    const a = baseComponent({ id: 'c1', refId: 'r1', name: 'Source A' })
    const b = baseComponent({ id: 'c2', refId: 'r2', name: 'Transform B' })
    const dfState = { components: [a, b], paths: [], layout: { nodes: {}, annotations: [] } }
    const collided = replaceDataFlowComponent(dfState, { ...b, name: 'source a', description: 'Updated desc' })
    expect(collided.components[1]!.name).toBe('Transform B')
    expect(collided.components[1]!.description).toBe('Updated desc')
  })
})
