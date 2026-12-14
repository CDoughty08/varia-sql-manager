// Opt-in Push-Down Quick Profiling on Windowed BigQuery Results (`bigquery.windowedProfile`, docs/bigquery.md):
// Two-step flow: dryRun: true returns the free byte estimate and skipped complex columns; dryRun: false executes the
// push-down profiling query against the unexpired destination table, capped at limits.profile.maxColumns (32).
// Complex BigQuery types (ARRAY, STRUCT, RECORD, JSON, GEOGRAPHY, REPEATED) run COUNTIF(col IS NULL) only.
import { z } from 'zod'
import { limits } from '../ipc/wire/protocol'

export const bigQueryWindowedProfileLimits = {
  maxColumns: limits.profile.maxColumns,
  valueChars: limits.profile.valueChars,
  columnNameChars: 300,
  columnTypeChars: 64,
  reasonChars: 160
} as const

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
  resultId: z.number().int().min(1).max(2 ** 31 - 1),
  generation: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  columns: z.array(z.number().int().min(0).max(limits.page.maxColumns - 1)).min(1).max(bigQueryWindowedProfileLimits.maxColumns)
    .refine(cols => new Set(cols).size === cols.length, 'Each column index may be named once.').optional(),
  dryRun: z.boolean()
}).strict()
export type BigQueryWindowedProfileParams = z.infer<typeof bigQueryWindowedProfileParamsSchema>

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
