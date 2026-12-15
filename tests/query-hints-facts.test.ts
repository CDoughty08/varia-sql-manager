import { describe, expect, it } from 'vitest'
import { languageLimits } from '../src/shared/language-service'
import { queryHintGraphSchema, queryHintLimits } from '../src/shared/query-hints/facts'
import projections from './fixtures/query-hints/projections.json'

const complete = { isIncomplete: false, reasons: [], edges: [] }
const sql = 'SELECT\r\n /* 🧭 */ 7;'
const root = { kind: 'scope', span: { start: 0, end: sql.length }, id: 0, returnsRows: true }
const output = { kind: 'output', id: 1, scope: 0, ordinal: 1, span: { start: sql.indexOf('7'), end: sql.indexOf(';') } }
const schema = queryHintGraphSchema(sql)
const valid = { ...complete, provider: 'sqlserver', items: [root, output] }

describe('query hint projection contract', () => {
  it('keeps aliases and ordinal references inside the owning projection and dialect', () => {
    const text = 'SELECT 7 AS a, 8 AS b ORDER BY 2, 1'
    const scope = { ...root, span: { start: 0, end: text.length } }
    const one = { ...output, span: { start: 7, end: 8 }, form: 'literal', aliasEnd: 13 }
    const two = { ...one, id: 2, ordinal: 2, span: { start: 15, end: 16 }, aliasEnd: 21 }
    const ref = { kind: 'ordinal', id: 3, scope: 0, output: 2, clause: 'orderBy', span: { start: 31, end: 32 } }
    const last = { ...ref, id: 4, output: 1, span: { start: 34, end: 35 } }
    const accepts = (...nodes: unknown[]) => queryHintGraphSchema(text).safeParse({ ...valid, items: [scope, ...nodes] }).success
    expect(accepts(one, two, ref, last)).toBe(true)
    expect(accepts(one, two, { ...ref, output: 1 })).toBe(false)
    expect(accepts(one, two, { ...ref, output: 9 })).toBe(false)
    expect(accepts(one, two, { ...ref, clause: 'groupBy' })).toBe(false)
    expect(accepts(one, two, ref, { ...ref, id: 5 })).toBe(false)
    expect(accepts(one, two, last, ref)).toBe(false)
    expect(accepts({ ...one, aliasEnd: 16 }, two)).toBe(false)
    expect(accepts({ ...one, aliasEnd: 7 })).toBe(false)
    expect(accepts({ ...one, aliasEnd: text.length + 1 })).toBe(false)
  })

  it('pairs the same projection cases on both engines', () => {
    const cases = (provider: string) => projections.filter(p => p.provider === provider).map(p => p.id.slice(provider.length + 1)).sort()
    expect(cases('sqlserver')).toEqual(['casts', 'duplicate-aliases', 'unknown-columns', 'unresolved-star'])
    expect(cases('bigquery')).toEqual(cases('sqlserver'))
  })

  // Goldens for both adapters specify the expected facts independently of a parser.
  it.each(projections)('represents the expected facts and omissions in $id', ({ text, provider, outputs }) => {
    const scope = { ...root, span: { start: 0, end: text.length } }
    const items = outputs.map((column, i) => {
      const { expression, ordinal, name, type, nullable } = column
      const capacity = 'capacity' in column ? column.capacity : undefined
      const start = text.indexOf(expression)
      expect(start).toBeGreaterThanOrEqual(0)
      expect(text.lastIndexOf(expression)).toBe(start)
      const site = { id: i + 1, scope: 0, span: { start, end: start + expression.length } }
      if (expression === '*') {
        expect([ordinal, name, type, nullable]).toEqual([null, null, null, null])
        return { ...site, kind: 'star' }
      }
      return {
        ...site, kind: 'output', ordinal: ordinal ?? undefined,
        name: name === null ? undefined : { value: name, evidence: 'syntax' },
        type: type === null ? { unknown: 'unresolved' } : { value: { base: type, capacity }, evidence: 'inferred' },
        nullable: nullable === null ? { unknown: 'unresolved' } : { value: nullable, evidence: 'inferred' }
      }
    })
    const gap = items.some(i => i.kind === 'star')
    const graph = { ...complete, provider, items: [scope, ...items], isIncomplete: gap, reasons: gap ? ['unknownWidth'] : [] }
    expect(queryHintGraphSchema(text).parse(graph)).toEqual(graph)
    if (gap) {
      const guessed = { ...items.at(-1), ordinal: items.length }
      expect(queryHintGraphSchema(text).safeParse({ ...graph, items: [scope, ...items.slice(0, -1), guessed] }).success).toBe(false)
      const observed = { ...items.at(-1), nullable: { value: false, evidence: 'observed' } }
      expect(queryHintGraphSchema(text).safeParse({ ...graph, items: [scope, ...items.slice(0, -1), observed] }).success).toBe(false)
    }
  })

  it('retains independent evidence on the same slot', () => {
    const slot = {
      ...output, name: { value: 'Price', evidence: 'syntax' },
      type: { value: { base: 'decimal', precision: 18, scale: 4 }, evidence: 'index' },
      nullable: { unknown: 'ambiguous' }
    }
    const graph = { ...valid, items: [root, slot], isIncomplete: true, reasons: ['budget'] }
    expect(schema.parse(graph)).toEqual(graph)
    for (const evidence of ['described', 'estimated', 'observed']) {
      const nullable = { value: false, evidence }
      for (const provider of ['sqlserver', 'bigquery']) {
        const supported = evidence === 'observed' || (provider === 'sqlserver' ? evidence === 'described' : evidence === 'estimated')
        expect(schema.safeParse({ ...valid, provider, items: [root, { ...slot, nullable }] }).success).toBe(supported)
        expect(schema.safeParse({ ...valid, provider, items: [{ ...root, returnsRows: undefined }, { ...slot, nullable }] }).success).toBe(false)
        const expr = { kind: 'expression', id: 2, scope: 0, span: output.span, nullable }
        expect(schema.safeParse({ ...valid, provider, items: [root, expr] }).success).toBe(false)
      }
    }
  })

  it('requires non-overlapping statement roots in source order', () => {
    const text = 'SELECT 1; SELECT 2;'
    const first = { ...root, span: { start: 0, end: 9 } }
    const last = { ...root, id: 1, span: { start: 10, end: text.length } }
    const accepts = (items: unknown[]) => queryHintGraphSchema(text).safeParse({ ...valid, items }).success
    expect(accepts([first, last])).toBe(true)
    expect(accepts([last, first])).toBe(false)
    expect(accepts([first, { ...last, span: { start: 7, end: text.length } }])).toBe(false)
    expect(accepts([first, { ...first, id: 1, parent: 0 }])).toBe(false)
  })

  it.each([
    ['crossed span', { span: { start: 4, end: 2 } }],
    ['empty span', { span: { start: 4, end: 4 } }],
    ['outside document', { span: { start: 0, end: sql.length + 1 } }],
    ['middle of CRLF', { span: { start: 0, end: sql.indexOf('\n') } }],
    ['middle of surrogate pair', { span: { start: sql.indexOf('🧭') + 1, end: sql.length } }],
    ['unbound scope', { scope: 13 }],
    ['self reference', { scope: 1 }],
    ['duplicate ID', { id: 0 }],
    ['skipped output', { ordinal: 2 }],
    ['untrusted action', { command: 'run' }],
    ['absent evidence', { name: { value: 'x' } }],
    ['conflicting evidence', { nullable: { value: true, evidence: 'syntax', unknown: 'ambiguous' } }],
    ['invalid decimal', { type: { value: { base: 'decimal', precision: 4, scale: 5 }, evidence: 'index' } }]
  ])('rejects %s', (_, patch) => {
    expect(schema.safeParse({ ...valid, items: [root, { ...output, ...patch }] }).success).toBe(false)
  })

  it.each(['', '\r', 'a\u202eb', '\ud800', '\u0000', '\u2028', 'x'.repeat(1025)])('rejects unsafe or oversized metadata', value => {
    const name = { value, evidence: 'index' }
    expect(schema.safeParse({ ...valid, items: [root, { ...output, name }] }).success).toBe(false)
  })

  it('rejects stale shapes, ambiguous truncation flags and unbounded inputs', () => {
    expect(schema.safeParse(valid).success).toBe(true)
    for (const patch of [{ provider: 'postgresql' }, { reasons: ['budget'] }, { isIncomplete: true },
      { isIncomplete: true, reasons: ['budget', 'budget'] }, { bindings: [] }]) {
      expect(schema.safeParse({ ...valid, ...patch }).success).toBe(false)
    }
    expect(queryHintGraphSchema(' '.repeat(languageLimits.documentCharacters + 1)).safeParse(valid).success).toBe(false)
    const many = Array.from({ length: queryHintLimits.items }, (_, i) => ({ kind: 'source', id: i + 1, scope: 0, span: output.span }))
    expect(schema.safeParse({ ...valid, items: [root, ...many.slice(1)] }).success).toBe(true)
    expect(schema.safeParse({ ...valid, items: [root, ...many] }).success).toBe(false)
    const name = { value: 'é'.repeat(1024), evidence: 'index' }
    const full = many.slice(0, queryHintLimits.metadataBytes / 2048).map(node => ({ ...node, name }))
    expect(schema.safeParse({ ...valid, items: [root, ...full] }).success).toBe(true)
    expect(schema.safeParse({ ...valid, items: [root, ...full, { ...many.at(-1), name }] }).success).toBe(false)
  })
})
