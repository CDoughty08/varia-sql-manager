using System.Data;
using System.Diagnostics;
using System.Text.Json;
using Varia.Backend.BigQuery;
using Varia.Backend.Explorer;
using Varia.Backend.Protocol;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// Lane T-2 ("Building inside the limit", docs/index-tiering-plan.md):
/// 512 MiB minimum (D10), <c>explorer.index.setMemoryLimit</c> (main-only control method), shares table and names-cap formula,
/// reader share lending / largest-reader outgrowing / single service-wide read-alone slot (D4), write-queue bound and bounded
/// <c>pendingPass2</c> with batched pass-1 flushes (D14), cut-unit <c>NeededBytes</c> due-mark gating, and K22 uncharged build
/// memory charging + zero-copy sorted SQL listing merge + flat <c>DatabaseReader.Seed</c> arrays.
/// </summary>
internal static class IndexBuildLimitChecks
{
    public const string Argument = "--index-build-limit-checks";
    public const string BenchArgument = "--index-batch-bench";
    private const long MiB = 1024L * 1024;
    private static readonly string KeyBase64 = Convert.ToBase64String([.. Enumerable.Range(0, 32).Select(i => (byte)(i * 7 + 19))]);
    private static readonly JsonSerializerOptions Wire = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull,
        UnmappedMemberHandling = System.Text.Json.Serialization.JsonUnmappedMemberHandling.Disallow
    };

    private static IndexStoreConfigureArgs StoreConfig(string parent, int limitMiB = 512)
    {
        var folder = Path.Combine(parent, IndexStoreLimits.FolderName);
        Directory.CreateDirectory(folder);
        return new IndexStoreConfigureArgs("encrypted", folder, limitMiB, KeyBase64);
    }

    public static async Task RunAsync(Action<bool, string> check)
    {
        await SetMemoryLimitAsync(check);
        await SharesAndForcedAsync(check);
        await CoordinatorLendingAndOutgrowAsync(check);
        await ReadAloneSlotAsync(check);
        await CutUnitDueMarksAsync(check);
        await PendingPass2AndBatchedFlushesAsync(check);
        await K22BuildChargingAndListingMergeAsync(check);
        await ReviewRegressionChecksAsync(check);
        await Round2RegressionChecksAsync(check);
        await Round3RegressionChecksAsync(check);
    }

    /// <summary>Measures D14 batched pass-1 saves per second and datasets written twice on disk (SQLite WAL NORMAL).</summary>
    public static async Task BenchBatchAsync()
    {
        var folder = Path.Combine(Path.GetTempPath(), "varia-t2-bench-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(folder);
        try
        {
            var scope = IndexStoreScope.BigQuery("bigquery:bench@example.com")!;
            static List<DatabaseIndex> MakeDatasets(int count, int tablesEach, string prefix)
            {
                var list = new List<DatabaseIndex>(count);
                var limits = new ObjectIndexLimits();
                var budget = new IndexBudget(limits.MemoryBytes);
                var pool = new StringPool(budget);
                for (var i = 0; i < count; i++)
                {
                    var ds = prefix + i.ToString("D4", System.Globalization.CultureInfo.InvariantCulture);
                    var entries = new List<BigQueryEntry>(tablesEach);
                    for (var t = 0; t < tablesEach; t++)
                        entries.Add(new("bqTable", "bqTables", null, $"tbl_{i}_{t}", 1_700_000_000_000L + t, null));
                    var reader = new BigQueryReader(limits, pool, null);
                    var built = reader.Read("bench-proj", ds, entries, children: false, definitions: false)!;
                    built.Sync = new BigQuerySync(false, tablesEach, 0, 0, "dig-" + i).ToBytes();
                    list.Add(built);
                }
                return list;
            }

            {
                using var store = new IndexStore();
                store.Configure(StoreConfig(Path.Combine(folder, "single")));
                await store.WaitAsync(CancellationToken.None);
                var reads = MakeDatasets(500, 10, "ds_s_");
                var sw = Stopwatch.StartNew();
                foreach (var read in reads)
                {
                    read.StaleSeen = store.Db.Counter.Next();
                    store.Save(scope, IndexUnitKind.Dataset, read);
                }
                await store.Idle();
                sw.Stop();
                var sps = reads.Count / sw.Elapsed.TotalSeconds;
                Console.WriteLine($"D14 individual saves (500 datasets, 10 tables each): {sw.Elapsed.TotalMilliseconds:F1} ms ({sps:F1} saves/s), saved={store.Counts.Saved}");
            }
            {
                using var store = new IndexStore();
                store.Configure(StoreConfig(Path.Combine(folder, "batch")));
                await store.WaitAsync(CancellationToken.None);
                var reads = MakeDatasets(500, 10, "ds_b_");
                foreach (var read in reads) read.StaleSeen = store.Db.Counter.Next();
                var sw = Stopwatch.StartNew();
                for (var offset = 0; offset < reads.Count; offset += ObjectSearchService.MaxPendingPass2)
                {
                    var slice = reads.GetRange(offset, Math.Min(ObjectSearchService.MaxPendingPass2, reads.Count - offset));
                    store.SaveBatch(scope, slice);
                }
                await store.Idle();
                sw.Stop();
                var sps = reads.Count / sw.Elapsed.TotalSeconds;
                var (batched, txs) = store.BatchCounts;
                Console.WriteLine($"D14 batched saves (500 datasets in batches of 100): {sw.Elapsed.TotalMilliseconds:F1} ms ({sps:F1} saves/s), batched={batched}, swapTxs={txs}");
            }

            // End-to-end BigQuery builds: 100 datasets vs 500 datasets -> datasets written twice.
            foreach (var count in new[] { 100, 500 })
            {
                using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
                search.Store.Configure(StoreConfig(Path.Combine(folder, "e2e_" + count)));
                await search.Store.WaitAsync(CancellationToken.None);
                var source = new BatchBigQuerySource("bench-billing", count, tablesPerDataset: 3, columnsPerTable: 2)
                {
                    BeforeFirstTableDetailAsync = () => search.Store.Idle()
                };
                var sw = Stopwatch.StartNew();
                await search.IndexBigQueryAsync(new ObjectIndexArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), AllProjects: false), source, CancellationToken.None);
                await search.Store.Idle();
                sw.Stop();
                var (batched, txs) = search.Store.BatchCounts;
                Console.WriteLine($"D14 e2e build ({count} datasets): {sw.Elapsed.TotalMilliseconds:F1} ms, writtenTwice={search.DatasetsWrittenTwice}/{count}, pass1Batched={batched}, pass1SwapTxs={txs}, totalSaved={search.Store.Counts.Saved}");
            }
        }
        finally
        {
            TryDeleteFolder(folder);
        }
    }

    private static async Task SetMemoryLimitAsync(Action<bool, string> check)
    {
        check(ObjectIndexLimits.MinMemoryMiB == 512 && ObjectIndexLimits.DefaultMemoryMiB == 512 && ObjectIndexLimits.MaxMemoryMiB == 16_384,
            $"D10: ObjectIndexLimits bounds are [512, 16384] with default 512 ({ObjectIndexLimits.MinMemoryMiB}/{ObjectIndexLimits.DefaultMemoryMiB}/{ObjectIndexLimits.MaxMemoryMiB})");

        var events = new List<IndexMemoryEvent>();
        using var service = new SqlService(
            store: CheckStores.Unprobed(),
            publish: payload => { if (payload is IndexMemoryEvent ev) lock (events) events.Add(ev); return true; });

        check(SqlService.MethodNames.Contains("explorer.index.setMemoryLimit")
            && Providers.BothMethods.Contains("explorer.index.setMemoryLimit")
            && service.LaneOf("explorer.index.setMemoryLimit") == RequestLane.Control,
            "explorer.index.setMemoryLimit is registered in MethodNames, Providers.BothMethods, and Control lane");

        JsonElement Arg(object value) => JsonSerializer.SerializeToElement(value, Wire);
        async Task<string> FailCode(string json)
        {
            try
            {
                using var doc = JsonDocument.Parse(json);
                await service.DispatchAsync("explorer.index.setMemoryLimit", doc.RootElement.Clone(), Wire);
                return "OK";
            }
            catch (RequestException ex) { return ex.Code; }
            catch (JsonException) { return "INVALID_PARAMS"; }
        }

        // Strict validation: below 512, above 16384, missing, unknown field, non-integer.
        check(await FailCode("""{"limitMiB":511}""") == "INVALID_PARAMS"
            && await FailCode("""{"limitMiB":64}""") == "INVALID_PARAMS"
            && await FailCode("""{"limitMiB":0}""") == "INVALID_PARAMS"
            && await FailCode("""{"limitMiB":-1}""") == "INVALID_PARAMS"
            && await FailCode("""{"limitMiB":16385}""") == "INVALID_PARAMS"
            && await FailCode("""{}""") == "INVALID_PARAMS"
            && await FailCode("""{"limitMiB":512,"extra":1}""") == "INVALID_PARAMS"
            && await FailCode("""{"limitMiB":512.5}""") == "INVALID_PARAMS",
            "explorer.index.setMemoryLimit strictly validates limitMiB in [512, 16384] and rejects extra/missing/fractional fields");

        var res1024 = (IndexMemoryLimitResult)await service.DispatchAsync("explorer.index.setMemoryLimit", Arg(new { limitMiB = 1024 }), Wire);
        var res512 = (IndexMemoryLimitResult)await service.DispatchAsync("explorer.index.setMemoryLimit", Arg(new { limitMiB = 512 }), Wire);
        var resMax = (IndexMemoryLimitResult)await service.DispatchAsync("explorer.index.setMemoryLimit", Arg(new { limitMiB = 16_384 }), Wire);
        check(res1024.LimitBytes == 1024L * MiB && res512.LimitBytes == 512L * MiB && resMax.LimitBytes == 16_384L * MiB,
            $"explorer.index.setMemoryLimit returns updated LimitBytes ({res1024.LimitBytes}, {res512.LimitBytes}, {resMax.LimitBytes})");
        List<IndexMemoryEvent> snapshot;
        lock (events) snapshot = [.. events];
        check(snapshot.Any(e => e.GlobalBytes == 1024L * MiB) && snapshot.Any(e => e.GlobalBytes == 512L * MiB) && snapshot.Any(e => e.GlobalBytes == 16_384L * MiB),
            $"explorer.index.setMemoryLimit immediately emits explorer.index.memory with updated GlobalBytes (events={snapshot.Count})");
    }

    private static async Task SharesAndForcedAsync(Action<bool, string> check)
    {
        var s512 = IndexShares.For(512 * MiB);
        check(s512.BuildAllowance == 128 * MiB
            && s512.InteractiveReserve == 32 * MiB
            && s512.ColdScanScratch == 16 * MiB
            && s512.PendingDetailsHoldBack == 16 * MiB
            && s512.NetBuildAllowance == 112 * MiB
            && s512.WriteQueueCap == 56 * MiB
            && s512.HeldBack == 48 * MiB
            && s512.NamesCap(0, 0) == 256 * MiB
            && s512.NamesCap(20 * MiB, 10 * MiB) == 256 * MiB
            && s512.NamesCap(60 * MiB, 40 * MiB) == 236 * MiB,
            $"IndexShares at 512 MiB matches spec table (allowance={s512.BuildAllowance / MiB}, net={s512.NetBuildAllowance / MiB}, wq={s512.WriteQueueCap / MiB}, reserve={s512.InteractiveReserve / MiB}, scratch={s512.ColdScanScratch / MiB}, namesCap={s512.NamesCap(0, 0) / MiB})");

        var s1024 = IndexShares.For(1024 * MiB);
        check(s1024.BuildAllowance == 256 * MiB
            && s1024.InteractiveReserve == 32 * MiB
            && s1024.ColdScanScratch == 16 * MiB
            && s1024.PendingDetailsHoldBack == 16 * MiB
            && s1024.NetBuildAllowance == 240 * MiB
            && s1024.WriteQueueCap == 120 * MiB
            && s1024.NamesCap(0, 0) == 512 * MiB,
            $"IndexShares at 1 GiB matches spec table (allowance={s1024.BuildAllowance / MiB}, net={s1024.NetBuildAllowance / MiB}, wq={s1024.WriteQueueCap / MiB}, namesCap={s1024.NamesCap(0, 0) / MiB})");

        var s16g = IndexShares.For(16_384 * MiB);
        check(s16g.BuildAllowance == 256 * MiB && s16g.InteractiveReserve == 32 * MiB && s16g.ColdScanScratch == 16 * MiB && s16g.NamesCap(0, 0) == 8_192 * MiB,
            "IndexShares at 16 GiB caps build allowance at 256 MiB, reserve at 32 MiB, scratch at 16 MiB");

        var ra512Empty = s512.ReadAloneBound(0, 0, 0, 0, 0);
        var ra512Busy = s512.ReadAloneBound(stubsBytes: 10 * MiB, forcedBytes: 6 * MiB, unevictableBytes: 200 * MiB, buildsInFlightBytes: 20 * MiB, queuedWritesBytes: 12 * MiB);
        check(ra512Empty == 256 * MiB && ra512Busy == (512 - 32 - 16 - 16 - 10 - 6 - 200 - 20 - 12) * MiB,
            $"ReadAloneBound matches formula (empty={ra512Empty / MiB} MiB, busy={ra512Busy / MiB} MiB)");

        // ResourceCatalog.ForcedBytes tracks forced resource set bytes accurately across acquire and release.
        var budget = new IndexBudget(512 * MiB);
        var pool = new StringPool(budget);
        var catalog = new ResourceCatalog(pool);
        var before = catalog.ForcedBytes;
        var table = ObjectTable.Of([new IndexedObject("view", "systemViews", "sys", "objects", System: true)]);
        var set = await catalog.AcquireAsync(new ResourceKey("17.0.0", 3, 1, null, 0, true), _ => Task.FromResult(table));
        var held = catalog.ForcedBytes;
        catalog.Release(set);
        var after = catalog.ForcedBytes;
        check(before == 0 && held > 0 && after == 0 && budget.Used == 0,
            $"ResourceCatalog.ForcedBytes tracks held resource sets (before={before}, held={held}, after={after}, budget={budget.Used})");
    }

    private static async Task CoordinatorLendingAndOutgrowAsync(Action<bool, string> check)
    {
        // Limit = 100,000 bytes -> BuildAllowance = 25,000, PendingDetailsHoldBack = 3,125, NetBuildAllowance = 21,875,
        // WriteQueueCap = 10,937, Reserve = 12,500, Scratch = 6,250, HeldBack + Pending = 21,875.
        var limits = new ObjectIndexLimits { MemoryBytes = 100_000, NamesReserveBytes = 25_000 };
        var budget = new IndexBudget(limits.MemoryBytes);
        long queued = 0;
        var coord = new IndexBuildCoordinator(budget, limits, () => Volatile.Read(ref queued), () => 0);

        // 1. Reader share lending: two readers where A takes 16,000 (73% of net allowance) and B takes 4,000 (18%) -> both succeed.
        using (var a = await coord.EnterNormalAsync(0, CancellationToken.None))
        using (var b = await coord.EnterNormalAsync(0, CancellationToken.None))
        {
            var okA = a.TryChargeBudget(16_000);
            var okB = b.TryChargeBudget(4_000);
            check(okA && okB && !a.Outgrown && !b.Outgrown && coord.ActiveBuildBytes == 20_000,
                $"reader lending lets one reader borrow unused share from sibling (okA={okA}, okB={okB}, active={coord.ActiveBuildBytes})");
            budget.Release(20_000);
        }
        check(coord.ActiveBuildBytes == 0 && coord.ActiveReaders == 0, "normal lease disposal returns active build bytes");

        // 2. Outgrowing abandons the reader holding the MOST and gives its charge back, letting the smaller reader succeed.
        using (var big = await coord.EnterNormalAsync(0, CancellationToken.None))
        using (var small = await coord.EnterNormalAsync(0, CancellationToken.None))
        {
            check(big.TryChargeBudget(14_000) && small.TryChargeBudget(3_000), "setup charges for big (14 KB) and small (3 KB) readers");
            // Small asks for 8,000 more (total would be 25,000 > 21,875): big (holding 14,000) is picked as victim!
            var okSmall = small.TryChargeBudget(8_000);
            check(okSmall && !small.Outgrown && big.Outgrown && big.OutgrownToken.IsCancellationRequested && coord.ActiveBuildBytes == 11_000,
                $"outgrowing abandons largest reader (big.Outgrown={big.Outgrown}, cancelled={big.OutgrownToken.IsCancellationRequested}, small.ok={okSmall}, active={coord.ActiveBuildBytes})");
            var bigThrows = false;
            try { big.TryChargeBudget(100); } catch (BuildOutgrownException) { bigThrows = true; }
            check(bigThrows, "abandoned reader throws BuildOutgrownException on its next charge");
            budget.Release(25_000);
        }

        // 3. Self-outgrow: single normal reader exceeding NetBuildAllowance while global budget has room throws BuildOutgrownException.
        using (var solo = await coord.EnterNormalAsync(0, CancellationToken.None))
        {
            check(solo.TryChargeBudget(20_000), "solo reader takes 20,000 inside 21,875 net allowance");
            var selfOutgrew = false;
            try { solo.TryChargeBudget(5_000); } catch (BuildOutgrownException) { selfOutgrew = true; }
            check(selfOutgrew && solo.Outgrown && coord.ActiveBuildBytes == 0,
                $"solo normal reader exceeding NetBuildAllowance self-outgrows and releases charge (outgrew={selfOutgrew}, active={coord.ActiveBuildBytes})");
            budget.Release(20_000);
        }

        // 4. Builds NEVER use InteractiveReserve + ColdScanScratch + PendingDetailsHoldBack.
        var holdFloor = limits.Shares.HeldBack + limits.Shares.PendingDetailsHoldBack;
        var filler = limits.MemoryBytes - holdFloor - 100;
        budget.Force(filler);
        using (var lease = await coord.EnterNormalAsync(0, CancellationToken.None))
        {
            var fitsAboveFloor = lease.TryChargeBudget(100);
            var blockedAtFloor = !lease.TryChargeBudget(1);
            check(fitsAboveFloor && blockedAtFloor && !lease.Outgrown,
                $"normal build stops at interactive reserve + cold-scan scratch + pending-details hold-back without outgrowing (fits={fitsAboveFloor}, blocked={blockedAtFloor})");
            budget.Release(100);
        }
        using (var alone = await coord.EnterReadAloneAsync(0, CancellationToken.None))
        {
            var blockedAlone = !alone.TryChargeBudget(200);
            check(blockedAlone, "read-alone build also refuses to touch interactive reserve + cold-scan scratch");
        }
        budget.Release(filler);

        // 5. Waiting ONLY between units when QueuedWriteBytes exceeds WriteQueueCap.
        Volatile.Write(ref queued, limits.Shares.WriteQueueCap + 1);
        var entered = coord.EnterNormalAsync(0, CancellationToken.None);
        await Task.Yield();
        var waitedBeforeReader = !entered.IsCompleted;
        Volatile.Write(ref queued, 0);
        coord.NotifyWriteQueueChanged();
        using var afterWait = await entered.WaitAsync(TimeSpan.FromSeconds(5));
        check(waitedBeforeReader && afterWait is not null,
            $"EnterNormalAsync waits before opening reader when write queue exceeds WriteQueueCap (waited={waitedBeforeReader})");
    }

    private static async Task ReadAloneSlotAsync(Action<bool, string> check)
    {
        var limits = new ObjectIndexLimits { MemoryBytes = 512 * MiB };
        var budget = new IndexBudget(limits.MemoryBytes);
        var folder = Path.Combine(Path.GetTempPath(), "varia-t2-ra-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(folder);
        try
        {
            using var store = new IndexStore();
            var coord = new IndexBuildCoordinator(budget, limits, () => store.QueuedWriteBytes, () => 0);
            store.WriteQueueChanged = coord.NotifyWriteQueueChanged;
            store.Configure(StoreConfig(folder, limitMiB: 128));
            await store.WaitAsync(CancellationToken.None);

            // Connection 1 enters the single service-wide read-alone slot, reserving encoding scratch.
            var lease1 = await coord.EnterReadAloneAsync(0, CancellationToken.None);
            var scratchReserved = coord.ReadAloneReservedScratch;
            check(coord.ReadAloneActive && scratchReserved == limits.Shares.EncodingScratch && scratchReserved > 0,
                $"read-alone slot reserves encoding scratch in write queue ({scratchReserved} B)");

            // Connection 2 waits on the single service-wide read-alone slot.
            var conn2Task = coord.EnterReadAloneAsync(0, CancellationToken.None);
            await Task.Yield();
            var conn2Waiting = !conn2Task.IsCompleted;

            // Block store write briefly via Saving hook so we verify:
            // (a) read-alone save is NOT double-charged into QueuedWriteBytes,
            // (b) read-alone slot stays held until write commits, and
            // (c) Connection 2 enters immediately once Connection 1's write finishes!
            var writeStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var releaseWrite = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            store.Saving = _ => { writeStarted.TrySetResult(); releaseWrite.Task.GetAwaiter().GetResult(); };

            var table = ObjectTable.Of([new IndexedObject("table", "tables", "dbo", "BigTable")]);
            var read = new DatabaseIndex("BigDb", table, 1024, 0, 0)
            {
                Number = store.Db.Counter.Next(),
                ReadAloneRelease = lease1.HandOffReadAlone()
            };
            lease1.Dispose(); // handed off -> slot must stay held!
            var scope = IndexStoreScope.SqlServer("SRV", "sid:1")!;
            store.Save(scope, IndexUnitKind.Database, read, onComplete: read.TakeReadAloneRelease(), readAlone: true);

            await writeStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
            var queuedDuringReadAlone = store.QueuedWriteBytes;
            var stillHeldDuringWrite = coord.ReadAloneActive && !conn2Task.IsCompleted;
            releaseWrite.TrySetResult();

            using var lease2 = await conn2Task.WaitAsync(TimeSpan.FromSeconds(5));
            await store.Idle();
            check(conn2Waiting && queuedDuringReadAlone == 0 && stillHeldDuringWrite && coord.ReadAloneActive,
                $"single read-alone slot serializes across connections, avoids double-charging QueuedWriteBytes ({queuedDuringReadAlone}), and holds slot until write ends");
            store.Saving = null;
        }
        finally
        {
            TryDeleteFolder(folder);
        }
    }

    private static async Task CutUnitDueMarksAsync(Action<bool, string> check)
    {
        var folder = Path.Combine(Path.GetTempPath(), "varia-t2-due-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(folder);
        try
        {
            // 1. NeededBytes round-trips through IndexStore.Save and Load.
            using var store = new IndexStore();
            store.Configure(StoreConfig(folder, limitMiB: 128));
            await store.WaitAsync(CancellationToken.None);
            var scope = IndexStoreScope.SqlServer("SRV-DUE", "sid:due")!;
            var original = new DatabaseIndex("CutDb", ObjectTable.Of([new IndexedObject("table", "tables", "dbo", "Orders")]), 4096, 0, 1)
            {
                Number = store.Db.Counter.Next(),
                DefinitionsLeftOut = true,
                LeftOut = 1,
                NeededBytes = 180 * MiB
            };
            store.Save(scope, IndexUnitKind.Database, original);
            await store.Idle();
            var listed = store.List(scope);
            var limits = new ObjectIndexLimits { MemoryBytes = 512 * MiB };
            var budget = new IndexBudget(limits.MemoryBytes);
            var pool = new StringPool(budget);
            var connIndex = new ConnectionIndex(budget, pool: pool);
            var loaded = store.Load(listed.Single(), connIndex, limits, pool);
            connIndex.Dispose();
            check(listed.Count == 1 && listed[0].Summary.NeededBytes == 180 * MiB && loaded.Value?.NeededBytes == 180 * MiB,
                $"NeededBytes persists in sealed header and Load (header={listed.FirstOrDefault()?.Summary.NeededBytes}, loaded={loaded.Value?.NeededBytes})");

            // 2. DueOnUse withholds due mark for cut unit while free room <= NeededBytes, and grants once limit grows past NeededBytes.
            var start = new DateTime(2026, 11, 29, 10, 0, 0, DateTimeKind.Utc);
            var now = start;
            var searchLimits = new ObjectIndexLimits { MemoryBytes = 512 * MiB };
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost(), searchLimits) { UtcNow = () => now };
            var connId = Guid.NewGuid().ToString();
            // Put a cut database needing 250 MiB (at 512 MiB limit, AvailableRoomForRetry with 220 MiB used is 512-220-64 = 228 MiB <= 250 MiB).
            var cutRead = new DatabaseIndex("CutDb", ObjectTable.Of([new IndexedObject("table", "tables", "dbo", "CutOrders")]), 0, 0, 1, readAt: start)
            {
                DefinitionsLeftOut = true,
                LeftOut = 1,
                NeededBytes = 250 * MiB
            };
            search.Held(connId).Put(cutRead);
            // First sight at t = start initializes the unit's freshness clock (as a build's CheckedLocked does).
            search.SetMemoryLimit(1024);
            _ = search.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "CutOrders", In: "names"), CancellationToken.None);
            search.SetMemoryLimit(512);
            search.Budget.Force(220 * MiB);
            // Advance past SQL Server's 15-minute threshold -> search uses CutDb, but free room (228 MiB) <= NeededBytes (250 MiB).
            now = start.AddMinutes(20);
            _ = search.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "CutOrders", In: "names"), CancellationToken.None);
            var withheld = search.DueOf(connId).Count == 0;
            // Now raise memory limit to 1024 MiB -> AvailableRoomForRetry jumps to min(512, 1024-220-64) = 512 MiB > 250 MiB!
            search.SetMemoryLimit(1024);
            _ = search.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "CutOrders", In: "names"), CancellationToken.None);
            var granted = search.DueOf(connId).Contains("CutDb");
            search.Budget.Release(220 * MiB);
            check(withheld && granted,
                $"cut unit due mark withheld while room <= NeededBytes (withheld={withheld}) and granted once limit grows past NeededBytes (granted={granted})");
        }
        finally
        {
            TryDeleteFolder(folder);
        }
    }

    private static async Task PendingPass2AndBatchedFlushesAsync(Action<bool, string> check)
    {
        var folder = Path.Combine(Path.GetTempPath(), "varia-t2-pp2-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(folder);
        try
        {
            // 1. <= 100 datasets (50): pass 1 stays in pendingPass2 without pass-1 save; pass 2 writes each dataset ONCE.
            {
                using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
                search.Store.Configure(StoreConfig(Path.Combine(folder, "s50"), limitMiB: 128));
                await search.Store.WaitAsync(CancellationToken.None);
                var source = new BatchBigQuerySource("p50", datasetCount: 50, tablesPerDataset: 2, columnsPerTable: 1);
                var c50 = Guid.NewGuid().ToString();
                var result = await search.IndexBigQueryAsync(new ObjectIndexArgs(c50, Guid.NewGuid().ToString(), AllProjects: false), source, CancellationToken.None);
                await search.Store.Idle();
                var scope = IndexStoreScope.BigQuery(source.Principal(c50))!;
                var listed = search.Store.List(scope);
                check(result.Status.State == "ready"
                    && search.DatasetsWrittenTwice == 0
                    && search.Store.BatchCounts.BatchedSaves == 0
                    && search.PendingPass2Count == 0
                    && search.BuildCoordinator.PendingPass2Bytes == 0
                    && listed.Count == 50,
                    $"50 BigQuery datasets (<= 100) stay in pendingPass2 and write once on pass 2 (twice={search.DatasetsWrittenTwice}, batched={search.Store.BatchCounts.BatchedSaves}, saved={listed.Count})");
            }

            // 2. > 100 datasets (130): pass 1 flushes oldest 100 in ONE batch via SaveBatch; remaining 30 written once by pass 2!
            {
                using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
                search.Store.Configure(StoreConfig(Path.Combine(folder, "s130"), limitMiB: 128));
                await search.Store.WaitAsync(CancellationToken.None);
                var source = new BatchBigQuerySource("p130", datasetCount: 130, tablesPerDataset: 1, columnsPerTable: 1)
                {
                    // Let pass 1's 100-dataset batch flush commit before pass 2 runs (as happens under real network pass 2).
                    BeforeFirstTableDetailAsync = () => search.Store.Idle()
                };
                var c130 = Guid.NewGuid().ToString();
                var result = await search.IndexBigQueryAsync(new ObjectIndexArgs(c130, Guid.NewGuid().ToString(), AllProjects: false), source, CancellationToken.None);
                await search.Store.Idle();
                var scope = IndexStoreScope.BigQuery(source.Principal(c130))!;
                var listed = search.Store.List(scope);
                var (batched, batchTxs) = search.Store.BatchCounts;
                check(result.Status.State == "ready"
                    && batched == 100
                    && batchTxs == 1
                    && search.DatasetsWrittenTwice == 100
                    && search.PendingPass2Count == 0
                    && search.BuildCoordinator.PendingPass2Bytes == 0
                    && search.Store.QueuedWriteBytes == 0
                    && listed.Count == 130,
                    $"130 BigQuery datasets flush oldest 100 in 1 shared batch tx and write remaining 30 once (batched={batched}, txs={batchTxs}, twice={search.DatasetsWrittenTwice}, listed={listed.Count})");
            }

            // 3. Stopped build flushes remaining pendingPass2 datasets cleanly (none left unwritten).
            {
                using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
                search.Store.Configure(StoreConfig(Path.Combine(folder, "sstop"), limitMiB: 128));
                await search.Store.WaitAsync(CancellationToken.None);
                using var stop = new CancellationTokenSource();
                var source = new BatchBigQuerySource("pstop", datasetCount: 12, tablesPerDataset: 1, columnsPerTable: 1)
                {
                    OnFirstTableDetail = () => stop.Cancel()
                };
                var cancelled = false;
                var cstop = Guid.NewGuid().ToString();
                try { await search.IndexBigQueryAsync(new ObjectIndexArgs(cstop, Guid.NewGuid().ToString(), AllProjects: false), source, stop.Token); }
                catch (RequestException ex) when (ex.Code == "CANCELLED") { cancelled = true; }
                await search.Store.Idle();
                var scope = IndexStoreScope.BigQuery(source.Principal(cstop))!;
                var listed = search.Store.List(scope);
                check(cancelled && search.PendingPass2Count == 0 && search.BuildCoordinator.PendingPass2Bytes == 0 && listed.Count == 12,
                    $"stopped build flushes remaining pendingPass2 datasets in batch (cancelled={cancelled}, pending={search.PendingPass2Count}, saved={listed.Count})");
            }

            // 4. Read-alone BigQuery pass-1 dataset larger than WriteQueueCap is flushed alone (not handed to pendingPass2).
            {
                // Limit = 40,000 -> NetBuildAllowance = 8,750, WriteQueueCap = 4,375, ReadAloneBound = 20,000.
                // A 70-table dataset is ~13,000 B (> NetBuildAllowance 8,750, > WriteQueueCap 4,375, < ReadAloneBound 20,000).
                var limits = new ObjectIndexLimits { MemoryBytes = 40_000, NamesReserveBytes = 0 };
                using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost(), limits);
                search.Store.Configure(StoreConfig(Path.Combine(folder, "sra"), limitMiB: 128));
                await search.Store.WaitAsync(CancellationToken.None);
                var pendingSeenAtPass2Start = -1;
                var source = new BatchBigQuerySource("pra", datasetCount: 1, tablesPerDataset: 70, columnsPerTable: 0)
                {
                    OnFirstTableDetail = () => pendingSeenAtPass2Start = search.PendingPass2Count
                };
                await search.IndexBigQueryAsync(new ObjectIndexArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), AllProjects: false), source, CancellationToken.None);
                await search.Store.Idle();
                check(search.BuildCoordinator.ReadAloneCount >= 1
                    && pendingSeenAtPass2Start == 0
                    && search.PendingPass2Count == 0
                    && search.Store.QueuedWriteBytes == 0,
                    $"read-alone pass-1 dataset above WriteQueueCap flushes alone rather than entering pendingPass2 (readAlone={search.BuildCoordinator.ReadAloneCount}, pendingAtPass2={pendingSeenAtPass2Start})");
            }

            // 5. SaveBatch fallback: a dataset exceeding NamesBound inside a batch is handled alone while siblings commit in the batch.
            {
                using var store = new IndexStore();
                store.Configure(StoreConfig(Path.Combine(folder, "sfb"), limitMiB: 128));
                await store.WaitAsync(CancellationToken.None);
                var scope = IndexStoreScope.BigQuery("bigquery:fb@example.com")!;
                var limits = new ObjectIndexLimits();
                var budget = new IndexBudget(limits.MemoryBytes);
                var pool = new StringPool(budget);
                DatabaseIndex MakeOne(string ds, int tables)
                {
                    var entries = Enumerable.Range(0, tables).Select(i => new BigQueryEntry("bqTable", "bqTables", null, $"t_{ds}_{i}", 1_700_000_000_000L, null)).ToList();
                    var read = new BigQueryReader(limits, pool, null).Read("pfb", ds, entries, children: false, definitions: false)!;
                    read.Sync = new BigQuerySync(false, tables, 0, 0, "d-" + ds).ToBytes();
                    read.StaleSeen = store.Db.Counter.Next();
                    return read;
                }
                var small1 = MakeOne("ds_small1", 1);
                var huge = MakeOne("ds_huge", 30);
                var small2 = MakeOne("ds_small2", 1);
                var prevBound = IndexStore.NamesBound;
                try
                {
                    IndexStore.NamesBound = 1000; // small1 & small2 fit, huge exceeds NamesBound
                    store.SaveBatch(scope, [small1, huge, small2]);
                    await store.Idle();
                }
                finally { IndexStore.NamesBound = prevBound; }
                var listed = store.List(scope);
                check(listed.Count == 2 && listed.All(u => u.Dataset != "ds_huge") && store.Counts.Refused >= 1 && store.QueuedWriteBytes == 0,
                    $"SaveBatch handles refused/over-bound dataset alone while committing siblings in shared batch (listed={listed.Count}, refused={store.Counts.Refused}, queued={store.QueuedWriteBytes})");
            }
        }
        finally
        {
            TryDeleteFolder(folder);
        }
    }

    private static async Task K22BuildChargingAndListingMergeAsync(Action<bool, string> check)
    {
        // 1. BigQueryBulkDataset charges rows to build allowance, triggers Over when refused, and releases on Dispose.
        {
            var limits = new ObjectIndexLimits { MemoryBytes = 100_000, NamesReserveBytes = 25_000 };
            var budget = new IndexBudget(limits.MemoryBytes);
            var coord = new IndexBuildCoordinator(budget, limits, () => 0, () => 0);
            using (var ds = new BigQueryBulkDataset("d", coord.TryChargeBulk, coord.ReleaseBulk))
            {
                // Keep adding rows until NetBuildAllowance (21,875) refuses.
                for (var i = 0; i < 500 && !ds.Over; i++)
                    ds.Add("tbl_" + i, "BASE TABLE", new BigQueryBulkField("col_name_with_some_length_" + i, "STRING", "description text here", i + 1, false));
                check(ds.Over && coord.BulkBytes == 0 && budget.Used == 0,
                    $"BigQueryBulkDataset charges build allowance, trips Over when refused, and releases charge (over={ds.Over}, bulk={coord.BulkBytes}, used={budget.Used})");
            }
            using (var ds2 = new BigQueryBulkDataset("d2", coord.TryChargeBulk, coord.ReleaseBulk))
            {
                ds2.Add("t1", "BASE TABLE", new BigQueryBulkField("c1", "INT64", null, 1, false));
                check(!ds2.Over && coord.BulkBytes > 0 && budget.Used == coord.BulkBytes,
                    $"BigQueryBulkDataset charges active rows to BulkBytes and Budget (bulk={coord.BulkBytes}, used={budget.Used})");
            }
            check(coord.BulkBytes == 0 && budget.Used == 0,
                $"BigQueryBulkDataset.Dispose releases remaining bulk build charge (bulk={coord.BulkBytes}, used={budget.Used})");
        }

        // 2. SqlListing.View zero-copy sorted merge (SqlReloadPlan.Of): child propagation + early stop past MostReread.
        {
            // Parent 10 (unchanged), child 20 (parent 10, CHANGED -> marks parent 10), child 5 (parent 10, earlier id than parent 10!).
            SqlListingRow[] savedRows =
            [
                new(5, 10, 100, 1, Entry: 1),
                new(10, 0, 100, 2, Entry: 0),
                new(20, 10, 100, 3, Entry: 2),
                new(30, 0, 100, 4, Entry: 3),
            ];
            SqlListingRow[] currentRows =
            [
                new(5, 10, 100, 1, Entry: -1),   // unchanged child of 10, but id 5 < 10 -> second pass must add 5 to Reread!
                new(10, 0, 100, 2, Entry: -1),   // parent 10 unchanged itself, pulled in by child 20
                new(20, 10, 200, 9, Entry: -1),  // changed child!
                new(30, 0, 100, 4, Entry: -1),   // completely unchanged
                new(40, 0, 300, 5, Entry: -1),   // added object
            ];
            var savedBytes = SqlListing.ToBytes(savedRows);
            var view = SqlListing.View(savedBytes, entries: 4)!.Value;
            var plan = SqlReloadPlan.Of(view, currentRows);
            check(!plan.Overflow
                && plan.Worth(currentRows.Length)
                && plan.Reread.Contains(10) && plan.Reread.Contains(20) && plan.Reread.Contains(5) && plan.Reread.Contains(40)
                && !plan.Reread.Contains(30)
                && plan.Keeps(30) && !plan.Keeps(10) && !plan.Keeps(5) && !plan.Keeps(20),
                $"SqlListing.View direct sorted merge propagates changed child -> parent -> earlier-id sibling (reread=[{string.Join(",", plan.Reread.Order())}])");

            // Early stop past SqlReloadPlan.MostReread: MostReread + 500 changed units -> Overflow == true, Worth == false, Units stays bounded.
            var overCount = SqlReloadPlan.MostReread + 500;
            var manySaved = Enumerable.Range(1, overCount).Select(id => new SqlListingRow(id, 0, 100, 1, id - 1)).ToList();
            var manyCurrent = Enumerable.Range(1, overCount).Select(id => new SqlListingRow(id, 0, 200, 2, -1)).ToList();
            var overPlan = SqlReloadPlan.Of(SqlListing.View(SqlListing.ToBytes(manySaved), entries: overCount)!.Value, manyCurrent);
            check(overPlan.Overflow && !overPlan.Worth(manyCurrent.Count) && overPlan.Units.Count == SqlReloadPlan.MostReread + 1,
                $"SqlReloadPlan.Of stops early once Units passes MostReread (overflow={overPlan.Overflow}, units={overPlan.Units.Count})");
        }

        // 3. IndexStore.LoadListing loads only Listing blocks without touching Names/Children/Definitions, and zero-copy Save preserves Extra.
        {
            var folder = Path.Combine(Path.GetTempPath(), "varia-t2-k22-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(folder);
            try
            {
                using var store = new IndexStore();
                store.Configure(StoreConfig(folder, limitMiB: 128));
                await store.WaitAsync(CancellationToken.None);
                var scope = IndexStoreScope.SqlServer("SRV-K22", "sid:k22")!;
                SqlListingRow[] rows = [new(1, 0, 100, 11, 0), new(2, 1, 200, 22, 1)];
                var extra = SqlListing.ToBytes(rows);
                var table = ObjectTable.Of([
                    new IndexedObject("table", "tables", "dbo", "Orders"),
                    new IndexedObject("key", "keys", null, "PK_Orders", "table", "dbo", "Orders", Subtype: "primary", ParentFolder: "tables")
                ]);
                var read = new DatabaseIndex("K22Db", table, 1024, 0, 0) { Number = store.Db.Counter.Next(), Extra = extra };
                store.Save(scope, IndexUnitKind.Database, read);
                await store.Idle();
                var unit = store.List(scope).Single();
                var listingOnly = store.LoadListing(unit);
                var view = listingOnly.Value is { } bytes ? SqlListing.View(bytes, unit.Summary.Objects) : null;
                check(view is { Count: 2 } v && v[0].Id == 1 && v[1].Id == 2 && v[1].Parent == 1,
                    $"IndexStore.LoadListing reads Listing blocks alone without loading Names/Children/Definitions (rows={view?.Count ?? -1})");

                // 4. DatabaseReader.Seed flat CSR parent-offset arrays & binary-search id arrays charge and release cleanly (0 leak).
                var limits = new ObjectIndexLimits { MemoryBytes = 512 * MiB };
                var budget = new IndexBudget(limits.MemoryBytes);
                var pool = new StringPool(budget);
                var coord = new IndexBuildCoordinator(budget, limits, () => 0, () => 0);
                using var lease = await coord.EnterNormalAsync(0, CancellationToken.None);
                var reader = new DatabaseReader("K22Db", limits, pool, credit: null, lease: lease);
                var seeded = reader.Seed(read, view!.Value, id => id is 1 or 2);
                reader.Abandon();
                check(seeded && budget.Used == 0 && lease.ChargedBytes == 0 && coord.ActiveBuildBytes == 0,
                    $"DatabaseReader.Seed flat CSR/id arrays release every charged byte on Abandon (seeded={seeded}, used={budget.Used}, lease={lease.ChargedBytes})");
            }
            finally
            {
                TryDeleteFolder(folder);
            }
        }
    }

    private static async Task ReviewRegressionChecksAsync(Action<bool, string> check)
    {
        var folder = Path.Combine(Path.GetTempPath(), "varia-t2-reg-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(folder);
        try
        {
            static DatabaseIndex MakeBqDataset(string project, string dataset, int tables, IndexStore store, bool randomNames = false)
            {
                var limits = new ObjectIndexLimits();
                var budget = new IndexBudget(limits.MemoryBytes);
                var pool = new StringPool(budget);
                var rng = randomNames ? new Random(42 + dataset.GetHashCode(StringComparison.Ordinal)) : null;
                string NameOf(int i)
                {
                    if (rng is null) return $"t_{dataset}_{i}";
                    var bytes = new byte[24];
                    rng.NextBytes(bytes);
                    return $"t_{i}_{Convert.ToHexString(bytes)}";
                }
                var entries = Enumerable.Range(0, tables)
                    .Select(i => new BigQueryEntry("bqTable", "bqTables", null, NameOf(i), 1_700_000_000_000L, null))
                    .ToList();
                var read = new BigQueryReader(limits, pool, null).Read(project, dataset, entries, children: false, definitions: false)!;
                read.Sync = new BigQuerySync(false, tables, 0, 0, "d-" + dataset).ToBytes();
                read.StaleSeen = store.Db.Counter.Next();
                read.Number = store.Db.Counter.Next();
                return read;
            }

            // Reg #1: WriteBatch encode-loop exception settles flushed blocks & inFlightBytes without leaking disk quota.
            {
                using var store = new IndexStore();
                store.Configure(StoreConfig(Path.Combine(folder, "r1"), limitMiB: 128));
                await store.WaitAsync(CancellationToken.None);
                var scope = IndexStoreScope.BigQuery("bigquery:r1@example.com")!;
                var d1 = MakeBqDataset("p1", "ds1", 2, store);
                var d2 = MakeBqDataset("p1", "ds2", 2, store);
                var d3 = MakeBqDataset("p1", "ds3", 2, store);
                var seen = 0;
                store.Saving = _ =>
                {
                    if (Interlocked.Increment(ref seen) == 2) throw new InvalidOperationException("injected-encode-failure");
                };
                store.SaveBatch(scope, [d1, d2, d3]);
                await store.Idle();
                store.Saving = null;
                var d4 = MakeBqDataset("p1", "ds4", 2, store);
                store.Save(scope, IndexUnitKind.Dataset, d4);
                await store.Idle();
                var listed = store.List(scope);
                check(store.QueuedWriteBytes == 0 && listed.Any(u => u.Dataset == "ds4"),
                    $"WriteBatch encode-loop exception settles in-flight blocks cleanly and lets subsequent saves commit (queued={store.QueuedWriteBytes}, saved={listed.Count})");
            }

            // Reg #2: WriteBatch disk-limit Refusal synchronously drains orphaned blocks before fallback alone retries run.
            {
                // First measure one incompressible dataset's exact stored size so we can place LimitForChecks right between
                // (2 * blocks) and (2 * blocks + 2 * headers): sink.Flush() commits both units' blocks, header Admit refuses,
                // and DrainDeferred must reclaim pendingBytes before alone retries or even the first dataset would refuse!
                long oneSize;
                {
                    using var probeStore = new IndexStore();
                    probeStore.Configure(StoreConfig(Path.Combine(folder, "r2p"), limitMiB: 128));
                    await probeStore.WaitAsync(CancellationToken.None);
                    var probeScope = IndexStoreScope.BigQuery("bigquery:r2p@example.com")!;
                    var probeDs = MakeBqDataset("p2", "ds_probe", 80, probeStore, randomNames: true);
                    probeStore.Save(probeScope, IndexUnitKind.Dataset, probeDs);
                    await probeStore.Idle();
                    oneSize = probeStore.Status!.Bytes;
                }
                using var store = new IndexStore();
                store.Configure(StoreConfig(Path.Combine(folder, "r2"), limitMiB: 128));
                await store.WaitAsync(CancellationToken.None);
                var scope = IndexStoreScope.BigQuery("bigquery:r2@example.com")!;
                var dA = MakeBqDataset("p2", "ds_a", 80, store, randomNames: true);
                var dB = MakeBqDataset("p2", "ds_b", 80, store, randomNames: true);
                // Each dataset is oneSize (~4 KB); header is ~200 B. Setting limit = 2 * oneSize - 100 lets sink.Flush()
                // succeed for BOTH datasets' blocks (flushing ~2 * (oneSize - 200)), then refuses the 2nd header (~200 B).
                // Hold ds_a so T-1c's sweep does not push out unheld ds_a when ds_b retries alone; without DrainDeferred
                // before alone retries, pendingBytes (~2 * oneSize - 400) would starve ds_a too!
                store.Hold(scope, IndexUnitKind.Dataset, "p2", "ds_a");
                store.LimitForChecks = oneSize * 2 - 100;
                store.SaveBatch(scope, [dA, dB]);
                await store.Idle();
                var listed = store.List(scope);
                check(listed.Count == 1 && listed[0].Dataset == "ds_a" && store.QueuedWriteBytes == 0,
                    $"WriteBatch disk-limit refusal drains orphaned blocks before alone retries so fitting dataset commits (oneSize={oneSize}, saved={listed.Count})");
            }

            // Reg #3: TrimSlotsLocked does not evict slots of queued/active WriteBatch items, and Settled() is false while batch is active.
            {
                using var store = new IndexStore();
                store.Configure(StoreConfig(Path.Combine(folder, "r3"), limitMiB: 128));
                await store.WaitAsync(CancellationToken.None);
                var scope = IndexStoreScope.BigQuery("bigquery:r3@example.com")!;
                // Seed ds_b first so we have a SavedUnit to probe store.Settled(unit, scope, since) while a batch for ds_b is active.
                var seedB = MakeBqDataset("p3", "ds_b", 1, store);
                store.Save(scope, IndexUnitKind.Dataset, seedB);
                await store.Idle();
                var savedB = store.List(scope).Single(u => u.Dataset == "ds_b");
                var sinceBeforeBatch = store.Db.Counter.Next();
                var prevMaxSlots = IndexStore.MaxSlots;
                try
                {
                    IndexStore.MaxSlots = 2;
                    var d1 = MakeBqDataset("p3", "ds_a", 2, store);
                    var d2 = MakeBqDataset("p3", "ds_b", 2, store);
                    var d3 = MakeBqDataset("p3", "ds_c", 2, store);
                    var paused = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                    var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                    var hit = 0;
                    store.Saving = _ =>
                    {
                        if (Interlocked.Increment(ref hit) == 1)
                        {
                            paused.TrySetResult();
                            release.Task.GetAwaiter().GetResult();
                        }
                    };
                    store.SaveBatch(scope, [d1, d2, d3]);
                    await paused.Task.WaitAsync(TimeSpan.FromSeconds(5));
                    var settledDuringBatch = store.Settled(savedB, scope, sinceBeforeBatch);
                    // Mark ds_a stale and also mark 4 unrelated datasets to force TrimSlotsLocked (> MaxSlots=2).
                    store.MarkStale(scope, "p3", "ds_a");
                    for (var i = 0; i < 4; i++) store.MarkStale(scope, "p3", $"ds_trim_{i}");
                    release.TrySetResult();
                    await store.Idle();
                    store.Saving = null;
                    var listed = store.List(scope);
                    var aSaved = listed.Any(u => u.Dataset == "ds_a");
                    var bcSaved = listed.Any(u => u.Dataset == "ds_b") && listed.Any(u => u.Dataset == "ds_c");
                    var settledAfterBatch = store.Settled(listed.Single(u => u.Dataset == "ds_b"), scope, store.Db.Counter.Next());
                    check(!settledDuringBatch && !aSaved && bcSaved && settledAfterBatch,
                        $"WriteBatch protects active batch slots from TrimSlotsLocked and Settled() tracks active batch (settledDuring={settledDuringBatch}, staleSkipped={!aSaved}, othersSaved={bcSaved}, settledAfter={settledAfterBatch})");
                }
                finally
                {
                    IndexStore.MaxSlots = prevMaxSlots;
                }
            }

            // Reg #4: Forget() during/after BigQuery Hold does not leak PendingPass2Bytes or leave pendingPass2 entries behind.
            {
                using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
                search.Store.Configure(StoreConfig(Path.Combine(folder, "r4"), limitMiB: 128));
                await search.Store.WaitAsync(CancellationToken.None);
                var connId = Guid.NewGuid().ToString();
                var source = new BatchBigQuerySource("pr4", datasetCount: 15, tablesPerDataset: 1, columnsPerTable: 1)
                {
                    OnFirstTableDetail = () => search.Forget(connId)
                };
                try { await search.IndexBigQueryAsync(new ObjectIndexArgs(connId, Guid.NewGuid().ToString(), AllProjects: false), source, CancellationToken.None); }
                catch (RequestException ex) when (ex.Code == "CANCELLED") { }
                await search.Store.Idle();
                check(search.PendingPass2Count == 0 && search.BuildCoordinator.PendingPass2Bytes == 0 && search.Store.QueuedWriteBytes == 0,
                    $"Forget() racing BigQuery pass-1/pass-2 transition leaves zero pendingPass2 entries or bytes (pending={search.PendingPass2Count}, bytes={search.BuildCoordinator.PendingPass2Bytes})");
            }

            // Reg #5: DatabaseReader and BigQueryReader NeededBytes include pooledTaken and cutoff floors so DueOnUse withholds at 0 freed bytes and grants once room grows.
            {
                // 5a. SQL Server DatabaseReader hitting NamesReserveBytes with pooled definition text.
                var start = new DateTime(2026, 11, 29, 10, 0, 0, DateTimeKind.Utc);
                var now = start;
                var limits = new ObjectIndexLimits { MemoryBytes = 100_000, NamesReserveBytes = 25_000 };
                using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost(), limits) { UtcNow = () => now };
                // Fill budget so Free = 25_400 (just above NamesReserveBytes = 25_000, well above HeldBack+Pending = 15_625).
                const long heldElsewhere = 74_600;
                search.Budget.Force(heldElsewhere);
                var ds = new DataSet();
                var tObj = ds.Tables.Add("obj");
                tObj.Columns.Add("id", typeof(int)); tObj.Columns.Add("schema", typeof(string)); tObj.Columns.Add("name", typeof(string));
                tObj.Columns.Add("type", typeof(string)); tObj.Columns.Add("modified", typeof(DateTime)); tObj.Columns.Add("parent", typeof(int));
                tObj.Columns.Add("system", typeof(bool)); tObj.Columns.Add("variant", typeof(byte)); tObj.Columns.Add("current", typeof(int));
                tObj.Rows.Add(1, "dbo", "BigProc", "P", start, 0, false, (byte)0, DBNull.Value);
                ds.Tables.Add("types");
                ds.Tables.Add("named");
                ds.Tables.Add("triggers");
                ds.Tables.Add("guides");
                var tDef = ds.Tables.Add("defs");
                tDef.Columns.Add("id", typeof(int)); tDef.Columns.Add("text", typeof(char[]));
                // 1,200-char definition (~2,500 B in StringPool) crosses NamesReserveBytes (25_000) while Free is ~25_100 -> leftOut = 1.
                tDef.Rows.Add(1, ("CREATE PROCEDURE dbo.BigProc AS SELECT '" + new string('A', 1200) + "'").ToCharArray());
                ds.Tables.Add("cs");

                var reader = new DatabaseReader("CutSqlDb", limits, search.Pool);
                DatabaseIndex cutRead;
                await using (var dr = ds.CreateDataReader())
                    cutRead = (await reader.ReadAsync(dr, definitions: true, CancellationToken.None, children: false))!;
                var connId = Guid.NewGuid().ToString();
                search.Held(connId).Put(cutRead);
                var roomAtCut = search.BuildCoordinator.AvailableRoomForRetry(cutRead.Bytes, limits.NamesReserveBytes);
                // Seed freshness clock at t = start (as a real build's CheckedLocked does when holding the unit).
                search.Budget.Release(heldElsewhere);
                _ = search.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "BigProc", In: "names"), CancellationToken.None);
                search.Budget.Force(heldElsewhere);
                // Advance past 15 min without freeing any memory -> due mark must be withheld!
                now = start.AddMinutes(20);
                _ = search.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "BigProc", In: "names"), CancellationToken.None);
                var withheldAtZeroFreed = search.DueOf(connId).Count == 0;
                // Now free memory past the deficit and re-search -> due mark granted immediately!
                search.Budget.Release(heldElsewhere);
                var roomAfterFree = search.BuildCoordinator.AvailableRoomForRetry(cutRead.Bytes, limits.NamesReserveBytes);
                _ = search.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "BigProc", In: "names"), CancellationToken.None);
                var grantedAfterFree = search.DueOf(connId).Contains("CutSqlDb");
                check(cutRead.LeftOut == 1 && cutRead.NeededBytes > roomAtCut && roomAfterFree > cutRead.NeededBytes && withheldAtZeroFreed && grantedAfterFree,
                    $"DatabaseReader NeededBytes includes pooledTaken & NamesReserveBytes cutoff (need={cutRead.NeededBytes}, roomAtCut={roomAtCut}, withheld={withheldAtZeroFreed}, granted={grantedAfterFree})");

                // 5b. BigQueryReader hitting detailsFloor with pooled definition text.
                search.Budget.Force(60_000);
                var detailsFloor = search.Budget.Free - 400; // leaves room for the view's name, not its incompressible definition
                var bqRng = new Random(123);
                var bqRaw = new byte[1200];
                bqRng.NextBytes(bqRaw);
                var bqEntry = new BigQueryEntry("bqView", "bqViews", null, "v_big", 1_700_000_000_000L, null,
                    Detail: new BigQueryDetail(null, null, "SELECT '" + Convert.ToHexString(bqRaw) + "'", []));
                var bqReader = new BigQueryReader(limits, search.Pool, credit: null, namesFloor: 10_000, detailsFloor: detailsFloor);
                var bqRead = bqReader.Read("p5", "ds5", [bqEntry], children: true, definitions: true)!;
                var bqRoomAtCut = search.BuildCoordinator.AvailableRoomForRetry(bqRead.Bytes, detailsFloor);
                search.Budget.Release(60_000);
                var bqRoomAfterFree = search.BuildCoordinator.AvailableRoomForRetry(bqRead.Bytes, detailsFloor);
                search.Held(connId).Abandon(bqRead);
                check(bqRead.LeftOut == 1 && bqRead.NeededBytes > bqRoomAtCut && bqRoomAfterFree > bqRead.NeededBytes,
                    $"BigQueryReader NeededBytes includes pooledTaken & detailsFloor cutoff (need={bqRead.NeededBytes}, roomAtCut={bqRoomAtCut}, roomAfterFree={bqRoomAfterFree})");
            }

            // Reg #6: CheckDatabaseAsync (SQL freshness selective re-read) acquires IndexBuildLease BEFORE OpenAsync and waits at WriteQueueCap.
            {
                var limits = new ObjectIndexLimits { MemoryBytes = 200_000, NamesReserveBytes = 25_000 };
                var probeHost = new ProbeOpenHost();
                using var search = new ObjectSearchService(probeHost, limits);
                search.Store.Configure(StoreConfig(Path.Combine(folder, "r6"), limitMiB: 128));
                await search.Store.WaitAsync(CancellationToken.None);
                var connId = Guid.NewGuid().ToString();
                var syncBytes = new SqlSync(true, true, 1, DateTime.UtcNow.Ticks, Guid.NewGuid(), 1, new byte[SqlSync.DigestBytes], 0, new byte[SqlSync.DigestBytes]).ToBytes();
                var held = new DatabaseIndex("CheckDb", ObjectTable.Of([new IndexedObject("table", "tables", "dbo", "T1")]), 1024, 0, 0) { Sync = syncBytes };
                search.Held(connId).Put(held);

                // Block store writer with a save exceeding WriteQueueCap (21,875) so CheckDatabaseAsync must wait BEFORE OpenAsync.
                var saveStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                var releaseSave = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                search.Store.Saving = _ => { saveStarted.TrySetResult(); releaseSave.Task.GetAwaiter().GetResult(); };
                var bigRead = new DatabaseIndex("Blocker", ObjectTable.Of([new IndexedObject("table", "tables", "dbo", "B")]), 1024, 0, 0)
                {
                    Number = search.Store.Db.Counter.Next(),
                    QueueBytes = limits.Shares.WriteQueueCap + 4096
                };
                search.Store.Save(IndexStoreScope.SqlServer("SRV-R6", "sid:r6")!, IndexUnitKind.Database, bigRead);
                await saveStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));

                var activeAtOpen = -1;
                var openCalled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                probeHost.OnOpen = () =>
                {
                    activeAtOpen = search.BuildCoordinator.ActiveReaders;
                    openCalled.TrySetResult();
                    throw new InvalidOperationException("stop-after-open-probe");
                };
                var checkTask = search.CheckHeldDatabaseForTestsAsync(connId, "CheckDb", CancellationToken.None);
                await Task.Yield();
                await Task.Delay(30);
                var waitedBeforeOpen = !openCalled.Task.IsCompleted;
                releaseSave.TrySetResult();
                await openCalled.Task.WaitAsync(TimeSpan.FromSeconds(5));
                var uncheckedOutcome = await checkTask;
                search.Store.Saving = null;
                await search.Store.Idle();
                check(waitedBeforeOpen && activeAtOpen == 1 && uncheckedOutcome && search.BuildCoordinator.ActiveReaders == 0,
                    $"CheckDatabaseAsync acquires IndexBuildLease before OpenAsync and waits at WriteQueueCap (waited={waitedBeforeOpen}, activeAtOpen={activeAtOpen}, released={search.BuildCoordinator.ActiveReaders == 0})");
            }

            // Reg #8: TrackPendingPass2Locked decrements dequeuedBytes per iteration and stops once remaining pending bytes drop below WriteQueueCap.
            {
                // MemoryBytes = 200_000 -> NetBuildAllowance = 43_750, WriteQueueCap = 21_875.
                var limits = new ObjectIndexLimits { MemoryBytes = 200_000, NamesReserveBytes = 25_000 };
                using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost(), limits);
                search.Store.Configure(StoreConfig(Path.Combine(folder, "r8"), limitMiB: 128));
                await search.Store.WaitAsync(CancellationToken.None);
                var scope1 = IndexStoreScope.BigQuery("bigquery:r8a@example.com")!;
                var scope2 = IndexStoreScope.BigQuery("bigquery:r8b@example.com")!;
                var c1 = Guid.NewGuid().ToString();
                var c2 = Guid.NewGuid().ToString();
                // Pause store writer so QueuedWriteBytes stays pinned until we inspect.
                var paused = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                search.Store.Saving = _ => { paused.TrySetResult(); release.Task.GetAwaiter().GetResult(); };
                // Add 2 datasets on scope1 (8,000 B each = 16,000 B) and 2 datasets on scope2 (4,000 B each -> hits 24,000 >= 21,875).
                // Only scope1's 16,000 B batch should be dequeued, leaving scope2's 8,000 B (< 21,875) still in pendingPass2!
                // Wait: scope1's batch is enqueued into Store.QueuedWriteBytes (16,000) AFTER releasing state.Gate, so during the loop
                // Store.QueuedWriteBytes is 0 and coordinator.PendingPass2Bytes - dequeuedBytes drops from 24,000 -> 8,000 < 21,875 -> loop stops!
                var r1 = MakeBqDataset("p8", "ds1", 1, search.Store); r1.QueueBytes = 8_000;
                var r2 = MakeBqDataset("p8", "ds2", 1, search.Store); r2.QueueBytes = 8_000;
                var r3 = MakeBqDataset("p8", "ds3", 1, search.Store); r3.QueueBytes = 4_000;
                var r4 = MakeBqDataset("p8", "ds4", 1, search.Store); r4.QueueBytes = 4_000;
                search.TrackPendingPass2ForTests(c1, scope1, r1, 8_000);
                search.TrackPendingPass2ForTests(c1, scope1, r2, 8_000);
                search.TrackPendingPass2ForTests(c2, scope2, r3, 4_000);
                search.TrackPendingPass2ForTests(c2, scope2, r4, 4_000);
                await paused.Task.WaitAsync(TimeSpan.FromSeconds(5));
                var remainingCount = search.PendingPass2Count;
                var remainingBytes = search.BuildCoordinator.PendingPass2Bytes;
                var queuedDuringFlush = search.Store.QueuedWriteBytes;
                release.TrySetResult();
                search.Store.Saving = null;
                await search.Store.Idle();
                check(remainingCount == 2 && remainingBytes == 8_000 && queuedDuringFlush >= 16_000,
                    $"TrackPendingPass2Locked stops flushing once remaining bytes drop below WriteQueueCap (remaining={remainingCount}, bytes={remainingBytes}, queued={queuedDuringFlush})");
            }

            // Reg #9: IndexUnitSummary.From decodes both 114-byte legacy v1 summaries (NeededBytes=0) and 122-byte summaries, rejecting invalid lengths/negatives.
            {
                var summary = new IndexUnitSummary
                {
                    Kind = IndexUnitKind.Database,
                    Provider = IndexProvider.SqlServer,
                    Flags = IndexUnitSummary.Flag.LeftOut,
                    ReadAt = new DateTime(2026, 11, 29, 10, 0, 0, DateTimeKind.Utc),
                    Objects = 10,
                    NamesEntries = 8,
                    ChildEntries = 2,
                    ForeignKeys = 0,
                    MemoryBytes = 5000,
                    NamesBytes = 1000,
                    KindMask = 1,
                    Blocks = [1, 2, 0, 0, 0],
                    RawBytes = [100, 200, 0, 0, 0],
                    NeededBytes = 123456L
                };
                var full = summary.ToBytes();
                var legacy = full[..IndexUnitSummary.LegacyBytes];
                var neg = (byte[])full.Clone();
                System.Buffers.Binary.BinaryPrimitives.WriteInt64LittleEndian(neg.AsSpan(IndexUnitSummary.LegacyBytes, 8), -1);
                var parsedFull = IndexUnitSummary.From(full);
                var parsedLegacy = IndexUnitSummary.From(legacy);
                check(full.Length == IndexUnitSummary.Bytes
                    && parsedFull is { NeededBytes: 123456L, Objects: 10, NamesEntries: 8 }
                    && parsedLegacy is { NeededBytes: 0, Objects: 10, NamesEntries: 8, Flags: IndexUnitSummary.Flag.LeftOut }
                    && IndexUnitSummary.From(neg) is null
                    && IndexUnitSummary.From(full[..(IndexUnitSummary.LegacyBytes - 1)]) is null
                    && IndexUnitSummary.From(full[..(IndexUnitSummary.Bytes - 1)]) is null,
                    $"IndexUnitSummary.From decodes 114-byte legacy and 122-byte current summaries and rejects negative/malformed payloads");
            }

            // Reg #10: Stale queued save dropped in Taken() completes tracker outside IndexStore.gate and BEFORE store.Idle() finishes.
            {
                using var store = new IndexStore();
                store.Configure(StoreConfig(Path.Combine(folder, "r10"), limitMiB: 128));
                await store.WaitAsync(CancellationToken.None);
                var scope = IndexStoreScope.BigQuery("bigquery:r10@example.com")!;
                // Seed a stale mark for p10/ds_stale first so Taken() will see staleMarks > StaleSeen once we flip StaleSeen.
                store.MarkStale(scope, "p10", "ds_stale");
                await store.Idle();
                var s0 = MakeBqDataset("p10", "ds_block", 1, store);
                var s1 = MakeBqDataset("p10", "ds_stale", 1, store);
                var s0Started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                var releaseS0 = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                store.Saving = _ => { s0Started.TrySetResult(); releaseS0.Task.GetAwaiter().GetResult(); };
                store.Save(scope, IndexUnitKind.Dataset, s0);
                await s0Started.Task.WaitAsync(TimeSpan.FromSeconds(5));
                var callbackRan = false;
                var queuedInsideCallback = -1L;
                var noDeadlock = false;
                var idleBeforeCallback = true;
                Task? idleTask = null;
                store.Save(scope, IndexUnitKind.Dataset, s1, onComplete: () =>
                {
                    callbackRan = true;
                    queuedInsideCallback = store.QueuedWriteBytes;
                    idleBeforeCallback = idleTask?.IsCompleted ?? false;
                    // Calling QueuedReads on another thread acquires IndexStore.gate -> would deadlock if CompleteTrackers ran under gate.
                    noDeadlock = Task.Run(() => { _ = store.QueuedReads; return true; }).Wait(TimeSpan.FromSeconds(2));
                });
                // Make s1 stale after enqueue so it stays in pending until s0 finishes and Taken() drops s1 as the last item in Run().
                s1.StaleSeen = 0;
                idleTask = store.Idle();
                store.Saving = null;
                releaseS0.TrySetResult();
                await idleTask;
                check(callbackRan && queuedInsideCallback == 0 && !idleBeforeCallback && noDeadlock && store.QueuedWriteBytes == 0,
                    $"stale last queued save completes tracker outside IndexStore.gate before Idle() returns (ran={callbackRan}, queuedAtCb={queuedInsideCallback}, idleAtCb={idleBeforeCallback}, noDeadlock={noDeadlock})");
            }

            // Reg #11: Sibling active reader holding budget triggers largest-reader outgrowing instead of second reader fast-failing TOO_LARGE.
            {
                // MemoryBytes = 100_000 -> NetBuildAllowance = 21_875, HeldBack + Pending = 21_875.
                var limits = new ObjectIndexLimits { MemoryBytes = 100_000, NamesReserveBytes = 25_000 };
                var budget = new IndexBudget(limits.MemoryBytes);
                var coord = new IndexBuildCoordinator(budget, limits, () => 0, () => 0);
                // Occupy 58_000 elsewhere -> Budget.Free = 42_000 (20_125 above keepFree=21_875).
                budget.Force(58_000);
                using var leaseA = await coord.EnterNormalAsync(0, CancellationToken.None);
                using var leaseB = await coord.EnterNormalAsync(0, CancellationToken.None);
                var aOk = leaseA.TryChargeBudget(14_000);
                var bOk = leaseB.TryChargeBudget(5_000);
                // Budget.Free = 23_000 (1_125 above keepFree=21_875), activeBuildBytes = 19_000.
                // Reader B requests 4_000 -> Free - 4_000 < keepFree AND 19_000 + 4_000 > NetBuildAllowance (21_875).
                // Largest sibling (leaseA) MUST be marked Outgrown instead of leaseB silently returning false!
                var bThrew = false;
                try { _ = leaseB.TryChargeBudget(4_000); }
                catch (BuildOutgrownException) { bThrew = true; }
                var aOutgrown = leaseA.Outgrown && leaseA.OutgrownToken.IsCancellationRequested;
                budget.Release(58_000 + 14_000 + 5_000);
                check(aOk && bOk && aOutgrown && bThrew,
                    $"sibling normal reader holding budget triggers largest-reader outgrowing instead of silent TOO_LARGE (aOk={aOk}, bOk={bOk}, aOutgrown={aOutgrown}, bDeferred={bThrew})");
            }

            // Reg #12: EnterReadAloneAsync invokes getForcedBytes/getStubsBytes without holding coordinator.gate (no lock-order deadlock).
            {
                var limits = new ObjectIndexLimits { MemoryBytes = 512 * MiB };
                var budget = new IndexBudget(limits.MemoryBytes);
                IndexBuildCoordinator? coord = null;
                var reenteredFromOtherThread = false;
                coord = new IndexBuildCoordinator(
                    budget, limits, () => 0,
                    getForcedBytes: () =>
                    {
                        // Calling ReadAloneActive from another thread acquires coordinator.gate -> deadlocks if gate is held!
                        reenteredFromOtherThread = Task.Run(() => coord!.ReadAloneActive).Wait(TimeSpan.FromSeconds(2));
                        return 0;
                    },
                    getStubsBytes: () =>
                    {
                        reenteredFromOtherThread &= Task.Run(() => coord!.ActiveBuildBytes >= 0).Wait(TimeSpan.FromSeconds(2));
                        return 0;
                    });
                using var lease = await coord.EnterReadAloneAsync(0, CancellationToken.None);
                check(reenteredFromOtherThread && lease.ReadAlone && lease.ReadAloneBound > 0,
                    $"EnterReadAloneAsync reads forced/stubs bytes outside coordinator.gate (noDeadlock={reenteredFromOtherThread}, bound={lease.ReadAloneBound})");
            }

            // Reg #13: Queued DamageWork does not cause WriteBatch to skip a fresh pass-1 save for the same unit.
            {
                using var store = new IndexStore();
                store.Configure(StoreConfig(Path.Combine(folder, "r13"), limitMiB: 128));
                await store.WaitAsync(CancellationToken.None);
                var scope = IndexStoreScope.BigQuery("bigquery:r13@example.com")!;
                var initial = MakeBqDataset("p13", "ds_dmg", 1, store);
                store.Save(scope, IndexUnitKind.Dataset, initial);
                await store.Idle();
                var existingHeader = store.List(scope).Single();
                // Pause worker with an unrelated save, queue DamageWork for ds_dmg, then queue SaveBatch with fresh pass-1 ds_dmg.
                var blocker = MakeBqDataset("p13", "ds_block", 1, store);
                var paused = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                store.Saving = _ => { paused.TrySetResult(); release.Task.GetAwaiter().GetResult(); };
                store.Save(scope, IndexUnitKind.Dataset, blocker);
                await paused.Task.WaitAsync(TimeSpan.FromSeconds(5));
                store.QueueDamageForTests(existingHeader);
                var fresh = MakeBqDataset("p13", "ds_dmg", 3, store);
                store.SaveBatch(scope, [fresh]);
                store.Saving = null;
                release.TrySetResult();
                await store.Idle();
                var after = store.List(scope).FirstOrDefault(u => u.Dataset == "ds_dmg");
                check(after is not null && after.Summary.Objects == 4,
                    $"queued DamageWork does not cause WriteBatch to skip a fresh pass-1 save (objects={after?.Summary.Objects ?? -1})");
            }

            // Reg #14: IndexStoreSink.Held releases ReadAloneRelease even when KindOf(read) is null (e.g. BigQuery read without Dataset).
            {
                using var store = new IndexStore();
                store.Configure(StoreConfig(Path.Combine(folder, "r14"), limitMiB: 128));
                await store.WaitAsync(CancellationToken.None);
                var sink = store.Sink(IndexStoreScope.BigQuery("bigquery:r14@example.com"))!;
                var released = false;
                var noDataset = new DatabaseIndex("p14", ObjectTable.Of([new IndexedObject("table", "tables", "dbo", "X")]), 0, 0, 0)
                {
                    Dataset = null,
                    ReadAloneRelease = () => released = true
                };
                sink.Held(noDataset);
                check(released, "IndexStoreSink.Held invokes ReadAloneRelease even when KindOf(read) is null");
            }

            // Reg #15: BigQueryReader.Read does not throw BuildOutgrownException on duplicated text slot charge.
            {
                var limits = new ObjectIndexLimits { MemoryBytes = 200_000, NamesReserveBytes = 25_000 };
                var budget = new IndexBudget(limits.MemoryBytes);
                var pool = new StringPool(budget);
                var coord = new IndexBuildCoordinator(budget, limits, () => 0, () => 0);
                using var lease = await coord.EnterNormalAsync(0, CancellationToken.None);
                // Construct a dataset where a column's type text equals a view's definition text (and no object name),
                // triggering objects.Duplicated.Count > 0 at the end of BigQueryReader.Read!
                const string dupText = "DUPLICATED_TYPE_AND_DEF";
                var entries = new List<BigQueryEntry>
                {
                    new("bqTable", "bqTables", null, "t1", 1_700_000_000_000L, null,
                        Detail: new BigQueryDetail(null, null, null, [new BigQueryColumn("c1", false, dupText, true, null)])),
                    new("bqView", "bqViews", null, "v1", 1_700_000_000_000L, null,
                        Detail: new BigQueryDetail(null, null, dupText, []))
                };
                // First measure how much the dataset takes without duplicated slots hitting allowance; then fill allowance right up to just before the final duplicated slot.
                var probeReader = new BigQueryReader(limits, pool, null);
                var probe = probeReader.Read("p15", "ds15", entries, children: true, definitions: true)!;
                var exactCost = budget.Used;
                pool.Release(probe.Table.Texts);
                budget.Release(probe.Bytes);
                // Consume NetBuildAllowance so only (exactCost - 1) bytes remain -> final duplicated slot (SlotBytes) exceeds NetBuildAllowance!
                var fill = Math.Max(0, limits.Shares.NetBuildAllowance - Math.Max(1, exactCost - 1));
                var filled = lease.TryChargeBudget(fill);
                var threwOutgrown = false;
                DatabaseIndex? read = null;
                try
                {
                    var bqReader = new BigQueryReader(limits, pool, null, lease: lease);
                    read = bqReader.Read("p15", "ds15", entries, children: true, definitions: true);
                }
                catch (BuildOutgrownException) { threwOutgrown = true; }
                if (read is not null) { pool.Release(read.Table.Texts); budget.Release(read.Bytes); }
                budget.Release(fill);
                check(filled && !threwOutgrown && read is not null,
                    $"BigQueryReader.Read forces duplicated text slot without throwing BuildOutgrownException (threw={threwOutgrown}, read={read is not null})");
            }

            // Reg #16: DatabaseReader.Seed TOO_LARGE records non-zero NeededBytes (propagated by ReloadAsync), and Abandon on BuildOutgrownException releases all bytes.
            {
                var limits = new ObjectIndexLimits { MemoryBytes = 100_000, NamesReserveBytes = 25_000 };
                var budget = new IndexBudget(limits.MemoryBytes);
                var pool = new StringPool(budget);
                var coord = new IndexBuildCoordinator(budget, limits, () => 0, () => 0);
                var table = ObjectTable.Of([
                    new IndexedObject("table", "tables", "dbo", "Orders"),
                    new IndexedObject("column", "columns", null, "OrderId", "table", "dbo", "Orders", ParentFolder: "tables")
                ]);
                var savedRead = new DatabaseIndex("ReloadDb", table, 1024, 0, 0);
                var listing = SqlListing.View(SqlListing.ToBytes([new SqlListingRow(1, 0, 100, 1, 0)])!, 2)!.Value;
                // Fill budget so Seed's TryChargeTemp fails TOO_LARGE -> reader.NeededBytes > 0 and budget returns to exact prior usage.
                budget.Force(limits.MemoryBytes - 16);
                var reader = new DatabaseReader("ReloadDb", limits, pool);
                var seeded = reader.Seed(savedRead, listing, _ => true);
                var need = reader.NeededBytes;
                budget.Release(limits.MemoryBytes - 16);
                check(!seeded && need > 0 && budget.Used == 0,
                    $"DatabaseReader.Seed TOO_LARGE records non-zero NeededBytes and releases all charges (seeded={seeded}, need={need}, used={budget.Used})");
            }
        }
        finally
        {
            TryDeleteFolder(folder);
        }
    }

    private static async Task Round2RegressionChecksAsync(Action<bool, string> check)
    {
        var folder = Path.Combine(Path.GetTempPath(), "varia-t2-r2-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(folder);
        try
        {
            // R2-1 (Critical #1): Strict global wait order coordinator -> total prevents AB-BA deadlock between CheckDatabaseAsync and ReadOnceAsync (Limits.Total = 2),
            // and outgrown cancellation wakes total.WaitAsync with BuildOutgrownException.
            {
                var limits = new ObjectIndexLimits { Total = 2, MemoryBytes = 512 * MiB };
                var host = new AsyncProbeOpenHost();
                using var search = new ObjectSearchService(host, limits);
                var cA = Guid.NewGuid().ToString();
                var cB = Guid.NewGuid().ToString();
                var cC = Guid.NewGuid().ToString();
                var syncBytes = new SqlSync(true, true, 1, DateTime.UtcNow.Ticks, Guid.NewGuid(), 1, new byte[SqlSync.DigestBytes], 0, new byte[SqlSync.DigestBytes]).ToBytes();
                search.Held(cA).Put(new DatabaseIndex("DbA", ObjectTable.Of([new IndexedObject("table", "tables", "dbo", "T1")]), 1024, 0, 0) { Sync = syncBytes });

                // Hold both global `total` slots with 2 normal ReadOnceAsync calls paused in OpenAsync.
                var openedCount = 0;
                var twoOpened = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                var releaseNormal = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                host.OnOpenAsync = async ct =>
                {
                    if (Interlocked.Increment(ref openedCount) <= 2)
                    {
                        if (Volatile.Read(ref openedCount) == 2) twoOpened.TrySetResult();
                        await releaseNormal.Task.WaitAsync(ct);
                    }
                    throw new InvalidOperationException("probe-stop");
                };
                var n1 = search.ReadOnceForTestsAsync(cB, "DbN1", CancellationToken.None, readAlone: false);
                var n2 = search.ReadOnceForTestsAsync(cC, "DbN2", CancellationToken.None, readAlone: false);
                await twoOpened.Task.WaitAsync(TimeSpan.FromSeconds(5));

                // Now start CheckHeldDatabaseForTestsAsync(readAlone: true) -> acquires sole readAlone slot, waits on total.
                var checkRA = search.CheckHeldDatabaseForTestsAsync(cA, "DbA", CancellationToken.None, readAlone: true);
                var deadline = Stopwatch.StartNew();
                while (!search.BuildCoordinator.ReadAloneActive && deadline.Elapsed < TimeSpan.FromSeconds(5))
                    await Task.Delay(5);
                var checkHeldReadAlone = search.BuildCoordinator.ReadAloneActive;
                // Concurrently start 2 ReadOnceAsync(readAlone: true) calls -> must wait on coordinator BEFORE total (no AB-BA deadlock).
                var ra1 = search.ReadOnceForTestsAsync(cB, "DbRA1", CancellationToken.None, readAlone: true);
                var ra2 = search.ReadOnceForTestsAsync(cC, "DbRA2", CancellationToken.None, readAlone: true);
                await Task.Delay(20);
                // Release the 2 normal reads: all 5 operations must finish cleanly without deadlock!
                releaseNormal.TrySetResult();
                static async Task IgnoreProbeStop(Task t)
                {
                    try { await t; }
                    catch (InvalidOperationException ex) when (ex.Message == "probe-stop") { }
                }
                await Task.WhenAll(IgnoreProbeStop(n1), IgnoreProbeStop(n2), IgnoreProbeStop(checkRA), IgnoreProbeStop(ra1), IgnoreProbeStop(ra2)).WaitAsync(TimeSpan.FromSeconds(5));
                check(checkHeldReadAlone && !search.BuildCoordinator.ReadAloneActive && search.BuildCoordinator.ActiveReaders == 0,
                    $"coordinator -> total wait order prevents AB-BA deadlock between CheckDatabaseAsync and ReadOnceAsync (readAloneAcquired={checkHeldReadAlone})");
            }

            // R2-2 (High #2): BigQuery DetailAsync outgrowing while waiting in admission.EnterAsync throws BuildOutgrownException
            // (defers to read-alone) rather than aborting the entire build as CANCELLED.
            {
                // MemoryBytes = 100_000 -> NetBuildAllowance = 21_875; DetailAdmissionPermits = 2 -> ds1 (2 tables) fills admission so ds2 waits in admission.EnterAsync!
                var limits = new ObjectIndexLimits { MemoryBytes = 100_000, NamesReserveBytes = 25_000 };
                using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost(), limits)
                {
                    DetailAdmissionPermits = 2
                };
                var ds1InDetail = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                var releaseDs1 = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                var source = new AdmissionOutgrowBigQuerySource("pr22", ds1InDetail, releaseDs1);
                var connId = Guid.NewGuid().ToString();
                var buildTask = search.IndexBigQueryAsync(new ObjectIndexArgs(connId, Guid.NewGuid().ToString(), AllProjects: false), source, CancellationToken.None);
                await ds1InDetail.Task.WaitAsync(TimeSpan.FromSeconds(5));
                // Wait until both ds1 and ds2 have entered DetailAsync (2 active readers, ds2 parked inside admission.EnterAsync).
                var wait = Stopwatch.StartNew();
                while (search.BuildCoordinator.ActiveReaders < 2 && wait.Elapsed < TimeSpan.FromSeconds(5))
                    await Task.Delay(5);
                await Task.Delay(20);
                // Have a third normal lease at 0 bytes push past NetBuildAllowance via bulk bytes so LargestReaderLocked()
                // picks the earlier 0-byte readers (ds1 and ds2 parked in admission.EnterAsync) rather than pusher itself!
                var bulkFill = limits.Shares.NetBuildAllowance;
                using (var pusher = await search.BuildCoordinator.EnterNormalAsync(0, CancellationToken.None))
                {
                    var bulkCharged = search.BuildCoordinator.TryChargeBulk(bulkFill);
                    try { _ = pusher.TryChargeBudget(1); }
                    catch (BuildOutgrownException) { }
                    finally { if (bulkCharged) search.BuildCoordinator.ReleaseBulk(bulkFill); }
                }
                releaseDs1.TrySetResult();
                var result = await buildTask.WaitAsync(TimeSpan.FromSeconds(10));
                check(result.Status.State == "ready" && search.BuildCoordinator.ReadAloneCount >= 1 && search.HeldOf(connId).Count == 2,
                    $"BigQuery DetailAsync outgrowing in admission.EnterAsync defers to read-alone instead of aborting build (state={result.Status.State}, readAlone={search.BuildCoordinator.ReadAloneCount}, held={search.HeldOf(connId).Count})");
            }

            // R2-3 (High #3): NeededBytes does not permanently lock out units <= Limit / 2, includes adopted, and handles > Limit / 2 fast-fail cleanly.
            {
                // 3a. SQL Server 512 MiB: 200 MiB DB1 + 185 MiB DB2 -> Free = 127 MiB < NamesReserve (128 MiB), missing 1 MiB def.
                var start = new DateTime(2026, 11, 29, 10, 0, 0, DateTimeKind.Utc);
                var now = start;
                var limits = new ObjectIndexLimits { MemoryBytes = 512 * MiB };
                using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost(), limits) { UtcNow = () => now };
                var c1 = Guid.NewGuid().ToString();
                // Simulate DB1 holding 200 MiB structural bytes, leftOut = 1 needing 1 MiB -> NeededBytes = 201 MiB.
                var db1 = new DatabaseIndex("Db200", ObjectTable.Of([new IndexedObject("table", "tables", "dbo", "Orders200")]), 200 * MiB, 0, 1, readAt: start)
                {
                    DefinitionsLeftOut = true,
                    LeftOut = 1,
                    NeededBytes = 201 * MiB
                };
                search.Budget.Force(200 * MiB);
                search.Held(c1).Put(db1);
                // Seed freshness clock while DB2 is absent (Free = 312 MiB).
                _ = search.Search(new ObjectSearchArgs(c1, Guid.NewGuid().ToString(), "Orders200", In: "names"), CancellationToken.None);
                // Now DB2 takes 185 MiB -> Free = 127 MiB (< NamesReserve 128 MiB).
                search.Budget.Force(185 * MiB);
                now = start.AddMinutes(20);
                _ = search.Search(new ObjectSearchArgs(c1, Guid.NewGuid().ToString(), "Orders200", In: "names"), CancellationToken.None);
                var withheldAt127 = search.DueOf(c1).Count == 0;
                // Now DB2 disconnects (frees 185 MiB -> Free = 312 MiB) -> DB1 MUST receive due mark at 512 MiB (no permanent lockout!).
                search.Budget.Release(185 * MiB);
                _ = search.Search(new ObjectSearchArgs(c1, Guid.NewGuid().ToString(), "Orders200", In: "names"), CancellationToken.None);
                var grantedAt312 = search.DueOf(c1).Contains("Db200");
                search.Budget.Release(200 * MiB);
                check(withheldAt127 && grantedAt312,
                    $"SQL Server 200 MiB cut DB at 512 MiB is withheld at 127 MiB free and granted once DB2 frees memory (withheld={withheldAt127}, granted={grantedAt312})");

                // 3b. BigQuery 512 MiB discovered dataset (detailsFloor = 256 MiB): 70 MiB dataset cut at Free = 256 MiB -> NeededBytes = 71 MiB -> granted when 2 MiB freed!
                var cBq = Guid.NewGuid().ToString();
                var bqLimits = new ObjectIndexLimits { MemoryBytes = 512 * MiB };
                var bqBudget = new IndexBudget(bqLimits.MemoryBytes);
                var bqCoord = new IndexBuildCoordinator(bqBudget, bqLimits, () => 0, () => 0);
                var discoveredFloor = bqLimits.BigQueryDetailsFloor(discovered: true, holds: false); // 256 MiB
                bqBudget.Force(256 * MiB); // Free = 256 MiB
                var room0 = bqCoord.AvailableRoomForRetry(70 * MiB, discoveredFloor); // 70 MiB <= 71 MiB
                bqBudget.Release(2 * MiB); // Free = 258 MiB
                var room2 = bqCoord.AvailableRoomForRetry(70 * MiB, discoveredFloor); // 72 MiB > 71 MiB
                bqBudget.Release(254 * MiB);
                check(discoveredFloor == 256 * MiB && room0 == 70 * MiB && room2 == 72 * MiB,
                    $"BigQuery 70 MiB discovered dataset at 512 MiB is not locked out above Limit/2 (floor={discoveredFloor}, room0={room0}, room2={room2})");

                // 3c. BigQuery fast-fail (> Limit / 2 on empty budget) records exact minNameBytes (not inflated by roomNow).
                var ffLimits = new ObjectIndexLimits { MemoryBytes = 100_000, NamesReserveBytes = 25_000 };
                var ffBudget = new IndexBudget(ffLimits.MemoryBytes);
                var ffPool = new StringPool(ffBudget);
                var ffCoord = new IndexBuildCoordinator(ffBudget, ffLimits, () => 0, () => 0);
                using var ffLease = await ffCoord.EnterNormalAsync(0, CancellationToken.None);
                // Compute exact table count so minNameBytes is ~55,000 (> Limit / 2 = 50,000, < empty Free - namesFloor = 62,500)!
                var ffCount = (int)(55_000 / (IndexMemory.RecordBytes + BigQueryFacts.SlotBytes)) + 1;
                var ffEntries = Enumerable.Range(0, ffCount).Select(i => new BigQueryEntry("bqTable", "bqTables", null, "t" + i, 1, null)).ToList();
                var ffReader = new BigQueryReader(ffLimits, ffPool, null, namesFloor: ffLimits.BigQueryNamesFloorBytes, detailsFloor: ffLimits.BigQueryDetailsFloorBytes, lease: ffLease);
                var ffRead = ffReader.Read("pff", "dsff", ffEntries, children: false, definitions: false);
                var ffNeed = ffReader.NeededBytes;
                var withheldAt100k = ffCoord.AvailableRoomForRetry(0, ffLimits.BigQueryNamesFloorBytes) <= ffNeed;
                // Raise limit to 200,000 (Limit / 2 = 100,000, namesFloor = 75,000 -> Free - namesFloor = 125,000 -> min(100,000, 125,000) = 100,000 > ffNeed 56,184)!
                ffLimits.MemoryBytes = 200_000;
                ffLimits.NamesReserveBytes = 50_000;
                ffBudget.Limit = 200_000;
                var grantedAt200k = ffCoord.AvailableRoomForRetry(0, ffLimits.BigQueryNamesFloorBytes) > ffNeed;
                check(ffRead is null && ffNeed > 50_000 && ffNeed < 60_000 && withheldAt100k && grantedAt200k,
                    $"BigQuery > Limit/2 fast-fail records exact minNameBytes without roomNow inflation (need={ffNeed}, withheld100k={withheldAt100k}, granted200k={grantedAt200k})");

                // 3d. DatabaseReader.RecordFailureNeed includes adopted bytes (ReloadAsync TOO_LARGE with adopted > 0).
                var adLimits = new ObjectIndexLimits { MemoryBytes = 100_000, NamesReserveBytes = 25_000 };
                var adBudget = new IndexBudget(adLimits.MemoryBytes);
                var adPool = new StringPool(adBudget);
                var adCoord = new IndexBuildCoordinator(adBudget, adLimits, () => 0, () => 0);
                const long adoptedBytes = 30_000;
                const long otherBytes = 47_500;
                adBudget.Force(adoptedBytes + otherBytes); // Free = 22_500 (just above buildFloor = 21_875)
                using var adLease = await adCoord.EnterNormalAsync(0, CancellationToken.None);
                var adReader = new DatabaseReader("AdoptDb", adLimits, adPool, credit: null, lease: adLease);
                adReader.Adopt(adoptedBytes);
                var adTable = ObjectTable.Of([new IndexedObject("table", "tables", "dbo", "T1")]);
                var adSaved = new DatabaseIndex("AdoptDb", adTable, adoptedBytes, 0, 0);
                // Large listing triggers Seed TryChargeTemp > Free - buildFloor (with 0 remaining free room), failing TOO_LARGE!
                var manyRows = Enumerable.Range(1, 500).Select(id => new SqlListingRow(id, 0, 100, 1, 0)).ToList();
                var adListing = SqlListing.View(SqlListing.ToBytes(manyRows)!, 1)!.Value;
                var adSeeded = adReader.Seed(adSaved, adListing, _ => true);
                var adNeed = adReader.NeededBytes; // After Abandon(), adoptedBytes (30,000) returned to budget -> Free = 52_500 -> AvailableRoomForRetry(0, 0) = 30_625
                var roomAfterAbandon = adCoord.AvailableRoomForRetry(0, 0);
                adBudget.Release(otherBytes);
                check(!adSeeded && adNeed > roomAfterAbandon && adBudget.Used == 0,
                    $"DatabaseReader.RecordFailureNeed includes adopted bytes so retry stays withheld at 0 freed bytes (need={adNeed}, roomAfterAbandon={roomAfterAbandon})");
            }

            // R2-4 (Medium #4): Abandoning kept + reader.Abandon() + lease.ReleaseBytes() leaves 0 zombie lease bytes and 0 budget leak.
            {
                var limits = new ObjectIndexLimits { MemoryBytes = 200_000, NamesReserveBytes = 25_000 };
                var budget = new IndexBudget(limits.MemoryBytes);
                var pool = new StringPool(budget);
                var coord = new IndexBuildCoordinator(budget, limits, () => 0, () => 0);
                var connIndex = new ConnectionIndex(budget, pool: pool);
                using var lease = await coord.EnterNormalAsync(0, CancellationToken.None);
                var reader = new DatabaseReader("KeptDb", limits, pool, credit: null, lease: lease);
                budget.Force(2000);
                reader.Adopt(2000);
                var ds = new DataSet();
                var tObj = ds.Tables.Add("obj");
                tObj.Columns.Add("id", typeof(int)); tObj.Columns.Add("schema", typeof(string)); tObj.Columns.Add("name", typeof(string));
                tObj.Columns.Add("type", typeof(string)); tObj.Columns.Add("modified", typeof(DateTime)); tObj.Columns.Add("parent", typeof(int));
                tObj.Columns.Add("system", typeof(bool)); tObj.Columns.Add("variant", typeof(byte)); tObj.Columns.Add("current", typeof(int));
                tObj.Rows.Add(1, "dbo", "TblKept", "U", DateTime.UtcNow, 0, false, (byte)0, DBNull.Value);
                ds.Tables.Add("types"); ds.Tables.Add("named"); ds.Tables.Add("triggers"); ds.Tables.Add("guides"); ds.Tables.Add("defs"); ds.Tables.Add("cs");
                DatabaseIndex kept;
                await using (var dr = ds.CreateDataReader())
                    kept = (await reader.ReadAsync(dr, definitions: false, CancellationToken.None, children: false))!;
                // Simulate AbandonKeptAndLease after close failure: kept abandoned, leftover adopted released by reader.Abandon(), lease cleared.
                connIndex.Abandon(kept);
                reader.Abandon();
                if (lease.ChargedBytes > 0) lease.ReleaseBytes(lease.ChargedBytes);
                connIndex.Dispose();
                check(budget.Used == 0 && lease.ChargedBytes == 0 && coord.ActiveBuildBytes == 0,
                    $"AbandonKeptAndLease releases kept, leftover adopted, and lease.ChargedBytes cleanly (used={budget.Used}, lease={lease.ChargedBytes}, active={coord.ActiveBuildBytes})");
            }

            // R2-5 (Low #5): DatabaseReader.Merge.TryGetKept does not match unused tail padding when object_id == int.MaxValue.
            {
                var limits = new ObjectIndexLimits { MemoryBytes = 512 * MiB };
                var budget = new IndexBudget(limits.MemoryBytes);
                var pool = new StringPool(budget);
                var savedTable = ObjectTable.Of([
                    new IndexedObject("table", "tables", "dbo", "ParentDropped"),
                    new IndexedObject("column", "columns", null, "OrphanCol", "table", "dbo", "ParentDropped", ParentFolder: "tables"),
                    new IndexedObject("table", "tables", "dbo", "KeptTable")
                ]);
                var savedRead = new DatabaseIndex("MaxIdDb", savedTable, 1024, 0, 0);
                // Listing has ParentDropped (id=1, entry=0), OrphanCol (id=2, parent=1, entry=1), KeptTable (id=3, entry=2).
                // keeps(1)=false, keeps(2)=true (kept child whose parent wasn't kept -> keptAt=1 < keptCount=2!), keeps(3)=true!
                var listing = SqlListing.View(SqlListing.ToBytes([
                    new SqlListingRow(1, 0, 100, 1, 0),
                    new SqlListingRow(2, 1, 100, 2, 1),
                    new SqlListingRow(3, 0, 100, 3, 2)
                ])!, 3)!.Value;
                var reader = new DatabaseReader("MaxIdDb", limits, pool);
                var seeded = reader.Seed(savedRead, listing, id => id is 2 or 3);
                // Now read a batch containing a child referencing owner = int.MaxValue (and a definition for id = int.MaxValue).
                var ds = new DataSet();
                var tObj = ds.Tables.Add("obj");
                tObj.Columns.Add("id", typeof(int)); tObj.Columns.Add("schema", typeof(string)); tObj.Columns.Add("name", typeof(string));
                tObj.Columns.Add("type", typeof(string)); tObj.Columns.Add("modified", typeof(DateTime)); tObj.Columns.Add("parent", typeof(int));
                tObj.Columns.Add("system", typeof(bool)); tObj.Columns.Add("variant", typeof(byte)); tObj.Columns.Add("current", typeof(int));
                tObj.Rows.Add(10, "dbo", "TR_Max", "TR", DateTime.UtcNow, int.MaxValue, false, (byte)0, DBNull.Value);
                ds.Tables.Add("types"); ds.Tables.Add("named"); ds.Tables.Add("triggers"); ds.Tables.Add("guides");
                var tDef = ds.Tables.Add("defs");
                tDef.Columns.Add("id", typeof(int)); tDef.Columns.Add("text", typeof(char[]));
                tDef.Rows.Add(int.MaxValue, "CREATE PROC p AS SELECT 1".ToCharArray());
                ds.Tables.Add("cs");
                DatabaseIndex? merged;
                await using (var dr = ds.CreateDataReader())
                    merged = await reader.ReadAsync(dr, definitions: true, CancellationToken.None, children: false);
                if (merged is not null) { pool.Release(merged.Table.Texts); budget.Release(merged.Bytes); }
                check(seeded && merged is not null,
                    $"DatabaseReader.Merge.TryGetKept ignores unused tail when looking up int.MaxValue (seeded={seeded}, merged={merged is not null})");
            }

            // R2-6 (Low #6): WriteBatch drains deferred replaced-generation blocks before alone retries run.
            {
                using var store = new IndexStore();
                store.Configure(StoreConfig(Path.Combine(folder, "r26"), limitMiB: 128));
                await store.WaitAsync(CancellationToken.None);
                var scope = IndexStoreScope.BigQuery("bigquery:r26@example.com")!;
                var limits = new ObjectIndexLimits();
                var budget = new IndexBudget(limits.MemoryBytes);
                var pool = new StringPool(budget);
                DatabaseIndex MakeRand(string dsName, int tables, int seed)
                {
                    var rng = new Random(seed);
                    var entries = Enumerable.Range(0, tables).Select(i =>
                    {
                        var b = new byte[24]; rng.NextBytes(b);
                        return new BigQueryEntry("bqTable", "bqTables", null, $"t_{i}_{Convert.ToHexString(b)}", 1_700_000_000_000L, null);
                    }).ToList();
                    var r = new BigQueryReader(limits, pool, null).Read("p26", dsName, entries, children: false, definitions: false)!;
                    r.Sync = new BigQuerySync(false, tables, 0, 0, "d-" + dsName + "-" + seed).ToBytes();
                    r.StaleSeen = store.Db.Counter.Next();
                    r.Number = store.Db.Counter.Next();
                    return r;
                }
                // Pre-save ds_rep gen 1 so replacing it defers gen 1's StoredBytes into pendingBytes.
                var repV1 = MakeRand("ds_rep", 80, 1);
                store.Save(scope, IndexUnitKind.Dataset, repV1);
                await store.Idle();
                var repSize = store.Status!.Bytes;

                var repV2 = MakeRand("ds_rep", 80, 2);
                var aloneDs = MakeRand("ds_alone", 80, 3);
                // Force aloneDs into `alone` via NamesBound (repV2 <= bound? Wait: make repV2 smaller or aloneDs > NamesBound only during batch?
                // Even cleaner: pre-save aloneDs gen 1 first, then set BuiltOnVersion = 999 on aloneDs so batch swap hits belt mismatch -> results[i]==0 -> alone!).
                store.Save(scope, IndexUnitKind.Dataset, MakeRand("ds_alone", 1, 4));
                await store.Idle();
                // Trigger belt mismatch for aloneDs by giving it an older BuiltOn version (version 0 when slot is at version 1).
                aloneDs.BuiltOnVersion = 0;
                // Set LimitForChecks = 2 * repSize + 600: fits repV2 + aloneDs ONLY once replaced repV1 + mismatched aloneDs flushed blocks are drained!
                // Wait: during batch encode, repV1 (repSize) + repV2 (repSize) + aloneDs (repSize) would exceed 2*repSize; so use 3*repSize - 200:
                // Actually set LimitForChecks = repSize * 3 + 1000 while batch encodes, or simpler: pre-save repV1 (repSize) and give aloneDs 20 tables (~1 KB)
                // so repV1 + repV2 + aloneDs_blocks fit batch, then in swap repV1 (repSize) is deferred AND aloneDs mismatches -> aloneDs_blocks deferred ->
                // DrainDeferred reclaims BOTH before alone retry!
                var aloneSmall = MakeRand("ds_alone", 20, 5);
                aloneSmall.BuiltOnVersion = 0;
                // Limit allows repV1 + repV2 + aloneSmall during batch, and once repV1 + aloneSmall's mismatched blocks are deferred,
                // LimitForChecks < repV2 + repV1 + aloneSmall_mismatched + aloneSmall_retry would fail without DrainDeferred!
                store.LimitForChecks = repSize * 2 + 2400;
                store.SaveBatch(scope, [repV2, aloneSmall]);
                await store.Idle();
                var listed = store.List(scope);
                var aloneSaved = listed.FirstOrDefault(u => u.Dataset == "ds_alone");
                check(aloneSaved is not null && aloneSaved.Summary.Objects == 21 && store.QueuedWriteBytes == 0,
                    $"WriteBatch drains deferred replaced/mismatched blocks before alone retries (aloneObjects={aloneSaved?.Summary.Objects ?? -1})");
            }

            // R2-7 (Low #7): IndexBuildLease.TryChargeBudget does NOT double-abandon a second sibling when TryGrowNormal already abandoned one.
            {
                var limits = new ObjectIndexLimits { MemoryBytes = 100_000, NamesReserveBytes = 25_000 };
                var budget = new IndexBudget(limits.MemoryBytes);
                var coord = new IndexBuildCoordinator(budget, limits, () => 0, () => 0);
                // keepFree = 21_875, NetBuildAllowance = 21_875. Force 59_000 elsewhere -> Free = 41_000.
                budget.Force(59_000);
                using var leaseA = await coord.EnterNormalAsync(0, CancellationToken.None);
                using var leaseC = await coord.EnterNormalAsync(0, CancellationToken.None);
                using var leaseB = await coord.EnterNormalAsync(0, CancellationToken.None);
                var okA = leaseA.TryChargeBudget(12_000);
                var okC = leaseC.TryChargeBudget(4_000);
                var okB = leaseB.TryChargeBudget(3_000);
                // Free = 22_000 (125 above keepFree=21_875), activeBuildBytes = 19_000.
                // B asks for 4_000 -> TryGrowNormal abandons ONLY A (largest, 12_000), Budget.TryTake fails because A hasn't unwound -> B must defer itself WITHOUT killing C!
                var bDeferred = false;
                try { _ = leaseB.TryChargeBudget(4_000); }
                catch (BuildOutgrownException) { bDeferred = true; }
                var aOut = leaseA.Outgrown;
                var cAlive = !leaseC.Outgrown && !leaseC.OutgrownToken.IsCancellationRequested;
                budget.Release(59_000 + 12_000 + 4_000 + 3_000);
                check(okA && okC && okB && aOut && bDeferred && cAlive,
                    $"TryChargeBudget does not double-abandon sibling C when TryGrowNormal already abandoned A (aOut={aOut}, bDef={bDeferred}, cAlive={cAlive})");
            }

            // R2-8 (Low #8): Hold removes stale pendingPass2 entry even on a non-pendingPass2 pass-1 replacement (details == null).
            {
                using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
                search.Store.Configure(StoreConfig(Path.Combine(folder, "r28"), limitMiB: 128));
                await search.Store.WaitAsync(CancellationToken.None);
                var connId = Guid.NewGuid().ToString();
                var scope = IndexStoreScope.BigQuery("bigquery:proj-r28@example.com")!;
                var stalePass1 = new DatabaseIndex("proj-r28", ObjectTable.Of([new IndexedObject("bqDataset", "", null, "ds_0000")]), 512, 0, 0)
                {
                    Dataset = "ds_0000",
                    PendingPass2 = true
                };
                search.TrackPendingPass2ForTests(connId, scope, stalePass1, 4096);
                var beforeCount = search.PendingPass2Count;
                // Scoped refresh of proj-r28/ds_0000 with 0 tables (pass-1 only, willPass2 == false -> !putAsPendingPass2 with details == null!).
                var source = new BatchBigQuerySource("proj-r28", datasetCount: 1, tablesPerDataset: 0, columnsPerTable: 0);
                await search.IndexBigQueryAsync(new ObjectIndexArgs(connId, Guid.NewGuid().ToString(), AllProjects: false, Scope: new BigQueryIndexScope("proj-r28", "ds_0000")), source, CancellationToken.None);
                await search.Store.Idle();
                check(beforeCount == 1 && search.PendingPass2Count == 0 && search.BuildCoordinator.PendingPass2Bytes == 0,
                    $"Hold removes stale pendingPass2 entry on non-pendingPass2 pass-1 replacement (before={beforeCount}, after={search.PendingPass2Count}, bytes={search.BuildCoordinator.PendingPass2Bytes})");
            }
        }
        finally
        {
            TryDeleteFolder(folder);
        }
    }

    private static async Task Round3RegressionChecksAsync(Action<bool, string> check)
    {
        static Microsoft.Data.SqlClient.SqlException FakeCancelledSqlException()
        {
            var flags = System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic;
            var collection = (Microsoft.Data.SqlClient.SqlErrorCollection)Activator.CreateInstance(typeof(Microsoft.Data.SqlClient.SqlErrorCollection), nonPublic: true)!;
            var add = typeof(Microsoft.Data.SqlClient.SqlErrorCollection).GetMethod("Add", flags)!;
            var ctor = typeof(Microsoft.Data.SqlClient.SqlError).GetConstructors(flags).First(c => c.GetParameters().Length >= 8);
            var args = ctor.GetParameters().Select(p => p.Name switch
            {
                "infoNumber" => (object)0,
                "errorState" => (byte)0,
                "errorClass" => (byte)11,
                "server" => "s",
                "errorMessage" => "Operation cancelled by user.",
                "procedure" => "",
                "lineNumber" => 0,
                _ => p.ParameterType == typeof(uint) ? 0u : p.ParameterType == typeof(int) ? 0 : p.ParameterType.IsValueType ? Activator.CreateInstance(p.ParameterType) : null
            }).ToArray();
            add.Invoke(collection, [ctor.Invoke(args)]);
            var create = typeof(Microsoft.Data.SqlClient.SqlException).GetMethod("CreateException", System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic, [typeof(Microsoft.Data.SqlClient.SqlErrorCollection), typeof(string)])!;
            return (Microsoft.Data.SqlClient.SqlException)create.Invoke(null, [collection, "16.0"])!;
        }

        // R3-1 (High #1): SqlException thrown when readToken cancels (TDS attention) while lease.Outgrown is true
        // converts to BuildOutgrownException in both ReadOnceAsync and CheckDatabaseAsync (never CATALOG_ERROR / "failed").
        {
            var limits = new ObjectIndexLimits { MemoryBytes = 100_000, NamesReserveBytes = 25_000 };
            var host = new AsyncProbeOpenHost();
            using var search = new ObjectSearchService(host, limits);
            var connId = Guid.NewGuid().ToString();

            // 1a. ReadOnceAsync: OpenAsync waits for readToken cancel, then throws SqlException (simulating SqlClient TDS attention).
            var openEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            host.OnOpenAsync = async ct =>
            {
                openEntered.TrySetResult();
                var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                using var reg = ct.Register(() => tcs.TrySetResult());
                await tcs.Task;
                throw FakeCancelledSqlException();
            };
            var readTask = search.ReadOnceForTestsAsync(connId, "OutgrownSqlDb", CancellationToken.None, readAlone: false);
            await openEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            using (var pusher = await search.BuildCoordinator.EnterNormalAsync(0, CancellationToken.None))
            {
                var bulkFill = limits.Shares.NetBuildAllowance;
                var charged = search.BuildCoordinator.TryChargeBulk(bulkFill);
                try { _ = pusher.TryChargeBudget(1); }
                catch (BuildOutgrownException) { }
                finally { if (charged) search.BuildCoordinator.ReleaseBulk(bulkFill); }
            }
            var readThrewOutgrown = false;
            try { _ = await readTask.WaitAsync(TimeSpan.FromSeconds(5)); }
            catch (BuildOutgrownException) { readThrewOutgrown = true; }

            // 1b. CheckDatabaseAsync: same TDS attention SqlException while lease.Outgrown is true -> BuildOutgrownException (not "failed").
            var syncBytes = new SqlSync(true, true, 1, DateTime.UtcNow.Ticks, Guid.NewGuid(), 1, new byte[SqlSync.DigestBytes], 0, new byte[SqlSync.DigestBytes]).ToBytes();
            search.Held(connId).Put(new DatabaseIndex("OutgrownCheckDb", ObjectTable.Of([new IndexedObject("table", "tables", "dbo", "T1")]), 1024, 0, 0) { Sync = syncBytes });
            var checkEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            host.OnOpenAsync = async ct =>
            {
                checkEntered.TrySetResult();
                var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                using var reg = ct.Register(() => tcs.TrySetResult());
                await tcs.Task;
                throw FakeCancelledSqlException();
            };
            var checkTask = search.CheckHeldDatabaseForTestsAsync(connId, "OutgrownCheckDb", CancellationToken.None, readAlone: false);
            await checkEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            using (var pusher = await search.BuildCoordinator.EnterNormalAsync(0, CancellationToken.None))
            {
                var bulkFill = limits.Shares.NetBuildAllowance;
                var charged = search.BuildCoordinator.TryChargeBulk(bulkFill);
                try { _ = pusher.TryChargeBudget(1); }
                catch (BuildOutgrownException) { }
                finally { if (charged) search.BuildCoordinator.ReleaseBulk(bulkFill); }
            }
            var checkThrewOutgrown = false;
            try { _ = await checkTask.WaitAsync(TimeSpan.FromSeconds(5)); }
            catch (BuildOutgrownException) { checkThrewOutgrown = true; }

            check(readThrewOutgrown && checkThrewOutgrown,
                $"SqlException from TDS attention cancel while lease.Outgrown converts to BuildOutgrownException in ReadOnceAsync ({readThrewOutgrown}) and CheckDatabaseAsync ({checkThrewOutgrown})");
        }

        // R3-2 (Medium #2): ShouldRecoverUnchanged (used by RecheckAsync & ReloadAsync) recovers both LeftOut > 0 (200 MiB DB at 512 MiB)
        // and ChildrenLeftOut once free room grows past NeededBytes instead of looping "kept".
        {
            var limits = new ObjectIndexLimits { MemoryBytes = 512 * MiB };
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost(), limits);
            // 2a. 200 MiB DB with LeftOut = 1, NeededBytes = 201 MiB at 512 MiB (NamesReserve = 128 MiB).
            var dbLeftOut = new DatabaseIndex("Db200", ObjectTable.Of([new IndexedObject("table", "tables", "dbo", "T1")]), 200 * MiB, 0, 1)
            {
                DefinitionsLeftOut = true,
                LeftOut = 1,
                NeededBytes = 201 * MiB
            };
            search.Budget.Force(200 * MiB + 185 * MiB); // Free = 127 MiB < NamesReserve 128 MiB
            var recoverAt127 = search.ShouldRecoverUnchanged(dbLeftOut);
            search.Budget.Release(185 * MiB); // Free = 312 MiB (< NamesReserve 128 + 200 = 328, yet AvailableRoomForRetry(200, 128) = 256 > 201!)
            var recoverAt312 = search.ShouldRecoverUnchanged(dbLeftOut);
            search.Budget.Release(200 * MiB);

            // 2b. ChildrenLeftOut DB (20 MiB names-only, NeededBytes = 200 MiB) at 512 MiB.
            var dbNoChildren = new DatabaseIndex("DbNoKids", ObjectTable.Of([new IndexedObject("table", "tables", "dbo", "T1")]), 20 * MiB, 0, 0)
            {
                ChildrenLeftOut = true,
                NeededBytes = 200 * MiB
            };
            search.Budget.Force(362 * MiB); // Free = 150 MiB -> AvailableRoomForRetry(20, 0) = 106 MiB <= 200 MiB
            var kidsAt150 = search.ShouldRecoverUnchanged(dbNoChildren);
            search.Budget.Release(200 * MiB); // Free = 350 MiB -> AvailableRoomForRetry(20, 0) = 256 MiB > 200 MiB
            var kidsAt350 = search.ShouldRecoverUnchanged(dbNoChildren);
            search.Budget.Release(162 * MiB);

            check(!recoverAt127 && recoverAt312 && !kidsAt150 && kidsAt350,
                $"ShouldRecoverUnchanged recovers 200 MiB LeftOut DB ({!recoverAt127}->{recoverAt312}) and ChildrenLeftOut DB ({!kidsAt150}->{kidsAt350}) via NeededBytes");
        }

        // R3-3 (Medium #3): Unheld BigQuery TOO_LARGE when both children: true (> Limit / 2) and children: false (transient pressure) fail
        // records ONLY the names-only need so freeing transient pressure grants a due mark at the same limit.
        {
            var start = new DateTime(2026, 11, 29, 10, 0, 0, DateTimeKind.Utc);
            var now = start;
            // MemoryBytes = 100_000 -> Limit/2 = 50_000, BigQueryNamesFloorBytes = 37_500.
            var limits = new ObjectIndexLimits { MemoryBytes = 100_000, NamesReserveBytes = 25_000 };
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost(), limits) { UtcNow = () => now };
            var connId = Guid.NewGuid().ToString();
            // 10 tables x 50 columns = 500 columns -> children: true minTotalBytes > 50_000 (> Limit / 2), while children: false is ~2,500 B.
            var source = new BatchBigQuerySource("proj-r33", datasetCount: 1, tablesPerDataset: 10, columnsPerTable: 50);
            // Hold transient pressure so Free = 38_000 (500 B above BigQueryNamesFloorBytes = 37_500) -> even children: false (~2,500 B) fails TOO_LARGE!
            const long transientPressure = 62_000;
            search.Budget.Force(transientPressure);
            await search.IndexBigQueryAsync(new ObjectIndexArgs(connId, Guid.NewGuid().ToString(), AllProjects: false), source, CancellationToken.None);
            var unheld = search.HeldOf(connId).Count == 0;
            // First search at t = start seeds the freshness clock while transient pressure is still held (no due mark yet).
            _ = search.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "ds_0000", In: "names"), CancellationToken.None, bigQuery: true);
            // Release transient pressure -> Free = 100_000 -> AvailableRoomForRetry(0, 37_500) = 50_000!
            // If RecordedNeed had inherited children: true's > 50_000 need, this would stay permanently locked out!
            search.Budget.Release(transientPressure);
            now = start.AddMinutes(90);
            _ = search.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "ds_0000", In: "names"), CancellationToken.None, bigQuery: true);
            // Retry clock starts on first sight above RecordedNeed; advance once more past BigQueryCheckAfter (60 min) to receive due mark.
            now = start.AddMinutes(160);
            _ = search.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "ds_0000", In: "names"), CancellationToken.None, bigQuery: true);
            var dueGranted = search.DueOf(connId).Contains("proj-r33\u0001ds_0000");
            check(unheld && dueGranted,
                $"unheld TOO_LARGE after failed children: false fallback records names-only need so freeing transient pressure grants due mark (unheld={unheld}, due={dueGranted})");
        }
    }

    private sealed class AsyncProbeOpenHost : IObjectSearchHost
    {
        public Func<CancellationToken, Task>? OnOpenAsync { get; set; }
        public ServerProfile Profile(string connectionId) => new(17, null, 3, null, false, true, true, 16);
        public Microsoft.Data.SqlClient.SqlConnection Connection(string connectionId, string? database) => new();
        public Task OpenAsync(Microsoft.Data.SqlClient.SqlConnection connection, CancellationToken token) =>
            OnOpenAsync?.Invoke(token) ?? Task.CompletedTask;
    }

    private sealed class AdmissionOutgrowBigQuerySource(string billing, TaskCompletionSource ds1InDetail, TaskCompletionSource releaseDs1) : IBigQueryIndexSource
    {
        public string BillingProject(string connectionId) => billing;
        public string? Principal(string connectionId) => "bigquery:" + billing + "@example.com";
        public bool Throttled(string connectionId) => false;
        public Task<BigQueryProjectDiscovery> AccessibleProjectsAsync(string connectionId, int maxProjects, CancellationToken token) =>
            Task.FromResult(new BigQueryProjectDiscovery([], false));
        public Task<BigQueryDatasetList> DatasetsAsync(string connectionId, string project, CancellationToken token) =>
            Task.FromResult(new BigQueryDatasetList(project == billing ? ["ds1", "ds2"] : [], false));
        public Task<BigQueryListing> ObjectsAsync(string connectionId, string project, string dataset, CancellationToken token)
        {
            var tables = Enumerable.Range(0, 2).Select(i => new Google.Apis.Bigquery.v2.Data.TableList.TablesData
            {
                TableReference = new() { ProjectId = project, DatasetId = dataset, TableId = dataset + "_t" + i },
                Type = "TABLE",
                CreationTime = 1_700_000_000_000L + i
            }).ToList();
            return Task.FromResult(new BigQueryListing(tables, [], [], false));
        }
        public async Task<Google.Apis.Bigquery.v2.Data.Table> TableAsync(string connectionId, string project, string dataset, string table, CancellationToken token)
        {
            if (dataset == "ds1")
            {
                ds1InDetail.TrySetResult();
                await releaseDs1.Task.WaitAsync(token);
            }
            return new Google.Apis.Bigquery.v2.Data.Table
            {
                Type = "TABLE",
                Schema = new() { Fields = [new() { Name = "c0", Type = "STRING", Mode = "NULLABLE" }] }
            };
        }
        public Task<Google.Apis.Bigquery.v2.Data.Routine> RoutineAsync(string connectionId, string project, string dataset, string routine, CancellationToken token) =>
            throw new NotSupportedException();
        public IAsyncEnumerable<BigQueryBulkDataset> BulkAsync(string connectionId, string project, string location, bool definitions, long? cap, BigQueryBulkBudget budget,
            Func<string, string, bool> wanted, CancellationToken token) => throw new NotSupportedException();
        public Exception Map(Exception error, string project, string? permission, CancellationToken token) => error;
    }

    private sealed class ProbeOpenHost : IObjectSearchHost
    {
        public Action? OnOpen { get; set; }
        public ServerProfile Profile(string connectionId) => new(17, null, 3, null, false, true, true, 16);
        public Microsoft.Data.SqlClient.SqlConnection Connection(string connectionId, string? database) => new();
        public Task OpenAsync(Microsoft.Data.SqlClient.SqlConnection connection, CancellationToken token)
        {
            OnOpen?.Invoke();
            return Task.CompletedTask;
        }
    }

    private static void TryDeleteFolder(string folder)
    {
        try { if (Directory.Exists(folder)) Directory.Delete(folder, recursive: true); } catch { }
    }

    /// <summary>Minimal deterministic in-memory BigQuery source for D14 pendingPass2 / batching checks and benchmark.</summary>
    private sealed class BatchBigQuerySource(string billing, int datasetCount, int tablesPerDataset, int columnsPerTable) : IBigQueryIndexSource
    {
        private int detailCalled;
        private readonly TaskCompletionSource pass2Ready = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public Action? OnFirstTableDetail { get; set; }
        public Func<Task>? BeforeFirstTableDetailAsync { get; set; }
        public string BillingProject(string connectionId) => billing;
        public string? Principal(string connectionId) => "bigquery:" + billing + "@example.com";
        public bool Throttled(string connectionId) => false;

        public Task<BigQueryProjectDiscovery> AccessibleProjectsAsync(string connectionId, int maxProjects, CancellationToken token) =>
            Task.FromResult(new BigQueryProjectDiscovery([], false));

        public Task<BigQueryDatasetList> DatasetsAsync(string connectionId, string project, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            if (project != billing) return Task.FromResult(new BigQueryDatasetList([], false));
            var list = Enumerable.Range(0, datasetCount).Select(i => "ds_" + i.ToString("D4", System.Globalization.CultureInfo.InvariantCulture)).ToList();
            return Task.FromResult(new BigQueryDatasetList(list, false));
        }

        public Task<BigQueryListing> ObjectsAsync(string connectionId, string project, string dataset, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            var tables = Enumerable.Range(0, tablesPerDataset).Select(i => new Google.Apis.Bigquery.v2.Data.TableList.TablesData
            {
                TableReference = new() { ProjectId = project, DatasetId = dataset, TableId = dataset + "_t" + i },
                Type = "TABLE",
                CreationTime = 1_700_000_000_000L + i
            }).ToList();
            return Task.FromResult(new BigQueryListing(tables, [], [], false));
        }

        public async Task<Google.Apis.Bigquery.v2.Data.Table> TableAsync(string connectionId, string project, string dataset, string table, CancellationToken token)
        {
            if (Interlocked.Exchange(ref detailCalled, 1) == 0)
            {
                try
                {
                    if (BeforeFirstTableDetailAsync is { } wait) await wait();
                    OnFirstTableDetail?.Invoke();
                }
                finally { pass2Ready.TrySetResult(); }
            }
            else if (BeforeFirstTableDetailAsync is not null)
            {
                await pass2Ready.Task.WaitAsync(token);
            }
            token.ThrowIfCancellationRequested();
            var fields = Enumerable.Range(0, columnsPerTable).Select(i => new Google.Apis.Bigquery.v2.Data.TableFieldSchema
            {
                Name = "c_" + i,
                Type = "STRING",
                Mode = "NULLABLE"
            }).ToList();
            return new Google.Apis.Bigquery.v2.Data.Table { Type = "TABLE", Schema = new() { Fields = fields } };
        }

        public Task<Google.Apis.Bigquery.v2.Data.Routine> RoutineAsync(string connectionId, string project, string dataset, string routine, CancellationToken token) =>
            throw new NotSupportedException();

        public IAsyncEnumerable<BigQueryBulkDataset> BulkAsync(string connectionId, string project, string location, bool definitions, long? cap, BigQueryBulkBudget budget,
            Func<string, string, bool> wanted, CancellationToken token) => throw new NotSupportedException();

        public Exception Map(Exception error, string project, string? permission, CancellationToken token) => error;
    }
}
