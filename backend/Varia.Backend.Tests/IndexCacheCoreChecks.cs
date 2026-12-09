using System.Diagnostics;
using Google.Apis.Bigquery.v2.Data;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// The cache core (docs/search-index.md, Tiers, Evicting and loading parts): immutable leased sibling tiers evicted in
/// place and never through a put, texts and charges given back only when the last lease ends, split lookups, stubs with the
/// per-provider kind mask, strict least-recently-used eviction across connections through the admission queue behind the internal
/// flag, the names cap enforced in the background, a lowered limit evicting at once, parts with no saved copy never dropped, units
/// whose disk copy is gone all evictable with their cause in the stub, hydrated-only datasets evicted whole, and leases released
/// outside the store's gate under stress.
/// </summary>
internal static class IndexCacheCoreChecks
{
    public const string Argument = "--index-cache-core-checks";
    private const long MiB = 1024L * 1024;
    private static readonly string KeyBase64 = Convert.ToBase64String([.. Enumerable.Range(0, 32).Select(i => (byte)(i * 13 + 5))]);

    public static async Task RunAsync(Action<bool, string> check)
    {
        TiersLeasesAndInPlaceEviction(check);
        SplitLookups(check);
        StubsAndKindMask(check);
        await EvictionNeverSavesAndAttachAsync(check);
        await ServiceEvictionAsync(check);
        await PartLoadsAndAdoptionAsync(check);
        await DeletedColdPartAndNotifierAsync(check);
        await LeaseReleaseStressAsync(check);
        await Round1HardeningChecksAsync(check);
        await Round2HardeningChecksAsync(check);
    }

    // ---- 1. Tiers, leases, eviction in place ----

    private static void TiersLeasesAndInPlaceEviction(Action<bool, string> check)
    {
        var limits = new ObjectIndexLimits();
        var budget = new IndexBudget(limits.MemoryBytes);
        var pool = new StringPool(budget);
        var namesCap = new IndexNamesCapTracker(pool, limits, () => 0);
        var ledger = new IndexLedger();
        var conn = new ConnectionIndex(budget, pool: pool, ledger: ledger, namesCap: namesCap, connectionId: "c1");
        var db = Unit(budget, pool, "AppDb", 1);
        conn.Put(db);
        db.MarkStored(7);
        var full = db.Table;
        var charges = db.TierCharges;
        var usedBefore = budget.Used;
        check(db.Tiered && db.FullyHot && db.HotTiers == (IndexLedgerTier.Names | IndexLedgerTier.Children | IndexLedgerTier.Definitions),
            "T-3a-2: a read laid out by tier holds Names, Children and Definitions as hot sibling tiers");
        check(db.Pooled.Length == db.PooledCount && db.PooledNamesCount > 0 && db.PooledChildEnd > db.PooledNamesCount && db.PooledCount > db.PooledChildEnd,
            "T-3a-2: each tier owns its own pool slots (Names, then Children, then Definitions)");

        // A leased Children tier: the table swaps at once, but its texts and charge stay until the lease ends.
        var lease = db.Lease();
        check(lease.Hot == (IndexLedgerTier.Names | IndexLedgerTier.Children | IndexLedgerTier.Definitions) && ReferenceEquals(lease.Table, full), "T-3a-2: a lease keeps the table it saw");
        check(db.Leased(IndexLedgerTier.Children) && db.Leased(IndexLedgerTier.Names), "T-3a-2: leased tiers are seen as leased (eviction skips them)");
        var childOnly = "CHILD_ONLY_COLUMN";
        check(pool.RefCounts(childOnly).Refs == 1, "T-3a-2: a Children-only text is held once");
        var (freedNow, evicted) = conn.Evict(db, IndexLedgerTier.Children);
        check(evicted && freedNow == 0 && db.Table.ChildrenCold && db.Table.Count == db.Table.NamesCount && db.Table.Details is null,
            "T-3a-2: Children evicted in place (no detail children, no details), giving nothing back while leased");
        check(db.Bytes == charges.BaseTotal - charges.Children && budget.Used == usedBefore,
            $"T-3a-2: the evicted tier's charge leaves the unit but stays charged while leased (Bytes={db.Bytes}, Used={budget.Used})");
        check(pool.RefCounts(childOnly).Refs == 1, "T-3a-2: a leased evicted tier's texts stay in the pool until the last lease ends");
        check(lease.Table.Count == full.Count && lease.Table.Name(full.Count - 1) is not null, "T-3a-2: the leased table still reads the evicted entries");
        var poolBytes = pool.Stats.Bytes;
        lease.Dispose();
        var textsBack = poolBytes - pool.Stats.Bytes;
        check(pool.RefCounts(childOnly).Refs == 0 && textsBack > 0 && budget.Used == usedBefore - charges.Children - textsBack,
            $"T-3a-2: the last lease's end gives the texts back to the pool and the charge to the budget (Used={budget.Used}, texts={textsBack})");
        var afterFirst = budget.Used;
        lease.Dispose();
        check(budget.Used == afterFirst, "T-3a-2: a second dispose gives back nothing more");

        // Definitions, unleased: given back at once.
        var defUsed = budget.Used;
        var (defFreed, defEvicted) = conn.Evict(db, IndexLedgerTier.Definitions);
        check(defEvicted && defFreed > 0 && db.Table.DefinitionsCold && !Enumerable.Range(0, db.Table.Count).Any(db.Table.HasDefinition) && budget.Used == defUsed - defFreed,
            $"T-3a-2: Definitions evicted unleased gives its slots, texts and charge back at once ({defFreed} bytes)");
        check(!db.FullyHot && db.HotTiers == IndexLedgerTier.Names, "T-3a-2: a unit with a part evicted is not fully hot");

        // Names: the unit drops to its stub, which keeps counts and flags.
        var namesBefore = namesCap.NamesStructuralBytes;
        var stub = db.Stub;
        var (namesFreed, namesEvicted) = conn.Evict(db, IndexLedgerTier.Names);
        check(namesEvicted && namesFreed > 0 && db.Table.Count == 0 && db.StubOnly && db.Bytes > 0 && db.Bytes <= IndexStub.Bytes && db.Facts is null,
            $"T-3a-2: Names evicted leaves only the stub, still charged as one (Bytes={db.Bytes})");
        check(namesCap.NamesStructuralBytes < namesBefore && ReferenceEquals(db.Stub, stub) && stub.NamesEntries == full.NamesCount && stub.ChildEntries == full.Count - full.NamesCount,
            "T-3a-2: Names eviction lowers the names cap's total and keeps the stub's entry counts");
        check(!conn.Evict(db, IndexLedgerTier.Names).Evicted, "T-3a-2: a stub has nothing left to evict");
        conn.Dispose();
        check(budget.Used == 0 && pool.Stats.Texts == 0 && pool.NamesTextBytes == 0 && namesCap.NamesStructuralBytes == 0,
            $"T-3a-2: an evicted unit drains to zero on disconnect (Used={budget.Used}, texts={pool.Stats.Texts})");

        // Dropping a unit while a lease holds it: its texts go back when the lease ends, never before.
        var conn2 = new ConnectionIndex(budget, pool: pool, ledger: ledger, namesCap: namesCap, connectionId: "c2");
        var db2 = Unit(budget, pool, "Other", 2);
        conn2.Put(db2);
        var held = db2.Lease(IndexLedgerTier.Names);
        conn2.Dispose();
        check(pool.RefCounts("Customers_2").Refs == 1, "T-3a-2: a dropped unit's leased Names texts stay until the lease ends");
        held.Dispose();
        check(budget.Used == 0 && pool.Stats.Texts == 0, $"T-3a-2: the lease's end drains the dropped unit (Used={budget.Used}, texts={pool.Stats.Texts})");
    }

    // ---- 2. Split lookups ----

    private static void SplitLookups(Action<bool, string> check)
    {
        var limits = new ObjectIndexLimits();
        var budget = new IndexBudget(limits.MemoryBytes);
        var pool = new StringPool(budget);
        var conn = new ConnectionIndex(budget, pool: pool, connectionId: "c");
        var db = Unit(budget, pool, "AppDb", 3);
        conn.Put(db);
        db.MarkStored(1);
        var lookup = db.Lookup(budget);
        check(lookup is { HasChildren: true } && lookup.Named("Orders_3").Any() && db.LookupBytes == TableLookup.BytesFor(db.Table),
            "T-3a-2: a full lookup holds the name index and the children and foreign-key index");
        conn.Evict(db, IndexLedgerTier.Children);
        var kept = db.Lookup(budget);
        check(kept is { HasChildren: false } && kept.Named("Orders_3").Any() && db.LookupBytes == TableLookup.NamesBytesFor(db.Table) && db.LookupBytesNeeded == 0,
            "T-3a-2: the name index lives in Names and finds a table with Children evicted; the children index went with Children");
        var parent = kept!.Named("Orders_3").First();
        check(kept.Children(parent).All(at => at < db.Table.Count), "T-3a-2: children asked of a names-only lookup are scanned from the hot table");
        conn.Dispose();
        check(budget.Used == 0, "T-3a-2: split lookups drain to zero");
    }

    // ---- 3. Stubs and the kind mask ----

    private static void StubsAndKindMask(Action<bool, string> check)
    {
        check(IndexTiers.KindsOf(IndexProvider.SqlServer).Count == 62 && IndexTiers.KindsOf(IndexProvider.BigQuery).Count == 12
            && IndexTiers.KindsOf(IndexProvider.SqlServer).Count <= IndexTiers.MaskBits && IndexTiers.KindsOf(IndexProvider.BigQuery).Count <= IndexTiers.MaskBits,
            "T-3a-2: each provider's kinds fit the stub's 64-bit mask (62 SQL Server, 12 BigQuery)");
        var limits = new ObjectIndexLimits();
        var budget = new IndexBudget(limits.MemoryBytes);
        var pool = new StringPool(budget);
        var db = Unit(budget, pool, "AppDb", 4);
        db.CaseSensitive = true;
        db.DottedI = true;
        var stub = db.Stub;
        var table = db.Table;
        check(stub.Provider == IndexProvider.SqlServer && stub.KindMask == IndexTiers.KindMask(table, IndexProvider.SqlServer) && stub.CaseSensitive == true && stub.DottedI
            && stub.HasDefinitions && stub.HasDetailChildren && stub.ForeignKeys == 1 && stub.LookupBytes == TableLookup.BytesFor(table)
            && stub.Holds(new HashSet<string> { "view" }) && !stub.Holds(new HashSet<string> { "login" }),
            "T-3a-2: the stub keeps collation flags, the kind mask, tier counts and whether the unit has definitions and children");
        stub.Raise(IndexLeftOutCause.DiskSpace);
        stub.Raise(IndexLeftOutCause.Damage);
        check(stub.LeftOutCause == (IndexLeftOutCause.DiskSpace | IndexLeftOutCause.Damage), "T-3a-2: LeftOutCause keeps one bit per cause");
        new ConnectionIndex(budget, pool: pool).Abandon(db);
        check(budget.Used == 0, "T-3a-2: stub check drains");
    }

    // ---- 4. Eviction never saves; part attach by generation ----

    private static async Task EvictionNeverSavesAndAttachAsync(Action<bool, string> check)
    {
        var dir = Path.Combine(Path.GetTempPath(), "varia-t3a2-" + Guid.NewGuid().ToString("N"));
        var folder = Path.Combine(dir, IndexStoreLimits.FolderName);
        Directory.CreateDirectory(folder);
        try
        {
            var limits = new ObjectIndexLimits();
            var budget = new IndexBudget(limits.MemoryBytes);
            var pool = new StringPool(budget);
            using var store = new IndexStore();
            store.Configure(new IndexStoreConfigureArgs("encrypted", folder, 64, KeyBase64));
            await store.WaitAsync(CancellationToken.None);
            var scope = IndexStoreScope.SqlServer("server-t3a2", "sa", ownDatabase: false)!;
            var conn = new ConnectionIndex(budget, pool: pool, connectionId: "c") { Sink = store.Sink(scope) };
            var db = Unit(budget, pool, "AppDb", 5);
            db.Number = store.ReadNumber();
            conn.Put(db);
            await store.Idle();
            check(db.DiskCopy == IndexDiskCopy.Saved && db.Generation > 0, $"T-3a-2: a committed save marks its copy stored at its generation ({db.Generation})");
            var saved = store.Counts.Saved;
            conn.Evict(db, IndexLedgerTier.Children);
            conn.Evict(db, IndexLedgerTier.Definitions);
            await store.Idle();
            check(store.Counts.Saved == saved && store.QueuedReads == 0, "T-3a-2: eviction never queues a save (Sink.Held never sees a slimmed unit)");

            // A slimmed copy offered to the store again (a re-announce) is never saved.
            conn.Announce(_ => true);
            await store.Idle();
            check(store.Counts.Saved == saved, "T-3a-2: a slimmed copy announced again is not saved");

            // Attach Children and Definitions back from a load of the same generation.
            var unit = store.Find(scope, IndexUnitKind.Database, "AppDb");
            check(unit is not null && unit.Generation == db.Generation, "T-3a-2: the stored generation is the copy's");
            var loaded = store.Load(unit!, conn, limits, pool, token: CancellationToken.None).Value!;
            var usedWithLoad = budget.Used;
            check(conn.Attach(db, db.Stamp, loaded, IndexLedgerTier.Children | IndexLedgerTier.Definitions), "T-3a-2: a loaded part attaches when the read stamp matches");
            check(db.FullyHot && db.Table.Count == loaded.Table.Count && Enumerable.Range(0, db.Table.Count).Any(db.Table.HasDefinition) && budget.Used < usedWithLoad,
                $"T-3a-2: attached parts are hot again and the load's other tiers go back (Used {usedWithLoad} -> {budget.Used})");
            check(db.Lookup(budget) is { HasChildren: true }, "T-3a-2: the children index is built on first use after Children attaches");
            var stale = store.Load(store.Find(scope, IndexUnitKind.Database, "AppDb")!, conn, limits, pool, token: CancellationToken.None).Value!;
            check(!conn.Attach(db, db.Stamp + 1, stale, IndexLedgerTier.Children), "T-3a-2: a part does not attach when the read stamp moved");
            conn.Abandon(stale);
            conn.Dispose();
            check(budget.Used == 0 && pool.Stats.Texts == 0, $"T-3a-2: attach paths drain to zero (Used={budget.Used})");
        }
        finally
        {
            try { Directory.Delete(dir, recursive: true); } catch { }
        }
    }

    // ---- 5. Service eviction: the flag, LRU across connections, no saved copy, names cap, lowered limit, hydrated-only ----

    private static async Task ServiceEvictionAsync(Action<bool, string> check)
    {
        using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
        check(search.EvictionEnabled && search.AdmissionQueue.Evict is not null, "T-3b: eviction is on by default once T-3b and T-3c both land");
        var a = search.IndexForChecks("a");
        var b = search.IndexForChecks("b");
        var units = new List<DatabaseIndex>();
        for (var i = 0; i < 6; i++)
        {
            var unit = Unit(search.Budget, search.Pool, "Db" + i, 10 + i);
            (i % 2 == 0 ? a : b).Put(unit);
            units.Add(unit);
        }
        search.EvictionEnabled = false;
        check(search.AdmissionQueue.Evict is null && search.EvictBytes(1) == 0, "T-3a-2: with the flag off nothing is evicted");
        search.EvictionEnabled = true;
        check(search.AdmissionQueue.Evict is not null, "T-3a-2: the flag wires eviction into the admission queue's head");
        check(search.EvictBytes(1) == 0 && units.All(unit => unit.FullyHot), "T-3a-2: a part with no saved copy is never dropped");
        foreach (var unit in units) unit.MarkStored(1);
        // Recency across connections: touch all but Db0 and Db1 later, so they are the least recent.
        for (var i = 2; i < units.Count; i++) search.Ledger.Touch(units[i], IndexLedgerTier.All);
        var order = new List<(string, IndexLedgerTier)>();
        search.Evicting = (unit, tier) => order.Add((unit.Database, tier));
        var need = units[0].TierCharges.Children + units[0].TierCharges.Definitions;
        search.EvictBytes(need);
        check(order.Count >= 1 && order.Take(2).All(e => e.Item1 is "Db0" or "Db1") && order.All(e => e.Item2 != IndexLedgerTier.Names),
            $"T-3a-2: eviction takes the least recent units first, lower tiers before names ({string.Join(",", order)})");

        // A leased tier is skipped.
        order.Clear();
        using (units[2].Lease())
        {
            search.EvictBytes(long.MaxValue / 4);
            check(!order.Any(e => e.Item1 == "Db2") && units[2].FullyHot, "T-3a-2: a leased unit's tiers are skipped");
        }
        check(units.Where(u => u != units[2]).All(u => u.StubOnly), "T-3a-2: with enough asked, every unleased stored unit drops to its stub");

        // Refused for disk space: all evictable, the cause in the stub.
        var gone = Unit(search.Budget, search.Pool, "Gone", 40);
        a.Put(gone);
        gone.MarkDiskGone(IndexLeftOutCause.DiskSpace);
        search.EvictBytes(long.MaxValue / 4);
        check(gone.HotTiers != (IndexLedgerTier.Names | IndexLedgerTier.Children | IndexLedgerTier.Definitions) && gone.Stub.LeftOutCause.HasFlag(IndexLeftOutCause.DiskSpace),
            "T-3a-2: a unit whose disk copy is gone is evictable, and its stub says why");

        // Hydrated-only datasets: evicted whole, naming their targets.
        var told = new List<(string, int, bool)>();
        search.HydratedEvicted = (connection, targets, truncated) => told.Add((connection, targets.Count, truncated));
        search.HydratedOnlyForChecks("a", "pub-proj", "pub_ds");
        var hydrated = BigQueryUnit(search, "pub-proj", "pub_ds", 3);
        hydrated.HydratedOnly = true;
        a.Put(hydrated);
        search.EvictBytes(long.MaxValue / 4);
        check(a.Get(hydrated.Key) is null && told.Count == 1 && told[0] == ("a", 3, false), "T-3a-2: a hydrated-only dataset is evicted whole and its targets are named");

        // A lowered limit evicts at once.
        search.EvictionEnabled = false;
        var fresh = Unit(search.Budget, search.Pool, "Fresh", 50);
        fresh.MarkStored(1);
        b.Put(fresh);
        search.EvictionEnabled = true;
        search.SetMemoryLimit(ObjectIndexLimits.MinMemoryMiB * 2);
        var filler = ObjectIndexLimits.MinMemoryMiB * MiB - search.Budget.Used + 1;
        search.Budget.Force(filler);
        check(fresh.FullyHot, "T-3a-2: a unit is hot while the limit leaves room");
        search.SetMemoryLimit(ObjectIndexLimits.MinMemoryMiB);
        check(!fresh.FullyHot, "T-3a-2: lowering the limit evicts down to it at once");
        search.Budget.Release(filler);
        search.Evicting = null;
        a.Dispose();
        b.Dispose();
        check(search.Budget.Used == 0, $"T-3a-2: service eviction drains to zero (Used={search.Budget.Used})");

        // The names cap is enforced by a background evictor once the put that went past it has released every gate.
        using var small = new ObjectSearchService(new FreshnessChecks.ProfileHost(), new ObjectIndexLimits { MemoryBytes = 4 * MiB, NamesReserveBytes = MiB });
        small.EvictionEnabled = true;
        var c = small.IndexForChecks("c");
        var many = ManyNames(small.Budget, small.Pool, "Many", 8_000);
        many.MarkStored(1);
        var other = ManyNames(small.Budget, small.Pool, "Other", 8_000);
        other.MarkStored(1);
        c.Put(many);
        c.Put(other);
        var watch = Stopwatch.StartNew();
        while (small.NamesCap.Recalculate() > 0 && watch.Elapsed < TimeSpan.FromSeconds(10)) await Task.Delay(10);
        check(small.NamesCap.Recalculate() <= 0 && many.StubOnly && !other.StubOnly,
            $"T-3a-2: the background evictor enforces the names cap, least recent names first (over={small.NamesCap.Recalculate()})");
        c.Dispose();
        check(small.Budget.Used == 0, "T-3a-2: names cap check drains to zero");
    }

    // ---- 6. Part loads by generation, adopting newer generations, and epoch fencing ----

    private static async Task PartLoadsAndAdoptionAsync(Action<bool, string> check)
    {
        var dir = Path.Combine(Path.GetTempPath(), "varia-t3a2-parts-" + Guid.NewGuid().ToString("N"));
        var folder = Path.Combine(dir, IndexStoreLimits.FolderName);
        Directory.CreateDirectory(folder);
        try
        {
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            var published = new List<IndexChangedEvent>();
            long clockMs = 1_000;
            using var notifier = new IndexChangedNotifier(ev => { published.Add((IndexChangedEvent)ev); return true; }, () => clockMs);
            search.IndexChanges = notifier;
            search.EvictionEnabled = true;
            search.Store.Configure(new IndexStoreConfigureArgs("encrypted", folder, 64, KeyBase64));
            await search.Store.WaitAsync(CancellationToken.None);

            var scope = IndexStoreScope.SqlServer("srv-parts", "sa", ownDatabase: false)!;
            var c1 = search.IndexForChecks("conn-1", scope);
            var c2 = search.IndexForChecks("conn-2", scope);

            var db1 = Unit(search.Budget, search.Pool, "SalesDb", 201);
            db1.Number = search.Store.ReadNumber();
            var listingBytes = new byte[512];
            for (var i = 0; i < listingBytes.Length; i++) listingBytes[i] = (byte)(i & 0xFF);
            search.Budget.Force(listingBytes.Length);
            db1.AttachListing(listingBytes);
            c1.Put(db1);
            await search.Store.Idle();
            var gen1 = db1.Generation;
            var savesAfterGen1 = search.Store.Counts.Saved;

            // Evict Children, Definitions, and Listing; load Children back on Interactive pool and Listing on Background pool.
            c1.Evict(db1, IndexLedgerTier.Children);
            c1.Evict(db1, IndexLedgerTier.Definitions);
            c1.Evict(db1, IndexLedgerTier.Listing);
            check(!db1.IsHot(IndexLedgerTier.Children) && !db1.IsHot(IndexLedgerTier.Definitions) && !db1.IsHot(IndexLedgerTier.Listing),
                "T-3a-2: evicted Children, Definitions, and Listing cleanly");

            var childOutcome = await search.LoadPartAsync("conn-1", "SalesDb", IndexLedgerTier.Children, IndexDbPool.Interactive, IndexAdmissionPriority.Interactive);
            check(childOutcome == PartLoadOutcome.Attached && db1.IsHot(IndexLedgerTier.Children) && !db1.IsHot(IndexLedgerTier.Definitions)
                && search.Store.Counts.Saved == savesAfterGen1,
                $"T-3a-2: LoadPartAsync attaches Children by generation without re-saving (outcome={childOutcome})");
            clockMs += 600;
            notifier.Tick();
            check(published.Any(e => e.ConnectionId == "conn-1" && e.Reason == "attached" && e.Databases?.Contains("SalesDb") == true),
                "T-3a-2: part attach emits explorer.index.changed (attached) through IndexChangedNotifier");

            var listOutcome = await search.LoadPartAsync("conn-1", "SalesDb", IndexLedgerTier.Listing, IndexDbPool.Background, IndexAdmissionPriority.Background);
            check(listOutcome == PartLoadOutcome.Attached && db1.IsHot(IndexLedgerTier.Listing) && db1.Extra.Length == listingBytes.Length,
                $"T-3a-2: LoadPartAsync loads Listing blocks alone on Background pool (outcome={listOutcome}, len={db1.Extra.Length})");

            // Another connection saves a newer generation -> loading Definitions on conn-1 adopts the newer generation whole!
            var db2 = Unit(search.Budget, search.Pool, "SalesDb", 202);
            db2.Number = search.Store.ReadNumber();
            c2.Put(db2);
            await search.Store.Idle();
            var gen2 = db2.Generation;
            check(gen2 > gen1, "T-3a-2: second connection saved a newer generation");
            var savesAfterGen2 = search.Store.Counts.Saved;

            var adoptOutcome = await search.LoadPartAsync("conn-1", "SalesDb", IndexLedgerTier.Definitions, IndexDbPool.Background, IndexAdmissionPriority.Background);
            var adopted = c1.Get("SalesDb");
            check(adoptOutcome == PartLoadOutcome.Adopted && adopted is not null && !ReferenceEquals(adopted, db1) && adopted.Generation == gen2
                && adopted.Table.Rows().Any(r => r.Name == "Orders_202") && adopted.IsHot(IndexLedgerTier.Definitions) && search.Store.Counts.Saved == savesAfterGen2,
                $"T-3a-2: loading a cold part against a newer slot generation adopts the newer generation whole (outcome={adoptOutcome}, gen={adopted?.Generation})");

            // Epoch fencing: a Clear during/before load drops cold units and emits invalidated without marking.
            c1.Evict(adopted!, IndexLedgerTier.Children);
            published.Clear();
            await search.Store.ClearAsync();
            await search.Store.Idle();
            check(c1.Get("SalesDb") is null && published.Any(e => e.ConnectionId == "conn-1" && e.Reason == "invalidated"),
                "T-3a-2: Clear drops units with cold parts and emits explorer.index.changed (invalidated)");

            // BigQuery DDL mark encountered during part load -> returns Marked, drops cold parts, marks dataset stale.
            var bqScope = IndexStoreScope.BigQuery("bigquery:parts@example.com")!;
            var bqConn = search.IndexForChecks("conn-bq", bqScope);
            var bq = BigQueryUnit(search, "proj-parts", "ds_marked", 2);
            bq.StaleSeen = search.Store.StaleSeq;
            bq.Sync = new BigQuerySync(false, 0, 0, 0, "dig-1").ToBytes();
            bqConn.Put(bq);
            await search.Store.Idle();
            bqConn.Evict(bq, IndexLedgerTier.Children);
            search.Store.MarkStale(bqScope, "proj-parts", "ds_marked");
            var markOutcome = await search.LoadPartAsync("conn-bq", bq.Key, IndexLedgerTier.Children);
            check(markOutcome == PartLoadOutcome.Marked, $"T-3a-2: part load on a DDL-marked dataset returns Marked (got {markOutcome})");
            // Even after Store.Idle() lets OnUnitMarked flip DiskCopy to Gone, LoadPartAsync still returns Marked (not Partial).
            await search.Store.Idle();
            var markOutcomeAfterIdle = await search.LoadPartAsync("conn-bq", bq.Key, IndexLedgerTier.Children);
            check(bq.DiskCopy == IndexDiskCopy.Gone && markOutcomeAfterIdle == PartLoadOutcome.Marked,
                $"T-3a-2: part load on a DDL-marked dataset after OnUnitMarked sets DiskCopy=Gone still returns Marked (got {markOutcomeAfterIdle}, diskCopy={bq.DiskCopy})");

            search.Forget("conn-1");
            search.Forget("conn-2");
            search.Forget("conn-bq");
            check(search.Budget.Used == 0 && search.Pool.Stats.Texts == 0,
                $"T-3a-2: part loads and adoption drain to zero (Used={search.Budget.Used}, texts={search.Pool.Stats.Texts})");
        }
        finally
        {
            try { Directory.Delete(dir, recursive: true); } catch { }
        }
    }

    // ---- 7. Deleted-cold-part rule, 10-minute cooldown, memory-only reads, and BigQuery single-unit coordinator ----

    private static async Task DeletedColdPartAndNotifierAsync(Action<bool, string> check)
    {
        var dir = Path.Combine(Path.GetTempPath(), "varia-t3a2-dcp-" + Guid.NewGuid().ToString("N"));
        var folder = Path.Combine(dir, IndexStoreLimits.FolderName);
        Directory.CreateDirectory(folder);
        try
        {
            var now = new DateTime(2026, 11, 30, 12, 0, 0, DateTimeKind.Utc);
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost()) { UtcNow = () => now };
            var published = new List<IndexChangedEvent>();
            long clockMs = 1_000;
            using var notifier = new IndexChangedNotifier(ev => { published.Add((IndexChangedEvent)ev); return true; }, () => clockMs);
            search.IndexChanges = notifier;
            search.EvictionEnabled = true;
            search.Store.Configure(new IndexStoreConfigureArgs("encrypted", folder, 64, KeyBase64));
            await search.Store.WaitAsync(CancellationToken.None);

            var scope = IndexStoreScope.SqlServer("srv-dcp", "sa", ownDatabase: false)!;
            var conn = search.IndexForChecks("conn-dcp", scope);
            var db = Unit(search.Budget, search.Pool, "RefusedDb", 301);
            db.MarkDiskGone(IndexLeftOutCause.DiskSpace);
            conn.Put(db);
            conn.Evict(db, IndexLedgerTier.Children);
            check(db.Stub.LeftOutCause.HasFlag(IndexLeftOutCause.DiskSpace), "T-3a-2: evicted refused unit records DiskSpace in stub");

            var reads = 0;
            var lastMemoryOnly = false;
            var diskRoom = false;
            search.PredictDiskRoomForChecks = (_, _, _, _, _) => diskRoom;
            search.SingleUnitReaderForChecks = (_, _, _, memOnly, _) =>
            {
                reads++;
                lastMemoryOnly = memOnly;
                return Task.FromResult(true);
            };

            // 1. Disk full -> repeated uses answer Partial with 0 server reads.
            var r1 = await search.LoadPartAsync("conn-dcp", "RefusedDb", IndexLedgerTier.Children);
            var r2 = await search.LoadPartAsync("conn-dcp", "RefusedDb", IndexLedgerTier.Children);
            check(r1 == PartLoadOutcome.Partial && r2 == PartLoadOutcome.Partial && reads == 0,
                $"T-3a-2: repeated uses on a refused unit with disk full answer Partial without server reads (reads={reads})");

            // 2. Recorded memory need gate: free room must exceed NeededBytes.
            diskRoom = true;
            db.NeededBytes = search.Limits.MemoryBytes; // > limit/2 -> blocked
            var rNeed = await search.LoadPartAsync("conn-dcp", "RefusedDb", IndexLedgerTier.Children);
            check(rNeed == PartLoadOutcome.Partial && reads == 0, "T-3a-2: deleted-cold-part read waits when NeededBytes > limit/2");
            db.NeededBytes = 0;

            // 3. Disk predicts room -> first use triggers one whole read, second use inside 10 min answers Partial, after 10 min allows retry.
            var r3 = await search.LoadPartAsync("conn-dcp", "RefusedDb", IndexLedgerTier.Children);
            var r4 = await search.LoadPartAsync("conn-dcp", "RefusedDb", IndexLedgerTier.Children);
            check(r3 == PartLoadOutcome.Reloaded && r4 == PartLoadOutcome.Partial && reads == 1 && !lastMemoryOnly,
                $"T-3a-2: deleted-cold-part rule runs at most once per 10 minutes per unit (r3={r3}, r4={r4}, reads={reads})");
            now = now.AddMinutes(11);
            var r5 = await search.LoadPartAsync("conn-dcp", "RefusedDb", IndexLedgerTier.Children);
            check(r5 == PartLoadOutcome.Reloaded && reads == 2, $"T-3a-2: advancing past 10 minutes permits another whole read (reads={reads})");

            // 4. names_too_large: admission predicts no room -> never re-read on use.
            var hugeNames = Unit(search.Budget, search.Pool, "HugeNamesDb", 302);
            hugeNames.MarkDiskGone(IndexLeftOutCause.NamesBound);
            conn.Put(hugeNames);
            conn.Evict(hugeNames, IndexLedgerTier.Children);
            var rNamesBound = await search.LoadPartAsync("conn-dcp", "HugeNamesDb", IndexLedgerTier.Children);
            check(rNamesBound == PartLoadOutcome.Partial && reads == 2, "T-3a-2: names_too_large unit never re-reads on use");

            // 5. too_large (DiskLimit) & store-given-up: read whole for memory only (evictable, never saved) even when disk predicts no room.
            diskRoom = false;
            var hugeDisk = Unit(search.Budget, search.Pool, "HugeDiskDb", 303);
            hugeDisk.MarkDiskGone(IndexLeftOutCause.DiskLimit);
            conn.Put(hugeDisk);
            conn.Evict(hugeDisk, IndexLedgerTier.Children);
            var rDiskLimit = await search.LoadPartAsync("conn-dcp", "HugeDiskDb", IndexLedgerTier.Children);
            check(rDiskLimit == PartLoadOutcome.Reloaded && reads == 3 && lastMemoryOnly && !hugeDisk.SaveWhenHeld && hugeDisk.DiskCopy == IndexDiskCopy.Gone,
                $"T-3a-2: too_large unit reads whole for memory only (evictable, never saved) (r={rDiskLimit}, memOnly={lastMemoryOnly})");

            // 6. BigQuery single-unit read coordinator before any build has captured IBigQueryIndexSource -> answers Partial cleanly.
            search.SingleUnitReaderForChecks = null;
            diskRoom = true;
            var bqScope = IndexStoreScope.BigQuery("bigquery:dcp@example.com")!;
            var bqConn = search.IndexForChecks("conn-bq-dcp", bqScope);
            var bqDs = BigQueryUnit(search, "proj-dcp", "ds_no_src", 2);
            bqDs.MarkDiskGone(IndexLeftOutCause.DiskSpace);
            bqConn.Put(bqDs);
            bqConn.Evict(bqDs, IndexLedgerTier.Children);
            var rNoSrc = await search.LoadPartAsync("conn-bq-dcp", bqDs.Key, IndexLedgerTier.Children);
            check(rNoSrc == PartLoadOutcome.Partial, $"T-3a-2: BigQuery single-unit coordinator answers Partial before a build captures its source ({rNoSrc})");

            // 7. Hydrated-only dataset eviction emits explorer.index.changed (evicted) through IndexChangedNotifier.
            search.HydratedOnlyForChecks("conn-bq-dcp", "pub-p", "pub_d");
            var hyd = BigQueryUnit(search, "pub-p", "pub_d", 2);
            hyd.HydratedOnly = true;
            bqConn.Put(hyd);
            published.Clear();
            search.EvictBytes(long.MaxValue / 4);
            clockMs += 600;
            notifier.Tick();
            check(published.Any(e => e.ConnectionId == "conn-bq-dcp" && e.Reason == "evicted" && e.Targets?.Count == 2),
                "T-3a-2: hydrated-only eviction emits explorer.index.changed (evicted) through IndexChangedNotifier");

            search.Forget("conn-dcp");
            search.Forget("conn-bq-dcp");
            check(search.Budget.Used == 0 && search.Pool.Stats.Texts == 0,
                $"T-3a-2: deleted-cold-part checks drain to zero (Used={search.Budget.Used})");
        }
        finally
        {
            try { Directory.Delete(dir, recursive: true); } catch { }
        }
    }

    // ---- 8. Leases released outside the store's gate, under stress, against a real IndexStore ----

    private static async Task LeaseReleaseStressAsync(Action<bool, string> check)
    {
        var root = Path.Combine(Path.GetTempPath(), "varia-t3a2-stress-" + Guid.NewGuid().ToString("N"));
        var dir = Path.Combine(root, IndexStoreLimits.FolderName);
        Directory.CreateDirectory(dir);
        try
        {
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            search.EvictionEnabled = true;
            search.Store.Configure(new IndexStoreConfigureArgs("encrypted", dir, 64, KeyBase64));
            await search.Store.WaitAsync(CancellationToken.None);

            var scope = IndexStoreScope.SqlServer("srv-stress", "sa", ownDatabase: false)!;
            var bqScope = IndexStoreScope.BigQuery("stress-bq@example.com")!;
            var conn = search.IndexForChecks("s-sql", scope);
            var bqConn = search.IndexForChecks("s-bq", bqScope);

            var units = Enumerable.Range(0, 16).Select(i =>
            {
                var u = Unit(search.Budget, search.Pool, "S" + i, 100 + i);
                u.Number = search.Store.ReadNumber();
                return u;
            }).ToArray();
            foreach (var unit in units) conn.Put(unit);
            await search.Store.Idle();

            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            var errors = 0;
            // Concurrent readers leasing/disposing, writers putting & batch-saving through real IndexStore, and evictors evicting.
            var readers = Enumerable.Range(0, 3).Select(r => Task.Run(() =>
            {
                var random = new Random(r);
                while (!cts.IsCancellationRequested)
                {
                    var unit = Volatile.Read(ref units[random.Next(units.Length)]);
                    using var lease = unit.Lease();
                    try { _ = lease.Table.Count; }
                    catch { Interlocked.Increment(ref errors); }
                }
            })).ToArray();
            var evictor = Task.Run(() =>
            {
                var random = new Random(99);
                var tiers = new[] { IndexLedgerTier.Children, IndexLedgerTier.Definitions, IndexLedgerTier.Names };
                while (!cts.IsCancellationRequested)
                    conn.Evict(Volatile.Read(ref units[random.Next(units.Length)]), tiers[random.Next(tiers.Length)], skipLeased: true, requireEvictable: true);
            });
            var writer = Task.Run(() =>
            {
                var random = new Random(77);
                var salt = 500;
                while (!cts.IsCancellationRequested)
                {
                    var idx = random.Next(units.Length);
                    var fresh = Unit(search.Budget, search.Pool, "S" + idx, ++salt);
                    fresh.Number = search.Store.ReadNumber();
                    conn.Put(fresh);
                    Volatile.Write(ref units[idx], fresh);
                    var batchReads = new List<DatabaseIndex>(2);
                    for (var b = 0; b < 2; b++)
                    {
                        var ds = BigQueryUnit(search, "proj-s", "ds_" + ((salt + b) % 6), 2);
                        ds.PendingPass2 = true;
                        ds.StaleSeen = search.Store.StaleSeq;
                        bqConn.Put(ds);
                        batchReads.Add(ds);
                    }
                    search.Store.SaveBatch(bqScope, batchReads);
                }
            });
            var finished = Task.WhenAll([.. readers, evictor, writer]);
            var watch = Stopwatch.StartNew();
            var done = await Task.WhenAny(finished, Task.Delay(TimeSpan.FromSeconds(30))) == finished;
            check(done && errors == 0, $"T-3a-2: real IndexStore Put/WriteBatch/Evict/Lease stress runs without deadlock or error ({watch.ElapsedMilliseconds} ms)");
            if (!done) return;
            await search.Store.Idle();
            search.Forget("s-sql");
            search.Forget("s-bq");
            await search.Store.Idle();
            check(search.Budget.Used == 0 && search.Pool.Stats.Texts == 0,
                $"T-3a-2: real IndexStore lease stress drains to zero (Used={search.Budget.Used}, texts={search.Pool.Stats.Texts})");
        }
        finally
        {
            try { Directory.Delete(root, recursive: true); } catch { }
        }
    }

    // ---- 9. Round 1 adversarial review regression checks ----

    private static async Task Round1HardeningChecksAsync(Action<bool, string> check)
    {
        // (1) #67 #1: Concurrent Attach cannot wipe hot Children with a children:false load, nor strip lookup on no-op Attach.
        {
            var limits = new ObjectIndexLimits();
            var budget = new IndexBudget(limits.MemoryBytes);
            var pool = new StringPool(budget);
            var namesCap = new IndexNamesCapTracker(pool, limits, () => 0);
            var conn = new ConnectionIndex(budget, pool: pool, namesCap: namesCap, connectionId: "att");
            var db = Unit(budget, pool, "AttachRaceDb", 701);
            conn.Put(db);
            db.MarkStored(1);
            var fullCount = db.Table.Count;
            _ = db.Lookup(budget);
            // Evict Definitions only (Children stays hot).
            conn.Evict(db, IndexLedgerTier.Definitions);
            // Simulate a concurrent Load(..., children: false) returning ChildrenLeftOut=true with fewer rows.
            var withoutChildren = Unit(budget, pool, "AttachRaceDb", 701);
            withoutChildren.ChildrenLeftOut = true;
            var attachedBad = conn.Attach(db, db.Stamp, withoutChildren, IndexLedgerTier.Definitions);
            if (!attachedBad) conn.Abandon(withoutChildren);
            check(!attachedBad && db.IsHot(IndexLedgerTier.Children) && db.Table.Count == fullCount && !db.Table.ChildrenCold,
                "T-3a-2 R1 #67.1: Attach rejects children-less load when Children is already hot");

            // No-op Attach (all requested tiers already hot) returns false and preserves Children lookup.
            var redundant = Unit(budget, pool, "AttachRaceDb", 701);
            var attachedNoop = conn.Attach(db, db.Stamp, redundant, IndexLedgerTier.Children);
            if (!attachedNoop) conn.Abandon(redundant);
            check(!attachedNoop && db.Lookup(budget) is { HasChildren: true },
                "T-3a-2 R1 #67.1: no-op Attach returns false without stripping hot Children lookup");

            // Concurrent Evict + Attach for non-tiered (!Tiered) unit (#67 #3): no childLookup or structural leak.
            var rawTable = ObjectTable.Of([
                new IndexedObject("table", "Tables", "dbo", "T1"),
                new IndexedObject("column", "Columns", null, "C1", "table", "dbo", "T1"),
                new IndexedObject("view", "Views", "dbo", "V1", Definition: "SELECT 1")
            ]);
            var (nB, cB, dB) = rawTable.ComputeTierStructuralBytes(null, pooled: false);
            var nonTieredBytes = nB + cB + dB;
            budget.Force(nonTieredBytes);
            var nonTiered = new DatabaseIndex("NonTieredDb", rawTable, nonTieredBytes, 1, 0, pooled: false);
            conn.Put(nonTiered);
            nonTiered.MarkStored(2);
            _ = nonTiered.Lookup(budget);
            check(!nonTiered.Tiered && nonTiered.LookupBytes > 0, "T-3a-2 R1 #67.3: non-tiered unit built lookup arrays");
            var (freedNt, evictedNt) = conn.Evict(nonTiered, IndexLedgerTier.Names);
            check(evictedNt && freedNt > 0 && nonTiered.LookupBytes == 0 && nonTiered.Bytes <= IndexStub.Bytes,
                $"T-3a-2 R1 #67.3: Evict(Names) on !Tiered unit frees childLookup and Children/Definitions bytes (bytes={nonTiered.Bytes}, lookup={nonTiered.LookupBytes})");

            // #67 #2: Pinned predecessor cannot be evicted even directly through ConnectionIndex.Evict.
            var pinDb = Unit(budget, pool, "PinDb", 702);
            conn.Put(pinDb);
            pinDb.MarkStored(3);
            var pinned = conn.GetAndPin("PinDb");
            var (pinFreed, pinEvicted) = conn.Evict(pinDb, IndexLedgerTier.Children);
            check(!pinEvicted && pinFreed == 0 && pinDb.IsHot(IndexLedgerTier.Children),
                "T-3a-2 R1 #67.2: pinned rebuild predecessor rejects Evict under gate");
            conn.Unpin(pinned);
            var (_, afterUnpin) = conn.Evict(pinDb, IndexLedgerTier.Children);
            check(afterUnpin, "T-3a-2 R1 #67.2: unit evicts normally once unpinned");

            // #67 #2: skipLeased=true rejects leased tier atomically under gate.
            using (var childLease = db.Lease(IndexLedgerTier.Children))
            {
                var (_, skippedLeased) = conn.Evict(db, IndexLedgerTier.Children, skipLeased: true);
                check(!skippedLeased && db.IsHot(IndexLedgerTier.Children),
                    "T-3a-2 R1 #67.2: Evict(skipLeased:true) skips leased tier atomically under gate");
            }

            // #67 #10: ConnectionIndex.Drop defers structural + lookup bytes until the last lease disposes.
            var dropDb = Unit(budget, pool, "DropLeaseDb", 703);
            conn.Put(dropDb);
            _ = dropDb.Lookup(budget);
            var heldStructAndLookup = dropDb.Bytes + dropDb.LookupBytes;
            var usedBeforeDrop = budget.Used;
            var dropLease = dropDb.Lease();
            conn.Remove(dropDb);
            check(budget.Used == usedBeforeDrop,
                $"T-3a-2 R1 #67.10: Drop defers structural+lookup+text budget release while leased (before={usedBeforeDrop}, during={budget.Used}, struct+lkp={heldStructAndLookup})");
            dropLease.Dispose();
            check(budget.Used < usedBeforeDrop,
                $"T-3a-2 R1 #67.10: structural+lookup+text budget releases on last lease exit (before={usedBeforeDrop}, after={budget.Used})");

            conn.Dispose();
            check(budget.Used == 0 && pool.Stats.Texts == 0 && namesCap.NamesStructuralBytes == 0,
                $"T-3a-2 R1 core hardening drains cleanly to zero (Used={budget.Used}, texts={pool.Stats.Texts}, namesStruct={namesCap.NamesStructuralBytes})");
        }

        // (2) #67 #7 & #9: EvictHydrated exact freed bytes under waiting admission head + NamesCap subtracts stubs bytes.
        {
            var limits = new ObjectIndexLimits { MemoryBytes = 8 * MiB, NamesReserveBytes = 2 * MiB };
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost(), limits);
            search.EvictionEnabled = true;
            var capEmpty = search.NamesCap.CurrentCap;
            var bqConn = search.IndexForChecks("hyd-admit", IndexStoreScope.BigQuery("hyd-admit@example.com"));
            search.HydratedOnlyForChecks("hyd-admit", "p-hyd", "d_hyd");
            var hyd = BigQueryUnit(search, "p-hyd", "d_hyd", 6);
            hyd.HydratedOnly = true;
            bqConn.Put(hyd);
            var capWithOne = search.NamesCap.CurrentCap;
            check(capEmpty - capWithOne == IndexStub.Bytes || capEmpty == limits.MemoryBytes / 2,
                $"T-3a-2 R1 #67.9: NamesCap tracker subtracts ledger stub bytes (empty={capEmpty}, one={capWithOne})");
            // While leased, EvictBytes skips the hydrated-only dataset; keep the lease held while parking the waiting
            // admission head so its own initial eviction pass skips hyd and parks before we call EvictBytes(64).
            var fill = search.Budget.Free - 64;
            Task<IndexReservation?> waiterTask;
            var prevEvict = search.AdmissionQueue.Evict;
            var headParked = new ManualResetEventSlim(false);
            using (var hydLease = hyd.Lease())
            {
                var freedWhileLeased = search.EvictBytes(1024 * 1024);
                check(freedWhileLeased == 0 && ReferenceEquals(bqConn.Get(hyd.Key), hyd),
                    "T-3a-2 R1 #67.2: EvictHydrated skips leased hydrated-only dataset");
                search.Budget.Force(fill);
                search.AdmissionQueue.Evict = (need, keepFree, prio, tok) =>
                {
                    var freed = prevEvict!(need, keepFree, prio, tok);
                    headParked.Set();
                    return freed;
                };
                try
                {
                    waiterTask = search.AdmissionQueue.ReserveAsync(1024 * 1024, 0, IndexAdmissionPriority.Interactive, TimeSpan.FromSeconds(5), CancellationToken.None);
                    check(headParked.Wait(TimeSpan.FromSeconds(5)), "T-3a-2 R1 #67.7: admission head ran its initial eviction pass while hyd was leased");
                }
                finally
                {
                    search.AdmissionQueue.Evict = prevEvict;
                }
            }
            var freedExact = search.EvictBytes(64);
            check(freedExact > 100 && bqConn.Get(hyd.Key) is null,
                $"T-3a-2 R1 #67.7: EvictHydrated returns exact freed bytes even while admission head absorbs release (freed={freedExact})");
            search.Budget.Release(fill);
            using (var res = await waiterTask) { check(res is not null, "T-3a-2 R1 #67.7: admission head acquired reservation"); }
            search.Forget("hyd-admit");
            check(search.Budget.Used == 0 && search.Pool.Stats.Texts == 0,
                $"T-3a-2 R1 #67.7/#67.9 drains to zero (Used={search.Budget.Used})");
        }

        // (3) #68 #1, #5, #10, #13, #14: Real single-unit SQL & BigQuery readers, stub-only LoadPartAsync(Children),
        //     CompleteAdoption preserving Sync/StaleSeen/Number, detached single-unit token, FreeRetryRoomBytes.
        var root = Path.Combine(Path.GetTempPath(), "varia-t3a2-r1-" + Guid.NewGuid().ToString("N"));
        var dir = Path.Combine(root, IndexStoreLimits.FolderName);
        Directory.CreateDirectory(dir);
        try
        {
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            search.EvictionEnabled = true;
            search.Store.Configure(new IndexStoreConfigureArgs("encrypted", dir, 64, KeyBase64));
            await search.Store.WaitAsync(CancellationToken.None);

            // #68 #14: FreeRetryRoomBytes accounts for !EvictionEnabled and unevictable pooled texts.
            {
                var smallLimits = new ObjectIndexLimits { MemoryBytes = 256 * 1024, NamesReserveBytes = 64 * 1024 };
                using var smallSearch = new ObjectSearchService(new FreshnessChecks.ProfileHost(), smallLimits);
                smallSearch.EvictionEnabled = true;
                var connFree = smallSearch.IndexForChecks("conn-free");
                var unevict = ManyNames(smallSearch.Budget, smallSearch.Pool, "UnevictPoolDb", 600);
                connFree.Put(unevict); // DiskCopy == None => unevictable
                var roomWithEvictOn = smallSearch.FreeRetryRoomBytes();
                var pooledBytes = smallSearch.Pool.Stats.Bytes;
                smallSearch.EvictionEnabled = false;
                var roomWithEvictOff = smallSearch.FreeRetryRoomBytes();
                smallSearch.EvictionEnabled = true;
                check(pooledBytes > 80_000 && roomWithEvictOff <= smallSearch.Budget.Free,
                    $"T-3a-2 R1 #68.14: FreeRetryRoomBytes caps by budget.Free when eviction is off (off={roomWithEvictOff}, free={smallSearch.Budget.Free}, pooled={pooledBytes})");
                var withoutPoolBound = smallLimits.Shares.ReadAloneBound(IndexStub.Bytes, 0, Math.Max(0, unevict.Bytes - IndexStub.Bytes), 0, 0);
                var withPoolBound = smallLimits.Shares.ReadAloneBound(IndexStub.Bytes, 0, Math.Max(0, unevict.Bytes - IndexStub.Bytes) + pooledBytes, 0, 0);
                check(roomWithEvictOn == withPoolBound && roomWithEvictOn < withoutPoolBound,
                    $"T-3a-2 R1 #68.14: FreeRetryRoomBytes subtracts unevictable pooled text bytes (room={roomWithEvictOn}, withPool={withPoolBound}, withoutPool={withoutPoolBound}, pooled={pooledBytes})");
                smallSearch.Forget("conn-free");
            }

            // #68 #5 & #10: Stub-only LoadPartAsync(Children) attaches Names+Children cleanly, and Background pool loads Children & Listing.
            var sqlScope = IndexStoreScope.SqlServer("srv-r1", "sa", ownDatabase: false)!;
            var sqlConn = search.IndexForChecks("conn-r1-sql", sqlScope);
            var stubDb = Unit(search.Budget, search.Pool, "StubChildDb", 720);
            stubDb.Number = search.Store.ReadNumber();
            stubDb.Sync = new SqlSync(true, true, 5, 1_000, Guid.Empty, 3, new byte[32], 0).ToBytes();
            sqlConn.Put(stubDb);
            await search.Store.Idle();
            sqlConn.Evict(stubDb, IndexLedgerTier.Names);
            check(stubDb.StubOnly, "T-3a-2 R1 #68.5: StubChildDb evicted to stub");
            var loadChildOnStub = await search.LoadPartAsync("conn-r1-sql", "StubChildDb", IndexLedgerTier.Children,
                readerPool: IndexDbPool.Background, priority: IndexAdmissionPriority.Background);
            check(loadChildOnStub == PartLoadOutcome.Attached && stubDb.IsHot(IndexLedgerTier.Names) && stubDb.IsHot(IndexLedgerTier.Children),
                $"T-3a-2 R1 #68.5/#68.10: stub-only LoadPartAsync(Children, Background) attaches Names+Children ({loadChildOnStub})");

            // #68 #1 (SQL Server real single-unit path via ReadSingleSqlUnitAsync -> ReadAsync -> ReadOnceAsync):
            // slimmed unit with valid SqlSync and DiskCopy==Gone re-reads whole without skipping or cancelling an active build,
            // and DiskLimit (memoryOnly) sets SaveWhenHeld=false BEFORE Put so zero saves queue and GoneCause == DiskLimit only.
            var sqlReads = 0;
            search.SqlDatabaseReaderForChecks = (_, dbName, _, _, reader, _) =>
            {
                Interlocked.Increment(ref sqlReads);
                var fresh = Unit(search.Budget, search.Pool, dbName, 725 + sqlReads);
                fresh.Number = reader.Number;
                fresh.Sync = new SqlSync(true, true, 6, 1_000, Guid.Empty, 3, new byte[32], 0).ToBytes();
                return Task.FromResult<DatabaseIndex?>(fresh);
            };
            search.PredictDiskRoomForChecks = (_, _, _, _, _) => false;
            var tooLargeSql = Unit(search.Budget, search.Pool, "TooLargeSqlDb", 721);
            tooLargeSql.Sync = new SqlSync(true, true, 6, 1_000, Guid.Empty, 3, new byte[32], 0).ToBytes();
            tooLargeSql.MarkDiskGone(IndexLeftOutCause.DiskLimit);
            tooLargeSql.SaveWhenHeld = false;
            sqlConn.Put(tooLargeSql);
            await search.Store.Idle();
            sqlConn.Evict(tooLargeSql, IndexLedgerTier.Children);
            var savedBeforeSql = search.Store.Counts.Saved;
            var rSqlReal = await search.LoadPartAsync("conn-r1-sql", "TooLargeSqlDb", IndexLedgerTier.Children);
            await search.Store.Idle();
            var refreshedSql = sqlConn.Get("TooLargeSqlDb")!;
            check(rSqlReal == PartLoadOutcome.Reloaded && sqlReads == 1 && refreshedSql.FullyHot
                && !refreshedSql.SaveWhenHeld && refreshedSql.GoneCause == IndexLeftOutCause.DiskLimit
                && search.Store.Counts.Saved == savedBeforeSql,
                $"T-3a-2 R1 #68.1: real SQL single-unit memoryOnly read restores whole, queues zero saves, and stamps DiskLimit only (r={rSqlReal}, reads={sqlReads}, cause={refreshedSql.GoneCause}, savedDelta={search.Store.Counts.Saved - savedBeforeSql})");
            search.SqlDatabaseReaderForChecks = null;

            // #68 #1 (BigQuery real single-unit path via ReadSingleBigQueryUnitAsync against offline IBigQueryIndexSource):
            var bqScope = IndexStoreScope.BigQuery("r1-bq@example.com")!;
            var bqConn = search.IndexForChecks("conn-r1-bq", bqScope);
            var bqSource = new SingleUnitBigQuerySource("proj-r1", "ds_real", "orders_real");
            search.CaptureBigQuerySource("conn-r1-bq", bqSource);
            var bqDiskLimit = BigQueryUnit(search, "proj-r1", "ds_real", 2);
            bqDiskLimit.MarkDiskGone(IndexLeftOutCause.DiskLimit);
            bqDiskLimit.SaveWhenHeld = false;
            bqConn.Put(bqDiskLimit);
            await search.Store.Idle();
            bqConn.Evict(bqDiskLimit, IndexLedgerTier.Children);
            var savedBeforeBq = search.Store.Counts.Saved;
            var rBqReal = await search.LoadPartAsync("conn-r1-bq", bqDiskLimit.Key, IndexLedgerTier.Children);
            await search.Store.Idle();
            var refreshedBq = bqConn.Get(bqDiskLimit.Key)!;
            check(rBqReal == PartLoadOutcome.Reloaded && bqSource.ListingCalls == 1 && bqSource.TableCalls == 1
                && refreshedBq.FullyHot && !refreshedBq.SaveWhenHeld
                && refreshedBq.GoneCause == IndexLeftOutCause.DiskLimit
                && search.Store.Counts.Saved == savedBeforeBq,
                $"T-3a-2 R1 #68.1: real BigQuery single-unit memoryOnly read restores whole, queues zero saves, and stamps DiskLimit only (r={rBqReal}, list={bqSource.ListingCalls}, tbl={bqSource.TableCalls}, cause={refreshedBq.GoneCause}, savedDelta={search.Store.Counts.Saved - savedBeforeBq})");

            // #68 #13: Cancelling the first waiter of a coalesced deleted-cold-part read does NOT abort the second waiter.
            var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var gateRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            search.PredictDiskRoomForChecks = (_, _, _, _, _) => true;
            search.SingleUnitReaderForChecks = async (cid, dbName, _, _, tok) =>
            {
                started.TrySetResult();
                await gateRelease.Task.WaitAsync(tok);
                var rep = Unit(search.Budget, search.Pool, dbName, 730);
                rep.SaveWhenHeld = false;
                search.IndexOf(cid)!.Put(rep);
                return true;
            };
            var coalDb = Unit(search.Budget, search.Pool, "CoalesceCancelDb", 729);
            coalDb.MarkDiskGone(IndexLeftOutCause.DiskSpace);
            coalDb.SaveWhenHeld = false;
            sqlConn.Put(coalDb);
            sqlConn.Evict(coalDb, IndexLedgerTier.Children);
            using var firstCancel = new CancellationTokenSource();
            var waiter1 = search.LoadPartAsync("conn-r1-sql", "CoalesceCancelDb", IndexLedgerTier.Children, token: firstCancel.Token);
            await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
            var waiter2 = search.LoadPartAsync("conn-r1-sql", "CoalesceCancelDb", IndexLedgerTier.Children);
            firstCancel.Cancel();
            var firstCancelled = false;
            try { await waiter1; } catch (OperationCanceledException) { firstCancelled = true; }
            gateRelease.TrySetResult();
            var secondOutcome = await waiter2;
            check(firstCancelled && secondOutcome == PartLoadOutcome.Reloaded,
                $"T-3a-2 R1 #68.13: cancelling first coalesced waiter does not abort second waiter (firstCancelled={firstCancelled}, second={secondOutcome})");
            search.SingleUnitReaderForChecks = null;

            // #68 #5: CompleteAdoption preserves Sync, StaleSeen, and Number when adopting a newer generation.
            var adoptConn2 = search.IndexForChecks("conn-r1-adopt2", bqScope);
            var digest1 = new string('a', 32);
            var digest2 = new string('b', 32);
            var bqV1 = BigQueryUnit(search, "proj-ad", "ds_ad", 2);
            bqV1.StaleSeen = search.Store.StaleSeq;
            bqV1.Sync = new BigQuerySync(false, 0, 0, 0, digest1).ToBytes();
            bqConn.Put(bqV1);
            await search.Store.Idle();
            var bqV2 = BigQueryUnit(search, "proj-ad", "ds_ad", 3);
            bqV2.StaleSeen = search.Store.StaleSeq + 1;
            bqV2.Sync = new BigQuerySync(false, 0, 0, 0, digest2).ToBytes();
            adoptConn2.Put(bqV2);
            await search.Store.Idle();
            bqConn.Evict(bqV1, IndexLedgerTier.Children);
            var adoptedOutcome = await search.LoadPartAsync("conn-r1-bq", bqV1.Key, IndexLedgerTier.Children);
            var adoptedUnit = bqConn.Get(bqV1.Key)!;
            check(adoptedOutcome == PartLoadOutcome.Adopted && BigQuerySync.From(adoptedUnit.Sync.Span)?.Listing == digest2
                && adoptedUnit.StaleSeen != long.MaxValue,
                $"T-3a-2 R1 #68.5: CompleteAdoption preserves Sync and StaleSeen (outcome={adoptedOutcome}, digest={BigQuerySync.From(adoptedUnit.Sync.Span)?.Listing}, staleSeen={adoptedUnit.StaleSeen})");

            search.Forget("conn-r1-sql");
            search.Forget("conn-r1-bq");
            search.Forget("conn-r1-adopt2");
            await search.Store.Idle();
            check(search.Budget.Used == 0 && search.Pool.Stats.Texts == 0,
                $"T-3a-2 R1 hardening checks drain to zero (Used={search.Budget.Used}, texts={search.Pool.Stats.Texts})");
        }
        finally
        {
            try { Directory.Delete(root, recursive: true); } catch { }
        }
    }

    // ---- 10. Round 2 adversarial review regression checks (#75 #1/#4, #76 #1/#2/#3) ----

    private static async Task Round2HardeningChecksAsync(Action<bool, string> check)
    {
        var root = Path.Combine(Path.GetTempPath(), "varia-t3a2-r2-" + Guid.NewGuid().ToString("N"));
        var dir = Path.Combine(root, IndexStoreLimits.FolderName);
        Directory.CreateDirectory(dir);
        try
        {
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            search.EvictionEnabled = true;
            search.Store.Configure(new IndexStoreConfigureArgs("encrypted", dir, 64, KeyBase64));
            await search.Store.WaitAsync(CancellationToken.None);

            var sqlScope = IndexStoreScope.SqlServer("srv-r2", "sa", ownDatabase: false)!;
            var c1 = search.IndexForChecks("conn-r2-1", sqlScope);
            var c2 = search.IndexForChecks("conn-r2-2", sqlScope);

            // (a) #76 #1: Upgrading hot Definitions (ChildDefinition computed column) and hot Names (use==0 text) when Children attaches.
            const string compDefText = "([Price] * [Qty] + 42)";
            const string orphanText = "ORPHAN_USE0_TEXT_R2";
            DatabaseIndex BuildUnitWithComputedAndOrphan(string dbName)
            {
                var b = new ObjectTable.Builder();
                b.Text("dbo");
                b.Text("LineItems");
                b.Text("v_LineItems");
                b.Text(orphanText); // use == 0 -> omitted by children:false loads, included by children:true loads
                var tAt = b.Add("table", "Tables", null, "dbo", "LineItems", null, false);
                var vAt = b.Add("view", "Views", null, "dbo", "v_LineItems", null, false);
                var vDef = DefinitionText.Hold("CREATE VIEW dbo.v_LineItems AS SELECT 1 -- " + new string('v', 500));
                b.Text(vDef);
                b.SetDefinition(vAt, vDef, cut: false);
                var details = b.Details;
                var intTypeId = b.Text("int");
                var intType = details.AddType(intTypeId, -1, 56, 56, false, false);
                b.Text("LineTotal");
                var compCol = b.Add("column", "Columns", null, null, "LineTotal", null, false);
                b.Attach(compCol, tAt, false);
                details.SetTyped(compCol, intType, 4, 10, 0, 1, TypedFlags.None);
                var compDef = DefinitionText.Hold(compDefText);
                b.Text(compDef);
                b.SetDefinition(compCol, compDef, cut: false);
                var table = b.Build();
                var copies = new object?[table.Texts.Count];
                for (var i = 0; i < copies.Length; i++)
                    if (table.Texts[i] is { } text) copies[i] = search.Pool.TryAcquire(text, 0, out _, force: true, namesTier: i < table.NameTextCount);
                var pooled = table.WithTexts(copies);
                var (names, children, definitions) = pooled.ComputeTierStructuralBytes(null, true);
                search.Budget.Force(names + children + definitions);
                return new DatabaseIndex(dbName, pooled, names + children + definitions, modules: 1, cut: 0, pooled: true);
            }

            var compDb = BuildUnitWithComputedAndOrphan("ComputedUpgradeDb");
            compDb.Number = search.Store.ReadNumber();
            c1.Put(compDb);
            await search.Store.Idle();

            // Sequence A: Evict Children & Definitions -> load Definitions (children:false) -> load Children (children:true, upgrades Definitions hold!).
            c1.Evict(compDb, IndexLedgerTier.Children);
            c1.Evict(compDb, IndexLedgerTier.Definitions);
            var rDef = await search.LoadPartAsync("conn-r2-1", "ComputedUpgradeDb", IndexLedgerTier.Definitions);
            var rChildAfterDef = await search.LoadPartAsync("conn-r2-1", "ComputedUpgradeDb", IndexLedgerTier.Children);
            check(rDef == PartLoadOutcome.Attached && rChildAfterDef == PartLoadOutcome.Attached
                && search.Pool.RefCounts(compDefText).Refs >= 1
                && compDb.TierCharges.Residual == 0,
                $"T-3a-2 R2 #76.1a: attaching Children upgrades hot Definitions hold with computed-column text (rDef={rDef}, rChild={rChildAfterDef}, refs={search.Pool.RefCounts(compDefText).Refs}, residual={compDb.TierCharges.Residual})");

            // Sequence B: Evict Names to stub -> load Names (children:false, omits use==0 text) -> load Children (children:true, upgrades Names hold!).
            c1.Evict(compDb, IndexLedgerTier.Names);
            var rNames = await search.LoadPartAsync("conn-r2-1", "ComputedUpgradeDb", IndexLedgerTier.Names);
            var rChildAfterNames = await search.LoadPartAsync("conn-r2-1", "ComputedUpgradeDb", IndexLedgerTier.Children);
            check(rNames == PartLoadOutcome.Attached && rChildAfterNames == PartLoadOutcome.Attached
                && search.Pool.RefCounts(orphanText).Refs >= 1
                && compDb.TierCharges.Residual == 0,
                $"T-3a-2 R2 #76.1b: attaching Children upgrades hot Names hold with use==0 text (rNames={rNames}, rChild={rChildAfterNames}, refs={search.Pool.RefCounts(orphanText).Refs}, residual={compDb.TierCharges.Residual})");
            c1.Evict(compDb, IndexLedgerTier.Definitions);
            c1.Evict(compDb, IndexLedgerTier.Names);
            check(search.Pool.RefCounts(compDefText).Refs == 0 && search.Pool.RefCounts(orphanText).Refs == 0,
                $"T-3a-2 R2 #76.1: evicting upgraded holds releases computed-column and use==0 texts cleanly (compRefs={search.Pool.RefCounts(compDefText).Refs}, orphanRefs={search.Pool.RefCounts(orphanText).Refs})");

            // (b) #76 #2: Tiny unit (namesBase < IndexStub.Bytes) with hot Listing does not over-subtract stubCharge on Names Attach or over-release on Evict.
            var tinyBuilder = new ObjectTable.Builder();
            tinyBuilder.Text("dbo");
            tinyBuilder.Text("T");
            tinyBuilder.Add("table", "Tables", null, "dbo", "T", null, false);
            var tinyTable = tinyBuilder.Build();
            var tinyCopies = new object?[tinyTable.Texts.Count];
            for (var i = 0; i < tinyCopies.Length; i++)
                if (tinyTable.Texts[i] is { } text) tinyCopies[i] = search.Pool.TryAcquire(text, 0, out _, force: true, namesTier: true);
            var tinyPooled = tinyTable.WithTexts(tinyCopies);
            var (tinyNames, tinyChildren, tinyDefs) = tinyPooled.ComputeTierStructuralBytes(null, true);
            const int tinyListing = 4096;
            search.Budget.Force(tinyNames + tinyChildren + tinyDefs + tinyListing);
            var tinyDb = new DatabaseIndex("TinyListingDb", tinyPooled, tinyNames + tinyChildren + tinyDefs + tinyListing, modules: 0, cut: 0, pooled: true)
            {
                Extra = new byte[tinyListing],
                ListingCharge = tinyListing
            };
            tinyDb.Number = search.Store.ReadNumber();
            c1.Put(tinyDb);
            await search.Store.Idle();
            check(tinyNames < IndexStub.Bytes, $"T-3a-2 R2 #76.2: fixture tinyNames ({tinyNames}) < IndexStub.Bytes ({IndexStub.Bytes})");
            c1.Evict(tinyDb, IndexLedgerTier.Listing);
            c1.Evict(tinyDb, IndexLedgerTier.Names);
            check(tinyDb.StubOnly && tinyDb.Bytes == tinyNames,
                $"T-3a-2 R2 #76.2: stub Bytes equals tinyNames ({tinyDb.Bytes} == {tinyNames})");
            var rTinyListing = await search.LoadPartAsync("conn-r2-1", "TinyListingDb", IndexLedgerTier.Listing);
            var rTinyNames = await search.LoadPartAsync("conn-r2-1", "TinyListingDb", IndexLedgerTier.Names);
            check(rTinyListing == PartLoadOutcome.Attached && rTinyNames == PartLoadOutcome.Attached
                && tinyDb.Bytes == tinyNames + tinyListing,
                $"T-3a-2 R2 #76.2: attaching Names over stub+Listing keeps exact Bytes ({tinyDb.Bytes}, expected {tinyNames + tinyListing})");
            c1.Evict(tinyDb, IndexLedgerTier.Listing);
            check(tinyDb.Bytes == tinyNames, $"T-3a-2 R2 #76.2: evicting Listing leaves exact tinyNames ({tinyDb.Bytes} == {tinyNames})");

            // (c) #76 #3 & #75 #1: Adopting newer generation with Extra listing + Children when only Definitions was requested
            //     releases unattached ListingCharge via Unlisted and preserves true ChildrenLeftOut==false + Stub.ChildEntries > 0.
            var gen1 = Unit(search.Budget, search.Pool, "AdoptListingDb", 901);
            gen1.Number = search.Store.ReadNumber();
            c1.Put(gen1);
            await search.Store.Idle();
            const int gen2Extra = 8192;
            var gen2 = Unit(search.Budget, search.Pool, "AdoptListingDb", 902, listingBytes: gen2Extra);
            gen2.Number = search.Store.ReadNumber();
            c2.Put(gen2);
            await search.Store.Idle();

            c1.Evict(gen1, IndexLedgerTier.Children);
            c1.Evict(gen1, IndexLedgerTier.Definitions);
            var rAdopt = await search.LoadPartAsync("conn-r2-1", "AdoptListingDb", IndexLedgerTier.Definitions);
            var adopted = c1.Get("AdoptListingDb")!;
            check(rAdopt == PartLoadOutcome.Adopted
                && !adopted.ChildrenLeftOut && adopted.Stub.ChildEntries > 0 && adopted.Stub.HasDetailChildren
                && adopted.Extra.IsEmpty && adopted.ListingCharge == 0 && adopted.Bytes < gen2Extra
                && adopted.TierCharges.Residual == 0,
                $"T-3a-2 R2 #75.1/#76.3: gen adoption preserves ChildrenLeftOut=false/Stub.ChildEntries={adopted.Stub.ChildEntries} and releases unattached Extra ({adopted.Bytes} < {gen2Extra}, residual={adopted.TierCharges.Residual})");
            var rChildAfterAdopt = await search.LoadPartAsync("conn-r2-1", "AdoptListingDb", IndexLedgerTier.Children);
            check(rChildAfterAdopt == PartLoadOutcome.Attached && adopted.IsHot(IndexLedgerTier.Children),
                $"T-3a-2 R2 #75.1: Children loads cleanly after Definitions-only generation adoption ({rChildAfterAdopt})");

            // (d) #75 #4: Deleted-cold-part single-unit recovery emits PartAttached and queues notifier attached.
            var attachedUnits = new List<(string Key, IndexLedgerTier Tiers)>();
            search.PartAttached += (cid, unit, tiers) => { if (cid == "conn-r2-1") attachedUnits.Add((unit.Key, tiers)); };
            search.PredictDiskRoomForChecks = (_, _, _, _, _) => true;
            search.SqlDatabaseReaderForChecks = (_, dbName, _, _, reader, _) =>
            {
                var fresh = Unit(search.Budget, search.Pool, dbName, 910);
                fresh.Number = reader.Number;
                fresh.Sync = new SqlSync(true, true, 1, 100, Guid.Empty, 1, new byte[32], 0).ToBytes();
                return Task.FromResult<DatabaseIndex?>(fresh);
            };
            var recoverDb = Unit(search.Budget, search.Pool, "RecoverNotifyDb", 909);
            recoverDb.Sync = new SqlSync(true, true, 1, 100, Guid.Empty, 1, new byte[32], 0).ToBytes();
            recoverDb.MarkDiskGone(IndexLeftOutCause.DiskSpace);
            recoverDb.SaveWhenHeld = false;
            c1.Put(recoverDb);
            c1.Evict(recoverDb, IndexLedgerTier.Children);
            var rRecover = await search.LoadPartAsync("conn-r2-1", "RecoverNotifyDb", IndexLedgerTier.Children);
            check(rRecover == PartLoadOutcome.Reloaded
                && attachedUnits.Any(e => e.Key == "RecoverNotifyDb" && e.Tiers.HasFlag(IndexLedgerTier.Children)),
                $"T-3a-2 R2 #75.4: single-unit Reloaded emits PartAttached ({rRecover}, events={string.Join(",", attachedUnits)})");
            search.SqlDatabaseReaderForChecks = null;
            search.PredictDiskRoomForChecks = null;

            // (e) #82 #3: LoadPartAsync(..., Listing) checks adoptingNewer BEFORE LoadListingPartAsync, adopting gen 2 whole
            //     with gen 2's Extra listing attached and Children/Definitions trimmed.
            var listG1 = Unit(search.Budget, search.Pool, "AdoptListingOnlyDb", 921, listingBytes: 2048);
            listG1.Number = search.Store.ReadNumber();
            c1.Put(listG1);
            await search.Store.Idle();
            var listG2 = Unit(search.Budget, search.Pool, "AdoptListingOnlyDb", 922, listingBytes: 4096);
            var g2Extra = new byte[4096];
            g2Extra[0] = 0x5A;
            g2Extra[^1] = 0xA5;
            listG2.Extra = g2Extra;
            listG2.Number = search.Store.ReadNumber();
            c2.Put(listG2);
            await search.Store.Idle();
            c1.Evict(listG1, IndexLedgerTier.Listing);
            var rAdoptList = await search.LoadPartAsync("conn-r2-1", "AdoptListingOnlyDb", IndexLedgerTier.Listing);
            var adoptedList = c1.Get("AdoptListingOnlyDb")!;
            check(rAdoptList == PartLoadOutcome.Adopted
                && adoptedList.Generation == listG2.Generation
                && adoptedList.IsHot(IndexLedgerTier.Listing)
                && adoptedList.Extra.Length == 4096 && adoptedList.Extra.Span[0] == 0x5A && adoptedList.Extra.Span[^1] == 0xA5
                && adoptedList.TierCharges.Listing == 4096 && adoptedList.TierCharges.Residual == 0
                && !adoptedList.IsHot(IndexLedgerTier.Children) && !adoptedList.IsHot(IndexLedgerTier.Definitions),
                $"T-3a-2 R3 #82.3: Listing load across generations adopts gen 2 whole with Extra attached and trims Children/Defs (outcome={rAdoptList}, gen={adoptedList.Generation}/{listG2.Generation}, extraLen={adoptedList.Extra.Length}, listingCharge={adoptedList.TierCharges.Listing}, residual={adoptedList.TierCharges.Residual})");

            // (f) #82 #7: FreeRetryRoomBytes treats a DiskCopy.Gone non-hydrated unit as unevictable when saving is off (!Terminal).
            {
                var offLimits = new ObjectIndexLimits { MemoryBytes = 256 * 1024, NamesReserveBytes = 64 * 1024 };
                using var offSearch = new ObjectSearchService(new FreshnessChecks.ProfileHost(), offLimits);
                offSearch.EvictionEnabled = true;
                offSearch.Store.Configure(new IndexStoreConfigureArgs("disabled", dir, 64, null));
                await offSearch.Store.Idle();
                var offConn = offSearch.IndexForChecks("conn-r3-off");
                var goneOff = ManyNames(offSearch.Budget, offSearch.Pool, "GoneSavingOffDb", 400);
                goneOff.MarkDiskGone(IndexLeftOutCause.DiskSpace);
                offConn.Put(goneOff);
                var roomOff = offSearch.FreeRetryRoomBytes();
                var freedOff = offSearch.EvictBytes(1024 * 1024);
                var expectedBound = offLimits.Shares.ReadAloneBound(IndexStub.Bytes, 0, Math.Max(0, goneOff.Bytes - IndexStub.Bytes) + offSearch.Pool.Stats.Bytes, 0, 0);
                check(freedOff == 0 && roomOff == expectedBound,
                    $"T-3a-2 R3 #82.7: FreeRetryRoomBytes agrees with CanEvict for DiskCopy.Gone when saving is off (room={roomOff}, expected={expectedBound}, freed={freedOff})");
                offSearch.Forget("conn-r3-off");
            }

            // (g) #82 #4 & #86 #6: Tight budget adoption with an evictable sibling genuinely evicts the sibling using new generation's summary
            //     and adopts gen 2 without stripping definitions; AND when definitions WOULD be stripped (read.LeftOut > 0 while saved had none),
            //     adoption rejects the stripped read and evicts the old copy to its stub.
            {
                var tightLimits = new ObjectIndexLimits { MemoryBytes = 256 * 1024, NamesReserveBytes = 128 * 1024 };
                using var tightSearch = new ObjectSearchService(new FreshnessChecks.ProfileHost(), tightLimits);
                tightSearch.EvictionEnabled = true;
                // The queue head evicts on the thread pool against this wait; a starved runner can take past the product's 5 s,
                // and the check is the adoption, not the wait, which ends as soon as the sibling is evicted.
                tightSearch.PartLoadReserveTimeout = TimeSpan.FromSeconds(60);
                var tightRoot = Path.Combine(Path.GetTempPath(), "varia-t3a2-r3-tight-" + Guid.NewGuid().ToString("N"));
                var tightDir = Path.Combine(tightRoot, IndexStoreLimits.FolderName);
                Directory.CreateDirectory(tightDir);
                try
                {
                    tightSearch.Store.Configure(new IndexStoreConfigureArgs("encrypted", tightDir, 64, KeyBase64));
                    await tightSearch.Store.WaitAsync(CancellationToken.None);
                    var tc1 = tightSearch.IndexForChecks("tight-1", sqlScope);
                    var tc2 = tightSearch.IndexForChecks("tight-2", sqlScope);
                    var g1 = Unit(tightSearch.Budget, tightSearch.Pool, "TightAdoptDb", 930);
                    g1.Number = tightSearch.Store.ReadNumber();
                    tc1.Put(g1);
                    await tightSearch.Store.Idle();
                    // Save a richer gen 2 with children & definitions on tc2, then drop tc2 so only tc1 holds g1.
                    var g2 = Unit(tightSearch.Budget, tightSearch.Pool, "TightAdoptDb", 931);
                    g2.Number = tightSearch.Store.ReadNumber();
                    tc2.Put(g2);
                    await tightSearch.Store.Idle();
                    tightSearch.Forget("tight-2");
                    // Fill budget with an evictable saved sibling kept below the Names cap (so background EnforceNamesCap
                    // does not race and evict filler before pinPad is computed), then force-pin remaining free bytes so
                    // Budget.Free < adoption estimate, forcing the admission queue to genuinely evict filler during adoption.
                    var filler = ManyNames(tightSearch.Budget, tightSearch.Pool, "TightFillerDb", 250);
                    filler.Number = tightSearch.Store.ReadNumber();
                    tc1.Put(filler);
                    await tightSearch.Store.Idle();
                    tc1.Evict(g1, IndexLedgerTier.Names);
                    check(filler.FullyHot && !filler.StubOnly && tightSearch.NamesCap.RecordedOverageBytes == 0,
                        $"T-3a-2 R4 #86.6: tight-budget filler stays hot under NamesCap before adoption (hot={filler.FullyHot}, stub={filler.StubOnly}, overage={tightSearch.NamesCap.RecordedOverageBytes})");
                    var pinPad = Math.Max(0, tightSearch.Budget.Free - 2048);
                    tightSearch.Budget.Force(pinPad);
                    var rTight = await tightSearch.LoadPartAsync("tight-1", "TightAdoptDb", IndexLedgerTier.Names);
                    tightSearch.Budget.Release(pinPad);
                    var adoptedTight = tc1.Get("TightAdoptDb")!;
                    check(rTight == PartLoadOutcome.Adopted && adoptedTight.Generation == g2.Generation && adoptedTight.LeftOut == 0
                        && !filler.FullyHot && filler.StubOnly,
                        $"T-3a-2 R4 #86.6: tight-budget adoption genuinely evicts sibling and adopts gen 2 cleanly (outcome={rTight}, gen={adoptedTight.Generation}/{g2.Generation}, leftOut={adoptedTight.LeftOut}, fillerHot={filler.FullyHot}, fillerStub={filler.StubOnly}, disk={adoptedTight.DiskCopy}/{adoptedTight.GoneCause}, stub={adoptedTight.StubOnly}/{adoptedTight.Stub.LeftOutCause}, saves={tightSearch.Store.Saves}, free={tightSearch.Budget.Free}, used={tightSearch.Budget.Used})");

                    // Direct check for rejecting a definition-stripped adoption ((Flag.LeftOut == 0) && read.LeftOut > 0):
                    // build gen 2 with 30 distinct 1,500-char random view definitions (~90 KiB pooled, ~46 KiB on disk) so
                    // EstimateLoadBytes reserves ~30 KiB, while an unevictable hold leaves only ~40 KiB above NamesReserveBytes (128 KiB).
                    var tc3 = tightSearch.IndexForChecks("tight-3", sqlScope);
                    var stripG1 = Unit(tightSearch.Budget, tightSearch.Pool, "StripAdoptDb", 940);
                    stripG1.Number = tightSearch.Store.ReadNumber();
                    tc1.Put(stripG1);
                    await tightSearch.Store.Idle();

                    var sb = new ObjectTable.Builder();
                    sb.Text("dbo");
                    var rng = new Random(941);
                    var buf = new char[1500];
                    for (var i = 0; i < 30; i++)
                    {
                        var vName = "v_strip_" + i;
                        sb.Text(vName);
                        var at = sb.Add("view", "Views", null, "dbo", vName, null, false);
                        for (var k = 0; k < buf.Length; k++) buf[k] = (char)rng.Next(33, 126);
                        var def = DefinitionText.Hold("CREATE VIEW dbo." + vName + " AS SELECT 1 -- " + new string(buf));
                        sb.Text(def);
                        sb.SetDefinition(at, def, cut: false);
                    }
                    var stripTable = sb.Build();
                    var stripCopies = new object?[stripTable.Texts.Count];
                    for (var i = 0; i < stripCopies.Length; i++)
                        if (stripTable.Texts[i] is { } text) stripCopies[i] = tightSearch.Pool.TryAcquire(text, 0, out _, force: true, namesTier: i < stripTable.NameTextCount);
                    var stripPooled = stripTable.WithTexts(stripCopies);
                    var (sn, sc, sd) = stripPooled.ComputeTierStructuralBytes(null, true);
                    tightSearch.Budget.Force(sn + sc + sd);
                    var stripG2 = new DatabaseIndex("StripAdoptDb", stripPooled, sn + sc + sd, modules: 30, cut: 0, pooled: true) { Number = tightSearch.Store.ReadNumber() };
                    tc3.Put(stripG2);
                    await tightSearch.Store.Idle();
                    tightSearch.Forget("tight-3");
                    tc1.Evict(stripG1, IndexLedgerTier.Definitions);
                    // Evict other evictable units so only unevictable forced hold controls Free = NamesReserve (128 KiB) + 40 KiB.
                    tc1.Evict(adoptedTight, IndexLedgerTier.Names);
                    tc1.Evict(filler, IndexLedgerTier.Names);
                    var targetFree = tightLimits.NamesReserveBytes + 40 * 1024;
                    var holdBytes = Math.Max(0, tightSearch.Budget.Free - targetFree);
                    tightSearch.Budget.Force(holdBytes);
                    var rStrip = await tightSearch.LoadPartAsync("tight-1", "StripAdoptDb", IndexLedgerTier.Definitions);
                    tightSearch.Budget.Release(holdBytes);
                    check(rStrip == PartLoadOutcome.Partial && stripG1.StubOnly && ReferenceEquals(tc1.Get("StripAdoptDb"), stripG1),
                        $"T-3a-2 R4 #86.6: definition-stripped adoption is rejected and evicts old copy to stub (outcome={rStrip}, stubOnly={stripG1.StubOnly}, keptOld={ReferenceEquals(tc1.Get("StripAdoptDb"), stripG1)})");

                    tightSearch.Forget("tight-1");
                    await tightSearch.Store.Idle();
                    check(tightSearch.Budget.Used == 0 && tightSearch.Pool.Stats.Texts == 0,
                        $"T-3a-2 R4 #86.6 drains cleanly to zero (Used={tightSearch.Budget.Used}, texts={tightSearch.Pool.Stats.Texts})");
                }
                finally
                {
                    try { Directory.Delete(tightRoot, recursive: true); } catch { }
                }
            }

            search.Forget("conn-r2-1");
            search.Forget("conn-r2-2");
            await search.Store.Idle();
            check(search.Budget.Used == 0 && search.Pool.Stats.Texts == 0 && search.NamesCap.NamesStructuralBytes == 0,
                $"T-3a-2 R2 hardening checks drain cleanly to zero (Used={search.Budget.Used}, texts={search.Pool.Stats.Texts}, namesStruct={search.NamesCap.NamesStructuralBytes})");
        }
        finally
        {
            try { Directory.Delete(root, recursive: true); } catch { }
        }
    }

    private sealed class SingleUnitBigQuerySource(string project, string dataset, string tableName) : IBigQueryIndexSource
    {
        public int ListingCalls;
        public int TableCalls;

        public string BillingProject(string connectionId) => project;
        public Task<BigQueryProjectDiscovery> AccessibleProjectsAsync(string connectionId, int maxProjects, CancellationToken token) =>
            Task.FromResult(new BigQueryProjectDiscovery([project], false));
        public Task<BigQueryDatasetList> DatasetsAsync(string connectionId, string proj, CancellationToken token) =>
            Task.FromResult(new BigQueryDatasetList(proj == project ? [dataset] : [], false));
        public Task<BigQueryListing> ObjectsAsync(string connectionId, string proj, string ds, CancellationToken token)
        {
            Interlocked.Increment(ref ListingCalls);
            var tables = proj == project && ds == dataset
                ? new List<TableList.TablesData>
                {
                    new()
                    {
                        TableReference = new TableReference { ProjectId = project, DatasetId = dataset, TableId = tableName },
                        Type = "TABLE",
                        CreationTime = 1_700_000_000_000L
                    }
                }
                : [];
            return Task.FromResult(new BigQueryListing(tables, [], [], false));
        }
        public Task<Table> TableAsync(string connectionId, string proj, string ds, string table, CancellationToken token)
        {
            Interlocked.Increment(ref TableCalls);
            return Task.FromResult(new Table
            {
                TableReference = new TableReference { ProjectId = proj, DatasetId = ds, TableId = table },
                Type = "TABLE",
                CreationTime = 1_700_000_000_000L,
                Schema = new TableSchema
                {
                    Fields = [new TableFieldSchema { Name = "id", Type = "INT64", Mode = "REQUIRED", Description = "Primary key" }]
                }
            });
        }
        public Task<Routine> RoutineAsync(string connectionId, string proj, string ds, string routine, CancellationToken token) =>
            throw new NotSupportedException();
        public IAsyncEnumerable<BigQueryBulkDataset> BulkAsync(string connectionId, string proj, string location, bool definitions, long? cap, BigQueryBulkBudget budget,
            Func<string, string, bool> wanted, CancellationToken token) => throw new NotSupportedException();
        public Exception Map(Exception error, string proj, string? permission, CancellationToken token) => error;
    }

    // ---- Fixtures ----

    /// <summary>A pooled SQL Server unit with Names, Children (with details and a foreign key) and Definitions, charged to the budget.</summary>
    internal static DatabaseIndex Unit(IndexBudget budget, StringPool pool, string database, int salt, int listingBytes = 0)
    {
        var b = new ObjectTable.Builder();
        b.Text("dbo");
        var customers = "Customers_" + salt;
        var orders = "Orders_" + salt;
        var view = "v_Orders_" + salt;
        b.Text(customers);
        b.Text(orders);
        b.Text(view);
        var customersAt = b.Add("table", "Tables", null, "dbo", customers, null, false);
        var ordersAt = b.Add("table", "Tables", null, "dbo", orders, null, false);
        var viewAt = b.Add("view", "Views", null, "dbo", view, null, false);
        var def = DefinitionText.Hold("CREATE VIEW dbo." + view + " AS SELECT OrderId, CustomerId FROM dbo." + orders + " -- " + new string('x', 600));
        b.Text(def);
        b.SetDefinition(viewAt, def, cut: false);
        var details = b.Details;
        var intTypeId = b.Text("int");
        var intType = details.AddType(intTypeId, -1, 56, 56, false, false);
        b.Text("CustomerId");
        b.Text("OrderId");
        b.Text("CHILD_ONLY_COLUMN");
        b.Text("FK_" + salt);
        var c1 = b.Add("column", "Columns", null, null, "CustomerId", null, false);
        b.Attach(c1, customersAt, false);
        details.SetTyped(c1, intType, 4, 10, 0, 1, TypedFlags.Identity);
        var c2 = b.Add("column", "Columns", null, null, "OrderId", null, false);
        b.Attach(c2, ordersAt, false);
        details.SetTyped(c2, intType, 4, 10, 0, 1, TypedFlags.Identity);
        var c3 = b.Add("column", "Columns", null, null, "CHILD_ONLY_COLUMN", null, false);
        b.Attach(c3, ordersAt, false);
        details.SetTyped(c3, intType, 4, 10, 0, 2, TypedFlags.None);
        var fk = b.Add("key", "Keys", "foreignKey", null, "FK_" + salt, null, false);
        b.Attach(fk, ordersAt, false);
        details.StartKey(fk, customersAt);
        details.AddKeyColumn(3, 1, KeyColumnFlags.None);
        var table = b.Build();
        var copies = new object?[table.Texts.Count];
        for (var i = 0; i < copies.Length; i++)
            if (table.Texts[i] is { } text) copies[i] = pool.TryAcquire(text, 0, out _, force: true, namesTier: i < table.NameTextCount);
        var pooled = table.WithTexts(copies);
        var (names, children, definitions) = pooled.ComputeTierStructuralBytes(null, true);
        budget.Force(names + children + definitions + listingBytes);
        return new DatabaseIndex(database, pooled, names + children + definitions + listingBytes, modules: 1, cut: 0, pooled: true)
        {
            Extra = listingBytes > 0 ? new byte[listingBytes] : ReadOnlyMemory<byte>.Empty,
            ListingCharge = listingBytes
        };
    }

    /// <summary>A pooled unit of <paramref name="count"/> distinctly named tables (Names only), charged to the budget.</summary>
    internal static DatabaseIndex ManyNames(IndexBudget budget, StringPool pool, string database, int count)
    {
        var b = new ObjectTable.Builder();
        b.Text("dbo");
        for (var i = 0; i < count; i++)
        {
            var name = database + "_table_" + i.ToString("D6") + "_with_a_distinct_identifier";
            b.Text(name);
            b.Add("table", "Tables", null, "dbo", name, null, false);
        }
        var table = b.Build();
        var copies = new object?[table.Texts.Count];
        for (var i = 0; i < copies.Length; i++)
            if (table.Texts[i] is { } text) copies[i] = pool.TryAcquire(text, 0, out _, force: true, namesTier: i < table.NameTextCount);
        var pooled = table.WithTexts(copies);
        var (names, children, definitions) = pooled.ComputeTierStructuralBytes(null, true);
        budget.Force(names + children + definitions);
        return new DatabaseIndex(database, pooled, names + children + definitions, modules: 0, cut: 0, pooled: true);
    }

    /// <summary>A BigQuery dataset read through the service's pool and budget, with <paramref name="objects"/> tables.</summary>
    private static DatabaseIndex BigQueryUnit(ObjectSearchService search, string project, string dataset, int objects)
    {
        var entries = Enumerable.Range(0, objects).Select(i => new BigQueryEntry("bqTable", "bqTables", null, "t_" + i, 1_700_000_000_000L + i, null,
            Detail: new BigQueryDetail(null, 1_700_000_000_000L + i, null, [new("c", false, "STRING", true, null)]))).ToList();
        return new BigQueryReader(search.Limits, search.Pool, null).Read(project, dataset, entries, children: true, definitions: true)!;
    }
}
