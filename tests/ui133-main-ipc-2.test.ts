import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { ClientHttp2Session, ClientHttp2Stream } from 'node:http2'
import type { IpcMainInvokeEvent } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeSpawn, manualClock } from './fixtures/fake-process'
import { FrameKind, FrameParser, encodeFrame } from '../src/shared/ipc/wire/frames'
import { decodeControl, encodeControl } from '../src/shared/ipc/wire/msgpack'
import { PROTOCOL_VERSION, limits } from '../src/shared/ipc/wire/protocol'
import { ssisHostMethods } from '../src/shared/ssis-host/methods'
import { scriptLangMethods } from '../src/shared/ssis-lang-host/methods'
import { BackendSupervisor } from '../src/main/backend/supervisor'
import { SsisHostSupervisor } from '../src/main/ssis-host/supervisor'
import { Http2ProtocolTransport, StdioProtocolTransport, type ProtocolTransportCloseInfo } from '../src/main/ssis-host/transport'
import { ScriptLangSupervisor } from '../src/main/ssis-lang-host/supervisor'
import { registerSsisStudioIpc } from '../src/main/ssis-studio/ipc'
import { ScriptBuildRunner } from '../src/main/ssis-studio/script-build-runner'
import { SsisScriptEditorHost } from '../src/main/ssis-studio/script-lang-ipc'
import { SsisStudioSessionService } from '../src/main/ssis-studio/session'
import { SsisProjectVault } from '../src/main/ssis-project-vault'
import { SsisRecentStore } from '../src/main/ssis-recent'
import { SsisWorkspaceRegistry } from '../src/main/ssis-workspace-registry'
import { SsisWorkspaceTrustStore } from '../src/main/ssis-workspace-trust'
import { testCipher } from '../src/main/secret-cipher'

const tempDirs: string[] = []
const activeStops: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'varia-ui133-main-ipc-2-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

afterEach(async () => {
  while (activeStops.length > 0) {
    await Promise.resolve(activeStops.pop()!()).catch(() => {})
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

interface FakeSidecarChild {
  readonly child: ChildProcessWithoutNullStreams
  readonly releaseClose: () => void
  readonly emitExit: (code?: number) => void
}

function createFakeSidecar(options: {
  readonly methods: readonly string[]
  readonly holdClose?: boolean
  readonly onRequest?: (method: string, id: number, reply: (result: unknown) => void) => void
}): FakeSidecarChild {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams & {
    pid: number
    exitCode: number | null
    signalCode: NodeJS.Signals | null
    stdin: PassThrough
    stdout: PassThrough
    stderr: PassThrough
    kill: (signal?: NodeJS.Signals | number) => boolean
  }
  child.pid = Math.floor(20_000 + Math.random() * 40_000)
  child.exitCode = null
  child.signalCode = null
  child.stdin = stdin
  child.stdout = stdout
  child.stderr = stderr

  let closed = false
  const emitExit = (code = 0) => {
    if (closed) return
    closed = true
    child.exitCode = code
    stdout.end()
    stderr.end()
    child.emit('close', code, null)
  }

  let heldClose = Boolean(options.holdClose)
  const releaseClose = () => {
    heldClose = false
    emitExit(0)
  }

  child.kill = () => {
    if (!heldClose) emitExit(0)
    return true
  }

  stdin.on('end', () => {
    if (!heldClose) emitExit(0)
  })

  const parser = new FrameParser({ maxBody: limits.requestBody, direction: 'toBackend' })
  stdin.on('data', (chunk: Buffer) => {
    for (const frame of parser.push(chunk)) {
      if (frame.oversize) continue
      if (frame.kind === FrameKind.HELLO) {
        const hello = decodeControl(frame.body) as { generation: number }
        stdout.write(encodeFrame(FrameKind.HELLO, 0, 0, encodeControl({
          version: PROTOCOL_VERSION,
          generation: hello.generation,
          pid: child.pid,
          runtime: '.NET 11.0',
          platform: 'linux',
          arch: 'x64',
          maxFrameBytes: limits.requestBody,
          methods: options.methods
        })))
      } else if (frame.kind === FrameKind.PING) {
        stdout.write(encodeFrame(FrameKind.PONG, frame.id, 0, Buffer.alloc(0)))
      } else if (frame.kind === FrameKind.REQUEST) {
        const req = decodeControl(frame.body) as { method: string }
        const reply = (result: unknown) => {
          stdout.write(encodeFrame(FrameKind.RESPONSE, frame.id, 0, encodeControl({ result })))
        }
        if (options.onRequest) {
          options.onRequest(req.method, frame.id, reply)
        } else {
          reply({ ok: true })
        }
      }
    }
  })

  queueMicrotask(() => child.emit('spawn'))
  return { child, releaseClose, emitExit }
}

describe('UI-548 (#1776): Supervisor standby guards & late transport onClose listeners', () => {
  it('SsisHostSupervisor.restart() and reset() do not overwrite newly launched generation N+1 back to standby', async () => {
    const spawned: FakeSidecarChild[] = []
    const supervisor = new SsisHostSupervisor(
      { command: 'fake-ssis-host', args: [], cwd: process.cwd(), packaged: false },
      {
        platform: 'win32',
        spawn: (() => {
          const idx = spawned.length
          const proc = createFakeSidecar({
            methods: ssisHostMethods,
            holdClose: idx === 0 || idx === 1,
            onRequest: (method, _id, reply) => {
              if (method === 'ssisHost.probe') {
                reply({ supported: true, arch: 'x64', runtime: '.NET Framework 4.8', dpapiAvailable: true, staReady: true, bands: [{ band: '16.0', sqlVersion: '2022', installed: true }] })
              } else {
                reply({ ok: true })
              }
            }
          })
          spawned.push(proc)
          return proc.child
        }) as never
      }
    )
    activeStops.push(async () => {
      for (const p of spawned) p.releaseClose()
      await supervisor.stop()
    })

    // Launch generation 1 and wait until ready.
    await supervisor.probe('16.0')
    expect(supervisor.state).toMatchObject({ status: 'ready', generation: 1 })

    // Call restart() while generation 1 holds close; concurrently issue probe() launching generation 2.
    const restarting = supervisor.restart()
    const probe2 = supervisor.probe('16.0')
    await probe2
    expect(supervisor.state).toMatchObject({ status: 'ready', generation: 2 })

    // Finish retiring generation 1: state MUST remain generation 2 'ready', NOT 'standby'!
    spawned[0]!.releaseClose()
    await restarting
    expect(supervisor.state).toMatchObject({ status: 'ready', generation: 2 })

    // Repeat the same race with reset(): launching generation 3 must not be clobbered to 'standby'.
    const resetting = supervisor.reset()
    await supervisor.probe('16.0')
    expect(supervisor.state).toMatchObject({ status: 'ready', generation: 3 })
    spawned[1]!.releaseClose()
    await resetting
    expect(supervisor.state).toMatchObject({ status: 'ready', generation: 3 })
  })

  it('ScriptLangSupervisor.restart() and reset() do not overwrite newly launched generation N+1 back to standby', async () => {
    const spawned: FakeSidecarChild[] = []
    const supervisor = new ScriptLangSupervisor(
      { command: 'fake-script-lang', args: [], cwd: process.cwd(), packaged: false },
      {
        spawn: (() => {
          const idx = spawned.length
          const proc = createFakeSidecar({
            methods: scriptLangMethods,
            holdClose: idx === 0 || idx === 1,
            onRequest: (method, _id, reply) => {
              if (method === 'scriptLang.closeSession') reply({ sessionId: 's1', closed: true })
              else reply({ ok: true })
            }
          })
          spawned.push(proc)
          return proc.child
        }) as never
      }
    )
    activeStops.push(async () => {
      for (const p of spawned) p.releaseClose()
      await supervisor.stop()
    })

    await supervisor.request('scriptLang.closeSession', { sessionId: 's1' })
    expect(supervisor.state).toMatchObject({ status: 'ready', generation: 1 })

    const restarting = supervisor.restart()
    await supervisor.request('scriptLang.closeSession', { sessionId: 's1' })
    expect(supervisor.state).toMatchObject({ status: 'ready', generation: 2 })
    spawned[0]!.releaseClose()
    await restarting
    expect(supervisor.state).toMatchObject({ status: 'ready', generation: 2 })

    const resetting = supervisor.reset()
    await supervisor.request('scriptLang.closeSession', { sessionId: 's1' })
    expect(supervisor.state).toMatchObject({ status: 'ready', generation: 3 })
    spawned[1]!.releaseClose()
    await resetting
    expect(supervisor.state).toMatchObject({ status: 'ready', generation: 3 })
  })

  it('StdioProtocolTransport and Http2ProtocolTransport invoke late onClose listeners via microtask with cached closeInfo', async () => {
    // 1. StdioProtocolTransport closes before onClose() is subscribed.
    const fakeProc = createFakeSidecar({ methods: ssisHostMethods })
    const stdioTransport = new StdioProtocolTransport(
      { command: 'fake', args: [], cwd: process.cwd(), packaged: false },
      (() => fakeProc.child) as never
    )
    fakeProc.emitExit(42)
    await stdioTransport.closed

    const stdioLate = deferred<ProtocolTransportCloseInfo>()
    stdioTransport.onClose(info => stdioLate.resolve(info))
    const stdioInfo = await stdioLate.promise
    expect(stdioInfo).toMatchObject({ reason: 'exit', exitCode: 42 })

    // 2. Http2ProtocolTransport closes before onClose() is subscribed.
    const stream = Object.assign(new EventEmitter(), {
      destroyed: false,
      closed: false,
      writableLength: 0,
      writableEnded: false,
      rstCode: 8,
      write: () => true,
      end: () => {},
      destroy: () => {}
    }) as unknown as ClientHttp2Stream
    const session = Object.assign(new EventEmitter(), {
      destroyed: false,
      closed: false,
      close: () => {},
      destroy: () => {}
    }) as unknown as ClientHttp2Session

    const h2Transport = new Http2ProtocolTransport({ stream, session })
    stream.emit('close')
    await h2Transport.closed

    const h2Late = deferred<ProtocolTransportCloseInfo>()
    h2Transport.onClose(info => h2Late.resolve(info))
    expect(await h2Late.promise).toMatchObject({ reason: 'exit', detail: 'http2 rst 8', exitCode: 8 })

    // 3. Http2ProtocolTransport constructed with an ALREADY destroyed stream also notifies onClose immediately.
    const deadStream = Object.assign(new EventEmitter(), {
      destroyed: true,
      closed: true,
      writableLength: 0,
      writableEnded: true,
      rstCode: 0,
      write: () => true,
      end: () => {},
      destroy: () => {}
    }) as unknown as ClientHttp2Stream
    const deadTransport = new Http2ProtocolTransport({ stream: deadStream })
    const deadLate = deferred<ProtocolTransportCloseInfo>()
    deadTransport.onClose(info => deadLate.resolve(info))
    expect(await deadLate.promise).toMatchObject({ reason: 'exit', detail: 'http2 stream closed', exitCode: 0 })
  })
})

describe('UI-549 (#1777): ScriptBuildRunner.killAll(false), SsisScriptEditorHost.reset() build fencing, and standalone shared-script root', () => {
  it('ScriptBuildRunner.killAll(false) cancels pending Tier A & Tier B builds without spawning dotnet and stays reusable', async () => {
    const stageDir = await makeTempDir('varia-build-pending-')
    const projFile = join(stageDir, 'Script.csproj')
    const nugetFile = join(stageDir, 'NuGet.config')
    await writeFile(projFile, '<Project />', 'utf8')
    await writeFile(nugetFile, '<configuration />', 'utf8')

    const trustGateA = deferred<boolean>()
    const trustGateB = deferred<boolean>()
    let trustCalls = 0
    const resolveSpawn = vi.fn(() => ({ command: process.execPath, args: ['-e', 'process.exit(0)'] }))

    const runner = new ScriptBuildRunner({
      isWorkspaceTrusted: () => {
        trustCalls++
        if (trustCalls === 1) return trustGateA.promise
        if (trustCalls === 2) return trustGateB.promise
        return Promise.resolve(true)
      },
      resolveSpawn
    })

    const tierA = runner.runTierABuild({
      buildId: randomUUID(),
      projectId: 'proj-1',
      workspaceRoot: stageDir,
      stagingDir: stageDir,
      projectFilePath: projFile,
      nuGetConfigPath: nugetFile
    })
    const tierB = runner.runTierBBuild({
      buildId: randomUUID(),
      projectId: 'proj-1',
      workspaceRoot: stageDir,
      stagingDir: stageDir,
      workerProjectFilePath: projFile,
      nuGetConfigPath: nugetFile,
      buildShim: false,
      runtimeDeployment: 'frameworkDependent'
    })

    // killAll(false) (renderer reload) must cancel BOTH pending builds without setting disposed=true.
    await runner.killAll(false)
    trustGateA.resolve(true)
    trustGateB.resolve(true)

    expect(await tierA).toMatchObject({ ok: false, code: 'BUILD_CANCELLED', cancelled: true })
    expect(await tierB).toMatchObject({ ok: false, code: 'BUILD_CANCELLED', cancelled: true })
    expect(resolveSpawn).not.toHaveBeenCalled()

    // Runner stays reusable after killAll(false).
    const afterReload = await runner.runTierABuild({
      buildId: randomUUID(),
      projectId: 'proj-1',
      workspaceRoot: stageDir,
      stagingDir: stageDir,
      projectFilePath: projFile,
      nuGetConfigPath: nugetFile
    })
    expect(afterReload.ok).toBe(true)
    expect(resolveSpawn).toHaveBeenCalledTimes(2) // restore + build
  })

  it('SsisScriptEditorHost.reset() fences in-flight buildTierA and buildTierB and cancels buildRunner without finalizing', async () => {
    const root = await makeTempDir('varia-script-host-reset-')
    const scriptDir = join(root, 'Scripts', 'Task1')
    await mkdir(scriptDir, { recursive: true })
    await writeFile(join(scriptDir, 'ScriptMain.cs'), 'public class ScriptMain {}', 'utf8')
    await writeFile(join(scriptDir, 'varia.script.json'), JSON.stringify({
      version: 1,
      tier: 'tierA',
      vstaProjectName: 'ST_1234',
      targetServerVersion: 'SQLServer2022'
    }), 'utf8')

    const stageGateA = deferred<Record<string, unknown>>()
    const stageGateB = deferred<Record<string, unknown>>()
    const stageAEntered = deferred<void>()
    const stageBEntered = deferred<void>()
    const finalizeSpy = vi.fn()
    const runTierASpy = vi.fn()
    const runTierBSpy = vi.fn()
    const cancelRunnerSpy = vi.fn(async () => true)

    const projPath = join(root, 'Proj1.dtproj')
    await writeFile(projPath, '<Project />', 'utf8')
    const registry = new SsisWorkspaceRegistry()
    const projHandle = await registry.registerFromDialog('project', projPath)

    const host = new SsisScriptEditorHost({
      scriptLang: {
        state: { status: 'ready', generation: 1, pid: 1234, runtime: '.NET 11.0' },
        request: async (method: string) => {
          if (method === 'scriptLang.openSession') {
            return { sessionId: 'roslyn-1', files: [], diagnostics: [] }
          }
          return { sessionId: 'roslyn-1', closed: true }
        }
      } as never,
      registry,
      trust: { isTrusted: async () => true },
      backend: {
        request: async (method: string) => {
          if (method === 'ssisStudio.scripts.stageTierA') {
            stageAEntered.resolve()
            return stageGateA.promise
          }
          if (method === 'ssisStudio.scripts.stageTierB') {
            stageBEntered.resolve()
            return stageGateB.promise
          }
          if (method === 'ssisStudio.scripts.finalizeTierA' || method === 'ssisStudio.scripts.finalizeTierB') {
            finalizeSpy(method)
          }
          return {}
        }
      } as never,
      buildRunner: {
        runTierABuild: runTierASpy,
        runTierBBuild: runTierBSpy,
        cancel: cancelRunnerSpy
      } as never,
      bundledSdkDir: root
    })

    // Seed an active session cleanly via openScript.
    const opened = await host.openScript({
      projectId: projHandle.id,
      sourcePath: 'Scripts/Task1'
    })

    const buildIdA = randomUUID()
    const buildIdB = randomUUID()
    const buildA = host.buildTierA({ sessionId: opened.sessionId, buildId: buildIdA })
    const buildB = host.buildTierB({ sessionId: opened.sessionId, buildId: buildIdB })
    await Promise.all([stageAEntered.promise, stageBEntered.promise])

    // Even if cancelBuild was called first and reset() clears cancelledBuildIds, resetEpoch fences BOTH builds and cancels runner.
    await host.cancelBuild({ buildId: buildIdA })
    host.reset()

    expect(cancelRunnerSpy).toHaveBeenCalledWith(buildIdA)
    expect(cancelRunnerSpy).toHaveBeenCalledWith(buildIdB)

    stageGateA.resolve({ stagingDir: root, projectFilePath: join(root, 'a.csproj'), nuGetConfigPath: join(root, 'NuGet.config'), outputDir: root, vstaProjectName: 'ST_1234', missingReferences: [] })
    stageGateB.resolve({ stagingDir: root, workerProjectFilePath: join(root, 'b.csproj'), nuGetConfigPath: join(root, 'NuGet.config'), workerOutputDir: root, vstaProjectName: 'ST_1234', missingReferences: [], deliveryMode: 'sha256Cache', runtimeDeployment: 'frameworkDependent' })

    expect(await buildA).toMatchObject({ ok: false, code: 'BUILD_CANCELLED' })
    expect(await buildB).toMatchObject({ ok: false, code: 'BUILD_CANCELLED', tier: 'tierB' })
    expect(runTierASpy).not.toHaveBeenCalled()
    expect(runTierBSpy).not.toHaveBeenCalled()
    expect(finalizeSpy).not.toHaveBeenCalled()
  })

  it('varia:ssis-studio-scripts-index-shared uses session.getWorkspaceRoot(solutionId) for non-active standalone workspaces', async () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, arg: unknown) => Promise<unknown>>()
    const invoked: Array<{ method: string; params: Record<string, unknown> }> = []
    const standaloneSolId = randomUUID()
    const getWorkspaceRoot = vi.fn((solutionId?: string) => (
      solutionId === standaloneSolId ? '/workspaces/standalone-two' : '/workspaces/active-one'
    ))
    const getActiveWorkspaceRoot = vi.fn(() => '/workspaces/active-one')

    registerSsisStudioIpc({
      ipcMain: {
        handle: (channel, handler) => { handlers.set(channel, handler) }
      },
      trusted: () => true,
      getWindow: () => null,
      session: {
        getSolutionSnapshot: async (solutionId?: string) => ({
          kind: 'standalone' as const,
          solutionId: solutionId ?? standaloneSolId,
          name: 'StandaloneTwo.dtsx',
          displayLocation: '/workspaces/standalone-two',
          projects: [],
          openSolutions: [],
          recent: [],
          vaultStorageAvailable: true
        }),
        getWorkspaceRoot,
        getActiveWorkspaceRoot,
        invokeBackend: async (method: string, params: Record<string, unknown>) => {
          invoked.push({ method, params })
          return { sharedScripts: [], totalUsages: 0, truncated: false }
        }
      } as never
    })

    const handler = handlers.get('varia:ssis-studio-scripts-index-shared')!
    const res = await handler({} as IpcMainInvokeEvent, { solutionId: standaloneSolId }) as { ok: boolean }
    expect(res.ok).toBe(true)
    expect(getWorkspaceRoot).toHaveBeenCalledWith(standaloneSolId)
    expect(getActiveWorkspaceRoot).not.toHaveBeenCalled()
    expect(invoked).toEqual([{
      method: 'ssisStudio.scripts.indexShared',
      params: { rootPath: '/workspaces/standalone-two', projects: [] }
    }])
  })
})

describe('UI-550 (#1778): Per-project mutation epochs prevent loadProject and refreshProjectSummary from resurrecting unloaded or relocked projects', () => {
  async function createSessionFixture() {
    const dir = await makeTempDir('varia-proj-epoch-')
    const slnPath = join(dir, 'Demo.sln')
    const projPath = join(dir, 'ProjA', 'ProjA.dtproj')
    const pkgPath = join(dir, 'ProjA', 'Pkg1.dtsx')
    await mkdir(join(dir, 'ProjA'), { recursive: true })
    await writeFile(slnPath, '', 'utf8')
    await writeFile(projPath, '<Project />', 'utf8')
    await writeFile(pkgPath, '<DTS:Executable />', 'utf8')

    const registry = new SsisWorkspaceRegistry()
    const trust = new SsisWorkspaceTrustStore(join(dir, 'trust.json'))
    const vault = new SsisProjectVault(join(dir, 'vault.json'), testCipher())
    const recent = new SsisRecentStore(join(dir, 'recent.json'))
    return { dir, slnPath, projPath, pkgPath, registry, trust, vault, recent }
  }

  it('loadProject() racing unloadProject() or clearVault() does not resurrect unloaded or relocked encrypted project', async () => {
    const fix = await createSessionFixture()
    const loadGate = deferred<Record<string, unknown>>()
    const loadStarted = deferred<void>()
    let loadCalls = 0

    const loadedPayload = {
      name: 'ProjA',
      projectKey: 'proj-a',
      locked: false,
      deploymentModel: 'project',
      targetServerVersion: 'SQLServer2022',
      protectionLevel: 'EncryptSensitiveWithPassword',
      requiresPassword: true,
      hasProjectParams: false,
      projectParamCount: 0,
      sensitiveParamCount: 0,
      packages: [{ name: 'Pkg1.dtsx', relativePath: 'Pkg1.dtsx', entryPoint: true, protectionLevel: 'EncryptSensitiveWithPassword', executableCount: 1, hasLayoutSidecar: false }],
      connectionManagers: [],
      externalScripts: [],
      variaLayouts: []
    }

    const session = new SsisStudioSessionService({
      backend: {
        request: async (method: string) => {
          if (method === 'ssisStudio.openSolution') {
            return {
              solutionSessionId: 'sol-sess-1',
              name: 'Demo',
              format: 'sln',
              projects: [{
                projectKey: 'proj-a',
                name: 'ProjA',
                relativePath: 'ProjA/ProjA.dtproj',
                state: 'unloaded',
                locked: false,
                requiresPassword: true,
                deploymentModel: 'project',
                targetServerVersion: 'SQLServer2022',
                protectionLevel: 'EncryptSensitiveWithPassword',
                hasProjectParams: false,
                projectParamCount: 0,
                sensitiveParamCount: 0,
                packages: [],
                connectionManagers: [],
                externalScripts: [],
                variaLayouts: []
              }]
            }
          }
          if (method === 'ssisStudio.loadProject') {
            loadCalls++
            if (loadCalls === 1) {
              loadStarted.resolve()
              return loadGate.promise
            }
            return { ...loadedPayload, locked: true, packages: [] }
          }
          if (method === 'ssisStudio.unlockProject') {
            return loadedPayload
          }
          return { ok: true }
        }
      } as never,
      registry: fix.registry,
      trust: fix.trust,
      vault: fix.vault,
      recent: fix.recent,
      authorizeExternalProject: async () => false
    })
    activeStops.push(() => session.dispose())

    const opened = await session.openFromDialogPath(fix.slnPath)
    const projId = opened.projects[0]!.id

    // 1. Race loadProject() against unloadProject().
    const loading = session.loadProject(projId)
    await loadStarted.promise

    const afterUnload = await session.unloadProject(projId)
    expect(afterUnload.projects[0]!.state).toBe('unloaded')

    // Stale loadProject() resolves after unloadProject() -> project MUST remain 'unloaded' with 0 packages!
    loadGate.resolve(loadedPayload)
    const afterStaleLoad = await loading
    expect(afterStaleLoad.projects[0]!.state).toBe('unloaded')
    expect(afterStaleLoad.projects[0]!.packages).toEqual([])
  })

  it('refreshProjectSummary() racing unloadProject() or clearVault() does not resurrect unloaded or relocked project', async () => {
    const fix = await createSessionFixture()
    const refreshGate1 = deferred<Record<string, unknown>>()
    const refreshEntered1 = deferred<void>()
    const refreshGate2 = deferred<Record<string, unknown>>()
    const refreshEntered2 = deferred<void>()
    let refreshCall = 0
    let interceptRefresh = false

    const lockedPayload = {
      name: 'ProjA',
      projectKey: 'proj-a',
      locked: true,
      deploymentModel: 'project',
      targetServerVersion: 'SQLServer2022',
      protectionLevel: 'EncryptSensitiveWithPassword',
      requiresPassword: true,
      hasProjectParams: false,
      projectParamCount: 0,
      sensitiveParamCount: 0,
      packages: [],
      connectionManagers: [],
      externalScripts: [],
      variaLayouts: []
    }
    const loadedPayload = {
      ...lockedPayload,
      locked: false,
      packages: [{ name: 'Pkg1.dtsx', relativePath: 'Pkg1.dtsx', entryPoint: true, protectionLevel: 'EncryptSensitiveWithPassword', executableCount: 1, hasLayoutSidecar: false }]
    }

    const session = new SsisStudioSessionService({
      backend: {
        request: async (method: string) => {
          if (method === 'ssisStudio.openSolution') {
            return {
              solutionSessionId: 'sol-sess-2',
              name: 'Demo',
              format: 'sln',
              projects: [{
                ...lockedPayload,
                relativePath: 'ProjA/ProjA.dtproj',
                state: 'loaded'
              }]
            }
          }
          if (method === 'ssisStudio.unlockProject') return loadedPayload
          if (method === 'ssisStudio.openProject') {
            if (!interceptRefresh) return lockedPayload
            refreshCall++
            if (refreshCall === 1) {
              refreshEntered1.resolve()
              return refreshGate1.promise
            }
            refreshEntered2.resolve()
            return refreshGate2.promise
          }
          return { ok: true }
        }
      } as never,
      registry: fix.registry,
      trust: fix.trust,
      vault: fix.vault,
      recent: fix.recent,
      authorizeExternalProject: async () => false
    })
    activeStops.push(() => session.dispose())

    const opened = await session.openFromDialogPath(fix.slnPath)
    const projId = opened.projects[0]!.id

    // Unlock and save password to vault so vaultUnlocked === true.
    const unlocked = await session.unlockProject({ projectId: projId, password: 'pw', rememberInVault: true, tryOtherLocked: false })
    expect(unlocked.workspace.projects[0]!.state).toBe('loaded')
    expect(unlocked.workspace.projects[0]!.vaultUnlocked).toBe(true)

    interceptRefresh = true

    // 1. Start refreshProjectSummary(), then clearVault() (relocks project) while refresh is in flight.
    const refresh1 = session.refreshProjectSummary(projId)
    await refreshEntered1.promise
    const afterClear = await session.clearVault()
    expect(afterClear.projects[0]!.state).toBe('locked')
    expect(afterClear.projects[0]!.vaultUnlocked).toBe(false)

    refreshGate1.resolve(loadedPayload)
    await refresh1
    const snapAfterRelock = await session.getWorkspace()
    expect(snapAfterRelock.projects[0]!.state).toBe('locked')
    expect(snapAfterRelock.projects[0]!.vaultUnlocked).toBe(false)
    expect(snapAfterRelock.projects[0]!.packages).toEqual([])

    // 2. Re-unlock, start refreshProjectSummary(), then unloadProject() while refresh is in flight.
    await session.unlockProject({ projectId: projId, password: 'pw', rememberInVault: false, tryOtherLocked: false })
    const refresh2 = session.refreshProjectSummary(projId)
    await refreshEntered2.promise
    await session.unloadProject(projId)
    refreshGate2.resolve(loadedPayload)
    await refresh2

    const snapAfterUnload = await session.getWorkspace()
    expect(snapAfterUnload.projects[0]!.state).toBe('unloaded')
    expect(snapAfterUnload.projects[0]!.packages).toEqual([])
  })

  it('superseded unlockSingleProject() awaiting trust.isTrusted never scrubs a newer unlock session password', async () => {
    const fix = await createSessionFixture()
    const trustGate1 = deferred<boolean>()
    const trustEntered1 = deferred<void>()
    let holdNextTrust = false

    const realIsTrusted = fix.trust.isTrusted.bind(fix.trust)
    const controlledTrust = {
      isTrusted: (folder: string) => {
        if (holdNextTrust) {
          holdNextTrust = false
          trustEntered1.resolve()
          return trustGate1.promise
        }
        return realIsTrusted(folder)
      },
      trust: fix.trust.trust.bind(fix.trust),
      revoke: fix.trust.revoke.bind(fix.trust)
    } as unknown as SsisWorkspaceTrustStore

    const lockedPayload = {
      name: 'ProjA',
      projectKey: 'proj-a',
      locked: true,
      deploymentModel: 'project',
      targetServerVersion: 'SQLServer2022',
      protectionLevel: 'EncryptSensitiveWithPassword',
      requiresPassword: true,
      hasProjectParams: false,
      projectParamCount: 0,
      sensitiveParamCount: 0,
      packages: [],
      connectionManagers: [],
      externalScripts: [],
      variaLayouts: []
    }
    const loadedPayload = {
      ...lockedPayload,
      locked: false,
      packages: [{ name: 'Pkg1.dtsx', relativePath: 'Pkg1.dtsx', entryPoint: true, protectionLevel: 'EncryptSensitiveWithPassword', executableCount: 1, hasLayoutSidecar: false }]
    }

    const session = new SsisStudioSessionService({
      backend: {
        request: async (method: string) => {
          if (method === 'ssisStudio.openSolution') {
            return {
              solutionSessionId: 'sol-sess-3',
              name: 'Demo',
              format: 'sln',
              projects: [{ ...lockedPayload, relativePath: 'ProjA/ProjA.dtproj', state: 'loaded' }]
            }
          }
          if (method === 'ssisStudio.openProject') return lockedPayload
          if (method === 'ssisStudio.unlockProject') return loadedPayload
          return { ok: true }
        }
      } as never,
      registry: fix.registry,
      trust: controlledTrust,
      vault: fix.vault,
      recent: fix.recent,
      authorizeExternalProject: async () => false
    })
    activeStops.push(() => session.dispose())

    const opened = await session.openFromDialogPath(fix.slnPath)
    const projId = opened.projects[0]!.id

    // Start unlock #1 (epoch N) and suspend it inside trust.isTrusted().
    holdNextTrust = true
    const staleUnlock = session.unlockProject({ projectId: projId, password: 'old-password', rememberInVault: false, tryOtherLocked: false })
    await trustEntered1.promise

    // Supersede with unlock #2 (epoch N+1), which commits and records 'new-password' in session vault.
    const freshUnlock = await session.unlockProject({ projectId: projId, password: 'new-password', rememberInVault: false, tryOtherLocked: false })
    expect(freshUnlock.unlockedProjectIds).toEqual([projId])
    expect(session.getUnlockedProjectPassword(projId)).toBe('new-password')

    // Resume stale unlock #1: it must abort cleanly WITHOUT scrubbing unlock #2's session password!
    trustGate1.resolve(true)
    const staleRes = await staleUnlock
    expect(staleRes.unlockedProjectIds).toEqual([])
    expect(session.getUnlockedProjectPassword(projId)).toBe('new-password')
  })
})

describe('UI-564 (#1792): BackendSupervisor.stopNow() suppresses restarting/failed state emissions on exit during shutdown', () => {
  it('never emits restarting or failed when backend exits while stopNow() awaits bigquery.endIdleSessions', async () => {
    const { clock } = manualClock()
    const processes = fakeSpawn(backend => {
      backend.held.add('bigquery.endIdleSessions')
    })

    const supervisor = new BackendSupervisor(
      { command: 'fake-backend', args: [], cwd: process.cwd(), packaged: false },
      { clock, spawn: processes.spawn }
    )
    activeStops.push(() => supervisor.stop())

    await supervisor.request('system.health', {})
    await supervisor.request('connections.connect', { provider: 'bigquery', server: 'proj', projectId: 'proj' } as never)
    expect(supervisor.state.status).toBe('ready')

    const statusesAfterStop: string[] = []
    supervisor.onState(state => statusesAfterStop.push(state.status))

    const backend = processes.last()
    const stopping = supervisor.stop()
    await expect.poll(() => backend.requests.some(r => r.method === 'bigquery.endIdleSessions')).toBe(true)

    // Backend dies unexpectedly while stopNow() is awaiting bigquery.endIdleSessions.
    backend.exit(1)
    await stopping

    expect(statusesAfterStop).toEqual(['stopped'])
    expect(statusesAfterStop).not.toContain('restarting')
    expect(statusesAfterStop).not.toContain('failed')
    expect(supervisor.state.status).toBe('stopped')
  })
})
