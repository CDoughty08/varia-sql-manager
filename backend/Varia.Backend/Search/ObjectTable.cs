using System.Runtime.InteropServices;

namespace Varia.Backend.Search;

/// <summary>The kind, folder and subtype combinations the index holds, each given a small id once per process: an object stores the
/// id, not three references. There are a few hundred combinations at most (kinds times the folders Object Explorer lists them in).</summary>
internal static class ObjectShapes
{
    /// <summary>One combination. Kind, folder and subtype are the reader's literals, so equal ones share one string.</summary>
    internal sealed record Shape(string Kind, string Folder, string? Subtype);

    private static readonly object gate = new();
    private static readonly Dictionary<(string, string, string?), ushort> ids = [];
    private static Shape[] shapes = [];

    /// <summary>The shapes known so far: a table keeps the array it was built with, which holds every id it uses.</summary>
    public static Shape[] Snapshot => Volatile.Read(ref shapes);

    public static ushort Id(string kind, string folder, string? subtype)
    {
        lock (gate)
        {
            if (ids.TryGetValue((kind, folder, subtype), out var id)) return id;
            if (shapes.Length == ushort.MaxValue) throw new InvalidOperationException("Too many object shapes.");
            id = (ushort)shapes.Length;
            Volatile.Write(ref shapes, [.. shapes, new Shape(kind, folder, subtype)]);
            ids[(kind, folder, subtype)] = id;
            return id;
        }
    }
}

/// <summary>One object in an <see cref="ObjectTable"/>: 24 bytes, against about 136 for a record of string references. Texts are
/// ids into the table's text array (-1 for none); Owner is a child's parent or a history table's table (Via), told apart by
/// <see cref="ObjectTable.ChildFlag"/>, so a child's parent kind, schema, name and folder, and the table a history table's children
/// are shown below, come from the parent instead of being stored again.</summary>
[StructLayout(LayoutKind.Sequential)]
internal struct ObjectEntry
{
    public int Name;
    public int Schema;
    public int Owner;
    public int Definition;
    /// <summary>Seconds since 1970 plus one (0: no date); a date outside what that holds is kept in the table's side list.</summary>
    public uint Modified;
    public ushort Shape;
    public byte Flags;
}

/// <summary>
/// One database's (or the server's, or the resource database's) objects, packed: an array of <see cref="ObjectEntry"/> and the
/// texts they name, each once but for a text both lower tiers name (held in each range, <see cref="Builder.Duplicated"/>). A
/// database read's texts are the <see cref="StringPool"/>'s copies, one reference a slot, so the text array is also the
/// pool references the read holds. Read only once built; a search reads it from any thread.
/// </summary>
internal sealed class ObjectTable
{
    public const byte SystemFlag = 1, CutFlag = 2, ChildFlag = 4, RemovedFlag = 128;

    public static readonly ObjectTable Empty = new([], [], ObjectShapes.Snapshot, null, null, 0, 0, 0);

    private readonly ObjectEntry[] entries;
    private readonly object?[] texts;
    private readonly ObjectShapes.Shape[] shapes;
    private readonly Dictionary<int, DateTime>? dates;
    private readonly ObjectDetails? details;

    private ObjectTable(ObjectEntry[] entries, object?[] texts, ObjectShapes.Shape[] shapes, Dictionary<int, DateTime>? dates, ObjectDetails? details, int namesCount,
        int nameTexts, int childTexts, bool childrenCold = false, bool definitionsCold = false)
    {
        this.entries = entries;
        this.texts = texts;
        this.shapes = shapes;
        this.dates = dates;
        this.details = details;
        NamesCount = namesCount;
        NameTextCount = nameTexts;
        ChildTextEnd = childTexts;
        ChildrenCold = childrenCold;
        DefinitionsCold = definitionsCold;
    }

    /// <summary>Whether this table is its unit's with the Children tier evicted (<see cref="Without"/>): no detail children, no details.</summary>
    public bool ChildrenCold { get; }
    /// <summary>Whether this table is its unit's with the Definitions tier evicted: no entry has a definition in memory.</summary>
    public bool DefinitionsCold { get; }

    /// <summary>This table without the tiers named (docs/search-index.md, Evicting and loading parts): the Names entries and the
    /// Names text range keep their numbers, so a part loaded again attaches with matching numbers. Children drops the detail children,
    /// the details and the Children text range; Definitions drops every entry's definition and the Definitions text range. Only a table
    /// laid out by tier (<see cref="TextsTiered"/>) splits; the copy owns new arrays, so the dropped parts are freed once nothing
    /// else holds this table.</summary>
    internal ObjectTable Without(bool children, bool definitions)
    {
        if (!TextsTiered) throw new InvalidOperationException("Only a table laid out by tier splits.");
        children |= ChildrenCold;
        definitions |= DefinitionsCold;
        if (children == ChildrenCold && definitions == DefinitionsCold) return this;
        var keep = children ? NamesCount : entries.Length;
        var copy = entries.AsSpan(0, keep).ToArray();
        if (definitions)
            for (var at = 0; at < copy.Length; at++)
            {
                copy[at].Definition = -1;
                copy[at].Flags &= unchecked((byte)~CutFlag);
            }
        // Texts: Names' range always; Children's unless dropped; Definitions' unless dropped (a shorter array when it is).
        var length = definitions ? (children ? NameTextCount : ChildTextEnd) : texts.Length;
        var laid = new object?[Math.Min(length, texts.Length)];
        Array.Copy(texts, laid, laid.Length);
        if (children && !definitions)
            for (var id = NameTextCount; id < ChildTextEnd && id < laid.Length; id++) laid[id] = null;
        Dictionary<int, DateTime>? keptDates = null;
        if (dates is not null)
            foreach (var (at, date) in dates)
                if (at < keep) (keptDates ??= [])[at] = date;
        return new(copy, laid, shapes, keptDates, children ? null : details, NamesCount, NameTextCount, ChildTextEnd, children, definitions);
    }

    /// <summary>The Names tier's entries are <c>[0, NamesCount)</c>, the detail children <c>[NamesCount, Count)</c>
    /// (<see cref="IndexTiers"/>): what BigQuery's facts are indexed by.</summary>
    public int NamesCount { get; }
    /// <summary>The texts Names names are <c>[0, NameTextCount)</c>, those only Children names <c>[NameTextCount, ChildTextEnd)</c>,
    /// those only Definitions names the rest; -1 when the texts are not laid out by tier (<see cref="TextsTiered"/>).</summary>
    public int NameTextCount { get; }
    public int ChildTextEnd { get; }
    /// <summary>Whether the texts are in their tiers' ranges: a table a builder made. One loaded from a file keeps the file's order
    /// until the store writes the tiers' (docs/search-index.md, Sections and blocks); its entries are laid out by tier either way.</summary>
    public bool TextsTiered => NameTextCount >= 0;

    /// <summary>Per-tier structural bytes for this table and optional <paramref name="facts"/> (excluding listing <c>Extra</c> and
    /// lookup arrays, which live on <see cref="DatabaseIndex"/>): Names (names entries, names text slots, dense facts, shards),
    /// Children (detail child entries, child text slots, <see cref="ObjectDetails"/>, descriptions), and Definitions (definition
    /// text slots). When <paramref name="pooled"/> is false (synthetic unpooled test tables), text slot charges are 0.</summary>
    internal (long Names, long Children, long Definitions) ComputeTierStructuralBytes(BigQueryFacts? facts, bool pooled = true)
    {
        var childEntries = entries.Length - NamesCount;
        int nameSlots = 0, childSlots = 0, defSlots = 0;
        if (pooled)
        {
            if (TextsTiered)
            {
                nameSlots = NameTextCount;
                childSlots = ChildrenCold ? 0 : ChildTextEnd - NameTextCount;
                defSlots = DefinitionsCold ? 0 : Math.Max(0, texts.Length - ChildTextEnd);
            }
            else if (texts.Length > 0)
            {
                var tiers = new IndexTier[texts.Length];
                IndexTiers.MarkNames(entries.AsSpan(0, NamesCount), facts?.TextIds(), tiers);
                IndexTiers.MarkChildren(entries.AsSpan(NamesCount), details?.TextIds(), tiers);
                IndexTiers.MarkDefinitions(entries, tiers);
                for (var id = 0; id < texts.Length; id++)
                {
                    var range = IndexTiers.Range(tiers[id], texts[id] is PackedText);
                    if (range == IndexTier.Names) nameSlots++;
                    else if (range == IndexTier.Children) childSlots++;
                    else defSlots++;
                }
            }
        }
        long shardBytes = 0;
        long descriptionBytes = 0;
        if (facts is not null)
        {
            foreach (var group in facts.ShardGroups.Values) shardBytes += IndexFileUnit.ShardBytesOf(group);
            foreach (var desc in facts.Descriptions.Values) descriptionBytes += IndexFileUnit.DescriptionBytesOf(desc);
            foreach (var schema in facts.Metadata.Values) descriptionBytes += schema.Bytes;
        }
        var namesBytes = NamesCount * IndexMemory.RecordBytes + nameSlots * IndexMemory.SlotBytes + (facts?.SlotsBytes ?? 0) + shardBytes;
        var childrenBytes = childEntries * IndexMemory.RecordBytes + childSlots * IndexMemory.SlotBytes + (details?.Bytes ?? 0) + descriptionBytes;
        var definitionsBytes = defSlots * IndexMemory.SlotBytes;
        return (namesBytes, childrenBytes, definitionsBytes);
    }

    /// <summary>The editor metadata (types, index and key columns), or null where the read kept no children.</summary>
    public ObjectDetails? Details => details;

    /// <summary>The entries as the table holds them, for <see cref="IndexFile"/>, which saves them as they are.</summary>
    internal ReadOnlySpan<ObjectEntry> Entries => entries;
    /// <summary>The dates the entries' 32 bits cannot hold, by entry, or null.</summary>
    internal IReadOnlyDictionary<int, DateTime>? Dates => dates;

    /// <summary>A table of parts <see cref="IndexFile"/> loaded and checked (<see cref="IndexFileUnit"/>): the arrays are the
    /// table's from here on. Its shapes are its own, by the ids its entries carry, not the process's.</summary>
    /// <para>The loader has checked that the Names entries come first (<see cref="IndexTiers"/>).</para>
    internal static ObjectTable FromParts(ObjectEntry[] entries, object?[] texts, ObjectShapes.Shape[] shapes, Dictionary<int, DateTime>? dates, ObjectDetails? details)
    {
        var names = 0;
        while (names < entries.Length && !IndexTiers.IsDetail(entries[names], shapes)) names++;
        return new(entries, texts, shapes, dates, details, names, -1, -1);
    }

    /// <summary>A table of parts <see cref="IndexUnitCodec"/> decoded and checked, whose texts are in their tiers' ranges
    /// (<see cref="TextsTiered"/>): Names' in <c>[0, nameTexts)</c>, those only Children names in <c>[nameTexts, childTextEnd)</c>.</summary>
    internal static ObjectTable FromParts(ObjectEntry[] entries, object?[] texts, ObjectShapes.Shape[] shapes, Dictionary<int, DateTime>? dates, ObjectDetails? details, int nameTexts,
        int childTextEnd, bool childrenCold = false, bool definitionsCold = false)
    {
        if (nameTexts < 0 || childTextEnd < nameTexts || childTextEnd > texts.Length) throw new ArgumentOutOfRangeException(nameof(nameTexts));
        var names = 0;
        while (names < entries.Length && !IndexTiers.IsDetail(entries[names], shapes)) names++;
        return new(entries, texts, shapes, dates, details, names, nameTexts, childTextEnd, childrenCold, definitionsCold);
    }

    /// <summary>The type of the column, parameter or scalar function at <paramref name="at"/>, or null.</summary>
    public TypedDetail? Typed(int at) => Kind(at) == "synonym" ? null : details?.Typed(at, texts);
    public string? SynonymTarget(int at) => Kind(at) == "synonym" ? details?.SynonymTarget(at, texts) : null;

    /// <summary>The columns of the index or key at <paramref name="at"/> (empty when it has none).</summary>
    public KeyColumn[] KeyColumns(int at) => details?.Keys(at) ?? [];

    /// <summary>The table the foreign key at <paramref name="at"/> references, or -1.</summary>
    public int Referenced(int at) => details?.Referenced(at) ?? -1;

    public int Count => entries.Length;
    /// <summary>The texts the entries name, one slot each (a text in two ranges has two): strings, and <see cref="PackedText"/>s for long definitions (null where one was
    /// given back, see <see cref="WithTexts"/>).</summary>
    public IReadOnlyList<object?> Texts => texts;
    /// <summary>The shapes the entries' ids index (for a per-search lookup such as which kinds a search keeps).</summary>
    public IReadOnlyList<ObjectShapes.Shape> Shapes => shapes;

    public ushort ShapeOf(int at) => entries[at].Shape;
    public string Kind(int at) => shapes[entries[at].Shape].Kind;
    public string Folder(int at) => shapes[entries[at].Shape].Folder;
    public string? Subtype(int at) => shapes[entries[at].Shape].Subtype;
    public string Name(int at) => (string)texts[entries[at].Name]!;
    public string? Schema(int at) => (string?)Text(entries[at].Schema);
    /// <summary>The definition as the table holds it (a string, or a <see cref="PackedText"/>), or null: a search reads it through
    /// <see cref="DefinitionText.Read"/>.</summary>
    public object? StoredDefinition(int at) => Text(entries[at].Definition);
    /// <summary>The definition as a string (unpacked): for records and checks, never a search's scan.</summary>
    public string? Definition(int at) => Text(entries[at].Definition) is { } stored ? DefinitionText.ToText(stored) : null;
    public bool HasDefinition(int at) => entries[at].Definition >= 0;
    public bool DefinitionCut(int at) => (entries[at].Flags & CutFlag) != 0;
    public bool System(int at) => (entries[at].Flags & SystemFlag) != 0;
    public DateTime? Modified(int at) => Date(entries[at].Modified, at, dates);
    /// <summary>A child's parent (a column's table, a parameter's procedure), or -1.</summary>
    public int Parent(int at) => (entries[at].Flags & ChildFlag) != 0 ? entries[at].Owner : -1;
    /// <summary>The table a history table, or a history table's child, is shown below, or -1.</summary>
    public int Via(int at)
    {
        ref readonly var entry = ref entries[at];
        // A child's parent is never a child itself, so its owner is the table it is shown below, if any.
        return (entry.Flags & ChildFlag) == 0 ? entry.Owner : entries[entry.Owner].Owner;
    }
    public string? ParentKind(int at) => Parent(at) is var parent and >= 0 ? Kind(parent) : null;
    public string? ParentSchema(int at) => Parent(at) is var parent and >= 0 ? Schema(parent) : null;
    public string? ParentName(int at) => Parent(at) is var parent and >= 0 ? Name(parent) : null;
    public string? ParentFolder(int at) => Parent(at) is var parent and >= 0 ? Folder(parent) : null;

    /// <summary>What the results show and a name search with a dot matches: schema.name, or the parent's for a child (including a package parameter's package name).</summary>
    public string Label(int at) => Parent(at) is var parent and >= 0
        ? (Schema(parent) is { } ps ? ps + "." : "") + Name(parent) + "." + (Schema(at) is { } s ? s + "." : "") + Name(at)
        : Schema(at) is { } schema ? schema + "." + Name(at) : Name(at);

    /// <summary><see cref="Label"/>'s length, without building it: a search reads it for every name it scans.</summary>
    public int LabelLength(int at)
    {
        ref readonly var entry = ref entries[at];
        var name = ((string)texts[entry.Name]!).Length;
        if ((entry.Flags & ChildFlag) != 0)
        {
            ref readonly var parent = ref entries[entry.Owner];
            var parentLen = (parent.Schema >= 0 ? ((string)texts[parent.Schema]!).Length + 1 : 0) + ((string)texts[parent.Name]!).Length + 1;
            var ownSchemaLen = entry.Schema >= 0 ? ((string)texts[entry.Schema]!).Length + 1 : 0;
            return parentLen + ownSchemaLen + name;
        }
        return entry.Schema >= 0 ? ((string)texts[entry.Schema]!).Length + 1 + name : name;
    }

    private object? Text(int id) => id < 0 ? null : texts[id];

    /// <summary>The object as a record: for checks and diagnostics, never a search's scan.</summary>
    public IndexedObject Row(int at)
    {
        var via = Via(at);
        return new(Kind(at), Folder(at), Schema(at), Name(at), ParentKind(at), ParentSchema(at), ParentName(at), Modified(at), Definition(at), DefinitionCut(at), System(at),
            Subtype(at), ParentFolder(at), via >= 0 ? Row(via) : null);
    }

    public IEnumerable<IndexedObject> Rows()
    {
        for (var at = 0; at < entries.Length; at++) yield return Row(at);
    }

    /// <summary>This table with each text swapped for <paramref name="swap"/>'s (the pool's copy). Where the swap answers null for
    /// a definition, the entries that named it keep no definition. A text that is also a name must be swapped.</summary>
    public ObjectTable WithTexts(object?[] swap)
    {
        var copy = (ObjectEntry[])entries.Clone();
        for (var at = 0; at < copy.Length; at++)
        {
            if (copy[at].Name >= 0 && swap[copy[at].Name] is null || copy[at].Schema >= 0 && swap[copy[at].Schema] is null) throw new ArgumentException("A name has no text.");
            if (copy[at].Definition >= 0 && swap[copy[at].Definition] is null) { copy[at].Definition = -1; copy[at].Flags &= unchecked((byte)~CutFlag); }
        }
        return new(copy, swap, shapes, dates, details, NamesCount, NameTextCount, ChildTextEnd, ChildrenCold, DefinitionsCold);
    }

    /// <summary>For each text, whether an entry names it as a name or schema (as against only as a definition).</summary>
    public bool[] NameTexts()
    {
        var names = new bool[texts.Length];
        foreach (var entry in entries)
        {
            names[entry.Name] = true;
            if (entry.Schema >= 0) names[entry.Schema] = true;
        }
        if (details is not null)
            foreach (var id in details.TextIds()) names[id] = true;
        return names;
    }

    /// <summary>For each text, whether it is a definition: one an entry names as its definition, or a packed one (only definitions
    /// are packed), which a read may have pooled for a row it then left out.</summary>
    public bool[] DefinitionTexts()
    {
        var definitions = new bool[texts.Length];
        foreach (var entry in entries)
            if (entry.Definition >= 0) definitions[entry.Definition] = true;
        for (var id = 0; id < texts.Length; id++)
            if (texts[id] is PackedText) definitions[id] = true;
        return definitions;
    }

    private static uint Encode(DateTime? value)
    {
        if (value is not { } date) return 0;
        var seconds = (date - DateTime.UnixEpoch).Ticks / TimeSpan.TicksPerSecond;
        return date >= DateTime.UnixEpoch && seconds < uint.MaxValue ? (uint)(seconds + 1) : uint.MaxValue;
    }

    private static DateTime? Date(uint value, int at, Dictionary<int, DateTime>? dates) => value switch
    {
        0 => null,
        uint.MaxValue => dates![at],
        _ => DateTime.UnixEpoch.AddSeconds(value - 1)
    };

    /// <summary>A table of <paramref name="rows"/> as they are (for checks, benchmarks and tests): a child's parent is the row
    /// before it with the parent's kind, schema and name that is not itself a child, and a history table's Via is found by equality.
    /// A child whose parent is not among the rows, or a Via that is not, is refused.</summary>
    public static ObjectTable Of(IEnumerable<IndexedObject> rows)
    {
        var list = rows.ToList();
        var builder = new Builder();
        foreach (var row in list)
        {
            builder.Text(row.Name);
            if (row.Schema is not null) builder.Text(row.Schema);
        }
        // Definitions are held as a read holds them: packed when long.
        var held = new Dictionary<string, object>(StringComparer.Ordinal);
        foreach (var row in list)
            if (row.Definition is { } definition && !held.ContainsKey(definition)) builder.Text(held[definition] = DefinitionText.Hold(definition));
        var parents = new Dictionary<(string, string?, string), int>();
        for (var at = 0; at < list.Count; at++)
        {
            var row = list[at];
            var added = builder.Add(row);
            if (row.Definition is not null) builder.SetDefinition(added, held[row.Definition], row.DefinitionCut);
            if (row.ParentName is null) { parents.TryAdd((row.Kind, row.Schema, row.Name), added); continue; }
            if (!parents.TryGetValue((row.ParentKind!, row.ParentSchema, row.ParentName), out var parent)) throw new ArgumentException("A child's parent is not in the table: " + row.Label);
            builder.Attach(added, parent, row.System);
        }
        for (var at = 0; at < list.Count; at++)
            if (list[at] is { ParentName: null, Via: { } via })
            {
                var found = list.FindIndex(row => row == via);
                if (found < 0) throw new ArgumentException("A history table's table is not in the table: " + list[at].Label);
                builder.SetVia(at, found);
            }
        return builder.Build();
    }

    /// <summary>Builds a table: texts first take ids, then entries name them. Entries may be attached to their owner later (a read
    /// places children once every parent is read) and removed (a child whose parent the login cannot see); <see cref="Build"/>
    /// leaves removed entries out.</summary>
    internal sealed class Builder
    {
        private ObjectEntry[] entries = new ObjectEntry[64];
        private readonly List<object?> texts = [];
        private readonly Dictionary<string, int> ids = new(StringComparer.Ordinal);
        private readonly Dictionary<PackedText, int> packedIds = [];
        private Dictionary<int, DateTime>? dates;
        private ObjectDetails.Builder? details;
        private int removed;
        /// <summary>The last <see cref="Build"/>'s renumbering of entries (-1 for a removed entry) and of the texts that are names.</summary>
        private int[]? built, builtTexts;
        /// <summary>Texts the Names tier names beside its entries' names and schemas: BigQuery's facts (<see cref="NameText"/>).</summary>
        private readonly List<int> nameTexts = [];

        /// <summary>The entry <paramref name="at"/> became in the table the last <see cref="Build"/> made, or -1 when it was left out.</summary>
        public int BuiltAt(int at) => built is null ? at : built[at];

        /// <summary>The id the name text <paramref name="id"/> (an entry's, a type's or one <see cref="NameText"/> marked) took in the
        /// table the last <see cref="Build"/> made.</summary>
        public int BuiltText(int id) => builtTexts is null ? id : builtTexts[id];

        /// <summary>Marks the text <paramref name="id"/> as one the Names tier names though no entry does (an object's facts).</summary>
        public void NameText(int id) => nameTexts.Add(id);

        /// <summary>The texts the last <see cref="Build"/> holds twice, once in the Children range and once in the Definitions range:
        /// a pooled read takes a second reference to each, since each slot gives one back.</summary>
        public IReadOnlyList<object> Duplicated { get; private set; } = [];

        public int Count { get; private set; }
        /// <summary>Every text that took an id, in id order.</summary>
        public IReadOnlyList<object?> Texts => texts;

        /// <summary>The id of <paramref name="value"/>, taking one when it has none.</summary>
        public int Text(string value)
        {
            if (ids.TryGetValue(value, out var id)) return id;
            ids[value] = texts.Count;
            texts.Add(value);
            return texts.Count - 1;
        }

        /// <summary>The id of a packed definition, taking one when it has none.</summary>
        public int Text(PackedText value)
        {
            if (packedIds.TryGetValue(value, out var id)) return id;
            packedIds[value] = texts.Count;
            texts.Add(value);
            return texts.Count - 1;
        }

        /// <summary>The id of a text of either form.</summary>
        public int Text(object value) => value is string text ? Text(text) : Text((PackedText)value);

        public bool TryText(PackedText value, out PackedText held)
        {
            if (packedIds.TryGetValue(value, out var id)) { held = (PackedText)texts[id]!; return true; }
            held = value;
            return false;
        }

        public bool TryText(string value, out string held)
        {
            if (ids.TryGetValue(value, out var id)) { held = (string)texts[id]!; return true; }
            held = "";
            return false;
        }

        public bool TryText(ReadOnlySpan<char> value, out string held)
        {
            if (ids.GetAlternateLookup<ReadOnlySpan<char>>().TryGetValue(value, out var id)) { held = (string)texts[id]!; return true; }
            held = "";
            return false;
        }

        /// <summary>Adds <paramref name="row"/>, whose texts already have ids; its parent and Via are attached separately.</summary>
        public int Add(IndexedObject row) =>
            Add(row.Kind, row.Folder, row.Subtype, row.Schema, row.Name, row.Modified, row.System);

        public int Add(string kind, string folder, string? subtype, string? schema, string name, DateTime? modified, bool system)
        {
            if (Count == entries.Length) Array.Resize(ref entries, entries.Length * 2);
            var encoded = Encode(modified);
            if (encoded == uint.MaxValue) (dates ??= [])[Count] = modified!.Value;
            entries[Count] = new ObjectEntry
            {
                Name = ids[name], Schema = schema is null ? -1 : ids[schema], Owner = -1, Definition = -1, Modified = encoded,
                Shape = ObjectShapes.Id(kind, folder, subtype), Flags = system ? SystemFlag : (byte)0
            };
            return Count++;
        }

        public string Kind(int at) => ObjectShapes.Snapshot[entries[at].Shape].Kind;
        public string Folder(int at) => ObjectShapes.Snapshot[entries[at].Shape].Folder;
        public string? Subtype(int at) => ObjectShapes.Snapshot[entries[at].Shape].Subtype;
        public bool HasSchema(int at) => entries[at].Schema >= 0;
        public bool System(int at) => (entries[at].Flags & SystemFlag) != 0;
        public bool Removed(int at) => (entries[at].Flags & RemovedFlag) != 0;
        public bool HasDefinition(int at) => entries[at].Definition >= 0;

        /// <summary>The read's details (types, index and key columns), started on first use.</summary>
        public ObjectDetails.Builder Details => details ??= new();

        /// <summary>The id a text already has (a name or schema), for the details.</summary>
        public int Id(string value) => ids[value];

        /// <summary>Makes <paramref name="at"/> a child of <paramref name="parent"/>, with the system flag a child takes from it.</summary>
        public void Attach(int at, int parent, bool system)
        {
            entries[at].Owner = parent;
            entries[at].Flags = (byte)((entries[at].Flags & ~SystemFlag & ~ChildFlag) | ChildFlag | (system ? SystemFlag : 0));
        }

        /// <summary>Names the table a history table is shown below.</summary>
        public void SetVia(int at, int table) => entries[at].Owner = table;

        /// <summary>Gives <paramref name="at"/> its definition (a string or a packed text that already has an id).</summary>
        public void SetDefinition(int at, object text, bool cut)
        {
            entries[at].Definition = text is string value ? ids[value] : packedIds[(PackedText)text];
            entries[at].Flags = (byte)(cut ? entries[at].Flags | CutFlag : entries[at].Flags & ~CutFlag);
        }

        public void Remove(int at)
        {
            if (Removed(at)) return;
            entries[at].Flags |= RemovedFlag;
            removed++;
        }

        /// <summary>The table, without removed entries (or entries whose owner was removed), laid out by tier (<see cref="IndexTiers"/>):
        /// a stable partition puts the Names entries first and the detail children after them, each in the order added, and the
        /// texts are numbered in their tiers' ranges. Owners, dates and details follow; <see cref="BuiltAt"/> and <see cref="BuiltText"/>
        /// map what the caller kept by the old numbers (BigQuery's facts, descriptions and shards, a listing's entries).</summary>
        public ObjectTable Build()
        {
            // An owner removed after its child was attached takes the child with it (a child's own owner is never a child).
            for (var pass = 0; pass < 2 && removed > 0; pass++)
                for (var at = 0; at < Count; at++)
                    if (!Removed(at) && entries[at].Owner >= 0 && Removed(entries[at].Owner)) Remove(at);
            var shapes = ObjectShapes.Snapshot;
            var names = 0;
            for (var at = 0; at < Count; at++)
                if (!Removed(at) && !IndexTiers.IsDetail(entries[at], shapes)) names++;
            var map = new int[Count];
            var kept = new ObjectEntry[Count - removed];
            Dictionary<int, DateTime>? keptDates = null;
            for (int at = 0, name = 0, child = names; at < Count; at++)
            {
                if (Removed(at)) { map[at] = -1; continue; }
                var to = map[at] = IndexTiers.IsDetail(entries[at], shapes) ? child++ : name++;
                kept[to] = entries[at];
                if (kept[to].Modified == uint.MaxValue) (keptDates ??= [])[to] = dates![at];
            }
            for (var at = 0; at < kept.Length; at++)
                if (kept[at].Owner >= 0) kept[at].Owner = map[kept[at].Owner];

            // The texts' tiers, by the old ids, then their numbers: Names' range, then Children's, then Definitions', each in the
            // order the texts were added. A text Children and Definitions both name and Names does not takes a number in each.
            var tiers = new IndexTier[texts.Count];
            IndexTiers.MarkNames(kept.AsSpan(0, names), nameTexts, tiers);
            IndexTiers.MarkChildren(kept.AsSpan(names), details?.TextIds(), tiers);
            IndexTiers.MarkDefinitions(kept, tiers);
            var ranges = new IndexTier[texts.Count];
            int nameEnd = 0, childOnly = 0, definitionOnly = 0;
            for (var id = 0; id < texts.Count; id++)
            {
                ranges[id] = IndexTiers.Range(tiers[id], texts[id] is PackedText);
                if (ranges[id] == IndexTier.Names) nameEnd++;
                else if (ranges[id] == IndexTier.Children) childOnly++;
                if (ranges[id] != IndexTier.Names && (ranges[id] == IndexTier.Definitions || (tiers[id] & IndexTier.Definitions) != 0)) definitionOnly++;
            }
            var childEnd = nameEnd + childOnly;
            var textMap = new int[texts.Count];
            var definitionMap = new int[texts.Count];
            var laid = new object?[childEnd + definitionOnly];
            var duplicated = new List<object>();
            for (int id = 0, nextName = 0, nextChild = nameEnd, nextDefinition = childEnd; id < texts.Count; id++)
            {
                textMap[id] = definitionMap[id] = -1;
                if (ranges[id] == IndexTier.Names) textMap[id] = definitionMap[id] = nextName++;
                else
                {
                    if (ranges[id] == IndexTier.Children) textMap[id] = nextChild++;
                    if (ranges[id] == IndexTier.Definitions || (tiers[id] & IndexTier.Definitions) != 0) definitionMap[id] = nextDefinition++;
                    if (textMap[id] >= 0 && definitionMap[id] >= 0) duplicated.Add(texts[id]!);
                }
                if (textMap[id] >= 0) laid[textMap[id]] = texts[id];
                if (definitionMap[id] >= 0) laid[definitionMap[id]] = texts[id];
            }
            for (var at = 0; at < kept.Length; at++)
            {
                ref var entry = ref kept[at];
                entry.Name = textMap[entry.Name];
                if (entry.Schema >= 0) entry.Schema = textMap[entry.Schema];
                if (entry.Definition >= 0) entry.Definition = definitionMap[entry.Definition];
            }
            var keptDetails = details?.Build(at => map[at], id => textMap[id]);
            built = map;
            builtTexts = textMap;
            Duplicated = duplicated;
            return new(kept, laid, shapes, keptDates, keptDetails, names, nameEnd, childEnd);
        }

        /// <summary>Forgets every entry and text (after the read handed them over or gave them back).</summary>
        public void Clear()
        {
            entries = new ObjectEntry[64];
            texts.Clear();
            ids.Clear();
            packedIds.Clear();
            dates = null;
            details = null;
            removed = 0;
            built = builtTexts = null;
            nameTexts.Clear();
            Duplicated = [];
            Count = 0;
        }
    }
}
