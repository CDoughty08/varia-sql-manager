using System.Diagnostics;
using Google.Apis.Bigquery.v2.Data;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// Resource set and BigQuery floor checks (docs/search-index.md, Evicting and loading parts -> Resource sets):
/// 1. Resource sets retained charged in memory for 10 minutes after last release when saving is off (injectable clock),
///    reused on reconnect within that window, and retired after it with charge and pooled texts drained.
/// 2. Resource sets saved where a store saves, dropped from memory on last release, and reloaded from the store on reconnect
///    without reading from the server.
/// 3. BigQuery floors folded into the cache (absent) when saving AND eviction are both enabled, and active otherwise.
/// 4. K19 new-object floor fix: with floors active, the one-step-lower floor applies only to details of objects a dataset
///    already held, never to new objects (which use the project's floor).
/// </summary>
internal static class IndexK19Checks
{
    public const string Argument = "--index-k19-checks";
    private static readonly string KeyBase64 = Convert.ToBase64String([.. Enumerable.Range(0, 32).Select(i => (byte)(i * 11 + 7))]);

    public static async Task RunAsync(Action<bool, string> check)
    {
        await ResourceSetRetainedSavingOffAsync(check);
        await ResourceSetSavedAndReloadedAsync(check);
        await BigQueryFloorsFoldedWithSavingAndEvictionAsync(check);
        await NewObjectUsesProjectFloorAsync(check);
    }

    private static ObjectTable ResourceTable(int count = 3) => ObjectTable.Of(
        Enumerable.Range(0, count).Select(at => new IndexedObject(
            "procedure", "systemStoredProcedures", "sys", "sp_k19_" + at,
            Definition: "CREATE PROCEDURE sys.sp_k19_" + at + " AS SELECT " + at, System: true)));

    private static ResourceKey SampleResourceKey(int checksum = 19) =>
        new("16.0.4135.4", 3, 3, new DateTime(2026, 4, 1, 0, 0, 0, DateTimeKind.Utc), checksum, true);

    private static (string Root, string Folder) TempStoreDir()
    {
        var root = Path.Combine(Path.GetTempPath(), "varia-k19-" + Guid.NewGuid().ToString("N"));
        var folder = Path.Combine(root, IndexStoreLimits.FolderName);
        Directory.CreateDirectory(folder);
        return (root, folder);
    }

    // ---- 1. Resource sets retained for 10 minutes with saving off (injectable clock) ----

    private static async Task ResourceSetRetainedSavingOffAsync(Action<bool, string> check)
    {
        var now = new DateTime(2026, 11, 30, 12, 0, 0, DateTimeKind.Utc);
        using var search = new ObjectSearchService(new BigQueryIndexChecks.UnusedHost()) { UtcNow = () => now };
        var key = SampleResourceKey(101);
        var serverReads = 0;
        Task<ObjectTable> ReadFromServer(CancellationToken _)
        {
            Interlocked.Increment(ref serverReads);
            return Task.FromResult(ResourceTable(3));
        }

        // First connection acquires and puts the resource set, then disconnects (no store configured -> saving off).
        var c1 = Guid.NewGuid().ToString();
        var set1 = await search.AcquireResourceAsync(key, ReadFromServer);
        search.IndexForChecks(c1).PutResource(set1);
        var chargedWhileHeld = search.MemoryUsed;
        var forcedWhileHeld = search.Resources.ForcedBytes;
        check(serverReads == 1 && chargedWhileHeld > 0 && forcedWhileHeld > 0 && search.Resources.Sets == 1 && search.Resources.Retained == 0,
            $"K19: first connect reads resource set from server and charges it ({chargedWhileHeld} B, forced {forcedWhileHeld} B)");

        search.Forget(c1);
        check(search.Resources.Sets == 1 && search.Resources.Retained == 1 && search.MemoryUsed == chargedWhileHeld
            && search.Resources.ForcedBytes == forcedWhileHeld && search.Pool.Count > 0,
            $"K19: with saving off, releasing the last connection keeps the resource set charged in memory (sets={search.Resources.Sets}, retained={search.Resources.Retained}, used={search.MemoryUsed})");

        // Reconnect within the 10-minute window (at 9m 59s): reuses the exact same set with no server read.
        now = now.AddMinutes(9).AddSeconds(59);
        var c2 = Guid.NewGuid().ToString();
        var set2 = await search.AcquireResourceAsync(key, ReadFromServer);
        search.IndexForChecks(c2).PutResource(set2);
        check(ReferenceEquals(set1, set2) && serverReads == 1 && search.Resources.Retained == 0 && search.Resources.Sets == 1,
            "K19: a reconnect within 10 minutes reuses the retained resource set without reading from the server");

        // Second connection disconnects at t = 9m 59s -> window resets to 10 minutes after its last release (19m 59s).
        search.Forget(c2);
        now = now.AddMinutes(5); // t = 14m 59s (past first release's 10 min, within second release's 10 min)
        check(search.Resources.SweepExpired() == 0 && search.Resources.Sets == 1 && search.Resources.Retained == 1 && search.MemoryUsed == chargedWhileHeld,
            "K19: the 10-minute window counts from the set's last release, not its first");

        // Advance to exactly 10 minutes after the last release: set is retired and its charge and texts drain completely.
        now = now.AddMinutes(5); // t = 19m 59s
        var swept = search.Resources.SweepExpired();
        check(swept == 1 && search.Resources.Sets == 0 && search.Resources.Retained == 0 && search.Resources.Held.Count == 0
            && search.Resources.ForcedBytes == 0 && search.MemoryUsed == 0 && search.Pool.Count == 0,
            $"K19: after 10 minutes the retained resource set is retired and drains to zero (swept={swept}, used={search.MemoryUsed}, forced={search.Resources.ForcedBytes}, texts={search.Pool.Count})");

        // Next connect after expiry reads from the server again.
        var c3 = Guid.NewGuid().ToString();
        var set3 = await search.AcquireResourceAsync(key, ReadFromServer);
        search.IndexForChecks(c3).PutResource(set3);
        check(serverReads == 2 && !ReferenceEquals(set1, set3) && search.Resources.Sets == 1,
            "K19: a connect after expiry reads the resource set from the server again");
        search.Forget(c3);

        // Explicit saving-off mode ("disabled") also retains for 10 minutes after last release.
        var (disabledRoot, disabledDir) = TempStoreDir();
        try
        {
            var disabledNow = new DateTime(2026, 11, 30, 13, 0, 0, DateTimeKind.Utc);
            using var disabled = new ObjectSearchService(new BigQueryIndexChecks.UnusedHost()) { UtcNow = () => disabledNow };
            disabled.Store.Configure(new IndexStoreConfigureArgs("disabled", disabledDir, 128, null));
            await disabled.Store.Idle();
            var dReads = 0;
            var dc1 = Guid.NewGuid().ToString();
            var d1 = await disabled.AcquireResourceAsync(key, _ => { dReads++; return Task.FromResult(ResourceTable(2)); });
            disabled.IndexForChecks(dc1, IndexStoreScope.SqlServer("srv", "sa", false, null)).PutResource(d1);
            disabled.Forget(dc1);
            check(!disabled.Store.Saves && disabled.Resources.Retained == 1 && disabled.MemoryUsed > 0,
                "K19: store configured with saving disabled retains released resource set in memory");
            disabledNow = disabledNow.AddMinutes(5);
            var dc2 = Guid.NewGuid().ToString();
            var d2 = await disabled.AcquireResourceAsync(key, _ => { dReads++; return Task.FromResult(ResourceTable(2)); });
            disabled.IndexForChecks(dc2, IndexStoreScope.SqlServer("srv", "sa", false, null)).PutResource(d2);
            check(ReferenceEquals(d1, d2) && dReads == 1, "K19: saving disabled reuses retained resource set within 10 minutes");
            disabled.Forget(dc2);
            disabledNow = disabledNow.AddMinutes(10);
            check(disabled.Resources.SweepExpired() == 1 && disabled.MemoryUsed == 0 && disabled.Resources.ForcedBytes == 0,
                "K19: saving disabled retires retained resource set after 10 minutes and drains charge");
        }
        finally { try { Directory.Delete(disabledRoot, recursive: true); } catch { } }

        // Background expiry timer retires a released set on wall-clock expiry without an explicit SweepExpired call.
        {
            var budget = new IndexBudget(4 * 1024 * 1024);
            var pool = new StringPool(budget);
            using var catalog = new ResourceCatalog(pool, retainFor: TimeSpan.FromMilliseconds(30));
            var set = await catalog.AcquireAsync(key, _ => Task.FromResult(ResourceTable(2)));
            catalog.Release(set);
            var watch = Stopwatch.StartNew();
            while (budget.Used > 0 && watch.Elapsed < TimeSpan.FromSeconds(10)) await Task.Delay(10);
            check(budget.Used == 0 && pool.Count == 0 && catalog.ForcedBytes == 0 && catalog.Sets == 0,
                $"K19: background timer retires expired retained set and drains charge without polling (used={budget.Used}, texts={pool.Count})");
        }
    }

    // ---- 2. Resource sets saved and reloaded on reconnect with a store (no server read) ----

    private static async Task ResourceSetSavedAndReloadedAsync(Action<bool, string> check)
    {
        var (root, dir) = TempStoreDir();
        try
        {
            using var search = new ObjectSearchService(new BigQueryIndexChecks.UnusedHost());
            var configured = search.Store.Configure(new IndexStoreConfigureArgs("encrypted", dir, 128, KeyBase64));
            await search.Store.Idle();
            check(configured.Mode == "encrypted" && search.Store.Saves, "K19: store configured with saving enabled");

            var key = SampleResourceKey(202);
            var scope = IndexStoreScope.SqlServer("PROD-SQL-K19", "sid:01", false, null);
            var serverReads = 0;
            Task<ObjectTable> ReadFromServer(CancellationToken _)
            {
                Interlocked.Increment(ref serverReads);
                return Task.FromResult(ResourceTable(4));
            }

            // Connect 1: reads from server, holds in ConnectionIndex (which queues SaveResource), wait for store idle.
            var c1 = Guid.NewGuid().ToString();
            var set1 = await search.AcquireResourceAsync(key, ReadFromServer);
            search.IndexForChecks(c1, scope).PutResource(set1);
            await search.Store.Idle();
            var dump1 = IndexFileChecks.Dump(set1.Table);
            check(serverReads == 1 && search.ResourceLoadedFromStore == 0 && search.Store.Counts.Saved >= 1,
                $"K19: first connect reads resource set from server and saves it to the store (saved={search.Store.Counts.Saved})");

            // Disconnect 1: with saving on, the set is dropped from memory immediately (not retained in RAM).
            search.Forget(c1);
            check(search.Resources.Sets == 0 && search.Resources.Retained == 0 && search.Resources.ForcedBytes == 0
                && search.MemoryUsed == 0 && search.Pool.Count == 0,
                $"K19: with saving on, releasing the last connection drops the resource set from memory (sets={search.Resources.Sets}, used={search.MemoryUsed})");

            // Reconnect 2: loads from the store before touching the server (0 additional server reads).
            var c2 = Guid.NewGuid().ToString();
            var set2 = await search.AcquireResourceAsync(key, ReadFromServer);
            search.IndexForChecks(c2, scope).PutResource(set2);
            await search.Store.Idle();
            var dump2 = IndexFileChecks.Dump(set2.Table);
            check(serverReads == 1 && search.ResourceLoadedFromStore == 1 && set2.Modules == 4 && set2.LeftOut == 0 && dump2 == dump1,
                $"K19: reconnect loads resource set from the store with no server read (serverReads={serverReads}, storeLoads={search.ResourceLoadedFromStore}, modules={set2.Modules})");
            search.Forget(c2);
            check(search.MemoryUsed == 0 && search.Resources.Sets == 0, "K19: disconnecting after store reload drains memory to zero");

            // A saved set that left definitions out for memory is skipped once there is room, so the next connect reads full definitions.
            var starvedKey = SampleResourceKey(203);
            var starvedReads = 0;
            var block = search.Budget.Free - search.Limits.NamesReserveBytes + 1;
            search.Budget.Force(block);
            var c3 = Guid.NewGuid().ToString();
            var starved = await search.AcquireResourceAsync(starvedKey, _ => { starvedReads++; return Task.FromResult(ResourceTable(3)); });
            search.IndexForChecks(c3, scope).PutResource(starved);
            await search.Store.Idle();
            check(starved.LeftOut == 3 && starved.Modules == 0 && starvedReads == 1,
                $"K19: resource set acquired below names reserve leaves definitions out (leftOut={starved.LeftOut}, modules={starved.Modules})");
            search.Forget(c3);
            // Still tight: reconnect loads the starved saved set from the store without calling the server.
            var c4 = Guid.NewGuid().ToString();
            var stillStarved = await search.AcquireResourceAsync(starvedKey, _ => { starvedReads++; return Task.FromResult(ResourceTable(3)); });
            search.IndexForChecks(c4, scope).PutResource(stillStarved);
            check(starvedReads == 1 && stillStarved.LeftOut == 3 && search.ResourceLoadedFromStore == 2,
                "K19: while memory stays tight, reconnect loads the saved set from the store");
            search.Forget(c4);
            // Free memory: reconnect skips the starved saved copy and reads full definitions from the server.
            search.Budget.Release(block);
            var c5 = Guid.NewGuid().ToString();
            var full = await search.AcquireResourceAsync(starvedKey, _ => { starvedReads++; return Task.FromResult(ResourceTable(3)); });
            search.IndexForChecks(c5, scope).PutResource(full);
            await search.Store.Idle();
            check(starvedReads == 2 && full.LeftOut == 0 && full.Modules == 3,
                $"K19: once memory has room above the names reserve, reconnect skips a starved saved resource set and reads full definitions (reads={starvedReads}, modules={full.Modules})");
            search.Forget(c5);
        }
        finally { try { Directory.Delete(root, recursive: true); } catch { } }
    }

    // ---- 3. BigQuery floors absent with saving + eviction on, present otherwise ----

    private static async Task BigQueryFloorsFoldedWithSavingAndEvictionAsync(Action<bool, string> check)
    {
        var (root, dir) = TempStoreDir();
        try
        {
            var limits = new ObjectIndexLimits { MemoryBytes = 404_000, NamesReserveBytes = 101_000 };
            using var search = new ObjectSearchService(new BigQueryIndexChecks.UnusedHost(), limits);

            // (saving=off, eviction=on — default) -> floors STILL active
            check(search.EvictionEnabled && search.BigQueryFloorsActive
                && search.BigQueryNamesFloor == limits.BigQueryNamesFloorBytes
                && search.BigQueryDetailsFloor(false, false) == limits.BigQueryDetailsFloorBytes
                && search.BigQueryDetailsFloor(false, true) == limits.BigQueryNamesFloorBytes
                && search.BigQueryDetailsFloor(true, false) == limits.BigQueryDiscoveredFloorBytes
                && search.BigQueryDetailsFloor(true, true) == limits.BigQueryDetailsFloorBytes
                && search.BigQueryDiscoveredFloor == limits.BigQueryDiscoveredFloorBytes,
                "K19: BigQuery floors stay active when eviction is on by default but saving is off");

            // (saving=off, eviction=off) -> floors active
            search.EvictionEnabled = false;
            check(search.BigQueryFloorsActive && search.BigQueryNamesFloor == limits.BigQueryNamesFloorBytes
                && search.BigQueryDiscoveredFloor == limits.BigQueryDiscoveredFloorBytes,
                "K19: BigQuery floors are active with saving off and eviction off");

            // (saving=on, eviction=off) -> floors STILL active
            search.EvictionEnabled = false;
            search.Store.Configure(new IndexStoreConfigureArgs("encrypted", dir, 128, KeyBase64));
            await search.Store.Idle();
            check(search.Store.Saves && search.BigQueryFloorsActive
                && search.BigQueryNamesFloor == limits.BigQueryNamesFloorBytes
                && search.BigQueryDiscoveredFloor == limits.BigQueryDiscoveredFloorBytes,
                "K19: BigQuery floors stay active when saving is on but eviction is off");

            // (saving=on, eviction=on) -> floors ABSENT (folded into the cache)
            search.EvictionEnabled = true;
            check(!search.BigQueryFloorsActive
                && search.BigQueryNamesFloor == 0
                && search.BigQueryDetailsFloor(false, false) == 0
                && search.BigQueryDetailsFloor(false, true) == 0
                && search.BigQueryDetailsFloor(true, false) == 0
                && search.BigQueryDetailsFloor(true, true) == 0
                && search.BigQueryDiscoveredFloor == 0,
                "K19: BigQuery floors fold to zero when both saving and eviction are enabled");

            // End-to-end build comparison: same tight budget where discovered details cannot fit above BigQueryDiscoveredFloorBytes
            // (half the limit), and lookup arrays cannot build below BigQueryNamesFloorBytes (3/8 of the limit).
            // (a) Saving on + eviction OFF -> floors enforce early stop on discovered details.
            search.EvictionEnabled = false;
            var sourceOff = new BigQueryIndexChecks.FakeBudgetSource(
                discoveredProjects: ["disc-01", "disc-02", "disc-03", "disc-04"],
                tablesPerDiscovered: 1, columnsPerTable: 80);
            var idOff = Guid.NewGuid().ToString();
            // Leave room below BigQueryDiscoveredFloorBytes (202,000) and above BigQueryNamesFloorBytes (151,500):
            // 190,000 free is below the 1/2 discovered floor so floors block discovered details, while cache without floors accepts all 4 past BigQueryNamesFloorBytes.
            var hold = search.Budget.Free - 190_000;
            search.Budget.Force(hold);
            var builtWithFloors = await search.IndexBigQueryAsync(
                new ObjectIndexArgs(idOff, Guid.NewGuid().ToString(), StarredProjects: ["star-01"]),
                sourceOff, CancellationToken.None);
            var discoveredDetailedOff = search.HeldOf(idOff).Count(r => r.Database.StartsWith("disc-", StringComparison.Ordinal) && r.Detailed);
            check(discoveredDetailedOff == 0 && builtWithFloors.Status.NamesOnly is { Count: 4 },
                $"K19: with saving on and eviction off, BigQuery floors keep discovered projects names-only below the discovered floor (detailed={discoveredDetailedOff}, namesOnly={builtWithFloors.Status.NamesOnly?.Count})");
            search.Forget(idOff);

            // (b) Saving on + eviction ON -> floors absent, discovered projects read their details past all BigQuery floors,
            //     and BigQuery lookup arrays build even below BigQueryNamesFloorBytes!
            search.EvictionEnabled = true;
            var sourceOn = new BigQueryIndexChecks.FakeBudgetSource(
                discoveredProjects: ["disc-01", "disc-02", "disc-03", "disc-04"],
                tablesPerDiscovered: 1, columnsPerTable: 80);
            var bqScope = IndexStoreScope.BigQuery("k19-bq@example.com")!;
            var idOn = Guid.NewGuid().ToString();
            search.IndexForChecks(idOn, bqScope);
            var builtNoFloors = await search.IndexBigQueryAsync(
                new ObjectIndexArgs(idOn, Guid.NewGuid().ToString(), StarredProjects: ["star-01"]),
                sourceOn, CancellationToken.None);
            var discoveredDetailedOn = search.HeldOf(idOn).Count(r => r.Database.StartsWith("disc-", StringComparison.Ordinal) && r.Detailed);
            check(discoveredDetailedOn == 4 && builtNoFloors.Status.NamesOnly is null && search.Budget.Free < limits.BigQueryNamesFloorBytes,
                $"K19: with saving and eviction enabled, BigQuery reads discovered details past the old floors (detailed={discoveredDetailedOn}, free={search.Budget.Free}, namesFloor={limits.BigQueryNamesFloorBytes})");

            var discUnit = search.HeldOf(idOn).First(r => r.Database == "disc-01");
            var lookup = search.LookupBigQuery(idOn, "varia-alpha");
            var found = lookup.Object(lookup.Dataset("disc-01", "ds"), "disc-01_tbl_0");
            check(found is not null && discUnit.LookupBuilds == 1 && search.Budget.Free < limits.BigQueryNamesFloorBytes,
                $"K19: with saving and eviction enabled, BigQuery lookup arrays build below BigQueryNamesFloorBytes (builds={discUnit.LookupBuilds}, free={search.Budget.Free})");

            // Also verify K19 floor folding on BigQuery part loads (LoadPartAsync) and second-connection reload (BigQueryReload)
            // when budget.Free is strictly below BigQueryNamesFloorBytes!
            await search.Store.Idle();
            var connOn = search.IndexOf(idOn)!;
            var (_, evictedChild) = connOn.Evict(discUnit, IndexLedgerTier.Children);
            check(evictedChild && discUnit.Table.ChildrenCold && search.Budget.Free < limits.BigQueryNamesFloorBytes,
                $"K19: evicted BigQuery Children below BigQueryNamesFloorBytes (free={search.Budget.Free}, namesFloor={limits.BigQueryNamesFloorBytes})");
            var partLoaded = await search.LoadPartAsync(idOn, discUnit.Key, IndexLedgerTier.Children);
            check(partLoaded == PartLoadOutcome.Attached && !discUnit.Table.ChildrenCold && search.Budget.Free < limits.BigQueryNamesFloorBytes,
                $"K19: BigQuery LoadPartAsync succeeds below BigQueryNamesFloorBytes when floors folded (outcome={partLoaded}, free={search.Budget.Free})");

            // Second connection reloads the saved BigQuery datasets from Store below BigQueryNamesFloorBytes.
            var idReload = Guid.NewGuid().ToString();
            search.IndexForChecks(idReload, bqScope);
            var reloadSource = new BigQueryIndexChecks.FakeBudgetSource(
                discoveredProjects: ["disc-01"], tablesPerDiscovered: 1, columnsPerTable: 80);
            var reloaded = await search.IndexBigQueryAsync(
                new ObjectIndexArgs(idReload, Guid.NewGuid().ToString(), StarredProjects: ["star-01"]),
                reloadSource, CancellationToken.None);
            var reloadedDisc = search.HeldOf(idReload).FirstOrDefault(r => r.Database == "disc-01");
            check(reloadedDisc is { Detailed: true, ChildrenLeftOut: false } && search.Budget.Free < limits.BigQueryNamesFloorBytes,
                $"K19: BigQueryReload loads saved dataset below BigQueryNamesFloorBytes when floors folded (held={reloadedDisc is not null}, detailed={reloadedDisc?.Detailed}, free={search.Budget.Free})");

            search.Forget(idReload);
            search.Forget(idOn);
            search.Budget.Release(hold);
            await search.Store.Idle();
        }
        finally { try { Directory.Delete(root, recursive: true); } catch { } }
    }

    // ---- 4. K19 new-object floor fix (held objects use lower floor; new objects use project floor) ----

    private static async Task NewObjectUsesProjectFloorAsync(Action<bool, string> check)
    {
        // (a) Starred project (discovered=false): project floor = BigQueryDetailsFloorBytes (7/16), lower floor = BigQueryNamesFloorBytes (3/8).
        //     A held dataset where a held table grows AND a new table (both before and after the held table alphabetically) is added
        //     while free memory sits between 3/8 and 7/16: the held table keeps its grown columns (lower floor), while the new table
        //     keeps only its name (details left out under the project floor).
        {
            var limits = new ObjectIndexLimits { MemoryBytes = 404_000, NamesReserveBytes = 101_000 };
            var source = new NamedBigQuerySource();
            source.SetTables("star-01", "ds", [("m_held", 20, 1_700_000_000_000L)]);
            using var search = new ObjectSearchService(new BigQueryIndexChecks.UnusedHost(), limits);
            var id = Guid.NewGuid().ToString();
            Task<ObjectIndexResult> Build() => search.IndexBigQueryAsync(
                new ObjectIndexArgs(id, Guid.NewGuid().ToString(), StarredProjects: ["star-01"], AllProjects: false),
                source, CancellationToken.None);
            DatabaseIndex Held() => search.HeldOf(id).Single(r => r.Database == "star-01");

            await Build();
            check(Held() is { Detailed: true, ChildrenLeftOut: false, Table.Count: 1 + 1 + 20 },
                $"K19: initial starred dataset holds m_held with 20 columns (count={Held().Table.Count})");

            // Pin free memory midway between BigQueryNamesFloorBytes (151,500) and BigQueryDetailsFloorBytes (176,750):
            // 164,000 free is > 12,000 above the lower floor and > 12,000 below the project floor.
            var pin = search.Budget.Free - 164_000;
            search.Budget.Force(pin);

            // Simultaneously grow m_held (20 -> 25 cols, recreated) and add a_new (alphabetically BEFORE m_held!) and z_new (AFTER) with 15 cols each.
            source.SetTables("star-01", "ds", [
                ("a_new", 15, 1_800_000_000_000L),
                ("m_held", 25, 1_800_000_000_000L),
                ("z_new", 15, 1_800_000_000_000L),
            ]);
            var rebuilt = await Build();
            var unit = Held();
            var known = BigQueryEntries.Known(unit, true);
            check(search.Budget.Free < limits.BigQueryDetailsFloorBytes && search.Budget.Free >= limits.BigQueryNamesFloorBytes
                && unit is { Detailed: true, ChildrenLeftOut: false, Table.Count: 1 + 3 + 25 }
                && known.ContainsKey(("bqTable", "m_held")) && known[("bqTable", "m_held")].Detail.Columns.Count == 25
                && !known.ContainsKey(("bqTable", "a_new")) && !known.ContainsKey(("bqTable", "z_new"))
                && rebuilt.Status.Skipped.Count(s => s is { Project: "star-01", Database: "ds", Code: "TOO_LARGE", Details: true }) == 1,
                $"K19: starred dataset below project floor lets held m_held grow to 25 cols via lower floor while new a_new & z_new get names only (count={unit.Table.Count}, known={known.Count}, free={search.Budget.Free})");

            // Even if m_held shrinks (freeing some detail credit), post-replace free is still below BigQueryDetailsFloorBytes,
            // so a_new and z_new MUST still NOT get details below the project floor.
            source.SetTables("star-01", "ds", [
                ("a_new", 15, 1_800_000_000_000L),
                ("m_held", 10, 1_850_000_000_000L),
                ("z_new", 15, 1_800_000_000_000L),
            ]);
            var shrunk = await Build();
            unit = Held();
            known = BigQueryEntries.Known(unit, true);
            check(search.Budget.Free < limits.BigQueryDetailsFloorBytes
                && unit is { Detailed: true, ChildrenLeftOut: false, Table.Count: 1 + 3 + 10 }
                && known.ContainsKey(("bqTable", "m_held")) && known[("bqTable", "m_held")].Detail.Columns.Count == 10
                && !known.ContainsKey(("bqTable", "a_new")) && !known.ContainsKey(("bqTable", "z_new"))
                && shrunk.Status.Skipped.Any(s => s is { Project: "star-01", Database: "ds", Code: "TOO_LARGE", Details: true }),
                $"K19: shrinking a held table below project floor still refuses new objects' details (count={unit.Table.Count}, known={known.Count}, free={search.Budget.Free})");

            // Once room opens above BigQueryDetailsFloorBytes, the next build reads a_new and z_new's columns cleanly.
            search.Budget.Release(pin);
            var roomy = await Build();
            unit = Held();
            known = BigQueryEntries.Known(unit, true);
            check(unit is { Detailed: true, ChildrenLeftOut: false, Table.Count: 1 + 3 + 10 + 15 + 15 }
                && known.Count == 3 && roomy.Status.Skipped.Count == 0,
                $"K19: once free memory rises above the project floor, new objects read their columns (count={unit.Table.Count}, known={known.Count})");
            search.Forget(id);
        }

        // (b) Discovered project (discovered=true): project floor = BigQueryDiscoveredFloorBytes (1/2 = 202,000),
        //     lower floor = BigQueryDetailsFloorBytes (7/16 = 176,750).
        {
            var limits = new ObjectIndexLimits { MemoryBytes = 404_000, NamesReserveBytes = 101_000 };
            var source = new NamedBigQuerySource { DiscoveredProjects = ["disc-01"] };
            source.SetTables("disc-01", "ds", [("m_held", 20, 1_700_000_000_000L)]);
            using var search = new ObjectSearchService(new BigQueryIndexChecks.UnusedHost(), limits);
            var id = Guid.NewGuid().ToString();
            Task<ObjectIndexResult> Build() => search.IndexBigQueryAsync(
                new ObjectIndexArgs(id, Guid.NewGuid().ToString(), AllProjects: true),
                source, CancellationToken.None);
            DatabaseIndex Held() => search.HeldOf(id).Single(r => r.Database == "disc-01");

            await Build();
            check(Held() is { Detailed: true, Table.Count: 1 + 1 + 20 }, "K19: initial discovered dataset holds m_held with 20 columns");

            // Pin free memory midway between BigQueryDetailsFloorBytes (176,750) and BigQueryDiscoveredFloorBytes (202,000): 190,000.
            var pin = search.Budget.Free - 190_000;
            search.Budget.Force(pin);

            source.SetTables("disc-01", "ds", [
                ("a_new", 15, 1_800_000_000_000L),
                ("m_held", 25, 1_800_000_000_000L),
            ]);
            var rebuilt = await Build();
            var unit = Held();
            var known = BigQueryEntries.Known(unit, true);
            check(search.Budget.Free < limits.BigQueryDiscoveredFloorBytes && search.Budget.Free >= limits.BigQueryDetailsFloorBytes
                && unit is { Detailed: true, ChildrenLeftOut: false, Table.Count: 1 + 2 + 25 }
                && known.ContainsKey(("bqTable", "m_held")) && known[("bqTable", "m_held")].Detail.Columns.Count == 25
                && !known.ContainsKey(("bqTable", "a_new"))
                && rebuilt.Status.Skipped.Count(s => s is { Project: "disc-01", Database: "ds", Code: "TOO_LARGE", Details: true }) == 1,
                $"K19: discovered dataset between 7/16 and 1/2 lets held m_held grow to 25 cols while new a_new keeps name only (count={unit.Table.Count}, known={known.Count}, free={search.Budget.Free})");

            search.Budget.Release(pin);
            await Build();
            check(Held() is { Detailed: true, Table.Count: 1 + 2 + 25 + 15 } && BigQueryEntries.Known(Held(), true).Count == 2,
                $"K19: discovered dataset above 1/2 reads the new object's columns (count={Held().Table.Count})");
            search.Forget(id);
        }

        // (c) Direct BigQueryReader check for view definitions: a held view keeps its updated definition under the lower floor,
        //     while a new view's definition is left out under the higher project floor.
        {
            var limits = new ObjectIndexLimits { MemoryBytes = 404_000, NamesReserveBytes = 101_000 };
            var pool = new StringPool(new IndexBudget(limits.MemoryBytes));
            var heldView = new BigQueryDetail(null, null, "SELECT 1 AS held_v1", [new BigQueryColumn("held_v1", false, "INT64", true, null)]);
            var initial = new BigQueryReader(limits, pool, null, limits.BigQueryNamesFloorBytes, limits.BigQueryDetailsFloorBytes)
                .Read("p", "d", [new("bqView", "bqViews", null, "v_held", 1, null, Detail: heldView)], true, true)!;
            var conn = new ConnectionIndex(pool.Budget, pool: pool);
            conn.Put(initial);

            // Place free memory between BigQueryNamesFloorBytes (151,500) and BigQueryDetailsFloorBytes (176,750).
            var pin = pool.Budget.Free - 164_000;
            pool.Budget.Force(pin);
            var heldDetailKeys = BigQueryEntries.HeldDetailKeys(initial);
            var updatedHeld = new BigQueryDetail(null, null, "SELECT 1 AS held_v2, 2 AS extra", [new BigQueryColumn("held_v1", false, "INT64", true, null)]);
            var newViewDefOnly = new BigQueryDetail(null, null, "SELECT 999 AS brand_new_view_text", []);
            var rebuilt = new BigQueryReader(
                limits, pool, initial,
                namesFloor: limits.BigQueryNamesFloorBytes,
                detailsFloor: limits.BigQueryDetailsFloor(discovered: false, holds: true),
                newDetailsFloor: limits.BigQueryDetailsFloor(discovered: false, holds: false),
                heldDetailKeys: heldDetailKeys)
                .Read("p", "d", [
                    new("bqView", "bqViews", null, "v_new", 2, null, Detail: newViewDefOnly),
                    new("bqView", "bqViews", null, "v_held", 1, null, Detail: updatedHeld),
                ], true, true);
            check(rebuilt is { Modules: 1, LeftOut: 1 }
                && rebuilt.Table.Definition(rebuilt.Table.Rows().Select((r, i) => (r, i)).Single(x => x.r.Name == "v_held").i) == "SELECT 1 AS held_v2, 2 AS extra"
                && rebuilt.Table.Definition(rebuilt.Table.Rows().Select((r, i) => (r, i)).Single(x => x.r.Name == "v_new").i) is null,
                $"K19: direct BigQueryReader keeps held view's updated definition under lower floor and leaves new view's definition out under project floor (modules={rebuilt?.Modules}, leftOut={rebuilt?.LeftOut})");
            if (rebuilt is not null) conn.Put(rebuilt);
            pool.Budget.Release(pin);
            conn.Dispose();
            check(pool.Budget.Used == 0 && pool.Count == 0, "K19: direct BigQueryReader test drains to zero");
        }
    }

    private sealed class NamedBigQuerySource : IBigQueryIndexSource
    {
        private readonly Dictionary<(string Project, string Dataset), List<(string Name, int Columns, long Created)>> tables = [];
        public List<string> DiscoveredProjects { get; set; } = [];

        public void SetTables(string project, string dataset, List<(string Name, int Columns, long Created)> items) =>
            tables[(project, dataset)] = items;

        public string BillingProject(string connectionId) => "varia-alpha";

        public Task<BigQueryProjectDiscovery> AccessibleProjectsAsync(string connectionId, int maxProjects, CancellationToken token) =>
            Task.FromResult(new BigQueryProjectDiscovery([.. DiscoveredProjects.Take(maxProjects)], DiscoveredProjects.Count > maxProjects));

        public Task<BigQueryDatasetList> DatasetsAsync(string connectionId, string project, CancellationToken token)
        {
            var list = tables.Keys.Where(k => k.Project == project).Select(k => k.Dataset).Order(StringComparer.Ordinal).ToList();
            return Task.FromResult(new BigQueryDatasetList(list, false));
        }

        public Task<BigQueryListing> ObjectsAsync(string connectionId, string project, string dataset, CancellationToken token)
        {
            var items = tables.TryGetValue((project, dataset), out var list) ? list : [];
            var tableList = items.Select(t => new TableList.TablesData
            {
                TableReference = new TableReference { ProjectId = project, DatasetId = dataset, TableId = t.Name },
                Type = "TABLE",
                CreationTime = t.Created,
            }).ToList();
            return Task.FromResult(new BigQueryListing(tableList, [], [], false));
        }

        public Task<Table> TableAsync(string connectionId, string project, string dataset, string table, CancellationToken token)
        {
            var item = tables[(project, dataset)].Single(t => t.Name == table);
            var fields = Enumerable.Range(0, item.Columns).Select(c => new TableFieldSchema
            {
                Name = $"{table}_col_{c}",
                Type = "STRING",
                Mode = "NULLABLE",
            }).ToList();
            return Task.FromResult(new Table
            {
                TableReference = new TableReference { ProjectId = project, DatasetId = dataset, TableId = table },
                Type = "TABLE",
                CreationTime = item.Created,
                Schema = new TableSchema { Fields = fields },
            });
        }

        public Task<Routine> RoutineAsync(string connectionId, string project, string dataset, string routine, CancellationToken token) =>
            throw new NotSupportedException();

        public IAsyncEnumerable<BigQueryBulkDataset> BulkAsync(string connectionId, string project, string location, bool definitions, long? cap, BigQueryBulkBudget budget,
            Func<string, string, bool> wanted, CancellationToken token) => throw new NotSupportedException();

        public Exception Map(Exception error, string project, string? permission, CancellationToken token) => error;
    }
}
