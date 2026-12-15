import { z } from 'zod'

/** A unary acquisition, independent of query summaries, result cells, and live plan events. Mirrored in EstimatedPlanCapture. */
export const estimatedPlanLimits = { documents: 64, characters: 2_097_152, budgetMs: 30_000, deadlineMs: 35_000 } as const
/** Across query tabs, independent of the incoming response and the existing parsed-view caches. */
export const estimatedPlanCacheCharacters = 16_777_216
export type EstimatedPlanMode = 'isolated' | 'session'
export const estimatedPlanRequestSchema = z.object({
  connectionId: z.uuid(), sessionId: z.uuid(), requestId: z.uuid(), database: z.string().min(1).max(128).refine(value => !!value.trim()),
  sql: z.string().min(1).max(1_000_000), startLine: z.number().int().min(1).max(1_000_000).optional(), mode: z.enum(['isolated', 'session']).optional(),
  observeScope: z.literal(true).optional()
}).strict()
const estimatedPlanScopeSchema = z.object({
  requestId: z.uuid(), start: z.number().int().min(0).max(262_143), end: z.number().int().min(1).max(262_144), wholeRun: z.boolean()
}).strict().refine(item => item.start < item.end && (!item.wholeRun || item.start === 0))

/** A missing or mismatched hint must not interfere with the normal estimate. Keep strict validation
 * of the plans themselves and ignore unsolicited scope before forwarding anything to the editor. */
export function validateEstimateScope(value: unknown, params: unknown): unknown {
  if (!value || typeof value !== 'object' || !('scope' in value) || Array.isArray(value)) return value
  const { scope, ...result } = value
  const request = estimatedPlanRequestSchema.safeParse(params)
  const parsed = estimatedPlanScopeSchema.safeParse(scope)
  if (!request.success || !request.data.observeScope || !parsed.success || request.data.requestId !== parsed.data.requestId ||
    parsed.data.end > request.data.sql.length || (parsed.data.wholeRun && parsed.data.end !== request.data.sql.length)) return result
  return { ...result, scope: parsed.data }
}

export const estimatedPlanResultSchema = z.object({
  plans: z.array(z.object({ xml: z.string().min(1).max(estimatedPlanLimits.characters), batchNumber: z.number().int().positive(), iteration: z.number().int().positive() }).strict()).max(estimatedPlanLimits.documents),
  database: z.string().min(1).max(128),
  scope: estimatedPlanScopeSchema.optional(),
  session: z.object({ spid: z.number().int().positive(), login: z.string().max(256).optional() }).strict().optional()
}).strict().refine(value => value.plans.reduce((sum, plan) => sum + plan.xml.length, 0) <= estimatedPlanLimits.characters)
export type EstimatedPlanRequest = z.infer<typeof estimatedPlanRequestSchema>
export type EstimatedPlanResult = z.infer<typeof estimatedPlanResultSchema>
