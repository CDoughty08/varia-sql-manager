namespace Varia.Backend.Results;

/// <summary>A query's EVENT frames (docs/ipc.md): resultSet.opened and resultSet.closed as they happen, progress at most
/// 10 times a second (latest value wins), and stored messages every 100 ms or 64 KiB. It never blocks the query task:
/// emitting only queues a frame, and progress is sampled by a timer, except that a sealed page is reported at once when
/// no progress went out in the last 100 ms, and a set's first sealed page always at once, so the first rows of every set
/// become readable without waiting for a tick. Disposing
/// flushes, and nothing is emitted after that, so every event precedes the query's summary. The summary stays
/// authoritative; progress and messages may be dropped when main is not reading.</summary>
internal sealed class QueryEventSink : IDisposable
{
    public const int MaxProgressResults = 64;
    private const int FlushBytes = 64 * 1024;
    /// <summary>Hard ceiling per droppable messages EVENT frame, safely under ProtocolLimits.EventBody (256 KiB).</summary>
    internal const int MaxEventBytes = 192 * 1024;
    private const int IntervalMs = 100;
    // Ticks run more often than events may go out, so a report held back by the 100 ms spacing is not late by a whole period.
    private const int TickMs = 25;
    private readonly Action<object, bool>? emit;
    private readonly object gate = new();
    private readonly List<ResultSetBuffer> open = [];
    private readonly List<MessageEntry> messages = [];
    private readonly HashSet<uint> firstSeals = [];
    private readonly Timer? timer;
    private int pendingBytes;
    private long lastProgress, lastFlush;
    private volatile bool dirty;
    private int ticking;
    private bool stopped;
    private int completedBatches, totalBatches, batchNumber, iteration;

    /// <param name="emit">Queues an event body; the flag marks events that may be dropped. Null discards everything.</param>
    public QueryEventSink(Action<object, bool>? emit)
    {
        this.emit = emit;
        if (emit is not null) timer = new Timer(_ => Tick(), null, TickMs, TickMs);
    }

    public void SessionOpened(int spid, string? login)
    {
        lock (gate) Emit(new { Type = "session.opened", Spid = spid, Login = login }, false);
    }

    public void Stopping(string? targetKey, string? closeId, int? spid, bool rollingBack)
    {
        lock (gate)
            if (!stopped) Emit(new { Type = "query.stopping", TargetKey = targetKey, CloseId = closeId, Spid = spid, RollingBack = rollingBack }, false);
    }

    /// <summary>query.job: a BigQuery request's top-level job as it starts and finishes (essential, never dropped).</summary>
    public void Job(object body)
    {
        lock (gate)
        {
            if (stopped) return;
            FlushMessages();
            Emit(body, false);
        }
    }

    public void Opened(ResultSetBuffer set)
    {
        lock (gate)
        {
            open.Add(set);
            Emit(new { Type = "resultSet.opened", Descriptor = set.Describe() }, false);
        }
    }

    /// <summary>resultSet.residence: a BigQuery set switched between memory and windowed (a misestimate, Load into memory),
    /// with its new descriptor and revision. Essential: a dropped one would leave the grid reading released pages.</summary>
    public void Residence(ResultSetBuffer set)
    {
        lock (gate)
        {
            if (!open.Contains(set)) open.Add(set);
            Emit(new { Type = "resultSet.residence", Descriptor = set.Describe() }, false);
        }
    }

    /// <summary>resultSet.meta: non-droppable metadata update for a stored result (e.g. rolledBackPreview after Phase 2 rollback).</summary>
    public void ResultSetMeta(uint resultId, bool rolledBackPreview)
    {
        lock (gate)
        {
            if (stopped) return;
            Emit(new ResultSetMetaEvent(resultId, rolledBackPreview), droppable: false);
        }
    }

    private const int MaxTargetStateErrorCodeChars = 64;
    private const int MaxTargetStateErrorMessageChars = 2000;

    private static string TruncateSafe(string value, int maxChars)
    {
        if (value.Length <= maxChars) return value;
        var len = maxChars;
        if (len > 0 && char.IsHighSurrogate(value[len - 1])) len--;
        return value[..len];
    }

    /// <summary>multiQuery.targetState: per-target execution state; terminal phases flush messages and are non-droppable.</summary>
    public void TargetState(MultiQueryTargetStateEvent state)
    {
        var normalizedCode = string.IsNullOrWhiteSpace(state.ErrorCode)
            ? null
            : TruncateSafe(state.ErrorCode, MaxTargetStateErrorCodeChars);
        var normalizedMessage = state.ErrorMessage is null
            ? null
            : TruncateSafe(state.ErrorMessage, MaxTargetStateErrorMessageChars);
        if (!string.Equals(normalizedCode, state.ErrorCode, StringComparison.Ordinal)
            || !string.Equals(normalizedMessage, state.ErrorMessage, StringComparison.Ordinal))
        {
            state = state with { ErrorCode = normalizedCode, ErrorMessage = normalizedMessage };
        }
        lock (gate)
        {
            if (stopped) return;
            var terminal = IsTerminalPhase(state.Phase);
            if (terminal) FlushMessages();
            Emit(state, droppable: !terminal);
        }
    }

    private static bool IsTerminalPhase(string phase) => phase is "succeeded" or "committed" or "rolledBack" or "commitInDoubt" or "failed" or "cancelled" or "timedOut" or "skipped";

    public void Closed(ResultSetBuffer set)
    {
        lock (gate)
        {
            // Messages already stored come first, so the closed set is never reported before what produced it.
            FlushMessages();
            open.Remove(set);
            Emit(new { Type = "resultSet.closed", Descriptor = set.Describe() }, false);
        }
    }

    /// <summary>Cheap: only records where the script is; the timer reports it.</summary>
    public void Progress(int completed, int total, int batch, int repetition)
    {
        lock (gate)
        {
            completedBatches = completed;
            totalBatches = total;
            batchNumber = batch;
            iteration = repetition;
            dirty = true;
        }
    }

    /// <summary>Marks rows read since the last report.</summary>
    public void RowsChanged() => dirty = true;

    /// <summary>A page of the set was sealed: reported now when it is the set's first, or when no progress went out in the
    /// last 100 ms (otherwise at the next tick).</summary>
    public void Sealed(ResultSetBuffer set)
    {
        dirty = true;
        if (emit is null) return;
        lock (gate)
        {
            if (stopped || !dirty) return;
            if (firstSeals.Add(set.ResultId) || Environment.TickCount64 - Interlocked.Read(ref lastProgress) >= IntervalMs) EmitProgress();
        }
    }

    /// <summary>A message stored in the summary (QueryMessages enforces the caps). Keeps every droppable EVENT frame
    /// strictly inside MaxEventBytes (&lt; ProtocolLimits.EventBody) and MaxEventMessages.</summary>
    public void Message(MessageEntry entry)
    {
        if (emit is null) return;
        var entryBytes = QueryMessages.EstimateWireBytes(entry);
        // An entry larger than a droppable EVENT frame is delivered authoritatively in the final RESPONSE summary.
        if (entryBytes > MaxEventBytes) return;
        lock (gate)
        {
            if (stopped) return;
            if (messages.Count > 0 && (pendingBytes + entryBytes > FlushBytes || messages.Count >= QueryMessages.MaxEventMessages)) FlushMessages();
            messages.Add(entry);
            pendingBytes += entryBytes;
            if (pendingBytes >= FlushBytes || messages.Count >= QueryMessages.MaxEventMessages) FlushMessages();
        }
    }

    private void Tick()
    {
        if (Interlocked.CompareExchange(ref ticking, 1, 0) != 0) return;
        try
        {
            List<ResultSetBuffer>? due = null;
            lock (gate)
            {
                if (stopped) return;
                foreach (var set in open)
                {
                    if (set.AutoSeal) (due ??= []).Add(set);
                }
            }
            if (due is not null)
            {
                var sealNow = Environment.TickCount64;
                foreach (var set in due)
                {
                    if (set.TrySealIfDue(sealNow)) SealedIfOpen(set);
                }
            }
            lock (gate)
            {
                if (stopped) return;
                var now = Environment.TickCount64;
                if (now - lastFlush >= IntervalMs) FlushMessages();
                if (dirty && now - Interlocked.Read(ref lastProgress) >= IntervalMs) EmitProgress();
            }
        }
        finally { Volatile.Write(ref ticking, 0); }
    }

    private void SealedIfOpen(ResultSetBuffer set)
    {
        lock (gate)
        {
            if (stopped || !open.Contains(set)) return;
            dirty = true;
            if (emit is null) return;
            if (firstSeals.Add(set.ResultId) || Environment.TickCount64 - Interlocked.Read(ref lastProgress) >= IntervalMs) EmitProgress();
        }
    }

    private void FlushMessages()
    {
        if (messages.Count == 0) return;
        lastFlush = Environment.TickCount64;
        Emit(new { Type = "messages", Messages = messages.ToArray() }, true);
        messages.Clear();
        pendingBytes = 0;
    }

    private void EmitProgress()
    {
        dirty = false;
        Interlocked.Exchange(ref lastProgress, Environment.TickCount64);
        var results = open.Skip(Math.Max(0, open.Count - MaxProgressResults)).Select(set => set.Progress())
            .Select(item => new { item.ResultId, item.RowsRead, item.RowsStored, item.RowsAvailable, item.BytesStored, item.Truncated }).ToArray();
        Emit(new { Type = "progress", CompletedBatches = completedBatches, TotalBatches = totalBatches, BatchNumber = batchNumber, Iteration = iteration, Results = results }, true);
    }

    private void Emit(object value, bool droppable)
    {
        if (stopped || emit is null) return;
        try { emit(value, droppable); }
        catch (Exception error) when (error is InvalidOperationException or ObjectDisposedException) { /* Events are best effort; the summary is authoritative. */ }
    }

    /// <summary>Flushes what is waiting; nothing is emitted afterwards.</summary>
    public void Dispose()
    {
        timer?.Dispose();
        lock (gate)
        {
            if (stopped) return;
            FlushMessages();
            stopped = true;
        }
    }
}
