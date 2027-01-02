using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Text.RegularExpressions;
using System.Threading;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.Execution;

internal sealed class ExecutionSpanRecord
{
    public ExecutionSpanRecord(
        string spanId,
        string nodeId,
        string? parentNodeId,
        string? executableId,
        string executableName,
        string? executablePath,
        string kind,
        string status,
        long startedAtMs,
        long endedAtMs,
        long durationMs,
        int iterationIndex,
        long? rowsProcessed = null,
        double? rowsPerSec = null)
    {
        SpanId = spanId;
        NodeId = nodeId;
        ParentNodeId = parentNodeId;
        ExecutableId = executableId;
        ExecutableName = executableName;
        ExecutablePath = executablePath;
        Kind = kind;
        Status = status;
        StartedAtMs = startedAtMs;
        EndedAtMs = endedAtMs;
        DurationMs = durationMs;
        IterationIndex = iterationIndex;
        RowsProcessed = rowsProcessed;
        RowsPerSec = rowsPerSec;
    }

    public string SpanId { get; }
    public string NodeId { get; }
    public string? ParentNodeId { get; }
    public string? ExecutableId { get; }
    public string ExecutableName { get; }
    public string? ExecutablePath { get; }
    public string Kind { get; }
    public string Status { get; }
    public long StartedAtMs { get; }
    public long EndedAtMs { get; }
    public long DurationMs { get; }
    public int IterationIndex { get; }
    public long? RowsProcessed { get; }
    public double? RowsPerSec { get; }

    public Dictionary<string, object?> ToWire()
    {
        var map = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["spanId"] = SpanId,
            ["nodeId"] = NodeId,
            ["executableName"] = ExecutableName,
            ["kind"] = Kind,
            ["status"] = Status,
            ["startedAtMs"] = StartedAtMs,
            ["endedAtMs"] = EndedAtMs,
            ["durationMs"] = DurationMs,
            ["iterationIndex"] = (long)IterationIndex
        };
        if (!string.IsNullOrEmpty(ParentNodeId)) map["parentNodeId"] = ParentNodeId;
        if (!string.IsNullOrEmpty(ExecutableId)) map["executableId"] = ExecutableId;
        if (!string.IsNullOrEmpty(ExecutablePath)) map["executablePath"] = ExecutablePath;
        if (RowsProcessed.HasValue) map["rowsProcessed"] = RowsProcessed.Value;
        if (RowsPerSec.HasValue) map["rowsPerSec"] = RowsPerSec.Value;
        return map;
    }
}

internal sealed class NodePerfStatRecord
{
    public NodePerfStatRecord(
        string nodeId,
        string? parentNodeId,
        string? executableId,
        string executableName,
        string? executablePath,
        string kind,
        string status,
        long minStartMs,
        long maxEndMs,
        long totalDurationMs,
        int executionCount,
        long? rowsProcessed = null,
        double? rowsPerSec = null)
    {
        NodeId = nodeId;
        ParentNodeId = parentNodeId;
        ExecutableId = executableId;
        ExecutableName = executableName;
        ExecutablePath = executablePath;
        Kind = kind;
        Status = status;
        MinStartMs = minStartMs;
        MaxEndMs = maxEndMs;
        TotalDurationMs = totalDurationMs;
        ExecutionCount = executionCount;
        RowsProcessed = rowsProcessed;
        RowsPerSec = rowsPerSec;
    }

    public string NodeId { get; }
    public string? ParentNodeId { get; }
    public string? ExecutableId { get; }
    public string ExecutableName { get; }
    public string? ExecutablePath { get; }
    public string Kind { get; }
    public string Status { get; }
    public long MinStartMs { get; }
    public long MaxEndMs { get; }
    public long TotalDurationMs { get; }
    public int ExecutionCount { get; }
    public long? RowsProcessed { get; }
    public double? RowsPerSec { get; }

    public Dictionary<string, object?> ToWire()
    {
        var map = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["nodeId"] = NodeId,
            ["executableName"] = ExecutableName,
            ["kind"] = Kind,
            ["status"] = Status,
            ["minStartMs"] = MinStartMs,
            ["maxEndMs"] = MaxEndMs,
            ["totalDurationMs"] = TotalDurationMs,
            ["executionCount"] = (long)ExecutionCount
        };
        if (!string.IsNullOrEmpty(ParentNodeId)) map["parentNodeId"] = ParentNodeId;
        if (!string.IsNullOrEmpty(ExecutableId)) map["executableId"] = ExecutableId;
        if (!string.IsNullOrEmpty(ExecutablePath)) map["executablePath"] = ExecutablePath;
        if (RowsProcessed.HasValue) map["rowsProcessed"] = RowsProcessed.Value;
        if (RowsPerSec.HasValue) map["rowsPerSec"] = RowsPerSec.Value;
        return map;
    }
}

internal sealed class ExecutionPerfOutcome
{
    public static readonly ExecutionPerfOutcome Empty = new(
        Array.Empty<ExecutionSpanRecord>(),
        Array.Empty<NodePerfStatRecord>(),
        spansTruncated: false,
        totalSpanCount: 0);

    public ExecutionPerfOutcome(
        IReadOnlyList<ExecutionSpanRecord> spans,
        IReadOnlyList<NodePerfStatRecord> nodeStats,
        bool spansTruncated,
        long totalSpanCount)
    {
        Spans = spans;
        NodeStats = nodeStats;
        SpansTruncated = spansTruncated;
        TotalSpanCount = totalSpanCount;
    }

    public IReadOnlyList<ExecutionSpanRecord> Spans { get; }
    public IReadOnlyList<NodePerfStatRecord> NodeStats { get; }
    public bool SpansTruncated { get; }
    public long TotalSpanCount { get; }
}

/// <summary>
/// Dynamic IDTSEvents bridge invoked by a Reflection.Emit.TypeBuilder proxy emitted against runtime-loaded ManagedDTS.
/// Captures OnPreExecute, OnPostExecute, OnProgress, OnError, OnWarning, OnInformation, OnTaskFailed,
/// OnCustomEvent (OnPipelineRowsSent / Tier B debuggerWait), and OnQueryCancel without compile-time SSIS references.
/// </summary>
internal sealed class DtsEventsBridge : IDynamicMethodBridge
{
    public const int MaxSpans = 2_000;
    public const int MaxNodeStats = 2_000;

    private const long MaxExactRows = 9_007_199_254_740_991L; // Renderer Number.MAX_SAFE_INTEGER
    private const long RowsWrittenCode = 0x4004300B; // DTS_I_ROWS_WRITTEN
    private static readonly Regex WroteRowsRegex = new(
        @"^\s*""(?<comp>[^""\r\n]+)""\s+wrote\s+(?<rows>[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)\s+rows?\.?\s*$",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.Compiled);

    private static readonly Regex DebuggerWaitPidRegex = new(
        @"""debuggerWait""[\s\S]*?""pid""\s*:\s*(?<pid>\d+)",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private sealed class ActiveSpanStart
    {
        public ActiveSpanStart(
            long startedAtMs,
            string nodeId,
            string? parentNodeId,
            string? executableId,
            string executableName,
            string? executablePath,
            string kind,
            long baseTaskRows,
            ActiveSpanStart? enclosing)
        {
            StartedAtMs = startedAtMs;
            NodeId = nodeId;
            ParentNodeId = parentNodeId;
            ExecutableId = executableId;
            ExecutableName = executableName;
            ExecutablePath = executablePath;
            Kind = kind;
            BaseTaskRows = baseTaskRows;
            Enclosing = enclosing;
        }

        public long StartedAtMs { get; }
        public string NodeId { get; }
        public string? ParentNodeId { get; }
        public string? ExecutableId { get; }
        public string ExecutableName { get; }
        public string? ExecutablePath { get; }
        public string Kind { get; }
        public long BaseTaskRows { get; }
        /// <summary>The running container or calling task that this one started in.</summary>
        public ActiveSpanStart? Enclosing { get; }
    }

    private sealed class MutableNodeStat
    {
        public string NodeId = string.Empty;
        public string? ParentNodeId;
        public string? ExecutableId;
        public string ExecutableName = string.Empty;
        public string? ExecutablePath;
        public string Kind = "Task";
        public string Status = "succeeded";
        public long MinStartMs = long.MaxValue;
        public long MaxEndMs;
        public long TotalDurationMs;
        public int ExecutionCount;
        public long RowsProcessed;
        public bool HasRows;
    }

    private readonly ExecutionEventBatcher batcher;
    private readonly Func<bool> isCancelled;
    private readonly Action<int>? onScriptProxyPid;
    private readonly long runStartTicks;
    private readonly int maxSpans;
    private readonly ConcurrentDictionary<string, ConcurrentStack<ActiveSpanStart>> activeSpans = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, bool> failedNodes = new(StringComparer.OrdinalIgnoreCase);
    /// <summary>The nodes with a reason in the log as an error, so that Varia's own lines about the failure are not further errors.</summary>
    private readonly ConcurrentDictionary<string, bool> reportedNodes = new(StringComparer.OrdinalIgnoreCase);
    private readonly PipelinePaths paths;
    private readonly ConcurrentDictionary<string, long> completedTapRows = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, long> cumulativePipelineRows = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, ConcurrentDictionary<string, long>> taskPathRows = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> suppressedTapComponents = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> suppressedUpstreamPaths = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, InjectedTapRecord> downstreamPathAliases = new(StringComparer.OrdinalIgnoreCase);
    /// <summary>The running Execute Package Tasks, oldest first, and whether the package that each one runs has started.</summary>
    private readonly List<(ActiveSpanStart Task, bool PackageStarted)> packageCalls = new();
    private readonly object perfGate = new();
    private readonly List<ExecutionSpanRecord> completedSpans = new();
    private readonly Dictionary<string, MutableNodeStat> nodeStats = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, int> iterationCounters = new(StringComparer.OrdinalIgnoreCase);
    private bool spansTruncated;
    private long totalSpanCount;
    private int errorCount;
    private int warningCount;

    public DtsEventsBridge(
        ExecutionEventBatcher batcher,
        Func<bool> isCancelled,
        Action<int>? onScriptProxyPid = null,
        long? runStartTicks = null,
        int maxSpans = MaxSpans,
        PipelinePaths? paths = null)
    {
        this.batcher = batcher ?? throw new ArgumentNullException(nameof(batcher));
        this.isCancelled = isCancelled ?? throw new ArgumentNullException(nameof(isCancelled));
        this.onScriptProxyPid = onScriptProxyPid;
        this.runStartTicks = runStartTicks ?? Stopwatch.GetTimestamp();
        this.maxSpans = Math.Max(1, Math.Min(MaxSpans, maxSpans));
        this.paths = paths ?? new PipelinePaths();
    }

    /// <summary>
    /// Registers tap-path aliases for spliced VariaTap_N components so OnPipelineRowsSent remaps
    /// Tap -&gt; Dest back to the original Source -&gt; Dest path and suppresses the duplicate Source -&gt; Tap hop.
    /// </summary>
    public void RegisterTapPathAliases(IReadOnlyList<InjectedTapRecord>? taps)
    {
        if (taps is null || taps.Count == 0) return;
        foreach (var tap in taps)
        {
            if (!string.IsNullOrWhiteSpace(tap.TapComponentName))
                suppressedTapComponents.Add(tap.TapComponentName.Trim());
            if (!string.IsNullOrWhiteSpace(tap.UpstreamPathId))
                suppressedUpstreamPaths.Add(tap.UpstreamPathId.Trim());
            if (!string.IsNullOrWhiteSpace(tap.UpstreamPathName))
                suppressedUpstreamPaths.Add(tap.UpstreamPathName.Trim());

            if (!string.IsNullOrWhiteSpace(tap.DownstreamPathId))
                downstreamPathAliases[tap.DownstreamPathId.Trim()] = tap;
            if (!string.IsNullOrWhiteSpace(tap.DownstreamPathName))
                downstreamPathAliases[tap.DownstreamPathName.Trim()] = tap;
            if (!string.IsNullOrWhiteSpace(tap.TapComponentName))
                downstreamPathAliases["src:" + tap.TapComponentName.Trim()] = tap;
        }
    }

    // A tap counts buffers even after sampling stops. It reports only at end of rowset,
    // and TotalRowsSeen already includes previous loop iterations.
    public void ReportCompletedTap(InjectedTapRecord tap, long totalRowsSeen)
    {
        if (isCancelled() || totalRowsSeen < 0) return;
        completedTapRows[tap.OriginalPathId] = totalRowsSeen;
        RecordTaskPathRows(tap.TaskId, null, null, tap.OriginalPathId, totalRowsSeen);
        batcher.EnqueueRowCount(tap.OriginalPathId, tap.OriginalPathName, tap.SourceComponentName, tap.DestComponentName, totalRowsSeen, active: false);
        batcher.EnqueueLog("rows", tap.DestComponentName ?? tap.OriginalPathName,
            $"{tap.SourceComponentName ?? "Source"} to {tap.DestComponentName ?? "Destination"}: {totalRowsSeen:N0} rows", rows: totalRowsSeen);
    }

    public int ErrorCount => Volatile.Read(ref errorCount);
    public int WarningCount => Volatile.Read(ref warningCount);

    public ExecutionPerfOutcome GetPerformanceOutcome()
    {
        // Flush any still-open active spans (e.g. cancelled/aborted runs or OnTaskFailed without OnPostExecute)
        // so aborted tasks are still represented in spans & nodeStats.
        var flushMs = ToElapsedMsSinceRunStart(Stopwatch.GetTimestamp());
        foreach (var kvp in activeSpans)
        {
            while (kvp.Value.TryPop(out var active))
            {
                var endedAtMs = Math.Max(flushMs, active.StartedAtMs);
                var durationMs = endedAtMs - active.StartedAtMs;
                var isFailed = IsNodeFailed(active.ExecutableId, active.ExecutablePath, active.ExecutableName)
                    || IsNodeFailed(active.NodeId, null, null);
                var flushStatus = isFailed ? "failed" : "cancelled";
                var currentRows = GetCurrentTaskRows(active.ExecutableId, active.ExecutablePath, active.ExecutableName);
                long? spanRows = null;
                if (currentRows > 0)
                {
                    var delta = currentRows - active.BaseTaskRows;
                    if (delta > 0) spanRows = delta;
                }
                RecordCompletedSpan(
                    nodeId: active.NodeId,
                    parentNodeId: active.ParentNodeId,
                    executableId: active.ExecutableId,
                    executableName: active.ExecutableName,
                    executablePath: active.ExecutablePath,
                    kind: active.Kind,
                    status: flushStatus,
                    startedAtMs: active.StartedAtMs,
                    endedAtMs: endedAtMs,
                    durationMs: durationMs,
                    rowsProcessed: spanRows,
                    rowsPerSec: ComputeRowsPerSec(spanRows, durationMs));
            }
        }

        lock (perfGate)
        {
            // Build an alias map (executablePath/refId, executableId, nodeId -> canonical nodeId)
            // so parentNodeId values derived from parentRefId resolve to the parent's canonical GUID nodeId.
            var aliasToNodeId = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            void RegisterAlias(string? raw, string canonical)
            {
                if (string.IsNullOrWhiteSpace(raw)) return;
                var trimmed = raw!.Trim();
                if (!aliasToNodeId.ContainsKey(trimmed)) aliasToNodeId[trimmed] = canonical;
                var stripped = trimmed.Trim('\\');
                if (stripped.Length > 0 && !aliasToNodeId.ContainsKey(stripped)) aliasToNodeId[stripped] = canonical;
            }
            foreach (var stat in nodeStats.Values)
            {
                RegisterAlias(stat.NodeId, stat.NodeId);
                RegisterAlias(stat.ExecutableId, stat.NodeId);
                RegisterAlias(stat.ExecutablePath, stat.NodeId);
            }
            foreach (var span in completedSpans)
            {
                RegisterAlias(span.NodeId, span.NodeId);
                RegisterAlias(span.ExecutableId, span.NodeId);
                RegisterAlias(span.ExecutablePath, span.NodeId);
            }
            string? ResolveParentNodeId(string? parentRaw, string selfNodeId)
            {
                if (string.IsNullOrWhiteSpace(parentRaw)) return null;
                var trimmed = parentRaw!.Trim();
                var stripped = trimmed.Trim('\\');
                var resolved = aliasToNodeId.TryGetValue(trimmed, out var direct)
                    ? direct
                    : (stripped.Length > 0 && aliasToNodeId.TryGetValue(stripped, out var byPath))
                        ? byPath
                        : trimmed;
                return string.Equals(resolved, selfNodeId, StringComparison.OrdinalIgnoreCase) ? null : resolved;
            }

            IReadOnlyList<ExecutionSpanRecord> spansCopy;
            if (completedSpans.Count == 0)
            {
                spansCopy = Array.Empty<ExecutionSpanRecord>();
            }
            else
            {
                var resolvedSpans = new List<ExecutionSpanRecord>(completedSpans.Count);
                foreach (var s in completedSpans)
                {
                    var resolvedParent = ResolveParentNodeId(s.ParentNodeId, s.NodeId);
                    if (string.Equals(resolvedParent, s.ParentNodeId, StringComparison.Ordinal))
                    {
                        resolvedSpans.Add(s);
                    }
                    else
                    {
                        resolvedSpans.Add(new ExecutionSpanRecord(
                            spanId: s.SpanId,
                            nodeId: s.NodeId,
                            parentNodeId: resolvedParent,
                            executableId: s.ExecutableId,
                            executableName: s.ExecutableName,
                            executablePath: s.ExecutablePath,
                            kind: s.Kind,
                            status: s.Status,
                            startedAtMs: s.StartedAtMs,
                            endedAtMs: s.EndedAtMs,
                            durationMs: s.DurationMs,
                            iterationIndex: s.IterationIndex,
                            rowsProcessed: s.RowsProcessed,
                            rowsPerSec: s.RowsPerSec));
                    }
                }
                spansCopy = resolvedSpans;
            }

            var statsList = new List<NodePerfStatRecord>(nodeStats.Count);
            foreach (var stat in nodeStats.Values)
            {
                long? rows = stat.HasRows ? stat.RowsProcessed : null;
                var rowsPerSec = ComputeRowsPerSec(rows, stat.TotalDurationMs);
                statsList.Add(new NodePerfStatRecord(
                    nodeId: stat.NodeId,
                    parentNodeId: ResolveParentNodeId(stat.ParentNodeId, stat.NodeId),
                    executableId: stat.ExecutableId,
                    executableName: stat.ExecutableName,
                    executablePath: stat.ExecutablePath,
                    kind: stat.Kind,
                    status: stat.Status,
                    minStartMs: stat.MinStartMs == long.MaxValue ? 0L : stat.MinStartMs,
                    maxEndMs: stat.MaxEndMs,
                    totalDurationMs: stat.TotalDurationMs,
                    executionCount: stat.ExecutionCount,
                    rowsProcessed: rows,
                    rowsPerSec: rowsPerSec));
            }
            statsList.Sort((a, b) =>
            {
                var cmp = a.MinStartMs.CompareTo(b.MinStartMs);
                return cmp != 0 ? cmp : string.Compare(a.NodeId, b.NodeId, StringComparison.OrdinalIgnoreCase);
            });

            return new ExecutionPerfOutcome(spansCopy, statsList, spansTruncated, totalSpanCount);
        }
    }

    public object? Invoke(string methodName, object?[] args)
    {
        switch (methodName)
        {
            case "OnQueryCancel":
                return isCancelled();

            case "OnPreExecute":
                HandlePreExecute(args);
                return null;

            case "OnPostExecute":
                HandlePostExecute(args);
                return null;

            case "OnTaskFailed":
                HandleTaskFailed(args);
                return null;

            case "OnError":
                HandleError(args);
                // Returning true tells ManagedDTS to cancel/abort execution immediately (ignoring
                // MaximumErrorCount / FailPackageOnFailure / OnError handlers); only return true when stopped.
                return isCancelled();

            case "OnWarning":
                HandleWarning(args);
                return null;

            case "OnInformation":
                HandleInformation(args);
                return null;

            case "OnProgress":
                HandleProgress(args);
                return null;

            case "OnCustomEvent":
                HandleCustomEvent(args);
                return null;

            case "OnExecStatusChanged":
            case "OnPreValidate":
            case "OnPostValidate":
            case "OnVariableValueChanged":
            case "OnBreakpointHit":
                PreserveFireAgain(args);
                return null;

            default:
                return null;
        }
    }

    private void HandlePreExecute(object?[] args)
    {
        PreserveFireAgain(args);
        var exec = args.Length > 0 ? args[0] : null;
        var (id, refId, name, parentId, parentRefId, kind, callsPackage) = ExtractExecutableMetadata(exec);
        var key = id ?? refId ?? name;
        if (string.IsNullOrWhiteSpace(key)) return;

        var startedAtMs = ToElapsedMsSinceRunStart(Stopwatch.GetTimestamp());
        // Clear any prior failure flag for this node so a subsequent succeeding loop iteration is not marked failed.
        ClearFailed(id, refId, name);
        foreach (var known in new[] { id, refId, name })
        {
            if (!string.IsNullOrWhiteSpace(known)) reportedNodes.TryRemove(known!.Trim(), out _);
        }
        var nodeId = Clip(key!.Trim(), ExecutionEventBatcher.MaxSourceChars);
        var parentNodeId = !string.IsNullOrWhiteSpace(parentId)
            ? Clip(parentId!.Trim(), ExecutionEventBatcher.MaxSourceChars)
            : !string.IsNullOrWhiteSpace(parentRefId)
                ? Clip(parentRefId!.Trim(), 4096)
                : null;
        ActiveSpanStart? enclosing = null;
        if (parentNodeId is not null)
        {
            if (activeSpans.TryGetValue(parentNodeId, out var parents)) parents.TryPeek(out enclosing);
        }
        else if (kind == "Package")
        {
            enclosing = ClaimCallingTask();
            parentNodeId = enclosing?.NodeId;
        }
        // A package that calls itself, or a copy that kept its ids, runs inside a node of the same id, and the two are one node
        // in the totals. It keeps the place of the outer one: under a node of its own it would be its own ancestor.
        for (var outer = enclosing; outer is not null; outer = outer.Enclosing)
        {
            if (!string.Equals(outer.NodeId, nodeId, StringComparison.OrdinalIgnoreCase)) continue;
            parentNodeId = outer.ParentNodeId;
            break;
        }
        var execName = Clip(string.IsNullOrWhiteSpace(name) ? nodeId : name!.Trim(), ExecutionEventBatcher.MaxSourceChars);
        var execPath = string.IsNullOrWhiteSpace(refId) ? null : Clip(refId!.Trim(), 4096);
        var baseRows = GetCurrentTaskRows(id, refId, name);

        var start = new ActiveSpanStart(
            startedAtMs: startedAtMs,
            nodeId: nodeId,
            parentNodeId: parentNodeId,
            executableId: string.IsNullOrWhiteSpace(id) ? null : Clip(id!.Trim(), ExecutionEventBatcher.MaxSourceChars),
            executableName: execName,
            executablePath: execPath,
            kind: kind,
            baseTaskRows: baseRows,
            enclosing: enclosing);
        activeSpans.GetOrAdd(key!, _ => new ConcurrentStack<ActiveSpanStart>()).Push(start);
        if (callsPackage)
        {
            lock (packageCalls) packageCalls.Add((start, false));
        }

        batcher.EnqueueNodeStatus(id, refId, name, "running", startedAtMs: startedAtMs, parentNodeId: parentNodeId, kind: kind);
        batcher.EnqueueLog("info", name ?? key!, $"Started '{name ?? key}'.");
    }

    /// <summary>
    /// The task that runs the package starting now, or null for the package of the run. SSIS does not name it, so of several
    /// calls at once it is the latest that has no package yet.
    /// </summary>
    private ActiveSpanStart? ClaimCallingTask()
    {
        lock (packageCalls)
        {
            var at = packageCalls.FindLastIndex(call => !call.PackageStarted);
            if (at < 0) return null;
            var task = packageCalls[at].Task;
            packageCalls[at] = (task, true);
            return task;
        }
    }

    private void HandlePostExecute(object?[] args)
    {
        PreserveFireAgain(args);
        var exec = args.Length > 0 ? args[0] : null;
        var (id, refId, name, parentId, parentRefId, kind, callsPackage) = ExtractExecutableMetadata(exec);
        var key = id ?? refId ?? name;
        if (string.IsNullOrWhiteSpace(key)) return;

        var rawEndedAtMs = ToElapsedMsSinceRunStart(Stopwatch.GetTimestamp());

        ActiveSpanStart? activeStart = null;
        if (activeSpans.TryGetValue(key!, out var stack) && stack.TryPop(out var popped))
        {
            activeStart = popped;
        }
        if (callsPackage)
        {
            lock (packageCalls) packageCalls.RemoveAll(call => ReferenceEquals(call.Task, activeStart));
        }

        // The duration comes from the rounded times: rounding it on its own could put the end after the next pass's start.
        var startedAtMs = activeStart?.StartedAtMs ?? rawEndedAtMs;
        var endedAtMs = Math.Max(rawEndedAtMs, startedAtMs);
        var durationMs = endedAtMs - startedAtMs;

        var failed = (id is not null && failedNodes.ContainsKey(id))
            || (refId is not null && failedNodes.ContainsKey(refId))
            || (name is not null && failedNodes.ContainsKey(name));

        var status = isCancelled() ? "cancelled" : FinalStatus(exec) ?? (failed ? "failed" : "succeeded");

        batcher.EnqueueLog(
            status == "failed" && !IsReported(id, refId, name) ? "error" : "info",
            name ?? key!,
            $"Finished '{name ?? key}' ({status}, {durationMs} ms).");

        var nodeId = activeStart?.NodeId ?? Clip(key!.Trim(), ExecutionEventBatcher.MaxSourceChars);
        var effectiveParent = activeStart?.ParentNodeId
            ?? (!string.IsNullOrWhiteSpace(parentId)
                ? Clip(parentId!.Trim(), ExecutionEventBatcher.MaxSourceChars)
                : !string.IsNullOrWhiteSpace(parentRefId)
                    ? Clip(parentRefId!.Trim(), 4096)
                    : null);
        var effectiveExecId = activeStart?.ExecutableId
            ?? (string.IsNullOrWhiteSpace(id) ? null : Clip(id!.Trim(), ExecutionEventBatcher.MaxSourceChars));
        var effectiveName = activeStart?.ExecutableName ?? Clip(string.IsNullOrWhiteSpace(name) ? nodeId : name!.Trim(), ExecutionEventBatcher.MaxSourceChars);
        var effectivePath = activeStart?.ExecutablePath ?? (string.IsNullOrWhiteSpace(refId) ? null : Clip(refId!.Trim(), 4096));
        var effectiveKind = activeStart?.Kind ?? kind;

        // Carry both startedAtMs and endedAtMs on terminal statuses so sub-50ms tasks whose
        // 'running' status was coalesced by ExecutionEventBatcher never lose their start timestamp.
        batcher.EnqueueNodeStatus(id, refId, name, status, durationMs, startedAtMs, endedAtMs, effectiveParent, effectiveKind);

        var currentTaskRows = GetCurrentTaskRows(id, refId, name);
        long? spanRows = null;
        if (currentTaskRows > 0)
        {
            var baseRows = activeStart?.BaseTaskRows ?? 0L;
            var delta = currentTaskRows - baseRows;
            if (delta > 0) spanRows = delta;
        }
        var spanRowsPerSec = ComputeRowsPerSec(spanRows, durationMs);

        RecordCompletedSpan(
            nodeId: nodeId,
            parentNodeId: effectiveParent,
            executableId: effectiveExecId,
            executableName: effectiveName,
            executablePath: effectivePath,
            kind: effectiveKind,
            status: status,
            startedAtMs: startedAtMs,
            endedAtMs: endedAtMs,
            durationMs: durationMs,
            rowsProcessed: spanRows,
            rowsPerSec: spanRowsPerSec);
    }

    // OnPostExecute sees the final result after ForceExecutionResult. A forced failure need not
    // raise OnTaskFailed, and a successful override can follow an error from the task's work.
    private static string? FinalStatus(object? executable)
    {
        try
        {
            var text = executable?.GetType().GetProperty("ExecutionResult")?.GetValue(executable)?.ToString();
            if (string.Equals(text, "Canceled", StringComparison.OrdinalIgnoreCase)
                || string.Equals(text, "Cancelled", StringComparison.OrdinalIgnoreCase)
                || text == "3")
                return "cancelled";
            return text switch
            {
                "Success" or "0" => "succeeded",
                "Failure" or "1" => "failed",
                _ => null // Completion carries no success/failure verdict. Use the observed events.
            };
        }
        catch (System.Reflection.TargetInvocationException) { return null; }
    }

    private void HandleTaskFailed(object?[] args)
    {
        var taskHost = args.Length > 0 ? args[0] : null;
        var (id, refId, name) = ExtractExecutableIdentity(taskHost);
        MarkFailed(id, refId, name);
        var key = id ?? refId ?? name;
        long? startedAtMs = null;
        long? endedAtMs = null;
        long? durationMs = null;
        ActiveSpanStart? active = null;
        if (!string.IsNullOrWhiteSpace(key))
        {
            var nowMs = ToElapsedMsSinceRunStart(Stopwatch.GetTimestamp());
            if (activeSpans.TryGetValue(key!, out var stack)) stack.TryPeek(out active);
            startedAtMs = active?.StartedAtMs ?? nowMs;
            endedAtMs = Math.Max(nowMs, startedAtMs.Value);
            durationMs = endedAtMs - startedAtMs;
        }
        batcher.EnqueueNodeStatus(id, refId, name, "failed", durationMs, startedAtMs, endedAtMs, active?.ParentNodeId, active?.Kind);
        var reported = IsReported(id, refId, name);
        MarkReported(key);
        batcher.EnqueueLog(reported ? "info" : "error", name ?? id ?? "Task", $"Task '{name ?? id ?? "Task"}' failed.");
    }

    private void HandleError(object?[] args)
    {
        Interlocked.Increment(ref errorCount);

        // Standard IDTSEvents.OnError(DtsObject source, int errorCode, string subComponent, string description, string helpFile, int helpContext, string idofInterfaceWithError)
        // Mock simplified OnError(string source, int code, string description) also supported!
        string sourceName;
        long? code = null;
        string description;

        if (args.Length >= 4)
        {
            var (id, refId, name) = ExtractExecutableIdentity(args[0]);
            sourceName = name ?? args[0]?.ToString() ?? "SSIS";
            code = TryToInt64(args[1]);
            var subComp = args[2]?.ToString();
            description = args[3]?.ToString() ?? string.Empty;
            if (!string.IsNullOrWhiteSpace(subComp) && !string.Equals(subComp, sourceName, StringComparison.OrdinalIgnoreCase))
                sourceName = $"{sourceName} ({subComp})";
            MarkFailed(id, refId, name ?? args[0]?.ToString());
            MarkReported(id ?? refId ?? name ?? args[0]?.ToString());
        }
        else if (args.Length == 3)
        {
            sourceName = args[0]?.ToString() ?? "SSIS";
            code = TryToInt64(args[1]);
            description = args[2]?.ToString() ?? string.Empty;
            MarkFailed(null, null, sourceName);
            MarkReported(sourceName);
        }
        else
        {
            sourceName = args.Length > 0 ? (args[0]?.ToString() ?? "SSIS") : "SSIS";
            description = args.Length > 1 ? (args[1]?.ToString() ?? string.Empty) : "Execution error.";
            MarkFailed(null, null, sourceName);
            MarkReported(sourceName);
        }

        batcher.EnqueueLog("error", sourceName, string.IsNullOrWhiteSpace(description) ? "Execution error." : description, code);
    }

    private void HandleWarning(object?[] args)
    {
        Interlocked.Increment(ref warningCount);
        var sourceName = ExtractSourceName(args.Length > 0 ? args[0] : null);
        var code = args.Length > 1 ? TryToInt64(args[1]) : null;
        var description = args.Length >= 4
            ? (args[3]?.ToString() ?? string.Empty)
            : args.Length >= 2
                ? (args[args.Length - 1]?.ToString() ?? string.Empty)
                : string.Empty;

        batcher.EnqueueLog("warning", sourceName, description, code);
    }

    private void HandleInformation(object?[] args)
    {
        if (args.Length is 8 or 3) args[args.Length - 1] = true;

        // Standard: OnInformation(string source, int informationCode, string subComponent, string description, string helpFile, int helpContext, string idofInterfaceWithError, ref bool fireAgain)
        // Mock: OnInformation(string source, string description, ref bool fireAgain)
        var sourceName = ExtractSourceName(args.Length > 0 ? args[0] : null);
        long? code = null;
        string description;
        if (args.Length >= 4)
        {
            code = TryToInt64(args[1]);
            var sub = args[2]?.ToString();
            description = args[3]?.ToString() ?? string.Empty;
            if (!string.IsNullOrWhiteSpace(sub) && !string.Equals(sub, sourceName, StringComparison.OrdinalIgnoreCase))
                sourceName = $"{sourceName} ({sub})";
        }
        else if (args.Length >= 2)
        {
            description = args[1]?.ToString() ?? string.Empty;
        }
        else
        {
            description = string.Empty;
        }

        // Check for Tier B .NET Script Proxy --wait-for-debugger announcement.
        TryDetectScriptProxyPid(description);

        // Only the pipeline's final component report supplies a total. Arbitrary
        // script messages containing "wrote ... rows" are ordinary log text.
        var match = code == RowsWrittenCode ? WroteRowsRegex.Match(description) : null;
        if (match is { Success: true } && long.TryParse(match.Groups["rows"].Value.Replace(",", string.Empty),
                NumberStyles.None, CultureInfo.InvariantCulture, out var rows) && rows <= MaxExactRows)
        {
            var component = match.Groups["comp"].Value;
            if (suppressedTapComponents.Contains(component)) return;
            var (id, refId, name) = ExtractExecutableIdentity(args[0]);
            var path = paths.ToDestination(id, refId, name, component);
            var key = "info:" + (id ?? refId ?? name) + ":" + component;
            var total = cumulativePipelineRows.AddOrUpdate(key, rows, (_, prior) => Math.Min(MaxExactRows + 1, prior + rows));
            if (total > MaxExactRows)
            {
                batcher.EnqueueLog("rows", component, description, code, rows);
                return;
            }
            RecordTaskPathRows(id, refId, name, key, total);
            if (path is not null && path.CanShowDestinationTotal(rows)
                && (!completedTapRows.TryGetValue(path.Id, out var observed) || observed < total))
                batcher.EnqueueRowCount(path.Id, path.Name, path.Source, component, total, active: false);
            batcher.EnqueueLog("rows", component, description, code, rows);
            return;
        }

        batcher.EnqueueLog("info", sourceName, description, code);
    }

    private void HandleProgress(object?[] args)
    {
        PreserveFireAgain(args);
        // Standard: OnProgress(TaskHost taskHost, string progressDescription, int percentComplete, int progressCountLow, int progressCountHigh, string subComponent, ref bool fireAgain)
        var sourceName = ExtractSourceName(args.Length > 0 ? args[0] : null, out var kind);
        var description = args.Length > 1 ? (args[1]?.ToString() ?? string.Empty) : string.Empty;
        var percent = args.Length > 2 ? TryToInt64(args[2]) : null;
        var low = args.Length > 3 ? TryToInt64(args[3]) ?? 0 : 0;
        var high = args.Length > 4 ? TryToInt64(args[4]) ?? 0 : 0;
        var sub = args.Length > 5 ? args[5]?.ToString() : null;

        // Progress counters are task-specific. Execute Process reports a high word of one even with no rows.
        var count = kind == "DataFlow" ? (high << 32) | (low & 0xFFFFFFFFL) : 0;
        var effectiveSource = !string.IsNullOrWhiteSpace(sub) ? $"{sourceName} ({sub})" : sourceName;
        var msg = percent.HasValue && percent.Value >= 0
            ? (string.IsNullOrWhiteSpace(description) ? $"{percent.Value}% complete" : $"{description} ({percent.Value}%)")
            : description;

        if (!string.IsNullOrWhiteSpace(msg))
            batcher.EnqueueLog("progress", effectiveSource, msg, rows: count > 0 ? count : null);
    }

    private void HandleCustomEvent(object?[] args)
    {
        PreserveFireAgain(args);
        // Standard: OnCustomEvent(TaskHost taskHost, string eventName, string eventText, ref object[] arguments, string subComponent, ref bool fireAgain)
        var sourceName = ExtractSourceName(args.Length > 0 ? args[0] : null);
        var eventName = args.Length > 1 ? (args[1]?.ToString() ?? string.Empty) : string.Empty;
        var eventText = args.Length > 2 ? (args[2]?.ToString() ?? string.Empty) : string.Empty;
        var eventArgs = args.Length > 3 ? args[3] as object[] : null;

        TryDetectScriptProxyPid(eventText);

        if (string.Equals(eventName, "OnPipelineRowsSent", StringComparison.OrdinalIgnoreCase))
        {
            if (args.Length == 6) args[5] = true;
            if (eventArgs is null) return;
            if (eventArgs.Length == 8)
            {
                // SSIS 17: path object, path ID, path name, component ID, component
                // name, input ID, input name, rows. Some hosts send just the first
                // buffer. It can contradict a total but can never establish one.
                if (eventArgs[2] is string nativePath && eventArgs[4] is string component
                    && eventArgs[6] is string input && TryToInt64(eventArgs[7]) is long count && count > 0)
                {
                    var (id, refId, name) = ExtractExecutableIdentity(args[0]);
                    paths.ToDestination(id, refId, name, component)?.ObserveBuffer(nativePath, input, count);
                }
                return;
            }
            // Existing seven-field adapters explicitly report every buffer:
            // [pathID, pathName, sourceID, sourceName, destID, destName, rowsSent].
            if (eventArgs.Length != 7 || TryToInt64(eventArgs[6]) is not long bufferRows || bufferRows < 0) return;
            var pathId = eventArgs[0]?.ToString();
            var pathName = eventArgs.Length > 1 ? eventArgs[1]?.ToString() : null;
            var srcName = eventArgs.Length > 3 ? eventArgs[3]?.ToString() : null;
            var dstName = eventArgs[5]?.ToString();

            // Suppress duplicate upstream Source -> VariaTap_N hop.
            if ((!string.IsNullOrWhiteSpace(dstName) && suppressedTapComponents.Contains(dstName!.Trim()))
                || (!string.IsNullOrWhiteSpace(pathId) && suppressedUpstreamPaths.Contains(pathId!.Trim()))
                || (!string.IsNullOrWhiteSpace(pathName) && suppressedUpstreamPaths.Contains(pathName!.Trim())))
            {
                return;
            }

            // Remap downstream VariaTap_N -> Dest hop back to the original Source -> Dest path identity.
            InjectedTapRecord? alias = null;
            if (!string.IsNullOrWhiteSpace(srcName) && downstreamPathAliases.TryGetValue("src:" + srcName!.Trim(), out var bySrc))
                alias = bySrc;
            else if (!string.IsNullOrWhiteSpace(pathId) && downstreamPathAliases.TryGetValue(pathId!.Trim(), out var byId))
                alias = byId;
            else if (!string.IsNullOrWhiteSpace(pathName) && downstreamPathAliases.TryGetValue(pathName!.Trim(), out var byName))
                alias = byName;

            if (alias is not null)
            {
                pathId = alias.OriginalPathId;
                pathName = alias.OriginalPathName;
                if (!string.IsNullOrWhiteSpace(alias.SourceComponentName))
                    srcName = alias.SourceComponentName;
                if (!string.IsNullOrWhiteSpace(alias.DestComponentName))
                    dstName = alias.DestComponentName;
            }

            var pathKey = !string.IsNullOrWhiteSpace(pathId)
                ? pathId!.Trim()
                : !string.IsNullOrWhiteSpace(pathName)
                    ? pathName!.Trim()
                    : $"{srcName?.Trim() ?? string.Empty}->{dstName?.Trim() ?? string.Empty}";
            var cumulativeRows = cumulativePipelineRows.AddOrUpdate(
                pathKey,
                bufferRows,
                (_, existing) => checked(existing + bufferRows));

            var (taskId, taskRefId, taskName) = ExtractExecutableIdentity(args.Length > 0 ? args[0] : null);
            RecordTaskPathRows(taskId, taskRefId, taskName, pathKey, cumulativeRows);

            batcher.EnqueueRowCount(pathId, pathName, srcName, dstName, cumulativeRows, active: true);
            batcher.EnqueueLog(
                "rows",
                string.IsNullOrWhiteSpace(pathName) ? sourceName : pathName!,
                $"{srcName ?? "Source"} to {dstName ?? "Destination"}: {cumulativeRows:N0} rows",
                rows: cumulativeRows);
            return;
        }

        if (string.Equals(eventName, "VariaScriptProxyDebuggerWait", StringComparison.OrdinalIgnoreCase))
        {
            if (eventArgs is not null && eventArgs.Length > 0 && TryToInt64(eventArgs[0]) is long pid && pid > 0 && pid <= int.MaxValue)
                onScriptProxyPid?.Invoke((int)pid);
            return;
        }

        if (!string.IsNullOrWhiteSpace(eventText))
            batcher.EnqueueLog("info", sourceName, string.IsNullOrWhiteSpace(eventName) ? eventText : $"[{eventName}] {eventText}");
    }

    private void TryDetectScriptProxyPid(string text)
    {
        if (onScriptProxyPid is null || string.IsNullOrEmpty(text)) return;
        if (text.IndexOf("debuggerWait", StringComparison.OrdinalIgnoreCase) < 0) return;
        var match = DebuggerWaitPidRegex.Match(text);
        if (match.Success && int.TryParse(match.Groups["pid"].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var pid) && pid > 0)
        {
            onScriptProxyPid(pid);
        }
    }

    private void MarkFailed(string? id, string? refId, string? name)
    {
        if (!string.IsNullOrWhiteSpace(id)) failedNodes[id!.Trim()] = true;
        if (!string.IsNullOrWhiteSpace(refId)) failedNodes[refId!.Trim()] = true;
        if (!string.IsNullOrWhiteSpace(name)) failedNodes[name!.Trim()] = true;
    }

    /// <summary>By name only where nothing better is known: two tasks in different containers can have one name.</summary>
    private void MarkReported(string? key)
    {
        if (!string.IsNullOrWhiteSpace(key)) reportedNodes[key!.Trim()] = true;
    }

    private bool IsReported(string? id, string? refId, string? name)
    {
        return (!string.IsNullOrWhiteSpace(id) && reportedNodes.ContainsKey(id!.Trim()))
            || (!string.IsNullOrWhiteSpace(refId) && reportedNodes.ContainsKey(refId!.Trim()))
            || (!string.IsNullOrWhiteSpace(name) && reportedNodes.ContainsKey(name!.Trim()));
    }

    private void ClearFailed(string? id, string? refId, string? name)
    {
        if (!string.IsNullOrWhiteSpace(id)) failedNodes.TryRemove(id!.Trim(), out _);
        if (!string.IsNullOrWhiteSpace(refId)) failedNodes.TryRemove(refId!.Trim(), out _);
        if (!string.IsNullOrWhiteSpace(name)) failedNodes.TryRemove(name!.Trim(), out _);
    }

    private bool IsNodeFailed(string? id, string? refId, string? name)
    {
        return (!string.IsNullOrWhiteSpace(id) && failedNodes.ContainsKey(id!.Trim()))
            || (!string.IsNullOrWhiteSpace(refId) && failedNodes.ContainsKey(refId!.Trim()))
            || (!string.IsNullOrWhiteSpace(name) && failedNodes.ContainsKey(name!.Trim()));
    }

    private long ToElapsedMsSinceRunStart(long ticks)
    {
        var delta = ticks - runStartTicks;
        if (delta <= 0) return 0L;
        return (long)Math.Round(delta * 1000.0 / Stopwatch.Frequency);
    }

    internal static double? ComputeRowsPerSec(long? rowsProcessed, long durationMs)
    {
        if (!rowsProcessed.HasValue || rowsProcessed.Value <= 0 || durationMs <= 0) return null;
        return Math.Round(rowsProcessed.Value * 1000.0 / durationMs, 2);
    }

    private void RecordTaskPathRows(string? taskId, string? taskRefId, string? taskName, string pathKey, long cumulativeRows)
    {
        if (cumulativeRows <= 0) return;
        void Put(string? rawTaskKey)
        {
            if (string.IsNullOrWhiteSpace(rawTaskKey)) return;
            var dict = taskPathRows.GetOrAdd(rawTaskKey!.Trim(), _ => new ConcurrentDictionary<string, long>(StringComparer.OrdinalIgnoreCase));
            dict.AddOrUpdate(pathKey, cumulativeRows, (_, prev) => Math.Max(prev, cumulativeRows));
        }
        Put(taskId);
        Put(taskRefId);
        Put(taskName);
    }

    private long GetCurrentTaskRows(string? taskId, string? taskRefId, string? taskName)
    {
        long MaxFor(string? rawTaskKey)
        {
            if (string.IsNullOrWhiteSpace(rawTaskKey)) return 0L;
            if (!taskPathRows.TryGetValue(rawTaskKey!.Trim(), out var dict) || dict.IsEmpty) return 0L;
            var max = 0L;
            foreach (var v in dict.Values)
            {
                if (v > max) max = v;
            }
            return max;
        }
        var m = MaxFor(taskId);
        if (m > 0) return m;
        m = MaxFor(taskRefId);
        if (m > 0) return m;
        return MaxFor(taskName);
    }

    private void RecordCompletedSpan(
        string nodeId,
        string? parentNodeId,
        string? executableId,
        string executableName,
        string? executablePath,
        string kind,
        string status,
        long startedAtMs,
        long endedAtMs,
        long durationMs,
        long? rowsProcessed,
        double? rowsPerSec)
    {
        lock (perfGate)
        {
            totalSpanCount++;
            iterationCounters.TryGetValue(nodeId, out var prevIter);
            var iteration = prevIter + 1;
            iterationCounters[nodeId] = iteration;

            if (completedSpans.Count < maxSpans)
            {
                completedSpans.Add(new ExecutionSpanRecord(
                    spanId: $"{nodeId}#{iteration}",
                    nodeId: nodeId,
                    parentNodeId: parentNodeId,
                    executableId: executableId,
                    executableName: executableName,
                    executablePath: executablePath,
                    kind: kind,
                    status: status,
                    startedAtMs: startedAtMs,
                    endedAtMs: endedAtMs,
                    durationMs: durationMs,
                    iterationIndex: iteration,
                    rowsProcessed: rowsProcessed,
                    rowsPerSec: rowsPerSec));
            }
            else
            {
                spansTruncated = true;
            }

            if (!nodeStats.TryGetValue(nodeId, out var agg))
            {
                if (nodeStats.Count >= MaxNodeStats) return;
                agg = new MutableNodeStat
                {
                    NodeId = nodeId,
                    ParentNodeId = parentNodeId,
                    ExecutableId = executableId,
                    ExecutableName = executableName,
                    ExecutablePath = executablePath,
                    Kind = kind,
                    Status = status,
                    MinStartMs = startedAtMs,
                    MaxEndMs = endedAtMs,
                    TotalDurationMs = durationMs,
                    ExecutionCount = 1,
                    RowsProcessed = rowsProcessed ?? 0L,
                    HasRows = rowsProcessed.HasValue
                };
                nodeStats[nodeId] = agg;
            }
            else
            {
                if (string.IsNullOrEmpty(agg.ParentNodeId) && !string.IsNullOrEmpty(parentNodeId))
                    agg.ParentNodeId = parentNodeId;
                if (string.IsNullOrEmpty(agg.ExecutableId) && !string.IsNullOrEmpty(executableId))
                    agg.ExecutableId = executableId;
                if (string.IsNullOrEmpty(agg.ExecutablePath) && !string.IsNullOrEmpty(executablePath))
                    agg.ExecutablePath = executablePath;
                if (startedAtMs < agg.MinStartMs) agg.MinStartMs = startedAtMs;
                if (endedAtMs > agg.MaxEndMs) agg.MaxEndMs = endedAtMs;
                agg.TotalDurationMs = checked(agg.TotalDurationMs + durationMs);
                agg.ExecutionCount++;
                agg.Status = MergeStatus(agg.Status, status);
                if (rowsProcessed.HasValue)
                {
                    agg.RowsProcessed = checked(agg.RowsProcessed + rowsProcessed.Value);
                    agg.HasRows = true;
                }
            }
        }
    }

    private static string MergeStatus(string current, string incoming)
    {
        if (current == "failed" || incoming == "failed") return "failed";
        if (current == "cancelled" || incoming == "cancelled") return "cancelled";
        return incoming;
    }

    private static (string? Id, string? RefId, string? Name, string? ParentId, string? ParentRefId, string Kind, bool CallsPackage) ExtractExecutableMetadata(object? exec)
    {
        if (exec is null) return (null, null, null, null, null, "Task", false);
        if (exec is string s) return (null, null, s, null, null, "Task", false);
        var t = exec.GetType();
        var id = t.GetProperty("ID")?.GetValue(exec)?.ToString()
            ?? t.GetProperty("DTSID")?.GetValue(exec)?.ToString();
        var refId = t.GetProperty("RefId")?.GetValue(exec)?.ToString()
            ?? t.GetProperty("PackagePath")?.GetValue(exec)?.ToString();
        var name = t.GetProperty("Name")?.GetValue(exec)?.ToString()
            ?? t.GetProperty("ObjectName")?.GetValue(exec)?.ToString();
        var creationName = t.GetProperty("CreationName")?.GetValue(exec)?.ToString();

        string? parentId = null;
        string? parentRefId = null;
        var parentObj = t.GetProperty("Parent")?.GetValue(exec);
        if (parentObj is not null)
        {
            var pt = parentObj.GetType();
            parentId = pt.GetProperty("ID")?.GetValue(parentObj)?.ToString()
                ?? pt.GetProperty("DTSID")?.GetValue(parentObj)?.ToString();
            parentRefId = pt.GetProperty("RefId")?.GetValue(parentObj)?.ToString()
                ?? pt.GetProperty("PackagePath")?.GetValue(parentObj)?.ToString();
        }
        if (string.IsNullOrWhiteSpace(parentRefId) && !string.IsNullOrWhiteSpace(refId))
        {
            var trimmedRef = refId!.Trim().TrimEnd('\\');
            var lastSlash = trimmedRef.LastIndexOf('\\');
            if (lastSlash > 0)
            {
                parentRefId = trimmedRef.Substring(0, lastSlash);
            }
        }

        var kind = InferExecutableKind(creationName, t.Name);
        var callsPackage = (creationName ?? t.Name).IndexOf("ExecutePackageTask", StringComparison.OrdinalIgnoreCase) >= 0;
        return (id, refId, name, parentId, parentRefId, kind, callsPackage);
    }

    private static string InferExecutableKind(string? creationName, string typeName)
    {
        var probe = !string.IsNullOrWhiteSpace(creationName) ? creationName! : typeName;
        if (probe.IndexOf("ForEachLoop", StringComparison.OrdinalIgnoreCase) >= 0
            || probe.IndexOf("STOCK:FOREACHLOOP", StringComparison.OrdinalIgnoreCase) >= 0)
            return "ForEachLoop";
        if (probe.IndexOf("ForLoop", StringComparison.OrdinalIgnoreCase) >= 0
            || probe.IndexOf("STOCK:FORLOOP", StringComparison.OrdinalIgnoreCase) >= 0)
            return "ForLoop";
        if (probe.IndexOf("Sequence", StringComparison.OrdinalIgnoreCase) >= 0
            || probe.IndexOf("STOCK:SEQUENCE", StringComparison.OrdinalIgnoreCase) >= 0)
            return "Sequence";
        if (probe.IndexOf("Pipeline", StringComparison.OrdinalIgnoreCase) >= 0
            || probe.IndexOf("DataFlow", StringComparison.OrdinalIgnoreCase) >= 0)
            return "DataFlow";
        if (probe.IndexOf("ExecuteSQL", StringComparison.OrdinalIgnoreCase) >= 0)
            return "ExecuteSql";
        if (probe.IndexOf("ScriptTask", StringComparison.OrdinalIgnoreCase) >= 0)
            return "ScriptTask";
        if (probe.IndexOf("ExecutePackageTask", StringComparison.OrdinalIgnoreCase) >= 0)
            return "ExecutePackage";
        if (string.Equals(typeName, "Package", StringComparison.OrdinalIgnoreCase)
            || probe.IndexOf("Microsoft.Package", StringComparison.OrdinalIgnoreCase) >= 0)
            return "Package";
        return "Task";
    }

    private static string Clip(string value, int maxChars)
    {
        if (string.IsNullOrEmpty(value)) return string.Empty;
        return value.Length <= maxChars ? value : value.Substring(0, maxChars);
    }

    private static (string? Id, string? RefId, string? Name) ExtractExecutableIdentity(object? exec)
    {
        var (id, refId, name, _, _, _, _) = ExtractExecutableMetadata(exec);
        return (id, refId, name);
    }

    private static string ExtractSourceName(object? source) => ExtractSourceName(source, out _);

    private static string ExtractSourceName(object? source, out string kind)
    {
        kind = "Task";
        if (source is null) return "SSIS";
        if (source is string s) return string.IsNullOrWhiteSpace(s) ? "SSIS" : s;
        var metadata = ExtractExecutableMetadata(source);
        kind = metadata.Kind;
        var name = metadata.Name;
        return string.IsNullOrWhiteSpace(name) ? (source.ToString() ?? "SSIS") : name!;
    }

    private static void PreserveFireAgain(object?[] args)
    {
        if (args.Length > 0 && args[args.Length - 1] is null)
            args[args.Length - 1] = true;
    }

    private static long? TryToInt64(object? value)
    {
        if (value is null) return null;
        if (value is long l) return l;
        if (value is int i) return i;
        if (value is uint u) return u;
        if (value is short s) return s;
        return long.TryParse(value.ToString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) ? parsed : null;
    }
}
