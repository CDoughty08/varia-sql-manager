import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { IpcMainInvokeEvent } from 'electron'
import { SsisHostSupervisor, execRunResultSchema, type SsisHostSpawnSpec } from '../src/main/ssis-host'
import {
  LocalCrossPlatformPreviewProvider,
  LocalWindowsExecutionProvider,
  SsisExecutionRouter,
  SsisPortabilityService,
  registerSsisStudioPortabilityIpc,
  type LocalWindowsHostLike
} from '../src/main/ssis-studio'
import {
  SSIS_TARGET_AUTO_ID,
  SSIS_TARGET_LOCAL_CP_ID,
  SSIS_TARGET_LOCAL_WINDOWS_ID,
  buildPortabilityBadge,
  type SsisExecutionTargetsSnapshot,
  type SsisPortabilityReport
} from '../src/shared/ssis-studio/portability'
import type { SsisStudioApi } from '../src/shared/contracts'
import { SsisStudioService, emptySsisWorkspace } from '../src/renderer/src/ssis-studio/SsisStudioService'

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

afterEach(async () => {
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

describe('SsisExecutionRouter & LocalWindowsExecutionProvider', () => {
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

  it('resolves Local Windows in Auto mode on Windows while keeping Varia.SsisHost in 0 MB Standby until forceRefresh', async () => {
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
    expect(router.resolveExecutableProvider()).toBeUndefined() // Preview is non-executable until Phase 8C.

    // Rejects unknown target IDs.
    await expect(router.selectTarget('remote:nonexistent')).rejects.toThrow("Unknown SSIS execution target 'remote:nonexistent'")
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

describe('SsisPortabilityService & Electron IPC wiring', () => {
  it('enforces trusted() and strict zod schemas on all 5 portability IPC channels and passes live target capabilities in Restricted Mode', async () => {
    const root = await mkdtemp(join(tmpdir(), 'varia-port-test-'))
    tempDirs.push(root)
    const scriptDir = join(root, 'Scripts', 'CleanRows')
    await mkdir(scriptDir, { recursive: true })
    await writeFile(join(scriptDir, 'varia.script.json'), JSON.stringify({ kind: 'scriptTask', tier: 'tierA' }), 'utf8')
    await writeFile(join(scriptDir, 'ScriptMain.cs'), 'public class ScriptMain { public void Main() { Dts.TaskResult = (int)ScriptResults.Success; } }', 'utf8')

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
              findings: [
                {
                  id: 'f-1',
                  ruleCode: 'PORT020',
                  tier: 'windowsRequired',
                  category: 'Script',
                  surface: 'controlFlow',
                  nodeName: 'Clean Rows Script',
                  title: 'Tier A (.NET Framework 4.7.2) Script Task',
                  message: 'Migrate to Tier B (.NET) for native cross-platform execution.',
                  nodeId: '{SCRIPT-1}',
                  remediation: {
                    kind: 'migrateTierB',
                    label: 'Migrate to Tier B (.NET)',
                    scriptSourcePath: 'Scripts/CleanRows'
                  }
                }
              ],
              nodeTiers: { '{SCRIPT-1}': 'windowsRequired' },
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
      scriptLang: {
        request: vi.fn(async (method: string, params: unknown) => {
          scriptLangCalls.push({ method, params })
          return {
            canMigrate: true,
            blockers: [],
            warnings: [],
            changes: ['Converted ScriptMain to VariaScriptTask'],
            files: [{
              relativePath: 'ScriptMain.cs',
              originalContent: 'public class ScriptMain {}',
              migratedContent: 'public sealed class ScriptMain : VariaScriptTask {}',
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

    // Untrusted sender rejected on every channel.
    for (const handler of handlers.values()) {
      expect(await handler(fakeEvent, {})).toEqual({ ok: false, error: 'Untrusted IPC sender.' })
    }

    allowTrusted = true

    // Analyze passes live targetCapabilities cleanly.
    const analyzeRes = await handlers.get('varia:ssis-studio-portability-analyze')!(fakeEvent, { packageId: 'pkg-1' }) as { ok: true; value: SsisPortabilityReport }
    expect(analyzeRes.ok).toBe(true)
    expect(analyzeRes.value.resolvedTargetId).toBe(SSIS_TARGET_LOCAL_CP_ID)
    expect(analyzeRes.value.findings).toHaveLength(1)
    expect(backendCalls[0]?.method).toBe('ssisStudio.portability.analyze')
    expect((backendCalls[0]?.params as { targetCapabilities?: { kind: string } }).targetCapabilities?.kind).toBe('localCrossPlatform')

    // Preview Tier B migration reads C# files safely and calls scriptLang.migrateTierB.
    const previewRes = await handlers.get('varia:ssis-studio-portability-preview-tier-b')!(fakeEvent, {
      projectId: 'proj-1',
      packageId: 'pkg-1',
      sourcePath: 'Scripts/CleanRows'
    }) as { ok: true; value: { canMigrate: boolean; files: Array<{ relativePath: string; changed: boolean }> } }
    expect(previewRes.ok).toBe(true)
    expect(previewRes.value.canMigrate).toBe(true)
    expect(previewRes.value.files[0]?.relativePath).toBe('ScriptMain.cs')
    expect(scriptLangCalls[0]?.method).toBe('scriptLang.migrateTierB')

    // Path traversal is refused cleanly.
    const traversalRes = await handlers.get('varia:ssis-studio-portability-preview-tier-b')!(fakeEvent, {
      projectId: 'proj-1',
      sourcePath: '../outside-workspace'
    }) as { ok: false; error: string }
    expect(traversalRes.ok).toBe(false)

    // Apply Tier B migration calls backend and refreshes project summary.
    const applyRes = await handlers.get('varia:ssis-studio-portability-apply-tier-b')!(fakeEvent, {
      projectId: 'proj-1',
      sourcePath: 'Scripts/CleanRows',
      updatedSourceFiles: { 'ScriptMain.cs': 'public sealed class ScriptMain : VariaScriptTask {}' }
    }) as { ok: true; value: { newTier: string; updatedFiles: string[] } }
    expect(applyRes.ok).toBe(true)
    expect(applyRes.value.newTier).toBe('tierB')
    expect(refreshSummary).toHaveBeenCalledWith('proj-1')
  })
})

describe('Portability UI helpers & SsisStudioService stale-result guard', () => {
  it('computes semantic RunBar split-pill badges across all 4 portability tiers', () => {
    expect(buildPortabilityBadge(null, true).label).toBe('Checking...')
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
    expect(buildPortabilityBadge({
      ...baseReport,
      overallTier: 'translatedCrossPlatform',
      summary: { ...baseReport.summary, translatedCount: 2 }
    }, false)).toMatchObject({ label: '2 Translated', tone: 'translated', compactCount: '2' })
    expect(buildPortabilityBadge({
      ...baseReport,
      overallTier: 'windowsRequired',
      summary: { ...baseReport.summary, windowsRequiredCount: 1 }
    }, false)).toMatchObject({ label: '1 Windows-Only', tone: 'windows', compactCount: '1' })
    expect(buildPortabilityBadge({
      ...baseReport,
      overallTier: 'missingDependency',
      summary: { ...baseReport.summary, missingDependencyCount: 3 }
    }, false)).toMatchObject({ label: '3 Blockers', tone: 'blocker', compactCount: '3' })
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
})
