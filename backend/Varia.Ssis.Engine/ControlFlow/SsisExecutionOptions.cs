using System.Data.Common;
using Microsoft.Data.SqlClient;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Plugins;
using Varia.Ssis.Engine.Connections;
using Varia.Ssis.Engine.DataFlow;
using Varia.Ssis.Engine.Tasks;
using Varia.Ssis.Engine.Telemetry;

namespace Varia.Ssis.Engine.ControlFlow;

public enum SsisExecutionStatus
{
    Succeeded = 0,
    Failed = 1,
    Cancelled = 2,
}

public sealed record SqlBulkCopyExecutionSummary(
    string DestinationTableName,
    SqlBulkCopyOptions Options,
    int BatchSize,
    int BulkCopyTimeout,
    IReadOnlyList<(string SourceColumn, string DestinationColumn)> ColumnMappings,
    long RowsCopied);

/// <summary>
/// Configuration and extensibility hooks for executing a package in <see cref="SsisEngineExecutor"/>.
/// </summary>
public sealed class SsisExecutionOptions
{
    public string? RunId { get; init; }
    public string? PackagePassword { get; init; }
    public string? BaseDirectory { get; init; }
    /// <summary>
    /// Optional list of allowed root directories for Flat File and Tier B script file paths.
    /// When configured (or when <see cref="BaseDirectory"/> is set), paths outside these roots fail closed.
    /// </summary>
    public IReadOnlyList<string>? AllowedFileRoots { get; init; }
    public ProjectParamsDocument? ProjectParameters { get; init; }
    public IReadOnlyList<ConnectionManagerDocument>? ProjectConnections { get; init; }
    public IReadOnlyDictionary<string, DtsxPackage>? ProjectPackages { get; init; }
    public IReadOnlyDictionary<string, object?>? ParameterOverrides { get; init; }
    public IReadOnlyDictionary<string, object?>? VariableOverrides { get; init; }
    public ISsisExecutionTelemetrySink? TelemetrySink { get; init; }

    /// <summary>Set for a child package: the node id, in the calling package, of the task that runs it.</summary>
    internal string? CallingTaskNodeId { get; init; }
    public Func<DateTime>? UtcNowProvider { get; init; }
    public int? MaxConcurrentExecutablesOverride { get; init; }
    public int MaxRecursionDepth { get; init; } = 16;
    public TimeSpan ScriptStopGracePeriod { get; init; } = TimeSpan.FromSeconds(5);

    /// <summary>
    /// Optional resolver mapping a Script Task executable to its compiled Tier B worker assembly path (.dll).
    /// </summary>
    public Func<DtsxExecutable, string?>? TierBScriptAssemblyResolver { get; init; }

    /// <summary>
    /// Optional resolver mapping a Data Flow Script Component to its compiled Tier B worker assembly path (.dll).
    /// </summary>
    public Func<DtsxPipelineComponent, string?>? TierBScriptComponentAssemblyResolver { get; init; }

    /// <summary>
    /// Optional override for opening database connections (used by offline tests to supply mock/in-memory <see cref="DbConnection"/>s).
    /// </summary>
    public Func<ResolvedSsisConnection, CancellationToken, Task<DbConnection>>? DbConnectionFactoryOverride { get; init; }

    /// <summary>
    /// Optional override for executing or inspecting <see cref="SqlBulkCopy"/> FastLoad operations in offline tests.
    /// </summary>
    public Func<SqlBulkCopyRequest, CancellationToken, Task<long>>? SqlBulkCopyOverride { get; init; }

    /// <summary>
    /// Optional override for SendMailTask delivery (used by offline tests to verify mail construction without SMTP network I/O).
    /// </summary>
    public Func<SendMailMessageRequest, CancellationToken, Task>? SendMailTransportOverride { get; init; }

    /// <summary>
    /// Optional override for FtpTask execution (used by offline tests to verify FTP operations without network I/O).
    /// </summary>
    public Func<FtpOperationRequest, CancellationToken, Task>? FtpTransportOverride { get; init; }

    /// <summary>Additional custom task runners checked ahead of built-in runners.</summary>
    public IReadOnlyList<ISsisTaskRunner>? CustomTaskRunners { get; init; }

    /// <summary>Optional native in-process Data Viewer tap specifications to attach to Data Flow paths.</summary>
    public IReadOnlyList<DataViewerTapSpec>? DataViewerSpecs { get; init; }

    /// <summary>Optional run-scoped controller enabling concurrent Pause/Resume/Step/Detach on native Data Viewers.</summary>
    public NativeDataViewerController? DataViewerController { get; init; }

    /// <summary>Optional callback invoked whenever a sensitive Data Viewer serialization buffer is zeroed.</summary>
    public Action<byte[]>? DataViewerSensitiveBufferZeroHook { get; init; }

    /// <summary>
    /// Optional callback given each Script Component's name and a weak reference to its collectible load context once
    /// that context is told to unload. It belongs to the run, so runs side by side never see each other's contexts.
    /// </summary>
    internal Action<string, WeakReference>? ScriptComponentUnloadHook { get; init; }

    /// <summary>Optional max per-run encrypted spill disk quota in bytes (default 256 MiB).</summary>
    public long? SpillDiskQuotaBytes { get; init; }

    /// <summary>Optional in-memory threshold in bytes before blocking transforms (Sort, Aggregate) spill to encrypted temp files.</summary>
    public long? SpillMemoryBudgetBytes { get; init; }

    /// <summary>Whether the active workspace is explicitly trusted (required to load DtsFacade plugins or pure-IL Tier A scripts).</summary>
    public bool WorkspaceTrusted { get; init; }

    /// <summary>Optional canonical workspace root used to verify workspace <c>.varia/plugins.lock.json</c> SHA-256 pins.</summary>
    public string? WorkspaceRoot { get; init; }

    /// <summary>Optional plugin bundle store used to resolve custom Control Flow tasks via <see cref="Plugins.ManagedDtsFacadeHost"/>.</summary>
    public PluginBundleStore? PluginStore { get; init; }

    /// <summary>When true (default) and <see cref="WorkspaceRoot"/> is set, requires a matching SHA-256 pin in <c>.varia/plugins.lock.json</c>.</summary>
    public bool RequireWorkspacePluginPin { get; init; } = true;

    /// <summary>Optional set of trusted Ed25519 publisher public keys (Base64) required when loading plugins.</summary>
    public IReadOnlyCollection<string>? TrustedPluginPublisherKeys { get; init; }

    /// <summary>Optional explicit override for the private <c>dts-facade/</c> TypeForwardedTo shim directory.</summary>
    public string? DtsFacadeShimDirectory { get; init; }

    /// <summary>Optional resolver mapping a pure-IL Tier A Script Task executable to its compiled net472 assembly path (.dll).</summary>
    public Func<DtsxExecutable, string?>? TierAScriptAssemblyResolver { get; init; }

    /// <summary>
    /// Optional hybrid split remote leaf task proxy (Phase 8F). When set, Windows-only leaf executables
    /// are dispatched remotely with variable/parameter sync while cross-platform tasks and parent containers
    /// execute locally on <c>Varia.Ssis.Engine</c>.
    /// </summary>
    public IHybridRemoteTaskProxy? HybridRemoteProxy { get; init; }
}

public sealed record SqlBulkCopyRequest(
    ResolvedSsisConnection Connection,
    string DestinationTableName,
    SqlBulkCopyOptions Options,
    int BatchSize,
    int BulkCopyTimeout,
    IReadOnlyList<(string SourceColumn, string DestinationColumn)> ColumnMappings,
    PipelineBatch Batch,
    IReadOnlyList<(string ColumnName, SortOrder Order)>? ColumnOrderHints = null);

public sealed record SsisExecutionResult(
    bool Succeeded,
    SsisExecutionStatus Status,
    long ElapsedMs,
    int ErrorCount,
    int WarningCount,
    string Message,
    ExecutionPerfOutcome Perf,
    IReadOnlyList<ExecutionEventEntry> Events,
    IReadOnlyDictionary<string, ExecutionNodeStateUpdate> NodeStates,
    IReadOnlyDictionary<string, object?> FinalVariables,
    IReadOnlyDictionary<string, PathRowCountItem>? PathRowCounts = null);
