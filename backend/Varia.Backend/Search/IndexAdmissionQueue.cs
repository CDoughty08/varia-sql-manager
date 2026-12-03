using System.Diagnostics;

namespace Varia.Backend.Search;

/// <summary>Priority of a memory reservation in <see cref="IndexAdmissionQueue"/>.</summary>
internal enum IndexAdmissionPriority : byte
{
    /// <summary>User-facing request (hover, Go To Definition, completion, lookup, Properties, Peek).</summary>
    Interactive = 0,
    /// <summary>Background work (builds, merges, background re-reads, resource definitions, demoted loads).</summary>
    Background = 1
}

/// <summary>
/// A granted memory reservation from <see cref="IndexAdmissionQueue"/> (or direct immediate admission).
/// Reserved bytes are already charged against <see cref="IndexBudget"/>; consumers take ownership of them via
/// <see cref="TryConsume"/> without waiting or re-charging the budget, and <see cref="Dispose"/> returns any unused
/// remainder through <see cref="IndexBudget.Release"/> (which directs it to the admission queue head if one waits).
/// </summary>
internal sealed class IndexReservation : IDisposable
{
    private readonly IndexBudget? budget;
    private long remaining;
    private int disposed;

    internal IndexReservation(IndexBudget? budget, long reservedBytes)
    {
        this.budget = budget;
        TotalReserved = Math.Max(0, reservedBytes);
        remaining = TotalReserved;
    }

    public static IndexReservation Empty { get; } = new(null, 0);

    /// <summary>Total bytes initially granted by this reservation.</summary>
    public long TotalReserved { get; }

    /// <summary>Bytes still unused in this reservation.</summary>
    public long Remaining => Interlocked.Read(ref remaining);

    /// <summary>Bytes already consumed from this reservation.</summary>
    public long Consumed => TotalReserved - Remaining;

    /// <summary>Atomically claims <paramref name="bytes"/> from this reservation without waiting or locking.
    /// Returns false without modifying <see cref="Remaining"/> if fewer than <paramref name="bytes"/> remain.</summary>
    public bool TryConsume(long bytes)
    {
        if (bytes <= 0) return true;
        while (true)
        {
            var current = Interlocked.Read(ref remaining);
            if (current < bytes) return false;
            if (Interlocked.CompareExchange(ref remaining, current - bytes, current) == current) return true;
        }
    }

    /// <summary>Atomically claims up to <paramref name="maxBytes"/> from this reservation without waiting or locking,
    /// returning the exact bytes claimed (0 when empty).</summary>
    internal long TryConsumeUpTo(long maxBytes)
    {
        if (maxBytes <= 0) return 0;
        while (true)
        {
            var current = Interlocked.Read(ref remaining);
            if (current <= 0) return 0;
            var take = Math.Min(current, maxBytes);
            if (Interlocked.CompareExchange(ref remaining, current - take, current) == current) return take;
        }
    }

    /// <summary>Returns <paramref name="bytes"/> previously consumed back into this reservation (for rollback on a failed build
    /// before ownership transferred). If already disposed, releases directly to the budget instead of leaking.</summary>
    internal void Return(long bytes)
    {
        if (bytes <= 0 || budget is null) return;
        if (Volatile.Read(ref disposed) != 0)
        {
            budget.Release(bytes);
            return;
        }
        Interlocked.Add(ref remaining, bytes);
        if (Volatile.Read(ref disposed) != 0)
        {
            var left = Interlocked.Exchange(ref remaining, 0);
            if (left > 0) budget.Release(left);
        }
    }

    /// <summary>Releases any unconsumed bytes back to <see cref="IndexBudget"/> (and therefore into the admission queue head).</summary>
    public void Dispose()
    {
        Volatile.Write(ref disposed, 1);
        var left = Interlocked.Exchange(ref remaining, 0);
        if (left > 0 && budget is not null) budget.Release(left);
    }
}

/// <summary>Handle to an in-flight admission request in <see cref="IndexAdmissionQueue"/>, supporting demotion from
/// <see cref="IndexAdmissionPriority.Interactive"/> to <see cref="IndexAdmissionPriority.Background"/> (e.g. after a
/// completion request answers at 300 ms while its load continues).</summary>
internal sealed class IndexAdmissionTicket
{
    private readonly IndexAdmissionQueue queue;
    private readonly IndexAdmissionQueue.Waiter? waiter;

    internal IndexAdmissionTicket(IndexAdmissionQueue queue, IndexAdmissionQueue.Waiter? waiter, Task<IndexReservation?> task)
    {
        this.queue = queue;
        this.waiter = waiter;
        Task = task;
    }

    public Task<IndexReservation?> Task { get; }

    public IndexAdmissionPriority Priority => waiter is null ? IndexAdmissionPriority.Interactive : queue.PriorityOf(waiter);

    public bool IsHead => waiter is not null && queue.IsHead(waiter);

    /// <summary>Demotes an interactive reservation to background priority.</summary>
    public void DemoteToBackground()
    {
        if (waiter is not null) queue.DemoteToBackground(waiter);
    }

    /// <summary>Promotes a background or demoted reservation back to interactive priority.</summary>
    public void PromoteToInteractive()
    {
        if (waiter is not null) queue.PromoteToInteractive(waiter);
    }
}

/// <summary>
/// Single service-wide memory admission queue (docs/index-tiering-plan.md, Evicting and loading parts):
/// <list type="bullet">
/// <item>Interactive reservations go ahead of background ones, FIFO within each.</item>
/// <item>Anti-starvation: a background reservation that has waited at least <see cref="StarvationThreshold"/> (2 s) goes ahead
/// of interactive ones that arrived after it; interactive reservations can be demoted to background.</item>
/// <item>Fast-path: a request fitting in already-free room is admitted immediately ONLY if it is interactive OR no interactive
/// reservation is queued.</item>
/// <item>Only the head evicts (via <see cref="Evict"/>; null in T-3a-1 so no tier is evicted yet). Every release
/// (<see cref="IndexBudget.Release"/>, <see cref="StringPool.Release"/>, build end, scratch return) directs freed bytes directly
/// to the head's reservation (respecting <c>keepFree</c>) rather than returning them to shared free room, and wakes the head
/// once met.</item>
/// <item>When the head is met it leaves the queue and starts the next waiter; when the head times out or cancels it hands its
/// accumulated partial bytes to the next waiter (or returns them to <see cref="IndexBudget"/> if none).</item>
/// </list>
/// Lock order: <see cref="gate"/> sits strictly BELOW <c>StringPool.gate</c> and is a leaf lock — it is NEVER held while taking
/// any index gate, <c>ResourceCatalog.gate</c>, <c>StringPool.gate</c>, <c>IndexStore.gate</c>, <c>IndexLedger.gate</c>, or
/// invoking <see cref="Evict"/> or continuations.
/// </summary>
internal sealed class IndexAdmissionQueue
{
    public static readonly TimeSpan DefaultStarvationThreshold = TimeSpan.FromSeconds(2);

    private readonly IndexBudget budget;
    private readonly Func<TimeSpan> clock;
    private readonly TimeSpan starvationThreshold;
    private readonly object gate = new();
    private readonly List<Waiter> waiting = [];
    private Waiter? head;
    private long nextSequence;
    private long releaseVersion;
    private long releasesDirected;
    private long bytesDirectedToHead;

    internal sealed class Waiter
    {
        public long Sequence { get; init; }
        public TimeSpan EnqueuedAt { get; init; }
        public long Needed { get; init; }
        public long KeepFree { get; init; }
        public IndexAdmissionPriority Priority { get; set; }
        public long Held { get; set; }
        public bool Done { get; set; }
        public int HeadEpoch { get; set; }
        public TaskCompletionSource<IndexReservation?> Admitted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource BecameHead { get; set; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource? ReleaseSignal { get; set; }
    }

    public IndexAdmissionQueue(IndexBudget budget, Func<TimeSpan>? clock = null, TimeSpan? starvationThreshold = null)
    {
        this.budget = budget;
        var started = Stopwatch.GetTimestamp();
        this.clock = clock ?? (() => Stopwatch.GetElapsedTime(started));
        this.starvationThreshold = starvationThreshold ?? DefaultStarvationThreshold;
        budget.AttachAdmissionQueue(this);
    }

    /// <summary>Eviction hook for T-3a-2: called ONLY by the current queue head, strictly outside <see cref="gate"/>, with
    /// <c>(neededBytes, keepFree, priority, token)</c>. Returns bytes freed (which flow through <see cref="IndexBudget.Release"/>
    /// / <see cref="StringPool.Release"/> into the head's reservation). Null in T-3a-1 (no tier eviction yet).</summary>
    public Func<long, long, IndexAdmissionPriority, CancellationToken, long>? Evict { get; set; }

    public TimeSpan StarvationThreshold => starvationThreshold;

    /// <summary>Number of reservations currently queued (head + waiting).</summary>
    public int QueuedCount { get { lock (gate) return (head is null ? 0 : 1) + waiting.Count; } }

    /// <summary>Bytes currently accumulated by the head waiter (for diagnostics and checks).</summary>
    public long HeadHeldBytes { get { lock (gate) return head?.Held ?? 0; } }

    /// <summary>Whether any interactive reservation is currently queued (head or waiting).</summary>
    public bool HasInteractiveQueued { get { lock (gate) return HasInteractiveQueuedLocked(); } }

    /// <summary>Total release calls directed into a waiting head's reservation (for checks).</summary>
    public long ReleasesDirected => Interlocked.Read(ref releasesDirected);

    /// <summary>Total bytes directed directly into a waiting head's reservation without returning to shared free room (for checks).</summary>
    public long BytesDirectedToHead => Interlocked.Read(ref bytesDirectedToHead);

    internal IndexAdmissionPriority PriorityOf(Waiter waiter) { lock (gate) return waiter.Priority; }
    internal bool IsHead(Waiter waiter) { lock (gate) return ReferenceEquals(head, waiter); }

    /// <summary>Reserves <paramref name="bytes"/> leaving at least <paramref name="keepFree"/> free, waiting in the queue if
    /// necessary up to <paramref name="timeout"/> (or until <paramref name="token"/> cancels). Returns null on timeout; throws
    /// <see cref="OperationCanceledException"/> when <paramref name="token"/> is cancelled.</summary>
    public Task<IndexReservation?> ReserveAsync(long bytes, long keepFree = 0, IndexAdmissionPriority priority = IndexAdmissionPriority.Interactive,
        TimeSpan? timeout = null, CancellationToken token = default) =>
        Enqueue(bytes, keepFree, priority, timeout, token).Task;

    /// <summary>Enqueues a reservation and returns a handle that also allows demoting it to background priority while queued.</summary>
    public IndexAdmissionTicket Enqueue(long bytes, long keepFree = 0, IndexAdmissionPriority priority = IndexAdmissionPriority.Interactive,
        TimeSpan? timeout = null, CancellationToken token = default)
    {
        if (token.IsCancellationRequested)
            return new(this, null, Task.FromCanceled<IndexReservation?>(token));
        if (bytes <= 0)
            return new(this, null, Task.FromResult<IndexReservation?>(IndexReservation.Empty));
        keepFree = Math.Max(0, keepFree);

        Waiter? waiter = null;
        var isHeadNow = false;
        lock (gate)
        {
            var canFastPath = priority == IndexAdmissionPriority.Interactive || !HasInteractiveQueuedLocked();
            if (canFastPath && budget.TryTake(bytes, keepFree))
                return new(this, null, Task.FromResult<IndexReservation?>(new IndexReservation(budget, bytes)));

            if (timeout is { Ticks: <= 0 })
                return new(this, null, Task.FromResult<IndexReservation?>(null));

            waiter = new Waiter
            {
                Sequence = Interlocked.Increment(ref nextSequence),
                EnqueuedAt = clock(),
                Needed = bytes,
                KeepFree = keepFree,
                Priority = priority
            };

            if (head is null)
            {
                head = waiter;
                head.Held = budget.TryTakeUpTo(head.Needed, head.KeepFree);
                if (head.Held >= head.Needed && budget.Used <= budget.Limit - head.KeepFree)
                {
                    head.Done = true;
                    head = null;
                    return new(this, null, Task.FromResult<IndexReservation?>(new IndexReservation(budget, bytes)));
                }
                isHeadNow = true;
            }
            else
            {
                waiting.Add(waiter);
            }
        }

        if (isHeadNow) waiter.BecameHead.TrySetResult();
        var task = isHeadNow && Evict is not null
            ? Task.Run(() => WaitForAdmissionAsync(waiter, timeout, token))
            : WaitForAdmissionAsync(waiter, timeout, token);
        return new(this, waiter, task);
    }

    /// <summary>Attempts an immediate non-blocking reservation (respecting the interactive fast-path rule). Never queues or waits.</summary>
    public IndexReservation? TryReserveImmediate(long bytes, long keepFree = 0, IndexAdmissionPriority priority = IndexAdmissionPriority.Interactive)
    {
        if (bytes <= 0) return IndexReservation.Empty;
        keepFree = Math.Max(0, keepFree);
        lock (gate)
        {
            var canFastPath = priority == IndexAdmissionPriority.Interactive || !HasInteractiveQueuedLocked();
            if (canFastPath && budget.TryTake(bytes, keepFree))
                return new IndexReservation(budget, bytes);
            return null;
        }
    }

    /// <summary>Demotes <paramref name="waiter"/> from interactive to background priority. If it is currently the head and a
    /// higher-priority waiter is waiting behind it, yields the head slot and hands over its accumulated partial bytes.</summary>
    internal void DemoteToBackground(Waiter waiter)
    {
        List<Waiter>? toComplete = null;
        List<Waiter>? toWakeAsHead = null;
        TaskCompletionSource? demotedSignal = null;
        lock (gate)
        {
            if (waiter.Done || waiter.Priority == IndexAdmissionPriority.Background) return;
            waiter.Priority = IndexAdmissionPriority.Background;
            if (ReferenceEquals(head, waiter) && waiting.Count > 0)
            {
                var now = clock();
                var bestIdx = BestWaitingIndexLocked(now);
                if (bestIdx >= 0 && IsPrioritized(waiting[bestIdx], now) && CompareOrder(waiting[bestIdx], waiter, now) < 0)
                {
                    var held = waiter.Held;
                    waiter.Held = 0;
                    waiter.HeadEpoch++;
                    waiter.BecameHead = new(TaskCreationOptions.RunContinuationsAsynchronously);
                    if (waiter.ReleaseSignal is { } oldSig)
                    {
                        waiter.ReleaseSignal = null;
                        demotedSignal = oldSig;
                    }
                    head = null;
                    waiting.Add(waiter);
                    PromoteNextLocked(now, ref toComplete, ref toWakeAsHead);
                    if (held > 0) DistributeBytesLocked(held, ref toComplete, ref toWakeAsHead);
                }
            }
        }
        Signal(toComplete, toWakeAsHead, demotedSignal);
    }

    /// <summary>Promotes <paramref name="waiter"/> from background to interactive priority (e.g. when an interactive waiter
    /// coalesces onto an in-flight background or demoted cold-part load). If a non-starved background waiter currently holds the
    /// head slot, yields the head slot so the interactive waiter runs ahead of background work.</summary>
    internal void PromoteToInteractive(Waiter waiter)
    {
        List<Waiter>? toComplete = null;
        List<Waiter>? toWakeAsHead = null;
        TaskCompletionSource? demotedSignal = null;
        lock (gate)
        {
            if (waiter.Done || waiter.Priority == IndexAdmissionPriority.Interactive) return;
            waiter.Priority = IndexAdmissionPriority.Interactive;
            if (!ReferenceEquals(head, waiter) && head is { } currentHead)
            {
                var now = clock();
                if (!IsPrioritized(currentHead, now) && CompareOrder(waiter, currentHead, now) < 0)
                {
                    var held = currentHead.Held;
                    currentHead.Held = 0;
                    currentHead.HeadEpoch++;
                    currentHead.BecameHead = new(TaskCreationOptions.RunContinuationsAsynchronously);
                    if (currentHead.ReleaseSignal is { } oldSig)
                    {
                        currentHead.ReleaseSignal = null;
                        demotedSignal = oldSig;
                    }
                    head = null;
                    waiting.Add(currentHead);
                    PromoteNextLocked(now, ref toComplete, ref toWakeAsHead);
                    if (held > 0) DistributeBytesLocked(held, ref toComplete, ref toWakeAsHead);
                }
            }
        }
        Signal(toComplete, toWakeAsHead, demotedSignal);
    }

    /// <summary>Called by <see cref="IndexBudget.Release"/> (including <see cref="StringPool.Release"/> under <c>StringPool.gate</c>).
    /// Directs released bytes directly into the head waiter's reservation instead of shared free room.</summary>
    internal void OnRelease(long bytes)
    {
        if (bytes <= 0) return;
        List<Waiter>? toComplete = null;
        List<Waiter>? toWakeAsHead = null;
        TaskCompletionSource? releaseSignal = null;
        lock (gate)
        {
            if (head is null)
            {
                budget.ReleaseDirect(bytes);
                return;
            }
            DistributeBytesLocked(bytes, ref toComplete, ref toWakeAsHead);
            releaseVersion++;
            if (head is not null && head.ReleaseSignal is { } sig)
            {
                head.ReleaseSignal = null;
                releaseSignal = sig;
            }
        }
        Signal(toComplete, toWakeAsHead, releaseSignal);
    }

    /// <summary>Called when <see cref="IndexBudget.Limit"/> rises so the waiting head immediately claims newly available room.</summary>
    internal void NotifyLimitChanged()
    {
        List<Waiter>? toComplete = null;
        List<Waiter>? toWakeAsHead = null;
        TaskCompletionSource? releaseSignal = null;
        lock (gate)
        {
            var now = clock();
            while (head is not null)
            {
                var took = budget.TryTakeUpTo(head.Needed - head.Held, head.KeepFree);
                head.Held += took;
                if (head.Held >= head.Needed && budget.Used <= budget.Limit - head.KeepFree)
                {
                    var completed = head;
                    completed.Done = true;
                    head = null;
                    (toComplete ??= []).Add(completed);
                    PromoteNextLocked(now, ref toComplete, ref toWakeAsHead);
                }
                else
                {
                    if (took > 0) releaseVersion++;
                    if (took > 0 && head.ReleaseSignal is { } sig)
                    {
                        head.ReleaseSignal = null;
                        releaseSignal = sig;
                    }
                    break;
                }
            }
        }
        Signal(toComplete, toWakeAsHead, releaseSignal);
    }

    private async Task<IndexReservation?> WaitForAdmissionAsync(Waiter waiter, TimeSpan? timeout, CancellationToken token)
    {
        using var timeoutCts = timeout.HasValue ? new CancellationTokenSource(timeout.Value) : null;
        using var linked = timeoutCts is not null
            ? CancellationTokenSource.CreateLinkedTokenSource(token, timeoutCts.Token)
            : null;
        var waitToken = linked?.Token ?? token;

        try
        {
            while (true)
            {
                if (waiter.Admitted.Task.IsCompleted)
                    return await waiter.Admitted.Task;

                Task becameHeadTask;
                lock (gate) becameHeadTask = waiter.BecameHead.Task;
                // Wait until we are either admitted directly or promoted to head.
                if (!becameHeadTask.IsCompleted)
                {
                    var first = await Task.WhenAny(waiter.Admitted.Task, becameHeadTask).WaitAsync(waitToken);
                    if (ReferenceEquals(first, waiter.Admitted.Task))
                        return await waiter.Admitted.Task;
                }

                // We are head (or were demoted back to waiting); run eviction outside gate if an evictor is wired.
                if (Evict is { } evict)
                {
                    long deficit;
                    long keepFree;
                    IndexAdmissionPriority prio;
                    bool amHead;
                    bool done;
                    int myEpoch;
                    long myRelease;
                    lock (gate)
                    {
                        done = waiter.Done;
                        amHead = ReferenceEquals(head, waiter);
                        myEpoch = waiter.HeadEpoch;
                        myRelease = releaseVersion;
                        var needMore = Math.Max(0, waiter.Needed - waiter.Held);
                        var overshoot = Math.Max(0, budget.Used - (budget.Limit - waiter.KeepFree));
                        deficit = needMore + overshoot;
                        keepFree = waiter.KeepFree;
                        prio = waiter.Priority;
                    }
                    if (done) return await waiter.Admitted.Task;
                    if (!amHead) continue;
                    if (deficit > 0)
                    {
                        waitToken.ThrowIfCancellationRequested();
                        var freed = evict(deficit, keepFree, prio, waitToken);
                        if (waiter.Admitted.Task.IsCompleted)
                            return await waiter.Admitted.Task;
                        if (freed > 0) continue;
                    }
                    // Nothing more evictable right now: wait for admission OR any release (e.g. a lease ending).
                    // Re-check amHead, HeadEpoch, and releaseVersion under gate so demotion, demote+re-promote (ABA), or
                    // a release landing during evict() can never cause a lost wakeup or queue stall.
                    TaskCompletionSource? sig = null;
                    lock (gate)
                    {
                        done = waiter.Done;
                        amHead = ReferenceEquals(head, waiter);
                        if (!done && amHead && waiter.HeadEpoch == myEpoch && releaseVersion == myRelease)
                            sig = waiter.ReleaseSignal ??= new(TaskCreationOptions.RunContinuationsAsynchronously);
                    }
                    if (done) return await waiter.Admitted.Task;
                    if (!amHead || sig is null) continue;
                    var woke = await Task.WhenAny(waiter.Admitted.Task, sig.Task).WaitAsync(waitToken);
                    if (ReferenceEquals(woke, waiter.Admitted.Task))
                        return await waiter.Admitted.Task;
                    continue;
                }

                // No evictor (T-3a-1): wait until releases direct enough bytes to admit us.
                return await waiter.Admitted.Task.WaitAsync(waitToken);
            }
        }
        catch (OperationCanceledException)
        {
            // Guard against cancel-vs-complete race: if OnRelease/NotifyLimitChanged already marked Done under gate and is
            // about to call TrySetResult outside gate, await that result so those bytes are never leaked.
            if (CancelWaiter(waiter))
            {
                var granted = await waiter.Admitted.Task;
                if (token.IsCancellationRequested)
                {
                    granted?.Dispose();
                    throw new OperationCanceledException(token);
                }
                return granted;
            }
            if (token.IsCancellationRequested) throw new OperationCanceledException(token);
            return null;
        }
        catch
        {
            if (CancelWaiter(waiter))
                (await waiter.Admitted.Task)?.Dispose();
            throw;
        }
    }

    /// <summary>Cancels <paramref name="waiter"/> if still queued. Returns <see langword="true"/> if another thread already
    /// completed it before cancellation won <see cref="gate"/>.</summary>
    private bool CancelWaiter(Waiter waiter)
    {
        List<Waiter>? toComplete = null;
        List<Waiter>? toWakeAsHead = null;
        lock (gate)
        {
            if (waiter.Done) return true;
            waiter.Done = true;
            if (ReferenceEquals(head, waiter))
            {
                var held = waiter.Held;
                waiter.Held = 0;
                head = null;
                PromoteNextLocked(clock(), ref toComplete, ref toWakeAsHead);
                if (held > 0) DistributeBytesLocked(held, ref toComplete, ref toWakeAsHead);
            }
            else
            {
                waiting.Remove(waiter);
            }
        }
        Signal(toComplete, toWakeAsHead, null);
        return false;
    }

    /// <summary>Under <see cref="gate"/>: distributes <paramref name="bytes"/> (which are still counted in <see cref="IndexBudget.Used"/>)
    /// into the waiting head(s), respecting each waiter's <c>KeepFree</c> ceiling, and returning any remainder to <see cref="IndexBudget"/>.</summary>
    private void DistributeBytesLocked(long bytes, ref List<Waiter>? toComplete, ref List<Waiter>? toWakeAsHead)
    {
        var now = clock();
        while (head is not null)
        {
            var ceiling = budget.Limit - head.KeepFree;
            // First release enough bytes to the budget so Used <= Limit - head.KeepFree.
            while (bytes > 0)
            {
                var usedNow = budget.Used;
                if (usedNow <= ceiling) break;
                var toBudget = Math.Min(bytes, usedNow - ceiling);
                budget.ReleaseDirect(toBudget);
                bytes -= toBudget;
            }

            if (budget.Used <= ceiling)
            {
                var need = Math.Max(0, head.Needed - head.Held);
                var take = Math.Min(bytes, need);
                if (take > 0)
                {
                    head.Held += take;
                    bytes -= take;
                    Interlocked.Increment(ref releasesDirected);
                    Interlocked.Add(ref bytesDirectedToHead, take);
                }

                // Re-check ceiling after taking (a concurrent Force/TryTake could have moved Used).
                if (head.Held >= head.Needed && budget.Used <= budget.Limit - head.KeepFree)
                {
                    var completed = head;
                    completed.Done = true;
                    head = null;
                    (toComplete ??= []).Add(completed);
                    PromoteNextLocked(now, ref toComplete, ref toWakeAsHead);
                    continue;
                }
            }

            // If bytes remain because a concurrent TryTake/Force pushed Used above ceiling mid-pass,
            // re-enter ceiling restoration instead of dumping remaining bytes into shared budget.Free.
            if (bytes > 0 && budget.Used > budget.Limit - head.KeepFree) continue;
            break;
        }

        if (bytes > 0)
        {
            budget.ReleaseDirect(bytes);
            // If a head still waits, immediately reclaim any room that became free above head.KeepFree.
            while (head is not null)
            {
                var took = budget.TryTakeUpTo(head.Needed - head.Held, head.KeepFree);
                if (took > 0)
                {
                    head.Held += took;
                    Interlocked.Increment(ref releasesDirected);
                    Interlocked.Add(ref bytesDirectedToHead, took);
                }
                if (head.Held >= head.Needed && budget.Used <= budget.Limit - head.KeepFree)
                {
                    var completed = head;
                    completed.Done = true;
                    head = null;
                    (toComplete ??= []).Add(completed);
                    PromoteNextLocked(now, ref toComplete, ref toWakeAsHead);
                    continue;
                }
                break;
            }
        }
    }

    private void PromoteNextLocked(TimeSpan now, ref List<Waiter>? toComplete, ref List<Waiter>? toWakeAsHead)
    {
        while (head is null && waiting.Count > 0)
        {
            var idx = BestWaitingIndexLocked(now);
            var next = waiting[idx];
            waiting.RemoveAt(idx);
            head = next;
            var took = budget.TryTakeUpTo(head.Needed - head.Held, head.KeepFree);
            head.Held += took;
            if (head.Held >= head.Needed && budget.Used <= budget.Limit - head.KeepFree)
            {
                head.Done = true;
                head = null;
                (toComplete ??= []).Add(next);
                continue;
            }
            (toWakeAsHead ??= []).Add(next);
            break;
        }
    }

    private bool HasInteractiveQueuedLocked()
    {
        if (head is { Priority: IndexAdmissionPriority.Interactive }) return true;
        for (var i = 0; i < waiting.Count; i++)
            if (waiting[i].Priority == IndexAdmissionPriority.Interactive) return true;
        return false;
    }

    private bool IsPrioritized(Waiter waiter, TimeSpan now) =>
        waiter.Priority == IndexAdmissionPriority.Interactive || (now - waiter.EnqueuedAt) >= starvationThreshold;

    private int CompareOrder(Waiter a, Waiter b, TimeSpan now)
    {
        var aHigh = IsPrioritized(a, now);
        var bHigh = IsPrioritized(b, now);
        if (aHigh != bHigh) return aHigh ? -1 : 1;
        return a.Sequence.CompareTo(b.Sequence);
    }

    private int BestWaitingIndexLocked(TimeSpan now)
    {
        if (waiting.Count == 0) return -1;
        var best = 0;
        for (var i = 1; i < waiting.Count; i++)
            if (CompareOrder(waiting[i], waiting[best], now) < 0) best = i;
        return best;
    }

    private void Signal(List<Waiter>? toComplete, List<Waiter>? toWakeAsHead, TaskCompletionSource? releaseSignal)
    {
        if (toComplete is not null)
            foreach (var w in toComplete)
                w.Admitted.TrySetResult(new IndexReservation(budget, w.Needed));
        if (toWakeAsHead is not null)
            foreach (var w in toWakeAsHead)
                w.BecameHead.TrySetResult();
        releaseSignal?.TrySetResult();
    }
}
