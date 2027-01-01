// @vitest-environment happy-dom
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { EventBus } from '../src/renderer/src/core/events'
import { QueryHintController } from '../src/renderer/src/editor/QueryHintController'
import { queryHintActions } from '../src/renderer/src/editor/query-hint-actions'
import { projectionLabels } from '../src/renderer/src/editor/query-hint-projections'
import { withObservedSchema } from '../src/renderer/src/editor/query-hint-output-schema'
import { runLabels, runOptions, runOverlay, runLinks } from '../src/renderer/src/editor/query-hint-runs'
import { HintCacheBudget } from '../src/renderer/src/languages/HintCacheBudget'
import { QuickInputService } from '../src/renderer/src/quickinput/QuickInputService'
import type { QueryRunEvidence } from '../src/renderer/src/services/query-run-evidence'
import { queryHintGraphSchema } from '../src/shared/query-hints/facts'
import type { HintView } from '../src/shared/query-hints/visibility'
import { defaultSettings, type SettingsValues } from '../src/shared/settings/catalog'
import { deferred } from './fixtures/documents'
import { loadMonaco, type LoadedMonaco } from './fixtures/monaco-runtime'

const text = 'SELECT 1;\r\nSELECT x AS tax FROM cart;'
const start = text.lastIndexOf('SELECT'), end = text.length, item = text.indexOf('x AS')
const span = { start, end }
const now = Date.UTC(2026, 1, 5, 12)
const job = { jobId: 'job-123', project: 'project', location: 'US', connectionId: 'test' }
const plan = { id: 'snapshot', sourceKey: '3:1:0', kind: 'actual', wholeRun: false, index: 0, batch: 1, iteration: 1 } as const
const grid = { entryKey: 'grid-1', generation: 3, resultId: 2 }
const run: QueryRunEvidence = {
  provider: 'sqlserver', kind: 'select', span, queryId: 'one', completedAt: now - 135_000, elapsedMs: 42,
  returnedRows: 1234, retainedRows: 1234, truncated: false, grid, schema: [{ name: 'tax', type: 'decimal(18,2)', nullable: true }]
}
const facts = { version: 7, ...queryHintGraphSchema(text).parse({
  provider: 'sqlserver', isIncomplete: false, reasons: [], edges: [],
  items: [
    { kind: 'scope', id: 0, span: { start: 0, end: 9 }, returnsRows: true },
    { kind: 'output', id: 1, ordinal: 1, form: 'literal', scope: 0, span: { start: 7, end: 8 } },
    { kind: 'scope', id: 2, span, returnsRows: true },
    { kind: 'output', id: 3, ordinal: 1, form: 'column', scope: 2, span: { start: item, end: item + 1 }, aliasEnd: item + 8,
      name: { value: 'tax', evidence: 'syntax' }, type: { value: { base: 'int' }, evidence: 'index' },
      nullable: { value: false, evidence: 'index' } }
  ]
}) }
const settings = (patch: Partial<SettingsValues> = {}): SettingsValues => ({ ...defaultSettings, ...patch })
const off = { 'textEditor.queryHints.defaultMode': 'off' } as const
function show(value: QueryRunEvidence = run, prefs: Partial<SettingsValues> = {}, changes: Partial<Parameters<typeof runLabels>[1]> = {}) {
  const actions: string[] = []
  const labels = runLabels(value, {
    anchor: { lineNumber: 2, column: 1 }, view: { provider: value.provider }, length: end, caret: start, selections: [],
    settings: settings(prefs), action: id => actions.push(id) - 1, ...changes
  })
  return { actions, labels, names: labels.map(item => item.label) }
}

describe('exact execution labels', () => {
  const parts = [
    { ...run, kind: 'select', index: 0, span: { start: 0, end: 9 }, schema: [{ type: 'int' }], elapsedMs: undefined, completedAt: undefined },
    { ...run, kind: 'select', index: 1, truncated: true, elapsedMs: undefined, completedAt: undefined }
  ] as const
  const batch: QueryRunEvidence = { ...run, kind: 'batch', span: { start: 0, end }, grid: undefined, schema: undefined,
    parts, returnedRows: 2468, retainedRows: 2468 }
  const positionAt = (offset: number) => ({ lineNumber: offset ? 2 : 1, column: 1 })
  it('includes the statement end at a line break and gives a directly adjacent SELECT precedence', () => {
    const prefs = { ...off, 'textEditor.queryHints.viewResults.mode': 'statement' } as const
    const context = { positionAt, caret: parts[0].span.end }
    expect(show(batch, prefs, context).names).toEqual(['Result 1 · View Retained Results'])
    const sameLine = { ...context, positionAt: (offset: number) => ({ lineNumber: 1, column: offset + 1 }) }
    for (const after of [' ', ';', '\r', '\n']) {
      const afterAt = (offset: number) => offset === context.caret ? after : undefined
      expect(show(batch, prefs, { ...sameLine, afterAt }).names).toEqual(['Result 1 · View Retained Results'])
    }
    expect(show(batch, prefs, { ...sameLine, afterAt: () => 'S' }).names).toEqual([])
    const adjacent = { ...batch, parts: [parts[0], { ...parts[1], span: { start: context.caret, end } }] }
    expect(show(adjacent, prefs, context).names).toEqual(['Result 2 · View Retained Results · truncated'])
  })

  it('identifies each result, separates measured run time and independently gates batch controls', () => {
    const base = show(batch, {}, { positionAt })
    expect(base.names).toEqual(['Result 1 · 1,234 rows returned', 'Result 1 · View Retained Results',
      'Result 2 · 1,234 rows returned · truncated', 'Result 2 · View Retained Results · truncated'])
    expect(base.labels.map(item => item.line)).toEqual([1, 1, 2, 2])
    for (const [id, value] of [['lastRun', 'Batch · Ran '], ['duration', 'Batch · Elapsed 42 ms'],
      ['rowCount', 'Batch · 2,468 rows returned'], ['viewResults', 'Batch · View Retained Results (2)']] as const) {
      const shown = show(batch, { [`textEditor.queryHints.${id}.includeBatch`]: true }, { positionAt })
      expect(shown.names[0].startsWith(value)).toBe(true)
      expect(shown.names.slice(1)).toEqual(base.names)
    }
    expect(show(batch, { ...off, 'textEditor.queryHints.viewResults.mode': 'always', 'textEditor.queryHints.viewResults.includeBatch': true,
      'textEditor.queryHints.viewResults.truncated': false }, { positionAt }).names).toEqual(['Batch · View Retained Results (1)', 'Result 1 · View Retained Results'])
    expect(show(batch, { ...off, 'textEditor.queryHints.viewResults.mode': 'statement' }, { positionAt }).names)
      .toEqual(['Result 2 · View Retained Results · truncated'])
    expect([...(runOverlay(facts, batch)?.keys() ?? [])]).toEqual([1, 3])
  })

  it('applies brief or detailed results labels to the whole-run picker and each retained grid', () => {
    const prefs = { ...off, 'textEditor.queryHints.viewResults.mode': 'always', 'textEditor.queryHints.viewResults.includeBatch': true } as const
    const brief = { ...prefs, 'textEditor.queryHints.viewResults.detail': 'brief' } as const
    const script: QueryRunEvidence = { ...batch, provider: 'bigquery', parts: parts.map(part => ({ ...part, provider: 'bigquery' })) }
    for (const [value, group] of [[batch, 'Batch'], [script, 'Script']] as const) {
      expect(show(value, brief, { positionAt }).names).toEqual([
        group + ' · View Results (2)', 'Result 1 · View Results', 'Result 2 · View Results · truncated'
      ])
      for (const options of [prefs, { ...brief, 'textEditor.queryHints.appearance.statementDensity': 'full' }] as const) {
        expect(show(value, options, { positionAt }).names).toEqual([
          group + ' · View Retained Results (2)', 'Result 1 · View Retained Results', 'Result 2 · View Retained Results · truncated'
        ])
      }
    }
  })

  it('labels plans and history once per run without treating their IDs as result indexes', () => {
    const action = vi.fn(() => 0)
    const prefs = { ...off, 'environment.queryHistory.enabled': true, 'textEditor.queryHints.viewHistory.mode': 'always',
      'textEditor.queryHints.viewPlan.mode': 'always', 'textEditor.queryHints.viewResults.mode': 'always' } as const
    const captured = { ...batch, historyId: 'entry', parts: undefined, plans: [{ ...plan, wholeRun: true }] }
    expect(show(captured, prefs, { positionAt, action })).toMatchObject({
      names: ['Batch · View Actual Plan 1 · Batch 1, iteration 1'], labels: [{ kind: 'viewPlan' }]
    })
    expect(action.mock.calls).toEqual([['viewPlan', plan.id]])
    action.mockClear()
    const saved = { ...batch, historyId: 'entry' }
    expect(show(saved, { ...prefs, 'textEditor.queryHints.viewHistory.includeBatch': true }, { positionAt, action })).toMatchObject({
      names: ['Batch · View in Query History', 'Result 1 · View Retained Results', 'Result 2 · View Retained Results · truncated'],
      labels: [{ kind: 'viewHistory' }, { kind: 'viewResults' }, { kind: 'viewResults' }]
    })
    expect(action.mock.calls).toEqual([['viewHistory', undefined], ['viewResults', 0], ['viewResults', 1]])
  })

  it('shows a verified child count even when its sibling and script totals are unknown', () => {
    const script: QueryRunEvidence = { ...batch, provider: 'bigquery', returnedRows: undefined, retainedRows: undefined,
      parts: parts.map(part => ({ ...part, provider: 'bigquery', returnedRows: undefined, retainedRows: undefined,
        remoteRows: part.index === 1 ? 100 : undefined })) }
    const prefs = { ...off, 'textEditor.queryHints.rowCount.mode': 'always', 'textEditor.queryHints.rowCount.includeBatch': true } as const
    expect(show(script, prefs, { positionAt }).names).toEqual(['Result 2 · 100 rows in BigQuery · truncated'])
    expect(show(script, { ...prefs, 'textEditor.queryHints.rowCount.truncated': false }, { positionAt }).names).toEqual([])
  })

  it('keeps child jobs independently switchable and dispatches by result index', () => {
    // Even a statement kind copied onto a script or its indexed parts must never grant a plan lookup.
    const script: QueryRunEvidence = { ...batch, provider: 'bigquery', job: { ...job, script: true }, planStatement: 'SELECT',
      parts: parts.map(part => ({ ...part, provider: 'bigquery', planStatement: 'SELECT',
        job: { ...job, jobId: 'child_' + part.index, parentJobId: job.jobId } })) }
    const prefs = { ...off, 'textEditor.queryHints.viewJob.mode': 'always', 'textEditor.queryHints.viewPlan.mode': 'always' } as const
    const action = vi.fn(() => 0)
    expect(show(script, { ...prefs, 'textEditor.queryHints.viewJob.children': true }, { positionAt, action }).names)
      .toEqual(['Script · View BigQuery Job', 'Result 1 · View BigQuery Job', 'Result 2 · View BigQuery Job'])
    expect(action.mock.calls).toEqual([['viewJob', undefined], ['viewJob', 0], ['viewJob', 1]])
    expect(show(script, { ...prefs, 'textEditor.queryHints.viewJob.children': false }, { positionAt }).names).toEqual(['Script · View BigQuery Job'])
  })

  it('gates capture and schema independently of result navigation or local inference', () => {
    const sql: HintView = { provider: 'sqlserver' }
    expect(runOptions(settings(off), sql)).toEqual({ enabled: false, schema: false })
    expect(runOptions(settings({ ...off, 'textEditor.queryHints.viewJob.mode': 'always' }), sql).enabled).toBe(false)
    const plan = settings({ ...off, 'textEditor.queryHints.viewPlan.mode': 'always' })
    expect(runOptions(plan, sql)).toEqual({ enabled: false, schema: false })
    expect(runOptions(plan, { provider: 'bigquery' })).toEqual({ enabled: true, schema: false })
    expect(runOptions(plan, { provider: 'bigquery', modes: { viewPlan: 'off' } }).enabled).toBe(false)
    expect(runOptions(settings({ ...off, 'textEditor.queryHints.viewResults.mode': 'always' }), sql)).toEqual({ enabled: true, schema: false })
    expect(runOptions(settings({ ...off, 'textEditor.queryHints.localInference': false, 'textEditor.queryHints.nullability.mode': 'onDemand' }), sql))
      .toEqual({ enabled: true, schema: true })
    expect(runOptions(settings({ 'textEditor.queryHints.resultSchema': false }), sql)).toEqual({ enabled: true, schema: false })
    expect(runOptions(settings(), { ...sql, muted: true })).toEqual({ enabled: false, schema: false })
    expect(runOptions(settings({ 'textEditor.queryHints.enabled': false }), { ...sql, reveal: true }).enabled).toBe(false)
  })

  it('separates recording, whole-run receipts, SQL plan kinds and provider visibility', () => {
    const history = { ...off, 'textEditor.queryHints.viewHistory.mode': 'always' } as const
    const active = { ...history, 'environment.queryHistory.enabled': true } as const
    const sql: HintView = { provider: 'sqlserver' }
    const both = { ...active, 'textEditor.queryHints.viewPlan.mode': 'always' } as const
    expect(runOptions(settings(history), sql).enabled).toBe(false)
    const estimates = settings({ ...off, 'textEditor.queryHints.viewPlan.mode': 'always', 'textEditor.queryHints.viewPlan.kind': 'estimated' })
    expect(runOptions(estimates, sql).enabled).toBe(false)
    expect(runLinks(estimates, sql)).toMatchObject({ estimated: true, actual: false })
    expect(runLinks(settings(both), sql)).toEqual({ actual: true, estimated: true, history: true, historyBatch: false })
    expect(runLinks(settings(both), { provider: 'bigquery' })).toEqual({ actual: false, estimated: false, history: true, historyBatch: false })
    const value = { ...run, historyId: 'hidden', plans: [plan] }
    expect(show(value, history).names).toEqual([])
    expect(show(value, active).names).toEqual(['View in Query History'])
    expect(show(value, both).names).toEqual(['View in Query History', 'View Actual Plan · Batch 1, iteration 1'])
    expect(show(value, { ...both, 'textEditor.queryHints.viewPlan.detail': 'brief' }).names)
      .toEqual(['View in Query History', 'View Actual Plan'])
    expect(show(value, { ...both, 'textEditor.queryHints.viewHistory.detail': 'brief' }).names)
      .toEqual(['View in History', 'View Actual Plan · Batch 1, iteration 1'])
    expect(show(value, { ...both, 'textEditor.queryHints.viewPlan.kind': 'estimated' }).actions).toEqual(['viewHistory'])
    expect(show({ ...value, provider: 'bigquery' }, both).actions).toEqual(['viewHistory'])
    const whole: QueryRunEvidence = { span, truncated: false, kind: 'run', provider: 'sqlserver', queryId: 'q', historyId: 'hidden' }
    expect(show(whole, active).names).toEqual([])
    expect(show(whole, { ...active, 'textEditor.queryHints.viewHistory.includeBatch': true }).names).toEqual(['Run · View in Query History'])
    const estimate: QueryRunEvidence = { ...whole, kind: 'estimate', plans: [{ ...plan, wholeRun: true, kind: 'estimated' }] }
    expect(show(estimate, both).names).toEqual(['Estimate · View Estimated Plan 1 · Batch 1, iteration 1'])
    expect(show(estimate, { ...both, 'textEditor.queryHints.viewPlan.kind': 'actual' }).names).toEqual([])
  })

  it('labels completion time at the next boundary, duration and returned rows without sharing hidden details', () => {
    vi.spyOn(Date, 'now').mockReturnValue(now)
    onTestFinished(() => { vi.restoreAllMocks() })
    const refresh = vi.fn()
    const all = show(run, {}, { refresh })
    expect(all.names).toEqual(['Ran 2 minutes ago', 'Elapsed 42 ms', '1,234 rows returned', 'View Retained Results'])
    expect(all.actions).toEqual(['viewResults'])
    expect(refresh).toHaveBeenCalledWith(45_000)
    expect(all.labels.every(label => label.line === 2 && label.column === 1 && label.statement)).toBe(true)
    const absolute = show(run, { ...off, 'textEditor.queryHints.lastRun.mode': 'always', 'textEditor.queryHints.lastRun.relative': false })
    expect(absolute.names).toEqual(['Ran ' + new Date(run.completedAt).toLocaleString('en-US')])
    expect(show(run, { ...off, 'textEditor.queryHints.duration.mode': 'always', 'textEditor.queryHints.duration.unit': 'seconds',
      'textEditor.queryHints.duration.detail': 'detailed', 'textEditor.queryHints.duration.priority': 81 }).labels)
      .toEqual([expect.objectContaining({ label: 'Elapsed 0.042 s', priority: 81 })])
    expect(show({ ...run, elapsedMs: 1200 }, { ...off, 'textEditor.queryHints.duration.mode': 'always',
      'textEditor.queryHints.duration.unit': 'ms', 'textEditor.queryHints.duration.detail': 'brief' }).names).toEqual(['1,200 ms'])
    const result = show(run, { ...off, 'textEditor.queryHints.viewResults.mode': 'always', 'textEditor.queryHints.appearance.icons': false })
    expect(result.labels[0].icon).toBeUndefined()
    expect(JSON.stringify(result)).not.toMatch(/1,234|minutes|42 ms|grid-1|job-123/)
  })

  it('honors selection and current statement filters, provider overrides and temporary reveal', () => {
    const prefs = { ...off, 'textEditor.queryHints.rowCount.mode': 'statement', 'textEditor.queryHints.viewResults.mode': 'always',
      'textEditor.queryHints.viewResults.scope': 'selection' } as const
    expect(show(run, prefs, { caret: start - 1, selections: [{ start: 0, end: start }] }).names).toEqual([])
    expect(show(run, prefs, { caret: end, selections: [{ start: end, end }] }).names).toEqual(['1,234 rows returned'])
    const first = { ...run, span: { start: 0, end: 9 } }
    for (const after of ['\r', '\n', ' ', '\t', ';']) {
      expect(show(first, prefs, { caret: 9, after }).names).toEqual(['1,234 rows returned'])
    }
    expect(show(first, prefs, { caret: 9, after: 'S' }).names).toEqual([])
    expect(show(first, prefs, { caret: 10, after: '\r' }).names).toEqual([])
    expect(show(run, prefs, { caret: 0, selections: [span] }).names).toEqual(['View Retained Results'])
    expect(show(run, { ...prefs, 'textEditor.queryHints.rowCount.sqlserver.mode': 'off' },
      { view: { provider: 'sqlserver', reveal: true } }).names).toEqual([])
    expect(show(run, off, { view: { provider: 'sqlserver', reveal: true, modes: { duration: 'onDemand' } } }).names).toEqual(['Elapsed 42 ms'])
    expect(show(run, {}, { view: { provider: 'bigquery' } }).names).toEqual([])
    expect(show(run, {}, { length: end - 1 }).names).toEqual([])
  })

  it('separates provider-reported writes, retained rows, remote totals, truncation and result handles', () => {
    const prefs = { ...off, 'textEditor.queryHints.rowCount.mode': 'always', 'textEditor.queryHints.viewResults.mode': 'always' } as const
    const dml = { ...run, kind: 'dml', affectedRows: 0 } as const
    expect(show(dml, prefs).names).toEqual(['0 rows affected'])
    expect(show(dml, prefs).labels[0].evidence).toMatch(/SQL Server.*triggers/)
    const big = show({ ...dml, provider: 'bigquery' }, prefs)
    expect(big.names).toEqual(['0 rows affected'])
    expect(big.labels[0].evidence).toBe('BigQuery reported this many rows affected by the statement.')
    expect(show({ ...dml, affectedRows: -1 }, prefs).names).toEqual([])
    expect(show(dml, { ...prefs, 'textEditor.queryHints.rowCount.affected': false }).names).toEqual([])
    const cut = { ...run, truncated: true, retainedRows: 70 }
    const rows = show(cut, { ...prefs, 'textEditor.queryHints.viewResults.truncated': false })
    expect(rows.names).toEqual(['1,234 rows read · truncated'])
    expect(rows.labels[0].evidence).toContain('70 rows retained at completion')
    expect(show(cut, { ...prefs, 'textEditor.queryHints.rowCount.truncated': false }).names).toEqual(['View Retained Results · truncated'])
    const remote = { ...run, provider: 'bigquery', remoteRows: 1, returnedRows: undefined, retainedRows: undefined, grid: undefined } as const
    expect(show(remote, prefs).names).toEqual(['1 row in BigQuery'])
    expect(show(remote, { ...prefs, 'textEditor.queryHints.rowCount.returned': false }).names).toEqual([])
    const capped = { ...remote, remoteRows: 1203, retainedRows: 100, truncated: true }
    expect(show(capped, prefs).names).toEqual(['1,203 rows in BigQuery · truncated'])
    expect(show(capped, { ...prefs, 'textEditor.queryHints.rowCount.detail': 'detailed' }).names)
      .toEqual(['1,203 rows in BigQuery · 100 rows retained at completion · truncated'])
    expect(show({ ...capped, remoteRows: undefined }, prefs).names).toEqual(['100 rows retained at completion · truncated'])
    expect(show({ ...remote, remoteRows: undefined }, prefs).names).toEqual([])
  })

  it('explains omitted columns and shortened cells independently and honors each truncated-result switch', () => {
    const prefs = { ...off, 'textEditor.queryHints.rowCount.mode': 'always', 'textEditor.queryHints.viewResults.mode': 'always' } as const
    const clipped = { ...run, provider: 'bigquery', schema: undefined, truncated: true, columnsTruncated: true } as const
    const both = show(clipped, prefs)
    expect(both.names).toEqual(['1,234 rows returned · truncated', 'View Retained Results · truncated'])
    expect(both.actions).toEqual(['viewResults'])
    for (const label of both.labels) {
      expect(label.evidence).toContain('columns omitted')
      expect(label.evidence).not.toContain('cell values')
    }
    const count = show(clipped, { ...prefs, 'textEditor.queryHints.viewResults.truncated': false })
    expect(count.names).toEqual([both.names[0]])
    expect(count.actions).toEqual([])
    expect(show(clipped, { ...prefs, 'textEditor.queryHints.rowCount.truncated': false }).names).toEqual([both.names[1]])
    for (const columnsTruncated of [undefined, true] as const) {
      for (const label of show({ ...clipped, columnsTruncated, cellsTruncated: true }, prefs).labels) {
        expect(label.evidence).toContain('cell values shortened')
        expect(label.evidence.includes('columns omitted')).toBe(!!columnsTruncated)
      }
    }
  })

  it('only offers a job on BigQuery, without exposing identity when hidden', () => {
    const big = { ...run, provider: 'bigquery', job, grid: undefined } as const
    const prefs = { ...off, 'textEditor.queryHints.viewJob.mode': 'always' } as const
    expect(show({ ...run, job }, prefs).names).toEqual([])
    const visible = show(big, prefs)
    expect(visible.actions).toEqual(['viewJob'])
    expect(visible.names).toEqual(['View BigQuery Job'])
    expect(visible.labels[0].icon).toBe('history')
    expect(JSON.stringify(visible)).not.toMatch(/job-123|project|test/)
    const brief = { ...prefs, 'textEditor.queryHints.viewJob.detail': 'brief', 'textEditor.queryHints.viewJob.showJobId': true } as const
    expect(show(big, brief).names).toEqual(['View Job · job-123'])
    expect(show(big, { ...brief, 'textEditor.queryHints.appearance.statementDensity': 'full' }).names)
      .toEqual(['View BigQuery Job · job-123'])
  })
})

describe('observed projection overlays', () => {
  it('keeps unaffected statements and carries conflict flags with the chosen facets', () => {
    const initial = runOverlay(facts, { ...run, span: { start: 0, end: 9 }, schema: [{ type: 'int' }] })!
    const other = runOverlay(facts, run)!
    const partial = runOverlay(facts, { ...run, schema: [{ name: 'tax', nullable: false }] })
    const combined = withObservedSchema(new Map([...initial, ...other]), partial)!
    expect(combined.get(1)).toEqual(initial.get(1))
    expect(combined.get(3)).toMatchObject({
      type: other.get(3)!.type, typeConflict: true, nullable: { value: false }, nullabilityConflict: false
    })
  })

  it('compares SQL Server numeric and decimal as synonyms without losing precision and scale checks', () => {
    const conflict = (base: string, type: string) => {
      const local = { ...facts, items: facts.items.map(item => item.id === 3 && item.kind === 'output'
        ? { ...item, type: { value: { base, precision: 18, scale: 2 }, evidence: 'index' as const } } : item) }
      return runOverlay(local, { ...run, schema: [{ name: 'tax', type }] })?.get(3)?.typeConflict
    }
    expect(conflict('numeric', 'decimal(18,2)')).toBe(false)
    expect(conflict('decimal', 'numeric(18,2)')).toBe(false)
    expect(conflict('numeric', 'decimal(18,3)')).toBe(true)
    expect(conflict('numeric', 'decimal(16,2)')).toBe(true)
  })

  it('uses only the selected statement and preserves each type facet and conflicting local evidence', () => {
    const overlay = runOverlay(facts, run)
    expect([...overlay!.keys()]).toEqual([3])
    expect(overlay!.get(3)).toMatchObject({ type: { value: { base: 'decimal', precision: 18, scale: 2 }, evidence: 'observed' },
      nullable: { value: true, evidence: 'observed' }, typeConflict: true, nullabilityConflict: true })
    const labels = projectionLabels(facts, { view: { provider: 'sqlserver' }, caret: start, text, selections: [], overlay,
      settings: settings({ 'textEditor.queryHints.outputType.numericFacets': false, 'textEditor.queryHints.outputType.casing': 'upper' }) })
    expect(labels.map(label => label.label)).toEqual(['DECIMAL', 'nullable'])
    expect(labels.every(label => label.evidence.includes('Execution result') && label.evidence.includes('conflicting'))).toBe(true)
    const schema = (type?: string, nullable?: boolean) => runOverlay(facts, { ...run, schema: [{ name: 'tax', type, nullable }] })?.get(3)
    expect(schema('nvarchar(64)')?.type?.value).toEqual({ base: 'nvarchar', capacity: { size: 64, unit: 'utf16' } })
    expect(schema('varchar(max)')?.type?.value).toEqual({ base: 'varchar', capacity: { size: 'max', unit: 'bytes' } })
    expect(schema('time(0)')?.type?.value).toEqual({ base: 'time', scale: 0 })
    expect(schema('datetime2(7)')?.nullable).toBeUndefined()
    expect(schema(undefined, false)?.type).toBeUndefined()
    expect(schema(undefined, false)?.nullable?.value).toBe(false)
    expect(schema('decimal(3,4)')).toBeUndefined()
    expect(schema('INT64')).toBeUndefined()
    expect(schema()).toBeUndefined()
  })

  it('withholds mismatched names, partial shapes, providers, stars and nearby identical outputs', () => {
    for (const extra of [{ schema: [{ name: 'other', type: 'int' }] }, { schema: [...run.schema!, ...run.schema!] },
      { span: { start: start - 1, end } }, { kind: 'dml' }, { provider: 'bigquery' }, { schema: undefined }] as const) {
      expect(runOverlay(facts, { ...run, ...extra })).toBeUndefined()
    }
    expect(runOverlay({ ...facts, items: [...facts.items, { id: 4, kind: 'star', scope: 2, span: { start: item + 1, end: item + 2 } }] }, run))
      .toBeUndefined()
    const big = { ...facts, provider: 'bigquery' } as const
    expect(runOverlay(big, { ...run, provider: 'bigquery', schema: [{ name: 'tax', type: 'varchar(max)' }] })).toBeUndefined()
    expect(runOverlay(big, { ...run, provider: 'bigquery', schema: [{ name: 'tax', type: 'INT64' }] })?.get(3)?.type?.value.base).toBe('INT64')
  })
})

it('separates the plan action, its job ID, visibility and provider from job history', () => {
  const big: QueryRunEvidence = { ...run, provider: 'bigquery', job, planStatement: 'SELECT' }
  const prefs = { ...off, 'textEditor.queryHints.viewPlan.mode': 'always', 'textEditor.queryHints.viewJob.showJobId': true } as const
  expect(show(big, prefs)).toMatchObject({ names: ['Check BigQuery Plan'], actions: ['viewPlan'], labels: [{ kind: 'viewPlan' }] })
  expect(show(big, { ...prefs, 'textEditor.queryHints.viewPlan.detail': 'brief' }).names).toEqual(['Check Plan'])
  expect(show(big, { ...prefs, 'textEditor.queryHints.viewPlan.kind': 'estimated' }).actions).toEqual(['viewPlan'])
  expect(show(big, { ...prefs, 'textEditor.queryHints.viewPlan.showJobId': true, 'textEditor.queryHints.viewPlan.detail': 'detailed' }).names)
    .toEqual(['Check BigQuery Plan · job-123'])
  expect(show(big, { ...prefs, 'textEditor.queryHints.viewPlan.bigquery.mode': 'off' }).actions).toEqual([])
  expect(show({ ...big, planStatement: undefined }, prefs).actions).toEqual([])
  expect(show({ ...big, job: undefined }, prefs).actions).toEqual([])
  expect(show({ ...big, provider: 'sqlserver' }, prefs).actions).toEqual([])
})

describe('run-only editor lifetime', () => {
  let monaco: LoadedMonaco['monaco']
  beforeAll(async () => { monaco = (await loadMonaco()).monaco }, 120_000)

  it('uses no local request, refreshes elapsed labels and rejects stale handles even inside command observers', async () => {
    const container = document.createElement('div')
    document.body.append(container)
    const model = monaco.editor.createModel(text, 'sql')
    const editor = monaco.editor.create(container, { model, dimension: { width: 720, height: 220 }, overviewRulerLanes: 0, minimap: { enabled: false } })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now })
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(fn => window.setTimeout(() => fn(0), 16))
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => window.clearTimeout(id))
    const tick = (ms = 50) => vi.advanceTimersByTimeAsync(ms)
    const events = new EventBus()
    const quickInput = new QuickInputService({ capture: () => null, restore: vi.fn() })
    const listen = { subscribe: () => () => {} }
    const queryHints = vi.fn(), notify = vi.fn(), tab = 'query'
    let activeId = tab
    const doc = { id: tab, provider: 'sqlserver' }
    let values = settings({ ...off, 'textEditor.queryHints.lastRun.mode': 'always',
      'textEditor.queryHints.viewResults.mode': 'always', 'textEditor.queryHints.typingPause': 100 })
    const listeners = new Set<(id: string) => void>()
    let current: QueryRunEvidence | undefined
    const publish = (value?: QueryRunEvidence) => { current = value; listeners.forEach(listener => listener(tab)) }
    const openGrid = vi.fn(async (_id, _query, allowed: () => boolean) => allowed())
    const openJob = vi.fn(async (_id, _query, allowed: () => boolean) => allowed())
    const openJobPlan = vi.fn(async (_id, _query, allowed: () => boolean) => allowed())
    const openPlan = vi.fn((_id, _query, _snapshot, allowed: () => boolean) => allowed())
    const openHistory = vi.fn(async (_id, _query, allowed: () => boolean) => allowed())
    const runs = {
      unverifiedSession: () => false,
      subscribe(listener: (id: string) => void) { listeners.add(listener); return () => listeners.delete(listener) },
      evidence: (id: string, owner: typeof model) => id === tab && owner === model ? current : undefined,
      current: (id: string, query: string) => id === tab && current?.queryId === query,
      optionsChanged: vi.fn(), openGrid, openJob, openHistory, openPlan, openJobPlan
    }
    let observer: (() => void) | undefined
    const execute = vi.fn(async (_command, args) => { observer?.(); await queryHintActions.accept(args) })
    const controller = new QueryHintController({
      describeOutput: { ...listen, hintBudget: new HintCacheBudget(), invalidate: vi.fn(), available: () => false, evidence: () => undefined, dispose: vi.fn() },
      monaco, events, quickInput, runs, commands: () => ({ execute }), connections: listen, objectSearch: listen,
      notifications: { notify }, editorPeek: { cancelHover: vi.fn() },
      sqlLanguage: { ...listen, queryHints, onForegroundChange: () => () => {}, isForegroundBusy: () => false,
        hintBinding: () => ({ documentId: tab, key: 'sql', context: { providerId: doc.provider }, epoch: 1 }) },
      queries: { ...listen, executionVersion: () => 1, sessionLocation: () => 'US', sessionNamesChanged: () => false, getSnapshot: () => ({}) },
      backend: { ...listen, getSnapshot: () => ({ state: { status: 'ready', generation: 3 } }) },
      settings: { ...listen, getSnapshot: () => ({ values, revision: 1 }), get: (key: keyof SettingsValues) => values[key] },
      documents: { ...listen, get: () => doc, activeEditors: () => [editor], getSnapshot: () => ({ activeId }) },
      editorGroups: { ...listen, groupOf: () => ({ active: tab, id: 'group' }) },
      workspace: { ...listen, sqlHidden: { hidden: () => false } }, panes: { ...listen, getSnapshot: () => ({ editor: true }) }
    } as unknown as ConstructorParameters<typeof QueryHintController>[0])
    onTestFinished(() => {
      controller.dispose()
      events.dispose()
      quickInput.dispose()
      editor.dispose()
      model.dispose()
      container.remove()
      vi.restoreAllMocks()
      vi.useRealTimers()
    })
    const inspect = () => {
      expect(controller.inspect(tab)).toBe(true)
      return quickInput.getSnapshot().rows.map(row => row.item.label)
    }
    const viewResults = () => quickInput.accept(inspect().indexOf('View Retained Results'))
    const slot = controller.bindEditor(editor)
    slot.setVisible(true)
    expect(controller.runOptions(tab)).toEqual({ enabled: true, schema: false })
    expect(controller.inspect(tab)).toBe(false)
    publish(run)
    await tick()
    expect(inspect()).toEqual(['Ran 2 minutes ago', 'View Retained Results'])
    await tick(45_000)
    // Accepting also queues the delayed clock refresh. The action must survive the repaint.
    quickInput.accept(1)
    expect(openGrid).toHaveBeenCalledWith(tab, 'one', expect.any(Function))
    await tick()
    expect(openGrid.mock.calls[0][2]()).toBe(true)
    expect(inspect()[0]).toBe('Ran 3 minutes ago')
    quickInput.hide('cancel')
    expect(openGrid).toHaveBeenCalledTimes(1)
    observer = () => publish({ ...run, queryId: 'replacement' })
    viewResults()
    expect(openGrid).toHaveBeenCalledTimes(1)
    await tick()
    inspect()
    publish({ ...run, grid: undefined })
    expect(quickInput.visible).toBe(false)
    await tick()
    expect(inspect()).toEqual(['Ran 3 minutes ago'])
    quickInput.hide('cancel')
    values = settings({ ...off, 'textEditor.queryHints.viewResults.mode': 'always', 'textEditor.queryHints.viewResults.includeBatch': true })
    const pair: QueryRunEvidence = { ...run, kind: 'batch', grid: undefined, span: { start: 0, end },
      parts: [{ ...run, span: { start: 0, end: 9 }, kind: 'select', index: 0 }, { ...run, kind: 'select', index: 1 }] }
    publish(pair)
    await tick()
    const batchPicker = () => {
      quickInput.accept(inspect().indexOf('Batch · View Retained Results (2)'))
      expect(quickInput.getSnapshot().rows.map(row => row.item.label)).toEqual(['Result 1', 'Result 2'])
    }
    observer = undefined
    batchPicker()
    quickInput.accept(1)
    expect(openGrid).toHaveBeenLastCalledWith(tab, 'one', expect.any(Function), 1)
    const calls = openGrid.mock.calls.length
    await tick()
    batchPicker()
    publish({ ...pair, parts: [] })
    expect(quickInput.visible).toBe(false)
    expect(openGrid).toHaveBeenCalledTimes(calls)
    values = settings({ ...off, 'textEditor.queryHints.lastRun.mode': 'always',
      'textEditor.queryHints.viewResults.mode': 'always', 'textEditor.queryHints.typingPause': 100 })
    publish({ ...run, grid: undefined })
    await tick()
    controller.toggleMute(tab)
    expect(controller.inspect(tab)).toBe(false)
    expect(controller.runOptions(tab).enabled).toBe(false)
    expect(runs.optionsChanged).toHaveBeenCalledWith(tab)
    controller.toggleMute(tab)
    controller.setMode(tab, 'lastRun', 'onDemand')
    await tick()
    expect(controller.inspect(tab)).toBe(false)
    controller.toggleReveal(tab)
    await tick()
    expect(inspect()).toEqual(['Ran 3 minutes ago'])
    slot.setVisible(false)
    expect(quickInput.visible).toBe(false)
    slot.setVisible(true)
    observer = undefined
    controller.setMode(tab, 'lastRun', 'inherit')
    values = settings({ ...off, 'environment.queryHistory.enabled': true, 'textEditor.queryHints.viewHistory.mode': 'always',
      'textEditor.queryHints.viewPlan.mode': 'always', 'textEditor.queryHints.lastRun.mode': 'always' })
    publish({ ...run, historyId: 'hidden', plans: [plan], completedAt: Date.now() - 59_000 })
    await tick()
    observer = () => editor.setPosition({ lineNumber: 2, column: 5 })
    quickInput.accept(inspect().indexOf('View in Query History'))
    expect(openHistory).not.toHaveBeenCalled()
    await tick()
    observer = undefined
    const read = deferred<void>()
    openHistory.mockImplementationOnce(async (_id, _query, allowed) => {
      await read.promise
      return allowed()
    })
    quickInput.accept(inspect().indexOf('View in Query History'))
    expect(openHistory).toHaveBeenCalledWith(tab, 'one', expect.any(Function))
    await tick(1_000)
    expect(inspect()).toContain('Ran 1 minute ago')
    quickInput.hide('cancel')
    read.resolve()
    await expect(openHistory.mock.results[0].value).resolves.toBe(true)
    const historyAllowed = openHistory.mock.calls[0][2]
    editor.setPosition({ lineNumber: 2, column: 6 })
    editor.setPosition({ lineNumber: 2, column: 5 })
    await tick()
    expect(historyAllowed()).toBe(false)
    quickInput.accept(inspect().indexOf('View Actual Plan · Batch 1, iteration 1'))
    expect(openPlan).toHaveBeenCalledWith(tab, 'one', plan.id, expect.any(Function))
    expect(controller.setMode(tab, 'viewJob', 'always')).toBe(false)
    expect(controller.setMode(tab, 'viewPlan', 'always')).toBe(true)
    expect(openJobPlan).not.toHaveBeenCalled()
    slot.setVisible(false)
    doc.provider = 'bigquery'
    values = settings({ ...off, 'textEditor.queryHints.viewJob.mode': 'always' })
    observer = undefined
    publish({ ...run, provider: 'bigquery', job })
    slot.setVisible(true)
    await tick()
    expect(inspect()).toEqual(['View BigQuery Job'])
    openJob.mockResolvedValueOnce(false)
    quickInput.accept(0)
    expect(openJob).toHaveBeenCalledWith(tab, 'one', expect.any(Function))
    const permitted = openJob.mock.calls[0][2]
    expect(permitted()).toBe(true)
    // A pending job may park this editor to navigate. A failure must not interrupt a different tab.
    activeId = 'other'
    slot.setVisible(false)
    expect(permitted()).toBe(true)
    await tick()
    expect(notify).not.toHaveBeenCalled()
    activeId = tab
    slot.setVisible(true)
    await tick()
    inspect()
    quickInput.accept(0)
    controller.setMode(tab, 'viewJob', 'off')
    expect(openJob.mock.calls[1][2]()).toBe(false)
    expect(controller.runOptions(tab).enabled).toBe(false)
    expect(controller.setMode(tab, 'viewPlan', 'always')).toBe(true)
    expect(controller.runOptions(tab).enabled).toBe(true)
    publish({ ...run, provider: 'bigquery', job, planStatement: 'SELECT' })
    await tick()
    expect(inspect()).toEqual(['Check BigQuery Plan'])
    expect(openJobPlan).not.toHaveBeenCalled()
    observer = () => { activeId = 'another' }
    quickInput.accept(0)
    expect(openJobPlan).not.toHaveBeenCalled()
    activeId = tab
    observer = undefined
    inspect()
    quickInput.accept(0)
    expect(openJobPlan).toHaveBeenCalledWith(tab, 'one', expect.any(Function))
    expect(openPlan).toHaveBeenCalledTimes(1)
    expect(openJobPlan.mock.calls[0][2]()).toBe(true)
    slot.setVisible(false)
    expect(openJobPlan.mock.calls[0][2]()).toBe(false)
    slot.setVisible(true)
    await tick()
    // When two clicks overlap only the latest can report the lookup outcome.
    notify.mockClear()
    openJobPlan.mockResolvedValueOnce(false)
    inspect()
    quickInput.accept(0)
    inspect()
    quickInput.accept(0)
    expect(openJobPlan.mock.calls[1][2]()).toBe(false)
    expect(openJobPlan.mock.calls[2][2]()).toBe(true)
    await tick()
    expect(notify).not.toHaveBeenCalled()
    // The plan service owns availability feedback, including dismissal of an inactive plan tab.
    openJobPlan.mockResolvedValueOnce(false)
    inspect()
    quickInput.accept(0)
    await tick()
    expect(notify).not.toHaveBeenCalled()

    // A relative-time tick repaints the surrounding labels but does not change the approved plan.
    controller.setMode(tab, 'lastRun', 'always')
    await tick()
    quickInput.accept(inspect().indexOf('Check BigQuery Plan'))
    const allowed = openJobPlan.mock.calls[4][2]
    expect(allowed()).toBe(true)
    await tick(61_000)
    expect(allowed()).toBe(true)
    const original = editor.getPosition()!
    editor.setPosition({ lineNumber: 2, column: 2 })
    expect(allowed()).toBe(false)
    editor.setPosition(original)
    expect(allowed()).toBe(false)
    await tick()
    quickInput.accept(inspect().indexOf('Check BigQuery Plan'))
    controller.toggleMute(tab)
    expect(openJobPlan.mock.calls[5][2]()).toBe(false)

    controller.toggleMute(tab)
    await tick()
    // An independent run hint keeps the receipt. Restoring this hint must still require a new click.
    quickInput.accept(inspect().indexOf('Check BigQuery Plan'))
    const beforeOverride = openJobPlan.mock.calls.at(-1)![2]
    controller.setMode(tab, 'viewJob', 'always')
    expect(beforeOverride()).toBe(true)
    controller.setMode(tab, 'viewPlan', 'off')
    controller.setMode(tab, 'viewPlan', 'always')
    expect(beforeOverride()).toBe(false)

    // An earlier details or history reply must not switch tabs and cancel a later plan click.
    values = settings({ ...off, 'environment.queryHistory.enabled': true, 'textEditor.queryHints.viewHistory.mode': 'always' })
    controller.setMode(tab, 'viewJob', 'always')
    publish({ ...run, provider: 'bigquery', job, planStatement: 'SELECT', historyId: 'stored' })
    await tick()
    for (const [label, open] of [['View BigQuery Job', openJob], ['View in Query History', openHistory]] as const) {
      for (const order of [[label, 'Check BigQuery Plan'], ['Check BigQuery Plan', label]]) {
        const navigated: string[] = []
        const reply = (name: string) => async (_id: unknown, _query: unknown, allowed: () => boolean) => {
          await Promise.resolve() // Both clicks dispatch before the first response arrives.
          if (!allowed()) return false
          navigated.push(name)
          return true
        }
        open.mockImplementationOnce(reply(label))
        openJobPlan.mockImplementationOnce(reply('Check BigQuery Plan'))
        for (const name of order) quickInput.accept(inspect().indexOf(name))
        await tick()
        expect(navigated).toEqual([order[1]])
        expect(notify).not.toHaveBeenCalled()
      }
    }
    expect(queryHints).not.toHaveBeenCalled()
    controller.dispose()
    expect(listeners.size).toBe(0)
  })
})
