import { describe, expect, it, vi } from 'vitest'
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

  function arrange(change = '') {
    let version = 3, revision = 1, execution = 7, current = true, allowed = true
    let invalidate = () => {}
    const step = (name: string) => {
      if (change === name) current = false
      if (change === 'selection-' + name) invalidate()
      if (change === 'revision-' + name) revision++
      if (change === 'edit-' + name) version++
    }
    const model = { getValue: () => text, getVersionId: () => version, getPositionAt: position, isDisposed: () => false }
    const dispose = vi.fn()
    const editor = {
      onDidChangeCursorSelection: (fn: () => void) => { invalidate = fn; return { dispose } },
      getSelections: () => [{ isEmpty: () => change !== 'selected' }], getModel: () => model
    }
    const execute = vi.fn(async (_id, _a, _b, args) => {
      execution++
      step('prompt')
      allowed = args.lens.current()
    })
    const owner = {
      documents: { get: () => ({ connectionId: 'c', database: 'db' }), getSnapshot: () => ({ activeId: 'tab' }) },
      settings: { getSnapshot: () => ({ revision, values: { 'textEditor.queryHints.run.readsOnly': true } }) },
      queries: { canExecute: () => true, execute, executionVersion: () => execution },
      connections: { get: () => ({ server: 'test' }) }, notifications: { notify: vi.fn() }
    }
    const resolvePositioned = vi.fn(async () => { step('resolve'); return scope })
    const tools = {
      statementPreview: () => ({ resolvePositioned }),
      sqlFormatting: { maybeFormatOnExecute: vi.fn(async () => { step('format'); return change === 'applied' ? 'applied' : 'skipped' }) },
      api: { classifySafety: vi.fn(async () => {
        step('safety')
        return { ok: true, value: { dialect: 'sqlserver', readOnlySafe: change !== 'unsafe', statements: [{ readOnlyAllowed: true }] } }
      }) }
    }
    const ask = vi.fn(async () => { step('review'); return change !== 'cancel' })
    const runs = { executionContext: () => ({ current: () => current, request: { session: 'initial', schema: false } }) }
    const args = [owner, tools, { ask }, runs, 'tab', 'sqlserver', editor, model,
      { ...anchor, verifiedRead: change !== 'unverified' }, () => true] as unknown as Parameters<typeof reviewAndRun>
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

  it.each(['selected', 'cancel', 'unverified', 'unsafe', 'applied', 'resolve', 'format', 'safety', 'review',
    'edit-format', 'selection-resolve', 'revision-review', 'selection-review', 'edit-safety'])('stops on %s', async change => {
    const f = arrange(change)
    await f.run()
    expect(f.execute).not.toHaveBeenCalled()
  })

  it.each(['prompt', 'selection-prompt', 'edit-prompt', 'revision-prompt'])('invalidates dispatch after %s', async change => {
    const f = arrange(change)
    await f.run()
    expect(f.execute).toHaveBeenCalledOnce()
    expect(f.allowed()).toBe(false)
  })
})
