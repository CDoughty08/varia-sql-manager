import { bothProviders, type ProviderId } from '../providers'

interface QueryHintDescriptor {
  readonly label: string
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
  outputType: { ...inline, topic: 'exploreSchema', label: 'Output type', sample: 'tinyint' },
  nullability: { ...inline, topic: 'exploreSchema', label: 'Nullability', sample: 'nullable' },
  insertTarget: { ...inline, topic: 'reviewImports', label: 'INSERT destination', sample: '→ INSERT FirstName' },
  implicitConversion: { ...inline, topic: 'reviewImports', label: 'Implicit conversion', sample: 'Implicit predicate · varchar(12) → int' },
  narrowing: { ...inline, topic: 'reviewImports', label: 'Narrowing risk', sample: 'Width risk · varchar(128) → varchar(64) · bytes' },
  lineage: { ...inline, topic: 'exploreSchema', label: 'Column source', sample: '← Orders.Total' },
  ordinal: { ...inline, topic: null, label: 'Ordinal column references', sample: 'Revenue' },
  argument: { ...inline, topic: 'exploreSchema', label: 'Positional argument names', sample: 'length' },
  starCount: { ...inline, topic: 'exploreSchema', label: 'Wildcard column count', sample: '24 columns' },
  starPreview: { ...inline, topic: 'exploreSchema', label: 'Wildcard column list', sample: 'Preview columns' },
  starAction: { ...inline, topic: 'exploreSchema', label: 'Expand wildcard', sample: 'Expand * · 24 columns' },
  relationship: { ...inline, topic: 'exploreSchema', label: 'Join relationship', sample: 'Enforced FK · FK_Sales · o → c · Unique target' },
  partialKey: { ...inline, topic: 'exploreSchema', label: 'Partial composite key', sample: 'FK also uses TenantId' },
  setMapping: { ...inline, topic: 'reviewImports', label: 'Set operation mapping', sample: 'UNION #1 → CustomerId' },
  trace: { ...inline, topic: 'reviewImports', label: 'Trace column references', sample: 'Orders.Total → Revenue' },

  run: { ...explicit, label: 'Run statement', sample: 'Run this statement' },
  describeSchema: { ...explicit, providers: sqlServerOnly, label: 'Describe output schema', sample: 'Describe schema…' },
  lastRun: { ...statement, topic: 'reviewExecution', label: 'Last run', sample: 'Ran 2 minutes ago' },
  duration: { ...statement, topic: 'reviewExecution', label: 'Execution duration', sample: 'Elapsed 42 ms' },
  rowCount: { ...statement, topic: 'reviewExecution', label: 'Row count', sample: '120 rows returned' },
  viewResults: { ...statement, topic: 'reviewExecution', label: 'View results', sample: 'View retained results' },
  viewHistory: { ...statement, topic: 'reviewExecution', label: 'View query history', sample: 'View in Query History' },
  viewPlan: { ...statement, topic: 'reviewExecution', label: 'View execution plan', sample: 'View actual plan · Batch 1, iteration 1' },
  viewJob: { ...statement, topic: 'reviewExecution', providers: bigQueryOnly, label: 'View BigQuery job', sample: 'View BigQuery job' },
  cteColumns: { ...statement, topic: 'exploreSchema', label: 'CTE column count', sample: 'sales · 4 columns' },
  cteReferences: { ...statement, topic: 'exploreSchema', label: 'CTE references', sample: 'sales · 2 references' },
  cteSchema: { ...statement, topic: 'exploreSchema', label: 'CTE schema', sample: 'sales · View schema' },
  ctePreview: { ...explicit, label: 'Preview CTE data', sample: 'Preview CTE sales · up to 100 rows' },
  tempColumns: { ...statement, topic: 'exploreSchema', label: 'Temporary table column count', sample: '#stage · 3 columns' },
  tempReads: { ...statement, topic: 'exploreSchema', label: 'Temporary table reads', sample: '#stage · 3 read statements' },
  tempWrites: { ...statement, topic: 'exploreSchema', label: 'Temporary table writes', sample: '#stage · 1 write statement' },
  tempSchema: { ...statement, topic: 'exploreSchema', label: 'Temporary table schema', sample: '#stage · View schema' },
  objectKind: { ...statement, topic: 'exploreSchema', label: 'Object kind', sample: 'Orders AS o · table' },
  objectColumns: { ...statement, topic: 'exploreSchema', label: 'Object column count', sample: 'Orders AS o · 8 columns' },
  objectIndexes: { ...statement, topic: 'exploreSchema', providers: sqlServerOnly, label: 'Object index count', sample: 'Orders AS o · 2 indexes' },
  objectPeek: { ...statement, topic: 'exploreSchema', label: 'Peek at object', sample: 'Peek Orders AS o' },
  scanBytes: { ...statement, topic: 'reviewExecution', providers: bigQueryOnly, label: 'Estimated bytes scanned', sample: 'Estimated 5.00 GiB scanned' },
  scanCost: { ...statement, topic: 'reviewExecution', providers: bigQueryOnly, label: 'Estimated scan cost', sample: 'Estimated $0.03 on demand' },
  estimateDetails: { ...statement, topic: 'reviewExecution', providers: bigQueryOnly, label: 'Estimate details', sample: 'View estimate' }
} as const satisfies Record<string, QueryHintDescriptor>

export type QueryHintId = keyof typeof queryHintCatalog
export function queryHintSample(id: QueryHintId, provider?: ProviderId): string {
  const sample = queryHintCatalog[id].sample
  if (provider !== 'bigquery') return sample
  if (id === 'viewPlan') return 'Check BigQuery plan'
  if (id === 'outputType') return 'INT64'
  if (id === 'implicitConversion') return 'Implicit expression · INT64 → NUMERIC'
  if (id === 'narrowing') return 'Width risk · STRING → STRING(3) · characters'
  if (id === 'relationship') return 'Unenforced FK · FK_Sales · o → c'
  if (id === 'partialKey') return 'Unenforced FK also uses TenantId'
  return id.startsWith('temp') ? sample.replace(/^#/, '') : sample
}

export const queryHintIds = Object.keys(queryHintCatalog) as readonly QueryHintId[]
