import { z } from 'zod'
import type { QueryOptions, QueryResult } from '../contracts'
import type { ProviderId } from '../providers'
import type { QueryHintDataType } from './facts'

const guard = { guarded: z.literal(true).optional(), estimateEpoch: z.string().max(64).regex(/^(?:[0-9a-f]{32}|[0-9a-f]{64})$/).optional() }
export const queryRunHintsSchema = z.discriminatedUnion('session', [
  z.object({ session: z.literal('initial'), schema: z.boolean(), ...guard }).strict(),
  z.object({ session: z.literal('fresh'), schema: z.boolean(), ...guard }).strict(),
  z.object({ session: z.literal('reuse'), schema: z.boolean(), contextEpoch: z.uuid(), ...guard }).strict()
]).refine(value => !value.estimateEpoch || value.guarded)
export type QueryRunHints = z.infer<typeof queryRunHintsSchema>

const maxColumns = 256
const name = z.string().min(1).max(128).regex(/^[^\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]+$/u)
const scalar = /^(?:bit|tinyint|smallint|int|bigint|money|smallmoney|float|real|date|datetime|smalldatetime|uniqueidentifier|text|ntext|image|timestamp|sql_variant|BOOL|INT64|FLOAT64|NUMERIC|BIGNUMERIC|STRING|BYTES|DATE|DATETIME|TIME|TIMESTAMP|JSON|GEOGRAPHY)$/
export function observedType(type?: string, provider?: ProviderId): QueryHintDataType | undefined {
  // The sidecar uses canonical lowercase SQL Server and uppercase GoogleSQL spellings.
  if (!type || type.length > 40 || (provider === 'bigquery' && type !== type.toUpperCase())
    || (provider === 'sqlserver' && type !== type.toLowerCase())) return
  if (scalar.test(type)) return { base: type }
  const temporal = /^(datetimeoffset|time|datetime2)\(([0-7])\)$/.exec(type)
  if (temporal) return { base: temporal[1], scale: +temporal[2] }
  const numeric = /^(numeric|decimal)\(([1-9]\d?),(\d{1,2})\)$/.exec(type)
  if (numeric && +numeric[2] <= 38 && +numeric[3] <= +numeric[2]) return { base: numeric[1], precision: +numeric[2], scale: +numeric[3] }
  const sized = /^(n?(?:var)?char|(?:var)?binary)\((max|[1-9]\d{0,3})\)$/.exec(type)
  if (!sized) return
  const [, base, size] = sized, unicode = base.startsWith('n')
  if (size === 'max' ? base.includes('var') : +size <= (unicode ? 4000 : 8000))
    return { base, capacity: { size: size === 'max' ? 'max' : +size, unit: unicode ? 'utf16' : 'bytes' } }
}
const column = z.object({
  ordinal: z.number().int().min(1).max(maxColumns),
  name: name.optional(),
  type: z.string().min(1).max(40).refine(value => !!observedType(value)).optional(),
  nullable: z.boolean().optional()
}).strict()
export const queryRunProofSchema = z.object({
  queryId: z.uuid(), session: z.enum(['initial', 'fresh', 'reuse']), contextEpoch: z.uuid(),
  kind: z.enum(['select', 'dml']), start: z.number().int().nonnegative(), end: z.number().int().positive(),
  resultId: z.number().int().min(1).max(0xffffffff).optional(), schema: z.array(column).min(1).max(maxColumns).optional(),
  jobVerified: z.literal(true).optional(), totalVerified: z.literal(true).optional(), columnsTruncated: z.literal(true).optional()
}).strict()
export type QueryRunProof = z.infer<typeof queryRunProofSchema>

/** Discard a malformed optional observation without losing a user's successful result or handles. */
export function validatedRunProof(value: unknown, request: Pick<QueryOptions, 'runHints' | 'queryId'> & {
  length: number; provider?: ProviderId
}): QueryRunProof | undefined {
  if (!request.runHints || (Array.isArray((value as QueryRunProof)?.schema) && (value as QueryRunProof).schema!.length > maxColumns)) return
  const parsed = queryRunProofSchema.safeParse(value)
  if (!parsed.success) return
  const data = parsed.data
  if (data.queryId !== request.queryId || data.session !== request.runHints.session || data.end <= data.start || data.end > request.length
    || (request.runHints.session === 'reuse' && data.contextEpoch !== request.runHints.contextEpoch)
    || (data.resultId !== undefined && data.kind !== 'select')
    || ((data.totalVerified || data.columnsTruncated) && (request.provider !== 'bigquery' || data.resultId === undefined))
    || (data.columnsTruncated && data.schema)
    || (request.provider === 'sqlserver' && (data.jobVerified || data.session === 'fresh'))
    || (data.schema && (!request.runHints.schema || data.resultId === undefined || data.schema.some((item, i) =>
      item.ordinal !== i + 1 || (item.type && !observedType(item.type, request.provider)))))) return
  return data
}

export function validateRunResult(value: unknown, params: unknown): unknown {
  if (!value || typeof value !== 'object' || !('runProof' in value)) return value
  const { runProof, ...summary } = value as QueryResult
  const request = params as QueryOptions | undefined
  const checked = request?.runHints && typeof request.sql === 'string' && validatedRunProof(runProof, {
    runHints: request.runHints, queryId: request.queryId, length: request.sql.length,
    provider: request.dataset !== undefined || request.noDefaultDataset ? 'bigquery' : request.database !== undefined ? 'sqlserver' : undefined
  })
  return checked ? { ...summary, runProof: checked } : summary
}
