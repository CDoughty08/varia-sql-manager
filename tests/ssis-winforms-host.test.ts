import { gunzipSync } from 'node:zlib'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FrameKind, FrameParser } from '../src/shared/ipc/wire/frames'
import { ssisOpenWinFormsSchema, type SsisWinFormsActiveSession } from '../src/shared/ssis-studio/winforms'
import { BackendConnection } from '../src/main/backend/connection'
import { SsisHostSupervisor, WinFormsModalCoordinator, type SsisHostSpawnSpec } from '../src/main/ssis-host'
import { SsisExecutionRouter, type ISsisExecutionProvider } from '../src/main/ssis-studio/execution-router'
import { SsisUntrustedWorkspaceError, SsisWinFormsService } from '../src/main/ssis-studio/winforms'

const mockScript = resolve('tests/fixtures/ssis-host-mock.mjs')

function mockSpec(mode = 'ok', arg?: string): SsisHostSpawnSpec {
  return {
    command: process.execPath,
    args: ['--disable-warning=ExperimentalWarning', mockScript, mode, ...(arg === undefined ? [] : [arg])],
    cwd: process.cwd(),
    packaged: false
  }
}

const supervisors: SsisHostSupervisor[] = []
function track(supervisor: SsisHostSupervisor): SsisHostSupervisor {
  supervisors.push(supervisor)
  return supervisor
}

afterEach(async () => {
  await Promise.all(supervisors.splice(0).map(s => s.stop()))
  vi.restoreAllMocks()
})

describe('Windows WinForms Host Orchestration (Node mock sidecar)', () => {
  it('enforces Workspace Trust (SSIS_UNTRUSTED_WORKSPACE) BEFORE touching Varia.SsisHost or backend XML', async () => {
    const probeSpy = vi.fn()
    const invokeBackend = vi.fn()
    const coordinator = new WinFormsModalCoordinator({
      host: {
        supported: true,
        probe: probeSpy,
        stageSnapshot: vi.fn(),
        openWinForms: vi.fn(),
        bringWinFormsToFront: vi.fn(),
        stop: vi.fn()
      }
    })
    const service = new SsisWinFormsService({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-1',
          projectId: 'proj-1',
          projectKey: 'proj-key',
          solutionSessionId: 'sol-1',
          canonicalRoot: 'C:\\untrusted-repo',
          canonicalPath: 'C:\\untrusted-repo\\Load.dtsx',
          relativePath: 'Load.dtsx',
          targetServerVersion: 'SQLServer2022'
        }),
        invokeBackend,
        updatePackageMetadata: vi.fn()
      },
      trust: { isTrusted: async () => false },
      coordinator,
      hostSupported: () => true
    })

    await expect(service.open({
      packageId: 'pkg-1',
      targetKind: 'task',
      taskId: '{11111111-1111-1111-1111-111111111111}',
      taskName: 'Execute SQL Task',
      targetTypeLabel: 'Execute SQL Task'
    })).rejects.toMatchObject({ code: 'SSIS_UNTRUSTED_WORKSPACE' })

    expect(probeSpy).not.toHaveBeenCalled()
    expect(invokeBackend).not.toHaveBeenCalled()
    expect(coordinator.activeSession).toBeNull()
  })

  it('returns clean structured { supported: false } on non-Windows and when local SSIS runtime is absent', async () => {
    // 1. Non-Windows platform: zero spawn, clean { supported: false, reason: 'windows-only' }
    for (const platform of ['linux', 'darwin'] as const) {
      const host = track(new SsisHostSupervisor(undefined, { platform }))
      const sessions: (SsisWinFormsActiveSession | null)[] = []
      const coordinator = new WinFormsModalCoordinator({ host, onSessionChanged: s => sessions.push(s) })
      const service = new SsisWinFormsService({
        session: {
          resolvePackageTarget: () => ({
            packageId: 'pkg-1',
            canonicalRoot: '/workspace',
            canonicalPath: '/workspace/Load.dtsx',
            relativePath: 'Load.dtsx'
          }),
          invokeBackend: vi.fn(),
          updatePackageMetadata: vi.fn()
        },
        trust: { isTrusted: async () => true },
        coordinator,
        hostSupported: () => host.supported
      })

      const res = await service.open({
        packageId: 'pkg-1',
        targetKind: 'task',
        taskName: 'Execute SQL Task',
        targetTypeLabel: 'Execute SQL Task'
      })
      expect(res.supported).toBe(false)
      if (!res.supported) expect(res.reason).toBe('windows-only')
      expect(sessions).toEqual([])
      expect(coordinator.activeSession).toBeNull()
    }

    // 2. Windows without local SSIS runtime (no installed 15.0/16.0/17.0 bands)
    const noBandsHost = track(new SsisHostSupervisor(mockSpec('no-bands'), { platform: 'win32' }))
    const coordinator = new WinFormsModalCoordinator({ host: noBandsHost })
    const res = await coordinator.open({
      packageId: 'pkg-1',
      packageName: 'Load.dtsx',
      targetKind: 'task',
      targetName: 'Execute SQL Task',
      targetTypeLabel: 'Execute SQL Task',
      targetBand: '16.0',
      taskName: 'Execute SQL Task',
      packageXml: '<DTS:Executable />',
      applyUpdatedXml: async () => ({})
    })
    expect(res.supported).toBe(false)
    if (!res.supported) expect(res.reason).toBe('runtime-missing')
    expect(coordinator.activeSession).toBeNull()
  })

  it('rounds-trips OK via chunked stage RPC, zeroes sensitive response frames, and leaves XML untouched on Cancel', async () => {
    const okHost = track(new SsisHostSupervisor(mockSpec('ok'), { platform: 'win32' }))
    const stageSpy = vi.spyOn(okHost, 'stageSnapshot')
    const capturedResponses: Uint8Array[] = []
    const origPush = FrameParser.prototype.push
    const pushSpy = vi.spyOn(FrameParser.prototype, 'push').mockImplementation(function (this: FrameParser, chunk: Uint8Array) {
      const frames = origPush.call(this, chunk)
      for (const frame of frames) {
        if (!frame.oversize && frame.kind === FrameKind.RESPONSE) capturedResponses.push(frame.body)
      }
      return frames
    })

    const sessions: (SsisWinFormsActiveSession | null)[] = []
    // Force chunked stage RPC by setting a low inline threshold to exercise PR 1C's ssisHost.stage.* path!
    const coordinator = new WinFormsModalCoordinator({
      host: okHost,
      inlineThresholdBytes: 16,
      onSessionChanged: s => sessions.push(s)
    })

    const appliedXmls: string[] = []
    const updateMeta = vi.fn()
    const invokeBackend = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'ssisStudio.readPackageXml') {
        return {
          packageName: 'OrdersLoad',
          protectionLevel: 'DontSaveSensitive',
          cleanGitMode: true,
          packageXml: '<DTS:Executable DTS:ObjectName="OrdersLoad"></DTS:Executable>'
        }
      }
      if (method === 'ssisStudio.applyPackageXml') {
        appliedXmls.push(String(params.packageXml ?? ''))
        return { saved: true, executableCount: 3, protectionLevel: 'DontSaveSensitive' }
      }
      throw new Error(`Unexpected backend method: ${method}`)
    })

    const service = new SsisWinFormsService({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-orders',
          projectId: 'proj-1',
          projectKey: 'proj-key',
          solutionSessionId: 'sol-1',
          canonicalRoot: 'C:\\trusted',
          canonicalPath: 'C:\\trusted\\OrdersLoad.dtsx',
          relativePath: 'OrdersLoad.dtsx',
          targetServerVersion: 'SQLServer2022'
        }),
        invokeBackend: invokeBackend as never,
        updatePackageMetadata: updateMeta
      },
      trust: { isTrusted: async () => true },
      coordinator,
      hostSupported: () => true
    })

    try {
      const okRes = await service.open({
        packageId: 'pkg-orders',
        targetKind: 'task',
        taskId: '{11111111-1111-1111-1111-111111111111}',
        taskName: 'Execute SQL Task',
        targetTypeLabel: 'Execute SQL Task'
      })
      expect(okRes).toMatchObject({
        supported: true,
        changed: true,
        cancelled: false,
        dialogResult: 'OK',
        executableCount: 3
      })
      expect(stageSpy).toHaveBeenCalledTimes(1)
      expect(appliedXmls).toHaveLength(1)
      expect(appliedXmls[0]).toContain('<!-- winforms-edited -->')
      expect(updateMeta).toHaveBeenCalledWith('pkg-orders', { executableCount: 3 })
      // Overlay lifecycle transitions cleanly through opening -> open -> saving -> null.
      expect(sessions.map(s => s?.state ?? null)).toEqual(['opening', 'open', 'saving', null])
      expect(coordinator.activeSession).toBeNull()
      // Sensitive response frame for ssisHost.winforms.open was zeroed on main side!
      expect(capturedResponses.length).toBeGreaterThan(0)
      expect(capturedResponses.at(-1)!.every(b => b === 0)).toBe(true)
    } finally {
      pushSpy.mockRestore()
    }

    // Cancel path leaves package XML completely untouched (never calls applyPackageXml)
    const cancelHost = track(new SsisHostSupervisor(mockSpec('winforms-cancel'), { platform: 'win32' }))
    const cancelCoordinator = new WinFormsModalCoordinator({ host: cancelHost })
    const applySpy = vi.fn()
    const cancelRes = await cancelCoordinator.open({
      packageId: 'pkg-orders',
      packageName: 'OrdersLoad',
      targetKind: 'task',
      targetName: 'Execute SQL Task',
      targetTypeLabel: 'Execute SQL Task',
      targetBand: '16.0',
      taskName: 'Execute SQL Task',
      packageXml: '<DTS:Executable></DTS:Executable>',
      applyUpdatedXml: applySpy
    })
    expect(cancelRes).toEqual({
      supported: true,
      changed: false,
      cancelled: true,
      dialogResult: 'Cancel'
    })
    expect(applySpy).not.toHaveBeenCalled()
    expect(cancelCoordinator.activeSession).toBeNull()
  })

  it('supports Bring Dialog to Front during a blocking modal and Force-Close terminates host & clears overlay cleanly', async () => {
    const hangHost = track(new SsisHostSupervisor(mockSpec('winforms-hang'), { platform: 'win32' }))
    const sessions: (SsisWinFormsActiveSession | null)[] = []
    let notifyOpen!: () => void
    const reachedOpen = new Promise<void>(resolve => { notifyOpen = resolve })

    const coordinator = new WinFormsModalCoordinator({
      host: hangHost,
      onSessionChanged: s => {
        sessions.push(s)
        if (s?.state === 'open') notifyOpen()
      }
    })

    const applySpy = vi.fn()
    const pendingOpen = coordinator.open({
      packageId: 'pkg-1',
      packageName: 'HangingPkg.dtsx',
      targetKind: 'task',
      targetName: 'Script Task',
      targetTypeLabel: 'Script Task',
      targetBand: '16.0',
      taskName: 'Script Task',
      packageXml: '<DTS:Executable></DTS:Executable>',
      applyUpdatedXml: applySpy
    })

    await reachedOpen
    expect(coordinator.activeSession?.targetName).toBe('Script Task')
    expect(coordinator.activeSession?.targetBand).toBe('16.0')

    // Wait briefly until mock sidecar receives the open request and registers active session, then test bringToFront.
    let focused = false
    for (let attempt = 0; attempt < 20; attempt++) {
      const btf = await coordinator.bringToFront()
      if (btf.focused) {
        focused = true
        expect(btf).toEqual({ focused: true, active: true, hasWindow: true })
        break
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    expect(focused).toBe(true)

    // Force-Close Windows SSIS Editor terminates sidecar cleanly, resolves pending open with { cancelled: true, forced: true }, and clears overlay!
    const forceRes = await coordinator.forceClose()
    expect(forceRes).toEqual({ closed: true, hadActiveSession: true })
    expect(coordinator.activeSession).toBeNull()
    expect(sessions.at(-1)).toBeNull()

    const openOutcome = await pendingOpen
    expect(openOutcome).toEqual({
      supported: true,
      changed: false,
      cancelled: true,
      forced: true,
      dialogResult: 'ForceClosed'
    })
    expect(applySpy).not.toHaveBeenCalled()
    // Supervisor returned cleanly to standby (0 MB) with no orphaned process.
    expect(hangHost.state).toEqual({ status: 'standby' })
    expect(hangHost.current).toBeUndefined()

    // Also verify minimal host client implementing stop() only is terminated cleanly by forceClose().
    const stopOnly = vi.fn(async () => {})
    const minimalCoordinator = new WinFormsModalCoordinator({
      host: {
        supported: true,
        probe: async () => ({
          supported: true,
          arch: 'x64',
          runtime: 'mock',
          dpapiAvailable: true,
          staReady: true,
          bands: [{ band: '16.0', sqlVersion: '2022', installed: true }]
        }),
        stageSnapshot: vi.fn(),
        openWinForms: () => new Promise(() => {}),
        bringWinFormsToFront: async () => ({ focused: false, active: true, hasWindow: false }),
        stop: stopOnly
      }
    })
    const pending2 = minimalCoordinator.open({
      packageId: 'pkg-2',
      packageName: 'Pkg2.dtsx',
      targetKind: 'task',
      targetName: 'SQL Task',
      targetTypeLabel: 'Execute SQL Task',
      targetBand: '16.0',
      taskName: 'SQL Task',
      packageXml: '<DTS:Executable></DTS:Executable>',
      applyUpdatedXml: async () => ({})
    })
    await Promise.resolve()
    await Promise.resolve()
    await minimalCoordinator.forceClose()
    expect(stopOnly).toHaveBeenCalledTimes(1)
    expect(await pending2).toMatchObject({ supported: true, cancelled: true, forced: true, changed: false })
    expect(minimalCoordinator.activeSession).toBeNull()
  })

  it('never calls BrowserWindow.setEnabled(false) or BrowserWindow.blur() in WinForms orchestration, and Win32WindowFocus avoids Z-order scrambling APIs', () => {
    for (const file of ['src/main/ssis-host/winforms-modal.ts', 'src/main/ssis-studio/winforms.ts', 'src/main/index.ts']) {
      const codeOnly = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '')
      expect(codeOnly, file).not.toMatch(/\.setEnabled\s*\(\s*false\s*\)/)
    }
    const winFormsModalCode = readFileSync('src/main/ssis-host/winforms-modal.ts', 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '')
    expect(winFormsModalCode).not.toContain('yieldFocus')
    expect(winFormsModalCode).not.toMatch(/\.blur\s*\(/)

    const indexSrc = readFileSync('src/main/index.ts', 'utf8')
    const wfStart = indexSrc.indexOf('const winFormsCoordinator = new WinFormsModalCoordinator(')
    const wfEnd = indexSrc.indexOf('const ssisExecutionRouter =', wfStart)
    const wfBlock = indexSrc.slice(wfStart, wfEnd)
    expect(wfBlock).not.toMatch(/\.blur\s*\(/)
    expect(wfBlock).toContain('allowSetForegroundWindow')
    expect(wfBlock).toContain('captureFocusOwner')

    const win32FocusCode = readFileSync('backend/Varia.SsisHost/WinForms/Win32WindowFocus.cs', 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '')
    expect(win32FocusCode).not.toContain('SwitchToThisWindow')
    expect(win32FocusCode).not.toContain('AttachThreadInput')
    expect(win32FocusCode).not.toContain('HwndTopMost')
    expect(win32FocusCode).toContain('AllowSetForegroundWindow')
  })

  it('validates ssisOpenWinFormsSchema strictly and rejects unknown keys or missing component identifiers', () => {
    expect(ssisOpenWinFormsSchema.safeParse({
      packageId: 'pkg-1',
      targetKind: 'task',
      taskName: 'Execute SQL Task',
      targetTypeLabel: 'Execute SQL Task'
    }).success).toBe(true)

    expect(ssisOpenWinFormsSchema.safeParse({
      packageId: 'pkg-1',
      targetKind: 'component',
      taskName: 'Data Flow Task',
      targetTypeLabel: 'OLE DB Source',
      componentId: '101',
      componentName: 'OLE DB Source'
    }).success).toBe(true)

    // Component without componentId/componentName must fail
    expect(ssisOpenWinFormsSchema.safeParse({
      packageId: 'pkg-1',
      targetKind: 'component',
      taskName: 'Data Flow Task',
      targetTypeLabel: 'OLE DB Source'
    }).success).toBe(false)

    // Unknown extra properties or raw FS paths must fail
    expect(ssisOpenWinFormsSchema.safeParse({
      packageId: 'pkg-1',
      targetKind: 'task',
      taskName: 'Execute SQL Task',
      targetTypeLabel: 'Execute SQL Task',
      filePath: 'C:\\evil.dtsx'
    }).success).toBe(false)
    expect(new SsisUntrustedWorkspaceError().code).toBe('SSIS_UNTRUSTED_WORKSPACE')
  })

  it('emits opening synchronously before host.probe() and prevents same-package TOCTOU race while probe is in flight', async () => {
    let resolveProbe!: (value: Awaited<ReturnType<SsisHostSupervisor['probe']>>) => void
    const probePromise = new Promise<Awaited<ReturnType<SsisHostSupervisor['probe']>>>(resolve => {
      resolveProbe = resolve
    })
    const probeSpy = vi.fn(() => probePromise)
    const openSpy = vi.fn(async () => ({ changed: false, cancelled: true, dialogResult: 'Cancel' }))
    const observedStates: string[] = []

    const coordinator = new WinFormsModalCoordinator({
      host: {
        supported: true,
        probe: probeSpy,
        stageSnapshot: vi.fn(),
        openWinForms: openSpy,
        bringWinFormsToFront: vi.fn(),
        stop: vi.fn()
      },
      onSessionsChanged: list => {
        observedStates.push(list.map(s => `${s.packageId}:${s.state}`).join(','))
      }
    })

    const baseParams = {
      packageId: 'pkg-race',
      packageName: 'Race.dtsx',
      targetKind: 'task' as const,
      targetName: 'Execute SQL Task',
      targetTypeLabel: 'Execute SQL Task',
      targetBand: '16.0' as const,
      taskName: 'Execute SQL Task',
      packageXml: '<DTS:Executable />',
      applyUpdatedXml: async () => ({})
    }

    const firstOpen = coordinator.open(baseParams)
    // 'opening' is emitted synchronously BEFORE host.probe() settles!
    expect(observedStates).toEqual(['pkg-race:opening'])
    expect(coordinator.activeSession?.state).toBe('opening')
    // Second open() on the SAME package fails immediately while firstOpen is still awaiting host.probe()!
    await expect(coordinator.open(baseParams)).rejects.toThrow('A Windows SSIS editor is already open for "Race.dtsx"')
    expect(probeSpy).toHaveBeenCalledTimes(1)

    resolveProbe({
      supported: true,
      arch: 'x64',
      runtime: 'mock',
      dpapiAvailable: true,
      staReady: true,
      bands: [{ band: '16.0', sqlVersion: '2022', installed: true }]
    })
    const firstOutcome = await firstOpen
    expect(firstOutcome).toMatchObject({ supported: true, changed: false, cancelled: true, dialogResult: 'Cancel' })
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(coordinator.activeSession).toBeNull()
  })

  it('zeroes BackendConnection response frames for ssisStudio.readPackageXml and compresses >1.5 MiB applyPackageXml payloads via gzip', async () => {
    const conn = new BackendConnection(
      { command: process.execPath, args: ['--disable-warning=ExperimentalWarning', resolve('tests/fixtures/backend.mjs'), 'echo'], cwd: process.cwd(), packaged: false },
      1
    )
    const capturedBodies: Uint8Array[] = []
    const origPush = FrameParser.prototype.push
    const pushSpy = vi.spyOn(FrameParser.prototype, 'push').mockImplementation(function (this: FrameParser, chunk: Uint8Array) {
      const frames = origPush.call(this, chunk)
      for (const frame of frames) {
        if (!frame.oversize && frame.kind === FrameKind.RESPONSE) capturedBodies.push(frame.body)
      }
      return frames
    })
    try {
      await conn.ready
      const reply = await conn.send('ssisStudio.readPackageXml', { rootPath: 'C:\\repo', packagePath: 'C:\\repo\\Secret.dtsx' }, { deadlineMs: 10_000 }).done
      expect(reply).toBeTruthy()
      expect(capturedBodies.length).toBe(1)
      expect(capturedBodies[0]!.every(b => b === 0)).toBe(true)
    } finally {
      pushSpy.mockRestore()
      await conn.close(500)
    }

    // Exercise > 1.5 MiB XML gzip transport path in SsisWinFormsService.applyUpdatedXml.
    const largeXml = `<DTS:Executable>${'A'.repeat(1_600_000)}</DTS:Executable>`
    let receivedApplyParams: Record<string, unknown> | undefined
    const coordinator = new WinFormsModalCoordinator({
      host: {
        supported: true,
        probe: async () => ({
          supported: true,
          arch: 'x64',
          runtime: 'mock',
          dpapiAvailable: true,
          staReady: true,
          bands: [{ band: '16.0', sqlVersion: '2022', installed: true }]
        }),
        stageSnapshot: vi.fn(async () => ({ stageId: 'stage-large', generation: 1, bytes: largeXml.length, sha256: 'abc' })),
        openWinForms: async () => ({ changed: true, cancelled: false, dialogResult: 'OK', updatedXml: largeXml }),
        bringWinFormsToFront: vi.fn(),
        stop: vi.fn()
      }
    })
    const service = new SsisWinFormsService({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-large',
          canonicalRoot: 'C:\\trusted',
          canonicalPath: 'C:\\trusted\\Large.dtsx',
          relativePath: 'Large.dtsx'
        }),
        invokeBackend: (async (method: string, params: Record<string, unknown>) => {
          if (method === 'ssisStudio.readPackageXml') {
            return { packageName: 'Large', protectionLevel: 'DontSaveSensitive', cleanGitMode: true, packageXml: largeXml }
          }
          if (method === 'ssisStudio.applyPackageXml') {
            receivedApplyParams = params
            return { saved: true, executableCount: 1, protectionLevel: 'DontSaveSensitive' }
          }
          throw new Error(`Unexpected method ${method}`)
        }) as never,
        updatePackageMetadata: vi.fn()
      },
      trust: { isTrusted: async () => true },
      coordinator,
      hostSupported: () => true
    })

    const res = await service.open({
      packageId: 'pkg-large',
      targetKind: 'task',
      taskName: 'Big Task',
      targetTypeLabel: 'Execute SQL Task'
    })
    expect(res).toMatchObject({ supported: true, changed: true, cancelled: false, executableCount: 1 })
    expect(receivedApplyParams?.packageXml).toBeUndefined()
    expect(typeof receivedApplyParams?.packageXmlGzipBase64).toBe('string')
    const inflated = gunzipSync(Buffer.from(String(receivedApplyParams!.packageXmlGzipBase64), 'base64')).toString('utf8')
    expect(inflated).toBe(largeXml)
  })

  it('forwards unlocked project packagePassword and local allowUserKey through SsisWinFormsService and WinFormsModalCoordinator', async () => {
    const receivedOpenParams: Record<string, unknown>[] = []
    const receivedReadParams: Record<string, unknown>[] = []
    const receivedApplyParams: Record<string, unknown>[] = []
    const pkgXml = '<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ProtectionLevel="2" DTS:ObjectName="EncryptedPkg" />'
    const updatedXml = '<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ProtectionLevel="2" DTS:ObjectName="EncryptedPkg" DTS:Description="Edited" />'

    const coordinator = new WinFormsModalCoordinator({
      host: {
        supported: true,
        probe: async () => ({
          supported: true,
          arch: 'x64',
          runtime: 'mock',
          dpapiAvailable: true,
          staReady: true,
          bands: [{ band: '16.0', sqlVersion: '2022', installed: true }]
        }),
        stageSnapshot: vi.fn(async () => ({ stageId: 'stage-enc', generation: 1, bytes: pkgXml.length, sha256: 'abc' })),
        openWinForms: async params => {
          receivedOpenParams.push(params as unknown as Record<string, unknown>)
          return { changed: true, cancelled: false, dialogResult: 'OK', updatedXml }
        },
        bringWinFormsToFront: vi.fn(),
        stop: vi.fn()
      }
    })

    const service = new SsisWinFormsService({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-enc',
          projectId: 'proj-enc',
          projectKey: 'proj-key-enc',
          solutionSessionId: 'sol-enc',
          canonicalRoot: 'C:\\trusted',
          canonicalPath: 'C:\\trusted\\EncryptedPkg.dtsx',
          relativePath: 'EncryptedPkg.dtsx',
          targetServerVersion: 'SQLServer2022'
        }),
        getUnlockedProjectPassword: projectId => (projectId === 'proj-enc' ? 'UnlockedSecret!42' : undefined),
        invokeBackend: (async (method: string, params: Record<string, unknown>) => {
          if (method === 'ssisStudio.readPackageXml') {
            receivedReadParams.push(params)
            return { packageName: 'EncryptedPkg', protectionLevel: 'EncryptSensitiveWithPassword', cleanGitMode: true, packageXml: pkgXml }
          }
          if (method === 'ssisStudio.applyPackageXml') {
            receivedApplyParams.push(params)
            return { saved: true, executableCount: 1, protectionLevel: 'EncryptSensitiveWithPassword' }
          }
          throw new Error(`Unexpected method ${method}`)
        }) as never,
        updatePackageMetadata: vi.fn()
      },
      trust: { isTrusted: async () => true },
      coordinator,
      hostSupported: () => true
    })

    const res = await service.open({
      packageId: 'pkg-enc',
      targetKind: 'task',
      taskName: 'Execute SQL Task',
      targetTypeLabel: 'Execute SQL Task'
    })

    expect(res).toMatchObject({ supported: true, changed: true, cancelled: false, executableCount: 1 })
    expect(receivedReadParams[0]?.allowUserKeyForLocalHost).toBe(true)
    expect(receivedApplyParams[0]?.allowUserKeyForLocalHost).toBe(true)
    expect(receivedOpenParams[0]?.packagePassword).toBe('UnlockedSecret!42')
    expect(receivedOpenParams[0]?.allowUserKey).toBe(true)
  })

  it('routes non-Windows SsisWinFormsService UserKey opens to Tier 2B RDS RemoteApp and refuses Tier 2A-only fallback', async () => {
    const router = new SsisExecutionRouter()
    const makeRemoteProvider = (targetId: string, modes: readonly ('embedded-stream' | 'rdp-remoteapp')[]): ISsisExecutionProvider => ({
      targetId,
      kind: 'remoteWindows',
      label: `Remote: ${targetId}`,
      shortLabel: targetId,
      supported: true,
      getCapabilities: async () => ({
        targetId,
        kind: 'remoteWindows',
        os: 'win32',
        arch: 'x64',
        supports32BitRuntime: false,
        supportsWindowsAuth: true,
        supportsMsdtc: false,
        supportsUnixOdbc: false,
        remoteWinFormsModes: modes
      }),
      runExecution: vi.fn() as never,
      resumeExecution: vi.fn() as never,
      stopExecution: vi.fn() as never,
      validatePackage: vi.fn() as never
    })

    router.register(makeRemoteProvider('remote:tier2a-only', ['embedded-stream']))
    router.register(makeRemoteProvider('remote:rds-tier2b', ['rdp-remoteapp']))

    const remoteCalls: Array<{ targetId?: string; mode: string }> = []
    const coordinator = new WinFormsModalCoordinator()
    const service = new SsisWinFormsService({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-uk',
          canonicalRoot: '/Users/dev/etl',
          canonicalPath: '/Users/dev/etl/UserKey.dtsx',
          relativePath: 'UserKey.dtsx',
          targetServerVersion: 'SQLServer2022'
        }),
        invokeBackend: vi.fn(),
        updatePackageMetadata: vi.fn()
      },
      trust: { isTrusted: async () => true },
      coordinator,
      hostSupported: () => false,
      router,
      remoteWinForms: {
        open: vi.fn(async input => {
          remoteCalls.push({ targetId: input.targetId, mode: input.mode })
          if (input.targetId === 'remote:tier2a-only') {
            throw Object.assign(new Error('UserKey requires Tier 2B RDS RemoteApp.'), {
              code: 'SSIS_UNSUPPORTED_PROTECTION_LEVEL'
            })
          }
          return {
            supported: true,
            sessionId: 'rds-sess-1',
            mode: 'rdp-remoteapp' as const,
            targetId: 'remote:rds-tier2b',
            targetLabel: 'Remote: remote:rds-tier2b',
            changed: true,
            cancelled: false,
            dialogResult: 'OK',
            executableCount: 2
          }
        })
      }
    })

    // On macOS/Linux in auto mode, Tier 2A-only refuses UserKey and SsisWinFormsService routes cleanly to the Tier 2B RDS host!
    const res = await service.open({
      packageId: 'pkg-uk',
      targetKind: 'task',
      taskName: 'CustomTask',
      targetTypeLabel: 'Custom Task'
    })
    expect(res).toMatchObject({ supported: true, changed: true, cancelled: false, dialogResult: 'OK', executableCount: 2 })
    expect(remoteCalls).toEqual([
      { targetId: 'remote:tier2a-only', mode: 'auto' },
      { targetId: 'remote:rds-tier2b', mode: 'rdp-remoteapp' }
    ])

    // When ONLY a Tier-2A-only host is paired, SsisWinFormsService propagates the fail-closed UserKey refusal!
    router.unregister('remote:rds-tier2b')
    await expect(service.open({
      packageId: 'pkg-uk',
      targetKind: 'task',
      taskName: 'CustomTask',
      targetTypeLabel: 'Custom Task'
    })).rejects.toMatchObject({ code: 'SSIS_UNSUPPORTED_PROTECTION_LEVEL' })
  })

  it('skips offline paired remote hosts whose getCapabilities() throws and still discovers a healthy Tier 2B RDS host', async () => {
    const router = new SsisExecutionRouter()
    const offlineProvider: ISsisExecutionProvider = {
      targetId: 'remote:offline-host',
      kind: 'remoteWindows',
      label: 'Remote: OFFLINE-HOST',
      shortLabel: 'OFFLINE-HOST',
      supported: true,
      getCapabilities: async () => {
        throw new Error('ECONNREFUSED 10.0.0.99:9443')
      },
      runExecution: vi.fn() as never,
      resumeExecution: vi.fn() as never,
      stopExecution: vi.fn() as never,
      validatePackage: vi.fn() as never
    }
    const healthyRdsProvider: ISsisExecutionProvider = {
      targetId: 'remote:healthy-rds',
      kind: 'remoteWindows',
      label: 'Remote: HEALTHY-RDS',
      shortLabel: 'HEALTHY-RDS',
      supported: true,
      getCapabilities: async () => ({
        targetId: 'remote:healthy-rds',
        kind: 'remoteWindows',
        os: 'win32',
        arch: 'x64',
        supports32BitRuntime: false,
        supportsWindowsAuth: true,
        supportsMsdtc: false,
        supportsUnixOdbc: false,
        remoteWinFormsModes: ['rdp-remoteapp']
      }),
      runExecution: vi.fn() as never,
      resumeExecution: vi.fn() as never,
      stopExecution: vi.fn() as never,
      validatePackage: vi.fn() as never
    }
    router.register(offlineProvider)
    router.register(healthyRdsProvider)

    const remoteCalls: Array<{ targetId?: string; mode: string }> = []
    const service = new SsisWinFormsService({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-uk',
          canonicalRoot: '/Users/dev/etl',
          canonicalPath: '/Users/dev/etl/UserKey.dtsx',
          relativePath: 'UserKey.dtsx',
          targetServerVersion: 'SQLServer2022'
        }),
        invokeBackend: vi.fn(),
        updatePackageMetadata: vi.fn()
      },
      trust: { isTrusted: async () => true },
      coordinator: new WinFormsModalCoordinator(),
      hostSupported: () => false,
      router,
      remoteWinForms: {
        open: vi.fn(async input => {
          remoteCalls.push({ targetId: input.targetId, mode: input.mode })
          return {
            supported: true,
            sessionId: 'rds-healthy-1',
            mode: 'rdp-remoteapp' as const,
            targetId: 'remote:healthy-rds',
            targetLabel: 'Remote: HEALTHY-RDS',
            changed: true,
            cancelled: false,
            dialogResult: 'OK',
            executableCount: 1
          }
        })
      }
    })

    const res = await service.open({
      packageId: 'pkg-uk',
      targetKind: 'task',
      taskName: 'CustomTask',
      targetTypeLabel: 'Custom Task'
    })
    expect(res).toMatchObject({ supported: true, changed: true, dialogResult: 'OK' })
    expect(remoteCalls).toEqual([{ targetId: 'remote:healthy-rds', mode: 'auto' }])
  })

  it('keeps state in opening until winforms.windowReady, grants AllowSetForegroundWindow(pid), and restores focus only when foreground at close', async () => {
    const sessions: (SsisWinFormsActiveSession | null)[] = []
    let capturedOpenParams: Record<string, unknown> | undefined
    let capturedOnEvent: ((event: unknown, bytes: number) => void) | undefined
    let resolveOpenDispatched!: () => void
    const openDispatched = new Promise<void>(resolve => { resolveOpenDispatched = resolve })
    let resolveOpen!: (val: { changed: boolean; cancelled: boolean; dialogResult: string; wasForegroundAtClose?: boolean }) => void
    const allowSetForegroundWindow = vi.fn()
    const restoreFocus = vi.fn()
    const bringSpy = vi.fn(async () => ({ focused: true, active: true, hasWindow: true }))

    const coordinator = new WinFormsModalCoordinator({
      host: {
        supported: true,
        pid: 4242,
        probe: async () => ({
          supported: true,
          arch: 'x64',
          runtime: '.NET Framework 4.8',
          dpapiAvailable: true,
          staReady: true,
          bands: [{ band: '17.0', sqlVersion: '2025', installed: true }]
        }),
        stageSnapshot: vi.fn(),
        openWinForms: (params, options) => {
          capturedOpenParams = params as Record<string, unknown>
          capturedOnEvent = options?.onEvent
          resolveOpenDispatched()
          return new Promise(resolve => { resolveOpen = resolve })
        },
        bringWinFormsToFront: bringSpy,
        stop: vi.fn()
      },
      onSessionChanged: s => sessions.push(s),
      getOwnerBounds: () => ({ x: 120.4, y: 80.6, width: 1280, height: 820 }),
      allowSetForegroundWindow,
      captureFocusOwner: () => restoreFocus
    })

    const openPromise = coordinator.open({
      packageId: 'pkg-focus',
      packageName: 'FocusPkg.dtsx',
      targetKind: 'task',
      targetName: 'Execute SQL Task',
      targetTypeLabel: 'Execute SQL Task',
      targetBand: '17.0',
      taskName: 'Execute SQL Task',
      packageXml: '<DTS:Executable />',
      applyUpdatedXml: async () => ({})
    })

    await openDispatched
    expect(capturedOpenParams?.ownerBounds).toEqual({ x: 120, y: 81, width: 1280, height: 820 })
    expect(capturedOpenParams?.packageId).toBe('pkg-focus')
    expect(coordinator.activeSession?.state).toBe('opening')
    expect(allowSetForegroundWindow).toHaveBeenCalledTimes(1)
    expect(allowSetForegroundWindow).toHaveBeenCalledWith(4242)

    capturedOnEvent!({ type: 'winforms.windowReady', sessionId: coordinator.activeSession!.sessionId }, 32)
    expect(coordinator.activeSession?.state).toBe('open')

    // Calling bringToFront grants AllowSetForegroundWindow(pid) BEFORE invoking host.bringWinFormsToFront.
    const btf = await coordinator.bringToFront()
    expect(btf).toEqual({ focused: true, active: true, hasWindow: true })
    expect(allowSetForegroundWindow).toHaveBeenCalledTimes(2)
    expect(bringSpy).toHaveBeenCalledTimes(1)

    // Dialog was foreground at close -> restores focus to invoking BrowserWindow!
    resolveOpen({ changed: false, cancelled: true, dialogResult: 'Cancel', wasForegroundAtClose: true })
    const outcome = await openPromise
    expect(outcome).toMatchObject({ supported: true, changed: false, cancelled: true })
    expect(restoreFocus).toHaveBeenCalledTimes(1)
    expect(sessions.map(s => s?.state ?? null)).toEqual(['opening', 'open', null])

    // When another app was foreground at close (wasForegroundAtClose: false), Varia MUST NOT steal focus!
    restoreFocus.mockClear()
    const open2 = coordinator.open({
      packageId: 'pkg-focus',
      packageName: 'FocusPkg.dtsx',
      targetKind: 'task',
      targetName: 'Execute SQL Task',
      targetTypeLabel: 'Execute SQL Task',
      targetBand: '17.0',
      taskName: 'Execute SQL Task',
      packageXml: '<DTS:Executable />',
      applyUpdatedXml: async () => ({})
    })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    resolveOpen({ changed: false, cancelled: true, dialogResult: 'Cancel', wasForegroundAtClose: false })
    await open2
    expect(restoreFocus).not.toHaveBeenCalled()
  })

  it('Option C: opens native WinForms editors concurrently across distinct packages, blocks same package, and cancels one session without disturbing others', async () => {
    const resolvers = new Map<string, {
      readonly resolve: (val: { changed: boolean; cancelled: boolean; dialogResult: string; updatedXml?: string }) => void
      readonly reject: (err: Error) => void
      readonly reqId: number
    }>()
    let nextReqId = 10
    const cancelSpy = vi.fn((_gen: number, reqId: number) => {
      for (const [, entry] of resolvers) {
        if (entry.reqId === reqId) entry.reject(new Error('Cancelled by user'))
      }
    })
    const restartSpy = vi.fn(async () => {})
    const bringSpy = vi.fn(async (params?: { sessionId?: string }) => ({
      focused: !!params?.sessionId,
      active: true,
      hasWindow: true
    }))

    const snapshots: readonly (readonly SsisWinFormsActiveSession[])[] = []
    const coordinator = new WinFormsModalCoordinator({
      host: {
        supported: true,
        pid: 9001,
        probe: async () => ({
          supported: true,
          arch: 'x64',
          runtime: '.NET Framework 4.8',
          dpapiAvailable: true,
          staReady: true,
          bands: [{ band: '16.0', sqlVersion: '2022', installed: true }]
        }),
        stageSnapshot: vi.fn(),
        openWinForms: (params, options) => new Promise((resolve, reject) => {
          const reqId = nextReqId++
          options?.onSent?.(reqId, 1)
          options?.onEvent?.({ type: 'winforms.windowReady', sessionId: params.sessionId }, 16)
          resolvers.set(params.sessionId!, { resolve, reject, reqId })
        }),
        bringWinFormsToFront: bringSpy,
        cancel: cancelSpy,
        restart: restartSpy,
        stop: vi.fn()
      },
      onSessionsChanged: list => { (snapshots as (readonly SsisWinFormsActiveSession[])[]).push(list) },
      perSessionCloseGraceMs: 200
    })

    const applyA = vi.fn(async () => ({ executableCount: 2 }))
    const applyB = vi.fn(async () => ({ executableCount: 4 }))

    const openA = coordinator.open({
      packageId: 'pkg-a',
      packageName: 'Alpha.dtsx',
      targetKind: 'task',
      targetName: 'Task A',
      targetTypeLabel: 'Execute SQL Task',
      targetBand: '16.0',
      taskName: 'Task A',
      packageXml: '<DTS:Executable />',
      applyUpdatedXml: applyA
    })
    const openB = coordinator.open({
      packageId: 'pkg-b',
      packageName: 'Beta.dtsx',
      targetKind: 'component',
      targetName: 'OLE DB Source',
      targetTypeLabel: 'OLE DB Source',
      targetBand: '16.0',
      taskName: 'Data Flow Task',
      componentId: '101',
      componentName: 'OLE DB Source',
      packageXml: '<DTS:Executable />',
      applyUpdatedXml: applyB
    })

    await vi.waitFor(() => expect(resolvers.size).toBe(2))
    expect(coordinator.activeSessions).toHaveLength(2)
    const [sessionA, sessionB] = coordinator.activeSessions

    // Second open on pkg-a is blocked cleanly while pkg-b stays open!
    await expect(coordinator.open({
      packageId: 'pkg-a',
      packageName: 'Alpha.dtsx',
      targetKind: 'task',
      targetName: 'Another Task',
      targetTypeLabel: 'Script Task',
      targetBand: '16.0',
      taskName: 'Another Task',
      packageXml: '<DTS:Executable />',
      applyUpdatedXml: vi.fn()
    })).rejects.toThrow('A Windows SSIS editor is already open for "Alpha.dtsx"')

    // Targeted bringToFront routes to exact sessionId.
    await coordinator.bringToFront(sessionA!.sessionId)
    expect(bringSpy).toHaveBeenLastCalledWith({ sessionId: sessionA!.sessionId }, { generation: 1 })
    await coordinator.bringToFront(sessionB!.sessionId)
    expect(bringSpy).toHaveBeenLastCalledWith({ sessionId: sessionB!.sessionId }, { generation: 1 })

    // Per-session forceClose on sessionA cancels ONLY sessionA without restarting host or disturbing sessionB!
    const closeARes = await coordinator.forceClose(sessionA!.sessionId)
    expect(closeARes).toEqual({ closed: true, hadActiveSession: true })
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(restartSpy).not.toHaveBeenCalled()
    expect(await openA).toMatchObject({ supported: true, changed: false, cancelled: true, forced: true })
    expect(coordinator.activeSessions.map(s => s.packageId)).toEqual(['pkg-b'])

    // Session B completes with OK and applies XML cleanly.
    resolvers.get(sessionB!.sessionId)!.resolve({
      changed: true,
      cancelled: false,
      dialogResult: 'OK',
      updatedXml: '<DTS:Executable><!-- edited --></DTS:Executable>'
    })
    expect(await openB).toMatchObject({ supported: true, changed: true, cancelled: false, executableCount: 4 })
    expect(applyA).not.toHaveBeenCalled()
    expect(applyB).toHaveBeenCalledTimes(1)
    expect(coordinator.activeSessions).toEqual([])

    // Concurrent OK resolution arriving while single-session forceClose(sessionId) is in flight MUST NOT apply XML or steal focus!
    const raceResolvers = new Map<string, {
      readonly resolve: (val: { changed: boolean; cancelled: boolean; dialogResult: string; updatedXml?: string; wasForegroundAtClose?: boolean }) => void
      readonly reqId: number
    }>()
    let raceReqId = 50
    const restoreFocusRace = vi.fn()
    const applyRaceA = vi.fn(async () => ({ executableCount: 9 }))
    const applyRaceB = vi.fn(async () => ({ executableCount: 5 }))
    const raceCoord = new WinFormsModalCoordinator({
      host: {
        supported: true,
        pid: 9002,
        probe: async () => ({
          supported: true,
          arch: 'x64',
          runtime: '.NET Framework 4.8',
          dpapiAvailable: true,
          staReady: true,
          bands: [{ band: '16.0', sqlVersion: '2022', installed: true }]
        }),
        stageSnapshot: vi.fn(),
        openWinForms: (params, options) => new Promise(resolve => {
          const reqId = raceReqId++
          options?.onSent?.(reqId, 1)
          options?.onEvent?.({ type: 'winforms.windowReady', sessionId: params.sessionId }, 16)
          raceResolvers.set(params.sessionId!, { resolve, reqId })
        }),
        bringWinFormsToFront: vi.fn(),
        cancel: (_gen, reqId) => {
          // Simulate host resolving with changed: true + wasForegroundAtClose: true right as CANCEL arrives!
          for (const [, entry] of raceResolvers) {
            if (entry.reqId === reqId) {
              entry.resolve({
                changed: true,
                cancelled: false,
                dialogResult: 'OK',
                wasForegroundAtClose: true,
                updatedXml: '<DTS:Executable><!-- raced-edit --></DTS:Executable>'
              })
            }
          }
        },
        restart: vi.fn(async () => {}),
        stop: vi.fn()
      },
      captureFocusOwner: () => restoreFocusRace,
      perSessionCloseGraceMs: 200
    })

    const rOpenA = raceCoord.open({
      packageId: 'pkg-race-a',
      packageName: 'RaceA.dtsx',
      targetKind: 'task',
      targetName: 'Task A',
      targetTypeLabel: 'Execute SQL Task',
      targetBand: '16.0',
      taskName: 'Task A',
      packageXml: '<DTS:Executable />',
      applyUpdatedXml: applyRaceA
    })
    const rOpenB = raceCoord.open({
      packageId: 'pkg-race-b',
      packageName: 'RaceB.dtsx',
      targetKind: 'task',
      targetName: 'Task B',
      targetTypeLabel: 'Execute SQL Task',
      targetBand: '16.0',
      taskName: 'Task B',
      packageXml: '<DTS:Executable />',
      applyUpdatedXml: applyRaceB
    })
    await vi.waitFor(() => expect(raceResolvers.size).toBe(2))
    const [rSessA, rSessB] = raceCoord.activeSessions
    await raceCoord.forceClose(rSessA!.sessionId)
    expect(await rOpenA).toEqual({
      supported: true,
      changed: false,
      cancelled: true,
      forced: true,
      dialogResult: 'ForceClosed'
    })
    expect(applyRaceA).not.toHaveBeenCalled()
    expect(restoreFocusRace).not.toHaveBeenCalled()
    expect(raceCoord.activeSessions.map(s => s.packageId)).toEqual(['pkg-race-b'])

    raceResolvers.get(rSessB!.sessionId)!.resolve({ changed: false, cancelled: true, dialogResult: 'Cancel' })
    await rOpenB
  })

  it('emits opening BEFORE readPackageXml() in SsisWinFormsService and caches SsisHostSupervisor.probe() per host generation', async () => {
    const timeline: string[] = []
    let resolveReadXml!: (value: { packageName: string; protectionLevel: string; cleanGitMode: boolean; packageXml: string }) => void
    const readXmlPromise = new Promise<{ packageName: string; protectionLevel: string; cleanGitMode: boolean; packageXml: string }>(resolve => {
      resolveReadXml = resolve
    })

    const coordinator = new WinFormsModalCoordinator({
      host: {
        supported: true,
        probe: async () => {
          timeline.push('probe')
          return {
            supported: true,
            arch: 'x64',
            runtime: 'mock',
            dpapiAvailable: true,
            staReady: true,
            bands: [{ band: '16.0', sqlVersion: '2022', installed: true }]
          }
        },
        stageSnapshot: vi.fn(),
        openWinForms: async () => {
          timeline.push('openWinForms')
          return { changed: false, cancelled: true, dialogResult: 'Cancel' }
        },
        bringWinFormsToFront: vi.fn(),
        stop: vi.fn()
      },
      onSessionsChanged: list => {
        if (list.length === 1 && list[0]!.state === 'opening' && !timeline.includes('opening')) {
          timeline.push('opening')
        }
      }
    })

    const service = new SsisWinFormsService({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-early',
          canonicalRoot: 'C:\\trusted',
          canonicalPath: 'C:\\trusted\\Early.dtsx',
          relativePath: 'Early.dtsx',
          targetServerVersion: 'SQLServer2022'
        }),
        invokeBackend: (async (method: string) => {
          if (method === 'ssisStudio.readPackageXml') {
            timeline.push('readPackageXml:start')
            return readXmlPromise
          }
          throw new Error(`Unexpected method ${method}`)
        }) as never,
        updatePackageMetadata: vi.fn()
      },
      trust: { isTrusted: async () => true },
      coordinator,
      hostSupported: () => true
    })

    const pending = service.open({
      packageId: 'pkg-early',
      targetKind: 'task',
      taskName: 'SQL Task',
      targetTypeLabel: 'Execute SQL Task'
    })

    await vi.waitFor(() => expect(timeline).toContain('readPackageXml:start'))
    // 'opening' MUST arrive before BOTH probe and readPackageXml!
    expect(timeline.indexOf('opening')).toBe(0)
    expect(timeline.indexOf('probe')).toBeGreaterThan(timeline.indexOf('opening'))
    expect(timeline.indexOf('readPackageXml:start')).toBeGreaterThan(timeline.indexOf('opening'))

    resolveReadXml({ packageName: 'Early', protectionLevel: 'DontSaveSensitive', cleanGitMode: true, packageXml: '<DTS:Executable />' })
    await pending

    // Verify SsisHostSupervisor.probe() caches per live generation and invalidates on band switch & restart!
    const sup = track(new SsisHostSupervisor(mockSpec('ok'), { platform: 'win32' }))
    const reqSpy = vi.spyOn(sup, 'request')
    const p1 = await sup.probe('16.0')
    const p2 = await sup.probe('16.0')
    const p3 = await sup.probe()
    expect(p1).toEqual(p2)
    expect(p1).toEqual(p3)
    expect(reqSpy).toHaveBeenCalledTimes(1)

    // Band switch invalidates cache and sends fresh probe on generation 2.
    await sup.probe('17.0')
    expect(reqSpy).toHaveBeenCalledTimes(2)
    await sup.probe('17.0')
    expect(reqSpy).toHaveBeenCalledTimes(2)

    // Restart invalidates cache cleanly.
    await sup.restart()
    await sup.probe('17.0')
    expect(reqSpy).toHaveBeenCalledTimes(3)
  })
})
