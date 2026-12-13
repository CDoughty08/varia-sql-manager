import {
  CURRENT_FORMAT_SCHEMA_VERSION,
  defaultEnabledStyleClasses,
  defaultScopedDefaults,
  defaultSqlFormatStyleOptions,
  FORMAT_RULES,
  formatProfileLimits,
  resolveDialectValue,
  type DialectValue,
  type EnabledStyleClasses,
  type FormatRuleMetadata,
  type SqlFormatDialect,
  type SqlFormatProfile,
  type SqlFormatRuleKey,
  type SqlFormatScopedDefaults,
  type SqlFormatStyleOptions,
  type SqlFormatStyleOverrides,
  type StyleClass
} from './schema'

/** Built-in all-dialect formatter profiles. Every override genuinely differs from its `extends` base (zero no-op overrides). */
export const BUILT_IN_FORMAT_PROFILES: readonly SqlFormatProfile[] = [
  {
    id: 'varia-calm',
    name: 'Varia Calm Pro',
    description: 'Balanced, readable formatting for both SQL Server and BigQuery with calm defaults.',
    builtIn: true,
    baseVersion: CURRENT_FORMAT_SCHEMA_VERSION,
    overrides: {}
  },
  {
    id: 'strict-sql-server',
    name: 'Strict SQL Server',
    description: 'Explicit brackets, AS aliases, BEGIN...END blocks, and strict statement terminators for T-SQL.',
    builtIn: true,
    baseVersion: CURRENT_FORMAT_SCHEMA_VERSION,
    extends: 'varia-calm',
    overrides: {
      sqlBrackets: 'always',
      semicolonWith: 'always',
      colAliasStyle: 'asRight',
      tableAliasAs: 'always',
      joinOuter: 'explicit',
      tsqlSynExec: 'execute',
      forceBeginEnd: 'on'
    }
  },
  {
    id: 'river',
    name: 'SQL River',
    description: 'Right-aligned clause river with leading commas and aligned AS / ON / THEN columns.',
    builtIn: true,
    baseVersion: CURRENT_FORMAT_SCHEMA_VERSION,
    extends: 'varia-calm',
    overrides: {
      clauseAlign: 'river',
      commaPos: 'leading',
      alignAs: true,
      alignOnEquals: true,
      alignCaseThen: true
    }
  },
  {
    id: 'compact',
    name: 'Compact',
    description: 'Wider lines, 2-space indent, inline-when-fitting lists, and minimal blank lines.',
    builtIn: true,
    baseVersion: CURRENT_FORMAT_SCHEMA_VERSION,
    extends: 'varia-calm',
    overrides: {
      maxLineWidth: 120,
      indentSize: 2,
      colLayout: 'inlineIfFits',
      cteColLayout: 'inlineIfFits',
      nlAfterSelect: false,
      blankBetweenStatements: 0,
      blankBetweenCtes: 0,
      andBreakPolicy: 'inlineIfFits',
      orBreakPolicy: 'inlineIfFits',
      updateSetLayout: 'inlineIfFits',
      bqPipeLayout: 'inlineIfFits'
    }
  },
  {
    id: 'casing-only',
    name: 'Casing Only',
    description: 'Normalizes keyword, type, and function casing in place without changing layout, tokens, or structure.',
    builtIn: true,
    baseVersion: CURRENT_FORMAT_SCHEMA_VERSION,
    extends: 'varia-calm',
    enabledClasses: { layout: false, normalize: false, rewrite: false },
    overrides: {}
  },
  {
    id: 'bigquery-standard',
    name: 'BigQuery Standard',
    description: 'GoogleSQL-idiomatic 2-space BigQuery indent, canonical type names, trailing commas, and final-optional semicolons.',
    builtIn: true,
    baseVersion: CURRENT_FORMAT_SCHEMA_VERSION,
    extends: 'varia-calm',
    overrides: {
      indentSize: { tsql: 4, bq: 2 },
      bqTrailingComma: 'add',
      bqTypeAliases: 'canonical',
      bqHashComments: 'toDash',
      bqPipeIndent: true,
      semicolons: { tsql: 'always', bq: 'finalOptional' },
      tableAliasAs: 'always'
    }
  }
]

const builtInIds = new Set(BUILT_IN_FORMAT_PROFILES.map(profile => profile.id))

export function isBuiltInProfileId(id: string): boolean {
  return builtInIds.has(id)
}

export function allProfilesWithBuiltIns(customProfiles: readonly SqlFormatProfile[] = []): SqlFormatProfile[] {
  const custom = customProfiles.filter(profile => !builtInIds.has(profile.id))
  return [...BUILT_IN_FORMAT_PROFILES, ...custom]
}

export function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (typeof left !== typeof right || left === null || right === null) return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    for (let i = 0; i < left.length; i++) if (!deepEqual(left[i], right[i])) return false
    return true
  }
  if (typeof left === 'object' && typeof right === 'object') {
    const leftKeys = Object.keys(left as Record<string, unknown>)
    const rightKeys = Object.keys(right as Record<string, unknown>)
    if (leftKeys.length !== rightKeys.length) return false
    for (const key of leftKeys) {
      if (!Object.hasOwn(right, key)) return false
      if (!deepEqual((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key])) return false
    }
    return true
  }
  return false
}

export interface InheritanceValidationResult {
  readonly ok: boolean
  readonly error?: string
}

/** Validates that a profile's `extends` chain has no cycles, missing ancestors, or excessive depth. */
export function validateProfileInheritance(
  profile: SqlFormatProfile,
  allProfiles: readonly SqlFormatProfile[]
): InheritanceValidationResult {
  const map = new Map<string, SqlFormatProfile>()
  for (const existing of allProfiles) map.set(existing.id, existing)
  map.set(profile.id, profile)

  const visited = new Set<string>([profile.id])
  let current = profile.extends
  let depth = 0
  while (current !== undefined) {
    depth++
    if (depth > formatProfileLimits.maxExtendsDepth) {
      return { ok: false, error: `Profile inheritance depth exceeds maximum of ${formatProfileLimits.maxExtendsDepth}.` }
    }
    if (visited.has(current)) {
      return { ok: false, error: `Circular profile inheritance detected involving '${current}'.` }
    }
    const parent = map.get(current)
    if (!parent) {
      return { ok: false, error: `Base profile '${current}' was not found.` }
    }
    visited.add(current)
    current = parent.extends
  }
  return { ok: true }
}

export interface ResolvedFormatProfile {
  readonly profileId: string
  readonly name: string
  readonly baseVersion: number
  readonly inheritanceChain: readonly string[]
  readonly enabledClasses: EnabledStyleClasses
  readonly options: SqlFormatStyleOptions
  /** Rule keys pinned to their `preserveDefault` because `profile.baseVersion < rule.introducedInVersion`. */
  readonly versionPinnedRules: readonly SqlFormatRuleKey[]
}

/**
 * Resolves a profile through its `extends` delta inheritance chain, applying `baseVersion` forward-compat pinning
 * so rules introduced in schema versions newer than `profile.baseVersion` default safely to `preserveDefault`.
 */
export function resolveProfile(
  profileId: string,
  allProfiles: readonly SqlFormatProfile[] = BUILT_IN_FORMAT_PROFILES,
  ruleCatalog: readonly FormatRuleMetadata[] = FORMAT_RULES
): ResolvedFormatProfile {
  const map = new Map<string, SqlFormatProfile>()
  for (const builtIn of BUILT_IN_FORMAT_PROFILES) map.set(builtIn.id, builtIn)
  for (const profile of allProfiles) map.set(profile.id, profile)

  const leaf = map.get(profileId)
  if (!leaf) throw new Error(`Formatting profile '${profileId}' does not exist.`)

  const chain: SqlFormatProfile[] = []
  const seen = new Set<string>()
  let cursor: SqlFormatProfile | undefined = leaf
  while (cursor) {
    if (seen.has(cursor.id)) {
      throw new Error(`Circular profile inheritance detected involving '${cursor.id}'.`)
    }
    if (chain.length >= formatProfileLimits.maxExtendsDepth + 1) {
      throw new Error(`Profile inheritance depth exceeds maximum of ${formatProfileLimits.maxExtendsDepth}.`)
    }
    seen.add(cursor.id)
    chain.push(cursor)
    cursor = cursor.extends ? map.get(cursor.extends) : undefined
    if (chain[chain.length - 1].extends && !cursor) {
      throw new Error(`Base profile '${chain[chain.length - 1].extends}' was not found.`)
    }
  }

  // Apply root-to-leaf deltas
  chain.reverse()
  const enabledClasses: EnabledStyleClasses = { ...defaultEnabledStyleClasses }
  const options: Record<string, unknown> = structuredClone(defaultSqlFormatStyleOptions)
  const explicitlyOverridden = new Set<SqlFormatRuleKey>()

  for (const node of chain) {
    if (node.enabledClasses) {
      for (const cls of Object.keys(node.enabledClasses) as StyleClass[]) {
        const value = node.enabledClasses[cls]
        if (typeof value === 'boolean') enabledClasses[cls] = value
      }
    }
    for (const key of Object.keys(node.overrides) as SqlFormatRuleKey[]) {
      const value = node.overrides[key]
      if (value !== undefined) {
        options[key] = structuredClone(value)
        explicitlyOverridden.add(key)
      }
    }
  }

  // Forward-compat pinning: rules introduced after the leaf profile's `baseVersion` default to `preserveDefault`
  // unless explicitly overridden.
  const versionPinnedRules: SqlFormatRuleKey[] = []
  for (const ruleMeta of ruleCatalog) {
    if (ruleMeta.introducedInVersion > leaf.baseVersion && !explicitlyOverridden.has(ruleMeta.key)) {
      options[ruleMeta.key] = structuredClone(ruleMeta.preserveDefault)
      versionPinnedRules.push(ruleMeta.key)
    }
  }

  return {
    profileId: leaf.id,
    name: leaf.name,
    baseVersion: leaf.baseVersion,
    inheritanceChain: chain.map(node => node.id),
    enabledClasses,
    options: options as SqlFormatStyleOptions,
    versionPinnedRules
  }
}

export type DialectResolvedOptions = {
  readonly [K in SqlFormatRuleKey]: SqlFormatStyleOptions[K] extends DialectValue<infer Inner> ? Inner : SqlFormatStyleOptions[K]
}

/** Resolves all per-dialect split values in a style option object for a concrete dialect (`tsql` or `bigquery`). */
export function resolveOptionsForDialect(
  options: SqlFormatStyleOptions,
  dialect: SqlFormatDialect
): DialectResolvedOptions {
  const result: Record<string, unknown> = {}
  for (const key of Object.keys(options) as SqlFormatRuleKey[]) {
    const value = options[key]
    result[key] = resolveDialectValue(value as DialectValue<unknown>, dialect)
  }
  return result as DialectResolvedOptions
}

export interface ProfileOverrideDiff {
  readonly baseProfileId: string | null
  readonly overriddenOptionKeys: readonly SqlFormatRuleKey[]
  readonly overriddenClassKeys: readonly StyleClass[]
  readonly noOpOptionKeys: readonly SqlFormatRuleKey[]
  readonly noOpClassKeys: readonly StyleClass[]
  readonly totalOverrides: number
}

/**
 * Compares a profile against its resolved `extends` base (or Calm Pro defaults for root profiles),
 * counting both option overrides and enabledClasses toggles, and identifying any no-op overrides.
 */
export function diffProfileAgainstBase(
  profile: SqlFormatProfile,
  allProfiles: readonly SqlFormatProfile[] = BUILT_IN_FORMAT_PROFILES,
  ruleCatalog: readonly FormatRuleMetadata[] = FORMAT_RULES
): ProfileOverrideDiff {
  const baseResolved = profile.extends
    ? resolveProfile(profile.extends, allProfiles, ruleCatalog)
    : null
  const baseOptions = baseResolved ? baseResolved.options : defaultSqlFormatStyleOptions
  const baseClasses = baseResolved ? baseResolved.enabledClasses : defaultEnabledStyleClasses

  const overriddenOptionKeys: SqlFormatRuleKey[] = []
  const noOpOptionKeys: SqlFormatRuleKey[] = []
  for (const key of Object.keys(profile.overrides) as SqlFormatRuleKey[]) {
    const value = profile.overrides[key]
    if (value === undefined) continue
    if (deepEqual(value, baseOptions[key])) noOpOptionKeys.push(key)
    else overriddenOptionKeys.push(key)
  }

  const overriddenClassKeys: StyleClass[] = []
  const noOpClassKeys: StyleClass[] = []
  if (profile.enabledClasses) {
    for (const cls of Object.keys(profile.enabledClasses) as StyleClass[]) {
      const value = profile.enabledClasses[cls]
      if (value === undefined) continue
      if (value === baseClasses[cls]) noOpClassKeys.push(cls)
      else overriddenClassKeys.push(cls)
    }
  }

  return {
    baseProfileId: profile.extends ?? null,
    overriddenOptionKeys,
    overriddenClassKeys,
    noOpOptionKeys,
    noOpClassKeys,
    totalOverrides: overriddenOptionKeys.length + overriddenClassKeys.length
  }
}

/** Strips no-op overrides from a profile relative to its `extends` base before saving. */
export function stripNoOpOverrides(
  profile: SqlFormatProfile,
  allProfiles: readonly SqlFormatProfile[] = BUILT_IN_FORMAT_PROFILES
): SqlFormatProfile {
  const diff = diffProfileAgainstBase(profile, allProfiles)
  const overrides: SqlFormatStyleOverrides = {}
  for (const key of diff.overriddenOptionKeys) {
    (overrides as Record<string, unknown>)[key] = structuredClone(profile.overrides[key])
  }
  let enabledClasses: Partial<EnabledStyleClasses> | undefined
  if (diff.overriddenClassKeys.length > 0 && profile.enabledClasses) {
    enabledClasses = {}
    for (const cls of diff.overriddenClassKeys) {
      enabledClasses[cls] = profile.enabledClasses[cls]
    }
  }
  return {
    id: profile.id,
    name: profile.name,
    ...profile.description !== undefined ? { description: profile.description } : {},
    ...profile.builtIn !== undefined ? { builtIn: profile.builtIn } : {},
    baseVersion: profile.baseVersion,
    ...profile.extends !== undefined ? { extends: profile.extends } : {},
    ...enabledClasses !== undefined ? { enabledClasses } : {},
    overrides
  }
}

// ── Scoped Default Resolution (`folder -> connection -> dialect -> global`) ──

export type FormatScopeSource = 'folder' | 'connection' | 'dialect' | 'global' | 'builtInFallback'

export interface ScopedProfileLookup {
  readonly dialect: SqlFormatDialect
  readonly folderProfileId?: string | null
  readonly connectionKey?: string | null
  readonly defaults?: SqlFormatScopedDefaults
  readonly profiles?: readonly SqlFormatProfile[]
}

export interface ScopedProfileResolution {
  readonly profileId: string
  readonly source: FormatScopeSource
  readonly resolved: ResolvedFormatProfile
  readonly skippedMissingIds: readonly string[]
}

/**
 * Resolves the effective formatting profile in canonical scope order:
 * `folder -> connection -> dialect -> global -> builtInFallback ('varia-calm')`.
 * Explicit `null` or `undefined` at any tier inherits from the parent tier.
 */
export function resolveScopedProfile(input: ScopedProfileLookup): ScopedProfileResolution {
  const defaults = input.defaults ?? defaultScopedDefaults
  const available = allProfilesWithBuiltIns(input.profiles)
  const exists = new Set(available.map(profile => profile.id))
  const skippedMissingIds: string[] = []

  const connectionDefault = input.connectionKey && Object.hasOwn(defaults.connections, input.connectionKey)
    ? defaults.connections[input.connectionKey]
    : null
  const candidates: readonly (readonly [FormatScopeSource, string | null | undefined])[] = [
    ['folder', input.folderProfileId],
    ['connection', connectionDefault],
    ['dialect', defaults.dialect[input.dialect]],
    ['global', defaults.global]
  ]

  for (const [source, candidateId] of candidates) {
    if (candidateId === null || candidateId === undefined) continue
    if (exists.has(candidateId)) {
      return {
        profileId: candidateId,
        source,
        resolved: resolveProfile(candidateId, available),
        skippedMissingIds
      }
    }
    skippedMissingIds.push(candidateId)
  }

  return {
    profileId: 'varia-calm',
    source: 'builtInFallback',
    resolved: resolveProfile('varia-calm', available),
    skippedMissingIds
  }
}
