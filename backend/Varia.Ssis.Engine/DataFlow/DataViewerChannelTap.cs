using System.Collections.Concurrent;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Varia.Ssis.Engine.Telemetry;

namespace Varia.Ssis.Engine.DataFlow;

/// <summary>
/// Specification of one native in-process Live Data Viewer tap attached to a Data Flow path
/// (zero XML mutation or COM splicing).
/// </summary>
public sealed record DataViewerTapSpec(
    string ViewerId,
    string TaskId,
    string PathId,
    string PathName,
    string? StartId = null,
    string? EndId = null,
    bool StartPaused = false);

/// <summary>Shared byte budget across all live Data Viewer taps in a single run (32 MiB cap).</summary>
public sealed class DataViewerBudgetTracker
{
    public const long DefaultMaxBytes = 32L * 1024 * 1024;

    private readonly long _maxBytes;
    private long _usedBytes;

    public DataViewerBudgetTracker(long maxBytes = DefaultMaxBytes)
    {
        _maxBytes = Math.Max(1024, maxBytes);
    }

    public long MaxBytes => _maxBytes;
    public long UsedBytes => Interlocked.Read(ref _usedBytes);

    public bool TryConsume(long bytes)
    {
        if (bytes <= 0) return true;
        while (true)
        {
            var current = Interlocked.Read(ref _usedBytes);
            if (current + bytes > _maxBytes) return false;
            if (Interlocked.CompareExchange(ref _usedBytes, current + bytes, current) == current)
            {
                return true;
            }
        }
    }
}

/// <summary>
/// Native in-process Live Data Viewer session matching <c>Varia.SsisHost</c>'s <c>DataViewerSession</c>
/// protocol contract with zero XML/COM splicing:
/// - 512-column / 50,000-row / 32 MiB bounds
/// - 4,000-char cell clamp and &lt;= 192 KiB serialized batch payloads (with sensitive buffer zeroing)
/// - Deadlock-proof <c>Pause</c> / <c>Resume</c> / <c>Step</c> (<c>stepBuffer</c>) / <c>Detach</c> backpressure.
/// </summary>
public sealed class NativeDataViewerSession : IDisposable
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

    private readonly object _stateGate = new();
    private TaskCompletionSource<bool>? _resumeWaiter;
    private CancellationToken _runCancelToken;
    private Action<DataViewerEventEnvelope> _emitEvent;
    private readonly Action<byte[]>? _sensitiveBufferZeroHook;
    private readonly DataViewerBudgetTracker _budget;
    private readonly int _maxRows;
    private readonly int _maxBatchWireBytes;

    private bool _paused;
    private int _stepPending;
    private bool _detached;
    private bool _releasePending;
    /// <summary>The path ended normally: a component that fails later has nothing to add.</summary>
    private bool _settled;
    private bool _disposed;
    private bool _pausedAnnounced;
    private int _iterationIndex;
    private int _bufferIndex;
    private long _batchSeq;
    private long _totalRowsSeen;
    private long _rowsSampled;
    private long _truncatedCells;
    private bool _rowsCapped;
    private bool _bytesCapped;
    private int _activeColumnCount;
    private bool _columnsTruncated;
    private long _zeroedSensitiveBuffers;

    public NativeDataViewerSession(
        string runId,
        DataViewerTapSpec spec,
        DataViewerBudgetTracker budget,
        CancellationToken runCancelToken,
        Action<DataViewerEventEnvelope> emitEvent,
        int maxRows = MaxRowsPerViewer,
        int maxBatchWireBytes = MaxBatchWireBytes,
        Action<byte[]>? sensitiveBufferZeroHook = null)
    {
        RunId = runId ?? throw new ArgumentNullException(nameof(runId));
        Spec = spec ?? throw new ArgumentNullException(nameof(spec));
        _budget = budget ?? throw new ArgumentNullException(nameof(budget));
        _runCancelToken = runCancelToken;
        _emitEvent = emitEvent ?? throw new ArgumentNullException(nameof(emitEvent));
        _sensitiveBufferZeroHook = sensitiveBufferZeroHook;
        _maxRows = Math.Clamp(maxRows, 1, MaxRowsPerViewer);
        _maxBatchWireBytes = Math.Clamp(maxBatchWireBytes, 4 * 1024, MaxBatchWireBytes);

        _paused = spec.StartPaused;
    }

    /// <summary>
    /// Rebinds cancellation token and telemetry sink when a Data Flow Task re-executes inside a
    /// Control Flow loop (<c>ForLoop</c>/<c>ForEachLoop</c>), preserving <see cref="IterationIndex"/>,
    /// sampled totals, and pause state across iterations.
    /// </summary>
    internal void RebindIteration(CancellationToken runCancelToken, Action<DataViewerEventEnvelope> emitEvent)
    {
        lock (_stateGate)
        {
            _runCancelToken = runCancelToken;
            _emitEvent = emitEvent ?? throw new ArgumentNullException(nameof(emitEvent));
        }
    }

    public string RunId { get; }
    public string ViewerId => Spec.ViewerId;
    public DataViewerTapSpec Spec { get; }
    public int IterationIndex => Volatile.Read(ref _iterationIndex);
    public long TotalRowsSeen => Interlocked.Read(ref _totalRowsSeen);
    public long RowsSampled => Interlocked.Read(ref _rowsSampled);
    public bool IsRowsCapped => Volatile.Read(ref _rowsCapped);
    public bool IsBytesCapped => Volatile.Read(ref _bytesCapped);
    public bool IsSamplingCapped => Volatile.Read(ref _rowsCapped) || Volatile.Read(ref _bytesCapped);
    public long ZeroedSensitiveBufferCount => Interlocked.Read(ref _zeroedSensitiveBuffers);

    public bool IsPaused
    {
        get { lock (_stateGate) return _paused && !_detached && !_disposed; }
    }

    public bool IsDetached
    {
        get { lock (_stateGate) return _detached || _disposed; }
    }

    /// <summary>Applies viewer control action: <c>pause</c> | <c>resume</c> | <c>stepBuffer</c>/<c>step</c> | <c>detach</c>.</summary>
    public (bool Applied, string State) ApplyControl(string action)
    {
        var emitStatus = false;
        string state;
        TaskCompletionSource<bool>? waiterToSignal = null;
        var signalResult = true;

        lock (_stateGate)
        {
            if (_disposed || _detached)
            {
                return (false, "detached");
            }

            switch (action.Trim())
            {
                case "pause":
                case "Pause":
                    _paused = true;
                    if (_stepPending <= 0)
                    {
                        _stepPending = 0;
                    }
                    _pausedAnnounced = true;
                    state = "paused";
                    emitStatus = true;
                    break;

                case "resume":
                case "Resume":
                    _paused = false;
                    _stepPending = 0;
                    _pausedAnnounced = false;
                    waiterToSignal = _resumeWaiter;
                    _resumeWaiter = null;
                    signalResult = true;
                    state = "streaming";
                    emitStatus = true;
                    break;

                case "stepBuffer":
                case "step":
                case "Step":
                    _paused = true;
                    _stepPending++;
                    _pausedAnnounced = false;
                    waiterToSignal = _resumeWaiter;
                    _resumeWaiter = null;
                    signalResult = true;
                    state = "stepping";
                    emitStatus = true;
                    break;

                case "detach":
                case "Detach":
                    _detached = true;
                    _paused = false;
                    _stepPending = 0;
                    waiterToSignal = _resumeWaiter;
                    _resumeWaiter = null;
                    signalResult = false;
                    state = "detached";
                    emitStatus = true;
                    break;

                default:
                    throw new ArgumentException($"Unknown Data Viewer control action '{action}'.", nameof(action));
            }
        }

        waiterToSignal?.TrySetResult(signalResult);

        if (emitStatus)
        {
            EmitStatus(state);
        }

        return (true, state);
    }

    /// <summary>
    /// Lets the pipeline go on because the run is failing or stopping, which is not a user's Detach. Taps can still be
    /// counting rows, so <see cref="ReportRelease"/> says it once they have ended.
    /// </summary>
    public void Release()
    {
        TaskCompletionSource<bool>? waiterToSignal;
        lock (_stateGate)
        {
            if (_disposed || _detached || _settled) return;
            _detached = true;
            _releasePending = true;
            _paused = false;
            _stepPending = 0;
            waiterToSignal = _resumeWaiter;
            _resumeWaiter = null;
        }
        waiterToSignal?.TrySetResult(false);
    }

    /// <summary>Sends the final row counts of a released session, once.</summary>
    public void ReportRelease()
    {
        lock (_stateGate)
        {
            if (!_releasePending) return;
            _releasePending = false;
        }
        EmitStatus("released");
    }

    public void OnPreExecute(PipelineSchema schema)
    {
        var iter = Interlocked.Increment(ref _iterationIndex);
        lock (_stateGate) _settled = false;
        var cappedCols = Math.Min(schema.Count, MaxColumns);
        var truncated = schema.Count > MaxColumns;

        var colsPayload = BuildColumnsMetaPayload(schema, cappedCols, maxNameChars: 128, maxLineageChars: 512);
        var ev = BuildViewerMetaEnvelope(iter, colsPayload, truncated);
        var size = MeasureAndZeroSensitivePayload(ev, sensitive: false);

        if (size > _maxBatchWireBytes)
        {
            // First compact long names/lineageIds before dropping columns.
            colsPayload = BuildColumnsMetaPayload(schema, cappedCols, maxNameChars: 64, maxLineageChars: 128);
            ev = BuildViewerMetaEnvelope(iter, colsPayload, truncated);
            size = MeasureAndZeroSensitivePayload(ev, sensitive: false);
        }

        if (size > _maxBatchWireBytes && cappedCols > 0)
        {
            // Binary-search largest column prefix whose execution.viewerMeta stays <= _maxBatchWireBytes.
            truncated = true;
            var lo = 0;
            var hi = cappedCols;
            var bestCount = 0;
            while (lo <= hi)
            {
                var mid = lo + ((hi - lo) / 2);
                var candidateCols = BuildColumnsMetaPayload(schema, mid, maxNameChars: 64, maxLineageChars: 128);
                var candidateEv = BuildViewerMetaEnvelope(iter, candidateCols, columnsTruncated: true);
                var candidateSize = MeasureAndZeroSensitivePayload(candidateEv, sensitive: false);
                if (candidateSize <= _maxBatchWireBytes)
                {
                    bestCount = mid;
                    lo = mid + 1;
                }
                else
                {
                    hi = mid - 1;
                }
            }

            cappedCols = bestCount;
            colsPayload = BuildColumnsMetaPayload(schema, cappedCols, maxNameChars: 64, maxLineageChars: 128);
            ev = BuildViewerMetaEnvelope(iter, colsPayload, columnsTruncated: true);
            size = MeasureAndZeroSensitivePayload(ev, sensitive: false);
        }

        Volatile.Write(ref _columnsTruncated, truncated);
        Volatile.Write(ref _activeColumnCount, cappedCols);
        EmitEnvelope(new DataViewerEventEnvelope(ev, Droppable: false, Sensitive: false, SerializedByteSize: size));
    }

    private static List<object?> BuildColumnsMetaPayload(PipelineSchema schema, int count, int maxNameChars, int maxLineageChars)
    {
        var colsPayload = new List<object?>(count);
        for (var i = 0; i < count; i++)
        {
            var c = schema[i];
            var colMap = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["name"] = ClampString(c.Name, maxNameChars),
                ["lineageId"] = ClampString(c.LineageId, maxLineageChars),
                ["dataType"] = ClampString(c.DataType.ToSsisString(), 64),
            };
            if (c.DataType.Length.HasValue) colMap["length"] = (long)c.DataType.Length.Value;
            if (c.DataType.Precision.HasValue) colMap["precision"] = (long)c.DataType.Precision.Value;
            if (c.DataType.Scale.HasValue) colMap["scale"] = (long)c.DataType.Scale.Value;
            colsPayload.Add(colMap);
        }
        return colsPayload;
    }

    private Dictionary<string, object?> BuildViewerMetaEnvelope(int iter, List<object?> colsPayload, bool columnsTruncated) =>
        new(StringComparer.Ordinal)
        {
            ["type"] = "execution.viewerMeta",
            ["runId"] = RunId,
            ["viewerId"] = ViewerId,
            ["taskId"] = Spec.TaskId,
            ["pathId"] = Spec.PathId,
            ["pathName"] = Spec.PathName,
            ["iterationIndex"] = (long)iter,
            ["columns"] = colsPayload,
            ["optimizedOutCount"] = 0L,
            ["columnsTruncated"] = columnsTruncated,
            ["paused"] = IsPaused,
        };

    public bool WaitBeforeBuffer() =>
        WaitBeforeBufferAsync(CancellationToken.None).AsTask().GetAwaiter().GetResult();

    public async ValueTask<bool> WaitBeforeBufferAsync(CancellationToken cancellationToken = default)
    {
        while (true)
        {
            var shouldAnnouncePause = false;
            Task<bool> waitTask;
            CancellationToken runCt;

            lock (_stateGate)
            {
                runCt = _runCancelToken;
                if (_detached || _disposed || runCt.IsCancellationRequested || cancellationToken.IsCancellationRequested)
                {
                    return false;
                }

                if (!_paused)
                {
                    return true;
                }

                if (_stepPending > 0)
                {
                    _stepPending--;
                    return true;
                }

                if (!_pausedAnnounced)
                {
                    _pausedAnnounced = true;
                    shouldAnnouncePause = true;
                }

                _resumeWaiter ??= new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                waitTask = _resumeWaiter.Task;
            }

            if (shouldAnnouncePause)
            {
                EmitStatus("paused");
            }

            try
            {
                bool resumed;
                if (!cancellationToken.CanBeCanceled)
                {
                    resumed = await waitTask.WaitAsync(runCt).ConfigureAwait(false);
                }
                else if (!runCt.CanBeCanceled)
                {
                    resumed = await waitTask.WaitAsync(cancellationToken).ConfigureAwait(false);
                }
                else
                {
                    using var linked = CancellationTokenSource.CreateLinkedTokenSource(runCt, cancellationToken);
                    resumed = await waitTask.WaitAsync(linked.Token).ConfigureAwait(false);
                }

                if (!resumed)
                {
                    return false;
                }
            }
            catch (OperationCanceledException)
            {
                return false;
            }
        }
    }

    public void OnBatch(PipelineBatch batch) =>
        OnBatchAsync(batch, CancellationToken.None).AsTask().GetAwaiter().GetResult();

    public async ValueTask OnBatchAsync(PipelineBatch batch, CancellationToken cancellationToken = default)
    {
        if (IsDetached || IsRunCancelled(cancellationToken)) return;
        if (!await WaitBeforeBufferAsync(cancellationToken).ConfigureAwait(false)) return;

        var bufIdx = Interlocked.Increment(ref _bufferIndex);
        var iter = Math.Max(1, Volatile.Read(ref _iterationIndex));
        var incomingCount = batch.RowCount;

        if (incomingCount > 0)
        {
            Interlocked.Add(ref _totalRowsSeen, incomingCount);
        }

        if (IsSamplingCapped)
        {
            var shouldEmitPaused = ComputePostBufferPausedState();
            if (batch.EndOfRowset || shouldEmitPaused)
            {
                EmitBatchChunk([], iter, bufIdx, batch.EndOfRowset);
            }
            if (shouldEmitPaused)
            {
                EmitStatus("paused");
            }
            return;
        }

        if (incomingCount == 0)
        {
            if (batch.EndOfRowset)
            {
                EmitBatchChunk([], iter, bufIdx, endOfRowset: true);
            }
            if (ComputePostBufferPausedState())
            {
                EmitStatus("paused");
            }
            return;
        }

        var colCount = Math.Min(MaxColumns, _activeColumnCount > 0 ? _activeColumnCount : batch.Columns.Length);
        var currentBatch = new List<(long RowIndex, List<object?> Cells)>();
        var currentBatchEstimatedBytes = EnvelopeHeadroomBytes;
        var emittedEndOfRowset = false;

        for (var r = 0; r < incomingCount; r++)
        {
            if (IsDetached || IsRunCancelled(cancellationToken)) break;

            var sampledSoFar = Interlocked.Read(ref _rowsSampled);
            if (sampledSoFar >= _maxRows)
            {
                Volatile.Write(ref _rowsCapped, true);
                break;
            }

            var sanitized = new List<object?>(colCount);
            long rowUtf8Bytes = 16;

            for (var c = 0; c < colCount; c++)
            {
                var cell = FormatCell(batch.Columns[c], r);
                if (cell is null)
                {
                    sanitized.Add(null);
                    rowUtf8Bytes += 5;
                    continue;
                }

                if (cell.Length > MaxCellChars)
                {
                    cell = cell[..MaxCellChars];
                    Interlocked.Increment(ref _truncatedCells);
                }

                sanitized.Add(cell);
                rowUtf8Bytes += Encoding.UTF8.GetByteCount(cell) + 6;
            }

            if (!_budget.TryConsume(rowUtf8Bytes))
            {
                Volatile.Write(ref _bytesCapped, true);
                break;
            }

            if (EnvelopeHeadroomBytes + rowUtf8Bytes > _maxBatchWireBytes)
            {
                if (currentBatch.Count > 0)
                {
                    EmitBatchChunk(currentBatch, iter, bufIdx, endOfRowset: false);
                    currentBatch = [];
                    currentBatchEstimatedBytes = EnvelopeHeadroomBytes;
                }
                var wideRowIdx = Interlocked.Increment(ref _rowsSampled) - 1;
                var isWideEnd = batch.EndOfRowset && r == incomingCount - 1;
                EmitWideRowChunks(sanitized, wideRowIdx, iter, bufIdx, endOfRowset: isWideEnd);
                if (isWideEnd) emittedEndOfRowset = true;
                continue;
            }

            if (currentBatch.Count >= MaxBatchRows
                || (currentBatch.Count > 0 && currentBatchEstimatedBytes + rowUtf8Bytes > _maxBatchWireBytes))
            {
                EmitBatchChunk(currentBatch, iter, bufIdx, endOfRowset: false);
                currentBatch = [];
                currentBatchEstimatedBytes = EnvelopeHeadroomBytes;
            }

            var rowIdx = Interlocked.Increment(ref _rowsSampled) - 1;
            currentBatch.Add((rowIdx, sanitized));
            currentBatchEstimatedBytes += (int)rowUtf8Bytes;
        }

        if (currentBatch.Count > 0 || (batch.EndOfRowset && !emittedEndOfRowset))
        {
            EmitBatchChunk(currentBatch, iter, bufIdx, batch.EndOfRowset && !emittedEndOfRowset);
        }

        if (ComputePostBufferPausedState())
        {
            EmitStatus("paused");
        }
    }

    public void OnPostExecute()
    {
        if (IsRunCancelled(CancellationToken.None)) return;
        lock (_stateGate)
        {
            if (_detached || _disposed) return;
            _settled = true;
        }
        EmitStatus("completed");
    }

    private bool IsRunCancelled(CancellationToken ct)
    {
        CancellationToken runCt;
        lock (_stateGate) runCt = _runCancelToken;
        return runCt.IsCancellationRequested || ct.IsCancellationRequested;
    }

    private void EmitEnvelope(DataViewerEventEnvelope env)
    {
        Action<DataViewerEventEnvelope> sink;
        lock (_stateGate) sink = _emitEvent;
        sink(env);
    }

    private bool ComputePostBufferPausedState()
    {
        lock (_stateGate)
        {
            if (_paused && _stepPending == 0 && !_detached && !_disposed)
            {
                _pausedAnnounced = true;
                return true;
            }
            return false;
        }
    }

    private void EmitWideRowChunks(List<object?> fullRow, long rowIndex, int iter, int bufIdx, bool endOfRowset)
    {
        var totalCols = fullRow.Count;
        var colStart = 0;

        while (colStart < totalCols)
        {
            var estimatedEnd = colStart;
            var sliceBytes = EnvelopeHeadroomBytes + 128;
            while (estimatedEnd < totalCols)
            {
                var cell = fullRow[estimatedEnd];
                var cellBytes = cell is string s ? Encoding.UTF8.GetByteCount(s) + 6 : 5;
                if (estimatedEnd > colStart && sliceBytes + cellBytes > _maxBatchWireBytes) break;
                sliceBytes += cellBytes;
                estimatedEnd++;
            }

            var take = Math.Max(1, estimatedEnd - colStart);
            while (true)
            {
                var slice = new List<object?>(take);
                for (var i = 0; i < take; i++) slice.Add(fullRow[colStart + i]);

                var isFinal = colStart + take >= totalCols;
                var payload = BuildWideRowPayload(slice, rowIndex, colStart, totalCols, isFinal, iter, bufIdx, isFinal && endOfRowset);
                var measured = MeasureAndZeroSensitivePayload(payload, sensitive: true);

                if (measured <= _maxBatchWireBytes)
                {
                    EmitEnvelope(new DataViewerEventEnvelope(payload, Droppable: false, Sensitive: true, SerializedByteSize: measured));
                    colStart += take;
                    break;
                }

                if (take == 1)
                {
                    // Single cell exceeded wire budget (e.g., dense JSON escaping or tiny wire cap):
                    // binary-search largest string prefix that fits strictly within _maxBatchWireBytes.
                    if (slice[0] is string oversizeStr && oversizeStr.Length > 0)
                    {
                        var lo = 0;
                        var hi = oversizeStr.Length;
                        var bestLen = 0;
                        while (lo <= hi)
                        {
                            var mid = lo + ((hi - lo) / 2);
                            var candSlice = new List<object?>(1) { oversizeStr[..mid] };
                            var candPayload = BuildWideRowPayload(candSlice, rowIndex, colStart, totalCols, isFinal, iter, bufIdx, isFinal && endOfRowset);
                            var candSize = MeasureAndZeroSensitivePayload(candPayload, sensitive: true);
                            if (candSize <= _maxBatchWireBytes)
                            {
                                bestLen = mid;
                                lo = mid + 1;
                            }
                            else
                            {
                                hi = mid - 1;
                            }
                        }

                        if (bestLen < oversizeStr.Length)
                        {
                            Interlocked.Increment(ref _truncatedCells);
                        }
                        slice[0] = oversizeStr[..bestLen];
                        payload = BuildWideRowPayload(slice, rowIndex, colStart, totalCols, isFinal, iter, bufIdx, isFinal && endOfRowset);
                        measured = MeasureAndZeroSensitivePayload(payload, sensitive: true);
                    }

                    EmitEnvelope(new DataViewerEventEnvelope(payload, Droppable: false, Sensitive: true, SerializedByteSize: measured));
                    colStart += take;
                    break;
                }

                take = Math.Max(1, take / 2);
            }
        }
    }

    private Dictionary<string, object?> BuildWideRowPayload(
        List<object?> slice,
        long rowIndex,
        int colStart,
        int totalCols,
        bool isFinal,
        int iter,
        int bufIdx,
        bool endOfRowset)
    {
        var payload = BuildBatchEnvelope(Array.Empty<object?>(), iter, bufIdx, endOfRowset);
        payload["wideRow"] = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["rowIndex"] = rowIndex,
            ["colOffset"] = (long)colStart,
            ["totalCols"] = (long)totalCols,
            ["cells"] = slice,
            ["done"] = isFinal,
        };
        return payload;
    }

    private void EmitBatchChunk(IReadOnlyList<(long RowIndex, List<object?> Cells)> rows, int iter, int bufIdx, bool endOfRowset)
    {
        if (rows.Count == 0)
        {
            var emptyPayload = BuildBatchEnvelope(Array.Empty<object?>(), iter, bufIdx, endOfRowset);
            var size = MeasureAndZeroSensitivePayload(emptyPayload, sensitive: true);
            if (size <= _maxBatchWireBytes)
            {
                EmitEnvelope(new DataViewerEventEnvelope(emptyPayload, Droppable: true, Sensitive: true, SerializedByteSize: size));
            }
            return;
        }

        var start = 0;
        var count = rows.Count;
        while (start < rows.Count)
        {
            var take = Math.Min(count, rows.Count - start);
            var slice = new List<object?>(take);
            for (var i = 0; i < take; i++) slice.Add(rows[start + i].Cells);

            var isLast = start + take >= rows.Count;
            var payload = BuildBatchEnvelope(slice, iter, bufIdx, endOfRowset && isLast);
            var measured = MeasureAndZeroSensitivePayload(payload, sensitive: true);
            if (measured <= _maxBatchWireBytes || take == 1)
            {
                if (measured > _maxBatchWireBytes && take == 1)
                {
                    EmitWideRowChunks(rows[start].Cells, rows[start].RowIndex, iter, bufIdx, endOfRowset && isLast);
                }
                else
                {
                    EmitEnvelope(new DataViewerEventEnvelope(payload, Droppable: true, Sensitive: true, SerializedByteSize: measured));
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

    private Dictionary<string, object?> BuildBatchEnvelope(object rowsObj, int iter, int bufIdx, bool endOfRowset)
    {
        var seq = Interlocked.Increment(ref _batchSeq);
        return new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["type"] = "execution.viewerBatch",
            ["runId"] = RunId,
            ["viewerId"] = ViewerId,
            ["seq"] = seq,
            ["iterationIndex"] = (long)iter,
            ["bufferIndex"] = (long)bufIdx,
            ["rows"] = rowsObj,
            ["totalRowsSeen"] = Interlocked.Read(ref _totalRowsSeen),
            ["rowsSampled"] = Interlocked.Read(ref _rowsSampled),
            ["truncatedCells"] = Interlocked.Read(ref _truncatedCells),
            ["rowsCapped"] = Volatile.Read(ref _rowsCapped),
            ["bytesCapped"] = Volatile.Read(ref _bytesCapped),
            ["paused"] = IsPaused,
            ["endOfRowset"] = endOfRowset,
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
            ["iterationIndex"] = (long)Math.Max(0, Volatile.Read(ref _iterationIndex)),
            ["totalRowsSeen"] = Interlocked.Read(ref _totalRowsSeen),
            ["rowsSampled"] = Interlocked.Read(ref _rowsSampled),
        };
        var size = MeasureAndZeroSensitivePayload(ev, sensitive: false);
        EmitEnvelope(new DataViewerEventEnvelope(ev, Droppable: false, Sensitive: false, SerializedByteSize: size));
    }

    private int MeasureAndZeroSensitivePayload(Dictionary<string, object?> payload, bool sensitive)
    {
        var bytes = JsonSerializer.SerializeToUtf8Bytes(payload);
        var length = bytes.Length;
        if (sensitive)
        {
            CryptographicOperations.ZeroMemory(bytes);
            Interlocked.Increment(ref _zeroedSensitiveBuffers);
            _sensitiveBufferZeroHook?.Invoke(bytes);
        }
        return length;
    }

    private static string? FormatCell(PipelineColumnBuffer column, int row)
    {
        if (column.IsNull(row)) return null;
        var value = column.GetValueAsObject(row);
        if (value is null) return null;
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
        if (value is IFormattable fmt) return fmt.ToString(null, CultureInfo.InvariantCulture);
        return value.ToString();
    }

    public static string FormatBinarySummary(byte[] bytes)
    {
        var previewLen = Math.Min(bytes.Length, MaxBlobPreviewBytes);
        var sb = new StringBuilder(previewLen * 2 + 28);
        sb.Append("[0x");
        for (var i = 0; i < previewLen; i++)
        {
            sb.Append(bytes[i].ToString("X2", CultureInfo.InvariantCulture));
        }
        if (bytes.Length > previewLen) sb.Append("...");
        sb.Append(" (");
        sb.Append(bytes.Length.ToString(CultureInfo.InvariantCulture));
        sb.Append(bytes.Length == 1 ? " byte)]" : " bytes)]");
        return sb.ToString();
    }

    private static string ClampString(string value, int maxChars) =>
        value.Length <= maxChars ? value : value[..maxChars];

    public void Dispose()
    {
        TaskCompletionSource<bool>? waiterToSignal;
        lock (_stateGate)
        {
            if (_disposed) return;
            _disposed = true;
            _detached = true;
            _paused = false;
            _stepPending = 0;
            waiterToSignal = _resumeWaiter;
            _resumeWaiter = null;
        }
        waiterToSignal?.TrySetResult(false);
    }
}

/// <summary>
/// In-process Data Viewer channel tap wrapping one Data Flow path with zero XML/COM splicing.
/// </summary>
public sealed class DataViewerChannelTap
{
    public DataViewerChannelTap(NativeDataViewerSession session)
    {
        Session = session ?? throw new ArgumentNullException(nameof(session));
    }

    public NativeDataViewerSession Session { get; }

    public void NotifySchema(PipelineSchema schema) => Session.OnPreExecute(schema);

    public void TapBatch(PipelineBatch batch) => Session.OnBatch(batch);

    public ValueTask TapBatchAsync(PipelineBatch batch, CancellationToken cancellationToken) =>
        Session.OnBatchAsync(batch, cancellationToken);

    public void Complete() => Session.OnPostExecute();

    public void Cancel() => Session.Release();
}

/// <summary>
/// Thread-safe run-scoped controller allowing concurrent <c>Pause</c>, <c>Resume</c>, <c>Step</c>,
/// and <c>Detach</c> commands against native in-process Data Viewer taps while a Data Flow executes.
/// </summary>
public sealed class NativeDataViewerController : IDisposable
{
    private readonly ConcurrentDictionary<string, NativeDataViewerSession> _sessions = new(StringComparer.Ordinal);
    private readonly DataViewerBudgetTracker _budget;

    public NativeDataViewerController(long maxTotalTapBytes = DataViewerBudgetTracker.DefaultMaxBytes)
    {
        _budget = new DataViewerBudgetTracker(maxTotalTapBytes);
    }

    public DataViewerBudgetTracker Budget => _budget;

    public NativeDataViewerSession GetOrRegister(
        string runId,
        DataViewerTapSpec spec,
        CancellationToken runCancelToken,
        Action<DataViewerEventEnvelope> emitEvent,
        int maxRows = NativeDataViewerSession.MaxRowsPerViewer,
        int maxBatchWireBytes = NativeDataViewerSession.MaxBatchWireBytes,
        Action<byte[]>? sensitiveBufferZeroHook = null)
    {
        if (_sessions.TryGetValue(spec.ViewerId, out var existing))
        {
            if (!existing.IsDetached)
            {
                existing.RebindIteration(runCancelToken, emitEvent);
                return existing;
            }
            _sessions.TryRemove(new KeyValuePair<string, NativeDataViewerSession>(spec.ViewerId, existing));
        }

        return Register(runId, spec, runCancelToken, emitEvent, maxRows, maxBatchWireBytes, sensitiveBufferZeroHook);
    }

    public NativeDataViewerSession Register(
        string runId,
        DataViewerTapSpec spec,
        CancellationToken runCancelToken,
        Action<DataViewerEventEnvelope> emitEvent,
        int maxRows = NativeDataViewerSession.MaxRowsPerViewer,
        int maxBatchWireBytes = NativeDataViewerSession.MaxBatchWireBytes,
        Action<byte[]>? sensitiveBufferZeroHook = null)
    {
        if (_sessions.Count >= NativeDataViewerSession.MaxViewersPerRun)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.DataFlowFailed,
                $"At most {NativeDataViewerSession.MaxViewersPerRun} native Data Viewers may be attached per run.");
        }

        var session = new NativeDataViewerSession(
            runId,
            spec,
            _budget,
            runCancelToken,
            emitEvent,
            maxRows,
            maxBatchWireBytes,
            sensitiveBufferZeroHook);
        if (!_sessions.TryAdd(spec.ViewerId, session))
        {
            session.Dispose();
            throw new SsisEngineException(
                SsisEngineErrorCodes.DataFlowFailed,
                $"Data Viewer '{spec.ViewerId}' is already registered on this run.");
        }
        return session;
    }

    public bool TryGetSession(string viewerId, out NativeDataViewerSession? session) =>
        _sessions.TryGetValue(viewerId, out session);

    public (bool Applied, bool Found, string State) Control(string viewerId, string action)
    {
        if (!_sessions.TryGetValue(viewerId, out var session))
        {
            return (false, false, "not_found");
        }
        var (applied, state) = session.ApplyControl(action);
        return (applied, true, state);
    }

    public void UnblockAll()
    {
        foreach (var session in _sessions.Values)
        {
            session.Release();
        }
    }

    public void Dispose()
    {
        foreach (var session in _sessions.Values)
        {
            try { session.Dispose(); } catch { }
        }
        _sessions.Clear();
    }
}
