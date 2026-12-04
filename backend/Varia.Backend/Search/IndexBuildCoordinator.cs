namespace Varia.Backend.Search;

/// <summary>Thrown when a normal build reader outgrows the shared build allowance (either because it needs more than is left, or
/// because another reader needed room and picked this one as holding the most). The caller abandons the reader, gives its charge
/// back, and queues its unit to run in the single read-alone slot after the connection's other reads finish.</summary>
internal sealed class BuildOutgrownException : Exception;

/// <summary>
/// Coordinates build memory across all connections (docs/index-tiering-plan.md, Building inside the limit &amp; D4):
/// <list type="bullet">
/// <item>Normal readers share <see cref="IndexShares.NetBuildAllowance"/> (<c>min(limit / 4, 256 MiB) - 16 MiB</c>), lending unused
/// share to whichever reader needs it. A reader reserves its share before opening (waiting only between units, never while a
/// <c>SqlDataReader</c> or BigQuery page is open) and borrows without waiting while streaming.</item>
/// <item>When the whole allowance is in use and a reader still needs more, the active normal reader holding the most is marked
/// outgrown, its charge is given back, and its unit is queued to run alone.</item>
/// <item>At most ONE read-alone unit runs across the whole service (not per connection), after the other reads of its connection
/// finish, bounded by <see cref="IndexShares.ReadAloneBound"/>, with encoding scratch reserved in the write queue when it starts
/// and its slot held until its unit's write ends (or once put for <c>pendingPass2</c> / no store).</item>
/// <item>Queued writes and <c>pendingPass2</c> (including <c>pendingPass2</c>'s names) share <see cref="IndexShares.WriteQueueCap"/>
/// (<c>(allowance - 16 MiB) / 2</c>); past that cap, <c>pendingPass2</c> flushes oldest first before any new unit waits.</item>
/// <item>Builds and queued writes never use <see cref="IndexShares.InteractiveReserve"/> or <see cref="IndexShares.ColdScanScratch"/>.</item>
/// </list>
/// Lock order: <see cref="gate"/> is a leaf lock — never hold it while acquiring <c>IndexStore.gate</c>, <c>ConnectionIndex.gate</c>,
/// <c>State.Gate</c>, <c>ResourceCatalog.gate</c>, or <c>StringPool.gate</c>, or while invoking external callbacks.
/// </summary>
internal sealed class IndexBuildCoordinator(
    IndexBudget budget,
    ObjectIndexLimits limits,
    Func<long> getQueuedWriteBytes,
    Func<long> getForcedBytes,
    Func<long>? getStubsBytes = null,
    IndexAdmissionQueue? admission = null,
    Func<DatabaseIndex?, long>? getEvictableBytes = null)
{
    private readonly object gate = new();
    private readonly List<IndexBuildLease> activeReaders = [];
    private readonly Queue<Waiter> normalWaiters = new();
    private readonly Queue<Waiter> readAloneWaiters = new();
    private long activeBuildBytes;
    private long bulkBytes;
    private long pendingPass2Bytes;
    private IndexBuildLease? readAlone;
    private long readAloneScratch;
    private long outgrowCount;
    private long readAloneCount;

    private sealed class Waiter
    {
        public TaskCompletionSource Ready { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public bool Done;
    }

    /// <summary>Called before a unit waits at the write-queue cap so <c>pendingPass2</c> flushes oldest first and pass 2 never
    /// waits on memory only it frees. Returns true when at least one pending dataset was flushed.</summary>
    public Func<CancellationToken, Task<bool>>? FlushPendingPass2 { get; set; }

    public IndexShares Shares => limits.Shares;
    internal IndexBudget Budget => budget;

    public int ActiveReaders { get { lock (gate) return activeReaders.Count; } }
    public long ActiveBuildBytes { get { lock (gate) return activeBuildBytes; } }
    public long BulkBytes { get { lock (gate) return bulkBytes; } }
    public long PendingPass2Bytes { get { lock (gate) return pendingPass2Bytes; } }
    public bool ReadAloneActive { get { lock (gate) return readAlone is not null; } }
    public long ReadAloneReservedScratch { get { lock (gate) return readAloneScratch; } }
    public long OutgrowCount => Interlocked.Read(ref outgrowCount);
    public long ReadAloneCount => Interlocked.Read(ref readAloneCount);

    /// <summary>Available room for retrying a cut unit whose existing held copy (if any) contributes <paramref name="heldCreditBytes"/>,
    /// above <paramref name="floor"/> (at least <see cref="IndexShares.HeldBack"/> + <see cref="IndexShares.PendingDetailsHoldBack"/>).
    /// A cut unit gets a due mark only once this exceeds its recorded <see cref="DatabaseIndex.NeededBytes"/>.</summary>
    public long AvailableRoomForRetry(long heldCreditBytes = 0, long floor = 0)
    {
        var shares = Shares;
        var effectiveFloor = Math.Max(Math.Max(0, floor), shares.HeldBack + shares.PendingDetailsHoldBack);
        var free = budget.Free + Math.Max(0, heldCreditBytes) - effectiveFloor;
        return Math.Max(0, Math.Min(shares.Limit / 2, free));
    }

    /// <summary>Adds or removes bytes tracked for BigQuery <c>pendingPass2</c> datasets (including their names).</summary>
    public void AddPendingPass2(long bytes)
    {
        if (bytes <= 0) return;
        lock (gate) pendingPass2Bytes += bytes;
    }

    public void RemovePendingPass2(long bytes)
    {
        if (bytes <= 0) return;
        List<Waiter>? wake;
        lock (gate)
        {
            pendingPass2Bytes = Math.Max(0, pendingPass2Bytes - bytes);
            wake = DrainWaitersLocked();
        }
        Wake(wake);
    }

    /// <summary>Called when <see cref="IndexStore.QueuedWriteBytes"/> drops or the memory limit rises.</summary>
    public void NotifyWriteQueueChanged()
    {
        List<Waiter>? wake;
        lock (gate) wake = DrainWaitersLocked();
        Wake(wake);
    }

    /// <summary>Charges <see cref="BigQueryBulkDataset"/> rows (K22) to the build allowance and budget without waiting.</summary>
    public bool TryChargeBulk(long bytes)
    {
        if (bytes <= 0) return true;
        var shares = Shares;
        var queued = getQueuedWriteBytes();
        var keepFree = shares.HeldBack + shares.PendingDetailsHoldBack;
        lock (gate)
        {
            if (activeBuildBytes + bulkBytes + queued + pendingPass2Bytes + readAloneScratch + bytes > shares.NetBuildAllowance) return false;
            if (!budget.TryTake(bytes, keepFree)) return false;
            bulkBytes += bytes;
            return true;
        }
    }

    /// <summary>Releases bytes charged by <see cref="TryChargeBulk"/>.</summary>
    public void ReleaseBulk(long bytes)
    {
        if (bytes <= 0) return;
        List<Waiter>? wake;
        lock (gate)
        {
            bulkBytes = Math.Max(0, bulkBytes - bytes);
            wake = DrainWaitersLocked();
        }
        // Release outside gate so IndexBuildCoordinator.gate never nests with IndexAdmissionQueue.gate.
        budget.Release(bytes);
        Wake(wake);
    }

    /// <summary>Enters a normal build reader between units (BEFORE opening any server reader or starting <c>DatabaseBudget</c>).
    /// Flushes <c>pendingPass2</c> if the write-queue cap is reached, waits for build-allowance / write-queue headroom BEFORE
    /// taking any <see cref="IndexReservation"/> (no hold-and-wait across <c>normalWaiters</c>), and reserves
    /// <paramref name="reserveBytes"/> through <see cref="IndexAdmissionQueue"/> only once the coordinator slot is open
    /// (releasing and re-waiting if another build filled the allowance while reserving).</summary>
    public async Task<IndexBuildLease> EnterNormalAsync(long creditBytes, CancellationToken token, long reserveBytes = 0, TimeSpan? reserveTimeout = null, long extraKeepFree = 0)
    {
        IndexReservation? reservation = null;
        var pendingReserve = Math.Max(0, reserveBytes);
        try
        {
            while (true)
            {
                token.ThrowIfCancellationRequested();
                var shares = Shares;
                var queued = getQueuedWriteBytes();
                var shouldFlush = false;
                lock (gate)
                    shouldFlush = pendingPass2Bytes > 0 && queued + pendingPass2Bytes + readAloneScratch >= shares.WriteQueueCap;
                if (shouldFlush && FlushPendingPass2 is { } flush)
                {
                    if (reservation is not null) { reservation.Dispose(); reservation = null; }
                    if (await flush(token)) continue;
                }
                Waiter? waiter = null;
                var needReserve = false;
                lock (gate)
                {
                    shares = Shares;
                    queued = getQueuedWriteBytes();
                    var pending = pendingPass2Bytes;
                    var queueFull = shares.WriteQueueCap > 0 && queued + pending + readAloneScratch > shares.WriteQueueCap && (queued > 0 || readAlone is not null);
                    var usedAllowance = activeBuildBytes + bulkBytes + queued + pending + readAloneScratch;
                    var allowanceFull = activeReaders.Count > 0 && usedAllowance + pendingReserve >= shares.NetBuildAllowance;
                    if (!queueFull && !allowanceFull)
                    {
                        if (pendingReserve > 0 && admission is not null && reservation is null)
                        {
                            needReserve = true;
                        }
                        else
                        {
                            var lease = new IndexBuildLease(this, readAlone: false, creditBytes, readAloneBound: 0, encodingScratch: 0, reservation);
                            reservation = null;
                            activeReaders.Add(lease);
                            return lease;
                        }
                    }
                    else
                    {
                        waiter = new Waiter();
                        normalWaiters.Enqueue(waiter);
                    }
                }
                if (needReserve)
                {
                    var keepFree = Math.Max(extraKeepFree, shares.HeldBack + shares.PendingDetailsHoldBack);
                    reservation = await admission!.ReserveAsync(pendingReserve, keepFree: keepFree, priority: IndexAdmissionPriority.Background, timeout: reserveTimeout, token: token);
                    // On timeout (null), clear pendingReserve so we don't spin re-requesting it or inflate allowance checks;
                    // the lease proceeds without an up-front reservation and falls back to incremental TryChargeBudget.
                    if (reservation is null) pendingReserve = 0;
                    continue;
                }
                // Never hold an IndexReservation while waiting on normalWaiters (no hold-and-wait).
                if (reservation is not null) { reservation.Dispose(); reservation = null; }
                await WaitAsync(waiter!, normalWaiters, token);
            }
        }
        finally
        {
            reservation?.Dispose();
        }
    }

    /// <summary>Enters the single service-wide read-alone slot, reserving encoding scratch in the write queue and computing the
    /// read-alone ceiling. Waits only between units, never while a server reader is open.</summary>
    public async Task<IndexBuildLease> EnterReadAloneAsync(long creditBytes, CancellationToken token, long reserveBytes = 0, TimeSpan? reserveTimeout = null, long extraKeepFree = 0, DatabaseIndex? creditUnit = null)
    {
        // Step 1: Acquire the single read-alone slot across the whole service.
        while (true)
        {
            token.ThrowIfCancellationRequested();
            Waiter? waiter = null;
            lock (gate)
            {
                if (readAlone is null)
                {
                    var shares = Shares;
                    var scratch = shares.EncodingScratch;
                    var lease = new IndexBuildLease(this, readAlone: true, creditBytes, readAloneBound: 0, encodingScratch: scratch);
                    readAlone = lease;
                    readAloneScratch = scratch;
                    Interlocked.Increment(ref readAloneCount);
                    break;
                }
                waiter = new Waiter();
                readAloneWaiters.Enqueue(waiter);
            }
            await WaitAsync(waiter, readAloneWaiters, token);
        }

        IndexBuildLease own;
        lock (gate) own = readAlone!;
        try
        {
            // Step 2: Ensure encoding scratch fits in the write queue (flushing pendingPass2 first if needed).
            long computedBound = 0;
            long roomAboveKeepFree = 0;
            IndexShares boundShares = default;
            while (true)
            {
                token.ThrowIfCancellationRequested();
                var shares = Shares;
                var queued = getQueuedWriteBytes();
                var shouldFlush = false;
                lock (gate)
                    shouldFlush = pendingPass2Bytes > 0 && queued + pendingPass2Bytes + own.EncodingScratchBytes > shares.WriteQueueCap;
                if (shouldFlush && FlushPendingPass2 is { } flush)
                {
                    if (await flush(token)) continue;
                }
                Waiter? waiter = null;
                var forced = getForcedBytes();
                var stubs = getStubsBytes?.Invoke() ?? 0;
                var evictable = getEvictableBytes?.Invoke(creditUnit) ?? 0;
                lock (gate)
                {
                    shares = Shares;
                    queued = getQueuedWriteBytes();
                    if (queued == 0 || queued + pendingPass2Bytes + own.EncodingScratchBytes <= shares.WriteQueueCap)
                    {
                        var buildsInFlight = activeBuildBytes + bulkBytes;
                        var queuedTotal = queued + pendingPass2Bytes;
                        // Queued writes, pendingPass2, and evictable hot tiers (excluding creditUnit) are already counted in budget.Used; subtract them so unevictable isn't overstated.
                        var unevictable = Math.Max(0, budget.Used - forced - stubs - buildsInFlight - queuedTotal - creditBytes - evictable);
                        computedBound = shares.ReadAloneBound(stubs, forced, unevictable, buildsInFlight, queuedTotal);
                        boundShares = shares;
                        var keepFreeFloor = Math.Max(extraKeepFree, shares.HeldBack + shares.PendingDetailsHoldBack);
                        roomAboveKeepFree = Math.Max(0, shares.Limit - keepFreeFloor - forced - stubs - buildsInFlight - queuedTotal - unevictable - creditBytes);
                        own.SetReadAloneBound(computedBound);
                        break;
                    }
                    waiter = new Waiter();
                    normalWaiters.Enqueue(waiter);
                }
                await WaitAsync(waiter, normalWaiters, token);
            }
            if (reserveBytes > 0 && admission is not null)
            {
                var want = Math.Min(reserveBytes, Math.Min(Math.Max(0, computedBound - creditBytes), roomAboveKeepFree));
                if (want > 0)
                {
                    var keepFree = Math.Max(extraKeepFree, boundShares.HeldBack + boundShares.PendingDetailsHoldBack);
                    var res = await admission.ReserveAsync(want, keepFree: keepFree, priority: IndexAdmissionPriority.Background,
                        timeout: reserveTimeout ?? TimeSpan.FromSeconds(5), token: token);
                    if (res is not null) own.SetReservation(res);
                }
            }
            return own;
        }
        catch
        {
            own.Dispose();
            throw;
        }
    }

    private async Task WaitAsync(Waiter waiter, Queue<Waiter> queue, CancellationToken token)
    {
        try { await waiter.Ready.Task.WaitAsync(token); }
        catch
        {
            lock (gate) waiter.Done = true;
            throw;
        }
    }

    internal long OtherActiveBuildBytes(IndexBuildLease self)
    {
        lock (gate)
        {
            var own = !self.ReadAlone && !self.Outgrown && !self.Released ? self.ChargedBytes : 0;
            return Math.Max(0, activeBuildBytes - own);
        }
    }

    /// <summary>Abandons the largest active normal reader when global budget pressure is caused by sibling active readers.
    /// Returns true if a reader was abandoned (setting <paramref name="selfOutgrew"/> when <paramref name="lease"/> itself was chosen).</summary>
    internal bool TryOutgrowOnBudgetPressure(IndexBuildLease lease, out bool selfOutgrew)
    {
        selfOutgrew = false;
        IndexBuildLease? victim = null;
        List<Waiter>? wake = null;
        try
        {
            lock (gate)
            {
                if (lease.Outgrown || lease.Released) { selfOutgrew = lease.Outgrown; return false; }
                var largest = LargestReaderLocked();
                if (largest is null) return false;
                if (ReferenceEquals(largest, lease))
                {
                    AbandonReaderLocked(lease);
                    Interlocked.Increment(ref outgrowCount);
                    victim = lease;
                    wake = DrainWaitersLocked();
                    selfOutgrew = true;
                    return true;
                }
                AbandonReaderLocked(largest);
                Interlocked.Increment(ref outgrowCount);
                victim = largest;
                wake = DrainWaitersLocked();
                return true;
            }
        }
        finally
        {
            victim?.CancelOutgrown();
            Wake(wake);
        }
    }

    /// <summary>Marks <paramref name="lease"/> itself outgrown so it defers to read-alone when sibling bytes have not yet unwound.</summary>
    internal void AbandonSelf(IndexBuildLease lease)
    {
        List<Waiter>? wake = null;
        var abandoned = false;
        lock (gate)
        {
            if (lease.Outgrown || lease.Released || lease.ReadAlone) return;
            AbandonReaderLocked(lease);
            Interlocked.Increment(ref outgrowCount);
            abandoned = true;
            wake = DrainWaitersLocked();
        }
        if (abandoned) lease.CancelOutgrown();
        Wake(wake);
    }

    /// <summary>Attempts to account for <paramref name="bytes"/> on a normal reader. If the shared allowance is full, abandons
    /// the largest active normal reader(s) until either this reader fits or this reader itself is the largest and outgrows.</summary>
    internal bool TryGrowNormal(IndexBuildLease lease, long bytes, bool allowOutgrow, out bool outgrown, out bool abandonedSibling)
    {
        outgrown = false;
        abandonedSibling = false;
        if (bytes <= 0) return !lease.Outgrown;
        List<IndexBuildLease>? toCancel = null;
        List<Waiter>? wake = null;
        try
        {
            lock (gate)
            {
                if (lease.Outgrown || lease.Released) { outgrown = lease.Outgrown; return false; }
                var shares = Shares;
                var queued = getQueuedWriteBytes();
                var netAllowance = shares.NetBuildAllowance;
                while (activeBuildBytes + bulkBytes + queued + pendingPass2Bytes + readAloneScratch + bytes > netAllowance)
                {
                    if (!allowOutgrow) return false;
                    var largest = LargestReaderLocked();
                    if (largest is null || ReferenceEquals(largest, lease))
                    {
                        AbandonReaderLocked(lease);
                        Interlocked.Increment(ref outgrowCount);
                        (toCancel ??= []).Add(lease);
                        wake ??= DrainWaitersLocked();
                        outgrown = true;
                        return false;
                    }
                    AbandonReaderLocked(largest);
                    Interlocked.Increment(ref outgrowCount);
                    abandonedSibling = true;
                    (toCancel ??= []).Add(largest);
                    wake ??= DrainWaitersLocked();
                }
                lease.ChargedBytes += bytes;
                activeBuildBytes += bytes;
                return true;
            }
        }
        finally
        {
            if (toCancel is not null)
                foreach (var victim in toCancel) victim.CancelOutgrown();
            Wake(wake);
        }
    }

    internal void RollbackNormal(IndexBuildLease lease, long bytes)
    {
        if (bytes <= 0) return;
        List<Waiter>? wake = null;
        lock (gate)
        {
            if (!lease.Released && !lease.Outgrown)
            {
                var drop = Math.Min(bytes, lease.ChargedBytes);
                lease.ChargedBytes -= drop;
                activeBuildBytes = Math.Max(0, activeBuildBytes - drop);
                wake = DrainWaitersLocked();
            }
        }
        Wake(wake);
    }

    internal void ReleaseLeaseBytes(IndexBuildLease lease, long bytes)
    {
        if (bytes <= 0) return;
        List<Waiter>? wake = null;
        lock (gate)
        {
            if (lease.ReadAlone)
            {
                lease.ChargedBytes = Math.Max(0, lease.ChargedBytes - bytes);
                return;
            }
            if (!lease.Released && !lease.Outgrown)
            {
                var drop = Math.Min(bytes, lease.ChargedBytes);
                lease.ChargedBytes -= drop;
                activeBuildBytes = Math.Max(0, activeBuildBytes - drop);
                wake = DrainWaitersLocked();
            }
        }
        Wake(wake);
    }

    internal void FinishLease(IndexBuildLease lease)
    {
        List<Waiter>? wake;
        lock (gate)
        {
            if (lease.Released) return;
            lease.Released = true;
            if (lease.ReadAlone)
            {
                if (ReferenceEquals(readAlone, lease))
                {
                    readAlone = null;
                    readAloneScratch = 0;
                }
            }
            else if (!lease.Outgrown)
            {
                if (activeReaders.Remove(lease))
                    activeBuildBytes = Math.Max(0, activeBuildBytes - lease.ChargedBytes);
            }
            wake = DrainWaitersLocked();
        }
        Wake(wake);
    }

    private IndexBuildLease? LargestReaderLocked()
    {
        IndexBuildLease? best = null;
        foreach (var reader in activeReaders)
            if (best is null || reader.ChargedBytes > best.ChargedBytes) best = reader;
        return best;
    }

    private void AbandonReaderLocked(IndexBuildLease lease)
    {
        lease.Outgrown = true;
        if (activeReaders.Remove(lease))
            activeBuildBytes = Math.Max(0, activeBuildBytes - lease.ChargedBytes);
    }

    private List<Waiter>? DrainWaitersLocked()
    {
        List<Waiter>? wake = null;
        if (readAlone is null)
        {
            while (readAloneWaiters.TryDequeue(out var next))
            {
                if (next.Done) continue;
                next.Done = true;
                (wake ??= []).Add(next);
                break;
            }
        }
        while (normalWaiters.TryDequeue(out var waiter))
        {
            if (waiter.Done) continue;
            waiter.Done = true;
            (wake ??= []).Add(waiter);
        }
        return wake;
    }

    private static void Wake(List<Waiter>? waiters)
    {
        if (waiters is null) return;
        foreach (var waiter in waiters) waiter.Ready.TrySetResult();
    }
}

/// <summary>One build reader's lease from <see cref="IndexBuildCoordinator"/> (normal or read-alone).</summary>
internal sealed class IndexBuildLease : IDisposable
{
    private readonly IndexBuildCoordinator coordinator;
    private readonly CancellationTokenSource? outgrownSource;
    private IndexReservation? reservation;
    private long creditBytes;
    private volatile bool outgrown;
    private int handedOff;
    private int disposed;

    internal IndexBuildLease(IndexBuildCoordinator coordinator, bool readAlone, long creditBytes, long readAloneBound, long encodingScratch, IndexReservation? reservation = null)
    {
        this.coordinator = coordinator;
        this.reservation = reservation;
        this.creditBytes = Math.Max(0, creditBytes);
        ReadAlone = readAlone;
        ReadAloneBound = readAloneBound;
        EncodingScratchBytes = encodingScratch;
        if (!readAlone) outgrownSource = new CancellationTokenSource();
    }

    internal void SetReservation(IndexReservation res) => Interlocked.Exchange(ref reservation, res)?.Dispose();

    public bool ReadAlone { get; }
    public long CreditBytes => Interlocked.Read(ref creditBytes);
    /// <summary>Clamps <see cref="CreditBytes"/> down to the actual pinned predecessor's current bytes (e.g. if the predecessor
    /// was evicted or slimmed between entering the coordinator and <c>Hold</c>).</summary>
    internal void ClampCredit(long actualCreditBytes)
    {
        var clamped = Math.Max(0, actualCreditBytes);
        long current;
        while ((current = Interlocked.Read(ref creditBytes)) > clamped)
            if (Interlocked.CompareExchange(ref creditBytes, clamped, current) == current) return;
    }
    public long ReadAloneBound { get; private set; }
    public long EncodingScratchBytes { get; }
    public long ChargedBytes { get; internal set; }
    /// <summary>Remaining up-front reserved bytes still available on this lease (for checks).</summary>
    public long ReservedRemaining => Volatile.Read(ref reservation)?.Remaining ?? 0;
    internal bool Released { get; set; }
    public bool Outgrown { get => outgrown; internal set => outgrown = value; }
    public CancellationToken OutgrownToken => outgrownSource?.Token ?? CancellationToken.None;
    /// <summary>Bytes currently held by other active normal readers (which outgrowing can reclaim).</summary>
    public long OtherActiveBuildBytes => coordinator.OtherActiveBuildBytes(this);

    internal void SetReadAloneBound(long bound) => ReadAloneBound = bound;

    internal void CancelOutgrown()
    {
        try { outgrownSource?.Cancel(); } catch (ObjectDisposedException) { }
    }

    /// <summary>Keep-free floor for any build charge: never touches interactive reserve, cold-scan scratch, or pending details hold-back.</summary>
    public long BuildKeepFree(long extraKeepFree)
    {
        var shares = coordinator.Shares;
        return Math.Max(extraKeepFree, shares.HeldBack + shares.PendingDetailsHoldBack);
    }

    /// <summary>Consumes up to <paramref name="bytes"/> from <see cref="reservation"/> and takes any remaining delta from
    /// <see cref="IndexBudget.TryTake"/>, enforcing <paramref name="keepFree"/> even when consuming from <see cref="reservation"/>
    /// so higher floors (<c>newDetailsFloor</c>, <c>NamesReserveBytes</c>, <c>HeldBack</c>) are never bypassed.</summary>
    private bool TryTakeBudgetOrReservation(long bytes, long keepFree)
    {
        var res = Volatile.Read(ref reservation);
        var resAvail = res?.Remaining ?? 0;
        if (coordinator.Budget.Free + resAvail - bytes < keepFree) return false;
        var fromRes = res?.TryConsumeUpTo(bytes) ?? 0;
        var delta = bytes - fromRes;
        if (delta == 0) return true;
        if (coordinator.Budget.TryTake(delta, keepFree)) return true;
        if (fromRes > 0) res!.Return(fromRes);
        return false;
    }

    /// <summary>Charges <paramref name="bytes"/> to the coordinator and budget without waiting. Throws <see cref="BuildOutgrownException"/>
    /// when a normal reader outgrows the shared build allowance.</summary>
    public bool TryChargeBudget(long bytes, long extraKeepFree = 0, bool allowOutgrow = true)
    {
        if (outgrown) throw new BuildOutgrownException();
        if (bytes <= 0) return true;
        var shares = coordinator.Shares;
        var keepFree = Math.Max(extraKeepFree, shares.HeldBack + shares.PendingDetailsHoldBack);
        if (ReadAlone)
        {
            if (CreditBytes + ChargedBytes + bytes > shares.Limit / 2 || CreditBytes + ChargedBytes + bytes > ReadAloneBound) return false;
            if (!TryTakeBudgetOrReservation(bytes, keepFree)) return false;
            ChargedBytes += bytes;
            return true;
        }
        var otherActive = coordinator.OtherActiveBuildBytes(this);
        var reservedAvail = Volatile.Read(ref reservation)?.Remaining ?? 0;
        if (coordinator.Budget.Free + reservedAvail + otherActive - bytes < keepFree) return false;
        if (!coordinator.TryGrowNormal(this, bytes, allowOutgrow, out var didOutgrow, out var abandonedSibling))
        {
            if (didOutgrow) throw new BuildOutgrownException();
            return false;
        }
        if (TryTakeBudgetOrReservation(bytes, keepFree))
            return true;
        coordinator.RollbackNormal(this, bytes);
        if (allowOutgrow && otherActive > 0)
        {
            // If TryGrowNormal already abandoned a sibling (whose IndexBudget bytes unwind asynchronously), defer this reader
            // directly without killing a second sibling.
            if (abandonedSibling)
            {
                coordinator.AbandonSelf(this);
                throw new BuildOutgrownException();
            }
            coordinator.TryOutgrowOnBudgetPressure(this, out var selfOutgrew);
            if (selfOutgrew) throw new BuildOutgrownException();
            if (coordinator.TryGrowNormal(this, bytes, allowOutgrow: false, out _, out _) && TryTakeBudgetOrReservation(bytes, keepFree))
                return true;
            coordinator.RollbackNormal(this, bytes);
            coordinator.AbandonSelf(this);
            throw new BuildOutgrownException();
        }
        return false;
    }

    /// <summary>Acquires a text from <paramref name="pool"/> and accounts any new pool bytes against this lease without waiting.
    /// Throws <see cref="BuildOutgrownException"/> when a normal reader outgrows the shared build allowance.</summary>
    public bool TryAcquireText(StringPool pool, object value, long extraKeepFree, out object? acquired, out long took, bool allowOutgrow = true)
    {
        if (outgrown) throw new BuildOutgrownException();
        var shares = coordinator.Shares;
        var keepFree = Math.Max(extraKeepFree, shares.HeldBack + shares.PendingDetailsHoldBack);
        var cost = StringPool.Cost(value);
        IndexReservation? UsableReservation()
        {
            var res = Volatile.Read(ref reservation);
            return res is not null && coordinator.Budget.Free + res.Remaining - cost >= keepFree ? res : null;
        }
        acquired = pool.TryAcquire(value, keepFree, out took, reservation: UsableReservation());
        if (acquired is null)
        {
            if (!ReadAlone && allowOutgrow)
            {
                var otherActive = coordinator.OtherActiveBuildBytes(this);
                var reservedAvail = Volatile.Read(ref reservation)?.Remaining ?? 0;
                if (otherActive > 0 && coordinator.Budget.Free + reservedAvail + otherActive - cost >= keepFree)
                {
                    coordinator.TryOutgrowOnBudgetPressure(this, out var selfOutgrew);
                    if (selfOutgrew) throw new BuildOutgrownException();
                    acquired = pool.TryAcquire(value, keepFree, out took, reservation: UsableReservation());
                    if (acquired is null)
                    {
                        coordinator.AbandonSelf(this);
                        throw new BuildOutgrownException();
                    }
                }
            }
            if (acquired is null) return false;
        }
        if (took == 0) return true;
        if (ReadAlone)
        {
            if (CreditBytes + ChargedBytes + took > shares.Limit / 2 || CreditBytes + ChargedBytes + took > ReadAloneBound)
            {
                pool.Release([acquired]);
                acquired = null;
                took = 0;
                return false;
            }
            ChargedBytes += took;
            return true;
        }
        if (!coordinator.TryGrowNormal(this, took, allowOutgrow, out var didOutgrow, out _))
        {
            pool.Release([acquired]);
            acquired = null;
            took = 0;
            if (didOutgrow) throw new BuildOutgrownException();
            return false;
        }
        return true;
    }

    /// <summary>Gives back temporary build bytes (e.g. a listing buffer or Seed CSR arrays) from this lease's charge.</summary>
    public void ReleaseBytes(long bytes) => coordinator.ReleaseLeaseBytes(this, bytes);

    /// <summary>Transfers ownership of a read-alone slot to the store's write completion callback. Returns the release callback
    /// to run once the write commits, is refused, or is abandoned. Any unused build-time reservation is returned to the budget
    /// immediately rather than staying locked while the async write completes.</summary>
    public Action HandOffReadAlone()
    {
        if (!ReadAlone) return static () => { };
        if (Interlocked.Exchange(ref handedOff, 1) != 0) return static () => { };
        Interlocked.Exchange(ref reservation, null)?.Dispose();
        return ReleaseNow;
    }

    private void ReleaseNow()
    {
        if (Interlocked.Exchange(ref disposed, 1) != 0) return;
        coordinator.FinishLease(this);
        Interlocked.Exchange(ref reservation, null)?.Dispose();
        outgrownSource?.Dispose();
    }

    public void Dispose()
    {
        if (ReadAlone && Volatile.Read(ref handedOff) != 0) return;
        ReleaseNow();
    }
}
