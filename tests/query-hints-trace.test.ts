import { describe, expect, it } from 'vitest'
import { columnTrace } from '../src/renderer/src/editor/query-hint-trace'
import { queryHintGraphSchema, type QueryHintGraph } from '../src/shared/query-hints/facts'
import { defaultSettings, type SettingsValues } from '../src/shared/settings/catalog'

const span = (start: number, length = 1) => ({ start, end: start + length })
const sql = 'INSERT INTO t(a,b) SELECT x,y UNION ALL SELECT z,w'
const at = (text: string) => sql.indexOf(text)
const branch = queryHintGraphSchema(sql).parse({
  provider: 'sqlserver', isIncomplete: false, reasons: [],
  items: [
    { id: 0, kind: 'scope', span: span(0, sql.length), destination: ['t'] },
    { id: 1, kind: 'target', scope: 0, ordinal: 1, span: span(at('a')) },
    { id: 2, kind: 'target', scope: 0, ordinal: 2, span: span(at('b')) },
    { id: 3, kind: 'scope', parent: 0, span: span(at('SELECT'), 10) },
    { id: 4, kind: 'output', scope: 3, ordinal: 1, span: span(at('x')) },
    { id: 5, kind: 'output', scope: 3, ordinal: 2, span: span(at('y')) },
    { id: 6, kind: 'scope', parent: 0, span: span(at('UNION'), sql.length - at('UNION')), setOperator: 'union' },
    { id: 7, kind: 'output', scope: 6, ordinal: 1, span: span(at('z')) },
    { id: 8, kind: 'output', scope: 6, ordinal: 2, span: span(at('w')) }
  ],
  edges: [
    { from: 4, to: 1, kind: 'assigns', evidence: 'syntax' }, { from: 5, to: 2, kind: 'assigns', evidence: 'syntax' },
    { from: 7, to: 4, kind: 'branch', evidence: 'syntax' }, { from: 8, to: 5, kind: 'branch', evidence: 'syntax' }
  ]
})
const trace = (graph: QueryHintGraph, caret: number, settings: Partial<SettingsValues> = {}, selection = span(caret, 0), explicit = false) =>
  columnTrace(graph, { settings: { ...defaultSettings, ...settings }, caret, selection, explicit, view: { provider: graph.provider } })

describe('trace graph', () => {
  it('walks a single set position in either direction, with an optional sibling and hop bound', () => {
    const walk = (start: string, settings: Partial<SettingsValues> = {}) =>
      trace(branch, at(start), settings)?.hops.map(hop => sql[hop.span.start])
    expect(walk('a')).toEqual(['a', 'x', 'z'])
    expect(walk('z')).toEqual(['z', 'x', 'a'])
    expect(walk('a', { 'textEditor.queryHints.trace.siblings': false })).toEqual(['a', 'x'])
    expect(walk('x', { 'textEditor.queryHints.trace.direction': 'outputs' })).toEqual(['x', 'a'])
    expect(walk('x', { 'textEditor.queryHints.trace.direction': 'inputs' })).toEqual(['x', 'z'])
    expect(walk('z', { 'textEditor.queryHints.trace.maxHops': 1 })).toEqual(['z', 'x'])
    expect(trace(branch, at('a'), { 'textEditor.queryHints.trace.maxHops': 1 })?.truncated).toBe(true)
  })

  it('hides sibling arms in both directions but keeps the route to the INSERT destination', () => {
    const hidden = { 'textEditor.queryHints.trace.siblings': false, 'textEditor.queryHints.trace.maxHops': 1 } as const
    for (const graph of [branch, queryHintGraphSchema(sql).parse({
      ...branch, provider: 'bigquery',
      items: branch.items.map(node => node.kind === 'output'
        ? { ...node, name: { value: node.ordinal === 1 ? 'first' : 'second', evidence: 'syntax' } } : node),
      edges: branch.edges.map(edge => edge.kind === 'branch' ? { ...edge, kind: 'branchByName' } : edge)
    })]) {
      for (const start of ['x', 'z']) {
        const walk = trace(graph, at(start), hidden)
        expect(walk?.hops.map(hop => [sql[hop.span.start], hop.depth])).toEqual([[start, 0], ['a', 1]])
        expect(walk?.truncated).toBe(false)
        expect(trace(graph, at(start), { ...hidden, 'textEditor.queryHints.trace.direction': 'inputs' })).toBeUndefined()
      }
      const outputs = trace(graph, at('w'), { ...hidden, 'textEditor.queryHints.trace.direction': 'outputs' })
      expect(outputs?.hops.map(hop => sql[hop.span.start])).toEqual(['w', 'b'])
      const noTarget = { ...graph, edges: graph.edges.filter(edge => edge.kind !== 'assigns') }
      expect(trace(noTarget, at('x'), hidden)).toBeUndefined()
      expect(trace(noTarget, at('z'), hidden)).toBeUndefined()
    }
  })

  it('routes a hidden first set arm to every onward CTE consumer within the hop limit', () => {
    const text = 'WITH c AS (SELECT a.x FROM ds.A a UNION ALL SELECT b.y FROM ds.B b) SELECT c.x AS result, c.x+1 FROM c'
    const at = (token: string) => span(text.indexOf(token), token.length)
    const graph = queryHintGraphSchema(text).parse({
      provider: 'bigquery', isIncomplete: false, reasons: [],
      items: [
        { id: 0, kind: 'scope', span: at(text), returnsRows: true },
        { id: 1, kind: 'scope', parent: 0, span: { start: at('c AS').start, end: at(')').end },
          declarationKind: 'cte', declaration: 'c', identifier: at('c') },
        { id: 2, kind: 'output', scope: 1, ordinal: 1, span: at('a.x') },
        { id: 3, kind: 'scope', parent: 0, span: at('SELECT b.y FROM ds.B b'), setOperator: 'union' },
        { id: 4, kind: 'output', scope: 3, ordinal: 1, span: at('b.y') },
        { id: 5, kind: 'scope', parent: 0, span: at('SELECT c.x AS result, c.x+1 FROM c') },
        { id: 6, kind: 'output', scope: 5, ordinal: 1, span: at('c.x'), aliasEnd: at('result').end },
        { id: 7, kind: 'output', scope: 5, ordinal: 2, span: at('c.x+1') },
        { id: 8, kind: 'expression', scope: 5, span: span(text.lastIndexOf('c.x'), 3) }
      ],
      edges: [[4, 2], [2, 6], [2, 8], [8, 7]].map(([from, to]) => ({
        from, to, kind: from === 4 ? 'branch' : 'contributes', evidence: 'syntax'
      }))
    })
    const walk = (maxHops: number) => trace(graph, at('b.y').start, {
      'textEditor.queryHints.trace.siblings': false, 'textEditor.queryHints.trace.maxHops': maxHops
    })
    expect(walk(1)?.hops.map(h => text.slice(h.span.start, h.span.end))).toEqual(['b.y', 'c.x AS result', 'c.x'])
    expect(walk(1)?.truncated).toBe(true)
    expect(walk(2)?.hops.map(h => h.depth)).toEqual([0, 1, 1, 2])
    expect(walk(2)?.truncated).toBe(false)
  })

  it.each([true, false])('never treats a whole GoogleSQL derived query as a trace site (named %s)', named => {
    const field = named ? 'd.x' : 'x'
    const body = '(SELECT 1 AS x, 2 AS unused)' + (named ? ' d' : '')
    const text = 'SELECT ' + field + ' FROM ' + body
    const at = (token: string) => span(text.indexOf(token), token.length)
    const identifier = span(text.length - 1)
    const graph = queryHintGraphSchema(text).parse({
      provider: 'bigquery', isIncomplete: false, reasons: [],
      items: [
        { id: 0, kind: 'scope', span: at(text), returnsRows: true },
        { id: 1, kind: 'scope', parent: 0, span: at(body),
          ...named && { declarationKind: 'derived', declaration: 'd', identifier } },
        { id: 2, kind: 'output', scope: 1, ordinal: 1, span: at('1'), aliasEnd: at('1 AS x').end },
        { id: 3, kind: 'output', scope: 1, ordinal: 2, span: at('2'), aliasEnd: at('unused').end },
        { id: 4, kind: 'output', scope: 0, ordinal: 1, span: at(field), relation: 5 },
        { id: 5, kind: 'source', scope: 0, usage: 'read', span: at(body),
          ...named && { definitionId: 1, name: { value: 'd', evidence: 'syntax' } } }
      ],
      edges: [5, 2].map(from => ({ from, to: 4, kind: 'contributes', evidence: 'syntax' }))
    })
    const always = { 'textEditor.queryHints.trace.mode': 'always' } as const
    expect(trace(graph, at('unused').start, always)).toBeUndefined()
    expect(trace(graph, at('1').start, always, at('1 AS x, 2 AS unused'), true)).toBeUndefined()
    expect(trace(graph, at(field).start)?.hops.map(h => text.slice(h.span.start, h.span.end)))
      .toEqual(named ? [field, 'd', '1 AS x'] : [field, '1 AS x'])
    expect(trace(graph, at('1').start)?.hops.map(h => h.span)).toEqual([at('1 AS x'), at(field)])
    if (named) expect(trace(graph, identifier.start)?.hops.map(h => h.span)).toEqual([identifier, at(field)])
  })

  it('traces only the fifth destination across an 80-column swap without guessing by name', () => {
    const list = Array.from({ length: 80 }, (_, i) => 'c' + String(i + 1).padStart(2, '0'))
    const target = 'INSERT INTO t(' + list.join(',') + ') SELECT '
    const text = target + list.toReversed().join(',')
    const graph = queryHintGraphSchema(text).parse({
      provider: 'bigquery', isIncomplete: false, reasons: [],
      items: [{ kind: 'scope', id: 0, span: span(0, text.length), destination: ['t'] },
        ...list.map((name, i) => ({ kind: 'target', scope: 0, id: i + 1, ordinal: i + 1, span: span(text.indexOf(name), 3) })),
        ...list.map((_, i) => ({ kind: 'output', scope: 0, id: i + 81, ordinal: i + 1, span: span(target.length + 4 * i, 3) }))],
      edges: list.map((_, i) => ({ kind: 'assigns', from: i + 81, to: i + 1, evidence: 'syntax' }))
    })
    const result = trace(graph, text.indexOf('c05'))
    expect(result?.hops.map(({ span }) => text.slice(span.start, span.end))).toEqual(['c05', 'c76'])
  })

  it('follows all inputs but never fans out again from a shared source, even with cycles', () => {
    const text = 'SELECT a + b AS sum, a FROM t'
    const graph = queryHintGraphSchema(text).parse({
      provider: 'sqlserver', isIncomplete: false, reasons: [],
      items: [
        { kind: 'scope', id: 0, span: span(0, text.length), returnsRows: true },
        { kind: 'output', id: 1, span: span(7, 5), ordinal: 1, aliasEnd: 19, scope: 0 },
        { kind: 'output', id: 2, span: span(21), ordinal: 2, scope: 0 },
        { kind: 'expression', id: 3, span: span(7), scope: 0 },
        { kind: 'expression', id: 4, span: span(11), scope: 0 }
      ],
      edges: [[3, 1], [4, 1], [3, 2], [1, 4]].map(([from, to]) => ({ kind: 'contributes', from, to, evidence: 'syntax' }))
    })
    expect(trace(graph, 17)?.hops.map(h => h.span.start)).toEqual([7, 7, 11])
    expect(trace(graph, 21)?.hops.map(h => h.span.start)).toEqual([21, 7])
  })

  it('respects activation, scope, per-provider Off, the item limit and ambiguous selections', () => {
    const caret = at('x')
    const selection = span(caret)
    const demand = { 'textEditor.queryHints.trace.mode': 'onDemand' } as const
    expect(trace(branch, caret, demand)).toBeUndefined()
    expect(trace(branch, caret, demand, selection, true)).toBeDefined()
    expect(trace(branch, caret, { 'textEditor.queryHints.trace.sqlserver.mode': 'off' }, selection, true)).toBeUndefined()
    expect(trace(branch, caret, { 'textEditor.queryHints.trace.scope': 'selection' })).toBeUndefined()
    expect(trace(branch, caret, { 'textEditor.queryHints.trace.trigger': 'command' })).toBeUndefined()
    expect(trace(branch, caret, { 'textEditor.queryHints.trace.trigger': 'selection' }, selection)).toBeDefined()
    expect(trace(branch, caret, { 'textEditor.queryHints.trace.trigger': 'selection' }, span(caret, 3))).toBeUndefined()
    expect(trace(branch, caret, { 'textEditor.queryHints.maxItems': 1 })).toBeUndefined()
  })

  it('stops at an unknown-width wildcard and caps visible source lists without inventing an origin', () => {
    const graph = queryHintGraphSchema('SELECT *, y').parse({
      provider: 'sqlserver', isIncomplete: true, reasons: ['unknownWidth'], edges: [],
      items: [{ id: 0, kind: 'scope', span: span(0, 11) }, { id: 1, kind: 'star', scope: 0, span: span(7) },
        { id: 2, kind: 'output', scope: 0, span: span(10) }]
    })
    expect(trace(graph, 10)).toBeUndefined()
    const text = 'INSERT INTO t(a) VALUES ' + Array(150).fill('(1)').join(',')
    const values = Array.from({ length: 150 }, (_, i) => i)
    const many = queryHintGraphSchema(text).parse({
      provider: 'bigquery', isIncomplete: false, reasons: [],
      items: [{ id: 0, kind: 'scope', destination: ['t'], span: span(0, text.length) }, { id: 1, kind: 'target', ordinal: 1, scope: 0, span: span(14) },
        ...values.flatMap(i => [
          { id: i + 2, kind: 'scope', valuesRow: i + 1, parent: 0, span: span(24 + 4 * i, 3) },
          { id: 152 + i, scope: i + 2, kind: 'output', ordinal: 1, span: span(25 + 4 * i) }
        ])],
      edges: values.map(i => ({ kind: 'assigns', from: 152 + i, to: 1, evidence: 'syntax' }))
    })
    const result = trace(many, 25)
    expect(result?.truncated).toBe(true)
    expect(result?.hops).toHaveLength(100)
    expect(trace(many, 25, { 'textEditor.queryHints.trace.siblings': false })?.hops).toHaveLength(2)
  })
})
