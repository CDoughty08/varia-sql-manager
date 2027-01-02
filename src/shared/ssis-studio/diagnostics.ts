// Shared contracts & strict Zod schemas for PR 7G: Offline SSIS Best-Practices Linter (SSIS001-SSIS013)
// and Explicit On-Demand "Validate Package" via Windows Varia.SsisHost.
import { z } from 'zod'
import type { SsisStudioCompiledScriptRef } from './deploy.ts'
import type { SsisScriptOpenInput } from './script-lang.ts'

export const ssisDiagnosticSeverities = ['error', 'warning', 'info'] as const
export type SsisDiagnosticSeverity = typeof ssisDiagnosticSeverities[number]

export const ssisDiagnosticSources = ['linter', 'validate', 'build'] as const
export type SsisDiagnosticSource = typeof ssisDiagnosticSources[number]

export const ssisDiagnosticSurfaces = ['controlFlow', 'dataFlow', 'eventHandlers', 'connections', 'variables', 'package', 'scripts'] as const
export type SsisDiagnosticSurface = typeof ssisDiagnosticSurfaces[number]

export const ssisDiagnosticsLimits = {
  maxDiagnostics: 2_000,
  maxIdChars: 4096,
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
  /** The source belongs to a script session, never an arbitrary compiler-supplied file path. */
  readonly scriptLocation?: {
    readonly script: SsisScriptOpenInput
    readonly file: string
    readonly line: number
    readonly column: number
  }
}

export interface MergedSsisDiagnostic {
  readonly item: SsisDiagnosticItem
  readonly severity: SsisDiagnosticSeverity
  readonly sources: readonly SsisDiagnosticSource[]
}

export interface SsisDiagnosticCounts {
  readonly total: number
  readonly errors: number
  readonly warnings: number
  readonly infos: number
  readonly linterCount: number
  readonly validateCount: number
}

function diagnosticSeverityRank(severity: SsisDiagnosticSeverity): number {
  if (severity === 'error') return 0
  if (severity === 'warning') return 1
  return 2
}

export function diagnosticTargetLabel(diag: SsisDiagnosticItem, packageName = ''): string {
  return diag.objectName || diag.subComponent || diag.surface || packageName
}

function diagnosticMergeKey(diag: SsisDiagnosticItem, packageName: string): string {
  const code = diag.code.trim().toLowerCase()
  const target = diagnosticTargetLabel(diag, packageName).trim().toLowerCase()
  const message = diag.message.trim()
  return `${code}\0${target}\0${message}`
}

/**
 * Merges matching Validate and Linter findings (same code, target, message, and node where both name one) into one row carrying
 * both source labels so badges and totals never double-count findings reported by both engines.
 */
export function mergeSsisDiagnostics(
  validationDiagnostics: readonly SsisDiagnosticItem[],
  linterDiagnostics: readonly SsisDiagnosticItem[],
  packageName = ''
): readonly MergedSsisDiagnostic[] {
  const linterPool = new Map<string, SsisDiagnosticItem[]>()
  for (const item of linterDiagnostics) {
    const key = diagnosticMergeKey(item, packageName)
    const list = linterPool.get(key)
    if (list) list.push(item)
    else linterPool.set(key, [item])
  }
  // Two tasks in different containers can have one name, so ids decide where both sides have them: every exact pair is
  // made first, and what is left pairs only where a side has no id.
  const partners = new Map<SsisDiagnosticItem, SsisDiagnosticItem>()
  const pair = (matches: (v: SsisDiagnosticItem, l: SsisDiagnosticItem) => boolean) => {
    for (const v of validationDiagnostics) {
      if (partners.has(v)) continue
      const candidates = linterPool.get(diagnosticMergeKey(v, packageName))
      const at = candidates?.findIndex(l => matches(v, l)) ?? -1
      if (at >= 0) partners.set(v, candidates!.splice(at, 1)[0]!)
    }
  }
  pair((v, l) => v.nodeId === l.nodeId)
  pair((v, l) => !v.nodeId || !l.nodeId)

  const merged: MergedSsisDiagnostic[] = []
  for (const v of validationDiagnostics) {
    const l = partners.get(v)
    if (!l) {
      merged.push({ item: v, severity: v.severity, sources: [v.source] })
      continue
    }
    const severity = diagnosticSeverityRank(v.severity) <= diagnosticSeverityRank(l.severity) ? v.severity : l.severity
    // Validate's fields win where it has them.
    const given = Object.fromEntries(Object.entries(v).filter(([, value]) => value !== undefined && value !== null)) as unknown as SsisDiagnosticItem
    const ruleTitle = l.ruleTitle ?? v.ruleTitle
    merged.push({ item: { ...l, ...given, severity, ...(ruleTitle ? { ruleTitle } : {}) }, severity, sources: ['validate', 'linter'] })
  }

  for (const remaining of linterPool.values()) {
    for (const l of remaining) merged.push({ item: l, severity: l.severity, sources: [l.source] })
  }

  return merged.sort((a, b) => {
    const rankDiff = diagnosticSeverityRank(a.severity) - diagnosticSeverityRank(b.severity)
    if (rankDiff !== 0) return rankDiff
    const aHasValidate = a.sources.includes('validate')
    const bHasValidate = b.sources.includes('validate')
    if (aHasValidate !== bHasValidate) return aHasValidate ? -1 : 1
    return a.item.code.localeCompare(b.item.code)
  })
}

export function countMergedDiagnostics(merged: readonly MergedSsisDiagnostic[]): SsisDiagnosticCounts {
  let errors = 0
  let warnings = 0
  let infos = 0
  let linterCount = 0
  let validateCount = 0
  for (const entry of merged) {
    if (entry.severity === 'error') errors++
    else if (entry.severity === 'warning') warnings++
    else infos++
    if (entry.sources.includes('linter')) linterCount++
    if (entry.sources.includes('validate')) validateCount++
  }
  return { total: merged.length, errors, warnings, infos, linterCount, validateCount }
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
  readonly requiresIsolatedWindowsHost?: boolean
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
      readonly compiledScripts?: readonly SsisStudioCompiledScriptRef[]
      readonly forLocalDotNet?: boolean
      readonly useConnectionPasswords?: boolean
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
