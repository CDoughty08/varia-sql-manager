// @vitest-environment happy-dom
// Cross-platform contract & UI tests for PR 5B: Local Execution, Partial Subset Run, Live Row Counts & Pause at Start.
// Uses Node mock sidecars ONLY (never spawns Release .NET binaries), keeping the .NET-free docs CI lane green!
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SsisHostExecutionClient } from '../src/main/ssis-host/execution-client'
import { SsisHostSupervisor } from '../src/main/ssis-host/supervisor'
import type { SsisHostSpawnSpec } from '../src/main/ssis-host/spawn-spec'
import { SsisExecutionService, SsisExecutionUntrustedError } from '../src/main/ssis-studio/execution'
import { createPinnedExecutionTransport, createRoutedSsisHostTransport, SsisExecutionRouter } from '../src/main/ssis-studio/execution-router'
import { LocalWindowsExecutionProvider } from '../src/main/ssis-studio/local-windows-provider'
import { ssisStartExecutionSchema, type SsisExecutionEvent, type SsisExecutionLogEntry, type SsisNodeExecutionStatus } from '../src/shared/ssis-studio/execution'
import type { SsisPerfSnapshot } from '../src/shared/ssis-studio/perf'
import type { SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'
import { windows } from '../src/renderer/src/core/windows'
import { LongRunService } from '../src/renderer/src/services/long-runs'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import AttachDebuggerBanner from '../src/renderer/src/ssis-studio/AttachDebuggerBanner'
import RunBar, { ExecutionOutputDock, formatRunTime } from '../src/renderer/src/ssis-studio/RunBar'
import { runBarClock } from '../src/renderer/src/ssis-studio/services/types'
import ExecutionOutputLog, {
  buildExecutionOutputGroups,
  formatLogEntryForCopy,
  formatVisibleOutputForCopy,
  type ExecutionOutputLogEntry
} from '../src/renderer/src/ssis-studio/ExecutionOutputLog'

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

const sampleDtsx = `<?xml version="1.0"?>
<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="DailyWarehouseLoad">
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType="Microsoft.ExecuteSQLTask" DTS:ObjectName="Prepare Staging" />
    <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="Load FactSales" />
  </DTS:Executables>
</DTS:Executable>`

class EventCollector {
  readonly events: SsisExecutionEvent[] = []
  private readonly waiters: { predicate: (e: SsisExecutionEvent) => boolean; resolve: (e: SsisExecutionEvent) => void }[] = []

  push = (event: SsisExecutionEvent): void => {
    this.events.push(event)
    for (let i = this.waiters.length - 1; i >= 0; i--) {
      if (this.waiters[i]!.predicate(event)) {
        const [waiter] = this.waiters.splice(i, 1)
        waiter!.resolve(event)
      }
    }
  }

  waitFor(predicate: (e: SsisExecutionEvent) => boolean): Promise<SsisExecutionEvent> {
    const existing = this.events.find(predicate)
    if (existing) return Promise.resolve(existing)
    return new Promise(resolveEvent => {
      this.waiters.push({ predicate, resolve: resolveEvent })
    })
  }
}

function scriptRuntime(project: boolean) {
  const supervisor = new SsisHostSupervisor(mockHostSpec('script-runtime'), { platform: 'win32' })
  const provider = new LocalWindowsExecutionProvider(supervisor, { platform: 'win32' })
  const router = new SsisExecutionRouter(project ? {} : { initialSelectedTargetId: provider.targetId })
  router.register(provider)
  const events = new EventCollector()
  const client = new SsisHostExecutionClient({ host: createRoutedSsisHostTransport(router), onEvent: events.push })
  let snapshot = sampleDtsx
  const service = new SsisExecutionService({
    router, client,
    trust: { isTrusted: async () => true },
    session: {
      resolvePackageTarget: packageId => ({
        packageId, canonicalRoot: '/repo', canonicalPath: '/repo/' + packageId + '.dtsx',
        relativePath: packageId + '.dtsx', projectKey: 'key', ...(project ? { projectId: 'project' } : {})
      }),
      resolveConnectionProject: () => ({
        projectId: 'project', projectName: 'P', projectKey: 'key', solutionSessionId: 'one', packages: [],
        canonicalRoot: '/repo', canonicalPath: '/repo/P.dtproj', isStandalone: false
      }),
      invokeBackend: vi.fn().mockImplementation(async (method: string) => {
        // Embedded scripts have no external build refs. The backend inspects the prepared snapshot.
        const requiresIsolatedWindowsHost = snapshot !== sampleDtsx
        if (method === 'ssisStudio.readPackageXml') return { packageName: 'Test', packageXml: snapshot, requiresIsolatedWindowsHost }
        expect(method).toBe('ssisStudio.diagnostics.buildValidationProjectStream')
        const bytes = Buffer.from(snapshot)
        return {
          packageEntryName: 'Test.dtsx', requiresIsolatedWindowsHost, totalBytes: bytes.length, chunked: false,
          sha256: createHash('sha256').update(bytes).digest('hex'), ispacBase64: bytes.toString('base64')
        }
      })
    }
  })
  const run = async (packageId: string, action?: string) => {
    snapshot = action
      ? `<ScriptProject Name="ST_${packageId}"><BinaryItem>${Buffer.from(action).toString('base64')}</BinaryItem></ScriptProject>`
      : sampleDtsx
    const started = await service.start({ packageId, scope: 'package' })
    if (!started.supported) throw new Error(started.message)
    const result = await events.waitFor(e => e.type === 'completed' && e.runId === started.runId)
    if (result.type !== 'completed') throw new Error('Expected a completed run')
    return result
  }
  return { supervisor, run }
}

const cleanups: (() => void)[] = []

function mountUi(element: React.ReactElement): HTMLDivElement {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  act(() => { root.render(element) })
  cleanups.push(() => {
    act(() => { root.unmount() })
    host.remove()
  })
  return host
}

afterEach(() => {
  cleanups.splice(0).reverse().forEach(fn => fn())
  vi.restoreAllMocks()
})

describe('PR 5B — Main-process SsisExecutionService & SsisHostExecutionClient (Node mock sidecar)', () => {
  it('validates strict zod execution request schemas', () => {
    expect(ssisStartExecutionSchema.safeParse({ packageId: 'pkg-1', scope: 'package' }).success).toBe(true)
    expect(ssisStartExecutionSchema.safeParse({ packageId: 'pkg-1', scope: 'container', targetExecutableId: '{id-1}' }).success).toBe(true)
    expect(ssisStartExecutionSchema.safeParse({ packageId: 'pkg-1', scope: 'subset', selectedExecutableIds: ['a', 'b'], pauseAtStart: true }).success).toBe(true)
    expect(ssisStartExecutionSchema.safeParse({ packageId: 'pkg-1', scope: 'container' }).success).toBe(false)
    expect(ssisStartExecutionSchema.safeParse({ packageId: 'pkg-1', scope: 'subset', selectedExecutableIds: [] }).success).toBe(false)
    expect(ssisStartExecutionSchema.safeParse({ packageId: 'pkg-1', scope: 'package', rawPath: 'C:/evil.dtsx' }).success).toBe(false)
  })

  it('refuses untrusted workspaces with SSIS_UNTRUSTED_WORKSPACE before touching Varia.SsisHost or reading XML', async () => {
    const invokeBackend = vi.fn()
    const clientStart = vi.fn()
    const service = new SsisExecutionService({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-1',
          canonicalRoot: '/repo',
          canonicalPath: '/repo/Daily.dtsx',
          relativePath: 'Daily.dtsx',
          targetServerVersion: 'SQLServer2022'
        }),
        invokeBackend: invokeBackend as never
      },
      trust: { isTrusted: async () => false },
      client: {
        supported: true,
        getActiveRuns: () => [],
        start: clientStart,
        resume: vi.fn(),
        stop: vi.fn(),
        reset: vi.fn()
      }
    })

    await expect(service.start({ packageId: 'pkg-1', scope: 'package' })).rejects.toThrow(SsisExecutionUntrustedError)
    expect(invokeBackend).not.toHaveBeenCalled()
    expect(clientStart).not.toHaveBeenCalled()
  })

  it('returns clean { supported: false, reason: "windows-only" } on non-Windows without reading package XML', async () => {
    const invokeBackend = vi.fn()
    const supervisor = new SsisHostSupervisor(undefined, { platform: 'linux' })
    const client = new SsisHostExecutionClient({ host: supervisor })
    const service = new SsisExecutionService({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-1',
          canonicalRoot: '/repo',
          canonicalPath: '/repo/Daily.dtsx',
          relativePath: 'Daily.dtsx',
          targetServerVersion: 'SQLServer2022'
        }),
        invokeBackend: invokeBackend as never
      },
      trust: { isTrusted: async () => true },
      client,
      hostSupported: () => supervisor.supported
    })

    const res = await service.start({ packageId: 'pkg-1', scope: 'package' })
    expect(res).toEqual({
      supported: false,
      reason: 'windows-only',
      message: expect.stringContaining('Windows')
    })
    expect(invokeBackend).not.toHaveBeenCalled()
    await supervisor.stop()
  })

  it('returns clean { supported: false, reason: "runtime-missing" } when no ManagedDTS band is installed', async () => {
    const supervisor = new SsisHostSupervisor(mockHostSpec('no-bands'), { platform: 'win32' })
    const client = new SsisHostExecutionClient({ host: supervisor })
    try {
      const res = await client.start({
        trusted: true,
        packageId: 'pkg-1',
        packageName: 'DailyWarehouseLoad',
        scope: 'package',
        targetBand: '16.0',
        packageXml: sampleDtsx
      })
      expect(res).toEqual({
        supported: false,
        reason: 'runtime-missing',
        message: expect.stringContaining('15.0 / 16.0 / 17.0')
      })
    } finally {
      await supervisor.stop()
    }
  })

  it('keeps the installed 17.0 host warm across 16.0 runs, including a staged run and a direct client', async () => {
    const supervisor = new SsisHostSupervisor(mockHostSpec('17-only'), { platform: 'win32' })
    const provider = new LocalWindowsExecutionProvider(supervisor, { platform: 'win32' })
    const run = async (direct: boolean, inlineThresholdBytes?: number) => {
      const collector = new EventCollector()
      const host = direct ? supervisor : createPinnedExecutionTransport(provider)
      const client = new SsisHostExecutionClient({ host, onEvent: collector.push, inlineThresholdBytes })
      const started = await client.start({
        trusted: true, packageId: 'pkg-1', packageName: 'DailyWarehouseLoad',
        scope: 'package', targetBand: '16.0', packageXml: sampleDtsx
      })
      expect(started).toMatchObject({ supported: true, targetBand: '17.0' })
      expect(await collector.waitFor(e => e.type === 'completed')).toMatchObject({ status: 'succeeded' })
      expect(supervisor.targetBand).toBe('17.0')
    }
    try {
      await run(false)
      const first = supervisor.currentGeneration
      await run(false, 64)
      expect(supervisor.currentGeneration).toBe(first)
      await run(true)
      expect(supervisor.currentGeneration).toBe(first)
    } finally {
      await supervisor.stop()
    }
  })

  it('runs an edited Script Task under the same VSTA name on Auto and reports the new failure', async () => {
    const { supervisor, run } = scriptRuntime(true)
    const isolated = vi.spyOn(supervisor, 'createIsolatedExecutionHost')
    try {
      const first = await run('Daily', 'Success')
      const edited = await run('Daily', 'Failure')
      expect(first).toMatchObject({ status: 'succeeded', message: 'Success' })
      expect(edited).toMatchObject({ status: 'failed', message: 'Failure', errorCount: 1 })
      expect(edited.ssisHostPid).not.toBe(first.ssisHostPid)
      expect(isolated.mock.results.map(r => r.value?.state.status)).toEqual(['stopped', 'stopped'])
    } finally {
      await supervisor.stop()
    }
  })

  it('keeps script state out of the next Local Windows package and preserves the warm script-free host', async () => {
    const { supervisor, run } = scriptRuntime(false)
    try {
      const warm = await run('Safe')
      const writer = await run('Writer', 'Mutate')
      const reader = await run('Reader', 'Check')
      const after = await run('Safe')
      expect(writer).toMatchObject({ status: 'succeeded', message: 'Mutate' })
      expect(reader).toMatchObject({ status: 'succeeded', message: 'Check' })
      expect(new Set([warm.ssisHostPid, writer.ssisHostPid, reader.ssisHostPid]).size).toBe(3)
      expect(after).toMatchObject({ status: 'succeeded', message: 'No script', ssisHostPid: warm.ssisHostPid })
    } finally {
      await supervisor.stop()
    }
  })

  it('retires a private Windows host when the installed runtime probe prevents launch', async () => {
    const supervisor = new SsisHostSupervisor(mockHostSpec('no-bands'), { platform: 'win32' })
    const isolated = vi.spyOn(supervisor, 'createIsolatedExecutionHost')
    const client = new SsisHostExecutionClient({ host: supervisor })
    try {
      const result = await client.start({
        trusted: true, packageId: 'pkg', packageName: 'Task', scope: 'package', targetBand: '16.0',
        packageXml: sampleDtsx, isolateWindowsHost: true
      })
      expect(result).toMatchObject({ supported: false, reason: 'runtime-missing' })
      expect(isolated.mock.results[0]?.value?.state.status).toBe('stopped')
      expect(supervisor.state.status).toBe('standby')
    } finally {
      await supervisor.stop()
    }
  })

  it('keeps the busy guard for an installed project version and switches only when idle', async () => {
    const supervisor = new SsisHostSupervisor(mockHostSpec(), { platform: 'win32' })
    const provider = new LocalWindowsExecutionProvider(supervisor, { platform: 'win32' })
    const collector = new EventCollector()
    const client = new SsisHostExecutionClient({ host: createPinnedExecutionTransport(provider), onEvent: collector.push })
    try {
      const started = await client.start({
        trusted: true, packageId: 'pkg-1', packageName: 'DailyWarehouseLoad', pauseAtStart: true,
        scope: 'package', targetBand: '17.0', packageXml: sampleDtsx
      })
      if (!started.supported) throw new Error('Expected a paused run')
      await collector.waitFor(e => e.type === 'paused')
      const first = supervisor.currentGeneration
      await provider.probe('15.0') // Not installed, so another launch would use the same 17.0 runtime.
      await expect(provider.probe('16.0')).rejects.toMatchObject({ code: 'SSIS_HOST_BAND_BUSY' })
      expect(supervisor.currentGeneration).toBe(first)
      await client.resume(started.runId)
      await collector.waitFor(e => e.type === 'completed')
      await provider.probe('16.0')
      expect(supervisor.currentGeneration).toBe(first + 1)
      expect(supervisor.targetBand).toBe('16.0')
    } finally {
      await supervisor.stop()
    }
  })

  it('streams started, nodeStatus, rowCounts, log, and completed over real Protocol v2 Node mock sidecar (including chunked staging)', async () => {
    const collector = new EventCollector()
    const supervisor = new SsisHostSupervisor(mockHostSpec('ok'), { platform: 'win32' })
    const client = new SsisHostExecutionClient({
      host: supervisor,
      onEvent: collector.push,
      inlineThresholdBytes: 64
    })

    try {
      const started = await client.start({
        trusted: true,
        packageId: 'pkg-1',
        packageName: 'DailyWarehouseLoad',
        scope: 'package',
        targetBand: '16.0',
        packageXml: sampleDtsx
      })
      expect(started.supported).toBe(true)
      const done = await collector.waitFor(e => e.type === 'completed')
      expect(done.type === 'completed' && done.status).toBe('succeeded')
      expect(collector.events.some(e => e.type === 'started')).toBe(true)
      expect(collector.events.some(e => e.type === 'nodeStatus')).toBe(true)
      expect(collector.events.some(e => e.type === 'rowCounts')).toBe(true)
      expect(collector.events.some(e => e.type === 'log')).toBe(true)
      expect(client.getActiveRuns()).toEqual([])
    } finally {
      await supervisor.stop()
    }
  })

  it('supports Pause-at-Start PID surfacing, Resume release, and Stop/CANCEL', async () => {
    const collector = new EventCollector()
    const supervisor = new SsisHostSupervisor(mockHostSpec('ok'), { platform: 'win32' })
    const client = new SsisHostExecutionClient({
      host: supervisor,
      onEvent: collector.push
    })

    try {
      const pausedRun = await client.start({
        trusted: true,
        packageId: 'pkg-pause',
        packageName: 'DailyWarehouseLoad',
        scope: 'subset',
        selectedExecutableIds: ['Load FactSales'],
        targetBand: '16.0',
        packageXml: sampleDtsx,
        pauseAtStart: true
      })
      expect(pausedRun.supported).toBe(true)
      if (!pausedRun.supported) throw new Error('Expected supported')

      const pausedEv = await collector.waitFor(e => e.type === 'paused' && e.runId === pausedRun.runId)
      expect(pausedEv.type === 'paused' && pausedEv.ssisHostPid).toBeGreaterThan(0)
      expect(pausedEv.type === 'paused' && pausedEv.scriptProxyPid).toBeGreaterThan(0)
      expect(client.getActiveForPackage('pkg-pause')?.status).toBe('paused')

      const resumedRes = await client.resume(pausedRun.runId)
      expect(resumedRes.resumed).toBe(true)

      const completedEv = await collector.waitFor(e => e.type === 'completed' && e.runId === pausedRun.runId)
      expect(completedEv.type === 'completed' && completedEv.status).toBe('succeeded')

      const stoppedRun = await client.start({
        trusted: true,
        packageId: 'pkg-stop',
        packageName: 'DailyWarehouseLoad',
        scope: 'package',
        targetBand: '16.0',
        packageXml: sampleDtsx,
        pauseAtStart: true
      })
      expect(stoppedRun.supported).toBe(true)
      if (!stoppedRun.supported) throw new Error('Expected supported')

      await collector.waitFor(e => e.type === 'paused' && e.runId === stoppedRun.runId)
      const stopRes = await client.stop(stoppedRun.runId)
      expect(stopRes.stopped).toBe(true)

      const cancelledEv = await collector.waitFor(e => e.type === 'completed' && e.runId === stoppedRun.runId)
      expect(cancelledEv.type === 'completed' && cancelledEv.status).toBe('cancelled')
    } finally {
      await supervisor.stop()
    }
  })
})

describe('PR 5B — ssis.localRun LongRun scope isolation (close/reload guarded; Restart SQL Backend unblocked)', () => {
  it('registers ssis.localRun with scope=local during active local execution and never blocks restartRefusal', async () => {
    const setLongRuns = vi.fn().mockResolvedValue({ ok: true, value: undefined })
    const longRuns = new LongRunService({ api: { setLongRuns } })

    let execListener: ((ev: SsisExecutionEvent) => void) | undefined
    const service = new SsisStudioService({
      platform: 'win32',
      confirmClose: async () => ({ ok: true, value: 'discard' as const }),
      ssisStudio: {
        getWorkspace: async () => ({
          ok: true,
          value: {
            kind: 'standalone',
            solutionId: 'sol-1',
            name: 'DailyWarehouseLoad.dtsx',
            displayLocation: 'C:\\DailyWarehouseLoad.dtsx',
            trusted: true,
            projects: [],
            standalonePackage: {
              id: 'pkg-1',
              name: 'DailyWarehouseLoad.dtsx',
              relativePath: 'DailyWarehouseLoad.dtsx',
              entryPoint: true,
              protectionLevel: 'DontSaveSensitive',
              executableCount: 1,
              hasLayoutSidecar: false
            },
            vaultAvailable: false,
            hostState: { supported: true, status: 'standby' }
          }
        }),
        listRecent: async () => ({ ok: true, value: [] }),
        listVault: async () => ({ ok: true, value: { available: false, entries: [] } }),
        openSolutionDialog: async () => ({ ok: true, value: null }),
        openStandaloneDialog: async () => ({ ok: true, value: null }),
        pickProjectFolder: async () => ({ ok: true, value: null }),
        createProject: async () => ({ ok: false, error: 'unused' }),
        closeSolution: async () => ({ ok: false, error: 'unused' }),
        loadProject: async () => ({ ok: false, error: 'unused' }),
        unloadProject: async () => ({ ok: false, error: 'unused' }),
        unlockProject: async () => ({ ok: false, error: 'unused' }),
        setStartupProject: async () => ({ ok: false, error: 'unused' }),
        trustWorkspace: async () => ({ ok: false, error: 'unused' }),
        revokeTrust: async () => ({ ok: false, error: 'unused' }),
        forgetProjectPassword: async () => ({ ok: false, error: 'unused' }),
        clearVault: async () => ({ ok: false, error: 'unused' }),
        openRecent: async () => ({ ok: true, value: null }),
        pinRecent: async () => ({ ok: true, value: [] }),
        removeRecent: async () => ({ ok: true, value: [] }),
        probeHost: async () => ({ ok: true, value: { supported: false, status: 'unsupported' } }),
        setSecret: async () => ({ ok: true, value: { stored: true } }),
        getProjectParams: async () => ({ ok: false, error: 'unused' }),
        saveProjectParams: async () => ({ ok: false, error: 'unused' }),
        getPackageVariables: async () => ({ ok: false, error: 'unused' }),
        savePackageVariables: async () => ({ ok: false, error: 'unused' }),
        evaluateExpression: async () => ({ ok: false, error: 'unused' }),
        loadPackageGraph: async () => ({ ok: false, error: 'unused' }),
        savePackageGraph: async () => ({ ok: false, error: 'unused' }),
        savePackageLayout: async () => ({ ok: false, error: 'unused' }),
        cancel: async () => ({ ok: true, value: { cancelled: 0 } }),
        startExecution: async () => ({
          ok: true,
          value: {
            supported: true,
            runId: 'run-local-1',
            packageId: 'pkg-1',
            packageName: 'DailyWarehouseLoad',
            scope: 'package',
            targetBand: '16.0',
            pauseAtStart: false
          }
        }),
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {},
        onExecutionEvent: cb => {
          execListener = cb
          return () => { execListener = undefined }
        }
      }
    })
    const binding = service.useLongRuns(longRuns)

    const startRes = await service.startLocalExecution({ packageId: 'pkg-1', scope: 'package' }, 'DailyWarehouseLoad')
    expect(startRes.supported).toBe(true)

    expect(longRuns.closeRefusal()).toContain('A local SSIS execution is running on DailyWarehouseLoad')
    expect(longRuns.restartRefusal()).toBeUndefined()
    expect(setLongRuns).toHaveBeenLastCalledWith({
      runs: [{ kind: 'ssis.localRun', server: 'DailyWarehouseLoad', scope: 'local' }],
      total: 1,
      serverTotal: 0
    })

    execListener?.({
      type: 'completed',
      runId: 'run-local-1',
      packageId: 'pkg-1',
      status: 'succeeded',
      elapsedMs: 120,
      errorCount: 0,
      warningCount: 0,
      droppedEvents: 0,
      message: 'Done.'
    })

    expect(longRuns.closeRefusal()).toBeUndefined()
    expect(longRuns.getSnapshot().runs).toEqual([])

    binding.dispose()
    service.dispose()
    longRuns.dispose()
  })
})

describe('PR 5B — RunBar, ExecutionOutputDock & AttachDebuggerBanner UI', () => {
  it('renders RunBar controls, Run Selected, Pause at Start toggle, status chip, and filterable Output dock', () => {
    const onStop = vi.fn()
    const runBarHost = mountUi(createElement(RunBar, {
      status: 'running',
      startedAtMs: Date.now() - 4200,
      selectedCount: 2,
      pauseAtStart: true,
      outputOpen: true,
      errorCount: 1,
      warningCount: 2,
      onRunPackage: vi.fn(),
      onRunSelected: vi.fn(),
      onTogglePauseAtStart: vi.fn(),
      onStop,
      onToggleOutput: vi.fn()
    }))

    expect(runBarHost.textContent).toContain('Run Package')
    // The count is in the tooltip: in the label it moved every button after it as the selection changed.
    const runSelected = Array.from(runBarHost.querySelectorAll('button')).find(btn => btn.textContent?.startsWith('Run Selected'))!
    expect(runSelected.textContent).toBe('Run Selected')
    expect(runSelected.title).toContain('2')
    // In a narrow bar it folds into More Actions, so that running the package and stopping it stay in view.
    const folds = (label: string) => Array.from(runBarHost.querySelectorAll('button')).find(btn => btn.textContent === label)!.hasAttribute('data-overflow-item')
    expect(['Run Package', 'Run Selected', 'Stop'].map(folds)).toEqual([false, true, false])
    expect(runBarHost.textContent).toContain('Pause at Start')
    expect(runBarHost.textContent).toContain('Running')
    expect(runBarHost.querySelector('[data-testid="ssis-run-elapsed"]')).toBeTruthy()

    const stopBtn = Array.from(runBarHost.querySelectorAll('button')).find(btn => btn.textContent?.includes('Stop'))!
    expect(stopBtn.disabled).toBe(false)
    act(() => { stopBtn.click() })
    expect(onStop).toHaveBeenCalledTimes(1)

    const entries: SsisExecutionLogEntry[] = [
      { seq: 1, timestamp: '2026-12-05T03:00:00.000Z', level: 'info', source: 'Prepare Staging', message: 'Started task.' },
      { seq: 2, timestamp: '2026-12-05T03:00:01.000Z', level: 'warning', source: 'Load FactSales', message: '36 unmatched rows.' },
      { seq: 3, timestamp: '2026-12-05T03:00:02.000Z', level: 'rows', source: 'OLE DB Source', message: 'Wrote batch.', rows: 142800 },
      { seq: 4, timestamp: '2026-12-05T03:00:03.000Z', level: 'error', source: 'Archive Batch', message: 'Access denied.' }
    ]

    const dockHost = mountUi(createElement(ExecutionOutputDock, {
      open: true,
      status: 'failed',
      packageName: 'DailyWarehouseLoad',
      ssisHostPid: 18492,
      scriptProxyPid: 21044,
      entries,
      errorCount: 1,
      warningCount: 1,
      droppedCount: 0,
      onClear: vi.fn(),
      onClose: vi.fn()
    }))

    const number = new Intl.NumberFormat().format
    const rows = `${number(142_800)} rows`
    expect(dockHost.textContent).toContain(rows)
    const filters = dockHost.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Output Event Filters"] [role="radio"]')
    expect([...filters].map(button => button.textContent)).toEqual([`All ${number(4)}`, `Errors ${number(1)}`, `Warnings ${number(1)}`, `Info ${number(1)}`, `Row Counts ${number(1)}`])
    expect([...filters].map(button => button.tabIndex)).toEqual([0, -1, -1, -1, -1])
    act(() => {
      filters[0]!.focus()
      filters[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    expect(document.activeElement).toBe(filters[1])
    expect(filters[1]!.getAttribute('aria-checked')).toBe('true')
    expect(dockHost.textContent).toContain('Access denied.')
    expect(dockHost.textContent).not.toContain('Started task.')

    act(() => { filters[4]!.click() })
    expect(dockHost.textContent).toContain(rows)
    expect(dockHost.textContent).not.toContain('Access denied.')
  })

  it('renders AttachDebuggerBanner with both Varia.SsisHost PID and .NET Script Proxy PID plus Copy/Resume/Stop', async () => {
    const onResume = vi.fn()
    const onStop = vi.fn()
    const onCopyPid = vi.fn()

    const host = mountUi(createElement(AttachDebuggerBanner, {
      runId: 'run-42',
      ssisHostPid: 18492,
      scriptProxyPid: 21044,
      targetBand: '16.0',
      onResume,
      onStop,
      onCopyPid
    }))

    expect(host.querySelector('.ssis-attach-chip')?.textContent).toBe('Paused')
    const popover = document.body.querySelector('.ssis-attach-banner')!
    expect(popover).not.toBeNull()
    expect(popover.querySelector('[data-testid="ssis-host-pid"]')?.textContent).toBe('18492')
    expect(popover.querySelector('[data-testid="ssis-script-proxy-pid"]')?.textContent).toBe('21044')

    const buttons = Array.from(popover.querySelectorAll('button'))
    const copyHostBtn = buttons.find(b => b.textContent?.includes('Copy host PID'))!
    const copyProxyBtn = buttons.find(b => b.textContent?.includes('Copy proxy PID'))!
    const resumeBtn = buttons.find(b => b.textContent?.includes('Resume'))!
    const stopBtn = buttons.find(b => b.textContent?.includes('Stop'))!

    await act(async () => { copyHostBtn.click() })
    expect(onCopyPid).toHaveBeenCalledWith(18492, 'host')
    expect(popover.textContent).toContain('Copied host PID')

    await act(async () => { copyProxyBtn.click() })
    expect(onCopyPid).toHaveBeenCalledWith(21044, 'proxy')
    expect(popover.textContent).toContain('Copied proxy PID')

    await act(async () => { resumeBtn.click() })
    expect(onResume).toHaveBeenCalledWith('run-42')

    await act(async () => { stopBtn.click() })
    expect(onStop).toHaveBeenCalledWith('run-42')
  })

  it.each([
    [undefined, 'Varia.SsisHost (net48 · 16.0):'],
    ['localWindows', 'Varia.SsisHost (net48 · 16.0):'],
    ['remoteWindows', 'Varia.SsisHost (net48 · 16.0, on the remote host):'],
    ['localCrossPlatform', 'Varia.Ssis.Runner (.NET):'],
    ['hybridSplit', 'Varia.Ssis.Runner (.NET):']
  ] as const)('names the process a %s run is paused in', (targetKind, label) => {
    mountUi(createElement(AttachDebuggerBanner, { runId: 'run-42', ssisHostPid: 18492, targetBand: '16.0', targetKind, onResume: vi.fn(), onStop: vi.fn() }))
    const group = [...document.body.querySelectorAll('.ssis-attach-pid-group')].at(-1)!
    expect(group.querySelector('.ssis-attach-pid-label')?.textContent).toBe(label)
    expect(group.querySelector('button')?.title).toContain(`Copy ${label.split(' ')[0]} PID`)
  })

  it('keeps every element of the Run Bar through a run, so nothing appears beside Stop', () => {
    const noop = () => {}
    const bar = (status: 'idle' | 'running' | 'failed') => {
      const host = mountUi(createElement(RunBar, {
        status, ...(status === 'idle' ? {} : { startedAtMs: Date.now() - 4200, elapsedMs: 4200 }), selectedCount: 0, pauseAtStart: false, outputOpen: false, errorCount: 0, warningCount: 0,
        hasPerfMetrics: status !== 'idle', perfSourceLabel: status === 'idle' ? undefined : 'Live', onToggleHeatMap: noop, onToggleTimeline: noop,
        onRunPackage: noop, onRunSelected: noop, onTogglePauseAtStart: noop, onStop: noop, onToggleOutput: noop
      }))
      const row = host.querySelector('.ssis-studio-run-bar')!
      return { parts: [...row.children].map(part => part.tagName + (part.getAttribute('aria-label') ?? '') + part.querySelectorAll('span').length), reserved: [...row.querySelectorAll('.ssis-run-status-chip [data-reserve]')].map(part => part.getAttribute('data-reserve')) }
    }
    const idle = bar('idle')
    expect(idle.reserved).toEqual(['Idle', 'Starting', 'Paused', 'Running', 'Succeeded', 'Failed', 'Canceled'])
    expect(bar('running')).toEqual(idle)
    expect(bar('failed')).toEqual(idle)
  })

  it('shows the time of a finished run as the Timeline and the log do', () => {
    expect([95, 5_860, 20_960, 125_000].map(ms => formatRunTime(ms, true))).toEqual(['95ms', '5.86s', '21.0s', '2m 5s'])
    expect([95, 20_960].map(ms => formatRunTime(ms, false))).toEqual(['00:00.0', '00:20.9'])
    const noop = () => {}
    const time = (status: 'idle' | 'cancelled', elapsedMs?: number) => mountUi(createElement(RunBar, {
      status, elapsedMs, selectedCount: 0, pauseAtStart: false, outputOpen: false, errorCount: 0, warningCount: 0,
      onRunPackage: noop, onRunSelected: noop, onTogglePauseAtStart: noop, onStop: noop, onToggleOutput: noop
    })).querySelector('[data-testid="ssis-run-elapsed"]')?.textContent
    expect([time('idle'), time('cancelled', 95)]).toEqual(['00:00.0', '95ms'])
  })

  it('shows one centered empty view in every tab of the panel, without internal words', () => {
    const noop = () => {}, importRun = vi.fn()
    const empty = (activeTab: 'output' | 'problems' | 'timeline', status: 'idle' | 'running' = 'idle') => {
      const host = mountUi(createElement(ExecutionOutputDock, { open: true, activeTab, status, packageName: 'Load', entries: [], errorCount: 0, warningCount: 0, droppedCount: 0, onOpenImportSsisDb: importRun, onClear: noop, onClose: noop }))
      expect(host.querySelectorAll('.empty-state')).toHaveLength(1)
      return host.querySelector<HTMLElement>('.empty-state')!
    }
    for (const tab of ['output', 'problems', 'timeline'] as const) expect(empty(tab).textContent).not.toMatch(/IDTS|coalesce|span/)
    expect(empty('output', 'running').textContent).toContain('Waiting for events…')
    const action = empty('timeline').querySelector('button')!
    expect(action.textContent).toBe('Import SSISDB run')
    act(() => { action.click() })
    expect(importRun).toHaveBeenCalledOnce()
  })

  it('shows one Paused chip in the Run Bar, in the status place', () => {
    const noop = () => {}
    const host = mountUi(createElement(RunBar, {
      status: 'paused', startedAtMs: Date.now(), selectedCount: 0, pauseAtStart: true, outputOpen: true, errorCount: 0, warningCount: 0,
      onRunPackage: noop, onRunSelected: noop, onTogglePauseAtStart: noop, onStop: noop, onToggleOutput: noop,
      debuggerBanner: createElement(AttachDebuggerBanner, { runId: 'run-42', ssisHostPid: 18492, onResume: noop, onStop: noop })
    }))
    const shown = [...host.querySelectorAll('.ssis-studio-run-bar > :not(.visually-hidden)')].filter(node => node.textContent === 'Paused')
    expect(shown.map(node => node.tagName)).toEqual(['BUTTON'])
    // Still read out, and before the timer, where every other status is.
    expect(host.querySelector('.visually-hidden[role="status"]')?.textContent).toBe('Paused')
    expect(shown[0]!.nextElementSibling?.className).toBe('ssis-run-timer')
  })

  it('hides AttachDebuggerBanner on workspace swap or package tab switch and restores pause details on return', async () => {
    const layer = document.createElement('div')
    layer.className = 'workspace-layer'
    document.body.appendChild(layer)
    const panel = document.createElement('div')
    layer.appendChild(panel)
    const root = createRoot(panel)
    const noop = () => {}

    try {
      // 1. Swapping to SQL Workbench before pause arrives must not draw the popover over SQL Workbench.
      layer.dataset.workspaceHidden = 'true'
      act(() => {
        root.render(createElement(AttachDebuggerBanner, {
          runId: 'run-pre-swap',
          ssisHostPid: 54321,
          scriptProxyPid: 65432,
          onResume: noop,
          onStop: noop
        }))
      })
      expect(document.body.querySelector('.ssis-attach-banner')).toBeNull()

      // Returning to SSIS Studio reveals the pause details intact.
      await act(async () => {
        delete layer.dataset.workspaceHidden
        await Promise.resolve()
      })
      const revealed = document.body.querySelector('.ssis-attach-banner')
      expect(revealed).not.toBeNull()
      expect(revealed?.querySelector('[data-testid="ssis-host-pid"]')?.textContent).toBe('54321')
      expect(revealed?.querySelector('[data-testid="ssis-script-proxy-pid"]')?.textContent).toBe('65432')

      // 2. Swapping away after pause hides the popover without closing it, and returning restores it.
      await act(async () => {
        layer.dataset.workspaceHidden = 'true'
        await Promise.resolve()
      })
      expect(document.body.querySelector('.ssis-attach-banner')).toBeNull()

      await act(async () => {
        delete layer.dataset.workspaceHidden
        await Promise.resolve()
      })
      expect(document.body.querySelector('.ssis-attach-banner')).not.toBeNull()

      // 3. Switching to another package tab detaches the panel and hides the popover rather than jumping to (8, 48).
      const chip = panel.querySelector<HTMLButtonElement>('.ssis-attach-chip')!
      const rects = vi.spyOn(chip, 'getClientRects').mockReturnValue([] as unknown as DOMRectList)
      panel.remove()
      act(() => { window.dispatchEvent(new Event('resize')) })
      expect(document.body.querySelector('.ssis-attach-banner')).toBeNull()

      layer.appendChild(panel)
      rects.mockReturnValue([new DOMRect(500, 90, 70, 24)] as unknown as DOMRectList)
      act(() => { window.dispatchEvent(new Event('resize')) })
      expect(document.body.querySelector('.ssis-attach-banner')).not.toBeNull()
    } finally {
      act(() => { root.unmount() })
      layer.remove()
    }
  })

  it('closes RunBar execution target menu on workspace swap, package tab switch, focus leave, and CloseWatcher Escape', async () => {
    const watchers: EventTarget[] = []
    const origCloseWatcher = (globalThis as { CloseWatcher?: unknown }).CloseWatcher
    ;(globalThis as { CloseWatcher?: unknown }).CloseWatcher = class extends EventTarget {
      constructor() { super(); watchers.push(this) }
      destroy() {}
    }

    const watching: { run: () => void; targets: Element[] }[] = []
    vi.stubGlobal('ResizeObserver', class {
      readonly targets: Element[] = []
      constructor(run: () => void) { watching.push({ run, targets: this.targets }) }
      observe(target: Element) { this.targets.push(target) }
      disconnect() { this.targets.length = 0 }
    })

    const layer = document.createElement('div')
    layer.className = 'workspace-layer'
    document.body.appendChild(layer)
    const host = document.createElement('div')
    layer.appendChild(host)
    const root = createRoot(host)
    const noop = () => {}
    const renderBar = (active = true) => createElement(RunBar, {
      active,
      status: 'idle',
      selectedCount: 0,
      pauseAtStart: false,
      outputOpen: false,
      errorCount: 0,
      warningCount: 0,
      onRunPackage: noop,
      onRunSelected: noop,
      onTogglePauseAtStart: noop,
      onStop: noop,
      onToggleOutput: noop,
      onSelectTarget: noop
    })

    try {
      act(() => { root.render(renderBar(true)) })
      const targetBtn = host.querySelector<HTMLButtonElement>('[data-testid="ssis-target-selector-btn"]')!
      targetBtn.getBoundingClientRect = () => new DOMRect(300, 80, 140, 26)

      // 1. Workspace swap hides the workspace layer -> closes the target menu.
      act(() => { targetBtn.click() })
      expect(document.body.querySelector('[data-testid="ssis-target-selector-menu"]')).not.toBeNull()
      await act(async () => {
        layer.dataset.workspaceHidden = 'true'
        await Promise.resolve()
      })
      expect(document.body.querySelector('[data-testid="ssis-target-selector-menu"]')).toBeNull()
      delete layer.dataset.workspaceHidden

      // 2. Switching to another package tab (active -> false) closes the target menu.
      act(() => { targetBtn.click() })
      expect(document.body.querySelector('[data-testid="ssis-target-selector-menu"]')).not.toBeNull()
      act(() => { root.render(renderBar(false)) })
      expect(document.body.querySelector('[data-testid="ssis-target-selector-menu"]')).toBeNull()
      act(() => { root.render(renderBar(true)) })

      // 3. Unfocused Escape (CloseWatcher) closes the target menu.
      act(() => { targetBtn.click() })
      expect(document.body.querySelector('[data-testid="ssis-target-selector-menu"]')).not.toBeNull()
      act(() => { watchers.at(-1)?.dispatchEvent(new Event('close')) })
      expect(document.body.querySelector('[data-testid="ssis-target-selector-menu"]')).toBeNull()

      // 4. Focus moving elsewhere (e.g. SQL editor) closes the target menu.
      const external = document.body.appendChild(document.createElement('input'))
      act(() => { targetBtn.click() })
      expect(document.body.querySelector('[data-testid="ssis-target-selector-menu"]')).not.toBeNull()
      act(() => { external.dispatchEvent(new FocusEvent('focusin', { bubbles: true })) })
      expect(document.body.querySelector('[data-testid="ssis-target-selector-menu"]')).toBeNull()
      external.remove()

      // 5. Window adoption and modal opening both close the target menu.
      act(() => { targetBtn.click() })
      expect(document.body.querySelector('[data-testid="ssis-target-selector-menu"]')).not.toBeNull()
      act(() => { windows.adopted() })
      expect(document.body.querySelector('[data-testid="ssis-target-selector-menu"]')).toBeNull()

      act(() => { targetBtn.click() })
      expect(document.body.querySelector('[data-testid="ssis-target-selector-menu"]')).not.toBeNull()
      const modal = document.createElement('div')
      modal.setAttribute('aria-modal', 'true')
      await act(async () => {
        document.body.appendChild(modal)
        await Promise.resolve()
      })
      expect(document.body.querySelector('[data-testid="ssis-target-selector-menu"]')).toBeNull()
      // Nor does it open under one that is there already.
      act(() => { targetBtn.click() })
      expect(document.body.querySelector('[data-testid="ssis-target-selector-menu"]')).toBeNull()
      expect(targetBtn.getAttribute('aria-expanded')).toBe('false')
      modal.remove()

      // 6. Detaching the host without changing the active prop also closes the target menu, once its button is laid out as nothing.
      act(() => { targetBtn.click() })
      expect(document.body.querySelector('[data-testid="ssis-target-selector-menu"]')).not.toBeNull()
      host.remove()
      targetBtn.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0)
      act(() => { for (const { run, targets } of [...watching]) if (targets.includes(targetBtn)) run() })
      expect(document.body.querySelector('[data-testid="ssis-target-selector-menu"]')).toBeNull()
      layer.appendChild(host)
    } finally {
      act(() => { root.unmount() })
      layer.remove()
      vi.unstubAllGlobals()
      if (origCloseWatcher === undefined) delete (globalThis as { CloseWatcher?: unknown }).CloseWatcher
      else (globalThis as { CloseWatcher?: unknown }).CloseWatcher = origCloseWatcher
    }
  })

  it('focuses the checked target once the menu is drawn, unless something in the menu has the focus by then', () => {
    let frames: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback))
    const runFrames = () => act(() => { for (const frame of frames.splice(0)) frame(0) })
    const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
    const noop = () => {}
    try {
      act(() => {
        root.render(createElement(RunBar, {
          status: 'idle', selectedCount: 0, pauseAtStart: false, outputOpen: false, errorCount: 0, warningCount: 0,
          onRunPackage: noop, onRunSelected: noop, onTogglePauseAtStart: noop, onStop: noop, onToggleOutput: noop, onSelectTarget: noop, onRefreshTargets: noop
        }))
      })
      const targetBtn = host.querySelector<HTMLButtonElement>('[data-testid="ssis-target-selector-btn"]')!
      targetBtn.getBoundingClientRect = () => new DOMRect(300, 80, 140, 26)
      act(() => { targetBtn.click() })
      runFrames()
      expect((document.activeElement as HTMLElement).dataset.testid).toBe('ssis-target-option-auto')

      act(() => { targetBtn.click() })
      frames = []
      act(() => { targetBtn.click() })
      const refresh = document.body.querySelector<HTMLButtonElement>('button[aria-label="Refresh Target Capabilities"]')!
      act(() => { refresh.focus() })
      runFrames()
      expect(document.activeElement).toBe(refresh)
    } finally {
      act(() => { root.unmount() })
      host.remove()
      vi.restoreAllMocks()
    }
  })

  it('portals RunBar execution target menu into a popout ownerDocument, navigates Refresh by keyboard, restores focus on Tab, and dismisses on pointerdown inside that document or a modal over the main window', async () => {
    const popoutDoc = document.implementation.createHTMLDocument('popout-runbar')
    const host = popoutDoc.body.appendChild(popoutDoc.createElement('div'))
    const root = createRoot(host)
    const noop = () => {}

    try {
      act(() => {
        root.render(createElement(RunBar, {
          status: 'idle',
          selectedCount: 0,
          pauseAtStart: false,
          outputOpen: false,
          errorCount: 0,
          warningCount: 0,
          onRunPackage: noop,
          onRunSelected: noop,
          onTogglePauseAtStart: noop,
          onStop: noop,
          onToggleOutput: noop,
          onSelectTarget: noop,
          onRefreshTargets: noop
        }))
      })
      const targetBtn = host.querySelector<HTMLButtonElement>('[data-testid="ssis-target-selector-btn"]')!
      targetBtn.getBoundingClientRect = () => new DOMRect(120, 40, 140, 26)
      act(() => { targetBtn.click() })
      expect(document.body.querySelector('[data-testid="ssis-target-selector-menu"]')).toBeNull()
      const menu = popoutDoc.body.querySelector<HTMLDivElement>('[data-testid="ssis-target-selector-menu"]')!
      expect(menu).not.toBeNull()

      // Refresh Target Capabilities is included in menu keyboard navigation.
      const refreshBtn = menu.querySelector<HTMLButtonElement>('button[aria-label="Refresh Target Capabilities"]')!
      expect(refreshBtn.getAttribute('role')).toBe('menuitem')
      const autoOption = menu.querySelector<HTMLButtonElement>('[data-testid="ssis-target-option-auto"]')!
      act(() => { autoOption.focus() })
      act(() => { menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true })) })
      expect(popoutDoc.activeElement).toBe(refreshBtn)

      // Tab inside the menu closes it cleanly and returns focus to the target button.
      const tabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
      act(() => { menu.dispatchEvent(tabEvent) })
      expect(tabEvent.defaultPrevented).toBe(true)
      expect(popoutDoc.body.querySelector('[data-testid="ssis-target-selector-menu"]')).toBeNull()
      expect(popoutDoc.activeElement).toBe(targetBtn)

      // Re-open and verify outside pointerdown inside popoutDoc dismisses it.
      act(() => { targetBtn.click() })
      expect(popoutDoc.body.querySelector('[data-testid="ssis-target-selector-menu"]')).not.toBeNull()
      act(() => { popoutDoc.body.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
      expect(popoutDoc.body.querySelector('[data-testid="ssis-target-selector-menu"]')).toBeNull()

      // A dialog over the main window holds every popout too.
      act(() => { targetBtn.click() })
      expect(popoutDoc.body.querySelector('[data-testid="ssis-target-selector-menu"]')).not.toBeNull()
      const modal = document.createElement('div')
      modal.setAttribute('aria-modal', 'true')
      await act(async () => { document.body.appendChild(modal); await Promise.resolve() })
      modal.remove()
      expect(popoutDoc.body.querySelector('[data-testid="ssis-target-selector-menu"]')).toBeNull()
    } finally {
      act(() => { root.unmount() })
      host.remove()
    }
  })

  it('prevents concurrent TOCTOU duplicate runs for the same package and aborts cleanly if stopped during staging', async () => {
    // 1. Concurrent start() calls while probe() is pending must reject the second call synchronously.
    let resolveProbe!: () => void
    const probeGate = new Promise<void>(r => { resolveProbe = r })
    let runCalls = 0
    const abortStageCalls: string[] = []
    let resolveStage!: () => void
    const stageGate = new Promise<void>(r => { resolveStage = r })

    const fakeTransport = {
      supported: true,
      probe: async () => {
        await probeGate
        return {
          supported: true as const,
          arch: 'x64' as const,
          runtime: 'net48' as const,
          dpapiAvailable: true,
          staReady: true,
          bands: [{ band: '16.0' as const, sqlVersion: '2022' as const, assemblyVersion: '16.0.0.0', installed: true }]
        }
      },
      stageSnapshot: async () => {
        await stageGate
        return { stageId: 'stage-race-1', generation: 7, bytes: 2048, sha256: 'abc' }
      },
      abortStage: async (stageId: string) => {
        abortStageCalls.push(stageId)
      },
      runExecution: async () => {
        runCalls++
        return {
          ok: true,
          status: 'succeeded' as const,
          elapsedMs: 10,
          ssisHostPid: 1001,
          errorCount: 0,
          warningCount: 0,
          droppedEvents: 0,
          skippedExecutableIds: [],
          message: 'ok'
        }
      },
      resumeExecution: async () => ({ runId: '', resumed: false, found: false }),
      stopExecution: async () => ({ runId: '', stopped: true, found: true }),
      cancel: () => {},
      stop: async () => {}
    }

    const collector = new EventCollector()
    const client = new SsisHostExecutionClient({
      host: fakeTransport,
      inlineThresholdBytes: 16, // Force chunked staging path
      onEvent: collector.push
    })

    const firstPromise = client.start({
      trusted: true,
      packageId: 'pkg-race',
      packageName: 'RacePkg.dtsx',
      packageXml: '<DTS:Executable>payload-larger-than-16-bytes</DTS:Executable>',
      scope: 'package',
      targetBand: '16.0'
    })

    // Second concurrent start() while first is still awaiting probe() MUST throw!
    await expect(client.start({
      trusted: true,
      packageId: 'pkg-race',
      packageName: 'RacePkg.dtsx',
      packageXml: '<DTS:Executable>payload-larger-than-16-bytes</DTS:Executable>',
      scope: 'package',
      targetBand: '16.0'
    })).rejects.toThrow(/already running locally/i)

    resolveProbe()
    const started = await firstPromise
    expect(started.supported).toBe(true)
    if (!started.supported) return

    // 2. Call stop(runId) while driveRun is awaiting stageSnapshot(); must abort stage and NEVER call runExecution!
    const stopPromise = client.stop(started.runId)
    resolveStage()
    const stopped = await stopPromise
    expect(stopped.stopped).toBe(true)
    const completed = await collector.waitFor(e => e.type === 'completed')
    expect(abortStageCalls).toEqual(['stage-race-1'])
    expect(runCalls).toBe(0)
    expect(completed.type === 'completed' && completed.status).toBe('cancelled')
  })

  it('says which target a run is on from its start until it is paused, for the Paused popup', async () => {
    const collector = new EventCollector()
    let end!: () => void
    const client = new SsisHostExecutionClient({
      onEvent: collector.push,
      host: {
        supported: true,
        probe: async () => ({ supported: true, arch: 'x64', runtime: '.NET', dpapiAvailable: false, staReady: true, bands: [{ band: '16.0', sqlVersion: '2022', installed: true }] }),
        stageSnapshot: async () => ({ stageId: 'unused', generation: 1, bytes: 0, sha256: '00' }),
        runExecution: ({ runId, scope }, options) => new Promise(resolve => {
          options?.onEvent?.({ type: 'execution.started', runId, scope, targetBand: '16.0', ssisHostPid: 4242 }, 1)
          options?.onEvent?.({ type: 'execution.paused', runId, scope, targetBand: '16.0', ssisHostPid: 4242, message: 'Paused.' }, 1)
          end = () => resolve({ ok: true, status: 'succeeded', elapsedMs: 1, ssisHostPid: 4242, errorCount: 0, warningCount: 0, droppedEvents: 0, skippedExecutableIds: [], message: 'OK' })
        }),
        resumeExecution: async () => ({ runId: '', resumed: false, found: false }),
        stopExecution: async () => ({ runId: '', stopped: true, found: true }),
        cancel: () => {},
        stop: async () => {}
      }
    })
    const service = new SsisExecutionService({
      session: {
        resolvePackageTarget: () => ({ packageId: 'pkg-1', canonicalRoot: '/repo', canonicalPath: '/repo/Daily.dtsx', relativePath: 'Daily.dtsx', targetServerVersion: 'SQLServer2022' }),
        invokeBackend: (async () => ({ packageName: 'Daily', packageXml: sampleDtsx })) as never
      },
      trust: { isTrusted: async () => true },
      client,
      router: { resolveProvider: () => undefined, resolveExecutableProvider: () => ({ targetId: 'localDotnet', kind: 'localCrossPlatform' }) } as never
    })
    expect(await service.start({ packageId: 'pkg-1', scope: 'package', pauseAtStart: true })).toMatchObject({ supported: true })
    await collector.waitFor(event => event.type === 'paused')
    const kinds = collector.events.flatMap(event => event.type === 'started' || event.type === 'paused' ? [event.targetKind] : [])
    expect(new Set(kinds)).toEqual(new Set(['localCrossPlatform']))
    // A window opened now reads it from the active run.
    expect(client.getActiveForPackage('pkg-1')).toMatchObject({ status: 'paused', targetKind: 'localCrossPlatform' })

    const studio = new SsisStudioService({ ssisStudio: { onWorkspaceChanged: () => () => {}, onRecentChanged: () => () => {}, onExecutionEvent: () => () => {} } as never } as never)
    for (const event of collector.events) studio.applyExecutionEvent(event)
    expect(studio.getSnapshot().executionsByPackage['pkg-1']).toMatchObject({ status: 'paused', targetKind: 'localCrossPlatform' })
    studio.dispose()
    const none = async () => ({ ok: false })
    const reloaded = new SsisStudioService({ ssisStudio: { onWorkspaceChanged: () => () => {}, onRecentChanged: () => () => {}, onExecutionEvent: () => () => {}, getWorkspace: none, listRecent: none, listVault: none, getExecutionState: async () => ({ ok: true, value: client.getActiveRuns() }) } as never } as never)
    await vi.waitFor(() => expect(reloaded.getSnapshot().executionsByPackage['pkg-1']).toMatchObject({ status: 'paused', targetKind: 'localCrossPlatform' }))
    reloaded.dispose()
    end()
    await collector.waitFor(event => event.type === 'completed')
  })

  it('stops a run without cutting off its final totals, and cancels one that does not answer', async () => {
    const outcome = { ok: false, status: 'cancelled' as const, elapsedMs: 13_900, ssisHostPid: 1001, errorCount: 0, warningCount: 0, droppedEvents: 0, skippedExecutableIds: [], message: 'Execution canceled.' }
    const span = { spanId: 'init#1', nodeId: 'init', executableName: 'Init BatchTag', kind: 'ExpressionTask', status: 'succeeded' as const, startedAtMs: 0, endedAtMs: 1, durationMs: 1, iterationIndex: 1 }
    const stat = { nodeId: 'init', executableName: 'Init BatchTag', kind: 'ExpressionTask', status: 'succeeded' as const, minStartMs: 0, maxEndMs: 13_890, totalDurationMs: 700, executionCount: 14_607 }
    const run = async (answers: 'in time' | 'never' | 'unknown run') => {
      let end!: (value: typeof outcome) => void
      let sent!: () => void
      const running = new Promise<void>(resolve => { sent = resolve })
      const cancel = vi.fn(() => end(outcome))
      const collector = new EventCollector()
      const client = new SsisHostExecutionClient({
        stopGraceMs: answers === 'unknown run' ? 60_000 : 40,
        onEvent: collector.push,
        host: {
          supported: true,
          probe: async () => ({ supported: true, arch: 'x64', runtime: '.NET', dpapiAvailable: true, staReady: true, bands: [{ band: '16.0', sqlVersion: '2022', installed: true }] }),
          stageSnapshot: async () => ({ stageId: 'unused', generation: 1, bytes: 0, sha256: '00' }),
          runExecution: (_params, options) => new Promise(resolve => { end = resolve; options?.onSent?.(7, 1); sent() }),
          resumeExecution: async () => ({ runId: '', resumed: false, found: false }),
          stopExecution: async ({ runId }) => {
            if (answers === 'unknown run') return { runId, stopped: false, found: false }
            if (answers === 'in time') setTimeout(() => end({ ...outcome, spans: [span], nodeStats: [stat], spansTruncated: true, totalSpanCount: 29_215 } as never), 0)
            return { runId, stopped: true, found: true }
          },
          cancel,
          stop: async () => {}
        }
      })
      const started = await client.start({ trusted: true, packageId: 'pkg-long', packageName: 'LongLoop.dtsx', scope: 'package', targetBand: '16.0', packageXml: '<DTS:Executable />' })
      if (!started.supported) throw new Error('Expected supported')
      await running
      const stopping = client.stop(started.runId)
      await new Promise(resolve => setImmediate(resolve))
      // A host that does not know the run is not waited for.
      expect(cancel).toHaveBeenCalledTimes(answers === 'unknown run' ? 1 : 0)
      expect(await stopping).toEqual({ runId: started.runId, stopped: true, found: true })
      const completed = await collector.waitFor(e => e.type === 'completed')
      return { cancels: cancel.mock.calls.length, completed }
    }
    const answered = await run('in time')
    expect(answered.cancels).toBe(0)
    expect(answered.completed).toMatchObject({ status: 'cancelled', totalSpanCount: 29_215, nodeStats: [{ executionCount: 14_607 }] })
    const silent = await run('never')
    expect(silent.cancels).toBe(1)
    expect(silent.completed).toMatchObject({ status: 'cancelled' })
    expect((await run('unknown run')).cancels).toBe(1)
  })

  it('does not leak a LongRun on fast completion, prunes on workspace close, settles rowCounts/nodes, and isolates multi-output path counts', async () => {
    const setLongRuns = vi.fn().mockResolvedValue({ ok: true, value: undefined })
    const longRuns = new LongRunService({ api: { setLongRuns } })
    let emitExecEvent: ((event: SsisExecutionEvent) => void) | undefined
    let emitWorkspace: ((ws: SsisWorkspaceSnapshot) => void) | undefined

    const api = {
      platform: 'win32' as const,
      confirmClose: async () => ({ ok: true as const, value: 'discard' as const }),
      ssisStudio: {
        getWorkspace: async () => ({
          ok: true as const,
          value: {
            kind: 'standalone' as const,
            solutionId: 'sol-1',
            name: 'FastPkg.dtsx',
            displayLocation: 'C:\\FastPkg.dtsx',
            trusted: true,
            projects: [],
            standalonePackage: {
              id: 'pkg-fast',
              name: 'FastPkg.dtsx',
              relativePath: 'FastPkg.dtsx',
              entryPoint: true,
              protectionLevel: 'DontSaveSensitive',
              executableCount: 1,
              hasLayoutSidecar: false
            },
            vaultAvailable: true,
            hostState: { supported: true, status: 'ready' as const }
          }
        }),
        listRecent: async () => ({ ok: true as const, value: [] }),
        listVault: async () => ({ ok: true as const, value: { available: true, entries: [] } }),
        getExecutionState: async () => ({ ok: true as const, value: { supported: true, activeRuns: [] } }),
        startExecution: async () => {
          // Simulate fast completion arriving over onExecutionEvent BEFORE startExecution IPC resolves!
          emitExecEvent?.({
            type: 'started',
            runId: 'run-fast',
            packageId: 'pkg-fast',
            packageName: 'FastPkg.dtsx',
            scope: 'package',
            targetBand: '16.0',
            ssisHostPid: 4000,
            skippedExecutableIds: []
          })
          emitExecEvent?.({
            type: 'nodeStatus',
            runId: 'run-fast',
            packageId: 'pkg-fast',
            updates: [{ executableId: 'task-1', name: 'Task 1', status: 'running' }]
          })
          emitExecEvent?.({
            type: 'rowCounts',
            runId: 'run-fast',
            packageId: 'pkg-fast',
            updates: [
              { pathId: 'path-match', pathName: 'Lookup Match Output', sourceName: 'Lookup', destName: 'MatchDest', rows: 500, active: true }
            ]
          })
          emitExecEvent?.({
            type: 'scriptProxy',
            runId: 'run-fast',
            packageId: 'pkg-fast',
            ssisHostPid: 4000,
            scriptProxyPid: 4111
          })
          emitExecEvent?.({
            type: 'completed',
            runId: 'run-fast',
            packageId: 'pkg-fast',
            status: 'succeeded',
            elapsedMs: 12,
            ssisHostPid: 4000,
            errorCount: 0,
            warningCount: 0,
            droppedEvents: 0,
            message: 'Succeeded quickly.'
          })
          return {
            ok: true as const,
            value: {
              supported: true as const,
              runId: 'run-fast',
              packageId: 'pkg-fast',
              packageName: 'FastPkg.dtsx',
              scope: 'package' as const,
              targetBand: '16.0' as const,
              pauseAtStart: false
            }
          }
        },
        resumeExecution: async () => ({ ok: true as const, value: { runId: 'run-fast', resumed: false, found: false } }),
        stopExecution: async () => ({ ok: true as const, value: { runId: 'run-fast', stopped: true, found: true } }),
        onWorkspaceChanged: (cb: (ws: SsisWorkspaceSnapshot) => void) => { emitWorkspace = cb; return () => {} },
        onRecentChanged: () => () => {},
        onExecutionEvent: (cb: (event: SsisExecutionEvent) => void) => { emitExecEvent = cb; return () => {} }
      }
    }

    const service = new SsisStudioService(api as unknown as ConstructorParameters<typeof SsisStudioService>[0])
    const binding = service.useLongRuns(longRuns)

    await service.startLocalExecution({ packageId: 'pkg-fast', scope: 'package' }, 'FastPkg.dtsx')

    // Fast completion must NOT leak a LongRun handle!
    expect(longRuns.getSnapshot().runs).toEqual([])
    expect(longRuns.closeRefusal()).toBeUndefined()
    const state = service.getSnapshot().executionsByPackage['pkg-fast']
    expect(state?.status).toBe('succeeded')
    expect(state?.scriptProxyPid).toBe(4111)
    // Still-running nodes settle to terminal status & rowCount pills flip active -> false!
    expect(state?.nodeStatuses['task-1']).toBe('succeeded')
    expect(state?.pathRowCounts['path-match']?.active).toBe(false)
    // Bare `Lookup` key MUST NOT be indexed when destName/pathId are present (prevents bleeding onto No Match path)!
    expect(state?.pathRowCounts['Lookup']).toBeUndefined()
    expect(state?.pathRowCounts['lookup']).toBeUndefined()
    expect(state?.pathRowCounts['Lookup->MatchDest']?.rows).toBe(500)

    // Closing the workspace must prune executionsByPackage and release any active LongRun!
    emitExecEvent?.({
      type: 'started',
      runId: 'run-active-2',
      packageId: 'pkg-fast',
      packageName: 'FastPkg.dtsx',
      scope: 'package',
      targetBand: '16.0',
      ssisHostPid: 4000,
      skippedExecutableIds: []
    })
    expect(longRuns.getSnapshot().runs.length).toBe(1)

    emitWorkspace?.({
      kind: 'none',
      name: '',
      displayLocation: '',
      trusted: false,
      projects: [],
      vaultAvailable: true,
      hostState: { supported: true, status: 'standby' }
    })
    expect(service.getSnapshot().executionsByPackage).toEqual({})
    expect(longRuns.getSnapshot().runs).toEqual([])

    binding.dispose()
    service.dispose()
    longRuns.dispose()
  })
})

describe('PR 8F — ExecutionOutputLog Grouped/Flat tree, Smart Auto-Expand, Jump-to-Node, Copy & Follow lock', () => {
  function samplePerfSnapshot(): SsisPerfSnapshot {
    return {
      source: 'local',
      isLive: true,
      packageId: 'pkg-8f',
      runId: 'run-8f',
      packageName: 'DailyWarehouseLoad',
      status: 'running',
      statusLabel: 'Running',
      capturedAt: '2026-12-06T03:00:05.000Z',
      totalDurationMs: 4820,
      criticalPathMs: 4120,
      peakParallelism: 2,
      totalRowsProcessed: 92400,
      spansTruncated: false,
      totalSpanCount: 4,
      matchedNodeCount: 4,
      unmatchedNodeCount: 0,
      warnings: [],
      spans: [],
      nodeMetrics: [
        {
          nodeId: 'node-prep',
          matchedNodeId: 'node-prep',
          parentNodeId: null,
          surface: 'controlFlow',
          dataFlowTaskId: null,
          executableName: 'Prepare Staging',
          executablePath: 'Package\\Prepare Staging',
          kind: 'ExecuteSql',
          status: 'succeeded',
          minStartMs: 0,
          maxEndMs: 420,
          totalDurationMs: 420,
          executionCount: 1,
          heatIntensity: 0.12,
          heatTier: 'cool',
          durationShare: 0.09,
          isCriticalPath: false,
          baselineDurationMs: null,
          deltaMs: null,
          deltaPercent: null,
          regressionSeverity: 'none',
          rowsProcessed: null,
          rowsPerSec: null
        },
        {
          nodeId: 'node-df',
          matchedNodeId: 'node-df',
          parentNodeId: null,
          surface: 'controlFlow',
          dataFlowTaskId: null,
          executableName: 'Load FactSales',
          executablePath: 'Package\\Load FactSales',
          kind: 'DataFlow',
          status: 'running',
          minStartMs: 420,
          maxEndMs: 2880,
          totalDurationMs: 2460,
          executionCount: 3,
          heatIntensity: 0.72,
          heatTier: 'hot',
          durationShare: 0.51,
          isCriticalPath: true,
          baselineDurationMs: null,
          deltaMs: null,
          deltaPercent: null,
          regressionSeverity: 'none',
          rowsProcessed: 92400,
          rowsPerSec: 37560
        },
        {
          nodeId: 'node-archive',
          matchedNodeId: 'node-archive',
          parentNodeId: null,
          surface: 'controlFlow',
          dataFlowTaskId: null,
          executableName: 'Archive Batch',
          executablePath: 'Package\\Archive Batch',
          kind: 'ScriptTask',
          status: 'failed',
          minStartMs: 2880,
          maxEndMs: 4120,
          totalDurationMs: 1240,
          executionCount: 1,
          heatIntensity: 0.9,
          heatTier: 'critical',
          durationShare: 0.26,
          isCriticalPath: true,
          baselineDurationMs: null,
          deltaMs: null,
          deltaPercent: null,
          regressionSeverity: 'none',
          rowsProcessed: null,
          rowsPerSec: null
        },
        {
          nodeId: 'OLE DB Source',
          matchedNodeId: 'OLE DB Source',
          parentNodeId: 'node-df',
          surface: 'dataFlow',
          dataFlowTaskId: 'node-df',
          executableName: 'OLE DB Source',
          executablePath: null,
          kind: 'DataFlowComponent',
          status: 'running',
          minStartMs: 450,
          maxEndMs: 2850,
          totalDurationMs: 2400,
          executionCount: 1,
          heatIntensity: 0.65,
          heatTier: 'hot',
          durationShare: 0.5,
          isCriticalPath: false,
          baselineDurationMs: null,
          deltaMs: null,
          deltaPercent: null,
          regressionSeverity: 'none',
          rowsProcessed: 92400,
          rowsPerSec: 38500
        }
      ],
      dataFlowPaths: [],
      heatMapByNodeId: {}
    }
  }

  function sampleEntries(): ExecutionOutputLogEntry[] {
    return [
      { seq: 1, timestamp: '2026-12-06T03:00:00.000Z', level: 'info', source: 'Prepare Staging', nodeId: 'node-prep', message: 'Truncated dbo.StgFactSales cleanly.' },
      { seq: 2, timestamp: '2026-12-06T03:00:00.400Z', level: 'info', source: 'Prepare Staging', nodeId: 'node-prep', message: 'Rebuilt staging heap indexes.' },
      { seq: 3, timestamp: '2026-12-06T03:00:01.000Z', level: 'warning', source: 'Load FactSales', nodeId: 'node-df', message: '36 rows redirected to No Match output.' },
      { seq: 4, timestamp: '2026-12-06T03:00:02.000Z', level: 'rows', source: 'Load FactSales', nodeId: 'node-df', message: 'Pipeline buffer flushed.', rows: 92400 },
      { seq: 5, timestamp: '2026-12-06T03:00:03.000Z', level: 'error', source: 'Archive Batch', nodeId: 'node-archive', message: 'System.UnauthorizedAccessException: Access to path denied.\n   at ScriptMain.Main() in ScriptMain.cs:line 42' }
    ]
  }

  it('groups events by task/executable with live status, duration, row count, loop iteration, and error/warning badges', () => {
    const nodeStatuses: Record<string, SsisNodeExecutionStatus> = {
      'node-prep': 'succeeded',
      'node-df': 'running',
      'node-archive': 'failed'
    }
    const { groups } = buildExecutionOutputGroups({
      entries: sampleEntries(),
      filter: 'all',
      search: '',
      status: 'running',
      packageName: 'DailyWarehouseLoad',
      nodeStatuses,
      perfSnapshot: samplePerfSnapshot()
    })

    expect(groups.map(g => g.label)).toEqual(['Prepare Staging', 'Load FactSales', 'Archive Batch'])
    expect(groups[0]).toMatchObject({ status: 'succeeded', durationMs: 420, totalEntryCount: 2, errorCount: 0, warningCount: 0 })
    expect(groups[1]).toMatchObject({ status: 'running', durationMs: 2460, rowsProcessed: 92400, executionCount: 3, warningCount: 1, totalEntryCount: 2 })
    expect(groups[2]).toMatchObject({ status: 'failed', durationMs: 1240, errorCount: 1, totalEntryCount: 1 })

    const host = mountUi(createElement(ExecutionOutputLog, {
      status: 'running',
      packageName: 'DailyWarehouseLoad',
      entries: sampleEntries(),
      errorCount: 1,
      warningCount: 1,
      droppedCount: 0,
      nodeStatuses,
      perfSnapshot: samplePerfSnapshot(),
      onJumpToNode: vi.fn(),
      onClear: vi.fn()
    }))

    expect(host.querySelector('[data-testid="ssis-exec-grouped-list"]')).toBeTruthy()
    expect(host.textContent).toContain('420ms')
    expect(host.textContent).toContain('2.46s')
    expect(host.textContent).toContain('92,400 rows')
    expect(host.textContent).toContain('3 runs')
    expect(host.textContent).toContain('1 err')
    expect(host.textContent).toContain('1 warn')
    expect(host.textContent).toContain('2 events')
  })

  it('auto-expands running/error/warning groups, collapses succeeded info groups, and preserves manual toggles across live streaming batches', () => {
    const nodeStatuses: Record<string, SsisNodeExecutionStatus> = {
      'node-prep': 'succeeded',
      'node-df': 'running',
      'node-archive': 'failed'
    }
    const initialEntries = sampleEntries()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => {
      act(() => { root.unmount() })
      host.remove()
    })

    const renderWith = (entries: readonly ExecutionOutputLogEntry[]) => {
      act(() => {
        root.render(createElement(ExecutionOutputLog, {
          status: 'running',
          packageName: 'DailyWarehouseLoad',
          entries,
          errorCount: entries.filter(e => e.level === 'error').length,
          warningCount: entries.filter(e => e.level === 'warning').length,
          droppedCount: 0,
          nodeStatuses,
          perfSnapshot: samplePerfSnapshot(),
          onClear: vi.fn()
        }))
      })
    }

    renderWith(initialEntries)

    const toggleFor = (label: string) =>
      Array.from(host.querySelectorAll('button.ssis-exec-group-toggle')).find(b => b.textContent?.includes(label)) as HTMLButtonElement

    // Succeeded info-only group collapsed by default; running & failed groups auto-expanded.
    expect(toggleFor('Prepare Staging').getAttribute('aria-expanded')).toBe('false')
    expect(toggleFor('Load FactSales').getAttribute('aria-expanded')).toBe('true')
    expect(toggleFor('Archive Batch').getAttribute('aria-expanded')).toBe('true')

    // User manually expands Prepare Staging and collapses Load FactSales.
    act(() => { toggleFor('Prepare Staging').click() })
    act(() => { toggleFor('Load FactSales').click() })
    expect(toggleFor('Prepare Staging').getAttribute('aria-expanded')).toBe('true')
    expect(toggleFor('Load FactSales').getAttribute('aria-expanded')).toBe('false')

    // Live streaming batch arrives: manual overrides MUST be preserved!
    renderWith([
      ...initialEntries,
      { seq: 6, timestamp: '2026-12-06T03:00:04.000Z', level: 'rows', source: 'Load FactSales', nodeId: 'node-df', message: 'Next batch.', rows: 120000 }
    ])
    expect(toggleFor('Prepare Staging').getAttribute('aria-expanded')).toBe('true')
    expect(toggleFor('Load FactSales').getAttribute('aria-expanded')).toBe('false')
    expect(toggleFor('Archive Batch').getAttribute('aria-expanded')).toBe('true')
  })

  it('supports Expand All / Collapse All, switching Grouped <-> Flat, and filtering + searching across both modes', () => {
    const nodeStatuses: Record<string, SsisNodeExecutionStatus> = {
      'node-prep': 'succeeded',
      'node-df': 'running',
      'node-archive': 'failed'
    }
    const host = mountUi(createElement(ExecutionOutputLog, {
      status: 'running',
      packageName: 'DailyWarehouseLoad',
      entries: sampleEntries(),
      errorCount: 1,
      warningCount: 1,
      droppedCount: 0,
      nodeStatuses,
      perfSnapshot: samplePerfSnapshot(),
      onClear: vi.fn()
    }))

    const expandAllBtn = host.querySelector('button[aria-label="Expand All Groups"]') as HTMLButtonElement
    const collapseAllBtn = host.querySelector('button[aria-label="Collapse All Groups"]') as HTMLButtonElement
    const toggles = () => Array.from(host.querySelectorAll('button.ssis-exec-group-toggle')) as HTMLButtonElement[]

    act(() => { expandAllBtn.click() })
    expect(toggles().every(b => b.getAttribute('aria-expanded') === 'true')).toBe(true)

    act(() => { collapseAllBtn.click() })
    expect(toggles().every(b => b.getAttribute('aria-expanded') === 'false')).toBe(true)

    // Typing a search query auto-expands matching groups and hides non-matching groups.
    const searchInput = host.querySelector('input[aria-label="Filter Execution Output"]') as HTMLInputElement
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    act(() => {
      setNativeValue.call(searchInput, 'StgFactSales')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(toggles().length).toBe(1)
    expect(toggles()[0]!.textContent).toContain('Prepare Staging')
    expect(toggles()[0]!.getAttribute('aria-expanded')).toBe('true')
    expect(host.textContent).toContain('1/2 events')

    // Switch to Flat mode: search stays active and renders flat chronological list.
    const flatTab = Array.from(host.querySelectorAll('button[role="radio"]')).find(b => b.textContent?.trim() === 'Flat') as HTMLButtonElement
    act(() => { flatTab.click() })
    expect(host.querySelector('[data-testid="ssis-exec-flat-list"]')).toBeTruthy()
    expect(host.querySelectorAll('.ssis-exec-log-row.is-flat-entry').length).toBe(1)
    expect(host.textContent).toContain('Truncated dbo.StgFactSales cleanly.')

    // Clear search and filter by Errors in Flat mode.
    act(() => {
      setNativeValue.call(searchInput, '')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const errors = host.querySelector<HTMLButtonElement>('[role="radio"][data-value="error"]')!
    act(() => { errors.click() })
    expect(host.querySelectorAll('.ssis-exec-log-row.is-flat-entry').length).toBe(1)
    expect(host.textContent).toContain('UnauthorizedAccessException')
  })

  it('invokes onJumpToNode from Grouped task header Jump button and Flat source link (Control Flow & Data Flow)', () => {
    const onJumpToNode = vi.fn()
    const entries: ExecutionOutputLogEntry[] = [
      ...sampleEntries(),
      { seq: 6, timestamp: '2026-12-06T03:00:04.000Z', level: 'rows', source: 'OLE DB Source', message: 'Read 92,400 rows.', rows: 92400 }
    ]
    const host = mountUi(createElement(ExecutionOutputLog, {
      status: 'running',
      packageName: 'DailyWarehouseLoad',
      entries,
      errorCount: 1,
      warningCount: 1,
      droppedCount: 0,
      perfSnapshot: samplePerfSnapshot(),
      onJumpToNode,
      onClear: vi.fn()
    }))

    const jumpArchive = host.querySelector('button[aria-label="Jump to Archive Batch on Canvas"]') as HTMLButtonElement
    act(() => { jumpArchive.click() })
    expect(onJumpToNode).toHaveBeenCalledWith('node-archive', 'controlFlow', undefined)

    const jumpSource = host.querySelector('button[aria-label="Jump to OLE DB Source on Canvas"]') as HTMLButtonElement
    act(() => { jumpSource.click() })
    expect(onJumpToNode).toHaveBeenCalledWith('OLE DB Source', 'dataFlow', 'node-df')

    // Switch to Flat mode and click clickable source button.
    const flatTab = Array.from(host.querySelectorAll('button[role="radio"]')).find(b => b.textContent?.trim() === 'Flat') as HTMLButtonElement
    act(() => { flatTab.click() })
    const flatSrcBtn = Array.from(host.querySelectorAll('button.ssis-exec-log-src.is-jumpable')).find(b => b.textContent === 'Prepare Staging') as HTMLButtonElement
    act(() => { flatSrcBtn.click() })
    expect(onJumpToNode).toHaveBeenCalledWith('node-prep', 'controlFlow', undefined)
  })

  it('copies tab-formatted visible output and single rows with visual confirmation', async () => {
    const copied: string[] = []
    const onCopyText = vi.fn((text: string) => { copied.push(text) })
    const entries = sampleEntries()

    expect(formatLogEntryForCopy(entries[3]!)).toContain('\tROWS\tLoad FactSales\tPipeline buffer flushed. (92,400 rows)')
    expect(formatVisibleOutputForCopy(entries).split('\n').length).toBeGreaterThanOrEqual(entries.length)

    const host = mountUi(createElement(ExecutionOutputLog, {
      status: 'failed',
      packageName: 'DailyWarehouseLoad',
      entries,
      errorCount: 1,
      warningCount: 1,
      droppedCount: 0,
      perfSnapshot: samplePerfSnapshot(),
      onCopyText,
      onClear: vi.fn()
    }))

    const copyAllBtn = host.querySelector('button[aria-label="Copy Visible Execution Output"]') as HTMLButtonElement
    await act(async () => { copyAllBtn.click() })
    expect(onCopyText).toHaveBeenCalledTimes(1)
    expect(copied[0]).toContain('Archive Batch')
    expect(host.textContent).toContain('Copied')

    const rowCopyBtn = host.querySelector('button[aria-label="Copy Log Entry from Archive Batch"]') as HTMLButtonElement
    await act(async () => { rowCopyBtn.click() })
    expect(onCopyText).toHaveBeenCalledTimes(2)
    expect(copied[1]).toContain('ERROR\tArchive Batch\tSystem.UnauthorizedAccessException')
  })

  it('manages Auto-Scroll Follow lock: auto-pauses when scrolled upward and resumes on Jump to Latest', () => {
    const host = mountUi(createElement(ExecutionOutputLog, {
      status: 'running',
      packageName: 'DailyWarehouseLoad',
      entries: sampleEntries(),
      errorCount: 1,
      warningCount: 1,
      droppedCount: 0,
      perfSnapshot: samplePerfSnapshot(),
      onClear: vi.fn()
    }))

    const body = host.querySelector('.ssis-exec-output-body') as HTMLDivElement
    const followBtn = () => host.querySelector('button.ssis-exec-follow-btn') as HTMLButtonElement

    expect(followBtn().getAttribute('aria-pressed')).toBe('true')
    expect(followBtn().textContent).toContain('Follow')

    Object.defineProperty(body, 'scrollHeight', { value: 900, configurable: true })
    Object.defineProperty(body, 'clientHeight', { value: 200, configurable: true })
    body.scrollTop = 120

    act(() => { body.dispatchEvent(new Event('scroll')) })
    expect(followBtn().getAttribute('aria-pressed')).toBe('false')
    expect(followBtn().textContent).toContain('Jump to Latest')

    act(() => { followBtn().click() })
    expect(followBtn().getAttribute('aria-pressed')).toBe('true')
    expect(followBtn().textContent).toContain('Follow')
    expect(body.scrollTop).toBe(900)
  })

  it('keeps the groups of looped tasks open from their first run until the package ends, unless the user closes one', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => {
      act(() => { root.unmount() })
      host.remove()
    })
    const line = (seq: number, source: string): ExecutionOutputLogEntry => ({ seq, timestamp: '2026-12-06T03:00:01.000Z', level: 'info', source, nodeId: source, message: 'Started.' })
    const entries = [line(1, 'Init'), line(2, 'Compute'), line(3, 'Later')]
    const toggle = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button.ssis-exec-group-toggle')].find(button => button.textContent?.includes(label))!
    const show = (nodeStatuses: Record<string, SsisNodeExecutionStatus>, status: 'running' | 'succeeded' = 'running') => {
      act(() => { root.render(createElement(ExecutionOutputLog, { status, packageName: 'Loop', entries, errorCount: 0, warningCount: 0, droppedCount: 0, nodeStatuses, onClear: vi.fn() })) })
      return ['Init', 'Compute', 'Later'].filter(label => toggle(label).getAttribute('aria-expanded') === 'true')
    }
    expect(show({ Init: 'running', Compute: 'pending', Later: 'pending' })).toEqual(['Init'])
    for (let run = 0; run < 3; run++) {
      expect(show({ Init: 'succeeded', Compute: 'running', Later: 'pending' })).toEqual(['Init', 'Compute'])
      expect(show({ Init: 'running', Compute: 'succeeded', Later: 'pending' })).toEqual(['Init', 'Compute'])
    }
    act(() => { toggle('Init').click() })
    expect(show({ Init: 'succeeded', Compute: 'succeeded', Later: 'pending' })).toEqual(['Compute'])
    expect(show({ Init: 'running', Compute: 'succeeded', Later: 'pending' })).toEqual(['Compute'])
    expect(show({ Init: 'succeeded', Compute: 'succeeded', Later: 'succeeded' }, 'succeeded')).toEqual([])
    // The next run starts with what it runs itself.
    expect(show({ Init: 'pending', Compute: 'pending', Later: 'running' })).toEqual(['Later'])
  })

  it('stays paused when a group that opens or closes moves the view to the end, and resumes when the user scrolls there', () => {
    const host = mountUi(createElement(ExecutionOutputLog, { status: 'running', packageName: 'DailyWarehouseLoad', entries: sampleEntries(), errorCount: 1, warningCount: 1, droppedCount: 0, perfSnapshot: samplePerfSnapshot(), onClear: vi.fn() }))
    const body = host.querySelector('.ssis-exec-output-body') as HTMLDivElement
    const following = () => host.querySelector('button.ssis-exec-follow-btn')!.getAttribute('aria-pressed') === 'true'
    let height = 2000
    Object.defineProperty(body, 'scrollHeight', { get: () => height, configurable: true })
    Object.defineProperty(body, 'clientHeight', { value: 200, configurable: true })
    const moved = (top: number, nextHeight = height) => {
      height = nextHeight
      body.scrollTop = top
      act(() => { body.dispatchEvent(new Event('scroll')) })
      return following()
    }
    const wheel = (deltaY: number) => act(() => { body.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true })) })
    const key = (name: string) => act(() => { body.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true })) })
    moved(1800)
    wheel(-60)
    expect(moved(1740)).toBe(false)
    // One group closes, which leaves the view at the end, and another opens above it.
    expect(moved(100, 300)).toBe(false)
    expect(moved(1800, 2000)).toBe(false)
    // So do lines of a full log that come above as many as go below.
    moved(1740)
    expect(moved(1800)).toBe(false)
    moved(1740)
    // New lines arrive while the user scrolls down to the end.
    wheel(60)
    expect(moved(1850, 2050)).toBe(true)
    wheel(-60)
    moved(1790)
    key('End')
    expect(moved(1900, 2100)).toBe(true)
    // A drag of the scroll bar resumes there too, but not once the button is released, which only the next move tells.
    const pointer = (type: string, buttons: number) => act(() => { body.dispatchEvent(new PointerEvent(type, { buttons, bubbles: true })) })
    wheel(-60)
    moved(1700)
    pointer('pointerdown', 1)
    pointer('pointermove', 0)
    expect(moved(1900)).toBe(false)
    moved(1700)
    pointer('pointerdown', 1)
    expect(moved(1950, 2150)).toBe(true)
  })

  it('goes on following while groups open and close, until the user scrolls up or takes the scroll bar', () => {
    const host = mountUi(createElement(ExecutionOutputLog, { status: 'running', packageName: 'DailyWarehouseLoad', entries: sampleEntries(), errorCount: 1, warningCount: 1, droppedCount: 0, perfSnapshot: samplePerfSnapshot(), onClear: vi.fn() }))
    const body = host.querySelector('.ssis-exec-output-body') as HTMLDivElement
    const followBtn = () => host.querySelector('button.ssis-exec-follow-btn') as HTMLButtonElement
    let height = 24_000
    Object.defineProperty(body, 'scrollHeight', { get: () => height, configurable: true })
    Object.defineProperty(body, 'clientHeight', { value: 200, configurable: true })
    act(() => { followBtn().click() })
    act(() => { followBtn().click() })
    // The running task's group closed, and the browser moved the view up to what is left.
    height = 900
    body.scrollTop = 59
    act(() => { body.dispatchEvent(new Event('scroll')) })
    expect(followBtn().getAttribute('aria-pressed')).toBe('true')
    act(() => { body.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true })) })
    expect(followBtn().getAttribute('aria-pressed')).toBe('true')
    act(() => { body.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true })) })
    expect(followBtn().getAttribute('aria-pressed')).toBe('false')
    // While the log grows a drag of the scroll bar looks like a group closing, so the press on it counts.
    act(() => { followBtn().click() })
    Object.defineProperty(body, 'clientWidth', { value: 500, configurable: true })
    const press = (target: Element, offsetX: number) => {
      const event = new MouseEvent('pointerdown', { bubbles: true })
      Object.defineProperty(event, 'offsetX', { value: offsetX })
      act(() => { target.dispatchEvent(event) })
      return followBtn().getAttribute('aria-pressed')
    }
    expect([press(body, 300), press(body.firstElementChild!, 505), press(body, 505)]).toEqual(['true', 'true', 'false'])
    // A key that scrolls up counts too, also when a group has opened below since the view last moved.
    const key = (name: string, by: number, init: KeyboardEventInit = {}) => {
      act(() => { followBtn().click() })
      body.scrollTop = height - 200
      act(() => { body.dispatchEvent(new Event('scroll')) })
      height += 480
      act(() => { body.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, ...init })) })
      expect(followBtn().getAttribute('aria-pressed')).toBe('true')
      body.scrollTop += by
      act(() => { body.dispatchEvent(new Event('scroll')) })
      const following = followBtn().getAttribute('aria-pressed')
      if (following === 'true') act(() => { followBtn().click() })
      return following
    }
    expect([key('PageUp', -180), key('ArrowUp', -40), key('Home', -700), key(' ', -180, { shiftKey: true }), key('Tab', -60, { shiftKey: true })]).toEqual(Array(5).fill('false'))
    expect(key('PageDown', 180)).toBe('true')
  })

  it('keeps the Output bar the same while the log fills, and says how much of a long run was left out', () => {
    const render = (props: object) => mountUi(createElement(ExecutionOutputLog, { status: 'running', packageName: 'DailyWarehouseLoad', entries: [], errorCount: 0, warningCount: 0, droppedCount: 0, onClear: vi.fn(), ...props }))
    const filters = (host: HTMLElement) => [...host.querySelectorAll('[role="radiogroup"][aria-label="Output Event Filters"] [role="radio"]')]
    const reserved = (host: HTMLElement) => filters(host).map(item => item.getAttribute('data-label'))
    const entry = sampleEntries()[0]!, snapshot = samplePerfSnapshot()
    const entries = Array.from({ length: 2_000 }, (_, seq) => ({ ...entry, seq, level: seq ? 'info' : 'rows' }))
    const perfSnapshot = { ...snapshot, nodeMetrics: [{ ...snapshot.nodeMetrics[0]!, executionCount: 386_537 }] }
    const empty = render({}), full = render({ entries, perfSnapshot, trimmedCount: 1_234 })
    const number = new Intl.NumberFormat().format
    const total = number(entries.length), runs = number(386_537)
    expect(reserved(empty)).toEqual(['All', 'Errors', 'Warnings', 'Info', 'Row Counts'].map(name => `${name} ${total}`))
    expect(reserved(full)).toEqual(reserved(empty))
    expect(empty.textContent).not.toContain('left out')
    const list = (host: HTMLElement) => host.querySelector<HTMLSelectElement>('select[aria-label="Output Event Filters"]')!
    expect(list(empty).style.width).toContain(`${`Row Counts ${total}`.length}ch`)
    expect(list(full).style.width).toBe(list(empty).style.width)
    expect(full.querySelector('select[data-priority]')?.getAttribute('aria-label')).toBe('Output View Mode')
    expect(full.querySelector('[data-event-filters]')?.getAttribute('aria-label')).toBe('Output Event Filters')
    expect(filters(full).map(item => item.textContent)).toEqual([`All ${total}`, `Errors ${number(0)}`, `Warnings ${number(0)}`, `Info ${number(1_999)}`, `Row Counts ${number(1)}`])
    expect([...list(full).options].map(item => item.textContent)).toEqual(filters(full).map(item => item.textContent))
    expect(full.querySelector(`[title="${runs} loop iterations"]`)?.textContent).toBe(`${runs} runs`)
    expect(full.textContent).toContain(`${total} events`)
    act(() => { list(full).value = 'rows'; list(full).dispatchEvent(new Event('change', { bubbles: true })) })
    expect(filters(full)[4]!.getAttribute('aria-checked')).toBe('true')
    expect(full.textContent).toContain(`${number(1)}/${total} events`)
    // A note of the panel's own, without the time, level and source of a message.
    const notes = [...full.querySelectorAll('.ssis-exec-log-note')]
    expect(notes.map(note => note.textContent)).toEqual([`${number(1_234)} older messages left out.`])
    // Its number grows with every batch, which the log around it would read out each time.
    expect(notes[0]!.closest('[aria-live="polite"]')).not.toBeNull()
    expect(notes[0]!.getAttribute('aria-live')).toBe('off')
    expect(full.textContent).not.toContain('--:--:--')
  })

  it('claims nothing about the run once its output is cleared', () => {
    const cleared = (status: 'running' | 'succeeded' | 'cancelled') => mountUi(createElement(ExecutionOutputLog, { status, packageName: 'Load', entries: [], errorCount: 0, warningCount: 0, droppedCount: 0, onClear: vi.fn(), ...(status === 'succeeded' ? { summary: 'Finished in 2s.' } : {}) })).querySelector('.empty-state')!.textContent
    expect(cleared('succeeded')).toBe('No messages to showFinished in 2s.')
    expect(cleared('cancelled')).toBe('No messages to show')
    expect(cleared('running')).toBe('Waiting for events…')
  })

  it('says the row count of a message once', () => {
    const entry = (message: string, rows: number): ExecutionOutputLogEntry => ({ seq: 1, timestamp: '2026-12-06T03:00:01.000Z', level: 'rows', source: 'DF', message, rows })
    const copied = (message: string, rows: number) => formatLogEntryForCopy(entry(message, rows)).split('\t').at(-1)
    expect(copied('Src to Cnt: 60,000 rows', 60_000)).toBe('Src to Cnt: 60,000 rows')
    expect(copied('Src to Cnt: 60.000 rows', 60_000)).toBe('Src to Cnt: 60.000 rows')
    expect(copied('Src to Cnt: 1 row', 1)).toBe('Src to Cnt: 1 row')
    expect(copied('Buffer flushed.', 1)).toBe('Buffer flushed. (1 row)')
    expect(copied('Read 5 rows of 160 rows', 60)).toBe('Read 5 rows of 160 rows (60 rows)')
    for (const defaultViewMode of ['grouped', 'flat'] as const) {
      const host = mountUi(createElement(ExecutionOutputLog, { status: 'running', packageName: 'Load', nodeStatuses: { DF: 'running' }, defaultViewMode, entries: [entry('A to B: 1 row', 1), { ...entry('Flushed.', 1), seq: 2 }], errorCount: 0, warningCount: 0, droppedCount: 0, onClear: vi.fn() }))
      expect([...host.querySelectorAll('.ssis-exec-log-msg')].map(message => message.textContent)).toEqual(['A to B: 1 row', 'Flushed.1 row'])
      expect(host.textContent).not.toContain('1 rows')
    }
  })

  it('preserves manual collapse when perfSnapshot arrives mid-run and prevents Control Flow name collisions from shadowing Data Flow jump targets', () => {
    const nodeStatuses: Record<string, SsisNodeExecutionStatus> = {
      'node-df': 'running',
      'OLE DB Source': 'running'
    }
    const knownNodes = [
      { id: 'node-prep', objectName: 'Prepare Staging' },
      { id: 'node-df', objectName: 'Load FactSales' },
      // Deliberate name collision with Data Flow component 'OLE DB Source'
      { id: 'cf-shadow-id', objectName: 'OLE DB Source' }
    ]
    const initialEntries: ExecutionOutputLogEntry[] = [
      { seq: 1, timestamp: '2026-12-06T03:00:01.000Z', level: 'warning', source: 'Load FactSales', message: '36 unmatched rows.' },
      { seq: 2, timestamp: '2026-12-06T03:00:02.000Z', level: 'rows', source: 'OLE DB Source', message: 'Read rows.', rows: 92400 }
    ]

    const onJumpToNode = vi.fn()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => {
      act(() => { root.unmount() })
      host.remove()
    })

    const renderWith = (perfSnapshot: SsisPerfSnapshot | null) => {
      act(() => {
        root.render(createElement(ExecutionOutputLog, {
          status: 'running',
          packageName: 'DailyWarehouseLoad',
          entries: initialEntries,
          errorCount: 0,
          warningCount: 1,
          droppedCount: 0,
          nodeStatuses,
          knownNodes,
          perfSnapshot,
          onJumpToNode,
          onClear: vi.fn()
        }))
      })
    }

    // 1. Mount BEFORE perfSnapshot arrives; manually collapse Load FactSales.
    renderWith(null)
    const toggleFor = (label: string) =>
      Array.from(host.querySelectorAll('button.ssis-exec-group-toggle')).find(b => b.textContent?.includes(label)) as HTMLButtonElement
    expect(toggleFor('Load FactSales').getAttribute('aria-expanded')).toBe('true')
    act(() => { toggleFor('Load FactSales').click() })
    expect(toggleFor('Load FactSales').getAttribute('aria-expanded')).toBe('false')

    // 2. Live perfSnapshot arrives mid-run: manual collapse MUST persist AND duration/rows badges appear!
    renderWith(samplePerfSnapshot())
    expect(toggleFor('Load FactSales').getAttribute('aria-expanded')).toBe('false')
    expect(toggleFor('Load FactSales').textContent).toContain('2.46s')
    expect(toggleFor('Load FactSales').textContent).toContain('92,400 rows')

    // 3. Clicking Jump on Data Flow component 'OLE DB Source' MUST target Data Flow component, NOT colliding Control Flow 'cf-shadow-id'!
    const jumpDf = host.querySelector('button[aria-label="Jump to OLE DB Source on Canvas"]') as HTMLButtonElement
    act(() => { jumpDf.click() })
    expect(onJumpToNode).toHaveBeenCalledWith('OLE DB Source', 'dataFlow', 'node-df')
  })

  it('keeps auto-scrolling at constant ring-buffer length, ignores stale async programmatic scroll events, and guards unmount during async copy', async () => {
    // 1. Sliding-window constant-length batch & async programmatic scroll guard.
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => {
      act(() => { root.unmount() })
      host.remove()
    })

    let resolveCopy!: () => void
    const pendingCopy = new Promise<void>(r => { resolveCopy = r })
    const onCopyText = vi.fn(() => pendingCopy)

    const makeWindow = (startSeq: number): ExecutionOutputLogEntry[] => [
      { seq: startSeq, timestamp: '2026-12-06T03:00:00.000Z', level: 'info', source: 'Prepare Staging', message: `Event ${startSeq}` },
      { seq: startSeq + 1, timestamp: '2026-12-06T03:00:01.000Z', level: 'info', source: 'Load FactSales', message: `Event ${startSeq + 1}` }
    ]

    const renderWindow = (entries: readonly ExecutionOutputLogEntry[], status: 'running' | 'succeeded' = 'running') => {
      act(() => {
        root.render(createElement(ExecutionOutputLog, {
          status,
          packageName: 'DailyWarehouseLoad',
          entries,
          errorCount: 0,
          warningCount: 0,
          droppedCount: 0,
          onCopyText,
          onClear: vi.fn()
        }))
      })
    }

    renderWindow(makeWindow(1))
    const body = host.querySelector('.ssis-exec-output-body') as HTMLDivElement
    const followBtn = () => host.querySelector('button.ssis-exec-follow-btn') as HTMLButtonElement

    let mockScrollHeight = 600
    Object.defineProperty(body, 'scrollHeight', { get: () => mockScrollHeight, configurable: true })
    Object.defineProperty(body, 'clientHeight', { value: 200, configurable: true })

    // Re-render with sliding window (same length=2, new seq 2..3) and larger scrollHeight.
    mockScrollHeight = 760
    renderWindow(makeWindow(2))
    expect(body.scrollTop).toBe(760)

    // Simulate async browser scroll event firing after content grew further while scrollTop is still at programmatic value:
    // Follow MUST NOT falsely pause!
    mockScrollHeight = 900
    act(() => { body.dispatchEvent(new Event('scroll')) })
    expect(followBtn().getAttribute('aria-pressed')).toBe('true')

    // Another constant-length sliding window batch (seq 3..4) must advance scrollTop to new scrollHeight (900).
    renderWindow(makeWindow(3), 'succeeded')
    expect(body.scrollTop).toBe(900)

    // Switching viewMode while Follow is active re-pins to latest scrollHeight.
    mockScrollHeight = 1040
    const flatTab = Array.from(host.querySelectorAll('button[role="radio"]')).find(b => b.textContent?.trim() === 'Flat') as HTMLButtonElement
    act(() => { flatTab.click() })
    expect(body.scrollTop).toBe(1040)

    // 2. Start async copy, then unmount BEFORE copy resolves: must not throw or leave dangling timer.
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const copyBtn = host.querySelector('button[aria-label="Copy Visible Execution Output"]') as HTMLButtonElement
    const callsBefore = setTimeoutSpy.mock.calls.length
    act(() => { copyBtn.click() })
    act(() => { root.unmount() })
    await act(async () => {
      resolveCopy()
      await pendingCopy
    })
    expect(setTimeoutSpy.mock.calls.length).toBe(callsBefore)
  })

  it('shows Starting the package… from the first moment and counts the run from its request and its tasks from the engine clock (UI-151)', async () => {
    const startingDock = mountUi(createElement(ExecutionOutputDock, {
      open: true,
      activeTab: 'output',
      status: 'starting',
      packageName: 'FirstRun',
      entries: [],
      errorCount: 0,
      warningCount: 0,
      droppedCount: 0,
      onClear: vi.fn(),
      onClose: vi.fn()
    }))
    expect(startingDock.querySelector('.empty-state')?.textContent).toContain('Starting the package…')
    expect(startingDock.textContent).not.toContain('No output yet')

    // Case 1: `started` event arrives over IPC BEFORE startExecution promise resolves.
    let resolveStart1!: (res: unknown) => void
    const startExecution1 = vi.fn(() => new Promise(resolve => { resolveStart1 = resolve }))
    const noopUnsub = () => () => {}
    const studio1 = new SsisStudioService({
      ssisStudio: {
        onWorkspaceChanged: noopUnsub,
        onRecentChanged: noopUnsub,
        onExecutionEvent: noopUnsub,
        startExecution: startExecution1
      } as never
    } as never)
    const clickTime1 = 1_700_000_000_000
    const pending1 = studio1.startLocalExecution({ packageId: 'pkg-1', scope: 'package', pauseAtStart: false }, 'FirstRun', clickTime1)
    // Simulate 600 ms passing while the runner boots, then `started` arrives before RPC resolves.
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(clickTime1 + 600)
    try {
      studio1.applyExecutionEvent({
        type: 'started',
        runId: 'run-first',
        packageId: 'pkg-1',
        packageName: 'FirstRun',
        scope: 'package',
        targetBand: '16.0',
        ssisHostPid: 4242,
        skippedExecutableIds: []
      })
      expect(studio1.getSnapshot().executionsByPackage['pkg-1']).toMatchObject({ requestedAtMs: clickTime1, startedAtMs: clickTime1 + 600 })
      resolveStart1({
        ok: true,
        value: { supported: true, runId: 'run-first', packageId: 'pkg-1', packageName: 'FirstRun', scope: 'package', targetBand: '16.0' }
      })
      await pending1
      expect(studio1.getSnapshot().executionsByPackage['pkg-1']).toMatchObject({ requestedAtMs: clickTime1, startedAtMs: clickTime1 + 600 })
    } finally {
      nowSpy.mockRestore()
      studio1.dispose()
    }

    // Case 2: startExecution promise resolves BEFORE `started` event arrives.
    const clickTime2 = 1_700_000_010_000
    const nowSpy2 = vi.spyOn(Date, 'now').mockReturnValue(clickTime2 + 650)
    const studio2 = new SsisStudioService({
      ssisStudio: {
        onWorkspaceChanged: noopUnsub,
        onRecentChanged: noopUnsub,
        onExecutionEvent: noopUnsub,
        startExecution: vi.fn().mockResolvedValue({
          ok: true,
          value: { supported: true, runId: 'run-second', packageId: 'pkg-2', packageName: 'SecondRun', scope: 'package', targetBand: '16.0' }
        })
      } as never
    } as never)
    try {
      await studio2.startLocalExecution({ packageId: 'pkg-2', scope: 'package', pauseAtStart: false }, 'SecondRun', clickTime2)
      expect(studio2.getSnapshot().executionsByPackage['pkg-2']).toMatchObject({ requestedAtMs: clickTime2, startedAtMs: clickTime2 + 650 })
      studio2.applyExecutionEvent({
        type: 'started',
        runId: 'run-second',
        packageId: 'pkg-2',
        packageName: 'SecondRun',
        scope: 'package',
        targetBand: '16.0',
        ssisHostPid: 4243,
        skippedExecutableIds: []
      })
      expect(studio2.getSnapshot().executionsByPackage['pkg-2']).toMatchObject({ requestedAtMs: clickTime2, startedAtMs: clickTime2 + 650 })
    } finally {
      nowSpy2.mockRestore()
      studio2.dispose()
    }
  })
  describe('the clock of a run', () => {
    const requested = 1_700_000_000_000
    const at = (ms: number) => vi.spyOn(Date, 'now').mockReturnValue(requested + ms)
    const ids = { runId: 'run', packageId: 'pkg' }
    const started = { type: 'started', ...ids, packageName: 'Clock', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] } as const
    const reply = { ok: true, value: { supported: true, ...ids, packageName: 'Clock', scope: 'package', targetBand: '16.0' } }
    const studioWith = (startExecution: () => Promise<unknown>) => {
      const none = () => () => {}
      return new SsisStudioService({ ssisStudio: { onWorkspaceChanged: none, onRecentChanged: none, onExecutionEvent: none, startExecution } } as never)
    }
    const start = (studio: SsisStudioService) => studio.startLocalExecution({ packageId: 'pkg', scope: 'package', pauseAtStart: false }, 'Clock', requested)
    const run = (studio: SsisStudioService) => studio.getSnapshot().executionsByPackage['pkg']
    const bar = (exec: NonNullable<ReturnType<typeof run>>) => {
      const clock = runBarClock(exec)
      return mountUi(createElement(RunBar, {
        status: exec.status, startedAtMs: clock.startedAtMs, elapsedMs: clock.elapsedMs, engineMs: clock.engineMs, selectedCount: 0, pauseAtStart: false, outputOpen: false, errorCount: 0, warningCount: 0,
        problemErrorCount: 0, problemWarningCount: 0, onRunPackage: vi.fn(), onRunSelected: vi.fn(), onStop: vi.fn(), onTogglePauseAtStart: vi.fn(), onToggleOutput: vi.fn(), onToggleProblems: vi.fn(), onValidatePackage: vi.fn(), attachedViewerCount: 0
      } as never)).querySelector<HTMLElement>('[data-testid="ssis-run-elapsed"]')!
    }
    afterEach(() => { vi.restoreAllMocks() })

    it('puts a lost Windows host in the error log even after normal output', () => {
      const studio = studioWith(async () => reply)
      studio.applyExecutionEvent(started)
      studio.applyExecutionEvent({ type: 'log', ...ids, entries: [
        { seq: 8, level: 'info', source: 'Task', timestamp: new Date().toISOString(), message: 'Starting' }
      ] })
      const message = 'The Windows SSIS host stopped before answering.'
      studio.applyExecutionEvent({ type: 'completed', ...ids, status: 'failed', elapsedMs: 300, code: 'HOST_LOST',
        errorCount: 1, warningCount: 0, droppedEvents: 0, message })
      expect(run(studio)?.logs).toMatchObject([{ level: 'info' }, { level: 'error', message }])
      expect(run(studio)?.errorCount).toBe(1)
      studio.dispose()
    })

    it('offers a Windows host restart without starting another package', () => {
      const restart = vi.fn(), launch = vi.fn()
      const host = mountUi(createElement(RunBar, {
        status: 'failed', selectedCount: 0, pauseAtStart: false, outputOpen: true, errorCount: 1, warningCount: 0,
        problemErrorCount: 0, problemWarningCount: 0, onRunPackage: launch, onRunSelected: vi.fn(), onStop: vi.fn(),
        onTogglePauseAtStart: vi.fn(), onToggleOutput: vi.fn(), onToggleProblems: vi.fn(), onValidatePackage: vi.fn(),
        onRestartWindowsHost: restart, attachedViewerCount: 0
      } as never))
      const button = [...host.querySelectorAll('button')].find(item => item.textContent?.includes('Restart Windows Host'))
      expect(button?.getAttribute('aria-label')).toBe('Restart Windows Host')
      expect(button?.hasAttribute('data-overflow-item')).toBe(true)
      const buttons = [...host.querySelectorAll('button')]
      const stop = host.querySelector<HTMLButtonElement>('button[aria-label="Stop"]')!
      expect(stop).toBeTruthy()
      expect(buttons.indexOf(button!)).toBeGreaterThan(buttons.indexOf(stop))
      button!.click()
      expect(restart).toHaveBeenCalledOnce()
      expect(launch).not.toHaveBeenCalled()
    })

    it('ends no lower than it showed, and says what the package itself took', async () => {
      const studio = studioWith(async () => reply)
      at(400)
      await start(studio)
      at(1_000)
      studio.applyExecutionEvent(started)
      // The engine counts a task from its own start: 200 ms after the event is 200 ms into the run.
      studio.applyExecutionEvent({ type: 'nodeStatus', ...ids, updates: [{ executableId: 'a', name: 'Load', status: 'running', startedAtMs: 0, nodeId: 'a', kind: 'Task' }] } as never)
      at(1_200)
      studio.flushPendingExecutionEvents()
      studio.applyExecutionEvent({ type: 'rowCounts', ...ids, updates: [] })
      studio.flushPendingExecutionEvents()
      expect(studio.getSnapshot().perfByPackage['pkg']?.totalDurationMs).toBeLessThanOrEqual(200)
      at(1_320)
      studio.applyExecutionEvent({ type: 'completed', ...ids, status: 'succeeded', elapsedMs: 300, errorCount: 0, warningCount: 0, droppedEvents: 0, message: 'Done' })
      expect(runBarClock(run(studio)!)).toEqual({ startedAtMs: requested, elapsedMs: 1_320, engineMs: 300 })
      expect(studio.getSnapshot().perfByPackage['pkg']?.totalDurationMs).toBe(300)
      const timer = bar(run(studio)!)
      expect(timer.textContent).toContain('1.32')
      expect(timer.title).toBe('1.32s in all, with starting the runner. The runner reports 300ms, as the Timeline shows.')
      studio.dispose()
    })

    it('says nothing of a time the runner reports when the run was stopped before it started', async () => {
      const studio = studioWith(async () => reply)
      at(400)
      await start(studio)
      at(2_670)
      studio.applyExecutionEvent({ type: 'completed', ...ids, status: 'cancelled', elapsedMs: 372, errorCount: 0, warningCount: 0, droppedEvents: 0, message: 'Canceled' })
      expect(runBarClock(run(studio)!)).toEqual({ startedAtMs: requested, elapsedMs: 2_670 })
      expect(bar(run(studio)!).getAttribute('title')).toBeNull()
      studio.dispose()
    })

    it('counts from its request too when it ends before the reply to its start', async () => {
      let answer!: (value: unknown) => void
      const studio = studioWith(() => new Promise(resolve => { answer = resolve }))
      const pending = start(studio)
      at(500)
      studio.applyExecutionEvent(started)
      at(700)
      studio.applyExecutionEvent({ type: 'completed', ...ids, status: 'succeeded', elapsedMs: 200, errorCount: 0, warningCount: 0, droppedEvents: 0, message: 'Done' })
      at(900)
      answer(reply)
      await pending
      expect(run(studio)?.status).toBe('succeeded')
      expect(runBarClock(run(studio)!)).toEqual({ startedAtMs: requested, elapsedMs: 700, engineMs: 200 })
      studio.dispose()
    })

    it.each([
      ['is refused', async () => ({ ok: true, value: { supported: false, reason: 'host-unavailable', message: 'No runner' } })],
      ['fails', async () => ({ ok: false, error: { message: 'Backend lost' } })],
      ['loses its backend', async () => { throw new Error('Backend lost') }]
    ])('leaves nothing for the next run when a start %s', async (_name, startExecution) => {
      const studio = studioWith(startExecution as () => Promise<unknown>)
      studio.applyExecutionEvent(started)
      studio.applyExecutionEvent({ type: 'completed', ...ids, status: 'succeeded', elapsedMs: 300,
        errorCount: 0, warningCount: 0, droppedEvents: 0, message: 'Done' })
      expect(run(studio)?.status).toBe('succeeded')
      await start(studio).catch(() => {})
      expect(run(studio)).toBeUndefined()
      expect(studio.getSnapshot().perfByPackage.pkg).toBeUndefined()
      at(60_000)
      studio.applyExecutionEvent(started)
      expect(runBarClock(run(studio)!).startedAtMs).toBe(requested + 60_000)
      studio.dispose()
    })
  })
})
