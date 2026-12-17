import { describe, expect, it } from 'vitest'
import { projectionLabels, type ProjectionContext } from '../src/renderer/src/editor/query-hint-projections'
import { queryHintGraphSchema } from '../src/shared/query-hints/facts'
import { activeHintSettings, type HintOverrides } from '../src/shared/settings/query-hints'

const text = 'SELECT a, CAST(NULL AS varchar(64)) AS name FROM t ORDER BY 2'
const cast = 'CAST(NULL AS varchar(64))'
const start = text.indexOf(cast)
const aliasEnd = text.indexOf(' FROM')
const graph = queryHintGraphSchema(text).parse({
  provider: 'sqlserver', isIncomplete: false, reasons: [], edges: [],
  items: [
    { kind: 'scope', id: 0, span: { start: 0, end: text.length }, returnsRows: true },
    { kind: 'output', form: 'column', id: 1, ordinal: 1, scope: 0, span: { start: 7, end: 8 },
      type: { value: { base: 'tinyint' }, evidence: 'index' }, nullable: { value: false, evidence: 'index' } },
    { kind: 'output', form: 'cast', id: 2, ordinal: 2, scope: 0, span: { start, end: start + cast.length }, aliasEnd,
      name: { value: 'name', evidence: 'syntax' },
      type: { value: { base: 'varchar', capacity: { size: 64, unit: 'bytes' } }, evidence: 'syntax' },
      nullable: { value: true, evidence: 'inferred' } },
    { kind: 'ordinal', id: 3, scope: 0, output: 2, clause: 'orderBy', span: { start: text.length - 1, end: text.length } }
  ]
})
function labels(prefs: HintOverrides = {}, context: Partial<Omit<ProjectionContext, 'settings'>> = {}) {
  return projectionLabels(graph, {
    settings: { ...activeHintSettings.defaults, ...prefs }, text, caret: 0, selections: [], view: { provider: 'sqlserver' }, ...context
  })
}
const always = { 'textEditor.queryHints.defaultMode': 'always' } as const

describe('inline query projection labels', () => {
  it('aligns only trailing output sites and assigns ordinal references to their own statement', () => {
    const first = 'INSERT T(dst, qty) SELECT 1 AS shown, 2;'
    const second = 'SELECT SUBSTRING(code, 3, 4) FROM U ORDER BY 1'
    const text = first + '\n' + second
    const slot = (part: string) => ({ start: text.indexOf(part), end: text.indexOf(part) + part.length })
    const name = (value: string) => ({ value, evidence: 'syntax' })
    const conversion = { context: 'write', from: { base: 'int' }, to: { base: 'bigint' }, explicit: false, column: false }
    const facts = queryHintGraphSchema(text).parse({
      provider: 'sqlserver', isIncomplete: false, reasons: [], items: [
        { id: 0, kind: 'scope', span: slot(first), destination: ['T'] },
        { id: 1, kind: 'target', scope: 0, ordinal: 1, name: name('dst'), span: slot('dst') },
        { id: 2, kind: 'target', scope: 0, ordinal: 2, name: name('qty'), span: slot('qty') },
        { id: 3, kind: 'scope', parent: 0, span: slot('SELECT 1 AS shown, 2') },
        { id: 4, kind: 'output', scope: 3, ordinal: 1, span: slot('1'), name: name('shown'), aliasEnd: slot('shown').end },
        { id: 5, kind: 'output', scope: 3, ordinal: 2, span: slot('2') },
        { id: 6, kind: 'conversion', scope: 3, span: slot('1'), conversion },
        { id: 7, kind: 'conversion', scope: 3, span: slot('2'), conversion },
        { id: 8, kind: 'scope', span: slot(second), returnsRows: true },
        { id: 9, kind: 'output', scope: 8, ordinal: 1, span: slot('SUBSTRING(code, 3, 4)') },
        { id: 10, kind: 'argument', scope: 8, span: slot('3'),
          argument: { routine: 'builtIn', parameter: 'start', literal: true, sameName: false } },
        { id: 11, kind: 'ordinal', scope: 8, output: 9, clause: 'orderBy', span: { start: text.length - 1, end: text.length } }
      ], edges: [{ kind: 'assigns', from: 4, to: 1, evidence: 'syntax' }, { kind: 'assigns', from: 5, to: 2, evidence: 'syntax' }]
    })
    for (const caret of [0, text.length]) {
      const result = projectionLabels(facts, { text, caret, selections: [], view: { provider: 'sqlserver' },
        settings: { ...activeHintSettings.defaults, ...always, 'textEditor.queryHints.implicitConversion.mode': 'always' } })
      expect(result.map(({ id, anchor, projection, statementScope }) => [id, anchor, projection, statementScope])).toEqual([
        ['insertTarget', slot('shown').end, 3, 0], ['insertTarget', slot('2').end, 3, 0],
        ['implicitConversion', slot('1').end, undefined, undefined], ['implicitConversion', slot('2').end, 3, 0],
        ['argument', slot('3').end, undefined, undefined], ['ordinal', text.length, undefined, 8]
      ])
    }
  })

  it('keeps GoogleSQL type levels balanced at every depth and applies casing after collapsing a level', () => {
    const nested = (depth: number, base = 'ARRAY<STRUCT<INT64, STRUCT<STRING>>>') => projectionLabels({
      ...graph, provider: 'bigquery', items: [
        graph.items[0],
        { kind: 'output', form: 'column', id: 1, scope: 0, span: { start: 7, end: 8 },
          type: { value: { base }, evidence: 'index' } }
      ]
    }, { text, caret: 0, selections: [], view: { provider: 'bigquery' }, settings: { ...activeHintSettings.defaults, ...always,
      'textEditor.queryHints.outputType.depth': depth, 'textEditor.queryHints.outputType.casing': 'lower' } })[0].label
    expect(nested(0)).toBe('array')
    expect(nested(1)).toBe('array<struct>')
    expect(nested(2)).toBe('array<struct<int64, struct>>')
    expect(nested(8)).toBe('array<struct<int64, struct<string>>>')
    expect(nested(8, 'STRUCT<' + 'INT64, '.repeat(50) + 'STRING>')).toBe('struct')
    expect(nested(8, 'ARRAY<STRUCT<INT64>')).toBe('array')
    expect(nested(0, 'INT64')).toBe('int64')
  })
  it('hides every branch of a CTE when CTE output types are disabled', () => {
    const text = 'WITH c AS (SELECT 1 AS n UNION ALL SELECT 2) SELECT c.n FROM c'
    const slot = (name: string) => ({ start: text.indexOf(name), end: text.indexOf(name) + name.length })
    const type = { value: { base: 'INT64' }, evidence: 'inferred' } as const
    const graph = queryHintGraphSchema(text).parse({
      provider: 'bigquery', isIncomplete: false, reasons: [], items: [
        { id: 0, kind: 'scope', span: slot(text), returnsRows: true },
        { id: 1, kind: 'scope', parent: 0, span: slot('c AS (SELECT 1 AS n UNION ALL SELECT 2)'), declarationKind: 'cte',
          declaration: 'c', identifier: slot('c') },
        { id: 2, kind: 'output', scope: 1, form: 'literal', ordinal: 1, span: slot('1'), type },
        { id: 3, kind: 'scope', parent: 0, span: slot('SELECT 2'), setOperator: 'union' },
        { id: 4, kind: 'output', scope: 3, form: 'literal', ordinal: 1, span: slot('2'), type },
        { id: 5, kind: 'scope', parent: 0, span: slot('SELECT c.n FROM c') },
        { id: 6, kind: 'output', scope: 5, form: 'column', ordinal: 1, span: slot('c.n'), type }
      ], edges: [{ kind: 'branch', from: 4, to: 2, evidence: 'syntax' }]
    })
    const outputs = (ctes: boolean) => projectionLabels(graph, {
      text, caret: 0, selections: [], view: { provider: 'bigquery' },
      settings: { ...activeHintSettings.defaults, ...always, 'textEditor.queryHints.outputType.ctes': ctes }
    }).filter(item => item.id === 'outputType').map(item => item.span)
    expect(outputs(true)).toEqual([slot('1'), slot('2'), slot('c.n')])
    expect(outputs(false)).toEqual([slot('c.n')])
  })

  it('distinguishes an indexed scalar function return from an indexed column', () => {
    const sql = 'SELECT app.TotalPrice(Id) FROM Thing'
    const end = sql.indexOf(' FROM')
    const result = projectionLabels({ ...graph, items: [
      { kind: 'scope', id: 0, span: { start: 0, end: sql.length }, returnsRows: true },
      { kind: 'output', form: 'expression', id: 1, ordinal: 1, scope: 0, span: { start: 7, end },
        type: { value: { base: 'money' }, evidence: 'index' } }
    ] }, {
      settings: { ...activeHintSettings.defaults, ...always, 'textEditor.queryHints.outputType.computed': true },
      text: sql, caret: 7, selections: [], view: { provider: 'sqlserver' }
    })
    expect(result).toMatchObject([{ id: 'outputType', label: 'money', evidence: 'Indexed metadata' }])
  })

  it.each(['\n', '\r\n'])('keeps the exact end boundary active before %j without spanning whitespace', nl => {
    const input = text + nl + '  '
    for (const prefs of [
      { 'textEditor.queryHints.outputType.mode': 'statement' },
      { ...always, 'textEditor.queryHints.outputType.scope': 'statement' }
    ] as const) {
      const types = (caret: number) => labels(prefs, { caret, text: input }).filter(x => x.id === 'outputType')
      expect(types(text.length)).toHaveLength(2)
      expect(types(text.length + nl.length)).toHaveLength(0)
    }
  })

  it('prefers the next statement when two scopes touch', () => {
    const input = 'SELECT a;SELECT b'
    const items = [0, 9].flatMap((start, index) => [
      { kind: 'scope', id: index * 2, span: { start, end: index ? input.length : 9 }, returnsRows: true },
      { ...graph.items[1], id: index * 2 + 1, scope: index * 2, span: { start: start + 7, end: start + 8 } }
    ])
    const result = projectionLabels(queryHintGraphSchema(input).parse({ ...graph, items }), {
      settings: { ...activeHintSettings.defaults, 'textEditor.queryHints.defaultMode': 'statement' },
      text: input, caret: 9, selections: [], view: { provider: 'sqlserver' }
    })
    expect(result.filter(x => x.id === 'outputType').map(x => x.anchor)).toEqual([input.length])
  })
  it('separates computed expressions, aggregates, windows and source nullability', () => {
    const values = (prefs: HintOverrides) => projectionLabels({
      ...graph, items: [
        graph.items[0],
        ...(['aggregate', 'window', undefined] as const).map((computation, i) => ({
          kind: 'output' as const, form: 'expression' as const, id: i + 1, computation, scope: 0,
          span: { start: 7 + i, end: 8 + i }, type: { value: { base: ['int', 'bigint', 'real'][i] }, evidence: 'inferred' as const }
        })),
        { kind: 'output', id: 4, scope: 0, form: 'column', span: { start: 10, end: 11 },
          nullable: { value: true, evidence: 'inferred' }, nullExtended: true }
      ]
    }, { text, caret: 0, selections: [], view: { provider: 'sqlserver' }, settings: { ...activeHintSettings.defaults, ...always, ...prefs } })
      .map(item => item.label)
    expect(values({ 'textEditor.queryHints.outputType.computed': false })).toEqual(['int', 'bigint', 'nullable · source not null'])
    expect(values({ 'textEditor.queryHints.outputType.aggregates': false, 'textEditor.queryHints.outputType.windows': false,
      'textEditor.queryHints.nullability.origin': true })).toEqual(['real', 'nullable · source not null'])
    expect(values({ 'textEditor.queryHints.localInference': false })).toEqual([])
    const changedOnly = { 'textEditor.queryHints.outputType.mode': 'off', 'textEditor.queryHints.ordinal.mode': 'off',
      'textEditor.queryHints.nullability.states': 'changed' } as const
    expect(values(changedOnly)).toEqual(['nullable · source not null'])
    expect(values({ ...changedOnly, 'textEditor.queryHints.nullability.origin': false })).toEqual(['nullable'])
    expect(labels(changedOnly)).toEqual([])
  })
  it('retains the source expression but displays the type after the alias and before the next clause', () => {
    expect(labels().map(item => item.label)).toEqual(['varchar(64)', 'nullable', 'name'])
    expect(labels()[0]).toMatchObject({ anchor: aliasEnd, projection: 0, statementScope: 0, span: { start, end: aliasEnd } })
    expect(labels({}, { caret: 7 })[0]).toMatchObject({ label: 'tinyint', evidence: 'Indexed column', anchor: 8 })
    expect(labels(always).map(item => item.label)).toEqual(['tinyint', 'varchar(64)', 'nullable', 'name'])
  })

  it('keeps local projection alignment separate from statement ownership across nested and ordinal sites', () => {
    const inner = 'SELECT a FROM t GROUP BY 1'
    const cte = `c AS (SELECT a FROM (${inner}) d)`
    const first = `WITH ${cte} SELECT a FROM c;`
    const second = 'SELECT b FROM u ORDER BY 1'
    const text = first + '\n' + second
    const span = (part: string) => ({ start: text.indexOf(part), end: text.indexOf(part) + part.length })
    const column = (part: string) => ({ start: span(part).start + 7, end: span(part).start + 8 })
    const lastDigit = (part: string) => ({ start: span(part).end - 1, end: span(part).end })
    const type = { value: { base: 'STRING' }, evidence: 'index' }
    const input = queryHintGraphSchema(text).parse({ ...graph, provider: 'bigquery', items: [
      { kind: 'scope', id: 0, span: span(first), returnsRows: true },
      { kind: 'scope', id: 1, span: span(cte), parent: 0 },
      { kind: 'scope', id: 2, span: span(inner), parent: 1 },
      { kind: 'output', id: 3, scope: 2, ordinal: 1, form: 'column', span: column(inner), type,
        nullable: { value: true, evidence: 'index' } },
      { kind: 'ordinal', id: 4, scope: 2, output: 3, clause: 'groupBy', span: lastDigit(inner) },
      { kind: 'scope', id: 5, span: span(second), returnsRows: true },
      { kind: 'output', id: 6, scope: 5, ordinal: 1, form: 'column', span: column(second), type },
      { kind: 'ordinal', id: 7, scope: 5, output: 6, clause: 'orderBy', span: lastDigit(second) }
    ] })
    const render = (caret: number, data = input) => projectionLabels(data, {
      settings: { ...activeHintSettings.defaults, ...always }, text, caret, selections: [], view: { provider: 'bigquery' }
    })
    for (const caret of [column(inner).start, text.length]) {
      const labels = render(caret)
      expect(labels.map(item => [item.id, item.statementScope, item.projection])).toEqual([
        ['outputType', 0, 2], ['nullability', 0, 2], ['ordinal', 0, undefined],
        ['outputType', 5, 5], ['ordinal', 5, undefined]
      ])
      for (const label of labels.filter(item => item.id === 'ordinal')) expect(label).not.toHaveProperty('projection')
    }
    const missing = { ...input, items: input.items.filter(item => item.id !== 1) }
    expect(render(0, missing).map(label => label.statementScope)).toEqual([5, 5])
  })

  it('keeps a T-SQL prefix alias visible in Smart while anchoring after the expression', () => {
    const text = 'SELECT renamed = t.Id FROM dbo.T t'
    const start = text.indexOf('t.Id'), end = start + 4
    const output = { ...graph.items[1], span: { start, end }, aliasStart: 7 }
    const input = { ...graph, items: [{ ...graph.items[0], span: { start: 0, end: text.length } }, output] }
    const schema = queryHintGraphSchema(text)
    expect(projectionLabels(schema.parse(input), { settings: activeHintSettings.defaults, text, caret: text.length,
      selections: [], view: { provider: 'sqlserver' } })[0]).toMatchObject({ anchor: end, label: 'tinyint' })
    expect(schema.safeParse({ ...input, provider: 'bigquery' }).success).toBe(false)
    expect(schema.safeParse({ ...input, items: [input.items[0], { ...output, aliasStart: start }] }).success).toBe(false)
  })

  it('prefers names visible inside a CTE and keeps anonymous ORDER BY targets as expressions', () => {
    const text = 'WITH c(x,z) AS (SELECT TOP (1) a AS y, b + 1 FROM dbo.T ORDER BY 1, 2) SELECT x FROM c'
    const a = text.indexOf('a AS y'), b = text.indexOf('b + 1'), at = text.indexOf('1, 2')
    const schema = queryHintGraphSchema(text)
    const scope = { kind: 'scope', id: 1, parent: 0, span: { start: 5, end: at + 5 }, declarationKind: 'cte',
      declaration: 'c', identifier: { start: 5, end: 6 } }
    const output = { kind: 'output', id: 2, scope: 1, ordinal: 1, span: { start: a, end: a + 1 },
      name: { value: 'x', evidence: 'syntax' } }
    const ref = { kind: 'ordinal', id: 4, scope: 1, output: 2, clause: 'orderBy', span: { start: at, end: at + 1 } }
    const items = [
      { ...graph.items[0], span: { start: 0, end: text.length } }, scope, { ...output, aliasEnd: a + 6 },
      { ...output, id: 3, ordinal: 2, span: { start: b, end: b + 5 }, name: { value: 'z', evidence: 'syntax' } },
      { ...ref, name: { value: 'y', evidence: 'syntax' } },
      { ...ref, id: 5, output: 3, span: { start: at + 3, end: at + 4 }, name: { unknown: 'unresolved' } }
    ]
    const input = schema.parse({ ...graph, items })
    const render = (prefs: HintOverrides) => projectionLabels(input, {
      settings: { ...activeHintSettings.defaults, ...prefs }, text, caret: at, selections: [], view: { provider: 'sqlserver' }
    }).map(row => row.label)
    expect(render({})).toEqual(['y', 'b + 1'])
    expect(render({ 'textEditor.queryHints.ordinal.expression': 'expression' })).toEqual(['a', 'b + 1'])
    expect(schema.safeParse({ ...graph, items, provider: 'bigquery' }).success).toBe(false)
    for (const name of [{ value: 'y', evidence: 'inferred' }, { unknown: 'budget' }]) {
      expect(schema.safeParse({ ...graph, items: [...items.slice(0, 4), { ...ref, name }] }).success).toBe(false)
    }
  })

  it('preserves literal spacing in ordinals and ignores a hidden expression limit', () => {
    const expression = "'a  b  c  d'"
    const text = 'SELECT ' + expression + ' ORDER BY 1'
    const input = queryHintGraphSchema(text).parse({ ...graph, items: [
      { ...graph.items[0], span: { start: 0, end: text.length } },
      { kind: 'output', form: 'literal', id: 1, ordinal: 1, scope: 0, span: { start: 7, end: 7 + expression.length } },
      { kind: 'ordinal', id: 2, scope: 0, output: 1, clause: 'orderBy', span: { start: text.length - 1, end: text.length } }
    ] })
    const labels = projectionLabels(input, { settings: { ...activeHintSettings.defaults, 'textEditor.queryHints.ordinal.maxLength': 8 },
      text, caret: 0, selections: [], view: { provider: 'sqlserver' } })
    expect(labels.map(row => row.label)).toEqual([expression])
  })

  it('keeps type, nullability and ordinal visibility independent in every combination', () => {
    for (let enabled = 0; enabled < 8; enabled++) {
      const rows = labels({
        'textEditor.queryHints.outputType.mode': enabled & 1 ? 'always' : 'off',
        'textEditor.queryHints.nullability.mode': enabled & 2 ? 'always' : 'off',
        'textEditor.queryHints.ordinal.mode': enabled & 4 ? 'always' : 'off'
      })
      const expected = [...enabled & 1 ? ['tinyint', 'varchar(64)'] : [], ...enabled & 2 ? ['nullable'] : [], ...enabled & 4 ? ['name'] : []]
      expect(rows.map(item => item.label)).toEqual(expected)
      if (!(enabled & 1)) expect(JSON.stringify(rows)).not.toMatch(/tinyint|varchar/)
    }
  })

  it('applies source category filters, facet controls and case only to output labels', () => {
    const prefs = { ...always, 'textEditor.queryHints.outputType.direct': false,
      'textEditor.queryHints.outputType.length': false, 'textEditor.queryHints.outputType.casing': 'upper' } as const
    expect(labels(prefs).map(item => item.label)).toEqual(['VARCHAR', 'nullable', 'name'])
    expect(labels({ ...prefs, 'textEditor.queryHints.outputType.casts': false }).map(item => item.label)).toEqual(['nullable', 'name'])
    expect(labels({ ...prefs, 'textEditor.queryHints.localInference': false }).map(item => item.label)).toEqual(['VARCHAR', 'name'])
  })

  it('handles both nullability states, symbols and source expressions with bounded length', () => {
    expect(labels({
      ...always, 'textEditor.queryHints.nullability.states': 'both', 'textEditor.queryHints.nullability.style': 'symbol',
      'textEditor.queryHints.ordinal.expression': 'expression', 'textEditor.queryHints.ordinal.maxLength': 8
    }).map(item => item.label)).toEqual(['tinyint', '!', 'varchar(64)', '?', 'CAST(NU…'])
    expect(labels({ 'textEditor.queryHints.nullability.mode': 'off', 'textEditor.queryHints.ordinal.orderBy': false })
      .map(item => item.label)).toEqual(['varchar(64)'])
  })

  it('limits the requested family to selected slots even while revealing and fails closed for other bindings', () => {
    const prefs = { ...always, 'textEditor.queryHints.outputType.scope': 'selection' } as const
    const view = { provider: 'sqlserver', reveal: true } as const
    expect(labels(prefs, { view }).map(item => item.label)).toEqual(['nullable', 'name'])
    expect(labels(prefs, { view, selections: [{ start: 7, end: 8 }, { start: 5, end: 8 }] })
      .map(item => item.label)).toEqual(['tinyint', 'nullable', 'name'])
    expect(labels(prefs, { view: { ...view, provider: 'bigquery' } })).toEqual([])
    expect(labels(prefs, { view: { ...view, muted: true } })).toEqual([])
  })
})
