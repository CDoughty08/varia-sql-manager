import { describe, expect, it } from 'vitest'
import { projectionLabels, type ProjectionContext } from '../src/renderer/src/editor/query-hint-projections'
import { queryHintGraphSchema, type QueryHintGraph } from '../src/shared/query-hints/facts'
import { activeHintSettings, type HintOverrides } from '../src/shared/settings/query-hints'

const text = 'INSERT INTO dbo.T (amount) SELECT sourceValue AS net UNION ALL SELECT gross'
const span = (value: string) => {
  const start = text.indexOf(value)
  if (start < 0) throw Error(value)
  return { start, end: start + value.length }
}
const name = (value: string) => ({ value, evidence: 'syntax' as const })
const graph: QueryHintGraph = {
  provider: 'sqlserver', isIncomplete: false, reasons: [],
  items: [
    { id: 1, kind: 'scope', span: span(text), destination: ['dbo', 'T'] },
    { id: 2, kind: 'target', scope: 1, ordinal: 1, name: name('amount'), span: span('amount') },
    { id: 3, kind: 'scope', parent: 1, span: span('SELECT sourceValue AS net') },
    { id: 4, kind: 'output', scope: 3, ordinal: 1, span: span('sourceValue'), name: name('net'), aliasEnd: span('net').end },
    { id: 5, kind: 'scope', parent: 1, span: span('SELECT gross'), setOperator: 'union' },
    { id: 6, kind: 'output', scope: 5, ordinal: 1, name: name('gross'), span: span('gross') }
  ],
  edges: [{ kind: 'assigns', from: 4, to: 2, evidence: 'syntax' }, { kind: 'branch', from: 6, to: 4, evidence: 'syntax' }]
}
function labels(overrides: HintOverrides, input = graph, context: Partial<ProjectionContext> = {}) {
  const checked = queryHintGraphSchema(text).parse(input)
  return projectionLabels(checked, {
    settings: { ...activeHintSettings.defaults, ...overrides }, text, caret: 2, selections: [], view: { provider: input.provider }, ...context
  })
}

describe('query hint positional labels', () => {
  it('retains the destination column when qualification exceeds the compact label width', () => {
    const longPath: QueryHintGraph = { ...graph, items: graph.items.map(node =>
      node.kind === 'scope' && node.destination ? { ...node, destination: ['dbo', 'a'.repeat(80)] } : node) }
    const hints = labels({ 'textEditor.queryHints.appearance.compactNames': true, 'textEditor.queryHints.insertTarget.qualification': 'full',
      'textEditor.queryHints.setMapping.mode': 'off' }, longPath)
    expect(hints.map(hint => hint.label)).toEqual(['→ ….amount', '→ ….amount'])
  })

  it('follows the chain through a set without implying names determine the assignment', () => {
    expect(labels({ 'textEditor.queryHints.defaultMode': 'statement' }).map(({ anchor, label }) => [anchor, label])).toEqual([
      [span('net').end, '→ amount'], [text.length, '→ amount'], [text.length, '→ net']
    ])
    expect(labels({ 'textEditor.queryHints.insertTarget.qualification': 'full', 'textEditor.queryHints.insertTarget.ordinal': true,
      'textEditor.queryHints.setMapping.mode': 'off' }).map(item => item.label)).toEqual(['→ #1 dbo.T.amount', '→ #1 dbo.T.amount'])
    expect(labels({ 'textEditor.queryHints.insertTarget.mode': 'off', 'textEditor.queryHints.setMapping.first': true,
      'textEditor.queryHints.setMapping.later': false }).map(item => item.label)).toEqual(['UNION #1'])
    expect(labels({ 'textEditor.queryHints.insertTarget.mode': 'off', 'textEditor.queryHints.setMapping.union': false })).toEqual([])
    expect(labels({}, { ...graph, edges: [] })).toEqual([])
  })
  it('applies selection filters to the alias range and limits each provider independently', () => {
    const prefs = { 'textEditor.queryHints.insertTarget.scope': 'selection', 'textEditor.queryHints.setMapping.sqlserver.mode': 'off' } as const
    expect(labels(prefs)).toEqual([])
    expect(labels(prefs, graph, { selections: [span('net')] }).map(item => item.label)).toEqual(['→ amount'])
    expect(labels(prefs, { ...graph, provider: 'bigquery' }).map(item => item.label)).toEqual(['→ net'])
  })
  it('suppresses unchanged output names without hiding a different destination', () => {
    const same = { ...graph, items: graph.items.map(node => node.id === 6 ? { ...node, name: name('net') } : node) }
    expect(labels({ 'textEditor.queryHints.setMapping.mismatchesOnly': true, 'textEditor.queryHints.defaultMode': 'always' }, same)
      .map(item => item.label)).toEqual(['→ amount', '→ amount'])
    const target = { ...graph, items: graph.items.map(node => node.id === 2 ? { ...node, name: name('net') } : node) }
    expect(labels({ 'textEditor.queryHints.insertTarget.skipIdentical': true, 'textEditor.queryHints.setMapping.mode': 'off' }, target)
      .map(item => item.anchor)).toEqual([text.length])
  })
  it('rejects misleading destination and row metadata', () => {
    const invalid = (id: number, patch: object) => queryHintGraphSchema(text).safeParse({
      ...graph, items: graph.items.map(node => node.id === id ? { ...node, ...patch } : node)
    }).success
    for (const destination of [[], ['a', 'b', 'c', 'd', 'e'], ['a\n'], ['\u202e']]) expect(invalid(1, { destination })).toBe(false)
    expect(invalid(1, { setOperator: 'union' })).toBe(false)
    expect(invalid(3, { destination: ['t'] })).toBe(false)
    expect(invalid(3, { valuesRow: 2 })).toBe(false)
    expect(invalid(5, { valuesRow: 1 })).toBe(false)
  })
})
