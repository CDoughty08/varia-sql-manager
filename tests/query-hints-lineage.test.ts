import { describe, expect, it } from 'vitest'
import { projectionLabels } from '../src/renderer/src/editor/query-hint-projections'
import { hintEvidenceLimit, prepareHints } from '../src/renderer/src/editor/query-hint-layout'
import { queryHintGraphSchema, type QueryHintGraph, type QueryHintItem } from '../src/shared/query-hints/facts'
import { activeHintSettings, type HintOverrides } from '../src/shared/settings/query-hints'

const sql = 'WITH c AS (SELECT o.price AS net FROM dbo.Orders o) SELECT c.net AS amount FROM c'
const span = (token: string, last = false) => {
  const start = last ? sql.lastIndexOf(token) : sql.indexOf(token)
  return { start, end: start + token.length }
}
const graph: QueryHintGraph = {
  provider: 'sqlserver', isIncomplete: false, reasons: [],
  items: [
    { id: 0, kind: 'scope', span: span(sql), returnsRows: true },
    { id: 1, kind: 'scope', span: { start: span('c AS').start, end: span(')').end }, parent: 0, declarationKind: 'cte',
      declaration: 'c', identifier: span('c') },
    { id: 2, scope: 1, kind: 'source', span: span('dbo.Orders'), usage: 'read' },
    { id: 3, scope: 1, kind: 'output', form: 'column', span: span('o.price'), ordinal: 1, aliasEnd: span('net').end,
      relation: 2, origin: ['dbo', 'Orders', 'price'], qualifier: 'o', type: { value: { base: 'int' }, evidence: 'index' } },
    { id: 4, scope: 0, kind: 'source', span: span('c', true), definitionId: 1, usage: 'read' },
    { id: 5, scope: 0, kind: 'output', span: span('c.net'), form: 'column', ordinal: 1,
      aliasEnd: span('amount').end, relation: 4, origin: ['c', 'net'] }
  ],
  edges: [{ kind: 'contributes', from: 3, to: 5, evidence: 'syntax' }]
}
const schema = queryHintGraphSchema(sql)
const change = (id: number, patch: object, input = graph): QueryHintGraph => ({
  ...input, items: input.items.map(node => node.id === id ? { ...node, ...patch } as QueryHintItem : node)
})
function labels(prefs: HintOverrides = {}, input = graph) {
  return projectionLabels(schema.parse(input), {
    settings: { ...activeHintSettings.defaults, 'textEditor.queryHints.defaultMode': 'off',
      'textEditor.queryHints.lineage.mode': 'always', ...prefs },
    text: sql, caret: 0, selections: [], view: { provider: input.provider }
  }).map(label => label.label)
}
describe('column source evidence', () => {
  it('keeps a verified source visible when its fully qualified path overflows the inspector', () => {
    const input = change(3, { origin: ['a'.repeat(110), '𐐀'.repeat(60), 'price'] })
    const labels = projectionLabels(schema.parse(input), {
      settings: { ...activeHintSettings.defaults, 'textEditor.queryHints.defaultMode': 'off',
        'textEditor.queryHints.lineage.mode': 'always' },
      text: sql, caret: 0, selections: [], view: { provider: input.provider }
    })
    const prepared = prepareHints({ getLineCount: () => 1, getLineContent: () => sql },
      labels.map(({ anchor, label, evidence }) => ({ line: 1, column: anchor + 1, label, evidence })))
    expect(prepared).toHaveLength(2)
    for (const { evidence } of prepared) {
      expect(evidence.length).toBeLessThanOrEqual(hintEvidenceLimit)
      expect(evidence.endsWith('…')).toBe(true)
    }
  })

  it('keeps path segments intact and separates nearby names from base columns', () => {
    expect(labels()).toEqual(['← Orders.price', '← Orders.price'])
    expect(labels({ 'textEditor.queryHints.lineage.source': 'nearest', 'textEditor.queryHints.lineage.qualification': 'alias' }))
      .toEqual(['← o.price', '← c.net'])
    expect(labels({ 'textEditor.queryHints.lineage.qualification': 'full' },
      change(3, { origin: ['dbo', 'a.b', 'c"d'] }))).toEqual(['← dbo."a.b"."c""d"', '← dbo."a.b"."c""d"'])
    expect(labels({ 'textEditor.queryHints.lineage.aliasesOnly': true }, change(5, { aliasEnd: undefined }))).toEqual(['← Orders.price'])
    expect(labels({ 'textEditor.queryHints.lineage.mode': 'off', 'textEditor.queryHints.outputType.mode': 'always' })).toEqual(['int'])
    expect(labels({ 'textEditor.queryHints.lineage.mode': 'off', 'textEditor.queryHints.outputType.mode': 'always',
      'textEditor.queryHints.outputType.ctes': false })).toEqual([])
  })
  it.each([
    ['bigquery', 's.price', 'S.PRICE', '← s.price'],
    ['bigquery', 's.price', 's.tax', '← 2 sources'],
    ['bigquery', 's.price', 't.price', '← 2 sources'],
    ['bigquery', 's.`Pé`', 's.`pé`', '← 2 sources'],
    ['sqlserver', 's.price', 's.PRICE', '← 2 sources']
  ] as const)('counts bound columns in %s for %s + %s and keeps the first spelling', (provider, left, right, expected) => {
    const join = right.startsWith('t.')
    const expr = left + ' + ' + right
    const text = 'SELECT ' + expr + ' AS total FROM ds.Sales s' + (join ? ' CROSS JOIN ds.Sales t' : '')
    const at = (token: string, last = false) => {
      const start = last ? text.lastIndexOf(token) : text.indexOf(token)
      return { start, end: start + token.length }
    }
    const operand = (id: number, token: string, relation: number) => ({
      id, kind: 'expression', scope: 0, span: at(token), relation, qualifier: relation === 2 ? 's' : 't',
      origin: ['ds', 'Sales', token.slice(2).replaceAll('`', '')]
    })
    const input = queryHintGraphSchema(text).parse({
      provider, isIncomplete: false, reasons: [],
      items: [
        { id: 0, kind: 'scope', span: at(text), returnsRows: true },
        { id: 1, kind: 'output', scope: 0, form: 'expression', ordinal: 1, span: at(expr), aliasEnd: at('total').end },
        { id: 2, kind: 'source', scope: 0, span: at('ds.Sales'), usage: 'read' },
        ...(join ? [{ id: 3, kind: 'source', scope: 0, span: at('ds.Sales', true), usage: 'read' }] : []),
        operand(4, left, 2), operand(5, right, join ? 3 : 2)
      ],
      edges: [4, 5].map(from => ({ kind: 'contributes', from, to: 1, evidence: 'syntax' }))
    })
    const shown = projectionLabels(input, {
      settings: { ...activeHintSettings.defaults, 'textEditor.queryHints.defaultMode': 'off',
        'textEditor.queryHints.lineage.mode': 'always', 'textEditor.queryHints.lineage.qualification': 'alias' },
      text, caret: 0, selections: [], view: { provider }
    })
    expect(shown.map(label => label.label)).toEqual([expected])
  })
  it('does not turn an unresolved definition or a cycle into a base column', () => {
    expect(labels({}, { ...graph, edges: [] })).toEqual(['← Orders.price'])
    expect(labels({}, { ...graph, edges: [...graph.edges, { kind: 'contributes', from: 5, to: 3, evidence: 'syntax' }] })).toEqual([])
  })
  it('hides nested sources and later set arms inside the CTE without hiding its consumer', () => {
    const text = 'WITH c AS (SELECT x FROM (SELECT 1 AS x) q UNION ALL SELECT 2) SELECT 3 FROM c'
    const at = (token: string) => ({ start: text.indexOf(token), end: text.indexOf(token) + token.length })
    const output = (id: number, scope: number, token: string) => ({
      kind: 'output', id, scope, ordinal: 1, form: 'literal', span: at(token), type: { value: { base: 'INT64' }, evidence: 'inferred' }
    })
    const input = queryHintGraphSchema(text).parse({
      provider: 'bigquery', isIncomplete: false, reasons: [], edges: [],
      items: [
        { id: 0, kind: 'scope', span: at(text), returnsRows: true },
        { id: 1, kind: 'scope', span: { start: at('c').start, end: at('2)').end }, parent: 0,
          declarationKind: 'cte', declaration: 'c', identifier: at('c') },
        { id: 2, kind: 'scope', span: at('(SELECT 1 AS x) q'), parent: 1 }, output(3, 2, '1'),
        { id: 4, kind: 'scope', parent: 0, span: at('SELECT 2'), setOperator: 'union' }, output(5, 4, '2'),
        { id: 6, kind: 'scope', parent: 0, span: at('SELECT 3 FROM c') }, output(7, 6, '3')
      ]
    })
    const shown = (ctes: boolean) => projectionLabels(input, {
      settings: { ...activeHintSettings.defaults, 'textEditor.queryHints.defaultMode': 'off',
        'textEditor.queryHints.outputType.mode': 'always', 'textEditor.queryHints.outputType.ctes': ctes },
      text, caret: 0, selections: [], view: { provider: 'bigquery' }
    }).map(item => text[item.span.start])
    expect(shown(true)).toEqual(['1', '2', '3'])
    expect(shown(false)).toEqual(['3'])
  })
  it('does not claim a single source after clipping, unresolved operands or exceeding a hop limit', () => {
    const multi: QueryHintGraph = {
      ...graph,
      items: [...graph.items, { id: 6, kind: 'expression', scope: 1, span: span('o.price'), origin: ['Terms', 'tax'] }],
      edges: [...graph.edges, { kind: 'contributes', from: 6, to: 5, evidence: 'syntax' }]
    }
    expect(labels({}, multi)).toEqual(['← Orders.price', '← 2 sources'])
    expect(labels({ 'textEditor.queryHints.lineage.summarize': false, 'textEditor.queryHints.lineage.maxSources': 1 }, multi))
      .toEqual(['← Orders.price', '← Orders.price +1'])
    expect(labels({}, change(6, { origin: undefined }, multi))).toEqual(['← Orders.price'])
    expect(labels({}, change(6, { origin: undefined, sourceFree: true }, multi))).toEqual(['← Orders.price', '← Orders.price'])
    const chain: QueryHintGraph = { ...multi, edges: [graph.edges[0], { ...multi.edges[1], to: 3 }] }
    expect(labels({ 'textEditor.queryHints.lineage.maxHops': 1 }, chain)).toEqual(['← Terms.tax'])
  })
  it.each(['sqlserver', 'bigquery'] as const)('requires a proven read and stops at an explicit %s temporary column declaration', provider => {
    const text = provider === 'sqlserver'
      ? 'CREATE TABLE #t(n int); SELECT n AS total FROM #t'
      : 'CREATE TEMP TABLE t(n INT64); SELECT n AS total FROM t'
    const name = provider === 'sqlserver' ? '#t' : 't'
    const at = (start: number, length: number) => ({ start, end: start + length })
    const column = text.indexOf('n AS')
    const input: QueryHintGraph = {
      provider, isIncomplete: false, reasons: [],
      items: [
        { kind: 'scope', id: 0, declarationKind: 'temp', declaration: name,
          identifier: at(text.indexOf('(') - name.length, name.length), span: at(0, text.indexOf(';')) },
        { kind: 'output', id: 1, scope: 0, span: at(text.indexOf('(') + 1, 1), ordinal: 1, name: { value: 'n', evidence: 'syntax' } },
        { kind: 'scope', id: 2, span: { start: text.indexOf('SELECT'), end: text.length }, returnsRows: true },
        { kind: 'output', id: 3, scope: 2, ordinal: 1, form: 'column', span: at(column, 1), aliasEnd: column + 'n AS total'.length,
          origin: [name, 'n'], relation: 4 },
        { kind: 'source', id: 4, scope: 2, usage: 'read', definitionId: 0, span: at(text.lastIndexOf(name), name.length) }
      ],
      edges: [1, 4].map(from => ({ kind: 'contributes', from, to: 3, evidence: 'syntax' }))
    }
    const verified = queryHintGraphSchema(text)
    const result = projectionLabels(verified.parse(input), {
      settings: { ...activeHintSettings.defaults, 'textEditor.queryHints.defaultMode': 'off',
        'textEditor.queryHints.lineage.mode': 'always', 'textEditor.queryHints.lineage.source': 'base' },
      text, caret: column, selections: [], view: { provider }
    })
    expect(result.map(item => item.label)).toEqual(['← ' + name + '.n'])
    for (const usage of ['write', undefined]) expect(verified.safeParse(change(4, { usage }, input)).success).toBe(false)
    expect(verified.safeParse(change(4, { definitionId: undefined }, input)).success).toBe(false)
  })
  it('rejects invalid references and unverifiable scope metadata', () => {
    for (const invalid of [
      change(1, { identifier: span('amount') }), change(1, { declaration: undefined }), change(3, { sourceFree: true }),
      change(3, { relation: 4 }), change(3, { qualifier: 'a\n' }), change(4, { definitionId: 0 }),
      change(3, { origin: [] }), change(3, { origin: ['x', 'x', 'x', 'x', 'x', 'x'] })
    ]) expect(schema.safeParse(invalid).success).toBe(false)
  })
})
