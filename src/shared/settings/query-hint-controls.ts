import type { QueryHintId } from '../query-hints/catalog'

export const hintPrefix = 'textEditor.queryHints'
export const toggle = (label: string, initial = true) => ({ label, type: 'boolean', default: initial } as const)
export const range = (label: string, min: number, max: number, initial: number, unit?: string) =>
  ({ label, type: 'integer', min, max, default: initial, unit } as const)
export function choice<const V extends Record<string, string>>(label: string, options: V, initial: NoInfer<keyof V & string>) {
  const values = Object.entries(options).map(([value, label]) => ({ value: value as keyof V & string, label }))
  return { label, type: 'enum', values, default: initial } as const
}

const qualification = choice('Name qualification', { short: 'Short', alias: 'Include alias', full: 'Fully qualified' }, 'short')
const maxHops = range('Maximum hops', 1, 16, 5)
const typeDetail = toggle('Show types')
const countDetail = toggle('Include details')
const sources = {
  qualification: { ...qualification, default: 'alias' as const }, firstOnly: toggle('First occurrence only'),
  tables: toggle('Tables'), views: toggle('Views'), routines: toggle('Routines')
}
const tempSites = { tableVariables: toggle('Include SQL Server table variables'), atUses: toggle('Show at uses', false), atDeclaration: toggle('Show at declaration') }
const tempReferences = { ...tempSites, countBy: choice('Count by', { statement: 'Statements', reference: 'References' }, 'statement') }
const starSites = { bare: toggle('Unqualified wildcards'), qualified: toggle('Qualified wildcards') }
const conversionSites = {
  predicates: toggle('Predicates'), joins: toggle('Joins'), writes: toggle('Writes'), expressions: toggle('Expressions'),
  sets: toggle('Set operations'), columnOnly: toggle('Only on columns', false)
}
const routines = { procedures: toggle('Procedures'), udfs: toggle('User-defined functions'), builtIns: toggle('Built-in functions') }
const includeBatch = toggle('Include whole-run summaries', false)
const job = { showJobId: toggle('Show job ID', false), children: toggle('Include verified child jobs') }
const estimate = { thresholdOnly: toggle('Only above the warning threshold', false), incomplete: toggle('Include incomplete estimates') }
const review = choice('Scope preview', { compact: 'Compact', detailed: 'Expanded' }, 'detailed')

// Keep shared control definitions small. Every occurrence becomes a separately stored key for its hint.
export const hintControls = {
  outputType: {
    direct: toggle('Direct columns'), computed: toggle('Computed expressions'), casts: toggle('Explicit casts'),
    literals: toggle('Literals'), aggregates: toggle('Aggregates'), windows: toggle('Window functions'), ctes: toggle('CTE outputs'),
    numericFacets: toggle('Show precision and scale'), length: toggle('Show length'),
    casing: choice('Type casing', { dialect: 'Dialect default', upper: 'Uppercase', lower: 'Lowercase' }, 'dialect'),
    depth: range('Nested type depth', 0, 8, 2)
  },
  nullability: {
    states: choice('Which states to show', { nullable: 'All nullable', changed: 'Changed only', both: 'Both states' }, 'nullable'),
    style: choice('Label style', { words: 'Words', symbol: 'Compact symbol' }, 'words'),
    origin: toggle('Include source nullability')
  },
  insertTarget: {
    rows: choice('VALUES rows', { first: 'First row', all: 'All rows' }, 'first'),
    qualification: choice('Name qualification', { short: 'Column', alias: 'Table and column', full: 'Full target path' }, 'short'),
    skipIdentical: toggle('Hide matching names', false),
    implicit: toggle('Include omitted target lists'),
    targetType: toggle('Show target type', false), ordinal: toggle('Show target number', false)
  },
  implicitConversion: {
    ...conversionSites, widening: toggle('Widening conversions'), lossy: toggle('Potentially lossy conversions')
  },
  narrowing: {
    ...conversionSites, width: toggle('Width changes'), precision: toggle('Precision changes'), scale: toggle('Scale changes'),
    encoding: toggle('Encoding changes'), explicitCasts: toggle('Include explicit casts', false), units: toggle('Show units'),
    certain: toggle('Include proven overflow'), potential: toggle('Include possible loss')
  },
  lineage: {
    source: choice('Source level', { nearest: 'Nearest', base: 'Base' }, 'base'), qualification,
    aliasesOnly: toggle('Only for aliases', false), maxHops, maxSources: range('Maximum sources', 1, 32, 3),
    summarize: toggle('Summarize multiple sources')
  },
  ordinal: {
    orderBy: toggle('ORDER BY'), groupBy: toggle('GoogleSQL GROUP BY'),
    expression: choice('Display', { alias: 'Prefer alias', expression: 'Source expression' }, 'alias'),
    maxLength: range('Maximum expression length', 8, 256, 48)
  },
  argument: { ...routines, literalsOnly: toggle('Literals only', false), skipIdentical: toggle('Hide matching names'), typeDetail, modeDetail: toggle('Show input and output mode') },
  starCount: { ...starSites, duplicates: toggle('Indicate duplicate names') },
  starPreview: {
    ...starSites, maxColumns: range('Columns in preview', 1, 200, 12), typeDetail,
    duplicates: toggle('Indicate duplicate names'), hover: toggle('Preview on hover', false)
  },
  starAction: starSites,
  relationship: {
    keyName: toggle('Show key name'), direction: toggle('Show direction'), pairs: toggle('Show column pairs', false),
    multiplicity: toggle('Show declared multiplicity'), unenforced: toggle('Include unenforced keys')
  },
  partialKey: {
    missing: choice('Display', { names: 'Missing column names', count: 'Matched column count' }, 'names'),
    predicate: toggle('Offer predicate preview'), declared: toggle('Include declared-only keys')
  },
  setMapping: {
    first: toggle('First branch', false), later: toggle('Later branches'), positions: toggle('Positional mapping'),
    byName: toggle('Name-based mapping'), typeDetail, mismatchesOnly: toggle('Only mismatches', false),
    union: toggle('UNION'), intersect: toggle('INTERSECT'), except: toggle('EXCEPT')
  },
  trace: {
    trigger: choice('Activation', { caret: 'Caret', selection: 'Selection', command: 'Command' }, 'caret'),
    direction: choice('Direction', { both: 'Both', inputs: 'Inputs', outputs: 'Outputs' }, 'both'),
    maxHops, siblings: toggle('Include sibling branches'), style: choice('Highlight', { background: 'Background', outline: 'Outline', underline: 'Underline' }, 'background'),
    pin: toggle('Pin until edit', false), navigation: toggle('Offer next and previous hop')
  },
  run: {
    label: choice('Action label', { short: 'Run', statement: 'Run this statement', kind: 'Include statement kind' }, 'statement'),
    readsOnly: toggle('Only verified reads'), review
  },
  describeSchema: { inline: toggle('Use verified output facts inline', false) },
  lastRun: { relative: toggle('Relative time'), includeBatch },
  duration: { unit: choice('Units', { auto: 'Automatic', ms: 'Milliseconds', seconds: 'Seconds' }, 'auto'), includeBatch },
  rowCount: { returned: toggle('Rows returned'), affected: toggle('Rows affected'), truncated: toggle('Include truncated results'), includeBatch },
  viewResults: { truncated: toggle('Include truncated results'), includeBatch },
  viewHistory: { includeBatch },
  viewPlan: { ...job, kind: choice('SQL Server plans', { both: 'Both', actual: 'Actual', estimated: 'Estimated' }, 'both') },
  viewJob: job,
  cteColumns: { countDetail },
  cteReferences: { list: toggle('Offer reference list') },
  cteSchema: { typeDetail },
  ctePreview: { rows: range('Maximum rows', 1, 1000, 100), review },
  tempColumns: { ...tempSites, countDetail },
  tempReads: tempReferences,
  tempWrites: tempReferences,
  tempSchema: { ...tempSites, typeDetail },
  objectKind: sources,
  objectColumns: { ...sources, countDetail },
  objectIndexes: { qualification: sources.qualification, firstOnly: sources.firstOnly, tables: sources.tables, views: sources.views, countDetail },
  objectPeek: sources,
  scanBytes: { ...estimate, unit: choice('Units', { auto: 'Automatic', bytes: 'Bytes', mib: 'MiB', gib: 'GiB', tib: 'TiB' }, 'auto') },
  scanCost: estimate,
  estimateDetails: estimate
} satisfies Record<QueryHintId, object>
