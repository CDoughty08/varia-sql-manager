import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { access, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IpcMainInvokeEvent } from 'electron'
import type { SsisExecutionEvent } from '../src/shared/ssis-studio/execution.ts'
import type { SsisExecutionTargetCapabilities } from '../src/shared/ssis-studio/portability.ts'
import type { SsisRemoteWinFormsEvent } from '../src/shared/ssis-studio/remote-winforms.ts'
import { ssisOpenInSqlWorkbenchSchema } from '../src/shared/ssis-studio/connection-schemas.ts'
import { isSafeSshFilePath, remoteTargetIdForHost } from '../src/shared/ssis-studio/remote-hosts.ts'
import { hybridTargetIdForRemote } from '../src/shared/ssis-studio/portability.ts'
import { SsisHostExecutionClient } from '../src/main/ssis-host/execution-client'
import { SsisHostExtensionsClient } from '../src/main/ssis-host/extensions-client'
import { SsisHostMetadataClient } from '../src/main/ssis-host/metadata-client'
import { scrubSsisHostEnv, ssisHostSpawnSpec } from '../src/main/ssis-host/spawn-spec'
import { SsisProjectVault } from '../src/main/ssis-project-vault'
import {
  SsisPathViolationError,
  SsisWorkspaceRegistry,
  canonicalizeWorkspaceRoot,
  isUnsafeLinkTarget,
  resolveContainedChild,
  verifyNoUnsafeSymlinksBeforeRealpath
} from '../src/main/ssis-workspace-registry'
import { SsisConnectionsService } from '../src/main/ssis-studio/connections'
import { refreshSsisMetadata } from '../src/main/ssis-studio/dataflow'
import { SsisDeployCoordinator } from '../src/main/ssis-studio/deploy-handlers'
import { SsisDiffService } from '../src/main/ssis-studio/diff'
import { SsisDataViewerBufferStore, SsisExecutionService } from '../src/main/ssis-studio/execution'
import {
  SsisExecutionRouter,
  createRoutedSsisHostTransport,
  type ISsisExecutionProvider
} from '../src/main/ssis-studio/execution-router'
import { GitDiffRunner, isUncOrNtDevicePath, validateWorkspaceGitEntry } from '../src/main/ssis-studio/git-diff-runner'
import { HybridExecutionCoordinator, type HybridLocalProviderLike } from '../src/main/ssis-studio/hybrid-coordinator'
import { BackendError } from '../src/main/backend/errors'
import { unwrap } from '../src/renderer/src/ssis-studio/services/types'
import type { ApiResult, ErrorDetails } from '../src/shared/contracts'
import { registerSsisStudioIpc } from '../src/main/ssis-studio/ipc'
import { savePackageXml } from '../src/main/ssis-studio/package-xml-save'
import { SsisPortabilityService, SsisPortabilityUntrustedError } from '../src/main/ssis-studio/portability'
import { materializeProjectStream } from '../src/main/ssis-studio/project-stream'
import { LocalWindowsRemoteHostManager, RemoteHostRegistry } from '../src/main/ssis-studio/remote-hosts'
import { registerSsisStudioRemoteHostsIpc } from '../src/main/ssis-studio/remote-hosts-ipc'
import { RemoteWinFormsClient } from '../src/main/ssis-studio/remote-winforms-client'
import { ScriptBuildRunner } from '../src/main/ssis-studio/script-build-runner'
import { SsisScriptEditorHost, registerSsisScriptLangIpc } from '../src/main/ssis-studio/script-lang-ipc'
import { SsisStudioSessionService } from '../src/main/ssis-studio/session'
import {
  checkSsisBlueprintUpdates,
  deleteSsisBlueprint,
  getSsisBlueprint,
  instantiateSsisBlueprint,
  listSsisBlueprints,
  saveSsisBlueprint
} from '../src/main/ssis-studio/blueprints'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

function makeIpcHarness() {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, arg: unknown) => Promise<unknown>>()
  const ipcMain = {
    handle: (channel: string, listener: (event: IpcMainInvokeEvent, arg: unknown) => Promise<unknown>) => {
      handlers.set(channel, listener)
    }
  }
  const invoke = async <T = unknown>(channel: string, arg?: unknown): Promise<T> => {
    const fn = handlers.get(channel)
    if (!fn) throw new Error(`Handler not registered for ${channel}`)
    return await fn({} as IpcMainInvokeEvent, arg) as T
  }
  return { ipcMain, handlers, invoke }
}

function makeCapabilities(
  targetId: string,
  kind: SsisExecutionTargetCapabilities['kind'],
  overrides: Partial<SsisExecutionTargetCapabilities> = {}
): SsisExecutionTargetCapabilities {
  return {
    targetId,
    kind,
    os: 'win32',
    arch: 'x64',
    supportsWindowsAuth: true,
    supportsMsdtc: true,
    ...overrides
  }
}

function makeMockProvider(targetId: string, overrides: Partial<ISsisExecutionProvider> = {}): ISsisExecutionProvider {
  const kind: ISsisExecutionProvider['kind'] = overrides.kind
    ?? (targetId.startsWith('remote:') ? 'remoteWindows' : 'localWindows')
  return {
    targetId,
    kind,
    label: `Provider ${targetId}`,
    shortLabel: targetId,
    supported: true,
    getCapabilities: vi.fn(async () => makeCapabilities(targetId, kind)),
    probe: vi.fn(async () => ({
      supported: true as const,
      arch: 'x64' as const,
      runtime: 'net48',
      dpapiAvailable: true,
      staReady: true,
      bands: [{ band: '16.0' as const, installed: true, sqlVersion: '2022' as const }]
    })),
    stageSnapshot: vi.fn(async () => ({ stageId: `stage-${targetId}`, generation: 1, bytes: 10, sha256: 'a'.repeat(64) })),
    abortStage: vi.fn(async () => ({ stageId: `stage-${targetId}`, aborted: true })),
    runExecution: vi.fn(async () => ({
      ok: true,
      status: 'succeeded' as const,
      elapsedMs: 1,
      ssisHostPid: 1234,
      errorCount: 0,
      warningCount: 0,
      droppedEvents: 0,
      skippedExecutableIds: [],
      message: 'Succeeded'
    })),
    resumeExecution: vi.fn(async ({ runId }) => ({ runId, resumed: true, found: true })),
    stopExecution: vi.fn(async ({ runId }) => ({ runId, stopped: true, found: true })),
    controlDataViewer: vi.fn(async ({ runId, viewerId, action }) => ({ runId, viewerId, action, applied: true, found: true, state: 'paused' })),
    validatePackage: vi.fn(async () => ({
      ok: true,
      status: 'succeeded' as const,
      mode: 'package' as const,
      elapsedMs: 1,
      errorCount: 0,
      warningCount: 0,
      infoCount: 0,
      truncated: false,
      message: 'Valid',
      diagnostics: []
    })),
    cancel: vi.fn(),
    restart: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    ...overrides
  }
}

describe('PR 3 SSIS Audit Main/Execution/Security Regression Suite', () => {
  describe('P0-11: Project-Deployment packages execute via in-memory .ispac stream even without dataViewers', () => {
    it('routes non-standalone project packages through buildValidationProjectStream with kind:project when dataViewers is omitted', async () => {
      const ispacContent = Buffer.from('PK\x03\x04mock-ispac-project-stream')
      const sha256 = createHash('sha256').update(ispacContent).digest('hex')
      const invokeBackend = vi.fn(async (method: string) => {
        if (method === 'ssisStudio.diagnostics.buildValidationProjectStream') {
          return {
            totalBytes: ispacContent.byteLength,
            sha256,
            chunked: false,
            ispacBase64: ispacContent.toString('base64'),
            packageEntryName: 'Main.dtsx'
          }
        }
        throw new Error(`Unexpected backend method: ${method}`)
      })
      const startCalls: Array<{
        kind: string
        packageEntryName?: string
        ispacBytes?: Uint8Array
        dataViewers?: readonly unknown[]
      }> = []
      const startSpy = vi.fn(async (params: {
        kind: string
        packageEntryName?: string
        ispacBytes?: Uint8Array
        dataViewers?: readonly unknown[]
      }) => {
        startCalls.push(params)
        return {
          supported: true as const,
          runId: 'run-1',
          packageId: 'pkg-1',
          packageName: 'Main',
          scope: 'package' as const,
          targetBand: '16.0' as const,
          pauseAtStart: false
        }
      })

      const service = new SsisExecutionService({
        session: {
          resolvePackageTarget: () => ({
            packageId: 'pkg-1',
            projectId: 'proj-1',
            canonicalRoot: '/ws',
            canonicalPath: '/ws/Proj/Main.dtsx',
            targetServerVersion: 'SQLServer2022',
            solutionSessionId: 'sol-1',
            projectKey: 'Proj'
          }),
          resolveConnectionProject: () => ({
            solutionSessionId: 'sol-1',
            projectId: 'proj-1',
            projectName: 'Proj',
            projectKey: 'Proj',
            canonicalRoot: '/ws',
            canonicalPath: '/ws/Proj/Proj.dtproj',
            isStandalone: false,
            targetServerVersion: 'SQLServer2022',
            packages: []
          }),
          invokeBackend
        } as unknown as ConstructorParameters<typeof SsisExecutionService>[0]['session'],
        trust: { isTrusted: async () => true },
        client: {
          supported: true,
          start: startSpy,
          resume: vi.fn(),
          stop: vi.fn(),
          reset: vi.fn(),
          getActiveRuns: () => [],
          getActiveForPackage: () => null
        } as unknown as ConstructorParameters<typeof SsisExecutionService>[0]['client'],
        hostSupported: () => true
      })

      await service.start({ packageId: 'pkg-1', scope: 'package' })
      expect(invokeBackend).toHaveBeenCalledWith('ssisStudio.diagnostics.buildValidationProjectStream', expect.objectContaining({
        rootPath: '/ws',
        projectPath: '/ws/Proj/Proj.dtproj',
        packagePath: '/ws/Proj/Main.dtsx'
      }))
      expect(startSpy).toHaveBeenCalledTimes(1)
      const firstCall = startCalls[0]!
      expect(firstCall.kind).toBe('project')
      expect(firstCall.packageEntryName).toBe('Main.dtsx')
      expect(firstCall.ispacBytes).toBeInstanceOf(Buffer)
      expect(firstCall.dataViewers).toBeUndefined()

      await service.start({
        packageId: 'pkg-1',
        scope: 'package',
        dataViewers: [{ viewerId: 'dv-1', taskId: 't1', pathId: 'p1', pathName: 'Path 1' }]
      })
      const secondCall = startCalls[1]!
      expect(secondCall.kind).toBe('project')
      expect(secondCall.dataViewers).toHaveLength(1)
    })
  })

  describe('P0-12: Pin resolved execution provider per active run across target switches', () => {
    it('routes resume, controlDataViewer, stop, and fallback restart strictly to the pinned start provider', async () => {
      let resolveRunA!: () => void
      const providerA = makeMockProvider('local:windows', {
        runExecution: vi.fn(() => new Promise<Awaited<ReturnType<ISsisExecutionProvider['runExecution']>>>(res => {
          resolveRunA = () => res({
            ok: false,
            status: 'cancelled' as const,
            elapsedMs: 5,
            ssisHostPid: 1234,
            errorCount: 0,
            warningCount: 0,
            droppedEvents: 0,
            skippedExecutableIds: [],
            message: 'Canceled'
          })
        })),
        stopExecution: vi.fn(async () => { throw new Error('stop RPC failed') })
      })
      const providerB = makeMockProvider('remote:host-2')

      const router = new SsisExecutionRouter()
      router.register(providerA)
      router.register(providerB)
      await router.selectTarget('local:windows')

      const routedTransport = createRoutedSsisHostTransport(router)
      const client = new SsisHostExecutionClient({ host: routedTransport, stopGraceMs: 25 })

      const started = await client.start({
        trusted: true,
        packageId: 'pkg-1',
        packageName: 'Pkg',
        kind: 'package',
        scope: 'package',
        targetBand: '16.0',
        packageXml: '<DTS:Executable/>'
      })
      expect(started.supported).toBe(true)
      if (!started.supported) return

      await router.selectTarget('remote:host-2')

      await client.resume(started.runId)
      await client.controlDataViewer({ runId: started.runId, viewerId: 'dv-1', action: 'pause' })
      await client.stop(started.runId)
      resolveRunA()

      expect(providerA.resumeExecution).toHaveBeenCalledTimes(1)
      expect(providerA.controlDataViewer).toHaveBeenCalledTimes(1)
      expect(providerA.stopExecution).toHaveBeenCalledTimes(1)
      expect(providerA.restart).toHaveBeenCalledTimes(1)

      expect(providerB.runExecution).not.toHaveBeenCalled()
      expect(providerB.resumeExecution).not.toHaveBeenCalled()
      expect(providerB.controlDataViewer).not.toHaveBeenCalled()
      expect(providerB.stopExecution).not.toHaveBeenCalled()
      expect(providerB.restart).not.toHaveBeenCalled()
    })
  })

  describe('P0-13 & P1-46: Data viewer tombstone scrubbing, project unload scrub, and export TOCTOU/byte-cap safety', () => {
    it('tombstones scrubbed (runId, viewerId) and runId so late events cannot resurrect buffers', () => {
      const store = new SsisDataViewerBufferStore()
      const meta: Extract<SsisExecutionEvent, { type: 'viewerMeta' }> = {
        type: 'viewerMeta',
        runId: 'run-1',
        packageId: 'pkg-1',
        viewerId: 'dv-1',
        taskId: 't1',
        pathId: 'p1',
        pathName: 'Path 1',
        iterationIndex: 0,
        columns: [{ name: 'Id', lineageId: '1', dataType: 'DT_I4' }],
        optimizedOutCount: 0,
        columnsTruncated: false,
        paused: false
      }
      const batch: Extract<SsisExecutionEvent, { type: 'viewerBatch' }> = {
        type: 'viewerBatch',
        runId: 'run-1',
        packageId: 'pkg-1',
        viewerId: 'dv-1',
        seq: 1,
        iterationIndex: 0,
        bufferIndex: 0,
        rows: [['42']],
        totalRowsSeen: 1,
        rowsSampled: 1,
        truncatedCells: 0,
        rowsCapped: false,
        bytesCapped: false,
        paused: false,
        endOfRowset: false
      }

      store.recordEvent(meta)
      store.recordEvent(batch)
      expect(store.getBuffer('run-1', 'dv-1')?.rows).toHaveLength(1)

      store.scrub({ runId: 'run-1', viewerId: 'dv-1' })
      expect(store.getBuffer('run-1', 'dv-1')).toBeUndefined()
      store.recordEvent(meta)
      store.recordEvent(batch)
      expect(store.getBuffer('run-1', 'dv-1')).toBeUndefined()

      store.recordEvent({ ...meta, viewerId: 'dv-2' })
      store.recordEvent({ ...batch, viewerId: 'dv-2' })
      expect(store.getBuffer('run-1', 'dv-2')?.rows).toHaveLength(1)

      store.scrub({ packageId: 'pkg-1' })
      expect(store.getBuffer('run-1', 'dv-2')).toBeUndefined()
      store.recordEvent({ ...meta, viewerId: 'dv-2' })
      store.recordEvent({ ...batch, viewerId: 'dv-2' })
      expect(store.getBuffer('run-1', 'dv-2')).toBeUndefined()
    })

    it('asks about trust in the window the user is in, and takes a dialog a reload closed as Cancel', async () => {
      const main = await readFile('src/main/index.ts', 'utf8')
      const ask = main.slice(main.indexOf('async function askTrustFolder'), main.indexOf('async function askReload'))
      expect(ask).toContain('pageDialog((window, signal) => dialog.showMessageBox(window, {')
      expect(ask).toContain("buttons: ['Trust Folder', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true, signal")
      expect(ask).toContain('{ response: 1, checkboxChecked: false }, true)')
      expect(main).toContain('confirmTrust: askTrustFolder')
    })

    it('trusts a folder only after main has asked, and does not ask about one already trusted', async () => {
      const { ipcMain, invoke } = makeIpcHarness()
      let trustedFolder = false
      let answer = false
      let active = '/work/contoso'
      const trustWorkspace = vi.fn(async (_folder: string) => { trustedFolder = true; return { kind: 'solution', trusted: true } })
      // Another solution becomes the active one while the question is open.
      const confirmTrust = vi.fn(async () => { if (answer) active = '/work/other'; return answer })
      registerSsisStudioIpc({
        ipcMain,
        trusted: () => true,
        getWindow: () => null,
        confirmTrust,
        session: {
          trustTarget: async () => ({ name: 'Contoso', folder: active, trusted: trustedFolder }),
          getWorkspace: async () => ({ kind: 'solution', trusted: trustedFolder }),
          trustWorkspace
        } as unknown as SsisStudioSessionService
      })

      const trust = () => invoke<{ ok: boolean; value: { trusted: boolean } }>('varia:ssis-studio-trust-workspace', {})
      expect(await trust()).toMatchObject({ ok: true, value: { trusted: false } })
      expect(confirmTrust).toHaveBeenCalledWith(expect.objectContaining({ name: 'Contoso', folder: '/work/contoso' }))
      expect(trustWorkspace).not.toHaveBeenCalled()

      answer = true
      expect(await trust()).toMatchObject({ ok: true, value: { trusted: true } })
      expect(trustWorkspace.mock.calls).toEqual([['/work/contoso']])
      await trust()
      expect(confirmTrust).toHaveBeenCalledTimes(2)
    })

    it('asks in main before stripping passwords and authorizes only the names the backend just reported', async () => {
      const { ipcMain, invoke } = makeIpcHarness()
      const names = 'Orders.dtsx — Source\nOrders.dtsx — Destination'
      const confirmPasswordRemoval = vi.fn(async () => false)
      const save = vi.fn(async (_input: unknown, approved?: string) => {
        if (approved !== names) throw new BackendError('SSIS_PASSWORD_REMOVAL', names)
        return {}
      })
      registerSsisStudioIpc({
        ipcMain, trusted: () => true, getWindow: () => null, confirmPasswordRemoval,
        session: { saveProjectProperties: save } as unknown as SsisStudioSessionService,
        connections: { saveConnection: save } as unknown as SsisConnectionsService
      })
      const projectId = randomUUID()
      const input = {
        projectId, scope: 'package', packageId: randomUUID(), name: 'Files', creationName: 'FILE',
        connectionString: 'file', delayValidation: false, retainSameConnection: false, propertyExpressions: []
      }
      const submit = (arg: unknown) => invoke<ApiResult<unknown>>('varia:ssis-studio-save-connection', arg)
      expect((await submit({ ...input, confirmedPasswordRemoval: names })).ok).toBe(false)
      expect(save).not.toHaveBeenCalled()
      expect(await submit(input)).toMatchObject({ ok: false, code: 'CANCELLED' })
      expect(confirmPasswordRemoval).toHaveBeenCalledWith(names)
      expect(save).toHaveBeenCalledTimes(1)
      confirmPasswordRemoval.mockResolvedValue(true)
      expect((await submit(input)).ok).toBe(true)
      expect(save).toHaveBeenLastCalledWith(input, names)
      const downgrade = { projectId, protectionLevel: 'DontSaveSensitive', cascadeProtectionLevel: true }
      expect(await invoke('varia:ssis-studio-save-project-properties', downgrade)).toMatchObject({ ok: true })
      expect(save).toHaveBeenLastCalledWith(downgrade, names)
      expect(confirmPasswordRemoval).toHaveBeenCalledTimes(3)
    })

    it.each([
      ['save-package-graph', { executables: [], precedenceConstraints: [], eventHandlers: [] }],
      ['save-package-properties', { packageProperties: { objectName: 'Orders', protectionLevel: 'DontSaveSensitive', delayValidation: false, disableEventHandlers: false, propertyExpressions: [] } }],
      ['save-package-variables', { variables: [] }],
      ['save-data-flow', { taskId: 'Flow', components: [], paths: [] }],
      ['refresh-metadata', { taskId: 'Flow', persistToDisk: true, preferHost: false }],
      ['blueprints-reapply', { instanceId: 'Orders' }],
      ['scripts-ensure-externalized', { targetId: 'Task' }],
      ['scripts-update-config', { targetId: 'Task' }],
      ['scripts-link-shared', { targetId: 'Task', sharedSourcePath: 'scripts/Shared' }],
      ['scripts-promote-to-shared', { targetId: 'Task', sharedName: 'Shared' }],
      ['scripts-detach', { projectId: randomUUID(), targetId: 'Task', writeUpdatedPackage: true }]
    ] as const)('requires consent from main for %s and keeps Cancel free of side effects', async (channel, fields) => {
      const { ipcMain, invoke } = makeIpcHarness()
      const names = 'Orders.dtsx — Source\nOrders.dtsx — Destination'
      const packageId = randomUUID()
      const target = { packageId, canonicalRoot: '/etl', canonicalPath: '/etl/Orders.dtsx', isStandalone: true }
      const confirmPasswordRemoval = vi.fn(async () => false)
      const update = vi.fn(async () => {})
      const save = vi.fn(async (_input: unknown, approved?: string) => {
        if (approved !== names) throw new BackendError('SSIS_PASSWORD_REMOVAL', names)
        return { saved: true, dataFlow: {} }
      })
      registerSsisStudioIpc({
        ipcMain, trusted: () => true, getWindow: () => null, confirmPasswordRemoval,
        trust: { isTrusted: async () => true },
        session: {
          savePackageProperties: save, savePackageVariables: save,
          resolvePackageTarget: () => target, resolveConnectionProject: () => target,
          resolveScriptPackageTarget: () => ({ rootPath: target.canonicalRoot, packagePath: target.canonicalPath }),
          getWorkspace: async () => ({ kind: 'none' }),
          updatePackageMetadata: update, refreshAfterScriptMutation: update,
          invokeBackend: (_method: string, args: { confirmedPasswordRemoval?: string }) => save(args, args.confirmedPasswordRemoval)
        } as unknown as SsisStudioSessionService
      })
      const submit = (input: unknown) => invoke<ApiResult<unknown>>('varia:ssis-studio-' + channel, input)
      const input = { packageId, ...fields }
      expect((await submit({ ...input, confirmedPasswordRemoval: names })).ok).toBe(false)
      expect(save).not.toHaveBeenCalled()
      expect(await submit(input)).toMatchObject({ ok: false, code: 'CANCELLED' })
      expect(confirmPasswordRemoval).toHaveBeenCalledWith(names)
      expect(update).not.toHaveBeenCalled()
      expect(save).toHaveBeenCalledTimes(1)
      confirmPasswordRemoval.mockResolvedValue(true)
      expect(await submit(input)).toMatchObject({ ok: true })
      expect(save.mock.calls.map(([, approved]) => approved)).toEqual([undefined, undefined, names])
    })

    it('keeps the native editor XML and base revision unchanged during password confirmation', async () => {
      const names = 'Orders.dtsx — Source'
      const ask = vi.fn(async () => true)
      const invokeBackend = vi.fn(async (_method: string, args: { confirmedPasswordRemoval?: string }) => {
        if (args.confirmedPasswordRemoval !== names) throw new BackendError('SSIS_PASSWORD_REMOVAL', names)
        return { executableCount: 2 }
      })
      const baseSha256 = 'a'.repeat(64)
      await savePackageXml({
        session: { invokeBackend, updatePackageMetadata: vi.fn() } as never,
        outsideChanges: { detect: async () => true, ask: vi.fn(), confirmPasswordRemoval: ask }
      }, { packageId: 'pkg', canonicalRoot: '/etl', canonicalPath: '/etl/Orders.dtsx' } as never, '<edit/>', { baseSha256, cleanGitMode: true })
      expect(ask).toHaveBeenCalledWith(names)
      expect(invokeBackend).toHaveBeenCalledTimes(2)
      expect(invokeBackend).toHaveBeenLastCalledWith('ssisStudio.applyPackageXml', expect.objectContaining({
        packageXml: '<edit/>', baseSha256, confirmedPasswordRemoval: names
      }))
    })

    it('tells the renderer which row a save was refused for, and nothing else of the details', async () => {
      const { ipcMain, invoke } = makeIpcHarness()
      let details: ErrorDetails = { row: 2, field: 'value', exception: 'System.Exception (0x80131500)' }
      registerSsisStudioIpc({
        ipcMain,
        trusted: () => true,
        getWindow: () => null,
        session: { savePackageVariables: async () => { throw new BackendError('INVALID_PARAMS', 'Row 2 was refused.', details) } } as unknown as SsisStudioSessionService
      })
      const save = () => invoke<ApiResult<never>>('varia:ssis-studio-save-package-variables', { packageId: randomUUID(), variables: [] })
      const refused = await save()
      expect(refused).toEqual({ ok: false, error: 'Row 2 was refused.', code: 'INVALID_PARAMS', details: { row: 2, field: 'value' } })
      let thrown: unknown
      try { unwrap(refused) } catch (error) { thrown = error }
      expect(thrown).toMatchObject({ details: { row: 2, field: 'value' } })
      details = { exception: 'System.Exception (0x80131500)' }
      expect(await save()).toEqual({ ok: false, error: 'Row 2 was refused.', code: 'INVALID_PARAMS' })
    })

    it('scrubs data viewer buffers for all packages on varia:ssis-studio-unload-project', async () => {
      const { ipcMain, invoke } = makeIpcHarness()
      const scrubDataViewers = vi.fn()
      const unloadProject = vi.fn(async () => ({ kind: 'solution', projects: [] }))
      const projectId = randomUUID()
      const pkgA = randomUUID()
      const pkgB = randomUUID()

      registerSsisStudioIpc({
        ipcMain,
        trusted: () => true,
        getWindow: () => null,
        session: {
          resolveConnectionProject: () => ({
            packages: [{ id: pkgA }, { id: pkgB }]
          }),
          unloadProject
        } as unknown as SsisStudioSessionService,
        execution: {
          scrubDataViewers,
          getActiveRuns: () => [],
          getActiveForPackage: () => null,
          start: vi.fn(),
          resume: vi.fn(),
          stop: vi.fn(),
          controlDataViewer: vi.fn(),
          exportDataViewer: vi.fn()
        } as unknown as SsisExecutionService
      })

      const res = await invoke<{ ok: boolean }>('varia:ssis-studio-unload-project', { projectId })
      expect(res.ok).toBe(true)
      expect(scrubDataViewers).toHaveBeenCalledWith({ packageId: pkgA })
      expect(scrubDataViewers).toHaveBeenCalledWith({ packageId: pkgB })
      expect(unloadProject).toHaveBeenCalledWith(projectId)
    })

    it('snapshots export columns/rows before save dialog and clamps out-of-range rowOrder indices without throwing', async () => {
      const tmp = await makeTempDir('varia-p1-46-')
      const outPath = join(tmp, 'export.csv')
      let writtenText = ''

      const service = new SsisExecutionService({
        session: {} as unknown as ConstructorParameters<typeof SsisExecutionService>[0]['session'],
        trust: { isTrusted: async () => true },
        client: {
          supported: true,
          getActiveRuns: () => [],
          getActiveForPackage: () => null
        } as unknown as ConstructorParameters<typeof SsisExecutionService>[0]['client'],
        chooseExportFile: async () => {
          service.scrubDataViewers({ runId: 'run-1', viewerId: 'dv-1' })
          return { path: outPath, format: 'csv' }
        },
        writeExportFile: async (_path, bytes) => {
          writtenText = Buffer.from(bytes).toString('utf8')
        }
      })

      service.recordExecutionEvent({
        type: 'viewerMeta',
        runId: 'run-1',
        packageId: 'pkg-1',
        viewerId: 'dv-1',
        taskId: 't1',
        pathId: 'p1',
        pathName: 'Path1',
        iterationIndex: 0,
        columns: [{ name: 'Name', lineageId: '1', dataType: 'DT_WSTR' }],
        optimizedOutCount: 0,
        columnsTruncated: false,
        paused: false
      })
      service.recordExecutionEvent({
        type: 'viewerBatch',
        runId: 'run-1',
        packageId: 'pkg-1',
        viewerId: 'dv-1',
        seq: 1,
        iterationIndex: 0,
        bufferIndex: 0,
        rows: [['Alice'], ['Bob']],
        totalRowsSeen: 5,
        rowsSampled: 2,
        truncatedCells: 0,
        rowsCapped: false,
        bytesCapped: true,
        paused: false,
        endOfRowset: false
      })

      const result = await service.exportDataViewer({
        runId: 'run-1',
        viewerId: 'dv-1',
        format: 'csv',
        rowOrder: [1, 0, 2, 4]
      })

      expect(result).not.toBeNull()
      expect(result!.rows).toBe(2)
      expect(result!.capped).toBeGreaterThanOrEqual(2)
      expect(writtenText).toContain('Name')
      expect(writtenText).toContain('Bob')
      expect(writtenText).toContain('Alice')
    })
  })

  describe('P1-22: Hybrid target cleanup on remove/test and target-keyed extensions cache', () => {
    it('disposes & unregisters hybrid:<hostId> on remove and clears its capability cache on test', async () => {
      const { ipcMain, invoke } = makeIpcHarness()
      const hostId = randomUUID()
      const remoteTargetId = remoteTargetIdForHost(hostId)
      const hybridTargetId = hybridTargetIdForRemote(remoteTargetId)

      const router = new SsisExecutionRouter()
      const remoteProvider = makeMockProvider(remoteTargetId)
      const localProvider = {
        ...makeMockProvider('local:cross-platform', { kind: 'localCrossPlatform' }),
        completeHybridLeaf: vi.fn(async () => ({ accepted: true })),
        onEvent: vi.fn(() => () => {})
      } as unknown as HybridLocalProviderLike
      const hybridProvider = new HybridExecutionCoordinator(localProvider, remoteProvider)
      const disposeSpy = vi.spyOn(hybridProvider, 'disposeRemote')
      const clearCacheSpy = vi.spyOn(router, 'clearCapabilityCache')

      router.register(remoteProvider)
      router.register(hybridProvider)

      const registry = {
        getSnapshot: vi.fn(async () => ({ hosts: [], secretStorageAvailable: true })),
        testHost: vi.fn(async () => ({ ok: true, targetId: remoteTargetId })),
        removeHost: vi.fn(async () => ({ removed: true })),
        load: vi.fn(async () => {}),
        listProfileViews: vi.fn(() => [])
      } as unknown as RemoteHostRegistry

      registerSsisStudioRemoteHostsIpc({
        ipcMain,
        trusted: () => true,
        registry,
        router
      })

      const testRes = await invoke<{ ok: boolean }>('varia:ssis-studio-remote-hosts-test', { hostId })
      expect(testRes.ok).toBe(true)
      expect(clearCacheSpy).toHaveBeenCalledWith(remoteTargetId)
      expect(clearCacheSpy).toHaveBeenCalledWith(hybridTargetId)

      const removeRes = await invoke<{ ok: boolean }>('varia:ssis-studio-remote-hosts-remove', { hostId })
      expect(removeRes.ok).toBe(true)
      expect(disposeSpy).toHaveBeenCalledTimes(1)
      expect(router.getProvider(hybridTargetId)).toBeUndefined()
      expect(router.getProvider(remoteTargetId)).toBeUndefined()
    })

    it('keys SsisHostExtensionsClient cache by activeTargetId and gates on supportsListExtensions', async () => {
      let currentTarget = 'local:windows'
      let canList = true
      const request = vi.fn(async () => ({
        installed: true,
        band: '16.0' as const,
        sqlVersion: 'SQL Server 2022',
        tasks: [],
        components: [],
        connections: [],
        truncated: false
      }))

      const client = new SsisHostExtensionsClient({
        host: {
          get supported() { return true },
          get activeTargetId() { return currentTarget },
          get supportsListExtensions() { return canList },
          request: request as unknown as ConstructorParameters<typeof SsisHostExtensionsClient>[0]['host']['request']
        }
      })

      const r1 = await client.listExtensions({ targetBand: '16.0' })
      const r2 = await client.listExtensions({ targetBand: '16.0' })
      expect(r1.cached).toBe(false)
      expect(r2.cached).toBe(true)
      expect(request).toHaveBeenCalledTimes(1)

      currentTarget = 'remote:host-1'
      const r3 = await client.listExtensions({ targetBand: '16.0' })
      expect(r3.cached).toBe(false)
      expect(request).toHaveBeenCalledTimes(2)

      currentTarget = 'local:cross-platform'
      canList = false
      expect(client.supported).toBe(false)
      const unsupported = await client.listExtensions({ targetBand: '16.0' })
      expect(unsupported.supported).toBe(false)
      expect(request).toHaveBeenCalledTimes(2)
    })
  })

  describe('P1-39: Multi-hop symlink, UNC/device pre-realpath guards across registry, git, ssh, and diff', () => {
    it('rejects mixed-slash UNC, NT device paths, drive-relative, and multi-hop symlinks BEFORE realpath', async () => {
      expect(isUnsafeLinkTarget('\\/evil\\share', 'win32')).toBe(true)
      expect(isUnsafeLinkTarget('/\\evil/share', 'win32')).toBe(true)
      expect(isUnsafeLinkTarget('/??/C:/Windows', 'win32')).toBe(true)
      expect(isUnsafeLinkTarget('C:relative.dtsx', 'win32')).toBe(true)
      expect(isUncOrNtDevicePath('\\/evil\\share')).toBe(true)
      expect(isUncOrNtDevicePath('/\\evil/share')).toBe(true)
      expect(isUncOrNtDevicePath('/??/C:/Windows')).toBe(true)

      // Multi-hop symlink: /ws/hop1 -> /ws/hop2 -> \\evil\share\secret
      const links = new Map<string, string>([
        ['/ws/hop1', '/ws/hop2'],
        ['/ws/hop2', '\\\\evil\\share\\secret']
      ])
      const realpathSpy = vi.fn(async () => { throw new Error('realpath MUST NOT be called') })
      await expect(verifyNoUnsafeSymlinksBeforeRealpath('/ws/hop1/file.dtsx', {
        platform: 'linux',
        lstat: async p => ({ isSymbolicLink: () => links.has(p), isDirectory: () => !links.has(p) }),
        readlink: async p => links.get(p)!
      })).rejects.toThrow(SsisPathViolationError)

      // Fail closed when readlink errors on a symlink
      await expect(verifyNoUnsafeSymlinksBeforeRealpath('/ws/broken-link/file.dtsx', {
        platform: 'linux',
        lstat: async p => ({ isSymbolicLink: () => p === '/ws/broken-link', isDirectory: () => p !== '/ws/broken-link' }),
        readlink: async () => { throw new Error('EACCES') }
      })).rejects.toThrow(SsisPathViolationError)

      // canonicalizeWorkspaceRoot rejects symlink-to-UNC ancestor before calling realpath
      await expect(canonicalizeWorkspaceRoot('/ws/hop1', {
        platform: 'linux',
        lstat: async p => ({ isSymbolicLink: () => links.has(p), isDirectory: () => !links.has(p) }),
        readlink: async p => links.get(p)!,
        realpath: realpathSpy
      })).rejects.toThrow(SsisPathViolationError)
      expect(realpathSpy).not.toHaveBeenCalled()

      // Preserves POSIX `/` separators when platform: 'win32' inspects a POSIX-rooted path (cross-OS test parity)
      const posixSmbPath = '/tmp/varia-ssis-reg/External/SmbLink.dtproj'
      await expect(verifyNoUnsafeSymlinksBeforeRealpath(posixSmbPath, {
        platform: 'win32',
        lstat: async p => ({
          isSymbolicLink: () => p.toLowerCase() === posixSmbPath.toLowerCase(),
          isDirectory: () => p.toLowerCase() !== posixSmbPath.toLowerCase()
        }),
        readlink: async p => (p.toLowerCase() === posixSmbPath.toLowerCase() ? '\\\\attacker\\share\\evil.dtproj' : p)
      })).rejects.toThrow(SsisPathViolationError)

      const gitTmp = await makeTempDir('varia-p1-39-git-')
      await writeFile(join(gitTmp, '.git'), 'gitdir: \\\\evil\\share\\git\n', 'utf8')
      await expect(validateWorkspaceGitEntry(gitTmp)).rejects.toThrow()
    })

    it('rejects UNC/device/ADS paths in isSafeSshFilePath and SsisDiffService.pickLocalFile', async () => {
      expect(isSafeSshFilePath('\\\\server\\share\\id_ed25519')).toBe(false)
      expect(isSafeSshFilePath('//server/share/id_ed25519')).toBe(false)
      expect(isSafeSshFilePath('\\/server\\share\\key')).toBe(false)
      expect(isSafeSshFilePath('/\\server\\share\\key')).toBe(false)
      expect(isSafeSshFilePath('\\\\?\\C:\\Users\\me\\.ssh\\id_ed25519')).toBe(false)
      expect(isSafeSshFilePath('C:\\Users\\me\\.ssh\\id_ed25519:stream')).toBe(false)
      expect(isSafeSshFilePath('C:\\Users\\me\\.ssh\\id_ed25519')).toBe(true)
      expect(isSafeSshFilePath('/home/me/.ssh/id_ed25519')).toBe(true)

      const diff = new SsisDiffService({
        session: {} as unknown as SsisStudioSessionService,
        gitRunner: {} as unknown as GitDiffRunner,
        getWindow: () => null
      })
      await expect(diff.pickLocalFile('\\\\evil\\share\\Package.dtsx')).rejects.toThrow(SsisPathViolationError)
      await expect(diff.pickLocalFile('\\\\?\\C:\\Package.dtsx')).rejects.toThrow(SsisPathViolationError)
      await expect(diff.pickLocalFile('C:\\Package.dtsx:stream')).rejects.toThrow(SsisPathViolationError)
    })
  })

  describe('P1-40: Scrub SsisHost environment', () => {
    it('strips secrets and runtime injection hooks while keeping required Windows/.NET/SSPI env vars', () => {
      const sourceEnv: NodeJS.ProcessEnv = {
        PATH: 'C:\\Windows\\System32;C:\\Program Files\\dotnet',
        SYSTEMROOT: 'C:\\Windows',
        WINDIR: 'C:\\Windows',
        DOTNET_ROOT: 'C:\\Program Files\\dotnet',
        USERDOMAIN: 'CORP',
        LOGONSERVER: '\\\\DC01',
        AWS_SECRET_ACCESS_KEY: 'super-secret-aws',
        AZURE_CLIENT_SECRET: 'super-secret-azure',
        DATABASE_URL: 'Server=prod;Password=topsecret',
        VARIA_INTERNAL_TOKEN: 'secret-token',
        DOTNET_STARTUP_HOOKS: 'C:\\evil\\hook.dll',
        COMPLUS_STARTUPHOOKS: 'C:\\evil\\hook2.dll',
        LD_PRELOAD: '/tmp/evil.so',
        NODE_OPTIONS: '--require /tmp/evil.js'
      }

      const scrubbed = scrubSsisHostEnv(sourceEnv)!
      expect(scrubbed).toBeDefined()
      expect(scrubbed.PATH).toBe(sourceEnv.PATH)
      expect(scrubbed.SYSTEMROOT).toBe('C:\\Windows')
      expect(scrubbed.DOTNET_ROOT).toBe('C:\\Program Files\\dotnet')
      expect(scrubbed.USERDOMAIN).toBe('CORP')
      expect(scrubbed.LOGONSERVER).toBe('\\\\DC01')

      expect(scrubbed.AWS_SECRET_ACCESS_KEY).toBeUndefined()
      expect(scrubbed.AZURE_CLIENT_SECRET).toBeUndefined()
      expect(scrubbed.DATABASE_URL).toBeUndefined()
      expect(scrubbed.VARIA_INTERNAL_TOKEN).toBeUndefined()
      expect(scrubbed.DOTNET_STARTUP_HOOKS).toBeUndefined()
      expect(scrubbed.COMPLUS_STARTUPHOOKS).toBeUndefined()
      expect(scrubbed.LD_PRELOAD).toBeUndefined()
      expect(scrubbed.NODE_OPTIONS).toBeUndefined()

      const spec = ssisHostSpawnSpec({
        packaged: false,
        root: 'C:\\repo',
        resourcesPath: 'C:\\repo\\resources',
        platform: 'win32',
        smokeTest: false,
        env: sourceEnv
      })
      expect(spec?.env?.AWS_SECRET_ACCESS_KEY).toBeUndefined()
      expect(spec?.env?.DOTNET_STARTUP_HOOKS).toBeUndefined()
      expect(spec?.env?.SYSTEMROOT).toBe('C:\\Windows')
    })
  })

  describe('P1-41 & P2-28 & P2-33: Session secret scrubbing, atomic workspace switch, refresh state, bounded cancels, and RDP kill', () => {
    it('scrubs secrets on forget/clearVault, preserves prior workspace on failed open, updates locked state, and bounds cancelledIds', async () => {
      const tmp = await makeTempDir('varia-p1-41-')
      const projA = join(tmp, 'A.dtproj')
      const projB = join(tmp, 'B.dtproj')
      await writeFile(projA, '<Project/>', 'utf8')
      await writeFile(projB, '<Project/>', 'utf8')

      let failOpenB = true
      let lockAOnRefresh = false
      const secretsCleared: Array<string | undefined> = []
      let workspaceClosedCount = 0

      const vault = new SsisProjectVault(join(tmp, 'vault.json'), {
        state: async () => ({ available: true }),
        encrypt: async s => Buffer.from(s, 'utf8'),
        decrypt: async b => ({ text: b.toString('utf8'), reEncrypt: false })
      })

      const session = new SsisStudioSessionService({
        backend: {
          request: vi.fn(async (method: string, params: Record<string, unknown>) => {
            if (method === 'ssisStudio.openProject') {
              const targetPath = String(params.projectPath ?? '')
              if (targetPath.endsWith('B.dtproj') && failOpenB) {
                throw new Error('Corrupt B.dtproj')
              }
              const isA = targetPath.endsWith('A.dtproj')
              return {
                solutionSessionId: isA ? 'sol-A' : 'sol-B',
                name: isA ? 'A' : 'B',
                protectionLevel: 'EncryptSensitiveWithPassword',
                requiresPassword: true,
                locked: isA && lockAOnRefresh,
                packages: [],
                connectionManagers: [],
                externalScripts: [],
                variaLayouts: [],
                parameters: [],
                configurations: [],
                warnings: []
              }
            }
            if (method === 'ssisStudio.unlockProject') {
              return {
                name: 'A',
                protectionLevel: 'EncryptSensitiveWithPassword',
                requiresPassword: true,
                locked: false,
                packages: [],
                connectionManagers: [],
                externalScripts: [],
                variaLayouts: [],
                parameters: [],
                configurations: [],
                warnings: []
              }
            }
            if (method === 'ssisStudio.closeSolution') return { closed: true }
            if (method === 'ssisStudio.unloadProject') return { unloaded: true }
            return {}
          }) as unknown as ConstructorParameters<typeof SsisStudioSessionService>[0]['backend']['request'],
          cancel: vi.fn()
        },
        registry: new SsisWorkspaceRegistry(),
        trust: { isTrusted: async () => true, trust: async () => {}, revoke: async () => {} } as unknown as ConstructorParameters<typeof SsisStudioSessionService>[0]['trust'],
        vault,
        recent: {
          load: async () => {},
          list: () => [],
          add: async () => ({ id: 'r1', kind: 'project', name: 'A', displayLocation: 'tmp', pinned: false, lastOpenedAt: new Date().toISOString() }),
          get: () => undefined,
          setPinned: async () => null,
          remove: async () => false,
          onDidChange: () => () => {}
        } as unknown as ConstructorParameters<typeof SsisStudioSessionService>[0]['recent'],
        authorizeExternalProject: async () => false,
        onProjectSecretsCleared: id => secretsCleared.push(id),
        onWorkspaceClosed: () => { workspaceClosedCount++ }
      })

      const wsA = await session.openFromDialogPath(projA)
      expect(wsA.name).toBe('A')

      // Opening B fails -> prior workspace A MUST remain intact!
      await expect(session.openFromDialogPath(projB)).rejects.toThrow('Corrupt B.dtproj')
      expect((await session.getWorkspace()).name).toBe('A')
      expect(workspaceClosedCount).toBe(0)

      // P2-28: refreshProjectSummary updates state to 'locked' when refreshed.locked is true
      const projId = wsA.projects[0].id
      lockAOnRefresh = true
      await session.refreshProjectSummary(projId)
      const afterRefresh = await session.getWorkspace()
      expect(afterRefresh.projects[0].state).toBe('locked')

      // Unlock with rememberInVault -> forgetProjectPassword scrubs project secrets!
      lockAOnRefresh = false
      await session.unlockProject({ projectId: projId, password: 'pw1', rememberInVault: true, tryOtherLocked: false })
      const entries = await session.listVault()
      expect(entries.entries.length).toBe(1)
      await session.forgetProjectPassword(entries.entries[0].id)
      expect(secretsCleared).toContain(projId)

      // Re-unlock with rememberInVault -> clearVault scrubs project secrets!
      await session.unlockProject({ projectId: projId, password: 'pw1', rememberInVault: true, tryOtherLocked: false })
      const clearedBefore = secretsCleared.length
      await session.clearVault()
      expect(secretsCleared.length).toBeGreaterThan(clearedBefore)

      // Opening B succeeds -> triggers workspace teardown & secret scrub for A
      failOpenB = false
      const wsB = await session.openFromDialogPath(projB)
      expect(wsB.name).toBe('B')
      expect(workspaceClosedCount).toBe(1)

      // P2-33: cancelledIds is bounded to 1024 entries
      const ids = Array.from({ length: 1200 }, (_, i) => `req-${i}`)
      session.cancel(ids)
      expect(session.isRequestCancelled('req-0')).toBe(false)
      expect(session.isRequestCancelled('req-1199')).toBe(true)
    })

    it('kills spawned rdpProcess on cancel/cleanupAll and emits winforms.sessionClosed only once (P1-41 & P2-28)', async () => {
      const events: SsisRemoteWinFormsEvent[] = []
      const fakeProc = new EventEmitter() as EventEmitter & { pid: number; kill: (signal?: NodeJS.Signals | number) => boolean }
      const killSpy = vi.fn(() => true)
      fakeProc.pid = 424242
      fakeProc.kill = killSpy

      let resolveAwait!: (v: { changed: boolean; cancelled: boolean; dialogResult: string }) => void
      const hostId = randomUUID()
      const targetId = remoteTargetIdForHost(hostId)

      const router = new SsisExecutionRouter()
      router.register(makeMockProvider(targetId, {
        getCapabilities: async () => makeCapabilities(targetId, 'remoteWindows', {
          remoteWinFormsModes: ['rdp-remoteapp']
        })
      }))

      let spawned = false
      const client = new RemoteWinFormsClient({
        session: {
          resolvePackageTarget: () => ({
            packageId: 'pkg-1',
            projectId: 'proj-1',
            canonicalRoot: '/ws',
            canonicalPath: '/ws/Pkg.dtsx',
            targetServerVersion: 'SQLServer2022'
          }),
          invokeBackend: vi.fn(async () => ({ packageXml: '<DTS:Executable/>', cleanGitMode: false })),
          updatePackageMetadata: vi.fn()
        } as unknown as ConstructorParameters<typeof RemoteWinFormsClient>[0]['session'],
        trust: { isTrusted: async () => true },
        router,
        registry: {
          createRemoteAppSession: vi.fn(async () => ({
            sessionId: 'sess_1234567890abcdef',
            expiresAtUtc: new Date(Date.now() + 60_000).toISOString(),
            rdpHost: '127.0.0.1',
            rdpPort: 3389,
            remoteAppAlias: 'VariaWinForms',
            pipeName: 'pipe'
          })),
          awaitRemoteAppSession: vi.fn((_h, _s, opts?: { signal?: AbortSignal }) => new Promise<{ changed: boolean; cancelled: boolean; dialogResult: string }>((res, rej) => {
            resolveAwait = res
            opts?.signal?.addEventListener('abort', () => rej(new Error('Aborted')))
          })),
          getProfileView: () => undefined
        },
        onEvent: evt => events.push(evt),
        platform: 'win32',
        spawnRdpClient: () => {
          spawned = true
          return fakeProc
        }
      })

      const openResultPromise = client.open({
        packageId: 'pkg-1',
        targetKind: 'task',
        taskId: 't1',
        targetId,
        mode: 'rdp-remoteapp'
      }).then(() => null, (err: unknown) => err)
      await vi.waitFor(() => expect(spawned).toBe(true))

      const cancelled = await client.cancel('sess_1234567890abcdef')
      expect(cancelled.cancelled).toBe(true)
      expect(killSpy).toHaveBeenCalled()

      const openErr = await openResultPromise
      expect(openErr).toBeInstanceOf(Error)
      expect((openErr as Error).message).toMatch(/Aborted/i)
      resolveAwait({ changed: false, cancelled: true, dialogResult: 'Cancel' })

      const closedEvents = events.filter(e => e.type === 'winforms.sessionClosed')
      expect(closedEvents).toHaveLength(1)
    })
  })

  describe('P1-42: GitDiffRunner detached flag and force-settle on timeout / killAll', () => {
    it('force-settles without hanging when child ignores SIGTERM / holds stdio open', async () => {
      const tmp = await makeTempDir('varia-p1-42-')
      await mkdir(join(tmp, '.git'), { recursive: true })
      const runner = new GitDiffRunner({
        isWorkspaceTrusted: async () => true,
        timeoutMs: 250,
        resolveBinary: async () => process.execPath
      })

      const runCommand = (runner as unknown as {
        runCommand: (spec: { command: string; args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; maxStdoutBytes: number }) => Promise<{ timedOut: boolean; exitCode: number | null }>
      }).runCommand.bind(runner)

      const startedAt = Date.now()
      const res = await runCommand({
        command: process.execPath,
        args: ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
        cwd: tmp,
        env: process.env,
        timeoutMs: 250,
        maxStdoutBytes: 1024 * 1024
      })
      const elapsed = Date.now() - startedAt
      expect(res.timedOut).toBe(true)
      expect(elapsed).toBeLessThan(8000)
    })
  })

  describe('P1-43: supportsMetadataRefresh gates Local .NET and routes ssisHost.stage.abort', () => {
    it('does not call stageSnapshot or request on Local .NET when refreshMetadata is unsupported, and routes ssisHost.stage.abort', async () => {
      const abortStage = vi.fn(async () => ({ stageId: 'stage-win', aborted: true }))
      const stageSnapshot = vi.fn(async () => ({ stageId: 'stage-win', generation: 1, bytes: 12, sha256: 'b'.repeat(64) }))
      const localNetProvider = makeMockProvider('local:cross-platform', {
        kind: 'localCrossPlatform',
        refreshMetadata: undefined,
        stageSnapshot: vi.fn(async () => { throw new Error('MUST NOT STAGE on Local .NET') })
      })
      const localWinProvider = makeMockProvider('local:windows', {
        kind: 'localWindows',
        stageSnapshot,
        abortStage,
        refreshMetadata: vi.fn()
      })

      const router = new SsisExecutionRouter()
      router.register(localNetProvider)
      router.register(localWinProvider)
      await router.selectTarget('local:cross-platform')

      const routed = createRoutedSsisHostTransport(router)
      expect(routed.supportsMetadataRefresh).toBe(false)

      const metadataClient = new SsisHostMetadataClient({ host: routed })
      expect(metadataClient.supportsMetadataRefresh).toBe(false)

      const backendInvoke = vi.fn(async () => ({
        ok: true,
        status: 'succeeded' as const,
        engine: 'sqlclient' as const,
        elapsedMs: 1,
        componentId: 'c1',
        componentName: 'Src',
        updatedColumnCount: 2,
        savedToDisk: false,
        message: 'Refreshed via backend',
        warnings: []
      }))

      const res = await refreshSsisMetadata({
        session: {
          resolvePackageTarget: () => ({
            packageId: 'pkg-1',
            canonicalRoot: '/ws',
            canonicalPath: '/ws/Pkg.dtsx',
            targetServerVersion: 'SQLServer2022'
          }),
          invokeBackend: backendInvoke
        } as unknown as SsisStudioSessionService,
        trust: { isTrusted: async () => true },
        hostMetadata: metadataClient
      }, { packageId: 'pkg-1', taskId: 't1', componentId: 'c1' })
      expect(res.ok).toBe(true)
      expect(localNetProvider.stageSnapshot).not.toHaveBeenCalled()

      await router.selectTarget('local:windows')
      expect(routed.supportsMetadataRefresh).toBe(true)
      const staged = await routed.stageSnapshot(Buffer.from('test'), { kind: 'package' })
      const aborted = await routed.request('ssisHost.stage.abort', { stageId: staged.stageId })
      expect(aborted.aborted).toBe(true)
      expect(abortStage).toHaveBeenCalledWith('stage-win', undefined)
    })
  })

  describe('P1-44: RemoteHostRegistry & LocalWindowsRemoteHostManager load dedupe, serialized persist, and smokeProfile', () => {
    it('deduplicates concurrent loads, refuses disk profile under smokeProfile, and refuses persisted executablePath under smokeProfile', async () => {
      const tmp = await makeTempDir('varia-p1-44-')
      const hostsFile = join(tmp, 'remote-hosts.json')
      const stateFile = join(tmp, 'local-remote-host.json')
      const hostId = randomUUID()
      const validFile = {
        version: 1,
        hosts: [{
          id: hostId,
          label: 'WinBox',
          host: '10.0.0.5',
          port: 47921,
          transport: 'ssh-tunnel',
          ssh: {
            sshHost: '10.0.0.5',
            sshPort: 22,
            identityFile: '/home/user/.ssh/id_ed25519',
            knownHostsFile: '/home/user/.ssh/known_hosts'
          },
          serverFingerprintSha256: 'a'.repeat(64),
          clientCertPem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
          caCertPem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
          clientThumbprintSha256: 'b'.repeat(64),
          encryptedPrivateKeyBase64: Buffer.from('enc').toString('base64'),
          certExpiresAtUtc: new Date(Date.now() + 86_400_000).toISOString(),
          pairedAtUtc: new Date().toISOString()
        }]
      }
      await writeFile(hostsFile, JSON.stringify(validFile), 'utf8')

      const cipher = {
        state: async () => ({ available: true }),
        encrypt: async (s: string) => Buffer.from(s, 'utf8'),
        decrypt: async (b: Buffer) => ({ text: b.toString('utf8'), reEncrypt: false })
      }

      // Normal mode: concurrent load() calls share single in-flight read and populate records cleanly
      const normalRegistry = new RemoteHostRegistry({ filePath: hostsFile, cipher })
      await Promise.all([normalRegistry.load(), normalRegistry.load(), normalRegistry.load()])
      expect(normalRegistry.getProfileView(hostId)?.label).toBe('WinBox')

      // Smoke profile mode: refuses reading persisted profile paths on disk
      const smokeRegistry = new RemoteHostRegistry({ filePath: hostsFile, smokeProfile: tmp, cipher })
      await smokeRegistry.load()
      expect(smokeRegistry.getProfileView(hostId)).toBeUndefined()

      // LocalWindowsRemoteHostManager under smokeProfile refuses persisted executablePath
      await writeFile(stateFile, JSON.stringify({
        version: 1,
        executablePath: 'C:\\Program Files\\Varia\\Varia.SsisRemoteHost.exe',
        enabled: true
      }), 'utf8')
      const mgr = new LocalWindowsRemoteHostManager({
        platform: 'win32',
        dataDir: tmp,
        stateFilePath: stateFile,
        smokeProfile: tmp,
        defaultExecutablePaths: []
      })
      const status = await mgr.getStatus()
      expect(status.executablePath).toBeUndefined()
    })
  })

  describe('P1-45: HybridExecutionCoordinator fail-closed malformed leaf & concurrent bounded stop', () => {
    it('calls completeHybridLeaf({ ok: false }) on schema-rejected hybridLeafRequest events and bounds remote stop', async () => {
      let runOnEvent: ((evt: unknown) => void) | undefined
      let resolveLocalRun!: () => void
      const completeHybridLeaf = vi.fn(async () => ({ accepted: true }))
      const localStop = vi.fn(async ({ runId }: { runId: string }) => {
        resolveLocalRun?.()
        return { runId, stopped: true, found: true }
      })
      const remoteStop = vi.fn(() => new Promise<{ runId: string; stopped: boolean; found: boolean }>(() => {}))

      const localProvider = {
        ...makeMockProvider('local:cross-platform', {
          kind: 'localCrossPlatform',
          runExecution: vi.fn((_params, opts) => {
            runOnEvent = opts?.onEvent
            return new Promise<Awaited<ReturnType<ISsisExecutionProvider['runExecution']>>>(res => {
              resolveLocalRun = () => res({
                ok: false,
                status: 'cancelled',
                elapsedMs: 5,
                ssisHostPid: 100,
                errorCount: 0,
                warningCount: 0,
                droppedEvents: 0,
                skippedExecutableIds: [],
                message: 'Canceled'
              })
            })
          }),
          stopExecution: localStop
        }),
        completeHybridLeaf
      } as unknown as HybridLocalProviderLike

      const remoteProvider = makeMockProvider('remote:win-1', {
        runExecution: vi.fn(() => new Promise<Awaited<ReturnType<ISsisExecutionProvider['runExecution']>>>(() => {})),
        stopExecution: remoteStop
      })

      const coordinator = new HybridExecutionCoordinator(localProvider, remoteProvider, {
        remoteStopTimeoutMs: 100,
        leafShutdownGraceMs: 100
      })

      const runPromise = coordinator.runExecution({
        trusted: true,
        runId: 'run-hybrid-1',
        kind: 'package',
        scope: 'package',
        packageXmlBase64: Buffer.from('<DTS:Executable/>').toString('base64'),
        hybridMode: {
          remoteHostLabel: 'WinHost',
          remoteTargetNodeIds: ['{LEAF-1}']
        }
      })

      await vi.waitFor(() => expect(runOnEvent).toBeDefined())

      // Emit a schema-invalid hybridLeafRequest (empty executableId) and verify coordinator fails closed via completeHybridLeaf({ ok: false })
      runOnEvent?.({
        type: 'execution.hybridLeafRequest',
        runId: 'run-hybrid-1',
        proxyCallId: 'leaf-bad-1',
        executableId: ''
      })
      await vi.waitFor(() => {
        expect(completeHybridLeaf).toHaveBeenCalledWith(expect.objectContaining({
          runId: 'run-hybrid-1',
          proxyCallId: 'leaf-bad-1',
          ok: false
        }), expect.anything())
      })

      // Now dispatch a VALID hybridLeafRequest so an active remote leaf is running with a hung stopExecution
      runOnEvent?.({
        type: 'execution.hybridLeafRequest',
        runId: 'run-hybrid-1',
        proxyCallId: 'leaf-live-1',
        executableId: '{LEAF-1}',
        executableName: 'Script Task 1',
        creationName: 'Microsoft.ScriptTask'
      })
      await vi.waitFor(() => expect(remoteProvider.runExecution).toHaveBeenCalledTimes(1))

      // Both stopExecution() and runPromise (via cancelAndDrainRemoteLeaves) MUST settle within bounded timeout!
      const t0 = Date.now()
      const stopRes = await coordinator.stopExecution({ runId: 'run-hybrid-1' })
      await runPromise
      const elapsed = Date.now() - t0
      expect(stopRes.stopped).toBe(true)
      expect(localStop).toHaveBeenCalledTimes(1)
      expect(remoteStop).toHaveBeenCalled()
      expect(elapsed).toBeLessThan(2000)
    })
  })

  describe('P2-22: resolveContainedChild fast path, .. prefix filenames, symlink cycle guard, cache eviction, zero sync fs/zlib', () => {
    it('resolveContainedChild uses single lstat without realpath for regular children and enforces rejectSymlinks', async () => {
      const tmp = await makeTempDir('varia-p2-22-child-')
      const root = await canonicalizeWorkspaceRoot(tmp)
      const filePath = join(root, '..notes.cs')
      await writeFile(filePath, 'public class Notes {}', 'utf8')

      const realpathSpy = vi.fn(async () => { throw new Error('realpath must not run for regular child') })
      const child = await resolveContainedChild(root, root, '..notes.cs', { realpath: realpathSpy })
      expect(child.isFile).toBe(true)
      expect(child.isSymbolicLink).toBe(false)
      expect(child.canonicalPath).toBe(filePath)
      expect(realpathSpy).not.toHaveBeenCalled()

      await expect(resolveContainedChild(root, root, 'link.cs', {
        lstat: async () => ({ isSymbolicLink: () => true, isDirectory: () => false })
      }, { rejectSymlinks: true })).rejects.toThrow(SsisPathViolationError)
    })

    it('SsisScriptEditorHost accepts ..notes.cs inside script folder and guards symlink cycles', async () => {
      const tmp = await makeTempDir('varia-p2-22-script-')
      const root = await canonicalizeWorkspaceRoot(tmp)
      const scriptDir = join(root, 'Scripts', 'MyScript')
      await mkdir(scriptDir, { recursive: true })
      await writeFile(join(scriptDir, '..notes.cs'), 'public class Notes {}', 'utf8')
      await writeFile(join(scriptDir, 'ScriptMain.cs'), 'public class ScriptMain {}', 'utf8')
      const dtprojPath = join(root, 'Proj.dtproj')
      await writeFile(dtprojPath, '<Project/>', 'utf8')

      const subDir = join(scriptDir, 'sub')
      await mkdir(subDir, { recursive: true })
      await writeFile(join(subDir, 'Helper.cs'), 'public class Helper {}', 'utf8')
      try {
        await symlink(subDir, join(subDir, 'loop'), process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        // Unprivileged sandbox may forbid symlinks; ..notes.cs assertion still runs.
      }

      const registry = new SsisWorkspaceRegistry()
      const handle = await registry.registerCreatedHandle('project', root, 'Proj.dtproj')

      const openedFiles: string[] = []
      const host = new SsisScriptEditorHost({
        scriptLang: {
          state: { status: 'idle', pid: null, generation: 0, restartCount: 0, lastError: null, sessionCount: 0 } as unknown as ReturnType<SsisScriptEditorHost['getLangHostState']>,
          request: vi.fn(async (_method: string, params: { files?: Array<{ relativePath: string }> }) => {
            if (params.files) openedFiles.push(...params.files.map(f => f.relativePath))
            return { sessionId: 'sess-1', version: 1, referenceCount: 0, referenceNames: [] }
          }) as unknown as ConstructorParameters<typeof SsisScriptEditorHost>[0]['scriptLang']['request']
        },
        registry,
        trust: { isTrusted: async () => true }
      })

      const session = await host.openScript({ projectId: handle.id, sourcePath: 'Scripts/MyScript' })
      expect(session.files.map(f => f.relativePath)).toContain('..notes.cs')
      expect(openedFiles).toContain('..notes.cs')
    })

    it('SsisDeployCoordinator prunes evicted .varia/script-cache/<memoKey> directory on disk', async () => {
      const tmp = await makeTempDir('varia-p2-22-cache-')
      const root = await canonicalizeWorkspaceRoot(tmp)
      const firstMemo = '0'.repeat(64)
      const firstDir = join(root, '.varia', 'script-cache', firstMemo)
      await mkdir(firstDir, { recursive: true })
      await writeFile(join(firstDir, 'Script.dll'), 'dll', 'utf8')

      const coordinator = new SsisDeployCoordinator({
        session: {} as unknown as SsisStudioSessionService
      })
      const remember = (coordinator as unknown as {
        rememberScriptBuild: (rec: {
          canonicalRoot: string
          memoKey: string
          tier: 'TierA'
          assemblyPath: string
          assemblyName: string
        }) => void
      }).rememberScriptBuild.bind(coordinator)

      for (let i = 0; i < 65; i++) {
        const memoKey = i.toString(16).padStart(64, '0')
        remember({
          canonicalRoot: root,
          memoKey,
          tier: 'TierA',
          assemblyPath: join(root, '.varia', 'script-cache', memoKey, 'Script.dll'),
          assemblyName: 'Script'
        })
      }

      await vi.waitFor(async () => {
        await expect(access(firstDir)).rejects.toThrow()
      })
    })

    it('contains zero sync gzipSync/existsSync/statSync calls in src/main/ssis-studio/*.ts', async () => {
      const dir = resolve('src/main/ssis-studio')
      const files = (await readdir(dir)).filter(f => f.endsWith('.ts'))
      for (const file of files) {
        const text = await readFile(join(dir, file), 'utf8')
        expect(text, `${file} should not use gzipSync/existsSync/statSync`).not.toMatch(/\b(?:gzipSync|existsSync|statSync)\b/)
      }
    })
  })

  describe('P2-28: External sibling blueprints, shared materializeProjectStream, fail-closed portability trust', () => {
    it('uses target.canonicalRoot for external sibling projects in blueprint operations', async () => {
      const solutionRoot = process.platform === 'win32' ? 'C:\\repo\\SolutionA' : '/repo/SolutionA'
      const externalRoot = process.platform === 'win32' ? 'C:\\repo\\ExternalSibling' : '/repo/ExternalSibling'
      const externalPkg = join(externalRoot, 'ExtPkg.dtsx')
      const invokeBackend = vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === 'ssisStudio.blueprints.list') {
          return {
            blueprints: params.rootPath === externalRoot
              ? [{ name: 'ExtBP', kind: 'controlFlow', version: '1.0.0', updatedAtUtc: '2026-01-01T00:00:00Z' }]
              : [{ name: 'SolBP', kind: 'controlFlow', version: '1.0.0', updatedAtUtc: '2026-01-01T00:00:00Z' }]
          }
        }
        if (method === 'ssisStudio.blueprints.get') {
          if (params.rootPath !== externalRoot) throw new Error('Not found')
          return { blueprint: { name: 'ExtBP' } }
        }
        if (method === 'ssisStudio.blueprints.delete') {
          return { deleted: params.rootPath === externalRoot }
        }
        if (method === 'ssisStudio.blueprints.checkUpdates') {
          return { instances: [{ instanceId: `inst-${String(params.rootPath)}` }] }
        }
        return { saved: true }
      })

      const session = {
        getWorkspace: async () => ({
          kind: 'solution',
          projects: [
            { id: 'proj-in', state: 'loaded', isExternal: false, packages: [] },
            { id: 'proj-ext', state: 'loaded', isExternal: true, packages: [{ id: 'pkg-ext', name: 'ExtPkg.dtsx' }] }
          ]
        }),
        resolveConnectionProject: (id: string) => ({
          canonicalRoot: id === 'proj-ext' ? externalRoot : solutionRoot,
          canonicalPath: id === 'proj-ext' ? join(externalRoot, 'Ext.dtproj') : join(solutionRoot, 'Sol.dtproj'),
          isStandalone: false,
          targetServerVersion: 'SQLServer2022'
        }),
        resolvePackageTarget: () => ({
          packageId: 'pkg-ext',
          projectId: 'proj-ext',
          canonicalRoot: externalRoot,
          canonicalPath: externalPkg
        }),
        invokeBackend
      } as unknown as SsisStudioSessionService

      await saveSsisBlueprint(session, {
        packageId: 'pkg-ext',
        kind: 'controlFlow',
        name: 'ExtBP',
        selectedIds: ['t1']
      })
      expect(invokeBackend).toHaveBeenCalledWith('ssisStudio.blueprints.save', expect.objectContaining({
        rootPath: externalRoot,
        packagePath: externalPkg
      }))

      await instantiateSsisBlueprint(session, {
        packageId: 'pkg-ext',
        blueprintName: 'ExtBP',
        dropX: 10,
        dropY: 20
      })
      expect(invokeBackend).toHaveBeenCalledWith('ssisStudio.blueprints.instantiate', expect.objectContaining({
        rootPath: externalRoot,
        packagePath: externalPkg
      }))

      const listed = await listSsisBlueprints(session)
      expect(listed.blueprints.map(b => b.name)).toEqual(['SolBP', 'ExtBP'])

      const fetched = await getSsisBlueprint(session, 'ExtBP')
      expect((fetched as unknown as { blueprint: { name: string } }).blueprint.name).toBe('ExtBP')

      const checked = await checkSsisBlueprintUpdates(session)
      expect(checked.instances).toHaveLength(1)
      expect(invokeBackend).toHaveBeenCalledWith('ssisStudio.blueprints.checkUpdates', expect.objectContaining({
        rootPath: externalRoot
      }))

      const deleted = await deleteSsisBlueprint(session, { name: 'ExtBP' })
      expect(deleted.deleted).toBe(true)
    })

    it('materializeProjectStream verifies SHA-256 and sends abort:true on mid-stream error', async () => {
      const invokeBackend = vi.fn(async (_method: string, params: { chunkIndex: number; abort?: boolean }) => {
        if (params.abort) return { dataBase64: '' }
        if (params.chunkIndex === 0) return { dataBase64: Buffer.from('chunk0').toString('base64') }
        throw new Error('Chunk read failure')
      }) as unknown as SsisStudioSessionService['invokeBackend']

      await expect(materializeProjectStream(invokeBackend, {
        totalBytes: 12,
        sha256: 'a'.repeat(64),
        chunked: true,
        streamId: 'stream-1',
        chunkCount: 2
      })).rejects.toThrow('Chunk read failure')

      expect(invokeBackend).toHaveBeenCalledWith('ssisStudio.diagnostics.readValidationProjectStreamChunk', {
        streamId: 'stream-1',
        chunkIndex: 0,
        abort: true
      })

      await expect(materializeProjectStream(invokeBackend, {
        totalBytes: 5,
        sha256: '0'.repeat(64),
        chunked: false,
        ispacBase64: Buffer.from('hello').toString('base64')
      })).rejects.toThrow(/integrity verification failed/i)
    })

    it('SsisPortabilityService.applyTierBMigration fails closed when deps.trust is omitted', async () => {
      const tmp = await makeTempDir('varia-p2-28-trust-')
      const portability = new SsisPortabilityService({
        session: {
          resolveConnectionProject: () => ({ canonicalRoot: tmp }) as ReturnType<SsisStudioSessionService['resolveConnectionProject']>,
          resolvePackageTarget: vi.fn(),
          invokeBackend: vi.fn()
        },
        router: new SsisExecutionRouter()
      })

      await expect(portability.applyTierBMigration({
        projectId: randomUUID(),
        sourcePath: 'Scripts/MyScript',
        previewToken: 'a'.repeat(32)
      })).rejects.toThrow(SsisPortabilityUntrustedError)
    })
  })

  describe('P2-33: Script build cancel IPC and buildIspac cancel hook linkage', () => {
    it('routes varia:ssis-studio-script-build-cancel to ScriptBuildRunner.cancel(buildId)', async () => {
      const { ipcMain, invoke } = makeIpcHarness()
      const cancelSpy = vi.fn(async () => true)
      const host = new SsisScriptEditorHost({
        scriptLang: { state: {} as never, request: vi.fn() as never },
        registry: { get: () => undefined },
        trust: { isTrusted: async () => true },
        buildRunner: {
          runTierABuild: vi.fn(),
          cancel: cancelSpy
        }
      })

      registerSsisScriptLangIpc({ ipcMain, trusted: () => true, host })

      const buildId = randomUUID()
      const res = await invoke<{ ok: boolean; value?: { buildId: string; cancelled: boolean } }>(
        'varia:ssis-studio-script-build-cancel',
        { buildId }
      )
      expect(res.ok).toBe(true)
      expect(res.value).toEqual({ buildId, cancelled: true })
      expect(cancelSpy).toHaveBeenCalledWith(buildId)

      const bad = await invoke<{ ok: boolean }>('varia:ssis-studio-script-build-cancel', { buildId: 'not-a-uuid' })
      expect(bad.ok).toBe(false)
    })

    it('links buildIspac script builds to session.cancel(requestId)', async () => {
      const tmp = await makeTempDir('varia-p2-33-deploy-')
      const root = await canonicalizeWorkspaceRoot(tmp)
      const scriptDir = join(root, 'Scripts', 'S1')
      await mkdir(scriptDir, { recursive: true })
      await writeFile(join(scriptDir, 'ScriptMain.cs'), 'public class ScriptMain {}', 'utf8')
      const pkgPath = join(root, 'Pkg.dtsx')
      await writeFile(pkgPath, '<DTS:Executable/>', 'utf8')
      const dtprojPath = join(root, 'Proj.dtproj')
      await writeFile(dtprojPath, '<Project/>', 'utf8')

      const cancelledBuildIds: string[] = []
      const cancelHooks = new Map<string, Set<() => void>>()
      const requestId = randomUUID()

      let releaseBuild!: () => void
      const coordinator = new SsisDeployCoordinator({
        session: {
          resolveConnectionProject: () => ({
            solutionSessionId: 'sol-1',
            projectId: 'proj-1',
            projectName: 'Proj',
            projectKey: 'Proj',
            canonicalRoot: root,
            canonicalPath: dtprojPath,
            isStandalone: false,
            targetServerVersion: 'SQLServer2022',
            packages: [{ id: 'pkg-1', name: 'Pkg.dtsx', relativePath: 'Pkg.dtsx' }]
          }),
          invokeBackend: vi.fn(async (method: string) => {
            if (method === 'ssisStudio.scripts.inspect') {
              return {
                scripts: [{
                  targetId: 't1',
                  displayName: 'S1',
                  externalized: true,
                  isLinked: false,
                  tier: 'tierA',
                  sourcePath: 'Scripts/S1',
                  vstaProjectName: 'ST_1'
                }]
              }
            }
            if (method === 'ssisStudio.scripts.stageTierA') {
              return {
                stagingDir: join(root, '.varia'),
                projectFilePath: join(root, '.varia', 'S1.csproj'),
                nuGetConfigPath: join(root, '.varia', 'NuGet.config'),
                outputDir: join(root, '.varia'),
                vstaProjectName: 'ST_1',
                missingReferences: []
              }
            }
            return {}
          }),
          isRequestCancelled: () => false,
          registerCancelHook: (id: string, fn: () => void) => {
            const set = cancelHooks.get(id) ?? new Set()
            set.add(fn)
            cancelHooks.set(id, set)
            return () => { set.delete(fn) }
          }
        } as unknown as SsisStudioSessionService,
        trust: { isTrusted: async () => true },
        buildRunner: {
          runTierABuild: vi.fn(async req => {
            await new Promise<void>(r => { releaseBuild = r })
            return {
              ok: false,
              buildId: req.buildId,
              code: 'BUILD_CANCELLED' as const,
              error: 'Canceled',
              cancelled: true,
              durationMs: 1,
              stdout: '',
              stderr: '',
              outputTruncated: false,
              diagnostics: []
            }
          }),
          cancel: vi.fn(async id => {
            cancelledBuildIds.push(id)
            releaseBuild?.()
            return true
          })
        }
      })

      const buildPromise = coordinator.buildIspac({ projectId: 'proj-1', requestId })
      try {
        await vi.waitFor(() => {
          expect((cancelHooks.get(requestId)?.size ?? 0)).toBeGreaterThan(0)
        }, { timeout: 10_000 })
      } finally {
        for (const hook of cancelHooks.get(requestId) ?? []) hook()
      }

      await expect(buildPromise).rejects.toThrow(/Canceled/i)
      expect(cancelledBuildIds).toHaveLength(1)
    })
  })

  describe('Wave 2 ExecuteSqlEditor handoff: optional initialSql on SQL Workbench bridge', () => {
    it('validates and forwards optional initialSql onto SsisSqlWorkbenchBridgePlan', async () => {
      const projectId = randomUUID()
      const parsed = ssisOpenInSqlWorkbenchSchema.parse({
        projectId,
        scope: 'project',
        connectionManagerId: 'proj:1',
        initialSql: 'SELECT 1 AS ok'
      })
      expect(parsed.initialSql).toBe('SELECT 1 AS ok')

      expect(() => ssisOpenInSqlWorkbenchSchema.parse({
        projectId,
        scope: 'project',
        connectionManagerId: 'proj:1',
        initialSql: 'x'.repeat(1_000_001)
      })).toThrow()

      const connections = new SsisConnectionsService({
        session: {
          resolveConnectionProject: () => ({
            solutionSessionId: 'sol-1',
            projectId,
            projectName: 'Proj',
            projectKey: 'Proj',
            canonicalRoot: '/ws',
            canonicalPath: '/ws/Proj.dtproj',
            isStandalone: false,
            packages: []
          }),
          refreshProjectSummary: vi.fn(async () => {})
        },
        backend: {
          request: vi.fn(async () => ({
            connections: [{
              scope: 'project',
              dtsId: '{11111111-1111-1111-1111-111111111111}',
              name: 'AppDb',
              creationName: 'OLEDB',
              delayValidation: false,
              retainSameConnection: false,
              sanitizedConnectionString: 'Data Source=sql01;Initial Catalog=Analytics;Provider=MSOLEDBSQL.1;Integrated Security=SSPI;',
              hasPassword: false,
              secretSlotOwnerId: 'slot-1',
              propertyExpressions: []
            }]
          })) as unknown as ConstructorParameters<typeof SsisConnectionsService>[0]['backend']['request'],
          cancel: vi.fn()
        },
        trust: { isTrusted: async () => true }
      })

      const listed = await connections.listConnections(projectId)
      const plan = await connections.openInSqlWorkbench({
        projectId,
        scope: 'project',
        connectionManagerId: listed[0].id,
        initialSql: 'SELECT TOP 10 * FROM dbo.Orders'
      })
      expect(plan.initialSql).toBe('SELECT TOP 10 * FROM dbo.Orders')
      expect(plan.server).toBe('sql01')
      expect(plan.database).toBe('Analytics')
    })
  })

  describe('Round 1 adversarial review regression coverage', () => {
    it('#1 P0-12: falls back to host.stop() when pinned provider lacks restart(), and pins targetId across start() awaits', async () => {
      let resolveRunA!: () => void
      const providerA = makeMockProvider('remote:no-restart', {
        restart: undefined,
        runExecution: vi.fn(() => new Promise<Awaited<ReturnType<ISsisExecutionProvider['runExecution']>>>(res => {
          resolveRunA = () => res({
            ok: false,
            status: 'cancelled',
            elapsedMs: 1,
            ssisHostPid: 1,
            errorCount: 0,
            warningCount: 0,
            droppedEvents: 0,
            skippedExecutableIds: [],
            message: 'Stopped'
          })
        })),
        stopExecution: vi.fn(async () => { throw new Error('stop RPC failed') })
      })
      const providerB = makeMockProvider('local:windows')
      const router = new SsisExecutionRouter()
      router.register(providerA)
      router.register(providerB)
      await router.selectTarget('remote:no-restart')

      const routed = createRoutedSsisHostTransport(router)
      const client = new SsisHostExecutionClient({ host: routed, stopGraceMs: 20 })

      // SsisExecutionService.start() awaits readPackageXml; switch router to providerB DURING that await!
      const service = new SsisExecutionService({
        session: {
          resolvePackageTarget: () => ({
            packageId: 'pkg-race',
            canonicalRoot: '/ws',
            canonicalPath: '/ws/Pkg.dtsx',
            targetServerVersion: 'SQLServer2022'
          }),
          invokeBackend: vi.fn(async () => {
            await router.selectTarget('local:windows')
            return { packageName: 'Pkg', packageXml: '<DTS:Executable/>' }
          })
        } as unknown as ConstructorParameters<typeof SsisExecutionService>[0]['session'],
        trust: { isTrusted: async () => true },
        client,
        router,
        hostSupported: () => true
      })

      const started = await service.start({ packageId: 'pkg-race', scope: 'package' })
      expect(started.supported).toBe(true)
      if (!started.supported) return

      // Even though router switched to providerB during readPackageXml, run MUST dispatch on providerA!
      expect(providerA.runExecution).toHaveBeenCalledTimes(1)
      expect(providerB.runExecution).not.toHaveBeenCalled()

      // stop() fallback on providerA (which has no restart()) MUST invoke providerA.stop()!
      await client.stop(started.runId)
      resolveRunA()
      expect(providerA.stop).toHaveBeenCalledTimes(1)
      expect(providerB.stop).not.toHaveBeenCalled()
    })

    it('#2 P1-43: routes abortStage to original staging provider when refreshMetadata rejects after a mid-flight target switch', async () => {
      const abortStageA = vi.fn(async () => ({ stageId: 'stage-A', aborted: true }))
      const abortStageB = vi.fn(async () => ({ stageId: 'stage-A', aborted: true }))
      const router = new SsisExecutionRouter()

      const providerA = makeMockProvider('local:windows', {
        stageSnapshot: vi.fn(async () => ({ stageId: 'stage-A', generation: 1, bytes: 100, sha256: 'a'.repeat(64) })),
        abortStage: abortStageA,
        refreshMetadata: vi.fn(async () => {
          await router.selectTarget('remote:win-B')
          throw new Error('COM metadata failure')
        })
      })
      const providerB = makeMockProvider('remote:win-B', {
        abortStage: abortStageB,
        refreshMetadata: vi.fn()
      })
      router.register(providerA)
      router.register(providerB)
      await router.selectTarget('local:windows')

      const routed = createRoutedSsisHostTransport(router)
      const metadataClient = new SsisHostMetadataClient({ host: routed, inlineThresholdBytes: 1 })
      const tmp = await makeTempDir('varia-p1-43-abort-')
      const pkgPath = join(tmp, 'Pkg.dtsx')
      await writeFile(pkgPath, '<DTS:Executable>payload-larger-than-1-byte</DTS:Executable>', 'utf8')

      await expect(metadataClient.refreshMetadata({
        trusted: true,
        canonicalPackagePath: pkgPath,
        taskId: 't1',
        componentId: 'c1'
      })).rejects.toThrow('COM metadata failure')

      expect(abortStageA).toHaveBeenCalledWith('stage-A', { generation: 1 })
      expect(abortStageB).not.toHaveBeenCalled()
    })

    it('#4 P1-39: fails closed on relative paths, preserves Windows drive on root-relative symlink targets, and trims root in resolveContainedChild', async () => {
      // Relative paths fail closed in verifyNoUnsafeSymlinksBeforeRealpath & pickLocalFile
      await expect(verifyNoUnsafeSymlinksBeforeRealpath('relative/link.dtsx', { platform: 'linux' }))
        .rejects.toThrow(SsisPathViolationError)

      const diff = new SsisDiffService({
        session: {} as unknown as SsisStudioSessionService,
        gitRunner: {} as unknown as GitDiffRunner,
        getWindow: () => null
      })
      await expect(diff.pickLocalFile('relative/Package.dtsx')).rejects.toThrow(SsisPathViolationError)

      // Windows root-relative symlink target: D:\work\link -> \other\link2 -> \\evil\share MUST preserve D:\!
      const seenPaths: string[] = []
      const links = new Map<string, string>([
        ['D:\\work\\link', '\\other\\link2'],
        ['D:\\other\\link2', '\\\\evil\\share\\secret']
      ])
      await expect(verifyNoUnsafeSymlinksBeforeRealpath('D:\\work\\link\\Pkg.dtsx', {
        platform: 'win32',
        lstat: async p => {
          seenPaths.push(p)
          return { isSymbolicLink: () => links.has(p), isDirectory: () => !links.has(p) }
        },
        readlink: async p => links.get(p)!
      })).rejects.toThrow(SsisPathViolationError)
      expect(seenPaths).toContain('D:\\other\\link2')

      // resolveContainedChild works with platform:'linux' and trailing slash on canonicalRoot
      const child = await resolveContainedChild('/ws/', '/ws/sub', 'Main.cs', {
        platform: 'linux',
        lstat: async () => ({ isSymbolicLink: () => false, isDirectory: () => false })
      })
      expect(child.canonicalPath).toBe('/ws/sub/Main.cs')
    })

    it('#5 P1-41: openRegisteredHandle does not destroy committed workspace if onWorkspaceChanged throws', async () => {
      const tmp = await makeTempDir('varia-p1-41-commit-')
      const projA = join(tmp, 'A.dtproj')
      await writeFile(projA, '<Project/>', 'utf8')
      const closeSpy = vi.fn(async () => ({ closed: true }))
      let shouldThrowEmit = true

      const vault = new SsisProjectVault(join(tmp, 'vault.json'), {
        state: async () => ({ available: true }),
        encrypt: async s => Buffer.from(s, 'utf8'),
        decrypt: async b => ({ text: b.toString('utf8'), reEncrypt: false })
      })
      const session = new SsisStudioSessionService({
        backend: {
          request: vi.fn(async (method: string) => {
            if (method === 'ssisStudio.openProject') {
              return {
                solutionSessionId: 'sol-committed',
                name: 'A',
                protectionLevel: 'DontSaveSensitive',
                requiresPassword: false,
                locked: false,
                packages: [],
                connectionManagers: [],
                externalScripts: [],
                variaLayouts: [],
                parameters: [],
                configurations: [],
                warnings: []
              }
            }
            if (method === 'ssisStudio.closeSolution') return closeSpy()
            return {}
          }) as unknown as ConstructorParameters<typeof SsisStudioSessionService>[0]['backend']['request'],
          cancel: vi.fn()
        },
        registry: new SsisWorkspaceRegistry(),
        trust: { isTrusted: async () => true, trust: async () => {}, revoke: async () => {} } as unknown as ConstructorParameters<typeof SsisStudioSessionService>[0]['trust'],
        vault,
        recent: {
          load: async () => {},
          list: () => [],
          add: async () => ({ id: 'r1', kind: 'project', name: 'A', displayLocation: 'tmp', pinned: false, lastOpenedAt: new Date().toISOString() }),
          get: () => undefined,
          setPinned: async () => null,
          remove: async () => false,
          onDidChange: () => () => {}
        } as unknown as ConstructorParameters<typeof SsisStudioSessionService>[0]['recent'],
        authorizeExternalProject: async () => false,
        onWorkspaceChanged: () => {
          if (shouldThrowEmit) {
            shouldThrowEmit = false
            throw new Error('UI listener failed')
          }
        }
      })

      await expect(session.openFromDialogPath(projA)).rejects.toThrow('UI listener failed')
      expect(closeSpy).not.toHaveBeenCalled()
      const ws = await session.getWorkspace()
      expect(ws.kind).toBe('project')
      expect(ws.name).toBe('A')
    })

    it('#6 P2-33: cancelling during async trust or staging prevents spawning dotnet and returns BUILD_CANCELLED', async () => {
      const tmp = await makeTempDir('varia-p2-33-precancel-')
      const root = await canonicalizeWorkspaceRoot(tmp)
      const stageDir = join(root, 'stage')
      await mkdir(stageDir, { recursive: true })
      const csproj = join(stageDir, 'S.csproj')
      const nuget = join(stageDir, 'NuGet.config')
      await writeFile(csproj, '<Project/>', 'utf8')
      await writeFile(nuget, '<configuration/>', 'utf8')

      let releaseTrust!: (v: boolean) => void
      const resolveSpawnSpy = vi.fn()
      const runner = new ScriptBuildRunner({
        isWorkspaceTrusted: () => new Promise<boolean>(res => { releaseTrust = res }),
        resolveSpawn: resolveSpawnSpy
      })
      const buildId = randomUUID()
      const runPromise = runner.runTierABuild({
        buildId,
        workspaceRoot: root,
        stagingDir: stageDir,
        projectFilePath: csproj,
        nuGetConfigPath: nuget,
        targetServerVersion: 'SQLServer2022'
      })
      const cancelled = await runner.cancel(buildId)
      expect(cancelled).toBe(true)
      releaseTrust(true)
      const outcome = await runPromise
      expect(outcome.ok).toBe(false)
      expect(outcome.code).toBe('BUILD_CANCELLED')
      expect(resolveSpawnSpy).not.toHaveBeenCalled()

      // SsisScriptEditorHost.cancelBuild during stageTierA prevents buildRunner from running
      const scriptDir = join(root, 'Scripts', 'S1')
      await mkdir(scriptDir, { recursive: true })
      await writeFile(join(scriptDir, 'ScriptMain.cs'), 'public class ScriptMain {}', 'utf8')
      await writeFile(join(root, 'Proj.dtproj'), '<Project/>', 'utf8')
      const registry = new SsisWorkspaceRegistry()
      const handle = await registry.registerCreatedHandle('project', root, 'Proj.dtproj')
      let releaseStage!: () => void
      const runTierASpy = vi.fn()
      const editorHost = new SsisScriptEditorHost({
        scriptLang: {
          state: { status: 'idle', pid: null, generation: 0, restartCount: 0, lastError: null, sessionCount: 0 } as unknown as ReturnType<SsisScriptEditorHost['getLangHostState']>,
          request: vi.fn(async () => ({ sessionId: 'sess-cancel', version: 1, referenceCount: 0, referenceNames: [] })) as unknown as ConstructorParameters<typeof SsisScriptEditorHost>[0]['scriptLang']['request']
        },
        registry,
        trust: { isTrusted: async () => true },
        buildRunner: { runTierABuild: runTierASpy, cancel: vi.fn(async () => false) },
        backend: {
          request: vi.fn(async (method: string) => {
            if (method === 'ssisStudio.scripts.discoverRefs') return { resolved: [] }
            await new Promise<void>(r => { releaseStage = r })
            return {
              stagingDir: stageDir,
              projectFilePath: csproj,
              nuGetConfigPath: nuget,
              outputDir: stageDir,
              vstaProjectName: 'ST_1',
              missingReferences: []
            }
          }) as unknown as NonNullable<ConstructorParameters<typeof SsisScriptEditorHost>[0]['backend']>['request']
        }
      })
      const opened = await editorHost.openScript({ projectId: handle.id, sourcePath: 'Scripts/S1' })
      const editorBuildId = randomUUID()
      const editorBuildPromise = editorHost.buildTierA({ sessionId: opened.sessionId, buildId: editorBuildId })
      await vi.waitFor(() => expect(releaseStage).toBeDefined())
      const cancelRes = await editorHost.cancelBuild({ buildId: editorBuildId })
      expect(cancelRes.cancelled).toBe(true)
      releaseStage()
      const editorOutcome = await editorBuildPromise
      expect(editorOutcome.ok).toBe(false)
      expect(editorOutcome.code).toBe('BUILD_CANCELLED')
      expect(runTierASpy).not.toHaveBeenCalled()
    })

    it('#7 P0-13: scrubDataViewers({ packageId }) tombstones active in-flight runs before their first viewer event arrives', () => {
      const service = new SsisExecutionService({
        session: {} as unknown as ConstructorParameters<typeof SsisExecutionService>[0]['session'],
        trust: { isTrusted: async () => true },
        client: {
          supported: true,
          getActiveRuns: () => [{
            runId: 'run-inflight-1',
            packageId: 'pkg-unloaded',
            packageName: 'Pkg',
            scope: 'package',
            status: 'running',
            targetBand: '16.0',
            startedAt: new Date().toISOString()
          }],
          getActiveForPackage: () => null
        } as unknown as ConstructorParameters<typeof SsisExecutionService>[0]['client']
      })

      // Unload happens BEFORE any viewerMeta/viewerBatch has arrived for run-inflight-1
      service.scrubDataViewers({ packageId: 'pkg-unloaded' })

      // Late first events for run-inflight-1 MUST be dropped!
      service.recordExecutionEvent({
        type: 'viewerMeta',
        runId: 'run-inflight-1',
        packageId: 'pkg-unloaded',
        viewerId: 'dv-late',
        taskId: 't1',
        pathId: 'p1',
        pathName: 'Path1',
        iterationIndex: 0,
        columns: [{ name: 'Secret', lineageId: '1', dataType: 'DT_WSTR' }],
        optimizedOutCount: 0,
        columnsTruncated: false,
        paused: false
      })
      service.recordExecutionEvent({
        type: 'viewerBatch',
        runId: 'run-inflight-1',
        packageId: 'pkg-unloaded',
        viewerId: 'dv-late',
        seq: 1,
        iterationIndex: 0,
        bufferIndex: 0,
        rows: [['SSN-123']],
        totalRowsSeen: 1,
        rowsSampled: 1,
        truncatedCells: 0,
        rowsCapped: false,
        bytesCapped: false,
        paused: false,
        endOfRowset: false
      })
      expect(service.viewerBuffers.getBuffer('run-inflight-1', 'dv-late')).toBeUndefined()
    })

    it('#8 P1-40: ssisHostSpawnSpec scrubs process.env by default when options.env is omitted', () => {
      vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'leaked-secret')
      try {
        const spec = ssisHostSpawnSpec({
          packaged: false,
          root: 'C:\\repo',
          resourcesPath: 'C:\\repo\\resources',
          platform: 'win32',
          smokeTest: false
        })
        expect(spec?.env).toBeDefined()
        expect(spec?.env?.AWS_SECRET_ACCESS_KEY).toBeUndefined()
      } finally {
        vi.unstubAllEnvs()
      }
    })

    it('#9 P1-44: LocalWindowsRemoteHostManager quarantines corrupt stateFilePath and skips disk I/O under smokeProfile', async () => {
      const tmp = await makeTempDir('varia-p1-44-quarantine-')
      const corruptState = join(tmp, 'local-remote-host.json')
      await writeFile(corruptState, '{not-valid-json!!!', 'utf8')

      const mgr = new LocalWindowsRemoteHostManager({
        platform: 'win32',
        dataDir: tmp,
        stateFilePath: corruptState,
        defaultExecutablePaths: []
      })
      await mgr.getStatus()
      const entries = await readdir(tmp)
      expect(entries).not.toContain('local-remote-host.json')
      expect(entries.some(f => f.startsWith('local-remote-host.json.invalid-'))).toBe(true)

      // Under smokeProfile, neither reads nor writes stateFilePath
      const smokeState = join(tmp, 'smoke-state.json')
      await writeFile(smokeState, JSON.stringify({ version: 1, enabled: true, executablePath: 'C:\\x\\Varia.SsisRemoteHost.exe' }), 'utf8')
      const smokeMgr = new LocalWindowsRemoteHostManager({
        platform: 'win32',
        dataDir: tmp,
        stateFilePath: smokeState,
        smokeProfile: tmp,
        defaultExecutablePaths: []
      })
      const smokeStatus = await smokeMgr.getStatus()
      expect(smokeStatus.executablePath).toBeUndefined()
    })

    it('#10 P2-28: listSsisBlueprints rethrows when every root fails instead of silently returning []', async () => {
      const rootA = process.platform === 'win32' ? 'C:\\repo\\A' : '/repo/A'
      const rootB = process.platform === 'win32' ? 'C:\\repo\\B' : '/repo/B'
      const session = {
        getWorkspace: async () => ({
          kind: 'solution',
          projects: [
            { id: 'pA', state: 'loaded', isExternal: false, packages: [] },
            { id: 'pB', state: 'loaded', isExternal: true, packages: [] }
          ]
        }),
        resolveConnectionProject: (id: string) => ({
          canonicalRoot: id === 'pA' ? rootA : rootB,
          canonicalPath: join(id === 'pA' ? rootA : rootB, `${id}.dtproj`),
          isStandalone: false
        }),
        invokeBackend: vi.fn(async () => { throw new Error('Backend offline') })
      } as unknown as SsisStudioSessionService

      await expect(listSsisBlueprints(session)).rejects.toThrow('Backend offline')
    })
  })
})
