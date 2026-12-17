import { describe, expect, it } from 'vitest'
import { validateRequest, validateResult } from '../src/main/validation'
import { deadlineFor, methodPolicies } from '../src/shared/ipc/methods'
import { estimatedPlanLimits } from '../src/shared/estimated-plans'

const request = { connectionId: crypto.randomUUID(), sessionId: crypto.randomUUID(), requestId: crypto.randomUUID(), database: ' x ', sql: 'SELECT 1', startLine: 12 }
const plan = { xml: '<ShowPlanXML/>', batchNumber: 2, iteration: 1 }
describe('bounded estimated plan contract', () => {
  it('has a unary path with a fixed deadline independent of ordinary execution options', () => {
    expect(validateRequest('plans.estimate', request)).toEqual(request)
    for (const mode of ['isolated', 'session']) expect(validateRequest('plans.estimate', { ...request, mode })).toEqual({ ...request, mode })
    expect(() => validateRequest('plans.estimate', { ...request, mode: 'auto' })).toThrow('Invalid request')
    expect(methodPolicies['plans.estimate']).toMatchObject({ kind: 'unary', lane: 'query' })
    expect(deadlineFor('plans.estimate', request).deadlineMs).toBe(estimatedPlanLimits.deadlineMs)
    for (const extra of [{ includeActualPlan: true }, { timeoutSeconds: 0 }, { maxResultSets: 10 }])
      expect(() => validateRequest('plans.estimate', { ...request, ...extra })).toThrow('Invalid request')
    expect(() => validateRequest('plans.estimate', { ...request, sql: 'x'.repeat(1_000_001) })).toThrow('Invalid request')
  })
  it('bounds optional estimate scope without accepting history, labels or XML as a link target', () => {
    expect(validateRequest('plans.estimate', { ...request, observeScope: true })).toHaveProperty('observeScope', true)
    const scope = { requestId: request.requestId, start: 1, end: 8, wholeRun: false }
    const result = { plans: [{ ...plan, batchNumber: 1 }], database: 'master' }
    const optedIn = { ...request, observeScope: true }
    expect(validateResult('plans.estimate', { ...result, scope }, optedIn)).toHaveProperty('scope', scope)
    expect(validateResult('plans.estimate', { ...result, scope }, request)).toEqual(result)
    const bounded = { ...optedIn, sql: request.sql.padEnd(262_144) }
    expect(validateResult('plans.estimate', { ...result, scope }, bounded)).toHaveProperty('scope', scope)
    expect(validateResult('plans.estimate', { ...result, scope }, { ...bounded, sql: bounded.sql + ' ' })).toEqual(result)
    for (const plans of [[], [plan], [...result.plans, ...result.plans], [{ ...result.plans[0], iteration: 2 }]]) {
      expect(validateResult('plans.estimate', { ...result, plans, scope }, optedIn)).toEqual({ ...result, plans })
    }
    for (const sql of ['🧭SELECT 1', '\r\nSELECT 1', "SELECT'🧭'", 'SELECT \r\n1']) {
      expect(validateResult('plans.estimate', { ...result, scope }, { ...optedIn, sql })).toEqual(result)
    }
    for (const patch of [{ requestId: crypto.randomUUID() }, { start: 8 }, { end: 262145 }, { end: 9 }, { wholeRun: true },
      { start: 0, end: 7, wholeRun: true }, { label: 'link' }]) {
      expect(validateResult('plans.estimate', { ...result, scope: { ...scope, ...patch } }, optedIn)).toEqual(result)
    }
  })
  it('bounds the combined XML response as well as individual documents and refuses summary/event fields', () => {
    expect(validateResult('plans.estimate', { plans: [plan], database: 'master' })).toEqual({ plans: [plan], database: 'master' })
    expect(validateResult('plans.estimate', { plans: [plan], database: 'master', session: { spid: 51, login: 'reader' } })).toMatchObject({ session: { spid: 51 } })
    for (const plans of [Array(65).fill(plan), [{ ...plan, xml: 'x'.repeat(estimatedPlanLimits.characters + 1) }],
      [{ ...plan, xml: 'x'.repeat(estimatedPlanLimits.characters) }, plan]])
      expect(() => validateResult('plans.estimate', { plans, database: 'master' })).toThrow()
    expect(() => validateResult('plans.estimate', { plans: [plan], database: 'master', statistics: {} })).toThrow()
  })
})
