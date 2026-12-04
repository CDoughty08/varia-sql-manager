using System.Runtime.CompilerServices;
using Varia.Backend.Search;
using static Varia.Backend.Tests.IndexFileChecks;

namespace Varia.Backend.Tests;

/// <summary>
/// The index's tier layout (docs/object-search.md, Index layout): the Names entries first and the detail children after them, the
/// texts in their three ranges with a text both lower tiers name held twice, BigQuery's facts as one packed slot per Names entry
/// and its descriptions and shards following the entries they belong to, and each provider's kinds numbered within one mask.
/// </summary>
internal static class IndexTierChecks
{
    public static async Task RunAsync(Action<bool, string> check)
    {
        await SqlServer(check);
        BigQuery(check);
        await Duplicates(check);
        Slots(check);
        Kinds(check);
    }

    private static string Name(ObjectTable table, int at) => (string)table.Texts[table.Entries[at].Name]!;

    /// <summary>Every slot of the table's texts holds one pool reference, so dropping the table gives each back.</summary>
    private static long Slots(ObjectTable table) => table.Texts.Count(text => text is not null);

    private static async Task SqlServer(Action<bool, string> check)
    {
        foreach (var (children, definitions) in new[] { (true, true), (false, true), (true, false) })
        {
            var world = new World();
            var unit = await Database(world, children, definitions);
            var table = unit.Table;
            var details = Enumerable.Range(0, table.Count).Count(at => IndexTiers.IsDetail(table.Entries[at], table.Shapes));
            check(IndexTiers.Problem(table) is null && table.TextsTiered && table.NamesCount == table.Count - details && (children ? details > 0 : details == 0)
                && table.NameTextCount <= table.ChildTextEnd && table.ChildTextEnd <= table.Texts.Count && world.Pool.Stats.References == Slots(table),
                $"a SQL Server read (children {children}, definitions {definitions}) lays its Names entries first and its texts in their tiers' ranges, each slot holding a reference: {IndexTiers.Problem(table)}, {table.NamesCount} of {table.Count} names, {world.Pool.Stats.References} references for {Slots(table)} slots");
            if (children && definitions)
            {
                // Pinned apart from the classifiers Build and Problem share: a schema is a name, a system type's name only a
                // column's type (Children), a long definition only Definitions'.
                int Id(Func<object?, bool> match) => Enumerable.Range(0, table.Texts.Count).Single(id => match(table.Texts[id]));
                var (schema, type, packed) = (Id(text => text is "dbo"), Id(text => text is "nvarchar"), Enumerable.Range(0, table.Texts.Count).First(id => table.Texts[id] is PackedText));
                check(schema < table.NameTextCount && type >= table.NameTextCount && type < table.ChildTextEnd && packed >= table.ChildTextEnd,
                    $"a SQL Server read holds a schema among the names, a type's name in the Children range and a long definition in the Definitions range: {schema}, {type}, {packed} of {table.NameTextCount}/{table.ChildTextEnd}/{table.Texts.Count}");
                // And the check refuses a table whose detail child comes before a Names entry.
                var entries = table.Entries.ToArray();
                var first = Array.FindIndex(entries, entry => IndexTiers.IsDetail(entry, table.Shapes));
                (entries[0], entries[first]) = (entries[first], entries[0]);
                check(IndexTiers.Problem(ObjectTable.FromParts(entries, [.. table.Texts], [.. table.Shapes], null, null)) is { } refused && refused.Contains("among the detail children", StringComparison.Ordinal),
                    "the layout check refuses a table with a Names entry among its detail children");
            }
            world.Connection.Abandon(unit);
            check(world.Empty, $"and a SQL Server read (children {children}, definitions {definitions}) gives every reference back");
        }
    }

    private static void BigQuery(Action<bool, string> check)
    {
        var world = new World();
        var entries = DatasetEntries();
        // A date-sharded group listed after the tables whose columns come before it: its entry moves when the columns go after
        // the names, and its group must move with it.
        var shards = new Varia.Backend.BigQueryShardsDto("events_", 3, "events_20240101", "events_20240103");
        entries.Add(new BigQueryEntry("bqTable", "bqTables", null, "events_", 1700000000000, null, Shards: shards));
        var unit = Dataset(world, entries);
        var (table, facts) = (unit.Table, unit.Facts!);
        check(IndexTiers.Problem(table, facts) is null && table.TextsTiered && facts.Length == table.NamesCount && facts.Objects == entries.Count && table.NamesCount < table.Count,
            $"a BigQuery read lays its Names entries first, with a fact slot for each of them: {IndexTiers.Problem(table, facts)}, {facts.Length} slots, {facts.Objects} objects of {entries.Count}, {table.NamesCount} of {table.Count} names");

        // Each object's facts, description and shards are found at the entry the built table gave it, though the columns read
        // between the objects moved every later one.
        var wrong = new List<string>();
        var moved = 0;
        foreach (var (entry, listed) in entries.Select((entry, listed) => (entry, listed)))
        {
            var at = Enumerable.Range(1, table.NamesCount - 1).Single(at => Name(table, at) == entry.Name);
            var fact = facts.Of(at);
            var detail = entry.Detail;
            string? Clipped(string? text) => text is null || text.Length <= BigQueryIndexLimits.FactChars ? text : text[..(BigQueryIndexLimits.FactChars - 1)] + "…";
            if (fact is not { } held || held.Created != entry.Created || held.Detailed != (detail is not null) || held.Signature != Clipped(detail?.Signature)
                || held.Partitioning != Clipped(detail?.Partitioning) || held.Clustering != Clipped(detail?.Clustering) || held.Rows != detail?.Rows)
                wrong.Add(entry.Name + " facts");
            if (facts.Description(at) != Clipped(detail?.Description is { Length: > 0 } text ? text : null)) wrong.Add(entry.Name + " description");
            if (!Equals(facts.Shards(at), entry.Shards)) wrong.Add(entry.Name + " shards");
            if (at != listed + 1) moved++;
            // A column's description is found at the column's own entry, among the detail children.
            foreach (var column in detail?.Columns ?? [])
            {
                var child = Enumerable.Range(table.NamesCount, table.Count - table.NamesCount).Single(child => table.Entries[child].Owner == at && Name(table, child) == column.Path);
                if (facts.Description(child) != Clipped(column.Description is { Length: > 0 } said ? said : null)) wrong.Add(entry.Name + "." + column.Path + " description");
            }
        }
        check(wrong.Count == 0 && moved == 0 && facts.Of(0) is null && facts.Entries().Count() == entries.Count && facts.ShardGroups.Count == entries.Count(entry => entry.Shards is not null),
            $"a BigQuery read's facts, descriptions and shards follow the entries the built table gives them: {string.Join(", ", wrong)}, {moved} objects out of listing order, {facts.Entries().Count()} with facts, {facts.ShardGroups.Count} shard groups");

        // A column's type text is the Children tier's, apart from the classifiers that laid it out.
        var int64 = Enumerable.Range(0, table.Texts.Count).Single(id => table.Texts[id] is "INTEGER" or "INT64");
        check(int64 >= table.NameTextCount && int64 < table.ChildTextEnd, $"a BigQuery read holds a column type's text in the Children range: {int64} of {table.NameTextCount}/{table.ChildTextEnd}");

        // The facts' texts are names: in the Names range, pooled, and one copy held however many objects (or datasets) share them.
        var factIds = facts.TextIds().Where(id => id >= 0).ToList();
        var again = Dataset(world, DatasetEntries());
        var shared = facts.Entries().Select(facts.Of).Select(fact => fact!.Value.Partitioning).OfType<string>().ToList();
        check(factIds.Count > 0 && factIds.All(id => id < table.NameTextCount) && shared.Count > 0
            && shared.All(text => again.Facts!.Entries().Select(again.Facts.Of).Any(other => ReferenceEquals(other!.Value.Partitioning, text))),
            $"a BigQuery read pools its objects' partitioning, clustering and signatures as names, one copy across datasets: {factIds.Count} fact texts, {shared.Count} partitionings");
        world.Connection.Abandon(again);
        world.Connection.Abandon(unit);
        check(world.Empty, "and the dataset gives every reference back");

        // A read without columns keeps no description (the Children tier's) but every fact.
        var bare = Dataset(world, DatasetEntries(), children: false);
        check(IndexTiers.Problem(bare.Table, bare.Facts) is null && bare.Table.NamesCount == bare.Table.Count && bare.Facts!.Descriptions.Count == 0
            && bare.Facts.Entries().Any(at => bare.Facts.Of(at) is { Signature: not null }),
            $"a BigQuery read without columns holds only Names entries and its facts, without descriptions: {IndexTiers.Problem(bare.Table, bare.Facts)}, {bare.Facts?.Descriptions.Count} descriptions");
        world.Connection.Abandon(bare);
    }

    /// <summary>A text a column and a definition both name, and no Names entry, is held in the Children range and in the
    /// Definitions range, each slot with its own reference and charged a slot of its own (the pool holds the string once).</summary>
    private static async Task Duplicates(Action<bool, string> check)
    {
        const string text = "orders_total";
        List<BigQueryEntry> Entries(bool shared) =>
        [
            new("bqView", "bqViews", null, "v", 1700000000000, null, Detail: new BigQueryDetail(null, 1700000000000, text, [new BigQueryColumn("n", false, "INT64", true, null)])),
            new("bqTable", "bqTables", null, "t", 1700000000000, null, Detail: new BigQueryDetail(null, 1700000000000, null, [new BigQueryColumn(shared ? text : "other_total", false, "INT64", true, null)]))
        ];
        var (world, alone) = (new World(), new World());
        var unit = Dataset(world, Entries(true));
        var apart = Dataset(alone, Entries(false));
        var table = unit.Table;
        var held = Enumerable.Range(0, table.Texts.Count).Where(id => table.Texts[id] is string held && held == text).ToList();
        var child = Enumerable.Range(table.NamesCount, table.Count - table.NamesCount).Single(at => Name(table, at) == text);
        var view = Enumerable.Range(0, table.NamesCount).Single(at => Name(table, at) == "v");
        check(IndexTiers.Problem(table, unit.Facts) is null && held.Count == 2 && held[0] >= table.NameTextCount && held[0] < table.ChildTextEnd && held[1] >= table.ChildTextEnd
            && table.Entries[child].Name == held[0] && table.Entries[view].Definition == held[1] && ReferenceEquals(table.Texts[held[0]], table.Texts[held[1]])
            && world.Pool.Stats.References == Slots(table) && unit.Bytes == apart.Bytes,
            $"a text a column and a definition name is held in each lower range with a reference and a charged slot each: at {string.Join(", ", held)} of ranges {table.NameTextCount}/{table.ChildTextEnd}/{table.Texts.Count}, {world.Pool.Stats.References} references for {Slots(table)} slots, {unit.Bytes} bytes against {apart.Bytes} with a text of its own");
        RoundTrip(check, unit, IndexUnitKind.Dataset, "a BigQuery dataset");
        world.Connection.Abandon(unit);
        alone.Connection.Abandon(apart);
        check(world.Empty && alone.Empty, "and dropping it gives both references back");

        // SQL Server: a read whose column is named as a default's text is, charged the same as a column of its own name.
        var (shared, own) = (new World(), new World());
        var sql = await Database(shared, sharedColumn: "((0))");
        var other = await Database(own, sharedColumn: "((1))");
        var sqlTable = sql.Table;
        var copies = Enumerable.Range(0, sqlTable.Texts.Count).Where(id => sqlTable.Texts[id] is "((0))").ToList();
        check(IndexTiers.Problem(sqlTable) is null && copies.Count == 2 && copies[0] >= sqlTable.NameTextCount && copies[0] < sqlTable.ChildTextEnd && copies[1] >= sqlTable.ChildTextEnd
            && shared.Pool.Stats.References == Slots(sqlTable) && sql.Bytes == other.Bytes && sql.Pooled.Length == other.Pooled.Length,
            $"a SQL Server read holds a text a column and a definition share in each lower range, with a reference and a charged slot each: at {string.Join(", ", copies)}, {shared.Pool.Stats.References} references for {Slots(sqlTable)} slots, {sql.Bytes} bytes against {other.Bytes}");
        RoundTrip(check, sql, IndexUnitKind.Database, "a SQL Server database");
        shared.Connection.Abandon(sql);
        own.Connection.Abandon(other);
        check(shared.Empty && own.Empty, "and dropping the SQL Server read gives both references back");

        // SQL Server: a builder's table with the same sharing, built directly.
        var builder = new ObjectTable.Builder();
        builder.Text("dbo");
        builder.Text("Orders");
        builder.Text("V");
        builder.Text(text);
        var orders = builder.Add("table", "tables", null, "dbo", "Orders", null, false);
        var column = builder.Add("column", "columns", null, null, text, null, false);
        builder.Attach(column, orders, false);
        var v = builder.Add("view", "views", null, "dbo", "V", null, false);
        builder.SetDefinition(v, text, false);
        var built = builder.Build();
        check(IndexTiers.Problem(built) is null && builder.Duplicated.Count == 1 && built.Texts.Count(held => held is string s && s == text) == 2
            && built.NamesCount == 2 && Name(built, builder.BuiltAt(column)) == text && builder.BuiltAt(v) == 1 && builder.BuiltAt(column) == 2,
            $"a built table holds a text a column and a definition share in both lower ranges, and maps entries past the moved column: {IndexTiers.Problem(built)}, {builder.Duplicated.Count} duplicated");
    }

    /// <summary>A unit holding a duplicated text, saved and loaded into an empty world, with and without children: the load holds
    /// a reference for each slot it keeps and charges what the read did, and gives every one back.</summary>
    private static void RoundTrip(Action<bool, string> check, DatabaseIndex unit, IndexUnitKind kind, string what)
    {
        var file = Save(unit, kind, IndexFileProtection.Encrypted(TestKey));
        foreach (var children in new[] { true, false })
        {
            var world = new World();
            var loaded = Load(world, file, kind, IndexFileProtection.Encrypted(TestKey), children: children);
            var back = loaded.Value;
            check(back is not null && IndexTiers.Problem(back.Table, back.Facts) is null && world.Pool.Stats.References == Slots(back.Table)
                && (!children || back.Bytes == unit.Bytes && back.Pooled.Length == unit.Pooled.Length && back.Table.Texts.Count == unit.Table.Texts.Count),
                $"{what} holding a text in two ranges loads (children {children}) with a reference for each slot it keeps: {loaded.Problem}, {back?.Bytes} bytes against {unit.Bytes}, {world.Pool.Stats.References} references for {(back is null ? 0 : Slots(back.Table))} slots");
            if (back is not null) world.Connection.Abandon(back);
            check(world.Empty, $"and {what} loaded (children {children}) gives every reference back");
        }
    }

    private static void Slots(Action<bool, string> check)
    {
        // The facts are one array of plain slots: its real size is what the read charges.
        var before = GC.GetAllocatedBytesForCurrentThread();
        var array = new BigQueryFactSlot[1000];
        var took = GC.GetAllocatedBytesForCurrentThread() - before;
        GC.KeepAlive(array);
        check(Unsafe.SizeOf<BigQueryFactSlot>() == 64 && BigQueryFacts.SlotBytes == 64 && !RuntimeHelpers.IsReferenceOrContainsReferences<BigQueryFactSlot>()
            && BigQueryFacts.Bytes(1000) == took && BigQueryFacts.Bytes(0) == BigQueryFacts.ArrayHeaderBytes,
            $"a BigQuery fact slot is 64 bytes with nothing the collector follows, and the facts' charge is the array's real size: {Unsafe.SizeOf<BigQueryFactSlot>()} bytes, {took} allocated for 1000 against {BigQueryFacts.Bytes(1000)}");

        // Every fact survives the slot, flags included, and a slot of nothing is none.
        var fact = new BigQueryObjectFacts(1700000000000, true, 12, 4096, "DAY", "a, b", "(x INT64)", Whole: false, ColumnsCut: true, Listed: 1700000000123, Stale: true, TextLeftOut: true,
            Unconfirmed: true, PutBack: true, Digest: 0xFEEDFACECAFEBEEF, DetailFetch: 1700000009999);
        var slot = BigQueryFactSlot.Of(fact, 1, 2, 3);
        var plain = BigQueryFactSlot.Of(fact with { Whole = true, ColumnsCut = false, Stale = false, TextLeftOut = false, Unconfirmed = false, PutBack = false, Detailed = false }, -1, -1, -1);
        check(slot.Flags == (BigQueryFactFlags.Present | BigQueryFactFlags.Detailed | BigQueryFactFlags.ColumnsCut | BigQueryFactFlags.Stale | BigQueryFactFlags.TextLeftOut | BigQueryFactFlags.Unconfirmed | BigQueryFactFlags.PutBack)
            && plain.Flags == (BigQueryFactFlags.Present | BigQueryFactFlags.Whole)
            && (slot.Partitioning, slot.Clustering, slot.Signature, slot.Digest, slot.DetailFetch) == (1, 2, 3, 0xFEEDFACECAFEBEEF, 1700000009999)
            && BigQueryFactSlot.Of(fact with { Rows = null, Bytes = -5, Listed = null }, -1, -1, -1) is { Rows: -1, Bytes: -1, Listed: -1 },
            "a fact slot keeps every flag, the digest and the detail fetch time, and holds a missing count as none");
    }

    private static void Kinds(Action<bool, string> check)
    {
        var sql = IndexTiers.KindsOf(IndexProvider.SqlServer);
        var bq = IndexTiers.KindsOf(IndexProvider.BigQuery);
        // Each provider numbers its own kinds within one 64-bit mask. Adding a kind past 64 fails here first.
        check(sql.Count == 62 && bq.Count == 12 && sql.Count <= IndexTiers.MaskBits && bq.Count <= IndexTiers.MaskBits && sql.Distinct().Count() == sql.Count && bq.Distinct().Count() == bq.Count,
            $"SQL Server numbers 62 kinds and BigQuery 12 (8 kinds and 4 subtype variants), each within a 64-bit mask: {sql.Count} and {bq.Count}");
        check(IndexTiers.KindBit(IndexProvider.SqlServer, "table", null) == 0 && IndexTiers.KindBit(IndexProvider.SqlServer, "ssisEnvironmentVariable", null) == 61
            && IndexTiers.KindBit(IndexProvider.BigQuery, "bqTable", null) == 1 && IndexTiers.KindBit(IndexProvider.BigQuery, "bqTable", "snapshot") == 8
            && IndexTiers.KindBit(IndexProvider.BigQuery, "bqRoutine", "tableValued") == 11 && IndexTiers.KindBit(IndexProvider.BigQuery, "bqRoutine", "scalar") == 5
            && IndexTiers.KindBit(IndexProvider.BigQuery, "table", null) == -1 && IndexTiers.KindBit(IndexProvider.SqlServer, "bqTable", null) == -1,
            "a kind's bit is its place in its provider's list, a BigQuery variant's the variant's own, and another provider's kind has none");

        var world = new World();
        var unit = Dataset(world, DatasetEntries());
        var mask = IndexTiers.KindMask(unit.Table, IndexProvider.BigQuery);
        ulong Bit(string kind) => 1UL << IndexTiers.KindBit(IndexProvider.BigQuery, kind, null);
        check((mask & Bit("bqDataset")) != 0 && (mask & Bit("bqTable")) != 0 && (mask & Bit("bqColumn")) != 0 && (mask & Bit("bqRoutine")) != 0 && (mask >> 12) == 0
            && IndexTiers.KindMask((IReadOnlySet<string>?)null, IndexProvider.BigQuery) == ulong.MaxValue && IndexTiers.KindMask(new HashSet<string> { "bqView", "bqTable:snapshot" }, IndexProvider.BigQuery) == (Bit("bqView") | 1UL << 8),
            $"a dataset's kinds are its provider's mask, and a filter's kinds the same bits: {mask:X}");
        world.Connection.Abandon(unit);
    }
}
