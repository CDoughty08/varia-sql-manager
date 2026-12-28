using Varia.Ssis.Engine.Telemetry;

namespace Varia.Ssis.Runner;

/// <summary>
/// Bounded coalescing event batcher bridging <see cref="ISsisExecutionTelemetrySink"/> from
/// <c>Varia.Ssis.Engine</c> into exact <c>Varia.SsisHost</c> Protocol v2 <c>EVENT</c> frames
/// (<c>execution.nodeStatus</c>, <c>execution.rowCounts</c>, <c>execution.log</c>, and
/// wire-zeroed <c>execution.viewerMeta</c>/<c>viewerBatch</c>/<c>viewerStatus</c>).
/// </summary>
public sealed class RunnerEventBatcher : ISsisExecutionTelemetrySink, IDisposable
{
    public const int DefaultMaxQueueItems = 512;
    public const int DefaultMaxBatchLogs = 32;
    public const int DefaultFlushIntervalMs = 50;
    public const int MaxUpdatesPerEvent = 512;
    public const int MaxSourceChars = 260;
    public const int MaxMessageChars = 2048;

    private readonly string _runId;
    private readonly Action<object, bool, bool> _emit;
    private readonly string[] _secretsToScrub;
    private readonly int _maxQueueItems;
    private readonly int _maxBatchLogs;
    private readonly object _gate = new();
    private readonly object _emitGate = new();
    private readonly Queue<ExecutionEventEntry> _logQueue = new();
    private readonly Dictionary<string, ExecutionNodeStateUpdate> _pendingStatuses = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, ExecutionNodeStateUpdate> _pendingClosures = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, PathRowCountItem> _pendingRowCounts = new(StringComparer.OrdinalIgnoreCase);
    private readonly Timer? _timer;

    private long _nextSeq;
    private long _droppedCount;
    private bool _disposed;

    public RunnerEventBatcher(
        string runId,
        Action<object, bool, bool> emit,
        string[]? secretsToScrub = null,
        int maxQueueItems = DefaultMaxQueueItems,
        int maxBatchLogs = DefaultMaxBatchLogs,
        int flushIntervalMs = DefaultFlushIntervalMs)
    {
        _runId = runId ?? throw new ArgumentNullException(nameof(runId));
        _emit = emit ?? throw new ArgumentNullException(nameof(emit));
        _secretsToScrub = secretsToScrub ?? [];
        _maxQueueItems = Math.Max(8, maxQueueItems);
        _maxBatchLogs = Math.Clamp(maxBatchLogs, 1, 128);
        if (flushIntervalMs > 0)
        {
            _timer = new Timer(_ =>
            {
                try { Flush(essential: false); } catch { }
            }, null, flushIntervalMs, flushIntervalMs);
        }
    }

    public long DroppedCount
    {
        get { lock (_gate) return _droppedCount; }
    }

    public void OnEvent(ExecutionEventEntry entry)
    {
        var shouldFlushNow = false;
        lock (_gate)
        {
            if (_disposed) return;

            var scrubbedSource = Clip(RunnerSecretScrubber.Scrub(entry.Source, _secretsToScrub), MaxSourceChars);
            var scrubbedMsg = Clip(RunnerSecretScrubber.Scrub(entry.Message, _secretsToScrub), MaxMessageChars);
            var isHighPriority = entry.Level is "error" or "warning";

            if (_logQueue.Count >= _maxQueueItems)
            {
                if (!isHighPriority)
                {
                    _droppedCount++;
                    return;
                }
                _logQueue.Dequeue();
                _droppedCount++;
            }

            var normalized = entry with
            {
                Seq = ++_nextSeq,
                Level = NormalizeLogLevel(entry.Level),
                Source = scrubbedSource,
                Message = scrubbedMsg,
            };
            _logQueue.Enqueue(normalized);
            if (_logQueue.Count >= _maxBatchLogs) shouldFlushNow = true;
        }

        if (shouldFlushNow) Flush(essential: false);
    }

    public void OnNodeState(ExecutionNodeStateUpdate update)
    {
        var key = update.Key;
        if (string.IsNullOrEmpty(key)) return;

        lock (_gate)
        {
            if (_disposed) return;
            var hadExisting = _pendingStatuses.TryGetValue(key, out var existing);
            var effectiveStart = update.StartedAtMs;
            if (!effectiveStart.HasValue
                && hadExisting
                && string.Equals(existing!.Status, "running", StringComparison.OrdinalIgnoreCase)
                && existing.StartedAtMs.HasValue)
            {
                effectiveStart = existing.StartedAtMs;
            }
            var effectiveEnd = update.EndedAtMs;
            if (effectiveStart.HasValue && effectiveEnd.HasValue && effectiveEnd.Value < effectiveStart.Value)
            {
                effectiveEnd = effectiveStart.Value;
            }
            if (hadExisting
                && IsTerminalNodeStatus(existing!.Status)
                && !_pendingClosures.ContainsKey(key)
                && (!IsTerminalNodeStatus(update.Status)
                    || !effectiveStart.HasValue
                    || !existing.StartedAtMs.HasValue
                    || effectiveStart.Value != existing.StartedAtMs.Value))
            {
                _pendingClosures[key] = existing;
            }
            _pendingStatuses[key] = new ExecutionNodeStateUpdate(
                ExecutableId: string.IsNullOrWhiteSpace(update.ExecutableId) ? null : Clip(update.ExecutableId!, MaxSourceChars),
                RefId: string.IsNullOrWhiteSpace(update.RefId) ? null : Clip(update.RefId!, 4096),
                Name: string.IsNullOrWhiteSpace(update.Name) ? null : Clip(update.Name!, MaxSourceChars),
                Status: update.Status,
                DurationMs: update.DurationMs,
                StartedAtMs: effectiveStart,
                EndedAtMs: effectiveEnd,
                HostOrigin: string.IsNullOrWhiteSpace(update.HostOrigin) ? null : Clip(update.HostOrigin!, 160),
                NodeId: update.NodeId is null ? null : Clip(update.NodeId, 4096),
                ParentNodeId: update.ParentNodeId is null ? null : Clip(update.ParentNodeId, 4096),
                Kind: update.Kind);
        }
    }

    public void OnPerfSpan(ExecutionPerfSpan span)
    {
        // Spans are collected by SsisExecutionTelemetryCollector and returned in the final exec.run outcome.
    }

    public void OnPathRowCount(PathRowCountItem item)
    {
        var key = !string.IsNullOrWhiteSpace(item.PathId)
            ? item.PathId!.Trim()
            : (!string.IsNullOrWhiteSpace(item.SourceName) || !string.IsNullOrWhiteSpace(item.DestName))
                ? $"{item.SourceName?.Trim()}->{item.DestName?.Trim()}"
                : (item.PathName ?? string.Empty).Trim();
        if (string.IsNullOrEmpty(key)) return;

        lock (_gate)
        {
            if (_disposed) return;
            var effectiveRows = Math.Max(0L, item.Rows);
            _pendingRowCounts[key] = new PathRowCountItem(
                PathId: string.IsNullOrWhiteSpace(item.PathId) ? null : Clip(item.PathId!, MaxSourceChars),
                PathName: string.IsNullOrWhiteSpace(item.PathName) ? null : Clip(item.PathName!, MaxSourceChars),
                SourceName: string.IsNullOrWhiteSpace(item.SourceName) ? null : Clip(item.SourceName!, MaxSourceChars),
                DestName: string.IsNullOrWhiteSpace(item.DestName) ? null : Clip(item.DestName!, MaxSourceChars),
                Rows: effectiveRows,
                Active: item.Active);
        }
    }

    public void OnDataViewerEvent(DataViewerEventEnvelope envelope)
    {
        lock (_emitGate)
        {
            lock (_gate)
            {
                if (_disposed) return;
            }
            _emit(envelope.Payload, envelope.Droppable, envelope.Sensitive);
        }
    }

    public void Flush(bool essential)
    {
        lock (_emitGate)
        {
            FlushUnderEmitGate(essential, allowWhenFinalizing: false);
        }
    }

    private bool FlushUnderEmitGate(bool essential, bool allowWhenFinalizing)
    {
        List<ExecutionNodeStateUpdate>? statuses = null;
        List<PathRowCountItem>? rowCounts = null;
        List<ExecutionEventEntry>? logs = null;
        long currentDropped;

        lock (_gate)
        {
            if (_disposed && !allowWhenFinalizing) return false;
            if (_pendingStatuses.Count > 0)
            {
                statuses = new List<ExecutionNodeStateUpdate>(_pendingStatuses.Count + _pendingClosures.Count);
                foreach (var pair in _pendingStatuses)
                {
                    if (_pendingClosures.TryGetValue(pair.Key, out var closure))
                    {
                        statuses.Add(closure);
                    }
                    statuses.Add(pair.Value);
                }
                _pendingStatuses.Clear();
                _pendingClosures.Clear();
            }
            if (_pendingRowCounts.Count > 0)
            {
                rowCounts = [.. _pendingRowCounts.Values];
                _pendingRowCounts.Clear();
            }
            if (_logQueue.Count > 0)
            {
                var take = essential ? Math.Min(_logQueue.Count, _maxBatchLogs * 2) : Math.Min(_logQueue.Count, _maxBatchLogs);
                logs = new List<ExecutionEventEntry>(take);
                for (var i = 0; i < take; i++)
                {
                    logs.Add(_logQueue.Dequeue());
                }
            }
            currentDropped = _droppedCount;
            if (statuses is null && rowCounts is null && logs is null) return false;
        }

        if (statuses is { Count: > 0 })
        {
            for (var offset = 0; offset < statuses.Count; offset += MaxUpdatesPerEvent)
            {
                var count = Math.Min(MaxUpdatesPerEvent, statuses.Count - offset);
                var list = new List<object?>(count);
                for (var i = 0; i < count; i++)
                {
                    var st = statuses[offset + i];
                    var entry = new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["status"] = st.Status,
                    };
                    if (!string.IsNullOrEmpty(st.ExecutableId)) entry["executableId"] = st.ExecutableId;
                    if (!string.IsNullOrEmpty(st.RefId)) entry["refId"] = st.RefId;
                    if (!string.IsNullOrEmpty(st.Name)) entry["name"] = st.Name;
                    if (st.DurationMs.HasValue) entry["durationMs"] = st.DurationMs.Value;
                    if (st.StartedAtMs.HasValue) entry["startedAtMs"] = st.StartedAtMs.Value;
                    if (st.EndedAtMs.HasValue) entry["endedAtMs"] = st.EndedAtMs.Value;
                    if (!string.IsNullOrEmpty(st.HostOrigin)) entry["hostOrigin"] = st.HostOrigin;
                    if (!string.IsNullOrEmpty(st.NodeId)) entry["nodeId"] = st.NodeId;
                    if (!string.IsNullOrEmpty(st.ParentNodeId)) entry["parentNodeId"] = st.ParentNodeId;
                    if (!string.IsNullOrEmpty(st.Kind)) entry["kind"] = st.Kind;
                    list.Add(entry);
                }
                _emit(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["type"] = "execution.nodeStatus",
                    ["runId"] = _runId,
                    ["updates"] = list,
                }, false, false);
            }
        }

        if (rowCounts is { Count: > 0 })
        {
            for (var offset = 0; offset < rowCounts.Count; offset += MaxUpdatesPerEvent)
            {
                var count = Math.Min(MaxUpdatesPerEvent, rowCounts.Count - offset);
                var list = new List<object?>(count);
                for (var i = 0; i < count; i++)
                {
                    var rc = rowCounts[offset + i];
                    var entry = new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["rows"] = rc.Rows,
                        ["active"] = rc.Active,
                    };
                    if (!string.IsNullOrEmpty(rc.PathId)) entry["pathId"] = rc.PathId;
                    if (!string.IsNullOrEmpty(rc.PathName)) entry["pathName"] = rc.PathName;
                    if (!string.IsNullOrEmpty(rc.SourceName)) entry["sourceName"] = rc.SourceName;
                    if (!string.IsNullOrEmpty(rc.DestName)) entry["destName"] = rc.DestName;
                    list.Add(entry);
                }
                _emit(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["type"] = "execution.rowCounts",
                    ["runId"] = _runId,
                    ["updates"] = list,
                }, !essential, false);
            }
        }

        if (logs is { Count: > 0 })
        {
            var list = new List<object?>(logs.Count);
            foreach (var log in logs)
            {
                var entry = new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["seq"] = log.Seq,
                    ["timestamp"] = log.Timestamp,
                    ["level"] = log.Level,
                    ["source"] = log.Source,
                    ["message"] = log.Message,
                };
                if (log.Code.HasValue) entry["code"] = log.Code.Value;
                if (log.Rows.HasValue) entry["rows"] = log.Rows.Value;
                if (!string.IsNullOrEmpty(log.HostOrigin)) entry["hostOrigin"] = log.HostOrigin;
                list.Add(entry);
            }
            var payload = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["type"] = "execution.log",
                ["runId"] = _runId,
                ["entries"] = list,
            };
            if (currentDropped > 0) payload["droppedCount"] = currentDropped;
            _emit(payload, !essential, false);
        }

        return true;
    }

    public void FlushFinal()
    {
        try { _timer?.Change(Timeout.Infinite, Timeout.Infinite); } catch { }
        lock (_emitGate)
        {
            lock (_gate)
            {
                if (_disposed) return;
                _disposed = true;
            }
            for (var i = 0; i < 64; i++)
            {
                if (!FlushUnderEmitGate(essential: true, allowWhenFinalizing: true)) break;
            }
        }
    }

    public void Dispose()
    {
        try { _timer?.Change(Timeout.Infinite, Timeout.Infinite); } catch { }
        lock (_emitGate)
        {
            lock (_gate)
            {
                _disposed = true;
            }
        }
        try { _timer?.Dispose(); } catch { }
    }

    private static string NormalizeLogLevel(string? level) => level?.Trim().ToLowerInvariant() switch
    {
        "error" => "error",
        "warning" or "warn" => "warning",
        "progress" => "progress",
        "rows" => "rows",
        _ => "info",
    };

    private static bool IsTerminalNodeStatus(string? status) =>
        string.Equals(status, "succeeded", StringComparison.OrdinalIgnoreCase)
        || string.Equals(status, "failed", StringComparison.OrdinalIgnoreCase)
        || string.Equals(status, "cancelled", StringComparison.OrdinalIgnoreCase);

    private static string Clip(string value, int maxChars) =>
        string.IsNullOrEmpty(value) ? string.Empty : (value.Length <= maxChars ? value : value[..maxChars]);
}
