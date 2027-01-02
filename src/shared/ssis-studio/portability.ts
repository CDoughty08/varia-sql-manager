// Shared DTOs, strict zod schemas, and display helpers for Phase 8A SSIS Portability Analyzer,
// Execution Target Router, and 1-click Tier A -> Tier B Roslyn script migration (PR 8A-2).
// Erasable TypeScript so Node type stripping can import it directly in tests.
import { z } from 'zod'
import { boundedRecord } from '../zod-bounds.ts'
import type {
  SsisPortabilityFindingDto,
  SsisPortabilityRemediationDto,
  SsisPortabilityTier
} from './contracts.ts'

export type { SsisPortabilityTier }

export const ssisPortabilityTiers = [
  'nativeCrossPlatform',
  'translatedCrossPlatform',
  'windowsRequired',
  'missingDependency'
] as const satisfies readonly SsisPortabilityTier[]

export const ssisExecutionTargetKinds = [
  'localCrossPlatform',
  'localWindows',
  'remoteWindows',
  'hybridSplit'
] as const
export type SsisExecutionTargetKind = typeof ssisExecutionTargetKinds[number]

export const ssisExecutionTargetOs = ['win32', 'linux', 'darwin'] as const
export type SsisExecutionTargetOs = typeof ssisExecutionTargetOs[number]

export const ssisRemoteWinFormsModes = ['embedded-stream', 'rdp-remoteapp'] as const
export type SsisRemoteWinFormsMode = typeof ssisRemoteWinFormsModes[number]

export const SSIS_TARGET_AUTO_ID = 'auto' as const
export const SSIS_TARGET_LOCAL_WINDOWS_ID = 'local-windows' as const
export const SSIS_TARGET_LOCAL_CP_ID = 'local-dotnet' as const
export const SSIS_TARGET_HYBRID_PREFIX = 'hybrid:' as const

export function hybridTargetIdForRemote(remoteTargetId: string): string {
  return `${SSIS_TARGET_HYBRID_PREFIX}${remoteTargetId}`
}

export function isHybridTargetId(targetId: string | null | undefined): boolean {
  return typeof targetId === 'string' && targetId.startsWith(SSIS_TARGET_HYBRID_PREFIX)
}

export const ssisPortabilityLimits = {
  maxTargetIdChars: 128,
  maxPackageIdChars: 256,
  maxProjectIdChars: 256,
  maxSourcePathChars: 1024,
  maxRequestIdChars: 128,
  maxUpdatedFiles: 64,
  maxUpdatedFileChars: 1_000_000,
  maxVariables: 256,
  maxVariableNameChars: 256
} as const

export interface SsisExecutionTargetCapabilities {
  readonly targetId: string
  readonly kind: SsisExecutionTargetKind
  readonly os: SsisExecutionTargetOs
  readonly arch: string
  readonly ssisBand?: string
  readonly installedProviders?: readonly string[]
  readonly installedExtensions?: readonly string[]
  readonly installedTools?: readonly string[]
  readonly supportsWindowsAuth?: boolean
  readonly supportsMsdtc?: boolean
  readonly supportsUnixOdbc?: boolean
  readonly remoteWinFormsModes?: readonly SsisRemoteWinFormsMode[]
  readonly latencyMs?: number
}

export interface SsisExecutionTargetDescriptor {
  readonly targetId: string
  readonly kind: SsisExecutionTargetKind
  readonly label: string
  readonly shortLabel: string
  readonly description?: string
  readonly available: boolean
  readonly unavailableReason?: string
  readonly isDefault?: boolean
  readonly capabilities: SsisExecutionTargetCapabilities
}

export interface SsisExecutionTargetSelection {
  /** User selection (`'auto'` or a concrete provider `targetId`). */
  readonly selectedTargetId: string
  /** Concrete resolved `targetId` currently active (or `null` if no available provider). */
  readonly resolvedTargetId: string | null
}

export interface SsisExecutionTargetsSnapshot extends SsisExecutionTargetSelection {
  /** All open owners share the capability list, but each Run Bar follows its own solution. */
  readonly solutionTargets?: readonly (SsisExecutionTargetSelection & { readonly solutionId: string })[]
  readonly targets: readonly SsisExecutionTargetDescriptor[]
}

export type SsisPortabilityRemediation = SsisPortabilityRemediationDto
export type SsisPortabilityFinding = SsisPortabilityFindingDto

export interface SsisPortabilitySummary {
  readonly overallTier: SsisPortabilityTier
  readonly nativeCount: number
  readonly translatedCount: number
  readonly windowsRequiredCount: number
  readonly missingDependencyCount: number
  readonly hybridEligible: boolean
  readonly hybridBlockedReasons: readonly string[]
  readonly hybridLeafNodeIds?: readonly string[]
}

export interface SsisTargetPortabilityVerdict {
  readonly targetId: string
  readonly targetKind: string
  readonly canExecute: boolean
  readonly effectiveTier: SsisPortabilityTier
  readonly summary: string
  readonly blockers: readonly SsisPortabilityFinding[]
  readonly warnings: readonly SsisPortabilityFinding[]
  readonly infoNotes: readonly SsisPortabilityFinding[]
  readonly recommendedActions: readonly SsisPortabilityRemediation[]
}

export interface SsisPortabilityReport {
  readonly packageId: string
  readonly packageName: string
  readonly protectionLevel: string
  readonly overallTier: SsisPortabilityTier
  readonly summary: SsisPortabilitySummary
  readonly findings: readonly SsisPortabilityFinding[]
  readonly nodeTiers: Readonly<Record<string, SsisPortabilityTier>>
  readonly truncated: boolean
  readonly elapsedMs: number
  readonly selectedTargetId: string
  readonly resolvedTargetId: string | null
  readonly resolvedTargetLabel?: string
  readonly targetVerdict?: SsisTargetPortabilityVerdict
  readonly analyzedAt: string
}

export interface SsisTierBMigrationDiagnostic {
  readonly relativePath: string
  readonly line: number
  readonly symbol: string
  readonly message: string
}

export interface SsisTierBMigrationFileDiff {
  readonly relativePath: string
  readonly originalContent: string
  readonly migratedContent: string
  readonly changed: boolean
}

export interface SsisTierBMigrationPreview {
  readonly previewToken: string
  readonly projectId: string
  readonly packageId?: string
  readonly sourcePath: string
  readonly kind: 'scriptTask' | 'scriptComponent'
  readonly componentRole?: 'transform' | 'source' | 'destination'
  readonly canMigrate: boolean
  readonly blockers: readonly SsisTierBMigrationDiagnostic[]
  readonly warnings: readonly SsisTierBMigrationDiagnostic[]
  readonly changes: readonly string[]
  readonly files: readonly SsisTierBMigrationFileDiff[]
}

export interface SsisTierBMigrationApplyResult {
  readonly sourcePath: string
  readonly previousTier: string
  readonly newTier: string
  readonly targetFramework: string
  readonly updatedFiles: readonly string[]
}

export interface SsisPortabilityAnalyzeInput {
  readonly packageId: string
  readonly targetId?: string
  readonly requestId?: string
}

export type SsisExecutionSelectTargetInput =
  | { readonly targetId: string; readonly solutionId?: string }
  | { readonly restoreSolutionId: string }

export interface SsisTierBMigrationPreviewInput {
  readonly projectId: string
  readonly packageId?: string
  readonly sourcePath: string
  readonly kind?: 'scriptTask' | 'scriptComponent'
  readonly componentRole?: 'transform' | 'source' | 'destination'
  readonly readOnlyVariables?: readonly string[]
  readonly readWriteVariables?: readonly string[]
}

export interface SsisTierBMigrationApplyInput {
  readonly projectId: string
  readonly sourcePath: string
  readonly previewToken: string
  readonly updatedSourceFiles?: Readonly<Record<string, string>>
  readonly targetFramework?: string
}

export const ssisExecutionListTargetsSchema = z.object({
  forceRefresh: z.boolean().optional()
}).strict()

export const ssisPortabilityAnalyzeSchema = z.object({
  packageId: z.string().min(1).max(ssisPortabilityLimits.maxPackageIdChars),
  targetId: z.string().min(1).max(ssisPortabilityLimits.maxTargetIdChars).optional(),
  requestId: z.string().min(1).max(ssisPortabilityLimits.maxRequestIdChars).optional()
}).strict()

export const ssisExecutionSelectTargetSchema = z.union([
  z.object({
    targetId: z.string().min(1).max(ssisPortabilityLimits.maxTargetIdChars),
    solutionId: z.string().min(1).max(ssisPortabilityLimits.maxProjectIdChars).optional()
  }).strict(),
  z.object({ restoreSolutionId: z.string().min(1).max(ssisPortabilityLimits.maxProjectIdChars) }).strict()
])

export const ssisTierBMigrationPreviewSchema = z.object({
  projectId: z.string().min(1).max(ssisPortabilityLimits.maxProjectIdChars),
  packageId: z.string().min(1).max(ssisPortabilityLimits.maxPackageIdChars).optional(),
  sourcePath: z.string().min(1).max(ssisPortabilityLimits.maxSourcePathChars),
  kind: z.enum(['scriptTask', 'scriptComponent']).optional(),
  componentRole: z.enum(['transform', 'source', 'destination']).optional(),
  readOnlyVariables: z.array(z.string().min(1).max(ssisPortabilityLimits.maxVariableNameChars)).max(ssisPortabilityLimits.maxVariables).optional(),
  readWriteVariables: z.array(z.string().min(1).max(ssisPortabilityLimits.maxVariableNameChars)).max(ssisPortabilityLimits.maxVariables).optional()
}).strict()

export const ssisTierBMigrationApplySchema = z.object({
  projectId: z.string().min(1).max(ssisPortabilityLimits.maxProjectIdChars),
  sourcePath: z.string().min(1).max(ssisPortabilityLimits.maxSourcePathChars),
  previewToken: z.string().min(1).max(128),
  updatedSourceFiles: boundedRecord(z.record(z.string().min(1).max(512), z.string().max(ssisPortabilityLimits.maxUpdatedFileChars)), ssisPortabilityLimits.maxUpdatedFiles, `updatedSourceFiles cannot exceed ${ssisPortabilityLimits.maxUpdatedFiles} files.`).optional(),
  targetFramework: z.string().min(1).max(64).optional()
}).strict()

export type SsisPortabilityBadgeTone = 'native' | 'translated' | 'windows' | 'blocker' | 'neutral'

export interface SsisPortabilityBadgeModel {
  readonly label: string
  readonly compactCount?: string
  readonly tone: SsisPortabilityBadgeTone
  readonly title: string
}

export function portabilityTierLabel(tier: SsisPortabilityTier): string {
  switch (tier) {
    case 'nativeCrossPlatform': return 'Native Cross-Platform'
    case 'translatedCrossPlatform': return 'Translated (.NET)'
    case 'windowsRequired': return 'Windows-Only'
    case 'missingDependency': return 'Missing Dependency / Blocker'
  }
}

export function portabilityTierShortLabel(tier: SsisPortabilityTier): string {
  switch (tier) {
    case 'nativeCrossPlatform': return 'Native'
    case 'translatedCrossPlatform': return 'Translated'
    case 'windowsRequired': return 'Win-Only'
    case 'missingDependency': return 'Blocker'
  }
}

function summaryCount(summary: SsisPortabilityReport['summary'], tier: SsisPortabilityTier): number {
  switch (tier) {
    case 'nativeCrossPlatform': return summary.nativeCount
    case 'translatedCrossPlatform': return summary.translatedCount
    case 'windowsRequired': return summary.windowsRequiredCount
    case 'missingDependency': return summary.missingDependencyCount
  }
}

export interface SsisEffectivePortabilityFinding {
  readonly finding: SsisPortabilityFinding
  readonly effectiveTier: SsisPortabilityTier
}

export interface SsisTargetPortability {
  readonly tier: SsisPortabilityTier
  readonly findings: readonly SsisEffectivePortabilityFinding[]
  readonly counts: Readonly<Record<SsisPortabilityTier, number>>
}

const portabilityTiers = ['nativeCrossPlatform', 'translatedCrossPlatform', 'windowsRequired', 'missingDependency'] as const satisfies readonly SsisPortabilityTier[]

/**
 * What a report means for its selected target, so the Run Bar badge and the drawer's pill, counts and list agree.
 * With a verdict, only the verdict judges: its blockers block, its warnings and notes have the tier they have on this
 * target, and a finding it passes over (a Windows-only task on a Windows target) matters elsewhere, not here.
 */
export function portabilityForTarget(report: SsisPortabilityReport): SsisTargetPortability {
  const verdict = report.targetVerdict
  const byId = new Map<string, SsisEffectivePortabilityFinding>()
  const add = (finding: SsisPortabilityFinding, effectiveTier: SsisPortabilityTier) => {
    if (!byId.has(finding.id)) byId.set(finding.id, { finding, effectiveTier })
  }
  for (const f of verdict?.blockers ?? []) add(f, 'missingDependency')
  for (const f of [...(verdict?.warnings ?? []), ...(verdict?.infoNotes ?? [])]) add(f, f.tier === 'missingDependency' ? 'nativeCrossPlatform' : f.tier)
  for (const f of report.findings) add(f, verdict ? 'nativeCrossPlatform' : f.tier)

  const findings = [...byId.values()]
  const { summary } = report
  const count = (tier: SsisPortabilityTier) => findings.reduce((n, f) => f.effectiveTier === tier ? n + 1 : n, 0)
  const counts = {
    missingDependency: count('missingDependency'),
    windowsRequired: count('windowsRequired'),
    translatedCrossPlatform: count('translatedCrossPlatform'),
    nativeCrossPlatform: count('nativeCrossPlatform')
  }
  // A verdict's tier, and without one the summary, covers tasks that have no finding of their own, so it can raise the tier but never lower it.
  const tiers: readonly SsisPortabilityTier[] = verdict
    ? [verdict.canExecute ? 'nativeCrossPlatform' : 'missingDependency', verdict.effectiveTier]
    : [report.overallTier, ...portabilityTiers.filter(tier => summaryCount(summary, tier) > 0)]
  const tier = portabilityTiers.findLast(candidate => counts[candidate] > 0 || tiers.includes(candidate)) ?? 'nativeCrossPlatform'
  return { tier, findings, counts }
}

/** Computes the compact RunBar portability pill label and semantic tone from a live report. */
export function buildPortabilityBadge(
  report: SsisPortabilityReport | null,
  loading: boolean
): SsisPortabilityBadgeModel {
  if (loading && !report) {
    return {
      label: 'Checking…',
      tone: 'neutral',
      title: 'Analyzing package portability across execution targets'
    }
  }
  if (!report) {
    return {
      label: 'Portability',
      tone: 'neutral',
      title: 'Open Portability Report drawer'
    }
  }

  const verdict = report.targetVerdict
  const { tier, counts } = portabilityForTarget(report)
  const n = counts[tier] || (verdict ? 0 : summaryCount(report.summary, tier)) || 1
  if (tier === 'missingDependency') {
    return {
      label: `${n} ${n === 1 ? 'Blocker' : 'Blockers'}`,
      compactCount: String(n),
      tone: 'blocker',
      title: verdict
        ? `${verdict.summary} (Click to open Portability Report)`
        : `${n} blocking portability finding${n === 1 ? '' : 's'} detected (Click to inspect)`
    }
  }

  if (tier === 'windowsRequired') {
    return {
      label: `${n} Windows-Only`,
      compactCount: String(n),
      tone: 'windows',
      title: verdict?.summary
        ? `${verdict.summary} (Click to open Portability Report)`
        : `${n} Windows-only item${n === 1 ? '' : 's'} require Windows ManagedDTS (Click to inspect)`
    }
  }

  if (tier === 'translatedCrossPlatform') {
    return {
      label: `${n} Translated`,
      compactCount: String(n),
      tone: 'translated',
      title: verdict?.summary
        ? `${verdict.summary} (Click to open Portability Report)`
        : `${n} item${n === 1 ? '' : 's'} run via cross-platform translation or clean-room facade`
    }
  }

  return {
    label: '100% Native',
    tone: 'native',
    title: verdict?.summary
      ? `${verdict.summary} (Click to open Portability Report)`
      : 'All analyzed tasks and connections are 100% native cross-platform'
  }
}
