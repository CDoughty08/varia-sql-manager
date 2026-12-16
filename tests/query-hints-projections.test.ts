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
  it('retains the source expression but displays the type after the alias and before the next clause', () => {
    expect(labels().map(item => item.label)).toEqual(['varchar(64)', 'nullable', 'name'])
    expect(labels()[0]).toMatchObject({ anchor: aliasEnd, projection: 0, span: { start, end: aliasEnd } })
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
