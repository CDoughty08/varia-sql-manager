import { observedType } from '../../../shared/query-hints/run-evidence'
import type { QueryHintsResult } from '../../../shared/query-hints/ipc'
import { resolveHintMode, showsHint, type HintView } from '../../../shared/query-hints/visibility'
import type { SettingsValues } from '../../../shared/settings/catalog'
import { formatCount, formatDuration, plural } from '../results/status'
import type { QueryRunEvidence, RunPart } from '../services/query-run-evidence'
import type { QueryHintLabel } from './query-hint-layout'
import { mergeOutputSchema } from './query-hint-output-schema'

const runHints = ['lastRun', 'duration', 'rowCount', 'viewResults', 'viewHistory', 'viewPlan', 'viewJob'] as const
type RunHint = typeof runHints[number]
export const isRunHint = (id: string): id is RunHint => runHints.some(key => key === id)

/** A completed execution cannot be recovered by revealing hints later. On-demand hints may use this
 * ordinary run, but never request a new analysis or provider call to fill in missing run data. */
export function runOptions(values: SettingsValues, view: HintView) {
  const allowed = (id: RunHint | 'outputType' | 'nullability') => resolveHintMode(values, id, view).mode !== 'off'
  const schema = values['textEditor.queryHints.resultSchema'] && (allowed('outputType') || allowed('nullability'))
  const counts = values['textEditor.queryHints.rowCount.returned'] || values['textEditor.queryHints.rowCount.affected']
  // SQL Server plans use the retained plan links below. Only BigQuery needs a receipt for a plan lookup.
  return { enabled: schema || runHints.some(id => (id !== 'viewPlan' || view.provider === 'bigquery') && (id !== 'rowCount' || counts) &&
    (id !== 'viewHistory' || values['environment.queryHistory.enabled']) && allowed(id)), schema }
}

export function runLinks(values: SettingsValues, view: HintView) {
  const history = values['environment.queryHistory.enabled'] && resolveHintMode(values, 'viewHistory', view).mode !== 'off'
  const plans = view.provider === 'sqlserver' && resolveHintMode(values, 'viewPlan', view).mode !== 'off'
  const kind = values['textEditor.queryHints.viewPlan.kind']
  return { history, historyBatch: history && values['textEditor.queryHints.viewHistory.includeBatch'],
    actual: plans && kind !== 'estimated', estimated: plans && kind !== 'actual' }
}

/** The run owner already checked the model, dispatch and generation. A matching row count or result
 * handle cannot substitute for matching the exact statement and every output in its original order. */
export function runOverlay(facts: QueryHintsResult, run: QueryRunEvidence) {
  if (run.provider !== facts.provider) return
  if (run.kind !== 'batch') return statementOverlay(facts, run)
  const entries = run.parts?.flatMap(part => [...(statementOverlay(facts, part) ?? [])])
  return entries?.length ? new Map(entries) : undefined
}

function statementOverlay(facts: QueryHintsResult, run: QueryRunEvidence | RunPart) {
  const fields = run.schema
  if (run.kind !== 'select' || facts.provider !== run.provider || !fields?.length) return
  const root = facts.items.find(item => item.kind === 'scope' && item.parent === undefined && item.returnsRows &&
    item.span.start === run.span.start && (item.span.end === run.span.end || item.span.end === run.schemaEnd))
  if (!root) return
  const columns = facts.items.flatMap(item => {
    if (item.kind !== 'output' || item.scope !== root.id || !item.ordinal) return []
    const field = fields[item.ordinal - 1]
    return field ? [{ ordinal: item.ordinal, span: item.span, name: field.name, type: observedType(field.type, run.provider), nullable: field.nullable }] : []
  })
  if (columns.length !== fields.length) return
  return mergeOutputSchema(facts, { provider: run.provider, version: facts.version, statement: root.span, columns, evidence: 'observed' })
}

type Span = { start: number, end: number }
interface RunPresentation {
  settings: SettingsValues
  view: HintView
  anchor: { lineNumber: number, column: number }
  length: number
  after?: string
  afterAt?(offset: number): string | undefined
  caret: number
  selections: readonly Span[]
  positionAt?(offset: number): { lineNumber: number; column: number }
  action(id: 'viewResults' | 'viewJob' | 'viewPlan' | 'viewHistory', target?: number | string): number
  refresh?(delay: number): void
}

function relativeTime(when: number, refresh?: RunPresentation['refresh']) {
  const elapsed = Math.max(0, Date.now() - when)
  const [size, unit] = elapsed < 3_600_000 ? [60_000, 'minute'] : elapsed < 86_400_000 ? [3_600_000, 'hour'] : [86_400_000, 'day']
  const count = Math.floor(elapsed / size)
  refresh?.(size - elapsed % size)
  return count ? `${count} ${plural(count, unit)} ago` : 'just now'
}

const valid = (value?: number): value is number => value !== undefined && Number.isSafeInteger(value) && value >= 0
const rows = (count: number) => formatCount(count) + ' ' + plural(count, 'row')

export function runLabels(run: QueryRunEvidence, context: RunPresentation): QueryHintLabel[] {
  const labels = sliceLabels(run, context)
  if (run.kind === 'batch' && context.positionAt && run.span.end <= context.length) {
    const parts = run.parts ?? []
    for (const [i, part] of parts.entries()) {
      labels.push(...sliceLabels(part, { ...context, anchor: context.positionAt(part.span.start) }, parts[i + 1]?.span.start))
    }
  }
  return labels
}

export function batchResults(run: QueryRunEvidence, settings: SettingsValues) {
  return run.parts?.filter(part => part.grid && (!part.truncated || settings['textEditor.queryHints.viewResults.truncated'])) ?? []
}

function sliceLabels(run: QueryRunEvidence | RunPart, context: RunPresentation, nextStart?: number): QueryHintLabel[] {
  const { settings, view, anchor, selections, caret, length } = context
  const index = 'index' in run ? run.index : undefined
  const batch = run.kind === 'batch'
  const prefix = batch ? run.provider === 'bigquery' ? 'Script · ' : 'Batch · ' : index === undefined ? '' : 'Result ' + (index + 1) + ' · '
  const { start, end } = run.span
  if (view.provider !== run.provider || start < 0 || start >= end || end > length) return []
  // At a line break or delimiter the caret still belongs to this statement. An immediately
  // adjacent statement claiming the same offset takes precedence.
  const boundary = end === length || (context.afterAt ? /[\s;]/.test(context.afterAt(end) ?? '')
    : index !== undefined && nextStart !== undefined ? nextStart > end : /[\s;]/.test(context.after ?? ''))
  const site = {
    smart: true, current: start <= caret && (caret < end || caret === end && boundary && caret !== nextStart),
    hasSelection: selections.some(s => s.start < s.end),
    selected: selections.some(s => s.start < s.end && start < s.end && s.start < end)
  }
  const visible = (id: RunHint) => showsHint(settings, id, view, site) &&
    (id === 'viewJob' ? index === undefined || settings['textEditor.queryHints.viewJob.children']
      : id === 'viewPlan' || !batch || settings[`textEditor.queryHints.${id}.includeBatch`])
  const detailed = (id: RunHint) => settings['textEditor.queryHints.appearance.statementDensity'] === 'full' ||
    settings[`textEditor.queryHints.${id}.detail`] === 'detailed'
  const labels: QueryHintLabel[] = []
  const add = (id: RunHint, label: string, evidence: string, snapshot?: string) => {
    const action = id === 'viewResults' || id === 'viewJob' ? context.action(id, index)
      : id === 'viewHistory' || id === 'viewPlan' ? context.action(id, snapshot) : undefined
    labels.push({ kind: id, statement: true, line: anchor.lineNumber, column: anchor.column, label: prefix + label, evidence: prefix + evidence, action,
      icon: action !== undefined && settings['textEditor.queryHints.appearance.icons'] ? id === 'viewResults' ? 'output'
        : id === 'viewPlan' ? 'graph' : 'history' : undefined,
      priority: settings[`textEditor.queryHints.${id}.priority`] })
  }
  if ('completedAt' in run && visible('lastRun') && valid(run.completedAt)) {
    const absolute = new Date(run.completedAt).toLocaleString('en-US')
    const time = settings['textEditor.queryHints.lastRun.relative'] ? relativeTime(run.completedAt, context.refresh) : absolute
    add('lastRun', (detailed('lastRun') ? 'Last completed ' : 'Ran ') + time, (batch ? 'Run completed ' : 'Statement completed ') + absolute)
  }
  if ('elapsedMs' in run && visible('duration') && valid(run.elapsedMs)) {
    const unit = settings['textEditor.queryHints.duration.unit']
    const duration = unit === 'ms' || unit === 'auto' && run.elapsedMs < 1000 ? formatCount(run.elapsedMs) + ' ms'
      : unit === 'seconds' ? (run.elapsedMs / 1000).toFixed(3) + ' s' : formatDuration(run.elapsedMs)
    add('duration', (detailed('duration') ? 'Elapsed ' : '') + duration, 'Elapsed time for this execution')
  }
  const truncation = run.truncated ? ' · truncated' : ''
  const limits = (run.columnsTruncated ? ' · columns omitted' : '') + (run.cellsTruncated ? ' · cell values shortened' : '')
  if (visible('rowCount') && (!run.truncated || settings['textEditor.queryHints.rowCount.truncated'])) {
    if (run.kind === 'dml' && settings['textEditor.queryHints.rowCount.affected'] && valid(run.affectedRows)) {
      add('rowCount', (detailed('rowCount') ? 'Reported ' : '') + rows(run.affectedRows) + ' affected',
        run.provider === 'bigquery' ? 'BigQuery reported this many rows affected by the statement.'
          : 'The SQL Server count can include changes made by triggers.')
    } else if ((run.kind === 'select' || batch) && settings['textEditor.queryHints.rowCount.returned']) {
      const details: string[] = []
      if (valid(run.returnedRows)) {
        const partialRows = run.truncated && run.returnedRows !== run.retainedRows
        details.push(rows(run.returnedRows) + (partialRows ? ' read' : ' returned'))
      }
      if (run.provider === 'bigquery' && valid(run.remoteRows) && (run.remoteRows !== run.returnedRows || detailed('rowCount'))) {
        details.push(rows(run.remoteRows) + ' in BigQuery')
      }
      if (valid(run.retainedRows) && (run.truncated || run.retainedRows !== run.returnedRows || detailed('rowCount'))) {
        details.push(rows(run.retainedRows) + ' retained at completion')
      }
      if (details.length) {
        const summary = details.join(' · ')
        add('rowCount', (detailed('rowCount') ? summary : details[0]) + truncation, summary + truncation + limits)
      }
    }
  }
  const resultsLabel = detailed('viewResults') ? 'View Retained Results' : 'View Results'
  if (run.kind === 'select' && run.grid && visible('viewResults') && (!run.truncated || settings['textEditor.queryHints.viewResults.truncated'])) {
    add('viewResults', resultsLabel + truncation,
      'Open the retained result grid' + truncation + limits)
  }
  if (run.kind === 'batch' && visible('viewResults')) {
    const count = batchResults(run, settings).length
    if (count) add('viewResults', resultsLabel + ' (' + count + ')', 'Choose a retained result grid')
  }
  if ('historyId' in run && run.historyId && run.kind !== 'estimate' && visible('viewHistory') && settings['environment.queryHistory.enabled']
    && (run.kind !== 'run' || settings['textEditor.queryHints.viewHistory.includeBatch'])) {
    const prefix = run.kind === 'run' ? 'Run · ' : ''
    add('viewHistory', prefix + (detailed('viewHistory') ? 'View in Query History' : 'View in History'),
      prefix + 'Open the saved Query History entry for this execution')
  }
  if (run.provider === 'sqlserver' && 'plans' in run && run.plans && visible('viewPlan')) {
    const filter = settings['textEditor.queryHints.viewPlan.kind']
    for (const plan of run.plans) {
      if (filter !== 'both' && filter !== plan.kind || (plan.kind === 'estimated') !== (run.kind === 'estimate')) continue
      const prefix = !plan.wholeRun || batch ? '' : plan.kind === 'estimated' ? 'Estimate · ' : 'Run · '
      const number = plan.wholeRun ? ' ' + (plan.index + 1) : ''
      const where = plan.wholeRun || detailed('viewPlan') ? ' · Batch ' + plan.batch + ', iteration ' + plan.iteration : ''
      const action = plan.kind === 'estimated' ? 'View Estimated Plan' : 'View Actual Plan'
      add('viewPlan', prefix + action + number + (detailed('viewPlan') ? where : ''),
        prefix + 'Open this retained ' + plan.kind + ' plan in Plan History' + where, plan.id)
    }
  }
  if (run.provider === 'bigquery' && run.job) {
    const id = run.job.jobId
    const suffix = ' · ' + (id.length <= 96 ? id : id.slice(0, 72) + '…' + id.slice(-16))
    if (visible('viewJob')) add('viewJob', (detailed('viewJob') ? 'View BigQuery Job' : 'View Job')
      + (settings['textEditor.queryHints.viewJob.showJobId'] ? suffix : ''), 'Open this execution in Job History')
    if (!batch && index === undefined && 'planStatement' in run && run.planStatement && visible('viewPlan'))
      add('viewPlan', (detailed('viewPlan') ? 'Check BigQuery Plan' : 'Check Plan')
        + (settings['textEditor.queryHints.viewPlan.showJobId'] ? suffix : ''), 'Fetch stages for this job if BigQuery recorded a plan')
  }
  return labels
}
