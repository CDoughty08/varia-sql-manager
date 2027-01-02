// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { act, createElement } from 'react'
import { deferred } from './fixtures/documents'
import { EnvMatrixSessionStore } from '../src/renderer/src/ssis-studio/env-matrix/EnvMatrixSessionStore'
import { createRoot } from 'react-dom/client'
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
import EnvMatrixTab, { buildSyncOperationsForItems } from '../src/renderer/src/ssis-studio/EnvMatrixTab'
import ProjectParamsTab from '../src/renderer/src/ssis-studio/ProjectParamsTab'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import {
  buildProjectEnvPreview,
  defaultActionForCell,
  envMatrixRowMatches,
  groupServerColumnSpecs,
  initialSyncDraft,
  makeLoadGroupKey,
  makeServerColumnKey,
  makeUnavailableEnvMatrixView,
  mergeMultiServerEnvMatrices,
  refreshQueuedSyncs,
  type SsisEnvServerColumnSpec
} from '../src/renderer/src/ssis-studio/env-matrix-merge'

const connUuid = '11111111-1111-4111-8111-111111111111'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const matrixCleanups: (() => void)[] = []

afterEach(() => {
  for (const fn of matrixCleanups.splice(0)) fn()
  document.body.innerHTML = ''
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function mountMatrix(element: ReturnType<typeof createElement>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => { root.render(element) })
  matrixCleanups.push(() => { act(() => { root.unmount() }); host.remove() })
  return { host, root }
}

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
        { columnId: 'Finance/Dev', folderName: 'Finance', environmentName: 'Dev', status: 'Matched', variableName: 'BatchSize', variableDataType: 'Int32', variableSensitive: false, displayValue: '1000', valueMasked: false, isBoundReference: true, hasVariable: true, needsBinding: false, detail: 'Matched' },
        { columnId: 'Finance/QA', folderName: 'Finance', environmentName: 'QA', status: 'OverrideActive', variableName: 'BatchSize', variableDataType: 'Int32', variableSensitive: false, displayValue: '5000', valueMasked: false, isBoundReference: true, hasVariable: true, needsBinding: false, detail: 'Override' },
        { columnId: 'Finance/Prod', folderName: 'Finance', environmentName: 'Prod', status: 'OverrideActive', variableName: 'BatchSize', variableDataType: 'Int32', variableSensitive: false, displayValue: '50000', valueMasked: false, isBoundReference: true, hasVariable: true, needsBinding: false, detail: 'Override' }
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
        { columnId: 'Finance/Dev', folderName: 'Finance', environmentName: 'Dev', status: 'OverrideActive', variableName: 'ApiSecret', variableDataType: 'String', variableSensitive: true, displayValue: '[Sensitive]', valueMasked: true, isBoundReference: true, hasVariable: true, needsBinding: false, detail: 'Bound sensitive' },
        { columnId: 'Finance/QA', folderName: 'Finance', environmentName: 'QA', status: 'MissingRequired', variableName: 'ApiSecret', variableDataType: null, variableSensitive: null, displayValue: null, valueMasked: false, isBoundReference: true, hasVariable: false, needsBinding: false, detail: 'Missing required in QA' },
        { columnId: 'Finance/Prod', folderName: 'Finance', environmentName: 'Prod', status: 'SensitivityMismatch', variableName: 'ApiSecret', variableDataType: 'String', variableSensitive: false, displayValue: '[Sensitive]', valueMasked: true, isBoundReference: true, hasVariable: true, needsBinding: false, detail: 'Sensitivity mismatch' }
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
      operations: [
        { kind: 'createVariable', folderName: 'Finance', environmentName: 'Prod', variableName: 'ApiSecret', dataType: 'String', sensitive: true, value: 'MUST_BE_STRIPPED' },
        { kind: 'createVariable', folderName: 'Finance', environmentName: 'Prod', variableName: 'Region', dataType: 'String', sensitive: false, writeOnly: true, value: 'STRIP_REPLACEMENT' }
      ]
    })
    expect(scriptInvoke).toHaveBeenCalledOnce()
    const sentOps = (scriptInvoke.mock.calls[0]![1] as { operations: { value?: string }[] }).operations
    expect(sentOps[0]!.value).toBeUndefined()
    expect(sentOps[1]).toMatchObject({ writeOnly: true, sensitive: false })
    expect(sentOps[1]!.value).toBeUndefined()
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
      cachedMatrix: { ...sampleMatrix, connectionId: connUuid },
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
    expect(matrixHtml).toContain('Missing req')
    expect(matrixHtml).toContain('Sens. mismatch')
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
          displayValue: status === 'MissingRequired' ? null : value, valueMasked: false,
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

  it('handles Absolute (A) cross-folder references (Finance project -> SharedEnvs/Prod) across grouping, merging, and sync operation folders', () => {
    const prodConn = '33333333-3333-4333-8333-333333333333'
    const spec: SsisEnvServerColumnSpec = {
      key: makeServerColumnKey(prodConn, 'SharedEnvs', 'Prod'),
      connectionId: prodConn,
      serverLabel: 'SQL-PROD',
      serverEnvironment: 'Production',
      folderName: 'SharedEnvs',
      projectFolderName: 'Finance',
      projectName: 'SalesEtl',
      environmentName: 'Prod'
    }

    const groups = groupServerColumnSpecs([spec])
    expect(groups).toHaveLength(1)
    expect(groups[0]!.projectFolderName).toBe('Finance')
    expect(groups[0]!.selectedEnvironments).toEqual([{ folderName: 'SharedEnvs', environmentName: 'Prod' }])

    const absView: SsisEnvMatrixLoadView = {
      ...sampleMatrix,
      folderName: 'Finance',
      projectName: 'SalesEtl',
      columns: [
        { columnId: 'SharedEnvs/Prod', folderName: 'SharedEnvs', environmentName: 'Prod', displayLabel: 'SharedEnvs / Prod', isReferenced: true, referenceType: 'A', referenceId: 7, existsInCatalog: true, variableCount: 1 }
      ],
      rows: [
        {
          ...sampleMatrix.rows[0]!,
          referencedVariableName: null,
          remoteValueType: null,
          cells: [
            {
              columnId: 'SharedEnvs/Prod',
              folderName: 'SharedEnvs',
              environmentName: 'Prod',
              status: 'UnreferencedLocalParam',
              variableName: null,
              variableDataType: null,
              variableSensitive: null,
              displayValue: null, valueMasked: false,
              isBoundReference: false,
              hasVariable: false,
              needsBinding: true,
              detail: 'Missing in SharedEnvs/Prod'
            }
          ]
        }
      ]
    }

    const merged = mergeMultiServerEnvMatrices([spec], {
      [makeLoadGroupKey(prodConn, 'Finance', 'SalesEtl')]: absView
    })
    expect(merged.columns).toHaveLength(1)
    expect(merged.columns[0]!.folderName).toBe('SharedEnvs')
    expect(merged.columns[0]!.projectFolderName).toBe('Finance')
    expect(merged.columns[0]!.referenceType).toBe('A')
    expect(merged.rows).toHaveLength(1)
    const cell = merged.rows[0]!.cells[0]!
    expect(cell.folderName).toBe('SharedEnvs')
    expect(cell.projectFolderName).toBe('Finance')

    const ops = buildSyncOperationsForItems([
      {
        key: `${merged.rows[0]!.rowId}::${cell.columnKey}`,
        row: merged.rows[0]!,
        cell,
        actionKind: 'createVariable',
        draftValue: '50000'
      }
    ], 'SalesEtl')
    expect(ops).toHaveLength(2)
    expect(ops[0]).toMatchObject({ kind: 'createVariable', folderName: 'SharedEnvs', environmentName: 'Prod', variableName: 'BatchSize' })
    expect(ops[1]).toMatchObject({ kind: 'bindParameterToEnvVar', folderName: 'Finance', projectName: 'SalesEtl', parameterName: 'BatchSize', referencedVariableName: 'BatchSize' })
  })

  it('builds per-cell sync operations independently across servers without leaking Server A referencedVariableName onto Server B', () => {
    const devConn = '11111111-1111-4111-8111-111111111111'
    const qaConn = '22222222-2222-4222-8222-222222222222'
    const specs: readonly SsisEnvServerColumnSpec[] = [
      { key: makeServerColumnKey(devConn, 'Finance', 'Dev'), connectionId: devConn, serverLabel: 'SQL-DEV', folderName: 'Finance', projectFolderName: 'Finance', projectName: 'SalesEtl', environmentName: 'Dev' },
      { key: makeServerColumnKey(qaConn, 'Finance', 'QA'), connectionId: qaConn, serverLabel: 'SQL-QA', folderName: 'Finance', projectFolderName: 'Finance', projectName: 'SalesEtl', environmentName: 'QA' }
    ]

    const devView: SsisEnvMatrixLoadView = {
      ...sampleMatrix,
      columns: [{ columnId: 'Finance/Dev', folderName: 'Finance', environmentName: 'Dev', displayLabel: 'Dev', isReferenced: true, referenceType: 'R', referenceId: 1, existsInCatalog: true, variableCount: 1 }],
      rows: [{
        ...sampleMatrix.rows[0]!,
        referencedVariableName: 'VarA_DevOnly',
        cells: [{
          columnId: 'Finance/Dev', folderName: 'Finance', environmentName: 'Dev',
          status: 'Matched', variableName: 'VarA_DevOnly', variableDataType: 'Int32', variableSensitive: false,
          displayValue: '1000', valueMasked: false, isBoundReference: true, hasVariable: true, needsBinding: false, detail: 'Matched'
        }]
      }]
    }
    const qaView: SsisEnvMatrixLoadView = {
      ...sampleMatrix,
      columns: [{ columnId: 'Finance/QA', folderName: 'Finance', environmentName: 'QA', displayLabel: 'QA', isReferenced: true, referenceType: 'R', referenceId: 2, existsInCatalog: true, variableCount: 1 }],
      rows: [{
        ...sampleMatrix.rows[0]!,
        referencedVariableName: null,
        cells: [{
          columnId: 'Finance/QA', folderName: 'Finance', environmentName: 'QA',
          status: 'UnreferencedLocalParam', variableName: 'VarB_Qa', variableDataType: null, variableSensitive: null,
          displayValue: null, valueMasked: false, isBoundReference: false, hasVariable: false, needsBinding: true, detail: 'Unbound in QA'
        }]
      }]
    }

    const merged = mergeMultiServerEnvMatrices(specs, {
      [makeLoadGroupKey(devConn, 'Finance', 'SalesEtl')]: devView,
      [makeLoadGroupKey(qaConn, 'Finance', 'SalesEtl')]: qaView
    })
    const qaCell = merged.rows[0]!.cells[1]!
    const qaOps = buildSyncOperationsForItems([
      {
        key: `${merged.rows[0]!.rowId}::${qaCell.columnKey}`,
        row: merged.rows[0]!,
        cell: qaCell,
        actionKind: 'createVariable',
        draftValue: '5000'
      }
    ], 'SalesEtl')
    expect(qaOps).toHaveLength(2)
    expect(qaOps[0]).toMatchObject({ kind: 'createVariable', variableName: 'VarB_Qa' })
    expect(qaOps[1]).toMatchObject({ kind: 'bindParameterToEnvVar', folderName: 'Finance', referencedVariableName: 'VarB_Qa' })
  })

  it('keeps healthy servers visible when one server returns an unavailable fallback and preserves pinned multi-server preview on refresh', async () => {
    const devConn = '11111111-1111-4111-8111-111111111111'
    const badConn = '99999999-9999-4999-8999-999999999999'
    const specs: readonly SsisEnvServerColumnSpec[] = [
      { key: makeServerColumnKey(devConn, 'Finance', 'Dev'), connectionId: devConn, serverLabel: 'SQL-DEV', folderName: 'Finance', projectFolderName: 'Finance', projectName: 'SalesEtl', environmentName: 'Dev' },
      { key: makeServerColumnKey(badConn, 'Finance', 'Prod'), connectionId: badConn, serverLabel: 'SQL-BROKEN', folderName: 'Finance', projectFolderName: 'Finance', projectName: 'SalesEtl', environmentName: 'Prod' }
    ]

    const merged = mergeMultiServerEnvMatrices(specs, {
      [makeLoadGroupKey(devConn, 'Finance', 'SalesEtl')]: sampleMatrix,
      [makeLoadGroupKey(badConn, 'Finance', 'SalesEtl')]: makeUnavailableEnvMatrixView('SalesEtl', 'Finance', 'TCP connection timed out')
    })
    expect(merged.columns[0]!.catalogError).toBeNull()
    expect(merged.columns[1]!.catalogError).toBe('TCP connection timed out')
    const batchRow = merged.rows.find(r => r.parameterName === 'BatchSize')!
    expect(batchRow.cells[0]!.displayValue).toBe('1000')
    expect(batchRow.cells[1]!.unavailableReason).toBe('TCP connection timed out')

    // SsisStudioService.loadEnvMatrix must not overwrite an existing pinned multi-server column key on refresh.
    const pinnedKey = makeServerColumnKey(devConn, 'Finance', 'Prod')
    const svc = new SsisStudioService({
      ssisStudio: {
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {},
        getWorkspace: async () => ({ ok: false as const, error: 'none' }),
        listRecent: async () => ({ ok: true as const, value: [] }),
        listVault: async () => ({ ok: true as const, value: [] }),
        loadEnvMatrix: vi.fn(async () => ({ ok: true as const, value: sampleMatrix }))
      }
    } as never)
    try {
      svc.setProjectEnvPreview('proj-1', {
        columnKey: pinnedKey,
        envLabel: 'SQL-PROD · Finance/Prod',
        overrides: { BatchSize: '50000' },
        statuses: { BatchSize: { status: 'OverrideActive', detail: 'Prod override' } }
      })
      await svc.loadEnvMatrix({ connectionId: devConn, projectId: 'proj-1' })
      expect(svc.getSnapshot().envPreviewColumnByProject['proj-1']).toBe(pinnedKey)
      expect(svc.getSnapshot().envPreviewByProject['proj-1']?.envLabel).toBe('SQL-PROD · Finance/Prod')
    } finally {
      svc.dispose()
    }
  })

  it('disambiguates makeServerColumnKey by projectFolderName/projectName and marks missing/deleted environments unavailable instead of MissingRequired createVariable', () => {
    const sharedKeyA = makeServerColumnKey(connUuid, 'SharedEnvs', 'Prod', 'Finance', 'SalesEtl')
    const sharedKeyB = makeServerColumnKey(connUuid, 'SharedEnvs', 'Prod', 'Operations', 'InventoryEtl')
    expect(sharedKeyA).not.toBe(sharedKeyB)

    const liveConn = '11111111-1111-4111-8111-111111111111'
    const deletedEnvConn = '22222222-2222-4222-8222-222222222222'
    const specs: readonly SsisEnvServerColumnSpec[] = [
      { key: makeServerColumnKey(liveConn, 'Finance', 'Dev', 'Finance', 'SalesEtl'), connectionId: liveConn, serverLabel: 'SQL-DEV', folderName: 'Finance', projectFolderName: 'Finance', projectName: 'SalesEtl', environmentName: 'Dev' },
      { key: makeServerColumnKey(deletedEnvConn, 'Finance', 'DeletedEnv', 'Finance', 'SalesEtl'), connectionId: deletedEnvConn, serverLabel: 'SQL-QA', folderName: 'Finance', projectFolderName: 'Finance', projectName: 'SalesEtl', environmentName: 'DeletedEnv' }
    ]

    const deletedEnvView: SsisEnvMatrixLoadView = {
      ...sampleMatrix,
      columns: [
        { columnId: 'Finance/DeletedEnv', folderName: 'Finance', environmentName: 'DeletedEnv', displayLabel: 'DeletedEnv', isReferenced: true, referenceType: 'R', referenceId: 9, existsInCatalog: false, variableCount: 0 }
      ],
      rows: sampleMatrix.rows.map(r => ({ ...r, cells: [] }))
    }

    const merged = mergeMultiServerEnvMatrices(specs, {
      [makeLoadGroupKey(liveConn, 'Finance', 'SalesEtl')]: sampleMatrix,
      [makeLoadGroupKey(deletedEnvConn, 'Finance', 'SalesEtl')]: deletedEnvView
    })

    const apiSecretRow = merged.rows.find(r => r.parameterName === 'ApiSecret')!
    const deletedCell = apiSecretRow.cells[1]!
    expect(deletedCell.unavailableReason).toMatch(/DeletedEnv/)
    expect(deletedCell.status).not.toBe('MissingRequired')
    expect(deletedCell.needsBinding).toBe(false)
    expect(merged.summary.missingRequiredCells).toBe(0)
  })

  it('resets state on projectId change, loads only newly added server column without clearing queuedMap, scrubs only dispatched server secrets, and refreshes succeeded servers on partial apply', async () => {
    const devConn = '11111111-1111-4111-8111-111111111111'
    const qaConn = '22222222-2222-4222-8222-222222222222'
    const prodConn = '33333333-3333-4333-8333-333333333333'

    const connections = [
      { id: devConn, server: 'SQL-DEV', displayName: 'SQL-DEV', database: 'SSISDB', serverVersion: '16.0', generation: 1, options: { server: 'SQL-DEV', database: 'SSISDB', authentication: 'windows' as const, trustServerCertificate: true } },
      { id: qaConn, server: 'SQL-QA', displayName: 'SQL-QA', database: 'SSISDB', serverVersion: '16.0', generation: 1, options: { server: 'SQL-QA', database: 'SSISDB', authentication: 'windows' as const, trustServerCertificate: true } },
      { id: prodConn, server: 'SQL-PROD', displayName: 'SQL-PROD', database: 'SSISDB', serverVersion: '16.0', generation: 1, options: { server: 'SQL-PROD', database: 'SSISDB', authentication: 'sql' as const, trustServerCertificate: true } }
    ]

    const makeView = (env: string, windowsBlocked: boolean): SsisEnvMatrixLoadView => ({
      ...sampleMatrix,
      windowsAuthBlocked: windowsBlocked,
      windowsAuthMessage: windowsBlocked ? 'Windows Auth required (27123)' : null,
      environments: [{ folderName: 'Finance', environmentId: 1, environmentName: env, description: env, variableCount: 1 }],
      columns: [{ columnId: `Finance/${env}`, folderName: 'Finance', environmentName: env, displayLabel: env, isReferenced: true, referenceType: 'R', referenceId: 1, existsInCatalog: true, variableCount: 1 }],
      rows: [
        {
          ...sampleMatrix.rows[1]!, // ApiSecret (sensitive, required)
          cells: [{
            columnId: `Finance/${env}`, folderName: 'Finance', environmentName: env,
            status: 'MissingRequired', variableName: 'ApiSecret', variableDataType: null, variableSensitive: null,
            displayValue: null, valueMasked: false, isBoundReference: true, hasVariable: false, needsBinding: false, detail: `Missing in ${env}`
          }]
        }
      ]
    })

    const devSpec: SsisEnvServerColumnSpec = { key: makeServerColumnKey(devConn, 'Finance', 'Dev', 'Finance', 'SalesEtl'), connectionId: devConn, serverLabel: 'SQL-DEV', folderName: 'Finance', projectFolderName: 'Finance', projectName: 'SalesEtl', environmentName: 'Dev' }
    const qaSpec: SsisEnvServerColumnSpec = { key: makeServerColumnKey(qaConn, 'Finance', 'QA', 'Finance', 'SalesEtl'), connectionId: qaConn, serverLabel: 'SQL-QA', folderName: 'Finance', projectFolderName: 'Finance', projectName: 'SalesEtl', environmentName: 'QA' }
    const prodSpec: SsisEnvServerColumnSpec = { key: makeServerColumnKey(prodConn, 'Finance', 'Prod', 'Finance', 'SalesEtl'), connectionId: prodConn, serverLabel: 'SQL-PROD', folderName: 'Finance', projectFolderName: 'Finance', projectName: 'SalesEtl', environmentName: 'Prod' }

    const onLoadMatrix = vi.fn().mockImplementation(async (input: { connectionId: string }) => {
      if (input.connectionId === devConn) return makeView('Dev', false)
      if (input.connectionId === qaConn) return makeView('QA', false)
      return makeView('Prod', true)
    })

    const onApplySync = vi.fn()
      .mockResolvedValueOnce({ ok: true, appliedCount: 1, elapsedMs: 12, steps: [] })
      .mockResolvedValueOnce({ ok: false, appliedCount: 0, elapsedMs: 10, errorMessage: 'Permission denied on QA', steps: [] })

    const { host, root } = mountMatrix(createElement(EnvMatrixTab, {
      projectId: 'proj-1',
      projectName: 'SalesEtl',
      trusted: true,
      connections,
      initialColumns: [devSpec, qaSpec, prodSpec],
      initialResultsByGroup: {
        [makeLoadGroupKey(devConn, 'Finance', 'SalesEtl')]: makeView('Dev', false),
        [makeLoadGroupKey(qaConn, 'Finance', 'SalesEtl')]: makeView('QA', false),
        [makeLoadGroupKey(prodConn, 'Finance', 'SalesEtl')]: makeView('Prod', true)
      },
      onLoadMatrix,
      onGenerateSyncScript: vi.fn(),
      onApplySync,
      onOpenSqlScript: vi.fn(),
      onTrustWorkspace: vi.fn(),
      onPinEnvPreview: vi.fn()
    }))

    // Write-only cells have no default to bulk-select. Queue all three manually.
    const selectSyncable = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Select Syncable'))!
    act(() => { selectSyncable.click() })
    expect(host.textContent).not.toContain('Clear (')
    for (const cell of host.querySelectorAll<HTMLInputElement>('input[aria-label^="Sync ApiSecret on"]')) act(() => { cell.click() })
    expect(host.textContent).toContain('Clear (3)')

    // Adding a new column loads ONLY the newly added group and preserves queuedMap!
    const addBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Add Server / Environment'))!
    await act(async () => { addBtn.click(); await Promise.resolve() })
    const connSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Target SQL Server Connection"]')!
    await act(async () => {
      connSelect.value = devConn
      connSelect.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    onLoadMatrix.mockClear()
    const projSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Target SSISDB Project"]')!
    // Change project folder/env via picker? Let's test Apply modal first with all 3 queued!
    const closePickerBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Close Add Column Picker"]')!
    act(() => { closePickerBtn.click() })
    expect(projSelect).toBeTruthy()

    // Open Apply Sync modal: windowsAuthBlocked PROD plan MUST be excluded from sensitive password inputs
    const applyOpenBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Apply Sync'))!
    act(() => { applyOpenBtn.click() })
    const applyDialog = document.querySelector<HTMLElement>('.ssis-env-apply-modal')!
    expect(applyDialog).toBeTruthy()
    expect(document.activeElement).toBe(applyDialog)

    expect(document.querySelector('input[aria-label="Secret Value for ApiSecret on SQL-DEV Dev"]')).toBeTruthy()
    expect(document.querySelector('input[aria-label="Secret Value for ApiSecret on SQL-QA QA"]')).toBeTruthy()
    expect(document.querySelector('input[aria-label="Secret Value for ApiSecret on SQL-PROD Prod"]')).toBeNull()

    const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    const devSecretInput = document.querySelector<HTMLInputElement>('input[aria-label="Secret Value for ApiSecret on SQL-DEV Dev"]')!
    const qaSecretInput = document.querySelector<HTMLInputElement>('input[aria-label="Secret Value for ApiSecret on SQL-QA QA"]')!
    act(() => {
      setVal.call(devSecretInput, 'dev-secret-1')
      devSecretInput.dispatchEvent(new Event('input', { bubbles: true }))
      setVal.call(qaSecretInput, 'qa-secret-2')
      qaSecretInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    // Click single-server "Apply Target" on SQL-DEV: scrubs ONLY SQL-DEV secret (SQL-QA secret stays!), refreshes SQL-DEV!
    const applyTargetBtns = [...applyDialog.querySelectorAll('button')].filter(b => b.textContent?.trim() === 'Apply Target')
    await act(async () => {
      applyTargetBtns[0]!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onApplySync).toHaveBeenCalledTimes(1)
    expect(onLoadMatrix).toHaveBeenCalledTimes(1)
    expect(onLoadMatrix).toHaveBeenCalledWith(expect.objectContaining({ connectionId: devConn }))
    // QA secret was NOT wiped when applying DEV only!
    const qaSecretAfterDev = document.querySelector<HTMLInputElement>('input[aria-label="Secret Value for ApiSecret on SQL-QA QA"]')!
    expect(qaSecretAfterDev.value).toBe('qa-secret-2')

    // Partial failure on multi-server Apply Ready (DEV succeeds + QA fails): DEV still refreshes even though allSucceeded is false!
    const devCheckAgain = document.querySelector<HTMLInputElement>('input[aria-label="Sync ApiSecret on SQL-DEV Dev"]')!
    act(() => { devCheckAgain.click() })
    const devSecretAgain = document.querySelector<HTMLInputElement>('input[aria-label="Secret Value for ApiSecret on SQL-DEV Dev"]')!
    act(() => {
      setVal.call(devSecretAgain, 'dev-secret-partial')
      devSecretAgain.dispatchEvent(new Event('input', { bubbles: true }))
    })
    onApplySync.mockReset().mockImplementation(async (input: { connectionId: string }) =>
      input.connectionId === devConn
        ? { ok: true, appliedCount: 1, elapsedMs: 9, steps: [] }
        : { ok: false, appliedCount: 0, elapsedMs: 8, errorMessage: 'Permission denied on QA', steps: [] }
    )
    onLoadMatrix.mockClear()
    const applyAllBtn = [...applyDialog.querySelectorAll('button')].find(b => b.textContent?.includes('Apply Ready'))!
    await act(async () => {
      applyAllBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onApplySync).toHaveBeenCalledTimes(2)
    expect(onLoadMatrix).toHaveBeenCalledTimes(1)
    expect(onLoadMatrix).toHaveBeenCalledWith(expect.objectContaining({ connectionId: devConn }))
    expect(document.body.textContent).toContain('Permission denied on QA')

    // Escape closes Apply modal cleanly
    act(() => {
      applyDialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(document.querySelector('.ssis-env-apply-modal')).toBeNull()

    // Changing projectId resets columns and queued state
    act(() => {
      root.render(createElement(EnvMatrixTab, {
        projectId: 'proj-2',
        projectName: 'OtherProject',
        trusted: true,
        connections: [],
        onLoadMatrix,
        onGenerateSyncScript: vi.fn(),
        onApplySync,
        onOpenSqlScript: vi.fn(),
        onTrustWorkspace: vi.fn(),
        onPinEnvPreview: vi.fn()
      }))
    })
    expect(host.textContent).not.toContain('Clear (')
    expect(host.textContent).toContain('0/8 cols')
  })

  it('preserves queuedMap when adding a new column, uses consistent row counts on status pills, matches env/folder/var names in search, and isolates draft typing renders', async () => {
    const devConn = '11111111-1111-4111-8111-111111111111'
    const qaConn = '22222222-2222-4222-8222-222222222222'
    const connections = [
      { id: devConn, server: 'SQL-DEV', displayName: 'SQL-DEV', database: 'SSISDB', serverVersion: '16.0', generation: 1, options: { server: 'SQL-DEV', database: 'SSISDB', authentication: 'windows' as const, trustServerCertificate: true } },
      { id: qaConn, server: 'SQL-QA', displayName: 'SQL-QA', environment: 'PROD', database: 'SSISDB', serverVersion: '16.0', generation: 1, options: { server: 'SQL-QA', database: 'SSISDB', authentication: 'windows' as const, trustServerCertificate: true } }
    ]

    const devSpec: SsisEnvServerColumnSpec = { key: makeServerColumnKey(devConn, 'Finance', 'Dev', 'Finance', 'SalesEtl'), connectionId: devConn, serverLabel: 'SQL-DEV', folderName: 'Finance', projectFolderName: 'Finance', projectName: 'SalesEtl', environmentName: 'Dev' }
    const devQaSpec: SsisEnvServerColumnSpec = { key: makeServerColumnKey(devConn, 'Finance', 'QA', 'Finance', 'SalesEtl'), connectionId: devConn, serverLabel: 'SQL-DEV', folderName: 'Finance', projectFolderName: 'Finance', projectName: 'SalesEtl', environmentName: 'QA' }

    const qaCatalogView: SsisEnvMatrixLoadView = {
      ...sampleMatrix,
      folderName: 'OpsFolder',
      environments: [{ folderName: 'OpsFolder', environmentId: 9, environmentName: 'BlueEnv', description: '', variableCount: 1 }],
      folders: [{ folderId: 9, name: 'OpsFolder', projects: [{ projectId: 90, name: 'SalesEtl' }] }],
      columns: [{ columnId: 'OpsFolder/BlueEnv', folderName: 'OpsFolder', environmentName: 'BlueEnv', displayLabel: 'BlueEnv', isReferenced: true, referenceType: 'R', referenceId: 9, existsInCatalog: true, variableCount: 1 }],
      rows: [{
        ...sampleMatrix.rows[0]!,
        cells: [{
          columnId: 'OpsFolder/BlueEnv', folderName: 'OpsFolder', environmentName: 'BlueEnv',
          status: 'OverrideActive', variableName: 'SpecialVarName', variableDataType: 'Int32', variableSensitive: false,
          displayValue: '999', valueMasked: false, isBoundReference: true, hasVariable: true, needsBinding: false, detail: 'Override'
        }]
      }]
    }

    const onLoadMatrix = vi.fn().mockResolvedValue(qaCatalogView)
    const onGenerateSyncScript = vi.fn().mockResolvedValue({
      script: '-- sync',
      catalogDatabase: 'SSISDB',
      operationCount: 1,
      sensitivePlaceholderCount: 0,
      warnings: [],
      refusals: []
    })

    const sessionStore = new EnvMatrixSessionStore()
    matrixCleanups.push(() => sessionStore.dispose())
    const ensureSpy = vi.spyOn(sessionStore, 'ensure')
    const notifySpy = vi.spyOn(sessionStore, 'notify')
    const { host } = mountMatrix(createElement(EnvMatrixTab, {
      projectId: 'proj-1',
      projectName: 'SalesEtl',
      trusted: true,
      connections,
      initialColumns: [devSpec, devQaSpec],
      initialResultsByGroup: {
        [makeLoadGroupKey(devConn, 'Finance', 'SalesEtl')]: sampleMatrix
      },
      onLoadMatrix,
      onGenerateSyncScript,
      onApplySync: vi.fn(),
      onOpenSqlScript: vi.fn(),
      onTrustWorkspace: vi.fn(),
      onPinEnvPreview: vi.fn(),
      sessionStore
    }))

    // Consistent ROW counts on status pills: BatchSize has OverrideActive in QA, ApiSecret has OverrideActive in Dev -> 2 rows (not 3 cells!)
    const labels = [...host.querySelectorAll('.ssis-filter-pill')].map(button => button.textContent)
    expect(labels).toContain('Override 2')
    for (const label of labels) expect(label).toMatch(/ \d+$/)

    // Queue BatchSize on SQL-DEV Dev
    const batchCheck = host.querySelector<HTMLInputElement>('input[aria-label="Sync BatchSize on SQL-DEV Dev"]')!
    act(() => { batchCheck.click() })
    expect(host.textContent).toContain('Clear (1)')

    // Typing in draft input stays isolated without re-rendering full matrix on each keystroke,
    // AND clicking Generate Sync T-SQL immediately uses the latest draft value!
    const draftInput = host.querySelector<HTMLInputElement>('input[aria-label="Sync Value for BatchSize on SQL-DEV Dev"]')!
    const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    vi.useFakeTimers()
    try {
      ensureSpy.mockClear()
      notifySpy.mockClear()
      for (const val of ['2', '25', '250', '2500']) {
        act(() => {
          setVal.call(draftInput, val)
          draftInput.dispatchEvent(new Event('input', { bubbles: true }))
        })
      }
      expect(ensureSpy).toHaveBeenCalledTimes(0)
      expect(notifySpy).toHaveBeenCalledTimes(0)
      expect(draftInput.value).toBe('2500')

      const genBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Generate Sync T-SQL'))!
      await act(async () => { genBtn.click(); await Promise.resolve() })
    } finally {
      vi.useRealTimers()
    }
    expect(onGenerateSyncScript).toHaveBeenCalledWith(expect.objectContaining({
      operations: [expect.objectContaining({ variableName: 'BatchSize', value: '2500' })]
    }))

    // Add a new server column (SQL-QA OpsFolder/BlueEnv): fetches ONLY SQL-QA group & keeps queued BatchSize!
    const addBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Add Server / Environment'))!
    await act(async () => { addBtn.click(); await Promise.resolve() })
    const connSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Target SQL Server Connection"]')!
    await act(async () => {
      connSelect.value = qaConn
      connSelect.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    // The bar cuts long names, so each list's tooltip has its choice in full.
    const pickerLists = [...host.querySelectorAll<HTMLSelectElement>('.ssis-env-picker-bar select')]
    expect(pickerLists.map(list => list.title)).toEqual(['SQL-QA [PROD]', 'OpsFolder', 'BlueEnv (1)', 'SalesEtl'])
    expect(pickerLists.map(list => list.selectedOptions[0]!.textContent)).toEqual(pickerLists.map(list => list.title))
    onLoadMatrix.mockClear()
    const addColBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Add Column')!
    await act(async () => { addColBtn.click(); await Promise.resolve() })
    expect(onLoadMatrix).toHaveBeenCalledTimes(1)
    expect(onLoadMatrix).toHaveBeenCalledWith(expect.objectContaining({ connectionId: qaConn, folderName: 'OpsFolder' }))
    expect(host.textContent).toContain('Clear (1)')

    // Search matches environment name, folder name, and variable name
    const searchInput = host.querySelector<HTMLInputElement>('input[aria-label="Filter Environment Matrix Rows"]')!
    act(() => {
      setVal.call(searchInput, 'SpecialVarName')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(host.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(host.textContent).toContain('BatchSize')

    act(() => {
      setVal.call(searchInput, 'OpsFolder/BlueEnv')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(host.querySelectorAll('tbody tr')).toHaveLength(2)

    act(() => {
      setVal.call(searchInput, 'NoSuchEnvFolder')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(host.textContent).toContain('No rows match the current filter.')
  })

  it('keeps masked values out of the search, the Project.params preview and the sync drafts, per server', () => {
    const devConn = '11111111-1111-4111-8111-111111111111'
    const prodConn = '33333333-3333-4333-8333-333333333333'
    const spec = (connectionId: string, serverLabel: string): SsisEnvServerColumnSpec => (
      { key: makeServerColumnKey(connectionId, 'Finance', 'Dev'), connectionId, serverLabel, folderName: 'Finance', projectName: 'SalesEtl', environmentName: 'Dev' }
    )
    const specs = [spec(devConn, 'SQL-DEV'), spec(prodConn, 'SQL-PROD')]
    const batch = sampleMatrix.rows[0]!
    const view = (sensitive: boolean, localDisplayValue: string, cell: Partial<typeof batch.cells[number]>): SsisEnvMatrixLoadView => ({
      ...sampleMatrix,
      columns: [sampleMatrix.columns[0]!],
      rows: [{ ...batch, sensitive, localDisplayValue, cells: [{ ...batch.cells[0]!, ...cell }] }]
    })
    // Plain on DEV; on PROD the deployed parameter is sensitive and its variable is not. A raw value stands in for a leak.
    const plain = view(false, 'local-1000', { displayValue: 'dev-5000', status: 'OverrideActive' })
    const masked = view(true, '[Sensitive]', { displayValue: 'raw-secret', valueMasked: true, status: 'SensitivityMismatch' })
    const merge = (order: readonly SsisEnvServerColumnSpec[]) => mergeMultiServerEnvMatrices(order, {
      [makeLoadGroupKey(devConn, 'Finance', 'SalesEtl')]: plain,
      [makeLoadGroupKey(prodConn, 'Finance', 'SalesEtl')]: masked
    })

    for (const order of [specs, [...specs].reverse()]) {
      const merged = merge(order)
      const row = merged.rows[0]!
      const dev = row.cells.find(c => c.connectionId === devConn)!
      const prod = row.cells.find(c => c.connectionId === prodConn)!
      expect(row).toMatchObject({ sensitive: true, localDisplayValue: '[Sensitive]' })

      expect(envMatrixRowMatches(row, 'raw-secret')).toBe(false)
      expect(envMatrixRowMatches(row, 'local-1000')).toBe(false)
      expect(envMatrixRowMatches(row, 'DEV-5000')).toBe(true)
      expect(envMatrixRowMatches(row, 'finance/dev')).toBe(true)

      expect(buildProjectEnvPreview(merged, prod.columnKey)?.overrides).toEqual({ BatchSize: '[SSISDB Sensitive]' })
      expect(buildProjectEnvPreview(merged, dev.columnKey)?.overrides).toEqual({ BatchSize: 'dev-5000' })

      // The other server's sensitivity neither empties this server's draft nor marks its variable sensitive.
      expect(initialSyncDraft(dev)).toBe('local-1000')
      expect(initialSyncDraft(prod)).toBe('')
      const [devOp, prodOp] = buildSyncOperationsForItems([dev, prod].map(cell => (
        { key: cell.columnKey, row, cell, actionKind: 'setVariableValue' as const, draftValue: 'typed' }
      )), 'SalesEtl')
      expect(devOp).toMatchObject({ sensitive: false, value: 'typed' })
      expect(prodOp).toMatchObject({ sensitive: false, writeOnly: true })
      expect(prodOp).not.toHaveProperty('value')
    }
  })

  it('drops a queued draft when a reload masks or uncovers its value, and keeps it otherwise', () => {
    const spec: SsisEnvServerColumnSpec = { key: makeServerColumnKey(connUuid, 'Finance', 'Dev', 'Finance', 'SalesEtl'), connectionId: connUuid, serverLabel: 'SQL-DEV', folderName: 'Finance', projectName: 'SalesEtl', environmentName: 'Dev' }
    const load = (valueMasked: boolean) => mergeMultiServerEnvMatrices([spec], {
      [makeLoadGroupKey(connUuid, 'Finance', 'SalesEtl')]: {
        ...sampleMatrix, rows: [{ ...sampleMatrix.rows[0]!, cells: [{ ...sampleMatrix.rows[0]!.cells[0]!, valueMasked, displayValue: valueMasked ? '[Sensitive]' : '5000' }] }]
      }
    })
    const plain = load(false)
    const masked = load(true)
    const queue = (matrix: typeof plain, draftValue: string) => ({ k: { key: 'k', row: matrix.rows[0]!, cell: matrix.rows[0]!.cells[0]!, actionKind: 'setVariableValue' as const, draftValue } })
    const covered = refreshQueuedSyncs(queue(plain, 'typed secret'), masked)
    expect(buildProjectEnvPreview(masked, spec.key)?.overrides).toEqual({ BatchSize: '[SSISDB Masked]' })
    expect(covered.resetKeys).toEqual(['k'])
    expect(covered.queued.k!.draftValue).toBe('')
    expect(buildSyncOperationsForItems(Object.values(covered.queued), 'SalesEtl')[0]).toMatchObject({ sensitive: false, writeOnly: true })
    expect(JSON.stringify(buildSyncOperationsForItems(Object.values(covered.queued), 'SalesEtl'))).not.toContain('typed secret')
    expect(refreshQueuedSyncs(queue(masked, ''), plain).queued.k!.draftValue).toBe(initialSyncDraft(plain.rows[0]!.cells[0]!))
    expect(refreshQueuedSyncs(queue(plain, 'typed'), load(false))).toMatchObject({ resetKeys: [], queued: { k: { draftValue: 'typed' } } })
  })

  it('keeps a queued sync through a reload only while it still does what was queued', () => {
    const spec: SsisEnvServerColumnSpec = { key: 'dev', connectionId: connUuid, serverLabel: 'SQL-DEV', folderName: 'Finance', projectName: 'SalesEtl', environmentName: 'Dev' }
    const load = (cell: Partial<SsisEnvMatrixLoadView['rows'][number]['cells'][number]>) => mergeMultiServerEnvMatrices([spec], {
      [makeLoadGroupKey(connUuid, 'Finance', 'SalesEtl')]: {
        ...sampleMatrix, rows: [{ ...sampleMatrix.rows[0]!, cells: [{ ...sampleMatrix.rows[0]!.cells[0]!, ...cell }] }]
      }
    }).rows[0]!
    const missing = load({ status: 'MissingRequired', hasVariable: false, needsBinding: true, displayValue: null })
    const unbound = load({ status: 'OverrideActive', hasVariable: true, needsBinding: true })
    const bound = load({ status: 'OverrideActive', hasVariable: true, needsBinding: false })
    const mismatch = load({ status: 'SensitivityMismatch', hasVariable: true, needsBinding: false })
    const after = (from: typeof missing, to: typeof missing) => {
      const item = { key: 'k', row: from, cell: from.cells[0]!, actionKind: defaultActionForCell(from, from.cells[0]!)!, draftValue: 'typed' }
      const matrix = { ...mergeMultiServerEnvMatrices([spec], {}), rows: [to] }
      return refreshQueuedSyncs({ k: item }, matrix).queued.k?.actionKind
    }
    expect(after(missing, missing)).toBe('createVariable')
    const masked = load({ status: 'MissingRequired', hasVariable: false, needsBinding: true, valueMasked: true })
    const sensitive = { ...masked, cells: [{ ...masked.cells[0]!, parameterSensitive: true }] }
    expect(after(sensitive, masked)).toBeUndefined()
    expect(after(masked, sensitive)).toBeUndefined()
    const item = { key: 'k', row: masked, cell: masked.cells[0]!, actionKind: 'createVariable' as const, draftValue: '' }
    const created = load({ status: 'OverrideActive', hasVariable: true, variableSensitive: false, needsBinding: true, valueMasked: true })
    const reloaded = { ...mergeMultiServerEnvMatrices([spec], {}), rows: [created] }
    expect(refreshQueuedSyncs({ k: item }, reloaded, new Map([[item, '']])).queued.k?.actionKind).toBe('bindParameterToEnvVar')
    expect(after(missing, unbound)).toBeUndefined()
    const createOnly = load({ status: 'OverrideActive', hasVariable: false, needsBinding: false, displayValue: null })
    expect(after(createOnly, unbound)).toBeUndefined()
    expect(after(createOnly, missing)).toBeUndefined()
    expect(after(missing, createOnly)).toBeUndefined()
    expect(after(bound, bound)).toBe('setVariableValue')
    const publicSet = load({ status: 'OverrideActive', valueMasked: true, variableSensitive: false })
    const secretSet = load({ status: 'OverrideActive', valueMasked: true, variableSensitive: true })
    expect(after(secretSet, publicSet)).toBeUndefined()
    // Bound elsewhere meanwhile, or no longer syncable: the queue must not go on to overwrite the variable.
    expect(after(unbound, bound)).toBeUndefined()
    expect(after(missing, bound)).toBeUndefined()
    expect(after(bound, mismatch)).toBeUndefined()
    // Rebound to another variable meanwhile: the draft was typed for the first one.
    expect(after(bound, load({ status: 'OverrideActive', hasVariable: true, needsBinding: false, variableName: 'AnotherVariable' }))).toBeUndefined()
  })

  function regionMatrix(needsBinding: boolean, value?: string, dataType = 'String'): SsisEnvMatrixLoadView {
    const existing = value !== undefined
    return {
      ...sampleMatrix, columns: [sampleMatrix.columns[0]!],
      rows: [{
        ...sampleMatrix.rows[0]!, rowId: '20:SalesEtl:Region', parameterName: 'Region', dataType,
        localDisplayValue: dataType === 'String' ? 'North' : '1', referencedVariableName: null, remoteValueType: 'V',
        cells: [{
          ...sampleMatrix.rows[0]!.cells[0]!, status: 'OverrideActive', variableName: existing ? 'Region' : null,
          variableDataType: existing ? dataType : null, variableSensitive: existing ? false : null,
          displayValue: value ?? null, isBoundReference: false, hasVariable: existing, needsBinding
        }]
      }]
    }
  }

  function queueRegion(cachedMatrix = regionMatrix(false), queueFirst = true) {
    const connection = { id: connUuid, server: 'SQL-DEV', database: 'SSISDB', serverVersion: '17.0', generation: 1, options: { server: 'SQL-DEV', database: 'SSISDB', authentication: 'windows' as const, trustServerCertificate: true } }
    const store = new EnvMatrixSessionStore()
    matrixCleanups.push(() => store.dispose())
    const reload = deferred<SsisEnvMatrixLoadView>()
    const script = vi.fn().mockResolvedValue({ script: '-- sync', operationCount: 1, sensitivePlaceholderCount: 0, warnings: [], refusals: [] })
    const apply = vi.fn().mockResolvedValue({ ok: false, appliedCount: 0, steps: [] })
    const { host } = mountMatrix(createElement(EnvMatrixTab, {
      projectId: 'proj-1', projectName: 'SalesEtl', trusted: true, connections: [connection],
      cachedMatrix: { ...cachedMatrix, connectionId: connUuid }, sessionStore: store, onLoadMatrix: () => reload.promise,
      onGenerateSyncScript: script, onApplySync: apply, onOpenSqlScript: vi.fn(), onTrustWorkspace: vi.fn(), onPinEnvPreview: vi.fn()
    }))
    const session = store.get('proj-1')!
    const button = (name: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.startsWith(name))!
    const press = (name: string) => act(async () => { button(name).click() })
    const check = () => host.querySelector<HTMLInputElement>('input[aria-label="Sync Region on SQL-DEV Dev"]')!
    const type = (value: string) => act(() => {
      const input = host.querySelector<HTMLInputElement>('.ssis-env-draft-input')!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    if (queueFirst) act(() => { check().click() })
    return { store, session, button, press, check, type, apply, script, reload, host }
  }

  function packageMatrix(defaults: readonly (string | null)[]): SsisEnvMatrixLoadView {
    const matrix = regionMatrix(true)
    const region = matrix.rows[0]!
    const parameterName = 'CM.Output.ConnectionString'
    return {
      ...matrix,
      rows: defaults.map((deployedDesignDefaultValue, index) => {
        const objectName = `Load${index}.dtsx`
        return {
          ...region, objectType: 30, objectName, parameterName, rowId: `30:${objectName}:${parameterName}`,
          hasLocalDefinition: false, localDisplayValue: null, deployedDesignDefaultValue,
          cells: [{ ...region.cells[0]!, status: 'UnreferencedLocalParam' }]
        }
      })
    }
  }

  it('bulk selects deployed package defaults and sends one shared Create with two named Binds to both Script and Apply', async () => {
    const value = 'Data Source=Reports;Initial Catalog=Warehouse'
    const { press, host, script, apply, session } = queueRegion(packageMatrix([value, value, null, '']), false)
    expect(host.textContent).toContain('Deployed default · ' + value)
    await press('Select Syncable')
    expect(Object.values(session.queuedMap).map(item => item.draftValue)).toEqual([value, value])
    await press('Generate Sync T-SQL')
    await press('Apply Sync')
    const dialog = document.querySelector('.ssis-env-apply-modal')!
    const steps = [...dialog.querySelectorAll('.ssis-env-op-item')].map(step => step.textContent)
    expect(steps).toHaveLength(3)
    expect(steps[0]).toContain(value)
    expect(steps[1]).toContain('Load0.dtsx')
    expect(steps[2]).toContain('Load1.dtsx')
    expect(dialog.textContent).toContain('Load2.dtsx')
    expect(dialog.textContent).toContain('Load3.dtsx')
    await press('Apply Ready')
    const operations = ssisEnvGenerateSyncScriptSchema.parse(script.mock.calls[0][0]).operations
    expect(operations).toMatchObject([
      { kind: 'createVariable', variableName: 'CM.Output.ConnectionString', value },
      { kind: 'bindParameterToEnvVar', objectName: 'Load0.dtsx' },
      { kind: 'bindParameterToEnvVar', objectName: 'Load1.dtsx' }
    ])
    expect(ssisEnvApplySyncSchema.parse(apply.mock.calls[0][0]).operations).toEqual(operations)
  })

  it('blocks conflicting defaults for a shared variable until the user resolves them', async () => {
    const { press, script, apply, type, session } = queueRegion(packageMatrix(['A', 'B']), false)
    await press('Select Syncable')
    await press('Generate Sync T-SQL')
    expect(script).not.toHaveBeenCalled()
    expect(session.error).toContain('Load0.dtsx')
    expect(session.error).toContain('Load1.dtsx')
    await press('Apply Sync')
    await press('Apply Ready')
    expect(apply).not.toHaveBeenCalled()
    await press('Cancel')
    type('B')
    await press('Generate Sync T-SQL')
    expect(script.mock.calls[0][0].operations).toMatchObject([{ value: 'B' }, { objectName: 'Load0.dtsx' }, { objectName: 'Load1.dtsx' }])
  })

  it.each([[false, false], [true, false], [false, true]] as const)('does not bulk-bind a parameter when another selected environment lacks its variable (reverse %s, literal %s)', async (reverse, literal) => {
    const otherId = '22222222-2222-4222-8222-222222222222'
    const dev = regionMatrix(true, 'North')
    const qa = { ...regionMatrix(!literal).rows[0]!.cells[0]!, status: literal ? 'OverrideActive' as const : 'MissingRequired' as const,
      displayValue: literal ? 'West' : null, columnId: 'Finance/QA', environmentName: 'QA' }
    const both = { ...dev, columns: sampleMatrix.columns.slice(0, 2),
      rows: [{ ...dev.rows[0]!, localDisplayValue: null, cells: [...dev.rows[0]!.cells, qa] }] }
    const connections = [connUuid, otherId].map((id, i) => ({
      id, server: 'SQL' + i, database: 'SSISDB', serverVersion: '17.0', generation: 1,
      options: { server: 'SQL' + i, database: 'SSISDB', authentication: 'windows' as const, trustServerCertificate: true }
    }))
    const specs = connections.flatMap(c => (c.id === connUuid ? ['Dev', 'QA'] : ['Dev']).map(env => ({
      key: makeServerColumnKey(c.id, 'Finance', env, 'Finance', 'SalesEtl'), connectionId: c.id, serverLabel: c.server,
      folderName: 'Finance', projectFolderName: 'Finance', projectName: 'SalesEtl', environmentName: env
    })))
    const script = vi.fn().mockResolvedValue({ script: '-- bind', catalogDatabase: 'SSISDB', operationCount: 1, sensitivePlaceholderCount: 0, refusals: [] })
    const apply = vi.fn().mockResolvedValue({ ok: false, appliedCount: 0, steps: [] })
    const { host } = mountMatrix(createElement(EnvMatrixTab, {
      projectId: 'proj-1', projectName: 'SalesEtl', trusted: true, connections,
      initialColumns: reverse ? specs.reverse() : specs,
      initialResultsByGroup: {
        [makeLoadGroupKey(connUuid, 'Finance', 'SalesEtl')]: both,
        [makeLoadGroupKey(otherId, 'Finance', 'SalesEtl')]: dev
      },
      onLoadMatrix: vi.fn(), onGenerateSyncScript: script, onApplySync: apply, onOpenSqlScript: vi.fn(),
      onTrustWorkspace: vi.fn(), onPinEnvPreview: vi.fn()
    }))
    const press = (name: string) => act(async () => { [...document.querySelectorAll('button')].find(b => b.textContent?.startsWith(name))!.click() })
    await press('Select Syncable')
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Sync Region on SQL0 Dev"]')!.checked).toBe(false)
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Sync Region on SQL0 QA"]')!.checked).toBe(false)
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Sync Region on SQL1 Dev"]')!.checked).toBe(true)
    await press('Generate Sync T-SQL')
    expect(script).toHaveBeenCalledTimes(1)
    await press('Apply Sync')
    await press('Apply Ready')
    expect(apply).toHaveBeenCalledTimes(1)
    expect(apply.mock.calls[0][0]).toMatchObject({ connectionId: otherId, operations: [{ kind: 'bindParameterToEnvVar' }] })
  })

  it('distinguishes a deliberately cleared String from an untouched missing default, including pending edits', async () => {
    const matrix = regionMatrix(true)
    const { press, script, type, apply } = queueRegion({ ...matrix, rows: [{ ...matrix.rows[0]!, localDisplayValue: null }] })
    await press('Generate Sync T-SQL')
    expect(script).not.toHaveBeenCalled()
    await press('Apply Sync')
    await press('Apply Ready')
    expect(apply).not.toHaveBeenCalled()
    await press('Cancel')
    type('West')
    type('')
    await press('Generate Sync T-SQL')
    expect(script.mock.calls[0][0].operations[0]).toMatchObject({ kind: 'createVariable', value: '' })
    await press('Apply Sync')
    expect(document.querySelector('.ssis-env-apply-modal')!.textContent).toContain('(empty string)')
    await press('Apply Ready')
    expect(apply.mock.calls[0][0].operations[0]).toMatchObject({ kind: 'createVariable', value: '' })
  })

  it('names partial script refusals even when other operations succeeded', async () => {
    const { press, script, session } = queueRegion()
    script.mockResolvedValueOnce({ script: '-- partial', catalogDatabase: 'SSISDB', operationCount: 1, sensitivePlaceholderCount: 0,
      warnings: [], refusals: [{ operationIndex: 1, code: 'CREATE_REQUIRED', message: 'Load.dtsx.Timeout requires a Create.' }] })
    await press('Generate Sync T-SQL')
    expect(session.notice).toContain('Load.dtsx.Timeout')
  })

  it('does not infer the protection of a missing parameter from another server', () => {
    const a = { key: 'a', connectionId: connUuid, serverLabel: 'A', folderName: 'Finance', projectName: 'SalesEtl', environmentName: 'Dev' }
    const b = { ...a, key: 'b', serverLabel: 'B', connectionId: 'b' }
    const present = regionMatrix(false)
    const load = (rows: typeof present.rows) => mergeMultiServerEnvMatrices([a, b], {
      [makeLoadGroupKey(a.connectionId, a.folderName, a.projectName)]: present,
      [makeLoadGroupKey(b.connectionId, b.folderName, b.projectName)]: { ...present, rows }
    })
    const before = load(present.rows).rows[0]!
    const queued = { key: 'k', row: before, cell: before.cells[1]!, actionKind: 'createVariable' as const, draftValue: 'West' }
    const now = load([])
    const row = now.rows[0]!
    expect(defaultActionForCell(row, row.cells[0]!)).toBe('createVariable')
    expect(defaultActionForCell(row, row.cells[1]!)).toBeNull()
    expect(refreshQueuedSyncs({ k: queued }, now)).toMatchObject({ queued: {}, resetKeys: ['k'] })
  })

  it.each(['createVariable', 'setVariableValue'] as const)('keeps masked Region plain and Token sensitive for %s', async kind => {
    const matrix = regionMatrix(false, kind === 'setVariableValue' ? 'masked' : undefined)
    const region = matrix.rows[0]!
    // An unreadable package hides both deployed literals. Sentinel values catch any accidental reuse.
    const { host, session, press, script, apply } = queueRegion({
      ...matrix, warnings: ['Encrypted package could not be read.'],
      rows: ['Region', 'Token'].map(parameterName => ({
        ...region, rowId: '20:SalesEtl:' + parameterName, parameterName, sensitive: parameterName === 'Token',
        hasLocalDefinition: false, localDisplayValue: null,
        cells: [{ ...region.cells[0]!, valueMasked: true, displayValue: 'masked-literal-' + parameterName,
          variableName: kind === 'setVariableValue' ? parameterName : null, variableSensitive: kind === 'setVariableValue' ? parameterName === 'Token' : null }]
      }))
    })
    act(() => { host.querySelector<HTMLInputElement>('input[aria-label="Sync Token on SQL-DEV Dev"]')!.click() })
    expect(host.innerHTML).not.toContain('masked-literal-')
    expect(host.querySelector('.ssis-env-draft-input')).toBeNull()
    expect(Object.values(session.queuedMap).map(item => item.draftValue)).toEqual(['', ''])

    await press('Generate Sync T-SQL')
    const generated = ssisEnvGenerateSyncScriptSchema.parse(script.mock.calls[0][0]).operations
    expect(generated.map(op => op.value)).toEqual([undefined, undefined])
    expect.soft(generated).toMatchObject([
      { kind, variableName: 'Region', sensitive: false, writeOnly: true },
      { kind, variableName: 'Token', sensitive: true }
    ])

    await press('Apply Sync')
    const dialog = document.querySelector<HTMLElement>('.ssis-env-apply-modal')!
    expect(dialog.innerHTML).not.toContain('masked-literal-')
    const plans = [...dialog.querySelectorAll('.ssis-env-op-item')]
    expect(plans).toHaveLength(2)
    const regionPreview = plans.find(item => item.textContent?.includes('Region'))!
    expect.soft([...regionPreview.querySelectorAll('.ssis-pill')].map(pill => pill.textContent)).not.toContain('Sensitive')
    expect.soft(dialog.textContent).toContain('stored without Sensitive')
    expect(plans.find(item => item.textContent?.includes('Token'))?.textContent).toContain('Sensitive')
    await press('Apply Ready')
    expect(apply).not.toHaveBeenCalled()
    for (const [name, value] of [['Region', 'West'], ['Token', 'fresh-token']]) {
      const input = dialog.querySelector<HTMLInputElement>('input[type="password"][aria-label*="' + name + '"]')!
      expect.soft(input.getAttribute('aria-label')).toBe((name === 'Region' ? 'Public' : 'Secret') + ' Value for ' + name + ' on SQL-DEV Dev')
      expect(input.value).toBe('')
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    expect(Object.values(session.queuedMap).map(item => item.draftValue)).toEqual(['', ''])
    await press('Apply Ready')
    expect(apply).toHaveBeenCalledTimes(1)
    const applied = ssisEnvApplySyncSchema.parse(apply.mock.calls[0][0]).operations
    expect(applied).toMatchObject([
      { kind, variableName: 'Region', dataType: 'String', sensitive: false, writeOnly: true, value: 'West' },
      { kind, variableName: 'Token', dataType: 'String', sensitive: true, value: 'fresh-token' }
    ])
  })

  it('never assigns a disconnected server’s cached matrix to the first live connection on reopen', async () => {
    const onLoadMatrix = vi.fn().mockResolvedValue({ ...sampleMatrix, columns: [], rows: [] })
    const { host } = mountMatrix(createElement(EnvMatrixTab, {
      projectId: 'proj-1', projectName: 'SalesEtl', trusted: true,
      connections: [{ id: connUuid, server: 'QA', database: 'SSISDB', serverVersion: '17.0', generation: 1,
        options: { server: 'QA', database: 'SSISDB', authentication: 'windows', trustServerCertificate: true } }],
      cachedMatrix: { ...regionMatrix(false, 'Dev-only'), connectionId: 'offline' },
      onLoadMatrix, onGenerateSyncScript: vi.fn(), onApplySync: vi.fn(), onOpenSqlScript: vi.fn(), onTrustWorkspace: vi.fn(), onPinEnvPreview: vi.fn()
    }))
    await act(async () => { await Promise.resolve() })
    expect(host.textContent).not.toContain('Dev-only')
    expect(host.querySelector('input[aria-label^="Sync Region"]')).toBeNull()
    expect(onLoadMatrix).toHaveBeenCalledWith(expect.objectContaining({ connectionId: connUuid }))
  })

  async function queueUnavailableRegion(failure: 'offline' | 'missing' | 'all offline' | 'disconnect QA', queueQa = false, sameServer = false, holdDev?: Promise<void>) {
    const qaId = '22222222-2222-4222-8222-222222222222'
    const dev = regionMatrix(false, 'West')
    const qaColumn = sampleMatrix.columns[1]!
    const qa: SsisEnvMatrixLoadView = {
      ...dev, columns: [qaColumn],
      rows: dev.rows.map(row => ({
        ...row, cells: [{ ...row.cells[0]!, columnId: qaColumn.columnId, environmentName: 'QA' }]
      }))
    }
    const specs = [[connUuid, 'SQL-DEV', 'Dev'], [qaId, 'SQL-QA', 'QA']].map(([connectionId, serverLabel, environmentName]) => ({
      key: makeServerColumnKey(connectionId, 'Finance', environmentName, 'Finance', 'SalesEtl'),
      connectionId, serverLabel, environmentName, folderName: 'Finance', projectFolderName: 'Finance', projectName: 'SalesEtl'
    }))
    const connections = specs.map(({ connectionId: id, serverLabel: server }) => ({
      id, server: sameServer ? 'Shared' : server, database: 'SSISDB', serverVersion: '17.0', generation: 1,
      options: { server, database: 'SSISDB', authentication: 'windows' as const, trustServerCertificate: true }
    }))
    const store = new EnvMatrixSessionStore()
    matrixCleanups.push(() => store.dispose())
    let unavailable = failure !== 'disconnect QA'
    const script = vi.fn().mockResolvedValue({ script: '-- sync', catalogDatabase: 'SSISDB', operationCount: 1, sensitivePlaceholderCount: 0, warnings: [], refusals: [] })
    const open = vi.fn()
    const apply = vi.fn().mockResolvedValue({ ok: false, appliedCount: 0, steps: [] })
    const render = (live = connections) => createElement(EnvMatrixTab, {
      projectId: 'proj-1', projectName: 'SalesEtl', trusted: true, connections: live, sessionStore: store,
      initialColumns: specs, initialResultsByGroup: {
        [makeLoadGroupKey(connUuid, 'Finance', 'SalesEtl')]: dev,
        [makeLoadGroupKey(qaId, 'Finance', 'SalesEtl')]: qa
      },
      onLoadMatrix: async ({ connectionId }) => {
        if (connectionId === connUuid && holdDev) await holdDev
        if (unavailable && (connectionId === connUuid || failure === 'all offline')) {
          if (failure === 'missing') return { ...dev, columns: [], environments: [], rows: [] }
          throw new Error('Catalog unavailable')
        }
        return connectionId === connUuid ? dev : qa
      },
      onGenerateSyncScript: script, onApplySync: apply, onOpenSqlScript: open, onTrustWorkspace: vi.fn(), onPinEnvPreview: vi.fn()
    })
    const { host, root } = mountMatrix(render())
    const button = (name: string) => [...document.querySelectorAll('button')].find(b =>
      b.getAttribute('aria-label') === name || b.textContent?.trim().startsWith(name))!
    const press = (name: string) => act(async () => { button(name).click() })
    const check = (target: string) => host.querySelector<HTMLInputElement>('input[aria-label="Sync Region on ' + target + '"]')!
    const draft = (target: string) => host.querySelector<HTMLInputElement>('input[aria-label="Sync Value for Region on ' + target + '"]')!
    const type = (target: string, value: string) => act(() => {
      const field = draft(target)
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const queue = (target: string, value: string) => {
      act(() => { check(target).click() })
      type(target, value)
    }
    const reload = () => act(async () => { host.querySelector<HTMLInputElement>('.ssis-sys-toggle input')!.click() })
    queue('SQL-DEV Dev', 'South')
    if (queueQa) queue('SQL-QA QA', 'East')
    if (unavailable) {
      await reload()
      expect(check('SQL-DEV Dev')).toBeNull()
    }
    return {
      qaId, button, press, check, draft, type, apply, script, open, reload, session: store.get('proj-1')!,
      remount() {
        act(() => { root.render(null) })
        act(() => { root.render(render()) })
      },
      disconnectQa: () => act(() => { root.render(render(connections.filter(conn => conn.id !== qaId))) }),
      async restore() { unavailable = false; await reload() }
    }
  }

  it.each(['offline', 'missing'] as const)('only scripts and applies QA when queued Dev is %s', async failure => {
    const { press, apply, script, open, qaId } = await queueUnavailableRegion(failure, true)
    await press('Generate Sync T-SQL')
    await press('Apply Sync')
    const preview = document.querySelector('.ssis-env-op-list')!.textContent
    await press('Apply Ready')
    const expected = { kind: 'setVariableValue', variableName: 'Region', environmentName: 'QA', value: 'East' }
    expect.soft(script.mock.calls.map(([input]) => ssisEnvGenerateSyncScriptSchema.parse(input).operations)).toMatchObject([[expected]])
    expect.soft(open.mock.calls.map(call => call[2])).toEqual([qaId])
    expect.soft(preview).toContain('Finance/QA')
    expect(apply.mock.calls.map(([input]) => ssisEnvApplySyncSchema.parse(input))).toMatchObject([
      { connectionId: qaId, operations: [expected] }
    ])
  })

  it('removes one unavailable edit without losing the other server’s draft', async () => {
    const { button, press, check, draft, session } = await queueUnavailableRegion('offline', true)
    expect(button('Unavailable (1)')).toBeTruthy()
    await press('Unavailable (1)')
    await press('Remove Region on SQL-DEV Dev from queue')
    expect(Object.values(session.queuedMap).map(item => item.cell.environmentName)).toEqual(['QA'])
    expect(button('Unavailable (1)')).toBeUndefined()
    expect(check('SQL-QA QA').checked).toBe(true)
    expect(draft('SQL-QA QA').value).toBe('East')
  })

  it('discards an earlier reply if its connection drops before the other server answers', async () => {
    const dev = deferred<void>()
    const { reload, disconnectQa, check, button, session } = await queueUnavailableRegion('disconnect QA', true, false, dev.promise)
    await reload()
    disconnectQa()
    await act(async () => { dev.resolve() })
    expect(session.loading).toBe(false)
    expect(check('SQL-QA QA')).toBeNull()
    expect(button('Unavailable (1)')).toBeTruthy()
    expect(check('SQL-DEV Dev').checked).toBe(true)
  })

  it('does not rebind an offline profile to another live connection on the same server', async () => {
    const { session, disconnectQa, qaId, draft } = await queueUnavailableRegion('disconnect QA', true, true)
    disconnectQa()
    expect(session.columnSpecs.map(spec => spec.connectionId)).toEqual([connUuid, qaId])
    expect(Object.values(session.queuedMap).find(item => item.cell.connectionId === qaId)?.cell.unavailableReason).toBeTruthy()
    expect(draft('SQL-DEV Dev').value).toBe('South')
  })

  it.each(['script', 'apply'])('skips QA when it disconnects while waiting for Dev to finish %s', async operation => {
    const { press, script, apply, disconnectQa, session, qaId } = await queueUnavailableRegion('disconnect QA', true)
    const first = deferred<void>()
    const send = operation === 'script' ? script : apply
    send.mockImplementationOnce(async () => {
      await first.promise
      return operation === 'script'
        ? { script: '-- Dev', catalogDatabase: 'SSISDB', operationCount: 1, sensitivePlaceholderCount: 0, warnings: [], refusals: [] }
        : { ok: true, appliedCount: 1, elapsedMs: 1, steps: [] }
    })
    if (operation === 'apply') await press('Apply Sync')
    await press(operation === 'script' ? 'Generate Sync T-SQL' : 'Apply Ready')
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0].operations).toMatchObject([{ environmentName: 'Dev', value: 'South' }])
    disconnectQa()
    await act(async () => { first.resolve() })
    expect(send).toHaveBeenCalledTimes(1)
    expect(session.applying || session.scripting).toBe(false)
    if (document.querySelector('.ssis-env-apply-modal')) await press('Cancel')
    expect(Object.values(session.queuedMap).find(item => item.cell.connectionId === qaId)?.draftValue).toBe('')
    await press('Unavailable (1)')
    await press('Remove Region on SQL-QA QA from queue')
    expect(Object.values(session.queuedMap).some(item => item.cell.connectionId === qaId)).toBe(false)
  })

  it.each(['pending', 'committed'])('keeps newer %s edits across a remount while the first server applies', async state => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { press, type, apply, draft, remount, session } = await queueUnavailableRegion('disconnect QA', true)
    const first = deferred<void>()
    apply.mockReturnValueOnce(first.promise.then(() => ({ ok: true, appliedCount: 1, steps: [] })))
    await press('Apply Sync')
    await press('Apply Ready')
    expect(apply.mock.calls[0][0].operations).toMatchObject([{ environmentName: 'Dev', value: 'South' }])
    remount()
    type('SQL-DEV Dev', 'New Dev')
    type('SQL-QA QA', 'New QA')
    if (state === 'committed') act(() => { vi.runOnlyPendingTimers() })
    await act(async () => { first.resolve() })
    expect(apply).toHaveBeenCalledTimes(1)
    expect(session.notice).toContain('Skipped SQL-QA')
    expect(draft('SQL-DEV Dev').value).toBe('New Dev')
    expect(draft('SQL-QA QA').value).toBe('New QA')
  })

  it('disables an entirely unavailable queue and requires a fresh selection after recovery', async () => {
    const { session, button, check, draft, restore, script, apply } = await queueUnavailableRegion('all offline')
    expect.soft(Object.values(session.queuedMap).map(item => item.draftValue)).toEqual([''])
    expect.soft(session.draftOverrides.size).toBe(0)
    expect.soft(button('Generate Sync T-SQL').disabled).toBe(true)
    expect.soft(button('Apply Sync').disabled).toBe(true)
    await restore()
    expect(check('SQL-DEV Dev').checked).toBe(false)
    expect(draft('SQL-DEV Dev')).toBeNull()
    expect(button('Generate Sync T-SQL').disabled).toBe(true)
    expect(button('Apply Sync').disabled).toBe(true)
    expect(script).not.toHaveBeenCalled()
    expect(apply).not.toHaveBeenCalled()
    act(() => { check('SQL-DEV Dev').click() })
    expect(draft('SQL-DEV Dev').value).toBe('North')
    expect(button('Apply Sync').disabled).toBe(false)
  })

  it('drops a Create and its live draft when another session creates the variable during reload', async () => {
    const { session, button, press, check, type, apply, script, reload, host } = queueRegion()
    type('South')
    await press('Generate Sync T-SQL')
    expect(script.mock.calls[0][0].operations).toEqual([expect.objectContaining({ kind: 'createVariable', value: 'South' })])
    await press('Apply Sync')
    await press('Cancel')
    act(() => { host.querySelector<HTMLInputElement>('.ssis-sys-toggle input')!.click() })
    type('South East')
    expect(session.draftOverrides.size).toBe(1)
    expect(button('Generate Sync T-SQL').disabled).toBe(true)
    expect(button('Apply Sync').disabled).toBe(true)
    await act(async () => { reload.resolve(regionMatrix(true, 'West')) })
    expect(check().checked).toBe(false)
    expect(session.queuedMap).toEqual({})
    expect(session.draftOverrides.size).toBe(0)
    expect(session.error).toContain('Region')
    expect(session.error).not.toContain('South')
    expect(button('Generate Sync T-SQL').disabled).toBe(true)
    expect(button('Apply Sync').disabled).toBe(true)
    expect(script).toHaveBeenCalledTimes(1)
    expect(apply).not.toHaveBeenCalled()
    act(() => { check().click() })
    await press('Generate Sync T-SQL')
    await press('Apply Sync')
    await press('Apply Ready')
    for (const input of [script.mock.calls[1][0], apply.mock.calls[0][0]]) {
      expect(input.operations).toEqual([expect.objectContaining({ kind: 'bindParameterToEnvVar', referencedVariableName: 'Region' })])
      expect(JSON.stringify(input)).not.toContain('South')
    }
  })

  const failedBind = { ok: false, appliedCount: 1, steps: [
    { operationIndex: 0, kind: 'CreateVariable', ok: true },
    { operationIndex: 1, kind: 'BindParameterToEnvVar', ok: false }
  ] }

  it.each(['during Apply', 'during reload', 'after Bind is queued'])(
    'keeps only the failed Bind when the Create draft timer fires %s',
    async timing => {
      const { store, session, press, type, apply, reload } = queueRegion(regionMatrix(true))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const applied = deferred<void>()
      apply.mockReturnValueOnce(applied.promise.then(() => failedBind))
      type('South')
      await press('Apply Sync')
      await press('Apply Ready')
      expect(apply.mock.calls[0][0].operations).toEqual([
        expect.objectContaining({ kind: 'createVariable', value: 'South' }),
        expect.objectContaining({ kind: 'bindParameterToEnvVar' })
      ])

      if (timing === 'during Apply') act(() => { vi.runOnlyPendingTimers() })
      await act(async () => { applied.resolve() })
      if (timing === 'during reload') act(() => { vi.runOnlyPendingTimers() })
      if (timing === 'after Bind is queued') {
        // Run the old editor's timer between the store update and React's cleanup of the input.
        const unsubscribe = store.subscribe('proj-1', () => {
          if (Object.values(session.queuedMap)[0]?.actionKind !== 'bindParameterToEnvVar') return
          unsubscribe()
          vi.runOnlyPendingTimers()
        })
      }
      await act(async () => { reload.resolve(regionMatrix(true, 'South')) })
      expect(session.draftOverrides.size).toBe(0)
      expect(Object.values(session.queuedMap)).toEqual([
        expect.objectContaining({ actionKind: 'bindParameterToEnvVar', draftValue: '' })
      ])
      await press('Apply Ready')
      expect(apply.mock.calls[1][0].operations).toEqual([expect.objectContaining({ kind: 'bindParameterToEnvVar' })])
      expect(apply.mock.calls[1][0].operations[0]).not.toHaveProperty('value')
    }
  )

  it.each(['edit', 'reselect'])('rejects the old Create confirmation after a new %s during reload', async change => {
    const { session, press, check, type, apply, reload } = queueRegion(regionMatrix(true))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    type('South')
    apply.mockResolvedValueOnce(failedBind)
    await press('Apply Sync')
    await press('Apply Ready')
    if (change === 'reselect') {
      act(() => { check().click() })
      act(() => { check().click() })
      type('South')
    } else {
      type('West')
    }
    await act(async () => { reload.resolve(regionMatrix(true, 'South')) })
    expect(session.queuedMap).toEqual({})
    expect(session.draftOverrides.size).toBe(0)
    expect(session.applyModalError).toContain('Region')
  })

  it.each([
    ['confirmed Create', 'CreateVariable', 0, 'String', 'South', true],
    ['unrelated success', 'SetVariableValue', 0, 'String', 'South', false],
    ['another index', 'CreateVariable', 2, 'String', 'South', false],
    ['changed value', 'CreateVariable', 0, 'String', 'West', false],
    ['changed number', 'CreateVariable', 0, 'Int32', '99', false],
    ['concurrent deletion', 'CreateVariable', 0, 'String', undefined, false]
  ] as const)('retains only the failed Bind of this request after a partial sync (%s)', async (_case, kind, index, dataType, current, retry) => {
    const { session, press, check, type, apply, reload, button } = queueRegion(regionMatrix(true, undefined, dataType))
    const value = dataType === 'String' ? 'South' : '42'
    type(value)
    apply.mockResolvedValueOnce({ ok: false, appliedCount: 1, steps: [
      { operationIndex: index, kind, ok: true }, { operationIndex: 1, kind: 'BindParameterToEnvVar', ok: false }
    ] })
    reload.resolve(regionMatrix(true, current, dataType))
    await press('Apply Sync')
    await press('Apply Ready')
    expect(apply.mock.calls[0][0].operations).toEqual([
      expect.objectContaining({ kind: 'createVariable', value }),
      expect.objectContaining({ kind: 'bindParameterToEnvVar', referencedVariableName: 'Region' })
    ])
    expect(check().checked).toBe(retry)
    expect(session.draftOverrides.size).toBe(0)
    if (retry) {
      expect(Object.values(session.queuedMap)).toEqual([expect.objectContaining({ actionKind: 'bindParameterToEnvVar', draftValue: '' })])
      await press('Apply Ready')
      expect(apply.mock.calls[1][0].operations).toEqual([expect.objectContaining({ kind: 'bindParameterToEnvVar' })])
    } else {
      expect(session.queuedMap).toEqual({})
      expect(session.applyModalError).toContain('Region')
      expect(button('Apply Ready').title).toContain('No operations')
    }
  })

  it('treats a plain parameter\'s masked variable as write-only, never syncing the placeholder', () => {
    const connection = { id: connUuid, server: 'SQL-DEV', database: 'SSISDB', serverVersion: '17.0', generation: 1, options: { server: 'SQL-DEV', database: 'SSISDB', authentication: 'windows' as const, trustServerCertificate: true } }
    const matrix: SsisEnvMatrixLoadView = {
      ...sampleMatrix,
      columns: [sampleMatrix.columns[0]!],
      rows: [{
        ...sampleMatrix.rows[0]!, hasLocalDefinition: false, localDisplayValue: null,
        cells: [{ ...sampleMatrix.rows[0]!.cells[0]!, status: 'OverrideActive', displayValue: '[Sensitive]', valueMasked: true }]
      }]
    }
    const sessionStore = new EnvMatrixSessionStore()
    matrixCleanups.push(() => sessionStore.dispose())
    const { host } = mountMatrix(createElement(EnvMatrixTab, {
      projectId: 'proj-1', projectName: 'SalesEtl', trusted: true, connections: [connection], cachedMatrix: { ...matrix, connectionId: connUuid }, sessionStore,
      onLoadMatrix: vi.fn(async () => matrix), onGenerateSyncScript: vi.fn(), onApplySync: vi.fn(),
      onOpenSqlScript: vi.fn(), onTrustWorkspace: vi.fn(), onPinEnvPreview: vi.fn()
    }))
    expect(host.querySelector('.ssis-env-cell-val')?.textContent).toContain('Masked')
    act(() => { host.querySelector<HTMLInputElement>('input[aria-label="Sync BatchSize on SQL-DEV Dev"]')!.click() })
    expect(host.querySelector('.ssis-env-draft-input')).toBeNull()
    expect(Object.values(sessionStore.get('proj-1')!.queuedMap).map(item => item.draftValue)).toEqual([''])
  })
})
