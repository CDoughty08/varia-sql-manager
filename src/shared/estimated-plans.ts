import { z } from 'zod'
import { hintBoundary } from './query-hints/facts'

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
const scopeLimit = 262_144
const estimatedPlanScopeSchema = z.object({
  requestId: z.uuid(), start: z.number().int().min(0).max(scopeLimit - 1), end: z.number().int().min(1).max(scopeLimit), wholeRun: z.boolean()
}).strict().refine(item => item.start < item.end && (!item.wholeRun || item.start === 0))

/** Only the first and sole compilation unit can belong to a single statement. */
export function validEstimateShape(plans: unknown, wholeRun: boolean): boolean {
  return Array.isArray(plans) && plans.length > 0 && plans.length <= estimatedPlanLimits.documents &&
    (wholeRun || plans.length === 1 && plans[0]?.batchNumber === 1 && plans[0]?.iteration === 1)
}

/** A missing or mismatched hint must not interfere with the normal estimate. Keep strict validation
 * of the plans themselves and ignore unsolicited scope before forwarding anything to the editor. */
export function validateEstimateScope(value: unknown, params: unknown): unknown {
  if (!value || typeof value !== 'object' || !('scope' in value) || Array.isArray(value)) return value
  const { scope, ...result } = value
  const request = estimatedPlanRequestSchema.safeParse(params)
  const parsed = estimatedPlanScopeSchema.safeParse(scope)
  if (!request.success || !request.data.observeScope || request.data.sql.length > scopeLimit ||
    !parsed.success || request.data.requestId !== parsed.data.requestId ||
    !hintBoundary(request.data.sql, parsed.data.start) || !hintBoundary(request.data.sql, parsed.data.end) ||
    (parsed.data.wholeRun && parsed.data.end !== request.data.sql.length) ||
    !('plans' in result) || !validEstimateShape(result.plans, parsed.data.wholeRun)) return result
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
