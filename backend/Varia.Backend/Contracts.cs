using System.Text.Json;
using System.Text.Json.Serialization;
using Varia.Backend.Activity;

namespace Varia.Backend;

/// <summary>Environment is the profile's label (Production, Staging, a custom one of at most 32 characters); the backend only
/// bounds it, since the workbench shows it and SQL Server never sees it.</summary>
internal sealed record ConnectOptions(string Server, string Database, string Authentication, string? Username, string? Password, bool TrustServerCertificate,
    string Encrypt = "mandatory", string? HostNameInCertificate = null, string? DisplayName = null, string? Color = null, string? Environment = null, AdvancedConnectionOptions? Advanced = null, bool NonInteractive = false,
    // Read for the options union and cleared at once (SqlService.ReadConnect); never written, so serialised options stay 0.9.0's.
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Provider = null,
    bool? ReadOnly = null);
internal sealed record AdvancedConnectionOptions(
    int CommandTimeout = 0, int ConnectTimeout = 15, bool ColumnEncryption = false, bool SecureEnclaves = false,
    string AttestationProtocol = "None", string EnclaveAttestationUrl = "", bool MultipleActiveResultSets = false,
    string NetworkProtocol = "default", int PacketSize = 8000, string TransactionBinding = "Implicit Unbind", string TypeSystemVersion = "Latest",
    int ConnectRetryCount = 1, int ConnectRetryInterval = 10, string ApplicationName = "Varia SQL Manager", string WorkstationId = "",
    string ApplicationIntent = "ReadWrite", string CurrentLanguage = "", bool Replication = false, string IpAddressPreference = "IPv4First",
    string ServerCertificate = "", string AttachDbFilename = "", string FailoverPartner = "", string FailoverPartnerSpn = "",
    bool MultiSubnetFailover = false, string ServerSpn = "", bool UserInstance = false);
/// <summary>ProductVersion, Login, EngineEdition and Linux come from the server profile probed at connect. PrincipalId is
/// nonsecret authenticated-account evidence (SQL/Windows SID or Entra tenant/object GUIDs), at most 256 characters.
/// ProviderId is the connection's engine (Providers).</summary>
internal sealed record ConnectionInfo(string Id, string Server, string Database, string ServerVersion, string? DisplayName = null, string? Color = null, int CommandTimeout = 0,
    string? ProductVersion = null, string? Login = null, int? EngineEdition = null, bool? Linux = null, string? PrincipalId = null, long BindingRevision = 0, string ProviderId = Providers.SqlServer,
    string? DefaultSchema = null);
/// <summary>connections.identity: the Kerberos principal integrated authentication would use off Windows, when the default
/// credential cache holds a ticket (at most 256 characters). Windows, and Linux or macOS without a ticket, answer none.</summary>
internal sealed record IntegratedIdentity(string? Principal);
/// <summary>connections.identity takes no parameters; reading them into this record refuses unknown members.</summary>
internal sealed record IdentityArgs;
/// <summary>connections.changePassword: changes an expired (18487) or MUST_CHANGE (18488) SQL Server Authentication
/// login password through SqlConnection.ChangePassword. Sensitive: its frame is zeroed once read.</summary>
internal sealed record ChangePasswordArgs(ConnectOptions Options, string NewPassword);
internal sealed record ChangePasswordResult(bool Changed);
/// <summary>explorer.indexStore.configure (main only): how the saved Search Objects index stands for this backend. Mode is
/// encrypted, clearText, disabled or noKeyStore. Folder is the store's own folder under the user-data directory (a full path
/// of at most 2,048 characters whose last part is SearchIndex). Key is 32 bytes in base64 (44 characters), given exactly when
/// the mode is encrypted (the files' key) or clearText (a value that only names files). LimitMiB is the disk limit, 64 to
/// 262,144. KeyReset, only true and only with encrypted, says main made a new key because the old one could no longer be read.
/// The request is sensitive: its frame is zeroed once written.</summary>
internal sealed record IndexStoreConfigureArgs(string Mode, string Folder, int? LimitMiB, string? Key = null, bool? KeyReset = null, string? LegacyFolder = null);
/// <summary>The saved index as the Memory panel shows it: Mode is encrypted, clearText, disabled, noKeyStore, unavailable (the
/// folder cannot be used), heldElsewhere, damaged or noEngine; Files is the units with a saved generation (a name kept from the
/// file-per-unit store) and Bytes what they store; LimitBytes is the disk limit; PagesBytes is the database's pages in use
/// ((page_count - freelist_count) * page_size) and FileBytes the database file's size, index-&lt;n&gt;.db alone (the -wal file is
/// outside the limit); both present while the store saves.
/// KeyReset is true, while the store is encrypted, when the saved indexes were reset this run (their key could no longer be
/// read), and absent otherwise.</summary>
internal sealed record IndexStoreStatus(string Mode, int Files, long Bytes, long LimitBytes,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? KeyReset = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? PagesBytes = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? FileBytes = null);
/// <summary>explorer.indexStore.clear takes no parameters; reading them into this record refuses unknown members.</summary>
internal sealed record IndexStoreClearArgs;
/// <summary>explorer.indexStore.clear: the units the cleared store held, their bytes, and Kept (always 0: a file that can't be
/// deleted goes at the next open).</summary>
internal sealed record IndexStoreClearResult(int Files, long Bytes, int Kept);
/// <summary>explorer.index.setMemoryLimit (main only): Tools › Options' index memory limit in MiB, 512 to 16,384.</summary>
internal sealed record IndexMemoryLimitArgs(int? LimitMiB);
/// <summary>explorer.index.setMemoryLimit: the index budget's byte limit now.</summary>
internal sealed record IndexMemoryLimitResult(long LimitBytes);
/// <summary>entra.cache.clear (main only) takes no parameters; reading them into this record refuses unknown members.</summary>
internal sealed record EntraCacheArgs;
/// <summary>entra.cache.clear: every Microsoft Entra token and credential in this process is gone.</summary>
internal sealed record EntraCacheClearResult(bool Cleared);
internal sealed record DiscoveryArgs(string Scope);
internal sealed record DiscoveredServer(string Server, string Version, string Source);
internal sealed record DiscoveryResult(List<DiscoveredServer> Servers, string? Warning = null);
internal sealed record ConnectionArgs(string ConnectionId);
internal sealed record TableArgs(string ConnectionId, string Database, string Schema, string Name);
/// <summary>query.execute. StopOnError keeps the remaining batches from running after one that raised an error (for SQLCMD's
/// :on error exit); by default execution continues with the next batch, as SSMS does. DiscardResults reads every row
/// and keeps none (SSMS's Discard results after execution): result sets are counted, execution plans are kept.</summary>
/// <summary>query.execute. Database is SQL Server's and required there; Dataset is a BigQuery query's default dataset
/// (the connection's when left out), which SQL Server refuses.</summary>
internal sealed record QueryArgs(string ConnectionId, string SessionId, string? Database, string Sql, string QueryId, int MaxRows, int TimeoutSeconds, int StartLine = 1, int MaxResultSets = 10,
    bool StopOnError = false, bool IncludeActualPlan = false, bool IncludeClientStatistics = false, bool IncludeLivePlan = false, bool DiscardResults = false, string? Dataset = null,
    long? MaximumBytesBilled = null, bool? Prices = null, int StartColumn = 1, string? Residence = null, int? WindowCacheMiB = null, BigQuery.BigQueryPreviewTarget? Preview = null,
    string? JobKey = null, bool NoDefaultDataset = false, bool NoSession = false, int? MaxTextChars = null, int? MaxDocumentChars = null, int? MaxBinaryBytes = null, bool ProbeTransactionFallback = false,
    bool ReadOnly = false, bool AllowDeclareInReadOnly = false, IReadOnlyList<LineMapSegment>? LineMap = null,
    IReadOnlyList<BigQuery.BigQueryQueryParameterDto>? Parameters = null, QueryRunHints? RunHints = null);
/// <summary>query.parse: SQL Server syntax-only parse (SET PARSEONLY ON) on an isolated non-pooled connection.</summary>
internal sealed record QueryParseArgs(string ConnectionId, string SessionId, string RequestId, string Database, string Sql, int StartLine = 1);
internal sealed record QueryParseResult(string Status, List<MessageEntry> Messages, bool MessagesTruncated, int CompletedBatches, int TotalBatches,
    long ElapsedMs, string CompletedAt, string Database);
/// <summary>query.session.close: Transaction "commit" commits the session's open transaction first; "rollback" is a plain close,
/// since SQL Server rolls back what a closed session left open. AbortOnRefusedCommit (default true) lets a BigQuery commit
/// refused on an unchecked session fall through to ending the session (docs/bigquery.md, Sessions); SQL Server ignores it,
/// since its failed commit keeps the session either way.</summary>
/// KeepJob (Leave it running) detaches a BigQuery job still running and leaves its session; CancelJob (Cancel the job) cancels
/// it, waits for its DONE and ends the session (docs/bigquery.md, Re-attaching to jobs). SQL Server refuses both.
internal sealed record SessionArgs(string SessionId, string? Transaction = null, bool? AbortOnRefusedCommit = null, bool? KeepJob = null, bool? CancelJob = null);
/// <summary>query.session.close's answer: Closed says a session was ended; Note, a BigQuery close's fixed code (with
/// BigQuery's message or the job id it names), tells what became of a commit or of the session's end.</summary>
internal sealed record SessionCloseResult(bool Closed, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] SessionCloseNote? Note = null);
/// <summary>commitNotApplied, committedBeforeCancel, outcomeUnknown, abortFailed or sessionExpired (src/shared/sessions.ts
/// turns each into text).</summary>
internal sealed record SessionCloseNote(string Code, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Message = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? JobId = null);
/// <summary>query.cancel. Detach (BigQuery only) ends the request with status detached and leaves its job running in
/// BigQuery, holding the tab's session (Close Results' Leave it running).</summary>
internal sealed record CancelArgs(string QueryId, bool? Detach = null, string? CloseId = null);
/// <summary>connections.disconnect's answer: FailedAborts counts the idle BigQuery sessions whose ABORT_SESSION failed.</summary>
internal sealed record DisconnectResult(bool Disconnected, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? FailedAborts = null);
/// <summary>A database, or for BigQuery a dataset with its location (absent when BigQuery names none).</summary>
internal sealed record DatabaseInfo(string Name, bool IsSystem, bool IsSnapshot, string? Location = null);
internal enum BigQueryDecimalKind { None, Numeric, BigNumeric, WideDecimal }
/// <summary>A result column as the grid sees it: wire is "text" (SSMS display text) or "binary"; role marks documents
/// (xml, json, plan), CLR UDTs and vectors, which are data, and the hidden columns (ResultTextWriter.Hidden): a row's tone
/// and a diff's suffix (old, mark, leftRow, rightRow). Of is the pair a diff's previous-value column (role old) belongs to.
/// SortKind is how its values compare (Results.ColumnTypes), set from DataType whoever builds the column; a provider with
/// another type system sets it when it does.</summary>
internal sealed record ResultColumn(string Name, string DataType, string Wire, string? Role = null, int? MaxLength = null, int? Precision = null, int? Scale = null, bool Nullable = true,
    ResultCollation? Collation = null, int? Of = null)
{
    public string SortKind { get; init; } = Results.ColumnTypes.SortKindOf(DataType);
    // A local pivot needs the provider's aggregate range even when both providers call a column NUMERIC.
    internal BigQueryDecimalKind BigQueryDecimal { get; init; }
}
/// <summary>A char, varchar, text, nchar, nvarchar or ntext column's collation as SqlClient read it from the result's
/// metadata (SqlClientCollation): its Windows locale id, SQL sort id (non-zero for SQL_ collations), the code page SqlClient
/// decodes char and varchar with (0 for UTF-8), whether it is a _UTF8 collation, and its comparison flags, SqlCompareOptions'
/// bits (IgnoreCase 1, IgnoreNonSpace 2, IgnoreKanaType 8, IgnoreWidth 16, BinarySort2 16384, BinarySort 32768).</summary>
internal sealed record ResultCollation(int Lcid, int SortId, int CodePage, bool Utf8, int Options)
{
    // SQL's TDS collation version affects backend comparisons only.
    internal int Version { get; init; }
}
/// <summary>A stored result set. rowsAvailable counts rows in sealed pages (what results.read can serve); main adds the
/// backend generation before the renderer sees it. Name is the query's own name for the set, from a #Name="…" marker comment
/// (ResultNames.cs): 1 to ResultNames.MaxChars characters, none of the refused ones; null (left out) when it has none.
/// ProjectedBytes is a windowed result's projected size in memory (its measured row cost times its rows), which the
/// renderer offers Load into memory under; null for any other result.</summary>
internal sealed record ResultDescriptor(uint ResultId, int Index, int BatchNumber, int Iteration, string Kind, IReadOnlyList<ResultColumn> Columns,
    long RowsRead, long RowsStored, long RowsAvailable, long BytesStored, long TruncatedCells, string State, string? Truncated, bool Incomplete, string? Name = null,
    string? Residence = null, long? RowsTotal = null, int? Revision = null, long? ProjectedBytes = null,
    string? TargetKey = null, int? StatementSlot = null, bool? RolledBackPreview = null);
internal sealed record ColumnInfo(string Name, string DataType);
internal sealed record TableColumnsResult(List<ColumnInfo> Columns, bool Truncated);
internal sealed record QueryFailure(string Code, string Message, int BatchNumber, int Iteration);
/// <summary>Seq orders it with the results.memory events: the status bar applies only a figure newer than the last it showed.
/// StoppedBytes is the figure the query stopped at for a budget reason, which a later limit change does not alter; null
/// (left out) otherwise.</summary>
internal sealed record ResultBudget(long UsedBytes, long GlobalBytes, long QueryBytes, long Seq, long? StoppedBytes = null);
/// <summary>The global results.memory EVENT: the budget's figures (what the status bar's ring charges) and, for the Memory
/// panel's Nerd metrics, what the store holds. It goes out at the same moments as before (docs/ipc.md, Global memory
/// events); the detail is read when it does.</summary>
internal sealed record ResultsMemoryEvent(long UsedBytes, long GlobalBytes, long Seq, ResultMemoryDetail Detail)
{
    [JsonPropertyOrder(-1)] public string Type => "results.memory";
}
/// <summary>LogicalBytes is the rows as read (their uncompressed pages), StoredBytes what holds them now: raw pages plus
/// compressed ones. CompressedBytes is the packed pages' size and PackedLogicalBytes the rows they hold; CacheBytes the
/// decompressed pages kept for reads. Largest names at most <see cref="Results.ResultStore.MaxLargest"/> results, largest
/// as read first. Baselines names every pinned baseline (at most <see cref="Results.ResultStore.MaxBaselines"/>),
/// independently of Largest so small baselines are always visible in the Memory popover.</summary>
internal sealed record ResultMemoryDetail(long LogicalBytes, long StoredBytes, long CompressedBytes, long PackedLogicalBytes, long CacheBytes,
    IReadOnlyList<ResultMemoryEntry> Largest, ResultCodecCounters Codec, ManagedHeap Heap, long WindowCacheBytes = 0,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<ResultMemoryBaseline>? Baselines = null,
    long BaselineUsedBytes = 0, long BaselineLimitBytes = 0);
/// <summary>State is "raw", "partial" (a pass stopped part way), "packed" or "unpacking"; Progress (0 to 100) only while unpacking. Live is true for a live
/// view's table, Baseline is true for a pinned baseline; left out otherwise.</summary>
internal sealed record ResultMemoryEntry(uint ResultId, long LogicalBytes, long StoredBytes, string State, int? Progress = null, bool? Live = null, bool? Baseline = null);
/// <summary>One pinned baseline held in the result store (<see cref="Results.ResultStore.MaxBaselines"/> at most).</summary>
internal sealed record ResultMemoryBaseline(uint ResultId, string Label, long Rows, long LogicalBytes, long StoredBytes, string State, long CreatedAt);
/// <summary>The page codec's counters since the backend started. Name and Level are left out while compression is off.
/// Times are in microseconds; LastUnpackMicroseconds is the last operation that unpacked a result (0 before one).</summary>
internal sealed record ResultCodecCounters(string? Name, int? Level, long PagesPacked, long PagesUnpacked, long PackInputBytes, long PackMicroseconds,
    long UnpackOutputBytes, long UnpackMicroseconds, long CacheHits, long CacheLookups, long LastUnpackMicroseconds)
{
    public static readonly ResultCodecCounters Off = new(null, null, 0, 0, 0, 0, 0, 0, 0, 0, 0);
}
/// <summary>The global explorer.index.memory EVENT: the shared index budget's figures and, for the Memory panel's Nerd metrics,
/// what the index holds (docs/ipc.md, Global memory events); the detail is read when the event goes out. Store is the saved
/// index on disk, left out until main has configured it.</summary>
internal sealed record IndexMemoryEvent(long UsedBytes, long GlobalBytes, long Seq, IndexMemoryDetail Detail,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IndexStoreStatus? Store = null)
{
    [JsonPropertyOrder(-1)] public string Type => "explorer.index.memory";
}
/// <summary>The global explorer.index.changed EVENT (docs/ipc.md, Global index events; <see cref="Search.IndexChangedNotifier"/>):
/// Reason is "attached" (Databases or Datasets name the units whose tier attached), "evicted" (Targets names the hydrated
/// targets that left memory) or "invalidated" (the index starts over). Sequence is the connection's attach sequence. Each list
/// holds at most 64 names; Truncated says there were more.</summary>
internal sealed record IndexChangedEvent(string ConnectionId, string Reason, long Sequence,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<string>? Databases = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<IndexChangedDataset>? Datasets = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<IndexChangedTarget>? Targets = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? Truncated = null)
{
    [JsonPropertyOrder(-1)] public string Type => "explorer.index.changed";
}
internal sealed record IndexChangedDataset(string Project, string Dataset);
internal sealed record IndexChangedTarget(string Project, string Dataset, string Name);
/// <summary>What every connection's index holds. Objects and definitions count each held table once (a shared resource set once);
/// Definitions and PackedDefinitions are objects, DefinitionTexts and PackedTexts the distinct texts behind them. PackedBytes is
/// what the packed texts cost and PackedTextBytes what they would as strings. Texts and References are the pool's distinct texts
/// and the references to them. RecordBytes (records, their slots, column types, keys and lookups less stubs and hot listings),
/// StubBytes (compact unit stubs), ListingBytes (hot SQL Server catalog listings), NameBytes, DefinitionBytes,
/// LeasedEvictedBytes (evicted tiers kept alive by active reader leases) and ReadingBytes (what reads still running added) add up
/// to the budget's use. ScratchBytes counts active cold-scan and read-alone scratch (held back inside the limit); PendingWriteBytes
/// counts queued saves and pendingPass2 bytes (overlapping held units, reported as a counter only); SqliteNativeBytes reports
/// SQLite's pinned connection caches outside the budget (~9 MiB while open, 0 store-less). Cut is definitions left out or cut
/// short, ChildrenLeftOut the held databases read without their children. Connections counts those whose index holds something.
/// LastBuildMs and LastSearchMs are left out before the first.</summary>
internal sealed record IndexMemoryDetail(int Connections, long Objects, int Texts, long References, long Definitions, long PackedDefinitions, long DefinitionTexts,
    long PackedTexts, long PackedBytes, long PackedTextBytes, long Cut, int ChildrenLeftOut, long RecordBytes, long NameBytes, long DefinitionBytes, long ReadingBytes,
    long? LastBuildMs = null, long? LastSearchMs = null,
    long StubBytes = 0, long ListingBytes = 0, long LeasedEvictedBytes = 0, long ScratchBytes = 0, long PendingWriteBytes = 0, long SqliteNativeBytes = 0);
/// <summary>The managed heap after the last collection (GC.GetGCMemoryInfo): committed bytes, and the free space inside
/// them the runtime keeps for reuse rather than returning to the operating system.</summary>
internal sealed record ManagedHeap(long CommittedBytes, long FreeBytes);
/// <summary>One line of the Messages tab: kind is "info" (Varia's row counts and notes), "print" (PRINT and RAISERROR with
/// severity 10 or less), "server" (SQL Server's other informational messages: warnings, SET STATISTICS output, DBCC, and the note that a
/// stopped BigQuery job may still run or be billed) or "error" (SQL errors, cancellation and timeout, shown in red).</summary>
internal sealed record MessageEntry(string Text, string Kind, int? Line = null, string? TargetKey = null, string? Dialect = null);
/// <summary>The query.execute summary: rows stay in the backend's result store and are read with results.read. CompletedAt
/// is the backend's local time with 7 fractional digits, as SSMS prints "Completion time:". Status is completed, completedWithErrors
/// (every batch ran and at least one raised an error; Error holds the errors and the first such batch), failed (an error
/// stopped execution: before the first batch, with stopOnError, or by closing the session), cancelled, or timedOut.
/// Spid (SqlConnection.ServerProcessId) and Login (SUSER_SNAME(), read with the SET prologue) are the session's, read once when
/// it opened; both are present while it is still open after the script. IndexStale numbers the newest stale mark the
/// connection's Search Objects index has not spent yet, so the renderer asks one stale-only build per new mark.</summary>
internal sealed record QueryResult(List<ResultDescriptor> ResultSets, int DiscardedResultSets, List<MessageEntry> Messages, long RecordsAffected, long ElapsedMs,
    string Status, QueryFailure? Error, int CompletedBatches, int TotalBatches, string Database, bool MessagesTruncated, ResultBudget Budget, string CompletedAt,
    int? Spid = null, string? Login = null, List<ResultDescriptor>? PlanSets = null, List<uint>? PlanOrder = null, Statistics.ClientStatisticsSample? ClientStatistics = null,
    BigQuery.BigQueryJobSummary? Job = null, long? IndexStale = null, BigQuery.BigQuerySessionInfo? BigQuerySession = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? TranCount = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? TranState = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? XactState = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? TranOpenedAt = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] QueryRunProof? RunProof = null);

internal sealed record MultiQueryTargetArgs(string TargetKey, string ConnectionId, string Label, string? Environment = null, string? Database = null,
    string? Dataset = null, long? MaximumBytesBilled = null, bool NoDefaultDataset = false);
/// <summary>Property names Sqlserver and Bigquery intentionally use lowercase 's'/'q' after the first letter so
/// JsonNamingPolicy.CamelCase maps them to "sqlserver" and "bigquery" under UnmappedMemberHandling.Disallow.</summary>
internal sealed record MultiQueryScripts(string Sqlserver, string Bigquery);
internal sealed record MultiQueryStartLines(int? Sqlserver = null, int? Bigquery = null);
internal sealed record QueryMultiArgs(string QueryId, string SessionId, string Mode, MultiQueryTargetArgs[] Targets, int? MaxRows, int? TimeoutSeconds,
    int MaxResultSets = 10, string? JobKey = null, bool? Sequential = null, bool? PreflightDryRun = null, bool? AutoCombine = null, bool? StopOnError = null,
    bool? DiscardResults = null, bool? Prices = null, string? Residence = null, int? WindowCacheMiB = null, string? Sql = null, int? StartLine = null,
    int? StartColumn = null, MultiQueryScripts? Scripts = null, MultiQueryStartLines? StartLines = null, int? MaxTextChars = null, int? MaxDocumentChars = null, int? MaxBinaryBytes = null,
    bool? ReadOnly = null, bool? AllowDeclareInReadOnly = null);
internal sealed record MultiTargetError(string Code, string Message, int? BatchNumber = null, int? Iteration = null, int? Line = null);
internal sealed record MultiTargetOutcome(string TargetKey, string Provider, string Label, string Status, int BatchesCompleted, int BatchesTotal,
    long RowsAffected, long ElapsedMs, List<uint> ResultSetIds, string? Environment = null, int? Spid = null, string? Login = null,
    long? BytesProcessed = null, BigQuery.BigQueryJobSummary? Job = null, MultiTargetError? Error = null);
internal sealed record QueryMultiResult(string Status, string Mode, List<MultiTargetOutcome> Targets, List<ResultDescriptor> ResultSets,
    int DiscardedResultSets, List<MessageEntry> Messages, bool MessagesTruncated, long ElapsedMs, ResultBudget Budget, string CompletedAt,
    List<string>? CombineWarnings = null);
internal sealed record ResultsCombineArgs(uint[] ResultIds, string? StatementName = null);
internal sealed record ResultsCombineResult(ResultDescriptor Descriptor, IReadOnlyList<string>? Warnings = null);
internal sealed record ResultSetMetaEvent(uint ResultId, bool RolledBackPreview)
{
    [JsonPropertyOrder(-1)] public string Type => "resultSet.meta";
}
internal sealed record MultiQueryTargetStateEvent(string TargetKey, string Phase, int BatchesCompleted, int BatchesTotal, long RowsAffected,
    int ResultSetCount, long ElapsedMs, long? BytesProcessed = null, string? ErrorCode = null, string? ErrorMessage = null)
{
    [JsonPropertyOrder(-1)] public string Type => "multiQuery.targetState";
}

internal sealed record SessionStateArgs(string SessionId, bool InspectXactState = false);
/// <summary>query.session.state: an idle session's @@TRANCOUNT, read on demand before it ends. Checked is false when the
/// session's SET options (SHOWPLAN_*, NOEXEC, PARSEONLY, FMTONLY) kept the SELECT from returning it; TransactionCount is
/// then 0 and the session may hold a transaction.</summary>
/// <summary>Job (BigQuery only): "running" while the tab's session holds a job running or detached in BigQuery, else "none".</summary>
internal sealed record SessionState(int TransactionCount, bool Checked, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Job = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? XactState = null);

internal sealed record TransactionActionArgs(string ConnectionId, string Action, string? SessionId = null, string? TabId = null);
internal sealed record TransactionActionResult(int TranCount, string TranState, string XactState,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? TranOpenedAt = null);
/// <summary>results.read: ViewId reads through a view of the result (results.view), FirstRow then counting view positions.</summary>
/// <summary>Viewer (1 to 2^31 - 1) names the grid, popout or Transpose reading, so a windowed result reads ahead for each apart.</summary>
internal sealed record ResultsReadArgs(uint ResultId, long FirstRow, int MaxRows, uint? ViewId = null, uint? Viewer = null);
internal sealed record ResultsReadResult(long NextRow, long RowsAvailable, bool Complete, int Pages, int Rows);
/// <summary>results.remoteQuery: a query over a windowed BigQuery result (docs/ipc.md). QueryId is its own, for query.cancel;
/// Generation is the source result's, which main checks before sending. Kind "load" (Load into memory) takes nothing more;
/// "view" (a sort or filter) takes 0 to 16 Sort keys and 0 to 16 Filters, at least one of either; "distinct" (a value list)
/// takes the Column, the other columns' Filters and, optionally, the Kept filters whose rows tick its values. JobKey (load only)
/// records its job for re-attaching. Fallback runs the original query again when its result table expired (BigQueryViewSql.CanFallBack).
/// "sample" (Load sample) takes Rows (1 to BigQueryViewSql.MaxSampleRows) and Method: "first" reads the first rows (tabledata.list,
/// free), "random" runs a TABLESAMPLE SYSTEM query. "rerun" takes nothing more: it runs the result's own statement again.</summary>
internal sealed record RemoteQueryArgs(string QueryId, uint ResultId, int Generation, string Kind, RemoteSortArgs[]? Sort = null, RemoteFilterArgs[]? Filters = null,
    int? Column = null, RemoteFilterArgs[]? Kept = null, bool? Fallback = null, string? JobKey = null, int? Rows = null, string? Method = null);
/// <summary>One sort key of a remote view: a column of the windowed result, ascending (NULL first) or descending (NULL last).</summary>
internal sealed record RemoteSortArgs(int Column, bool Descending);
/// <summary>One filter of a remote view or value list (results.view's ViewFilter, its values in a value list): Op "in" or
/// "notIn" keeps or drops the values at Rows of the value list List (a result a distinct query made for this column), and
/// NULL when Nulls says; "between" keeps the values from Rows[0]'s to Rows[1]'s of List; "groups" keeps what the ticks of
/// SnapshotId, a value list snapshot of List, keep. "in" and "notIn" with no Rows name no list.</summary>
internal sealed record RemoteFilterArgs(string Op, int Column, uint? List = null, int[]? Rows = null, bool? Nulls = null, uint? SnapshotId = null);
internal sealed record ResultsCloseArgs(uint[] ResultIds);
internal sealed record ResultsCloseResult(int Closed, long UsedBytes);
/// <summary>results.visibility: the results whose grids are shown in any window now, at most ResultVisibility.MaxResults
/// distinct ids. Source names the renderer load and Seq (1 to 2^31 - 1) orders its sets, so a late set never undoes a
/// newer one. Visible is how many ids the visible set holds; Applied is false for such a late set.</summary>
internal sealed record ResultsVisibilityArgs(string? Source, long? Seq, uint[]? Visible);
internal sealed record ResultsVisibilityResult(int Visible, bool Applied);
/// <summary>results.setMemoryLimit (main only): Tools › Options' limit in GiB, 0 for automatic, 0 to 1024.</summary>
internal sealed record ResultsMemoryLimitArgs(int? LimitGiB);
/// <summary>results.setMemoryLimit: whether the limit applied (false with the test hooks' fixed budget) and the figures now.</summary>
internal sealed record ResultsMemoryLimitResult(bool Applied, long GlobalBytes, long QueryBytes);
/// <summary>network.configure (main only): each use's route (Tools › Options › Environment › Network) and the proxy
/// sign-in. Mode is system, direct, manual (Proxy, Bypass) or automatic (Proxy as main's Chromium resolved it, absent for
/// direct). Bounds: NetworkRoutes' constants.</summary>
internal sealed record NetworkConfigureArgs(NetworkRoutesArgs? Routes, NetworkCredentialsArgs? Credentials);
internal sealed record NetworkRoutesArgs(NetworkRouteArgs? BigQuery, NetworkRouteArgs? BigQueryStorage, NetworkRouteArgs? Entra);
internal sealed record NetworkRouteArgs(string? Mode, string? Proxy = null, List<string>? Bypass = null);
/// <summary>Integrated: sign in to a proxy as the signed-in system user. User and Password: a proxy's own sign-in, which wins.</summary>
internal sealed record NetworkCredentialsArgs(bool? Integrated, string? User = null, string? Password = null, string? Proxy = null);
internal sealed record NetworkConfigureResult(bool Applied);
internal sealed record ResultsRowBytesArgs(uint ResultId, long FirstRow, int Count, uint? ViewId = null);
/// <summary>One results.view sort key: a column, its direction, and Mode "value" (by SQL type and collation), "chars" or
/// "bytes" (each cell's length; text and binary columns only, others sort by value).</summary>
internal sealed record ViewSortArgs(int Column, bool Descending, string Mode);
/// <summary>results.view: a view of a result sorted by 1 to 16 keys (distinct columns); Replaces names a view of the same
/// result that it supersedes (closed once this one exists).</summary>
internal sealed record ResultsViewArgs(uint ResultId, ViewSortArgs[] Sort, uint? Replaces = null, ViewFilterArgs[]? Filters = null);
/// <summary>One results.view filter (ViewFilter): Op "in", "notIn" or "between" on Column, with its values as base Rows
/// (and Nulls) or as the selected Cells; Op "duplicates" on Columns; Op "groups" on Column: the values a distinct
/// snapshot of that column (SnapshotId) ticks; or Op "keepRows", which names no column: the base Rows to keep (1 to 4,095),
/// or the rows the selected Cells cover; or Op "kind", only on a comparison (kind diff), which names no column: the Kinds of
/// row it keeps (1 to 4 of "same", "changed", "added", "removed"; a changed entry's halves are changed).</summary>
internal sealed record ViewFilterArgs(string Op, int? Column = null, int[]? Rows = null, bool? Nulls = null, ViewCellsArgs? Cells = null, int[]? Columns = null, uint? SnapshotId = null, string[]? Kinds = null);
/// <summary>Selected cells: 1 to 256 [first, count] ranges of positions in ViewId's order, or in the result's own.</summary>
internal sealed record ViewCellsArgs(long[][] Ranges, uint? ViewId = null);
/// <summary>A filter as the view applied it, its cells resolved to one base row per distinct value (Between: the lowest
/// and highest). A "groups" filter comes back as it was asked, with whether it keeps (else drops) the Values it names, NULL
/// among them (Nulls), and the one value's representative Row when it names exactly one besides NULL. A "keepRows" filter
/// comes back as the base Rows it keeps, ascending; a "kind" filter as its Kinds, in the order same, changed, added, removed.</summary>
internal sealed record ViewFilterResult(string Op, int? Column = null, int[]? Rows = null, bool? Nulls = null, int[]? Columns = null, uint? SnapshotId = null, bool? Keep = null, int? Values = null, int? Row = null, string? Digest = null,
    string[]? Kinds = null);
/// <summary>Rows is the view's row count; BaseRows the result's rows it was built from (those sealed then, Rows when it has
/// no filter); Complete says those were all the result's rows; Approximate says a key compared a truncated value's prefix
/// or an estimated length.</summary>
internal sealed record ResultsViewResult(uint ViewId, long Rows, long BaseRows, bool Complete, bool Approximate, ViewFilterResult[]? Filters = null);
internal sealed record ResultsViewCloseArgs(uint ResultId, uint[] ViewIds);
internal sealed record ResultsViewCloseResult(int Closed);
/// <summary>results.identify: how the result's rows are told apart, for highlights. By "auto" picks a unique key column, else
/// the whole row; "column" uses Column (unique or not); "row" hashes every value. The result must have finished loading.</summary>
internal sealed record ResultsIdentifyArgs(uint ResultId, string By, int? Column = null);
/// <summary>Column is the key column, or -1 for the whole row; Unique says no two rows share an identity; Approximate that a
/// truncated value's stored prefix was hashed.</summary>
internal sealed record ResultsIdentifyResult(int Column, bool Unique, bool Approximate, long Rows);
/// <summary>results.rowIds: the identities (results.identify) of up to 16,384 rows from FirstRow, view positions with ViewId.</summary>
internal sealed record ResultsRowIdsArgs(uint ResultId, long FirstRow, int Count, uint? ViewId = null);
internal sealed record ResultsRowIdsResult(long FirstRow, long[] Ids, long Rows);
/// <summary>results.findRows: every row (view position with ViewId) whose identity is one of Ids (1 to 10,000).</summary>
internal sealed record ResultsFindRowsArgs(uint ResultId, long[] Ids, uint? ViewId = null);
/// <summary>Positions ascend; Marks[k] is the index in Ids of position k's identity. Truncated: more than 100,000 rows matched
/// and only the first are listed.</summary>
internal sealed record ResultsFindRowsResult(long[] Positions, int[] Marks, bool Truncated, long Rows);
/// <summary>results.diff: compares two complete results (same query, cross-tab, or against a pinned baseline; Left the
/// earlier, Right the later) and stores the unified diff as a new derived result of the owning query budget (UnifiedDiff).
/// Owner names which of Left or Right owns the comparison (charging its query budget, never BaselineBudget); absent defaults
/// to the non-baseline side (or Right when neither is a baseline). Context is how many unchanged rows show around each change
/// (-1: all); Exact compares text character for character instead of by collation. Layout is "unified" (absent: two rows a
/// change) or "entry" (one row an entry, its old values in previous-value columns; at most UnifiedDiff.MaxEntryPairs pairs).
/// Replaces names a comparison of the same two results (either order) that this one replaces: while it is written the
/// query's limit is raised by that comparison's whole charge (ResultStore.Allow).</summary>
internal sealed record ResultsDiffArgs(uint Left, uint Right, bool Exact = false, int Context = 1, DiffMatchArgs? Match = null, string? Layout = null, uint? Replaces = null, uint? Owner = null);
/// <summary>results.pinBaseline: clones a complete in-memory query result into a dedicated bounded BaselineBudget.</summary>
internal sealed record ResultsPinBaselineArgs(uint ResultId, int Generation, string? Label = null);
internal sealed record ResultsPinBaselineResult(ResultDescriptor Descriptor, string Label, long CreatedAt, uint SourceResultId, long BaselineUsedBytes, long BaselineLimitBytes);
/// <summary>results.unpinBaseline: releases a pinned baseline by id.</summary>
internal sealed record ResultsUnpinBaselineArgs(uint ResultId, int Generation);
internal sealed record ResultsUnpinBaselineResult(bool Unpinned, long UsedBytes, long BaselineUsedBytes, long BaselineLimitBytes);
/// <summary>results.renameBaseline: renames an existing pinned baseline.</summary>
internal sealed record ResultsRenameBaselineArgs(uint ResultId, int Generation, string Label);
internal sealed record ResultsRenameBaselineResult(uint ResultId, string Label);
/// <summary>How results.diff matches rows: Mode "auto" (absent: auto), "position", "rows", or "columns" with 1 to 16
/// distinct pair indexes (ResultDiffer.MaxKeyColumns).</summary>
internal sealed record DiffMatchArgs(string Mode, int[]? Columns = null);
/// <summary>What matched rows: Mode "auto" with its key's name, "rows" (asked, or when auto found no key), "position", or
/// "columns" with the key columns' names (the second result's).</summary>
internal sealed record DiffMatchResult(string Mode, string[] Columns);
/// <summary>One pair's changed and soft (collation-only) cells.</summary>
internal sealed record DiffColumnChange(long Changed, long Soft);
/// <summary>Match is what matched rows; LeftOnly and RightOnly are the columns (at most 64 names each) without a namesake in
/// the other result, which are not compared; Soft counts values equal only by collation (case or trailing spaces, say).
/// Repeated counts entries whose key repeats (flagged dup), Possible the pairs of removed and added rows that look alike
/// (flagged poss), PossibleSkipped that too many unmatched rows were left to look; NothingPaired that both results have
/// rows and none matched. ColumnChanges is per pair; TrailingHidden the unchanged entries left out after the last row;
/// Layout the layout written ("unified" or "entry").</summary>
internal sealed record ResultsDiffResult(ResultDescriptor Descriptor, DiffMatchResult Match, long Same, long Changed, long Added, long Removed, long Soft, bool Approximate,
    string[] LeftOnly, string[] RightOnly, long Repeated, long Possible, bool PossibleSkipped, bool NothingPaired, DiffColumnChange[] ColumnChanges, long TrailingHidden,
    int[] Overview, long Units, string Layout = "unified");
/// <summary>results.diffSeek: either From (a position, -1 before the first) and Direction "next" or "previous", or PartnerOf
/// (a look-alike row's position); positions are a view's with ViewId, else stored rows of the comparison.</summary>
internal sealed record ResultsDiffSeekArgs(uint ResultId, uint? ViewId = null, long? From = null, string? Direction = null, long? PartnerOf = null);
/// <summary>The position landed on (Row), the pair index of its cell (Column: an added, removed or cut unit's is 0), the
/// unit's number (Index, 1 to Total), the change units in the view (Total) and the rows shown (Rows: the set's or the
/// view's, which main checks Row against); or None (nothing found), or Hidden (the partner exists but the view hides it).</summary>
internal sealed record ResultsDiffSeekResult(long? Row = null, int? Column = null, long? Index = null, long? Total = null, bool? None = null, bool? Hidden = null, long? Rows = null);
/// <summary>One results.pivot value: Aggregate "count", "countDistinct", "sum", "avg", "min" or "max" of Column; "count"
/// without a column counts rows.</summary>
internal sealed record PivotValueArgs(string Aggregate, int? Column = null);
/// <summary>results.pivot: groups a complete result's rows (ViewId's, in its order, when given) by up to 8 Rows columns and
/// a Column column, and stores 1 to 16 Values of each group as a new result of the query (PivotOutput).</summary>
internal sealed record ResultsPivotArgs(uint ResultId, int[] Rows, PivotValueArgs[] Values, int? Column = null, uint? ViewId = null);
/// <summary>Descriptor is the pivot's result (kind "pivot"); Rows the source rows pivoted; RowGroups and ColumnGroups how many
/// distinct groups it has (all shown: a pivot past its bounds is refused); Approximate that a value compared was a truncated
/// value's stored prefix.</summary>
internal sealed record ResultsPivotResult(ResultDescriptor Descriptor, long Rows, long RowGroups, long ColumnGroups, bool Approximate);
/// <summary>results.search: the cells whose grid text contains Text (1 to 1,024 characters), searched through ViewId's order
/// when it is given (rows are then view positions). It returns up to MaxMatches (1 to 10,000) of them in whole rows: from
/// FromRow on, or with Backward the last ones before FromRow.</summary>
internal sealed record ResultsSearchArgs(uint ResultId, string Text, long FromRow, int MaxMatches, bool Backward = false, uint? ViewId = null);
/// <summary>Rows is how many rows were searched (the rows sealed so far, or the view's); Total counts every match among them;
/// MatchRows[k] and MatchColumns[k] are the run's matches in row then column order, First the matches before the run's
/// first (when it is empty, those before FromRow). Complete says the rows searched were all the result's; Approximate that
/// a truncated value was searched by its stored prefix. MatchedColumns lists every distinct column that held a match
/// across the searched rows, ascending.</summary>
internal sealed record ResultsSearchResult(long Rows, long Total, long First, long[] MatchRows, int[] MatchColumns, bool Complete, bool Approximate, int[] MatchedColumns);
/// <summary>results.profile: aggregates for 0 to 32 distinct columns over a result's rows, or its view's (ViewId); 0 columns
/// answers only the rows' byte sizes.</summary>
internal sealed record ResultsProfileArgs(uint ResultId, int[] Columns, uint? ViewId = null);
/// <summary>Minimum, maximum and average of a length (characters, DATALENGTH, or a row's bytes); Exact is false when any
/// figure counted was an estimate.</summary>
internal sealed record ProfileLengths(long Min, long Max, double Average, bool Exact);
/// <summary>Counts in equal buckets from Low to High (both included) of a column's values ("value"), instants in .NET
/// ticks ("time"), characters ("chars") or bytes ("bytes").</summary>
internal sealed record ProfileHistogram(string Basis, double Low, double High, long[] Counts);
/// <summary>One column's profile: Values non-NULL cells and Nulls the rest; Distinct, exact unless DistinctExact is false (an
/// estimate past 16,384); Min and Max as display text (binary as 0x hex), at most 256 characters and "…"; Approximate
/// when a truncated cell's stored prefix took part. Chars and Bytes are null for columns that are neither text nor
/// binary, Histogram for those with nothing to bucket.</summary>
internal sealed record ColumnProfile(int Column, long Values, long Nulls, long Distinct, bool DistinctExact, string? Min, string? Max, bool Approximate,
    ProfileLengths? Chars, ProfileLengths? Bytes, ProfileHistogram? Histogram);
/// <summary>Rows profiled (the view's, or the rows sealed when it ran), whether they were all the result's, the rows' byte
/// sizes (null without rows), and the columns asked for, in order.</summary>
internal sealed record ResultsProfileResult(long Rows, bool Complete, ProfileLengths? RowBytes, ColumnProfile[] Columns);
/// <summary>results.selectionStats: live selection summary over 1 to 64 selection parts of a stored result or view (ViewId).</summary>
internal sealed record ResultsSelectionStatsArgs(uint ResultId, CopyPartArgs[] Parts, uint? ViewId = null, bool Rotated = false, int? MaxScanCells = null);
/// <summary>Selection summary figures: exact scaled decimal sum/min/max when numeric cells were scanned, avg rounded to
/// at most 6 fractional digits, distinct count (exact up to 16,384, HyperLogLog estimate above), and scan bounds.</summary>
internal sealed record ResultsSelectionStatsResult(long Cells, long ScannedCells, long NonNull, long Distinct, bool DistinctExact, long NumericCount,
    string? Sum = null, string? Avg = null, string? Min = null, string? Max = null, long? NonFinite = null, bool Partial = false, bool? TimedOut = null);
/// <summary>results.distinct: keeps one column's distinct values over a result's rows, or its view's (ViewId), as a
/// snapshot read by window. KeptViewId, another view of the result, starts each value (and NULL) ticked when one of that
/// view's rows holds it; without it every value starts ticked.</summary>
internal sealed record ResultsDistinctArgs(uint ResultId, int Column, uint? ViewId = null, uint? KeptViewId = null);
/// <summary>The snapshot's id; rows grouped (the view's, or the rows sealed when it ran) and whether they were all the
/// result's; Nulls counts NULL and unreadable cells; Distinct the values; Approximate when a truncated value compared by
/// its stored prefix; Checked the values ticked and NullsChecked NULL's tick.</summary>
internal sealed record ResultsDistinctResult(uint SnapshotId, long Rows, bool Complete, long Nulls, long Distinct, bool Approximate, long Checked, bool NullsChecked);
/// <summary>results.distinctRead: 1 to 512 values from Offset in Order ("count" or "value"), among those whose display text
/// contains Search (1 to 1,024 characters) when given.</summary>
internal sealed record ResultsDistinctReadArgs(uint ResultId, uint SnapshotId, string Order, long Offset, int Count, string? Search = null);
/// <summary>A distinct value: its group (its place in value order), its representative base row (the lowest holding it),
/// its display text (binary as 0x hex, at most 256 characters and "…"), how many rows hold it, and its tick.</summary>
internal sealed record DistinctValue(int Group, int Row, string Text, long Count, bool Checked);
/// <summary>Total counts the values the search kept (every value without one); Values are the window asked, at most Count
/// of them from Offset; Checked and NullsChecked are the ticks as results.distinct reports them.</summary>
internal sealed record ResultsDistinctReadResult(long Total, long Offset, DistinctValue[] Values, long Checked, bool NullsChecked);
/// <summary>results.distinctTick: ticks (Checked) or clears values in one mode at most: 1 to 512 Groups; every value (All),
/// only those whose text contains Search with one; 1 to 512 sorted, disjoint Ranges of [offset, count] in the list Order
/// reads (searched with Search), which Toggle ticks when any of them, or NULL when Nulls is given, is cleared and else clears;
/// or Invert, which flips every value. Nulls sets NULL's tick, alone or with a mode.</summary>
internal sealed record ResultsDistinctTickArgs(uint ResultId, uint SnapshotId, bool Checked, int[]? Groups = null, bool? All = null, string? Search = null, bool? Nulls = null,
    string? Order = null, long[][]? Ranges = null, bool? Toggle = null, bool? Invert = null);
internal sealed record ResultsDistinctTickResult(long Checked, bool NullsChecked);
/// <summary>results.distinctClose: 1 to 64 snapshot ids of one result.</summary>
internal sealed record ResultsDistinctCloseArgs(uint ResultId, uint[] SnapshotIds);
internal sealed record ResultsDistinctCloseResult(int Closed);
/// <summary>results.rowBytes: Bytes[k] is row FirstRow + k's sum of DATALENGTH over its cells (NULL counts 0; xml and json
/// as their text, some sql_variant base types estimated: docs/ipc.md, Cell lengths and row sizes); it stops at the rows sealed
/// so far. Estimated lists, in order, the rows of the range whose sum includes an estimate.</summary>
internal sealed record ResultsRowBytesResult(long FirstRow, long[] Bytes, long RowsAvailable, long[] Estimated);
/// <summary>A piece of a copy: inclusive row ranges (a last row of 2^53 - 1 runs to the end) by inclusive column ranges.</summary>
internal sealed record CopyPartArgs(long[][] Rows, int[][] Columns);
/// <summary>results.copy (main only): the parts' text streams as DATA; eol is "crlf" or "lf".</summary>
/// ViewId copies through a view of the result (results.view): rows are view positions.
/// Transposed copies the parts as a transposed grid draws them: a line per column and a field per row, for the rows at the
/// view's first 4,095 positions; HeaderColumn (with Transposed only) names the fields by that column's values.
internal sealed record ResultsCopyArgs(uint ResultId, CopyPartArgs[] Parts, bool Headers, string Eol, long MaxBytes, uint? ViewId = null, bool Transposed = false, int? HeaderColumn = null, string? Format = null, string? Dialect = null, string? TableName = null, bool Distinct = false);
/// <summary>results.export (main only): Path comes from main's save dialog; Format is csv, tsv, json or xlsx; NullText is
/// "empty" or "NULL"; TemporaryId (32 hex digits) names the temporary file, .varia-{id}.tmp beside the target, which main
/// removes if the backend dies while writing it. For xlsx, ResultIds (1 to 64 distinct ids, first equal to ResultId),
/// optional SheetNames (at most 128 chars each), optional per-sheet ViewIds (matching length, null or > 0), and optional
/// per-sheet SheetTransposed/SheetHeaderColumns export multiple in-memory results into one workbook.</summary>
/// ViewId saves a view's rows, in its order (single result only).
/// Transposed and HeaderColumn are as results.copy's (single result only).
internal sealed record ResultsExportArgs(uint ResultId, string Path, string Format, bool Headers, string NullText, string TemporaryId, uint? ViewId = null, bool Transposed = false, int? HeaderColumn = null,
    uint[]? ResultIds = null, string[]? SheetNames = null, uint?[]? ViewIds = null, bool[]? SheetTransposed = null, int?[]? SheetHeaderColumns = null);
/// <summary>Rows are the source rows written; Capped those a transposed job left out for lying past the rows a transposed
/// grid draws (0 otherwise). Sheets, XlsxRowsTruncated and XlsxColumnsTruncated are present when an Excel workbook exports
/// multiple sheets or reaches Excel's per-sheet row/column limits.</summary>
internal sealed record ResultsJobResult(long Rows, long Bytes, long TruncatedCells, bool Partial, long Capped = 0,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? NullsOmitted = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? Sheets = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? XlsxRowsTruncated = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? XlsxColumnsTruncated = null);
/// <summary>debug.results.synthesize (VARIA_BACKEND_TEST_HOOKS=1 only). Pack packs the stored result's pages before it
/// answers (the benchmarks' packed result), as the policy would once it went idle.</summary>
internal sealed record SynthesizeArgs(string Shape, int Rows, bool Pack = false);

/// <summary>live.subscribe (results port only; docs/ipc.md, Live subscriptions). Args are read per source
/// (Live/LiveService.cs), so each source's members are checked and unknown ones refused.</summary>
internal sealed record LiveSubscribeArgs(string SubscriptionId, string ConnectionId, string Source, LiveProbeArgs[] Probes, JsonElement? Args = null, string? Resume = null);
/// <summary>One probe's settings: IntervalMs is required on subscribe and optional in an update. Clear (updates only) names
/// settings to drop (sort, view, filter): an absent member keeps its setting, so null cannot mean "none".</summary>
internal sealed record LiveProbeArgs(string Probe, int? IntervalMs = null, bool? Paused = null, LiveSortArgs[]? Sort = null, string? View = null, LiveFilterArgs? Filter = null,
    string[]? Clear = null);
/// <summary>A sort key; Table (a snapshot table's index) limits it to that table, else it sorts every snapshot table with the column.</summary>
internal sealed record LiveSortArgs(string Column, bool Descending, int? Table = null);
internal sealed record LiveFilterArgs(string Text, string[]? Columns = null);
/// <summary>live.update: Source repeats the subscription's.</summary>
internal sealed record LiveUpdateArgs(string SubscriptionId, string Source, bool? Paused = null, LiveProbeArgs[]? Probes = null, bool? Refresh = null, LiveTrackArgs[]? Track = null,
    JsonElement? Args = null);
/// <summary>The rows to follow across revisions of one keyed snapshot table: key texts joined with U+001F. Linger: how many
/// of the first keys stay one revision when they leave (a table that keeps departed rows); all of them when absent.</summary>
internal sealed record LiveTrackArgs(string Probe, int Table, int Seq, string[] Keys, int? Linger = null);
/// <summary>debug.synthetic's args (test hooks only). Start is a live start (Live/LiveStart.cs): "beginning", {tail} or {before}.</summary>
internal sealed record SyntheticLiveArgs(int? Rows = null, int? TickMs = null, int? EndAfterTicks = null, int? ErrorEvery = null, int? LogRows = null, int? LogLevel = null,
    int? LateEvery = null, JsonElement? Start = null);
/// <summary>The Activity Monitor's args (src/shared/activity/schema.ts, activityLiveArgsSchema): one filter per table, and the
/// session the sessions probe's two series follow (0: none). Activity/ActivityReader.cs checks them as zod does.</summary>
internal sealed record ActivityLiveArgs(List<ActivityFilterDto?>? Filters = null, int? FocusSession = null);
/// <summary>ssis.operations' args (src/shared/ssis/schema.ts SsisOperationsArgs): the Operations view's filters, each absent one
/// no filter. Live/SsisOperations.cs re-checks every member and bound.</summary>
internal sealed record SsisOperationsLiveArgs(string[]? Kinds = null, int[]? Statuses = null, string? Folder = null, string? Project = null, string? Package = null, bool? Prefix = null,
    string? Caller = null, int? WindowHours = null, int? Limit = null);
/// <summary>ssis.execution's args (src/shared/ssis/schema.ts SsisExecutionLiveArgs): follows one active execution.</summary>
internal sealed record SsisExecutionLiveArgs(long ExecutionId, int[]? Types = null, string? Source = null);
/// <summary>ssis.watched's args (src/shared/ssis/schema.ts SsisWatchedLiveArgs): watched execution ids for the status bar.</summary>
internal sealed record SsisWatchedLiveArgs(long[]? Watch = null);

/// <summary>explorer.children: refs are flat records (no polymorphic converters), validated by ExplorerRefs against the catalogue.</summary>
/// <summary>GroupBySchema: Group by Schema is on (true only), for a database and the folders below it.</summary>
internal sealed record ExplorerChildrenArgs(string ConnectionId, string RequestId, NodeRefDto Node, string? Subtype = null, string? Cursor = null, int? PageSize = null,
    ExplorerFilterDto? Filter = null, bool? GroupBySchema = null);
/// <summary>An object node (Type "object", Object) or a folder below its nearest object (Type "folder", Owner, Folder).</summary>
internal sealed record NodeRefDto(string Type, ObjectRefDto? Object = null, ObjectRefDto? Owner = null, string? Folder = null);
/// <summary>SsisFolder and SsisProject name an SSIS Catalog object's folder and project (the ssis* scopes); Project, Dataset and
/// Table a BigQuery object's project, dataset and (for a column) table (the bq* scopes); null elsewhere.</summary>
internal sealed record ObjectRefDto(string Kind, string? Database = null, string? Schema = null, string? Name = null, ParentRefDto? Parent = null, string? SsisFolder = null,
    string? SsisProject = null, string? Project = null, string? Dataset = null, string? Table = null);
internal sealed record ParentRefDto(string Kind, string Schema, string Name);
internal sealed record ExplorerFilterDto(TextFilterDto? Name = null, TextFilterDto? Schema = null, TextFilterDto? Owner = null, DateFilterDto? Created = null, TextFilterDto? Category = null);
internal sealed record TextFilterDto(string Op, string Value);
internal sealed record DateFilterDto(string Op, string Value, string? Value2 = null);
/// <summary>One tree node. Created is server local time, yyyy-MM-ddTHH:mm:ss. Database: a database node's runtime state.
/// ConnectDenied: a login denied CONNECT SQL, sent only when true (Status says disabled when it is disabled too).</summary>
internal sealed record ExplorerNode(NodeRefDto Ref, string Label, string Icon, bool HasChildren, string? Sublabel = null, string? Detail = null, string? Subtype = null,
    string? Status = null, string? Created = null, ExplorerDatabase? Database = null, bool? ConnectDenied = null, string? JobId = null,
    string? JobCategory = null);
/// <summary>A database's runtime state as the listing read it (sys.databases' state, user_access, is_read_only and
/// is_in_standby), in the shape of the live status rows, so the renderer's action rules can take the newer of the two.</summary>
internal sealed record ExplorerDatabase(int State, int UserAccess, bool ReadOnly, bool Standby);
/// <summary>A catalog failure, returned as a value so its code reaches the tree row.</summary>
internal sealed record ExplorerError(string Code, string Message, bool Retryable, string? Action = null);
/// <summary>A page of children: static folders first (first page only), then rows. Total is on the first page only.</summary>
internal sealed record ExplorerChildrenResult(List<ExplorerNode> Nodes, long ElapsedMs, string? Cursor = null, int? Total = null, ExplorerError? Error = null);
/// <summary>explorer.peek (src/shared/explorer/peek.ts): an object's Properties facts and lists and, for modules, its text. Cancellation is a CANCEL frame for the request (or varia:explorer-cancel), as explorer.children's.</summary>
internal sealed record PeekArgs(string ConnectionId, string RequestId, ObjectRefDto Target);
/// <summary>Facts: fact id to a string, bool, whole number or null, for the facts the server's band has. Definition: a module's
/// text, absent when it is encrypted or hidden, or only its first page when DefinitionLength is set: the whole text's length in
/// UTF-16 code units, with DefinitionStamp, its modify_date in Unix ms (explorer.peekDefinition reads the rest). Facts are empty
/// with an Error. Lists: the kind's lists by id. Refused: the optional groups whose statement the login was refused (their facts are absent).</summary>
internal sealed record PeekResult(Dictionary<string, object?> Facts, long ElapsedMs, string? Definition = null, long? DefinitionLength = null, long? DefinitionStamp = null,
    ExplorerError? Error = null, Dictionary<string, PeekList>? Lists = null, List<string>? Refused = null);
/// <summary>explorer.peekDefinition: a page of a module kind's text from Offset (UTF-16 code units, past explorer.peek's first page,
/// below the catalogue's longest text). Cancellation as explorer.peek's.</summary>
internal sealed record PeekDefinitionArgs(string ConnectionId, string RequestId, ObjectRefDto Target, int Offset);
/// <summary>At most the catalogue's page of text from the offset (absent when the module has no visible text now), never ending
/// inside a surrogate pair before the end, with the whole text's length and modify_date (Unix ms) now. Length and Stamp are 0 with an Error.</summary>
internal sealed record PeekDefinitionResult(string? Text, long Length, long Stamp, long ElapsedMs, ExplorerError? Error = null);
/// <summary>One of a peek's lists: its rows (values by the list's column formats); Truncated when there were more than the
/// catalogue keeps; Unread, for a login's User mapping, the databases that could not be read.</summary>
internal sealed record PeekList(List<object?[]> Rows, bool? Truncated = null, int? Unread = null);
/// <summary>explorer.peekDependencies (its args are PeekArgs): what the object references and the tables its foreign keys
/// point at (Uses), and what references it or points at it by a foreign key (UsedBy), each truncated when there were more.
/// Both lists are empty with an Error.</summary>
internal sealed record PeekDependenciesResult(List<PeekDependency> Uses, List<PeekDependency> UsedBy, long ElapsedMs, bool? UsesTruncated = null, bool? UsedByTruncated = null, ExplorerError? Error = null);
/// <summary>One object on Peek's Dependencies tab and in View Dependencies' tree: Database and Server name another database or a
/// linked server; Kind is its Object Explorer kind when it is in this database and listed by name (a DML trigger with its table's
/// or view's Parent), with the Subtype the tree gives it; ForeignKey is true when a foreign key makes the link. Type is the
/// object's sys.objects type (trimmed; absent when SQL Server did not resolve the reference here), and SchemaBound is true for a
/// schema-bound reference (sys.sql_expression_dependencies, or a column or parameter of a type).</summary>
internal sealed record PeekDependency(string Name, string? Schema = null, string? Database = null, string? Server = null, string? Kind = null, bool? ForeignKey = null, string? Subtype = null,
    string? Type = null, bool? SchemaBound = null, ParentRefDto? Parent = null, string? ParentSubtype = null);
/// <summary>explorer.dependencies (src/shared/explorer/dependencies.ts): one level of View Dependencies' tree for an object of a kind
/// whose Peek has the Dependencies tab, Direction "uses" (what it depends on) or "usedBy" (what depends on it). Cancellation as explorer.peek's.</summary>
internal sealed record DependenciesArgs(string ConnectionId, string RequestId, ObjectRefDto Target, string Direction);
/// <summary>At most the catalogue's level of objects in name order, Truncated when there were more; empty with an Error.</summary>
internal sealed record DependenciesResult(List<PeekDependency> Items, long ElapsedMs, bool? Truncated = null, ExplorerError? Error = null);

/// <summary>explorer.index: (re)builds the connection's object index, with module definitions unless Definitions is false. It
/// sends droppable explorer.index.progress EVENTs and answers once every database was read or skipped; a newer build of the
/// same connection, Stop, or a disconnect ends it (CANCELLED), keeping what it read.</summary>
/// <summary>BigQuery only (SQL Server refuses them): StarredProjects names the user's starred projects (indexed with details even if
/// projects.list does not return them), AllProjects discovers every accessible project via projects.list (default true), MaxProjects
/// caps how many accessible projects discovery keeps (1..BigQueryIndexLimits.MaxProjectsCap, default BigQueryIndexLimits.MaxProjects),
/// Scope re-reads one project or dataset (Object Explorer's Refresh, re-reading every object in it), and Stale re-reads only the datasets DDL marked.</summary>
/// <summary>Bulk: pass 2 reads these locations' details with the billed INFORMATION_SCHEMA queries (a full build only, after
/// bigquery.indexEstimate and the cost prompts).</summary>
/// <summary>Stale (either engine): a check rather than a full build: BigQuery re-reads the datasets DDL marked and re-lists those a
/// search found due; SQL Server verifies the databases DDL marked or a search found due, and with it Database (Object Explorer's
/// Refresh on a database, at most 128 characters) or CheckAll (on the server) checks that database or every one, whatever its age.</summary>
/// <summary>MemoryLimitMiB (either engine): the memory every connection's index shares, as Options sets it
/// (ObjectIndexLimits.MinMemoryMiB..MaxMemoryMiB); it applies from this build on, and absent leaves the limit as it is.</summary>
/// <summary>Refresh (BigQuery, with Scope and without MissingOnly): the scoped read is one the user asked for (Ctrl+Shift+R, Object
/// Explorer's Refresh), which may write again a dataset the saved index flagged too large; an automatic scoped read never does.</summary>
/// <summary>SkipShortLived (BigQuery only, SQL Server refuses it): Options' objectExplorer.search.bigQuerySkipShortLived, leaving out tables
/// made to expire within 24 hours of their creation; it is one backend-wide value that applies from this build on, and absent leaves it as it is.</summary>
internal sealed record ObjectIndexArgs(string ConnectionId, string RequestId, bool? Definitions = null, List<string>? StarredProjects = null, bool? AllProjects = null,
    BigQueryIndexScope? Scope = null, bool? Stale = null, BigQueryBulkArgs? Bulk = null, int? MaxProjects = null, bool? MissingOnly = null, int? MemoryLimitMiB = null,
    string? Database = null, bool? CheckAll = null, bool? Refresh = null, bool? SkipShortLived = null);
/// <summary>A BigQuery refresh's scope: a project, or one of its datasets.</summary>
internal sealed record BigQueryIndexScope(string Project, string? Dataset = null);
/// <summary>The bulk path's locations, as bigquery.indexEstimate answered them; the cap every job carries (a connection's own wins); and
/// the estimate the cost prompts showed (BudgetBytes), which the build's jobs together never bill more than.</summary>
internal sealed record BigQueryBulkArgs(List<BigQueryIndexLocation> Locations, long? MaximumBytesBilled = null, long? BudgetBytes = null);
/// <summary>A project's location (US, EU, us-central1, …), whose region-scoped INFORMATION_SCHEMA the bulk path reads.</summary>
internal sealed record BigQueryIndexLocation(string Project, string Location);
/// <summary>bigquery.indexEstimate: what a full build's bulk path would bill, for the cost prompts: Definitions and StarredProjects as the
/// build will send them.</summary>
internal sealed record BigQueryIndexEstimateArgs(string ConnectionId, bool? Definitions = null, List<string>? StarredProjects = null);
/// <summary>The locations to read (datasets.list's, at most 64; Cut when there were more, whose datasets pass 2 reads with free calls)
/// and their queries' estimate, each at least BigQuery's 10 MiB per view read. A location whose dry run failed is left out.</summary>
internal sealed record BigQueryIndexEstimateResult(List<BigQueryIndexLocation> Locations, BigQuery.BigQueryDryRunResult Estimate, bool Cut, long ElapsedMs);
/// <summary>The last full build's bulk path: the locations read billed, and the first failure of those that fell back to free calls.</summary>
internal sealed record BigQueryBulkStatus(int Locations, int Failed = 0, string? Code = null, string? Message = null);
/// <summary>A database the index could not read: its code (NO_DB_ACCESS, TIMEOUT, TOO_LARGE, CATALOG_ERROR) and a sentence.</summary>
/// <summary>Agent: SQL Server Agent's objects were left out, not the database named (msdb, where they are read).</summary>
/// <summary>Project: a BigQuery dataset's project (Database is the dataset, or empty when the project's listing failed).</summary>
internal sealed record ObjectIndexSkip(string Database, string Code, string Message, bool? Agent = null, bool? Ssis = null, string? Project = null, bool? Details = null);
/// <summary>The index as a search finds it. State: none (never built), building, or ready. BuiltAt: UTC, when the last build ended.</summary>
/// <summary>BigQuery: Databases and Indexed count datasets; Phase is projects, names (pass 1) or details (pass 2) while building; NamesOnly lists
/// projects whose details could not be read due to the memory budget; Bulk is the last full build's billed bulk path, when it ran;
/// Projects counts the distinct projects held in the index; StaleMark numbers the newest DDL stale mark a stale-only build has not spent yet (absent when none is left);
/// Stopped is true when the last full build was stopped before it finished, so the index holds only what it read (absent otherwise);
/// SavedAt (UTC) is when the oldest dataset loaded from the saved index that no listing has checked yet was read (absent when none is).</summary>
/// <summary>Freshness (either engine, docs/object-search.md, Freshness): ReadAt (UTC) is when the oldest held database or dataset was
/// read, and Saved true when that read came from the saved index; CheckedAt (UTC) is when the unit checked longest ago was last
/// confirmed against its source; Checking is true while a check runs; Stale counts units marked (DDL, or due by age) and not yet
/// checked, and Unverified those that cannot be checked yet (a SQL Server read with no fingerprint, or a unit flagged
/// too_large / names_too_large on disk on either SQL Server or BigQuery; loaded-unchecked BigQuery datasets use SavedAt). Each absent when there is nothing to say.</summary>
/// <summary>LeftOut: the definitions (counted in Cut too) left out whole because the index's memory ran out, and LeftOutIn the
/// databases (BigQuery: datasets) they belong to (the server's own and the system objects are in none); each absent when zero.
/// KeyReset is IndexStoreStatus's, for the index line. OnDiskUnits counts stub-only units searched on disk (past the names cap);
/// LeftOutUnits counts units with non-memory left-out parts (distinct from memory-cut LeftOut definitions) with LeftOutCauses
/// naming the distinct causes ("diskSpace", "diskLimit", "damage", "namesBound"); StoreState carries a store-level
/// problem ("heldElsewhere", "damaged", "unavailable"). ShortLivedLeftOut (BigQuery) counts the short-lived tables the held datasets'
/// last listings left out, by Options' choice rather than for want of room. Each absent when zero/none.</summary>
internal sealed record ObjectIndexStatus(string State, int Databases, int Indexed, int Objects, int Modules, int Cut, List<ObjectIndexSkip> Skipped, bool Definitions, string? BuiltAt = null,
    string? Provider = null, string? Phase = null, List<string>? NamesOnly = null, BigQueryBulkStatus? Bulk = null, int? Projects = null, long? StaleMark = null, bool? Stopped = null,
    int? LeftOut = null, int? LeftOutIn = null, string? SavedAt = null, string? ReadAt = null, bool? Saved = null, string? CheckedAt = null, bool? Checking = null,
    int? Stale = null, int? Unverified = null, bool? KeyReset = null, int? OnDiskUnits = null, int? LeftOutUnits = null, List<string>? LeftOutCauses = null, string? StoreState = null,
    int? ShortLivedLeftOut = null);
internal sealed record ObjectIndexResult(ObjectIndexStatus Status, long ElapsedMs);
/// <summary>explorer.indexStatus: what a connection's index holds now, without building or searching.</summary>
internal sealed record ObjectIndexStatusArgs(string ConnectionId);
/// <summary>explorer.search: In is names, definitions or all; Kinds and Database narrow it; Limit is at most 1000 hits; Match is
/// exact (the default) or fuzzy, which adds approximate name matches and cannot go with Regex; Surface is quick, explorer or tab:&lt;id&gt;
/// (at most 48 characters) and only tab: starts a live on-disk scan; IgnoreDeclaration (default true) skips a SQL module's own
/// CREATE/ALTER name header when matching definitions.</summary>
internal sealed record ObjectSearchArgs(string ConnectionId, string RequestId, string Text, bool? CaseSensitive = null, bool? WholeWord = null, bool? Regex = null, string? In = null,
    List<string>? Kinds = null, string? Database = null, int? Limit = null, string? Match = null, string? Project = null, string? Dataset = null, string? Surface = null,
    bool? IgnoreDeclaration = null);
/// <summary>Internal key identifying a sent hit for in-place cold definition patches: unit key, read stamp and entry index.</summary>
internal sealed record SearchHitKey(string Unit, long Stamp, int Entry);
/// <summary>A cold definition match patching an already-sent row in place; never adds to Total.</summary>
internal sealed record ObjectSearchPatch(SearchHitKey Key, DefinitionMatch Definition);
/// <summary>Live cold scan continuation state returned by explorer.search for a tab: surface.</summary>
internal sealed record ObjectSearchColdState(string SearchId, int UnitsDone, int UnitsTotal, bool Done);
/// <summary>explorer.search.more: fetches the next bounded batch of cold hits and patches for a live search.</summary>
internal sealed record ObjectSearchMoreArgs(string ConnectionId, string SearchId);
internal sealed record ObjectSearchMoreResult(List<ObjectSearchHit> Hits, List<ObjectSearchPatch> Patches, int TotalAdded, bool Partial, bool Done, long ElapsedMs, int UnitsDone, int UnitsTotal,
    int? ChangedDatabases = null, long? StaleMark = null);
/// <summary>explorer.search.close: cancels any slice in flight and releases a live cold search (control lane).</summary>
internal sealed record ObjectSearchCloseArgs(string ConnectionId, string SearchId);
internal sealed record ObjectSearchCloseResult(bool Closed);
/// <summary>A definition's first match: its line and column (1-based), part of its line with the match's [start, length] in it,
/// whether the line goes on before or after the part, the matches counted (at most 999), and whether the definition was cut.
/// Uncounted (true or absent): the search's budget ran out before the count reached the definition's end, so Matches is only
/// a lower bound.</summary>
internal sealed record DefinitionMatch(int Line, int Column, string Preview, int[] Range, bool Before, bool After, int Matches, bool Cut, bool? Uncounted = null);
/// <summary>One object found: Range is the name match's [start, length] in Label; Modified is server local time; Subtype is its
/// node's where the index knows it; ParentFolder is the folder that lists a child's parent (Tables › Graph Tables, say); Via is
/// the table (in its database, in Folder) that shows a history table, or a history table's parent, as its history row;
/// Approximate marks a Fuzzy Match name hit, whose Range spans its first to last matched word.
/// Type is a BigQuery column's type (INT64, ARRAY&lt;STRING&gt;); Shards a date-sharded group the hit's table (its newest shard) stands for.
/// PatchKey is the internal key for cold-scan definition patches; Exact marks an exact name match (rank 0) found on disk.</summary>
internal sealed record ObjectSearchHit(ObjectRefDto Object, string Folder, string Label, int[]? Range, string? Modified, DefinitionMatch? Definition, string? Subtype = null,
    string? ParentFolder = null, ViaRefDto? Via = null, bool? Approximate = null, string? Type = null, BigQueryShardsDto? Shards = null, SearchHitKey? PatchKey = null, bool? Exact = null);
/// <summary>A date-sharded table group (events_20260101, events_20260102, …): its prefix, how many shards, and the first and last date suffix.</summary>
internal sealed record BigQueryShardsDto(string Prefix, int Count, string First, string Last);
internal sealed record ViaRefDto(string Schema, string Name, string Folder);
/// <summary>The best Limit hits of Total; Partial when the search stopped at its budget or candidate cap. Problem: why the
/// pattern cannot be searched for (no hits then), or with TimedOut that a valid one took too long here. Cold carries continuation state for tab: searches with on-disk tiers;
/// OnDisk names what relevant items remain on disk ("objects", "columns", or "definitions") for Ctrl+Q and Object Explorer's box.</summary>
internal sealed record ObjectSearchResult(List<ObjectSearchHit> Hits, int Total, bool Partial, long ElapsedMs, ObjectIndexStatus Index, string? Problem = null,
    ObjectSearchColdState? Cold = null, string? OnDisk = null, bool? TimedOut = null);

/// <summary>scripting.script: one object for Script As (the wizard will send many), a verb of the catalogue, and every
/// scripting option (src/shared/scripting/schema.ts). Cancellation is a CANCEL frame for the request.</summary>
/// <summary>EstimateOnly and MaximumBytesBilled: a BigQuery CREATE's free estimate, and the cap its billed query runs under; SQL Server refuses them.</summary>
internal sealed record ScriptArgs(string ConnectionId, string RequestId, List<ObjectRefDto> Targets, string Verb, ScriptingOptionsDto Options, bool? EstimateOnly = null,
    long? MaximumBytesBilled = null);
/// <summary>The 36 options of src/shared/scripting/options.ts in its order; a missing member fails deserialization.</summary>
internal sealed record ScriptingOptionsDto
{
    public required bool DelimitStatements { get; init; }
    public required bool IncludeHeaders { get; init; }
    public required bool IncludeVarDecimal { get; init; }
    public required bool ScriptChangeTracking { get; init; }
    public required bool ScriptFullTextCatalogs { get; init; }
    public required bool ScriptUseDatabase { get; init; }
    public required bool CheckExistence { get; init; }
    public required bool GenerateDependentObjects { get; init; }
    public required bool SchemaQualify { get; init; }
    public required bool ScriptDataCompression { get; init; }
    public required bool ScriptExtendedProperties { get; init; }
    public required bool ScriptOwner { get; init; }
    public required bool ScriptPermissions { get; init; }
    public required bool ConvertUserDefinedDataTypes { get; init; }
    public required bool GenerateAnsiPadding { get; init; }
    public required bool IncludeCollation { get; init; }
    public required bool IncludeIdentity { get; init; }
    public required bool SchemaQualifyForeignKeys { get; init; }
    public required bool ScriptBindings { get; init; }
    public required bool ScriptCheckConstraints { get; init; }
    public required bool ScriptDefaults { get; init; }
    public required bool ScriptFileGroups { get; init; }
    public required bool ScriptForeignKeys { get; init; }
    public required bool ScriptFullTextIndexes { get; init; }
    public required bool ScriptIndexes { get; init; }
    public required bool ScriptPartitionSchemes { get; init; }
    public required bool ScriptPrimaryKeys { get; init; }
    public required bool ScriptStatistics { get; init; }
    public required bool ScriptTriggers { get; init; }
    public required bool ScriptUniqueKeys { get; init; }
    public required bool ScriptViewColumns { get; init; }
    public required bool IncludeDriSystemNames { get; init; }
    public required bool MatchSourceSettings { get; init; }
    public required string TargetEngineEdition { get; init; }
    public required string TargetEngineType { get; init; }
    public required string TargetServerVersion { get; init; }
}
/// <summary>A scripting failure, returned as a value so its code reaches the renderer.</summary>
internal sealed record ScriptError(string Code, string Message, bool Retryable);
/// <summary>The whole script (at most 4,000,000 characters) or an error. Database is where a new query window should
/// run it: the object's, or master for databases and server objects. Commands counts the SQL commands the job sent.</summary>
/// <para>Estimate: a BigQuery CREATE's estimate, answered instead of Text when EstimateOnly asked for it.</para>
internal sealed record ScriptResult(string? Text, string Database, List<string> Warnings, int Commands, long ElapsedMs, ScriptError? Error = null,
    BigQuery.BigQueryDryRunResult? Estimate = null);

/// <summary>actions.describe: what an object dialog shows (deleteObject: Delete Object's row; databaseProperties: Database Properties' pages),
/// what an inline action reads first (renameDatabase), what the table designer needs of a database (tableDesigner), one database's roles and schemas for User Mapping (loginDatabaseRoles), the server's folders (serverFiles, the server as Target, with Files),
/// what Restore Database restores from (restoreDatabase, the server as Target, with Restore), or Attach Databases' server facts and,
/// with Attach, one primary data file's database (attachDatabase, the server as Target), or a login's facts (loginFacts, before Disable; unlockLogin, with its lock-out state). Login names the login whose user loginDatabaseRoles
/// reads too (Login Properties' User Mapping, D2c), and Securable the one securable loginEffective reads as the login (Login Properties'
/// Securables page, D2d); no other describe takes either.</summary>
internal sealed record ActionDescribeArgs(string ConnectionId, string RequestId, string Dialog, ObjectRefDto Target, ServerFilesArgsDto? Files = null, RestoreSourceDto? Restore = null,
    AttachDescribeArgsDto? Attach = null, string? Login = null, SecurableRefDto? Securable = null, int? Schedule = null);
/// <summary>A securable of a login's Securables page (src/shared/actions/securables.ts SecurableRef, D2d): a catalogue type, and a name
/// (at most 128 UTF-16 units) exactly when it is not the server.</summary>
internal sealed record SecurableRefDto(string Type, string? Name = null);
/// <summary>One permission statement (securables.ts PermissionChoice): a permission of the securable's class from the catalogue, never
/// free text; State grant, withGrant, deny, revoke or revokeGrantOption; Cascade (true or absent) only with deny and revoke.</summary>
internal sealed record PermissionDto(SecurableRefDto Securable, string Permission, string State, bool? Cascade = null);
/// <summary>One explicit permission of a login (securables.ts ExplicitPermission): its securable, permission, state (grant, withGrant
/// or deny) and grantor.</summary>
internal sealed record ExplicitPermissionDto(SecurableRefDto Securable, string Permission, string State, string Grantor);
/// <summary>New Login's Securables lists (securables.ts SecurablesModel): the server's name, the permissions each type takes on this
/// server (keyed by type), and the objects Add Objects lists per named type (Truncated when a list was cut short).</summary>
internal sealed record SecurablesModelDto(string Server, Dictionary<string, List<string>> Permissions, Dictionary<string, List<string>> Objects, bool Truncated);
/// <summary>The Effective tab's read (securables.ts EffectivePermissions).</summary>
internal sealed record EffectivePermissionsDto(List<string> Permissions, bool Truncated);
/// <summary>Restore Database's describe (src/shared/actions/restore.ts RestoreSource): Kind history (Database, optional), devices
/// (Devices, 1–64 server paths), historyFiles (SetId, a backup_set_uuid) or mediaFiles (Devices and File, the set's position).</summary>
internal sealed record RestoreSourceDto(string Kind, string? Database = null, List<string>? Devices = null, string? SetId = null, int? File = null);
/// <summary>One backup set (restore.ts BackupSetRow): Type full, differential, log, file, fileDifferential, partial or partialDifferential;
/// LSNs as decimal text; dates as the server's local yyyy-MM-ddTHH:mm:ss; Devices the media set's disk files in family order; ForkPointLsn
/// where the recovery fork changed inside the set (FirstForkGuid ≠ ForkGuid); FamilyGuid the database's family across restores.</summary>
internal sealed record BackupSetDto(string Id, string Name, string Type, string Server, string Database, int Position, string FirstLsn, string LastLsn, string CheckpointLsn,
    string DatabaseBackupLsn, string Start, string Finish, long SizeBytes, string UserName, bool CopyOnly, bool Damaged, List<string> Devices, string? Expiration = null,
    string? RecoveryModel = null, string? FirstForkGuid = null, string? ForkGuid = null, string? Problem = null, string? ForkPointLsn = null, string? FamilyGuid = null, string? BackupSetGuid = null);
/// <summary>One file of a backup set: Type data, log, filestream, fulltext or other.</summary>
internal sealed record BackupFileDto(string Logical, string Physical, string Type, long SizeBytes, int FileId, string? Filegroup = null, bool? Absent = null);
/// <summary>A database a restore can overwrite: Sessions in it and WithTransaction of them with an open transaction (critic A7), with VIEW SERVER STATE.</summary>
internal sealed record RestoreDestinationDto(string Name, int Id, string Created, string State, string RecoveryModel, int? Sessions = null, int? WithTransaction = null, string? FamilyGuid = null);
internal sealed record RestoreServerFileDto(string Database, string Path, string? Logical = null);
internal sealed record RestoreServerDto(string Separator, bool CanRestore, List<RestoreDestinationDto> Destinations, bool DestinationsTruncated, List<RestoreServerFileDto> Files, bool FilesTruncated,
    string? DataPath = null, string? LogPath = null, string? BackupPath = null);
internal sealed record RestoreModelDto(RestoreServerDto? Server = null, List<string>? HistoryDatabases = null, bool? HistoryTruncated = null, List<BackupSetDto>? Sets = null,
    bool? SetsTruncated = null, List<BackupFileDto>? Files = null, bool? FilesTruncated = null);
/// <summary>A restore (restore.ts RestoreOptions): the sets in order, the moves, and the options SSMS's pages set. Recovery is
/// recovery, norecovery or standby (with StandbyFile); StopAt the server's local yyyy-MM-ddTHH:mm:ss on the last log.</summary>
internal sealed record RestoreOptionsDto(List<RestorePlanSetDto> Sets, List<RestoreMoveDto> Relocate, bool Replace, bool KeepReplication, bool RestrictedUser, string Recovery,
    bool CloseConnections, string? StopAt = null, string? StandbyFile = null, RestoreTailLogDto? TailLog = null);
/// <summary>One set of a restore plan. Guid is the BackupSetGUID the plan was reviewed against (null: the header had none); the run
/// refuses a set at that position whose GUID differs, so a backup file overwritten after review never restores in its place.</summary>
internal sealed record RestorePlanSetDto(string Id, List<string> Devices, int File, string Type, string? Name = null, string? Guid = null);
internal sealed record RestoreMoveDto(string Logical, string Physical);
internal sealed record RestoreTailLogDto(string File, bool NoRecovery);
/// <summary>Attach Databases' Add: the primary data file to read (a server path of at most 260 UTF-16 units).</summary>
internal sealed record AttachDescribeArgsDto(string Mdf);
/// <summary>One database to attach (src/shared/actions/schema.ts AttachDatabaseSpec): Attach As, the owner's login (null: the
/// attaching login), its files in order (the primary data file first), and whether SQL Server rebuilds the log.</summary>
internal sealed record AttachDatabaseDto(string Name, List<string> Files, bool RebuildLog, string? Owner = null);
/// <summary>The server facts Attach Databases opens with (the Owner list, the path separator, the default data folder) and, for
/// an Add, the primary file's database: its name, version and files as DBCC CHECKPRIMARYFILE records them.</summary>
internal sealed record AttachServerDto(List<string> Logins, bool LoginsTruncated, string Separator, string? DataPath = null);
/// <summary>Type data or log; Current is where the file is now (the .mdf as added); Found null when SQL Server 2016 will not tell.</summary>
internal sealed record AttachFileDto(string Original, string Type, string Current, bool? Found = null);
internal sealed record AttachDatabaseInfoDto(string Mdf, string DatabaseName, List<AttachFileDto> Files, int? Version = null);
internal sealed record AttachDescribeDto(AttachServerDto Server, AttachDatabaseInfoDto? Database = null);
/// <summary>A file restore (restore.ts RestoreFilesOptions, D1g): the sets (a full or file backup, then logs), the files (FILE) and filegroups
/// (FILEGROUP) to restore, the moves, SSMS's options, and LogBackup: a COPY_ONLY log backup to a new file after the sets, restored WITH RECOVERY.</summary>
internal sealed record RestoreFilesOptionsDto(List<RestorePlanSetDto> Sets, List<string> Files, List<string> Filegroups, List<RestoreMoveDto> Relocate, bool Replace, bool RestrictedUser,
    string Recovery, string? StandbyFile = null, RestoreLogBackupDto? LogBackup = null);
internal sealed record RestoreLogBackupDto(string File);
/// <summary>The server file picker's request (src/shared/actions/files.ts): Purpose backup, database, log or folder; Path the folder
/// to list (at most 260 UTF-16 units; absent for the drives and default folders); AllFiles lists every file, not the purpose's;
/// Exists asks whether Path itself (a file or a folder) exists rather than listing it.</summary>
internal sealed record ServerFilesArgsDto(string Purpose, string? Path = null, bool? AllFiles = null, bool? Exists = null);
/// <summary>A drive or default folder: Kind drive or folder, Defaults data, log and backup.</summary>
internal sealed record ServerRootDto(string Path, string Kind, List<string>? Defaults = null, long? FreeMb = null);
/// <summary>Modified is the server's local time as yyyy-MM-ddTHH:mm:ss.</summary>
internal sealed record ServerFileEntryDto(string Name, bool Directory, long? SizeBytes = null, string? Modified = null);
/// <summary>One listing: Separator \ or /, Path the folder listed (ending with it), Roots only without a path, Notice legacyEmpty.
/// For Exists, Path is the path checked and Entries its own entry when it exists (none when it does not, or with legacyEmpty when
/// SQL Server 2016 will not tell a login outside sysadmin).</summary>
internal sealed record ServerFilesDto(string Separator, string? Path, List<ServerRootDto> Roots, List<ServerFileEntryDto> Entries, bool Truncated, string? Notice = null);
/// <summary>actions.script and actions.execute: rename takes NewName (a database's also CloseConnections and Identity), delete the two database options, properties
/// CloseConnections and Changes, createTable (Target the database) and createDatabase (Target the new database) Design, restore
/// (Target the destination database) Restore and Identity, restoreFiles (Target the database) RestoreFiles and Identity, attach (Target
/// the server) Databases, createLogin (Target the server) Login, ServerRoles, Mappings, Status and, on execute only, Secrets, takeOffline
/// DropConnections, detach DropConnections, UpdateStatistics and DetachOffline; a login's disable and enable take only LoginIdentity, and a
/// login's delete LoginIdentity and DropMappedUsers (D4c: also drop the database users mapped to it), and its unlock Mode (keepPassword; the
/// request's `mode`) and LoginIdentity; loginProperties (D2c) LoginIdentity, LoginChanges and, on execute only, Secrets. createLogin's
/// Permissions are its Securables page's (D2d). Validate refuses the rest.</summary>
internal sealed record ActionArgs(string Action, string ConnectionId, string RequestId, ObjectRefDto Target, string? NewName = null, bool? CloseConnections = null, bool? DeleteHistory = null,
    DatabaseChangesDto? Changes = null, ActionDesign? Design = null, DatabaseIdentityDto? Identity = null, LoginSecretsDto? Secrets = null, RestoreOptionsDto? Restore = null,
    List<AttachDatabaseDto>? Databases = null, NewLoginDto? Login = null, List<string>? ServerRoles = null, LoginStatusDto? Status = null,
    bool? DropConnections = null, RestoreFilesOptionsDto? RestoreFiles = null, List<UserMappingDto>? Mappings = null, bool? UpdateStatistics = null, bool? DetachOffline = null, LoginIdentityDto? LoginIdentity = null,
    bool? DropMappedUsers = null, string? Mode = null, LoginChangesDto? LoginChanges = null, List<PermissionDto>? Permissions = null, TableChangesDto? TableChanges = null,
    AgentIdentityDto? AgentIdentity = null, string? StepName = null, bool? DeleteUnusedSchedule = null,
    AgentPropertiesChangesDto? AgentProperties = null, AgentHistoryPurgeDto? AgentPurge = null, AgentHistoryDeleteDto? AgentHistory = null, AgentJobSaveDto? AgentJob = null,
    AgentAlertSaveDto? AgentAlert = null, AgentOperatorSaveDto? AgentOperator = null, AgentRecommendedDto? AgentRecommended = null, int? AgentObjectId = null, string? ReassignTo = null,
    AgentScheduleSaveDto? AgentSchedule = null, AgentProxySaveDto? AgentProxy = null, CredentialSaveDto? Credential = null, int? ProxyId = null,
    string? JobOwner = null, string? JobCategory = null, long? QueryId = null, long? PlanId = null);
/// <summary>The alert document's Save (AG-7, src/shared/actions/agent-alert.ts AgentAlertSave): an existing alert's changed arguments, New Alert's every one
/// it sets. NewOperators are created first and Notifications applied last, each one msdb call.</summary>
internal sealed record AgentAlertSaveDto(string? Name = null, bool? Enabled = null, int? MessageId = null, int? Severity = null, string? Database = null, string? Keyword = null,
    string? Condition = null, string? JobId = null, int? Delay = null, int? IncludeIn = null, string? Message = null, bool? ResetCount = null, List<AgentNewOperatorDto>? NewOperators = null,
    List<AgentNotificationChangeDto>? Notifications = null);
internal sealed record AgentNewOperatorDto(string Name, string? Email = null, string? Pager = null);
/// <summary>One notification change: Name is the other side's (the operator in an alert's save, the alert in an operator's); Change add, update or delete.</summary>
internal sealed record AgentNotificationChangeDto(string Name, int Methods, string Change);
/// <summary>The operator document's Save (AG-7, agent-operator.ts AgentOperatorSave); pager duty goes as its days and six times together.</summary>
internal sealed record AgentOperatorSaveDto(string? Name = null, bool? Enabled = null, string? Email = null, string? Pager = null, string? NetSend = null, int? PagerDays = null,
    int? WeekdayStart = null, int? WeekdayEnd = null, int? SaturdayStart = null, int? SaturdayEnd = null, int? SundayStart = null, int? SundayEnd = null,
    List<AgentNotificationChangeDto>? Notifications = null);
/// <summary>Add recommended alerts (AG-7): the alerts to create, and one operator (with its methods) and one delay for all.</summary>
internal sealed record AgentRecommendedDto(List<AgentRecommendedAlertDto>? Alerts = null, int Methods = 0, int Delay = 0, string? Operator = null);
internal sealed record AgentRecommendedAlertDto(string Name, int MessageId, int Severity);
/// <summary>agent.counterValues (AG-7): one performance counter's current values per instance.</summary>
internal sealed record AgentCounterValuesArgs(string ConnectionId, string RequestId, string Object, string Counter);
internal sealed record AgentCounterValueDto(string Instance, double Value);
internal sealed record AgentCounterValuesResult(List<AgentCounterValueDto>? Values, long ElapsedMs, ActionError? Error = null, bool? Truncated = null, string? ReadAt = null);
/// <summary>The proxy document's Save (AG-8b, src/shared/actions/agent-proxy.ts AgentProxySave): an existing proxy's changes (the request's
/// ProxyId names it), or New Proxy's name and credential (an existing one, or NewCredential, created first in the same transaction, whose secret
/// is the request's Secrets.Secret). Subsystems are syssubsystems ids; principals are granted by kind and revoked by name.</summary>
internal sealed record AgentProxySaveDto(string? Name = null, bool? Enabled = null, string? Description = null, string? Credential = null, NewCredentialDto? NewCredential = null,
    List<int>? GrantSubsystems = null, List<int>? RevokeSubsystems = null, List<ProxyPrincipalDto>? GrantPrincipals = null, List<string>? RevokePrincipals = null);
internal sealed record NewCredentialDto(string Name, string Identity);
/// <summary>A principal that may use a proxy: Kind is login, serverRole or msdbRole.</summary>
internal sealed record ProxyPrincipalDto(string Name, string Kind);
/// <summary>The credential document's Save (AG-8b): New Credential's Name, Identity and Provider, or an existing credential's Id and Modified
/// (yyyy-MM-ddTHH:mm:ss.fff, the STALE guard) with its Identity. The secret is the request's Secrets.Secret, always sent with the identity.</summary>
internal sealed record CredentialSaveDto(string Identity, int? Id = null, string? Modified = null, string? Name = null, string? Provider = null);
/// <summary>The job document's Save (AG-6a, src/shared/actions/agent-job.ts AgentJobSave). An existing job's carries the Version and Modified
/// (yyyy-MM-ddTHH:mm:ss.fff) its describe read, which the STALE guard compares, and only what changed; New Job's (target the Agent node) every
/// field it sets and no version. A notification goes as its level (0 to 3) and operator together, the operator '' exactly with level 0.
/// RemoveAlerts (at most agentLimits.jobAlerts) detaches alerts from the job, each guarded by its id still running this job.</summary>
internal sealed record AgentJobSaveDto(int? Version = null, string? Modified = null, string? Name = null, bool? Enabled = null, string? Description = null, string? Category = null,
    string? Owner = null, int? EmailLevel = null, string? EmailOperator = null, int? PageLevel = null, string? PageOperator = null, int? NetSendLevel = null, string? NetSendOperator = null,
    int? EventLogLevel = null, int? DeleteLevel = null, List<AgentAlertRefDto>? RemoveAlerts = null, AgentStepsSaveDto? Steps = null, AgentJobSchedulesSaveDto? Schedules = null);
internal sealed record AgentAlertRefDto(int Id, string Name);
/// <summary>The steps' save (AG-6b, src/shared/agent/steps.ts AgentStepsSave), in the order the batch calls it: Deletes (described ids, highest
/// first), Temporary (every surviving step's temporary name at its id after the deletes), Adds (new steps at their final ids, ascending, under
/// temporary names), Writes (each step's whole content into its final id; New Job's are its sp_add_jobstep calls, ids 1..n), StartStepId.</summary>
internal sealed record AgentStepsSaveDto(List<int>? Deletes = null, List<AgentStepNameDto>? Temporary = null, List<AgentStepNameDto>? Adds = null, List<AgentStepWriteDto>? Writes = null,
    int? StartStepId = null);
internal sealed record AgentStepNameDto(int Id, string Name);
/// <summary>language.parse (AG-6b, src/shared/agent/parse.ts): the job step editor's Parse of one T-SQL text.</summary>
internal sealed record LanguageParseArgs(string Text);

/// <summary>
/// language.lookup (docs/object-search.md, Editor lookup): the editor's completion and hover read the Search Objects index by
/// path, whatever the engine. A path names a container level by level: none for the connection's top level, then one segment per
/// level below it. For BigQuery the levels are project, dataset and object: [] lists projects, [project] datasets,
/// [project, dataset] objects, [project, dataset, object] the object's facts and its columns with nested fields by path. Prefix
/// keeps the names that start with it (case ignored); Exact keeps the one name it resolves to; Details adds columns' descriptions.
/// </summary>
internal sealed record LanguageLookupArgs(string ConnectionId, List<LanguageLookupPath> Requests, bool? Wait = null, string? RequestId = null);
internal sealed record LanguageLookupPath(List<string> Path, string? Prefix = null, bool? Exact = null, int? Limit = null, bool? Details = null, string? Mode = null, string? Dataset = null);
/// <summary>Index is none (never built), building or ready; one answer per request, in order.</summary>
internal sealed record LanguageLookupResult(string Index, List<LanguageLookupAnswer> Answers);
/// <summary>State is ready, partial, loading, building, skipped or absent. Path is the request's as the index names it (case resolved) as far
/// as it resolved. Object is the object a path to one names, when the index holds it. Truncated: more names matched than came back.</summary>
internal sealed record LanguageLookupAnswer(string State, List<string> Path, List<LanguageLookupItem> Items, bool Truncated, LanguageLookupObject? Object = null, string? Skip = null);
/// <summary>A name below the path: its kind and subtype as Object Explorer names them, a column's type and nullability, a routine's
/// signature (Detail), a sharded group, project tier/completeness flags, summary metadata, jump coordinates, and with Details a column or object's description.</summary>
internal sealed record LanguageLookupItem(string Name, string Kind, string? Subtype = null, string? Type = null, bool? Nullable = null, string? Detail = null,
    string? Description = null, BigQueryShardsDto? Shards = null, string? Tier = null, bool? NamesOnly = null, bool? Partial = null,
    long? Rows = null, long? Bytes = null, string? Partitioning = null, string? Clustering = null,
    bool? Recent = null, bool? Indexing = null, string? Project = null, string? Dataset = null, bool? RequirePartitionFilter = null);
/// <summary>An object's facts: Detailed is false until the index has read its details (columns, size, layout).</summary>
internal sealed record LanguageLookupObject(string Name, string Kind, string? Subtype, bool Detailed, long? Rows = null, long? Bytes = null, string? Partitioning = null,
    string? Clustering = null, string? Signature = null, BigQueryShardsDto? Shards = null, bool? ColumnsCut = null, DateTime? Modified = null, string? Description = null,
    bool? RequirePartitionFilter = null, bool? Ambiguous = null, bool? StarVisibilityKnown = null, string[]? RequestPath = null);
/// <summary>language.hydrate: free on-demand REST tables.get / routines.get hydration of referenced BigQuery objects into the in-memory index under the shared memory budget.</summary>
internal sealed record LanguageHydrateTarget(string Project, string Dataset, string Name, string? Kind = null, bool? AllowExternal = null);
internal sealed record LanguageHydrateArgs(string ConnectionId, List<LanguageHydrateTarget> Targets);
internal sealed record LanguageHydrateOutcome(string Project, string Dataset, string Name, string Status, string? Code = null);
internal sealed record LanguageHydrateResult(List<LanguageHydrateOutcome> Outcomes);
internal sealed record LanguageParseError(int Line, int Column, int Number, string Message);
internal sealed record LanguageParseResult(IReadOnlyList<LanguageParseError> Errors, bool Truncated);
/// <summary>language.classifySafety (QOL-02): static safety &amp; read-only classification for T-SQL and GoogleSQL scripts.</summary>
internal sealed record ClassifySafetyArgs(string Sql, string? Dialect = null, string? ConnectionId = null, int StartLine = 1,
    bool AllowDeclareInReadOnly = false, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? CtePreviewRows = null);
internal sealed record ClassifiedStatement(
    string Category,
    string Kind,
    int StartLine,
    int StartColumn,
    int EndLine,
    int EndColumn,
    int BatchNumber,
    bool TempOnly,
    bool ReadOnlyAllowed,
    string Summary,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? TargetName = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ReadOnlyReason = null);
internal sealed record ClassifySafetyResult(string Dialect, IReadOnlyList<ClassifiedStatement> Statements, bool HasSyntaxErrors, bool ReadOnlySafe,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? VerifiedCteRead = null);
/// <summary>Compact line-mapping segment translating effective (synthesized) SQL lines back to 1-based source editor lines.
/// Bounded to <see cref="QueryMessages.MaxLineMapSegments"/> (256) segments in both Zod and C#.</summary>
internal sealed record LineMapSegment(
    int EffectiveStartLine,
    int SourceStartLine,
    int LineCount,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? SourceStartColumn = null);
/// <summary>1-based inclusive range in the source editor document for a resolved statement, preamble, or batch.</summary>
internal sealed record StatementRange(
    int StartLine,
    int StartColumn,
    int EndLine,
    int EndColumn,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Kind = null);
/// <summary>language.resolveStatement (QOL-06): resolves the enclosing statement at caret plus pure in-scope preamble.</summary>
internal sealed record ResolveStatementArgs(
    string Sql,
    int Line,
    int Column,
    string? Dialect = null,
    string? ConnectionId = null,
    bool IncludeBatchSetPreamble = true,
    string? RequestId = null,
    string? Mode = null);
internal sealed record ResolveStatementResult(
    string Dialect,
    bool Found,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] StatementRange? PrimaryRange,
    IReadOnlyList<StatementRange> PreambleRanges,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] StatementRange? BatchRange,
    string EffectiveSql,
    IReadOnlyList<LineMapSegment> LineMap,
    string Summary,
    IReadOnlyList<string> Notes,
    bool IsSingleQuery = false,
    bool FallbackToBatch = false);
/// <summary>language.formatSql (QOL-07a1): unified Doc-IR SQL formatter for T-SQL and GoogleSQL scripts.</summary>
internal sealed record FormatSqlRange(int StartLine, int StartColumn, int EndLine, int EndColumn);
internal sealed record FormatSqlArgs(
    string Sql,
    string? Dialect = null,
    string? ConnectionId = null,
    string? Database = null,
    FormatSqlRange? Range = null,
    JsonElement? EnabledClasses = null,
    JsonElement? Options = null,
    JsonElement? Behavior = null,
    int? BaseVersion = null,
    string? ProfileName = null,
    int? EditorIndentSize = null,
    bool? EditorInsertSpaces = null,
    int? EditorRulerColumn = null,
    string? RequestId = null);
internal sealed record FormatSqlInactiveRule(string Rule, string Reason);
internal sealed record FormatSqlConflict(string Rule, string Message);
/// <summary>
/// A span left unformatted. <c>StartLine</c>/<c>EndLine</c> are the source document's lines; <c>FormattedStartLine</c>/
/// <c>FormattedEndLine</c>, when known, are the lines the span occupies in <c>FormattedSql</c>. The rest never leave the
/// backend: <c>OutputAnchorId</c> names the verbatim text a dialect formatter printed for the span
/// (<see cref="Varia.Backend.Language.Formatting.Doc.AnchoredVerbatim"/>), and <c>OutputStartLine</c>/<c>OutputEndLine</c>
/// are where the printer put it, lines of that formatter's own output, before the service maps them onto the document.
/// </summary>
internal sealed record FormatSqlSkippedSpan(
    string Kind,
    int StartLine,
    int EndLine,
    string Reason,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? FormattedStartLine = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? FormattedEndLine = null,
    [property: JsonIgnore] int OutputAnchorId = 0,
    [property: JsonIgnore] int? OutputStartLine = null,
    [property: JsonIgnore] int? OutputEndLine = null);
internal sealed record FormatSqlClassCounts(int Layout, int Casing, int Normalize, int Rewrite);
internal sealed record FormatSqlReport(
    bool Verified,
    bool Idempotent,
    bool Changed,
    bool WouldChange,
    bool LintOnly,
    bool Aborted,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? AbortReason,
    int LinesOverWidth,
    FormatSqlClassCounts ChangedTokensByClass,
    IReadOnlyList<FormatSqlInactiveRule> InactiveRules,
    IReadOnlyList<FormatSqlConflict> Conflicts,
    IReadOnlyList<FormatSqlSkippedSpan> SkippedSpans,
    IReadOnlyList<string> AmbiguousColumns,
    IReadOnlyList<string> DirectivesSeen,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ProfileOverrideDirective,
    int SentinelsMasked);
internal sealed record FormatSqlResult(
    string Dialect,
    string FormattedSql,
    bool Changed,
    bool WouldChange,
    bool Aborted,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? AbortReason,
    FormatSqlReport Report);
/// <summary>One step's whole content (src/shared/agent/steps.ts AgentStepWrite): strings '' for none, ProxyId 0 for the service account.</summary>
internal sealed record AgentStepWriteDto(int Id, string Name, string Subsystem, string Command, string DatabaseName, string DatabaseUserName, int OnSuccessAction, int OnSuccessStepId,
    int OnFailAction, int OnFailStepId, int RetryAttempts, int RetryInterval, string OutputFileName, int Flags, int CmdexecSuccessCode, int ProxyId, string Server, int OsRunPriority);
/// <summary>A schedule's timing as sysschedules stores it (src/shared/agent/schedule.ts AgentScheduleTiming); ActionService.ScheduleTimingValid
/// refuses what sp_verify_schedule would.</summary>
internal sealed record AgentScheduleTimingDto(int FreqType, int FreqInterval, int FreqSubdayType, int FreqSubdayInterval, int FreqRelativeInterval, int FreqRecurrenceFactor,
    int ActiveStartDate, int ActiveEndDate, int ActiveStartTime, int ActiveEndTime);
/// <summary>A schedule a save names with the version_number and date_modified (yyyy-MM-ddTHH:mm:ss.fff) its describe read: the guard checks both.</summary>
internal sealed record AgentScheduleGuardDto(int Id, int Version, string Modified);
/// <summary>A schedule's change in a job's save (Id, Version, Modified: its guard) or a new one (no guard): only what changed, the whole
/// timing whenever any of it changes.</summary>
internal sealed record AgentScheduleChangeDto(int? Id = null, int? Version = null, string? Modified = null, string? Name = null, bool? Enabled = null, AgentScheduleTimingDto? Timing = null);
internal sealed record AgentScheduleDetachDto(int Id, bool DeleteUnused);
/// <summary>The job document's Schedules section in a job's save (AG-6c, src/shared/actions/agent-schedule.ts AgentJobSchedulesSave): detach,
/// update, attach, add, each at most agentLimits.schedulesPerJob.</summary>
internal sealed record AgentJobSchedulesSaveDto(List<AgentScheduleDetachDto>? Detach = null, List<AgentScheduleChangeDto>? Update = null, List<AgentScheduleGuardDto>? Attach = null,
    List<AgentScheduleChangeDto>? Add = null);
/// <summary>The Schedules document's save (AG-6c, agent-schedule.ts AgentScheduleSave): Op create, update, enable, disable or delete; Schedule its guard
/// (not for create); Jobs (at most agentLimits.scheduleJobChanges) each attached or detached under its job's version_number.</summary>
internal sealed record AgentScheduleSaveDto(string Op, AgentScheduleGuardDto? Schedule = null, string? Name = null, bool? Enabled = null, AgentScheduleTimingDto? Timing = null,
    List<AgentScheduleJobChangeDto>? Jobs = null);
internal sealed record AgentScheduleJobChangeDto(string JobId, int Version, bool Attach);
/// <summary>SQL Server Agent Properties' changes (AG-8a, src/shared/actions/agent-properties.ts): only the settings that differ, each an
/// sp_set_sqlagent_properties argument; HistoryMaxRows -1 is no limit (and takes no rows per job), else 2 to agentLimits.historyMaxRows.</summary>
internal sealed record AgentPropertiesChangesDto(bool? SqlserverRestart = null, bool? MonitorAutostart = null, int? HistoryMaxRows = null, int? HistoryMaxRowsPerJob = null);
/// <summary>SQL Server Agent Properties' "Delete old history now": every job's history older than Count (1 to agentLimits.purgeCount) days,
/// weeks or months (Unit 1, 2 or 3) before the server's clock, which the batch computes.</summary>
/// <summary>Before: the cut-off the confirmation showed (server time, yyyy-MM-ddTHH:mm:ss), which the purge never deletes past.</summary>
internal sealed record AgentHistoryPurgeDto(int Count, int Unit, string? Before = null);
/// <summary>The Log File Viewer's Delete History (AG-5a, src/shared/agent/history.ts agentHistoryDeleteSchema): the checked jobs by id (1 to
/// agentLimits.historyJobs, each once), and either All (true) or OlderThan, a cut-off as Agent Properties' purge takes it.</summary>
internal sealed record AgentHistoryDeleteDto(List<string>? Jobs, bool? All = null, AgentHistoryPurgeDto? OlderThan = null);
/// <summary>agent.historyMessage (AG-5a): one job history row's whole message, by its job and instance_id, with optional stepId and runDate (yyyymmdd) to narrow the non-sysadmin fallback.</summary>
internal sealed record AgentHistoryMessageArgs(string ConnectionId, string RequestId, string JobId, int InstanceId, int? StepId = null, int? RunDate = null);
/// <summary>The row's message (null when the row has none), or why it could not be read.</summary>
internal sealed record AgentHistoryMessageResult(string? Message, long ElapsedMs, ActionError? Error = null);
/// <summary>agent.errorLogs (AG-5b, QOL-15): the Log File Viewer's SQL Server Agent (default) or SQL Server error logs.</summary>
internal sealed record AgentErrorLogsArgs(string ConnectionId, string RequestId, string? Source = null);
/// <summary>One error log: its archive number (0 is Current), its date (server time, yyyy-MM-ddTHH:mm:ss) and size, where listed.</summary>
internal sealed record AgentErrorLogDto(int Archive, string? Date = null, long? Bytes = null);
/// <summary>The logs in archive order; Archives is false where the server lists none (Current alone).</summary>
internal sealed record AgentErrorLogsResult(List<AgentErrorLogDto> Logs, bool Archives, long ElapsedMs, ActionError? Error = null);
/// <summary>A SQL Server Agent job's verbs (AG-2: startJob, stopJob, a job's disable, enable, rename and delete) name the job they act on by
/// its sysjobs job_id, as the tree lists it; the batch refuses a job that has taken the name since.
/// startJob may name a StepName (sysname); a job's delete may set DeleteUnusedSchedule. startAgent, stopAgent and restartAgent take only the
/// Agent node as their target, on actions.execute only.</summary>
internal sealed record AgentIdentityDto(string JobId);
/// <summary>Table Properties' changes (src/shared/actions/tables.ts TableChanges): LockEscalation TABLE, AUTO or DISABLE; ChangeTracking
/// on or off with Track columns updated (only with it on); extended properties to add, update (each with a text Value of at most the
/// catalogue's extendedPropertyValue UTF-16 units) or drop (no Value), each name once. The tableProperties action takes them with Identity
/// (the table's object_id and create_date).</summary>
internal sealed record TableChangesDto(string? LockEscalation = null, TableTrackingDto? ChangeTracking = null, List<ExtendedPropertyChangeDto>? ExtendedProperties = null);
internal sealed record TableTrackingDto(bool Enabled, bool? TrackColumnsUpdated = null);
internal sealed record ExtendedPropertyChangeDto(string Op, string Name, string? Value = null);
/// <summary>Which login the loginFacts describe read (its SID as hexadecimal, at most loginLimits.sidHex characters, and
/// create_date as the describe writes it): Disable, Enable, Delete and Unlock refuse a principal that has taken the name since.</summary>
internal sealed record LoginIdentityDto(string Sid, string Created);
/// <summary>New Login's General page (src/shared/actions/logins.ts NewLoginGeneral): Auth windows, sql, entra, certificate or
/// asymmetricKey; the password policy options for sql on SQL Server (none on Managed Instance), in SQL Server's chain (MustChange
/// needs CheckExpiration, which needs CheckPolicy); the defaults for every kind but certificate and asymmetricKey, which name their
/// Certificate or AsymmetricKey instead; Credentials to map (D2e).</summary>
internal sealed record NewLoginDto(string Auth, string Name, string? DefaultDatabase, string? DefaultLanguage = null, bool? CheckPolicy = null, bool? CheckExpiration = null, bool? MustChange = null,
    string? Certificate = null, string? AsymmetricKey = null, List<string>? Credentials = null);
/// <summary>One database New Login's User Mapping maps (src/shared/actions/logins.ts UserMappingChoice): the user to create for the login,
/// its default schema (none when null), and the database roles to add it to, public never.</summary>
internal sealed record UserMappingDto(string Database, string User, string? DefaultSchema, List<string> RolesAdd);
/// <summary>New Login's Status page: Connect grant or deny; Enabled.</summary>
internal sealed record LoginStatusDto(string Connect, bool Enabled);
/// <summary>An action's design, whose shape is the action's: the table designer's (TableDesignDto) or New Database's
/// (NewDatabaseDesignDto). STJ reads an object's members in no fixed order, so the member stays JSON until the action's validator
/// reads it with the request's own strict options (unknown members refused, as everywhere).</summary>
[JsonConverter(typeof(ActionDesignConverter))]
internal sealed class ActionDesign
{
    /// <summary>The protocol's options (Program.cs), for designs the checks build in C#.</summary>
    internal static readonly JsonSerializerOptions Strict = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull, UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow };
    private readonly JsonElement element;
    private readonly JsonSerializerOptions options;

    public ActionDesign(JsonElement element, JsonSerializerOptions? options = null)
    {
        this.element = element.Clone();
        this.options = options ?? Strict;
    }

    /// <summary>The design as <typeparamref name="T"/>; INVALID_PARAMS when it is not one (a member another design has, a wrong type).</summary>
    public T? As<T>() where T : class
    {
        try { return element.ValueKind == JsonValueKind.Null ? null : element.Deserialize<T>(options); }
        catch (JsonException) { throw new RequestException("INVALID_PARAMS", "Invalid object action request: design."); }
    }

    internal void WriteTo(Utf8JsonWriter writer) => element.WriteTo(writer);
    public static implicit operator ActionDesign?(TableDesignDto? design) => design is null ? null : new(JsonSerializer.SerializeToElement(design, Strict));
    public static implicit operator ActionDesign?(NewDatabaseDesignDto? design) => design is null ? null : new(JsonSerializer.SerializeToElement(design, Strict));
}

internal sealed class ActionDesignConverter : JsonConverter<ActionDesign>
{
    public override ActionDesign Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        using var document = JsonDocument.ParseValue(ref reader);
        return new ActionDesign(document.RootElement, options);
    }

    public override void Write(Utf8JsonWriter writer, ActionDesign value, JsonSerializerOptions options) => value.WriteTo(writer);
}
/// <summary>Passwords an action needs (New Login and Login Properties, later): only actions.execute carries them, which is
/// sensitive as a whole (its frame is zeroed once read); Validate refuses them on actions.script and on every other action.
/// Never logged, echoed or persisted; ActionService.Validate bounds them. The record never prints them, so neither does an ActionArgs.</summary>
internal sealed record LoginSecretsDto(string? Password = null, string? OldPassword = null, string? Secret = null)
{
    private bool PrintMembers(System.Text.StringBuilder builder)
    {
        builder.Append("Password = ").Append(Password is null ? "null" : "<redacted>").Append(", OldPassword = ").Append(OldPassword is null ? "null" : "<redacted>")
            .Append(", Secret = ").Append(Secret is null ? "null" : "<redacted>");
        return true;
    }
}
/// <summary>Login Properties' changes (src/shared/actions/logins.ts LoginChanges, D2c): only what differs from its describe. The
/// options are General's (CheckPolicy and CheckExpiration for a SQL Server login only); Password says a new password is set (the
/// value travels in Secrets) with the old one, or with UNLOCK and MUST_CHANGE; RolesAdd and RolesDrop are server roles; Mappings
/// are User Mapping's changed databases; Connect is grant or deny.</summary>
internal sealed record LoginChangesDto(string? DefaultDatabase = null, string? DefaultLanguage = null, bool? CheckPolicy = null, bool? CheckExpiration = null,
    LoginPasswordChangeDto? Password = null, List<string>? RolesAdd = null, List<string>? RolesDrop = null, List<LoginMappingChangeDto>? Mappings = null, string? Connect = null,
    bool? Enabled = null, List<PermissionDto>? Permissions = null, List<string>? CredentialsAdd = null, List<string>? CredentialsDrop = null);
/// <summary>A new password: OldPassword when the user gave the old one (then neither Unlock nor MustChange: T-SQL's grammar takes
/// one or the others), Unlock to clear a lock-out, MustChange to require a change at the next sign-in.</summary>
internal sealed record LoginPasswordChangeDto(bool OldPassword, bool Unlock, bool MustChange);
/// <summary>One database's User Mapping change: map (CREATE USER for the login, User the new user), unmap (DROP USER User, the user
/// the describe read) or update (User the user the describe read, NewName to rename it); DefaultSchema, RolesAdd and RolesDrop for
/// map and update.</summary>
internal sealed record LoginMappingChangeDto(string Database, string Change, string User, string? NewName = null, string? DefaultSchema = null, List<string>? RolesAdd = null,
    List<string>? RolesDrop = null);
/// <summary>Which database Database Properties read (database_id and create_date as the describe writes it): its preflight
/// refuses a database that has taken the name since, after a rename, a drop or a restore.</summary>
internal sealed record DatabaseIdentityDto(int Id, string Created);
/// <summary>Database Properties' changes: only what differs from the describe. Options and Scoped map a catalogue key to a token.</summary>
internal sealed record DatabaseChangesDto(string? Owner = null, Dictionary<string, string>? Options = null, Dictionary<string, string>? Scoped = null);
/// <summary>Column: the table designer's column (index in the design) a refusal is about, such as a name used twice. Field: the job
/// document's field a refused save is about (src/shared/actions/agent-job.ts agentJobFields).</summary>
internal sealed record ActionError(string Code, string Message, bool Retryable, int? Column = null, string? Field = null);
/// <summary>What the login preflight (ActionSql.Login) reads in the action's own connection (src/shared/actions/logins.ts LoginFacts).
/// Service (at most loginLimits.serviceName characters) is the guarded service lookup of the loginFacts, Delete Object and Login
/// Properties describes only. The owned
/// counts are null where the preflight leaves them out (ActionSql.LoginAlter, before an ALTER LOGIN). OwnedJobs (Delete Object's
/// describe only) is null when msdb could not be read. GrantedPermissions (with the owned counts) counts the server permissions it granted
/// to other principals, which DROP LOGIN fails on (15173).</summary>
internal sealed record LoginFactsDto(int PrincipalId, string Type, string Subtype, bool Disabled, string Sid, string Created, bool? PolicyChecked, bool? ExpirationChecked, bool ConnectDenied,
    bool Own, bool Sysadmin, int? Sessions, int? OwnedDatabases, List<string> OwnedDatabaseNames, int? OwnedServerObjects, bool CanAlter, bool CanControlServer, bool NameInUse, string? Service = null,
    int? OwnedJobs = null, int? GrantedPermissions = null);
/// <summary>A database user mapped to a login (D4 §5.4): its database and name, the schemas, roles and other securables it owns, the
/// permissions it granted to others, whether its database is read-only, and whether this connection may drop users there (ALTER ANY
/// USER). A Delete that drops the mapped users keeps those whose DROP USER would fail (ActionService.Kept).</summary>
internal sealed record MappedUserDto(string Database, string User, int OwnedSchemas, int OwnedRoles, bool ReadOnly, int OwnedSecurables, int GrantedPermissions, bool CanDrop);
/// <summary>The mapped-user scan's answer: at most loginLimits.mappedUsers users, how many it found in all (Mapped), and how many databases it
/// read (Checked) and did not (NotChecked: offline, restoring, not accessible, failed, or past the scan's bound or budget).</summary>
internal sealed record LoginMappingsDto(List<MappedUserDto> Users, int Mapped, int Checked, int NotChecked);
/// <summary>A login's lock-out state (src/shared/actions/logins.ts LoginLockFacts), from ActionSql.LoginLock: LockoutTime (the
/// server's clock) only while locked, DaysUntilExpiration only while the password expires.</summary>
internal sealed record LoginLockFactsDto(bool Locked, int? BadPasswords, string? LockoutTime, bool MustChange, bool Expired, int? DaysUntilExpiration);
internal sealed record ActionWarningDto(string Text, bool Blocking);
/// <summary>A session in a database that its DROP waits for and Close existing connections ends (D3 §8): never the backend's own
/// pooled sessions. Program and host are clipped to the catalogue's blockerChars.</summary>
internal sealed record BlockerDto(int SessionId, string? Program, string? Host, bool OpenTransaction);
/// <summary>Delete Object's target. For a database: Sessions and WithTransaction (sessions in it or with a transaction in it, and those
/// with an open transaction) are absent without VIEW SERVER STATE, as are Blockers (at most the catalogue's blockers; BlockersTruncated
/// when more exist) and TransactionTabs (the query tabs, by session id, whose session has an open transaction there, at most
/// ActionService.TransactionTabLimit); CloseConnectionsNote is why Close existing connections is unavailable (Managed Instance, an
/// offline database); Identity is the database it read (database_id and create_date), which the Delete request names. For a login
/// (D4c): Login, its facts with what it owns, and Mappings, the database users mapped to it.</summary>
internal sealed record DeleteTargetDto(string Name, string Type, string? Owner, List<ActionWarningDto> Warnings, bool DependentsTruncated, bool? IsSnapshot = null, int? Sessions = null,
    int? WithTransaction = null, List<BlockerDto>? Blockers = null, bool? BlockersTruncated = null, string? CloseConnectionsNote = null, List<string>? TransactionTabs = null,
    LoginFactsDto? Login = null, LoginMappingsDto? Mappings = null, DatabaseIdentityDto? Identity = null, AgentIdentityDto? AgentIdentity = null,
    int? AgentObjectId = null, List<string>? ReassignChoices = null, AgentNotifiedByDto? NotifiedBy = null, int? ProxyId = null);
internal sealed record AgentNotifiedByDto(int Alerts, int Jobs);
/// <summary>Database Properties' General page; sizes in MB, dates as ISO 8601, a backup of "None" when msdb has no history.</summary>
internal sealed record DatabaseGeneralDto(string Name, string Status, bool Standby, string? Owner, string Created, double SizeMb, double? SpaceAvailableMb = null, int? Users = null,
    string? LastBackup = null, string? LastLogBackup = null, string? Collation = null, double? MemoryAllocatedMb = null, double? MemoryUsedMb = null, int? Id = null);
internal sealed record GrowthDto(bool Enabled, string? Unit = null, long? By = null, long? MaxMb = null);
/// <summary>Type: rows, log or filestream. Path is the folder and FileName the file of physical_name.</summary>
internal sealed record DatabaseFileDto(string Name, string Type, string? Filegroup, double SizeMb, GrowthDto Growth, string Path, string FileName, bool IsPrimary);
/// <summary>Type: rows, filestream or memoryOptimized.</summary>
internal sealed record DatabaseFilegroupDto(string Name, string Type, int Files, bool ReadOnly, bool IsDefault, bool? AutogrowAllFiles = null);
internal sealed record DatabaseServerFactsDto(int Level, bool Sysadmin, int FilestreamLevel, string PathSeparator, int Edition, bool ContainedAuthentication);
internal sealed record DatabasePropertiesDto(DatabaseGeneralDto General, Dictionary<string, string> Options, Dictionary<string, string> Scoped, List<int> CompatibilityLevels,
    List<string> Collations, List<string> Logins, List<DatabaseFileDto> Files, bool FilesTruncated, List<DatabaseFilegroupDto> Filegroups, bool FilegroupsTruncated,
    DatabaseServerFactsDto Server, int? Sessions = null, string? ReadOnlyReason = null);
/// <summary>A session in a database as Take Database Offline lists it (VIEW SERVER STATE): names clipped to the catalogue's sessionText.</summary>
internal sealed record DatabaseSessionDto(int SessionId, string? Login, string? Program, string? Host, int OpenTransactions);
/// <summary>Take Database Offline's and Bring Database Online's row (src/shared/actions/schema.ts DatabaseStateModel): the database read,
/// its sys.databases state, user_access, is_read_only and is_in_standby, and the sessions in it without the backend's own pooled
/// ones (null counts: no VIEW SERVER STATE), at most the catalogue's sessions listed.
/// Detach adds the files that stay on the server (at most the catalogue's detachFiles) and ConfirmOffline: the database is offline on
/// a Windows server, so OK waits for Detach while offline.</summary>
internal sealed record DatabaseStateDto(string Name, DatabaseIdentityDto Identity, int State, int UserAccess, bool ReadOnly, bool Standby, int? Sessions, int? WithTransaction,
    List<DatabaseSessionDto> SessionList, bool SessionsTruncated, List<ActionWarningDto> Warnings, List<DatabaseFileRefDto>? Files = null, bool? FilesTruncated = null,
    bool? ConfirmOffline = null);
/// <summary>What a database's rename reads first (src/shared/actions/schema.ts RenameDatabaseFacts): the database read, its user_access,
/// the sessions in it without the backend's own pooled ones (null counts: no VIEW SERVER STATE), the logins whose default database it
/// is, whether Varia may close the sessions (not on Managed Instance, nor in a SINGLE_USER database), and the backend's connections to the
/// same server (by SERVERPROPERTY('ServerName')), at most the catalogue's serverConnections, this one first.</summary>
internal sealed record RenameDatabaseDto(string Name, DatabaseIdentityDto Identity, int UserAccess, int? Sessions, int? WithTransaction, int LoginsDefaulting, bool CanClose,
    List<string> Connections);
/// <summary>A database file by id (src/shared/actions/schema.ts DatabaseFileRef): Type rows, log or filestream; Path as the server
/// names it (at most the catalogue's filePath characters), never logged.</summary>
internal sealed record DatabaseFileRefDto(int FileId, string Name, string Type, string Path);
internal sealed record ActionDescribeResult(DeleteTargetDto? DeleteTarget, long ElapsedMs, ActionError? Error = null, DatabasePropertiesDto? DatabaseProperties = null,
    TableDesignerModelDto? TableDesigner = null, ServerFilesDto? ServerFiles = null, RestoreModelDto? Restore = null, NewDatabaseModelDto? NewDatabase = null,
    AttachDescribeDto? AttachDatabase = null, NewLoginModelDto? NewLogin = null, DatabaseStateDto? DatabaseState = null, LoginDatabaseRolesDto? LoginDatabaseRoles = null,
    RenameDatabaseDto? RenameDatabase = null, LoginFactsDto? Login = null, LoginLockFactsDto? Lock = null,
    LoginPropertiesDto? LoginProperties = null, EffectivePermissionsDto? EffectivePermissions = null, WindowsPrincipalDto? WindowsPrincipal = null,
    TablePropertiesDto? TableProperties = null, AgentJobFactsDto? AgentJob = null, AgentServiceFactsDto? AgentService = null, AgentPropertiesDto? AgentProperties = null,
    AgentJobDocumentDto? AgentJobDocument = null, AgentAlertDocumentDto? AgentAlertDocument = null, AgentOperatorDocumentDto? AgentOperatorDocument = null,
    AgentOperatorsDto? AgentOperators = null, AgentSchedulesDto? AgentSchedules = null, AgentProxyDocumentDto? AgentProxyDocument = null, CredentialDocumentDto? CredentialDocument = null,
    AgentJobCategoriesDto? AgentJobCategories = null);
/// <summary>agentJobCategories (src/shared/agent/categories.ts AgentJobCategoriesModel): msdb's job categories by name, each with the jobs the
/// login may see in it, and whether the list stopped at its cap.</summary>
internal sealed record AgentJobCategoriesDto(List<AgentJobCategoryDto> Categories, bool? Truncated = null);
internal sealed record AgentJobCategoryDto(string Name, int Jobs);
/// <summary>The alert document's describe (AG-7, agent-alert.ts AgentAlertDocumentModel). Dates are yyyy-MM-ddTHH:mm:ss, server time.</summary>
internal sealed record AgentAlertDocumentDto(AgentAlertRecordDto? Alert, string Login, bool Sysadmin, string Platform, List<AgentAlertNotifyDto> Notifications, List<string> Databases,
    AgentJobMailDto Mail, string? ReadOnly = null, List<AgentJobOperatorDto>? Operators = null, List<AgentAlertJobDto>? Jobs = null, List<AgentCounterDto>? Counters = null,
    bool? CountersTruncated = null, string? MessageText = null, bool? OperatorsTruncated = null);
internal sealed record AgentAlertRecordDto(int Id, string Name, bool Enabled, string Kind, int MessageId, int Severity, string Database, string Keyword, string Condition, string WmiNamespace,
    string WmiQuery, string JobId, string JobName, int Delay, int IncludeIn, string Message, int Occurrences, string? LastOccurred = null, string? LastResponse = null, string? CountReset = null);
internal sealed record AgentAlertNotifyDto(string Operator, int Methods);
internal sealed record AgentAlertJobDto(string Id, string Name);
internal sealed record AgentCounterDto(string Object, string Counter);
/// <summary>The operator document's describe (AG-7, agent-operator.ts AgentOperatorDocumentModel).</summary>
internal sealed record AgentOperatorDocumentDto(AgentOperatorRecordDto? Operator, string Login, bool Sysadmin, string Platform, List<AgentNotificationRowDto> Notifications, AgentJobMailDto Mail,
    string? ReadOnly = null, List<AgentAlertRowDto>? Alerts = null, bool? AlertsTruncated = null, List<AgentJobNotifyRowDto>? Jobs = null);
internal sealed record AgentOperatorRecordDto(int Id, string Name, bool Enabled, string Email, string Pager, string NetSend, int PagerDays, AgentDutyHoursDto Weekday, AgentDutyHoursDto Saturday,
    AgentDutyHoursDto Sunday, string? LastEmail = null, string? LastPager = null, string? LastNetSend = null);
internal sealed record AgentAlertRowDto(int Id, string Name, bool Enabled, string Kind, int MessageId, int Severity);
internal sealed record AgentNotificationRowDto(int AlertId, int OperatorId, int Methods);
internal sealed record AgentJobNotifyRowDto(string Id, string Name, string Email, string Page, string NetSend);
/// <summary>The Operators and notifications grid's describe (AG-7, agent-operator.ts AgentOperatorsModel).</summary>
internal sealed record AgentOperatorsDto(string Login, bool Sysadmin, string Platform, List<AgentOperatorRecordDto> Operators, List<AgentNotificationRowDto> Notifications, AgentJobMailDto Mail,
    string? ReadOnly = null, bool? OperatorsTruncated = null, List<AgentAlertRowDto>? Alerts = null, bool? AlertsTruncated = null, List<AgentJobNotifyRowDto>? Jobs = null);
/// <summary>The proxy document's describe (AG-8b, src/shared/actions/agent-proxy.ts AgentProxyDocumentModel).</summary>
internal sealed record AgentProxyDocumentDto(AgentProxyRecordDto? Proxy, string Platform, List<ProxySubsystemDto> Subsystems, List<ProxyCredentialDto> Credentials, bool CredentialsTruncated,
    bool CanCreateCredential, List<ProxyPrincipalDto> PrincipalChoices, List<ProxyReferenceDto>? References = null, bool? ReferencesTruncated = null,
    bool? PrincipalsTruncated = null);
internal sealed record AgentProxyRecordDto(int Id, string Name, bool Enabled, string Description, string Credential, List<int> Subsystems, List<ProxyPrincipalDto> Principals, string? CredentialIdentity = null);
internal sealed record ProxySubsystemDto(int Id, string Name);
internal sealed record ProxyCredentialDto(string Name, string Identity);
internal sealed record ProxyReferenceDto(string Job, int StepId, string Step, string Subsystem);
/// <summary>The credential document's describe (AG-8b, CredentialDocumentModel). The secret is never read.</summary>
internal sealed record CredentialDocumentDto(CredentialRecordDto? Credential, string Platform, List<string> Providers, string? ReadOnly = null, List<CredentialUseDto>? UsedBy = null, bool? UsedByTruncated = null);
internal sealed record CredentialRecordDto(int Id, string Name, string Identity, string Created, string Modified, string? Provider = null);
internal sealed record CredentialUseDto(string Proxy, List<string> Subsystems, List<CredentialStepDto> Steps);
internal sealed record CredentialStepDto(string Job, int StepId, string Step);
/// <summary>The job document's describe (AG-6a, src/shared/actions/agent-job.ts AgentJobDocumentModel). Job is null for New Job; Operators null
/// when the login may not read them; Owners for sysadmin only; Alerts null where the section is hidden (below SQLAgentOperatorRole, or a
/// platform without alerts).</summary>
internal sealed record AgentJobDocumentDto(AgentJobRecordDto? Job, string Login, bool Sysadmin, string Platform, List<string> Categories, List<AgentJobStepRowDto> Steps, bool AlertsEditable,
    AgentJobMailDto Mail, string? ReadOnly = null, List<AgentJobOperatorDto>? Operators = null, List<string>? Owners = null, List<AgentJobAlertDto>? Alerts = null,
    List<string>? Jobs = null, List<string>? JobIds = null, List<string>? Subsystems = null, List<AgentJobProxyDto>? Proxies = null, List<string>? Databases = null,
    bool? StepsTruncated = null, List<AgentScheduleRecordDto>? Schedules = null, string? Now = null);
/// <summary>A proxy the step editor's Run as offers (AG-6b): the step types sp_help_proxy @subsystem_name lists it for.</summary>
internal sealed record AgentJobProxyDto(int Id, string Name, bool Enabled, List<string> Subsystems, string? Identity = null);
/// <summary>A schedule as sp_help_schedule or sp_help_jobschedule list it (agent-schedule.ts AgentScheduleRecord), with its owner, version and
/// modified date from sysschedules_localserver_view where that lists it.</summary>
internal sealed record AgentScheduleRecordDto(int Id, string Name, bool Enabled, int FreqType, int FreqInterval, int FreqSubdayType, int FreqSubdayInterval, int FreqRelativeInterval,
    int FreqRecurrenceFactor, int ActiveStartDate, int ActiveEndDate, int ActiveStartTime, int ActiveEndTime, int JobCount, string? Owner = null, int? Version = null, string? Modified = null);
/// <summary>The Schedules describe (AG-6c, agent-schedule.ts AgentSchedulesModel).</summary>
internal sealed record AgentSchedulesDto(string Login, bool Sysadmin, string Platform, string Now, List<AgentScheduleRecordDto> Schedules, bool? IdleDefined = null, bool? Truncated = null,
    List<AgentScheduleJobDto>? Jobs = null, List<AgentScheduleLinkDto>? Links = null, List<AgentJobDurationDto>? Durations = null, List<AgentScheduleJobDto>? ScheduleJobs = null);
internal sealed record AgentScheduleJobDto(string Id, string Name, bool Enabled, string Owner, int Version);
/// <summary>Which job uses which schedule, with sysjobschedules' next run (yyyymmdd, hhmmss) once Agent has written one, and the job's own
/// next run from sysjobactivity (AG-14).</summary>
internal sealed record AgentScheduleLinkDto(int ScheduleId, string JobId, int? NextRunDate = null, int? NextRunTime = null, int? JobNextRunDate = null, int? JobNextRunTime = null);
internal sealed record AgentJobDurationDto(string JobId, int Seconds);
internal sealed record AgentJobRecordDto(string JobId, string Name, bool Enabled, string Description, string Category, string Owner, int EmailLevel, string EmailOperator, int PageLevel,
    string PageOperator, int NetSendLevel, string NetSendOperator, int EventLogLevel, int DeleteLevel, string Created, string Modified, int Version, int StartStepId,
    string? LastRun = null, int? LastOutcome = null);
/// <summary>A step as sp_help_jobstep reads it: AG-6a's id, name and type, and AG-6b's whole content.</summary>
internal sealed record AgentJobStepRowDto(int Id, string Name, string Subsystem, string? Command = null, int? Flags = null, int? CmdexecSuccessCode = null, int? OnSuccessAction = null,
    int? OnSuccessStepId = null, int? OnFailAction = null, int? OnFailStepId = null, string? Server = null, string? DatabaseName = null, string? DatabaseUserName = null,
    int? RetryAttempts = null, int? RetryInterval = null, int? OsRunPriority = null, string? OutputFileName = null, int? ProxyId = null, bool? CommandTruncated = null);
internal sealed record AgentDutyHoursDto(int Start, int End);
internal sealed record AgentJobOperatorDto(string Name, bool Enabled, bool Email, bool Pager, bool NetSend, int PagerDays, AgentDutyHoursDto Weekday, AgentDutyHoursDto Saturday, AgentDutyHoursDto Sunday);
internal sealed record AgentJobAlertDto(int Id, string Name, bool Enabled, int Severity, int MessageId);
internal sealed record AgentJobMailDto(bool Checked, bool Sysadmin, bool? Xps = null, int? Profiles = null, bool? UseDatabaseMail = null, string? AgentProfile = null);
/// <summary>SQL Server Agent Properties' describe (AG-8a, src/shared/actions/agent-properties.ts AgentPropertiesModel).</summary>
internal sealed record AgentPropertiesDto(AgentSettingsDto Settings, string ServerNow, int ServerOffsetMinutes, string? ReadOnly = null, AgentHistoryFactsDto? History = null, string? HistoryNote = null,
    string? SettingsNote = null);
internal sealed record AgentSettingsDto(bool SqlserverRestart, bool MonitorAutostart, int HistoryMaxRows, int HistoryMaxRowsPerJob, bool? AutoStart = null, string? StartupAccount = null,
    string? ErrorLogFile = null, int? ErrorLoggingLevel = null);
internal sealed record AgentHistoryFactsDto(long Total, long Recent, List<AgentRetentionJobDto> Jobs, bool JobsTruncated, List<AgentHistoryAgeDto> Ages);
internal sealed record AgentRetentionJobDto(string Name, long Rows, long Recent);
internal sealed record AgentHistoryAgeDto(int Days, long Rows);
/// <summary>Start Job at Step's facts (AG-2): the job it read, whether it is enabled and running, and its steps (at most agentLimits.stepsPerJob).</summary>
internal sealed record AgentJobFactsDto(string Name, AgentIdentityDto AgentIdentity, bool Enabled, bool Running, List<AgentJobStepDto> Steps, bool StepsTruncated);
internal sealed record AgentJobStepDto(int Id, string Name);
/// <summary>The Agent service dialogs' facts (AG-2): the machine and service they act on, and the state the Service Control Manager reports
/// (src/shared/actions/schema.ts agentServiceStates).</summary>
internal sealed record AgentServiceFactsDto(string Machine, string Service, string State);
/// <summary>Table Properties' describe (src/shared/actions/tables.ts TablePropertiesModel): every page's facts, the lists clipped to the
/// catalogue's limits (the flags say so), and why nothing can change, when nothing can.</summary>
internal sealed record TablePropertiesDto(TableGeneralDto General, TableStorageDto Storage, TableChangeTrackingDto ChangeTracking, List<TablePermissionDto> Permissions, bool PermissionsTruncated,
    List<TableExtendedPropertyDto> ExtendedProperties, bool ExtendedPropertiesTruncated, int Level, TableTemporalDto? Temporal = null, TableLedgerDto? Ledger = null,
    List<TableSecurityPredicateDto>? SecurityPredicates = null, bool? SecurityPredicatesTruncated = null, string? ReadOnlyReason = null);
internal sealed record TableGeneralDto(string Name, string Schema, string Created, bool SystemObject, bool Replicated, string LockEscalation, bool MemoryOptimized, bool FileTable, bool External,
    int Id, string? Modified = null, bool? AnsiNulls = null, string? Durability = null, string? Graph = null);
internal sealed record TableStorageDto(bool Partitioned, List<TablePartitionDto> Partitions, bool PartitionsTruncated, long? RowCount = null, long? DataSpaceKb = null, long? IndexSpaceKb = null,
    string? Compression = null, string? Filegroup = null, string? TextFilegroup = null, string? FilestreamFilegroup = null, string? PartitionScheme = null, string? PartitionColumn = null);
internal sealed record TablePartitionDto(int Number, long Rows, string Compression, string? Filegroup = null);
internal sealed record TableTemporalDto(string Type, string? Other = null, string? PeriodStart = null, string? PeriodEnd = null, string? Retention = null);
internal sealed record TableLedgerDto(string Type, bool Dropped, string? View = null, string? History = null);
internal sealed record TableChangeTrackingDto(bool DatabaseEnabled, bool Enabled, bool TrackColumnsUpdated, bool PrimaryKey);
internal sealed record TablePermissionDto(string Principal, string PrincipalType, string Permission, string State, string Grantor, string? Column = null);
internal sealed record TableSecurityPredicateDto(string Policy, string Type, string Predicate, bool Enabled, string? Operation = null, bool? PredicateTruncated = null);
internal sealed record TableExtendedPropertyDto(string Name, string Value, string? Type = null, bool? Truncated = null);
/// <summary>Check Names (the windowsPrincipal describe, D2e; logins.ts WindowsPrincipal): the account as typed (xp_logininfo echoes it), whether a
/// login gives it access (no row: the server found the account but none does), its type (user or group) and the path of its access.</summary>
internal sealed record WindowsPrincipalDto(string AccountName, bool Access, string? Type = null, string? Via = null);
/// <summary>What Login Properties reads of the login besides its facts and New Login's lists (src/shared/actions/logins.ts
/// LoginPropertiesFacts): its default database and language, the server roles it is a member of (at most loginLimits.serverRoles),
/// the database users mapped to it in the databases the scan read (Read, by name; a database it did not read shows "Not read"), its
/// explicit server-level permissions (D2d; none read for SQL Server's own logins), at most loginLimits.explicitPermissions, its mapped
/// credentials and, for a certificate or asymmetric key login, the certificate or key it is mapped to (D2e).</summary>
internal sealed record LoginPropertiesDto(string DefaultDatabase, string? DefaultLanguage, List<string> ServerRoles, bool ServerRolesTruncated, List<LoginMappedUserDto> Users, List<string> Read,
    List<ExplicitPermissionDto> Permissions, bool PermissionsTruncated, List<string> Credentials, bool CredentialsTruncated, string? Certificate = null, string? AsymmetricKey = null);
/// <summary>A user mapped to the login in one database: its name and default schema, and whether it is dbo (the login owns the database).</summary>
internal sealed record LoginMappedUserDto(string Database, string User, string? DefaultSchema, bool Owner);
/// <summary>The user mapped to a login in one database, as User Mapping's read with a login finds it.</summary>
internal sealed record LoginDatabaseUserDto(string Name, string? DefaultSchema, bool Owner);
/// <summary>User Mapping's read of one database (src/shared/actions/logins.ts LoginDatabaseRoles): its roles and schemas by name, each
/// bounded by loginLimits, and whether guest has CONNECT there. With a login (Login Properties): User, the user mapped to it there
/// (none when absent), and MemberOf, the roles that user is a member of (empty without a user).</summary>
internal sealed record LoginDatabaseRolesDto(List<string> Roles, bool RolesTruncated, bool Guest, List<string> Schemas, bool SchemasTruncated, LoginDatabaseUserDto? User = null,
    List<string>? MemberOf = null);
/// <summary>New Database's file (src/shared/actions/new-database.ts): Type rows, log or filestream; Filegroup none for a log; SizeMb none
/// for a container; Path the folder and FileName the file (a container's folder) in it.</summary>
internal sealed record NewDatabaseFileDto(string Name, string Type, GrowthDto Growth, string Path, string FileName, string? Filegroup = null, long? SizeMb = null);
/// <summary>Type rows, filestream or memoryOptimized; PRIMARY first.</summary>
internal sealed record NewDatabaseFilegroupDto(string Name, string Type, bool? ReadOnly = null, bool? IsDefault = null, bool? AutogrowAllFiles = null);
/// <summary>New Database's design: Containment NONE or PARTIAL; Options and Scoped only what differs from model, as tokens.</summary>
internal sealed record NewDatabaseDesignDto(List<NewDatabaseFileDto> Files, List<NewDatabaseFilegroupDto> Filegroups, string Containment, Dictionary<string, string> Options,
    Dictionary<string, string> Scoped, string? Owner = null, string? Collation = null, bool? Ledger = null);
/// <summary>What New Database reads: model as Database Properties reads it, the default folders, the server's collation, whether the
/// login may create a database (CREATE ANY DATABASE), master's compatibility level and whether the server runs on Linux.</summary>
internal sealed record NewDatabaseModelDto(DatabasePropertiesDto Model, string DataPath, string LogPath, string ServerCollation, bool CanCreate, int MasterLevel, bool Linux);
/// <summary>New Login's describe (src/shared/actions/logins.ts NewLoginModel): the server's facts, then the databases, languages and
/// server roles its lists offer, each bounded by loginLimits (a truncation flag says more exist).</summary>
internal sealed record NewLoginModelDto(NewLoginServerDto Server, List<NewLoginDatabaseDto> Databases, bool DatabasesTruncated, List<NewLoginLanguageDto> Languages,
    List<NewLoginServerRoleDto> ServerRoles, bool ServerRolesTruncated, SecurablesModelDto Securables, List<string> Certificates, bool CertificatesTruncated, List<string> AsymmetricKeys,
    bool AsymmetricKeysTruncated, List<NewLoginCredentialDto> Credentials, bool CredentialsTruncated);
/// <summary>Engine: box or managedInstance (the actions' ServerEngine), which decides the kinds and options New Login offers (D2e).</summary>
internal sealed record NewLoginServerDto(int Level, bool Linux, bool WindowsOnly, bool CanCreate, string Engine);
/// <summary>A credential New Login's Map to Credential lists: its name and, for an EKM credential, its cryptographic provider's.</summary>
internal sealed record NewLoginCredentialDto(string Name, string? Provider = null);
/// <summary>A database User Mapping lists: its sys.databases state, whether this login can open it, and whether it is read-only (set
/// READ_ONLY, a standby or a snapshot), where no user can be created.</summary>
internal sealed record NewLoginDatabaseDto(string Name, int State, bool Accessible, bool ReadOnly);
internal sealed record NewLoginLanguageDto(string Name, string Alias);
internal sealed record NewLoginServerRoleDto(string Name, bool Fixed);
/// <summary>The table designer's new table (src/shared/designer/schema.ts): columns in order and the primary key as column indexes in key order.</summary>
internal sealed record TableDesignDto(string Schema, string Name, List<DesignColumnDto> Columns, List<int> PrimaryKey);
internal sealed record DesignColumnDto(string Name, DesignTypeDto Type, bool AllowNulls, DesignIdentityDto? Identity = null);
/// <summary>A system type from the designer catalogue and the parameters its kind takes.</summary>
internal sealed record DesignTypeDto(string System, int? Length = null, bool? Max = null, int? Precision = null, int? Scale = null, int? Dimensions = null);
/// <summary>Whole numbers of at most 38 digits, as text (decimal(38, 0) does not fit a C# number).</summary>
internal sealed record DesignIdentityDto(string Seed, string Increment);
internal sealed record TableDesignerModelDto(string Database, int Band, List<string> Schemas, bool SchemasTruncated, string DefaultSchema, string DefaultFilegroup,
    bool? CanCreate = null);
internal sealed record ActionScriptResult(string? Text, string Database, List<string> Warnings, ActionError? Error = null);
/// <summary>One step of an action's reply (src/shared/actions/schema.ts ActionStep). Status: done, failed, skipped or cancelled;
/// Title: what the step does (at most 64 characters, constant text); Message: SQL Server's text for a failed one; Detail: a name
/// the step acts on (at most 128 characters, never a secret); Compensates: it undid an earlier step's change, or cleaned up,
/// after a failure or Stop; Progress: percent done (0-100) of a long step. ActionSteps.Bound clips them all.</summary>
internal sealed record ActionStepDto(string Status, string Title, string? Message = null, string? Detail = null, bool? Compensates = null, int? Progress = null);
/// <summary>A restore's destination after the run (schema.ts RestoredDatabase), read last (critic A12): sys.databases' state and user_access;
/// or Absent when no database has the name, with the files a dropped partly restored database left on disk (FilesUnknown: whether
/// they are could not be asked). The reply leaves it out when it could not be read. After a file restore, FilesRestoring names the database's files
/// still RESTORING (sys.master_files.state 1), by logical name.</summary>
internal sealed record RestoredDatabaseDto(int? State, int? UserAccess, bool? Absent = null, List<string>? FilesLeft = null, bool? FilesUnknown = null, List<string>? FilesRestoring = null);
/// <summary>FilesKept: Detach's files left on the server once the database was detached (at most the catalogue's detachFiles); Identity: a
/// renamed database's under its new name (src/shared/actions/schema.ts ActionExecuteResult); Sessions: a login action's count of the sessions
/// connected as the login (VIEW SERVER STATE), which Disable leaves connected.</summary>
internal sealed record ActionExecuteResult(List<ActionStepDto> Steps, List<string> Messages, long ElapsedMs, ActionError? Error = null, RestoredDatabaseDto? Restored = null,
    List<DatabaseFileRefDto>? FilesKept = null, DatabaseIdentityDto? Identity = null, int? Sessions = null,
    List<ConnectionBindingChange>? BindingChanges = null, bool? BindingChangesComplete = null, string? AgentService = null);
/// <summary>A confirmed action-induced change to one live handle's backend settings. Monotonic safe-integer revision;
/// initial connect is revision 0. At most 256 distinct handles per result. PasswordChanged carries no secret: main uses
/// only the matching validated action's transient password. NewDatabase is the resulting catalog, at most 128 characters.</summary>
internal sealed record ConnectionBindingChange(string ConnectionId, long BindingRevision, string? NewDatabase = null, bool? PasswordChanged = null);

/// <summary>ssis.describe (src/shared/ssis/schema.ts): a view of the SSIS catalogue and the tree object it describes.</summary>
internal sealed record SsisDescribeArgs(string ConnectionId, string RequestId, string View, ObjectRefDto Target);
internal sealed record SsisError(string Code, string Message, bool Retryable);
/// <summary>Model is one of the Ssis*Model records below, whose View names it; Revision is a SHA-256 of what a later write
/// depends on (SsisService.Revision), absent when the model is truncated.</summary>
internal sealed record SsisDescribeResult(object? Model, string? Revision, long ElapsedMs, SsisError? Error = null);
/// <summary>Admin is sysadmin or ssis_admin; SsisAdmin and SsisLogreader are read only for logins that are not sysadmin.</summary>
internal sealed record SsisRolesDto(bool Sysadmin, bool Admin, bool SsisAdmin, bool SsisLogreader);
/// <summary>Auth: sql, integrated or entra. Features: src/shared/ssis/catalog.ts ssisFeatures, each found or not.</summary>
internal sealed record SsisProfileDto(int Band, bool Cloud, string HostPlatform, string Auth, bool Rcsi, Dictionary<string, bool> Features, SsisRolesDto Roles);
internal sealed record SsisPropertyDto(string Name, string Value);
/// <summary>Times are datetimeoffset in ISO 8601 with their offset (never converted to datetime).</summary>
/// <summary>CustomizedLevels: catalog.customized_logging_levels' names, read with the properties (an admin's, on a catalog that has them).</summary>
internal sealed record SsisCatalogModel(string View, string Name, SsisProfileDto Profile, long Folders, List<SsisPropertyDto>? Properties, bool Truncated, List<string>? CustomizedLevels = null);
internal sealed record SsisFolderModel(string View, long Id, string Name, string? Description, string CreatedBy, string Created, long Projects, long Environments);
/// <summary>A sensitive parameter never carries a value.</summary>
internal sealed record SsisParameterDto(string Name, string DataType, bool Required, bool Sensitive, string? Description, string? DesignDefault, string? Value, string ValueType, bool ValueSet,
    string? Variable);
internal sealed record SsisPackageRowDto(string Name, bool EntryPoint, string? Description, string Version);
internal sealed record SsisReferenceDto(long Id, string Type, string? Folder, string Environment, string ValidationStatus);
/// <summary>An environment Add reference offers: its folder, name and variable count.</summary>
internal sealed record SsisEnvironmentChoiceDto(string Folder, string Name, long Variables);
/// <summary>A parameter bound to an environment variable: Object is its package, null for a project parameter.</summary>
internal sealed record SsisBindingDto(string? Object, string Parameter, string Variable);
/// <summary>An environment holding a variable named as a binding's.</summary>
internal sealed record SsisBindingVariableDto(string Folder, string Environment, string Variable);
internal sealed record SsisProjectModel(string View, long Id, string Folder, string Name, string? Description, int? FormatVersion, string DeployedBy, string Deployed, string Created,
    long VersionLsn, string ValidationStatus, string? Validated, List<SsisPackageRowDto> Packages, List<SsisParameterDto> Parameters, List<SsisReferenceDto> References,
    List<SsisEnvironmentChoiceDto> Environments, List<SsisBindingDto> Bindings, List<SsisBindingVariableDto> BindingVariables, bool Truncated);
internal sealed record SsisPackageModel(string View, long Id, string Folder, string Project, string Name, string? Description, int FormatVersion, string Version, string? VersionComments,
    bool EntryPoint, string ValidationStatus, string? Validated, List<SsisParameterDto> Parameters, bool Truncated);
internal sealed record SsisEnvironmentVariablePreviewDto(string EnvironmentFolder, string Environment, string Name, string Type, bool Sensitive, string? Value, bool Masked);
internal sealed record SsisCustomizedLoggingLevelDto(string Name, string? Description);
internal sealed record SsisPackageExecuteModel(string View, long Id, string Folder, string Project, string Name, string? Description, bool EntryPoint, string Auth, bool Cloud,
    bool ScaleOutSupported, long? ScaleOutWorkers, int? DefaultLoggingLevel, List<SsisParameterDto> ProjectParameters, List<SsisParameterDto> PackageParameters,
    List<SsisReferenceDto> References, List<SsisEnvironmentVariablePreviewDto> EnvironmentVariables, List<SsisCustomizedLoggingLevelDto> CustomizedLoggingLevels, bool Truncated);
internal sealed record SsisVariableDto(string Name, string Type, string? Description, bool Sensitive, string? Value);
internal sealed record SsisPackageIndexRowDto(string Folder, string Project, string Name, bool EntryPoint);
/// <summary>The packages view: every package the login may read, in path order. It has no revision.</summary>
internal sealed record SsisPackagesModel(string View, List<SsisPackageIndexRowDto> Packages, bool Truncated);
internal sealed record SsisEnvironmentModel(string View, long Id, string Folder, string Name, string? Description, string CreatedBy, string Created, List<SsisVariableDto> Variables, bool Truncated);
internal sealed record SsisExecuteParameterDto(int ObjectType, string Name, string DataType, string Value, bool? Sensitive = null)
{
    private bool PrintMembers(System.Text.StringBuilder builder)
    {
        builder.Append("ObjectType = ").Append(ObjectType).Append(", Name = ").Append(Name).Append(", DataType = ").Append(DataType)
            .Append(", Value = <redacted>, Sensitive = ").Append(Sensitive);
        return true;
    }
}
internal sealed record SsisPropertyOverrideDto(string Path, string Value, bool Sensitive)
{
    private bool PrintMembers(System.Text.StringBuilder builder)
    {
        builder.Append("Path = ").Append(Path).Append(", Value = <redacted>, Sensitive = ").Append(Sensitive);
        return true;
    }
}
internal sealed record SsisCloneVariableDto(string Name, string DataType, bool Sensitive, string Value, string? Description = null)
{
    private bool PrintMembers(System.Text.StringBuilder builder)
    {
        builder.Append("Name = ").Append(Name).Append(", DataType = ").Append(DataType)
            .Append(", Sensitive = ").Append(Sensitive).Append(", Value = <redacted>");
        return true;
    }
}
internal sealed record SsisExpectedExecution(string Folder, string Project, string Package);
/// <summary>ssis.execute's action (src/shared/ssis/schema.ts SsisAction): the verb and its own members, null for other verbs'.
/// SsisActionService.Validate refuses a member its verb does not take.
/// Sensitive fields (Password, Value, PropertyValue, Parameters, PropertyOverrides, Variables) are never printed.</summary>
internal sealed record SsisActionDto(string Verb, long? OperationId = null, string? Password = null, bool? EnableClr = null, bool? StartupProcedure = null,
    string? Folder = null, string? Project = null, string? Type = null, string? EnvironmentFolder = null, string? Environment = null, long? ReferenceId = null, List<SsisPropertyDto>? Properties = null,
    string? Package = null, bool? Use32bit = null, bool? RunInScaleOut = null, bool? UseAnyWorker = null, int? RetryCount = null, int? LoggingLevel = null,
    string? CustomizedLoggingLevel = null, bool? DumpOnError = null, bool? DumpOnEvent = null, string? DumpEventCode = null,
    List<SsisExecuteParameterDto>? Parameters = null, List<SsisPropertyOverrideDto>? PropertyOverrides = null,
    string? Description = null, string? VariableName = null, string? DataType = null, bool? Sensitive = null, string? Value = null,
    string? PropertyName = null, string? PropertyValue = null, string? TargetFolder = null, string? TargetEnvironment = null,
    List<SsisCloneVariableDto>? Variables = null, int? ObjectType = null, string? ParameterName = null, string? ValueType = null,
    SsisExpectedExecution? ExpectedExecution = null)
{
    private bool PrintMembers(System.Text.StringBuilder builder)
    {
        builder.Append("Verb = ").Append(Verb).Append(", OperationId = ").Append(OperationId).Append(", Password = ").Append(Password is null ? "null" : "<redacted>")
            .Append(", EnableClr = ").Append(EnableClr).Append(", StartupProcedure = ").Append(StartupProcedure).Append(", ReferenceId = ").Append(ReferenceId)
            .Append(", Properties = ").Append(Properties is null ? "null" : Properties.Count + " properties")
            .Append(", Parameters = ").Append(Parameters?.Count ?? 0).Append(", PropertyOverrides = ").Append(PropertyOverrides?.Count ?? 0)
            .Append(", Value = ").Append(Value is null ? "null" : "<redacted>")
            .Append(", PropertyValue = ").Append(PropertyValue is null ? "null" : "<redacted>")
            .Append(", Variables = ").Append(Variables?.Count ?? 0);
        return true;
    }
}
/// <summary>ssis.execute: Revision is a describe's, only for a verb that takes one.</summary>
internal sealed record SsisExecuteArgs(string ConnectionId, string RequestId, SsisActionDto Action, string? Revision = null);
/// <summary>Evidence from executePackage's call to catalog.start_execution, independent of which optional steps ran.</summary>
[JsonConverter(typeof(JsonStringEnumConverter<SsisStartDisposition>))]
internal enum SsisStartDisposition
{
    [JsonStringEnumMemberName("notStarted")] NotStarted,
    [JsonStringEnumMemberName("started")] Started,
    [JsonStringEnumMemberName("unknown")] Unknown
}
/// <summary>The steps the write ran, in order (none when it was refused first). Only executePackage supplies StartDisposition and a known ExecutionId.</summary>
internal sealed record SsisExecuteResult(List<ActionStepDto> Steps, long ElapsedMs, SsisError? Error = null, long? ExecutionId = null,
    SsisStartDisposition? StartDisposition = null, bool? StartSettled = null);
/// <summary>ssis.catalogSetup (src/shared/ssis/schema.ts): what Create Catalog's dialog reads.</summary>
internal sealed record SsisCatalogSetupArgs(string ConnectionId, string RequestId);
/// <summary>What Create Catalog will do on the server: SsisCatalogSetup in src/shared/ssis/schema.ts.</summary>
internal sealed record SsisCatalogSetupDto(string Catalog, bool ClrEnabled, bool StartupDefault, string BackupFile, string DataFile, string LogFile);
internal sealed record SsisCatalogSetupResult(SsisCatalogSetupDto? Setup, long ElapsedMs, SsisError? Error = null);
/// <summary>ssis.execution (src/shared/ssis/schema.ts SsisExecutionRequest) reads a run page with optional message filters.
/// SummaryOnly omits messages, run history and usual-duration medians for compare and Studio. VerifyStart reads only the committed overview.
/// These two modes are mutually exclusive and neither accepts message filters.</summary>
internal sealed record SsisExecutionArgs(string ConnectionId, string RequestId, long ExecutionId, List<int>? Types = null, string? Source = null,
    bool? SummaryOnly = null, bool VerifyStart = false);
/// <summary>SsisExecutionOverview in src/shared/ssis/schema.ts.</summary>
internal sealed record SsisExecutionOverviewDto(long Id, string Folder, string Project, string Package, string? EnvironmentFolder, string? Environment, string ExecutedAs, string Caller,
    bool Use32bit, int Status, string? Created, string? Started, string? Ended, string? StoppedBy, string? Server, string? Machine, string Now);
/// <summary>SsisExecutionMessage in src/shared/ssis/schema.ts.</summary>
internal sealed record SsisExecutionMessageDto(long? Id, string Time, int Type, int? SourceType, string? Source, string? Package, string? Event, string? Path, int? Code, string Message);
internal sealed record SsisMessageCountDto(int Type, long Count);
/// <summary>SsisExecutionTask in src/shared/ssis/schema.ts.</summary>
internal sealed record SsisExecutionTaskDto(string Path, string Name, string? Started, string? Ended, long? DurationMs, long Runs, bool Failed, long? UsualMs, bool? Running = null, int? PercentComplete = null, string? ExecutableGuid = null);
/// <summary>SsisExecutionDataFlow in src/shared/ssis/schema.ts.</summary>
internal sealed record SsisExecutionDataFlowDto(string Task, string Path, string SourceComponent, string DestinationComponent, long RowsSent, long Buffers);
/// <summary>SsisExecutionParameter in src/shared/ssis/schema.ts; Value is null for a sensitive parameter.</summary>
internal sealed record SsisExecutionParameterDto(int ObjectType, string Name, string DataType, string? Value, bool Sensitive, bool Required, bool ValueSet, bool RuntimeOverride);
/// <summary>SsisPackageRun in src/shared/ssis/schema.ts.</summary>
internal sealed record SsisPackageRunDto(long Id, int Status, string? Created, string? Started, string? Ended, string? Caller = null, long? Errors = null, long? Warnings = null);
internal sealed record SsisExecutionModel(SsisExecutionOverviewDto Overview, List<SsisMessageCountDto> Counts, List<int>? Types, string? Source, List<SsisExecutionMessageDto> Messages, bool Truncated,
    List<SsisExecutionTaskDto> Tasks, bool TasksTruncated, List<SsisExecutionParameterDto> Parameters, List<SsisPackageRunDto> Runs, long? Newer, SsisExecutionMessageDto? FirstError = null,
    List<SsisExecutionDataFlowDto>? DataFlows = null);
internal sealed record SsisExecutionResult(SsisExecutionModel? Model, long ElapsedMs, SsisError? Error = null, SsisExecutionOverviewDto? Verification = null);
/// <summary>ssis.packageRuns (src/shared/ssis/schema.ts SsisPackageRunsRequest): one package's newest runs.</summary>
internal sealed record SsisPackageRunsArgs(string ConnectionId, string RequestId, string Folder, string Project, string Package);
internal sealed record SsisPackageRunsModel(string Folder, string Project, string Package, List<SsisPackageRunDto> Runs, bool Truncated, string Now);
internal sealed record SsisPackageRunsResult(SsisPackageRunsModel? Model, long ElapsedMs, SsisError? Error = null);
/// <summary>agent.profile (src/shared/agent/profile.ts): one login's SQL Server Agent facts on one server.</summary>
internal sealed record AgentProfileArgs(string ConnectionId, string RequestId);
/// <summary>AgentProfile in src/shared/agent/profile.ts; AgentXps and DatabaseMailXps are absent when unreadable: msdb refused the login and the server-scope read failed too.</summary>
internal sealed record AgentProfileDto(string Platform, int EngineEdition, bool MsdbAccess, bool Sysadmin, bool UserRole, bool ReaderRole, bool OperatorRole, bool PurgeHistory,
    bool ServerServices, bool Sessions, bool AlterAnyCredential, bool Clustered, bool? AgentXps, bool? DatabaseMailXps, bool DatabaseMail);
internal sealed record AgentProfileResult(AgentProfileDto? Profile, long ElapsedMs, ExplorerError? Error = null);
/// <summary>activity.details (src/shared/activity/schema.ts): one session by its id and login time (server local time,
/// yyyy-MM-ddTHH:mm:ss.fffffff); Text asks for one text whole, Locks also reads its locks. SessionActions re-checks every bound.</summary>
internal sealed record ActivityDetailsArgs(string ConnectionId, string RequestId, int SessionId, string LoginTime, string? Text = null, bool? Locks = null);
/// <summary>activity.kill: 1 to 64 distinct sessions, each with the login time and host process id its row showed.</summary>
internal sealed record ActivityKillArgs(string ConnectionId, List<ActivityKillSessionDto?> Sessions);
internal sealed record ActivityKillSessionDto(int SessionId, string LoginTime, int? HostProcessId);
/// <summary>A failure as a value (a live error code), as Object Explorer's are.</summary>
internal sealed record ActivityError(string Code, string Message, bool Retryable);
internal sealed record ActivitySectionError(string Section, string Code, string Message);
internal sealed record ActivityText(string Text, long Chars, bool Truncated);
internal sealed record ActivitySessionDto(int SessionId, string LoginTime, bool IsUserProcess, string Login, string IsolationLevel, string Status, int RequestCount, long CpuMs,
    long LogicalReads, long Reads, long Writes, long MemoryKb, int OpenTransactions, string? OriginalLogin = null, string? HostName = null, int? HostProcessId = null,
    string? Application = null, string? Interface = null, string? NetAddress = null, string? Transport = null, bool? Encrypted = null, string? AuthScheme = null,
    string? Database = null, string? Command = null, int? RequestId = null, string? WaitType = null, long? WaitTimeMs = null, string? WaitResource = null, int? BlockedBy = null,
    long? ElapsedMs = null, double? PercentComplete = null, int? Dop = null, long? GrantedMemoryKb = null, string? LastRequestStart = null, string? LastRequestEnd = null);
internal sealed record ActivityInputBufferDto(ActivityText Text, string? EventType = null, int? Parameters = null);
internal sealed record ActivitySessionWaitDto(string WaitType, long WaitingTasks, long WaitTimeMs, long MaxWaitTimeMs, long SignalWaitTimeMs);
internal sealed record ActivityTransactionDto(long TransactionId, string Type, string State, bool UserTransaction, string? Name = null, string? BeginTime = null, string? Database = null,
    long? LogBytesUsed = null, long? LogBytesReserved = null);
internal sealed record ActivityTempdbDto(long UserObjectsKb, long InternalObjectsKb);
internal sealed record ActivityLockDto(string ResourceType, string Mode, string Status, long Count, string? Database = null, int? DatabaseId = null);
/// <summary>State: present, ended, changed (nothing else read), or unknown with Error. Sections are null when not read.</summary>
internal sealed record ActivityDetailsResult(int SessionId, string State, long ElapsedMs, ActivitySessionDto? Session = null, ActivityText? Statement = null, ActivityText? Batch = null,
    ActivityInputBufferDto? InputBuffer = null, List<ActivitySessionWaitDto>? Waits = null, List<ActivityTransactionDto>? Transactions = null, bool? TransactionsTruncated = null,
    ActivityTempdbDto? Tempdb = null, List<ActivityLockDto>? Locks = null, bool? LocksTruncated = null, List<ActivitySectionError>? SectionErrors = null, string? ReadAt = null,
    ActivityError? Error = null);
internal sealed record ActivityKillOutcomeDto(int SessionId, string Outcome, string? Message = null);
/// <summary>Results: the sessions tried, in order; Error says why the rest were not.</summary>
internal sealed record ActivityKillResult(List<ActivityKillOutcomeDto> Results, long ElapsedMs, ActivityError? Error = null);
/// <summary>activity.sessionPlan (src/shared/activity/schema.ts): View Live Plan or View Cached Plan bound against SPID reuse.</summary>
internal sealed record ActivitySessionPlanArgs(string RequestId, string ConnectionId, string Mode, int SessionId, string LoginTime,
    int? SqlRequestId = null, string? StartTime = null, string? SqlConnectionId = null);
internal sealed record ActivitySessionPlanResult(int SessionId, string Mode, string State, long ElapsedMs,
    string? PlanXml = null, string? Source = null, int? RequestId = null, string? Database = null, long? XmlBytes = null,
    string? Note = null, ActivityError? Error = null);
/// <summary>activity.bufferPoolSnapshot (src/shared/activity/schema.ts): manual one-shot buffer pool breakdown (OPTION (MAXDOP 1)).</summary>
internal sealed record ActivityBufferPoolSnapshotArgs(string RequestId, string ConnectionId);
internal sealed record ActivityBufferPoolDatabaseDto(int DatabaseId, string Database, double CachedMb, double DirtyMb, double CleanMb,
    double FreeSpaceMb, double SharePercent, long PageCount);
internal sealed record ActivityBufferPoolSnapshotResult(List<ActivityBufferPoolDatabaseDto> Databases, double TotalCachedMb, double TotalDirtyMb,
    double TotalFreeSpaceMb, long TotalPages, bool Truncated, string? CapturedAt, long ElapsedMs, ActivityError? Error = null);
/// <summary>deadlocks.list / deadlocks.get (src/shared/deadlocks/schema.ts): system_health Extended Events deadlock reader.</summary>
internal sealed record DeadlocksListArgs(string RequestId, string ConnectionId, int? Limit = null);
internal sealed record DeadlocksGetArgs(string RequestId, string ConnectionId, string DeadlockId, string? Source = null);
internal sealed record DeadlockFrameDto(string? ProcName = null, int? Line = null, int? StmtStart = null, int? StmtEnd = null, string? SqlHandle = null, string? Text = null);
internal sealed record DeadlockProcessDto(string Id, bool IsVictim, List<DeadlockFrameDto> Frames, int? Spid = null, int? Ecid = null, int? TaskPriority = null,
    long? LogUsed = null, string? WaitResource = null, long? WaitTimeMs = null, string? OwnerId = null, string? TransactionName = null,
    string? LastTranStarted = null, string? Xdes = null, string? LockMode = null, string? Status = null, int? Priority = null, int? TranCount = null,
    string? ClientApp = null, string? HostName = null, int? HostPid = null, string? LoginName = null, string? IsolationLevel = null,
    int? CurrentDb = null, string? CurrentDbName = null, string? LastBatchStarted = null, string? LastBatchCompleted = null, string? InputBuffer = null);
internal sealed record DeadlockResourceDto(string Id, string Kind, string RawKind, string DisplayName, string? Detail = null,
    string? ObjectName = null, string? IndexName = null, int? DbId = null, string? HobtId = null, string? AssociatedObjectId = null,
    string? FileId = null, string? PageId = null, string? Subresource = null, string? LockPartition = null, string? Mode = null);
internal sealed record DeadlockEdgeDto(string Id, string Kind, string ProcessId, string ResourceId, string Mode, string? RequestType = null);
internal sealed record DeadlockGraphDto(List<string> VictimIds, List<DeadlockProcessDto> Processes, List<DeadlockResourceDto> Resources,
    List<DeadlockEdgeDto> Edges, List<string> Notices, bool? Truncated = null);
internal sealed record DeadlockListEntryDto(string Id, string TimestampUtc, string Source, int ProcessCount, int ResourceCount, string Summary,
    int? VictimSpid = null, string? VictimLogin = null, string? VictimApp = null, string? Database = null, string? FileName = null, long? FileOffset = null);
internal sealed record DeadlocksListResult(string State, List<DeadlockListEntryDto> Entries, long ElapsedMs, string? SourceUsed = null,
    bool? Truncated = null, bool? RingBufferTruncated = null, bool? CoverageLost = null, string? Note = null, ActivityError? Error = null);
internal sealed record DeadlocksGetResult(string State, string DeadlockId, long ElapsedMs, string? TimestampUtc = null, string? Source = null,
    string? Xml = null, long? XmlBytes = null, DeadlockGraphDto? Graph = null, string? Note = null, ActivityError? Error = null);

/// <summary>queryStore.query (src/shared/query-store/schema.ts): DB-scoped parameterized Query Store read requests.</summary>
internal sealed record QueryStoreQueryArgs(string ConnectionId, string RequestId, string Database, string Operation,
    string? View = null, string? Window = null, string? Metric = null, string? Statistic = null, int? Top = null,
    long? QueryId = null, long? PlanId = null, string? SearchText = null);
internal sealed record QueryStoreError(string Code, string Message, bool Retryable);
internal sealed record QueryStoreOptionsDto(int ActualState, string ActualStateDesc, int DesiredState, string DesiredStateDesc,
    int ReadonlyReason, long CurrentStorageSizeMb, long MaxStorageSizeMb, long FlushIntervalSeconds, long IntervalLengthMinutes,
    long StaleQueryThresholdDays, long MaxPlansPerQuery, string QueryCaptureModeDesc, string SizeBasedCleanupModeDesc,
    string? WaitStatsCaptureModeDesc = null);
internal sealed record QueryStoreCapabilitiesDto(bool SupportsWaitStats, bool CanRead, bool CanWrite, string? WriteBlockedReason = null);
internal sealed record QueryStoreSummaryDto(long TotalQueries, long TotalPlans, long ForcedPlans, long FailedForcedPlans);
internal sealed record QueryStoreRankedRowDto(long QueryId, int ObjectId, string? ObjectName, string SqlPreview, long Executions,
    double MetricValue, double? RecentMetricValue, double? HistoryMetricValue, double? RegressionDelta, int PlanCount,
    bool HasForcedPlan, bool HasForceFailure, string? LastExecutionTime);
internal sealed record QueryStorePlanDto(long PlanId, long QueryId, bool IsForcedPlan, int ForceFailureCount,
    string? LastForceFailureReasonDesc, bool IsTrivialPlan, bool IsParallelPlan, int CompatibilityLevel, string? EngineVersion,
    long CountCompiles, string? LastExecutionTime, long Executions, double MetricValue, double AvgDurationMs, double AvgCpuMs,
    double AvgLogicalReads, double? AvgWaitTimeMs = null);
internal sealed record QueryStoreIntervalPointDto(long IntervalId, string StartTime, string EndTime, long PlanId, long Executions,
    double MetricValue, double AvgDurationMs, double AvgCpuMs, double AvgLogicalReads, double? AvgWaitTimeMs = null);
internal sealed record QueryStoreDetailDto(long QueryId, int ObjectId, string? ObjectName, string SqlText, bool? SqlTruncated,
    List<QueryStorePlanDto> Plans, List<QueryStoreIntervalPointDto> Intervals, bool? IntervalsTruncated = null, bool? PlansTruncated = null,
    string? AsOf = null);
internal sealed record QueryStorePlanXmlDto(long QueryId, long PlanId, string PlanXml, long XmlBytes);
internal sealed record QueryStoreQueryResult(string Operation, string Database, long ElapsedMs,
    QueryStoreOptionsDto? Options = null, QueryStoreCapabilitiesDto? Capabilities = null, QueryStoreSummaryDto? Summary = null,
    List<QueryStoreRankedRowDto>? Rows = null, bool? Truncated = null, QueryStoreDetailDto? Detail = null,
    QueryStorePlanXmlDto? Plan = null, QueryStoreError? Error = null);

/// <summary>What the Connect dialog shows under a failed connection: SQL Server's error number, state and class (level), and
/// the server that answered, plus <c>Reason</c> "certificate" when the server's TLS certificate was not trusted (the dialog
/// offers to trust it). <c>Exception</c> comes only with BACKEND_ERROR: the unexpected exception's types and HRESULTs for
/// Copy details (<see cref="ErrorDetailsLimits.Summary"/>), never its message.
/// <c>Row</c> (from 1) and <c>Field</c> ("name" or "value") say what an SSIS Studio save was refused for. Never the connection string or the password.</summary>
internal sealed record ErrorDetails(int? Number, int? State, int? Class, string? Server, string? Reason = null, string? Exception = null,
    int? Row = null, string? Field = null);

internal static class ErrorDetailsLimits
{
    /// <summary>The longest exception summary the details carry; main refuses a longer one.</summary>
    internal const int MaxExceptionLength = 512;
    /// <summary>The reason a certificate failure carries, the only reason there is.</summary>
    internal const string Certificate = "certificate";
    /// <summary>The fields of a refused row (refusedFields in protocol.ts); a namespace counts as part of the name.</summary>
    internal const string NameField = "name", ValueField = "value";

    /// <summary>"System.InvalidOperationException (0x80131509) &gt; System.DllNotFoundException (0x80131524)": the types and
    /// HRESULTs from the outer exception inwards, at most four, cut at 512 characters. Messages are left out because they can
    /// hold paths, names or SQL text.</summary>
    internal static string Summary(Exception error)
    {
        var sb = new System.Text.StringBuilder();
        var count = 0;
        for (Exception? current = error; current is not null && count < 4; current = current.InnerException, count++)
        {
            var segment = $"{current.GetType().FullName} (0x{current.HResult:X8})";
            var addedLen = (sb.Length > 0 ? 3 : 0) + segment.Length;
            if (sb.Length > 0 && sb.Length + addedLen > MaxExceptionLength) break;
            if (sb.Length > 0) sb.Append(" > ");
            sb.Append(segment);
        }
        return sb.Length > MaxExceptionLength ? sb.ToString(0, MaxExceptionLength) : sb.ToString();
    }
}

internal sealed class RequestException(string code, string message, ErrorDetails? details = null) : Exception(message)
{
    public string Code { get; } = code;
    public ErrorDetails? Details { get; } = details;
}

/// <summary>A droppable op.progress EVENT on a results request (view, profile, distinct, pivot, diff): its phase, and a
/// percentage of the whole 0 – 99 that never goes back, absent while the phase has no total.</summary>
internal sealed record OperationProgressEvent(string Type, string Phase, int? Percent);

/// <summary>Global notification emitted once a cancelled, timed-out, or detached BigQuery job reaches DONE so the
/// workbench spend counter records its actual final billed bytes.</summary>
internal sealed record BigQueryJobSettledEvent(string Type, BigQuery.BigQueryJobSummary Job);

// ============================================================================
// SSIS Studio main-only backend RPC contracts (dedicated ssisStudio lane)
// ============================================================================

internal sealed record SsisStudioOpenSolutionArgs(string RootPath, string SolutionPath);
internal sealed record SsisStudioOpenProjectArgs(string RootPath, string ProjectPath, string ProjectKey, string? SolutionSessionId = null);
internal sealed record SsisStudioCreateProjectArgs(
    string RootPath,
    string ProjectName,
    string DeploymentModel,
    string TargetServerVersion,
    string ProtectionLevel,
    bool CleanGitMode,
    string? SolutionPath = null,
    string? SolutionName = null,
    string? SolutionSessionId = null,
    string? Password = null);
internal sealed record SsisStudioCloseSolutionArgs(string SolutionSessionId);
internal sealed record SsisStudioLoadProjectArgs(string SolutionSessionId, string RootPath, string ProjectPath, string ProjectKey);
internal sealed record SsisStudioUnloadProjectArgs(string SolutionSessionId, string ProjectKey);
internal sealed record SsisStudioUnlockProjectArgs(string SolutionSessionId, string RootPath, string ProjectPath, string ProjectKey, string Password);
internal sealed record SsisStudioOpenStandaloneArgs(string RootPath, string PackagePath);
internal sealed record SsisStudioCreatePackageArgs(
    string SolutionSessionId,
    string RootPath,
    string ProjectPath,
    string ProjectKey,
    string PackageName,
    bool? CleanGitMode = null);
internal sealed record SsisStudioAddExistingPackageArgs(
    string SolutionSessionId,
    string RootPath,
    string ProjectPath,
    string ProjectKey,
    string SourcePackagePath);
internal sealed record SsisStudioRenamePackageArgs(
    string SolutionSessionId,
    string RootPath,
    string ProjectPath,
    string ProjectKey,
    string PackagePath,
    string NewName);
internal sealed record SsisStudioDuplicatePackageArgs(
    string SolutionSessionId,
    string RootPath,
    string ProjectPath,
    string ProjectKey,
    string PackagePath,
    string? NewName = null);
internal sealed record SsisStudioDeletePackageArgs(
    string SolutionSessionId,
    string RootPath,
    string ProjectPath,
    string ProjectKey,
    string PackagePath);
internal sealed record SsisStudioSetEntryPointPackageArgs(
    string SolutionSessionId,
    string RootPath,
    string ProjectPath,
    string ProjectKey,
    string PackagePath);
internal sealed record SsisStudioSetSecretArgs(string SolutionSessionId, string ProjectKey, string SlotKind, string OwnerId, string SecretName, string Value);

internal sealed record SsisStudioPackageInfoDto(
    string Name,
    string RelativePath,
    bool EntryPoint,
    string? DtsId,
    string ProtectionLevel,
    int ExecutableCount,
    bool HasLayoutSidecar);

internal sealed record SsisStudioConnectionInfoDto(
    string Name,
    string RelativePath,
    string CreationName,
    bool HasSensitive);

internal sealed record SsisStudioScriptInfoDto(
    string Name,
    string RelativePath,
    string PackageName,
    string TaskName);

internal sealed record SsisStudioLayoutInfoDto(
    string Name,
    string RelativePath);

internal sealed record SsisStudioSolutionProjectEntryDto(
    string Name,
    string RelativePath,
    string ProjectGuid,
    bool IsExternal);

internal sealed record SsisStudioOpenSolutionResult(
    string SolutionSessionId,
    string Name,
    string Format,
    List<SsisStudioSolutionProjectEntryDto> Projects);

internal sealed record SsisStudioProjectResult(
    string SolutionSessionId,
    string ProjectKey,
    string Name,
    string DeploymentModel,
    string TargetServerVersion,
    string ProtectionLevel,
    bool RequiresPassword,
    bool Locked,
    bool HasProjectParams,
    int ProjectParamCount,
    int SensitiveParamCount,
    List<SsisStudioPackageInfoDto> Packages,
    List<SsisStudioConnectionInfoDto> ConnectionManagers,
    List<SsisStudioScriptInfoDto> ExternalScripts,
    List<SsisStudioLayoutInfoDto> VariaLayouts);

internal sealed record SsisStudioCreateProjectResult(
    string SolutionSessionId,
    string? SolutionPath,
    string ProjectPath,
    string ProjectGuid,
    SsisStudioProjectResult Project);

internal sealed record SsisStudioCloseSolutionResult(bool Closed);
internal sealed record SsisStudioUnloadProjectResult(bool Unloaded);
internal sealed record SsisStudioStandaloneResult(string SolutionSessionId, SsisStudioPackageInfoDto Package, bool RequiresPassword, bool Locked);
internal sealed record SsisStudioSetSecretResult(bool Stored);
internal sealed record SsisStudioPackageMutationResult(string Name, string RelativePath, string? DtsId);
internal sealed record SsisStudioDeletePackageResult(bool Deleted, string RelativePath);
internal sealed record SsisStudioSetEntryPointResult(bool Updated, string RelativePath);

// SSIS Studio script staging/extract/inject RPC contracts (PR 4A-1; pure XML/staging only, never spawns dotnet/MSBuild)
internal sealed record SsisStudioScriptsInspectArgs(
    string RootPath,
    string PackagePath,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    bool AllowUserKeyForLocalHost = false);
internal sealed record SsisStudioPackageScriptDto(
    string Kind,
    string TargetId,
    string DisplayName,
    string VstaProjectName,
    string Language,
    string SourcePath,
    bool Externalized,
    bool HasBinary,
    string? DataFlowRefId,
    List<string> ReadOnlyVariables,
    List<string> ReadWriteVariables,
    string Tier,
    List<string> SharedLibraries,
    bool IsLinked = false,
    Dictionary<string, string>? VariableBindings = null,
    Dictionary<string, string>? InputColumnBindings = null,
    Dictionary<string, string>? OutputColumnBindings = null,
    string? BindingHash = null,
    string? RuntimeDeployment = null,
    string? ProxyDeliveryMode = null,
    string? TargetServerVersion = null);
internal sealed record SsisStudioScriptsInspectResult(
    string PackageName, List<SsisStudioPackageScriptDto> Scripts, string? FileSha256 = null, string[]? ProjectCalls = null);

internal sealed record SsisStudioScriptsExtractArgs(
    string RootPath,
    string PackagePath,
    string TargetId,
    string? TargetServerVersion = null,
    string? SourcePath = null,
    bool? StripSourceBinaries = null,
    bool? WriteUpdatedPackage = null,
    bool? CleanGitMode = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    string? ConfirmedPasswordRemoval = null);
internal sealed record SsisStudioScriptsExtractResult(
    string SourcePath,
    string VstaProjectName,
    List<string> WrittenFiles,
    bool StrippedSourceBinary);

internal sealed record SsisStudioScriptsStageTierAArgs(
    string RootPath,
    string StagingRoot,
    string SourcePath,
    string? TargetServerVersion = null,
    string? PackagePath = null,
    string? TargetId = null,
    string? ConfiguredRefDir = null,
    string? LocalRefCacheRoot = null,
    List<string>? NuGetPackageSources = null,
    string? PreCachedILRepackExePath = null,
    string? VstaProjectNameOverride = null,
    string? TargetServerVersionOverride = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    bool AllowUserKeyForLocalHost = false,
    bool AllowInstalledFallback = false);
internal sealed record SsisStudioSharedLibraryStagedDto(
    string SourceRelativePath,
    string AssemblyName,
    string TargetFramework,
    int SourceFileCount);
internal sealed record SsisStudioScriptsStageTierAResult(
    string StagingDir,
    string ProjectFilePath,
    string NuGetConfigPath,
    string OutputDir,
    string VstaProjectName,
    string TargetBand,
    string ReferenceSourceKind,
    List<string> MissingReferences,
    List<SsisStudioSharedLibraryStagedDto> SharedLibraries,
    bool UsesILRepack,
    List<string> Warnings);

internal sealed record SsisStudioScriptsFinalizeTierAArgs(
    string RootPath,
    string StagingRoot,
    string OutputDir,
    string SourcePath,
    string VstaProjectName,
    string? PackagePath = null,
    string? OutputPackagePath = null,
    string? TargetId = null,
    bool? CleanGitMode = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    string? ConfirmedPasswordRemoval = null);
internal sealed record SsisStudioScriptBuildWarningDto(
    string Code,
    string Kind,
    string AssemblyName,
    string RelativePath,
    string Message);
internal sealed record SsisStudioScriptsFinalizeTierAResult(
    string AssemblyName,
    int AssemblyByteLength,
    List<string> EmbeddedDependencies,
    List<SsisStudioScriptBuildWarningDto> Warnings,
    bool Injected,
    string? WrittenPackagePath);

internal sealed record SsisStudioScriptsDiscoverRefsArgs(
    string? TargetServerVersion = null,
    string? ConfiguredRefDir = null,
    string? LocalRefCacheRoot = null,
    bool? ExtractToCache = null,
    bool AllowInstalledFallback = false);
internal sealed record SsisStudioRefAssemblyDto(
    string AssemblyName,
    string FilePath,
    string Version,
    string PublicKeyToken,
    string SourceKind,
    bool MetadataOnly);
internal sealed record SsisStudioScriptsDiscoverRefsResult(
    string TargetBand,
    string SourceKind,
    bool Complete,
    List<SsisStudioRefAssemblyDto> Resolved,
    List<string> Missing);

// PR 4B: Tier B (.NET 11 Script Proxy) staging & finalization
internal sealed record SsisStudioScriptsStageTierBArgs(
    string RootPath,
    string StagingRoot,
    string SourcePath,
    string BundledSdkDir,
    string? TargetServerVersion = null,
    string? PackagePath = null,
    string? TargetId = null,
    string? ConfiguredRefDir = null,
    string? LocalRefCacheRoot = null,
    List<string>? NuGetPackageSources = null,
    string? TargetFramework = null,
    string? ProxyDeliveryMode = null,
    int? BatchSize = null,
    string? RuntimeDeployment = null,
    string? VstaProjectNameOverride = null,
    string? TargetServerVersionOverride = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    bool AllowUserKeyForLocalHost = false,
    bool AllowInstalledFallback = false,
    bool BundleWorker = false);
internal sealed record SsisStudioScriptsStageTierBResult(
    string StagingDir,
    string WorkerProjectFilePath,
    string ShimProjectFilePath,
    string NuGetConfigPath,
    string WorkerOutputDir,
    string ShimOutputDir,
    string VstaProjectName,
    string WorkerTargetFramework,
    string DeliveryMode,
    int BatchSize,
    string TargetBand,
    string ReferenceSourceKind,
    List<string> MissingReferences,
    List<SsisStudioSharedLibraryStagedDto> SharedLibraries,
    List<string> Warnings,
    string RuntimeDeployment = "frameworkDependent");
internal sealed record SsisStudioScriptsFinalizeTierBArgs(
    string StagingRoot,
    string WorkerOutputDir,
    string VstaProjectName,
    string? ShimOutputDir = null,
    string? RuntimeDeployment = null);
internal sealed record SsisStudioScriptsFinalizeTierBResult(
    string WorkerAssemblyName,
    int WorkerAssemblyByteLength,
    string WorkerSha256Hex,
    int CompanionFileCount,
    bool ShimCompiled,
    int ShimAssemblyByteLength,
    List<SsisStudioScriptBuildWarningDto> Warnings,
    string RuntimeDeployment = "frameworkDependent");

// PR 6A: Linked Shared Scripts, Declared Binding Contracts, Reference Index & Detach
internal sealed record SsisStudioScriptContractSlotDto(
    string Name,
    string ClrType,
    bool Required,
    string? Description = null,
    string? DefaultValue = null);

internal sealed record SsisStudioScriptContractColumnSlotDto(
    string Name,
    string ClrType,
    bool Required,
    bool ReadWrite,
    string? Description = null);

internal sealed record SsisStudioScriptContractDto(
    List<SsisStudioScriptContractSlotDto> Inputs,
    List<SsisStudioScriptContractSlotDto> Outputs,
    List<SsisStudioScriptContractColumnSlotDto> InputColumns,
    List<SsisStudioScriptContractColumnSlotDto> OutputColumns);

internal sealed record SsisStudioScriptContractDiagnosticDto(
    string Code,
    string Severity,
    string SlotName,
    string Message,
    string? SourceFile = null,
    int Line = 0);

internal sealed record SsisStudioSharedScriptProjectArg(
    string ProjectId,
    string ProjectName,
    string ProjectDirectoryPath);

internal sealed record SsisStudioScriptsIndexSharedArgs(
    string RootPath,
    List<SsisStudioSharedScriptProjectArg>? Projects = null);

internal sealed record SsisStudioSharedScriptUsageDto(
    string ProjectId,
    string ProjectName,
    string PackageName,
    string PackageRelativePath,
    string TargetId,
    string TargetName,
    string VstaProjectName,
    string Kind,
    bool IsLinked,
    Dictionary<string, string> VariableBindings,
    Dictionary<string, string> InputColumnBindings,
    Dictionary<string, string> OutputColumnBindings);

internal sealed record SsisStudioSharedScriptEntryDto(
    string Name,
    string SourcePath,
    string Kind,
    string Tier,
    bool ManifestIsShared,
    int PackageCount,
    int ProjectCount,
    string UsageSummary,
    SsisStudioScriptContractDto Contract,
    List<SsisStudioSharedScriptUsageDto> Usages);

internal sealed record SsisStudioScriptsIndexSharedResult(
    List<SsisStudioSharedScriptEntryDto> SharedScripts,
    int TotalUsages,
    bool Truncated);

internal sealed record SsisStudioScriptsScanContractArgs(
    string RootPath,
    string SourcePath,
    string? PackagePath = null,
    string? TargetId = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null);

internal sealed record SsisStudioScriptsScanContractResult(
    bool IsShared,
    string Kind,
    string Tier,
    string? DeclaringNamespace,
    string? DeclaringClassName,
    SsisStudioScriptContractDto Contract,
    Dictionary<string, string> VariableBindings,
    Dictionary<string, string> InputColumnBindings,
    Dictionary<string, string> OutputColumnBindings,
    List<string> AvailableVariables,
    List<string> AvailableInputColumns,
    List<string> AvailableOutputColumns,
    List<SsisStudioScriptContractDiagnosticDto> Diagnostics,
    string BindingHash);

internal sealed record SsisStudioScriptsUpdateBindingsArgs(
    string RootPath,
    string PackagePath,
    string TargetId,
    Dictionary<string, string>? VariableBindings = null,
    Dictionary<string, string>? InputColumnBindings = null,
    Dictionary<string, string>? OutputColumnBindings = null,
    bool? IsLinked = null,
    string? SourcePath = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null);

internal sealed record SsisStudioScriptsUpdateBindingsResult(
    string TargetId,
    string SourcePath,
    bool IsLinked,
    Dictionary<string, string> VariableBindings,
    Dictionary<string, string> InputColumnBindings,
    Dictionary<string, string> OutputColumnBindings,
    string BindingHash,
    List<SsisStudioScriptContractDiagnosticDto> Diagnostics);

internal sealed record SsisStudioScriptsDetachArgs(
    string RootPath,
    string PackagePath,
    string TargetId,
    string? TargetServerVersion = null,
    bool? WriteUpdatedPackage = null,
    bool? CleanGitMode = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    string? ConfirmedPasswordRemoval = null);

internal sealed record SsisStudioScriptsDetachResult(
    string NewSourcePath,
    string PreviousSourcePath,
    string NewVstaProjectName,
    List<string> CopiedFiles);

internal sealed record SsisStudioScriptPackageRefDto(
    string Id,
    string Version);

internal sealed record SsisStudioScriptSharedLibraryRefDto(
    string Path,
    string? TargetFramework = null);

internal sealed record SsisStudioScriptsInspectTargetArgs(
    string RootPath,
    string PackagePath,
    string TargetId,
    string? SolutionSessionId = null,
    string? ProjectKey = null);

internal sealed record SsisStudioScriptsInspectTargetResult(
    string Kind,
    string TargetId,
    string DisplayName,
    string VstaProjectName,
    string Language,
    string EntryPoint,
    string SourcePath,
    bool Externalized,
    bool HasBinary,
    bool IsLinked,
    string Tier,
    string? TargetFramework,
    string? ProxyDeliveryMode,
    string? RuntimeDeployment,
    int? BatchSize,
    List<string> ReadOnlyVariables,
    List<string> ReadWriteVariables,
    List<SsisStudioScriptPackageRefDto> Packages,
    List<SsisStudioScriptSharedLibraryRefDto> SharedLibraries,
    bool Initialized,
    string? DataFlowRefId = null,
    string? Role = null);

internal sealed record SsisStudioScriptsEnsureExternalizedArgs(
    string RootPath,
    string PackagePath,
    string TargetId,
    string? TargetServerVersion = null,
    string? Tier = null,
    string? Role = null,
    List<SsisStudioScriptPackageRefDto>? InitialPackages = null,
    List<SsisStudioScriptSharedLibraryRefDto>? InitialSharedLibraries = null,
    bool? StripSourceBinaries = null,
    bool? CleanGitMode = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    string? ConfirmedPasswordRemoval = null);

internal sealed record SsisStudioScriptsEnsureExternalizedResult(
    string SourcePath,
    string VstaProjectName,
    bool Created,
    bool Extracted,
    List<string> WrittenFiles,
    bool StrippedSourceBinary,
    string Tier,
    string Kind,
    bool IsLinked);

internal sealed record SsisStudioScriptsUpdateConfigArgs(
    string RootPath,
    string PackagePath,
    string TargetId,
    string? Language = null,
    string? EntryPoint = null,
    List<string>? ReadOnlyVariables = null,
    List<string>? ReadWriteVariables = null,
    bool? CleanGitMode = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    string? ConfirmedPasswordRemoval = null);

internal sealed record SsisStudioScriptsUpdateConfigResult(
    string TargetId,
    string VstaProjectName,
    string Language,
    string EntryPoint,
    List<string> ReadOnlyVariables,
    List<string> ReadWriteVariables,
    bool SyncedManifest,
    bool SyncedWrappers);

internal sealed record SsisStudioScriptsSyncWrappersArgs(
    string RootPath,
    string PackagePath,
    string TargetId,
    string? SolutionSessionId = null,
    string? ProjectKey = null);

internal sealed record SsisStudioScriptsSyncWrappersResult(
    string SourcePath,
    List<string> WrittenFiles);

internal sealed record SsisStudioScriptsLinkSharedArgs(
    string RootPath,
    string PackagePath,
    string TargetId,
    string SharedSourcePath,
    bool? CleanGitMode = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    string? ConfirmedPasswordRemoval = null);

internal sealed record SsisStudioScriptsLinkSharedResult(
    string TargetId,
    string VstaProjectName,
    string SourcePath,
    string Tier,
    bool IsLinked);

internal sealed record SsisStudioScriptsPromoteToSharedArgs(
    string RootPath,
    string PackagePath,
    string TargetId,
    string SharedName,
    bool? RemoveLocalFolder = null,
    bool? CleanGitMode = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    string? ConfirmedPasswordRemoval = null);

internal sealed record SsisStudioScriptsPromoteToSharedResult(
    string TargetId,
    string VstaProjectName,
    string NewSourcePath,
    string PreviousSourcePath,
    List<string> CopiedFiles,
    bool RemovedLocalFolder,
    string Tier);

// PR 2B: Project Parameters, Scoped Package Variables & Expression Evaluation
internal sealed record SsisStudioGetProjectParamsArgs(string SolutionSessionId, string RootPath, string ProjectPath, string ProjectKey);
internal sealed record SsisStudioProjectParamWriteDto(
    string? Id,
    string Name,
    string? PreviousName,
    int DataType,
    bool Sensitive,
    bool Required,
    string? Value,
    bool ClearSecret,
    string? Description);
internal sealed record SsisStudioSaveProjectParamsArgs(
    string SolutionSessionId,
    string RootPath,
    string ProjectPath,
    string ProjectKey,
    string? ProtectionLevel,
    List<SsisStudioProjectParamWriteDto> Parameters);
internal sealed record SsisStudioProjectParamDto(
    string Id,
    string Name,
    int DataType,
    string DataTypeName,
    bool Sensitive,
    bool Required,
    bool HasValue,
    string? Value,
    string Description);
internal sealed record SsisStudioProjectParamsResult(
    string ProjectKey,
    string ProtectionLevel,
    bool RequiresPassword,
    bool Locked,
    List<SsisStudioProjectParamDto> Parameters,
    bool Unreadable = false);

internal sealed record SsisStudioGetPackageVariablesArgs(
    string SolutionSessionId,
    string RootPath,
    string PackagePath,
    string? ProjectPath = null,
    string? ProjectKey = null);
internal sealed record SsisStudioVariableNameDto(string ScopeId, string Namespace, string Name);
internal sealed record SsisStudioVariableWriteDto(
    string? DtsId,
    string ScopeId,
    string Namespace,
    string Name,
    int DataType,
    string? Value,
    bool Sensitive,
    bool ClearSecret,
    bool ReadOnly,
    bool RaiseChangedEvent,
    bool EvaluateAsExpression,
    string? Expression,
    SsisStudioVariableNameDto? Previous = null);
internal sealed record SsisStudioSavePackageVariablesArgs(
    string SolutionSessionId,
    string RootPath,
    string PackagePath,
    string? ProjectPath,
    string? ProjectKey,
    List<SsisStudioVariableWriteDto> Variables,
    string? BaseSha256 = null,
    string? ConfirmedPasswordRemoval = null);
internal sealed record SsisStudioScopeDto(string Id, string Name, string Kind, string Path, string? ParentScopeId = null, string? DtsId = null);
internal sealed record SsisStudioVariableDto(
    string Id,
    string DtsId,
    string ScopeId,
    string ScopeName,
    string ScopeKind,
    string Namespace,
    string Name,
    int DataType,
    string DataTypeName,
    string SsisType,
    string? Value,
    bool HasValue,
    bool Sensitive,
    bool ReadOnly,
    bool RaiseChangedEvent,
    bool EvaluateAsExpression,
    string Expression,
    string? EvaluatedPreview,
    string? EvaluationError);
internal sealed record SsisStudioSystemVariableDto(
    string Name,
    string DataTypeName,
    string SsisType,
    string PreviewValue,
    string Description);
internal sealed record SsisStudioParamRefDto(
    string Name,
    string DataTypeName,
    string SsisType,
    bool Sensitive,
    string? PreviewValue);
internal sealed record SsisStudioPackageVariablesResult(
    string PackageName,
    string ProtectionLevel,
    List<SsisStudioScopeDto> Scopes,
    List<SsisStudioVariableDto> Variables,
    List<SsisStudioSystemVariableDto> SystemVariables,
    List<SsisStudioParamRefDto> ProjectParameters,
    List<SsisStudioParamRefDto> PackageParameters,
    string? FileSha256 = null);

internal sealed record SsisStudioExpressionOverrideDto(string? Value, string? DataType = null, bool IsNull = false, string? Expression = null, bool Sensitive = false);
internal sealed record SsisStudioEvaluateExpressionArgs(
    string SolutionSessionId,
    string Expression,
    string? RootPath = null,
    string? PackagePath = null,
    string? ProjectPath = null,
    string? ProjectKey = null,
    string? ScopeId = null,
    Dictionary<string, SsisStudioExpressionOverrideDto>? Overrides = null,
    bool AllowAssignment = false,
    List<string>? ParentScopeIds = null,
    List<string>? RemovedVariables = null);
internal sealed record SsisStudioExprTokenDto(string Kind, int Start, int Length);
internal sealed record SsisStudioExprDiagnosticDto(string Code, string Severity, string Message, int Start, int Length);
internal sealed record SsisStudioExprRefDto(
    string Token,
    string Namespace,
    string Name,
    bool IsColumn,
    string DataType,
    bool Sensitive,
    string? ResolvedValue,
    bool IsOverride);
internal sealed record SsisStudioEvaluateExpressionResult(
    bool Valid,
    string ResultType,
    string? ResultValue,
    bool IsNull,
    List<SsisStudioExprTokenDto> Tokens,
    List<SsisStudioExprDiagnosticDto> Diagnostics,
    List<SsisStudioExprRefDto> ReferencedVariables);

// PR 2C: SSIS Studio Connection Managers Studio & Test Connection contracts (main-only ssisStudio lane)
internal sealed record SsisStudioPropertyExpressionDto(string Name, string Expression);
internal sealed record SsisStudioListConnectionsArgs(string SolutionSessionId, string RootPath, string ProjectPath, string ProjectKey, bool? IsStandalone = null);
internal sealed record SsisStudioSaveConnectionArgs(
    string SolutionSessionId,
    string RootPath,
    string ProjectPath,
    string ProjectKey,
    string Scope,
    string Name,
    string CreationName,
    bool DelayValidation,
    bool RetainSameConnection,
    string ConnectionString,
    List<SsisStudioPropertyExpressionDto> PropertyExpressions,
    bool? IsStandalone = null,
    string? PackageRelativePath = null,
    string? OriginalDtsId = null,
    string? OriginalRelativePath = null,
    string? Description = null,
    bool? ClearPassword = null,
    string? SecretSlotOwnerId = null,
    string? BaseSha256 = null,
    string? ConfirmedPasswordRemoval = null,
    string? HttpServerUserName = null);
internal sealed record SsisStudioDeleteConnectionArgs(
    string SolutionSessionId,
    string RootPath,
    string ProjectPath,
    string ProjectKey,
    string Scope,
    bool? IsStandalone = null,
    string? PackageRelativePath = null,
    string? DtsId = null,
    string? RelativePath = null,
    string? ConfirmedPasswordRemoval = null);
internal sealed record SsisStudioMoveConnectionScopeArgs(
    string SolutionSessionId,
    string RootPath,
    string ProjectPath,
    string ProjectKey,
    string SourceScope,
    string TargetScope,
    string? SourcePackageRelativePath = null,
    string? TargetPackageRelativePath = null,
    string? DtsId = null,
    string? RelativePath = null,
    string? ConfirmedPasswordRemoval = null);
internal sealed record SsisStudioTestConnectionDraftDto(
    string CreationName,
    string ConnectionString,
    string? SecretSlotOwnerId = null,
    bool? ClearPassword = null);
internal sealed record SsisStudioTestConnectionArgs(
    string SolutionSessionId,
    string RootPath,
    string ProjectPath,
    string ProjectKey,
    bool Trusted,
    string Scope,
    bool? IsStandalone = null,
    string? PackageRelativePath = null,
    string? DtsId = null,
    string? RelativePath = null,
    SsisStudioTestConnectionDraftDto? Draft = null,
    string? ConnectionId = null,
    int? TimeoutSeconds = null);
internal sealed record SsisStudioConnectionDetailDto(
    string Scope,
    string? PackageRelativePath,
    string DtsId,
    string Name,
    string CreationName,
    string? Description,
    bool DelayValidation,
    bool RetainSameConnection,
    string SanitizedConnectionString,
    bool HasPassword,
    string SecretSlotOwnerId,
    List<SsisStudioPropertyExpressionDto> PropertyExpressions,
    string? RelativePath = null,
    string? FileSha256 = null,
    string? HttpServerUserName = null);
internal sealed record SsisStudioListConnectionsResult(List<SsisStudioConnectionDetailDto> Connections);
internal sealed record SsisStudioSaveConnectionResult(SsisStudioConnectionDetailDto Connection);
internal sealed record SsisStudioDeleteConnectionResult(bool Deleted);
internal sealed record SsisStudioTestConnectionResult(
    bool Ok,
    string Status,
    string Engine,
    long ElapsedMs,
    string Message,
    string? Details = null,
    string? Code = null,
    string? HostCreationName = null,
    string? HostSanitizedConnectionString = null,
    string? HostSecretSlotOwnerId = null,
    bool? HostRequiresSessionPassword = null);

// SSIS Studio PR 3A package graph & sidecar layout contracts
internal sealed record SsisStudioPrecedenceConstraintDto(
    string Id,
    string RefId,
    string DtsId,
    string ObjectName,
    string FromRefId,
    string ToRefId,
    string Value,
    string EvalOp,
    string? Expression,
    bool LogicalAnd,
    bool Disabled);
internal sealed record SsisStudioEventHandlerDto(
    string Id,
    string RefId,
    string DtsId,
    string EventName,
    string? EventId,
    bool Disabled,
    List<SsisStudioExecutableDto> Executables,
    List<SsisStudioPrecedenceConstraintDto> PrecedenceConstraints,
    bool? DelayValidation = null,
    List<SsisStudioPropertyExpressionDto>? PropertyExpressions = null,
    Dictionary<string, string>? Attributes = null);
internal sealed record SsisStudioPackagePropertiesDto(
    string ObjectName,
    string? Description,
    int? LocaleId,
    int? VersionBuild,
    string? VersionGuid,
    string? CreatorName,
    string? CreatorComputerName,
    string? CreationDate,
    string DtsId,
    string ProtectionLevel,
    bool DelayValidation,
    bool DisableEventHandlers,
    int? MaxConcurrentExecutables,
    List<SsisStudioPropertyExpressionDto> PropertyExpressions,
    Dictionary<string, string>? Attributes = null);
internal sealed record SsisStudioExecutableDto(
    string Id,
    string RefId,
    string DtsId,
    string ObjectName,
    string CreationName,
    string? ExecutableType,
    string Kind,
    bool IsContainer,
    string? Description,
    bool Disabled,
    bool DelayValidation,
    bool HasDataFlow,
    int DataFlowComponentCount,
    List<SsisStudioPropertyExpressionDto> PropertyExpressions,
    List<SsisStudioExecutableDto> Executables,
    List<SsisStudioPrecedenceConstraintDto> PrecedenceConstraints,
    List<SsisStudioEventHandlerDto> EventHandlers,
    string? ObjectDataXml = null,
    bool? HasProtectedObjectData = null,
    Dictionary<string, string>? Attributes = null,
    string? ForEachXml = null,
    string? UiTypeName = null);
internal sealed record SsisStudioNodeGeometryDto(double X, double Y, double Width, double Height, bool? Collapsed = null);
internal sealed record SsisStudioCanvasAnnotationDto(string Id, string Text, double X, double Y, double Width, double Height, string? ParentId = null);
internal sealed record SsisStudioViewportDto(double X, double Y, double Zoom);
internal sealed record SsisStudioCanvasLayoutDto(
    Dictionary<string, SsisStudioNodeGeometryDto> Nodes,
    List<SsisStudioCanvasAnnotationDto> Annotations,
    SsisStudioViewportDto? Viewport = null);
internal sealed record SsisStudioLayoutSidecarDto(
    int SchemaVersion,
    string PackageName,
    bool SeededFromDesignTime,
    SsisStudioCanvasLayoutDto ControlFlow,
    Dictionary<string, SsisStudioCanvasLayoutDto> DataFlows,
    Dictionary<string, SsisStudioCanvasLayoutDto> EventHandlers);
internal sealed record SsisStudioLoadPackageGraphArgs(
    string RootPath,
    string PackagePath,
    string? SolutionSessionId = null,
    string? ProjectKey = null);
internal sealed record SsisStudioLoadPackageGraphResult(
    string PackageName,
    string DtsId,
    string RefId,
    string ProtectionLevel,
    SsisStudioPackagePropertiesDto PackageProperties,
    List<SsisStudioExecutableDto> Executables,
    List<SsisStudioPrecedenceConstraintDto> PrecedenceConstraints,
    List<SsisStudioEventHandlerDto> EventHandlers,
    SsisStudioLayoutSidecarDto Layout,
    string? FileSha256 = null);
internal sealed record SsisStudioSavePackageGraphArgs(
    string RootPath,
    string PackagePath,
    List<SsisStudioExecutableDto> Executables,
    List<SsisStudioPrecedenceConstraintDto> PrecedenceConstraints,
    List<SsisStudioEventHandlerDto> EventHandlers,
    SsisStudioLayoutSidecarDto? Layout = null,
    bool? CleanGitMode = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    SsisStudioPackagePropertiesDto? PackageProperties = null,
    string? BaseSha256 = null,
    string? ConfirmedPasswordRemoval = null);
internal sealed record SsisStudioSavePackageGraphResult(
    bool Saved,
    bool LayoutSaved,
    int ExecutableCount,
    string? ProtectionLevel = null,
    string? FileSha256 = null);
/// <summary>The versions of one open package its editors hold, to compare with the file on disk.</summary>
internal sealed record SsisStudioPackageFileDto(string RootPath, string PackagePath, List<string> Known);
internal sealed record SsisStudioCheckPackageFilesArgs(List<SsisStudioPackageFileDto> Files);
/// <summary><c>State</c> is <c>unchanged</c>, <c>changed</c> (outside Varia), <c>missing</c> or <c>unreadable</c>.</summary>
internal sealed record SsisStudioPackageFileStateDto(string State, string? FileSha256 = null);
internal sealed record SsisStudioCheckPackageFilesResult(List<SsisStudioPackageFileStateDto> Files);
internal sealed record SsisStudioSavePackageLayoutArgs(string RootPath, string PackagePath, SsisStudioLayoutSidecarDto Layout);
internal sealed record SsisStudioSavePackageLayoutResult(bool Saved);

// SSIS Studio Unified Properties RPC contracts (Project & Closed-Package properties)
internal sealed record SsisStudioProjectConfigurationDto(
    string Name,
    string TargetServerVersion,
    string ProtectionLevel);
internal sealed record SsisStudioProjectPropertiesDto(
    string ProjectKey,
    string Name,
    string ProjectGuid,
    string ProductVersion,
    string SchemaVersion,
    string Description,
    string DeploymentModel,
    string TargetServerVersion,
    string ActiveConfiguration,
    List<SsisStudioProjectConfigurationDto> Configurations,
    string ProtectionLevel,
    bool RequiresPassword,
    bool Locked,
    int PackageCount,
    int ConnectionCount,
    Dictionary<string, string> Properties,
    Dictionary<string, string> ManifestProperties);
internal sealed record SsisStudioGetProjectPropertiesArgs(
    string SolutionSessionId,
    string RootPath,
    string ProjectPath,
    string ProjectKey);
internal sealed record SsisStudioSaveProjectPropertiesArgs(
    string SolutionSessionId,
    string RootPath,
    string ProjectPath,
    string ProjectKey,
    string? Description = null,
    string? DeploymentModel = null,
    string? TargetServerVersion = null,
    string? ActiveConfiguration = null,
    string? ProtectionLevel = null,
    bool? CascadeProtectionLevel = null,
    string? Password = null,
    Dictionary<string, string>? Properties = null,
    bool? IncludeSessionPasswords = null,
    string? ConfirmedPasswordRemoval = null);
internal sealed record SsisStudioSaveProjectPropertiesResult(
    SsisStudioProjectPropertiesDto Properties,
    int CascadedPackages,
    int CascadedConnections,
    bool CascadedProjectParams,
    bool PasswordChanged = false,
    bool ProtectionChanged = false);
internal sealed record SsisStudioGetPackagePropertiesArgs(
    string RootPath,
    string PackagePath,
    string? SolutionSessionId = null,
    string? ProjectKey = null);
internal sealed record SsisStudioGetPackagePropertiesResult(
    string PackageName,
    string DtsId,
    string RefId,
    SsisStudioPackagePropertiesDto Properties,
    string? FileSha256 = null);
internal sealed record SsisStudioSavePackagePropertiesArgs(
    string RootPath,
    string PackagePath,
    SsisStudioPackagePropertiesDto PackageProperties,
    bool? CleanGitMode = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    string? BaseSha256 = null,
    string? ConfirmedPasswordRemoval = null);
internal sealed record SsisStudioSavePackagePropertiesResult(
    bool Saved,
    string PackageName,
    string DtsId,
    string RefId,
    SsisStudioPackagePropertiesDto Properties,
    string? FileSha256 = null);
internal sealed record SsisStudioReadPackageXmlArgs(
    string RootPath,
    string PackagePath,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    bool AllowUserKeyForLocalHost = false,
    bool AllowUserKeyForRemoteApp = false,
    List<SsisStudioCompiledScriptRefDto>? CompiledScripts = null,
    bool ForLocalDotNet = false,
    bool UseConnectionPasswords = false);
internal sealed record SsisStudioReadPackageXmlResult(
    string PackageName,
    string ProtectionLevel,
    bool CleanGitMode,
    string PackageXml,
    string? FileSha256 = null,
    bool RequiresIsolatedWindowsHost = false);
internal sealed record SsisStudioApplyPackageXmlArgs(
    string RootPath,
    string PackagePath,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    string? PackageXml = null,
    string? PackageXmlGzipBase64 = null,
    bool? CleanGitMode = null,
    bool AllowUserKeyForLocalHost = false,
    bool AllowUserKeyForRemoteApp = false,
    string? BaseSha256 = null,
    string? ConfirmedPasswordRemoval = null);
internal sealed record SsisStudioApplyPackageXmlResult(
    bool Saved,
    int ExecutableCount,
    string ProtectionLevel,
    string? FileSha256 = null);

// SSIS Studio Data Flow, Column Lineage & Metadata Refresh contracts (PR 3B)
internal sealed record SsisStudioDataFlowEndpointDto(
    string Id,
    string RefId,
    string Name,
    bool IsErrorOut,
    string? SynchronousInputId,
    int ColumnCount);
internal sealed record SsisStudioDataFlowColumnDto(
    string LineageId,
    string Name,
    string? CachedName,
    string? DataType,
    int? Length,
    int? Precision,
    int? Scale,
    int? CodePage,
    string FormattedType,
    string ComponentId,
    string ComponentName,
    string OriginComponentId,
    string OriginComponentName,
    string? Expression,
    string? UsageType,
    bool IsErrorColumn,
    bool IsRenamed,
    string? OriginalName,
    bool HasBrokenLineage);
internal sealed record SsisStudioDataFlowPropertyDto(
    string Name,
    string? Value = null,
    string? DataType = null,
    string? Description = null,
    bool? IsSensitive = null,
    bool? IsReadOnly = null);
internal sealed record SsisStudioDataFlowConnectionRefDto(
    string Name,
    string? Id = null,
    string? RefId = null,
    string? ConnectionManagerId = null,
    string? ConnectionManagerRefId = null,
    string? Description = null);
internal sealed record SsisStudioDataFlowColumnDetailDto(
    string Name,
    string? Id = null,
    string? RefId = null,
    string? LineageId = null,
    string? CachedName = null,
    string? DataType = null,
    int? Length = null,
    int? Precision = null,
    int? Scale = null,
    int? CodePage = null,
    string? ExternalMetadataColumnId = null,
    string? UsageType = null,
    string? ErrorRowDisposition = null,
    string? TruncationRowDisposition = null,
    List<SsisStudioDataFlowPropertyDto>? Properties = null);
internal sealed record SsisStudioDataFlowInputDetailDto(
    string Id,
    string Name,
    string? RefId = null,
    bool? HasSideEffects = null,
    string? ErrorRowDisposition = null,
    string? ErrorOrTruncationOperation = null,
    List<SsisStudioDataFlowColumnDetailDto>? InputColumns = null,
    List<SsisStudioDataFlowColumnDetailDto>? ExternalMetadataColumns = null);
internal sealed record SsisStudioDataFlowOutputDetailDto(
    string Id,
    string Name,
    bool IsErrorOut,
    string? RefId = null,
    string? SynchronousInputId = null,
    int? ExclusionGroup = null,
    List<SsisStudioDataFlowPropertyDto>? Properties = null,
    List<SsisStudioDataFlowColumnDetailDto>? OutputColumns = null,
    List<SsisStudioDataFlowColumnDetailDto>? ExternalMetadataColumns = null,
    string? ErrorRowDisposition = null);
internal sealed record SsisStudioDataFlowComponentDto(
    string Id,
    string RefId,
    string Name,
    string ComponentClassId,
    string Kind,
    string Role,
    string DisplayLabel,
    string? Description,
    string? ConnectionManagerRef,
    string? SqlCommand,
    string? OpenRowset,
    List<SsisStudioDataFlowEndpointDto> Inputs,
    List<SsisStudioDataFlowEndpointDto> Outputs,
    List<SsisStudioDataFlowColumnDto> Columns,
    List<SsisStudioDataFlowPropertyDto>? Properties = null,
    List<SsisStudioDataFlowConnectionRefDto>? Connections = null,
    List<SsisStudioDataFlowInputDetailDto>? InputDetails = null,
    List<SsisStudioDataFlowOutputDetailDto>? OutputDetails = null);
internal sealed record SsisStudioDataFlowPathDto(
    string Id,
    string RefId,
    string Name,
    string StartId,
    string EndId,
    string SourceComponentId,
    string SourceOutputId,
    string SourceOutputName,
    string TargetComponentId,
    string TargetInputId,
    string TargetInputName,
    bool IsErrorOutput,
    string? ConditionExpression,
    List<string> CarriedLineageIds);
internal sealed record SsisStudioDataFlowDiagnosticDto(
    string Code,
    string Severity,
    string Message,
    string? ComponentId,
    string? PathId,
    string? LineageId,
    string? ColumnName);
internal sealed record SsisStudioLineageHopDto(
    string ComponentId,
    string ComponentName,
    string ComponentRole,
    string ComponentKind,
    string HopKind,
    string Direction,
    string LineageId,
    string ColumnName,
    string? PreviousColumnName,
    string DataType,
    string? PreviousDataType,
    string? Expression,
    bool IsErrorBranch,
    string? ExternalColumnName,
    string? Note);
internal sealed record SsisStudioColumnTraceDto(
    string LineageId,
    string ColumnName,
    string FormattedType,
    string OriginComponentId,
    string OriginComponentName,
    List<string> UpstreamComponentIds,
    List<string> DownstreamComponentIds,
    List<string> HighlightedComponentIds,
    List<string> HighlightedPathIds,
    List<string> ErrorBranchPathIds,
    List<string> HighlightedLineageIds,
    List<SsisStudioLineageHopDto> Hops,
    List<SsisStudioDataFlowDiagnosticDto> Diagnostics);
internal sealed record SsisStudioLoadDataFlowArgs(
    string RootPath,
    string PackagePath,
    string TaskId,
    string? SolutionSessionId = null,
    string? ProjectKey = null);
internal sealed record SsisStudioLoadDataFlowResult(
    string PackageName,
    string TaskId,
    string TaskRefId,
    string TaskName,
    string ProtectionLevel,
    List<SsisStudioDataFlowComponentDto> Components,
    List<SsisStudioDataFlowPathDto> Paths,
    Dictionary<string, SsisStudioColumnTraceDto> TracesByLineageId,
    List<SsisStudioDataFlowDiagnosticDto> Diagnostics,
    bool HasCycles,
    List<string> CycleComponentIds,
    SsisStudioCanvasLayoutDto TaskLayout,
    SsisStudioLayoutSidecarDto Layout,
    string? FileSha256 = null);
internal sealed record SsisStudioDataFlowColumnEditDto(
    string Name,
    string? LineageId = null,
    string? DataType = null,
    int? Length = null,
    int? Precision = null,
    int? Scale = null,
    int? CodePage = null);
internal sealed record SsisStudioDataFlowComponentEditDto(
    string Id,
    string Name,
    string ComponentClassId,
    string? RefId = null,
    string? Description = null,
    List<SsisStudioDataFlowColumnEditDto>? OutputColumns = null,
    List<SsisStudioDataFlowPropertyDto>? Properties = null,
    List<SsisStudioDataFlowConnectionRefDto>? Connections = null,
    List<SsisStudioDataFlowInputDetailDto>? InputDetails = null,
    List<SsisStudioDataFlowOutputDetailDto>? OutputDetails = null);
internal sealed record SsisStudioDataFlowPathEditDto(
    string Id,
    string StartId,
    string EndId,
    string? RefId = null,
    string? Name = null);
internal sealed record SsisStudioSaveDataFlowArgs(
    string RootPath,
    string PackagePath,
    string TaskId,
    List<SsisStudioDataFlowComponentEditDto> Components,
    List<SsisStudioDataFlowPathEditDto> Paths,
    SsisStudioCanvasLayoutDto? TaskLayout = null,
    bool? CleanGitMode = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    string? BaseSha256 = null,
    string? ConfirmedPasswordRemoval = null);
internal sealed record SsisStudioSaveDataFlowResult(
    bool Saved,
    bool LayoutSaved,
    int ComponentCount,
    SsisStudioLoadDataFlowResult DataFlow);
internal sealed record SsisStudioRefreshMetadataArgs(
    string RootPath,
    string PackagePath,
    string TaskId,
    bool Trusted,
    string? ComponentId = null,
    string? ProjectPath = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    string? ConnectionId = null,
    string? Database = null,
    string? SqlCommand = null,
    string? TableName = null,
    string? FlatFilePath = null,
    string? FlatFileDelimiter = null,
    bool? FlatFileHasHeader = null,
    int? TimeoutSeconds = null,
    bool? PersistToDisk = null,
    List<SsisStudioDataFlowColumnEditDto>? HostRefreshedColumns = null,
    string? ConfirmedPasswordRemoval = null);
internal sealed record SsisStudioRefreshMetadataResult(
    bool Ok,
    string Status,
    string Engine,
    long ElapsedMs,
    string ComponentId,
    string ComponentName,
    int UpdatedColumnCount,
    bool SavedToDisk,
    string Message,
    List<string> Warnings,
    SsisStudioLoadDataFlowResult? DataFlow = null,
    string? Code = null);

// PR 7A: One-Click Downstream Schema Propagation (strictly in-memory, zero disk writes)
internal sealed record SsisStudioSchemaColumnSnapshotDto(
    string LineageId,
    string Name,
    string? DataType = null,
    int? Length = null,
    int? Precision = null,
    int? Scale = null,
    int? CodePage = null);
internal sealed record SsisStudioSchemaPropagationChangeDto(
    string ChangeId,
    int HopOrder,
    string ComponentId,
    string ComponentName,
    string ComponentKind,
    string ComponentRole,
    string ChangeKind,
    string Severity,
    bool DefaultSelected,
    bool CanApply,
    string LineageId,
    string ColumnName,
    string TargetCollection,
    string? TargetEndpointId,
    string? TargetEndpointName,
    string? TargetColumnId,
    string? BeforeName,
    string? AfterName,
    string? BeforeType,
    string? AfterType,
    string Summary,
    string? Detail = null);
internal sealed record SsisStudioSchemaPropagationPlanDto(
    string? RefreshedComponentId,
    string? RefreshedComponentName,
    List<SsisStudioSchemaPropagationChangeDto> Changes,
    int SafeCount,
    int WarningCount,
    int BreakingCount,
    int TotalCount,
    bool HasCycles,
    List<string> CycleComponentIds,
    List<string> Warnings);
internal sealed record SsisStudioPlanSchemaPropagationArgs(
    string RootPath,
    string PackagePath,
    string TaskId,
    string? RefreshedComponentId = null,
    List<SsisStudioDataFlowComponentEditDto>? Components = null,
    List<SsisStudioDataFlowPathEditDto>? Paths = null,
    List<SsisStudioSchemaColumnSnapshotDto>? PreviousOutputColumns = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null);
internal sealed record SsisStudioPlanSchemaPropagationResult(
    SsisStudioSchemaPropagationPlanDto Plan,
    SsisStudioLoadDataFlowResult DataFlow);
internal sealed record SsisStudioApplySchemaPropagationArgs(
    string RootPath,
    string PackagePath,
    string TaskId,
    List<string> SelectedChangeIds,
    string? RefreshedComponentId = null,
    List<SsisStudioDataFlowComponentEditDto>? Components = null,
    List<SsisStudioDataFlowPathEditDto>? Paths = null,
    List<SsisStudioSchemaColumnSnapshotDto>? PreviousOutputColumns = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null);
internal sealed record SsisStudioApplySchemaPropagationResult(
    int AppliedCount,
    int SkippedCount,
    List<string> AppliedChangeIds,
    List<string> Warnings,
    bool SavedToDisk,
    SsisStudioSchemaPropagationPlanDto RemainingPlan,
    SsisStudioLoadDataFlowResult DataFlow);

// PR 5A: Cross-Platform .ispac Builder, Pre-Deploy Diff, Streaming SSISDB Deploy & SSISDB/.ispac Import
internal sealed record SsisStudioCompiledScriptRefDto(
    string PackageName,
    string TargetId,
    string AssemblyPath,
    string? Tier = null,
    string? AssemblyName = null,
    string? TierBWorkerPath = null,
    string? TierBWorkerFileName = null,
    string? TierBDeliveryMode = null,
    string? AssemblySha256 = null,
    string? TierBWorkerSha256 = null);
internal sealed record SsisStudioBuildIspacArgs(
    string RootPath,
    string ProjectPath,
    bool Trusted,
    string? Mode = null,
    string? Configuration = null,
    string? ProtectionLevel = null,
    string? Password = null,
    string? OutputDirectory = null,
    string? MsdbFolderPath = null,
    bool? CleanGitStripDesignTime = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    List<SsisStudioCompiledScriptRefDto>? CompiledScripts = null);
internal sealed record SsisStudioTierBDiagnosticDto(
    string PackageName,
    string ScriptName,
    string SourcePath,
    string TargetFramework,
    string DeliveryMode,
    string ProxyPathParameter,
    string RuntimeDeployment = "frameworkDependent");
internal sealed record SsisStudioBuildIspacResult(
    string Mode,
    string ProjectName,
    string? IspacPath,
    string StagedBinDirectory,
    string? ExportDirectory,
    string? DtsConfigPath,
    string? MsdbManifestPath,
    long SizeBytes,
    string? Sha256Hex,
    string ProtectionLevel,
    string TargetServerVersion,
    List<string> PackageNames,
    List<string> ConnectionManagerNames,
    int ProjectParameterCount,
    int InjectedScriptCount,
    List<SsisStudioTierBDiagnosticDto> TierBScripts,
    bool HasProxyPathParameter,
    List<string> Warnings);
internal sealed record SsisStudioDiffDeployArgs(
    string ConnectionId,
    bool ListCatalogOnly = false,
    bool? IncludeCatalogList = null,
    string? RootPath = null,
    string? ProjectPath = null,
    string? IspacPath = null,
    string? Configuration = null,
    string? FolderName = null,
    string? ProjectName = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    List<SsisStudioCompiledScriptRefDto>? CompiledScripts = null);
internal sealed record SsisStudioCatalogProjectDto(
    long ProjectId,
    string Name,
    string? Description,
    long ObjectVersionLsn,
    string? LastDeployedTime,
    int PackageCount);
internal sealed record SsisStudioCatalogFolderDto(
    long FolderId,
    string Name,
    string? Description,
    List<SsisStudioCatalogProjectDto> Projects);
internal sealed record SsisStudioIspacDiffItemDto(
    string Category,
    string Name,
    string Change,
    string Detail);
internal sealed record SsisStudioIspacDiffDto(
    bool IsNewProject,
    long? RemoteRevisionLsn,
    string? RemoteLastDeployed,
    int AddedCount,
    int RemovedCount,
    int ModifiedCount,
    int UnchangedCount,
    List<SsisStudioIspacDiffItemDto> Items);
internal sealed record SsisStudioDiffDeployResult(
    bool CatalogAvailable,
    string AuthMode,
    int EngineEdition,
    bool WindowsAuthBlocked,
    string? WindowsAuthMessage,
    string? CatalogError,
    string? CatalogErrorCode,
    List<SsisStudioCatalogFolderDto> Folders,
    SsisStudioIspacDiffDto? Diff,
    List<string> Warnings);
internal sealed record SsisStudioDeployProjectArgs(
    string ConnectionId,
    string RootPath,
    string IspacPath,
    string FolderName,
    string ProjectName,
    bool Trusted,
    bool CreateFolderIfMissing = false);
internal sealed record SsisStudioDeployProjectResult(
    bool Ok,
    string FolderName,
    string ProjectName,
    long? OperationId,
    bool FolderCreated,
    long IspacSizeBytes,
    long ElapsedMs,
    string? ErrorCode,
    string? ErrorMessage);
internal sealed record SsisStudioImportProjectArgs(
    string Source,
    string DestinationRoot,
    string? ConnectionId = null,
    string? FolderName = null,
    string? ProjectName = null,
    string? IspacPath = null,
    string? ProjectNameOverride = null,
    string? Password = null,
    bool? CleanGitMode = null,
    bool? ExtractScripts = null,
    bool? CreateSolution = null);
internal sealed record SsisStudioImportProjectResult(
    bool Ok,
    string ProjectName,
    string DestinationRoot,
    string? SolutionPath,
    string ProjectFilePath,
    string ProtectionLevel,
    string TargetServerVersion,
    List<string> ImportedPackages,
    List<string> ImportedConnectionManagers,
    int ProjectParameterCount,
    int ExtractedScriptCount,
    long TotalUncompressedBytes,
    long ElapsedMs,
    List<string> Warnings);
internal sealed record SsisStudioLintPackageArgs(
    string RootPath,
    string PackagePath,
    string? ProjectPath = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null);
internal sealed record SsisStudioDiagnosticItemDto(
    string Code,
    string Severity,
    string Source,
    string Message,
    string? NodeId = null,
    string? RefId = null,
    string? ObjectName = null,
    string? Surface = null,
    string? ParentTaskId = null,
    string? RuleTitle = null);
internal sealed record SsisStudioLintPackageResult(
    string PackageName,
    string ProtectionLevel,
    List<SsisStudioDiagnosticItemDto> Diagnostics,
    int ErrorCount,
    int WarningCount,
    int InfoCount,
    bool Truncated,
    bool ConfigLoaded,
    int RulesEvaluated);
internal sealed record SsisStudioBuildValidationProjectStreamArgs(
    string RootPath,
    string ProjectPath,
    string PackagePath,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    int? InlineMaxBytes = null,
    bool AllowUserKeyForLocalHost = false,
    List<SsisStudioCompiledScriptRefDto>? CompiledScripts = null,
    bool ForLocalDotNet = false,
    bool UseConnectionPasswords = false);
internal sealed record SsisStudioBuildValidationProjectStreamResult(
    string ProjectName,
    string PackageEntryName,
    string TargetServerVersion,
    int TotalBytes,
    string Sha256,
    bool Chunked,
    string? IspacBase64,
    string? StreamId,
    int? ChunkCount,
    int? ChunkBytes,
    List<string> Warnings,
    bool RequiresIsolatedWindowsHost);
internal sealed record SsisStudioReadValidationStreamChunkArgs(
    string StreamId,
    int ChunkIndex,
    bool Abort = false);
internal sealed record SsisStudioReadValidationStreamChunkResult(
    string StreamId,
    int ChunkIndex,
    int TotalChunks,
    int TotalBytes,
    string DataBase64,
    bool IsLast,
    bool Aborted);
internal sealed record SsisStudioSearchProjectTargetDto(
    string ProjectKey,
    string ProjectName,
    string RootPath,
    string ProjectPath,
    bool Locked = false,
    bool Unloaded = false);
internal sealed record SsisStudioSearchStandaloneTargetDto(
    string RootPath,
    string PackagePath,
    string PackageName,
    bool Locked = false,
    string? ProjectKey = null);
internal sealed record SsisStudioSearchQueryArgs(
    string SolutionSessionId,
    string Pattern,
    List<SsisStudioSearchProjectTargetDto>? Projects = null,
    SsisStudioSearchStandaloneTargetDto? StandalonePackage = null,
    List<string>? Categories = null,
    string? ProjectKey = null,
    bool? CaseSensitive = null,
    bool? WholeWord = null,
    bool? UseRegex = null,
    int? MaxMatches = null,
    bool? ForceRefresh = null);
internal sealed record SsisStudioFindReferencesArgs(
    string SolutionSessionId,
    string SymbolName,
    string? SymbolKind = null,
    List<SsisStudioSearchProjectTargetDto>? Projects = null,
    SsisStudioSearchStandaloneTargetDto? StandalonePackage = null,
    string? ProjectKey = null,
    int? MaxMatches = null,
    bool? ForceRefresh = null);
internal sealed record SsisStudioSearchMatchDto(
    string Category,
    string ProjectKey,
    string ProjectName,
    string? PackageRelativePath,
    string? PackageName,
    string Surface,
    string? NodeId,
    string? ParentTaskId,
    string? ScriptRelativePath,
    int Line,
    int Column,
    string SymbolName,
    string LocationLabel,
    string Snippet,
    int MatchStart,
    int MatchLength,
    string? ReferenceKind = null);
internal sealed record SsisStudioSearchResultDto(
    List<SsisStudioSearchMatchDto> Matches,
    int TotalMatches,
    bool Truncated,
    bool TimedOut,
    int FilesIndexed,
    bool FilesTruncated,
    bool FromCache,
    List<string> LockedProjectsSkipped,
    long ElapsedMs,
    string? NormalizedSymbol = null,
    string? SymbolKind = null);

// SSIS Studio Cross-Project Blueprints & Solution Library RPC contracts (PR 6B)
internal sealed record SsisStudioBlueprintConnectionSlotDto(
    string Name,
    string? OriginalId = null,
    string? OriginalRefId = null,
    string? CreationName = null,
    bool Required = true,
    string? Description = null);
internal sealed record SsisStudioBlueprintParameterSlotDto(
    string Name,
    string? OriginalRef = null,
    string? DataType = null,
    bool Required = true,
    string? DefaultValue = null,
    string? Description = null);
internal sealed record SsisStudioBlueprintVariableSlotDto(
    string Name,
    string? OriginalRef = null,
    string? DataType = null,
    bool Required = false,
    string? DefaultValue = null,
    string? Description = null);
internal sealed record SsisStudioBlueprintInputColumnSlotDto(
    string Name,
    string? OriginalLineageId = null,
    string? DataType = null,
    int? Length = null,
    int? Precision = null,
    int? Scale = null,
    int? CodePage = null,
    bool Required = true,
    string? Description = null);
internal sealed record SsisStudioBlueprintSlotsDto(
    List<SsisStudioBlueprintConnectionSlotDto> Connections,
    List<SsisStudioBlueprintParameterSlotDto> Parameters,
    List<SsisStudioBlueprintVariableSlotDto> Variables,
    List<SsisStudioBlueprintInputColumnSlotDto> InputColumns);
internal sealed record SsisStudioBlueprintScriptRefDto(
    string TargetKey,
    string Kind,
    string? SharedSourcePath = null,
    string? EmbeddedFolder = null,
    string? OriginalVstaProjectName = null,
    string Tier = "tierA");
internal sealed record SsisStudioBlueprintSummaryDto(
    string Name,
    string RelativePath,
    string Description,
    string Kind,
    string Version,
    int NodeCount,
    int EdgeCount,
    SsisStudioBlueprintSlotsDto Slots,
    List<SsisStudioBlueprintScriptRefDto> Scripts,
    string? ContentHash = null);
internal sealed record SsisStudioBlueprintInstanceRefDto(
    string BlueprintName,
    string BlueprintVersion,
    string Kind,
    Dictionary<string, string> SlotBindings,
    List<string> MemberIds,
    string? ContentHash = null,
    string? InstanceSnapshotHash = null,
    string? NamePrefix = null);
internal sealed record SsisStudioBlueprintsListArgs(string RootPath);
internal sealed record SsisStudioBlueprintsListResult(List<SsisStudioBlueprintSummaryDto> Blueprints);
internal sealed record SsisStudioBlueprintsGetArgs(string RootPath, string Name);
internal sealed record SsisStudioBlueprintsGetResult(
    SsisStudioBlueprintSummaryDto Blueprint,
    Dictionary<string, SsisStudioNodeGeometryDto> LayoutNodes);
internal sealed record SsisStudioBlueprintsSaveArgs(
    string RootPath,
    string PackagePath,
    string Kind,
    string Name,
    List<string> SelectedIds,
    string? Description = null,
    string? Version = null,
    string? ProjectPath = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    string? TaskId = null,
    List<SsisStudioExecutableDto>? Executables = null,
    List<SsisStudioPrecedenceConstraintDto>? PrecedenceConstraints = null,
    List<SsisStudioEventHandlerDto>? EventHandlers = null,
    List<SsisStudioDataFlowComponentEditDto>? Components = null,
    List<SsisStudioDataFlowPathEditDto>? Paths = null);
internal sealed record SsisStudioBlueprintsSaveResult(
    bool Saved,
    SsisStudioBlueprintSummaryDto Blueprint);
internal sealed record SsisStudioBlueprintConnectionBindingDto(
    string ConnectionManagerId,
    string ConnectionManagerRefId);
internal sealed record SsisStudioBlueprintInputColumnBindingDto(
    string UpstreamComponentId,
    string UpstreamOutputId,
    string LineageId,
    string ColumnName,
    string? DataType = null,
    int? Length = null,
    int? Precision = null,
    int? Scale = null,
    int? CodePage = null);
internal sealed record SsisStudioBlueprintsInstantiateArgs(
    string RootPath,
    string PackagePath,
    string BlueprintName,
    double DropX = 0,
    double DropY = 0,
    string? TargetContainerId = null,
    string? TaskId = null,
    string? NamePrefix = null,
    string? TargetServerVersion = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    Dictionary<string, SsisStudioBlueprintConnectionBindingDto>? ConnectionBindings = null,
    Dictionary<string, string>? ParameterBindings = null,
    Dictionary<string, string>? VariableBindings = null,
    Dictionary<string, SsisStudioBlueprintInputColumnBindingDto>? InputColumnBindings = null,
    List<SsisStudioExecutableDto>? Executables = null,
    List<SsisStudioPrecedenceConstraintDto>? PrecedenceConstraints = null,
    List<SsisStudioEventHandlerDto>? EventHandlers = null,
    List<SsisStudioDataFlowComponentEditDto>? Components = null,
    List<SsisStudioDataFlowPathEditDto>? Paths = null);
internal sealed record SsisStudioBlueprintsInstantiateResult(
    string Kind,
    string InstanceId,
    SsisStudioBlueprintInstanceRefDto InstanceRef,
    List<SsisStudioExecutableDto>? AddedExecutables,
    List<SsisStudioPrecedenceConstraintDto>? AddedConstraints,
    Dictionary<string, SsisStudioNodeGeometryDto> AddedLayoutNodes,
    SsisStudioLoadDataFlowResult? DataFlow,
    List<string> LinkedScriptTargetIds);
internal sealed record SsisStudioBlueprintsDeleteArgs(string RootPath, string Name);
internal sealed record SsisStudioBlueprintsDeleteResult(bool Deleted);
internal sealed record SsisStudioInsertSharedScriptArgs(
    string RootPath,
    string PackagePath,
    string Kind,
    string SharedSourcePath,
    string Mode,
    string? DisplayName = null,
    string? TargetPrefix = null,
    string? TargetServerVersion = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null);
internal sealed record SsisStudioInsertSharedScriptResult(
    string Kind,
    string Mode,
    bool IsLinked,
    string TargetId,
    string DtsId,
    string DisplayName,
    string VstaProjectName,
    string SourcePath,
    string Tier,
    string? ObjectDataXml);

// PR 8D: Opt-in Blueprint Update Check, Semantic Diff Preview, and Re-Apply
internal sealed record SsisStudioBlueprintUpdatePackageTargetDto(
    string PackageId,
    string PackageName,
    string PackagePath,
    string? ProjectId = null,
    string? ProjectKey = null,
    string? ProjectPath = null);
internal sealed record SsisStudioBlueprintsCheckUpdatesArgs(
    string RootPath,
    List<SsisStudioBlueprintUpdatePackageTargetDto>? Packages = null,
    string? PackagePath = null,
    string? BlueprintName = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null);
internal sealed record SsisStudioBlueprintInstanceUpdateDto(
    string PackageId,
    string PackageName,
    string InstanceId,
    string BlueprintName,
    string Kind,
    string Status,
    string InstalledVersion,
    string? LatestVersion,
    string? InstalledContentHash,
    string? LatestContentHash,
    bool HasLocalEdits,
    string? NamePrefix,
    Dictionary<string, string> SlotBindings,
    List<string> MemberIds,
    SsisStudioBlueprintSlotsDto MissingRequiredSlots,
    SsisStudioBlueprintSlotsDto? LatestSlots = null,
    string? ProjectId = null);
internal sealed record SsisStudioBlueprintsCheckUpdatesResult(
    List<SsisStudioBlueprintInstanceUpdateDto> Instances);
internal sealed record SsisStudioBlueprintsPreviewReapplyArgs(
    string RootPath,
    string PackagePath,
    string InstanceId,
    string? ProjectPath = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    string? TargetServerVersion = null,
    string? NamePrefixOverride = null,
    Dictionary<string, SsisStudioBlueprintConnectionBindingDto>? ConnectionBindingOverrides = null,
    Dictionary<string, string>? ParameterBindingOverrides = null,
    Dictionary<string, string>? VariableBindingOverrides = null,
    Dictionary<string, SsisStudioBlueprintInputColumnBindingDto>? InputColumnBindingOverrides = null);
internal sealed record SsisStudioBlueprintsPreviewReapplyResult(
    string InstanceId,
    string BlueprintName,
    string Kind,
    string InstalledVersion,
    string LatestVersion,
    bool HasLocalEdits,
    bool CanApply,
    List<string> Warnings,
    SsisStudioBlueprintSlotsDto MissingRequiredSlots,
    Dictionary<string, string> PreservedSlotBindings,
    SsisStudioSemanticDiffResult SemanticDiff,
    List<string> UpdatedMemberIds,
    string UpdatedContentHash,
    string UpdatedInstanceSnapshotHash);
internal sealed record SsisStudioBlueprintsReapplyArgs(
    string RootPath,
    string PackagePath,
    string InstanceId,
    string? ProjectPath = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    string? TargetServerVersion = null,
    string? NamePrefixOverride = null,
    bool? CleanGitMode = null,
    Dictionary<string, SsisStudioBlueprintConnectionBindingDto>? ConnectionBindingOverrides = null,
    Dictionary<string, string>? ParameterBindingOverrides = null,
    Dictionary<string, string>? VariableBindingOverrides = null,
    Dictionary<string, SsisStudioBlueprintInputColumnBindingDto>? InputColumnBindingOverrides = null,
    string? ConfirmedPasswordRemoval = null);
internal sealed record SsisStudioBlueprintsReapplyResult(
    bool Applied,
    string InstanceId,
    string BlueprintName,
    string Kind,
    string PreviousVersion,
    string AppliedVersion,
    bool HasLocalEdits,
    List<string> Warnings,
    Dictionary<string, string> SlotBindings,
    List<string> MemberIds,
    string ContentHash,
    string InstanceSnapshotHash,
    int ExecutableCount,
    SsisStudioSemanticDiffResult SemanticDiff);

// PR 7D: Live SSISDB Environment Matrix (Dev | QA | Prod vs. Project.params)
internal sealed record SsisStudioEnvSelectionDto(
    string FolderName,
    string EnvironmentName);
internal sealed record SsisStudioEnvMatrixLoadArgs(
    string ConnectionId,
    string SolutionSessionId,
    string RootPath,
    string ProjectPath,
    string ProjectKey,
    string? FolderName = null,
    string? ProjectName = null,
    List<SsisStudioEnvSelectionDto>? SelectedEnvironments = null,
    bool IncludePackageParameters = true);
internal sealed record SsisStudioEnvCatalogProjectDto(
    long ProjectId,
    string Name);
internal sealed record SsisStudioEnvCatalogFolderDto(
    long FolderId,
    string Name,
    List<SsisStudioEnvCatalogProjectDto> Projects);
internal sealed record SsisStudioEnvCatalogEnvironmentDto(
    string FolderName,
    long EnvironmentId,
    string EnvironmentName,
    string? Description,
    int VariableCount);
internal sealed record SsisStudioEnvMatrixColumnDto(
    string ColumnId,
    string FolderName,
    string EnvironmentName,
    string DisplayLabel,
    bool IsReferenced,
    string? ReferenceType,
    long? ReferenceId,
    bool ExistsInCatalog,
    int VariableCount);
internal sealed record SsisStudioEnvMatrixCellDto(
    string ColumnId,
    string FolderName,
    string EnvironmentName,
    string Status,
    string? VariableName,
    string? VariableDataType,
    bool? VariableSensitive,
    string? DisplayValue,
    bool ValueMasked,
    bool IsBoundReference,
    bool HasVariable,
    bool NeedsBinding,
    string Detail);
internal sealed record SsisStudioEnvMatrixRowDto(
    string RowId,
    string RowKind,
    int ObjectType,
    string ObjectName,
    string ParameterName,
    string DataType,
    bool IsSupportedType,
    bool Sensitive,
    bool Required,
    bool HasLocalDefinition,
    bool HasRemoteDefinition,
    string? LocalDisplayValue,
    string? ReferencedVariableName,
    string? RemoteValueType,
    List<SsisStudioEnvMatrixCellDto> Cells,
    string? DeployedDesignDefaultValue = null);
internal sealed record SsisStudioEnvMatrixSummaryDto(
    int TotalParameterRows,
    int TotalOrphanRows,
    int MatchedCells,
    int OverrideActiveCells,
    int MissingRequiredCells,
    int TypeMismatchCells,
    int SensitivityMismatchCells,
    int UnreferencedLocalParamCells,
    int OrphanEnvVariableCells);
internal sealed record SsisStudioEnvMatrixLoadResult(
    bool CatalogAvailable,
    string CatalogDatabase,
    string LocalProjectName,
    bool LocalLocked,
    string AuthMode,
    int EngineEdition,
    bool WindowsAuthBlocked,
    string? WindowsAuthMessage,
    string? CatalogError,
    string? CatalogErrorCode,
    string FolderName,
    string ProjectName,
    bool ProjectDeployed,
    List<SsisStudioEnvCatalogFolderDto> Folders,
    List<SsisStudioEnvCatalogEnvironmentDto> Environments,
    List<SsisStudioEnvMatrixColumnDto> Columns,
    List<SsisStudioEnvMatrixRowDto> Rows,
    SsisStudioEnvMatrixSummaryDto Summary,
    List<string> Warnings);
internal sealed record SsisStudioEnvSyncOperationDto(
    string Kind,
    string FolderName,
    string? EnvironmentName = null,
    string? EnvironmentDescription = null,
    string? VariableName = null,
    string? DataType = null,
    bool Sensitive = false,
    string? Value = null,
    string? Description = null,
    int? ObjectType = null,
    string? ProjectName = null,
    string? ObjectName = null,
    string? ParameterName = null,
    string? ReferencedVariableName = null,
    string? EnvironmentFolderName = null,
    string? ReferenceType = null,
    bool WriteOnly = false);
internal sealed record SsisStudioEnvSyncScriptArgs(
    List<SsisStudioEnvSyncOperationDto> Operations,
    string? CatalogDatabase = null);
internal sealed record SsisStudioEnvSyncRefusalDto(
    int OperationIndex,
    string Code,
    string Message);
internal sealed record SsisStudioEnvSyncScriptResult(
    string Script,
    string CatalogDatabase,
    int OperationCount,
    int SensitivePlaceholderCount,
    List<string> Warnings,
    List<SsisStudioEnvSyncRefusalDto> Refusals);
internal sealed record SsisStudioEnvApplySyncArgs(
    string ConnectionId,
    bool Trusted,
    List<SsisStudioEnvSyncOperationDto> Operations);
internal sealed record SsisStudioEnvApplyStepResultDto(
    int OperationIndex,
    string Kind,
    string Label,
    bool Ok,
    string? ErrorCode = null,
    string? ErrorMessage = null);
internal sealed record SsisStudioEnvApplySyncResult(
    bool Ok,
    int AppliedCount,
    long ElapsedMs,
    List<SsisStudioEnvApplyStepResultDto> Steps,
    string? ErrorCode = null,
    string? ErrorMessage = null);

// PR 7E: Semantic SSIS Git Diff (4-Layer + Symmetric In-Memory Blob Staging)
internal sealed record SsisStudioDiffStageBeginArgs(
    string SolutionSessionId,
    long TotalBytes,
    int ExpectedChunks);
internal sealed record SsisStudioDiffStageBeginResult(
    string StageId,
    int MaxChunkBytes);
internal sealed record SsisStudioDiffStageChunkArgs(
    string SolutionSessionId,
    string StageId,
    int Index,
    string DataBase64);
internal sealed record SsisStudioDiffStageChunkResult(
    string StageId,
    int ReceivedChunks,
    long ReceivedBytes);
internal sealed record SsisStudioDiffStageAbortArgs(
    string SolutionSessionId,
    string StageId);
internal sealed record SsisStudioDiffStageAbortResult(
    bool Aborted);
internal sealed record SsisStudioDiffSideDto(
    string Kind,
    string? InlineText = null,
    string? InlineBase64 = null,
    string? StageId = null,
    string? Path = null);
internal sealed record SsisStudioSemanticDiffArgs(
    string FileKind,
    SsisStudioDiffSideDto Before,
    SsisStudioDiffSideDto After,
    string? SolutionSessionId = null,
    string? RootPath = null,
    string? ProjectDirectory = null,
    string? ProjectKey = null,
    string? RelativePath = null);
internal sealed record SsisStudioSemanticDiffPropertyDto(
    string Path,
    string Label,
    string ChangeKind,
    string? BeforeValue,
    string? AfterValue,
    string Language,
    bool IsSensitive,
    bool IsCodeLike);
internal sealed record SsisStudioSemanticDiffItemDto(
    string Id,
    string Category,
    string Name,
    string ChangeKind,
    string? ObjectType,
    string? ParentId,
    string? CanvasNodeId,
    string? DataFlowTaskId,
    string? Summary,
    List<SsisStudioSemanticDiffPropertyDto> Properties);
internal sealed record SsisStudioDiffCanvasNodeDto(
    string Id,
    string Name,
    string Kind,
    string CreationName,
    bool IsContainer,
    string? ParentId,
    bool Disabled,
    string DiffStatus);
internal sealed record SsisStudioDiffCanvasEdgeDto(
    string Id,
    string FromId,
    string ToId,
    string Value,
    string EvalOp,
    string? Expression,
    bool LogicalAnd,
    string DiffStatus);
internal sealed record SsisStudioDiffControlFlowCanvasDto(
    List<SsisStudioDiffCanvasNodeDto> Nodes,
    List<SsisStudioDiffCanvasEdgeDto> Edges,
    Dictionary<string, string> Overlays);
internal sealed record SsisStudioDiffDataFlowNodeDto(
    string Id,
    string Name,
    string ComponentClassId,
    string Role,
    string Kind,
    string DisplayLabel,
    int ColumnCount,
    string DiffStatus);
internal sealed record SsisStudioDiffDataFlowEdgeDto(
    string Id,
    string SourceComponentId,
    string TargetComponentId,
    string Name,
    bool IsErrorOutput,
    string DiffStatus);
internal sealed record SsisStudioDiffDataFlowCanvasDto(
    string TaskId,
    string TaskName,
    List<SsisStudioDiffDataFlowNodeDto> Components,
    List<SsisStudioDiffDataFlowEdgeDto> Paths,
    Dictionary<string, string> Overlays);
internal sealed record SsisStudioDiffCodeDocumentDto(
    string BeforeText,
    string AfterText,
    string Language,
    int AddedLines,
    int RemovedLines);
internal sealed record SsisStudioSemanticDiffResult(
    string FileKind,
    string FileStatus,
    bool HintsLoaded,
    bool WasEncrypted,
    bool Locked,
    string? LockedCode,
    string? LockedMessage,
    int AddedCount,
    int ModifiedCount,
    int RemovedCount,
    List<SsisStudioSemanticDiffItemDto> Items,
    SsisStudioDiffControlFlowCanvasDto? ControlFlowCanvas,
    List<SsisStudioDiffDataFlowCanvasDto> DataFlowCanvases,
    SsisStudioDiffCodeDocumentDto? CodeDocument);

// PR 7F: Execution Performance Heat Map & Parallel Container Gantt Timeline (SSISDB Historical Import)
internal sealed record SsisStudioPerfListRunsArgs(
    string ConnectionId,
    string FolderName,
    string ProjectName,
    string PackageName,
    string? RequestId = null);
internal sealed record SsisStudioPerfRunSummaryDto(
    long ExecutionId,
    int Status,
    string StatusLabel,
    string? Created,
    string? Started,
    string? Ended,
    long? DurationMs,
    string? Caller,
    long Errors,
    long Warnings);
internal sealed record SsisStudioPerfListRunsResult(
    bool CatalogAvailable,
    string? Error,
    string? ErrorCode,
    string Folder,
    string Project,
    string Package,
    List<SsisStudioPerfRunSummaryDto> Runs,
    bool Truncated,
    string AsOf);
internal sealed record SsisStudioPerfLoadRunArgs(
    string ConnectionId,
    long ExecutionId,
    string RootPath,
    string PackagePath,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    string? RequestId = null);
internal sealed record SsisStudioPerfSpanDto(
    string SpanId,
    string NodeId,
    string? ParentNodeId,
    string? MatchedNodeId,
    string Surface,
    string? DataFlowTaskId,
    string ExecutableName,
    string? ExecutablePath,
    string Kind,
    string Status,
    long StartedAtMs,
    long EndedAtMs,
    long DurationMs,
    int ExecutionCount,
    bool IsCriticalPath,
    long? BaselineDurationMs,
    long? DeltaMs,
    double? DeltaPercent,
    string RegressionSeverity,
    long? RowsProcessed,
    double? RowsPerSec);
internal sealed record SsisStudioPerfNodeMetricDto(
    string NodeId,
    string? MatchedNodeId,
    string? ParentNodeId,
    string Surface,
    string? DataFlowTaskId,
    string ExecutableName,
    string? ExecutablePath,
    string Kind,
    string Status,
    long MinStartMs,
    long MaxEndMs,
    long TotalDurationMs,
    int ExecutionCount,
    double HeatIntensity,
    string HeatTier,
    double DurationShare,
    bool IsCriticalPath,
    long? BaselineDurationMs,
    long? DeltaMs,
    double? DeltaPercent,
    string RegressionSeverity,
    long? RowsProcessed,
    double? RowsPerSec);
internal sealed record SsisStudioPerfDataFlowPathDto(
    string TaskName,
    string? MatchedTaskId,
    string PathName,
    string SourceComponent,
    string DestinationComponent,
    long RowsSent,
    long Buffers);
internal sealed record SsisStudioPerfLoadRunResult(
    bool CatalogAvailable,
    string? Error,
    string? ErrorCode,
    long ExecutionId,
    string Folder,
    string Project,
    string Package,
    int Status,
    string StatusLabel,
    string? Started,
    string? Ended,
    long TotalDurationMs,
    long CriticalPathMs,
    int PeakParallelism,
    long TotalRowsProcessed,
    bool SpansTruncated,
    int MatchedNodeCount,
    int UnmatchedNodeCount,
    List<string> Warnings,
    List<SsisStudioPerfSpanDto> Spans,
    List<SsisStudioPerfNodeMetricDto> NodeMetrics,
    List<SsisStudioPerfDataFlowPathDto> DataFlowPaths);
internal sealed record SsisStudioTargetCapabilitiesDto(
    string TargetId,
    string Kind,
    string Os,
    string Arch,
    string? SsisBand = null,
    List<string>? InstalledProviders = null,
    List<string>? InstalledExtensions = null,
    List<string>? InstalledTools = null,
    bool SupportsWindowsAuth = false,
    bool SupportsMsdtc = false,
    bool SupportsUnixOdbc = false,
    List<string>? RemoteWinFormsModes = null,
    int? LatencyMs = null);
internal sealed record SsisStudioPortabilityAnalyzeArgs(
    string RootPath,
    string PackagePath,
    string? ProjectPath = null,
    string? SolutionSessionId = null,
    string? ProjectKey = null,
    SsisStudioTargetCapabilitiesDto? TargetCapabilities = null,
    List<string>? SharedFileRoots = null);
internal sealed record SsisStudioPortabilityRemediationDto(
    string Kind,
    string Label,
    string? TargetId = null,
    string? NodeId = null,
    string? ScriptSourcePath = null,
    string? ParameterName = null);
internal sealed record SsisStudioPortabilityFindingDto(
    string Id,
    string RuleCode,
    string Tier,
    string Category,
    string Surface,
    string NodeName,
    string Title,
    string Message,
    string? NodeId = null,
    string? DataFlowTaskId = null,
    string? ProviderOrComponent = null,
    SsisStudioPortabilityRemediationDto? Remediation = null);
internal sealed record SsisStudioPortabilitySummaryDto(
    string OverallTier,
    int NativeCount,
    int TranslatedCount,
    int WindowsRequiredCount,
    int MissingDependencyCount,
    bool HybridEligible,
    List<string> HybridBlockedReasons,
    List<string>? HybridLeafNodeIds = null);
internal sealed record SsisStudioTargetVerdictDto(
    string TargetId,
    string TargetKind,
    bool CanExecute,
    string EffectiveTier,
    string Summary,
    List<SsisStudioPortabilityFindingDto> Blockers,
    List<SsisStudioPortabilityFindingDto> Warnings,
    List<SsisStudioPortabilityFindingDto> InfoNotes,
    List<SsisStudioPortabilityRemediationDto> RecommendedActions);
internal sealed record SsisStudioPortabilityAnalyzeResult(
    string PackageName,
    string ProtectionLevel,
    string OverallTier,
    SsisStudioPortabilitySummaryDto Summary,
    List<SsisStudioPortabilityFindingDto> Findings,
    Dictionary<string, string> NodeTiers,
    bool Truncated,
    long ElapsedMs,
    SsisStudioTargetVerdictDto? TargetVerdict = null);
internal sealed record SsisStudioApplyTierBMigrationArgs(
    string RootPath,
    string SourcePath,
    Dictionary<string, string>? UpdatedSourceFiles = null,
    string? TargetFramework = null,
    string? SolutionSessionId = null);
internal sealed record SsisStudioApplyTierBMigrationResult(
    string SourcePath,
    string PreviousTier,
    string NewTier,
    string TargetFramework,
    List<string> UpdatedFiles);
internal sealed record SsisStudioPluginIlFindingDto(
    string Kind,
    string Severity,
    string Symbol,
    string Message);
internal sealed record SsisStudioPluginIlScanDto(
    string AssemblyName,
    bool IsPureIl,
    bool IsCrossPlatformCompatible,
    bool HasDynamicReflectionWarnings,
    List<SsisStudioPluginIlFindingDto> Findings,
    List<string> ReferencedDtsTypes,
    string? Error = null);
internal sealed record SsisStudioPluginExternalToolDto(
    string Name,
    string Command,
    List<string>? ProbeArgs = null,
    string? MinVersion = null);
internal sealed record SsisStudioExternalToolProbeDto(
    string Name,
    string Command,
    bool Available,
    string Status,
    string? DetectedVersion = null,
    string? MinVersion = null,
    bool? MeetsMinVersion = null,
    int? ExitCode = null,
    string? OutputSnippet = null,
    string? Error = null);
internal sealed record SsisStudioPluginUiHintsDto(
    string? Category = null,
    string? Icon = null,
    string? MonacoLanguage = null);
internal sealed record SsisStudioPluginDto(
    string Id,
    string Version,
    string DisplayName,
    string? Description,
    List<string> CreationNames,
    string EntryAssembly,
    string BundleSha256,
    string EntryAssemblySha256,
    List<string> SupportedOs,
    bool IsSupportedOnCurrentOs,
    string IntegrityStatus,
    string PinStatus,
    string SignatureStatus,
    string? Publisher,
    SsisStudioPluginIlScanDto IlPortability,
    List<SsisStudioPluginExternalToolDto> ExternalTools,
    List<SsisStudioExternalToolProbeDto>? ExternalToolProbes = null,
    SsisStudioPluginUiHintsDto? UiHints = null,
    string? VerificationError = null);
internal sealed record SsisStudioPluginsListArgs(
    string? WorkspaceRoot = null,
    string? StoreRoot = null,
    List<string>? TrustedPublisherKeys = null);
internal sealed record SsisStudioPluginsListResult(
    string StoreRoot,
    string CurrentOs,
    List<SsisStudioPluginDto> Plugins);
internal sealed record SsisStudioPluginsInstallArgs(
    string ArchivePath,
    bool WorkspaceTrusted = false,
    string? WorkspaceRoot = null,
    bool PinToWorkspace = false,
    string? StoreRoot = null,
    List<string>? TrustedPublisherKeys = null);
internal sealed record SsisStudioPluginsInstallResult(
    SsisStudioPluginDto Plugin);
internal sealed record SsisStudioPluginsRemoveArgs(
    string Id,
    string Version,
    string? WorkspaceRoot = null,
    bool WorkspaceTrusted = false,
    string? StoreRoot = null);
internal sealed record SsisStudioPluginsRemoveResult(
    string Id,
    string Version,
    bool Removed);
internal sealed record SsisStudioPluginsPinArgs(
    string WorkspaceRoot,
    string Id,
    string Version,
    bool WorkspaceTrusted = false,
    string? StoreRoot = null);
internal sealed record SsisStudioPluginsPinResult(
    SsisStudioPluginDto Plugin);
internal sealed record SsisStudioPluginsProbeToolsArgs(
    bool WorkspaceTrusted = false,
    string? WorkspaceRoot = null,
    string? Id = null,
    string? Version = null,
    int? TimeoutMs = null,
    string? StoreRoot = null);
internal sealed record SsisStudioPluginToolProbeGroupDto(
    string Id,
    string Version,
    List<SsisStudioExternalToolProbeDto> Tools);
internal sealed record SsisStudioPluginsProbeToolsResult(
    List<SsisStudioPluginToolProbeGroupDto> Results);
