import { describe, expect, it } from 'vitest'
import { validateRequest, validateResult } from '../src/main/validation'
import { buildCtePreview, verifiedCteRead } from '../src/shared/query-hints/cte-preview'
import type { QueryCteAnchor, QueryHintsRequest, QueryHintsResult } from '../src/shared/query-hints/ipc'
import type { ClassifySafetyResult } from '../src/shared/safety/guardrails'

const hints = 'language.queryHints'
const safety = 'language.classifySafety'
const connectionId = crypto.randomUUID()

describe.each(['sqlserver', 'bigquery'] as const)('CTE preview for %s', provider => {
  const bq = provider === 'bigquery'
  const alias = bq ? '`chosen`' : '[chosen]'
  const first = "base_cte AS (\r\n SELECT '🍐' AS fruit\r\n)"
  const second = alias + ' AS (SELECT fruit FROM base_cte)'
  const text = 'WITH ' + first + ', ' + second + ' SELECT * FROM ' + alias
  const statement = { start: 0, end: text.length }
  function anchor(name: string, spelling: string, source: string): QueryCteAnchor {
    const start = text.indexOf(source)
    const span = { start, end: start + source.length }
    return { name, statement, span, identifier: { start, end: start + spelling.length }, definitions: [span], verifiedDependencies: true }
  }
  const base = anchor('base_cte', 'base_cte', first)
  const chosen = anchor('chosen', alias, second)
  chosen.definitions.unshift(base.span)
  const source: QueryHintsRequest = {
    requestId: crypto.randomUUID(), documentId: crypto.randomUUID(), version: 1, text, families: ['ctePreview'],
    context: bq ? { providerId: 'bigquery', connectionId, project: 'sample-proj' } : { providerId: 'sqlserver', connectionId, database: 'sales' }
  }
  const graph: QueryHintsResult = {
    version: 1, provider, isIncomplete: false, reasons: [], items: [], edges: [], attachSequence: 0, ctePreviews: [base, chosen]
  }
  const sql = 'WITH\n' + first + ',\n' + second + '\n' +
    (bq ? 'SELECT * FROM `chosen` LIMIT 25;' : 'SELECT TOP (25) * FROM [chosen];')
  const request = { sql, dialect: provider, connectionId, ctePreviewRows: 25, startLine: 1 }
  const statementProof = {
    category: 'readOnly' as const, kind: bq ? 'WITH ... SELECT' : 'SELECT',
    startLine: 1, startColumn: 1, endLine: 6, endColumn: 40, batchNumber: 1, tempOnly: false, readOnlyAllowed: true, summary: 'Read'
  }
  const proof: ClassifySafetyResult = {
    dialect: provider, readOnlySafe: true, hasSyntaxErrors: false, statements: [statementProof], verifiedCteRead: true
  }

  it('builds only from the matching ordered definition slices and bounded row settings', () => {
    expect(validateResult(hints, graph, source)).toEqual(graph)
    expect(buildCtePreview(provider, text, chosen, 25)).toEqual({ provider, rows: 25, anchor: chosen, sql, verifiedDependencies: true })
    for (const rows of [1, 1000]) expect(buildCtePreview(provider, text, chosen, rows)?.rows).toBe(rows)
    for (const rows of [0, 1.5, 1001, Infinity, NaN]) expect(buildCtePreview(provider, text, chosen, rows)).toBeUndefined()
    for (const candidate of [text.slice(0, -2), text.replace(alias, '[broken]'), text.replace('cte)', 'cte,')])
      expect(buildCtePreview(provider, candidate, chosen, 25)).toBeUndefined()
    expect(buildCtePreview(provider, text, { ...chosen, verifiedDependencies: false }, 25)?.verifiedDependencies).toBe(false)
  })

  it('rejects mismatched, clipped, overlapping or untrusted dependency evidence', () => {
    for (const patch of [
      { extra: true }, { name: 'missing' }, { name: 'name]; DELETE FROM x;--' }, { name: 'a'.repeat(129) },
      { verifiedDependencies: undefined }, { statement: { start: 0, end: text.length + 1 } },
      { statement: { start: text.indexOf('🍐') + 1, end: text.length } },
      { identifier: { ...chosen.identifier, start: chosen.identifier.start + 1 } },
      { definitions: [] }, { definitions: [base.span] }, { definitions: [chosen.span, base.span] },
      { definitions: [base.span, base.span, chosen.span] }, { definitions: [{ ...base.span, start: 1 }, chosen.span] }
    ]) expect(() => validateResult(hints, { ...graph, ctePreviews: [base, { ...chosen, ...patch }] }, source)).toThrow('invalid answer')
    for (const patch of [
      { attachSequence: undefined }, { ctePreviews: [chosen] }, { ctePreviews: [base, base] }, { ctePreviews: [chosen, base] },
      { ctePreviews: [{ ...base, verifiedDependencies: false }, chosen] }, { ctePreviews: Array(33).fill(base) }
    ]) expect(() => validateResult(hints, { ...graph, ...patch }, source)).toThrow('invalid answer')
    for (const patch of [{ families: ['outputType'] }, { context: { providerId: provider, connectionId } }])
      expect(() => validateResult(hints, graph, { ...source, ...patch })).toThrow('invalid answer')
  })

  it('does not admit a verified closure hidden behind inspection-only anchors on another statement', () => {
    const offset = text.length + 2
    const shifted = { start: base.span.start + offset, end: base.span.end + offset }
    const last = { ...base, identifier: { start: shifted.start, end: shifted.start + base.name.length },
      statement: { start: offset, end: offset + text.length }, span: shifted, definitions: [shifted], verifiedDependencies: false }
    const params = { ...source, text: text + '; ' + text }
    const list = [base, { ...chosen, verifiedDependencies: false }, last]
    expect(() => validateResult(hints, { ...graph, ctePreviews: list }, params)).toThrow('invalid answer')
    expect(validateResult(hints, { ...graph, ctePreviews: list.map(a => ({ ...a, verifiedDependencies: false })) }, params)).toBeDefined()
  })

  it('admits a strict preview-only option and binds the proof to the explicit provider and limit', () => {
    expect(validateRequest(safety, request)).toEqual(request)
    expect(validateResult(safety, proof, request)).toEqual(proof)
    expect(verifiedCteRead(request, proof)).toBe(true)
    expect(verifiedCteRead({ ...request, startLine: 2 }, proof)).toBe(false)
    expect(verifiedCteRead({ ...request, allowDeclareInReadOnly: true }, proof)).toBe(false)
    expect(verifiedCteRead({ ...request, sql: sql.replace('25', '1001'), ctePreviewRows: 1001 }, proof)).toBe(false)
    for (const patch of [
      { sql: '' }, { sql: 'x'.repeat(65_537) }, { ctePreviewRows: '25' }, { ctePreviewRows: 0 }, { ctePreviewRows: 1001 },
      { ctePreviewRows: 2.5 }, { startLine: 2 }, { connectionId: undefined }, { dialect: undefined }, { allowDeclareInReadOnly: true }, { extra: true }
    ]) expect(() => validateRequest(safety, { ...request, ...patch })).toThrow('Invalid request')
    for (const patch of [
      { ctePreviewRows: undefined }, { ctePreviewRows: 10 }, { sql: sql + ' DELETE FROM changes' }, { sql: 'SELECT 1' },
      { dialect: bq ? 'sqlserver' : 'bigquery' }
    ]) expect(() => validateResult(safety, proof, { ...request, ...patch })).toThrow('invalid answer')
    for (const patch of [
      { verifiedCteRead: false }, { readOnlySafe: false }, { hasSyntaxErrors: true }, { statements: [] },
      { statements: [statementProof, statementProof] },
      ...[{ kind: 'EXEC' }, { category: 'otherWrite' }, { readOnlyAllowed: false }, { tempOnly: true }, { batchNumber: 2 }, { startLine: 2 }, { startColumn: 2 },
        { readOnlyReason: 'unknown' }, { targetName: 'T' }].map(fields => ({ statements: [{ ...statementProof, ...fields }] }))
    ]) expect(() => validateResult(safety, { ...proof, ...patch }, request)).toThrow('invalid answer')
    expect(verifiedCteRead(request, { ...proof, verifiedCteRead: undefined })).toBe(false)
  })
})
