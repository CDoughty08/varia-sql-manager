import { z } from 'zod'
import { bigQueryDatasetSchema } from '../connections'
import { bigQueryFieldDepth, isBigQueryName } from './names'
import { formatBytes, formatDollars } from './cost'
import { bigQueryQueryParametersSchema, type BigQueryQueryParameter } from './parameters'
import { remoteDryRunSchema, type RemoteDryRun } from './remote-view'
import { lineMapSchema, maxStatementLineNumber, type LineMapSegment } from '../statement-scope'

/**
 * bigquery.dryRun (docs/bigquery.md, Cost): the free estimate a BigQuery query tab shows beside Execute, the prompts before
 * Execute, and the editor's dry-run diagnostics. BigQueryService.DryRunQueryAsync (C#) checks the same limits.
 */
export const dryRunLimits = { characters: 1_000_000, hintCharacters: 250_000 } as const

/** Why an estimate may be lower than what the query will process. */
export const incompleteReasons = ['script', 'lowerBound', 'unknown', 'zeroBytes'] as const
export type IncompleteReason = typeof incompleteReasons[number]

export type BigQueryHintRequest = 'estimate' | 'schema' | 'execute'
export interface BigQueryEstimateField {
  readonly name: string
  readonly type: string
  readonly mode: 'REQUIRED' | 'NULLABLE' | 'REPEATED'
  readonly fields?: readonly BigQueryEstimateField[]
}

/**
 * Editor text with the tab's dataset, or a results.remoteQuery request to estimate (docs/bigquery.md, Sort and filter in BigQuery).
 * `sessionId` is the tab's (query.execute's): when the tab already has a BigQuery session the text is dry-run in it, so its
 * temp tables and variables resolve. The backend never creates a session for an estimate.
 */
export type BigQueryDryRunRequest = { connectionId: string; sql: string; dataset?: string; noDefaultDataset?: true; sessionId?: string; lineMap?: LineMapSegment[]; startColumn?: number; parameters?: BigQueryQueryParameter[]; hintEvidence?: BigQueryHintRequest } | { connectionId: string; remote: RemoteDryRun }
export interface BigQueryDryRunResult {
  bytesProcessed: number
  incomplete?: IncompleteReason
  statementType?: string
  /** Emulator mode: the emulator does not dry-run, so the backend answers 0 bytes. */
  faked?: boolean
  /** A remote estimate whose result table expired: the figure is the original query's, run again with the clauses around it. */
  fallback?: true
  /** Optional, editor-only proof. A missing count is distinct from zero. Session retry is unrelated to remote fallback. */
  bytesPresent?: boolean
  sessionFallback?: true
  contextEpoch?: string
  inSession?: boolean
  schemaComplete?: boolean
  schema?: readonly BigQueryEstimateField[]
}

export const bigQueryDryRunRequestSchema = z.union([
  z.object({ connectionId: z.uuid(), sql: z.string().min(1).max(dryRunLimits.characters), dataset: bigQueryDatasetSchema.optional(), noDefaultDataset: z.literal(true).optional(), sessionId: z.uuid().optional(), lineMap: lineMapSchema.optional(), startColumn: z.number().int().min(1).max(maxStatementLineNumber).optional(), parameters: bigQueryQueryParametersSchema.optional(), hintEvidence: z.enum(['estimate', 'schema', 'execute']).optional() }).strict()
    .refine(p => !p.hintEvidence || p.sql.length <= dryRunLimits.hintCharacters && !p.parameters && (p.lineMap?.length ?? 0) <= 1)
    .refine(params => !(params.dataset !== undefined && params.noDefaultDataset), 'A dry run cannot name both a dataset and no default dataset.'),
  z.object({ connectionId: z.uuid(), remote: remoteDryRunSchema }).strict()
])
export const bigQueryDryRunResultSchema = z.object({
  bytesProcessed: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), incomplete: z.enum(incompleteReasons).optional(),
  statementType: z.string().max(64).regex(/^[A-Z_]+$/).optional(), faked: z.boolean().optional(), fallback: z.literal(true).optional()
}).strict()

const fieldTypes = new Set(['INT64', 'FLOAT64', 'BOOL', 'NUMERIC', 'BIGNUMERIC', 'STRING', 'BYTES', 'DATE', 'TIME', 'TIMESTAMP', 'DATETIME', 'GEOGRAPHY', 'JSON', 'INTERVAL', 'STRUCT'])

/** Match BigQueryService.EstimateSchema. Check depth and the aggregate budgets before descending. A bad
 *  field invalidates the whole optional projection, leaving a valid cost estimate usable. */
function validatedFields(value: unknown): readonly BigQueryEstimateField[] | undefined {
  let remaining = 1024, bytes = 256 * 1024
  function read(input: unknown, depth: number): readonly BigQueryEstimateField[] | undefined {
    if (depth > bigQueryFieldDepth || !Array.isArray(input) || !input.length || input.length > remaining) return
    remaining -= input.length
    const result: BigQueryEstimateField[] = []
    for (const field of input) {
      if (!field || typeof field !== 'object' || Array.isArray(field)) return
      const { name, type, mode, fields } = field as Record<string, unknown>
      if (typeof name !== 'string' || !isBigQueryName('column', name) || !name.trim() ||
        (bytes -= 96 + 6 * name.length) < 0 || typeof type !== 'string' || type.length > 16 || !fieldTypes.has(type) ||
        mode !== 'NULLABLE' && mode !== 'REQUIRED' && mode !== 'REPEATED') return
      if (Object.keys(field).length !== (type === 'STRUCT' ? 4 : 3)) return
      if (type === 'STRUCT') {
        const nested = read(fields, depth + 1)
        if (!nested) return
        result.push({ name, type, mode, fields: nested })
      } else {
        if (fields !== undefined) return
        result.push({ name, type, mode })
      }
    }
    return result
  }
  return read(value, 1)
}

const withEvidence = bigQueryDryRunResultSchema.extend({
  bytesPresent: z.boolean().optional().catch(undefined), sessionFallback: z.boolean().optional().catch(true),
  contextEpoch: z.string().max(64).regex(/^(?:[0-9a-f]{32}|[0-9a-f]{64})$/).optional().catch(undefined),
  inSession: z.boolean().optional().catch(undefined), schemaComplete: z.unknown().optional(), schema: z.unknown().optional()
})

/** Remote requests and ordinary estimates keep the original strict answer shape. Only validate a nested
 *  projection when requested and backed by a successful, attested single-query estimate. */
export function editorEstimateSchema(request: BigQueryHintRequest) {
  return withEvidence.transform(({ schema, schemaComplete, sessionFallback, ...answer }): BigQueryDryRunResult => {
    if (sessionFallback) return { ...answer, sessionFallback: true }
    if (request !== 'schema' || !answer.contextEpoch || answer.faked || answer.fallback || answer.statementType !== 'SELECT' || answer.incomplete === 'script') return answer
    const valid = schemaComplete === true ? validatedFields(schema) : undefined
    return valid ? { ...answer, schemaComplete: true, schema: valid } : { ...answer, schemaComplete: false }
  })
}

/** Why the figure may be low, for the incomplete-estimate prompt and the chip's tooltip. */
export const incompleteText: Readonly<Record<IncompleteReason, string>> = {
  script: 'This is a script: BigQuery estimates it only up to its first DDL or control statement (such as CREATE, DECLARE, IF or LOOP), so later statements are not counted.',
  lowerBound: 'BigQuery reports this estimate as a lower bound: the query may process more.',
  unknown: 'BigQuery could not estimate this query accurately.',
  zeroBytes: 'The query reads tables but the estimate is 0 bytes. That is right for an empty table, partitions the query skips or a count BigQuery answers from table metadata, but external tables and tables with row-level security also report no bytes before they run.'
}

/** "1.24 GiB · < $0.01", or bytes alone when prices are off (Query Execution › BigQuery › Cost › Show cost as). */
export function pricedBytes(bytes: number, prices: boolean): string { return prices ? `${formatBytes(bytes)} · ${formatDollars(bytes)}` : formatBytes(bytes) }

/** The bytes of a whole number of GiB (the Cost page's threshold and cap), or undefined for 0 (none). */
export function gibibytes(value: number): number | undefined { return value > 0 ? value * 2 ** 30 : undefined }

/**
 * BigQuery's position in a query error ("Unrecognized name: x at [5:7]"): its 1-based line and column, the last one in
 * the message (a nested error names the outer statement first). Undefined when the message has none.
 */
export function errorPosition(message: string): { line: number; column: number } | undefined {
  let found: { line: number; column: number } | undefined
  for (const match of message.matchAll(/\[(\d{1,7}):(\d{1,7})\]/g)) {
    const line = Number(match[1]), column = Number(match[2])
    if (line >= 1 && column >= 1) found = { line, column }
  }
  return found
}

export type CostPrompt = { readonly kind: 'threshold'; readonly bytes: number } | { readonly kind: 'incomplete'; readonly bytes: number; readonly reason: IncompleteReason }

export interface CostPromptRules {
  /** Ask above the threshold (Cost › Ask before running…), and not turned off for this connection. */
  readonly askAboveThreshold: boolean
  /** The threshold in bytes. */
  readonly thresholdBytes: number
  /** Cost › Warn about incomplete estimates (`incompleteEstimateWarning`). */
  readonly warnIncomplete: boolean
}

/**
 * Whether Execute asks before running, so a costly job never starts unseen: above the threshold, or when the estimate may be low and the user has
 * not turned that warning off. Above the threshold wins: its prompt already names the figure. A faked estimate (emulator)
 * never asks.
 */
export function costPrompt(estimate: BigQueryDryRunResult, rules: CostPromptRules): CostPrompt | undefined {
  if (estimate.faked) return undefined
  if (rules.askAboveThreshold && estimate.bytesProcessed > rules.thresholdBytes) return { kind: 'threshold', bytes: estimate.bytesProcessed }
  if (rules.warnIncomplete && estimate.incomplete) return { kind: 'incomplete', bytes: estimate.bytesProcessed, reason: estimate.incomplete }
  return undefined
}
