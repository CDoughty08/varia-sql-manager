import {
  defaultSqlFormatStyleOptions,
  FORMAT_RULES,
  isDialectSplit,
  resolveDialectValue,
  type DialectSplit,
  type DialectValue,
  type EnabledStyleClasses,
  type FormatRuleMetadata,
  type FormatSectionId,
  type FormatSqlResult,
  type SqlFormatDialect,
  type SqlFormatProfile,
  type SqlFormatRuleKey,
  type SqlFormatStyleOptions,
  type StyleClass
} from './schema'
import { deepEqual, resolveProfile } from './profiles'
import { diffLines } from './line-diff'

export type RuleControlKind = 'enum' | 'boolean' | 'integer' | 'commaContexts' | 'identCaseTargets' | 'kwCaseOverrides'

export interface RuleChoice {
  readonly value: string
  readonly label: string
}

export interface FormatRuleUiMeta {
  readonly key: SqlFormatRuleKey
  readonly label: string
  readonly description: string
  readonly control: RuleControlKind
  readonly choices?: readonly RuleChoice[]
  readonly min?: number
  readonly max?: number
  readonly unit?: string
  readonly beforeSnippet: string
  readonly afterSnippet: string
  readonly previewPatterns: readonly RegExp[]
}

export const FORMAT_SECTION_META: Readonly<Record<FormatSectionId, { readonly label: string; readonly description: string }>> = {
  layout: { label: 'Line Width, Indent & Blank Lines', description: 'Line wrapping column, indentation characters, and vertical spacing.' },
  casing: { label: 'Casing', description: 'Dedicated casing transformations for keywords, types, functions, literals, and variables.' },
  alignment: { label: 'Alignment & River', description: 'Clause alignment river, padding caps, outlier policy, and columnar alignment.' },
  selectJoin: { label: 'SELECT, FROM & JOINs', description: 'Projection list layout, comma placement, alias keywords, and join formatting.' },
  wherePredicates: { label: 'WHERE, HAVING & QUALIFY', description: 'Predicate anchors, boolean operator breaks, and operator spacing.' },
  identifiers: { label: 'Identifiers, Qualification & Operators', description: 'Column qualification, automatic aliases, identifier casing, and comparison operators.' },
  statements: { label: 'Statements, CTEs, CASE, Windows & Terminators', description: 'IN lists, window functions, GROUP/ORDER BY, CASE, CTEs, DML, DDL, and semicolons.' },
  tsql: { label: 'T-SQL Specific', description: 'SQL Server brackets, alias styles, TOP, ;WITH, hints, synonyms, BEGIN/END, and GO.' },
  bigqueryComments: { label: 'BigQuery Specific & Comments', description: 'GoogleSQL backticks, pipes, trailing commas, hash comments, STRUCT/OPTIONS, and shared comment rules.' }
}

const canonicalChoices: readonly RuleChoice[] = [
  { value: 'preserve', label: 'Preserve' },
  { value: 'inline', label: 'Inline' },
  { value: 'inlineIfFits', label: 'Inline if fits' },
  { value: 'breakOverN', label: 'Break over N' },
  { value: 'respectFirstBreak', label: 'Respect first break' },
  { value: 'alwaysBreak', label: 'Always break' }
]

const fillableChoices: readonly RuleChoice[] = [
  ...canonicalChoices,
  { value: 'fill', label: 'Fill to width' }
]

const anchorChoices: readonly RuleChoice[] = [
  { value: 'preserve', label: 'Preserve' },
  { value: 'removeExisting', label: 'Remove existing' },
  { value: '1=1', label: '1 = 1' },
  { value: 'TRUE', label: 'TRUE (BigQuery)' }
]

const opSpacingChoices: readonly RuleChoice[] = [
  { value: 'preserve', label: 'Preserve' },
  { value: 'spaced', label: 'Spaced' },
  { value: 'compact', label: 'Compact' }
]

const opSpacingOverrideChoices: readonly RuleChoice[] = [
  { value: 'inherit', label: 'Inherit' },
  ...opSpacingChoices
]

const case4Choices: readonly RuleChoice[] = [
  { value: 'preserve', label: 'Preserve' },
  { value: 'upper', label: 'UPPER' },
  { value: 'lower', label: 'lower' },
  { value: 'capitalize', label: 'Capitalize' }
]

const case3Choices: readonly RuleChoice[] = [
  { value: 'preserve', label: 'Preserve' },
  { value: 'upper', label: 'UPPER' },
  { value: 'lower', label: 'lower' }
]

interface PartialUiSpec {
  readonly label: string
  readonly description: string
  readonly control: RuleControlKind
  readonly choices?: readonly RuleChoice[]
  readonly min?: number
  readonly max?: number
  readonly unit?: string
  readonly before: string
  readonly after: string
  readonly patterns?: readonly RegExp[]
}

const RULE_UI_SPECS: Readonly<Record<SqlFormatRuleKey, PartialUiSpec>> = {
  // Section 2
  maxLineWidthMode: {
    label: 'Max line width mode', description: 'Choose a fixed wrap width, follow the editor ruler, or disable width wrapping.',
    control: 'enum', choices: [{ value: 'fixed', label: 'Fixed column' }, { value: 'editorRuler', label: 'Editor ruler' }, { value: 'off', label: 'Off' }],
    before: 'SELECT a, b, c, d, e FROM dbo.Orders', after: 'SELECT\n    a, b, c,\n    d, e\nFROM dbo.Orders', patterns: [/./]
  },
  maxLineWidth: {
    label: 'Max line width', description: 'Target maximum line length in columns (also drawn as a live ruler in the preview).',
    control: 'integer', min: 40, max: 240, unit: 'cols',
    before: 'SELECT OrderId, CustomerId, OrderDate, TotalAmount FROM dbo.Orders', after: 'SELECT\n    OrderId, CustomerId,\n    OrderDate, TotalAmount\nFROM dbo.Orders', patterns: [/.{40,}/]
  },
  indentStyle: {
    label: 'Indent style', description: 'Indent with spaces, tabs (vertical alignment always uses spaces), editor setting, or preserve source.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'spaces', label: 'Spaces' }, { value: 'tabs', label: 'Tabs' }, { value: 'useEditor', label: 'Use editor' }],
    before: 'SELECT\n  o.OrderId\nFROM dbo.Orders AS o', after: 'SELECT\n    o.OrderId\nFROM dbo.Orders AS o', patterns: [/^\s+\S/]
  },
  indentSize: {
    label: 'Indent size', description: 'Number of spaces per structural indentation level.',
    control: 'integer', min: 1, max: 8, unit: 'spaces',
    before: 'SELECT\n  o.OrderId\nFROM dbo.Orders AS o', after: 'SELECT\n    o.OrderId\nFROM dbo.Orders AS o', patterns: [/^\s+\S/]
  },
  tabWidth: {
    label: 'Tab width', description: 'Visual column width of a tab character when computing line lengths.',
    control: 'integer', min: 1, max: 8, unit: 'cols',
    before: '\tSELECT o.OrderId', after: '    SELECT o.OrderId', patterns: [/^\s+\S/]
  },
  continuationIndentMode: {
    label: 'Continuation indent mode', description: 'Use the standard indent size or a custom size for wrapped continuations.',
    control: 'enum', choices: [{ value: 'sameAsIndent', label: 'Same as indent' }, { value: 'custom', label: 'Custom' }],
    before: 'WHERE a = 1\n  AND b = 2', after: 'WHERE a = 1\n    AND b = 2', patterns: [/^\s+(AND|OR)\b/i]
  },
  continuationIndentSize: {
    label: 'Continuation indent size', description: 'Custom indentation width for wrapped expression continuations.',
    control: 'integer', min: 0, max: 8, unit: 'spaces',
    before: 'WHERE a = 1\n    AND b = 2', after: 'WHERE a = 1\n      AND b = 2', patterns: [/^\s+(AND|OR)\b/i]
  },
  indentBlocks: {
    label: 'Indent blocks', description: 'Indent CTE bodies, BEGIN...END, and TRY...CATCH blocks.',
    control: 'boolean',
    before: 'WITH Active AS (\nSELECT 1\n)', after: 'WITH Active AS (\n    SELECT 1\n)', patterns: [/\b(WITH|BEGIN|END|TRY|CATCH)\b/i]
  },
  indentCase: {
    label: 'Indent CASE branches', description: 'Indent WHEN and ELSE branches inside multi-line CASE expressions.',
    control: 'boolean',
    before: 'CASE\nWHEN x > 0 THEN 1\nEND', after: 'CASE\n    WHEN x > 0 THEN 1\nEND', patterns: [/\b(CASE|WHEN|ELSE|END)\b/i]
  },
  indentDdlCols: {
    label: 'Indent DDL columns', description: 'Indent column and constraint definitions inside CREATE TABLE statements.',
    control: 'boolean',
    before: 'CREATE TABLE dbo.T (\nId INT\n);', after: 'CREATE TABLE dbo.T (\n    Id INT\n);', patterns: [/\bCREATE\s+TABLE\b/i]
  },
  indentProcParams: {
    label: 'Indent procedure parameters', description: 'Indent parameter lists in CREATE PROCEDURE / FUNCTION headers.',
    control: 'boolean',
    before: 'CREATE PROCEDURE dbo.P\n@Id INT\nAS', after: 'CREATE PROCEDURE dbo.P\n    @Id INT\nAS', patterns: [/\bPROCEDURE\b/i]
  },
  shortStatementInline: {
    label: 'Short statement inline', description: 'Keep short single-clause statements on one line when under the character threshold.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'never', label: 'Never' }, { value: 'inlineIfFits', label: 'Inline if fits' }],
    before: 'SELECT\n    1;', after: 'SELECT 1;', patterns: [/\bSELECT\b/i]
  },
  shortStatementMaxChars: {
    label: 'Short statement max chars', description: 'Maximum length for keeping a short statement on a single line.',
    control: 'integer', min: 20, max: 240, unit: 'chars',
    before: 'SELECT\n    OrderId\nFROM dbo.Orders;', after: 'SELECT OrderId FROM dbo.Orders;', patterns: [/\bSELECT\b/i]
  },
  blankBetweenStatements: {
    label: 'Blank lines between statements', description: 'Number of blank lines inserted between top-level SQL statements.',
    control: 'integer', min: 0, max: 3, unit: 'lines',
    before: 'SELECT 1;\nSELECT 2;', after: 'SELECT 1;\n\nSELECT 2;', patterns: [/;/]
  },
  maxBlankLines: {
    label: 'Max consecutive blank lines', description: 'Cap on consecutive preserved blank lines anywhere in the script.',
    control: 'integer', min: 0, max: 5, unit: 'lines',
    before: 'SELECT 1;\n\n\n\nSELECT 2;', after: 'SELECT 1;\n\nSELECT 2;', patterns: [/^\s*$/]
  },
  blankBetweenCtes: {
    label: 'Blank lines between CTEs', description: 'Number of blank lines between consecutive CTE definitions in a WITH clause.',
    control: 'integer', min: 0, max: 2, unit: 'lines',
    before: 'WITH a AS (SELECT 1),\nb AS (SELECT 2)', after: 'WITH a AS (SELECT 1),\n\nb AS (SELECT 2)', patterns: [/\bWITH\b/i]
  },
  blankBeforeGo: {
    label: 'Blank lines before GO', description: 'Blank lines inserted before a T-SQL GO batch separator.',
    control: 'integer', min: 0, max: 2, unit: 'lines',
    before: 'SELECT 1;\nGO', after: 'SELECT 1;\n\nGO', patterns: [/^\s*GO\b/i]
  },
  blankAfterGo: {
    label: 'Blank lines after GO', description: 'Blank lines inserted after a T-SQL GO batch separator.',
    control: 'integer', min: 0, max: 2, unit: 'lines',
    before: 'GO\nSELECT 2;', after: 'GO\n\nSELECT 2;', patterns: [/^\s*GO\b/i]
  },
  preserveSelectBlankLines: {
    label: 'Preserve blank lines in SELECT', description: 'Keep intentional blank-line groupings inside SELECT projection lists.',
    control: 'boolean',
    before: 'SELECT\n    Id,\n\n    Total\nFROM dbo.Orders', after: 'SELECT\n    Id,\n\n    Total\nFROM dbo.Orders', patterns: [/\bSELECT\b/i]
  },

  // Section 3: Casing
  kwCase: {
    label: 'Keyword case', description: 'Casing for SQL keywords (SELECT, FROM, JOIN, WHERE, CASE, etc.).',
    control: 'enum', choices: case4Choices,
    before: 'select o.Id from dbo.Orders as o where o.Status = 1', after: 'SELECT o.Id FROM dbo.Orders AS o WHERE o.Status = 1', patterns: [/\b(SELECT|FROM|WHERE|JOIN|GROUP|ORDER|WITH)\b/i]
  },
  insertedKwCase: {
    label: 'Inserted keyword case', description: 'Casing used for keywords inserted by normalization/rewrite rules when Keyword case is Preserve.',
    control: 'enum', choices: [{ value: 'matchPrevailing', label: 'Match prevailing' }, { value: 'upper', label: 'UPPER' }, { value: 'lower', label: 'lower' }, { value: 'capitalize', label: 'Capitalize' }],
    before: 'select a from t join u on t.id = u.id', after: 'select a from t inner join u on t.id = u.id', patterns: [/\b(INNER|AS|OUTER)\b/i]
  },
  kwCaseOverrides: {
    label: 'Per-keyword casing overrides', description: 'Optional map of specific SQL keywords to custom casing (e.g., as=lower).',
    control: 'kwCaseOverrides',
    before: 'SELECT o.Id AS OrderId', after: 'SELECT o.Id as OrderId', patterns: [/\b(SELECT|AS)\b/i]
  },
  typeCase: {
    label: 'Data type case', description: 'Casing for built-in SQL data types (never modifies [bracketed] types).',
    control: 'enum', choices: case3Choices,
    before: 'CAST(o.Total AS DECIMAL(18, 2))', after: 'CAST(o.Total AS decimal(18, 2))', patterns: [/\b(INT|INT64|DECIMAL|VARCHAR|STRING|DATE|TIMESTAMP|NUMERIC)\b/i]
  },
  fnCase: {
    label: 'Function case', description: 'Casing for built-in and scalar SQL function calls (AST-role aware: LEFT() vs LEFT JOIN).',
    control: 'enum', choices: case4Choices,
    before: 'select sum(o.Total), left(o.Code, 3)', after: 'SELECT SUM(o.Total), LEFT(o.Code, 3)', patterns: [/\b[A-Za-z_][A-Za-z0-9_]*\s*\(/]
  },
  fnLikeKwCase: {
    label: 'Function-like keyword case', description: 'Casing for CAST, CONVERT, TRY_CAST, EXTRACT, and COALESCE.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'followKw', label: 'Follow keywords' }, { value: 'followFn', label: 'Follow functions' }, { value: 'upper', label: 'UPPER' }, { value: 'lower', label: 'lower' }],
    before: 'coalesce(o.Total, 0)', after: 'COALESCE(o.Total, 0)', patterns: [/\b(CAST|CONVERT|TRY_CAST|EXTRACT|COALESCE)\b/i]
  },
  literalCase: {
    label: 'Literal keyword case', description: 'Casing for standalone NULL, TRUE, and FALSE literals (IS/NOT NULL follow Keyword case).',
    control: 'enum', choices: case3Choices,
    before: 'COALESCE(o.Note, null)', after: 'COALESCE(o.Note, NULL)', patterns: [/\b(NULL|TRUE|FALSE)\b/i]
  },
  asCase: {
    label: 'AS keyword case', description: 'Dedicated casing override for the AS alias keyword.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'followKw', label: 'Follow keywords' }, { value: 'upper', label: 'UPPER' }, { value: 'lower', label: 'lower' }],
    before: 'SELECT o.Id as OrderId', after: 'SELECT o.Id AS OrderId', patterns: [/\bAS\b/i]
  },
  sysFnCase: {
    label: '@@ system function case', description: 'Casing for T-SQL @@ system functions such as @@ROWCOUNT and @@TRANCOUNT (never Title-cased).',
    control: 'enum', choices: case3Choices,
    before: 'SELECT @@rowcount;', after: 'SELECT @@ROWCOUNT;', patterns: [/@@[A-Za-z_]+/]
  },
  varCase: {
    label: 'Variable case', description: 'Casing for local @variables (matchDeclaration preserves DECLARE spelling).',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'matchDeclaration', label: 'Match DECLARE' }, { value: 'lower', label: 'lower' }, { value: 'upper', label: 'UPPER' }],
    before: 'DECLARE @MinTotal INT = 100;\nSELECT @mintotal;', after: 'DECLARE @MinTotal INT = 100;\nSELECT @MinTotal;', patterns: [/@[A-Za-z_]+/]
  },
  hexLiteralCase: {
    label: 'Hex literal case', description: 'Casing for hexadecimal digits in 0x... literals.',
    control: 'enum', choices: case3Choices,
    before: 'SELECT 0xab12cd;', after: 'SELECT 0xAB12CD;', patterns: [/0x[0-9a-fA-F]+/]
  },
  exponentCase: {
    label: 'Scientific exponent case', description: 'Casing for the E/e exponent marker in numeric literals like 1.5e3.',
    control: 'enum', choices: case3Choices,
    before: 'SELECT 1.5E3;', after: 'SELECT 1.5e3;', patterns: [/\d[eE][+-]?\d/]
  },

  // Section 4: Alignment & River
  clauseAlign: {
    label: 'Clause alignment', description: 'Left-align clauses, right-align into a classic SQL river, or preserve source.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'left', label: 'Left' }, { value: 'river', label: 'River' }, { value: 'riverIndent', label: 'River (indented)' }],
    before: 'SELECT o.OrderId\nFROM dbo.Orders AS o\nWHERE o.Status = 1', after: 'SELECT o.OrderId\n  FROM dbo.Orders AS o\n WHERE o.Status = 1', patterns: [/^\s*(SELECT|FROM|JOIN|LEFT|INNER|WHERE|AND|GROUP|HAVING|ORDER|QUALIFY|LIMIT)\b/i]
  },
  riverAnchor: {
    label: 'River gutter anchor', description: 'Compute the river gutter from the first clause keyword or the longest clause phrase.',
    control: 'enum', choices: [{ value: 'firstKeyword', label: 'First keyword' }, { value: 'longestPhrase', label: 'Longest phrase' }],
    before: 'SELECT o.Id\n  FROM dbo.Orders\nGROUP BY o.Id', after: '  SELECT o.Id\n    FROM dbo.Orders\nGROUP BY o.Id', patterns: [/^\s*(SELECT|FROM|GROUP BY|ORDER BY|WHERE)\b/i]
  },
  riverIncludeJoins: {
    label: 'Include JOINs in river', description: 'Align JOIN keywords along the clause river gutter.',
    control: 'boolean',
    before: 'SELECT o.Id\n  FROM dbo.Orders AS o\nINNER JOIN dbo.Customers AS c', after: '    SELECT o.Id\n      FROM dbo.Orders AS o\nINNER JOIN dbo.Customers AS c', patterns: [/\bJOIN\b/i]
  },
  maxAlignmentPadding: {
    label: 'Max alignment padding', description: 'Maximum added padding spaces (targetCol - exprLen) before an outlier opts out.',
    control: 'integer', min: 8, max: 60, unit: 'spaces',
    before: 'a                        AS ShortAlias,\nvery_long_expression_col AS LongAlias', after: 'a AS ShortAlias,\nvery_long_expression_col AS LongAlias', patterns: [/\b(AS|ON|THEN)\b|=/i]
  },
  alignOutlierPolicy: {
    label: 'Alignment outlier policy', description: 'Exclude long outliers while aligning siblings, or unalign the entire group.',
    control: 'enum', choices: [{ value: 'outlierOptsOut', label: 'Outlier opts out' }, { value: 'unalignGroup', label: 'Unalign whole group' }],
    before: 'a    AS X,\nbb   AS Y,\nvery_long_expr AS Z', after: 'a AS X,\nbb AS Y,\nvery_long_expr AS Z', patterns: [/\bAS\b|=/i]
  },
  alignAs: {
    label: 'Align AS aliases', description: 'Vertically align AS column aliases within contiguous SELECT groups.',
    control: 'boolean',
    before: 'o.Id AS OrderId,\no.CustomerName AS Customer', after: 'o.Id           AS OrderId,\no.CustomerName AS Customer', patterns: [/\bAS\b/i]
  },
  alignEquals: {
    label: 'Align = assignments', description: 'Vertically align = in DECLARE, SET, UPDATE SET, and BigQuery OPTIONS.',
    control: 'boolean',
    before: 'SET @a = 1,\n    @longName = 2', after: 'SET @a        = 1,\n    @longName = 2', patterns: [/=/]
  },
  alignOnEquals: {
    label: 'Align ON = predicates', description: 'Vertically align = in JOIN ON predicates (requires Newline before ON or River).',
    control: 'boolean',
    before: 'ON o.CustomerId = c.Id\nAND o.TenantId = c.TenantId', after: 'ON  o.CustomerId = c.Id\nAND o.TenantId   = c.TenantId', patterns: [/\bON\b/i]
  },
  alignDdl: {
    label: 'Align DDL column types', description: 'Vertically align column data types in CREATE TABLE definitions.',
    control: 'boolean',
    before: 'Id INT NOT NULL,\nCustomerName NVARCHAR(100) NULL', after: 'Id           INT           NOT NULL,\nCustomerName NVARCHAR(100) NULL', patterns: [/\bCREATE\s+TABLE\b/i]
  },
  alignCaseThen: {
    label: 'Align CASE THEN', description: 'Vertically align THEN clauses across WHEN branches in a CASE expression.',
    control: 'boolean',
    before: 'WHEN x = 1 THEN \'A\'\nWHEN x = 100 THEN \'B\'', after: 'WHEN x = 1   THEN \'A\'\nWHEN x = 100 THEN \'B\'', patterns: [/\bTHEN\b/i]
  },
  alignTrailComments: {
    label: 'Align trailing comments', description: 'Vertically align end-of-line comments across consecutive lines.',
    control: 'boolean',
    before: 'o.Id, -- key\no.TotalAmount -- usd', after: 'o.Id,          -- key\no.TotalAmount  -- usd', patterns: [/--|#/]
  },

  // Section 5: SELECT, FROM & JOINs
  colLayout: {
    label: 'SELECT column layout', description: 'How projection items in top-level SELECT lists are broken across lines.',
    control: 'enum', choices: canonicalChoices,
    before: 'SELECT o.OrderId, c.Name, o.TotalAmount FROM dbo.Orders AS o', after: 'SELECT\n    o.OrderId,\n    c.Name,\n    o.TotalAmount\nFROM dbo.Orders AS o', patterns: [/\bSELECT\b|,/i]
  },
  colBreakOverN: {
    label: 'SELECT break over N columns', description: 'Break SELECT columns onto separate lines when count exceeds N.',
    control: 'integer', min: 1, max: 20, unit: 'cols',
    before: 'SELECT a, b, c, d', after: 'SELECT\n    a,\n    b,\n    c,\n    d', patterns: [/\bSELECT\b/i]
  },
  cteColLayout: {
    label: 'CTE / subquery SELECT layout', description: 'Independent column layout for CTEs and subqueries (non-leaking scope).',
    control: 'enum', choices: canonicalChoices,
    before: 'WITH cte AS (SELECT a, b FROM t)', after: 'WITH cte AS (\n    SELECT\n        a,\n        b\n    FROM t\n)', patterns: [/\bWITH\b/i]
  },
  commaPos: {
    label: 'Comma position', description: 'Place list commas at the end of lines (trailing) or the start of lines (leading).',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'trailing', label: 'Trailing' }, { value: 'leading', label: 'Leading' }],
    before: 'SELECT\n    o.OrderId,\n    c.CustomerName', after: 'SELECT\n    o.OrderId\n    , c.CustomerName', patterns: [/,/]
  },
  commaPosContexts: {
    label: 'Per-context comma overrides', description: 'Override comma placement for specific lists (SELECT, IN, DDL, fn args, VALUES, SET, proc params, STRUCT, OPTIONS, EXCEPT).',
    control: 'commaContexts',
    before: 'IN (\'A\', \'B\')', after: 'IN (\n    \'A\'\n    , \'B\'\n)', patterns: [/,/]
  },
  nlAfterSelect: {
    label: 'Newline after SELECT', description: 'Break onto a new indented line immediately after SELECT (disabled under River).',
    control: 'boolean',
    before: 'SELECT o.OrderId,\n    c.Name', after: 'SELECT\n    o.OrderId,\n    c.Name', patterns: [/\bSELECT\b/i]
  },
  selectFirstColAlign: {
    label: 'First column alignment', description: 'Align subsequent columns to standard indent or under the first column after SELECT.',
    control: 'enum', choices: [{ value: 'indent', label: 'Standard indent' }, { value: 'afterKeyword', label: 'After SELECT' }],
    before: 'SELECT o.OrderId,\n    c.Name', after: 'SELECT o.OrderId,\n       c.Name', patterns: [/\bSELECT\b/i]
  },
  colAliasAs: {
    label: 'Column alias AS', description: 'Require or omit AS on column aliases (disabled on T-SQL when Alias style is Equals Left).',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'always', label: 'Always AS' }, { value: 'omit', label: 'Omit AS' }],
    before: 'SELECT SUM(o.Total) Revenue', after: 'SELECT SUM(o.Total) AS Revenue', patterns: [/\bAS\b/i]
  },
  tableAliasAs: {
    label: 'Table alias AS', description: 'Require or omit AS on FROM / JOIN table aliases.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'always', label: 'Always AS' }, { value: 'omit', label: 'Omit AS' }],
    before: 'FROM dbo.Orders o', after: 'FROM dbo.Orders AS o', patterns: [/\b(FROM|JOIN)\b/i]
  },
  joinInner: {
    label: 'INNER JOIN keyword', description: 'Normalize bare JOIN to explicit INNER JOIN or omit INNER.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'explicit', label: 'Explicit INNER JOIN' }, { value: 'implicit', label: 'Bare JOIN' }],
    before: 'JOIN dbo.Customers AS c ON c.Id = o.CustomerId', after: 'INNER JOIN dbo.Customers AS c ON c.Id = o.CustomerId', patterns: [/\bJOIN\b/i]
  },
  joinOuter: {
    label: 'OUTER JOIN keyword', description: 'Normalize LEFT/RIGHT/FULL OUTER JOIN to include or omit OUTER.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'explicit', label: 'Explicit OUTER' }, { value: 'omit', label: 'Omit OUTER' }],
    before: 'LEFT OUTER JOIN dbo.Customers AS c', after: 'LEFT JOIN dbo.Customers AS c', patterns: [/\b(LEFT|RIGHT|FULL)\b.*\bJOIN\b/i]
  },
  indentJoin: {
    label: 'Indent JOIN clauses', description: 'Indent JOIN lines beneath FROM (disabled under River).',
    control: 'boolean',
    before: 'FROM dbo.Orders AS o\nINNER JOIN dbo.Customers AS c', after: 'FROM dbo.Orders AS o\n    INNER JOIN dbo.Customers AS c', patterns: [/\bJOIN\b/i]
  },
  nlBeforeOn: {
    label: 'Newline before ON', description: 'Place the JOIN ON predicate on a new indented line.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'on', label: 'Newline before ON' }, { value: 'off', label: 'Same line' }],
    before: 'INNER JOIN dbo.Customers AS c ON c.Id = o.CustomerId', after: 'INNER JOIN dbo.Customers AS c\n    ON c.Id = o.CustomerId', patterns: [/\bON\b/i]
  },
  shortOnInline: {
    label: 'Keep short ON inline', description: 'Keep simple single-predicate ON clauses on one line when they fit.',
    control: 'boolean',
    before: 'ON\n    c.Id = o.CustomerId', after: 'ON c.Id = o.CustomerId', patterns: [/\bON\b/i]
  },
  onPredicateLayout: {
    label: 'ON predicate layout', description: 'Line-breaking policy for multi-condition JOIN ON predicates.',
    control: 'enum', choices: canonicalChoices,
    before: 'ON c.Id = o.CustomerId AND c.TenantId = o.TenantId', after: 'ON c.Id = o.CustomerId\n    AND c.TenantId = o.TenantId', patterns: [/\bON\b/i]
  },
  applyLayout: {
    label: 'CROSS/OUTER APPLY layout', description: 'Placement of T-SQL CROSS APPLY and OUTER APPLY clauses.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'sameAsJoin', label: 'Same as JOIN' }, { value: 'alwaysBreak', label: 'Always break' }],
    before: 'CROSS APPLY (SELECT TOP (1) * FROM dbo.Notes) AS n', after: 'CROSS APPLY (\n    SELECT TOP (1) * FROM dbo.Notes\n) AS n', patterns: [/\bAPPLY\b/i]
  },
  setOpBlankLines: {
    label: 'Blank lines around UNION', description: 'Blank lines placed above and below UNION, EXCEPT, and INTERSECT.',
    control: 'integer', min: 0, max: 2, unit: 'lines',
    before: 'SELECT 1\nUNION ALL\nSELECT 2', after: 'SELECT 1\n\nUNION ALL\n\nSELECT 2', patterns: [/\b(UNION|INTERSECT|EXCEPT)\b/i]
  },
  distinctTopPlacement: {
    label: 'DISTINCT / TOP placement', description: 'Keep DISTINCT and TOP on the SELECT line or break after them.',
    control: 'enum', choices: [{ value: 'sameLine', label: 'Same line as SELECT' }, { value: 'breakAfter', label: 'Break after' }],
    before: 'SELECT TOP (50) o.OrderId', after: 'SELECT TOP (50)\n    o.OrderId', patterns: [/\b(DISTINCT|TOP)\b/i]
  },
  subqueryParenStyle: {
    label: 'Subquery parenthesis style', description: 'Place opening parenthesis of subqueries/EXISTS on the same line or a new line.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'sameLine', label: 'Same line' }, { value: 'newLine', label: 'New line' }],
    before: 'WHERE EXISTS (\n    SELECT 1 FROM dbo.Payments\n)', after: 'WHERE EXISTS\n(\n    SELECT 1 FROM dbo.Payments\n)', patterns: [/\bEXISTS\b|\(/i]
  },

  // Section 6: WHERE, HAVING & QUALIFY
  whereAnchor: {
    label: 'WHERE anchor', description: 'Insert or remove a leading WHERE 1 = 1 (or TRUE on BigQuery) predicate anchor.',
    control: 'enum', choices: anchorChoices,
    before: 'WHERE o.Status = \'Open\'\n    AND o.TotalAmount >= 100', after: 'WHERE 1 = 1\n    AND o.Status = \'Open\'\n    AND o.TotalAmount >= 100', patterns: [/\bWHERE\b/i]
  },
  anchorSpacing: {
    label: 'Anchor spacing', description: 'Format numeric anchor as 1 = 1 (spaced) or 1=1 (compact).',
    control: 'enum', choices: [{ value: 'spaced', label: '1 = 1' }, { value: 'compact', label: '1=1' }],
    before: 'WHERE 1=1', after: 'WHERE 1 = 1', patterns: [/\bWHERE\b/i]
  },
  whereAnchorOrPolicy: {
    label: 'Anchor top-level OR policy', description: 'Safely parenthesize top-level OR predicates when inserting a WHERE anchor, or skip the clause.',
    control: 'enum', choices: [{ value: 'parenthesize', label: 'Parenthesize (a OR b)' }, { value: 'skip', label: 'Skip clause' }],
    before: 'WHERE a = 1 OR b = 2', after: 'WHERE 1 = 1\n    AND (a = 1 OR b = 2)', patterns: [/\b(WHERE|OR)\b/i]
  },
  whereAnchorScope: {
    label: 'WHERE anchor scope', description: 'Apply WHERE anchor only to SELECT queries or also to UPDATE / DELETE DML.',
    control: 'enum', choices: [{ value: 'selectOnly', label: 'SELECT only' }, { value: 'allDml', label: 'SELECT & DML' }],
    before: 'DELETE FROM dbo.Orders WHERE Id = 1;', after: 'DELETE FROM dbo.Orders\nWHERE 1 = 1\n    AND Id = 1;', patterns: [/\bWHERE\b/i]
  },
  havingAnchor: {
    label: 'HAVING anchor', description: 'Insert or remove a leading 1 = 1 / TRUE anchor in HAVING clauses.',
    control: 'enum', choices: anchorChoices,
    before: 'HAVING SUM(o.Total) > 1000', after: 'HAVING 1 = 1\n    AND SUM(o.Total) > 1000', patterns: [/\bHAVING\b/i]
  },
  qualifyAnchor: {
    label: 'QUALIFY anchor', description: 'Insert or remove a leading TRUE / 1 = 1 anchor in BigQuery QUALIFY clauses.',
    control: 'enum', choices: anchorChoices,
    before: 'QUALIFY rn = 1', after: 'QUALIFY TRUE\n    AND rn = 1', patterns: [/\bQUALIFY\b/i]
  },
  boolPos: {
    label: 'Boolean operator position', description: 'Place AND / OR before the line break (leading) or at the end of the previous line (trailing).',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'before', label: 'Leading (before)' }, { value: 'after', label: 'Trailing (after)' }],
    before: 'WHERE o.Status = \'Open\' AND\n    o.TotalAmount >= 100', after: 'WHERE o.Status = \'Open\'\n    AND o.TotalAmount >= 100', patterns: [/\b(AND|OR)\b/i]
  },
  andBreakPolicy: {
    label: 'AND break policy', description: 'Line-breaking policy for AND predicates.',
    control: 'enum', choices: canonicalChoices,
    before: 'WHERE a = 1 AND b = 2', after: 'WHERE a = 1\n    AND b = 2', patterns: [/\bAND\b/i]
  },
  orBreakPolicy: {
    label: 'OR break policy', description: 'Line-breaking policy for OR predicates.',
    control: 'enum', choices: canonicalChoices,
    before: 'WHERE a = 1 OR b = 2', after: 'WHERE a = 1\n    OR b = 2', patterns: [/\bOR\b/i]
  },
  parenOrLayout: {
    label: 'Parenthesized OR layout', description: 'Layout inside parenthesized (a = 1 OR b = 2) predicate groups.',
    control: 'enum', choices: canonicalChoices,
    before: 'AND (o.Region = \'US\' OR o.Region = \'CA\')', after: 'AND (\n    o.Region = \'US\'\n    OR o.Region = \'CA\'\n)', patterns: [/\bOR\b/i]
  },
  indentBool: {
    label: 'Indent AND / OR lines', description: 'Indent continuation AND / OR lines beneath WHERE / HAVING (disabled under River).',
    control: 'boolean',
    before: 'WHERE o.Status = \'Open\'\nAND o.Total >= 100', after: 'WHERE o.Status = \'Open\'\n    AND o.Total >= 100', patterns: [/^\s*(AND|OR)\b/i]
  },
  shortWhereInline: {
    label: 'Keep short WHERE inline', description: 'Keep short single-predicate WHERE clauses on one line.',
    control: 'boolean',
    before: 'WHERE\n    o.Id = 42', after: 'WHERE o.Id = 42', patterns: [/\bWHERE\b/i]
  },
  opSpacing: {
    label: 'Operator spacing', description: 'Default spacing around binary comparison, arithmetic, and assignment operators.',
    control: 'enum', choices: opSpacingChoices,
    before: 'WHERE o.TotalAmount>=100 AND o.Tax+o.Fee>0', after: 'WHERE o.TotalAmount >= 100 AND o.Tax + o.Fee > 0', patterns: [/[=<>!+\-*/]/]
  },
  opSpacingComparison: {
    label: 'Comparison operator spacing', description: 'Override spacing around =, <>, !=, <, <=, >, >=.',
    control: 'enum', choices: opSpacingOverrideChoices,
    before: 'o.Total>=100', after: 'o.Total >= 100', patterns: [/[=<>!]/]
  },
  opSpacingArithmetic: {
    label: 'Arithmetic operator spacing', description: 'Override spacing around +, -, *, /, % (preserves unary minus guard a - -1).',
    control: 'enum', choices: opSpacingOverrideChoices,
    before: 'o.Price*o.Qty', after: 'o.Price * o.Qty', patterns: [/[+\-*/%]/]
  },
  opSpacingAssignment: {
    label: 'Assignment operator spacing', description: 'Override spacing around = in SET / DECLARE / named arguments.',
    control: 'enum', choices: opSpacingOverrideChoices,
    before: 'SET @x=1', after: 'SET @x = 1', patterns: [/=/]
  },
  opSpacingConcat: {
    label: 'String concat spacing', description: 'Override spacing around || or string concatenation.',
    control: 'enum', choices: opSpacingOverrideChoices,
    before: 'a||b', after: 'a || b', patterns: [/\|\|/]
  },
  commaSpacing: {
    label: 'Comma spacing', description: 'Space after commas (decimal(18, 2) vs decimal(18,2)).',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'afterOnly', label: 'Space after' }, { value: 'none', label: 'No space' }],
    before: 'DECIMAL(18,2)', after: 'DECIMAL(18, 2)', patterns: [/,/]
  },
  betweenInline: {
    label: 'BETWEEN ... AND layout', description: 'Keep BETWEEN low AND high inline or break across lines.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'keepInline', label: 'Keep inline' }, { value: 'breakAndIndent', label: 'Break and indent' }],
    before: 'o.OrderDate BETWEEN \'2025-01-01\'\nAND \'2025-12-31\'', after: 'o.OrderDate BETWEEN \'2025-01-01\' AND \'2025-12-31\'', patterns: [/\bBETWEEN\b/i]
  },

  // Section 7: Identifiers, Qualification & Operators
  qualifyColumns: {
    label: 'Qualify unqualified columns', description: 'Prefix unqualified columns with table aliases using catalog metadata (ambiguous columns are left and reported).',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'qualify', label: 'Qualify columns' }],
    before: 'SELECT OrderId, CustomerName\nFROM dbo.Orders AS o\nINNER JOIN dbo.Customers AS c ON c.Id = o.CustomerId', after: 'SELECT o.OrderId, c.CustomerName\nFROM dbo.Orders AS o\nINNER JOIN dbo.Customers AS c ON c.Id = o.CustomerId', patterns: [/\bSELECT\b|\./i]
  },
  qualifySingleTableExempt: {
    label: 'Skip single-table queries', description: 'Exempt single-table SELECT statements from column qualification.',
    control: 'boolean',
    before: 'SELECT o.OrderId FROM dbo.Orders AS o', after: 'SELECT OrderId FROM dbo.Orders AS o', patterns: [/\bFROM\b/i]
  },
  qualifyExpandStarPrefix: {
    label: 'Prefix bare SELECT *', description: 'Qualify bare * as alias.* when unambiguous.',
    control: 'boolean',
    before: 'SELECT * FROM dbo.Orders AS o', after: 'SELECT o.* FROM dbo.Orders AS o', patterns: [/\*/]
  },
  autoGenAliases: {
    label: 'Auto-generate table aliases', description: 'Generate safe aliases (with reserved-word guard) for unaliased FROM/JOIN tables.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'initials', label: 'Initials (OrderNotes -> on1)' }, { value: 'firstLetter', label: 'First letter (OrderNotes -> o1)' }],
    before: 'FROM dbo.Orders\nINNER JOIN dbo.OrderNotes ON OrderNotes.OrderId = Orders.Id', after: 'FROM dbo.Orders AS o\nINNER JOIN dbo.OrderNotes AS o1 ON o1.OrderId = o.Id', patterns: [/\b(FROM|JOIN)\b/i]
  },
  qualifyDefaultSchema: {
    label: 'Qualify default schema', description: 'Add the connection default schema (T-SQL dbo.) or project/dataset (BigQuery) to unqualified table names.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'connectionDefault', label: 'Connection default' }],
    before: 'FROM Orders AS o', after: 'FROM dbo.Orders AS o', patterns: [/\b(FROM|JOIN)\b/i]
  },
  identCase: {
    label: 'Identifier casing', description: 'Rewrite unquoted identifier casing (skips quoted names, DDL definitions, aliases, and BigQuery output paths).',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'lower', label: 'lower' }, { value: 'upper', label: 'UPPER' }, { value: 'matchCatalog', label: 'Match catalog' }],
    before: 'SELECT o.orderid FROM dbo.orders AS o', after: 'SELECT o.OrderId FROM dbo.Orders AS o', patterns: [/\b(SELECT|FROM|JOIN)\b/i]
  },
  identCaseTargets: {
    label: 'Identifier casing targets', description: 'Choose which identifier kinds (tables, columns, schemas) Identifier casing applies to.',
    control: 'identCaseTargets',
    before: 'SELECT o.orderid FROM dbo.orders AS o', after: 'SELECT o.OrderId FROM dbo.Orders AS o', patterns: [/\b(SELECT|FROM)\b/i]
  },
  inequalityOp: {
    label: 'Inequality operator', description: 'Normalize between ANSI <> and != inequality operators.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: '<>', label: '<> (ANSI)' }, { value: '!=', label: '!=' }],
    before: 'WHERE o.Status != \'Void\'', after: 'WHERE o.Status <> \'Void\'', patterns: [/<>|!=/]
  },

  // Section 8: Statements, CTEs, CASE, Windows & Terminators
  inListLayout: {
    label: 'IN (...) list layout', description: 'Layout of value lists inside IN (...), including width-driven fill.',
    control: 'enum', choices: fillableChoices,
    before: 'WHERE o.Status IN (\'Open\', \'Pending\', \'Hold\', \'Review\')', after: 'WHERE o.Status IN (\n    \'Open\', \'Pending\',\n    \'Hold\', \'Review\'\n)', patterns: [/\bIN\s*\(/i]
  },
  inListBreakOverN: {
    label: 'IN list break over N items', description: 'Break IN (...) items onto separate lines when count exceeds N.',
    control: 'integer', min: 1, max: 50, unit: 'items',
    before: 'IN (1, 2, 3, 4, 5, 6)', after: 'IN (\n    1,\n    2,\n    3,\n    4,\n    5,\n    6\n)', patterns: [/\bIN\s*\(/i]
  },
  windowLayout: {
    label: 'Window OVER (...) layout', description: 'Layout of PARTITION BY / ORDER BY / frame clauses inside OVER (...).',
    control: 'enum', choices: canonicalChoices,
    before: 'ROW_NUMBER() OVER (PARTITION BY o.CustomerId ORDER BY o.OrderDate DESC)', after: 'ROW_NUMBER() OVER (\n    PARTITION BY o.CustomerId\n    ORDER BY o.OrderDate DESC\n)', patterns: [/\bOVER\s*\(/i]
  },
  groupOrderLayout: {
    label: 'GROUP BY / ORDER BY layout', description: 'Layout of grouping and ordering expression lists.',
    control: 'enum', choices: canonicalChoices,
    before: 'GROUP BY o.CustomerId, c.Name, o.Region', after: 'GROUP BY\n    o.CustomerId,\n    c.Name,\n    o.Region', patterns: [/\b(GROUP|ORDER)\s+BY\b/i]
  },
  groupOrderBreakOverN: {
    label: 'GROUP/ORDER break over N', description: 'Break GROUP BY / ORDER BY items when count exceeds N.',
    control: 'integer', min: 1, max: 20, unit: 'items',
    before: 'ORDER BY a, b, c, d', after: 'ORDER BY\n    a,\n    b,\n    c,\n    d', patterns: [/\b(GROUP|ORDER)\s+BY\b/i]
  },
  explicitAsc: {
    label: 'Explicit ASC in ORDER BY', description: 'Add or omit explicit ASC sort direction in ORDER BY clauses.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'always', label: 'Always ASC' }, { value: 'omit', label: 'Omit ASC' }],
    before: 'ORDER BY o.OrderDate', after: 'ORDER BY o.OrderDate ASC', patterns: [/\bORDER\s+BY\b/i]
  },
  inlineShortCase: {
    label: 'Inline short CASE', description: 'Keep compact CASE expressions on a single line when under the character cap.',
    control: 'boolean',
    before: 'CASE\n    WHEN o.Total > 0 THEN 1\n    ELSE 0\nEND', after: 'CASE WHEN o.Total > 0 THEN 1 ELSE 0 END', patterns: [/\bCASE\b/i]
  },
  caseInlineMaxChars: {
    label: 'Inline CASE max chars', description: 'Maximum length for keeping a CASE expression on a single line.',
    control: 'integer', min: 20, max: 200, unit: 'chars',
    before: 'CASE WHEN a = 1 THEN \'Yes\' ELSE \'No\' END', after: 'CASE\n    WHEN a = 1 THEN \'Yes\'\n    ELSE \'No\'\nEND', patterns: [/\bCASE\b/i]
  },
  caseWhenAlign: {
    label: 'CASE WHEN alignment', description: 'Indent WHEN under CASE or align WHEN flush with CASE.',
    control: 'enum', choices: [{ value: 'indent', label: 'Indent under CASE' }, { value: 'alignWithCase', label: 'Align with CASE' }],
    before: 'CASE\n    WHEN x > 0 THEN 1\nEND', after: 'CASE\nWHEN x > 0 THEN 1\nEND', patterns: [/\b(CASE|WHEN)\b/i]
  },
  cteAsPlacement: {
    label: 'CTE AS ( placement', description: 'Place CTE opening parenthesis on the same line as AS or on a new line.',
    control: 'enum', choices: [{ value: 'sameLine', label: 'AS (' }, { value: 'newLine', label: 'AS\\n(' }],
    before: 'WITH Active AS (\n    SELECT 1\n)', after: 'WITH Active AS\n(\n    SELECT 1\n)', patterns: [/\bWITH\b/i]
  },
  insertColLayout: {
    label: 'INSERT column list layout', description: 'Layout of target column lists in INSERT INTO ... (...).',
    control: 'enum', choices: canonicalChoices,
    before: 'INSERT INTO dbo.T (a, b, c)', after: 'INSERT INTO dbo.T (\n    a,\n    b,\n    c\n)', patterns: [/\bINSERT\b/i]
  },
  insertValuesLayout: {
    label: 'INSERT VALUES layout', description: 'Layout of VALUES tuples in INSERT statements.',
    control: 'enum', choices: fillableChoices,
    before: 'VALUES (1, \'A\', 100)', after: 'VALUES (\n    1,\n    \'A\',\n    100\n)', patterns: [/\bVALUES\b/i]
  },
  updateSetLayout: {
    label: 'UPDATE SET layout', description: 'Layout of assignment pairs in UPDATE ... SET.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'onePerLine', label: 'One per line' }, { value: 'inlineIfFits', label: 'Inline if fits' }, { value: 'inlineIfSingle', label: 'Inline if single' }],
    before: 'UPDATE dbo.Orders SET Status = \'Done\', UpdatedAt = GETDATE()', after: 'UPDATE dbo.Orders\nSET\n    Status = \'Done\',\n    UpdatedAt = GETDATE()', patterns: [/\bUPDATE\b|\bSET\b/i]
  },
  ddlOpenParen: {
    label: 'DDL opening paren', description: 'Placement of opening parenthesis in CREATE TABLE definitions.',
    control: 'enum', choices: [{ value: 'sameLine', label: 'Same line' }, { value: 'newLine', label: 'New line' }],
    before: 'CREATE TABLE dbo.T (\n    Id INT\n);', after: 'CREATE TABLE dbo.T\n(\n    Id INT\n);', patterns: [/\bCREATE\s+TABLE\b/i]
  },
  ddlConstraintLayout: {
    label: 'DDL constraint layout', description: 'Keep table constraints inline or break onto new lines.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'inline', label: 'Inline' }, { value: 'newLine', label: 'New line' }],
    before: 'Id INT CONSTRAINT PK_T PRIMARY KEY', after: 'Id INT\n    CONSTRAINT PK_T PRIMARY KEY', patterns: [/\bCONSTRAINT\b/i]
  },
  mergeLayout: {
    label: 'MERGE statement layout', description: 'Formatting density for MERGE INTO / USING / WHEN MATCHED statements.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'standard', label: 'Standard' }, { value: 'compact', label: 'Compact' }],
    before: 'MERGE dbo.T USING dbo.S ON T.Id = S.Id WHEN MATCHED THEN DELETE;', after: 'MERGE INTO dbo.T\nUSING dbo.S\n    ON T.Id = S.Id\nWHEN MATCHED THEN\n    DELETE;', patterns: [/\bMERGE\b/i]
  },
  semicolons: {
    label: 'Statement semicolons', description: 'T-SQL: preserve / always / onlyWhereRequired; BigQuery: preserve / always / finalOptional.',
    control: 'enum', choices: [
      { value: 'preserve', label: 'Preserve' },
      { value: 'always', label: 'Always' },
      { value: 'onlyWhereRequired', label: 'Only where required (T-SQL)' },
      { value: 'finalOptional', label: 'Final optional (BigQuery)' }
    ],
    before: 'SELECT o.OrderId FROM dbo.Orders AS o', after: 'SELECT o.OrderId FROM dbo.Orders AS o;', patterns: [/;\s*$|\bSELECT\b/i]
  },
  parenSpace: {
    label: 'Grouping paren spacing', description: 'Spaces inside grouping parentheses (a + b) vs ( a + b ).',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'none', label: 'None (a + b)' }, { value: 'inside', label: 'Inside ( a + b )' }],
    before: 'WHERE ( a = 1 OR b = 2 )', after: 'WHERE (a = 1 OR b = 2)', patterns: [/[()]/]
  },
  fnParenSpace: {
    label: 'Function paren spacing', description: 'Spacing between function names and opening parenthesis.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'none', label: 'SUM(x)' }, { value: 'before', label: 'SUM (x)' }],
    before: 'SUM (o.Total)', after: 'SUM(o.Total)', patterns: [/\b[A-Za-z_][A-Za-z0-9_]*\s*\(/]
  },
  kwBeforeParenSpace: {
    label: 'Keyword before paren spacing', description: 'Spacing between keywords like IN / OVER / OPTIONS and opening parenthesis.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'spaced', label: 'IN (...)' }, { value: 'compact', label: 'IN(...)' }],
    before: 'IN(\'Open\', \'Pending\')', after: 'IN (\'Open\', \'Pending\')', patterns: [/\b(IN|OVER|EXISTS|OPTIONS)\s*\(/i]
  },

  // Section 9: T-SQL Specific
  sqlBrackets: {
    label: 'T-SQL square brackets', description: 'Preserve, add [brackets], or safely strip unnecessary brackets (never strips reserved words or special names).',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'always', label: 'Always bracket' }, { value: 'strip', label: 'Strip unnecessary' }],
    before: 'SELECT o.OrderId FROM dbo.Orders AS o', after: 'SELECT o.[OrderId] FROM [dbo].[Orders] AS o', patterns: [/\[|\bFROM\b|\bSELECT\b/i]
  },
  bracketSchema: {
    label: 'Bracket schema names', description: 'Apply square brackets to schema qualifiers when T-SQL brackets is Always.',
    control: 'boolean',
    before: 'FROM dbo.Orders', after: 'FROM [dbo].[Orders]', patterns: [/\bFROM\b|\bJOIN\b/i]
  },
  bracketTableCol: {
    label: 'Bracket tables & columns', description: 'Apply square brackets to table and column identifiers when T-SQL brackets is Always.',
    control: 'boolean',
    before: 'SELECT o.OrderId FROM dbo.Orders', after: 'SELECT o.[OrderId] FROM [dbo].[Orders]', patterns: [/\bSELECT\b|\bFROM\b/i]
  },
  bracketAlias: {
    label: 'Bracket aliases', description: 'Apply square brackets to column aliases when T-SQL brackets is Always.',
    control: 'boolean',
    before: 'SELECT o.Id AS OrderId', after: 'SELECT o.Id AS [OrderId]', patterns: [/\bAS\b/i]
  },
  colAliasStyle: {
    label: 'T-SQL column alias style', description: 'Standard expr AS Alias or T-SQL Alias = expr (disables Column alias AS on T-SQL).',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'asRight', label: 'expr AS Alias' }, { value: 'equalsLeft', label: 'Alias = expr' }],
    before: 'SELECT o.TotalAmount AS Revenue', after: 'SELECT Revenue = o.TotalAmount', patterns: [/\bAS\b|=/i]
  },
  topParens: {
    label: 'Parenthesize TOP (n)', description: 'Normalize T-SQL TOP 10 to modern TOP (10).',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'always', label: 'Always TOP (n)' }],
    before: 'SELECT TOP 50 o.OrderId', after: 'SELECT TOP (50) o.OrderId', patterns: [/\bTOP\b/i]
  },
  semicolonWith: {
    label: ';WITH CTE terminator', description: 'Control semicolon placement before CTE WITH clauses.',
    control: 'enum', choices: [
      { value: 'onlyWhenPreviousUnterminated', label: 'Only if previous unterminated' },
      { value: 'always', label: 'Always ;WITH' },
      { value: 'never', label: 'Terminate previous statement' }
    ],
    before: 'DECLARE @d DATE = GETDATE()\nWITH Recent AS (...)', after: 'DECLARE @d DATE = GETDATE();\nWITH Recent AS (...)', patterns: [/;?\bWITH\b/i]
  },
  nolockWith: {
    label: 'Table hints WITH (...)', description: 'Normalize bare (NOLOCK) hints to explicit WITH (NOLOCK).',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'addWith', label: 'Add WITH (...)' }],
    before: 'FROM dbo.Orders AS o (NOLOCK)', after: 'FROM dbo.Orders AS o WITH (NOLOCK)', patterns: [/\bNOLOCK\b/i]
  },
  tsqlSynProc: {
    label: 'PROC / PROCEDURE synonym', description: 'Normalize CREATE PROC vs CREATE PROCEDURE.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'procedure', label: 'PROCEDURE' }, { value: 'proc', label: 'PROC' }],
    before: 'CREATE PROC dbo.GetOrders', after: 'CREATE PROCEDURE dbo.GetOrders', patterns: [/\bPROC(EDURE)?\b/i]
  },
  tsqlSynTran: {
    label: 'TRAN / TRANSACTION synonym', description: 'Normalize BEGIN TRAN vs BEGIN TRANSACTION.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'transaction', label: 'TRANSACTION' }, { value: 'tran', label: 'TRAN' }],
    before: 'BEGIN TRAN;', after: 'BEGIN TRANSACTION;', patterns: [/\bTRAN(SACTION)?\b/i]
  },
  tsqlSynExec: {
    label: 'EXEC / EXECUTE synonym', description: 'Normalize EXEC vs EXECUTE.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'execute', label: 'EXECUTE' }, { value: 'exec', label: 'EXEC' }],
    before: 'EXEC dbo.GetOrders;', after: 'EXECUTE dbo.GetOrders;', patterns: [/\bEXEC(UTE)?\b/i]
  },
  forceBeginEnd: {
    label: 'Force BEGIN...END blocks', description: 'Wrap single-statement IF / WHILE bodies in BEGIN...END (emits END; before THROW).',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'on', label: 'Always wrap' }, { value: 'removeRedundant', label: 'Remove redundant' }],
    before: 'IF @x > 0\n    RETURN;', after: 'IF @x > 0\nBEGIN\n    RETURN;\nEND;', patterns: [/\b(IF|WHILE|BEGIN|END)\b/i]
  },
  tsqlOptionClauseLayout: {
    label: 'OPTION (...) query hint layout', description: 'Keep OPTION (RECOMPILE) on the same line or place on a new line.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'sameLine', label: 'Same line' }, { value: 'newLine', label: 'New line' }],
    before: 'WHERE o.Id = 1 OPTION (RECOMPILE);', after: 'WHERE o.Id = 1\nOPTION (RECOMPILE);', patterns: [/\bOPTION\s*\(/i]
  },
  tsqlProcParamAlign: {
    label: 'Align proc / EXEC params', description: 'Vertically align parameter types and defaults in procedures and EXEC calls.',
    control: 'boolean',
    before: '@Id INT = 1,\n@CustomerName NVARCHAR(50) = NULL', after: '@Id           INT          = 1,\n@CustomerName NVARCHAR(50) = NULL', patterns: [/@[A-Za-z_]+/]
  },
  goCase: {
    label: 'GO separator case', description: 'Casing for T-SQL GO batch separators.',
    control: 'enum', choices: case3Choices,
    before: 'go', after: 'GO', patterns: [/^\s*GO\b/i]
  },
  nestedBlockComments: {
    label: 'Nested block comments', description: 'Preserve or flatten T-SQL nested /* /* ... */ */ block comments.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'flatten', label: 'Flatten' }],
    before: '/* outer /* inner */ end */', after: '/* outer inner end */', patterns: [/\/\*/]
  },
  lintVarcharWithoutLength: {
    label: 'Lint VARCHAR without length', description: 'Report a formatting notice when VARCHAR/NVARCHAR omits an explicit length.',
    control: 'boolean',
    before: 'CAST(x AS VARCHAR)', after: '/* Report: VARCHAR without length */', patterns: [/\bN?VARCHAR\b/i]
  },
  lintUnicodePrefix: {
    label: 'Lint non-Unicode string literals', description: 'Report a formatting notice for string literals containing non-ASCII characters without N\'...\'.',
    control: 'boolean',
    before: 'SELECT \'café\'', after: '/* Report: missing N prefix */', patterns: [/'[^']*'/]
  },

  // Section 10: BigQuery Specific & Comments
  bqBackticks: {
    label: 'BigQuery backticks', description: 'Pure quoting only (never invents project/dataset prefixes); Strip checks reserved words and identifier syntax.',
    control: 'enum', choices: [
      { value: 'preserve', label: 'Preserve' },
      { value: 'always', label: 'Always backtick' },
      { value: 'perSegment', label: 'Per segment (`a`.`b`)' },
      { value: 'strip', label: 'Strip unnecessary' }
    ],
    before: 'FROM `analytics-prod.sales.orders` AS o', after: 'FROM `analytics-prod`.`sales`.`orders` AS o', patterns: [/`|\bFROM\b/i]
  },
  bqPipeLayout: {
    label: 'BigQuery |> pipe layout', description: 'Line-breaking policy for GoogleSQL pipe query stages (|> WHERE, |> AGGREGATE).',
    control: 'enum', choices: canonicalChoices,
    before: 'FROM sales.orders |> WHERE total > 100 |> LIMIT 10', after: 'FROM sales.orders\n|> WHERE total > 100\n|> LIMIT 10', patterns: [/\|>/]
  },
  bqPipeBreakOverN: {
    label: 'Pipe break over N stages', description: 'Break |> pipe stages onto separate lines when count exceeds N.',
    control: 'integer', min: 1, max: 10, unit: 'stages',
    before: 'FROM t |> WHERE a = 1 |> SELECT a', after: 'FROM t\n|> WHERE a = 1\n|> SELECT a', patterns: [/\|>/]
  },
  bqPipeIndent: {
    label: 'Indent |> pipe stages', description: 'Indent |> pipe lines beneath the source FROM clause.',
    control: 'boolean',
    before: 'FROM sales.orders\n|> WHERE total > 100', after: 'FROM sales.orders\n  |> WHERE total > 100', patterns: [/\|>/]
  },
  bqTrailingComma: {
    label: 'BigQuery trailing comma', description: 'Preserve, add, or remove trailing commas on the last item of GoogleSQL SELECT/STRUCT lists.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'add', label: 'Add trailing comma' }, { value: 'remove', label: 'Remove trailing comma' }],
    before: 'SELECT\n  order_id,\n  total_usd\nFROM orders', after: 'SELECT\n  order_id,\n  total_usd,\nFROM orders', patterns: [/,|\bSELECT\b/i]
  },
  bqHashComments: {
    label: 'BigQuery # comments', description: 'Preserve # comments, convert # to --, or convert -- to #.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'toDash', label: 'Convert # to --' }, { value: 'toHash', label: 'Convert -- to #' }],
    before: '# active orders', after: '-- active orders', patterns: [/#|--/]
  },
  bqStringQuotes: {
    label: 'BigQuery string quotes', description: 'Normalize single vs double string quotes (raw and triple-quoted strings are preserved).',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'single', label: "Single ('...')" }, { value: 'double', label: 'Double ("...")' }],
    before: 'WHERE status = "OPEN"', after: "WHERE status = 'OPEN'", patterns: [/['"]/]
  },
  bqTypeAliases: {
    label: 'BigQuery canonical type names', description: 'Normalize INT/BIGINT/BOOLEAN/DECIMAL aliases to canonical INT64/BOOL/NUMERIC.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'canonical', label: 'Canonical (INT64, BOOL)' }],
    before: 'CAST(qty AS BIGINT)', after: 'CAST(qty AS INT64)', patterns: [/\b(INT|BIGINT|BOOLEAN|DECIMAL|INT64|BOOL|NUMERIC)\b/i]
  },
  bqStructLayout: {
    label: 'STRUCT / ARRAY layout', description: 'Line-breaking policy for BigQuery STRUCT(...) and ARRAY[...] literals.',
    control: 'enum', choices: canonicalChoices,
    before: 'STRUCT(o.id AS id, o.total AS total)', after: 'STRUCT(\n  o.id AS id,\n  o.total AS total\n)', patterns: [/\b(STRUCT|ARRAY)\b/i]
  },
  bqDdlOptionsLayout: {
    label: 'DDL OPTIONS (...) layout', description: 'Line-breaking policy for BigQuery OPTIONS(...) key-value lists.',
    control: 'enum', choices: canonicalChoices,
    before: 'OPTIONS(description="Orders", partition_expiration_days=90)', after: 'OPTIONS(\n  description = "Orders",\n  partition_expiration_days = 90\n)', patterns: [/\bOPTIONS\s*\(/i]
  },
  bqExceptLayout: {
    label: 'EXCEPT / REPLACE layout', description: 'Line-breaking policy for SELECT * EXCEPT (...) and REPLACE (...).',
    control: 'enum', choices: canonicalChoices,
    before: 'SELECT * EXCEPT (internal_id, raw_json)', after: 'SELECT * EXCEPT (\n  internal_id,\n  raw_json\n)', patterns: [/\b(EXCEPT|REPLACE)\b/i]
  },
  bqUnnestOffsetLayout: {
    label: 'UNNEST ... WITH OFFSET layout', description: 'Keep UNNEST(...) WITH OFFSET on the same line or break before WITH OFFSET.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'sameLine', label: 'Same line' }, { value: 'newLine', label: 'New line' }],
    before: 'CROSS JOIN UNNEST(items) AS item WITH OFFSET AS pos', after: 'CROSS JOIN UNNEST(items) AS item\n  WITH OFFSET AS pos', patterns: [/\bUNNEST\b/i]
  },
  normCommentSpace: {
    label: 'Normalize comment space', description: 'Ensure a single space after -- or # (exempts -------- / ######## banners and trailing comment gaps).',
    control: 'boolean',
    before: '--active orders', after: '-- active orders', patterns: [/--|#/]
  },
  trailCommentGap: {
    label: 'Trailing comment gap', description: 'Minimum spaces before an inline trailing comment.',
    control: 'integer', min: 1, max: 8, unit: 'spaces',
    before: 'o.TotalAmount -- usd', after: 'o.TotalAmount  -- usd', patterns: [/--|#/]
  },
  commentWrapAtWidth: {
    label: 'Wrap comments at width', description: 'Soft-wrap long prose line comments at Max line width.',
    control: 'boolean',
    before: '-- This is a very long prose comment explaining the query logic...', after: '-- This is a very long prose comment\n-- explaining the query logic...', patterns: [/--|#/]
  },
  commentStyle: {
    label: 'Comment style', description: 'Preserve existing comment styles or normalize between line and block comments.',
    control: 'enum', choices: [{ value: 'preserve', label: 'Preserve' }, { value: 'line', label: 'Line (--)' }, { value: 'block', label: 'Block (/* */)' }],
    before: '/* active */', after: '-- active', patterns: [/--|\/\*|#/]
  }
}

export const FORMAT_RULE_UI_BY_KEY: Readonly<Record<SqlFormatRuleKey, FormatRuleUiMeta>> = Object.fromEntries(
  FORMAT_RULES.map(ruleMeta => {
    const spec = RULE_UI_SPECS[ruleMeta.key]
    return [ruleMeta.key, {
      key: ruleMeta.key,
      label: spec.label,
      description: spec.description,
      control: spec.control,
      ...spec.choices ? { choices: spec.choices } : {},
      ...spec.min !== undefined ? { min: spec.min } : {},
      ...spec.max !== undefined ? { max: spec.max } : {},
      ...spec.unit !== undefined ? { unit: spec.unit } : {},
      beforeSnippet: spec.before,
      afterSnippet: spec.after,
      previewPatterns: spec.patterns ?? [/./]
    } satisfies FormatRuleUiMeta]
  })
) as Record<SqlFormatRuleKey, FormatRuleUiMeta>

/** A rule and its value as SQL Formatting shows them: "Keyword case: lower". */
export function describeRuleValue(key: SqlFormatRuleKey, value: unknown): string {
  const ui = FORMAT_RULE_UI_BY_KEY[key]
  const text = typeof value === 'boolean' ? (value ? 'On' : 'Off') : ui.choices?.find(choice => choice.value === value)?.label ?? String(value) + (ui.unit ? ' ' + ui.unit : '')
  return `${ui.label}: ${text}`
}

export const ESSENTIAL_FORMAT_RULES: readonly FormatRuleMetadata[] = FORMAT_RULES.filter(r => r.essential)

// ── Dialect-Aware Rule Enablement Evaluator ──

export interface RuleEnablementState {
  readonly enabled: boolean
  readonly disabledReason?: string
  /** Shown when a rule applies to both dialects but is currently active on only one of them (e.g. split whereAnchor or colAliasStyle=equalsLeft). */
  readonly scopePill?: 'T-SQL only' | 'BQ only'
  readonly enabledDialects: readonly SqlFormatDialect[]
}

function conditionMatchesForDialect(
  rule: SqlFormatRuleKey,
  values: readonly (string | number | boolean)[],
  options: SqlFormatStyleOptions,
  dialect: SqlFormatDialect
): boolean {
  const actual = resolveDialectValue(options[rule] as DialectValue<unknown>, dialect)
  // Special invariant: whereAnchor === 'TRUE' is BQ-only and a no-op on T-SQL.
  if (rule === 'whereAnchor' && dialect === 'tsql' && actual === 'TRUE') return false
  return values.includes(actual as string | number | boolean)
}

/**
 * Evaluates whether a rule control is enabled under the current profile options, enabled style classes,
 * and active dialect filter (`all` | `tsql` | `bigquery`), computing dynamic scope pills (`T-SQL only` / `BQ only`)
 * whenever a shared child rule is active on only one dialect (e.g. `whereAnchor` split or `colAliasStyle === 'equalsLeft'`).
 */
export function evaluateRuleEnablement(
  meta: FormatRuleMetadata,
  options: SqlFormatStyleOptions,
  enabledClasses: EnabledStyleClasses,
  dialectFilter: 'all' | SqlFormatDialect = 'all'
): RuleEnablementState {
  // Check master class toggle first.
  if (!enabledClasses[meta.changeClass]) {
    const classLabel = meta.changeClass.charAt(0).toUpperCase() + meta.changeClass.slice(1)
    return { enabled: false, disabledReason: `${classLabel} class is turned off.`, enabledDialects: [] }
  }
  if (meta.requiresLayout && !enabledClasses.layout) {
    return { enabled: false, disabledReason: 'Requires Layout class to be enabled.', enabledDialects: [] }
  }

  const candidateDialects: SqlFormatDialect[] = dialectFilter === 'all'
    ? [...meta.dialects]
    : meta.dialects.includes(dialectFilter) ? [dialectFilter] : []

  if (candidateDialects.length === 0) {
    return { enabled: false, disabledReason: 'Does not apply to the selected dialect.', enabledDialects: [] }
  }

  const enabledDialects: SqlFormatDialect[] = []
  let firstReason: string | undefined

  for (const dialect of candidateDialects) {
    let active = true

    if (meta.enabledWhen) {
      for (const cond of meta.enabledWhen) {
        if (cond.dialect && cond.dialect !== dialect) continue
        const primary = conditionMatchesForDialect(cond.rule, cond.values, options, dialect)
        const alt = cond.or ? conditionMatchesForDialect(cond.or.rule, cond.or.values, options, dialect) : false
        if (!primary && !alt) {
          active = false
          firstReason ??= cond.or
            ? `Requires ${FORMAT_RULE_UI_BY_KEY[cond.rule].label} (${cond.values.join('/')}) or ${FORMAT_RULE_UI_BY_KEY[cond.or.rule].label} (${cond.or.values.join('/')}).`
            : `Requires ${FORMAT_RULE_UI_BY_KEY[cond.rule].label} = ${cond.values.join(' / ')}.`
          break
        }
      }
    }

    if (active && meta.disabledWhen) {
      for (const cond of meta.disabledWhen) {
        if (cond.dialect && cond.dialect !== dialect) continue
        if (conditionMatchesForDialect(cond.rule, cond.values, options, dialect)) {
          active = false
          firstReason ??= `Disabled when ${FORMAT_RULE_UI_BY_KEY[cond.rule].label} is ${cond.values.join(' / ')}.`
          break
        }
      }
    }

    if (active) enabledDialects.push(dialect)
  }

  if (enabledDialects.length === 0) {
    return { enabled: false, disabledReason: firstReason ?? 'Inactive under current options.', enabledDialects: [] }
  }

  let scopePill: 'T-SQL only' | 'BQ only' | undefined
  if (meta.dialects.length === 2 && dialectFilter === 'all' && enabledDialects.length === 1) {
    scopePill = enabledDialects[0] === 'tsql' ? 'T-SQL only' : 'BQ only'
  }

  return { enabled: true, enabledDialects, ...scopePill ? { scopePill } : {} }
}

// ── Per-Profile T|BQ Split-Value Caching ──

export type SplitValueCache = Map<string, DialectSplit<unknown>>

const splitCacheKey = (profileId: string, ruleKey: SqlFormatRuleKey) => `${profileId}:${ruleKey}`

/**
 * Toggles a split-capable rule between unified (`value`) and dialect-split (`{ tsql, bq }`) mode,
 * caching the `{ tsql, bq }` pair per `(profileId, ruleKey)` so collapsing and re-expanding never
 * silently loses the BigQuery value.
 */
export function toggleRuleDialectSplit<T>(
  profileId: string,
  ruleKey: SqlFormatRuleKey,
  currentValue: DialectValue<T>,
  cache: SplitValueCache
): DialectValue<T> {
  const key = splitCacheKey(profileId, ruleKey)
  if (isDialectSplit(currentValue)) {
    cache.set(key, { tsql: structuredClone(currentValue.tsql), bq: structuredClone(currentValue.bq) })
    return structuredClone(currentValue.tsql)
  }
  const cached = cache.get(key)
  if (cached) {
    return { tsql: structuredClone(currentValue), bq: structuredClone(cached.bq as T) }
  }
  return { tsql: structuredClone(currentValue), bq: structuredClone(currentValue) }
}

// ── Per-Option Reset Comparing Against Profile's Own `extends` Base ──

export function baseOptionsForProfile(
  profile: SqlFormatProfile,
  allProfiles: readonly SqlFormatProfile[]
): SqlFormatStyleOptions {
  if (!profile.extends) return defaultSqlFormatStyleOptions
  try {
    return resolveProfile(profile.extends, allProfiles).options
  } catch {
    return defaultSqlFormatStyleOptions
  }
}

export function isRuleModifiedFromBase(
  profile: SqlFormatProfile,
  ruleKey: SqlFormatRuleKey,
  resolvedValue: unknown,
  allProfiles: readonly SqlFormatProfile[]
): boolean {
  const base = baseOptionsForProfile(profile, allProfiles)
  return !deepEqual(resolvedValue, base[ruleKey])
}

export function resetRuleAgainstBase(
  profile: SqlFormatProfile,
  ruleKey: SqlFormatRuleKey,
  allProfiles: readonly SqlFormatProfile[]
): SqlFormatProfile {
  const nextOverrides = { ...profile.overrides }
  delete nextOverrides[ruleKey]
  const base = baseOptionsForProfile(profile, allProfiles)
  // Deleting from overrides inherits directly from `extends` (or Calm Pro base when no extends).
  void base
  return { ...profile, overrides: nextOverrides }
}

// ── Canned Preview Samples ──

export const TSQL_PREVIEW_SAMPLE = `-- Active high-value customer orders
with ActiveOrders as (
select o.OrderId, o.CustomerId, o.OrderDate, o.TotalAmount,
case when o.TotalAmount >= 500 then 'Tier1' else 'Standard' end as OrderTier
from dbo.Orders o (nolock)
where o.Status != 'Void' and o.TotalAmount >= 100
)
select top 25
o.OrderId, c.CustomerName as Customer, cast(o.TotalAmount as DECIMAL(18,2)) as Amount,
o.OrderTier
from ActiveOrders o
join dbo.Customers c on c.Id = o.CustomerId
where o.OrderTier in ('Tier1','Standard','VIP') and c.IsActive = 1
order by o.TotalAmount desc, o.OrderId
GO`

export const BIGQUERY_PREVIEW_SAMPLE = `# Daily revenue summary by region
with daily_orders as (
select order_id, customer_id, cast(total_usd as NUMERIC) as total_usd,
struct(region as code, country as name) as geo
from \`analytics-prod.sales.orders\` o
where status != "CANCELLED" and total_usd >= 50
)
select
o.geo.code as region_code, count(distinct o.order_id) as order_count,
sum(o.total_usd) as revenue_usd
from daily_orders o
join \`analytics-prod.sales.customers\` c on c.customer_id = o.customer_id
where c.tier in ('Gold', 'Platinum', 'Enterprise') and c.active = true
group by o.geo.code
qualify row_number() over (order by sum(o.total_usd) desc) <= 20
order by revenue_usd desc`

// ── Preview Diff with Rule Attribution ("Why did this line change?") ──

export interface AttributedDiffLine {
  readonly kind: 'same' | 'removed' | 'added'
  readonly oldLine?: number
  readonly newLine?: number
  readonly text: string
  readonly attributedRules: readonly SqlFormatRuleKey[]
}

interface SimpleSqlToken {
  readonly kind: 'word' | 'quoted' | 'dot' | 'star' | 'lparen' | 'other'
  readonly raw: string
  readonly lower: string
}

const TABLE_INTRO_WORDS = new Set(['from', 'join', 'into', 'update', 'merge'])
const CLAUSE_STOP_WORDS = new Set([
  'where', 'on', 'using', 'inner', 'left', 'right', 'full', 'cross', 'outer', 'join',
  'group', 'order', 'having', 'qualify', 'limit', 'offset', 'fetch', 'union', 'except',
  'intersect', 'set', 'values', 'output', 'option', 'for', 'with', 'as', 'select',
  'from', 'into', 'update', 'delete', 'insert', 'merge', 'when', 'then', 'else', 'end',
  'begin', 'and', 'or', 'not', 'in', 'is', 'null', 'true', 'false', 'case', 'over',
  'partition', 'by', 'asc', 'desc', 'distinct', 'all', 'top', 'apply', 'pivot', 'unpivot'
])
const NON_IDENT_CASE_WORDS = new Set([
  ...CLAUSE_STOP_WORDS,
  'table', 'view', 'procedure', 'proc', 'function', 'trigger', 'index', 'schema', 'database',
  'create', 'alter', 'drop', 'declare', 'exec', 'execute', 'return', 'if', 'while', 'break',
  'continue', 'try', 'catch', 'throw', 'print', 'go', 'use', 'cast', 'convert', 'try_cast',
  'coalesce', 'nullif', 'iif', 'exists', 'between', 'like', 'escape', 'collate', 'default',
  'primary', 'key', 'foreign', 'references', 'constraint', 'check', 'unique', 'identity',
  'int', 'bigint', 'smallint', 'tinyint', 'bit', 'decimal', 'numeric', 'float', 'real',
  'money', 'smallmoney', 'char', 'varchar', 'nchar', 'nvarchar', 'text', 'ntext', 'binary',
  'varbinary', 'date', 'time', 'datetime', 'datetime2', 'smalldatetime', 'datetimeoffset',
  'uniqueidentifier', 'xml', 'sysname', 'int64', 'float64', 'bool', 'string', 'bytes',
  'bignumeric', 'timestamp', 'struct', 'array', 'json', 'geography', 'geometry', 'hierarchyid'
])

function tokenizeSqlForAttribution(text: string, dialect: SqlFormatDialect): { readonly tokens: SimpleSqlToken[]; readonly clean: string } {
  const tokens: SimpleSqlToken[] = []
  let clean = ''
  let i = 0
  const len = text.length
  while (i < len) {
    const ch = text[i]!
    const next = text[i + 1]
    // Line comments
    if ((ch === '-' && next === '-') || (dialect === 'bigquery' && ch === '#')) {
      while (i < len && text[i] !== '\n') i++
      clean += ' '
      continue
    }
    // Block comments (nested for T-SQL)
    if (ch === '/' && next === '*') {
      let depth = 1
      i += 2
      while (i < len && depth > 0) {
        if (dialect === 'tsql' && text[i] === '/' && text[i + 1] === '*') { depth++; i += 2 }
        else if (text[i] === '*' && text[i + 1] === '/') { depth--; i += 2 }
        else i++
      }
      clean += ' '
      continue
    }
    // Single-quoted string literal
    if (ch === "'") {
      i++
      while (i < len) {
        if (dialect === 'bigquery' && text[i] === '\\' && i + 1 < len) { i += 2; continue }
        if (text[i] === "'") {
          if (text[i + 1] === "'") { i += 2; continue }
          i++
          break
        }
        i++
      }
      clean += " '' "
      continue
    }
    // Double-quoted literal (BigQuery string) or identifier (T-SQL quoted ident)
    if (ch === '"') {
      const start = i++
      while (i < len) {
        if (dialect === 'bigquery' && text[i] === '\\' && i + 1 < len) { i += 2; continue }
        if (text[i] === '"') {
          if (text[i + 1] === '"') { i += 2; continue }
          i++
          break
        }
        i++
      }
      if (dialect === 'tsql') {
        const raw = text.slice(start, i)
        const inner = raw.slice(1, -1).replace(/""/g, '"')
        tokens.push({ kind: 'quoted', raw, lower: inner.toLowerCase() })
        clean += raw
      } else {
        clean += ' "" '
      }
      continue
    }
    // T-SQL bracketed identifier
    if (dialect === 'tsql' && ch === '[') {
      const start = i++
      while (i < len) {
        if (text[i] === ']') {
          if (text[i + 1] === ']') { i += 2; continue }
          i++
          break
        }
        i++
      }
      const raw = text.slice(start, i)
      const inner = raw.slice(1, -1).replace(/]]/g, ']')
      tokens.push({ kind: 'quoted', raw, lower: inner.toLowerCase() })
      clean += raw
      continue
    }
    // BigQuery backticked identifier
    if (dialect === 'bigquery' && ch === '`') {
      const start = i++
      while (i < len) {
        if (text[i] === '\\' && i + 1 < len) { i += 2; continue }
        if (text[i] === '`') { i++; break }
        i++
      }
      const raw = text.slice(start, i)
      const inner = raw.slice(1, -1)
      tokens.push({ kind: 'quoted', raw, lower: inner.toLowerCase() })
      clean += raw
      continue
    }
    if (ch === '.') {
      tokens.push({ kind: 'dot', raw: '.', lower: '.' })
      clean += '.'
      i++
      continue
    }
    if (ch === '*') {
      tokens.push({ kind: 'star', raw: '*', lower: '*' })
      clean += '*'
      i++
      continue
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen', raw: '(', lower: '(' })
      clean += '('
      i++
      continue
    }
    if (/[A-Za-z_@#]/.test(ch)) {
      const start = i++
      while (i < len && /[A-Za-z0-9_@#$]/.test(text[i]!)) i++
      const raw = text.slice(start, i)
      tokens.push({ kind: 'word', raw, lower: raw.toLowerCase() })
      clean += raw
      continue
    }
    if (!/\s/.test(ch)) {
      tokens.push({ kind: 'other', raw: ch, lower: ch })
    }
    clean += ch
    i++
  }
  return { tokens, clean }
}

interface RemovedBlockTokenIndex {
  readonly clean: string
  readonly tokens: readonly SimpleSqlToken[]
  readonly qualifiedPairs: ReadonlySet<string>
  readonly unqualifiedTables: ReadonlySet<string>
  readonly tableFollowTokens: ReadonlyMap<string, ReadonlySet<string>>
  readonly unqualifiedWords: ReadonlySet<string>
  readonly hasStar: boolean
  readonly wordRawCases: ReadonlyMap<string, ReadonlySet<string>>
  readonly hasWhereAnchor: boolean
  readonly hasHavingAnchor: boolean
  readonly hasQualifyAnchor: boolean
}

interface RemovedLineMeta {
  readonly raw: string
  readonly trim: string
  readonly trimStart: string
  readonly clean: string
  readonly beginEndCount: number
  readonly hasWhereAnchor: boolean
  readonly hasHavingAnchor: boolean
  readonly hasQualifyAnchor: boolean
  readonly startsWithBeginEnd: boolean
  readonly startsWithComma: boolean
  readonly endsWithComma: boolean
  readonly hasInnerJoin: boolean
  readonly hasTopParens: boolean
  readonly hasNolockWith: boolean
  readonly hasLtGt: boolean
  readonly hasBangEq: boolean
  readonly endsWithSemi: boolean
  readonly startsWithSemiWith: boolean
  readonly hasAs: boolean
  readonly hasBracket: boolean
  readonly hasBacktick: boolean
  readonly startsWithHash: boolean
  readonly hasSingleQuote: boolean
  readonly hasDoubleQuote: boolean
  readonly hasBqCanonicalType: boolean
  noWs?: string
  lower?: string
}

interface AddedBlockRemoveFlags {
  readonly hasBeginEnd: boolean
  readonly hasWhereAnchor: boolean
  readonly hasHavingAnchor: boolean
  readonly hasQualifyAnchor: boolean
}

export interface BuildAttributedDiffOptions {
  /** Stop emitting diff rows once this many rows have been produced (e.g. preview 500-row cap + 1). */
  readonly maxRows?: number
  /** Skip non-Rewrite rule attribution (used on the Rewrite confirmation path). */
  readonly rewriteOnly?: boolean
  /** Upper bound on changed lines to run token attribution on; excess lines still appear with empty rules. */
  readonly maxAttributedLines?: number
}

const WHERE_ANCHOR_RE = /\bWHERE\s+(1\s*=\s*1|TRUE)\b/i
const HAVING_ANCHOR_RE = /\bHAVING\s+(1\s*=\s*1|TRUE)\b/i
const QUALIFY_ANCHOR_RE = /\bQUALIFY\s+(1\s*=\s*1|TRUE)\b/i
const BEGIN_END_RE = /\b(BEGIN|END)\b/i
const BEGIN_END_GLOBAL_RE = /\b(BEGIN|END)\b/gi

function buildRemovedLineMeta(raw: string, dialect: SqlFormatDialect, precomputedClean?: string): RemovedLineMeta {
  const trim = raw.trim()
  const trimStart = raw.trimStart()
  const clean = precomputedClean ?? tokenizeSqlForAttribution(raw, dialect).clean
  return {
    raw,
    trim,
    trimStart,
    clean,
    beginEndCount: (clean.match(BEGIN_END_GLOBAL_RE) ?? []).length,
    hasWhereAnchor: WHERE_ANCHOR_RE.test(clean),
    hasHavingAnchor: HAVING_ANCHOR_RE.test(clean),
    hasQualifyAnchor: QUALIFY_ANCHOR_RE.test(clean),
    startsWithBeginEnd: /^(BEGIN|END;?)\b/i.test(trim),
    startsWithComma: trim.startsWith(','),
    endsWithComma: trim.endsWith(','),
    hasInnerJoin: /\bINNER\s+JOIN\b/i.test(trim),
    hasTopParens: /\bTOP\s*\(/i.test(trim),
    hasNolockWith: /\bWITH\s*\(\s*NOLOCK\s*\)/i.test(trim),
    hasLtGt: trim.includes('<>'),
    hasBangEq: trim.includes('!='),
    endsWithSemi: trim.endsWith(';'),
    startsWithSemiWith: /^;WITH\b/i.test(trim),
    hasAs: /\bAS\b/i.test(trim),
    hasBracket: trim.includes('['),
    hasBacktick: trim.includes('`'),
    startsWithHash: trim.startsWith('#'),
    hasSingleQuote: trim.includes("'"),
    hasDoubleQuote: trim.includes('"'),
    hasBqCanonicalType: /\b(INT64|BOOL|NUMERIC|BIGNUMERIC)\b/i.test(trim)
  }
}

function indexRemovedBlockTokens(removedBlockText: string, dialect: SqlFormatDialect): RemovedBlockTokenIndex {
  const { tokens, clean } = tokenizeSqlForAttribution(removedBlockText, dialect)
  const qualifiedPairs = new Set<string>()
  const unqualifiedTables = new Set<string>()
  const tableFollowTokens = new Map<string, Set<string>>()
  const unqualifiedWords = new Set<string>()
  const wordRawCases = new Map<string, Set<string>>()
  let hasStar = false

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    const prev = i > 0 ? tokens[i - 1] : undefined
    const next = i + 1 < tokens.length ? tokens[i + 1] : undefined
    if (tok.kind === 'star') hasStar = true
    if (tok.kind === 'word' || tok.kind === 'quoted') {
      if (tok.kind === 'word') {
        let cases = wordRawCases.get(tok.lower)
        if (!cases) { cases = new Set(); wordRawCases.set(tok.lower, cases) }
        cases.add(tok.raw)
      }
      if (prev?.kind === 'dot' && i >= 2) {
        const qual = tokens[i - 2]!
        if (qual.kind === 'word' || qual.kind === 'quoted') {
          qualifiedPairs.add(`${qual.lower}.${tok.lower}`)
        }
      } else if (next?.kind !== 'dot') {
        unqualifiedWords.add(tok.lower)
      }
      // Track table references right after FROM/JOIN/INTO/UPDATE/MERGE
      if (prev?.kind === 'word' && TABLE_INTRO_WORDS.has(prev.lower)) {
        if (next?.kind === 'dot' && i + 2 < tokens.length) {
          const tbl = tokens[i + 2]!
          if (tbl.kind === 'word' || tbl.kind === 'quoted') {
            let follows = tableFollowTokens.get(tbl.lower)
            if (!follows) { follows = new Set(); tableFollowTokens.set(tbl.lower, follows) }
            const afterTbl = tokens[i + 3]
            const afterAs = afterTbl?.kind === 'word' && afterTbl.lower === 'as' ? tokens[i + 4] : afterTbl
            if (afterAs && (afterAs.kind === 'word' || afterAs.kind === 'quoted') && !CLAUSE_STOP_WORDS.has(afterAs.lower)) {
              follows.add(afterAs.lower)
            }
          }
        } else {
          unqualifiedTables.add(tok.lower)
          let follows = tableFollowTokens.get(tok.lower)
          if (!follows) { follows = new Set(); tableFollowTokens.set(tok.lower, follows) }
          const afterAs = next?.kind === 'word' && next.lower === 'as' ? tokens[i + 2] : next
          if (afterAs && (afterAs.kind === 'word' || afterAs.kind === 'quoted') && !CLAUSE_STOP_WORDS.has(afterAs.lower)) {
            follows.add(afterAs.lower)
          }
        }
      }
    }
    if (tok.kind === 'star' && prev?.kind === 'dot' && i >= 2) {
      const qual = tokens[i - 2]!
      if (qual.kind === 'word' || qual.kind === 'quoted') {
        qualifiedPairs.add(`${qual.lower}.*`)
      }
    }
  }
  return {
    clean,
    tokens,
    qualifiedPairs,
    unqualifiedTables,
    tableFollowTokens,
    unqualifiedWords,
    hasStar,
    wordRawCases,
    hasWhereAnchor: WHERE_ANCHOR_RE.test(clean),
    hasHavingAnchor: HAVING_ANCHOR_RE.test(clean),
    hasQualifyAnchor: QUALIFY_ANCHOR_RE.test(clean)
  }
}

function attributeLineChange(
  removedMeta: RemovedLineMeta | undefined,
  addedText: string,
  options: SqlFormatStyleOptions,
  dialect: SqlFormatDialect,
  enabledClasses?: EnabledStyleClasses,
  removedBlock?: RemovedBlockTokenIndex,
  rewriteOnly = false
): SqlFormatRuleKey[] {
  const reasons = new Set<SqlFormatRuleKey>()
  const addedTrim = addedText.trim()
  const casingEnabled = enabledClasses ? enabledClasses.casing : true
  const rewriteEnabled = enabledClasses ? enabledClasses.rewrite : true
  const kwCase = resolveDialectValue(options.kwCase, dialect)
  const typeCase = resolveDialectValue(options.typeCase, dialect)
  const fnCase = resolveDialectValue(options.fnCase, dialect)

  const whereAnchorOpt = resolveDialectValue(options.whereAnchor, dialect)
  const havingAnchorOpt = resolveDialectValue(options.havingAnchor, dialect)
  const qualifyAnchorActive = dialect === 'bigquery' && options.qualifyAnchor !== 'preserve'
  const forceBeginEndActive = dialect === 'tsql' && options.forceBeginEnd !== 'preserve'
  const qualifySchemaActive = resolveDialectValue(options.qualifyDefaultSchema, dialect) !== 'preserve'
  const qualifyColsActive = resolveDialectValue(options.qualifyColumns, dialect) !== 'preserve'
  const autoAliasActive = resolveDialectValue(options.autoGenAliases, dialect) !== 'preserve'
  const identCaseActive = resolveDialectValue(options.identCase, dialect) !== 'preserve'

  const needsAddedLex = rewriteEnabled
    ? (whereAnchorOpt !== 'preserve'
      || havingAnchorOpt !== 'preserve'
      || qualifyAnchorActive
      || forceBeginEndActive
      || (removedBlock !== undefined && (qualifySchemaActive || qualifyColsActive || autoAliasActive || identCaseActive)))
    : !enabledClasses

  const addedLex = needsAddedLex ? tokenizeSqlForAttribution(addedText, dialect) : undefined
  const blockHasWhereAnchor = removedBlock ? removedBlock.hasWhereAnchor : (removedMeta?.hasWhereAnchor ?? false)
  const blockHasHavingAnchor = removedBlock ? removedBlock.hasHavingAnchor : (removedMeta?.hasHavingAnchor ?? false)
  const blockHasQualifyAnchor = removedBlock ? removedBlock.hasQualifyAnchor : (removedMeta?.hasQualifyAnchor ?? false)

  if (rewriteEnabled) {
    if (whereAnchorOpt !== 'preserve' && addedLex) {
      const addedHas = WHERE_ANCHOR_RE.test(addedLex.clean)
      if ((addedHas && !blockHasWhereAnchor)
        || (!addedHas && blockHasWhereAnchor && (/\bWHERE\b/i.test(addedLex.clean) || (removedMeta?.hasWhereAnchor ?? false)))) {
        reasons.add('whereAnchor')
      }
    }
    if (havingAnchorOpt !== 'preserve' && addedLex) {
      const addedHas = HAVING_ANCHOR_RE.test(addedLex.clean)
      if ((addedHas && !blockHasHavingAnchor)
        || (!addedHas && blockHasHavingAnchor && (/\bHAVING\b/i.test(addedLex.clean) || (removedMeta?.hasHavingAnchor ?? false)))) {
        reasons.add('havingAnchor')
      }
    }
    if (qualifyAnchorActive && addedLex) {
      const addedHas = QUALIFY_ANCHOR_RE.test(addedLex.clean)
      if ((addedHas && !blockHasQualifyAnchor)
        || (!addedHas && blockHasQualifyAnchor && (/\bQUALIFY\b/i.test(addedLex.clean) || (removedMeta?.hasQualifyAnchor ?? false)))) {
        reasons.add('qualifyAnchor')
      }
    }
    if (forceBeginEndActive && addedLex) {
      const addedBeCount = (addedLex.clean.match(BEGIN_END_GLOBAL_RE) ?? []).length
      if (addedBeCount !== (removedMeta?.beginEndCount ?? 0)) {
        reasons.add('forceBeginEnd')
      }
    }

    if (removedBlock && addedLex && (qualifySchemaActive || qualifyColsActive || autoAliasActive || identCaseActive)) {
      const toks = addedLex.tokens
      for (let i = 0; i < toks.length; i++) {
        const tok = toks[i]!
        const prev = i > 0 ? toks[i - 1] : undefined
        const next = i + 1 < toks.length ? toks[i + 1] : undefined

        // Detect newly inserted `qual.name` or `qual.*`
        if (tok.kind === 'dot' && prev && next && (prev.kind === 'word' || prev.kind === 'quoted')) {
          const beforeQual = i >= 2 ? toks[i - 2] : undefined
          if (next.kind === 'word' || next.kind === 'quoted') {
            const pairKey = `${prev.lower}.${next.lower}`
            if (!removedBlock.qualifiedPairs.has(pairKey)) {
              const afterTableIntro = beforeQual?.kind === 'word' && TABLE_INTRO_WORDS.has(beforeQual.lower)
              if (qualifySchemaActive && (afterTableIntro || removedBlock.unqualifiedTables.has(next.lower))) {
                reasons.add('qualifyDefaultSchema')
              } else if (qualifyColsActive && !afterTableIntro && removedBlock.unqualifiedWords.has(next.lower)) {
                reasons.add('qualifyColumns')
              }
            }
          } else if (next.kind === 'star' && qualifyColsActive) {
            const pairKey = `${prev.lower}.*`
            if (!removedBlock.qualifiedPairs.has(pairKey) && removedBlock.hasStar) {
              reasons.add('qualifyColumns')
            }
          }
        }

        // Detect newly inserted table alias after FROM / JOIN
        if (autoAliasActive && tok.kind === 'word' && (tok.lower === 'from' || tok.lower === 'join')) {
          let tblIdx = i + 1
          while (tblIdx + 2 < toks.length && toks[tblIdx + 1]?.kind === 'dot') tblIdx += 2
          const tblTok = toks[tblIdx]
          if (tblTok && (tblTok.kind === 'word' || tblTok.kind === 'quoted')) {
            const afterTbl = toks[tblIdx + 1]
            const aliasTok = afterTbl?.kind === 'word' && afterTbl.lower === 'as' ? toks[tblIdx + 2] : afterTbl
            if (aliasTok && (aliasTok.kind === 'word' || aliasTok.kind === 'quoted') && !CLAUSE_STOP_WORDS.has(aliasTok.lower)) {
              const existingFollows = removedBlock.tableFollowTokens.get(tblTok.lower)
              if (existingFollows && !existingFollows.has(aliasTok.lower)) {
                reasons.add('autoGenAliases')
              }
            }
          }
        }

        // Detect identifier casing rewrite on non-keyword, non-type, non-function unquoted words
        if (identCaseActive && tok.kind === 'word' && next?.kind !== 'lparen' && !NON_IDENT_CASE_WORDS.has(tok.lower)) {
          const prevCases = removedBlock.wordRawCases.get(tok.lower)
          if (prevCases && !prevCases.has(tok.raw)) {
            reasons.add('identCase')
          }
        }
      }
    }
  } else if (!enabledClasses && addedLex) {
    // Still attribute visible anchor/BEGIN-END additions in preview when enabledClasses is omitted.
    if (WHERE_ANCHOR_RE.test(addedLex.clean) && !blockHasWhereAnchor) {
      reasons.add('whereAnchor')
    }
    if (HAVING_ANCHOR_RE.test(addedLex.clean) && !blockHasHavingAnchor) {
      reasons.add('havingAnchor')
    }
    if (QUALIFY_ANCHOR_RE.test(addedLex.clean) && !blockHasQualifyAnchor) {
      reasons.add('qualifyAnchor')
    }
    if (dialect === 'tsql' && /^(BEGIN|END;?)\b/i.test(addedTrim) && !(removedMeta?.startsWithBeginEnd ?? false)) {
      reasons.add('forceBeginEnd')
    }
  }

  if (rewriteOnly) return [...reasons]

  if (addedTrim.startsWith(',') && !(removedMeta?.startsWithComma ?? false)) {
    reasons.add('commaPos')
  } else if (addedTrim.endsWith(',') && !(removedMeta?.endsWithComma ?? false)) {
    reasons.add(dialect === 'bigquery' && options.bqTrailingComma === 'add' ? 'bqTrailingComma' : 'commaPos')
  }
  if (/^(AND|OR)\b/i.test(addedTrim) || /\b(AND|OR)$/i.test(addedTrim)) {
    reasons.add('boolPos')
  }
  if (/\bINNER\s+JOIN\b/i.test(addedTrim) && !(removedMeta?.hasInnerJoin ?? false)) {
    reasons.add('joinInner')
  }
  if (/\bTOP\s*\(/i.test(addedTrim) && !(removedMeta?.hasTopParens ?? false)) {
    reasons.add('topParens')
  }
  if (/\bWITH\s*\(\s*NOLOCK\s*\)/i.test(addedTrim) && !(removedMeta?.hasNolockWith ?? false)) {
    reasons.add('nolockWith')
  }
  if (addedTrim.includes('<>') && (removedMeta?.hasBangEq ?? false)) {
    reasons.add('inequalityOp')
  } else if (addedTrim.includes('!=') && (removedMeta?.hasLtGt ?? false)) {
    reasons.add('inequalityOp')
  }
  if (addedTrim.endsWith(';') && !(removedMeta?.endsWithSemi ?? false)) {
    reasons.add('semicolons')
  }
  if (/^;WITH\b/i.test(addedTrim) && !(removedMeta?.startsWithSemiWith ?? false)) {
    reasons.add('semicolonWith')
  }
  if (/\bAS\b/i.test(addedTrim) && !(removedMeta?.hasAs ?? false)) {
    reasons.add(/\b(FROM|JOIN)\b/i.test(addedTrim) ? 'tableAliasAs' : 'colAliasAs')
  }
  if (dialect === 'tsql' && addedTrim.includes('[') && !(removedMeta?.hasBracket ?? false)) {
    reasons.add('sqlBrackets')
  }
  if (dialect === 'bigquery' && addedTrim.includes('`') !== (removedMeta?.hasBacktick ?? false)) {
    reasons.add('bqBackticks')
  }
  if (dialect === 'bigquery' && addedTrim.startsWith('--') && (removedMeta?.startsWithHash ?? false)) {
    reasons.add('bqHashComments')
  }
  if (dialect === 'bigquery' && options.bqStringQuotes !== 'preserve' && (addedTrim.includes("'") !== (removedMeta?.hasSingleQuote ?? false) || addedTrim.includes('"') !== (removedMeta?.hasDoubleQuote ?? false))) {
    reasons.add('bqStringQuotes')
  }
  if (dialect === 'bigquery' && options.bqTypeAliases === 'canonical' && /\b(INT64|BOOL|NUMERIC|BIGNUMERIC)\b/i.test(addedTrim) && !(removedMeta?.hasBqCanonicalType ?? false)) {
    reasons.add('bqTypeAliases')
  }
  if (/^\s*(SELECT|FROM|WHERE|JOIN|GROUP BY|ORDER BY|HAVING|QUALIFY|LIMIT)\b/i.test(addedText)) {
    const align = resolveDialectValue(options.clauseAlign, dialect)
    if (align === 'river' || align === 'riverIndent') reasons.add('clauseAlign')
  }
  if (removedMeta && removedMeta.trim.length > 0 && addedTrim !== removedMeta.trim) {
    const addedNoWs = addedTrim.replace(/\s+/g, '')
    const removedNoWs = (removedMeta.noWs ??= removedMeta.trim.replace(/\s+/g, ''))
    if (addedNoWs === removedNoWs) {
      if (/[=<>!+\-*/]/.test(addedTrim)) reasons.add('opSpacing')
      else if (addedTrim.includes(',')) reasons.add('commaSpacing')
    }
    if (casingEnabled && addedTrim.length === removedMeta.trim.length) {
      const removedLower = (removedMeta.lower ??= removedMeta.trim.toLowerCase())
      if (addedTrim.toLowerCase() === removedLower) {
        if (typeCase !== 'preserve' && /\b(int|bigint|decimal|numeric|varchar|nvarchar|int64|string|bool|date|timestamp)\b/i.test(addedTrim)) {
          reasons.add('typeCase')
        }
        if (fnCase !== 'preserve' && /\b[A-Za-z_][A-Za-z0-9_]*\s*\(/.test(addedTrim)) {
          reasons.add('fnCase')
        }
        if (kwCase !== 'preserve') {
          reasons.add('kwCase')
        }
      }
    }
  }
  if (removedMeta !== undefined && addedText !== removedMeta.raw && addedText.trimStart() === removedMeta.trimStart) {
    reasons.add('indentSize')
  }
  if (reasons.size === 0) {
    if (casingEnabled && kwCase !== 'preserve' && /\b(SELECT|FROM|WHERE|JOIN|GROUP|ORDER|CASE|WITH)\b/i.test(addedTrim)) {
      reasons.add('kwCase')
    } else {
      reasons.add('colLayout')
    }
  }
  return [...reasons]
}

function attributeRemovedLineRewrite(
  removedMeta: RemovedLineMeta,
  addedFlags: AddedBlockRemoveFlags,
  options: SqlFormatStyleOptions,
  dialect: SqlFormatDialect,
  enabledClasses?: EnabledStyleClasses
): SqlFormatRuleKey[] {
  if (enabledClasses && !enabledClasses.rewrite) return []
  const reasons: SqlFormatRuleKey[] = []
  if (dialect === 'tsql' && options.forceBeginEnd === 'removeRedundant' && removedMeta.beginEndCount > 0 && !addedFlags.hasBeginEnd) {
    reasons.push('forceBeginEnd')
  }
  if (resolveDialectValue(options.whereAnchor, dialect) === 'removeExisting' && removedMeta.hasWhereAnchor && !addedFlags.hasWhereAnchor) {
    reasons.push('whereAnchor')
  }
  if (resolveDialectValue(options.havingAnchor, dialect) === 'removeExisting' && removedMeta.hasHavingAnchor && !addedFlags.hasHavingAnchor) {
    reasons.push('havingAnchor')
  }
  if (dialect === 'bigquery' && options.qualifyAnchor === 'removeExisting' && removedMeta.hasQualifyAnchor && !addedFlags.hasQualifyAnchor) {
    reasons.push('qualifyAnchor')
  }
  return reasons
}

/**
 * Computes a linear-space Myers + Patience/Histogram line diff between source SQL and formatted SQL, attributing every
 * changed line to the specific formatting rule(s) responsible ("why did this line change?").
 * Tokenization and metadata for deleted lines are cached once per line index so 1-line-to-N-lines diffs stay linear.
 */
export function buildAttributedDiff(
  sourceSql: string,
  formattedSql: string,
  options: SqlFormatStyleOptions,
  dialect: SqlFormatDialect,
  _report?: FormatSqlResult['report'],
  enabledClasses?: EnabledStyleClasses,
  limits?: BuildAttributedDiffOptions
): AttributedDiffLine[] {
  const oldLines = sourceSql.replace(/\r\n|\r/g, '\n').split('\n')
  const newLines = formattedSql.replace(/\r\n|\r/g, '\n').split('\n')
  const ops = diffLines(oldLines, newLines)

  const maxRows = limits?.maxRows
  const rewriteOnly = limits?.rewriteOnly === true
  const maxAttributedLines = limits?.maxAttributedLines
  const rewriteEnabled = enabledClasses ? enabledClasses.rewrite : true
  const needsRemovedBlock = !enabledClasses || (rewriteEnabled && (
    resolveDialectValue(options.whereAnchor, dialect) !== 'preserve'
    || resolveDialectValue(options.havingAnchor, dialect) !== 'preserve'
    || (dialect === 'bigquery' && options.qualifyAnchor !== 'preserve')
    || resolveDialectValue(options.qualifyDefaultSchema, dialect) !== 'preserve'
    || resolveDialectValue(options.qualifyColumns, dialect) !== 'preserve'
    || resolveDialectValue(options.autoGenAliases, dialect) !== 'preserve'
    || resolveDialectValue(options.identCase, dialect) !== 'preserve'
  ))
  const needsRemoveRewriteCheck = rewriteEnabled && (
    (dialect === 'tsql' && options.forceBeginEnd === 'removeRedundant')
    || resolveDialectValue(options.whereAnchor, dialect) === 'removeExisting'
    || resolveDialectValue(options.havingAnchor, dialect) === 'removeExisting'
    || (dialect === 'bigquery' && options.qualifyAnchor === 'removeExisting')
  )
  const emptyAddedFlags: AddedBlockRemoveFlags = {
    hasBeginEnd: false,
    hasWhereAnchor: false,
    hasHavingAnchor: false,
    hasQualifyAnchor: false
  }
  const removedMetaCache = new Map<number, RemovedLineMeta>()
  const getRemovedMeta = (leftIndex: number, precomputedClean?: string): RemovedLineMeta => {
    let cached = removedMetaCache.get(leftIndex)
    if (!cached) {
      cached = buildRemovedLineMeta(oldLines[leftIndex]!, dialect, precomputedClean)
      removedMetaCache.set(leftIndex, cached)
    }
    return cached
  }

  const diff: AttributedDiffLine[] = []
  let attributedLines = 0
  let idx = 0
  while (idx < ops.length) {
    if (maxRows !== undefined && diff.length >= maxRows) break
    const op = ops[idx]!
    if (op.kind === 'equal') {
      diff.push({
        kind: 'same',
        oldLine: op.leftIndex + 1,
        newLine: op.rightIndex + 1,
        text: newLines[op.rightIndex]!,
        attributedRules: []
      })
      idx++
      continue
    }
    // Group contiguous delete+insert hunks so deletes precede inserts and inserts can pair against their deleted lines.
    const deletes: number[] = []
    const inserts: number[] = []
    while (idx < ops.length && ops[idx]!.kind !== 'equal') {
      const cur = ops[idx++]!
      if (cur.kind === 'delete') deletes.push(cur.leftIndex)
      else inserts.push(cur.rightIndex)
    }

    const canAttributeThisHunk = maxAttributedLines === undefined || attributedLines < maxAttributedLines
    const removedBlock = canAttributeThisHunk && needsRemovedBlock && deletes.length > 0
      ? indexRemovedBlockTokens(deletes.map(i => oldLines[i]!).join('\n'), dialect)
      : undefined
    const singleDeleteClean = deletes.length === 1 && removedBlock ? removedBlock.clean : undefined

    let addedFlags = emptyAddedFlags
    if (canAttributeThisHunk && needsRemoveRewriteCheck && deletes.length > 0 && inserts.length > 0) {
      const addedBlockClean = tokenizeSqlForAttribution(inserts.map(i => newLines[i]!).join('\n'), dialect).clean
      addedFlags = {
        hasBeginEnd: BEGIN_END_RE.test(addedBlockClean),
        hasWhereAnchor: WHERE_ANCHOR_RE.test(addedBlockClean),
        hasHavingAnchor: HAVING_ANCHOR_RE.test(addedBlockClean),
        hasQualifyAnchor: QUALIFY_ANCHOR_RE.test(addedBlockClean)
      }
    }

    for (const leftIndex of deletes) {
      if (maxRows !== undefined && diff.length >= maxRows) break
      const text = oldLines[leftIndex]!
      let attributedRules: SqlFormatRuleKey[] = []
      if (needsRemoveRewriteCheck && (maxAttributedLines === undefined || attributedLines < maxAttributedLines)) {
        attributedLines++
        const meta = getRemovedMeta(leftIndex, leftIndex === deletes[0] ? singleDeleteClean : undefined)
        attributedRules = attributeRemovedLineRewrite(meta, addedFlags, options, dialect, enabledClasses)
      }
      diff.push({
        kind: 'removed',
        oldLine: leftIndex + 1,
        text,
        attributedRules
      })
    }
    for (let k = 0; k < inserts.length; k++) {
      if (maxRows !== undefined && diff.length >= maxRows) break
      const rightIndex = inserts[k]!
      const text = newLines[rightIndex]!
      let attributedRules: SqlFormatRuleKey[] = []
      if (maxAttributedLines === undefined || attributedLines < maxAttributedLines) {
        attributedLines++
        const pairedDeleteIdx = deletes.length > 0 ? deletes[Math.min(k, deletes.length - 1)]! : undefined
        const pairedMeta = pairedDeleteIdx !== undefined
          ? getRemovedMeta(pairedDeleteIdx, pairedDeleteIdx === deletes[0] ? singleDeleteClean : undefined)
          : undefined
        attributedRules = attributeLineChange(pairedMeta, text, options, dialect, enabledClasses, removedBlock, rewriteOnly)
      }
      diff.push({
        kind: 'added',
        newLine: rightIndex + 1,
        text,
        attributedRules
      })
    }
  }
  return diff
}

/** Finds 1-based preview line numbers affected by hovering a specific rule key. */
export function previewLinesMatchingRule(formattedSql: string, ruleKey: SqlFormatRuleKey | null): ReadonlySet<number> {
  if (!ruleKey) return new Set()
  const ui = FORMAT_RULE_UI_BY_KEY[ruleKey]
  if (!ui) return new Set()
  const lines = formattedSql.replace(/\r\n|\r/g, '\n').split('\n')
  const matched = new Set<number>()
  lines.forEach((line, idx) => {
    if (ui.previewPatterns.some(pattern => pattern.test(line))) matched.add(idx + 1)
  })
  return matched
}

/** Count of noteworthy issues/events in a Formatting Report for the `Report · N issues` chip. */
export function formattingReportBadgeCount(report: FormatSqlResult['report'] | undefined): number {
  if (!report) return 0
  return (report.aborted ? 1 : 0)
    + (!report.verified ? 1 : 0)
    + (!report.idempotent ? 1 : 0)
    + report.conflicts.length
    + report.inactiveRules.length
    + report.ambiguousColumns.length
    + report.skippedSpans.length
    + (report.linesOverWidth > 0 ? 1 : 0)
}

export const STYLE_CLASS_BADGES: Readonly<Record<StyleClass, { readonly short: string; readonly label: string }>> = {
  layout: { short: 'L', label: 'Layout' },
  casing: { short: 'C', label: 'Casing' },
  normalize: { short: 'N', label: 'Normalize' },
  rewrite: { short: 'R', label: 'Rewrite' }
}
