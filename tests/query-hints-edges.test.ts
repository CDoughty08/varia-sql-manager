import { describe, expect, it } from 'vitest'
import { queryHintGraphSchema, queryHintLimits, validHintGraph, type QueryHintEdge, type QueryHintGraph } from '../src/shared/query-hints/facts'

function spans(text: string) {
  return (fragment: string) => {
    const start = text.indexOf(fragment)
    if (start < 0 || start !== text.lastIndexOf(fragment)) throw new Error(`Expected a unique SQL fragment: ${fragment}`)
    return { start, end: start + fragment.length }
  }
}

const link = (kind: QueryHintEdge['kind'], from: number, to: number): QueryHintEdge => ({ kind, from, to, evidence: 'syntax' })
const name = (value: string) => ({ value, evidence: 'syntax' as const })

describe('query hint dependencies and assignments', () => {
  const sql = 'INSERT INTO Totals (amount, sku)\r\nSELECT p.price * s.units, s.code FROM Products AS p JOIN Sales AS s ON p.id = s.id'
  const span = spans(sql)
  const schema = queryHintGraphSchema(sql)
  const graph: QueryHintGraph = {
    provider: 'sqlserver', isIncomplete: false, reasons: [],
    items: [
      { kind: 'scope', id: 0, span: span(sql) },
      { kind: 'target', id: 1, scope: 0, span: span('amount'), ordinal: 1 },
      { kind: 'target', id: 2, scope: 0, span: span('sku'), ordinal: 2 },
      { kind: 'source', id: 3, scope: 0, span: span('Products') },
      { kind: 'source', id: 4, scope: 0, span: span('Sales') },
      { kind: 'expression', id: 5, scope: 0, span: span('p.price') },
      { kind: 'expression', id: 6, scope: 0, span: span('s.units') },
      { kind: 'output', id: 7, scope: 0, span: span('p.price * s.units'), ordinal: 1 },
      { kind: 'output', id: 8, scope: 0, span: span('s.code'), ordinal: 2, type: { unknown: 'unresolved' } }
    ],
    edges: [
      link('contributes', 3, 5), link('contributes', 4, 6), link('contributes', 5, 7), link('contributes', 6, 7),
      link('contributes', 4, 8), link('assigns', 7, 1), link('assigns', 8, 2)
    ]
  }

  it('keeps both inputs to a calculation and maps a known position even when its type is unknown', () => {
    expect(schema.parse(graph)).toEqual(graph)
  })

  it.each<[string, QueryHintEdge]>([
    ['missing origin', link('contributes', 99, 7)],
    ['missing destination', link('assigns', 8, 99)],
    ['self reference', link('contributes', 7, 7)],
    ['scope as an input', link('contributes', 0, 6)],
    ['target as an input', link('contributes', 1, 7)],
    ['dependency into a source', link('contributes', 5, 3)],
    ['assignment directly from an operand', link('assigns', 5, 1)],
    ['assignment into another output', link('assigns', 7, 8)],
    ['duplicate link with different evidence', { ...link('contributes', 6, 7), evidence: 'inferred' }]
  ])('rejects %s', (_, edge) => {
    expect(schema.safeParse({ ...graph, edges: [...graph.edges, edge] }).success).toBe(false)
  })

  it('rejects a wrong destination even without a second assignment', () => {
    expect(schema.safeParse({ ...graph, edges: [link('assigns', 7, 2)] }).success).toBe(false)
  })

  it('allows multiple VALUES rows to share a target but never two targets for one source slot', () => {
    const text = 'INSERT INTO Totals (amount) VALUES (11), (22)'
    const at = spans(text)
    const candidate: QueryHintGraph = {
      provider: 'sqlserver', isIncomplete: false, reasons: [],
      items: [
        { kind: 'scope', id: 0, span: at(text) },
        { kind: 'target', id: 1, scope: 0, span: at('amount'), ordinal: 1 },
        { kind: 'scope', id: 2, parent: 0, span: at('(11)') },
        { kind: 'output', id: 3, scope: 2, span: at('11'), ordinal: 1 },
        { kind: 'scope', id: 4, parent: 0, span: at('(22)') },
        { kind: 'output', id: 5, scope: 4, span: at('22'), ordinal: 1 }
      ],
      edges: [link('assigns', 3, 1), link('assigns', 5, 1)]
    }
    const check = queryHintGraphSchema(text)
    expect(check.parse(candidate)).toEqual(candidate)
    candidate.items.push({ kind: 'scope', id: 6, parent: 0, span: at('(amount)') },
      { kind: 'target', id: 7, scope: 6, span: at('amount'), ordinal: 1 })
    expect(check.safeParse(candidate).success).toBe(true)
    candidate.edges.push(link('assigns', 3, 7))
    expect(check.safeParse(candidate).success).toBe(false)
  })

  it('enforces the edge budget independently of item count', () => {
    const inputs = Array.from({ length: 65 }, (_, i) => ({ kind: 'expression', id: i + 1, scope: 0, span: { start: i, end: i + 1 } }))
    const outputs = Array.from({ length: 62 }, (_, i) => ({ kind: 'output', id: i + 66, scope: 0, ordinal: i + 1, span: { start: i + 65, end: i + 66 } }))
    const items = [{ kind: 'scope', id: 0, span: { start: 0, end: 127 } }, ...inputs, ...outputs]
    const links = inputs.flatMap(input => outputs.map(output => link('contributes', input.id, output.id)))
    const check = queryHintGraphSchema('x'.repeat(127))
    const accepts = (count: number) => check.safeParse({ ...graph, items, edges: links.slice(0, count) }).success
    expect(accepts(queryHintLimits.edges)).toBe(true)
    expect(accepts(queryHintLimits.edges + 1)).toBe(false)
  })

  it('keeps replacement column proof separate from lineage and requires one owning BigQuery star', () => {
    const text = 'SELECT * REPLACE (n AS x) FROM t'
    const at = spans(text)
    const parser = queryHintGraphSchema(text)
    const star = { kind: 'star', id: 1, scope: 0, span: at('* REPLACE (n AS x)'), source: 2, replacements: [3] }
    const column = { kind: 'expression', id: 3, scope: 0, span: at('n'), name: name('x'), form: 'column',
      type: { value: { base: 'INT64' }, evidence: 'inferred' } }
    const candidate = (fields = {}, owners = 1) => ({
      provider: 'bigquery', isIncomplete: true, reasons: ['unknownWidth'], edges: [],
      items: [{ kind: 'scope', id: 0, span: at(text) }, { ...star, replacements: owners ? [3] : undefined },
        { kind: 'source', id: 2, scope: 0, span: at('t') }, { ...column, ...fields }, ...(owners > 1 ? [{ ...star, id: 4 }] : [])]
    })
    const parsed = parser.parse(candidate())
    const valid = (family: string) => validHintGraph(parsed, text, { connected: false, metadataBytes: 0, families: [family] })
    expect(valid('implicitConversion') && valid('narrowing')).toBe(true)
    expect(valid('trace') || valid('outputType')).toBe(false)
    for (const fields of [{ form: 'literal' }, { form: 'cast' }, { sourceFree: true }, { type: undefined },
      { type: { unknown: 'ambiguous' } }, { name: undefined }, { span: at('t') }])
      expect(parser.safeParse(candidate(fields)).success).toBe(false)
    for (const owners of [0, 2]) expect(parser.safeParse(candidate({}, owners)).success).toBe(false)
  })

  it('charges symbolic sources and replacement spans against the same limit as explicit links', () => {
    const text = 'SELECT * REPLACE (n AS x) FROM t'
    const at = spans(text)
    const check = queryHintGraphSchema(text)
    const expressions = Array.from({ length: 65 }, (_, i) => ({
      id: i + 3, kind: 'expression', scope: 0, span: at('n'), name: name('x')
    }))
    const links = expressions.flatMap(a => expressions.filter(b => b !== a).map(b => link('contributes', a.id, b.id)))
    const accepts = (count: number, replacements = [3]) => check.safeParse({
      provider: 'bigquery', isIncomplete: true, reasons: ['unknownWidth'], edges: links.slice(0, count),
      items: [
        { kind: 'scope', id: 0, span: at(text) },
        { kind: 'star', id: 1, scope: 0, span: at('* REPLACE (n AS x)'), source: 2, replacements },
        { kind: 'source', id: 2, scope: 0, span: at('t') },
        ...expressions
      ]
    }).success
    expect(accepts(queryHintLimits.edges - 2)).toBe(true)
    expect(accepts(queryHintLimits.edges - 1)).toBe(false)
    expect(accepts(0, [3, 3])).toBe(false)
    expect(accepts(0, [2])).toBe(false)
  })

  it.each(['observed', 'described', 'estimated'])('rejects %s result metadata as proof of an assignment', evidence => {
    const edges = [{ ...link('assigns', 7, 1), evidence }]
    expect(schema.safeParse({ ...graph, edges }).success).toBe(false)
  })

  it.each(['observed', 'described', 'estimated'])('keeps %s result metadata off INSERT inputs', evidence => {
    const provider = evidence === 'estimated' ? 'bigquery' : 'sqlserver'
    for (const returnsRows of [undefined, true]) {
      const items = graph.items.map(item => item.id === 0 ? { ...item, returnsRows }
        : item.id === 7 ? { ...item, nullable: { value: false, evidence } } : item)
      expect(schema.safeParse({ ...graph, provider, items }).success).toBe(false)
      const targetsLast = [...items.slice(0, 1), ...items.slice(3), ...items.slice(1, 3)]
      expect(schema.safeParse({ ...graph, provider, items: targetsLast, edges: [] }).success).toBe(false)
    }
    const local = graph.items.map(item => item.id === 7 ? { ...item, nullable: { value: false, evidence: 'inferred' } } : item)
    expect(schema.safeParse({ ...graph, provider, items: local }).success).toBe(true)
  })

  it.each(['11', '11, p.* FROM Products AS p'])('withholds the first assignment when SELECT %s cannot prove the target width', projection => {
    const text = `INSERT INTO Totals (amount, sku) SELECT ${projection}`
    const at = spans(text)
    const hasStar = projection.includes('*')
    const candidate: QueryHintGraph = {
      provider: 'sqlserver', isIncomplete: hasStar, reasons: hasStar ? ['unknownWidth'] : [],
      items: [
        { kind: 'scope', id: 0, span: at(text) },
        { kind: 'target', id: 1, scope: 0, span: at('amount'), ordinal: 1 },
        { kind: 'target', id: 2, scope: 0, span: at('sku'), ordinal: 2 },
        { kind: 'output', id: 3, scope: 0, span: at('11'), ordinal: 1 }
      ],
      edges: []
    }
    if (hasStar) candidate.items.push({ kind: 'star', id: 4, scope: 0, span: at('p.*') })
    const check = queryHintGraphSchema(text)
    expect(check.parse(candidate)).toEqual(candidate)
    expect(check.safeParse({ ...candidate, edges: [link('assigns', 3, 1)] }).success).toBe(false)
  })
})

describe('query hint set branches', () => {
  function branches(byName: boolean, first = 'code', second = 'CODE') {
    const alias = (value: string) => byName ? '`' + value + '`' : value
    const left = `SELECT 11 AS ${alias(first)}, 12 AS fee`
    const right = `SELECT 21 AS fee, 22 AS ${alias(second)}`
    const sql = `${left} UNION ALL${byName ? ' BY NAME' : ''} ${right}`
    const span = spans(sql)
    const graph: QueryHintGraph = {
      provider: byName ? 'bigquery' : 'sqlserver', isIncomplete: false, reasons: [],
      items: [
        { kind: 'scope', id: 0, span: span(sql) },
        { kind: 'scope', id: 1, parent: 0, span: span(left) },
        { kind: 'scope', id: 2, parent: 0, span: span(right) },
        { kind: 'output', id: 3, scope: 1, span: span('11'), ordinal: 1, name: name(first) },
        { kind: 'output', id: 4, scope: 1, span: span('12'), ordinal: 2, name: name('fee') },
        { kind: 'output', id: 5, scope: 2, span: span('21'), ordinal: 1, name: name('fee') },
        { kind: 'output', id: 6, scope: 2, span: span('22'), ordinal: 2, name: name(second) }
      ],
      edges: byName ? [link('branchByName', 5, 4), link('branchByName', 6, 3)] : [link('branch', 5, 3), link('branch', 6, 4)]
    }
    return { graph, schema: queryHintGraphSchema(sql), sql }
  }

  it('pairs by ordinal even when aliases are reversed', () => {
    const { graph, schema } = branches(false)
    expect(schema.parse(graph)).toEqual(graph)
    expect(schema.safeParse({ ...graph, edges: [...graph.edges, link('branch', 3, 5)] }).success).toBe(false)
    const items = graph.items.map(item => item.id === 5 ? { ...item, nullable: { value: true, evidence: 'described' } } : item)
    expect(schema.safeParse({ ...graph, items }).success).toBe(false)
    expect(schema.safeParse({ ...graph, edges: [link('branch', 5, 4)] }).success).toBe(false)
  })

  it('requires equal positional widths even for a matching prefix', () => {
    const left = 'SELECT 11, 12'
    const right = 'SELECT 21'
    const sql = `${left} UNION ALL ${right}`
    const span = spans(sql)
    const schema = queryHintGraphSchema(sql)
    const graph: QueryHintGraph = {
      provider: 'sqlserver', isIncomplete: false, reasons: [], edges: [],
      items: [
        { kind: 'scope', id: 0, span: span(sql) },
        { kind: 'scope', id: 1, parent: 0, span: span(left) },
        { kind: 'scope', id: 2, parent: 0, span: span(right) },
        { kind: 'output', id: 3, scope: 1, span: span('11'), ordinal: 1 },
        { kind: 'output', id: 4, scope: 1, span: span('12'), ordinal: 2 },
        { kind: 'output', id: 5, scope: 2, span: span('21'), ordinal: 1 }
      ]
    }
    expect(schema.parse(graph)).toEqual(graph)
    expect(schema.safeParse({ ...graph, edges: [link('branch', 5, 3)] }).success).toBe(false)
  })

  it('allows reordered BY NAME links only between named outputs on BigQuery', () => {
    const { graph, schema } = branches(true)
    expect(schema.parse(graph)).toEqual(graph)
    expect(schema.safeParse({ ...graph, provider: 'sqlserver' }).success).toBe(false)
    expect(schema.safeParse({ ...graph, edges: [link('branchByName', 5, 3)] }).success).toBe(false)
    expect(schema.safeParse({ ...graph, edges: [link('branchByName', 5, 6)] }).success).toBe(false)
    const items = graph.items.map(item => item.id === 4 ? { ...item, name: { unknown: 'ambiguous' } } : item)
    expect(schema.safeParse({ ...graph, items }).success).toBe(false)
  })

  it.each([['café', true], ['CAFÉ', false]] as const)('requires an exact match for non-ASCII names (%s)', (second, accepted) => {
    const { graph, schema } = branches(true, 'café', second)
    expect(schema.safeParse(graph).success).toBe(accepted)
  })

  it('rejects either candidate for a duplicated BY NAME alias', () => {
    const { graph, schema } = branches(true, 'code', 'FEE')
    expect(schema.safeParse({ ...graph, edges: [] }).success).toBe(true)
    for (const from of [5, 6]) expect(schema.safeParse({ ...graph, edges: [link('branchByName', from, 4)] }).success).toBe(false)
  })

  it('cannot mix positional and name-based matching or infer uniqueness from partly named outputs', () => {
    const { graph, schema } = branches(true)
    const ordered = graph.items.map(item => item.id === 5 ? { ...item, name: name('code') }
      : item.id === 6 ? { ...item, name: name('fee') } : item)
    const mixed = [link('branch', 5, 3), link('branchByName', 6, 4)]
    for (const edge of mixed) expect(schema.safeParse({ ...graph, items: ordered, edges: [edge] }).success).toBe(true)
    expect(schema.safeParse({ ...graph, items: ordered, edges: mixed }).success).toBe(false)
    expect(schema.safeParse({ ...graph, items: ordered, edges: mixed.reverse() }).success).toBe(false)
    const items = graph.items.map(item => item.id === 6 ? { ...item, name: undefined } : item)
    expect(schema.safeParse({ ...graph, items, edges: [link('branchByName', 5, 4)] }).success).toBe(false)
  })

  it('never uses a provider-only output label to prove a BY NAME relationship', () => {
    const { graph, schema } = branches(true)
    const items = graph.items.map(item => {
      if (item.id === 0) return { ...item, returnsRows: true }
      if (item.id === 3 || item.id === 4) return { ...item, scope: 0 }
      return item
    })
    expect(schema.safeParse({ ...graph, items }).success).toBe(true)
    const relabelled = items.map(item => item.id === 3 ? { ...item, name: { value: 'code', evidence: 'observed' } } : item)
    expect(schema.safeParse({ ...graph, items: relabelled, edges: [] }).success).toBe(true)
    expect(schema.safeParse({ ...graph, items: relabelled }).success).toBe(false)
  })

  it('rejects two destinations for the same set column in either edge order', () => {
    const { graph, sql } = branches(true)
    const prefix = 'INSERT INTO Totals (sku, amount) '
    const items = graph.items.map(item => ({ ...item, span: {
      start: item.id === 0 ? 0 : item.span.start + prefix.length, end: item.span.end + prefix.length
    } }))
    const at = spans(prefix)
    items.push({ kind: 'target', id: 7, scope: 0, span: at('sku'), ordinal: 1 },
      { kind: 'target', id: 8, scope: 0, span: at('amount'), ordinal: 2 })
    const schema = queryHintGraphSchema(prefix + sql)
    const edges = [...graph.edges, link('assigns', 3, 7), link('assigns', 4, 8)]
    expect(schema.safeParse({ ...graph, items, edges }).success).toBe(true)
    const conflicting = [...edges, link('assigns', 6, 8)]
    expect(schema.safeParse({ ...graph, items, edges: [...graph.edges, link('assigns', 6, 8)] }).success).toBe(false)
    expect(schema.safeParse({ ...graph, items, edges: conflicting }).success).toBe(false)
    expect(schema.safeParse({ ...graph, items, edges: conflicting.reverse() }).success).toBe(false)
    const reversed = [link('branchByName', 5, 4), link('branchByName', 3, 6)]
    expect(schema.safeParse({ ...graph, items, edges: reversed }).success).toBe(false)
    reversed.push(link('assigns', 4, 8), link('assigns', 6, 8))
    expect(schema.safeParse({ ...graph, items, edges: reversed }).success).toBe(false)
    expect(schema.safeParse({ ...graph, items, edges: reversed.reverse() }).success).toBe(false)
  })

  it('rejects transitive links pairing two slots from one scope', () => {
    const sql = 'SELECT 11 AS a, 12 AS b UNION ALL SELECT 21 AS x, 22 AS y UNION ALL BY NAME SELECT 31 AS b, 32 AS a'
    const span = spans(sql)
    const graph: QueryHintGraph = {
      provider: 'bigquery', isIncomplete: false, reasons: [],
      items: [
        { kind: 'scope', id: 0, span: span(sql) },
        { kind: 'scope', id: 1, parent: 0, span: span('SELECT 11 AS a, 12 AS b') },
        { kind: 'scope', id: 2, parent: 0, span: span('SELECT 21 AS x, 22 AS y') },
        { kind: 'scope', id: 3, parent: 0, span: span('SELECT 31 AS b, 32 AS a') },
        { kind: 'output', id: 4, scope: 1, span: span('11'), ordinal: 1, name: name('a') },
        { kind: 'output', id: 5, scope: 1, span: span('12'), ordinal: 2, name: name('b') },
        { kind: 'output', id: 6, scope: 2, span: span('21'), ordinal: 1, name: name('x') },
        { kind: 'output', id: 7, scope: 2, span: span('22'), ordinal: 2, name: name('y') },
        { kind: 'output', id: 8, scope: 3, span: span('31'), ordinal: 1, name: name('b') },
        { kind: 'output', id: 9, scope: 3, span: span('32'), ordinal: 2, name: name('a') }
      ],
      edges: [link('branch', 4, 6), link('branchByName', 8, 5)]
    }
    const schema = queryHintGraphSchema(sql)
    expect(schema.safeParse(graph).success).toBe(true)
    const fork = [link('branch', 4, 6), link('branchByName', 5, 8), link('branch', 8, 6)]
    expect(schema.safeParse({ ...graph, edges: fork }).success).toBe(false)
    graph.edges.push(link('branch', 6, 8))
    expect(schema.safeParse(graph).success).toBe(false)
  })

  it('rejects matching names and positions across disconnected statements', () => {
    const insert = 'INSERT INTO Entries (sku) SELECT 11 AS code'
    const select = 'SELECT 22 AS code'
    const sql = `${insert}; ${select}`
    const span = spans(sql)
    const schema = queryHintGraphSchema(sql)
    const graph: QueryHintGraph = {
      provider: 'bigquery', isIncomplete: false, reasons: [], edges: [link('assigns', 2, 1)],
      items: [
        { kind: 'scope', id: 0, span: span(insert) },
        { kind: 'target', id: 1, scope: 0, span: span('sku'), ordinal: 1 },
        { kind: 'output', id: 2, scope: 0, span: span('11'), ordinal: 1, name: name('code') },
        { kind: 'scope', id: 3, span: span(select) },
        { kind: 'output', id: 4, scope: 3, span: span('22'), ordinal: 1, name: name('code') }
      ]
    }
    expect(schema.parse(graph)).toEqual(graph)
    for (const edge of [link('assigns', 4, 1), link('branch', 4, 2), link('branchByName', 4, 2), link('contributes', 4, 2)]) {
      expect(schema.safeParse({ ...graph, edges: [edge] }).success, edge.kind).toBe(false)
    }
  })
})

describe('query hint wildcard boundaries', () => {
  const left = 'SELECT a.*, a.label FROM Incoming AS a'
  const right = 'SELECT b.*, b.label FROM Archive AS b'
  const sql = `INSERT INTO Destination (id, title) ${left} UNION ALL ${right}`
  const span = spans(sql)
  const schema = queryHintGraphSchema(sql)
  const graph: QueryHintGraph = {
    provider: 'bigquery', isIncomplete: true, reasons: ['unknownWidth'],
    items: [
      { kind: 'scope', id: 0, span: span(sql) },
      { kind: 'target', id: 1, scope: 0, span: span('id'), ordinal: 1 },
      { kind: 'target', id: 2, scope: 0, span: span('title'), ordinal: 2 },
      { kind: 'scope', id: 3, parent: 0, span: span(left) },
      { kind: 'star', id: 4, scope: 3, span: span('a.*'), source: 6 },
      { kind: 'output', id: 5, scope: 3, span: span('a.label') },
      { kind: 'source', id: 6, scope: 3, span: span('Incoming') },
      { kind: 'scope', id: 7, parent: 0, span: span(right) },
      { kind: 'star', id: 8, scope: 7, span: span('b.*'), source: 10 },
      { kind: 'output', id: 9, scope: 7, span: span('b.label') },
      { kind: 'source', id: 10, scope: 7, span: span('Archive') }
    ],
    edges: [link('contributes', 6, 5), link('contributes', 10, 9)]
  }

  it('retains local source references and dependencies after each unknown-width projection', () => {
    expect(schema.parse(graph)).toEqual(graph)
    const items = graph.items.map(item => item.id === 5 ? { ...item, nullable: { value: true, evidence: 'estimated' } } : item)
    expect(schema.safeParse({ ...graph, items }).success).toBe(false)
  })

  it.each([10, 5, 99])('rejects a sibling, non-source or missing wildcard source (%i)', source => {
    const items = graph.items.map(item => item.id === 4 ? { ...item, source } : item)
    expect(schema.safeParse({ ...graph, items }).success).toBe(false)
  })

  it.each([link('branch', 9, 5), link('assigns', 5, 2), link('contributes', 4, 5)])('rejects $kind across an unresolved star', edge => {
    expect(schema.safeParse({ ...graph, edges: [...graph.edges, edge] }).success).toBe(false)
  })
})
