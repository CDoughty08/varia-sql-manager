// Shared contracts & strict Zod schemas for PR 7G: Offline SSIS Best-Practices Linter (SSIS001-SSIS012)
// and Explicit On-Demand "Validate Package" via Windows Varia.SsisHost.
import { z } from 'zod'

export const ssisDiagnosticSeverities = ['error', 'warning', 'info'] as const
export type SsisDiagnosticSeverity = typeof ssisDiagnosticSeverities[number]

export const ssisDiagnosticSources = ['linter', 'validate'] as const
export type SsisDiagnosticSource = typeof ssisDiagnosticSources[number]

export const ssisDiagnosticSurfaces = ['controlFlow', 'dataFlow', 'eventHandlers', 'connections', 'variables', 'package', 'scripts'] as const
export type SsisDiagnosticSurface = typeof ssisDiagnosticSurfaces[number]

export const ssisDiagnosticsLimits = {
  maxDiagnostics: 2_000,
  maxIdChars: 1024,
  maxCodeChars: 64,
  maxMessageChars: 4096,
  maxNameChars: 260,
  maxPathChars: 1024,
  maxStreamBytes: 64 * 1024 * 1024,
  inlineStreamMaxBytes: 10 * 1024 * 1024
} as const

export interface SsisDiagnosticItem {
  readonly code: string
  readonly severity: SsisDiagnosticSeverity
  readonly source: SsisDiagnosticSource
  readonly message: string
  readonly nodeId?: string
  readonly refId?: string
  readonly objectName?: string
  readonly surface?: SsisDiagnosticSurface
  readonly parentTaskId?: string
  readonly ruleTitle?: string
  readonly subComponent?: string
  readonly errorCode?: number
}

export interface SsisLintPackageInput {
  readonly packageId: string
  readonly requestId?: string
}

export interface SsisLintPackageResult {
  readonly packageId: string
  readonly packageName: string
  readonly protectionLevel: string
  readonly diagnostics: readonly SsisDiagnosticItem[]
  readonly errorCount: number
  readonly warningCount: number
  readonly infoCount: number
  readonly truncated: boolean
  readonly configLoaded: boolean
  readonly rulesEvaluated: number
  readonly ranAt: string
}

export interface SsisValidatePackageInput {
  readonly packageId: string
  readonly requestId?: string
}

export type SsisValidatePackageResult =
  | {
    readonly supported: false
    readonly reason: 'windows-only' | 'runtime-missing' | 'host-unavailable'
    readonly packageId: string
    readonly message: string
  }
  | {
    readonly supported: true
    readonly ok: boolean
    readonly status: 'succeeded' | 'failed' | 'cancelled' | 'unsupported'
    readonly mode: 'package' | 'project'
    readonly packageId: string
    readonly packageName: string
    readonly elapsedMs: number
    readonly diagnostics: readonly SsisDiagnosticItem[]
    readonly errorCount: number
    readonly warningCount: number
    readonly infoCount: number
    readonly truncated: boolean
    readonly message: string
    readonly code?: string
    readonly ranAt: string
  }

export interface BackendSsisLintPackageResult {
  readonly packageName: string
  readonly protectionLevel: string
  readonly diagnostics: readonly SsisDiagnosticItem[]
  readonly errorCount: number
  readonly warningCount: number
  readonly infoCount: number
  readonly truncated: boolean
  readonly configLoaded: boolean
  readonly rulesEvaluated: number
}

export interface BackendSsisBuildValidationProjectStreamResult {
  readonly projectName: string
  readonly packageEntryName: string
  readonly targetServerVersion: string
  readonly totalBytes: number
  readonly sha256: string
  readonly chunked: boolean
  readonly ispacBase64?: string | null
  readonly streamId?: string | null
  readonly chunkCount?: number | null
  readonly chunkBytes?: number | null
  readonly warnings: readonly string[]
}

export interface BackendSsisReadValidationStreamChunkResult {
  readonly streamId: string
  readonly chunkIndex: number
  readonly totalChunks: number
  readonly totalBytes: number
  readonly dataBase64: string
  readonly isLast: boolean
  readonly aborted: boolean
}

/** Main-only Varia.Backend RPCs for PR 7G diagnostics (linter + in-memory validation project stream). */
export interface SsisStudioDiagnosticsMainMethods {
  'ssisStudio.diagnostics.lintPackage': {
    params: {
      readonly rootPath: string
      readonly packagePath: string
      readonly projectPath?: string
      readonly solutionSessionId?: string
      readonly projectKey?: string
    }
    result: BackendSsisLintPackageResult
  }
  'ssisStudio.diagnostics.buildValidationProjectStream': {
    params: {
      readonly rootPath: string
      readonly projectPath: string
      readonly packagePath: string
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly inlineMaxBytes?: number
      readonly allowUserKeyForLocalHost?: boolean
    }
    result: BackendSsisBuildValidationProjectStreamResult
  }
  'ssisStudio.diagnostics.readValidationProjectStreamChunk': {
    params: {
      readonly streamId: string
      readonly chunkIndex: number
      readonly abort?: boolean
    }
    result: BackendSsisReadValidationStreamChunkResult
  }
}

const opaqueId = z.string().min(1).max(128)
const optionalRequestId = z.string().min(1).max(128).optional()

export const ssisLintPackageSchema = z.object({
  packageId: opaqueId,
  requestId: optionalRequestId
}).strict()

export const ssisValidatePackageSchema = z.object({
  packageId: opaqueId,
  requestId: optionalRequestId
}).strict()
