using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using Varia.Ssis.Core;

namespace Varia.Ssis.Engine.Telemetry;

/// <summary>
/// Performance span matching <c>Varia.SsisHost</c>'s <c>ExecutionSpanRecord</c> wire contract for
/// Live Heat Map and Parallel Container Gantt rendering.
/// </summary>
public sealed record ExecutionPerfSpan(
    string SpanId,
    string NodeId,
    string? ParentNodeId,
    string? ExecutableId,
    string ExecutableName,
    string? ExecutablePath,
    string Kind,
    string Status,
    long StartedAtMs,
    long EndedAtMs,
    long DurationMs,
    int IterationIndex,
    long? RowsProcessed = null,
    double? RowsPerSec = null,
    string? HostOrigin = null)
{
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
            ["iterationIndex"] = (long)IterationIndex,
        };
        if (!string.IsNullOrEmpty(ParentNodeId)) map["parentNodeId"] = ParentNodeId;
        if (!string.IsNullOrEmpty(ExecutableId)) map["executableId"] = ExecutableId;
        if (!string.IsNullOrEmpty(ExecutablePath)) map["executablePath"] = ExecutablePath;
        if (RowsProcessed.HasValue) map["rowsProcessed"] = RowsProcessed.Value;
        if (RowsPerSec.HasValue) map["rowsPerSec"] = RowsPerSec.Value;
        if (!string.IsNullOrEmpty(HostOrigin)) map["hostOrigin"] = HostOrigin;
        return map;
    }
}

/// <summary>
/// Aggregated per-node performance statistics matching <c>Varia.SsisHost</c>'s <c>NodePerfStatRecord</c> wire contract.
/// </summary>
public sealed record NodeStats(
    string NodeId,
    string? ParentNodeId,
    string? ExecutableId,
    string ExecutableName,
    string? ExecutablePath,
    string Kind,
    string Status,
    long MinStartMs,
    long MaxEndMs,
    long TotalDurationMs,
    int ExecutionCount,
    long? RowsProcessed = null,
    double? RowsPerSec = null,
    string? HostOrigin = null)
{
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
            ["executionCount"] = (long)ExecutionCount,
        };
        if (!string.IsNullOrEmpty(ParentNodeId)) map["parentNodeId"] = ParentNodeId;
        if (!string.IsNullOrEmpty(ExecutableId)) map["executableId"] = ExecutableId;
        if (!string.IsNullOrEmpty(ExecutablePath)) map["executablePath"] = ExecutablePath;
        if (RowsProcessed.HasValue) map["rowsProcessed"] = RowsProcessed.Value;
        if (RowsPerSec.HasValue) map["rowsPerSec"] = RowsPerSec.Value;
        if (!string.IsNullOrEmpty(HostOrigin)) map["hostOrigin"] = HostOrigin;
        return map;
    }
}

public sealed record ExecutionPerfOutcome(
    IReadOnlyList<ExecutionPerfSpan> Spans,
    IReadOnlyList<NodeStats> NodeStats,
    bool SpansTruncated,
    long TotalSpanCount)
{
    public static ExecutionPerfOutcome Empty { get; } = new([], [], false, 0);
}

public sealed record ExecutionEventEntry(
    long Seq,
    string Timestamp,
    string Level,
    string Source,
    string Message,
    long? Code = null,
    long? Rows = null,
    string? HostOrigin = null);

/// <summary>
/// One executable's new status. <paramref name="NodeId"/>, <paramref name="ParentNodeId"/> and <paramref name="Kind"/> are set
/// only for what runs inside a child package: its paths, and in a copied package its ids too, can equal the caller's.
/// </summary>
public sealed record ExecutionNodeStateUpdate(
    string? ExecutableId,
    string? RefId,
    string? Name,
    string Status,
    long? DurationMs = null,
    long? StartedAtMs = null,
    long? EndedAtMs = null,
    string? HostOrigin = null,
    string? NodeId = null,
    string? ParentNodeId = null,
    string? Kind = null)
{
    /// <summary>What tells this executable apart from the others of the run.</summary>
    public string Key => KeyOf(NodeId, ExecutableId, RefId, Name);

    internal static string KeyOf(string? nodeId, string? executableId, string? refId, string? name) =>
        (!string.IsNullOrWhiteSpace(nodeId) ? nodeId
            : !string.IsNullOrWhiteSpace(executableId) ? executableId
            : !string.IsNullOrWhiteSpace(refId) ? refId
            : name ?? string.Empty).Trim();
}

public sealed record PathRowCountItem(
    string? PathId,
    string? PathName,
    string? SourceName,
    string? DestName,
    long Rows,
    bool Active);

public sealed record DataViewerEventEnvelope(
    IReadOnlyDictionary<string, object?> Payload,
    bool Droppable,
    bool Sensitive,
    int SerializedByteSize);

/// <summary>
/// Structured callback interface matching <c>Varia.SsisHost</c> execution telemetry for Grouped Output,
/// Live Heat Map, Parallel Container Gantt, Live Path Row Counts, and Native Data Viewers.
/// </summary>
public interface ISsisExecutionTelemetrySink
{
    void OnEvent(ExecutionEventEntry entry);
    void OnNodeState(ExecutionNodeStateUpdate update);
    void OnPerfSpan(ExecutionPerfSpan span);
    void OnPathRowCount(PathRowCountItem item) { }
    void OnDataViewerEvent(DataViewerEventEnvelope envelope) { }
}

/// <summary>
/// Thread-safe, coalesce-safe telemetry collector with bounded span/stat retention and secret scrubbing.
/// </summary>
public sealed class SsisExecutionTelemetryCollector : ISsisExecutionTelemetrySink
{
    public const int MaxSpans = 2_000;
    public const int MaxNodeStats = 2_000;
    public const int MaxSecretsToScrub = 512;
    public const int MaxEvents = 5_000;
    public const int MaxNodeStates = 5_000;
    public const int MaxLatestNodeStates = 2_000;
    public const int MaxPathRowCounts = 2_000;
    public const int MaxSourceChars = 260;
    public const int MaxMessageChars = 2_048;

    private readonly object _gate = new();
    private readonly Stopwatch _clock;
    private readonly List<ExecutionEventEntry> _events = [];
    private readonly List<ExecutionNodeStateUpdate> _nodeStates = [];
    private readonly Dictionary<string, ExecutionNodeStateUpdate> _latestNodeStates = new(StringComparer.OrdinalIgnoreCase);
    private readonly List<ExecutionPerfSpan> _spans = [];
    private readonly Dictionary<string, MutableNodeStat> _nodeStats = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, PathRowCountItem> _pathRowCounts = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, int> _iterationCounts = new(StringComparer.OrdinalIgnoreCase);
    private readonly List<string> _secretsToScrub = [];
    private readonly ISsisExecutionTelemetrySink? _downstream;
    private readonly string? _childScope;
    private readonly string? _callerNodeId;

    private long _nextSeq;
    private long _totalSpanCount;
    private bool _spansTruncated;
    private bool _eventsTruncated;
    private bool _nodeStatesTruncated;
    private int _errorCount;
    private int _warningCount;

    public SsisExecutionTelemetryCollector(
        ISsisExecutionTelemetrySink? downstream = null,
        IEnumerable<string>? secretsToScrub = null,
        string? callingTaskNodeId = null,
        string? childPackageId = null)
    {
        _downstream = downstream;
        // A child package reports into its parent's collector, so its times count from the start of the whole run.
        _clock = (downstream as SsisExecutionTelemetryCollector)?._clock ?? Stopwatch.StartNew();
        if (downstream is SsisExecutionTelemetryCollector caller && !string.IsNullOrWhiteSpace(callingTaskNodeId))
        {
            // Every call of the same package by the same task gets the same ids, so the passes of a loop add up in one row.
            _callerNodeId = caller.RunNodeId(callingTaskNodeId);
            var call = SHA256.HashData(Encoding.UTF8.GetBytes($"{_callerNodeId}\n{childPackageId}"));
            _childScope = $"child-{Convert.ToHexString(call, 0, 8)}\\";
        }
        if (secretsToScrub is not null)
        {
            foreach (var s in secretsToScrub)
            {
                AddSecretLocked(s);
            }
        }
    }

    /// <summary>Whether this collects for a package that a task of another package runs.</summary>
    internal bool IsChildPackage => _childScope is not null;

    /// <summary>The id in the whole run of a node of this collector's package.</summary>
    private string RunNodeId(string nodeId) => _childScope + nodeId.Trim();

    public long ElapsedMs => _clock.ElapsedMilliseconds;
    public int ErrorCount { get { lock (_gate) return _errorCount; } }
    public int WarningCount { get { lock (_gate) return _warningCount; } }
    public bool EventsTruncated { get { lock (_gate) return _eventsTruncated; } }
    public bool NodeStatesTruncated { get { lock (_gate) return _nodeStatesTruncated; } }

    public void RegisterSecret(string? secret)
    {
        if (string.IsNullOrEmpty(secret) || secret.Length < 3) return;
        lock (_gate)
        {
            AddSecretLocked(secret);
        }
    }

    private void AddSecretLocked(string? secret)
    {
        if (string.IsNullOrEmpty(secret) || secret.Length < 3) return;
        if (_secretsToScrub.Any(existing => string.Equals(existing, secret, StringComparison.Ordinal)))
        {
            return;
        }
        if (_secretsToScrub.Count >= MaxSecretsToScrub)
        {
            return;
        }
        // Keep _secretsToScrub sorted by descending length so longer secrets always scrub before shorter substrings.
        var insertAt = 0;
        while (insertAt < _secretsToScrub.Count && _secretsToScrub[insertAt].Length >= secret.Length)
        {
            insertAt++;
        }
        _secretsToScrub.Insert(insertAt, secret);
    }

    public ExecutionEventEntry EmitLog(string level, string source, string message, long? code = null, long? rows = null, string? hostOrigin = null)
    {
        ExecutionEventEntry entry;
        lock (_gate)
        {
            if (level == "error") _errorCount++;
            else if (level == "warning") _warningCount++;

            entry = new ExecutionEventEntry(
                Seq: ++_nextSeq,
                Timestamp: DateTime.UtcNow.ToString("O"),
                Level: level,
                Source: Clip(ScrubLocked(source), MaxSourceChars),
                Message: Clip(ScrubLocked(message), MaxMessageChars),
                Code: code,
                Rows: rows,
                HostOrigin: string.IsNullOrWhiteSpace(hostOrigin) ? null : Clip(hostOrigin!, 160));
            if (_events.Count < MaxEvents)
            {
                _events.Add(entry);
            }
            else
            {
                _eventsTruncated = true;
            }
        }

        _downstream?.OnEvent(entry);
        return entry;
    }

    public ExecutionNodeStateUpdate RecordNodeState(
        string? executableId,
        string? refId,
        string? name,
        string status,
        long? durationMs = null,
        long? startedAtMs = null,
        long? endedAtMs = null,
        string? hostOrigin = null,
        string? nodeId = null,
        string? parentNodeId = null,
        string? kind = null)
    {
        var runNodeId = _childScope is null || string.IsNullOrWhiteSpace(nodeId) ? null : RunNodeId(nodeId!);
        var key = ExecutionNodeStateUpdate.KeyOf(runNodeId, executableId, refId, name);

        ExecutionNodeStateUpdate update;
        lock (_gate)
        {
            var effectiveStart = startedAtMs;
            if (!effectiveStart.HasValue
                && key.Length > 0
                && _latestNodeStates.TryGetValue(key, out var existing)
                && string.Equals(existing.Status, "running", StringComparison.OrdinalIgnoreCase)
                && existing.StartedAtMs.HasValue)
            {
                effectiveStart = existing.StartedAtMs;
            }
            var effectiveEnd = endedAtMs;
            if (effectiveStart.HasValue && effectiveEnd.HasValue && effectiveEnd.Value < effectiveStart.Value)
            {
                effectiveEnd = effectiveStart.Value;
            }

            update = new ExecutionNodeStateUpdate(
                ExecutableId: string.IsNullOrWhiteSpace(executableId) ? null : Clip(executableId!, MaxSourceChars),
                RefId: string.IsNullOrWhiteSpace(refId) ? null : Clip(refId!, 1024),
                Name: string.IsNullOrWhiteSpace(name) ? null : Clip(name!, MaxSourceChars),
                Status: status,
                DurationMs: durationMs,
                StartedAtMs: effectiveStart,
                EndedAtMs: effectiveEnd,
                HostOrigin: string.IsNullOrWhiteSpace(hostOrigin) ? null : Clip(hostOrigin!, 160),
                NodeId: runNodeId,
                ParentNodeId: runNodeId is null ? null : parentNodeId is null ? _callerNodeId : RunNodeId(parentNodeId),
                Kind: runNodeId is null ? null : kind);

            if (_nodeStates.Count < MaxNodeStates)
            {
                _nodeStates.Add(update);
            }
            else
            {
                _nodeStatesTruncated = true;
            }
            if (key.Length > 0 && (_latestNodeStates.ContainsKey(key) || _latestNodeStates.Count < MaxLatestNodeStates))
            {
                _latestNodeStates[key] = update;
            }
        }

        _downstream?.OnNodeState(update);
        return update;
    }

    public ExecutionPerfSpan RecordSpan(
        string nodeId,
        string? parentNodeId,
        string? executableId,
        string executableName,
        string? executablePath,
        string kind,
        string status,
        long startedAtMs,
        long endedAtMs,
        long? rowsProcessed = null,
        string? hostOrigin = null)
    {
        if (_childScope is not null)
        {
            nodeId = RunNodeId(nodeId);
            parentNodeId = parentNodeId is null ? _callerNodeId : RunNodeId(parentNodeId);
            // The path is one in the child package. In the run it would point at the caller's executable of the same path.
            executablePath = null;
        }
        var safeEnd = Math.Max(startedAtMs, endedAtMs);
        var durationMs = safeEnd - startedAtMs;
        double? rowsPerSec = rowsProcessed.HasValue && durationMs > 0
            ? Math.Round(rowsProcessed.Value * 1000.0 / durationMs, 2)
            : null;
        var clippedOrigin = string.IsNullOrWhiteSpace(hostOrigin) ? null : Clip(hostOrigin!, 160);

        ExecutionPerfSpan span;
        lock (_gate)
        {
            _iterationCounts.TryGetValue(nodeId, out var prevIter);
            var iter = prevIter + 1;
            if (_iterationCounts.ContainsKey(nodeId) || _iterationCounts.Count < MaxNodeStats)
            {
                _iterationCounts[nodeId] = iter;
            }
            _totalSpanCount++;

            var spanIdBase = nodeId.Length <= MaxSourceChars ? nodeId : nodeId[..MaxSourceChars];
            span = new ExecutionPerfSpan(
                SpanId: $"{spanIdBase}#{iter}",
                NodeId: nodeId,
                ParentNodeId: parentNodeId,
                ExecutableId: executableId,
                ExecutableName: Clip(executableName, MaxSourceChars),
                ExecutablePath: executablePath is null ? null : Clip(executablePath, 1024),
                Kind: kind,
                Status: status,
                StartedAtMs: startedAtMs,
                EndedAtMs: safeEnd,
                DurationMs: durationMs,
                IterationIndex: iter,
                RowsProcessed: rowsProcessed,
                RowsPerSec: rowsPerSec,
                HostOrigin: clippedOrigin);

            if (_spans.Count < MaxSpans)
            {
                _spans.Add(span);
            }
            else
            {
                _spansTruncated = true;
            }

            if (_nodeStats.TryGetValue(nodeId, out var stat))
            {
                stat.MinStartMs = Math.Min(stat.MinStartMs, startedAtMs);
                stat.MaxEndMs = Math.Max(stat.MaxEndMs, safeEnd);
                stat.TotalDurationMs += durationMs;
                stat.ExecutionCount++;
                stat.Status = CombineStatus(stat.Status, status);
                if (!string.IsNullOrEmpty(clippedOrigin)) stat.HostOrigin = clippedOrigin;
                if (rowsProcessed.HasValue)
                {
                    stat.RowsProcessed += rowsProcessed.Value;
                    stat.HasRows = true;
                }
            }
            else if (_nodeStats.Count < MaxNodeStats)
            {
                _nodeStats[nodeId] = new MutableNodeStat
                {
                    NodeId = nodeId,
                    ParentNodeId = parentNodeId,
                    ExecutableId = executableId,
                    ExecutableName = span.ExecutableName,
                    ExecutablePath = span.ExecutablePath,
                    Kind = kind,
                    Status = status,
                    MinStartMs = startedAtMs,
                    MaxEndMs = safeEnd,
                    TotalDurationMs = durationMs,
                    ExecutionCount = 1,
                    RowsProcessed = rowsProcessed ?? 0,
                    HasRows = rowsProcessed.HasValue,
                    HostOrigin = clippedOrigin,
                };
            }
        }

        _downstream?.OnPerfSpan(span);
        return span;
    }

    public IReadOnlyList<ExecutionEventEntry> GetEventsSnapshot()
    {
        lock (_gate) return [.. _events];
    }

    public IReadOnlyList<ExecutionNodeStateUpdate> GetNodeStatesSnapshot()
    {
        lock (_gate) return [.. _nodeStates];
    }

    public IReadOnlyDictionary<string, ExecutionNodeStateUpdate> GetCoalescedNodeStatesSnapshot()
    {
        lock (_gate) return new Dictionary<string, ExecutionNodeStateUpdate>(_latestNodeStates, StringComparer.OrdinalIgnoreCase);
    }

    public PathRowCountItem RecordPathRowCount(
        string? pathId,
        string? pathName,
        string? sourceName,
        string? destName,
        long rows,
        bool active)
    {
        var key = !string.IsNullOrWhiteSpace(pathId)
            ? pathId!.Trim()
            : (!string.IsNullOrWhiteSpace(sourceName) || !string.IsNullOrWhiteSpace(destName))
                ? $"{sourceName?.Trim()}->{destName?.Trim()}"
                : (pathName ?? string.Empty).Trim();

        PathRowCountItem item;
        lock (_gate)
        {
            var effectiveRows = rows < 0 ? 0L : rows;
            if (key.Length > 0 && _pathRowCounts.TryGetValue(key, out var existing) && existing.Rows > effectiveRows)
            {
                effectiveRows = existing.Rows;
            }
            item = new PathRowCountItem(
                PathId: string.IsNullOrWhiteSpace(pathId) ? null : Clip(pathId!, MaxSourceChars),
                PathName: string.IsNullOrWhiteSpace(pathName) ? null : Clip(pathName!, MaxSourceChars),
                SourceName: string.IsNullOrWhiteSpace(sourceName) ? null : Clip(sourceName!, MaxSourceChars),
                DestName: string.IsNullOrWhiteSpace(destName) ? null : Clip(destName!, MaxSourceChars),
                Rows: effectiveRows,
                Active: active);
            if (key.Length > 0 && (_pathRowCounts.ContainsKey(key) || _pathRowCounts.Count < MaxPathRowCounts))
            {
                _pathRowCounts[key] = item;
            }
        }

        _downstream?.OnPathRowCount(item);
        return item;
    }

    public IReadOnlyDictionary<string, PathRowCountItem> GetPathRowCountsSnapshot()
    {
        lock (_gate) return new Dictionary<string, PathRowCountItem>(_pathRowCounts, StringComparer.OrdinalIgnoreCase);
    }

    public void EmitDataViewerEvent(DataViewerEventEnvelope envelope)
    {
        ArgumentNullException.ThrowIfNull(envelope);
        _downstream?.OnDataViewerEvent(envelope);
    }

    public ExecutionPerfOutcome BuildPerfOutcome()
    {
        lock (_gate)
        {
            var stats = new List<NodeStats>(_nodeStats.Count);
            foreach (var s in _nodeStats.Values)
            {
                double? rps = s.HasRows && s.TotalDurationMs > 0
                    ? Math.Round(s.RowsProcessed * 1000.0 / s.TotalDurationMs, 2)
                    : null;
                stats.Add(new NodeStats(
                    s.NodeId,
                    s.ParentNodeId,
                    s.ExecutableId,
                    s.ExecutableName,
                    s.ExecutablePath,
                    s.Kind,
                    s.Status,
                    s.MinStartMs == long.MaxValue ? 0 : s.MinStartMs,
                    s.MaxEndMs,
                    s.TotalDurationMs,
                    s.ExecutionCount,
                    s.HasRows ? s.RowsProcessed : null,
                    rps,
                    s.HostOrigin));
            }
            return new ExecutionPerfOutcome([.. _spans], stats, _spansTruncated, _totalSpanCount);
        }
    }

    void ISsisExecutionTelemetrySink.OnEvent(ExecutionEventEntry entry)
    {
        ExecutionEventEntry normalized;
        lock (_gate)
        {
            if (entry.Level == "error") _errorCount++;
            else if (entry.Level == "warning") _warningCount++;

            normalized = entry with
            {
                Seq = ++_nextSeq,
                Source = Clip(ScrubLocked(entry.Source), MaxSourceChars),
                Message = Clip(ScrubLocked(entry.Message), MaxMessageChars),
            };
            if (_events.Count < MaxEvents)
            {
                _events.Add(normalized);
            }
            else
            {
                _eventsTruncated = true;
            }
        }
        _downstream?.OnEvent(normalized);
    }

    void ISsisExecutionTelemetrySink.OnNodeState(ExecutionNodeStateUpdate update)
    {
        var key = update.Key;

        lock (_gate)
        {
            if (_nodeStates.Count < MaxNodeStates)
            {
                _nodeStates.Add(update);
            }
            else
            {
                _nodeStatesTruncated = true;
            }
            if (key.Length > 0 && (_latestNodeStates.ContainsKey(key) || _latestNodeStates.Count < MaxLatestNodeStates))
            {
                _latestNodeStates[key] = update;
            }
        }
        _downstream?.OnNodeState(update);
    }

    void ISsisExecutionTelemetrySink.OnPathRowCount(PathRowCountItem item)
    {
        RecordPathRowCount(item.PathId, item.PathName, item.SourceName, item.DestName, item.Rows, item.Active);
    }

    void ISsisExecutionTelemetrySink.OnDataViewerEvent(DataViewerEventEnvelope envelope)
    {
        EmitDataViewerEvent(envelope);
    }

    void ISsisExecutionTelemetrySink.OnPerfSpan(ExecutionPerfSpan span)
    {
        lock (_gate)
        {
            _totalSpanCount++;
            if (_spans.Count < MaxSpans) _spans.Add(span);
            else _spansTruncated = true;

            if (_nodeStats.TryGetValue(span.NodeId, out var stat))
            {
                stat.MinStartMs = Math.Min(stat.MinStartMs, span.StartedAtMs);
                stat.MaxEndMs = Math.Max(stat.MaxEndMs, span.EndedAtMs);
                stat.TotalDurationMs += span.DurationMs;
                stat.ExecutionCount++;
                stat.Status = CombineStatus(stat.Status, span.Status);
                if (!string.IsNullOrEmpty(span.HostOrigin)) stat.HostOrigin = span.HostOrigin;
                if (span.RowsProcessed.HasValue)
                {
                    stat.RowsProcessed += span.RowsProcessed.Value;
                    stat.HasRows = true;
                }
            }
            else if (_nodeStats.Count < MaxNodeStats)
            {
                _nodeStats[span.NodeId] = new MutableNodeStat
                {
                    NodeId = span.NodeId,
                    ParentNodeId = span.ParentNodeId,
                    ExecutableId = span.ExecutableId,
                    ExecutableName = span.ExecutableName,
                    ExecutablePath = span.ExecutablePath,
                    Kind = span.Kind,
                    Status = span.Status,
                    MinStartMs = span.StartedAtMs,
                    MaxEndMs = span.EndedAtMs,
                    TotalDurationMs = span.DurationMs,
                    ExecutionCount = 1,
                    RowsProcessed = span.RowsProcessed ?? 0,
                    HasRows = span.RowsProcessed.HasValue,
                    HostOrigin = span.HostOrigin,
                };
            }
        }
        _downstream?.OnPerfSpan(span);
    }

    private string ScrubLocked(string text)
    {
        if (string.IsNullOrEmpty(text)) return string.Empty;
        var scrubbed = ConnectionStringSanitizer.StripSensitiveKeys(text);
        foreach (var secret in _secretsToScrub)
        {
            if (scrubbed.Contains(secret, StringComparison.Ordinal))
            {
                scrubbed = scrubbed.Replace(secret, "[REDACTED]", StringComparison.Ordinal);
            }
        }
        return scrubbed;
    }

    private static string CombineStatus(string previous, string incoming)
    {
        if (previous == "failed" || incoming == "failed") return "failed";
        if (previous == "cancelled" || incoming == "cancelled") return "cancelled";
        return incoming;
    }

    private static string Clip(string value, int maxChars) =>
        string.IsNullOrEmpty(value)
            ? string.Empty
            : value.Length <= maxChars ? value : value[..maxChars];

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
        public string? HostOrigin;
    }
}
