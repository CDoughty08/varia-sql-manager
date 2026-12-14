// Query Store Dashboard catalogue: views, time windows, metrics, real DMV statistics, version/edition gates and hard caps.
// Erasable TypeScript (no enums) so both Node type-stripping and Vite consume it directly.

export const queryStoreViews = ['regressed', 'topResource', 'tracked', 'forcedPlans', 'overview'] as const
export type QueryStoreView = typeof queryStoreViews[number]

export interface QueryStoreViewSpec {
  readonly id: QueryStoreView
  readonly label: string
  readonly explorerLabel: string
  readonly description: string
}

export const queryStoreViewSpecs: { readonly [V in QueryStoreView]: QueryStoreViewSpec } = {
  regressed: {
    id: 'regressed',
    label: 'Regressed Queries',
    explorerLabel: 'Regressed Queries',
    description: 'Queries whose performance regressed in the selected recent window compared with the preceding baseline history.'
  },
  topResource: {
    id: 'topResource',
    label: 'Top Resource Consuming',
    explorerLabel: 'Top Resource Consuming Queries',
    description: 'Queries consuming the most resources in the selected time window.'
  },
  tracked: {
    id: 'tracked',
    label: 'Tracked Queries',
    explorerLabel: 'Tracked Queries',
    description: 'Inspect a specific Query Store query by query_id or SQL text.'
  },
  forcedPlans: {
    id: 'forcedPlans',
    label: 'Queries With Forced Plans',
    explorerLabel: 'Queries With Forced Plans',
    description: 'Queries that currently have a forced execution plan in Query Store.'
  },
  overview: {
    id: 'overview',
    label: 'Overview',
    explorerLabel: 'Query Store Overview',
    description: 'Query Store configuration, storage consumption, and aggregate counts for this database.'
  }
}

export const queryStoreWindows = ['5m', '15m', '1h', '24h', '7d', '30d'] as const
export type QueryStoreWindow = typeof queryStoreWindows[number]

/** Windows offered in Regressed Queries: 7d compares against a 21d baseline (28d total lookback, fitting within SQL Server's
 *  default 30-day STALE_QUERY_THRESHOLD_DAYS retention; 30d recent would compare against purged baseline history). */
export const queryStoreRegressedWindows = ['5m', '15m', '1h', '24h', '7d'] as const
export type QueryStoreRegressedWindow = typeof queryStoreRegressedWindows[number]

export const queryStoreRegressedHistoryMinutes: { readonly [W in QueryStoreRegressedWindow]: number } = {
  '5m': 60,
  '15m': 360,
  '1h': 1440,
  '24h': 10080,
  '7d': 30240
}

export function availableQueryStoreWindows(view: QueryStoreView): readonly QueryStoreWindow[] {
  return view === 'regressed' ? queryStoreRegressedWindows : queryStoreWindows
}

export const queryStoreWindowSpecs: { readonly [W in QueryStoreWindow]: { readonly label: string; readonly minutes: number } } = {
  '5m': { label: 'Last 5 minutes', minutes: 5 },
  '15m': { label: 'Last 15 minutes', minutes: 15 },
  '1h': { label: 'Last 1 hour', minutes: 60 },
  '24h': { label: 'Last 24 hours', minutes: 1440 },
  '7d': { label: 'Last 7 days', minutes: 10080 },
  '30d': { label: 'Last 30 days', minutes: 43200 }
}

/** Real DMV metrics available in sys.query_store_runtime_stats (plus waitTime gated to SQL Server 2017+ / Azure SQL / MI). */
export const queryStoreMetrics = [
  'duration',
  'cpuTime',
  'logicalReads',
  'logicalWrites',
  'physicalReads',
  'clrTime',
  'dop',
  'memory',
  'rowCount',
  'waitTime'
] as const
export type QueryStoreMetric = typeof queryStoreMetrics[number]

export interface QueryStoreMetricSpec {
  readonly id: QueryStoreMetric
  readonly label: string
  readonly unit: 'ms' | 'pages' | 'count' | 'dop' | 'kb'
  /** Wait stats (sys.query_store_wait_stats) exist only on SQL Server 2017+ (Major >= 14), Azure SQL DB (EngineEdition 5), and Azure SQL MI (EngineEdition 8). */
  readonly requiresWaitStats?: true
}

export const queryStoreMetricSpecs: { readonly [M in QueryStoreMetric]: QueryStoreMetricSpec } = {
  duration: { id: 'duration', label: 'Duration (ms)', unit: 'ms' },
  cpuTime: { id: 'cpuTime', label: 'CPU Time (ms)', unit: 'ms' },
  logicalReads: { id: 'logicalReads', label: 'Logical Reads (pages)', unit: 'pages' },
  logicalWrites: { id: 'logicalWrites', label: 'Logical Writes (pages)', unit: 'pages' },
  physicalReads: { id: 'physicalReads', label: 'Physical Reads (pages)', unit: 'pages' },
  clrTime: { id: 'clrTime', label: 'CLR Time (ms)', unit: 'ms' },
  dop: { id: 'dop', label: 'DOP', unit: 'dop' },
  memory: { id: 'memory', label: 'Memory (KB)', unit: 'kb' },
  rowCount: { id: 'rowCount', label: 'Row Count', unit: 'count' },
  waitTime: { id: 'waitTime', label: 'Wait Time (ms)', unit: 'ms', requiresWaitStats: true }
}

/** Real DMV statistics only (never fabricated percentiles). */
export const queryStoreStatistics = ['total', 'avg', 'min', 'max', 'stdev', 'last'] as const
export type QueryStoreStatistic = typeof queryStoreStatistics[number]

/** Wait Time exposes only Total and Avg (matching SSMS): summing per-category Min/Max/StdDev/Last across wait categories is not a real execution statistic. */
export const queryStoreWaitStatistics = ['total', 'avg'] as const

export function availableQueryStoreStatistics(metric: QueryStoreMetric): readonly QueryStoreStatistic[] {
  return metric === 'waitTime' ? queryStoreWaitStatistics : queryStoreStatistics
}

export const queryStoreStatisticLabels: { readonly [S in QueryStoreStatistic]: string } = {
  total: 'Total',
  avg: 'Avg',
  min: 'Min',
  max: 'Max',
  stdev: 'StdDev',
  last: 'Last'
}

export const queryStoreActions = ['queryStoreForcePlan', 'queryStoreUnforcePlan', 'queryStoreRemovePlan'] as const
export type QueryStoreAction = typeof queryStoreActions[number]

export const queryStoreLimits = {
  maxQueries: 200,
  maxIntervals: 100,
  maxPlansPerQuery: 100,
  maxSqlPreviewChars: 512,
  maxSqlTextChars: 262_144,
  /** 16 MiB - 64 KiB envelope headroom (matches activity.sessionPlan / Protocol v2 16 MiB frame cap). */
  maxPlanXmlBytes: 16_711_680,
  maxSearchChars: 200,
  maxCancelIds: 16,
  readBudgetMs: 30_000
} as const

export const queryStoreErrorCodes = [
  'NOT_SUPPORTED',
  'PERMISSION_DENIED',
  'DATABASE_UNAVAILABLE',
  'QUERY_STORE_OFF',
  'NOT_FOUND',
  'TOO_LARGE',
  'BLOCKED',
  'TIMEOUT',
  'CONNECTION_LOST',
  'SQL_ERROR'
] as const
export type QueryStoreErrorCode = typeof queryStoreErrorCodes[number]

/** True on SQL Server 2017+ (Major >= 14), Azure SQL Database (EngineEdition 5), and Azure SQL Managed Instance (EngineEdition 8). False on SQL Server 2016 (Major 13). */
export function supportsQueryStoreWaitStats(major: number | undefined, engineEdition: number | undefined): boolean {
  if (engineEdition === 5 || engineEdition === 8) return true
  return (major ?? 0) >= 14
}

/** Returns metrics allowed for the given server version and edition; omits `waitTime` on SQL Server 2016. */
export function availableQueryStoreMetrics(major: number | undefined, engineEdition: number | undefined): readonly QueryStoreMetric[] {
  const waits = supportsQueryStoreWaitStats(major, engineEdition)
  return waits ? queryStoreMetrics : queryStoreMetrics.filter(m => !queryStoreMetricSpecs[m].requiresWaitStats)
}

/** Formats a Query Store actual_state code (sys.database_query_store_options.actual_state) as a calm badge label. */
export function queryStoreStateLabel(state: number | undefined): 'Off' | 'Read Only' | 'Read Write' | 'Error' | undefined {
  if (state === 0) return 'Off'
  if (state === 1) return 'Read Only'
  if (state === 2) return 'Read Write'
  if (state === 3) return 'Error'
  return undefined
}
