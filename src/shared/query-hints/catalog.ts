import { bothProviders, type ProviderId } from '../providers'

interface QueryHintDescriptor {
  readonly label: string
  /** Sentence case in Options, beside the full field names and the hint picker. */
  readonly heading: string
  readonly sample: string
  readonly surface: 'inline' | 'statement'
  readonly providers: readonly ProviderId[]
  readonly defaultMode: 'inherit' | 'onDemand'
  /** The topic preset that promotes this hint to Current statement. Other topic presets leave it On demand. */
  readonly topic: 'reviewImports' | 'exploreSchema' | 'reviewExecution' | null
}

const inline = { surface: 'inline', providers: bothProviders, defaultMode: 'inherit' } as const
const statement = { surface: 'statement', providers: bothProviders, defaultMode: 'inherit' } as const
const explicit = { ...statement, defaultMode: 'onDemand', topic: null } as const
const bigQueryOnly = ['bigquery'] as const
const sqlServerOnly = ['sqlserver'] as const

/** Stable IDs and planned engine support. An entry alone never enables a hint. */
export const queryHintCatalog = {
  outputType: { ...inline, topic: 'exploreSchema', label: 'Output Type', heading: 'Output type', sample: 'tinyint' },
  nullability: { ...inline, topic: 'exploreSchema', label: 'Nullability', heading: 'Nullability', sample: 'nullable' },
  insertTarget: { ...inline, topic: 'reviewImports', label: 'INSERT Destination', heading: 'INSERT destination', sample: '→ INSERT FirstName' },
  implicitConversion: { ...inline, topic: 'reviewImports', label: 'Implicit Conversion', heading: 'Implicit conversion', sample: 'Implicit predicate · varchar(12) → int' },
  narrowing: { ...inline, topic: 'reviewImports', label: 'Narrowing Risk', heading: 'Narrowing risk', sample: 'Width risk · varchar(128) → varchar(64) · bytes' },
  lineage: { ...inline, topic: 'exploreSchema', label: 'Column Source', heading: 'Column source', sample: '← Orders.Total' },
  ordinal: { ...inline, topic: null, label: 'Ordinal Column References', heading: 'Ordinal column references', sample: 'Revenue' },
  argument: { ...inline, topic: 'exploreSchema', label: 'Positional Argument Names', heading: 'Positional argument names', sample: 'length' },
  starCount: { ...inline, topic: 'exploreSchema', label: 'Wildcard Column Count', heading: 'Wildcard column count', sample: '24 columns' },
  starPreview: { ...inline, topic: 'exploreSchema', label: 'Wildcard Column List', heading: 'Wildcard column list', sample: 'Preview Columns' },
  starAction: { ...inline, topic: 'exploreSchema', label: 'Expand Wildcard', heading: 'Expand wildcard', sample: 'Expand * · 24 columns' },
  relationship: { ...inline, topic: 'exploreSchema', label: 'Join Relationship', heading: 'Join relationship', sample: 'Enforced FK · FK_Sales · o → c · Unique target' },
  partialKey: { ...inline, topic: 'exploreSchema', label: 'Partial Composite Key', heading: 'Partial composite key', sample: 'FK also uses TenantId' },
  setMapping: { ...inline, topic: 'reviewImports', label: 'Set Operation Mapping', heading: 'Set operation mapping', sample: 'UNION #1 → CustomerId' },
  trace: { ...inline, topic: 'reviewImports', label: 'Trace Column References', heading: 'Trace column references', sample: 'Orders.Total → Revenue' },

  run: { ...explicit, label: 'Run Statement', heading: 'Run statement', sample: 'Run This Statement' },
  describeSchema: { ...explicit, providers: sqlServerOnly, label: 'Describe Output Schema', heading: 'Describe output schema', sample: 'Describe Schema…' },
  lastRun: { ...statement, topic: 'reviewExecution', label: 'Last Run', heading: 'Last run', sample: 'Ran 2 minutes ago' },
  duration: { ...statement, topic: 'reviewExecution', label: 'Execution Duration', heading: 'Execution duration', sample: 'Elapsed 42 ms' },
  rowCount: { ...statement, topic: 'reviewExecution', label: 'Row Count', heading: 'Row count', sample: '120 rows returned' },
  viewResults: { ...statement, topic: 'reviewExecution', label: 'View Results', heading: 'View results', sample: 'View Retained Results' },
  viewHistory: { ...statement, topic: 'reviewExecution', label: 'View Query History', heading: 'View query history', sample: 'View in Query History' },
  viewPlan: { ...statement, topic: 'reviewExecution', label: 'View Execution Plan', heading: 'View execution plan', sample: 'View Actual Plan · Batch 1, iteration 1' },
  viewJob: { ...statement, topic: 'reviewExecution', providers: bigQueryOnly, label: 'View BigQuery Job', heading: 'View BigQuery job', sample: 'View BigQuery Job' },
  cteColumns: { ...statement, topic: 'exploreSchema', label: 'CTE Column Count', heading: 'CTE column count', sample: 'sales · 4 columns' },
  cteReferences: { ...statement, topic: 'exploreSchema', label: 'CTE References', heading: 'CTE references', sample: 'sales · 2 references' },
  cteSchema: { ...statement, topic: 'exploreSchema', label: 'CTE Schema', heading: 'CTE schema', sample: 'sales · View Schema' },
  ctePreview: { ...explicit, label: 'Preview CTE Data', heading: 'Preview CTE data', sample: 'Preview CTE sales · up to 100 rows' },
  tempColumns: { ...statement, topic: 'exploreSchema', label: 'Temporary Table Column Count', heading: 'Temporary table column count', sample: '#stage · 3 columns' },
  tempReads: { ...statement, topic: 'exploreSchema', label: 'Temporary Table Reads', heading: 'Temporary table reads', sample: '#stage · 3 read statements' },
  tempWrites: { ...statement, topic: 'exploreSchema', label: 'Temporary Table Writes', heading: 'Temporary table writes', sample: '#stage · 1 write statement' },
  tempSchema: { ...statement, topic: 'exploreSchema', label: 'Temporary Table Schema', heading: 'Temporary table schema', sample: '#stage · View Schema' },
  objectKind: { ...statement, topic: 'exploreSchema', label: 'Object Kind', heading: 'Object kind', sample: 'Orders AS o · table' },
  objectColumns: { ...statement, topic: 'exploreSchema', label: 'Object Column Count', heading: 'Object column count', sample: 'Orders AS o · 8 columns' },
  objectIndexes: { ...statement, topic: 'exploreSchema', providers: sqlServerOnly, label: 'Object Index Count', heading: 'Object index count', sample: 'Orders AS o · 2 indexes' },
  objectPeek: { ...statement, topic: 'exploreSchema', label: 'Peek at Object', heading: 'Peek at object', sample: 'Peek Orders AS o' },
  scanBytes: { ...statement, topic: 'reviewExecution', providers: bigQueryOnly, label: 'Estimated Bytes Scanned', heading: 'Estimated bytes scanned', sample: 'Estimated 5.00 GiB scanned' },
  scanCost: { ...statement, topic: 'reviewExecution', providers: bigQueryOnly, label: 'Estimated Scan Cost', heading: 'Estimated scan cost', sample: 'Estimated $0.03 on demand' },
  estimateDetails: { ...statement, topic: 'reviewExecution', providers: bigQueryOnly, label: 'Estimate Details', heading: 'Estimate details', sample: 'View Estimate' }
} as const satisfies Record<string, QueryHintDescriptor>

export type QueryHintId = keyof typeof queryHintCatalog
export function queryHintSample(id: QueryHintId, provider?: ProviderId): string {
  const sample = queryHintCatalog[id].sample
  if (provider !== 'bigquery') return sample
  if (id === 'viewPlan') return 'Check BigQuery Plan'
  if (id === 'outputType') return 'INT64'
  if (id === 'implicitConversion') return 'Implicit expression · INT64 → NUMERIC'
  if (id === 'narrowing') return 'Width risk · STRING → STRING(3) · characters'
  if (id === 'relationship') return 'Unenforced FK · FK_Sales · o → c'
  if (id === 'partialKey') return 'Unenforced FK also uses TenantId'
  return id.startsWith('temp') ? sample.replace(/^#/, '') : sample
}

export const queryHintIds = Object.keys(queryHintCatalog) as readonly QueryHintId[]
