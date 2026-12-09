import { describe, expect, it, vi } from 'vitest'
import * as editorCodecs from '../src/shared/ssis-studio/editor-codecs'
import {
  MULTI_VALUE_PLACEHOLDER,
  addCustomEventHandlerAttribute,
  addCustomExecutableAttribute,
  addCustomPackageAttribute,
  addCustomProjectProperty,
  applyConnectionExpressionChange,
  applyConnectionPropertyChange,
  applyConstraintPropertyChange,
  applyDataFlowComponentPropertyChange,
  applyDataFlowPathPropertyChange,
  applyEventHandlerExpressionChange,
  applyEventHandlerPropertyChange,
  applyExecutableExpressionChange,
  applyExecutablePropertyChange,
  applyMultiExecutablePropertyChange,
  applyPackageExpressionChange,
  applyPackagePropertyChange,
  applyProjectPropertyChange,
  buildConnectionPropertyDescriptors,
  buildConstraintPropertyDescriptors,
  buildDataFlowComponentPropertyDescriptors,
  buildDataFlowPathPropertyDescriptors,
  buildEventHandlerPropertyDescriptors,
  buildExecutablePropertyDescriptors,
  buildMultiExecutablePropertyDescriptors,
  buildPackagePropertyDescriptors,
  buildProjectPropertyDescriptors,
  canResetProperty,
  countPropertyBadges,
  filterPropertyDescriptors,
  groupAndSortPropertyDescriptors,
  hasActiveExpression,
  isPropertyModified,
  isSensitiveProjectPropertyKey,
  isSensitivePropertyKey,
  isValidXmlAttributeKey,
  removeCustomEventHandlerAttribute,
  removeCustomExecutableAttribute,
  removeCustomPackageAttribute,
  removeCustomProjectProperty,
  resetPropertyValue,
  ssisGetPackagePropertiesSchema,
  ssisGetProjectPropertiesSchema,
  ssisSavePackagePropertiesSchema,
  ssisSaveProjectPropertiesSchema,
  standardExecutableAttributes,
  validateCustomAttributeKey,
  validateCustomProjectPropertyKey,
  type SsisProjectPropertiesDto
} from '../src/shared/ssis-studio/properties'
import {
  ssisEventHandlerSchema,
  ssisPackagePropertiesSchema,
  ssisSavePackageGraphSchema,
  type SsisEventHandlerDto,
  type SsisExecutableDto,
  type SsisPackagePropertiesDto,
  type SsisPrecedenceConstraintDto
} from '../src/shared/ssis-studio/graph'
import type { SsisDataFlowComponentDto, SsisDataFlowPathDto } from '../src/shared/ssis-studio/dataflow'
import type { SsisConnectionManagerView } from '../src/shared/ssis-studio/connections'
import { SsisPackageOps } from '../src/main/ssis-studio/session/package-ops'

function makeExec(overrides: Partial<SsisExecutableDto> = {}): SsisExecutableDto {
  return {
    id: '{EXEC-1}',
    refId: 'Package\\Execute SQL Task',
    dtsId: '{EXEC-1}',
    objectName: 'Execute SQL Task',
    creationName: 'Microsoft.ExecuteSQLTask',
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

function makePackageProps(overrides: Partial<SsisPackagePropertiesDto> = {}): SsisPackagePropertiesDto {
  return {
    objectName: 'LoadSales',
    description: '',
    localeId: 1033,
    versionBuild: 1,
    versionGuid: '{VER-1}',
    creatorName: 'CORP\\dev',
    creationDate: '2026-01-01',
    dtsId: '{PKG-1}',
    protectionLevel: 'DontSaveSensitive',
    delayValidation: false,
    disableEventHandlers: false,
    maxConcurrentExecutables: -1,
    propertyExpressions: [],
    ...overrides
  }
}

function makeProjectProps(overrides: Partial<SsisProjectPropertiesDto> = {}): SsisProjectPropertiesDto {
  return {
    projectId: 'proj-1',
    projectKey: 'sales-etl',
    name: 'SalesEtl',
    projectGuid: '{PROJ-1}',
    productVersion: '16.0.5035.3',
    schemaVersion: '9.0.1.0',
    description: '',
    deploymentModel: 'Project',
    targetServerVersion: 'SQLServer2022',
    activeConfiguration: 'Development',
    configurations: [
      { name: 'Development', targetServerVersion: 'SQLServer2022', protectionLevel: 'DontSaveSensitive' },
      { name: 'Production', targetServerVersion: 'SQLServer2019', protectionLevel: 'DontSaveSensitive' }
    ],
    protectionLevel: 'DontSaveSensitive',
    requiresPassword: false,
    locked: false,
    packageCount: 2,
    connectionCount: 1,
    properties: { TeamOwner: 'DataEng' },
    ...overrides
  }
}

describe('SSIS Studio Unified Property Engine', () => {
  it('shares a single source of truth for standardExecutableAttributes with editor-codecs.ts', () => {
    expect(standardExecutableAttributes).toBe(editorCodecs.standardExecutableAttributes)
    expect(standardExecutableAttributes.map(a => a.key)).toEqual([
      'DTS:MaxErrorCount',
      'DTS:FailPackageOnFailure',
      'DTS:FailParentOnFailure',
      'DTS:ForceExecutionResult',
      'DTS:TransactionOption',
      'DTS:IsolationLevel'
    ])
  })

  it('builds and mutates Project (.dtproj) properties including custom properties and sensitive filtering', () => {
    const proj = makeProjectProps({
      properties: { TeamOwner: 'DataEng', PasswordVerifier: 'LEAK', ApiSecret: 'LEAK' }
    })
    const descriptors = buildProjectPropertyDescriptors(proj)
    expect(descriptors.find(d => d.id === 'project:name')?.readOnly).toBe(true)
    expect(descriptors.find(d => d.id === 'project:targetServerVersion')?.value).toBe('SQLServer2022')
    expect(descriptors.find(d => d.id === 'projectProp:TeamOwner')?.value).toBe('DataEng')
    expect(descriptors.some(d => d.label === 'PasswordVerifier' || d.label === 'ApiSecret')).toBe(false)

    let next = applyProjectPropertyChange(proj, 'project:description', 'Finance ETL')
    next = applyProjectPropertyChange(next, 'project:activeConfiguration', 'Production')
    expect(next.activeConfiguration).toBe('Production')
    expect(next.targetServerVersion).toBe('SQLServer2019')
    next = applyProjectPropertyChange(next, 'project:targetServerVersion', 'SQLServer2025')
    expect(next.configurations.find(c => c.name === 'Production')?.targetServerVersion).toBe('SQLServer2025')
    next = applyProjectPropertyChange(next, 'project:protectionLevel', 'EncryptSensitiveWithPassword')
    expect(next.requiresPassword).toBe(true)
    expect(next.configurations.every(c => c.protectionLevel === 'EncryptSensitiveWithPassword')).toBe(true)

    next = addCustomProjectProperty(next, 'CostCenter', 'CC-100')
    expect(next.properties.CostCenter).toBe('CC-100')
    expect(() => addCustomProjectProperty(next, 'DbPassword', 'secret')).toThrow(/sensitive/i)
    expect(() => addCustomProjectProperty(next, 'Name', 'dup')).toThrow(/already managed/i)
    next = removeCustomProjectProperty(next, 'CostCenter')
    expect(next.properties.CostCenter).toBeUndefined()
  })

  it('builds and mutates Package (.dtsx) properties with SSIS007 drift warning, fx expressions, and Clean Git defaults', () => {
    const pkg = makePackageProps({
      protectionLevel: 'DontSaveSensitive',
      attributes: { 'DTS:MaxErrorCount': '5', 'DTS:CustomFlag': 'Yes', 'DTS:Password': 'NEVER-SHOW' },
      propertyExpressions: [{ name: 'MaxConcurrentExecutables', expression: '@[$Project::Workers]' }]
    })
    const descriptors = buildPackagePropertyDescriptors(pkg, { projectProtectionLevel: 'EncryptSensitiveWithPassword' })
    expect(descriptors.find(d => d.id === 'pkg:protectionLevel')?.warning).toContain('SSIS007')
    expect(descriptors.find(d => d.id === 'pkg:maxConcurrentExecutables')?.expression).toBe('@[$Project::Workers]')
    expect(descriptors.find(d => d.id === 'attr:DTS:MaxErrorCount')?.value).toBe('5')
    expect(descriptors.find(d => d.id === 'customAttr:DTS:CustomFlag')?.isCustom).toBe(true)
    expect(descriptors.some(d => d.xmlKey === 'DTS:Password')).toBe(false)

    // Resetting MaxErrorCount to default ('1') removes the redundant attribute for Clean Git XML.
    let next = applyPackagePropertyChange(pkg, 'attr:DTS:MaxErrorCount', '1')
    expect(next.attributes?.['DTS:MaxErrorCount']).toBeUndefined()

    // Setting TransactionOption stores canonical value; ForceExecutionResult strips display suffix.
    next = applyPackagePropertyChange(next, 'attr:DTS:ForceExecutionResult', '0 (Success)')
    expect(next.attributes?.['DTS:ForceExecutionResult']).toBe('0')
    next = applyPackagePropertyChange(next, 'pkg:maxConcurrentExecutables', '4')
    expect(next.maxConcurrentExecutables).toBe(4)

    next = applyPackageExpressionChange(next, 'Description', '"Loaded " + @[System::PackageName]')
    expect(next.propertyExpressions).toHaveLength(2)
    next = applyPackageExpressionChange(next, 'Description', '')
    expect(next.propertyExpressions).toHaveLength(1)

    next = addCustomPackageAttribute(next, 'DTS:Owner', 'ETL')
    expect(next.attributes?.['DTS:Owner']).toBe('ETL')
    next = removeCustomPackageAttribute(next, 'DTS:Owner')
    expect(next.attributes?.['DTS:Owner']).toBeUndefined()
  })

  it('builds and mutates Control Flow Executables including DataFlow, ExecuteSql, and ForLoop quick props', () => {
    // 1. Data Flow Task buffer & engine props
    const dfTask = makeExec({
      kind: 'DataFlow',
      creationName: 'Microsoft.Pipeline',
      hasDataFlow: true,
      attributes: { 'DTS:DefaultBufferMaxRows': '25000' }
    })
    const dfDescs = buildExecutablePropertyDescriptors(dfTask)
    expect(dfDescs.find(d => d.id === 'dfTask:DTS:DefaultBufferMaxRows')?.value).toBe('25000')
    const updatedDf = applyExecutablePropertyChange(dfTask, 'dfTask:DTS:AutoAdjustBufferSize', 'True')
    expect(updatedDf.attributes?.['DTS:AutoAdjustBufferSize']).toBe('True')

    // 2. Execute SQL Task quick props round-trip through lossless SQLTask XML codec
    const sqlTask = makeExec({
      kind: 'ExecuteSql',
      objectDataXml: '<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts"><SQLTask:SqlTaskData xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask" SQLTask:Connection="SalesDb" SQLTask:SqlStatementSource="SELECT 1" SQLTask:TimeOut="30" /></DTS:ObjectData>'
    })
    const sqlDescs = buildExecutablePropertyDescriptors(sqlTask)
    expect(sqlDescs.find(d => d.id === 'sqlTask:connection')?.value).toBe('SalesDb')
    expect(sqlDescs.find(d => d.id === 'sqlTask:timeOut')?.value).toBe('30')
    const updatedSql = applyExecutablePropertyChange(sqlTask, 'sqlTask:timeOut', '60')
    expect(updatedSql.objectDataXml).toContain('SQLTask:TimeOut="60"')
    expect(updatedSql.objectDataXml).toContain('SELECT 1')

    // Protected ObjectData hides SQLTask quick props rather than risking overwrite
    const protectedSql = makeExec({ kind: 'ExecuteSql', hasProtectedObjectData: true })
    expect(buildExecutablePropertyDescriptors(protectedSql).some(d => d.id.startsWith('sqlTask:'))).toBe(false)

    // 3. For Loop expressions
    const forLoop = makeExec({
      kind: 'ForLoop',
      isContainer: true,
      creationName: 'STOCK:FORLOOP',
      attributes: { 'DTS:EvalExpression': '@i < 10' }
    })
    expect(buildExecutablePropertyDescriptors(forLoop).find(d => d.id === 'forLoop:evalExpression')?.value).toBe('@i < 10')
    const updatedLoop = applyExecutablePropertyChange(forLoop, 'forLoop:assignExpression', '@i = @i + 1')
    expect(updatedLoop.attributes?.['DTS:AssignExpression']).toBe('@i = @i + 1')

    // 4. Custom attributes & expressions on executable
    let mutated = addCustomExecutableAttribute(dfTask, 'DTS:CustomTag', 'v1')
    expect(mutated.attributes?.['DTS:CustomTag']).toBe('v1')
    mutated = applyExecutableExpressionChange(mutated, 'Disable', '@[User::Skip]')
    expect(mutated.propertyExpressions[0]).toEqual({ name: 'Disable', expression: '@[User::Skip]' })
    mutated = removeCustomExecutableAttribute(mutated, 'DTS:CustomTag')
    expect(mutated.attributes?.['DTS:CustomTag']).toBeUndefined()
  })

  it('computes multi-select executable common-property intersection, mixed detection, and batch apply', () => {
    const a = makeExec({ id: 'a', disabled: false, delayValidation: true, attributes: { 'DTS:MaxErrorCount': '3', 'DTS:TransactionOption': 'Required' } })
    const b = makeExec({ id: 'b', disabled: true, delayValidation: true, attributes: { 'DTS:MaxErrorCount': '5', 'DTS:TransactionOption': 'Required' } })

    const descs = buildMultiExecutablePropertyDescriptors([a, b])
    expect(MULTI_VALUE_PLACEHOLDER).toBe('(Multiple values)')
    // Shared matching values stay concrete with isMixed = false
    expect(descs.find(d => d.id === 'exec:delayValidation')).toMatchObject({ value: 'True', isMixed: false })
    expect(descs.find(d => d.id === 'attr:DTS:TransactionOption')).toMatchObject({ value: 'Required', isMixed: false })
    // Differing values surface isMixed = true and empty value
    expect(descs.find(d => d.id === 'exec:disabled')).toMatchObject({ value: '', isMixed: true })
    expect(descs.find(d => d.id === 'attr:DTS:MaxErrorCount')).toMatchObject({ value: '', isMixed: true })
    // Unique/name/readonly fields are excluded from multi-select intersection
    expect(descs.some(d => d.id === 'exec:objectName' || d.id === 'exec:dtsId')).toBe(false)

    const updated = applyMultiExecutablePropertyChange([a, b], 'attr:DTS:MaxErrorCount', '10')
    expect(updated.every(e => e.attributes?.['DTS:MaxErrorCount'] === '10')).toBe(true)
    const rechecked = buildMultiExecutablePropertyDescriptors(updated)
    expect(rechecked.find(d => d.id === 'attr:DTS:MaxErrorCount')).toMatchObject({ value: '10', isMixed: false })
  })

  it('supports Precedence Constraint, Event Handler, Data Flow Component/Path, and Connection Manager adapters', () => {
    // Precedence Constraint
    const pc: SsisPrecedenceConstraintDto = {
      id: 'pc-1',
      refId: 'Package.PrecedenceConstraints[Constraint]',
      dtsId: '{PC-1}',
      objectName: 'Constraint',
      fromRefId: 'Package\\A',
      toRefId: 'Package\\B',
      value: 'Success',
      evalOp: 'Constraint',
      logicalAnd: true,
      disabled: false
    }
    const pcDescs = buildConstraintPropertyDescriptors(pc)
    expect(pcDescs.find(d => d.id === 'pc:fromRefId')?.readOnly).toBe(true)
    const nextPc = applyConstraintPropertyChange(
      applyConstraintPropertyChange(pc, 'pc:evalOp', 'ExpressionAndConstraint'),
      'pc:expression',
      '@[User::RowCount] > 0'
    )
    expect(nextPc.evalOp).toBe('ExpressionAndConstraint')
    expect(nextPc.expression).toBe('@[User::RowCount] > 0')

    // Event Handler
    const eh: SsisEventHandlerDto = {
      id: 'eh-1',
      refId: 'Package.EventHandlers[OnError]',
      dtsId: '{EH-1}',
      eventName: 'OnError',
      disabled: false,
      delayValidation: true,
      propertyExpressions: [{ name: 'Disable', expression: 'False' }],
      attributes: { 'DTS:MaxErrorCount': '2', 'DTS:CustomEh': 'x' },
      executables: [],
      precedenceConstraints: []
    }
    const ehDescs = buildEventHandlerPropertyDescriptors(eh)
    expect(ehDescs.find(d => d.id === 'eh:eventName')?.readOnly).toBe(true)
    expect(ehDescs.find(d => d.id === 'eh:delayValidation')?.value).toBe('True')
    expect(ehDescs.find(d => d.id === 'attr:DTS:MaxErrorCount')?.value).toBe('2')
    let nextEh = applyEventHandlerPropertyChange(eh, 'eh:disabled', 'True')
    nextEh = applyEventHandlerExpressionChange(nextEh, 'DelayValidation', 'True')
    nextEh = addCustomEventHandlerAttribute(nextEh, 'DTS:Trace', '1')
    expect(nextEh.disabled).toBe(true)
    expect(nextEh.propertyExpressions).toHaveLength(2)
    expect(nextEh.attributes?.['DTS:Trace']).toBe('1')
    nextEh = removeCustomEventHandlerAttribute(nextEh, 'DTS:Trace')
    expect(nextEh.attributes?.['DTS:Trace']).toBeUndefined()

    // Data Flow Component (masks sensitive properties!)
    const comp: SsisDataFlowComponentDto = {
      id: 'c-1',
      refId: 'Package\\DFT\\Src',
      name: 'OLE DB Source',
      componentClassId: 'Microsoft.OLEDBSource',
      kind: 'OleDbSource',
      role: 'Source',
      displayLabel: 'OLE DB Source',
      inputs: [],
      outputs: [],
      columns: [],
      properties: [
        { name: 'CommandTimeout', value: '30', dataType: 'System.Int32' },
        { name: 'AlwaysUseDefaultCodePage', value: 'false', dataType: 'System.Boolean' },
        { name: 'ApiSecret', value: 'SHOULD_NEVER_APPEAR', dataType: 'System.String', isSensitive: true }
      ]
    }
    const compDescs = buildDataFlowComponentPropertyDescriptors(comp)
    expect(compDescs.find(d => d.id === 'dfProp:CommandTimeout')?.type).toBe('number')
    expect(compDescs.find(d => d.id === 'dfProp:AlwaysUseDefaultCodePage')?.type).toBe('boolean')
    const secretDesc = compDescs.find(d => d.id === 'dfProp:ApiSecret')
    expect(secretDesc).toMatchObject({ type: 'secret', value: '', readOnly: true, hasSecret: true })
    const nextComp = applyDataFlowComponentPropertyChange(comp, 'dfProp:CommandTimeout', '120')
    expect(nextComp.properties?.find(p => p.name === 'CommandTimeout')?.value).toBe('120')
    // Sensitive component property cannot be mutated via generic property apply
    const unchangedSecret = applyDataFlowComponentPropertyChange(comp, 'dfProp:ApiSecret', 'hacked')
    expect(unchangedSecret).toBe(comp)

    // Data Flow Path
    const path: SsisDataFlowPathDto = {
      id: 'p-1',
      refId: 'Package\\DFT.Paths[Path 1]',
      name: 'Source Output',
      startId: 'out-1',
      endId: 'in-1',
      sourceComponentId: 'c-1',
      sourceOutputId: 'out-1',
      sourceOutputName: 'OLE DB Source Output',
      targetComponentId: 'c-2',
      targetInputId: 'in-1',
      targetInputName: 'OLE DB Destination Input',
      isErrorOutput: false,
      carriedLineageIds: []
    }
    const pathDescs = buildDataFlowPathPropertyDescriptors(path, { hasLiveDataViewer: true })
    expect(pathDescs.find(d => d.id === 'dfPath:liveDataViewer')).toMatchObject({ type: 'boolean', value: 'True' })
    expect(applyDataFlowPathPropertyChange(path, 'dfPath:name', 'Renamed Path').name).toBe('Renamed Path')

    // Connection Manager
    const conn: SsisConnectionManagerView = {
      id: 'cm-1',
      projectId: 'proj-1',
      projectName: 'SalesEtl',
      scope: 'project',
      dtsId: '{CM-1}',
      name: 'SalesDb',
      creationName: 'OLEDB',
      kind: 'oledb',
      delayValidation: false,
      retainSameConnection: false,
      sanitizedConnectionString: 'Data Source=sql01;Initial Catalog=Sales;Provider=MSOLEDBSQL.1;',
      hasPassword: true,
      secretSlotOwnerId: '{CM-1}',
      parsedFields: { server: 'sql01', database: 'Sales' },
      propertyExpressions: [{ name: 'ServerName', expression: '@[$Project::DbHost]' }],
      isSqlServerTarget: true
    }
    const connDescs = buildConnectionPropertyDescriptors(conn)
    expect(connDescs.find(d => d.id === 'conn:password')).toMatchObject({ type: 'secret', value: '', hasSecret: true })
    expect(connDescs.find(d => d.id === 'conn:serverName')).toMatchObject({
      value: 'sql01',
      supportsExpression: true,
      expression: '@[$Project::DbHost]'
    })
    let nextConn = applyConnectionPropertyChange(conn, 'conn:serverName', 'sql02')
    expect(nextConn.sanitizedConnectionString).toContain('Data Source=sql02')
    expect(nextConn.parsedFields.server).toBe('sql02')
    nextConn = applyConnectionExpressionChange(nextConn, 'InitialCatalog', '@[$Project::DbName]')
    expect(nextConn.propertyExpressions).toHaveLength(2)
  })

  it('handles modified-from-default detection, reset helpers, filtering, and Categorized vs A-Z sorting', () => {
    const pkg = makePackageProps({
      delayValidation: true,
      maxConcurrentExecutables: 4,
      propertyExpressions: [{ name: 'Description', expression: '"Dyn"' }],
      attributes: { 'DTS:CustomNote': 'hello' }
    })
    const descs = buildPackagePropertyDescriptors(pkg)
    const badges = countPropertyBadges(descs)
    expect(badges.fx).toBe(1)
    expect(badges.modified).toBeGreaterThanOrEqual(4) // delayValidation, maxConcurrentExecutables, Description (fx), CustomNote

    const delayDesc = descs.find(d => d.id === 'pkg:delayValidation')!
    expect(isPropertyModified(delayDesc)).toBe(true)
    expect(canResetProperty(delayDesc)).toBe(true)
    expect(resetPropertyValue(delayDesc)).toBe('False')

    const customDesc = descs.find(d => d.id === 'customAttr:DTS:CustomNote')!
    expect(isPropertyModified(customDesc)).toBe(true)
    expect(canResetProperty(customDesc)).toBe(true)
    expect(resetPropertyValue(customDesc)).toBeUndefined()

    const fxDesc = descs.find(d => d.id === 'pkg:description')!
    expect(hasActiveExpression(fxDesc)).toBe(true)
    expect(isPropertyModified(fxDesc)).toBe(true)

    const onlyFx = filterPropertyDescriptors(descs, { filter: 'fx' })
    expect(onlyFx.map(d => d.id)).toEqual(['pkg:description'])

    const onlyModified = filterPropertyDescriptors(descs, { filter: 'modified' })
    expect(onlyModified.every(isPropertyModified)).toBe(true)

    const searched = filterPropertyDescriptors(descs, { query: 'concurrent' })
    expect(searched.map(d => d.id)).toEqual(['pkg:maxConcurrentExecutables'])

    const categorized = groupAndSortPropertyDescriptors(descs, { sort: 'categorized' })
    expect(categorized[0]?.category).toBe('General')
    expect(categorized.some(g => g.category === 'Execution')).toBe(true)
    expect(categorized.some(g => g.category === 'Custom Attributes')).toBe(true)

    const alpha = groupAndSortPropertyDescriptors(descs, { sort: 'alphabetical' })
    expect(alpha).toHaveLength(1)
    expect(alpha[0]?.category).toBe('All Properties')
    const labels = alpha[0]!.items.map(i => i.label)
    const sortedLabels = [...labels].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }))
    expect(labels).toEqual(sortedLabels)
  })

  it('validates XML attribute keys, project property keys, and strict zod bounds', () => {
    expect(isSensitivePropertyKey('DTS:Password')).toBe(true)
    expect(isSensitivePropertyKey('DTS:Salt')).toBe(true)
    expect(isSensitiveProjectPropertyKey('PasswordVerifier')).toBe(true)
    expect(isSensitiveProjectPropertyKey('MyCustomSecret')).toBe(true)
    expect(isValidXmlAttributeKey('DTS:CustomTag')).toBe(true)
    expect(isValidXmlAttributeKey('xmlns:evil')).toBe(false)
    expect(isValidXmlAttributeKey('123bad')).toBe(false)
    expect(isValidXmlAttributeKey('DTS:Password')).toBe(false)
    expect(validateCustomAttributeKey('DTS:MaxErrorCount', 'executable')).toMatch(/already managed/i)
    expect(validateCustomAttributeKey('DTS:ObjectName', 'package')).toMatch(/already managed/i)
    expect(validateCustomAttributeKey('DTS:CustomOk', 'eventHandler')).toBeNull()
    expect(validateCustomProjectPropertyKey('TeamOwner', { TeamOwner: 'A' })).toMatch(/already exists/i)

    const validId = crypto.randomUUID()
    expect(ssisGetProjectPropertiesSchema.safeParse({ projectId: validId }).success).toBe(true)
    expect(ssisGetProjectPropertiesSchema.safeParse({ projectId: 'not-uuid' }).success).toBe(false)
    expect(ssisGetProjectPropertiesSchema.safeParse({ projectId: validId, rootPath: 'C:\\evil' }).success).toBe(false)

    expect(ssisSaveProjectPropertiesSchema.safeParse({
      projectId: validId,
      description: 'Valid',
      targetServerVersion: 'SQLServer2025',
      protectionLevel: 'EncryptSensitiveWithPassword',
      cascadeProtectionLevel: true,
      password: 'SecretValue123!',
      rememberInVault: true,
      properties: { Team: 'Core' }
    }).success).toBe(true)
    // Rejects sensitive property key, NUL bytes, overlong description, unknown fields
    expect(ssisSaveProjectPropertiesSchema.safeParse({ projectId: validId, properties: { ApiPassword: 'x' } }).success).toBe(false)
    expect(ssisSaveProjectPropertiesSchema.safeParse({ projectId: validId, description: 'a\0b' }).success).toBe(false)
    expect(ssisSaveProjectPropertiesSchema.safeParse({ projectId: validId, description: 'x'.repeat(4097) }).success).toBe(false)
    expect(ssisSaveProjectPropertiesSchema.safeParse({ projectId: validId, extra: 1 }).success).toBe(false)

    expect(ssisGetPackagePropertiesSchema.safeParse({ packageId: validId }).success).toBe(true)
    expect(ssisPackagePropertiesSchema.safeParse(makePackageProps()).success).toBe(true)
    expect(ssisPackagePropertiesSchema.safeParse(makePackageProps({ maxConcurrentExecutables: -2 })).success).toBe(false)
    expect(ssisPackagePropertiesSchema.safeParse(makePackageProps({ maxConcurrentExecutables: 2048 })).success).toBe(false)
    expect(ssisSavePackagePropertiesSchema.safeParse({
      packageId: validId,
      packageProperties: makePackageProps(),
      cleanGitMode: true
    }).success).toBe(true)

    expect(ssisEventHandlerSchema.safeParse({
      id: 'eh-1',
      refId: 'Package.EventHandlers[OnError]',
      dtsId: '{EH-1}',
      eventName: 'OnError',
      disabled: false,
      delayValidation: true,
      propertyExpressions: [{ name: 'Disable', expression: 'True' }],
      attributes: { 'DTS:MaxErrorCount': '4' },
      executables: [],
      precedenceConstraints: []
    }).success).toBe(true)

    expect(ssisSavePackageGraphSchema.safeParse({
      packageId: validId,
      packageProperties: makePackageProps({ description: 'Graph save' }),
      executables: [],
      precedenceConstraints: [],
      eventHandlers: []
    }).success).toBe(true)
  })

  it('routes Main SsisPackageOps properties calls with multi-solution session isolation, vault caching, and metadata refresh', async () => {
    const requestBackend = vi.fn(async (method: string) => {
      if (method === 'ssisStudio.getProjectProperties') return makeProjectProps()
      if (method === 'ssisStudio.saveProjectProperties') {
        return {
          properties: makeProjectProps({ protectionLevel: 'EncryptSensitiveWithPassword', requiresPassword: true }),
          cascadedPackages: 2,
          cascadedConnections: 1,
          cascadedProjectParams: true
        }
      }
      if (method === 'ssisStudio.getPackageProperties') {
        return { packageName: 'Main', dtsId: '{PKG-1}', refId: 'Package', properties: makePackageProps() }
      }
      if (method === 'ssisStudio.savePackageProperties') {
        return {
          saved: true,
          packageName: 'Main',
          dtsId: '{PKG-1}',
          refId: 'Package',
          properties: makePackageProps({ protectionLevel: 'EncryptSensitiveWithPassword' })
        }
      }
      throw new Error(`Unexpected method ${method}`)
    })
    const rememberSessionPassword = vi.fn()
    const vaultSet = vi.fn(async () => 'entry-1')
    const refreshProjectSummary = vi.fn(async () => {})
    const updatePackageMetadata = vi.fn()

    const ops = new SsisPackageOps({
      deps: { vault: { rememberSessionPassword, set: vaultSet } } as unknown as ConstructorParameters<typeof SsisPackageOps>[0]['deps'],
      requestBackend: requestBackend as unknown as ConstructorParameters<typeof SsisPackageOps>[0]['requestBackend'],
      secretStaging: {} as ConstructorParameters<typeof SsisPackageOps>[0]['secretStaging'],
      requireProjectWithSolution: () => ({
        solution: { solutionSessionId: 'sess-A' } as never,
        record: {
          handle: { id: 'proj-1', canonicalRoot: '/ws/a', canonicalPath: '/ws/a/Sales.dtproj' },
          projectKey: 'sales-etl',
          name: 'SalesEtl',
          summary: { state: 'loaded', packages: [] }
        } as never
      }),
      resolvePackageTarget: () => ({
        solutionId: 'sol-A',
        solutionSessionId: 'sess-A',
        packageId: 'pkg-1',
        projectId: 'proj-1',
        projectKey: 'sales-etl',
        canonicalRoot: '/ws/a',
        canonicalPath: '/ws/a/Main.dtsx',
        relativePath: 'Main.dtsx'
      }),
      resolveScopedPackageTarget: () => { throw new Error('unused') },
      getActiveSolutionSessionId: () => 'sess-A',
      refreshProjectSummary,
      updatePackageMetadata,
      buildSnapshot: async () => ({} as never),
      emitWorkspaceChanged: async () => ({} as never)
    })

    const projProps = await ops.getProjectProperties('proj-1')
    expect(projProps.projectId).toBe('proj-1')
    expect(requestBackend).toHaveBeenCalledWith('ssisStudio.getProjectProperties', expect.objectContaining({
      solutionSessionId: 'sess-A',
      projectKey: 'sales-etl'
    }), undefined)

    const savedProj = await ops.saveProjectProperties({
      projectId: 'proj-1',
      protectionLevel: 'EncryptSensitiveWithPassword',
      cascadeProtectionLevel: true,
      password: 'NewPassword#1',
      rememberInVault: true
    })
    expect(savedProj.savedToVault).toBe(true)
    expect(rememberSessionPassword).toHaveBeenCalledWith('proj-1', 'NewPassword#1')
    expect(vaultSet).toHaveBeenCalledTimes(1)
    expect(refreshProjectSummary).toHaveBeenCalledWith('proj-1')

    const pkgProps = await ops.getPackageProperties('pkg-1')
    expect(pkgProps.packageId).toBe('pkg-1')
    expect(pkgProps.relativePath).toBe('Main.dtsx')

    await ops.savePackageProperties({
      packageId: 'pkg-1',
      packageProperties: makePackageProps({ protectionLevel: 'EncryptSensitiveWithPassword' })
    })
    expect(updatePackageMetadata).toHaveBeenCalledWith('pkg-1', { protectionLevel: 'EncryptSensitiveWithPassword' })
  })
})
