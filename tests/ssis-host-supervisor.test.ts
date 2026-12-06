import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn as nodeSpawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { SsisHostSupervisor, runWillQuitShutdown, ssisHostSpawnSpec, type SsisHostSpawnSpec } from '../src/main/ssis-host'
import { FrameKind, FrameParser } from '../src/shared/ipc/wire/frames'
import { ssisHostDpapiLimits, ssisHostStageLimits, type SsisHostState } from '../src/shared/ssis-host/methods'
import { classifyVitestIsolation, classifyVitestOsScope } from '../scripts/vitest-scope.mjs'
import { needsBackend } from '../scripts/check.mjs'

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
})

describe('SsisHostSupervisor (Node mock sidecar)', () => {
  it('starts in Standby (0 MB) with zero spawned processes until an explicit Windows request arrives', async () => {
    let spawns = 0
    const supervisor = track(new SsisHostSupervisor(mockSpec('ok'), {
      platform: 'win32',
      spawn: ((...args: Parameters<typeof nodeSpawn>) => {
        spawns++
        return nodeSpawn(...args)
      }) as typeof nodeSpawn
    }))
    expect(supervisor.state).toEqual({ status: 'standby' })
    expect(supervisor.current).toBeUndefined()
    expect(spawns).toBe(0)

    // Stopping while in Standby never spawns a process.
    await supervisor.stop()
    expect(spawns).toBe(0)
    expect(supervisor.state).toEqual({ status: 'stopped' })
  })

  it('degrades cleanly on non-Windows platforms without spawning any process', async () => {
    for (const platform of ['linux', 'darwin'] as const) {
      expect(ssisHostSpawnSpec({ packaged: false, root: '/app', resourcesPath: '/res', platform, smokeTest: false })).toBeUndefined()
      const supervisor = track(new SsisHostSupervisor(undefined, { platform }))
      expect(supervisor.supported).toBe(false)
      expect(supervisor.state).toEqual({ status: 'unsupported', reason: 'windows-only' })
      expect(await supervisor.probe()).toEqual({ supported: false, reason: 'windows-only' })
      await expect(supervisor.dpapiProtect(new Uint8Array([1, 2, 3]))).rejects.toMatchObject({ code: 'UNSUPPORTED_PLATFORM' })
      await expect(supervisor.stageSnapshot(new Uint8Array([1, 2, 3]), { kind: 'package' })).rejects.toMatchObject({ code: 'UNSUPPORTED_PLATFORM' })
      await supervisor.stop()
    }
  })

  it('speaks Protocol v2 on demand, handles targetBand switching, and round-trips DPAPI protect/unprotect', async () => {
    const supervisor = track(new SsisHostSupervisor(mockSpec('ok'), { platform: 'win32' }))
    const probe16 = await supervisor.probe('16.0')
    expect(probe16.supported).toBe(true)
    if (probe16.supported) {
      expect(probe16.arch).toBe('x64')
      expect(probe16.dpapiAvailable).toBe(true)
      expect(probe16.staReady).toBe(true)
      expect(probe16.runtime).toContain('16.0')
      expect(probe16.bands.map(b => b.band)).toEqual(['15.0', '16.0', '17.0'])
    }
    const gen1 = supervisor.currentGeneration
    expect(gen1).toBe(1)

    // DPAPI protect/unprotect round-trip with entropy.
    const secret = new TextEncoder().encode('super-secret-ssis-password')
    const entropy = new TextEncoder().encode('project-entropy')
    const cipher = await supervisor.dpapiProtect(secret, entropy)
    const decrypted = await supervisor.dpapiUnprotect(cipher, entropy)
    expect(new TextDecoder().decode(decrypted)).toBe('super-secret-ssis-password')
    await expect(supervisor.dpapiUnprotect(cipher, new TextEncoder().encode('wrong'))).rejects.toMatchObject({ code: 'DPAPI_ERROR' })

    // Switching targetBand retires generation 1 cleanly and spawns generation 2 for band 17.0.
    const probe17 = await supervisor.probe('17.0')
    expect(probe17.supported && probe17.runtime.includes('17.0')).toBe(true)
    expect(supervisor.currentGeneration).toBe(2)
    expect(supervisor.targetBand).toBe('17.0')
  })

  it('switches generation from undefined band to explicit band and never spawns an orphan when stop() races band switch', async () => {
    const supervisor = track(new SsisHostSupervisor(mockSpec('ok'), { platform: 'win32' }))
    const initial = await supervisor.probe()
    expect(initial.supported).toBe(true)
    expect(supervisor.currentGeneration).toBe(1)
    expect(supervisor.targetBand).toBeUndefined()

    const switched = await supervisor.probe('16.0')
    expect(switched.supported && switched.runtime.includes('16.0')).toBe(true)
    expect(supervisor.currentGeneration).toBe(2)
    expect(supervisor.targetBand).toBe('16.0')

    // If stop() is called while retireActive('bandSwitch') is awaiting process exit, no replacement host may spawn.
    let spawns = 0
    const racing = track(new SsisHostSupervisor(mockSpec('slow-exit'), {
      platform: 'win32',
      spawn: ((...args: Parameters<typeof nodeSpawn>) => {
        spawns++
        return nodeSpawn(...args)
      }) as typeof nodeSpawn
    }))
    await racing.probe('15.0')
    expect(spawns).toBe(1)
    const switchPromise = racing.probe('16.0')
    const stopPromise = racing.stop()
    await expect(switchPromise).rejects.toMatchObject({ code: 'HOST_UNAVAILABLE' })
    await stopPromise
    expect(spawns).toBe(1)
    expect(racing.current).toBeUndefined()
  })

  it('zeroes sensitive response frame bodies on main side and enforces DPAPI input bounds and stageSnapshot commit integrity', async () => {
    const supervisor = track(new SsisHostSupervisor(mockSpec('ok'), { platform: 'win32' }))
    const secret = new TextEncoder().encode('dpapi-response-zero-check')
    const cipher = await supervisor.dpapiProtect(secret)

    // Capture the exact Uint8Array body decoded for ssisHost.dpapi.unprotect and verify connection.ts zeroes it in finally.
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
      const plain = await supervisor.dpapiUnprotect(cipher)
      expect(new TextDecoder().decode(plain)).toBe('dpapi-response-zero-check')
    } finally {
      pushSpy.mockRestore()
    }
    expect(capturedBodies.length).toBeGreaterThan(0)
    expect(capturedBodies.at(-1)!.every(byte => byte === 0)).toBe(true)

    // Oversized dpapiUnprotect ciphertext is rejected before spawning/sending.
    const oversizedCipher = 'A'.repeat(Math.ceil(ssisHostDpapiLimits.maxCiphertextBytes / 3) * 4 + 16)
    await expect(supervisor.dpapiUnprotect(oversizedCipher)).rejects.toMatchObject({ code: 'TOO_LARGE' })

    // Corrupted stageSnapshot commit digest fails with BACKEND_ERROR and aborts the stage.
    const tampered = track(new SsisHostSupervisor(mockSpec('bad-commit-sha'), { platform: 'win32' }))
    await expect(tampered.stageSnapshot(new Uint8Array([1, 2, 3, 4]), { kind: 'package' })).rejects.toMatchObject({ code: 'BACKEND_ERROR' })
    await vi.waitFor(() => {
      expect(tampered.stderr.some(line => line.includes('mock-ssishost: aborted'))).toBe(true)
    }, { timeout: 5000, interval: 10 })
  })

  it('streams bounded sensitive chunks for stageSnapshot, verifies SHA-256, and aborts on mid-upload failure', async () => {
    const supervisor = track(new SsisHostSupervisor(mockSpec('ok'), { platform: 'win32' }))
    const payload = new Uint8Array(25_000)
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff
    const expectedSha = createHash('sha256').update(payload).digest('hex')

    const staged = await supervisor.stageSnapshot(payload, { kind: 'package', targetBand: '16.0', chunkBytes: 10_000 })
    expect(staged.bytes).toBe(payload.length)
    expect(staged.sha256).toBe(expectedSha)
    expect(staged.generation).toBe(1)

    // Empty or > 256 MiB snapshots are rejected before spawning/sending.
    await expect(supervisor.stageSnapshot(new Uint8Array(0), { kind: 'package' })).rejects.toMatchObject({ code: 'TOO_LARGE' })
    const fakeOversized = { byteLength: ssisHostStageLimits.maxTotalBytes + 1 } as Uint8Array
    await expect(supervisor.stageSnapshot(fakeOversized, { kind: 'project' })).rejects.toMatchObject({ code: 'TOO_LARGE' })

    // A mid-transfer chunk failure triggers best-effort ssisHost.stage.abort so partial buffers are zeroed.
    const failing = track(new SsisHostSupervisor(mockSpec('fail-chunk', '1'), { platform: 'win32' }))
    await expect(failing.stageSnapshot(payload, { kind: 'package', chunkBytes: 10_000 })).rejects.toMatchObject({ code: 'BACKEND_ERROR' })
    await vi.waitFor(() => {
      expect(failing.stderr.some(line => line.includes('mock-ssishost: aborted'))).toBe(true)
    }, { timeout: 5000, interval: 10 })
  })

  it('enforces generation fencing and isolates crashes with stderr ring capture and crash-loop breaker', async () => {
    const states: SsisHostState['status'][] = []
    const supervisor = track(new SsisHostSupervisor(mockSpec('ok'), { platform: 'win32' }))
    supervisor.onState(state => states.push(state.status))

    await supervisor.probe()
    const gen1 = supervisor.currentGeneration
    // Pinning to a stale generation fails immediately with HOST_LOST.
    await expect(supervisor.request('ssisHost.probe', {}, { generation: gen1 + 99 })).rejects.toMatchObject({ code: 'HOST_LOST' })

    // Crash-isolated recovery + breaker after 2 rapid crashes.
    const crashing = track(new SsisHostSupervisor(mockSpec('crash-on-request'), {
      platform: 'win32',
      policy: { breakerLosses: 2, breakerWindowMs: 60_000 }
    }))
    await expect(crashing.probe()).rejects.toMatchObject({ code: 'HOST_LOST' })
    // After 1st crash (below breaker), supervisor returns to standby (0 MB) and records stderr diagnostics.
    expect(crashing.state).toEqual({ status: 'standby' })
    await vi.waitFor(() => {
      expect(crashing.stderr.some(line => line.includes('simulated crash on ssisHost.probe'))).toBe(true)
    }, { timeout: 5000, interval: 10 })

    // 2nd crash within window trips the crash-loop breaker.
    await expect(crashing.probe()).rejects.toMatchObject({ code: 'HOST_LOST' })
    expect(crashing.state.status).toBe('failed')
    if (crashing.state.status === 'failed') {
      expect(crashing.state.reason).toBe('crashLoop')
    }
    // While tripped, requests fail immediately with HOST_UNAVAILABLE without respawning.
    await expect(crashing.probe()).rejects.toMatchObject({ code: 'HOST_UNAVAILABLE' })
    // Explicit restart() resets the breaker back to Standby (0 MB).
    await crashing.restart()
    expect(crashing.state).toEqual({ status: 'standby' })
  })

  it('rejects incompatible HELLO missing required sidecar methods and resets cleanly on renderer reload', async () => {
    const bad = track(new SsisHostSupervisor(mockSpec('bad-hello'), { platform: 'win32' }))
    await expect(bad.probe()).rejects.toMatchObject({ code: 'HOST_UNAVAILABLE' })
    expect(bad.state.status).toBe('failed')
    if (bad.state.status === 'failed') expect(bad.state.reason).toBe('incompatible')

    const supervisor = track(new SsisHostSupervisor(mockSpec('ok'), { platform: 'win32' }))
    await supervisor.probe()
    expect(supervisor.state.status).toBe('ready')
    await supervisor.reset()
    expect(supervisor.state).toEqual({ status: 'standby' })
    expect(supervisor.current).toBeUndefined()
  })

  it('stops SsisHostSupervisor unconditionally in will-quit even when backendStopped || !backend, strictly before installArmedUpdate()', async () => {
    const scenarios = [
      { name: 'backend already stopped', backendStopped: true, hasBackend: true },
      { name: 'backend absent', backendStopped: false, hasBackend: false },
      { name: 'both running', backendStopped: false, hasBackend: true }
    ] as const

    for (const scenario of scenarios) {
      const order: string[] = []
      let prevented = false
      let released = false
      let marked = false
      let exitCode: number | undefined

      const promise = runWillQuitShutdown({
        stopBackend: !scenario.backendStopped && scenario.hasBackend ? async () => { order.push('backend.stop'); order.push('jobRecords.flush') } : undefined,
        stopSsisHost: async () => { await Promise.resolve(); order.push('ssisHost.stop') },
        preventDefault: () => { prevented = true },
        releaseSingleInstanceLock: () => { released = true },
        flushWindowTracker: async () => { order.push('windowTracker.flush') },
        markStopped: () => { marked = true; order.push('markStopped') },
        installArmedUpdate: async () => { order.push('installArmedUpdate') },
        exit: code => { exitCode = code; order.push(`exit:${code}`) }
      })

      expect(promise, scenario.name).toBeDefined()
      await promise
      expect(prevented, scenario.name).toBe(true)
      expect(released, scenario.name).toBe(true)
      expect(marked, scenario.name).toBe(true)
      expect(exitCode, scenario.name).toBe(0)
      expect(order, scenario.name).toContain('ssisHost.stop')
      expect(order.indexOf('ssisHost.stop'), scenario.name).toBeLessThan(order.indexOf('installArmedUpdate'))
      expect(order.indexOf('installArmedUpdate'), scenario.name).toBeLessThan(order.indexOf('exit:0'))
      if (scenario.backendStopped || !scenario.hasBackend) {
        expect(order, scenario.name).not.toContain('backend.stop')
      } else {
        expect(order, scenario.name).toContain('backend.stop')
      }
    }

    // Even if stopBackend rejects immediately while stopSsisHost is still async, ssisHost.stop completes before installArmedUpdate without unhandled rejections.
    const failureOrder: string[] = []
    let releaseSsisStop!: () => void
    const ssisStopGate = new Promise<void>(resolveStop => { releaseSsisStop = resolveStop })
    const shutdownWithFailure = runWillQuitShutdown({
      stopBackend: () => Promise.reject(new Error('backend stop failed')),
      stopSsisHost: async () => {
        await ssisStopGate
        failureOrder.push('ssisHost.stop')
      },
      preventDefault: () => {},
      releaseSingleInstanceLock: () => {},
      flushWindowTracker: async () => { failureOrder.push('windowTracker.flush') },
      markStopped: () => { failureOrder.push('markStopped') },
      installArmedUpdate: async () => { failureOrder.push('installArmedUpdate') },
      exit: code => { failureOrder.push(`exit:${code}`) }
    })
    expect(shutdownWithFailure).toBeDefined()
    // Let the rejected stopBackend settle on microtasks and verify installArmedUpdate has NOT started yet.
    await Promise.resolve()
    await Promise.resolve()
    expect(failureOrder).not.toContain('installArmedUpdate')
    releaseSsisStop()
    await shutdownWithFailure
    expect(failureOrder.indexOf('ssisHost.stop')).toBeLessThan(failureOrder.indexOf('installArmedUpdate'))
    expect(failureOrder.indexOf('installArmedUpdate')).toBeLessThan(failureOrder.indexOf('exit:0'))

    // When both are already stopped, will-quit does not block Electron exit.
    expect(runWillQuitShutdown({
      stopBackend: undefined,
      stopSsisHost: undefined,
      preventDefault: () => { throw new Error('should not prevent') },
      releaseSingleInstanceLock: () => {},
      flushWindowTracker: async () => {},
      markStopped: () => {},
      installArmedUpdate: async () => {},
      exit: () => {}
    })).toBeUndefined()
  })

  it('is classified as isolated and OS-sensitive in VARIA_CHECK_SCOPE=os without requiring the Release .NET backend', () => {
    const file = 'tests/ssis-host-supervisor.test.ts'
    const { isolated } = classifyVitestIsolation() as { isolated: string[] }
    const { osSensitive } = classifyVitestOsScope() as { osSensitive: string[] }
    expect(isolated).toContain(file)
    expect(osSensitive).toContain(file)
    expect(needsBackend).not.toContain(file)
  })
})
