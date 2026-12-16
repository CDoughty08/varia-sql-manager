import { describe, expect, it, vi } from 'vitest'
import { matchesRunClassification, type ClassifiedStatement } from '../src/shared/safety/guardrails'
import type { ResolveStatementResult } from '../src/shared/statement-scope'
import { exactEnvelope, reviewAndRun } from '../src/renderer/src/editor/query-hint-execution'

const text = 'DELETE FROM t; SELECT 2'
const start = text.indexOf('SELECT')
const anchor = { kind: 'select' as const, verifiedRead: true, span: { start, end: text.length } }
const scope = {
  dialect: 'sqlserver', found: true, effectiveSql: 'SELECT 2', preambleRanges: [], notes: [], summary: '',
  primaryRange: { startLine: 1, startColumn: start + 1, endLine: 1, endColumn: text.length + 1 },
  lineMap: [{ effectiveStartLine: 1, sourceStartLine: 1, sourceStartColumn: start + 1, lineCount: 1 }]
} satisfies ResolveStatementResult
const position = (offset: number) => ({ lineNumber: 1, column: offset + 1 })

describe('positioned execution', () => {
  it('requires the exact primary statement, effective SQL and source map', () => {
    const check = (changes: Partial<ResolveStatementResult>) =>
      exactEnvelope({ ...scope, ...changes }, 'sqlserver', anchor, { getPositionAt: position }, text)
    expect(check({})?.sql).toBe('SELECT 2')
    for (const invalid of [
      { dialect: 'bigquery' as const }, { fallbackToBatch: true }, { found: false }, { effectiveSql: text },
      { primaryRange: { ...scope.primaryRange, endColumn: text.length } }, { primaryRange: undefined },
      { preambleRanges: [scope.primaryRange] }, { lineMap: [] },
      { lineMap: [{ ...scope.lineMap[0], sourceStartColumn: 1 }] }
    ]) expect(check(invalid)).toBeUndefined()
  })

  it('preserves the exact multi-line SQL and UTF-16 start and rejects visually reordered text', () => {
    const prefix = "SELECT N'🌈'; "
    const statement = "SELECT N'京都',\r\n\t42;"
    const input = prefix + statement
    const range = { startLine: 1, startColumn: prefix.length + 1, endLine: 2, endColumn: 5 }
    const resolved = { ...scope, effectiveSql: statement, primaryRange: range, lineMap: [
      { effectiveStartLine: 1, sourceStartLine: 1, sourceStartColumn: prefix.length + 1, lineCount: 2 }
    ] }
    const model = { getPositionAt: (offset: number) => offset === prefix.length ? position(offset) : { lineNumber: 2, column: 5 } }
    const anchored = { ...anchor, span: { start: prefix.length, end: input.length } }
    expect(exactEnvelope(resolved, 'sqlserver', anchored, model, input)?.sql).toBe(statement)
    for (const mark of ['\u202e', '\u2066', '\u0000', '\ud800']) {
      const sql = statement.replace('京', mark)
      expect(exactEnvelope({ ...resolved, effectiveSql: sql }, 'sqlserver', anchored, model, prefix + sql)).toBeUndefined()
    }
  })

  it.each(['sqlserver', 'bigquery'] as const)('requires the actual %s consumer, including safety annotations on writes', dialect => {
    const statement: ClassifiedStatement = {
      category: 'dmlUnscoped', readOnlyAllowed: false, tempOnly: false, kind: 'DELETE (no WHERE)',
      startLine: 2, startColumn: 1, endLine: 2, endColumn: 14, batchNumber: 1, summary: 'DELETE'
    }
    const result = { dialect, readOnlySafe: false, hasSyntaxErrors: false, statements: [statement] }
    expect(matchesRunClassification(result, dialect, 'delete', 2)).toBe(true)
    expect(matchesRunClassification(result, dialect, 'select', 2)).toBe(false)
    expect(matchesRunClassification(result, dialect, 'delete', 1)).toBe(false)
    expect(matchesRunClassification({ ...result, statements: [{ ...statement, kind: 'WITH ... DELETE' }] }, dialect, 'delete', 2)).toBe(true)
    expect(matchesRunClassification({ ...result, statements: [statement, statement] }, dialect, 'delete', 2)).toBe(false)
    expect(matchesRunClassification({ ...result, statements: [{ ...statement, category: 'unparsed' }] }, dialect, 'delete', 2)).toBe(false)
  })

  it('accepts a FROM pipe only as a classified read in GoogleSQL', () => {
    const statement: ClassifiedStatement = {
      category: 'readOnly', readOnlyAllowed: true, tempOnly: false, kind: 'FROM',
      startLine: 1, startColumn: 1, endLine: 1, endColumn: 31, batchNumber: 1, summary: 'FROM pipe query'
    }
    const result = { dialect: 'bigquery' as const, readOnlySafe: true, hasSyntaxErrors: false, statements: [statement] }
    expect(matchesRunClassification(result, 'bigquery', 'select', 1)).toBe(true)
    expect(matchesRunClassification(result, 'bigquery', 'update', 1)).toBe(false)
    expect(matchesRunClassification({ ...result, dialect: 'sqlserver' }, 'sqlserver', 'select', 1)).toBe(false)
    expect(matchesRunClassification({ ...result, readOnlySafe: false }, 'bigquery', 'select', 1)).toBe(false)
    for (const changes of [{ readOnlyAllowed: false }, { category: 'unparsed' as const }, { kind: 'OTHER' }])
      expect(matchesRunClassification({ ...result, statements: [{ ...statement, ...changes }] }, 'bigquery', 'select', 1)).toBe(false)
  })

  function arrange(change = '') {
    const provider = change === 'project' || change === 'adjacent-bigquery' ? 'bigquery' : 'sqlserver'
    const adjacent = change.startsWith('adjacent-')
    const input = adjacent ? text.replace('; ', ';') : text
    const at = input.indexOf('SELECT')
    let version = 3, revision = 1, execution = 7, current = true, allowed = true
    let invalidate = () => {}, swap = () => {}, activeId = 'tab'
    const listeners = new Set<() => void>()
    const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
    const step = (name: string) => {
      if (change === name) current = false
      if (change === 'swap-' + name) swap()
      if (change === 'tab-' + name || change === 'connection-' + name) {
        activeId = change === 'tab-' + name ? 'other' : 'tab'
        current = change !== 'connection-' + name
        listeners.forEach(listener => listener())
        activeId = 'tab'
        current = true
      }
      if (change === 'selection-' + name) invalidate()
      if (change === 'revision-' + name) revision++
      if (change === 'edit-' + name) version++
    }
    const model = { onDidChangeContent: () => ({ dispose: vi.fn() }), getValue: () => input, getVersionId: () => version, getPositionAt: position, isDisposed: () => false }
    const dispose = vi.fn()
    const editor = {
      onWillChangeModel: (fn: () => void) => { swap = fn; return { dispose: vi.fn() } },
      onDidChangeCursorSelection: (fn: () => void) => { invalidate = fn; return { dispose } },
      getSelections: () => [{ isEmpty: () => change !== 'selected' }], getModel: () => model
    }
    const execute = vi.fn(async (_id, _a, _b, args) => {
      execution++
      step('prompt')
      allowed = args.lens.current()
    })
    const owner = {
      documents: { subscribe, get: () => ({ connectionId: 'c', database: change === 'spaces' ? 'Sales  East' : 'db' }), getSnapshot: () => ({ activeId }) },
      settings: { subscribe, getSnapshot: () => ({ revision, values: { 'textEditor.queryHints.run.readsOnly': true } }) },
      queries: { subscribe, canExecute: () => true, execute, executionVersion: () => execution },
      connections: { subscribe, get: () => ({ server: 'test', options: { project: 'billing-project' } }) }, notifications: { notify: vi.fn() }
    }
    const resolvePositioned = vi.fn(async (_sql: string, _line: number, column: number) => {
      step('resolve')
      // Both caret resolvers include the previous statement's one-past-end column.
      if (adjacent && column === at + 1) return { ...scope, dialect: provider, effectiveSql: input.slice(0, at) }
      return { ...scope, dialect: provider,
        primaryRange: { ...scope.primaryRange, startColumn: at + 1, endColumn: input.length + 1 },
        lineMap: [{ ...scope.lineMap[0], sourceStartColumn: at + 1 }] }
    })
    const tools = {
      statementPreview: () => ({ resolvePositioned }),
      sqlFormatting: { maybeFormatOnExecute: vi.fn(async () => { step('format'); return change === 'applied' || change === 'aborted' ? change : 'unchanged' }) },
      api: { classifySafety: vi.fn(async () => {
        step('safety')
        return { ok: true, value: { dialect: provider, readOnlySafe: change !== 'unsafe', hasSyntaxErrors: false,
          statements: [{ readOnlyAllowed: true, category: change === 'unparsed' ? 'unparsed' : 'readOnly',
            kind: change === 'kind' ? 'DELETE' : 'SELECT', batchNumber: 1, startLine: 1, startColumn: change === 'position' ? 2 : 1 }] } }
      }) }
    }
    const ask = vi.fn(async () => { step('review'); return change !== 'cancel' })
    const runs = { executionContext: () => ({ current: () => current, request: { session: 'initial', schema: false } }) }
    const args = [owner, tools, { ask, answer: vi.fn() }, runs, 'tab', provider, editor, model,
      { ...anchor, span: { start: at, end: input.length }, verifiedRead: change !== 'unverified' }, () => true] as unknown as Parameters<typeof reviewAndRun>
    return { run: () => reviewAndRun(...args), ask, resolvePositioned, execute, dispose, allowed: () => allowed }
  }

  it('resolves and reviews this anchor even when the caret is on a write', async () => {
    const f = arrange()
    await f.run()
    expect(f.resolvePositioned).toHaveBeenCalledWith(text, 1, start + 1, 'sqlserver', 'c')
    expect(f.ask).toHaveBeenCalledWith(expect.objectContaining({ target: 'SQL Server · test / db', sql: 'SELECT 2' }))
    expect(f.execute).toHaveBeenCalledWith('tab', undefined, undefined, expect.objectContaining({
      sql: 'SELECT 2', startColumn: start + 1, lineMap: scope.lineMap
    }))
    expect(f.allowed()).toBe(true)
    expect(f.dispose).toHaveBeenCalledOnce()
  })

  it.each(['sqlserver', 'bigquery'])('resolves the adjacent %s read without borrowing the write or shifting its map', async provider => {
    const f = arrange('adjacent-' + provider)
    await f.run()
    const sql = text.replace('; ', ';'), column = sql.indexOf('SELECT') + 1
    expect(f.resolvePositioned).toHaveBeenCalledWith(sql, 1, column + 1, provider, 'c')
    expect(f.ask).toHaveBeenCalledWith(expect.objectContaining({ sql: 'SELECT 2', detail: expect.stringContaining('column ' + column) }))
    expect(f.execute).toHaveBeenCalledWith('tab', undefined, undefined, expect.objectContaining({
      sql: 'SELECT 2', startColumn: column, lineMap: [{ ...scope.lineMap[0], sourceStartColumn: column }]
    }))
  })

  it('preserves significant whitespace in the reviewed SQL Server destination', async () => {
    const f = arrange('spaces')
    await f.run()
    expect(f.ask).toHaveBeenCalledWith(expect.objectContaining({ target: 'SQL Server · test / Sales  East' }))
  })

  it('reviews the BigQuery billing project and exact statement even with a display alias', async () => {
    const f = arrange('project')
    await f.run()
    expect(f.ask).toHaveBeenCalledWith(expect.objectContaining({ target: 'BigQuery · billing-project / db', sql: 'SELECT 2' }))
    expect(f.allowed()).toBe(true)
  })

  it.each(['selected', 'cancel', 'unverified', 'unsafe', 'applied', 'resolve', 'format', 'safety', 'review',
    'kind', 'unparsed', 'position', 'aborted', 'tab-review', 'swap-review', 'connection-resolve',
    'edit-format', 'selection-resolve', 'revision-review', 'selection-review', 'edit-safety'])('stops on %s', async change => {
    const f = arrange(change)
    await f.run()
    expect(f.execute).not.toHaveBeenCalled()
  })

  it.each(['prompt', 'selection-prompt', 'edit-prompt', 'revision-prompt', 'tab-prompt', 'connection-prompt', 'swap-prompt'])('invalidates dispatch after %s', async change => {
    const f = arrange(change)
    await f.run()
    expect(f.execute).toHaveBeenCalledOnce()
    expect(f.allowed()).toBe(false)
  })
})
