import { describe, expect, it } from 'vitest'
import { validateResult } from '../src/main/validation'
import type { QueryHintsRequest, QueryHintsResult } from '../src/shared/query-hints/ipc'

const text = 'WITH c AS (SELECT 1 AS n) SELECT n FROM c'
const connectionId = crypto.randomUUID()
const request: QueryHintsRequest = {
  text, requestId: crypto.randomUUID(), documentId: crypto.randomUUID(), version: 1,
  context: { providerId: 'sqlserver' }, families: ['cteColumns', 'cteReferences']
}
const span = (fragment: string) => {
  const start = text.indexOf(fragment)
  return { start, end: start + fragment.length }
}
const name = (value: string) => ({ value, evidence: 'syntax' as const })
const root = { kind: 'scope' as const, id: 0, span: span(text), returnsRows: true as const }
const declaration = {
  kind: 'scope' as const, id: 1, parent: 0, span: span('c AS (SELECT 1 AS n)'), identifier: span('c'),
  declaration: 'c', declarationKind: 'cte' as const, columnsComplete: true as const, referencesComplete: true as const
}
const field = { kind: 'output' as const, id: 2, scope: 1, name: name('n'), ordinal: 1, span: span('1') }
const read = {
  kind: 'source' as const, id: 3, scope: 0, name: name('c'), definitionId: 1, usage: 'read' as const,
  span: { start: text.length - 1, end: text.length }
}
const result: QueryHintsResult = {
  provider: 'sqlserver', version: 1, isIncomplete: false, reasons: [], edges: [], items: [root, declaration, field, read]
}
const method = 'language.queryHints'

describe('inspection facts', () => {
  it('requires a proven, ordered local shape and an independently requested reference list', () => {
    expect(validateResult(method, result, request)).toEqual(result)
    expect(() => validateResult(method, result, { ...request, focus: declaration.span })).toThrow()
    for (const items of [
      [root, declaration, read], [root, declaration, { ...field, name: undefined }, read],
      [root, { ...declaration, declarationKind: 'derived' }, field, read],
      [root, declaration, field, { ...read, definitionId: 0 }], [root, declaration, field, { ...read, usage: undefined }],
      [root, declaration, field, read, { ...read, id: 4 }]
    ]) expect(() => validateResult(method, { ...result, items }, request)).toThrow()
    for (const family of ['cteColumns', 'cteReferences', 'tempReads']) {
      expect(() => validateResult(method, result, { ...request, families: [family] })).toThrow()
    }
  })

  it.each(['sqlserver', 'bigquery'] as const)('binds %s catalog evidence to a live request and an exact path', provider => {
    const sql = 'SELECT 1 FROM Sales.Orders o'
    const path = [provider === 'bigquery' ? 'sample-proj' : 'db', 'Sales', 'Orders']
    const obj = { kind: 'table', path, alias: 'o' }
    const site = { kind: 'source', id: 1, scope: 0, span: { start: 14, end: 26 }, usage: 'read', name: name('Orders'), object: obj }
    const owner = { ...root, span: { start: 0, end: sql.length } }
    const req: QueryHintsRequest = { ...request, text: sql, families: ['objectPeek'], context: { providerId: provider, connectionId } }
    const reply = { ...result, provider, items: [owner, site], attachSequence: 0 }
    expect(validateResult(method, reply, req)).toEqual(reply)
    for (const binding of [{ local: true }, { path }]) {
      expect(() => validateResult(method, { ...reply, items: [owner, { ...site, ...binding }] }, req)).toThrow()
    }
    expect(() => validateResult(method, { ...reply, attachSequence: undefined }, req)).toThrow()
    expect(() => validateResult(method, reply, { ...req, families: ['cteSchema'] })).toThrow()
    const routine = { ...obj, kind: provider === 'bigquery' ? 'routine' : 'procedure' }
    expect(() => validateResult(method, { ...reply, items: [owner, { ...site, object: routine, usage: 'write' }] }, req)).toThrow()
    for (const invalid of [
      provider === 'bigquery' ? { ...obj, path: [path[0], 'INFORMATION_SCHEMA', 'Orders'] } : { ...obj, alias: 'a'.repeat(129) },
      { ...obj, indexes: 2 }, { ...obj, columns: 5 }, { ...obj, alias: 'a\u202e' }, { ...obj, path: path.slice(1) },
      { ...obj, kind: provider === 'bigquery' ? 'procedure' : 'routine' }, { ...obj, path: [...path.slice(0, 2), 'Other'] },
      { ...obj, path: [provider === 'bigquery' ? 'bad project' : 'x'.repeat(129), 'Sales', 'Orders'] }
    ]) expect(() => validateResult(method, { ...reply, items: [owner, { ...site, object: invalid }] }, req)).toThrow()
    const counted = { ...reply, items: [owner, { ...site, object: { ...obj, columns: 8, ...(provider === 'sqlserver' ? { indexes: 0 } : {}) } }] }
    expect(validateResult(method, counted, { ...req, families: provider === 'sqlserver' ? ['objectColumns', 'objectIndexes'] : ['objectColumns'] })).toEqual(counted)
  })
})
