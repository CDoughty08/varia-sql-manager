using System.Data;
using System.Globalization;
using System.Text;
using Varia.Backend.Explorer;
using Varia.Backend.Language;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// The SQL Server reload's offline parts (docs/object-search.md, Saved index): the sync state a file keeps (<see cref="SqlSync"/>),
/// whose empty, foreign or damaged bytes say nothing; the fingerprint's digest, the same whatever the culture or time zone; the
/// saved listing (<see cref="SqlListing"/>); what a listing diff reads again (<see cref="SqlReloadPlan"/>); and, on a model
/// database read through fake batches shaped as <see cref="ObjectSearchSql.Batch"/>'s, that a selective re-read of what changed,
/// merged with the saved read, holds exactly what a whole read of the changed database holds.
/// </summary>
internal static class SqlReloadChecks
{
    private static readonly DateTime At = new(2026, 11, 1, 8, 30, 0, DateTimeKind.Unspecified);
    private static readonly DateTime Later = At.AddMinutes(5);

    public static async Task RunAsync(Action<bool, string> check)
    {
        Syncs(check);
        Digests(check);
        Listings(check);
        Plans(check);
        Lint(check);
        await Metadata(check);
        await Merges(check);
        await HistoryCases(check);
        await Adopted(check);
        await Credits(check);
    }

    private static SqlSync Sample(bool definitions = true, bool children = true) =>
        new(definitions, children, 7, At.Ticks, Guid.Parse("0f8fad5b-d9cb-469f-a165-70867728950e"), 1234, [.. Enumerable.Range(0, SqlSync.DigestBytes).Select(at => (byte)(at * 13))],
            Containment: 1, Permissions: [.. Enumerable.Range(0, SqlSync.DigestBytes).Select(at => (byte)(at * 7 + 1))]);

    private static void Syncs(Action<bool, string> check)
    {
        var sample = Sample();
        var bytes = sample.ToBytes();
        var back = SqlSync.From(bytes);
        check(bytes.Length == SqlSync.Bytes && back is { } read && read.Unchanged(sample) && read.Definitions && read.Children && read.Containment == 1 && !read.PartsLeftOut
            && read.Permissions!.SequenceEqual(sample.Permissions!)
            && SqlSync.From(Sample(definitions: false, children: false).ToBytes()) is { Definitions: false, Children: false }
            && SqlSync.From((sample with { PartsLeftOut = true }).ToBytes()) is { PartsLeftOut: true } left && left.Unchanged(sample),
            "a SQL Server file's sync state round-trips, with the mode it was read in, its containment, permissions and whether it left parts out");
        // A file saved before fingerprints (PR 3's empty Sync), BigQuery's 30 bytes, another version, unknown flags, a short read.
        var foreign = new BigQuerySync(false, 0, 0, 0).ToBytes();
        var version = (byte[])bytes.Clone();
        version[0] = SqlSync.Version + 1;
        var flags = (byte[])bytes.Clone();
        flags[1] |= 8;
        // Version 1's 34 bytes (the hardened fingerprint hashes more): read whole once.
        var first = new byte[34];
        first[0] = 1;
        first[1] = 3;
        check(SqlSync.From(first) is null && SqlSync.From([1, .. bytes.AsSpan(1)]) is null, "a version 1 sync state (before the hardened fingerprint) says nothing");
        check(SqlSync.Version >= 4 && SqlSync.From([3, .. bytes.AsSpan(1)]) is null, "a saved pre-extension column batch forces a whole read");
        check(SqlSync.Version >= 5 && SqlSync.From([4, .. bytes.AsSpan(1)]) is null, "a saved batch without synonym targets forces a whole read");
        check(SqlSync.From([]) is null && SqlSync.From(foreign) is null && SqlSync.From(version) is null && SqlSync.From(flags) is null && SqlSync.From(bytes.AsSpan(0, SqlSync.Bytes - 1)) is null
            && SqlSync.From([.. bytes, 0]) is null, "an empty, foreign, newer, unknown-flagged or cut sync state says nothing (the database is read whole)");
        var other = sample with { Digest = [.. sample.Digest.Select(value => (byte)(value ^ 1))] };
        check(sample.SameDatabase(other) && !sample.Unchanged(other), "a different digest of the same database is a change, not another database");
        check(!sample.SameDatabase(sample with { DatabaseId = 8 }) && !sample.SameDatabase(sample with { Created = sample.Created + 1 })
            && !sample.SameDatabase(sample with { Broker = Guid.Empty }) && !sample.SameDatabase(sample with { Collation = 1235 }),
            "a database re-created or restored over (another id, creation time or broker GUID) or with another collation is another database");
        check(!sample.SameDatabase(sample with { Containment = 0 }), "a database whose containment changed (its catalog collation with it) is another database");
        var granted = sample with { Permissions = [.. sample.Permissions!.Select(value => (byte)(value ^ 1))] };
        check(sample.SameDatabase(granted) && !sample.SamePermissions(granted) && !sample.Unchanged(granted) && (sample with { Permissions = null }).SamePermissions(sample with { Permissions = new byte[SqlSync.DigestBytes] }),
            "the login's permissions changing is the same database but not unchanged");
        // The fingerprint's verdict on a saved read, as a reload and a check both take it.
        var print = new SqlFingerprint(sample.DatabaseId, sample.Created, sample.Broker, sample.Collation, 150, sample.Containment, sample.Digest, new SqlHashSum(1, 2, 3), sample.Permissions!);
        var changed = print with { Digest = other.Digest };
        check(print.Compare(sample, true, true) == "unchanged" && changed.Compare(sample, true, true) == "changed" && (changed with { Compatibility = 120 }).Compare(sample, true, true) == "whole"
            && changed.Compare(sample with { PartsLeftOut = true }, true, true) == "whole" && print.Compare(sample with { PartsLeftOut = true }, true, true) == "unchanged"
            && (print with { Containment = 0 }).Compare(sample, true, true) == "identity" && (print with { Permissions = granted.Permissions! }).Compare(sample, true, true) == "permissions",
            "a fingerprint says unchanged, changed (a selective re-read may serve it), whole (no OPENJSON, or a saved read that left parts out and verified only what it read), another database or other permissions");
        check(!print.Verified(true, true, 0).PartsLeftOut && print.Verified(true, true, 3).PartsLeftOut && print.Verified(true, false, 0).PartsLeftOut,
            "a verified read is saved as having left parts out when it left definitions out for memory or read no children");
    }

    private static void Digests(Action<bool, string> check)
    {
        object?[] values = [12L, At, 77, null, 3L, -5, 0L, 0, 1L, Later, 9, 0L, null];
        var digest = SqlFingerprint.DigestOf(values);
        var culture = CultureInfo.CurrentCulture;
        byte[] turkish;
        try
        {
            CultureInfo.CurrentCulture = new CultureInfo("tr-TR");
            turkish = SqlFingerprint.DigestOf(values);
        }
        finally { CultureInfo.CurrentCulture = culture; }
        check(digest.Length == SqlSync.DigestBytes && digest.SequenceEqual(turkish)
            && Convert.ToHexString(digest) == Convert.ToHexString(SqlFingerprint.DigestOf([12L, new DateTime(At.Ticks, DateTimeKind.Utc), 77, null, 3L, -5, 0L, 0, 1L, Later, 9, 0L, null])),
            "the fingerprint's digest is the same under any culture and whatever a date's kind (its ticks only)");
        check(!SqlFingerprint.DigestOf([1L]).SequenceEqual(SqlFingerprint.DigestOf([1])) && !SqlFingerprint.DigestOf([null]).SequenceEqual(SqlFingerprint.DigestOf([0L]))
            && !SqlFingerprint.DigestOf([1L, 2L]).SequenceEqual(SqlFingerprint.DigestOf([2L, 1L])),
            "the digest tells a count from a checksum, a null from zero, and one column's value from another's");
    }

    private static void Listings(Action<bool, string> check)
    {
        SqlListingRow[] rows = [new(30, 10, At.Ticks, -4, 2), new(10, 0, At.Ticks, 99, 0), new(5, 10, Later.Ticks, 1, -1)];
        var bytes = SqlListing.ToBytes(rows)!;
        var back = SqlListing.View(bytes, 3);
        check(back is { Count: 3 } view && rows.All(row => view.TryGetValue(row.Id, out var got) && got == row), "a listing round-trips as a zero-copy sorted view, each row with its entry");
        var duplicate = SqlListing.ToBytes([.. rows, rows[0]])!;
        var version = (byte[])bytes.Clone();
        version[0] = 9;
        check(SqlListing.View(bytes, 2) is null && SqlListing.View(duplicate, 3) is null && SqlListing.View(version, 3) is null && SqlListing.View(bytes.AsMemory(0, bytes.Length - 1), 3) is null
            && SqlListing.View(ReadOnlyMemory<byte>.Empty, 3) is null, "a listing naming an entry past its table, repeating an id, of another version or cut short is refused");
        check(SqlListing.BytesFor(SqlListing.MostRows) <= IndexFileLimits.ExtraBytes && SqlListing.BytesFor(SqlListing.MostRows + 1) > IndexFileLimits.ExtraBytes && SqlListing.MostRows > 1_000_000,
            "a listing holds as many rows as a file's extra bytes fit (" + SqlListing.MostRows + ")");
    }

    private static SqlListingView Saved(params SqlListingRow[] rows) => SqlListing.View(SqlListing.ToBytes(rows)!, int.MaxValue)!.Value;

    private static void Plans(Action<bool, string> check)
    {
        SqlListingRow Row(int id, int parent = 0, DateTime? modified = null, int checksum = 1) => new(id, parent, (modified ?? At).Ticks, checksum, -1);
        SqlListingRow[] before = [Row(10), Row(30, 10), Row(31, 10), Row(20), Row(40), Row(41)];
        var saved = Saved(before);
        var same = SqlReloadPlan.Of(saved, before);
        check(same.Units.Count == 0 && same.Reread.Count == 0 && same.Changed == 0 && before.All(row => same.Keeps(row.Id)), "an unchanged listing reads nothing again and keeps every object");
        var altered = SqlReloadPlan.Of(saved, [Row(10), Row(30, 10), Row(31, 10), Row(20), Row(40, modified: Later), Row(41)]);
        check(altered.Units.SetEquals([40]) && altered.Reread.SetEquals([40]) && !altered.Keeps(40) && altered.Keeps(10), "an altered procedure is read again alone");
        var trigger = SqlReloadPlan.Of(saved, [Row(10), Row(30, 10, Later), Row(31, 10), Row(20), Row(40), Row(41)]);
        check(trigger.Units.SetEquals([10]) && trigger.Reread.SetEquals([10, 30, 31]) && trigger.Keeps(20), "a changed child reads its parent again with every child it has now");
        var dropped = SqlReloadPlan.Of(saved, [Row(10), Row(30, 10), Row(20), Row(40)]);
        check(dropped.Units.SetEquals([10, 41]) && dropped.Reread.SetEquals([10, 30, 41]) && !dropped.Keeps(31) && !dropped.Keeps(41) && dropped.Changed == 2,
            "a dropped child reads its parent again, and a dropped object is not kept");
        var added = SqlReloadPlan.Of(saved, [.. before, Row(50), Row(51, 50)]);
        check(added.Units.SetEquals([50]) && added.Reread.SetEquals([50, 51]), "a new table is read with its children");
        var renamed = SqlReloadPlan.Of(saved, [Row(10), Row(30, 10), Row(31, 10), Row(20, checksum: 2), Row(40), Row(41)]);
        check(renamed.Units.SetEquals([20]), "a rename or schema transfer (the row's checksum) is a change even where the date stays");
        check(new SqlReloadPlan([], [.. Enumerable.Range(1, SqlReloadPlan.MinShare)], [], 0).Worth(10) && !new SqlReloadPlan([], [.. Enumerable.Range(1, SqlReloadPlan.MinShare + 1)], [], 0).Worth(1000)
            && new SqlReloadPlan([], [.. Enumerable.Range(1, 2500)], [], 0).Worth(10_000) && !new SqlReloadPlan([], [.. Enumerable.Range(1, SqlReloadPlan.MostReread + 1)], [], 0).Worth(1_000_000),
            "a selective read pays only for up to a quarter of the objects (any share of a small database) and at most its id limit");
    }

    private static void Lint(Action<bool, string> check)
    {
        var render = new SqlRender(ExplorerCatalog.MaxBand);
        var whole = ObjectSearchSql.Batch(render, true);
        var only = ObjectSearchSql.Batch(render, true, only: true);
        check(ObjectSearchSql.Lint().Count == 0 && only.Contains("OPENJSON(@ids)", StringComparison.Ordinal) && !whole.Contains("@ids", StringComparison.Ordinal)
            && whole.Contains("WHERE st.auto_created = 0", StringComparison.Ordinal) && only.Contains("WHERE st.auto_created = 0", StringComparison.Ordinal)
            && ObjectSearchSql.Fingerprint(render, serverScope: true).Contains("DB_ID()", StringComparison.Ordinal) && !ObjectSearchSql.Fingerprint(render, serverScope: true).Contains("@", StringComparison.Ordinal),
            "the fingerprint, listing and selective batch pass the index's lint; no batch reads auto-created statistics; only the selective batch names its ids");
        check(!only.Contains("j.value", StringComparison.Ordinal) && only.Contains("OPENJSON(@ids) WITH (id int '$')", StringComparison.Ordinal),
            "a selective batch reads its ids typed through WITH (OPENJSON's untyped value beside an OR is read again for every row)");
        check(only.Contains("m.object_id IN " + ObjectSearchSql.DdlTriggerIds, StringComparison.Ordinal),
            "a selective batch reads the database DDL triggers' definitions again, which no listing names (they are not in sys.objects)");
        var server = ObjectSearchSql.Fingerprint(render, serverScope: true);
        var own = ObjectSearchSql.Fingerprint(render, serverScope: false);
        check(!server.Contains("CHECKSUM_AGG", StringComparison.Ordinal) && !server.Contains("BINARY_CHECKSUM", StringComparison.Ordinal) && server.Contains("HASHBYTES('SHA2_256'", StringComparison.Ordinal)
            && !ObjectSearchSql.Listing.Contains("CHECKSUM", StringComparison.Ordinal) && ObjectSearchSql.Listing.Split(") AS oh (v)").Length == 2 && whole.Split(") AS oh (v)").Length == 2,
            "the fingerprint sums SHA-256 row hashes, and the listing and batch hash each object once");
        check(server.Contains("d.containment", StringComparison.Ordinal) && server.Contains("COALESCE(o.principal_id, s.principal_id)", StringComparison.Ordinal)
            && server.Contains("N'microsoft_database_tools_support'", StringComparison.Ordinal) && server.Contains("sc.principal_id", StringComparison.Ordinal)
            && server.Contains("sys.user_token", StringComparison.Ordinal) && server.Contains("fn_my_permissions(NULL, N'DATABASE')", StringComparison.Ordinal)
            && server.Contains("sys.database_permissions", StringComparison.Ordinal),
            "the fingerprint covers containment, ownership and schema owners, the diagram-support property and the login's token, grants and permissions");
        check(server.Contains("fn_my_permissions(NULL, N'SERVER')", StringComparison.Ordinal) && !own.Contains("N'SERVER'", StringComparison.Ordinal),
            "the server's permissions are hashed only where the server's scope is read in master (a contained user's or Azure SQL Database's has none)");
        check(!whole.Contains("definition IS NOT NULL", StringComparison.Ordinal) && !ObjectSearchSql.Verify(render, true, true, false, false).Contains("definition IS NOT NULL", StringComparison.Ordinal),
            "the batch and its check count every module row, a NULL definition's too (testing a definition reads it; the reader skips NULL ones)");
        var counts = ObjectSearchSql.Verify(render, true, true, only: false, lengths: false);
        var lengths = ObjectSearchSql.Verify(render, true, true, only: true, lengths: true);
        check(!counts.Contains("DATALENGTH", StringComparison.Ordinal) && !counts.Contains("@ids", StringComparison.Ordinal) && lengths.Contains("DATALENGTH", StringComparison.Ordinal)
            && lengths.Contains("OPENJSON(@ids)", StringComparison.Ordinal) && !ObjectSearchService.WholeLengths
            && ObjectSearchService.SumsLengths("[1]") && !ObjectSearchService.SumsLengths(null),
            "a whole read's post-read check counts rows only (lengths past the 1 s bar on 300k objects); a selective one sums lengths too, over its ids");
        check(ObjectSearchSql.Related(render).Contains("sys.foreign_keys", StringComparison.Ordinal) && ObjectSearchSql.Related(render).Contains("history_table_id", StringComparison.Ordinal)
            && !ObjectSearchSql.Related(new SqlRender(12)).Contains("history_table_id", StringComparison.Ordinal),
            "the related query reads referencing tables everywhere and history tables where the version has them");
        var shape = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(whole)))[..16];
        check(shape == SqlSync.BatchShape, "what the batch reads is the shape the sync version was set for (raise SqlSync.Version and pin " + shape + ")");
    }

    // ---- A model database read through fake batches ----

    private sealed record Obj(int Id, string Name, string Type, int Parent = 0, DateTime? Modified = null, byte Variant = 0, int? Current = null, string? Definition = null, string Schema = "dbo")
    {
        public long Checksum => (long)Fnv(Name + "\u0001" + Schema + "\u0001" + Type) << 32 | (uint)Fnv(Type + "\u0002" + Name);
    }

    private sealed class Model
    {
        public List<Obj> Objects = [];
        /// <summary>Columns: owner, name, column_id, user_type_id.</summary>
        public List<(int Owner, string Name, int Column, int Type)> Columns = [];
        public List<(int Owner, string Name, byte Type, int Index)> Indexes = [];
        public List<(int Owner, string Name)> Stats = [];
        public List<(int Owner, string Name, int Parameter, int Type)> Parameters = [];
        public List<(int Owner, int Index, int Column)> IndexColumns = [];
        /// <summary>Key constraints: key id, table, index id.</summary>
        public List<(int Key, int Table, int Index)> KeyIndexes = [];
        /// <summary>Foreign key columns: key, column, referenced table, referenced column.</summary>
        public List<(int Key, int Column, int Referenced, int Other)> ForeignKeys = [];

        public Model Clone() => new()
        {
            Objects = [.. Objects], Columns = [.. Columns], Indexes = [.. Indexes], Stats = [.. Stats], Parameters = [.. Parameters], IndexColumns = [.. IndexColumns],
            KeyIndexes = [.. KeyIndexes], ForeignKeys = [.. ForeignKeys]
        };

        public List<SqlListingRow> Listing() => [.. Objects.OrderBy(item => item.Id).Select(item => new SqlListingRow(item.Id, item.Parent, (item.Modified ?? At).Ticks, item.Checksum, -1))];
    }

    private const int TableType = 900;

    private static int Fnv(string text)
    {
        var hash = 2166136261u;
        foreach (var value in text) hash = (hash ^ value) * 16777619u;
        return unchecked((int)hash);
    }

    private static DataTable Rows((string Name, Type Type)[] columns, IEnumerable<object?[]> rows)
    {
        var table = new DataTable();
        foreach (var (name, type) in columns) table.Columns.Add(name, type);
        foreach (var row in rows) table.Rows.Add([.. row.Select(value => value ?? DBNull.Value)]);
        return table;
    }

    /// <summary>The model as <see cref="ObjectSearchSql.Batch"/> answers it (with definitions and children), or with
    /// <paramref name="only"/> as its selective form does: only those ids' rows, their children's, and the table type's.</summary>
    private static SearchCostChecks.Batch Batch(Model model, HashSet<int>? only = null) => new([.. Sets(model, only)]);

    /// <summary>A text's length as <see cref="ObjectSearchSql.Length"/> returns it (nvarchar bytes, capped), or null for NULL.</summary>
    private static long? Length(string? text) => text is null ? null : Math.Min(ObjectSearchSql.LengthCap, text.Length * 2L);

    /// <summary>The fake batch's result sets (see <see cref="Batch"/>).</summary>
    private static List<DataTable> Sets(Model model, HashSet<int>? only = null)
    {
        bool Keeps(int id) => only is null || only.Contains(id) || id == TableType;
        var parents = model.Objects.ToDictionary(item => item.Id, item => item.Parent);
        var sets = new List<DataTable>
        {
            Rows([("id", typeof(int)), ("schema", typeof(string)), ("name", typeof(string)), ("type", typeof(string)), ("modified", typeof(DateTime)), ("parent", typeof(int)),
                ("system", typeof(bool)), ("variant", typeof(byte)), ("current", typeof(int)), ("checksum", typeof(long))],
                model.Objects.Where(item => Keeps(item.Id) || item.Parent == TableType).OrderBy(item => item.Id)
                    .Select(item => new object?[] { item.Id, item.Schema, item.Name, item.Type, item.Modified ?? At, item.Parent, false, item.Variant, item.Current, item.Checksum })),
            Rows([("id", typeof(int)), ("schema", typeof(string)), ("name", typeof(string)), ("table", typeof(bool)), ("assembly", typeof(bool)), ("object", typeof(int))],
                [[257, "dbo", "List", true, false, TableType], [258, "dbo", "Phone", false, false, null]]),
            Rows([("code", typeof(string)), ("schema", typeof(string)), ("name", typeof(string)), ("modified", typeof(DateTime)), ("system", typeof(bool))],
                [["SC", null, "sales", null, false], ["US", null, "dbo", At, true]]),
            Rows([("id", typeof(int)), ("name", typeof(string)), ("modified", typeof(DateTime)), ("system", typeof(bool))], [[50, "ddl_audit", At, false]]),
            Rows([("name", typeof(string)), ("modified", typeof(DateTime)), ("bytes", typeof(long)), ("text", typeof(string))], [["pg_orders", At, Length("SELECT 1"), "SELECT 1"]]),
            Rows([("id", typeof(int)), ("schema", typeof(string)), ("name", typeof(string)), ("system", typeof(byte)), ("user", typeof(bool)), ("table", typeof(bool))],
                [.. SearchChecks.SystemTypes, [42, "sys", "datetime2", (byte)42, false, false], [257, "dbo", "List", (byte)243, true, true], [258, "dbo", "Phone", (byte)231, true, false]]),
            Rows([("id", typeof(int)), ("name", typeof(string)), ("column", typeof(int)), ("type", typeof(int)), ("length", typeof(short)), ("precision", typeof(byte)), ("scale", typeof(byte)),
                ("nullable", typeof(bool)), ("identity", typeof(bool)), ("computed", typeof(bool)), ("default", typeof(bool)), ("dimensions", typeof(int)),
                ("hidden", typeof(bool)), ("columnSet", typeof(bool)), ("generated", typeof(byte)), ("sparse", typeof(bool)), ("collation", typeof(string)),
                ("bytes", typeof(long)), ("expression", typeof(string))],
                model.Columns.Where(column => Keeps(column.Owner)).OrderBy(column => column.Owner).ThenBy(column => column.Column)
                    .Select(column => new object?[] { column.Owner, column.Name, column.Column, column.Type, (short)4, (byte)10, (byte)0, true, false, column.Name == "note", false, null,
                        column.Name == "period", false, (byte)(column.Name == "period" ? 1 : 0), column.Name == "label",
                        column.Type is 231 or 258 ? "Latin1_General_100_BIN2" : null,
                        Length(column.Name == "note" ? "(N'x')" : null), column.Name == "note" ? "(N'x')" : null })),
            Rows([("id", typeof(int)), ("name", typeof(string)), ("type", typeof(byte)), ("index", typeof(int)),
                ("unique", typeof(bool)), ("disabled", typeof(bool)), ("filtered", typeof(bool))],
                model.Indexes.Where(index => Keeps(index.Owner)).OrderBy(index => index.Owner).ThenBy(index => index.Index)
                    .Select(index => new object?[] { index.Owner, index.Name, index.Type, index.Index, true, index.Index == 2, index.Index == 2 })),
            Rows([("id", typeof(int)), ("name", typeof(string))], model.Stats.Where(stat => only is null || only.Contains(stat.Owner)).OrderBy(stat => stat.Owner).Select(stat => new object?[] { stat.Owner, stat.Name })),
            Rows([("id", typeof(int)), ("name", typeof(string)), ("output", typeof(bool)), ("parameter", typeof(int)), ("type", typeof(int)), ("length", typeof(short)),
                ("precision", typeof(byte)), ("scale", typeof(byte)), ("readonly", typeof(bool)), ("dimensions", typeof(int))],
                model.Parameters.Where(parameter => only is null || only.Contains(parameter.Owner)).OrderBy(parameter => parameter.Owner).ThenBy(parameter => parameter.Parameter)
                    .Select(parameter => new object?[] { parameter.Owner, parameter.Name, false, parameter.Parameter, parameter.Type, (short)4, (byte)10, (byte)0, false, null })),
            Rows([("id", typeof(int)), ("index", typeof(int)), ("column", typeof(int)), ("descending", typeof(bool)), ("included", typeof(bool))],
                model.IndexColumns.Where(column => Keeps(column.Owner)).OrderBy(column => column.Owner).ThenBy(column => column.Index).Select(column => new object?[] { column.Owner, column.Index, column.Column, false, false })),
            Rows([("id", typeof(int)), ("parent", typeof(int)), ("index", typeof(int))],
                model.KeyIndexes.Where(key => Keeps(key.Table)).OrderBy(key => key.Key).Select(key => new object?[] { key.Key, key.Table, key.Index })),
            Rows([("id", typeof(int)), ("column", typeof(int)), ("referenced", typeof(int)), ("other", typeof(int)),
                ("untrusted", typeof(bool)), ("disabled", typeof(bool)), ("replication", typeof(bool))],
                model.ForeignKeys.Where(key => only is null || only.Contains(parents.GetValueOrDefault(key.Key))).OrderBy(key => key.Key)
                    .Select(key => new object?[] { key.Key, key.Column, key.Referenced, key.Other, key.Key == 31, key.Key == 31, key.Key == 31 })),
            // Every module's row, a NULL definition's too (an encrypted module): the batch no longer filters them.
            Rows([("id", typeof(int)), ("bytes", typeof(long)), ("text", typeof(string))],
                model.Objects.Where(item => (item.Definition is not null || item.Type is "P" or "V" or "FN" or "TR") && (only is null || only.Contains(item.Id) || item.Parent != 0 && (only.Contains(item.Parent) || item.Parent == TableType)))
                    .OrderBy(item => item.Id).Select(item => new object?[] { item.Id, Length(item.Definition), item.Definition })),
            Rows([("cased", typeof(bool)), ("dotted", typeof(bool))], [[false, false]]),
        };
        return sets;
    }

    /// <summary>What the post-read check would read for the fake batch's sets: their raw row counts and texts' lengths.</summary>
    private static SqlReadCounts Committed(List<DataTable> sets)
    {
        long Bytes(DataTable set, string column) => set.Rows.Cast<DataRow>().Sum(row => row[column] is long value ? value : 0);
        return new SqlReadCounts
        {
            PlanGuides = sets[4].Rows.Count, PlanGuideBytes = Bytes(sets[4], "bytes"), Columns = sets[6].Rows.Count, ColumnBytes = Bytes(sets[6], "bytes"),
            Indexes = sets[7].Rows.Count, Parameters = sets[9].Rows.Count, IndexColumns = sets[10].Rows.Count, ForeignKeyColumns = sets[12].Rows.Count,
            Definitions = sets[13].Rows.Count, DefinitionBytes = Bytes(sets[13], "bytes"),
        };
    }

    /// <summary>The summed hashes of a model's objects, as the fingerprint's ob aggregate sums them.</summary>
    private static SqlHashSum Sums(Model model)
    {
        var sums = new SqlHashSum(0, 0, 0);
        foreach (var item in model.Objects) sums = sums.Add(item.Checksum);
        return sums;
    }

    private static Model Start()
    {
        var model = new Model();
        model.Objects.AddRange([
            new(10, "Orders", "U"), new(5, "trg_orders", "TR", 10, Definition: "CREATE TRIGGER trg_orders ON dbo.Orders AFTER INSERT AS SELECT 1"),
            new(30, "pk_orders", "PK", 10), new(31, "fk_orders_customers", "F", 10), new(35, "ck_orders_total", "C", 10, Definition: "([total]>(0))"),
            new(20, "Customers", "U"), new(32, "pk_customers", "PK", 20),
            new(70, "Lines", "U"), new(71, "fk_lines_orders", "F", 70),
            new(12, "Prices", "U"), new(11, "Prices_History", "U", Variant: 6, Current: 12),
            new(40, "usp_get", "P", Definition: "CREATE PROCEDURE dbo.usp_get @id int AS SELECT @id"),
            new(44, "usp_gone", "P", Definition: "CREATE PROCEDURE dbo.usp_gone AS SELECT 2"),
            new(45, "vw_orders", "V", Definition: "CREATE VIEW dbo.vw_orders AS SELECT 1 AS one"),
            new(46, "usp_old_name", "P", Definition: "CREATE PROCEDURE dbo.usp_old_name AS SELECT 3"),
            new(41, "fn_total", "FN", Definition: "CREATE FUNCTION dbo.fn_total() RETURNS int AS BEGIN RETURN 1 END"),
            new(47, "usp_secret", "P"),
            new(901, "pk_list", "PK", TableType),
        ]);
        // The selectively retained Customers has a collation and a hidden generated column to carry across entry and text-id changes.
        model.Columns.AddRange([(20, "label", 2, 231), (20, "period", 3, 42)]);
        model.Columns.AddRange([(10, "id", 1, 56), (10, "customer_id", 2, 56), (10, "phone", 3, 258), (20, "id", 1, 56), (70, "id", 1, 56), (70, "order_id", 2, 56),
            (12, "rate", 1, 56), (11, "rate", 1, 56), (45, "one", 1, 56), (TableType, "value", 1, 56)]);
        model.Indexes.AddRange([(10, "pk_orders", 1, 1), (10, "ix_orders_customer", 2, 2), (20, "pk_customers", 1, 1), (TableType, "PK__List", 1, 1)]);
        model.Stats.AddRange([(10, "st_orders_customer"), (20, "pk_customers")]);
        model.Parameters.AddRange([(40, "@id", 1, 56), (41, "", 0, 56), (40, "@list", 2, 257)]);
        model.IndexColumns.AddRange([(10, 1, 1), (10, 2, 2), (20, 1, 1), (TableType, 1, 1)]);
        model.KeyIndexes.AddRange([(30, 10, 1), (32, 20, 1), (901, TableType, 1)]);
        model.ForeignKeys.AddRange([(31, 2, 20, 1), (71, 2, 10, 1)]);
        return model;
    }

    /// <summary>The model after DDL: a view altered, a procedure dropped and one renamed, a new table with a key, a column added to a
    /// table (whose foreign key references a kept table, and which a kept table's foreign key references), and the table a kept
    /// history table is shown below altered.</summary>
    private static Model Changed(Model start)
    {
        var model = start.Clone();
        Obj Find(int id) => model.Objects.Single(item => item.Id == id);
        void Swap(int id, Obj with) => model.Objects[model.Objects.IndexOf(Find(id))] = with;
        Swap(45, Find(45) with { Modified = Later, Definition = "CREATE VIEW dbo.vw_orders AS SELECT 2 AS two" });
        model.Columns.Remove((45, "one", 1, 56));
        model.Columns.Add((45, "two", 1, 56));
        model.Objects.Remove(Find(44));
        Swap(46, Find(46) with { Name = "usp_new_name" });
        model.Objects.AddRange([new(80, "Shipments", "U", Modified: Later), new(81, "pk_shipments", "PK", 80, Modified: Later)]);
        model.Columns.Add((80, "id", 1, 56));
        model.Indexes.Add((80, "pk_shipments", 1, 1));
        model.IndexColumns.Add((80, 1, 1));
        model.KeyIndexes.Add((81, 80, 1));
        Swap(10, Find(10) with { Modified = Later });
        model.Columns.Add((10, "note", 4, 231));
        Swap(12, Find(12) with { Modified = Later });
        return model;
    }

    /// <summary>What a table holds, whatever order its entries are in: each entry by its labels, with its parent's, its Via's and a
    /// foreign key's table by label rather than by entry.</summary>
    private static string Content(DatabaseIndex read)
    {
        var table = read.Table;
        string Label(int at) => at < 0 ? "-" : table.Kind(at) + ":" + table.Label(at);
        var lines = new List<string>();
        for (var at = 0; at < table.Count; at++)
        {
            var row = table.Row(at);
            lines.Add(string.Join("|", Label(at), row.Folder, row.Subtype, row.System, row.Modified?.Ticks, Label(table.Parent(at)), Label(table.Via(at)),
                row.Definition is { } definition ? definition.Length + ":" + Fnv(definition) : "-", row.DefinitionCut,
                table.Typed(at) is { } typed ? $"{typed.TypeText}/{typed.Ordinal}/{typed.Flags}/{typed.ColumnFlags}/{typed.GeneratedAlwaysType}/{typed.Collation}" : "-",
                table.Details?.KeyFlags(at),
                string.Join(",", table.KeyColumns(at).Select(column => column.Column + ":" + column.Referenced + ":" + column.Flags)), Label(table.Referenced(at))));
        }
        lines.Sort(StringComparer.Ordinal);
        return $"{read.Modules}|{read.Cut}|{read.LeftOut}|{read.CaseSensitive}|{read.DottedI}|{table.Count}\n" + string.Join("\n", lines);
    }

    /// <summary>A read's listing by id, each row with its entry's label in place of the entry.</summary>
    private static string ListingContent(DatabaseIndex read, byte[]? listing)
    {
        if (listing is null || SqlListing.View(listing, read.Table.Count) is not { } rows) return "none";
        var lines = new List<string>(rows.Count);
        for (var i = 0; i < rows.Count; i++)
        {
            var row = rows[i];
            lines.Add(row.Id + "|" + row.Parent + "|" + row.Modified + "|" + row.Checksum + "|"
                + (row.Entry < 0 ? "-" : read.Table.Kind(row.Entry) + ":" + read.Table.Label(row.Entry)));
        }
        return string.Join("\n", lines);
    }

    private static async Task Metadata(Action<bool, string> check)
    {
        var world = new IndexFileChecks.World();
        var sets = Sets(Start());
        // Missing status is different from a trusted, enabled FK. Its ordered pairs remain available.
        sets[12].Rows[1]["untrusted"] = DBNull.Value;
        sets[6].Select("name = 'period'").Single()["nullable"] = DBNull.Value;
        sets[6].Select("id = 10 AND name = 'id'").Single()["nullable"] = false;
        sets[6].Select("id = 70 AND name = 'id'").Single()["hidden"] = DBNull.Value;
        sets[6].Select("id = 12 AND name = 'rate'").Single()["columnSet"] = DBNull.Value;
        var read = (await new DatabaseReader("Sales", world.Limits, world.Pool)
            .ReadAsync(new SearchCostChecks.Batch([.. sets]), true, CancellationToken.None))!;
        var details = read.Table.Details!;
        var extra = details.Bytes - ObjectDetails.FromParts(details.ToParts() with { Sql = null }).Bytes;
        check(extra == details.TypedCount * 6L + details.KeyCount && details.HasSqlMetadata, "SQL metadata charges six bytes per typed row and one per key");
        world.Connection.Put(read);
        var lookup = new IndexLookup(world.Connection, world.Budget, false, new LookupLedger().Snapshot());
        var orders = lookup.ObjectSummary("Sales", "dbo", "Orders")!;
        var customers = lookup.ObjectSummary("Sales", "dbo", "Customers")!;
        check(customers.Columns.Single(column => column.Name == "period").Type is { Hidden: true, ColumnSet: false, GeneratedAlwaysType: 1, Sparse: false, SqlNullable: null }
            && customers.Columns.Single(column => column.Name == "label").Type is { Hidden: false, ColumnSet: false, GeneratedAlwaysType: 0, Sparse: true, Collation: "Latin1_General_100_BIN2", SqlNullable: true }
            && orders.Columns.Single(column => column.Name == "id").Type is { SqlNullable: false },
            "the index retains generation and storage facts, and separates missing nullability from true or false");
        var answers = EditorLookup.Answer(lookup, new LanguageLookupArgs("11111111-1111-4111-8111-111111111111",
            [new(["Sales", "dbo", "Customers"], Details: true), new(["Sales", "dbo", "Lines"], Details: true),
             new(["Sales", "dbo", "Prices"], Details: true), new(["Sales", "dbo", "Customers"], Prefix: "label")])).Answers;
        check(answers[0].Object?.StarVisibilityKnown == true &&
            answers[0].Items.Single(i => i.Name == "period").Detail?.Contains("HIDDEN", StringComparison.Ordinal) == true &&
            answers.Skip(1).All(a => a.Object is { Detailed: true, StarVisibilityKnown: null }),
            "wildcard expansion needs a complete object with both visibility flags even when every returned column is unmarked");
        var columnFacts = EditorLookup.Answer(lookup, new LanguageLookupArgs("11111111-1111-4111-8111-111111111111",
            [new(["Sales", "dbo", "Orders"], Details: true), new(["Sales", "dbo", "usp_get"], Details: true)])).Answers;
        check(answers[0].Items.Single(i => i.Name == "period").Nullable is null &&
            answers[0].Items.Single(i => i.Name == "label").Nullable == true &&
            columnFacts[0].Items.Single(i => i.Name == "id").Nullable == false &&
            columnFacts[1].Items.Single(i => i.Name == "@id").Nullable is null,
            "editor lookup preserves three-state column nullability and omits unverified parameter nullability");
        var columns = TsqlCompletionService.ResolveSourceColumns(
            new("c", "c", true, "table", new("Sales", "dbo", "Customers")), lookup, "Sales", 0).Columns;
        check(columns.Single(c => c.Name == "period").Nullable is null && columns.Single(c => c.Name == "label").Nullable == true,
            "completion keeps unknown nullability separate from known nullable columns");
        string? Hover(string marked)
        {
            var cursor = marked.IndexOf('|');
            var text = marked.Remove(cursor, 1);
            var request = new LanguageRequest(Guid.NewGuid().ToString(), 1, text, new("sqlserver", Guid.NewGuid().ToString(), "Sales"),
                TsqlLanguageService.EndPosition(text[..cursor]));
            return TsqlHoverService.Hover(request, lookup, "Sales")?.Contents;
        }
        var tableHover = Hover("SELECT * FROM dbo.Cust|omers");
        var columnHover = Hover("SELECT c.per|iod FROM dbo.Customers c");
        check(tableHover?.Contains("period", StringComparison.Ordinal) == true && !tableHover.Contains("NOT NULL", StringComparison.Ordinal) &&
            columnHover?.Contains("period", StringComparison.Ordinal) == true && !columnHover.Contains("NOT NULL", StringComparison.Ordinal) &&
            Hover("SELECT * FROM dbo.Ord|ers")?.Contains("NOT NULL", StringComparison.Ordinal) == true &&
            Hover("SELECT o.i|d FROM dbo.Orders o")?.Contains("NOT NULL", StringComparison.Ordinal) == true,
            "object and column hovers only claim NOT NULL with a known false nullable bit");
        var primary = orders.Indexes.Where(index => index.Entry.Name == "pk_orders").ToArray();
        check(primary.Length == 2 && primary.All(index => index.Status == (SqlKeyFlags.Index | SqlKeyFlags.Unique))
            && orders.Indexes.Single(index => index.Entry.Name == "ix_orders_customer").Status ==
                (SqlKeyFlags.Index | SqlKeyFlags.Unique | SqlKeyFlags.Filtered | SqlKeyFlags.Disabled),
            "the PK and its physical index share status without promoting a disabled filtered index to an unconditional key");
        check(orders.ForeignKeys.Single().Status == (SqlKeyFlags.ForeignKey | SqlKeyFlags.Disabled | SqlKeyFlags.NotTrusted | SqlKeyFlags.NotForReplication)
            && customers.ReferencedBy.Single().Status == orders.ForeignKeys.Single().Status
            && orders.ReferencedBy.Single() is { Status: SqlKeyFlags.Unknown, Pairs.Count: 1 },
            "incoming and outgoing FK status agrees and partial status is unknown");

        var (summary, blocks) = IndexUnitCodecChecks.Encode(read, IndexUnitKind.Database);
        var protection = IndexFileProtection.ClearText;
        var file = IndexFileChecks.Save(read, IndexUnitKind.Database, protection);
        foreach (var codec in new[] { false, true })
        {
            var target = new IndexFileChecks.World();
            var back = codec ? IndexUnitCodecChecks.Decode(target, summary, blocks).Value
                : IndexFileChecks.Load(target, file, IndexUnitKind.Database, protection).Value;
            check(back is not null && Content(back) == Content(read) && back.Bytes == read.Bytes && IndexTiers.Problem(back.Table) is null,
                $"SQL column facts, pooled collation ids and key status survive a saved reload (sectioned codec {codec})");
            if (back is not null) target.Connection.Abandon(back);
            check(target.Empty, "discarding the reloaded extension releases its budget and text references");
        }
        // The fixture has a single Children range-2 block ending with the four SQL arrays and a zero description count.
        // Both codecs use CheckDetails to reject invalid text references, evidence bits and contradictory key kinds.
        void Refused(string description, Action<byte[], int> corrupt)
        {
            var bad = blocks.Copy();
            var raw = bad.Raw(IndexSection.Children, 0);
            corrupt(raw, raw.Length - sizeof(int) - checked((int)extra));
            bad.Store(IndexSection.Children, 0, raw);
            var target = new IndexFileChecks.World();
            var decoded = IndexUnitCodecChecks.Decode(target, summary, bad);
            check(decoded.Problem == IndexFileProblem.Corrupt && decoded.Value is null && target.Empty, description);
        }
        Refused("out-of-range collation id", (raw, start) => System.Buffers.Binary.BinaryPrimitives.WriteInt32LittleEndian(raw.AsSpan(start), int.MaxValue));
        var typedAt = details.ToParts().TypedAt;
        var parameter = Array.FindIndex(typedAt, at => read.Table.Kind(at) == "parameter");
        var function = Array.FindIndex(typedAt, at => read.Table.Kind(at) == "function");
        Refused("generation on a parameter", (raw, start) =>
        {
            raw[start + 4 * details.TypedCount + parameter] = (byte)SqlColumnFlags.GeneratedKnown;
            raw[start + 5 * details.TypedCount + parameter] = 1;
        });
        Refused("visibility on a function return", (raw, start) =>
            raw[start + 4 * details.TypedCount + function] = (byte)SqlColumnFlags.HiddenKnown);
        Refused("collation on a parameter", (raw, start) =>
            System.Buffers.Binary.BinaryPrimitives.WriteInt32LittleEndian(raw.AsSpan(start + 4 * parameter),
                details.ToParts().Sql!.Collation.First(id => id >= 0)));
        Refused("unknown column status", (raw, start) => raw[start + 4 * details.TypedCount] = 128);
        Refused("generation without a reported value", (raw, start) =>
        {
            raw[start + 4 * details.TypedCount] = 0;
            raw[start + 5 * details.TypedCount] = 1;
        });
        Refused("key marked as both physical and foreign", (raw, start) => raw[start + 6 * details.TypedCount] = (byte)(SqlKeyFlags.Index | SqlKeyFlags.ForeignKey));
        var foreign = Array.IndexOf(details.ToParts().KeyAt, orders.ForeignKeys.Single().Entry.At);
        Refused("foreign key carrying a physical index's status", (raw, start) =>
            raw[start + 6 * details.TypedCount + foreign] = (byte)(SqlKeyFlags.Index | SqlKeyFlags.Unique));
        world.Connection.Dispose();
    }

    private static async Task Merges(Action<bool, string> check)
    {
        var world = new IndexFileChecks.World();
        var start = Start();
        var first = new DatabaseReader("Sales", world.Limits, world.Pool);
        var saved = (await first.ReadAsync(Batch(start), true, CancellationToken.None))!;
        var savedListing = first.Listing;
        var startSets = Sets(start);
        check(first.Counts.Matches(Committed(startSets), true, true, lengths: true) && first.Counts.DefinitionBytes > 0 && first.Counts.Definitions == startSets[13].Rows.Count
            && first.ObjectSums == Sums(start),
            "a whole read counts every row its batch streamed and its texts' lengths (a NULL definition's row too), and sums its objects' hashes as the fingerprint does: "
            + first.Counts + " against " + Committed(startSets));
        var lost = Committed(startSets);
        lost.Columns--;
        var shorter = Committed(startSets);
        shorter.DefinitionBytes -= 2;
        check(!first.Counts.Matches(lost, true, true, lengths: false) && !first.Counts.Matches(shorter, true, true, lengths: true) && first.Counts.Matches(shorter, true, true, lengths: false)
            && first.Counts.Matches(lost, true, children: false, lengths: false),
            "a row the read did not see fails the post-read check; a text of another length fails it only where it sums lengths; a mode compares only what it reads");
        check(savedListing is not null && SqlListing.View(savedListing, saved.Table.Count) is { } rows && rows.Count == start.Objects.Count
            && rows.TryGetValue(10, out var r10) && r10.Entry >= 0 && saved.Table.Name(r10.Entry) == "Orders"
            && rows.TryGetValue(30, out var r30) && r30.Entry >= 0 && saved.Table.Name(r30.Entry) == "pk_orders"
            && rows.TryGetValue(901, out var r901) && r901.Entry >= 0 && saved.Table.Kind(saved.Table.Parent(r901.Entry)) == "tableType",
            "a whole read lists every sys.objects row it read, each with the entry it is in the table");
        check(new DatabaseReader("Sales", world.Limits, world.Pool) is var plain && await plain.ReadAsync(IndexFileChecks.DatabaseBatch(true, true), true, CancellationToken.None) is { } older
            && plain.Listing is null && older.Table.Count > 0 && ReleaseRead(world, older),
            "a batch of the earlier shape (no checksum column) reads as before and keeps no listing");

        var changed = Changed(start);
        var whole = new DatabaseReader("Sales", world.Limits, world.Pool);
        var expected = (await whole.ReadAsync(Batch(changed), true, CancellationToken.None))!;
        var listing = SqlListing.View(savedListing!, saved.Table.Count)!.Value;
        var plan = SqlReloadPlan.Of(listing, changed.Listing());
        check(plan.Units.SetEquals([10, 12, 44, 45, 46, 80]) && plan.Reread.SetEquals([10, 5, 30, 31, 35, 12, 44, 45, 46, 80, 81]),
            "the diff reads again the altered view, the renamed, new and dropped objects, and each altered table with its children: " + string.Join(",", plan.Reread.Order()));
        // The server reports the table whose foreign key references a re-read table (Lines, 70, references Orders, 10) and the
        // history table of a re-read current table (Prices_History, 11, of Prices, 12); the saved read's own Via finds the latter too.
        var widened = plan.Widen([70], listing, saved.Table, changed.Listing());
        check(widened.Units.IsSupersetOf(plan.Units) && widened.Units.Contains(70) && widened.Units.Contains(11) && widened.Reread.Contains(71) && !widened.Keeps(70) && !widened.Keeps(11)
            && plan.Widen([], listing, saved.Table, changed.Listing()).Units.Contains(11) && plan.Widen([71], listing, saved.Table, changed.Listing()).Units.Contains(70),
            "a re-read widens to the tables whose foreign keys reference what it reads, and to the history tables shown below it, each with its children: " + string.Join(",", widened.Reread.Order()));
        plan = widened;
        var merge = new DatabaseReader("Sales", world.Limits, world.Pool, saved);
        var seeded = merge.Seed(saved, listing, plan.Keeps);
        var changedSets = Sets(changed, plan.Reread);
        var merged = await merge.ReadAsync(new SearchCostChecks.Batch([.. changedSets]), true, CancellationToken.None);
        check(seeded && merged is not null && Content(merged) == Content(expected),
            "a selective re-read merged with the saved read holds exactly what a whole read of the changed database holds\n" + (merged is null ? "none" : Diff(Content(merged), Content(expected))));
        check(merged is not null && ListingContent(merged, merge.Listing) == ListingContent(expected, whole.Listing),
            "and its listing is the whole read's, entry for entry");
        check(merge.ObjectSums == Sums(changed) && whole.ObjectSums == Sums(changed) && merge.Counts.Matches(Committed(changedSets), true, true, lengths: true),
            "a selective re-read's summed hashes (kept and read again) are the changed database's, and its counts are its own batch's");
        check(merge.ObjectSums != Sums(start), "an object changed since the saved read moves the summed hashes");
        var batchRows = changed.Objects.Count(item => plan.Reread.Contains(item.Id) || item.Parent == TableType);
        check(merge.Listed == batchRows && batchRows < changed.Objects.Count,
            "the batch read only the changed objects' rows (" + merge.Listed + " of " + changed.Objects.Count + ")");
        world.Connection.Abandon(expected);
        if (merged is not null)
        {
            // The merged read replaces the saved one as a reload holds it: its share moves over, nothing is lost or counted twice.
            world.Connection.Put(merged);
            world.Connection.Abandon(saved);
            // Alone in a world of its own, the whole read's names cost the pool what the merged read's do: nothing is counted twice.
            var alone = new IndexFileChecks.World();
            var single = (await new DatabaseReader("Sales", alone.Limits, alone.Pool).ReadAsync(Batch(changed), true, CancellationToken.None))!;
            var texts = alone.Budget.Used - single.Bytes;
            alone.Connection.Abandon(single);
            check(world.Budget.Used - merged.Bytes == texts && alone.Empty,
                "the merged read is charged once, the saved read's share given back (" + (world.Budget.Used - merged.Bytes) + " bytes of texts against " + texts + ")");
            world.Connection.KeepWhere(_ => false, gone: false);
        }
        else world.Connection.Abandon(saved);
        check(world.Empty, "every read given back leaves the budget and the pool empty");

        // Too little memory to copy what is kept: the seed gives back what it took and the database is reported too large.
        var tight = new IndexFileChecks.World(new ObjectIndexLimits { MemoryBytes = 1 << 20, NamesReserveBytes = 0 });
        var small = (await new DatabaseReader("Sales", tight.Limits, tight.Pool).ReadAsync(Batch(start), true, CancellationToken.None))!;
        var used = tight.Budget.Used;
        tight.Budget.Force(tight.Budget.Limit);
        var refused = new DatabaseReader("Sales", tight.Limits, tight.Pool);
        var seedRefused = !refused.Seed(small, listing, plan.Keeps);
        tight.Budget.Release(tight.Budget.Limit);
        check(seedRefused && tight.Budget.Used == used, "a seed past the budget answers false and gives back what it took");
        tight.Connection.Abandon(small);
        check(tight.Empty, "and the saved read given back leaves nothing held");
    }

    /// <summary>Reads <paramref name="start"/> whole, then <paramref name="changed"/> both whole and as a selective re-read merged with
    /// the saved read (widened by the tables the server reports as <paramref name="related"/>, or not widened); null when they hold the
    /// same, else their difference.</summary>
    private static async Task<string?> MergeDiff(Model start, Model changed, int[] related, bool widen = true)
    {
        var world = new IndexFileChecks.World();
        var first = new DatabaseReader("Sales", world.Limits, world.Pool);
        var saved = (await first.ReadAsync(Batch(start), true, CancellationToken.None))!;
        var listing = SqlListing.View(first.Listing!, saved.Table.Count)!.Value;
        var expected = (await new DatabaseReader("Sales", world.Limits, world.Pool).ReadAsync(Batch(changed), true, CancellationToken.None))!;
        var plan = SqlReloadPlan.Of(listing, changed.Listing());
        if (widen) plan = plan.Widen(related, listing, saved.Table, changed.Listing());
        var merge = new DatabaseReader("Sales", world.Limits, world.Pool, saved);
        if (!merge.Seed(saved, listing, plan.Keeps)) return "the seed was refused";
        var merged = await merge.ReadAsync(new SearchCostChecks.Batch([.. Sets(changed, plan.Reread)]), true, CancellationToken.None);
        if (merged is null) return "the merge failed";
        return Content(merged) == Content(expected) ? null : Diff(Content(merged), Content(expected));
    }

    /// <summary>The history cases: a history table that becomes visible below a kept current table, and one that versioning was
    /// turned off for (the server no longer reports it, so only the saved read's Via finds it).</summary>
    private static async Task HistoryCases(Action<bool, string> check)
    {
        var plain = Start();
        plain.Objects.RemoveAll(item => item.Id == 11);
        plain.Columns.Remove((11, "rate", 1, 56));
        var appears = plain.Clone();
        appears.Objects.Add(new(11, "Prices_History", "U", Modified: Later, Variant: 6, Current: 12));
        appears.Columns.Add((11, "rate", 1, 56));
        var shown = await MergeDiff(plain, appears, []);
        check(shown is null, "a history table that appears below a kept current table is linked below it as a whole read links it\n" + shown);

        var start = Start();
        var off = start.Clone();
        Obj Find(int id) => off.Objects.Single(item => item.Id == id);
        off.Objects[off.Objects.IndexOf(Find(12))] = Find(12) with { Modified = Later };
        off.Objects[off.Objects.IndexOf(Find(11))] = Find(11) with { Variant = 0, Current = null };
        var unlinked = await MergeDiff(start, off, []);
        var unwidened = await MergeDiff(start, off, [], widen: false);
        check(unlinked is null && unwidened is not null,
            "a history table whose versioning was turned off is read again through the saved Via, as a whole read shows it; without widening it would stay below its old table\n" + unlinked);
    }

    /// <summary>K20: a reload's selective re-read takes over the loaded read's charge as its own (the loaded read is never held, so
    /// it gives no credit): with room for only one copy, the merge fits, nothing is forced past the limit, and once the merged
    /// read is held and the loaded one let go, the merged read is charged once and nothing is left over.</summary>
    private static async Task Adopted(Action<bool, string> check)
    {
        var start = Start();
        var changed = Changed(start);
        // What each read costs alone (records and texts) and what its texts cost the pool, in a world of its own.
        static async Task<(long Used, long Texts)> Alone(Model model)
        {
            var alone = new IndexFileChecks.World();
            var read = (await new DatabaseReader("Sales", alone.Limits, alone.Pool).ReadAsync(Batch(model), true, CancellationToken.None))!;
            var used = alone.Budget.Used;
            alone.Connection.Abandon(read);
            return (used, used - read.Bytes);
        }
        var ((savedAlone, _), (mergedAlone, mergedTexts)) = (await Alone(start), await Alone(changed));
        // No names' reserve: what is checked is the budget alone (the reserve's own check follows).
        var world = new IndexFileChecks.World(new ObjectIndexLimits { DefinitionChars = 2000, NamesReserveBytes = 0 });
        var reader = new DatabaseReader("Sales", world.Limits, world.Pool);
        var loaded = (await reader.ReadAsync(Batch(start), true, CancellationToken.None))!;
        var listing = SqlListing.View(reader.Listing!, loaded.Table.Count)!.Value;
        var plan = SqlReloadPlan.Of(listing, changed.Listing());
        // Room for the loaded read and what the changes add, never for a second copy of it.
        world.Budget.Limit = world.Budget.Used + Math.Max(0, mergedAlone - savedAlone) + 4096;
        var merge = new DatabaseReader("Sales", world.Limits, world.Pool);
        merge.Adopt(loaded.Bytes - loaded.Credited);
        var seeded = merge.Seed(loaded, listing, plan.Keeps);
        var merged = await merge.ReadAsync(Batch(changed, plan.Reread), true, CancellationToken.None);
        check(seeded && merged is { Credited: 0, CreditFrom: null }, "with room for one copy of the database, a re-read that took over the loaded read's charge fits, with no credit"
            + " (limit " + world.Budget.Limit + ", saved " + savedAlone + ", merged " + mergedAlone + ")");
        if (merged is null) return;
        world.Connection.Put(merged);
        var atPut = world.Budget.Used;
        merge.ReleaseAdopted();
        world.Connection.Disown(loaded);
        check(world.Budget.CreditForced == 0 && atPut <= world.Budget.Limit && world.Budget.Used - merged.Bytes == mergedTexts,
            "holding it forces nothing past the limit, and once the loaded read is let go the merged read is charged once: its records and"
            + " its texts, as a whole read's (" + (world.Budget.Used - merged.Bytes) + " of " + mergedTexts + ", at put " + atPut + " of " + world.Budget.Limit + ")");
        world.Connection.KeepWhere(_ => false, gone: false);
        check(world.Empty, "and dropping it leaves nothing charged and nothing released twice");

        // Below the names' reserve, a charge taken over lets the re-read find the definitions the loaded read holds, as credit did.
        async Task<string> Reserved(bool adopt)
        {
            var tight = new IndexFileChecks.World();
            var first = new DatabaseReader("Sales", tight.Limits, tight.Pool);
            var saved = (await first.ReadAsync(Batch(start), true, CancellationToken.None))!;
            tight.Budget.Limit = tight.Budget.Used + tight.Limits.NamesReserveBytes / 2;
            var reread = new DatabaseReader("Sales", tight.Limits, tight.Pool, adopt ? null : saved);
            if (adopt) reread.Adopt(saved.Bytes);
            reread.Seed(saved, SqlListing.View(first.Listing!, saved.Table.Count)!.Value, plan.Keeps);
            var read = await reread.ReadAsync(Batch(changed, plan.Reread), true, CancellationToken.None);
            return read is null ? "none" : Content(read);
        }
        var (byAdopt, byCredit) = (await Reserved(true), await Reserved(false));
        check(byAdopt == byCredit && byAdopt != "none", "below the names' reserve, a re-read that took the loaded read's charge over holds what one credited from it held\n" + Diff(byAdopt, byCredit));

        // A re-read given up after taking the charge over gives back the whole of it, and the loaded read only its references.
        var again = new IndexFileChecks.World();
        var first = new DatabaseReader("Sales", again.Limits, again.Pool);
        var held = (await first.ReadAsync(Batch(start), true, CancellationToken.None))!;
        var failing = new DatabaseReader("Sales", again.Limits, again.Pool);
        failing.Adopt(held.Bytes - held.Credited);
        failing.Seed(held, SqlListing.View(first.Listing!, held.Table.Count)!.Value, plan.Keeps);
        failing.Abandon();
        again.Connection.Disown(held);
        check(again.Empty, "a re-read abandoned after taking the loaded read's charge over leaves nothing charged");
    }

    /// <summary>K20: a rebuild's predecessor is pinned with its lookup (GetAndPin). One dropped while the rebuild reads (a listing
    /// that no longer names it, a read that replaced it, a disconnect) keeps its share charged as the rebuild's credit: the rebuild
    /// takes it over when held, nothing is forced past the limit, and the unpin gives back what is left. An unpinned predecessor's
    /// credit is still forced, and counted (CreditForced), which the checks of each site watch.</summary>
    private static async Task Credits(Action<bool, string> check)
    {
        var none = new HashSet<string>(StringComparer.Ordinal);
        {
            var world = new IndexFileChecks.World();
            var first = await IndexFileChecks.Database(world);
            world.Connection.Put(first);
            var pinned = world.Connection.GetAndPin("Sales");
            check(ReferenceEquals(pinned, first) && first.Pins == 1 && world.Connection.GetAndPin("Nowhere") is null, "GetAndPin answers the held read, pinned, and nothing for a database not held");
            var next = await IndexFileChecks.Database(world, credit: pinned, extraTables: 2);
            world.Connection.Keep(none);
            world.Connection.Put(next);
            world.Connection.Unpin(pinned);
            check(world.Budget.CreditForced == 0 && next.Credited > 0 && first.Pins == 0, "a rebuild whose pinned predecessor a listing dropped meanwhile takes its held-back share over: nothing forced");
            world.Connection.KeepWhere(_ => false, gone: false);
            check(world.Empty, "and once it is dropped too, nothing is left charged or released twice");
        }
        {
            var world = new IndexFileChecks.World();
            world.Connection.Put(await IndexFileChecks.Database(world));
            var unpinned = world.Connection.Get("Sales");
            var next = await IndexFileChecks.Database(world, credit: unpinned, extraTables: 2);
            world.Connection.Keep(none);
            world.Connection.Put(next);
            check(world.Budget.CreditForced == next.Credited && next.Credited > 0, "an unpinned predecessor dropped meanwhile leaves its credit to be forced, and counted");
            world.Connection.KeepWhere(_ => false, gone: false);
            check(world.Empty, "which is charged once all the same");
        }
        {
            var world = new IndexFileChecks.World();
            world.Connection.Put(await IndexFileChecks.Database(world));
            var pinned = world.Connection.GetAndPin("Sales");
            var next = await IndexFileChecks.Database(world, credit: pinned, extraTables: 2);
            // Another read replaces the predecessor (a check's whole read), then the rebuild lands on top of it.
            world.Connection.Put(await IndexFileChecks.Database(world, extraTables: 1));
            world.Connection.Put(next);
            world.Connection.Unpin(pinned);
            check(world.Budget.CreditForced == 0, "a rebuild whose pinned predecessor another read replaced meanwhile takes the held-back share over");
            world.Connection.KeepWhere(_ => false, gone: false);
            check(world.Empty, "and the read between them is given back whole");
        }
        {
            var world = new IndexFileChecks.World();
            world.Connection.Put(await IndexFileChecks.Database(world));
            var pinned = world.Connection.GetAndPin("Sales");
            var next = await IndexFileChecks.Database(world, credit: pinned, extraTables: 2);
            world.Connection.Keep(none);
            world.Connection.Abandon(next);
            world.Connection.Unpin(pinned);
            check(world.Empty, "a rebuild given up after its pinned predecessor was dropped gives everything back once unpinned");
        }
        {
            var world = new IndexFileChecks.World();
            world.Connection.Put(await IndexFileChecks.Database(world));
            var pinned = world.Connection.GetAndPin("Sales");
            var next = await IndexFileChecks.Database(world, credit: pinned, extraTables: 2);
            world.Connection.Put(next);
            world.Connection.Unpin(pinned);
            world.Connection.KeepWhere(_ => false, gone: false);
            check(world.Budget.CreditForced == 0 && world.Empty, "a rebuild held over its pinned predecessor moves its share over as before");
        }
        {
            var world = new IndexFileChecks.World();
            world.Connection.Put(await IndexFileChecks.Database(world));
            var pinned = world.Connection.GetAndPin("Sales");
            var next = await IndexFileChecks.Database(world, credit: pinned, extraTables: 2);
            world.Connection.Dispose();
            world.Connection.Abandon(next);
            world.Connection.Unpin(pinned);
            check(world.Budget.CreditForced == 0 && world.Empty, "a disconnect while a rebuild reads gives everything back, the pinned predecessor's share at its unpin");
        }
        {
            // The server's own objects are pinned the same way.
            var world = new IndexFileChecks.World();
            world.Connection.PutServer(await IndexFileChecks.Database(world, name: ObjectSearchService.ServerScope));
            var server = world.Connection.PinServer();
            var next = await IndexFileChecks.Database(world, credit: server, name: ObjectSearchService.ServerScope, extraTables: 2);
            world.Connection.PutServer(await IndexFileChecks.Database(world, name: ObjectSearchService.ServerScope, extraTables: 1));
            world.Connection.PutServer(next);
            world.Connection.Unpin(server);
            check(world.Budget.CreditForced == 0 && server!.Pins == 0 && world.Connection.PinAgent() is null, "the server's objects are pinned too, and a replaced one's share moves over");
            world.Connection.Dispose();
            check(world.Empty, "leaving nothing once disconnected");
        }
        {
            // K21: a read held without its listing kept as Extra (whatever path holds it: a fingerprint that moved, a read kept
            // after it failed part way or its batch failed to close) gives the listing's charge back as it is held; one that keeps
            // it stays charged for it, once.
            var world = new IndexFileChecks.World();
            var reader = new DatabaseReader("Sales", world.Limits, world.Pool);
            var read = (await reader.ReadAsync(Batch(Start()), true, CancellationToken.None))!;
            var (bytes, used, length) = (read.Bytes, world.Budget.Used, reader.Listing!.Length);
            check(length > 0 && read.ListingCharge == length, "a read with a listing knows what its listing was charged");
            world.Connection.Put(read);
            check(read.Bytes == bytes - length && world.Budget.Used == used - length && read.ListingCharge == 0, "held without it, the listing's charge goes back");
            var keeper = new DatabaseReader("Sales", world.Limits, world.Pool);
            var kept = (await keeper.ReadAsync(Batch(Start()), true, CancellationToken.None))!;
            kept.Extra = keeper.Listing;
            var keptBytes = kept.Bytes;
            world.Connection.Put(kept);
            check(kept.Bytes == keptBytes && kept.Extra.Length == length, "held with it kept as Extra, the read stays charged for it");
            world.Connection.KeepWhere(_ => false, gone: false);
            check(world.Empty, "and each is charged exactly what it holds, given back once");
            // The part taken from credit goes back to the share it was lent from, never past it.
            var lent = new IndexFileChecks.World();
            var firstReader = new DatabaseReader("Sales", lent.Limits, lent.Pool);
            var first = (await firstReader.ReadAsync(Batch(Start()), true, CancellationToken.None))!;
            first.Extra = firstReader.Listing;
            lent.Connection.Put(first);
            var pinned = lent.Connection.GetAndPin("Sales");
            var again = (await new DatabaseReader("Sales", lent.Limits, lent.Pool, pinned).ReadAsync(Batch(Start()), true, CancellationToken.None))!;
            var (againBytes, againListing, lentUsed) = (again.Bytes, again.ListingCharge, lent.Budget.Used);
            check(again.Credited == again.Bytes && againListing > 0 && againBytes == first.Bytes, "a rebuild the size of its predecessor is all credit, its listing included");
            lent.Connection.Put(again);
            lent.Connection.Unpin(pinned);
            // The listing left its credit, so the predecessor's share released on the swap includes it: the budget falls by it.
            check(again.Bytes == againBytes - againListing && again.Credited == again.Bytes && lent.Budget.Used == lentUsed - againListing && lent.Budget.CreditForced == 0,
                "held without its listing, it gives the listing back from its credit, and the swap releases that part of the share");
            lent.Connection.KeepWhere(_ => false, gone: false);
            check(lent.Empty, "leaving nothing once dropped");
        }
    }

    private static bool ReleaseRead(IndexFileChecks.World world, DatabaseIndex read)
    {
        world.Connection.Abandon(read);
        return true;
    }

    private static string Diff(string actual, string expected)
    {
        var a = actual.Split('\n');
        var e = expected.Split('\n');
        var text = new StringBuilder();
        foreach (var line in a.Except(e)) text.Append("+ ").Append(line).Append('\n');
        foreach (var line in e.Except(a)) text.Append("- ").Append(line).Append('\n');
        return text.ToString();
    }
}
