import type { editor } from 'monaco-editor'
import {
  dryRunLimits, editorEstimateSchema, type BigQueryDryRunResult, type BigQueryEstimateField, type BigQueryHintRequest, type IncompleteReason
} from '../../../shared/bigquery/dry-run'
import { scanGoogleSql } from '../../../shared/googlesql/lexer'
import { hintBoundary } from '../../../shared/query-hints/facts'
import type { LineMapSegment } from '../../../shared/statement-scope'
import type { QueryState } from './queries'

/** Only the immutable projection for the current editor can reach hints. There is no SQL, error text, tab id,
 *  parameter signature or provider session id in this value. */
export interface BigQueryEstimateEvidence {
  readonly id: number
  readonly kind: 'document' | 'statement' | 'execution'
  readonly span: { readonly start: number; readonly end: number; readonly terminatorEnd?: number }
  readonly contextEpoch: string
  readonly bytesProcessed?: number
  readonly incomplete?: IncompleteReason
  readonly faked?: true
  readonly schema?: readonly BigQueryEstimateField[]
}

export interface HintContext {
  readonly key: string
  readonly request: BigQueryHintRequest
  readonly fresh: boolean
  readonly session?: QueryState['bigQuerySession']
}

export interface EstimateTicket extends HintContext {
  readonly id: number
  readonly kind: BigQueryEstimateEvidence['kind']
  readonly span: BigQueryEstimateEvidence['span']
}

/** A model revision and offsets identify the exact text without copying it. Accept only a single contiguous
 *  segment, with no synthetic preamble. The backend independently checks for a single SELECT dry run. */
export function estimateSpan(model: editor.ITextModel, sql: string, line: number, column: number, lineMap?: readonly LineMapSegment[]): BigQueryEstimateEvidence['span'] | undefined {
  if (model.getValueLength() > dryRunLimits.hintCharacters || !sql || sql.length > dryRunLimits.hintCharacters ||
      line < 1 || line > model.getLineCount() || column < 1 || column > model.getLineMaxColumn(line)) return
  const start = model.getOffsetAt({ lineNumber: line, column }), end = start + sql.length
  const text = model.getValue()
  if (!hintBoundary(text, start) || !hintBoundary(text, end) || text.slice(start, end) !== sql) return
  if (lineMap?.length) {
    const segment = lineMap[0]
    if (lineMap.length !== 1 || segment.effectiveStartLine !== 1 || segment.sourceStartLine !== line ||
        (segment.sourceStartColumn ?? 1) !== column || segment.lineCount !== model.getPositionAt(end).lineNumber - line + 1) return
  }
  let first = true, finished = false
  for (const token of scanGoogleSql(sql)) {
    const char = sql[token.start]
    if (token.kind === 'whitespace' || token.kind === 'comment' && !(token.open && char === '/')) continue
    // Parameter-specific identity and remapping belong to the binding owner.
    if (token.open || token.kind === 'parameter' || token.kind === 'punctuation' && (char === '?' || char === '@') || finished) return
    if (first) {
      if (token.kind === 'punctuation' && char === '(') continue
      if (token.kind !== 'word' || !/^(SELECT|WITH|FROM)$/i.test(sql.slice(token.start, token.end))) return
      first = false
    }
    if (token.kind === 'punctuation' && char === ';') finished = true
  }
  if (first) return
  // A selection can stop just before the parser's closing semicolon. Prove it once
  // against the original model, keeping the exact dry-run range intact.
  const gap = !finished && /^[ \t\r\n]*;/.exec(text.slice(end))
  if (gap) {
    const at = end + gap[0].length - 1
    if (scanGoogleSql(text).some(token => token.start === at && token.kind === 'punctuation'))
      return { start, end, terminatorEnd: at + 1 }
  }
  return { start, end }
}

export function estimateEvidence(ticket: EstimateTicket, result: BigQueryDryRunResult): BigQueryEstimateEvidence | undefined {
  const parsed = editorEstimateSchema(ticket.request).safeParse(result)
  if (!parsed.success) return
  const answer = parsed.data
  if (!answer.contextEpoch || answer.contextEpoch.length !== (ticket.fresh ? 32 : 64) ||
      answer.inSession !== !!ticket.session || answer.sessionFallback || answer.fallback ||
      answer.incomplete === 'script' || !answer.faked && answer.statementType !== 'SELECT') return
  return {
    id: ticket.id, kind: ticket.kind, span: ticket.span, contextEpoch: answer.contextEpoch,
    ...answer.faked ? { faked: true } : answer.bytesPresent ? { bytesProcessed: answer.bytesProcessed } : {},
    ...answer.incomplete ? { incomplete: answer.incomplete } : {},
    ...answer.schema ? { schema: answer.schema } : {}
  }
}

/** The cost gate's cache is independent. It may outlive the evidence, including a temporary mute. */
export function costOnly({ bytesPresent: _count, sessionFallback: _retry, contextEpoch: _epoch, inSession: _session, schemaComplete: _complete, schema: _schema, ...estimate }: BigQueryDryRunResult): BigQueryDryRunResult {
  return estimate
}
