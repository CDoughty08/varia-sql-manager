using System.Collections.Concurrent;

namespace Varia.Backend.Search;

/// <summary>The evictable/accounted tiers tracked by <see cref="IndexLedger"/>.</summary>
[Flags]
internal enum IndexLedgerTier : byte
{
    None = 0,
    Names = 1,
    Children = 2,
    Definitions = 4,
    Listing = 8,
    LowerTiers = Children | Definitions | Listing,
    All = Names | Children | Definitions | Listing
}

/// <summary>
/// Per-tier structural memory breakdown for one <see cref="DatabaseIndex"/> (excluding shared pooled text payloads in
/// <see cref="StringPool"/>, which are tracked separately via <see cref="StringPool.NamesTextBytes"/> and
/// <see cref="StringPool.Stats"/>).
/// <list type="bullet">
/// <item><see cref="Names"/>: names entries (<c>NamesCount * RecordBytes</c>), names <c>Pooled</c> slots, dense
/// <see cref="BigQueryFacts"/> slots array, and BigQuery shard groups.</item>
/// <item><see cref="Children"/>: detail child entries, children <c>Pooled</c> slots, <see cref="ObjectDetails"/>, BigQuery
/// table/column descriptions, and lookup arrays (<see cref="Lookup"/>).</item>
/// <item><see cref="Definitions"/>: definition <c>Pooled</c> slots.</item>
/// <item><see cref="Listing"/>: SQL Server catalog listing (<see cref="DatabaseIndex.Extra"/> / pending <c>ListingCharge</c>).</item>
/// <item><see cref="Residual"/>: any removed-row read slack beyond live structures (0 on all clean reads/loads), ensuring
/// <see cref="BaseTotal"/> == <see cref="DatabaseIndex.Bytes"/> and <see cref="Total"/> == <see cref="DatabaseIndex.Bytes"/>
/// + <see cref="DatabaseIndex.LookupBytes"/> identically with zero drift.</item>
/// </list>
/// </summary>
internal readonly record struct TierStructuralCharges(long Names, long Children, long Definitions, long Listing, long Lookup, long Residual)
{
    public long BaseTotal => Total - Lookup;
    public long Total => Names + Children + Definitions + Listing + Residual;

    public long BytesFor(IndexLedgerTier tier) => tier switch
    {
        IndexLedgerTier.Names => Names,
        IndexLedgerTier.Children => Children,
        IndexLedgerTier.Definitions => Definitions,
        IndexLedgerTier.Listing => Listing,
        _ => 0
    };
}

/// <summary>
/// Lock-free <see cref="Interlocked"/> recency timestamps for a logical unit, shared across every connection holding that unit
/// so recency reflects the most recent use across all windows without ever taking <see cref="IndexLedger"/>'s lock.
/// </summary>
internal sealed class IndexRecencyStamp(string unitId)
{
    private long namesStamp;
    private long childrenStamp;
    private long definitionsStamp;
    private long listingStamp;
    private long unitStamp;
    internal int ActiveRefs;

    public string UnitId { get; } = unitId;
    public long NamesStamp => Interlocked.Read(ref namesStamp);
    public long ChildrenStamp => Interlocked.Read(ref childrenStamp);
    public long DefinitionsStamp => Interlocked.Read(ref definitionsStamp);
    public long ListingStamp => Interlocked.Read(ref listingStamp);
    public long UnitStamp => Interlocked.Read(ref unitStamp);

    public long StampOf(IndexLedgerTier tier) => tier switch
    {
        IndexLedgerTier.Names => NamesStamp,
        IndexLedgerTier.Children => ChildrenStamp,
        IndexLedgerTier.Definitions => DefinitionsStamp,
        IndexLedgerTier.Listing => ListingStamp,
        _ => UnitStamp
    };

    /// <summary>Monotonically raises the specified tier stamps (and <see cref="UnitStamp"/>) using lock-free Interlocked CAS.</summary>
    public void Touch(IndexLedgerTier tiers, long tick)
    {
        if (tiers == IndexLedgerTier.None || tick <= 0) return;
        if ((tiers & IndexLedgerTier.Names) != 0) Raise(ref namesStamp, tick);
        if ((tiers & IndexLedgerTier.Children) != 0) Raise(ref childrenStamp, tick);
        if ((tiers & IndexLedgerTier.Definitions) != 0) Raise(ref definitionsStamp, tick);
        if ((tiers & IndexLedgerTier.Listing) != 0) Raise(ref listingStamp, tick);
        Raise(ref unitStamp, tick);
    }

    private static void Raise(ref long location, long value)
    {
        long current;
        while (value > (current = Interlocked.Read(ref location)))
            if (Interlocked.CompareExchange(ref location, value, current) == current) return;
    }
}

/// <summary>One registered unit copy in <see cref="IndexLedger"/>.</summary>
internal sealed class IndexLedgerEntry(string connectionId, string unitId, IndexUnitKind kind, DatabaseIndex unit, IndexRecencyStamp recency, long sequence)
{
    public string ConnectionId { get; } = connectionId;
    public string UnitId { get; } = unitId;
    public IndexUnitKind Kind { get; } = kind;
    public DatabaseIndex Unit { get; } = unit;
    public IndexRecencyStamp Recency { get; } = recency;
    public long Sequence { get; } = sequence;
}

/// <summary>One victim candidate returned by <see cref="IndexLedger.PickVictims"/> in strict LRU order.</summary>
internal readonly record struct IndexLedgerVictim(IndexLedgerEntry Entry, IndexLedgerTier Tier, long Stamp, long StructuralBytes);

/// <summary>
/// Service-wide recency ledger for held index units and tiers (docs/search-index.md, Evicting and loading parts).
/// <para>Lock discipline: <see cref="gate"/> is completely independent of every other lock in the backend — it is NEVER held
/// while taking <c>State.Gate</c>, <c>ConnectionIndex.gate</c>, <c>DatabaseIndex.gate</c>, <c>ResourceCatalog.gate</c>,
/// <c>StringPool.gate</c>, <c>IndexStore.gate</c>, or <c>IndexAdmissionQueue.gate</c>, and vice versa.
/// <see cref="Register"/> and <see cref="Unregister"/> update a lock-free <see cref="ConcurrentDictionary{TKey, TValue}"/>
/// directly so replaced/dropped units and their <see cref="IndexRecencyStamp"/>s are freed immediately without ever taking
/// <see cref="gate"/> or retaining strong references in a queue, and <see cref="Touch(DatabaseIndex, IndexLedgerTier)"/>
/// performs pure lock-free <see cref="Interlocked"/> writes on the shared <see cref="IndexRecencyStamp"/>.</para>
/// </summary>
internal sealed class IndexLedger
{
    private readonly object gate = new();
    private readonly ConcurrentDictionary<string, IndexRecencyStamp> sharedStamps = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<DatabaseIndex, IndexLedgerEntry> entries = new(ReferenceEqualityComparer.Instance);
    private long clock;
    private long nextSequence;

    /// <summary>Monotonic recency tick (lock-free).</summary>
    public long NextTick() => Interlocked.Increment(ref clock);

    /// <summary>Current recency clock value (for checks).</summary>
    public long CurrentTick => Interlocked.Read(ref clock);

    /// <summary>Number of currently registered unit copies.</summary>
    public int Count => entries.Count;

    /// <summary>Checks: whether <paramref name="unit"/> is currently referenced in the ledger.</summary>
    internal bool Contains(DatabaseIndex unit) => entries.ContainsKey(unit);

    /// <summary>Number of distinct logical unit recency stamps currently tracked (for leak checks).</summary>
    public int SharedStampCount => sharedStamps.Count;

    /// <summary>Builds the logical unit identifier shared across connections with the same store scope (or per-connection when
    /// no scope is present).</summary>
    public static string UnitIdOf(string connectionId, IndexStoreScope? scope, IndexUnitKind kind, DatabaseIndex unit)
    {
        var prefix = scope is not null ? "scope:" + scope.SeedHex : "conn:" + connectionId;
        return prefix + "\u0002" + (byte)kind + "\u0002" + unit.Key;
    }

    /// <summary>Lock-free registration called when a <see cref="DatabaseIndex"/> becomes held in a <see cref="ConnectionIndex"/>.
    /// Attaches the shared <see cref="IndexRecencyStamp"/> for <paramref name="unitId"/>, stamps initial recency for present tiers,
    /// and inserts directly without taking <see cref="gate"/>.</summary>
    public IndexLedgerEntry Register(string connectionId, string unitId, IndexUnitKind kind, DatabaseIndex unit)
    {
        var stamp = AcquireStamp(unitId);
        unit.AttachRecency(stamp);
        var hot = unit.HotTiers;
        var present = (hot & IndexLedgerTier.Names)
            | ((hot & IndexLedgerTier.Children) != 0 && !unit.ChildrenLeftOut && (unit.Table.Count > unit.Table.NamesCount || unit.Table.Details is not null || unit.Facts is { Descriptions.Count: > 0 } or { Metadata.Count: > 0 }) ? IndexLedgerTier.Children : IndexLedgerTier.None)
            | ((hot & IndexLedgerTier.Definitions) != 0 && !unit.DefinitionsLeftOut && unit.Modules > 0 ? IndexLedgerTier.Definitions : IndexLedgerTier.None)
            | ((hot & IndexLedgerTier.Listing) != 0 && !unit.Extra.IsEmpty ? IndexLedgerTier.Listing : IndexLedgerTier.None);
        if (present != IndexLedgerTier.None) stamp.Touch(present, NextTick());
        var entry = new IndexLedgerEntry(connectionId, unitId, kind, unit, stamp, Interlocked.Increment(ref nextSequence));
        while (true)
        {
            if (entries.TryAdd(unit, entry)) return entry;
            if (entries.TryRemove(unit, out var previous)) ReleaseStamp(previous.Recency);
        }
    }

    /// <summary>Lock-free unregistration called when a <see cref="DatabaseIndex"/> is replaced or dropped from a
    /// <see cref="ConnectionIndex"/>. Immediately removes the strong reference and decrements its shared stamp refcount without
    /// taking <see cref="gate"/>.</summary>
    public void Unregister(DatabaseIndex unit)
    {
        if (entries.TryRemove(unit, out var removed))
            ReleaseStamp(removed.Recency);
    }

    /// <summary>Stamps recency on <paramref name="unit"/>'s shared <see cref="IndexRecencyStamp"/> with lock-free
    /// <see cref="Interlocked"/> writes (never takes <see cref="gate"/>).</summary>
    public long Touch(DatabaseIndex unit, IndexLedgerTier tiers)
    {
        var tick = NextTick();
        unit.Recency.Touch(tiers, tick);
        return tick;
    }

    /// <summary>Stamps recency on a shared <see cref="IndexRecencyStamp"/> directly (lock-free).</summary>
    public long Touch(IndexRecencyStamp stamp, IndexLedgerTier tiers)
    {
        var tick = NextTick();
        stamp.Touch(tiers, tick);
        return tick;
    }

    /// <summary>Returns a snapshot of all currently registered entries (takes only <see cref="gate"/>).</summary>
    public List<IndexLedgerEntry> Snapshot()
    {
        lock (gate) return [.. entries.Values];
    }

    /// <summary>Picks evictable <c>(unit, tier)</c> candidates in strict least-recently-used order across all connections.
    /// Takes ONLY <see cref="gate"/> to snapshot the live registry — never acquires any index gate, <c>StringPool.gate</c>, or
    /// admission queue lock under <see cref="gate"/>, and performs no eviction itself.</summary>
    public List<IndexLedgerVictim> PickVictims(
        long targetBytes = long.MaxValue,
        IndexLedgerTier allowedTiers = IndexLedgerTier.LowerTiers,
        Func<IndexLedgerEntry, IndexLedgerTier, bool>? canEvict = null,
        int maxVictims = int.MaxValue)
    {
        if (targetBytes <= 0 || allowedTiers == IndexLedgerTier.None || maxVictims <= 0) return [];
        IndexLedgerEntry[] snapshot;
        lock (gate) snapshot = [.. entries.Values];
        // Compute charges, recency stamps, and predicates strictly outside gate so IndexLedger.gate never nests with DatabaseIndex.gate.
        var candidates = new List<IndexLedgerVictim>(snapshot.Length * 2);
        foreach (var entry in snapshot)
        {
            var charges = entry.Unit.TierCharges;
            Collect(entry, IndexLedgerTier.Listing, charges.Listing);
            Collect(entry, IndexLedgerTier.Definitions, charges.Definitions);
            Collect(entry, IndexLedgerTier.Children, charges.Children);
            Collect(entry, IndexLedgerTier.Names, charges.Names);
        }
        // Strict LRU order across all (unit, tier) pairs, tie-breaking deterministically by registration sequence then tier.
        candidates.Sort((a, b) =>
        {
            var cmp = a.Stamp.CompareTo(b.Stamp);
            if (cmp != 0) return cmp;
            cmp = a.Entry.Sequence.CompareTo(b.Entry.Sequence);
            return cmp != 0 ? cmp : ((byte)a.Tier).CompareTo((byte)b.Tier);
        });
        if (targetBytes == long.MaxValue && maxVictims >= candidates.Count) return candidates;
        var chosen = new List<IndexLedgerVictim>(Math.Min(candidates.Count, maxVictims));
        long accumulated = 0;
        for (var i = 0; i < candidates.Count && chosen.Count < maxVictims; i++)
        {
            chosen.Add(candidates[i]);
            accumulated += candidates[i].StructuralBytes;
            if (accumulated >= targetBytes) break;
        }
        return chosen;

        void Collect(IndexLedgerEntry entry, IndexLedgerTier tier, long structuralBytes)
        {
            if ((allowedTiers & tier) == 0) return;
            if (structuralBytes <= 0 && tier != IndexLedgerTier.Definitions) return;
            // Definitions can hold shared/pooled texts even if every definition came from Names slots, only include if unit has definitions.
            if (tier == IndexLedgerTier.Definitions && structuralBytes <= 0 && entry.Unit.Modules <= 0) return;
            if (canEvict is not null && !canEvict(entry, tier)) return;
            candidates.Add(new(entry, tier, entry.Recency.StampOf(tier), structuralBytes));
        }
    }

    private IndexRecencyStamp AcquireStamp(string unitId)
    {
        while (true)
        {
            var stamp = sharedStamps.GetOrAdd(unitId, static id => new IndexRecencyStamp(id));
            // Increment ActiveRefs only if stamp has not been retired (ActiveRefs >= 0).
            while (true)
            {
                var current = Volatile.Read(ref stamp.ActiveRefs);
                if (current < 0)
                {
                    // Help remove the retired stamp so AcquireStamp makes wait-free progress even if the retiring thread is preempted.
                    sharedStamps.TryRemove(new KeyValuePair<string, IndexRecencyStamp>(unitId, stamp));
                    break;
                }
                if (Interlocked.CompareExchange(ref stamp.ActiveRefs, current + 1, current) == current) return stamp;
            }
        }
    }

    private void ReleaseStamp(IndexRecencyStamp stamp)
    {
        while (true)
        {
            var current = Volatile.Read(ref stamp.ActiveRefs);
            if (current <= 0) return;
            if (current == 1)
            {
                // Mark retired (-1) atomically so no concurrent AcquireStamp can reuse this instance while we remove it.
                if (Interlocked.CompareExchange(ref stamp.ActiveRefs, -1, 1) == 1)
                {
                    sharedStamps.TryRemove(new KeyValuePair<string, IndexRecencyStamp>(stamp.UnitId, stamp));
                    return;
                }
            }
            else if (Interlocked.CompareExchange(ref stamp.ActiveRefs, current - 1, current) == current)
            {
                return;
            }
        }
    }
}

/// <summary>
/// Tracks total held Names-tier memory (<c>NamesStructuralBytes + StringPool.NamesTextBytes</c>) against
/// <see cref="IndexShares.NamesCap"/> and records overages inside <see cref="ConnectionIndex.Put"/> without ever enforcing
/// or evicting inside <c>Put</c> (which runs under <c>State.Gate</c> in four BigQuery paths). T-3a-2's background evictor
/// consumes the recorded overage after all gates are released.
/// <para>Lock discipline: <see cref="stateGate"/> is a pure leaf lock protecting only the atomic compute-and-store of overage
/// state (never calling external callbacks or taking any other lock).</para>
/// </summary>
internal sealed class IndexNamesCapTracker(StringPool pool, ObjectIndexLimits limits, Func<long> getForcedBytes, Func<long>? getStubsBytes = null)
{
    private readonly object stateGate = new();
    private long namesStructuralBytes;
    private long startupReservedBytes;
    private long recordedOverageBytes;
    private long overageEvents;
    private int enforcementPending;

    /// <summary>Sum of <see cref="TierStructuralCharges.Names"/> across all currently held units in every connection.</summary>
    public long NamesStructuralBytes => Interlocked.Read(ref namesStructuralBytes);

    /// <summary>Exact Names-tier text bytes currently held in <see cref="StringPool"/> (<c>NamesRefs &gt; 0</c>).</summary>
    public long NamesTextBytes => pool.NamesTextBytes;

    /// <summary>Total Names-tier memory counted against the names cap: <c>NamesStructuralBytes + NamesTextBytes</c>.</summary>
    public long NamesTotalBytes => NamesStructuralBytes + NamesTextBytes;

    /// <summary>Bytes currently reserved in the names cap by in-flight startup connects.</summary>
    public long StartupReservedBytes => Interlocked.Read(ref startupReservedBytes);

    /// <summary>Current names cap from <see cref="IndexShares.NamesCap"/>.</summary>
    public long CurrentCap => limits.Shares.NamesCap(getStubsBytes?.Invoke() ?? 0, getForcedBytes());

    /// <summary>Remaining room in the names cap after currently held Names and in-flight startup reservations.</summary>
    public long RemainingRoom => Math.Max(0, CurrentCap - NamesTotalBytes - Interlocked.Read(ref startupReservedBytes));

    /// <summary>Atomically reserves <paramref name="bytes"/> in the names cap for a startup fast-path connect, preventing
    /// concurrent connects from claiming the same room.</summary>
    public bool TryReserveStartup(long bytes)
    {
        if (bytes <= 0) return true;
        lock (stateGate)
        {
            var remaining = CurrentCap - NamesTotalBytes - Interlocked.Read(ref startupReservedBytes);
            if (bytes > remaining) return false;
            Interlocked.Add(ref startupReservedBytes, bytes);
            return true;
        }
    }

    /// <summary>Releases bytes reserved by <see cref="TryReserveStartup"/>.</summary>
    public void ReleaseStartup(long bytes)
    {
        if (bytes > 0) Interlocked.Add(ref startupReservedBytes, -bytes);
    }

    /// <summary>Overage (<c>max(0, NamesTotalBytes - CurrentCap)</c>) recorded at the last <see cref="RecordPut"/> or
    /// <see cref="Recalculate"/>.</summary>
    public long RecordedOverageBytes => Interlocked.Read(ref recordedOverageBytes);

    /// <summary>How many <c>Put</c> calls recorded a positive names-cap overage (for checks and diagnostics).</summary>
    public long OverageEvents => Interlocked.Read(ref overageEvents);

    /// <summary>Whether the names cap is currently recorded as exceeded and awaiting background enforcement (T-3a-2).</summary>
    public bool EnforcementPending => Volatile.Read(ref enforcementPending) != 0;

    /// <summary>Optional lightweight signal raised (never running eviction inline!) when <see cref="RecordPut"/> records a
    /// positive overage, so T-3a-2's background evictor can wake after gates are released.</summary>
    public Action<long>? OverageSignaled { get; set; }

    internal void AddNamesStructural(long bytes)
    {
        if (bytes > 0) Interlocked.Add(ref namesStructuralBytes, bytes);
    }

    internal void RemoveNamesStructural(long bytes)
    {
        if (bytes > 0) Interlocked.Add(ref namesStructuralBytes, -bytes);
    }

    /// <summary>Records any names-cap overage after a <see cref="ConnectionIndex.Put"/>. Never evicts or takes any index gate.</summary>
    public long RecordPut()
    {
        long overage;
        lock (stateGate)
        {
            overage = Math.Max(0, NamesTotalBytes - CurrentCap);
            Interlocked.Exchange(ref recordedOverageBytes, overage);
            if (overage > 0)
            {
                Interlocked.Increment(ref overageEvents);
                Volatile.Write(ref enforcementPending, 1);
            }
            else
            {
                Volatile.Write(ref enforcementPending, 0);
            }
        }
        if (overage > 0) OverageSignaled?.Invoke(overage);
        return overage;
    }

    /// <summary>Recomputes the recorded overage after drops, disconnects, or limit changes without incrementing <see cref="OverageEvents"/>.</summary>
    public long Recalculate()
    {
        lock (stateGate)
        {
            var overage = Math.Max(0, NamesTotalBytes - CurrentCap);
            Interlocked.Exchange(ref recordedOverageBytes, overage);
            Volatile.Write(ref enforcementPending, overage > 0 ? 1 : 0);
            return overage;
        }
    }
}
