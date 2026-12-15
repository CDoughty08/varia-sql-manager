import { describe, expect, it } from 'vitest'
import { queryHintGraphSchema, type QueryHintEdge, type QueryHintGraph } from '../src/shared/query-hints/facts'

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
    ['assignment to a different position', link('assigns', 7, 2)],
    ['duplicate link with different evidence', { ...link('contributes', 6, 7), evidence: 'inferred' }]
  ])('rejects %s', (_, edge) => {
    expect(schema.safeParse({ ...graph, edges: [...graph.edges, edge] }).success).toBe(false)
  })

  it.each(['observed', 'described', 'estimated'])('rejects %s result metadata as proof of an assignment', evidence => {
    const edges = [{ ...link('assigns', 7, 1), evidence }]
    expect(schema.safeParse({ ...graph, edges }).success).toBe(false)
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
    return { graph, schema: queryHintGraphSchema(sql) }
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
    expect(schema.safeParse({ ...graph, edges: [...graph.edges, link('branch', 5, 3)] }).success).toBe(false)
    const items = graph.items.map(item => item.id === 6 ? { ...item, name: undefined } : item)
    expect(schema.safeParse({ ...graph, items, edges: [link('branchByName', 5, 4)] }).success).toBe(false)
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
    for (const edge of [link('assigns', 4, 1), link('branch', 4, 2), link('branchByName', 4, 2)]) {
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
