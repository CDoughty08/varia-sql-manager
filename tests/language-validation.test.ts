import { describe, expect, it } from 'vitest'
import { validateRequest, validateResult } from '../src/main/validation'
import { methodPolicies } from '../src/shared/ipc/methods'
import { languageCancelSchema, languageLimits } from '../src/shared/language-service'
import { languageLookupResultSchema } from '../src/shared/language-lookup'

const request = () => ({ documentId: crypto.randomUUID(), version: 1, text: 'SELECT N\'😀\';\r\nSELECT 1',
  context: { providerId: 'sqlserver', connectionId: crypto.randomUUID(), database: ' padded database ' }, position: { line: 1, character: 8 } })

describe('language-service IPC boundary', () => {
  it('bounds versioned diagnostics and excludes arbitrary server data', () => {
    const { position: _position, ...value } = request()
    expect(validateRequest('language.diagnostics', value)).toEqual(value)
    expect(() => validateRequest('language.diagnostics', { ...value, executable: 'anything' })).toThrow('Invalid request')
    const item = { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 2 } }, message: 'Missing column.', severity: 1, code: 'SQL207', source: 'sqlserver' }
    expect(validateResult('language.diagnostics', { version: 1, items: [item], isIncomplete: false })).toMatchObject({ version: 1, items: [item] })
    for (const patch of [{ severity: 0 }, { severity: 5 }, { message: 'x'.repeat(languageLimits.diagnosticMessageCharacters + 1) },
      { range: { start: { line: -1, character: 0 }, end: { line: 0, character: 0 } } }, { command: 'anything' }])
      expect(() => validateResult('language.diagnostics', { version: 1, items: [{ ...item, ...patch }], isIncomplete: false })).toThrow()
    expect(() => validateResult('language.diagnostics', { version: 1, items: Array(languageLimits.diagnostics + 1).fill(item), isIncomplete: true })).toThrow()
    expect(() => validateResult('language.diagnostics', { version: 0, items: [], isIncomplete: false })).toThrow()
  })
  it('accepts neutral provider contexts and zero-based UTF-16 positions without trimming names', () => {
    const value = request()
    expect(validateRequest('language.complete', value)).toEqual(value)
    expect(validateRequest('language.hover', { ...value, context: { providerId: 'bigquery', project: 'billing-project', dataset: 'data' }, position: { line: 0, character: 0 } })).toMatchObject({ context: { project: 'billing-project', dataset: 'data' } })
    expect(validateRequest('language.hover', { ...value, context: { providerId: 'postgresql', database: 'app', defaultSchema: 'public' } })).toMatchObject({ context: { defaultSchema: 'public' } })
  })
  it('rejects process paths, arbitrary methods, credentials and malformed or oversized documents', () => {
    const value = request()
    for (const patch of [{ executable: 'anything' }, { method: 'query/execute' }, { text: 'x'.repeat(languageLimits.documentCharacters + 1) },
      { version: 0 }, { documentId: 'file:///secret' }, { position: { line: -1, character: 0 } }, { position: { line: 0, character: 1.5 } },
      { context: { ...value.context, password: 'secret' } }, { context: { ...value.context, connectionString: 'secret' } },
      { context: { ...value.context, providerId: 'shell' } }]) expect(() => validateRequest('language.complete', { ...value, ...patch })).toThrow('Invalid request')
    expect(validateRequest('language.close', { documentId: value.documentId })).toEqual({ documentId: value.documentId })
    expect(() => validateRequest('language.close', { documentId: value.documentId, uri: 'file:///secret' })).toThrow('Invalid request')
  })
  it('validates the supported result subset and rejects executable server actions and oversized payloads', () => {
    const item = { label: 'Customer', kind: 7, textEdit: { newText: '[Customer]', range: { start: { line: 0, character: 7 }, end: { line: 0, character: 11 } } } }
    expect(validateResult('language.complete', { items: [item], isIncomplete: true })).toMatchObject({ items: [item] })
    expect(validateResult('language.hover', null)).toBeNull()
    expect(validateResult('language.status', { providers: [{ id: 'sqlserver', configured: false, completion: true, hover: true, reason: 'Configure the backend service.' }] })).toMatchObject({ providers: [{ configured: false }] })
    for (const patch of [{ command: { command: 'shell.execute' } }, { additionalTextEdits: [] }, { kind: 26 }, { label: 'x'.repeat(16_385) }])
      expect(() => validateResult('language.complete', { items: [{ ...item, ...patch }], isIncomplete: false })).toThrow('invalid answer')
    expect(() => validateResult('language.complete', { items: Array.from({ length: languageLimits.completionItems + 1 }, () => item), isIncomplete: false })).toThrow('invalid answer')
  })
  it('refreshes only a validated document context and rejects arbitrary server operations', () => {
    const { position: _position, ...refresh } = request()
    expect(validateRequest('language.refresh', refresh)).toEqual(refresh)
    for (const patch of [{ position: { line: 0, character: 0 } }, { ownerUri: 'file:///outside.sql' }, { method: 'connection/disconnect' },
      { context: { ...refresh.context, password: 'secret' } }, { documentId: 'bad-id' }, { text: 'x'.repeat(languageLimits.documentCharacters + 1) }])
      expect(() => validateRequest('language.refresh', { ...refresh, ...patch })).toThrow('Invalid request')
    expect(validateResult('language.refresh', { refreshed: true })).toEqual({ refreshed: true })
    expect(() => validateResult('language.refresh', { refreshed: true, command: 'run' })).toThrow('invalid answer')
  })
  it('accepts a bounded SQL Server lookup spelling only beside a distinct, unambiguous canonical path', () => {
    const summary = (requestPath: unknown, patch = {}) => languageLookupResultSchema.safeParse({ index: 'ready', answers: [{
      state: 'ready', path: ['Sales', 'dbo', 'Orders'], items: [], truncated: false,
      object: { name: 'Orders', kind: 'table', detailed: true, requestPath, ...patch }
    }] }).success
    const request = ['Sales', '*', 'orders']
    expect(summary(request)).toBe(true)
    expect(summary(['Sales', 'DBO', 'Orders'])).toBe(true)
    expect(summary(request, { ambiguous: true })).toBe(false)
    expect(summary(request, { kind: 'bqTable' })).toBe(false)
    expect(summary(request, { name: 'Other' })).toBe(false)
    for (const invalid of [['Sales', 'dbo', 'Orders'], ['Sales', '*', 'Orders'], request.slice(1), [...request, 'extra'],
      ['Sales', '', 'orders'], ['Sales', 'dbo', 'o'.repeat(1025)], ['Sales', 'dbo', 2]]) expect(summary(invalid)).toBe(false)
  })
  it('pins Lookup and Metadata lanes and validates T-3c wait, requestId, loading, coldDatabases and languageCancel', () => {
    expect(methodPolicies['language.lookup'].lane).toBe('lookup')
    expect(methodPolicies['language.complete'].lane).toBe('lookup')
    expect(methodPolicies['language.hover'].lane).toBe('lookup')
    expect(methodPolicies['language.hydrate'].lane).toBe('metadata')
    expect(methodPolicies['language.diagnostics'].lane).toBe('metadata')

    const reqId = crypto.randomUUID(), connId = crypto.randomUUID()
    const lookupValid = { connectionId: connId, requests: [{ path: ['p', 'd', 't'], details: true }], wait: true, requestId: reqId }
    expect(validateRequest('language.lookup', lookupValid)).toEqual(lookupValid)
    expect(() => validateRequest('language.lookup', { ...lookupValid, requestId: 'not-a-uuid' })).toThrow('Invalid request')
    expect(() => validateRequest('language.lookup', { ...lookupValid, wait: 'yes' })).toThrow('Invalid request')
    expect(languageLookupResultSchema.safeParse({ index: 'ready', answers: [{ state: 'loading', path: ['p', 'd', 't'], items: [], truncated: false }] }).success).toBe(true)
    const summary = (starVisibilityKnown: unknown) => languageLookupResultSchema.safeParse({ index: 'ready', answers: [{
      state: 'ready', path: ['Sales', 'dbo', 'Orders'], items: [], truncated: false,
      object: { name: 'Orders', kind: 'table', detailed: true, starVisibilityKnown }
    }] }).success
    expect(summary(true)).toBe(true)
    expect(summary(undefined)).toBe(true)
    expect(summary('true')).toBe(false)

    const completeValid = { ...request(), requestId: reqId }
    expect(validateRequest('language.complete', completeValid)).toEqual(completeValid)
    expect(() => validateRequest('language.complete', { ...completeValid, requestId: 'bad' })).toThrow('Invalid request')

    const hoverValid = { ...request(), requestId: reqId }
    expect(validateRequest('language.hover', hoverValid)).toEqual(hoverValid)
    expect(() => validateRequest('language.hover', { ...hoverValid, requestId: 'bad' })).toThrow('Invalid request')

    const { position: _pos, ...diagBase } = request()
    expect(validateRequest('language.diagnostics', { ...diagBase, active: true })).toEqual({ ...diagBase, active: true })
    expect(() => validateRequest('language.diagnostics', { ...diagBase, active: 'true' })).toThrow('Invalid request')
    const coldOk = { version: 1, items: [], isIncomplete: true, coldDatabases: Array.from({ length: languageLimits.coldDatabases }, (_, i) => `Db${i}`), coldTruncated: true, coldCount: 20, attachSequence: 7 }
    expect(validateResult('language.diagnostics', coldOk)).toEqual(coldOk)
    expect(() => validateResult('language.diagnostics', { ...coldOk, coldDatabases: Array.from({ length: languageLimits.coldDatabases + 1 }, (_, i) => `Db${i}`) })).toThrow('invalid answer')
    expect(() => validateResult('language.diagnostics', { ...coldOk, coldDatabases: ['x'.repeat(129)] })).toThrow('invalid answer')
    expect(() => validateResult('language.diagnostics', { ...coldOk, coldCount: -1 })).toThrow('invalid answer')
    expect(() => validateResult('language.diagnostics', { ...coldOk, attachSequence: -1 })).toThrow('invalid answer')

    expect(languageCancelSchema.safeParse({ requestIds: [reqId] }).success).toBe(true)
    for (const bad of [{ requestIds: [] }, { requestIds: [reqId, reqId] }, { requestIds: Array.from({ length: languageLimits.cancelIds + 1 }, () => crypto.randomUUID()) }, { requestIds: ['x'] }, { requestIds: [reqId], extra: 1 }])
      expect(languageCancelSchema.safeParse(bad).success, JSON.stringify(bad).slice(0, 80)).toBe(false)
  })
})
