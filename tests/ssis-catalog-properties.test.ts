import { describe, expect, it } from 'vitest'
import {
  catalogChangeSummary, catalogDraftProblems, catalogPropertiesScript, catalogPropertiesText, catalogPropertyAccepts, catalogPropertyChanges, catalogPropertyRows, catalogReadOnlyReason,
  chooseLoggingLevel, customizedLevelChoice, initialCatalogDraft, loggingLevelChoice
} from '../src/shared/ssis/catalog-properties.ts'
import { writableCatalogProperties } from '../src/shared/ssis/catalog.ts'
import { ssisExecuteSchema, type SsisCatalogModel } from '../src/shared/ssis/schema.ts'

// SQL Server 2025's SSISDB as a sysadmin reads it.
const properties = [
  { name: 'DEFAULT_EXECUTION_MODE', value: '0' }, { name: 'ENCRYPTION_ALGORITHM', value: 'AES_256' }, { name: 'MAX_PROJECT_VERSIONS', value: '10' },
  { name: 'OPERATION_CLEANUP_ENABLED', value: 'TRUE' }, { name: 'RETENTION_WINDOW', value: '365' }, { name: 'SCHEMA_BUILD', value: '17.0.1000.7' }, { name: 'SCHEMA_VERSION', value: '8' },
  { name: 'SERVER_CUSTOMIZED_LOGGING_LEVEL', value: '' }, { name: 'SERVER_LOGGING_LEVEL', value: '1' }, { name: 'SERVER_OPERATION_ENCRYPTION_LEVEL', value: '2' },
  { name: 'VERSION_CLEANUP_ENABLED', value: 'TRUE' }
]
const profile: SsisCatalogModel['profile'] = { band: 17, cloud: false, hostPlatform: 'Windows', auth: 'integrated', rcsi: false, features: { checkSchemaVersion: true, customizedLoggingLevels: true, eventMessageGuid: true, executedCount: true, operationLogSize: true, scaleOut: true }, roles: { sysadmin: true, admin: true, ssisAdmin: false, ssisLogreader: false } }
const model = { view: 'catalog', name: 'SSISDB', profile, folders: 3, properties, truncated: false, customizedLevels: ['Errors only'] } as unknown as SsisCatalogModel
const uuid = '9b2f4c1e-5d6a-4b7c-8d9e-0f1a2b3c4d5e', revision = 'a'.repeat(64)

describe('Catalog Properties', () => {
  it('groups the properties as SSMS does, the encryption settings read-only and the customized level folded into the logging level', () => {
    const groups = catalogPropertyRows(model)
    expect(groups.map(group => group.title)).toEqual(['General', 'Operation Log', 'Project Versions', 'Execution'])
    expect(groups.flatMap(group => group.rows.map(row => row.name))).not.toContain('SERVER_CUSTOMIZED_LOGGING_LEVEL')
    const general = groups[0].rows
    expect(general.map(row => [row.name, row.spec?.writable])).toEqual([['ENCRYPTION_ALGORITHM', false], ['SERVER_OPERATION_ENCRYPTION_LEVEL', false], ['SCHEMA_VERSION', false], ['SCHEMA_BUILD', false]])
    // SQL Server 2016's catalog has no DEFAULT_EXECUTION_MODE: the Execution section is left out; a property Varia does not know shows under General.
    const older = catalogPropertyRows({ properties: [...properties.filter(item => item.name !== 'DEFAULT_EXECUTION_MODE'), { name: 'VALIDATION_TIMEOUT', value: '30' }] })
    expect(older.map(group => group.section)).toEqual(['general', 'log', 'versions'])
    expect(older[0].rows.at(-1)).toEqual({ name: 'VALIDATION_TIMEOUT', value: '30' })
  })

  it('sends only what changed, in the catalogue order and canonical spelling, and scripts it', () => {
    const draft = { ...initialCatalogDraft(model), MAX_PROJECT_VERSIONS: '025', RETENTION_WINDOW: '90', VERSION_CLEANUP_ENABLED: 'FALSE' }
    const changes = catalogPropertyChanges(model, draft)
    expect(changes).toEqual([{ name: 'RETENTION_WINDOW', value: '90' }, { name: 'VERSION_CLEANUP_ENABLED', value: 'FALSE' }, { name: 'MAX_PROJECT_VERSIONS', value: '25' }])
    expect(catalogPropertyChanges(model, initialCatalogDraft(model))).toEqual([])
    expect(catalogPropertyChanges(model, { ...initialCatalogDraft(model), RETENTION_WINDOW: '0365' })).toEqual([])
    expect(catalogChangeSummary(changes[0])).toBe('Set Retention period (days) to 90')
    expect(catalogPropertiesScript(changes).split('\n')).toEqual([
      '-- Each call is its own Configure catalog operation in SSISDB.',
      "EXEC [SSISDB].[catalog].[configure_catalog] @property_name = N'RETENTION_WINDOW', @property_value = N'90';",
      "EXEC [SSISDB].[catalog].[configure_catalog] @property_name = N'VERSION_CLEANUP_ENABLED', @property_value = N'FALSE';",
      "EXEC [SSISDB].[catalog].[configure_catalog] @property_name = N'MAX_PROJECT_VERSIONS', @property_value = N'25';",
      ''
    ])
    expect(catalogPropertiesScript([])).toBe('')
  })

  it('marks values outside configure_catalog\'s ranges before Apply', () => {
    const problems = catalogDraftProblems({ ...initialCatalogDraft(model), RETENTION_WINDOW: '4000', MAX_PROJECT_VERSIONS: '1.5' })
    expect(problems).toEqual({ RETENTION_WINDOW: 'Enter a whole number from 1 to 3,650 days.', MAX_PROJECT_VERSIONS: 'Enter a whole number from 1 to 9,999.' })
    expect(catalogDraftProblems(initialCatalogDraft(model))).toEqual({})
  })

  it('chooses a customized logging level by sending its name alone (configure_catalog refuses 100 before one is set)', () => {
    const custom = chooseLoggingLevel(initialCatalogDraft(model), customizedLevelChoice('Errors only'))
    expect(loggingLevelChoice(custom)).toBe('custom:Errors only')
    expect(catalogPropertyChanges(model, custom)).toEqual([{ name: 'SERVER_CUSTOMIZED_LOGGING_LEVEL', value: 'Errors only' }])
    expect(catalogChangeSummary({ name: 'SERVER_CUSTOMIZED_LOGGING_LEVEL', value: 'Errors only' })).toBe('Set Server-wide default logging level to Errors only')
    expect(catalogPropertyChanges(model, chooseLoggingLevel(initialCatalogDraft(model), '3'))).toEqual([{ name: 'SERVER_LOGGING_LEVEL', value: '3' }])
    // Already Custom over a level: going back to Basic sends the level; choosing the same level again sends nothing.
    const customized = { ...model, properties: properties.map(item => item.name === 'SERVER_LOGGING_LEVEL' ? { ...item, value: '100' } : item.name === 'SERVER_CUSTOMIZED_LOGGING_LEVEL' ? { ...item, value: 'Errors only' } : item) }
    expect(catalogPropertyChanges(customized, chooseLoggingLevel(initialCatalogDraft(customized), '1'))).toEqual([{ name: 'SERVER_LOGGING_LEVEL', value: '1' }])
    expect(catalogPropertyChanges(customized, chooseLoggingLevel(initialCatalogDraft(customized), customizedLevelChoice('Errors only')))).toEqual([])
  })

  it('says why the properties cannot change: not an admin, a SQL Server login on a box server, or too many properties', () => {
    expect(catalogReadOnlyReason(model, 'box')).toBeUndefined()
    expect(catalogReadOnlyReason({ ...model, properties: undefined }, 'box')).toBe(catalogPropertiesText.notAdmin)
    expect(catalogReadOnlyReason({ ...model, profile: { ...model.profile, roles: { ...model.profile.roles, admin: false } } }, 'box')).toBe(catalogPropertiesText.notAdmin)
    expect(catalogReadOnlyReason({ ...model, profile: { ...model.profile, auth: 'sql' } }, 'box')).toBe(catalogPropertiesText.windowsAuth('box'))
    expect(catalogReadOnlyReason({ ...model, truncated: true }, 'box')).toBe(catalogPropertiesText.truncated)
  })

  it('takes only configure_catalog\'s values, as the backend does (SsisConfigureChecks holds the same cases)', () => {
    const cases: [string, string, boolean][] = [
      ['RETENTION_WINDOW', '1', true], ['RETENTION_WINDOW', '3650', true], ['RETENTION_WINDOW', '0', false], ['RETENTION_WINDOW', '3651', false], ['RETENTION_WINDOW', '090', false],
      ['RETENTION_WINDOW', '-5', false], ['RETENTION_WINDOW', ' 90', false], ['RETENTION_WINDOW', '9e2', false], ['RETENTION_WINDOW', '99999999999', false],
      ['MAX_PROJECT_VERSIONS', '9999', true], ['MAX_PROJECT_VERSIONS', '10000', false],
      ['OPERATION_CLEANUP_ENABLED', 'TRUE', true], ['OPERATION_CLEANUP_ENABLED', 'FALSE', true], ['OPERATION_CLEANUP_ENABLED', 'true', false], ['OPERATION_CLEANUP_ENABLED', '1', false],
      ['SERVER_LOGGING_LEVEL', '0', true], ['SERVER_LOGGING_LEVEL', '4', true], ['SERVER_LOGGING_LEVEL', '100', true], ['SERVER_LOGGING_LEVEL', '5', false],
      ['SERVER_CUSTOMIZED_LOGGING_LEVEL', 'ErrorsOnly', true], ['SERVER_CUSTOMIZED_LOGGING_LEVEL', '', false], ['SERVER_CUSTOMIZED_LOGGING_LEVEL', 'x'.repeat(129), false],
      ['SERVER_CUSTOMIZED_LOGGING_LEVEL', 'a\nb', false], ['SERVER_CUSTOMIZED_LOGGING_LEVEL', ' padded', false],
      ['DEFAULT_EXECUTION_MODE', '0', true], ['DEFAULT_EXECUTION_MODE', '1', true], ['DEFAULT_EXECUTION_MODE', '2', false],
      ['ENCRYPTION_ALGORITHM', 'AES_256', false], ['SCHEMA_VERSION', '8', false]
    ]
    expect(cases.filter(([name, value, expected]) => catalogPropertyAccepts(name, value) !== expected)).toEqual([])
  })

  it('validates Configure Catalog requests: writable properties named once, values they take, always a revision', () => {
    const request = (action: unknown, withRevision: string | null = revision) => ssisExecuteSchema.safeParse({ connectionId: uuid, requestId: uuid, action, ...withRevision === null ? {} : { revision: withRevision } }).success
    const configure = (items: { name: string; value: string }[]) => ({ verb: 'configureCatalog', properties: items })
    expect(request(configure([{ name: 'RETENTION_WINDOW', value: '90' }]))).toBe(true)
    expect(request(configure([{ name: 'RETENTION_WINDOW', value: '90' }]), null)).toBe(false)
    expect(request(configure([]))).toBe(false)
    expect(request(configure([{ name: 'RETENTION_WINDOW', value: '90' }, { name: 'RETENTION_WINDOW', value: '80' }]))).toBe(false)
    expect(request(configure([{ name: 'ENCRYPTION_ALGORITHM', value: 'AES_128' }]))).toBe(false)
    expect(request(configure([{ name: 'RETENTION_WINDOW', value: '4000' }]))).toBe(false)
    expect(request(configure(Array.from({ length: writableCatalogProperties.length + 1 }, () => ({ name: 'RETENTION_WINDOW', value: '1' }))))).toBe(false)
    expect(request({ verb: 'stopOperation', operationId: 42, properties: [] }, null)).toBe(false)
  })
})
