using System.Globalization;
using System.Text.RegularExpressions;
using Google.Apis.Bigquery.v2.Data;

namespace Varia.Backend.Search;

/// <summary>What the index reads from BigQuery (BigQueryService implements it with free REST calls through the principal's limiter).</summary>
internal interface IBigQueryIndexSource
{
    /// <summary>The connection's billing project; throws NOT_CONNECTED.</summary>
    string BillingProject(string connectionId);
    /// <summary>The connection's verified principal (its identity pin), which names whose saved index a dataset's file is; null
    /// when there is none, and nothing is then saved.</summary>
    string? Principal(string connectionId) => null;
    /// <summary>Whether BigQuery is refusing the connection's principal for its rate right now (the build's progress says so).</summary>
    bool Throttled(string connectionId) => false;
    /// <summary>Every accessible project via projects.list, sorted ordinally and capped at <paramref name="maxProjects"/>.</summary>
    Task<BigQueryProjectDiscovery> AccessibleProjectsAsync(string connectionId, int maxProjects, CancellationToken token);
    Task<BigQueryDatasetList> DatasetsAsync(string connectionId, string project, CancellationToken token);
    Task<BigQueryListing> ObjectsAsync(string connectionId, string project, string dataset, CancellationToken token);
    Task<Table> TableAsync(string connectionId, string project, string dataset, string table, CancellationToken token);
    Task<Routine> RoutineAsync(string connectionId, string project, string dataset, string routine, CancellationToken token);
    /// <summary>The billed bulk path's rows for one project's location (<see cref="BigQueryBulkSql"/>), a dataset at a time in name order,
    /// under the cap. Leaving early cancels its jobs; a failed job throws as a job's failure does.</summary>
    IAsyncEnumerable<BigQueryBulkDataset> BulkAsync(string connectionId, string project, string location, bool definitions, long? cap, BigQueryBulkBudget budget,
        Func<string, string, bool> wanted, CancellationToken token);
    /// <summary>A failed read as a RequestException with BigQuery's code and a sentence that names no object.</summary>
    Exception Map(Exception error, string project, string? permission, CancellationToken token);
}

/// <summary>The accessible projects projects.list returned, deduplicated and sorted ordinally; Cut when more than
/// <see cref="BigQueryIndexLimits.MaxProjects"/> existed.</summary>
internal sealed record BigQueryProjectDiscovery(List<string> Projects, bool Cut);
/// <summary>A project's datasets, each one's location as datasets.list gives it (the bulk path's regions); Cut when the listing
/// stopped at <see cref="BigQueryIndexLimits.ListPages"/>.</summary>
internal sealed record BigQueryDatasetList(List<string> Datasets, bool Cut, IReadOnlyDictionary<string, string>? Locations = null);
/// <summary>A dataset's objects as tables.list, routines.list and models.list give them; Cut when a listing stopped at its page cap.</summary>
internal sealed record BigQueryListing(List<TableList.TablesData> Tables, List<Routine> Routines, List<Model> Models, bool Cut);

/// <summary>The BigQuery index's own bounds (objectSearchLimits.bigQuery in src/shared/explorer/search.ts).</summary>
internal static class BigQueryIndexLimits
{
    /// <summary>Pages one listing reads (1,000 items each) before it stops and the dataset is marked TOO_LARGE with what it read.</summary>
    public const int ListPages = 500;
    /// <summary>Datasets listed at once in pass 1 (each lists its tables, routines and models one after another).</summary>
    public const int Datasets = 32;
    /// <summary>tables.get and routines.get calls one build keeps in flight in pass 2: enough for the principal's limiter, which paces
    /// each method at BigQuery's per-user rate, to be the ceiling.</summary>
    public const int Details = 64;
    /// <summary>Columns, nested fields included, one table keeps; the rest are left out and the table counts as cut.</summary>
    public const int Columns = 10_000;
    /// <summary>The longest column or object description, layout text, or routine signature kept.</summary>
    public const int FactChars = 1024;
    /// <summary>The default number of accessible projects projects.list discovery keeps in one build.</summary>
    public const int MaxProjects = 500;
    /// <summary>The upper bound for the configurable accessible projects cap.</summary>
    public const int MaxProjectsCap = 5000;
    /// <summary>Projects whose datasets are listed concurrently in wave 2.</summary>
    public const int Projects = 16;
    /// <summary>Datasets whose listing goes past its first page (1,000 items) at once, across every build: what a listing read is
    /// outside the index's budget until the dataset is held.</summary>
    public const int LargeListings = 4;
    /// <summary>Objects whose details the datasets in pass 2 may read at once (a larger dataset reads alone): details are outside
    /// the index's budget until their dataset is held.</summary>
    public const int DetailObjects = 4096;
    /// <summary>The most starred projects one build or estimate accepts (matches BigQueryLimits.StarredProjects).</summary>
    public const int StarredProjects = 200;
}

/// <summary>
/// Admits datasets to pass 2 by how many objects they read: together at most <c>permits</c>, or one dataset alone when it reads
/// more. First come, first admitted, so a large dataset is never passed over by smaller ones.
/// </summary>
internal sealed class BigQueryDetailAdmission(int permits)
{
    private readonly object gate = new();
    private readonly LinkedList<(int Count, TaskCompletionSource Ready)> waiting = new();
    private int used;
    private int active;

    /// <summary>Objects and datasets admitted now (the checks read them).</summary>
    public (int Used, int Active) Admitted { get { lock (gate) return (used, active); } }

    /// <summary>Waits until the dataset's <paramref name="count"/> objects may be read; disposing the result lets others in.</summary>
    public async Task<IDisposable> EnterAsync(int count, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        LinkedListNode<(int Count, TaskCompletionSource Ready)> node;
        lock (gate)
        {
            if (waiting.Count == 0 && Fits(count))
            {
                used += count;
                active++;
                return new Ticket(this, count);
            }
            node = waiting.AddLast((count, new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)));
        }
        using (token.Register(() =>
        {
            lock (gate)
            {
                if (node.List is null) return;
                waiting.Remove(node);
                node.Value.Ready.TrySetCanceled(token);
                GrantLocked();
            }
        }))
            await node.Value.Ready.Task;
        return new Ticket(this, count);
    }

    bool Fits(int count) => active == 0 || used + count <= permits;

    void GrantLocked()
    {
        while (waiting.First is { } first && Fits(first.Value.Count))
        {
            waiting.RemoveFirst();
            used += first.Value.Count;
            active++;
            first.Value.Ready.TrySetResult();
        }
    }

    void Leave(int count)
    {
        lock (gate)
        {
            used -= count;
            active--;
            GrantLocked();
        }
    }

    sealed class Ticket(BigQueryDetailAdmission owner, int count) : IDisposable
    {
        private int done;
        public void Dispose() { if (Interlocked.Exchange(ref done, 1) == 0) owner.Leave(count); }
    }
}

/// <summary>A BigQuery build's explorer.index.progress EVENT: <c>Growing</c> while projects still being listed may add datasets to
/// the total, <c>Throttled</c> while BigQuery refuses the principal for its rate; both are left out when false. <c>SavedAt</c>
/// (UTC): when the oldest dataset loaded from the saved index that the build has not checked yet was read.</summary>
internal sealed record BigQueryIndexProgress(int Done, int Total, int Objects, string Phase,
    [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)] bool? Growing = null,
    [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)] bool? Throttled = null,
    [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)] string? SavedAt = null,
    [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)] bool? Full = null)
{
    public string Type => "explorer.index.progress";
}

/// <summary>A date-sharded group or one object as pass 1 lists it, with what pass 2 (or an earlier read) knows of it.</summary>
/// <c>Unconfirmed</c> / <c>PutBack</c>: carried onto the fact slot even when <c>Detail</c> is null (e.g. a new object whose fresh
/// details <c>Hold</c> put back to null for memory, so Pass 1 waits for room instead of re-detailing on every check).
internal sealed record BigQueryEntry(string Kind, string Folder, string? Subtype, string Name, long Created, long? Modified,
    Varia.Backend.BigQueryShardsDto? Shards = null, BigQueryDetail? Detail = null, bool Unconfirmed = false, bool PutBack = false);

/// <summary>A column or nested field: its path (address.city), whether it is a STRUCT, its type text, whether it may be NULL, and its description.</summary>
internal sealed record BigQueryColumn(string Path, bool Record, string Type, bool Nullable, string? Description);

/// <summary>What pass 2 read of an object: a clone's subtype, its last change, its view or routine text, columns, size and layout.</summary>
/// <c>Bulk</c>: read by the billed bulk path, which has no size, layout, signature or last change, so no later build reuses it.
/// <c>Carried</c>: an earlier read's details that were not whole, held only until pass 2 reads the object again; never reused either.
/// <c>Stale</c>: carried from an object created or changed since (the same name, another generation): dropped, not kept, when
/// pass 2 cannot read the object or its new details do not fit.
/// <c>TextLeftOut</c>: carried from a read that left the object's text out for memory, which the read holding it still counts.
/// <c>Created</c>: creation time returned by the get (distinguishes re-created objects in newer-wins merges).
/// <c>DetailFetch</c>: fetch number taken from the store's counter before the get ran (0 for store-less pre-configure or unlisted).
/// <c>Unconfirmed</c>: kept carried detail after a failed/throttled get, or put back by <c>Hold</c>; excluded from <c>AllWhole</c> and digest matches.
/// <c>PutBack</c>: <c>Hold</c> kept an older held detail after a successful get because the fresh one did not fit; waits for free room.
/// <c>Expires</c>: expiration time returned by the get (0 for none), in memory only: never saved, compared or digested; it keeps a
/// short-lived table's detail out of the index (<see cref="BigQueryEntries.ShortLived"/>).
internal sealed record BigQueryDetail(string? Subtype, long? Modified, string? Definition, IReadOnlyList<BigQueryColumn> Columns, long? Rows = null, long? Bytes = null,
    string? Partitioning = null, string? Clustering = null, string? Signature = null, bool ColumnsCut = false, bool DefinitionCut = false, bool Bulk = false, bool Carried = false,
    bool Stale = false, bool TextLeftOut = false, string? Description = null, long Created = 0, long DetailFetch = 0, bool Unconfirmed = false, bool PutBack = false,
    bool RequirePartitionFilter = false, BigQueryMetadata? Metadata = null, long Expires = 0);

/// <summary>An object's facts beside its entry, as a reader sees them: when it was created (what a refresh compares), whether pass 2
/// read it, and what it read. Held packed in <see cref="BigQueryFacts"/>; this is the view <see cref="BigQueryFacts.Of"/> answers.</summary>
/// <c>Whole</c>: the read kept all pass 2 gave (its text was not left out for memory, <c>TextLeftOut</c>), so a later build may reuse it.
/// <c>Listed</c>: the listing's last change to the millisecond (routines and models), which the index's dates keep only to the second.
/// <c>Stale</c>: its details are carried from an earlier generation of the object (<see cref="BigQueryDetail.Stale"/>).
/// <c>Unconfirmed</c>, <c>PutBack</c>, <c>Digest</c> and <c>DetailFetch</c>: held and saved for the tiering lanes that set them
/// (docs/search-index.md); nothing sets them yet. A table's description is not a fact: it is the Children tier's
/// (<see cref="BigQueryFacts.Description"/>).
internal readonly record struct BigQueryObjectFacts(long Created, bool Detailed, long? Rows = null, long? Bytes = null, string? Partitioning = null, string? Clustering = null, string? Signature = null,
    bool Whole = true, bool ColumnsCut = false, long? Listed = null, bool Stale = false, bool TextLeftOut = false, bool Unconfirmed = false, bool PutBack = false, ulong Digest = 0,
    long DetailFetch = 0, [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingDefault)] bool RequirePartitionFilter = false);

/// <summary>A <see cref="BigQueryFactSlot"/>'s flags (widened to <see cref="ushort"/> inside the slot's existing trailing padding, keeping <c>sizeof == 64</c>).</summary>
[Flags]
internal enum BigQueryFactFlags : ushort
{
    None = 0,
    /// <summary>The entry is an object with facts (the dataset's own entry has none).</summary>
    Present = 1,
    Detailed = 2,
    Whole = 4,
    ColumnsCut = 8,
    Stale = 16,
    TextLeftOut = 32,
    Unconfirmed = 64,
    PutBack = 128,
    /// <summary>BigQuery table has <c>requirePartitionFilter: true</c>.</summary>
    RequirePartitionFilter = 256
}

/// <summary>One Names entry's facts, packed: 64 bytes and no references the collector follows. Rows, bytes and listed are -1 for
/// none; partitioning, clustering and signature are ids into the table's texts (-1 for none), pooled as names.</summary>
[System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
internal struct BigQueryFactSlot : IEquatable<BigQueryFactSlot>
{
    public long Created, Rows, Bytes, Listed;
    public ulong Digest;
    public long DetailFetch;
    public int Partitioning, Clustering, Signature;
    public BigQueryFactFlags Flags;

    /// <summary>The slot of an entry that is not an object (the dataset's own): no flags, no values, no texts.</summary>
    public static readonly BigQueryFactSlot Empty = new() { Rows = -1, Bytes = -1, Listed = -1, Partitioning = -1, Clustering = -1, Signature = -1 };

    public readonly bool Equals(BigQueryFactSlot other) =>
        (Created, Rows, Bytes, Listed, Digest, DetailFetch, Partitioning, Clustering, Signature, Flags) ==
        (other.Created, other.Rows, other.Bytes, other.Listed, other.Digest, other.DetailFetch, other.Partitioning, other.Clustering, other.Signature, other.Flags);
    public override readonly bool Equals(object? other) => other is BigQueryFactSlot slot && Equals(slot);
    public override readonly int GetHashCode() => HashCode.Combine(Created, Rows, Bytes, Listed, Digest, DetailFetch, HashCode.Combine(Partitioning, Clustering, Signature, Flags));

    /// <summary>A slot of <paramref name="fact"/> whose texts have the ids given. A negative count or time is held as none.</summary>
    public static BigQueryFactSlot Of(in BigQueryObjectFacts fact, int partitioning, int clustering, int signature) => new()
    {
        Created = fact.Created, Rows = fact.Rows is >= 0 ? fact.Rows.Value : -1, Bytes = fact.Bytes is >= 0 ? fact.Bytes.Value : -1, Listed = fact.Listed is >= 0 ? fact.Listed.Value : -1,
        Digest = fact.Digest, DetailFetch = fact.DetailFetch, Partitioning = partitioning, Clustering = clustering, Signature = signature,
        Flags = BigQueryFactFlags.Present | (fact.Detailed ? BigQueryFactFlags.Detailed : 0) | (fact.Whole ? BigQueryFactFlags.Whole : 0) | (fact.ColumnsCut ? BigQueryFactFlags.ColumnsCut : 0)
            | (fact.Stale ? BigQueryFactFlags.Stale : 0) | (fact.TextLeftOut ? BigQueryFactFlags.TextLeftOut : 0) | (fact.Unconfirmed ? BigQueryFactFlags.Unconfirmed : 0)
            | (fact.PutBack ? BigQueryFactFlags.PutBack : 0) | (fact.RequirePartitionFilter ? BigQueryFactFlags.RequirePartitionFilter : 0)
    };

    public readonly bool Has(BigQueryFactFlags flag) => (Flags & flag) != 0;
}

/// <summary>
/// A BigQuery read's facts beside its <see cref="ObjectTable"/>: one <see cref="BigQueryFactSlot"/> per Names entry (the dataset's own
/// entry 0 and its objects, which the table holds in <c>[0, NamesCount)</c>), holding creation times and whether details were read,
/// rows, size, the details' flags, and the partitioning, clustering and signature as ids into the table's pooled texts; and, by entry,
/// the descriptions and structured metadata (Children), and date-sharded groups. Charged to the budget with the read:
/// the slots at the array's real size (<see cref="Bytes(int)"/>). The editor's hover reads them with the entries' types.
/// </summary>
internal sealed class BigQueryFacts
{
    /// <summary>What one slot takes, and the array's own header: the slots' charge is the array's real size.</summary>
    public static readonly long SlotBytes = System.Runtime.CompilerServices.Unsafe.SizeOf<BigQueryFactSlot>();
    public const long ArrayHeaderBytes = 24;
    public const long DescriptionBytes = 16, ShardBytes = 64;

    private readonly BigQueryFactSlot[] slots;
    private readonly IReadOnlyList<object?> texts;
    private readonly Dictionary<int, string> descriptions;
    private readonly Dictionary<int, BigQueryMetadata> metadata;
    private readonly Dictionary<int, Varia.Backend.BigQueryShardsDto> shards;

    /// <summary>Facts of <paramref name="table"/>'s Names entries (<paramref name="slots"/>, one for each), whose text ids name its texts.</summary>
    public BigQueryFacts(ObjectTable table, BigQueryFactSlot[] slots, Dictionary<int, string> descriptions, Dictionary<int, Varia.Backend.BigQueryShardsDto> shards,
        Dictionary<int, BigQueryMetadata>? metadata = null)
    {
        this.metadata = metadata ?? [];
        if (slots.Length != table.NamesCount) throw new ArgumentException("The facts must cover the table's Names entries.");
        (this.slots, texts, this.descriptions, this.shards) = (slots, table.Texts, descriptions, shards);
        foreach (ref readonly var slot in slots.AsSpan())
            if (slot.Has(BigQueryFactFlags.Present)) Objects++;
    }

    /// <summary>What <paramref name="count"/> slots cost: the array's real size.</summary>
    public static long Bytes(int count) => ArrayHeaderBytes + count * SlotBytes;
    public long SlotsBytes => Bytes(slots.Length);

    /// <summary>These facts over <paramref name="table"/>, the same unit's table with a tier evicted or attached (its Names entries and
    /// Names texts at the same numbers): the slots and shard groups are shared, and the descriptions, the Children tier's, are kept
    /// only with <paramref name="descriptions"/>.</summary>
    internal BigQueryFacts ForTable(ObjectTable table, bool descriptions) =>
        new(table, slots, descriptions ? this.descriptions : [], shards, descriptions ? metadata : null);

    /// <summary>The entries the slots cover: the table's Names entries.</summary>
    public int Length => slots.Length;
    /// <summary>The objects that have facts: the dataset's objects, not its own entry.</summary>
    public int Objects { get; }

    public BigQueryObjectFacts? Of(int at)
    {
        if ((uint)at >= (uint)slots.Length) return null;
        ref readonly var slot = ref slots[at];
        if (!slot.Has(BigQueryFactFlags.Present)) return null;
        return new(slot.Created, slot.Has(BigQueryFactFlags.Detailed), slot.Rows < 0 ? null : slot.Rows, slot.Bytes < 0 ? null : slot.Bytes, Text(slot.Partitioning), Text(slot.Clustering),
            Text(slot.Signature), slot.Has(BigQueryFactFlags.Whole), slot.Has(BigQueryFactFlags.ColumnsCut), slot.Listed < 0 ? null : slot.Listed, slot.Has(BigQueryFactFlags.Stale),
            slot.Has(BigQueryFactFlags.TextLeftOut), slot.Has(BigQueryFactFlags.Unconfirmed), slot.Has(BigQueryFactFlags.PutBack), slot.Digest, slot.DetailFetch,
            slot.Has(BigQueryFactFlags.RequirePartitionFilter));
    }

    private string? Text(int id) => id < 0 ? null : (string?)texts[id];

    /// <summary>An object's or a column's description (a table's is held with its columns, in the Children tier), or null.</summary>
    public string? Description(int at) => descriptions.GetValueOrDefault(at);
    public Varia.Backend.BigQueryShardsDto? Shards(int at) => shards.GetValueOrDefault(at);

    /// <summary>The slots as they are held, by entry, for <see cref="IndexFile"/>: never changed once the read is built.</summary>
    internal ReadOnlySpan<BigQueryFactSlot> Slots => slots;
    internal IReadOnlyDictionary<int, string> Descriptions => descriptions;
    internal IReadOnlyDictionary<int, BigQueryMetadata> Metadata => metadata;
    internal IReadOnlyDictionary<int, Varia.Backend.BigQueryShardsDto> ShardGroups => shards;

    /// <summary>The text ids the slots name (partitioning, clustering, signature; -1 for none): the Names tier's.</summary>
    public IEnumerable<int> TextIds()
    {
        for (var at = 0; at < slots.Length; at++)
        {
            if (!slots[at].Has(BigQueryFactFlags.Present)) continue;
            yield return slots[at].Partitioning;
            yield return slots[at].Clustering;
            yield return slots[at].Signature;
        }
    }

    /// <summary>The objects that have facts, in entry order.</summary>
    public IEnumerable<int> Entries()
    {
        for (var at = 0; at < slots.Length; at++)
            if (slots[at].Has(BigQueryFactFlags.Present)) yield return at;
    }

    /// <summary>Whether a kind is BigQuery's (the catalogue's bq* kinds).</summary>
    public static bool IsBigQuery(string kind) => kind.StartsWith("bq", StringComparison.Ordinal);

    /// <summary>The Object Explorer ref of a BigQuery entry: project and dataset in place of database and schema, a column's table by name.</summary>
    public static Varia.Backend.ObjectRefDto RefOf(ObjectTable table, int at, string project)
    {
        var kind = table.Kind(at);
        var name = table.Name(at);
        if (kind == "bqDataset") return new(kind, Name: name, Project: project);
        var parent = table.Parent(at);
        if (parent >= 0) return new(kind, Name: name, Project: project, Dataset: table.Schema(parent), Table: table.Name(parent));
        return new(kind, Name: name, Project: project, Dataset: table.Schema(at));
    }
}

/// <summary>
/// Builds one BigQuery dataset's read (<see cref="DatabaseIndex"/>, Database the project, Dataset the dataset) from pass 1's listing
/// and what pass 2 or an earlier read knows: the dataset itself, its objects (Schema the dataset), and each table-like object's
/// columns as children named by field path (address.city) with their types in the table's details. Names and definitions are the
/// shared <see cref="StringPool"/>'s and every record is charged to the budget, from the share of the read it replaces first, as
/// SQL Server's <see cref="DatabaseReader"/> charges; a read past the budget answers null. What it takes beyond that share must
/// leave a floor of the budget free, so BigQuery never crowds out SQL Server's definitions (<see cref="ObjectIndexLimits.BigQueryNamesFloorBytes"/>):
/// <paramref name="namesFloor"/> for the dataset, its objects, their records and facts, and <paramref name="detailsFloor"/>, never
/// lower and so the first to give way, for what pass 2 reads: columns and descriptions (a read past it answers null; what
/// the service holds then is <see cref="ObjectSearchService"/>'s Hold) and view and routine text (left out, counted as cut).
/// For a dataset that already holds details (<paramref name="heldDetailKeys"/> non-null and <paramref name="newDetailsFloor"/>
/// above <paramref name="detailsFloor"/>), the one-step-lower <paramref name="detailsFloor"/> applies only to objects in
/// <paramref name="heldDetailKeys"/>; new objects use <paramref name="newDetailsFloor"/> (the project's floor: K19).
/// The replaced read's share is two: its names' part pays for names first and the rest for details first, so a new name
/// does not push a held column out of the share and held names are never charged twice while the read runs; each part
/// lends to the other only once the budget has refused, so a read no larger than the one it replaces always fits.
/// </summary>
internal sealed class BigQueryReader(ObjectIndexLimits limits, StringPool pool, DatabaseIndex? credit, long namesFloor = 0, long detailsFloor = 0, IndexBuildLease? lease = null,
    long newDetailsFloor = 0, IReadOnlySet<(string Kind, string Name)>? heldDetailKeys = null)
{
    private readonly IndexBudget budget = pool.Budget;
    private long taken, pooledTaken, credited, nameBytes, neededBytes, leftOutDefBytes;
    private int reading = -1;
    /// <summary>After a read that did not fit: the entry it was reading when it ran out of room, or -1 (the dataset's own name).</summary>
    public int FailedAt { get; private set; } = -1;
    /// <summary>Room (bytes) this read needed if cut or TOO_LARGE; 0 when read whole.</summary>
    public long NeededBytes => neededBytes;
    // Clamp nameCredit to credit.Bytes so an evicted/stub-only predecessor (whose Bytes < init NameBytes) never over-credits or produces negative detailCredit.
    private long nameCredit = Math.Min(credit?.NameBytes ?? 0, credit?.Bytes ?? 0), detailCredit = Math.Max(0, (credit?.Bytes ?? 0) - (credit?.NameBytes ?? 0));
    private int modules, cut, leftOut;
    private readonly ObjectTable.Builder objects = new();
    private readonly Dictionary<int, BigQueryObjectFacts> facts = [];
    /// <summary>Each object's partitioning, clustering and signature text ids, by the builder's numbering (-1 for none).</summary>
    private readonly Dictionary<int, (int Partitioning, int Clustering, int Signature)> factTexts = [];
    private readonly Dictionary<int, string> descriptions = [];
    private readonly Dictionary<int, BigQueryMetadata> metadata = [];
    private readonly Dictionary<int, Varia.Backend.BigQueryShardsDto> shards = [];
    private readonly Dictionary<string, ushort> types = new(StringComparer.Ordinal);

    private sealed class TooLarge : Exception;

    private void RecordNeed(long bytes)
    {
        if (bytes > neededBytes) neededBytes = bytes;
    }

    /// <summary>Records the room needed after a charge of <paramref name="missingBytes"/> fails (causing TOO_LARGE and abandoning
    /// <see cref="taken"/> + <see cref="pooledTaken"/>), matching <see cref="IndexBuildCoordinator.AvailableRoomForRetry"/>.</summary>
    private void RecordFailureNeed(long missingBytes)
    {
        missingBytes = Math.Max(1, missingBytes);
        RecordNeed(taken + pooledTaken + credited + missingBytes);
    }

    /// <summary>Records the room needed when this dataset is held with definitions left out, matching
    /// <see cref="IndexBuildCoordinator.AvailableRoomForRetry"/> (pooled texts remain in StringPool and are reused for free unless
    /// the whole unit exceeds Limit / 2).</summary>
    private void RecordHeldNeed(long missingBytes)
    {
        missingBytes = Math.Max(1, missingBytes);
        var heldNeed = taken + credited + missingBytes;
        var totalUnitBytes = taken + pooledTaken + credited + missingBytes;
        RecordNeed(totalUnitBytes > limits.MemoryBytes / 2 ? totalUnitBytes : heldNeed);
    }

    private bool TakeBudget(long bytes, long keepFree, bool allowOutgrow = true)
    {
        if (lease is not null) return lease.TryChargeBudget(bytes, keepFree, allowOutgrow);
        return budget.TryTake(bytes, keepFree);
    }

    /// <summary>Charges a detail's share (a column, a type, a description, a text's slot) to the details' part of
    /// the replaced read's share, else to the budget above <paramref name="keepFree"/>, else to what is left of the names' part.
    /// When <paramref name="requireFloorOnCredit"/> is set (a new object in a dataset that already holds details: K19), leftover
    /// credit may pay only when free memory after replacing the old read still leaves <paramref name="keepFree"/> free.</summary>
    private bool TryCharge(long bytes, long keepFree, bool allowOutgrow = true, bool recordNeed = true, bool requireFloorOnCredit = false)
    {
        var creditFitsFloor = !requireFloorOnCredit || budget.Free + nameCredit + detailCredit - bytes >= keepFree;
        if (detailCredit >= bytes && creditFitsFloor) { detailCredit -= bytes; credited += bytes; }
        else if (TakeBudget(bytes, keepFree, allowOutgrow)) taken += bytes;
        else if (creditFitsFloor && Lend(bytes, ref detailCredit, ref nameCredit)) { }
        else { if (recordNeed) RecordFailureNeed(bytes); return false; }
        return true;
    }

    /// <summary>Pays from what is left of both parts together, <paramref name="own"/> first: the last resort, so the share is
    /// never refused a charge it covers because it is split.</summary>
    private bool Lend(long bytes, ref long own, ref long other)
    {
        if (own + other < bytes) return false;
        var mine = Math.Min(own, bytes);
        own -= mine;
        other -= bytes - mine;
        credited += bytes;
        return true;
    }

    /// <summary>Charges a name's share (a record, its facts, a text's slot) to the names' part of the replaced read's share, else
    /// to the budget above the names floor, else to what is left of the details' part.</summary>
    private bool TryChargeName(long bytes)
    {
        if (nameCredit >= bytes) { nameCredit -= bytes; credited += bytes; }
        else if (TakeBudget(bytes, namesFloor, allowOutgrow: true)) taken += bytes;
        else if (!Lend(bytes, ref nameCredit, ref detailCredit)) { RecordFailureNeed(bytes); return false; }
        nameBytes += bytes;
        return true;
    }

    private void Charge(long bytes)
    {
        if (!TryChargeName(bytes)) throw new TooLarge();
    }

    /// <summary>Charges a column's share (its record, type and description) above <paramref name="floor"/>.</summary>
    private void ChargeDetail(long bytes, long floor, bool requireFloorOnCredit = false)
    {
        if (!TryCharge(bytes, floor, requireFloorOnCredit: requireFloorOnCredit)) throw new TooLarge();
    }

    private object? Pooled(object value, long keepFree, bool name = false, bool allowOutgrow = true, bool recordNeed = true, bool requireFloorOnCredit = false)
    {
        object? found = value is string text ? (objects.TryText(text, out var held) ? held : null) : (objects.TryText((PackedText)value, out var packed) ? packed : null);
        if (found is not null) return found;
        object? acquired;
        long took = 0;
        if (lease is not null)
        {
            if (!lease.TryAcquireText(pool, value, keepFree, out acquired, out took, allowOutgrow))
            {
                if (recordNeed) RecordFailureNeed(StringPool.Cost(value) + IndexMemory.SlotBytes);
                return null;
            }
        }
        else
        {
            acquired = pool.TryAcquire(value, keepFree);
            if (acquired is null) { if (recordNeed) RecordFailureNeed(StringPool.Cost(value) + IndexMemory.SlotBytes); return null; }
        }
        try
        {
            if (!(name ? TryChargeName(IndexMemory.SlotBytes) : TryCharge(IndexMemory.SlotBytes, keepFree, allowOutgrow, recordNeed, requireFloorOnCredit)))
            {
                pool.Release([acquired!]);
                if (took > 0) lease?.ReleaseBytes(took);
                return null;
            }
        }
        catch
        {
            pool.Release([acquired!]);
            if (took > 0) lease?.ReleaseBytes(took);
            throw;
        }
        objects.Text(acquired!);
        pooledTaken += took;
        return acquired;
    }

    private string Intern(string value) => (string?)Pooled(value, namesFloor, name: true) ?? throw new TooLarge();
    private string InternDetail(string value, long floor, bool requireFloorOnCredit = false) =>
        (string?)Pooled(value, floor, requireFloorOnCredit: requireFloorOnCredit) ?? throw new TooLarge();

    private void Abandon()
    {
        pool.Release(objects.Texts);
        objects.Clear();
        budget.Release(taken);
        lease?.ReleaseBytes(taken + pooledTaken);
        taken = pooledTaken = credited = nameBytes = nameCredit = detailCredit = 0;
    }

    private int Add(string kind, string folder, string? subtype, string? schema, string name, long? modified)
    {
        Charge(IndexMemory.RecordBytes);
        return objects.Add(kind, folder, subtype, schema, name, Date(modified), false);
    }

    internal static DateTime? Date(long? ms) => ms is > 0 and < 253_402_300_800_000 ? DateTime.UnixEpoch.AddMilliseconds(ms.Value) : null;

    /// <summary>The dataset's read, or null when it does not fit; without <paramref name="children"/> no column is kept
    /// (CHILDREN_LEFT_OUT), and without <paramref name="definitions"/> no view or routine text.</summary>
    public DatabaseIndex? Read(string project, string dataset, IReadOnlyList<BigQueryEntry> entries, bool children, bool definitions)
    {
        try
        {
            // Fast-fail before charging/outgrowing when the dataset's bare records alone cannot fit even alone
            // (past limit / 2 or past the budget above the floor plus this dataset's own credit and any sibling normal readers).
            var otherActive = lease is { ReadAlone: false } ? lease.OtherActiveBuildBytes : 0;
            var reserved = lease?.ReservedRemaining ?? 0;
            var minNameBytes = BigQueryFacts.ArrayHeaderBytes + ((long)entries.Count + 1) * (IndexMemory.RecordBytes + BigQueryFacts.SlotBytes);
            var effectiveNamesFloor = lease is not null ? lease.BuildKeepFree(namesFloor) : namesFloor;
            var maxNamesRoom = nameCredit + detailCredit + Math.Max(0, budget.Free + reserved + otherActive - effectiveNamesFloor);
            if (minNameBytes > maxNamesRoom || (lease is not null && minNameBytes > limits.MemoryBytes / 2))
            {
                RecordNeed(minNameBytes);
                return null;
            }
            if (children)
            {
                long totalColumns = 0, metadataBytes = 0;
                var widestTable = 0;
                foreach (var entry in entries)
                {
                    var cols = entry.Detail?.Columns.Count ?? 0;
                    totalColumns += cols;
                    metadataBytes += entry.Detail?.Metadata?.Bytes ?? 0;
                    if (cols > widestTable) widestTable = cols;
                }
                if (totalColumns > 0 || metadataBytes > 0)
                {
                    var minDetailSlots = Math.Max(0, widestTable - entries.Count - 1) * IndexMemory.SlotBytes;
                    var minTotalBytes = minNameBytes + totalColumns * (IndexMemory.RecordBytes + IndexMemory.TypedBytes) + minDetailSlots + metadataBytes;
                    var effectiveDetailsFloor = lease is not null ? lease.BuildKeepFree(detailsFloor) : detailsFloor;
                    var maxDetailsRoom = nameCredit + detailCredit + Math.Max(0, budget.Free + reserved + otherActive - effectiveDetailsFloor);
                    if (minTotalBytes > maxDetailsRoom || (lease is not null && minTotalBytes > limits.MemoryBytes / 2))
                    {
                        RecordNeed(minTotalBytes);
                        return null;
                    }
                }
            }
            // The facts' array is charged at its real size, as names: its header, and a slot for each Names entry (the dataset's
            // own entry and its objects).
            Charge(BigQueryFacts.ArrayHeaderBytes);
            Intern(dataset);
            Add("bqDataset", "", null, null, dataset, null);
            Charge(BigQueryFacts.SlotBytes);
            var detailed = false;
            var splitFloors = newDetailsFloor > detailsFloor && heldDetailKeys is not null;
            var entryAt = new int[entries.Count];
            void ReadEntryDetails(int entryIndex, long entryDetailsFloor, bool requireFloorOnCredit)
            {
                reading = entryIndex;
                var entry = entries[entryIndex];
                var detail = entry.Detail;
                if (detail is null) return;
                var at = entryAt[entryIndex];
                // A table's description is the Children tier's, with its columns' descriptions: a read without children keeps none.
                if (children && detail.Description is { Length: > 0 } desc)
                {
                    var kept = Clip(desc);
                    ChargeDetail(BigQueryFacts.DescriptionBytes + IndexMemory.StringBytes(kept.Length), entryDetailsFloor, requireFloorOnCredit);
                    descriptions[at] = kept;
                }
                if (children && detail.Metadata is { } schema)
                {
                    ChargeDetail(schema.Bytes, entryDetailsFloor, requireFloorOnCredit);
                    metadata[at] = schema;
                }
                // A bulk read lacks facts pass 2 keeps, and carried details were not whole: the next build reads the object again
                // rather than reuse it.
                if (detail.Bulk || detail.Carried) facts[at] = facts[at] with { Whole = false, Stale = detail.Stale };
                if (definitions && detail.Definition is { Length: > 0 } text && !Definition(at, text, detail.DefinitionCut, entryDetailsFloor, requireFloorOnCredit))
                    facts[at] = facts[at] with { Whole = false, TextLeftOut = true };
                // Carried from a read that left its text out for memory: still left out, and still counted.
                else if (definitions && detail.TextLeftOut && detail.Definition is null)
                {
                    cut++;
                    leftOut++;
                    facts[at] = facts[at] with { Whole = false, TextLeftOut = true };
                }
                if (detail.ColumnsCut) cut++;
                if (!children) return;
                short ordinal = 0;
                foreach (var column in detail.Columns)
                {
                    InternDetail(column.Path, entryDetailsFloor, requireFloorOnCredit);
                    ChargeDetail(IndexMemory.RecordBytes, entryDetailsFloor, requireFloorOnCredit);
                    var child = objects.Add("bqColumn", "bqColumns", column.Record ? "struct" : null, null, column.Path, null, false);
                    objects.Attach(child, at, false);
                    var typeName = InternDetail(column.Type, entryDetailsFloor, requireFloorOnCredit);
                    if (!types.TryGetValue(typeName, out var type))
                    {
                        // ObjectDetails numbers types in 16 bits: a dataset with more distinct type texts is refused like one past
                        // the budget (the service then leaves out the table that passed the count, or the dataset's columns).
                        if (types.Count >= MaxTypes) throw new TooLarge();
                        ChargeDetail(IndexMemory.TypeBytes, entryDetailsFloor, requireFloorOnCredit);
                        type = types[typeName] = objects.Details.AddType(objects.Id(typeName), -1, types.Count, 0, userDefined: true, tableType: false);
                    }
                    ChargeDetail(IndexMemory.TypedBytes, entryDetailsFloor, requireFloorOnCredit);
                    ordinal = ordinal == short.MaxValue ? ordinal : (short)(ordinal + 1);
                    objects.Details.SetTyped(child, type, 0, 0, 0, ordinal, column.Nullable ? TypedFlags.Nullable : TypedFlags.None);
                    if (column.Description is { Length: > 0 } description)
                    {
                        var kept = Clip(description);
                        ChargeDetail(BigQueryFacts.DescriptionBytes + IndexMemory.StringBytes(kept.Length), entryDetailsFloor, requireFloorOnCredit);
                        descriptions[child] = kept;
                    }
                }
            }
            for (var entryIndex = 0; entryIndex < entries.Count; entryIndex++)
            {
                reading = entryIndex;
                var entry = entries[entryIndex];
                var detail = entry.Detail;
                detailed |= detail is not null;
                Intern(entry.Name);
                // Details carried from an earlier generation (a table created again) do not name this object: the listing's facts do.
                var current = detail is { Stale: false } ? detail : null;
                var at = entryAt[entryIndex] = Add(entry.Kind, entry.Folder, current?.Subtype ?? entry.Subtype, dataset, entry.Name, current?.Modified ?? entry.Modified ?? entry.Created);
                Charge(BigQueryFacts.SlotBytes);
                // A routine's signature and a table's layout are the names' facts: pooled and charged as names (values such as
                // "DAY on _PARTITIONTIME" repeat across most tables), so the Names tier answers listings and freshness checks alone.
                var signature = FactText(detail?.Signature);
                var partitioning = FactText(detail?.Partitioning);
                var clustering = FactText(detail?.Clustering);
                factTexts[at] = (partitioning, clustering, signature);
                var digest = detail is not null ? BigQueryEntries.DetailsDigest(detail, definitions, limits.DefinitionChars) : 0UL;
                facts[at] = new(entry.Created, detail is not null, detail?.Rows, detail?.Bytes, ColumnsCut: detail?.ColumnsCut == true, Listed: entry.Modified,
                    Unconfirmed: detail?.Unconfirmed ?? entry.Unconfirmed, PutBack: detail?.PutBack ?? entry.PutBack, Digest: digest, DetailFetch: detail?.DetailFetch ?? 0,
                    RequirePartitionFilter: detail?.RequirePartitionFilter == true);
                if (entry.Shards is { } group)
                {
                    Charge(BigQueryFacts.ShardBytes + Strings(group.Prefix, group.First, group.Last));
                    shards[at] = group;
                }
                if (!splitFloors && detail is not null)
                    ReadEntryDetails(entryIndex, detailsFloor, requireFloorOnCredit: false);
            }
            if (splitFloors)
            {
                // Held objects spend the replaced read's detail credit first under the one-step-lower floor; new objects then pay
                // against the project's floor so a new object can never consume a held object's credit or dip below the project floor (K19).
                var isHeld = new bool[entries.Count];
                for (var entryIndex = 0; entryIndex < entries.Count; entryIndex++)
                {
                    if (entries[entryIndex].Detail is null) continue;
                    isHeld[entryIndex] = heldDetailKeys!.Contains(BigQueryEntries.Key(entries[entryIndex]));
                    if (isHeld[entryIndex]) ReadEntryDetails(entryIndex, detailsFloor, requireFloorOnCredit: false);
                }
                for (var entryIndex = 0; entryIndex < entries.Count; entryIndex++)
                {
                    if (entries[entryIndex].Detail is not null && !isHeld[entryIndex]) ReadEntryDetails(entryIndex, newDetailsFloor, requireFloorOnCredit: true);
                }
            }
            var table = objects.Build();
            // A text both a column and a definition name, and no object, is held in the Children range and in the Definitions
            // range, each slot with its own reference (the pool's second costs nothing), so either tier can go alone.
            // Charged past the details' floor if it must, as SQL Server's read does: no entry is at fault for a few slots that
            // only the whole read's layout reveals, so refusing here would send the last entry read back for nothing.
            var duplicated = objects.Duplicated;
            if (duplicated.Count > 0)
            {
                var slotBytes = duplicated.Count * IndexMemory.SlotBytes;
                if (!TryCharge(slotBytes, detailsFloor, allowOutgrow: false, recordNeed: false)) { budget.Force(slotBytes); taken += slotBytes; }
                foreach (var text in duplicated) pool.TryAcquire(text, force: true);
            }
            // The table numbers its entries and texts by tier: the facts, descriptions and shards follow them.
            var slots = new BigQueryFactSlot[table.NamesCount];
            Array.Fill(slots, BigQueryFactSlot.Empty);
            int Text(int id) => id < 0 ? -1 : objects.BuiltText(id);
            foreach (var (at, fact) in facts)
            {
                var (partitioning, clustering, signature) = factTexts[at];
                slots[objects.BuiltAt(at)] = BigQueryFactSlot.Of(fact, Text(partitioning), Text(clustering), Text(signature));
            }
            if (leftOut > 0) RecordHeldNeed(leftOutDefBytes);
            var index = new DatabaseIndex(project, table, taken + credited, modules, cut, credited, credited > 0 ? credit : null, pooled: true)
            {
                Dataset = dataset, Facts = new BigQueryFacts(table, slots, Moved(descriptions), Moved(shards), Moved(metadata)), ChildrenLeftOut = !children, DefinitionsLeftOut = !definitions,
                LeftOut = leftOut, Detailed = detailed && children, NameBytes = nameBytes, NeededBytes = leftOut > 0 ? neededBytes : 0
            };
            pool.AddNamesRefs(index.NamesPooled.AsSpan(0, index.PooledNamesCount));
            objects.Clear();
            taken = pooledTaken = credited = nameBytes = nameCredit = detailCredit = 0;
            return index;
        }
        catch (TooLarge)
        {
            FailedAt = reading;
            Abandon();
            return null;
        }
        catch
        {
            // Whatever else went wrong, the read's charges and pooled names are given back.
            Abandon();
            throw;
        }
    }

    /// <summary>A fact's text (clipped), pooled and charged as a name, and marked as one the Names tier names: its id, or -1.</summary>
    private int FactText(string? value)
    {
        if (value is null) return -1;
        var id = objects.Id(Intern(Clip(value)));
        objects.NameText(id);
        return id;
    }

    /// <summary><paramref name="byEntry"/> with each entry as the built table numbers it.</summary>
    private Dictionary<int, T> Moved<T>(Dictionary<int, T> byEntry)
    {
        var moved = new Dictionary<int, T>(byEntry.Count);
        foreach (var (at, value) in byEntry) moved[objects.BuiltAt(at)] = value;
        return moved;
    }

    /// <summary>The most distinct column type texts one dataset's read keeps (ObjectDetails' 16-bit type ids, with room to spare).</summary>
    internal const int MaxTypes = 60_000;

    /// <summary>A view's or routine's text, cut at the per-definition limit, pooled while <paramref name="entryDetailsFloor"/>
    /// (at least the names' reserve) is free (counted as cut, and as left out for memory, otherwise).</summary>
    /// <summary><paramref name="wasCut"/>: the text is an earlier read's, already cut. False when it was left out for the floor.</summary>
    private bool Definition(int at, string text, bool wasCut, long entryDetailsFloor, bool requireFloorOnCredit = false)
    {
        var longer = wasCut || text.Length > limits.DefinitionChars;
        var kept = text.Length > limits.DefinitionChars ? text[..limits.DefinitionChars] : text;
        // In a build the details' floor is above the names' reserve; a read given no floor still leaves the reserve.
        var floor = Math.Max(entryDetailsFloor, limits.NamesReserveBytes);
        var held = DefinitionText.Hold(kept);
        var allowOutgrow = lease is { ReadAlone: false } && budget.Free + lease.ReservedRemaining + lease.OtherActiveBuildBytes >= floor;
        if (Pooled(held, floor, allowOutgrow: allowOutgrow, recordNeed: false, requireFloorOnCredit: requireFloorOnCredit) is not { } copy) { cut++; leftOut++; leftOutDefBytes += StringPool.Cost(held) + IndexMemory.SlotBytes; return false; }
        objects.SetDefinition(at, copy, longer);
        modules++;
        if (longer) cut++;
        return true;
    }

    internal static string Clip(string text)
    {
        if (text.Length <= BigQueryIndexLimits.FactChars) return text;
        // Never split a surrogate pair at the cut.
        var cut = char.IsHighSurrogate(text[BigQueryIndexLimits.FactChars - 2]) ? BigQueryIndexLimits.FactChars - 2 : BigQueryIndexLimits.FactChars - 1;
        return text[..cut] + "…";
    }

    /// <summary>What a detail's own records cost a read's details (its columns and its table's and columns' descriptions): not
    /// its texts, which the pool holds, nor its signature and layout, which are the names' facts, nor the type and text slots a
    /// dataset's objects share. What tells a detail that grew from one that did not.</summary>
    internal static long Weight(BigQueryDetail detail)
    {
        var bytes = Described(detail.Description) + (detail.Metadata?.Bytes ?? 0);
        foreach (var column in detail.Columns)
            bytes += IndexMemory.RecordBytes + IndexMemory.TypedBytes + Described(column.Description);
        return bytes;
    }

    /// <summary>Conservative transient byte estimate for a fetched <see cref="BigQueryDetail"/> held during Pass 2 before
    /// <c>Hold</c> builds the final <see cref="DatabaseIndex"/>, so concurrent Pass 2 readers share and outgrow the build allowance.</summary>
    internal static long DetailTransientBytes(BigQueryDetail detail, bool definitions, int definitionChars)
    {
        var bytes = Weight(detail) + Clipped(detail.Signature) + Clipped(detail.Partitioning) + Clipped(detail.Clustering);
        foreach (var column in detail.Columns)
            bytes += IndexMemory.StringBytes(column.Path.Length) + IndexMemory.StringBytes(column.Type.Length);
        if (definitions && detail.Definition is { Length: > 0 } def)
            bytes += IndexMemory.StringBytes(Math.Min(def.Length, definitionChars));
        return bytes;
    }

    private static long Clipped(string? value) => value is { Length: > 0 } ? IndexMemory.StringBytes(Math.Min(value.Length, BigQueryIndexLimits.FactChars)) : 0;
    private static long Described(string? value) => value is { Length: > 0 } ? BigQueryFacts.DescriptionBytes + Clipped(value) : 0;

    /// <summary>Whether <paramref name="fresh"/> has the columns <paramref name="held"/> has (paths, types, order) and weighs no
    /// more, its signature and layout included: holding it in place of the other takes no new text and no more room.</summary>
    internal static bool SameShape(BigQueryDetail fresh, BigQueryDetail held)
    {
        static long Facts(BigQueryDetail detail) => Clipped(detail.Signature) + Clipped(detail.Partitioning) + Clipped(detail.Clustering);
        if (fresh.Columns.Count != held.Columns.Count || Weight(fresh) + Facts(fresh) > Weight(held) + Facts(held)) return false;
        for (var at = 0; at < fresh.Columns.Count; at++)
            if (fresh.Columns[at].Path != held.Columns[at].Path || fresh.Columns[at].Type != held.Columns[at].Type || fresh.Columns[at].Record != held.Columns[at].Record) return false;
        return true;
    }
    private static long Strings(params string?[] values) => values.Sum(value => value is null ? 0 : IndexMemory.StringBytes(value.Length));
}

/// <summary>How pass 1's listings become index entries, and what an earlier read already knows of them.</summary>
internal static partial class BigQueryEntries
{
    [GeneratedRegex(@"^(?<prefix>.+?)(?<date>\d{8})\z", RegexOptions.CultureInvariant)]
    private static partial Regex Sharded();

    /// <summary>tables.list's type as a kind, folder and subtype (a clone is a TABLE until tables.get says otherwise); null for a type Explorer does not list.</summary>
    public static (string Kind, string Folder, string? Subtype)? TableKind(string? type) => type switch
    {
        "TABLE" or null => ("bqTable", "bqTables", null),
        "SNAPSHOT" => ("bqTable", "bqTables", "snapshot"),
        "VIEW" => ("bqView", "bqViews", null),
        "MATERIALIZED_VIEW" => ("bqMaterializedView", "bqMaterializedViews", null),
        "EXTERNAL" => ("bqExternalTable", "bqExternalTables", null),
        _ => null
    };

    public static string? RoutineSubtype(string? type) => type switch
    {
        "PROCEDURE" => "procedure",
        "SCALAR_FUNCTION" => "scalar",
        "TABLE_VALUED_FUNCTION" => "tableValued",
        "AGGREGATE_FUNCTION" => "aggregate",
        _ => null
    };

    /// <summary>A short-lived table's longest lifetime: one made to expire sooner than this after it was created is left out.</summary>
    public const long ShortLivedMs = 24L * 60 * 60 * 1000;

    /// <summary>Whether a table was made to expire less than 24 hours after it was created (a driver's result table, a dbt temporary
    /// table), from its creation and expiration times alone: never the clock, and never its partitions' expiration.</summary>
    public static bool ShortLived(long? created, long? expires) => expires is > 0 && created is > 0 && expires.Value - created.Value < ShortLivedMs;

    /// <summary>
    /// The dataset's entries in listing order: tables, routines, models. Date-sharded tables (a name ending in a yyyyMMdd date, at least
    /// two with the same prefix, all plain tables) become one entry, their newest shard, carrying the group's prefix, count and range,
    /// as BigQuery Studio groups them. Names a rule refuses are left out, and with <paramref name="skipShortLived"/> so are short-lived
    /// tables of every kind (<see cref="ShortLived"/>), before shards are grouped; <paramref name="leftOut"/> counts those, and
    /// <paramref name="shortLived"/>, when given, gets each one's kind, name, creation and expiration.
    /// </summary>
    public static List<BigQueryEntry> FromListing(BigQueryListing listing, bool skipShortLived, out int leftOut, List<BigQueryShortLivedTable>? shortLived = null)
    {
        leftOut = 0;
        var tables = new List<(TableList.TablesData Item, string Name, (string Kind, string Folder, string? Subtype) Kind)>();
        foreach (var item in listing.Tables)
            if (item.TableReference?.TableId is { } name && Varia.Backend.BigQuery.BqNames.IsTable(name) && TableKind(item.Type) is { } kind)
            {
                if (skipShortLived && ShortLived(item.CreationTime, item.ExpirationTime))
                {
                    leftOut++;
                    shortLived?.Add(new(kind.Kind, kind.Subtype, name, item.CreationTime!.Value, item.ExpirationTime!.Value));
                }
                else tables.Add((item, name, kind));
            }
        var groups = new Dictionary<string, List<(string Name, string Date, long Created)>>(StringComparer.Ordinal);
        foreach (var (item, name, kind) in tables)
            if (kind is { Kind: "bqTable", Subtype: null } && Sharded().Match(name) is { Success: true } match && IsDate(match.Groups["date"].Value))
            {
                var prefix = match.Groups["prefix"].Value;
                if (!groups.TryGetValue(prefix, out var list)) groups[prefix] = list = [];
                list.Add((name, match.Groups["date"].Value, item.CreationTime ?? 0));
            }
        var grouped = groups.Where(pair => pair.Value.Count >= 2).ToDictionary(pair => pair.Key, pair => pair.Value, StringComparer.Ordinal);
        var member = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var (prefix, list) in grouped)
            foreach (var shard in list) member[shard.Name] = prefix;
        var entries = new List<BigQueryEntry>();
        var placed = new HashSet<string>(StringComparer.Ordinal);
        foreach (var (item, name, kind) in tables)
        {
            if (member.TryGetValue(name, out var prefix))
            {
                if (!placed.Add(prefix)) continue;
                var list = grouped[prefix];
                var newest = list.MaxBy(shard => shard.Date, StringComparer.Ordinal);
                var first = list.MinBy(shard => shard.Date, StringComparer.Ordinal).Date;
                entries.Add(new(kind.Kind, kind.Folder, null, newest.Name, newest.Created, null, Shards: new(prefix, list.Count, first, newest.Date)));
                continue;
            }
            entries.Add(new(kind.Kind, kind.Folder, kind.Subtype, name, item.CreationTime ?? 0, null));
        }
        foreach (var routine in listing.Routines)
            if (routine.RoutineReference?.RoutineId is { } name && Varia.Backend.BigQuery.BqNames.IsRoutine(name))
                entries.Add(new("bqRoutine", "bqRoutines", RoutineSubtype(routine.RoutineType), name, routine.CreationTime ?? 0, routine.LastModifiedTime));
        foreach (var model in listing.Models)
            if (model.ModelReference?.ModelId is { } name && Varia.Backend.BigQuery.BqNames.IsModel(name))
                entries.Add(new("bqModel", "bqModels", null, name, model.CreationTime ?? 0, model.LastModifiedTime));
        return entries;
    }

    /// <summary>A digest of what a listing says of a dataset (each entry's kind, subtype, name, creation time, last change and
    /// shard group, in key order, and whether the listing was cut): two listings with the same digest make the same names.
    /// What pass 2 reads is compared object by object (<see cref="Known"/>), not here. 16 bytes of SHA-256, as lower-case hex.</summary>
    public static string ListingDigest(IReadOnlyList<BigQueryEntry> listed, bool cut)
    {
        using var hash = System.Security.Cryptography.IncrementalHash.CreateHash(System.Security.Cryptography.HashAlgorithmName.SHA256);
        var number = new byte[8];
        void Long(long value)
        {
            System.Buffers.Binary.BinaryPrimitives.WriteInt64LittleEndian(number, value);
            hash.AppendData(number);
        }
        void Text(string? value)
        {
            // Length-prefixed (-1 for none), so no two lists of fields run together.
            Long(value?.Length ?? -1);
            if (value is not null) hash.AppendData(System.Text.Encoding.UTF8.GetBytes(value));
        }
        Long(cut ? 1 : 0);
        Long(listed.Count);
        foreach (var entry in listed.OrderBy(entry => entry.Kind, StringComparer.Ordinal).ThenBy(entry => entry.Name, StringComparer.Ordinal))
        {
            Text(entry.Kind);
            Text(entry.Subtype);
            Text(entry.Name);
            Long(entry.Created);
            Long(entry.Modified ?? long.MinValue);
            Text(entry.Shards?.Prefix);
            Long(entry.Shards?.Count ?? -1);
            Text(entry.Shards?.First);
            Text(entry.Shards?.Last);
        }
        return Convert.ToHexStringLower(hash.GetHashAndReset().AsSpan(0, 16));
    }

    private static bool IsDate(string text) => DateTime.TryParseExact(text, "yyyyMMdd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var date) && date.Year >= 1900;

    /// <summary>Whether pass 2 reads the object: tables, views, materialized views, external tables and routines; models have nothing it keeps.</summary>
    public static bool HasDetails(BigQueryEntry entry) => entry.Kind != "bqModel";

    /// <summary>
    /// Pure 8-byte details digest over what <see cref="ObjectSearchService.SameDetails"/> compares, after the same
    /// <see cref="BigQueryIndexLimits.FactChars"/> and <paramref name="definitionChars"/> clipping: clone or not, columns
    /// (path, record, type, nullable, clipped description), clipped partitioning, clustering and signature, <c>ColumnsCut</c>,
    /// and (only when <paramref name="definitions"/> is on) the clipped definition. Table descriptions stay out, matching
    /// <c>SameDetails</c>. Remaps 0 to 1 so no detailed object ever produces 0 (reserved for objects only listed).
    /// </summary>
    public static ulong DetailsDigest(BigQueryDetail detail, bool definitions, int definitionChars = 1_000_000)
    {
        using var hash = System.Security.Cryptography.IncrementalHash.CreateHash(System.Security.Cryptography.HashAlgorithmName.SHA256);
        var number = new byte[8];
        void Long(long value)
        {
            System.Buffers.Binary.BinaryPrimitives.WriteInt64LittleEndian(number, value);
            hash.AppendData(number);
        }
        void Text(string? value)
        {
            Long(value?.Length ?? -1);
            if (value is { Length: > 0 }) hash.AppendData(System.Text.Encoding.UTF8.GetBytes(value));
        }
        static string? ClipFact(string? value) => value is null ? null : BigQueryReader.Clip(value);
        static string? ClipColDesc(string? value) => value is { Length: > 0 } ? BigQueryReader.Clip(value) : null;

        Long(detail.Subtype == "clone" ? 1 : 0);
        Long(detail.ColumnsCut ? 1 : 0);
        Text(ClipFact(detail.Partitioning));
        Text(ClipFact(detail.Clustering));
        Text(ClipFact(detail.Signature));
        if (definitions)
        {
            var def = detail.Definition is { Length: > 0 } raw
                ? (raw.Length > definitionChars ? raw[..definitionChars] : raw)
                : null;
            Text(def);
        }
        else
        {
            Text(null);
        }
        Long(detail.Columns.Count);
        foreach (var column in detail.Columns)
        {
            Text(column.Path);
            Long(column.Record ? 1 : 0);
            Text(column.Type);
            Long(column.Nullable ? 1 : 0);
            Text(ClipColDesc(column.Description));
        }
        // Only mix RequirePartitionFilter into the digest when true so existing v3 units (false) keep their digest unchanged.
        if (detail.RequirePartitionFilter) Long(1);
        if (detail.Metadata is { } schema)
        {
            Long(schema.Encoded.Length);
            hash.AppendData(schema.Encoded);
        }
        var bytes = hash.GetHashAndReset();
        var digest = System.Buffers.Binary.BinaryPrimitives.ReadUInt64LittleEndian(bytes);
        return digest == 0 ? 1UL : digest;
    }

    /// <summary>Whether a held object's digest matches <paramref name="freshDigest"/> as unchanged (docs/search-index.md,
    /// Tiers: A matching digest means unchanged only for a whole detail): <c>Detailed</c>, <c>Whole</c>, neither <c>Stale</c> nor
    /// <c>Unconfirmed</c>, in a unit without <c>ChildrenLeftOut</c> whose read's definitions setting equals <paramref name="definitions"/>.</summary>
    public static bool DigestUnchanged(DatabaseIndex read, in BigQueryObjectFacts fact, ulong freshDigest, bool definitions) =>
        !read.ChildrenLeftOut && read.DefinitionsLeftOut != definitions && fact is { Detailed: true, Whole: true, Stale: false, Unconfirmed: false }
            && fact.Digest != 0 && fact.Digest == freshDigest;

    /// <summary>Checks only: counts calls to <see cref="Known"/> made in the async flow that set it (offline checks verify an
    /// unchanged pass 1 never calls Known). Per flow, so the builds of suites running beside the check never count.</summary>
    internal static readonly AsyncLocal<System.Runtime.CompilerServices.StrongBox<long>?> KnownCalls = new();

    /// <summary>What an earlier read of the dataset knows, by kind and name, for the objects it read details of whole: nothing from a
    /// read that left its columns out, or its text when this build keeps <paramref name="definitions"/>, which pass 2 then reads again.
    /// With <paramref name="carry"/>, also the details that were not whole (a bulk read's, one whose text was left out, a read
    /// without the definitions this build wants), marked <see cref="BigQueryDetail.Carried"/>: pass 1 holds them until pass 2
    /// has read the object again, so the dataset keeps the memory its columns hold between the two passes.</summary>
    public static Dictionary<(string Kind, string Name), (long Created, long? Modified, BigQueryDetail Detail)> Known(DatabaseIndex? read, bool definitions, bool carry = false)
    {
        if (KnownCalls.Value is { } calls) Interlocked.Increment(ref calls.Value);
        var known = new Dictionary<(string, string), (long, long?, BigQueryDetail)>();
        if (read?.Facts is not { } facts || read.ChildrenLeftOut) return known;
        var bare = definitions && read.DefinitionsLeftOut;
        if (bare && !carry) return known;
        var table = read.Table;
        var columns = new Dictionary<int, List<BigQueryColumn>>();
        for (var at = 0; at < table.Count; at++)
        {
            var parent = table.Parent(at);
            if (parent < 0) continue;
            if (!columns.TryGetValue(parent, out var list)) columns[parent] = list = [];
            list.Add(new(table.Name(at), table.Subtype(at) == "struct", table.Typed(at)?.TypeName ?? "?", table.Typed(at) is { } typed && (typed.Flags & TypedFlags.Nullable) != 0, facts.Description(at)));
        }
        // One string for each long definition, however many objects share it (each unpacking is a copy of the whole text).
        var unpacked = new Dictionary<object, string>(ReferenceEqualityComparer.Instance);
        string? Definition(int at)
        {
            if (table.StoredDefinition(at) is not { } stored) return null;
            if (stored is string text) return text;
            return unpacked.TryGetValue(stored, out var held) ? held : unpacked[stored] = DefinitionText.ToText(stored);
        }
        for (var at = 0; at < table.Count; at++)
        {
            if (table.Parent(at) >= 0 || facts.Of(at) is not { Detailed: true } fact) continue;
            var wholeReusable = fact.Whole && !fact.Stale && !fact.Unconfirmed && !fact.PutBack;
            if (!wholeReusable && !carry) continue;
            var modified = table.Modified(at) is { } date ? (long)(date - DateTime.UnixEpoch).TotalMilliseconds : (long?)null;
            var subtype = table.Subtype(at) == "clone" ? "clone" : null;
            known[Key(table.Kind(at), table.Name(at), facts.Shards(at))] = (fact.Created, fact.Listed, new BigQueryDetail(subtype, modified, Definition(at), columns.GetValueOrDefault(at) ?? [],
                fact.Rows, fact.Bytes, fact.Partitioning, fact.Clustering, fact.Signature, fact.ColumnsCut, table.DefinitionCut(at), Carried: bare || !fact.Whole, Stale: fact.Stale,
                TextLeftOut: fact.TextLeftOut, Description: facts.Description(at), Created: fact.Created, DetailFetch: fact.DetailFetch, Unconfirmed: fact.Unconfirmed, PutBack: fact.PutBack,
                RequirePartitionFilter: fact.RequirePartitionFilter, Metadata: facts.Metadata.GetValueOrDefault(at)));
        }
        return known;
    }

    /// <summary>The keys of the objects <paramref name="read"/> already holds details of: the one-step-lower details floor
    /// applies only to these, never to new objects (K19).</summary>
    public static HashSet<(string Kind, string Name)>? HeldDetailKeys(DatabaseIndex? read)
    {
        if (read is not { Detailed: true, ChildrenLeftOut: false, Facts: { } facts }) return null;
        var held = new HashSet<(string Kind, string Name)>();
        var table = read.Table;
        for (var at = 0; at < table.NamesCount; at++)
            if (table.Parent(at) < 0 && facts.Of(at) is { Detailed: true })
                held.Add(Key(table.Kind(at), table.Name(at), facts.Shards(at)));
        return held;
    }

    /// <summary>What names an object from one read of its dataset to the next: its kind and name, or for a date-sharded group
    /// (whose entry is its newest shard, so its name changes with every new shard) its prefix, which no table name can end in.</summary>
    public static (string Kind, string Name) Key(string kind, string name, Varia.Backend.BigQueryShardsDto? shards) => (kind, shards is null ? name : shards.Prefix + "*");
    public static (string Kind, string Name) Key(BigQueryEntry entry) => Key(entry.Kind, entry.Name, entry.Shards);

    /// <summary>pass 2's tables.get as a detail: columns flattened depth first (STRUCT fields below their column), layout and size.</summary>
    public static BigQueryDetail FromTable(Table table)
    {
        var columns = new List<BigQueryColumn>();
        var cut = false;
        var schema = new BigQueryMetadata.TableBuilder();
        void Walk(IList<TableFieldSchema>? fields, string? path, int depth, int parent)
        {
            if (fields is null) { schema.Gaps |= BigQueryPathGaps.Missing; return; }
            foreach (var field in fields)
            {
                if (columns.Count >= BigQueryIndexLimits.Columns) { cut = true; return; }
                if (field is null || !Varia.Backend.BigQuery.BqNames.IsColumn(field.Name))
                {
                    schema.Gaps |= BigQueryPathGaps.Unrepresentable;
                    continue;
                }
                var full = path is null ? field.Name : path + "." + field.Name;
                if (!Varia.Backend.BigQuery.BqNames.IsFieldPath(full)) { schema.Gaps |= BigQueryPathGaps.Unrepresentable; continue; }
                var index = schema.Add(parent, full, field);
                var record = field.Type is "RECORD" or "STRUCT";
                columns.Add(new(full, record, TypeText(field), field.Mode != "REQUIRED", field.Description));
                if (record && depth < Varia.Backend.BigQuery.BqNames.FieldDepth) Walk(field.Fields, full, depth + 1, index);
                else if (field.Fields is { Count: > 0 }) schema.Gaps |= BigQueryPathGaps.Unrepresentable;
                else if (record && field.Fields is null || string.IsNullOrEmpty(field.Type)) schema.Gaps |= BigQueryPathGaps.Missing;
            }
        }
        Walk(table.Schema?.Fields, null, 1, -1);
        if (cut) schema.Gaps |= BigQueryPathGaps.Truncated;
        var definition = table.View?.Query ?? table.MaterializedView?.Query;
        var partitioning = table.TimePartitioning is { } time ? (time.Type ?? "DAY") + " on " + (time.Field ?? "_PARTITIONTIME")
            : table.RangePartitioning is { } range ? "integer range on " + range.Field : null;
        var clustering = table.Clustering?.Fields is { Count: > 0 } fields ? string.Join(", ", fields) : null;
        var subtype = table.Type == "TABLE" && table.CloneDefinition is not null ? "clone" : table.Type == "SNAPSHOT" ? "snapshot" : null;
        var rows = table.NumRows is { } numRows && numRows <= long.MaxValue ? (long)numRows : (long?)null;
        var bytes = table.NumBytes is >= 0 ? table.NumBytes : null;
        var description = string.IsNullOrEmpty(table.Description) ? null : table.Description;
        return new(subtype, (long?)table.LastModifiedTime, definition, columns, rows, bytes, partitioning, clustering, ColumnsCut: cut, Description: description, Created: table.CreationTime ?? 0,
            RequirePartitionFilter: table.RequirePartitionFilter == true, Metadata: schema.Finish(table.TableConstraints), Expires: table.ExpirationTime ?? 0);
    }

    /// <summary>routines.get as a detail: its body and its signature (arguments and return type).</summary>
    public static BigQueryDetail FromRoutine(Routine routine)
    {
        var arguments = string.Join(", ", (routine.Arguments ?? []).Where(argument => argument is not null).Select(argument => (argument.Mode is { Length: > 0 } mode && mode != "IN" ? mode + " " : "") + argument.Name
            + (argument.DataType is { } type ? " " + TypeText(type) : argument.ArgumentKind == "ANY_TYPE" ? " ANY TYPE" : "")));
        var returns = routine.ReturnType is { } result ? " RETURNS " + TypeText(result) : routine.ReturnTableType is not null ? " RETURNS TABLE" : "";
        return new(RoutineSubtype(routine.RoutineType), routine.LastModifiedTime, routine.DefinitionBody, [], Signature: "(" + arguments + ")" + returns, Created: routine.CreationTime ?? 0,
            Metadata: BigQueryMetadata.Routine(routine));
    }

    /// <summary>A column's type as search shows it: INT64, STRING(10), NUMERIC(10, 2), ARRAY&lt;STRING&gt;, STRUCT, ARRAY&lt;STRUCT&gt;.</summary>
    public static string TypeText(TableFieldSchema field)
    {
        var type = field.Type switch { "RECORD" => "STRUCT", "INTEGER" => "INT64", "FLOAT" => "FLOAT64", "BOOLEAN" => "BOOL", null => "?", var other => other };
        if (field.MaxLength is { } length && type is "STRING" or "BYTES") type += "(" + length.ToString(CultureInfo.InvariantCulture) + ")";
        else if (field.Precision is { } precision && type is "NUMERIC" or "BIGNUMERIC")
            type += "(" + precision.ToString(CultureInfo.InvariantCulture) + (field.Scale is { } scale ? ", " + scale.ToString(CultureInfo.InvariantCulture) : "") + ")";
        return field.Mode == "REPEATED" ? "ARRAY<" + type + ">" : type;
    }

    /// <summary>A routine argument's or return type: its kind, ARRAY&lt;…&gt; and STRUCT&lt;…&gt; spelled out to one level.</summary>
    public static string TypeText(StandardSqlDataType type) => TypeText(type, 1);
    private static string TypeText(StandardSqlDataType type, int depth) => depth > Varia.Backend.BigQuery.BqNames.FieldDepth ? "?" : type.TypeKind switch
    {
        "ARRAY" => "ARRAY<" + (type.ArrayElementType is { } element ? TypeText(element, depth + 1) : "?") + ">",
        "STRUCT" => "STRUCT<" + string.Join(", ", (type.StructType?.Fields ?? []).Where(field => field is not null).Select(field => field.Name + " " + (field.Type is { } inner ? inner.TypeKind ?? "?" : "?"))) + ">",
        null => "?",
        var kind => kind
    };
}
