// Shared DTOs and strict zod schemas for PR 5B local SSIS package execution, partial subset runs,
// live IDTSEvents / row count streaming, and Pause-at-Start debugger attach gate.
// Erasable TypeScript so Node type stripping can import it directly in tests.
import { z } from 'zod'
import type { SsisHostTargetBand } from '../ssis-host/methods.ts'
import type { SsisExecutionTargetKind } from './portability.ts'

export const ssisExecutionScopes = ['package', 'container', 'subset'] as const
export type SsisExecutionScope = typeof ssisExecutionScopes[number]

export const ssisExecutionStatuses = ['idle', 'starting', 'paused', 'running', 'succeeded', 'failed', 'cancelled'] as const
export type SsisExecutionStatus = typeof ssisExecutionStatuses[number]

export const ssisNodeExecutionStatuses = ['pending', 'running', 'succeeded', 'failed', 'skipped', 'cancelled'] as const
export type SsisNodeExecutionStatus = typeof ssisNodeExecutionStatuses[number]

/** The one word for each state of a run, wherever it is shown. */
export const ssisRunStatusLabels: Readonly<Record<SsisExecutionStatus, string>> = {
  idle: 'Idle', starting: 'Starting', paused: 'Paused', running: 'Running', succeeded: 'Succeeded', failed: 'Failed', cancelled: 'Canceled'
}

export const ssisExecutionLogLevels = ['error', 'warning', 'info', 'progress', 'rows'] as const
export type SsisExecutionLogLevel = typeof ssisExecutionLogLevels[number]

export const ssisExecutionLimits = {
  maxSelectedExecutables: 512,
  maxIdChars: 4096,
  maxRunIdChars: 64,
  maxLogEntries: 2000,
  maxMessageChars: 2048,
  maxSourceChars: 260,
  maxSpans: 2000,
  maxNodeStats: 2000
} as const

export const ssisTerminalSpanStatuses = ['succeeded', 'failed', 'cancelled'] as const
export type SsisTerminalSpanStatus = typeof ssisTerminalSpanStatuses[number]
export const ssisRunIsOver = (status: SsisExecutionStatus): status is SsisTerminalSpanStatus => (ssisTerminalSpanStatuses as readonly string[]).includes(status)

export interface SsisExecutionSpan {
  readonly spanId: string
  readonly nodeId: string
  readonly parentNodeId?: string
  readonly executableId?: string
  readonly executableName: string
  readonly executablePath?: string
  readonly kind: string
  readonly status: SsisTerminalSpanStatus
  readonly startedAtMs: number
  readonly endedAtMs: number
  readonly durationMs: number
  readonly iterationIndex: number
  readonly rowsProcessed?: number
  readonly rowsPerSec?: number
  readonly hostOrigin?: string
}

export interface SsisNodePerfStat {
  readonly nodeId: string
  readonly parentNodeId?: string
  readonly executableId?: string
  readonly executableName: string
  readonly executablePath?: string
  readonly kind: string
  readonly status: SsisTerminalSpanStatus
  readonly minStartMs: number
  readonly maxEndMs: number
  readonly totalDurationMs: number
  readonly executionCount: number
  readonly rowsProcessed?: number
  readonly rowsPerSec?: number
  readonly hostOrigin?: string
}

export const ssisDataViewerActions = ['pause', 'resume', 'stepBuffer', 'detach'] as const
export type SsisDataViewerAction = typeof ssisDataViewerActions[number]

/** `detached` by the user; `released` by a run that failed or was stopped before the viewer's path ended. */
export const ssisDataViewerStates = ['idle', 'streaming', 'paused', 'stepping', 'detached', 'released', 'completed'] as const
export type SsisDataViewerState = typeof ssisDataViewerStates[number]
/** Whether the viewer's path is still open, so that it can be paused, stepped and detached. */
export const dataViewerIsLive = (state: string | undefined): boolean => state !== 'detached' && state !== 'released' && state !== 'completed'

export const ssisDataViewerExportFormats = ['csv', 'tsv', 'json'] as const
export type SsisDataViewerExportFormat = typeof ssisDataViewerExportFormats[number]

export const ssisDataViewerLimits = {
  maxViewersPerRun: 16,
  maxViewerIdChars: 64,
  maxRowsPerViewer: 50_000,
  maxColumns: 512,
  maxCellChars: 4_000,
  maxColumnNameChars: 128,
  maxBufferBytes: 32 * 1024 * 1024,
  maxBatchWireBytes: 192 * 1024,
  /** Rows in one batch event: both engines' `MaxBatchRows` must equal it, or main rejects their batches. */
  maxBatchRows: 4_096,
  maxSuggestedNameChars: 128
} as const

/** Bound the generated file suggestion, preserving whole characters at both the IPC and Save dialog limits. */
export function limitViewerExportName(name: string, maxChars: number = ssisDataViewerLimits.maxSuggestedNameChars): string {
  return name.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, '')
}

/**
 * Derives a deterministic, collision-resistant `viewerId` (`<= 64` chars, `[A-Za-z0-9_-]`)
 * for a `(taskId, canonicalPathId)` pair so long GUID / `Package\<Task>.Paths[...]` prefixes
 * never truncate away the distinguishing path tail.
 */
export function buildDataViewerId(taskId: string, pathId: string): string {
  const key = `${taskId}\0${pathId}`
  let h1 = 0x811c9dc5
  let h2 = 0x050c5d1f
  for (let i = 0; i < key.length; i++) {
    const ch = key.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ ((ch + i) & 0xffff), 0x01000193) >>> 0
  }
  const hash16 = `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`
  const tail = pathId.includes('[')
    ? pathId.slice(pathId.lastIndexOf('[') + 1)
    : pathId.includes('\\')
      ? pathId.slice(pathId.lastIndexOf('\\') + 1)
      : pathId
  const slug = tail
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40) || 'path'
  return `dv_${slug}_${hash16}`.slice(0, ssisDataViewerLimits.maxViewerIdChars)
}

export interface SsisDataViewerAttachSpec {
  readonly viewerId: string
  readonly taskId: string
  readonly pathId: string
  readonly pathName: string
  readonly startId?: string
  readonly endId?: string
  readonly startPaused?: boolean
}

export interface SsisDataViewerColumn {
  readonly name: string
  readonly lineageId: string
  readonly dataType: string
  readonly length?: number
  readonly precision?: number
  readonly scale?: number
}

const numericSsisTypes = new Set([
  'DT_I1', 'DT_I2', 'DT_I4', 'DT_I8',
  'DT_UI1', 'DT_UI2', 'DT_UI4', 'DT_UI8',
  'DT_R4', 'DT_R8', 'DT_CY', 'DT_DECIMAL', 'DT_NUMERIC'
])

/** A column's SSIS type without its arguments: the .NET runner sends DT_NUMERIC(18, 2), Varia.SsisHost DT_NUMERIC and its precision. */
export function ssisBaseType(dataType: string): string {
  return dataType.split('(', 1)[0]!.trim().toUpperCase()
}

export function isNumericSsisDataType(dataType: string): boolean {
  return numericSsisTypes.has(ssisBaseType(dataType))
}

/** A Data Viewer column's type as the Data Flow designer writes it: i4, wstr(50), numeric(18,2). */
export function ssisColumnTypeLabel({ dataType, length, precision, scale }: Pick<SsisDataViewerColumn, 'dataType' | 'length' | 'precision' | 'scale'>): string {
  const base = ssisBaseType(dataType), name = base.replace(/^DT_/, '').toLowerCase()
  const sent = /\(([^)]*)\)/.exec(dataType)?.[1]?.split(',').map(part => part.trim()).filter(Boolean) ?? []
  // A code page (str, text) is not part of the short name.
  if (base === 'DT_STR' || base === 'DT_WSTR' || base === 'DT_BYTES') {
    const size = sent[0] ?? (length ? String(length) : undefined)
    return size ? `${name}(${size})` : name
  }
  if (base === 'DT_NUMERIC') {
    const size = sent.length > 0 ? sent.join(',') : precision ? `${precision},${scale ?? 0}` : undefined
    return size ? `${name}(${size})` : name
  }
  return base === 'DT_DECIMAL' && (sent[0] ?? scale) !== undefined ? `${name}(${sent[0] ?? scale})` : name
}

export interface SsisDataViewerControlInput {
  readonly runId: string
  readonly viewerId: string
  readonly action: SsisDataViewerAction
}

export interface SsisDataViewerControlResult {
  readonly runId: string
  readonly viewerId: string
  readonly action: SsisDataViewerAction
  readonly applied: boolean
  readonly found: boolean
  readonly state: string
}

export interface SsisDataViewerScrubInput {
  readonly runId?: string
  readonly viewerId?: string
  readonly packageId?: string
}

export interface SsisDataViewerExportInput {
  readonly runId: string
  readonly viewerId: string
  readonly format?: SsisDataViewerExportFormat
  readonly includeHeaders?: boolean
  readonly nullText?: 'empty' | 'NULL'
  readonly transposed?: boolean
  readonly headerColumn?: number
  readonly suggestedName?: string
  /** Optional display order of source row indices after sorting and filtering. Main may hold only a prefix. */
  readonly rowOrder?: readonly number[]
}

export interface SsisDataViewerExportResult {
  readonly fileName: string
  readonly format: SsisDataViewerExportFormat
  readonly rows: number
  readonly bytes: number
  readonly transposed: boolean
  readonly capped: number
}

export interface SsisStartExecutionInput {
  readonly packageId: string
  readonly scope: SsisExecutionScope
  readonly targetExecutableId?: string
  readonly selectedExecutableIds?: readonly string[]
  readonly pauseAtStart?: boolean
  readonly dataViewers?: readonly SsisDataViewerAttachSpec[]
}

export interface SsisResumeExecutionInput {
  readonly runId: string
}

export interface SsisStopExecutionInput {
  readonly runId: string
}

export interface SsisExecutionLogEntry {
  readonly seq: number
  readonly timestamp: string
  readonly level: SsisExecutionLogLevel
  readonly source: string
  readonly message: string
  readonly code?: number
  readonly rows?: number
  readonly hostOrigin?: string
}

export interface SsisNodeExecutionUpdate {
  readonly executableId?: string
  readonly refId?: string
  readonly name?: string
  readonly status: SsisNodeExecutionStatus
  readonly durationMs?: number
  readonly startedAtMs?: number
  readonly endedAtMs?: number
  readonly hostOrigin?: string
  /** Set by the .NET engine for what runs inside a child package, whose paths and ids can equal the caller's. */
  readonly nodeId?: string
  /** The node this one runs in: its container or package, or for a child package the task that called it. */
  readonly parentNodeId?: string
  readonly kind?: string
}

export interface SsisPathRowCountUpdate {
  readonly pathId?: string
  readonly pathName?: string
  readonly sourceName?: string
  readonly destName?: string
  readonly rows: number
  readonly active: boolean
}

export type SsisExecutionEvent =
  | {
      readonly type: 'started'
      readonly runId: string
      readonly packageId: string
      readonly packageName: string
      readonly scope: SsisExecutionScope
      readonly targetBand: SsisHostTargetBand
      readonly targetKind?: SsisExecutionTargetKind
      readonly ssisHostPid: number
      readonly skippedExecutableIds: readonly string[]
    }
  | {
      readonly type: 'paused'
      readonly runId: string
      readonly packageId: string
      readonly ssisHostPid: number
      readonly scriptProxyPid?: number
      readonly targetBand: SsisHostTargetBand
      readonly targetKind?: SsisExecutionTargetKind
      readonly scope: SsisExecutionScope
      readonly message: string
    }
  | {
      readonly type: 'resumed'
      readonly runId: string
      readonly packageId: string
      readonly ssisHostPid: number
    }
  | {
      readonly type: 'scriptProxy'
      readonly runId: string
      readonly packageId: string
      readonly ssisHostPid: number
      readonly scriptProxyPid: number
    }
  | {
      readonly type: 'nodeStatus'
      readonly runId: string
      readonly packageId: string
      readonly updates: readonly SsisNodeExecutionUpdate[]
    }
  | {
      readonly type: 'rowCounts'
      readonly runId: string
      readonly packageId: string
      readonly updates: readonly SsisPathRowCountUpdate[]
    }
  | {
      readonly type: 'log'
      readonly runId: string
      readonly packageId: string
      readonly entries: readonly SsisExecutionLogEntry[]
      readonly droppedCount?: number
    }
  | {
      readonly type: 'viewerMeta'
      readonly runId: string
      readonly packageId: string
      readonly viewerId: string
      readonly taskId: string
      readonly pathId: string
      readonly pathName: string
      readonly iterationIndex: number
      readonly columns: readonly SsisDataViewerColumn[]
      readonly optimizedOutCount: number
      readonly columnsTruncated: boolean
      readonly paused: boolean
    }
  | {
      readonly type: 'viewerBatch'
      readonly runId: string
      readonly packageId: string
      readonly viewerId: string
      readonly seq: number
      readonly iterationIndex: number
      readonly bufferIndex: number
      readonly rows: readonly (readonly (string | null)[])[]
      readonly totalRowsSeen: number
      readonly rowsSampled: number
      readonly truncatedCells: number
      readonly rowsCapped: boolean
      readonly bytesCapped: boolean
      readonly paused: boolean
      readonly endOfRowset: boolean
    }
  | {
      readonly type: 'viewerStatus'
      readonly runId: string
      readonly packageId: string
      readonly viewerId: string
      readonly state: string
      readonly iterationIndex: number
      readonly totalRowsSeen: number
      readonly rowsSampled: number
    }
  | {
      /** Rows of a viewer that main could not accept, as a running total for the run. */
      readonly type: 'viewerOmitted'
      readonly runId: string
      readonly packageId: string
      readonly viewerId: string
      readonly omittedRows: number
    }
  | {
      readonly type: 'completed'
      readonly runId: string
      readonly packageId: string
      readonly status: 'succeeded' | 'failed' | 'cancelled'
      readonly elapsedMs: number
      readonly ssisHostPid?: number
      readonly scriptProxyPid?: number
      readonly errorCount: number
      readonly warningCount: number
      readonly droppedEvents: number
      readonly message: string
      readonly code?: string
      readonly spans?: readonly SsisExecutionSpan[]
      readonly nodeStats?: readonly SsisNodePerfStat[]
      readonly spansTruncated?: boolean
      readonly totalSpanCount?: number
    }

export type SsisStartExecutionResult =
  | {
      readonly supported: true
      readonly runId: string
      readonly packageId: string
      readonly packageName: string
      readonly scope: SsisExecutionScope
      readonly targetBand: SsisHostTargetBand
      readonly pauseAtStart: boolean
    }
  | {
      readonly supported: false
      readonly reason: 'windows-only' | 'runtime-missing' | 'host-unavailable'
      readonly message: string
    }

export interface SsisResumeExecutionResult {
  readonly runId: string
  readonly resumed: boolean
  readonly found: boolean
}

export interface SsisStopExecutionResult {
  readonly runId: string
  readonly stopped: boolean
  readonly found: boolean
  readonly forced?: boolean
}

export interface SsisActiveExecutionSnapshot {
  readonly runId: string
  readonly packageId: string
  readonly packageName: string
  readonly scope: SsisExecutionScope
  readonly status: SsisExecutionStatus
  readonly targetBand: SsisHostTargetBand
  /** The kind of target this run started on, which stays the same when another target is picked during it. */
  readonly targetKind?: SsisExecutionTargetKind
  readonly startedAt: string
  readonly ssisHostPid?: number
  readonly scriptProxyPid?: number
  readonly pauseMessage?: string
}

export const ssisDataViewerAttachSpecSchema = z.object({
  viewerId: z.string().min(1).max(ssisDataViewerLimits.maxViewerIdChars),
  taskId: z.string().min(1).max(ssisExecutionLimits.maxIdChars),
  pathId: z.string().min(1).max(ssisExecutionLimits.maxIdChars),
  pathName: z.string().min(1).max(ssisExecutionLimits.maxSourceChars),
  startId: z.string().min(1).max(ssisExecutionLimits.maxIdChars).optional(),
  endId: z.string().min(1).max(ssisExecutionLimits.maxIdChars).optional(),
  startPaused: z.boolean().optional()
}).strict()

export const ssisStartExecutionSchema = z.object({
  packageId: z.string().min(1).max(256),
  scope: z.enum(ssisExecutionScopes),
  targetExecutableId: z.string().min(1).max(ssisExecutionLimits.maxIdChars).optional(),
  selectedExecutableIds: z.array(z.string().min(1).max(ssisExecutionLimits.maxIdChars)).max(ssisExecutionLimits.maxSelectedExecutables).optional(),
  pauseAtStart: z.boolean().optional(),
  dataViewers: z.array(ssisDataViewerAttachSpecSchema).max(ssisDataViewerLimits.maxViewersPerRun).optional()
}).strict().superRefine((val, ctx) => {
  if (val.scope === 'container' && !val.targetExecutableId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Single-container execution requires targetExecutableId.', path: ['targetExecutableId'] })
  }
  if (val.scope === 'subset' && (!val.selectedExecutableIds || val.selectedExecutableIds.length === 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Partial subset execution requires at least one selected executable.', path: ['selectedExecutableIds'] })
  }
})

export const ssisResumeExecutionSchema = z.object({
  runId: z.string().min(1).max(ssisExecutionLimits.maxRunIdChars)
}).strict()

export const ssisStopExecutionSchema = z.object({
  runId: z.string().min(1).max(ssisExecutionLimits.maxRunIdChars)
}).strict()

export const ssisDataViewerControlSchema = z.object({
  runId: z.string().min(1).max(ssisExecutionLimits.maxRunIdChars),
  viewerId: z.string().min(1).max(ssisDataViewerLimits.maxViewerIdChars),
  action: z.enum(ssisDataViewerActions)
}).strict()

export const ssisDataViewerScrubSchema = z.object({
  runId: z.string().min(1).max(ssisExecutionLimits.maxRunIdChars).optional(),
  viewerId: z.string().min(1).max(ssisDataViewerLimits.maxViewerIdChars).optional(),
  packageId: z.string().min(1).max(256).optional()
}).strict()

export const ssisExecutionSpanSchema = z.object({
  spanId: z.string().min(1).max(ssisExecutionLimits.maxSourceChars + 32),
  nodeId: z.string().min(1).max(ssisExecutionLimits.maxIdChars),
  parentNodeId: z.string().min(1).max(ssisExecutionLimits.maxIdChars).optional(),
  executableId: z.string().min(1).max(ssisExecutionLimits.maxIdChars).optional(),
  executableName: z.string().min(1).max(ssisExecutionLimits.maxSourceChars),
  executablePath: z.string().min(1).max(ssisExecutionLimits.maxIdChars).optional(),
  kind: z.string().min(1).max(64),
  status: z.enum(ssisTerminalSpanStatuses),
  startedAtMs: z.number().int().min(0),
  endedAtMs: z.number().int().min(0),
  durationMs: z.number().int().min(0),
  iterationIndex: z.number().int().min(1),
  rowsProcessed: z.number().int().min(0).optional(),
  rowsPerSec: z.number().finite().min(0).optional(),
  hostOrigin: z.string().min(1).max(160).optional()
}).strict()

export const ssisNodePerfStatSchema = z.object({
  nodeId: z.string().min(1).max(ssisExecutionLimits.maxIdChars),
  parentNodeId: z.string().min(1).max(ssisExecutionLimits.maxIdChars).optional(),
  executableId: z.string().min(1).max(ssisExecutionLimits.maxIdChars).optional(),
  executableName: z.string().min(1).max(ssisExecutionLimits.maxSourceChars),
  executablePath: z.string().min(1).max(ssisExecutionLimits.maxIdChars).optional(),
  kind: z.string().min(1).max(64),
  status: z.enum(ssisTerminalSpanStatuses),
  minStartMs: z.number().int().min(0),
  maxEndMs: z.number().int().min(0),
  totalDurationMs: z.number().int().min(0),
  executionCount: z.number().int().min(1),
  rowsProcessed: z.number().int().min(0).optional(),
  rowsPerSec: z.number().finite().min(0).optional(),
  hostOrigin: z.string().min(1).max(160).optional()
}).strict()

export const ssisDataViewerExportSchema = z.object({
  runId: z.string().min(1).max(ssisExecutionLimits.maxRunIdChars),
  viewerId: z.string().min(1).max(ssisDataViewerLimits.maxViewerIdChars),
  format: z.enum(ssisDataViewerExportFormats).optional(),
  includeHeaders: z.boolean().optional(),
  nullText: z.enum(['empty', 'NULL']).optional(),
  transposed: z.boolean().optional(),
  headerColumn: z.number().int().min(0).max(ssisDataViewerLimits.maxColumns - 1).optional(),
  suggestedName: z.string().min(1).max(ssisDataViewerLimits.maxSuggestedNameChars).optional(),
  rowOrder: z.array(z.number().int().min(0).max(ssisDataViewerLimits.maxRowsPerViewer - 1)).max(ssisDataViewerLimits.maxRowsPerViewer).optional()
}).strict().superRefine((val, ctx) => {
  if (val.headerColumn !== undefined && val.transposed !== true) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'headerColumn requires transposed: true.', path: ['headerColumn'] })
  }
})
