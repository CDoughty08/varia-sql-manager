using System.Diagnostics;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// T-3a-2, the cache core (docs/index-tiering-plan.md, Tiers, Evicting and loading parts): immutable leased sibling tiers evicted in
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
        await LeaseReleaseStressAsync(check);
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
        check(IndexTiers.KindsOf(IndexProvider.SqlServer).Count == 52 && IndexTiers.KindsOf(IndexProvider.BigQuery).Count == 12
            && IndexTiers.KindsOf(IndexProvider.SqlServer).Count <= IndexTiers.MaskBits && IndexTiers.KindsOf(IndexProvider.BigQuery).Count <= IndexTiers.MaskBits,
            "T-3a-2: each provider's kinds fit the stub's 64-bit mask (52 SQL Server, 12 BigQuery)");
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
            check(db.DiskCopy == IndexDiskCopy.Stored && db.Generation > 0, $"T-3a-2: a committed save marks its copy stored at its generation ({db.Generation})");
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
        check(!search.EvictionEnabled && search.AdmissionQueue.Evict is null, "T-3a-2: eviction is off by default (the internal flag)");
        var a = search.IndexForChecks("a");
        var b = search.IndexForChecks("b");
        var units = new List<DatabaseIndex>();
        for (var i = 0; i < 6; i++)
        {
            var unit = Unit(search.Budget, search.Pool, "Db" + i, 10 + i);
            (i % 2 == 0 ? a : b).Put(unit);
            units.Add(unit);
        }
        check(search.EvictBytes(1) == 0, "T-3a-2: with the flag off nothing is evicted");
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

    // ---- 6. Leases released outside the store's gate, under stress, in both orders ----

    private static async Task LeaseReleaseStressAsync(Action<bool, string> check)
    {
        var limits = new ObjectIndexLimits();
        var budget = new IndexBudget(limits.MemoryBytes);
        var pool = new StringPool(budget);
        var namesCap = new IndexNamesCapTracker(pool, limits, () => 0);
        var conn = new ConnectionIndex(budget, pool: pool, namesCap: namesCap, connectionId: "s");
        var units = Enumerable.Range(0, 32).Select(i => Unit(budget, pool, "S" + i, 100 + i)).ToList();
        foreach (var unit in units) { conn.Put(unit); unit.MarkStored(1); }
        var storeGate = new object();
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        var errors = 0;
        var readers = Enumerable.Range(0, 4).Select(r => Task.Run(() =>
        {
            var random = new Random(r);
            while (!cts.IsCancellationRequested)
            {
                var unit = units[random.Next(units.Count)];
                // Leases are collected under the "store's" gate and released after leaving it, or taken and released outside it.
                IndexTierLease lease;
                if (random.Next(2) == 0) { lock (storeGate) lease = unit.Lease(); }
                else lease = unit.Lease();
                try { _ = lease.Table.Count; }
                catch { Interlocked.Increment(ref errors); }
                lease.Dispose();
            }
        })).ToArray();
        var evictor = Task.Run(() =>
        {
            var random = new Random(99);
            var tiers = new[] { IndexLedgerTier.Children, IndexLedgerTier.Definitions, IndexLedgerTier.Names };
            while (!cts.IsCancellationRequested) conn.Evict(units[random.Next(units.Count)], tiers[random.Next(tiers.Length)]);
        });
        var finished = Task.WhenAll([.. readers, evictor]);
        var watch = Stopwatch.StartNew();
        var done = await Task.WhenAny(finished, Task.Delay(TimeSpan.FromSeconds(30))) == finished;
        check(done && errors == 0, $"T-3a-2: leases and evictions in both lock orders run without deadlock or error ({watch.ElapsedMilliseconds} ms)");
        conn.Dispose();
        check(budget.Used == 0 && pool.Stats.Texts == 0, $"T-3a-2: lease stress drains to zero (Used={budget.Used}, texts={pool.Stats.Texts})");
    }

    // ---- Fixtures ----

    /// <summary>A pooled SQL Server unit with Names, Children (with details and a foreign key) and Definitions, charged to the budget.</summary>
    internal static DatabaseIndex Unit(IndexBudget budget, StringPool pool, string database, int salt)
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
        budget.Force(names + children + definitions);
        return new DatabaseIndex(database, pooled, names + children + definitions, modules: 1, cut: 0, pooled: true);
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
