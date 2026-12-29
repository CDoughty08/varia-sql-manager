import { z } from 'zod'
import { boundedRecord } from '../zod-bounds.ts'
import { ssisProtectionLevels, ssisStudioLimits, type SsisProtectionLevel } from './contracts.ts'
import { ssisFileSha256Schema } from './package-files.ts'

// ============================================================================
// SSIS Data Type Catalogs (Project.params TypeCodes & .dtsx VARENUM Codes)
// ============================================================================

export interface SsisDataTypeOption {
  readonly code: number
  readonly name: string
  readonly ssisType: string
}

/** System.TypeCode values used in Project.params <SSIS:Property SSIS:Name="DataType">. */
export const ssisProjectParamTypes: readonly SsisDataTypeOption[] = [
  { code: 18, name: 'String', ssisType: 'DT_WSTR(4000)' },
  { code: 9, name: 'Int32', ssisType: 'DT_I4' },
  { code: 11, name: 'Int64', ssisType: 'DT_I8' },
  { code: 7, name: 'Int16', ssisType: 'DT_I2' },
  { code: 3, name: 'Boolean', ssisType: 'DT_BOOL' },
  { code: 16, name: 'DateTime', ssisType: 'DT_DBTIMESTAMP' },
  { code: 15, name: 'Decimal', ssisType: 'DT_DECIMAL(4)' },
  { code: 14, name: 'Double', ssisType: 'DT_R8' },
  { code: 13, name: 'Single', ssisType: 'DT_R4' },
  { code: 6, name: 'Byte', ssisType: 'DT_UI1' },
  { code: 5, name: 'SByte', ssisType: 'DT_I1' },
  { code: 8, name: 'UInt16', ssisType: 'DT_UI2' },
  { code: 10, name: 'UInt32', ssisType: 'DT_UI4' },
  { code: 12, name: 'UInt64', ssisType: 'DT_UI8' }
] as const

/** OLE Automation VARENUM values used in .dtsx <DTS:VariableValue DTS:DataType="...">. */
export const ssisVariableTypes: readonly SsisDataTypeOption[] = [
  { code: 8, name: 'String', ssisType: 'DT_WSTR(4000)' },
  { code: 3, name: 'Int32', ssisType: 'DT_I4' },
  { code: 20, name: 'Int64', ssisType: 'DT_I8' },
  { code: 2, name: 'Int16', ssisType: 'DT_I2' },
  { code: 11, name: 'Boolean', ssisType: 'DT_BOOL' },
  { code: 7, name: 'DateTime', ssisType: 'DT_DBTIMESTAMP' },
  { code: 14, name: 'Decimal', ssisType: 'DT_DECIMAL(4)' },
  { code: 5, name: 'Double', ssisType: 'DT_R8' },
  { code: 4, name: 'Single', ssisType: 'DT_R4' },
  { code: 17, name: 'Byte', ssisType: 'DT_UI1' },
  { code: 16, name: 'SByte', ssisType: 'DT_I1' },
  { code: 18, name: 'UInt16', ssisType: 'DT_UI2' },
  { code: 19, name: 'UInt32', ssisType: 'DT_UI4' },
  { code: 21, name: 'UInt64', ssisType: 'DT_UI8' },
  { code: 13, name: 'Object', ssisType: 'DT_UNKNOWN' }
] as const

export const ssisExpressionLimits = {
  maxExpressionChars: 4_000,
  maxVariablesPerPackage: 1_024,
  maxParentScopes: 128,
  maxOverrides: 128,
  maxOverrideKeyChars: 260,
  maxOverrideValueChars: 65_536,
  /** All values together, so that they fit in one request. */
  maxOverrideChars: 1_000_000,
  maxDesignValueChars: 65_536
} as const

// ============================================================================
// Renderer <-> Main DTOs (Opaque Handle API; NEVER carries sensitive plaintext)
// ============================================================================

export interface SsisProjectParamView {
  readonly id: string
  readonly name: string
  readonly dataType: number
  readonly dataTypeName: string
  readonly sensitive: boolean
  readonly required: boolean
  readonly hasValue: boolean
  /** Always null when sensitive is true. */
  readonly value: string | null
  readonly description: string
}

export interface SsisProjectParamsSnapshot {
  readonly projectKey: string
  readonly protectionLevel: SsisProtectionLevel
  readonly requiresPassword: boolean
  readonly locked: boolean
  readonly parameters: readonly SsisProjectParamView[]
}

export interface SsisProjectParamSaveItem {
  readonly id?: string
  readonly name: string
  readonly previousName?: string
  readonly dataType: number
  readonly sensitive: boolean
  readonly required: boolean
  /** Must be omitted when sensitive is true; edits route via setSecret(). */
  readonly value?: string
  readonly clearSecret: boolean
  readonly description: string
}

export interface SsisSaveProjectParamsInput {
  readonly projectId: string
  readonly protectionLevel?: SsisProtectionLevel
  readonly parameters: readonly SsisProjectParamSaveItem[]
  readonly requestId?: string
}

export type SsisScopeKind = 'package' | 'container' | 'dataFlow' | 'eventHandler' | 'task'

export interface SsisPackageScopeView {
  readonly id: string
  readonly dtsId?: string | null
  readonly name: string
  readonly kind: SsisScopeKind
  readonly path: string
  readonly parentScopeId?: string | null
}

export interface SsisPackageVariableView {
  readonly id: string
  readonly dtsId: string
  readonly scopeId: string
  readonly scopeName: string
  readonly scopeKind: SsisScopeKind
  readonly namespace: string
  readonly name: string
  readonly dataType: number
  readonly dataTypeName: string
  readonly ssisType: string
  /** Always null when sensitive is true. */
  readonly value: string | null
  readonly hasValue: boolean
  readonly sensitive: boolean
  readonly readOnly: boolean
  readonly raiseChangedEvent: boolean
  readonly evaluateAsExpression: boolean
  readonly expression: string
  readonly evaluatedPreview: string | null
  readonly evaluationError: string | null
}

export interface SsisSystemVariableView {
  readonly name: string
  readonly dataTypeName: string
  readonly ssisType: string
  readonly previewValue: string
  readonly description: string
}

export interface SsisParamRefView {
  readonly name: string
  readonly dataTypeName: string
  readonly ssisType: string
  readonly sensitive: boolean
  readonly previewValue: string | null
}

export interface SsisPackageVariablesSnapshot {
  readonly packageName: string
  readonly protectionLevel: SsisProtectionLevel
  readonly scopes: readonly SsisPackageScopeView[]
  readonly variables: readonly SsisPackageVariableView[]
  readonly systemVariables: readonly SsisSystemVariableView[]
  readonly projectParameters: readonly SsisParamRefView[]
  readonly packageParameters: readonly SsisParamRefView[]
  readonly fileSha256?: string
}

/** What tells the variables of a package apart. */
export interface SsisVariableName {
  readonly scopeId: string
  readonly namespace: string
  readonly name: string
}

export interface SsisVariableSaveItem {
  readonly dtsId?: string
  /** What the file calls it, for a variable renamed or moved since it was read. */
  readonly previous?: SsisVariableName
  readonly scopeId: string
  readonly namespace: string
  readonly name: string
  readonly dataType: number
  readonly value?: string
  readonly sensitive: boolean
  readonly clearSecret: boolean
  readonly readOnly: boolean
  readonly raiseChangedEvent: boolean
  readonly evaluateAsExpression: boolean
  readonly expression: string
}

export interface SsisSavePackageVariablesInput {
  readonly projectId?: string
  readonly packageId: string
  readonly variables: readonly SsisVariableSaveItem[]
  readonly baseSha256?: string
  readonly requestId?: string
}

export interface SsisExpressionOverrideInput {
  readonly value?: string
  readonly dataType?: string
  readonly isNull?: boolean
  /** The variable is evaluated from this, with `value` as its design value, as a saved one is. */
  readonly expression?: string
  /** The variable is masked, as a saved sensitive one is; it has no value here. */
  readonly sensitive?: true
}

export interface SsisEvaluateExpressionInput {
  readonly projectId?: string
  readonly packageId?: string
  readonly scopeId?: string
  /** The scopes around `scopeId`, closest first, when they are not those the saved package has. */
  readonly parentScopeIds?: readonly string[]
  readonly expression: string
  readonly overrides?: Readonly<Record<string, SsisExpressionOverrideInput>>
  /** Variables of the saved package, as `User::Name`, that the open one no longer has where the expression stands. */
  readonly removedVariables?: readonly string[]
  /** Accepts `@[User::X] = ...`, which only some expressions may do. */
  readonly allowAssignment?: boolean
  readonly requestId?: string
}

export interface SsisExpressionTokenView {
  readonly kind: string
  readonly start: number
  readonly length: number
}

export interface SsisExpressionDiagnosticView {
  readonly code: string
  readonly severity: 'error' | 'warning' | 'info'
  readonly message: string
  readonly start: number
  readonly length: number
}

export interface SsisExpressionRefView {
  readonly token: string
  readonly namespace: string
  readonly name: string
  readonly isColumn: boolean
  readonly dataType: string
  readonly sensitive: boolean
  readonly resolvedValue: string | null
  readonly isOverride: boolean
}

export interface SsisEvaluateExpressionResult {
  readonly valid: boolean
  readonly resultType: string
  readonly resultValue: string | null
  readonly isNull: boolean
  readonly tokens: readonly SsisExpressionTokenView[]
  readonly diagnostics: readonly SsisExpressionDiagnosticView[]
  readonly referencedVariables: readonly SsisExpressionRefView[]
}

// ============================================================================
// Main-Only Varia.Backend RPC Contracts (merged into SsisStudioMainMethods)
// ============================================================================

export interface SsisStudioExpressionMainMethods {
  'ssisStudio.getProjectParams': {
    params: {
      readonly solutionSessionId: string
      readonly rootPath: string
      readonly projectPath: string
      readonly projectKey: string
    }
    result: SsisProjectParamsSnapshot
  }
  'ssisStudio.saveProjectParams': {
    params: {
      readonly solutionSessionId: string
      readonly rootPath: string
      readonly projectPath: string
      readonly projectKey: string
      readonly protectionLevel?: SsisProtectionLevel
      readonly parameters: readonly SsisProjectParamSaveItem[]
    }
    result: SsisProjectParamsSnapshot
  }
  'ssisStudio.getPackageVariables': {
    params: {
      readonly solutionSessionId: string
      readonly rootPath: string
      readonly packagePath: string
      readonly projectPath?: string
      readonly projectKey?: string
    }
    result: SsisPackageVariablesSnapshot
  }
  'ssisStudio.savePackageVariables': {
    params: {
      readonly solutionSessionId: string
      readonly rootPath: string
      readonly packagePath: string
      readonly projectPath?: string
      readonly projectKey?: string
      readonly variables: readonly SsisVariableSaveItem[]
      readonly baseSha256?: string
    }
    result: SsisPackageVariablesSnapshot
  }
  'ssisStudio.evaluateExpression': {
    params: {
      readonly solutionSessionId: string
      readonly expression: string
      readonly rootPath?: string
      readonly packagePath?: string
      readonly projectPath?: string
      readonly projectKey?: string
      readonly scopeId?: string
      readonly parentScopeIds?: readonly string[]
      readonly overrides?: Readonly<Record<string, SsisExpressionOverrideInput>>
      readonly removedVariables?: readonly string[]
      readonly allowAssignment?: boolean
    }
    result: SsisEvaluateExpressionResult
  }
}

// ============================================================================
// Strict Zod Schemas for Main IPC Validation (Opaque Handles Only)
// ============================================================================

const opaqueId = z.uuid()
const ssisIdentifier = z.string().trim().min(1).max(ssisStudioLimits.maxNameChars)
  .refine(name => !name.includes('\0'), 'Name contains an invalid NUL character.')
const validProjectParamTypeCodes = new Set([1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18])
const validVariableTypeCodes = new Set([2, 3, 4, 5, 6, 7, 8, 11, 13, 14, 16, 17, 18, 19, 20, 21, 72])

export const ssisGetProjectParamsSchema = z.object({
  projectId: opaqueId,
  requestId: opaqueId.optional()
}).strict()

export const ssisProjectParamSaveItemSchema = z.object({
  id: z.string().max(128).optional(),
  name: ssisIdentifier,
  previousName: z.string().max(ssisStudioLimits.maxNameChars).optional(),
  dataType: z.number().int().refine(code => validProjectParamTypeCodes.has(code), 'Unsupported SSIS project parameter dataType code.'),
  sensitive: z.boolean(),
  required: z.boolean(),
  value: z.string().max(ssisExpressionLimits.maxDesignValueChars).optional(),
  clearSecret: z.boolean(),
  description: z.string().max(ssisStudioLimits.maxDescriptionChars)
}).strict().refine(
  item => !(item.sensitive && item.value !== undefined && item.value.length > 0),
  'Sensitive parameter values must be updated via setSecret, never saveProjectParams.'
)

export const ssisSaveProjectParamsSchema = z.object({
  projectId: opaqueId,
  protectionLevel: z.enum(ssisProtectionLevels).optional(),
  parameters: z.array(ssisProjectParamSaveItemSchema).max(ssisStudioLimits.maxParamsPerProject),
  requestId: opaqueId.optional()
}).strict()

export const ssisGetPackageVariablesSchema = z.object({
  projectId: opaqueId.optional(),
  packageId: opaqueId,
  requestId: opaqueId.optional()
}).strict()

export const ssisVariableSaveItemSchema = z.object({
  dtsId: z.string().max(128).optional(),
  previous: z.object({
    scopeId: z.string().max(ssisStudioLimits.maxPathChars),
    namespace: z.string().max(ssisStudioLimits.maxNameChars),
    name: z.string().max(ssisStudioLimits.maxNameChars)
  }).strict().optional(),
  scopeId: z.string().min(1).max(ssisStudioLimits.maxPathChars),
  namespace: ssisIdentifier.refine(ns => ns.toLowerCase() !== 'system', 'System:: variables are read-only.'),
  name: ssisIdentifier,
  dataType: z.number().int().refine(code => validVariableTypeCodes.has(code), 'Unsupported SSIS variable VARENUM dataType code.'),
  value: z.string().max(ssisExpressionLimits.maxDesignValueChars).optional(),
  sensitive: z.boolean(),
  clearSecret: z.boolean(),
  readOnly: z.boolean(),
  raiseChangedEvent: z.boolean(),
  evaluateAsExpression: z.boolean(),
  expression: z.string().max(ssisExpressionLimits.maxExpressionChars)
}).strict().refine(
  item => !(item.sensitive && item.value !== undefined && item.value.length > 0),
  'Sensitive variable values must be updated via setSecret, never savePackageVariables.'
)

export const ssisSavePackageVariablesSchema = z.object({
  projectId: opaqueId.optional(),
  packageId: opaqueId,
  variables: z.array(ssisVariableSaveItemSchema).max(ssisExpressionLimits.maxVariablesPerPackage),
  baseSha256: ssisFileSha256Schema.optional(),
  requestId: opaqueId.optional()
}).strict()

export const ssisExpressionOverrideSchema = z.object({
  value: z.string().max(ssisExpressionLimits.maxOverrideValueChars).optional(),
  dataType: z.string().max(64).optional(),
  isNull: z.boolean().optional(),
  expression: z.string().min(1).max(ssisExpressionLimits.maxExpressionChars).optional(),
  sensitive: z.literal(true).optional()
}).strict().refine(
  item => !item.sensitive || (item.value === undefined && item.expression === undefined),
  'A sensitive variable is evaluated without a value.'
)

export const ssisEvaluateExpressionSchema = z.object({
  projectId: opaqueId.optional(),
  packageId: opaqueId.optional(),
  scopeId: z.string().max(ssisStudioLimits.maxPathChars).optional(),
  parentScopeIds: z.array(z.string().min(1).max(ssisStudioLimits.maxPathChars)).max(ssisExpressionLimits.maxParentScopes).optional(),
  expression: z.string().max(ssisExpressionLimits.maxExpressionChars),
  overrides: boundedRecord(z.record(z.string().min(1).max(ssisExpressionLimits.maxOverrideKeyChars), ssisExpressionOverrideSchema), ssisExpressionLimits.maxOverrides, 'Too many overrides.').optional(),
  removedVariables: z.array(z.string().min(1).max(ssisExpressionLimits.maxOverrideKeyChars)).max(ssisExpressionLimits.maxVariablesPerPackage).optional(),
  allowAssignment: z.boolean().optional(),
  requestId: opaqueId.optional()
}).strict()

// ============================================================================
// SSIS Expression Function & Type Cast Reference Catalog (for Picker UI)
// ============================================================================

export type SsisFunctionCategory = 'NULL' | 'String' | 'Date/Time' | 'Math'

export interface SsisFunctionCatalogEntry {
  readonly name: string
  readonly category: SsisFunctionCategory
  readonly signature: string
  readonly insertSnippet: string
  readonly description: string
}

export const ssisExpressionFunctionCatalog: readonly SsisFunctionCatalogEntry[] = [
  // NULL
  { name: 'ISNULL', category: 'NULL', signature: 'ISNULL(expression)', insertSnippet: 'ISNULL()', description: 'Returns DT_BOOL True when the expression evaluates to NULL.' },
  { name: 'REPLACENULL', category: 'NULL', signature: 'REPLACENULL(expression, replacement)', insertSnippet: 'REPLACENULL(, 0)', description: 'Returns replacement when expression is NULL, otherwise expression.' },
  // String
  { name: 'SUBSTRING', category: 'String', signature: 'SUBSTRING(str, position, length)', insertSnippet: 'SUBSTRING(, 1, 10)', description: 'Extracts a 1-based substring of the specified length.' },
  { name: 'REPLACE', category: 'String', signature: 'REPLACE(str, find, replacement)', insertSnippet: 'REPLACE(, "-", "")', description: 'Replaces all occurrences of find with replacement.' },
  { name: 'TRIM', category: 'String', signature: 'TRIM(str)', insertSnippet: 'TRIM()', description: 'Removes leading and trailing spaces from a string.' },
  { name: 'LTRIM', category: 'String', signature: 'LTRIM(str)', insertSnippet: 'LTRIM()', description: 'Removes leading spaces from a string.' },
  { name: 'RTRIM', category: 'String', signature: 'RTRIM(str)', insertSnippet: 'RTRIM()', description: 'Removes trailing spaces from a string.' },
  { name: 'UPPER', category: 'String', signature: 'UPPER(str)', insertSnippet: 'UPPER()', description: 'Converts a string to uppercase.' },
  { name: 'LOWER', category: 'String', signature: 'LOWER(str)', insertSnippet: 'LOWER()', description: 'Converts a string to lowercase.' },
  { name: 'LEFT', category: 'String', signature: 'LEFT(str, count)', insertSnippet: 'LEFT(, 10)', description: 'Returns the leftmost count characters of a string.' },
  { name: 'RIGHT', category: 'String', signature: 'RIGHT(str, count)', insertSnippet: 'RIGHT(, 4)', description: 'Returns the rightmost count characters of a string.' },
  { name: 'LEN', category: 'String', signature: 'LEN(str)', insertSnippet: 'LEN()', description: 'Returns the number of characters in a string (DT_I4).' },
  { name: 'FINDSTRING', category: 'String', signature: 'FINDSTRING(str, search, occurrence)', insertSnippet: 'FINDSTRING(, "_", 1)', description: 'Returns the 1-based index of the nth occurrence of search, or 0.' },
  { name: 'REPLICATE', category: 'String', signature: 'REPLICATE(str, count)', insertSnippet: 'REPLICATE("0", 4)', description: 'Repeats a string count times.' },
  { name: 'REVERSE', category: 'String', signature: 'REVERSE(str)', insertSnippet: 'REVERSE()', description: 'Reverses the characters of a string.' },
  { name: 'TOKEN', category: 'String', signature: 'TOKEN(str, delimiters, occurrence)', insertSnippet: 'TOKEN(, ",", 1)', description: 'Returns the nth delimited token from a string.' },
  { name: 'TOKENCOUNT', category: 'String', signature: 'TOKENCOUNT(str, delimiters)', insertSnippet: 'TOKENCOUNT(, ",")', description: 'Counts delimited tokens in a string.' },
  { name: 'HEX', category: 'String', signature: 'HEX(integer)', insertSnippet: 'HEX()', description: 'Converts an integer to an uppercase hexadecimal string.' },
  { name: 'CODEPOINT', category: 'String', signature: 'CODEPOINT(str)', insertSnippet: 'CODEPOINT()', description: 'Returns the Unicode code point (DT_UI2) of the first character.' },
  // Date/Time
  { name: 'GETDATE', category: 'Date/Time', signature: 'GETDATE()', insertSnippet: 'GETDATE()', description: 'Returns the current local system date and time (DT_DBTIMESTAMP).' },
  { name: 'GETUTCDATE', category: 'Date/Time', signature: 'GETUTCDATE()', insertSnippet: 'GETUTCDATE()', description: 'Returns the current UTC date and time (DT_DBTIMESTAMP).' },
  { name: 'DATEPART', category: 'Date/Time', signature: 'DATEPART(datepart, date)', insertSnippet: 'DATEPART("yyyy", )', description: 'Extracts an integer part ("yyyy", "mm", "dd", "hh", "mi", "ss").' },
  { name: 'DATEADD', category: 'Date/Time', signature: 'DATEADD(datepart, number, date)', insertSnippet: 'DATEADD("dd", -1, )', description: 'Adds an integer interval to a date and returns DT_DBTIMESTAMP.' },
  { name: 'DATEDIFF', category: 'Date/Time', signature: 'DATEDIFF(datepart, startdate, enddate)', insertSnippet: 'DATEDIFF("dd", , GETDATE())', description: 'Returns the number of datepart boundaries crossed between two dates.' },
  { name: 'YEAR', category: 'Date/Time', signature: 'YEAR(date)', insertSnippet: 'YEAR()', description: 'Returns the 4-digit year integer of a date.' },
  { name: 'MONTH', category: 'Date/Time', signature: 'MONTH(date)', insertSnippet: 'MONTH()', description: 'Returns the month integer (1-12) of a date.' },
  { name: 'DAY', category: 'Date/Time', signature: 'DAY(date)', insertSnippet: 'DAY()', description: 'Returns the day-of-month integer (1-31) of a date.' },
  // Math
  { name: 'ABS', category: 'Math', signature: 'ABS(numeric)', insertSnippet: 'ABS()', description: 'Returns the absolute value of a numeric expression.' },
  { name: 'ROUND', category: 'Math', signature: 'ROUND(numeric, length)', insertSnippet: 'ROUND(, 2)', description: 'Rounds a numeric expression to the specified precision.' },
  { name: 'CEILING', category: 'Math', signature: 'CEILING(numeric)', insertSnippet: 'CEILING()', description: 'Returns the smallest integer greater than or equal to the value.' },
  { name: 'FLOOR', category: 'Math', signature: 'FLOOR(numeric)', insertSnippet: 'FLOOR()', description: 'Returns the largest integer less than or equal to the value.' },
  { name: 'POWER', category: 'Math', signature: 'POWER(base, exponent)', insertSnippet: 'POWER(, 2)', description: 'Raises base to the specified power.' },
  { name: 'SQRT', category: 'Math', signature: 'SQRT(numeric)', insertSnippet: 'SQRT()', description: 'Returns the square root of a non-negative number.' },
  { name: 'SQUARE', category: 'Math', signature: 'SQUARE(numeric)', insertSnippet: 'SQUARE()', description: 'Returns the square of a numeric expression.' },
  { name: 'SIGN', category: 'Math', signature: 'SIGN(numeric)', insertSnippet: 'SIGN()', description: 'Returns -1, 0, or 1 for negative, zero, or positive numbers.' },
  { name: 'EXP', category: 'Math', signature: 'EXP(numeric)', insertSnippet: 'EXP()', description: 'Returns e raised to the specified power.' },
  { name: 'LN', category: 'Math', signature: 'LN(numeric)', insertSnippet: 'LN()', description: 'Returns the natural logarithm (base e) of a positive number.' },
  { name: 'LOG', category: 'Math', signature: 'LOG(numeric)', insertSnippet: 'LOG()', description: 'Returns the base-10 logarithm of a positive number.' }
] as const

export interface SsisTypeCastCatalogEntry {
  readonly snippet: string
  readonly label: string
  readonly category: 'String' | 'Integer' | 'Decimal' | 'Date/Time' | 'Boolean' | 'Binary/Other'
  readonly description: string
}

export const ssisTypeCastCatalog: readonly SsisTypeCastCatalogEntry[] = [
  { snippet: '(DT_WSTR, 50)', label: 'Unicode String', category: 'String', description: 'Unicode string with explicit max length (1..4000).' },
  { snippet: '(DT_STR, 50, 1252)', label: 'ANSI String', category: 'String', description: 'Single-byte string with length and Windows code page.' },
  { snippet: '(DT_I4)', label: 'Int32', category: 'Integer', description: '4-byte signed integer (-2,147,483,648 to 2,147,483,647).' },
  { snippet: '(DT_I8)', label: 'Int64', category: 'Integer', description: '8-byte signed integer.' },
  { snippet: '(DT_I2)', label: 'Int16', category: 'Integer', description: '2-byte signed integer.' },
  { snippet: '(DT_UI1)', label: 'Byte', category: 'Integer', description: '1-byte unsigned integer (0..255).' },
  { snippet: '(DT_NUMERIC, 18, 2)', label: 'Numeric(p,s)', category: 'Decimal', description: 'Exact numeric with precision (1..38) and scale (0..p).' },
  { snippet: '(DT_DECIMAL, 4)', label: 'Decimal(s)', category: 'Decimal', description: 'Exact decimal with scale (0..28).' },
  { snippet: '(DT_R8)', label: 'Double', category: 'Decimal', description: '8-byte IEEE 754 floating point.' },
  { snippet: '(DT_CY)', label: 'Currency', category: 'Decimal', description: 'Currency value with fixed 4-digit scale.' },
  { snippet: '(DT_BOOL)', label: 'Boolean', category: 'Boolean', description: 'Boolean True/False.' },
  { snippet: '(DT_DBTIMESTAMP)', label: 'Timestamp', category: 'Date/Time', description: 'Database timestamp (yyyy-MM-dd HH:mm:ss.fff).' },
  { snippet: '(DT_DBDATE)', label: 'Date', category: 'Date/Time', description: 'Calendar date only (yyyy-MM-dd).' },
  { snippet: '(DT_DBTIMESTAMP2, 7)', label: 'Timestamp2', category: 'Date/Time', description: 'High-precision timestamp with fractional seconds scale (0..7).' },
  { snippet: '(DT_GUID)', label: 'GUID', category: 'Binary/Other', description: 'Globally unique identifier.' },
  { snippet: '(DT_BYTES, 16)', label: 'Bytes', category: 'Binary/Other', description: 'Fixed-max-length byte array.' },
  { snippet: 'NULL(DT_WSTR, 50)', label: 'Typed NULL', category: 'String', description: 'Typed NULL literal for DT_WSTR(50).' },
  { snippet: 'NULL(DT_I4)', label: 'Typed NULL (Int32)', category: 'Integer', description: 'Typed NULL literal for DT_I4.' }
] as const

// ============================================================================
// Lightweight Pure-TS Syntax Highlighter Segments (for zero-latency typing)
// ============================================================================

export type SsisHighlightClass = 'var' | 'col' | 'type' | 'fn' | 'str' | 'num' | 'kw' | 'op' | 'plain'

export interface SsisHighlightSegment {
  readonly kind: SsisHighlightClass
  readonly text: string
  readonly start: number
  readonly length: number
}

const knownFunctionNames = new Set(ssisExpressionFunctionCatalog.map(f => f.name.toUpperCase()))

/**
 * Pure-TS tokenizer mirroring Varia.Ssis.Core's SsisExpressionLexer for instant React span rendering
 * (zero dangerouslySetInnerHTML / innerHTML).
 */
export function tokenizeSsisExpressionForHighlight(input: string): readonly SsisHighlightSegment[] {
  const segments: SsisHighlightSegment[] = []
  let i = 0
  const n = input.length

  const push = (kind: SsisHighlightClass, start: number, end: number) => {
    if (end > start) segments.push({ kind, text: input.slice(start, end), start, length: end - start })
  }

  while (i < n) {
    const ch = input[i]

    if (/\s/.test(ch)) {
      const s = i
      while (i < n && /\s/.test(input[i])) i++
      push('plain', s, i)
      continue
    }

    if (ch === '"') {
      const s = i++
      while (i < n) {
        if (input[i] === '\\' && i + 1 < n) { i += 2; continue }
        if (input[i] === '"') { i++; break }
        i++
      }
      push('str', s, i)
      continue
    }

    if (ch === '@') {
      const s = i++
      if (i < n && input[i] === '[') {
        i++
        while (i < n && input[i] !== ']') i++
        if (i < n && input[i] === ']') i++
      } else {
        while (i < n && /[A-Za-z0-9_$]/.test(input[i])) i++
      }
      push('var', s, i)
      continue
    }

    if (ch === '[') {
      const s = i++
      while (i < n && input[i] !== ']') i++
      if (i < n && input[i] === ']') i++
      push('col', s, i)
      continue
    }

    if (/[0-9]/.test(ch) || (ch === '.' && i + 1 < n && /[0-9]/.test(input[i + 1]))) {
      const s = i
      if (ch === '0' && i + 1 < n && (input[i + 1] === 'x' || input[i + 1] === 'X')) {
        i += 2
        while (i < n && /[0-9a-fA-FuUlL]/.test(input[i])) i++
      } else {
        while (i < n && /[0-9.eE+\-fFdDmMuUlL]/.test(input[i])) {
          if ((input[i] === '+' || input[i] === '-') && i > s && input[i - 1] !== 'e' && input[i - 1] !== 'E') break
          i++
        }
      }
      push('num', s, i)
      continue
    }

    if (/[A-Za-z_]/.test(ch)) {
      const s = i++
      while (i < n && /[A-Za-z0-9_]/.test(input[i])) i++
      const word = input.slice(s, i)
      const upper = word.toUpperCase()
      if (upper === 'TRUE' || upper === 'FALSE' || upper === 'NULL') {
        push('kw', s, i)
      } else if (upper.startsWith('DT_')) {
        push('type', s, i)
      } else if (knownFunctionNames.has(upper) || (i < n && input[i] === '(')) {
        push('fn', s, i)
      } else {
        push('plain', s, i)
      }
      continue
    }

    if ('+-*/%!~&|^<>?:='.includes(ch)) {
      const s = i++
      if (i < n && (input.slice(s, s + 2) === '||' || input.slice(s, s + 2) === '&&' || input.slice(s, s + 2) === '==' || input.slice(s, s + 2) === '!=' || input.slice(s, s + 2) === '<=' || input.slice(s, s + 2) === '>=' || input.slice(s, s + 2) === '<>')) {
        i++
      }
      push('op', s, i)
      continue
    }

    push('plain', i, i + 1)
    i++
  }

  return segments
}
