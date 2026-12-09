// Shared DTOs, strict zod schemas, and display helpers for Phase 8E SSIS Cross-Platform Plugins
// (.varia-ssis-pkg.zip bundle store, SHA-256 lockfile pinning, PEReader IL portability, externalTools probes).
// Erasable TypeScript so Node type stripping can import it directly in tests.
import { z } from 'zod'

export const pluginSlugPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/

export const ssisPluginLimits = {
  maxSlugChars: 64,
  maxPathChars: 4096,
  maxTimeoutMs: 15_000,
  minTimeoutMs: 250
} as const

export type SsisPluginIntegrityStatus = 'verified' | 'tampered'
export type SsisPluginPinStatus = 'pinned' | 'unpinned' | 'tampered'
export type SsisPluginSignatureStatus = 'verified' | 'selfSigned' | 'unsigned' | 'invalid'

export interface SsisPluginIlFinding {
  readonly kind: string
  readonly severity: string
  readonly symbol: string
  readonly message: string
}

export interface SsisPluginIlScan {
  readonly assemblyName: string
  readonly isPureIl: boolean
  readonly isCrossPlatformCompatible: boolean
  readonly hasDynamicReflectionWarnings: boolean
  readonly findings: readonly SsisPluginIlFinding[]
  readonly referencedDtsTypes: readonly string[]
  readonly error?: string
}

export interface SsisPluginExternalToolSpec {
  readonly name: string
  readonly command: string
  readonly probeArgs?: readonly string[]
  readonly minVersion?: string
}

export interface SsisPluginExternalToolProbe {
  readonly name: string
  readonly command: string
  readonly available: boolean
  readonly status: 'available' | 'missing' | 'versionTooOld' | 'failed' | 'timeout' | 'invalidCommand' | 'blockedUntrusted' | 'blockedUnverified' | string
  readonly detectedVersion?: string
  readonly minVersion?: string
  readonly meetsMinVersion?: boolean
  readonly exitCode?: number
  readonly outputSnippet?: string
  readonly error?: string
}

export interface SsisPluginUiHints {
  readonly category?: string
  readonly icon?: string
  readonly monacoLanguage?: string
}

export interface SsisPluginEntry {
  readonly id: string
  readonly version: string
  readonly displayName: string
  readonly description?: string
  readonly creationNames: readonly string[]
  readonly entryAssembly: string
  readonly bundleSha256: string
  readonly entryAssemblySha256: string
  readonly supportedOs: readonly string[]
  readonly isSupportedOnCurrentOs: boolean
  readonly integrityStatus: SsisPluginIntegrityStatus | string
  readonly pinStatus: SsisPluginPinStatus | string
  readonly signatureStatus: SsisPluginSignatureStatus | string
  readonly publisher?: string
  readonly ilPortability: SsisPluginIlScan
  readonly externalTools: readonly SsisPluginExternalToolSpec[]
  readonly externalToolProbes?: readonly SsisPluginExternalToolProbe[]
  readonly uiHints?: SsisPluginUiHints
  readonly verificationError?: string
}

export interface SsisPluginsSnapshot {
  readonly storeRoot: string
  readonly currentOs: string
  readonly workspaceTrusted: boolean
  readonly hasWorkspace: boolean
  readonly plugins: readonly SsisPluginEntry[]
}

export interface SsisPluginToolProbeGroup {
  readonly id: string
  readonly version: string
  readonly tools: readonly SsisPluginExternalToolProbe[]
}

export interface SsisPluginProbeToolsResult {
  readonly results: readonly SsisPluginToolProbeGroup[]
}

const slugSchema = z.string().min(1).max(ssisPluginLimits.maxSlugChars).refine(
  v => pluginSlugPattern.test(v) && !v.includes('..') && !v.endsWith('.'),
  'Plugin id/version must match ^[a-z0-9][a-z0-9._-]{0,63}$ without ".." or trailing dot.'
)

const solutionIdSchema = z.string().trim().min(1).max(128).refine(
  v => !/[\x00-\x1f\x7f]/.test(v),
  'Solution id contains invalid characters.'
)

export const ssisPluginsListSchema = z.object({
  solutionId: solutionIdSchema.optional()
}).strict()

export const ssisPluginsInstallSchema = z.object({
  pinToWorkspace: z.boolean().optional(),
  solutionId: solutionIdSchema.optional()
}).strict()

export const ssisPluginsRemoveSchema = z.object({
  id: slugSchema,
  version: slugSchema,
  solutionId: solutionIdSchema.optional()
}).strict()

export const ssisPluginsPinSchema = z.object({
  id: slugSchema,
  version: slugSchema,
  solutionId: solutionIdSchema.optional()
}).strict()

export const ssisPluginsProbeToolsSchema = z.object({
  id: slugSchema.optional(),
  version: slugSchema.optional(),
  timeoutMs: z.number().int().min(ssisPluginLimits.minTimeoutMs).max(ssisPluginLimits.maxTimeoutMs).optional(),
  solutionId: solutionIdSchema.optional()
}).strict().refine(
  v => (v.id === undefined) === (v.version === undefined),
  'Provide both id and version to probe a single plugin, or omit both to probe all plugins.'
)

export type SsisPluginsListInput = z.infer<typeof ssisPluginsListSchema>
export type SsisPluginsInstallInput = z.infer<typeof ssisPluginsInstallSchema>
export type SsisPluginsRemoveInput = z.infer<typeof ssisPluginsRemoveSchema>
export type SsisPluginsPinInput = z.infer<typeof ssisPluginsPinSchema>
export type SsisPluginsProbeToolsInput = z.infer<typeof ssisPluginsProbeToolsSchema>

export const emptyPluginsSnapshot: SsisPluginsSnapshot = {
  storeRoot: '',
  currentOs: 'win32',
  workspaceTrusted: false,
  hasWorkspace: false,
  plugins: []
}

export function formatShortSha256(hex: string): string {
  const clean = hex.trim().toLowerCase()
  if (clean.length <= 16) return clean
  return `${clean.slice(0, 12)}…${clean.slice(-4)}`
}
