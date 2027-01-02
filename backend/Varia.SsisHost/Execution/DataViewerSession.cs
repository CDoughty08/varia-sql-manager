using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.Text;
using System.Threading;
using Varia.SsisHost.Protocol;

namespace Varia.SsisHost.Execution;

/// <summary>Specification of one Data Viewer tap attached to a Data Flow path before execution.</summary>
internal sealed class DataViewerTapSpec
{
    public DataViewerTapSpec(
        string viewerId,
        string taskId,
        string pathId,
        string pathName,
        string? startId = null,
        string? endId = null,
        bool startPaused = false)
    {
        ViewerId = viewerId;
        TaskId = taskId;
        PathId = pathId;
        PathName = pathName;
        StartId = startId;
        EndId = endId;
        StartPaused = startPaused;
    }

    public string ViewerId { get; }
    public string TaskId { get; }
    public string PathId { get; }
    public string PathName { get; }
    public string? StartId { get; }
    public string? EndId { get; }
    public bool StartPaused { get; }
}

/// <summary>Column schema resolved by the runtime tap via BufferManager.FindColumnByLineageID(input.Buffer, lineageId).</summary>
internal sealed class DataViewerColumnMeta
{
    public DataViewerColumnMeta(
        string name,
        string lineageId,
        string dataType,
        int bufferColumnIndex,
        int? length = null,
        int? precision = null,
        int? scale = null)
    {
        Name = name;
        LineageId = lineageId;
        DataType = dataType;
        BufferColumnIndex = bufferColumnIndex;
        Length = length;
        Precision = precision;
        Scale = scale;
    }

    public string Name { get; }
    public string LineageId { get; }
    public string DataType { get; }
    public int BufferColumnIndex { get; }
    public int? Length { get; }
    public int? Precision { get; }
    public int? Scale { get; }
}

/// <summary>Shared byte budget across all live Data Viewer taps in a single execution run (32 MiB host tap cap).</summary>
internal sealed class DataViewerBudgetTracker
{
    public const long DefaultMaxBytes = 32L * 1024 * 1024;

    private readonly long maxBytes;
    private long usedBytes;

    public DataViewerBudgetTracker(long maxBytes = DefaultMaxBytes)
    {
        this.maxBytes = Math.Max(1024, maxBytes);
    }

    public long MaxBytes => maxBytes;
    public long UsedBytes => Interlocked.Read(ref usedBytes);

    public bool TryConsume(long bytes)
    {
        if (bytes <= 0) return true;
        while (true)
        {
            var current = Interlocked.Read(ref usedBytes);
            if (current + bytes > maxBytes) return false;
            if (Interlocked.CompareExchange(ref usedBytes, current + bytes, current) == current)
                return true;
        }
    }
}

/// <summary>
/// Thread-safe, deadlock-proof live Data Viewer session for one spliced Data Flow path tap.
/// Enforces hard row/column/cell/wire-frame/total-memory bounds:
/// - maxRowsPerViewer = 50,000
/// - maxColumns = 512
/// - maxCellChars = 4,000
/// - maxBatchWireBytes = 192 KiB (strictly beneath ProtocolLimits.EventBody = 256 KiB)
/// - maxTotalHostTapBytes = 32 MiB across the run
/// - Deadlock-proof backpressure via WaitHandle.WaitAny([unblockEvent, detachEvent, cancelToken.WaitHandle])
///   so Stop, Detach, panel close, or host shutdown unblocks ProcessInput in &lt; 100 ms.
/// </summary>
internal sealed class DataViewerSession : IDisposable
{
    public const int MaxRowsPerViewer = 50_000;
    public const int MaxColumns = 512;
    public const int MaxCellChars = 4_000;
    public const int MaxBatchWireBytes = 192 * 1024;
    /// <summary>Rows in one batch event. Main rejects a larger one (<c>ssisDataViewerLimits.maxBatchRows</c>).</summary>
    public const int MaxBatchRows = 4_096;
    public const int MaxViewersPerRun = 16;
    public const int MaxBlobPreviewBytes = 32;
    private const int EnvelopeHeadroomBytes = 512;

    private readonly object stateGate = new();
    private readonly ManualResetEvent unblockEvent;
    private readonly ManualResetEvent detachEvent;
    private readonly CancellationToken runCancelToken;
    private readonly Action<object, bool, bool> sendEvent;
    private readonly DataViewerBudgetTracker budget;
    private readonly int maxRows;
    private readonly int maxBatchWireBytes;

    private bool paused;
    private int stepPending;
    private bool detached;
    /// <summary>The user detached the viewer, or its path ended: nothing is left to say when the run ends.</summary>
    private bool settled;
    private bool disposed;
    private bool pausedAnnounced;
    private int iterationIndex;
    private int bufferIndex;
    private long batchSeq;
    private long totalRowsSeen;
    private long rowsSampled;
    private long truncatedCells;
    private bool rowsCapped;
    private bool bytesCapped;
    private int activeColumnCount;
    private int optimizedOutCount;
    private bool columnsTruncated;

    public DataViewerSession(
        string runId,
        DataViewerTapSpec spec,
        DataViewerBudgetTracker budget,
        CancellationToken runCancelToken,
        Action<object, bool, bool> sendEvent,
        int maxRows = MaxRowsPerViewer,
        int maxBatchWireBytes = MaxBatchWireBytes)
    {
        RunId = runId ?? throw new ArgumentNullException(nameof(runId));
        Spec = spec ?? throw new ArgumentNullException(nameof(spec));
        this.budget = budget ?? throw new ArgumentNullException(nameof(budget));
        this.runCancelToken = runCancelToken;
        this.sendEvent = sendEvent ?? throw new ArgumentNullException(nameof(sendEvent));
        this.maxRows = Math.Max(1, Math.Min(maxRows, MaxRowsPerViewer));
        this.maxBatchWireBytes = Math.Max(4 * 1024, Math.Min(maxBatchWireBytes, MaxBatchWireBytes));

        paused = spec.StartPaused;
        unblockEvent = new ManualResetEvent(initialState: !paused);
        detachEvent = new ManualResetEvent(initialState: false);
    }

    public string RunId { get; }
    public string ViewerId => Spec.ViewerId;
    public DataViewerTapSpec Spec { get; }
    public int IterationIndex => Volatile.Read(ref iterationIndex);
    public long TotalRowsSeen => Interlocked.Read(ref totalRowsSeen);
    public Action<long>? CompletedPathRows { get; set; }
    public long RowsSampled => Interlocked.Read(ref rowsSampled);
    public bool IsRowsCapped => Volatile.Read(ref rowsCapped);
    public bool IsBytesCapped => Volatile.Read(ref bytesCapped);
    public bool IsSamplingCapped => Volatile.Read(ref rowsCapped) || Volatile.Read(ref bytesCapped);

    public bool IsPaused
    {
        get { lock (stateGate) return paused && !detached && !disposed; }
    }

    public bool IsDetached
    {
        get { lock (stateGate) return detached || disposed; }
    }

    /// <summary>Applies viewer control action: pause | resume | stepBuffer | detach.</summary>
    public (bool Applied, string State) ApplyControl(string action)
    {
        bool emitStatus = false;
        string state;
        lock (stateGate)
        {
            if (disposed || detached)
                return (false, "detached");

            switch (action)
            {
                case "pause":
                    paused = true;
                    if (stepPending <= 0)
                    {
                        stepPending = 0;
                        unblockEvent.Reset();
                    }
                    pausedAnnounced = true;
                    state = "paused";
                    emitStatus = true;
                    break;

                case "resume":
                    paused = false;
                    stepPending = 0;
                    pausedAnnounced = false;
                    unblockEvent.Set();
                    state = "streaming";
                    emitStatus = true;
                    break;

                case "stepBuffer":
                    paused = true;
                    stepPending++;
                    pausedAnnounced = false;
                    unblockEvent.Set();
                    state = "stepping";
                    emitStatus = true;
                    break;

                case "detach":
                    detached = true;
                    settled = true;
                    paused = false;
                    stepPending = 0;
                    detachEvent.Set();
                    unblockEvent.Set();
                    state = "detached";
                    emitStatus = true;
                    break;

                default:
                    throw new RequestException("INVALID_PARAMS", $"Unknown Data Viewer control action '{action}'.");
            }
        }

        if (emitStatus)
            EmitStatus(state);

        return (true, state);
    }

    /// <summary>Called on every PreExecute of the tap component (increments iterationIndex across ForLoop / ForEachLoop).</summary>
    public void OnPreExecute(IReadOnlyList<DataViewerColumnMeta> resolvedColumns, int optimizedOutColumns, bool colsTruncated = false)
    {
        var iter = Interlocked.Increment(ref iterationIndex);
        lock (stateGate)
        {
            if (!detached) settled = false;
        }
        Volatile.Write(ref optimizedOutCount, Math.Max(0, optimizedOutColumns));
        Volatile.Write(ref columnsTruncated, colsTruncated);

        var cappedCols = resolvedColumns.Count > MaxColumns ? MaxColumns : resolvedColumns.Count;
        if (resolvedColumns.Count > MaxColumns)
            Volatile.Write(ref columnsTruncated, true);
        Volatile.Write(ref activeColumnCount, cappedCols);

        var colsPayload = new List<object?>(cappedCols);
        for (var i = 0; i < cappedCols; i++)
        {
            var c = resolvedColumns[i];
            var colMap = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["name"] = ClampString(c.Name, 128),
                ["lineageId"] = ClampString(c.LineageId, 512),
                ["dataType"] = ClampString(c.DataType, 64)
            };
            if (c.Length.HasValue) colMap["length"] = (long)c.Length.Value;
            if (c.Precision.HasValue) colMap["precision"] = (long)c.Precision.Value;
            if (c.Scale.HasValue) colMap["scale"] = (long)c.Scale.Value;
            colsPayload.Add(colMap);
        }

        var ev = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["type"] = "execution.viewerMeta",
            ["runId"] = RunId,
            ["viewerId"] = ViewerId,
            ["taskId"] = Spec.TaskId,
            ["pathId"] = Spec.PathId,
            ["pathName"] = Spec.PathName,
            ["iterationIndex"] = (long)iter,
            ["columns"] = colsPayload,
            ["optimizedOutCount"] = (long)Math.Max(0, optimizedOutColumns),
            ["columnsTruncated"] = Volatile.Read(ref columnsTruncated),
            ["paused"] = IsPaused
        };

        sendEvent(ev, false, false);
    }

    /// <summary>
    /// Deadlock-proof backpressure gate called once per ProcessInput buffer.
    /// Returns false when detached, disposed, or cancelled so ProcessInput passes rows through immediately.
    /// </summary>
    public bool WaitBeforeBuffer()
    {
        WaitHandle[]? handles = null;
        while (true)
        {
            var shouldAnnouncePause = false;
            lock (stateGate)
            {
                if (detached || disposed || runCancelToken.IsCancellationRequested)
                    return false;

                if (!paused)
                    return true;

                if (stepPending > 0)
                {
                    stepPending--;
                    if (stepPending == 0 && paused)
                        unblockEvent.Reset();
                    return true;
                }

                if (!pausedAnnounced)
                {
                    pausedAnnounced = true;
                    shouldAnnouncePause = true;
                }

                handles ??= new[] { unblockEvent, detachEvent, runCancelToken.WaitHandle };
            }

            if (shouldAnnouncePause)
                EmitStatus("paused");

            try
            {
                var signaled = WaitHandle.WaitAny(handles);
                if (signaled != 0)
                    return false;
            }
            catch (ObjectDisposedException)
            {
                return false;
            }
        }
    }

    /// <summary>
    /// Fast path used by <see cref="DataViewerTapRuntime.OnProcessInput"/> once sampling has already hit the
    /// row or byte cap: counts rows without per-cell reflection or row allocations while preserving backpressure,
    /// <see cref="TotalRowsSeen"/>, and <c>endOfRowset</c>.
    /// </summary>
    public void OnCappedBuffer(int rowCount, bool endOfRowset, bool alreadyWaited = false)
    {
        if (IsDetached || runCancelToken.IsCancellationRequested) return;
        if (!alreadyWaited && !WaitBeforeBuffer()) return;

        var bufIdx = Interlocked.Increment(ref bufferIndex);
        var iter = Math.Max(1, Volatile.Read(ref iterationIndex));
        if (rowCount > 0)
            Interlocked.Add(ref totalRowsSeen, rowCount);
        if (endOfRowset) CompletedPathRows?.Invoke(TotalRowsSeen);

        var shouldEmitPaused = ComputePostBufferPausedState();
        if (endOfRowset || shouldEmitPaused)
            EmitBatchChunk(Array.Empty<List<object?>>(), iter, bufIdx, endOfRowset);
        if (shouldEmitPaused)
            EmitStatus("paused");
    }

    /// <summary>
    /// Samples a buffer's rows, clamping cells/rows/bytes and strictly chunking every emitted
    /// <c>execution.viewerBatch</c> event under <see cref="MaxBatchWireBytes"/> (192 KiB) with <c>sensitive: true</c>.
    /// </summary>
    public void OnBufferRows(IReadOnlyList<string?[]> bufferRows, bool endOfRowset, bool alreadyWaited = false)
    {
        if (IsDetached || runCancelToken.IsCancellationRequested) return;
        if (!alreadyWaited && !WaitBeforeBuffer()) return;

        var bufIdx = Interlocked.Increment(ref bufferIndex);
        var iter = Math.Max(1, Volatile.Read(ref iterationIndex));
        var incomingCount = bufferRows?.Count ?? 0;
        if (incomingCount > 0)
            Interlocked.Add(ref totalRowsSeen, incomingCount);
        if (endOfRowset) CompletedPathRows?.Invoke(TotalRowsSeen);

        if (incomingCount == 0)
        {
            if (endOfRowset)
                EmitBatchChunk(Array.Empty<List<object?>>(), iter, bufIdx, endOfRowset: true);
            if (ComputePostBufferPausedState())
                EmitStatus("paused");
            return;
        }

        var currentBatch = new List<List<object?>>();
        var currentBatchEstimatedBytes = EnvelopeHeadroomBytes;
        var emittedEndOfRowset = false;

        for (var r = 0; r < incomingCount; r++)
        {
            if (IsDetached || runCancelToken.IsCancellationRequested) break;

            var sampledSoFar = Interlocked.Read(ref rowsSampled);
            if (sampledSoFar >= maxRows)
            {
                Volatile.Write(ref rowsCapped, true);
                break;
            }

            var rawRow = bufferRows![r];
            var colCount = Math.Min(MaxColumns, activeColumnCount > 0 ? activeColumnCount : rawRow.Length);
            var sanitized = new List<object?>(colCount);
            long rowUtf8Bytes = 16;

            for (var c = 0; c < colCount; c++)
            {
                var cell = c < rawRow.Length ? rawRow[c] : null;
                if (cell is null)
                {
                    sanitized.Add(null);
                    rowUtf8Bytes += 2;
                    continue;
                }

                if (cell.Length > MaxCellChars)
                {
                    cell = cell.Substring(0, MaxCellChars);
                    Interlocked.Increment(ref truncatedCells);
                }

                sanitized.Add(cell);
                rowUtf8Bytes += Encoding.UTF8.GetByteCount(cell) + 5;
            }

            if (!budget.TryConsume(rowUtf8Bytes))
            {
                Volatile.Write(ref bytesCapped, true);
                break;
            }

            // If this single row alone exceeds the 192 KiB wire budget (e.g. 512 cols x 4000 chars),
            // flush any queued rows first, then emit the wide row in <= 192 KiB column chunks so NO
            // execution.viewerBatch frame ever exceeds MaxBatchWireBytes!
            if (EnvelopeHeadroomBytes + rowUtf8Bytes > maxBatchWireBytes)
            {
                if (currentBatch.Count > 0)
                {
                    EmitBatchChunk(currentBatch, iter, bufIdx, endOfRowset: false);
                    currentBatch = new List<List<object?>>();
                    currentBatchEstimatedBytes = EnvelopeHeadroomBytes;
                }
                Interlocked.Increment(ref rowsSampled);
                var isWideEndOfRowset = endOfRowset && r == incomingCount - 1;
                EmitWideRowChunks(sanitized, iter, bufIdx, endOfRowset: isWideEndOfRowset);
                if (isWideEndOfRowset)
                    emittedEndOfRowset = true;
                continue;
            }

            if (currentBatch.Count >= MaxBatchRows
                || (currentBatch.Count > 0 && currentBatchEstimatedBytes + rowUtf8Bytes > maxBatchWireBytes))
            {
                EmitBatchChunk(currentBatch, iter, bufIdx, endOfRowset: false);
                currentBatch = new List<List<object?>>();
                currentBatchEstimatedBytes = EnvelopeHeadroomBytes;
            }

            currentBatch.Add(sanitized);
            currentBatchEstimatedBytes += (int)rowUtf8Bytes;
            Interlocked.Increment(ref rowsSampled);
        }

        if (currentBatch.Count > 0 || (endOfRowset && !emittedEndOfRowset))
        {
            EmitBatchChunk(currentBatch, iter, bufIdx, endOfRowset && !emittedEndOfRowset);
        }

        // If we stepped a single buffer while paused, announce paused state again after delivering the buffer.
        if (ComputePostBufferPausedState())
            EmitStatus("paused");
    }

    private bool ComputePostBufferPausedState()
    {
        lock (stateGate)
        {
            if (paused && stepPending == 0 && !detached && !disposed)
            {
                pausedAnnounced = true;
                return true;
            }
            return false;
        }
    }

    public void OnPostExecute()
    {
        lock (stateGate)
        {
            if (detached || disposed) return;
            settled = true;
        }
        EmitStatus("completed");
    }

    /// <summary>
    /// Sends the final row counts of a viewer whose path a failure or Stop cut short, once nothing counts rows any more.
    /// </summary>
    public void ReportRelease()
    {
        lock (stateGate)
        {
            if (settled || Volatile.Read(ref iterationIndex) == 0) return;
            settled = true;
        }
        EmitStatus("released");
    }

    public static string FormatBinarySummary(byte[]? bytes, long? totalByteLength = null)
    {
        if (bytes is null) return "[0x (0 bytes)]";
        var total = totalByteLength ?? bytes.Length;
        var previewLen = Math.Min(bytes.Length, MaxBlobPreviewBytes);
        var sb = new StringBuilder(previewLen * 2 + 28);
        sb.Append("[0x");
        for (var i = 0; i < previewLen; i++)
            sb.Append(bytes[i].ToString("X2", CultureInfo.InvariantCulture));
        if (total > previewLen)
            sb.Append("...");
        sb.Append(" (");
        sb.Append(total.ToString(CultureInfo.InvariantCulture));
        sb.Append(total == 1 ? " byte)]" : " bytes)]");
        return sb.ToString();
    }

    public static string? FormatCellValue(object? value)
    {
        if (value is null || value == DBNull.Value) return null;
        if (value is string s) return s;
        if (value is byte[] bytes) return FormatBinarySummary(bytes);
        if (value is DateTime dt)
        {
            return dt.Ticks % TimeSpan.TicksPerSecond == 0
                ? dt.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture)
                : dt.ToString("yyyy-MM-dd HH:mm:ss.fffffff", CultureInfo.InvariantCulture);
        }
        if (value is DateTimeOffset dto)
            return dto.ToString("yyyy-MM-dd HH:mm:ss.fffffff zzz", CultureInfo.InvariantCulture);
        if (value is bool b) return b ? "True" : "False";
        if (value is IFormattable formattable)
            return formattable.ToString(null, CultureInfo.InvariantCulture);
        return value.ToString();
    }

    private void EmitWideRowChunks(List<object?> fullRow, int iter, int bufIdx, bool endOfRowset)
    {
        var totalCols = fullRow.Count;
        var colStart = 0;
        var rowIndex = Interlocked.Read(ref rowsSampled) - 1;
        while (colStart < totalCols)
        {
            // Estimate initial slice size, then verify exact serialized MsgPack size and bisect if needed
            // so NO wide-row chunk is ever silently dropped for exceeding maxBatchWireBytes.
            var estimatedEnd = colStart;
            var sliceBytes = EnvelopeHeadroomBytes + 128;
            while (estimatedEnd < totalCols)
            {
                var cell = fullRow[estimatedEnd];
                var cellBytes = cell is string s ? Encoding.UTF8.GetByteCount(s) + 5 : 2;
                if (estimatedEnd > colStart && sliceBytes + cellBytes > maxBatchWireBytes)
                    break;
                sliceBytes += cellBytes;
                estimatedEnd++;
            }

            var take = Math.Max(1, estimatedEnd - colStart);
            while (true)
            {
                var slice = new List<object?>(take);
                for (var i = 0; i < take; i++) slice.Add(fullRow[colStart + i]);

                var isFinal = colStart + take >= totalCols;
                var payload = BuildBatchEnvelope(
                    rowsObj: Array.Empty<object?>(),
                    iter: iter,
                    bufIdx: bufIdx,
                    endOfRowset: isFinal && endOfRowset);
                payload["wideRow"] = new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["rowIndex"] = rowIndex,
                    ["colOffset"] = (long)colStart,
                    ["totalCols"] = (long)totalCols,
                    ["cells"] = slice,
                    ["done"] = isFinal
                };

                var measured = MeasureMsgPackSize(payload);
                if (measured <= maxBatchWireBytes || take == 1)
                {
                    // Send multi-chunk wide-row fragments non-droppable so Outbound.Control never drops a
                    // middle chunk under burst pressure while still zeroing sensitive frames after writing.
                    sendEvent(payload, false, true);
                    colStart += take;
                    break;
                }

                take = Math.Max(1, take / 2);
            }
        }
    }

    private void EmitBatchChunk(IReadOnlyList<List<object?>> rows, int iter, int bufIdx, bool endOfRowset)
    {
        if (rows.Count == 0)
        {
            var emptyPayload = BuildBatchEnvelope(Array.Empty<object?>(), iter, bufIdx, endOfRowset);
            SendVerifiedSensitiveBatch(emptyPayload);
            return;
        }

        // Verify exact serialized MsgPack size stays strictly <= maxBatchWireBytes (192 KiB).
        // If actual MsgPack encoding ever exceeds maxBatchWireBytes due to multi-byte overhead,
        // bisect the chunk cleanly so no frame is ever dropped for exceeding the 192 KiB budget.
        var start = 0;
        var count = rows.Count;
        while (start < rows.Count)
        {
            var take = Math.Min(count, rows.Count - start);
            var slice = new List<object?>(take);
            for (var i = 0; i < take; i++) slice.Add(rows[start + i]);

            var isLast = start + take >= rows.Count;
            var payload = BuildBatchEnvelope(slice, iter, bufIdx, endOfRowset && isLast);
            var measured = MeasureMsgPackSize(payload);
            if (measured <= maxBatchWireBytes || take == 1)
            {
                if (measured > maxBatchWireBytes && take == 1)
                {
                    EmitWideRowChunks(rows[start], iter, bufIdx, endOfRowset && isLast);
                }
                else
                {
                    // M-12: Mark endOfRowset terminal batch non-droppable so UI never hangs waiting for stream completion.
                    sendEvent(payload, !(endOfRowset && isLast), true);
                }
                start += take;
                count = rows.Count - start;
            }
            else
            {
                count = Math.Max(1, take / 2);
            }
        }
    }

    private void SendVerifiedSensitiveBatch(Dictionary<string, object?> payload)
    {
        var size = MeasureMsgPackSize(payload);
        if (size <= maxBatchWireBytes)
        {
            var isEndOfRowset = payload.TryGetValue("endOfRowset", out var eor) && eor is true;
            sendEvent(payload, !isEndOfRowset, true);
        }
    }

    private Dictionary<string, object?> BuildBatchEnvelope(object rowsObj, int iter, int bufIdx, bool endOfRowset)
    {
        var seq = Interlocked.Increment(ref batchSeq);
        return new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["type"] = "execution.viewerBatch",
            ["runId"] = RunId,
            ["viewerId"] = ViewerId,
            ["seq"] = seq,
            ["iterationIndex"] = (long)iter,
            ["bufferIndex"] = (long)bufIdx,
            ["rows"] = rowsObj,
            ["totalRowsSeen"] = Interlocked.Read(ref totalRowsSeen),
            ["rowsSampled"] = Interlocked.Read(ref rowsSampled),
            ["truncatedCells"] = Interlocked.Read(ref truncatedCells),
            ["rowsCapped"] = Volatile.Read(ref rowsCapped),
            ["bytesCapped"] = Volatile.Read(ref bytesCapped),
            ["paused"] = IsPaused,
            ["endOfRowset"] = endOfRowset
        };
    }

    private void EmitStatus(string state)
    {
        var ev = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["type"] = "execution.viewerStatus",
            ["runId"] = RunId,
            ["viewerId"] = ViewerId,
            ["state"] = state,
            ["iterationIndex"] = (long)Math.Max(0, Volatile.Read(ref iterationIndex)),
            ["totalRowsSeen"] = Interlocked.Read(ref totalRowsSeen),
            ["rowsSampled"] = Interlocked.Read(ref rowsSampled)
        };
        sendEvent(ev, false, false);
    }

    internal static int MeasureMsgPackSize(object payload)
    {
        using var writer = new MsgPackWriter(256, sensitive: true);
        writer.WriteValue(payload, depth: 0);
        return writer.Length;
    }

    private static string ClampString(string value, int maxChars) =>
        value.Length <= maxChars ? value : value.Substring(0, maxChars);

    public void Dispose()
    {
        lock (stateGate)
        {
            if (disposed) return;
            disposed = true;
            detached = true;
            paused = false;
            stepPending = 0;
            try { detachEvent.Set(); } catch { }
            try { unblockEvent.Set(); } catch { }
        }
    }

    /// <summary>Final handle cleanup once the execution thread has exited ExecuteInMemory.</summary>
    public void ReleaseHandles()
    {
        Dispose();
        try { unblockEvent.Dispose(); } catch { }
        try { detachEvent.Dispose(); } catch { }
    }
}

/// <summary>
/// Process-wide thread-safe registry connecting dynamically emitted PipelineComponent taps (via TapViewerId)
/// and ssisHost.exec.viewerControl requests to active <see cref="DataViewerSession"/> instances.
/// </summary>
internal static class DataViewerSessionRegistry
{
    private static readonly ConcurrentDictionary<string, DataViewerSession> ViewersById = new(StringComparer.Ordinal);
    private static readonly ConcurrentDictionary<string, List<DataViewerSession>> ViewersByRun = new(StringComparer.Ordinal);
    private static readonly object RunGate = new();

    public static IReadOnlyList<DataViewerSession> RegisterRun(
        string runId,
        IReadOnlyList<DataViewerTapSpec> specs,
        CancellationToken runCancelToken,
        Action<object, bool, bool> sendEvent,
        long maxTotalHostTapBytes = DataViewerBudgetTracker.DefaultMaxBytes)
    {
        if (specs.Count == 0) return Array.Empty<DataViewerSession>();
        if (specs.Count > DataViewerSession.MaxViewersPerRun)
            throw new RequestException("INVALID_PARAMS", $"At most {DataViewerSession.MaxViewersPerRun} Data Viewers may be attached per run.");

        var budget = new DataViewerBudgetTracker(maxTotalHostTapBytes);
        var created = new List<DataViewerSession>(specs.Count);
        try
        {
            foreach (var spec in specs)
            {
                var session = new DataViewerSession(runId, spec, budget, runCancelToken, sendEvent);
                if (!ViewersById.TryAdd(spec.ViewerId, session))
                {
                    session.ReleaseHandles();
                    throw new RequestException("BUSY", $"Data Viewer '{spec.ViewerId}' is already active.");
                }
                created.Add(session);
            }

            lock (RunGate)
            {
                ViewersByRun[runId] = created;
            }
            return created;
        }
        catch
        {
            foreach (var session in created)
            {
                ViewersById.TryRemove(session.ViewerId, out _);
                session.ReleaseHandles();
            }
            throw;
        }
    }

    public static bool TryGetViewer(string viewerId, out DataViewerSession? session)
    {
        if (string.IsNullOrWhiteSpace(viewerId))
        {
            session = null;
            return false;
        }
        if (ViewersById.TryGetValue(viewerId.Trim(), out var found))
        {
            session = found;
            return true;
        }
        session = null;
        return false;
    }

    public static (bool Applied, bool Found, string State) Control(string runId, string viewerId, string action)
    {
        if (!ViewersById.TryGetValue(viewerId, out var session) || !string.Equals(session.RunId, runId, StringComparison.Ordinal))
            return (false, false, "not_found");

        var (applied, state) = session.ApplyControl(action);
        return (applied, true, state);
    }

    /// <summary>Immediately signals detach/unblock on all viewers for a run (called on Stop / CancelAll before wait).</summary>
    public static void UnblockRun(string runId)
    {
        List<DataViewerSession>? list;
        lock (RunGate)
        {
            ViewersByRun.TryGetValue(runId, out list);
        }
        if (list is null) return;
        foreach (var session in list)
            session.Dispose();
    }

    /// <summary>Has each viewer that a failure or Stop cut short send its final row counts. Call it once the package has ended.</summary>
    public static void ReportReleases(string runId)
    {
        List<DataViewerSession>? list;
        lock (RunGate)
        {
            ViewersByRun.TryGetValue(runId, out list);
        }
        if (list is null) return;
        foreach (var session in list)
            session.ReportRelease();
    }

    /// <summary>Unregisters and disposes wait handles for all viewers of a run after ExecuteInMemory finishes.</summary>
    public static void UnregisterRun(string runId)
    {
        List<DataViewerSession>? list;
        lock (RunGate)
        {
            ViewersByRun.TryRemove(runId, out list);
        }
        if (list is null) return;
        foreach (var session in list)
        {
            ViewersById.TryRemove(session.ViewerId, out _);
            session.ReleaseHandles();
        }
    }

    public static void UnblockAll()
    {
        foreach (var session in ViewersById.Values)
            session.Dispose();
    }
}
