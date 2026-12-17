import { describe, expect, it } from 'vitest'
import { projectionLabels, type ProjectionContext } from '../src/renderer/src/editor/query-hint-projections'
import { queryHintGraphSchema, type QueryHintGraph } from '../src/shared/query-hints/facts'
import { matchesQueryHintsRequest, queryHintsResultSchema, type QueryHintsRequest } from '../src/shared/query-hints/ipc'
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
    expect(hints.map(hint => hint.label)).toEqual(['→ INSERT ….amount', '→ INSERT ….amount'])
  })

  it('distinguishes an INSERT destination from the UNION mapping at the same output by default', () => {
    const last = (prefs: HintOverrides = {}) => labels(prefs).filter(item => item.anchor === span('gross').end)
      .map(({ id, label }) => [id, label])
    expect(last()).toEqual([['insertTarget', '→ INSERT amount'], ['setMapping', 'UNION #1 → net']])
    expect(last({ 'textEditor.queryHints.insertTarget.detail': 'brief' }))
      .toEqual([['insertTarget', '→ amount'], ['setMapping', 'UNION #1 → net']])
    expect(last({ 'textEditor.queryHints.setMapping.detail': 'brief' }))
      .toEqual([['insertTarget', '→ INSERT amount'], ['setMapping', '→ net']])
  })

  it('follows the chain through a set without implying names determine the assignment', () => {
    expect(labels({ 'textEditor.queryHints.defaultMode': 'statement', 'textEditor.queryHints.insertTarget.detail': 'brief',
      'textEditor.queryHints.setMapping.detail': 'brief' }).map(({ anchor, label }) => [anchor, label])).toEqual([
      [span('net').end, '→ amount'], [text.length, '→ amount'], [text.length, '→ net']
    ])
    expect(labels({ 'textEditor.queryHints.insertTarget.qualification': 'full', 'textEditor.queryHints.insertTarget.ordinal': true,
      'textEditor.queryHints.setMapping.mode': 'off' }).map(item => item.label)).toEqual(['→ INSERT #1 dbo.T.amount', '→ INSERT #1 dbo.T.amount'])
    expect(labels({ 'textEditor.queryHints.insertTarget.mode': 'off', 'textEditor.queryHints.setMapping.first': true,
      'textEditor.queryHints.setMapping.later': false }).map(item => item.label)).toEqual(['UNION #1'])
    expect(labels({ 'textEditor.queryHints.insertTarget.mode': 'off', 'textEditor.queryHints.setMapping.union': false })).toEqual([])
    expect(labels({}, { ...graph, edges: [] })).toEqual([])
  })
  it('shows verified assignment and set result types without enabling output type labels', () => {
    const mappings: QueryHintGraph = {
      ...graph, items: graph.items.map(node => {
        if (node.kind === 'target') return { ...node, type: { value: { base: 'int' }, evidence: 'index' } }
        if (node.kind === 'output' && node.id === 4) return { ...node, setType: { value: { base: 'bigint' }, evidence: 'inferred' } }
        return node
      })
    }
    const sets: QueryHintsRequest = {
      requestId: crypto.randomUUID(), documentId: crypto.randomUUID(), text, version: 3,
      context: { providerId: 'sqlserver', connectionId: crypto.randomUUID() }, families: ['setMapping', 'insertTarget']
    }
    const result = { ...mappings, version: 3, attachSequence: 1 }
    expect(matchesQueryHintsRequest(result, sets)).toBe(true)
    expect(matchesQueryHintsRequest(result, { ...sets, families: ['insertTarget'] })).toBe(false)
    expect(labels({ 'textEditor.queryHints.outputType.mode': 'off', 'textEditor.queryHints.insertTarget.targetType': true,
      'textEditor.queryHints.setMapping.typeDetail': true }, mappings).map(item => item.label)).toEqual([
      '→ INSERT amount · int', '→ INSERT amount · int', 'UNION #1 → net · result bigint'
    ])
    expect(labels({ 'textEditor.queryHints.insertTarget.targetType': false, 'textEditor.queryHints.setMapping.typeDetail': false }, mappings)
      .map(item => item.label)).toEqual(['→ INSERT amount', '→ INSERT amount', 'UNION #1 → net'])
  })
  it('shows combined GoogleSQL types on reordered BY NAME outputs with literal labels off', async () => {
    // @ts-expect-error The Electron smoke backend is a JavaScript fixture.
    const { namedSample, queryHintReply } = await import('./fixtures/backend/query-hints.mjs')
    const request: QueryHintsRequest = {
      requestId: crypto.randomUUID(), documentId: crypto.randomUUID(), text: namedSample.replaceAll('\n', '\r\n'), version: 2,
      context: { providerId: 'bigquery', connectionId: crypto.randomUUID() }, families: ['setMapping']
    }
    const result = queryHintsResultSchema.parse(queryHintReply(request))
    expect(matchesQueryHintsRequest(result, request)).toBe(true)
    const render = (typeDetail: boolean, byName = true) => projectionLabels(result, {
      text: request.text, caret: request.text.length, selections: [], view: { provider: 'bigquery' },
      settings: { ...activeHintSettings.defaults, 'textEditor.queryHints.outputType.bigquery.mode': 'off',
        'textEditor.queryHints.setMapping.mode': 'always', 'textEditor.queryHints.setMapping.positions': false,
        'textEditor.queryHints.setMapping.typeDetail': typeDetail, 'textEditor.queryHints.setMapping.byName': byName }
    }).map(item => item.label)
    expect(render(false)).toEqual(['UNION BY NAME → #2 amount', 'UNION BY NAME → #1 id'])
    expect(render(true)).toEqual(['UNION BY NAME → #2 amount · result INT64', 'UNION BY NAME → #1 id · result INT64'])
    expect(render(true, false)).toEqual([])
  })
  it('applies selection filters to the alias range and limits each provider independently', () => {
    const prefs = { 'textEditor.queryHints.insertTarget.scope': 'selection', 'textEditor.queryHints.setMapping.sqlserver.mode': 'off' } as const
    expect(labels(prefs)).toEqual([])
    expect(labels(prefs, graph, { selections: [span('net')] }).map(item => item.label)).toEqual(['→ INSERT amount'])
    expect(labels(prefs, { ...graph, provider: 'bigquery' }).map(item => item.label)).toEqual(['UNION #1 → net'])
  })
  it('suppresses unchanged output names without hiding a different destination', () => {
    const same = { ...graph, items: graph.items.map(node => node.id === 6 ? { ...node, name: name('net') } : node) }
    expect(labels({ 'textEditor.queryHints.setMapping.mismatchesOnly': true, 'textEditor.queryHints.defaultMode': 'always' }, same)
      .map(item => item.label)).toEqual(['→ INSERT amount', '→ INSERT amount'])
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
