import { describe, expect, it, vi } from 'vitest'
import { SsisHostExecutionClient } from '../src/main/ssis-host/execution-client'
import { SsisExecutionService, type SsisExecutionServiceDeps } from '../src/main/ssis-studio/execution'

function gate() {
  let release!: () => void
  let enter!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const pending = new Promise<void>(resolve => { release = resolve })
  function wait() {
    enter()
    return pending
  }
  return { entered, release, wait }
}

const xml = { packageName: 'Daily', packageXml: '<DTS:Executable />', requiresIsolatedWindowsHost: false }
const start = { packageId: 'daily', scope: 'package' } as const
const installed = { supported: true, bands: [{ installed: true, band: '16.0' }] }

function pendingRead() {
  const read = gate()
  const invokeBackend = vi.fn().mockImplementation(async () => {
    await read.wait()
    return xml
  })
  return { read, invokeBackend }
}

function fixture(overrides: Partial<SsisExecutionServiceDeps['session']> = {}) {
  const sessions = new Map([['daily', 'one'], ['other', 'two']])
  const host = {
    supported: true,
    probe: vi.fn().mockResolvedValue(installed),
    runExecution: vi.fn().mockResolvedValue({ status: 'succeeded', elapsedMs: 1, errorCount: 0, warningCount: 0, droppedEvents: 0 }),
    stageSnapshot: vi.fn(),
    abortStage: vi.fn().mockResolvedValue({}),
    resumeExecution: vi.fn(),
    stopExecution: vi.fn(),
    cancel: vi.fn(),
    stop: vi.fn()
  }
  const client = new SsisHostExecutionClient({ host, inlineThresholdBytes: 32 })
  const launch = vi.spyOn(client, 'start')
  const service = new SsisExecutionService({
    session: {
      resolvePackageTarget: packageId => {
        const solutionSessionId = sessions.get(packageId)
        if (!solutionSessionId) throw new Error('Package no longer open.')
        return {
          packageId, solutionId: packageId, solutionSessionId, canonicalRoot: '/repo',
          canonicalPath: `/repo/${packageId}.dtsx`, relativePath: `${packageId}.dtsx`
        }
      },
      invokeBackend: vi.fn().mockResolvedValue(xml),
      ...overrides
    },
    trust: { isTrusted: async () => true },
    client
  })
  return { service, sessions, launch, host }
}

describe('SSIS pending launch ownership', () => {
  it('never sends an unclassified package to a shared host when isolation is unavailable', async () => {
    const { service, host } = fixture({
      invokeBackend: vi.fn().mockResolvedValue({ packageName: 'Daily', packageXml: xml.packageXml })
    })
    await expect(service.start(start)).resolves.toMatchObject({ supported: false, reason: 'host-unavailable' })
    expect(host.probe).not.toHaveBeenCalled()
    expect(host.runExecution).not.toHaveBeenCalled()
  })

  it('shares one host stop when renderer stop, scoped teardown and reset overlap', async () => {
    const run = gate()
    const { service, host } = fixture()
    host.runExecution.mockImplementation(async () => {
      await run.wait()
      return { status: 'cancelled', elapsedMs: 1, errorCount: 0, warningCount: 0, droppedEvents: 0 }
    })
    host.stopExecution.mockResolvedValue({ found: true, stopped: true })
    const result = await service.start(start)
    if (!result.supported) throw new Error(result.message)
    await run.entered
    const renderer = service.stop(result.runId)
    const teardown = service.stop(result.runId)
    const reset = service.reset()
    run.release()
    const [first, second] = await Promise.all([renderer, teardown, reset])
    expect(first).toMatchObject({ found: true, stopped: true })
    expect(second).toEqual(first)
    expect(host.stopExecution).toHaveBeenCalledTimes(1)
    expect(host.cancel).not.toHaveBeenCalled()
    expect(host.stop).not.toHaveBeenCalled()
    expect(service.getActiveRuns()).toEqual([])
  })

  it('invalidates a pending XML read on reset even if the package handle still resolves', async () => {
    const { read, invokeBackend } = pendingRead()
    const { service, launch } = fixture({ invokeBackend })
    const pending = service.start(start)
    await read.entered
    await service.reset()
    read.release()
    await expect(pending).rejects.toThrow(/canceled/i)
    expect(launch).not.toHaveBeenCalled()
    expect(service.getActiveRuns()).toEqual([])
  })

  it('drops only the closed solution’s read and lets a sibling package start', async () => {
    const { read, invokeBackend } = pendingRead()
    const { service, sessions, launch, host } = fixture({ invokeBackend })
    const pending = service.start(start)
    const sibling = service.start({ ...start, packageId: 'other' })
    await read.entered
    sessions.delete('daily')
    read.release()
    await expect(pending).rejects.toThrow(/canceled/i)
    await expect(sibling).resolves.toMatchObject({ supported: true, packageId: 'other' })
    expect(launch.mock.calls.map(([params]) => params.packageId)).toEqual(['other'])
    expect(host.runExecution).toHaveBeenCalledTimes(1)
  })

  it('rechecks the original solution session after host probing, before dispatching the run', async () => {
    const probe = gate()
    const { service, sessions, host } = fixture()
    host.probe.mockImplementation(async () => {
      await probe.wait()
      return installed
    })
    const pending = service.start(start)
    await probe.entered
    sessions.set('daily', 'reopened')
    probe.release()
    await expect(pending).resolves.toMatchObject({ supported: false, message: expect.stringMatching(/canceled/i) })
    expect(host.runExecution).not.toHaveBeenCalled()
    expect(service.getActiveRuns()).toEqual([])
  })

  it('discards an already staged payload when its owner disappears before execution', async () => {
    const stage = gate()
    const { service, sessions, host } = fixture({
      invokeBackend: vi.fn().mockResolvedValue({ ...xml, packageXml: xml.packageXml.repeat(3) })
    })
    host.stageSnapshot.mockImplementation(async () => {
      await stage.wait()
      return { stageId: 'staged', generation: 1 }
    })
    await expect(service.start(start)).resolves.toMatchObject({ supported: true })
    await stage.entered
    sessions.delete('daily')
    stage.release()
    await vi.waitFor(() => expect(service.getActiveRuns()).toEqual([]))
    expect(host.abortStage).toHaveBeenCalledWith('staged', { generation: 1 })
    expect(host.runExecution).not.toHaveBeenCalled()
  })

  it('aborts a pending project stream without reading the next chunk after close', async () => {
    const chunk = gate()
    const invokeBackend = vi.fn()
      .mockResolvedValueOnce({ totalBytes: 2, chunked: true, chunkCount: 2, streamId: 'stream' })
      .mockImplementationOnce(async () => { await chunk.wait(); return { dataBase64: 'YQ==' } })
      .mockResolvedValue({})
    const { service, launch } = fixture({
      resolvePackageTarget: () => ({
        packageId: 'daily', projectId: 'p', canonicalRoot: '/repo', canonicalPath: '/repo/daily.dtsx', relativePath: 'daily.dtsx'
      }),
      resolveConnectionProject: () => ({
        projectId: 'p', projectName: 'P', projectKey: 'p', solutionSessionId: 'one', packages: [],
        canonicalRoot: '/repo', canonicalPath: '/repo/p.dtproj', isStandalone: false
      }),
      invokeBackend
    })
    const pending = service.start(start)
    await chunk.entered
    await service.reset()
    chunk.release()
    await expect(pending).rejects.toThrow(/canceled/i)
    expect(invokeBackend.mock.calls.slice(1).map(([, params]) => params)).toEqual([
      { streamId: 'stream', chunkIndex: 0 },
      { streamId: 'stream', chunkIndex: 0, abort: true }
    ])
    expect(launch).not.toHaveBeenCalled()
  })
})
