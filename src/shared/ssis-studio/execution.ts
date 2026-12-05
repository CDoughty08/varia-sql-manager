// Shared DTOs and strict zod schemas for PR 5B local SSIS package execution, partial subset runs,
// live IDTSEvents / row count streaming, and Pause-at-Start debugger attach gate.
// Erasable TypeScript so Node type stripping can import it directly in tests.
import { z } from 'zod'
import type { SsisHostTargetBand } from '../ssis-host/methods.ts'

export const ssisExecutionScopes = ['package', 'container', 'subset'] as const
export type SsisExecutionScope = typeof ssisExecutionScopes[number]

export const ssisExecutionStatuses = ['idle', 'starting', 'paused', 'running', 'succeeded', 'failed', 'cancelled'] as const
export type SsisExecutionStatus = typeof ssisExecutionStatuses[number]

export const ssisNodeExecutionStatuses = ['pending', 'running', 'succeeded', 'failed', 'skipped', 'cancelled'] as const
export type SsisNodeExecutionStatus = typeof ssisNodeExecutionStatuses[number]

export const ssisExecutionLogLevels = ['error', 'warning', 'info', 'progress', 'rows'] as const
export type SsisExecutionLogLevel = typeof ssisExecutionLogLevels[number]

export const ssisExecutionLimits = {
  maxSelectedExecutables: 512,
  maxIdChars: 1024,
  maxRunIdChars: 64,
  maxLogEntries: 2000,
  maxMessageChars: 2048,
  maxSourceChars: 260
} as const

export interface SsisStartExecutionInput {
  readonly packageId: string
  readonly scope: SsisExecutionScope
  readonly targetExecutableId?: string
  readonly selectedExecutableIds?: readonly string[]
  readonly pauseAtStart?: boolean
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
}

export interface SsisNodeExecutionUpdate {
  readonly executableId?: string
  readonly refId?: string
  readonly name?: string
  readonly status: SsisNodeExecutionStatus
  readonly durationMs?: number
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
  readonly startedAt: string
  readonly ssisHostPid?: number
  readonly scriptProxyPid?: number
  readonly pauseMessage?: string
}

export const ssisStartExecutionSchema = z.object({
  packageId: z.string().min(1).max(256),
  scope: z.enum(ssisExecutionScopes),
  targetExecutableId: z.string().min(1).max(ssisExecutionLimits.maxIdChars).optional(),
  selectedExecutableIds: z.array(z.string().min(1).max(ssisExecutionLimits.maxIdChars)).max(ssisExecutionLimits.maxSelectedExecutables).optional(),
  pauseAtStart: z.boolean().optional()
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
