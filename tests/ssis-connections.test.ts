// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildSsisConnectionString,
  classifySsisConnectionKind,
  isSqlServerConnectionManager,
  normalizeSsisServerName,
  parseSsisConnectionFields,
  sanitizeSsisConnectionString,
  type SsisConnectionManagerView,
  type SsisSqlWorkbenchBridgePlan,
  type SsisTestConnectionInput,
  type SsisTestConnectionResult
} from '../src/shared/ssis-studio/connections'
import {
  ssisDeleteConnectionSchema,
  ssisListConnectionsSchema,
  ssisMoveConnectionScopeSchema,
  ssisOpenInSqlWorkbenchSchema,
  ssisSaveConnectionSchema,
  ssisTestConnectionSchema
} from '../src/shared/ssis-studio/connection-schemas'
import type { SsisSaveConnectionManagerInput } from '../src/shared/ssis-studio/connections'
import { registerExpressionEditorHook } from '../src/shared/ssis-studio/expression-hook'
import { SsisConnectionsService } from '../src/main/ssis-studio/connections'
import type { SsisBackendClient } from '../src/main/ssis-studio/session'
import { contextRecord } from '../src/shared/commands/context-keys'
import type { ConnectionLibrary } from '../src/shared/connections'
import type { SsisProjectSummary } from '../src/shared/ssis-studio/contracts'
import { WorkspaceService } from '../src/renderer/src/services/workspace'
import { CommandService } from '../src/renderer/src/core/commands'
import { EventBus } from '../src/renderer/src/core/events'
import { ssisStudioContribution } from '../src/renderer/src/contributions/ssis-studio'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import { SsisSaveDeclinedError } from '../src/renderer/src/ssis-studio/services/changed-files'
import ConnectionManagersTab from '../src/renderer/src/ssis-studio/ConnectionManagersTab'
import ConnectionManagersTray from '../src/renderer/src/ssis-studio/ConnectionManagersTray'
import ConnectionManagerEditor from '../src/renderer/src/ssis-studio/ConnectionManagerEditor'

const cleanups: (() => void)[] = []
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

function mount(element: ReturnType<typeof createElement>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => { root.render(element) })
  cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
  return host
}

const sampleProject: SsisProjectSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'FinanceLedger',
  projectKey: '11111111-1111-4111-8111-111111111111',
  relativePath: 'FinanceLedger/FinanceLedger.dtproj',
  isExternal: false,
  trusted: true,
  state: 'loaded',
  vaultUnlocked: false,
  startup: true,
  deploymentModel: 'Project',
  targetServerVersion: 'SQLServer2022',
  protectionLevel: 'DontSaveSensitive',
  requiresPassword: false,
  hasProjectParams: true,
  projectParamCount: 2,
  sensitiveParamCount: 1,
  packages: [
    {
      id: '22222222-2222-4222-8222-222222222222',
      name: 'GlMonthlyClose.dtsx',
      relativePath: 'GlMonthlyClose.dtsx',
      entryPoint: true,
      protectionLevel: 'DontSaveSensitive',
      executableCount: 4,
      hasLayoutSidecar: true
    }
  ],
  connectionManagers: [],
  externalScripts: [],
  variaLayouts: []
}

const sampleConnections: readonly SsisConnectionManagerView[] = [
  {
    id: 'proj:{AAAA}',
    projectId: sampleProject.id,
    projectName: sampleProject.name,
    scope: 'project',
    dtsId: '{AAAA}',
    name: 'DW_Prod',
    creationName: 'OLEDB',
    kind: 'oledb',
    description: 'Production Finance DW',
    delayValidation: true,
    retainSameConnection: true,
    sanitizedConnectionString: 'Data Source=sql-prod.corp.local;Initial Catalog=FinanceDW;Provider=MSOLEDBSQL.1;User ID=svc_etl;Encrypt=True;',
    hasPassword: true,
    secretSlotOwnerId: 'proj:{aaaa}',
    parsedFields: {
      server: 'sql-prod.corp.local',
      database: 'FinanceDW',
      provider: 'MSOLEDBSQL.1',
      userId: 'svc_etl',
      integratedSecurity: false,
      encrypt: true
    },
    propertyExpressions: [{ name: 'ConnectionString', expression: '@[$Project::DwConnStr]' }],
    isSqlServerTarget: true,
    relativePath: 'DW_Prod.conmgr'
  },
  {
    id: 'pkg:22222222-2222-4222-8222-222222222222:{BBBB}',
    projectId: sampleProject.id,
    projectName: sampleProject.name,
    scope: 'package',
    packageId: sampleProject.packages[0].id,
    packageName: 'GlMonthlyClose.dtsx',
    dtsId: '{BBBB}',
    name: 'PartnerErrCsv',
    creationName: 'FLATFILE',
    kind: 'flatfile',
    delayValidation: false,
    retainSameConnection: false,
    sanitizedConnectionString: 'data/inbound/partner_errors.csv',
    hasPassword: false,
    secretSlotOwnerId: 'pkg:glmonthlyclose.dtsx:{bbbb}',
    parsedFields: { filePath: 'data/inbound/partner_errors.csv' },
    propertyExpressions: [],
    isSqlServerTarget: false
  }
]

describe('SSIS connection-string sanitization, classification & zod schemas', () => {
  it('strips sensitive keys while preserving quoting and non-sensitive attributes', () => {
    const raw = 'Data Source=sql01;Initial Catalog=DW;User ID=etl;Password="semi;colon""pass";Pwd=secret2;Access Token=tok_123;Encrypt=True;'
    const { sanitized, hadSensitive } = sanitizeSsisConnectionString(raw)
    expect(hadSensitive).toBe(true)
    expect(sanitized).toBe('Data Source=sql01;Initial Catalog=DW;User ID=etl;Encrypt=True;')
    expect(sanitized).not.toContain('semi')
    expect(sanitized).not.toContain('secret2')
    expect(sanitized).not.toContain('tok_123')
  })

  it('classifies SQL Server vs non-SQL OLE DB / Flat File / Excel / HTTP / SMTP providers accurately', () => {
    expect(classifySsisConnectionKind('OLEDB')).toBe('oledb')
    expect(isSqlServerConnectionManager('OLEDB', 'Data Source=srv;Provider=MSOLEDBSQL.1;')).toBe(true)
    expect(isSqlServerConnectionManager('OLEDB', 'Data Source=ORCL;Provider=OraOLEDB.Oracle;')).toBe(false)
    expect(isSqlServerConnectionManager('OLEDB', 'Data Source=book.xlsx;Provider=Microsoft.ACE.OLEDB.12.0;')).toBe(false)
    expect(isSqlServerConnectionManager('ADO.NET:System.Data.SqlClient.SqlConnection')).toBe(true)
    expect(isSqlServerConnectionManager('FLATFILE', 'orders.csv')).toBe(false)
    expect(classifySsisConnectionKind('HTTP')).toBe('http')
    expect(classifySsisConnectionKind('SMTP')).toBe('smtp')
    expect(classifySsisConnectionKind('EXCEL')).toBe('excel')
  })

  it('parses and rebuilds structured connection fields cleanly without passwords', () => {
    const built = buildSsisConnectionString('oledb', {
      server: 'sql-prod.local,1433',
      database: 'FinanceDW',
      provider: 'MSOLEDBSQL.1',
      integratedSecurity: false,
      userId: 'svc_etl',
      encrypt: true,
      trustServerCertificate: false,
      timeoutSeconds: 20
    })
    const parsed = parseSsisConnectionFields('OLEDB', built)
    expect(parsed).toMatchObject({
      server: 'sql-prod.local,1433',
      database: 'FinanceDW',
      provider: 'MSOLEDBSQL.1',
      userId: 'svc_etl',
      encrypt: true,
      trustServerCertificate: false,
      timeoutSeconds: 20
    })
  })

  it('writes the TLS keywords each SQL Server provider reads, including both OLE DB driver generations', () => {
    const tls = { encrypt: true, trustServerCertificate: false }
    expect(buildSsisConnectionString('oledb', tls))
      .toBe('Provider=MSOLEDBSQL.1;Use Encryption for Data=True;Trust Server Certificate=False;')
    expect(buildSsisConnectionString('oledb', { provider: 'SQLNCLI11', encrypt: false, trustServerCertificate: true }))
      .toBe('Provider=SQLNCLI11;Use Encryption for Data=False;Trust Server Certificate=True;')
    expect(buildSsisConnectionString('oledb', { provider: 'MSOLEDBSQL19', ...tls }))
      .toBe('Provider=MSOLEDBSQL19;Use Encryption for Data=Mandatory;Trust Server Certificate=False;')
    expect(buildSsisConnectionString('oledb', { provider: 'msoledbsql19.1', encrypt: false }))
      .toBe('Provider=msoledbsql19.1;Use Encryption for Data=Optional;')
    expect(buildSsisConnectionString('adonet', tls)).toBe('Encrypt=True;TrustServerCertificate=False;')
  })

  it('reads both spellings, migrates legacy OLE DB keywords once and removes both aliases on omission', () => {
    const legacy = 'Encrypt=Yes;TrustServerCertificate=No;Application Name="A;B";'
    const parsed = parseSsisConnectionFields('OLEDB', legacy)
    expect(parsed).toEqual({ encrypt: true, trustServerCertificate: false })
    expect(buildSsisConnectionString('oledb', parsed, legacy))
      .toBe('Provider=MSOLEDBSQL.1;Use Encryption for Data=True;Trust Server Certificate=False;Application Name="A;B";')
    const mixed = 'use ENCRYPTION for DATA="Optional";TRUST Server Certificate=True;' + legacy
    expect(parseSsisConnectionFields('OLEDB', mixed)).toEqual({ encrypt: false, trustServerCertificate: true })
    expect(buildSsisConnectionString('oledb', {}, mixed)).toBe('Provider=MSOLEDBSQL.1;Application Name="A;B";')
    const native = 'Use Encryption for Data=Mandatory;Trust Server Certificate=False;'
    expect(parseSsisConnectionFields('OLEDB', native)).toEqual(parsed)
    expect(buildSsisConnectionString('adonet', parsed, native)).toBe('Encrypt=True;TrustServerCertificate=False;')
  })

  it('enforces strict zod schemas for all PR 2C IPC inputs', () => {
    const projectId = crypto.randomUUID()
    const packageId = crypto.randomUUID()
    expect(ssisListConnectionsSchema.safeParse({ projectId }).success).toBe(true)
    expect(ssisListConnectionsSchema.safeParse({ projectId, extra: 1 }).success).toBe(false)

    expect(ssisSaveConnectionSchema.safeParse({
      projectId,
      scope: 'project',
      name: 'DW_Prod',
      creationName: 'OLEDB',
      delayValidation: false,
      retainSameConnection: false,
      connectionString: 'Data Source=localhost;',
      propertyExpressions: [{ name: 'ConnectionString', expression: '@[$Project::Dw]' }]
    }).success).toBe(true)
    // Package scope requires packageId; Windows reserved names and traversal rejected.
    expect(ssisSaveConnectionSchema.safeParse({
      projectId,
      scope: 'package',
      name: 'DW_Prod',
      creationName: 'OLEDB',
      delayValidation: false,
      retainSameConnection: false,
      connectionString: '',
      propertyExpressions: []
    }).success).toBe(false)
    expect(ssisSaveConnectionSchema.safeParse({
      projectId,
      scope: 'project',
      name: 'CON',
      creationName: 'OLEDB',
      delayValidation: false,
      retainSameConnection: false,
      connectionString: '',
      propertyExpressions: []
    }).success).toBe(false)

    expect(ssisDeleteConnectionSchema.safeParse({ projectId, scope: 'package', packageId, connectionManagerId: 'pkg:1' }).success).toBe(true)
    expect(ssisMoveConnectionScopeSchema.safeParse({ projectId, sourceScope: 'project', targetScope: 'project', connectionManagerId: 'p1' }).success).toBe(false)
    expect(ssisTestConnectionSchema.safeParse({ projectId, scope: 'project', timeoutSeconds: 61, connectionManagerId: 'p1' }).success).toBe(false)
    expect(ssisTestConnectionSchema.safeParse({ projectId, scope: 'project', connectionManagerId: 'p1', timeoutSeconds: 15 }).success).toBe(true)
    expect(ssisOpenInSqlWorkbenchSchema.safeParse({ projectId, scope: 'project', connectionManagerId: 'p1' }).success).toBe(true)
  })
})

describe('Main-process SsisConnectionsService (Trust gate, Providers parity, SsisHost delegation, SQL Workbench bridge)', () => {
  function createHarness(options: {
    trusted: boolean
    hostSupported: boolean
    providerOfConnection?: (id: string) => 'sqlserver' | 'bigquery' | undefined
    sqlProfiles?: ConnectionLibrary
    savedPasswordIds?: readonly string[]
  }) {
    const projectId = sampleProject.id
    const backendRequest = vi.fn<SsisBackendClient['request']>(async (method, params) => {
      if (method === 'ssisStudio.listConnections') {
        return {
          connections: [
            {
              scope: 'project',
              dtsId: '{AAAA}',
              name: 'DW_Prod',
              creationName: 'OLEDB',
              description: 'Production DW',
              delayValidation: false,
              retainSameConnection: true,
              sanitizedConnectionString: 'Data Source=sql-prod.corp.local;Initial Catalog=FinanceDW;Provider=MSOLEDBSQL.1;User ID=svc_etl;Encrypt=True;',
              hasPassword: true,
              secretSlotOwnerId: 'proj:{aaaa}',
              propertyExpressions: [{ name: 'ConnectionString', expression: '@[$Project::DwConn]' }],
              relativePath: 'DW_Prod.conmgr'
            },
            {
              scope: 'package',
              packageRelativePath: 'GlMonthlyClose.dtsx',
              dtsId: '{BBBB}',
              name: 'PartnerErrCsv',
              creationName: 'FLATFILE',
              delayValidation: false,
              retainSameConnection: false,
              sanitizedConnectionString: 'data/errors.csv',
              hasPassword: false,
              secretSlotOwnerId: 'pkg:glmonthlyclose.dtsx:{bbbb}',
              propertyExpressions: []
            }
          ]
        } as never
      }
      if (method === 'ssisStudio.testConnection') {
        const p = params as { draft?: { creationName: string; connectionString: string } }
        if (p.draft?.creationName === 'FLATFILE' || p.draft?.creationName === 'EXCEL') {
          return {
            ok: false,
            status: 'requires_host',
            engine: 'ssishost',
            elapsedMs: 2,
            message: 'Requires Varia.SsisHost',
            hostCreationName: p.draft.creationName,
            hostSanitizedConnectionString: p.draft.connectionString,
            hostSecretSlotOwnerId: 'proj:draft-ora'
          } as never
        }
        return {
          ok: true,
          status: 'succeeded',
          engine: 'sqlclient',
          elapsedMs: 14,
          message: 'Connected to SQL Server (sql-prod.corp.local).'
        } as never
      }
      throw new Error(`Unexpected backend call: ${method}`)
    })

    const hostTest = vi.fn(async () => ({
      ok: true,
      status: 'succeeded' as const,
      elapsedMs: 8,
      message: 'Host verified connection.'
    }))

    const service = new SsisConnectionsService({
      session: {
        resolveConnectionProject: () => ({
          solutionSessionId: 'sess-1',
          projectId,
          projectName: sampleProject.name,
          projectKey: sampleProject.projectKey,
          canonicalRoot: '/repo/finance',
          canonicalPath: '/repo/finance/FinanceLedger.dtproj',
          isStandalone: false,
          targetServerVersion: 'SQLServer2022',
          packages: sampleProject.packages
        }),
        refreshProjectSummary: vi.fn(async () => {})
      },
      backend: { request: backendRequest },
      trust: { isTrusted: async () => options.trusted },
      host: options.hostSupported ? { supported: true, testConnection: hostTest } : { supported: false, testConnection: hostTest },
      sqlConnections: options.sqlProfiles ? { load: async () => ({ library: options.sqlProfiles!, trusted: true }) } : undefined,
      savedPasswords: options.savedPasswordIds ? { load: async () => ({ ids: options.savedPasswordIds! }) } : undefined,
      providerOfConnection: options.providerOfConnection
    })

    return { service, backendRequest, hostTest, projectId }
  }

  it('saves and reopens a native HTTP URL and user name through the editor and IPC', async () => {
    const { service, backendRequest, projectId } = createHarness({ trusted: true, hostSupported: false })
    const url = 'https://example.invalid/orders;;batch?item=1&part=2'
    const user = 'fixtureUser'
    const legacy = parseSsisConnectionFields('HTTP', 'ServerURL="https://example.invalid/previous?id=1";ServerUserName=legacy;')
    expect(legacy).toMatchObject({ url: 'https://example.invalid/previous?id=1', userId: 'legacy' })
    const onSave = vi.fn(async (_input: SsisSaveConnectionManagerInput) => {})
    const host = mount(createElement(ConnectionManagerEditor, {
      mode: 'edit', project: sampleProject, trusted: true, onSave, onTest: vi.fn(), onClose: () => {},
      initialConnection: { ...sampleConnections[0]!, kind: 'http', creationName: 'HTTP', sanitizedConnectionString: url,
        hasPassword: false, parsedFields: { url, userId: user }, retainSameConnection: false, propertyExpressions: [] }
    }))
    expect(host.querySelector<HTMLInputElement>('#ssis-cm-http-user')!.value).toBe(user)
    await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    const input = ssisSaveConnectionSchema.parse(onSave.mock.calls[0]![0])
    expect(input).toMatchObject({ connectionString: url, httpServerUserName: user })
    backendRequest.mockResolvedValueOnce({ connection: {
      scope: 'project', dtsId: '{CCCC}', name: 'Web', creationName: 'HTTP', sanitizedConnectionString: url,
      httpServerUserName: user, hasPassword: false, secretSlotOwnerId: 'proj:cccc', delayValidation: false,
      retainSameConnection: false, propertyExpressions: []
    } } as never)
    const saved = await service.saveConnection({ ...input, projectId })
    expect(backendRequest.mock.calls[0]![1]).toMatchObject({ connectionString: url, httpServerUserName: user })
    expect(saved.parsedFields).toMatchObject({ url, userId: user })
    expect(sanitizeSsisConnectionString('https://example.invalid/?access_token=fixture').sanitized).toBe('')
    expect(sanitizeSsisConnectionString(' https://user:fixture@example.invalid/ ').sanitized).toBe('')
    expect(sanitizeSsisConnectionString(' https://example.invalid/?sig=fixture ').sanitized).toBe('')
  })

  it('edits the native SMTP server without losing authentication, TLS or timeout', () => {
    const native = 'SmtpServer=mail.example.invalid;UseWindowsAuthentication=True;EnableSsl=True;Timeout=25;'
    const fields = parseSsisConnectionFields('SMTP', native)
    expect(fields).toMatchObject({ smtpServer: 'mail.example.invalid', useWindowsAuth: true, enableSsl: true })
    expect(buildSsisConnectionString('smtp', { ...fields, smtpServer: 'relay.example.invalid' }, native))
      .toBe(native.replace('mail.example', 'relay.example'))
  })

  it('refuses Test Connection in Restricted (Untrusted) Mode without touching backend or SsisHost', async () => {
    const { service, backendRequest, hostTest, projectId } = createHarness({ trusted: false, hostSupported: true })
    const result = await service.testConnection({
      projectId,
      scope: 'project',
      draft: { creationName: 'OLEDB', connectionString: 'Data Source=evil.local;' }
    })
    expect(result.ok).toBe(false)
    expect(result.status).toBe('untrusted')
    expect(result.code).toBe('SSIS_UNTRUSTED_WORKSPACE')
    expect(backendRequest).not.toHaveBeenCalled()
    expect(hostTest).not.toHaveBeenCalled()
  })

  it('enforces Providers.cs SQL-Server-only parity when connectionId belongs to BigQuery', async () => {
    const { service, backendRequest, projectId } = createHarness({
      trusted: true,
      hostSupported: true,
      providerOfConnection: id => id === '99999999-9999-4999-8999-999999999999' ? 'bigquery' : 'sqlserver'
    })
    const result = await service.testConnection({
      projectId,
      scope: 'project',
      connectionId: '99999999-9999-4999-8999-999999999999'
    })
    expect(result.ok).toBe(false)
    expect(result.code).toBe('UNSUPPORTED_PROVIDER')
    expect(backendRequest).not.toHaveBeenCalled()
  })

  it('delegates non-SQL providers to Varia.SsisHost on Windows and returns clean unsupported-platform diagnostic on Linux/macOS', async () => {
    // Windows host path (merges session-staged secret into sensitive host frame, scrubs afterwards)
    const win = createHarness({ trusted: true, hostSupported: true })
    win.service.rememberSessionSecret(win.projectId, 'proj:draft-ora', 'HostSecret!42')
    const winRes = await win.service.testConnection({
      projectId: win.projectId,
      scope: 'project',
      draft: { creationName: 'EXCEL', connectionString: 'Data Source=budget.xlsx;Provider=Microsoft.ACE.OLEDB.12.0;', secretSlotOwnerId: 'proj:draft-ora' }
    })
    expect(winRes.ok).toBe(true)
    expect(winRes.engine).toBe('ssishost')
    expect(win.hostTest).toHaveBeenCalledTimes(1)
    expect((win.hostTest.mock.calls[0] as unknown as [{ connectionString: string }])[0].connectionString).toContain('Password=HostSecret!42;')

    // Linux / macOS non-SQL clean diagnostic
    const posix = createHarness({ trusted: true, hostSupported: false })
    const posixRes = await posix.service.testConnection({
      projectId: posix.projectId,
      scope: 'project',
      draft: { creationName: 'FLATFILE', connectionString: 'data/errors.csv' }
    })
    expect(posixRes.ok).toBe(false)
    expect(posixRes.status).toBe('unsupported')
    expect(posixRes.code).toBe('UNSUPPORTED_PLATFORM')
    expect(posix.hostTest).not.toHaveBeenCalled()
  })

  it('matches saved SQL Workbench profiles in main without ever sending raw passwords to the renderer', async () => {
    const profileId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const { service, projectId } = createHarness({
      trusted: true,
      hostSupported: true,
      sqlProfiles: {
        version: 1,
        profiles: [
          {
            id: profileId,
            favorite: true,
            registered: true,
            autoReconnect: 'inherit',
            options: {
              provider: 'sqlserver',
              displayName: 'Prod Finance DW',
              server: 'tcp:SQL-PROD.CORP.LOCAL',
              database: 'master',
              authentication: 'sql',
              username: 'svc_etl',
              encrypt: 'mandatory',
              trustServerCertificate: false
            }
          }
        ]
      },
      savedPasswordIds: [profileId]
    })

    const connections = await service.listConnections(projectId)
    expect(connections).toHaveLength(2)
    expect(connections[0].hasPassword).toBe(true)

    const plan = await service.openInSqlWorkbench({
      projectId,
      scope: 'project',
      connectionManagerId: connections[0].id
    })
    expect(plan.matchedProfileId).toBe(profileId)
    expect(plan.matchedProfileName).toBe('Prod Finance DW')
    expect(plan.hasSavedPassword).toBe(true)
    expect(plan.database).toBe('FinanceDW')
    expect('password' in plan.options).toBe(false)

    // Non-SQL connection manager is cleanly rejected for SQL Workbench bridge.
    await expect(service.openInSqlWorkbench({
      projectId,
      scope: 'package',
      packageId: sampleProject.packages[0].id,
      connectionManagerId: connections[1].id
    })).rejects.toThrow('not a SQL Server connection manager')
  })
})

describe('Calm Pro Connection Managers UI & cross-workspace SQL Workbench bridge', () => {
  it.each(['other project', 'edit', 'standalone'])('keeps package selection in scope for %s', owner => {
    const first = sampleProject.packages[0]
    const second = { ...first, id: 'second', name: 'Load.dtsx', relativePath: 'Load.dtsx' }
    const host = mount(createElement(ConnectionManagerEditor, {
      mode: owner === 'edit' ? 'edit' : 'create', project: { ...sampleProject, packages: [first, second] },
      initialScope: 'package', initialPackageId: owner === 'other project' ? 'foreign' : second.id,
      initialConnection: owner === 'edit' ? sampleConnections[1] : undefined,
      isStandalone: owner === 'standalone', standalonePackage: first,
      trusted: true, onSave: vi.fn(), onTest: vi.fn(), onClose: vi.fn()
    }))
    const target = host.querySelector<HTMLSelectElement>('#ssis-cm-package')!
    expect(target.value).toBe(first.id)
    expect(target.disabled).toBe(owner !== 'other project')
    expect(host.textContent).not.toContain('Unsaved')
  })

  it('targets the active package when New switches to Package scope, and saves the displayed selection', async () => {
    const { default: SsisStudioModals } = await import('../src/renderer/src/ssis-studio/SsisStudioModals')
    const { WorkbenchProvider } = await import('../src/renderer/src/core/WorkbenchContext')
    const first = sampleProject.packages[0]
    const second = { ...first, id: 'other-package', name: 'Load.dtsx', relativePath: 'Load.dtsx' }
    const project = { ...sampleProject, packages: [first, second] }
    const workspace = { kind: 'solution', solutionId: 'sln-1', trusted: true, projects: [project] }
    const studio = new SsisStudioService({ platform: 'win32' } as unknown as ConstructorParameters<typeof SsisStudioService>[0])
    const internals = studio as unknown as { publish(snapshot: unknown): void }
    internals.publish({ ...studio.getSnapshot(), workspace, workspaces: [workspace], activeSolutionId: workspace.solutionId })
    const save = vi.spyOn(studio, 'saveConnection').mockResolvedValue(sampleConnections[1])
    studio.openPackage({ ...second, projectId: project.id })
    studio.openConnectionEditor({ mode: 'create', projectId: project.id, initialScope: 'project' })
    mount(createElement(WorkbenchProvider, { workbench: { ssisStudio: studio } as never,
      children: createElement(SsisStudioModals, { liveConnections: [] }) }))
    cleanups.push(() => studio.dispose())
    const scope = document.querySelector<HTMLSelectElement>('#ssis-cm-scope')!
    const choose = (field: HTMLSelectElement, value: string) => act(() => {
      field.value = value
      field.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(scope.value).toBe('project')
    expect(document.body.textContent).not.toContain('Unsaved')
    choose(scope, 'package')
    const target = document.querySelector<HTMLSelectElement>('#ssis-cm-package')!
    expect(target.value).toBe(second.id)
    expect(scope.selectedOptions[0].textContent).toContain(second.name)
    act(() => { studio.openConnectionEditor({ mode: 'create', projectId: project.id, initialPackageId: first.id, initialScope: 'project' }) })
    expect(studio.getSnapshot().connectionEditor?.initialPackageId).toBe(second.id)
    expect(target.value).toBe(second.id)
    choose(target, first.id)
    expect(scope.selectedOptions[0].textContent).toContain(first.name)
    choose(scope, 'project')
    choose(scope, 'package')
    expect(document.querySelector<HTMLSelectElement>('#ssis-cm-package')!.value).toBe(first.id)
    act(() => {
      const name = document.querySelector<HTMLInputElement>('#ssis-cm-name')!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'Target')
      name.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ scope: 'package', projectId: project.id, packageId: first.id }), undefined)
  })

  it('renders ConnectionManagersTab & ConnectionManagersTray with scope badges, fx chips, arrow-right icons, and zero inline SVG or Unicode arrows', () => {
    const onOpenWorkbench = vi.fn()
    const onOpenExpr = vi.fn()
    const onTest = vi.fn()
    const testResults: Record<string, SsisTestConnectionResult> = {
      [sampleConnections[0].id]: { ok: true, status: 'succeeded', engine: 'sqlclient', elapsedMs: 14, message: 'Connected to SQL Server.' }
    }

    const tabHost = mount(createElement(ConnectionManagersTab, {
      project: sampleProject,
      connections: sampleConnections,
      testResults,
      testingIds: new Set<string>(),
      trusted: true,
      loading: false,
      onTrustWorkspace: () => {},
      onRefresh: () => {},
      onNewConnection: () => {},
      onEditConnection: () => {},
      onDeleteConnection: () => {},
      onMoveScope: () => {},
      onTestConnection: onTest,
      onTestAll: () => {},
      onOpenExpression: onOpenExpr,
      onOpenInSqlWorkbench: onOpenWorkbench
    }))

    expect(tabHost.textContent).toContain('DW_Prod')
    expect(tabHost.textContent).toContain('PartnerErrCsv')
    expect(tabHost.textContent).toContain('Project')
    expect(tabHost.textContent).toContain('Package')
    expect(tabHost.textContent).toContain('@[$Project::DwConnStr]')
    expect(tabHost.textContent).toContain('SQL Workbench')
    expect(tabHost.textContent).not.toContain('→')
    expect(tabHost.querySelector('.codicon-arrow-right')).not.toBeNull()

    const bridgeBtn = [...tabHost.querySelectorAll('button')].find(b => b.textContent?.includes('SQL Workbench'))!
    expect(bridgeBtn.title).toContain('Open DW_Prod in SQL Workbench')
    act(() => { bridgeBtn.click() })
    expect(onOpenWorkbench).toHaveBeenCalledWith(sampleConnections[0])

    const trayHost = mount(createElement(ConnectionManagersTray, {
      connections: sampleConnections,
      testResults,
      testingIds: new Set<string>(),
      trusted: true,
      loading: false,
      onOpenStudioTab: () => {},
      onNewConnection: () => {},
      onEditConnection: () => {},
      onTestConnection: onTest,
      onTestAll: () => {},
      onOpenExpression: onOpenExpr,
      onOpenInSqlWorkbench: onOpenWorkbench
    }))
    expect(trayHost.textContent).toContain('DW_Prod')
    const tile = trayHost.querySelector('[data-connection-scope="package"]')!
    expect(tile.querySelector('.ssis-conn-tile-sub')!.textContent).toContain('GlMonthlyClose.dtsx')
    expect(tile.querySelector('.ssis-conn-tile-name')!.getAttribute('aria-label')).toContain('GlMonthlyClose.dtsx')
    expect(trayHost.textContent).toContain('SQL Workbench')
    expect(trayHost.textContent).not.toContain('→')
    expect(trayHost.querySelector('.codicon-arrow-right')).not.toBeNull()
  })

  it('claims no connection managers in the tray only once the list has arrived', () => {
    const tray = (loading: boolean) => mount(createElement(ConnectionManagersTray, {
      connections: [], testResults: {}, testingIds: new Set<string>(), trusted: true, loading,
      onOpenStudioTab: () => {}, onNewConnection: () => {}, onEditConnection: () => {}, onTestConnection: () => {},
      onTestAll: () => {}, onOpenExpression: () => {}, onOpenInSqlWorkbench: () => {}
    }))
    const count = (host: HTMLElement) => host.querySelector('.ssis-conn-tray-title .ssis-pill')?.textContent
    const loading = tray(true), loaded = tray(false)
    expect(loading.textContent).not.toContain('No project or package connection managers yet')
    expect(count(loading)).toBe('…')
    expect(loaded.textContent).toContain('No project or package connection managers yet')
    expect(count(loaded)).toBe('0')
    // Both states share the class that keeps the buttons beside the count in place.
    for (const host of [loading, loaded]) expect(host.querySelector('.ssis-conn-tray-title .ssis-conn-count')).not.toBeNull()
  })

  it('wires fx expression chips in ConnectionManagerEditor to PR 2A expression-hook seam and keeps password write-only', async () => {
    const unregister = registerExpressionEditorHook(async req => ({
      accepted: true,
      expression: `@[$Project::${req.propertyName}Override]`
    }))
    cleanups.push(unregister)

    const onSave = vi.fn(async () => {})
    const onTest = vi.fn(async (): Promise<SsisTestConnectionResult> => ({
      ok: true,
      status: 'succeeded',
      engine: 'sqlclient',
      elapsedMs: 11,
      message: 'Connected.'
    }))

    const host = mount(createElement(ConnectionManagerEditor, {
      mode: 'edit',
      project: sampleProject,
      initialConnection: sampleConnections[0],
      trusted: true,
      onSave,
      onTest,
      onClose: () => {}
    }))

    const passwordInput = host.querySelector<HTMLInputElement>('#ssis-cm-password')!
    expect(passwordInput.value).toBe('')
    expect(host.textContent).toContain('Password stored')
    // Plain words, without the names of Varia's own parts, and badges in the case they are written in.
    expect(host.textContent).toContain('Saved passwords are never shown again. Enter a new one to replace it.')
    expect(host.textContent + passwordInput.placeholder).not.toMatch(/ssisStudio|write-only|backend|secret slot/i)
    expect(readFileSync('src/renderer/src/styles.css', 'utf8')).toMatch(/^\.ssis-pill \{[^}]*text-transform: none;/m)

    // Click existing fx chip -> invokes PR 2A expression hook.
    const fxChip = [...host.querySelectorAll<HTMLButtonElement>('button.ssis-fx-chip')][0]
    await act(async () => { fxChip.click() })
    expect(host.textContent).toContain('@[$Project::ConnectionStringOverride]')

    // Closing with changes asks in the footer; Keep Editing goes back to them.
    const named = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === label)
    await act(async () => { named('Cancel')!.focus(); named('Cancel')!.click() })
    const confirming = host.querySelector('.dialog-footer.is-confirming[role="alert"]')
    expect(confirming?.textContent).toContain('Closing discards your unsaved changes.')
    expect(confirming?.querySelector('.danger')?.textContent).toBe('Discard & Close')
    expect(document.activeElement).toBe(named('Keep Editing'))
    await act(async () => { named('Keep Editing')!.click() })
    expect(host.querySelector('.dialog-footer.is-confirming')).toBeNull()
    expect(document.activeElement).toBe(named('Cancel'))

    // Click Test Connection inside modal -> surfaces feedback.
    const testBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Test Connection'))!
    await act(async () => { testBtn.click() })
    expect(onTest).toHaveBeenCalledTimes(1)
    expect(host.textContent).toContain('Connected.')
  })

  it('shows the existing native Strict setting and passes it to both Test Connection and Save', async () => {
    const value = 'Data Source=sql01;Provider=MSOLEDBSQL19.1;Use Encryption for Data=Strict;Trust Server Certificate=False;'
    const onSave = vi.fn(async (_input: SsisSaveConnectionManagerInput) => {})
    const onTest = vi.fn(async (): Promise<SsisTestConnectionResult> => ({ ok: true, status: 'succeeded', engine: 'sqlclient', elapsedMs: 1, message: '' }))
    const host = mount(createElement(ConnectionManagerEditor, {
      mode: 'edit', project: sampleProject, trusted: true, onSave, onTest, onClose: () => {},
      initialConnection: { ...sampleConnections[0]!, sanitizedConnectionString: value, parsedFields: parseSsisConnectionFields('OLEDB', value) }
    }))
    expect(host.querySelector<HTMLSelectElement>('#ssis-cm-encrypt')!.value).toBe('strict')
    const test = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Test Connection'))!
    await act(async () => { test.click() })
    expect(onTest).toHaveBeenCalledWith(expect.objectContaining({ draft: expect.objectContaining({ connectionString: value }) }), undefined)
    await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    expect(onSave.mock.calls[0]![0].connectionString).toBe(value)
  })

  it('does not silently downgrade Strict or send an unsupported mode to driver 18', async () => {
    const value = 'Data Source=sql01;Provider=MSOLEDBSQL.1;Encrypt=Strict;'
    const onSave = vi.fn(async () => {})
    const onTest = vi.fn(async (): Promise<SsisTestConnectionResult> => ({ ok: true, status: 'succeeded', engine: 'sqlclient', elapsedMs: 1, message: '' }))
    const host = mount(createElement(ConnectionManagerEditor, {
      mode: 'edit', project: sampleProject, trusted: true, onSave, onTest, onClose: () => {},
      initialConnection: { ...sampleConnections[0]!, sanitizedConnectionString: value, parsedFields: parseSsisConnectionFields('OLEDB', value) }
    }))
    const test = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Test Connection'))!
    await act(async () => { test.click() })
    expect(host.querySelector('.connect-error')?.textContent).toContain('MSOLEDBSQL19')
    expect(onTest).not.toHaveBeenCalled()
    await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    expect(onSave).not.toHaveBeenCalled()
  })

  it('says nothing about a save the user declined, and returns to the field that had focus', async () => {
    let decline: (error: Error) => void = () => {}
    const host = mount(createElement(ConnectionManagerEditor, {
      mode: 'edit', project: sampleProject, initialConnection: sampleConnections[0], trusted: true, onSave: () => new Promise<void>((_resolve, reject) => { decline = reject }),
      onTest: vi.fn(async (): Promise<SsisTestConnectionResult> => ({ ok: true, status: 'succeeded', engine: 'sqlclient', elapsedMs: 1, message: '' })), onClose: () => {}
    }))
    const name = host.querySelector<HTMLInputElement>('#ssis-cm-name')!
    const save = async (error: Error) => {
      name.focus()
      await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
      expect(name.disabled).toBe(true)
      // The dialog itself, where Escape and Tab work, holds focus meanwhile.
      expect(document.activeElement).toBe(host.querySelector('form'))
      await act(async () => { decline(error) })
      expect(document.activeElement).toBe(name)
    }
    await save(new SsisSaveDeclinedError())
    expect(host.querySelector('.connect-error')).toBeNull()
    const shown = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})
    await save(new Error('The disk is full.'))
    expect(host.querySelector('.connect-error')?.textContent).toBe('The disk is full.')
    expect(shown.mock.contexts).toEqual([host.querySelector('.connect-error')])
    shown.mockRestore()
  })

  it.each([
    ['the project connection it was opened with', 0, 'project', undefined, 'version'],
    ['the package connection it was opened with', 1, 'package', undefined, 'version'],
    ['a connection moved to another scope', 0, 'package', undefined, undefined],
    ['a connection moved to another package', 1, 'package', 'other', undefined]
  ] as const)('saves %s on the file version it was read from, if that is still its file', async (_case, index, scope, otherPackage, baseSha256) => {
    const onSave = vi.fn(async (_input: SsisSaveConnectionManagerInput) => {})
    const project = { ...sampleProject, packages: [...sampleProject.packages, { ...sampleProject.packages[0]!, id: 'other', name: 'Other.dtsx' }] }
    const host = mount(createElement(ConnectionManagerEditor, {
      mode: 'edit', project, initialConnection: { ...sampleConnections[index]!, fileSha256: 'version' }, trusted: true, onSave,
      onTest: vi.fn(async (): Promise<SsisTestConnectionResult> => ({ ok: true, status: 'succeeded', engine: 'sqlclient', elapsedMs: 1, message: '' })), onClose: () => {}
    }))
    const choose = (selector: string, value: string) => act(async () => {
      const select = host.querySelector<HTMLSelectElement>(selector)!
      select.value = value
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    if (sampleConnections[index]!.scope !== scope) await choose('#ssis-cm-scope', scope)
    if (otherPackage) await choose('#ssis-cm-package', otherPackage)
    await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    expect(onSave).toHaveBeenCalledOnce()
    expect(onSave.mock.calls[0]![0].baseSha256).toBe(baseSha256)
  })

  it('switches workspace cleanly from SSIS Studio to SQL Workbench and emits sanitized bridge plan on openInSqlWorkbench', async () => {
    const workspace = new WorkspaceService({ initial: 'ssis' })
    const events = new EventBus()
    const emitted: SsisSqlWorkbenchBridgePlan[] = []
    const sub = events.subscribe(ev => {
      if (ev.type === 'ssis.openInSqlWorkbench') emitted.push(ev.plan)
    })
    cleanups.push(() => { sub.dispose(); workspace.dispose() })

    const bridgePlan: SsisSqlWorkbenchBridgePlan = {
      connectionName: 'DW_Prod',
      server: 'sql-prod.corp.local',
      database: 'FinanceDW',
      authentication: 'sql',
      user: 'svc_etl',
      encrypt: true,
      trustServerCertificate: false,
      matchedProfileId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      matchedProfileName: 'Prod Finance DW',
      hasSavedPassword: true,
      options: {
        provider: 'sqlserver',
        server: 'sql-prod.corp.local',
        database: 'FinanceDW',
        authentication: 'sql',
        username: 'svc_etl',
        encrypt: 'mandatory',
        trustServerCertificate: false
      }
    }

    const setSecretSpy = vi.fn(async () => ({ ok: true as const, value: { stored: true } }))
    const saveConnectionSpy = vi.fn(async () => ({ ok: true as const, value: sampleConnections[0] }))
    const service = new SsisStudioService({
      confirmClose: async () => ({ ok: true, value: 'discard' }),
      ssisStudio: {
        getWorkspace: async () => ({ ok: true, value: { kind: 'none', name: '', displayLocation: '', trusted: false, projects: [], vaultAvailable: false, hostState: { supported: true, status: 'standby' } } }),
        openSolutionDialog: async () => ({ ok: true, value: null }),
        openStandaloneDialog: async () => ({ ok: true, value: null }),
        pickProjectFolder: async () => ({ ok: true, value: null }),
        createProject: async () => ({ ok: false, error: 'noop' }),
        closeSolution: async () => ({ ok: false, error: 'noop' }),
        loadProject: async () => ({ ok: false, error: 'noop' }),
        unloadProject: async () => ({ ok: false, error: 'noop' }),
        unlockProject: async () => ({ ok: false, error: 'noop' }),
        setStartupProject: async () => ({ ok: false, error: 'noop' }),
        trustWorkspace: async () => ({ ok: false, error: 'noop' }),
        revokeTrust: async () => ({ ok: false, error: 'noop' }),
        listVault: async () => ({ ok: true, value: { available: false, entries: [] } }),
        forgetProjectPassword: async () => ({ ok: false, error: 'noop' }),
        clearVault: async () => ({ ok: false, error: 'noop' }),
        listRecent: async () => ({ ok: true, value: [] }),
        openRecent: async () => ({ ok: true, value: null }),
        pinRecent: async () => ({ ok: true, value: [] }),
        removeRecent: async () => ({ ok: true, value: [] }),
        probeHost: async () => ({ ok: true, value: { supported: true, status: 'standby' } }),
        setSecret: setSecretSpy,
        getProjectParams: async () => ({ ok: false, error: 'noop' }),
        saveProjectParams: async () => ({ ok: false, error: 'noop' }),
        getPackageVariables: async () => ({ ok: false, error: 'noop' }),
        savePackageVariables: async () => ({ ok: false, error: 'noop' }),
        evaluateExpression: async () => ({ ok: false, error: 'noop' }),
        listConnections: async () => ({ ok: true, value: sampleConnections }),
        saveConnection: saveConnectionSpy,
        deleteConnection: async () => ({ ok: true, value: { deleted: true } }),
        moveConnectionScope: async () => ({ ok: true, value: sampleConnections[0] }),
        testConnection: async () => ({ ok: true, value: { ok: true, status: 'succeeded', engine: 'sqlclient', elapsedMs: 10, message: 'OK' } }),
        openInSqlWorkbench: async () => ({ ok: true, value: bridgePlan }),
        loadPackageGraph: async () => ({ ok: false, error: 'noop' }),
        savePackageGraph: async () => ({ ok: false, error: 'noop' }),
        savePackageLayout: async () => ({ ok: false, error: 'noop' }),
        cancel: async () => ({ ok: true, value: { cancelled: 0 } }),
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {}
      }
    }, workspace, events)
    cleanups.push(() => service.dispose())

    // Save with typed password routes through write-only setSecret BEFORE saveConnection.
    await service.saveConnection({
      projectId: sampleProject.id,
      scope: 'project',
      name: 'DW_Prod',
      creationName: 'OLEDB',
      delayValidation: false,
      retainSameConnection: true,
      connectionString: 'Data Source=sql-prod.corp.local;Initial Catalog=FinanceDW;',
      secretSlotOwnerId: 'proj:{aaaa}',
      propertyExpressions: []
    }, 'TypedWriteOnlySecret!')
    expect(setSecretSpy).toHaveBeenCalledWith(expect.objectContaining({
      slotKind: 'connectionPassword',
      ownerId: 'proj:{aaaa}',
      secretName: 'Password',
      value: 'TypedWriteOnlySecret!'
    }))
    expect(saveConnectionSpy).toHaveBeenCalledTimes(1)

    // Cross-workspace SQL Workbench bridge switches workspace 'ssis' -> 'sql' and emits sanitized plan.
    expect(workspace.active).toBe('ssis')
    await service.openInSqlWorkbench({
      projectId: sampleProject.id,
      scope: 'project',
      connectionManagerId: sampleConnections[0].id
    })
    expect(workspace.active).toBe('sql')
    expect(emitted).toHaveLength(1)
    expect(emitted[0].matchedProfileId).toBe(bridgePlan.matchedProfileId)
    expect('password' in emitted[0].options).toBe(false)
  })

  it('preserves unrecognized non-secret keywords and custom Excel Extended Properties across structured edits', () => {
    const existingSql = 'Data Source=sql-prod.local;Initial Catalog=FinanceDW;Provider=MSOLEDBSQL.1;Application Name=VariaEtl;MultiSubnetFailover=True;ApplicationIntent=ReadOnly;Packet Size=8192;Password=DropMe!;'
    const rebuiltSql = buildSsisConnectionString('oledb', {
      server: 'sql-prod-2.local',
      database: 'FinanceDW',
      provider: 'MSOLEDBSQL.1',
      integratedSecurity: true,
      encrypt: true,
      trustServerCertificate: false
    }, existingSql)
    expect(rebuiltSql).toContain('Data Source=sql-prod-2.local')
    expect(rebuiltSql).toContain('Application Name=VariaEtl')
    expect(rebuiltSql).toContain('MultiSubnetFailover=True')
    expect(rebuiltSql).toContain('ApplicationIntent=ReadOnly')
    expect(rebuiltSql).toContain('Packet Size=8192')
    expect(rebuiltSql).not.toContain('DropMe!')

    const existingExcel = 'Provider=Microsoft.ACE.OLEDB.12.0;Data Source=C:\\data\\old.xls;Extended Properties="EXCEL 8.0;HDR=NO;IMEX=1";Mode=Read;'
    const rebuiltExcel = buildSsisConnectionString('excel', {
      provider: 'Microsoft.ACE.OLEDB.12.0',
      filePath: 'C:\\data\\new.xls'
    }, existingExcel)
    expect(rebuiltExcel).toContain('Data Source=C:\\data\\new.xls')
    expect(rebuiltExcel).toContain('Extended Properties="EXCEL 8.0;HDR=NO;IMEX=1"')
    expect(rebuiltExcel).toContain('Mode=Read')
    expect(rebuiltExcel).not.toContain('EXCEL 12.0 XML')
  })

  it('uses ephemeral draft slots for Test Connection so Cancel/Clear never mutates the live saved password, and Escape closes inline fx first', async () => {
    const onSave = vi.fn(async () => {})
    const onTest = vi.fn(async (_input: SsisTestConnectionInput, _pendingPassword?: string): Promise<SsisTestConnectionResult> => ({
      ok: true,
      status: 'succeeded',
      engine: 'sqlclient',
      elapsedMs: 9,
      message: 'Draft test OK'
    }))
    const onDiscardDraft = vi.fn()
    const onClose = vi.fn()

    const host = mount(createElement(ConnectionManagerEditor, {
      mode: 'edit',
      project: sampleProject,
      initialConnection: sampleConnections[0],
      trusted: true,
      onSave,
      onTest,
      onDiscardDraftSecret: onDiscardDraft,
      onClose
    }))

    // 1. Open inline expression editor fallback (no external hook) and press Escape -> closes ONLY inline row, NOT modal.
    const addExprBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Add Expression'))!
    await act(async () => { addExprBtn.click() })
    expect(host.querySelector('.ssis-cm-fx-inline')).not.toBeNull()
    const form = host.querySelector<HTMLFormElement>('form.ssis-cm-editor-modal')!
    await act(async () => {
      form.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(host.querySelector('.ssis-cm-fx-inline')).toBeNull()
    expect(onClose).not.toHaveBeenCalled()

    // 2. Type a new password and click Test Connection -> must use an ephemeral draft-* slot, NEVER the live slot ID.
    const pwdInput = host.querySelector<HTMLInputElement>('#ssis-cm-password')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(pwdInput, 'TemporaryDraftPassword!')
      pwdInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const testBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Test Connection'))!
    await act(async () => { testBtn.click() })
    expect(onTest).toHaveBeenCalledTimes(1)
    const testCallArg = onTest.mock.calls[0][0]
    expect(testCallArg.draft?.secretSlotOwnerId).toBeDefined()
    expect(testCallArg.draft?.secretSlotOwnerId).not.toBe(sampleConnections[0].secretSlotOwnerId)
    expect(testCallArg.draft?.secretSlotOwnerId).toContain('draft-')

    // 3. Click Cancel while dirty -> shows unsaved-changes confirmation guard before discarding draft slot.
    const cancelBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Cancel')!
    await act(async () => { cancelBtn.click() })
    expect(onClose).not.toHaveBeenCalled()
    expect(host.querySelector('.dialog-footer.is-confirming[role="alert"]')).not.toBeNull()
    const discardBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Discard & Close'))!
    await act(async () => { discardBtn.click() })
    expect(onDiscardDraft).toHaveBeenCalledWith(sampleProject.id, testCallArg.draft?.secretSlotOwnerId)
    expect(onSave).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('forwards requestId for cancellation, flags hostRequiresSessionPassword, defaults TrustServerCertificate=false, and normalizes localhost aliases', async () => {
    const trackedCalls: { method: string; requestId?: string }[] = []
    const backend: SsisBackendClient = {
      request: vi.fn(async () => { throw new Error('should route via requestTrackedBackend') })
    }
    const service = new SsisConnectionsService({
      session: {
        resolveConnectionProject: () => ({
          solutionSessionId: 'sess-1',
          projectId: sampleProject.id,
          projectName: 'WarehouseEtl',
          projectKey: 'proj-key-1',
          canonicalRoot: 'C:\\repo',
          canonicalPath: 'C:\\repo\\WarehouseEtl.dtproj',
          isStandalone: false,
          targetServerVersion: 'SQLServer2022',
          packages: sampleProject.packages
        }),
        refreshProjectSummary: vi.fn(async () => {}),
        requestTrackedBackend: vi.fn(async (method: string, _params: unknown, requestId?: string) => {
          trackedCalls.push({ method, requestId })
          if (method === 'ssisStudio.listConnections') {
            return {
              connections: [{
                scope: 'project',
                dtsId: '{1111}',
                name: 'TlsDefaultSql',
                creationName: 'OLEDB',
                delayValidation: false,
                retainSameConnection: false,
                sanitizedConnectionString: 'Data Source=(local);Initial Catalog=Sales;Provider=MSOLEDBSQL19.1;Integrated Security=SSPI;Use Encryption for Data=Strict;',
                hasPassword: false,
                secretSlotOwnerId: 'proj:{1111}',
                propertyExpressions: [],
                relativePath: 'TlsDefaultSql.conmgr'
              }]
            }
          }
          if (method === 'ssisStudio.testConnection') {
            return {
              ok: false,
              status: 'requires_host',
              engine: 'ssishost',
              elapsedMs: 4,
              message: 'Needs host',
              hostCreationName: 'OLEDB',
              hostSanitizedConnectionString: 'Provider=OraOLEDB.Oracle;Data Source=ORCL;',
              hostSecretSlotOwnerId: 'proj:{ora}',
              hostRequiresSessionPassword: true
            }
          }
          throw new Error(`Unexpected method ${method}`)
        }) as unknown as SsisConnectionsService['deps']['session']['requestTrackedBackend']
      },
      backend,
      trust: { isTrusted: async () => true },
      host: {
        supported: true,
        testConnection: vi.fn(async () => ({ ok: true, status: 'succeeded' as const, elapsedMs: 1, message: 'OK' }))
      },
      providerOfConnection: id => (id === 'bq-conn' ? 'bigquery' : 'sqlserver')
    })

    // 1. Main-process provider parity check refuses BigQuery connectionId cleanly.
    const bqRefused = await service.testConnection({
      projectId: sampleProject.id,
      scope: 'project',
      connectionId: 'bq-conn'
    })
    expect(bqRefused.ok).toBe(false)
    expect(bqRefused.code).toBe('UNSUPPORTED_PROVIDER')

    // 2. requestId forwarded through requestTrackedBackend AND hostRequiresSessionPassword reports actionable error.
    const diskPwdTest = await service.testConnection({
      projectId: sampleProject.id,
      scope: 'project',
      requestId: 'req-cancel-123',
      draft: { creationName: 'OLEDB', connectionString: 'Provider=OraOLEDB.Oracle;Data Source=ORCL;' }
    })
    expect(trackedCalls.some(c => c.method === 'ssisStudio.testConnection' && c.requestId === 'req-cancel-123')).toBe(true)
    expect(diskPwdTest.ok).toBe(false)
    expect(diskPwdTest.code).toBe('SESSION_PASSWORD_REQUIRED')

    // 3. Omitted TrustServerCertificate defaults to false (secure TLS default) in bridge plan & localhost aliases normalize identically.
    const conns = await service.listConnections(sampleProject.id, 'req-list-1')
    expect(trackedCalls.some(c => c.method === 'ssisStudio.listConnections' && c.requestId === 'req-list-1')).toBe(true)
    const bridgePlan = await service.openInSqlWorkbench({
      projectId: sampleProject.id,
      scope: 'project',
      connectionManagerId: conns[0].id
    })
    expect(bridgePlan.trustServerCertificate).toBe(false)
    expect(bridgePlan.options.trustServerCertificate).toBe(false)
    expect(bridgePlan.options.encrypt).toBe('strict')
    expect(normalizeSsisServerName('.')).toBe('localhost')
    expect(normalizeSsisServerName('(local)')).toBe('localhost')
    expect(normalizeSsisServerName('tcp:127.0.0.1')).toBe('localhost')
  })

  it('ConnectionManagersTab Test All runs strictly on visible filtered connections', () => {
    const onTestAll = vi.fn()
    const host = mount(createElement(ConnectionManagersTab, {
      project: sampleProject,
      connections: sampleConnections,
      testResults: {},
      testingIds: new Set<string>(),
      trusted: true,
      loading: false,
      onTrustWorkspace: () => {},
      onRefresh: () => {},
      onNewConnection: () => {},
      onEditConnection: () => {},
      onDeleteConnection: () => {},
      onMoveScope: () => {},
      onTestConnection: () => {},
      onTestAll,
      onOpenExpression: () => {},
      onOpenInSqlWorkbench: () => {}
    }))

    // Filter to Package scope only (1 connection: PartnerErrCsv).
    const scopes = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Filter by Scope"] [role="radio"]')]
    expect(scopes.map(button => button.textContent)).toEqual(['All 2', 'Project 1', 'Package 1'])
    const pkgBtn = scopes.find(button => button.textContent === 'Package 1')!
    act(() => { pkgBtn.click() })
    const testAllBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Test All'))!
    act(() => { testAllBtn.click() })
    expect(onTestAll).toHaveBeenCalledTimes(1)
    expect(onTestAll.mock.calls[0][0]).toHaveLength(1)
    expect(onTestAll.mock.calls[0][0][0].name).toBe('PartnerErrCsv')
  })

  it.each(['project', 'standalone package'])('drops refused connection tests of a %s once its folder is trusted, and offers no test in a restricted project', async owner => {
    const connectionId = sampleConnections[0].id
    const standalone = owner !== 'project', ownerId = standalone ? sampleProject.packages[0].id : sampleProject.id
    const workspace = (trusted: boolean) => ({
      kind: standalone ? 'standalone' as const : 'solution' as const, solutionId: 'sln-1', name: 'Finance.sln', displayLocation: 'Finance.sln', trusted, vaultAvailable: false,
      hostState: { supported: true, status: 'standby' as const }, ...(standalone ? { projects: [], standalonePackage: sampleProject.packages[0] } : { projects: [{ ...sampleProject, trusted }] })
    })
    let status: 'untrusted' | 'failed' = 'untrusted'
    let next = workspace(false)
    const service = new SsisStudioService({
      ssisStudio: {
        testConnection: async () => ({ ok: true, value: { ok: false, status, message: 'Refused.' } }),
        trustWorkspace: async () => ({ ok: true, value: next }),
        listConnections: async () => ({ ok: true, value: sampleConnections }),
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {}
      }
    } as unknown as ConstructorParameters<typeof SsisStudioService>[0])
    cleanups.push(() => service.dispose())
    const internals = service as unknown as { publish(snapshot: unknown): void }
    internals.publish({ ...service.getSnapshot(), workspace: next, workspaces: [next], activeSolutionId: 'sln-1', connectionsByProject: { [ownerId]: sampleConnections } })
    const commands = new CommandService({ state: () => contextRecord('win32', { activeWorkspace: 'ssis', ssisStudioEnabled: true, ssisSolutionOpen: true }) })
    cleanups.push(ssisStudioContribution({ commands, ssisStudio: service, ssisDocuments: {} as never }).dispose)
    const args = { target: { kind: 'ssisExplorer' as const, nodeKind: 'connection' as const, rootId: 'sln-1', projectId: sampleProject.id, connectionId } }

    expect(commands.isEnabled('ssisStudio.testConnectionManager', args)).toBe(false)
    await service.testConnection({ projectId: ownerId, scope: 'project', connectionManagerId: connectionId })
    // Main's question was declined: the folder is still restricted, so the refusal still holds.
    await service.trustWorkspace()
    expect(service.getSnapshot().testResults[connectionId]?.status).toBe('untrusted')

    next = workspace(true)
    await service.trustWorkspace()
    expect(service.getSnapshot().testResults).toEqual({})
    if (!standalone) expect(commands.isEnabled('ssisStudio.testConnectionManager', args)).toBe(true)

    // A real failure is a result of the connection, not of the trust state.
    status = 'failed'
    await service.testConnection({ projectId: ownerId, scope: 'project', connectionManagerId: connectionId })
    await service.trustWorkspace()
    expect(service.getSnapshot().testResults[connectionId]?.status).toBe('failed')
  })

  it('offers no test in the connection editor of a restricted folder, and drops a refused one once the folder is trusted', async () => {
    let status: 'untrusted' | 'failed' = 'untrusted'
    const onTest = vi.fn(async (): Promise<SsisTestConnectionResult> => ({ ok: false, status, engine: 'none', elapsedMs: 0, message: 'Refused.' }))
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    const show = (trusted: boolean) => act(async () => root.render(createElement(ConnectionManagerEditor, {
      mode: 'edit', project: sampleProject, initialConnection: sampleConnections[0], trusted, onSave: async () => {}, onTest, onTrustWorkspace: async () => {}, onClose: () => {}
    })))
    const button = () => [...host.querySelectorAll('button')].find(item => item.textContent === 'Test Connection')!
    const result = () => host.querySelector('.ssis-cm-test-feedback strong')?.textContent

    await show(false)
    expect(button().disabled).toBe(true)
    await act(async () => { button().click() })
    expect(onTest).not.toHaveBeenCalled()

    // The folder was restricted elsewhere just before the test: main refuses it.
    await show(true)
    expect(button().disabled).toBe(false)
    await act(async () => { button().click() })
    expect(result()).toBe('Refused.')
    await show(false)
    expect(result()).toBe('Refused.')
    await show(true)
    expect(result()).toBeUndefined()

    // A real failure is a result of the connection, not of the trust state.
    status = 'failed'
    await act(async () => { button().click() })
    await show(false)
    await show(true)
    expect(result()).toBe('Refused.')
  })
})
