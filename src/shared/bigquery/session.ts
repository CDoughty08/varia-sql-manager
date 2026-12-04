import { z } from 'zod'
import type { BigQuerySessionInfo } from '../contracts'

// Same shapes as BigQueryLimits.ProjectId() and DatasetId() in C#; the backend checks them before sending.
const project = z.string().min(1).max(1024).regex(/^(?:[a-z0-9][a-z0-9.-]{0,61}[a-z0-9]:)?[a-z][a-z0-9-]{4,28}[a-z0-9]$/)
const dataset = z.string().min(1).max(1024).regex(/^\w+$/)
// A temp table's name as SessionTempTable reads it: .NET's \w, which takes Unicode letters.
const tempName = z.string().min(1).max(1024).regex(/^[\p{L}\p{Mn}\p{Nd}\p{Pc}]+$/u)

/** A BigQuery tab's session (BigQuerySessionInfo in C#), on query results and bigquery.resetSessionDefaults; 64 names at most. */
export const bigQuerySessionInfoSchema: z.ZodType<BigQuerySessionInfo> = z.object({
  defaultProject: project.optional(),
  defaultDataset: dataset.optional(),
  defaultProjectSet: z.literal(true).optional(),
  tempTables: z.array(tempName).max(64),
  tempTableCount: z.number().int().min(0).max(2_147_483_647),
  transaction: z.enum(['none', 'open', 'unknown'])
}).strict()
