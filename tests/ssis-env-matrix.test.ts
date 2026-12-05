import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import {
  ssisEnvApplySyncSchema,
  ssisEnvGenerateSyncScriptSchema,
  ssisEnvMatrixLoadSchema,
  type SsisEnvMatrixLoadView
} from '../src/shared/ssis-studio/env-matrix'
import {
  applySsisEnvSync,
  generateSsisEnvSyncScript,
  loadSsisEnvMatrix
} from '../src/main/ssis-studio/env-matrix'
import EnvMatrixTab from '../src/renderer/src/ssis-studio/EnvMatrixTab'
import ProjectParamsTab from '../src/renderer/src/ssis-studio/ProjectParamsTab'
import {
  buildProjectEnvPreview,
  groupServerColumnSpecs,
  makeLoadGroupKey,
  makeServerColumnKey,
  mergeMultiServerEnvMatrices,
  type SsisEnvServerColumnSpec
} from '../src/renderer/src/ssis-studio/env-matrix-merge'

const connUuid = '11111111-1111-4111-8111-111111111111'

const sampleMatrix: SsisEnvMatrixLoadView = {
  catalogAvailable: true,
  catalogDatabase: 'SSISDB',
  localProjectName: 'SalesEtl',
  localLocked: false,
  authMode: 'windows',
  engineEdition: 3,
  windowsAuthBlocked: false,
  windowsAuthMessage: null,
  catalogError: null,
  catalogErrorCode: null,
  folderName: 'Finance',
  projectName: 'SalesEtl',
  projectDeployed: true,
  folders: [{ folderId: 1, name: 'Finance', projects: [{ projectId: 10, name: 'SalesEtl' }] }],
  environments: [
    { folderName: 'Finance', environmentId: 101, environmentName: 'Dev', description: 'Dev', variableCount: 3 },
    { folderName: 'Finance', environmentId: 102, environmentName: 'QA', description: 'QA', variableCount: 2 },
    { folderName: 'Finance', environmentId: 103, environmentName: 'Prod', description: 'Prod', variableCount: 3 }
  ],
  columns: [
    { columnId: 'Finance/Dev', folderName: 'Finance', environmentName: 'Dev', displayLabel: 'Dev', isReferenced: true, referenceType: 'R', referenceId: 1, existsInCatalog: true, variableCount: 3 },
    { columnId: 'Finance/QA', folderName: 'Finance', environmentName: 'QA', displayLabel: 'QA', isReferenced: true, referenceType: 'R', referenceId: 2, existsInCatalog: true, variableCount: 2 },
    { columnId: 'Finance/Prod', folderName: 'Finance', environmentName: 'Prod', displayLabel: 'Prod', isReferenced: true, referenceType: 'R', referenceId: 3, existsInCatalog: true, variableCount: 3 }
  ],
  rows: [
    {
      rowId: '20:SalesEtl:BatchSize',
      rowKind: 'parameter',
      objectType: 20,
      objectName: 'SalesEtl',
      parameterName: 'BatchSize',
      dataType: 'Int32',
      isSupportedType: true,
      sensitive: false,
      required: false,
      hasLocalDefinition: true,
      hasRemoteDefinition: true,
      localDisplayValue: '1000',
      referencedVariableName: 'BatchSize',
      remoteValueType: 'R',
      cells: [
        { columnId: 'Finance/Dev', folderName: 'Finance', environmentName: 'Dev', status: 'Matched', variableName: 'BatchSize', variableDataType: 'Int32', variableSensitive: false, displayValue: '1000', isBoundReference: true, hasVariable: true, needsBinding: false, detail: 'Matched' },
        { columnId: 'Finance/QA', folderName: 'Finance', environmentName: 'QA', status: 'OverrideActive', variableName: 'BatchSize', variableDataType: 'Int32', variableSensitive: false, displayValue: '5000', isBoundReference: true, hasVariable: true, needsBinding: false, detail: 'Override' },
        { columnId: 'Finance/Prod', folderName: 'Finance', environmentName: 'Prod', status: 'OverrideActive', variableName: 'BatchSize', variableDataType: 'Int32', variableSensitive: false, displayValue: '50000', isBoundReference: true, hasVariable: true, needsBinding: false, detail: 'Override' }
      ]
    },
    {
      rowId: '20:SalesEtl:ApiSecret',
      rowKind: 'parameter',
      objectType: 20,
      objectName: 'SalesEtl',
      parameterName: 'ApiSecret',
      dataType: 'String',
      isSupportedType: true,
      sensitive: true,
      required: true,
      hasLocalDefinition: true,
      hasRemoteDefinition: true,
      localDisplayValue: '[Sensitive]',
      referencedVariableName: 'ApiSecret',
      remoteValueType: 'R',
      cells: [
        { columnId: 'Finance/Dev', folderName: 'Finance', environmentName: 'Dev', status: 'OverrideActive', variableName: 'ApiSecret', variableDataType: 'String', variableSensitive: true, displayValue: '[Sensitive]', isBoundReference: true, hasVariable: true, needsBinding: false, detail: 'Bound sensitive' },
        { columnId: 'Finance/QA', folderName: 'Finance', environmentName: 'QA', status: 'MissingRequired', variableName: 'ApiSecret', variableDataType: null, variableSensitive: null, displayValue: null, isBoundReference: true, hasVariable: false, needsBinding: false, detail: 'Missing required in QA' },
        { columnId: 'Finance/Prod', folderName: 'Finance', environmentName: 'Prod', status: 'SensitivityMismatch', variableName: 'ApiSecret', variableDataType: 'String', variableSensitive: false, displayValue: 'plain', isBoundReference: true, hasVariable: true, needsBinding: false, detail: 'Sensitivity mismatch' }
      ]
    }
  ],
  summary: {
    totalParameterRows: 2,
    totalOrphanRows: 0,
    matchedCells: 1,
    overrideActiveCells: 3,
    missingRequiredCells: 1,
    typeMismatchCells: 0,
    sensitivityMismatchCells: 1,
    unreferencedLocalParamCells: 0,
    orphanEnvVariableCells: 0
  },
  warnings: []
}

describe('SSISDB Environment Matrix schemas & Main IPC handlers (PR 7D)', () => {
  it('enforces strict zod bounds on load, generateSyncScript, and applySync inputs', () => {
    expect(ssisEnvMatrixLoadSchema.safeParse({
      connectionId: connUuid,
      projectId: 'proj-1',
      selectedEnvironments: Array.from({ length: 8 }, (_, i) => ({ folderName: 'F', environmentName: `Env${i}` }))
    }).success).toBe(true)

    // > 8 environments rejected
    expect(ssisEnvMatrixLoadSchema.safeParse({
      connectionId: connUuid,
      projectId: 'proj-1',
      selectedEnvironments: Array.from({ length: 9 }, (_, i) => ({ folderName: 'F', environmentName: `Env${i}` }))
    }).success).toBe(false)

    // > 4,000-char string value rejected
    expect(ssisEnvGenerateSyncScriptSchema.safeParse({
      operations: [{ kind: 'createVariable', folderName: 'F', environmentName: 'Dev', variableName: 'Long', dataType: 'String', value: 'x'.repeat(4_001) }]
    }).success).toBe(false)

    // NUL byte rejected
    expect(ssisEnvApplySyncSchema.safeParse({
      connectionId: connUuid,
      projectId: 'proj-1',
      operations: [{ kind: 'createEnvironment', folderName: 'Fin\0ance', environmentName: 'Dev' }]
    }).success).toBe(false)

    // Unknown property rejected (strict)
    expect(ssisEnvMatrixLoadSchema.safeParse({
      connectionId: connUuid,
      projectId: 'proj-1',
      rootPath: 'C:\\sneaky'
    }).success).toBe(false)
  })

  it('refuses BigQuery connections, enforces Workspace Trust on applySync, and strips sensitive values on generateSyncScript', async () => {
    const invokeBackend = vi.fn(async () => sampleMatrix)
    const resolveConnectionProject = vi.fn(() => ({
      isStandalone: false,
      solutionSessionId: 'sess-1',
      canonicalRoot: '/workspace',
      canonicalPath: '/workspace/SalesEtl/SalesEtl.dtproj',
      projectKey: 'salesetl',
      projectId: 'proj-1',
      projectName: 'SalesEtl',
      packages: []
    }))

    // BigQuery connection rejected before calling backend
    await expect(loadSsisEnvMatrix({
      session: { resolveConnectionProject, invokeBackend } as never,
      providerOfConnection: () => 'bigquery'
    }, { connectionId: connUuid, projectId: 'proj-1' })).rejects.toThrow(/SQL Server/)
    expect(invokeBackend).not.toHaveBeenCalled()

    // Untrusted workspace rejected before calling backend on applySync
    await expect(applySsisEnvSync({
      session: { resolveConnectionProject, invokeBackend } as never,
      trust: { isTrusted: async () => false },
      providerOfConnection: () => 'sqlserver'
    }, {
      connectionId: connUuid,
      projectId: 'proj-1',
      operations: [{ kind: 'createEnvironment', folderName: 'Finance', environmentName: 'Prod' }]
    })).rejects.toMatchObject({ code: 'SSIS_UNTRUSTED_WORKSPACE' })
    expect(invokeBackend).not.toHaveBeenCalled()

    // generateSsisEnvSyncScript strips sensitive value before forwarding to backend
    const scriptInvoke = vi.fn(async (_method: string, _params: unknown) => ({
      script: '-- TODO: supply sensitive value for ApiSecret',
      catalogDatabase: 'SSISDB',
      operationCount: 1,
      sensitivePlaceholderCount: 1,
      warnings: [],
      refusals: []
    }))
    await generateSsisEnvSyncScript({
      session: { resolveConnectionProject, invokeBackend: scriptInvoke } as never
    }, {
      operations: [{ kind: 'createVariable', folderName: 'Finance', environmentName: 'Prod', variableName: 'ApiSecret', dataType: 'String', sensitive: true, value: 'MUST_BE_STRIPPED' }]
    })
    expect(scriptInvoke).toHaveBeenCalledOnce()
    const sentOps = (scriptInvoke.mock.calls[0]![1] as { operations: { value?: string }[] }).operations
    expect(sentOps[0]!.value).toBeUndefined()
  })

  it('renders EnvMatrixTab (Dev | QA | Prod) and ProjectParamsTab live SSISDB override badges cleanly', () => {
    const matrixHtml = renderToStaticMarkup(createElement(EnvMatrixTab, {
      projectId: 'proj-1',
      projectName: 'SalesEtl',
      trusted: true,
      connections: [{
        id: connUuid,
        server: 'sql-prod',
        database: 'SSISDB',
        serverVersion: '17.0',
        generation: 1,
        options: { server: 'sql-prod', database: 'SSISDB', authentication: 'windows', trustServerCertificate: true }
      }],
      cachedMatrix: sampleMatrix,
      activePreviewColumnKey: makeServerColumnKey(connUuid, 'Finance', 'Prod'),
      onLoadMatrix: async () => sampleMatrix,
      onGenerateSyncScript: async () => ({ script: '', catalogDatabase: 'SSISDB', operationCount: 0, sensitivePlaceholderCount: 0, warnings: [], refusals: [] }),
      onApplySync: async () => ({ ok: true, appliedCount: 0, elapsedMs: 1, steps: [] }),
      onOpenSqlScript: () => {},
      onTrustWorkspace: () => {},
      onPinEnvPreview: () => {}
    }))
    expect(matrixHtml).toContain('BatchSize')
    expect(matrixHtml).toContain('ApiSecret')
    expect(matrixHtml).toContain('Dev')
    expect(matrixHtml).toContain('QA')
    expect(matrixHtml).toContain('Prod')
    expect(matrixHtml).toContain('Missing Req')
    expect(matrixHtml).toContain('Sens. Mismatch')
    expect(matrixHtml).toContain('Generate Sync T-SQL')
    expect(matrixHtml).toContain('Apply Sync')

    const paramsHtml = renderToStaticMarkup(createElement(ProjectParamsTab, {
      projectId: 'proj-1',
      projectName: 'SalesEtl',
      loadParams: async () => ({ projectKey: 'salesetl', protectionLevel: 'DontSaveSensitive' as const, requiresPassword: false, locked: false, parameters: [] }),
      saveParams: async () => ({ projectKey: 'salesetl', protectionLevel: 'DontSaveSensitive' as const, requiresPassword: false, locked: false, parameters: [] }),
      setSecret: async () => true,
      ssisdbEnvName: 'SQL-PROD · Finance/AppEnv',
      ssisdbOverrides: { BatchSize: '50000' },
      ssisdbOverrideStatuses: { BatchSize: { status: 'OverrideActive', detail: 'Bound to BatchSize' } },
      onOpenEnvMatrix: () => {}
    }))
    expect(paramsHtml).toContain('SSISDB Ref: SQL-PROD · Finance/AppEnv')
    expect(paramsHtml).toContain('Env Matrix')
  })

  it('merges multi-server columns keyed by (connectionId, folderName, environmentName) with identical folder/env names across SQL-DEV, SQL-QA, and SQL-PROD', () => {
    const devConn = '11111111-1111-4111-8111-111111111111'
    const qaConn = '22222222-2222-4222-8222-222222222222'
    const prodConn = '33333333-3333-4333-8333-333333333333'

    const specs: readonly SsisEnvServerColumnSpec[] = [
      { key: makeServerColumnKey(devConn, 'Finance', 'AppEnv'), connectionId: devConn, serverLabel: 'SQL-DEV', serverEnvironment: 'Development', folderName: 'Finance', projectName: 'SalesEtl', environmentName: 'AppEnv' },
      { key: makeServerColumnKey(qaConn, 'Finance', 'AppEnv'), connectionId: qaConn, serverLabel: 'SQL-QA', serverEnvironment: 'Test', folderName: 'Finance', projectName: 'SalesEtl', environmentName: 'AppEnv' },
      { key: makeServerColumnKey(prodConn, 'Finance', 'AppEnv'), connectionId: prodConn, serverLabel: 'SQL-PROD', serverEnvironment: 'Production', folderName: 'Finance', projectName: 'SalesEtl', environmentName: 'AppEnv' }
    ]

    const groups = groupServerColumnSpecs(specs)
    expect(groups).toHaveLength(3)
    expect(groups.map(g => g.connectionId)).toEqual([devConn, qaConn, prodConn])

    const makeServerView = (value: string, status: 'Matched' | 'OverrideActive' | 'MissingRequired', windowsBlocked: boolean): SsisEnvMatrixLoadView => ({
      ...sampleMatrix,
      windowsAuthBlocked: windowsBlocked,
      windowsAuthMessage: windowsBlocked ? 'Windows Auth required (27123)' : null,
      columns: [{ columnId: 'Finance/AppEnv', folderName: 'Finance', environmentName: 'AppEnv', displayLabel: 'AppEnv', isReferenced: true, referenceType: 'R', referenceId: 1, existsInCatalog: true, variableCount: 2 }],
      rows: [{
        ...sampleMatrix.rows[0]!,
        cells: [{
          columnId: 'Finance/AppEnv',
          folderName: 'Finance',
          environmentName: 'AppEnv',
          status,
          variableName: 'BatchSize',
          variableDataType: 'Int32',
          variableSensitive: false,
          displayValue: status === 'MissingRequired' ? null : value,
          isBoundReference: true,
          hasVariable: status !== 'MissingRequired',
          needsBinding: false,
          detail: status
        }]
      }]
    })

    const resultsByGroup: Record<string, SsisEnvMatrixLoadView> = {
      [makeLoadGroupKey(devConn, 'Finance', 'SalesEtl')]: makeServerView('1000', 'Matched', false),
      [makeLoadGroupKey(qaConn, 'Finance', 'SalesEtl')]: makeServerView('5000', 'OverrideActive', false),
      [makeLoadGroupKey(prodConn, 'Finance', 'SalesEtl')]: makeServerView('50000', 'OverrideActive', true)
    }

    const merged = mergeMultiServerEnvMatrices(specs, resultsByGroup)
    expect(merged.columns).toHaveLength(3)
    expect(merged.columns.map(c => c.serverLabel)).toEqual(['SQL-DEV', 'SQL-QA', 'SQL-PROD'])
    expect(merged.columns[2]!.windowsAuthBlocked).toBe(true)
    expect(merged.rows).toHaveLength(1)
    expect(merged.rows[0]!.cells.map(c => c.displayValue)).toEqual(['1000', '5000', '50000'])
    expect(merged.summary.matchedCells).toBe(1)
    expect(merged.summary.overrideActiveCells).toBe(2)

    const prodPreview = buildProjectEnvPreview(merged, specs[2]!.key)
    expect(prodPreview?.envLabel).toBe('SQL-PROD · Finance/AppEnv')
    expect(prodPreview?.overrides).toEqual({ BatchSize: '50000' })

    const multiHtml = renderToStaticMarkup(createElement(EnvMatrixTab, {
      projectId: 'proj-1',
      projectName: 'SalesEtl',
      trusted: true,
      connections: [
        { id: devConn, server: 'SQL-DEV', database: 'SSISDB', serverVersion: '17.0', generation: 1, environment: 'Development', options: { server: 'SQL-DEV', database: 'SSISDB', authentication: 'windows', trustServerCertificate: true, environment: 'Development' } },
        { id: qaConn, server: 'SQL-QA', database: 'SSISDB', serverVersion: '17.0', generation: 1, environment: 'Test', options: { server: 'SQL-QA', database: 'SSISDB', authentication: 'windows', trustServerCertificate: true, environment: 'Test' } },
        { id: prodConn, server: 'SQL-PROD', database: 'SSISDB', serverVersion: '17.0', generation: 1, environment: 'Production', options: { server: 'SQL-PROD', database: 'SSISDB', authentication: 'sql', trustServerCertificate: true, environment: 'Production' } }
      ],
      initialColumns: specs,
      initialResultsByGroup: resultsByGroup,
      activePreviewColumnKey: specs[2]!.key,
      onLoadMatrix: async () => sampleMatrix,
      onGenerateSyncScript: async () => ({ script: '', catalogDatabase: 'SSISDB', operationCount: 0, sensitivePlaceholderCount: 0, warnings: [], refusals: [] }),
      onApplySync: async () => ({ ok: true, appliedCount: 0, elapsedMs: 1, steps: [] }),
      onOpenSqlScript: () => {},
      onTrustWorkspace: () => {},
      onPinEnvPreview: () => {}
    }))
    expect(multiHtml).toContain('SQL-DEV')
    expect(multiHtml).toContain('SQL-QA')
    expect(multiHtml).toContain('SQL-PROD')
    expect(multiHtml).toContain('DEV')
    expect(multiHtml).toContain('TEST')
    expect(multiHtml).toContain('PROD')
    expect(multiHtml).toContain('Finance / AppEnv')
    expect(multiHtml).toContain('Add Server / Environment')
  })
})
