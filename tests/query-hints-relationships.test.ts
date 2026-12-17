import { describe, expect, it } from 'vitest'
import { prepareHints } from '../src/renderer/src/editor/query-hint-layout'
import { projectionLabels } from '../src/renderer/src/editor/query-hint-projections'
import { columnTrace } from '../src/renderer/src/editor/query-hint-trace'
import { queryHintSample } from '../src/shared/query-hints/catalog'
import { queryHintGraphSchema, validHintGraph, type QueryHintGraph } from '../src/shared/query-hints/facts'
import { matchesQueryHintsRequest, type QueryHintsRequest } from '../src/shared/query-hints/ipc'
import { defaultSettings, type SettingsValues } from '../src/shared/settings/catalog'

const text = 'SELECT a.k FROM A a JOIN B b ON a.k=b.id'
const span = { start: text.indexOf('a.k='), end: text.length }
const key = { name: 'FK_Orders', child: 'a', parent: 'b', enforcement: 'enforced', pairs: [
  { child: 'k', parent: 'id', matched: true }, { child: 'org', parent: 'tenant', matched: false }
] }
const build = (item: object, provider = 'sqlserver') => ({
  provider, isIncomplete: false, reasons: [], edges: [], items: [
    { kind: 'scope', id: 0, returnsRows: true, span: { start: 0, end: text.length } }, { id: 1, scope: 0, span, ...item }
  ]
})
const schema = queryHintGraphSchema(text)
const graph = schema.parse(build({ kind: 'partialKey', key }))
const labels = (graph: QueryHintGraph, patch: Partial<SettingsValues> = {}, sql = text) => projectionLabels(graph, {
  text: sql, caret: 0, selections: [], view: { provider: graph.provider },
  settings: { ...defaultSettings, 'textEditor.queryHints.defaultMode': 'always', ...patch }
})

describe('argument and declared-key hints', () => {
  it('shows the correct enforcement status in provider settings examples', () => {
    expect(queryHintSample('relationship', 'sqlserver')).toContain('Enforced FK · FK_Sales · o → c')
    expect(queryHintSample('relationship', 'bigquery')).toContain('Unenforced FK · FK_Sales · o → c')
    expect(queryHintSample('partialKey', 'sqlserver')).toContain('FK also uses TenantId')
    expect(queryHintSample('partialKey', 'bigquery')).toContain('Unenforced FK also uses TenantId')
  })

  it('requires the selected family and a live binding for index facts, and rejects inconsistent keys', () => {
    const request: QueryHintsRequest = { requestId: crypto.randomUUID(), documentId: crypto.randomUUID(), version: 1, text,
      context: { providerId: 'sqlserver', connectionId: crypto.randomUUID() }, families: ['partialKey'] }
    const result = { ...graph, version: 1 }
    expect(matchesQueryHintsRequest(result, request)).toBe(true)
    expect(matchesQueryHintsRequest(result, { ...request, families: ['relationship'] })).toBe(false)
    expect(matchesQueryHintsRequest(result, { ...request, context: { providerId: 'sqlserver' } })).toBe(false)
    for (const invalid of [
      { ...key, child: 'B' }, { ...key, pairs: [] }, { ...key, pairs: [key.pairs[0]] },
      { ...key, pairs: [key.pairs[1]] }, { ...key, pairs: [key.pairs[0], { ...key.pairs[0], matched: false }] },
      { ...key, unique: true }, { ...key, enforcement: 'unenforced' }
    ]) expect(schema.safeParse(build({ kind: 'partialKey', key: invalid })).success).toBe(false)
    expect(schema.safeParse(build({ kind: 'relationship', key })).success).toBe(false)
    expect(schema.safeParse(build({ kind: 'partialKey', key }, 'bigquery')).success).toBe(false)
  })

  it('keeps missing-pair previews read-only and suppresses disabled details independently', () => {
    expect(labels(graph, { 'textEditor.queryHints.relationship.mode': 'off' })[0]).toMatchObject({
      label: 'FK also uses org', evidence: 'Enforced FK · Partial match · Preview · [a].[org] = [b].[tenant]'
    })
    expect(labels(graph, { 'textEditor.queryHints.partialKey.missing': 'count',
      'textEditor.queryHints.partialKey.predicate': false })[0]).toMatchObject({
      label: 'FK · 1 of 2 matched', evidence: 'Enforced FK · Partial match'
    })
    const bq = schema.parse(build({ kind: 'partialKey', key: { ...key, enforcement: 'unenforced' } }, 'bigquery'))
    expect(labels(bq)[0].label).toBe('Unenforced FK also uses org')
    expect(labels(bq)[0].evidence).toContain('`a`.`org` = `b`.`tenant`')
    expect(labels(bq, { 'textEditor.queryHints.partialKey.declared': false })).toEqual([])
    const untrusted = schema.parse(build({ kind: 'partialKey', key: { ...key, enforcement: 'declared' } }))
    expect(labels(untrusted, { 'textEditor.queryHints.partialKey.declared': false })).toEqual([])
    expect(labels(graph, { 'textEditor.queryHints.partialKey.mode': 'off', 'textEditor.queryHints.relationship.mode': 'always' })).toEqual([])
  })

  it('keeps the partial-key warning if the entire predicate cannot fit in the inspector', () => {
    const wide = schema.parse(build({ kind: 'partialKey', key: { ...key, pairs: [
      key.pairs[0], { ...key.pairs[1], child: 'x'.repeat(100), parent: 'y'.repeat(100) }
    ] } }))
    const [warning] = labels(wide)
    expect(warning.evidence).toBe('Enforced FK · Partial match')
    expect(prepareHints({ getLineCount: () => 1, getLineContent: () => text },
      [{ ...warning, line: 1, column: warning.anchor + 1 }])).toHaveLength(1)
  })

  it('separates relationship details, enforcement and target uniqueness', () => {
    const complete = { ...key, pairs: [key.pairs[0]], unique: true }
    const match = schema.parse(build({ kind: 'relationship', key: complete }))
    expect(labels(match, { 'textEditor.queryHints.partialKey.mode': 'off' })[0].label).toBe('Enforced FK · FK_Orders · a → b · Unique target')
    expect(labels(match, { 'textEditor.queryHints.relationship.direction': false, 'textEditor.queryHints.relationship.keyName': false,
      'textEditor.queryHints.relationship.pairs': true, 'textEditor.queryHints.relationship.multiplicity': false })[0].label)
      .toBe('Enforced FK · k = id')
    const bq = schema.parse(build({ kind: 'relationship', key: { ...key, enforcement: 'unenforced', pairs: [key.pairs[0]] } }, 'bigquery'))
    expect(labels(bq)[0].label).toBe('Unenforced FK · FK_Orders · a → b')
    expect(labels(bq, { 'textEditor.queryHints.relationship.unenforced': false })).toEqual([])
  })

  it('separates parameter names, types, modes, routine kinds and literal controls', () => {
    const arg = { parameter: 'amount', type: 'NUMERIC', literal: false, sameName: false, mode: 'IN', routine: 'procedure' }
    const call = (patch = {}) => schema.parse(build({ kind: 'argument', argument: { ...arg, ...patch } }))
    expect(labels(call())[0].label).toBe('amount · NUMERIC · IN')
    expect(labels(call(), { 'textEditor.queryHints.argument.typeDetail': false, 'textEditor.queryHints.argument.modeDetail': false })[0].label)
      .toBe('amount')
    expect(labels(call(), { 'textEditor.queryHints.argument.procedures': false })).toEqual([])
    expect(labels(call(), { 'textEditor.queryHints.argument.literalsOnly': true })).toEqual([])
    expect(labels(call({ sameName: true }))).toEqual([])
    expect(labels(call({ routine: 'builtIn' }), { 'textEditor.queryHints.argument.builtIns': false })).toEqual([])
    expect(labels(call({ routine: 'udf' }), { 'textEditor.queryHints.argument.udfs': false })).toEqual([])
    for (const mode of ['OUT', 'INOUT']) {
      for (const routine of ['udf', 'builtIn'])
        expect(schema.safeParse(build({ kind: 'argument', argument: { ...arg, mode, routine } })).success).toBe(false)
      expect(schema.safeParse(build({ kind: 'argument', argument: { ...arg, mode, literal: true } }, 'bigquery')).success).toBe(false)
    }
  })

  it('allows one shared implicit target span without treating it as a unique trace location', () => {
    const sql = 'INSERT t SELECT 1,2'
    const range = (start: number, end = start + 1) => ({ start, end })
    const target = (id: number, name: string) => ({ kind: 'target', id, scope: 0, ordinal: id, implicit: true,
      span: range(7), name: { value: name, evidence: 'syntax' } })
    const source = { provider: 'sqlserver', isIncomplete: false, reasons: [], items: [
      { kind: 'scope', id: 0, destination: ['t'], span: range(0, sql.length) }, target(1, 'a'), target(2, 'b'),
      { kind: 'scope', id: 3, parent: 0, span: range(9, sql.length) },
      { kind: 'output', id: 4, scope: 3, ordinal: 1, form: 'literal', span: range(16) },
      { kind: 'output', id: 5, scope: 3, ordinal: 2, form: 'literal', span: range(18) }
    ], edges: [1, 2].map(id => ({ kind: 'assigns', from: 3 + id, to: id, evidence: 'syntax' })) }
    const schema = queryHintGraphSchema(sql)
    const result = schema.parse(source)
    for (const family of ['implicitConversion', 'narrowing']) {
      const request = { connected: false, metadataBytes: 0, families: [family] }
      expect(validHintGraph(result, sql, request)).toBe(true)
      expect(validHintGraph({ ...result, provider: 'bigquery' }, sql, request)).toBe(true)
      expect(validHintGraph(result, sql, { ...request, families: ['outputType'] })).toBe(false)
    }
    const indexed = { ...source,
      items: source.items.map(node => 'name' in node ? { ...node, name: { ...node.name, evidence: 'index' } } : node),
      edges: source.edges.map(edge => ({ ...edge, evidence: 'index' })) }
    expect(schema.safeParse(indexed).success).toBe(true)
    expect(schema.safeParse({ ...source, provider: 'bigquery' }).success).toBe(true)
    expect(schema.safeParse({ ...indexed, provider: 'bigquery' }).success).toBe(false)
    const view = { provider: result.provider }
    expect(columnTrace(result, { settings: defaultSettings, view, caret: 7, selection: range(7, 7), explicit: true })).toBeUndefined()
    expect(labels(result, {}, sql).map(item => item.label)).toEqual(['→ INSERT a', '→ INSERT b'])
    expect(labels(result, { 'textEditor.queryHints.insertTarget.implicit': false }, sql)).toEqual([])
    expect(schema.safeParse({ ...source, edges: source.edges.map(edge => ({ ...edge, evidence: 'index' })) }).success).toBe(false)
    for (const other of [target(2, 'a'), { ...target(2, 'b'), span: range(8) }, { ...target(2, 'b'), implicit: undefined }])
      expect(schema.safeParse({ ...source, items: source.items.map((item, index) => index === 2 ? other : item) }).success).toBe(false)
  })
})
