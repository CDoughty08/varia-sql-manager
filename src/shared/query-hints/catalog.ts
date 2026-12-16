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
  outputType: { ...inline, topic: 'exploreSchema', label: 'Output type', sample: '[tinyint]' },
  nullability: { ...inline, topic: 'exploreSchema', label: 'Nullability', sample: '[nullable]' },
  insertTarget: { ...inline, topic: 'reviewImports', label: 'INSERT destination', sample: '[→ FirstName]' },
  implicitConversion: { ...inline, topic: 'reviewImports', label: 'Implicit conversion', sample: '[varchar(12) → int]' },
  narrowing: { ...inline, topic: 'reviewImports', label: 'Narrowing risk', sample: '[Risk · varchar(128) → varchar(64) · bytes]' },
  lineage: { ...inline, topic: 'exploreSchema', label: 'Column source', sample: '[← Orders.Total]' },
  ordinal: { ...inline, topic: null, label: 'Ordinal column references', sample: '[Revenue]' },
  argument: { ...inline, topic: 'exploreSchema', label: 'Positional argument names', sample: '[startDate]' },
  starCount: { ...inline, topic: 'exploreSchema', label: 'Wildcard column count', sample: '[24 columns]' },
  starPreview: { ...inline, topic: 'exploreSchema', label: 'Wildcard column list', sample: '[OrderId, Total, Status]' },
  starAction: { ...inline, topic: 'exploreSchema', label: 'Expand wildcard', sample: '[Expand *]' },
  relationship: { ...inline, topic: 'exploreSchema', label: 'Join relationship', sample: '[Enforced FK · o → c]' },
  partialKey: { ...inline, topic: 'exploreSchema', label: 'Partial composite key', sample: '[FK also uses TenantId]' },
  setMapping: { ...inline, topic: 'reviewImports', label: 'Set operation mapping', sample: '[→ CustomerId]' },
  trace: { ...inline, topic: 'reviewImports', label: 'Trace column references', sample: 'Orders.Total → Revenue' },

  run: { ...explicit, label: 'Run statement', sample: 'Run this statement' },
  describeSchema: { ...explicit, providers: sqlServerOnly, label: 'Describe output schema', sample: 'Describe output schema' },
  lastRun: { ...statement, topic: 'reviewExecution', label: 'Last run', sample: 'Ran 2 minutes ago' },
  duration: { ...statement, topic: 'reviewExecution', label: 'Execution duration', sample: '42 ms' },
  rowCount: { ...statement, topic: 'reviewExecution', label: 'Row count', sample: '120 rows returned' },
  viewResults: { ...statement, topic: 'reviewExecution', label: 'View results', sample: 'View results' },
  viewHistory: { ...statement, topic: 'reviewExecution', label: 'View query history', sample: 'View in history' },
  viewPlan: { ...statement, topic: 'reviewExecution', label: 'View execution plan', sample: 'View actual plan' },
  viewJob: { ...statement, topic: 'reviewExecution', providers: bigQueryOnly, label: 'View BigQuery job', sample: 'View job' },
  cteColumns: { ...statement, topic: 'exploreSchema', label: 'CTE column count', sample: 'sales · 4 columns' },
  cteReferences: { ...statement, topic: 'exploreSchema', label: 'CTE references', sample: 'sales · 2 references' },
  cteSchema: { ...statement, topic: 'exploreSchema', label: 'CTE schema', sample: 'sales · View schema' },
  ctePreview: { ...explicit, label: 'Preview CTE data', sample: 'Preview CTE sales' },
  tempColumns: { ...statement, topic: 'exploreSchema', label: 'Temporary table column count', sample: '#stage · 3 columns' },
  tempReads: { ...statement, topic: 'exploreSchema', label: 'Temporary table reads', sample: '#stage · 3 read statements' },
  tempWrites: { ...statement, topic: 'exploreSchema', label: 'Temporary table writes', sample: '#stage · 1 write statement' },
  tempSchema: { ...statement, topic: 'exploreSchema', label: 'Temporary table schema', sample: '#stage · View schema' },
  objectKind: { ...statement, topic: 'exploreSchema', label: 'Object kind', sample: 'Orders · table' },
  objectColumns: { ...statement, topic: 'exploreSchema', label: 'Object column count', sample: 'Orders · 8 columns' },
  objectIndexes: { ...statement, topic: 'exploreSchema', providers: sqlServerOnly, label: 'Object index count', sample: 'Orders · 2 indexes' },
  objectPeek: { ...statement, topic: 'exploreSchema', label: 'Peek at object', sample: 'Peek Orders' },
  scanBytes: { ...statement, topic: 'reviewExecution', providers: bigQueryOnly, label: 'Estimated bytes scanned', sample: 'Estimated 5 GiB' },
  scanCost: { ...statement, topic: 'reviewExecution', providers: bigQueryOnly, label: 'Estimated scan cost', sample: 'Estimated $0.03' },
  estimateDetails: { ...statement, topic: 'reviewExecution', providers: bigQueryOnly, label: 'Estimate details', sample: 'View estimate' }
} as const satisfies Record<string, QueryHintDescriptor>

export type QueryHintId = keyof typeof queryHintCatalog
export function queryHintSample(id: QueryHintId, provider?: ProviderId): string {
  if (provider === 'bigquery') {
    if (id === 'viewPlan') return 'Check plan'
    if (id.startsWith('temp')) return queryHintCatalog[id].sample.replace(/^#/, '')
    if (id === 'outputType') return '[INT64]'
    if (id === 'relationship') return '[Unenforced FK · o → c]'
    if (id === 'partialKey') return '[Unenforced FK also uses TenantId]'
    if (id === 'implicitConversion') return '[INT64 → NUMERIC]'
    if (id === 'narrowing') return '[Risk · STRING → STRING(3) · characters]'
  }
  return queryHintCatalog[id].sample
}

export const queryHintIds = Object.keys(queryHintCatalog) as readonly QueryHintId[]
