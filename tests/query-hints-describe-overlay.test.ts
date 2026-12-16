import { describe, expect, it } from 'vitest'
import type { QueryHintsResult } from '../src/shared/query-hints/ipc'
import type { DescribedSchema } from '../src/shared/query-hints/describe'
import { defaultSettings } from '../src/shared/settings/catalog'
import { mergeOutputSchema } from '../src/renderer/src/editor/query-hint-output-schema'
import { projectionLabels } from '../src/renderer/src/editor/query-hint-projections'

const text = 'SELECT 1 + 2 AS n, 7'
const statement = { start: 0, end: text.length }
const first = { start: 7, end: 12 }, second = { start: 19, end: 20 }
const facts: QueryHintsResult = {
  version: 4, provider: 'sqlserver', isIncomplete: true, reasons: ['unsupported'], edges: [],
  items: [
    { kind: 'scope', id: 0, span: statement, returnsRows: true },
    { kind: 'expression', id: 1, scope: 0, span: { start: 7, end: 8 } },
    { kind: 'output', form: 'expression', id: 2, scope: 0, ordinal: 1, span: first, name: { value: 'n', evidence: 'syntax' }, aliasEnd: 17 },
    { kind: 'output', form: 'literal', id: 3, scope: 0, ordinal: 2, span: second, type: { value: { base: 'int' }, evidence: 'inferred' },
      nullable: { value: false, evidence: 'inferred' } }
  ]
}
const schema: DescribedSchema = {
  status: 'available', statement, version: 4,
  columns: [
    { ordinal: 1, span: first, name: 'n', type: { base: 'decimal', precision: 10, scale: 2 } },
    { ordinal: 2, span: second, type: { base: 'tinyint' }, nullable: true }
  ]
}
const reported = { ...schema, provider: 'sqlserver', evidence: 'described' } as const

describe('verified output schema', () => {
  it('only refines returned outputs, honors type facets and flags conflicting local evidence', () => {
    const before = structuredClone(facts)
    const overlay = mergeOutputSchema(facts, reported)
    expect([...overlay!.keys()]).toEqual([2, 3])
    const labels = projectionLabels(facts, {
      text, caret: 0, selections: [], view: { provider: 'sqlserver' }, overlay,
      settings: { ...defaultSettings, 'textEditor.queryHints.defaultMode': 'always', 'textEditor.queryHints.outputType.casing': 'upper',
        'textEditor.queryHints.nullability.style': 'words' }
    })
    expect(labels.map(item => item.label)).toEqual(['DECIMAL(10,2)', 'TINYINT', 'may be null'])
    expect(labels[0]).toMatchObject({ anchor: 17, evidence: 'SQL Server result description' })
    expect(labels[1].evidence).toContain('conflicting local type')
    expect(labels[2].evidence).toContain('conflicting local nullability')
    expect(facts).toEqual(before)
  })

  it('respects expression filters and hides disabled local inference when presenting verified columns', () => {
    const labels = projectionLabels(facts, {
      text, caret: 0, selections: [], view: { provider: 'sqlserver' }, overlay: mergeOutputSchema(facts, reported),
      settings: { ...defaultSettings, 'textEditor.queryHints.defaultMode': 'always',
        'textEditor.queryHints.localInference': false, 'textEditor.queryHints.outputType.computed': false,
        'textEditor.queryHints.nullability.style': 'words' }
    })
    expect(labels.map(item => item.label)).toEqual(['tinyint', 'may be null'])
    expect(labels.every(item => !item.evidence.includes('conflicting local'))).toBe(true)
  })

  it('rejects entire mismatches, uncertain width, multiple results and intermediate scopes', () => {
    const [a, b] = schema.columns
    for (const patch of [
      { version: 3 }, { statement: { start: 1, end: statement.end } }, { columns: [a] }, { columns: [b, a] },
      { columns: [{ ...a, name: 'other' }, b] }, { columns: [a, { ...b, ordinal: 3 }] },
      { columns: [a, { ...b, span: { start: 18, end: 20 } }] }
    ]) expect(mergeOutputSchema(facts, { ...reported, ...patch })).toBeUndefined()
    expect(mergeOutputSchema(facts, { ...reported, provider: 'bigquery' })).toBeUndefined()
    expect(mergeOutputSchema(facts, { ...reported, evidence: 'estimated' })).toBeUndefined()
    const items = [...facts.items]
    expect(mergeOutputSchema({ ...facts, items: [...items, { kind: 'star', id: 4, scope: 0, span: second }] }, reported)).toBeUndefined()
    expect(mergeOutputSchema({ ...facts, items: [...items, items[0]] }, reported)).toBeUndefined()
    expect(mergeOutputSchema({ ...facts, items: items.slice(1) }, reported)).toBeUndefined()
    expect(mergeOutputSchema({ ...facts, items: items.map(i => i.kind === 'output' ? { ...i, ordinal: undefined } : i) }, reported)).toBeUndefined()
  })
})
