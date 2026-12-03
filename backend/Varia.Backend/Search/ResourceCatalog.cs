namespace Varia.Backend.Search;

/// <summary>What identifies one resource database's objects: the server's version and edition, and the fingerprint
/// (<see cref="ObjectSearchSql.ResourceFingerprint"/>) of the objects the login sees, plus whether definitions were read.</summary>
internal sealed record ResourceKey(string Version, int Edition, long Count, DateTime? Latest, int Checksum, bool Definitions);

/// <summary>The resource database's objects for one key: the sys and INFORMATION_SCHEMA views, procedures and functions that
/// every database of every server with that key shows. Search lists them once per connection, not once per database.</summary>
internal sealed class ResourceSet(ResourceKey key, ObjectTable table, int modules, int cut, long bytes = 0, int leftOut = 0, bool[]? forcedTextMask = null, long neededBytes = 0)
{
    public ResourceKey Key { get; } = key;
    /// <summary>The memory its records hold, charged once whatever the connections that share it; its names and definitions are
    /// the pool's.</summary>
    public long Bytes { get; } = bytes;
    /// <summary>Mask of text slots acquired as forced resource names (<see cref="StringPool.ForcedTextBytes"/>).</summary>
    internal bool[] ForcedTextMask { get; } = forcedTextMask ?? [];
    public ObjectTable Table { get; } = table;
    public int Modules { get; } = modules;
    public int Cut { get; } = cut;
    /// <summary>The part of <see cref="Cut"/> left out whole because the index's memory ran out.</summary>
    public int LeftOut { get; } = leftOut;
    /// <summary>Definition bytes that did not fit above the names reserve when this set was shared (0 when none were left out).</summary>
    public long NeededBytes { get; } = neededBytes;
    /// <summary>When the set was shared (UTC), which is when its read finished: what its saved file states.</summary>
    public DateTime ReadAt { get; } = DateTime.UtcNow;
}

/// <summary>What a shared read answers: the objects, and for a set loaded from a file (<see cref="IndexFile.LoadResource"/>) how
/// many definitions it had left out for memory when it was saved and its recorded definition need.</summary>
internal readonly record struct SavedResource(ObjectTable Table, int LeftOut = 0, long NeededBytes = 0);

/// <summary>
/// The resource database's objects, shared by every connection whose server has the same key, reference counted and dropped
/// when the last connection lets go — or, with saving off (<paramref name="retainReleased"/> true and <paramref name="retainFor"/>
/// positive), kept charged in memory for <paramref name="retainFor"/> after its last release so a reconnect reuses it (K19).
/// Its names and definitions come from the <see cref="StringPool"/>, so two builds whose
/// system modules overlap (a cumulative update changes few of them), and the databases that hold the same text, share each
/// identical text. A set's records and names are charged whatever the budget holds (every connection needs them, and they are a
/// few MiB); a definition is left out when less than <paramref name="keepFree"/> (the names' reserve, read as each set is
/// shared, since a build may change the limit) is free.
/// </summary>
internal sealed class ResourceCatalog(
    StringPool pool,
    Func<long>? keepFree = null,
    IndexAdmissionQueue? admission = null,
    Func<bool>? retainReleased = null,
    TimeSpan? retainFor = null,
    Func<DateTime>? clock = null) : IDisposable
{
    /// <summary>How long a released resource set stays charged in memory when saving is off (K19).</summary>
    public static readonly TimeSpan DefaultRetainAfterRelease = TimeSpan.FromMinutes(10);

    private readonly object gate = new();
    private readonly Dictionary<ResourceKey, Entry> sets = [];
    /// <summary>Sets a newer read of the same key replaces (<see cref="Retire"/>), kept charged until their last holder lets go.</summary>
    private readonly Dictionary<ResourceSet, Entry> retired = new(ReferenceEqualityComparer.Instance);
    private readonly TimeSpan retainWindow = retainFor is { } window && window > TimeSpan.Zero ? window : TimeSpan.Zero;
    private readonly Func<DateTime> nowClock = clock ?? (() => DateTime.UtcNow);
    private Timer? expiryTimer;
    private bool disposed;
    private long forcedRecordBytes;

    /// <summary>Optional wait timeout when reserving resource-set definitions through <see cref="IndexAdmissionQueue"/> before
    /// acquiring <c>ResourceCatalog.gate</c>. Defaults to immediate (0) when no evictor is wired, or 5 s when one is.</summary>
    internal TimeSpan? DefinitionReserveTimeout { get; set; }

    /// <summary>Upper bound of bytes needed to pool a resource table's non-name (definition) texts, computed before taking
    /// <c>ResourceCatalog.gate</c> so <see cref="Share"/> never waits under a gate.</summary>
    internal static long DefinitionReserveBytes(ObjectTable table)
    {
        var names = table.NameTexts();
        var texts = table.Texts;
        long total = 0;
        for (var at = 0; at < texts.Count; at++)
            if (!names[at] && texts[at] is { } text) total += StringPool.Cost(text);
        return total;
    }

    private sealed class Entry(CancellationTokenSource lifetime)
    {
        /// <summary>The shared read's own lifetime: its limit, or the last waiter leaving. No caller's token stops it, so a
        /// connection that stops its build (or disconnects) never aborts another's wait.</summary>
        public CancellationTokenSource Lifetime { get; } = lifetime;
        public TaskCompletionSource<ResourceSet> Load { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        /// <summary>References: callers waiting or holding the set.</summary>
        public int Refs;
        /// <summary>The read finished and its set is charged to the pool (under the gate).</summary>
        public ResourceSet? Shared;
        /// <summary>Every waiter left before the read finished: its result is not kept.</summary>
        public bool Abandoned;
        /// <summary>When a released set kept in memory (saving off) expires and is dropped (UTC), or null while held.</summary>
        public DateTime? ExpiresAt;
    }

    /// <summary>Sets held or retained (the checks read it).</summary>
    public int Sets
    {
        get
        {
            lock (gate)
            {
                SweepExpiredLocked(nowClock());
                return sets.Count;
            }
        }
    }

    /// <summary>Sets kept charged in memory after their last release while awaiting reconnect or expiry (the checks read it).</summary>
    internal int Retained
    {
        get
        {
            lock (gate)
            {
                SweepExpiredLocked(nowClock());
                return sets.Values.Count(entry => entry.Refs == 0 && entry.Shared is not null);
            }
        }
    }

    /// <summary>The sets read and charged to the budget, each once however many connections hold it (the Memory panel's Nerd metrics).</summary>
    public List<ResourceSet> Held
    {
        get
        {
            lock (gate)
            {
                SweepExpiredLocked(nowClock());
                return [.. sets.Values.Select(entry => entry.Shared).OfType<ResourceSet>(), .. retired.Keys];
            }
        }
    }

    /// <summary>Total forced bytes currently pinned by shared and retired resource sets: record/detail bytes plus exact
    /// distinct forced text bytes in <see cref="StringPool.ForcedTextBytes"/> (lock-free).</summary>
    public long ForcedBytes => Interlocked.Read(ref forcedRecordBytes) + pool.ForcedTextBytes;

    /// <summary>Whether <paramref name="set"/> is the one its key is shared as now (not retired for a newer read).</summary>
    public bool Current(ResourceSet set)
    {
        lock (gate) return sets.TryGetValue(set.Key, out var entry) && ReferenceEquals(entry.Shared, set);
    }

    /// <summary>Stops sharing <paramref name="set"/>, so the next <see cref="AcquireAsync"/> for its key reads the objects again: for
    /// a set whose definitions were left out for memory, once there is room. Connections that hold it keep it, charged, until
    /// each lets go (its own next build takes the newer set); a retained set with no holder is dropped at once.</summary>
    public void Retire(ResourceSet set)
    {
        lock (gate)
        {
            if (!sets.TryGetValue(set.Key, out var entry) || !ReferenceEquals(entry.Shared, set)) return;
            sets.Remove(set.Key);
            entry.ExpiresAt = null;
            if (entry.Refs == 0)
            {
                Drop(set);
                ArmTimerLocked(nowClock());
            }
            else
            {
                retired[set] = entry;
            }
        }
    }

    /// <summary>The set for <paramref name="key"/>, read by <paramref name="read"/> only when no connection holds it (or is reading
    /// it, or retains it in memory); a caller that shares a read waits for it. The read runs under its own token, limited to <paramref name="limit"/> and
    /// cancelled only when every caller waiting for it has stopped (<paramref name="token"/>); a read past its limit throws
    /// <see cref="TimeoutException"/>. Each successful call takes a reference that <see cref="Release"/> gives back.</summary>
    public Task<ResourceSet> AcquireAsync(ResourceKey key, Func<CancellationToken, Task<ObjectTable>> read, TimeSpan? limit = null, CancellationToken token = default) =>
        AcquireSavedAsync(key, async readToken => new SavedResource(await read(readToken)), limit, token);

    /// <summary>As <see cref="AcquireAsync"/>, for a read that may answer a set <see cref="IndexFile"/> loaded: such a set is shared
    /// exactly as a read's is (its names taken whatever the budget holds, a definition left out below the reserve), and the
    /// definitions it had already left out for memory when it was saved stay counted.</summary>
    public async Task<ResourceSet> AcquireSavedAsync(ResourceKey key, Func<CancellationToken, Task<SavedResource>> read, TimeSpan? limit = null, CancellationToken token = default)
    {
        token.ThrowIfCancellationRequested();
        Entry entry;
        var start = false;
        lock (gate)
        {
            var now = nowClock();
            SweepExpiredLocked(now);
            if (!sets.TryGetValue(key, out entry!))
            {
                entry = new Entry(new CancellationTokenSource());
                if (limit is { } bound) entry.Lifetime.CancelAfter(bound);
                sets[key] = entry;
                start = true;
            }
            else if (entry.ExpiresAt is not null)
            {
                // Reused from the post-release retention window: active again.
                entry.ExpiresAt = null;
                ArmTimerLocked(now);
            }
            entry.Refs++;
        }
        if (start) _ = RunAsync(key, entry, read);
        try { return await entry.Load.Task.WaitAsync(token); }
        catch
        {
            CancellationTokenSource? stop = null;
            lock (gate)
            {
                if (--entry.Refs == 0 && entry.Shared is null && !entry.Abandoned)
                {
                    // The last waiter left a read still running: stop it and let the next build read again.
                    entry.Abandoned = true;
                    if (sets.TryGetValue(key, out var current) && ReferenceEquals(current, entry)) sets.Remove(key);
                    stop = entry.Lifetime;
                }
                else if (entry.Refs == 0 && entry.Shared is { } set && sets.TryGetValue(key, out var current) && ReferenceEquals(current, entry))
                {
                    // The read finished as the last waiter left: nobody holds the set.
                    sets.Remove(key);
                    Drop(set);
                }
                // The same, for a set retired meanwhile.
                else if (entry.Refs == 0 && entry.Shared is { } gone && retired.Remove(gone)) Drop(gone);
            }
            try { stop?.Cancel(); } catch (ObjectDisposedException) { }
            throw;
        }
    }

    /// <summary>Runs the shared read and completes <see cref="Entry.Load"/>; it never throws.
    /// Reserves room for resource definitions through <see cref="IndexAdmissionQueue"/> BEFORE acquiring <c>ResourceCatalog.gate</c>,
    /// releasing any unused reservation outside the gate on completion, abandonment, error, or cancellation.</summary>
    private async Task RunAsync(ResourceKey key, Entry entry, Func<CancellationToken, Task<SavedResource>> read)
    {
        IndexReservation? reservation = null;
        try
        {
            var objects = await read(entry.Lifetime.Token);
            if (admission is not null)
            {
                var defBytes = DefinitionReserveBytes(objects.Table);
                if (defBytes > 0)
                {
                    var reserve = keepFree?.Invoke() ?? 0;
                    var wait = DefinitionReserveTimeout ?? (admission.Evict is not null ? TimeSpan.FromSeconds(5) : TimeSpan.Zero);
                    reservation = await admission.ReserveAsync(defBytes, keepFree: reserve, priority: IndexAdmissionPriority.Background, timeout: wait, token: entry.Lifetime.Token);
                }
            }
            lock (gate)
            {
                if (entry.Abandoned) throw new OperationCanceledException(entry.Lifetime.Token);
                var shared = Share(key, objects.Table, objects.LeftOut, objects.NeededBytes, reservation);
                entry.Shared = shared;
                Interlocked.Add(ref forcedRecordBytes, shared.Bytes);
            }
            reservation?.Dispose();
            reservation = null;
            entry.Load.SetResult(entry.Shared);
        }
        catch (Exception error)
        {
            reservation?.Dispose();
            reservation = null;
            // A failed read is not kept: the next build reads again.
            bool abandoned;
            lock (gate)
            {
                abandoned = entry.Abandoned;
                if (sets.TryGetValue(key, out var current) && ReferenceEquals(current, entry)) sets.Remove(key);
            }
            entry.Load.SetException(!abandoned && entry.Lifetime.IsCancellationRequested ? new TimeoutException("The shared read took longer than its limit.", error) : error);
        }
        finally
        {
            reservation?.Dispose();
            entry.Lifetime.Dispose();
        }
    }

    /// <summary>Gives back one reference; the last one drops the set and its references to pooled texts, or keeps it charged
    /// in memory for <see cref="DefaultRetainAfterRelease"/> when saving is off so a reconnect reuses it (K19).</summary>
    public void Release(ResourceSet set)
    {
        var mayRetain = retainWindow > TimeSpan.Zero && (retainReleased is null || retainReleased());
        lock (gate)
        {
            if (sets.TryGetValue(set.Key, out var entry) && ReferenceEquals(entry.Shared, set))
            {
                if (--entry.Refs > 0) return;
                if (!disposed && mayRetain)
                {
                    var now = nowClock();
                    entry.ExpiresAt = now + retainWindow;
                    ArmTimerLocked(now);
                    return;
                }
                sets.Remove(set.Key);
                entry.ExpiresAt = null;
                Drop(set);
                ArmTimerLocked(nowClock());
            }
            else if (retired.TryGetValue(set, out var old) && --old.Refs <= 0)
            {
                retired.Remove(set);
                Drop(set);
            }
        }
    }

    /// <summary>Retires and drops any released sets whose retention window has elapsed (called on timer ticks, on reads, and by
    /// offline checks with an injectable clock). Answers how many sets were retired.</summary>
    public int SweepExpired()
    {
        lock (gate) return disposed ? 0 : SweepExpiredLocked(nowClock());
    }

    /// <summary>Drops all retained (unreferenced) sets and stops the expiry timer.</summary>
    public void Dispose()
    {
        Timer? timer;
        lock (gate)
        {
            if (disposed) return;
            disposed = true;
            timer = expiryTimer;
            expiryTimer = null;
            List<ResourceKey>? toDrop = null;
            foreach (var (key, entry) in sets)
            {
                if (entry.Refs == 0 && entry.Shared is not null)
                    (toDrop ??= []).Add(key);
            }
            if (toDrop is not null)
            {
                foreach (var key in toDrop)
                {
                    var entry = sets[key];
                    sets.Remove(key);
                    entry.ExpiresAt = null;
                    Drop(entry.Shared!);
                }
            }
        }
        timer?.Dispose();
    }

    private int SweepExpiredLocked(DateTime now)
    {
        List<ResourceKey>? expired = null;
        foreach (var (key, entry) in sets)
        {
            if (entry.Refs == 0 && entry.Shared is not null && entry.ExpiresAt is { } expires && now >= expires)
                (expired ??= []).Add(key);
        }
        if (expired is null)
        {
            ArmTimerLocked(now);
            return 0;
        }
        foreach (var key in expired)
        {
            var entry = sets[key];
            sets.Remove(key);
            entry.ExpiresAt = null;
            Drop(entry.Shared!);
        }
        ArmTimerLocked(now);
        return expired.Count;
    }

    private void ArmTimerLocked(DateTime now)
    {
        if (disposed) return;
        DateTime? earliest = null;
        foreach (var entry in sets.Values)
        {
            if (entry.Refs == 0 && entry.Shared is not null && entry.ExpiresAt is { } expires && (earliest is null || expires < earliest))
                earliest = expires;
        }
        if (earliest is null)
        {
            try { expiryTimer?.Change(Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan); } catch (ObjectDisposedException) { }
            return;
        }
        var delay = earliest.Value - now;
        if (delay < TimeSpan.FromMilliseconds(1)) delay = TimeSpan.FromMilliseconds(1);
        else if (delay > TimeSpan.FromDays(1)) delay = TimeSpan.FromDays(1);
        if (expiryTimer is null)
            expiryTimer = new Timer(_ => SweepExpired(), null, delay, Timeout.InfiniteTimeSpan);
        else
            try { expiryTimer.Change(delay, Timeout.InfiniteTimeSpan); } catch (ObjectDisposedException) { }
    }

    /// <summary>Told of each set the catalog drops (its last reference given back), under the catalog's lock: the store withdraws
    /// a save still queued for it (<see cref="IndexStore.ReleasedResource"/>), which would keep alive memory the budget no longer
    /// counts.</summary>
    public Action<ResourceSet>? Dropped { get; set; }

    private void Drop(ResourceSet set)
    {
        Dropped?.Invoke(set);
        Interlocked.Add(ref forcedRecordBytes, -set.Bytes);
        pool.Budget.Release(set.Bytes);
        pool.ReleaseResource(set.Table.Texts, set.ForcedTextMask);
    }

    /// <summary>The set with each text swapped for the pool's copy, one reference a slot: names are taken whatever the
    /// budget holds (counted in <see cref="StringPool.ForcedTextBytes"/> and never in <see cref="StringPool.NamesTextBytes"/>),
    /// and definitions consume from the pre-reserved <paramref name="reservation"/> (or non-blocking <see cref="IndexBudget.TryTake"/>
    /// above the reserve) and are left out and counted as cut if refused.</summary>
    private ResourceSet Share(ResourceKey key, ObjectTable table, int alreadyLeftOut, long alreadyNeededBytes = 0, IndexReservation? reservation = null)
    {
        var bytes = table.Count * IndexMemory.RecordBytes + (table.Details?.Bytes ?? 0);
        pool.Budget.Force(bytes);
        var names = table.NameTexts();
        var texts = table.Texts;
        var copies = new object?[texts.Count];
        var reserve = keepFree?.Invoke() ?? 0;
        long missingDefBytes = 0;
        for (var at = 0; at < copies.Length; at++)
        {
            if (texts[at] is not { } text) continue;
            if (names[at])
                copies[at] = pool.TryAcquire(text, 0, out _, force: true, namesTier: false, forcedTier: true);
            else
            {
                copies[at] = pool.TryAcquire(text, reserve, out _, force: false, namesTier: false, reservation: reservation);
                if (copies[at] is null) missingDefBytes += StringPool.Cost(text);
            }
        }
        var shared = table.WithTexts(copies);
        var modules = 0;
        // A saved set's entries no longer say which of them lost a definition to memory before it was saved: only how many.
        var cut = alreadyLeftOut;
        var leftOut = alreadyLeftOut;
        for (var at = 0; at < shared.Count; at++)
        {
            if (shared.HasDefinition(at)) { modules++; if (shared.DefinitionCut(at)) cut++; }
            else if (table.HasDefinition(at)) { cut++; leftOut++; }
        }
        var needed = leftOut > 0 ? Math.Max(missingDefBytes, alreadyNeededBytes) : 0;
        return new ResourceSet(key, shared, modules, cut, bytes, leftOut, names, needed);
    }
}
