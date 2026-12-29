import { describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { ConnectionAuthenticationGuard } from '../src/main/connection-authentication'
import { sanitizeRecoveryWriteTarget } from '../src/main/recovery-write'
import { connectionTargetLimits, connectionTargetOptions, findMatchingLiveSqlServerTarget, type ConnectionTarget, type ConnectionWorkspace } from '../src/shared/connection-targets'
import type { RecoveryWrite } from '../src/shared/files/recovery'
import type { ConnectionOptions } from '../src/shared/contracts'

const options: ConnectionOptions = { server: 'server', database: 'Sales', authentication: 'sql', username: 'reader', trustServerCertificate: false }
const principal = { provider: 'sqlserver', authentication: 'sql', id: 'actual-reader' } as const
function fixture() {
  const id = randomUUID(), credential = { profileId: randomUUID(), revision: randomUUID() }
  const target = { id, options: connectionTargetOptions(options), details: { autoReconnect: 'inherit' as const }, expectedPrincipal: principal, credential, inExplorer: true, resumeWanted: true }
  const workspace: ConnectionWorkspace = { version: 1, targets: [target] }
  const guard = new ConnectionAuthenticationGuard()
  guard.restore(workspace)
  return { id, credential, target, workspace, guard }
}

describe('main-owned target authentication evidence', () => {
  it('compares effective defaults consistently without normalizing meaningful routing or explicit timeout intent', () => {
    const { guard, id } = fixture()
    expect(guard.prepare({ ...options, encrypt: 'mandatory', advanced: { packetSize: 8000, connectRetryCount: 1 } }, { targetId: id })).toMatchObject({ expectedPrincipal: principal })
    expect(() => guard.prepare({ ...options, advanced: { commandTimeout: 0 } }, { targetId: id })).toThrow('identity changed')
    expect(() => guard.prepare({ ...options, server: 'SERVER' }, { targetId: id })).toThrow('identity changed')
  })
  it('uses its prior account and credential when a renderer omits them, and rejects substituted evidence or destination', () => {
    const { guard, id, credential } = fixture()
    expect(guard.prepare(options, { targetId: id, mode: 'background' })).toMatchObject({ expectedPrincipal: principal, credential })
    for (const context of [
      { expectedPrincipal: { ...principal, id: 'different' } },
      { credential: { ...credential, revision: randomUUID() } },
      { credential: { ...credential, profileId: randomUUID() } }
    ]) expect(() => guard.prepare(options, { targetId: id, ...context })).toThrow('identity changed')
    for (const changed of [{ server: 'another' }, { database: 'sales' }, { username: 'admin' }, { trustServerCertificate: true }])
      expect(() => guard.prepare({ ...options, ...changed }, { targetId: id })).toThrow('identity changed')
    expect(() => guard.prepare(options, { targetId: randomUUID(), mode: 'background', expectedPrincipal: principal, credential })).toThrow('Choose this target explicitly')
  })
  it('prevents renderer checkpoint poisoning and keeps evidence after restore/checkpoint acknowledgement', () => {
    const { guard, target, credential, id } = fixture()
    const malicious = { ...target, options: connectionTargetOptions({ ...options, server: 'another' }), expectedPrincipal: { ...principal, id: 'admin' }, credential: { ...credential, revision: randomUUID() }, details: { autoReconnect: 'off' as const } }
    const unknown = { ...malicious, id: randomUUID() }
    expect(guard.project({ version: 1, targets: [malicious, unknown] }).targets).toEqual([
      { ...target, details: malicious.details },
      { id: unknown.id, options: unknown.options, details: unknown.details, inExplorer: true, resumeWanted: true }
    ])
    guard.restore({ version: 1, targets: [malicious] })
    expect(guard.prepare(options, { targetId: id }).expectedPrincipal).toEqual(principal)
  })
  it('revises credentials only under explicit same-account updates', () => {
    const { guard, id, credential } = fixture()
    const replacement = { ...credential, revision: randomUUID() }
    expect(() => guard.remember(id, options, { principal, credential: replacement })).toThrow('identity changed')
    expect(guard.resolve(id)?.credential).toEqual(credential)
    guard.remember(id, options, { principal, credential: replacement }, 'update-credentials')
    expect(guard.resolve(id)?.credential).toEqual(replacement)
    expect(() => guard.remember(id, options, { principal: { ...principal, id: 'admin' }, credential: replacement }, 'update-credentials')).toThrow('identity changed')
    guard.remember(id, options, { principal, credential: null }, 'update-credentials')
    expect(guard.resolve(id)?.credential).toBeUndefined()
    expect(() => guard.remember(id, options, { principal, credential: replacement })).toThrow('identity changed')
    expect(() => guard.prepare({ ...options, password: 'typed' }, { targetId: id })).toThrow('Update Credentials')
    guard.forget(id)
    expect(guard.resolve(id)).toBeUndefined()
  })
  it('uses the current pin for explicit typed interactive recovery without relaxing saved-reference or principal checks', () => {
    const { guard, id, credential } = fixture()
    const stale = { ...credential, revision: randomUUID() }, typed = { ...options, password: 'corrected-secret' }
    const update = { targetId: id, credential: stale, expectedPrincipal: principal, credentialIntent: 'update-credentials' as const }
    expect(guard.prepare(typed, update)).toMatchObject({ credential, expectedPrincipal: principal })
    expect(guard.prepare(typed, { ...update, mode: 'interactive' })).toMatchObject({ credential, expectedPrincipal: principal })
    for (const context of [{ ...update, mode: 'background' as const }, { ...update, credentialIntent: 'preserve' as const }])
      expect(() => guard.prepare(typed, context)).toThrow('identity changed')
    expect(() => guard.prepare(options, update)).toThrow('identity changed')
    expect(() => guard.prepare({ ...typed, server: 'another' }, update)).toThrow('identity changed')
    expect(() => guard.prepare(typed, { ...update, expectedPrincipal: { ...principal, id: 'another-account' } })).toThrow('identity changed')
  })
})

describe('the account of a target recovered from an AutoRecover copy', () => {
  const recoveredFixture = () => {
    const id = randomUUID(), target = { options: connectionTargetOptions(options), expectedPrincipal: principal }
    // What the page registers on Recover and exports at a close: whatever account it claims is not main's evidence.
    const page = (claimed: { id: string } = principal): ConnectionWorkspace => ({ version: 1, targets: [{ id, options: target.options, details: { autoReconnect: 'inherit' }, expectedPrincipal: { ...principal, ...claimed }, inExplorer: false, resumeWanted: false }] })
    return { id, target, page, guard: new ConnectionAuthenticationGuard() }
  }

  it('is kept by a quit before its server connected, so the next run still matches the same server and account', () => {
    const { id, target, page, guard } = recoveredFixture()
    guard.recover(id, target)
    const kept = guard.project(page())
    expect(kept.targets[0]).toMatchObject({ id, options: target.options, expectedPrincipal: principal, resumeWanted: false })
    // Projected again, as a page reload does, the account stays.
    expect(guard.project(kept)).toEqual(kept)

    const next = new ConnectionAuthenticationGuard()
    next.restore(kept)
    const restored = next.project(kept).targets[0]
    const live = { ...restored, id: randomUUID(), lifecycle: { state: 'connected', handle: { id: randomUUID(), generation: 1 } } } as ConnectionTarget
    expect(findMatchingLiveSqlServerTarget([live], { options: target.options, expectedPrincipal: restored.expectedPrincipal })?.id).toBe(live.id)
    expect(next.evidence(id)).toMatchObject({ expectedPrincipal: principal })
  })
  it('never comes from the page, and never lets startup sign in to the target', () => {
    const { id, target, page, guard } = recoveredFixture()
    expect(guard.project(page()).targets[0].expectedPrincipal).toBeUndefined()
    guard.recover(id, target)
    const forged = page({ id: 'admin' }).targets[0]
    expect(guard.project({ version: 1, targets: [{ ...forged, options: connectionTargetOptions({ ...options, server: 'another' }), resumeWanted: true }] }).targets[0])
      .toMatchObject({ options: target.options, expectedPrincipal: principal, resumeWanted: false })
    expect(guard.resolve(id)).toBeUndefined()
    expect(() => guard.prepare(options, { targetId: id, mode: 'background' })).toThrow('Choose this target explicitly')
  })
  it('is written again with later AutoRecover copies, which survive another page and other targets being dropped', () => {
    const { id, target, guard } = recoveredFixture()
    const write: RecoveryWrite = { id: randomUUID(), name: 'Schedules', kind: 'agentSchedules', eol: 'lf', targetId: id, target: { options: target.options, expectedPrincipal: { ...principal, id: 'admin' } }, text: '{}' }
    expect(sanitizeRecoveryWriteTarget(write, guard.evidence(id)).target?.expectedPrincipal).toBeUndefined()
    guard.recover(id, target)
    guard.retain(new Set())
    expect(sanitizeRecoveryWriteTarget(write, guard.evidence(id)).target?.expectedPrincipal).toEqual(principal)
  })
  it('gives way to the account the target signs in with, goes with the target, and is bounded', () => {
    const { id, target, guard } = recoveredFixture(), revision = guard.revision
    guard.recover(id, target)
    expect(guard.revision).toBeGreaterThan(revision)
    guard.remember(id, options, { principal: { ...principal, id: 'other' } })
    expect(guard.evidence(id)?.expectedPrincipal).toMatchObject({ id: 'other' })
    guard.forget(id)
    expect(guard.evidence(id)).toBeUndefined()
    guard.recover(id, target)
    for (let count = 0; count < connectionTargetLimits.targets; count++) guard.recover(randomUUID(), target)
    expect(guard.evidence(id)).toBeUndefined()
  })
})
