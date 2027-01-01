// Strict zod schemas and wire DTO types for queryStore.query (read path) and ActionService Query Store plan writes.
// Uses .optional() for omitted backend fields (backend omits nulls via WhenWritingNull).
import { z } from 'zod'
import { ident } from '../explorer/schema.ts'
import {
  queryStoreActions,
  queryStoreErrorCodes,
  queryStoreLimits,
  queryStoreMetrics,
  queryStoreRegressedWindows,
  queryStoreStatistics,
  queryStoreViews,
  queryStoreWaitStatistics,
  queryStoreWindows,
  type QueryStoreAction,
  type QueryStoreErrorCode,
  type QueryStoreMetric,
  type QueryStoreStatistic,
  type QueryStoreView,
  type QueryStoreWindow
} from './catalog.ts'

export const queryStoreOperations = ['overview', 'ranked', 'detail', 'planXml'] as const
export type QueryStoreOperation = typeof queryStoreOperations[number]

export interface QueryStoreQueryRequest {
  readonly connectionId: string
  readonly requestId: string
  readonly database: string
  readonly operation: QueryStoreOperation
  readonly view?: QueryStoreView
  readonly window?: QueryStoreWindow
  readonly metric?: QueryStoreMetric
  readonly statistic?: QueryStoreStatistic
  readonly top?: number
  readonly queryId?: number
  readonly planId?: number
  readonly searchText?: string
}

export interface QueryStoreError {
  readonly code: QueryStoreErrorCode
  readonly message: string
  readonly retryable: boolean
}

export interface QueryStoreOptionsDto {
  readonly actualState: number
  readonly actualStateDesc: string
  readonly desiredState: number
  readonly desiredStateDesc: string
  readonly readonlyReason: number
  readonly currentStorageSizeMb: number
  readonly maxStorageSizeMb: number
  readonly flushIntervalSeconds: number
  readonly intervalLengthMinutes: number
  readonly staleQueryThresholdDays: number
  readonly maxPlansPerQuery: number
  readonly queryCaptureModeDesc: string
  readonly sizeBasedCleanupModeDesc: string
  readonly waitStatsCaptureModeDesc?: string
}

export interface QueryStoreCapabilitiesDto {
  readonly supportsWaitStats: boolean
  readonly canRead: boolean
  readonly canWrite: boolean
  readonly writeBlockedReason?: string
}

export interface QueryStoreSummaryDto {
  readonly totalQueries: number
  readonly totalPlans: number
  readonly forcedPlans: number
  readonly failedForcedPlans: number
}

export interface QueryStoreRankedRowDto {
  readonly queryId: number
  readonly objectId: number
  readonly objectName?: string
  readonly sqlPreview: string
  readonly executions: number
  readonly metricValue: number
  readonly recentMetricValue?: number
  readonly historyMetricValue?: number
  readonly regressionDelta?: number
  readonly planCount: number
  readonly hasForcedPlan: boolean
  readonly hasForceFailure: boolean
  readonly lastExecutionTime?: string
}

export interface QueryStorePlanDto {
  readonly planId: number
  readonly queryId: number
  readonly isForcedPlan: boolean
  readonly forceFailureCount: number
  readonly lastForceFailureReasonDesc?: string
  readonly isTrivialPlan: boolean
  readonly isParallelPlan: boolean
  readonly compatibilityLevel: number
  readonly engineVersion?: string
  readonly countCompiles: number
  readonly lastExecutionTime?: string
  readonly executions: number
  readonly metricValue: number
  readonly avgDurationMs: number
  readonly avgCpuMs: number
  readonly avgLogicalReads: number
  readonly avgWaitTimeMs?: number
}

export interface QueryStoreIntervalPointDto {
  readonly intervalId: number
  readonly startTime: string
  readonly endTime: string
  readonly planId: number
  readonly executions: number
  readonly metricValue: number
  readonly avgDurationMs: number
  readonly avgCpuMs: number
  readonly avgLogicalReads: number
  readonly avgWaitTimeMs?: number
}

export interface QueryStoreDetailDto {
  /** Server time used to read the detail window. An active interval can end later. */
  readonly asOf?: string
  readonly queryId: number
  readonly objectId: number
  readonly objectName?: string
  readonly sqlText: string
  readonly sqlTruncated?: boolean
  readonly plans: readonly QueryStorePlanDto[]
  readonly intervals: readonly QueryStoreIntervalPointDto[]
  readonly intervalsTruncated?: boolean
  readonly plansTruncated?: boolean
}

export interface QueryStorePlanXmlDto {
  readonly queryId: number
  readonly planId: number
  readonly planXml: string
  readonly xmlBytes: number
}

export interface QueryStoreQueryResult {
  readonly operation: QueryStoreOperation
  readonly database: string
  readonly elapsedMs: number
  readonly options?: QueryStoreOptionsDto
  readonly capabilities?: QueryStoreCapabilitiesDto
  readonly summary?: QueryStoreSummaryDto
  readonly rows?: readonly QueryStoreRankedRowDto[]
  readonly truncated?: boolean
  readonly detail?: QueryStoreDetailDto
  readonly plan?: QueryStorePlanXmlDto
  readonly error?: QueryStoreError
}

export interface QueryStorePlanActionRequest {
  readonly action: QueryStoreAction
  readonly connectionId: string
  readonly requestId: string
  readonly target: { readonly kind: 'database'; readonly name: string; readonly database?: undefined }
  readonly queryId: number
  readonly planId: number
}

const positiveBigIntId = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)

export const queryStoreQueryRequestSchema = z.object({
  connectionId: z.uuid(),
  requestId: z.uuid(),
  database: ident,
  operation: z.enum(queryStoreOperations),
  view: z.enum(queryStoreViews).optional(),
  window: z.enum(queryStoreWindows).optional(),
  metric: z.enum(queryStoreMetrics).optional(),
  statistic: z.enum(queryStoreStatistics).optional(),
  top: z.number().int().min(1).max(queryStoreLimits.maxQueries).optional(),
  queryId: positiveBigIntId.optional(),
  planId: positiveBigIntId.optional(),
  searchText: z.string().max(queryStoreLimits.maxSearchChars).optional()
}).strict().superRefine((value, ctx) => {
  if (value.operation === 'detail' && value.queryId === undefined) {
    ctx.addIssue({ code: 'custom', path: ['queryId'], message: 'queryId is required for detail.' })
  }
  if (value.operation === 'planXml' && (value.queryId === undefined || value.planId === undefined)) {
    ctx.addIssue({ code: 'custom', path: ['planId'], message: 'queryId and planId are required for planXml.' })
  }
  if (value.operation === 'ranked' && (value.view === undefined || value.view === 'regressed' || value.view === 'overview') && value.window && !(queryStoreRegressedWindows as readonly string[]).includes(value.window)) {
    ctx.addIssue({ code: 'custom', path: ['window'], message: 'Regressed Queries supports windows up to 7d.' })
  }
  if (value.metric === 'waitTime' && value.statistic && !(queryStoreWaitStatistics as readonly string[]).includes(value.statistic)) {
    ctx.addIssue({ code: 'custom', path: ['statistic'], message: 'Wait Time supports only Total and Avg statistics.' })
  }
}) satisfies z.ZodType<QueryStoreQueryRequest>

export const queryStoreCancelSchema = z.object({
  requestIds: z.array(z.uuid()).min(1).max(queryStoreLimits.maxCancelIds).refine(ids => new Set(ids).size === ids.length, 'Duplicate request id.')
}).strict()

export const queryStorePlanActionRequestSchema = z.object({
  action: z.enum(queryStoreActions),
  connectionId: z.uuid(),
  requestId: z.uuid(),
  target: z.object({ kind: z.literal('database'), name: ident }).strict(),
  queryId: positiveBigIntId,
  planId: positiveBigIntId
}).strict() satisfies z.ZodType<QueryStorePlanActionRequest>

export const queryStoreErrorSchema = z.object({
  code: z.enum(queryStoreErrorCodes),
  message: z.string().max(2048),
  retryable: z.boolean()
}).strict() satisfies z.ZodType<QueryStoreError>
