import { describe, expect, it } from 'vitest'
import type { SsisDataFlowComponentDto } from '../src/shared/ssis-studio/dataflow'
import {
  applyScriptComponentConfig,
  extractScriptComponentConfig,
  formatScriptVariableCsv,
  parseScriptTaskConfig,
  parseScriptTaskConfigResult,
  parseScriptVariableCsv,
  serializeScriptTaskConfig,
  type ScriptTaskConfig
} from '../src/shared/ssis-studio/editor-codecs'
import { mainOnlyMethods, methodPolicies } from '../src/shared/ipc/methods'
import { requestSchemas } from '../src/main/validation'
import {
  ssisScriptEnsureExternalizedSchema,
  ssisScriptInspectTargetSchema,
  ssisScriptLinkSharedSchema,
  ssisScriptPromoteToSharedSchema,
  ssisScriptSyncWrappersSchema,
  ssisScriptUpdateConfigSchema
} from '../src/shared/ssis-studio/scripts'
import {
  ssisScriptCreateFileSchema,
  ssisScriptListCSharpLibrariesSchema,
  ssisScriptOpenSchema,
  ssisScriptUpdateManifestRefsSchema,
  ssisScriptVerifyNuGetSchema
} from '../src/shared/ssis-studio/script-lang'

describe('ScriptTask lossless XML codec', () => {
  it('returns clean defaults when objectDataXml is empty or absent', () => {
    const res = parseScriptTaskConfigResult(undefined)
    expect(res.ok).toBe(true)
    expect(res.config).toMatchObject({
      projectName: '',
      language: 'CSharp',
      entryPoint: 'Main',
      readOnlyVariables: [],
      readWriteVariables: [],
      vstaMajorVersion: 17,
      vstaMinorVersion: 0,
      hasInlineSource: false,
      hasInlineBinary: false,
      projectItemCount: 0,
      binaryItemCount: 0
    })
  })

  it('parses and serializes ScriptProject while preserving ProjectItem, BinaryItem, unknown attributes, unknown elements, comments, and sibling ObjectData children', () => {
    const rawXml = [
      '<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts" CustomObjAttr="keep-me">',
      '  <ScriptProject Name="ST_0123456789abcdef0123456789abcdef" VSTAMajorVersion="16" VSTAMinorVersion="1" Language="CSharp" EntryPoint="RunCustom" ReadOnlyVariables="User::Region, User::BatchId, user::region" ReadWriteVariables="User::RowCount" VendorFlag="true">',
      '    <!-- preserve comment -->',
      '    <ProjectItem Name="ScriptMain.cs" Encoding="UTF8"><![CDATA[public class ScriptMain { void RunCustom() { if (a < b && c > d) {} } }]]></ProjectItem>',
      '    <BinaryItem Name="bin\\ST_0123456789abcdef0123456789abcdef.dll">TVqQAAMAAAAEAAAA</BinaryItem>',
      '    <CustomExtension Version="2"><Inner key="val">payload</Inner></CustomExtension>',
      '  </ScriptProject>',
      '  <SiblingData tag="preserved" />',
      '</DTS:ObjectData>'
    ].join('\n')

    const parsed = parseScriptTaskConfigResult(rawXml)
    expect(parsed.ok).toBe(true)
    expect(parsed.config.projectName).toBe('ST_0123456789abcdef0123456789abcdef')
    expect(parsed.config.vstaMajorVersion).toBe(16)
    expect(parsed.config.vstaMinorVersion).toBe(1)
    expect(parsed.config.language).toBe('CSharp')
    expect(parsed.config.entryPoint).toBe('RunCustom')
    expect(parsed.config.readOnlyVariables).toEqual(['User::Region', 'User::BatchId'])
    expect(parsed.config.readWriteVariables).toEqual(['User::RowCount'])
    expect(parsed.config.hasInlineSource).toBe(true)
    expect(parsed.config.hasInlineBinary).toBe(true)
    expect(parsed.config.projectItemCount).toBe(1)
    expect(parsed.config.binaryItemCount).toBe(1)
    expect(parsed.config.unknownScriptAttributes).toEqual({ VendorFlag: 'true' })

    const updatedXml = serializeScriptTaskConfig({
      ...parsed.config,
      language: 'VisualBasic',
      entryPoint: 'Main',
      vstaMajorVersion: 17,
      vstaMinorVersion: 0,
      readOnlyVariables: ['User::Region', '$Project::ApiUrl'],
      readWriteVariables: []
    })

    expect(updatedXml).toContain('Language="VisualBasic"')
    expect(updatedXml).toContain('EntryPoint="Main"')
    expect(updatedXml).toContain('VSTAMajorVersion="17"')
    expect(updatedXml).toContain('VSTAMinorVersion="0"')
    expect(updatedXml).toContain('ReadOnlyVariables="User::Region,$Project::ApiUrl"')
    expect(updatedXml).not.toContain('ReadWriteVariables=')
    expect(updatedXml).toContain('VendorFlag="true"')
    expect(updatedXml).toContain('CustomObjAttr="keep-me"')
    expect(updatedXml).toContain('<!-- preserve comment -->')
    expect(updatedXml).toContain('<ProjectItem')
    expect(updatedXml).toContain('ScriptMain.cs')
    expect(updatedXml).toContain('if (a &lt; b &amp;&amp; c &gt; d)')
    expect(updatedXml).toContain('<BinaryItem')
    expect(updatedXml).toContain('TVqQAAMAAAAEAAAA')
    expect(updatedXml).toContain('<CustomExtension')
    expect(updatedXml).toContain('<SiblingData')

    // Re-parsing serialized output yields exact edited values and preserved items.
    const reparsed = parseScriptTaskConfig(updatedXml)
    expect(reparsed.language).toBe('VisualBasic')
    expect(reparsed.readOnlyVariables).toEqual(['User::Region', '$Project::ApiUrl'])
    expect(reparsed.readWriteVariables).toEqual([])
    expect(reparsed.projectItemCount).toBe(1)
    expect(reparsed.binaryItemCount).toBe(1)
    expect(reparsed.unknownScriptAttributes).toEqual({ VendorFlag: 'true' })
  })

  it('merges a clean ScriptTaskConfig against existingObjectDataXml without losing ProjectItem, BinaryItem, or unknown nodes', () => {
    const existing = [
      '<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts">',
      '  <ScriptProject Name="ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" VSTAMajorVersion="17" VSTAMinorVersion="0" Language="CSharp" EntryPoint="Main" ExtraAttr="42">',
      '    <ProjectItem Name="ScriptMain.cs" Encoding="UTF8">class ScriptMain {}</ProjectItem>',
      '    <BinaryItem Name="ST.dll">AAAA</BinaryItem>',
      '    <UnknownTag foo="bar" />',
      '  </ScriptProject>',
      '</DTS:ObjectData>'
    ].join('\n')

    const cleanConfig: ScriptTaskConfig = {
      projectName: 'ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      language: 'CSharp',
      entryPoint: 'ExecuteWork',
      readOnlyVariables: ['User::Env'],
      readWriteVariables: ['User::Status'],
      vstaMajorVersion: 17,
      vstaMinorVersion: 2,
      hasInlineSource: true,
      hasInlineBinary: true,
      projectItemCount: 1,
      binaryItemCount: 1
    }

    const out = serializeScriptTaskConfig(cleanConfig, existing)
    expect(out).toContain('EntryPoint="ExecuteWork"')
    expect(out).toContain('VSTAMinorVersion="2"')
    expect(out).toContain('ReadOnlyVariables="User::Env"')
    expect(out).toContain('ReadWriteVariables="User::Status"')
    expect(out).toContain('ExtraAttr="42"')
    expect(out).toContain('class ScriptMain {}')
    expect(out).toContain('AAAA')
    expect(out).toContain('<UnknownTag foo="bar" />')
  })

  it('refuses DTD/ENTITY declarations and preserves malformed raw XML untouched on serialize', () => {
    const dtdXml = '<!DOCTYPE foo [<!ENTITY xxe "bad">]><DTS:ObjectData><ScriptProject Name="ST_1" /></DTS:ObjectData>'
    const dtdRes = parseScriptTaskConfigResult(dtdXml)
    expect(dtdRes.ok).toBe(false)
    if (!dtdRes.ok) {
      expect(dtdRes.error).toMatch(/DTD|ENTITY/i)
      expect(serializeScriptTaskConfig(dtdRes.config)).toBe(dtdXml)
    }

    const brokenXml = '<DTS:ObjectData><ScriptProject Name="ST_1"></DTS:ObjectData>'
    const brokenRes = parseScriptTaskConfigResult(brokenXml)
    expect(brokenRes.ok).toBe(false)
    if (!brokenRes.ok) {
      expect(serializeScriptTaskConfig(brokenRes.config)).toBe(brokenXml)
    }
  })

  it('parses and formats variable CSVs with case-insensitive deduplication', () => {
    expect(parseScriptVariableCsv(' User::A , User::B, user::a , , $Project::C ')).toEqual(['User::A', 'User::B', '$Project::C'])
    expect(formatScriptVariableCsv([' User::A ', 'USER::a', '', 'User::B'])).toBe('User::A,User::B')
  })
})

describe('ScriptComponent lossless DTO codec', () => {
  const baseTransformComponent = (): SsisDataFlowComponentDto => ({
    id: 'comp-1',
    refId: 'Package\\Data Flow Task\\Enrich Rows',
    name: 'Enrich Rows',
    componentClassId: 'Microsoft.ManagedComponentHost',
    kind: 'ScriptComponent',
    role: 'Transform',
    displayLabel: 'Script Component',
    description: 'Enriches incoming customer records',
    properties: [
      { name: 'UserComponentTypeName', value: 'Microsoft.ScriptComponentHost', dataType: 'System.String' },
      { name: 'VSTAProjectName', value: 'SC_11111111111111111111111111111111', dataType: 'System.String' },
      { name: 'ScriptLanguage', value: 'CSharp', dataType: 'System.String' },
      { name: 'ReadOnlyVariables', value: 'User::TaxRate', dataType: 'System.String' },
      { name: 'ReadWriteVariables', value: 'User::ProcessedRows', dataType: 'System.String' },
      { name: 'SourceCode', value: '[array-sentinel-source]', dataType: 'System.String', description: 'Stores the source code of the component', isReadOnly: true },
      { name: 'BinaryCode', value: '[array-sentinel-binary]', dataType: 'System.String', description: 'Stores the binary representation of the component', isReadOnly: true },
      { name: 'BreakpointCollection', value: '[array-sentinel-breakpoints]', dataType: 'System.String', isReadOnly: true },
      { name: 'MetadataChecksum140', value: 'AB12CD34', dataType: 'System.String' },
      { name: 'CustomThirdPartyProp', value: 'preserve-me', dataType: 'System.String' }
    ],
    connections: [
      {
        id: 'conn-1',
        refId: 'Package\\Data Flow Task\\Enrich Rows.Connections[LookupDb]',
        name: 'LookupDb',
        connectionManagerId: '{11111111-2222-3333-4444-555555555555}:external',
        connectionManagerRefId: 'Project.ConnectionManagers[AnalyticsDb]'
      }
    ],
    inputs: [
      {
        id: 'Package\\Data Flow Task\\Enrich Rows.Inputs[Input 0]',
        refId: 'Package\\Data Flow Task\\Enrich Rows.Inputs[Input 0]',
        name: 'Input 0',
        isErrorOut: false,
        columnCount: 1
      }
    ],
    outputs: [
      {
        id: 'Package\\Data Flow Task\\Enrich Rows.Outputs[Output 0]',
        refId: 'Package\\Data Flow Task\\Enrich Rows.Outputs[Output 0]',
        name: 'Output 0',
        isErrorOut: false,
        synchronousInputId: 'Package\\Data Flow Task\\Enrich Rows.Inputs[Input 0]',
        columnCount: 1
      },
      {
        id: 'Package\\Data Flow Task\\Enrich Rows.Outputs[Script Error Output]',
        refId: 'Package\\Data Flow Task\\Enrich Rows.Outputs[Script Error Output]',
        name: 'Script Error Output',
        isErrorOut: true,
        columnCount: 0
      }
    ],
    columns: [
      {
        lineageId: 'Package\\Data Flow Task\\Enrich Rows.Outputs[Output 0].Columns[TaxAmount]',
        name: 'TaxAmount',
        dataType: 'numeric',
        precision: 18,
        scale: 2,
        formattedType: 'numeric(18,2)',
        componentId: 'comp-1',
        componentName: 'Enrich Rows',
        originComponentId: 'comp-1',
        originComponentName: 'Enrich Rows',
        isErrorColumn: false,
        isRenamed: false,
        hasBrokenLineage: false
      }
    ],
    inputDetails: [
      {
        id: 'Package\\Data Flow Task\\Enrich Rows.Inputs[Input 0]',
        refId: 'Package\\Data Flow Task\\Enrich Rows.Inputs[Input 0]',
        name: 'Input 0',
        inputColumns: [
          {
            id: 'in-col-1',
            refId: 'Package\\Data Flow Task\\Enrich Rows.Inputs[Input 0].Columns[Amount]',
            name: 'Amount',
            cachedName: 'Amount',
            lineageId: 'Package\\Data Flow Task\\Source.Outputs[OLE DB Source Output].Columns[Amount]',
            usageType: 'readOnly',
            dataType: 'numeric',
            precision: 18,
            scale: 2,
            properties: [{ name: 'CustomColTag', value: 'keep' }]
          }
        ],
        externalMetadataColumns: []
      }
    ],
    outputDetails: [
      {
        id: 'Package\\Data Flow Task\\Enrich Rows.Outputs[Output 0]',
        refId: 'Package\\Data Flow Task\\Enrich Rows.Outputs[Output 0]',
        name: 'Output 0',
        isErrorOut: false,
        synchronousInputId: 'Package\\Data Flow Task\\Enrich Rows.Inputs[Input 0]',
        outputColumns: [
          {
            id: 'out-col-1',
            refId: 'Package\\Data Flow Task\\Enrich Rows.Outputs[Output 0].Columns[TaxAmount]',
            name: 'TaxAmount',
            lineageId: 'Package\\Data Flow Task\\Enrich Rows.Outputs[Output 0].Columns[TaxAmount]',
            dataType: 'numeric',
            precision: 18,
            scale: 2,
            properties: [{ name: 'OutputColTag', value: 'keep-out' }]
          }
        ],
        externalMetadataColumns: []
      },
      {
        id: 'Package\\Data Flow Task\\Enrich Rows.Outputs[Script Error Output]',
        refId: 'Package\\Data Flow Task\\Enrich Rows.Outputs[Script Error Output]',
        name: 'Script Error Output',
        isErrorOut: true,
        outputColumns: [],
        externalMetadataColumns: []
      }
    ]
  })

  it('edits scalar properties, input columns, sync/async outputs, output columns, and connections without clobbering SourceCode/BinaryCode/BreakpointCollection', () => {
    const comp = baseTransformComponent()
    const extracted = extractScriptComponentConfig(comp)

    expect(extracted.role).toBe('Transform')
    expect(extracted.vstaProjectName).toBe('SC_11111111111111111111111111111111')
    expect(extracted.language).toBe('CSharp')
    expect(extracted.readOnlyVariables).toEqual(['User::TaxRate'])
    expect(extracted.readWriteVariables).toEqual(['User::ProcessedRows'])
    expect(extracted.inputColumns).toHaveLength(1)
    expect(extracted.inputColumns[0]!.usageType).toBe('readOnly')
    expect(extracted.outputs).toHaveLength(1)
    expect(extracted.outputs[0]!.isSynchronous).toBe(true)
    expect(extracted.connections).toHaveLength(1)

    const updated = applyScriptComponentConfig(comp, {
      ...extracted,
      name: 'Enrich Customer Rows',
      readOnlyVariables: ['User::TaxRate', '$Project::Currency'],
      readWriteVariables: ['User::ProcessedRows'],
      inputColumns: [
        { ...extracted.inputColumns[0]!, usageType: 'readWrite' },
        {
          id: 'new-in',
          lineageId: 'Package\\Data Flow Task\\Source.Outputs[OLE DB Source Output].Columns[Region]',
          name: 'Region',
          usageType: 'readOnly',
          dataType: 'wstr',
          length: 50
        }
      ],
      outputs: [
        {
          ...extracted.outputs[0]!,
          isSynchronous: false, // toggle to Asynchronous
          columns: [
            extracted.outputs[0]!.columns[0]!,
            {
              id: 'new-out-col',
              name: 'TaxCode',
              dataType: 'str',
              length: 12
            }
          ]
        },
        {
          id: 'sc-out-new',
          name: 'Audit Output',
          isSynchronous: true,
          columns: [
            {
              id: 'audit-col',
              name: 'AuditFlag',
              dataType: 'bool',
              length: 999 // should be stripped by facet normalization for bool
            }
          ]
        }
      ],
      connections: [
        extracted.connections[0]!,
        {
          name: 'AuditLogDb',
          connectionManagerRefId: 'Package.ConnectionManagers[AuditConn]',
          connectionManagerId: '{aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee}'
        }
      ]
    })

    // Array & unknown properties MUST NOT be clobbered!
    const propByName = (n: string) => updated.properties?.find(p => p.name === n)
    expect(propByName('SourceCode')?.value).toBe('[array-sentinel-source]')
    expect(propByName('BinaryCode')?.value).toBe('[array-sentinel-binary]')
    expect(propByName('BreakpointCollection')?.value).toBe('[array-sentinel-breakpoints]')
    expect(propByName('MetadataChecksum140')?.value).toBe('AB12CD34')
    expect(propByName('CustomThirdPartyProp')?.value).toBe('preserve-me')
    expect(propByName('ReadOnlyVariables')?.value).toBe('User::TaxRate,$Project::Currency')

    // Input columns updated & custom property preserved
    expect(updated.inputDetails?.[0]?.inputColumns).toHaveLength(2)
    expect(updated.inputDetails?.[0]?.inputColumns[0]?.usageType).toBe('readWrite')
    expect(updated.inputDetails?.[0]?.inputColumns[0]?.properties).toEqual([{ name: 'CustomColTag', value: 'keep' }])
    expect(updated.inputDetails?.[0]?.inputColumns[1]?.usageType).toBe('readOnly')

    // Outputs: Output 0 toggled async (no synchronousInputId), Audit Output synced to Input 0, Error Output preserved!
    expect(updated.outputDetails).toHaveLength(3)
    const out0 = updated.outputDetails![0]!
    expect(out0.synchronousInputId).toBeUndefined()
    expect(out0.outputColumns).toHaveLength(2)
    expect(out0.outputColumns[0]!.properties).toEqual([{ name: 'OutputColTag', value: 'keep-out' }])
    expect(out0.outputColumns[1]!.lineageId).toBe('Package\\Data Flow Task\\Enrich Rows.Outputs[Output 0].Columns[TaxCode]')
    expect(out0.outputColumns[1]!.codePage).toBe(1252)

    const auditOut = updated.outputDetails![1]!
    expect(auditOut.synchronousInputId).toBe('Package\\Data Flow Task\\Enrich Rows.Inputs[Input 0]')
    expect(auditOut.outputColumns[0]!.length).toBeUndefined()
    expect(auditOut.outputColumns[0]!.lineageId).toBe('Package\\Data Flow Task\\Enrich Rows.Outputs[Audit Output].Columns[AuditFlag]')

    const errOut = updated.outputDetails![2]!
    expect(errOut.isErrorOut).toBe(true)

    // Connections preserved + added
    expect(updated.connections).toHaveLength(2)
    expect(updated.connections![0]!.connectionManagerId).toBe('{11111111-2222-3333-4444-555555555555}:external')
    expect(updated.connections![1]!.name).toBe('AuditLogDb')
    expect(updated.connections![1]!.connectionManagerId).toBe('Package.ConnectionManagers[AuditConn]')
  })

  it('allocates sequential numeric lineage IDs for legacy numeric packages and prevents leaking input lineage IDs', () => {
    const legacyComp: SsisDataFlowComponentDto = {
      ...baseTransformComponent(),
      columns: [],
      inputDetails: [{
        id: '10',
        refId: '10',
        name: 'Input 0',
        inputColumns: [{ id: '11', name: 'SrcId', lineageId: '100', usageType: 'readOnly', dataType: 'i4' }],
        externalMetadataColumns: []
      }],
      outputDetails: [{
        id: '20',
        refId: '20',
        name: 'Output 0',
        isErrorOut: false,
        synchronousInputId: '10',
        outputColumns: [{ id: '21', name: 'ExistingOut', lineageId: '105', dataType: 'i4' }],
        externalMetadataColumns: []
      }]
    }

    const cfg = extractScriptComponentConfig(legacyComp)
    const updated = applyScriptComponentConfig(legacyComp, {
      ...cfg,
      outputs: [{
        ...cfg.outputs[0]!,
        columns: [
          cfg.outputs[0]!.columns[0]!,
          // Attempt to accidentally pass upstream input lineageId '100': codec must allocate fresh numeric '106'
          { id: 'c2', name: 'ComputedCol', lineageId: '100', dataType: 'i4' }
        ]
      }]
    })

    const outCols = updated.outputDetails![0]!.outputColumns
    expect(outCols[0]!.lineageId).toBe('105')
    expect(outCols[1]!.lineageId).toBe('106')
  })

  it('handles Source (0 inputs, async outputs) and Destination (0 data outputs) roles cleanly', () => {
    const comp = baseTransformComponent()
    const extracted = extractScriptComponentConfig(comp)

    const asSource = applyScriptComponentConfig(comp, {
      ...extracted,
      role: 'Source',
      outputs: [{ id: 'out-src', name: 'Output 0', isSynchronous: true, columns: [{ id: 'c1', name: 'Id', dataType: 'i4' }] }]
    })
    expect(asSource.role).toBe('Source')
    expect(asSource.inputDetails).toEqual([])
    expect(asSource.inputs).toEqual([])
    expect(asSource.outputDetails?.find(o => !o.isErrorOut)?.synchronousInputId).toBeUndefined()

    const asDest = applyScriptComponentConfig(comp, {
      ...extracted,
      role: 'Destination'
    })
    expect(asDest.role).toBe('Destination')
    expect(asDest.outputDetails?.filter(o => !o.isErrorOut)).toEqual([])
    expect(asDest.outputDetails?.some(o => o.isErrorOut)).toBe(true)
  })
})

describe('Phase 2 script RPC policies and strict zod schemas', () => {
  it('registers all 6 new ssisStudio.scripts.* backend RPCs as main-only on the ssisStudio lane', () => {
    const newMethods = [
      'ssisStudio.scripts.inspectTarget',
      'ssisStudio.scripts.ensureExternalized',
      'ssisStudio.scripts.updateConfig',
      'ssisStudio.scripts.syncWrappers',
      'ssisStudio.scripts.linkShared',
      'ssisStudio.scripts.promoteToShared'
    ] as const

    for (const method of newMethods) {
      expect((mainOnlyMethods as readonly string[]).includes(method), `mainOnlyMethods.${method}`).toBe(true)
      expect(Object.hasOwn(requestSchemas, method), `requestSchemas.${method}`).toBe(false)
      expect(methodPolicies[method].lane, `${method}.lane`).toBe('ssisStudio')
      expect(methodPolicies[method].kind, `${method}.kind`).toBe('unary')
    }
  })

  it('enforces strict bounds, regex validation, and standalone optional projectId on all new schemas', () => {
    // Standalone package (projectId omitted) passes all 6 RPC schemas and openScript
    expect(ssisScriptInspectTargetSchema.safeParse({ packageId: 'pkg-1', targetId: 'task-1' }).success).toBe(true)
    expect(ssisScriptEnsureExternalizedSchema.safeParse({
      packageId: 'pkg-1',
      targetId: 'task-1',
      tier: 'tierB',
      role: 'Transform',
      initialPackages: [{ id: 'Newtonsoft.Json', version: '13.0.3' }],
      initialSharedLibraries: [{ path: 'libs/Common/Common.csproj', targetFramework: 'netstandard2.0' }]
    }).success).toBe(true)
    expect(ssisScriptUpdateConfigSchema.safeParse({
      packageId: 'pkg-1',
      targetId: 'task-1',
      language: 'CSharp',
      entryPoint: 'Main',
      readOnlyVariables: ['User::A'],
      readWriteVariables: ['User::B']
    }).success).toBe(true)
    expect(ssisScriptSyncWrappersSchema.safeParse({ packageId: 'pkg-1', targetId: 'task-1' }).success).toBe(true)
    expect(ssisScriptLinkSharedSchema.safeParse({
      packageId: 'pkg-1',
      targetId: 'task-1',
      sharedSourcePath: 'shared-scripts/Audit'
    }).success).toBe(true)
    expect(ssisScriptPromoteToSharedSchema.safeParse({
      packageId: 'pkg-1',
      targetId: 'task-1',
      sharedName: 'Audit_Logger-01',
      removeLocalFolder: true
    }).success).toBe(true)
    expect(ssisScriptOpenSchema.safeParse({ packageId: 'pkg-standalone', sourcePath: 'scripts/Pkg/Task' }).success).toBe(true)
    expect(ssisScriptOpenSchema.safeParse({ sourcePath: 'scripts/Pkg/Task' }).success).toBe(false)

    // Reject invalid sharedName, package id/version, excessive counts, invalid filenames, extra fields
    expect(ssisScriptPromoteToSharedSchema.safeParse({
      packageId: 'pkg-1',
      targetId: 'task-1',
      sharedName: '../escape'
    }).success).toBe(false)
    expect(ssisScriptUpdateConfigSchema.safeParse({
      packageId: 'pkg-1',
      targetId: 'task-1',
      readOnlyVariables: Array.from({ length: 300 }, (_, i) => `User::R${i}`),
      readWriteVariables: Array.from({ length: 213 }, (_, i) => `User::W${i}`)
    }).success).toBe(false)
    expect(ssisScriptUpdateManifestRefsSchema.safeParse({
      sessionId: 'sess-1',
      packages: [{ id: 'Bad Package!', version: '1.0.0' }]
    }).success).toBe(false)
    expect(ssisScriptUpdateManifestRefsSchema.safeParse({
      sessionId: 'sess-1',
      packages: Array.from({ length: 129 }, (_, i) => ({ id: `Pkg.${i}`, version: '1.0.0' }))
    }).success).toBe(false)
    expect(ssisScriptCreateFileSchema.safeParse({ sessionId: 'sess-1', fileName: '../Evil.cs' }).success).toBe(false)
    expect(ssisScriptCreateFileSchema.safeParse({ sessionId: 'sess-1', fileName: 'Helper.vb' }).success).toBe(false)
    expect(ssisScriptListCSharpLibrariesSchema.safeParse({ projectId: 'proj-1', extra: true }).success).toBe(false)
    expect(ssisScriptListCSharpLibrariesSchema.safeParse({ packageId: 'pkg-standalone' }).success).toBe(true)
    expect(ssisScriptListCSharpLibrariesSchema.safeParse({}).success).toBe(false)
    expect(ssisScriptVerifyNuGetSchema.safeParse({ projectId: 'proj-1', packageId: 'Newtonsoft.Json', version: '13.0.3' }).success).toBe(true)
    expect(ssisScriptVerifyNuGetSchema.safeParse({ ssisPackageId: 'pkg-standalone', packageId: 'Newtonsoft.Json', version: '13.0.3' }).success).toBe(true)
    expect(ssisScriptVerifyNuGetSchema.safeParse({ packageId: 'Newtonsoft.Json', version: '13.0.3' }).success).toBe(false)
    expect(ssisScriptVerifyNuGetSchema.safeParse({ projectId: 'proj-1', packageId: 'https://evil.com', version: '1.0.0' }).success).toBe(false)

    // Single-dot, double-dot, and leading/trailing-dot NuGet IDs and versions must be rejected everywhere.
    for (const badId of ['.', '..', '.foo', 'foo.', 'foo..bar']) {
      expect(ssisScriptVerifyNuGetSchema.safeParse({ projectId: 'proj-1', packageId: badId, version: '1.0.0' }).success, `verify id=${badId}`).toBe(false)
      expect(ssisScriptUpdateManifestRefsSchema.safeParse({ sessionId: 'sess-1', packages: [{ id: badId, version: '1.0.0' }] }).success, `refs id=${badId}`).toBe(false)
      expect(ssisScriptEnsureExternalizedSchema.safeParse({ packageId: 'pkg-1', targetId: 't1', initialPackages: [{ id: badId, version: '1.0.0' }] }).success, `ensure id=${badId}`).toBe(false)
    }
    for (const badVer of ['.', '..', '.1.0', '1.0.', '1..0']) {
      expect(ssisScriptVerifyNuGetSchema.safeParse({ projectId: 'proj-1', packageId: 'ValidPkg', version: badVer }).success, `verify ver=${badVer}`).toBe(false)
      expect(ssisScriptUpdateManifestRefsSchema.safeParse({ sessionId: 'sess-1', packages: [{ id: 'ValidPkg', version: badVer }] }).success, `refs ver=${badVer}`).toBe(false)
    }
  })
})
