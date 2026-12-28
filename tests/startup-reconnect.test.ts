import { describe, expect, it, vi } from 'vitest'
import type { ConnectionTarget, PersistedConnectionTarget } from '../src/shared/connection-targets'
import { defaultSettings, settingDef } from '../src/shared/settings/catalog'
import { ConnectionTargetService } from '../src/renderer/src/services/connection-targets'
import { StartupReconnectService, type StartupReconnectAttempt, type StartupReconnectResult } from '../src/renderer/src/services/startup-reconnect'
import type { SqlServerTargetOptions } from '../src/shared/connection-targets'

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
const record = (value: number, patch: Partial<PersistedConnectionTarget> = {}): PersistedConnectionTarget => ({
  id: id(value), options: { server: 'sql-prod', database: 'Sales', authentication: 'windows', trustServerCertificate: false },
  details: { autoReconnect: 'inherit' }, inExplorer: true, resumeWanted: true,
  expectedPrincipal: { provider: 'sqlserver', authentication: (patch.options as SqlServerTargetOptions | undefined)?.authentication ?? 'windows', id: 'DOMAIN\\alex' }, ...patch
})
const credential = { profileId: id(90), revision: id(91) }
const saved = (value: number) => record(value, {
  options: { server: 'sql-prod', database: 'Sales', authentication: 'sql', username: 'alex', trustServerCertificate: false }, credential
})
function fixture(records: readonly PersistedConnectionTarget[], globalDefault = () => true, canStart = () => true) {
  const registry = new ConnectionTargetService()
  registry.restore({ version: 1, targets: records })
  const attempts: { target: ConnectionTarget; request: StartupReconnectAttempt; resolve: (result: StartupReconnectResult) => void; reject: (error: Error) => void }[] = []
  const started = new Map<string, (() => void)[]>()
  const service = new StartupReconnectService(registry, (target, request) => new Promise((resolve, reject) => {
    attempts.push({ target, request, resolve, reject })
    for (const notify of started.get(target.id) ?? []) notify()
  }), globalDefault, canStart)
  const next = (value: number, count = 1) => {
    const ready = () => attempts.filter(attempt => attempt.target.id === id(value)).length >= count
    return ready() ? Promise.resolve() : new Promise<void>(resolve => started.set(id(value), [...started.get(id(value)) ?? [], () => { if (ready()) resolve() }]))
  }
  return { registry, service, attempts, next }
}

describe('startup reconnect scheduling', () => {
  it('skips a target without its previous account, which main would refuse in the background', () => {
    const { service, attempts } = fixture([record(1, { expectedPrincipal: undefined }), record(2)])
    service.start(1)
    expect(attempts.map(attempt => attempt.target.id)).toEqual([id(2)])
  })

  it('defaults on and describes the global preference in Options', () => {
    expect(defaultSettings['environment.connections.autoReconnect']).toBe(true)
    expect(settingDef('environment.connections.autoReconnect')).toMatchObject({ page: 'environment.connections', type: 'boolean' })
  })

  it('starts two at a time, retains target order and never retries within one generation', async () => {
    const { service, attempts, next } = fixture([record(1), record(2), record(3), record(4)])
    expect(service.start(1)).toBe(true)
    expect(attempts.map(attempt => attempt.target.id)).toEqual([id(1), id(2)])
    expect(attempts[0].request).toMatchObject({ generation: 1, mode: 'background', credentialIntent: 'preserve' })
    attempts[0].reject(new Error('Network unavailable'))
    await next(3)
    expect(attempts.map(attempt => attempt.target.id)).toEqual([id(1), id(2), id(3)])
    attempts[1].resolve({})
    await next(4)
    attempts[2].resolve({})
    attempts[3].resolve({})
    await service.whenIdle()
    expect(service.start(1)).toBe(false)
    expect(service.start(0)).toBe(false)
    expect(attempts).toHaveLength(4)
    service.dispose()
  })

  it('applies global and per-target policy without reviving explicit disconnect or removed roots', async () => {
    const { service, attempts } = fixture([
      record(1), record(2, { details: { autoReconnect: 'on' } }), record(3, { details: { autoReconnect: 'off' } }),
      record(4, { resumeWanted: false, details: { autoReconnect: 'on' } }), record(5, { inExplorer: false })
    ], () => false)
    service.start(1)
    expect(attempts.map(attempt => attempt.target.id)).toEqual([id(2)])
    attempts[0].resolve({})
    await service.whenIdle()
    service.dispose()
  })

  it('says once how each target of a targeted connect ended, with the shared reason of those a refused password stopped', async () => {
    const { service, attempts, next, registry } = fixture([record(1), saved(2), saved(3), record(4), record(5)])
    const ended: [string, string | undefined][] = []
    expect(service.reconnectTargets(1, [1, 2, 3, 4, 5].map(id), (target, result) => ended.push([target, result?.connectionId ?? result?.failure?.error]))).toBe(5)
    // A foreground connect interrupts the first one: it runs again, so it has not ended.
    const manual = service.beginManual()
    attempts[0].resolve({ interrupted: true })
    attempts[1].resolve({ failure: { ok: false, error: 'Login failed.' }, credentialRejected: true })
    await vi.waitFor(() => expect(ended).toEqual([[id(2), 'Login failed.'], [id(3), 'Login failed.']]))
    manual.dispose()
    await next(1, 2)
    await next(4)
    registry.removeFromExplorer(id(5))
    attempts[2].resolve({ connectionId: 'c1' })
    attempts[3].resolve({ failure: { ok: false, error: 'Unreachable.' } })
    await service.whenIdle()
    expect(ended).toEqual([[id(2), 'Login failed.'], [id(3), 'Login failed.'], [id(5), undefined], [id(1), 'c1'], [id(4), 'Unreachable.']])
    service.dispose()
  })

  it('tells a target the user took back from one that got no answer, and gives a queued one its own Reconnect\'s answer', async () => {
    const { service, attempts, next, registry } = fixture([1, 2, 3, 4, 5].map(value => record(value)))
    const ended: Record<string, unknown> = {}
    service.reconnectTargets(1, [1, 2, 3, 4, 5].map(id), (target, result) => { ended[target] = result ?? 'none' })
    // Reconnect on the third pauses the first two, which run again after it.
    const third = service.reconnect(id(3), 1)
    attempts[0].resolve({ interrupted: true })
    attempts[1].resolve({ interrupted: true })
    await next(3)
    expect(ended).toEqual({})
    attempts[2].resolve({ connectionId: 'c3' })
    expect(await third).toMatchObject({ status: 'connected' })
    expect(ended).toEqual({ [id(3)]: { connectionId: 'c3' } })
    await next(2, 2)
    registry.removeFromExplorer(id(1))
    registry.removeFromExplorer(id(5))
    attempts[3].resolve({ interrupted: true })
    attempts[4].resolve({ interrupted: true })
    await next(4)
    attempts[5].resolve({})
    await service.whenIdle()
    expect(ended).toEqual({ [id(1)]: { cancelled: true }, [id(2)]: { interrupted: true }, [id(3)]: { connectionId: 'c3' }, [id(4)]: {}, [id(5)]: { cancelled: true } })
    service.dispose()
  })

  it('tells both calls how a target ended that was still queued when the second one came on a new backend', async () => {
    const { service, attempts, next } = fixture([1, 2, 3].map(value => record(value)))
    const first: string[] = [], second: string[] = []
    expect(service.reconnectTargets(1, [1, 2, 3].map(id), target => first.push(target))).toBe(3)
    expect(service.reconnectTargets(2, [1, 2, 3].map(id), target => second.push(target))).toBe(1)
    attempts[0].resolve({ interrupted: true })
    attempts[1].resolve({ interrupted: true })
    await next(3)
    expect([first, second]).toEqual([[id(1), id(2)], []])
    attempts[2].resolve({ connectionId: 'c3' })
    await service.whenIdle()
    expect([first, second]).toEqual([[id(1), id(2), id(3)], [id(3)]])
    service.dispose()
  })

  it.each([
    ['Reconnect All', (service: StartupReconnectService) => service.reconnectAll(2)],
    ['Connect Folder on another folder', (service: StartupReconnectService) => service.reconnectTargets(2, [id(9)])]
  ])('tells who waits for a queued target that %s on a new backend leaves out', async (_name, again) => {
    const { service } = fixture([1, 2, 3].map(value => record(value, { resumeWanted: false })))
    const ended: string[] = []
    service.reconnectTargets(1, [1, 2, 3].map(id), target => ended.push(target))
    expect(again(service)).toBe(0)
    expect(ended).toEqual([id(3)])
    service.dispose()
  })

  it('drops removed queued targets and aborts removed active targets immediately', async () => {
    const { registry, service, attempts } = fixture([record(1), record(2), record(3)])
    service.start(1)
    registry.removeFromExplorer(id(1))
    registry.removeFromExplorer(id(3))
    expect(attempts[0].request.signal.aborted).toBe(true)
    expect(attempts[1].request.signal.aborted).toBe(false)
    attempts.forEach(attempt => attempt.resolve({}))
    await service.whenIdle()
    expect(attempts).toHaveLength(2)
    service.dispose()
  })

  it('gives manual attempts priority and resumes interrupted and unattempted targets in target order', async () => {
    const { service, attempts, next } = fixture([record(1), record(2), record(3)])
    service.start(1)
    const manual = service.beginManual()
    expect(attempts.every(attempt => attempt.request.signal.aborted)).toBe(true)
    attempts.forEach(attempt => attempt.resolve({ interrupted: true }))
    // A second manual attempt keeps the queue paused until both have ended.
    const secondManual = service.beginManual()
    manual.dispose()
    await Promise.resolve()
    expect(attempts).toHaveLength(2)
    secondManual.dispose()
    await next(2, 2)
    expect(attempts.map(attempt => attempt.target.id)).toEqual([id(1), id(2), id(1), id(2)])
    attempts[2].resolve({})
    await next(3)
    attempts[3].resolve({})
    attempts[4].resolve({})
    await service.whenIdle()
    expect(attempts.map(attempt => attempt.target.id)).toEqual([id(1), id(2), id(1), id(2), id(3)])
    service.dispose()
  })

  it('pauses queued admission while documents are busy without consuming targets', async () => {
    let idle = false
    const { service, attempts, next } = fixture([record(1), record(2), record(3)], () => true, () => idle)
    service.start(1)
    expect(attempts).toHaveLength(0)
    idle = true
    service.refresh()
    expect(attempts).toHaveLength(2)
    idle = false
    attempts[0].resolve({})
    attempts[1].resolve({})
    await Promise.resolve()
    expect(attempts).toHaveLength(2)
    idle = true
    service.refresh()
    await next(3)
    attempts[2].resolve({})
    await service.whenIdle()
    service.dispose()
  })

  it('settles admitted work under a close pause without waiting for its interrupted or untouched queue', async () => {
    const { service, attempts, next } = fixture([record(1), record(2), record(3)])
    service.start(1)
    expect(attempts[0].request.beginAcceptance()).toBe(true)
    const paused = service.beginManual(true)
    let settled = false, idle = false
    const active = service.whenActiveSettled().then(() => { settled = true })
    const all = service.whenIdle().then(() => { idle = true })
    expect(attempts[0].request.signal.aborted).toBe(false)
    expect(attempts[1].request.signal.aborted).toBe(true)
    attempts[1].resolve({ interrupted: true })
    await Promise.resolve()
    expect(settled).toBe(false)
    attempts[0].resolve({})
    await active
    expect(idle).toBe(false)
    expect(attempts).toHaveLength(2)
    await expect(service.whenActiveSettled()).resolves.toBeUndefined()
    paused.dispose()
    await next(2, 2)
    await next(3)
    attempts[2].resolve({})
    attempts[3].resolve({})
    await all
    service.dispose()
  })

  it('does not let foreground preemption undo adoption or drop its final attachment work', async () => {
    const { service, attempts, next } = fixture([record(1), record(2), record(3)])
    service.start(1)
    expect(attempts[0].request.beginAcceptance()).toBe(true)
    const foreground = service.beginManual()
    expect(attempts[0].request.signal.aborted).toBe(false)
    expect(attempts[1].request.signal.aborted).toBe(true)
    expect(attempts[1].request.beginAcceptance()).toBe(false)
    attempts[0].resolve({})
    attempts[1].resolve({ interrupted: true })
    await Promise.resolve()
    foreground.dispose()
    await next(2, 2)
    await next(3)
    attempts[2].resolve({})
    attempts[3].resolve({})
    await service.whenIdle()
    expect(attempts.map(attempt => attempt.target.id)).toEqual([id(1), id(2), id(2), id(3)])
    service.dispose()
  })

  it('does not revive explicitly cancelled or removed preempted targets', async () => {
    const { registry, service, attempts, next } = fixture([record(1), record(2), record(3)])
    service.start(1)
    const foreground = service.beginManual()
    service.cancel(id(1))
    registry.removeFromExplorer(id(3))
    attempts[0].resolve({ interrupted: true })
    attempts[1].resolve({ interrupted: true })
    await Promise.resolve()
    foreground.dispose()
    await next(2, 2)
    attempts[2].resolve({})
    await service.whenIdle()
    expect(attempts.map(attempt => attempt.target.id)).toEqual([id(1), id(2), id(2)])
    service.dispose()
  })

  it('does not retry an already completed failure merely because foreground work preempted its reply', async () => {
    const { service, attempts, next } = fixture([record(1), record(2), record(3)])
    service.start(1)
    const foreground = service.beginManual()
    attempts[0].resolve({})
    attempts[1].resolve({ interrupted: true })
    await Promise.resolve()
    foreground.dispose()
    await next(2, 2)
    await next(3)
    attempts[2].resolve({})
    attempts[3].resolve({})
    await service.whenIdle()
    expect(attempts.map(attempt => attempt.target.id)).toEqual([id(1), id(2), id(2), id(3)])
    service.dispose()
  })

  it('blocks a rejected saved-secret revision, cancels its active sibling and continues other credentials', async () => {
    const { service, attempts, next } = fixture([saved(1), saved(2), saved(3), record(4)])
    service.start(1)
    attempts[0].resolve({ credentialRejected: true })
    await next(4)
    expect(attempts[1].request.signal.aborted).toBe(true)
    expect(attempts.map(attempt => attempt.target.id)).toEqual([id(1), id(2), id(4)])
    attempts[1].resolve({})
    attempts[2].resolve({})
    await service.whenIdle()
    expect(service.start(2)).toBe(true)
    expect(attempts.map(attempt => attempt.target.id)).toEqual([id(1), id(2), id(4), id(4)])
    attempts[3].resolve({})
    await service.whenIdle()
    service.dispose()
  })

  it('lets both explicit callers prompt when their shared saved credential is rejected', async () => {
    const { service, attempts } = fixture([saved(1), saved(2)])
    const first = service.reconnect(id(1), 1), second = service.reconnect(id(2), 1)
    const failure = { ok: false as const, error: 'The saved credential was rejected.', connectionFailure: 'credentials-required' as const }
    attempts[0].resolve({ credentialRejected: true, failure })
    expect(await first).toEqual({ status: 'prompt', failure })
    expect(attempts[1].request.signal.aborted).toBe(false)
    attempts[1].resolve({ failure })
    expect(await second).toEqual({ status: 'prompt', failure })
    service.dispose()
  })

  it('admits explicit reconnects during another foreground connect, and stops them during close', async () => {
    const { service, attempts } = fixture([record(1), record(2)])
    const foreground = service.beginManual()
    const pending = service.reconnect(id(1), 1)
    expect(attempts).toHaveLength(1)
    const closing = service.beginManual(true)
    expect(attempts[0].request.signal.aborted).toBe(true)
    expect(await service.reconnect(id(2), 1)).toEqual({ status: 'cancelled' })
    expect(attempts).toHaveLength(1)
    attempts[0].resolve({ interrupted: true })
    expect(await pending).toEqual({ status: 'cancelled' })
    closing.dispose()
    const next = service.reconnect(id(2), 1)
    expect(attempts).toHaveLength(2)
    attempts[1].resolve({ connectionId: id(20) })
    expect(await next).toEqual({ status: 'connected', connectionId: id(20) })
    foreground.dispose()
    service.dispose()
  })

  it('releases a pending details review before a waiting close takes its checkpoint', async () => {
    const target = record(1), { service, attempts } = fixture([target])
    const pending = service.reconnect(target.id, 0)
    expect(attempts[0].request.beginAcceptance()).toBe(true)
    const closing = service.beginManual(true), abandon = vi.fn()
    const checkpoint = service.whenActiveSettled().then(() => expect(abandon).toHaveBeenCalledWith(true))
    attempts[0].resolve({ review: {
      id: id(20), targetId: target.id, generation: 0, bindingRevision: 0, reused: true, current: target.details, selected: target.details,
      association: { current: () => true, adopted() {}, complete() {}, abandon, yieldTo: () => () => {} }
    } })
    await checkpoint
    expect(await pending).toEqual({ status: 'cancelled' })
    closing.dispose()
    service.dispose()
  })

  it.each(['unknown', 'declined', 'restarted', 'cancelled'] as const)('reports an acknowledgement failure only for its current target (%s)', async outcome => {
    const target = record(1), { service, registry, attempts } = fixture([target])
    const handle = { id: id(20), generation: 0 }
    const pending = service.reconnect(target.id, handle.generation), { request, resolve } = attempts[0]
    const operation = registry.beginConnect(target.id, handle.generation, id(21))!
    expect(request.beginAcceptance()).toBe(true)
    registry.completeConnect(operation, handle, { principal: target.expectedPrincipal! })
    request.adopted(target.id, handle)
    if (outcome === 'declined') {
      expect(request.finishAttachment()).toBe(true)
      registry.markHandleLost(handle, 'cancelled')
    }
    if (outcome === 'restarted') registry.markLostBefore(handle.generation + 1)
    if (outcome === 'cancelled') service.cancel(target.id)
    const failure = { ok: false as const, error: 'The connection receipt was not acknowledged.' }
    resolve({ failure })
    expect(await pending).toEqual(outcome === 'unknown' || outcome === 'declined' ? { status: 'failed', failure } : { status: 'cancelled' })
    service.dispose()
  })

  it('does not treat network, storage or TLS failures as saved-secret rejection', async () => {
    const { service, attempts, next } = fixture([saved(1), saved(2), saved(3)])
    service.start(1)
    attempts[0].reject(new Error('Keyring unavailable'))
    await next(3)
    expect(attempts[1].request.signal.aborted).toBe(false)
    attempts[1].resolve({})
    attempts[2].resolve({})
    await service.whenIdle()
    service.dispose()
  })

  it('permits a newly replaced saved-secret revision in a later restore generation', async () => {
    const { registry, service, attempts } = fixture([saved(1)])
    service.start(1)
    attempts[0].resolve({ credentialRejected: true })
    await service.whenIdle()
    registry.restore({ version: 1, targets: [{ ...saved(1), credential: { ...credential, revision: id(92) } }] })
    service.start(2)
    expect(attempts).toHaveLength(2)
    expect(attempts[1].target.credential?.revision).toBe(id(92))
    attempts[1].resolve({})
    await service.whenIdle()
    service.dispose()
  })

  it('skips live or already-pending targets but permits unexpected lost targets', async () => {
    const { registry, service, attempts } = fixture([record(1), record(2)])
    const operation = registry.beginConnect(id(1), 0, id(100))!
    registry.completeConnect(operation, { id: id(101), generation: 0 }, { principal: { provider: 'sqlserver', authentication: 'windows', id: 'DOMAIN\\alex' } })
    registry.beginConnect(id(2), 0, id(102))
    service.start(0)
    expect(attempts).toHaveLength(0)
    registry.markLostBefore(1)
    service.start(1)
    expect(attempts.map(attempt => attempt.target.id)).toEqual([id(1), id(2)])
    attempts.forEach(attempt => attempt.resolve({}))
    await service.whenIdle()
    service.dispose()
  })

  it('cancels a queued target without affecting another target or allowing another pass', async () => {
    const { service, attempts } = fixture([record(1), record(2), record(3)])
    service.start(1)
    service.cancel(id(1))
    service.cancel(id(3))
    expect(attempts[0].request.signal.aborted).toBe(true)
    expect(attempts[1].request.signal.aborted).toBe(false)
    attempts.forEach(attempt => attempt.resolve({}))
    await service.whenIdle()
    expect(service.start(1)).toBe(false)
    expect(attempts).toHaveLength(2)
    service.dispose()
  })

  it('observes global setting changes during an attempt and before starting queued targets', async () => {
    let enabled = true
    const { service, attempts } = fixture([record(1), record(2), record(3)], () => enabled)
    service.start(1)
    enabled = false
    service.refresh()
    expect(attempts.every(attempt => attempt.request.signal.aborted)).toBe(true)
    attempts.forEach(attempt => attempt.resolve({}))
    await service.whenIdle()
    expect(attempts).toHaveLength(2)
    service.dispose()
  })

  it('waits for old canceled attempts before starting the same target in a newer generation', async () => {
    const { service, attempts } = fixture([record(1)])
    service.start(1)
    service.start(2)
    expect(attempts).toHaveLength(1)
    expect(attempts[0].request.signal.aborted).toBe(true)
    const done = service.whenIdle()
    attempts[0].resolve({})
    // Await the actual second invocation, rather than relying on a timer.
    await Promise.resolve()
    expect(attempts).toHaveLength(2)
    expect(attempts[1].request.generation).toBe(2)
    attempts[1].resolve({})
    await done
    service.dispose()
  })

  it('disposes without waiting on providers and cannot start or resume more work', async () => {
    const { service, attempts } = fixture([record(1), record(2), record(3)])
    service.start(1)
    const done = service.whenIdle()
    const active = service.whenActiveSettled()
    service.dispose()
    await done
    await active
    await service.whenIdle()
    await service.whenActiveSettled()
    expect(attempts.every(attempt => attempt.request.signal.aborted)).toBe(true)
    expect(service.start(2)).toBe(false)
    service.beginManual().dispose()
    attempts.forEach(attempt => attempt.resolve({}))
    expect(attempts).toHaveLength(2)
  })

  it('runs manual Reconnect All 2-at-a-time for offline Explorer targets with resume intent, even when autoReconnect is off', async () => {
    const unrememberedSql = record(5, {
      options: { server: 'sql-pwd', database: 'master', authentication: 'sql', username: 'sa', trustServerCertificate: false },
      credential: undefined
    })
    const { registry, service, attempts, next } = fixture([
      record(1, { details: { autoReconnect: 'off' } }),
      record(2, { details: { autoReconnect: 'inherit' } }),
      record(3, { details: { autoReconnect: 'off' } }),
      record(4, { resumeWanted: false }),
      unrememberedSql,
      record(6, { inExplorer: false }),
      record(7, { expectedPrincipal: undefined })
    ], () => false)

    // Automatic startup pass does nothing when autoReconnect is off.
    expect(service.start(1)).toBe(true)
    expect(attempts).toHaveLength(0)

    // Simulate backend restart to generation 2: targets become lost, still eligible for manual Reconnect All.
    const changes: boolean[] = []
    const unsubscribe = service.subscribe(() => changes.push(service.canReconnectAll()))
    registry.markLostBefore(2)
    expect(service.canReconnectAll()).toBe(true)

    expect(service.reconnectAll(2)).toBe(3)
    // With 3 offline targets (2 active + 1 queued), none remain unqueued, so canReconnectAll flips false immediately.
    expect(service.canReconnectAll()).toBe(false)
    expect(changes.at(-1)).toBe(false)
    expect(service.reconnectAll(2)).toBe(0)
    expect(attempts.map(attempt => attempt.target.id)).toEqual([id(1), id(2)])
    expect(attempts[0].request).toMatchObject({ explicit: false, requested: true, generation: 2, mode: 'background', credentialIntent: 'preserve' })

    attempts[0].resolve({})
    await next(3)
    expect(attempts.map(attempt => attempt.target.id)).toEqual([id(1), id(2), id(3)])
    // Targets 1-3 remain disconnected after failure so canReconnectAll flips back true once an attempt finishes, unless rejected.
    attempts[1].resolve({})
    attempts[2].resolve({})
    await service.whenIdle()
    expect(service.canReconnectAll()).toBe(true)

    // Close pause disables canReconnectAll and notifies subscribers until disposed.
    const closing = service.beginManual(true)
    expect(service.canReconnectAll()).toBe(false)
    expect(changes.at(-1)).toBe(false)
    closing.dispose()
    expect(service.canReconnectAll()).toBe(true)
    expect(changes.at(-1)).toBe(true)

    // Stale generation is ignored.
    expect(service.reconnectAll(1)).toBe(0)
    unsubscribe()
    service.dispose()
  })

  it('excludes targets whose saved credential was rejected and notifies subscribers immediately', async () => {
    const sqlTarget = record(1, {
      options: { server: 'sql-cred', database: 'master', authentication: 'sql', username: 'sa', trustServerCertificate: false },
      credential: { profileId: id(90), revision: id(91) }
    })
    const { registry, service, attempts } = fixture([sqlTarget], () => false)
    const changes: boolean[] = []
    const unsubscribe = service.subscribe(() => changes.push(service.canReconnectAll()))
    registry.markLostBefore(2)
    expect(service.canReconnectAll()).toBe(true)

    expect(service.reconnectAll(2)).toBe(1)
    expect(service.canReconnectAll()).toBe(false)
    expect(attempts).toHaveLength(1)

    // Main rejects the saved credential binding: target stays offline but is no longer eligible for bulk reconnect.
    attempts[0].resolve({ credentialRejected: true })
    await service.whenIdle()
    expect(service.canReconnectAll()).toBe(false)
    expect(changes).toEqual([false])
    expect(service.reconnectAll(2)).toBe(0)
    unsubscribe()
    service.dispose()
  })

  it('skips targets with interactive-required failure reasons and respects preemption in manual Reconnect All', async () => {
    const { registry, service, attempts, next } = fixture([record(1), record(2), record(3)], () => false)
    // Mark target 2 as sign-in-required via a failed connect attempt.
    registry.markLostBefore(1)
    const op = registry.beginConnect(id(2), 1, id(200))!
    registry.failConnect(op, 'sign-in-required')

    expect(service.reconnectAll(1)).toBe(2)
    expect(attempts.map(attempt => attempt.target.id)).toEqual([id(1), id(3)])

    // Foreground manual connect preempts bulk pass and resumes remaining target in order.
    const manual = service.beginManual()
    expect(attempts.every(attempt => attempt.request.signal.aborted)).toBe(true)
    attempts[0].resolve({ interrupted: true })
    attempts[1].resolve({})
    manual.dispose()
    await next(1, 2)
    expect(attempts.at(-1)!.target.id).toBe(id(1))
    attempts.at(-1)!.resolve({})
    await service.whenIdle()
    service.dispose()
  })
})
