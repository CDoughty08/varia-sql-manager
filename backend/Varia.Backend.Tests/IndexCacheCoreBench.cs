using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// T-3a-2 cache core benchmarks (docs/index-tiering-plan.md, T-3a-2 and D17), run by hand (not part of checks):
/// <list type="number">
/// <item><b>Eviction throughput &amp; latency over 5,000 small Stored units</b>: fills to near the limit, then measures
/// (i) bulk <see cref="ObjectSearchService.EvictBytes"/> throughput (50% lower-tier pressure and full drain to stubs),
/// (ii) per-reservation latency when admission-queue heads must evict (p50/p95/p99 over interactive reservations),
/// (iii) <see cref="ObjectSearchService.EnforceNamesCap"/> enforcement time, and (iv) full byte drain on dispose.</item>
/// <item><b>D17 structure memory of two connections to one store scope</b>: saves realistic units to a real
/// <see cref="IndexStore"/> and loads the same saved units into two <see cref="ConnectionIndex"/>es sharing one
/// <see cref="StringPool"/> and <see cref="IndexBudget"/>, reporting shared texts vs per-connection structures
/// (entries, slots, details, facts, lookup arrays) and the second connection's added bytes as a share of the total.</item>
/// </list>
/// <c>--index-cache-core-bench [unitCount] [d17BqCount] [d17SqlCount]</c>.
/// </summary>
internal static class IndexCacheCoreBench
{
    public const string Argument = "--index-cache-core-bench";
    private const long KiB = 1024L;
    private const long MiB = 1024L * 1024;
    private const int DefaultUnits = 5_000;
    private const int DefaultD17BigQueryUnits = 2_000;
    private const int DefaultD17SqlUnits = 200;

    public static async Task RunAsync(string[] args)
    {
        var unitCount = args.Length > 1 ? int.Parse(args[1], CultureInfo.InvariantCulture) : DefaultUnits;
        var d17BqCount = args.Length > 2 ? int.Parse(args[2], CultureInfo.InvariantCulture) : DefaultD17BigQueryUnits;
        var d17SqlCount = args.Length > 3 ? int.Parse(args[3], CultureInfo.InvariantCulture) : DefaultD17SqlUnits;

        Console.WriteLine($"IndexCacheCoreBench (T-3a-2) | .NET {Environment.Version} | {RuntimeInformation.OSDescription.Trim()} | {Environment.ProcessorCount} logical CPUs");
        Console.WriteLine();

        await RunEvictionBenchAsync(unitCount);
        Console.WriteLine();
        await RunD17BenchAsync(d17BqCount, d17SqlCount);
    }

    // ---- Bench (a): Eviction throughput & latency over 5,000 small Stored units ----

    private static async Task RunEvictionBenchAsync(int unitCount)
    {
        Console.WriteLine($"=== (a) Eviction Throughput & Latency ({unitCount:N0} small Stored BigQuery datasets, 16 objects + columns + defs + lookups each) ===");

        // (i) Bulk EvictBytes: 50% lower-tier pressure, then full drain to stubs.
        BulkResult bulkHalf, bulkFull;
        bool bulkDrained;
        long fillUsed, fillTexts, fillNamesTotal;
        double fillMs;
        {
            var limits = new ObjectIndexLimits { MemoryBytes = 2L << 30, NamesReserveBytes = 512L * MiB };
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost(), limits);
            var (c1, c2, elapsedMs) = PopulateSmallDatasets(search, unitCount, buildLookups: true);
            fillMs = elapsedMs;
            fillUsed = search.Budget.Used;
            fillTexts = search.Pool.Stats.Bytes;
            fillNamesTotal = search.NamesCap.NamesTotalBytes;

            // Fill near the limit (leave 64 KiB headroom) and turn eviction on.
            var nearLimit = fillUsed + 64 * KiB;
            limits.MemoryBytes = nearLimit;
            limits.NamesReserveBytes = nearLimit / 4;
            search.Budget.SetLimitWithoutNotify(nearLimit);
            search.EvictionEnabled = true;

            var targetHalf = fillUsed / 2;
            var evBeforeHalf = search.EvictionCounts.Evictions;
            var sw = Stopwatch.StartNew();
            var freedHalf = search.EvictBytes(targetHalf);
            sw.Stop();
            var evHalf = search.EvictionCounts.Evictions - evBeforeHalf;
            bulkHalf = new BulkResult("Bulk EvictBytes (50% target)", evHalf, CountTouchedUnits(c1, c2, fullyHot: false), freedHalf, sw.Elapsed.TotalMilliseconds);

            // Continue draining every remaining evictable tier down to stubs.
            var evBeforeRest = search.EvictionCounts.Evictions;
            var swRest = Stopwatch.StartNew();
            var freedRest = search.EvictBytes(long.MaxValue / 4);
            swRest.Stop();
            var evTotal = evHalf + (search.EvictionCounts.Evictions - evBeforeRest);
            var stubsCount = c1.Databases.Count(u => u.StubOnly) + c2.Databases.Count(u => u.StubOnly);
            bulkFull = new BulkResult("Bulk EvictBytes (all -> stubs)", evTotal, stubsCount, freedHalf + freedRest, sw.Elapsed.TotalMilliseconds + swRest.Elapsed.TotalMilliseconds);

            c1.Dispose();
            c2.Dispose();
            bulkDrained = VerifyDrained(search);
        }

        // (ii) Per-reservation latency when admission-queue heads must evict.
        const int ReservationCount = 500;
        const long ReserveBytes = 64 * KiB;
        ReservationResult resStats;
        bool resDrained;
        {
            var limits = new ObjectIndexLimits { MemoryBytes = 2L << 30, NamesReserveBytes = 512L * MiB };
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost(), limits);
            var (c1, c2, _) = PopulateSmallDatasets(search, unitCount, buildLookups: true);
            var exactUsed = search.Budget.Used;
            limits.MemoryBytes = exactUsed;
            limits.NamesReserveBytes = exactUsed / 4;
            search.Budget.SetLimitWithoutNotify(exactUsed);
            search.EvictionEnabled = true;

            // Hold every granted reservation until the loop finishes so free room stays ~0 and every head must evict.
            var held = new List<IndexReservation>(ReservationCount);
            var latenciesUs = new List<double>(ReservationCount);
            var evBefore = search.EvictionCounts.Evictions;
            var totalSw = Stopwatch.StartNew();
            for (var i = 0; i < ReservationCount; i++)
            {
                var t0 = Stopwatch.GetTimestamp();
                var res = await search.AdmissionQueue.ReserveAsync(ReserveBytes, keepFree: 0, IndexAdmissionPriority.Interactive, timeout: TimeSpan.FromSeconds(5));
                var elapsedUs = Stopwatch.GetElapsedTime(t0).TotalMicroseconds;
                if (res is null) throw new InvalidOperationException($"Reservation {i} timed out (Used={search.Budget.Used}, Limit={search.Budget.Limit}).");
                held.Add(res);
                latenciesUs.Add(elapsedUs);
            }
            totalSw.Stop();
            var evDuring = search.EvictionCounts.Evictions - evBefore;

            foreach (var r in held) r.Dispose();
            c1.Dispose();
            c2.Dispose();
            resDrained = VerifyDrained(search);

            latenciesUs.Sort();
            resStats = new ReservationResult(
                ReservationCount,
                ReserveBytes,
                evDuring,
                PercentileSorted(latenciesUs, 0.50),
                PercentileSorted(latenciesUs, 0.95),
                PercentileSorted(latenciesUs, 0.99),
                latenciesUs[^1],
                latenciesUs.Average(),
                totalSw.Elapsed.TotalMilliseconds);
        }

        // (iii) Names-cap enforcement time (cut Names from ~2x cap down to cap).
        NamesCapResult namesStats;
        bool namesDrained;
        {
            var limits = new ObjectIndexLimits { MemoryBytes = 2L << 30, NamesReserveBytes = 512L * MiB };
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost(), limits);
            var (c1, c2, _) = PopulateSmallDatasets(search, unitCount, buildLookups: true);
            search.EvictionEnabled = true;

            var namesBefore = search.NamesCap.NamesTotalBytes;
            // NamesCap = min(Limit / 2, 9/16 * Limit - stubs). Setting Limit = namesBefore puts the cap at ~50% of namesBefore.
            limits.MemoryBytes = namesBefore;
            limits.NamesReserveBytes = namesBefore / 4;
            var capTarget = search.NamesCap.CurrentCap;
            var overBefore = search.NamesCap.Recalculate();
            var evBefore = search.EvictionCounts.Evictions;

            var sw = Stopwatch.StartNew();
            var freed = search.EnforceNamesCap();
            sw.Stop();

            var evCount = search.EvictionCounts.Evictions - evBefore;
            var overAfter = search.NamesCap.Recalculate();
            var namesAfter = search.NamesCap.NamesTotalBytes;
            namesStats = new NamesCapResult(namesBefore, capTarget, overBefore, overAfter, namesAfter, evCount, freed, sw.Elapsed.TotalMilliseconds);

            c1.Dispose();
            c2.Dispose();
            namesDrained = VerifyDrained(search);
        }

        Console.WriteLine($"Populated {unitCount:N0} units in {fillMs:F1} ms | Used={MiBStr(fillUsed)} (Pool={MiBStr(fillTexts)}, Struct={MiBStr(fillUsed - fillTexts)}, Names={MiBStr(fillNamesTotal)})");
        Console.WriteLine();
        Console.WriteLine("| Benchmark                          | Units/Ops | Tier Evicts | Freed (MiB) | Total (ms) | Units/s   | MiB/s     | Notes                          |");
        Console.WriteLine("| ---------------------------------- | --------: | ----------: | ----------: | ---------: | --------: | --------: | ------------------------------ |");
        PrintBulkRow(bulkHalf, "Lower tiers first (LRU)");
        PrintBulkRow(bulkFull, "All tiers -> 5,000 stubs");
        Console.WriteLine(
            $"| {"EnforceNamesCap (~2x -> 1x cap)",-34} | {namesStats.EvictedUnits,9:N0} | {namesStats.EvictedUnits,11:N0} | {ToMiB(namesStats.Freed),11:F2} | {namesStats.TotalMs,10:F2} | {Rate(namesStats.EvictedUnits, namesStats.TotalMs),9:N0} | {Rate(ToMiB(namesStats.Freed), namesStats.TotalMs),9:F1} | over {ToMiB(namesStats.OverBefore):F2}->{ToMiB(namesStats.OverAfter):F2} MiB (cap {ToMiB(namesStats.CapTarget):F2}) |");
        Console.WriteLine(
            $"| {"Admission head evict (64 KiB res)",-34} | {resStats.Count,9:N0} | {resStats.Evictions,11:N0} | {ToMiB(resStats.Count * resStats.ReserveBytes),11:F2} | {resStats.TotalMs,10:F2} | {Rate(resStats.Count, resStats.TotalMs),9:N0} | {Rate(ToMiB(resStats.Count * resStats.ReserveBytes), resStats.TotalMs),9:F1} | p50={resStats.P50Us:F0}us p95={resStats.P95Us:F0}us p99={resStats.P99Us:F0}us max={resStats.MaxUs:F0}us |");
        Console.WriteLine();
        Console.WriteLine($"Admission head reservation latency ({resStats.Count} x {resStats.ReserveBytes / KiB} KiB interactive): " +
            $"mean={resStats.MeanUs:F1} us ({resStats.MeanUs / 1000.0:F3} ms), p50={resStats.P50Us:F1} us, p95={resStats.P95Us:F1} us, p99={resStats.P99Us:F1} us, max={resStats.MaxUs:F1} us");
        Console.WriteLine($"Dispose drain check: bulk={(bulkDrained ? "PASS (0 B)" : "FAIL")}, admission={(resDrained ? "PASS (0 B)" : "FAIL")}, namesCap={(namesDrained ? "PASS (0 B)" : "FAIL")}");
    }

    // ---- Bench (b): D17 structure memory of two connections to one store scope ----

    private static async Task RunD17BenchAsync(int bqUnits, int sqlUnits)
    {
        Console.WriteLine("=== (b) D17: Two Connections Holding the Same Saved Units (One Store Scope, Shared StringPool) ===");
        var root = Path.Combine(AppContext.BaseDirectory, "bench-d17-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            var bq = await MeasureD17WorkloadAsync(
                root,
                "bq",
                $"BigQuery ({bqUnits:N0} datasets x 16 objs)",
                IndexStoreScope.BigQuery("bench@example.com")!,
                (limits, pool, staging, store) => SaveBigQueryDatasetsAsync(limits, pool, staging, store, bqUnits));

            var sql = await MeasureD17WorkloadAsync(
                root,
                "sql",
                $"SQL Server ({sqlUnits:N0} dbs x 35 objs)",
                IndexStoreScope.SqlServer("BENCH-SQL\\INST1", "sid:bench")!,
                (limits, pool, staging, store) => SaveSqlDatabasesAsync(limits, pool, staging, store, sqlUnits));

            Console.WriteLine();
            Console.WriteLine("| Workload                               | Mode         | Texts/Pool (MiB) | Conn1 Struct (MiB) | Conn1 Total (MiB) | Conn2 Added (MiB) | 2-Conn Total (MiB) | Conn2 Added % Total | Struct % Conn1 |");
            Console.WriteLine("| -------------------------------------- | ------------ | ---------------: | -----------------: | ----------------: | ----------------: | -----------------: | ------------------: | -------------: |");
            PrintD17Row(bq.Label, "No lookups", bq.NoLookup);
            PrintD17Row(bq.Label, "With lookups", bq.WithLookup);
            PrintD17Row(sql.Label, "No lookups", sql.NoLookup);
            PrintD17Row(sql.Label, "With lookups", sql.WithLookup);

            Console.WriteLine();
            Console.WriteLine("Per-connection structural breakdown (one connection, MiB):");
            Console.WriteLine("| Workload                               | Mode         | Entries (MiB) | Slots (MiB) | Details (MiB) | Facts (MiB) | Lookups (MiB) | Total Struct (MiB) | Pool Texts | Pool Refs (2c) | Drain |");
            Console.WriteLine("| -------------------------------------- | ------------ | ------------: | ----------: | ------------: | ----------: | ------------: | -----------------: | ---------: | -------------: | ----- |");
            PrintBreakdownRow(bq.Label, "No lookups", bq.NoLookup, bq.Drained);
            PrintBreakdownRow(bq.Label, "With lookups", bq.WithLookup, bq.Drained);
            PrintBreakdownRow(sql.Label, "No lookups", sql.NoLookup, sql.Drained);
            PrintBreakdownRow(sql.Label, "With lookups", sql.WithLookup, sql.Drained);
        }
        finally
        {
            Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
            try { Directory.Delete(root, recursive: true); } catch (IOException) { }
        }
    }

    private static async Task<D17Pair> MeasureD17WorkloadAsync(
        string root,
        string subDir,
        string label,
        IndexStoreScope scope,
        Func<ObjectIndexLimits, StringPool, ConnectionIndex, IndexStore, Task<int>> saveUnits)
    {
        var folder = Path.Combine(root, subDir, IndexStoreLimits.FolderName);
        Directory.CreateDirectory(folder);
        var key = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));

        using var store = new IndexStore();
        store.Configure(new IndexStoreConfigureArgs("encrypted", folder, 512, key));
        await store.WaitAsync(CancellationToken.None);

        // Stage and save units to the real IndexStore, then dispose staging so nothing stays in memory.
        var stageLimits = new ObjectIndexLimits { MemoryBytes = 2L << 30, NamesReserveBytes = 256L * MiB };
        var stageBudget = new IndexBudget(stageLimits.MemoryBytes);
        var stagePool = new StringPool(stageBudget);
        var staging = new ConnectionIndex(stageBudget, pool: stagePool, connectionId: "stage") { Sink = store.Sink(scope) };
        var savedCount = await saveUnits(stageLimits, stagePool, staging, store);
        await store.Idle();
        staging.Dispose();
        if (stageBudget.Used != 0 || stagePool.Stats.Texts != 0)
            throw new InvalidOperationException($"Staging did not drain: Used={stageBudget.Used}, Texts={stagePool.Stats.Texts}");

        // Now open two connections sharing one IndexBudget and StringPool, and load the exact same saved units into each.
        var limits = new ObjectIndexLimits { MemoryBytes = 2L << 30, NamesReserveBytes = 256L * MiB };
        var budget = new IndexBudget(limits.MemoryBytes);
        var pool = new StringPool(budget);
        var c1 = new ConnectionIndex(budget, pool: pool, connectionId: "conn1");
        var c2 = new ConnectionIndex(budget, pool: pool, connectionId: "conn2");

        var list1 = store.List(scope);
        if (list1.Count != savedCount)
            throw new InvalidOperationException($"Expected {savedCount} saved units in store, found {list1.Count}.");
        foreach (var saved in list1)
        {
            var loaded = store.Load(saved, c1, limits, pool, children: true, discovered: false, token: CancellationToken.None);
            if (loaded.Value is null) throw new InvalidOperationException($"Load c1 failed: {loaded.Problem}");
            c1.Put(loaded.Value);
        }
        var c1UsedNoLookup = budget.Used;
        var c1PoolNoLookup = pool.Stats;
        var c1BreakdownNoLookup = MeasureStructures(c1);

        var list2 = store.List(scope);
        foreach (var saved in list2)
        {
            var loaded = store.Load(saved, c2, limits, pool, children: true, discovered: false, token: CancellationToken.None);
            if (loaded.Value is null) throw new InvalidOperationException($"Load c2 failed: {loaded.Problem}");
            c2.Put(loaded.Value);
        }
        var twoUsedNoLookup = budget.Used;
        var twoPoolNoLookup = pool.Stats;
        var noLookupSnap = new D17Snapshot(
            c1PoolNoLookup.Bytes,
            twoPoolNoLookup.Bytes - c1PoolNoLookup.Bytes,
            c1UsedNoLookup - c1PoolNoLookup.Bytes,
            c1UsedNoLookup,
            twoUsedNoLookup - c1UsedNoLookup,
            twoUsedNoLookup,
            twoPoolNoLookup.Texts,
            twoPoolNoLookup.References,
            c1BreakdownNoLookup);

        // Build lookup arrays on both connections (realistic post-editor-use state).
        foreach (var unit in c1.Databases) unit.Lookup(budget);
        var c1UsedWithLookup = c1UsedNoLookup + c1.Databases.Sum(u => u.LookupBytes);
        var c1BreakdownWithLookup = MeasureStructures(c1);
        foreach (var unit in c2.Databases) unit.Lookup(budget);
        var twoUsedWithLookup = budget.Used;
        var twoPoolWithLookup = pool.Stats;
        var withLookupSnap = new D17Snapshot(
            twoPoolWithLookup.Bytes,
            0,
            c1UsedWithLookup - twoPoolWithLookup.Bytes,
            c1UsedWithLookup,
            twoUsedWithLookup - c1UsedWithLookup,
            twoUsedWithLookup,
            twoPoolWithLookup.Texts,
            twoPoolWithLookup.References,
            c1BreakdownWithLookup);

        c1.Dispose();
        c2.Dispose();
        var drained = budget.Used == 0 && pool.Stats.Texts == 0 && pool.Stats.Bytes == 0;
        return new D17Pair(label, noLookupSnap, withLookupSnap, drained);
    }

    // ---- Realistic dataset & database generators ----

    private static (ConnectionIndex C1, ConnectionIndex C2, double ElapsedMs) PopulateSmallDatasets(ObjectSearchService search, int unitCount, bool buildLookups)
    {
        var c1 = search.IndexForChecks("c1");
        var c2 = search.IndexForChecks("c2");
        var sw = Stopwatch.StartNew();
        for (var i = 0; i < unitCount; i++)
        {
            var unit = BuildBigQueryDataset(search.Limits, search.Pool, i);
            unit.MarkStored(1);
            (i % 2 == 0 ? c1 : c2).Put(unit);
            if (buildLookups) unit.Lookup(search.Budget);
        }
        sw.Stop();
        return (c1, c2, sw.Elapsed.TotalMilliseconds);
    }

    private static async Task<int> SaveBigQueryDatasetsAsync(ObjectIndexLimits limits, StringPool pool, ConnectionIndex staging, IndexStore store, int count)
    {
        for (var i = 0; i < count; i++)
        {
            var unit = BuildBigQueryDataset(limits, pool, i);
            unit.Number = store.ReadNumber();
            staging.Put(unit);
            if ((i + 1) % 100 == 0) await store.Idle();
        }
        return count;
    }

    private static async Task<int> SaveSqlDatabasesAsync(ObjectIndexLimits limits, StringPool pool, ConnectionIndex staging, IndexStore store, int count)
    {
        for (var i = 0; i < count; i++)
        {
            var unit = BuildSqlDatabase(pool.Budget, pool, i);
            unit.Number = store.ReadNumber();
            staging.Put(unit);
            if ((i + 1) % 50 == 0) await store.Idle();
        }
        return count;
    }

    /// <summary>A realistic small BigQuery dataset (16 objects: 12 tables with 6 columns + descriptions + layout, 2 views with
    /// columns and SQL definitions, 2 routines with signatures and SQL definitions), read via <see cref="BigQueryReader"/>.</summary>
    private static DatabaseIndex BuildBigQueryDataset(ObjectIndexLimits limits, StringPool pool, int index)
    {
        const int Objects = 16;
        string[] partitionings = ["DAY on _PARTITIONTIME", "DAY on event_date", "MONTH on created_at", "RANGE on bucket"];
        string[] clusterings = ["customer_id", "customer_id, region", "account_id, event_name", "sku"];
        var suffix = "_" + index.ToString("D4", CultureInfo.InvariantCulture) + "_";
        var entries = new List<BigQueryEntry>(Objects);
        for (var at = 0; at < Objects; at++)
        {
            var created = 1_700_000_000_000L + index * 100L + at;
            IReadOnlyList<BigQueryColumn> cols =
            [
                new("id", false, "INT64", false, null),
                new("customer_id", false, "STRING", true, null),
                new("tenant_key", false, "STRING", false, null),
                new("amount_usd", false, "NUMERIC", true, "Gross order amount in USD."),
                new("created_at", false, "TIMESTAMP", false, null),
                new("region_code", false, "STRING", true, null)
            ];
            if (at < 2)
            {
                var name = "fn_normalize" + suffix + at.ToString("D2", CultureInfo.InvariantCulture);
                var def = $"CREATE OR REPLACE FUNCTION bench_project.dataset_{index:D4}.{name}(value STRING, scale INT64) RETURNS NUMERIC AS (ROUND(SAFE_CAST(TRIM(value) AS NUMERIC), COALESCE(scale, 2))); -- routine {index}:{at}";
                entries.Add(new BigQueryEntry("bqRoutine", "bqRoutines", "scalar", name, created, created,
                    Detail: new BigQueryDetail(null, created, def, [], Signature: "(value STRING, scale INT64) -> NUMERIC")));
            }
            else if (at < 4)
            {
                var name = "v_orders_summary" + suffix + at.ToString("D2", CultureInfo.InvariantCulture);
                var def = $"SELECT customer_id, region_code, DATE_TRUNC(created_at, DAY) AS order_day, COUNT(*) AS order_count, SUM(amount_usd) AS gross_usd FROM `bench-project.dataset_{index:D4}.fct_orders{suffix}04` WHERE amount_usd > 0 GROUP BY 1, 2, 3 -- view {index}:{at}";
                entries.Add(new BigQueryEntry("bqView", "bqViews", null, name, created, created,
                    Detail: new BigQueryDetail(null, created, def, cols, Description: "Daily order summary view grouped by customer and region.")));
            }
            else
            {
                var name = "fct_orders" + suffix + at.ToString("D2", CultureInfo.InvariantCulture);
                entries.Add(new BigQueryEntry("bqTable", "bqTables", null, name, created, null,
                    Detail: new BigQueryDetail(null, created, null, cols, Rows: 250_000 + at, Bytes: 32_000_000 + at,
                        Partitioning: partitionings[at % partitionings.Length],
                        Clustering: clusterings[at % clusterings.Length],
                        Description: "Orders placed through the storefront, one row per order.")));
            }
        }
        return new BigQueryReader(limits, pool, null).Read("bench-project", "dataset_" + index.ToString("D4", CultureInfo.InvariantCulture), entries, children: true, definitions: true)
            ?? throw new InvalidOperationException($"BigQuery dataset {index} did not fit.");
    }

    /// <summary>A realistic small SQL Server database (25 tables with 8 typed columns + PK + FK, 5 views with definitions, 5 stored
    /// procedures with definitions), pooled and charged identically to a live read.</summary>
    private static DatabaseIndex BuildSqlDatabase(IndexBudget budget, StringPool pool, int index)
    {
        var b = new ObjectTable.Builder();
        var dbo = "dbo";
        var app = "app";
        b.Text(dbo);
        b.Text(app);

        var tableIds = new int[25];
        var tableNames = new string[25];
        for (var t = 0; t < tableIds.Length; t++)
        {
            var schema = t % 3 == 0 ? app : dbo;
            var name = $"Orders_{index:D4}_{t:D2}";
            tableNames[t] = name;
            b.Text(name);
            tableIds[t] = b.Add("table", "Tables", null, schema, name, null, false);
        }

        for (var v = 0; v < 5; v++)
        {
            var name = $"v_OrderMetrics_{index:D4}_{v:D2}";
            b.Text(name);
            var at = b.Add("view", "Views", null, dbo, name, null, false);
            var def = DefinitionText.Hold(
                $"CREATE VIEW dbo.{name} AS SELECT o.Id, o.CustomerId, o.StatusCode, o.TotalAmount, o.CreatedUtc FROM dbo.{tableNames[v]} o WHERE o.IsDeleted = 0; -- db={index} v={v} " +
                new string(' ', 40) + $"/* reporting projection {index:D4}-{v:D2} */");
            b.Text(def);
            b.SetDefinition(at, def, cut: false);
        }

        for (var p = 0; p < 5; p++)
        {
            var name = $"usp_RefreshOrder_{index:D4}_{p:D2}";
            b.Text(name);
            var at = b.Add("procedure", "Stored Procedures", null, app, name, null, false);
            var def = DefinitionText.Hold(
                $"CREATE PROCEDURE app.{name} @CustomerId int, @Since datetime2 AS BEGIN SET NOCOUNT ON; SELECT o.Id, o.OrderNumber, o.TotalAmount, o.CurrencyCode, o.CreatedUtc FROM dbo.{tableNames[p]} o WHERE o.CustomerId = @CustomerId AND o.CreatedUtc >= @Since ORDER BY o.CreatedUtc DESC; END; -- db={index} p={p}");
            b.Text(def);
            b.SetDefinition(at, def, cut: false);
        }

        var details = b.Details;
        var intType = details.AddType(b.Text("int"), -1, 56, 56, false, false);
        var nvarcharType = details.AddType(b.Text("nvarchar"), -1, 231, 231, false, false);
        var decimalType = details.AddType(b.Text("decimal"), -1, 106, 106, false, false);
        var dtType = details.AddType(b.Text("datetime2"), -1, 42, 42, false, false);
        var bitType = details.AddType(b.Text("bit"), -1, 104, 104, false, false);

        (string Name, ushort Type, short MaxLen, byte Prec, byte Scale, TypedFlags Flags)[] colSpecs =
        [
            ("Id", intType, 4, 10, 0, TypedFlags.Identity),
            ("CustomerId", intType, 4, 10, 0, TypedFlags.None),
            ("OrderNumber", nvarcharType, 64, 0, 0, TypedFlags.None),
            ("StatusCode", nvarcharType, 32, 0, 0, TypedFlags.None),
            ("TotalAmount", decimalType, 9, 18, 2, TypedFlags.None),
            ("CurrencyCode", nvarcharType, 6, 0, 0, TypedFlags.None),
            ("CreatedUtc", dtType, 8, 27, 7, TypedFlags.None),
            ("IsDeleted", bitType, 1, 1, 0, TypedFlags.None)
        ];
        foreach (var col in colSpecs) b.Text(col.Name);

        for (var t = 0; t < tableIds.Length; t++)
        {
            for (var c = 0; c < colSpecs.Length; c++)
            {
                var spec = colSpecs[c];
                var colAt = b.Add("column", "Columns", null, null, spec.Name, null, false);
                b.Attach(colAt, tableIds[t], false);
                details.SetTyped(colAt, spec.Type, spec.MaxLen, spec.Prec, spec.Scale, (short)(c + 1), spec.Flags);
            }
            var pkName = $"PK_{tableNames[t]}";
            b.Text(pkName);
            var pkAt = b.Add("key", "Keys", "primaryKey", null, pkName, null, false);
            b.Attach(pkAt, tableIds[t], false);
            details.StartKey(pkAt, -1);
            details.AddKeyColumn(1, 0, KeyColumnFlags.None);

            if (t > 0)
            {
                var fkName = $"FK_{tableNames[t]}_Parent";
                b.Text(fkName);
                var fkAt = b.Add("key", "Keys", "foreignKey", null, fkName, null, false);
                b.Attach(fkAt, tableIds[t], false);
                details.StartKey(fkAt, tableIds[0]);
                details.AddKeyColumn(2, 1, KeyColumnFlags.None);
            }
        }

        var table = b.Build();
        var copies = new object?[table.Texts.Count];
        for (var i = 0; i < copies.Length; i++)
            if (table.Texts[i] is { } text)
                copies[i] = pool.TryAcquire(text, 0, out _, force: true, namesTier: i < table.NameTextCount);
        var pooled = table.WithTexts(copies);
        var (names, children, definitions) = pooled.ComputeTierStructuralBytes(null, true);
        var charge = names + children + definitions;
        budget.Force(charge);
        return new DatabaseIndex($"AppDb_{index:D4}", pooled, charge, modules: 10, cut: 0, pooled: true);
    }

    // ---- Measurement & formatting helpers ----

    private static StructBreakdown MeasureStructures(ConnectionIndex conn)
    {
        long entries = 0, slots = 0, details = 0, facts = 0, lookups = 0, total = 0;
        foreach (var unit in conn.Databases)
        {
            var table = unit.Table;
            entries += table.Count * IndexMemory.RecordBytes;
            slots += unit.PooledCount * IndexMemory.SlotBytes;
            details += table.Details?.Bytes ?? 0;
            if (unit.Facts is { } f)
            {
                facts += f.SlotsBytes;
                foreach (var g in f.ShardGroups.Values) facts += IndexFileUnit.ShardBytesOf(g);
                foreach (var d in f.Descriptions.Values) facts += IndexFileUnit.DescriptionBytesOf(d);
            }
            lookups += unit.LookupBytes;
            total += unit.Bytes + unit.LookupBytes;
        }
        return new StructBreakdown(entries, slots, details, facts, lookups, total);
    }

    private static int CountTouchedUnits(ConnectionIndex c1, ConnectionIndex c2, bool fullyHot) =>
        c1.Databases.Count(u => u.FullyHot == fullyHot) + c2.Databases.Count(u => u.FullyHot == fullyHot);

    private static bool VerifyDrained(ObjectSearchService search) =>
        search.Budget.Used == 0
        && search.Pool.Stats.Texts == 0
        && search.Pool.Stats.Bytes == 0
        && search.Pool.NamesTextBytes == 0
        && search.NamesCap.NamesStructuralBytes == 0;

    private static void PrintBulkRow(BulkResult r, string notes) =>
        Console.WriteLine(
            $"| {r.Name,-34} | {r.UnitsAffected,9:N0} | {r.TierEvictions,11:N0} | {ToMiB(r.FreedBytes),11:F2} | {r.TotalMs,10:F2} | {Rate(r.UnitsAffected, r.TotalMs),9:N0} | {Rate(ToMiB(r.FreedBytes), r.TotalMs),9:F1} | {notes,-30} |");

    private static void PrintD17Row(string label, string mode, D17Snapshot s)
    {
        var addedPctTotal = s.TwoConnTotal > 0 ? 100.0 * s.Conn2Added / s.TwoConnTotal : 0;
        var structPctConn1 = s.Conn1Total > 0 ? 100.0 * s.Conn1Struct / s.Conn1Total : 0;
        Console.WriteLine(
            $"| {label,-38} | {mode,-12} | {ToMiB(s.PoolBytes),16:F2} | {ToMiB(s.Conn1Struct),18:F2} | {ToMiB(s.Conn1Total),17:F2} | {ToMiB(s.Conn2Added),17:F2} | {ToMiB(s.TwoConnTotal),18:F2} | {addedPctTotal,18:F1}% | {structPctConn1,13:F1}% |");
    }

    private static void PrintBreakdownRow(string label, string mode, D17Snapshot s, bool drained)
    {
        var b = s.Breakdown;
        Console.WriteLine(
            $"| {label,-38} | {mode,-12} | {ToMiB(b.Entries),13:F2} | {ToMiB(b.Slots),11:F2} | {ToMiB(b.Details),13:F2} | {ToMiB(b.Facts),11:F2} | {ToMiB(b.Lookups),13:F2} | {ToMiB(b.Total),18:F2} | {s.PoolTexts,10:N0} | {s.PoolRefs,14:N0} | {(drained ? "PASS" : "FAIL"),-5} |");
    }

    private static double ToMiB(long bytes) => bytes / (double)MiB;
    private static string MiBStr(long bytes) => $"{ToMiB(bytes):F2} MiB";
    private static double Rate(double amount, double ms) => ms > 0 ? amount / (ms / 1000.0) : 0;

    private static double PercentileSorted(List<double> sorted, double p)
    {
        if (sorted.Count == 0) return 0;
        var at = Math.Clamp((int)Math.Ceiling(p * sorted.Count) - 1, 0, sorted.Count - 1);
        return sorted[at];
    }

    private readonly record struct BulkResult(string Name, long TierEvictions, int UnitsAffected, long FreedBytes, double TotalMs);
    private readonly record struct ReservationResult(int Count, long ReserveBytes, long Evictions, double P50Us, double P95Us, double P99Us, double MaxUs, double MeanUs, double TotalMs);
    private readonly record struct NamesCapResult(long NamesBefore, long CapTarget, long OverBefore, long OverAfter, long NamesAfter, long EvictedUnits, long Freed, double TotalMs);
    private readonly record struct StructBreakdown(long Entries, long Slots, long Details, long Facts, long Lookups, long Total);
    private readonly record struct D17Snapshot(long PoolBytes, long PoolDeltaConn2, long Conn1Struct, long Conn1Total, long Conn2Added, long TwoConnTotal, int PoolTexts, long PoolRefs, StructBreakdown Breakdown);
    private readonly record struct D17Pair(string Label, D17Snapshot NoLookup, D17Snapshot WithLookup, bool Drained);
}
