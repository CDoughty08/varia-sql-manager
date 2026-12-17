import { describe, expect, it } from 'vitest'
import { estimateLabels, estimateOverlay, estimateStatement, type EstimatePresentation } from '../src/renderer/src/editor/query-hint-estimates'
import { activeScope, projectionLabels } from '../src/renderer/src/editor/query-hint-projections'
import type { BigQueryEstimateEvidence } from '../src/renderer/src/services/bigquery-estimate-evidence'
import type { QueryHintsResult } from '../src/shared/query-hints/ipc'
import { defaultSettings, type SettingsValues } from '../src/shared/settings/catalog'

const sql = '/* note */ SELECT a FROM T; -- end'
const span = { start: sql.indexOf('SELECT'), end: sql.indexOf(';') }
const full = { start: 0, end: sql.length }
const facts: QueryHintsResult = {
  provider: 'bigquery', version: 1, isIncomplete: false, edges: [], reasons: [],
  items: [
    { kind: 'scope', id: 0, span, returnsRows: true },
    { kind: 'output', scope: 0, ordinal: 1, id: 1, form: 'column', name: { value: 'a', evidence: 'syntax' },
      span: { start: 18, end: 19 } }
  ]
}
const estimate: BigQueryEstimateEvidence = { id: 1, contextEpoch: 'e'.repeat(32), kind: 'document', span: full, bytesProcessed: 5 * 2 ** 30 }
function render(prefs: Partial<SettingsValues> = {}, change: Partial<BigQueryEstimateEvidence> = {}, context: Partial<EstimatePresentation> = {}) {
  let details: readonly string[] | undefined
  const items = estimateLabels({ ...estimate, ...change }, {
    anchor: { lineNumber: 1, column: 12 }, current: true, span, view: { provider: 'bigquery' }, selections: [], thresholdGiB: 4,
    settings: {
      ...defaultSettings, 'textEditor.googleSql.dryRunDiagnostics': true, 'textEditor.queryHints.defaultMode': 'always',
      ...prefs
    }, inspect: rows => { details = rows; return 0 }, ...context
  })
  return { items, labels: items.map(item => item.label), details }
}

describe('BigQuery estimate labels', () => {
  it('filters bytes and price separately, even in accessible details', () => {
    expect(render().labels).toEqual(['Estimated 5.00 GiB scanned', 'Estimated $0.03 on demand', 'View estimate'])
    const price = render({ 'textEditor.queryHints.scanBytes.mode': 'off', 'textEditor.queryHints.estimateDetails.mode': 'off' })
    expect(price.labels).toEqual(['Estimated $0.03 on demand'])
    expect(JSON.stringify(price)).not.toMatch(/5\.00|GiB|5368709120/)
    const bytes = render({ 'queryExecution.bigQuery.showCost': 'bytes', 'textEditor.queryHints.scanBytes.unit': 'mib' })
    expect(bytes.labels).toEqual(['Estimated 5,120 MiB scanned', 'View estimate'])
    expect(JSON.stringify(bytes)).not.toMatch(/\$|pricing/)
    const details = render({ 'textEditor.queryHints.scanBytes.mode': 'off', 'textEditor.queryHints.scanCost.mode': 'off' })
    expect(details.labels).toEqual(['View estimate'])
    expect(details.details).toHaveLength(2)
    expect(JSON.stringify(details)).not.toMatch(/\$|GiB|5368709120|pricing/)
    expect(render({ 'textEditor.queryHints.appearance.icons': false }).items.at(-1)?.icon).toBeUndefined()
  })

  it('allows brief scan volume and pricing independently, including in the estimate inspector', () => {
    const bytes = render({ 'textEditor.queryHints.scanBytes.detail': 'brief' })
    expect(bytes.labels).toEqual(['Estimated 5.00 GiB', 'Estimated $0.03 on demand', 'View estimate'])
    expect(bytes.details?.slice(2, 4)).toEqual(bytes.labels.slice(0, 2))
    const price = render({ 'textEditor.queryHints.scanCost.detail': 'brief' })
    expect(price.labels).toEqual(['Estimated 5.00 GiB scanned', 'Estimated $0.03', 'View estimate'])
    expect(price.details?.slice(2, 4)).toEqual(price.labels.slice(0, 2))
  })

  it('requires reported values and the correct scope', () => {
    for (const change of [{ bytesProcessed: undefined }, { faked: true as const }]) {
      const result = render({}, change)
      expect(result.labels).toEqual(['View estimate'])
      expect(JSON.stringify(result)).not.toMatch(/\$|GiB|5368709120/)
    }
    expect(render({}, { incomplete: 'script' }).items).toEqual([])
    expect(render({ 'textEditor.googleSql.dryRunDiagnostics': false }).items).toEqual([])
    expect(render({ 'textEditor.queryHints.enabled': false }).items).toEqual([])
    expect(render({}, {}, { view: { provider: 'sqlserver' } }).items).toEqual([])
    expect(render({}, {}, { view: { provider: 'bigquery', muted: true } }).items).toEqual([])
    expect(render({ 'textEditor.queryHints.defaultMode': 'statement' }, {}, { current: false }).items).toEqual([])
    expect(render({ 'textEditor.queryHints.scanBytes.scope': 'selection' }).labels).toEqual(['Estimated $0.03 on demand', 'View estimate'])
    expect(render({ 'textEditor.queryHints.scanBytes.scope': 'selection' }, {}, { selections: [span] }).items).toHaveLength(3)
  })

  it('distinguishes an absent byte count from a reported zero in labels and details', () => {
    const absent = render({}, { bytesProcessed: undefined, incomplete: 'zeroBytes' })
    expect(absent.labels).toEqual(['View estimate'])
    expect(absent.details).toEqual(['Document dry run', 'No scan estimate was reported.'])
    expect(absent.items[0].evidence).toContain('No scan estimate was reported.')
    const zero = render({}, { bytesProcessed: 0, incomplete: 'zeroBytes' })
    expect(zero.details?.[1]).toContain('A zero estimate')
    expect(zero.items.at(-1)?.evidence).toContain('A zero estimate')
  })

  it('does not downplay bounds and applies threshold and completeness per row', () => {
    const partial = render({ 'textEditor.queryHints.scanCost.incomplete': false }, { incomplete: 'lowerBound' })
    expect(partial.labels).toEqual(['Lower bound ≈ 5.00 GiB scanned', 'View estimate'])
    expect(render({}, { bytesProcessed: 2 ** 30 - 1, incomplete: 'lowerBound' }).labels[0]).toBe('Lower bound ≈ 1.00 GiB scanned')
    expect(render({}, { bytesProcessed: 3 * 2 ** 30, incomplete: 'lowerBound' }).labels[1]).toBe('Lower bound ≈ $0.02 on demand')
    expect(JSON.stringify(partial)).not.toContain('$')
    expect(render({ 'textEditor.queryHints.scanCost.thresholdOnly': true, 'textEditor.queryHints.estimateDetails.thresholdOnly': true },
      {}, { thresholdGiB: 5 }).labels).toEqual(['Estimated 5.00 GiB scanned'])
    expect(render({ 'textEditor.queryHints.scanBytes.unit': 'tib' }, { bytesProcessed: 1 }).labels[0]).toBe('Estimated < 0.01 TiB scanned')
    const small = render({ 'textEditor.queryHints.scanBytes.unit': 'tib' }, { bytesProcessed: 1, incomplete: 'lowerBound' })
    expect(small.labels).toEqual(['Lower bound · < 0.01 TiB scanned', 'Lower bound · < $0.01 on demand', 'View estimate'])
    expect(small.details?.join(' ')).not.toContain('At least <')
  })

  it('uses only the verified statement slice, including when two SELECTs share a caret boundary', () => {
    const text = 'SELECT a;SELECT a'
    const first = { start: 0, end: 9 }, second = { start: 9, end: text.length }
    const pair: QueryHintsResult = { ...facts, items: [
      { kind: 'scope', id: 0, span: first, returnsRows: true },
      { kind: 'output', id: 1, form: 'column', scope: 0, ordinal: 1, span: { start: 7, end: 8 } },
      { kind: 'scope', id: 2, span: second, returnsRows: true },
      { kind: 'output', id: 3, form: 'column', scope: 2, ordinal: 1, span: { start: 16, end: 17 } }
    ] }
    const scopes = pair.items.filter(item => item.kind === 'scope')
    expect(activeScope(scopes, second.start)).toBe(2)
    expect(activeScope(scopes.slice(0, 1), first.end)).toBe(0)
    expect(activeScope(scopes, second.end)).toBe(2)
    const preview = { ...estimate, kind: 'statement' as const, span: second, schema: [{ name: 'a', type: 'INT64', mode: 'REQUIRED' as const }] }
    expect(estimateStatement(pair, second, text)?.id).toBe(2)
    expect([...estimateOverlay(pair, 2, preview)!.keys()]).toEqual([3])
    expect(estimateOverlay(pair, 0, preview)).toBeUndefined()
    expect(estimateOverlay(pair, 2, { ...preview, span: { start: 0, end: text.length } })).toBeUndefined()
  })

  it('matches the verified closing delimiter in both directions for labels and schemas', () => {
    const end = span.end + 1
    const terminated = { ...facts, items: facts.items.map(item => item.kind === 'scope' ? { ...item, span: { ...span, end } } : item) }
    const selected = { ...estimate, kind: 'execution' as const, span, schema: [{ name: 'a', type: 'INT64', mode: 'REQUIRED' as const }] }
    const matched = { ...selected, span: { ...span, terminatorEnd: end } }
    expect(estimateStatement(terminated, selected.span, sql)).toBeUndefined()
    expect(estimateOverlay(terminated, 0, selected)).toBeUndefined()
    expect(estimateStatement(terminated, matched.span, sql)?.id).toBe(0)
    expect(estimateOverlay(terminated, 0, matched)?.get(1)?.nullable?.value).toBe(false)
    const inclusive = { ...selected, span: { ...span, end } }
    expect(estimateStatement(facts, inclusive.span, sql)?.id).toBe(0)
    expect(estimateOverlay(facts, 0, inclusive)?.get(1)?.type?.value.base).toBe('INT64')
  })

  it('rejects siblings, unrelated trivia, incompletely covered inputs and a non-SELECT root', () => {
    expect(estimateStatement(facts, full, sql)?.id).toBe(0)
    expect(estimateStatement(facts, { ...full, start: 13 }, sql)).toBeUndefined()
    expect(estimateStatement(facts, full, sql.replace('/* note */', 'DELETE t; '))).toBeUndefined()
    expect(estimateStatement(facts, full, sql.replace('-- end', 'DROP t'))).toBeUndefined()
    expect(estimateStatement({ ...facts, items: [{ kind: 'scope', span, id: 0 }] }, full, sql)).toBeUndefined()
    expect(estimateStatement({ ...facts, items: [...facts.items, { kind: 'scope', span: { start: 27, end: 30 }, id: 2 }] }, full, sql)).toBeUndefined()
  })

  it('requires a complete shape and keeps repeated fields and nullability distinct', () => {
    const column = { name: 'a', type: 'STRUCT', mode: 'REPEATED', fields: [{ name: 'b', type: 'BOOL', mode: 'NULLABLE' }] } as const
    const reports = { ...estimate, schema: [column] }
    expect(estimateOverlay(facts, 0, reports)?.get(1)).toMatchObject({ type: { value: { base: 'ARRAY<STRUCT<BOOL>>' }, evidence: 'estimated' } })
    expect(estimateOverlay(facts, 0, reports)?.get(1)?.nullable).toBeUndefined()
    for (const schema of [[], [column, column], [{ ...column, name: 'other' }]]) {
      expect(estimateOverlay(facts, 0, { ...estimate, schema })).toBeUndefined()
    }
    expect(estimateOverlay({ ...facts, items: [...facts.items, { id: 2, kind: 'star', scope: 0, span }] }, 0, reports)).toBeUndefined()
  })

  it('compares nested record types independently of display depth and falls back to a complete outer kind', () => {
    const column = { name: 'a', type: 'STRUCT', mode: 'REPEATED', fields: [{ name: 'b', type: 'BOOL', mode: 'NULLABLE' }] } as const
    const local = (base: string): QueryHintsResult => ({ ...facts, items: facts.items.map(item => item.kind === 'output'
      ? { ...item, type: { value: { base }, evidence: 'index' } } : item) })
    const overlay = (base: string) => estimateOverlay(local(base), 0, { ...estimate, schema: [column] })
    for (const base of ['ARRAY<STRUCT<BOOL>>', 'ARRAY<STRUCT>']) {
      const output = projectionLabels(local(base), {
        text: sql, caret: span.start, selections: [], view: { provider: 'bigquery' }, overlay: overlay(base),
        settings: { ...defaultSettings, 'textEditor.queryHints.outputType.mode': 'always', 'textEditor.queryHints.outputType.depth': 0 }
      })
      expect(output.find(item => item.id === 'outputType')).toMatchObject({ label: 'ARRAY', evidence: 'BigQuery estimate' })
    }
    expect(overlay('ARRAY<STRUCT<STRING>>')?.get(1)?.typeConflict).toBe(true)
    const wide = { ...column, fields: Array.from({ length: 48 }, (_, i) => ({ ...column.fields[0], name: 'c' + i })) }
    expect(estimateOverlay(facts, 0, { ...estimate, schema: [wide] })?.get(1)?.type?.value.base).toBe('ARRAY<STRUCT>')
  })
})
