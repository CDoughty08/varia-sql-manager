// @vitest-environment happy-dom
// Cross-platform contract & UI tests for PR 7G: Offline SSIS Best-Practices Linter (SSIS001-SSIS012)
// and Explicit On-Demand "Validate Package" via Windows Varia.SsisHost.
// Uses Node mock sidecars ONLY (never spawns Release .NET binaries), keeping the .NET-free docs CI lane green!
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SsisHostSupervisor } from '../src/main/ssis-host/supervisor'
import type { SsisHostSpawnSpec } from '../src/main/ssis-host/spawn-spec'
import { SsisHostValidateClient } from '../src/main/ssis-host/validate-client'
import { SsisDiagnosticsService, SsisDiagnosticsUntrustedError } from '../src/main/ssis-studio/diagnostics'
import { createRoutedSsisHostTransport, SsisExecutionRouter, type ISsisExecutionProvider } from '../src/main/ssis-studio/execution-router'
import {
  ssisLintPackageSchema,
  ssisValidatePackageSchema,
  type SsisDiagnosticItem
} from '../src/shared/ssis-studio/diagnostics'
import type { SsisPerfSnapshot } from '../src/shared/ssis-studio/perf'
import { ssisHostMethodPolicies, ssisHostSensitiveMethods } from '../src/shared/ssis-host/methods'
import RunBar, { ExecutionOutputDock } from '../src/renderer/src/ssis-studio/RunBar'
import ProblemsPanel from '../src/renderer/src/ssis-studio/ProblemsPanel'
import { SsisDiagnosticsAndDiffController } from '../src/renderer/src/ssis-studio/services/diagnostics-and-diff'
import type { SsisServiceHost, SsisStudioSnapshot } from '../src/renderer/src/ssis-studio/services/types'
import { problemTargets } from '../src/renderer/src/ssis-studio/problem-targets'
import type { SsisExecutableDto } from '../src/shared/ssis-studio/graph'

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
<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="DailyWarehouseLoad" DTS:ProtectionLevel="0">
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType="Microsoft.ExecuteSQLTask" DTS:ObjectName="Prepare Staging" />
  </DTS:Executables>
</DTS:Executable>`

let cleanupRoots: (() => void)[] = []

afterEach(() => {
  for (const fn of cleanupRoots.splice(0)) fn()
})

function mountUi(element: React.ReactElement): HTMLDivElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => { root.render(element) })
  cleanupRoots.push(() => {
    act(() => { root.unmount() })
    container.remove()
  })
  return container
}

describe('PR 7G — SsisHostValidateClient & SsisDiagnosticsService contracts', () => {
  it('registers ssisHost.exec.validate as sensitive with 60s deadline and strict schemas', () => {
    expect(ssisHostMethodPolicies['ssisHost.exec.validate']).toEqual({
      kind: 'unary',
      deadlineMs: 60_000,
      sensitive: true
    })
    expect(ssisHostSensitiveMethods).toContain('ssisHost.exec.validate')
    expect(ssisLintPackageSchema.safeParse({ packageId: 'pkg-1' }).success).toBe(true)
    expect(ssisLintPackageSchema.safeParse({ packageId: 'pkg-1', extra: 1 }).success).toBe(false)
    expect(ssisValidatePackageSchema.safeParse({ packageId: 'pkg-1' }).success).toBe(true)
    expect(ssisValidatePackageSchema.safeParse({ packageId: '' }).success).toBe(false)
  })

  it('SsisHostValidateClient validates standalone & project packages via Node mock SsisHostSupervisor', async () => {
    const supervisor = new SsisHostSupervisor(mockHostSpec('validate-fail'), { platform: 'win32' })
    const client = new SsisHostValidateClient({ host: supervisor })
    try {
      // Untrusted call rejected before touching supervisor.
      await expect(client.validateStandalone({
        trusted: false,
        packageId: 'pkg-1',
        packageName: 'DailyWarehouseLoad',
        targetBand: '16.0',
        packageXml: sampleDtsx
      })).rejects.toMatchObject({ code: 'SSIS_UNTRUSTED_WORKSPACE' })

      // Standalone validation returns diagnostics with nodeId/refId mapping.
      const standalone = await client.validateStandalone({
        trusted: true,
        packageId: 'pkg-1',
        packageName: 'DailyWarehouseLoad',
        targetBand: '16.0',
        packageXml: sampleDtsx
      })
      expect(standalone.supported).toBe(true)
      if (standalone.supported) {
        expect(standalone.ok).toBe(false)
        expect(standalone.status).toBe('failed')
        expect(standalone.mode).toBe('package')
        expect(standalone.errorCount).toBe(1)
        expect(standalone.warningCount).toBe(1)
        expect(standalone.diagnostics[0]?.nodeId).toBe('{22222222-2222-2222-2222-222222222221}')
        expect(standalone.diagnostics[1]).toMatchObject({ surface: 'dataFlow', parentTaskId: '{22222222-2222-2222-2222-222222222222}' })
      }

      // Project validation stages in-memory .ispac via stageSnapshot({ kind: 'project' }) and validates.
      const fakeIspac = Buffer.from('PK\x03\x04mock-ispac-bytes', 'utf8')
      const project = await client.validateProject({
        trusted: true,
        packageId: 'pkg-1',
        packageName: 'DailyWarehouseLoad',
        packageEntryName: 'DailyWarehouseLoad.dtsx',
        targetBand: '16.0',
        ispacBytes: fakeIspac
      })
      expect(project.supported).toBe(true)
      if (project.supported) {
        expect(project.mode).toBe('project')
        expect(project.errorCount).toBe(1)
      }
    } finally {
      await supervisor.stop()
    }
  })

  it('SsisHostValidateClient degrades cleanly on non-Windows and missing SSIS runtime', async () => {
    const linuxClient = new SsisHostValidateClient({ host: undefined })
    const nonWin = await linuxClient.validateStandalone({
      trusted: true,
      packageId: 'pkg-1',
      packageName: 'Pkg',
      targetBand: '16.0',
      packageXml: sampleDtsx
    })
    expect(nonWin).toMatchObject({ supported: false, reason: 'windows-only' })

    const noBandsSup = new SsisHostSupervisor(mockHostSpec('no-bands'), { platform: 'win32' })
    const noBandsClient = new SsisHostValidateClient({ host: noBandsSup })
    try {
      const missing = await noBandsClient.validateStandalone({
        trusted: true,
        packageId: 'pkg-1',
        packageName: 'Pkg',
        targetBand: '16.0',
        packageXml: sampleDtsx
      })
      expect(missing).toMatchObject({ supported: false, reason: 'runtime-missing' })
    } finally {
      await noBandsSup.stop()
    }
  })

  it('SsisHostValidateClient aborts staged snapshot on validatePackage failure in both project and staged standalone modes', async () => {
    const abortStage = vi.fn(async () => undefined)
    const fakeHost = {
      supported: true,
      probe: vi.fn(async () => ({
        supported: true,
        bands: [{ version: '16.0', label: 'SQL Server 2022', installed: true }]
      })),
      stageSnapshot: vi.fn(async () => ({ stageId: 'stage-abort-1', generation: 7 })),
      abortStage,
      validatePackage: vi.fn(async () => { throw new Error('Simulated host transport failure') })
    }
    const client = new SsisHostValidateClient({ host: fakeHost as never, inlineThresholdBytes: 16 })

    await expect(client.validateProject({
      trusted: true,
      packageId: 'pkg-1',
      packageName: 'Main',
      packageEntryName: 'Main.dtsx',
      targetBand: '16.0',
      ispacBytes: Buffer.from('fake-ispac-bytes')
    })).rejects.toThrow('Simulated host transport failure')
    expect(abortStage).toHaveBeenCalledWith('stage-abort-1', { generation: 7 })

    abortStage.mockClear()
    await expect(client.validateStandalone({
      trusted: true,
      packageId: 'pkg-2',
      packageName: 'LargeStandalone',
      targetBand: '16.0',
      packageXml: '<DTS:Executable>' + 'A'.repeat(64) + '</DTS:Executable>'
    })).rejects.toThrow('Simulated host transport failure')
    expect(abortStage).toHaveBeenCalledWith('stage-abort-1', { generation: 7 })
  })

  it.each(['package', 'project', 'removed'] as const)('pins validation to the target chosen before compilation (%s)', async variant => {
    const mode = variant === 'project' ? 'project' : 'package'
    const router = new SsisExecutionRouter({ initialSelectedTargetId: 'local' })
    function register(targetId: string, kind: 'localWindows' | 'remoteWindows') {
      const probe = vi.fn<NonNullable<ISsisExecutionProvider['probe']>>().mockResolvedValue({
        supported: true, arch: 'x64', runtime: 'mock', dpapiAvailable: true, staReady: true,
        bands: [{ band: '16.0', sqlVersion: '2022', installed: true }]
      })
      const stageSnapshot = vi.fn(async () => ({ stageId: 'snapshot', generation: 1, bytes: 3, sha256: '' }))
      const validatePackage = vi.fn<ISsisExecutionProvider['validatePackage']>().mockResolvedValue({
        ok: true, mode, status: 'succeeded', elapsedMs: 1, errorCount: 0, warningCount: 0,
        infoCount: 0, truncated: false, diagnostics: [], message: 'Validated'
      })
      router.register({
        targetId, kind, label: targetId, shortLabel: targetId, supported: true,
        probe, stageSnapshot, validatePackage, getCapabilities: vi.fn(),
        runExecution: vi.fn(), stopExecution: vi.fn(), resumeExecution: vi.fn()
      })
      return { probe, stageSnapshot, validatePackage }
    }
    const local = register('local', 'localWindows'), remote = register('remote', 'remoteWindows')
    const bytes = Buffer.from('pkg')
    const service = new SsisDiagnosticsService({
      router,
      trust: { isTrusted: async () => true },
      validateClient: new SsisHostValidateClient({ host: createRoutedSsisHostTransport(router) }),
      compileScripts: async () => {
        await router.selectTarget('remote')
        if (variant === 'removed') router.unregister('local')
        return { scripts: [], [Symbol.dispose]() {} }
      },
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg', solutionSessionId: 'session', canonicalRoot: '/workspace',
          relativePath: 'Main.dtsx', canonicalPath: '/workspace/Main.dtsx',
          ...(mode === 'project' ? { projectId: 'proj', projectKey: 'key' } : {})
        }),
        resolveConnectionProject: vi.fn().mockReturnValue({ canonicalPath: '/workspace/Test.dtproj', isStandalone: false }),
        invokeBackend: vi.fn().mockResolvedValue(mode === 'project'
          ? { packageEntryName: 'Main.dtsx', chunked: false, totalBytes: bytes.length,
              sha256: createHash('sha256').update(bytes).digest('hex'), ispacBase64: bytes.toString('base64') }
          : { packageName: 'Main', packageXml: '<Executable />' })
      }
    })
    const result = await service.validatePackage({ packageId: 'pkg' })
    expect(router.selectedTargetId).toBe('remote')
    expect(remote.probe).not.toHaveBeenCalled()
    expect(remote.stageSnapshot).not.toHaveBeenCalled()
    expect(remote.validatePackage).not.toHaveBeenCalled()
    if (variant === 'removed') {
      expect(result).toMatchObject({ supported: false, reason: 'host-unavailable' })
      expect(local.validatePackage).not.toHaveBeenCalled()
    } else {
      expect(result).toMatchObject({ supported: true, ok: true })
      expect(local.probe).toHaveBeenCalledOnce()
      expect(local.stageSnapshot).toHaveBeenCalledTimes(mode === 'project' ? 1 : 0)
      expect(local.validatePackage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ kind: mode, allowUserKey: true }), expect.anything())
    }
  })

  it('SsisDiagnosticsService allows offline lintPackage in Restricted Mode while blocking live validatePackage', async () => {
    const invokeBackend = vi.fn(async (method: string) => {
      if (method === 'ssisStudio.diagnostics.lintPackage') {
        return {
          packageName: 'DailyWarehouseLoad',
          protectionLevel: 'DontSaveSensitive',
          diagnostics: [{
            code: 'SSIS001',
            severity: 'warning',
            source: 'linter',
            message: 'Avoid SELECT * in OLE DB Source.',
            nodeId: 'comp-1',
            surface: 'dataFlow'
          }],
          errorCount: 0,
          warningCount: 1,
          infoCount: 0,
          truncated: false,
          configLoaded: false,
          rulesEvaluated: 12
        }
      }
      throw new Error(`Unexpected backend method: ${method}`)
    })

    const validateClient = {
      supported: true,
      validateStandalone: vi.fn(),
      validateProject: vi.fn()
    }

    const service = new SsisDiagnosticsService({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-1',
          projectId: 'proj-1',
          projectKey: 'proj-key',
          solutionSessionId: 'sess-1',
          canonicalRoot: '/workspace',
          canonicalPath: '/workspace/Demo/DailyWarehouseLoad.dtsx',
          relativePath: 'DailyWarehouseLoad.dtsx',
          targetServerVersion: 'SQLServer2022'
        }),
        resolveConnectionProject: () => ({
          solutionSessionId: 'sess-1',
          projectId: 'proj-1',
          projectName: 'Demo',
          projectKey: 'proj-key',
          canonicalRoot: '/workspace',
          canonicalPath: '/workspace/Demo/Demo.dtproj',
          isStandalone: false,
          targetServerVersion: 'SQLServer2022',
          packages: []
        }),
        invokeBackend: invokeBackend as never
      },
      trust: { isTrusted: async () => false },
      validateClient
    })

    // Offline linter MUST succeed even in Restricted (Untrusted) Mode!
    const lintRes = await service.lintPackage({ packageId: 'pkg-1' })
    expect(lintRes.packageName).toBe('DailyWarehouseLoad')
    expect(lintRes.warningCount).toBe(1)
    expect(lintRes.diagnostics[0]?.code).toBe('SSIS001')

    // Live COM Validate Package MUST fail closed in Restricted Mode before calling backend or SsisHost!
    await expect(service.validatePackage({ packageId: 'pkg-1' })).rejects.toBeInstanceOf(SsisDiagnosticsUntrustedError)
    expect(validateClient.validateProject).not.toHaveBeenCalled()
    expect(validateClient.validateStandalone).not.toHaveBeenCalled()
  })

  it('SsisDiagnosticsService reassembles chunked validation project streams (> 10 MiB) and zeroes buffers', async () => {
    const chunk0 = Buffer.from('CHUNK-ZERO-BYTES-')
    const chunk1 = Buffer.from('CHUNK-ONE-BYTES!')
    const full = Buffer.concat([chunk0, chunk1])
    const sha256 = createHash('sha256').update(full).digest('hex')

    const invokeBackend = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'ssisStudio.diagnostics.buildValidationProjectStream') {
        return {
          projectName: 'BigProj',
          packageEntryName: 'Main.dtsx',
          targetServerVersion: 'SQLServer2025',
          totalBytes: full.byteLength,
          sha256,
          chunked: true,
          streamId: 'stream-99',
          chunkCount: 2,
          chunkBytes: chunk0.byteLength,
          warnings: []
        }
      }
      if (method === 'ssisStudio.diagnostics.readValidationProjectStreamChunk') {
        const idx = params.chunkIndex as number
        const buf = idx === 0 ? chunk0 : chunk1
        return {
          streamId: 'stream-99',
          chunkIndex: idx,
          totalChunks: 2,
          totalBytes: full.byteLength,
          dataBase64: buf.toString('base64'),
          isLast: idx === 1,
          aborted: false
        }
      }
      throw new Error(`Unexpected method ${method}`)
    })

    let capturedBytes: Buffer | undefined
    let capturedBytesCopy: Buffer | undefined
    const validateClient = {
      supported: true,
      validateStandalone: vi.fn(),
      validateProject: vi.fn(async (p: { ispacBytes: Uint8Array; targetBand: string; packageEntryName: string }) => {
        capturedBytes = Buffer.from(p.ispacBytes.buffer, p.ispacBytes.byteOffset, p.ispacBytes.byteLength)
        capturedBytesCopy = Buffer.from(p.ispacBytes)
        return {
          supported: true as const,
          ok: true,
          status: 'succeeded' as const,
          mode: 'project' as const,
          packageId: 'pkg-big',
          packageName: 'Main',
          elapsedMs: 25,
          diagnostics: [],
          errorCount: 0,
          warningCount: 0,
          infoCount: 0,
          truncated: false,
          message: 'OK',
          ranAt: new Date().toISOString()
        }
      })
    }

    const service = new SsisDiagnosticsService({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-big',
          projectId: 'proj-big',
          projectKey: 'big-key',
          solutionSessionId: 'sess-1',
          canonicalRoot: '/workspace',
          canonicalPath: '/workspace/BigProj/Main.dtsx',
          relativePath: 'Main.dtsx',
          targetServerVersion: 'SQLServer2025'
        }),
        resolveConnectionProject: () => ({
          solutionSessionId: 'sess-1',
          projectId: 'proj-big',
          projectName: 'BigProj',
          projectKey: 'big-key',
          canonicalRoot: '/workspace',
          canonicalPath: '/workspace/BigProj/BigProj.dtproj',
          isStandalone: false,
          targetServerVersion: 'SQLServer2025',
          packages: []
        }),
        invokeBackend: invokeBackend as never
      },
      trust: { isTrusted: async () => true },
      validateClient
    })

    const res = await service.validatePackage({ packageId: 'pkg-big' })
    expect(res.supported && res.ok).toBe(true)
    expect(validateClient.validateProject).toHaveBeenCalledTimes(1)
    expect(capturedBytesCopy?.equals(full)).toBe(true)
    // Buffer must be zeroed in finally!
    expect(capturedBytes?.every(b => b === 0)).toBe(true)
  })
})

describe('PR 7G — RunBar Validate Package & ProblemsPanel UI', () => {
  const sampleLinter: SsisDiagnosticItem[] = [
    {
      code: 'SSIS001',
      severity: 'warning',
      source: 'linter',
      message: 'OLE DB Source uses SELECT *. Explicitly specify columns.',
      nodeId: 'df-src-1',
      objectName: 'Sales Source',
      surface: 'dataFlow',
      parentTaskId: 'task-df-1',
      ruleTitle: 'Avoid SELECT * in Data Flow Sources'
    },
    {
      code: 'SSIS012',
      severity: 'info',
      source: 'linter',
      message: 'Executable Legacy Step is disabled.',
      nodeId: 'task-legacy',
      objectName: 'Legacy Step',
      surface: 'controlFlow'
    }
  ]

  const sampleValidate: SsisDiagnosticItem[] = [
    {
      code: '0xC001000E',
      severity: 'error',
      source: 'validate',
      message: 'Connection manager Stage_SQL could not be acquired.',
      nodeId: 'task-sql-1',
      refId: 'Package\\Truncate Stage',
      objectName: 'Truncate Stage'
    }
  ]

  it('renders explicit Validate Package button in RunBar (never auto-invoked) and toggles Problems tab', () => {
    const onValidate = vi.fn()
    const onToggleProblems = vi.fn()
    const el = mountUi(createElement(RunBar, {
      status: 'idle',
      selectedCount: 0,
      pauseAtStart: false,
      outputOpen: false,
      activeDockTab: 'output',
      errorCount: 0,
      warningCount: 0,
      problemErrorCount: 1,
      problemWarningCount: 1,
      problemInfoCount: 1,
      onRunPackage: () => {},
      onRunSelected: () => {},
      onValidatePackage: onValidate,
      onTogglePauseAtStart: () => {},
      onStop: () => {},
      onToggleOutput: () => {},
      onToggleProblems
    }))

    // The worst count shows; the tooltip has them all.
    const count = el.querySelector('[aria-label="Problems"] .ssis-sub-tab-count')!
    expect([count.textContent, count.className, count.getAttribute('title')]).toEqual(['1', 'ssis-sub-tab-count is-err', '1 error, 1 warning, 1 info'])
    expect(el.querySelector('[aria-label="Build & Execution Output"] .ssis-sub-tab-count')).toBeNull()
    // Over the corner of an icon, a longer number would cover the label.
    const many = mountUi(createElement(RunBar, {
      status: 'idle', selectedCount: 0, pauseAtStart: false, outputOpen: false, errorCount: 100, warningCount: 0, problemErrorCount: 99,
      onRunPackage: () => {}, onRunSelected: () => {}, onTogglePauseAtStart: () => {}, onStop: () => {}, onToggleOutput: () => {}, onToggleProblems
    }))
    const shown = (label: string) => { const badge = many.querySelector(`[aria-label="${label}"] .ssis-sub-tab-count`)!; return [badge.textContent, badge.getAttribute('title')] }
    expect([shown('Problems'), shown('Build & Execution Output')]).toEqual([['99', '99 errors'], ['99+', '100 errors']])

    // Validate Package must NEVER auto-run on mount!
    expect(onValidate).not.toHaveBeenCalled()

    const validateBtn = [...el.querySelectorAll('button')].find(b => b.textContent?.includes('Validate Package'))
    expect(validateBtn).toBeTruthy()
    expect(validateBtn?.disabled).toBe(false)
    act(() => { validateBtn?.click() })
    expect(onValidate).toHaveBeenCalledTimes(1)

    const problemsBtn = [...el.querySelectorAll('button')].find(b => b.textContent?.includes('Problems'))
    expect(problemsBtn).toBeTruthy()
    act(() => { problemsBtn?.click() })
    expect(onToggleProblems).toHaveBeenCalledTimes(1)
  })

  it('counts the messages of a package that has only info ones on the Problems tab', () => {
    const info = (code: string) => ({ code, severity: 'info', source: 'linter', message: 'A note.' }) as unknown as SsisDiagnosticItem
    const noop = () => {}
    const el = mountUi(createElement(ExecutionOutputDock, {
      open: true, activeTab: 'output', status: 'idle', packageName: 'Load', entries: [], errorCount: 0, warningCount: 0, droppedCount: 0, linterDiagnostics: [info('SSIS001'), info('SSIS002')], validationDiagnostics: [info('SSIS003')], onClear: noop, onClose: noop
    }))
    const count = [...el.querySelectorAll('[role="tab"]')].find(tab => tab.textContent?.includes('Problems'))!.querySelector('.ssis-sub-tab-count')
    expect(count?.textContent).toBe('3')
    expect(count?.getAttribute('title')).toBe('3 info')
  })

  it('counts all the spans of a run in the tooltip of the Timeline tab, with only a dot over its icon while the run is live', () => {
    const noop = () => {}
    const timeline = (snapshot: Partial<SsisPerfSnapshot> | null, kept = 0) => {
      const el = mountUi(createElement(ExecutionOutputDock, {
        open: true, activeTab: 'output', status: 'running', packageName: 'Load', entries: [], errorCount: 0, warningCount: 0, droppedCount: 0, onClear: noop, onClose: noop,
        perfSnapshot: snapshot && { nodeMetrics: [], dataFlowPaths: [], spansTruncated: false, totalSpanCount: kept, spans: Array.from({ length: kept }, () => ({})), ...snapshot } as unknown as SsisPerfSnapshot
      }))
      const tab = [...el.querySelectorAll('[role="tab"]')].find(item => item.textContent?.includes('Timeline'))!
      return [tab.textContent, tab.getAttribute('title'), tab.querySelector('.ssis-corner-count > .live-dot') !== null]
    }
    expect(timeline(null)).toEqual(['Timeline', 'Timeline', false])
    expect(timeline({ isLive: true })).toEqual(['Timeline', 'Timeline', true])
    expect(timeline({ isLive: true }, 1)).toEqual(['Timeline', 'Timeline (1 span so far)', true])
    expect(timeline({ isLive: false }, 2_000)).toEqual(['Timeline', 'Timeline (2,000 spans)', false])
    // The snapshot keeps only the first spans of a long run.
    expect(timeline({ isLive: true, spansTruncated: true, totalSpanCount: 41_494 }, 2_000)).toEqual(['Timeline', 'Timeline (41,494 spans so far)', true])
    expect(timeline({ isLive: false, spansTruncated: true, totalSpanCount: 943_902 }, 2_000)).toEqual(['Timeline', 'Timeline (943,902 spans)', false])
    // An imported run is cut off before its spans are counted.
    expect(timeline({ isLive: false, spansTruncated: true }, 1_000)).toEqual(['Timeline', 'Timeline (more than 1,000 spans)', false])
  })

  it('renders unified ProblemsPanel inside ExecutionOutputDock with severity/source filters and click-to-jump', () => {
    const onJump = vi.fn()
    const onRefreshLint = vi.fn()
    const onValidate = vi.fn()

    const el = mountUi(createElement(ExecutionOutputDock, {
      open: true,
      activeTab: 'problems',
      status: 'idle',
      packageName: 'DailyWarehouseLoad',
      entries: [],
      errorCount: 0,
      warningCount: 0,
      droppedCount: 0,
      linterDiagnostics: sampleLinter,
      validationDiagnostics: sampleValidate,
      validationSummary: 'Package validation reported 1 error.',
      validationStatus: 'failed',
      validationMode: 'project',
      validationElapsedMs: 142,
      lintConfigLoaded: true,
      onRefreshLint,
      onValidatePackage: onValidate,
      canJumpToDiagnostic: item => item.code !== 'SSIS012',
      onJumpToDiagnostic: onJump,
      onClear: () => {},
      onClose: () => {}
    }))

    // Zero inline <svg>
    expect(el.querySelectorAll('svg').length).toBe(0)

    // Shows all 3 combined diagnostics sorted errors -> warnings -> info.
    const rows = [...el.querySelectorAll('[role="listitem"]')]
    expect(rows.length).toBe(3)
    expect(rows[0]?.textContent).toContain('0xC001000E')
    expect(rows[1]?.textContent).toContain('SSIS001')
    expect(rows[2]?.textContent).toContain('SSIS012')

    // Only a row with somewhere to go is a button and has the arrow.
    expect(rows.map(row => [row.tagName, !!row.querySelector('.ssis-problem-jump')])).toEqual([['BUTTON', true], ['BUTTON', true], ['DIV', false]])

    // Click first row triggers jump-to-node callback with full diagnostic.
    act(() => { (rows[0] as HTMLButtonElement).click() })
    expect(onJump).toHaveBeenCalledWith(sampleValidate[0])

    // Narrow toolbars replace the segments with lists. Both use the same counts, with room for both sources at their limits.
    for (const [label, options, widest] of [
      ['Problem Severity', ['All 3', 'Errors 1', 'Warnings 1', 'Info 1'], 'Warnings 4000'],
      ['Problem Source', ['All Sources', 'Linter 2', 'Validate 1'], 'Validate 2000']
    ] as const) {
      const list = el.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!
      expect([...list.options].map(option => option.textContent)).toEqual(options)
      expect([...el.querySelectorAll(`[role="radiogroup"][aria-label="${label}"] [role="radio"]`)].map(button => button.textContent)).toEqual(options)
      expect(list.style.width).toContain(`${widest.length}ch`)
    }

    // Filter by Linter source only -> hides validation error, keeps 2 linter rows.
    const linterTab = [...el.querySelectorAll('[role="radio"]')].find(t => t.textContent === 'Linter 2')
    expect(linterTab).toBeTruthy()
    act(() => { (linterTab as HTMLButtonElement).click() })
    expect(el.querySelectorAll('[role="listitem"]').length).toBe(2)

    // Filter by Warnings severity -> keeps SSIS001 only.
    const warningsTab = [...el.querySelectorAll('[role="radio"]')].find(t => t.textContent === 'Warnings 1')
    expect(warningsTab).toBeTruthy()
    act(() => { (warningsTab as HTMLButtonElement).click() })
    const filteredRows = [...el.querySelectorAll('[role="listitem"]')]
    expect(filteredRows.length).toBe(1)
    expect(filteredRows[0]?.textContent).toContain('SSIS001')

    // Re-lint & Validate buttons remain interactive.
    const relintBtn = [...el.querySelectorAll('button')].find(b => b.textContent?.includes('Re-lint'))
    act(() => { (relintBtn as HTMLButtonElement).click() })
    expect(onRefreshLint).toHaveBeenCalledTimes(1)
  })

  it('forgets a Validate that is still running when its results are cleared', async () => {
    let snapshot = { diagnosticsByPackage: {} } as SsisStudioSnapshot
    let answer = (_result: unknown): void => {}
    const controller = new SsisDiagnosticsAndDiffController({
      api: { ssisStudio: { validatePackage: () => new Promise(done => { answer = done }) } },
      isDisposed: () => false,
      getSnapshot: () => snapshot,
      patch: (update: Partial<SsisStudioSnapshot>) => { snapshot = { ...snapshot, ...update } }
    } as unknown as SsisServiceHost)
    const running = controller.validatePackage('p')
    expect(snapshot.diagnosticsByPackage.p?.validating).toBe(true)
    controller.clearValidationDiagnostics('p')
    expect(snapshot.diagnosticsByPackage.p).toMatchObject({ validating: false, validationStale: false, validationStatus: 'idle' })
    answer({ ok: true, value: { supported: true, packageId: 'p', diagnostics: sampleLinter, truncated: false, status: 'failure', mode: 'full', elapsedMs: 1, ranAt: 1 } })
    await running
    expect(snapshot.diagnosticsByPackage.p).toMatchObject({ validating: false, validationDiagnostics: [], validationStatus: 'idle' })
  })

  it('keeps both narrow Problems filters the same width when a count reaches 1,000', () => {
    const host = document.createElement('div')
    const root = createRoot(host)
    const render = (count: number) => act(() => { root.render(createElement(ProblemsPanel, {
      packageName: 'LargePkg',
      linterDiagnostics: [],
      validationDiagnostics: Array.from({ length: count }, (_, i) => ({ ...sampleValidate[0], severity: 'warning' as const, message: 'Warning ' + i })),
      linting: false,
      validating: false,
      onRefreshLint: () => {},
      onValidatePackage: () => {},
      canJumpToDiagnostic: () => false,
      onJumpToDiagnostic: () => {}
    })) })
    const lists = () => [...host.querySelectorAll<HTMLSelectElement>('select[aria-label^="Problem "]')]
    try {
      render(1)
      // Keep the rows filtered out while the toolbar counts every warning.
      act(() => { host.querySelector<HTMLButtonElement>('[role="radio"][data-value="error"]')!.click() })
      render(999)
      const widths = lists().map(list => list.style.width)
      expect(widths).toHaveLength(2)
      render(1000)
      expect(lists().map(list => list.style.width)).toEqual(widths)
      expect(lists()[0].textContent).toContain('Warnings 1000')
      expect(lists()[1].textContent).toContain('Validate 1000')
    } finally {
      act(() => { root.unmount() })
    }
  })

  it('disables Validate in Restricted Mode while keeping Re-lint active in ProblemsPanel', () => {
    const el = mountUi(createElement(ProblemsPanel, {
      packageName: 'RestrictedPkg',
      linterDiagnostics: sampleLinter,
      validationDiagnostics: [],
      linting: false,
      validating: false,
      validateDisabledReason: 'Restricted Mode: trust workspace first.',
      onRefreshLint: () => {},
      onValidatePackage: () => {},
      canJumpToDiagnostic: () => true,
      onJumpToDiagnostic: () => {}
    }))

    const relintBtn = [...el.querySelectorAll('button')].find(b => b.textContent?.includes('Re-lint')) as HTMLButtonElement
    const validateBtn = [...el.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Validate') as HTMLButtonElement
    expect(relintBtn.disabled).toBe(false)
    expect(validateBtn.disabled).toBe(true)
    expect(validateBtn.title).toContain('Restricted Mode')
  })
})

describe('Where a problem leads', () => {
  const task = (id: string, name: string, more: Partial<SsisExecutableDto> = {}) => ({ id, dtsId: `{${id}}`, refId: `Package\\${name}`, objectName: name, kind: 'ExecuteSql', hasDataFlow: false, executables: [], eventHandlers: [], ...more }) as unknown as SsisExecutableDto
  const handler = (eventName: string, executables: readonly SsisExecutableDto[]) => ({ id: eventName, refId: `Package.EventHandlers[${eventName}]`, dtsId: '', eventName, disabled: false, executables, precedenceConstraints: [] })
  const nested = task('deep', 'Deep flow', { hasDataFlow: true, refId: 'Package\\Deep' })
  const lead = problemTargets({
    model: {
      executables: [
        task('seq', 'Sequence', { executables: [task('sql', 'Prepare Staging')], eventHandlers: [handler('OnTaskFailed', [task('mail', 'Send Mail', { eventHandlers: [handler('OnError', [nested])] })])] }),
        task('flow', 'Load Orders', { hasDataFlow: true })
      ],
      eventHandlers: [handler('OnError', [task('log', 'Log Error')])]
    },
    packageName: 'LoadSales',
    packageRefId: 'Package',
    packageDtsId: '{PKG}',
    connections: [{ id: 'conn-1', dtsId: '{CONN}', name: 'WarehouseSql' }]
  })
  const at = (more: Partial<SsisDiagnosticItem>) => lead({ code: 'X', severity: 'warning', source: 'validate', message: '', ...more })

  it('finds the variable, the connection, the package and the tasks a problem is about', () => {
    expect(at({ surface: 'variables', nodeId: '{V1}', objectName: 'User::BatchDate' })).toEqual({ kind: 'variable', name: 'User::BatchDate' })
    expect(at({ surface: 'package', nodeId: '{PKG}', objectName: 'LoadSales' })).toEqual({ kind: 'package' })
    expect(at({ surface: 'connections', nodeId: '{CONN}', objectName: 'WarehouseSql' })).toEqual({ kind: 'connections' })
    expect(at({ surface: 'controlFlow', nodeId: '{sql}' })).toEqual({ kind: 'task', taskId: 'sql' })
    expect(at({ surface: 'eventHandlers', nodeId: '{log}' })).toEqual({ kind: 'handlerTask', taskId: 'log', ownerId: '__package__', eventName: 'OnError' })
    expect(at({ surface: 'controlFlow', nodeId: '{mail}' })).toEqual({ kind: 'handlerTask', taskId: 'mail', ownerId: 'seq', eventName: 'OnTaskFailed' })
    expect(at({ surface: 'dataFlow', nodeId: 'src', objectName: 'Orders', parentTaskId: '{flow}' })).toEqual({ kind: 'dataFlow', taskId: 'flow', componentId: 'src' })
    expect(at({ surface: 'dataFlow', nodeId: '{flow}', objectName: 'Load Orders' })).toEqual({ kind: 'dataFlow', taskId: 'flow' })
    expect(at({ surface: 'dataFlow', nodeId: 'src', parentTaskId: '{deep}' })).toEqual({ kind: 'dataFlow', taskId: 'deep', componentId: 'src' })
  })

  it('finds them without a surface too, as the Windows runtime sends its messages', () => {
    expect(at({ nodeId: '{CONN}', refId: 'Package.ConnectionManagers[WarehouseSql]' })).toEqual({ kind: 'connections' })
    expect(at({ objectName: 'WarehouseSql' })).toEqual({ kind: 'connections' })
    expect(at({ refId: 'Package.Variables[User::RowThreshold]' })).toEqual({ kind: 'variable', name: 'User::RowThreshold' })
    expect(at({ nodeId: '{PKG}', refId: 'Package' })).toEqual({ kind: 'package' })
    expect(at({ nodeId: '{flow}', refId: 'Package\\Load Orders', subComponent: 'Orders [2]' })).toEqual({ kind: 'task', taskId: 'flow' })
    expect(at({ refId: 'Package\\Load Orders\\Orders', nodeId: 'src' })).toEqual({ kind: 'dataFlow', taskId: 'flow', componentId: 'src' })
  })

  it('leads nowhere when the package no longer has the item', () => {
    expect(at({ surface: 'controlFlow', nodeId: '{gone}', objectName: 'Gone' })).toBeUndefined()
    expect(at({})).toBeUndefined()
  })
})
