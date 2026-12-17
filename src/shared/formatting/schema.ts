import { z } from 'zod'
import { boundedRecord } from '../zod-bounds'

/** Current schema version for forward-compatible profile `baseVersion` pinning. */
export const CURRENT_FORMAT_SCHEMA_VERSION = 1

export const sqlFormatDialects = ['tsql', 'bigquery'] as const
export type SqlFormatDialect = (typeof sqlFormatDialects)[number]
export const sqlFormatDialectSchema = z.enum(sqlFormatDialects)

export const styleClasses = ['layout', 'casing', 'normalize', 'rewrite'] as const
export type StyleClass = (typeof styleClasses)[number]
export const styleClassSchema = z.enum(styleClasses)

export const enabledStyleClassesSchema = z.object({
  layout: z.boolean(),
  casing: z.boolean(),
  normalize: z.boolean(),
  rewrite: z.boolean()
}).strict()
export type EnabledStyleClasses = z.infer<typeof enabledStyleClassesSchema>

export const defaultEnabledStyleClasses: EnabledStyleClasses = {
  layout: true,
  casing: true,
  normalize: true,
  rewrite: true
}

/** Unified 6-way canonical layout enum across list & clause scopes. */
export const canonicalLayoutModes = ['preserve', 'inline', 'inlineIfFits', 'breakOverN', 'respectFirstBreak', 'alwaysBreak'] as const
export type CanonicalLayoutMode = (typeof canonicalLayoutModes)[number]
export const canonicalLayoutModeSchema = z.enum(canonicalLayoutModes)

/** 7-way layout enum adding width-driven `fill` for `inListLayout` and `insertValuesLayout`. */
export const fillableLayoutModes = [...canonicalLayoutModes, 'fill'] as const
export type FillableLayoutMode = (typeof fillableLayoutModes)[number]
export const fillableLayoutModeSchema = z.enum(fillableLayoutModes)

export type DialectSplit<T> = { readonly tsql: T; readonly bq: T }
export type DialectValue<T> = T | DialectSplit<T>

/** Helper allowing any shared rule to take either a unified value or an explicit `{ tsql, bq }` split. */
export function dialectSplit<T extends z.ZodType>(inner: T) {
  return z.union([inner, z.object({ tsql: inner, bq: inner }).strict()])
}

export function isDialectSplit<T>(value: DialectValue<T>): value is DialectSplit<T> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.hasOwn(value, 'tsql') && Object.hasOwn(value, 'bq') && Object.keys(value).length === 2
}

export function resolveDialectValue<T>(value: DialectValue<T>, dialect: SqlFormatDialect): T {
  if (isDialectSplit(value)) return dialect === 'bigquery' ? value.bq : value.tsql
  return value
}

// ── Section 1: Engine Behavior [B] (strictly OUTSIDE profiles & `.varia-format.json`) ──

export const parseFailurePolicies = ['skipStatement', 'casingOnly', 'abort'] as const
export type ParseFailurePolicy = (typeof parseFailurePolicies)[number]

export const lineEndingModes = ['preserve', 'lf', 'crlf'] as const
export type LineEndingMode = (typeof lineEndingModes)[number]

export const sqlFormatBehaviorSchema = z.object({
  parseFailurePolicy: z.enum(parseFailurePolicies),
  verifyFormattingOutput: z.boolean(),
  lintOnlyMode: z.boolean(),
  confirmRewriteDiff: z.boolean(),
  formatOnSave: z.boolean(),
  formatOnPaste: z.boolean(),
  formatOnExecute: z.boolean(),
  trimTrailingWhitespace: z.boolean(),
  insertFinalNewline: z.boolean(),
  lineEndings: z.enum(lineEndingModes)
}).strict()

export type SqlFormatBehavior = z.infer<typeof sqlFormatBehaviorSchema>

export const defaultSqlFormatBehavior: SqlFormatBehavior = {
  parseFailurePolicy: 'skipStatement',
  verifyFormattingOutput: true,
  lintOnlyMode: false,
  confirmRewriteDiff: false,
  formatOnSave: false,
  formatOnPaste: false,
  formatOnExecute: false,
  trimTrailingWhitespace: true,
  insertFinalNewline: true,
  lineEndings: 'preserve'
}

export const BEHAVIOR_OPTION_KEYS = Object.keys(defaultSqlFormatBehavior) as readonly (keyof SqlFormatBehavior)[]

// ── Sections 2–10: Style Options (inside profiles) ──

const commaPositionSchema = z.enum(['preserve', 'trailing', 'leading'])
const commaContextOverrideSchema = z.enum(['inherit', 'preserve', 'trailing', 'leading'])
const commaPosContextsSchema = z.object({
  select: commaContextOverrideSchema,
  inList: commaContextOverrideSchema,
  ddl: commaContextOverrideSchema,
  fnArgs: commaContextOverrideSchema,
  values: commaContextOverrideSchema,
  set: commaContextOverrideSchema,
  procParams: commaContextOverrideSchema,
  struct: commaContextOverrideSchema,
  options: commaContextOverrideSchema,
  except: commaContextOverrideSchema
}).strict()

const unsafeObjectKeys = new Set(['__proto__', 'constructor', 'prototype', ...Object.getOwnPropertyNames(Object.prototype)])
/** Rejects prototype-polluting or Object.prototype property names in dynamic record keys and IDs. */
export function isSafeRecordKey(key: string): boolean {
  return !unsafeObjectKeys.has(key)
}
/** Bounded own-key check that refuses unsafe prototype keys AND stops early past `maxKeys` without allocating `Object.keys()`. */
const noUnsafeRecordKeys = (maxKeys: number) => (value: unknown): boolean => {
  if (typeof value !== 'object' || value === null) return true
  let count = 0
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue
    if (!isSafeRecordKey(key) || ++count > maxKeys) return false
  }
  return true
}

const kwCaseOverrideValueSchema = z.enum(['preserve', 'upper', 'lower', 'capitalize'])
const kwCaseOverrideKeySchema = z.string().min(1).max(32).regex(/^[A-Za-z_]+$/).refine(isSafeRecordKey, 'Reserved keyword override key is not allowed.')
const kwCaseOverridesSchema = z.custom<unknown>(noUnsafeRecordKeys(64), 'Reserved keyword override key or too many entries.').pipe(boundedRecord(z.record(kwCaseOverrideKeySchema, kwCaseOverrideValueSchema), 64, 'At most 64 keyword casing overrides.'))

const opSpacingSchema = z.enum(['preserve', 'spaced', 'compact'])
const opSpacingOverrideSchema = z.enum(['inherit', 'preserve', 'spaced', 'compact'])
const anchorModeSchema = z.enum(['preserve', 'removeExisting', '1=1', 'TRUE'])

const identCaseTargetsSchema = z.object({
  tables: z.boolean(),
  columns: z.boolean(),
  schemas: z.boolean()
}).strict()

export const sqlFormatStyleOptionsShape = {
  // Section 2: Line Width, Indent & Blank Lines
  maxLineWidthMode: dialectSplit(z.enum(['fixed', 'editorRuler', 'off'])),
  maxLineWidth: dialectSplit(z.number().int().min(40).max(240)),
  indentStyle: dialectSplit(z.enum(['preserve', 'spaces', 'tabs', 'useEditor'])),
  indentSize: dialectSplit(z.number().int().min(1).max(8)),
  tabWidth: dialectSplit(z.number().int().min(1).max(8)),
  continuationIndentMode: dialectSplit(z.enum(['sameAsIndent', 'custom'])),
  continuationIndentSize: dialectSplit(z.number().int().min(0).max(8)),
  indentBlocks: dialectSplit(z.boolean()),
  indentCase: dialectSplit(z.boolean()),
  indentDdlCols: dialectSplit(z.boolean()),
  indentProcParams: dialectSplit(z.boolean()),
  shortStatementInline: dialectSplit(z.enum(['preserve', 'never', 'inlineIfFits'])),
  shortStatementMaxChars: dialectSplit(z.number().int().min(20).max(240)),
  blankBetweenStatements: dialectSplit(z.number().int().min(0).max(3)),
  maxBlankLines: dialectSplit(z.number().int().min(0).max(5)),
  blankBetweenCtes: dialectSplit(z.number().int().min(0).max(2)),
  blankBeforeGo: z.number().int().min(0).max(2),
  blankAfterGo: z.number().int().min(0).max(2),
  preserveSelectBlankLines: dialectSplit(z.boolean()),

  // Section 3: Casing [C]
  kwCase: dialectSplit(z.enum(['preserve', 'upper', 'lower', 'capitalize'])),
  insertedKwCase: dialectSplit(z.enum(['matchPrevailing', 'upper', 'lower', 'capitalize'])),
  kwCaseOverrides: kwCaseOverridesSchema,
  typeCase: dialectSplit(z.enum(['preserve', 'lower', 'upper'])),
  fnCase: dialectSplit(z.enum(['preserve', 'upper', 'lower', 'capitalize'])),
  fnLikeKwCase: dialectSplit(z.enum(['preserve', 'followKw', 'followFn', 'upper', 'lower'])),
  literalCase: dialectSplit(z.enum(['preserve', 'upper', 'lower'])),
  asCase: dialectSplit(z.enum(['preserve', 'followKw', 'upper', 'lower'])),
  sysFnCase: z.enum(['preserve', 'upper', 'lower']),
  varCase: dialectSplit(z.enum(['preserve', 'matchDeclaration', 'lower', 'upper'])),
  hexLiteralCase: dialectSplit(z.enum(['preserve', 'lower', 'upper'])),
  exponentCase: dialectSplit(z.enum(['preserve', 'lower', 'upper'])),

  // Section 4: Alignment & River
  clauseAlign: dialectSplit(z.enum(['preserve', 'left', 'river', 'riverIndent'])),
  riverAnchor: dialectSplit(z.enum(['firstKeyword', 'longestPhrase'])),
  riverIncludeJoins: dialectSplit(z.boolean()),
  maxAlignmentPadding: dialectSplit(z.number().int().min(8).max(60)),
  alignOutlierPolicy: dialectSplit(z.enum(['outlierOptsOut', 'unalignGroup'])),
  alignAs: dialectSplit(z.boolean()),
  alignEquals: dialectSplit(z.boolean()),
  alignOnEquals: dialectSplit(z.boolean()),
  alignDdl: dialectSplit(z.boolean()),
  alignCaseThen: dialectSplit(z.boolean()),
  alignTrailComments: dialectSplit(z.boolean()),

  // Section 5: SELECT, FROM & JOINs
  colLayout: dialectSplit(canonicalLayoutModeSchema),
  colBreakOverN: dialectSplit(z.number().int().min(1).max(20)),
  cteColLayout: dialectSplit(canonicalLayoutModeSchema),
  commaPos: dialectSplit(commaPositionSchema),
  commaPosContexts: commaPosContextsSchema,
  nlAfterSelect: dialectSplit(z.boolean()),
  selectFirstColAlign: dialectSplit(z.enum(['indent', 'afterKeyword'])),
  colAliasAs: dialectSplit(z.enum(['preserve', 'always', 'omit'])),
  tableAliasAs: dialectSplit(z.enum(['preserve', 'always', 'omit'])),
  joinInner: dialectSplit(z.enum(['preserve', 'explicit', 'implicit'])),
  joinOuter: dialectSplit(z.enum(['preserve', 'explicit', 'omit'])),
  indentJoin: dialectSplit(z.boolean()),
  nlBeforeOn: dialectSplit(z.enum(['preserve', 'on', 'off'])),
  shortOnInline: dialectSplit(z.boolean()),
  onPredicateLayout: dialectSplit(canonicalLayoutModeSchema),
  applyLayout: z.enum(['preserve', 'sameAsJoin', 'alwaysBreak']),
  setOpBlankLines: dialectSplit(z.number().int().min(0).max(2)),
  distinctTopPlacement: dialectSplit(z.enum(['sameLine', 'breakAfter'])),
  subqueryParenStyle: dialectSplit(z.enum(['preserve', 'sameLine', 'newLine'])),

  // Section 6: WHERE, HAVING & QUALIFY
  whereAnchor: dialectSplit(anchorModeSchema),
  anchorSpacing: dialectSplit(z.enum(['spaced', 'compact'])),
  whereAnchorOrPolicy: dialectSplit(z.enum(['parenthesize', 'skip'])),
  whereAnchorScope: dialectSplit(z.enum(['selectOnly', 'allDml'])),
  havingAnchor: dialectSplit(anchorModeSchema),
  qualifyAnchor: anchorModeSchema,
  boolPos: dialectSplit(z.enum(['preserve', 'before', 'after'])),
  andBreakPolicy: dialectSplit(canonicalLayoutModeSchema),
  orBreakPolicy: dialectSplit(canonicalLayoutModeSchema),
  parenOrLayout: dialectSplit(canonicalLayoutModeSchema),
  indentBool: dialectSplit(z.boolean()),
  shortWhereInline: dialectSplit(z.boolean()),
  opSpacing: dialectSplit(opSpacingSchema),
  opSpacingComparison: dialectSplit(opSpacingOverrideSchema),
  opSpacingArithmetic: dialectSplit(opSpacingOverrideSchema),
  opSpacingAssignment: dialectSplit(opSpacingOverrideSchema),
  opSpacingConcat: dialectSplit(opSpacingOverrideSchema),
  commaSpacing: dialectSplit(z.enum(['preserve', 'afterOnly', 'none'])),
  betweenInline: dialectSplit(z.enum(['preserve', 'keepInline', 'breakAndIndent'])),

  // Section 7: Identifiers, Qualification & Operators
  qualifyColumns: dialectSplit(z.enum(['preserve', 'qualify'])),
  qualifySingleTableExempt: dialectSplit(z.boolean()),
  qualifyExpandStarPrefix: dialectSplit(z.boolean()),
  autoGenAliases: dialectSplit(z.enum(['preserve', 'initials', 'firstLetter'])),
  qualifyDefaultSchema: dialectSplit(z.enum(['preserve', 'connectionDefault'])),
  identCase: dialectSplit(z.enum(['preserve', 'lower', 'upper', 'matchCatalog'])),
  identCaseTargets: identCaseTargetsSchema,
  inequalityOp: dialectSplit(z.enum(['preserve', '<>', '!='])),

  // Section 8: Statements, CTEs, CASE, Windows & Terminators
  inListLayout: dialectSplit(fillableLayoutModeSchema),
  inListBreakOverN: dialectSplit(z.number().int().min(1).max(50)),
  windowLayout: dialectSplit(canonicalLayoutModeSchema),
  groupOrderLayout: dialectSplit(canonicalLayoutModeSchema),
  groupOrderBreakOverN: dialectSplit(z.number().int().min(1).max(20)),
  explicitAsc: dialectSplit(z.enum(['preserve', 'always', 'omit'])),
  inlineShortCase: dialectSplit(z.boolean()),
  caseInlineMaxChars: dialectSplit(z.number().int().min(20).max(200)),
  caseWhenAlign: dialectSplit(z.enum(['indent', 'alignWithCase'])),
  cteAsPlacement: dialectSplit(z.enum(['sameLine', 'newLine'])),
  insertColLayout: dialectSplit(canonicalLayoutModeSchema),
  insertValuesLayout: dialectSplit(fillableLayoutModeSchema),
  updateSetLayout: dialectSplit(z.enum(['preserve', 'onePerLine', 'inlineIfFits', 'inlineIfSingle'])),
  ddlOpenParen: dialectSplit(z.enum(['sameLine', 'newLine'])),
  ddlConstraintLayout: dialectSplit(z.enum(['preserve', 'inline', 'newLine'])),
  mergeLayout: dialectSplit(z.enum(['preserve', 'standard', 'compact'])),
  semicolons: dialectSplit(z.enum(['preserve', 'always', 'onlyWhereRequired', 'finalOptional'])),
  parenSpace: dialectSplit(z.enum(['preserve', 'none', 'inside'])),
  fnParenSpace: dialectSplit(z.enum(['preserve', 'none', 'before'])),
  kwBeforeParenSpace: dialectSplit(z.enum(['preserve', 'spaced', 'compact'])),

  // Section 9: T-SQL Specific
  sqlBrackets: z.enum(['preserve', 'always', 'strip']),
  bracketSchema: z.boolean(),
  bracketTableCol: z.boolean(),
  bracketAlias: z.boolean(),
  colAliasStyle: z.enum(['preserve', 'asRight', 'equalsLeft']),
  topParens: z.enum(['preserve', 'always']),
  semicolonWith: z.enum(['onlyWhenPreviousUnterminated', 'always', 'never']),
  nolockWith: z.enum(['preserve', 'addWith']),
  tsqlSynProc: z.enum(['preserve', 'procedure', 'proc']),
  tsqlSynTran: z.enum(['preserve', 'transaction', 'tran']),
  tsqlSynExec: z.enum(['preserve', 'execute', 'exec']),
  forceBeginEnd: z.enum(['preserve', 'on', 'removeRedundant']),
  tsqlOptionClauseLayout: z.enum(['preserve', 'sameLine', 'newLine']),
  tsqlProcParamAlign: z.boolean(),
  goCase: z.enum(['preserve', 'upper', 'lower']),
  nestedBlockComments: z.enum(['preserve', 'flatten']),
  lintVarcharWithoutLength: z.boolean(),
  lintUnicodePrefix: z.boolean(),

  // Section 10: BigQuery Specific & Comments
  bqBackticks: z.enum(['preserve', 'always', 'perSegment', 'strip']),
  bqPipeLayout: canonicalLayoutModeSchema,
  bqPipeBreakOverN: z.number().int().min(1).max(10),
  bqPipeIndent: z.boolean(),
  bqTrailingComma: z.enum(['preserve', 'add', 'remove']),
  bqHashComments: z.enum(['preserve', 'toDash', 'toHash']),
  bqStringQuotes: z.enum(['preserve', 'single', 'double']),
  bqTypeAliases: z.enum(['preserve', 'canonical']),
  bqStructLayout: canonicalLayoutModeSchema,
  bqDdlOptionsLayout: canonicalLayoutModeSchema,
  bqExceptLayout: canonicalLayoutModeSchema,
  bqUnnestOffsetLayout: z.enum(['preserve', 'sameLine', 'newLine']),
  normCommentSpace: dialectSplit(z.boolean()),
  trailCommentGap: dialectSplit(z.number().int().min(1).max(8)),
  commentWrapAtWidth: dialectSplit(z.boolean()),
  commentStyle: dialectSplit(z.enum(['preserve', 'line', 'block']))
} as const

export const sqlFormatStyleOptionsSchema = z.object(sqlFormatStyleOptionsShape).strict()
export type SqlFormatStyleOptions = z.infer<typeof sqlFormatStyleOptionsSchema>
export type SqlFormatRuleKey = keyof SqlFormatStyleOptions

export const sqlFormatStyleOverridesSchema = sqlFormatStyleOptionsSchema.partial().strict()
export type SqlFormatStyleOverrides = z.infer<typeof sqlFormatStyleOverridesSchema>

/** Sane Calm Pro defaults (all-dialect base for `varia-calm`). */
export const defaultSqlFormatStyleOptions: SqlFormatStyleOptions = {
  // Section 2
  maxLineWidthMode: 'fixed',
  maxLineWidth: 100,
  indentStyle: 'spaces',
  indentSize: 4,
  tabWidth: 4,
  continuationIndentMode: 'sameAsIndent',
  continuationIndentSize: 4,
  indentBlocks: true,
  indentCase: true,
  indentDdlCols: true,
  indentProcParams: true,
  shortStatementInline: 'preserve',
  shortStatementMaxChars: 60,
  blankBetweenStatements: 1,
  maxBlankLines: 1,
  blankBetweenCtes: 1,
  blankBeforeGo: 1,
  blankAfterGo: 1,
  preserveSelectBlankLines: true,

  // Section 3
  kwCase: 'upper',
  insertedKwCase: 'matchPrevailing',
  kwCaseOverrides: {},
  typeCase: { tsql: 'lower', bq: 'upper' },
  fnCase: 'upper',
  fnLikeKwCase: 'followKw',
  literalCase: 'upper',
  asCase: 'followKw',
  sysFnCase: 'upper',
  varCase: 'matchDeclaration',
  hexLiteralCase: 'preserve',
  exponentCase: 'preserve',

  // Section 4
  clauseAlign: 'left',
  riverAnchor: 'longestPhrase',
  riverIncludeJoins: true,
  maxAlignmentPadding: 28,
  alignOutlierPolicy: 'outlierOptsOut',
  alignAs: false,
  alignEquals: false,
  alignOnEquals: false,
  alignDdl: true,
  alignCaseThen: false,
  alignTrailComments: false,

  // Section 5
  colLayout: 'alwaysBreak',
  colBreakOverN: 3,
  cteColLayout: 'alwaysBreak',
  commaPos: 'trailing',
  commaPosContexts: {
    select: 'inherit',
    inList: 'inherit',
    ddl: 'inherit',
    fnArgs: 'inherit',
    values: 'inherit',
    set: 'inherit',
    procParams: 'inherit',
    struct: 'inherit',
    options: 'inherit',
    except: 'inherit'
  },
  nlAfterSelect: true,
  selectFirstColAlign: 'indent',
  colAliasAs: 'always',
  tableAliasAs: 'preserve',
  joinInner: 'explicit',
  joinOuter: 'omit',
  indentJoin: false,
  nlBeforeOn: 'off',
  shortOnInline: true,
  onPredicateLayout: 'inlineIfFits',
  applyLayout: 'sameAsJoin',
  setOpBlankLines: 1,
  distinctTopPlacement: 'sameLine',
  subqueryParenStyle: 'sameLine',

  // Section 6
  whereAnchor: 'preserve',
  anchorSpacing: 'spaced',
  whereAnchorOrPolicy: 'parenthesize',
  whereAnchorScope: 'selectOnly',
  havingAnchor: 'preserve',
  qualifyAnchor: 'preserve',
  boolPos: 'before',
  andBreakPolicy: 'alwaysBreak',
  orBreakPolicy: 'alwaysBreak',
  parenOrLayout: 'inlineIfFits',
  indentBool: true,
  shortWhereInline: true,
  opSpacing: 'spaced',
  opSpacingComparison: 'inherit',
  opSpacingArithmetic: 'inherit',
  opSpacingAssignment: 'inherit',
  opSpacingConcat: 'inherit',
  commaSpacing: 'afterOnly',
  betweenInline: 'keepInline',

  // Section 7
  qualifyColumns: 'preserve',
  qualifySingleTableExempt: true,
  qualifyExpandStarPrefix: false,
  autoGenAliases: 'preserve',
  qualifyDefaultSchema: 'preserve',
  identCase: 'preserve',
  identCaseTargets: { tables: true, columns: true, schemas: true },
  inequalityOp: { tsql: '<>', bq: 'preserve' },

  // Section 8
  inListLayout: 'fill',
  inListBreakOverN: 5,
  windowLayout: 'inlineIfFits',
  groupOrderLayout: 'inlineIfFits',
  groupOrderBreakOverN: 3,
  explicitAsc: 'preserve',
  inlineShortCase: true,
  caseInlineMaxChars: 60,
  caseWhenAlign: 'indent',
  cteAsPlacement: 'sameLine',
  insertColLayout: 'inlineIfFits',
  insertValuesLayout: 'inlineIfFits',
  updateSetLayout: 'onePerLine',
  ddlOpenParen: 'sameLine',
  ddlConstraintLayout: 'preserve',
  mergeLayout: 'standard',
  semicolons: 'always',
  parenSpace: 'none',
  fnParenSpace: 'none',
  kwBeforeParenSpace: 'spaced',

  // Section 9
  sqlBrackets: 'preserve',
  bracketSchema: true,
  bracketTableCol: true,
  bracketAlias: false,
  colAliasStyle: 'preserve',
  topParens: 'always',
  semicolonWith: 'onlyWhenPreviousUnterminated',
  nolockWith: 'addWith',
  tsqlSynProc: 'procedure',
  tsqlSynTran: 'transaction',
  tsqlSynExec: 'preserve',
  forceBeginEnd: 'preserve',
  tsqlOptionClauseLayout: 'newLine',
  tsqlProcParamAlign: true,
  goCase: 'upper',
  nestedBlockComments: 'preserve',
  lintVarcharWithoutLength: true,
  lintUnicodePrefix: false,

  // Section 10
  bqBackticks: 'preserve',
  bqPipeLayout: 'alwaysBreak',
  bqPipeBreakOverN: 2,
  bqPipeIndent: false,
  bqTrailingComma: 'preserve',
  bqHashComments: 'preserve',
  bqStringQuotes: 'preserve',
  bqTypeAliases: 'preserve',
  bqStructLayout: 'inlineIfFits',
  bqDdlOptionsLayout: 'inlineIfFits',
  bqExceptLayout: 'inlineIfFits',
  bqUnnestOffsetLayout: 'sameLine',
  normCommentSpace: true,
  trailCommentGap: 2,
  commentWrapAtWidth: false,
  commentStyle: 'preserve'
}

// ── Rule Metadata Registry ──

export const formatSections = [
  'layout',
  'casing',
  'alignment',
  'selectJoin',
  'wherePredicates',
  'identifiers',
  'statements',
  'tsql',
  'bigqueryComments'
] as const
export type FormatSectionId = (typeof formatSections)[number]

export interface FormatRuleCondition {
  readonly rule: SqlFormatRuleKey
  readonly values: readonly (string | number | boolean)[]
  readonly dialect?: SqlFormatDialect
  readonly or?: { readonly rule: SqlFormatRuleKey; readonly values: readonly (string | number | boolean)[] }
}

export interface FormatRuleMetadata {
  readonly key: SqlFormatRuleKey
  readonly section: FormatSectionId
  readonly changeClass: StyleClass
  readonly dialects: readonly SqlFormatDialect[]
  readonly splitSupported: boolean
  readonly requiresLayout: boolean
  readonly requiresMetadata: boolean
  readonly essential: boolean
  readonly introducedInVersion: number
  /** Safe no-op value used when `profile.baseVersion < introducedInVersion`. */
  readonly preserveDefault: unknown
  readonly enabledWhen?: readonly FormatRuleCondition[]
  readonly disabledWhen?: readonly FormatRuleCondition[]
}

const both: readonly SqlFormatDialect[] = ['tsql', 'bigquery']
const tsqlOnly: readonly SqlFormatDialect[] = ['tsql']
const bqOnly: readonly SqlFormatDialect[] = ['bigquery']

const riverDisabled: readonly FormatRuleCondition[] = [{ rule: 'clauseAlign', values: ['river', 'riverIndent'] }]
const riverEnabled: readonly FormatRuleCondition[] = [{ rule: 'clauseAlign', values: ['river', 'riverIndent'] }]
const sqlBracketsAlways: readonly FormatRuleCondition[] = [{ rule: 'sqlBrackets', values: ['always'] }]
const whereAnchorActive: readonly FormatRuleCondition[] = [{ rule: 'whereAnchor', values: ['1=1', 'TRUE'] }]

function rule(
  key: SqlFormatRuleKey,
  section: FormatSectionId,
  changeClass: StyleClass,
  opts: {
    dialects?: readonly SqlFormatDialect[]
    splitSupported?: boolean
    requiresLayout?: boolean
    requiresMetadata?: boolean
    essential?: boolean
    introducedInVersion?: number
    preserveDefault?: unknown
    enabledWhen?: readonly FormatRuleCondition[]
    disabledWhen?: readonly FormatRuleCondition[]
  } = {}
): FormatRuleMetadata {
  const dialects = opts.dialects ?? both
  const splitSupported = opts.splitSupported ?? (dialects.length === 2 && key !== 'kwCaseOverrides' && key !== 'commaPosContexts' && key !== 'identCaseTargets')
  const requiresLayout = opts.requiresLayout ?? (changeClass === 'layout')
  const preserveDefault = opts.preserveDefault !== undefined ? opts.preserveDefault : defaultSqlFormatStyleOptions[key]
  return {
    key,
    section,
    changeClass,
    dialects,
    splitSupported,
    requiresLayout,
    requiresMetadata: opts.requiresMetadata ?? false,
    essential: opts.essential ?? false,
    introducedInVersion: opts.introducedInVersion ?? 1,
    preserveDefault,
    ...opts.enabledWhen ? { enabledWhen: opts.enabledWhen } : {},
    ...opts.disabledWhen ? { disabledWhen: opts.disabledWhen } : {}
  }
}

/** Complete rule catalog — EXACTLY 12 rules carry `essential: true`. */
export const FORMAT_RULES: readonly FormatRuleMetadata[] = [
  // Section 2: Line Width, Indent & Blank Lines
  rule('maxLineWidthMode', 'layout', 'layout', { preserveDefault: 'off' }),
  rule('maxLineWidth', 'layout', 'layout', { essential: true, enabledWhen: [{ rule: 'maxLineWidthMode', values: ['fixed'] }] }),
  rule('indentStyle', 'layout', 'layout', { essential: true, preserveDefault: 'preserve' }),
  rule('indentSize', 'layout', 'layout', { essential: true }),
  rule('tabWidth', 'layout', 'layout'),
  rule('continuationIndentMode', 'layout', 'layout'),
  rule('continuationIndentSize', 'layout', 'layout', { enabledWhen: [{ rule: 'continuationIndentMode', values: ['custom'] }] }),
  rule('indentBlocks', 'layout', 'layout'),
  rule('indentCase', 'layout', 'layout'),
  rule('indentDdlCols', 'layout', 'layout'),
  rule('indentProcParams', 'layout', 'layout'),
  rule('shortStatementInline', 'layout', 'layout', { preserveDefault: 'preserve' }),
  rule('shortStatementMaxChars', 'layout', 'layout', { enabledWhen: [{ rule: 'shortStatementInline', values: ['inlineIfFits'] }] }),
  rule('blankBetweenStatements', 'layout', 'layout'),
  rule('maxBlankLines', 'layout', 'layout'),
  rule('blankBetweenCtes', 'layout', 'layout'),
  rule('blankBeforeGo', 'layout', 'layout', { dialects: tsqlOnly }),
  rule('blankAfterGo', 'layout', 'layout', { dialects: tsqlOnly }),
  rule('preserveSelectBlankLines', 'layout', 'layout', { preserveDefault: true }),

  // Section 3: Casing [C]
  rule('kwCase', 'casing', 'casing', { essential: true, preserveDefault: 'preserve' }),
  rule('insertedKwCase', 'casing', 'casing', { preserveDefault: 'matchPrevailing' }),
  rule('kwCaseOverrides', 'casing', 'casing', { splitSupported: false, preserveDefault: {} }),
  rule('typeCase', 'casing', 'casing', { essential: true, preserveDefault: 'preserve' }),
  rule('fnCase', 'casing', 'casing', { preserveDefault: 'preserve' }),
  rule('fnLikeKwCase', 'casing', 'casing', { preserveDefault: 'preserve' }),
  rule('literalCase', 'casing', 'casing', { preserveDefault: 'preserve' }),
  rule('asCase', 'casing', 'casing', { preserveDefault: 'preserve' }),
  rule('sysFnCase', 'casing', 'casing', { dialects: tsqlOnly, preserveDefault: 'preserve' }),
  rule('varCase', 'casing', 'casing', { preserveDefault: 'preserve' }),
  rule('hexLiteralCase', 'casing', 'casing', { preserveDefault: 'preserve' }),
  rule('exponentCase', 'casing', 'casing', { preserveDefault: 'preserve' }),

  // Section 4: Alignment & River
  rule('clauseAlign', 'alignment', 'layout', { essential: true, preserveDefault: 'preserve' }),
  rule('riverAnchor', 'alignment', 'layout', { enabledWhen: riverEnabled }),
  rule('riverIncludeJoins', 'alignment', 'layout', { enabledWhen: riverEnabled }),
  rule('maxAlignmentPadding', 'alignment', 'layout'),
  rule('alignOutlierPolicy', 'alignment', 'layout'),
  rule('alignAs', 'alignment', 'layout', { preserveDefault: false }),
  rule('alignEquals', 'alignment', 'layout', { preserveDefault: false }),
  rule('alignOnEquals', 'alignment', 'layout', {
    preserveDefault: false,
    enabledWhen: [{ rule: 'nlBeforeOn', values: ['on'], or: { rule: 'clauseAlign', values: ['river', 'riverIndent'] } }]
  }),
  rule('alignDdl', 'alignment', 'layout', { preserveDefault: false }),
  rule('alignCaseThen', 'alignment', 'layout', { preserveDefault: false }),
  rule('alignTrailComments', 'alignment', 'layout', { preserveDefault: false }),

  // Section 5: SELECT, FROM & JOINs
  rule('colLayout', 'selectJoin', 'layout', { essential: true, preserveDefault: 'preserve' }),
  rule('colBreakOverN', 'selectJoin', 'layout', { enabledWhen: [{ rule: 'colLayout', values: ['breakOverN'] }] }),
  rule('cteColLayout', 'selectJoin', 'layout', { preserveDefault: 'preserve' }),
  rule('commaPos', 'selectJoin', 'layout', { essential: true, preserveDefault: 'preserve' }),
  rule('commaPosContexts', 'selectJoin', 'layout', { splitSupported: false }),
  rule('nlAfterSelect', 'selectJoin', 'layout', { disabledWhen: riverDisabled }),
  rule('selectFirstColAlign', 'selectJoin', 'layout', { disabledWhen: riverDisabled }),
  rule('colAliasAs', 'selectJoin', 'normalize', {
    essential: true,
    preserveDefault: 'preserve',
    disabledWhen: [{ dialect: 'tsql', rule: 'colAliasStyle', values: ['equalsLeft'] }]
  }),
  rule('tableAliasAs', 'selectJoin', 'normalize', { preserveDefault: 'preserve' }),
  rule('joinInner', 'selectJoin', 'normalize', { preserveDefault: 'preserve' }),
  rule('joinOuter', 'selectJoin', 'normalize', { preserveDefault: 'preserve' }),
  rule('indentJoin', 'selectJoin', 'layout', { disabledWhen: riverDisabled }),
  rule('nlBeforeOn', 'selectJoin', 'layout', { preserveDefault: 'preserve' }),
  rule('shortOnInline', 'selectJoin', 'layout'),
  rule('onPredicateLayout', 'selectJoin', 'layout', { preserveDefault: 'preserve' }),
  rule('applyLayout', 'selectJoin', 'layout', { dialects: tsqlOnly, preserveDefault: 'preserve' }),
  rule('setOpBlankLines', 'selectJoin', 'layout'),
  rule('distinctTopPlacement', 'selectJoin', 'layout'),
  rule('subqueryParenStyle', 'selectJoin', 'layout', { preserveDefault: 'preserve' }),

  // Section 6: WHERE, HAVING & QUALIFY
  rule('whereAnchor', 'wherePredicates', 'rewrite', { essential: true, preserveDefault: 'preserve' }),
  rule('anchorSpacing', 'wherePredicates', 'layout', { enabledWhen: whereAnchorActive }),
  rule('whereAnchorOrPolicy', 'wherePredicates', 'rewrite', { enabledWhen: whereAnchorActive }),
  rule('whereAnchorScope', 'wherePredicates', 'rewrite', { enabledWhen: whereAnchorActive }),
  rule('havingAnchor', 'wherePredicates', 'rewrite', { preserveDefault: 'preserve' }),
  rule('qualifyAnchor', 'wherePredicates', 'rewrite', { dialects: bqOnly, preserveDefault: 'preserve' }),
  rule('boolPos', 'wherePredicates', 'layout', { essential: true, preserveDefault: 'preserve' }),
  rule('andBreakPolicy', 'wherePredicates', 'layout', { preserveDefault: 'preserve' }),
  rule('orBreakPolicy', 'wherePredicates', 'layout', { preserveDefault: 'preserve' }),
  rule('parenOrLayout', 'wherePredicates', 'layout', { preserveDefault: 'preserve' }),
  rule('indentBool', 'wherePredicates', 'layout', { disabledWhen: riverDisabled }),
  rule('shortWhereInline', 'wherePredicates', 'layout'),
  rule('opSpacing', 'wherePredicates', 'layout', { preserveDefault: 'preserve' }),
  rule('opSpacingComparison', 'wherePredicates', 'layout', { preserveDefault: 'inherit' }),
  rule('opSpacingArithmetic', 'wherePredicates', 'layout', { preserveDefault: 'inherit' }),
  rule('opSpacingAssignment', 'wherePredicates', 'layout', { preserveDefault: 'inherit' }),
  rule('opSpacingConcat', 'wherePredicates', 'layout', { preserveDefault: 'inherit' }),
  rule('commaSpacing', 'wherePredicates', 'layout', { preserveDefault: 'preserve' }),
  rule('betweenInline', 'wherePredicates', 'layout', { preserveDefault: 'preserve' }),

  // Section 7: Identifiers, Qualification & Operators
  rule('qualifyColumns', 'identifiers', 'rewrite', { requiresMetadata: true, preserveDefault: 'preserve' }),
  rule('qualifySingleTableExempt', 'identifiers', 'rewrite', { enabledWhen: [{ rule: 'qualifyColumns', values: ['qualify'] }] }),
  rule('qualifyExpandStarPrefix', 'identifiers', 'rewrite', { requiresMetadata: true, preserveDefault: false, enabledWhen: [{ rule: 'qualifyColumns', values: ['qualify'] }] }),
  rule('autoGenAliases', 'identifiers', 'rewrite', { requiresMetadata: true, preserveDefault: 'preserve' }),
  rule('qualifyDefaultSchema', 'identifiers', 'rewrite', { requiresMetadata: true, preserveDefault: 'preserve' }),
  rule('identCase', 'identifiers', 'rewrite', { requiresMetadata: true, preserveDefault: 'preserve' }),
  rule('identCaseTargets', 'identifiers', 'rewrite', { splitSupported: false, requiresMetadata: true, enabledWhen: [{ rule: 'identCase', values: ['lower', 'upper', 'matchCatalog'] }] }),
  rule('inequalityOp', 'identifiers', 'normalize', { preserveDefault: 'preserve' }),

  // Section 8: Statements, CTEs, CASE, Windows & Terminators
  rule('inListLayout', 'statements', 'layout', { preserveDefault: 'preserve' }),
  rule('inListBreakOverN', 'statements', 'layout', { enabledWhen: [{ rule: 'inListLayout', values: ['breakOverN'] }] }),
  rule('windowLayout', 'statements', 'layout', { preserveDefault: 'preserve' }),
  rule('groupOrderLayout', 'statements', 'layout', { preserveDefault: 'preserve' }),
  rule('groupOrderBreakOverN', 'statements', 'layout', { enabledWhen: [{ rule: 'groupOrderLayout', values: ['breakOverN'] }] }),
  rule('explicitAsc', 'statements', 'normalize', { preserveDefault: 'preserve' }),
  rule('inlineShortCase', 'statements', 'layout'),
  rule('caseInlineMaxChars', 'statements', 'layout', { enabledWhen: [{ rule: 'inlineShortCase', values: [true] }] }),
  rule('caseWhenAlign', 'statements', 'layout'),
  rule('cteAsPlacement', 'statements', 'layout'),
  rule('insertColLayout', 'statements', 'layout', { preserveDefault: 'preserve' }),
  rule('insertValuesLayout', 'statements', 'layout', { preserveDefault: 'preserve' }),
  rule('updateSetLayout', 'statements', 'layout', { preserveDefault: 'preserve' }),
  rule('ddlOpenParen', 'statements', 'layout'),
  rule('ddlConstraintLayout', 'statements', 'layout', { preserveDefault: 'preserve' }),
  rule('mergeLayout', 'statements', 'layout', { preserveDefault: 'preserve' }),
  rule('semicolons', 'statements', 'normalize', { essential: true, preserveDefault: 'preserve' }),
  rule('parenSpace', 'statements', 'layout', { preserveDefault: 'preserve' }),
  rule('fnParenSpace', 'statements', 'layout', { preserveDefault: 'preserve' }),
  rule('kwBeforeParenSpace', 'statements', 'layout', { preserveDefault: 'preserve' }),

  // Section 9: T-SQL Specific
  rule('sqlBrackets', 'tsql', 'normalize', { dialects: tsqlOnly, preserveDefault: 'preserve' }),
  rule('bracketSchema', 'tsql', 'normalize', { dialects: tsqlOnly, enabledWhen: sqlBracketsAlways }),
  rule('bracketTableCol', 'tsql', 'normalize', { dialects: tsqlOnly, enabledWhen: sqlBracketsAlways }),
  rule('bracketAlias', 'tsql', 'normalize', { dialects: tsqlOnly, enabledWhen: sqlBracketsAlways }),
  rule('colAliasStyle', 'tsql', 'normalize', { dialects: tsqlOnly, preserveDefault: 'preserve' }),
  rule('topParens', 'tsql', 'normalize', { dialects: tsqlOnly, preserveDefault: 'preserve' }),
  rule('semicolonWith', 'tsql', 'normalize', { dialects: tsqlOnly }),
  rule('nolockWith', 'tsql', 'normalize', { dialects: tsqlOnly, preserveDefault: 'preserve' }),
  rule('tsqlSynProc', 'tsql', 'normalize', { dialects: tsqlOnly, preserveDefault: 'preserve' }),
  rule('tsqlSynTran', 'tsql', 'normalize', { dialects: tsqlOnly, preserveDefault: 'preserve' }),
  rule('tsqlSynExec', 'tsql', 'normalize', { dialects: tsqlOnly, preserveDefault: 'preserve' }),
  rule('forceBeginEnd', 'tsql', 'rewrite', { dialects: tsqlOnly, preserveDefault: 'preserve' }),
  rule('tsqlOptionClauseLayout', 'tsql', 'layout', { dialects: tsqlOnly, preserveDefault: 'preserve' }),
  rule('tsqlProcParamAlign', 'tsql', 'layout', { dialects: tsqlOnly, preserveDefault: false }),
  rule('goCase', 'tsql', 'casing', { dialects: tsqlOnly, preserveDefault: 'preserve' }),
  rule('nestedBlockComments', 'tsql', 'normalize', { dialects: tsqlOnly, preserveDefault: 'preserve' }),
  rule('lintVarcharWithoutLength', 'tsql', 'normalize', { dialects: tsqlOnly, preserveDefault: false }),
  rule('lintUnicodePrefix', 'tsql', 'normalize', { dialects: tsqlOnly, preserveDefault: false }),

  // Section 10: BigQuery Specific & Comments
  rule('bqBackticks', 'bigqueryComments', 'normalize', { dialects: bqOnly, preserveDefault: 'preserve' }),
  rule('bqPipeLayout', 'bigqueryComments', 'layout', { dialects: bqOnly, preserveDefault: 'preserve' }),
  rule('bqPipeBreakOverN', 'bigqueryComments', 'layout', { dialects: bqOnly, enabledWhen: [{ rule: 'bqPipeLayout', values: ['breakOverN'] }] }),
  rule('bqPipeIndent', 'bigqueryComments', 'layout', { dialects: bqOnly, preserveDefault: false }),
  rule('bqTrailingComma', 'bigqueryComments', 'normalize', { dialects: bqOnly, preserveDefault: 'preserve' }),
  rule('bqHashComments', 'bigqueryComments', 'normalize', { dialects: bqOnly, preserveDefault: 'preserve' }),
  rule('bqStringQuotes', 'bigqueryComments', 'normalize', { dialects: bqOnly, preserveDefault: 'preserve' }),
  rule('bqTypeAliases', 'bigqueryComments', 'normalize', { dialects: bqOnly, preserveDefault: 'preserve' }),
  rule('bqStructLayout', 'bigqueryComments', 'layout', { dialects: bqOnly, preserveDefault: 'preserve' }),
  rule('bqDdlOptionsLayout', 'bigqueryComments', 'layout', { dialects: bqOnly, preserveDefault: 'preserve' }),
  rule('bqExceptLayout', 'bigqueryComments', 'layout', { dialects: bqOnly, preserveDefault: 'preserve' }),
  rule('bqUnnestOffsetLayout', 'bigqueryComments', 'layout', { dialects: bqOnly, preserveDefault: 'preserve' }),
  rule('normCommentSpace', 'bigqueryComments', 'normalize', { preserveDefault: false }),
  rule('trailCommentGap', 'bigqueryComments', 'layout'),
  rule('commentWrapAtWidth', 'bigqueryComments', 'layout', { preserveDefault: false }),
  rule('commentStyle', 'bigqueryComments', 'normalize', { preserveDefault: 'preserve' })
]

export const FORMAT_RULES_BY_KEY: Readonly<Record<SqlFormatRuleKey, FormatRuleMetadata>> = Object.fromEntries(
  FORMAT_RULES.map(entry => [entry.key, entry])
) as Record<SqlFormatRuleKey, FormatRuleMetadata>

// ── Profile & Store Schemas ──

export const formatProfileLimits = {
  maxCustomProfiles: 64,
  maxScopedConnections: 512,
  maxExtendsDepth: 16,
  maxStoreBytes: 512 * 1024,
  maxProfileNameLength: 64,
  maxProfileDescriptionLength: 256,
  maxScopeKeyLength: 128
} as const

export const profileIdSchema = z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9_-]*$/).refine(isSafeRecordKey, 'Reserved profile ID is not allowed.')
const nullableProfileIdSchema = profileIdSchema.nullable()
export const scopeKeySchema = z.string().min(1).max(formatProfileLimits.maxScopeKeyLength).regex(/^[^\p{Cc}\p{Cf}]+$/u).refine(isSafeRecordKey, 'Reserved scope key is not allowed.')

export const sqlFormatProfileSchema = z.object({
  id: profileIdSchema,
  name: z.string().trim().min(1).max(formatProfileLimits.maxProfileNameLength),
  description: z.string().max(formatProfileLimits.maxProfileDescriptionLength).optional(),
  builtIn: z.boolean().optional(),
  baseVersion: z.number().int().min(0).max(100),
  extends: profileIdSchema.optional(),
  enabledClasses: enabledStyleClassesSchema.partial().strict().optional(),
  overrides: sqlFormatStyleOverridesSchema
}).strict()

export type SqlFormatProfile = z.infer<typeof sqlFormatProfileSchema>

export const sqlFormatScopedDefaultsSchema = z.object({
  global: nullableProfileIdSchema,
  dialect: z.object({
    tsql: nullableProfileIdSchema,
    bigquery: nullableProfileIdSchema
  }).strict(),
  connections: z.custom<unknown>(noUnsafeRecordKeys(formatProfileLimits.maxScopedConnections), 'Reserved scope key or too many scoped connection defaults.').pipe(boundedRecord(z.record(scopeKeySchema, nullableProfileIdSchema), formatProfileLimits.maxScopedConnections, `At most ${formatProfileLimits.maxScopedConnections} scoped connection defaults.`))
}).strict()

export type SqlFormatScopedDefaults = z.infer<typeof sqlFormatScopedDefaultsSchema>

export const defaultScopedDefaults: SqlFormatScopedDefaults = {
  global: 'varia-calm',
  dialect: { tsql: null, bigquery: null },
  connections: {}
}

export const sqlFormatProfileStoreFileSchema = z.object({
  version: z.literal(1),
  profiles: z.array(sqlFormatProfileSchema).max(formatProfileLimits.maxCustomProfiles),
  defaults: sqlFormatScopedDefaultsSchema
}).strict()

export type SqlFormatProfileStoreFile = z.infer<typeof sqlFormatProfileStoreFileSchema>

// ── IPC Request/Response Schemas for `language.formatSql` ──

export const formatSqlRangeSchema = z.object({
  startLine: z.number().int().min(1).max(1_000_000),
  startColumn: z.number().int().min(1).max(1_000_000),
  endLine: z.number().int().min(1).max(1_000_000),
  endColumn: z.number().int().min(1).max(1_000_000)
}).strict().refine(
  range => range.endLine > range.startLine || (range.endLine === range.startLine && range.endColumn >= range.startColumn),
  'Format range end must not precede range start.'
)
export type FormatSqlRange = z.infer<typeof formatSqlRangeSchema>

/**
 * Sanitizes an optional database (SQL Server) or default dataset (BigQuery) name before forwarding it in
 * `language.formatSql`. Rejects blank, oversize, control/format/surrogate values, and for BigQuery requires
 * a valid dataset identifier (`^\w{1,1024}$`) so UI placeholders like `<no default dataset>` never trigger
 * `INVALID_PARAMS`.
 */
export function sanitizeFormatDatabase(
  database: string | undefined | null,
  dialect: 'sqlserver' | 'tsql' | 'bigquery'
): string | undefined {
  if (typeof database !== 'string') return undefined
  const trimmed = database.trim()
  if (trimmed.length === 0 || trimmed.length > 1024) return undefined
  if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(trimmed)) return undefined
  if (dialect === 'bigquery') {
    return /^\w{1,1024}$/.test(trimmed) ? trimmed : undefined
  }
  return trimmed
}

export const formatSqlRequestSchema = z.object({
  sql: z.string().max(1_000_000, 'SQL script is too large to format (maximum 1,000,000 characters).'),
  dialect: z.enum(['sqlserver', 'bigquery']).optional(),
  connectionId: z.uuid().optional(),
  database: z.string().min(1).max(1024).refine(
    value => value.trim().length > 0 && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value),
    'Database or dataset name cannot be blank or contain control characters.'
  ).optional(),
  range: formatSqlRangeSchema.optional(),
  enabledClasses: enabledStyleClassesSchema.optional(),
  options: sqlFormatStyleOverridesSchema.optional(),
  behavior: sqlFormatBehaviorSchema.partial().strict().optional(),
  baseVersion: z.number().int().min(0).max(100).optional(),
  profileName: z.string().max(64).optional(),
  editorIndentSize: z.number().int().min(1).max(8).optional(),
  editorInsertSpaces: z.boolean().optional(),
  editorRulerColumn: z.number().int().min(40).max(240).optional(),
  requestId: z.uuid().optional()
}).strict()

export type FormatSqlParams = z.infer<typeof formatSqlRequestSchema>

export const formatSqlInactiveRuleSchema = z.object({
  rule: z.string().min(1).max(64),
  reason: z.enum(['requiresLayout', 'requiresMetadata', 'unsupportedDialect', 'disabledByDependency'])
}).strict()

export const formatSqlConflictSchema = z.object({
  rule: z.string().min(1).max(64),
  message: z.string().min(1).max(512)
}).strict()

export const formatSqlSkippedSpanSchema = z.object({
  kind: z.enum(['fmtOff', 'fmtSkip', 'parseError', 'unsupportedConstruct', 'commentFallback']),
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
  reason: z.string().min(1).max(512),
  /** The lines the span occupies in `formattedSql`, when the backend knows where it placed the span. */
  formattedStartLine: z.number().int().min(1).optional(),
  formattedEndLine: z.number().int().min(1).optional()
}).strict()

export const formatSqlClassCountsSchema = z.object({
  layout: z.number().int().min(0),
  casing: z.number().int().min(0),
  normalize: z.number().int().min(0),
  rewrite: z.number().int().min(0)
}).strict()

export const formatSqlReportSchema = z.object({
  verified: z.boolean(),
  idempotent: z.boolean(),
  changed: z.boolean(),
  wouldChange: z.boolean(),
  lintOnly: z.boolean(),
  aborted: z.boolean(),
  abortReason: z.string().max(512).optional(),
  linesOverWidth: z.number().int().min(0),
  changedTokensByClass: formatSqlClassCountsSchema,
  inactiveRules: z.array(formatSqlInactiveRuleSchema).max(256),
  conflicts: z.array(formatSqlConflictSchema).max(128),
  skippedSpans: z.array(formatSqlSkippedSpanSchema).max(1024),
  ambiguousColumns: z.array(z.string().min(1).max(256)).max(512),
  directivesSeen: z.array(z.string().min(1).max(128)).max(256),
  profileOverrideDirective: z.string().max(64).optional(),
  sentinelsMasked: z.number().int().min(0)
}).strict()

export const formatSqlResultSchema = z.object({
  dialect: z.enum(['sqlserver', 'bigquery']),
  formattedSql: z.string().max(2_000_000),
  changed: z.boolean(),
  wouldChange: z.boolean(),
  aborted: z.boolean(),
  abortReason: z.string().max(512).optional(),
  report: formatSqlReportSchema
}).strict()

export type FormatSqlResult = z.infer<typeof formatSqlResultSchema>

// ── Main IPC Schemas for Profile Store ──

export const setScopedDefaultRequestSchema = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('global'), profileId: nullableProfileIdSchema }).strict(),
  z.object({ scope: z.literal('dialect'), dialect: sqlFormatDialectSchema, profileId: nullableProfileIdSchema }).strict(),
  z.object({ scope: z.literal('connection'), connectionKey: scopeKeySchema, profileId: nullableProfileIdSchema }).strict()
])
export type SetScopedDefaultRequest = z.infer<typeof setScopedDefaultRequestSchema>

export const deleteProfileRequestSchema = z.object({
  profileId: profileIdSchema
}).strict()
export type DeleteProfileRequest = z.infer<typeof deleteProfileRequestSchema>

export interface SqlFormatProfilesState {
  readonly builtInProfiles: readonly SqlFormatProfile[]
  readonly customProfiles: readonly SqlFormatProfile[]
  readonly defaults: SqlFormatScopedDefaults
  readonly warning?: string
}
