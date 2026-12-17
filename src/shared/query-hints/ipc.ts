import { z } from 'zod'
import { bigQueryNameRules, isBigQueryName } from '../bigquery/names'
import { languageLimits, languageRefreshRequestSchema } from '../language-service'
import { queryHintCatalog, queryHintIds } from './catalog'
import { describeLimits } from './describe'
import { ctePreviewLimits, queryCteAnchorSchema, validCteAnchors } from './cte-preview'
import { hintBoundary, hintGraphShape, hintLabelSchema, hintSpanSchema, queryHintLimits, validHintGraph } from './facts'
export type { QueryCteAnchor } from './cte-preview'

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
  ctePreviews: z.array(queryCteAnchorSchema).min(1).max(ctePreviewLimits.definitions).optional(),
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
      if (item.span.start < end || !hintBoundary(request.text, item.span.start) || !hintBoundary(request.text, item.span.end) ||
        request.focus && (request.focus.end <= item.span.start || request.focus.start >= item.span.end)) return false
      end = item.span.end
    }
  }
  if (result.version !== request.version || result.provider !== request.context.providerId ||
    (!connected && result.attachSequence !== undefined)) return false
  if ((request.focus || result.attachSequence === undefined || !request.families.includes('describeSchema') ||
      request.text.length > describeLimits.characters || request.text.includes('\0')) &&
      result.items.some(item => item.kind === 'scope' && item.describeCandidate)) return false
  if (result.projections && (result.attachSequence === undefined || !request.families.some(id =>
    id === 'starPreview' || id === 'starCount' || id === 'starAction' || id === 'insertTarget' ||
    id === 'setMapping' || id === 'trace' || id === 'lineage' || id === 'implicitConversion' || id === 'narrowing') ||
    !request.families.includes('starPreview') && result.projections.some(p => p.types))) return false
  const requested = new Set(request.families)
  for (const node of result.items) {
    if (node.kind === 'source' && node.object) {
      if (result.attachSequence === undefined || !request.families.some(id => id === 'objectKind' || id === 'objectPeek' ||
        id === 'objectColumns' || id === 'objectIndexes') || node.object.columns !== undefined && !requested.has('objectColumns') ||
        node.object.indexes !== undefined && !requested.has('objectIndexes')) return false
    }
    if (node.kind === 'scope') {
      const cte = node.declarationKind === 'cte'
      if (node.columnsComplete && !(cte ? requested.has('cteColumns') || requested.has('cteSchema') :
        requested.has('tempColumns') || requested.has('tempSchema'))) return false
      if (node.referencesComplete && (request.focus || !(cte ? requested.has('cteReferences') :
        requested.has('tempReads') || requested.has('tempWrites')))) return false
    }
  }
  const encoder = new TextEncoder()
  let metadataBytes = result.coldDatabases?.reduce((size, key) => size + encoder.encode(key).length, 0) ?? 0
  const anchors = result.ctePreviews
  if (anchors) {
    const namespace = request.context.providerId === 'sqlserver' ? request.context.database : request.context.project
    if (!request.families.includes('ctePreview') || result.items.length + anchors.length + (result.executions?.length ?? 0) > queryHintLimits.items ||
      (!connected || !namespace || result.attachSequence === undefined) && anchors.some(a => a.verifiedDependencies) ||
      !validCteAnchors(result.provider, request.text, anchors, request.focus)) return false
    for (const anchor of anchors) metadataBytes += anchor.name.length + 8 * anchor.definitions.length
    if (metadataBytes > queryHintLimits.metadataBytes) return false
  }
  return validHintGraph(result, request.text, { connected, metadataBytes, families: request.families })
}
