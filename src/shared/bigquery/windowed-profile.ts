// Opt-in Push-Down Quick Profiling on Windowed BigQuery Results (`bigquery.windowedProfile`, docs/bigquery.md):
// Two-step flow: dryRun: true returns the free byte estimate and skipped complex columns; dryRun: false executes the
// push-down profiling query against the unexpired destination table, capped at limits.profile.maxColumns (32) and
// pinned to the approved dry-run byte bound (approvedMaxBytesBilled).
// Complex BigQuery types (ARRAY, STRUCT, RECORD, JSON, GEOGRAPHY, REPEATED) run COUNTIF(col IS NULL) only.
import { z } from 'zod'
import { limits } from '../ipc/wire/protocol'
import { jobIdSchema, jobLocationSchema } from './jobs'

export const bigQueryWindowedProfileLimits = {
  maxColumns: limits.profile.maxColumns,
  valueChars: limits.profile.valueChars,
  columnNameChars: 300,
  columnTypeChars: 64,
  reasonChars: 160,
  maxCancelIds: 16
} as const

/** BigQuery minimum on-demand billing unit (10 MiB). */
export const BIGQUERY_MIN_BILLING_BYTES = 10 * 1024 * 1024

/** Computes the pinned `maximumBytesBilled` ceiling from a free dry-run estimate (+5% headroom, at least 10 MiB). */
export function computeApprovedMaxBytesBilled(estimatedBytes: number): number {
  const safe = Number.isFinite(estimatedBytes) ? Math.max(0, estimatedBytes) : 0
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(BIGQUERY_MIN_BILLING_BYTES, Math.ceil(safe * 1.05)))
}

/** Non-orderable / non-hashable BigQuery types where MIN, MAX, and APPROX_COUNT_DISTINCT are skipped. */
export const bigQueryNonProfileableStatsTypes: ReadonlySet<string> = new Set([
  'ARRAY', 'STRUCT', 'RECORD', 'JSON', 'GEOGRAPHY', 'RANGE', 'INTERVAL'
])

export function isBigQueryComplexStatsType(typeName: string): boolean {
  const upper = typeName.trim().toUpperCase()
  if (bigQueryNonProfileableStatsTypes.has(upper)) return true
  return upper.startsWith('ARRAY<') || upper.startsWith('STRUCT<') || upper.startsWith('RANGE<')
}

export const bigQueryWindowedProfileParamsSchema = z.object({
  connectionId: z.uuid(),
  requestId: z.uuid(),
  resultId: z.number().int().min(1).max(2 ** 31 - 1),
  generation: z.number().int().min(1).max(2 ** 31 - 1),
  columns: z.array(z.number().int().min(0).max(limits.page.maxColumns - 1)).min(1).max(bigQueryWindowedProfileLimits.maxColumns)
    .refine(cols => new Set(cols).size === cols.length, 'Each column index may be named once.').optional(),
  dryRun: z.boolean(),
  approvedMaxBytesBilled: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  timeoutSeconds: z.number().int().min(0).max(86_400).optional()
}).strict().refine(
  params => params.dryRun || params.approvedMaxBytesBilled !== undefined,
  'Billed windowed profile runs require approvedMaxBytesBilled from the dry-run estimate.'
)
export type BigQueryWindowedProfileParams = z.infer<typeof bigQueryWindowedProfileParamsSchema>

export const bigQueryWindowedProfileCancelSchema = z.object({
  requestIds: z.array(z.uuid()).min(1).max(bigQueryWindowedProfileLimits.maxCancelIds)
    .refine(ids => new Set(ids).size === ids.length, 'Duplicate request id.')
}).strict()
export type BigQueryWindowedProfileCancel = z.infer<typeof bigQueryWindowedProfileCancelSchema>

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)

export const bigQueryWindowedColumnProfileSchema = z.object({
  column: z.number().int().min(0).max(limits.page.maxColumns - 1),
  name: z.string().max(bigQueryWindowedProfileLimits.columnNameChars),
  type: z.string().max(bigQueryWindowedProfileLimits.columnTypeChars),
  nullCount: count,
  nonNullCount: count,
  distinctApprox: count.optional(),
  min: z.string().max(bigQueryWindowedProfileLimits.valueChars).optional(),
  max: z.string().max(bigQueryWindowedProfileLimits.valueChars).optional(),
  statsSkippedReason: z.string().max(bigQueryWindowedProfileLimits.reasonChars).optional()
}).strict()
export type BigQueryWindowedColumnProfile = z.infer<typeof bigQueryWindowedColumnProfileSchema>

export const bigQueryWindowedProfileResultSchema = z.object({
  dryRun: z.boolean(),
  jobId: jobIdSchema.optional(),
  location: jobLocationSchema.optional(),
  cacheHit: z.boolean().optional(),
  bytesProcessed: count,
  bytesBilled: count.optional(),
  faked: z.boolean().optional(),
  totalRows: count.optional(),
  profiledColumns: z.number().int().min(0).max(bigQueryWindowedProfileLimits.maxColumns),
  skippedColumns: count,
  skippedStatsColumns: z.array(z.string().max(bigQueryWindowedProfileLimits.columnNameChars)).max(bigQueryWindowedProfileLimits.maxColumns),
  columns: z.array(bigQueryWindowedColumnProfileSchema).max(bigQueryWindowedProfileLimits.maxColumns).optional()
}).strict()
export type BigQueryWindowedProfileResult = z.infer<typeof bigQueryWindowedProfileResultSchema>
