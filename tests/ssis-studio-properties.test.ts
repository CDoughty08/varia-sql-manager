import { describe, expect, it } from 'vitest'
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
  ssisPropertyCategoryOrder,
  type SsisPropertyCategory,
  hasActiveExpression,
  isManifestProjectPropertyKey,
  isPropertyModified,
  isSensitiveDataFlowPropertyName,
  isSensitiveProjectPropertyKey,
  isSensitivePropertyKey,
  isValidXmlAttributeKey,
  normalizeBooleanAttr,
  normalizeEnumAttr,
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
  ssisGraphLimits,
  ssisPackagePropertiesSchema,
  ssisSavePackageGraphSchema,
  type SsisEventHandlerDto,
  type SsisExecutableDto,
  type SsisPackagePropertiesDto,
  type SsisPrecedenceConstraintDto
} from '../src/shared/ssis-studio/graph'
import type { SsisDataFlowComponentDto, SsisDataFlowPathDto } from '../src/shared/ssis-studio/dataflow'
import { ssisConnectionExpressionProperties, type SsisConnectionManagerView } from '../src/shared/ssis-studio/connections'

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
    manifestProperties: {
      ID: '{MANIFEST-1}',
      FormatVersion: '1',
      CreationDate: '2026-01-01',
      CreatorName: 'CORP\\author'
    },
    ...overrides
  }
}

describe('SSIS Studio Unified Property Engine', () => {
  it('edits the native ISOLevel of tasks and containers without a duplicate custom attribute', () => {
    const id = 'attr:DTS:ISOLevel'
    const task = makeExec({ attributes: { 'DTS:ISOLevel': '4096' } })
    const descriptors = buildExecutablePropertyDescriptors(task)
    expect(descriptors.filter(d => d.xmlKey === 'DTS:ISOLevel')).toMatchObject([{ id, label: 'IsolationLevel', value: '4096' }])
    const snapshot = applyExecutablePropertyChange(task, id, '16777216 (Snapshot)')
    expect(snapshot.attributes).toEqual({ 'DTS:ISOLevel': '16777216' })
    expect(buildMultiExecutablePropertyDescriptors([task, snapshot]).find(d => d.id === id)?.isMixed).toBe(true)
    expect(applyMultiExecutablePropertyChange([task, snapshot], id, '65536').map(e => e.attributes?.['DTS:ISOLevel'])).toEqual(['65536', '65536'])
    expect(validateCustomAttributeKey('DTS:IsolationLevel', 'executable')).toMatch(/already managed/i)
  })

  it('defines canonical standard executable attributes including numeric TransactionOption codes', () => {
    expect(standardExecutableAttributes.map(a => a.key)).toEqual([
      'DTS:MaxErrorCount',
      'DTS:FailPackageOnFailure',
      'DTS:FailParentOnFailure',
      'DTS:ForceExecutionResult',
      'DTS:TransactionOption',
      'DTS:ISOLevel'
    ])
    const txSpec = standardExecutableAttributes.find(a => a.key === 'DTS:TransactionOption')!
    expect(txSpec.options).toEqual(['0 (NotSupported)', '1 (Supported)', '2 (Required)'])
    expect(txSpec.defaultValue).toBe('1 (Supported)')

    expect(normalizeBooleanAttr('true', 'False')).toBe('True')
    expect(normalizeBooleanAttr('-1', 'False')).toBe('True')
    expect(normalizeBooleanAttr('0', 'True')).toBe('False')
    expect(normalizeEnumAttr('Required', txSpec.options!)).toEqual({ value: '2', isCustom: false })
    expect(normalizeEnumAttr('2', txSpec.options!)).toEqual({ value: '2', isCustom: false })
    expect(normalizeEnumAttr('Bogus', txSpec.options!)).toEqual({ value: 'Bogus', isCustom: true })
  })

  it('builds and mutates Project (.dtproj) properties with read-only invariants, manifest separation, and strict validation', () => {
    const proj = makeProjectProps({
      properties: { TeamOwner: 'DataEng', PasswordVerifier: 'LEAK', ApiSecret: 'LEAK', ID: 'SHADOW' }
    })
    const descriptors = buildProjectPropertyDescriptors(proj)

    // Read-only structural & manifest fields
    expect(descriptors.find(d => d.id === 'project:name')?.readOnly).toBe(true)
    expect(descriptors.find(d => d.id === 'project:deploymentModel')?.readOnly).toBe(true)
    expect(descriptors.find(d => d.id === 'project:activeConfiguration')?.readOnly).toBe(true)
    expect(descriptors.find(d => d.id === 'projectManifest:ID')).toMatchObject({ value: '{MANIFEST-1}', readOnly: true, category: 'General' })

    // No fake defaults on project targetServerVersion / protectionLevel -> freshly loaded project is not falsely modified
    const targetDesc = descriptors.find(d => d.id === 'project:targetServerVersion')!
    const protDesc = descriptors.find(d => d.id === 'project:protectionLevel')!
    expect(isPropertyModified(targetDesc)).toBe(false)
    expect(isPropertyModified(protDesc)).toBe(false)

    // Sensitive, managed (including TargetServerVersion), & manifest keys are never surfaced as editable custom properties
    const projWithTsv = makeProjectProps({ properties: { ...proj.properties, TargetServerVersion: '160' } })
    const tsvDescs = buildProjectPropertyDescriptors(projWithTsv)
    expect(tsvDescs.some(d => d.id === 'projectProp:TargetServerVersion')).toBe(false)
    expect(descriptors.find(d => d.id === 'projectProp:TeamOwner')?.value).toBe('DataEng')
    expect(descriptors.some(d => d.id === 'projectProp:PasswordVerifier' || d.id === 'projectProp:ApiSecret' || d.id === 'projectProp:ID')).toBe(false)

    // Attempting to mutate read-only deploymentModel or activeConfiguration is a no-op
    expect(applyProjectPropertyChange(proj, 'project:deploymentModel', 'Package')).toBe(proj)
    expect(applyProjectPropertyChange(proj, 'project:activeConfiguration', 'Production')).toBe(proj)

    // TargetServerVersion updates ALL build configurations (no silent config drift)
    let next = applyProjectPropertyChange(proj, 'project:description', 'Finance ETL')
    next = applyProjectPropertyChange(next, 'project:targetServerVersion', 'SQLServer2025')
    expect(next.targetServerVersion).toBe('SQLServer2025')
    expect(next.configurations.every(c => c.targetServerVersion === 'SQLServer2025')).toBe(true)

    // ProtectionLevel updates all configurations and requiresPassword
    next = applyProjectPropertyChange(next, 'project:protectionLevel', 'EncryptSensitiveWithPassword')
    expect(next.requiresPassword).toBe(true)
    expect(next.configurations.every(c => c.protectionLevel === 'EncryptSensitiveWithPassword')).toBe(true)

    // Invalid enum values are rejected fail-closed (pure reducer returns original unchanged)
    expect(applyProjectPropertyChange(next, 'project:targetServerVersion', 'SQLServer1999')).toBe(next)
    expect(applyProjectPropertyChange(next, 'project:protectionLevel', 'UnknownMode')).toBe(next)

    // Custom project properties reject sensitive, managed, manifest, and prototype-unsafe keys
    next = addCustomProjectProperty(next, 'CostCenter', 'CC-100')
    expect(next.properties.CostCenter).toBe('CC-100')
    expect(() => addCustomProjectProperty(next, 'DbPassword', 'secret')).toThrow(/sensitive/i)
    expect(() => addCustomProjectProperty(next, 'Name', 'dup')).toThrow(/already managed/i)
    expect(() => addCustomProjectProperty(next, 'ID', 'x')).toThrow(/already managed/i)
    expect(() => addCustomProjectProperty(next, 'CreationDate', 'x')).toThrow(/already managed/i)
    expect(() => addCustomProjectProperty(next, '__proto__', 'polluted')).toThrow(/not a permitted/i)

    // Own "__proto__" key from JSON payload is filtered from descriptors and ignored on update without mutating Object.prototype
    const protoProps = JSON.parse('{"__proto__":"polluted","TeamOwner":"Eng"}') as Record<string, string>
    const protoProj = makeProjectProps({ properties: protoProps })
    expect(buildProjectPropertyDescriptors(protoProj).some(d => d.id === 'projectProp:__proto__')).toBe(false)
    const afterProtoMut = applyProjectPropertyChange(protoProj, 'projectProp:TeamOwner', 'Platform')
    expect(Object.hasOwn(afterProtoMut.properties, '__proto__')).toBe(false)
    expect(Object.keys(afterProtoMut.properties)).toEqual(['TeamOwner'])
    expect(afterProtoMut.properties.TeamOwner).toBe('Platform')

    // UserKey protection levels are omitted from options unless currently active
    const protOpts = descriptors.find(d => d.id === 'project:protectionLevel')?.options?.map(o => o.value) ?? []
    expect(protOpts).not.toContain('EncryptSensitiveWithUserKey')
    expect(protOpts).not.toContain('EncryptAllWithUserKey')
    expect(applyProjectPropertyChange(next, 'project:protectionLevel', 'EncryptSensitiveWithUserKey')).toBe(next)
    const userKeyProjDescs = buildProjectPropertyDescriptors(makeProjectProps({ protectionLevel: 'EncryptSensitiveWithUserKey' }))
    expect(userKeyProjDescs.find(d => d.id === 'project:protectionLevel')?.options?.map(o => o.value)).toContain('EncryptSensitiveWithUserKey')

    next = removeCustomProjectProperty(next, 'CostCenter')
    expect(next.properties.CostCenter).toBeUndefined()
  })

  it('builds and mutates Package (.dtsx) properties with read-only ObjectName, strict validation, and Clark-notation custom attrs', () => {
    const pkg = makePackageProps({
      protectionLevel: 'DontSaveSensitive',
      attributes: {
        'DTS:MaxErrorCount': '5',
        'DTS:TransactionOption': 'Required',
        'DTS:PackageFormatVersion': '8',
        'DTS:LastModifiedProductVersion': '16.0.5035.3',
        'DTS:CustomFlag': 'Yes',
        '{urn:vendor}Tag': 'V1',
        'DTS:Password': 'NEVER-SHOW'
      },
      propertyExpressions: [{ name: 'MaxConcurrentExecutables', expression: '@[$Project::Workers]' }]
    })
    const descriptors = buildPackagePropertyDescriptors(pkg, { projectProtectionLevel: 'EncryptSensitiveWithPassword' })
    expect(descriptors.find(d => d.id === 'pkg:objectName')?.readOnly).toBe(true)
    expect(descriptors.find(d => d.id === 'pkg:protectionLevel')?.warning).toContain('SSIS007')
    expect(descriptors.find(d => d.id === 'pkg:maxConcurrentExecutables')?.expression).toBe('@[$Project::Workers]')
    expect(descriptors.find(d => d.id === 'attr:DTS:MaxErrorCount')?.value).toBe('5')
    expect(descriptors.find(d => d.id === 'attr:DTS:TransactionOption')?.value).toBe('2')
    const formatVerDesc = descriptors.find(d => d.id === 'readonlyAttr:DTS:PackageFormatVersion')!
    expect(formatVerDesc).toMatchObject({ readOnly: true, value: '8', category: 'General' })
    expect(isPropertyModified(formatVerDesc)).toBe(false)
    expect(descriptors.find(d => d.id === 'readonlyAttr:DTS:LastModifiedProductVersion')).toMatchObject({ readOnly: true, value: '16.0.5035.3' })
    expect(descriptors.find(d => d.id === 'customAttr:DTS:CustomFlag')?.isCustom).toBe(true)
    expect(descriptors.find(d => d.id === 'customAttr:{urn:vendor}Tag')?.value).toBe('V1')
    expect(descriptors.some(d => d.xmlKey === 'DTS:Password')).toBe(false)

    // ObjectName is read-only (prevents .dtproj manifest desync)
    expect(applyPackagePropertyChange(pkg, 'pkg:objectName', 'Renamed')).toBe(pkg)

    // Resetting MaxErrorCount to default ('1') removes the redundant attribute for Clean Git XML
    let next = applyPackagePropertyChange(pkg, 'attr:DTS:MaxErrorCount', '1')
    expect(next.attributes?.['DTS:MaxErrorCount']).toBeUndefined()

    // Setting ForceExecutionResult & TransactionOption normalizes to canonical DTSX integer codes
    next = applyPackagePropertyChange(next, 'attr:DTS:ForceExecutionResult', '0 (Success)')
    expect(next.attributes?.['DTS:ForceExecutionResult']).toBe('0')
    next = applyPackagePropertyChange(next, 'attr:DTS:TransactionOption', '2 (Required)')
    expect(next.attributes?.['DTS:TransactionOption']).toBe('2')
    next = applyPackagePropertyChange(next, 'pkg:maxConcurrentExecutables', '4')
    expect(next.maxConcurrentExecutables).toBe(4)

    // Strict integer & enum validation rejects trailing garbage and out-of-range values without mutating
    expect(applyPackagePropertyChange(next, 'pkg:localeId', '1033abc')).toBe(next)
    expect(applyPackagePropertyChange(next, 'pkg:localeId', '-1')).toBe(next)
    expect(applyPackagePropertyChange(next, 'pkg:maxConcurrentExecutables', '-2')).toBe(next)
    expect(applyPackagePropertyChange(next, 'pkg:maxConcurrentExecutables', '4x')).toBe(next)
    expect(applyPackagePropertyChange(next, 'attr:DTS:MaxErrorCount', '10abc')).toBe(next)
    expect(applyPackagePropertyChange(next, 'attr:DTS:TransactionOption', 'BogusTx')).toBe(next)
    expect(applyPackagePropertyChange(next, 'pkg:protectionLevel', 'FakeLevel')).toBe(next)

    // Expressions & custom attrs (including Clark-notation foreign namespace, rejecting xmlns/Clark-DTS/sensitive/__proto__)
    next = applyPackageExpressionChange(next, 'Description', '"Loaded " + @[System::PackageName]')
    expect(next.propertyExpressions).toHaveLength(2)
    next = applyPackageExpressionChange(next, 'Description', '')
    expect(next.propertyExpressions).toHaveLength(1)

    next = addCustomPackageAttribute(next, '{urn:custom}Owner', 'ETL')
    expect(next.attributes?.['{urn:custom}Owner']).toBe('ETL')
    expect(() => addCustomPackageAttribute(next, '{http://www.w3.org/2000/xmlns/}evil', 'urn:evil')).toThrow(/namespace/i)
    expect(() => addCustomPackageAttribute(next, '{www.microsoft.com/SqlServer/Dts}ObjectName', 'x')).toThrow(/reserved/i)
    expect(() => addCustomPackageAttribute(next, '{www.microsoft.com/SqlServer/Dts}MaxErrorCount', '9')).toThrow(/already managed/i)
    expect(() => addCustomPackageAttribute(next, '__proto__', 'bad')).toThrow(/not a permitted/i)
    next = removeCustomPackageAttribute(next, '{urn:custom}Owner')
    expect(next.attributes?.['{urn:custom}Owner']).toBeUndefined()

    // Encrypted package ProtectionLevel is NOT flagged modified, NOT resettable, and undefined apply is a no-op (never strips secrets!)
    const encPkg = makePackageProps({ protectionLevel: 'EncryptSensitiveWithPassword' })
    const encProtDesc = buildPackagePropertyDescriptors(encPkg).find(d => d.id === 'pkg:protectionLevel')!
    expect(isPropertyModified(encProtDesc)).toBe(false)
    expect(canResetProperty(encProtDesc)).toBe(false)
    expect(applyPackagePropertyChange(encPkg, 'pkg:protectionLevel', undefined)).toBe(encPkg)
    expect(encProtDesc.options?.map(o => o.value)).not.toContain('EncryptSensitiveWithUserKey')
    expect(applyPackagePropertyChange(encPkg, 'pkg:protectionLevel', 'EncryptSensitiveWithUserKey')).toBe(encPkg)
  })

  it('builds and mutates Control Flow Executables without fabricating pipeline attrs on DataFlow executables', () => {
    // 1. Data Flow Task must NOT fabricate DTS:DefaultBufferMaxRows / DTS:AutoAdjustBufferSize on <DTS:Executable>
    const dfTask = makeExec({
      kind: 'DataFlow',
      creationName: 'Microsoft.Pipeline',
      hasDataFlow: true,
      attributes: { 'DTS:TaskContact': 'Performs high-performance data extraction', 'DTS:ThreadHint': '0' }
    })
    const dfDescs = buildExecutablePropertyDescriptors(dfTask)
    expect(dfDescs.some(d => d.id.startsWith('dfTask:'))).toBe(false)
    expect(dfDescs.find(d => d.id === 'readonlyAttr:DTS:TaskContact')?.readOnly).toBe(true)
    expect(dfDescs.find(d => d.id === 'readonlyAttr:DTS:ThreadHint')?.readOnly).toBe(true)

    // 2. Execute SQL Task quick props round-trip through lossless SQLTask XML codec with strict numeric validation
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
    expect(applyExecutablePropertyChange(sqlTask, 'sqlTask:timeOut', '60s')).toBe(sqlTask)
    expect(applyExecutablePropertyChange(sqlTask, 'sqlTask:resultSet', 'BogusResult')).toBe(sqlTask)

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

  it('names the connections a task refers to and offers those that fit', () => {
    const connection = (name: string, kind: SsisConnectionManagerView['kind'], scope: SsisConnectionManagerView['scope'] = 'project') =>
      ({ id: `cm-${scope}-${name}`, dtsId: `{${scope}-${name}}`, name, kind, scope } as SsisConnectionManagerView)
    const labels = (d: { options?: readonly { label: string }[] }) => d.options!.map(o => o.label)
    const connections = [connection('Warehouse', 'oledb'), connection('Archive', 'file'), connection('Mail', 'smtp'), connection('Archive', 'file', 'package')]
    const sqlTask = (reference: string) => makeExec({ objectDataXml: `<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts"><SQLTask:SqlTaskData xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask" SQLTask:Connection="${reference}" SQLTask:SqlStatementSource="SELECT 1" /></DTS:ObjectData>` })
    const find = (exec: SsisExecutableDto, label: string, list = connections) => buildExecutablePropertyDescriptors(exec, list).find(d => d.label === label)!
    const shown = (d: { value: string; options?: readonly { value: string; label: string }[] }) => d.options?.find(o => o.value === d.value)?.label

    // The value stays as the package stores it; the list shows names, with the scope only where a name repeats.
    const connected = find(sqlTask('{PROJECT-WAREHOUSE}'), 'Connection')
    expect(connected).toMatchObject({ type: 'enum', value: '{PROJECT-WAREHOUSE}' })
    expect(shown(connected)).toBe('Warehouse')
    expect(labels(connected)).toEqual(['(None)', 'Warehouse'])
    expect(labels(find(sqlTask(''), 'Connection', [connection('Sales', 'oledb'), connection('Sales', 'adonet', 'package')]))).toEqual(['(None)', 'Sales (Project)', 'Sales (Package)'])
    expect(shown(find(sqlTask(''), 'Connection'))).toBe('(None)')
    expect(shown(find(sqlTask('{GONE}'), 'Connection'))).toBe('{GONE} (Unresolved)')
    expect(find(sqlTask('{GONE}'), 'Connection', [])).toMatchObject({ type: 'string', value: '{GONE}' })
    expect(applyExecutablePropertyChange(sqlTask('{GONE}'), connected.id, '{project-Warehouse}').objectDataXml).toContain('SQLTask:Connection="{project-Warehouse}"')
    // The filter finds it by the name shown, which the stored id does not contain.
    const stored = '{6f1d2c3b-8a4e-4f5d-9b7c-0e1f2a3b4c5d}'
    expect(filterPropertyDescriptors(buildExecutablePropertyDescriptors(sqlTask(stored), [{ ...connections[0]!, dtsId: stored }]), { query: 'warehouse' }).map(d => d.id)).toEqual([connected.id])

    // Other tasks list the kind they need, and a path held by a variable stays text.
    const task = (kind: SsisExecutableDto['kind'], xml: string) => makeExec({ kind, objectDataXml: `<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts">${xml}</DTS:ObjectData>` })
    const files = task('FileSystem', '<FileSystemData TaskIsSourceVariable="True" TaskSourcePath="User::File" TaskDestinationPath="Archive" />')
    expect(find(files, 'Source')).toMatchObject({ type: 'string', value: 'User::File' })
    expect(labels(find(files, 'Destination'))).toEqual(['(None)', 'Archive (Project)', 'Archive (Package)'])
    const mail = (server: string) => task('SendMail', `<SendMailTask:SendMailTaskData SendMailTask:SMTPServer="${server}" xmlns:SendMailTask="www.microsoft.com/sqlserver/dts/tasks/sendmailtask" />`)
    expect(labels(find(mail('Mail'), 'SmtpConnection'))).toEqual(['(None)', 'Mail'])
    // Where none fits, no other is offered instead; one the task already refers to stays listed.
    const warehouse = [connections[0]!]
    expect(labels(find(mail(''), 'SmtpConnection', warehouse))).toEqual(['(None)'])
    expect(labels(find(files, 'Destination', warehouse))).toEqual(['(None)', 'Archive (Unresolved)'])
    expect(labels(find(mail('Warehouse'), 'SmtpConnection', warehouse))).toEqual(['(None)', 'Warehouse'])
  })

  it('guards multi-select mixed values, mixed expressions, and placeholder/blank no-ops', () => {
    const a = makeExec({
      id: 'a',
      disabled: false,
      delayValidation: true,
      attributes: { 'DTS:MaxErrorCount': '3', 'DTS:TransactionOption': 'Required' },
      propertyExpressions: [{ name: 'DelayValidation', expression: '@[User::DelayA]' }]
    })
    const b = makeExec({
      id: 'b',
      disabled: true,
      delayValidation: true,
      attributes: { 'DTS:MaxErrorCount': '5', 'DTS:TransactionOption': '2' },
      propertyExpressions: [{ name: 'DelayValidation', expression: '@[User::DelayB]' }]
    })

    const descs = buildMultiExecutablePropertyDescriptors([a, b])
    // Shared matching values stay concrete with isMixed = false (including Required == 2!)
    const delayDesc = descs.find(d => d.id === 'exec:delayValidation')!
    expect(delayDesc).toMatchObject({ value: 'True', isMixed: false, expressionMixed: true, expression: undefined })
    expect(delayDesc.warning).toMatch(/differing property expressions/i)
    expect(descs.find(d => d.id === 'attr:DTS:TransactionOption')).toMatchObject({ value: '2', isMixed: false })

    // Differing values surface isMixed = true and empty value
    expect(descs.find(d => d.id === 'exec:disabled')).toMatchObject({ value: '', isMixed: true })
    expect(descs.find(d => d.id === 'attr:DTS:MaxErrorCount')).toMatchObject({ value: '', isMixed: true })
    expect(descs.some(d => d.id === 'exec:objectName' || d.id === 'exec:dtsId')).toBe(false)

    // Submitting placeholder or empty string on a mixed property MUST NOT clobber values
    const afterPlaceholder = applyMultiExecutablePropertyChange([a, b], 'attr:DTS:MaxErrorCount', MULTI_VALUE_PLACEHOLDER)
    expect(afterPlaceholder.map(e => e.attributes?.['DTS:MaxErrorCount'])).toEqual(['3', '5'])
    const afterBlankOnMixed = applyMultiExecutablePropertyChange([a, b], 'attr:DTS:MaxErrorCount', '')
    expect(afterBlankOnMixed.map(e => e.attributes?.['DTS:MaxErrorCount'])).toEqual(['3', '5'])

    // Explicit valid batch value applies cleanly to all executables
    const updated = applyMultiExecutablePropertyChange([a, b], 'attr:DTS:MaxErrorCount', '10')
    expect(updated.every(e => e.attributes?.['DTS:MaxErrorCount'] === '10')).toBe(true)
    const rechecked = buildMultiExecutablePropertyDescriptors(updated)
    expect(rechecked.find(d => d.id === 'attr:DTS:MaxErrorCount')).toMatchObject({ value: '10', isMixed: false })

    // Invalid batch value leaves all executables unchanged without partial mutation
    const afterInvalid = applyMultiExecutablePropertyChange([a, b], 'attr:DTS:MaxErrorCount', 'not-a-num')
    expect(afterInvalid.map(e => e.attributes?.['DTS:MaxErrorCount'])).toEqual(['3', '5'])
  })

  it('supports Constraint, Event Handler, Data Flow Component/Path, and quote-safe Connection Manager adapters', () => {
    // Precedence Constraint: pc:expression is the expression itself (supportsExpression must be false)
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
    expect(pcDescs.find(d => d.id === 'pc:expression')?.supportsExpression).toBeFalsy()
    const nextPc = applyConstraintPropertyChange(
      applyConstraintPropertyChange(pc, 'pc:evalOp', 'ExpressionAndConstraint'),
      'pc:expression',
      '@[User::RowCount] > 0'
    )
    expect(nextPc.evalOp).toBe('ExpressionAndConstraint')
    expect(nextPc.expression).toBe('@[User::RowCount] > 0')
    expect(applyConstraintPropertyChange(pc, 'pc:value', 'BogusOutcome')).toBe(pc)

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

    // Data Flow Component: masks sensitive-by-name even without isSensitive flag, maps System.Byte[] to string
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
        { name: 'BinaryBlob', value: 'AA==', dataType: 'System.Byte[]' },
        { name: 'ApiSecret', value: 'SHOULD_NEVER_APPEAR', dataType: 'System.String', isSensitive: true },
        { name: 'ClientSecret', value: 'ALSO_HIDDEN', dataType: 'System.String' }
      ]
    }
    const compDescs = buildDataFlowComponentPropertyDescriptors(comp)
    expect(compDescs.find(d => d.id === 'dfProp:CommandTimeout')?.type).toBe('number')
    expect(compDescs.find(d => d.id === 'dfProp:AlwaysUseDefaultCodePage')?.type).toBe('boolean')
    expect(compDescs.find(d => d.id === 'dfProp:BinaryBlob')?.type).toBe('string')
    expect(compDescs.find(d => d.id === 'dfProp:ApiSecret')).toMatchObject({ type: 'secret', value: '', readOnly: true, hasSecret: true })
    expect(compDescs.find(d => d.id === 'dfProp:ClientSecret')).toMatchObject({ type: 'secret', value: '', readOnly: true, hasSecret: true })
    expect(isSensitiveDataFlowPropertyName('AccessToken')).toBe(true)
    expect(isSensitiveDataFlowPropertyName('CommandTimeout')).toBe(false)

    const nextComp = applyDataFlowComponentPropertyChange(comp, 'dfProp:CommandTimeout', '120')
    expect(nextComp.properties?.find(p => p.name === 'CommandTimeout')?.value).toBe('120')
    expect(applyDataFlowComponentPropertyChange(comp, 'dfProp:CommandTimeout', '120ms')).toBe(comp)
    expect(applyDataFlowComponentPropertyChange(comp, 'dfProp:ApiSecret', 'hacked')).toBe(comp)
    expect(applyDataFlowComponentPropertyChange(comp, 'dfProp:ClientSecret', 'hacked')).toBe(comp)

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

    // Connection Manager: expression flags match ssisConnectionExpressionProperties; quote-aware updates & injection rejection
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
      sanitizedConnectionString: 'Address=sql01;Initial Catalog=Sales;Extended Properties="A=1;B=2";Provider=MSOLEDBSQL.1;',
      hasPassword: true,
      secretSlotOwnerId: '{CM-1}',
      parsedFields: { server: 'sql01', database: 'Sales' },
      propertyExpressions: [{ name: 'ServerName', expression: '@[$Project::DbHost]' }],
      isSqlServerTarget: true
    }
    const connDescs = buildConnectionPropertyDescriptors(conn)
    expect(connDescs.find(d => d.id === 'conn:password')).toMatchObject({ type: 'secret', value: '', hasSecret: true })
    expect(Boolean(connDescs.find(d => d.id === 'conn:description')?.supportsExpression)).toBe(
      ssisConnectionExpressionProperties[conn.kind].includes('Description')
    )
    expect(Boolean(connDescs.find(d => d.id === 'conn:delayValidation')?.supportsExpression)).toBe(
      ssisConnectionExpressionProperties[conn.kind].includes('DelayValidation')
    )
    expect(connDescs.find(d => d.id === 'conn:serverName')).toMatchObject({
      value: 'sql01',
      supportsExpression: true,
      expression: '@[$Project::DbHost]'
    })

    // Updating Address alias preserves quoted semicolon/equals segment losslessly
    let nextConn = applyConnectionPropertyChange(conn, 'conn:serverName', 'sql02')
    expect(nextConn.sanitizedConnectionString).toContain('Address=sql02')
    expect(nextConn.sanitizedConnectionString).toContain('Extended Properties="A=1;B=2"')
    expect(nextConn.parsedFields.server).toBe('sql02')

    // Rejects key-injection in serverName / initialCatalog without mutating
    expect(applyConnectionPropertyChange(conn, 'conn:serverName', 'sql02;Password=leaked')).toBe(conn)
    expect(applyConnectionPropertyChange(conn, 'conn:initialCatalog', 'Sales\r\nPwd=1')).toBe(conn)

    // Direct connectionString edit rejects embedded passwords fail-closed (including after mid-value apostrophe!)
    const rejectedPwdEdit = applyConnectionPropertyChange(conn, 'conn:connectionString', 'Data Source=sql03;Initial Catalog=DW;Password=TopSecret123!;User ID=sa;')
    expect(rejectedPwdEdit).toBe(conn)
    const apostropheBypassAttempt = applyConnectionPropertyChange(conn, 'conn:connectionString', "Data Source=srv;Application Name=Bob's;Password=hunter2")
    expect(apostropheBypassAttempt).toBe(conn)
    const cleanEdit = applyConnectionPropertyChange(conn, 'conn:connectionString', "Data Source=sql03;Application Name=Bob's ETL;Initial Catalog=DW;User ID=sa;")
    expect(cleanEdit.sanitizedConnectionString).toContain('Data Source=sql03')
    expect(cleanEdit.sanitizedConnectionString).toContain("Application Name=Bob's ETL")

    nextConn = applyConnectionExpressionChange(nextConn, 'InitialCatalog', '@[$Project::DbName]')
    expect(nextConn.propertyExpressions).toHaveLength(2)
  })

  it('handles exact modified-from-default detection, reset helpers, filtering, and Categorized vs A-Z sorting', () => {
    const pkg = makePackageProps({
      versionBuild: 0,
      delayValidation: true,
      maxConcurrentExecutables: 4,
      propertyExpressions: [{ name: 'Description', expression: '"Dyn"' }],
      attributes: { 'DTS:CustomNote': 'hello' }
    })
    const descs = buildPackagePropertyDescriptors(pkg)
    const badges = countPropertyBadges(descs)
    expect(badges.fx).toBe(1)

    const onlyModified = filterPropertyDescriptors(descs, { filter: 'modified' })
    expect(onlyModified.map(d => d.id)).toEqual([
      'pkg:description',
      'pkg:maxConcurrentExecutables',
      'pkg:delayValidation',
      'customAttr:DTS:CustomNote'
    ])
    expect(badges.modified).toBe(4)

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

    const searched = filterPropertyDescriptors(descs, { query: 'concurrent' })
    expect(searched.map(d => d.id)).toEqual(['pkg:maxConcurrentExecutables'])

    const categorized = groupAndSortPropertyDescriptors(descs, { sort: 'categorized' })
    expect(categorized[0]?.category).toBe('General')
    // What a task or component does comes before how it runs.
    expect(ssisPropertyCategoryOrder.slice(0, 4)).toEqual(['General', 'Task Properties', 'Component Properties', 'Input & Output Properties'])
    const item = (category: SsisPropertyCategory) => ({ ...descs[0]!, id: category, label: category, category })
    expect(groupAndSortPropertyDescriptors([item('Execution'), item('Evaluation'), item('Task Properties'), item('General')], { sort: 'categorized' }).map(group => group.category))
      .toEqual(['General', 'Task Properties', 'Execution', 'Evaluation'])
    expect(categorized.some(g => g.category === 'Execution')).toBe(true)
    expect(categorized.some(g => g.category === 'Custom Attributes')).toBe(true)

    const alpha = groupAndSortPropertyDescriptors(descs, { sort: 'alphabetical' })
    expect(alpha).toHaveLength(1)
    expect(alpha[0]?.category).toBe('All Properties')
    const labels = alpha[0]!.items.map(i => i.label)
    const sortedLabels = [...labels].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }))
    expect(labels).toEqual(sortedLabels)
  })

  it('enforces XML attribute validators, manifest protection, and strict zod cross-field & size bounds', () => {
    expect(isSensitivePropertyKey('DTS:Password')).toBe(true)
    expect(isSensitivePropertyKey('DTS:Salt')).toBe(true)
    expect(isSensitiveProjectPropertyKey('PasswordVerifier')).toBe(true)
    expect(isSensitiveProjectPropertyKey('MyCustomSecret')).toBe(true)
    expect(isManifestProjectPropertyKey('ID')).toBe(true)
    expect(isManifestProjectPropertyKey('CreationDate')).toBe(true)

    expect(isValidXmlAttributeKey('DTS:CustomTag')).toBe(true)
    expect(isValidXmlAttributeKey('{urn:custom}Tag')).toBe(true)
    expect(isValidXmlAttributeKey('xmlns:evil')).toBe(false)
    expect(isValidXmlAttributeKey('{http://www.w3.org/2000/xmlns/}evil')).toBe(false)
    expect(isValidXmlAttributeKey('__proto__')).toBe(false)
    expect(isValidXmlAttributeKey('123bad')).toBe(false)
    expect(isValidXmlAttributeKey('DTS:Password')).toBe(false)

    expect(validateCustomAttributeKey('DTS:MaxErrorCount', 'executable')).toMatch(/already managed/i)
    expect(validateCustomAttributeKey('{www.microsoft.com/SqlServer/Dts}MaxErrorCount', 'executable')).toMatch(/already managed/i)
    expect(validateCustomAttributeKey('{www.microsoft.com/SqlServer/Dts}ObjectName', 'executable')).toMatch(/reserved/i)
    expect(validateCustomAttributeKey('DTS:ObjectName', 'package')).toMatch(/reserved/i)
    expect(validateCustomAttributeKey('DTS:CustomOk', 'eventHandler')).toBeNull()
    expect(validateCustomProjectPropertyKey('TeamOwner', { TeamOwner: 'A' })).toMatch(/already exists/i)
    expect(validateCustomProjectPropertyKey('ID')).toMatch(/already managed/i)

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

    // Cross-field refines & strict bounds on ssisSaveProjectPropertiesSchema
    expect(ssisSaveProjectPropertiesSchema.safeParse({ projectId: validId, rememberInVault: true }).success).toBe(false)
    expect(ssisSaveProjectPropertiesSchema.safeParse({
      projectId: validId,
      protectionLevel: 'EncryptSensitiveWithPassword',
      password: 'SecretValue123!',
      cascadeProtectionLevel: false
    }).success).toBe(false)
    expect(ssisSaveProjectPropertiesSchema.safeParse({
      projectId: validId,
      password: 'SecretValue123!'
    }).success).toBe(false)
    expect(ssisSaveProjectPropertiesSchema.safeParse({
      projectId: validId,
      protectionLevel: 'EncryptSensitiveWithPassword',
      cascadeProtectionLevel: true,
      password: 'x'.repeat(1025)
    }).success).toBe(false)
    expect(ssisSaveProjectPropertiesSchema.safeParse({
      projectId: validId,
      protectionLevel: 'EncryptSensitiveWithPassword',
      cascadeProtectionLevel: true,
      password: 'abc\0def'
    }).success).toBe(false)
    expect(ssisSaveProjectPropertiesSchema.safeParse({ projectId: validId, properties: { ApiPassword: 'x' } }).success).toBe(false)
    expect(ssisSaveProjectPropertiesSchema.safeParse({ projectId: validId, properties: { ID: '{EVIL}' } }).success).toBe(false)
    expect(ssisSaveProjectPropertiesSchema.safeParse({ projectId: validId, description: 'a\0b' }).success).toBe(false)
    expect(ssisSaveProjectPropertiesSchema.safeParse({ projectId: validId, description: 'x'.repeat(ssisGraphLimits.maxDescriptionChars + 1) }).success).toBe(false)
    expect(ssisSaveProjectPropertiesSchema.safeParse({ projectId: validId, extra: 1 }).success).toBe(false)

    // Package properties schema bounds (NUL bytes, attribute key validation, max attribute count)
    expect(ssisGetPackagePropertiesSchema.safeParse({ packageId: validId }).success).toBe(true)
    expect(ssisPackagePropertiesSchema.safeParse(makePackageProps()).success).toBe(true)
    expect(ssisPackagePropertiesSchema.safeParse(makePackageProps({ versionGuid: '{1\u00002}' })).success).toBe(false)
    expect(ssisPackagePropertiesSchema.safeParse(makePackageProps({ creatorName: 'a\0b' })).success).toBe(false)
    expect(ssisPackagePropertiesSchema.safeParse(makePackageProps({ creationDate: '2026\0' })).success).toBe(false)
    expect(ssisPackagePropertiesSchema.safeParse(makePackageProps({ dtsId: '{1\0}' })).success).toBe(false)
    expect(ssisPackagePropertiesSchema.safeParse(makePackageProps({ maxConcurrentExecutables: -2 })).success).toBe(false)
    expect(ssisPackagePropertiesSchema.safeParse(makePackageProps({ maxConcurrentExecutables: 2048 })).success).toBe(false)

    const tooManyAttrs: Record<string, string> = {}
    for (let i = 0; i <= ssisGraphLimits.maxAttributes; i += 1) {
      tooManyAttrs[`DTS:Attr${i}`] = 'v'
    }
    expect(ssisPackagePropertiesSchema.safeParse(makePackageProps({ attributes: tooManyAttrs })).success).toBe(false)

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
})
