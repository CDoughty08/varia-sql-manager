namespace Varia.Backend.Search;

/// <summary>
/// The names and definitions every connection's index holds, each distinct text once, reference counted: a database read takes
/// one reference per distinct text it keeps and gives them back when its index is replaced or dropped, and a resource set one
/// per use. Servers whose msdb, master or model objects match (and every database's common column names, schemas and
/// definitions) so share one copy however many connections hold them. A text is a string, or a long definition's
/// <see cref="PackedText"/> (equal by content, so packed definitions share one copy too). A text is charged to the budget once,
/// with its entry, when it first comes in, and given back with the last reference.
/// <para>Each entry also counts <c>NamesRefs</c> beside <c>Refs</c>, incremented only by Names tiers (never by resource sets,
/// which are forced, and never by Children or Definitions), and the pool maintains <see cref="NamesTextBytes"/> — the exact
/// total cost of entries with <c>NamesRefs &gt; 0</c> — in O(1) per acquire and release so the names cap counts shared names
/// texts accurately.</para>
/// <para>Lock order: <c>StringPool.gate</c> sits below <c>ResourceCatalog.gate</c> and strictly above
/// <see cref="IndexAdmissionQueue"/>'s lock, because <see cref="Release(ReadOnlySpan{object?}, int)"/> returns freed bytes to
/// the admission queue head via <see cref="IndexBudget.Release"/> under <c>gate</c>.</para>
/// </summary>
internal sealed class StringPool(IndexBudget budget)
{
    /// <summary>A pool entry: the dictionary's slot and the entry object that counts references.</summary>
    public const long EntryBytes = 56;

    private readonly object gate = new();
    private readonly Dictionary<string, Entry> entries = new(StringComparer.Ordinal);
    private readonly Dictionary<PackedText, Entry> packed = [];
    /// <summary>References held across every text, and what the texts cost the budget together (the Memory panel's Nerd metrics).</summary>
    private long references, charged;
    /// <summary>Exact total bytes of entries currently having <see cref="Entry.NamesRefs"/> &gt; 0 (read lock-free via Interlocked).</summary>
    private long namesTextBytes;

    private sealed class Entry(object value)
    {
        public object Value { get; } = value;
        public int Refs;
        public int NamesRefs;
    }

    public IndexBudget Budget => budget;
    /// <summary>Distinct texts held (the checks read it).</summary>
    public int Count { get { lock (gate) return entries.Count + packed.Count; } }

    /// <summary>Exact total bytes of distinct texts currently referenced by at least one Names tier (never resource sets, Children,
    /// or Definitions). Maintained in O(1) per acquire/release and readable lock-free.</summary>
    public long NamesTextBytes => Interlocked.Read(ref namesTextBytes);

    /// <summary>Distinct texts, the references taken to them, and what they cost the budget, read together.</summary>
    public (int Texts, long References, long Bytes) Stats { get { lock (gate) return (entries.Count + packed.Count, references, charged); } }

    /// <summary>Checks: returns <c>(Refs, NamesRefs)</c> for <paramref name="value"/> (or <c>(0, 0)</c> when absent).</summary>
    internal (int Refs, int NamesRefs) RefCounts(object value)
    {
        lock (gate) return Find(value, out var entry) ? (entry.Refs, entry.NamesRefs) : (0, 0);
    }

    /// <summary>What a text costs the budget while the pool holds it.</summary>
    public static long Cost(string value) => IndexMemory.StringBytes(value.Length) + EntryBytes;
    public static long Cost(object value) => (value is string text ? IndexMemory.StringBytes(text.Length) : ((PackedText)value).Bytes) + EntryBytes;

    /// <summary>One reference to the pool's copy of <paramref name="value"/>. A text the pool does not hold yet is charged first:
    /// null when that would leave less than <paramref name="keepFree"/> free, unless <paramref name="force"/>.
    /// Pass <paramref name="namesTier"/> = true ONLY for Names-tier references (never resource sets, Children, or Definitions).</summary>
    public string? TryAcquire(string value, long keepFree = 0, bool force = false, bool namesTier = false, IndexReservation? reservation = null) =>
        (string?)TryAcquire((object)value, keepFree, out _, force, namesTier, reservation);

    public PackedText? TryAcquire(PackedText value, long keepFree = 0, bool force = false, bool namesTier = false, IndexReservation? reservation = null) =>
        (PackedText?)TryAcquire((object)value, keepFree, out _, force, namesTier, reservation);

    /// <summary>As the typed overloads, for a text of either form.</summary>
    public object? TryAcquire(object value, long keepFree = 0, bool force = false, bool namesTier = false, IndexReservation? reservation = null) =>
        TryAcquire(value, keepFree, out _, force, namesTier, reservation);

    /// <summary>As <see cref="TryAcquire(object, long, bool, bool, IndexReservation?)"/>, with what it charged the budget: the
    /// text's cost when the pool did not hold it yet, else nothing. When <paramref name="reservation"/> is supplied and covers
    /// a new text's cost, consumes from the reservation without calling <see cref="IndexBudget.TryTake"/>.</summary>
    public object? TryAcquire(object value, long keepFree, out long took, bool force = false, bool namesTier = false, IndexReservation? reservation = null)
    {
        took = 0;
        lock (gate)
        {
            if (!Find(value, out var entry))
            {
                var cost = Cost(value);
                if (force) budget.Force(cost);
                else if (reservation is not null && reservation.TryConsume(cost)) { /* covered by pre-reserved bytes */ }
                else if (!budget.TryTake(cost, keepFree)) return null;
                took = cost;
                entry = new Entry(value);
                if (value is string text) entries[text] = entry;
                else packed[(PackedText)value] = entry;
                charged += cost;
            }
            entry.Refs++;
            references++;
            if (namesTier)
            {
                if (entry.NamesRefs++ == 0)
                    Interlocked.Add(ref namesTextBytes, Cost(entry.Value));
            }
            return entry.Value;
        }
    }

    /// <summary>Promotes existing pool references in <paramref name="values"/> to Names-tier references (incrementing
    /// <see cref="Entry.NamesRefs"/> and <see cref="NamesTextBytes"/> once per slot in O(1)). Used after
    /// <see cref="ObjectTable.Builder.Build"/> partitions a freshly read table into tier ranges.</summary>
    internal void AddNamesRefs(ReadOnlySpan<object?> values)
    {
        if (values.IsEmpty) return;
        lock (gate)
        {
            for (var i = 0; i < values.Length; i++)
            {
                var value = values[i];
                if (value is null || !Find(value, out var entry)) continue;
                if (entry.NamesRefs++ == 0)
                    Interlocked.Add(ref namesTextBytes, Cost(entry.Value));
            }
        }
    }

    private bool Find(object value, out Entry entry) =>
        value is string text ? entries.TryGetValue(text, out entry!) : packed.TryGetValue((PackedText)value, out entry!);

    /// <summary>Gives back one reference to each text; the last one drops the text and returns its cost through
    /// <see cref="IndexBudget.Release"/> (which directs freed bytes to the admission queue head if one waits).
    /// Returns total bytes freed from the pool.</summary>
    public long Release(IEnumerable<object?> values, bool namesTier = false)
    {
        long freed = 0;
        lock (gate)
        {
            foreach (var value in values)
                freed += ReleaseOneLocked(value, namesTier);
            if (freed > 0) budget.Release(freed);
        }
        return freed;
    }

    /// <summary>Gives back one reference to each text in <paramref name="values"/>, decrementing <c>NamesRefs</c> for the first
    /// <paramref name="namesCount"/> slots (the Names tier range) and only <c>Refs</c> for the rest. Returns total bytes freed.</summary>
    public long Release(ReadOnlySpan<object?> values, int namesCount = 0)
    {
        if (values.IsEmpty) return 0;
        long freed = 0;
        lock (gate)
        {
            for (var i = 0; i < values.Length; i++)
                freed += ReleaseOneLocked(values[i], namesTier: i < namesCount);
            if (freed > 0) budget.Release(freed);
        }
        return freed;
    }

    private long ReleaseOneLocked(object? value, bool namesTier)
    {
        if (value is null || !Find(value, out var entry)) return 0;
        var cost = Cost(entry.Value);
        if (namesTier && entry.NamesRefs > 0 && --entry.NamesRefs == 0)
            Interlocked.Add(ref namesTextBytes, -cost);
        references--;
        if (--entry.Refs > 0) return 0;
        if (entry.NamesRefs > 0)
        {
            entry.NamesRefs = 0;
            Interlocked.Add(ref namesTextBytes, -cost);
        }
        if (value is string text) entries.Remove(text);
        else packed.Remove((PackedText)value);
        charged -= cost;
        return cost;
    }
}
