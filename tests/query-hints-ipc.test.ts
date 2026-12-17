import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { validateRequest, validateResult } from '../src/main/validation'
import { cancellableRequests } from '../src/main/backend/renderer-requests'
import { deadlineFor, methodPolicies, methodProviders, optionsAllow, requestProvider } from '../src/shared/ipc/methods'
import { languageLimits } from '../src/shared/language-service'
import { queryHintCatalog, queryHintIds } from '../src/shared/query-hints/catalog'
import type { QueryHintsRequest, QueryHintsResult } from '../src/shared/query-hints/ipc'

const method = 'language.queryHints'
const connectionId = crypto.randomUUID()
const sql: QueryHintsRequest = {
  requestId: crypto.randomUUID(), documentId: crypto.randomUUID(), version: 1, text: "SELECT '📊'\r\n",
  context: { providerId: 'sqlserver', connectionId, database: 'sales' }, families: ['outputType', 'nullability']
}
const bq: QueryHintsRequest = { ...sql, context: { providerId: 'bigquery', project: 'sample-proj', dataset: 'Sales', connectionId } }
const result: QueryHintsResult = {
  version: 1, provider: 'sqlserver', isIncomplete: false, reasons: [], edges: [],
  items: [
    { kind: 'scope', id: 1, span: { start: 0, end: sql.text.length }, returnsRows: true },
    { kind: 'output', id: 2, scope: 1, span: { start: 7, end: 11 }, ordinal: 1, type: { value: { base: 'varchar' }, evidence: 'inferred' } }
  ]
}

describe('language.queryHints', () => {
  it('rejects execution links outside an explicitly inspected statement', () => {
    const request: QueryHintsRequest = {
      ...sql, text: 'SELECT 1;SELECT 2', families: ['run'], focus: { start: 9, end: 10 }
    }
    const link = { kind: 'select', verifiedRead: true, span: { start: 9, end: 17 } }
    const output = { ...result, attachSequence: 1, items: [], executions: [link] }
    expect(validateResult(method, output, request)).toEqual(output)
    const other = { ...link, span: { start: 0, end: 9 } }
    expect(() => validateResult(method, { ...output, executions: [other, link] }, request)).toThrow()
  })

  it('only accepts a Describe candidate on a connected, requested SQL Server result scope', () => {
    const request = { ...sql, families: ['describeSchema'] }
    const candidate = { ...result, attachSequence: 0, items: [{ ...result.items[0], describeCandidate: true }, result.items[1]] }
    expect(validateResult(method, candidate, request)).toEqual(candidate)
    expect(() => validateResult(method, { ...candidate, attachSequence: undefined }, request)).toThrow('invalid answer')
    for (const text of [sql.text + '\0', sql.text.padEnd(32_769)]) {
      expect(() => validateResult(method, candidate, { ...request, text })).toThrow('invalid answer')
    }
    for (const other of [sql, { ...request, focus: { start: 7, end: 11 } }, { ...request, context: { providerId: 'sqlserver' } }])
      expect(() => validateResult(method, candidate, other)).toThrow('invalid answer')
    expect(() => validateResult(method, { ...candidate, provider: 'bigquery' }, bq)).toThrow('invalid answer')
    expect(() => validateResult(method, { ...candidate, items: [{ ...candidate.items[0], returnsRows: undefined }] }, request)).toThrow('invalid answer')
  })

  it('keeps the synthetic BigQuery index honest about missing column modes', async () => {
    // @ts-expect-error The Electron smoke backend is a JavaScript fixture.
    const { hintSamples, queryHintReply } = await import('./fixtures/backend/query-hints.mjs')
    const request = { ...bq, text: hintSamples.bigquery }
    const reply = queryHintReply(request)
    expect(validateResult(method, reply, request)).toMatchObject({ isIncomplete: true, reasons: ['incompleteMetadata'] })
    expect(reply.items).toHaveLength(3)
    for (const output of reply.items.slice(1)) {
      expect(output.type.evidence).toBe('index')
      expect(output).not.toHaveProperty('nullable')
    }
    expect(queryHintReply({ ...request, families: ['outputType'] })).toMatchObject({ isIncomplete: false, reasons: [] })
  })

  it('keeps the backend family allowlists in sync with the catalog', () => {
    const source = readFileSync('backend/Varia.Backend/Language/QueryHintRequest.cs', 'utf8')
    for (const [name, engines] of [['Common', 'sqlserver,bigquery'], ['Sql', 'sqlserver'], ['BigQuery', 'bigquery']]) {
      const body = new RegExp(name + 'Families = \\[([^\\]]*)\\];').exec(source)?.[1]
      expect(body).toBeDefined()
      const backend = [...body!.matchAll(/"([^"]+)"/g)].map(match => match[1])
      expect(backend.sort()).toEqual(queryHintIds.filter(id => queryHintCatalog[id].providers.join() === engines).sort())
    }
  })

  it('admits only a matching live handle or disconnected analysis and routes cancellation', () => {
    expect(methodProviders(method)).toEqual(['sqlserver', 'bigquery'])
    expect(methodPolicies[method]).toMatchObject({ kind: 'unary', lane: 'metadata' })
    expect(deadlineFor(method, sql).deadlineMs).toBe(5000)
    expect(requestProvider(method, bq, id => id === connectionId ? 'bigquery' : undefined)).toBe('bigquery')
    expect(optionsAllow(method, 'bigquery', bq)).toBe(true)
    expect(optionsAllow(method, 'sqlserver', bq)).toBe(false)
    expect(optionsAllow(method, undefined, sql)).toBe(false)
    expect(optionsAllow(method, undefined, { ...sql, context: { providerId: 'sqlserver' } })).toBe(true)
    const channels = { explorer: 0, scripting: 0, actions: 0, ssis: 0, activity: 0, connections: 0, language: 1 }
    expect(cancellableRequests(method, channels, undefined, sql.requestId)).toBe(1)
    expect(cancellableRequests(method, channels)).toBeUndefined()
  })

  it('checks source boundaries, request UUIDs, family sets and strictly separated dialect contexts', () => {
    for (const request of [sql, bq, { ...sql, focus: { start: 7, end: 11 } }]) expect(validateRequest(method, request)).toEqual(request)
    for (const patch of [
      { requestId: undefined }, { requestId: 'bad' }, { documentId: 'x' }, { version: 0 }, { text: 'x'.repeat(languageLimits.documentCharacters + 1) },
      { extra: 1 }, { families: [] }, { families: ['foo'] }, { families: ['outputType', 'outputType'] }, { families: ['scanBytes'] },
      { context: bq.context, families: ['describeSchema'] }, { context: { providerId: 'postgresql' } },
      { context: { ...sql.context, connectionId: 'abc' } }, { context: { ...sql.context, database: 'a\u202eb' } },
      { context: { ...sql.context, project: 'sample-proj' } }, { context: { ...sql.context, defaultSchema: 'dbo' } },
      { context: { ...bq.context, dataset: 'a.b' } }, { context: { ...bq.context, database: 'master' } },
      ...[[0, 0], [1, 0], [0, 14], [9, 10], [11, 12]].map(([start, end]) => ({ focus: { start, end } }))
    ]) expect(() => validateRequest(method, { ...sql, ...patch })).toThrow('Invalid request')
  })

  it('rejects a stale or malformed graph and evidence outside the passive binding', () => {
    expect(validateResult(method, result, sql)).toEqual(result)
    expect(validateResult(method, { ...result, provider: 'bigquery' }, bq)).toMatchObject({ provider: 'bigquery' })
    const output = result.items[1]
    const named = (evidence: string) => ({ ...result, items: [result.items[0], { ...output, name: { value: 'a', evidence } }] })
    const offline = { ...sql, context: { providerId: 'sqlserver' } }
    expect(validateResult(method, named('index'), sql)).toEqual(named('index'))
    for (const request of [undefined, { ...sql, text: 'SELECT 1' }, { ...sql, version: 2 }, bq])
      expect(() => validateResult(method, result, request)).toThrow('invalid answer')
    for (const answer of [{ ...result, extra: 1 }, { ...result, reasons: ['budget'] }, { ...result, edges: [{ from: 2, to: 3, evidence: 'syntax', kind: 'contributes' }] },
      named('observed'), named('described'), named('estimated')]) expect(() => validateResult(method, answer, sql)).toThrow('invalid answer')
    for (const answer of [named('index'), { ...result, attachSequence: 1 }]) expect(() => validateResult(method, answer, offline)).toThrow('invalid answer')
  })

  it('accepts operand conversions only for requested families and explicit casts only for narrowing', () => {
    for (const explicit of [true, false]) {
      const change = { kind: 'conversion', id: 3, scope: 1, span: result.items[1].span,
        conversion: { from: { base: 'int' }, to: { base: 'smallint' }, column: false, context: 'expression', explicit } }
      const answer = { ...result, items: [...result.items, change] }
      expect(() => validateResult(method, answer, sql)).toThrow('invalid answer')
      expect(validateResult(method, answer, { ...sql, families: ['narrowing'] })).toEqual(answer)
      const validate = () => validateResult(method, answer, { ...sql, families: ['implicitConversion'] })
      if (explicit) expect(validate).toThrow('invalid answer')
      else expect(validate()).toEqual(answer)
    }
  })

  it('bounds cold metadata and accepts domain-scoped project keys with case-sensitive datasets', () => {
    const partial = { ...result, attachSequence: 0, isIncomplete: true, reasons: ['incompleteMetadata'], coldCount: 1, coldDatabases: ['sales'] }
    const large = { ...partial, coldCount: 17, coldTruncated: true, coldDatabases: Array.from({ length: 16 }, (_, n) => 'db' + n) }
    for (const answer of [partial, large]) expect(validateResult(method, answer, sql)).toEqual(answer)
    for (const patch of [
      { attachSequence: undefined }, { coldTruncated: true }, { coldCount: 2 }, { coldDatabases: [] }, { coldDatabases: ['x'.repeat(129)] },
      { coldCount: 2, coldDatabases: ['sales', 'sales'] }, { ...large, coldTruncated: undefined }, { ...large, coldDatabases: [...large.coldDatabases, 'db16'] }
    ]) expect(() => validateResult(method, { ...partial, ...patch }, sql)).toThrow('invalid answer')
    const datasets = { ...partial, provider: 'bigquery', coldDatabases: ['example.org:my-project.' + 'X'.repeat(1024)] }
    expect(validateResult(method, datasets, bq)).toEqual(datasets)
    expect(() => validateResult(method, { ...partial, provider: 'bigquery' }, bq)).toThrow('invalid answer')
  })
})
