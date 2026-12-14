import { describe, expect, it } from 'vitest'
import {
  BEHAVIOR_OPTION_KEYS,
  BUILT_IN_FORMAT_PROFILES,
  CURRENT_FORMAT_SCHEMA_VERSION,
  defaultSqlFormatBehavior,
  defaultSqlFormatStyleOptions,
  diffProfileAgainstBase,
  FORMAT_RULES,
  FORMAT_RULES_BY_KEY,
  formatSqlRequestSchema,
  formatSqlResultSchema,
  resolveOptionsForDialect,
  resolveProfile,
  resolveScopedProfile,
  sqlFormatBehaviorSchema,
  sqlFormatStyleOptionsSchema,
  sqlFormatStyleOptionsShape,
  sqlFormatStyleOverridesSchema,
  type FormatRuleMetadata,
  type SqlFormatProfile
} from '../src/shared/formatting'
import { validateRequest, validateResult } from '../src/main/validation'
import { methodPolicies } from '../src/shared/ipc/methods'

describe('SQL formatting canonical schema & profiles (QOL-07a1)', () => {
  it('registers every style option in FORMAT_RULES with exact 12 Essentials', () => {
    const schemaKeys = Object.keys(sqlFormatStyleOptionsShape).sort()
    const ruleKeys = FORMAT_RULES.map(rule => rule.key).sort()
    expect(ruleKeys).toEqual(schemaKeys)
    expect(Object.keys(FORMAT_RULES_BY_KEY).sort()).toEqual(schemaKeys)

    const essentials = FORMAT_RULES.filter(rule => rule.essential)
    expect(essentials).toHaveLength(12)
    // Every essential rule is available across both dialects
    for (const entry of essentials) {
      expect(entry.dialects).toEqual(['tsql', 'bigquery'])
    }
  })

  it('keeps [B] Engine Behavior strictly outside profile style options', () => {
    expect(sqlFormatBehaviorSchema.parse(defaultSqlFormatBehavior)).toEqual(defaultSqlFormatBehavior)
    expect(defaultSqlFormatBehavior.verifyFormattingOutput).toBe(true)
    expect(defaultSqlFormatBehavior.parseFailurePolicy).toBe('skipStatement')

    for (const behaviorKey of BEHAVIOR_OPTION_KEYS) {
      expect(Object.hasOwn(sqlFormatStyleOptionsShape, behaviorKey)).toBe(false)
      const attempt = sqlFormatStyleOverridesSchema.safeParse({ [behaviorKey]: true })
      expect(attempt.success, `behavior key ${behaviorKey} must be rejected in style overrides`).toBe(false)
    }
  })

  it('enforces Sane Calm Pro defaults and per-dialect split resolution', () => {
    expect(sqlFormatStyleOptionsSchema.parse(defaultSqlFormatStyleOptions)).toEqual(defaultSqlFormatStyleOptions)
    expect(defaultSqlFormatStyleOptions.inequalityOp).toEqual({ tsql: '<>', bq: 'preserve' })
    expect(defaultSqlFormatStyleOptions.bqBackticks).toBe('preserve')
    expect(defaultSqlFormatStyleOptions.groupOrderLayout).toBe('inlineIfFits')
    expect(defaultSqlFormatStyleOptions.bqStructLayout).toBe('inlineIfFits')
    expect(defaultSqlFormatStyleOptions.bqDdlOptionsLayout).toBe('inlineIfFits')
    expect(defaultSqlFormatStyleOptions.whereAnchorScope).toBe('selectOnly')
    expect(defaultSqlFormatStyleOptions.typeCase).toEqual({ tsql: 'lower', bq: 'upper' })
    expect(defaultSqlFormatStyleOptions.maxAlignmentPadding).toBe(28)
    expect(defaultSqlFormatStyleOptions.semicolons).toBe('always')

    const tsqlResolved = resolveOptionsForDialect(defaultSqlFormatStyleOptions, 'tsql')
    const bqResolved = resolveOptionsForDialect(defaultSqlFormatStyleOptions, 'bigquery')
    expect(tsqlResolved.inequalityOp).toBe('<>')
    expect(bqResolved.inequalityOp).toBe('preserve')
    expect(tsqlResolved.typeCase).toBe('lower')
    expect(bqResolved.typeCase).toBe('upper')
  })

  it('enforces strict bounds and rejects unknown keys or invalid splits', () => {
    expect(sqlFormatStyleOverridesSchema.safeParse({ maxLineWidth: 39 }).success).toBe(false)
    expect(sqlFormatStyleOverridesSchema.safeParse({ maxLineWidth: 241 }).success).toBe(false)
    expect(sqlFormatStyleOverridesSchema.safeParse({ maxLineWidth: { tsql: 100, bq: 120 } }).success).toBe(true)
    expect(sqlFormatStyleOverridesSchema.safeParse({ maxAlignmentPadding: 7 }).success).toBe(false)
    expect(sqlFormatStyleOverridesSchema.safeParse({ maxAlignmentPadding: 61 }).success).toBe(false)
    expect(sqlFormatStyleOverridesSchema.safeParse({ maxAlignmentPadding: 28 }).success).toBe(true)
    expect(sqlFormatStyleOverridesSchema.safeParse({ indentSize: 0 }).success).toBe(false)
    expect(sqlFormatStyleOverridesSchema.safeParse({ indentSize: 9 }).success).toBe(false)
    expect(sqlFormatStyleOverridesSchema.safeParse({ unknownRule: true }).success).toBe(false)
    // Dialect-only rules do not accept split objects
    expect(sqlFormatStyleOverridesSchema.safeParse({ sqlBrackets: { tsql: 'always', bq: 'preserve' } }).success).toBe(false)
    expect(sqlFormatStyleOverridesSchema.safeParse({ bqBackticks: { tsql: 'preserve', bq: 'strip' } }).success).toBe(false)

    // Bounded kwCaseOverrides (max 64) and prototype-key rejection (H7)
    const tooManyKw = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`kw_${i}`, 'upper']))
    expect(sqlFormatStyleOverridesSchema.safeParse({ kwCaseOverrides: tooManyKw }).success).toBe(false)
    for (const unsafeKey of ['__proto__', 'constructor', 'prototype', 'toString']) {
      const obj = Object.defineProperty({}, unsafeKey, { value: 'upper', enumerable: true })
      expect(sqlFormatStyleOverridesSchema.safeParse({ kwCaseOverrides: obj }).success, `kwCaseOverrides.${unsafeKey}`).toBe(false)
    }
  })

  it('has zero no-op overrides across all built-in profiles and baseVersion 1', () => {
    const ids = BUILT_IN_FORMAT_PROFILES.map(profile => profile.id)
    expect(ids).toEqual(['varia-calm', 'strict-sql-server', 'river', 'compact', 'casing-only', 'bigquery-standard'])

    for (const profile of BUILT_IN_FORMAT_PROFILES) {
      expect(profile.baseVersion).toBe(CURRENT_FORMAT_SCHEMA_VERSION)
      expect(profile.builtIn).toBe(true)
      const diff = diffProfileAgainstBase(profile, BUILT_IN_FORMAT_PROFILES)
      expect(diff.noOpOptionKeys, `${profile.id} no-op options`).toEqual([])
      expect(diff.noOpClassKeys, `${profile.id} no-op classes`).toEqual([])
    }

    // Casing-only counts its 3 disabled classes as overrides
    const casingOnly = BUILT_IN_FORMAT_PROFILES.find(p => p.id === 'casing-only')!
    const casingDiff = diffProfileAgainstBase(casingOnly, BUILT_IN_FORMAT_PROFILES)
    expect([...casingDiff.overriddenClassKeys].sort()).toEqual(['layout', 'normalize', 'rewrite'])
    expect(casingDiff.overriddenOptionKeys).toEqual([])
    expect(casingDiff.totalOverrides).toBe(3)
  })

  it('resolves delta inheritance and applies baseVersion forward-compat pinning', () => {
    const teamProfile: SqlFormatProfile = {
      id: 'team-river',
      name: 'Team River',
      baseVersion: 1,
      extends: 'river',
      overrides: { indentSize: 2 }
    }
    const resolved = resolveProfile('team-river', [...BUILT_IN_FORMAT_PROFILES, teamProfile])
    expect(resolved.inheritanceChain).toEqual(['varia-calm', 'river', 'team-river'])
    expect(resolved.options.clauseAlign).toBe('river')
    expect(resolved.options.commaPos).toBe('leading')
    expect(resolved.options.indentSize).toBe(2)
    expect(resolved.versionPinnedRules).toEqual([])

    // Forward-compat pinning: simulate a rule introduced in v2 when profile has baseVersion 1
    const v2Catalog: FormatRuleMetadata[] = FORMAT_RULES.map(rule =>
      rule.key === 'joinInner'
        ? { ...rule, introducedInVersion: 2, preserveDefault: 'preserve' }
        : rule
    )
    const pinned = resolveProfile('team-river', [...BUILT_IN_FORMAT_PROFILES, teamProfile], v2Catalog)
    expect(pinned.versionPinnedRules).toContain('joinInner')
    expect(pinned.options.joinInner).toBe('preserve')

    // Explicit override beats forward-compat pinning
    const explicitOverride: SqlFormatProfile = {
      ...teamProfile,
      id: 'team-river-explicit',
      overrides: { indentSize: 2, joinInner: 'implicit' }
    }
    const unpinned = resolveProfile('team-river-explicit', [...BUILT_IN_FORMAT_PROFILES, explicitOverride], v2Catalog)
    expect(unpinned.versionPinnedRules).not.toContain('joinInner')
    expect(unpinned.options.joinInner).toBe('implicit')
  })

  it('resolves scoped defaults in folder -> connection -> dialect -> global order with null inheritance', () => {
    const defaults = {
      global: 'varia-calm',
      dialect: { tsql: 'strict-sql-server', bigquery: null },
      connections: { 'conn-1': 'river', 'conn-null': null }
    }

    const fromFolder = resolveScopedProfile({ dialect: 'tsql', folderProfileId: 'compact', connectionKey: 'conn-1', defaults })
    expect(fromFolder.source).toBe('folder')
    expect(fromFolder.profileId).toBe('compact')

    const fromConn = resolveScopedProfile({ dialect: 'tsql', folderProfileId: null, connectionKey: 'conn-1', defaults })
    expect(fromConn.source).toBe('connection')
    expect(fromConn.profileId).toBe('river')

    const fromDialect = resolveScopedProfile({ dialect: 'tsql', connectionKey: 'conn-null', defaults })
    expect(fromDialect.source).toBe('dialect')
    expect(fromDialect.profileId).toBe('strict-sql-server')

    const fromGlobal = resolveScopedProfile({ dialect: 'bigquery', connectionKey: 'conn-unknown', defaults })
    expect(fromGlobal.source).toBe('global')
    expect(fromGlobal.profileId).toBe('varia-calm')

    const missingFallback = resolveScopedProfile({
      dialect: 'bigquery',
      folderProfileId: 'deleted-profile',
      defaults: { global: null, dialect: { tsql: null, bigquery: null }, connections: {} }
    })
    expect(missingFallback.source).toBe('builtInFallback')
    expect(missingFallback.profileId).toBe('varia-calm')
    expect(missingFallback.skippedMissingIds).toEqual(['deleted-profile'])

    // H7: Object.prototype key names (`toString`, `constructor`) never match inherited properties
    const protoLookup = resolveScopedProfile({ dialect: 'tsql', connectionKey: 'toString', defaults })
    expect(protoLookup.source).toBe('dialect')
    expect(protoLookup.profileId).toBe('strict-sql-server')
  })

  it('wires language.formatSql in methodPolicies and IPC validation with 1,000,000 char bound', () => {
    expect(methodPolicies['language.formatSql']).toEqual({
      kind: 'unary',
      lane: 'lookup',
      deadlineMs: 10_000,
      providers: ['sqlserver', 'bigquery']
    })

    const validReq = {
      sql: 'SELECT 1;',
      dialect: 'sqlserver' as const,
      enabledClasses: { layout: false, casing: true, normalize: true, rewrite: false },
      options: { kwCase: 'upper', inequalityOp: { tsql: '<>', bq: 'preserve' } },
      behavior: { verifyFormattingOutput: true, lintOnlyMode: false }
    }
    expect(validateRequest('language.formatSql', validReq)).toEqual(validReq)
    expect(() => validateRequest('language.formatSql', { sql: 'x'.repeat(1_000_001) })).toThrow()
    expect(formatSqlRequestSchema.safeParse({ sql: 'SELECT 1', range: { startLine: 3, startColumn: 1, endLine: 2, endColumn: 1 } }).success).toBe(false)

    const validResult = {
      dialect: 'sqlserver' as const,
      formattedSql: 'SELECT 1;',
      changed: false,
      wouldChange: false,
      aborted: false,
      report: {
        verified: true,
        idempotent: true,
        changed: false,
        wouldChange: false,
        lintOnly: false,
        aborted: false,
        linesOverWidth: 0,
        changedTokensByClass: { layout: 0, casing: 0, normalize: 0, rewrite: 0 },
        inactiveRules: [],
        conflicts: [],
        skippedSpans: [],
        ambiguousColumns: [],
        directivesSeen: [],
        sentinelsMasked: 0
      }
    }
    expect(formatSqlResultSchema.parse(validResult)).toEqual(validResult)
    expect(validateResult('language.formatSql', validResult)).toEqual(validResult)
  })

  it('keeps tests/fixtures/sql-format-rules.golden.json in sync for TS <-> C# parity', async () => {
    const describeZodLeaf = (schema: unknown): Record<string, unknown> => {
      const s = schema as {
        def?: { type?: string; options?: unknown[]; shape?: Record<string, unknown> }
        options?: readonly string[]
        minValue?: number
        maxValue?: number
      }
      const kind = s.def?.type
      if (kind === 'enum') return { kind: 'enum', values: [...(s.options ?? [])] }
      if (kind === 'boolean') return { kind: 'bool' }
      if (kind === 'number') return { kind: 'int', min: s.minValue, max: s.maxValue }
      if (kind === 'pipe') return { kind: 'kwCaseOverrides', maxEntries: 64 }
      if (kind === 'object' && s.def?.shape) {
        const fields: Record<string, unknown> = {}
        for (const [fieldKey, fieldSchema] of Object.entries(s.def.shape)) {
          fields[fieldKey] = describeZodLeaf(fieldSchema)
        }
        return { kind: 'object', fields }
      }
      throw new Error(`Unsupported Zod schema type in formatting golden: ${String(kind)}`)
    }

    const rules = FORMAT_RULES.map(rule => {
      const raw = sqlFormatStyleOptionsShape[rule.key] as { def?: { type?: string; options?: unknown[] } }
      const allowDialectSplit = raw.def?.type === 'union'
      const inner = allowDialectSplit ? raw.def!.options![0] : raw
      return {
        key: rule.key,
        allowDialectSplit,
        ...describeZodLeaf(inner)
      }
    })

    const behaviorShape = sqlFormatBehaviorSchema.shape as Record<string, unknown>
    const behaviorRules = Object.entries(behaviorShape).map(([key, fieldSchema]) => ({
      key,
      ...describeZodLeaf(fieldSchema)
    }))

    const golden = {
      schemaVersion: CURRENT_FORMAT_SCHEMA_VERSION,
      behavior: {
        defaults: defaultSqlFormatBehavior,
        rules: behaviorRules
      },
      defaults: {
        tsql: resolveOptionsForDialect(defaultSqlFormatStyleOptions, 'tsql'),
        bigquery: resolveOptionsForDialect(defaultSqlFormatStyleOptions, 'bigquery')
      },
      rules
    }

    const json = JSON.stringify(golden, null, 2) + '\n'
    await expect(json).toMatchFileSnapshot('fixtures/sql-format-rules.golden.json')
  })

  it('M1: validates formatSqlRequestSchema.database bounds and rejects blank, control, and supplementary format characters', () => {
    expect(formatSqlRequestSchema.safeParse({ sql: 'SELECT 1', database: 'SalesDb' }).success).toBe(true)
    expect(formatSqlRequestSchema.safeParse({ sql: 'SELECT 1', database: 'sales_dataset' }).success).toBe(true)
    expect(formatSqlRequestSchema.safeParse({ sql: 'SELECT 1', database: 'a'.repeat(1024) }).success).toBe(true)

    expect(formatSqlRequestSchema.safeParse({ sql: 'SELECT 1', database: '' }).success).toBe(false)
    expect(formatSqlRequestSchema.safeParse({ sql: 'SELECT 1', database: '   ' }).success).toBe(false)
    expect(formatSqlRequestSchema.safeParse({ sql: 'SELECT 1', database: 'a'.repeat(1025) }).success).toBe(false)
    expect(formatSqlRequestSchema.safeParse({ sql: 'SELECT 1', database: 'Bad\0Db' }).success).toBe(false)
    expect(formatSqlRequestSchema.safeParse({ sql: 'SELECT 1', database: 'Bad\nDb' }).success).toBe(false)
    expect(formatSqlRequestSchema.safeParse({ sql: 'SELECT 1', database: 'Bad\uD800Db' }).success).toBe(false)
    expect(formatSqlRequestSchema.safeParse({ sql: 'SELECT 1', database: 'Bad\uDC00Db' }).success).toBe(false)
    expect(formatSqlRequestSchema.safeParse({ sql: 'SELECT 1', database: 'Bad\uDB40\uDC01Db' }).success).toBe(false)
  })
})
