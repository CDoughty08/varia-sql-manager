import { describe, expect, it, vi } from 'vitest'
import type { VariaApi } from '../src/shared/contracts'
import { longRunLimits, longRunMessages } from '../src/shared/long-runs'
import { LongRunService } from '../src/renderer/src/services/long-runs'

const service = () => {
  const api = { setLongRuns: vi.fn<VariaApi['setLongRuns']>(async () => ({ ok: true, value: undefined })) }
  return { api, runs: new LongRunService({ api }) }
}

describe('LongRunService', () => {
  it('refuses a close, a Disconnect of the run\'s server and Restart while a run is registered, naming the first run', () => {
    const { runs } = service()
    expect([runs.closeRefusal(), runs.disconnectRefusal('a'), runs.restartRefusal()]).toEqual([undefined, undefined, undefined])
    const restore = runs.begin({ kind: 'restore', connectionId: 'a', server: 'sql-a' })
    runs.begin({ kind: 'backup', connectionId: 'b', server: 'sql-b' })
    expect(runs.closeRefusal()).toBe(longRunMessages.close({ kind: 'restore', server: 'sql-a' }))
    expect(runs.disconnectRefusal('a')).toBe('A restore is running on sql-a. Stop it first.')
    expect(runs.disconnectRefusal('b')).toBe('A backup is running on sql-b. Stop it first.')
    expect(runs.disconnectRefusal('c')).toBeUndefined()
    expect(runs.restartRefusal()).toBe('A restore is running on sql-a. Stop it first.')
    restore.dispose()
    expect(runs.disconnectRefusal('a')).toBeUndefined()
    expect(runs.restartRefusal()).toBe('A backup is running on sql-b. Stop it first.')
  })
  it('tells a refused run\'s owner, which shows it where the user is looking, but not for a question a picker asks', () => {
    const { runs } = service()
    const refused = vi.fn<(message: string) => void>()
    const run = runs.begin({ kind: 'restore', connectionId: 'a', server: 'sql-a', refused })
    expect(runs.disconnectRefusal('a')).toBeDefined()
    expect(refused).not.toHaveBeenCalled()
    expect(runs.closeRefusal()).toBe(longRunMessages.close({ kind: 'restore', server: 'sql-a' }))
    expect(runs.restartRefusal()).toBe('A restore is running on sql-a. Stop it first.')
    expect(refused.mock.calls).toEqual([[longRunMessages.close({ kind: 'restore', server: 'sql-a' })], ['A restore is running on sql-a. Stop it first.']])
    // An owner that throws does not stop the refusal; an ended run's owner hears nothing more.
    refused.mockImplementation(() => { throw new Error('gone') })
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(runs.closeRefusal()).toBeDefined()
    expect(reported).toHaveBeenCalledOnce()
    reported.mockRestore()
    run.dispose()
    refused.mockClear()
    runs.begin({ kind: 'verify', connectionId: 'b', server: 'sql-b' })
    expect(runs.closeRefusal()).toBe(longRunMessages.close({ kind: 'verify', server: 'sql-b' }))
    expect(refused).not.toHaveBeenCalled()
  })
  it('ends a run once, however often it is disposed, and keeps two runs of one kind apart', () => {
    const { runs } = service()
    const first = runs.begin({ kind: 'restore', connectionId: 'a', server: 'sql-a' })
    runs.begin({ kind: 'restore', connectionId: 'a', server: 'sql-a' })
    first.dispose()
    first.dispose()
    expect(runs.getSnapshot().runs).toHaveLength(1)
    expect(runs.disconnectRefusal('a')).toBeDefined()
  })
  it('tells main its runs on every change, bounded as main\'s schema allows, with the total counting the rest', () => {
    const { api, runs } = service()
    const handles = Array.from({ length: longRunLimits.runs + 2 }, (_, index) => runs.begin({ kind: 'verify', connectionId: String(index), server: index ? `sql-${index}` : 'x'.repeat(longRunLimits.server + 10) }))
    const last = api.setLongRuns.mock.lastCall![0]
    expect(last.total).toBe(longRunLimits.runs + 2)
    expect(last.runs).toHaveLength(longRunLimits.runs)
    expect(last.runs[0].server).toHaveLength(longRunLimits.server)
    handles.forEach(handle => handle.dispose())
    expect(api.setLongRuns).toHaveBeenLastCalledWith({ runs: [], total: 0, serverTotal: 0 })
    expect(api.setLongRuns).toHaveBeenCalledTimes(2 * handles.length)
  })
  it('gates restartRefusal and disconnectRefusal on server-scoped runs while keeping local runs in closeRefusal and prioritizing server runs in the 16-item slice', () => {
    const { api, runs } = service()
    const localRefused = vi.fn<(message: string) => void>()
    const local = runs.begin({ kind: 'ssis.localRun', connectionId: 'local', server: 'SalesEtl.dtsx', refused: localRefused })
    expect(runs.restartRefusal()).toBeUndefined()
    expect(runs.disconnectRefusal('local')).toBeUndefined()
    expect(runs.closeRefusal()).toBe(longRunMessages.close({ kind: 'ssis.localRun', server: 'SalesEtl.dtsx' }))
    expect(localRefused).toHaveBeenCalledOnce()
    expect(api.setLongRuns).toHaveBeenLastCalledWith({
      runs: [{ kind: 'ssis.localRun', scope: 'local', server: 'SalesEtl.dtsx' }],
      total: 1,
      serverTotal: 0
    })

    // Fill more than 16 local runs, then register a server-scoped ssis.deploy run: server runs come first in the slice.
    const extras = Array.from({ length: longRunLimits.runs }, (_, i) => runs.begin({ kind: 'ssis.localRun', connectionId: `l-${i}`, server: `Pkg${i}.dtsx` }))
    const deploy = runs.begin({ kind: 'ssis.deploy', connectionId: 'sql-1', server: 'sql-prod' })
    expect(runs.restartRefusal()).toBe('An SSIS deployment is running on sql-prod. Stop it first.')
    expect(runs.disconnectRefusal('sql-1')).toBe('An SSIS deployment is running on sql-prod. Stop it first.')
    const last = api.setLongRuns.mock.lastCall![0]
    expect(last.total).toBe(longRunLimits.runs + 2)
    expect(last.serverTotal).toBe(1)
    expect(last.runs).toHaveLength(longRunLimits.runs)
    expect(last.runs[0]).toEqual({ kind: 'ssis.deploy', scope: 'server', server: 'sql-prod' })

    deploy.dispose()
    extras.forEach(handle => handle.dispose())
    local.dispose()
    expect(api.setLongRuns).toHaveBeenLastCalledWith({ runs: [], total: 0, serverTotal: 0 })

    // Passing a mismatched scope for a kind is rejected rather than emitting invalid wire state.
    expect(() => runs.begin({ kind: 'ssis.localRun', connectionId: '', server: 'Pkg.dtsx', scope: 'server' })).toThrow(/requires scope "local"/)
    expect(() => runs.begin({ kind: 'ssis.deploy', connectionId: 'sql-1', server: 'sql-prod', scope: 'local' })).toThrow(/requires scope "server"/)
    expect(() => runs.begin({ kind: 'ssis.envSync', connectionId: 'sql-1', server: 'sql-prod', scope: 'local' })).toThrow(/requires scope "server"/)
    const envSync = runs.begin({ kind: 'ssis.envSync', connectionId: 'sql-1', server: 'sql-prod', scope: 'server' })
    expect(runs.restartRefusal()).toBe('An SSIS environment sync is running on sql-prod. Stop it first.')
    expect(runs.disconnectRefusal('sql-1')).toBe('An SSIS environment sync is running on sql-prod. Stop it first.')
    envSync.dispose()
  })
  it('stays usable when main cannot be told, and stops telling it once disposed', async () => {
    const { api, runs } = service()
    api.setLongRuns.mockRejectedValueOnce(new Error('IPC lost'))
    const run = runs.begin({ kind: 'shrink', connectionId: 'a', server: 'sql-a' })
    await Promise.resolve()
    expect(runs.restartRefusal()).toBe('A shrink is running on sql-a. Stop it first.')
    runs.dispose()
    run.dispose()
    expect(api.setLongRuns).toHaveBeenCalledOnce()
  })
})
