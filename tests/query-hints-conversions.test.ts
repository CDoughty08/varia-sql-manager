import { describe, expect, it } from 'vitest'
import { projectionLabels } from '../src/renderer/src/editor/query-hint-projections'
import { conversionLabels } from '../src/renderer/src/editor/query-hint-conversions'
import { queryHintGraphSchema, type QueryHintConversion, type QueryHintDataType } from '../src/shared/query-hints/facts'
import { activeHintSettings, type HintOverrides } from '../src/shared/settings/query-hints'

const sized = (base: string, size: number | 'max', unit: 'utf16' | 'bytes' | 'characters' = 'bytes') => ({ base, capacity: { size, unit } })
const decimal = (precision: number, scale: number) => ({ base: 'decimal', precision, scale })
const narrow = { 'textEditor.queryHints.implicitConversion.mode': 'off' } as const
const implicit = { 'textEditor.queryHints.narrowing.mode': 'off' } as const
const operand = "'abcdef'"
const sql = 'INSERT INTO T (c) SELECT ' + operand
const range = (start: number, end = sql.length) => ({ start, end })
const span = range(sql.lastIndexOf(operand))
const width: QueryHintConversion = {
  from: sized('varchar', 6), to: sized('varchar', 3), context: 'write', column: false, explicit: false
}
function graph(change: Partial<QueryHintConversion>, google = false, source = operand) {
  const span = range(sql.lastIndexOf(operand), sql.length - operand.length + source.length)
  return { provider: google ? 'bigquery' : 'sqlserver', reasons: [], isIncomplete: false, items: [
    { kind: 'scope', id: 0, span: range(0, span.end), destination: ['T'] },
    { kind: 'target', id: 1, scope: 0, ordinal: 1, span: range(15, 16), name: { value: 'c', evidence: 'syntax' } },
    { kind: 'scope', id: 2, parent: 0, span: range(sql.indexOf('SELECT'), span.end) },
    { kind: 'output', id: 3, scope: 2, span, form: 'literal', ordinal: 1 },
    { kind: 'conversion', id: 4, scope: 2, span, conversion: { ...width, ...change } }
  ], edges: [{ kind: 'assigns', from: 3, to: 1, evidence: 'syntax' }] }
}
const schema = queryHintGraphSchema(sql)
function labels(change: Partial<QueryHintConversion> = {}, patch: HintOverrides = {}, google = false, source = operand) {
  const text = sql.replace(operand, source)
  const result = queryHintGraphSchema(text).parse(graph(change, google, source))
  return projectionLabels(result, {
    text, caret: 0, selections: [], view: { provider: result.provider }, settings: {
      ...activeHintSettings.defaults, 'textEditor.queryHints.defaultMode': 'off',
      'textEditor.queryHints.implicitConversion.mode': 'always', 'textEditor.queryHints.narrowing.mode': 'always', ...patch
    }
  })
}
const types = (from: QueryHintDataType, to: QueryHintDataType) => ({ from, to })

describe('conversion and narrowing hints', () => {
  it('keeps the operand and independently displays either kind with destination and result labels off', () => {
    expect(labels({}, narrow)).toMatchObject([{
      id: 'narrowing', anchor: span.end, span, priority: 75, label: 'Width risk · varchar(6) → varchar(3) · bytes'
    }])
    expect(labels({}, implicit)).toMatchObject([{ id: 'implicitConversion', label: 'Implicit write · varchar(6) → varchar(3)' }])
    expect(labels({}, { 'textEditor.queryHints.localInference': false })).toEqual([])
    expect(labels({}, { 'textEditor.queryHints.narrowing.scope': 'selection', ...narrow })).toEqual([])
    expect(labels({}, { 'textEditor.queryHints.implicitConversion.columnOnly': true, 'textEditor.queryHints.narrowing.columnOnly': true })).toEqual([])
    expect(labels({ column: true }, { 'textEditor.queryHints.implicitConversion.columnOnly': true })).toHaveLength(2)
  })

  it('draws the type arrow once at a shared site and retains both inspector details through priority changes', () => {
    const first = labels()
    expect(first.map(x => x.label)).toEqual(['Width risk · varchar(6) → varchar(3) · bytes', 'Implicit write'])
    expect(first.every(x => x.evidence.includes('varchar(6) → varchar(3)'))).toBe(true)
    expect(labels({}, { 'textEditor.queryHints.implicitConversion.priority': 90 }).map(x => x.label))
      .toEqual(['Width risk · bytes', 'Implicit write · varchar(6) → varchar(3)'])
    expect(labels({}, { 'textEditor.queryHints.implicitConversion.priority': 90, 'textEditor.queryHints.narrowing.detail': 'brief',
      'textEditor.queryHints.implicitConversion.detail': 'brief' }).map(x => x.label)).toEqual(['Risk · bytes', 'varchar(6) → varchar(3)'])
    expect(labels({}, { 'textEditor.queryHints.narrowing.width': false }).map(x => x.label)).toEqual(['Implicit write · varchar(6) → varchar(3)'])
    expect(labels({}, { 'textEditor.queryHints.narrowing.units': false, ...narrow })[0].label).not.toContain('bytes')
  })

  it('separates inferred context, widening and lossy filtering from the narrowing controls', () => {
    for (const context of ['predicate', 'expression', 'join', 'write'] as const) {
      const change = { context, ...types({ base: 'bigint' }, { base: 'int' }) }
      expect(labels(change, { [`textEditor.queryHints.implicitConversion.${context}s`]: false }).map(x => x.id)).toEqual(['narrowing'])
      expect(labels(change, { [`textEditor.queryHints.narrowing.${context}s`]: false }).map(x => x.id)).toEqual(['implicitConversion'])
    }
    const widening = types({ base: 'int' }, { base: 'bigint' })
    expect(labels(widening, { 'textEditor.queryHints.implicitConversion.lossy': false }).map(x => x.label)).toEqual(['Implicit write · int → bigint'])
    expect(labels(widening, { 'textEditor.queryHints.implicitConversion.widening': false })).toEqual([])
    expect(labels({}, { 'textEditor.queryHints.implicitConversion.lossy': false }).map(x => x.id)).toEqual(['narrowing'])
    const text = { ...types(sized('varchar', 12), { base: 'int' }), context: 'join' as const, column: true }
    expect(labels(text).map(x => x.label)).toEqual(['Implicit join · varchar(12) → int'])
    expect(labels(text, { 'textEditor.queryHints.implicitConversion.lossy': false })).toEqual([])
    const set = { ...width, context: 'set' as const }
    const toggles = { ...activeHintSettings.defaults, 'textEditor.queryHints.narrowing.sets': false }
    expect(conversionLabels(set, 'sqlserver', toggles, () => true).map(x => x.id)).toEqual(['implicitConversion'])
    expect(conversionLabels(set, 'sqlserver', { ...toggles, 'textEditor.queryHints.implicitConversion.sets': false }, () => true)).toEqual([])
  })

  it('compares like units, includes MAX, distinguishes encoding from width and hides unproven sizes', () => {
    expect(schema.safeParse(graph({ to: sized('varchar', 3, 'utf16') })).success).toBe(false)
    expect(labels(types(sized('varbinary', 'max'), sized('binary', 4)), narrow)[0].label).toContain('varbinary(max) → binary(4) · bytes')
    expect(labels(types(sized('nvarchar', 10, 'utf16'), sized('nvarchar', 5, 'utf16')), narrow)[0].label).toContain('UTF-16 units')
    expect(labels(types(sized('varchar', 6), sized('varchar', 'max')), narrow)).toEqual([])
    const max = types(sized('varchar', 'max'), sized('nvarchar', 'max', 'utf16'))
    expect(labels(max, { ...implicit, 'textEditor.queryHints.implicitConversion.widening': false })).toHaveLength(1)
    expect(labels(max, narrow)).toEqual([])
    expect(labels({ from: { base: 'varchar' } }, narrow)).toEqual([])
    const mixed = types(sized('nvarchar', 10, 'utf16'), sized('varchar', 4))
    expect(labels(mixed, { ...narrow, 'textEditor.queryHints.narrowing.encoding': false })).toEqual([])
    expect(labels(mixed, { ...narrow, 'textEditor.queryHints.narrowing.width': false })[0].evidence).toContain('re-encoded')
    expect(labels(types({ ...sized('varchar', 10), collation: 'Latin1_General_100_CI_AS_SC_UTF8' },
      { ...sized('varchar', 10), collation: 'Latin1_General_100_CI_AS' }), narrow)[0].evidence).toContain('re-encoded')
  })

  it('keeps potential code page loss visible for equal or wider byte strings', () => {
    const source = { ...sized('varchar', 20), collation: 'Cyrillic_General_CI_AS' }
    for (const width of [20, 40]) {
      const to = { ...sized('varchar', width), collation: 'Latin1_General_CI_AS' }
      const conversion = types(source, to)
      expect(labels(conversion, { ...implicit, 'textEditor.queryHints.implicitConversion.lossy': false })).toEqual([])
      expect(labels(conversion, { ...implicit, 'textEditor.queryHints.implicitConversion.widening': false })).toHaveLength(1)
      const [risk] = labels(conversion, narrow)
      expect(risk.evidence).toContain('may change when re-encoded')
      if (width === 20) expect(risk.label).toContain('collation change')
      expect(labels(conversion, { ...narrow, 'textEditor.queryHints.narrowing.encoding': false })).toEqual([])
      expect(labels(conversion, { ...narrow, 'textEditor.queryHints.narrowing.potential': false })).toEqual([])
      expect(labels(types(source, { ...to, collation: source.collation.toLowerCase() }), narrow)).toEqual([])
      expect(labels(types({ ...source, collation: 'Cyrillic_General_100_CI_AS_SC_UTF8' },
        { ...to, collation: 'Latin1_General_100_CI_AS_SC_UTF8' }), narrow)).toEqual([])
    }
  })

  it('accounts for fractional and integer digits separately and respects exact ranges', () => {
    const precisionOff = { ...narrow, 'textEditor.queryHints.narrowing.precision': false }
    const scaleOff = { ...narrow, 'textEditor.queryHints.narrowing.scale': false }
    const range = types(decimal(9, 2), decimal(10, 4))
    expect(labels(range, scaleOff)[0].evidence).toContain('range')
    expect(labels(range, precisionOff)).toEqual([])
    const round = types(decimal(10, 5), decimal(9, 2))
    expect(labels(round, scaleOff)).toEqual([])
    expect(labels(round, precisionOff)[0].evidence).toContain('rounded')
    expect(labels(types({ base: 'int' }, decimal(10, 0)), narrow)).toEqual([])
    expect(labels(types(decimal(10, 0), { base: 'int' }), narrow)).toHaveLength(1)
    expect(labels(types(decimal(2, 0), { base: 'tinyint' }), narrow)).toHaveLength(1)
    expect(labels(types({ base: 'INT64' }, { base: 'FLOAT64' }), narrow, true)[0].evidence).toContain('precision')
    expect(labels(types({ base: 'INT64' }, { base: 'NUMERIC' }), narrow, true)).toEqual([])
    expect(labels(types({ base: 'NUMERIC' }, { base: 'NUMERIC', precision: 16, scale: 2 }), precisionOff, true)[0].evidence).toContain('rounded')
  })

  it('suppresses a numeric risk on a verified in-range literal and preserves its implicit arrow', () => {
    const integer = { ...types({ base: 'INT64' }, { base: 'FLOAT64' }), integerFits: true as const }
    expect(schema.safeParse(graph(integer, true)).success).toBe(false)
    const text = sql.replace(operand, '12345678')
    const sample = graph(integer, true)
    const facts = queryHintGraphSchema(text).parse(sample)
    const settings = { ...activeHintSettings.defaults, 'textEditor.queryHints.defaultMode': 'always' as const,
      'textEditor.queryHints.insertTarget.mode': 'off' as const, 'textEditor.queryHints.narrowing.mode': 'always' as const }
    expect(projectionLabels(facts, { text, selections: [], caret: 0, view: { provider: 'bigquery' }, settings })
      .map(item => item.label)).toEqual(['Implicit write · INT64 → FLOAT64'])
    expect(queryHintGraphSchema(text).safeParse(graph({ ...integer, column: true }, true)).success).toBe(false)
    const lossOnly = { ...settings, 'textEditor.queryHints.implicitConversion.widening': false }
    expect(projectionLabels(facts, { text, selections: [], caret: 0, view: { provider: 'bigquery' }, settings: lossOnly })
      .map(item => item.label)).toEqual(['Implicit write · INT64 → FLOAT64'])
  })

  it('checks fit and overflow claims against the exact literal, its unit and destination range', () => {
    const accepts = (literal: string, change: Partial<QueryHintConversion>, google = false) =>
      queryHintGraphSchema(sql.replace(operand, literal)).safeParse(graph(change, google, literal)).success
    const small = { integerFits: true as const, ...types({ base: 'int' }, { base: 'tinyint' }) }
    expect(accepts('255', small)).toBe(true)
    for (const literal of ['-1', '256', '2.5', '2 + 3']) expect(accepts(literal, small)).toBe(false)
    const amount = { ...small, to: decimal(4, 2) }
    expect(accepts('99', amount)).toBe(true)
    expect(accepts('100', amount)).toBe(false)
    const money = { ...small, to: { base: 'smallmoney' } }
    for (const value of ['214748', '-214748']) expect(accepts(value, money)).toBe(true)
    for (const value of ['214749', '-214749']) expect(accepts(value, money)).toBe(false)
    const float = { ...small, ...types({ base: 'INT64' }, { base: 'FLOAT64' }) }
    expect(accepts('9007199254740992', float, true)).toBe(true)
    expect(accepts('9007199254740993', float, true)).toBe(false)
    expect(accepts('18014398509481984', float, true)).toBe(true)
    expect(accepts('9223372036854775807', float, true)).toBe(false)
    expect(accepts('-9223372036854775808', float, true)).toBe(true)
    const limit = { literalLength: 3, ...types({ base: 'STRING' }, sized('STRING', 3, 'characters')) }
    expect(accepts("'😃ab'", limit, true)).toBe(true)
    for (const literal of ["'😃abc'", "'ab'", "'ab\\n'", "b'abc'", 'other']) expect(accepts(literal, limit, true)).toBe(false)
    const cast = { context: 'expression' as const, explicit: true, certainLoss: true as const,
      ...types(sized('nvarchar', 4, 'utf16'), sized('nvarchar', 3, 'utf16')) }
    expect(accepts("N'a''bc'", cast)).toBe(true)
    expect(accepts("N'😃ab'", cast)).toBe(true)
    expect(accepts("N'abc '", cast)).toBe(false)
    expect(accepts("N'abc'", cast)).toBe(false)
  })

  it('treats a write from a combined set as a type-level risk, independent of its first literal', () => {
    const text = sql.replace(operand, '1 UNION ALL SELECT 999')
    const sample = graph(types({ base: 'int' }, { base: 'tinyint' }), false, '1')
    const first = sample.items.map(i => i.id === 0 ? { ...i, span: range(0, text.length) } : i)
    const combined = {
      ...sample, items: [...first,
        { kind: 'scope', id: 5, parent: 0, span: range(text.lastIndexOf('SELECT'), text.length), setOperator: 'union' },
        { kind: 'output', id: 6, scope: 5, ordinal: 1, form: 'literal', span: range(text.lastIndexOf('999'), text.length) }
      ], edges: [...sample.edges, { kind: 'branch', from: 6, to: 3, evidence: 'syntax' }]
    }
    const schema = queryHintGraphSchema(text)
    const facts = schema.parse(combined)
    const settings = { ...activeHintSettings.defaults, 'textEditor.queryHints.defaultMode': 'off' as const,
      'textEditor.queryHints.narrowing.mode': 'always' as const }
    const shown = projectionLabels(facts, { text, selections: [], caret: 0, view: { provider: 'sqlserver' }, settings })
    expect(shown).toMatchObject([{ id: 'narrowing', evidence: expect.stringContaining('Combined set result') }])
    for (const patch of [{ integerFits: true }, { column: true }]) {
      const items = combined.items.map(i => 'conversion' in i ? { ...i, conversion: { ...i.conversion, ...patch } } : i)
      expect(schema.safeParse({ ...combined, items }).success).toBe(false)
    }
  })

  it('keeps an explicit cast out of implicit conversion and supports certainty-only or possible-only display', () => {
    const cast = { context: 'expression' as const, explicit: true, certainLoss: true as const }
    const show = { 'textEditor.queryHints.narrowing.explicitCasts': true, 'textEditor.queryHints.narrowing.potential': false }
    expect(labels(cast)).toEqual([])
    expect(labels(cast, show).map(entry => entry.label)).toEqual(['Too long · varchar(6) → varchar(3) · bytes'])
    expect(labels(cast, { ...show, 'textEditor.queryHints.narrowing.certain': false })).toEqual([])
    expect(labels({}, { ...show, ...narrow })).toEqual([])
    for (const extra of [{ explicit: false }, { column: true }, { literalLength: 6 }, { to: sized('varchar', 9) }])
      expect(schema.safeParse(graph({ ...cast, ...extra })).success).toBe(false)
  })

  it('keeps GoogleSQL constraint checks separate from coercion and never assumes a literal fits', () => {
    const limit = types({ base: 'STRING' }, sized('STRING', 3, 'characters'))
    expect(labels(limit, {}, true)[0].evidence).toContain('can be rejected')
    expect(labels(limit, implicit, true)).toEqual([])
    expect(labels({ ...limit, literalLength: 3 }, {}, true, "'😃ab'")).toEqual([])
    const known = { ...limit, certainLoss: true as const, literalLength: 6 }
    expect(labels(known, {}, true)[0]).toMatchObject({ label: 'Too long · STRING → STRING(3) · characters' })
    expect(labels({ ...known, ...types({ base: 'BYTES' }, sized('BYTES', 3)) }, {}, true, "b'abcdef'")[0].label).toContain('bytes')
    for (const extra of [{ literalLength: 7 }, { literalLength: 3 }, { literalLength: undefined }, { certainLoss: undefined },
      { to: sized('STRING', 3) }, { context: 'join' as const }])
      expect(schema.safeParse(graph({ ...known, ...extra }, true)).success).toBe(false)
  })
})
