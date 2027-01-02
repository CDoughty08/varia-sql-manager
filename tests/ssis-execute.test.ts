import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { VariaApi } from '../src/shared/contracts'
import { fleetLimits } from '../src/shared/agent/fleet'
import {
  buildExecutePackageScript, isValidDumpEventCode, missingRequiredParameters, parameterOverrideKey, partitionExecuteParameters, resolveExecuteParameter,
  sensitiveScriptHeader, sensitiveValuePlaceholder
} from '../src/shared/ssis/execute-script'
import type { SsisExecutePackage, SsisPackageExecuteModel, SsisParameter } from '../src/shared/ssis/schema'
import { ssisExecuteSchema } from '../src/shared/ssis/schema'
import { ssisCatalogChips, ssisContainerChips, ssisPackageChips, serverChips } from '../src/shared/explorer/status'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { rowStatus } from '../src/renderer/src/explorer/ExplorerStatusService'
import { dataFlowsTable, timeline } from '../src/renderer/src/ssis/run-page'
import SsisExecutePackageView from '../src/renderer/src/ssis/SsisExecutePackage'
import { verifiedLaunch } from '../src/renderer/src/ssis/launch-outcome'
import { SsisExplorerStatusService, ssisExplorerProbe } from '../src/renderer/src/ssis/SsisExplorerStatusService'
import { executionLiveProbe } from '../src/renderer/src/ssis/SsisOperationsService'
import { SsisWatchedService, ssisWatchedProbe, watchedSsisText } from '../src/renderer/src/ssis/SsisWatchedService'
import type { LiveHandle, LiveSnapshot, LiveTable } from '../src/renderer/src/live/LiveService'
import type { LiveTick } from '../src/shared/live/schema'
import { deferred } from './fixtures/documents'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'
import { showInSeparateGroups } from './fixtures/ssis-split'

const param = (overrides: Partial<SsisParameter> & { readonly name: string }): SsisParameter => ({
  dataType: 'String',
  required: false,
  sensitive: false,
  valueSet: false,
  valueType: 'V',
  ...overrides
})

const sampleModel = (): SsisPackageExecuteModel => ({
  view: 'packageExecute',
  id: 1,
  folder: 'Finance',
  project: 'Warehouse',
  name: 'LoadSales.dtsx',
  entryPoint: true,
  auth: 'integrated',
  cloud: false,
  projectParameters: [
    param({ name: 'TargetEnv', valueSet: true, valueType: 'R', variable: 'EnvName', required: true }),
    param({ name: 'CM.WarehouseDB.ServerName', valueSet: true, valueType: 'V', value: 'sql-prod-01' }),
    param({ name: 'CM.WarehouseDB.Password', sensitive: true, valueSet: true, valueType: 'V' })
  ],
  packageParameters: [
    param({ name: 'BatchSize', dataType: 'Int32', designDefault: '5000' }),
    param({ name: 'ApiKey', sensitive: true, required: true }),
    param({ name: 'CM.StagingFlatFile.ConnectionString', designDefault: 'C:\\Drop\\sales.csv' })
  ],
  references: [
    { id: 10, type: 'R', environment: 'Prod', validationStatus: 'N' },
    { id: 11, type: 'A', folder: 'Shared', environment: 'QA', validationStatus: 'N' }
  ],
  environmentVariables: [
    { environmentFolder: 'Finance', environment: 'Prod', name: 'EnvName', type: 'String', sensitive: false, masked: false, value: 'Production' },
    { environmentFolder: 'Shared', environment: 'QA', name: 'EnvName', type: 'String', sensitive: false, masked: false, value: 'Staging' }
  ],
  customizedLoggingLevels: [{ name: 'AuditOnly', description: 'Errors and counts only' }],
  defaultLoggingLevel: 1,
  scaleOutSupported: true,
  scaleOutWorkers: 2,
  truncated: false
})

describe('Execute Package script & parameter helpers', () => {
  it('partitions CM.* connection manager parameters away from regular parameters', () => {
    const model = sampleModel()
    const { parameters, connectionManagers } = partitionExecuteParameters(model.projectParameters, model.packageParameters)
    expect(parameters.map(entry => `${entry.scope}:${entry.parameter.name}`)).toEqual(['project:TargetEnv', 'package:BatchSize', 'package:ApiKey'])
    expect(connectionManagers).toHaveLength(2)
    expect(connectionManagers[0]).toMatchObject({ name: 'WarehouseDB', objectType: 20, scope: 'project' })
    expect(connectionManagers[0].properties.map(p => p.propertyName)).toEqual(['ServerName', 'Password'])
    expect(connectionManagers[1]).toMatchObject({ name: 'StagingFlatFile', objectType: 30, scope: 'package' })
    expect(connectionManagers[1].properties.map(p => p.propertyName)).toEqual(['ConnectionString'])
  })

  it('shows an optional environment binding’s design default without an environment', () => {
    const bound = param({ name: 'BatchSize', valueSet: true, valueType: 'R', variable: 'Rows', designDefault: '5000', required: false })
    const resolve = (parameter: SsisParameter) => resolveExecuteParameter(parameter, undefined, undefined, 'Finance', [])
    expect(resolve(bound)).toMatchObject({ source: 'default', displayValue: '5000', sourceLabel: 'Design default (environment not chosen)', missingRequired: false })
    expect(resolve({ ...bound, sensitive: true, designDefault: undefined })).toMatchObject({
      source: 'default', masked: true, displayValue: '********', missingRequired: false
    })
    expect(resolve({ ...bound, required: true })).toMatchObject({ source: 'none', missingRequired: true })
    expect(resolve({ ...bound, designDefault: undefined })).toMatchObject({ source: 'none', sourceLabel: 'No design default (environment not chosen)' })
  })

  it('resolves overrides > environment > catalog > default > none and detects missing required parameters', () => {
    const model = sampleModel()
    // Without environment or overrides, both TargetEnv (env-bound required) and ApiKey (required) are missing.
    expect(missingRequiredParameters(model, undefined, {})).toEqual([{ objectType: 20, name: 'TargetEnv' }, { objectType: 30, name: 'ApiKey' }])
    // Selecting Prod environment resolves TargetEnv from Finance\Prod.
    expect(missingRequiredParameters(model, 10, {})).toEqual([{ objectType: 30, name: 'ApiKey' }])
    const envResolved = resolveExecuteParameter(model.projectParameters[0], undefined, model.references[0], model.folder, model.environmentVariables)
    expect(envResolved).toEqual({ source: 'environment', displayValue: 'Production', sourceLabel: 'Env: EnvName', missingRequired: false })
    // Providing a runtime override for ApiKey satisfies all required parameters and masks displayValue.
    const overrides = { [parameterOverrideKey(30, 'ApiKey')]: 'secret-123' }
    expect(missingRequiredParameters(model, 10, overrides)).toEqual([])
    const secretResolved = resolveExecuteParameter(model.packageParameters[1], 'secret-123', model.references[0], model.folder, model.environmentVariables)
    expect(secretResolved).toEqual({ source: 'override', displayValue: '********', sourceLabel: 'Set for this run', missingRequired: false })

    // Case-insensitive environment matching & missing variable detection.
    const ciResolved = resolveExecuteParameter(
      param({ name: 'TargetEnv', valueSet: true, valueType: 'R', variable: 'envname', required: true }),
      undefined,
      { environment: 'prod' },
      'FINANCE',
      model.environmentVariables
    )
    expect(ciResolved).toEqual({ source: 'environment', displayValue: 'Production', sourceLabel: 'Env: envname', missingRequired: false })
    const missingEnvVar = resolveExecuteParameter(
      param({ name: 'Ghost', valueSet: true, valueType: 'R', variable: 'DoesNotExist', required: true }),
      undefined,
      model.references[0],
      model.folder,
      model.environmentVariables
    )
    expect(missingEnvVar).toEqual({ source: 'none', displayValue: '', sourceLabel: 'Missing "DoesNotExist" in Prod', missingRequired: true })
  })

  it('shows a withheld environment value as masked, not as empty or missing, for sensitive and plain parameters', () => {
    const reference = { environment: 'Prod' }
    const variables = [{ environmentFolder: 'Finance', environment: 'Prod', name: 'Token', type: 'String', sensitive: false, masked: true }]
    for (const sensitive of [true, false]) {
      const bound = param({ name: 'Bound', sensitive, valueSet: true, valueType: 'R', variable: 'token', required: true })
      expect(resolveExecuteParameter(bound, undefined, reference, 'Finance', variables))
        .toEqual({ source: 'environment', displayValue: '********', sourceLabel: 'Env: token', missingRequired: false, masked: true })
      // The mask belongs to the environment's value, not to what the user types for this run.
      expect(resolveExecuteParameter(bound, 'typed', reference, 'Finance', variables).masked).toBeUndefined()
    }
  })

  it('generates valid SSMS-style T-SQL with DECLARE variables, commented SYNCHRONIZED and redacted sensitive values', () => {
    const action: SsisExecutePackage = {
      verb: 'executePackage',
      folder: "Fin'ance",
      project: 'Warehouse',
      package: 'LoadSales.dtsx',
      referenceId: 10,
      use32bit: true,
      runInScaleOut: true,
      useAnyWorker: false,
      retryCount: 2,
      loggingLevel: 100,
      customizedLoggingLevel: 'AuditOnly',
      dumpOnError: true,
      dumpOnEvent: true,
      dumpEventCode: '1073741824',
      parameters: [
        { objectType: 30, name: 'BatchSize', dataType: 'Int32', value: '2500' },
        { objectType: 30, name: 'Rate', dataType: 'Decimal', value: '123.456789012345' },
        { objectType: 30, name: 'BigUnsigned', dataType: 'UInt64', value: '9000000000' },
        { objectType: 30, name: 'ApiKey', dataType: 'String', value: 'super-secret-value', sensitive: true }
      ],
      propertyOverrides: [
        { path: '\\Package\\DFT.Properties[DefaultBufferMaxRows]', value: '50000', sensitive: false },
        { path: '\\Package.Variables[Token]', value: 'top-secret-prop', sensitive: true }
      ]
    }
    const script = buildExecutePackageScript(action)
    expect(script).toContain('EXEC [SSISDB].[catalog].[create_execution]')
    expect(script).toContain("@folder_name = N'Fin''ance'")
    expect(script).toContain('@use32bitruntime = 1')
    expect(script).toContain('@runinscaleout = 1')
    expect(script).toContain('@useanyworker = 0')
    expect(script).toContain('@reference_id = 10')
    // Valid T-SQL: typed sql_variant parameters are passed via DECLARE @var, NEVER inline CONVERT(...) in EXEC.
    expect(script).not.toMatch(/EXEC\b[^;\n]*\bCONVERT\s*\(/i)
    expect(script).toContain('DECLARE @var0 int = 2500;')
    expect(script).toContain("N'BatchSize', @parameter_value = @var0;")
    expect(script).toContain('DECLARE @var1 decimal(38, 12) = 123.456789012345;')
    expect(script).toContain('DECLARE @var2 bigint = 9000000000;')
    expect(script).toContain('DECLARE @logging_level smallint = 100; -- Custom')
    expect(script).toContain("N'LOGGING_LEVEL', @parameter_value = @logging_level;")
    expect(script).toContain("N'CUSTOMIZED_LOGGING_LEVEL', @parameter_value = N'AuditOnly';")
    expect(script).toContain('DECLARE @dump_on_error bit = 1;')
    expect(script).toContain("N'DUMP_ON_ERROR', @parameter_value = @dump_on_error;")
    expect(script).toContain('DECLARE @dump_on_event bit = 1;')
    expect(script).toContain("N'DUMP_ON_EVENT', @parameter_value = @dump_on_event;")
    expect(script).toContain("N'DUMP_EVENT_CODE', @parameter_value = N'1073741824';")
    expect(script).toContain('catalog].[set_execution_property_override_value]')
    expect(script).toContain('catalog].[start_execution]')
    expect(script).toContain('@retry_count = 2')
    // Sensitive values are NEVER emitted into the T-SQL script; unquoted <sensitive value> placeholders fail to parse unedited and a header comment explains why.
    expect(script).not.toContain('super-secret-value')
    expect(script).not.toContain('top-secret-prop')
    expect(script.startsWith(`${sensitiveScriptHeader}\n`)).toBe(true)
    expect(script).toContain(`@parameter_name = N'ApiKey', @parameter_value = ${sensitiveValuePlaceholder};`)
    expect(script).toContain(`@property_path = N'\\Package.Variables[Token]', @property_value = ${sensitiveValuePlaceholder}, @sensitive = 1;`)
    expect(script).not.toContain(`N'${sensitiveValuePlaceholder}'`)
    expect(script).not.toContain("N'/* sensitive")
    // A script with only a sensitive property override still includes the header; one with no sensitive values omits both header and placeholder.
    const propSensitiveOnly = buildExecutePackageScript({ ...action, parameters: [] })
    expect(propSensitiveOnly.startsWith(`${sensitiveScriptHeader}\n`)).toBe(true)
    expect(propSensitiveOnly).toContain(`@property_value = ${sensitiveValuePlaceholder}, @sensitive = 1;`)
    const nonSensitive = buildExecutePackageScript({
      ...action,
      parameters: action.parameters.filter(p => !p.sensitive),
      propertyOverrides: action.propertyOverrides.filter(o => !o.sensitive)
    })
    expect(nonSensitive).not.toContain(sensitiveScriptHeader)
    expect(nonSensitive).not.toContain(sensitiveValuePlaceholder)
    // Commented SYNCHRONIZED snippet is offered (like SSMS) using DECLARE + EXEC without running synchronously by default.
    expect(script).toContain('-- DECLARE @synchronized smallint = 1;')
    expect(script).toMatch(/-- EXEC \[SSISDB\]\.\[catalog\]\.\[set_execution_parameter_value\].*SYNCHRONIZED.*@synchronized/)
    // Malformed numeric override is safely quoted instead of raw-interpolated.
    const hostile = buildExecutePackageScript({ ...action, parameters: [{ objectType: 30, name: 'BatchSize', dataType: 'Int32', value: "0); DROP TABLE x; --" }] })
    expect(hostile).toContain("DECLARE @var0 int = N'0); DROP TABLE x; --';")
  })

  it('validates executePackage requests through ssisExecuteSchema', () => {
    const valid = ssisExecuteSchema.safeParse({
      connectionId: '11111111-1111-4111-8111-111111111111',
      requestId: '22222222-2222-4222-8222-222222222222',
      action: {
        verb: 'executePackage',
        folder: 'Finance',
        project: 'Warehouse',
        package: 'LoadSales.dtsx',
        use32bit: false,
        loggingLevel: 1,
        parameters: [{ objectType: 30, name: 'BatchSize', dataType: 'Int32', value: '500' }],
        propertyOverrides: [{ path: '\\Package.Properties[Name]', value: 'Load', sensitive: false }]
      }
    })
    expect(valid.success).toBe(true)

    const duplicateParams = ssisExecuteSchema.safeParse({
      connectionId: '11111111-1111-4111-8111-111111111111',
      requestId: '22222222-2222-4222-8222-222222222222',
      action: {
        verb: 'executePackage',
        folder: 'Finance',
        project: 'Warehouse',
        package: 'LoadSales.dtsx',
        use32bit: false,
        parameters: [
          { objectType: 30, name: 'BatchSize', dataType: 'Int32', value: '1' },
          { objectType: 30, name: 'batchsize', dataType: 'Int32', value: '2' }
        ],
        propertyOverrides: []
      }
    })
    expect(duplicateParams.success).toBe(false)

    const missingCustomName = ssisExecuteSchema.safeParse({
      connectionId: '11111111-1111-4111-8111-111111111111',
      requestId: '22222222-2222-4222-8222-222222222222',
      action: {
        verb: 'executePackage',
        folder: 'Finance',
        project: 'Warehouse',
        package: 'LoadSales.dtsx',
        use32bit: false,
        loggingLevel: 100,
        parameters: [],
        propertyOverrides: []
      }
    })
    expect(missingCustomName.success).toBe(false)

    const scaleOutNoWorker = ssisExecuteSchema.safeParse({
      connectionId: '11111111-1111-4111-8111-111111111111',
      requestId: '22222222-2222-4222-8222-222222222222',
      action: {
        verb: 'executePackage',
        folder: 'Finance',
        project: 'Warehouse',
        package: 'LoadSales.dtsx',
        use32bit: false,
        runInScaleOut: true,
        useAnyWorker: false,
        parameters: [],
        propertyOverrides: []
      }
    })
    expect(scaleOutNoWorker.success).toBe(false)

    // DUMP_EVENT_CODE accepts hex, negative HRESULTs, and semicolon-delimited lists, and rejects empty/oversized/malformed strings.
    expect(isValidDumpEventCode('0')).toBe(true)
    expect(isValidDumpEventCode('0xC0010001')).toBe(true)
    expect(isValidDumpEventCode('0xC0010001;0x80040E4D')).toBe(true)
    expect(isValidDumpEventCode('-1073676287; 1073741824')).toBe(true)
    expect(isValidDumpEventCode('')).toBe(false)
    expect(isValidDumpEventCode('0xC0010001;')).toBe(false)
    expect(isValidDumpEventCode('not-a-code')).toBe(false)
    expect(isValidDumpEventCode('0'.repeat(257))).toBe(false)
  })
})

describe('Object Explorer SSIS chips & run page helpers', () => {
  it('builds consistent SSIS chips across server, catalog, container and package nodes', () => {
    expect(serverChips(undefined, undefined, 2).map(c => c.label)).toEqual(['2 SSIS running'])
    expect(ssisCatalogChips(2, 1, 0).map(c => c.label)).toEqual(['2 running', '1 stopping'])
    expect(ssisCatalogChips(0, 0, 0)).toEqual([])
    expect(ssisContainerChips(1, 0, 'Finance').map(c => c.label)).toEqual(['1 running'])
    expect(ssisContainerChips(0, 1, 'Finance').map(c => c.label)).toEqual(['Stopping'])
    expect(ssisPackageChips({ folder: 'F', project: 'P', package: 'A.dtsx', status: 2, executionId: 42, tasksDone: 1, tasksTotal: 4, lastFailed: false })[0])
      .toMatchObject({ tone: 'running', label: 'Running · task 2/4' })
    expect(ssisPackageChips({ folder: 'F', project: 'P', package: 'A.dtsx', status: 5, executionId: 43, tasksDone: 0, tasksTotal: 0, lastFailed: false })[0])
      .toMatchObject({ tone: 'running', label: 'Pending' })
    expect(ssisPackageChips({ folder: 'F', project: 'P', package: 'A.dtsx', status: 8, executionId: 44, tasksDone: 0, tasksTotal: 0, lastFailed: false })[0])
      .toMatchObject({ tone: 'warning', label: 'Stopping' })
    expect(ssisPackageChips({ folder: 'F', project: 'P', package: 'A.dtsx', status: 0, executionId: 41, tasksDone: 0, tasksTotal: 0, lastFailed: true })[0])
      .toMatchObject({ tone: 'critical', label: 'Failed' })
    expect(ssisPackageChips({ folder: 'F', project: 'P', package: 'A.dtsx', status: 0, executionId: 0, tasksDone: 0, tasksTotal: 0, lastFailed: false })).toEqual([])
  })

  it('formats live running tasks with percentComplete and builds Data Flows table', () => {
    const rows = timeline({
      overview: {
        id: 77, folder: 'F', project: 'P', package: 'Load.dtsx', status: 2,
        started: '2026-05-01T10:00:00Z', now: '2026-05-01T10:00:30Z',
        executedAs: 'DOMAIN\\user', caller: 'DOMAIN\\user', use32bit: false
      },
      tasks: [
        { path: '\\Package\\Stage', name: 'Stage', started: '2026-05-01T10:00:00Z', ended: '2026-05-01T10:00:10Z', durationMs: 10_000, runs: 1, failed: false },
        { path: '\\Package\\Load', name: 'Load', started: '2026-05-01T10:00:10Z', runs: 0, failed: false, running: true, percentComplete: 64 }
      ]
    })
    expect(rows[1]).toMatchObject({ name: 'Load', running: true, percentComplete: 64, delta: '64 %', duration: '00:00:20' })

    const flows = dataFlowsTable([
      { task: 'DFT Load', path: 'Src -> Dest', sourceComponent: 'OLE DB Source', destinationComponent: 'OLE DB Destination', rowsSent: 125000, buffers: 14 }
    ])
    expect(flows.columns.map(c => c.name)).toEqual(['Task', 'Data flow path', 'Source', 'Destination', 'Rows written', 'Buffers'])
    expect(flows.rows).toEqual([['DFT Load', 'Src -> Dest', 'OLE DB Source', 'OLE DB Destination', '125000', '14']])

    expect(watchedSsisText({
      key: 'k', connectionId: 'c', server: 'srv', label: 'srv', executionId: 77, folder: 'F', project: 'P', package: 'Load.dtsx',
      phase: 'running', status: 2, elapsedSec: 75, errors: 0, warnings: 0, tasksDone: 2, tasksTotal: 5
    })).toBe('SSIS: Load · Running (2/5) · 00:01:15')
  })
})

describe('Execute Package single-use launch', () => {
  async function ready() {
    const fixture = workbenchFixture({ settings: { 'ssisStudio.enabled': true } })
    fixture.api.push(readyBackend())
    const connection = connectionInfo('single-use')
    fixture.connect(connection)
    const target = { connectionId: connection.id, folder: 'Finance', project: 'Warehouse', package: 'LoadSales.dtsx' }
    const model = { ...sampleModel(), projectParameters: [], packageParameters: [] }
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model, elapsedMs: 1 } })
    const service = fixture.ssisExecute
    const id = service.open(target)
    await vi.waitFor(() => expect(service.canExecute(id)).toBe(true))
    return { fixture, service, target, id }
  }

  const success = { ok: true, value: { startDisposition: 'started', steps: [{ status: 'done', title: 'Start' }], executionId: 42, elapsedMs: 1 } } as const
  const uncertain = { ok: true, value: {
    startDisposition: 'unknown', startSettled: true, executionId: 42, elapsedMs: 1,
    steps: [{ title: 'Create', status: 'done' }, { title: 'Start', status: 'cancelled' }],
    error: { code: 'CANCELLED', message: 'Start canceled.', retryable: false }
  } } as const

  it('checks at most one pass of pending package names at capacity and refuses another write', async () => {
    const { fixture, service, target, id } = await ready()
    let comparisons = 0
    // Seed value-free receipts instead of sending 10,000 launches. Count comparisons, not wall-clock time.
    for (let i = 0; i < fleetLimits.maxGridRows; i++) {
      const requestId = String(i)
      service['launches'].set(requestId, {
        ...target, requestId, generation: 1, serverLabel: 'Server', openLiveMonitor: false,
        get package() { comparisons++; return `Other-${i}.dtsx` }
      })
    }
    expect(service.canExecute(id)).toBe(true)
    expect(comparisons).toBeLessThanOrEqual(fleetLimits.maxGridRows)
    await service.execute(id)
    expect(fixture.api.executeSsis).not.toHaveBeenCalled()
    expect(fixture.notifications.getSnapshot().visible.at(-1)?.actions?.[0].label).toBe('Review starts')
    fixture.dispose()
  })

  it('accepts repeated Re-run prefills until a user edit protects the draft', async () => {
    const { fixture, service, id, target } = await ready()
    const revision = service.revision(id)
    for (const loggingLevel of [2, 3, 1]) {
      expect(service.open(target, { loggingLevel })).toBe(id)
      await vi.waitFor(() => expect(service.canExecute(id)).toBe(true))
      expect(service.get(id)?.draft.loggingLevel).toBe(loggingLevel)
      expect(service.revision(id)).toBe(revision)
    }
    service.updateDraft(id, { loggingLevel: 3 })
    expect(service.revision(id)).toBeGreaterThan(revision)
    service.open(target, { loggingLevel: 2 })
    expect(service.get(id)?.draft.loggingLevel).toBe(3)
    fixture.dispose()
  })

  it('does not veto closing a dirty query when a background package description finishes', async () => {
    const fixture = workbenchFixture({ settings: { 'environment.documents.hotExit': false } })
    fixture.api.push(readyBackend())
    const connection = connectionInfo('close-during-describe')
    fixture.connect(connection)
    const description = deferred<Awaited<ReturnType<VariaApi['describeSsis']>>>()
    fixture.api.describeSsis.mockReturnValueOnce(description.promise)
    const id = fixture.ssisExecute.open({ connectionId: connection.id, folder: 'F', project: 'P', package: 'Load.dtsx' })
    const revision = fixture.ssisExecute.revision(id)
    const query = fixture.documents.newQuery()
    fixture.model(query.id).edit('SELECT 1')
    const answer = deferred<Awaited<ReturnType<VariaApi['confirmClose']>>>()
    fixture.api.confirmClose.mockReturnValueOnce(answer.promise)
    const closing = fixture.files.closeWindow(async () => {})
    await vi.waitFor(() => expect(fixture.api.confirmClose).toHaveBeenCalledOnce())
    description.resolve({ ok: true, value: { model: { ...sampleModel(), defaultLoggingLevel: 3 }, elapsedMs: 1 } })
    await vi.waitFor(() => expect(fixture.ssisExecute.get(id)?.draft.loggingLevel).toBe(3))
    expect(fixture.ssisExecute.revision(id)).toBe(revision)
    answer.resolve({ ok: true, value: 'discard' })
    await closing
    expect(fixture.api.closeWindow).toHaveBeenCalledOnce()
    fixture.dispose()
  })

  it('shows a neutral cancellation only for an explicitly stopped, definitely refused request', async () => {
    const { fixture, service, id } = await ready()
    fixture.api.executeSsis.mockResolvedValue({ ok: true, value: { ...uncertain.value, startDisposition: 'notStarted', startSettled: undefined } })
    const start = service.execute(id)
    service.stop(id)
    await start
    expect(service.canExecute(id)).toBe(true)
    expect(fixture.notifications.getSnapshot().visible.at(-1)?.severity).toBe('info')
    const workbench = { ...fixture, platform: 'win32' } as unknown as Workbench
    expect(renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench, children: createElement(SsisExecutePackageView, { documentId: id })
    }))).toContain('Start canceled')
    await service.execute(id)
    expect(fixture.notifications.getSnapshot().visible.at(-1)?.severity).toBe('error')
    fixture.dispose()
  })

  it('warns about an unconfirmed background launch and returns to the correct form on request', async () => {
    const { fixture, service, id } = await ready()
    fixture.api.executeSsis.mockResolvedValueOnce(uncertain)
    const start = service.execute(id)
    const other = fixture.documents.newQuery()
    await start
    expect(fixture.documents.active?.id).toBe(other.id)
    const notice = fixture.notifications.getSnapshot().visible.at(-1)!
    expect(notice).toMatchObject({ severity: 'warning', message: expect.stringContaining('#42') })
    expect(notice.actions?.[0].label).toBe('Review start')
    fixture.workspace.switchTo('ssis')
    notice.actions![0].run()
    expect(fixture.workspace.active).toBe('sql')
    expect(fixture.documents.active?.id).toBe(id)
    expect(service.get(id)?.unconfirmed?.executionId).toBe(42)
    const workbench = { ...fixture, platform: 'win32' } as unknown as Workbench
    expect(renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench, children: createElement(SsisExecutePackageView, { documentId: id })
    }))).toContain(uncertain.value.error.message)
    service.prepareAnother(id, service.get(id)!.unconfirmed!.requestId)
    expect(fixture.notifications.getSnapshot().visible).not.toContainEqual(notice)
    fixture.dispose()
  })

  it('dismisses the background warning when a manual check opens the confirmed run', async () => {
    const { fixture, service, target, id } = await ready()
    fixture.api.executeSsis.mockResolvedValueOnce(uncertain)
    const start = service.execute(id)
    fixture.documents.newQuery()
    await start
    const warning = fixture.notifications.getSnapshot().visible.at(-1)!
    expect(warning.actions?.[0].label).toBe('Review start')
    fixture.documents.activate(id)
    fixture.api.executionSsis.mockResolvedValueOnce({ ok: true, value: { elapsedMs: 1, verification: {
      ...target, id: 42, status: 2, started: '2026-05-01T10:00:00Z', now: '2026-05-01T10:00:01Z',
      executedAs: 'sa', caller: 'sa', use32bit: false
    } } })
    await service.verifyStart(id)
    expect(fixture.notifications.getSnapshot().visible).not.toContainEqual(warning)
    expect(fixture.documents.active?.kind).toBe('ssisOperations')
    fixture.dispose()
  })

  it('restores the draft after Cancel start request only with a settled start and a matching Created row with no start or end', async () => {
    const { fixture, service, target, id } = await ready()
    const { api } = fixture
    service.updateDraft(id, { loggingLevel: 3, overrides: { password: 'keep-this' } })
    const draft = service.get(id)!.draft
    api.executeSsis.mockResolvedValueOnce(uncertain)
    const start = service.execute(id)
    service.stop(id)
    expect(api.cancelSsis).toHaveBeenCalledWith([api.executeSsis.mock.calls[0][0].requestId])
    await start
    expect(service.canExecute(id)).toBe(false)
    const record = {
      ...target, id: 42, status: 1, now: '2026-05-01T10:00:01Z', executedAs: 'sa', caller: 'sa', use32bit: false
    }
    for (const change of [{ id: 41 }, { project: 'Other' }, { status: 5 }, { started: record.now }, { ended: record.now }]) {
      api.executionSsis.mockResolvedValueOnce({ ok: true, value: { verification: { ...record, ...change }, elapsedMs: 1 } })
      await service.verifyStart(id)
      expect(service.canExecute(id)).toBe(false)
    }
    api.executionSsis.mockResolvedValueOnce({ ok: true, value: { verification: record, elapsedMs: 1 } })
    await service.verifyStart(id)
    expect(service.canExecute(id)).toBe(true)
    expect(service.get(id)?.draft).toEqual(draft)
    expect(service.get(id)?.unconfirmed).toBeUndefined()
    expect(fixture.ssisWatched.getSnapshot().runs).toHaveLength(0)
    expect(api.executeSsis).toHaveBeenCalledOnce()
    fixture.dispose()
  })

  it('distinguishes a failed launch from a confirmed start only on a complete matching failure record', () => {
    const target = { connectionId: 'server', folder: 'Finance', project: 'Warehouse', package: 'LoadSales.dtsx' }
    const record = {
      ...target, id: 42, status: 4, started: '2026-05-01T10:00:00Z', ended: '2026-05-01T10:00:01Z',
      now: '2026-05-01T10:00:02Z', executedAs: 'sa', caller: 'sa', use32bit: false
    }
    expect(verifiedLaunch(target, 42, record)).toBe('failed')
    for (const change of [{ folder: 'Other' }, { id: 41 }, { started: undefined }, { ended: undefined }, { ended: 'bad' }, { ended: '2026-05-01T09:59:59Z' }]) {
      expect(verifiedLaunch(target, 42, { ...record, ...change })).toBeUndefined()
    }
  })

  it('keeps the failed receipt and values until Edit values, without watching or resubmitting', async () => {
    const { fixture, service, id, target } = await ready()
    const { api } = fixture
    service.updateDraft(id, { loggingLevel: 3, overrides: { password: 'keep-this' } })
    const draft = service.get(id)!.draft
    api.executeSsis.mockResolvedValueOnce(uncertain)
    await service.execute(id)
    const requestId = service.get(id)!.unconfirmed!.requestId
    api.executionSsis.mockResolvedValueOnce({ ok: true, value: { elapsedMs: 1, verification: {
      ...target, id: 42, status: 4, started: '2026-05-01T10:00:00Z', ended: '2026-05-01T10:00:01Z',
      now: '2026-05-01T10:00:02Z', executedAs: 'sa', caller: 'sa', use32bit: false
    } } })
    await service.verifyStart(id)
    expect(service.get(id)?.unconfirmed).toEqual({ requestId, executionId: 42, failed: true })
    expect(service.get(id)?.draft).toEqual(draft)
    expect(service.canExecute(id)).toBe(false)
    const workbench = { ...fixture, platform: 'win32' } as unknown as Workbench
    const markup = renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench, children: createElement(SsisExecutePackageView, { documentId: id })
    }))
    expect(markup).toContain('Execution #42 ended (Failed)')
    expect(markup).toContain('>Edit values<')
    expect(markup).not.toMatch(/Prepare another|Start unconfirmed|keep-this/)
    await service.execute(id)
    await service.verifyStart(id)
    expect(api.executionSsis).toHaveBeenCalledOnce()
    expect(fixture.ssisWatched.getSnapshot().runs).toHaveLength(0)
    expect(fixture.documents.active?.kind).not.toBe('ssisOperations')
    service.prepareAnother(id, requestId)
    expect(service.canExecute(id)).toBe(true)
    expect(service.get(id)?.draft).toEqual(draft)
    expect(api.executeSsis).toHaveBeenCalledOnce()
    fixture.dispose()
  })

  it.each([
    { startSettled: undefined }, { startSettled: false }, { startSettled: 'true' as never },
    { startDisposition: 'notStarted' as const },
    { ...success.value, error: undefined },
    { steps: [uncertain.value.steps[1]] },
    { error: { ...uncertain.value.error, retryable: true } },
    { error: { ...uncertain.value.error, code: 'CONNECTION_LOST' as const } },
    { error: { ...uncertain.value.error, code: 'TIMEOUT' as const } },
    { steps: success.value.steps }, { steps: [...uncertain.value.steps, ...uncertain.value.steps] }
  ])('keeps a Created row locked without reliable settlement evidence (%o)', async change => {
    const { fixture, service, target, id } = await ready()
    fixture.api.executeSsis.mockResolvedValueOnce({ ok: true, value: { ...uncertain.value, ...change } })
    await service.execute(id)
    const record = {
      ...target, id: 42, status: 1, now: '2026-05-01T10:00:01Z', executedAs: 'sa', caller: 'sa', use32bit: false
    }
    fixture.api.executionSsis.mockResolvedValueOnce({ ok: true, value: { verification: record, elapsedMs: 1 } })
    await service.verifyStart(id)
    expect(service.get(id)?.unconfirmed?.checked).toBe(true)
    await service.execute(id)
    expect(fixture.api.executeSsis).toHaveBeenCalledOnce()
    fixture.dispose()
  })

  it('blocks stale settings after a failed refresh and never substitutes Prod for a removed QA reference', async () => {
    const { fixture, service, id } = await ready()
    const model = service.get(id)!.model!
    service.updateDraft(id, { useEnvironment: true, referenceId: 11 })
    fixture.api.describeSsis.mockResolvedValueOnce({ ok: false, error: 'timeout' })
    service.refresh(id)
    await vi.waitFor(() => expect(service.get(id)?.error).toBeDefined())
    expect(service.canExecute(id)).toBe(false)
    const workbench = { ...fixture, platform: 'win32' } as unknown as Workbench
    const staleMarkup = renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench, children: createElement(SsisExecutePackageView, { documentId: id })
    }))
    expect(staleMarkup).toMatch(/<span class="stale-badge" data-stale="">.*<span>Stale since \d\d:\d\d:\d\d<\/span><\/span>/)
    expect(staleMarkup).not.toContain('>Failed<')
    fixture.api.describeSsis.mockResolvedValueOnce({ ok: true, value: {
      model: { ...model, references: model.references.slice(0, 1) }, elapsedMs: 1
    } })
    service.refresh(id)
    await vi.waitFor(() => expect(service.get(id)?.loading).toBe(false))
    expect(service.get(id)?.draft).toMatchObject({ useEnvironment: true, referenceId: null })
    expect(service.canExecute(id)).toBe(false)
    expect(service.scriptText(id)).toBe('')
    await service.deliverScript(id, 'clipboard')
    expect(fixture.api.writeClipboardText).not.toHaveBeenCalled()
    expect(await service.savePreset(id, 'QA')).toBe(false)
    expect(fixture.api.saveSsisExecutePreset).not.toHaveBeenCalled()
    service.updateDraft(id, { referenceId: 10 })
    expect(service.canExecute(id)).toBe(true)
    fixture.dispose()
  })

  it('shows warning Not loaded when Execute Package initial read fails, and keeps critical Start failed for execute errors', async () => {
    const fixture = workbenchFixture()
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const timedOut = 'The SQL backend did not answer within 50 seconds'
    fixture.api.describeSsis.mockResolvedValueOnce({ ok: false, code: 'TIMEOUT', error: timedOut })
    const service = fixture.ssisExecute
    const id = service.open({ connectionId: 'c1', folder: 'Finance', project: 'Loads', package: 'Daily.dtsx' })
    await vi.waitFor(() => expect(service.get(id)?.error).toBeDefined())
    const workbench = { ...fixture, platform: 'win32' } as unknown as Workbench
    const notLoadedMarkup = renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench, children: createElement(SsisExecutePackageView, { documentId: id })
    }))
    expect(notLoadedMarkup).toMatch(new RegExp(`<span class="status-pill" data-tone="warning" title="${timedOut}">.*?<span class="status-pill-label">Not loaded</span></span>`))
    expect(notLoadedMarkup).not.toContain('>Failed<')

    // Once loaded, a definite start refusal still shows critical Start failed.
    fixture.api.describeSsis.mockResolvedValueOnce({ ok: true, value: { model: { ...sampleModel(), projectParameters: [], packageParameters: [] }, elapsedMs: 1 } })
    service.refresh(id)
    await vi.waitFor(() => expect(service.get(id)?.model).toBeDefined())
    fixture.api.executeSsis.mockResolvedValueOnce({ ok: true, value: { steps: [], elapsedMs: 1, startDisposition: 'notStarted', error: { code: 'PERMISSION_DENIED', message: 'Access denied.', retryable: false } } })
    await service.execute(id)
    const startFailedMarkup = renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench, children: createElement(SsisExecutePackageView, { documentId: id })
    }))
    expect(startFailedMarkup).toMatch(/<span class="status-pill" data-tone="critical" title="Access denied\.">.*?<span class="status-pill-label">Start failed<\/span><\/span>/)
    fixture.dispose()
  })

  it('preserves a late acknowledgment without stealing focus after the form was forcibly closed', async () => {
    const { fixture, service, target, id } = await ready()
    let finish!: (value: typeof success) => void
    fixture.api.executeSsis.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const first = service.execute(id)
    await fixture.documents.close(id)
    const active = fixture.documents.getSnapshot().activeId
    finish(success)
    await first
    expect(fixture.documents.getSnapshot().activeId).toBe(active)
    expect(fixture.ssisWatched.getSnapshot().runs[0]?.executionId).toBe(42)
    expect(fixture.notifications.getSnapshot().visible.at(-1)?.actions?.[0].label).toBe('View run')
    expect(service.get(service.open(target))?.unconfirmed).toBeUndefined()
    fixture.dispose()
  })

  it('locks malformed results and recovers from a verification exception without resubmitting', async () => {
    const { fixture, service, id } = await ready()
    fixture.api.executeSsis.mockResolvedValue({ ok: true, value: { ...success.value, startDisposition: 'notStarted', error: {} as never } })
    await service.execute(id)
    fixture.api.executionSsis.mockImplementation(() => { throw new Error('offline') })
    await service.verifyStart(id)
    expect(service.get(id)?.unconfirmed).toMatchObject({ executionId: 42, checked: true, checking: false })
    await service.execute(id)
    expect(fixture.api.executeSsis).toHaveBeenCalledTimes(1)
    fixture.dispose()
  })

  it.each(['off', 'moved'])('watches once without stealing focus (%s), protects edits and refuses duplicate commands', async mode => {
    const { fixture, service, target, id } = await ready()
    const { api, documents, commands } = fixture
    service.updateDraft(id, { openLiveMonitor: mode !== 'off', loggingLevel: 3 })
    expect(service.open(target, { loggingLevel: 1 })).toBe(id)
    expect(service.get(id)?.draft.loggingLevel).toBe(3)
    await documents.runTask(() => service.execute(id))
    expect(api.executeSsis).not.toHaveBeenCalled()
    api.executeSsis.mockResolvedValue(success)
    const first = service.execute(id)
    expect(service.canClose(id)).toBeTruthy()
    expect(commands.isEnabled('ssis.runExecutePackage', { tabId: id })).toBe(false)
    const again = service.execute(id)
    service.updateDraft(id, { loggingLevel: 2 })
    expect(service.open(target, { loggingLevel: 1 })).toBe(id)
    expect(service.get(id)?.draft.loggingLevel).toBe(3)
    const other = mode === 'moved' ? documents.newQuery() : undefined
    await Promise.all([first, again])
    expect(api.executeSsis).toHaveBeenCalledTimes(1)
    expect(documents.get(id)).toBeUndefined()
    if (other) expect(documents.active?.id).toBe(other.id)
    expect(fixture.ssisWatched.getSnapshot().runs.map(run => run.executionId)).toEqual([42])
    expect(fixture.notifications.getSnapshot().visible.at(-1)?.actions?.[0].label).toBe('View run')
    expect(fixture.workspace.switchTo('ssis')).toBe(true)
    fixture.notifications.getSnapshot().visible.at(-1)!.actions![0].run()
    expect(fixture.workspace.active).toBe('sql')
    expect(documents.active?.kind).toBe('ssisExecution')
    const next = service.open(target)
    await vi.waitFor(() => expect(service.canExecute(next)).toBe(true))
    const workbench = { ...fixture, platform: 'win32' } as unknown as Workbench
    expect(renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench, children: createElement(SsisExecutePackageView, { documentId: next })
    }))).toContain('Start Another Execution')
    fixture.dispose()
  })

  it('treats a missing disposition as unknown and verifies only a committed matching run with a start time', async () => {
    const { fixture, service, target, id: original } = await ready()
    const { api } = fixture
    api.executeSsis.mockResolvedValue({ ok: true, value: { steps: [], executionId: 42, elapsedMs: 1 } })
    service.updateDraft(original, { openLiveMonitor: false })
    await service.execute(original)
    const workbench = { ...fixture, platform: 'win32' } as unknown as Workbench
    const receipt = renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench, children: createElement(SsisExecutePackageView, { documentId: original })
    }))
    expect(receipt).toContain('The package may have started.')
    expect(receipt).not.toContain(service.get(original)!.executeError!.message)
    await fixture.files.close(original)
    const id = service.open(target)
    const record = {
      ...target, id: 42, status: 2, started: '2026-05-01T10:00:00Z', now: '2026-05-01T10:00:01Z',
      executedAs: 'sa', caller: 'sa', use32bit: false
    }
    for (const change of [{ package: 'other' }, { id: 41 }, { started: undefined }, { status: 1 }, { status: 5 }]) {
      api.executionSsis.mockResolvedValueOnce({ ok: true, value: { verification: { ...record, ...change }, elapsedMs: 1 } })
      await service.verifyStart(id)
      expect(service.get(id)?.unconfirmed?.checked).toBe(true)
      expect(service.canExecute(id)).toBe(false)
      expect(service.scriptText(id)).toBe('')
      await service.execute(id)
      expect(fixture.ssisWatched.getSnapshot().runs).toHaveLength(0)
    }
    api.executionSsis.mockResolvedValueOnce({ ok: true, value: { verification: record, elapsedMs: 1 } })
    await service.verifyStart(id)
    expect(api.executionSsis).toHaveBeenLastCalledWith({
      connectionId: target.connectionId, executionId: 42, requestId: expect.any(String), verifyStart: true
    })
    expect(api.executeSsis).toHaveBeenCalledTimes(1)
    expect(service.get(id)).toBeUndefined()
    expect(fixture.ssisWatched.getSnapshot().runs[0]?.executionId).toBe(42)
    expect(fixture.documents.active?.kind).not.toBe('ssisOperations')
    fixture.dispose()
  })

  it('keeps the guard across forced closure and isolates a detached completion from a deliberately fresh draft', async () => {
    const { fixture, service, target, id } = await ready()
    const { api, files, documents } = fixture
    let finish!: (value: typeof success) => void
    api.executeSsis.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    service.updateDraft(id, { overrides: { sensitive: 'secret-value' } })
    const first = service.execute(id)
    await files.close(id)
    expect(documents.get(id)).toBeDefined()
    service.stop(id)
    service.leaveUnconfirmed(id)
    expect(service.canClose(id)).toBeUndefined()
    await files.close(id)
    const next = service.open(target, { overrides: { sensitive: 'prefill' } })
    expect(next).not.toBe(id)
    const receipt = service.get(next)?.unconfirmed
    expect(receipt).toBeDefined()
    expect(service.canExecute(next)).toBe(false)
    expect(JSON.stringify(service.getSnapshot())).not.toContain('secret-value')
    service.prepareAnother(next, receipt!.requestId)
    await vi.waitFor(() => expect(service.canExecute(next)).toBe(true))
    expect(service.get(next)?.draft.overrides).toEqual({})
    finish(success)
    await first
    expect(service.canExecute(next)).toBe(true)
    expect(documents.active?.id).toBe(next)
    expect(fixture.ssisWatched.getSnapshot().runs.map(run => run.executionId)).toEqual([42])
    const notice = fixture.notifications.getSnapshot().visible.at(-1)!
    expect(notice).toMatchObject({ severity: 'success', message: expect.stringContaining('#42') })
    expect(notice.actions?.[0].label).toBe('View run')
    expect(api.executeSsis).toHaveBeenCalledTimes(1)
    fixture.dispose()
  })

  it('reports an earlier unconfirmed ID without attributing a watch or mutating the replacement form', async () => {
    const { fixture, service, id } = await ready()
    const reply = deferred<typeof uncertain>()
    fixture.api.executeSsis.mockReturnValueOnce(reply.promise)
    const first = service.execute(id)
    service.stop(id)
    service.leaveUnconfirmed(id)
    service.prepareAnother(id, service.get(id)!.unconfirmed!.requestId)
    await vi.waitFor(() => expect(service.canExecute(id)).toBe(true))
    service.updateDraft(id, { loggingLevel: 3 })
    reply.resolve(uncertain)
    await first
    expect(service.get(id)?.draft.loggingLevel).toBe(3)
    expect(service.canExecute(id)).toBe(true)
    expect(fixture.documents.active?.id).toBe(id)
    expect(fixture.ssisWatched.getSnapshot().runs).toHaveLength(0)
    const notice = fixture.notifications.getSnapshot().visible.at(-1)!
    expect(notice).toMatchObject({ severity: 'warning', message: expect.stringContaining('#42') })
    expect(notice.actions?.[0].label).toBe('View run')
    notice.actions![0].run()
    expect(fixture.documents.active?.kind).toBe('ssisExecution')
    expect(fixture.operations.get(fixture.documents.active!.id)?.fixedExecutionId).toBe(42)
    fixture.dispose()
  })

  it('keeps a consumed read-only receipt if the form cannot close', async () => {
    const { fixture, service, id } = await ready()
    vi.spyOn(fixture.files, 'close').mockResolvedValue(undefined)
    fixture.api.executeSsis.mockResolvedValue(success)
    service.updateDraft(id, { openLiveMonitor: false, overrides: { sensitive: 'secret-value' } })
    await service.execute(id)
    await service.execute(id)
    expect(service.get(id)?.lastExecutionId).toBe(42)
    expect(service.canRefresh(id)).toBe(false)
    expect(service.scriptText(id)).toBe('')
    expect(JSON.stringify(service.getSnapshot())).not.toContain('secret-value')
    expect(fixture.api.executeSsis).toHaveBeenCalledTimes(1)
    fixture.dispose()
  })

  it.each(['same', 'coalesced'])('keeps the guard through disconnect, %s target reconnect and reopening', async mode => {
    const fixture = workbenchFixture()
    fixture.api.push(readyBackend())
    const { api, ssisExecute: service, connections, targets } = fixture
    const accept = (targetId: string, handleId: string, generation: number) => {
      const attempt = connections.beginConnect(connectionOptions, generation, targetId)!
      const auth = { principal: { provider: 'sqlserver', authentication: 'sql', id: 'reader' } } as const
      expect(connections.accept(connectionInfo(handleId, generation), connectionOptions, targetId, auth, attempt).status).toBe('accepted')
    }
    const from = crypto.randomUUID(), to = mode === 'same' ? from : crypto.randomUUID()
    const original = crypto.randomUUID(), next = crypto.randomUUID()
    accept(from, original, 1)
    const target = { connectionId: original, folder: 'Finance', project: 'Warehouse', package: 'LoadSales.dtsx' }
    const model = { ...sampleModel(), projectParameters: [], packageParameters: [] }
    api.describeSsis.mockResolvedValue({ ok: true, value: { model, elapsedMs: 1 } })
    const id = service.open(target)
    await vi.waitFor(() => expect(service.canExecute(id)).toBe(true))
    const reply = deferred<typeof uncertain>()
    api.executeSsis.mockReturnValueOnce(reply.promise)
    const first = service.execute(id)
    const requestId = api.executeSsis.mock.calls[0][0].requestId
    fixture.documents.newQuery()
    connections.markLostBefore(2)
    expect(service.get(id)?.unconfirmed).toEqual({ requestId })
    const warning = fixture.notifications.getSnapshot().visible.at(-1)!
    expect(warning).toMatchObject({ severity: 'warning', message: expect.stringContaining('LoadSales.dtsx') })
    expect(warning.actions?.[0].label).toBe('Review start')
    targets.detached(from, { id: original, generation: 1 })
    accept(to, next, 2)
    if (mode === 'same') targets.attachTarget(to, next, true)
    else targets.coalesceTarget(from, to, next, true)
    expect(service.get(id)).toMatchObject({ connectionId: next, disconnected: false, unconfirmed: { requestId } })
    expect(service.canExecute(id)).toBe(false)
    await service.execute(id)
    await fixture.files.close(id)
    const reopened = service.open({ ...target, connectionId: next })
    expect(reopened).not.toBe(id)
    expect(service.get(reopened)?.unconfirmed).toEqual({ requestId })
    expect(service.canExecute(reopened)).toBe(false)
    await service.execute(reopened)
    expect(api.executeSsis).toHaveBeenCalledOnce()
    reply.resolve(uncertain)
    await first
    expect(service.get(reopened)?.unconfirmed).toEqual({ requestId, executionId: 42 })
    expect(fixture.ssisWatched.getSnapshot().runs).toHaveLength(0)
    fixture.dispose()
  })
})

describe('SsisExecutePackageService & SsisWatchedService', () => {
  it('loads packageExecute, blocks Execute while required parameters are missing, executes, and notifies watcher + Operations', async () => {
    const fixture = workbenchFixture()
    fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true })
    fixture.api.push(readyBackend())
    const conn = connectionInfo('srv-ssis')
    fixture.connect(conn)
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model: sampleModel(), elapsedMs: 12 } })
    fixture.api.executeSsis.mockResolvedValue({ ok: true, value: { startDisposition: 'started', steps: [{ title: 'Start the execution', status: 'done' }], executionId: 901, elapsedMs: 40 } })
    fixture.api.executionSsis.mockResolvedValue({
      ok: true,
      value: {
        model: {
          overview: { id: 901, folder: 'Finance', project: 'Warehouse', package: 'LoadSales.dtsx', status: 2, started: '2026-05-01T10:00:00Z', now: '2026-05-01T10:00:01Z', executedAs: 'sa', caller: 'sa', use32bit: false },
          counts: [], messages: [], truncated: false, tasks: [], tasksTruncated: false, parameters: [], runs: [], dataFlows: []
        },
        elapsedMs: 5
      }
    })

    const docId = fixture.ssisExecute.open({ connectionId: conn.id, folder: 'Finance', project: 'Warehouse', package: 'LoadSales.dtsx' })
    await vi.waitFor(() => expect(fixture.ssisExecute.get(docId)?.model?.view).toBe('packageExecute'))
    // Still blocked by missing TargetEnv + ApiKey.
    expect(fixture.ssisExecute.canExecute(docId)).toBe(false)

    // Enable Prod environment + provide ApiKey override.
    fixture.ssisExecute.updateDraft(docId, { useEnvironment: true, referenceId: 10 })
    fixture.ssisExecute.setOverride(docId, parameterOverrideKey(30, 'ApiKey'), 'secret-key')
    expect(fixture.ssisExecute.canExecute(docId)).toBe(true)

    await fixture.ssisExecute.execute(docId)
    expect(fixture.api.executeSsis).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: conn.id,
      action: expect.objectContaining({ verb: 'executePackage', folder: 'Finance', project: 'Warehouse', package: 'LoadSales.dtsx', referenceId: 10 })
    }))
    expect(fixture.ssisExecute.get(docId)).toBeUndefined()
    // Registered in status bar watcher and opened in Operations.
    expect(fixture.ssisWatched.getSnapshot().runs[0]).toMatchObject({ executionId: 901, package: 'LoadSales.dtsx', phase: 'running' })
    expect(fixture.documents.active?.kind).toBe('ssisOperations')
    fixture.dispose()
  })

  it('surfaces WINDOWS_AUTH_REQUIRED cleanly without registering a watched run', async () => {
    const fixture = workbenchFixture()
    fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true })
    fixture.api.push(readyBackend())
    const conn = connectionInfo('srv-sql-auth')
    fixture.connect(conn)
    const simpleModel: SsisPackageExecuteModel = { ...sampleModel(), projectParameters: [], packageParameters: [] }
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model: simpleModel, elapsedMs: 5 } })
    fixture.api.executeSsis.mockResolvedValue({
      ok: true,
      value: { startDisposition: 'notStarted', steps: [], elapsedMs: 2, error: { code: 'WINDOWS_AUTH_REQUIRED', message: 'SSISDB requires Windows authentication.', retryable: false } }
    })

    const docId = fixture.ssisExecute.open({ connectionId: conn.id, folder: 'Finance', project: 'Warehouse', package: 'LoadSales.dtsx' })
    await vi.waitFor(() => expect(fixture.ssisExecute.canExecute(docId)).toBe(true))
    await fixture.ssisExecute.execute(docId)
    expect(fixture.ssisExecute.get(docId)?.executeError?.code).toBe('WINDOWS_AUTH_REQUIRED')
    expect(fixture.ssisExecute.canExecute(docId)).toBe(true)
    expect(fixture.ssisWatched.getSnapshot().runs).toHaveLength(0)
    fixture.dispose()
  })

  it('unblocks executing state if the connection drops while executeSsis is in flight and cleans stale references', async () => {
    const fixture = workbenchFixture()
    fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true })
    fixture.api.push(readyBackend())
    const conn = connectionInfo('srv-drop')
    fixture.connect(conn)
    const simpleModel: SsisPackageExecuteModel = { ...sampleModel(), projectParameters: [], packageParameters: [] }
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model: simpleModel, elapsedMs: 5 } })
    let resolveExec!: (value: { ok: true; value: { steps: []; elapsedMs: number; executionId: number } }) => void
    fixture.api.executeSsis.mockImplementation(() => new Promise(resolve => { resolveExec = resolve }))

    const docId = fixture.ssisExecute.open(
      { connectionId: conn.id, folder: 'Finance', project: 'Warehouse', package: 'LoadSales.dtsx' },
      { environment: 'Prod', environmentFolder: 'Finance' }
    )
    await vi.waitFor(() => expect(fixture.ssisExecute.get(docId)?.draft.referenceId).toBe(10))
    expect(fixture.ssisExecute.get(docId)?.draft.useEnvironment).toBe(true)

    const execPromise = fixture.ssisExecute.execute(docId)
    expect(fixture.ssisExecute.get(docId)?.executing).toBe(true)
    // Disconnect while executeSsis is pending: must immediately clear executing and report CONNECTION_LOST.
    fixture.connections.disconnected(conn.id)
    expect(fixture.ssisExecute.get(docId)?.executing).toBe(false)
    expect(fixture.ssisExecute.get(docId)?.executeError?.code).toBe('CONNECTION_LOST')
    expect(fixture.ssisExecute.get(docId)?.unconfirmed).toEqual({ requestId: fixture.api.executeSsis.mock.calls[0][0].requestId })
    resolveExec({ ok: true, value: { steps: [], elapsedMs: 10, executionId: 500 } })
    await execPromise
    // Do not attach a watch to a lost handle.
    expect(fixture.ssisExecute.get(docId)?.unconfirmed?.executionId).toBe(500)
    expect(fixture.ssisWatched.getSnapshot().runs).toHaveLength(0)
    fixture.dispose()
  })

  it('preserves explicit prefill loggingLevel === 1 and reconciles stale customizedLoggingLevel', async () => {
    const fixture = workbenchFixture()
    fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true })
    fixture.api.push(readyBackend())
    const conn = connectionInfo('srv-prefill')
    fixture.connect(conn)
    const serverVerbose: SsisPackageExecuteModel = {
      ...sampleModel(),
      projectParameters: [],
      packageParameters: [],
      defaultLoggingLevel: 3,
      customizedLoggingLevels: [{ name: 'CurrentLevel' }]
    }
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model: serverVerbose, elapsedMs: 5 } })

    // Explicit prefill loggingLevel = 1 (Basic) must NOT be overwritten by server defaultLoggingLevel = 3 (Verbose).
    const prefilledId = fixture.ssisExecute.open(
      { connectionId: conn.id, folder: 'Finance', project: 'Warehouse', package: 'LoadSales.dtsx' },
      { loggingLevel: 1, customizedLoggingLevel: 'DeletedLevel' }
    )
    await vi.waitFor(() => expect(fixture.ssisExecute.get(prefilledId)?.model?.view).toBe('packageExecute'))
    expect(fixture.ssisExecute.get(prefilledId)?.draft.loggingLevel).toBe(1)
    expect(fixture.ssisExecute.get(prefilledId)?.draft.customizedLoggingLevel).toBe('CurrentLevel')

    // Without prefill, first load seeds the server's defaultLoggingLevel (3).
    const freshId = fixture.ssisExecute.open({ connectionId: conn.id, folder: 'Finance', project: 'Warehouse', package: 'Other.dtsx' })
    await vi.waitFor(() => expect(fixture.ssisExecute.get(freshId)?.model?.view).toBe('packageExecute'))
    expect(fixture.ssisExecute.get(freshId)?.draft.loggingLevel).toBe(3)

    // Reopening an existing loaded tab with a prefill that omits loggingLevel still applies model.defaultLoggingLevel (3).
    fixture.ssisExecute.open(
      { connectionId: conn.id, folder: 'Finance', project: 'Warehouse', package: 'LoadSales.dtsx' },
      { use32bit: true }
    )
    expect(fixture.ssisExecute.get(prefilledId)?.draft.loggingLevel).toBe(3)
    expect(fixture.ssisExecute.get(prefilledId)?.draft.use32bit).toBe(true)

    // Trims customizedLoggingLevel when building the executePackage action and T-SQL script.
    await vi.waitFor(() => expect(fixture.ssisExecute.get(prefilledId)?.loading).toBe(false))
    fixture.ssisExecute.updateDraft(prefilledId, { loggingLevel: 100, customizedLoggingLevel: '  AuditLevel  ' })
    expect(fixture.ssisExecute.canExecute(prefilledId)).toBe(true)
    expect(fixture.ssisExecute.scriptText(prefilledId)).toContain("N'AuditLevel'")
    fixture.api.executeSsis.mockResolvedValueOnce({ ok: true, value: { startDisposition: 'started', steps: [{ title: 'Start', status: 'done' }], elapsedMs: 5, executionId: 901 } })
    await fixture.ssisExecute.execute(prefilledId)
    expect(fixture.api.executeSsis).toHaveBeenCalledWith(expect.objectContaining({
      action: expect.objectContaining({ verb: 'executePackage', loggingLevel: 100, customizedLoggingLevel: 'AuditLevel' })
    }))
    fixture.dispose()
  })

  it('cancels an in-flight Execute Package request via Stop without cancelling on tab close', async () => {
    const fixture = workbenchFixture()
    fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true })
    fixture.api.push(readyBackend())
    const conn = connectionInfo('srv-stop-exec')
    fixture.connect(conn)
    const simpleModel: SsisPackageExecuteModel = { ...sampleModel(), projectParameters: [], packageParameters: [] }
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model: simpleModel, elapsedMs: 5 } })
    let resolveExec!: (value: Awaited<ReturnType<typeof fixture.api.executeSsis>>) => void
    fixture.api.executeSsis.mockImplementation(() => new Promise(resolve => { resolveExec = resolve }))

    const docId = fixture.ssisExecute.open({ connectionId: conn.id, folder: 'Finance', project: 'Warehouse', package: 'LoadSales.dtsx' })
    await vi.waitFor(() => expect(fixture.ssisExecute.canExecute(docId)).toBe(true))
    expect(fixture.ssisExecute.canStop(docId)).toBe(false)
    expect(fixture.commands.isEnabled('ssis.stopExecutePackage', { tabId: docId })).toBe(false)

    const execPromise = fixture.ssisExecute.execute(docId)
    expect(fixture.ssisExecute.get(docId)?.executing).toBe(true)
    expect(fixture.ssisExecute.canStop(docId)).toBe(true)
    expect(fixture.commands.isEnabled('ssis.stopExecutePackage', { tabId: docId })).toBe(true)

    const workbench = { ...fixture, platform: 'win32' } as unknown as Workbench
    const markup = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench, children: createElement(SsisExecutePackageView, { documentId: docId }) }))
    expect(markup).toContain('data-command="ssis.stopExecutePackage"')
    expect(markup).toContain('>Cancel start request<')

    const requestId = fixture.api.executeSsis.mock.calls[0][0].requestId
    await fixture.commands.execute('ssis.stopExecutePackage', { tabId: docId }, 'toolbar')
    expect(fixture.api.cancelSsis).toHaveBeenCalledWith([requestId])

    resolveExec({
      ok: true,
      value: {
        steps: [{ title: 'Create the execution', status: 'done' }, { title: 'Start the execution', status: 'cancelled' }],
        startDisposition: 'unknown', executionId: 404,
        elapsedMs: 120,
        error: { code: 'CANCELLED', message: 'The action was stopped at "Start the execution"; SQL Server canceled that statement. Execution 404 may have started.', retryable: true }
      }
    })
    await execPromise
    expect(fixture.ssisExecute.get(docId)?.executing).toBe(false)
    expect(fixture.ssisExecute.canStop(docId)).toBe(false)
    expect(fixture.ssisExecute.get(docId)?.executeError?.code).toBe('CANCELLED')
    expect(fixture.ssisExecute.get(docId)?.executeError?.message).toContain('Execution 404')
    expect(fixture.ssisWatched.getSnapshot().runs).toHaveLength(0)

    expect(fixture.ssisExecute.canExecute(docId)).toBe(false)
    fixture.ssisExecute.prepareAnother(docId, fixture.ssisExecute.get(docId)!.unconfirmed!.requestId)
    await vi.waitFor(() => expect(fixture.ssisExecute.canExecute(docId)).toBe(true))

    // Forced teardown leaves a receipt and never sends Stop.
    fixture.api.cancelSsis.mockClear()
    let resolveSecond!: (value: Awaited<ReturnType<typeof fixture.api.executeSsis>>) => void
    fixture.api.executeSsis.mockImplementationOnce(() => new Promise(resolve => { resolveSecond = resolve }))
    const secondPromise = fixture.ssisExecute.execute(docId)
    expect(fixture.ssisExecute.get(docId)?.executing).toBe(true)
    await fixture.documents.close(docId)
    expect(fixture.api.cancelSsis).not.toHaveBeenCalled()
    expect(fixture.ssisExecute.get(docId)).toBeUndefined()
    resolveSecond({ ok: true, value: { steps: [], elapsedMs: 10, executionId: 405 } })
    await secondPromise
    expect(fixture.ssisWatched.getSnapshot().runs).toHaveLength(0)
    fixture.dispose()
  })
})

function fakeTable(rows: (string | null)[][]): LiveTable {
  const cols = rows[0]?.length ?? 0
  return {
    probe: executionLiveProbe,
    index: 0,
    mode: 'snapshot',
    descriptor: {
      columns: Array.from({ length: cols }, (_, i) => ({ name: `c${i}`, type: 'nvarchar', nullable: true })),
      rowsAvailable: rows.length,
      rowsRead: rows.length,
      truncated: false
    } as unknown as LiveTable['descriptor'],
    handle: {
      getWindow: async (first: number, count: number) => {
        const slice = rows.slice(first, first + count)
        const text: string[] = []
        const flags = new Uint8Array(slice.length * cols)
        slice.forEach((row, r) => row.forEach((cell, c) => {
          const at = r * cols + c
          if (cell === null) { flags[at] = 1; text.push('') } else text.push(cell)
        }))
        return { first, count: slice.length, colStart: 0, colEnd: cols, text, flags }
      }
    } as unknown as LiveTable['handle']
  }
}

function fakeLiveHandle() {
  const tickListeners = new Set<(event: { subscriptionId: string; tick: LiveTick }) => void>()
  const statusListeners = new Set<() => void>()
  const tables = new Map<string, LiveTable>()
  let snapshot: LiveSnapshot = { status: 'live', probes: {}, connectionId: 'c1' }
  const handle = {
    id: 'h1',
    source: executionLiveProbe,
    ownerKey: 'k1',
    disposed: false,
    paused: false,
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => { statusListeners.add(listener); return () => statusListeners.delete(listener) },
    onTick: (listener: (event: { subscriptionId: string; tick: LiveTick }) => void) => {
      tickListeners.add(listener)
      return { dispose: () => tickListeners.delete(listener) }
    },
    table: (probe: string, index = 0) => tables.get(`${probe}:${index}`),
    setTable: (probe: string, index: number, table: LiveTable) => tables.set(`${probe}:${index}`, table),
    setArgs: vi.fn(),
    setProbe: vi.fn(),
    setUserPaused: vi.fn((paused: boolean) => { handle.paused = paused }),
    refresh: vi.fn(),
    dispose: vi.fn(() => { handle.disposed = true }),
    emitTick: (tick: LiveTick, subscriptionId?: string) => {
      const nextSub = subscriptionId ?? snapshot.subscriptionId ?? 'sub1'
      snapshot = {
        ...snapshot,
        status: 'live',
        subscriptionId: nextSub,
        probes: {
          ...snapshot.probes,
          ...Object.fromEntries(tick.samples.map(sample => [sample.probe, { state: 'fresh' as const, intervalMs: sample.effectiveIntervalMs, effectiveIntervalMs: sample.effectiveIntervalMs }]))
        }
      }
      for (const fn of tickListeners) fn({ subscriptionId: nextSub, tick })
    },
    emitStatus: (next: LiveSnapshot) => { snapshot = next; for (const fn of statusListeners) fn() }
  }
  return handle
}

const liveConn = (server: string) => ({ ...connectionInfo(server), options: { server, database: 'master', authentication: 'windows' as const, encrypt: 'mandatory' as const, trustServerCertificate: true } })
const dummyDesc = {} as LiveTable['descriptor']

describe('Independent SSIS execution tabs', () => {
  function setup(status = 2, pauseWhenHidden = true) {
    const f = workbenchFixture({ settings: { 'liveData.pauseWhenHidden': pauseWhenHidden } })
    f.panes.set({ ...f.panes.getSnapshot(), editor: true })
    f.api.push(readyBackend())
    const connection = connectionInfo('run-tabs')
    f.connect(connection)
    const streams: ReturnType<typeof fakeLiveHandle>[] = []
    vi.spyOn(f.live, 'open').mockImplementation(spec => {
      const handle = fakeLiveHandle()
      if (spec.source === 'ssis.execution') streams.push(handle)
      return handle as unknown as LiveHandle
    })
    f.api.executionSsis.mockImplementation(async ({ executionId }) => ({ ok: true, value: { elapsedMs: 1, model: {
      overview: {
        id: executionId, folder: 'F', project: 'P', package: 'Load.dtsx', status, started: '2026-05-01T10:00:00Z',
        now: '2026-05-01T10:00:01Z', executedAs: 'sa', caller: 'sa', use32bit: false
      },
      counts: [], messages: [], truncated: false, tasks: [], tasksTruncated: false, parameters: [], runs: [], dataFlows: []
    } } }))
    return { f, connection, streams, ops: f.operations }
  }

  it.each([true, false])('retains models and live handles on 20 quick switches with pauseWhenHidden=%s', async paused => {
    const { f, connection, ops, streams } = setup(2, paused)
    const a = ops.openRunTab(connection.id, 81), b = ops.openRunTab(connection.id, 82)
    await vi.waitFor(() => expect(streams.length).toBe(2))
    for (let i = 0; i < 20; i++) {
      const id = i % 2 ? b : a
      f.documents.activate(id)
      const read = f.ssisPlaces.run(ops.detailPlace(id)!.key)
      expect(read?.model?.overview.id).toBe(i % 2 ? 82 : 81)
      expect(read?.loading).toBe(false)
    }
    expect(f.api.executionSsis).toHaveBeenCalledTimes(2)
    expect(streams).toHaveLength(2)
    f.dispose()
  })

  it.runIf(process.env.VARIA_BENCH_SSIS_PREVIEW === '1')('measures stepping through full SSIS preview logs', async () => {
    const { messagesTable } = await import('../src/renderer/src/ssis/run-page')
    const { f, connection, ops } = setup(7)
    const log = Array.from({ length: 5000 }, (_, index) => ({
      id: index + 1, type: 70, time: '2026-05-01T10:00:00Z', message: String(index).padEnd(250, 'x')
    }))
    const normal = f.api.executionSsis.getMockImplementation()!
    f.api.executionSsis.mockImplementation(async args => {
      const reply = await normal(args)
      if (!reply.ok || !reply.value.model) throw new Error('Expected a catalog model')
      return { ok: true, value: { ...reply.value, model: { ...reply.value.model, messages: structuredClone(log) } } }
    })
    const id = ops.open(connection.id, 'executions')
    const visit = async (execution: number) => {
      const start = performance.now()
      ops.preview(id, execution)
      await new Promise<void>(resolve => setImmediate(resolve))
      const model = f.ssisPlaces.run(ops.detailPlace(id)!.key)?.model
      if (!model || messagesTable(model.messages).rows.length !== log.length) throw new Error('Expected a full preview')
      return performance.now() - start
    }
    await visit(80)
    f.api.executionSsis.mockClear()
    const cold: number[] = [], warm: number[] = []
    for (let step = 0; step < 10; step++) {
      cold.push(await visit(81 + step))
      warm.push(await visit(80 + step))
    }
    const median = (times: number[]) => times.sort((a, b) => a - b).slice(4, 6).reduce((a, b) => a + b) / 2
    console.log('Full preview, 20 visits, median milliseconds', { cold: median(cold), warm: median(warm), reads: f.api.executionSsis.mock.calls.length })
    expect(f.api.executionSsis).toHaveBeenCalledTimes(10)
    f.dispose()
  })

  it('keeps finished tabs on reveal and reuses only the three most recent completed previews', async () => {
    const { f, connection, ops, streams } = setup(7)
    const tab = ops.openRunTab(connection.id, 80)
    const list = ops.openLaunched(connection.id, 81)
    const select = async (id: number) => {
      ops.preview(list, id)
      await vi.waitFor(() => expect(f.ssisPlaces.run(ops.detailPlace(list)!.key)?.model?.overview.id).toBe(id))
    }
    await select(81)
    f.documents.activate(tab)
    f.documents.activate(list)
    await select(82)
    await select(81)
    expect(f.api.executionSsis).toHaveBeenCalledTimes(3)
    for (const id of [83, 84, 81, 82]) await select(id)
    expect(f.api.executionSsis).toHaveBeenCalledTimes(6)
    expect(streams).toHaveLength(0)
    f.dispose()
  })

  it('follows four launches in one untouched preview, then protects manual inspection and preserves hidden detail', async () => {
    const { f, connection, ops, streams } = setup()
    const list = ops.openLaunched(connection.id, 81)
    const trail = ops.get(list)?.trail
    for (const execution of [82, 83, 84]) expect(ops.openLaunched(connection.id, execution)).toBe(list)
    expect(ops.place(list)?.kind).toBe('list')
    expect(ops.detailPlace(list)).toMatchObject({ executionId: 84 })
    expect(ops.get(list)?.trail).toBe(trail)
    await vi.waitFor(() => expect(streams.length).toBe(1))
    ops.preview(list, 82)
    ops.setRunView(list, 'details')
    ops.preview(list, 81)
    ops.preview(list, 82)
    expect(ops.detailPlace(list)).toMatchObject({ executionId: 82, view: 'details' })
    const key = ops.detailPlace(list)!.key
    await vi.waitFor(() => expect(ops.executionHandle(list)).toBeDefined())
    const fixed = ops.openLaunched(connection.id, 85)
    expect(ops.get(fixed)?.fixedExecutionId).toBe(85)
    expect(ops.executionHandle(list)).toBeDefined()
    expect(f.ssisPlaces.run(key)?.model?.overview.id).toBe(82)
    f.documents.activate(list)
    await vi.waitFor(() => expect(ops.executionHandle(list)).toBeDefined())
    expect(ops.detailPlace(list)).toMatchObject({ executionId: 82, key, view: 'details' })
    expect(ops.get(list)?.trail).toBe(trail)
    expect(f.api.executeSsis).not.toHaveBeenCalled()
    f.dispose()
  })

  it('remembers a preview pause per execution, including after the document is hidden', async () => {
    const { f, ops, connection } = setup()
    const id = ops.openLaunched(connection.id, 81)
    await vi.waitFor(() => expect(ops.executionHandle(id)).toBeDefined())
    ops.focusPreview(id, true)
    ops.togglePause(id)
    ops.preview(id, 82)
    await vi.waitFor(() => expect(ops.executionHandle(id)).toBeDefined())
    expect(f.live.open).not.toHaveBeenLastCalledWith(expect.objectContaining({ paused: true }), expect.anything())
    ops.preview(id, 81)
    await vi.waitFor(() => expect(ops.executionHandle(id)).toBeDefined())
    expect(f.live.open).toHaveBeenLastCalledWith(expect.objectContaining({ paused: true }), expect.anything())
    f.documents.newQuery()
    ops.openExecution(connection.id, 83)
    await vi.waitFor(() => expect(ops.executionHandle(id)).toBeDefined())
    expect(f.live.open).not.toHaveBeenLastCalledWith(expect.objectContaining({ paused: true }), expect.anything())
    f.dispose()
  })

  it('protects filters and keeps the preview owner while another run is open beside it', async () => {
    const { f, connection, ops } = setup()
    showInSeparateGroups(f)
    const list = ops.openLaunched(connection.id, 81)
    ops.update(list, filters => ({ ...filters, statuses: [7] }))
    await vi.waitFor(() => expect(ops.previewNote(list)).toBe('Outside current filters'))
    const fixed = ops.openLaunched(connection.id, 82)
    await vi.waitFor(() => expect(ops.executionHandle(fixed)).toBeDefined())
    expect(ops.executionHandle(list)).toBeDefined()
    expect(ops.handle(list)).toBeDefined()
    expect(ops.get(list)?.filters.statuses).toEqual([7])
    ops.focusPreview(list, true)
    const owner = ops.openRunTab(connection.id, 81)
    expect(ops.shadowed(list)).toBe(true)
    expect(ops.executionHandle(list)).toBeUndefined()
    expect(ops.executionHandle(owner)).toBeDefined()
    f.dispose()
  })

  it('keeps a terminal status when the final read fails before its task table arrives', async () => {
    const { f, connection, ops, streams } = setup()
    const id = ops.openRunTab(connection.id, 81)
    await vi.waitFor(() => expect(streams).toHaveLength(1))
    const table = fakeTable([['k', 'Task', 'path', 'source', 'destination', '3', '1']])
    let finish!: () => void
    const wait = new Promise<void>(resolve => { finish = resolve })
    const read = table.handle.getWindow.bind(table.handle)
    vi.spyOn(table.handle, 'getWindow').mockImplementation(async (...args) => { await wait; return read(...args) })
    streams[0].setTable(executionLiveProbe, 2, table)
    f.api.executionSsis.mockRejectedValueOnce(new Error('final read failed'))
    streams[0].emitTick({ type: 'live.tick', seq: 1, sampledAt: 1000, samples: [{
      probe: executionLiveProbe, costMs: 1, effectiveIntervalMs: 2000, status: [{ id: 'status', value: 7 }, { id: 'settled', value: 1 }]
    }] })
    await vi.waitFor(() => expect(streams[0].disposed).toBe(true))
    expect(ops.get(id)?.liveExecution?.status).toBe(7)
    finish()
    ops.openRunTab(connection.id, 82)
    await vi.waitFor(() => expect(streams).toHaveLength(2))
    expect(ops.executionHandle(id)).toBeUndefined()
    expect(ops.get(id)?.liveExecution?.status).toBe(7)
    f.dispose()
  })

  it('isolates fixed tabs by connection and execution, even before the first read returns', async () => {
    const { f, connection, ops, streams } = setup()
    const second = connectionInfo('run-tabs-other')
    showInSeparateGroups(f)
    f.connect(second)
    const a = ops.openRunTab(connection.id, 81)
    const b = ops.openRunTab(connection.id, 82)
    const c = ops.openRunTab(second.id, 81)
    expect(new Set([a, b, c]).size).toBe(3)
    expect(ops.openRunTab(connection.id, 81)).toBe(a)
    expect(f.documents.active?.kind).toBe('ssisExecution')
    expect(f.api.executionSsis).toHaveBeenCalledTimes(3)
    await vi.waitFor(() => expect(streams.length).toBe(3))
    expect(f.live.open).toHaveBeenCalledTimes(3)
    expect(f.documents.get(a)?.name).toContain('Load.dtsx #81')
    expect(f.documents.get(c)?.name).not.toBe(f.documents.get(a)?.name)
    ops.setRunView(a, 'dataFlows')
    expect(ops.place(a)).toMatchObject({ executionId: 81, view: 'dataFlows' })
    expect(ops.place(c)).not.toHaveProperty('view')
    ops.go(a, { kind: 'execution', executionId: 82 })
    expect(f.documents.active?.id).toBe(b)
    expect(ops.place(a)).toMatchObject({ executionId: 81 })
    const list = ops.open(connection.id, 'executions')
    expect([a, b, c]).not.toContain(list)
    expect(ops.open(connection.id, 'active')).toBe(list)
    await f.documents.close(a)
    expect(streams.filter(item => item.disposed)).toHaveLength(1)
    expect(f.api.executeSsis).not.toHaveBeenCalled()
    expect(ops.executionHandle(b)).toBeDefined()
    expect(ops.executionHandle(c)).toBeDefined()
    f.dispose()
  })

  it('disambiguates run names on owner changes and restores the remaining title on close', async () => {
    const { f, connection, ops } = setup()
    const other = { ...connectionInfo('second'), server: connection.server }
    f.connect(other)
    const first = ops.openRunTab(connection.id, 81)
    await vi.waitFor(() => expect(f.documents.get(first)?.name).toContain('Load.dtsx #81'))
    const original = f.documents.get(first)?.name
    const second = ops.openRunTab(other.id, 81)
    await vi.waitFor(() => expect(f.documents.get(second)?.name).toContain('Load.dtsx #81'))
    expect(f.documents.get(first)?.name).toContain(' (1)')
    expect(f.documents.get(second)?.name).toContain(' (2)')
    await f.documents.close(second)
    expect(f.documents.get(first)?.name).toBe(original)
    f.dispose()
  })

  it('keeps a paused Stopping overlay on transfer instead of enabling Stop on a stale Running row', async () => {
    const { f, connection, ops, streams } = setup()
    const list = ops.openExecution(connection.id, 81)
    await vi.waitFor(() => expect(streams).toHaveLength(1))
    streams[0].emitTick({ type: 'live.tick', seq: 1, sampledAt: 1000, samples: [{
      probe: executionLiveProbe, costMs: 1, effectiveIntervalMs: 2000, status: [{ id: 'status', value: 8 }, { id: 'errors', value: 4 }]
    }] })
    await vi.waitFor(() => expect(ops.get(list)?.liveExecution?.status).toBe(8))
    streams[0].emitStatus({ ...streams[0].getSnapshot(), status: 'paused', pausedBy: 'user' })
    const fixed = ops.openRunTab(connection.id, 81)
    expect(f.live.open).toHaveBeenLastCalledWith(expect.objectContaining({ paused: true }), expect.anything())
    expect(ops.get(fixed)?.liveExecution).toMatchObject({ status: 8, errorCount: 4 })
    expect(ops.stoppable(fixed)).toBe(false)
    f.dispose()
  })

  it('moves filters and detail ownership to a tab, preserves history and resumes it on close', async () => {
    const { f, connection, ops, streams } = setup()
    const list = ops.openExecution(connection.id, 81)
    await vi.waitFor(() => expect(streams.length).toBe(1))
    ops.setRunView(list, 'details')
    ops.setRunFilters(list, { source: 'Task' })
    const before = ops.get(list)!.trail
    await f.commands.execute('ssis.openRunTab', { tabId: list }, 'toolbar')
    const fixed = f.documents.active!.id
    expect(fixed).not.toBe(list)
    expect(ops.place(fixed)).toMatchObject({ kind: 'execution', executionId: 81, view: 'details', source: 'Task' })
    expect(ops.place(fixed)?.key).not.toBe(ops.place(list)?.key)
    expect(ops.executionHandle(list)).toBeUndefined()
    expect(streams[0].disposed).toBe(true)
    expect(ops.shadowed(list)).toBe(true)
    expect(ops.get(list)?.trail).toBe(before)
    expect(ops.stoppable(list)).toBe(false)
    expect(ops.openExecution(connection.id, 81)).toBe(fixed)
    ops.step(list, -1)
    ops.step(list, 1)
    expect(ops.shadowed(list)).toBe(true)
    expect(ops.canGoBack(fixed)).toBe(false)
    f.documents.activate(list)
    await f.documents.close(fixed)
    await vi.waitFor(() => expect(ops.executionHandle(list)).toBeDefined())
    expect(streams.filter(item => !item.disposed)).toHaveLength(1)
    expect(ops.place(list)).toMatchObject({ executionId: 81, view: 'details', source: 'Task' })
    f.dispose()
  })

  it('rejects a late read after a closed tab and a disconnect, without stopping the server run', async () => {
    const { f, connection, ops, streams } = setup()
    const replies: ((value: Awaited<ReturnType<typeof f.api.executionSsis>>) => void)[] = []
    f.api.executionSsis.mockImplementation(() => new Promise(resolve => replies.push(resolve)))
    const first = ops.openRunTab(connection.id, 91)
    const key = ops.place(first)!.key
    await f.documents.close(first)
    const next = ops.openRunTab(connection.id, 91)
    expect(next).not.toBe(first)
    expect(ops.canNavigate(next)).toBe(true)
    f.connections.disconnected(connection.id)
    expect(ops.canNavigate(next)).toBe(false)
    ops.go(next, { kind: 'list' })
    expect(f.documents.active?.id).toBe(next)
    for (const reply of replies) reply({ ok: false, error: 'Late failure' })
    await Promise.resolve()
    expect(f.ssisPlaces.get(key)).toBeUndefined()
    expect(f.ssisPlaces.get(ops.place(next)?.key)?.error).toBeUndefined()
    expect(ops.stoppable(next)).toBe(false)
    expect(f.api.executeSsis).not.toHaveBeenCalled()
    expect(streams).toHaveLength(0)
    f.dispose()
  })
})

describe('Live SSIS wire decoding (SsisWatchedService, SsisExplorerStatusService, SsisOperationsService)', () => {
  it('decodes ssis.watched.runs slots in catalog order and marks status <= 0 as unknown', async () => {
    const conn = liveConn('srv-watch')
    let handle!: ReturnType<typeof fakeLiveHandle>
    const listeners = new Set<() => void>()
    const connections = {
      getSnapshot: () => [conn],
      subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) }
    }
    const service = new SsisWatchedService({
      api: { executeSsis: vi.fn() },
      live: { open: () => { handle = fakeLiveHandle(); return handle as unknown as LiveHandle } },
      connections
    })
    service.watch({ connectionId: conn.id, server: conn.server, label: 'srv', executionId: 501, folder: 'F', project: 'P', package: 'Pkg.dtsx' })
    // Catalog order: [status, elapsedSec, tasksDone, tasksTotal, errors, warnings]
    handle.emitTick({ type: 'live.tick', seq: 1, sampledAt: 1000, samples: [{ probe: ssisWatchedProbe, costMs: 1, effectiveIntervalMs: 1000, metrics: [2, 45, 3, 7, 1, 2] }] })
    expect(service.getSnapshot().runs[0]).toMatchObject({ phase: 'running', status: 2, elapsedSec: 45, tasksDone: 3, tasksTotal: 7, errors: 1, warnings: 2 })
    // Not found (-1) must become phase: 'unknown', not 'ended'.
    handle.emitTick({ type: 'live.tick', seq: 2, sampledAt: 2000, samples: [{ probe: ssisWatchedProbe, costMs: 1, effectiveIntervalMs: 1000, metrics: [-1, 0, 0, 0, 0, 0] }] })
    expect(service.getSnapshot().runs[0]?.phase).toBe('unknown')

    // Disposing right after a queued follow microtask must NOT reopen a leaked LiveHandle.
    const openSpy = vi.fn(() => fakeLiveHandle() as unknown as LiveHandle)
    const service2 = new SsisWatchedService({ api: { executeSsis: vi.fn() }, live: { open: openSpy }, connections })
    service2.watch({ connectionId: conn.id, server: conn.server, label: 'srv', executionId: 502, folder: 'F', project: 'P', package: 'A.dtsx' })
    service2.watch({ connectionId: conn.id, server: conn.server, label: 'srv', executionId: 503, folder: 'F', project: 'P', package: 'B.dtsx' })
    const h2 = openSpy.mock.results.at(-1)!.value as unknown as ReturnType<typeof fakeLiveHandle>
    const countBefore = openSpy.mock.calls.length
    h2.emitTick({ type: 'live.tick', seq: 1, sampledAt: 1000, samples: [{ probe: ssisWatchedProbe, costMs: 1, effectiveIntervalMs: 1000, metrics: [7, 10, 1, 1, 0, 0, 2, 10, 0, 1, 0, 0] }] })
    service2.dispose()
    await Promise.resolve()
    expect(openSpy).toHaveBeenCalledTimes(countBefore)
    service.dispose()
  })

  it('includes pending in serverRunningCount, matches names case-insensitively, keeps stable references, and recovers on non-final ended', async () => {
    const conn = liveConn('srv-exp')
    const opened: ReturnType<typeof fakeLiveHandle>[] = []
    const visListeners = new Set<() => void>()
    const connListeners = new Set<() => void>()
    let visible = true
    const service = new SsisExplorerStatusService({
      connections: { getSnapshot: () => [conn], subscribe: fn => { connListeners.add(fn); return () => connListeners.delete(fn) } },
      live: { open: () => { const h = fakeLiveHandle(); opened.push(h); return h as unknown as LiveHandle } },
      settings: { getSnapshot: () => ({ values: { 'liveData.explorerStatus': true } as never }), subscribe: () => () => {} },
      visibility: { get: () => visible, subscribe: fn => { visListeners.add(fn); return () => visListeners.delete(fn) } }
    })
    expect(opened).toHaveLength(1)
    const h1 = opened[0]!
    h1.setTable(ssisExplorerProbe, 0, fakeTable([['Finance', 'Warehouse', 'Load.dtsx', '5', '100', '0', '3', '0']]))
    h1.emitTick({ type: 'live.tick', seq: 1, sampledAt: 1000, samples: [{ probe: ssisExplorerProbe, costMs: 1, effectiveIntervalMs: 10000, metrics: [0, 0, 1], tables: [{ table: 0, revision: 1, descriptor: dummyDesc, diff: { added: 1, removed: 0, changed: 0 } }] }] })
    await vi.waitFor(() => expect(service.serverRunningCount(conn.id)).toBe(1))
    expect(service.folder(conn.id, 'finance')?.chips[0]?.label).toBe('1 running')
    expect(service.project(conn.id, 'FINANCE', 'WAREHOUSE')?.chips[0]?.label).toBe('1 running')
    expect(service.runningExecutionId(conn.id, 'finance', 'warehouse', 'load.dtsx')).toBe(100)

    // rowStatus preserves object identity for identical inputs (React.memo stability).
    const node = { parent: 0, kind: 'server' as const, connectionId: conn.id, ref: { type: 'object' as const, object: { kind: 'server' as const } } }
    expect(rowStatus(undefined, node, undefined, service)).toBe(rowStatus(undefined, node, undefined, service))

    // Idle tick with no changes must not publish a new snapshot.
    const snapBefore = service.getSnapshot()
    let publishes = 0
    const unsub = service.subscribe(() => { publishes++ })
    h1.emitTick({ type: 'live.tick', seq: 2, sampledAt: 2000, samples: [{ probe: ssisExplorerProbe, costMs: 1, effectiveIntervalMs: 10000, metrics: [0, 0, 1], tables: [{ table: 0, revision: 2, descriptor: dummyDesc, diff: { added: 0, removed: 0, changed: 0 } }] }] })
    await Promise.resolve()
    expect(publishes).toBe(0)
    expect(service.getSnapshot()).toBe(snapBefore)
    unsub()

    // Resuming under a new subscriptionId clears stale rows immediately before the new readRows resolves.
    let resolveResumedRows!: (value: unknown) => void
    const pendingTable: LiveTable = {
      ...fakeTable([['Finance', 'Warehouse', 'Other.dtsx', '7', '101', '1', '1', '0']]),
      handle: { getWindow: vi.fn(() => new Promise(resolve => { resolveResumedRows = resolve })) } as unknown as LiveTable['handle']
    }
    h1.emitStatus({ status: 'dormant', probes: {}, connectionId: conn.id })
    await vi.waitFor(() => expect(service.serverRunningCount(conn.id)).toBeUndefined())
    h1.setTable(ssisExplorerProbe, 0, pendingTable)
    h1.emitTick({ type: 'live.tick', seq: 3, sampledAt: 3000, samples: [{ probe: ssisExplorerProbe, costMs: 1, effectiveIntervalMs: 10000, metrics: [0, 0, 0], tables: [{ table: 0, revision: 1, descriptor: dummyDesc }] }] }, 'sub2')
    await Promise.resolve()
    expect(service.runningExecutionId(conn.id, 'finance', 'warehouse', 'load.dtsx')).toBeUndefined()
    resolveResumedRows({ first: 0, count: 1, colStart: 0, colEnd: 8, text: ['Finance', 'Warehouse', 'Other.dtsx', '7', '101', '1', '1', '0'], flags: new Uint8Array(8) })
    await Promise.resolve()

    // Paused does not dispose; lost/ended disposes and retains ended view until hidden->shown or refresh().
    h1.emitStatus({ status: 'paused', subscriptionId: 'sub2', probes: { [ssisExplorerProbe]: { state: 'fresh', intervalMs: 10000, effectiveIntervalMs: 10000 } }, connectionId: conn.id })
    expect(h1.disposed).toBe(false)
    h1.emitStatus({ status: 'lost', probes: {}, connectionId: conn.id })
    expect(h1.disposed).toBe(true)
    // Unrelated connection or visibility events while already visible must NOT hammer/reopen the ended view.
    for (const fn of connListeners) fn()
    for (const fn of visListeners) fn()
    expect(opened).toHaveLength(1)
    // Hiding then showing reopens cleanly.
    visible = false
    for (const fn of visListeners) fn()
    visible = true
    for (const fn of visListeners) fn()
    expect(opened).toHaveLength(2)

    // Non-final ended also reopens on explicit refresh().
    const h2 = opened[1]!
    h2.emitStatus({ status: 'ended', probes: {}, connectionId: conn.id, ended: { ended: 'disconnected' } as never })
    expect(h2.disposed).toBe(true)
    for (const fn of connListeners) fn()
    expect(opened).toHaveLength(2)
    service.refresh(conn.id)
    expect(opened).toHaveLength(3)

    // Terminal LOGIN_FAILED silences the server even across hidden->shown until explicit refresh().
    const h3 = opened[2]!
    h3.emitStatus({ status: 'ended', probes: {}, connectionId: conn.id, ended: { ended: 'failed', code: 'LOGIN_FAILED' } as never })
    expect(h3.disposed).toBe(true)
    visible = false
    for (const fn of visListeners) fn()
    visible = true
    for (const fn of visListeners) fn()
    expect(opened).toHaveLength(3)
    service.refresh(conn.id)
    expect(opened).toHaveLength(4)
    service.dispose()
  })

  it('decodes ssis.execution.live Data Flows (7 columns with key at index 0), errors/warnings status, and settles cleanly', async () => {
    const fixture = workbenchFixture()
    fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true })
    fixture.api.push(readyBackend())
    const conn = connectionInfo('srv-live-run')
    fixture.connect(conn)
    const runModel = (status: number) => ({
      overview: { id: 88, folder: 'Finance', project: 'Warehouse', package: 'Load.dtsx', status, started: '2026-05-01T10:00:00Z', now: '2026-05-01T10:00:05Z', executedAs: 'sa', caller: 'sa', use32bit: false },
      counts: [], messages: [], truncated: false, tasks: [], tasksTruncated: false, parameters: [], runs: [], dataFlows: []
    })
    let currentStatus = 2
    fixture.api.executionSsis.mockImplementation(async () => ({ ok: true, value: { model: runModel(currentStatus), elapsedMs: 5 } }))
    const liveHandles: ReturnType<typeof fakeLiveHandle>[] = []
    vi.spyOn(fixture.live, 'open').mockImplementation(spec => {
      const h = fakeLiveHandle()
      if (spec.source === 'ssis.execution') liveHandles.push(h)
      return h as unknown as LiveHandle
    })

    const docId = fixture.operations.openExecution(conn.id, 88)
    await vi.waitFor(() => expect(liveHandles).toHaveLength(1))
    const h = liveHandles[0]!
    // Table 2 has 7 columns: [key, task, path, source, destination, rowsSent, buffers].
    h.setTable(executionLiveProbe, 2, fakeTable([['k1', 'DFT Load', 'Src->Dst', 'OLE Src', 'OLE Dst', '42000', '5']]))
    h.emitTick({
      type: 'live.tick',
      seq: 1,
      sampledAt: 1000,
      samples: [{
        probe: executionLiveProbe,
        costMs: 1,
        effectiveIntervalMs: 2000,
        status: [{ id: 'status', value: 2 }, { id: 'errors', value: 3 }, { id: 'warnings', value: 4 }, { id: 'totalRows', value: 42000 }, { id: 'settled', value: 0 }],
        tables: [{ table: 2, revision: 1, descriptor: dummyDesc, diff: { added: 1, removed: 0, changed: 0 } }]
      }]
    })
    await vi.waitFor(() => expect(fixture.operations.get(docId)?.liveExecution?.dataFlows?.[0]).toEqual({
      task: 'DFT Load', path: 'Src->Dst', sourceComponent: 'OLE Src', destinationComponent: 'OLE Dst', rowsSent: 42000, buffers: 5
    }))
    expect(fixture.operations.get(docId)?.liveExecution).toMatchObject({ errorCount: 3, warningCount: 4, totalRows: 42000 })

    // Settled tick pauses probe (without user-pause flash), triggers static refresh, and closes cleanly once final status arrives (no zombie resubscribe!).
    currentStatus = 7
    h.emitTick({
      type: 'live.tick',
      seq: 2,
      sampledAt: 2000,
      samples: [{
        probe: executionLiveProbe,
        costMs: 1,
        effectiveIntervalMs: 2000,
        status: [{ id: 'status', value: 7 }, { id: 'settled', value: 1 }]
      }]
    })
    expect(h.setProbe).toHaveBeenCalledWith(executionLiveProbe, { paused: true })
    expect(fixture.operations.pausable(docId)).toBe(false)
    await vi.waitFor(() => expect(fixture.operations.executionHandle(docId)).toBeUndefined())
    expect(h.disposed).toBe(true)
    expect(fixture.operations.get(docId)?.liveExecution).toBeUndefined()
    expect(liveHandles).toHaveLength(1)
    fixture.dispose()
  })

  it('retries failed SsisExplorerStatusService readRows on the next zero-diff tick instead of staying stale', async () => {
    const conn = liveConn('srv-retry-read')
    let handle!: ReturnType<typeof fakeLiveHandle>
    const service = new SsisExplorerStatusService({
      connections: { getSnapshot: () => [conn], subscribe: () => () => {} },
      live: { open: () => { handle = fakeLiveHandle(); return handle as unknown as LiveHandle } },
      settings: { getSnapshot: () => ({ values: { 'liveData.explorerStatus': true } as never }), subscribe: () => () => {} },
      visibility: { get: () => true, subscribe: () => () => {} }
    })
    const failingTable: LiveTable = {
      ...fakeTable([['Finance', 'Warehouse', 'Load.dtsx', '2', '200', '1', '3', '0']]),
      handle: { getWindow: vi.fn().mockRejectedValueOnce(new Error('revision released')) } as unknown as LiveTable['handle']
    }
    handle.setTable(ssisExplorerProbe, 0, failingTable)
    handle.emitTick({ type: 'live.tick', seq: 1, sampledAt: 1000, samples: [{ probe: ssisExplorerProbe, costMs: 1, effectiveIntervalMs: 10000, metrics: [1, 0, 0], tables: [{ table: 0, revision: 1, descriptor: dummyDesc, diff: { added: 1, removed: 0, changed: 0 } }] }] })
    await Promise.resolve()
    expect(service.runningExecutionId(conn.id, 'Finance', 'Warehouse', 'Load.dtsx')).toBeUndefined()

    // Next tick has diff = 0, but rowsDirty must force a retry and recover the row.
    handle.setTable(ssisExplorerProbe, 0, fakeTable([['Finance', 'Warehouse', 'Load.dtsx', '2', '200', '1', '3', '0']]))
    handle.emitTick({ type: 'live.tick', seq: 2, sampledAt: 2000, samples: [{ probe: ssisExplorerProbe, costMs: 1, effectiveIntervalMs: 10000, metrics: [1, 0, 0], tables: [{ table: 0, revision: 2, descriptor: dummyDesc, diff: { added: 0, removed: 0, changed: 0 } }] }] })
    await vi.waitFor(() => expect(service.runningExecutionId(conn.id, 'Finance', 'Warehouse', 'Load.dtsx')).toBe(200))
    service.dispose()
  })

  it('refreshes static places when filters change during the live-execution settle handoff', async () => {
    const fixture = workbenchFixture()
    fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true })
    fixture.api.push(readyBackend())
    const conn = connectionInfo('srv-settle-filter')
    fixture.connect(conn)
    const runModel = (status: number) => ({
      overview: { id: 101, folder: 'Finance', project: 'Warehouse', package: 'Load.dtsx', status, started: '2026-05-01T10:00:00Z', now: '2026-05-01T10:00:05Z', executedAs: 'sa', caller: 'sa', use32bit: false },
      counts: [], messages: [], truncated: false, tasks: [], tasksTruncated: false, parameters: [], runs: [], dataFlows: []
    })
    let call = 0
    let resolveSecond!: (value: { ok: true; value: { model: ReturnType<typeof runModel>; elapsedMs: number } }) => void
    fixture.api.executionSsis.mockImplementation(() => {
      call++
      if (call === 1) return Promise.resolve({ ok: true, value: { model: runModel(2), elapsedMs: 5 } })
      if (call === 2) return new Promise(resolve => { resolveSecond = resolve })
      return Promise.resolve({ ok: true, value: { model: runModel(7), elapsedMs: 5 } })
    })
    const liveHandles: ReturnType<typeof fakeLiveHandle>[] = []
    vi.spyOn(fixture.live, 'open').mockImplementation(spec => {
      const h = fakeLiveHandle()
      if (spec.source === 'ssis.execution') liveHandles.push(h)
      return h as unknown as LiveHandle
    })

    const docId = fixture.operations.openExecution(conn.id, 101)
    await vi.waitFor(() => expect(liveHandles).toHaveLength(1))
    const h = liveHandles[0]!
    // Trigger settle: starts static refresh #2 (still in flight).
    h.emitTick({ type: 'live.tick', seq: 1, sampledAt: 1000, samples: [{ probe: executionLiveProbe, costMs: 1, effectiveIntervalMs: 2000, status: [{ id: 'status', value: 7 }, { id: 'settled', value: 1 }] }] })
    expect(call).toBe(2)

    // User changes filter to Errors (120) during the settle reload: must call places.refresh with [120] instead of dead live setArgs!
    fixture.operations.setRunFilters(docId, { types: [120] })
    expect(h.setArgs).not.toHaveBeenCalled()
    expect(call).toBe(3)
    expect(fixture.api.executionSsis).toHaveBeenLastCalledWith(expect.objectContaining({ executionId: 101, types: [120] }))
    resolveSecond({ ok: true, value: { model: runModel(7), elapsedMs: 5 } })
    await vi.waitFor(() => expect(fixture.operations.executionHandle(docId)).toBeUndefined())
    fixture.dispose()
  })

  it('recovers when a ssis.execution live handle ends non-retryably and reopens cleanly on Refresh', async () => {
    const fixture = workbenchFixture()
    fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true })
    fixture.api.push(readyBackend())
    const conn = connectionInfo('srv-live-end')
    fixture.connect(conn)
    fixture.api.executionSsis.mockResolvedValue({
      ok: true,
      value: {
        model: {
          overview: { id: 99, folder: 'Finance', project: 'Warehouse', package: 'Load.dtsx', status: 2, started: '2026-05-01T10:00:00Z', now: '2026-05-01T10:00:05Z', executedAs: 'sa', caller: 'sa', use32bit: false },
          counts: [], messages: [], truncated: false, tasks: [], tasksTruncated: false, parameters: [], runs: [], dataFlows: []
        },
        elapsedMs: 5
      }
    })
    const liveHandles: ReturnType<typeof fakeLiveHandle>[] = []
    vi.spyOn(fixture.live, 'open').mockImplementation(spec => {
      const h = fakeLiveHandle()
      if (spec.source === 'ssis.execution') liveHandles.push(h)
      return h as unknown as LiveHandle
    })

    showInSeparateGroups(fixture)
    const docId = fixture.operations.openExecution(conn.id, 99)
    await vi.waitFor(() => expect(liveHandles).toHaveLength(1))
    const h1 = liveHandles[0]!
    h1.emitStatus({ status: 'ended', probes: {}, connectionId: conn.id, ended: { ended: 'disconnected' } as never })
    await vi.waitFor(() => expect(fixture.operations.executionHandle(docId)).toBeUndefined())
    expect(h1.disposed).toBe(true)
    const other = fixture.operations.openRunTab(conn.id, 100)
    await vi.waitFor(() => expect(fixture.ssisPlaces.run(fixture.operations.place(other)?.key)?.loading).toBe(false))
    expect(liveHandles).toHaveLength(1)
    expect(fixture.operations.get(docId)?.failedStreamKey).toBe(fixture.operations.place(docId)?.key)

    // Refreshing the run page reopens a fresh live execution handle while the execution is still running.
    fixture.operations.refreshPlace(docId)
    await vi.waitFor(() => expect(liveHandles).toHaveLength(2))
    const h2 = liveHandles[1]!
    // If the live handle ends with a retryable failure ('failed'), changing filters restarts it via setArgs + refresh().
    h2.emitStatus({ status: 'ended', probes: {}, connectionId: conn.id, ended: { ended: 'failed', code: 'TIMEOUT', message: 'timeout' } as never })
    fixture.operations.setRunFilters(docId, { types: [120] })
    expect(h2.setArgs).toHaveBeenCalledWith({ executionId: 99, types: [120] })
    expect(h2.refresh).toHaveBeenCalledTimes(1)
    fixture.dispose()
  })

  it('uses explorer: ownerKey, silences unavailable probes, and clears chips when failing in SsisExplorerStatusService', async () => {
    const conn = liveConn('srv-explorer-health')
    let ownerKey = ''
    let handle!: ReturnType<typeof fakeLiveHandle>
    const service = new SsisExplorerStatusService({
      connections: { getSnapshot: () => [conn], subscribe: () => () => {} },
      live: {
        open: (_spec, owner) => {
          ownerKey = owner.key
          handle = fakeLiveHandle()
          return handle as unknown as LiveHandle
        }
      },
      settings: { getSnapshot: () => ({ values: { 'liveData.explorerStatus': true } as never }), subscribe: () => () => {} },
      visibility: { get: () => true, subscribe: () => () => {} }
    })
    expect(ownerKey.startsWith('explorer:')).toBe(true)

    handle.setTable(ssisExplorerProbe, 0, fakeTable([['Finance', 'Warehouse', 'Load.dtsx', '2', '301', '1', '3', '0']]))
    handle.emitTick({ type: 'live.tick', seq: 1, sampledAt: 1000, samples: [{ probe: ssisExplorerProbe, costMs: 1, effectiveIntervalMs: 10000, metrics: [1, 0, 0], tables: [{ table: 0, revision: 1, descriptor: dummyDesc, diff: { added: 1, removed: 0, changed: 0 } }] }] })
    await vi.waitFor(() => expect(service.serverRunningCount(conn.id)).toBe(1))

    // Probe enters failing state: stale chips must clear immediately.
    handle.emitStatus({ status: 'live', subscriptionId: 'sub1', probes: { [ssisExplorerProbe]: { state: 'failing', intervalMs: 10000, effectiveIntervalMs: 10000 } }, connectionId: conn.id })
    await vi.waitFor(() => expect(service.serverRunningCount(conn.id)).toBeUndefined())

    // Probe enters unavailable state (e.g. Linux / SQL < 2016): view closes, disposes, and silences until refresh.
    handle.emitStatus({ status: 'live', subscriptionId: 'sub1', probes: { [ssisExplorerProbe]: { state: 'unavailable', intervalMs: 10000, effectiveIntervalMs: 10000 } }, connectionId: conn.id })
    expect(handle.disposed).toBe(true)
    service.dispose()
  })

  it('handles synchronously ended live handles (TOO_MANY_REQUESTS) in SsisWatchedService and SsisOperationsService', async () => {
    const conn = liveConn('srv-full-slots')
    const endedHandle = () => {
      const h = fakeLiveHandle()
      h.emitStatus({ status: 'ended', probes: {}, connectionId: conn.id, error: { code: 'TOO_MANY_REQUESTS', message: 'full' } })
      return h
    }

    const watched = new SsisWatchedService({
      api: { executeSsis: vi.fn() },
      live: { open: () => endedHandle() as unknown as LiveHandle },
      connections: { getSnapshot: () => [conn], subscribe: () => () => {} }
    })
    watched.watch({ connectionId: conn.id, server: conn.server, label: 'srv', executionId: 777, folder: 'F', project: 'P', package: 'Pkg.dtsx' })
    expect(watched.getSnapshot().runs[0]?.phase).toBe('unknown')
    watched.dispose()

    const fixture = workbenchFixture()
    fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true })
    fixture.api.push(readyBackend())
    const liveConnInfo = connectionInfo('srv-full-ops')
    fixture.connect(liveConnInfo)
    fixture.api.executionSsis.mockResolvedValue({
      ok: true,
      value: {
        model: {
          overview: { id: 888, folder: 'F', project: 'P', package: 'Pkg.dtsx', status: 2, started: '2026-05-01T10:00:00Z', now: '2026-05-01T10:00:05Z', executedAs: 'sa', caller: 'sa', use32bit: false },
          counts: [], messages: [], truncated: false, tasks: [], tasksTruncated: false, parameters: [], runs: [], dataFlows: []
        },
        elapsedMs: 5
      }
    })
    const opened: ReturnType<typeof fakeLiveHandle>[] = []
    vi.spyOn(fixture.live, 'open').mockImplementation(spec => {
      const h = spec.source === 'ssis.execution' ? endedHandle() : fakeLiveHandle()
      if (spec.source === 'ssis.execution') opened.push(h)
      return h as unknown as LiveHandle
    })
    const docId = fixture.operations.openExecution(liveConnInfo.id, 888)
    await vi.waitFor(() => expect(opened).toHaveLength(1))
    expect(opened[0]!.disposed).toBe(true)
    expect(fixture.operations.executionHandle(docId)).toBeUndefined()
    expect(fixture.operations.get(docId)?.failedStreamKey).toBe(fixture.operations.place(docId)?.key)
    fixture.operations.openRunTab(liveConnInfo.id, 888)
    await vi.waitFor(() => expect(opened).toHaveLength(2))
    expect(opened.every(handle => handle.disposed)).toBe(true)
    fixture.dispose()
  })
})
