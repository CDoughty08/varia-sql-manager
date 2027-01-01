import { z } from 'zod'
import { jobIdSchema } from '../bigquery/jobs'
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
const maxParts = 16
const resultId = z.number().int().min(1).max(0xffffffff)
const batchNumber = z.number().int().min(1).max(maxParts)
const columns = z.array(column).min(1).max(maxColumns)
const resultPart = z.object({
  start: z.number().int().nonnegative(), end: z.number().int().positive(),
  index: z.number().int().min(0).max(maxParts - 1), batchNumber, resultId,
  width: z.number().int().min(1).max(maxColumns), schema: columns.optional(), jobId: jobIdSchema.optional(),
  totalVerified: z.literal(true).optional()
}).strict()
export const queryRunProofSchema = z.object({
  queryId: z.uuid(), session: z.enum(['initial', 'fresh', 'reuse']), contextEpoch: z.uuid(),
  kind: z.enum(['select', 'dml', 'batch', 'session']), start: z.number().int().nonnegative(), end: z.number().int().positive(),
  resultId: resultId.optional(), schema: columns.optional(),
  batches: batchNumber.optional(), parts: z.array(resultPart).min(1).max(maxParts).optional(),
  jobVerified: z.literal(true).optional(), totalVerified: z.literal(true).optional(), columnsTruncated: z.literal(true).optional()
}).strict()
export type QueryRunProof = z.infer<typeof queryRunProofSchema>

/** Discard a malformed optional observation without losing a user's successful result or handles. */
export function validatedRunProof(value: unknown, request: Pick<QueryOptions, 'runHints' | 'queryId'> & {
  length: number; provider?: ProviderId
}): QueryRunProof | undefined {
  if (!request.runHints || (Array.isArray((value as QueryRunProof)?.schema) && (value as QueryRunProof).schema!.length > maxColumns)) return
  const raw = (value as QueryRunProof)?.parts
  if (Array.isArray(raw) && (raw.length > maxParts ||
    raw.reduce((sum, part) => sum + (Array.isArray(part?.schema) ? part.schema.length : 0), 0) > maxColumns)) return
  const parsed = queryRunProofSchema.safeParse(value)
  if (!parsed.success) return
  const data = parsed.data
  const invalidColumn = (field: z.infer<typeof column>, i: number) =>
    field.ordinal !== i + 1 || !!field.type && !observedType(field.type, request.provider)
  if (data.queryId !== request.queryId || data.session !== request.runHints.session || data.end <= data.start || data.end > request.length
    || (request.runHints.session === 'reuse' && data.contextEpoch !== request.runHints.contextEpoch)
    || (data.kind === 'session' && (request.provider !== 'sqlserver' || data.start !== 0 || data.end !== request.length))
    || (data.resultId !== undefined && data.kind !== 'select')
    || ((data.totalVerified || data.columnsTruncated) && (request.provider !== 'bigquery' || data.resultId === undefined))
    || (data.columnsTruncated && data.schema)
    || (request.provider === 'sqlserver' && (data.jobVerified || data.session === 'fresh'))
    || (data.schema && (!request.runHints.schema || data.resultId === undefined || data.schema.some(invalidColumn)))) return
  if (data.kind !== 'batch') return !data.parts && !data.batches ? data : undefined
  if (!data.batches || (request.provider === 'bigquery' && !data.jobVerified) || (data.jobVerified && data.batches !== 1)) return
  const parts = data.parts ?? []
  let end = data.start, batch = 1
  const results = new Set<number>(), positions = new Set<number>(), jobs = new Set<string>()
  for (const [i, part] of parts.entries()) {
    if (part.start < end || part.end <= part.start || part.end > data.end || part.batchNumber < batch || part.batchNumber > data.batches
      || positions.has(part.index) || part.index >= parts.length || results.has(part.resultId)
      || (data.jobVerified ? !part.jobId || jobs.has(part.jobId) : part.jobId !== undefined || i !== part.index)
      || (part.totalVerified && (request.provider !== 'bigquery' || !part.jobId))
      || part.schema && (!request.runHints.schema || part.schema.length !== part.width || part.schema.some(invalidColumn))) return
    end = part.end
    batch = part.batchNumber
    results.add(part.resultId)
    positions.add(part.index)
    if (part.jobId) jobs.add(part.jobId)
  }
  return !parts.length || end === data.end && batch === data.batches ? data : undefined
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
