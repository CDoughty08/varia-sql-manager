namespace Varia.Backend.BigQuery;

/// <summary>
/// Bounded sender for global <c>bigquery.jobSettled</c> events.
/// <c>ProtocolHost.Publish</c> returns <c>false</c> when the control lane is full; settled spend summaries are
/// queued (deduplicated by <c>(project, jobId)</c>, bounded at <see cref="MaxPending"/> with the oldest pending event
/// dropped past the cap, and the newest dropped if full during re-queue) and retried on <see cref="Tick"/>
/// (driven by <see cref="SqlService"/>'s 1 s memory timer).
/// Lock order: <c>gate</c> is a leaf guarding only the queue; <c>publish</c> always runs outside it by one sender at a time.
/// </summary>
internal sealed class BigQueryJobSettledNotifier(Func<object, bool> publish)
{
    public const int MaxPending = 256;

    private readonly Lock gate = new();
    private readonly List<(string Key, BigQueryJobSummary Summary)> pending = [];
    private readonly HashSet<string> pendingKeys = new(StringComparer.Ordinal);
    private int sending;
    private int again;

    /// <summary>Test seam: number of settled events currently queued waiting for control-lane capacity.</summary>
    public int PendingCount { get { lock (gate) return pending.Count; } }

    public void Enqueue(BigQueryJobSummary summary)
    {
        if (string.IsNullOrEmpty(summary.Project) || string.IsNullOrEmpty(summary.JobId)) return;
        var key = summary.Project.ToLowerInvariant() + "\0" + summary.JobId;
        lock (gate)
        {
            if (pendingKeys.Contains(key)) return;
            if (pending.Count >= MaxPending)
            {
                pendingKeys.Remove(pending[0].Key);
                pending.RemoveAt(0);
            }
            pendingKeys.Add(key);
            pending.Add((key, summary));
        }
        Flush();
    }

    public void Tick() => Flush();

    /// <summary>One sender at a time (iterative, full-barrier release matching <c>IndexChangedNotifier.Flush</c>); backs off on a
    /// full control lane until the next <see cref="Tick"/> instead of spinning.</summary>
    private void Flush()
    {
        while (true)
        {
            Volatile.Write(ref again, 1);
            if (Interlocked.CompareExchange(ref sending, 1, 0) != 0) return;
            var backedOff = false;
            try
            {
                while (Interlocked.Exchange(ref again, 0) == 1)
                {
                    if (!Drain())
                    {
                        backedOff = true;
                        break;
                    }
                }
            }
            finally { Interlocked.Exchange(ref sending, 0); }
            if (backedOff || Volatile.Read(ref again) == 0) return;
        }
    }

    private bool Drain()
    {
        while (true)
        {
            (string Key, BigQueryJobSummary Summary) item;
            lock (gate)
            {
                if (pending.Count == 0) return true;
                item = pending[0];
                pending.RemoveAt(0);
                pendingKeys.Remove(item.Key);
            }
            bool sent;
            try { sent = publish(new BigQueryJobSettledEvent("bigquery.jobSettled", item.Summary)); }
            catch (Exception) { sent = false; }
            if (!sent)
            {
                lock (gate)
                {
                    if (pendingKeys.Add(item.Key))
                    {
                        if (pending.Count >= MaxPending)
                        {
                            pendingKeys.Remove(pending[^1].Key);
                            pending.RemoveAt(pending.Count - 1);
                        }
                        pending.Insert(0, item);
                    }
                }
                return false;
            }
        }
    }
}
