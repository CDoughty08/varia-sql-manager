// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { IpcMainInvokeEvent } from 'electron'
import { SsisRecentStore } from '../src/main/ssis-recent'
import { SsisHostSupervisor, execRunResultSchema, type SsisHostSpawnSpec } from '../src/main/ssis-host'
import {
  LocalCrossPlatformPreviewProvider,
  LocalWindowsExecutionProvider,
  SsisDiagnosticsService,
  SsisExecutionRouter,
  SsisExecutionService,
  SsisPortabilityService,
  registerSsisStudioPortabilityIpc,
  type LocalWindowsHostLike
} from '../src/main/ssis-studio'
import {
  SSIS_TARGET_AUTO_ID,
  SSIS_TARGET_LOCAL_CP_ID,
  SSIS_TARGET_LOCAL_WINDOWS_ID,
  buildPortabilityBadge,
  portabilityTierLabel,
  type SsisExecutionTargetsSnapshot,
  type SsisPortabilityFinding,
  type SsisPortabilityReport
} from '../src/shared/ssis-studio/portability'
import type { SsisStudioApi } from '../src/shared/contracts'
import { SsisStudioService, emptySsisWorkspace } from '../src/renderer/src/ssis-studio/SsisStudioService'
import PortabilityDrawer from '../src/renderer/src/ssis-studio/PortabilityDrawer'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mockHostScript = resolve('tests/fixtures/ssis-host-mock.mjs')

function mockHostSpec(mode = 'ok'): SsisHostSpawnSpec {
  return {
    command: process.execPath,
    args: ['--disable-warning=ExperimentalWarning', mockHostScript, mode],
    cwd: process.cwd(),
    packaged: false
  }
}

const supervisors: SsisHostSupervisor[] = []
const tempDirs: string[] = []
const services: SsisStudioService[] = []
const domCleanups: (() => void)[] = []

afterEach(async () => {
  for (const fn of domCleanups.splice(0)) fn()
  document.body.innerHTML = ''
  await Promise.all(supervisors.splice(0).map(s => s.stop()))
  for (const svc of services.splice(0)) svc.dispose()
  await Promise.all(tempDirs.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

describe('execRunResultSchema regression (PR 8A-2)', () => {
  it('accepts full ExecutionHandler.BuildOutcome payload including spans, nodeStats, spansTruncated, and totalSpanCount', () => {
    const realPayload = {
      ok: true,
      status: 'succeeded',
      elapsedMs: 412,
      ssisHostPid: 18432,
      scriptProxyPid: 18999,
      errorCount: 0,
      warningCount: 1,
      droppedEvents: 0,
      skippedExecutableIds: [],
      message: 'Package execution succeeded.',
      spans: [
        {
          spanId: 'span-1',
          nodeId: '{11111111-1111-1111-1111-111111111111}',
          executableId: '{11111111-1111-1111-1111-111111111111}',
          executableName: 'Prepare Staging',
          executablePath: 'Package\\Prepare Staging',
          kind: 'ExecuteSql',
          status: 'succeeded',
          startedAtMs: 0,
          endedAtMs: 112,
          durationMs: 112,
          iterationIndex: 1
        },
        {
          spanId: 'span-2',
          nodeId: '{22222222-2222-2222-2222-222222222222}',
          parentNodeId: '{00000000-0000-0000-0000-000000000000}',
          executableId: '{22222222-2222-2222-2222-222222222222}',
          executableName: 'Load Sales',
          executablePath: 'Package\\Load Sales',
          kind: 'DataFlow',
          status: 'succeeded',
          startedAtMs: 115,
          endedAtMs: 410,
          durationMs: 295,
          iterationIndex: 1,
          rowsProcessed: 142800,
          rowsPerSec: 484067.79
        }
      ],
      nodeStats: [
        {
          nodeId: '{11111111-1111-1111-1111-111111111111}',
          executableId: '{11111111-1111-1111-1111-111111111111}',
          executableName: 'Prepare Staging',
          executablePath: 'Package\\Prepare Staging',
          kind: 'ExecuteSql',
          status: 'succeeded',
          minStartMs: 0,
          maxEndMs: 112,
          totalDurationMs: 112,
          executionCount: 1
        },
        {
          nodeId: '{22222222-2222-2222-2222-222222222222}',
          executableId: '{22222222-2222-2222-2222-222222222222}',
          executableName: 'Load Sales',
          executablePath: 'Package\\Load Sales',
          kind: 'DataFlow',
          status: 'succeeded',
          minStartMs: 115,
          maxEndMs: 410,
          totalDurationMs: 295,
          executionCount: 1,
          rowsProcessed: 142800,
          rowsPerSec: 484067.79
        }
      ],
      spansTruncated: false,
      totalSpanCount: 2
    }

    const parsed = execRunResultSchema.safeParse(realPayload)
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.spans).toHaveLength(2)
      expect(parsed.data.nodeStats).toHaveLength(2)
      expect(parsed.data.spansTruncated).toBe(false)
      expect(parsed.data.totalSpanCount).toBe(2)
    }

    // Strict mode still rejects unexpected fields.
    const unexpected = execRunResultSchema.safeParse({ ...realPayload, extraRogueField: true })
    expect(unexpected.success).toBe(false)
  })

  it('validates real ExecutionHandler-shaped perf payload end-to-end through SsisHostSupervisor.runExecution()', async () => {
    const supervisor = new SsisHostSupervisor(mockHostSpec('exec-with-perf'), { platform: 'win32' })
    supervisors.push(supervisor)

    const sampleXml = `<?xml version="1.0"?>
<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="PerfPkg">
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType="Microsoft.ExecuteSQLTask" DTS:ObjectName="Stage Data" DTS:DTSID="{AAA11111-1111-1111-1111-111111111111}" />
    <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="Load Fact" DTS:DTSID="{BBB22222-2222-2222-2222-222222222222}" />
  </DTS:Executables>
</DTS:Executable>`

    const result = await supervisor.runExecution({
      trusted: true,
      runId: 'run-perf-reg-1',
      scope: 'package',
      packageXmlBase64: Buffer.from(sampleXml, 'utf8').toString('base64'),
      targetBand: '16.0'
    }, { targetBand: '16.0' })

    expect(result.ok).toBe(true)
    expect(result.status).toBe('succeeded')
    expect(result.spansTruncated).toBe(false)
    expect(result.totalSpanCount).toBe(2)
    expect(result.spans).toHaveLength(2)
    expect(result.nodeStats).toHaveLength(2)
    expect(result.spans?.[1]?.rowsProcessed).toBe(142800)
  })
})

describe('SsisExecutionRouter, LocalWindowsExecutionProvider & Execution/Validation target gating', () => {
  function makeStubHost(supported: boolean): LocalWindowsHostLike & { probeCalls: number } {
    const stub = {
      supported,
      state: supported ? ({ status: 'standby' } as const) : ({ status: 'unsupported', reason: 'windows-only' } as const),
      targetBand: undefined as '15.0' | '16.0' | '17.0' | undefined,
      probeCalls: 0,
      probe: vi.fn(async () => {
        stub.probeCalls++
        if (!supported) return { supported: false as const, reason: 'windows-only' as const }
        return {
          supported: true as const,
          arch: 'x64' as const,
          runtime: '.NET Framework 4.8',
          dpapiAvailable: true,
          staReady: true,
          bands: [
            { band: '16.0' as const, sqlVersion: '2022' as const, installed: true },
            { band: '17.0' as const, sqlVersion: '2025' as const, installed: true }
          ]
        }
      }),
      stageSnapshot: vi.fn(async () => ({ stageId: 'st-1', generation: 1, bytes: 10, sha256: 'a'.repeat(64) })),
      abortStage: vi.fn(async () => ({ stageId: 'st-1', aborted: true })),
      runExecution: vi.fn(async () => ({
        ok: true, status: 'succeeded' as const, elapsedMs: 12, ssisHostPid: 100,
        errorCount: 0, warningCount: 0, droppedEvents: 0, skippedExecutableIds: [], message: 'ok'
      })),
      resumeExecution: vi.fn(async p => ({ runId: p.runId, resumed: true, found: true })),
      stopExecution: vi.fn(async p => ({ runId: p.runId, stopped: true, found: true })),
      controlDataViewer: vi.fn(async p => ({ ...p, applied: true, found: true, state: 'paused' })),
      validatePackage: vi.fn(async () => ({
        ok: true, status: 'succeeded' as const, mode: 'package' as const, elapsedMs: 10,
        errorCount: 0, warningCount: 0, infoCount: 0, truncated: false, diagnostics: [], message: 'ok'
      })),
      testConnection: vi.fn(async () => ({ ok: true, status: 'succeeded' as const, elapsedMs: 5, message: 'Connected' })),
      request: vi.fn(async (method: string) => {
        if (method === 'ssisHost.extensions.list') {
          return { supported: true as const, installed: true, tasks: [], components: [], connections: [], truncated: false }
        }
        return { ok: true, status: 'succeeded' as const, elapsedMs: 5, message: 'Refreshed', columns: [] }
      }),
      cancel: vi.fn(),
      restart: vi.fn(async () => {}),
      stop: vi.fn(async () => {})
    }
    return stub
  }

  it('restores the selected runtime per solution, falling back to Auto for unavailable targets (UI-674)', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'varia-exec-targets-'))
    tempDirs.push(folder)
    const start = async (windows: boolean) => {
      const recent = new SsisRecentStore(join(folder, 'ssis-recent.json'))
      const entries = ['A', 'B'].map(name => ({ solutionId: crypto.randomUUID(), path: join(folder, name + '.sln'), kind: 'solution' as const }))
      for (const entry of entries) await recent.add({ path: entry.path, kind: 'sln' })
      const router = new SsisExecutionRouter({
        solutionSelections: () => entries.map(({ solutionId, path }) => ({ solutionId, targetId: recent.executionTarget(path) }))
      })
      router.register(new LocalWindowsExecutionProvider(makeStubHost(windows), { platform: 'win32', arch: 'x64' }))
      const dotnet = new LocalCrossPlatformPreviewProvider()
      Object.defineProperty(dotnet, 'supported', { value: true })
      router.register(dotnet)
      const portability = new SsisPortabilityService({ router, recent, session: { getOpenSessionEntries: () => entries } as never })
      const handlers = new Map<string, (event: IpcMainInvokeEvent, arg: unknown) => Promise<unknown>>()
      registerSsisStudioPortabilityIpc({
        ipcMain: { handle: (channel, listener) => { handlers.set(channel, listener as (e: IpcMainInvokeEvent, a: unknown) => Promise<unknown>) } },
        trusted: () => true, portability
      })
      const select = handlers.get('varia:ssis-studio-select-execution-target')!
      const workspaces = entries.map(({ solutionId, kind }) => ({ ...emptySsisWorkspace('win32'), kind, solutionId }))
      const analyzePortability = vi.fn<NonNullable<SsisStudioApi['analyzePortability']>>(async () => ({ ok: false as const, error: 'Offline' }))
      const ssisStudio: Partial<SsisStudioApi> = {
        analyzePortability,
        getWorkspace: async () => ({ ok: true, value: { ...workspaces[0], activeSolutionId: entries[0].solutionId, workspaces } }),
        listRecent: async () => ({ ok: true, value: [] }),
        listVault: async () => ({ ok: true, value: { available: true, entries: [] } }),
        listExecutionTargets: async () => ({ ok: true, value: await router.listTargets() }),
        selectExecutionTarget: input => select({} as IpcMainInvokeEvent, input) as ReturnType<NonNullable<SsisStudioApi['selectExecutionTarget']>>,
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {}
      }
      const service = new SsisStudioService({ platform: 'win32', ssisStudio: ssisStudio as SsisStudioApi, confirmClose: async () => ({ ok: true, value: 'discard' }) })
      services.push(service)
      await vi.waitFor(() => expect(service.getSnapshot().activeSolutionId).toBe(entries[0].solutionId))
      return { service, recent, a: entries[0], b: entries[1], router, analyzePortability }
    }
    const first = await start(true)
    await first.recent.remove(first.recent.findByPath(first.a.path)!.id)
    const changing = first.service.selectExecutionTarget(SSIS_TARGET_LOCAL_CP_ID)
    first.service.setActiveSolution(first.b.solutionId)
    first.service.setActiveSolution(first.a.solutionId)
    expect(first.router.selectedTargetId).toBe(SSIS_TARGET_LOCAL_CP_ID)
    await changing
    await first.recent.updateMeta(first.recent.findByPath(first.a.path)!.id, { alias: 'Name change' })
    first.service.setActiveSolution(first.b.solutionId)
    await first.service.selectExecutionTarget(SSIS_TARGET_LOCAL_WINDOWS_ID)
    first.service.dispose()

    const second = await start(true)
    await vi.waitFor(() => expect(second.service.getSnapshot().executionTargets?.selectedTargetId).toBe(SSIS_TARGET_LOCAL_CP_ID))
    expect(second.router.resolveExecutableProvider()?.targetId).toBe(SSIS_TARGET_LOCAL_CP_ID)
    // UI-770: both bars have their persisted choice immediately, even before B first takes focus.
    expect(second.service.getSnapshot().executionTargets?.solutionTargets).toEqual([
      { solutionId: second.a.solutionId, selectedTargetId: SSIS_TARGET_LOCAL_CP_ID, resolvedTargetId: SSIS_TARGET_LOCAL_CP_ID },
      { solutionId: second.b.solutionId, selectedTargetId: SSIS_TARGET_LOCAL_WINDOWS_ID, resolvedTargetId: SSIS_TARGET_LOCAL_WINDOWS_ID }
    ])
    second.service.openPackage({ id: 'pkg-a', name: 'A', solutionId: second.a.solutionId })
    second.service.openPackage({ id: 'pkg-b', name: 'B', solutionId: second.b.solutionId })
    second.service.setActiveSolution(second.b.solutionId)
    await vi.waitFor(() => expect(second.service.getSnapshot().executionTargets?.selectedTargetId).toBe(SSIS_TARGET_LOCAL_WINDOWS_ID))
    await second.service.analyzePortability('pkg-a')
    await second.service.analyzePortability('pkg-b')
    expect(second.analyzePortability.mock.calls).toEqual([
      [{ packageId: 'pkg-a', targetId: SSIS_TARGET_LOCAL_CP_ID }],
      [{ packageId: 'pkg-b', targetId: SSIS_TARGET_LOCAL_WINDOWS_ID }]
    ])
    second.analyzePortability.mockClear()
    second.service.setActiveSolution(second.a.solutionId)
    await vi.waitFor(() => expect(second.service.getSnapshot().executionTargets?.selectedTargetId).toBe(SSIS_TARGET_LOCAL_CP_ID))
    expect(second.analyzePortability).not.toHaveBeenCalled()
    await second.service.selectExecutionTarget(SSIS_TARGET_AUTO_ID)
    expect(second.analyzePortability.mock.calls).toEqual([[{ packageId: 'pkg-a', targetId: SSIS_TARGET_AUTO_ID }]])
    second.service.dispose()

    const third = await start(false)
    expect(third.service.getSnapshot().executionTargets?.selectedTargetId).toBe(SSIS_TARGET_AUTO_ID)
    third.service.setActiveSolution(third.b.solutionId)
    await vi.waitFor(() => expect(third.service.getSnapshot().executionTargets).toMatchObject({
      selectedTargetId: SSIS_TARGET_AUTO_ID, resolvedTargetId: SSIS_TARGET_LOCAL_CP_ID
    }))
    expect(third.router.resolveExecutableProvider()?.targetId).toBe(SSIS_TARGET_LOCAL_CP_ID)
    expect(third.service.getSnapshot().executionTargets?.solutionTargets?.[1]).toEqual({
      solutionId: third.b.solutionId, selectedTargetId: SSIS_TARGET_AUTO_ID, resolvedTargetId: SSIS_TARGET_LOCAL_CP_ID
    })
  })

  it('resolves Local Windows in Auto mode on Windows, keeps 0 MB Standby until forceRefresh, and omits installedProviders (H2)', async () => {
    const host = makeStubHost(true)
    const winProvider = new LocalWindowsExecutionProvider(host, { platform: 'win32', arch: 'x64' })
    const cpPreview = new LocalCrossPlatformPreviewProvider({ platform: 'win32', arch: 'x64' })

    const notifications: SsisExecutionTargetsSnapshot[] = []
    const router = new SsisExecutionRouter({ onTargetsChanged: s => notifications.push(s) })
    router.register(winProvider)
    router.register(cpPreview)

    const initial = await router.listTargets()
    expect(initial.selectedTargetId).toBe(SSIS_TARGET_AUTO_ID)
    expect(initial.resolvedTargetId).toBe(SSIS_TARGET_LOCAL_WINDOWS_ID)
    expect(host.probeCalls).toBe(0) // Never eagerly spawns Varia.SsisHost on initial list!
    expect(initial.targets).toHaveLength(2)
    expect(initial.targets[0]?.available).toBe(true)
    expect(initial.targets[0]?.capabilities.installedProviders).toBeUndefined() // H2: never falsely block MSOLEDBSQL19 / ACE / Oracle
    expect(initial.targets[0]?.capabilities.supportsWindowsAuth).toBe(true)
    expect(initial.targets[0]?.capabilities.supportsMsdtc).toBe(true)

    // Explicit forceRefresh probes the Windows host and surfaces highest SQL band (17.0 -> SQL 2025).
    const refreshed = await router.listTargets({ forceRefresh: true })
    expect(host.probeCalls).toBe(1)
    expect(refreshed.targets[0]?.label).toBe('Local Windows (SQL 2025)')
    expect(refreshed.targets[0]?.capabilities.ssisBand).toBe('17.0')

    // Switching target to Local .NET preview updates active target and notifies listeners.
    const selected = await router.selectTarget(SSIS_TARGET_LOCAL_CP_ID)
    expect(selected.selectedTargetId).toBe(SSIS_TARGET_LOCAL_CP_ID)
    expect(selected.resolvedTargetId).toBe(SSIS_TARGET_LOCAL_CP_ID)
    expect(notifications).toHaveLength(1)
    expect(router.resolveExecutableProvider()).toBeUndefined()

    // Rejects unknown target IDs.
    await expect(router.selectTarget('remote:nonexistent')).rejects.toThrow("Unknown SSIS execution target 'remote:nonexistent'")
  })

  it('refuses execution and validation cleanly when unavailable preview target is selected (H5)', async () => {
    const host = makeStubHost(true)
    const router = new SsisExecutionRouter()
    router.register(new LocalWindowsExecutionProvider(host, { platform: 'win32', arch: 'x64' }))
    router.register(new LocalCrossPlatformPreviewProvider({ platform: 'win32', arch: 'x64' }))
    await router.selectTarget(SSIS_TARGET_LOCAL_CP_ID)

    const startClient = vi.fn()
    const validateStandalone = vi.fn()
    const invokeBackend = vi.fn()

    const execService = new SsisExecutionService({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-1',
          canonicalRoot: 'C:\\ws',
          canonicalPath: 'C:\\ws\\Pkg.dtsx',
          targetServerVersion: 'SQLServer2022'
        }) as ReturnType<SsisExecutionService['deps']['session']['resolvePackageTarget']>,
        invokeBackend: invokeBackend as unknown as SsisExecutionService['deps']['session']['invokeBackend']
      },
      trust: { isTrusted: async () => true },
      client: {
        supported: true,
        getActiveRuns: () => [],
        start: startClient,
        resume: vi.fn(),
        stop: vi.fn(),
        reset: vi.fn()
      },
      hostSupported: () => true,
      router
    })

    const startRes = await execService.start({ packageId: 'pkg-1', scope: 'package' })
    expect(startRes.supported).toBe(false)
    if (!startRes.supported) {
      expect(startRes.reason).toBe('host-unavailable')
      expect(startRes.message).toContain('Phase 8C')
    }
    expect(startClient).not.toHaveBeenCalled()
    expect(invokeBackend).not.toHaveBeenCalled()

    const diagService = new SsisDiagnosticsService({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-1',
          canonicalRoot: 'C:\\ws',
          canonicalPath: 'C:\\ws\\Pkg.dtsx',
          targetServerVersion: 'SQLServer2022'
        }) as ReturnType<SsisDiagnosticsService['deps']['session']['resolvePackageTarget']>,
        resolveConnectionProject: vi.fn(),
        invokeBackend: invokeBackend as unknown as SsisDiagnosticsService['deps']['session']['invokeBackend']
      },
      trust: { isTrusted: async () => true },
      validateClient: {
        supported: true,
        validateStandalone,
        validateProject: vi.fn()
      },
      hostSupported: () => true,
      router
    })

    const valRes = await diagService.validatePackage({ packageId: 'pkg-1' })
    expect(valRes.supported).toBe(false)
    expect(validateStandalone).not.toHaveBeenCalled()
    expect(invokeBackend).not.toHaveBeenCalled()
  })

  it('falls back to Local .NET capability profile on Linux/macOS when Local Windows is unsupported', async () => {
    const host = makeStubHost(false)
    const router = new SsisExecutionRouter()
    router.register(new LocalWindowsExecutionProvider(host, { platform: 'linux', arch: 'x64' }))
    router.register(new LocalCrossPlatformPreviewProvider({ platform: 'linux', arch: 'x64' }))

    const resolved = await router.resolveCapabilities()
    expect(resolved?.provider.targetId).toBe(SSIS_TARGET_LOCAL_CP_ID)
    expect(resolved?.capabilities.os).toBe('linux')
    expect(resolved?.capabilities.supportsUnixOdbc).toBe(true)
    expect(resolved?.capabilities.supportsMsdtc).toBe(false)
  })
})

describe('SsisPortabilityService security, containment, stale-preview & Electron IPC wiring', () => {
  it('enforces trusted(), strict zod schemas (L1), Restricted Mode apply gating, preview SHA-256 verification (M2), and scriptComponent manifest kind (H3)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'varia-port-test-'))
    tempDirs.push(root)
    const scriptDir = join(root, 'Scripts', 'CleanRows')
    await mkdir(scriptDir, { recursive: true })
    await writeFile(join(scriptDir, 'varia.script.json'), JSON.stringify({
      kind: 'scriptComponent',
      componentRole: 'transform',
      tier: 'tierA'
    }), 'utf8')
    await writeFile(join(scriptDir, 'ScriptMain.cs'), 'public class ScriptMain { public void Main() { } }', 'utf8')

    let workspaceTrusted = false
    let nextCanMigrate = true
    const backendCalls: Array<{ method: string; params: unknown }> = []
    const scriptLangCalls: Array<{ method: string; params: unknown }> = []
    const refreshSummary = vi.fn(async () => {})

    const router = new SsisExecutionRouter()
    router.register(new LocalCrossPlatformPreviewProvider({ platform: 'linux', arch: 'x64' }))

    const portability = new SsisPortabilityService({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-1',
          projectId: 'proj-1',
          canonicalRoot: root,
          canonicalPath: join(root, 'Package.dtsx'),
          solutionSessionId: 'sess-1',
          projectKey: 'proj-key-1'
        }) as ReturnType<SsisPortabilityService['deps']['session']['resolvePackageTarget']>,
        resolveConnectionProject: () => ({
          solutionSessionId: 'sess-1',
          projectId: 'proj-1',
          projectName: 'SalesEtl',
          projectKey: 'proj-key-1',
          canonicalRoot: root,
          canonicalPath: join(root, 'SalesEtl.dtproj'),
          isStandalone: false,
          packages: []
        }),
        invokeBackend: vi.fn(async (method: string, params: unknown) => {
          backendCalls.push({ method, params })
          if (method === 'ssisStudio.portability.analyze') {
            return {
              packageName: 'Package',
              protectionLevel: 'DontSaveSensitive',
              overallTier: 'windowsRequired',
              summary: {
                overallTier: 'windowsRequired',
                nativeCount: 2,
                translatedCount: 1,
                windowsRequiredCount: 1,
                missingDependencyCount: 0,
                hybridEligible: true,
                hybridBlockedReasons: []
              },
              findings: [],
              nodeTiers: {},
              truncated: false,
              elapsedMs: 14,
              targetVerdict: {
                targetId: SSIS_TARGET_LOCAL_CP_ID,
                targetKind: 'localCrossPlatform',
                canExecute: false,
                effectiveTier: 'windowsRequired',
                summary: '1 Windows-only script blocks Local .NET execution.',
                blockers: [],
                warnings: [],
                infoNotes: [],
                recommendedActions: []
              }
            }
          }
          if (method === 'ssisStudio.portability.applyTierBMigration') {
            return {
              sourcePath: 'Scripts/CleanRows',
              previousTier: 'tierA',
              newTier: 'tierB',
              targetFramework: 'net11.0',
              updatedFiles: ['Scripts/CleanRows/ScriptMain.cs', 'Scripts/CleanRows/varia.script.json']
            }
          }
          throw new Error(`Unexpected method ${method}`)
        }) as unknown as SsisPortabilityService['deps']['session']['invokeBackend'],
        refreshProjectSummary: refreshSummary
      },
      router,
      trust: { isTrusted: async () => workspaceTrusted },
      scriptLang: {
        request: vi.fn(async (method: string, params: unknown) => {
          scriptLangCalls.push({ method, params })
          return {
            canMigrate: nextCanMigrate,
            blockers: nextCanMigrate ? [] : [{ relativePath: 'ScriptMain.cs', line: 1, symbol: 'DllImport', message: 'Native P/Invoke' }],
            warnings: [],
            changes: ['Converted ScriptMain to VariaTransformComponent'],
            files: [{
              relativePath: 'ScriptMain.cs',
              originalContent: 'public class ScriptMain {}',
              migratedContent: 'public sealed class ScriptMain : VariaTransformComponent<Row> {}',
              changed: true
            }]
          }
        }) as unknown as NonNullable<SsisPortabilityService['deps']['scriptLang']>['request']
      }
    })

    const handlers = new Map<string, (event: IpcMainInvokeEvent, arg: unknown) => Promise<unknown>>()
    let allowTrusted = false
    registerSsisStudioPortabilityIpc({
      ipcMain: {
        handle: (channel, listener) => { handlers.set(channel, listener as (e: IpcMainInvokeEvent, a: unknown) => Promise<unknown>) }
      },
      trusted: () => allowTrusted,
      portability
    })

    const fakeEvent = {} as IpcMainInvokeEvent
    expect([...handlers.keys()].sort()).toEqual([
      'varia:ssis-studio-list-execution-targets',
      'varia:ssis-studio-portability-analyze',
      'varia:ssis-studio-portability-apply-tier-b',
      'varia:ssis-studio-portability-preview-tier-b',
      'varia:ssis-studio-select-execution-target'
    ])

    // Untrusted IPC sender rejected on every channel.
    for (const handler of handlers.values()) {
      expect(await handler(fakeEvent, {})).toEqual({ ok: false, error: 'Untrusted IPC sender.' })
    }

    allowTrusted = true

    // L1: list-execution-targets enforces strict zod schema (rejects unexpected keys).
    const badListRes = await handlers.get('varia:ssis-studio-list-execution-targets')!(fakeEvent, { extraRogueKey: true }) as { ok: false }
    expect(badListRes.ok).toBe(false)
    const okListRes = await handlers.get('varia:ssis-studio-list-execution-targets')!(fakeEvent, { forceRefresh: false }) as { ok: true }
    expect(okListRes.ok).toBe(true)

    // Analyze works in Restricted Mode (workspaceTrusted === false) and passes live targetCapabilities.
    const analyzeRes = await handlers.get('varia:ssis-studio-portability-analyze')!(fakeEvent, { packageId: 'pkg-1' }) as { ok: true; value: SsisPortabilityReport }
    expect(analyzeRes.ok).toBe(true)
    expect(analyzeRes.value.resolvedTargetId).toBe(SSIS_TARGET_LOCAL_CP_ID)
    expect((backendCalls[0]?.params as { targetCapabilities?: { kind: string } }).targetCapabilities?.kind).toBe('localCrossPlatform')

    // H3: Preview works in Restricted Mode and preserves manifest.kind ('scriptComponent') + componentRole when input.kind is omitted!
    const previewRes = await handlers.get('varia:ssis-studio-portability-preview-tier-b')!(fakeEvent, {
      projectId: 'proj-1',
      packageId: 'pkg-1',
      sourcePath: 'Scripts/CleanRows'
    }) as { ok: true; value: { previewToken: string; kind: string; componentRole?: string; canMigrate: boolean } }
    expect(previewRes.ok).toBe(true)
    expect(previewRes.value.kind).toBe('scriptComponent')
    expect(previewRes.value.componentRole).toBe('transform')
    expect(previewRes.value.previewToken).toBeTruthy()
    expect((scriptLangCalls[0]?.params as { kind: string; componentRole?: string })).toMatchObject({
      kind: 'scriptComponent',
      componentRole: 'transform'
    })

    // Restricted Mode blocks applyTierBMigration even with a valid previewToken!
    const untrustedApply = await handlers.get('varia:ssis-studio-portability-apply-tier-b')!(fakeEvent, {
      projectId: 'proj-1',
      sourcePath: 'Scripts/CleanRows',
      previewToken: previewRes.value.previewToken,
      updatedSourceFiles: { 'ScriptMain.cs': 'migrated' }
    }) as { ok: false; code?: string }
    expect(untrustedApply.ok).toBe(false)
    expect(untrustedApply.code).toBe('SSIS_UNTRUSTED_WORKSPACE')

    // Trust workspace; concurrent on-disk edit invalidates the preview token (M2)!
    workspaceTrusted = true
    await writeFile(join(scriptDir, 'ScriptMain.cs'), 'public class ScriptMain { // edited concurrently }', 'utf8')
    const staleApply = await handlers.get('varia:ssis-studio-portability-apply-tier-b')!(fakeEvent, {
      projectId: 'proj-1',
      sourcePath: 'Scripts/CleanRows',
      previewToken: previewRes.value.previewToken,
      updatedSourceFiles: { 'ScriptMain.cs': 'migrated' }
    }) as { ok: false; error: string }
    expect(staleApply.ok).toBe(false)
    expect(staleApply.error).toContain('changed on disk')

    // M2: Blocked preview (canMigrate: false) cannot be applied.
    nextCanMigrate = false
    const blockedPreview = await handlers.get('varia:ssis-studio-portability-preview-tier-b')!(fakeEvent, {
      projectId: 'proj-1',
      sourcePath: 'Scripts/CleanRows'
    }) as { ok: true; value: { previewToken: string; canMigrate: boolean } }
    expect(blockedPreview.value.canMigrate).toBe(false)
    const blockedApply = await handlers.get('varia:ssis-studio-portability-apply-tier-b')!(fakeEvent, {
      projectId: 'proj-1',
      sourcePath: 'Scripts/CleanRows',
      previewToken: blockedPreview.value.previewToken
    }) as { ok: false; error: string }
    expect(blockedApply.ok).toBe(false)
    expect(blockedApply.error).toContain('blocking Windows-only API')

    // Re-preview after edit with canMigrate: true and apply cleanly!
    nextCanMigrate = true
    const freshPreview = await handlers.get('varia:ssis-studio-portability-preview-tier-b')!(fakeEvent, {
      projectId: 'proj-1',
      sourcePath: 'Scripts/CleanRows'
    }) as { ok: true; value: { previewToken: string } }
    const applyRes = await handlers.get('varia:ssis-studio-portability-apply-tier-b')!(fakeEvent, {
      projectId: 'proj-1',
      sourcePath: 'Scripts/CleanRows',
      previewToken: freshPreview.value.previewToken,
      updatedSourceFiles: { 'ScriptMain.cs': 'public sealed class ScriptMain : VariaTransformComponent<Row> {}' }
    }) as { ok: true; value: { newTier: string; updatedFiles: string[] } }
    expect(applyRes.ok).toBe(true)
    expect(applyRes.value.newTier).toBe('tierB')
    expect(refreshSummary).toHaveBeenCalledWith('proj-1')
  })

  it('rejects oversized/symlinked varia.script.json (H1), fails closed on oversized files, and includes .vb files (M1)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'varia-port-sec-'))
    const outsideDir = await mkdtemp(join(tmpdir(), 'varia-port-out-'))
    tempDirs.push(root, outsideDir)

    const router = new SsisExecutionRouter()
    const capturedFiles: Array<{ relativePath: string; content: string }> = []
    const portability = new SsisPortabilityService({
      session: {
        resolvePackageTarget: vi.fn(),
        resolveConnectionProject: () => ({
          solutionSessionId: 's1',
          projectId: 'p1',
          projectName: 'SecTest',
          projectKey: 'k1',
          canonicalRoot: root,
          canonicalPath: join(root, 'SecTest.dtproj'),
          isStandalone: false,
          packages: []
        }),
        invokeBackend: vi.fn() as unknown as SsisPortabilityService['deps']['session']['invokeBackend']
      },
      router,
      scriptLang: {
        request: vi.fn(async (_method: string, params: { files: Array<{ relativePath: string; content: string }> }) => {
          capturedFiles.splice(0, capturedFiles.length, ...params.files)
          return { canMigrate: true, blockers: [], warnings: [], changes: [], files: [] }
        }) as unknown as NonNullable<SsisPortabilityService['deps']['scriptLang']>['request']
      }
    })

    // H1: Oversized varia.script.json (> 1 MiB) fails closed.
    const bigManifestDir = join(root, 'Scripts', 'BigManifest')
    await mkdir(bigManifestDir, { recursive: true })
    await writeFile(join(bigManifestDir, 'varia.script.json'), ' '.repeat(1024 * 1024 + 32), 'utf8')
    await writeFile(join(bigManifestDir, 'ScriptMain.cs'), 'class C {}', 'utf8')
    await expect(portability.previewTierBMigration({ projectId: 'p1', sourcePath: 'Scripts/BigManifest' }))
      .rejects.toThrow(/exceeds the .* byte limit/i)

    // H1: Symlinked varia.script.json pointing outside workspace is refused (when OS allows symlink creation).
    const symDir = join(root, 'Scripts', 'SymManifest')
    await mkdir(symDir, { recursive: true })
    await writeFile(join(outsideDir, 'secret.json'), '{"kind":"scriptTask"}', 'utf8')
    await writeFile(join(symDir, 'ScriptMain.cs'), 'class C {}', 'utf8')
    let createdSymlink = false
    try {
      await symlink(join(outsideDir, 'secret.json'), join(symDir, 'varia.script.json'))
      createdSymlink = true
    } catch {
      // Unprivileged Windows accounts without Developer Mode may disallow symlinks; skip symlink sub-check cleanly.
    }
    if (createdSymlink) {
      await expect(portability.previewTierBMigration({ projectId: 'p1', sourcePath: 'Scripts/SymManifest' }))
        .rejects.toThrow(/symlink/i)
    }

    // M1: Oversized .cs file (> maxFileChars) fails closed instead of silently skipping.
    const bigCodeDir = join(root, 'Scripts', 'BigCode')
    await mkdir(bigCodeDir, { recursive: true })
    await writeFile(join(bigCodeDir, 'Huge.cs'), 'a'.repeat(1_000_050), 'utf8')
    await expect(portability.previewTierBMigration({ projectId: 'p1', sourcePath: 'Scripts/BigCode' }))
      .rejects.toThrow(/exceeds the .* character limit/i)

    // M1: .vb files are included in collected source files (never silently bypassed).
    const mixedDir = join(root, 'Scripts', 'MixedVbCs')
    await mkdir(mixedDir, { recursive: true })
    await writeFile(join(mixedDir, 'ScriptMain.cs'), 'class A {}', 'utf8')
    await writeFile(join(mixedDir, 'Legacy.vb'), 'Public Class Legacy\nEnd Class', 'utf8')
    await portability.previewTierBMigration({ projectId: 'p1', sourcePath: 'Scripts/MixedVbCs' })
    expect(capturedFiles.map(f => f.relativePath).sort()).toEqual(['Legacy.vb', 'ScriptMain.cs'])
  })
})

describe('Portability UI helpers & SsisStudioService stale-result guard', () => {
  it('computes semantic RunBar split-pill badges including package/connection-level findings when executable counts are zero (M5)', () => {
    expect(buildPortabilityBadge(null, true).label).toBe('Checking…')
    expect(buildPortabilityBadge(null, false).label).toBe('Portability')

    const baseReport: SsisPortabilityReport = {
      packageId: 'pkg-1',
      packageName: 'Sales',
      protectionLevel: 'DontSaveSensitive',
      overallTier: 'nativeCrossPlatform',
      summary: {
        overallTier: 'nativeCrossPlatform',
        nativeCount: 4,
        translatedCount: 0,
        windowsRequiredCount: 0,
        missingDependencyCount: 0,
        hybridEligible: false,
        hybridBlockedReasons: []
      },
      findings: [],
      nodeTiers: {},
      truncated: false,
      elapsedMs: 6,
      selectedTargetId: SSIS_TARGET_AUTO_ID,
      resolvedTargetId: SSIS_TARGET_LOCAL_WINDOWS_ID,
      analyzedAt: new Date().toISOString()
    }

    expect(buildPortabilityBadge(baseReport, false)).toMatchObject({ label: '100% Native', tone: 'native' })

    // M5: Package-level DPAPI blocker (PORT001) or connection-level Windows-only finding (PORT005)
    // must NEVER falsely show "100% Native" when executable summary counts are 0!
    expect(buildPortabilityBadge({
      ...baseReport,
      overallTier: 'missingDependency',
      findings: [{
        id: 'dpapi-1',
        ruleCode: 'PORT001',
        tier: 'missingDependency',
        category: 'security',
        surface: 'package',
        nodeName: 'Sales',
        title: 'DPAPI UserKey ProtectionLevel',
        message: 'Re-save with EncryptSensitiveWithPassword.'
      }]
    }, false)).toMatchObject({ label: '1 Blocker', tone: 'blocker', compactCount: '1' })

    expect(buildPortabilityBadge({
      ...baseReport,
      overallTier: 'windowsRequired',
      findings: [{
        id: 'excel-1',
        ruleCode: 'PORT005',
        tier: 'windowsRequired',
        category: 'connection',
        surface: 'connection',
        nodeName: 'LegacyExcel',
        title: 'Windows-only EXCEL connection',
        message: 'Requires native Windows runtime.'
      }]
    }, false)).toMatchObject({ label: '1 Windows-Only', tone: 'windows', compactCount: '1' })

    expect(buildPortabilityBadge({
      ...baseReport,
      overallTier: 'translatedCrossPlatform',
      findings: [{
        id: 'oledb-1',
        ruleCode: 'PORT003',
        tier: 'translatedCrossPlatform',
        category: 'connection',
        surface: 'connection',
        nodeName: 'WarehouseOleDb',
        title: 'MSOLEDBSQL -> SqlClient',
        message: 'Automatically translated.'
      }]
    }, false)).toMatchObject({ label: '1 Translated', tone: 'translated', compactCount: '1' })
  })

  it('judges the badge, the drawer pill and its counts by the selected target', () => {
    const finding = (id: string, ruleCode: string, tier: SsisPortabilityFinding['tier']): SsisPortabilityFinding => ({
      id, ruleCode, tier, category: 'connection', surface: 'connection', nodeName: id, title: id, message: id
    })
    const paths = [finding('in', 'PORT010', 'missingDependency'), finding('out', 'PORT010', 'missingDependency')]
    const translated = finding('oledb', 'PORT003', 'translatedCrossPlatform')
    const report = (blockers: SsisPortabilityFinding[], infoNotes: SsisPortabilityFinding[], findings: SsisPortabilityFinding[]): SsisPortabilityReport => ({
      packageId: 'pkg-1', packageName: 'CopyCsv', protectionLevel: 'DontSaveSensitive', overallTier: 'missingDependency',
      summary: { overallTier: 'missingDependency', nativeCount: 1, translatedCount: 0, windowsRequiredCount: 0, missingDependencyCount: 2, hybridEligible: false, hybridBlockedReasons: [] },
      findings, nodeTiers: {}, truncated: false, elapsedMs: 5, selectedTargetId: SSIS_TARGET_LOCAL_CP_ID, resolvedTargetId: SSIS_TARGET_LOCAL_CP_ID,
      targetVerdict: {
        targetId: SSIS_TARGET_LOCAL_CP_ID, targetKind: 'localDotnet', canExecute: blockers.length === 0,
        effectiveTier: blockers.length > 0 ? 'missingDependency' : 'nativeCrossPlatform', summary: 'Verdict.', blockers, warnings: [], infoNotes, recommendedActions: []
      },
      analyzedAt: new Date().toISOString()
    })
    const native = paths.map(f => ({ ...f, tier: 'nativeCrossPlatform' as const }))
    const pill = (value: SsisPortabilityReport) => {
      const html = renderToStaticMarkup(createElement(PortabilityDrawer, {
        open: true, report: value, loading: false, packageId: 'pkg-1', onReanalyze: () => {}, onJumpToNode: () => {}, onClose: () => {}
      }))
      const [, tone, text] = /ssis-port-tier-pill ([\w-]+)".*?<span>([^<]*)<\/span>/.exec(html) ?? []
      return { pill: tone, text, blockers: /<span>Blockers<\/span><strong>(\d+)/.exec(html)?.[1] }
    }

    // A Windows path blocks on Linux and macOS only: ready on this target, with a note for each finding.
    const ready = report([], [...native, translated], [...paths, translated])
    expect(buildPortabilityBadge(ready, false)).toMatchObject({ label: '1 Translated', tone: 'translated' })
    expect(pill(ready)).toEqual({ pill: 'is-translated', text: portabilityTierLabel('translatedCrossPlatform'), blockers: '0' })

    // A Windows target passes over the same findings without a note.
    const silent = report([], [], paths)
    expect(buildPortabilityBadge(silent, false)).toMatchObject({ label: '100% Native', tone: 'native' })
    expect(pill(silent)).toEqual({ pill: 'is-native', text: portabilityTierLabel('nativeCrossPlatform'), blockers: '0' })

    // A Windows target runs its Windows-only tasks natively, whatever the package needs elsewhere.
    const windowsOnly = finding('script', 'PORT001', 'windowsRequired')
    const elsewhere = { nativeCount: 1, translatedCount: 0, windowsRequiredCount: 1, missingDependencyCount: 0, hybridEligible: true, hybridBlockedReasons: [], overallTier: 'windowsRequired' as const }
    const windows = { ...report([], [], [windowsOnly, translated]), overallTier: 'windowsRequired' as const, summary: elsewhere }
    expect(buildPortabilityBadge(windows, false)).toMatchObject({ label: '100% Native', tone: 'native' })
    expect(pill(windows)).toEqual({ pill: 'is-native', text: portabilityTierLabel('nativeCrossPlatform'), blockers: '0' })

    // Hybrid Split runs the same task in its Windows slice, which its note says by another tier.
    const hybrid = { ...windows, targetVerdict: { ...windows.targetVerdict!, targetKind: 'hybridSplit' as const, effectiveTier: 'translatedCrossPlatform' as const, infoNotes: [{ ...windowsOnly, tier: 'translatedCrossPlatform' as const }] } }
    expect(buildPortabilityBadge(hybrid, false)).toMatchObject({ label: '1 Translated', tone: 'translated' })
    expect(pill(hybrid)).toEqual({ pill: 'is-translated', text: portabilityTierLabel('translatedCrossPlatform'), blockers: '0' })
    // Without a verdict the package is judged as a whole.
    expect(buildPortabilityBadge({ ...windows, targetVerdict: undefined } as SsisPortabilityReport, false)).toMatchObject({ label: '1 Windows-Only' })

    const blocked = report(paths, [], paths)
    expect(buildPortabilityBadge(blocked, false)).toMatchObject({ label: '2 Blockers', tone: 'blocker' })
    expect(pill(blocked)).toEqual({ pill: 'is-blocker', text: portabilityTierLabel('missingDependency'), blockers: '2' })
  })

  it('guards against out-of-order portability responses in SsisStudioService', async () => {
    let resolveFirst!: (report: SsisPortabilityReport) => void
    let resolveSecond!: (report: SsisPortabilityReport) => void
    let call = 0

    const makeReport = (targetId: string, windowsCount: number): SsisPortabilityReport => ({
      packageId: 'pkg-1',
      packageName: 'LoadSales',
      protectionLevel: 'DontSaveSensitive',
      overallTier: windowsCount > 0 ? 'windowsRequired' : 'nativeCrossPlatform',
      summary: {
        overallTier: windowsCount > 0 ? 'windowsRequired' : 'nativeCrossPlatform',
        nativeCount: 3,
        translatedCount: 0,
        windowsRequiredCount: windowsCount,
        missingDependencyCount: 0,
        hybridEligible: false,
        hybridBlockedReasons: []
      },
      findings: [],
      nodeTiers: {},
      truncated: false,
      elapsedMs: 5,
      selectedTargetId: targetId,
      resolvedTargetId: targetId,
      analyzedAt: new Date().toISOString()
    })

    const mockApi: Partial<SsisStudioApi> = {
      getWorkspace: async () => ({
        ok: true,
        value: {
          ...emptySsisWorkspace('win32'),
          kind: 'standalone',
          standalonePackage: {
            id: 'pkg-1',
            name: 'LoadSales',
            relativePath: 'LoadSales.dtsx',
            entryPoint: true,
            protectionLevel: 'DontSaveSensitive',
            executableCount: 3,
            hasLayoutSidecar: false
          }
        }
      }),
      listRecent: async () => ({ ok: true, value: [] }),
      listVault: async () => ({ ok: true, value: { available: true, entries: [] } }),
      onWorkspaceChanged: () => () => {},
      onRecentChanged: () => () => {},
      listExecutionTargets: async () => ({
        ok: true,
        value: { selectedTargetId: SSIS_TARGET_AUTO_ID, resolvedTargetId: SSIS_TARGET_LOCAL_WINDOWS_ID, targets: [] }
      }),
      analyzePortability: async () => {
        call++
        const report = await new Promise<SsisPortabilityReport>(r => {
          if (call === 1) resolveFirst = r
          else resolveSecond = r
        })
        return { ok: true, value: report }
      }
    }

    const svc = new SsisStudioService({
      platform: 'win32',
      confirmClose: async () => ({ ok: true, value: 'discard' }),
      ssisStudio: mockApi as SsisStudioApi
    })
    services.push(svc)

    const p1 = svc.analyzePortability('pkg-1', SSIS_TARGET_LOCAL_WINDOWS_ID)
    const p2 = svc.analyzePortability('pkg-1', SSIS_TARGET_LOCAL_CP_ID)

    // Second request finishes first, then stale first request finishes later — stale result must be ignored!
    resolveSecond(makeReport(SSIS_TARGET_LOCAL_CP_ID, 2))
    await p2
    expect(svc.getSnapshot().portabilityByPackage['pkg-1']?.report?.resolvedTargetId).toBe(SSIS_TARGET_LOCAL_CP_ID)
    expect(svc.getSnapshot().portabilityByPackage['pkg-1']?.report?.summary.windowsRequiredCount).toBe(2)

    resolveFirst(makeReport(SSIS_TARGET_LOCAL_WINDOWS_ID, 0))
    await p1
    expect(svc.getSnapshot().portabilityByPackage['pkg-1']?.report?.resolvedTargetId).toBe(SSIS_TARGET_LOCAL_CP_ID)
    expect(svc.getSnapshot().portabilityByPackage['pkg-1']?.report?.summary.windowsRequiredCount).toBe(2)
  })

  it('PortabilityDrawer resets removed categoryFilter, searches surface names/labels, and traps focus in the migration modal', async () => {
    const reportA: SsisPortabilityReport = {
      packageId: 'pkg-1',
      packageName: 'Sales',
      protectionLevel: 'DontSaveSensitive',
      overallTier: 'windowsRequired',
      summary: {
        overallTier: 'windowsRequired',
        nativeCount: 1,
        translatedCount: 0,
        windowsRequiredCount: 2,
        missingDependencyCount: 0,
        hybridEligible: true,
        hybridBlockedReasons: []
      },
      findings: [
        {
          id: 'f-script',
          ruleCode: 'PORT007',
          tier: 'windowsRequired',
          category: 'script',
          surface: 'controlFlow',
          nodeId: '{1}',
          nodeName: 'LegacyScript',
          title: 'Tier A Script Task',
          message: 'Requires Windows.',
          remediation: { kind: 'migrateTierB', label: 'Migrate to Tier B', scriptSourcePath: 'scripts/LegacyScript' }
        },
        {
          id: 'f-conn',
          ruleCode: 'PORT005',
          tier: 'windowsRequired',
          category: 'connection',
          surface: 'dataFlow',
          nodeId: '{2}',
          nodeName: 'ExcelDst',
          title: 'Excel Destination',
          message: 'ACE provider required.'
        }
      ],
      nodeTiers: {},
      truncated: false,
      elapsedMs: 10,
      selectedTargetId: SSIS_TARGET_LOCAL_CP_ID,
      resolvedTargetId: SSIS_TARGET_LOCAL_CP_ID,
      analyzedAt: new Date().toISOString()
    }

    const reportB: SsisPortabilityReport = {
      ...reportA,
      findings: [reportA.findings[1]!]
    }

    const onPreviewTierBMigration = vi.fn().mockResolvedValue({
      projectId: 'proj-1',
      sourcePath: 'scripts/LegacyScript',
      kind: 'scriptTask',
      canMigrate: true,
      previewToken: 'tok-1',
      blockers: [],
      warnings: [],
      changes: ['Converted ScriptMain'],
      files: [{ relativePath: 'ScriptMain.cs', originalContent: 'class A {}', migratedContent: 'class B {}', changed: true }]
    })

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    domCleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    const renderDrawer = (report: SsisPortabilityReport, workspaceTrusted = true) => {
      act(() => {
        root.render(createElement(PortabilityDrawer, {
          open: true,
          report,
          loading: false,
          projectId: 'proj-1',
          packageId: 'pkg-1',
          workspaceTrusted,
          onReanalyze: vi.fn(),
          onJumpToNode: vi.fn(),
          onPreviewTierBMigration,
          onApplyTierBMigration: vi.fn(),
          onClose: vi.fn()
        }))
      })
    }

    renderDrawer(reportA)

    // Select 'script' category, then update report so 'script' category disappears -> resets to 'all' so remaining finding is visible!
    const catSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Filter by Portability Category"]')!
    act(() => {
      catSelect.value = 'script'
      catSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(host.querySelectorAll('[role="listitem"]')).toHaveLength(1)

    renderDrawer(reportB)
    expect(catSelect.value).toBe('all')
    expect(host.querySelectorAll('[role="listitem"]')).toHaveLength(1)
    expect(host.textContent).toContain('ExcelDst')

    // Search matches surface label ('Data Flow') and raw surface ('dataFlow')
    renderDrawer(reportA)
    const searchInput = host.querySelector<HTMLInputElement>('input[aria-label="Filter Portability Findings"]')!
    const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    act(() => {
      setVal.call(searchInput, 'Data Flow')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(host.querySelectorAll('[role="listitem"]')).toHaveLength(1)
    expect(host.textContent).toContain('ExcelDst')

    // Clear search, open migration preview modal -> Tab wraps focus inside modal (trapFocus) & Escape closes it
    act(() => {
      setVal.call(searchInput, '')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const migrateBtn = host.querySelector<HTMLButtonElement>('[data-testid="ssis-port-migrate-tierb-btn"]')!
    await act(async () => {
      migrateBtn.click()
      await Promise.resolve()
    })
    const modal = document.querySelector<HTMLElement>('[data-testid="ssis-tierb-migration-modal"]')!
    expect(modal).toBeTruthy()
    // Over the whole window, not inside the dock pane.
    expect(modal.closest('.modal-portal')?.parentElement).toBe(document.body)
    renderDrawer(reportA, false)
    const apply = modal.querySelector<HTMLButtonElement>('[data-testid="ssis-tierb-migration-apply-btn"]')!
    expect(apply.disabled).toBe(true)
    expect(apply.title).toMatch(/Cancel.*Restricted Mode.*status bar.*Trust Folder/)
    expect(modal.querySelector('[data-testid="ssis-tierb-migration-hint"]')?.textContent).toBe(apply.title)
    renderDrawer(reportA)
    expect(apply.disabled).toBe(false)
    const buttons = [...modal.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
    expect(buttons.length).toBeGreaterThanOrEqual(2)
    const lastBtn = buttons[buttons.length - 1]!
    lastBtn.focus()
    const tabEv = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    act(() => { modal.dispatchEvent(tabEv) })
    expect(tabEv.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(buttons[0])

    act(() => {
      modal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(document.querySelector('[data-testid="ssis-tierb-migration-modal"]')).toBeNull()
  })
})
