using System.Data;
using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// The Names tier's bytes per object (docs/index-tiering-plan.md, decision D1), run by hand: what one Names entry costs the
/// budget with its records, text slots, pooled names and, for BigQuery, its fact slot and pooled facts' texts. A SQL Server
/// database of the 300k bench database's shape (docs/testing.md) with longer, realistic names is read by the real
/// <see cref="DatabaseReader"/> from a synthetic batch, and a live database too when one is named (with its columns, so the split
/// is the one a whole read makes); BigQuery projects are fakes read by the real <see cref="BigQueryReader"/>. Prints one JSON line
/// per measurement; measures only. <c>--index-names-bench [server database]</c>: the live database is read only when both are
/// given (Windows authentication).
/// </summary>
internal static class IndexNamesBench
{
    public const string Argument = "--index-names-bench";

    /// <summary>The names cap at the default limit: half of 512 MiB.</summary>
    private const long NamesCap = 256L << 20;

    public static async Task RunAsync(string[] args)
    {
        await SyntheticAsync();
        if (args is [_, var server, var database]) await SqlServerAsync(server, database);
        BigQuery("warehouse", datasets: 40, objects: 2_500, routines: 0.1);
        BigQuery("many small datasets", datasets: 5_000, objects: 20, routines: 0.2);
        BigQuery("sharded events", datasets: 10, objects: 10_000, routines: 0);
    }

    /// <summary>What a table's Names tier costs: its entries, their text slots and the pool's cost of the texts in its Names range
    /// that <paramref name="seen"/> has not counted yet (a text pooled once is shared by every unit that names it).</summary>
    private static (long Records, long Slots, long Texts) Names(ObjectTable table, HashSet<object> seen)
    {
        var texts = 0L;
        for (var id = 0; id < table.NameTextCount; id++)
            if (table.Texts[id] is { } text && seen.Add(text)) texts += StringPool.Cost(text);
        return (table.NamesCount * IndexMemory.RecordBytes, table.NameTextCount * IndexMemory.SlotBytes, texts);
    }

    private static void Print(string name, long objects, long records, long slots, long texts, long facts, long shards, double ms)
    {
        var total = records + slots + texts + facts + shards;
        var perObject = objects == 0 ? 0 : (double)total / objects;
        Console.WriteLine(JsonSerializer.Serialize(new
        {
            name, objects, records, slots, texts, facts, shards, total, bytesPerObject = Math.Round(perObject, 1),
            objectsInCap = perObject == 0 ? 0 : (long)(NamesCap / perObject), ms = Math.Round(ms)
        }));
    }

    private static DataTable Rows((string Name, Type Type)[] columns, IEnumerable<object?[]> rows)
    {
        var table = new DataTable();
        foreach (var (name, type) in columns) table.Columns.Add(name, type);
        table.BeginLoadData();
        foreach (var row in rows) table.Rows.Add([.. row.Select(value => value ?? DBNull.Value)]);
        table.EndLoadData();
        return table;
    }

    /// <summary>The 300k bench database's objects (30k tables with their keys, defaults, checks and foreign keys, 60k views, 109k
    /// procedures, 40k functions, 1k DML triggers) in 20 schemas, named as applications name them rather than as the bench script
    /// does (t_1, p_1), so the names' texts are not undercounted.</summary>
    private static async Task SyntheticAsync()
    {
        var at = new DateTime(2026, 11, 1, 0, 0, 0, DateTimeKind.Unspecified);
        static string D6(int value) => value.ToString("D6", CultureInfo.InvariantCulture);
        string Schema(int n) => "sales_" + (n % 20 + 1).ToString("D2", CultureInfo.InvariantCulture);
        IEnumerable<object?[]> Objects()
        {
            object?[] Row(int id, int n, string name, string type, int parent = 0) => [id, Schema(n), name, type, at.AddSeconds(n), parent, false, (byte)0, null];
            for (var n = 0; n < 30_000; n++)
            {
                var table = 1_000_000 + n;
                yield return Row(table, n, "Customer_Orders_" + D6(n), "U");
                yield return Row(10_000_000 + n, n, "PK_Customer_Orders_" + D6(n), "PK", table);
                if (n % 2 == 0) yield return Row(11_000_000 + n, n, "DF_Customer_Orders_" + D6(n) + "_Status", "D", table);
                if (n % 3 == 0) yield return Row(12_000_000 + n, n, "FK_Customer_Orders_" + D6(n) + "_Parent", "F", table);
                if (n % 6 == 0) yield return Row(13_000_000 + n, n, "CK_Customer_Orders_" + D6(n) + "_Amount", "C", table);
                if (n < 1_000) yield return Row(14_000_000 + n, n, "TR_Customer_Orders_" + D6(n) + "_Audit", "TR", table);
            }
            for (var n = 0; n < 60_000; n++) yield return Row(2_000_000 + n, n, "vw_Customer_Orders_Summary_" + D6(n), "V");
            for (var n = 0; n < 109_000; n++) yield return Row(3_000_000 + n, n, "usp_Customer_Orders_Update_" + D6(n), "P");
            for (var n = 0; n < 40_000; n++) yield return Row(4_000_000 + n, n, "fn_Customer_Orders_Total_" + D6(n), n < 20_000 ? "FN" : n < 30_000 ? "IF" : "TF");
        }
        var batch = new SearchCostChecks.Batch([
            Rows([("id", typeof(int)), ("schema", typeof(string)), ("name", typeof(string)), ("type", typeof(string)), ("modified", typeof(DateTime)), ("parent", typeof(int)),
                ("system", typeof(bool)), ("variant", typeof(byte)), ("current", typeof(int))], Objects()),
            Rows([("id", typeof(int)), ("schema", typeof(string)), ("name", typeof(string)), ("table", typeof(bool)), ("assembly", typeof(bool)), ("object", typeof(int))], []),
            Rows([("code", typeof(string)), ("schema", typeof(string)), ("name", typeof(string)), ("modified", typeof(DateTime)), ("system", typeof(bool))],
                Enumerable.Range(0, 20).Select(n => new object?[] { "SC", null, Schema(n), null, false })),
            Rows([("id", typeof(int)), ("name", typeof(string)), ("modified", typeof(DateTime)), ("system", typeof(bool))], []),
            Rows([("name", typeof(string)), ("modified", typeof(DateTime))], []),
            Rows([("cased", typeof(bool)), ("dotted", typeof(bool))], [[false, false]])
        ]);
        var limits = new ObjectIndexLimits { MemoryBytes = 8L << 30, NamesReserveBytes = 1L << 30 };
        var pool = new StringPool(new IndexBudget(limits.MemoryBytes));
        var watch = Stopwatch.StartNew();
        var unit = await new DatabaseReader("Sales", limits, pool).ReadAsync(batch, false, CancellationToken.None, children: false) ?? throw new InvalidOperationException("The bench's database did not fit.");
        watch.Stop();
        var problem = IndexTiers.Problem(unit.Table);
        if (problem is not null) throw new InvalidOperationException("The bench's table is not laid out by tier: " + problem);
        var (records, slots, texts) = Names(unit.Table, new HashSet<object>(ReferenceEqualityComparer.Instance));
        Print("sqlserver synthetic 300k-object database (names as applications name them)", unit.Table.NamesCount, records, slots, texts, 0, 0, watch.Elapsed.TotalMilliseconds);
    }

    private static async Task SqlServerAsync(string server, string database)
    {
        var limits = new ObjectIndexLimits { MemoryBytes = 8L << 30, NamesReserveBytes = 1L << 30 };
        var pool = new StringPool(new IndexBudget(limits.MemoryBytes));
        var builder = new SqlConnectionStringBuilder { DataSource = server, InitialCatalog = database, IntegratedSecurity = true, TrustServerCertificate = true, ApplicationName = "Varia index names bench" };
        var watch = Stopwatch.StartNew();
        await using var connection = new SqlConnection(builder.ConnectionString);
        await connection.OpenAsync();
        await using var command = connection.CreateCommand();
        command.CommandTimeout = 0;
        ObjectSearchService.InDatabase(command, database, true, ObjectSearchSql.Batch(new SqlRender(ExplorerCatalog.MaxBand), false, children: true));
        var reader = new DatabaseReader(database, limits, pool);
        var unit = await ObjectSearchService.ReadBatchAsync(command, rows => reader.ReadAsync(rows, false, CancellationToken.None, true), _ => { }, CancellationToken.None)
            ?? throw new InvalidOperationException("The bench's database did not fit.");
        watch.Stop();
        var table = unit.Table;
        var problem = IndexTiers.Problem(table);
        if (problem is not null) throw new InvalidOperationException("The database's table is not laid out by tier: " + problem);
        var (records, slots, texts) = Names(table, new HashSet<object>(ReferenceEqualityComparer.Instance));
        Print("sqlserver " + database + " (" + (table.Count - table.NamesCount).ToString(CultureInfo.InvariantCulture) + " detail children)", table.NamesCount, records, slots, texts, 0, 0, watch.Elapsed.TotalMilliseconds);
    }

    /// <summary>A fake project of <paramref name="datasets"/> datasets of <paramref name="objects"/> objects each, read with columns:
    /// tables with layout (partitioning and clustering, which repeat across tables) and descriptions, views, and a share of routines
    /// with signatures; in the sharded project, its tables are date-sharded groups (charged as names with their prefix and shards).</summary>
    private static void BigQuery(string name, int datasets, int objects, double routines)
    {
        var limits = new ObjectIndexLimits { MemoryBytes = 8L << 30, NamesReserveBytes = 1L << 30, DefinitionChars = 2000 };
        var pool = new StringPool(new IndexBudget(limits.MemoryBytes));
        var seen = new HashSet<object>(ReferenceEqualityComparer.Instance);
        var (count, records, slots, texts, facts, shards) = (0L, 0L, 0L, 0L, 0L, 0L);
        var watch = Stopwatch.StartNew();
        var held = new List<DatabaseIndex>();
        string[] partitionings = ["DAY on _PARTITIONTIME", "DAY on event_date", "MONTH on created_at", "RANGE on bucket"];
        string[] clusterings = ["customer_id", "customer_id, region", "account_id, event_name", "sku"];
        for (var set = 0; set < datasets; set++)
        {
            var entries = new List<BigQueryEntry>(objects);
            // Names unique across the project, as real datasets' mostly are: the conservative case, since a name a sibling holds is pooled once.
            var suffix = "_" + set.ToString("D4", CultureInfo.InvariantCulture) + "_";
            var routineCount = (int)(objects * routines);
            for (var at = 0; at < objects; at++)
            {
                var created = 1_700_000_000_000 + at * 1000L;
                IReadOnlyList<BigQueryColumn> columns = [new("id", false, "INT64", false, null), new("customer_id", false, "STRING", true, null), new("amount", false, "NUMERIC", true, "The order's total."),
                    new("created_at", false, "TIMESTAMP", true, null), new("region", false, "STRING", true, null)];
                if (at < routineCount)
                    entries.Add(new BigQueryEntry("bqRoutine", "bqRoutines", "scalar", "fn_normalize" + suffix + at.ToString("D5", CultureInfo.InvariantCulture), created, created,
                        Detail: new BigQueryDetail(null, created, null, [], Signature: "(value STRING, scale INT64) -> NUMERIC")));
                else if (at % 10 == 9)
                    entries.Add(new BigQueryEntry("bqView", "bqViews", null, "v_orders_by_region" + suffix + at.ToString("D5", CultureInfo.InvariantCulture), created, null,
                        Detail: new BigQueryDetail(null, created, null, columns)));
                else if (name == "sharded events")
                {
                    // A date-sharded group listed as its newest shard, with its group (prefix, count, first and last shard).
                    var prefix = "events" + suffix + at.ToString("D5", CultureInfo.InvariantCulture) + "_";
                    entries.Add(new BigQueryEntry("bqTable", "bqTables", null, prefix + "20261130", created, null, Shards: new Varia.Backend.BigQueryShardsDto(prefix, 61, prefix + "20261001", prefix + "20261130"),
                        Detail: new BigQueryDetail(null, created, null, columns, Rows: 1_000_000 + at, Bytes: 64_000_000 + at, Description: "One day of storefront events.")));
                }
                else
                    entries.Add(new BigQueryEntry("bqTable", "bqTables", null, "fct_orders" + suffix + at.ToString("D5", CultureInfo.InvariantCulture), created, null,
                        Detail: new BigQueryDetail(null, created, null, columns, Rows: 1_000_000 + at, Bytes: 64_000_000 + at, Partitioning: partitionings[at % partitionings.Length],
                            Clustering: clusterings[at % clusterings.Length], Description: "Orders placed through the storefront, one row per order.")));
            }
            var unit = new BigQueryReader(limits, pool, null).Read("bench-project", "dataset_" + set.ToString("D4", CultureInfo.InvariantCulture), entries, true, false)
                ?? throw new InvalidOperationException("The bench's dataset did not fit.");
            var problem = IndexTiers.Problem(unit.Table, unit.Facts);
            if (problem is not null) throw new InvalidOperationException("The dataset's table is not laid out by tier: " + problem);
            var (r, s, t) = Names(unit.Table, seen);
            var groups = unit.Facts!.ShardGroups.Values.Sum(group => BigQueryFacts.ShardBytes + IndexMemory.StringBytes(group.Prefix.Length) + IndexMemory.StringBytes(group.First.Length) + IndexMemory.StringBytes(group.Last.Length));
            (count, records, slots, texts, facts, shards) = (count + unit.Table.NamesCount, records + r, slots + s, texts + t, facts + unit.Facts.SlotsBytes, shards + groups);
            held.Add(unit);
        }
        watch.Stop();
        Print("bigquery " + name + " (" + datasets.ToString(CultureInfo.InvariantCulture) + " datasets of " + objects.ToString(CultureInfo.InvariantCulture) + ")", count, records, slots, texts, facts, shards, watch.Elapsed.TotalMilliseconds);
        GC.KeepAlive(held);
    }
}
