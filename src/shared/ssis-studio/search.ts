// Shared contracts & strict Zod schemas for SSIS Studio Solution Search & Find All References (PR 7C).
// Erasable TypeScript so Node scripts and Vitest can import directly.
import { z } from 'zod'

export const ssisSearchCategories = [
  'sql',
  'expressions',
  'variables',
  'connections',
  'scripts',
  'components'
] as const
export type SsisSearchCategory = typeof ssisSearchCategories[number]

export const ssisSearchSurfaces = [
  'controlFlow',
  'dataFlow',
  'eventHandlers',
  'variables',
  'projectParams',
  'connections',
  'script'
] as const
export type SsisSearchSurface = typeof ssisSearchSurfaces[number]

export const ssisSymbolKinds = [
  'auto',
  'variable',
  'parameter',
  'connection',
  'table',
  'component'
] as const
export type SsisSymbolKind = typeof ssisSymbolKinds[number]

export const ssisReferenceKinds = [
  'declaration',
  'expression',
  'sql',
  'connectionBinding',
  'variableBinding',
  'script',
  'component'
] as const
export type SsisReferenceKind = typeof ssisReferenceKinds[number]

export const ssisSearchLimits = {
  maxFiles: 2_000,
  maxMatches: 500,
  maxSnippetChars: 240,
  maxPatternChars: 256,
  regexTimeoutMs: 250
} as const

/** Renderer-safe opaque jump target (never carries raw filesystem paths). */
export interface SsisSearchJumpTarget {
  readonly solutionId?: string
  readonly projectId?: string
  readonly packageId?: string
  readonly surface: SsisSearchSurface
  readonly nodeId?: string
  readonly nodeCandidates?: readonly string[]
  readonly parentTaskId?: string
  readonly parentTaskCandidates?: readonly string[]
  readonly scriptPath?: string
  readonly line?: number
  readonly column?: number
}

export interface SsisSolutionSearchMatch {
  readonly category: SsisSearchCategory
  readonly projectName: string
  readonly packageName?: string
  readonly symbolName: string
  readonly locationLabel: string
  readonly snippet: string
  readonly matchStart: number
  readonly matchLength: number
  readonly referenceKind?: SsisReferenceKind
  readonly target: SsisSearchJumpTarget
}

export interface SsisSolutionSearchInput {
  readonly pattern: string
  readonly categories?: readonly SsisSearchCategory[]
  readonly solutionId?: string
  readonly projectId?: string
  readonly caseSensitive?: boolean
  readonly wholeWord?: boolean
  readonly useRegex?: boolean
  readonly maxMatches?: number
  readonly forceRefresh?: boolean
  readonly requestId?: string
}

export interface SsisFindReferencesInput {
  readonly symbolName: string
  readonly symbolKind?: SsisSymbolKind
  readonly solutionId?: string
  readonly projectId?: string
  readonly maxMatches?: number
  readonly forceRefresh?: boolean
  readonly requestId?: string
}

export interface SsisSolutionSearchResult {
  readonly matches: readonly SsisSolutionSearchMatch[]
  readonly totalMatches: number
  readonly truncated: boolean
  readonly timedOut: boolean
  readonly filesIndexed: number
  readonly filesTruncated: boolean
  readonly fromCache: boolean
  readonly lockedProjectsSkipped: readonly string[]
  readonly elapsedMs: number
  readonly normalizedSymbol?: string
  readonly symbolKind?: SsisSymbolKind
}

const noNulString = (max: number, min = 0) => z.string().min(min).max(max).refine(s => !s.includes('\0'), 'NUL character is not allowed.')

export const ssisSearchQuerySchema = z.object({
  pattern: noNulString(ssisSearchLimits.maxPatternChars, 0),
  categories: z.array(z.enum(ssisSearchCategories)).max(ssisSearchCategories.length).optional(),
  solutionId: noNulString(128, 1).optional(),
  projectId: noNulString(128, 1).optional(),
  caseSensitive: z.boolean().optional(),
  wholeWord: z.boolean().optional(),
  useRegex: z.boolean().optional(),
  maxMatches: z.number().int().min(1).max(ssisSearchLimits.maxMatches).optional(),
  forceRefresh: z.boolean().optional(),
  requestId: noNulString(128, 1).optional()
}).strict()

export const ssisFindReferencesSchema = z.object({
  symbolName: noNulString(ssisSearchLimits.maxPatternChars, 1),
  symbolKind: z.enum(ssisSymbolKinds).optional(),
  solutionId: noNulString(128, 1).optional(),
  projectId: noNulString(128, 1).optional(),
  maxMatches: z.number().int().min(1).max(ssisSearchLimits.maxMatches).optional(),
  forceRefresh: z.boolean().optional(),
  requestId: noNulString(128, 1).optional()
}).strict()

// ============================================================================
// Main-only Varia.Backend RPC shapes (never exposed in renderer requestSchemas)
// ============================================================================

export interface BackendSsisSearchProjectTarget {
  readonly projectKey: string
  readonly projectName: string
  readonly rootPath: string
  readonly projectPath: string
  readonly locked?: boolean
  readonly unloaded?: boolean
}

export interface BackendSsisSearchStandaloneTarget {
  readonly rootPath: string
  readonly packagePath: string
  readonly packageName: string
  readonly locked?: boolean
}

export interface BackendSsisSearchMatch {
  readonly category: SsisSearchCategory
  readonly projectKey: string
  readonly projectName: string
  readonly packageRelativePath?: string
  readonly packageName?: string
  readonly surface: SsisSearchSurface
  readonly nodeId?: string
  readonly parentTaskId?: string
  readonly scriptRelativePath?: string
  readonly line: number
  readonly column: number
  readonly symbolName: string
  readonly locationLabel: string
  readonly snippet: string
  readonly matchStart: number
  readonly matchLength: number
  readonly referenceKind?: SsisReferenceKind
}

export interface BackendSsisSearchResult {
  readonly matches: readonly BackendSsisSearchMatch[]
  readonly totalMatches: number
  readonly truncated: boolean
  readonly timedOut: boolean
  readonly filesIndexed: number
  readonly filesTruncated: boolean
  readonly fromCache: boolean
  readonly lockedProjectsSkipped: readonly string[]
  readonly elapsedMs: number
  readonly normalizedSymbol?: string
  readonly symbolKind?: SsisSymbolKind
}

export interface SsisStudioSearchMainMethods {
  'ssisStudio.search.query': {
    params: {
      readonly solutionSessionId: string
      readonly pattern: string
      readonly projects?: readonly BackendSsisSearchProjectTarget[]
      readonly standalonePackage?: BackendSsisSearchStandaloneTarget
      readonly categories?: readonly SsisSearchCategory[]
      readonly projectKey?: string
      readonly caseSensitive?: boolean
      readonly wholeWord?: boolean
      readonly useRegex?: boolean
      readonly maxMatches?: number
      readonly forceRefresh?: boolean
    }
    result: BackendSsisSearchResult
  }
  'ssisStudio.search.references': {
    params: {
      readonly solutionSessionId: string
      readonly symbolName: string
      readonly symbolKind?: SsisSymbolKind
      readonly projects?: readonly BackendSsisSearchProjectTarget[]
      readonly standalonePackage?: BackendSsisSearchStandaloneTarget
      readonly projectKey?: string
      readonly maxMatches?: number
      readonly forceRefresh?: boolean
    }
    result: BackendSsisSearchResult
  }
}
