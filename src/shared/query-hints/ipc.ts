import { z } from 'zod'
import { bigQueryNameRules, isBigQueryName } from '../bigquery/names'
import { languageLimits, languageRefreshRequestSchema } from '../language-service'
import { queryHintCatalog, queryHintIds } from './catalog'
import { hintBoundary, hintGraphShape, hintLabelSchema, hintSpanSchema, queryHintLimits, validHintGraph } from './facts'

export const hintAnalysisLimits = { concurrent: 2, editMs: 500, cacheBytes: 16 * 1024 * 1024 } as const

const connectionId = z.uuid().optional()
const database = hintLabelSchema.max(128)
const context = z.discriminatedUnion('providerId', [
  z.strictObject({ providerId: z.literal('sqlserver'), connectionId, database: database.optional() }),
  z.strictObject({
    providerId: z.literal('bigquery'), connectionId,
    project: z.string().refine(value => isBigQueryName('project', value)).optional(),
    dataset: z.string().refine(value => isBigQueryName('dataset', value)).optional()
  })
])

export const queryHintsRequestSchema = languageRefreshRequestSchema.extend({
  requestId: z.uuid(), context,
  families: z.array(z.enum(queryHintIds)).min(1).max(queryHintIds.length),
  focus: hintSpanSchema.optional()
}).refine(({ context, text, focus, families }) =>
  new Set(families).size === families.length &&
  families.every(id => queryHintCatalog[id].providers.some(provider => provider === context.providerId)) &&
  (!focus || hintBoundary(text, focus.start) && hintBoundary(text, focus.end)))
export type QueryHintsRequest = z.infer<typeof queryHintsRequestSchema>

const coldKey = z.string().min(1).max(bigQueryNameRules.project.max + 1 + bigQueryNameRules.dataset.max)
function isColdDataset(key: string): boolean {
  const dot = key.lastIndexOf('.')
  return dot > 0 && isBigQueryName('project', key.slice(0, dot)) && isBigQueryName('dataset', key.slice(dot + 1))
}

const execution = z.strictObject({
  span: hintSpanSchema, kind: z.enum(['select', 'insert', 'update', 'delete', 'merge']), verifiedRead: z.boolean()
}).refine(item => !item.verifiedRead || item.kind === 'select')
export type QueryRunAnchor = z.infer<typeof execution>

export const queryHintsResultSchema = hintGraphShape.extend({
  executions: z.array(execution).min(1).max(100).optional(),
  version: languageRefreshRequestSchema.shape.version,
  attachSequence: z.int().nonnegative().optional(),
  coldDatabases: z.array(coldKey).min(1).max(languageLimits.coldDatabases).optional(),
  coldTruncated: z.literal(true).optional(),
  coldCount: z.int().positive().max(queryHintLimits.items).optional()
}).refine(({ provider, coldDatabases, coldTruncated, coldCount, attachSequence, reasons }) => {
  if (!coldDatabases) return coldTruncated === undefined && coldCount === undefined
  if (attachSequence === undefined || !reasons.includes('incompleteMetadata') || coldCount === undefined ||
    coldDatabases.length !== Math.min(coldCount, languageLimits.coldDatabases) ||
    !!coldTruncated !== (coldCount > coldDatabases.length)) return false
  if (new Set(coldDatabases).size !== coldDatabases.length) return false
  return coldDatabases.every(key => provider === 'sqlserver' ? database.safeParse(key).success : isColdDataset(key))
})
export type QueryHintsResult = z.infer<typeof queryHintsResultSchema>

/** Validate the structurally decoded reply against the exact source that supplied its offsets and binding. */
export function matchesQueryHintsRequest(result: QueryHintsResult, request: QueryHintsRequest): boolean {
  const connected = !!request.context.connectionId
  if (result.executions) {
    if (!connected || result.attachSequence === undefined || !request.families.includes('run') ||
      result.items.length + result.executions.length > queryHintLimits.items) return false
    let end = 0
    for (const item of result.executions) {
      if (item.span.start < end || !hintBoundary(request.text, item.span.start) || !hintBoundary(request.text, item.span.end)) return false
      end = item.span.end
    }
  }
  if (result.version !== request.version || result.provider !== request.context.providerId ||
    (!connected && result.attachSequence !== undefined)) return false
  if ((request.focus || !request.families.includes('describeSchema')) &&
      result.items.some(item => item.kind === 'scope' && item.describeCandidate)) return false
  const encoder = new TextEncoder()
  const metadataBytes = result.coldDatabases?.reduce((size, key) => size + encoder.encode(key).length, 0) ?? 0
  return validHintGraph(result, request.text, { connected, metadataBytes })
}
