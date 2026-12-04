using System.Diagnostics;
using Google.Apis.Bigquery.v2.Data;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// Hand-run measurement for rebuilds with cold parts (docs/search-index.md, Work that needs a cold part):
/// measures rebuilds that fall back to a whole read for room at 512 MiB:
/// (1) 1-view selective re-read on a 300,000-object SQL Server database shape with cold parts, and
/// (2) off-request-path <c>Apply</c> on a large fake BigQuery dataset (20,000 tables, 220,000 entries) with cold parts.
/// </summary>
internal static class IndexRebuildBench
{
    public const string Argument = "--index-rebuild-bench";
    private const long Limit512 = 512L << 20;
    private static readonly string Key = Convert.ToBase64String(Enumerable.Range(41, 32).Select(i => (byte)i).ToArray());

    public static async Task RunAsync(string[] args)
    {
        Console.WriteLine("=== IndexRebuildBench (512 MiB limit) ===");
        await MeasureSql300kAsync();
        await MeasureBigQueryApplyAsync();
    }

    private static async Task MeasureSql300kAsync()
    {
        var root = Path.Combine(Path.GetTempPath(), "varia-t3b-sql-bench-" + Guid.NewGuid().ToString("N"));
        var folder = Path.Combine(root, IndexStoreLimits.FolderName);
        Directory.CreateDirectory(folder);
        try
        {
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost(),
                new ObjectIndexLimits { MemoryBytes = Limit512, NamesReserveBytes = Limit512 / 4 });
            search.EvictionEnabled = true;
            search.Store.Configure(new IndexStoreConfigureArgs("encrypted", folder, 1024, Key));
            await search.Store.WaitAsync(CancellationToken.None);

            var scope = IndexStoreScope.SqlServer("bench-srv", "sa", ownDatabase: false)!;
            var id = Guid.NewGuid().ToString();
            var conn = search.IndexForChecks(id, scope);

            // Synthesize a 300,000-entry SQL Server database (5,000 tables + 25,000 views + 270,000 columns).
            var swBuild = Stopwatch.StartNew();
            var pool = search.Pool;
            var b = new ObjectTable.Builder();
            const int Tables = 5_000;
            const int Views = 25_000;
            const int ColsPerObj = 9; // (5,000 + 25,000) * (1 + 9) = 300,000 entries
            b.Text("dbo");
            var tableIds = new int[Tables];
            var viewIds = new int[Views];
            for (var i = 0; i < Tables; i++)
            {
                var name = $"tbl_{i:D5}";
                b.Text(name);
                tableIds[i] = b.Add("table", "Tables", null, "dbo", name, null, false);
            }
            for (var i = 0; i < Views; i++)
            {
                var name = $"vw_{i:D5}";
                b.Text(name);
                viewIds[i] = b.Add("view", "Views", null, "dbo", name, null, false);
                var def = DefinitionText.Hold($"CREATE VIEW dbo.vw_{i:D5} AS SELECT col_0, col_1 FROM dbo.tbl_{i % Tables:D5};");
                b.Text(def);
                b.SetDefinition(viewIds[i], def, cut: false);
            }
            for (var c = 0; c < ColsPerObj; c++) { b.Text($"col_{c}"); b.Text($"vcol_{c}"); }
            for (var i = 0; i < Tables; i++)
                for (var c = 0; c < ColsPerObj; c++)
                    b.Attach(b.Add("column", "Columns", null, null, $"col_{c}", null, false), tableIds[i], false);
            for (var i = 0; i < Views; i++)
                for (var c = 0; c < ColsPerObj; c++)
                    b.Attach(b.Add("column", "Columns", null, null, $"vcol_{c}", null, false), viewIds[i], false);
            var rawTable = b.Build();
            var copies = new object?[rawTable.Texts.Count];
            for (var i = 0; i < copies.Length; i++)
                if (rawTable.Texts[i] is { } text)
                    copies[i] = pool.TryAcquire(text, 0, out _, force: true, namesTier: i < rawTable.NameTextCount);
            var table = rawTable.WithTexts(copies);
            var (nBytes, cBytes, dBytes) = table.ComputeTierStructuralBytes(null, true);
            var charge = nBytes + cBytes + dBytes;
            search.Budget.Force(charge);
            var db = new DatabaseIndex("Sales300k", table, charge, Views, 0, pooled: true) { Number = search.Store.ReadNumber() };
            conn.Put(db);
            await search.Store.Idle();
            swBuild.Stop();

            var fullBytes = db.Bytes;
            var fullMiB = fullBytes / (1024.0 * 1024.0);
            var buildAllowanceMiB = search.Limits.Shares.NetBuildAllowance / (1024.0 * 1024.0);

            // Evict Definitions + Children + Names to stub-only, then measure cold-part load for 1-view rebuild.
            conn.Evict(db, IndexLedgerTier.Definitions);
            conn.Evict(db, IndexLedgerTier.Children);
            conn.Evict(db, IndexLedgerTier.Names);

            var swLoad = Stopwatch.StartNew();
            var outcome = await search.LoadPartAsync(id, db.Key,
                IndexLedgerTier.Names | IndexLedgerTier.Children | IndexLedgerTier.Definitions,
                IndexDbPool.Background, IndexAdmissionPriority.Background, allowDeletedReload: false);
            // Measure a 1-view merged copy beside the loaded cold parts (same shape as SQL Server selective re-read: 5k tables + 25k views).
            var reloaded = conn.Get(db.Key)!;
            var mergeFit = false;
            if (reloaded.FullyHot)
            {
                var copySeed = new ObjectTable.Builder();
                copySeed.Text("dbo");
                var copyTableIds = new int[Tables];
                var copyViewIds = new int[Views];
                for (var t = 0; t < Tables; t++)
                {
                    var tn = $"tbl_{t:D5}";
                    copySeed.Text(tn);
                    copyTableIds[t] = copySeed.Add("table", "Tables", null, "dbo", tn, null, false);
                }
                for (var v = 0; v < Views; v++)
                {
                    var vn = $"vw_{v:D5}";
                    copySeed.Text(vn);
                    copyViewIds[v] = copySeed.Add("view", "Views", null, "dbo", vn, null, false);
                    var def = DefinitionText.Hold(v == 0
                        ? $"CREATE VIEW dbo.vw_{v:D5} AS SELECT col_0, col_1, col_2 FROM dbo.tbl_00000;"
                        : $"CREATE VIEW dbo.vw_{v:D5} AS SELECT col_0, col_1 FROM dbo.tbl_{v % Tables:D5};");
                    copySeed.Text(def);
                    copySeed.SetDefinition(copyViewIds[v], def, cut: false);
                }
                for (var c = 0; c < ColsPerObj; c++) { copySeed.Text($"col_{c}"); copySeed.Text($"vcol_{c}"); }
                for (var t = 0; t < Tables; t++)
                    for (var c = 0; c < ColsPerObj; c++)
                        copySeed.Attach(copySeed.Add("column", "Columns", null, null, $"col_{c}", null, false), copyTableIds[t], false);
                for (var v = 0; v < Views; v++)
                    for (var c = 0; c < ColsPerObj; c++)
                        copySeed.Attach(copySeed.Add("column", "Columns", null, null, $"vcol_{c}", null, false), copyViewIds[v], false);
                var builtCopy = copySeed.Build();
                var copyTexts = new object?[builtCopy.Texts.Count];
                var textsOk = true;
                for (var i = 0; i < copyTexts.Length; i++)
                {
                    if (builtCopy.Texts[i] is { } txt)
                    {
                        copyTexts[i] = search.Pool.TryAcquire(txt, 0, out _, force: false, namesTier: i < builtCopy.NameTextCount);
                        if (copyTexts[i] is null) { textsOk = false; break; }
                    }
                }
                if (textsOk)
                {
                    var copyTbl = builtCopy.WithTexts(copyTexts);
                    var (copyN, copyC, copyD) = copyTbl.ComputeTierStructuralBytes(null, true);
                    var copyCharge = copyN + copyC + copyD;
                    if (search.Budget.TryTake(copyCharge, 0))
                    {
                        var mergedCopy = new DatabaseIndex("Sales300k", copyTbl, copyCharge, reloaded.Modules, 0, pooled: true);
                        mergeFit = mergedCopy.Table.Count > 0;
                        conn.Abandon(mergedCopy);
                    }
                    else
                    {
                        search.Pool.Release(copyTexts.Take(builtCopy.NameTextCount), namesTier: true);
                        search.Pool.Release(copyTexts.Skip(builtCopy.NameTextCount), namesTier: false);
                    }
                }
                else
                {
                    search.Pool.Release(copyTexts.Take(builtCopy.NameTextCount), namesTier: true);
                    search.Pool.Release(copyTexts.Skip(builtCopy.NameTextCount), namesTier: false);
                }
            }
            swLoad.Stop();
            var usedAfterMiB = search.Budget.Used / (1024.0 * 1024.0);

            // Now pin memory near 512 MiB so cold load cannot reserve room -> measure whole-read fallback.
            conn.Evict(db, IndexLedgerTier.Definitions);
            conn.Evict(db, IndexLedgerTier.Children);
            conn.Evict(db, IndexLedgerTier.Names);
            var squeeze = Math.Max(0, search.Budget.Free - (8L << 20));
            var took = search.Budget.TryTake(squeeze, 0);
            var swTight = Stopwatch.StartNew();
            var tightOutcome = await search.LoadPartAsync(id, db.Key,
                IndexLedgerTier.Names | IndexLedgerTier.Children | IndexLedgerTier.Definitions,
                IndexDbPool.Background, IndexAdmissionPriority.Background, reserveTimeout: TimeSpan.FromMilliseconds(50), allowDeletedReload: false);
            swTight.Stop();
            if (took) search.Budget.Release(squeeze);

            Console.WriteLine($"SQL 300k (1-view selective re-read shape):");
            Console.WriteLine($"  entries={table.Count:N0}, unit={fullMiB:F1} MiB, netBuildAllowance={buildAllowanceMiB:F1} MiB, build+save={swBuild.ElapsedMilliseconds} ms");
            Console.WriteLine($"  cold-load + merged copy open (512 MiB): outcome={outcome}, mergeFit={mergeFit}, elapsed={swLoad.ElapsedMilliseconds} ms, budgetUsed={usedAfterMiB:F1} MiB, fallback={(outcome == PartLoadOutcome.Partial ? 1 : 0)}");
            Console.WriteLine($"  cold-load tight (8 MiB free): outcome={tightOutcome}, elapsed={swTight.ElapsedMilliseconds} ms, fallback={(tightOutcome == PartLoadOutcome.Partial ? 1 : 0)}");
        }
        finally
        {
            try { Directory.Delete(root, recursive: true); } catch { }
        }
    }

    private static async Task MeasureBigQueryApplyAsync()
    {
        var root = Path.Combine(Path.GetTempPath(), "varia-t3b-bq-bench-" + Guid.NewGuid().ToString("N"));
        var folder = Path.Combine(root, IndexStoreLimits.FolderName);
        Directory.CreateDirectory(folder);
        try
        {
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost(),
                new ObjectIndexLimits { MemoryBytes = Limit512, NamesReserveBytes = Limit512 / 4 });
            search.EvictionEnabled = true;
            search.ApplyDelay = TimeSpan.FromMilliseconds(10);
            search.Store.Configure(new IndexStoreConfigureArgs("encrypted", folder, 1024, Key));
            await search.Store.WaitAsync(CancellationToken.None);

            var scope = IndexStoreScope.BigQuery("bench@example.test")!;
            var id = Guid.NewGuid().ToString();
            var conn = search.IndexForChecks(id, scope);
            search.TrackBigQuery(id);
            const int Tables = 20_000;
            const int Cols = 10;
            var entries = new List<BigQueryEntry>(Tables);
            var cols = Enumerable.Range(0, Cols).Select(c => new BigQueryColumn($"col_{c}", false, "STRING", true, null)).ToList();
            for (var i = 0; i < Tables; i++)
            {
                var detail = new BigQueryDetail(null, 1_700_000_000_000, null, cols, Rows: 1000, Bytes: 8192, Created: 1_700_000_000_000 + i, DetailFetch: 1);
                entries.Add(new BigQueryEntry("bqTable", "bqTables", null, $"bq_tbl_{i:D5}", 1_700_000_000_000 + i, null, Detail: detail));
            }
            var swBuild = Stopwatch.StartNew();
            var reader = new BigQueryReader(search.Limits, search.Pool, null, 0, 0);
            var built = reader.Read("bench-proj", "huge_ds", entries, children: true, definitions: true)!;
            built.Sync = new BigQuerySync(false, 0, 0, 0, BigQueryEntries.ListingDigest(entries, false)).ToBytes();
            built.RefreshStub();
            conn.Put(built);
            await search.Store.Idle();
            swBuild.Stop();

            var unitMiB = built.Bytes / (1024.0 * 1024.0);
            var entryCount = built.Table.Count;
            // Evict Children & Names so Apply must load all cold parts under turn.
            conn.Evict(built, IndexLedgerTier.Children);
            conn.Evict(built, IndexLedgerTier.Names);

            var updated = new Table
            {
                Type = "TABLE",
                CreationTime = 1_700_000_000_000,
                Schema = new TableSchema
                {
                    Fields = [.. Enumerable.Range(0, Cols + 1).Select(c => new TableFieldSchema { Name = $"col_{c}", Type = "STRING", Mode = "NULLABLE" })]
                }
            };
            var fallbacksBefore = search.RebuildWholeFallbacks;
            var swApply = Stopwatch.StartNew();
            search.TableRead(id, "bench-proj", "huge_ds", "bq_tbl_00000", updated);
            await search.FlushPendingApplyAsync();
            await search.Store.Idle();
            swApply.Stop();
            var openFallbacks = search.RebuildWholeFallbacks - fallbacksBefore;

            // Tight room (8 MiB free, non-evictable): Apply drops to droppedAt and records fallback without blocking request.
            var afterApply = conn.Get("bench-proj\u0001huge_ds")!;
            conn.Evict(afterApply, IndexLedgerTier.Children);
            conn.Evict(afterApply, IndexLedgerTier.Names);
            var squeeze = Math.Max(0, search.Budget.Free - (8L << 20));
            var took = search.Budget.TryTake(squeeze, 0);
            var fallbacksTightBefore = search.RebuildWholeFallbacks;
            var swTight = Stopwatch.StartNew();
            search.TableRead(id, "bench-proj", "huge_ds", "bq_tbl_00001", new Table
            {
                Type = "TABLE",
                CreationTime = 1_700_000_000_001,
                Schema = new TableSchema { Fields = [new TableFieldSchema { Name = "new_col", Type = "INT64", Mode = "NULLABLE" }] }
            });
            await search.FlushPendingApplyAsync();
            swTight.Stop();
            if (took) search.Budget.Release(squeeze);
            var tightFallbacks = search.RebuildWholeFallbacks - fallbacksTightBefore;

            Console.WriteLine($"BigQuery largest fake dataset Apply (20,000 tables x 10 cols = {entryCount:N0} entries):");
            Console.WriteLine($"  unit={unitMiB:F1} MiB, build+save={swBuild.ElapsedMilliseconds} ms");
            Console.WriteLine($"  Apply open (512 MiB): elapsed={swApply.ElapsedMilliseconds} ms, refreshed={search.BigQueryRefreshes.Refreshed}, fallbacks={openFallbacks}");
            Console.WriteLine($"  Apply tight (8 MiB free): elapsed={swTight.ElapsedMilliseconds} ms, fallbacks={tightFallbacks}, droppedAt={search.Store.GetSlotDroppedAt(scope, IndexUnitKind.Dataset, "bench-proj", "huge_ds")}");
        }
        finally
        {
            try { Directory.Delete(root, recursive: true); } catch { }
        }
    }
}
