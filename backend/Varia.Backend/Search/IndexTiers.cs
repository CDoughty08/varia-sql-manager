namespace Varia.Backend.Search;

/// <summary>The tiers a unit's index is split into (docs/object-search.md, Index layout): Names (every entry but the detail
/// children, their names and schemas, BigQuery's lean facts), Children (the detail children, all of <see cref="ObjectDetails"/>,
/// BigQuery's descriptions) and Definitions (every entry's definition). A text's tier is the set of tiers that name it.</summary>
[Flags]
internal enum IndexTier : byte
{
    None = 0,
    Names = 1,
    Children = 2,
    Definitions = 4
}

/// <summary>
/// Which tier each entry and text of a table belongs to, and each provider's numbering of its kinds. <see cref="ObjectTable.Builder"/>
/// lays a table out by these rules: the Names entries in <c>[0, NamesCount)</c>, the detail children after them, each in the order
/// it was added; and the texts in three ranges, Names' first, then those only Children names, then those only Definitions names. A
/// lower tier's entries name texts in its own range or down in Names, never in the other's: a text both name and Names does not is
/// held twice, once in each range, each slot with its own <see cref="StringPool"/> reference.
/// </summary>
internal static class IndexTiers
{
    /// <summary>Whether a child of this kind is a detail child, which the Children tier holds (and a read without children leaves
    /// out): columns, indexes, statistics, parameters and a BigQuery table's columns. Keys, constraints and DML triggers stay in
    /// Names.</summary>
    public static bool DetailChild(string kind) => kind is "column" or "index" or "statistic" or "parameter" or "bqColumn";

    public static bool IsDetail(in ObjectEntry entry, IReadOnlyList<ObjectShapes.Shape> shapes) =>
        (entry.Flags & ObjectTable.ChildFlag) != 0 && DetailChild(shapes[entry.Shape].Kind);

    // ---- Classifiers: each marks the texts its own tier names, from what that tier holds. A text's tier is not NameTexts()'s
    // view, which counts ObjectDetails' type names as names: those are the Children tier's.

    /// <summary>Marks the texts the Names tier names: its entries' names and schemas, and the names' facts (a BigQuery object's
    /// partitioning, clustering and signature, <paramref name="facts"/>).</summary>
    public static void MarkNames(ReadOnlySpan<ObjectEntry> names, IEnumerable<int>? facts, IndexTier[] tiers)
    {
        foreach (ref readonly var entry in names)
        {
            tiers[entry.Name] |= IndexTier.Names;
            if (entry.Schema >= 0) tiers[entry.Schema] |= IndexTier.Names;
        }
        if (facts is null) return;
        foreach (var id in facts)
            if (id >= 0) tiers[id] |= IndexTier.Names;
    }

    /// <summary>Marks the texts the Children tier names: the detail children's names and schemas, and the type names and schemas
    /// of the details (<paramref name="types"/>), whichever entries they type.</summary>
    public static void MarkChildren(ReadOnlySpan<ObjectEntry> children, IEnumerable<int>? types, IndexTier[] tiers)
    {
        foreach (ref readonly var entry in children)
        {
            tiers[entry.Name] |= IndexTier.Children;
            if (entry.Schema >= 0) tiers[entry.Schema] |= IndexTier.Children;
        }
        if (types is null) return;
        foreach (var id in types)
            if (id >= 0) tiers[id] |= IndexTier.Children;
    }

    /// <summary>Marks the texts the Definitions tier names: every entry's definition, a Names entry's or a detail child's.</summary>
    public static void MarkDefinitions(ReadOnlySpan<ObjectEntry> entries, IndexTier[] tiers)
    {
        foreach (ref readonly var entry in entries)
            if (entry.Definition >= 0) tiers[entry.Definition] |= IndexTier.Definitions;
    }

    /// <summary>The range a text of these tiers is held in: Names when Names names it, else Children, else Definitions. A text no
    /// tier names (a SQL Server read's name of a row it then left out) is held as a name, or as a definition when it is packed.</summary>
    public static IndexTier Range(IndexTier tiers, bool packed) =>
        (tiers & IndexTier.Names) != 0 ? IndexTier.Names : (tiers & IndexTier.Children) != 0 ? IndexTier.Children : (tiers & IndexTier.Definitions) != 0 || packed ? IndexTier.Definitions : IndexTier.Names;

    /// <summary>Why <paramref name="table"/> (with <paramref name="facts"/> when it is BigQuery's) is not laid out by tier, or null:
    /// the Names entries first, the texts in their three ranges, each range named only by its tier, and the lower tiers naming
    /// only their own range or Names. A table loaded from a file has its entries laid out but not its texts, whose order is the
    /// file's (<see cref="ObjectTable.TextsTiered"/>), and only the entries are checked then.</summary>
    public static string? Problem(ObjectTable table, BigQueryFacts? facts = null)
    {
        var entries = table.Entries;
        var shapes = table.Shapes;
        var names = table.NamesCount;
        for (var at = 0; at < entries.Length; at++)
            if (IsDetail(entries[at], shapes) != at >= names) return "entry " + at + " is " + (at >= names ? "a Names entry among the detail children" : "a detail child among the Names entries");
        for (var at = 0; at < entries.Length; at++)
            if (entries[at].Owner >= names) return "entry " + at + " is owned by a detail child";
        if (facts is not null && facts.Length != names) return "the facts cover " + facts.Length + " entries, not the " + names + " Names entries";
        if (!table.TextsTiered) return null;
        var (nameEnd, childEnd, count) = (table.NameTextCount, table.ChildTextEnd, table.Texts.Count);
        var tiers = new IndexTier[count];
        MarkNames(entries[..names], facts?.TextIds(), tiers);
        MarkChildren(entries[names..], table.Details?.TextIds(), tiers);
        MarkDefinitions(entries, tiers);
        bool In(int id, int from, int to) => id >= from && id < to;
        for (var at = 0; at < entries.Length; at++)
        {
            ref readonly var entry = ref entries[at];
            var nameRange = at < names ? (0, nameEnd) : (0, childEnd);
            if (!In(entry.Name, nameRange.Item1, nameRange.Item2) || entry.Schema >= 0 && !In(entry.Schema, nameRange.Item1, nameRange.Item2))
                return "entry " + at + " names a text outside its tier's range";
            if (entry.Definition >= 0 && !In(entry.Definition, 0, nameEnd) && !In(entry.Definition, childEnd, count)) return "entry " + at + "'s definition is in the Children range";
        }
        foreach (var id in table.Details?.TextIds() ?? [])
            if (!In(id, 0, childEnd)) return "a type names a text outside the Children range";
        foreach (var id in facts?.TextIds() ?? [])
            if (id >= 0 && !In(id, 0, nameEnd)) return "a fact names a text outside the Names range";
        for (var id = 0; id < count; id++)
        {
            var range = Range(tiers[id], table.Texts[id] is PackedText);
            var held = id < nameEnd ? IndexTier.Names : id < childEnd ? IndexTier.Children : IndexTier.Definitions;
            // A text in a lower range that Names also names would be held twice where one copy does.
            if (held != IndexTier.Names && (tiers[id] & IndexTier.Names) != 0) return "text " + id + " is named by Names but held in a lower range";
            if (held == IndexTier.Children && (tiers[id] & IndexTier.Children) == 0 || held == IndexTier.Definitions && (tiers[id] & IndexTier.Definitions) == 0 && table.Texts[id] is not PackedText)
                return "text " + id + " is held in a range no entry of its tier names it from";
            if (held == IndexTier.Names && range != IndexTier.Names) return "text " + id + " is held among the names but only a lower tier names it";
        }
        return null;
    }

    // ---- Kinds: each provider numbers its own kinds, so a unit's kinds fit one 64-bit mask.

    /// <summary>The most kinds one provider may number: a unit's kinds are one 64-bit mask.</summary>
    public const int MaskBits = 64;

    /// <summary>A provider's kinds, in the order their bits are numbered: SQL Server's indexed kinds (<see cref="ObjectSearchService.Kinds"/>),
    /// and BigQuery's with the subtype variants each a bit of their own (<see cref="ObjectSearchService.BigQueryKinds"/>), so a scan
    /// can skip a dataset by a subtype chip as well as by a kind.</summary>
    public static IReadOnlyList<string> KindsOf(IndexProvider provider) => provider == IndexProvider.BigQuery ? ObjectSearchService.BigQueryKinds : ObjectSearchService.Kinds;

    /// <summary>The bit an object of <paramref name="kind"/> and <paramref name="subtype"/> sets in its provider's mask, or -1 for a
    /// kind the provider does not index. A BigQuery object whose kind and subtype are a variant (<see cref="SearchQuery.Variants"/>)
    /// sets the variant's bit, not the kind's, as <see cref="SearchQuery.Keeps"/> keeps it.</summary>
    public static int KindBit(IndexProvider provider, string kind, string? subtype)
    {
        var kinds = KindsOf(provider);
        if (provider == IndexProvider.BigQuery && subtype is not null)
        {
            var variant = kind + ":" + subtype;
            if (Array.IndexOf(SearchQuery.Variants, variant) >= 0) return IndexOf(kinds, variant);
        }
        return IndexOf(kinds, kind);
    }

    private static int IndexOf(IReadOnlyList<string> kinds, string kind)
    {
        for (var at = 0; at < kinds.Count; at++)
            if (string.Equals(kinds[at], kind, StringComparison.Ordinal)) return at < MaskBits ? at : -1;
        return -1;
    }

    /// <summary>The kinds <paramref name="table"/> holds, as its provider's mask.</summary>
    public static ulong KindMask(ObjectTable table, IndexProvider provider)
    {
        var shapes = table.Shapes;
        var bits = new int[shapes.Count];
        for (var shape = 0; shape < bits.Length; shape++) bits[shape] = KindBit(provider, shapes[shape].Kind, shapes[shape].Subtype);
        var mask = 0UL;
        for (var at = 0; at < table.Count; at++)
            if (bits[table.ShapeOf(at)] is var bit and >= 0) mask |= 1UL << bit;
        return mask;
    }

    /// <summary>The kinds a search's filter keeps, as <paramref name="provider"/>'s mask: every bit when it names none.</summary>
    public static ulong KindMask(IReadOnlySet<string>? kinds, IndexProvider provider)
    {
        if (kinds is null) return ulong.MaxValue;
        var mask = 0UL;
        var own = KindsOf(provider);
        for (var at = 0; at < own.Count && at < MaskBits; at++)
            if (kinds.Contains(own[at])) mask |= 1UL << at;
        return mask;
    }
}
