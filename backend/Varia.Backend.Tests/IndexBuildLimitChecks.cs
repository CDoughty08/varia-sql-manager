using System.Diagnostics;
using System.Text.Json;
using Varia.Backend.BigQuery;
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
