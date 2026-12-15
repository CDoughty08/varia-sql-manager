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
    expect(labels({ 'textEditor.queryHints.nullability.states': 'changed', 'textEditor.queryHints.ordinal.orderBy': false })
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
