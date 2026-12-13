import { z } from 'zod'
import type { ActivityError } from '../activity/schema.ts'
import { liveErrorCodes } from '../live/schema.ts'

/** Bounds enforced across .xdl files, deadlocks.list, deadlocks.get, and XML parsers (both C# and TS). */
export const deadlockLimits = {
  /** Maximum characters of .xdl / deadlock XML accepted by file open, save, AutoRecover, Hot Exit, and deadlocks.get. */
  xmlChars: 4_194_304,
  /** Maximum bytes of a .xdl file on disk (matches valueFile / .sqlplan). */
  maxBytes: 16 * 1024 * 1024,
  maxDepth: 128,
  maxElements: 20_000,
  maxProcesses: 256,
  maxResources: 512,
  maxEdges: 2_048,
  maxFrames: 64,
  maxInputBufferChars: 32_768,
  maxFrameTextChars: 8_192,
  maxTextFieldChars: 512,
  maxRecentCount: 50,
  defaultRecentCount: 25,
  listBudgetMs: 15_000,
  getBudgetMs: 15_000,
  xelTailWindowBytes: 16_777_216,
  maxIdChars: 256,
  maxNotices: 32
} as const

export const deadlockSources = ['ring_buffer', 'xel', 'xdl'] as const
export type DeadlockSource = typeof deadlockSources[number]
export const liveDeadlockSources = ['ring_buffer', 'xel'] as const
export type LiveDeadlockSource = typeof liveDeadlockSources[number]
export const deadlockListSourcesUsed = ['ring_buffer', 'xel', 'both'] as const
export type DeadlockListSourceUsed = typeof deadlockListSourcesUsed[number]

export const deadlockListStates = ['ok', 'empty', 'unsupported', 'permissionDenied', 'unavailable', 'error'] as const
export type DeadlockListState = typeof deadlockListStates[number]

export const deadlockGetStates = ['present', 'notFound', 'unsupported', 'permissionDenied', 'tooLarge', 'error'] as const
export type DeadlockGetState = typeof deadlockGetStates[number]

export const deadlockResourceKinds = [
  'keylock', 'pagelock', 'objectlock', 'hoblock', 'ridlock',
  'exchangelock', 'metadatalock', 'applicationlock', 'threadpool', 'other'
] as const
export type DeadlockResourceKind = typeof deadlockResourceKinds[number]

export const deadlockEdgeKinds = ['owner', 'waiter'] as const
export type DeadlockEdgeKind = typeof deadlockEdgeKinds[number]

export interface DeadlockFrame {
  readonly procName?: string
  readonly line?: number
  readonly stmtStart?: number
  readonly stmtEnd?: number
  readonly sqlHandle?: string
  readonly text?: string
}

export interface DeadlockProcess {
  readonly id: string
  readonly spid?: number
  readonly ecid?: number
  readonly isVictim: boolean
  readonly taskPriority?: number
  readonly logUsed?: number
  readonly waitResource?: string
  readonly waitTimeMs?: number
  readonly ownerId?: string
  readonly transactionName?: string
  readonly lastTranStarted?: string
  readonly xdes?: string
  readonly lockMode?: string
  readonly status?: string
  readonly priority?: number
  readonly tranCount?: number
  readonly clientApp?: string
  readonly hostName?: string
  readonly hostPid?: number
  readonly loginName?: string
  readonly isolationLevel?: string
  readonly currentDb?: number
  readonly currentDbName?: string
  readonly lastBatchStarted?: string
  readonly lastBatchCompleted?: string
  readonly inputBuffer?: string
  readonly frames: readonly DeadlockFrame[]
}

export interface DeadlockResource {
  readonly id: string
  readonly kind: DeadlockResourceKind
  readonly rawKind: string
  readonly displayName: string
  readonly detail?: string
  readonly objectName?: string
  readonly indexName?: string
  readonly dbId?: number
  readonly hobtId?: string
  readonly associatedObjectId?: string
  readonly fileId?: string
  readonly pageId?: string
  readonly subresource?: string
  readonly lockPartition?: string
  readonly mode?: string
}

export interface DeadlockEdge {
  readonly id: string
  readonly kind: DeadlockEdgeKind
  readonly processId: string
  readonly resourceId: string
  readonly mode: string
  readonly requestType?: string
}

export interface DeadlockGraph {
  readonly victimIds: readonly string[]
  readonly processes: readonly DeadlockProcess[]
  readonly resources: readonly DeadlockResource[]
  readonly edges: readonly DeadlockEdge[]
  readonly notices: readonly string[]
  readonly truncated?: boolean
}

export interface DeadlockListEntry {
  readonly id: string
  readonly timestampUtc: string
  readonly source: LiveDeadlockSource
  readonly victimSpid?: number
  readonly victimLogin?: string
  readonly victimApp?: string
  readonly database?: string
  readonly processCount: number
  readonly resourceCount: number
  readonly summary: string
  readonly fileName?: string
  readonly fileOffset?: number
}

export interface DeadlocksListRequest {
  readonly requestId: string
  readonly connectionId: string
  readonly limit?: number
}

export interface DeadlocksListResult {
  readonly state: DeadlockListState
  readonly entries: readonly DeadlockListEntry[]
  readonly sourceUsed?: DeadlockListSourceUsed
  readonly truncated?: boolean
  readonly ringBufferTruncated?: boolean
  readonly note?: string
  readonly elapsedMs: number
  readonly error?: ActivityError
}

export interface DeadlocksGetRequest {
  readonly requestId: string
  readonly connectionId: string
  readonly deadlockId: string
  readonly source?: LiveDeadlockSource
}

export interface DeadlocksGetResult {
  readonly state: DeadlockGetState
  readonly deadlockId: string
  readonly timestampUtc?: string
  readonly source?: LiveDeadlockSource
  readonly xml?: string
  readonly xmlBytes?: number
  readonly graph?: DeadlockGraph
  readonly note?: string
  readonly elapsedMs: number
  readonly error?: ActivityError
}

const shortText = z.string().max(deadlockLimits.maxTextFieldChars)
const activityErrorSchema = z.object({
  code: z.enum(liveErrorCodes),
  message: z.string().max(4_096),
  retryable: z.boolean()
}).strict()

export const deadlockFrameSchema = z.object({
  procName: shortText.optional(),
  line: z.number().int().min(0).max(2_147_483_647).optional(),
  stmtStart: z.number().int().min(-1).max(2_147_483_647).optional(),
  stmtEnd: z.number().int().min(-1).max(2_147_483_647).optional(),
  sqlHandle: shortText.optional(),
  text: z.string().max(deadlockLimits.maxFrameTextChars).optional()
}).strict() satisfies z.ZodType<DeadlockFrame>

export const deadlockProcessSchema = z.object({
  id: z.string().min(1).max(deadlockLimits.maxIdChars),
  spid: z.number().int().min(-32_768).max(32_767).optional(),
  ecid: z.number().int().min(0).max(2_147_483_647).optional(),
  isVictim: z.boolean(),
  taskPriority: z.number().int().min(-1000).max(1000).optional(),
  logUsed: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  waitResource: shortText.optional(),
  waitTimeMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  ownerId: shortText.optional(),
  transactionName: shortText.optional(),
  lastTranStarted: shortText.optional(),
  xdes: shortText.optional(),
  lockMode: shortText.optional(),
  status: shortText.optional(),
  priority: z.number().int().min(-1000).max(1000).optional(),
  tranCount: z.number().int().min(0).max(2_147_483_647).optional(),
  clientApp: shortText.optional(),
  hostName: shortText.optional(),
  hostPid: z.number().int().min(-2_147_483_648).max(2_147_483_647).optional(),
  loginName: shortText.optional(),
  isolationLevel: shortText.optional(),
  currentDb: z.number().int().min(0).max(2_147_483_647).optional(),
  currentDbName: shortText.optional(),
  lastBatchStarted: shortText.optional(),
  lastBatchCompleted: shortText.optional(),
  inputBuffer: z.string().max(deadlockLimits.maxInputBufferChars).optional(),
  frames: z.array(deadlockFrameSchema).max(deadlockLimits.maxFrames)
}).strict() satisfies z.ZodType<DeadlockProcess>

export const deadlockResourceSchema = z.object({
  id: z.string().min(1).max(deadlockLimits.maxIdChars),
  kind: z.enum(deadlockResourceKinds),
  rawKind: shortText,
  displayName: shortText,
  detail: shortText.optional(),
  objectName: shortText.optional(),
  indexName: shortText.optional(),
  dbId: z.number().int().min(0).max(2_147_483_647).optional(),
  hobtId: shortText.optional(),
  associatedObjectId: shortText.optional(),
  fileId: shortText.optional(),
  pageId: shortText.optional(),
  subresource: shortText.optional(),
  lockPartition: shortText.optional(),
  mode: shortText.optional()
}).strict() satisfies z.ZodType<DeadlockResource>

export const deadlockEdgeSchema = z.object({
  id: z.string().min(1).max(deadlockLimits.maxIdChars),
  kind: z.enum(deadlockEdgeKinds),
  processId: z.string().min(1).max(deadlockLimits.maxIdChars),
  resourceId: z.string().min(1).max(deadlockLimits.maxIdChars),
  mode: shortText,
  requestType: shortText.optional()
}).strict() satisfies z.ZodType<DeadlockEdge>

export const deadlockGraphSchema = z.object({
  victimIds: z.array(z.string().min(1).max(deadlockLimits.maxIdChars)).max(deadlockLimits.maxProcesses),
  processes: z.array(deadlockProcessSchema).max(deadlockLimits.maxProcesses),
  resources: z.array(deadlockResourceSchema).max(deadlockLimits.maxResources),
  edges: z.array(deadlockEdgeSchema).max(deadlockLimits.maxEdges),
  notices: z.array(shortText).max(deadlockLimits.maxNotices),
  truncated: z.boolean().optional()
}).strict() satisfies z.ZodType<DeadlockGraph>

export const deadlockListEntrySchema = z.object({
  id: z.string().min(1).max(deadlockLimits.maxIdChars),
  timestampUtc: z.string().max(64),
  source: z.enum(liveDeadlockSources),
  victimSpid: z.number().int().min(-32_768).max(32_767).optional(),
  victimLogin: shortText.optional(),
  victimApp: shortText.optional(),
  database: shortText.optional(),
  processCount: z.number().int().min(0).max(deadlockLimits.maxProcesses),
  resourceCount: z.number().int().min(0).max(deadlockLimits.maxResources),
  summary: shortText,
  fileName: z.string().max(260).optional(),
  fileOffset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional()
}).strict() satisfies z.ZodType<DeadlockListEntry>

export const deadlocksListRequestSchema = z.object({
  requestId: z.uuid(),
  connectionId: z.uuid(),
  limit: z.number().int().min(1).max(deadlockLimits.maxRecentCount).optional()
}).strict() satisfies z.ZodType<DeadlocksListRequest>

export const deadlocksListResultSchema = z.object({
  state: z.enum(deadlockListStates),
  entries: z.array(deadlockListEntrySchema).max(deadlockLimits.maxRecentCount),
  sourceUsed: z.enum(deadlockListSourcesUsed).optional(),
  truncated: z.boolean().optional(),
  ringBufferTruncated: z.boolean().optional(),
  note: z.string().max(2_048).optional(),
  elapsedMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  error: activityErrorSchema.optional()
}).strict() satisfies z.ZodType<DeadlocksListResult>

export const deadlocksGetRequestSchema = z.object({
  requestId: z.uuid(),
  connectionId: z.uuid(),
  deadlockId: z.string().min(1).max(deadlockLimits.maxIdChars).refine(v => !/[\u0000-\u001f\u007f]/.test(v), 'Invalid deadlockId.'),
  source: z.enum(liveDeadlockSources).optional()
}).strict() satisfies z.ZodType<DeadlocksGetRequest>

export const deadlocksGetResultSchema = z.object({
  state: z.enum(deadlockGetStates),
  deadlockId: z.string().min(1).max(deadlockLimits.maxIdChars),
  timestampUtc: z.string().max(64).optional(),
  source: z.enum(liveDeadlockSources).optional(),
  xml: z.string().max(deadlockLimits.xmlChars).optional(),
  xmlBytes: z.number().int().min(0).max(deadlockLimits.maxBytes).optional(),
  graph: deadlockGraphSchema.optional(),
  note: z.string().max(2_048).optional(),
  elapsedMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  error: activityErrorSchema.optional()
}).strict() satisfies z.ZodType<DeadlocksGetResult>
