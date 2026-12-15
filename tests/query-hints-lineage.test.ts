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
  it('does not turn an unresolved definition or a cycle into a base column', () => {
    expect(labels({}, { ...graph, edges: [] })).toEqual(['← Orders.price'])
    expect(labels({}, { ...graph, edges: [...graph.edges, { kind: 'contributes', from: 5, to: 3, evidence: 'syntax' }] })).toEqual([])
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
  it('rejects invalid references and unverifiable scope metadata', () => {
    for (const invalid of [
      change(1, { identifier: span('amount') }), change(1, { declaration: undefined }), change(3, { sourceFree: true }),
      change(3, { relation: 4 }), change(3, { qualifier: 'a\n' }), change(4, { definitionId: 0 }),
      change(3, { origin: [] }), change(3, { origin: ['x', 'x', 'x', 'x', 'x', 'x'] })
    ]) expect(schema.safeParse(invalid).success).toBe(false)
  })
})
