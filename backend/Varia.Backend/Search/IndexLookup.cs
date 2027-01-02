namespace Varia.Backend.Search;

/// <summary>How far the index can answer for one database.</summary>
internal enum LookupState
{
    /// <summary>Its last read was whole.</summary>
    Ready,
    /// <summary>Read, with something left out (<see cref="LookupGaps"/>).</summary>
    Partial,
    /// <summary>A build is running and has not read it yet; what an earlier build read, if anything, still answers.</summary>
    Building,
    /// <summary>The last read of it failed (<see cref="LookupDatabase.Skip"/>); an earlier read, if any, still answers.</summary>
    Skipped,
    /// <summary>The index knows no such database.</summary>
    Absent
}

/// <summary>What a read left out of a database.</summary>
[Flags]
internal enum LookupGaps : byte
{
    None = 0,
    /// <summary>No columns, indexes, keys, statistics or parameters: with them it did not fit (CHILDREN_LEFT_OUT).</summary>
    ChildrenLeftOut = 1,
    /// <summary>Read by a build without definitions.</summary>
    DefinitionsLeftOut = 2,
    /// <summary>Some definitions cut at the per-module limit, or left out once the budget was spent.</summary>
    DefinitionsCut = 4,
    /// <summary>The connection holds no resource database set (its read failed), so sys and INFORMATION_SCHEMA objects are unknown.</summary>
    SystemObjectsLeftOut = 8
}

/// <summary>What the index knows of one database: its state and gaps, the skip of its last read, when the read it answers from
/// finished, and whether its names tell case apart (null: not known, compared without case).</summary>
internal sealed record LookupDatabase(string Database, LookupState State, LookupGaps Gaps, ObjectIndexSkip? Skip, DateTime? ReadAt, bool? CaseSensitive)
{
    /// <summary>The read the database answers from, or null.</summary>
    internal DatabaseIndex? Held { get; init; }
    /// <summary>Whether the database's catalog collation pairs dotted and dotless I (Turkish/Azeri); read from the stub when Names are cold.</summary>
    internal bool DottedI { get; init; }
    /// <summary>Whether the Names tier of this database is currently cold on disk (stub-only).</summary>
    internal bool NamesCold { get; init; }
    /// <summary>Whether the Children tier of this database is currently cold on disk (evicted, not permanently left out at build time).</summary>
    internal bool ChildrenCold { get; init; }
}

/// <summary>One indexed object: the table that holds it, its entry, the database it shows in, and (for a database's own objects,
/// not the shared resource database's) the read it came from, whose lookup arrays find its children.</summary>
internal readonly record struct LookupObject(string Database, ObjectTable Table, int At, DatabaseIndex? Source)
{
    public string Kind => Table.Kind(At);
    public string? Subtype => Table.Subtype(At);
    public string? Schema => Table.Schema(At);
    public string Name => Table.Name(At);
    /// <summary>A column's, parameter's or scalar function's type, or null.</summary>
    public TypedDetail? Type => Table.Typed(At);
}

/// <summary>A column or parameter of an object, by ordinal (column_id, parameter_id).</summary>
internal sealed record LookupColumn(LookupObject Entry, string Name, short Ordinal, TypedDetail? Type);

/// <summary>A column of an index or key, by name (null where the index holds no column with its column_id).</summary>
internal sealed record LookupKeyColumn(string? Name, short ColumnId, bool Descending, bool Included);

/// <summary>An index (Kind index) or primary or unique key (Kind key) of a table, view or table type, with its columns: key
/// columns in key order, then included ones.</summary>
internal sealed record LookupIndex(LookupObject Entry, string Kind, string? Subtype, IReadOnlyList<LookupKeyColumn> Columns)
{
    public SqlKeyFlags Status => Entry.Table.Details?.KeyFlags(Entry.At) ?? SqlKeyFlags.Unknown;
}

/// <summary>A foreign key: its table, the table it references (null where the index does not hold it) and its column pairs.</summary>
internal sealed record LookupForeignKey(LookupObject Entry, LookupObject Table, LookupObject? Referenced, IReadOnlyList<(string? Column, string? ReferencedColumn)> Pairs)
{
    public SqlKeyFlags Status => Entry.Table.Details?.KeyFlags(Entry.At) ?? SqlKeyFlags.Unknown;
}

/// <summary>An answer with the state of the database it came from, so a caller tells "none" from "not known yet".</summary>
internal sealed record LookupAnswer<T>(LookupDatabase Database, T Value);

/// <summary>A SQL Server object's in-memory summary for the editor's lazy details drawer: columns, parameters, keys, indexes, and foreign keys.</summary>
internal sealed record LookupObjectSummary(LookupDatabase Database, LookupObject Object, IReadOnlyList<LookupColumn> Columns, IReadOnlyList<LookupColumn> Parameters,
    IReadOnlyList<LookupIndex> Indexes, IReadOnlyList<LookupForeignKey> ForeignKeys, IReadOnlyList<LookupForeignKey> ReferencedBy, bool Ambiguous, bool SingleMatch);

/// <summary>
/// One table's lookup arrays, 4 bytes per entry and per foreign key: its entries without a parent sorted by name (case ignored),
/// its children sorted by parent, and its foreign keys sorted by the table they reference. Each range is found by binary search
/// against the table itself, so the arrays hold only entry indexes. Built once per read, on its first lookup.
/// </summary>
internal sealed class TableLookup
{
    private readonly ObjectTable table;
    private readonly int[] byName;
    private readonly int[]? children, foreignKeys;

    private TableLookup(ObjectTable table, int[] byName, int[]? children, int[]? foreignKeys) =>
        (this.table, this.byName, this.children, this.foreignKeys) = (table, byName, children, foreignKeys);

    /// <summary>The table the arrays index.</summary>
    public ObjectTable Table => table;
    /// <summary>Whether it holds the Children tier's part (children by parent, foreign keys by referenced table): a lookup built while
    /// Children was cold, or kept over its eviction, holds only the Names tier's name index (docs/search-index.md, Lookups are
    /// split by tier), and answers children by scanning.</summary>
    public bool HasChildren => children is not null;

    /// <summary>What <see cref="Build"/> holds for a unit with the given tier entry counts and foreign-key count, so callers can
    /// size an up-front lookup reservation from a stub before any tier loads.</summary>
    public static long BytesFor(int namesCount, int childrenCount, int foreignKeyCount) =>
        4L * ((long)Math.Max(0, namesCount) + Math.Max(0, childrenCount) + Math.Max(0, foreignKeyCount));

    /// <summary>What <see cref="Build"/> holds for <paramref name="table"/>, before it is built (so the budget can refuse it).</summary>
    public static long BytesFor(ObjectTable table) =>
        BytesFor(table.NamesCount, table.Count - table.NamesCount, table.Details?.ForeignKeyCount ?? 0);

    /// <summary>The Names tier's part of <see cref="BytesFor(ObjectTable)"/>: the name index.</summary>
    public static long NamesBytesFor(ObjectTable table) => BytesFor(table.NamesCount, 0, 0);

    public static TableLookup Build(ObjectTable table) => BuildNames(table).WithChildren(table);

    /// <summary>The Names tier's name index alone (entries without a parent, which are all Names entries).</summary>
    public static TableLookup BuildNames(ObjectTable table)
    {
        var top = new List<int>();
        for (var at = 0; at < table.NamesCount; at++)
            if (table.Parent(at) < 0) top.Add(at);
        var names = top.ToArray();
        Array.Sort(names, (a, b) => StringComparer.OrdinalIgnoreCase.Compare(table.Name(a), table.Name(b)) is var order and not 0 ? order : a.CompareTo(b));
        return new(table, names, null, null);
    }

    /// <summary>This name index with the Children tier's part built over <paramref name="over"/> (the same unit's table, whose Names
    /// entries are at the same numbers).</summary>
    public TableLookup WithChildren(ObjectTable over)
    {
        // byName covers every entry without a parent. Keys and triggers can be children in Names itself.
        var kids = ByParent(over, over.Count - byName.Length);
        var keys = over.Details?.ForeignKeys().OrderBy(key => key.Referenced).ThenBy(key => key.At).Select(key => key.At).ToArray() ?? [];
        return new(over, byName, kids, keys);
    }

    private static int[] ByParent(ObjectTable table, int count)
    {
        if (count == 0) return [];
        // Spend at most one long of scratch per child, even for a large catalog with very few children.
        if (table.NamesCount > 2L * count)
        {
            var sorted = new long[count];
            var next = 0;
            for (var at = 0; at < table.Count; at++)
                if (table.Parent(at) is var parent and >= 0) sorted[next++] = ((long)parent << 32) | (uint)at;
            Array.Sort(sorted);
            return Array.ConvertAll(sorted, key => (int)(key & 0xFFFFFFFF));
        }

        // Parents are always in Names. Turn counts into starting positions, then fill each range in entry order.
        var offsets = new int[table.NamesCount];
        for (var at = 0; at < table.Count; at++)
            if (table.Parent(at) is var parent and >= 0) offsets[parent]++;
        var start = 0;
        for (var i = 0; i < offsets.Length; i++)
        {
            var size = offsets[i];
            offsets[i] = start;
            start += size;
        }
        var children = new int[count];
        for (var at = 0; at < table.Count; at++)
            if (table.Parent(at) is var parent and >= 0) children[offsets[parent]++] = at;
        return children;
    }

    /// <summary>The name index alone over <paramref name="over"/>: Children was evicted (its part goes with it).</summary>
    public TableLookup WithoutChildren(ObjectTable over) => new(over, byName, null, null);

    /// <summary>The same arrays over <paramref name="over"/>, the same unit's table with a tier swapped that the arrays do not index.</summary>
    public TableLookup Over(ObjectTable over) => new(over, byName, children, foreignKeys);

    /// <summary>The entries without a parent whose name equals <paramref name="name"/> with case ignored, in entry order.</summary>
    public IEnumerable<int> Named(string name)
    {
        for (var item = LowerBound(byName, at => StringComparer.OrdinalIgnoreCase.Compare(table.Name(at), name)); item < byName.Length && string.Equals(table.Name(byName[item]), name, StringComparison.OrdinalIgnoreCase); item++)
            yield return byName[item];
    }

    /// <summary>The children of <paramref name="parent"/>, in entry order.</summary>
    public IEnumerable<int> Children(int parent)
    {
        if (children is null)
        {
            foreach (var at in ScanChildren(table, parent)) yield return at;
            yield break;
        }
        for (var item = LowerBound(children, at => table.Parent(at).CompareTo(parent)); item < children.Length && table.Parent(children[item]) == parent; item++)
            yield return children[item];
    }

    /// <summary>The foreign keys that reference <paramref name="referenced"/>, in entry order.</summary>
    public IEnumerable<int> Referencing(int referenced)
    {
        if (foreignKeys is null)
        {
            foreach (var at in ScanReferencing(table, referenced)) yield return at;
            yield break;
        }
        for (var item = LowerBound(foreignKeys, at => table.Referenced(at).CompareTo(referenced)); item < foreignKeys.Length && table.Referenced(foreignKeys[item]) == referenced; item++)
            yield return foreignKeys[item];
    }

    /// <summary>The first item whose entry compares at or after the key (<paramref name="compare"/> answers entry minus key).</summary>
    private static int LowerBound(int[] items, Func<int, int> compare)
    {
        int low = 0, high = items.Length;
        while (low < high)
        {
            var middle = low + (high - low) / 2;
            if (compare(items[middle]) < 0) low = middle + 1;
            else high = middle;
        }
        return low;
    }

    /// <summary>The same ranges, by scanning a table with no lookup arrays (the shared resource database's, or a read whose arrays
    /// the budget refused).</summary>
    public static IEnumerable<int> ScanNamed(ObjectTable table, string name)
    {
        for (var at = 0; at < table.Count; at++)
            if (table.Parent(at) < 0 && string.Equals(table.Name(at), name, StringComparison.OrdinalIgnoreCase)) yield return at;
    }

    /// <summary>Every object that is not a child, for a comparison the name ranges cannot narrow.</summary>
    public static IEnumerable<int> ScanTop(ObjectTable table)
    {
        for (var at = 0; at < table.Count; at++)
            if (table.Parent(at) < 0) yield return at;
    }

    public static IEnumerable<int> ScanChildren(ObjectTable table, int parent)
    {
        for (var at = 0; at < table.Count; at++)
            if (table.Parent(at) == parent) yield return at;
    }

    public static IEnumerable<int> ScanReferencing(ObjectTable table, int referenced) =>
        table.Details?.ForeignKeys().Where(key => key.Referenced == referenced).Select(key => key.At) ?? [];
}

/// <summary>Case-insensitive equality as Turkish and Azeri collations have it: i and İ are one letter, ı and I another.</summary>
internal static class TurkishCase
{
    public static readonly IEqualityComparer<string> Comparer = new TurkishComparer();

    private static char Fold(char letter) => letter switch { 'i' => 'İ', 'ı' => 'I', _ => char.ToUpperInvariant(letter) };

    public static bool Same(string left, string right)
    {
        if (left.Length != right.Length) return false;
        for (var at = 0; at < left.Length; at++)
            if (Fold(left[at]) != Fold(right[at])) return false;
        return true;
    }

    private sealed class TurkishComparer : IEqualityComparer<string>
    {
        public bool Equals(string? x, string? y) => ReferenceEquals(x, y) || (x is not null && y is not null && Same(x, y));
        public int GetHashCode(string obj)
        {
            var hash = new HashCode();
            for (var at = 0; at < obj.Length; at++) hash.Add(Fold(obj[at]));
            return hash.ToHashCode();
        }
    }
}

/// <summary>
/// What the editor's lookup needs to know of a connection's builds, kept across them (the state's gate guards it): when the
/// running or last build started, the databases its listing named, and each database whose last read failed, with that skip
/// and when. A database's next whole read (or one without its children, which is partial, not failed) clears its skip; a build
/// that is stopped, or whose listing fails, leaves the skips of the databases it did not reach as they were; a listing drops
/// the skips of databases it no longer names.
/// </summary>
internal sealed class LookupLedger
{
    private long? started;
    private HashSet<string> listed = new(StringComparer.Ordinal);
    private readonly Dictionary<string, (ObjectIndexSkip Skip, long At)> skips = new(StringComparer.Ordinal);

    /// <summary>What a lookup reads, copied. Times are <see cref="IndexClock"/> stamps.</summary>
    internal sealed record View(long? Started, IReadOnlySet<string> Listed, IReadOnlyDictionary<string, (ObjectIndexSkip Skip, long At)> Skips);

    public void Start() => started = IndexClock.Next();

    public void List(IEnumerable<string> names)
    {
        listed = names.ToHashSet(StringComparer.Ordinal);
        foreach (var name in skips.Keys.Where(name => !listed.Contains(name)).ToList()) skips.Remove(name);
    }

    public void Done(string database, ObjectIndexSkip? skip)
    {
        if (skip is null or { Code: ObjectSearchService.ChildrenLeftOut }) skips.Remove(database);
        else skips[database] = (skip, IndexClock.Next());
    }

    public View Snapshot() => new(started, listed.ToHashSet(StringComparer.Ordinal), new Dictionary<string, (ObjectIndexSkip, long)>(skips, StringComparer.Ordinal));
}

/// <summary>
/// Holds one request's leases on the units an <see cref="IndexLookup"/> or <see cref="BigQueryLookup"/> reads, disposing them when
/// the scope ends (docs/search-index.md, Tiers are immutable and leased). Supports nested scopes (only the outermost disposes)
/// and upgrading a unit's lease when a later call needs more tiers (e.g. Names then Names | Children).
/// </summary>
internal sealed class LookupLeaseTracker
{
    private int depth;
    private Dictionary<DatabaseIndex, (IndexTierLease Lease, IndexLedgerTier Requested)>? active;
    private List<IndexTierLease>? prior;

    public bool Active => depth > 0;

    // A synonym's target database may only become known after the initial load and lease pass.
    public Dictionary<string, IndexLedgerTier>? DiscoveredCold { get; private set; }

    public void NeedColumns(LookupDatabase db)
    {
        if (Active && db.Held is { Tiered: true, ChildrenLeftOut: false } read && (db.NamesCold || db.ChildrenCold))
            (DiscoveredCold ??= new(StringComparer.Ordinal))[read.Key] = db.NamesCold
                ? IndexLedgerTier.Names | IndexLedgerTier.Children : IndexLedgerTier.Children;
    }

    public Scope Enter()
    {
        depth++;
        return new(this);
    }

    /// <summary>Gets a lease on <paramref name="unit"/> covering <paramref name="tiers"/>. Inside an active scope the scope owns the
    /// lease (<paramref name="owned"/> is null); outside one, the caller must dispose <paramref name="owned"/>.</summary>
    public IndexTierLease Lease(DatabaseIndex unit, IndexLedgerTier tiers, out IndexTierLease? owned)
    {
        if (depth == 0)
        {
            var lease = unit.Lease(tiers);
            owned = lease;
            return lease;
        }
        owned = null;
        return LeaseScoped(unit, tiers);
    }

    public IndexTierLease LeaseScoped(DatabaseIndex unit, IndexLedgerTier tiers)
    {
        active ??= new(ReferenceEqualityComparer.Instance);
        if (active.TryGetValue(unit, out var held))
        {
            if ((held.Requested & tiers) == tiers) return held.Lease;
            // Upgrade: keep the earlier lease until the scope ends too, so any table it handed out stays leased.
            var combined = held.Requested | tiers;
            var upgraded = unit.Lease(combined);
            (prior ??= []).Add(held.Lease);
            active[unit] = (upgraded, combined);
            return upgraded;
        }
        var fresh = unit.Lease(tiers);
        active[unit] = (fresh, tiers);
        return fresh;
    }

    public bool TryGetScoped(DatabaseIndex unit, out IndexTierLease lease)
    {
        if (active is not null && active.TryGetValue(unit, out var held))
        {
            lease = held.Lease;
            return true;
        }
        lease = null!;
        return false;
    }

    /// <summary>Transfers ownership of an existing <paramref name="lease"/> into the active scope (e.g. a matched
    /// dataset from a scan that leaves unmatched datasets unpinned). Returns true if adopted (caller must not dispose it).</summary>
    public bool Adopt(DatabaseIndex unit, IndexLedgerTier tiers, IndexTierLease lease)
    {
        if (depth == 0) return false;
        active ??= new(ReferenceEqualityComparer.Instance);
        if (active.TryGetValue(unit, out var held))
        {
            if (ReferenceEquals(held.Lease, lease)) return true;
            (prior ??= []).Add(lease);
            return true;
        }
        active[unit] = (lease, tiers);
        return true;
    }

    private void Leave()
    {
        if (depth == 0 || --depth > 0) return;
        var map = active;
        var extras = prior;
        active = null;
        prior = null;
        DiscoveredCold = null;
        if (map is not null)
            foreach (var entry in map.Values) entry.Lease.Dispose();
        if (extras is not null)
            foreach (var lease in extras) lease.Dispose();
    }

    internal struct Scope(LookupLeaseTracker owner) : IDisposable
    {
        private LookupLeaseTracker? owner = owner;
        public void Dispose()
        {
            var current = owner;
            owner = null;
            current?.Leave();
        }
    }
}

/// <summary>
/// The editor's in-process view of a connection's index (no IPC): objects by database, schema and name, their columns,
/// parameters, indexes, keys and foreign keys in and out. <see cref="Database"/> and <see cref="Objects"/> answer with the
/// database's state; the other calls take an object one of them found. A snapshot of the build's state when it was made; each read
/// leases the tiers it touches (or keeps leases across one <see cref="LeaseScope"/> until the answer is built) and never indexes a
/// table other than the leased one. Make one per request and let it go.
/// Names compare as the database's catalog collation does for case (<see cref="DatabaseIndex.CaseSensitive"/>; without case where
/// that is unknown), ordinally otherwise: only case (and the Turkish i) is followed, not accent, kana or width insensitivity or
/// characters a collation ignores.
/// </summary>
internal sealed class IndexLookup
{
    private readonly IndexBudget budget;
    private readonly Dictionary<string, DatabaseIndex> held;
    private readonly ResourceSet? resource;
    private readonly bool building;
    private readonly long? buildStarted;
    private readonly IReadOnlySet<string> listed;
    private readonly IReadOnlyDictionary<string, (ObjectIndexSkip Skip, long At)> skipped;
    private readonly Action? arraysBuilt;
    private readonly IndexLedger? ledger;
    private readonly IndexReservation? reservation;
    private readonly IndexStoreSink? sink;
    private readonly LookupLeaseTracker leases = new();
    private HashSet<string>? markedUsed;
    private bool resourceMarkedUsed;

    internal IndexLookup(ConnectionIndex index, IndexBudget budget, bool building, LookupLedger.View builds, Action? arraysBuilt = null,
        IndexLedger? ledger = null, IndexReservation? reservation = null)
    {
        this.budget = budget;
        this.arraysBuilt = arraysBuilt;
        this.ledger = ledger;
        this.reservation = reservation;
        sink = index.Sink;
        held = index.Databases.ToDictionary(value => value.Database, StringComparer.Ordinal);
        resource = index.Resource;
        this.building = building;
        (buildStarted, listed, skipped) = (builds.Started, builds.Listed, builds.Skips);
    }

    private IndexLookup(IndexLookup source, IndexReservation? reservation)
    {
        budget = source.budget;
        held = source.held;
        resource = source.resource;
        building = source.building;
        buildStarted = source.buildStarted;
        listed = source.listed;
        skipped = source.skipped;
        arraysBuilt = source.arraysBuilt;
        ledger = source.ledger;
        this.reservation = reservation;
        sink = source.sink;
    }

    /// <summary>Returns a view of this snapshot backed by an up-front <paramref name="reservation"/> for lookup arrays.</summary>
    internal IndexLookup WithReservation(IndexReservation? reservation) =>
        reservation is null ? this : new IndexLookup(this, reservation);

    /// <summary>Holds leases on every unit read within this scope and disposes them when the scope ends.</summary>
    internal LookupLeaseTracker.Scope LeaseScope() => leases.Enter();

    internal IReadOnlyDictionary<string, IndexLedgerTier>? DiscoveredCold => leases.DiscoveredCold;
    internal void NeedColumns(LookupDatabase db) => leases.NeedColumns(db);

    /// <summary>Leases <paramref name="tiers"/> of <paramref name="database"/> inside the active <see cref="LeaseScope"/>
    /// (an in-memory step that never waits), touching recency for the tiers that are hot. Returns the lease, or null when the
    /// database is not held.</summary>
    internal IndexTierLease? LeaseDatabase(string database, IndexLedgerTier tiers)
    {
        if (!held.TryGetValue(Resolve(database), out var read)) return null;
        var lease = leases.Active ? leases.LeaseScoped(read, tiers) : null;
        if (lease is not null)
        {
            var hot = lease.Hot & tiers;
            if (hot != IndexLedgerTier.None) Touch(read, hot);
            MarkUsed(read);
        }
        return lease;
    }

    /// <summary>Returns the leased Names-tier <see cref="ObjectTable"/> of <paramref name="db"/> if Names is hot, or null when
    /// not held or stub-only. Never touches <see cref="DatabaseIndex.Table"/> unleased.</summary>
    internal ObjectTable? LeasedNamesTable(LookupDatabase db)
    {
        if (db.Held is not { } read) return null;
        if (leases.Active)
        {
            var lease = leases.LeaseScoped(read, IndexLedgerTier.Names);
            if ((lease.Hot & IndexLedgerTier.Names) == 0 || lease.Table.Count == 0) return null;
            Touch(read, IndexLedgerTier.Names);
            MarkUsed(read);
            return lease.Table;
        }
        var (table, stubOnly) = read.SnapshotTable();
        if (stubOnly || table.Count == 0) return null;
        Touch(read, IndexLedgerTier.Names);
        MarkUsed(read);
        return table;
    }

    /// <summary>Returns the held <see cref="DatabaseIndex"/> for <paramref name="name"/> (resolving case-insensitively)
    /// without leasing tiers or marking the database used.</summary>
    internal DatabaseIndex? TryGetHeld(string name) =>
        held.TryGetValue(Resolve(name), out var read) ? read : null;

    /// <summary>Records recency and store-usage for a database that contributed a cross-database jump hit.</summary>
    internal void MarkJumpHitUsed(DatabaseIndex read)
    {
        Touch(read, IndexLedgerTier.Names);
        MarkUsed(read);
    }

    /// <summary>Takes a short-lived lease on <paramref name="read"/>'s Names tier for cross-database fuzzy jump (caller disposes
    /// immediately so unmatched databases are never pinned for the whole completion). Returns null if Names is cold.</summary>
    internal IndexTierLease? TryLeaseHotNames(DatabaseIndex read)
    {
        var lease = read.Lease(IndexLedgerTier.Names);
        if ((lease.Hot & IndexLedgerTier.Names) == 0 || lease.Table.Count == 0)
        {
            lease.Dispose();
            return null;
        }
        return lease;
    }

    private void Touch(DatabaseIndex? read, IndexLedgerTier tiers)
    {
        if (read is not null && tiers != IndexLedgerTier.None) read.Recency.Touch(tiers, ledger?.NextTick() ?? IndexClock.Next());
    }

    private void MarkUsed(DatabaseIndex read)
    {
        if (sink is not null && (markedUsed ??= new(StringComparer.Ordinal)).Add(read.Key)) sink.Used(read);
    }

    private void MarkResourceUsed()
    {
        if (sink is not null && resource is not null && !resourceMarkedUsed)
        {
            resourceMarkedUsed = true;
            sink.UsedResource(resource.Key);
        }
    }

    /// <summary>Whether the connection's index is building, ready (at least one database held), or none.</summary>
    public string IndexState => building ? "building" : held.Count > 0 ? "ready" : "none";

    /// <summary>The databases the index knows of (held, listed, or skipped), sorted by name.</summary>
    public IReadOnlyList<string> Databases() =>
        [.. held.Keys.Concat(listed).Concat(skipped.Keys).Distinct(StringComparer.Ordinal).Order(StringComparer.OrdinalIgnoreCase).ThenBy(name => name, StringComparer.Ordinal)];

    /// <summary>The schemas holding top-level objects in <paramref name="database"/>, sorted by name.</summary>
    public IReadOnlyList<string> Schemas(string database)
    {
        var known = Database(database);
        var comparer = known.CaseSensitive == true ? StringComparer.Ordinal
            : known.DottedI ? TurkishCase.Comparer : StringComparer.OrdinalIgnoreCase;
        var set = new HashSet<string>(comparer);
        void Collect(ObjectTable table)
        {
            for (var at = 0; at < table.NamesCount; at++)
                if (table.Parent(at) < 0 && table.Schema(at) is { Length: > 0 } schema) set.Add(schema);
        }
        if (known.Held is { } read)
        {
            var lease = leases.Lease(read, IndexLedgerTier.Names, out var owned);
            using var _ = owned;
            if ((lease.Hot & IndexLedgerTier.Names) != 0 && lease.Table.Count > 0)
            {
                Touch(read, IndexLedgerTier.Names);
                Collect(lease.Table);
            }
        }
        if (resource is not null && known.State != LookupState.Absent) { MarkResourceUsed(); Collect(resource.Table); }
        return [.. set.Order(StringComparer.OrdinalIgnoreCase).ThenBy(name => name, StringComparer.Ordinal)];
    }

    /// <summary>Top-level objects in <paramref name="schema"/> of <paramref name="database"/>, in name order.</summary>
    public IEnumerable<LookupObject> ObjectsInSchema(string database, string schema)
    {
        var found = new List<LookupObject>();
        VisitSchemaObjects(database, schema, found.Add, CancellationToken.None);
        return found.OrderBy(entry => entry.Name, StringComparer.OrdinalIgnoreCase).ThenBy(entry => entry.Name, StringComparer.Ordinal);
    }

    /// <summary>Visits the same objects in storage order for callers that rank their own bounded subset.</summary>
    internal void VisitSchemaObjects(string database, string schema, Action<LookupObject> visit, CancellationToken token, bool includeTriggers = false)
    {
        var known = Database(database);
        var dotted = known.CaseSensitive != true && known.DottedI;
        Func<string, string, bool> same = known.CaseSensitive == true ? string.Equals
            : dotted ? TurkishCase.Same : (left, right) => string.Equals(left, right, StringComparison.OrdinalIgnoreCase);
        void Collect(ObjectTable table, DatabaseIndex? source)
        {
            for (var at = 0; at < table.NamesCount; at++)
            {
                if ((at & 1023) == 0) token.ThrowIfCancellationRequested();
                // DML triggers are kept under their parent, but DDL addresses them by schema and name.
                var ownerSchema = table.Parent(at) < 0 ? table.Schema(at)
                    : includeTriggers && table.Kind(at) == "trigger" ? table.ParentSchema(at) : null;
                if (ownerSchema is not null && same(ownerSchema, schema))
                    visit(new(known.Database, table, at, source));
            }
        }
        if (known.Held is { } read)
        {
            var lease = leases.Lease(read, IndexLedgerTier.Names, out var owned);
            using var _ = owned;
            if ((lease.Hot & IndexLedgerTier.Names) != 0 && lease.Table.Count > 0)
            {
                Touch(read, IndexLedgerTier.Names);
                Collect(lease.Table, read);
            }
        }
        if (resource is not null && known.State != LookupState.Absent) { MarkResourceUsed(); Collect(resource.Table, null); }
    }

    /// <summary>Thin object-summary lookup for completion-item resolution: finds the best matching object in RAM and collects its columns,
    /// parameters, keys/indexes, and incoming/outgoing foreign keys without touching SQL Server or STS.</summary>
    public LookupObjectSummary? ObjectSummary(string database, string? schema, string name, IReadOnlySet<string>? kinds = null)
    {
        using var _ = LeaseScope();
        if (held.TryGetValue(Resolve(database), out var read)) leases.LeaseScoped(read, IndexLedgerTier.Names | IndexLedgerTier.Children);
        var answer = Objects(database, schema, name, kinds);
        if (answer.Value.Count == 0) return null;
        var chosen = PickSummaryObject(answer.Value, schema);
        var schemaComparer = answer.Database.CaseSensitive == true
            ? StringComparer.Ordinal
            : StringComparer.OrdinalIgnoreCase;
        var ambiguous = false;
        if (schema is null)
        {
            var dotted = answer.Database.CaseSensitive != true && answer.Database.DottedI;
            string? firstSchema = null;
            foreach (var item in answer.Value)
            {
                if (item.Kind is not ("table" or "view" or "synonym")) continue;
                var s = item.Schema ?? "";
                if (firstSchema is null)
                {
                    firstSchema = s;
                    continue;
                }
                var sameSchema = dotted
                    ? TurkishCase.Same(firstSchema, s)
                    : schemaComparer.Equals(firstSchema, s);
                if (!sameSchema)
                {
                    ambiguous = true;
                    break;
                }
            }
        }
        return new(answer.Database, chosen, Columns(chosen), Parameters(chosen), Indexes(chosen), ForeignKeys(chosen), ReferencedBy(chosen), ambiguous, answer.Value.Count == 1);
    }

    private static LookupObject PickSummaryObject(IReadOnlyList<LookupObject> matches, string? requestedSchema)
    {
        if (matches.Count == 1) return matches[0];
        static int KindRank(string kind) => kind switch
        {
            "table" => 0, "view" => 1, "procedure" => 2, "function" => 3, "tableType" => 4, "synonym" => 5, "sequence" => 6, _ => 7
        };
        return matches
            .OrderBy(item => requestedSchema is null && string.Equals(item.Schema, "dbo", StringComparison.OrdinalIgnoreCase) ? 0 : 1)
            .ThenBy(item => KindRank(item.Kind))
            .ThenBy(item => item.Schema ?? "", StringComparer.OrdinalIgnoreCase)
            .First();
    }

    /// <summary>The database's name as the index knows it: as given, else the one name that differs from it only in case.</summary>
    private string Resolve(string name)
    {
        if (held.ContainsKey(name) || listed.Contains(name) || skipped.ContainsKey(name)) return name;
        var close = held.Keys.Concat(listed).Concat(skipped.Keys).Where(known => string.Equals(known, name, StringComparison.OrdinalIgnoreCase)).Distinct(StringComparer.Ordinal).ToList();
        return close.Count == 1 ? close[0] : name;
    }

    /// <summary>Exact, lease-scoped probe for passive hints. Do not enumerate close names,
    /// promote recency or record a foreground use in the saved index.</summary>
    internal (LookupDatabase Database, IndexTierLease Lease)? LeaseHintDatabase(string name)
    {
        if (!leases.Active || !held.TryGetValue(name, out var read)) return null;
        var lease = leases.LeaseScoped(read, IndexLedgerTier.Names | IndexLedgerTier.Children);
        return (DatabaseState(name, markUsed: false), lease);
    }

    public LookupDatabase Database(string name) => DatabaseState(Resolve(name), markUsed: true);

    private LookupDatabase DatabaseState(string database, bool markUsed)
    {
        held.TryGetValue(database, out var read);
        var failed = skipped.TryGetValue(database, out var last) ? last : ((ObjectIndexSkip Skip, long At)?)null;
        // A read held since the skip was recorded supersedes it (the build records its outcome just after holding it).
        if (failed is { } skip && read is not null && skip.At < read.Stamp) failed = null;
        ObjectTable? table = null;
        var stubOnly = false;
        if (read is not null)
        {
            if (leases.Active)
            {
                var lease = leases.LeaseScoped(read, IndexLedgerTier.Names);
                table = lease.Table;
                stubOnly = (lease.Hot & IndexLedgerTier.Names) == 0;
            }
            else
            {
                (table, stubOnly) = read.SnapshotTable();
            }
        }
        var gaps = read is null ? LookupGaps.None
            : (read.ChildrenLeftOut || stubOnly || table!.ChildrenCold ? LookupGaps.ChildrenLeftOut : 0)
                | (read.DefinitionsLeftOut || ((stubOnly || table!.DefinitionsCold) && read.Stub.HasDefinitions) ? LookupGaps.DefinitionsLeftOut : 0)
                | (read.Cut > 0 ? LookupGaps.DefinitionsCut : 0)
                | (resource is null ? LookupGaps.SystemObjectsLeftOut : 0);
        // A running build has reached a database once it has an outcome in it: a read, or a skip, since it started.
        var reached = buildStarted is not { } started || read?.Stamp >= started || failed?.At >= started;
        var known = read is not null || failed is not null || listed.Contains(database);
        var state = building && known && !reached ? LookupState.Building
            : failed is not null || read?.FailedPart == true ? LookupState.Skipped
            : read is null ? LookupState.Absent
            : gaps != LookupGaps.None || stubOnly ? LookupState.Partial : LookupState.Ready;
        if (markUsed && read is not null) MarkUsed(read);
        var caseSensitive = read is null ? null : stubOnly ? read.Stub.CaseSensitive : read.CaseSensitive;
        var dottedI = read is not null && (stubOnly ? read.Stub.DottedI : read.DottedI);
        var namesCold = read is not null && stubOnly;
        var childrenCold = read is not null && !read.ChildrenLeftOut && (stubOnly || table!.ChildrenCold);
        return new(database, state, gaps, failed?.Skip, read?.ReadAt, caseSensitive) { Held = read, DottedI = dottedI, NamesCold = namesCold, ChildrenCold = childrenCold };
    }

    /// <summary>The objects named <paramref name="name"/> in <paramref name="schema"/> (any schema when null) of a database, its own
    /// and the resource database's (sys, INFORMATION_SCHEMA), optionally only of <paramref name="kinds"/>. Children (columns, keys)
    /// are found through their object. Several answers mean the name is ambiguous (no schema given) or the kinds overlap.</summary>
    public LookupAnswer<IReadOnlyList<LookupObject>> Objects(string database, string? schema, string name, IReadOnlySet<string>? kinds = null)
    {
        var known = Database(database);
        var found = new List<LookupObject>();
        // Turkish and Azeri collations pair i with İ and ı with I, which OrdinalIgnoreCase (and so the name arrays) does not.
        var dotted = known.CaseSensitive != true && known.DottedI;
        Func<string, string, bool> same = known.CaseSensitive == true ? string.Equals
            : dotted ? TurkishCase.Same : (left, right) => string.Equals(left, right, StringComparison.OrdinalIgnoreCase);
        void Collect(ObjectTable table, IEnumerable<int> named, DatabaseIndex? source)
        {
            foreach (var at in named)
                if (same(table.Name(at), name) && (schema is null || same(table.Schema(at) ?? "", schema)) && (kinds is null || kinds.Contains(table.Kind(at))))
                    found.Add(new(known.Database, table, at, source));
        }
        IEnumerable<int> Scan(ObjectTable table) => dotted ? TableLookup.ScanTop(table) : TableLookup.ScanNamed(table, name);
        if (known.Held is { } read)
        {
            var lease = leases.Lease(read, IndexLedgerTier.Names, out var owned);
            using var _ = owned;
            var table = lease.Table;
            if ((lease.Hot & IndexLedgerTier.Names) != 0 && table.Count > 0)
            {
                Touch(read, IndexLedgerTier.Names);
                Collect(table, !dotted && read.Lookup(budget, arraysBuilt, reservation: reservation, over: table) is { } lookup ? lookup.Named(name) : Scan(table), read);
            }
        }
        if (resource is not null && known.State != LookupState.Absent) { MarkResourceUsed(); Collect(resource.Table, Scan(resource.Table), null); }
        return new(known, found);
    }

    private (ObjectTable Table, TableLookup? Lookup, IndexTierLease? Owned) OpenChildren(LookupObject owner, bool skipWhenChildrenCold, out bool valid)
    {
        if (owner.Source is { } source)
        {
            var lease = leases.Lease(source, IndexLedgerTier.Names | IndexLedgerTier.Children, out var owned);
            try
            {
                var table = lease.Table;
                if ((lease.Hot & IndexLedgerTier.Names) == 0 || (uint)owner.At >= (uint)table.Count)
                {
                    owned?.Dispose();
                    valid = false;
                    return (table, null, null);
                }
                Touch(source, IndexLedgerTier.Names | (!table.ChildrenCold ? IndexLedgerTier.Children : IndexLedgerTier.None));
                if (skipWhenChildrenCold && table.ChildrenCold)
                {
                    owned?.Dispose();
                    valid = false;
                    return (table, null, null);
                }
                var lookup = source.Lookup(budget, arraysBuilt, reservation: reservation, over: table);
                valid = true;
                return (table, lookup, owned);
            }
            catch
            {
                owned?.Dispose();
                throw;
            }
        }
        valid = (uint)owner.At < (uint)owner.Table.Count && !(skipWhenChildrenCold && owner.Table.ChildrenCold);
        return (owner.Table, null, null);
    }

    private static IEnumerable<int> ChildrenOf(ObjectTable table, TableLookup? lookup, int parent) =>
        lookup is not null ? lookup.Children(parent) : TableLookup.ScanChildren(table, parent);

    private List<LookupColumn> Typed(LookupObject owner, string kind)
    {
        var (table, lookup, owned) = OpenChildren(owner, skipWhenChildrenCold: true, out var valid);
        using var _ = owned;
        if (!valid) return [];
        return TypedFrom(owner with { Table = table }, table, lookup, kind);
    }

    private static List<LookupColumn> TypedFrom(LookupObject owner, ObjectTable table, TableLookup? lookup, string kind) =>
        [.. ChildrenOf(table, lookup, owner.At).Where(at => table.Kind(at) == kind)
            .Select(at => new LookupColumn(owner with { Table = table, At = at }, table.Name(at), table.Typed(at)?.Ordinal ?? 0, table.Typed(at)))
            .OrderBy(column => column.Ordinal).ThenBy(column => column.Entry.At)];

    /// <summary>A table's, view's, table type's or table-valued function's columns, by column_id.</summary>
    public IReadOnlyList<LookupColumn> Columns(LookupObject owner) => Typed(owner, "column");

    /// <summary>A procedure's or function's parameters, by parameter_id (a scalar function's return is the function's own type).</summary>
    public IReadOnlyList<LookupColumn> Parameters(LookupObject owner) => Typed(owner, "parameter");

    public string? SynonymTarget(LookupObject owner)
    {
        var (table, _, owned) = OpenChildren(owner, skipWhenChildrenCold: true, out var valid);
        using var lease = owned;
        return valid ? table.SynonymTarget(owner.At) : null;
    }

    // Shared by completion, hover, EXEC and explicit Expand *. Only a unique, accessible,
    // one-hop local base can supply metadata. Never choose a schema for an ambiguous synonym.
    internal LookupObject? ResolveSynonym(LookupObject synonym, out LookupDatabase? database, bool procedure = false)
    {
        database = null;
        if (Database(synonym.Database).State is not (LookupState.Ready or LookupState.Partial)
            || SynonymTarget(synonym) is not { } path || Language.TsqlScopeReader.SynonymName(path) is not { } target) return null;
        var answer = Objects(target.Database ?? synonym.Database, target.Schema, target.Name);
        if (answer.Database.State is not (LookupState.Ready or LookupState.Partial)
            || !answer.Database.NamesCold && answer.Value.Count != 1) return null;
        database = answer.Database;
        NeedColumns(database);
        if (database.NamesCold || database.ChildrenCold || database.Gaps.HasFlag(LookupGaps.ChildrenLeftOut)) return null;
        var found = answer.Value[0];
        if (procedure) return found.Kind == "procedure" ? found : null;
        return found.Kind is "table" or "view" || found is { Kind: "function", Subtype: "inline" or "tableValued" or "clrTableValued" }
            ? found : null;
    }

    /// <summary>Each column's name by column_id.</summary>
    private static Dictionary<short, string> ColumnNames(LookupObject owner, ObjectTable table, TableLookup? lookup)
    {
        var names = new Dictionary<short, string>();
        if (table.ChildrenCold || (uint)owner.At >= (uint)table.Count) return names;
        foreach (var column in TypedFrom(owner, table, lookup, "column")) names.TryAdd(column.Ordinal, column.Name);
        return names;
    }

    /// <summary>A table's, view's or table type's indexes and primary and unique keys, in entry order.</summary>
    public IReadOnlyList<LookupIndex> Indexes(LookupObject owner)
    {
        var (table, lookup, owned) = OpenChildren(owner, skipWhenChildrenCold: false, out var valid);
        using var _ = owned;
        if (!valid) return [];
        var bound = owner with { Table = table };
        var names = ColumnNames(bound, table, lookup);
        return [.. ChildrenOf(table, lookup, owner.At).Where(at => table.Kind(at) == "index" || table.Kind(at) == "key" && table.Subtype(at) is "primary" or "unique")
            .Select(at => new LookupIndex(bound with { At = at }, table.Kind(at), table.Subtype(at),
                [.. table.KeyColumns(at).Select(column => new LookupKeyColumn(names.GetValueOrDefault(column.Column), column.Column,
                    (column.Flags & KeyColumnFlags.Descending) != 0, (column.Flags & KeyColumnFlags.Included) != 0))]))];
    }

    /// <summary>The foreign keys of a table, to the tables they reference.</summary>
    public IReadOnlyList<LookupForeignKey> ForeignKeys(LookupObject owner)
    {
        var (table, lookup, owned) = OpenChildren(owner, skipWhenChildrenCold: false, out var valid);
        using var _ = owned;
        if (!valid) return [];
        var bound = owner with { Table = table };
        return [.. ChildrenOf(table, lookup, owner.At).Where(at => table.Kind(at) == "key" && table.Subtype(at) == "foreign")
            .Select(at => ForeignKey(bound, table, lookup, at))];
    }

    /// <summary>The foreign keys of other tables (and the table's own, if it references itself) that reference a table.</summary>
    public IReadOnlyList<LookupForeignKey> ReferencedBy(LookupObject owner)
    {
        var (table, lookup, owned) = OpenChildren(owner, skipWhenChildrenCold: true, out var valid);
        using var _ = owned;
        if (!valid) return [];
        var keys = lookup is not null ? lookup.Referencing(owner.At) : TableLookup.ScanReferencing(table, owner.At);
        var result = new List<LookupForeignKey>();
        foreach (var at in keys)
        {
            var parent = table.Parent(at);
            if ((uint)parent < (uint)table.Count) result.Add(ForeignKey(owner with { Table = table, At = parent }, table, lookup, at));
        }
        return result;
    }

    private static LookupForeignKey ForeignKey(LookupObject owner, ObjectTable table, TableLookup? lookup, int at)
    {
        var target = table.Referenced(at);
        LookupObject? referenced = target >= 0 && target < table.Count ? owner with { At = target } : null;
        var names = ColumnNames(owner, table, lookup);
        var otherNames = referenced is { } other ? other.At == owner.At ? names : ColumnNames(other, table, lookup) : new Dictionary<short, string>();
        return new(owner with { At = at }, owner, referenced,
            [.. table.KeyColumns(at).Select(column => (names.GetValueOrDefault(column.Column), otherNames.GetValueOrDefault(column.Referenced)))]);
    }
}
