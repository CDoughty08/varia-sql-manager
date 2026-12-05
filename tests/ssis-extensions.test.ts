// @vitest-environment happy-dom
import { resolve } from 'node:path'
import { spawn as nodeSpawn } from 'node:child_process'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { methodPolicies } from '../src/shared/ipc/methods'
import { ssisHostMethods, ssisHostSensitiveMethods } from '../src/shared/ssis-host/methods'
import {
  parseExtensionComponentDragPayload,
  parseExtensionTaskDragPayload,
  ssisListExtensionsSchema,
  type SsisExtensionComponentView,
  type SsisExtensionsCatalogResult,
  type SsisExtensionTaskView
} from '../src/shared/ssis-studio/extensions'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import { SsisHostExtensionsClient, SsisHostSupervisor, type SsisHostSpawnSpec } from '../src/main/ssis-host'
import { registerSsisStudioExtensionsIpc, SsisExtensionsService } from '../src/main/ssis-studio/extensions'
import { addExtensionTaskFromToolbox, type GraphScopeState } from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import { addDataFlowExtensionFromToolbox, toComponentEdits, type DataFlowModelState } from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import Toolbox from '../src/renderer/src/ssis-studio/canvas/Toolbox'
import DataFlowToolbox from '../src/renderer/src/ssis-studio/canvas/DataFlowToolbox'

const mockScript = resolve('tests/fixtures/ssis-host-mock.mjs')

function mockSpec(mode = 'ok'): SsisHostSpawnSpec {
  return {
    command: process.execPath,
    args: ['--disable-warning=ExperimentalWarning', mockScript, mode],
    cwd: process.cwd(),
    packaged: false
  }
}

const supervisors: SsisHostSupervisor[] = []
function track(supervisor: SsisHostSupervisor): SsisHostSupervisor {
  supervisors.push(supervisor)
  return supervisor
}

const cleanups: (() => void)[] = []
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(async () => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.innerHTML = ''
  await Promise.all(supervisors.splice(0).map(s => s.stop()))
  vi.restoreAllMocks()
})

function mount(element: ReturnType<typeof createElement>): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => { root.render(element) })
  cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
  return host
}

const sampleTaskExtension: SsisExtensionTaskView = {
  id: 'ext-ff-task',
  name: 'Flexible File Task',
  creationName: 'Microsoft.SqlServer.IntegrationService.ExtensibleFileTask.ExtensibleFileTask, Microsoft.SqlServer.IntegrationService.Cloud.ExtensibleFileTask, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35',
  description: 'Performs file system operations on Azure Blob Storage and ADLS Gen2.',
  uiTypeName: 'Microsoft.SqlServer.IntegrationService.ExtensibleFileTask.UI.ExtensibleFileTaskUI, Microsoft.SqlServer.IntegrationService.Cloud.ExtensibleFileTask.UI, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35',
  isThirdParty: true,
  vendor: 'Azure Feature Pack'
}

const sampleComponentExtensions: readonly SsisExtensionComponentView[] = [
  {
    id: 'ext-ff-src',
    name: 'Flexible File Source',
    creationName: 'Microsoft.SqlServer.IntegrationService.ExtensibleFileComponents.Source.ExtensibleFileSource, Microsoft.SqlServer.IntegrationService.Cloud.ExtensibleFileComponents, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35',
    role: 'source',
    description: 'Extracts data from Text, Avro, Orc, and Parquet files in Azure Storage.',
    uiTypeName: 'Microsoft.SqlServer.IntegrationService.ExtensibleFileComponents.UI.ExtensibleFileSrcUI, Microsoft.SqlServer.IntegrationService.Cloud.ExtensibleFileComponents.UI, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35',
    isThirdParty: true,
    vendor: 'Azure Feature Pack'
  },
  {
    id: 'ext-az-dest',
    name: 'Azure Blob Destination',
    creationName: 'Microsoft.SqlServer.IntegrationService.CloudComponents.Destination.AzBlobDest, Microsoft.SqlServer.IntegrationService.CloudComponents, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35',
    role: 'destination',
    description: 'Loads data into a blob in Azure Storage.',
    uiTypeName: 'Microsoft.SqlServer.IntegrationService.CloudComponents.UI.AzureBlob.AzBlobDestnUI, Microsoft.SqlServer.IntegrationService.CloudComponents.UI, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35',
    isThirdParty: true,
    vendor: 'Azure Feature Pack'
  }
]

const sampleCatalog: SsisExtensionsCatalogResult = {
  supported: true,
  installed: true,
  band: '17.0',
  sqlVersion: '2025',
  tasks: [sampleTaskExtension],
  components: sampleComponentExtensions,
  connections: [
    {
      id: 'ext-az-cm',
      name: 'SSIS Connection Manager for Azure Storage',
      creationName: 'Microsoft.SqlServer.IntegrationService.CloudConnections.AzureStorageCM.AzureStorageConnMgr, Microsoft.SqlServer.IntegrationService.CloudConnections, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35',
      connectionType: 'AzureStorage',
      isThirdParty: true,
      vendor: 'Azure Feature Pack'
    }
  ],
  truncated: false,
  cached: false
}

describe('PR 3C-5 — Installed 3rd-Party SSIS Extension Discovery & Toolbox', () => {
  it('registers ssisHost.extensions.list strictly in ssis-host methods (never Varia.Backend IPC)', () => {
    expect(ssisHostMethods).toContain('ssisHost.extensions.list')
    expect(ssisHostSensitiveMethods).not.toContain('ssisHost.extensions.list')
    expect(Object.hasOwn(methodPolicies, 'ssisHost.extensions.list')).toBe(false)
  })

  it('returns clean { supported: false } on non-Windows without spawning Varia.SsisHost', async () => {
    for (const platform of ['linux', 'darwin'] as const) {
      const host = track(new SsisHostSupervisor(undefined, { platform }))
      const client = new SsisHostExtensionsClient({ host })
      const service = new SsisExtensionsService({ client })

      const result = await service.list()
      expect(result.supported).toBe(false)
      expect(result.installed).toBe(false)
      expect(result.reason).toBe('windows-only')
      expect(result.tasks).toEqual([])
      expect(result.components).toEqual([])
      expect(result.connections).toEqual([])
    }
  })

  it('honors 0 MB Standby idle guarantee, discovers extensions over Protocol v2, caches per band, and falls back to installed band', async () => {
    let spawns = 0
    const host = track(new SsisHostSupervisor(mockSpec('only-17'), {
      platform: 'win32',
      spawn: ((...args: Parameters<typeof nodeSpawn>) => {
        spawns++
        return nodeSpawn(...args)
      }) as typeof nodeSpawn
    }))
    const client = new SsisHostExtensionsClient({ host })
    const service = new SsisExtensionsService({
      client,
      getWorkspace: () => ({
        kind: 'solution',
        name: 'Demo',
        displayLocation: 'C:\\Demo',
        trusted: true,
        projects: [{
          id: '11111111-1111-4111-8111-111111111111',
          name: 'AzProj',
          projectKey: '11111111-1111-4111-8111-111111111111',
          relativePath: 'AzProj.dtproj',
          isExternal: false,
          trusted: true,
          state: 'loaded',
          vaultUnlocked: false,
          startup: true,
          deploymentModel: 'Project',
          targetServerVersion: 'SQLServer2022',
          protectionLevel: 'DontSaveSensitive',
          requiresPassword: false,
          hasProjectParams: false,
          projectParamCount: 0,
          sensitiveParamCount: 0,
          packages: [],
          connectionManagers: [],
          externalScripts: [],
          variaLayouts: []
        }],
        vaultAvailable: true,
        hostState: { supported: true, status: 'standby' }
      })
    })

    // Constructing client & service MUST NOT spawn Varia.SsisHost (0 MB Standby guarantee).
    expect(spawns).toBe(0)
    expect(host.state).toEqual({ status: 'standby' })

    // Project targets SQLServer2022 (16.0), mock only has 17.0 -> service falls back cleanly to 17.0!
    const first = await service.list({ projectId: '11111111-1111-4111-8111-111111111111' })
    expect(spawns).toBeGreaterThanOrEqual(1)
    expect(first.supported).toBe(true)
    expect(first.installed).toBe(true)
    expect(first.band).toBe('17.0')
    expect(first.sqlVersion).toBe('2025')
    expect(first.cached).toBe(false)
    expect(first.tasks.map(t => t.name)).toContain('Flexible File Task')
    expect(first.components.map(c => c.name)).toContain('Flexible File Source')
    expect(first.connections.map(c => c.connectionType)).toContain('AzureStorage')

    // Second call for band 17.0 hits the session cache immediately!
    const second = await service.list({ targetBand: '17.0' })
    expect(second.installed).toBe(true)
    expect(second.cached).toBe(false) // key '17.0:ext' populated now
    const third = await service.list({ targetBand: '17.0' })
    expect(third.cached).toBe(true)

    // forceRefresh bypasses cache
    const refreshed = await service.list({ targetBand: '17.0', forceRefresh: true })
    expect(refreshed.cached).toBe(false)
  })

  it('enforces trusted(event) and strict zod validation on varia:ssis-studio-list-extensions IPC', async () => {
    const handlers = new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>()
    const client = new SsisHostExtensionsClient({
      host: {
        supported: true,
        request: vi.fn(async () => ({
          supported: true as const,
          installed: true,
          band: '17.0' as const,
          sqlVersion: '2025' as const,
          tasks: [sampleTaskExtension],
          components: sampleComponentExtensions,
          connections: [],
          truncated: false
        }))
      }
    })
    const extensions = new SsisExtensionsService({ client })
    let allow = false
    registerSsisStudioExtensionsIpc({
      ipcMain: { handle: (ch, fn) => { handlers.set(ch, fn as (e: unknown, a: unknown) => Promise<unknown>) } },
      trusted: () => allow,
      extensions
    })

    const handler = handlers.get('varia:ssis-studio-list-extensions')!
    expect(handler).toBeDefined()

    // Untrusted sender rejected
    const untrusted = await handler({}, {}) as { ok: boolean; error?: string }
    expect(untrusted.ok).toBe(false)

    // Trusted sender with invalid band rejected by strict zod
    allow = true
    const badBand = await handler({}, { targetBand: '14.0' }) as { ok: boolean }
    expect(badBand.ok).toBe(false)
    expect(() => ssisListExtensionsSchema.parse({ unexpected: true })).toThrow()

    // Valid trusted call succeeds
    const okRes = await handler({}, { targetBand: '17.0' }) as { ok: boolean; value?: SsisExtensionsCatalogResult }
    expect(okRes.ok).toBe(true)
    expect(okRes.value?.tasks[0]?.name).toBe('Flexible File Task')
  })

  it('inserts discovered 3rd-party Control Flow tasks & Data Flow components with creationName, description, uiTypeName, and ManagedComponentHost wrapping', () => {
    const cfState: GraphScopeState = {
      executables: [],
      precedenceConstraints: [],
      layout: { nodes: {}, annotations: [] }
    }
    const cfRes = addExtensionTaskFromToolbox(cfState, sampleTaskExtension, { x: 180, y: 90 }, null, 'Package')
    expect(cfRes.created.objectName).toBe('Flexible File Task')
    expect(cfRes.created.creationName).toBe(sampleTaskExtension.creationName)
    expect(cfRes.created.executableType).toBe(sampleTaskExtension.creationName)
    expect(cfRes.created.description).toBe(sampleTaskExtension.description)
    expect(cfRes.created.uiTypeName).toBe(sampleTaskExtension.uiTypeName)
    expect(cfRes.state.layout.nodes[cfRes.created.refId]).toMatchObject({ x: 180, y: 90 })

    // Second insert deduplicates name cleanly
    const cfRes2 = addExtensionTaskFromToolbox(cfRes.state, sampleTaskExtension, { x: 220, y: 140 }, null, 'Package')
    expect(cfRes2.created.objectName).toBe('Flexible File Task 1')

    // Data Flow managed component wraps cleanly in Microsoft.ManagedComponentHost + UserComponentTypeName
    const dfState: DataFlowModelState = {
      components: [],
      paths: [],
      layout: { nodes: {}, annotations: [] }
    }
    const dfRes = addDataFlowExtensionFromToolbox(dfState, sampleComponentExtensions[0]!, { x: 80, y: 60 }, 'Package\\Data Flow Task')
    expect(dfRes.created.name).toBe('Flexible File Source')
    expect(dfRes.created.role).toBe('Source')
    expect(dfRes.created.componentClassId).toBe('Microsoft.ManagedComponentHost')
    expect(dfRes.created.uiTypeName).toBe(sampleComponentExtensions[0]!.uiTypeName)
    expect(dfRes.created.description).toBe(sampleComponentExtensions[0]!.description)
    expect(dfRes.created.properties).toEqual([
      { name: 'UserComponentTypeName', dataType: 'System.String', value: sampleComponentExtensions[0]!.creationName }
    ])
    const edits = toComponentEdits(dfRes.state.components)
    expect(edits[0]?.properties?.[0]?.name).toBe('UserComponentTypeName')
  })

  it('renders Installed Extensions in Control Flow Toolbox and inserts on double-click', () => {
    const onInsert = vi.fn()
    const onInsertExtension = vi.fn()
    const onScanExtensions = vi.fn()

    const host = mount(createElement(Toolbox, {
      onInsert,
      onInsertExtension,
      extensions: sampleCatalog,
      onScanExtensions
    }))

    expect(host.textContent).toContain('Installed Extensions')
    expect(host.textContent).toContain('Flexible File Task')
    expect(host.textContent).toContain('Azure')

    const extItem = host.querySelector('[data-ssis-toolbox-ext-task]') as HTMLElement
    expect(extItem).not.toBeNull()
    act(() => {
      extItem.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    expect(onInsertExtension).toHaveBeenCalledTimes(1)
    expect(onInsertExtension).toHaveBeenCalledWith(sampleTaskExtension)

    // Clicking the scan button triggers forceRefresh=true when already scanned
    const scanBtn = host.querySelector('button[aria-label="Scan Installed Extensions"]') as HTMLButtonElement
    act(() => { scanBtn.click() })
    expect(onScanExtensions).toHaveBeenCalledWith(true)
  })

  it('renders Installed Extensions with Source/Dest badges in Data Flow Toolbox and inserts on click', () => {
    const onInsert = vi.fn()
    const onInsertExtension = vi.fn()
    const onScanExtensions = vi.fn()

    const host = mount(createElement(DataFlowToolbox, {
      onInsert,
      onInsertExtension,
      extensions: sampleCatalog,
      onScanExtensions
    }))

    expect(host.textContent).toContain('Installed Extensions')
    expect(host.textContent).toContain('Flexible File Source')
    expect(host.textContent).toContain('Azure Blob Destination')
    expect(host.textContent).toContain('Source')
    expect(host.textContent).toContain('Dest')

    const items = host.querySelectorAll('[data-ssis-df-toolbox-ext]')
    expect(items.length).toBe(2)
    act(() => {
      (items[0] as HTMLElement).click()
    })
    expect(onInsertExtension).toHaveBeenCalledTimes(1)
    expect(onInsertExtension).toHaveBeenCalledWith(sampleComponentExtensions[0])
  })

  it('prevents clearCache() race with in-flight scan from repopulating stale cache entries', async () => {
    let resolveFirst!: (val: unknown) => void
    let calls = 0
    const request = vi.fn().mockImplementation(() => {
      calls++
      if (calls === 1) {
        return new Promise(resolve => { resolveFirst = resolve })
      }
      return Promise.resolve({
        band: '17.0',
        sqlVersion: '2025',
        installed: true,
        tasks: [sampleTaskExtension],
        components: [],
        connections: [],
        truncated: false
      })
    })
    const client = new SsisHostExtensionsClient({ host: { supported: true, request } as never, now: () => 100 })

    const inflightFirst = client.listExtensions({ targetBand: '17.0' })
    client.clearCache()
    resolveFirst({
      band: '17.0',
      sqlVersion: '2025',
      installed: true,
      tasks: [],
      components: [],
      connections: [],
      truncated: false
    })
    await inflightFirst

    // Because clearCache() bumped cacheEpoch before inflightFirst resolved, next call MUST fetch fresh!
    const fresh = await client.listExtensions({ targetBand: '17.0' })
    expect(request).toHaveBeenCalledTimes(2)
    expect(fresh.cached).toBe(false)
    expect(fresh.tasks).toHaveLength(1)
  })

  it('guards SsisStudioService.listExtensions against out-of-order responses and tracks SQL target version keys', async () => {
    let resolveSlow!: (res: { ok: true; value: SsisExtensionsCatalogResult }) => void
    let resolveFast!: (res: { ok: true; value: SsisExtensionsCatalogResult }) => void
    let callCount = 0
    const listExtensions = vi.fn().mockImplementation(() => {
      callCount++
      if (callCount === 1) return new Promise(resolve => { resolveSlow = resolve })
      return new Promise(resolve => { resolveFast = resolve })
    })

    const fakeApi = {
      platform: 'win32',
      confirmClose: vi.fn(),
      ssisStudio: {
        getWorkspace: vi.fn().mockResolvedValue({
          ok: true,
          value: {
            kind: 'solution',
            name: 'Multi',
            displayLocation: 'C:/Multi',
            trusted: true,
            projects: [
              { id: '11111111-1111-4111-8111-111111111111', name: 'P19', targetServerVersion: 'SQLServer2019', state: 'loaded', trusted: true, packages: [], connections: [] },
              { id: '22222222-2222-4222-8222-222222222222', name: 'P25', targetServerVersion: 'SQLServer2025', state: 'loaded', trusted: true, packages: [], connections: [] }
            ],
            vaultAvailable: false,
            hostState: { supported: true, status: 'standby' }
          }
        }),
        listRecent: vi.fn().mockResolvedValue({ ok: true, value: [] }),
        listVault: vi.fn().mockResolvedValue({ ok: true, value: { available: false, entries: [] } }),
        onWorkspaceChanged: vi.fn(() => () => {}),
        onRecentChanged: vi.fn(() => () => {}),
        listExtensions
      }
    }

    const service = new SsisStudioService(fakeApi as never)
    // Wait for initial hydrate microtasks
    await Promise.resolve()
    await Promise.resolve()

    const pSlow = service.listExtensions({ projectId: '11111111-1111-4111-8111-111111111111' })
    const pFast = service.listExtensions({ projectId: '22222222-2222-4222-8222-222222222222', forceRefresh: true })

    // Newer call resolves first with SQL 2025 catalog
    resolveFast({ ok: true, value: sampleCatalog })
    await pFast
    expect(service.getSnapshot().extensions?.band).toBe('17.0')
    expect(service.getSnapshot().extensionsTargetKey).toBe('version:SQLServer2025')
    expect(service.getSnapshot().extensionsLoading).toBe(false)

    // Older call resolves later with SQL 2019 catalog -> MUST NOT overwrite newer state
    resolveSlow({
      ok: true,
      value: { ...sampleCatalog, band: '15.0', sqlVersion: '2019', tasks: [] }
    })
    await pSlow
    expect(service.getSnapshot().extensions?.band).toBe('17.0')
    expect(service.getSnapshot().extensionsTargetKey).toBe('version:SQLServer2025')
    service.dispose()
  })

  it('strictly validates extension drag-drop payloads and rejects malformed/oversized input', () => {
    expect(parseExtensionTaskDragPayload('not-json')).toBeNull()
    expect(parseExtensionTaskDragPayload(JSON.stringify({ name: 'x'.repeat(261), creationName: 'Valid.Task' }))).toBeNull()
    expect(parseExtensionTaskDragPayload(JSON.stringify({ name: 'Valid', creationName: 'y'.repeat(513) }))).toBeNull()
    const cleanTask = parseExtensionTaskDragPayload(JSON.stringify({
      name: 'Flexible File Task',
      creationName: sampleTaskExtension.creationName,
      vendor: 'Azure Feature Pack',
      unexpectedInjected: '<script>'
    }))
    expect(cleanTask).not.toBeNull()
    expect(cleanTask?.name).toBe('Flexible File Task')
    expect((cleanTask as unknown as Record<string, unknown>)?.unexpectedInjected).toBeUndefined()

    expect(parseExtensionComponentDragPayload(JSON.stringify({
      name: 'Bad Role',
      creationName: 'Vendor.Comp, Vendor',
      role: 'invalid-role'
    }))).toBeNull()
    const cleanComp = parseExtensionComponentDragPayload(JSON.stringify({
      name: 'Flexible File Source',
      creationName: sampleComponentExtensions[0]!.creationName,
      role: 'source',
      description: 'Reads Azure files'
    }))
    expect(cleanComp?.role).toBe('source')
    expect(cleanComp?.description).toBe('Reads Azure files')
  })
})
