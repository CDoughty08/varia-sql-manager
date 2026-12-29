import { describe, expect, it } from 'vitest'
import { connectionTargetOptions, findMatchingLiveSqlServerTarget, type ConnectionTarget } from '../src/shared/connection-targets'
import type { ConnectionOptions } from '../src/shared/contracts'

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const base: ConnectionOptions = { server: 'server-a', database: 'master', authentication: 'windows', trustServerCertificate: true, encrypt: 'mandatory' }
const account = (id = 'sid:01', authentication: ConnectionOptions['authentication'] = 'windows') => ({ provider: 'sqlserver' as const, authentication, id })
let next = 0
function live(options: Partial<ConnectionOptions> = {}, principal: ReturnType<typeof account> | undefined = account(), state: 'connected' | 'disconnected' = 'connected'): ConnectionTarget {
  const id = uuid(++next)
  return {
    id, options: connectionTargetOptions({ ...base, ...options }), details: { autoReconnect: 'inherit' }, inExplorer: true, resumeWanted: true, ...principal ? { expectedPrincipal: principal } : {},
    lifecycle: state === 'connected' ? { state, handle: { id: uuid(++next), generation: 1 } } : { state }
  } as ConnectionTarget
}
const wanted = (options: Partial<ConnectionOptions> = {}, principal: ReturnType<typeof account> | undefined = account()) => ({ options: connectionTargetOptions({ ...base, ...options }), ...principal ? { expectedPrincipal: principal } : {} }) as Parameters<typeof findMatchingLiveSqlServerTarget>[1]

describe('the live target a recovered draft may take by itself', () => {
  it('is the one to the same server with the same settings and verified account', () => {
    const match = live({ server: 'SERVER-A' })
    expect(findMatchingLiveSqlServerTarget([live({ server: 'server-b' }), match], wanted())?.id).toBe(match.id)
    // The exact database wins over another; a single target on another database is still the same server and account.
    const other = live({ database: 'AppData' })
    expect(findMatchingLiveSqlServerTarget([other, match], wanted())?.id).toBe(match.id)
    expect(findMatchingLiveSqlServerTarget([other], wanted())?.id).toBe(other.id)
  })

  const sa = account('sid:01', 'sql'), sql = { authentication: 'sql' as const, username: 'sa' }
  it.each<[string, ConnectionTarget[], Parameters<typeof findMatchingLiveSqlServerTarget>[1]]>([
    ['another server where sa has the same SID', [live({ ...sql, server: 'server-b' }, sa)], wanted(sql, sa)],
    ['another account with the same settings', [live({}, account('sid:02'))], wanted()],
    ['a live target whose account is not verified', [{ ...live(), expectedPrincipal: undefined }], wanted()],
    ['a draft whose account is not known', [live()], { options: wanted().options }],
    ['two equal targets', [live(), live()], wanted()],
    ['two targets that differ only by database, neither the draft\'s', [live({ database: 'AppData' }), live({ database: 'Sales' })], wanted()],
    ['another encryption', [live({ encrypt: 'strict' })], wanted()],
    ['another certificate trust', [live({ trustServerCertificate: false })], wanted()],
    ['another host name in the certificate', [live({ hostNameInCertificate: 'other.example' })], wanted()],
    ['another advanced setting', [live({ advanced: { packetSize: 4096 } })], wanted()],
    ['another command timeout', [live({ advanced: { commandTimeout: 0 } })], wanted()],
    ['a target that is not connected', [live({}, account(), 'disconnected')], wanted()]
  ])('is never %s', (_name, targets, draft) => {
    expect(findMatchingLiveSqlServerTarget(targets, draft)).toBeUndefined()
  })
})
