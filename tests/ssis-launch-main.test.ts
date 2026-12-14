import { describe, expect, it, vi } from 'vitest'
import { BackendError } from '../src/main/backend/errors'
import { BackendSupervisor } from '../src/main/backend/supervisor'
import { ssisLaunch } from '../src/main/ssis-launch'
import { validateRequest } from '../src/main/validation'
import { FrameKind } from '../src/shared/ipc/wire/frames'
import type { SsisExecuteRequest } from '../src/shared/ssis/schema'
import { fakeSpawn, settle } from './fixtures/fake-process'

const action = { verb: 'executePackage', folder: 'F', project: 'P', package: 'Run.dtsx', use32bit: false, parameters: [], propertyOverrides: [] } as const
const request = { connectionId: crypto.randomUUID(), requestId: crypto.randomUUID(), action }

describe('Execute Package before dispatch', () => {
  it('returns a safe local schema refusal only for Execute Package', () => {
    const invalid = { ...request, action: { ...action, folder: '', sensitive: 'do-not-echo' } }
    expect(() => validateRequest('ssis.execute', invalid)).toThrow()
    const launch = ssisLaunch('ssis.execute', invalid)!
    const refusal = launch.refusal(new Error('do-not-echo'))
    expect(refusal).toMatchObject({ startDisposition: 'notStarted', error: { code: 'INVALID_PARAMS' }, steps: [] })
    expect(JSON.stringify(refusal)).not.toContain('do-not-echo')
    expect(launch.refusal(new BackendError('DUPLICATE_REQUEST', 'Already running'))).toBeUndefined()
    expect(launch.refusal(new BackendError('CANCELLED', 'Cancelled'))).toMatchObject({ startDisposition: 'notStarted' })
    expect(ssisLaunch('ssis.execute', { action: { verb: 'createCatalog' } })).toBeUndefined()
    expect(ssisLaunch('ssis.execution', request)).toBeUndefined()
  })

  it('keeps an untracked frame, transport exceptions and failures forwarding cancellation unconfirmed', () => {
    const failed = new BackendError('CANCELLED', 'Cancelled')
    const untracked = ssisLaunch('ssis.execute', request)!
    untracked.track(undefined)
    expect(untracked.refusal(failed)).toBeUndefined()
    const launch = ssisLaunch('ssis.execute', request)!
    const onSent = launch.track(() => { throw failed })!
    expect(launch.refusal(new Error('write interrupted'))).toBeUndefined()
    expect(() => onSent(1, 1)).toThrow(failed)
    expect(launch.refusal(failed)).toBeUndefined()
  })

  it('distinguishes a valid request over the wire byte limit from the same error after dispatch', async () => {
    const fake = fakeSpawn(backend => { backend.answer = false })
    const supervisor = new BackendSupervisor({ command: 'fake', args: [], cwd: process.cwd(), packaged: false }, { spawn: fake.spawn })
    const value = '密'.repeat(4000)
    const large: SsisExecuteRequest = { ...request, action: {
      ...action,
      parameters: Array.from({ length: 256 }, (_, index) => ({ objectType: 30, dataType: 'String', name: 'Parameter' + index, value, sensitive: true })),
      propertyOverrides: Array.from({ length: 128 }, (_, index) => ({ path: 'Property' + index, value, sensitive: true }))
    } }
    const sent = vi.fn()
    const dispatch = async (params: SsisExecuteRequest) => {
      const launch = ssisLaunch('ssis.execute', params)!
      const validated = validateRequest('ssis.execute', params) as SsisExecuteRequest
      try { await supervisor.request('ssis.execute', validated, { onSent: launch.track(sent) }) }
      catch (error) {
        expect(error).toMatchObject({ code: 'TOO_LARGE' })
        return launch.refusal(error)
      }
      throw new Error('Expected a refusal.')
    }
    try {
      supervisor.start()
      await settle()
      expect(await dispatch(large)).toMatchObject({ startDisposition: 'notStarted', error: { code: 'INVALID_PARAMS' } })
      expect(sent).not.toHaveBeenCalled()
      expect(fake.last().requests).toHaveLength(0)
      const response = dispatch(request)
      await settle()
      const frame = fake.last().requests.at(-1)!
      expect(sent).toHaveBeenCalledWith(frame.id, 1)
      fake.last().send(FrameKind.RESPONSE, frame.id, 0, { error: { code: 'TOO_LARGE', message: 'Response too large.' } })
      expect(await response).toBeUndefined()
    } finally { await supervisor.stop() }
  })
})
