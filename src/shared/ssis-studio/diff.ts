// Shared contracts & strict Zod schemas for PR 7E — Semantic SSIS Git Diff
// (4-Layer + Symmetric In-Memory Staging + Hardened Git & GitHub/GHE PR Link Comparison).
import { z } from 'zod'

export const ssisDiffFileKinds = ['dtsx', 'dtproj', 'params', 'conmgr', 'script'] as const
export type SsisDiffFileKind = typeof ssisDiffFileKinds[number]

export const ssisDiffLanguages = ['googlesql', 'sql', 'csharp', 'powershell', 'json', 'xml', 'plaintext'] as const
export type SsisDiffLanguage = typeof ssisDiffLanguages[number]

export const ssisSemanticDiffChangeKinds = ['added', 'modified', 'removed', 'unchanged'] as const
export type SsisSemanticDiffChangeKind = typeof ssisSemanticDiffChangeKinds[number]

export const ssisDiffOverlayKinds = ['added', 'modified', 'removed'] as const
export type SsisDiffOverlayKind = typeof ssisDiffOverlayKinds[number]

export const ssisDiffModes = ['workingTree', 'branchToBranch', 'prLink', 'localFile'] as const
export type SsisDiffMode = typeof ssisDiffModes[number]

export const ssisDiffLimits = {
  maxInlineTotalBytes: 1_572_864, // 1.5 MiB combined inline fast-path ceiling
  maxChunkBytes: 2 * 1024 * 1024, // 2 MiB per DiffBlobStageStore chunk
  maxBlobBytes: 32 * 1024 * 1024, // 32 MiB per blob
  maxRevspecChars: 128,
  maxPrInputChars: 512,
  maxRelPathChars: 1024,
  maxFileIdChars: 128
} as const

/** Hardened revspec pattern: allows hyphenated branch names like `prerelease/ssis-studio`, refuses leading `-`, `..`, whitespace, and control chars. */
export const SSIS_GIT_REVSPEC_REGEX = /^[A-Za-z0-9._/~^@{}][A-Za-z0-9._/~^@{}-]{0,127}$/

export function isValidGitRevspec(rev: string): boolean {
  if (!rev || rev.length > ssisDiffLimits.maxRevspecChars) return false
  if (rev.startsWith('-')) return false
  if (rev.includes('..') || rev.includes('@{') && rev.includes('\0')) return false
  if (/[\s\x00-\x1f\x7f\\:?*[\]]/.test(rev)) return false
  return SSIS_GIT_REVSPEC_REGEX.test(rev)
}

export interface SsisGitRefItem {
  readonly name: string
  readonly shortName: string
  readonly kind: 'branch' | 'remote' | 'tag'
  readonly sha: string
  readonly isHead?: boolean
}

export interface SsisGitRemoteInfo {
  readonly name: string
  readonly host: string
  readonly owner: string
  readonly repo: string
  readonly protocol: 'https' | 'ssh'
}

export interface SsisGitChangedFile {
  readonly relativePath: string
  readonly fileName: string
  readonly fileKind: SsisDiffFileKind
  readonly status: 'added' | 'modified' | 'removed' | 'renamed'
  readonly oldRelativePath?: string
  readonly projectId?: string
  readonly packageId?: string
}

export interface SsisGitDiffContextResult {
  readonly isGitRepo: boolean
  readonly trusted: boolean
  readonly gitAvailable: boolean
  readonly ghAvailable: boolean
  readonly currentBranch?: string
  readonly headSha?: string
  readonly refs: readonly SsisGitRefItem[]
  readonly remotes: readonly SsisGitRemoteInfo[]
  readonly changedFiles: readonly SsisGitChangedFile[]
  readonly notice?: string
}

export interface SsisBranchDiffListResult {
  readonly baseRef: string
  readonly headRef: string
  readonly useMergeBase: boolean
  readonly baseSha: string
  readonly headSha: string
  readonly effectiveBaseSha: string
  readonly mergeBaseSha?: string
  readonly changedFiles: readonly SsisGitChangedFile[]
}

export interface SsisPrDiffResolution {
  readonly prNumber: number
  readonly title: string
  readonly url: string
  readonly host: string
  readonly owner: string
  readonly repo: string
  readonly remoteName: string
  readonly baseRef: string
  readonly headRef: string
  readonly baseSha: string
  readonly headSha: string
  readonly mergeBaseSha: string
  readonly state?: string
  readonly author?: string
  readonly resolvedVia: 'gh' | 'gitFetch'
  readonly changedFiles: readonly SsisGitChangedFile[]
}

export interface SsisDiffPickedFile {
  readonly fileId: string
  readonly fileName: string
  readonly fileKind: SsisDiffFileKind
  readonly sizeBytes: number
}

export interface SsisSemanticDiffPropertyDto {
  readonly path: string
  readonly label: string
  readonly changeKind: SsisSemanticDiffChangeKind
  readonly beforeValue: string | null
  readonly afterValue: string | null
  readonly language: SsisDiffLanguage
  readonly isSensitive: boolean
  readonly isCodeLike: boolean
}

export interface SsisSemanticDiffItemDto {
  readonly id: string
  readonly category: string
  readonly name: string
  readonly changeKind: SsisSemanticDiffChangeKind
  readonly objectType: string | null
  readonly parentId: string | null
  readonly canvasNodeId: string | null
  readonly dataFlowTaskId: string | null
  readonly summary: string | null
  readonly properties: readonly SsisSemanticDiffPropertyDto[]
}

export interface SsisDiffCanvasNodeDto {
  readonly id: string
  readonly name: string
  readonly kind: string
  readonly creationName: string
  readonly isContainer: boolean
  readonly parentId: string | null
  readonly disabled: boolean
  readonly diffStatus: SsisSemanticDiffChangeKind
}

export interface SsisDiffCanvasEdgeDto {
  readonly id: string
  readonly fromId: string
  readonly toId: string
  readonly value: string
  readonly evalOp: string
  readonly expression: string | null
  readonly logicalAnd: boolean
  readonly diffStatus: SsisSemanticDiffChangeKind
}

export interface SsisDiffControlFlowCanvasDto {
  readonly nodes: readonly SsisDiffCanvasNodeDto[]
  readonly edges: readonly SsisDiffCanvasEdgeDto[]
  readonly overlays: Readonly<Record<string, SsisDiffOverlayKind>>
}

export interface SsisDiffDataFlowNodeDto {
  readonly id: string
  readonly name: string
  readonly componentClassId: string
  readonly role: string
  readonly kind: string
  readonly displayLabel: string
  readonly columnCount: number
  readonly diffStatus: SsisSemanticDiffChangeKind
}

export interface SsisDiffDataFlowEdgeDto {
  readonly id: string
  readonly sourceComponentId: string
  readonly targetComponentId: string
  readonly name: string
  readonly isErrorOutput: boolean
  readonly diffStatus: SsisSemanticDiffChangeKind
}

export interface SsisDiffDataFlowCanvasDto {
  readonly taskId: string
  readonly taskName: string
  readonly components: readonly SsisDiffDataFlowNodeDto[]
  readonly paths: readonly SsisDiffDataFlowEdgeDto[]
  readonly overlays: Readonly<Record<string, SsisDiffOverlayKind>>
}

export interface SsisDiffCodeDocumentDto {
  readonly beforeText: string
  readonly afterText: string
  readonly language: SsisDiffLanguage
  readonly addedLines: number
  readonly removedLines: number
}

export interface SsisSemanticDiffResultDto {
  readonly fileKind: SsisDiffFileKind
  readonly fileStatus: SsisSemanticDiffChangeKind
  readonly hintsLoaded: boolean
  readonly wasEncrypted: boolean
  readonly locked: boolean
  readonly lockedCode: string | null
  readonly lockedMessage: string | null
  readonly addedCount: number
  readonly modifiedCount: number
  readonly removedCount: number
  readonly items: readonly SsisSemanticDiffItemDto[]
  readonly controlFlowCanvas: SsisDiffControlFlowCanvasDto | null
  readonly dataFlowCanvases: readonly SsisDiffDataFlowCanvasDto[]
  readonly codeDocument: SsisDiffCodeDocumentDto | null
  readonly relativePath?: string
  readonly beforeLabel?: string
  readonly afterLabel?: string
  readonly projectId?: string
}

// Strict renderer -> main Zod schemas
const revspecSchema = z.string().trim().min(1).max(ssisDiffLimits.maxRevspecChars).refine(isValidGitRevspec, {
  message: 'Invalid Git revision specification.'
})

const relPathSchema = z.string().trim().min(1).max(ssisDiffLimits.maxRelPathChars)

export const ssisDiffContextInputSchema = z.object({
  solutionId: z.string().trim().min(1).max(128).optional(),
  projectId: z.string().trim().min(1).max(128).optional(),
  baseRef: revspecSchema.optional()
}).strict()

export const ssisDiffListBranchFilesSchema = z.object({
  solutionId: z.string().trim().min(1).max(128).optional(),
  projectId: z.string().trim().min(1).max(128).optional(),
  baseRef: revspecSchema,
  headRef: revspecSchema,
  useMergeBase: z.boolean().optional()
}).strict()

export const ssisDiffLoadPrSchema = z.object({
  solutionId: z.string().trim().min(1).max(128).optional(),
  projectId: z.string().trim().min(1).max(128).optional(),
  prInput: z.string().trim().min(1).max(ssisDiffLimits.maxPrInputChars),
  baseRefOverride: revspecSchema.optional()
}).strict()

export const ssisDiffCompareInputSchema = z.object({
  mode: z.enum(ssisDiffModes),
  solutionId: z.string().trim().min(1).max(128).optional(),
  projectId: z.string().trim().min(1).max(128).optional(),
  packageId: z.string().trim().min(1).max(128).optional(),
  relativePath: relPathSchema.optional(),
  oldRelativePath: relPathSchema.optional(),
  fileKind: z.enum(ssisDiffFileKinds).optional(),
  baseRef: revspecSchema.optional(),
  headRef: revspecSchema.optional(),
  useMergeBase: z.boolean().optional(),
  beforeFileId: z.string().trim().min(1).max(ssisDiffLimits.maxFileIdChars).optional(),
  afterFileId: z.string().trim().min(1).max(ssisDiffLimits.maxFileIdChars).optional(),
  beforeLabel: z.string().trim().min(1).max(200).optional(),
  afterLabel: z.string().trim().min(1).max(200).optional()
}).strict()

export type SsisDiffContextInput = z.infer<typeof ssisDiffContextInputSchema>
export type SsisDiffListBranchFilesInput = z.infer<typeof ssisDiffListBranchFilesSchema>
export type SsisDiffLoadPrInput = z.infer<typeof ssisDiffLoadPrSchema>
export type SsisDiffCompareInput = z.infer<typeof ssisDiffCompareInputSchema>

// Main-only Varia.Backend RPC shapes
export interface BackendSsisDiffSide {
  readonly kind: 'absent' | 'inline' | 'staged' | 'workspacePath'
  readonly inlineText?: string
  readonly inlineBase64?: string
  readonly stageId?: string
  readonly path?: string
}

export interface SsisStudioDiffMainMethods {
  'ssisStudio.diff.stageBegin': {
    params: {
      readonly solutionSessionId: string
      readonly totalBytes: number
      readonly expectedChunks: number
    }
    result: {
      readonly stageId: string
      readonly maxChunkBytes: number
    }
  }
  'ssisStudio.diff.stageChunk': {
    params: {
      readonly solutionSessionId: string
      readonly stageId: string
      readonly index: number
      readonly dataBase64: string
    }
    result: {
      readonly stageId: string
      readonly receivedChunks: number
      readonly receivedBytes: number
    }
  }
  'ssisStudio.diff.stageAbort': {
    params: {
      readonly solutionSessionId: string
      readonly stageId: string
    }
    result: {
      readonly aborted: boolean
    }
  }
  'ssisStudio.diff.semantic': {
    params: {
      readonly fileKind: SsisDiffFileKind
      readonly before: BackendSsisDiffSide
      readonly after: BackendSsisDiffSide
      readonly solutionSessionId?: string
      readonly rootPath?: string
      readonly projectDirectory?: string
      readonly projectKey?: string
      readonly relativePath?: string
    }
    result: SsisSemanticDiffResultDto
  }
}
