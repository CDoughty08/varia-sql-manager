// @vitest-environment happy-dom
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ssisBuildIspacSchema,
  ssisDeployProjectSchema,
  ssisDiffDeploySchema,
  ssisImportProjectSchema,
  type SsisBuildIspacView,
  type SsisDeployProjectView,
  type SsisDiffDeployView,
  type SsisImportProjectView
} from '../src/shared/ssis-studio/deploy'
import type { SsisProjectSummary } from '../src/shared/ssis-studio/contracts'
import { SsisDeployCoordinator, registerSsisStudioDeployIpc } from '../src/main/ssis-studio/deploy-handlers'
import type { SsisStudioSessionService } from '../src/main/ssis-studio/session'
import { LongRunService } from '../src/renderer/src/services/long-runs'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import DeployModal from '../src/renderer/src/ssis-studio/DeployModal'
import ImportSsisdbModal from '../src/renderer/src/ssis-studio/ImportSsisdbModal'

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
  id: 'proj-retail',
  name: 'RetailDW',
  projectKey: '11111111-1111-1111-1111-111111111111',
  relativePath: 'RetailDW/RetailDW.dtproj',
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
  projectParamCount: 3,
  sensitiveParamCount: 1,
  packages: [
    {
      id: 'pkg-daily',
      name: 'DailyLoad.dtsx',
      relativePath: 'DailyLoad.dtsx',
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

const winAuthConnection: LiveConnection = {
  id: '11111111-1111-4111-8111-111111111111',
  server: 'PROD-SQL01',
  displayName: 'PROD-SQL01',
  database: 'SSISDB',
  serverVersion: '16.0.1000.6',
  generation: 1,
  options: {
    server: 'PROD-SQL01',
    database: 'SSISDB',
    authentication: 'windows',
    trustServerCertificate: true
  }
}

const sqlAuthConnection: LiveConnection = {
  id: '22222222-2222-4222-8222-222222222222',
  server: 'STG-SQL01',
  displayName: 'STG-SQL01',
  database: 'SSISDB',
  serverVersion: '16.0.1000.6',
  generation: 1,
  options: {
    server: 'STG-SQL01',
    database: 'SSISDB',
    authentication: 'sql',
    username: 'sa',
    trustServerCertificate: true
  }
}

describe('PR 5A zod schemas & deploy-handlers main orchestration', () => {
  it('validates build, diff, deploy, and import schemas strictly', () => {
    const connId = '11111111-1111-4111-8111-111111111111'
    expect(ssisBuildIspacSchema.safeParse({ projectId: 'p1', mode: 'ispac', protectionLevel: 'DontSaveSensitive' }).success).toBe(true)
    expect(ssisBuildIspacSchema.safeParse({ projectId: 'p1', rootPath: 'C:\\evil' }).success).toBe(false)
    expect(ssisDiffDeploySchema.safeParse({ connectionId: connId, projectId: 'p1', folderName: 'Finance', projectName: 'RetailDW' }).success).toBe(true)
    expect(ssisDeployProjectSchema.safeParse({ connectionId: connId, projectId: 'p1', folderName: 'Finance\0bad', projectName: 'RetailDW' }).success).toBe(false)
    expect(ssisImportProjectSchema.safeParse({ source: 'ssisdb', locationId: 'loc-1', connectionId: connId, folderName: 'Finance', projectName: 'RetailDW' }).success).toBe(true)
    expect(ssisImportProjectSchema.safeParse({ source: 'ssisdb', locationId: 'loc-1' }).success).toBe(false)
    expect(ssisImportProjectSchema.safeParse({ source: 'localIspac', locationId: 'loc-1', ispacFileId: 'f-1' }).success).toBe(true)
    expect(ssisImportProjectSchema.safeParse({ source: 'localIspac', locationId: 'loc-1' }).success).toBe(false)
  })

  it('enforces Workspace Trust and SQL-Server-only provider parity in Main deploy-handlers', async () => {
    const invokeBackend = vi.fn()
    const fakeSession = {
      resolveConnectionProject: vi.fn().mockReturnValue({
        solutionSessionId: 'sess-1',
        projectId: 'proj-retail',
        projectName: 'RetailDW',
        projectKey: 'key-1',
        canonicalRoot: 'C:\\workspace',
        canonicalPath: 'C:\\workspace\\RetailDW\\RetailDW.dtproj',
        isStandalone: false,
        packages: []
      }),
      resolvePickedFolder: vi.fn().mockReturnValue('C:\\import-dest'),
      openFromDialogPath: vi.fn(),
      invokeBackend
    } as unknown as SsisStudioSessionService

    const untrustedCoord = new SsisDeployCoordinator({
      session: fakeSession,
      trust: { isTrusted: vi.fn().mockResolvedValue(false) },
      providerOfConnection: id => (id === sqlAuthConnection.id ? 'bigquery' : 'sqlserver')
    })

    await expect(untrustedCoord.buildIspac({ projectId: 'proj-retail' }))
      .rejects.toThrow(/Restricted \(Untrusted\) Mode/i)

    const deployUntrusted = await untrustedCoord.deployProject({
      connectionId: winAuthConnection.id,
      projectId: 'proj-retail',
      folderName: 'Finance',
      projectName: 'RetailDW'
    })
    expect(deployUntrusted.ok).toBe(false)
    expect(deployUntrusted.errorCode).toBe('SSIS_UNTRUSTED_WORKSPACE')
    expect(invokeBackend).not.toHaveBeenCalled()

    await expect(untrustedCoord.deployProject({
      connectionId: sqlAuthConnection.id,
      projectId: 'proj-retail',
      folderName: 'Finance',
      projectName: 'RetailDW'
    })).rejects.toThrow(/SQL Server connections/i)

    await expect(untrustedCoord.importProject({
      source: 'ssisdb',
      locationId: 'loc-1',
      connectionId: sqlAuthConnection.id,
      folderName: 'Finance',
      projectName: 'RetailDW'
    })).rejects.toThrow(/SQL Server connections/i)
  })

  it('refuses UNC and non-.ispac files in registerPickedIspacFile and uses opaque handles on IPC', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'varia-pr5a-pick-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const ispacFile = join(dir, 'Sample.ispac')
    writeFileSync(ispacFile, Buffer.from('PK\x05\x06' + '\0'.repeat(18)))

    const handlers = new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>()
    const fakeSession = {
      resolveConnectionProject: vi.fn(),
      resolvePickedFolder: vi.fn().mockReturnValue(dir),
      openFromDialogPath: vi.fn(),
      invokeBackend: vi.fn().mockResolvedValue({
        ok: true,
        projectName: 'Sample',
        destinationRoot: dir,
        solutionPath: join(dir, 'Sample.sln'),
        projectFilePath: join(dir, 'Sample', 'Sample.dtproj'),
        protectionLevel: 'DontSaveSensitive',
        targetServerVersion: 'SQLServer2022',
        importedPackages: ['Main.dtsx'],
        importedConnectionManagers: [],
        projectParameterCount: 0,
        extractedScriptCount: 0,
        totalUncompressedBytes: 128,
        elapsedMs: 12,
        warnings: []
      })
    } as unknown as SsisStudioSessionService

    const coord = registerSsisStudioDeployIpc({
      ipcMain: { handle: (channel, fn) => { handlers.set(channel, fn as (event: unknown, arg: unknown) => Promise<unknown>) } },
      trusted: event => (event as unknown) === 'trusted',
      getWindow: () => null,
      session: fakeSession,
      trust: { isTrusted: vi.fn().mockResolvedValue(true) },
      providerOfConnection: () => 'sqlserver'
    })

    await expect(coord.registerPickedIspacFile('\\\\attacker\\share\\evil.ispac')).rejects.toThrow(/local file/i)
    await expect(coord.registerPickedIspacFile(join(dir, 'evil.exe'))).rejects.toThrow(/\.ispac/i)

    const picked = await coord.registerPickedIspacFile(ispacFile)
    expect(picked.displayName).toBe('Sample.ispac')
    expect(picked.fileId).not.toContain(dir)

    // Untrusted sender rejected
    const untrustedReply = await handlers.get('varia:ssis-studio-import-project')!('untrusted', {})
    expect(untrustedReply).toEqual({ ok: false, error: 'Untrusted IPC sender.' })

    // Trusted sender succeeds using opaque fileId + locationId
    const res = await handlers.get('varia:ssis-studio-import-project')!('trusted', {
      source: 'localIspac',
      locationId: 'loc-1',
      ispacFileId: picked.fileId,
      openAfterImport: false
    }) as { ok: boolean; value?: SsisImportProjectView }
    expect(res.ok).toBe(true)
    expect(res.value?.projectName).toBe('Sample')
  })
})

describe('DeployModal, ImportSsisdbModal & ssis.deploy LongRun', () => {
  it('tracks ssis.deploy as a server-scoped LongRun that guards Restart SQL Backend and Disconnect', () => {
    const setLongRuns = vi.fn().mockResolvedValue({ ok: true, value: undefined })
    const longRuns = new LongRunService({ api: { setLongRuns } })
    const handle = longRuns.begin({
      kind: 'ssis.deploy',
      connectionId: winAuthConnection.id,
      server: 'PROD-SQL01',
      scope: 'server'
    })

    expect(longRuns.restartRefusal()).toMatch(/SSIS deployment is running on PROD-SQL01/i)
    expect(longRuns.disconnectRefusal(winAuthConnection.id)).toMatch(/SSIS deployment/i)
    expect(longRuns.closeRefusal()).toMatch(/SSIS deployment/i)
    expect(setLongRuns).toHaveBeenLastCalledWith(expect.objectContaining({ total: 1, serverTotal: 1 }))

    handle.dispose()
    expect(longRuns.restartRefusal()).toBeUndefined()
    expect(setLongRuns).toHaveBeenLastCalledWith(expect.objectContaining({ total: 0, serverTotal: 0 }))
  })

  it('shows Error 27123 preflight banner on SQL-Auth box server, Pre-Deploy Diff, Tier B warnings, and Deploy & Watch jump', async () => {
    const listCatalog = vi.fn().mockImplementation(async ({ connectionId }: { connectionId: string }): Promise<SsisDiffDeployView> => ({
      catalogAvailable: true,
      authMode: connectionId === sqlAuthConnection.id ? 'sql' : 'integrated',
      engineEdition: 3,
      windowsAuthBlocked: connectionId === sqlAuthConnection.id,
      windowsAuthMessage: connectionId === sqlAuthConnection.id ? 'SSISDB on SQL Server needs Windows authentication for this.' : null,
      folders: [{ folderId: 1, name: 'Finance', projects: [{ projectId: 10, name: 'RetailDW', objectVersionLsn: 42, packageCount: 2 }] }],
      diff: null,
      warnings: []
    }))
    const onDiff = vi.fn().mockResolvedValue({
      catalogAvailable: true,
      authMode: 'integrated',
      engineEdition: 3,
      windowsAuthBlocked: false,
      folders: [{ folderId: 1, name: 'Finance', projects: [{ projectId: 10, name: 'RetailDW', objectVersionLsn: 42, packageCount: 2 }] }],
      diff: {
        isNewProject: false,
        remoteRevisionLsn: 42,
        addedCount: 1,
        removedCount: 0,
        modifiedCount: 1,
        unchangedCount: 0,
        items: [
          { category: 'package', name: 'DailyLoad.dtsx', change: 'modified', detail: 'Package logical XML updated' },
          { category: 'parameter', name: '$Project::ProxyPath', change: 'added', detail: 'Default: C:\\SSIS\\Proxies' }
        ]
      },
      warnings: ['Project includes 1 Tier B .NET Core proxy script(s) (net8.0). Ensure the target SQL Server / SSIS host has the matching .NET runtime installed.']
    } satisfies SsisDiffDeployView)
    const onBuild = vi.fn().mockResolvedValue({
      mode: 'ispac',
      projectId: sampleProject.id,
      projectName: 'RetailDW',
      artifactId: 'art-1',
      displayOutput: 'RetailDW/bin/Development/RetailDW.ispac',
      sizeBytes: 24576,
      sha256Hex: 'abcdef1234567890',
      protectionLevel: 'DontSaveSensitive',
      targetServerVersion: 'SQLServer2022',
      packageNames: ['DailyLoad.dtsx'],
      connectionManagerNames: ['WarehouseSql.conmgr'],
      projectParameterCount: 3,
      injectedScriptCount: 1,
      tierBScripts: [{ packageName: 'DailyLoad.dtsx', scriptName: 'FetchPartnerCsv', sourcePath: 'scripts/DailyLoad/FetchPartnerCsv', targetFramework: 'net8.0', deliveryMode: 'proxyPath', proxyPathParameter: '$Project::ProxyPath' }],
      hasProxyPathParameter: false,
      warnings: ['Project includes 1 Tier B .NET Core proxy script(s) (net8.0).']
    } satisfies SsisBuildIspacView)
    const onDeploy = vi.fn().mockResolvedValue({
      ok: true,
      folderName: 'Finance',
      projectName: 'RetailDW',
      operationId: 9001,
      folderCreated: false,
      ispacSizeBytes: 24576,
      elapsedMs: 145
    } satisfies SsisDeployProjectView)
    const onWatchOperations = vi.fn()
    const longRunDispose = vi.fn()
    const onBeginLongRun = vi.fn().mockReturnValue({ dispose: longRunDispose })
    const onClose = vi.fn()

    const host = mount(createElement(DeployModal, {
      projects: [sampleProject],
      connections: [sqlAuthConnection, winAuthConnection],
      onTrustWorkspace: vi.fn().mockResolvedValue(undefined),
      onBuild,
      onListCatalog: listCatalog,
      onDiff,
      onDeploy,
      onCancelRequest: vi.fn().mockResolvedValue(undefined),
      onBeginLongRun,
      onWatchOperations,
      onClose
    }))

    await act(async () => { await Promise.resolve() })
    // SQL-Auth connection is selected first -> Error 27123 banner visible & Deploy button disabled
    expect(host.textContent).toContain('Error 27123')
    expect(host.textContent).toContain('WINDOWS_AUTH_REQUIRED')
    const deployWatchBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Deploy & Watch in SSISDB Operations')) as HTMLButtonElement
    expect(deployWatchBtn.disabled).toBe(true)

    // Build .ispac is still allowed on SQL Auth and surfaces Tier B warning
    const buildBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Build .ispac')) as HTMLButtonElement
    expect(buildBtn.disabled).toBe(false)
    await act(async () => { buildBtn.click() })
    expect(onBuild).toHaveBeenCalled()
    expect(host.textContent).toContain('Tier B .NET Script Runtime Prerequisite')

    // Switch to Windows Auth connection -> Error 27123 clears, Diff runs, Deploy & Watch jumps to SSISDB Operations
    const connSelect = host.querySelector('#ssis-deploy-conn') as HTMLSelectElement
    await act(async () => {
      connSelect.value = winAuthConnection.id
      connSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => { await Promise.resolve() })
    expect(host.textContent).not.toContain('Error 27123')

    const diffBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Compare with SSISDB')) as HTMLButtonElement
    await act(async () => { diffBtn.click() })
    expect(onDiff).toHaveBeenCalled()
    expect(host.textContent).toContain('Revision LSN 42')
    expect(host.textContent).toContain('DailyLoad.dtsx')

    expect(deployWatchBtn.disabled).toBe(false)
    await act(async () => { deployWatchBtn.click() })
    expect(onBeginLongRun).toHaveBeenCalledWith(winAuthConnection.id, 'PROD-SQL01', expect.any(Function))
    expect(onDeploy).toHaveBeenCalled()
    expect(longRunDispose).toHaveBeenCalled()
    expect(onWatchOperations).toHaveBeenCalledWith(winAuthConnection.id)
    expect(onClose).toHaveBeenCalled()
  })

  it('renders ImportSsisdbModal for SSISDB catalog (27123-aware) and Local .ispac file import', async () => {
    const onListCatalog = vi.fn().mockResolvedValue({
      catalogAvailable: true,
      authMode: 'sql',
      engineEdition: 3,
      windowsAuthBlocked: true,
      windowsAuthMessage: 'SSISDB on SQL Server needs Windows authentication for this.',
      folders: [{ folderId: 1, name: 'Finance', projects: [{ projectId: 10, name: 'BillingSync', objectVersionLsn: 19, packageCount: 4 }] }],
      diff: null,
      warnings: []
    } satisfies SsisDiffDeployView)
    const onPickIspacFile = vi.fn().mockResolvedValue({ fileId: 'file-1', displayName: 'BillingSync.ispac', sizeBytes: 40960 })
    const onPickFolder = vi.fn().mockResolvedValue({ locationId: 'loc-9', displayPath: 'imported/BillingSync' })
    const onImport = vi.fn().mockResolvedValue({
      ok: true,
      projectName: 'BillingSync',
      displayDestination: 'imported/BillingSync',
      protectionLevel: 'DontSaveSensitive',
      targetServerVersion: 'SQLServer2022',
      importedPackages: ['Daily.dtsx'],
      importedConnectionManagers: [],
      projectParameterCount: 2,
      extractedScriptCount: 1,
      totalUncompressedBytes: 51200,
      elapsedMs: 42,
      warnings: []
    } satisfies SsisImportProjectView)
    const onClose = vi.fn()

    const host = mount(createElement(ImportSsisdbModal, {
      connections: [sqlAuthConnection],
      onListCatalog,
      onPickIspacFile,
      onPickFolder,
      onImport,
      onCancelRequest: vi.fn().mockResolvedValue(undefined),
      onClose
    }))

    await act(async () => { await Promise.resolve() })
    expect(host.textContent).toContain('Error 27123')
    expect(host.textContent).toContain('/SSISDB/Finance/BillingSync')

    // Switch to Local .ispac File, pick file & destination folder, submit
    const localTab = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Local .ispac File')) as HTMLButtonElement
    await act(async () => { localTab.click() })
    const browseIspac = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Browse .ispac')) as HTMLButtonElement
    await act(async () => { browseIspac.click() })
    const browseDest = [...host.querySelectorAll('button')].find(b => b.textContent === 'Browse...') as HTMLButtonElement
    await act(async () => { browseDest.click() })

    const importBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Import & Open Project')) as HTMLButtonElement
    expect(importBtn.disabled).toBe(false)
    await act(async () => { importBtn.click() })
    expect(onImport).toHaveBeenCalledWith(expect.objectContaining({
      source: 'localIspac',
      locationId: 'loc-9',
      ispacFileId: 'file-1',
      cleanGitMode: true,
      extractScripts: true,
      createSolution: true
    }))
    expect(onClose).toHaveBeenCalled()
  })
})
