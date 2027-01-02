import { describe, expect, it, vi } from 'vitest'
import { QueryCloseOffers } from '../src/main/query-close-offers'
import { validateRequest } from '../src/main/validation'
import { queryEventSchema } from '../src/shared/ipc/port-messages'

describe('SQL Server Close Connection', () => {
  const queryId = crypto.randomUUID(), closeId = crypto.randomUUID()
  const offer = { type: 'query.stopping' as const, rollingBack: false, spid: 61, closeId, targetKey: 'b' }
  it('takes only an opaque batch offer alongside the query ID', () => {
    expect(validateRequest('query.cancel', { queryId, closeId })).toEqual({ queryId, closeId })
    for (const extra of [{ spid: 61 }, { closeId: '61' }, { detach: true }])
      expect(() => validateRequest('query.cancel', { queryId, closeId, ...extra })).toThrow('Invalid request')
    expect(queryEventSchema.safeParse({ ...offer, closeId: 'forged' }).success).toBe(false)
    expect(queryEventSchema.safeParse({ ...offer, spid: -1 }).success).toBe(false)
  })
  it('confirms the named target and refuses missing, mismatched, declined or expired offers', async () => {
    const offers = new QueryCloseOffers()
    const ask = vi.fn(async (_session: string) => true)
    expect(await offers.confirm(queryId, closeId, ask)).toBe(false)
    offers.record(queryId, offer, [{ targetKey: 'b', connectionId: 'server-b', label: 'West' }])
    expect(await offers.confirm(crypto.randomUUID(), closeId, ask)).toBe(false)
    expect(ask).not.toHaveBeenCalled()
    expect(await offers.confirm(queryId, closeId, ask)).toBe(true)
    expect(ask).toHaveBeenCalledExactlyOnceWith('SQL Server session 61 on West')
    expect(await offers.confirm(queryId, closeId, async () => false)).toBe(false)
    const late = offers.confirm(queryId, closeId, ask)
    offers.end([closeId])
    expect(await late).toBe(false)
  })
})
