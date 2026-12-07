import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn as nodeSpawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { variaNetTargetFramework } from '../src/shared/backend-tfm'
import { SSIS_TARGET_AUTO_ID, SSIS_TARGET_LOCAL_CP_ID, SSIS_TARGET_LOCAL_WINDOWS_ID } from '../src/shared/ssis-studio/portability'
import { runWillQuitShutdown, SsisHostSupervisor } from '../src/main/ssis-host'
import { ssisRunnerSpawnSpec, type SsisRunnerSpawnSpec } from '../src/main/ssis-runner'
import {
  LocalCrossPlatformExecutionProvider,
  LocalWindowsExecutionProvider,
  SsisExecutionRouter,
  createRoutedSsisHostTransport
} from '../src/main/ssis-studio'
import { classifyVitestIsolation, classifyVitestOsScope } from '../scripts/vitest-scope.mjs'

const mockHostScript = resolve('tests/fixtures/ssis-host-mock.mjs')

function mockRunnerSpec(mode = 'ok', arg?: string): SsisRunnerSpawnSpec {
  return {
    command: process.execPath,
    args: ['--disable-warning=ExperimentalWarning', mockHostScript, mode, ...(arg === undefined ? [] : [arg])],
    cwd: process.cwd(),
    packaged: false
  }
}

const providers: LocalCrossPlatformExecutionProvider[] = []
const winHosts: SsisHostSupervisor[] = []

function trackProvider(provider: LocalCrossPlatformExecutionProvider): LocalCrossPlatformExecutionProvider {
  providers.push(provider)
  return provider
}

afterEach(async () => {
  await Promise.all([
    ...providers.splice(0).map(p => p.stop()),
    ...winHosts.splice(0).map(h => h.stop())
  ])
})

describe('ssisRunnerSpawnSpec (src/main/ssis-runner/spawn-spec.ts)', () => {
  it('resolves co-located packaged apphosts in resources/backend/ across Windows, Linux, and macOS', () => {
    const resourcesPath = join('opt', 'varia', 'resources')
    for (const [platform, exe] of [
      ['win32', 'Varia.Ssis.Runner.exe'],
      ['linux', 'Varia.Ssis.Runner'],
      ['darwin', 'Varia.Ssis.Runner']
    ] as const) {
      const spec = ssisRunnerSpawnSpec({ packaged: true, root: 'app', resourcesPath, platform, smokeTest: false })
      expect(spec.packaged).toBe(true)
      expect(spec.command).toBe(join(resourcesPath, 'backend', exe))
      expect(spec.args).toEqual(['--rpc'])
      expect(spec.requires).toBe(join(resourcesPath, 'backend', exe))
    }
  })

  it('resolves dev Debug/Release DLLs, falls back to staged artifacts/release-backend, and scrubs secret env vars', () => {
    const root = resolve('repo-root')
    const debugSpec = ssisRunnerSpawnSpec({
      packaged: false,
      root,
      resourcesPath: 'res',
      platform: 'linux',
      smokeTest: false,
      env: {
        PATH: '/usr/bin',
        VARIA_TEST_SQL_PASSWORD: 'secret-sql-password',
        AZURE_CLIENT_SECRET: 'secret-azure',
        GOOGLE_APPLICATION_CREDENTIALS: '/tmp/key.json',
        SAFE_FLAG: '1'
      }
    })
    const expectedDebugDll = join(root, 'backend/Varia.Ssis.Runner/bin/Debug', `${variaNetTargetFramework}/Varia.Ssis.Runner.dll`)
    expect(debugSpec.command).toBe('dotnet')
    expect(debugSpec.args).toEqual([expectedDebugDll, '--rpc'])
    expect(debugSpec.requires).toBe(expectedDebugDll)
    expect(debugSpec.env?.PATH).toBe('/usr/bin')
    expect(debugSpec.env?.SAFE_FLAG).toBeUndefined()
    expect(debugSpec.env?.VARIA_TEST_SQL_PASSWORD).toBeUndefined()
    expect(debugSpec.env?.AZURE_CLIENT_SECRET).toBeUndefined()
    expect(debugSpec.env?.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined()

    // Fallback to pre-staged artifacts/release-backend apphost when bin DLL is absent.
    const stagedExe = join(root, 'artifacts/release-backend', 'Varia.Ssis.Runner.exe')
    const stagedSpec = ssisRunnerSpawnSpec({
      packaged: false,
      root,
      resourcesPath: 'res',
      platform: 'win32',
      smokeTest: true,
      exists: p => p === stagedExe
    })
    expect(stagedSpec.command).toBe(stagedExe)
    expect(stagedSpec.args).toEqual(['--rpc'])
    expect(stagedSpec.requires).toBe(stagedExe)

    // L1: Default `exists = existsSync` allows dev callers (e.g. src/main/index.ts) to reach the staged apphost fallback.
    const tmpRoot = mkdtempSync(join(tmpdir(), 'varia-runner-spec-'))
    try {
      const stagedDir = join(tmpRoot, 'artifacts', 'release-backend')
      mkdirSync(stagedDir, { recursive: true })
      const exeName = process.platform === 'win32' ? 'Varia.Ssis.Runner.exe' : 'Varia.Ssis.Runner'
      const stagedBin = join(stagedDir, exeName)
      writeFileSync(stagedBin, '')
      const defaultFallback = ssisRunnerSpawnSpec({
        packaged: false,
        root: tmpRoot,
        resourcesPath: tmpRoot,
        platform: process.platform,
        smokeTest: false
      })
      expect(defaultFallback.command).toBe(stagedBin)
      expect(defaultFallback.args).toEqual(['--rpc'])
      expect(defaultFallback.requires).toBe(stagedBin)
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }

    // Mock smoke hook requires absolute VARIA_TEST_NODE.
    expect(() => ssisRunnerSpawnSpec({
      packaged: false,
      root,
      resourcesPath: 'res',
      platform: 'linux',
      smokeTest: true,
      env: { VARIA_TEST_SSIS_RUNNER: 'ok', VARIA_TEST_NODE: 'node' }
    })).toThrow(/VARIA_TEST_NODE/)
  })
})

describe('LocalCrossPlatformExecutionProvider (Node mock sidecar)', () => {
  it('enforces 0 MB Standby across Windows, macOS, and Linux until an explicit execution/validation call', async () => {
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      let spawns = 0
      const provider = trackProvider(new LocalCrossPlatformExecutionProvider(mockRunnerSpec('ok'), {
        platform,
        arch: platform === 'darwin' ? 'arm64' : 'x64',
        spawn: ((...args: Parameters<typeof nodeSpawn>) => {
          spawns++
          return nodeSpawn(...args)
        }) as typeof nodeSpawn
      }))
      expect(provider.supported).toBe(true)
      expect(provider.state).toEqual({ status: 'standby' })

      const caps = await provider.getCapabilities()
      expect(caps.targetId).toBe(SSIS_TARGET_LOCAL_CP_ID)
      expect(caps.kind).toBe('localCrossPlatform')
      expect(caps.os).toBe(platform)
      expect(caps.supportsWindowsAuth).toBe(platform === 'win32')
      expect(caps.supportsUnixOdbc).toBe(platform !== 'win32')
      expect(caps.installedProviders).toContain('Microsoft.Data.SqlClient')
      expect(spawns).toBe(0)

      // Stopping while in Standby never spawns a process.
      await provider.stop()
      expect(spawns).toBe(0)
      expect(provider.state).toEqual({ status: 'stopped' })
    }
  })

  it('executes, validates, controls live Data Viewers, stops runs, and tests connections on Linux/macOS without band-switch restarts', async () => {
    const provider = trackProvider(new LocalCrossPlatformExecutionProvider(mockRunnerSpec('exec-with-perf'), {
      platform: 'linux',
      arch: 'x64'
    }))

    const sampleXml = `<?xml version="1.0"?>
<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="CpDemo">
  <DTS:Executables>
    <DTS:Executable DTS:CreationName="Microsoft.ExpressionTask" DTS:ExecutableType="Microsoft.ExpressionTask" DTS:ObjectName="Step1" DTS:DTSID="{AAA11111-1111-1111-1111-111111111111}" />
  </DTS:Executables>
</DTS:Executable>`
    const xmlB64 = Buffer.from(sampleXml, 'utf8').toString('base64')

    // Run on band 16.0 -> spawns generation 1.
    const runRes = await provider.runExecution({
      trusted: true,
      runId: 'cp-run-1',
      scope: 'package',
      packageXmlBase64: xmlB64,
      targetBand: '16.0'
    }, { targetBand: '16.0' })
    expect(runRes.ok).toBe(true)
    expect(runRes.status).toBe('succeeded')
    expect(runRes.spans?.length).toBeGreaterThan(0)
    expect(provider.supervisor.currentGeneration).toBe(1)

    // Validate on band 17.0 -> cross-platform runner stays on generation 1 without unnecessary respawn!
    const valRes = await provider.validatePackage({
      trusted: true,
      kind: 'package',
      packageXmlBase64: xmlB64,
      targetBand: '17.0'
    }, { targetBand: '17.0' })
    expect(valRes.ok).toBe(true)
    expect(valRes.status).toBe('succeeded')
    expect(provider.supervisor.currentGeneration).toBe(1)

    // Data Viewer control, stop, and connection test all dispatch cleanly.
    const viewerCtrl = await provider.controlDataViewer({ runId: 'cp-run-1', viewerId: 'dv-1', action: 'pause' })
    expect(viewerCtrl.viewerId).toBe('dv-1')
    expect(viewerCtrl.action).toBe('pause')

    const stopRes = await provider.stopExecution({ runId: 'cp-run-1' })
    expect(stopRes.runId).toBe('cp-run-1')

    const connRes = await provider.testConnection({
      creationName: 'OLEDB',
      connectionString: 'Provider=MSOLEDBSQL;Data Source=localhost;Initial Catalog=master;'
    })
    expect(connRes.ok).toBe(true)
  })
})

describe('SsisExecutionRouter target selection & will-quit shutdown guard', () => {
  it('auto-selects Local (.NET) on Linux/macOS and allows explicit Local (.NET) routing on Windows', async () => {
    // Non-Windows: LocalWindows is unsupported, so Auto resolves directly to LocalCrossPlatformExecutionProvider!
    const linuxWinHost = new SsisHostSupervisor(undefined, { platform: 'linux' })
    winHosts.push(linuxWinHost)
    const linuxCp = trackProvider(new LocalCrossPlatformExecutionProvider(mockRunnerSpec('exec-with-perf'), { platform: 'linux', arch: 'x64' }))
    const linuxRouter = new SsisExecutionRouter()
    linuxRouter.register(new LocalWindowsExecutionProvider(linuxWinHost, { platform: 'linux' }))
    linuxRouter.register(linuxCp)

    expect(linuxRouter.selectedTargetId).toBe(SSIS_TARGET_AUTO_ID)
    expect(linuxRouter.resolveExecutableProvider()?.targetId).toBe(SSIS_TARGET_LOCAL_CP_ID)

    const routed = createRoutedSsisHostTransport(linuxRouter)
    expect(routed.supported).toBe(true)
    const probe = await routed.probe('16.0')
    expect(probe.supported).toBe(true)

    // Windows: Auto prefers LocalWindows, while selecting local-cp routes explicitly to LocalCrossPlatformExecutionProvider.
    const winHost = new SsisHostSupervisor(mockRunnerSpec('ok'), { platform: 'win32' })
    winHosts.push(winHost)
    const winCp = trackProvider(new LocalCrossPlatformExecutionProvider(mockRunnerSpec('ok'), { platform: 'win32', arch: 'x64' }))
    const winRouter = new SsisExecutionRouter()
    winRouter.register(new LocalWindowsExecutionProvider(winHost, { platform: 'win32' }))
    winRouter.register(winCp)

    expect(winRouter.resolveExecutableProvider()?.targetId).toBe(SSIS_TARGET_LOCAL_WINDOWS_ID)
    const snapshot = await winRouter.selectTarget(SSIS_TARGET_LOCAL_CP_ID)
    expect(snapshot.selectedTargetId).toBe(SSIS_TARGET_LOCAL_CP_ID)
    expect(snapshot.resolvedTargetId).toBe(SSIS_TARGET_LOCAL_CP_ID)
    expect(snapshot.targets.find(t => t.targetId === SSIS_TARGET_LOCAL_CP_ID)?.available).toBe(true)
  })

  it('stops Varia.Ssis.Runner unconditionally during will-quit before Varia.Updater.exe swap', async () => {
    const order: string[] = []
    let releaseRunner!: () => void
    const runnerStopped = new Promise<void>(resolveStop => { releaseRunner = resolveStop })

    const shutdown = runWillQuitShutdown({
      stopSsisRunner: async () => {
        order.push('runner:start')
        await runnerStopped
        order.push('runner:done')
      },
      preventDefault: () => order.push('preventDefault'),
      releaseSingleInstanceLock: () => order.push('releaseLock'),
      flushWindowTracker: async () => { order.push('flushWindow') },
      markStopped: () => order.push('markStopped'),
      installArmedUpdate: async () => { order.push('installArmedUpdate') },
      exit: code => order.push(`exit:${code}`)
    })

    expect(shutdown).toBeDefined()
    await vi.waitFor(() => expect(order).toContain('runner:start'))
    expect(order).not.toContain('installArmedUpdate')

    releaseRunner()
    await shutdown
    expect(order.indexOf('runner:done')).toBeLessThan(order.indexOf('installArmedUpdate'))
    expect(order.at(-1)).toBe('exit:0')

    // A failing stopSsisRunner still completes shutdown cleanly without blocking updater swap.
    const faultOrder: string[] = []
    await runWillQuitShutdown({
      stopSsisRunner: async () => { throw new Error('runner stop fault') },
      preventDefault: () => {},
      releaseSingleInstanceLock: () => {},
      flushWindowTracker: async () => {},
      markStopped: () => faultOrder.push('markStopped'),
      installArmedUpdate: async () => { faultOrder.push('installArmedUpdate') },
      exit: code => faultOrder.push(`exit:${code}`)
    })
    expect(faultOrder).toEqual(['markStopped', 'installArmedUpdate', 'exit:0'])
  })

  it('classifies ssis-cp-runner.test.ts as isolated and OS-sensitive in vitest-scope.mjs', () => {
    expect(classifyVitestIsolation().isolated).toContain('tests/ssis-cp-runner.test.ts')
    expect(classifyVitestOsScope().osSensitive).toContain('tests/ssis-cp-runner.test.ts')
  })
})
