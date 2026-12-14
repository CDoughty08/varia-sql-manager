import type { SettingDef } from './types'

/**
 * BigQuery's pages (docs/bigquery.md, Cost, Residence): Text Editor › GoogleSQL, Query Execution › BigQuery and Query
 * Results › BigQuery. Byte figures are whole
 * GiB, as Google bills in binary units; the cost prompts and the estimate chip read them, and the cap goes out with every job.
 */
export const bigQuerySettings = [
  {
    key: 'textEditor.googleSql.dryRunDiagnostics', page: 'textEditor.googleSql.general', label: 'Check queries with a dry run while editing', type: 'boolean', default: true,
    keywords: ['bigquery', 'diagnostics', 'errors', 'estimate', 'dry run', 'squiggles'],
    description: 'After a pause in typing, a free BigQuery dry run marks the query\'s error at its line and column and updates the estimate beside Execute. A dry run sends the query text to Google, as Execute does; it runs nothing and bills nothing. Off, Execute still dry-runs the query for its estimate.'
  },
  {
    key: 'textEditor.googleSql.costHygieneHints', page: 'textEditor.googleSql.general', label: 'Show free cost-hygiene hints while editing', type: 'boolean', default: true,
    keywords: ['bigquery', 'cost', 'hygiene', 'lint', 'partition', 'clustering', 'select *', 'hints'],
    description: 'Inspects GoogleSQL queries against Varia\'s indexed BigQuery metadata (0 bytes billed) to show calm editor hints for unfiltered partitioned tables, SELECT * on wide tables (with a one-click Expand SELECT * Quick Fix), and non-leading clustering column filters.'
  },
  {
    key: 'textEditor.googleSql.jitHydrate', page: 'textEditor.googleSql.general', label: 'Fetch schemas on demand for tables without indexed columns', type: 'boolean', default: true,
    keywords: ['bigquery', 'intellisense', 'autocomplete', 'columns', 'hydrate', 'schema', 'tables.get', 'names only'],
    description: 'When a query references a table or routine in an indexed project whose columns have not been read yet (still in Wave 3 or stopped at the RAM cap), IntelliSense fetches just that object\'s schema with a free tables.get or routines.get metadata call and caches it in memory. Nothing runs or bills in BigQuery. Unstarred external projects are never fetched automatically; they offer one-click Fetch schema (free) and Star project actions.'
  },
  {
    key: 'textEditor.googleSql.bulkIndex', page: 'textEditor.googleSql.general', label: 'Read the search index’s details with billed INFORMATION_SCHEMA queries', type: 'boolean', default: false,
    keywords: ['bigquery', 'index', 'search objects', 'information_schema', 'bulk', 'metadata', 'columns', 'cost'],
    description: 'A full build of a BigQuery connection\'s Search Objects index reads columns, view text and routine bodies with three region-scoped INFORMATION_SCHEMA queries per location instead of one free call per object, which is faster for large projects. BigQuery bills each query at least 10 MiB per view it reads, never from cache, so every build first makes a free estimate and goes through the cost prompts as Execute does: it asks when the estimate is above the threshold or may be low, and the build\'s queries together never bill more than the estimate. Off, the index reads only free metadata calls.'
  },
  {
    key: 'queryExecution.bigQuery.costPrompt', page: 'queryExecution.bigQuery.cost', group: 'Prompt', label: 'Ask before running a query that processes more than the threshold', type: 'boolean', default: true,
    applies: 'nextExecution', keywords: ['bigquery', 'cost', 'bytes', 'estimate', 'confirm'],
    description: 'Execute dry-runs a BigQuery query first (free) and asks before running one estimated to process more than the threshold. A connection where you chose "Don\'t ask again" in the prompt never asks; its Advanced Properties turn the prompt back on.'
  },
  {
    key: 'queryExecution.bigQuery.costThreshold', page: 'queryExecution.bigQuery.cost', group: 'Prompt', label: 'Threshold', type: 'integer', min: 1, max: 1_048_576, default: 10, unit: 'GiB',
    enabledBy: 'queryExecution.bigQuery.costPrompt', applies: 'nextExecution', keywords: ['bigquery', 'cost', 'bytes'],
    description: 'Queries estimated to process more than this ask before running. The estimate beside Execute turns amber above it. A connection\'s own threshold (Advanced Properties › Prompt above) wins over this one.'
  },
  {
    key: 'queryExecution.bigQuery.incompleteEstimateWarning', page: 'queryExecution.bigQuery.cost', group: 'Prompt', label: 'Warn when an estimate may be low', type: 'boolean', default: true,
    applies: 'nextExecution', keywords: ['bigquery', 'cost', 'script', 'external table'],
    description: 'Asks once per query tab before running a query whose estimate may be low: a script (estimated only up to its first DDL or control statement), external or row-level-security tables (0 bytes before they run), or an estimate BigQuery marks as a lower bound or could not make accurate.'
  },
  {
    key: 'queryExecution.bigQuery.maximumBytesBilled', page: 'queryExecution.bigQuery.cost', group: 'Limit', label: 'Maximum bytes billed per query', type: 'integer', min: 0, max: 1_048_576, default: 0, unit: 'GiB', hint: '0 = no limit',
    applies: 'nextExecution', keywords: ['bigquery', 'cost', 'cap', 'limit', 'maximumBytesBilled'],
    description: 'Every BigQuery job carries this limit, so BigQuery fails a query that would bill more, at no charge. A connection\'s own limit (Advanced Properties) wins over this one.'
  },
  {
    key: 'queryExecution.bigQuery.showCost', page: 'queryExecution.bigQuery.cost', group: 'Estimates', label: 'Show cost as', type: 'enum', default: 'onDemand',
    values: [{ value: 'onDemand', label: 'On-demand US rate ($6.25 per TiB)' }, { value: 'bytes', label: 'Bytes only' }], keywords: ['bigquery', 'price', 'dollars', 'cost'],
    description: 'Dollars beside every byte figure (the estimate, the Results status, Messages and the prompts), at the US on-demand rate. Projects that use reserved capacity are not billed per byte; Bytes only leaves the dollars out.'
  },
  {
    key: 'queryExecution.bigQuery.queryMode', page: 'queryExecution.bigQuery.sessions', label: 'New query tabs run', type: 'enum', default: 'session',
    values: [{ value: 'session', label: 'In a session' }, { value: 'fresh', label: 'Fresh each run' }],
    keywords: ['bigquery', 'session', 'fresh', 'temp tables', 'dataset_project_id', 'dataset_id', 'variables', 'studio'],
    description: 'In a session keeps a BigQuery query tab\'s temp tables, SET system variables (such as @@dataset_project_id) and transaction from one Execute to the next, until the tab closes. Fresh each run starts every Execute clean, as the BigQuery console does: nothing one run creates or sets is there for the next. The Session chip in the query bar switches one tab; a tab reopened after a restart takes this setting, unless it re-attaches to a job running in its session.'
  },
  {
    key: 'queryExecution.bigQuery.closeRunningJob', page: 'queryExecution.bigQuery.sessions', label: 'When a closing query holds a running job', type: 'enum', default: 'ask',
    values: [{ value: 'ask', label: 'Ask' }, { value: 'cancel', label: 'Cancel the job' }, { value: 'leave', label: 'Leave it running' }],
    keywords: ['bigquery', 'job', 'close', 'cancel', 'leave running', 'detach', 'quit'],
    description: 'What closing, Change Connection, disconnecting, switching location or Close Results does with a BigQuery query\'s running job. Ask offers Cancel the job, Leave it running or Don\'t close, and "Remember my choice" in that prompt sets this. Quitting always asks about tabs that will not be restored, listing the job ids; tabs hot exit keeps leave their jobs running. A job left running finishes in BigQuery, where its job history lists it. A prompt that also lists other executing queries asks anyway, with "Leave BigQuery jobs running" checked when this is Leave it running.'
  },
  {
    key: 'queryResults.bigQuery.residence', page: 'queryResults.bigQuery.results', label: 'Keep results', type: 'enum', default: 'automatic',
    values: [{ value: 'automatic', label: 'Automatically, by size' }, { value: 'memory', label: 'Always in memory' }, { value: 'windowed', label: 'Always windowed in BigQuery' }],
    applies: 'nextExecution', keywords: ['bigquery', 'memory', 'windowed', 'remote', 'large results', 'residence'],
    description: 'Automatically keeps a result in memory when it fits in half of the room the query may still take, and leaves a larger one windowed in BigQuery: its rows are read in blocks as you scroll, free, and expire with the result table BigQuery keeps for about 24 hours. Always in memory truncates at the result memory budget instead.'
  },
  {
    key: 'queryResults.bigQuery.windowCacheMiB', page: 'queryResults.bigQuery.results', label: 'Block cache per windowed result', type: 'integer', min: 16, max: 4096, default: 64, unit: 'MiB',
    applies: 'nextExecution', keywords: ['bigquery', 'memory', 'windowed', 'cache', 'blocks'],
    description: 'The rows of a windowed result kept in memory as you scroll, part of the result memory budget (Window cache in the Memory panel). The least recently read blocks go first.'
  }
] as const satisfies readonly SettingDef[]
