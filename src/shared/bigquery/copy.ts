// Zero-requery "Save Results to BigQuery Table…" (`bigquery.copyToTable`, docs/bigquery.md): copies an unexpired
// anonymous destination table to a user-chosen BigQuery table via a free BigQuery copy job (jobs.insert configuration.copy).
// The renderer never passes a raw source table path; it passes either an owned windowed result (resultId + generation)
// or a completed job reference (jobId + optional location) on the live connection.
import { z } from 'zod'
import { jobIdSchema, jobLocationSchema } from './jobs'
import { isBigQueryName, type BigQueryNameKind } from './names'

const bqName = (kind: BigQueryNameKind) =>
  z.string().min(1).max(kind === 'project' ? 128 : 1024).refine(value => isBigQueryName(kind, value), `This is not a BigQuery ${kind} name.`)

export const bigQueryWriteDispositions = ['WRITE_EMPTY', 'WRITE_APPEND', 'WRITE_TRUNCATE'] as const
export type BigQueryWriteDisposition = typeof bigQueryWriteDispositions[number]

export const bigQueryCopyDestinationSchema = z.object({
  project: bqName('project'),
  dataset: bqName('dataset'),
  table: bqName('table')
}).strict()
export type BigQueryCopyDestination = z.infer<typeof bigQueryCopyDestinationSchema>

export const bigQueryCopyToTableParamsSchema = z.object({
  connectionId: z.uuid(),
  resultId: z.number().int().min(1).max(2 ** 31 - 1).optional(),
  generation: z.number().int().min(1).max(2 ** 31 - 1).optional(),
  jobId: jobIdSchema.optional(),
  location: jobLocationSchema.optional(),
  destination: bigQueryCopyDestinationSchema,
  writeDisposition: z.enum(bigQueryWriteDispositions),
  readOnly: z.boolean().optional()
}).strict().refine(
  params => (params.resultId !== undefined && params.generation !== undefined && params.jobId === undefined)
    || (params.jobId !== undefined && params.resultId === undefined && params.generation === undefined),
  'Specify either an owned result (resultId and generation) or a completed jobId, not both.'
)
export type BigQueryCopyToTableParams = z.infer<typeof bigQueryCopyToTableParamsSchema>

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
export const bigQueryCopyToTableResultSchema = z.object({
  jobId: jobIdSchema,
  location: jobLocationSchema.optional(),
  destination: bigQueryCopyDestinationSchema,
  writeDisposition: z.enum(bigQueryWriteDispositions),
  rowsCopied: count.optional(),
  bytesCopied: count.optional(),
  elapsedMs: count
}).strict()
export type BigQueryCopyToTableResult = z.infer<typeof bigQueryCopyToTableResultSchema>

/** User-facing labels for each BigQuery copy write disposition. */
export const writeDispositionLabels: Record<BigQueryWriteDisposition, { readonly label: string; readonly detail: string }> = {
  WRITE_EMPTY: { label: 'Write only if the table is empty or missing', detail: 'Creates the table and fails if it already contains rows (WRITE_EMPTY).' },
  WRITE_APPEND: { label: 'Append rows to table', detail: 'Appends the result rows to an existing table or creates it if missing (WRITE_APPEND).' },
  WRITE_TRUNCATE: { label: 'Overwrite table (WRITE_TRUNCATE)', detail: 'Replaces all existing rows and schema in the destination table.' }
}
