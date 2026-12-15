import { z } from 'zod'
import {
  BEHAVIOR_OPTION_KEYS,
  enabledStyleClassesSchema,
  formatProfileLimits,
  profileIdSchema,
  sqlFormatStyleOverridesSchema,
  type EnabledStyleClasses,
  type SqlFormatStyleOverrides
} from './schema'

export const VARIA_FORMAT_CONFIG_FILENAME = '.varia-format.json'
export const VARIA_FORMAT_CONFIG_MAX_BYTES = 65_536
export const VARIA_FORMAT_CONFIG_MAX_WALK_LEVELS = 16
export const VARIA_FORMAT_CONFIG_MAX_JSON_DEPTH = 8
export const VARIA_FORMAT_CONFIG_MAX_JSON_KEYS = 256
/** Schema-derived key/element cap for exported/imported standalone profiles (all rules split + 64 kwCaseOverrides + 10 commaContexts + metadata). */
export const VARIA_FORMAT_PROFILE_MAX_JSON_KEYS = 2048

const behaviorKeySet = new Set<string>([...BEHAVIOR_OPTION_KEYS, 'behavior', 'engineBehavior'])

/**
 * Checks whether a raw object contains any forbidden `[B]` Engine Behavior key anywhere at top-level or in `overrides`.
 */
export function findForbiddenBehaviorKey(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (behaviorKeySet.has(key)) return key
  }
  const overrides = record.overrides
  if (typeof overrides === 'object' && overrides !== null && !Array.isArray(overrides)) {
    for (const key of Object.keys(overrides as Record<string, unknown>)) {
      if (behaviorKeySet.has(key)) return key
    }
  }
  return null
}

/** Rejects URLs, file paths, traversal, or non-profile-ID strings for `extends` / `profile` in `.varia-format.json`. */
export function isSafeNamedProfileRef(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.includes('/') || value.includes('\\') || value.includes(':') || value.includes('..') || value.includes('.')) {
    return false
  }
  return profileIdSchema.safeParse(value).success
}

const namedProfileRefSchema = z.string().refine(
  isSafeNamedProfileRef,
  'Only named profile IDs are allowed in .varia-format.json (URLs and file paths are forbidden).'
)

export const variaFormatConfigFileSchema = z.object({
  $schema: z.string().max(256).optional(),
  name: z.string().trim().min(1).max(formatProfileLimits.maxProfileNameLength).optional(),
  description: z.string().max(formatProfileLimits.maxProfileDescriptionLength).optional(),
  /** Named built-in or user profile ID to apply directly for this folder. */
  defaultProfile: namedProfileRefSchema.optional(),
  /** Alias for `defaultProfile`. */
  profile: namedProfileRefSchema.optional(),
  /** Optional base profile ID when this folder config defines inline overrides. */
  extends: namedProfileRefSchema.optional(),
  baseVersion: z.number().int().min(0).max(100).optional(),
  enabledClasses: enabledStyleClassesSchema.partial().strict().optional(),
  overrides: sqlFormatStyleOverridesSchema.optional()
}).strict()

export type VariaFormatConfigFile = z.infer<typeof variaFormatConfigFileSchema>

export interface SqlTrustedFolderEntry {
  readonly canonicalRoot: string
  readonly trustedAt: string
}

export interface FolderFormatResolution {
  readonly found: boolean
  readonly trusted: boolean
  readonly configDir?: string
  readonly configPath?: string
  readonly folderName?: string
  /** True when `.varia-format.json` was discovered in an ancestor directory above the script's own folder. */
  readonly isAncestorDir?: boolean
  readonly ignoredReason?: 'untrusted' | 'invalid' | 'unsafePath' | 'tooLarge' | 'smokeRefused'
  readonly error?: string
  /** Resolved named profile ID if `.varia-format.json` references a profile without inline overrides. */
  readonly profileId?: string
  /** Inline profile definition if `.varia-format.json` defines `overrides` or `enabledClasses` (trusted folders only). */
  readonly inlineConfig?: {
    readonly name: string
    readonly description?: string
    readonly extends: string
    readonly baseVersion: number
    readonly enabledClasses?: Partial<EnabledStyleClasses>
    readonly overrides: SqlFormatStyleOverrides
  }
}

export const resolveFolderConfigRequestSchema = z.object({
  fileId: z.uuid().optional()
}).strict()
export type ResolveFolderConfigRequest = z.infer<typeof resolveFolderConfigRequestSchema>

export const trustFolderRequestSchema = z.object({
  fileId: z.uuid(),
  expectedConfigDir: z.string().min(1).max(4096).refine(v => v.trim().length > 0, 'Expected config directory must not be whitespace-only.')
}).strict()
export type TrustFolderRequest = z.infer<typeof trustFolderRequestSchema>

export const revokeFolderTrustRequestSchema = z.object({
  canonicalRoot: z.string().min(1).max(4096)
}).strict()
export type RevokeFolderTrustRequest = z.infer<typeof revokeFolderTrustRequestSchema>
