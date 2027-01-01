// Protocol v2 constants shared by main, the results worker, the fake backend and tests. The C# side mirrors the wire
// limits in backend/Varia.Backend/Protocol/Frames.cs; docs/ipc.md is the reference.
// Everything under src/shared/ipc/wire is erasable TypeScript that imports only siblings (with .ts extensions), so Node
// can run it through type stripping (tests/ipc-lint.test.ts).

export const PROTOCOL_VERSION = 2

const KiB = 1024
const MiB = 1024 * KiB

export const limits = {
  /** Frame bodies, main → backend (a 1,000,000-unit script is at most 3,000,000 UTF-8 bytes) and backend → main. */
  requestBody: 4 * MiB,
  responseBody: 16 * MiB,
  eventBody: 256 * KiB,
  /** Essential (never dropped) events: a result set's descriptor of up to 4,096 columns. */
  essentialEventBody: 4 * MiB,
  page: { maxRows: 4096, maxColumns: 4096, sealBytes: 256 * KiB, firstPageRows: 64, firstPageMs: 20, idleSealMs: 200 },
  rowBytes: 8 * MiB,
  /** results.rowBytes: the most rows one request asks for (SqlService.MaxRowBytesRows in C#). */
  rowSizes: { maxRows: 16_384 },
  /** results.view: sort keys a view takes, views one results.viewClose names (ViewSorter.MaxKeys and
   *  SqlService.MaxViewIds in C#), and views a result keeps (ResultStore.MaxViewsPerResult); filters a view takes, distinct
   *  values one In or NotIn filter holds, and cell ranges one filter's selection names (ViewSorter.MaxFilters,
   *  MaxFilterValues and MaxFilterRanges). */
  views: { maxKeys: 16, maxClose: 64, perResult: 8, maxFilters: 16, maxFilterValues: 4096, maxFilterRanges: 256 },
  /** Row identities for highlights: rows one results.rowIds names, identities one results.findRows looks for and rows it
   *  lists (SqlService.MaxRowIds, MaxFindIds and MaxFindMatches in C#); identities are below 2^53. */
  identity: { maxRows: 16_384, maxFind: 10_000, maxMatches: 100_000 },
  /** results.diff: unchanged rows shown around a change (-1 for all), names listed of the columns only one result has, and
   *  the pairs a match by columns takes (SqlService.MaxDiffContext, MaxDiffColumnNames and ResultDiffer.MaxKeyColumns in C#);
   *  the answer's overview buckets, the rows one running total of the change index covers, and the kinds a `kind` filter
   *  names (DiffIndex.OverviewBuckets, BlockRows and MaxKinds in C#); the most pairs the one-row layout takes
   *  (UnifiedDiff.MaxEntryPairs: 2p + 4 columns within a page's 4,096). */
  diff: { maxContext: 100, maxColumnNames: 64, maxKeyColumns: 16, overviewBuckets: 512, indexBlockRows: 4096, maxKinds: 4, maxEntryPairs: 2046 },
  /** results.search: the longest search text in UTF-16 code units and the most matches one answer holds before finishing
   *  its last row (ResultSearcher.MaxText and MaxMatches in C#). */
  search: { maxText: 1024, maxMatches: 10_000 },
  /** results.profile: columns one request profiles, histogram buckets, distinct values counted exactly before the count is
   *  an estimate, and characters of a lowest or highest value (ColumnProfiler in C#). */
  profile: { maxColumns: 32, bins: 20, exactDistinct: 16_384, valueChars: 256 },
  /** results.pivot: row-group columns and values one pivot takes, and the row groups, column groups and figures (cells
   *  times values) it can have: a pivot past any of them is refused, never shown in part (ResultPivoter in C#). */
  pivot: { maxRowFields: 8, maxValues: 16, maxRowGroups: 100_000, maxColumnGroups: 256, maxCells: 4_000_000 },
  /** Rows a grid drawn transposed shows as columns (a page's columns less the one that names the result's columns): what
   *  such a grid draws, a transposed copy or save writes, and one Keep Selected Rows filter names
   *  (ResultTextWriter.MaxTransposedRows in C#). */
  transpose: { maxRows: 4095 },
  /** Distinct snapshots: values one results.distinctRead answers and groups one results.distinctTick names
   *  (ViewSorter.MaxDistinctWindow in C#), snapshots one result keeps (MaxDistinctSnapshots), ids one results.distinctClose
   *  takes, and characters of a value's text (DistinctValueChars). A snapshot itself has no cap but the result's budget. */
  distinct: { maxWindow: 512, maxSnapshots: 24, maxClose: 64, valueChars: 256 },
  /** Live selection summary (results.selectionStats & worker fast path): fastPath <= 2,000 cells on cached pages;
   *  backend aggregates up to 64 selection parts and 1,000,000 cells in a 500 ms budget, exact distinct up to 16,384. */
  selectionStats: { fastMaxCells: 2_000, maxParts: 64, maxScanCells: 1_000_000, exactDistinct: 16_384, valueChars: 256, digestMaxBytes: 4_096, budgetMs: 500 },
  /** Stored cell caps: defaults (characters for text/document/vector, bytes for binary) and per-setting bounds,
   *  strictly below PageBuilder.MaxRowBytes (8 MiB). */
  cell: {
    text: 65_535, document: 2_097_152, vector: 65_535, binary: 32_766,
    min: 1, maxText: 2_097_152, maxDocument: 4_194_304, maxBinary: 4_194_304
  },
  maxResultSets: { min: 1, max: 1000, default: 10 },
  maxRows: 2_147_483_647,
  /** `count`: max stored entries per run; `eventCount`: max entries per streaming messages EVENT frame (under eventBody);
   *  `entryCharacters`: max UTF-16 code units in one entry; `characters`/`bytes`: total text and estimated wire-byte budgets
   *  across stored entries; `lateErrors`: error entries kept after any cap so the error that stopped a script is never lost. */
  messages: { count: 20_000, eventCount: 1_000, entryCharacters: 1_000_000, characters: 4_000_000, bytes: 4 * MiB, errorCharacters: 16_384, lateErrors: 20 },
  /** An error's `details`: the server that answered, BACKEND_ERROR's exception types, and the last row a refused save can name (ErrorDetailsLimits in C#). */
  errorDetails: { server: 256, exception: 512, rows: 1_024 },
  pending: { requests: 256, control: 32, stdinBytes: 32 * MiB },
  /** The backend's concurrency (HostOptions.MaxInFlight, MetadataSlots and ResultSlots, and SqlService.SessionLimit
   *  in C#), which answers past them itself: main does not enforce them. */
  backend: { inFlight: 288, metadataSlots: 8, sessions: 1000, resultReads: 16 },
  credit: { min: 64 * KiB, max: 16 * MiB, workerDefault: 4 * MiB, perStream: 16 * MiB, perPort: 64 * MiB },
  port: { outstanding: 64, invalidMessages: 100, opensPerMinute: 10 },
  worker: { cacheBytes: 64 * MiB, cachePages: 512, windowRows: 4096, windowCells: 262_144, windowCharacters: 4_000_000, displayCharacters: 1024 },
  timers: { helloMs: 20_000, pingMs: 5000, unresponsiveMs: 15_000, stopGraceMs: 2000, backstopMs: 5000, progressPerSecond: 10, messagesFlushMs: 100 },
  restart: { delaysMs: [0, 1000, 2000], breakerLosses: 3, breakerWindowMs: 120_000, resetAfterMs: 300_000 },
  ids: { maxRequestId: 2 ** 31 - 1 },
  /** results.visibility: the most result ids one set names (ResultVisibility.MaxResults in C#). */
  visibility: { maxResults: 4096 },
  registries: { lostConnections: 1024, abandonedRequests: 4096, ownedResults: 100_000, stderrLines: 32, stderrCharacters: 512 },
  /** Copy and Save Results As (one of each per window). Copy text is capped before any work; progress is pushed at most
   *  4 times a second. */
  jobs: { copyBytes: 64 * MiB, chunkBytes: MiB, copyCredit: 16 * MiB, copyDeadlineMs: 120_000, progressPerSecond: 4, suggestedName: 128, path: 32_767 },
  /** Live subscriptions (docs/ipc.md, Live subscriptions): each has at most one unacknowledged EVENT. Its initial credit
   *  is 64 KiB, and the backend sends an EVENT only while all of it is back. An EVENT is at most `eventBody`; the
   *  catalogue's worst case stays within `frameBudget`. A server admits `perServerViews` subscriptions, counted by the server
   *  a connection reaches whatever its login or database, and `perServer` of them sample at once: the rest wait their turn
   *  first come, first served (Live/LiveTurns.cs), so a busy server slows its views down rather than refusing one, and a
   *  view gives its session back after each turn while its server has more views than turns. They reach C# through the embedded Live/live-catalog.json (LiveCatalog.Limits).
   *  The scheduler's own: live statements run under gates (`statementsPerConnection` per connection id, `statements` in the
   *  backend, shared with unary methods on lane live); a statement's budget is 0.8 × its probe's interval within the
   *  probe's `budgetMs`, itself within `budgetMs` here; a failing or costly probe backs off up to `backoffMs` (or its asked
   *  interval when that is longer); and a subscription returns its connection to the pool while every probe is
   *  paused or its next probe is at least `idleMs` away.
   *  Tables (Live/LiveTables.cs): a snapshot revision holds at most `snapshotRows` (a SQL read takes no more), or up to
   *  `heldSnapshotRows` for a table whose source holds its rows itself and declares a higher cap; an append segment rolls at
   *  `segmentRows` or `segmentBytes`, `segments` segments' worth kept (one that stopped early for memory counts
   *  what it holds) in at most `segmentResults` stored results per table; an append read takes at most `batchRows` new rows a tick. A
   *  subscription's tables share `subscriptionBytes`, and all live tables at most `budgetShare` of the result budget.
   *  Facets: `facetColumns` columns of `facetValues` values of `facetCharacters` characters, at most `facetBytes` of
   *  UTF-8 text in one tick. A source whose `hidden` policy is statusOnly samples at most every `hiddenIntervalMs` while hidden. */
  live: {
    portStreams: 64, backendSubscriptions: 128, perServer: 8, perServerViews: 32, probes: 8, tablesPerProbe: 4, appendPerProbe: 4, tablesPerTick: 8,
    series: 64, statuses: 16, statusCharacters: 128, errors: 8, messageCharacters: 2000, noteCharacters: 400, columns: 64,
    intervalMs: { min: 1000, max: 3_600_000 }, initialCredit: 64 * KiB, frameBudget: 192 * KiB,
    sortColumns: 4, filterCharacters: 400, filterColumns: 8, trackedKeys: 64, keyCharacters: 512, resumeCharacters: 256, kept: 64,
    statementsPerConnection: 2, statements: 8, budgetMs: { min: 500, max: 10_000 }, backoffMs: 60_000, idleMs: 30_000,
    snapshotRows: 10_000, segmentRows: 200_000, segmentBytes: 32 * MiB, segments: 2, segmentResults: 8, batchRows: 10_000, subscriptionBytes: 64 * MiB, budgetShare: 0.25,
    facetColumns: 7, facetValues: 100, facetCharacters: 128, facetBytes: 32 * KiB, hiddenIntervalMs: 30_000, heldSnapshotRows: 40_000
  }
} as const

/** CANCEL frame reasons (the frame's arg). */
export const cancelReasons = { user: 1, deadline: 2, consumerGone: 3, shutdown: 4 } as const
export type CancelReason = typeof cancelReasons[keyof typeof cancelReasons]

export const errorCodes = [
  // Backend, existing in v1.
  'INVALID_REQUEST', 'INVALID_PARAMS', 'METHOD_NOT_FOUND', 'BUSY', 'CANCELLED', 'SQL_ERROR', 'SMO_ERROR', 'BACKEND_ERROR',
  'NOT_CONNECTED', 'NOT_FOUND', 'NOT_READY', 'DUPLICATE_QUERY', 'SESSION_BUSY', 'SESSION_LOST', 'SESSION_CLOSED', 'SESSION_TARGET',
  'SESSION_LIMIT', 'AUTH_UNSUPPORTED', 'INVALID_SCRIPT',
  // A forced stop could not confirm that SQL Server ended execution.
  'CANCEL_UNCONFIRMED',
  // Backend: integrated authentication on Linux and macOS without a usable Kerberos ticket (AUTH_UNSUPPORTED: no GSSAPI library).
  'AUTH_KERBEROS',
  // Backend: a Microsoft Entra sign-in failed or must be repeated; the message says what to do.
  'AUTH_ENTRA',
  'AUTH_IDENTITY',
  // Backend: BigQuery failures (docs/bigquery.md, Errors): a sign-in to repeat, a key or configuration file Varia cannot
  // use, the API or billing off for the project, a quota or rate limit, legacy SQL, and a missing permission.
  'AUTH_EXPIRED', 'AUTH_KEY_FILE', 'API_DISABLED', 'BILLING_DISABLED', 'QUOTA', 'LEGACY_SQL', 'PERMISSION_DENIED',
  // Backend: a BigQuery query's dataset in another location, a result over BigQuery's response limit, and a query over the
  // connection's maximum bytes billed.
  'LOCATION_MISMATCH', 'RESULT_TOO_LARGE', 'COST_CAP',
  // Backend: Preview Rows of a BigQuery table with row access policies, which tabledata.list cannot apply (docs/bigquery.md).
  'ROW_ACCESS',
  // Backend: a BigQuery commit or rollback close on a session whose job is still running (or, for a commit, a cancelled
  // job not yet DONE); the tab stays, so its transaction is never lost unasked.
  'JOB_RUNNING',
  // Backend: Leave it running asked of a session whose job finished meanwhile with its transaction still open; the tab
  // asks about the transaction instead (docs/bigquery.md, Re-attaching to jobs).
  'JOB_FINISHED',
  // Backend: a reader of stored pages asked of a windowed BigQuery result (its rows stay in BigQuery), and a windowed
  // result whose destination table expired (docs/ipc.md, Remote results).
  'REMOTE_RESULT', 'REMOTE_EXPIRED',
  // Backend, new in v2.
  'TIMEOUT', 'TOO_LARGE', 'RESPONSE_TOO_LARGE', 'RESULT_NOT_FOUND', 'RESULT_RELEASED',
  // Backend: a view of a result (results.view) that was closed, replaced, or never existed for that result.
  'VIEW_NOT_FOUND',
  // Backend: results.rowIds or results.findRows before results.identify told the result's rows apart.
  'IDENTITY_NOT_FOUND',
  // Backend, results jobs: an export failure (its message is one token: ACCESS, DISK_FULL, IN_USE, NOT_FOUND,
  // IS_DIRECTORY or IO) and an export of a set still loading.
  'EXPORT_FAILED', 'RESULT_OPEN',
  // Backend: a pivot or diff of a query that stopped storing (its result memory filled, or the computer was low
  // on memory while it ran); the message says which, and what to do.
  'BUDGET_STOPPED',
  // Backend and main: an Object Explorer requestId that is already running.
  'DUPLICATE_REQUEST',
  // Backend and main: the method has no such engine (its `providers` lack the connection's provider). Not NOT_SUPPORTED
  // ("this server cannot have it") or AUTH_UNSUPPORTED (an authentication failure).
  'UNSUPPORTED_PROVIDER',
  // Backend: a results.diff key column holds a truncated value, which could pair different rows; choose another.
  'DIFF_KEY_TRUNCATED',
  // Backend: a results.diff of all rows (context -1) refused memory for what grows with its rows stored (the rows, their
  // previous values, the change index); showing changes only (context 0) may fit. Other refusals stay TOO_LARGE.
  'DIFF_ROWS_TOO_LARGE',
  // Backend: a cross-engine SELECT run refused a non-read-only statement.
  'READ_ONLY_VIOLATION',
  // Backend & main: SSIS Studio workspace, XML security, protection-level, password, and SSISDB deploy/import errors.
  'SSIS_PATH_VIOLATION', 'SSIS_XML_SECURITY_VIOLATION', 'SSIS_XML_DEPTH_EXCEEDED', 'SSIS_XML_TOO_LARGE',
  'SSIS_INVALID_XML', 'SSIS_INVALID_FORMAT', 'SSIS_INVALID_PASSWORD', 'SSIS_UNSUPPORTED_PROTECTION_LEVEL',
  'SSIS_INVALID_ENCRYPTED_PAYLOAD', 'SSIS_UNSUPPORTED_ALGORITHM', 'SSIS_INVALID_SALT', 'SSIS_INVALID_IV',
  'SSIS_UNTRUSTED_WORKSPACE', 'SSIS_LOCKED_PROJECT', 'SSIS_ARCHIVE_TOO_LARGE',
  'SSIS_ARCHIVE_DUPLICATE_ENTRY', 'SSIS_ARCHIVE_DISALLOWED_ENTRY',
  // Backend: an SSIS Studio save is based on a version of the file that another program replaced since.
  'SSIS_FILE_CHANGED',
  'SSIS_PASSWORD_REMOVAL',
  'ALREADY_EXISTS', 'NOT_IMPLEMENTED', 'NOT_SUPPORTED', 'WINDOWS_AUTH_REQUIRED',
  // GOAWAY.
  'PROTOCOL_ERROR', 'PROTOCOL_UNSUPPORTED', 'BACKEND_CRASH',
  // Main.
  'BACKEND_LOST', 'BACKEND_UNAVAILABLE', 'CONNECTION_LOST', 'RESULT_UNAVAILABLE', 'TOO_MANY_REQUESTS', 'STREAM_PROTOCOL', 'PORT_CLOSED',
  // Main: a second Save Results As in the same window.
  'JOB_BUSY',
  // Main: a shortcuts save based on a revision that is no longer current.
  'STALE',
  // Renderer.
  'PAGE_INVALID', 'RESULT_DECODER_FAILED'
] as const
export type ErrorCode = typeof errorCodes[number]
/** Why a connection failed, when the fix is known: 'certificate', the server's TLS certificate was not trusted. */
export const errorReasons = ['certificate'] as const
export type ErrorReason = typeof errorReasons[number]
/** What of a refused row is wrong; a namespace counts as part of the name. */
export const refusedFields = ['name', 'value'] as const
export type RefusedField = typeof refusedFields[number]
