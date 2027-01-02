using System;
using System.Collections.Generic;
using System.Threading;
using Varia.SsisHost.Handlers;
using Varia.SsisHost.Protocol;

namespace Varia.SsisHost.Execution;

internal sealed class ExecutionLogItem
{
    public ExecutionLogItem(long seq, string timestamp, string level, string source, string message, long? code = null, long? rows = null)
    {
        Seq = seq;
        Timestamp = timestamp;
        Level = level;
        Source = source;
        Message = message;
        Code = code;
        Rows = rows;
    }

    public long Seq { get; }
    public string Timestamp { get; }
    public string Level { get; }
    public string Source { get; }
    public string Message { get; }
    public long? Code { get; }
    public long? Rows { get; }
}

internal sealed class NodeStatusItem
{
    public NodeStatusItem(
        string? executableId,
        string? refId,
        string? name,
        string status,
        long? durationMs = null,
        long? startedAtMs = null,
        long? endedAtMs = null,
        string? parentNodeId = null,
        string? kind = null)
    {
        ExecutableId = executableId;
        RefId = refId;
        Name = name;
        Status = status;
        DurationMs = durationMs;
        StartedAtMs = startedAtMs;
        EndedAtMs = endedAtMs;
        ParentNodeId = parentNodeId;
        Kind = kind;
    }

    public string? ExecutableId { get; }
    public string? RefId { get; }
    public string? Name { get; }
    public string Status { get; }
    public long? DurationMs { get; }
    public long? StartedAtMs { get; }
    public long? EndedAtMs { get; }
    public string? ParentNodeId { get; }
    public string? Kind { get; }
}

internal sealed class RowCountItem
{
    public RowCountItem(string? pathId, string? pathName, string? sourceName, string? destName, long rows, bool active)
    {
        PathId = pathId;
        PathName = pathName;
        SourceName = sourceName;
        DestName = destName;
        Rows = rows;
        Active = active;
    }

    public string? PathId { get; }
    public string? PathName { get; }
    public string? SourceName { get; }
    public string? DestName { get; }
    public long Rows { get; }
    public bool Active { get; }
}

/// <summary>
/// Bounded event queue and coalescing batcher for high-volume IDTSEvents and Data Flow row counts.
/// Coalesces per-node statuses and per-path row counts so final counts and statuses are never dropped,
/// while bounding pending log entries and batching flushes to prevent stdio IPC flooding.
/// </summary>
internal sealed class ExecutionEventBatcher : IDisposable
{
    public const int DefaultMaxQueueItems = 512;
    public const int DefaultMaxBatchLogs = 32;
    public const int DefaultFlushIntervalMs = 50;
    public const int MaxUpdatesPerEvent = 512;
    public const int MaxSourceChars = 260;
    public const int MaxMessageChars = 2048;

    private readonly string runId;
    private readonly Action<object, bool> emit;
    private readonly string[] secretsToScrub;
    private readonly int maxQueueItems;
    private readonly int maxBatchLogs;
    private readonly object gate = new();
    private readonly object emitGate = new();
    private readonly Queue<ExecutionLogItem> logQueue = new();
    private readonly Dictionary<string, NodeStatusItem> pendingStatuses = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, NodeStatusItem> pendingClosures = new(StringComparer.OrdinalIgnoreCase);
    // Survives a flush. Loop iterations and explicitly skipped subset members count only once.
    private readonly HashSet<string> reportedExecutables = new(StringComparer.OrdinalIgnoreCase);
    private bool sawExecution;
    private bool incompleteIdentities;
    private readonly Dictionary<string, RowCountItem> pendingRowCounts = new(StringComparer.OrdinalIgnoreCase);
    private readonly Timer? timer;

    private long nextSeq;
    private long droppedCount;
    private long flushedBatches;
    private int asyncFlushScheduled;
    private bool disposed;

    public ExecutionEventBatcher(
        string runId,
        Action<object, bool> emit,
        string[]? secretsToScrub = null,
        int maxQueueItems = DefaultMaxQueueItems,
        int maxBatchLogs = DefaultMaxBatchLogs,
        int flushIntervalMs = DefaultFlushIntervalMs)
    {
        this.runId = runId ?? throw new ArgumentNullException(nameof(runId));
        this.emit = emit ?? throw new ArgumentNullException(nameof(emit));
        this.secretsToScrub = secretsToScrub ?? Array.Empty<string>();
        this.maxQueueItems = Math.Max(8, maxQueueItems);
        this.maxBatchLogs = Math.Max(1, Math.Min(128, maxBatchLogs));
        if (flushIntervalMs > 0)
        {
            timer = new Timer(_ =>
            {
                try { Flush(essential: false); } catch { }
            }, null, flushIntervalMs, flushIntervalMs);
        }
    }

    public long DroppedCount
    {
        get { lock (gate) return droppedCount; }
    }

    public long FlushedBatches
    {
        get { lock (gate) return flushedBatches; }
    }

    public void EnqueueLog(string level, string source, string message, long? code = null, long? rows = null)
    {
        var shouldScheduleFlush = false;
        lock (gate)
        {
            if (disposed) return;

            var scrubbedSource = Clip(Scrub(source), MaxSourceChars);
            var scrubbedMsg = Clip(Scrub(message), MaxMessageChars);
            var isHighPriority = level == "error" || level == "warning";

            if (logQueue.Count >= maxQueueItems)
            {
                if (!isHighPriority)
                {
                    // Drop incoming low-priority burst entry to protect memory & IPC bandwidth.
                    droppedCount++;
                    return;
                }

                // High-priority error/warning evicts oldest low-priority queued entry instead of being lost
                // (or stays queued within bounded high-priority reserve so errors/warnings are never dropped).
                if (!TryEvictOldestLowPriorityLocked())
                {
                    var maxHighPriorityCap = maxQueueItems + Math.Max(16, maxQueueItems / 2);
                    if (logQueue.Count >= maxHighPriorityCap)
                    {
                        logQueue.Dequeue();
                        droppedCount++;
                    }
                }
                else
                {
                    droppedCount++;
                }
            }

            var item = new ExecutionLogItem(
                seq: ++nextSeq,
                timestamp: DateTime.UtcNow.ToString("O"),
                level: level,
                source: scrubbedSource,
                message: scrubbedMsg,
                code: code,
                rows: rows);
            logQueue.Enqueue(item);
            if (timer is not null && logQueue.Count >= maxBatchLogs)
                shouldScheduleFlush = true;
        }

        // M-12: Never synchronously acquire emitGate / serialize MsgPack on the SSIS pipeline worker thread.
        if (shouldScheduleFlush && Interlocked.CompareExchange(ref asyncFlushScheduled, 1, 0) == 0)
        {
            ThreadPool.QueueUserWorkItem(_ =>
            {
                try { Flush(essential: false); }
                catch { }
                finally { Interlocked.Exchange(ref asyncFlushScheduled, 0); }
            });
        }
    }

    private bool TryEvictOldestLowPriorityLocked()
    {
        var count = logQueue.Count;
        var evicted = false;
        for (var i = 0; i < count; i++)
        {
            var existing = logQueue.Dequeue();
            if (!evicted && existing.Level != "error" && existing.Level != "warning")
            {
                evicted = true;
                continue;
            }
            logQueue.Enqueue(existing);
        }
        return evicted;
    }

    private static string Identity(string value) =>
        Guid.TryParse(value, out var id) ? id.ToString("D") : value.Trim();

    internal void ReportSkippedExecutables(object target)
    {
        lock (gate)
        {
            if (disposed || !sawExecution || incompleteIdentities) return;
        }

        // Only inspect descendants of the actual run scope. Event handlers and other
        // packages are outside its control flow. Do not infer execution from names.
        var remaining = DtsEventsBridge.MaxNodeStats;
        foreach (var (_, _, id, refId, name) in SubsetPackageMutator.RuntimeExecutables(target))
        {
            if (remaining-- == 0) break;
            if (string.IsNullOrWhiteSpace(id) && string.IsNullOrWhiteSpace(refId)) continue;
            lock (gate)
            {
                if (disposed || incompleteIdentities) return;
                if ((!string.IsNullOrWhiteSpace(id) && reportedExecutables.Contains(Identity(id!)))
                    || (!string.IsNullOrWhiteSpace(refId) && reportedExecutables.Contains(Identity(refId!)))) continue;
                EnqueueNodeStatus(id, refId, name, "skipped");
            }
        }
    }

    public void EnqueueNodeStatus(
        string? executableId,
        string? refId,
        string? name,
        string status,
        long? durationMs = null,
        long? startedAtMs = null,
        long? endedAtMs = null,
        string? parentNodeId = null,
        string? kind = null)
    {
        var key = !string.IsNullOrWhiteSpace(executableId)
            ? executableId!.Trim()
            : !string.IsNullOrWhiteSpace(refId)
                ? refId!.Trim()
                : (name ?? string.Empty).Trim();
        if (string.IsNullOrEmpty(key)) return;

        lock (gate)
        {
            if (disposed) return;
            if (status == "running") sawExecution = true;
            if (!incompleteIdentities)
            {
                if (!string.IsNullOrWhiteSpace(executableId)) reportedExecutables.Add(Identity(executableId!));
                if (!string.IsNullOrWhiteSpace(refId)) reportedExecutables.Add(Identity(refId!));
                incompleteIdentities = reportedExecutables.Count > 2 * DtsEventsBridge.MaxNodeStats
                    || (string.IsNullOrWhiteSpace(executableId) && string.IsNullOrWhiteSpace(refId));
            }
            var hadExisting = pendingStatuses.TryGetValue(key, out var existing);
            var effectiveStart = startedAtMs;
            if (!effectiveStart.HasValue
                && hadExisting
                && string.Equals(existing!.Status, "running", StringComparison.OrdinalIgnoreCase)
                && existing.StartedAtMs.HasValue)
            {
                effectiveStart = existing.StartedAtMs;
            }
            var effectiveEnd = endedAtMs;
            if (effectiveStart.HasValue && effectiveEnd.HasValue && effectiveEnd.Value < effectiveStart.Value)
            {
                effectiveEnd = effectiveStart.Value;
            }
            if (hadExisting
                && IsTerminalNodeStatus(existing!.Status)
                && !pendingClosures.ContainsKey(key)
                && (!IsTerminalNodeStatus(status)
                    || !effectiveStart.HasValue
                    || !existing.StartedAtMs.HasValue
                    || effectiveStart.Value != existing.StartedAtMs.Value))
            {
                pendingClosures[key] = existing;
            }
            pendingStatuses[key] = new NodeStatusItem(
                executableId: string.IsNullOrWhiteSpace(executableId) ? null : Clip(executableId!, MaxSourceChars),
                refId: string.IsNullOrWhiteSpace(refId) ? null : Clip(refId!, 4096),
                name: string.IsNullOrWhiteSpace(name) ? null : Clip(name!, MaxSourceChars),
                status: status,
                durationMs: durationMs,
                startedAtMs: effectiveStart,
                endedAtMs: effectiveEnd,
                parentNodeId: string.IsNullOrWhiteSpace(parentNodeId) ? null : parentNodeId,
                kind: kind);
        }
    }

    public void EnqueueRowCount(string? pathId, string? pathName, string? sourceName, string? destName, long rows, bool active)
    {
        var key = !string.IsNullOrWhiteSpace(pathId)
            ? pathId!.Trim()
            : (!string.IsNullOrWhiteSpace(sourceName) || !string.IsNullOrWhiteSpace(destName))
                ? $"{sourceName?.Trim()}->{destName?.Trim()}"
                : (pathName ?? string.Empty).Trim();
        if (string.IsNullOrEmpty(key)) return;

        lock (gate)
        {
            if (disposed) return;
            var effectiveRows = rows < 0 ? 0L : rows;
            pendingRowCounts[key] = new RowCountItem(
                pathId: string.IsNullOrWhiteSpace(pathId) ? null : Clip(pathId!, MaxSourceChars),
                pathName: string.IsNullOrWhiteSpace(pathName) ? null : Clip(pathName!, MaxSourceChars),
                sourceName: string.IsNullOrWhiteSpace(sourceName) ? null : Clip(sourceName!, MaxSourceChars),
                destName: string.IsNullOrWhiteSpace(destName) ? null : Clip(destName!, MaxSourceChars),
                rows: effectiveRows,
                active: active);
        }
    }

    /// <summary>Drains up to one bounded batch of statuses, row counts, and logs onto the event channel.</summary>
    public void Flush(bool essential)
    {
        lock (emitGate)
        {
            FlushUnderEmitGate(essential, allowWhenFinalizing: false);
        }
    }

    private bool FlushUnderEmitGate(bool essential, bool allowWhenFinalizing)
    {
        List<NodeStatusItem>? statuses = null;
        List<RowCountItem>? rowCounts = null;
        List<ExecutionLogItem>? logs = null;
        long currentDropped;

        lock (gate)
        {
            if (disposed && !allowWhenFinalizing) return false;
            if (pendingStatuses.Count > 0)
            {
                statuses = new List<NodeStatusItem>(pendingStatuses.Count + pendingClosures.Count);
                foreach (var pair in pendingStatuses)
                {
                    if (pendingClosures.TryGetValue(pair.Key, out var closure))
                    {
                        statuses.Add(closure);
                    }
                    statuses.Add(pair.Value);
                }
                pendingStatuses.Clear();
                pendingClosures.Clear();
            }
            if (pendingRowCounts.Count > 0)
            {
                rowCounts = new List<RowCountItem>(pendingRowCounts.Values);
                pendingRowCounts.Clear();
            }
            if (logQueue.Count > 0)
            {
                var take = essential ? Math.Min(logQueue.Count, maxBatchLogs * 2) : Math.Min(logQueue.Count, maxBatchLogs);
                logs = new List<ExecutionLogItem>(take);
                for (var i = 0; i < take; i++)
                    logs.Add(logQueue.Dequeue());
            }
            currentDropped = droppedCount;
            if (statuses is null && rowCounts is null && logs is null) return false;
            flushedBatches++;
        }

        if (statuses is not null && statuses.Count > 0)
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
                        ["status"] = st.Status
                    };
                    if (!string.IsNullOrEmpty(st.ExecutableId)) entry["executableId"] = st.ExecutableId;
                    if (!string.IsNullOrEmpty(st.RefId)) entry["refId"] = st.RefId;
                    if (!string.IsNullOrEmpty(st.Name)) entry["name"] = st.Name;
                    if (st.DurationMs.HasValue) entry["durationMs"] = st.DurationMs.Value;
                    if (st.StartedAtMs.HasValue) entry["startedAtMs"] = st.StartedAtMs.Value;
                    if (st.EndedAtMs.HasValue) entry["endedAtMs"] = st.EndedAtMs.Value;
                    if (st.ParentNodeId is not null) entry["parentNodeId"] = st.ParentNodeId;
                    if (st.Kind is not null) entry["kind"] = st.Kind;
                    list.Add(entry);
                }
                emit(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["type"] = "execution.nodeStatus",
                    ["runId"] = runId,
                    ["updates"] = list
                }, false);
            }
        }

        if (rowCounts is not null && rowCounts.Count > 0)
        {
            for (var offset = 0; offset < rowCounts.Count; offset += MaxUpdatesPerEvent)
            {
                var count = Math.Min(MaxUpdatesPerEvent, rowCounts.Count - offset);
                var list = new List<object?>(count);
                var hasFinalCount = false;
                for (var i = 0; i < count; i++)
                {
                    var rc = rowCounts[offset + i];
                    if (!rc.Active) hasFinalCount = true;
                    var entry = new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["rows"] = rc.Rows,
                        ["active"] = rc.Active
                    };
                    if (!string.IsNullOrEmpty(rc.PathId)) entry["pathId"] = rc.PathId;
                    if (!string.IsNullOrEmpty(rc.PathName)) entry["pathName"] = rc.PathName;
                    if (!string.IsNullOrEmpty(rc.SourceName)) entry["sourceName"] = rc.SourceName;
                    if (!string.IsNullOrEmpty(rc.DestName)) entry["destName"] = rc.DestName;
                    list.Add(entry);
                }
                emit(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["type"] = "execution.rowCounts",
                    ["runId"] = runId,
                    ["updates"] = list
                }, !essential && !hasFinalCount);
            }
        }

        if (logs is not null && logs.Count > 0)
        {
            var hasHighPriority = false;
            var list = new List<object?>(logs.Count);
            foreach (var log in logs)
            {
                if (log.Level == "error" || log.Level == "warning")
                    hasHighPriority = true;
                var entry = new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["seq"] = log.Seq,
                    ["timestamp"] = log.Timestamp,
                    ["level"] = log.Level,
                    ["source"] = log.Source,
                    ["message"] = log.Message
                };
                if (log.Code.HasValue) entry["code"] = log.Code.Value;
                if (log.Rows.HasValue) entry["rows"] = log.Rows.Value;
                list.Add(entry);
            }
            var payload = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["type"] = "execution.log",
                ["runId"] = runId,
                ["entries"] = list
            };
            if (currentDropped > 0) payload["droppedCount"] = currentDropped;
            // M-12: Never drop error/warning log batches under backpressure!
            emit(payload, !essential && !hasHighPriority);
        }

        return true;
    }

    /// <summary>Drains all pending items synchronously before settling the final RPC response.</summary>
    public void FlushFinal()
    {
        try { timer?.Change(Timeout.Infinite, Timeout.Infinite); } catch { }
        lock (emitGate)
        {
            lock (gate)
            {
                if (disposed) return;
                disposed = true;
            }
            for (var i = 0; i < 64; i++)
            {
                if (!FlushUnderEmitGate(essential: true, allowWhenFinalizing: true)) break;
            }
        }
        try { timer?.Dispose(); } catch { }
    }

    public void Dispose()
    {
        try { timer?.Change(Timeout.Infinite, Timeout.Infinite); } catch { }
        lock (emitGate)
        {
            lock (gate)
            {
                disposed = true;
            }
        }
        try { timer?.Dispose(); } catch { }
    }

    private string Scrub(string text)
    {
        if (string.IsNullOrEmpty(text)) return string.Empty;
        return ConnectionTestHandler.ScrubDiagnostics(text, secretsToScrub);
    }

    private static bool IsTerminalNodeStatus(string? status) =>
        string.Equals(status, "succeeded", StringComparison.OrdinalIgnoreCase)
        || string.Equals(status, "failed", StringComparison.OrdinalIgnoreCase)
        || string.Equals(status, "cancelled", StringComparison.OrdinalIgnoreCase);

    private static string Clip(string value, int maxChars)
    {
        if (string.IsNullOrEmpty(value)) return string.Empty;
        return value.Length <= maxChars ? value : value.Substring(0, maxChars);
    }
}
