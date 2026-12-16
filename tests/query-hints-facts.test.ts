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

  it('keeps the first input distinct from its set result and a conversion on the exact mapped operand', () => {
    const text = 'SELECT CAST(1 AS tinyint) UNION ALL SELECT CAST(2 AS bigint)'
    const scope = { ...root, span: { start: 0, end: text.length } }
    const left = { kind: 'scope', id: 1, parent: 0, span: { start: 0, end: text.indexOf(' UNION') } }
    const right = { ...left, id: 3, span: { start: text.lastIndexOf('SELECT'), end: text.length }, setOperator: 'union' }
    const from = { base: 'tinyint' }, to = { base: 'bigint' }
    const first = { ...output, scope: 1, id: 2, span: { start: 7, end: left.span.end }, type: { value: from, evidence: 'syntax' },
      setType: { value: to, evidence: 'inferred' } }
    const second = { ...output, scope: 3, id: 4, span: { start: text.lastIndexOf('CAST'), end: text.length }, type: { value: to, evidence: 'syntax' } }
    const change = { kind: 'conversion', scope: 1, id: 5, span: first.span, conversion: { from, to, context: 'set', column: false, explicit: false } }
    const items = [scope, left, first, right, second, change]
    const edges = [{ kind: 'branch', from: 4, to: 2, evidence: 'syntax' }]
    const graph = { ...valid, items, edges }
    const parser = queryHintGraphSchema(text)
    expect(parser.parse(graph)).toEqual(graph)
    expect(parser.safeParse({ ...graph, edges: [] }).success).toBe(false)
    for (const [a, b] of [
      [left, { ...right, setOperator: undefined }],
      [{ ...left, span: scope.span }, { ...right, parent: left.id }]
    ]) {
      const plain = { ...first, setType: undefined }
      const accepts = (...items: unknown[]) => parser.safeParse({ ...graph, items }).success
      expect(accepts(scope, a, plain, b, second)).toBe(true) // A positional trace carries no type claim.
      expect(accepts(scope, a, first, b, second)).toBe(false)
      expect(accepts(scope, a, plain, b, second, change)).toBe(false)
    }
    const patch = (id: number, fields: object) => parser.safeParse({
      ...graph, items: items.map(i => i.id === id ? { ...i, ...fields } : i)
    }).success
    expect(patch(2, { setType: { ...first.setType, evidence: 'index' } })).toBe(false)
    expect(patch(4, { setType: first.setType })).toBe(false)
    expect(patch(5, { span: { start: 7, end: 8 } })).toBe(false)
    for (const fields of [{ context: 'write' }, { context: 'exec' }, { explicit: true }, { to: from },
      { certainLoss: false }, { from: { base: 'int', scale: 4, precision: 2 } }, { text: 'secret' }])
      expect(patch(5, { conversion: { ...change.conversion, ...fields } })).toBe(false)
  })

  it('requires sibling set arms for typed GoogleSQL routes even inside a named CTE', () => {
    const text = 'WITH c AS (SELECT 1.5 AS n UNION ALL BY NAME SELECT 2 AS n) SELECT c.n FROM c'
    const span = (token: string) => ({ start: text.indexOf(token), end: text.indexOf(token) + token.length })
    const scope = { ...root, span: span(text) }
    const left = { kind: 'scope', id: 1, parent: 0, span: span('c AS (SELECT 1.5 AS n UNION ALL BY NAME SELECT 2 AS n)'),
      declarationKind: 'cte', declaration: 'c', identifier: span('c') }
    const right = { kind: 'scope', id: 3, parent: 0, span: span('SELECT 2 AS n'), setOperator: 'union' }
    const first = { ...output, id: 2, scope: 1, form: 'literal', name: { value: 'n', evidence: 'syntax' }, span: span('1.5') }
    const second = { ...first, id: 4, scope: 3, span: span('2') }
    const to = { base: 'FLOAT64' }
    const typed = { ...first, setType: { value: to, evidence: 'inferred' } }
    const change = { kind: 'conversion', scope: 3, id: 5, span: second.span,
      conversion: { from: { base: 'INT64' }, to, context: 'set', column: false, explicit: false } }
    const parser = queryHintGraphSchema(text)
    for (const kind of ['branch', 'branchByName']) {
      const edges = [{ kind, from: 4, to: 2, evidence: 'syntax' }]
      const accepts = (...items: unknown[]) => parser.safeParse({ ...complete, provider: 'bigquery', items, edges }).success
      expect(accepts(scope, left, typed, right, second, change)).toBe(true)
      expect(accepts(scope, { kind: 'scope', id: 1, parent: 0, span: left.span }, typed, right, second, change)).toBe(true)
      for (const later of [{ ...right, setOperator: undefined }, { ...right, parent: 1 }]) {
        expect(accepts(scope, left, first, later, second)).toBe(true)
        expect(accepts(scope, left, typed, later, second)).toBe(false)
        expect(accepts(scope, left, first, later, second, change)).toBe(false)
      }
    }
  })

  it.each(['sqlserver', 'bigquery'])('keeps %s set and write proof on the INSERT arms when a CTE precedes them', provider => {
    const bigQuery = provider === 'bigquery'
    const from = { base: bigQuery ? 'INT64' : 'int' }, toType = { base: bigQuery ? 'NUMERIC' : 'bigint' }
    const prefix = bigQuery ? 'INSERT t(dest) WITH c AS (SELECT 1 AS n)' : 'WITH c AS (SELECT 1 AS n) INSERT t(dest)'
    const cast = `CAST(2 AS ${toType.base})`
    const text = `${prefix} SELECT n FROM c UNION ALL SELECT ${cast}`
    const span = (token: string) => ({ start: text.indexOf(token), end: text.indexOf(token) + token.length })
    const statement = { kind: 'scope', id: 0, span: span(text), destination: ['t'] }
    const target = { kind: 'target', id: 1, scope: 0, ordinal: 1, span: span('dest') }
    const cte = { kind: 'scope', id: 2, parent: 0, span: span('c AS (SELECT 1 AS n)'),
      declarationKind: 'cte', declaration: 'c', identifier: span('c') }
    const inner = { ...output, id: 3, scope: 2, span: span('1') }
    const left = { kind: 'scope', id: 4, parent: 0, span: span('SELECT n FROM c') }
    const first = { ...output, id: 5, scope: 4, span: { start: left.span.start + 7, end: left.span.start + 8 } }
    const right = { kind: 'scope', id: 6, parent: 0, setOperator: 'union', span: span(`SELECT ${cast}`) }
    const last = { ...output, id: 7, scope: 6, span: span(cast) }
    const accepts = (to: number) => queryHintGraphSchema(text).safeParse({
      ...valid, provider,
      items: [statement, target, cte, inner, left, first, right, last].map(node => node.id === to
        ? { ...node, setType: { value: toType, evidence: 'inferred' } } : node),
      edges: [{ kind: 'assigns', from: first.id, to: target.id, evidence: 'syntax' },
        { kind: 'branch', from: last.id, to, evidence: 'syntax' }]
    }).success
    expect(accepts(first.id)).toBe(true)
    expect(accepts(inner.id)).toBe(false)
    const acceptsWrite = (source: typeof first, proof: boolean) => queryHintGraphSchema(text).safeParse({
      ...valid, provider,
      items: [statement, target, cte, inner, left, first, right, last, ...(proof ? [{
        id: 8, kind: 'conversion', scope: source.scope, span: source.span,
        conversion: { context: 'write', from, to: toType, column: false, explicit: false }
      }] : [])],
      edges: [{ kind: 'assigns', from: source.id, to: target.id, evidence: 'syntax' }]
    }).success
    expect(acceptsWrite(first, true)).toBe(true)
    for (const other of [inner, last]) {
      expect(acceptsWrite(other, false)).toBe(true)
      expect(acceptsWrite(other, true)).toBe(false)
    }
  })

  it('requires inferred nullable columns for extension, and expressions for aggregate or window classification', () => {
    const accepts = (fields: object) => schema.safeParse({ ...valid, items: [root, { ...output, ...fields }] }).success
    const extended = { form: 'column', nullExtended: true, nullable: { value: true, evidence: 'inferred' } }
    expect(accepts(extended)).toBe(true)
    for (const nullable of [undefined, { unknown: 'ambiguous' }, { value: false, evidence: 'inferred' }, { value: true, evidence: 'index' }])
      expect(accepts({ ...extended, nullable })).toBe(false)
    for (const computation of ['aggregate', 'window']) {
      expect(accepts({ form: 'expression', computation })).toBe(true)
      expect(accepts({ ...extended, computation })).toBe(false)
    }
  })

  it('counts both conversion types and their collations in the metadata budget', () => {
    const collation = '界'.repeat(128)
    const conversion = { from: { base: 'varchar', collation }, to: { base: 'nvarchar', collation }, context: 'expression', column: true, explicit: false }
    const bytes = 2 * 128 * 3 + 'varcharnvarchar'.length
    const n = Math.floor(queryHintLimits.metadataBytes / bytes)
    const changes = Array.from({ length: n + 1 }, (_, i) => ({ kind: 'conversion', scope: 0, id: i + 2, span: output.span, conversion }))
    expect(schema.safeParse({ ...valid, items: [root, output, ...changes.slice(0, n)] }).success).toBe(true)
    expect(schema.safeParse({ ...valid, items: [root, output, ...changes] }).success).toBe(false)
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
