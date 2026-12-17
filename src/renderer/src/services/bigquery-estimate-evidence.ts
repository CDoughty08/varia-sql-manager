import type { editor } from 'monaco-editor'
import {
  dryRunLimits, editorEstimateSchema, type BigQueryDryRunResult, type BigQueryEstimateField, type BigQueryHintRequest, type IncompleteReason
} from '../../../shared/bigquery/dry-run'
import type { BigQueryQueryParameter } from '../../../shared/bigquery/parameters'
import type { ParameterProof } from '../bigquery/parameter-proof'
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

export interface EstimateBindings {
  readonly parameters?: BigQueryQueryParameter[]
  readonly proof?: ParameterProof
}

/** Only the binding owner can prove original ordinals. Verify each proved occurrence belongs to
 * this submitted SQL and typed payload. Never retain the bindings, names or signatures. */
export function estimateBindingsMatch(sql: string, line: number, column: number, built?: EstimateBindings, revision?: number, tokens = scanGoogleSql(sql)): boolean {
  const { parameters = [], proof } = built ?? {}
  if (proof && (revision === undefined || proof.revision !== revision)) return false
  // Identical text at another position can have different positional bindings in the same revision.
  if (parameters.length && (proof?.origin?.line !== line || proof.origin.column !== column)) return false
  const spans = new Map(proof?.slots.map(slot => [slot.start, slot]))
  if (spans.size !== (proof?.slots.length ?? 0)) return false
  const names = new Map<string, number>()
  let last = -1, position = 0
  for (const token of tokens) {
    const named = token.kind === 'parameter'
    if (token.kind === 'punctuation' && sql[token.start] === '@') return false
    if (!named && !(token.kind === 'punctuation' && sql[token.start] === '?')) continue
    const slot = spans.get(token.start)
    if (!slot || slot.end !== token.end || !Number.isSafeInteger(slot.ordinal) || slot.ordinal < 0) return false
    spans.delete(token.start)
    const param = parameters[named ? slot.ordinal : position]
    if (!param || param.type !== slot.type || !!param.isArray !== slot.array) return false
    if (named) {
      const name = sql.slice(token.start + 1, token.end).toLowerCase()
      if (position || param.name?.toLowerCase() !== name || slot.ordinal !== (names.get(name) ?? names.size)) return false
      names.set(name, slot.ordinal)
    } else {
      if (names.size || param.name !== undefined ||
        (position > 0 || line === 1 && column === 1) && slot.ordinal !== last + 1) return false
      last = slot.ordinal
      position++
    }
  }
  return !spans.size && names.size + position === parameters.length
}

export interface HintContext {
  readonly parameterRevision?: number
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
export function estimateSource(model: editor.ITextModel, sql: string, line: number, column: number, lineMap?: readonly LineMapSegment[]) {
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
  return { start, end }
}

export function estimateSpan(model: editor.ITextModel, sql: string, line: number, column: number, lineMap?: readonly LineMapSegment[],
  built?: EstimateBindings, revision?: number): BigQueryEstimateEvidence['span'] | undefined {
  const span = estimateSource(model, sql, line, column, lineMap)
  if (!span) return
  let first = true, finished = false
  const tokens = scanGoogleSql(sql)
  if (!estimateBindingsMatch(sql, line, column, built, revision, tokens)) return
  for (const token of tokens) {
    const char = sql[token.start]
    if (token.kind === 'whitespace' || token.kind === 'comment' && !(token.open && char === '/')) continue
    if (token.open || finished) return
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
  const { start, end } = span, text = model.getValue()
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
