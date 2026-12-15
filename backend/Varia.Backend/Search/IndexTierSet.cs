namespace Varia.Backend.Search;

/// <summary>Why part of a unit is left out (docs/search-index.md, Tiers): one bit per cause, so one never overwrites
/// another. Kept in the unit's stub beside its left-out marks, so the index line can say why.</summary>
[Flags]
internal enum IndexLeftOutCause : byte
{
    None = 0,
    /// <summary>Left out for memory (a cut read, or <c>Hold</c> putting details back).</summary>
    Memory = 1,
    /// <summary>The disk refused its save, or the sweep pushed it out.</summary>
    DiskSpace = 2,
    /// <summary>A block failed authentication, or the file it was in was found damaged.</summary>
    Damage = 4,
    /// <summary>Larger than <b>Saved index disk limit</b> by itself.</summary>
    DiskLimit = 8,
    /// <summary>Its names above startup's bound (half the memory limit's maximum).</summary>
    NamesBound = 16
}

/// <summary>Whether a held unit has a saved copy to load its evicted parts back from (docs/search-index.md, Tiers: No key
/// store, or saving off; Refused for disk space).</summary>
internal enum IndexDiskCopy : byte
{
    /// <summary>No saved copy: no store, saving off, a store held elsewhere or given up, or a write still queued. Never dropped.</summary>
    None = 0,
    /// <summary>The store holds this copy's generation: every part is evictable and loads back by generation.</summary>
    Saved = 1,
    /// <summary>The disk copy is gone (refused for space, pushed out, a damaged block or file): what it holds stays hot but is all
    /// evictable, and an evicted part is marked left out with its cause.</summary>
    Gone = 2
}

/// <summary>
/// A unit's compact stub, kept in memory hot or cold (docs/search-index.md, Tiers: Every unit keeps a stub): what completion,
/// hover, diagnostics, the checks and the cold scans read before any tier loads. About <see cref="Bytes"/> bytes, charged with the
/// stubs. Its fields are fixed when the unit is held, but for <see cref="LeftOutCause"/>, which an eviction raises.
/// </summary>
internal sealed class IndexStub
{
    /// <summary>What one stub is charged (its fields, the object header and the ledger's slot).</summary>
    public const long Bytes = 300;

    private int leftOutCause;

    public IndexStub(DatabaseIndex unit)
    {
        var table = unit.Table;
        var facts = unit.Facts;
        var summary = unit.SavedSummary;
        Key = unit.Key;
        Database = unit.Database;
        Dataset = unit.Dataset;
        Provider = unit.Dataset is not null || facts is not null || summary is { Provider: IndexProvider.BigQuery } ? IndexProvider.BigQuery : IndexProvider.SqlServer;
        Sync = unit.Sync;
        ReadAt = unit.ReadAt;
        StaleSeen = unit.StaleSeen;
        ListingSequence = unit.Number;
        CaseSensitive = unit.CaseSensitive;
        DottedI = unit.DottedI;
        if (summary is not null)
        {
            KindMask = summary.KindMask;
            NamesEntries = summary.NamesEntries;
            ChildEntries = summary.ChildEntries;
            ForeignKeys = summary.ForeignKeys;
            Objects = facts?.Objects ?? Math.Max(0, summary.NamesEntries - (Provider == IndexProvider.BigQuery ? 1 : 0));
            HasDefinitions = (summary.Flags & IndexUnitSummary.Flag.HasDefinitions) != 0 && !unit.DefinitionsLeftOut;
            HasDetailChildren = (summary.Flags & IndexUnitSummary.Flag.HasChildren) != 0 || summary.Blocks[(int)IndexSection.Children] > 0;
        }
        else
        {
            KindMask = IndexTiers.KindMask(table, Provider);
            NamesEntries = table.NamesCount;
            ChildEntries = table.Count - table.NamesCount;
            ForeignKeys = table.Details?.ForeignKeyCount ?? 0;
            Objects = facts?.Objects ?? Math.Max(0, table.NamesCount - (Provider == IndexProvider.BigQuery ? 1 : 0));
            HasDefinitions = unit.Modules > 0 && !unit.DefinitionsLeftOut;
            HasDetailChildren = ChildEntries > 0 || table.Details is not null || facts is { Metadata.Count: > 0 };
        }
        DefinitionsLeftOut = unit.DefinitionsLeftOut;
        ChildrenLeftOut = unit.ChildrenLeftOut;
        NeededBytes = unit.NeededBytes;
        lastBytes = unit.LastBytes;
        if (Provider == IndexProvider.BigQuery)
        {
            var bqSync = BigQuerySync.From(unit.Sync.Span);
            ListingDigest = bqSync?.Listing;
            if (facts is not null)
            {
                (AllWhole, RoomGatedWhole, var memory) = Wholeness(table, facts, unit.ChildrenLeftOut, unit.FailedPart);
                if (memory) leftOutCause = (int)IndexLeftOutCause.Memory;
            }
            else if (summary is not null)
            {
                if ((summary.Flags & IndexUnitSummary.Flag.WholenessKnown) != 0)
                {
                    AllWhole = (summary.Flags & IndexUnitSummary.Flag.AllWhole) != 0;
                    RoomGatedWhole = (summary.Flags & IndexUnitSummary.Flag.RoomGatedWhole) != 0;
                }
                else
                {
                    AllWhole = bqSync is { Whole: true } && !unit.FailedPart && unit.LeftOut == 0 && !unit.ChildrenLeftOut;
                    RoomGatedWhole = !unit.FailedPart && bqSync is { Pending: 0, Failed: 0 } && (unit.ChildrenLeftOut || unit.LeftOut > 0 || bqSync.Value.LeftOut > 0);
                }
                if (unit.ChildrenLeftOut || unit.LeftOut > 0 || bqSync is { LeftOut: > 0 }) leftOutCause = (int)IndexLeftOutCause.Memory;
            }
        }
        else if (SqlSync.From(unit.Sync.Span) is { } sync)
            ListingDigest = Convert.ToHexString(sync.Digest);
        if (unit.LeftOut > 0 || unit.ChildrenLeftOut) leftOutCause |= (int)IndexLeftOutCause.Memory;
    }

    public string Key { get; }
    public string Database { get; }
    public string? Dataset { get; }
    public IndexProvider Provider { get; }
    public ReadOnlyMemory<byte> Sync { get; }
    public DateTime ReadAt { get; }
    public long StaleSeen { get; }
    /// <summary>The listing sequence the copy carries (a SQL Server read's number, a BigQuery listing's).</summary>
    public long ListingSequence { get; }
    /// <summary>The listing's digest: the fingerprint a SQL Server check compares, a BigQuery listing's digest.</summary>
    public string? ListingDigest { get; }
    public bool? CaseSensitive { get; }
    public bool DottedI { get; }
    /// <summary>The provider's kinds the unit holds (<see cref="IndexTiers.KindBit"/>), so a scan skips a unit without a read.</summary>
    public ulong KindMask { get; }
    public int NamesEntries { get; }
    public int ChildEntries { get; }
    public int ForeignKeys { get; }
    /// <summary>The unit's objects (a BigQuery dataset's, not its own entry): what the has-object paths read of a stub-only dataset.</summary>
    public int Objects { get; }
    public bool HasDefinitions { get; }
    public bool HasDetailChildren { get; }
    public bool DefinitionsLeftOut { get; }
    public bool ChildrenLeftOut { get; }
    /// <summary>BigQuery: every object detailed, whole, and neither stale nor unconfirmed.</summary>
    public bool AllWhole { get; }
    /// <summary>BigQuery: whole but for objects left out for memory or put back, which wait for room (the recorded need).</summary>
    public bool RoomGatedWhole { get; }
    /// <summary>The room a cut read needed (also in its sealed header).</summary>
    public long NeededBytes { get; }
    private long lastBytes;
    /// <summary>The bytes its unit last stored or attempted, so admission can predict a whole read's disk room; 0 when unknown.</summary>
    public long LastBytes
    {
        get => Interlocked.Read(ref lastBytes);
        set => Interlocked.Exchange(ref lastBytes, Math.Max(0, value));
    }

    /// <summary>Why a part is left out: each cause a bit, raised by an eviction and never lowered by another cause.</summary>
    public IndexLeftOutCause LeftOutCause => (IndexLeftOutCause)Volatile.Read(ref leftOutCause);

    public void Raise(IndexLeftOutCause cause)
    {
        if (cause == IndexLeftOutCause.None) return;
        int current;
        while (((current = Volatile.Read(ref leftOutCause)) & (int)cause) != (int)cause)
            if (Interlocked.CompareExchange(ref leftOutCause, current | (int)cause, current) == current) return;
    }

    /// <summary>Lookup arrays a request should reserve for this unit before any tier loads (<see cref="TableLookup.BytesFor(int, int, int)"/>).</summary>
    public long LookupBytes => TableLookup.BytesFor(NamesEntries, ChildEntries, ForeignKeys);

    /// <summary>Whether a search filtered to <paramref name="kinds"/> could match anything the unit holds.</summary>
    public bool Holds(IReadOnlySet<string>? kinds) => (KindMask & IndexTiers.KindMask(kinds, Provider)) != 0 || kinds is null;

    internal static (bool All, bool RoomGated, bool Memory) Wholeness(ObjectTable table, BigQueryFacts? facts, bool childrenLeftOut = false, bool failedPart = false)
    {
        if (failedPart || facts is null) return (false, false, false);
        if (childrenLeftOut) return (false, true, true);
        bool all = true, gated = true, memory = false;
        var slots = facts.Slots;
        for (var at = 0; at < slots.Length; at++)
        {
            ref readonly var slot = ref slots[at];
            if (!slot.Has(BigQueryFactFlags.Present)) continue;
            // Models have no pass-2 details; they never make a dataset not whole.
            if (at < table.NamesCount && table.Kind(at) == "bqModel") continue;
            var whole = slot.Has(BigQueryFactFlags.Detailed) && slot.Has(BigQueryFactFlags.Whole) && !slot.Has(BigQueryFactFlags.Stale) && !slot.Has(BigQueryFactFlags.Unconfirmed);
            if (whole) continue;
            all = false;
            // An object left out for memory (text left out, not failed-get unconfirmed) or put back waits for room; anything else is not whole.
            var waits = slot.Has(BigQueryFactFlags.PutBack) || (slot.Has(BigQueryFactFlags.TextLeftOut) && !slot.Has(BigQueryFactFlags.Unconfirmed));
            if (waits) memory = true;
            else gated = false;
        }
        return (all, gated, memory);
    }
}

/// <summary>
/// One hot tier of one unit as an immutable sibling (docs/search-index.md, Tiers are immutable and leased): the pool references
/// it owns and its structural charge. Readers lease it; eviction only detaches it, under its unit's gate, and its texts go back to
/// <see cref="StringPool"/> (so to the admission queue's head) and its charge to the budget when the last lease ends, never while a
/// reader still holds one.
/// </summary>
internal sealed class IndexTierHold
{
    private readonly object gate;
    private int leases;
    private bool detached;
    private bool released;
    private bool leasedTracked;
    private StringPool? pool;
    private IndexBudget? budget;

    internal IndexTierHold(object gate, IndexLedgerTier tier, object[] pooled, int namesSlots)
    {
        this.gate = gate;
        Tier = tier;
        Pooled = pooled;
        NamesSlots = namesSlots;
    }

    public IndexLedgerTier Tier { get; }
    /// <summary>The pool references the tier owns, one a slot.</summary>
    public object[] Pooled { get; }
    /// <summary>How many leading slots are Names-tier references (decrementing <c>NamesRefs</c> on release).</summary>
    public int NamesSlots { get; }
    /// <summary>The structural charge it gives back once released (set when it is detached).</summary>
    public long Charge { get; private set; }

    public int Leases { get { lock (gate) return leases; } }
    public bool Detached { get { lock (gate) return detached; } }
    public bool Released { get { lock (gate) return released; } }

    /// <summary>Under its unit's gate: one more reader, or false once detached.</summary>
    internal bool EnterLocked()
    {
        if (detached) return false;
        leases++;
        return true;
    }

    /// <summary>Under its unit's gate: detached from its unit, owning <paramref name="charge"/> from now on. True when no lease holds
    /// it, so the caller releases it now (<see cref="ReleaseNow"/>, outside the gate); otherwise the last lease's end releases it.</summary>
    internal bool DetachLocked(long charge, StringPool? owner, IndexBudget account)
    {
        if (detached) return false;
        detached = true;
        Charge = Math.Max(0, charge);
        (pool, budget) = (owner, account);
        if (leases > 0)
        {
            if (Charge > 0)
            {
                account.AddLeasedEvicted(Charge);
                leasedTracked = true;
            }
            return false;
        }
        released = true;
        return true;
    }

    /// <summary>A reader is done. Never under the store's gate: the last lease's release reaches <see cref="StringPool"/>'s.</summary>
    internal void Exit()
    {
        bool release, untrack;
        lock (gate)
        {
            if (leases > 0) leases--;
            release = detached && leases == 0 && !released;
            untrack = release && leasedTracked;
            if (release)
            {
                released = true;
                leasedTracked = false;
            }
        }
        if (untrack && Charge > 0 && budget is not null) budget.AddLeasedEvicted(-Charge);
        if (release) ReleaseNow();
    }

    /// <summary>Gives back its texts (into the admission queue's head through the pool) and its charge; what that freed.</summary>
    internal long ReleaseNow()
    {
        long freed = 0;
        if (pool is not null && Pooled.Length > 0) freed += pool.Release(Pooled.AsSpan(), NamesSlots);
        if (Charge > 0 && budget is not null) budget.Release(Charge);
        return freed + Charge;
    }
}

/// <summary>A reader's lease on the tiers of one unit it reads (a search, a lookup, a store write): the table and facts as they were
/// when it was taken, with every hot tier it names kept attached for accounting until it is disposed. Disposing it never runs under
/// the store's gate (collect leases there, release them after).</summary>
internal sealed class IndexTierLease : IDisposable
{
    private IndexTierHold[]? holds;

    internal IndexTierLease(DatabaseIndex unit, ObjectTable table, BigQueryFacts? facts, IndexLedgerTier hot, IndexTierHold[] holds)
    {
        Unit = unit;
        Table = table;
        Facts = facts;
        Hot = hot;
        this.holds = holds;
    }

    public DatabaseIndex Unit { get; }
    /// <summary>The unit's table as leased: a tier evicted meanwhile is still here until the lease ends.</summary>
    public ObjectTable Table { get; }
    public BigQueryFacts? Facts { get; }
    /// <summary>The asked tiers that were hot (and so leased).</summary>
    public IndexLedgerTier Hot { get; }

    public void Dispose()
    {
        var held = Interlocked.Exchange(ref holds, null);
        if (held is null) return;
        foreach (var hold in held) hold.Exit();
    }
}
