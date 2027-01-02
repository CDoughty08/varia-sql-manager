import { readFileSync } from 'node:fs'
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
  parseExecuteSqlConfigResult,
  parseFastLoadOptions,
  parseFlatFileDestinationConfig,
  parseFlatFileSourceConfig,
  parseForEachLoopConfig,
  parseForEachLoopConfigResult,
  parseForLoopConfig,
  parseLookupConfig,
  parseOleDbDestinationConfig,
  parseOleDbSourceConfig,
  parseXmlElement,
  serializeDataFlowComponentXml,
  serializeExecuteSqlConfig,
  serializeFastLoadOptions,
  serializeForEachLoopConfig,
  serializeXmlElement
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

  it('repairs misplaced Lookup input dispositions and round-trips the native output through the save schema', () => {
    const comp = baseComponent({
      kind: 'Lookup', componentClassId: 'Microsoft.Lookup',
      inputDetails: [{ id: 'in', name: 'Lookup Input', errorRowDisposition: 'RedirectRow', inputColumns: [], externalMetadataColumns: [] }],
      outputDetails: [{ id: 'out', name: 'Lookup Match Output', isErrorOut: false, outputColumns: [], externalMetadataColumns: [] }]
    })
    const repaired = applyLookupConfig(comp, parseLookupConfig(comp))
    expect(repaired.inputDetails?.[0]?.errorRowDisposition).toBeUndefined()
    expect(repaired.outputDetails?.[0]?.errorRowDisposition).toBe('RedirectRow')
    const xml = serializeDataFlowComponentXml(repaired)
    expect(xml).not.toMatch(/<input\s[^>]*errorRowDisposition/)
    expect(xml).toMatch(/<output\s[^>]*errorRowDisposition="RedirectRow"/)
    const saved = ssisSaveDataFlowSchema.parse({
      packageId: '11111111-1111-4111-8111-111111111111', taskId: 'Load', components: toComponentEdits([repaired]), paths: []
    })
    expect(saved.components[0]?.outputDetails?.[0]?.errorRowDisposition).toBe('RedirectRow')
    const native = { ...comp, outputDetails: [{ ...comp.outputDetails![0]!, errorRowDisposition: 'IgnoreFailure' }] }
    expect(parseLookupConfig(native).noMatchBehavior).toBe('IgnoreFailure')
    const miss = applyLookupConfig(native, { ...parseLookupConfig(native), noMatchBehavior: 'RedirectRowsToNoMatchOutput' })
    expect(parseLookupConfig(miss).noMatchBehavior).toBe('RedirectRowsToNoMatchOutput')
    expect(miss.outputDetails?.[0]?.errorRowDisposition).toBeUndefined()
    expect(miss.inputDetails?.[0]?.errorRowDisposition).toBeUndefined()
  })

  it('explicitly disables the separate No Match output when editing a Lookup with no saved behavior', () => {
    const comp = baseComponent({
      kind: 'Lookup', componentClassId: 'Microsoft.Lookup', properties: [],
      outputDetails: [
        { id: 'out', name: 'Lookup Match Output', isErrorOut: false, outputColumns: [], externalMetadataColumns: [] },
        { id: 'miss', name: 'Lookup No Match Output', isErrorOut: false, outputColumns: [], externalMetadataColumns: [] }
      ]
    })
    const original = parseLookupConfig(comp)
    expect(applyLookupConfig(comp, original)).toBe(comp)
    const edited = applyLookupConfig(comp, { ...original, noMatchBehavior: 'IgnoreFailure' })
    expect(edited.properties?.find(p => p.name === 'NoMatchBehavior')?.value).toBe('0')
    expect(edited.outputDetails?.[0]?.errorRowDisposition).toBe('IgnoreFailure')
    expect(edited.outputDetails?.[1]).toEqual(comp.outputDetails?.[1])
  })

  it('clears the unused Lookup binding when a join or replacement is removed from a shared input', () => {
    const comp = baseComponent({
      kind: 'Lookup', componentClassId: 'Microsoft.Lookup',
      inputDetails: [{
        id: 'in', name: 'Lookup Input', externalMetadataColumns: [],
        inputColumns: [{ name: 'Amount', lineageId: 'amount', dataType: 'i4', usageType: 'readWrite', properties: [
          { name: 'JoinToReferenceColumn', value: 'Key', dataType: 'System.String' },
          { name: 'CopyFromReferenceColumn', value: 'Total', dataType: 'System.String' }
        ] }]
      }]
    })
    const original = parseLookupConfig(comp)
    const onlyJoin = applyLookupConfig(comp, { ...original, outputs: [] })
    const onlyCopy = applyLookupConfig(comp, { ...original, joins: [] })
    const columns = (component: typeof comp) => component.inputDetails?.[0]?.inputColumns[0]?.properties
    expect(columns(onlyJoin)).toContainEqual({ name: 'CopyFromReferenceColumn', value: '', dataType: 'System.Null' })
    expect(columns(onlyCopy)).toContainEqual({ name: 'JoinToReferenceColumn', value: '', dataType: 'System.Null' })
    expect(parseLookupConfig(onlyJoin).joins[0]?.lookupColumnName).toBe('Key')
    expect(parseLookupConfig(onlyCopy).outputs[0]?.lookupColumnName).toBe('Total')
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

  it('reads the settings saved by SSIS 17 and writes the same enumerators back', () => {
    const fixture = readFileSync('tests/fixtures/ssis/Foreach-SSIS17.xml', 'utf8')
    const enumerators = parseXmlElement(fixture)!.children.map(node => serializeXmlElement(node))
    const configs = enumerators.map(xml => parseForEachLoopConfig(xml))
    expect(configs.filter(c => c.enumeratorKind === 'ADO').map(c => c.adoEnumerationMode))
      .toEqual(['AllTables', 'RowsInAllTables', 'RowsInFirstTable'])
    expect(configs.filter(c => c.enumeratorKind === 'File').map(c => c.retrieveFileName))
      .toEqual(['FullyQualified', 'NameAndExtension', 'NameOnly'])
    expect(configs.filter(c => c.enumeratorKind === 'Nodelist').map(c => [c.nodelistSourceVariable, c.nodelistXPath]))
      .toEqual([['InputXmlFile', '//Order'], ['User::XmlDoc', '//Order'], ['<Orders><Order/></Orders>', '//Order']])
    const saved = configs.map(config => parseXmlElement(serializeForEachLoopConfig(config))!.children[0]!)
    expect(saved.map(node => serializeXmlElement(node))).toEqual(enumerators)
  })

  it.each([
    ['EnumerateAllTables', 'AllTables', 'EnumerateTables'],
    ['EnumerateRowsInAllTables', 'RowsInAllTables', 'EnumerateAllRows']
  ])('upgrades legacy Foreach ADO %s without reverting to the first table', (legacy, mode, native) => {
    const xml = '<DTS:ForEachEnumerator DTS:CreationName="Microsoft.ForEachADOEnumerator"><DTS:ObjectData>'
      + '<FEEADO VarName="User::Rows" EnumType="' + legacy + '" /></DTS:ObjectData></DTS:ForEachEnumerator>'
    const parsed = parseForEachLoopConfig(xml)
    expect(parsed.adoEnumerationMode).toBe(mode)
    expect(serializeForEachLoopConfig(parsed)).toContain('EnumType="' + native + '"')
  })

  it('does not invent ObjectData or strip expression attributes for a custom enumerator', () => {
    const before = parseForEachLoopConfig('<DTS:ForEachEnumerator DTS:CreationName="Vendor.Custom"><Extension />'
      + '<DTS:PropertyExpression DTS:Name="Folder" Custom="keep">@[User::Folder]</DTS:PropertyExpression></DTS:ForEachEnumerator>')
    const saved = serializeForEachLoopConfig({ ...before, variableMappings: [{ id: 'map', valueIndex: 0, variableName: 'User::Item' }] })
    expect(saved).not.toContain('DTS:ObjectData')
    expect(saved).toContain('Custom="keep"')
    expect(saved).toContain('<Extension')
    expect(saved.indexOf('<Extension')).toBeLessThan(saved.indexOf('<DTS:PropertyExpression'))
  })

  it.each(['Microsoft.ForEachBlobFsFileEnumerator', 'Custom.ForEachFileEnumerator', 'Vendor.NodeList', 'Microsoft.ForEachADOSchemaRowsetEnumerator'])('keeps %s intact when adding a Foreach variable mapping', creationName => {
    const xml = '<DTS:ForEachEnumerator DTS:CreationName="' + creationName + '" DTS:DTSID="{ENUM}">'
      + '<DTS:ObjectData mode="original"><Gen2 Path="folder"><Config>keep</Config></Gen2></DTS:ObjectData></DTS:ForEachEnumerator>'
    const before = parseForEachLoopConfig(xml)
    expect(before.enumeratorKind).toBe('Custom')
    const saved = serializeForEachLoopConfig({ ...before, variableMappings: [{ id: 'mapping', valueIndex: 0, variableName: 'User::Item' }] })
    expect(saved).not.toContain('ForEachFileEnumeratorProperties')
    expect(saved).toContain('mode="original"')
    expect(saved).toContain('<Gen2 Path="folder">')
    expect(saved).toContain('<Config>keep</Config>')
    expect(parseForEachLoopConfig(saved)).toMatchObject({
      creationName, enumeratorKind: 'Custom', enumeratorDtsId: '{ENUM}',
      variableMappings: [{ variableName: 'User::Item', valueIndex: 0 }]
    })
  })

  it.each([
    ['User::XmlDoc', 'Variable'],
    ['&lt;Orders/&gt;', 'DirectInput']
  ])('upgrades legacy Foreach Nodelist source %s to the SSIS source document', (source, sourceType) => {
    const xml = '<DTS:ForEachEnumerator DTS:CreationName="Microsoft.ForEachNodeListEnumerator"><DTS:ObjectData>'
      + '<FEENodeList OuterXPathString="//Order" SourceData="' + source + '" /></DTS:ObjectData></DTS:ForEachEnumerator>'
    const saved = serializeForEachLoopConfig(parseForEachLoopConfig(xml))
    expect(saved).toContain('<FEENODELIST ')
    expect(saved).toContain('SourceType="' + sourceType + '"')
    expect(saved).toContain('SourceDocument="' + source + '"')
    expect(saved).toContain('OuterXPathString="//Order"')
    expect(saved).not.toMatch(/FEENodeList|SourceData=/)
  })

  it('repairs an older Varia edit that left a legacy Nodelist beside the native original', () => {
    const xml = '<DTS:ForEachEnumerator DTS:CreationName="Microsoft.ForEachNodeListEnumerator"><DTS:ObjectData>'
      + '<FEENodeList OuterXPathString="//Line" SourceData="" />'
      + '<FEENODELIST SourceDocument="InputXmlFile" SourceType="FileConnection" OuterXPathSourceType="Variable" OuterXPathString="User::Path" InnerXPathString="Id" />'
      + '</DTS:ObjectData></DTS:ForEachEnumerator>'
    const config = parseForEachLoopConfig(xml)
    const saved = serializeForEachLoopConfig(config)
    expect(saved.match(/<FEENODELIST /g)).toHaveLength(1)
    expect(saved).toContain('SourceType="FileConnection"')
    expect(saved).toContain('SourceDocument="InputXmlFile"')
    expect(saved).toContain('OuterXPathString="//Line"')
    expect(saved).toContain('OuterXPathSourceType="DirectInput"')
    expect(saved).toContain('InnerXPathString="Id"')
    const edited = parseForEachLoopConfig(saved)
    expect(serializeForEachLoopConfig({ ...edited, nodelistSourceVariable: 'User::Doc' })).toContain('SourceType="Variable"')
    expect(serializeForEachLoopConfig({ ...edited, nodelistSourceVariable: '<Orders/>' })).toContain('SourceType="DirectInput"')
  })

  it('infers a legacy XPath variable and updates the mode when it is replaced by a relative path', () => {
    const xml = '<DTS:ForEachEnumerator DTS:CreationName="Microsoft.ForEachNodeListEnumerator"><DTS:ObjectData>'
      + '<FEENodeList SourceData="User::Doc" OuterXPathString="User::Path" /></DTS:ObjectData></DTS:ForEachEnumerator>'
    const saved = serializeForEachLoopConfig(parseForEachLoopConfig(xml))
    expect(saved).toContain('OuterXPathSourceType="Variable"')
    const updated = serializeForEachLoopConfig({ ...parseForEachLoopConfig(saved), nodelistXPath: 'Orders/Order' })
    expect(updated).toContain('OuterXPathSourceType="DirectInput"')
  })

  it('upgrades the legacy Foreach File retrieval attribute without changing Recurse or mappings', () => {
    const legacyForEachXml = [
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

    const parsed = parseForEachLoopConfig(legacyForEachXml)
    expect(parsed.enumeratorKind).toBe('File')
    expect(parsed.directory).toBe('C:\\ETL\\DropZone')
    expect(parsed.fileSpec).toBe('orders_*.csv')
    expect(parsed.retrieveFileName).toBe('NameOnly')
    expect(parsed.traverseSubfolders).toBe(true)
    expect(parsed.variableMappings[0]!.variableName).toBe('User::DropFile')

    const serialized = serializeForEachLoopConfig(parsed)
    expect(serialized).toContain('Folder="C:\\ETL\\DropZone"')
    expect(serialized).toContain('FileSpec="orders_*.csv"')
    expect(serialized).toContain('FileNameRetrievalType="2"')
    expect(serialized).not.toContain('FileNameRetrievalFormat')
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
    expect(formatDfConnectionManagerId({ dtsId: '{BBB}', scope: 'package', name: 'Local' })).toBe('Package.ConnectionManagers[Local]')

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

  it('P0-08 & P2-27: allows DOCTYPE/ENTITY inside attribute values/CDATA/comments, rejects real DTDs, and preserves XML comments & mixed content', () => {
    const sqlWithDoctype = '<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts"><SQLTask:SqlTaskData xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask" SQLTask:SqlStatementSource="SELECT \'&lt;!DOCTYPE html&gt;\'" /></DTS:ObjectData>'
    const parsedSql = parseExecuteSqlConfigResult(sqlWithDoctype)
    expect(parsedSql.ok).toBe(true)
    expect(parsedSql.config.sqlStatementSource).toBe("SELECT '<!DOCTYPE html>'")

    const sqlWithRawDoctypeInAttr = '<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts"><SQLTask:SqlTaskData xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask" SQLTask:SqlStatementSource="SELECT \'<!DOCTYPE html>\'" /></DTS:ObjectData>'
    expect(parseExecuteSqlConfigResult(sqlWithRawDoctypeInAttr).ok).toBe(true)

    const cdataXml = '<Root><![CDATA[<!DOCTYPE foo><!ENTITY bar>]]></Root>'
    expect(parseXmlElement(cdataXml)?.text).toBe('<!DOCTYPE foo><!ENTITY bar>')

    expect(() => parseXmlElement('<?xml version="1.0"?><!DOCTYPE foo><Root />')).toThrow(/DTD|ENTITY/i)
    expect(() => parseXmlElement('<Root><!ENTITY xxe "bad"></Root>')).toThrow(/DTD|ENTITY/i)

    const commented = parseXmlElement('<Root><!-- keep comment --><Child k="1" /></Root>')!
    expect(serializeXmlElement(commented)).toContain('<!-- keep comment -->')

    const mixed = parseXmlElement('<Note>Hello <b>world</b>!</Note>')!
    expect(serializeXmlElement(mixed)).toBe('<Note>Hello <b>world</b>!</Note>')
  })

  it('P0-08: returns discriminated parse error and preserves raw XML untouched on malformed Execute SQL & Foreach XML', () => {
    const brokenSqlXml = '<DTS:ObjectData><SQLTask:SqlTaskData SQLTask:SqlStatementSource="SELECT 1"'
    const sqlRes = parseExecuteSqlConfigResult(brokenSqlXml)
    expect(sqlRes.ok).toBe(false)
    if (!sqlRes.ok) {
      expect(sqlRes.rawXml).toBe(brokenSqlXml)
      expect(sqlRes.error.length).toBeGreaterThan(0)
    }
    expect(serializeExecuteSqlConfig(sqlRes.config)).toBe(brokenSqlXml)

    const brokenFeXml = '<DTS:ForEachConfig><DTS:ForEachEnumerator>'
    const feRes = parseForEachLoopConfigResult(brokenFeXml)
    expect(feRes.ok).toBe(false)
    if (!feRes.ok) {
      expect(feRes.rawXml).toBe(brokenFeXml)
    }
    expect(serializeForEachLoopConfig(feRes.config)).toBe(brokenFeXml)
  })

  it('P0-08: preserves <DTS:PropertyExpression> and unknown attrs/children on Foreach Enumerator, ObjectData, File, ADO, and Nodelist', () => {
    const richFileXml = [
      '<DTS:ForEachConfig xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:CustomRoot="r1">',
      '  <DTS:ForEachEnumerator DTS:CreationName="Microsoft.ForEachFileEnumerator" DTS:DTSID="{FE-1}" DTS:ObjectName="{FE-1}" DTS:ExtraEnum="e1">',
      '    <DTS:PropertyExpression DTS:Name="Directory">@[User::InboundDir]</DTS:PropertyExpression>',
      '    <DTS:PropertyExpression DTS:Name="FileSpec">@[User::FileMask]</DTS:PropertyExpression>',
      '    <DTS:ObjectData DTS:ObjExtra="o1">',
      '      <ForEachFileEnumeratorProperties CustomAttr="f1">',
      '        <FEFEProperty Folder="C:\\Drop" />',
      '        <FEFEProperty FileSpec="*.csv" />',
      '        <FEFEProperty FileNameRetrievalFormat="0" />',
      '        <FEFEProperty Recurse="0" />',
      '        <FEFEProperty CustomFileProp="keep-file-prop" />',
      '      </ForEachFileEnumeratorProperties>',
      '    </DTS:ObjectData>',
      '    <DTS:CustomEnumChild tag="c1" />',
      '  </DTS:ForEachEnumerator>',
      '</DTS:ForEachConfig>'
    ].join('\n')

    const parsedFile = parseForEachLoopConfig(richFileXml)
    expect(parsedFile.enumeratorPropertyExpressions).toEqual([
      { name: 'Directory', expression: '@[User::InboundDir]' },
      { name: 'FileSpec', expression: '@[User::FileMask]' }
    ])
    const serializedFile = serializeForEachLoopConfig(parsedFile)
    expect(serializedFile).toContain('<DTS:PropertyExpression DTS:Name="Directory">@[User::InboundDir]</DTS:PropertyExpression>')
    expect(serializedFile).toContain('<DTS:PropertyExpression DTS:Name="FileSpec">@[User::FileMask]</DTS:PropertyExpression>')
    expect(serializedFile).toContain('DTS:ExtraEnum="e1"')
    expect(serializedFile).toContain('DTS:ObjExtra="o1"')
    expect(serializedFile).toContain('CustomAttr="f1"')
    expect(serializedFile).toContain('CustomFileProp="keep-file-prop"')
    expect(serializedFile).toContain('<DTS:CustomEnumChild tag="c1" />')
    expect(serializedFile).toContain('DTS:CustomRoot="r1"')

    const richNodeListXml = [
      '<DTS:ForEachConfig xmlns:DTS="www.microsoft.com/SqlServer/Dts">',
      '  <DTS:ForEachEnumerator DTS:CreationName="Microsoft.ForEachNodeListEnumerator">',
      '    <DTS:ObjectData>',
      '      <FEENodeList EnumerationType="ElementCollection" OuterXPathString="//Order" OuterXPathStringSourceType="DirectInput" InnerElementType="NodeText" InnerXPathString="Id" SourceType="Variable" SourceData="User::XmlDoc">',
      '        <CustomNlChild />',
      '      </FEENodeList>',
      '    </DTS:ObjectData>',
      '  </DTS:ForEachEnumerator>',
      '</DTS:ForEachConfig>'
    ].join('\n')
    const parsedNl = parseForEachLoopConfig(richNodeListXml)
    const serializedNl = serializeForEachLoopConfig(parsedNl)
    expect(serializedNl).toContain('EnumerationType="ElementCollection"')
    expect(serializedNl).toContain('SourceType="Variable"')
    expect(serializedNl).toContain('InnerXPathString="Id"')
    expect(serializedNl).toContain('<CustomNlChild />')

    const richAdoXml = '<DTS:ForEachConfig xmlns:DTS="www.microsoft.com/SqlServer/Dts"><DTS:ForEachEnumerator DTS:CreationName="Microsoft.ForEachADOEnumerator"><DTS:ObjectData><FEEADO EnumType="EnumerateRowsInFirstTable" VarName="User::Rs" CustomAdoAttr="keep"><CustomAdoChild /></FEEADO></DTS:ObjectData></DTS:ForEachEnumerator></DTS:ForEachConfig>'
    const serializedAdo = serializeForEachLoopConfig(parseForEachLoopConfig(richAdoXml))
    expect(serializedAdo).toContain('CustomAdoAttr="keep"')
    expect(serializedAdo).toContain('<CustomAdoChild />')
  })

  it('P0-09: preserves OLE DB Destination AccessModes 0-4 and preserves inputColumn metadata in OLE DB & Flat File Destinations', () => {
    for (const [code, mode] of [
      ['0', 'OpenRowset'],
      ['1', 'OpenRowsetFromVariable'],
      ['2', 'SqlCommand'],
      ['3', 'FastLoad'],
      ['4', 'OpenRowsetFromVariableFastLoad']
    ] as const) {
      const dst = baseComponent({
        kind: 'OleDbDestination',
        role: 'Destination',
        componentClassId: 'Microsoft.OLEDBDestination',
        properties: [
          { name: 'AccessMode', value: code, dataType: 'System.Int32' },
          { name: 'OpenRowsetVariable', value: 'User::DestTable', dataType: 'System.String' },
          { name: 'SqlCommand', value: 'SELECT Id, Amt FROM dbo.T', dataType: 'System.String' }
        ],
        inputDetails: [{
          id: 'in-1',
          refId: 'Package\\DFT\\Dest.Inputs[OLE DB Destination Input]',
          name: 'OLE DB Destination Input',
          inputColumns: [{
            id: 'orig-in-col',
            refId: 'Package\\DFT\\Dest.Inputs[OLE DB Destination Input].Columns[Amt]',
            name: 'Amt',
            cachedName: 'Amt',
            lineageId: 'lid-amt',
            dataType: 'numeric',
            length: 0,
            precision: 18,
            scale: 4,
            codePage: 1252,
            usageType: 'readOnly',
            errorRowDisposition: 'RedirectRow',
            truncationRowDisposition: 'IgnoreFailure',
            externalMetadataColumnId: 'ext-amt',
            properties: [{ name: 'CustomColProp', value: 'keep-me' }]
          }],
          externalMetadataColumns: [{ id: 'ext-amt', refId: 'ext-amt', name: 'Amt', dataType: 'numeric', precision: 18, scale: 4 }]
        }]
      })
      const parsed = parseOleDbDestinationConfig(dst)
      expect(parsed.accessMode).toBe(mode)
      expect(parsed.openRowsetVariable).toBe('User::DestTable')
      expect(parsed.sqlCommand).toBe('SELECT Id, Amt FROM dbo.T')

      const applied = applyOleDbDestinationConfig(dst, parsed)
      expect(applied.properties?.find(p => p.name === 'AccessMode')?.value).toBe(code)
      const col = applied.inputDetails?.[0]?.inputColumns[0]!
      expect(col.id).toBe('orig-in-col')
      expect(col.dataType).toBe('numeric')
      expect(col.precision).toBe(18)
      expect(col.scale).toBe(4)
      expect(col.codePage).toBe(1252)
      expect(col.usageType).toBe('readOnly')
      expect(col.errorRowDisposition).toBe('RedirectRow')
      expect(col.truncationRowDisposition).toBe('IgnoreFailure')
      expect(col.properties).toEqual([{ name: 'CustomColProp', value: 'keep-me' }])
    }

    const ffDst = baseComponent({
      kind: 'FlatFileDestination',
      role: 'Destination',
      componentClassId: 'Microsoft.FlatFileDestination',
      inputDetails: [{
        id: 'ff-in',
        refId: 'Package\\DFT\\FF.Inputs[Flat File Destination Input]',
        name: 'Flat File Destination Input',
        inputColumns: [{
          id: 'ff-col-1',
          refId: 'ff-col-ref',
          name: 'Code',
          cachedName: 'Code',
          lineageId: 'lid-code',
          dataType: 'str',
          length: 20,
          codePage: 1252,
          usageType: 'readOnly',
          errorRowDisposition: 'IgnoreFailure',
          truncationRowDisposition: 'RedirectRow',
          externalMetadataColumnId: 'ff-ext-code',
          properties: [{ name: 'FastParse', value: 'true' }]
        }],
        externalMetadataColumns: [{ id: 'ff-ext-code', refId: 'ff-ext-code', name: 'Code' }]
      }]
    })
    const ffApplied = applyFlatFileDestinationConfig(ffDst, parseFlatFileDestinationConfig(ffDst))
    const ffCol = ffApplied.inputDetails?.[0]?.inputColumns[0]!
    expect(ffCol.dataType).toBe('str')
    expect(ffCol.length).toBe(20)
    expect(ffCol.codePage).toBe(1252)
    expect(ffCol.errorRowDisposition).toBe('IgnoreFailure')
    expect(ffCol.truncationRowDisposition).toBe('RedirectRow')
    expect(ffCol.properties).toEqual([{ name: 'FastParse', value: 'true' }])
  })

  it('P1-47: fixes Derived Column, Lookup, and Conditional Split codecs (clear stale cols, dedup inputs, preserve #{id} exprs, multi-join, dispositions, valid IDs)', () => {
    // 1. Derived Column: clear comp.columns when all added cols removed; deduplicate readOnly+readWrite; preserve #{id} expression when untouched
    const dcComp = baseComponent({
      kind: 'DerivedColumn',
      componentClassId: 'Microsoft.DerivedColumn',
      name: 'DC',
      columns: [{
        lineageId: 'dc-add-1', name: 'OldDerived', formattedType: 'wstr(50)',
        componentId: 'c', componentName: 'DC', originComponentId: 'c', originComponentName: 'DC',
        isErrorColumn: false, isRenamed: false, hasBrokenLineage: false
      }],
      inputDetails: [{
        id: 'in-1', refId: 'in-1', name: 'Input',
        inputColumns: [
          { id: 'ic-1', refId: 'ic-1', name: 'Code', cachedName: 'Code', lineageId: '101', usageType: 'readOnly' }
        ],
        externalMetadataColumns: []
      }],
      outputDetails: [{
        id: 'out-1', refId: 'out-1', name: 'Output', isErrorOut: false,
        outputColumns: [{
          id: 'oc-1', refId: 'oc-1', name: 'Calc', lineageId: '201', dataType: 'i4',
          properties: [
            { name: 'Expression', value: '#{101} + 1' },
            { name: 'FriendlyExpression', value: '[Code] + 1' },
            { name: 'VendorColProp', value: 'keep' }
          ]
        }],
        externalMetadataColumns: []
      }]
    })
    const dcParsed = parseDerivedColumnConfig(dcComp)
    const dcWithReplace = applyDerivedColumnConfig(dcComp, {
      ...dcParsed,
      entries: [
        ...dcParsed.entries,
        {
          id: 'rep-1', name: 'Code', action: 'replace',
          replaceColumnLineageId: '101', replaceColumnName: 'Code',
          expression: 'TRIM([Code])', dataType: 'wstr', length: 20,
          errorRowDisposition: 'FailComponent', truncationRowDisposition: 'FailComponent'
        }
      ]
    })
    // Deduplicated by lineageId '101' (no duplicate readOnly + readWrite)
    expect(dcWithReplace.inputDetails?.[0]?.inputColumns.filter(c => c.lineageId === '101')).toHaveLength(1)
    expect(dcWithReplace.inputDetails?.[0]?.inputColumns[0]?.usageType).toBe('readWrite')
    // Untouched FriendlyExpression preserves raw #{101} + 1 Expression and VendorColProp
    const calcProps = dcWithReplace.outputDetails?.[0]?.outputColumns[0]?.properties ?? []
    expect(calcProps.find(p => p.name === 'Expression')?.value).toBe('#{101} + 1')
    expect(calcProps.find(p => p.name === 'VendorColProp')?.value).toBe('keep')

    // Removing all added derived cols clears comp.columns instead of keeping stale entries
    const dcCleared = applyDerivedColumnConfig(dcWithReplace, { ...dcParsed, entries: [] })
    expect(dcCleared.columns).toHaveLength(0)

    // 2. Lookup: multi-join on same input, preserve column facets/dispositions, prune opposite connection
    const lkpComp = baseComponent({
      kind: 'Lookup',
      componentClassId: 'Microsoft.Lookup',
      name: 'Lookup',
      connections: [
        { name: 'OleDbConnection', connectionManagerRefId: 'Package.ConnectionManagers[OldOleDb]', connectionManagerId: '{OLD}' }
      ],
      inputDetails: [{
        id: 'lkp-in', refId: 'lkp-in', name: 'Lookup Input', errorRowDisposition: 'RedirectRow',
        inputColumns: [{
          id: 'in-k', refId: 'in-k', name: 'KeyCol', cachedName: 'KeyCol', lineageId: '301',
          dataType: 'numeric', precision: 10, scale: 2, codePage: 1252,
          errorRowDisposition: 'IgnoreFailure', truncationRowDisposition: 'RedirectRow',
          properties: [{ name: 'JoinToReferenceColumn', value: 'RefKeyA' }, { name: 'CustomInProp', value: 'keep-in' }]
        }],
        externalMetadataColumns: []
      }],
      outputDetails: [{
        id: 'lkp-out', refId: 'lkp-out', name: 'Lookup Match Output', isErrorOut: false,
        outputColumns: [{
          id: 'out-v', refId: 'out-v', name: 'Val', lineageId: '401',
          dataType: 'numeric', precision: 18, scale: 4, codePage: 1252,
          errorRowDisposition: 'RedirectRow', truncationRowDisposition: 'IgnoreFailure',
          properties: [{ name: 'CopyFromReferenceColumn', value: 'Val' }, { name: 'CustomOutProp', value: 'keep-out' }]
        }],
        externalMetadataColumns: []
      }]
    })
    const lkpParsed = parseLookupConfig(lkpComp)
    const lkpApplied = applyLookupConfig(lkpComp, {
      ...lkpParsed,
      connectionType: 'Cache',
      connectionManagerRef: 'Package.ConnectionManagers[MyCache]',
      noMatchBehavior: 'RedirectRowsToNoMatchOutput',
      joins: [
        { id: 'j1', inputColumnLineageId: '301', inputColumnName: 'KeyCol', lookupColumnName: 'RefKeyA' },
        { id: 'j2', inputColumnLineageId: '301', inputColumnName: 'KeyCol', lookupColumnName: 'RefKeyB' }
      ]
    })
    // Opposite OleDbConnection pruned when switching to Cache
    expect(lkpApplied.connections?.some(c => c.name === 'OleDbConnection')).toBe(false)
    expect(lkpApplied.connections?.some(c => c.name === 'CacheConnection')).toBe(true)
    // Multi-join preserved
    expect(lkpApplied.inputDetails?.[0]?.inputColumns).toHaveLength(2)
    expect(lkpApplied.inputDetails?.[0]?.errorRowDisposition).toBeUndefined()
    expect(lkpApplied.inputDetails?.[0]?.inputColumns[0]?.errorRowDisposition).toBe('IgnoreFailure')
    expect(lkpApplied.inputDetails?.[0]?.inputColumns[0]?.precision).toBe(10)
    expect(lkpApplied.inputDetails?.[0]?.inputColumns[0]?.properties?.some(p => p.name === 'CustomInProp')).toBe(true)
    // Output column facets & dispositions preserved
    const lkpOutCol = lkpApplied.outputDetails?.[0]?.outputColumns[0]!
    expect(lkpOutCol.precision).toBe(18)
    expect(lkpOutCol.scale).toBe(4)
    expect(lkpOutCol.codePage).toBe(1252)
    expect(lkpOutCol.errorRowDisposition).toBe('RedirectRow')
    expect(lkpOutCol.truncationRowDisposition).toBe('IgnoreFailure')
    expect(lkpOutCol.properties?.some(p => p.name === 'CustomOutProp')).toBe(true)

    // 3. Conditional Split: preserve dispositions & #{id} exprs, never persist synthetic cs-branch-* IDs
    const csComp = baseComponent({
      kind: 'ConditionalSplit',
      componentClassId: 'Microsoft.ConditionalSplit',
      refId: 'Package\\DFT\\Split',
      name: 'Split',
      outputDetails: [
        {
          id: 'orig-branch-id',
          refId: 'Package\\DFT\\Split.Outputs[Existing]',
          name: 'Existing',
          isErrorOut: false,
          properties: [
            { name: 'Expression', value: '#{101} > 0' },
            { name: 'FriendlyExpression', value: '[Amt] > 0' },
            { name: 'EvaluationOrder', value: '0' },
            { name: 'ErrorRowDisposition', value: 'RedirectRow' }
          ],
          outputColumns: [],
          externalMetadataColumns: []
        },
        {
          id: 'orig-def-id',
          refId: 'Package\\DFT\\Split.Outputs[Default]',
          name: 'Default',
          isErrorOut: false,
          properties: [{ name: 'IsDefaultOut', value: 'true' }, { name: 'CustomDefProp', value: 'yes' }],
          outputColumns: [],
          externalMetadataColumns: []
        }
      ]
    })
    const csParsed = parseConditionalSplitConfig(csComp)
    const csApplied = applyConditionalSplitConfig(csComp, {
      ...csParsed,
      branches: [
        ...csParsed.branches,
        { id: 'cs-branch-99', outputName: 'NewBranch', condition: '[Amt] < 0' }
      ]
    })
    const keptBranch = csApplied.outputDetails?.find(o => o.id === 'orig-branch-id')
    expect(keptBranch?.properties?.find(p => p.name === 'Expression')?.value).toBe('#{101} > 0')
    expect(keptBranch?.properties?.find(p => p.name === 'ErrorRowDisposition')?.value).toBe('RedirectRow')
    const newBranch = csApplied.outputDetails?.find(o => o.name === 'NewBranch')
    expect(newBranch?.id).toBe('Package\\DFT\\Split.Outputs[NewBranch]')
    expect(newBranch?.id).not.toContain('cs-branch-')
    const defOut2 = csApplied.outputDetails?.find(o => o.id === 'orig-def-id')
    expect(defOut2?.properties?.find(p => p.name === 'CustomDefProp')?.value).toBe('yes')
  })

  it('handles replace-by-name DerivedColumn dedup, Lookup multi-join reorder without duplicate IDs, and avoids spurious empty OLE DB Destination props', () => {
    // 1. DerivedColumn replace-by-name without replaceColumnLineageId preserves existing lineageId & deduplicates readOnly input column
    const dcByNameComp = baseComponent({
      kind: 'DerivedColumn',
      componentClassId: 'Microsoft.DerivedColumn',
      name: 'DerivedByName',
      inputDetails: [{
        id: 'dc-in', refId: 'dc-in', name: 'Derived Column Input',
        inputColumns: [{
          id: 'in-code', refId: 'dc-in.Columns[Code]', name: 'Code', cachedName: 'Code',
          lineageId: '505', dataType: 'wstr', length: 20, usageType: 'readOnly'
        }],
        externalMetadataColumns: []
      }],
      outputDetails: [{
        id: 'dc-out', refId: 'dc-out', name: 'Derived Column Output', isErrorOut: false,
        outputColumns: [],
        externalMetadataColumns: []
      }]
    })
    const dcByNameApplied = applyDerivedColumnConfig(dcByNameComp, {
      ...parseDerivedColumnConfig(dcByNameComp),
      entries: [{
        id: 'e1', name: 'Code', action: 'replace', replaceColumnName: 'Code',
        expression: 'UPPER([Code])', dataType: 'wstr', length: 20,
        errorRowDisposition: 'FailComponent', truncationRowDisposition: 'FailComponent'
      }]
    })
    const dcInCols = dcByNameApplied.inputDetails?.[0]?.inputColumns ?? []
    expect(dcInCols).toHaveLength(1)
    expect(dcInCols[0]?.lineageId).toBe('505')
    expect(dcInCols[0]?.usageType).toBe('readWrite')

    // 2. Lookup multi-join reordering/editing [RefKeyA, RefKeyB] -> [RefKeyB, RefKeyC] never duplicates id/refId
    const lkpReorderComp = baseComponent({
      kind: 'Lookup',
      componentClassId: 'Microsoft.Lookup',
      name: 'LookupReorder',
      inputDetails: [{
        id: 'lkp-in', refId: 'Package\\DFT\\Lookup.Inputs[Lookup Input]', name: 'Lookup Input',
        inputColumns: [
          {
            id: 'in-k-a', refId: 'Package\\DFT\\Lookup.Inputs[Lookup Input].Columns[KeyCol]',
            name: 'KeyCol', cachedName: 'KeyCol', lineageId: '301', dataType: 'i4',
            properties: [{ name: 'JoinToReferenceColumn', value: 'RefKeyA' }, { name: 'CustomA', value: 'va' }]
          },
          {
            id: 'in-k-b', refId: 'Package\\DFT\\Lookup.Inputs[Lookup Input].Columns[KeyCol_2]',
            name: 'KeyCol', cachedName: 'KeyCol', lineageId: '301', dataType: 'i4',
            properties: [{ name: 'JoinToReferenceColumn', value: 'RefKeyB' }, { name: 'CustomB', value: 'vb' }]
          }
        ],
        externalMetadataColumns: []
      }],
      outputDetails: [{
        id: 'lkp-out', refId: 'lkp-out', name: 'Lookup Match Output', isErrorOut: false,
        outputColumns: [],
        externalMetadataColumns: []
      }]
    })
    const lkpReordered = applyLookupConfig(lkpReorderComp, {
      ...parseLookupConfig(lkpReorderComp),
      joins: [
        { id: 'j1', inputColumnLineageId: '301', inputColumnName: 'KeyCol', lookupColumnName: 'RefKeyB' },
        { id: 'j2', inputColumnLineageId: '301', inputColumnName: 'KeyCol', lookupColumnName: 'RefKeyC' }
      ]
    })
    const reorderedIn = lkpReordered.inputDetails?.[0]?.inputColumns ?? []
    expect(reorderedIn).toHaveLength(2)
    expect(new Set(reorderedIn.map(c => c.id)).size).toBe(2)
    expect(new Set(reorderedIn.map(c => c.refId)).size).toBe(2)
    expect(reorderedIn[0]?.id).toBe('in-k-b')
    expect(reorderedIn[0]?.properties?.find(p => p.name === 'CustomB')?.value).toBe('vb')
    expect(reorderedIn[1]?.id).toBe('in-k-a')
    expect(reorderedIn[1]?.properties?.find(p => p.name === 'CustomA')?.value).toBe('va')

    // 3. OLE DB Destination FastLoad round-trip does not inject spurious empty OpenRowsetVariable / SqlCommand properties
    const dstFastLoad = baseComponent({
      kind: 'OleDbDestination',
      componentClassId: 'Microsoft.OLEDBDestination',
      role: 'Destination',
      properties: [
        { name: 'AccessMode', value: '3' },
        { name: 'OpenRowset', value: '[dbo].[Orders]' }
      ]
    })
    const dstRoundTripped = applyOleDbDestinationConfig(dstFastLoad, parseOleDbDestinationConfig(dstFastLoad))
    expect(dstRoundTripped.properties?.some(p => p.name === 'OpenRowsetVariable')).toBe(false)
    expect(dstRoundTripped.properties?.some(p => p.name === 'SqlCommand')).toBe(false)
  })
})
