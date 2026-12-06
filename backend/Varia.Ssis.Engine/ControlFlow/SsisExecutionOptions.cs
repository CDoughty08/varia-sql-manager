using System.Data.Common;
using Varia.Ssis.Core;
using Varia.Ssis.Engine.Connections;
using Varia.Ssis.Engine.Tasks;
using Varia.Ssis.Engine.Telemetry;

namespace Varia.Ssis.Engine.ControlFlow;

public enum SsisExecutionStatus
{
    Succeeded = 0,
    Failed = 1,
    Cancelled = 2,
}

/// <summary>
/// Configuration and extensibility hooks for executing a package in <see cref="SsisEngineExecutor"/>.
/// </summary>
public sealed class SsisExecutionOptions
{
    public string? RunId { get; init; }
    public string? PackagePassword { get; init; }
    public string? BaseDirectory { get; init; }
    public ProjectParamsDocument? ProjectParameters { get; init; }
    public IReadOnlyList<ConnectionManagerDocument>? ProjectConnections { get; init; }
    public IReadOnlyDictionary<string, DtsxPackage>? ProjectPackages { get; init; }
    public IReadOnlyDictionary<string, object?>? ParameterOverrides { get; init; }
    public IReadOnlyDictionary<string, object?>? VariableOverrides { get; init; }
    public ISsisExecutionTelemetrySink? TelemetrySink { get; init; }
    public Func<DateTime>? UtcNowProvider { get; init; }
    public int? MaxConcurrentExecutablesOverride { get; init; }
    public int MaxRecursionDepth { get; init; } = 16;
    public TimeSpan ScriptStopGracePeriod { get; init; } = TimeSpan.FromSeconds(5);

    /// <summary>
    /// Optional resolver mapping a Script Task executable to its compiled Tier B worker assembly path (.dll).
    /// </summary>
    public Func<DtsxExecutable, string?>? TierBScriptAssemblyResolver { get; init; }

    /// <summary>
    /// Optional override for opening database connections (used by offline tests to supply mock/in-memory <see cref="DbConnection"/>s).
    /// </summary>
    public Func<ResolvedSsisConnection, CancellationToken, Task<DbConnection>>? DbConnectionFactoryOverride { get; init; }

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
}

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
    IReadOnlyDictionary<string, object?> FinalVariables);
