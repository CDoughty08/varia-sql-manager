using System.Buffers;
using System.Diagnostics;
using System.Numerics;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Runtime.Intrinsics;
using System.Text;
using System.Text.RegularExpressions;
using System.Text.Unicode;

namespace Varia.Backend.Search;

/// <summary>One indexed object as a record, the form a read composes and checks compare; the index itself holds objects packed in an
/// <see cref="ObjectTable"/>. Its Object Explorer identity (kind, subtype, schema, name and, for a child such as a column or a
/// DML trigger, its parent and the folder that lists the parent), the folder that lists it, its definition when it has one the
/// login may read (a module's, a constraint's or computed column's expression, a plan guide's statement), cut at the index's
/// per-module limit, and whether it is a system object (Microsoft-shipped, a database diagrams support object, a fixed role or a
/// built-in principal or schema), which ranks after user ones. A server object or a database has no database of its own. Via is
/// the table a temporal or ledger history table is shown below (as its history row), for the history table and its children.</summary>
internal sealed record IndexedObject(string Kind, string Folder, string? Schema, string Name, string? ParentKind = null, string? ParentSchema = null, string? ParentName = null,
    DateTime? Modified = null, string? Definition = null, bool DefinitionCut = false, bool System = false, string? Subtype = null, string? ParentFolder = null, IndexedObject? Via = null)
{
    /// <summary>What the results show and a name search with a dot matches: schema.name, or the parent's for a child (including a package parameter's package name).</summary>
    public string Label => ParentName is not null
        ? (ParentSchema is not null ? ParentSchema + "." : "") + ParentName + "." + (Schema is not null ? Schema + "." : "") + Name
        : Schema is not null ? Schema + "." + Name : Name;

    /// <summary><see cref="Label"/>'s length, without building it: a search reads it for every name it scans.</summary>
    public int LabelLength => ParentName is not null
        ? (ParentSchema is not null ? ParentSchema.Length + 1 : 0) + ParentName.Length + 1 + (Schema is not null ? Schema.Length + 1 : 0) + Name.Length
        : Schema is not null ? Schema.Length + 1 + Name.Length : Name.Length;
}

/// <summary>One database's objects as one read of its catalog left them; replaced whole by the next read. Its tiers (Names,
/// Children, Definitions, Listing) are immutable siblings (<see cref="IndexTierHold"/>) that readers lease and eviction swaps out in
/// place, under this read's gate, never through a put (docs/search-index.md, Tiers are immutable and leased).</summary>
internal sealed class DatabaseIndex
{
    private readonly object gate = new();
    private TableLookup? lookup;
    private long lookupBytes;
    private long namesLookupBytes;
    private bool dropped;
    private IndexRecencyStamp recency;
    private BaseCharges? baseTierCharges;
    private ObjectTable table;
    private BigQueryFacts? facts;
    private IndexStub? stub;
    private int diskCopy;
    private long generation = -1;
    private bool stubOnlyHeader;
    private bool countsNeedChildren;
    /// <summary>The hot tiers' holds, null once the tier is evicted (or for a read whose texts are not laid out by tier, but Names).</summary>
    private IndexTierHold? namesHold, childrenHold, definitionsHold, listingHold;

    private sealed record BaseCharges(long Names, long Children, long Definitions);

    public DatabaseIndex(string database, ObjectTable table, long bytes, int modules, int cut, long credited = 0, DatabaseIndex? creditFrom = null,
        bool pooled = false, DateTime? readAt = null, object[]? pooledOverride = null, int pooledNamesCount = -1)
    {
        Database = database;
        this.table = table;
        Bytes = bytes;
        Modules = modules;
        Cut = cut;
        Credited = credited;
        CreditFrom = creditFrom;
        ReadAt = readAt ?? DateTime.UtcNow;
        recency = new IndexRecencyStamp(database);
        object[] all;
        if (!pooled)
        {
            all = [];
            PooledNamesCount = 0;
        }
        else if (pooledOverride is not null)
        {
            all = pooledOverride;
            PooledNamesCount = pooledNamesCount >= 0 ? pooledNamesCount : 0;
        }
        else if (table.TextsTiered)
        {
            // Each tier owns its own slots (Names', then Children's, then Definitions'), so an evicted tier's array goes with it.
            var texts = table.Texts;
            var nameEnd = table.NameTextCount;
            var childEnd = table.ChildTextEnd;
            var names = new List<object>(nameEnd);
            var children = new List<object>(Math.Max(0, childEnd - nameEnd));
            var definitions = new List<object>(Math.Max(0, texts.Count - childEnd));
            for (var i = 0; i < texts.Count; i++)
            {
                if (texts[i] is not { } text) continue;
                (i < nameEnd ? names : i < childEnd ? children : definitions).Add(text);
            }
            PooledNamesCount = names.Count;
            PooledChildEnd = names.Count + children.Count;
            PooledCount = PooledChildEnd + definitions.Count;
            Tiered = true;
            namesHold = new(gate, IndexLedgerTier.Names, [.. names], names.Count);
            childrenHold = table.ChildrenCold ? null : new(gate, IndexLedgerTier.Children, [.. children], 0);
            definitionsHold = table.DefinitionsCold ? null : new(gate, IndexLedgerTier.Definitions, [.. definitions], 0);
            return;
        }
        else
        {
            all = [.. table.Texts.OfType<object>()];
            PooledNamesCount = pooledNamesCount >= 0 ? pooledNamesCount : 0;
        }
        // Not laid out by tier: one hold owns every slot, and the read is evicted only whole (to its stub).
        PooledChildEnd = PooledCount = all.Length;
        namesHold = new(gate, IndexLedgerTier.Names, all, PooledNamesCount);
    }

    /// <summary>An index of <paramref name="objects"/> as they are, holding no pool references (checks and benchmarks).</summary>
    public DatabaseIndex(string database, IndexedObject[] objects, long bytes, int modules, int cut) : this(database, ObjectTable.Of(objects), bytes, modules, cut) { }

    /// <summary>A stub-only unit created directly from its sealed store header without decrypting, unpacking, or pooling any
    /// section (T-4 startup over-cap path).</summary>
    private DatabaseIndex(SavedUnit unit, long stubBytes)
    {
        Database = unit.Database;
        Dataset = unit.Dataset;
        table = ObjectTable.Empty;
        Bytes = stubBytes;
        ReadAt = unit.Header.ReadAt;
        recency = new IndexRecencyStamp(unit.Database);
        Tiered = true;
        holdsDetached = 1;
        stubOnlyHeader = true;
        SavedSummary = unit.Summary;
        SaveWhenHeld = false;
        Loaded = true;
        Sync = unit.Sync;
        ChildrenLeftOut = !unit.Summary.Children;
        DefinitionsLeftOut = !unit.Summary.Definitions;
        Detailed = (unit.Summary.Flags & IndexUnitSummary.Flag.Detailed) != 0;
        FailedPart = (unit.Summary.Flags & IndexUnitSummary.Flag.FailedPart) != 0;
        CaseSensitive = unit.Summary.CaseSensitive;
        DottedI = (unit.Summary.Flags & IndexUnitSummary.Flag.DottedI) != 0;
        LeftOut = (unit.Summary.Flags & IndexUnitSummary.Flag.LeftOut) != 0 ? 1 : 0;
        Modules = (unit.Summary.Flags & IndexUnitSummary.Flag.HasDefinitions) != 0 ? 1 : 0;
        NeededBytes = unit.Summary.NeededBytes;
        LastBytes = unit.FileBytes;
    }

    /// <summary>Creates a cold stub-only <see cref="DatabaseIndex"/> from a saved unit's sealed header (zero blocks read).</summary>
    internal static DatabaseIndex FromStub(SavedUnit unit, long stubBytes) => new(unit, stubBytes);

    /// <summary>The saved unit's sealed header summary when loaded with cold tiers (Names-only or stub-only), so
    /// <see cref="IndexStub"/> preserves exact kind mask, child/FK counts, and wholeness across <see cref="RefreshStub"/>.</summary>
    internal IndexUnitSummary? SavedSummary { get; init; }
    /// <summary>True when <see cref="IndexUnitCodec.Decode"/> dropped one or more definitions during decode for memory pressure,
    /// so <see cref="Attach"/> and generation adoption never commit a definition-stripped copy (even on a stub with <c>Flag.LeftOut</c>).</summary>
    internal bool DecodeDroppedDefinitions { get; init; }

    /// <summary>The database; for BigQuery, the project.</summary>
    public string Database { get; }
    /// <summary>BigQuery: the dataset whose objects this holds (its schema, in the table); null for a project's own entry and for SQL Server.</summary>
    public string? Dataset { get; init; }
    /// <summary>What the connection's index holds it under: the database, or for a BigQuery dataset its project and name.</summary>
    public string Key => Dataset is null ? Database : Database + "\u0001" + Dataset;
    /// <summary>BigQuery's facts beside the entries (creation times, rows, size, layout, shard groups, column descriptions), or null.
    /// Swapped with the table when a tier is evicted or attached (the descriptions are the Children tier's).</summary>
    public BigQueryFacts? Facts { get => Volatile.Read(ref facts); init => facts = value; }
    /// <summary>The table as it is now: every hot tier's entries and texts. Swapped in place, under the read's gate, when a tier is
    /// evicted or attached; a reader that must see one table throughout takes a <see cref="Lease"/>, which keeps it.</summary>
    public ObjectTable Table => Volatile.Read(ref table);
    /// <summary>The memory its records hold (<see cref="IndexMemory"/>), charged against the index's budget until the database is
    /// replaced or dropped. Its names and definitions are the pool's (<see cref="Pooled"/>). Lowered only before it is held, by
    /// <see cref="GiveBack"/>, or when <see cref="DiscardExtra"/> drops its listing.</summary>
    public long Bytes { get; private set; }
    /// <summary>The texts it holds a <see cref="StringPool"/> reference to, given back with it: a read's table's texts, one reference
    /// a slot, so a text the table holds in two ranges (<see cref="ObjectTable.Builder.Duplicated"/>) is here twice. The first
    /// <see cref="PooledNamesCount"/> slots are the Names tier's references (decrementing <c>NamesRefs</c> on release). Each tier owns
    /// its own slots (<see cref="IndexTierHold.Pooled"/>); this is a copy of the hot tiers' slots in order, for checks.</summary>
    public object[] Pooled
    {
        get
        {
            lock (gate) return [.. namesHold?.Pooled ?? [], .. childrenHold?.Pooled ?? [], .. definitionsHold?.Pooled ?? []];
        }
    }
    /// <summary>The Names tier's slots (the first <see cref="PooledNamesCount"/> of <see cref="Pooled"/>), or empty once evicted.</summary>
    internal object[] NamesPooled { get { lock (gate) return namesHold?.Pooled ?? []; } }

    /// <summary>Collects the distinct pooled text references held by the requested hot tiers (used by <c>FreeRetryRoomBytes</c>
    /// to account for unevictable/leased pooled texts without double-counting shared strings).</summary>
    internal void AddPooledTexts(IndexLedgerTier tiers, HashSet<object> seen)
    {
        lock (gate)
        {
            if (dropped) return;
            if ((tiers & IndexLedgerTier.Names) != 0 && namesHold is not null)
                foreach (var text in namesHold.Pooled) seen.Add(text);
            if ((tiers & IndexLedgerTier.Children) != 0 && childrenHold is not null)
                foreach (var text in childrenHold.Pooled) seen.Add(text);
            if ((tiers & IndexLedgerTier.Definitions) != 0 && definitionsHold is not null)
                foreach (var text in definitionsHold.Pooled) seen.Add(text);
        }
    }
    /// <summary>How many slots the read took (every tier's), whatever has been evicted since.</summary>
    public int PooledCount { get; private set; }
    /// <summary>How many leading slots of <see cref="Pooled"/> belong to the Names tier (counted in <see cref="StringPool.NamesTextBytes"/>).</summary>
    public int PooledNamesCount { get; private set; }
    /// <summary>Where the Children tier's slots of <see cref="Pooled"/> end (the Definitions tier's follow): its slots are
    /// <c>[PooledNamesCount, PooledChildEnd)</c>. For a read whose texts are not laid out by tier, <see cref="Pooled"/>'s length.</summary>
    public int PooledChildEnd { get; private set; }
    /// <summary>Whether its pool references split by tier, so Children and Definitions can be evicted on their own. A read whose texts
    /// are not laid out by tier (a development build's file) is evicted only whole, to its stub.</summary>
    public bool Tiered { get; }
    /// <summary>Shared lock-free recency stamp (updated via Interlocked writes on searches, lookups, and loads).</summary>
    public IndexRecencyStamp Recency => Volatile.Read(ref recency);
    internal void AttachRecency(IndexRecencyStamp stamp) => Volatile.Write(ref recency, stamp);

    private BaseCharges BaseTierChargesLocked()
    {
        if (baseTierCharges is { } cached) return cached;
        var (names, children, defs) = table.ComputeTierStructuralBytes(facts, PooledCount > 0 || namesHold is { Pooled.Length: > 0 });
        var created = new BaseCharges(names, children, defs);
        Volatile.Write(ref baseTierCharges, created);
        return created;
    }

    private BaseCharges BaseTierCharges()
    {
        if (Volatile.Read(ref baseTierCharges) is { } cached) return cached;
        lock (gate) return BaseTierChargesLocked();
    }

    /// <summary>Per-tier structural bytes for this unit (Names including its name index, Children including the children and
    /// foreign-key index, Definitions, Listing, Lookup the two indexes together, and any removed-row Residual slack), reconciling
    /// identically with <see cref="Bytes"/> and <see cref="Bytes"/> + <see cref="LookupBytes"/>.</summary>
    public TierStructuralCharges TierCharges
    {
        get
        {
            BaseCharges baseCharges;
            long listing, bytesNow, lookupHeld, namesLookup;
            lock (gate)
            {
                baseCharges = BaseTierChargesLocked();
                listing = Extra.IsEmpty ? ListingCharge : Extra.Length;
                bytesNow = Bytes;
                lookupHeld = lookupBytes;
                namesLookup = namesLookupBytes;
            }
            var residual = bytesNow - (baseCharges.Names + baseCharges.Children + baseCharges.Definitions + listing);
            return new(baseCharges.Names + namesLookup, baseCharges.Children + lookupHeld - namesLookup, baseCharges.Definitions, listing, lookupHeld, residual);
        }
    }

    /// <summary>Atomically snapshots the table and byte accounting fields under <see cref="gate"/> for <see cref="IndexMemoryReport"/>,
    /// preventing torn reads of <see cref="Extra"/> or <see cref="Bytes"/> across concurrent <see cref="Evict"/>/<see cref="DiscardExtra"/>.</summary>
    internal (ObjectTable Table, long Bytes, long Listing, long LookupBytes) MemorySnapshot()
    {
        lock (gate)
        {
            var bytes = Math.Max(0, Bytes);
            var listing = Math.Clamp(Extra.IsEmpty ? ListingCharge : Extra.Length, 0, bytes);
            return (table, bytes, listing, Math.Max(0, lookupBytes));
        }
    }

    public long NamesStructuralBytes => BaseTierCharges().Names;
    public long ChildrenStructuralBytes => TierCharges.Children;
    public long DefinitionsStructuralBytes => BaseTierCharges().Definitions;
    public long ListingStructuralBytes => TierCharges.Listing;

    /// <summary>The part of <see cref="Bytes"/> the read took from the share of the index it replaces (<see cref="CreditFrom"/>)
    /// rather than from the budget: the swap moves that share over instead of giving it back.</summary>
    public long Credited { get; private set; }
    /// <summary>Let go once the read is held (or dropped), so a held read does not keep every read before it alive.</summary>
    public DatabaseIndex? CreditFrom { get; private set; }
    internal void Credit() => CreditFrom = null;

    /// <summary>Gives back <paramref name="bytes"/> of its charge before it is held (a listing its builder charged and then left
    /// out, <see cref="Extra"/>): from what it took of the budget first, then from its credit, so <see cref="Credited"/> never
    /// passes <see cref="Bytes"/> and the share it replaces still covers what it was lent.</summary>
    internal void GiveBack(long bytes, IndexBudget budget)
    {
        long own;
        lock (gate)
        {
            bytes = Math.Clamp(bytes, 0, Bytes);
            own = Math.Min(bytes, Bytes - Credited);
            Credited -= bytes - own;
            Bytes -= bytes;
        }
        budget.Release(own);
    }

    /// <summary>Discards <see cref="Extra"/> on a held unit and returns its listing charge to <paramref name="budget"/>, keeping
    /// <see cref="TierCharges"/> and <see cref="Bytes"/> reconciled with zero drift.</summary>
    internal long DiscardExtra(IndexBudget budget)
    {
        long drop;
        lock (gate)
        {
            if (Extra.IsEmpty) return 0;
            drop = Math.Min(Extra.Length, Bytes);
            Extra = default;
            ListingCharge = 0;
            Bytes -= drop;
            if (Credited > Bytes) Credited = Bytes;
        }
        if (drop > 0) budget.Release(drop);
        return drop;
    }

    private int pins;
    private long heldBack;

    /// <summary>How many rebuilds hold it as their predecessor (<see cref="ConnectionIndex.GetAndPin"/>), whose credit it is.</summary>
    internal int Pins { get { lock (gate) return pins; } }

    /// <summary>Pinned while a rebuild reads with its share as credit (under the connection index's gate, while it is held).</summary>
    internal void Pin()
    {
        lock (gate) pins++;
    }

    /// <summary>One rebuild is done with it: once none pins it, the share a drop held back is answered, for the caller to give back.</summary>
    internal long Unpin()
    {
        lock (gate)
        {
            if (pins > 0) pins--;
            if (pins > 0) return 0;
            var back = heldBack;
            heldBack = 0;
            return back;
        }
    }

    /// <summary>Its index dropped it while a rebuild pins it: the share stays charged, as the rebuild's credit, until the rebuild is
    /// held (and takes it over, <see cref="TakeHeldBack"/>) or ends (<see cref="Unpin"/>). False when nothing pins it.</summary>
    internal bool HoldBack(long bytes)
    {
        lock (gate)
        {
            if (pins == 0) return false;
            heldBack += bytes;
            return true;
        }
    }

    /// <summary>A rebuild credited from it is held: up to <paramref name="most"/> of what a drop held back becomes the rebuild's own charge.</summary>
    internal long TakeHeldBack(long most)
    {
        lock (gate)
        {
            var take = Math.Clamp(most, 0, heldBack);
            heldBack -= take;
            return take;
        }
    }
    public int Modules { get; private set; }
    /// <summary>Definitions cut at the per-module limit, or left out once the budget was spent.</summary>
    public int Cut { get; private set; }
    /// <summary>The part of <see cref="Cut"/> left out whole because the index's memory ran out (the names' reserve, or
    /// BigQuery's floor), which the status reports apart: a search inside definitions cannot find these.</summary>
    public int LeftOut { get; internal set; }
    /// <summary>Read without its children (CHILDREN_LEFT_OUT) because with them it did not fit: set before it is held, and kept
    /// with it however later builds end, for the Memory panel's Nerd metrics.</summary>
    public bool ChildrenLeftOut { get; set; }
    /// <summary>Read by a build without definitions: no entry has one.</summary>
    public bool DefinitionsLeftOut { get; set; }
    /// <summary>BigQuery: the read holds some object's details (its columns): what a later read of the dataset keeps hold of.</summary>
    public bool Detailed { get; init; }
    /// <summary>BigQuery: the part of <see cref="Bytes"/> its names hold (records, facts, text slots). A read that replaces this
    /// one charges its names to that part and its details to the rest, so neither pushes the other out of the share.</summary>
    public long NameBytes { get; internal set; }
    /// <summary>Whether the database's object names tell case apart (<see cref="ObjectSearchSql.CaseSensitive"/>); null where the
    /// read did not reach it (a batch that failed part way).</summary>
    public bool? CaseSensitive { get; set; }

    /// <summary>Whether, ignoring case otherwise, the collation tells i from I (Turkish and Azeri: i pairs with İ and ı with I);
    /// the second column of <see cref="ObjectSearchSql.CaseSensitive"/>.</summary>
    public bool DottedI { get; set; }

    /// <summary>When the read was made, on <see cref="IndexClock"/>: what the lookup orders reads and skips by.</summary>
    public long Stamp { get; } = IndexClock.Next();
    /// <summary>Held after its read failed part way (KeepPartial): it has only what came before the failure, whatever the build
    /// records of it (set before it is held, so a lookup never sees it as whole).</summary>
    public bool FailedPart { get; set; }
    /// <summary>When the read finished (UTC): how stale the editor's metadata may be.</summary>
    public DateTime ReadAt { get; }
    /// <summary>Loaded from the saved index rather than read from its source (the status says the index was saved, not read).</summary>
    public bool Loaded { get; init; }
    /// <summary>What the store keeps in the read's file beside the unit (<see cref="IndexStore"/>), set by its builder before
    /// the read is held: Sync in the header, which a listing of saved units reads without the body (what the builder will
    /// compare with the source to tell how stale the file is), and Extra in the body. Both are the builder's own bytes.</summary>
    public ReadOnlyMemory<byte> Sync { get; set; }
    public ReadOnlyMemory<byte> Extra { get; set; }

    /// <summary>What its builder charged for its listing (<c>DatabaseReader.KeptListing</c>), until it is held: a read held without
    /// the listing kept as <see cref="Extra"/> gives it back then (<see cref="ConnectionIndex"/>'s puts), whichever path holds it.</summary>
    internal long ListingCharge { get; set; }
    /// <summary>Whether holding the read queues its save. False (set before it is held) for a read its builder knows no file
    /// may stand for, and for one the store loaded, whose file it already is (until a new file replaces it: announced, it is saved).</summary>
    public bool SaveWhenHeld { get; set; } = true;
    /// <summary>Ctrl+Shift+R or a DDL mark's one read: retries a unit flagged <c>too_large</c> or <c>names_too_large</c> on disk.</summary>
    public bool ForceSave { get; set; }
    /// <summary>A BigQuery dataset's: the store's stale count as its read began (<see cref="IndexStore.StaleSeq"/>). DDL that
    /// marks the dataset stale after it, from any connection of the principal, keeps the read from being saved. MaxValue: not
    /// checked.</summary>
    public long StaleSeen { get; set; } = long.MaxValue;
    /// <summary>A SQL Server read's number as it began (<see cref="IndexStore.ReadNumber"/>): the store's coordinator compares
    /// saves by it, the higher wins. 0: taken before the store was configured (or never numbered).</summary>
    public long Number { get; set; }
    /// <summary>The slot version of the saved copy this read was built on (a pass 2 on its pass 1, a merge on a loaded copy); -1: none.</summary>
    public int BuiltOnVersion { get; set; } = -1;
    /// <summary>The store slot's version this copy is (set when the store saves or loads it); -1: no saved copy.</summary>
    public int Version { get => VersionCell.Value; set => VersionCell.Value = value; }
    /// <summary><see cref="Version"/>'s cell, which a read built on this one shares as <see cref="BuiltOn"/>: the version is set
    /// on the store's writer once this read's save is accepted, which may be after the read built on it was made.</summary>
    public SavedVersion VersionCell { get; } = new();
    /// <summary>The cell of the read this one was built on (a BigQuery pass 2 on its pass 1, a merge on the held copy): read when
    /// the store writes this read's save, so it sees the version its base was saved as by then. Null: <see cref="BuiltOnVersion"/>.</summary>
    public SavedVersion? BuiltOn { get; set; }
    /// <summary>The lowest number of the pass that built this copy (pass 2's first batch, 4 h pass's first call, pass-1/SQL listing's;
    /// merges, Apply, adoptions and announces preserve their predecessor's).</summary>
    public long BuiltByNumber { get; set; }
    /// <summary>The highest per-object <c>detailFetch</c> this copy holds (and reflects from in-memory merges).</summary>
    public long AppliedNumber { get; set; }
    /// <summary>The slot's <c>applied</c> that this build observed when it took its snapshot (for built-on-current-version checks).</summary>
    public long BuiltOnApplied { get; set; }
    /// <summary>True for a pass 2 or 4 h pass that answered every listed object (detailed, left out for memory, put-back, or failed/throttled
    /// marked <c>Unconfirmed</c>), so its commit/refusal/put clears <c>droppedAt</c> when <see cref="BuiltByNumber"/> is above it.</summary>
    public bool ClearsDroppedAt { get; set; }
    /// <summary>True for a SQL Server whole read or a fresh BigQuery pass 2 whose every object with details was fetched by this read
    /// (none carried, failed, throttled, left out or cut).</summary>
    public bool FreshWholeRead { get; set; }
    /// <summary>Monotonic change stamp incremented whenever in-memory merges update details on this copy (used by <c>Hold</c> to detect
    /// entries moved between its pre-read merge and <c>Put</c>).</summary>
    private long changeStamp;
    public long ChangeStamp => Interlocked.Read(ref changeStamp);
    internal long BumpChangeStamp() => Interlocked.Increment(ref changeStamp);
    /// <summary>Details merged in-memory into this copy since it was created, keyed by (Kind, Name), for <c>Hold</c>'s race check.</summary>
    private Dictionary<(string Kind, string Name), (BigQueryDetail Detail, bool IsHydrate, HashSet<string>? HydrateConnectionIds)>? movedDetails;
    internal void RecordMovedDetail(string kind, string name, BigQueryDetail detail, bool isHydrate = false, IReadOnlyCollection<string>? hydrateConnectionIds = null)
    {
        lock (gate)
        {
            movedDetails ??= new();
            if (movedDetails.TryGetValue((kind, name), out var prev))
            {
                var ids = prev.HydrateConnectionIds;
                if (hydrateConnectionIds is { Count: > 0 })
                {
                    ids ??= new(StringComparer.Ordinal);
                    foreach (var cid in hydrateConnectionIds) ids.Add(cid);
                }
                var bestDetail = detail.DetailFetch >= prev.Detail.DetailFetch ? detail : prev.Detail;
                movedDetails[(kind, name)] = (bestDetail, isHydrate || prev.IsHydrate, ids);
            }
            else
            {
                HashSet<string>? ids = hydrateConnectionIds is { Count: > 0 } ? new(hydrateConnectionIds, StringComparer.Ordinal) : null;
                movedDetails[(kind, name)] = (detail, isHydrate, ids);
            }
            Interlocked.Increment(ref changeStamp);
        }
    }
    internal List<(string Kind, string Name, BigQueryDetail Detail, bool IsHydrate, string[]? HydrateConnectionIds)> SnapshotMovedDetails()
    {
        lock (gate)
        {
            if (movedDetails is null || movedDetails.Count == 0) return [];
            var list = new List<(string, string, BigQueryDetail, bool, string[]?)>(movedDetails.Count);
            foreach (var (k, v) in movedDetails)
                list.Add((k.Kind, k.Name, v.Detail, v.IsHydrate, v.HydrateConnectionIds is { Count: > 0 } ids ? [.. ids] : null));
            return list;
        }
    }
    /// <summary>Recomputes <see cref="Stub"/> from current fields (after Sync, NeededBytes, or facts flags finalize).</summary>
    internal void RefreshStub()
    {
        var fresh = new IndexStub(this);
        var currentLast = LastBytes;
        if (currentLast > 0) fresh.LastBytes = currentLast;
        if (Volatile.Read(ref stub) is { } old)
            fresh.Raise(old.LeftOutCause & ~IndexLeftOutCause.Memory);
        Volatile.Write(ref stub, fresh);
    }
    /// <summary>Room (in bytes) this unit needed when it came out cut (definitions left out, children left out, or details left
    /// out); 0 when read whole. Kept in the sealed header so due marks wait until free room grows past it.</summary>
    public long NeededBytes { get; set; }
    /// <summary>BigQuery pass 1 whose pass 2 is scheduled in the same build: held in memory without an immediate single-unit save,
    /// tracked in the bounded pendingPass2 window and flushed in batches if needed.</summary>
    public bool PendingPass2 { get; set; }
    /// <summary>True when this BigQuery read is a pass-1 read whose pass 2 is scheduled in the same build (D14 metric).</summary>
    internal bool IsPass1 { get; set; }
    /// <summary>The total memory this unit holds for build-queue/pendingPass2 accounting (its structural charge plus any new pool
    /// bytes charged during its build, or <see cref="Bytes"/> when loaded/estimated).</summary>
    internal long QueueBytes { get; set; }
    private Action? readAloneRelease;
    /// <summary>When this read was built in the service-wide read-alone slot, releases that slot once its save completes (or once
    /// put when there is no save to wait for). Claimed at most once via <see cref="TakeReadAloneRelease"/>.</summary>
    internal Action? ReadAloneRelease { get => Volatile.Read(ref readAloneRelease); set => Volatile.Write(ref readAloneRelease, value); }
    internal Action? TakeReadAloneRelease() => Interlocked.Exchange(ref readAloneRelease, null);

    /// <summary>What its lookup arrays (<see cref="TableLookup"/>) hold of the budget: 0 until the first lookup builds them.</summary>
    public long LookupBytes { get { lock (gate) return lookupBytes; } }

    /// <summary>Whether lookup arrays have already been built for this read.</summary>
    public bool HasLookup => Volatile.Read(ref lookup) is not null;

    /// <summary>Reuse arrays for this exact leased snapshot without starting a blocking sort.</summary>
    internal TableLookup? ExistingLookup(ObjectTable over) =>
        Volatile.Read(ref lookup) is { } current && Fits(current, over) ? current : null;

    /// <summary>Bytes needed to build what lookup arrays it lacks on demand (the name index, and the children and foreign-key index
    /// while Children is hot), or 0 when they are built.</summary>
    public long LookupBytesNeeded
    {
        get
        {
            var current = Table;
            var held = Volatile.Read(ref lookup);
            if (held is null) return current.ChildrenCold ? TableLookup.NamesBytesFor(current) : TableLookup.BytesFor(current);
            return held.HasChildren || current.ChildrenCold ? 0 : TableLookup.BytesFor(current) - TableLookup.NamesBytesFor(current);
        }
    }

    private int lookupBuilds;
    private bool lookupBuilding;

    /// <summary>How many times this read's lookup arrays were built (a check's view: at most once, and never when refused).</summary>
    internal int LookupBuilds => Volatile.Read(ref lookupBuilds);

    /// <summary>A check's hook: called once the build is claimed, before the arrays are built.</summary>
    internal Action? LookupBuilding { get; set; }

    /// <summary>The lookup arrays, built on the first lookup and charged to <paramref name="budget"/> (or consumed from the caller's
    /// up-front <paramref name="reservation"/>) until the database is dropped; <paramref name="built"/> is told when this call built
    /// them. Split by tier (docs/search-index.md, Lookups are split by tier): the name index of top-level objects is the Names
    /// tier's, so an object is found with Children cold, and the children and foreign-key index is the Children tier's, dropped when
    /// it is evicted and built on first use after it attaches. With <paramref name="over"/>, answers null unless the arrays are this
    /// read's current table's (a caller that leased an older table scans it). Never joins <see cref="IndexAdmissionQueue"/> or waits:
    /// callers with an up-front reservation consume from it, while diagnostics and unreserved callers take a non-blocking
    /// <see cref="IndexBudget.TryTake"/> and fall back to <see cref="TableLookup"/> scans when refused.</summary>
    public TableLookup? Lookup(IndexBudget budget, Action? built = null, long keepFree = 0, IndexReservation? reservation = null, ObjectTable? over = null)
    {
        if (Volatile.Read(ref lookup) is { } ready && (ready.HasChildren || ready.Table.ChildrenCold) && Fits(ready, over)) return ready;
        TableLookup? held;
        ObjectTable snapshot;
        long bytes, namesPart;
        // Claimed and charged under the gate, so one call builds and a budget that refuses costs no build; built outside it,
        // since Put, Keep and Dispose take it. A build that throws, or finds the read dropped or its table swapped, gives it back.
        lock (gate)
        {
            held = lookup;
            snapshot = table;
            if (over is not null && !ReferenceEquals(over, snapshot)) return null;
            if (dropped || lookupBuilding) return held;
            if (held is not null && (held.HasChildren || snapshot.ChildrenCold)) return held;
            namesPart = held is null ? TableLookup.NamesBytesFor(snapshot) : 0;
            bytes = held is null ? (snapshot.ChildrenCold ? namesPart : TableLookup.BytesFor(snapshot)) : TableLookup.BytesFor(snapshot) - TableLookup.NamesBytesFor(snapshot);
            if (reservation is null || !reservation.TryConsume(bytes))
            {
                if (!budget.TryTake(bytes, keepFree)) return held;
            }
            lookupBuilding = true;
        }
        TableLookup made;
        try
        {
            LookupBuilding?.Invoke();
            made = held is null ? (snapshot.ChildrenCold ? TableLookup.BuildNames(snapshot) : TableLookup.Build(snapshot)) : held.WithChildren(snapshot);
            Interlocked.Increment(ref lookupBuilds);
        }
        catch
        {
            lock (gate) lookupBuilding = false;
            budget.Release(bytes);
            throw;
        }
        lock (gate)
        {
            lookupBuilding = false;
            if (dropped || !ReferenceEquals(table, snapshot))
            {
                budget.Release(bytes);
                return dropped ? null : lookup;
            }
            lookupBytes += bytes;
            namesLookupBytes += namesPart;
            Volatile.Write(ref lookup, made);
        }
        built?.Invoke();
        return made;
    }

    private static bool Fits(TableLookup lookup, ObjectTable? over) => over is null || ReferenceEquals(lookup.Table, over);

    /// <summary>Gives back its lookup arrays' share once the index no longer holds it; a later lookup builds none.</summary>
    public void Dropped(IndexBudget budget)
    {
        lock (gate)
        {
            dropped = true;
            budget.Release(lookupBytes);
            lookupBytes = 0;
            namesLookupBytes = 0;
            Volatile.Write(ref lookup, null);
        }
    }

    // ---- Tiers: leases, eviction in place, attaching a loaded part (docs/search-index.md, Evicting and loading parts) ----

    /// <summary>The unit's stub (made when it is first held, and kept whatever is evicted). Takes no lock, so the store may read it
    /// under its own gate.</summary>
    public IndexStub Stub
    {
        get
        {
            if (Volatile.Read(ref stub) is { } made) return made;
            var fresh = new IndexStub(this);
            var existing = Interlocked.CompareExchange(ref stub, fresh, null);
            if (existing is not null) return existing;
            var currentLast = LastBytes;
            if (currentLast > 0) fresh.LastBytes = currentLast;
            return fresh;
        }
    }

    /// <summary>Search counts names and children once across memory and disk. When a disk copy is gone only the
    /// entries still in memory are searchable. The stub's Objects field counts just the top-level objects.</summary>
    public int SearchableEntries
    {
        get
        {
            if (DiskCopy != IndexDiskCopy.Saved || Generation <= 0) return Table.Count;
            var counts = Stub;
            return counts.NamesEntries + counts.ChildEntries;
        }
    }

    /// <summary>Whether the store holds this copy's generation, its disk copy is gone, or it has none.</summary>
    public IndexDiskCopy DiskCopy => (IndexDiskCopy)Volatile.Read(ref diskCopy);
    /// <summary>The store generation this copy is (loaded from, or saved as), or -1.</summary>
    public long Generation => Interlocked.Read(ref generation);

    /// <summary>The newer SQL Server generation a cold search found. A check must verify that copy, since
    /// keeping this one even with an unchanged fingerprint would leave its cold blocks unreachable.</summary>
    private long supersededBy;
    internal long SupersededBy
    {
        get => Volatile.Read(ref supersededBy);
        set => Volatile.Write(ref supersededBy, value);
    }
    internal bool Superseded => SupersededBy > Generation && Generation > 0;

    private long lastBytes;
    /// <summary>The bytes this unit last stored or attempted on disk, so admission can predict a whole read's disk room; 0 when
    /// unknown. Kept directly on the unit so <see cref="IndexStore.Load"/> does not materialize <see cref="Stub"/> before callers
    /// finalize <see cref="Sync"/> and <see cref="StaleSeen"/>.</summary>
    public long LastBytes
    {
        get => Interlocked.Read(ref lastBytes);
        set
        {
            var clamped = Math.Max(0, value);
            Interlocked.Exchange(ref lastBytes, clamped);
            if (Volatile.Read(ref stub) is { } made) made.LastBytes = clamped;
        }
    }

    /// <summary>The store committed this copy as <paramref name="saved"/> (its save, or the generation it was loaded from).</summary>
    internal void MarkStored(long saved)
    {
        Interlocked.Exchange(ref generation, saved);
        Interlocked.Exchange(ref goneCause, 0);
        Volatile.Write(ref diskCopy, (int)IndexDiskCopy.Saved);
    }

    /// <summary>The copy's disk copy is gone (refused for space, pushed out, a damaged block or file): what it holds stays hot, all
    /// evictable, and an eviction marks the stub with <paramref name="cause"/>. Takes no lock (the store calls it under its gate).</summary>
    internal void MarkDiskGone(IndexLeftOutCause cause)
    {
        Interlocked.Exchange(ref generation, -1);
        Interlocked.Or(ref goneCause, (int)cause);
        Volatile.Write(ref diskCopy, (int)IndexDiskCopy.Gone);
    }

    /// <summary>The store file was cleared, replaced, or turned off: this hot copy has no saved copy yet (until announced and
    /// written to the new file, when saving is on). Prevents eviction before the re-announce lands or when saving is off.</summary>
    internal void ResetDiskCopy()
    {
        SupersededBy = 0;
        Interlocked.Exchange(ref generation, -1);
        Interlocked.Exchange(ref goneCause, 0);
        Volatile.Write(ref diskCopy, (int)IndexDiskCopy.None);
    }

    private int goneCause;
    /// <summary>Why its disk copy is gone (<see cref="IndexDiskCopy.Gone"/>), raised into the stub when a part is evicted.</summary>
    public IndexLeftOutCause GoneCause => (IndexLeftOutCause)Volatile.Read(ref goneCause);

    /// <summary>A hydrated-only dataset (outside the index, never saved): evicted as a whole unit.</summary>
    public bool HydratedOnly { get; set; }

    /// <summary>Whether <paramref name="tier"/> is hot (attached and not evicted).</summary>
    public bool IsHot(IndexLedgerTier tier)
    {
        lock (gate) return HotLocked(tier);
    }

    private bool HotLocked(IndexLedgerTier tier) => !dropped && tier switch
    {
        IndexLedgerTier.Names => namesHold is not null,
        IndexLedgerTier.Children => childrenHold is not null && !table.ChildrenCold,
        IndexLedgerTier.Definitions => definitionsHold is not null && !table.DefinitionsCold,
        IndexLedgerTier.Listing => !Extra.IsEmpty || ListingCharge > 0,
        _ => false
    };

    /// <summary>The tiers that are hot now.</summary>
    public IndexLedgerTier HotTiers
    {
        get
        {
            lock (gate)
            {
                var hot = IndexLedgerTier.None;
                foreach (var tier in (ReadOnlySpan<IndexLedgerTier>)[IndexLedgerTier.Names, IndexLedgerTier.Children, IndexLedgerTier.Definitions, IndexLedgerTier.Listing])
                    if (HotLocked(tier)) hot |= tier;
                return hot;
            }
        }
    }

    /// <summary>Only Names is left of a unit that had children or definitions, or not even Names: a part is cold.</summary>
    public bool StubOnly => Volatile.Read(ref namesHold) is null && Volatile.Read(ref holdsDetached) != 0;
    private int holdsDetached;

    /// <summary>Atomically snapshots the current table and whether Names is cold (stub-only) under the read's gate,
    /// avoiding torn reads across concurrent Evict(Names) or Attach(Names) in unlocked lookup paths.</summary>
    internal (ObjectTable Table, bool StubOnly) SnapshotTable()
    {
        lock (gate) return (table, namesHold is null);
    }

    /// <summary>Whether every part it is meant to have is hot (Listing apart, docs/search-index.md, "Fully hot" leaves out the
    /// listing): what Clear, a re-announce and a re-offer require.</summary>
    public bool FullyHot
    {
        get
        {
            lock (gate) return namesHold is not null && !table.ChildrenCold && !table.DefinitionsCold && (!Tiered || childrenHold is not null && definitionsHold is not null);
        }
    }

    /// <summary>Whether <paramref name="tier"/> has a lease on it now (eviction skips it).</summary>
    public bool Leased(IndexLedgerTier tier)
    {
        lock (gate) return LeasedLocked(tier);
    }

    private bool LeasedLocked(IndexLedgerTier tier)
    {
        if ((tier & IndexLedgerTier.Names) != 0 && (namesHold?.Leases > 0 || childrenHold?.Leases > 0 || definitionsHold?.Leases > 0 || listingHold?.Leases > 0))
            return true;
        if ((tier & IndexLedgerTier.Children) != 0 && childrenHold?.Leases > 0) return true;
        if ((tier & IndexLedgerTier.Definitions) != 0 && definitionsHold?.Leases > 0) return true;
        if ((tier & IndexLedgerTier.Listing) != 0 && listingHold?.Leases > 0) return true;
        return false;
    }

    private IndexTierHold? HoldLocked(IndexLedgerTier tier) => tier switch
    {
        IndexLedgerTier.Names => namesHold,
        IndexLedgerTier.Children => childrenHold,
        IndexLedgerTier.Definitions => definitionsHold,
        IndexLedgerTier.Listing => listingHold ??= HotLocked(IndexLedgerTier.Listing) ? new IndexTierHold(gate, IndexLedgerTier.Listing, [], 0) : null,
        _ => null
    };

    /// <summary>A reader's lease on <paramref name="tiers"/> (those hot now): the table and facts as they are, kept attached for
    /// accounting until the lease is disposed. An evicted tier leased meanwhile goes back to the pool and the budget only then.</summary>
    public IndexTierLease Lease(IndexLedgerTier tiers = IndexLedgerTier.All)
    {
        lock (gate)
        {
            var holds = new List<IndexTierHold>(4);
            var hot = IndexLedgerTier.None;
            foreach (var tier in (ReadOnlySpan<IndexLedgerTier>)[IndexLedgerTier.Names, IndexLedgerTier.Children, IndexLedgerTier.Definitions, IndexLedgerTier.Listing])
            {
                if ((tiers & tier) == 0 || !HotLocked(tier) || HoldLocked(tier) is not { } hold || !hold.EnterLocked()) continue;
                holds.Add(hold);
                hot |= tier;
            }
            return new(this, table, facts, hot, [.. holds]);
        }
    }

    /// <summary>
    /// Evicts <paramref name="tier"/> in place under this read's gate (the caller holds its connection's): the table and facts are
    /// swapped for ones without it, its charge leaves <see cref="Bytes"/>, and its hold is detached, so its texts go back to the pool
    /// (into the admission queue's head) and its charge to the budget now when nothing leases it, or when the last lease ends.
    /// Evicting Names takes every lower tier with it and leaves the stub. Never through a put, so nothing is saved. Answers what the
    /// eviction gave back now (0 when a lease still holds it, or when the tier was not hot) and whether the tier was evicted.
    /// </summary>
    internal (long Freed, bool Evicted) Evict(IndexLedgerTier tier, StringPool? pool, IndexBudget budget, IndexNamesCapTracker? namesCap,
        bool skipLeased = false, bool requireEvictable = false)
    {
        var release = new List<IndexTierHold>(4);
        long namesRemoved = 0;
        lock (gate)
        {
            if (dropped || pins > 0 || !HotLocked(tier)) return (0, false);
            if (requireEvictable && (PendingPass2 || (!HydratedOnly && DiskCopy == IndexDiskCopy.None))) return (0, false);
            if (skipLeased && LeasedLocked(tier)) return (0, false);
            if (tier is IndexLedgerTier.Children or IndexLedgerTier.Definitions && !Tiered) return (0, false);
            var unitStub = Stub;
            var current = table;
            var bases = BaseTierChargesLocked();
            var childLookup = lookupBytes - namesLookupBytes;
            var listing = Extra.IsEmpty ? ListingCharge : Extra.Length;
            ObjectTable next = current;
            long remainingBytes = Bytes;
            long gone = 0;
            // Lookup arrays are charged beside Bytes (LookupBytes), so only the structural part leaves Bytes.
            // Clamp structural charge to remainingBytes so Evict can never release more structural bytes than Bytes holds.
            void Detach(IndexTierHold? hold, long structuralCharge, long lookupPart = 0)
            {
                var actualStructural = Math.Clamp(structuralCharge, 0, remainingBytes);
                remainingBytes -= actualStructural;
                gone += actualStructural;
                // A tier with no hold of its own (a listing never leased) still gives its charge back through one.
                hold ??= new IndexTierHold(gate, tier, [], 0);
                if (hold.DetachLocked(actualStructural + lookupPart, pool, budget)) release.Add(hold);
            }
            switch (tier)
            {
                case IndexLedgerTier.Listing:
                    Detach(listingHold, listing);
                    listingHold = null;
                    Extra = default;
                    ListingCharge = 0;
                    break;
                case IndexLedgerTier.Definitions:
                    next = current.Without(children: false, definitions: true);
                    Detach(definitionsHold, bases.Definitions);
                    definitionsHold = null;
                    break;
                case IndexLedgerTier.Children:
                    next = current.Without(children: true, definitions: false);
                    Detach(childrenHold, bases.Children, childLookup);
                    childrenHold = null;
                    lookupBytes = namesLookupBytes;
                    if (lookup is { } held) Volatile.Write(ref lookup, held.WithoutChildren(next));
                    break;
                case IndexLedgerTier.Names:
                    next = ObjectTable.Empty;
                    if (Tiered)
                    {
                        if (childrenHold is not null && !current.ChildrenCold) Detach(childrenHold, bases.Children, childLookup);
                        else if (childrenHold is not null && childrenHold.DetachLocked(0, pool, budget)) release.Add(childrenHold);
                        if (definitionsHold is not null && !current.DefinitionsCold) Detach(definitionsHold, bases.Definitions);
                        else if (definitionsHold is not null && definitionsHold.DetachLocked(0, pool, budget)) release.Add(definitionsHold);
                        if (listing > 0) Detach(listingHold, listing);
                        // The stub stays, charged: what Names gives back is less its stub.
                        Detach(namesHold, Math.Max(0, bases.Names - IndexStub.Bytes), namesLookupBytes);
                    }
                    else
                    {
                        if (listing > 0) Detach(listingHold, listing);
                        // Non-tiered units hold all pool slots in namesHold; evicting to stub frees all structural + lookup bytes above the stub.
                        var nonListingStructural = Math.Max(0, remainingBytes - IndexStub.Bytes);
                        Detach(namesHold, nonListingStructural, lookupBytes);
                    }
                    namesRemoved = bases.Names;
                    namesHold = childrenHold = definitionsHold = listingHold = null;
                    Extra = default;
                    ListingCharge = 0;
                    lookupBytes = namesLookupBytes = 0;
                    Volatile.Write(ref lookup, null);
                    break;
            }
            Bytes -= gone;
            if (Credited > Bytes) Credited = Bytes;
            if (!ReferenceEquals(next, current))
            {
                Volatile.Write(ref table, next);
                Volatile.Write(ref facts, tier == IndexLedgerTier.Names ? null : facts?.ForTable(next, !next.ChildrenCold));
                if (lookup is { } kept && !ReferenceEquals(kept.Table, next)) Volatile.Write(ref lookup, kept.Over(next));
                Volatile.Write(ref baseTierCharges, null);
            }
            Interlocked.Exchange(ref holdsDetached, 1);
            if (DiskCopy == IndexDiskCopy.Gone) unitStub.Raise(GoneCause);
        }
        if (namesRemoved > 0) namesCap?.RemoveNamesStructural(namesRemoved);
        long freed = 0;
        foreach (var hold in release) freed += hold.ReleaseNow();
        return (freed, true);
    }

    /// <summary>
    /// Attaches <paramref name="tiers"/> from <paramref name="loaded"/>, a load of this copy's own generation through the charged load
    /// path (its Names entries and Names texts at the same numbers), in place under this read's gate, and consumes
    /// <paramref name="loaded"/>: what it holds beyond the attached tiers goes back to the pool and the budget. False (and
    /// <paramref name="loaded"/> left to the caller to abandon) when this read was dropped meanwhile, is not laid out by tier,
    /// already holds every asked tier, or <paramref name="loaded"/> lacks a tier that became hot concurrently.
    /// Upgrades an already-hot <c>Names</c> or <c>Definitions</c> hold when attaching <c>Children</c> expands its text slots
    /// (e.g. computed-column <c>ChildDefinition</c> texts or unnamed <c>use == 0</c> SQL Server texts omitted by an earlier
    /// <c>children: false</c> load), detaching the superseded hold cleanly so live texts never drop to <c>Refs == 0</c> and
    /// <see cref="IndexBudget"/> / <see cref="IndexNamesCapTracker"/> stay reconciled with zero drift.
    /// The children and foreign-key index is built on first use after Children attaches.
    /// </summary>
    internal bool Attach(DatabaseIndex loaded, IndexLedgerTier tiers, StringPool? pool, IndexBudget budget, IndexNamesCapTracker? namesCap)
    {
        if (ReferenceEquals(loaded, this) || !loaded.Tiered) return false;
        var giveBack = new List<IndexTierHold>(4);
        var detachRelease = new List<IndexTierHold>(2);
        long release, namesDelta = 0;
        lock (gate)
        {
            if (dropped || !Tiered) return false;
            _ = Stub;
            var takeNames = (tiers & IndexLedgerTier.Names) != 0 && namesHold is null;
            if (namesHold is null && !takeNames) return false;
            var current = table;
            var oldBases = BaseTierChargesLocked();
            var (namesBase, childrenBase, definitionsBase) = loaded.Table.ComputeTierStructuralBytes(loaded.Facts, loaded.PooledCount > 0);
            bool childrenAfter = (childrenHold is not null && !current.ChildrenCold) || (tiers & IndexLedgerTier.Children) != 0;
            bool definitionsAfter = (definitionsHold is not null && !current.DefinitionsCold) || (tiers & IndexLedgerTier.Definitions) != 0;
            // When waking a stub-only unit for Names, preserve non-cold empty Children/Definitions tiers (0 blocks on disk)
            // so the woke unit matches a Names-only startup load and never marks an empty section cold (never promoting a
            // children:false load of a unit whose disk copy has children).
            if (takeNames)
            {
                if (!childrenAfter && !loaded.Table.ChildrenCold && !(loaded.ChildrenLeftOut && !ChildrenLeftOut) && childrenBase == 0 && loaded.Table.ChildTextEnd == loaded.Table.NameTextCount)
                    childrenAfter = true;
                if (!definitionsAfter && !loaded.Table.DefinitionsCold && !(loaded.DefinitionsLeftOut && !DefinitionsLeftOut) && definitionsBase == 0 && loaded.Table.Texts.Count == loaded.Table.ChildTextEnd)
                    definitionsAfter = true;
            }
            var takeChildren = childrenAfter && (childrenHold is null || current.ChildrenCold);
            var takeDefinitions = definitionsAfter && (definitionsHold is null || current.DefinitionsCold);
            if (!takeNames && !takeChildren && !takeDefinitions) return false;
            if (childrenAfter && (loaded.Table.ChildrenCold || (loaded.ChildrenLeftOut && !ChildrenLeftOut)
                || (!takeChildren && (loaded.Table.Count < current.Count || (current.Details is not null && loaded.Table.Details is null)))))
                return false;
            if (definitionsAfter && (loaded.Table.DefinitionsCold || loaded.DecodeDroppedDefinitions || (loaded.DefinitionsLeftOut && !DefinitionsLeftOut)
                || (!stubOnlyHeader && !countsNeedChildren && loaded.LeftOut > LeftOut) || (stubOnlyHeader && LeftOut == 0 && loaded.LeftOut > 0)))
                return false;
            var next = loaded.Table.Without(children: !childrenAfter, definitions: !definitionsAfter);
            var listing = Extra.IsEmpty ? ListingCharge : Extra.Length;
            var nonListingBytes = Math.Max(0, Bytes - listing);
            long taken = 0;
            long detachedOldStructural = 0;
            var upgradedNames = false;
            lock (loaded.gate)
            {
                if (loaded.dropped) return false;
                var upgradeNames = !takeNames && namesHold is not null
                    && (loaded.Table.NameTextCount != current.NameTextCount
                        || (loaded.namesHold is not null && loaded.namesHold.Pooled.Length != namesHold.Pooled.Length));
                upgradedNames = upgradeNames;
                var upgradeDefinitions = definitionsAfter && !takeDefinitions && definitionsHold is not null
                    && ((next.Texts.Count - next.ChildTextEnd) != (current.Texts.Count - current.ChildTextEnd)
                        || (loaded.definitionsHold is not null && loaded.definitionsHold.Pooled.Length != definitionsHold.Pooled.Length));
                IndexTierHold? Take(ref IndexTierHold? from, bool take)
                {
                    var hold = from;
                    from = null;
                    if (hold is null) return null;
                    if (take) return new IndexTierHold(gate, hold.Tier, hold.Pooled, hold.NamesSlots);
                    giveBack.Add(hold);
                    return null;
                }
                if (Take(ref loaded.namesHold, takeNames || upgradeNames) is { } names)
                {
                    if (upgradeNames && namesHold is { } oldNames)
                    {
                        var oldCharge = Math.Clamp(oldBases.Names, 0, nonListingBytes);
                        nonListingBytes -= oldCharge;
                        detachedOldStructural += oldCharge;
                        if (oldNames.DetachLocked(oldCharge, pool, budget)) detachRelease.Add(oldNames);
                        namesDelta -= oldBases.Names;
                    }
                    namesHold = names;
                    taken += namesBase;
                    namesDelta += namesBase;
                }
                if (Take(ref loaded.childrenHold, takeChildren) is { } children) { childrenHold = children; taken += childrenBase; }
                if (Take(ref loaded.definitionsHold, takeDefinitions || upgradeDefinitions) is { } definitions)
                {
                    if (upgradeDefinitions && definitionsHold is { } oldDefs)
                    {
                        var oldCharge = Math.Clamp(oldBases.Definitions, 0, nonListingBytes);
                        nonListingBytes -= oldCharge;
                        detachedOldStructural += oldCharge;
                        if (oldDefs.DetachLocked(oldCharge, pool, budget)) detachRelease.Add(oldDefs);
                    }
                    definitionsHold = definitions;
                    taken += definitionsBase;
                }
                loaded.listingHold = null;
                var loadedNet = Math.Max(0, loaded.Bytes - loaded.Credited);
                if (taken > loadedNet) taken = loadedNet;
                release = loadedNet - taken;
                loaded.dropped = true;
                loaded.Bytes = loaded.Credited = 0;
                if (loaded.lookupBytes > 0) { release += loaded.lookupBytes; loaded.lookupBytes = loaded.namesLookupBytes = 0; }
                Volatile.Write(ref loaded.lookup, null);
            }
            Bytes -= detachedOldStructural;
            // A stub keeps up to IndexStub.Bytes of non-listing charge: Names attaching again takes over that exact charge (zero drift even on tiny units with a hot listing).
            if (takeNames)
            {
                var stubCharge = Math.Min(Math.Max(0, Bytes - listing), IndexStub.Bytes);
                Bytes -= stubCharge;
                release += stubCharge;
                if (stubOnlyHeader)
                {
                    Modules = loaded.Modules;
                    Cut = loaded.Cut;
                    LeftOut = loaded.LeftOut;
                    NameBytes = loaded.NameBytes;
                    stubOnlyHeader = false;
                    // If a FromStub unit whose disk copy has children was woken by a children:false load (e.g. LoadPartAsync(Definitions)),
                    // its Modules/Cut/LeftOut exclude child definitions until Children attaches.
                    if (loaded.ChildrenLeftOut && !ChildrenLeftOut) countsNeedChildren = true;
                }
            }
            if ((takeNames || takeChildren) && countsNeedChildren && !loaded.ChildrenLeftOut)
            {
                Modules = loaded.Modules;
                Cut = loaded.Cut;
                LeftOut = loaded.LeftOut;
                countsNeedChildren = false;
            }
            if (takeNames || upgradedNames) PooledNamesCount = loaded.PooledNamesCount;
            if (takeNames || upgradedNames || takeChildren) PooledChildEnd = loaded.PooledChildEnd;
            if (loaded.PooledCount > PooledCount) PooledCount = loaded.PooledCount;
            Bytes += taken;
            if (Credited > Bytes) Credited = Bytes;
            Volatile.Write(ref table, next);
            Volatile.Write(ref facts, loaded.Facts?.ForTable(next, !next.ChildrenCold));
            if (lookup is { } held)
            {
                // Rebuilt over the new table: the name index is kept, the children index built on first use.
                Volatile.Write(ref lookup, held.WithoutChildren(next));
                release += lookupBytes - namesLookupBytes;
                lookupBytes = namesLookupBytes;
            }
            Volatile.Write(ref baseTierCharges, null);
        }
        if (namesDelta > 0) namesCap?.AddNamesStructural(namesDelta);
        else if (namesDelta < 0) namesCap?.RemoveNamesStructural(-namesDelta);
        // Any upgraded prior holds that were not leased release their old texts and structural charge now; leased ones release on last lease exit.
        foreach (var oldHold in detachRelease) oldHold.ReleaseNow();
        // The loaded copy's other tiers (Names already held, a part not asked for) go back now: nothing leased them.
        foreach (var hold in giveBack)
            if (pool is not null && hold.Pooled.Length > 0) pool.Release(hold.Pooled.AsSpan(), hold.NamesSlots);
        if (release > 0) budget.Release(release);
        return true;
    }

    /// <summary>Attaches a loaded SQL Server catalog listing (<see cref="IndexLedgerTier.Listing"/>) in place under this read's gate;
    /// the caller has already charged <paramref name="listing"/>'s bytes to the budget. Returns false when dropped or already hot.</summary>
    internal bool AttachListing(byte[] listing)
    {
        if (listing.Length == 0) return false;
        lock (gate)
        {
            if (dropped || !Extra.IsEmpty || ListingCharge > 0) return false;
            Extra = listing;
            ListingCharge = 0;
            Bytes += listing.Length;
            listingHold = new IndexTierHold(gate, IndexLedgerTier.Listing, [], 0);
            return true;
        }
    }

    /// <summary>Atomically checks whether a whole-unit eviction may drop this unit (not leased, not pinned) and marks it
    /// dropped under its gate so no new lease can attach before <see cref="DropAndRelease"/> finishes.</summary>
    internal bool TryClaimDrop(bool skipLeased, bool skipPinned)
    {
        lock (gate)
        {
            if (dropped) return false;
            if (skipPinned && pins > 0) return false;
            if (skipLeased && LeasedLocked(IndexLedgerTier.Names)) return false;
            dropped = true;
            return true;
        }
    }

    /// <summary>Its index no longer holds it (replaced, dropped or disconnected): marks dropped, detaches every hold still attached,
    /// and releases its lookup arrays, <paramref name="structuralBytes"/> and texts now when nothing leases it, or attaches them to
    /// the leased hold(s) so they return to <paramref name="budget"/> and <paramref name="pool"/> only when the last lease ends.
    /// Answers the exact bytes released immediately.</summary>
    internal long DropAndRelease(long structuralBytes, StringPool? pool, IndexBudget budget)
    {
        var release = new List<IndexTierHold>(4);
        long immediateBudget = 0;
        lock (gate)
        {
            dropped = true;
            var totalBudget = Math.Max(0, structuralBytes) + lookupBytes;
            var childLookup = lookupBytes - namesLookupBytes;
            lookupBytes = 0;
            namesLookupBytes = 0;
            Volatile.Write(ref lookup, null);

            var leased = new List<IndexTierHold>(4);
            foreach (var hold in (ReadOnlySpan<IndexTierHold?>)[namesHold, childrenHold, definitionsHold, listingHold])
                if (hold is not null && !hold.Detached && hold.Leases > 0) leased.Add(hold);

            if (leased.Count == 0)
            {
                immediateBudget = totalBudget;
                foreach (var hold in (ReadOnlySpan<IndexTierHold?>)[namesHold, childrenHold, definitionsHold, listingHold])
                    if (hold is not null && hold.DetachLocked(0, pool, budget)) release.Add(hold);
            }
            else
            {
                var remaining = totalBudget;
                var bases = BaseTierChargesLocked();
                var listing = Extra.IsEmpty ? ListingCharge : Extra.Length;
                long Take(long want)
                {
                    var take = Math.Clamp(want, 0, remaining);
                    remaining -= take;
                    return take;
                }
                long listingCharge = listingHold is not null && leased.Contains(listingHold) ? Take(listing) : 0;
                long defsCharge = definitionsHold is not null && leased.Contains(definitionsHold) ? Take(bases.Definitions) : 0;
                long childrenCharge = childrenHold is not null && leased.Contains(childrenHold) ? Take(bases.Children + childLookup) : 0;
                // Any remaining structural + lookup charge goes onto namesHold if leased, else the first leased hold, so all
                // structural + lookup bytes stay charged while leased and release to budget with zero drift on last lease exit.
                var sinkHold = namesHold is not null && leased.Contains(namesHold) ? namesHold : leased[0];
                foreach (var hold in (ReadOnlySpan<IndexTierHold?>)[namesHold, childrenHold, definitionsHold, listingHold])
                {
                    if (hold is null) continue;
                    var charge = ReferenceEquals(hold, listingHold) ? listingCharge
                        : ReferenceEquals(hold, definitionsHold) ? defsCharge
                        : ReferenceEquals(hold, childrenHold) ? childrenCharge
                        : 0;
                    if (ReferenceEquals(hold, sinkHold)) charge += remaining;
                    if (hold.DetachLocked(charge, pool, budget)) release.Add(hold);
                }
            }
        }
        if (immediateBudget > 0) budget.Release(immediateBudget);
        long freed = immediateBudget;
        foreach (var hold in release) freed += hold.ReleaseNow();
        return freed;
    }

    /// <summary>Its index no longer holds it (replaced, dropped or disconnected): every hold still attached is detached, and its texts
    /// go back to the pool now, or when the last lease on it ends. The charge is the caller's to give back (<see cref="Bytes"/>).</summary>
    internal void ReleaseHolds(StringPool? pool, IndexBudget budget)
    {
        var release = new List<IndexTierHold>(4);
        lock (gate)
        {
            foreach (var hold in (ReadOnlySpan<IndexTierHold?>)[namesHold, childrenHold, definitionsHold, listingHold])
                if (hold is not null && hold.DetachLocked(0, pool, budget)) release.Add(hold);
        }
        foreach (var hold in release) hold.ReleaseNow();
    }
}

/// <summary>What the index charges for what it holds: a deterministic estimate of the managed memory of each record (with its
/// slot in the array that holds it), of each distinct text in the <see cref="StringPool"/> (charged once, whatever the records,
/// databases and connections that share it), and of each database's slot for a text it holds a reference to.</summary>
internal static class IndexMemory
{
    /// <summary>An <see cref="ObjectEntry"/> in its table's array: four text or object ids, a date, a shape id and flags. (An
    /// <see cref="IndexedObject"/> record with its array slot took 136.)</summary>
    public const long RecordBytes = 24;

    /// <summary>A database's reference to one pooled text (<see cref="DatabaseIndex.Pooled"/>).</summary>
    public const long SlotBytes = 8;

    /// <summary>A type in a table's <see cref="ObjectDetails"/>: its name's and schema's text ids, its id, its system type id and flags.</summary>
    public const long TypeBytes = 16;
    /// <summary>A column's, parameter's or function's type: its entry, type, length, precision, scale, ordinal and flags.</summary>
    public const long TypedBytes = 13;
    /// <summary>An index's or key's column list: its entry, where its columns start, how many, and a foreign key's table.</summary>
    public const long KeyBytes = 14;
    /// <summary>One column of an index or key: its column_id, a foreign key's referenced column_id, and flags.</summary>
    public const long KeyColumnBytes = 5;
    /// <summary>SQL Server only: collation id, column status, generation code per typed row and one status byte per key.</summary>
    public const long SqlTypedExtra = 6, SqlKeyExtra = 1;
    public static long SqlMetadataBytes(bool present, int typed, int keys) => present ? typed * SqlTypedExtra + keys * SqlKeyExtra : 0;

    /// <summary>A string of <paramref name="length"/> UTF-16 code units: header, method table, length and terminator, 8-aligned.</summary>
    public static long StringBytes(int length) => (22L + 2L * length + 7) & ~7L;
}

/// <summary>
/// The index memory shares for a given limit (docs/search-index.md, What the limit covers).
/// At the 512 MiB minimum (and default): 128 MiB build allowance (16 MiB held back for pending details, 112 MiB net, 56 MiB
/// write-queue cap), 32 MiB interactive reserve, 16 MiB cold-scan scratch, and names cap up to 256 MiB.
/// At 1 GiB: 256 MiB build allowance (240 MiB net, 120 MiB write-queue cap), 32 MiB reserve, 16 MiB scratch, names cap up to 512 MiB.
/// </summary>
internal readonly record struct IndexShares(long Limit, long BuildAllowance, long InteractiveReserve, long ColdScanScratch, long PendingDetailsHoldBack)
{
    public const long MaxBuildAllowance = 256L << 20;
    public const long MaxInteractiveReserve = 32L << 20;
    public const long MaxColdScanScratch = 16L << 20;
    public const long MaxPendingDetailsHoldBack = 16L << 20;
    /// <summary>Encoding scratch a read-alone unit reserves in the write queue when it starts (4 MiB at normal limits).</summary>
    public const long MaxEncodingScratch = 4L << 20;

    public static IndexShares For(long limit)
    {
        limit = Math.Max(0, limit);
        var allowance = Math.Min(limit / 4, MaxBuildAllowance);
        var reserve = Math.Min(MaxInteractiveReserve, limit / 8);
        var scratch = Math.Min(MaxColdScanScratch, limit / 16);
        var pendingDetails = Math.Min(MaxPendingDetailsHoldBack, allowance / 8);
        return new(limit, allowance, reserve, scratch, pendingDetails);
    }

    /// <summary>Build allowance left after holding back pending details up front (112 MiB at 512 MiB; 240 MiB at 1 GiB).</summary>
    public long NetBuildAllowance => Math.Max(0, BuildAllowance - PendingDetailsHoldBack);

    /// <summary>Cap on queued writes and pendingPass2 together: half the net allowance (56 MiB at 512 MiB; 120 MiB at 1 GiB).</summary>
    public long WriteQueueCap => NetBuildAllowance / 2;

    /// <summary>Held back for interactive loads and cold scans: builds, background loads and queued writes never use it.</summary>
    public long HeldBack => InteractiveReserve + ColdScanScratch;

    /// <summary>Encoding scratch reserved in the write queue when a read-alone unit starts.</summary>
    public long EncodingScratch => Math.Min(MaxEncodingScratch, WriteQueueCap / 4);

    /// <summary>Names cap: min(limit / 2, limit - buildAllowance - interactiveReserve - coldScanScratch - stubs - forced).</summary>
    public long NamesCap(long stubsBytes, long forcedBytes) =>
        Math.Max(0, Math.Min(Limit / 2, Limit - BuildAllowance - InteractiveReserve - ColdScanScratch - Math.Max(0, stubsBytes) - Math.Max(0, forcedBytes)));

    /// <summary>Read-alone ceiling: min(limit / 2, limit - reserve - scratch - pendingDetailsHoldBack - stubs - forced - unevictable - buildsInFlight - queuedWrites).</summary>
    public long ReadAloneBound(long stubsBytes, long forcedBytes, long unevictableBytes, long buildsInFlightBytes, long queuedWritesBytes) =>
        Math.Max(0, Math.Min(Limit / 2, Limit - InteractiveReserve - ColdScanScratch - PendingDetailsHoldBack
            - Math.Max(0, stubsBytes) - Math.Max(0, forcedBytes) - Math.Max(0, unevictableBytes)
            - Math.Max(0, buildsInFlightBytes) - Math.Max(0, queuedWritesBytes)));
}

/// <summary>Bounds on the index and its searches (objectSearchLimits in src/shared/explorer/search.ts).</summary>
internal sealed class ObjectIndexLimits
{
    /// <summary>The memory limit in MiB as Options sets it (objectExplorer.search.memoryLimitMiB): its default and bounds.</summary>
    public const int DefaultMemoryMiB = 512;
    public const int MinMemoryMiB = 512;
    public const int MaxMemoryMiB = 16_384;
    /// <summary>The names' reserve is one part in this many of the limit.</summary>
    public const int NamesReserveShare = 4;

    /// <summary>The memory every connection's index holds together (<see cref="IndexMemory"/>): a database that would pass it is
    /// read again without its children (CHILDREN_LEFT_OUT), and one that still would is skipped as TOO_LARGE. A build may
    /// change it (<see cref="ObjectSearchService.SetMemoryLimit"/>).</summary>
    public long MemoryBytes { get; set; } = DefaultMemoryMiB * 1024L * 1024;
    /// <summary>The shares table for the current <see cref="MemoryBytes"/>.</summary>
    public IndexShares Shares => IndexShares.For(MemoryBytes);
    /// <summary>The part of <see cref="MemoryBytes"/> definitions leave to names: a definition is left out (counted as cut) once
    /// less than this is free.</summary>
    public long NamesReserveBytes { get; set; } = DefaultMemoryMiB * 1024L * 1024 / NamesReserveShare;
    // What a BigQuery read keeps free, so that however much BigQuery metadata is indexed, and whichever connection was built
    // first, a SQL Server read still finds room above the names' reserve for its definitions. Each floor is the names' reserve
    // and a part more, so BigQuery gives way in order: discovered projects' details first, then the billing and starred
    // projects', then names. A floor only refuses BigQuery; SQL Server's reads never see it.
    /// <summary>Kept free by everything a BigQuery index holds (names, records, lookup arrays): 3/8 of the limit.</summary>
    public long BigQueryNamesFloorBytes => NamesReserveBytes + NamesReserveBytes / 2;
    /// <summary>Kept free by the billing and starred projects' details (columns, view and routine text): 7/16 of the limit.</summary>
    public long BigQueryDetailsFloorBytes => NamesReserveBytes + NamesReserveBytes / 4 * 3;
    /// <summary>Kept free by discovered projects' details, the first to give way: half the limit.</summary>
    public long BigQueryDiscoveredFloorBytes => NamesReserveBytes * 2;

    /// <summary>The floor a BigQuery dataset's details keep free: its project's, or one step lower for a dataset that already
    /// <paramref name="holds"/> details, so what it holds can grow a little (a column added, a table recreated a little wider)
    /// without the dataset losing its columns at the very line the build stopped at.</summary>
    public long BigQueryDetailsFloor(bool discovered, bool holds) =>
        discovered ? holds ? BigQueryDetailsFloorBytes : BigQueryDiscoveredFloorBytes : holds ? BigQueryNamesFloorBytes : BigQueryDetailsFloorBytes;
    /// <summary>The longest part of one definition the index keeps.</summary>
    public int DefinitionChars { get; init; } = 1_000_000;
    /// <summary>Databases indexed at once across every connection, and per connection.</summary>
    public int Total { get; init; } = 2;
    /// <summary>One database's read; a slower one is skipped as TIMEOUT.</summary>
    public TimeSpan DatabaseBudget { get; set; } = TimeSpan.FromSeconds(120);
    /// <summary>One search's work; a slower search answers what it found, marked partial.</summary>
    public TimeSpan SearchBudget { get; set; } = TimeSpan.FromSeconds(5);
    /// <summary>Cold on-disk scan deadline per search (decision D2, 30 s default).</summary>
    public TimeSpan ColdScanBudget { get; set; } = TimeSpan.FromSeconds(30);
    /// <summary>Idle timer between explorer.search.more calls (10 s default, running only between calls).</summary>
    public TimeSpan ColdIdleTimeout { get; set; } = TimeSpan.FromSeconds(10);
    /// <summary>Internal per-call budget for explorer.search.more (safely inside the 15 s IPC deadline).</summary>
    public TimeSpan ColdMoreBudget { get; set; } = TimeSpan.FromSeconds(14);
    /// <summary>Target duration of one cold scan slice (~100 ms).</summary>
    public TimeSpan ColdSliceBudget { get; set; } = TimeSpan.FromMilliseconds(100);
    /// <summary>Byte budget per cold scan slice (raw bytes inspected before yielding the slot and reader).</summary>
    public long ColdSliceBytes { get; set; } = 16L << 20;
    /// <summary>Maximum live cold searches per connection (oldest closed past this).</summary>
    public int MaxLiveSearchesPerConnection { get; set; } = 4;
    /// <summary>A regular expression's own bound per match (NonBacktracking runs in linear time; this bounds a huge input).</summary>
    public TimeSpan MatchTimeout { get; init; } = TimeSpan.FromSeconds(2);
    /// <summary>Hits a search may sort before it keeps the best `limit`; past it, the count goes on and the result is partial.</summary>
    public int Candidates { get; init; } = 20_000;
    /// <summary>Matches counted in one definition.</summary>
    public int MatchesCounted { get; init; } = 999;
    /// <summary>The preview's length around a definition match.</summary>
    public int PreviewChars { get; init; } = 160;
}

/// <summary>Bounds on one saved unit of the index (<see cref="IndexFile"/>). A file is untrusted input: the loader checks every
/// length and count against these, and the writer refuses a unit past them rather than write a file no reader takes. What a
/// load keeps it charges to the index's budget first, as a read does; these bound the little it does not charge (the shapes,
/// the caller's bytes, one text at a time, a bit or two for each entry a load without children reads past).</summary>
internal static class IndexFileLimits
{
    /// <summary>One file, header and body.</summary>
    public const long FileBytes = 4L << 30;
    /// <summary>Entries in one unit's table, and in the shared resource set's (which is charged whatever the budget holds).</summary>
    public const int Objects = 1 << 25;
    public const int ResourceObjects = 1 << 21;
    /// <summary>Distinct texts in one unit's table.</summary>
    public const int Texts = 1 << 26;
    /// <summary>One text in UTF-16 code units: the longest definition the index keeps by default (<see cref="ObjectIndexLimits.DefinitionChars"/>),
    /// rounded up.</summary>
    public const int TextChars = 1 << 20;
    /// <summary>A text an entry or a type is named by. Search builds a label of an object's names for every candidate, so a
    /// name is held to what the sources give: the longest is a BigQuery field path, 15 names of 300 characters.</summary>
    public const int NameTextChars = 5000;
    /// <summary>Dates outside what an entry's 32 bits hold (before 1970): kept beside the table, uncharged, so few.</summary>
    public const int Dates = 1 << 16;
    /// <summary>The kind, folder and subtype combinations one unit names (the process knows a few hundred), and each one's length.</summary>
    public const int Shapes = 4096;
    public const int ShapeChars = 64;
    /// <summary>A unit's types (<see cref="ObjectDetails"/> numbers them in 16 bits) and the columns its indexes and keys list.</summary>
    public const int Types = ushort.MaxValue + 1;
    public const int KeyColumns = 1 << 27;
    /// <summary>The columns of one index or key (SQL Server's most is 32 key columns and 1,023 included ones).</summary>
    public const int KeyColumnsPerKey = 4096;
    /// <summary>A database's, project's or dataset's name, or a server's version.</summary>
    public const int NameChars = 1024;
    /// <summary>A BigQuery fact's text (a signature, a description, a shard group's prefix), as a read clips it.</summary>
    public const int FactChars = BigQueryIndexLimits.FactChars;
    /// <summary>The caller's identity and sync state in the header, and the opaque bytes it may keep in the body.</summary>
    public const int IdentityBytes = 1024;
    public const int SyncBytes = 1 << 20;
    public const int ExtraBytes = 32 << 20;
}

/// <summary>The memory held by every connection's index (<see cref="IndexMemory"/>), in bytes.</summary>
internal sealed class IndexBudget(long limit)
{
    private long used;
    private long cap = limit;
    private long leasedEvicted;
    private IndexAdmissionQueue? admissionQueue;

    /// <summary>Structural and lookup bytes of evicted tiers still held alive by active reader leases.</summary>
    public long LeasedEvictedBytes => Math.Max(0, Interlocked.Read(ref leasedEvicted));

    internal void AddLeasedEvicted(long delta)
    {
        if (delta != 0) Interlocked.Add(ref leasedEvicted, delta);
    }

    internal void AttachAdmissionQueue(IndexAdmissionQueue queue) => Volatile.Write(ref admissionQueue, queue);

    /// <summary>The admission queue attached to this budget, or null when standalone.</summary>
    internal IndexAdmissionQueue? AdmissionQueue => Volatile.Read(ref admissionQueue);

    /// <summary>A limit set below what is held drops nothing: it only refuses what is asked from then on, until enough has
    /// been given back. Raising it wakes any admission queue head waiting for room.</summary>
    public long Limit
    {
        get => Interlocked.Read(ref cap);
        set
        {
            if (SetLimitWithoutNotify(value)) Volatile.Read(ref admissionQueue)?.NotifyLimitChanged();
        }
    }

    /// <summary>Updates the limit without waking the admission queue (so callers holding a leaf lock can update companion
    /// limits first and notify <see cref="IndexAdmissionQueue.NotifyLimitChanged"/> outside the lock). Returns true if raised.</summary>
    internal bool SetLimitWithoutNotify(long value) => value > Interlocked.Exchange(ref cap, value);
    public long Used => Interlocked.Read(ref used);
    /// <summary>What is left of the limit; negative while a lowered limit is below what is held.</summary>
    public long Free => Limit - Used;

    /// <summary>Takes <paramref name="bytes"/> when that leaves at least <paramref name="keepFree"/> of the limit free.</summary>
    public bool TryTake(long bytes, long keepFree = 0)
    {
        while (true)
        {
            var current = Interlocked.Read(ref used);
            if (current + bytes > Limit - keepFree) return false;
            if (Interlocked.CompareExchange(ref used, current + bytes, current) == current) return true;
        }
    }

    /// <summary>Atomically takes up to <paramref name="maxBytes"/> from currently free room above <paramref name="keepFree"/>,
    /// returning the exact bytes taken (0 when no room is free).</summary>
    internal long TryTakeUpTo(long maxBytes, long keepFree = 0)
    {
        if (maxBytes <= 0) return 0;
        while (true)
        {
            var current = Interlocked.Read(ref used);
            var available = Limit - keepFree - current;
            if (available <= 0) return 0;
            var take = Math.Min(maxBytes, available);
            if (Interlocked.CompareExchange(ref used, current + take, current) == current) return take;
        }
    }

    /// <summary>Takes <paramref name="bytes"/> whatever the limit: memory already held that moves to a new owner, or the shared
    /// system objects, which every connection needs and holds once.</summary>
    public void Force(long bytes) => Interlocked.Add(ref used, bytes);

    private long creditForced;

    /// <summary>What rebuilds took whatever the limit because their credit's owner was dropped unpinned (two rebuilds credited from
    /// one predecessor, or one that took its predecessor without <see cref="ConnectionIndex.GetAndPin"/>): the checks keep it 0.</summary>
    public long CreditForced => Interlocked.Read(ref creditForced);

    /// <summary><see cref="Force"/> for a rebuild's credit whose owner gave its share back (counted in <see cref="CreditForced"/>).</summary>
    public void ForceCredit(long bytes)
    {
        if (bytes <= 0) return;
        Interlocked.Add(ref creditForced, bytes);
        Force(bytes);
    }

    /// <summary>Returns <paramref name="bytes"/> to the admission queue head if one waits, otherwise directly to free budget.</summary>
    public void Release(long bytes)
    {
        if (bytes <= 0) return;
        if (Volatile.Read(ref admissionQueue) is { } queue) queue.OnRelease(bytes);
        else Interlocked.Add(ref used, -bytes);
    }

    /// <summary>Subtracts <paramref name="bytes"/> directly from <see cref="Used"/> without routing through the admission queue
    /// (called only by <see cref="IndexAdmissionQueue"/> once no waiting head can absorb them).</summary>
    internal void ReleaseDirect(long bytes)
    {
        if (bytes > 0) Interlocked.Add(ref used, -bytes);
    }
}

/// <summary>A connection's index: the server's own objects (its databases, logins, roles and other server objects) and its
/// databases, each swapped in whole as its read completes, so a search during a rebuild sees every part either as it was or as
/// it is now, and its share of the resource database's objects (<see cref="ResourceCatalog"/>), which every database shows and
/// the index holds once. Replacing or dropping a database gives back its records' share and its references to pooled texts.</summary>
internal sealed class ConnectionIndex(IndexBudget budget, ResourceCatalog? resources = null, StringPool? pool = null,
    IndexLedger? ledger = null, IndexNamesCapTracker? namesCap = null, string? connectionId = null)
{
    private readonly object gate = new();
    private Dictionary<string, DatabaseIndex> databases = new(StringComparer.Ordinal);
    private ResourceSet? resource;
    private DatabaseIndex? server;
    private DatabaseIndex? agent;
    private DatabaseIndex? ssis;
    private IndexStoreSink? sink;
    internal IndexBudget Budget => budget;
    public bool Disposed { get; private set; }
    /// <summary>Told of every read this index holds and of every unit it drops as gone (<see cref="IndexStoreSink"/>), under the
    /// index's gate so the store hears of a unit's reads in the order they were held; null while nothing is saved for the
    /// connection (no store, or no server and account established for it).</summary>
    public IndexStoreSink? Sink
    {
        get { lock (gate) return sink; }
        set
        {
            lock (gate)
            {
                if (ReferenceEquals(sink, value)) return;
                if (sink is { } prev)
                {
                    foreach (var db in databases.Values) prev.Unhold(db);
                    if (server is not null) prev.Unhold(IndexUnitKind.Server, server);
                    if (agent is not null) prev.Unhold(IndexUnitKind.Agent, agent);
                    if (ssis is not null) prev.Unhold(IndexUnitKind.Ssis, ssis);
                    if (resource is not null) prev.UnholdResource(resource.Key);
                }
                sink = value;
                if (value is not null && !Disposed)
                {
                    foreach (var db in databases.Values) value.Hold(db);
                    if (server is not null) value.Hold(IndexUnitKind.Server, server);
                    if (agent is not null) value.Hold(IndexUnitKind.Agent, agent);
                    if (ssis is not null) value.Hold(IndexUnitKind.Ssis, ssis);
                    if (resource is not null) value.HoldResource(resource.Key);
                }
            }
        }
    }

    public IReadOnlyCollection<DatabaseIndex> Databases { get { lock (gate) return [.. databases.Values]; } }
    public ResourceSet? Resource { get { lock (gate) return resource; } }
    /// <summary>The server's own objects, whose refs name no database.</summary>
    public DatabaseIndex? Server { get { lock (gate) return server; } }
    public int Objects
    {
        get
        {
            lock (gate)
                return ObjectSearchService.Total(databases.Values.Select(value => value.SearchableEntries)
                    .Append(resource?.Table.Count ?? 0).Append(server?.SearchableEntries ?? 0)
                    .Append(agent?.SearchableEntries ?? 0).Append(ssis?.SearchableEntries ?? 0));
        }
    }
    /// <summary>SQL Server Agent's objects (jobs, steps, schedules, alerts, operators, proxies, categories), read apart from the server's, whose refs name no database.</summary>
    public DatabaseIndex? Agent { get { lock (gate) return agent; } }
    /// <summary>SSIS Catalog (SSISDB) objects (folders, projects, packages, environments, parameters, variables), read apart from SSISDB's relational schema, whose refs name no database.</summary>
    public DatabaseIndex? Ssis { get { lock (gate) return ssis; } }
    /// <summary>Every database index it holds, the server's, Agent's and SSIS's included, read together (the Memory panel's Nerd metrics).</summary>
    public List<DatabaseIndex> Held
    {
        get
        {
            lock (gate)
            {
                var held = new List<DatabaseIndex>(databases.Count + 3);
                held.AddRange(databases.Values);
                if (server is not null) held.Add(server);
                if (agent is not null) held.Add(agent);
                if (ssis is not null) held.Add(ssis);
                return held;
            }
        }
    }

    private void TrackHeldLocked(IndexUnitKind kind, DatabaseIndex value)
    {
        _ = value.Stub;
        namesCap?.AddNamesStructural(value.NamesStructuralBytes);
        ledger?.Register(connectionId ?? "", IndexLedger.UnitIdOf(connectionId ?? "", Sink?.Scope, kind, value), kind, value);
        // Never enforce or evict the names cap inside Put (which runs under State.Gate in four BigQuery paths); only record overage.
        namesCap?.RecordPut();
    }

    /// <summary>Holds Agent's objects in place of those held before, as <see cref="PutServer"/>.</summary>
    public void PutAgent(DatabaseIndex value)
    {
        Action? release = null;
        lock (gate)
        {
            Unlisted(value);
            if (Disposed) { Drop(value, value.Bytes - value.Credited, wasHeld: false); release = value.TakeReadAloneRelease(); }
            else
            {
                var prev = agent;
                Settle(prev, value);
                agent = value;
                TrackHeldLocked(IndexUnitKind.Agent, value);
                if (prev is null) sink?.Hold(IndexUnitKind.Agent, value);
                else if (prev.Database != value.Database || prev.Dataset != value.Dataset)
                {
                    sink?.Unhold(IndexUnitKind.Agent, prev);
                    sink?.Hold(IndexUnitKind.Agent, value);
                }
                if (sink is not null) sink.Held(IndexUnitKind.Agent, value);
                else release = value.TakeReadAloneRelease();
            }
        }
        release?.Invoke();
    }

    /// <summary>Holds SSIS Catalog's objects in place of those held before, as <see cref="PutAgent"/>.</summary>
    public void PutSsis(DatabaseIndex value)
    {
        Action? release = null;
        lock (gate)
        {
            Unlisted(value);
            if (Disposed) { Drop(value, value.Bytes - value.Credited, wasHeld: false); release = value.TakeReadAloneRelease(); }
            else
            {
                var prev = ssis;
                Settle(prev, value);
                ssis = value;
                TrackHeldLocked(IndexUnitKind.Ssis, value);
                if (prev is null) sink?.Hold(IndexUnitKind.Ssis, value);
                else if (prev.Database != value.Database || prev.Dataset != value.Dataset)
                {
                    sink?.Unhold(IndexUnitKind.Ssis, prev);
                    sink?.Hold(IndexUnitKind.Ssis, value);
                }
                if (sink is not null) sink.Held(IndexUnitKind.Ssis, value);
                else release = value.TakeReadAloneRelease();
            }
        }
        release?.Invoke();
    }

    /// <summary>Drops SSIS Catalog's held objects when SSISDB is no longer listed on the server.</summary>
    public void ClearSsis()
    {
        lock (gate)
        {
            if (ssis is null) return;
            var old = ssis;
            ssis = null;
            sink?.Unhold(IndexUnitKind.Ssis, old);
            Drop(old, old.Bytes, wasHeld: true);
            namesCap?.Recalculate();
            sink?.Gone(IndexUnitKind.Ssis, old);
        }
    }

    /// <summary>Holds the server's objects in place of those held before, whose share goes back (or over to the new read).</summary>
    public void PutServer(DatabaseIndex value)
    {
        Action? release = null;
        lock (gate)
        {
            Unlisted(value);
            if (Disposed) { Drop(value, value.Bytes - value.Credited, wasHeld: false); release = value.TakeReadAloneRelease(); }
            else
            {
                var prev = server;
                Settle(prev, value);
                server = value;
                TrackHeldLocked(IndexUnitKind.Server, value);
                if (prev is null) sink?.Hold(IndexUnitKind.Server, value);
                else if (prev.Database != value.Database || prev.Dataset != value.Dataset)
                {
                    sink?.Unhold(IndexUnitKind.Server, prev);
                    sink?.Hold(IndexUnitKind.Server, value);
                }
                if (sink is not null) sink.Held(IndexUnitKind.Server, value);
                else release = value.TakeReadAloneRelease();
            }
        }
        release?.Invoke();
    }

    /// <summary>Gives back <paramref name="old"/>'s share, less what <paramref name="value"/>'s read took from it. When the read's
    /// credit came from an index no longer held (a listing dropped it meanwhile), the share that drop held back for the pin
    /// (<see cref="GetAndPin"/>) becomes the new read's own; only credit with no share behind it (an unpinned predecessor) is
    /// taken from the budget whatever the limit.</summary>
    private void Settle(DatabaseIndex? old, DatabaseIndex value)
    {
        // The new read already holds its own references, so texts both reads hold stay in the pool.
        var from = value.CreditFrom;
        value.Credit();
        if (old is not null && ReferenceEquals(old, from)) { Drop(old, old.Bytes - value.Credited, wasHeld: true); return; }
        if (old is not null) Drop(old, old.Bytes, wasHeld: true);
        if (value.Credited > 0) budget.ForceCredit(value.Credited - (from?.TakeHeldBack(value.Credited) ?? 0));
    }

    private long Drop(DatabaseIndex value, long bytes, bool wasHeld = false)
    {
        // A save still queued for it would keep alive memory the budget no longer counts.
        Sink?.Released(value);
        value.Credit();
        if (wasHeld)
        {
            namesCap?.RemoveNamesStructural(value.NamesStructuralBytes);
            ledger?.Unregister(value);
        }
        // A rebuild that pins it reads with its share as credit: the share stays charged until the rebuild is held or ends.
        var structuralToRelease = value.HoldBack(bytes) ? 0 : Math.Max(0, bytes);
        // Texts and structural/lookup charges go back now, or when the last lease on the dropped unit ends.
        return value.DropAndRelease(structuralToRelease, pool, budget);
    }

    /// <summary>Whether <paramref name="value"/> is what this index holds under its key (a database, the server's, Agent's or SSIS Catalog's objects).</summary>
    private bool HoldsLocked(DatabaseIndex value) =>
        !Disposed && (ReferenceEquals(server, value) || ReferenceEquals(agent, value) || ReferenceEquals(ssis, value) || databases.TryGetValue(value.Key, out var held) && ReferenceEquals(held, value));

    /// <summary>Evicts <paramref name="tier"/> of <paramref name="value"/> in place, under this index's gate and the read's, when this
    /// index still holds it (docs/search-index.md, In place, never through Put): nothing is put, so nothing is saved. Answers
    /// what it gave back now, and whether it evicted anything.</summary>
    internal (long Freed, bool Evicted) Evict(DatabaseIndex value, IndexLedgerTier tier, bool skipLeased = false, bool requireEvictable = false)
    {
        lock (gate)
        {
            if (!HoldsLocked(value)) return (0, false);
            var (freed, evicted) = value.Evict(tier, pool, budget, tier == IndexLedgerTier.Names ? namesCap : null, skipLeased, requireEvictable);
            if (evicted && tier == IndexLedgerTier.Names) namesCap?.Recalculate();
            return (freed, evicted);
        }
    }

    /// <summary>Attaches <paramref name="tiers"/> of <paramref name="loaded"/> (its own generation, loaded through the charged path) to
    /// <paramref name="value"/> when this index still holds it and its read stamp is <paramref name="stamp"/>; false otherwise (the
    /// caller abandons <paramref name="loaded"/>). Never a put, so nothing is saved.</summary>
    internal bool Attach(DatabaseIndex value, long stamp, DatabaseIndex loaded, IndexLedgerTier tiers)
    {
        lock (gate)
        {
            if (!HoldsLocked(value) || value.Stamp != stamp) return false;
            if (!value.Attach(loaded, tiers, pool, budget, namesCap)) return false;
            ledger?.Touch(value, tiers);
            namesCap?.RecordPut();
            return true;
        }
    }

    /// <summary>Attaches a loaded listing (<see cref="IndexLedgerTier.Listing"/>) to <paramref name="value"/> when still held and its
    /// read stamp is <paramref name="stamp"/>. Never a put, so nothing is saved.</summary>
    internal bool AttachListing(DatabaseIndex value, long stamp, byte[] listing)
    {
        lock (gate)
        {
            if (!HoldsLocked(value) || value.Stamp != stamp) return false;
            if (!value.AttachListing(listing)) return false;
            ledger?.Touch(value, IndexLedgerTier.Listing);
            return true;
        }
    }

    /// <summary>The read held under <paramref name="key"/>, pinned as a rebuild's predecessor in the same step (under the gate), or
    /// null: a read already dropped is never pinned, so it gives no credit. The caller unpins it (<see cref="Unpin"/>) however the
    /// rebuild ends; a drop meanwhile holds its share back for the rebuild (<see cref="DatabaseIndex.HoldBack"/>).</summary>
    public DatabaseIndex? GetAndPin(string key)
    {
        lock (gate)
        {
            var held = databases.GetValueOrDefault(key);
            held?.Pin();
            Pinned?.Invoke(held);
            return held;
        }
    }

    /// <summary>The server's own objects, pinned as <see cref="GetAndPin"/> pins a database's read.</summary>
    public DatabaseIndex? PinServer()
    {
        lock (gate)
        {
            server?.Pin();
            Pinned?.Invoke(server);
            return server;
        }
    }

    /// <summary>Agent's objects, pinned as <see cref="GetAndPin"/> pins a database's read.</summary>
    public DatabaseIndex? PinAgent()
    {
        lock (gate)
        {
            agent?.Pin();
            Pinned?.Invoke(agent);
            return agent;
        }
    }

    /// <summary>SSIS Catalog's objects, pinned as <see cref="GetAndPin"/> pins a database's read.</summary>
    public DatabaseIndex? PinSsis()
    {
        lock (gate)
        {
            ssis?.Pin();
            Pinned?.Invoke(ssis);
            return ssis;
        }
    }

    /// <summary>A check's hook: called under the gate with each predecessor a rebuild pins (null when nothing was held).</summary>
    internal Action<DatabaseIndex?>? Pinned { get; set; }

    /// <summary>A rebuild is done with its predecessor (held, given up or failed): what a drop held back for it goes back once
    /// no rebuild pins it.</summary>
    public void Unpin(DatabaseIndex? value)
    {
        if (value is null) return;
        var back = value.Unpin();
        if (back > 0) budget.Release(back);
    }

    /// <summary>A read held without its listing kept as <see cref="DatabaseIndex.Extra"/> (one that failed part way, one whose
    /// fingerprint moved, one whose batch failed to close) gives the listing's charge back before it is settled, so it is charged
    /// only what it holds.</summary>
    private void Unlisted(DatabaseIndex value)
    {
        if (value.ListingCharge > 0 && value.Extra.IsEmpty) value.GiveBack(value.ListingCharge, budget);
        value.ListingCharge = 0;
    }

    /// <summary>Releases a read that was never held and whose charge a reader took over (<see cref="DatabaseReader.Adopt"/>): its
    /// references to pooled texts and its lookup arrays go, and none of its charge, which is the reader's now.</summary>
    public void Disown(DatabaseIndex value) => Drop(value, 0);

    /// <summary>Holds <paramref name="value"/> (a reference already taken) in place of the set held before, whose reference goes back.</summary>
    public void PutResource(ResourceSet? value)
    {
        ResourceSet? drop;
        lock (gate)
        {
            // A disconnected index keeps nothing, and the same set put again gives back its second reference.
            if (Disposed || ReferenceEquals(resource, value)) drop = value;
            else
            {
                drop = resource;
                if (drop is not null) sink?.UnholdResource(drop.Key);
                resource = value;
                if (value is not null) sink?.HoldResource(value.Key);
            }
            // The set held again counts as used: the store saves it once and marks its file after that.
            if (!Disposed && value is not null) sink?.HeldResource(value);
        }
        if (drop is not null) resources?.Release(drop);
    }

    /// <summary>Tells the sink again of every fully hot unit held (the store has just started saving: <see cref="IndexStore.Opened"/>,
    /// or after a Clear/key reset/mode change), skipping slimmed/stub copies and reads <paramref name="current"/> refuses
    /// (a BigQuery dataset DDL has marked stale since it was read). Listing is outside "fully hot".</summary>
    public void Announce(Func<DatabaseIndex, bool> current)
    {
        lock (gate)
        {
            if (Disposed || sink is not { } active) return;
            // Announced, not held: a fully hot read the store loaded is saved too, since its file may be the one just replaced.
            foreach (var value in databases.Values)
                if (value.FullyHot && current(value)) active.Announced(value);
            if (server is not null && server.FullyHot && current(server)) active.Announced(IndexUnitKind.Server, server);
            if (agent is not null && agent.FullyHot && current(agent)) active.Announced(IndexUnitKind.Agent, agent);
            if (ssis is not null && ssis.FullyHot && current(ssis)) active.Announced(IndexUnitKind.Ssis, ssis);
            if (resource is not null) active.HeldResource(resource);
        }
    }

    /// <summary>Drops from memory every held unit that has a cold part or was evicted past the names cap (not <see cref="DatabaseIndex.FullyHot"/>):
    /// called on Clear, key reset, mode change and saving off (D6). Fully hot units stay. Does not delete anything from the store.</summary>
    internal List<string> DropCold()
    {
        var dropped = new List<string>();
        lock (gate)
        {
            if (Disposed) return dropped;
            foreach (var (key, value) in databases.Where(pair => !pair.Value.FullyHot).ToList())
                if (databases.Remove(key, out var old))
                {
                    sink?.Unhold(old);
                    Drop(old, old.Bytes, wasHeld: true);
                    dropped.Add(key);
                }
            if (server is not null && !server.FullyHot)
            {
                sink?.Unhold(IndexUnitKind.Server, server);
                Drop(server, server.Bytes, wasHeld: true);
                dropped.Add(server.Key);
                server = null;
            }
            if (agent is not null && !agent.FullyHot)
            {
                sink?.Unhold(IndexUnitKind.Agent, agent);
                Drop(agent, agent.Bytes, wasHeld: true);
                dropped.Add(agent.Key);
                agent = null;
            }
            if (ssis is not null && !ssis.FullyHot)
            {
                sink?.Unhold(IndexUnitKind.Ssis, ssis);
                Drop(ssis, ssis.Bytes, wasHeld: true);
                dropped.Add(ssis.Key);
                ssis = null;
            }
            if (dropped.Count > 0) namesCap?.Recalculate();
        }
        return dropped;
    }

    /// <summary>Releases a freshly built read that was never placed in the index (e.g. superseded build), returning only the net bytes it took.</summary>
    public void Abandon(DatabaseIndex value)
    {
        Drop(value, value.Bytes - value.Credited);
        value.TakeReadAloneRelease()?.Invoke();
    }

    public void Put(DatabaseIndex value)
    {
        Action? release = null;
        lock (gate)
        {
            Unlisted(value);
            if (Disposed) { Drop(value, value.Bytes - value.Credited, wasHeld: false); release = value.TakeReadAloneRelease(); }
            else
            {
                databases.Remove(value.Key, out var old);
                Settle(old, value);
                databases[value.Key] = value;
                var kind = value.Dataset is not null ? IndexUnitKind.Dataset : IndexUnitKind.Database;
                TrackHeldLocked(kind, value);
                if (old is null) sink?.Hold(value);
                else if (old.Database != value.Database || old.Dataset != value.Dataset)
                {
                    sink?.Unhold(old);
                    sink?.Hold(value);
                }
                sink?.RegisterCopy(value);
                if (!value.PendingPass2)
                {
                    if (sink is not null) sink.Held(value);
                    else release = value.TakeReadAloneRelease();
                }
            }
        }
        release?.Invoke();
    }

    /// <summary>Drops the reads <paramref name="keep"/> refuses. <paramref name="gone"/> when the source no longer has them (a
    /// listing's datasets that are gone), so what was saved of them goes too; not when they only left what this connection
    /// indexes (a project no longer starred), which another connection of the principal may still use.</summary>
    public void KeepWhere(Func<DatabaseIndex, bool> keep, bool gone)
    {
        lock (gate)
        {
            var droppedAny = false;
            foreach (var (key, value) in databases.Where(pair => !keep(pair.Value)).ToList())
                if (databases.Remove(key, out var old))
                {
                    sink?.Unhold(old);
                    Drop(old, old.Bytes, wasHeld: true);
                    droppedAny = true;
                    if (gone) sink?.Gone(old);
                }
            if (droppedAny) namesCap?.Recalculate();
        }
    }

    /// <summary>The read held under <paramref name="key"/> (<see cref="DatabaseIndex.Key"/>), or null.</summary>
    public DatabaseIndex? Get(string key)
    {
        lock (gate) return databases.GetValueOrDefault(key);
    }

    /// <summary>Drops <paramref name="value"/> (a hydrated-only dataset evicted whole): what was saved of it, if anything, stays.</summary>
    public bool Remove(DatabaseIndex value) => RemoveForEviction(value, skipLeased: false, skipPinned: false).Removed;

    /// <summary>Drops <paramref name="value"/> atomically checking <paramref name="skipLeased"/> / <paramref name="skipPinned"/>
    /// under the unit's gate, returning whether it was removed and the exact bytes freed immediately.</summary>
    internal (bool Removed, long Freed) RemoveForEviction(DatabaseIndex value, bool skipLeased, bool skipPinned)
    {
        lock (gate)
        {
            if (Disposed || !databases.TryGetValue(value.Key, out var held) || !ReferenceEquals(held, value)) return (false, 0);
            if (!value.TryClaimDrop(skipLeased, skipPinned)) return (false, 0);
            databases.Remove(value.Key);
            sink?.Unhold(value);
            var freed = Drop(value, value.Bytes, wasHeld: true);
            namesCap?.Recalculate();
            return (true, freed);
        }
    }

    /// <summary>Drops the databases a new listing no longer names, and what was saved of them.</summary>
    public void Keep(IReadOnlySet<string> names)
    {
        lock (gate)
        {
            var droppedAny = false;
            foreach (var name in databases.Keys.Where(name => !names.Contains(name)).ToList())
                if (databases.Remove(name, out var old))
                {
                    sink?.Unhold(old);
                    Drop(old, old.Bytes, wasHeld: true);
                    droppedAny = true;
                    sink?.Gone(old);
                }
            if (droppedAny) namesCap?.Recalculate();
        }
    }

    public void Dispose()
    {
        ResourceSet? old;
        lock (gate)
        {
            Disposed = true;
            foreach (var value in databases.Values) { sink?.Unhold(value); Drop(value, value.Bytes, wasHeld: true); }
            databases = new(StringComparer.Ordinal);
            if (server is not null) { sink?.Unhold(IndexUnitKind.Server, server); Drop(server, server.Bytes, wasHeld: true); }
            server = null;
            if (agent is not null) { sink?.Unhold(IndexUnitKind.Agent, agent); Drop(agent, agent.Bytes, wasHeld: true); }
            agent = null;
            if (ssis is not null) { sink?.Unhold(IndexUnitKind.Ssis, ssis); Drop(ssis, ssis.Bytes, wasHeld: true); }
            ssis = null;
            namesCap?.Recalculate();
            old = resource;
            if (old is not null) sink?.UnholdResource(old.Key);
            resource = null;
        }
        if (old is not null) resources?.Release(old);
    }
}

/// <summary>Finds a search's text in a name or a definition: literally (ordinal, with or without case, where * stands for any
/// characters and ? for one) or as a .NET regular expression under RegexOptions.NonBacktracking, whose time is linear in the
/// input whatever the pattern; Whole word keeps only matches with no identifier character (a letter, digit, _, @, # or $) on
/// either side.</summary>
internal sealed class SearchMatcher
{
    private static readonly bool[] AsciiWord = BuildAsciiWord();

    private readonly string text;
    private readonly StringComparison comparison;
    private readonly Regex? regex;
    /// <summary>Dotted whole-word wildcard matcher for qualified names: omits the outer separator on sides already anchored by a literal dot.</summary>
    private readonly Regex? qualifiedRegex;
    private readonly int qualifiedLeftTrim;
    private readonly int qualifiedRightTrim;
    private readonly bool wholeWord;
    /// <summary>Whether the regex is a Whole word pattern wrapped in one separator on each side, run over padded input.</summary>
    private readonly bool bounded;
    // Each search owns its matcher. Reuse the boundary buffer across its names and definitions.
    private char[] boundedInput = [];
    /// <summary>For a plain search, the longest run of its text without a dot or wildcard: a name the search can match with a
    /// dot must contain it, which spares building the qualified name of every object that cannot.</summary>
    private readonly string hint;
    /// <summary>Direct UTF-8 byte needle for literal searches (exact UTF-8 bytes when Ordinal, ASCII-lowercased when OrdinalIgnoreCase).</summary>
    private readonly byte[]? utf8Needle;
    /// <summary>When true, <see cref="utf8Needle"/> is exact only on pure-ASCII UTF-8 inputs (an ASCII letter in the needle has a non-ASCII case partner).</summary>
    private readonly bool utf8AsciiOnly;
    private readonly int utf8Anchor1;
    private readonly int utf8Anchor2;
    private readonly byte utf8FirstLow;
    private readonly byte utf8FirstUp;
    private readonly bool utf8FirstAlpha;

    /// <summary>Whether the matcher requires a padded boundary buffer (<see cref="Prepare(ReadOnlySpan{char}, Span{char})"/>).</summary>
    internal bool NeedsBounded => bounded;
    internal string PatternText => text;
    internal bool CaseSensitive => comparison == StringComparison.Ordinal;
    internal bool WholeWord => wholeWord;
    internal bool IsRegex => regex is not null && !plain;
    /// <summary>Whether this matcher can scan UTF-8 bytes directly without UTF-16 transcoding (for pure-ASCII or any UTF-8 input).</summary>
    internal bool CanMatchUtf8(bool isPureAscii) => utf8Needle is not null && (!utf8AsciiOnly || isPureAscii);
    private readonly bool plain;

    private SearchMatcher(string text, bool caseSensitive, bool wholeWord, Regex? regex, bool plain, bool bounded = false, Regex? qualifiedRegex = null, int qualifiedLeftTrim = 0, int qualifiedRightTrim = 0)
    {
        this.text = text;
        this.plain = plain;
        hint = plain ? text.Split(['.', '*', '?']).MaxBy(part => part.Length) ?? "" : "";
        comparison = caseSensitive ? StringComparison.Ordinal : StringComparison.OrdinalIgnoreCase;
        this.wholeWord = wholeWord;
        this.regex = regex;
        this.bounded = bounded;
        this.qualifiedRegex = qualifiedRegex;
        this.qualifiedLeftTrim = qualifiedLeftTrim;
        this.qualifiedRightTrim = qualifiedRightTrim;
        if (regex is null && text.Length > 0)
        {
            if (caseSensitive)
            {
                var buf = new byte[Encoding.UTF8.GetMaxByteCount(text.Length)];
                if (Utf8.FromUtf16(text, buf, out _, out var written, replaceInvalidSequences: false) == OperationStatus.Done)
                    utf8Needle = buf.AsSpan(0, written).ToArray();
            }
            else
            {
                var allAscii = true;
                var hasNonAsciiPartner = false;
                for (var i = 0; i < text.Length; i++)
                {
                    var c = text[i];
                    if (c >= 0x80) { allAscii = false; break; }
                    if (ColdSearchPreFilter.HasNonAsciiCasePartner(c, regex: false)) hasNonAsciiPartner = true;
                }
                if (allAscii)
                {
                    var lower = new byte[text.Length];
                    for (var i = 0; i < text.Length; i++)
                    {
                        var b = (byte)text[i];
                        lower[i] = b is >= (byte)'A' and <= (byte)'Z' ? (byte)(b | 0x20) : b;
                    }
                    utf8Needle = lower;
                    utf8AsciiOnly = hasNonAsciiPartner;
                    (utf8FirstLow, utf8FirstUp) = CasePair(lower[0]);
                    utf8FirstAlpha = (uint)(lower[0] - 'a') <= ('z' - 'a');
                    if (lower.Length >= 2) (utf8Anchor1, utf8Anchor2) = PickAnchors(lower);
                }
            }
        }
    }

    /// <summary>The matcher, or the reason the pattern cannot be one (a syntax error, or a construct NonBacktracking lacks).</summary>
    public static (SearchMatcher? Matcher, string? Problem) Create(string text, bool caseSensitive, bool wholeWord, bool regex, TimeSpan timeout)
    {
        var options = RegexOptions.NonBacktracking | RegexOptions.CultureInvariant | RegexOptions.Multiline | (caseSensitive ? RegexOptions.None : RegexOptions.IgnoreCase);
        if (!regex)
        {
            var literal = wholeWord ? text : text.Trim('*');
            if (!wholeWord && literal.Length == 0 && text.Length > 0)
            {
                // All-star wildcard (*, **): matches any non-empty name or line, matching Whole Word's * behaviour.
                return (new SearchMatcher(text, caseSensitive, false, new Regex(".+", options, timeout), true), null);
            }
            if (literal.IndexOfAny(['*', '?']) < 0) return (new SearchMatcher(literal, caseSensitive, wholeWord, null, true), null);
            var pattern = Wildcard(literal);
            Regex? qualified = null;
            var leftTrim = 0;
            var rightTrim = 0;
            if (wholeWord)
            {
                // Only stars can match nothing. Whole Word requires a nonempty match.
                if (literal.All(c => c == '*')) pattern = @"[\p{L}\p{Nd}_@#$]+";
                var basePattern = pattern;
                pattern = Separator + basePattern + Separator;
                if (HasNonDot(literal) && (literal.StartsWith('.') || literal.EndsWith('.')))
                {
                    leftTrim = literal.StartsWith('.') ? 0 : 1;
                    rightTrim = literal.EndsWith('.') ? 0 : 1;
                    try { qualified = new Regex((leftTrim == 1 ? Separator : "") + basePattern + (rightTrim == 1 ? Separator : ""), options, timeout); }
                    catch (NotSupportedException) { return (null, "The wildcard pattern is too complex. Try a shorter pattern."); }
                }
            }
            try { return (new SearchMatcher(literal, caseSensitive, wholeWord, new Regex(pattern, options, timeout), true, wholeWord, qualified, leftTrim, rightTrim), null); }
            catch (NotSupportedException) { return (null, "The wildcard pattern is too complex. Try a shorter pattern."); }
        }
        Regex own;
        try { own = new Regex(text, options, timeout); }
        catch (ArgumentException error) { return (null, Problem(error)); }
        catch (NotSupportedException) { return (null, "Regular expressions here cannot use lookarounds, backreferences, atomic groups or conditionals."); }
        // Checking each first match's neighbours would miss a longer whole-word match from the same start (Order.*?Id in
        // OrderIdArchiveId), so the separators go in the pattern. The pattern was checked alone above, so its offsets in any
        // error are the user's and the group cannot close early. \A, \z and \Z (and ^ or $ under (?-m)) cannot hold after a
        // consumed separator, and a (?x) comment can swallow the group's end: those keep the neighbour check.
        if (wholeWord && !TextAnchored(text))
        {
            try { return (new SearchMatcher(text, caseSensitive, wholeWord, new Regex(Separator + "(?:" + text + ")" + Separator, options, timeout), false, true), null); }
            catch (ArgumentException) { }
            catch (NotSupportedException) { }
        }
        return (new SearchMatcher(text, caseSensitive, wholeWord, own, false), null);
    }

    /// <summary>One character that is not an identifier character, compared exactly whatever the case option.</summary>
    private const string Separator = @"(?-i:[^\p{L}\p{Nd}_@#$])";

    /// <summary>Whether a pattern can name the ends of the whole input rather than of a line: \A, \z, \Z or \G, or an inline
    /// option that turns Multiline off, after which ^ and $ do. A false positive only keeps the neighbour check.</summary>
    internal static bool TextAnchored(string pattern)
    {
        for (var at = 0; at + 1 < pattern.Length; at++)
        {
            if (pattern[at] == '(' && pattern[at + 1] == '?')
            {
                var off = false;
                for (var option = at + 2; option < pattern.Length && pattern[option] is 'i' or 'm' or 'n' or 's' or 'x' or '-'; option++)
                {
                    if (pattern[option] == '-') off = true;
                    else if (off && pattern[option] == 'm') return true;
                }
                continue;
            }
            if (pattern[at] != '\\') continue;
            if (pattern[at + 1] is 'A' or 'z' or 'Z' or 'G') return true;
            at++;
        }
        return false;
    }

    /// <summary>A plain search's wildcards as a pattern: * any characters on one line (as few as reach the rest), ? one character,
    /// everything else literal. A search matches anywhere in a name, so a plain search trims its outer *s first; under Whole word
    /// they are kept, and match the rest of the identifier (Cust* finds Customer).</summary>
    internal static string Wildcard(string text)
    {
        var pattern = new System.Text.StringBuilder(text.Length + 16);
        for (var at = 0; at < text.Length; at++)
        {
            var value = text[at];
            if (value == '?') pattern.Append('.');
            else if (value != '*') pattern.Append(Regex.Escape(value.ToString()));
            else
            {
                var first = at;
                while (at + 1 < text.Length && text[at + 1] == '*') at++;
                pattern.Append(first == 0 || at == text.Length - 1 ?"[\\p{L}\\p{Nd}_@#$]*" : ".*?");
            }
        }
        return pattern.ToString();
    }

    private static string Problem(ArgumentException error) =>
        error is RegexParseException parse ? "The regular expression is not valid at offset " + parse.Offset + ": " + Describe(parse.Error) + "."
        : error.Message.Contains("NonBacktracking", StringComparison.Ordinal) ? "Regular expressions here cannot use lookarounds, backreferences, atomic groups or conditionals."
        : "The regular expression is not valid.";

    private static string Describe(RegexParseError error) => error switch
    {
        RegexParseError.InsufficientClosingParentheses => "a group is not closed",
        RegexParseError.InsufficientOpeningParentheses => "a ) has no (",
        RegexParseError.UnterminatedBracket => "a [ is not closed",
        RegexParseError.QuantifierAfterNothing => "a quantifier follows nothing",
        RegexParseError.NestedQuantifiersNotParenthesized => "quantifiers are nested",
        RegexParseError.UnescapedEndingBackslash => "it ends with a \\",
        _ => "unexpected " + error
    };

    /// <summary>Whether a plain search's longest literal run is in the object's qualified name or its database (always, for a
    /// regular expression). The run has no dot, so it lies within one part: the parts are tested without building the name.</summary>
    public bool Might(ObjectTable table, int at, string? database) =>
        hint.Length == 0 || Has(table.Name(at)) || Has(table.Schema(at)) || Has(table.ParentSchema(at)) || Has(table.ParentName(at)) || Has(database);

    private bool Has(string? value) => value is not null && value.Contains(hint, comparison);

    /// <summary>Whether a plain search's longest literal run is in any of the given name parts or database.</summary>
    public bool MightParts(string? name, string? schema, string? parentSchema, string? parentName, string? database) =>
        hint.Length == 0 || Has(name) || Has(schema) || Has(parentSchema) || Has(parentName) || Has(database);

    /// <summary>The first match at or after <paramref name="start"/>.</summary>
    public bool Find(ReadOnlySpan<char> value, int start, out int index, out int length) =>
        FindPrepared(Prepare(value), start, out index, out length);

    /// <summary>The first match at or after <paramref name="start"/>, using <paramref name="scratch"/> for Whole Word padding when needed.</summary>
    internal bool Find(ReadOnlySpan<char> value, int start, Span<char> scratch, out int index, out int length) =>
        FindPrepared(Prepare(value, scratch), start, out index, out length);

    /// <summary>Matches a plain dotted search against a dot-wrapped qualified name (".db.schema.name."). Under Whole Word, a leading
    /// or trailing literal dot already anchors that edge to a part boundary, so adjacent part characters outside the dot do not
    /// reject ".Sales" or "dbo.".</summary>
    internal bool FindQualified(ReadOnlySpan<char> value, int start, out int index, out int length) =>
        FindQualifiedCore(value, start, default, useScratch: false, out index, out length);

    internal bool FindQualified(ReadOnlySpan<char> value, int start, Span<char> scratch, out int index, out int length) =>
        FindQualifiedCore(value, start, scratch, useScratch: true, out index, out length);

    private static bool HasNonDot(string value)
    {
        for (var i = 0; i < value.Length; i++) if (value[i] != '.') return true;
        return false;
    }

    private bool FindQualifiedCore(ReadOnlySpan<char> value, int start, Span<char> scratch, bool useScratch, out int index, out int length)
    {
        if (!plain || !wholeWord || !HasNonDot(text) || (!text.StartsWith('.') && !text.EndsWith('.')))
            return useScratch ? Find(value, start, scratch, out index, out length) : Find(value, start, out index, out length);
        if (qualifiedRegex is not null)
        {
            var prepared = useScratch ? Prepare(value, scratch) : Prepare(value);
            var trimTotal = qualifiedLeftTrim + qualifiedRightTrim;
            var pos = start + (1 - qualifiedLeftTrim);
            while (pos <= prepared.Length - 2 + (1 - qualifiedRightTrim))
            {
                var matches = qualifiedRegex.EnumerateMatches(prepared, pos);
                if (!matches.MoveNext()) break;
                var rawIndex = matches.Current.Index;
                var rawLength = matches.Current.Length;
                // Padded coordinates shift the original string by +1; left separator consumes 1 char before the match when present.
                var mappedIndex = rawIndex + qualifiedLeftTrim - 1;
                var mappedLength = rawLength - trimTotal;
                if (mappedLength > 0 && mappedIndex >= start && mappedIndex + mappedLength <= value.Length)
                {
                    (index, length) = (mappedIndex, mappedLength);
                    return true;
                }
                pos = rawIndex + 1;
            }
            (index, length) = (-1, 0);
            return false;
        }
        var checkLeft = !text.StartsWith('.');
        var checkRight = !text.EndsWith('.');
        while (start <= value.Length)
        {
            var at = text.Length == 0 ? -1 : value[start..].IndexOf(text, comparison);
            if (at < 0) break;
            (index, length) = (start + at, text.Length);
            if (length > 0 && (!checkLeft || index == 0 || !Word(value[index - 1])) && (!checkRight || index + length >= value.Length || !Word(value[index + length])))
                return true;
            start = index + 1;
        }
        (index, length) = (-1, 0);
        return false;
    }

    /// <summary>Whole-word patterns consume one separator on each side. Pad the true ends with line breaks, which keep ^ and $
    /// true there, so the same pattern works at any offset. The span is valid until the next Prepare on this query's matcher.</summary>
    internal ReadOnlySpan<char> Prepare(ReadOnlySpan<char> value)
    {
        if (!bounded) return value;
        var size = value.Length + 2;
        if (boundedInput.Length < size) boundedInput = new char[Math.Max(size, boundedInput.Length * 2)];
        var padded = boundedInput.AsSpan(0, size);
        padded[0] = padded[^1] = '\n';
        value.CopyTo(padded[1..]);
        return padded;
    }

    /// <summary>Like <see cref="Prepare(ReadOnlySpan{char})"/>, but writes the padded input into <paramref name="scratch"/>
    /// (taken from a cold scan's 8 MiB scratch) so <c>boundedInput</c> is never grown beside it.</summary>
    internal ReadOnlySpan<char> Prepare(ReadOnlySpan<char> value, Span<char> scratch)
    {
        if (!bounded) return value;
        var size = value.Length + 2;
        if (scratch.Length < size) return Prepare(value);
        var padded = scratch[..size];
        padded[0] = padded[^1] = '\n';
        value.CopyTo(padded[1..]);
        return padded;
    }

    internal bool FindPrepared(ReadOnlySpan<char> value, int start, out int index, out int length)
    {
        if (bounded)
        {
            // In padded coordinates the preceding separator starts at the original match index. A regex can match nothing
            // between two separators, which Whole word does not count: look again from the next character.
            while (start <= value.Length - 2)
            {
                var matches = regex!.EnumerateMatches(value, start);
                if (!matches.MoveNext()) break;
                (index, length) = (matches.Current.Index, matches.Current.Length - 2);
                if (length > 0) return true;
                start = index + 1;
            }
            (index, length) = (-1, 0);
            return false;
        }
        while (start <= value.Length)
        {
            if (regex is not null)
            {
                // The first match at or after start, as Match(string, start) finds it (anchors and boundaries see the whole text).
                var matches = regex.EnumerateMatches(value, start);
                if (!matches.MoveNext()) break;
                (index, length) = (matches.Current.Index, matches.Current.Length);
            }
            else
            {
                var at = text.Length == 0 ? -1 : value[start..].IndexOf(text, comparison);
                if (at < 0) break;
                (index, length) = (start + at, text.Length);
            }
            if (!wholeWord || Bounded(value, index, length)) return true;
            start = index + 1;
        }
        (index, length) = (-1, 0);
        return false;
    }

    private static bool Bounded(ReadOnlySpan<char> value, int index, int length) =>
        length > 0 && (index == 0 || !Word(value[index - 1])) && (index + length >= value.Length || !Word(value[index + length]));

    internal static bool Word(char value) => char.IsLetterOrDigit(value) || value is '_' or '@' or '#' or '$';

    private static bool[] BuildAsciiWord()
    {
        var table = new bool[128];
        for (var b = 0; b < 128; b++) table[b] = Word((char)b);
        return table;
    }

    /// <summary>Direct UTF-8 byte-level literal match at or after <paramref name="byteStart"/> on well-formed UTF-8 bytes
    /// (zero UTF-16 transcoding). Returns the exact byte offset of the first match and the matched UTF-16 char length.</summary>
    internal bool FindUtf8(ReadOnlySpan<byte> utf8, int byteStart, out int byteIndex, out int charLength)
    {
        if (utf8Needle is not { Length: > 0 } needle || (uint)byteStart > (uint)utf8.Length)
        {
            (byteIndex, charLength) = (-1, 0);
            return false;
        }
        if (comparison == StringComparison.Ordinal)
        {
            var pos = byteStart;
            while (pos <= utf8.Length - needle.Length)
            {
                var at = utf8[pos..].IndexOf(needle);
                if (at < 0) break;
                var candidate = pos + at;
                if (!wholeWord || BoundedUtf8(utf8, candidate, needle.Length))
                {
                    byteIndex = candidate;
                    charLength = text.Length;
                    return true;
                }
                pos = candidate + 1;
            }
            (byteIndex, charLength) = (-1, 0);
            return false;
        }
        if (needle.Length == 1)
        {
            var pos = byteStart;
            while (pos < utf8.Length)
            {
                var remaining = utf8[pos..];
                var at = utf8FirstAlpha ? remaining.IndexOfAny(utf8FirstLow, utf8FirstUp) : remaining.IndexOf(utf8FirstLow);
                if (at < 0) break;
                var candidate = pos + at;
                if (!wholeWord || BoundedUtf8(utf8, candidate, 1))
                {
                    byteIndex = candidate;
                    charLength = 1;
                    return true;
                }
                pos = candidate + 1;
            }
            (byteIndex, charLength) = (-1, 0);
            return false;
        }
        var found = FindAsciiIgnoreCaseUtf8(utf8, byteStart, needle, utf8Anchor1, utf8Anchor2, wholeWord);
        if (found >= 0)
        {
            byteIndex = found;
            charLength = text.Length;
            return true;
        }
        (byteIndex, charLength) = (-1, 0);
        return false;
    }

    [MethodImpl(MethodImplOptions.AggressiveOptimization)]
    private static int FindAsciiIgnoreCaseUtf8(ReadOnlySpan<byte> haystack, int start, byte[] needleLower, int anchor1, int anchor2, bool wholeWord)
    {
        var needleLen = needleLower.Length;
        var limit = haystack.Length - needleLen;
        var pos = start;
        if (pos > limit) return -1;

        var b1 = needleLower[anchor1];
        var b2 = needleLower[anchor2];
        var isAlpha1 = (uint)(b1 - 'a') <= ('z' - 'a');
        var isAlpha2 = (uint)(b2 - 'a') <= ('z' - 'a');
        ref var hayRef = ref MemoryMarshal.GetReference(haystack);

        if (Vector256.IsHardwareAccelerated && limit - pos + 1 >= Vector256<byte>.Count)
        {
            var vMask = Vector256.Create((byte)0x20);
            var vB1 = Vector256.Create(b1);
            var vB2 = Vector256.Create(b2);
            var vecLimit = limit - Vector256<byte>.Count + 1;
            while (pos <= vecLimit)
            {
                var chunk1 = Vector256.LoadUnsafe(ref Unsafe.Add(ref hayRef, pos + anchor1));
                var eq1 = isAlpha1 ? Vector256.Equals(chunk1 | vMask, vB1) : Vector256.Equals(chunk1, vB1);
                var chunk2 = Vector256.LoadUnsafe(ref Unsafe.Add(ref hayRef, pos + anchor2));
                var eq2 = isAlpha2 ? Vector256.Equals(chunk2 | vMask, vB2) : Vector256.Equals(chunk2, vB2);
                var mask = (eq1 & eq2).ExtractMostSignificantBits();
                while (mask != 0)
                {
                    var bit = BitOperations.TrailingZeroCount(mask);
                    var candidate = pos + bit;
                    if (MatchesAsciiIgnoreCaseAt(ref hayRef, candidate, needleLower) && (!wholeWord || BoundedUtf8(haystack, candidate, needleLen)))
                        return candidate;
                    mask &= mask - 1;
                }
                pos += Vector256<byte>.Count;
            }
        }
        if (Vector128.IsHardwareAccelerated && limit - pos + 1 >= Vector128<byte>.Count)
        {
            var vMask = Vector128.Create((byte)0x20);
            var vB1 = Vector128.Create(b1);
            var vB2 = Vector128.Create(b2);
            var vecLimit = limit - Vector128<byte>.Count + 1;
            while (pos <= vecLimit)
            {
                var chunk1 = Vector128.LoadUnsafe(ref Unsafe.Add(ref hayRef, pos + anchor1));
                var eq1 = isAlpha1 ? Vector128.Equals(chunk1 | vMask, vB1) : Vector128.Equals(chunk1, vB1);
                var chunk2 = Vector128.LoadUnsafe(ref Unsafe.Add(ref hayRef, pos + anchor2));
                var eq2 = isAlpha2 ? Vector128.Equals(chunk2 | vMask, vB2) : Vector128.Equals(chunk2, vB2);
                var mask = (eq1 & eq2).ExtractMostSignificantBits();
                while (mask != 0)
                {
                    var bit = BitOperations.TrailingZeroCount(mask);
                    var candidate = pos + bit;
                    if (MatchesAsciiIgnoreCaseAt(ref hayRef, candidate, needleLower) && (!wholeWord || BoundedUtf8(haystack, candidate, needleLen)))
                        return candidate;
                    mask &= mask - 1;
                }
                pos += Vector128<byte>.Count;
            }
        }

        var (a1Low, a1Up) = CasePair(b1);
        while (pos <= limit)
        {
            var remaining = haystack.Slice(pos + anchor1, limit - pos + 1);
            var hit = isAlpha1 ? remaining.IndexOfAny(a1Low, a1Up) : remaining.IndexOf(a1Low);
            if (hit < 0) return -1;
            var candidate = pos + hit;
            if (MatchesAsciiIgnoreCaseAt(ref hayRef, candidate, needleLower) && (!wholeWord || BoundedUtf8(haystack, candidate, needleLen)))
                return candidate;
            pos = candidate + 1;
        }
        return -1;
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private static bool MatchesAsciiIgnoreCaseAt(ref byte hayRef, int pos, byte[] needleLower)
    {
        for (var i = 0; i < needleLower.Length; i++)
        {
            var nb = needleLower[i];
            var hb = Unsafe.Add(ref hayRef, pos + i);
            if ((uint)(nb - 'a') <= ('z' - 'a'))
            {
                if ((hb | 0x20) != nb) return false;
            }
            else if (hb != nb)
            {
                return false;
            }
        }
        return true;
    }

    /// <summary>Word-boundary check on well-formed UTF-8 bytes matching <see cref="Bounded(ReadOnlySpan{char}, int, int)"/>:
    /// supplementary code points (UTF-16 surrogate pairs) are never word chars because <see cref="char.IsLetterOrDigit(char)"/>
    /// returns false for surrogates.</summary>
    private static bool BoundedUtf8(ReadOnlySpan<byte> utf8, int byteIndex, int byteLength)
    {
        if (byteLength <= 0) return false;
        if (byteIndex > 0)
        {
            var prev = utf8[byteIndex - 1];
            if (prev < 0x80)
            {
                if (AsciiWord[prev]) return false;
            }
            else if (Rune.DecodeLastFromUtf8(utf8[..byteIndex], out var prevRune, out _) == OperationStatus.Done && prevRune.Value <= 0xFFFF && Word((char)prevRune.Value))
            {
                return false;
            }
        }
        var end = byteIndex + byteLength;
        if (end < utf8.Length)
        {
            var next = utf8[end];
            if (next < 0x80)
            {
                if (AsciiWord[next]) return false;
            }
            else if (Rune.DecodeFromUtf8(utf8[end..], out var nextRune, out _) == OperationStatus.Done && nextRune.Value <= 0xFFFF && Word((char)nextRune.Value))
            {
                return false;
            }
        }
        return true;
    }

    private static (byte Lower, byte Upper) CasePair(byte b)
    {
        if (b is >= (byte)'A' and <= (byte)'Z') return ((byte)(b | 0x20), b);
        if (b is >= (byte)'a' and <= (byte)'z') return (b, (byte)(b & ~0x20));
        return (b, b);
    }

    private static (int First, int Second) PickAnchors(byte[] needleLower)
    {
        static int FrequencyRank(byte b) => b switch
        {
            (byte)'e' or (byte)'t' or (byte)'a' or (byte)'o' or (byte)'i' or (byte)'n' or (byte)'s' or (byte)'r' or (byte)' ' or (byte)'_' => 3,
            (byte)'l' or (byte)'d' or (byte)'c' or (byte)'u' or (byte)'m' or (byte)'p' or (byte)'f' or (byte)'g' or (byte)'h' => 2,
            (byte)'b' or (byte)'y' or (byte)'w' or (byte)'v' or (byte)'k' => 1,
            _ => 0
        };
        var best1 = 0;
        var rank1 = FrequencyRank(needleLower[0]);
        for (var i = 1; i < needleLower.Length; i++)
        {
            var r = FrequencyRank(needleLower[i]);
            if (r < rank1) { rank1 = r; best1 = i; }
        }
        var best2 = best1 == needleLower.Length - 1 ? 0 : needleLower.Length - 1;
        var rank2 = FrequencyRank(needleLower[best2]);
        for (var i = 0; i < needleLower.Length; i++)
        {
            if (i == best1) continue;
            var r = FrequencyRank(needleLower[i]);
            if (r < rank2) { rank2 = r; best2 = i; }
        }
        return (best1, best2);
    }
}

/// <summary>A process-wide sequence that orders reads and build outcomes for the lookup; the wall clock can step back.</summary>
internal static class IndexClock
{
    private static long now;

    public static long Next() => Interlocked.Increment(ref now);
}

/// <summary>What a search asks: its text and options, where to look, and how many hits to answer. Fuzzy adds approximate name
/// matches (<see cref="FuzzyName"/>) below the exact ones; it never applies to a regular expression or to definitions.</summary>
internal sealed record SearchQuery(string Text, bool CaseSensitive, bool WholeWord, bool Regex, bool Names, bool Definitions, IReadOnlySet<string>? Kinds, string? Database, int Limit,
    bool Fuzzy = false, string? Project = null, string? Dataset = null, bool IgnoreDeclaration = true)
{
    /// <summary>The BigQuery kinds split by subtype, each a filter of its own (src/shared/explorer/search.ts bigQuerySearchTypes): a plain
    /// kind keeps only its shapes without one of these subtypes.</summary>
    public static readonly string[] Variants = ["bqTable:snapshot", "bqTable:clone", "bqRoutine:procedure", "bqRoutine:tableValued"];

    /// <summary>Whether the search's kinds keep objects of <paramref name="shape"/>: its kind:subtype variant when it has one, else its kind.</summary>
    public bool Keeps(ObjectShapes.Shape shape)
    {
        if (Kinds is null) return true;
        var variant = shape.Subtype is null ? null : shape.Kind + ":" + shape.Subtype;
        return variant is not null && Array.IndexOf(Variants, variant) >= 0 ? Kinds.Contains(variant) : Kinds.Contains(shape.Kind);
    }
}

/// <summary>Per-unit state captured by the hot phase of <see cref="IndexSearch.Run"/> for a subsequent cold scan:
/// the unit's pinned generation, read stamp, which tiers were hot-searched (none if the 5 s hot budget never reached it),
/// and how many entries were hot-scanned if the hot budget expired partway through this unit (-1 when complete).</summary>
internal sealed record HotScannedUnit(IndexUnitKind Kind, DatabaseIndex Unit, long PinnedGeneration, long Stamp, IndexLedgerTier HotSearched, int HotScannedEntries, bool HotDefinitionsScanned = false);

/// <summary>Hot-phase output handed to the cold scan engine (and D15 non-tab surfaces).</summary>
internal sealed class HotSearchReport
{
    public List<HotScannedUnit> Units { get; } = [];
    /// <summary>Internal keys of hot rows actually sent (up to Limit) whose unit has cold definitions that may patch them.</summary>
    public HashSet<(string UnitKey, long Stamp, int Entry)> SentHotKeys { get; } = [];
    /// <summary>Identity keys of every emitted row so no two rows share a <c>serverHitKey</c>.</summary>
    public HashSet<string> SeenHitKeys { get; } = new(StringComparer.Ordinal);
    /// <summary>Relevant items on disk ("objects", "columns", or "definitions") when any in-scope cold tier exists.</summary>
    public string? OnDiskKind { get; set; }
    public bool BudgetExpired { get; set; }
}

/// <summary>Searches a connection's index. Names rank first (an exact name, then one that starts with the text, then any, then
/// under Fuzzy Match the approximate ones: every word found but apart, within edits, then by sound, each by fewest edits),
/// definition matches after them; within each, user objects before system ones, then by database, schema and name. The
/// resource database's objects are searched once, as master's (or the database the search names); the server's own objects
/// (which name no database) only by a search of the whole server.</summary>
internal static class IndexSearch
{
    /// <summary>The characters a scan unpacks before it checks its budget and Stop, however few objects that took: a few
    /// milliseconds of unpacking.</summary>
    internal const int CheckChars = 1 << 20;

    /// <summary>A hit as the scan finds it, before its result is built: its rank, the object and where its name matched (From is
    /// -1 when only its definition did, whose first match it then carries). The scan keeps at most the candidate cap of these;
    /// labels are built only for the kept ones, and results (match counts, previews, dates) only for the best `limit`.</summary>
    private readonly record struct Candidate(int Rank, int Score, string? Database, ObjectTable Table, int At, int From, int Length, bool Approximate, int DefinitionAt, int DefinitionLength,
        BigQueryFacts? Facts = null, int SourceIndex = -1);

    /// <summary>Stable per-connection hit identity matching the renderer's <c>hitKey</c> (and per-server <c>serverHitKey</c>).</summary>
    internal static string HitIdentityKey(ObjectSearchHit hit)
    {
        var o = hit.Object;
        var p = o.Parent;
        return string.Join("\u0000",
            o.Kind,
            o.Database ?? "\u0001",
            o.Schema ?? "\u0001",
            o.Name ?? "\u0001",
            p is null ? "\u0001" : p.Kind,
            p?.Schema ?? "\u0001",
            p?.Name ?? "\u0001",
            o.SsisFolder ?? "\u0001",
            o.SsisProject ?? "\u0001",
            o.Project ?? "\u0001",
            o.Dataset ?? "\u0001",
            o.Table ?? "\u0001",
            hit.Folder,
            hit.Subtype ?? "\u0001");
    }

    private static bool QueryAllowsDetailChildren(SearchQuery query)
    {
        if (query.Kinds is null) return true;
        foreach (var kind in query.Kinds)
            if (IndexTiers.DetailChild(kind)) return true;
        return false;
    }

    private static bool QueryAllowsColumnsOnly(SearchQuery query)
    {
        if (query.Kinds is null || query.Kinds.Count == 0) return false;
        foreach (var kind in query.Kinds)
            if (kind is not ("column" or "bqColumn")) return false;
        return true;
    }

    private static bool QueryAllowsColumns(SearchQuery query) =>
        query.Kinds is null || query.Kinds.Contains("column") || query.Kinds.Contains("bqColumn");

    /// <summary>Builds the fuzzy matcher for <paramref name="query"/>, or null for regex, non-name, or wildcard (* / ?) queries
    /// (wildcards keep their ordering and anchoring instead of falling through to bag-of-words fuzzy matching).</summary>
    internal static FuzzyName? CreateFuzzy(SearchQuery query) =>
        query.Fuzzy && query.Names && !query.Regex && query.Text.IndexOfAny(['*', '?']) < 0
            ? FuzzyName.Create(query.Text, query.WholeWord, query.CaseSensitive)
            : null;

    public static ObjectSearchResult Run(ConnectionIndex index, SearchQuery query, SearchMatcher matcher, ObjectIndexLimits limits, ObjectIndexStatus status, CancellationToken token,
        IndexLedger? ledger = null, Action<DatabaseIndex, IndexTierLease>? onLease = null, HotSearchReport? report = null, bool stampPatchKeys = false)
    {
        var watch = Stopwatch.StartNew();
        // The candidates, worst first: past the cap a better hit takes the worst one's place, so approximate or definition hits
        // scanned early never push out an exact one scanned later. Every other hit past the cap is only counted.
        var found = new PriorityQueue<Candidate, (int Rank, int Score, bool System)>(Comparer<(int Rank, int Score, bool System)>.Create((a, b) => b.CompareTo(a)));
        var fuzzy = CreateFuzzy(query);
        var total = 0;
        var scanned = 0;
        var partial = false;
        var dotted = query.Text.Contains('.');
        // Long definitions are packed: each is unpacked into this search's own buffers as it is read.
        var scratch = new PackedText.Scratch();
        var databases = index.Databases.OrderBy(value => value.Database, StringComparer.OrdinalIgnoreCase).ThenBy(value => value.Dataset ?? "", StringComparer.OrdinalIgnoreCase).ToList();
        var wanted = IndexLedgerTier.Names | IndexLedgerTier.Children | (query.Definitions ? IndexLedgerTier.Definitions : IndexLedgerTier.None);
        var sources = new List<(string? Database, ObjectTable Table, BigQueryFacts? Facts, IndexUnitKind Kind, DatabaseIndex? Unit, ResourceSet? Resource, long PinnedGen, IndexLedgerTier LeaseHot)>();
        var stubOnlyUnits = new List<(IndexUnitKind Kind, DatabaseIndex Unit, long PinnedGen)>();
        var leases = new List<IndexTierLease>();
        try
        {
            void AddUnit(string? database, IndexUnitKind kind, DatabaseIndex unit)
            {
                var pinnedGen = unit.Generation;
                var lease = unit.Lease(wanted);
                if (lease.Hot == IndexLedgerTier.None)
                {
                    try { onLease?.Invoke(unit, lease); }
                    finally { lease.Dispose(); }
                    stubOnlyUnits.Add((kind, unit, pinnedGen));
                    return;
                }
                if (lease.Table.Count == 0)
                {
                    try { onLease?.Invoke(unit, lease); }
                    finally { lease.Dispose(); }
                    return;
                }
                leases.Add(lease);
                onLease?.Invoke(unit, lease);
                sources.Add((database, lease.Table, lease.Facts, kind, unit, null, pinnedGen, lease.Hot));
            }
            if (query.Database is null && index.Server is { } server) AddUnit(null, IndexUnitKind.Server, server);
            if (query.Database is null && index.Agent is { } agent) AddUnit(null, IndexUnitKind.Agent, agent);
            if (query.Database is null && index.Ssis is { } ssis) AddUnit(null, IndexUnitKind.Ssis, ssis);
            // A BigQuery search narrowed to a project or dataset keeps only its reads (a dataset's leaves out the project's own entry).
            foreach (var value in databases)
            {
                if ((query.Database is null || string.Equals(value.Database, query.Database, StringComparison.Ordinal))
                    && (query.Project is null || string.Equals(value.Database, query.Project, StringComparison.Ordinal))
                    && (query.Dataset is null || string.Equals(value.Dataset, query.Dataset, StringComparison.Ordinal)))
                    AddUnit(value.Database, value.Dataset is null ? IndexUnitKind.Database : IndexUnitKind.Dataset, value);
            }
            if (index.Resource is { } resource)
                sources.Add((query.Database ?? databases.FirstOrDefault(value => value.Database == "master")?.Database ?? databases.FirstOrDefault()?.Database ?? "master", resource.Table, null, IndexUnitKind.Resource, null, resource, -1, IndexLedgerTier.All));

            var sourceReached = new int[sources.Count];
            Array.Fill(sourceReached, 0);
            var budgetExpired = false;
            for (var sourceIndex = 0; sourceIndex < sources.Count; sourceIndex++)
            {
                var (name, table, facts, _, unit, _, _, _) = sources[sourceIndex];
                if (unit is not null)
                {
                    var touched = IndexLedgerTier.Names
                        | ((query.Names || query.Definitions) && !table.ChildrenCold && table.Count > table.NamesCount ? IndexLedgerTier.Children : IndexLedgerTier.None)
                        | (query.Definitions && !table.DefinitionsCold && unit.Modules > 0 ? IndexLedgerTier.Definitions : IndexLedgerTier.None);
                    unit.Recency.Touch(touched, ledger?.NextTick() ?? IndexClock.Next());
                }
                // Which of the table's shapes the search's kinds keep, worked out once per table rather than once per object.
                var kept = query.Kinds is null ? null : table.Shapes.Select(query.Keeps).ToArray();
                for (var at = 0; at < table.Count; at++)
                {
                    // The budget and Stop are checked by objects scanned, not hits found: a search with few hits still reads every
                    // definition, and a superseded search must not keep scanning on the thread pool. Unpacking is the slow part of a
                    // definition search, so a run of long packed definitions is checked sooner than every 64 objects.
                    if ((++scanned & 63) == 0 || scratch.Unpacked >= CheckChars)
                    {
                        scratch.Unpacked = 0;
                        token.ThrowIfCancellationRequested();
                        if (watch.Elapsed > limits.SearchBudget)
                        {
                            partial = true;
                            budgetExpired = true;
                            sourceReached[sourceIndex] = at;
                            goto done;
                        }
                    }
                    if (kept is not null && !kept[table.ShapeOf(at)]) continue;
                    if (!Match(name, table, at, query, matcher, fuzzy, dotted, scratch, out var candidate)) continue;
                    candidate = candidate with { Facts = facts ?? candidate.Facts, SourceIndex = sourceIndex };
                    total++;
                    var key = (candidate.Rank, candidate.Score, table.System(at));
                    if (found.Count < limits.Candidates) found.Enqueue(candidate, key);
                    else
                    {
                        partial = true;
                        if (found.TryPeek(out _, out var worst) && key.CompareTo(worst) < 0) found.DequeueEnqueue(candidate, key);
                    }
                }
                sourceReached[sourceIndex] = -1; // Completed this source within hot budget.
            }
        done:
            IndexLedgerTier[]? hotSearchedBySource = null;
            bool[]? hotDefsScannedBySource = null;
            if (report is not null)
            {
                hotSearchedBySource = new IndexLedgerTier[sources.Count];
                hotDefsScannedBySource = new bool[sources.Count];
                report.BudgetExpired = budgetExpired;
                var allowsDetailChildren = QueryAllowsDetailChildren(query);
                var hasColdObjects = false;
                var hasColdColumns = false;
                var hasColdDefinitions = false;
                void CheckOnDisk(DatabaseIndex unit, IndexLedgerTier hotSearched)
                {
                    if (unit.DiskCopy != IndexDiskCopy.Saved || unit.Generation <= 0) return;
                    var stub = unit.Stub;
                    if (stub.Objects == 0 || !stub.Holds(query.Kinds)) return;
                    if (query.Names && (hotSearched & IndexLedgerTier.Names) == 0) hasColdObjects = true;
                    if (query.Names && allowsDetailChildren && stub.HasDetailChildren && !stub.ChildrenLeftOut && (hotSearched & IndexLedgerTier.Children) == 0)
                    {
                        if (QueryAllowsColumns(query)) hasColdColumns = true;
                        else hasColdObjects = true;
                    }
                    if (query.Definitions && stub.HasDefinitions && !stub.DefinitionsLeftOut && (hotSearched & IndexLedgerTier.Definitions) == 0)
                        hasColdDefinitions = true;
                }
                for (var sourceIndex = 0; sourceIndex < sources.Count; sourceIndex++)
                {
                    var (_, table, _, kind, unit, _, pinnedGen, leaseHot) = sources[sourceIndex];
                    if (unit is null) continue;
                    var reached = sourceReached[sourceIndex];
                    var hotDefsPresent = query.Definitions && (leaseHot & IndexLedgerTier.Definitions) != 0 && !table.DefinitionsCold;
                    var hotSearched = IndexLedgerTier.None;
                    if (reached == -1)
                    {
                        hotSearched = IndexLedgerTier.Names
                            | ((leaseHot & IndexLedgerTier.Children) != 0 && !table.ChildrenCold ? IndexLedgerTier.Children : IndexLedgerTier.None)
                            | (hotDefsPresent ? IndexLedgerTier.Definitions : IndexLedgerTier.None);
                    }
                    else if (reached > 0)
                    {
                        // Partially scanned before 5 s hot budget expired: Names/Children entries < reached were hot-scanned.
                        hotSearched = (reached >= table.NamesCount ? IndexLedgerTier.Names : IndexLedgerTier.None);
                    }
                    var hotDefsScanned = hotDefsPresent && reached != 0;
                    hotSearchedBySource[sourceIndex] = hotSearched;
                    hotDefsScannedBySource[sourceIndex] = hotDefsScanned;
                    report.Units.Add(new(kind, unit, pinnedGen, unit.Stamp, hotSearched, reached, hotDefsScanned));
                    CheckOnDisk(unit, hotSearched);
                }
                foreach (var (kind, unit, pinnedGen) in stubOnlyUnits)
                {
                    report.Units.Add(new(kind, unit, pinnedGen, unit.Stamp, IndexLedgerTier.None, 0));
                    CheckOnDisk(unit, IndexLedgerTier.None);
                }
                if (hasColdObjects) report.OnDiskKind = QueryAllowsColumnsOnly(query) ? "columns" : "objects";
                else if (hasColdColumns) report.OnDiskKind = "columns";
                else if (hasColdDefinitions) report.OnDiskKind = "definitions";
            }

            var best = found.UnorderedItems.Select(value => (Candidate: value.Element, Label: value.Element.Table.Label(value.Element.At)))
                .OrderBy(value => value.Candidate.Rank).ThenBy(value => value.Candidate.Score).ThenBy(value => value.Candidate.Table.System(value.Candidate.At))
                .ThenBy(value => value.Candidate.Database ?? "", StringComparer.OrdinalIgnoreCase)
                .ThenBy(value => value.Label, StringComparer.OrdinalIgnoreCase).ThenBy(value => value.Label, StringComparer.Ordinal)
                .Take(query.Limit);
            // Counting a hit's definition matches can read its whole definition up to MatchesCounted times, so the budget and Stop
            // bound this work too: past the budget the hits left are built only from what the scan found. Only a search the budget
            // actually left out makes the result partial: a hit with nothing left to search is as complete late as early.
            var hits = new List<ObjectSearchHit>(Math.Min(query.Limit, found.Count));
            var late = watch.Elapsed > limits.SearchBudget;
            var stopped = false;
            var sink = index.Sink;
            HashSet<int>? usedSources = null;
            foreach (var (candidate, label) in best)
            {
                token.ThrowIfCancellationRequested();
                late = late || watch.Elapsed > limits.SearchBudget;
                var hit = Build(candidate, label, query, matcher, limits, watch, token, scratch, ref late, ref stopped);
                if (report is not null && candidate.SourceIndex >= 0)
                {
                    var (_, _, _, _, unit, _, _, _) = sources[candidate.SourceIndex];
                    var defsSearchedHot = (hotSearchedBySource is not null && hotSearchedBySource[candidate.SourceIndex].HasFlag(IndexLedgerTier.Definitions))
                        || (hotDefsScannedBySource is not null && hotDefsScannedBySource[candidate.SourceIndex]);
                    if (unit is not null && stampPatchKeys && query.Definitions && !defsSearchedHot
                        && unit.Stub.HasDefinitions && !unit.Stub.DefinitionsLeftOut && unit.DiskCopy == IndexDiskCopy.Saved && unit.Generation > 0)
                    {
                        var patchKey = new SearchHitKey(unit.Key, unit.Stamp, candidate.At);
                        hit = hit with { PatchKey = patchKey };
                        report.SentHotKeys.Add((unit.Key, unit.Stamp, candidate.At));
                    }
                    report.SeenHitKeys.Add(HitIdentityKey(hit));
                }
                hits.Add(hit);
                if (sink is not null && candidate.SourceIndex >= 0 && (usedSources ??= []).Add(candidate.SourceIndex))
                {
                    var (_, _, _, kind, unit, res, _, _) = sources[candidate.SourceIndex];
                    if (res is not null) sink.UsedResource(res.Key);
                    else if (unit is not null) sink.Used(kind, unit.Database, unit.Dataset);
                }
            }
            return new(hits, total, partial || stopped, watch.ElapsedMilliseconds, status, OnDisk: report?.OnDiskKind);
        }
        finally
        {
            foreach (var lease in leases) lease.Dispose();
        }
    }

    /// <summary>The rank of a hit only its definition matched.</summary>
    internal const int DefinitionRank = 6;

    /// <summary>Matches an object's name parts with the hot phase's whole rule (<see cref="SearchMatcher"/>, dotted label, and
    /// <see cref="FuzzyName.Match"/>). Used by the cold scan both to rank cold Names/Children hits and to test whether a cold
    /// definition hit's owner already matched in the hot phase.</summary>
    internal static bool MatchNameParts(string? database, string name, string? schema, string? parentSchema, string? parentName, string label,
        SearchQuery query, SearchMatcher matcher, FuzzyName? fuzzy, bool dotted, Span<char> scratch,
        out int rank, out int score, out int from, out int span, out bool approximate)
    {
        rank = DefinitionRank;
        score = 0;
        from = -1;
        span = 0;
        approximate = false;
        if (!query.Names) return false;
        var offset = label.Length - name.Length;
        if (matcher.Find(name, 0, scratch, out var index, out var length))
        {
            (from, span) = (offset + index, length);
            rank = length == name.Length ? 0 : index == 0 ? 1 : 2;
        }
        else if (query.Regex && offset > 0)
        {
            if (matcher.Find(label, 0, scratch, out index, out length)) (from, span, rank) = (index, length, 2);
        }
        else if (dotted && matcher.MightParts(name, schema, parentSchema, parentName, database))
        {
            var prefix = database is null ? 1 : database.Length + 2;
            var qualified = database is null ? "." + label + "." : "." + database + "." + label + ".";
            if (matcher.FindQualified(qualified, 0, scratch, out index, out length))
            {
                var start = Math.Clamp(index - prefix, 0, label.Length);
                var end = Math.Clamp(index + length - prefix, 0, label.Length);
                (from, span) = (start, end - start);
                rank = end == start ? 2 : start == 0 && end == label.Length ? 0 : start == 0 ? 1 : 2;
            }
        }
        if (from < 0 && fuzzy is not null && fuzzy.Match(name, database, schema, parentSchema, parentName, out var tier, out var cost, out var word, out var width))
        {
            (from, span) = (offset + word, width);
            (rank, score, approximate) = (3 + (int)tier, cost, true);
        }
        return from >= 0;
    }

    /// <summary>Whether <paramref name="item"/> is a hit, with its rank and name range. Builds nothing for a name that matches
    /// without a dot; a definition is searched here only when the name did not match (the rank needs it), and a name hit's
    /// definition match waits for <see cref="Build"/>.</summary>
    private static bool Match(string? database, ObjectTable table, int at, SearchQuery query, SearchMatcher matcher, FuzzyName? fuzzy, bool dotted, PackedText.Scratch scratch,
        out Candidate candidate)
    {
        var rank = DefinitionRank;
        var score = 0;
        var approximate = false;
        var from = -1;
        var span = 0;
        if (query.Names)
        {
            var name = table.Name(at);
            var offset = table.LabelLength(at) - name.Length;
            if (matcher.Find(name, 0, out var index, out var length))
            {
                (from, span) = (offset + index, length);
                rank = length == name.Length ? 0 : index == 0 ? 1 : 2;
            }
            else if (query.Regex && offset > 0)
            {
                if (matcher.Find(table.Label(at), 0, out index, out length)) (from, span, rank) = (index, length, 2);
            }
            else if (dotted && matcher.Might(table, at, database))
            {
                // A plain search with a dot matches the qualified name between dots, so a dot marks where a part starts or
                // ends: .Sales finds the schema Sales and everything in it, Sales. too, and AppData.dbo.Orders the table in
                // that database. Only the label's part of the match is marked.
                var label = table.Label(at);
                var prefix = database is null ? 1 : database.Length + 2;
                if (matcher.FindQualified(database is null ? "." + label + "." : "." + database + "." + label + ".", 0, out index, out length))
                {
                    var start = Math.Clamp(index - prefix, 0, label.Length);
                    var end = Math.Clamp(index + length - prefix, 0, label.Length);
                    (from, span) = (start, end - start);
                    rank = end == start ? 2 : start == 0 && end == label.Length ? 0 : start == 0 ? 1 : 2;
                }
            }
            if (from < 0 && fuzzy is not null)
            {
                if (fuzzy.Match(name, database, table.Schema(at), table.ParentSchema(at), table.ParentName(at), out var tier, out var cost, out var word, out var width))
                {
                    (from, span) = (offset + word, width);
                    (rank, score, approximate) = (3 + (int)tier, cost, true);
                }
            }
        }
        var definitionAt = -1;
        var definitionLength = 0;
        if (from < 0 && !(query.Definitions && table.StoredDefinition(at) is { } stored
            && FindDefinition(stored, matcher, scratch, query.IgnoreDeclaration && ModuleDeclaration.IsModuleKind(table.Kind(at)), out definitionAt, out definitionLength)))
        {
            candidate = default;
            return false;
        }
        candidate = new(rank, score, database, table, at, from, span, approximate, definitionAt, definitionLength);
        return true;
    }

    /// <summary>Whether a match at <c>[index, index + length)</c> lies strictly inside a declaration skip span <c>[skipStart, skipEnd)</c>.
    /// Requiring <c>index &lt; skipEnd</c> guarantees advancing to <paramref name="skipEnd"/> always moves strictly forward, even for zero-length regex matches.</summary>
    internal static bool IsInsideSpan(int index, int length, int skipStart, int skipEnd) =>
        skipEnd > skipStart && index >= skipStart && index < skipEnd && index + length <= skipEnd;

    /// <summary>Finds the first match in a stored definition, using the direct UTF-8 byte fast-path on packed definitions
    /// for ASCII/ordinal literal queries to skip UTF-8 to UTF-16 transcoding. When <paramref name="ignoreDeclaration"/> is true,
    /// the module header is parsed lazily only if a match is found.</summary>
    internal static bool FindDefinition(object stored, SearchMatcher matcher, PackedText.Scratch scratch, bool ignoreDeclaration, out int index, out int length)
    {
        if (stored is PackedText packed && matcher.CanMatchUtf8(packed.Length == packed.ByteLength))
        {
            var utf8 = packed.UnpackUtf8(scratch);
            if (!matcher.FindUtf8(utf8, 0, out var byteIndex, out length))
            {
                index = -1;
                return false;
            }
            index = packed.Length == packed.ByteLength ? byteIndex : Encoding.UTF8.GetCharCount(utf8[..byteIndex]);
            if (!ignoreDeclaration) return true;
            // Lazy header parse: transcodes already-unpacked UTF-8 once without re-decompressing zstd or double-counting scratch.Unpacked.
            var decoded = packed.DecodeUtf8(utf8, scratch);
            if (!ModuleDeclaration.TryFindNameSpan(decoded, out var skipStart, out var skipEnd))
                return true;
            while (IsInsideSpan(index, length, skipStart, skipEnd))
            {
                var next = index + Math.Max(1, length);
                if (next > decoded.Length || !matcher.Find(decoded, next, out index, out length))
                    return false;
            }
            return true;
        }
        var text = DefinitionText.Read(stored, scratch);
        var prepared = matcher.Prepare(text);
        if (!matcher.FindPrepared(prepared, 0, out index, out length)) return false;
        if (ignoreDeclaration && ModuleDeclaration.TryFindNameSpan(text, out var nameStart, out var nameEnd))
        {
            while (IsInsideSpan(index, length, nameStart, nameEnd))
            {
                var next = index + Math.Max(1, length);
                if (next > text.Length || !matcher.FindPrepared(prepared, next, out index, out length))
                    return false;
            }
        }
        return true;
    }

    /// <summary>The result of a hit the search answers: its definition's match count and preview, its ref and its date. Once the
    /// search is <paramref name="late"/> (past its budget, which the count also checks) the definition is searched no further: a
    /// definition hit shows the match the scan found, its count only what was counted (marked Uncounted), and a name hit shows no
    /// definition match. <paramref name="stopped"/> is set only when lateness left out a search that would otherwise have run.</summary>
    private static ObjectSearchHit Build(Candidate hit, string label, SearchQuery query, SearchMatcher matcher, ObjectIndexLimits limits, Stopwatch watch, CancellationToken token,
        PackedText.Scratch scratch, ref bool late, ref bool stopped)
    {
        var (table, at) = (hit.Table, hit.At);
        DefinitionMatch? definition = null;
        var (first, size) = (hit.DefinitionAt, hit.DefinitionLength);
        var stored = query.Definitions ? table.StoredDefinition(at) : null;
        var text = stored is not null && !(first < 0 && late) ? DefinitionText.Read(stored, scratch) : default;
        var input = matcher.Prepare(text);
        var ignoreDecl = query.IgnoreDeclaration && stored is not null && ModuleDeclaration.IsModuleKind(table.Kind(at));
        var skipStart = 0;
        var skipEnd = 0;
        var hasSkip = false;
        var checkedSkip = false;
        if (query.Definitions && stored is not null && first < 0 && late) stopped = true;
        else if (query.Definitions && stored is not null)
        {
            var matched = first >= 0;
            if (!matched)
            {
                matched = matcher.FindPrepared(input, 0, out first, out size);
                if (matched && ignoreDecl)
                {
                    checkedSkip = true;
                    hasSkip = ModuleDeclaration.TryFindNameSpan(text, out skipStart, out skipEnd);
                    while (matched && hasSkip && IsInsideSpan(first, size, skipStart, skipEnd))
                    {
                        var advance = first + Math.Max(1, size);
                        matched = advance <= text.Length && matcher.FindPrepared(input, advance, out first, out size);
                    }
                }
            }
            if (matched)
            {
                if (ignoreDecl && !checkedSkip)
                {
                    checkedSkip = true;
                    hasSkip = ModuleDeclaration.TryFindNameSpan(text, out skipStart, out skipEnd);
                }
                var count = 1;
                var next = first + Math.Max(1, size);
                while (!late && count < limits.MatchesCounted && next <= text.Length && matcher.FindPrepared(input, next, out var again, out var width))
                {
                    if (hasSkip && IsInsideSpan(again, width, skipStart, skipEnd))
                    {
                        next = again + Math.Max(1, width);
                        continue;
                    }
                    count++;
                    next = again + Math.Max(1, width);
                    token.ThrowIfCancellationRequested();
                    late = watch.Elapsed > limits.SearchBudget;
                }
                // The loop ended on the budget alone, with more of the definition left to search: the count is only a lower bound. (From
                // the definition's very end only an empty regular expression match could follow, which is not worth a partial answer.)
                var uncounted = late && count < limits.MatchesCounted && next < text.Length;
                stopped |= uncounted;
                definition = Preview(text, first, size, count, limits.PreviewChars, table.DefinitionCut(at)) with { Uncounted = uncounted ? true : null };
            }
        }
        var parent = table.Parent(at);
        var via = table.Via(at);
        var modified = table.Modified(at)?.ToString("yyyy-MM-ddTHH:mm:ss", System.Globalization.CultureInfo.InvariantCulture);
        int[]? range = hit.From < 0 ? null : [hit.From, hit.Length];
        var kind = table.Kind(at);
        if (BigQueryFacts.IsBigQuery(kind))
            return new(BigQueryFacts.RefOf(table, at, hit.Database!), table.Folder(at), label, range, modified, definition, table.Subtype(at), parent < 0 ? null : table.Folder(parent),
                Approximate: hit.Approximate ? true : null, Type: kind == "bqColumn" ? table.Typed(at)?.TypeName : null, Shards: hit.Facts?.Shards(at));
        if (kind.StartsWith("ssis", StringComparison.Ordinal))
        {
            var ssisRef = kind switch
            {
                "ssisFolder" => new ObjectRefDto(kind, Name: table.Name(at)),
                "ssisProject" or "ssisEnvironment" => new ObjectRefDto(kind, Name: table.Name(at), SsisFolder: table.Schema(at)),
                "ssisPackage" => new ObjectRefDto(kind, Name: table.Name(at), SsisFolder: parent >= 0 ? table.Schema(parent) : null, SsisProject: parent >= 0 ? table.Name(parent) : null),
                "ssisParameter" => new ObjectRefDto(kind, Schema: table.Schema(at), Name: table.Name(at), SsisFolder: parent >= 0 ? table.Schema(parent) : null, SsisProject: parent >= 0 ? table.Name(parent) : null),
                "ssisEnvironmentVariable" => new ObjectRefDto(kind, Schema: parent >= 0 ? table.Name(parent) : null, Name: table.Name(at), SsisFolder: parent >= 0 ? table.Schema(parent) : null),
                _ => new ObjectRefDto(kind, Name: table.Name(at))
            };
            return new(ssisRef, table.Folder(at), label, range, modified, definition, table.Subtype(at), parent < 0 ? null : table.Folder(parent), Approximate: hit.Approximate ? true : null);
        }
        var value = new ObjectRefDto(kind, hit.Database, table.Schema(at), table.Name(at),
            parent >= 0 && table.Schema(parent) is { } parentSchema ? new ParentRefDto(table.Kind(parent), parentSchema, table.Name(parent)) : null);
        return new(value, table.Folder(at), label, range, modified,
            definition, table.Subtype(at), parent < 0 ? null : table.Folder(parent), via >= 0 ? new ViaRefDto(table.Schema(via)!, table.Name(via), table.Folder(via)) : null, hit.Approximate ? true : null);
    }

    /// <summary>The match's line (1-based) and column, and up to <paramref name="chars"/> characters of that line around it.</summary>
    internal static DefinitionMatch Preview(ReadOnlySpan<char> text, int index, int length, int count, int chars, bool cut)
    {
        var line = 1;
        line += text[..index].Count('\n');
        var start = index == 0 ? 0 : text[..index].LastIndexOf('\n') + 1;
        var end = text[index..].IndexOf('\n');
        end = end < 0 ? text.Length : index + end;
        if (end > start && text[end - 1] == '\r') end--;
        // A match that spans lines shows up to its own line's end.
        var shown = Math.Min(length, Math.Max(0, end - index));
        var from = Math.Max(start, Math.Min(index - (chars - shown) / 3, end - chars));
        var to = Math.Min(end, Math.Max(from + chars, index + shown));
        if (to - from > chars) to = from + chars;
        from = Math.Max(start, from);
        var preview = new string(text[from..to]).Replace('\t', ' ');
        var highlightStart = Math.Clamp(index, from, to);
        var highlightEnd = Math.Clamp(index + shown, highlightStart, to);
        return new(line, index - start + 1, preview, [highlightStart - from, highlightEnd - highlightStart], from > start, to < end, count, cut);
    }
}

/// <summary>A read's saved slot version, shared with the reads built on it (<see cref="DatabaseIndex.BuiltOn"/>); -1: none.</summary>
internal sealed class SavedVersion
{
    private int value = -1;
    private volatile bool pass1Saved;
    public int Value { get => Volatile.Read(ref value); set => Volatile.Write(ref this.value, value); }
    public bool Pass1Saved { get => pass1Saved; set => pass1Saved = value; }
}
