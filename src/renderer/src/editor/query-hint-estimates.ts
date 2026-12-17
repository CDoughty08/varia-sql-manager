import { formatBytes, formatDollars } from '../../../shared/bigquery/cost'
import { gibibytes, type BigQueryEstimateField, type IncompleteReason } from '../../../shared/bigquery/dry-run'
import { scanGoogleSql } from '../../../shared/googlesql/lexer'
import type { QueryHintsResult } from '../../../shared/query-hints/ipc'
import { showsHint, type HintView } from '../../../shared/query-hints/visibility'
import type { SettingsValues } from '../../../shared/settings/catalog'
import type { BigQueryEstimateEvidence } from '../services/bigquery-estimate-evidence'
import type { QueryHintLabel } from './query-hint-layout'
import { mergeOutputSchema } from './query-hint-output-schema'

type Span = { start: number, end: number }
type CostHint = 'scanBytes' | 'scanCost' | 'estimateDetails'
type Unit = SettingsValues['textEditor.queryHints.scanBytes.unit']
const units = { mib: [2 ** 20, 'MiB'], gib: [2 ** 30, 'GiB'], tib: [2 ** 40, 'TiB'] } as const
const reason: Record<IncompleteReason, string> = {
  lowerBound: 'Lower bound. The query may process more data.',
  zeroBytes: 'A zero estimate may reflect metadata or restricted visibility.',
  unknown: 'BigQuery could not estimate this query accurately.',
  script: 'The estimate covers only part of the script.'
}
function size(bytes: number, unit: Unit) {
  if (unit === 'auto') return formatBytes(bytes)
  if (unit === 'bytes') return bytes.toLocaleString('en-US') + (bytes === 1 ? ' byte' : ' bytes')
  const [divisor, suffix] = units[unit]
  const value = bytes / divisor
  return (value > 0 && value < 0.01 ? '< 0.01' : value.toLocaleString('en-US', { maximumFractionDigits: 2 })) + ' ' + suffix
}

const covered = (span: BigQueryEstimateEvidence['span'], statement: Span) =>
  span.start <= statement.start && (statement.end <= span.end || statement.end === span.terminatorEnd)

/** The evidence owns the exact dry-run envelope. Only trivia and a terminating semicolon may lie
 * between its boundary and the single returned SELECT. Never search the editor for equivalent SQL. */
export function estimateStatement(facts: QueryHintsResult, span: BigQueryEstimateEvidence['span'], sql: string) {
  if (facts.provider !== 'bigquery' || span.start < 0 || span.end > sql.length || span.start >= span.end) return
  const statements = facts.items.filter(item => item.kind === 'scope' && item.parent === undefined &&
    item.span.start < span.end && span.start < item.span.end)
  if (statements.length !== 1) return
  const root = statements[0]
  if (root.kind !== 'scope' || !root.returnsRows || !covered(span, root.span)) return
  const trivia = (s: string, terminator: boolean) => {
    for (const token of scanGoogleSql(s)) {
      if (token.kind === 'whitespace' || token.kind === 'comment' && !(token.open && s[token.start] === '/')) continue
      if (!terminator || token.kind !== 'punctuation' || s[token.start] !== ';') return false
      terminator = false
    }
    return true
  }
  return trivia(sql.slice(span.start, root.span.start), false) && trivia(sql.slice(root.span.end, span.end), true) ? root : undefined
}

// Mirror GoogleSqlQueryHintTypes.Display. Compare types before applying the user's display depth
// in projectionLabels. Never pass a partially expanded record off as the complete type.
function fieldType(field: BigQueryEstimateField): string {
  let count = 0, label = ''
  function append(item: BigQueryEstimateField, depth: number): boolean {
    const repeated = item.mode === 'REPEATED'
    if (repeated) { depth++; count++; label += 'ARRAY<' }
    if (++count > 48 || depth > 8 || label.length > 192) return false
    label += item.type
    if (item.fields) {
      label += '<'
      for (const [index, child] of item.fields.entries()) {
        if (index) label += ', '
        if (!append(child, depth + 1)) return false
      }
      label += '>'
    }
    if (repeated) label += '>'
    return true
  }
  if (append(field, 0) && label.length <= 192) return label
  return field.mode === 'REPEATED' ? `ARRAY<${field.type}>` : field.type
}

export function estimateOverlay(facts: QueryHintsResult, scope: number, evidence: BigQueryEstimateEvidence) {
  const fields = evidence.schema
  if (!fields?.length || evidence.faked || evidence.incomplete === 'script') return
  const roots = facts.items.filter(item => item.kind === 'scope' && item.parent === undefined &&
    item.span.start < evidence.span.end && evidence.span.start < item.span.end)
  const statement = roots[0]
  if (roots.length !== 1 || statement.id !== scope || !covered(evidence.span, statement.span)) return
  const columns = facts.items.flatMap(item => {
    if (item.kind !== 'output' || item.scope !== scope || !item.ordinal) return []
    const field = fields[item.ordinal - 1]
    if (!field) return []
    return [{ ordinal: item.ordinal, span: item.span, name: field.name, type: { base: fieldType(field) },
      nullable: field.mode === 'REPEATED' ? undefined : field.mode === 'NULLABLE' }]
  })
  if (columns.length !== fields.length) return
  return mergeOutputSchema(facts, { provider: 'bigquery', version: facts.version, statement: statement.span, columns, evidence: 'estimated' })
}

export interface EstimatePresentation {
  settings: SettingsValues
  view: HintView
  span: Span
  anchor: { lineNumber: number, column: number }
  current: boolean
  selections: readonly Span[]
  thresholdGiB: number
  inspect(details: readonly string[]): number
}

/** Each hint builds its own evidence and accessible label. The details action has no access to raw errors,
 * SQL, credentials, signatures, schema or a cost value that failed its individual visibility checks. */
export function estimateLabels(evidence: BigQueryEstimateEvidence, context: EstimatePresentation): QueryHintLabel[] {
  const { settings, view, anchor, current, span, selections } = context
  if (view.provider !== 'bigquery' || !settings['textEditor.googleSql.dryRunDiagnostics'] || evidence.incomplete === 'script') return []
  const labels: QueryHintLabel[] = []
  const bytes = evidence.faked ? undefined : evidence.bytesProcessed
  const partial = !!evidence.incomplete || bytes === undefined
  const threshold = gibibytes(context.thresholdGiB)
  const above = bytes !== undefined && threshold !== undefined && bytes > threshold
  const site = { smart: true, current, hasSelection: selections.some(s => s.start < s.end),
    selected: selections.some(s => s.start < s.end && span.start < s.end && s.start < span.end) }
  const visible = (id: CostHint) => (!partial || settings[`textEditor.queryHints.${id}.incomplete`]) &&
    (!settings[`textEditor.queryHints.${id}.thresholdOnly`] || above) && showsHint(settings, id, view, site)
  const detail = (id: CostHint) => settings[`textEditor.queryHints.${id}.detail`] === 'detailed'
  const full = settings['textEditor.queryHints.appearance.statementDensity'] === 'full'
  // Rounding to two decimals can increase the displayed minimum. Never promise a rounded-up
  // number of bytes or a minimum bill at the illustrative on-demand rate.
  const qualify = (value: string) => (evidence.incomplete === 'lowerBound'
    ? value.startsWith('<') ? 'Lower bound · ' : 'Lower bound ≈ '
    : partial ? 'Incomplete · ' : 'Estimated ') + value
  const source = evidence.kind === 'document' ? 'Document dry run' : evidence.kind === 'statement' ? 'Statement dry run' : 'Execution estimate'
  const explanation = evidence.faked ? 'The emulator did not provide a real estimate.' : bytes === undefined
    ? 'No scan estimate was reported.' : evidence.incomplete ? reason[evidence.incomplete] : 'The amount processed can change before execution.'
  const add = (id: CostHint, label: string, note: string, action?: number) => {
    labels.push({ kind: id, statement: true, line: anchor.lineNumber, column: anchor.column, label, evidence: note, action,
      icon: action !== undefined && settings['textEditor.queryHints.appearance.icons'] ? 'info' : undefined,
      priority: settings[`textEditor.queryHints.${id}.priority`] })
  }
  const details = [source, explanation]
  if (bytes !== undefined && visible('scanBytes')) {
    const value = size(bytes, settings['textEditor.queryHints.scanBytes.unit'])
    const label = qualify(value) + (full || detail('scanBytes') ? ' scanned' : '')
    details.push(label)
    add('scanBytes', label, source + ' · ' + explanation)
  }
  if (bytes !== undefined && settings['queryExecution.bigQuery.showCost'] !== 'bytes' && visible('scanCost')) {
    const label = qualify(formatDollars(bytes)) + (full || detail('scanCost') ? ' on demand' : '')
    const note = 'US on-demand pricing. Actual billing depends on location, discounts and capacity.'
    details.push(label, note)
    add('scanCost', label, note + ' ' + explanation)
  }
  if (visible('estimateDetails')) add('estimateDetails', detail('estimateDetails') || full ? 'View estimate details' : 'View estimate',
    source + ' · ' + explanation, context.inspect(details))
  return labels
}
