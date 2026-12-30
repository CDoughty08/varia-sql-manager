// @vitest-environment happy-dom
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  findCatalogProjectInFolder,
  findCrossFolderProjectDuplicates,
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
import { defaultTierBTargetFramework } from '../src/shared/ssis-studio/scripts'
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
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'varia-pr5a-pick-')))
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

    await expect(coord.registerPickedIspacFile('\\\\attacker\\share\\evil.ispac')).rejects.toThrow(/UNC/i)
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
      warnings: [`Project includes 1 Tier B .NET Core proxy script(s) (${defaultTierBTargetFramework}). Ensure the target SQL Server / SSIS host has the matching .NET runtime installed.`]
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
      tierBScripts: [{ packageName: 'DailyLoad.dtsx', scriptName: 'FetchPartnerCsv', sourcePath: 'scripts/DailyLoad/FetchPartnerCsv', targetFramework: defaultTierBTargetFramework, deliveryMode: 'proxyPath', proxyPathParameter: '$Project::ProxyPath' }],
      hasProxyPathParameter: false,
      warnings: [`Project includes 1 Tier B .NET Core proxy script(s) (${defaultTierBTargetFramework}).`]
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
    expect(host.querySelector('.ssis-import-catalog-row [data-icon]')?.getAttribute('data-icon')).toBe('ssis-project')

    // Switch to Local .ispac File, pick file & destination folder, submit
    const localTab = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Local .ispac File')) as HTMLButtonElement
    await act(async () => { localTab.click() })
    const browseIspac = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Browse .ispac')) as HTMLButtonElement
    await act(async () => { browseIspac.click() })
    const browseDest = [...host.querySelectorAll('button')].find(b => b.textContent === 'Browse…') as HTMLButtonElement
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

  it('reuses matching built .ispac artifact on deployProject without double-building, and rebuilds on mismatch or missing file', async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'varia-pr5a-reuse-')))
    const ispacPath = join(dir, 'RetailDW.ispac')
    writeFileSync(ispacPath, 'PK\x03\x04dummy', 'utf8')
    try {
      const invokeBackend = vi.fn(async (method: string) => {
        if (method === 'ssisStudio.buildIspac') {
          return {
            mode: 'ispac',
            projectName: 'RetailDW',
            ispacPath,
            stagedBinDirectory: dir,
            sizeBytes: 1024,
            sha256Hex: 'abc',
            protectionLevel: 'DontSaveSensitive',
            targetServerVersion: 'SQLServer2022',
            packageNames: ['DailyLoad.dtsx'],
            connectionManagerNames: [],
            projectParameterCount: 1,
            injectedScriptCount: 0,
            tierBScripts: [],
            hasProxyPathParameter: false,
            warnings: []
          }
        }
        return {
          ok: true,
          operationId: 5001,
          folderName: 'Finance',
          projectName: 'RetailDW',
          folderCreated: false,
          ispacSizeBytes: 1024,
          elapsedMs: 50
        }
      })
      const fakeSession = {
        resolveConnectionProject: vi.fn().mockReturnValue({
          solutionSessionId: 'sess-1',
          projectId: 'proj-retail',
          projectName: 'RetailDW',
          projectKey: 'key-1',
          canonicalRoot: dir,
          canonicalPath: join(dir, 'RetailDW.dtproj'),
          isStandalone: false,
          packages: []
        }),
        resolvePickedFolder: vi.fn(),
        openFromDialogPath: vi.fn(),
        invokeBackend
      } as unknown as SsisStudioSessionService

      const coord = new SsisDeployCoordinator({
        session: fakeSession,
        trust: { isTrusted: vi.fn().mockResolvedValue(true) },
        providerOfConnection: () => 'sqlserver'
      })

      const built = await coord.buildIspac({
        projectId: 'proj-retail',
        mode: 'ispac',
        configuration: 'Development',
        protectionLevel: 'DontSaveSensitive'
      })
      expect(built.artifactId).toBeTruthy()
      expect(invokeBackend).toHaveBeenCalledTimes(1)

      // Matching deploy MUST reuse artifact without calling buildIspac a second time
      await coord.deployProject({
        connectionId: winAuthConnection.id,
        projectId: 'proj-retail',
        artifactId: built.artifactId,
        folderName: 'Finance',
        projectName: 'RetailDW',
        configuration: 'Development',
        protectionLevel: 'DontSaveSensitive'
      })
      expect(invokeBackend.mock.calls.filter(c => c[0] === 'ssisStudio.buildIspac')).toHaveLength(1)

      // Changing configuration MUST trigger a rebuild
      await coord.deployProject({
        connectionId: winAuthConnection.id,
        projectId: 'proj-retail',
        artifactId: built.artifactId,
        folderName: 'Finance',
        projectName: 'RetailDW',
        configuration: 'Release',
        protectionLevel: 'DontSaveSensitive'
      })
      expect(invokeBackend.mock.calls.filter(c => c[0] === 'ssisStudio.buildIspac')).toHaveLength(2)

      // Deleting the on-disk .ispac MUST trigger a rebuild
      rmSync(ispacPath, { force: true })
      await coord.deployProject({
        connectionId: winAuthConnection.id,
        projectId: 'proj-retail',
        artifactId: built.artifactId,
        folderName: 'Finance',
        projectName: 'RetailDW',
        configuration: 'Development',
        protectionLevel: 'DontSaveSensitive'
      })
      expect(invokeBackend.mock.calls.filter(c => c[0] === 'ssisStudio.buildIspac')).toHaveLength(3)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('cancels stale catalog loads on connection switch/unmount and invalidates buildResult & password on option changes', async () => {
    const resolvers: Array<(value: SsisDiffDeployView) => void> = []
    const onListCatalog = vi.fn(() => new Promise<SsisDiffDeployView>(resolve => { resolvers.push(resolve) }))
    const onCancelRequest = vi.fn().mockResolvedValue(undefined)
    const onBuild = vi.fn().mockResolvedValue({
      mode: 'ispac',
      projectId: 'proj-retail',
      projectName: 'RetailDW',
      artifactId: 'art-stale',
      displayOutput: 'RetailDW/bin/Development/RetailDW.ispac',
      sizeBytes: 2048,
      protectionLevel: 'DontSaveSensitive',
      targetServerVersion: 'SQLServer2022',
      packageNames: ['DailyLoad.dtsx'],
      connectionManagerNames: [],
      projectParameterCount: 1,
      injectedScriptCount: 0,
      tierBScripts: [],
      hasProxyPathParameter: false,
      warnings: []
    } satisfies SsisBuildIspacView)

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    const renderDeploy = (connections: readonly LiveConnection[]) => {
      act(() => {
        root.render(createElement(DeployModal, {
          projects: [sampleProject],
          connections,
          onBuild,
          onListCatalog,
          onDiff: vi.fn(),
          onDeploy: vi.fn(),
          onCancelRequest,
          onTrustWorkspace: vi.fn(),
          onBeginLongRun: vi.fn().mockReturnValue({ dispose: vi.fn() }),
          onWatchOperations: vi.fn(),
          onClose: vi.fn()
        }))
      })
    }

    renderDeploy([sqlAuthConnection, winAuthConnection])
    expect(onListCatalog).toHaveBeenCalledTimes(1)
    const firstReqId = (onListCatalog.mock.calls[0] as unknown as [{ requestId: string }])[0].requestId

    // Switch connection while first listCatalog is still pending: MUST cancel first request!
    const connSelect = host.querySelector('#ssis-deploy-conn') as HTMLSelectElement
    act(() => {
      connSelect.value = winAuthConnection.id
      connSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(onCancelRequest).toHaveBeenCalledWith(firstReqId)
    expect(onListCatalog).toHaveBeenCalledTimes(2)

    // Resolving the stale first promise MUST NOT overwrite the second connection's state
    await act(async () => {
      resolvers[0]!({
        catalogAvailable: true,
        authMode: 'sql',
        engineEdition: 3,
        windowsAuthBlocked: true,
        windowsAuthMessage: 'Stale 27123',
        folders: [{ folderId: 99, name: 'StaleFolder', projects: [] }],
        diff: null,
        warnings: []
      })
      await Promise.resolve()
    })
    expect(host.textContent).not.toContain('Stale 27123')

    // Resolve second connection cleanly
    await act(async () => {
      resolvers[1]!({
        catalogAvailable: true,
        authMode: 'integrated',
        engineEdition: 3,
        windowsAuthBlocked: false,
        folders: [{ folderId: 1, name: 'Finance', projects: [] }],
        diff: null,
        warnings: []
      })
      await Promise.resolve()
    })

    // Build .ispac, then change configuration -> buildResult banner MUST be invalidated
    const buildBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Build .ispac')) as HTMLButtonElement
    await act(async () => { buildBtn.click() })
    expect(host.textContent).toContain('Built RetailDW/bin/Development/RetailDW.ispac')

    const configSelect = host.querySelector('#ssis-deploy-config') as HTMLSelectElement
    act(() => {
      configSelect.value = 'Release'
      configSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(host.textContent).not.toContain('Built RetailDW/bin/Development/RetailDW.ispac')

    // Switch protection level to password mode, type password, then switch back -> password cleared!
    const protSelect = host.querySelector('#ssis-deploy-protection') as HTMLSelectElement
    act(() => {
      protSelect.value = 'EncryptSensitiveWithPassword'
      protSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const pwdInput = host.querySelector('#ssis-deploy-password') as HTMLInputElement
    expect(pwdInput).toBeTruthy()
    act(() => {
      pwdInput.value = 'TempSecret!1'
      pwdInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => {
      protSelect.value = 'DontSaveSensitive'
      protSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    act(() => {
      protSelect.value = 'EncryptSensitiveWithPassword'
      protSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect((host.querySelector('#ssis-deploy-password') as HTMLInputElement).value).toBe('')

    // Dropping all connections mid-load must reset phase cleanly (not stuck in 'catalog')
    renderDeploy([])
    expect(host.textContent).not.toContain('Reading SSISDB catalog')
  })

  it('ImportSsisdbModal cancels previous catalog load on connection switch and ignores stale responses', async () => {
    const resolvers: Array<(value: SsisDiffDeployView) => void> = []
    const onListCatalog = vi.fn(() => new Promise<SsisDiffDeployView>(resolve => { resolvers.push(resolve) }))
    const onCancelRequest = vi.fn().mockResolvedValue(undefined)

    const host = mount(createElement(ImportSsisdbModal, {
      connections: [sqlAuthConnection, winAuthConnection],
      onListCatalog,
      onPickIspacFile: vi.fn(),
      onPickFolder: vi.fn(),
      onImport: vi.fn(),
      onCancelRequest,
      onClose: vi.fn()
    }))

    expect(onListCatalog).toHaveBeenCalledTimes(1)
    const firstReqId = (onListCatalog.mock.calls[0] as unknown as [{ requestId: string }])[0].requestId

    const connSelect = host.querySelector('#ssis-import-conn') as HTMLSelectElement
    act(() => {
      connSelect.value = winAuthConnection.id
      connSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(onCancelRequest).toHaveBeenCalledWith(firstReqId)
    expect(onListCatalog).toHaveBeenCalledTimes(2)

    await act(async () => {
      resolvers[0]!({
        catalogAvailable: true,
        authMode: 'sql',
        engineEdition: 3,
        windowsAuthBlocked: true,
        folders: [{ folderId: 1, name: 'OldFolder', projects: [{ projectId: 1, name: 'StaleProj', objectVersionLsn: 1, packageCount: 1 }] }],
        diff: null,
        warnings: []
      })
      await Promise.resolve()
    })
    expect(host.textContent).not.toContain('StaleProj')

    await act(async () => {
      resolvers[1]!({
        catalogAvailable: true,
        authMode: 'integrated',
        engineEdition: 3,
        windowsAuthBlocked: false,
        folders: [{ folderId: 2, name: 'LiveFolder', projects: [{ projectId: 2, name: 'FreshProj', objectVersionLsn: 5, packageCount: 2 }] }],
        diff: null,
        warnings: []
      })
      await Promise.resolve()
    })
    expect(host.textContent).toContain('/SSISDB/LiveFolder/FreshProj')
  })

  it('finds cross-folder duplicate projects case-insensitively and renders DeployModal pickers, + Create new folder, Browse Catalog, and one-click Switch', async () => {
    const folders = [
      {
        folderId: 1,
        name: 'Staging',
        projects: [
          { projectId: 11, name: 'MarketingEtl', objectVersionLsn: 7, packageCount: 3 },
          { projectId: 12, name: 'InventorySync', objectVersionLsn: 12, packageCount: 2 }
        ]
      },
      {
        folderId: 2,
        name: 'Legacy',
        projects: [
          { projectId: 21, name: 'RetailDW', objectVersionLsn: 19, packageCount: 5 }
        ]
      },
      {
        folderId: 3,
        name: 'Archive',
        projects: [
          { projectId: 31, name: 'retaildw', objectVersionLsn: 4, packageCount: 1 }
        ]
      }
    ]

    // Pure helper unit assertions
    const dups = findCrossFolderProjectDuplicates(folders, 'Staging', 'RETAILDW')
    expect(dups.map(d => [d.folderName, d.objectVersionLsn])).toEqual([
      ['Archive', 4],
      ['Legacy', 19]
    ])
    expect(findCrossFolderProjectDuplicates(folders, 'Legacy', 'RetailDW').map(d => d.folderName)).toEqual(['Archive'])
    expect(findCrossFolderProjectDuplicates(folders, 'Staging', '   ')).toEqual([])
    expect(findCatalogProjectInFolder(folders, 'legacy', 'retaildw')?.objectVersionLsn).toBe(19)
    expect(findCatalogProjectInFolder(folders, 'Staging', 'RetailDW')).toBeUndefined()

    const onListCatalog = vi.fn().mockResolvedValue({
      catalogAvailable: true,
      authMode: 'integrated',
      engineEdition: 3,
      windowsAuthBlocked: false,
      folders,
      diff: null,
      warnings: []
    } satisfies SsisDiffDeployView)

    const host = mount(createElement(DeployModal, {
      projects: [sampleProject],
      connections: [winAuthConnection],
      onTrustWorkspace: vi.fn().mockResolvedValue(undefined),
      onBuild: vi.fn(),
      onListCatalog,
      onDiff: vi.fn(),
      onDeploy: vi.fn(),
      onCancelRequest: vi.fn().mockResolvedValue(undefined),
      onClose: vi.fn()
    }))

    await act(async () => { await Promise.resolve() })

    // Folder picker defaults to Staging (2 projects), project defaults to local RetailDW -> New project badge + Cross-Folder Duplicate Warning!
    const folderSelect = host.querySelector('#ssis-deploy-folder') as HTMLSelectElement
    expect(folderSelect.tagName).toBe('SELECT')
    expect(folderSelect.textContent).toContain('Staging (2 projects)')
    expect(folderSelect.textContent).toContain('Legacy (1 project)')
    expect(folderSelect.textContent).toContain('+ Create new folder')
    expect(host.textContent).toContain('New project')
    expect(host.textContent).toContain('Project Already Exists in Another SSISDB Folder')
    expect(host.textContent).toContain('/SSISDB/Legacy')
    expect(host.textContent).toContain('LSN 19')

    // One-click Switch to /SSISDB/Legacy updates folder & project, switches badge to Updates LSN 19, and removes Legacy from warning!
    const switchLegacyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Switch to /SSISDB/Legacy')) as HTMLButtonElement
    expect(switchLegacyBtn).toBeDefined()
    await act(async () => { switchLegacyBtn.click() })
    expect((host.querySelector('#ssis-deploy-folder') as HTMLSelectElement).value).toBe('Legacy')
    expect((host.querySelector('#ssis-deploy-target-project') as HTMLSelectElement).value).toBe('RetailDW')
    expect(host.textContent).toContain('Updates LSN 19')
    expect([...host.querySelectorAll('button')].some(b => b.textContent?.includes('Switch to /SSISDB/Legacy'))).toBe(false)

    // Expand Browse Catalog, filter by "Inventory", and click InventorySync -> selects Staging / InventorySync & clears duplicate warning!
    const browseBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Browse Catalog')) as HTMLButtonElement
    await act(async () => { browseBtn.click() })
    const filterInput = host.querySelector('input[aria-label="Filter SSISDB folders and projects"]') as HTMLInputElement
    expect(filterInput).toBeTruthy()
    await act(async () => {
      filterInput.value = 'Inventory'
      filterInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const invOption = [...host.querySelectorAll('.ssis-deploy-catalog-project')].find(el => el.textContent?.includes('InventorySync')) as HTMLButtonElement
    expect(invOption).toBeDefined()
    expect(host.querySelector('.ssis-deploy-catalog-tree')?.getAttribute('role')).toBe('list')
    await act(async () => { invOption.click() })
    expect((host.querySelector('#ssis-deploy-folder') as HTMLSelectElement).value).toBe('Staging')
    expect((host.querySelector('#ssis-deploy-target-project') as HTMLSelectElement).value).toBe('InventorySync')
    expect(host.textContent).toContain('Updates LSN 12')
    expect(host.textContent).not.toContain('Project Already Exists in Another SSISDB Folder')

    // Switching project picker to + New project name... focuses #ssis-deploy-new-project after commit!
    const projectSelect = host.querySelector('#ssis-deploy-target-project') as HTMLSelectElement
    await act(async () => {
      projectSelect.value = '__varia_new_project_name__'
      projectSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const newProjectInput = host.querySelector('#ssis-deploy-new-project') as HTMLInputElement
    expect(newProjectInput).toBeTruthy()
    expect(document.activeElement).toBe(newProjectInput)

    // Uncheck createFolderIfMissing, then choose + Create new folder... -> reveals & focuses #ssis-deploy-new-folder AND re-checks createFolderIfMissing!
    const createFolderCheckbox = host.querySelector('input[type="checkbox"]') as HTMLInputElement
    await act(async () => { createFolderCheckbox.click() })
    expect(createFolderCheckbox.checked).toBe(false)
    await act(async () => {
      folderSelect.value = '__varia_create_new_folder__'
      folderSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const newFolderInput = host.querySelector('#ssis-deploy-new-folder') as HTMLInputElement
    expect(newFolderInput).toBeTruthy()
    expect(document.activeElement).toBe(newFolderInput)
    expect(createFolderCheckbox.checked).toBe(true)
  })

  it('clears Tier B runtime prerequisite warning when all Tier B scripts are Self-Contained (win-x64), labels non-ProxyPath warnings accurately, and avoids duplicate runtime copy', async () => {
    const onBuild = vi.fn()
      .mockResolvedValueOnce({
        mode: 'ispac',
        projectId: sampleProject.id,
        projectName: 'RetailDW',
        artifactId: 'art-sc-1',
        displayOutput: 'RetailDW/bin/Development/RetailDW.ispac',
        sizeBytes: 32768,
        sha256Hex: '1234567890abcdef',
        protectionLevel: 'DontSaveSensitive',
        targetServerVersion: 'SQLServer2022',
        packageNames: ['DailyLoad.dtsx'],
        connectionManagerNames: [],
        projectParameterCount: 2,
        injectedScriptCount: 1,
        tierBScripts: [{
          packageName: 'DailyLoad.dtsx',
          scriptName: 'FetchPartnerCsv',
          sourcePath: 'scripts/DailyLoad/FetchPartnerCsv',
          targetFramework: defaultTierBTargetFramework,
          deliveryMode: 'proxyPath',
          proxyPathParameter: '$Project::ProxyPath',
          runtimeDeployment: 'selfContained'
        }],
        hasProxyPathParameter: false,
        warnings: ['One or more Tier B scripts use ProxyPath delivery mode, but $Project::ProxyPath is not defined in Project.params.']
      } satisfies SsisBuildIspacView)
      .mockResolvedValueOnce({
        mode: 'ispac',
        projectId: sampleProject.id,
        projectName: 'RetailDW',
        artifactId: 'art-sc-2',
        displayOutput: 'RetailDW/bin/Development/RetailDW.ispac',
        sizeBytes: 32768,
        sha256Hex: '1234567890abcdef',
        protectionLevel: 'DontSaveSensitive',
        targetServerVersion: 'SQLServer2022',
        packageNames: ['DailyLoad.dtsx'],
        connectionManagerNames: [],
        projectParameterCount: 2,
        injectedScriptCount: 1,
        tierBScripts: [{
          packageName: 'DailyLoad.dtsx',
          scriptName: 'FetchPartnerCsv',
          sourcePath: 'scripts/DailyLoad/FetchPartnerCsv',
          targetFramework: defaultTierBTargetFramework,
          deliveryMode: 'verifiedCache',
          proxyPathParameter: '$Project::ProxyPath',
          runtimeDeployment: 'selfContained'
        }],
        hasProxyPathParameter: true,
        warnings: ['Project connection manager Missing.conmgr was not found on disk.']
      } satisfies SsisBuildIspacView)
      .mockResolvedValueOnce({
        mode: 'ispac',
        projectId: sampleProject.id,
        projectName: 'RetailDW',
        artifactId: 'art-fd-1',
        displayOutput: 'RetailDW/bin/Development/RetailDW.ispac',
        sizeBytes: 24576,
        sha256Hex: '1234567890abcdef',
        protectionLevel: 'DontSaveSensitive',
        targetServerVersion: 'SQLServer2022',
        packageNames: ['DailyLoad.dtsx'],
        connectionManagerNames: [],
        projectParameterCount: 2,
        injectedScriptCount: 1,
        tierBScripts: [{
          packageName: 'DailyLoad.dtsx',
          scriptName: 'FetchPartnerCsv',
          sourcePath: 'scripts/DailyLoad/FetchPartnerCsv',
          targetFramework: 'net10.0',
          deliveryMode: 'verifiedCache',
          proxyPathParameter: '$Project::ProxyPath',
          runtimeDeployment: 'frameworkDependent'
        }],
        hasProxyPathParameter: true,
        warnings: ['Project includes 1 Tier B .NET Core proxy script(s) (net10.0). Ensure the target SQL Server / SSIS host has the matching .NET runtime installed, or switch scripts to Self-Contained (win-x64) in Script Editor.']
      } satisfies SsisBuildIspacView)

    const host = mount(createElement(DeployModal, {
      projects: [sampleProject],
      connections: [winAuthConnection],
      onTrustWorkspace: vi.fn().mockResolvedValue(undefined),
      onBuild,
      onListCatalog: vi.fn().mockResolvedValue({
        catalogAvailable: true,
        authMode: 'integrated',
        engineEdition: 3,
        windowsAuthBlocked: false,
        folders: [{ folderId: 1, name: 'Finance', projects: [] }],
        diff: null,
        warnings: []
      } satisfies SsisDiffDeployView),
      onDiff: vi.fn(),
      onDeploy: vi.fn(),
      onCancelRequest: vi.fn().mockResolvedValue(undefined),
      onClose: vi.fn()
    }))

    await act(async () => { await Promise.resolve() })
    const buildBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Build .ispac')) as HTMLButtonElement
    await act(async () => { buildBtn.click() })

    expect(host.textContent).not.toContain('Tier B .NET Script Runtime Prerequisite')
    expect(host.textContent).toContain('Tier B Self-Contained (win-x64) — no .NET runtime required on the target SQL Server host')
    expect(host.textContent).toContain('Tier B ProxyPath Configuration Notice')
    expect(host.textContent).toContain('$Project::ProxyPath is not defined in Project.params')

    // Non-ProxyPath warnings in Self-Contained mode use generic "Build & Deployment Warnings" heading, not ProxyPath notice.
    await act(async () => { buildBtn.click() })
    expect(host.textContent).not.toContain('Tier B ProxyPath Configuration Notice')
    expect(host.textContent).toContain('Build & Deployment Warnings')
    expect(host.textContent).toContain('Missing.conmgr was not found on disk')

    // Framework-dependent Tier B banner formats runtime label dynamically (net10.0 -> .NET 10) and strips duplicate IspacBuilder runtime sentence.
    await act(async () => { buildBtn.click() })
    expect(host.textContent).toContain('Tier B .NET Script Runtime Prerequisite')
    expect(host.textContent).toContain('without installing .NET 10 on the SQL Server host')
    expect(host.textContent).not.toContain('Ensure the target SQL Server / SSIS host has the matching .NET runtime installed')
  })

  it('ImportSsisdbModal allows switching to Local .ispac & closing/Escaping during catalog probe, handles cancelActive failure, filters projects, and excludes non-live connections', async () => {
    const neverResolving = vi.fn(() => new Promise<SsisDiffDeployView>(() => {}))
    const onCancelRequest = vi.fn().mockRejectedValueOnce(new Error('Cancel IPC timed out')).mockResolvedValue(undefined)
    const onClose = vi.fn()

    const disconnectingConn: LiveConnection = {
      ...winAuthConnection,
      id: '33333333-3333-4333-8333-333333333333',
      displayName: 'DISCONNECTING-SQL',
      lifecycle: { state: 'disconnecting', handle: { id: '33333333-3333-4333-8333-333333333333', generation: 1 }, attemptId: 'att-1' }
    }

    const host = mount(createElement(ImportSsisdbModal, {
      connections: [disconnectingConn, sqlAuthConnection],
      onListCatalog: neverResolving,
      onPickIspacFile: vi.fn(),
      onPickFolder: vi.fn(),
      onImport: vi.fn(),
      onCancelRequest,
      onClose
    }))

    // Non-live disconnecting connection filtered out via isLiveConnection
    const connSelect = host.querySelector('#ssis-import-conn') as HTMLSelectElement
    expect([...connSelect.options].map(o => o.value)).toEqual([sqlAuthConnection.id])
    expect(neverResolving).toHaveBeenCalledTimes(1)
    const pendingReqId = (neverResolving.mock.calls[0] as unknown as [{ requestId: string }])[0].requestId

    // Clicking Cancel in progress bar wraps cancelActive in try/catch and surfaces error cleanly
    const progressCancelBtn = host.querySelector('.ssis-deploy-progress button') as HTMLButtonElement
    expect(progressCancelBtn).toBeTruthy()
    await act(async () => { progressCancelBtn.click() })
    expect(host.textContent).toContain('Cancel IPC timed out')

    // Local .ispac tab and footer Cancel are NOT disabled during phase === 'catalog'
    const localTab = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Local .ispac File')) as HTMLButtonElement
    expect(localTab.disabled).toBe(false)
    const footerCancel = host.querySelector('.ssis-deploy-footer button[type="button"]') as HTMLButtonElement
    expect(footerCancel.disabled).toBe(false)

    // Switching to Local .ispac File cancels pending catalog probe and switches immediately
    await act(async () => { localTab.click() })
    expect(onCancelRequest).toHaveBeenCalledWith(pendingReqId)
    expect(host.querySelector('#ssis-import-file')).toBeTruthy()

    // Switch back to SSISDB (starts a new pending catalog probe), then press Escape -> cancels probe & closes!
    const ssisdbTab = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('SSISDB Catalog')) as HTMLButtonElement
    await act(async () => { ssisdbTab.click() })
    expect(neverResolving).toHaveBeenCalledTimes(2)
    const secondReqId = (neverResolving.mock.calls[1] as unknown as [{ requestId: string }])[0].requestId

    const form = host.querySelector('form')!
    await act(async () => {
      form.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onCancelRequest).toHaveBeenCalledWith(secondReqId)
    expect(onClose).toHaveBeenCalledTimes(1)

    // Search filter filters SSISDB folders/projects cleanly
    const onListLoaded = vi.fn().mockResolvedValue({
      catalogAvailable: true,
      authMode: 'integrated',
      engineEdition: 3,
      windowsAuthBlocked: false,
      folders: [
        { folderId: 1, name: 'Finance', projects: [{ projectId: 10, name: 'BillingSync', objectVersionLsn: 1, packageCount: 2 }] },
        { folderId: 2, name: 'Operations', projects: [{ projectId: 20, name: 'WarehouseEtl', objectVersionLsn: 3, packageCount: 5 }] }
      ],
      diff: null,
      warnings: []
    } satisfies SsisDiffDeployView)
    const host2 = mount(createElement(ImportSsisdbModal, {
      connections: [winAuthConnection],
      onListCatalog: onListLoaded,
      onPickIspacFile: vi.fn(),
      onPickFolder: vi.fn(),
      onImport: vi.fn(),
      onCancelRequest: vi.fn().mockResolvedValue(undefined),
      onClose: vi.fn()
    }))
    await act(async () => { await Promise.resolve() })
    const searchInput = host2.querySelector<HTMLInputElement>('input[aria-label="Filter SSISDB folders and projects"]')!
    expect(searchInput).toBeTruthy()
    const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setVal.call(searchInput, 'Warehouse')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(host2.textContent).toContain('/SSISDB/Operations/WarehouseEtl')
    expect(host2.textContent).not.toContain('/SSISDB/Finance/BillingSync')
    expect(host2.textContent).toContain('1 of 2 projects')
  })

  it('DeployModal filters non-live connections, allows folder collapse with filtered counts during search, catches cancelActive errors, and refreshes catalog + clears password after Deploy Only', async () => {
    const folders = [
      { folderId: 1, name: 'Staging', projects: [{ projectId: 11, name: 'InventorySync', objectVersionLsn: 12, packageCount: 2 }] },
      { folderId: 2, name: 'Finance', projects: [{ projectId: 21, name: 'RetailDW', objectVersionLsn: 19, packageCount: 5 }] }
    ]
    const onListCatalog = vi.fn()
      .mockResolvedValueOnce({
        catalogAvailable: true,
        authMode: 'integrated',
        engineEdition: 3,
        windowsAuthBlocked: false,
        folders,
        diff: null,
        warnings: []
      } satisfies SsisDiffDeployView)
      .mockResolvedValueOnce({
        catalogAvailable: true,
        authMode: 'integrated',
        engineEdition: 3,
        windowsAuthBlocked: false,
        folders: [
          ...folders.slice(0, 1),
          { folderId: 2, name: 'Finance', projects: [{ projectId: 21, name: 'RetailDW', objectVersionLsn: 20, packageCount: 5 }] }
        ],
        diff: null,
        warnings: []
      } satisfies SsisDiffDeployView)

    const onDeploy = vi.fn().mockResolvedValue({
      ok: true,
      folderName: 'Finance',
      projectName: 'RetailDW',
      operationId: 9002,
      folderCreated: false,
      ispacSizeBytes: 8192,
      elapsedMs: 55
    } satisfies SsisDeployProjectView)
    const onCancelRequest = vi.fn().mockRejectedValue(new Error('Cancel failed cleanly'))

    const disconnectingConn: LiveConnection = {
      ...sqlAuthConnection,
      id: '44444444-4444-4444-8444-444444444444',
      displayName: 'STALE-CONN',
      lifecycle: { state: 'disconnecting', handle: { id: '44444444-4444-4444-8444-444444444444', generation: 1 }, attemptId: 'att-2' }
    }

    const host = mount(createElement(DeployModal, {
      projects: [sampleProject],
      connections: [disconnectingConn, winAuthConnection],
      onTrustWorkspace: vi.fn().mockResolvedValue(undefined),
      onBuild: vi.fn(),
      onListCatalog,
      onDiff: vi.fn(() => new Promise<SsisDiffDeployView>(() => {})),
      onDeploy,
      onCancelRequest,
      onClose: vi.fn()
    }))

    await act(async () => { await Promise.resolve() })

    // Only live connection is listed
    const connSelect = host.querySelector('#ssis-deploy-conn') as HTMLSelectElement
    expect([...connSelect.options].map(o => o.value)).toEqual([winAuthConnection.id])

    // Browse Catalog search shows filtered counts AND allows collapsing/expanding folders during search
    const browseBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Browse Catalog')) as HTMLButtonElement
    await act(async () => { browseBtn.click() })
    const filterInput = host.querySelector<HTMLInputElement>('input[aria-label="Filter SSISDB folders and projects"]')!
    const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setVal.call(filterInput, 'Inventory')
      filterInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(host.textContent).toContain('1 of 2 folders')
    expect(host.textContent).toContain('1 of 2 projects')
    expect(host.textContent).toContain('InventorySync')

    const collapseBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Collapse Staging"]')!
    expect(collapseBtn).toBeTruthy()
    await act(async () => { collapseBtn.click() })
    expect(host.querySelector('button[aria-label="Expand Staging"]')).toBeTruthy()
    expect(host.querySelector('.ssis-deploy-catalog-project')).toBeNull()

    // Close browse panel, set password protection + password, click Deploy Only -> clears password & refreshes catalog!
    await act(async () => { browseBtn.click() })
    const protSelect = host.querySelector('#ssis-deploy-protection') as HTMLSelectElement
    await act(async () => {
      protSelect.value = 'EncryptSensitiveWithPassword'
      protSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const pwdInput = host.querySelector<HTMLInputElement>('#ssis-deploy-password')!
    await act(async () => {
      setVal.call(pwdInput, 'DeploySecret!99')
      pwdInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(pwdInput.value).toBe('DeploySecret!99')

    const deployOnlyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Deploy Only')) as HTMLButtonElement
    await act(async () => {
      deployOnlyBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onDeploy).toHaveBeenCalledTimes(1)
    expect((host.querySelector('#ssis-deploy-password') as HTMLInputElement).value).toBe('')
    expect(onListCatalog).toHaveBeenCalledTimes(2)
    expect(host.textContent).toContain('LSN 20')

    // cancelActive catches rejections instead of unhandled promise rejection
    const diffBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Compare with SSISDB')) as HTMLButtonElement
    await act(async () => { diffBtn.click() })
    const cancelOpBtn = host.querySelector('.ssis-deploy-progress button') as HTMLButtonElement
    expect(cancelOpBtn).toBeTruthy()
    await act(async () => { cancelOpBtn.click() })
    expect(onCancelRequest).toHaveBeenCalledTimes(1)
    expect(host.textContent).toContain('Cancel failed cleanly')
  })
})
