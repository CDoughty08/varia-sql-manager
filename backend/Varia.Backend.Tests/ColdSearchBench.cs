using System.Diagnostics;
using System.Text;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// Cold search benchmarks (docs/search-index.md, Searching cold parts):
/// 1. 2 GiB encrypted SQLite cold definitions scan (with UTF-8 byte pre-filter vs full UTF-16 decode).
/// 2. 5,000-unit BigQuery child-name cold scan over <c>unit_child_names</c> (sequential scope scan with UTF-8 pre-filter vs full decode).
/// Run by hand in Release: <c>dotnet run --project backend/Varia.Backend.Tests --configuration Release -- --cold-search-bench</c>.
/// </summary>
internal static class ColdSearchBench
{
    public const string Argument = "--cold-search-bench";
    private const long MiB = 1024L * 1024;
    private static readonly string KeyBase64 = Convert.ToBase64String([.. Enumerable.Range(0, 32).Select(i => (byte)(i * 23 + 7))]);

    public static async Task RunAsync(string[] args)
    {
        var targetDiskMiB = args.Length > 1 && int.TryParse(args[1], out var mib) && mib > 0 ? mib : 2048;
        var unitCount = args.Length > 2 && int.TryParse(args[2], out var units) && units > 0 ? units : 5_000;

        Console.WriteLine($"=== Lane T-5 Cold Search Benchmarks ({Environment.ProcessorCount}-core {Environment.OSVersion}, Release) ===");
        await RunTwoGibDefinitionsBenchAsync(targetDiskMiB);
        Console.WriteLine();
        await RunFiveThousandUnitsChildNamesBenchAsync(unitCount);
    }

    private static async Task RunTwoGibDefinitionsBenchAsync(int targetDiskMiB)
    {
        var targetBytes = (long)targetDiskMiB * MiB;
        Console.WriteLine($"--- 1. {targetDiskMiB} MiB Cold Definitions Scan (encrypted SQLite WAL, 16 KiB pages, AES-256-GCM + zstd PackedText) ---");
        var root = Directory.CreateTempSubdirectory("varia-t5-bench-2gib-").FullName;
        var storePath = Path.Combine(root, IndexStoreLimits.FolderName);
        Directory.CreateDirectory(storePath);
        try
        {
            // Generous 120 s scan deadline in bench so even the un-filtered baseline completes for comparison.
            var limits = new ObjectIndexLimits
            {
                MemoryBytes = 2048L * MiB,
                ColdScanBudget = TimeSpan.FromSeconds(120),
                ColdMoreBudget = TimeSpan.FromSeconds(60)
            };
            using var service = new ObjectSearchService(new FreshnessChecks.ProfileHost(), limits);
            service.EvictionEnabled = true;
            // Allow > 2 GiB store limit so all 2 GiB of encrypted blocks fit comfortably without sweep eviction.
            service.Store.Configure(new IndexStoreConfigureArgs("encrypted", storePath, Math.Max(4096, targetDiskMiB + 1024), KeyBase64));
            await service.Store.WaitAsync(CancellationToken.None);

            var connId = Guid.NewGuid().ToString();
            var scope = IndexStoreScope.SqlServer("bench-sql-2gib", "sa", ownDatabase: false)!;
            var conn = service.IndexForChecks(connId, scope);

            var buildWatch = Stopwatch.StartNew();
            long totalRawUtf8Bytes = 0;
            var totalProcs = 0;
            var dbNum = 0;
            var rng = new Random(1337);
            const int procsPerDb = 400;

            // Build databases with semi-compressible realistic SQL module bodies (~16 KiB each, unique column/table identifiers so zstd achieves realistic ~2.5-3x compression)
            // until the encrypted SQLite store reaches targetBytes on disk.
            long diskBytes = 0;
            while (diskBytes < targetBytes)
            {
                dbNum++;
                var dbName = $"BenchDb_{dbNum:D3}";
                var b = new ObjectTable.Builder();
                b.Text("dbo");
                for (var p = 0; p < procsPerDb; p++)
                {
                    var procName = $"sp_ProcessOrder_{dbNum:D3}_{p:D4}";
                    b.Text(procName);
                    var at = b.Add("procedure", "storedProcedures", null, "dbo", procName, DateTime.UtcNow, false);
                    var body = BuildRealisticSqlProc(dbNum, p, rng, injectRareNeedle: p == 17 && (dbNum % 4 == 0));
                    totalRawUtf8Bytes += Encoding.UTF8.GetByteCount(body);
                    var held = DefinitionText.Hold(body);
                    b.Text(held);
                    b.SetDefinition(at, held, cut: false);
                    totalProcs++;
                }
                var table = b.Build();
                var copies = new object?[table.Texts.Count];
                for (var i = 0; i < copies.Length; i++)
                    if (table.Texts[i] is { } text) copies[i] = service.Pool.TryAcquire(text, 0, out _, force: true, namesTier: i < table.NameTextCount);
                var pooled = table.WithTexts(copies);
                var (names, children, definitions) = pooled.ComputeTierStructuralBytes(null, true);
                service.Budget.Force(names + children + definitions);
                var unit = new DatabaseIndex(dbName, pooled, names + children + definitions, modules: procsPerDb, cut: 0, pooled: true)
                {
                    Number = service.Store.ReadNumber()
                };
                conn.Put(unit);
                await service.Store.Idle();
                // Evict Definitions immediately so RAM stays tiny while building 2 GiB on disk!
                conn.Evict(unit, IndexLedgerTier.Definitions);
                diskBytes = Directory.GetFiles(storePath).Sum(f => new FileInfo(f).Length);
            }
            buildWatch.Stop();
            var dbFileBytes = Directory.GetFiles(storePath, "*.db").Sum(f => new FileInfo(f).Length);
            Console.WriteLine($"Populated {dbNum} databases, {totalProcs:N0} cold definitions: raw UTF-8 = {totalRawUtf8Bytes / (double)MiB:F1} MiB ({totalRawUtf8Bytes / (1024.0 * 1024 * 1024):F2} GiB), on-disk store = {diskBytes / (double)MiB:F1} MiB (db={dbFileBytes / (double)MiB:F1} MiB) in {buildWatch.Elapsed.TotalSeconds:F1}s");

            // Warm OS page cache once before apples-to-apples comparisons:
            await MeasureColdScanAsync("Warmup (cold OS cache, UTF-8 pre-filter ON)", service, connId, new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "WarmupTokenZZZ88", In: "definitions", Surface: "tab:b0"), bypassPreFilter: false, diskBytes, totalRawUtf8Bytes);
            await MeasureColdScanAsync("Plain miss (UTF-8 pre-filter ON)", service, connId, new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "NoSuchRareTokenXYZ99", In: "definitions", Surface: "tab:b1"), bypassPreFilter: false, diskBytes, totalRawUtf8Bytes);
            await MeasureColdScanAsync("Plain rare hit (UTF-8 pre-filter ON)", service, connId, new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "RareAuditNeedleToken", In: "definitions", Surface: "tab:b2"), bypassPreFilter: false, diskBytes, totalRawUtf8Bytes);
            await MeasureColdScanAsync("Regex w/ required literal (UTF-8 pre-filter ON)", service, connId, new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), @"RareAuditNeedleToken\s*\(\d+\)", Regex: true, In: "definitions", Surface: "tab:b3"), bypassPreFilter: false, diskBytes, totalRawUtf8Bytes);
            await MeasureColdScanAsync("Plain miss (pre-filter BYPASSED / full UTF-16)", service, connId, new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "NoSuchRareTokenXYZ99", In: "definitions", Surface: "tab:b4"), bypassPreFilter: true, diskBytes, totalRawUtf8Bytes);
        }
        finally
        {
            Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
            try { Directory.Delete(root, recursive: true); } catch { }
        }
    }

    private static async Task RunFiveThousandUnitsChildNamesBenchAsync(int unitCount)
    {
        Console.WriteLine($"--- 2. {unitCount:N0}-Unit BigQuery Child-Name Cold Scan (encrypted unit_child_names sequential scope scan) ---");
        var root = Directory.CreateTempSubdirectory("varia-t5-bench-5000-").FullName;
        var storePath = Path.Combine(root, IndexStoreLimits.FolderName);
        Directory.CreateDirectory(storePath);
        try
        {
            var limits = new ObjectIndexLimits
            {
                MemoryBytes = 2048L * MiB,
                ColdScanBudget = TimeSpan.FromSeconds(120),
                ColdMoreBudget = TimeSpan.FromSeconds(60)
            };
            using var service = new ObjectSearchService(new FreshnessChecks.ProfileHost(), limits);
            service.EvictionEnabled = true;
            service.Store.Configure(new IndexStoreConfigureArgs("encrypted", storePath, 2048, KeyBase64));
            await service.Store.WaitAsync(CancellationToken.None);

            var connId = Guid.NewGuid().ToString();
            var scope = IndexStoreScope.BigQuery("bench-bq-5000@example.com")!;
            var conn = service.IndexForChecks(connId, scope);

            var buildWatch = Stopwatch.StartNew();
            const int tablesPerDataset = 4;
            const int colsPerTable = 12;
            var totalCols = 0;

            // Populate in batches of 100 datasets and evict Children after each batch to keep RAM low.
            for (var start = 0; start < unitCount; start += 100)
            {
                var end = Math.Min(unitCount, start + 100);
                var batch = new List<DatabaseIndex>(end - start);
                for (var u = start; u < end; u++)
                {
                    var dsName = $"ds_{u:D5}";
                    var entries = new List<BigQueryEntry>(tablesPerDataset);
                    for (var t = 0; t < tablesPerDataset; t++)
                    {
                        var cols = new List<BigQueryColumn>(colsPerTable);
                        for (var c = 0; c < colsPerTable; c++)
                        {
                            var colName = (u == unitCount - 1 && t == 0 && c == 0)
                                ? "RareAuditTimestamp"
                                : (u % 500 == 0 && t == 0 && c == 1)
                                    ? "RareAuditTimestamp"
                                    : $"col_{t}_{c}_{((u * 31 + c) % 97):D2}";
                            cols.Add(new BigQueryColumn(colName, false, c % 2 == 0 ? "STRING" : "INT64", true, null));
                            totalCols++;
                        }
                        entries.Add(new BigQueryEntry("bqTable", "bqTables", null, $"Orders_{u:D4}_{t}", 1_700_000_000_000L, null,
                            Detail: new BigQueryDetail(null, 1_700_000_000_000L, null, cols)));
                    }
                    var unit = new BigQueryReader(service.Limits, service.Pool, null).Read("proj_analytics", dsName, entries, children: true, definitions: true)!;
                    unit.Number = service.Store.ReadNumber();
                    conn.Put(unit);
                    batch.Add(unit);
                }
                await service.Store.Idle();
                foreach (var unit in batch) conn.Evict(unit, IndexLedgerTier.Children);
            }
            buildWatch.Stop();
            var diskBytes = Directory.GetFiles(storePath).Sum(f => new FileInfo(f).Length);
            Console.WriteLine($"Populated {unitCount:N0} BigQuery datasets ({totalCols:N0} cold columns), on-disk store = {diskBytes / (double)MiB:F1} MiB in {buildWatch.Elapsed.TotalSeconds:F1}s");

            // Measure with all Names hot & Children cold:
            await MeasureChildScanAsync("Plain column hit (Names hot, UTF-8 pre-filter ON)", service, connId, new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "RareAuditTimestamp", In: "names", Kinds: ["bqColumn"], Surface: "tab:c1"), bypassPreFilter: false, unitCount, diskBytes);
            await MeasureChildScanAsync("Plain column miss (Names hot, UTF-8 pre-filter ON)", service, connId, new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "NoSuchColumnXYZ99", In: "names", Kinds: ["bqColumn"], Surface: "tab:c2"), bypassPreFilter: false, unitCount, diskBytes);
            await MeasureChildScanAsync("Dotted Table.Column hit (Names hot, UTF-8 pre-filter ON)", service, connId, new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), $"Orders_{unitCount - 1:D4}_0.RareAuditTimestamp", In: "names", Kinds: ["bqColumn"], Surface: "tab:c3"), bypassPreFilter: false, unitCount, diskBytes);
            await MeasureChildScanAsync("Plain column miss (Names hot, pre-filter BYPASSED)", service, connId, new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "NoSuchColumnXYZ99", In: "names", Kinds: ["bqColumn"], Surface: "tab:c4"), bypassPreFilter: true, unitCount, diskBytes);
        }
        finally
        {
            Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
            try { Directory.Delete(root, recursive: true); } catch { }
        }
    }

    private static async Task MeasureColdScanAsync(string label, ObjectSearchService service, string connId, ObjectSearchArgs args, bool bypassPreFilter, long diskBytes, long rawBytes)
    {
        service.BypassColdPreFilterForTests = bypassPreFilter;
        GC.Collect(2, GCCollectionMode.Forced, blocking: true, compacting: true);
        var allocBefore = GC.GetTotalAllocatedBytes(precise: true);
        var gen2Before = GC.CollectionCount(2);
        var watch = Stopwatch.StartNew();
        var hot = service.Search(args, CancellationToken.None);
        var hits = 0;
        var batches = 0;
        var partial = false;
        if (hot.Cold is { } cold)
        {
            while (true)
            {
                var batch = await service.SearchMoreAsync(new ObjectSearchMoreArgs(connId, cold.SearchId), CancellationToken.None);
                batches++;
                hits += batch.TotalAdded;
                partial |= batch.Partial;
                if (batch.Done) break;
            }
        }
        watch.Stop();
        var allocMiB = (GC.GetTotalAllocatedBytes(precise: true) - allocBefore) / (double)MiB;
        var gen2 = GC.CollectionCount(2) - gen2Before;
        service.BypassColdPreFilterForTests = false;
        var sec = Math.Max(0.001, watch.Elapsed.TotalSeconds);
        Console.WriteLine($"  {label}: {watch.ElapsedMilliseconds,6:N0} ms | hits={hits,3} | batches={batches,3} | partial={partial} | disk={(diskBytes / (double)MiB) / sec,6:F1} MiB/s | rawUTF8={(rawBytes / (double)MiB) / sec,7:F1} MiB/s | alloc={allocMiB,6:F1} MiB | gen2={gen2}");
    }

    private static async Task MeasureChildScanAsync(string label, ObjectSearchService service, string connId, ObjectSearchArgs args, bool bypassPreFilter, int units, long diskBytes)
    {
        service.BypassColdPreFilterForTests = bypassPreFilter;
        GC.Collect(2, GCCollectionMode.Forced, blocking: true, compacting: true);
        var allocBefore = GC.GetTotalAllocatedBytes(precise: true);
        var gen2Before = GC.CollectionCount(2);
        var watch = Stopwatch.StartNew();
        var hot = service.Search(args, CancellationToken.None);
        var hits = 0;
        var batches = 0;
        var partial = false;
        if (hot.Cold is { } cold)
        {
            while (true)
            {
                var batch = await service.SearchMoreAsync(new ObjectSearchMoreArgs(connId, cold.SearchId), CancellationToken.None);
                batches++;
                hits += batch.TotalAdded;
                partial |= batch.Partial;
                if (batch.Done) break;
            }
        }
        watch.Stop();
        var allocMiB = (GC.GetTotalAllocatedBytes(precise: true) - allocBefore) / (double)MiB;
        var gen2 = GC.CollectionCount(2) - gen2Before;
        service.BypassColdPreFilterForTests = false;
        var sec = Math.Max(0.001, watch.Elapsed.TotalSeconds);
        Console.WriteLine($"  {label}: {watch.ElapsedMilliseconds,6:N0} ms | hits={hits,3} | batches={batches,3} | partial={partial} | {units / sec,7:N0} units/s | disk={(diskBytes / (double)MiB) / sec,6:F1} MiB/s | alloc={allocMiB,6:F1} MiB | gen2={gen2}");
    }

    private static string BuildRealisticSqlProc(int dbNum, int procNum, Random rng, bool injectRareNeedle)
    {
        // Build ~14 KiB of realistic semi-compressible SQL with varied identifiers, CASE branches, JOINs, and hex literals
        // so zstd produces realistic ~2.5-3.2x compression (~4-5 KiB compressed per proc -> ~1.8-2.0 MiB compressed per 400-proc DB).
        var sb = new StringBuilder(16 * 1024);
        sb.Append("CREATE OR ALTER PROCEDURE dbo.sp_ProcessOrder_").Append(dbNum).Append('_').Append(procNum).AppendLine(" @TenantId INT, @CutoffDate DATETIME2 AS");
        sb.AppendLine("BEGIN SET NOCOUNT ON;");
        for (var block = 0; block < 45; block++)
        {
            var tag = rng.Next(100_000, 999_999);
            var salt = rng.NextInt64(1_000_000_000L, 9_999_999_999L);
            sb.Append("  -- Step ").Append(block).Append(" audit ").Append(tag).Append(':').Append(salt).Append(" ref ").Append(Guid.NewGuid().ToString("N")).AppendLine();
            sb.Append("  SELECT o.OrderId_").Append(tag).Append(", c.AccountCode_").Append(salt).Append(", SUM(l.ExtendedAmount) AS NetTotal_").Append(block).AppendLine();
            sb.Append("  FROM dbo.OrderLedger_").Append(dbNum).Append(" AS o INNER JOIN dbo.CustomerProfile_").Append(tag % 500).Append(" AS c ON c.CustomerId = o.CustomerId").AppendLine();
            sb.Append("  LEFT JOIN dbo.LineAdjustments_").Append(salt % 300).Append(" AS l ON l.OrderId = o.OrderId WHERE o.TenantId = @TenantId AND o.ModifiedAt >= @CutoffDate;").AppendLine();
        }
        if (injectRareNeedle)
            sb.AppendLine("  EXEC dbo.RareAuditNeedleToken(42);");
        sb.AppendLine("END;");
        return sb.ToString();
    }
}
