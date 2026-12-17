import { describe, expect, it, vi } from 'vitest'
import { BigQueryParameterService } from '../src/renderer/src/bigquery/BigQueryParameterService'
import { extractGoogleSqlParameters } from '../src/shared/googlesql/parameters'
import { mappedParameters } from '../src/renderer/src/bigquery/parameter-proof'
import { parameterOverlay } from '../src/renderer/src/editor/query-hint-parameters'
import type { LineMapSegment } from '../src/shared/statement-scope'
import type { QueryHintsResult } from '../src/shared/query-hints/ipc'

function parameterTab(initial: string) {
  const id = 'bq', extract = vi.fn(extractGoogleSqlParameters)
  let sql = initial, changed = () => {}
  const model = {
    getValue: () => sql, getValueLength: () => sql.length, isDisposed: () => false,
    onDidChangeContent: (listener: () => void) => { changed = listener; return { dispose() {} } }
  }
  const tab = { id, kind: 'sql', provider: 'bigquery' }
  const owner = new BigQueryParameterService({
    get: () => tab as never, getSnapshot: () => ({ documents: [tab] }) as never,
    getModel: () => model as never, subscribe: () => () => {}
  }, { extract })
  extract.mockClear()
  return { id, owner, extract, edit: (text: string) => { sql = text; changed() } }
}

describe('mapping effective parameter slots without retaining bindings', () => {
  it('caps occurrences before retaining a proof and preserves ordinary execution of repeated names', () => {
    const limit = 'SELECT ' + Array(256).fill('@p').join(', ')
    const { owner, id, edit } = parameterTab(limit)
    try {
      owner.updateBinding(id, 'named:p', { value: 'bound' })
      expect(owner.describeHintParameters(id, limit, []).proof?.slots).toHaveLength(256)
      const above = limit + ', @P'
      edit(above)
      expect(owner.describeHintParameters(id, above, [{ start: 0, end: above.length }])).toEqual({ verified: new Set() })
      expect(owner.buildForSql(id, above, undefined, true).ok).toBe(false)
      const ordinary = owner.buildForSql(id, above)
      expect(ordinary).toMatchObject({ ok: true, parameters: [{ name: 'p', value: 'bound' }] })
      const observed = owner.buildForSql(id, above, undefined, 'observe')
      expect(observed).toEqual({ ...ordinary, bindingRevision: owner.parameterRevision(id) })
      expect(observed).not.toHaveProperty('proof')
    } finally { owner.dispose() }
  })

  it('updates the revision before subscribers can read changed bindings or cleared values', () => {
    const { owner, id } = parameterTab('SELECT ?')
    try {
      const original = owner.parameterRevision(id)!
      const seen: number[] = []
      const stop = owner.subscribe(() => seen.push(owner.parameterRevision(id)!))
      owner.updateBinding(id, 'pos:0', { value: 'bound' })
      owner.clearTab(id)
      stop()
      expect(seen).toHaveLength(2)
      expect(seen[0]).toBeGreaterThan(original)
      expect(seen[1]).toBeGreaterThan(seen[0])
      expect(seen[1]).toBe(owner.parameterRevision(id))
    } finally { owner.dispose() }
  })

  it('rejects conflicting or missing coordinates for repeated selections while still allowing ordinary Execute', () => {
    const text = 'SELECT ?;', source = text + ' ' + text + '\n' + text
    const { owner, id } = parameterTab(source)
    try {
      owner.updateBinding(id, 'pos:0', { value: 'bound' })
      const lineMap = [{ effectiveStartLine: 1, sourceStartLine: 1, sourceStartColumn: 1, lineCount: 1 }]
      expect(owner.describeParameters(id, text, { lineMap })).toMatchObject({ slots: [{ ordinal: 0 }] })
      expect(owner.describeParameters(id, text, { startLine: 2, lineMap })).toBeUndefined()
      expect(owner.describeParameters(id, text, { startColumn: text.length + 2, lineMap })).toBeUndefined()
      expect(owner.describeParameters(id, text)).toBeUndefined()
      expect(owner.buildForSql(id, text, undefined, 'observe')).toEqual({
        ...owner.buildForSql(id, text), bindingRevision: owner.parameterRevision(id)
      })
    } finally { owner.dispose() }
  })

  it('withholds Run for attached @ tokens the ordinary extractor skips as possible decorators', () => {
    const first = 'SELECT@p;', second = "SELECT '@p' /* @p */;", text = first + ' ' + second
    const { owner, id } = parameterTab(text)
    try {
      const next = first.length + 1
      expect(owner.describeHintParameters(id, text, [{ start: 0, end: first.length }, { start: next, end: text.length }]))
        .toEqual({ verified: new Set([next]) })
      expect(owner.buildForSql(id, first, { startLine: 1 }, true).ok).toBe(false)
      expect(owner.buildForSql(id, first)).toEqual({ ok: true, signature: '' })
      expect(owner.buildForSql(id, 'SELECT * FROM events@snapshot')).toEqual({ ok: true, signature: '' })
    } finally { owner.dispose() }
  })

  it('checks even parameter-free Run anchors consistently with strict execution in mixed scripts', () => {
    const first = 'SELECT 1;', span = { start: 0, end: first.length }
    const valid = first + ' SELECT @p;', mixed = valid + ' SELECT ?;'
    const { owner, id, edit } = parameterTab(valid)
    try {
      for (const text of [valid, mixed]) {
        edit(text)
        const strict = owner.buildForSql(id, first, { startLine: 1, startColumn: 1 }, true)
        expect(strict.ok).toBe(text === valid)
        expect(owner.describeHintParameters(id, text, [span]).verified.has(0)).toBe(strict.ok)
      }
    } finally { owner.dispose() }
  })

  it('validates repeated JSON once per scan and counts its size separately for each statement', () => {
    const text = 'SELECT @p;\n'.repeat(97) + 'SELECT @unset;\nSELECT @large;\nSELECT @large, @P;'
    const statements = Array.from(text.matchAll(/SELECT [^;]+;/g), match => ({ start: match.index!, end: match.index! + match[0].length }))
    const { owner, id } = parameterTab(text)
    const value = JSON.stringify(Array(4096).fill(42))
    const parse = vi.spyOn(JSON, 'parse')
    try {
      owner.updateBinding(id, 'named:p', { type: 'JSON', value })
      owner.updateBinding(id, 'named:large', { isArray: true, arrayValues: Array(4).fill('x'.repeat(65_536)) })
      parse.mockClear()
      const result = owner.describeHintParameters(id, text, statements)
      expect(parse.mock.calls.filter(([sql]) => sql === value)).toHaveLength(1)
      expect(result.verified).toEqual(new Set(statements.filter((_, i) => i < 97 || i === 98).map(s => s.start)))
      owner.updateBinding(id, 'named:p', { value: '{invalid' })
      parse.mockClear()
      const invalid = owner.describeHintParameters(id, text, statements)
      expect(parse.mock.calls.filter(([sql]) => sql === '{invalid')).toHaveLength(1)
      expect(invalid.verified).toEqual(new Set([statements[98].start]))
    } finally {
      parse.mockRestore()
      owner.dispose()
    }
  })

  it.each(['named', 'positional'])('checks 100 %s anchors against one extraction of a pending edit', mode => {
    const { owner, id, edit, extract } = parameterTab('SELECT 1')
    try {
      const sql = Array.from({ length: 100 }, (_, i) => mode === 'named' ? 'SELECT @p' + i + ';' : 'SELECT ?;')
      const text = sql.join('\n').padStart(250_000, '\n')
      const statements = Array.from(text.matchAll(/SELECT [^;]+;/g), match => ({ start: match.index!, end: match.index! + match[0].length }))
      edit(text)
      owner.updateBinding(id, mode === 'named' ? 'named:p99' : 'pos:99', { value: 'bound' })
      const result = owner.describeHintParameters(id, text, statements)
      expect(result).toEqual({ verified: new Set([statements[99].start]) })
      expect(extract.mock.calls.filter(([sql]) => sql === text)).toHaveLength(1)
      expect(extract.mock.calls.reduce((n, [sql]) => n + sql.length, 0)).toBeLessThanOrEqual(text.length * 2)
    } finally { owner.dispose() }
  })

  const source = 'DECLARE p INT64 DEFAULT ?;\r\nSELECT ?; SELECT ? + p;'
  const sql = 'DECLARE p INT64 DEFAULT ?;\nSELECT ? + p;'
  const first = { effectiveStartLine: 1, sourceStartLine: 1, lineCount: 1 }
  const last = { effectiveStartLine: 2, sourceStartLine: 2, sourceStartColumn: 11, lineCount: 1 }
  const check = (lineMap: LineMapSegment[] = [first, last], text = sql, original = source) =>
    mappedParameters(original, text, extractGoogleSqlParameters(original), extractGoogleSqlParameters(text), { lineMap })

  it('binds a noncontiguous preamble and a mid-line statement in their original order', () => {
    expect(check()).toEqual(new Map([[0, 0], [1, 2]]))
    expect(check([first, last], sql, source.replace('SELECT ?;', '/*?*/ ?  '))).toEqual(new Map([[0, 0], [1, 2]]))
  })

  it('does not guess at missing, repeated, reversed or invalid offsets', () => {
    expect(check([first])).toBeUndefined()
    expect(check([{ ...first, lineCount: 2 }], 'SELECT ?,\n?;', 'SELECT ?, ?,\r\n?;')).toBeUndefined()
    expect(check([{ ...first, lineCount: 2 }], 'SELECT ?,\n?;', 'SELECT ?,\r\n?;')).toEqual(new Map([[0, 0], [1, 1]]))
    expect(check([first, { ...last, sourceStartColumn: 10 }])).toBeUndefined()
    expect(check([first, { ...last, sourceStartColumn: 999 }])).toBeUndefined()
    expect(check([first, { ...last, effectiveStartLine: 1 }])).toBeUndefined()
    expect(check([first, { ...last, sourceStartColumn: 1, sourceStartLine: 1 }], 'SELECT ?;\nSELECT ?;', 'SELECT ?;')).toBeUndefined()
    expect(check([{ ...first, sourceStartLine: 2 }, { ...last, sourceStartLine: 1, sourceStartColumn: 1 }],
      'SELECT ?;\nSELECT ?;', 'SELECT ?;\nSELECT ?;')).toBeUndefined()
  })

  it('will not promote a quoted question mark, missing named occurrence or mixed document', () => {
    expect(check([{ ...last, effectiveStartLine: 1, sourceStartLine: 1, sourceStartColumn: 9 }], '?', "SELECT '?'")).toBeUndefined()
    expect(check([first], 'SELECT @name', 'SELECT @name; SELECT ?')).toBeUndefined()
    expect(check([first], 'SELECT @name', 'SELECT @named')).toBeUndefined()
  })

  it('labels only complete parameter expressions without disclosing values or claiming nullability', () => {
    const output = { id: 1, kind: 'output', span: { start: 7, end: 11 } }
    const facts = { provider: 'bigquery', items: [output, { ...output, id: 2, span: { start: 7, end: 14 } }] } as QueryHintsResult
    const proof = { revision: 3, slots: [{ start: 7, end: 11, ordinal: 0, type: 'INT64', array: true }] } as const
    expect(parameterOverlay(facts, proof)).toEqual(new Map([[1, { typeConflict: false, nullabilityConflict: false,
      type: { value: { base: 'ARRAY<INT64>' }, evidence: 'parameter' } }]]))
    expect(parameterOverlay(facts)).toBeUndefined()
    expect(parameterOverlay({ ...facts, provider: 'sqlserver' }, proof)).toBeUndefined()
  })
})
