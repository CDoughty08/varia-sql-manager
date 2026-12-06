using System.Diagnostics;
using Varia.Backend.BigQuery;
using Varia.Backend.Language;
using Varia.Backend.Protocol;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// Index accounting and admission (docs/search-index.md, What the limit covers, Evicting and loading parts):
/// <list type="bullet">
/// <item><see cref="StringPool"/> <c>NamesRefs</c> beside <c>Refs</c> and O(1) exact <see cref="StringPool.NamesTextBytes"/>;</item>
/// <item>Per-tier structural charges (<see cref="TierStructuralCharges"/>) reconciling identically with <see cref="DatabaseIndex.Bytes"/>;</item>
/// <item><see cref="IndexLedger"/> with its own independent lock and shared lock-free <see cref="IndexRecencyStamp"/>s;</item>
/// <item><see cref="IndexAdmissionQueue"/> ordering, fast-path, 2 s anti-starvation, demotion, release-to-head, partial handoff, and lock order;</item>
/// <item><see cref="TableLookup.BytesFor(int, int, int)"/> up-front reservations in completion, hover, and <see cref="EditorLookup"/>, plus non-blocking diagnostics fallback;</item>
/// <item><see cref="ResourceCatalog"/> pre-gate definition reservation and forced-bytes tracking;</item>
/// <item><see cref="IndexNamesCapTracker"/> recording names-cap overage in <see cref="ConnectionIndex.Put"/> without ever evicting inside <c>Put</c>;</item>
/// <item>Concurrency and lock-order stress verifying zero deadlocks and exact zero drift on drain.</item>
/// </list>
/// </summary>
internal static class IndexAccountingAdmissionChecks
{
    public const string Argument = "--index-accounting-checks";
    private const long MiB = 1024L * 1024;
    private static readonly string KeyBase64 = Convert.ToBase64String([.. Enumerable.Range(0, 32).Select(i => (byte)(i * 11 + 7))]);

    public static async Task RunAsync(Action<bool, string> check)
    {
        await StringPoolNamesRefsAndTextBytesAsync(check);
        await PerTierStructuralChargesAsync(check);
        RecencyLedgerAndSharedStamps(check);
        await AdmissionQueueOrderingAndReleasesAsync(check);
        await LookupBytesForAndNoWaitReservationAsync(check);
        await ResourceCatalogDefinitionsReservationAsync(check);
        NamesCapOverageRecordedInPut(check);
        await ConcurrencyAndLockOrderStressAsync(check);
        await Round1RegressionChecksAsync(check);
        await EvictableLedgerPredicateAndTwoPhaseChecksAsync(check);
    }

    // ---- 1. StringPool NamesRefs and exact NamesTextBytes ----

    private static async Task StringPoolNamesRefsAndTextBytesAsync(Action<bool, string> check)
    {
        var budget = new IndexBudget(64 * MiB);
        var pool = new StringPool(budget);
        const string sharedName = "dbo_shared_identifier_orders";
        const string childOnlyName = "col_only_order_amount";
        const string defOnlyText = "CREATE VIEW dbo.v_orders AS SELECT 1 AS x";
        const string resOnlyName = "sys_objects_resource_only";
        var sharedCost = StringPool.Cost(sharedName);
        var childCost = StringPool.Cost(childOnlyName);
        var defCost = StringPool.Cost(defOnlyText);

        // 1a. Acquiring non-Names (Children / Definitions / Resource) NEVER increments NamesRefs or NamesTextBytes.
        var c1 = pool.TryAcquire(childOnlyName, 0, out var cTook, namesTier: false);
        var d1 = pool.TryAcquire(defOnlyText, 0, out var dTook, namesTier: false);
        var r1 = pool.TryAcquire(resOnlyName, 0, out _, force: true, namesTier: false);
        check(c1 is not null && d1 is not null && r1 is not null, "T-3a-1: non-Names texts acquire cleanly");
        check(cTook == childCost && dTook == defCost, "T-3a-1: non-Names texts charge exact StringPool.Cost");
        check(pool.NamesTextBytes == 0, $"T-3a-1: non-Names and forced resource texts leave NamesTextBytes at 0 (got {pool.NamesTextBytes})");
        check(pool.RefCounts(childOnlyName) == (1, 0) && pool.RefCounts(defOnlyText) == (1, 0) && pool.RefCounts(resOnlyName) == (1, 0),
            "T-3a-1: non-Names texts have Refs=1, NamesRefs=0");

        // 1b. Shared string transitions across Children -> Names -> second Names -> Children release -> Names releases.
        check(pool.TryAcquire(sharedName, 0, out _, namesTier: false) is not null, "T-3a-1: shared string acquired by Children first");
        check(pool.NamesTextBytes == 0 && pool.RefCounts(sharedName) == (1, 0), "T-3a-1: shared string still 0 NamesTextBytes while only Children holds it");

        check(pool.TryAcquire(sharedName, 0, out var secondTook, namesTier: true) is not null, "T-3a-1: shared string acquired by Names (dedup hit)");
        check(secondTook == 0, "T-3a-1: dedup hit charges 0 extra budget bytes");
        check(pool.NamesTextBytes == sharedCost && pool.RefCounts(sharedName) == (2, 1),
            $"T-3a-1: Names acquire transitions NamesRefs 0->1 and adds exact {sharedCost} to NamesTextBytes (got {pool.NamesTextBytes})");

        check(pool.TryAcquire(sharedName, 0, out _, namesTier: true) is not null, "T-3a-1: second connection Names acquires shared string");
        check(pool.NamesTextBytes == sharedCost && pool.RefCounts(sharedName) == (3, 2),
            "T-3a-1: NamesRefs 1->2 does not double-count NamesTextBytes");

        // Releasing Children leaves NamesTextBytes unchanged.
        pool.Release([sharedName], namesTier: false);
        check(pool.NamesTextBytes == sharedCost && pool.RefCounts(sharedName) == (2, 2),
            "T-3a-1: releasing Children ref leaves NamesRefs=2 and NamesTextBytes unchanged");

        // Releasing first Names leaves NamesTextBytes unchanged.
        pool.Release([sharedName], namesTier: true);
        check(pool.NamesTextBytes == sharedCost && pool.RefCounts(sharedName) == (1, 1),
            "T-3a-1: releasing first Names ref leaves NamesRefs=1 and NamesTextBytes unchanged");

        // Re-acquiring as Resource (forced, non-Names) then releasing last Names drops NamesTextBytes to 0 while entry stays alive!
        check(pool.TryAcquire(sharedName, 0, out _, force: true, namesTier: false) is not null, "T-3a-1: resource set acquires shared string");
        pool.Release([sharedName], namesTier: true);
        check(pool.NamesTextBytes == 0 && pool.RefCounts(sharedName) == (1, 0) && pool.Stats.Texts == 4,
            "T-3a-1: NamesRefs 1->0 subtracts cost from NamesTextBytes even while Refs=1 keeps entry pooled");

        // Re-acquiring via AddNamesRefs transitions 0->1 again.
        pool.AddNamesRefs([sharedName]);
        check(pool.NamesTextBytes == sharedCost && pool.RefCounts(sharedName) == (1, 1),
            "T-3a-1: AddNamesRefs transitions NamesRefs 0->1 cleanly");
        pool.Release([sharedName], namesCount: 1);
        pool.Release([childOnlyName, defOnlyText, resOnlyName], namesTier: false);
        check(pool.NamesTextBytes == 0 && pool.Stats.Texts == 0 && budget.Used == 0,
            $"T-3a-1: all pool entries released cleanly (NamesTextBytes={pool.NamesTextBytes}, Texts={pool.Stats.Texts}, Used={budget.Used})");

        // 1c. BigQueryReader + IndexStore.Load + IndexFile.Load: exact NamesTextBytes and zero drift.
        var limits = new ObjectIndexLimits();
        var bqBudget = new IndexBudget(limits.MemoryBytes);
        var bqPool = new StringPool(bqBudget);
        var entries = new List<BigQueryEntry>
        {
            new("bqTable", "bqTables", null, "orders", 1_700_000_000_000L, null, Detail: new BigQueryDetail(
                Subtype: null, Modified: 1_700_000_000_000L, Definition: null,
                Columns:
                [
                    new("order_id", false, "INT64", false, "Primary key"),
                    new("orders", false, "STRING", true, "Column sharing name with table"),
                    new("unique_col_xyz", false, "NUMERIC", true, "Child-only column name")
                ],
                Rows: 100, Bytes: 4096, Description: "Orders fact table")),
            new("bqView", "bqViews", null, "v_orders", 1_700_000_000_100L, null, Detail: new BigQueryDetail(
                Subtype: null, Modified: 1_700_000_000_100L, Definition: "SELECT order_id FROM orders", Columns: []))
        };
        var bqReader = new BigQueryReader(limits, bqPool, null);
        var ds = bqReader.Read("proj-a", "sales", entries, children: true, definitions: true);
        check(ds is not null, "T-3a-1: BigQueryReader built dataset");
        var expectedNamesTextBytes = ExpectedNamesTextBytes(ds!.Table);
        check(bqPool.NamesTextBytes == expectedNamesTextBytes,
            $"T-3a-1: BigQueryReader NamesTextBytes matches table Names range exactly ({bqPool.NamesTextBytes} vs {expectedNamesTextBytes})");
        check(bqPool.RefCounts("unique_col_xyz") == (1, 0),
            "T-3a-1: child-only BigQuery column has Refs=1, NamesRefs=0");
        check(bqPool.RefCounts("orders").NamesRefs == 1 && bqPool.RefCounts("orders").Refs == 1,
            "T-3a-1: identifier shared by BigQuery table and column is in Names range once (Refs=1, NamesRefs=1)");

        // Round-trip through IndexStore (IndexUnitCodec) and verify NamesTextBytes matches on second load and drops to 0 after unload.
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-t3a1-names-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            using var store = new IndexStore();
            var folder = Path.Combine(tempDir, IndexStoreLimits.FolderName);
            Directory.CreateDirectory(folder);
            store.Configure(new IndexStoreConfigureArgs("encrypted", folder, 64, KeyBase64));
            await store.WaitAsync(CancellationToken.None);
            var scope = IndexStoreScope.BigQuery("bigquery:t3a1@example.com")!;
            var conn = new ConnectionIndex(bqBudget, pool: bqPool) { Sink = store.Sink(scope) };
            ds.Sync = new BigQuerySync(true, 2, 0, 0, "digest-1").ToBytes();
            conn.Put(ds);
            await store.Idle();

            var savedUnits = store.List(scope, out var unreadable, CancellationToken.None);
            check(unreadable == 0 && savedUnits.Count == 1, "T-3a-1: IndexStore saved and listed dataset");

            var loadBudget = new IndexBudget(limits.MemoryBytes);
            var loadPool = new StringPool(loadBudget);
            var loadConn = new ConnectionIndex(loadBudget, pool: loadPool);
            var loadedWhole = store.Load(savedUnits[0], loadConn, limits, loadPool, discovered: false, childrenFallback: false, token: CancellationToken.None);
            check(loadedWhole.Value is not null, "T-3a-1: IndexStore.Load decoded dataset whole");
            check(loadPool.NamesTextBytes == expectedNamesTextBytes,
                $"T-3a-1: IndexStore.Load whole NamesTextBytes exact ({loadPool.NamesTextBytes} vs {expectedNamesTextBytes})");
            loadConn.Put(loadedWhole.Value!);
            loadConn.Dispose();
            check(loadPool.NamesTextBytes == 0 && loadPool.Stats.Texts == 0 && loadBudget.Used == 0,
                $"T-3a-1: IndexStore.Load whole disposes with zero drift (NamesTextBytes={loadPool.NamesTextBytes}, Used={loadBudget.Used})");

            // Load without children: NamesTextBytes must STILL match Names range and release cleanly on Abandon.
            var loadConn2 = new ConnectionIndex(loadBudget, pool: loadPool);
            var loadedNamesOnly = store.Load(savedUnits[0], loadConn2, limits, loadPool, discovered: false, childrenFallback: false, token: CancellationToken.None, children: false);
            check(loadedNamesOnly.Value is not null && loadedNamesOnly.Value.ChildrenLeftOut, "T-3a-1: IndexStore.Load children:false succeeded");
            check(loadPool.NamesTextBytes == ExpectedNamesTextBytes(loadedNamesOnly.Value!.Table),
                "T-3a-1: IndexStore.Load children:false NamesTextBytes matches Names range");
            loadConn2.Abandon(loadedNamesOnly.Value!);
            check(loadPool.NamesTextBytes == 0 && loadPool.Stats.Texts == 0 && loadBudget.Used == 0,
                "T-3a-1: IndexStore.Load Abandon leaves zero pool/budget drift");

            // Legacy IndexFile round-trip.
            var legacyPath = Path.Combine(tempDir, "legacy.varia-index");
            var legacyId = System.Text.Encoding.UTF8.GetBytes("proj-a/sales");
            var saveProblem = IndexFile.SaveFile(legacyPath, ds, IndexUnitKind.Dataset, new IndexSaveOptions(IndexFileProtection.ClearText, legacyId), CancellationToken.None);
            check(saveProblem == IndexFileProblem.None, $"T-3a-1: legacy IndexFile.SaveFile succeeded ({saveProblem})");
            var legacyLoaded = IndexFile.LoadFile(legacyPath, new IndexLoadOptions(IndexFileProtection.ClearText, IndexUnitKind.Dataset, legacyId), limits, loadPool, false, CancellationToken.None);
            check(legacyLoaded.Value is not null, "T-3a-1: legacy IndexFile.LoadFile succeeded");
            check(loadPool.NamesTextBytes == expectedNamesTextBytes,
                $"T-3a-1: legacy IndexFile.LoadFile NamesTextBytes exact ({loadPool.NamesTextBytes} vs {expectedNamesTextBytes})");
            loadConn2.Abandon(legacyLoaded.Value!);
            loadConn2.Dispose();
            check(loadPool.NamesTextBytes == 0 && loadPool.Stats.Texts == 0 && loadBudget.Used == 0,
                "T-3a-1: legacy IndexFile.LoadFile Abandon leaves zero pool/budget drift");

            conn.Dispose();
            check(bqPool.NamesTextBytes == 0 && bqPool.Stats.Texts == 0 && bqBudget.Used == 0,
                "T-3a-1: BigQuery ConnectionIndex.Dispose leaves zero pool/budget drift");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static long ExpectedNamesTextBytes(ObjectTable table)
    {
        var seen = new HashSet<object>(ReferenceEqualityComparer.Instance);
        long total = 0;
        var limit = table.TextsTiered ? table.NameTextCount : table.Texts.Count;
        for (var i = 0; i < limit; i++)
            if (table.Texts[i] is { } text && seen.Add(text))
                total += StringPool.Cost(text);
        return total;
    }

    // ---- 2. Per-tier structural charges ----

    private static async Task PerTierStructuralChargesAsync(Action<bool, string> check)
    {
        var limits = new ObjectIndexLimits();
        var budget = new IndexBudget(limits.MemoryBytes);
        var pool = new StringPool(budget);

        // 2a. SQL Server table with Names, Children (ObjectDetails + FK), Definitions, Listing (Extra), and Lookup arrays.
        var table = BuildSqlTableWithDetails(includeChildren: true, includeDefinitions: true);
        var (names, childrenBase, defs) = table.ComputeTierStructuralBytes(facts: null, pooled: true);
        var listingBytes = 1024;
        var listing = new byte[listingBytes];
        for (var i = 0; i < listing.Length; i++) listing[i] = (byte)(i & 0xFF);
        var totalBase = names + childrenBase + defs + listingBytes;
        check(budget.TryTake(totalBase), "T-3a-1: took base bytes for SQL unit");
        var pooledCopies = AcquireTableTexts(pool, table);
        var db = new DatabaseIndex("AppDb", table.WithTexts(pooledCopies), totalBase, modules: 1, cut: 0, pooled: true)
        {
            Extra = listing
        };

        var c0 = db.TierCharges;
        check(c0.Names == names && c0.Names > 0, $"T-3a-1: SQL Names structural bytes exact ({c0.Names})");
        check(c0.Children == childrenBase && c0.Children > 0, $"T-3a-1: SQL Children structural bytes exact ({c0.Children})");
        check(c0.Definitions == defs && c0.Definitions > 0, $"T-3a-1: SQL Definitions structural bytes exact ({c0.Definitions})");
        check(c0.Listing == listingBytes, $"T-3a-1: SQL Listing structural bytes exact ({c0.Listing})");
        check(c0.Lookup == 0 && c0.Residual == 0, $"T-3a-1: SQL initial Lookup=0, Residual=0 (Lookup={c0.Lookup}, Residual={c0.Residual})");
        check(c0.BaseTotal == db.Bytes && c0.Total == db.Bytes + db.LookupBytes,
            $"T-3a-1: SQL TierCharges reconcile with Bytes ({c0.BaseTotal} == {db.Bytes})");

        // Build lookup arrays lazily -> Children and Lookup reflect exact TableLookup.BytesFor, Residual remains 0.
        var expectedLookup = TableLookup.BytesFor(db.Table);
        check(!db.HasLookup && db.LookupBytesNeeded == expectedLookup, "T-3a-1: lookup not built eagerly; LookupBytesNeeded matches TableLookup.BytesFor");
        var builtLookup = db.Lookup(budget);
        check(builtLookup is not null && db.HasLookup && db.LookupBytesNeeded == 0 && db.LookupBytes == expectedLookup,
            "T-3a-1: lazy lookup builds once and charges exact LookupBytes");
        var c1 = db.TierCharges;
        // T-3a-2 splits the arrays by tier: the name index is the Names tier's, the children and foreign-key index the Children tier's.
        var namesLookup = TableLookup.NamesBytesFor(db.Table);
        check(c1.Lookup == expectedLookup && c1.Names == names + namesLookup && c1.Children == childrenBase + expectedLookup - namesLookup && c1.Residual == 0
            && c1.BaseTotal == db.Bytes && c1.Total == db.Bytes + db.LookupBytes,
            "T-3a-1: TierCharges reconcile identically after lookup arrays are built");

        // Put into ConnectionIndex, discard Extra -> Listing drops to 0, Bytes drops by listingBytes, budget releases listingBytes, zero drift.
        var conn = new ConnectionIndex(budget, pool: pool);
        conn.Put(db);
        var usedBeforeDiscard = budget.Used;
        var droppedExtra = db.DiscardExtra(budget);
        check(droppedExtra == listingBytes && db.Extra.IsEmpty, "T-3a-1: DiscardExtra drops exact listing bytes");
        check(budget.Used == usedBeforeDiscard - listingBytes, "T-3a-1: DiscardExtra releases listing bytes to budget");
        var c2 = db.TierCharges;
        check(c2.Listing == 0 && c2.Residual == 0 && c2.BaseTotal == db.Bytes && c2.Total == db.Bytes + db.LookupBytes,
            "T-3a-1: TierCharges reconcile identically with Residual=0 after DiscardExtra");

        conn.Dispose();
        check(budget.Used == 0 && pool.NamesTextBytes == 0 && pool.Stats.Texts == 0,
            $"T-3a-1: SQL unit dispose releases every byte cleanly (Used={budget.Used})");

        // 2b. BigQuery dataset with dense BigQueryFacts, shard group, column descriptions, and definitions.
        var bqEntries = new List<BigQueryEntry>
        {
            new("bqTable", "bqTables", null, "events_20260101", 1_700_000_000_000L, null,
                Shards: new BigQueryShardsDto("events_", 2, "20260101", "20260102"),
                Detail: new BigQueryDetail(
                    Subtype: null, Modified: 1_700_000_000_000L, Definition: null,
                    Columns: [new("ts", false, "TIMESTAMP", false, "Event timestamp"), new("user_id", false, "STRING", true, "User id")],
                    Rows: 500, Bytes: 8192, Partitioning: "DAY(ts)", Clustering: "user_id", Description: "Daily events")),
            new("bqView", "bqViews", null, "v_events", 1_700_000_000_002L, null,
                Detail: new BigQueryDetail(
                    Subtype: null, Modified: 1_700_000_000_002L, Definition: "SELECT ts, user_id FROM events_20260101", Columns: []))
        };
        var bqReader = new BigQueryReader(limits, pool, null);
        var bqDs = bqReader.Read("proj-bq", "analytics", bqEntries, children: true, definitions: true)!;
        var bqCharges = bqDs.TierCharges;
        check(bqCharges.Names > 0 && bqCharges.Children > 0 && bqCharges.Definitions > 0 && bqCharges.Listing == 0 && bqCharges.Residual == 0,
            $"T-3a-1: BigQuery TierCharges non-zero per present tier with Residual=0 ({bqCharges})");
        check(bqCharges.BaseTotal == bqDs.Bytes && bqCharges.Total == bqDs.Bytes,
            $"T-3a-1: BigQuery TierCharges reconcile identically with Bytes ({bqCharges.BaseTotal} == {bqDs.Bytes})");

        // Store round-trip preserves exact TierCharges reconciliation with Residual == 0.
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-t3a1-tiers-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            using var store = new IndexStore();
            var folder = Path.Combine(tempDir, IndexStoreLimits.FolderName);
            Directory.CreateDirectory(folder);
            store.Configure(new IndexStoreConfigureArgs("encrypted", folder, 64, KeyBase64));
            await store.WaitAsync(CancellationToken.None);
            var scope = IndexStoreScope.BigQuery("bigquery:tiers@example.com")!;
            var bqConn = new ConnectionIndex(budget, pool: pool) { Sink = store.Sink(scope) };
            bqDs.Sync = new BigQuerySync(true, bqEntries.Count, 0, 0, "dig-bq").ToBytes();
            bqConn.Put(bqDs);
            await store.Idle();

            var units = store.List(scope, out _, CancellationToken.None);
            var loaded = store.Load(units[0], bqConn, limits, pool, discovered: false, childrenFallback: false, token: CancellationToken.None);
            check(loaded.Value is not null, "T-3a-1: BigQuery unit reloaded from IndexStore");
            var rc = loaded.Value!.TierCharges;
            check(rc.Names == bqCharges.Names && rc.Children == bqCharges.Children && rc.Definitions == bqCharges.Definitions
                && rc.Listing == 0 && rc.Residual == 0 && rc.BaseTotal == loaded.Value.Bytes,
                $"T-3a-1: reloaded BigQuery TierCharges match original identically ({rc} vs {bqCharges})");
            bqConn.Abandon(loaded.Value);
            bqConn.Dispose();
            check(budget.Used == 0 && pool.NamesTextBytes == 0 && pool.Stats.Texts == 0,
                $"T-3a-1: BigQuery tier charges test drains to 0 (Used={budget.Used})");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    // ---- 3. Recency ledger and shared Interlocked stamps ----

    private static void RecencyLedgerAndSharedStamps(Action<bool, string> check)
    {
        var limits = new ObjectIndexLimits();
        var budget = new IndexBudget(limits.MemoryBytes);
        var pool = new StringPool(budget);
        var ledger = new IndexLedger();
        using var store = new IndexStore();
        var scope = IndexStoreScope.SqlServer("server-1", "sa", ownDatabase: false)!;

        var conn1 = new ConnectionIndex(budget, pool: pool, ledger: ledger, connectionId: "conn-1") { Sink = store.Sink(scope) };
        var conn2 = new ConnectionIndex(budget, pool: pool, ledger: ledger, connectionId: "conn-2") { Sink = store.Sink(scope) };

        DatabaseIndex MakeUnit(string name)
        {
            var t = BuildSqlTableWithDetails(includeChildren: true, includeDefinitions: true);
            var (n, c, d) = t.ComputeTierStructuralBytes(null, pooled: true);
            var bytes = n + c + d;
            budget.TryTake(bytes);
            var copies = AcquireTableTexts(pool, t);
            return new DatabaseIndex(name, t.WithTexts(copies), bytes, modules: 1, cut: 0, pooled: true);
        }

        var db1A = MakeUnit("Alpha");
        var db2A = MakeUnit("Alpha");
        var db1B = MakeUnit("Beta");

        conn1.Put(db1A);
        conn2.Put(db2A);
        conn1.Put(db1B);

        check(ReferenceEquals(db1A.Recency, db2A.Recency),
            "T-3a-1: two connections with same store scope share the exact same IndexRecencyStamp for unit Alpha");
        check(!ReferenceEquals(db1A.Recency, db1B.Recency),
            "T-3a-1: distinct units Alpha and Beta have separate recency stamps");
        check(ledger.Count == 3 && ledger.SharedStampCount == 2,
            $"T-3a-1: ledger tracks 3 held copies and 2 shared stamps (Count={ledger.Count}, Stamps={ledger.SharedStampCount})");

        // Initial stamps: Alpha was registered before Beta, so Alpha is older than Beta.
        var alphaBeforeSearch = db1A.Recency.NamesStamp;
        var betaBeforeSearch = db1B.Recency.NamesStamp;
        check(betaBeforeSearch > alphaBeforeSearch, "T-3a-1: newer Put gets higher initial recency tick");

        // Searching on conn2 stamps Alpha's shared stamp via Interlocked without taking ledger lock, visible on conn1 immediately!
        var searchQuery = new SearchQuery("Orders", CaseSensitive: false, WholeWord: false, Regex: false, Names: true, Definitions: true, Kinds: null, Database: null, Limit: 50);
        var (matcher, _) = SearchMatcher.Create("Orders", false, false, false, limits.MatchTimeout);
        var emptyStatus = new ObjectIndexStatus("ready", 1, 1, 1, 0, 0, [], true);
        var searchResult = IndexSearch.Run(conn2, searchQuery, matcher!, limits, emptyStatus, CancellationToken.None, ledger);
        check(searchResult.Hits.Count > 0, "T-3a-1: IndexSearch found matches on conn2");
        check(db1A.Recency.NamesStamp > betaBeforeSearch && db1A.Recency.DefinitionsStamp > betaBeforeSearch,
            "T-3a-1: searching conn2 stamped shared Alpha Names & Definitions recency visible on conn1");

        // Now Beta's Children & Definitions are strictly older than Alpha's! PickVictims must pick Beta first.
        var victims = ledger.PickVictims(allowedTiers: IndexLedgerTier.Definitions | IndexLedgerTier.Children);
        check(victims.Count > 0 && victims[0].Entry.Unit.Database == "Beta",
            $"T-3a-1: PickVictims orders strictly LRU (expected Beta first, got {victims.FirstOrDefault().Entry?.Unit.Database})");

        // IndexLookup on Beta stamps Beta's Names and Children above Alpha.
        var lookup = new IndexLookup(conn1, budget, building: false, new LookupLedger().Snapshot(), ledger: ledger);
        var found = lookup.Objects("Beta", "dbo", "Orders");
        check(found.Value.Count > 0, "T-3a-1: IndexLookup found Orders in Beta");
        var cols = lookup.Columns(found.Value[0]);
        check(cols.Count > 0, "T-3a-1: IndexLookup resolved columns in Beta");
        check(db1B.Recency.ChildrenStamp > db1A.Recency.ChildrenStamp,
            "T-3a-1: IndexLookup.Columns stamped Beta Children recency above Alpha");

        // BigQueryLookup stamps dataset recency too.
        var bqReader = new BigQueryReader(limits, pool, null);
        var bqDs = bqReader.Read("p1", "d1",
            [new("bqTable", "bqTables", null, "t1", 1, null, Detail: new BigQueryDetail(null, 1, null, [new("c1", false, "INT64", true, null)]))],
            children: true, definitions: false)!;
        conn1.Put(bqDs);
        var bqBefore = bqDs.Recency.ChildrenStamp;
        var bqLookup = new BigQueryLookup("p1", [], [bqDs], null, [], false, true, budget, () => { }, ledger: ledger);
        var bqObj = bqLookup.Object(bqLookup.Dataset("p1", "d1"), "t1");
        check(bqObj is not null, "T-3a-1: BigQueryLookup.Object resolved t1");
        var bqCols = bqLookup.Columns(bqObj!.Value);
        check(bqCols.Count == 1 && bqDs.Recency.ChildrenStamp > bqBefore,
            "T-3a-1: BigQueryLookup.Columns stamps dataset Children recency");

        // Disposing conn1 leaves conn2's Alpha stamp alive; disposing conn2 drains ledger & shared stamps to 0.
        conn1.Dispose();
        check(ledger.Count == 1 && ledger.SharedStampCount == 1,
            $"T-3a-1: disposing conn1 keeps conn2's shared Alpha stamp alive (Count={ledger.Count}, Stamps={ledger.SharedStampCount})");
        conn2.Dispose();
        check(ledger.Count == 0 && ledger.SharedStampCount == 0 && budget.Used == 0,
            $"T-3a-1: disposing all connections drains ledger and stamps to 0 (Count={ledger.Count}, Stamps={ledger.SharedStampCount}, Used={budget.Used})");
    }

    // ---- 4. Admission queue ordering, starvation, demotion, releases, handoff, coordinator ----

    private static async Task AdmissionQueueOrderingAndReleasesAsync(Action<bool, string> check)
    {
        // 4a. Fast-path rule & release-to-head.
        {
            var now = TimeSpan.Zero;
            var budget = new IndexBudget(1000);
            var queue = new IndexAdmissionQueue(budget, clock: () => now);
            check(budget.TryTake(700), "T-3a-1: seed budget to 700/1000");

            var tI1 = queue.ReserveAsync(500, priority: IndexAdmissionPriority.Interactive, timeout: TimeSpan.FromSeconds(5));
            check(!tI1.IsCompleted && queue.QueuedCount == 1 && budget.Used == 1000,
                "T-3a-1: interactive head absorbs already-free 300 bytes and waits for remaining 200");

            budget.Release(100);
            check(!tI1.IsCompleted && budget.Used == 1000 && !budget.TryTake(1),
                "T-3a-1: IndexBudget.Release directs freed bytes to head, preventing non-head stealing");
            check(queue.BytesDirectedToHead == 100 && queue.ReleasesDirected == 1,
                $"T-3a-1: admission queue tracks directed bytes (Bytes={queue.BytesDirectedToHead}, Count={queue.ReleasesDirected})");

            budget.Release(100);
            using var resI1 = await tI1.WaitAsync(TimeSpan.FromSeconds(5));
            check(resI1 is not null && resI1.Remaining == 500 && queue.QueuedCount == 0,
                "T-3a-1: head I1 admitted as soon as directed releases meet its reservation");

            resI1!.Dispose();
            budget.Release(500);
            check(budget.Used == 0, $"T-3a-1: budget returns cleanly to 0 (Used={budget.Used})");
        }

        // 4b. Background fast-path blocked when interactive is queued.
        {
            var now = TimeSpan.Zero;
            var budget = new IndexBudget(1000);
            var queue = new IndexAdmissionQueue(budget, clock: () => now);
            check(budget.TryTake(600), "T-3a-1: seed 600/1000");

            var tI1 = queue.ReserveAsync(300, keepFree: 300, priority: IndexAdmissionPriority.Interactive, timeout: TimeSpan.FromSeconds(5));
            check(!tI1.IsCompleted && queue.QueuedCount == 1 && budget.Used == 700, "T-3a-1: head with keepFree leaves keepFree bytes free");

            var bgFast = queue.TryReserveImmediate(50, keepFree: 0, priority: IndexAdmissionPriority.Background);
            check(bgFast is null, "T-3a-1: background cannot fast-path while interactive waiter is queued");

            using var intFast = queue.TryReserveImmediate(50, keepFree: 0, priority: IndexAdmissionPriority.Interactive);
            check(intFast is not null && intFast.Remaining == 50, "T-3a-1: interactive CAN fast-path into already-free room");

            intFast!.Dispose();
            budget.Release(200);
            using var rI1 = await tI1.WaitAsync(TimeSpan.FromSeconds(5));
            check(rI1 is not null, "T-3a-1: head with keepFree admitted once directed releases meet needed");
            rI1!.Dispose();
            budget.Release(400);
            check(budget.Used == 0, $"T-3a-1: 4b budget returns to 0 (Used={budget.Used})");
        }

        // 4c. Priority ordering, FIFO within tier, and 2 s background anti-starvation (deterministic fake clock).
        {
            var now = TimeSpan.Zero;
            var budget = new IndexBudget(1000);
            var queue = new IndexAdmissionQueue(budget, clock: () => now);
            check(budget.TryTake(1000), "T-3a-1: fill budget 1000/1000");

            var tHead = queue.ReserveAsync(200, priority: IndexAdmissionPriority.Interactive, timeout: TimeSpan.FromSeconds(5));

            var tB1 = queue.ReserveAsync(100, priority: IndexAdmissionPriority.Background, timeout: TimeSpan.FromSeconds(5));
            now = TimeSpan.FromMilliseconds(500);
            var tI1 = queue.ReserveAsync(150, priority: IndexAdmissionPriority.Interactive, timeout: TimeSpan.FromSeconds(5));
            now = TimeSpan.FromMilliseconds(600);
            var tB2 = queue.ReserveAsync(100, priority: IndexAdmissionPriority.Background, timeout: TimeSpan.FromSeconds(5));
            now = TimeSpan.FromMilliseconds(1000);
            var tI2 = queue.ReserveAsync(100, priority: IndexAdmissionPriority.Interactive, timeout: TimeSpan.FromSeconds(5));

            // At t=1.0s (< 2s): releasing 250 admits H (200) and promotes I1 (interactive ahead of older B1) with 50/150 held.
            budget.Release(250);
            using var rHead = await tHead.WaitAsync(TimeSpan.FromSeconds(5));
            check(rHead is not null && !tI1.IsCompleted && !tB1.IsCompleted && !tI2.IsCompleted,
                "T-3a-1: before 2 s threshold, interactive I1 is promoted to head ahead of older background B1");

            // Advance clock to t=2.1s while I1 is still head: B1 has now waited 2.1s >= 2s (and arrived before I2 at t=1.0s); B2 waited 1.5s (< 2s).
            now = TimeSpan.FromMilliseconds(2100);
            // Release 200: 100 completes I1, then PromoteNextLocked(2.1s) picks B1 ahead of I2, and the remaining 100 admits B1!
            budget.Release(200);
            using var rI1 = await tI1.WaitAsync(TimeSpan.FromSeconds(5));
            using var rB1 = await tB1.WaitAsync(TimeSpan.FromSeconds(5));
            check(rI1 is not null && rB1 is not null && !tI2.IsCompleted && !tB2.IsCompleted,
                "T-3a-1: after >= 2 s wait, background B1 goes ahead of interactive I2 that arrived after it");

            budget.Release(100);
            using var rI2 = await tI2.WaitAsync(TimeSpan.FromSeconds(5));
            check(rI2 is not null && !tB2.IsCompleted, "T-3a-1: interactive I2 still goes ahead of non-starved B2");

            budget.Release(100);
            using var rB2 = await tB2.WaitAsync(TimeSpan.FromSeconds(5));
            check(rB2 is not null, "T-3a-1: remaining background B2 admitted");

            rHead!.Dispose(); rI1!.Dispose(); rB1!.Dispose(); rI2!.Dispose(); rB2!.Dispose();
            budget.Release(350);
            check(budget.Used == 0, $"T-3a-1: 4c budget returns to 0 (Used={budget.Used})");
        }

        // 4d. DemoteToBackground: active head yields slot and hands partial bytes to waiting interactive.
        {
            var now = TimeSpan.Zero;
            var budget = new IndexBudget(1000);
            var queue = new IndexAdmissionQueue(budget, clock: () => now);
            check(budget.TryTake(1000), "T-3a-1: fill budget 1000/1000");

            var headTicket = queue.Enqueue(300, priority: IndexAdmissionPriority.Interactive, timeout: TimeSpan.FromSeconds(5));
            var waiterTicket = queue.Enqueue(150, priority: IndexAdmissionPriority.Interactive, timeout: TimeSpan.FromSeconds(5));
            check(headTicket.IsHead && !waiterTicket.IsHead, "T-3a-1: first enqueue is head");

            budget.Release(150);
            check(!headTicket.Task.IsCompleted && !waiterTicket.Task.IsCompleted, "T-3a-1: head holds 150/300 partial bytes");

            headTicket.DemoteToBackground();
            check(headTicket.Priority == IndexAdmissionPriority.Background, "T-3a-1: demoted ticket has Background priority");
            using var rWaiter = await waiterTicket.Task.WaitAsync(TimeSpan.FromSeconds(5));
            check(rWaiter is not null && rWaiter.Remaining == 150 && !headTicket.Task.IsCompleted,
                "T-3a-1: demoting active head yields head and hands accumulated partial bytes to waiting interactive");

            budget.Release(300);
            using var rDemoted = await headTicket.Task.WaitAsync(TimeSpan.FromSeconds(5));
            check(rDemoted is not null && rDemoted.Remaining == 300, "T-3a-1: demoted ticket eventually admitted as background");

            rWaiter!.Dispose(); rDemoted!.Dispose();
            budget.Release(550);
            check(budget.Used == 0, $"T-3a-1: 4d budget returns to 0 (Used={budget.Used})");
        }

        // 4e. Head cancellation / timeout hands partial bytes to next waiter (or returns to budget if none).
        {
            var budget = new IndexBudget(1000);
            var queue = new IndexAdmissionQueue(budget);
            check(budget.TryTake(1000), "T-3a-1: fill budget 1000/1000");

            using var cts = new CancellationTokenSource();
            var tHead = queue.ReserveAsync(400, timeout: TimeSpan.FromSeconds(5), token: cts.Token);
            var tNext = queue.ReserveAsync(200, timeout: TimeSpan.FromSeconds(5));
            budget.Release(200);
            cts.Cancel();

            var cancelled = false;
            try { await tHead; } catch (OperationCanceledException) { cancelled = true; }
            check(cancelled, "T-3a-1: cancelled head throws OperationCanceledException");
            using var rNext = await tNext.WaitAsync(TimeSpan.FromSeconds(5));
            check(rNext is not null && rNext.Remaining == 200,
                "T-3a-1: cancelled head hands its 200 accumulated bytes to next waiter, admitting it immediately");

            var tTimeout = queue.ReserveAsync(500, timeout: TimeSpan.FromMilliseconds(200));
            budget.Release(150);
            check(queue.HeadHeldBytes == 150,
                $"T-3a-1: partial bytes are directed to head before timeout (HeadHeldBytes={queue.HeadHeldBytes})");
            var timedOut = await tTimeout.WaitAsync(TimeSpan.FromSeconds(30));
            check(timedOut is null && budget.Free == 150 && queue.QueuedCount == 0,
                $"T-3a-1: timed-out head with no next waiter returns partial bytes to IndexBudget (Free={budget.Free})");

            rNext!.Dispose();
            budget.Release(650);
            check(budget.Used == 0, $"T-3a-1: 4e budget returns to 0 (Used={budget.Used})");
        }

        // 4f. StringPool.Release directs freed bytes to head under StringPool.gate without deadlock.
        {
            var budget = new IndexBudget(2000);
            var queue = new IndexAdmissionQueue(budget);
            var pool = new StringPool(budget);
            var big = new string('x', 400);
            var bigCost = StringPool.Cost(big);
            check(pool.TryAcquire(big, 0, out var took, namesTier: true) is not null && took == bigCost,
                "T-3a-1: acquired pooled string");
            check(budget.TryTake(budget.Free), "T-3a-1: fill remaining budget");

            var tWaiter = queue.ReserveAsync(bigCost, timeout: TimeSpan.FromSeconds(5));
            check(!tWaiter.IsCompleted, "T-3a-1: waiter queued for pooled string bytes");

            pool.Release([big], namesTier: true);
            using var granted = await tWaiter.WaitAsync(TimeSpan.FromSeconds(5));
            check(granted is not null && granted.Remaining == bigCost && pool.NamesTextBytes == 0,
                "T-3a-1: StringPool.Release directs freed text bytes directly into head's reservation");

            granted!.Dispose();
            budget.Release(budget.Used);
            check(budget.Used == 0, "T-3a-1: 4f budget drains to 0");
        }

        // 4g. Evict hook runs ONLY on head and OUTSIDE admission queue gate.
        {
            var budget = new IndexBudget(1000);
            var queue = new IndexAdmissionQueue(budget);
            var evictCalls = 0;
            queue.Evict = (needed, keepFree, prio, ct) =>
            {
                Interlocked.Increment(ref evictCalls);
                var toFree = Math.Min(needed, 250);
                budget.Release(toFree);
                return toFree;
            };
            check(budget.TryTake(1000), "T-3a-1: fill budget for Evict hook test");

            var t1 = queue.ReserveAsync(400, timeout: TimeSpan.FromSeconds(5));
            var t2 = queue.ReserveAsync(100, timeout: TimeSpan.FromSeconds(5));
            using var r1 = await t1.WaitAsync(TimeSpan.FromSeconds(5));
            using var r2 = await t2.WaitAsync(TimeSpan.FromSeconds(5));
            check(r1 is not null && r2 is not null && evictCalls >= 2,
                $"T-3a-1: Evict hook ran outside gate and admitted head then next (evictCalls={evictCalls})");
            r1!.Dispose(); r2!.Dispose();
            budget.Release(budget.Used);
            check(budget.Used == 0, "T-3a-1: 4g budget drains to 0");
        }

        // 4h. IndexBuildCoordinator integration: EnterNormalAsync reserves up front, consumes in TryChargeBudget, returns unused on Dispose.
        {
            var limits = new ObjectIndexLimits { MemoryBytes = 64 * MiB };
            var budget = new IndexBudget(limits.MemoryBytes);
            var queue = new IndexAdmissionQueue(budget);
            var coord = new IndexBuildCoordinator(budget, limits, () => 0, () => 0, admission: queue);

            using (var lease = await coord.EnterNormalAsync(creditBytes: 0, token: CancellationToken.None, reserveBytes: 8192))
            {
                check(budget.Used == 8192, $"T-3a-1: EnterNormalAsync reserved 8192 up front (Used={budget.Used})");
                check(lease.TryChargeBudget(3000, extraKeepFree: 0), "T-3a-1: lease consumes from up-front reservation");
                check(budget.Used == 8192, $"T-3a-1: consuming from reservation does not double-charge budget (Used={budget.Used})");
            }
            check(budget.Used == 3000, $"T-3a-1: lease Dispose returns unused 5192 bytes, leaving 3000 consumed (Used={budget.Used})");
            budget.Release(3000);
            check(budget.Used == 0, "T-3a-1: 4h coordinator budget returns to 0");
        }
    }

    // ---- 5. TableLookup.BytesFor, up-front reservations, and diagnostics non-blocking fallback ----

    private static async Task LookupBytesForAndNoWaitReservationAsync(Action<bool, string> check)
    {
        var table = BuildSqlTableWithDetails(includeChildren: true, includeDefinitions: true);

        // 5a. Count overload matches ObjectTable overload identically.
        var byTable = TableLookup.BytesFor(table);
        var byCounts = TableLookup.BytesFor(table.NamesCount, table.Count - table.NamesCount, table.Details?.ForeignKeyCount ?? 0);
        check(byTable == byCounts && byTable > 0,
            $"T-3a-1: TableLookup.BytesFor(names, children, fks) matches BytesFor(table) identically ({byCounts} == {byTable})");
        check(TableLookup.BytesFor(-1, -5, -2) == 0, "T-3a-1: TableLookup.BytesFor clamps negative counts to 0");

        // 5b. TsqlLanguageService CompleteAsync & HoverAsync reserve up front before index gates (after waitForLookup); DiagnosticsAsync never reserves (falls back to scan).
        var (n, c, d) = table.ComputeTierStructuralBytes(null, pooled: true);
        var baseBytes = n + c + d;
        var tightBudget = new IndexBudget(64 * MiB);
        var tightQueue = new IndexAdmissionQueue(tightBudget);
        var tightPool = new StringPool(tightBudget);
        var tightConn = new ConnectionIndex(tightBudget, pool: tightPool);
        check(tightBudget.TryTake(baseBytes), "T-3a-1: took unit base bytes in tight budget");
        var unit = new DatabaseIndex("AppDb", table.WithTexts(AcquireTableTexts(tightPool, table)), baseBytes, modules: 1, cut: 0, pooled: true);
        tightConn.Put(unit);
        check(!unit.HasLookup, "T-3a-1: lookup arrays stay lazy after Put");

        var fullLimit = tightBudget.Used;
        tightBudget.Limit = fullLimit;

        var reservedCalls = 0;
        var lastReservedDbs = new List<string>();
        IndexLookup MakeLookup(string _) =>
            new(tightConn, tightBudget, building: false, new LookupLedger().Snapshot());

        var language = new TsqlLanguageService(
            indexLookup: MakeLookup,
            activeDatabase: _ => "AppDb",
            reserveLookup: async (connId, dbs, prio, timeout, ct) =>
            {
                Interlocked.Increment(ref reservedCalls);
                lastReservedDbs = [.. dbs];
                long needed = unit.LookupBytesNeeded;
                return needed > 0 ? await tightQueue.ReserveAsync(needed, priority: prio, timeout: timeout ?? TimeSpan.Zero, token: ct) : IndexReservation.Empty;
            });

        var docId = Guid.NewGuid().ToString("D");
        var connId = Guid.NewGuid().ToString("D");
        var langCtx = new LanguageContext("sqlserver", connId, "AppDb");
        const string sql = "SELECT o.OrderId FROM dbo.Orders o";

        var diag = await language.DiagnosticsAsync(new LanguageDiagnosticsRequest(docId, 1, sql, langCtx), CancellationToken.None);
        check(diag is not null && reservedCalls == 0 && !unit.HasLookup && unit.LookupBuilds == 0,
            $"T-3a-1: DiagnosticsAsync never reserves and falls back to scan when budget full (reservedCalls={reservedCalls}, builds={unit.LookupBuilds})");

        tightBudget.Limit = fullLimit + byTable;
        const string compSql = "SELECT o. FROM dbo.Orders o";
        var comp = await language.CompleteAsync(new LanguageRequest(docId, 2, compSql, langCtx, new(0, "SELECT o.".Length)), CancellationToken.None);
        check(reservedCalls == 1 && lastReservedDbs.Contains("AppDb", StringComparer.OrdinalIgnoreCase),
            $"T-3a-1: CompleteAsync reserved AppDb up front (calls={reservedCalls})");
        check(comp.Items.Any(i => i.Label.Contains("OrderId", StringComparison.OrdinalIgnoreCase)),
            "T-3a-1: CompleteAsync returned column completions using reserved lookup");
        check(unit.HasLookup && unit.LookupBuilds == 1 && tightBudget.Used == fullLimit + byTable,
            $"T-3a-1: CompleteAsync built lookup once from reservation with exact budget accounting (Used={tightBudget.Used})");

        var hover = await language.HoverAsync(new LanguageRequest(docId, 3, sql, langCtx, new(0, sql.IndexOf("Orders", StringComparison.Ordinal) + 2)), CancellationToken.None);
        check(reservedCalls == 2 && hover is not null && unit.LookupBuilds == 1 && tightBudget.Used == fullLimit + byTable,
            "T-3a-1: HoverAsync reserves up front (0 needed once built) and answers hover without rebuilding");

        await language.CloseAsync(docId, CancellationToken.None);
        tightConn.Dispose();
        check(tightBudget.Used == 0 && tightPool.NamesTextBytes == 0, $"T-3a-1: tight lookup test drains to 0 (Used={tightBudget.Used})");

        // 5c. EditorLookup TouchedSqlDatabases & TouchedBigQueryDatasets helpers cover every query kind.
        var sqlArgs = new LanguageLookupArgs(connId,
            [
                new LanguageLookupPath(["Db1", "dbo", "Orders"], null, null, null),
                new LanguageLookupPath(["Db2", "dbo", "Customers"], null, null, null),
                new LanguageLookupPath(["Db1", "dbo"], "Ord", null, null)
            ]);
        var touchedSql = EditorLookup.TouchedSqlDatabases(sqlArgs);
        check(touchedSql.Count == 2 && touchedSql.Contains("Db1") && touchedSql.Contains("Db2"),
            $"T-3a-1: EditorLookup.TouchedSqlDatabases collects all touched three-part databases (count={touchedSql.Count})");

        var bqArgs = new LanguageLookupArgs(connId,
            [
                new LanguageLookupPath(["proj1", "ds1"], "tbl", Exact: true, Limit: null),
                new LanguageLookupPath(["proj2", "ds2", "tbl"], null, Exact: null, Limit: null),
                new LanguageLookupPath(["proj3", "ds3"], "prefix", Exact: false, Limit: null)
            ]);
        var touchedBq = EditorLookup.TouchedBigQueryDatasets(bqArgs);
        check(touchedBq.Count == 2 && touchedBq.Contains(("proj1", "ds1")) && touchedBq.Contains(("proj2", "ds2")),
            $"T-3a-1: EditorLookup.TouchedBigQueryDatasets collects exact two-part and three-part datasets (count={touchedBq.Count})");
    }

    // ---- 6. ResourceCatalog pre-gate definitions reservation ----

    private static async Task ResourceCatalogDefinitionsReservationAsync(Action<bool, string> check)
    {
        var budget = new IndexBudget(10 * MiB);
        var queue = new IndexAdmissionQueue(budget);
        var pool = new StringPool(budget);
        var catalog = new ResourceCatalog(pool, keepFree: () => 1024, admission: queue)
        {
            DefinitionReserveTimeout = TimeSpan.FromSeconds(5)
        };

        var resTable = BuildResourceTable();
        var defReserve = ResourceCatalog.DefinitionReserveBytes(resTable);
        check(defReserve > 0, $"T-3a-1: ResourceCatalog.DefinitionReserveBytes computes positive definition upper bound ({defReserve})");

        var holdBytes = budget.Limit - 1024;
        check(budget.TryTake(holdBytes), "T-3a-1: fill budget to keepFree boundary");

        var key = new ResourceKey("16.0.1000", 3, 2, null, 42, Definitions: true);
        var acquireTask = catalog.AcquireAsync(key, _ => Task.FromResult(resTable), token: CancellationToken.None);

        await WaitUntilAsync(() => queue.QueuedCount > 0, TimeSpan.FromSeconds(30));
        check(queue.QueuedCount == 1, "T-3a-1: ResourceCatalog queues definition reservation before taking ResourceCatalog.gate");
        check(catalog.Sets == 1, "T-3a-1: ResourceCatalog.gate is NOT held while waiting in IndexAdmissionQueue");

        budget.Release(defReserve);
        var set = await acquireTask.WaitAsync(TimeSpan.FromSeconds(30));
        check(set.Modules == 1 && set.LeftOut == 0, $"T-3a-1: ResourceCatalog kept definitions from pre-gate reservation (Modules={set.Modules}, LeftOut={set.LeftOut})");
        check(pool.NamesTextBytes == 0, $"T-3a-1: ResourceCatalog NEVER increments StringPool.NamesTextBytes (got {pool.NamesTextBytes})");
        check(catalog.ForcedBytes == set.Bytes + pool.ForcedTextBytes && pool.ForcedTextBytes > 0,
            $"T-3a-1: ResourceCatalog.ForcedBytes tracks records + distinct forced pool text bytes ({catalog.ForcedBytes})");

        // Second key sharing the exact same definition text: unused dedup reservation bytes must be returned cleanly!
        var usedBeforeSecond = budget.Used;
        var key2 = new ResourceKey("16.0.2000", 3, 2, null, 43, Definitions: true);
        var set2 = await catalog.AcquireAsync(key2, _ => Task.FromResult(resTable), token: CancellationToken.None);
        check(budget.Used == usedBeforeSecond + set2.Bytes,
            $"T-3a-1: ResourceCatalog returns unused definition reservation on dedup (Used={budget.Used}, Expected={usedBeforeSecond + set2.Bytes})");
        check(pool.NamesTextBytes == 0, "T-3a-1: second ResourceSet also leaves NamesTextBytes at 0");

        // Cancelled / abandoned wait releases reservation cleanly with zero leak.
        budget.Release(holdBytes - defReserve);
        check(budget.TryTake(budget.Limit - 1024 - budget.Used), "T-3a-1: refill budget to keepFree boundary for cancel test");
        var usedBeforeCancel = budget.Used;
        using var cancelCts = new CancellationTokenSource();
        var key3 = new ResourceKey("16.0.3000", 3, 2, null, 44, Definitions: true);
        var cancelTask = catalog.AcquireAsync(key3, _ => Task.FromResult(resTable), token: cancelCts.Token);
        await WaitUntilAsync(() => queue.QueuedCount > 0, TimeSpan.FromSeconds(30));
        cancelCts.Cancel();
        var threwCancel = false;
        try { await cancelTask; } catch (OperationCanceledException) { threwCancel = true; }
        check(threwCancel, "T-3a-1: abandoned ResourceCatalog.AcquireAsync cancels cleanly");
        await WaitUntilAsync(() => queue.QueuedCount == 0 && budget.Used == usedBeforeCancel, TimeSpan.FromSeconds(30));
        check(queue.QueuedCount == 0 && budget.Used == usedBeforeCancel,
            $"T-3a-1: abandoned ResourceCatalog wait returns reserved bytes with zero drift (Used={budget.Used}, Expected={usedBeforeCancel})");

        catalog.Release(set);
        catalog.Release(set2);
        budget.Release(budget.Used);
        check(catalog.ForcedBytes == 0 && pool.Stats.Texts == 0 && budget.Used == 0,
            $"T-3a-1: ResourceCatalog drains completely to 0 (Forced={catalog.ForcedBytes}, Texts={pool.Stats.Texts}, Used={budget.Used})");
    }

    // ---- 7. Names cap overage recorded in Put (never evicting inside Put) ----

    private static void NamesCapOverageRecordedInPut(Action<bool, string> check)
    {
        var limits = new ObjectIndexLimits { MemoryBytes = 8 * MiB };
        var budget = new IndexBudget(limits.MemoryBytes);
        var pool = new StringPool(budget);
        var ledger = new IndexLedger();
        long forced = 0;
        var namesCap = new IndexNamesCapTracker(pool, limits, () => Volatile.Read(ref forced));
        var signaled = new List<long>();
        namesCap.OverageSignaled = over => signaled.Add(over);

        var conn = new ConnectionIndex(budget, pool: pool, ledger: ledger, namesCap: namesCap, connectionId: "conn-cap");
        var smallCapTarget = 4096L;
        // Shares.NamesCap = Total - Forced - Scratch - Reserve - Stubs (clamped >= 0): set forced so CurrentCap is small.
        var shares = limits.Shares;
        forced = Math.Max(0, shares.Limit - shares.BuildAllowance - shares.InteractiveReserve - shares.ColdScanScratch - smallCapTarget);
        var cap = namesCap.CurrentCap;
        check(cap == smallCapTarget, $"T-3a-1: configured exact small NamesCap ({cap} == {smallCapTarget})");

        var stateGate = new object();
        var units = new List<DatabaseIndex>();
        for (var i = 0; i < 6; i++)
        {
            var t = BuildManyNamesTable($"db_{i}", count: 60);
            var (n, c, d) = t.ComputeTierStructuralBytes(null, pooled: true);
            var bytes = n + c + d;
            check(budget.TryTake(bytes), $"T-3a-1: took bytes for cap unit {i}");
            var copies = AcquireTableTexts(pool, t);
            var u = new DatabaseIndex($"db_{i}", t.WithTexts(copies), bytes, modules: 0, cut: 0, pooled: true);
            lock (stateGate) conn.Put(u);
            units.Add(u);
        }

        check(conn.Databases.Count == 6, $"T-3a-1: Put NEVER evicts inside Put even over NamesCap (held={conn.Databases.Count})");
        var expectedTotal = units.Sum(u => u.NamesStructuralBytes) + pool.NamesTextBytes;
        check(namesCap.NamesStructuralBytes == units.Sum(u => u.NamesStructuralBytes),
            "T-3a-1: IndexNamesCapTracker tracks exact NamesStructuralBytes across Put");
        check(namesCap.NamesTotalBytes == expectedTotal && expectedTotal > cap,
            $"T-3a-1: NamesTotalBytes ({expectedTotal}) exceeds CurrentCap ({cap})");
        check(namesCap.RecordedOverageBytes == expectedTotal - cap && namesCap.EnforcementPending && namesCap.OverageEvents > 0 && signaled.Count == namesCap.OverageEvents,
            $"T-3a-1: Put recorded exact overage without evicting (Recorded={namesCap.RecordedOverageBytes}, Expected={expectedTotal - cap}, Events={namesCap.OverageEvents})");

        var eventsBefore = namesCap.OverageEvents;
        Volatile.Write(ref forced, 0);
        namesCap.Recalculate();
        check(namesCap.RecordedOverageBytes == 0 && !namesCap.EnforcementPending && namesCap.OverageEvents == eventsBefore,
            "T-3a-1: Recalculate clears overage without incrementing OverageEvents when cap rises");

        Volatile.Write(ref forced, Math.Max(0, shares.Limit - shares.BuildAllowance - shares.InteractiveReserve - shares.ColdScanScratch - smallCapTarget));
        namesCap.Recalculate();
        check(namesCap.EnforcementPending, "T-3a-1: Recalculate flags overage when cap shrinks");
        conn.Dispose();
        check(namesCap.NamesStructuralBytes == 0 && namesCap.NamesTotalBytes == 0 && namesCap.RecordedOverageBytes == 0 && !namesCap.EnforcementPending && budget.Used == 0,
            $"T-3a-1: Dispose drains NamesCapTracker to 0 (Struct={namesCap.NamesStructuralBytes}, Total={namesCap.NamesTotalBytes}, Used={budget.Used})");
    }

    // ---- 8. Concurrency and lock-order stress ----

    private static async Task ConcurrencyAndLockOrderStressAsync(Action<bool, string> check)
    {
        var limits = new ObjectIndexLimits { MemoryBytes = 16 * MiB };
        var budget = new IndexBudget(limits.MemoryBytes);
        var queue = new IndexAdmissionQueue(budget);
        var pool = new StringPool(budget);
        var ledger = new IndexLedger();
        var catalog = new ResourceCatalog(pool, keepFree: () => 4096, admission: queue)
        {
            DefinitionReserveTimeout = TimeSpan.FromMilliseconds(20)
        };
        var namesCap = new IndexNamesCapTracker(pool, limits, () => catalog.ForcedBytes);

        var stateGates = Enumerable.Range(0, 3).Select(_ => new object()).ToArray();
        var conns = Enumerable.Range(0, 3).Select(i => new ConnectionIndex(budget, catalog, pool, ledger, namesCap, $"stress-{i}")).ToArray();
        var sharedRes = BuildResourceTable();

        using var stopCts = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        var workers = new List<Task>();

        for (var w = 0; w < 3; w++)
        {
            var idx = w;
            workers.Add(Task.Run(async () =>
            {
                var rng = new Random(1000 + idx);
                for (var iter = 0; iter < 40; iter++)
                {
                    stopCts.Token.ThrowIfCancellationRequested();
                    var dbName = $"db_{rng.Next(4)}";
                    var t = BuildSqlTableWithDetails(includeChildren: (iter & 1) == 0, includeDefinitions: true);
                    var (n, c, d) = t.ComputeTierStructuralBytes(null, pooled: true);
                    var baseBytes = n + c + d;
                    using var res = await queue.ReserveAsync(baseBytes, priority: IndexAdmissionPriority.Background, timeout: TimeSpan.FromMilliseconds(25), token: stopCts.Token);
                    if (res is not null && res.TryConsume(baseBytes))
                    {
                        var copies = AcquireTableTexts(pool, t);
                        var unit = new DatabaseIndex(dbName, t.WithTexts(copies), baseBytes, modules: 1, cut: 0, pooled: true);
                        lock (stateGates[idx]) conns[idx].Put(unit);
                    }

                    var stressQuery = new SearchQuery("Orders", false, false, false, true, false, null, null, 20);
                    var (stressMatcher, _) = SearchMatcher.Create("Orders", false, false, false, limits.MatchTimeout);
                    var stressStatus = new ObjectIndexStatus("ready", 1, 1, 1, 0, 0, [], true);
                    _ = IndexSearch.Run(conns[idx], stressQuery, stressMatcher!, limits, stressStatus, stopCts.Token, ledger);
                    var held = conns[idx].Get(dbName);
                    if (held is not null)
                    {
                        var need = held.LookupBytesNeeded;
                        if (need > 0 && (iter & 1) == 0)
                        {
                            using var lRes = await queue.ReserveAsync(need, priority: IndexAdmissionPriority.Interactive, timeout: TimeSpan.FromMilliseconds(20), token: stopCts.Token);
                            _ = held.Lookup(budget, reservation: lRes);
                        }
                        else
                        {
                            _ = held.Lookup(budget);
                        }
                        ledger.Touch(held, IndexLedgerTier.Names | IndexLedgerTier.Children);
                    }

                    if (iter % 10 == 0)
                    {
                        var rKey = new ResourceKey($"16.0.{rng.Next(2)}", 3, 2, null, 1, Definitions: true);
                        var rSet = await catalog.AcquireAsync(rKey, _ => Task.FromResult(sharedRes), token: stopCts.Token);
                        conns[idx].PutResource(rSet);
                    }
                    if (iter % 13 == 0)
                        conns[idx].Keep(new HashSet<string>(StringComparer.Ordinal) { "db_0", "db_1" });
                }
            }, stopCts.Token));
        }

        for (var w = 0; w < 2; w++)
        {
            var idx = w;
            workers.Add(Task.Run(async () =>
            {
                var rng = new Random(2000 + idx);
                for (var iter = 0; iter < 60; iter++)
                {
                    stopCts.Token.ThrowIfCancellationRequested();
                    var ask = 1024L * (1 + rng.Next(16));
                    var prio = (iter & 1) == 0 ? IndexAdmissionPriority.Interactive : IndexAdmissionPriority.Background;
                    var ticket = queue.Enqueue(ask, priority: prio, timeout: TimeSpan.FromMilliseconds(15), token: stopCts.Token);
                    if (prio == IndexAdmissionPriority.Interactive && iter % 3 == 0) ticket.DemoteToBackground();
                    using var granted = await ticket.Task;
                    if (granted is not null && (iter & 2) != 0)
                    {
                        var half = ask / 2;
                        if (granted.TryConsume(half)) budget.Release(half);
                    }
                }
            }, stopCts.Token));
        }

        workers.Add(Task.Run(() =>
        {
            for (var iter = 0; iter < 120; iter++)
            {
                stopCts.Token.ThrowIfCancellationRequested();
                _ = ledger.PickVictims(targetBytes: 4096, allowedTiers: IndexLedgerTier.All);
                _ = ledger.Snapshot();
                budget.Limit = (iter & 1) == 0 ? 16 * MiB : 12 * MiB;
                namesCap.Recalculate();
                var text = $"stress_name_{iter % 15}";
                var acquired = pool.TryAcquire(text, 0, out _, namesTier: (iter & 1) == 0);
                if (acquired is not null) pool.Release([acquired], namesTier: (iter & 1) == 0);
            }
            budget.Limit = 16 * MiB;
        }, stopCts.Token));

        await Task.WhenAll(workers).WaitAsync(TimeSpan.FromSeconds(60));

        foreach (var c in conns) c.Dispose();
        namesCap.Recalculate();

        check(budget.Used == 0, $"T-3a-1 stress: budget.Used == 0 after drain (got {budget.Used})");
        check(pool.NamesTextBytes == 0 && pool.Stats.Bytes == 0 && pool.Stats.Texts == 0,
            $"T-3a-1 stress: StringPool completely empty after drain (NamesText={pool.NamesTextBytes}, Texts={pool.Stats.Texts})");
        check(catalog.ForcedBytes == 0 && catalog.Sets == 0,
            $"T-3a-1 stress: ResourceCatalog completely empty after drain (Forced={catalog.ForcedBytes}, Sets={catalog.Sets})");
        check(namesCap.NamesStructuralBytes == 0 && namesCap.NamesTotalBytes == 0,
            $"T-3a-1 stress: NamesCapTracker completely zeroed after drain (Struct={namesCap.NamesStructuralBytes})");
        check(ledger.Count == 0 && ledger.SharedStampCount == 0,
            $"T-3a-1 stress: IndexLedger completely empty after drain (Count={ledger.Count}, Stamps={ledger.SharedStampCount})");
        check(queue.QueuedCount == 0,
            $"T-3a-1 stress: IndexAdmissionQueue completely idle after drain (Queued={queue.QueuedCount})");
    }

    // ---- 9. Round 1 adversarial review regression checks (findings #1-#11) ----

    private static async Task Round1RegressionChecksAsync(Action<bool, string> check)
    {
        // Regression #1: IndexLedger.Unregister immediately drops replaced/disposed DatabaseIndex references and shared stamps even when PickVictims is NEVER called.
        {
            var limits = new ObjectIndexLimits();
            var budget = new IndexBudget(limits.MemoryBytes);
            var pool = new StringPool(budget);
            var ledger = new IndexLedger();
            var conn = new ConnectionIndex(budget, pool: pool, ledger: ledger, connectionId: "r1-gc");
            var allUnits = new List<DatabaseIndex>();

            for (var i = 0; i < 30; i++)
            {
                var t = BuildManyNamesTable($"churn_{i}", 10);
                var (n, c, d) = t.ComputeTierStructuralBytes(null, pooled: true);
                var bytes = n + c + d;
                budget.TryTake(bytes);
                var unit = new DatabaseIndex($"db_{i % 3}", t.WithTexts(AcquireTableTexts(pool, t)), bytes, modules: 0, cut: 0, pooled: true);
                allUnits.Add(unit);
                conn.Put(unit);
            }

            // Do NOT call PickVictims or Snapshot! Only the 3 current units may be referenced in the ledger.
            check(ledger.Count == 3 && ledger.SharedStampCount == 3,
                $"T-3a-1 R1#1: IndexLedger drops replaced units immediately without PickVictims (Count={ledger.Count}, Stamps={ledger.SharedStampCount})");
            var replacedStillHeld = allUnits.Take(27).Count(u => ledger.Contains(u));
            check(replacedStillHeld == 0, $"T-3a-1 R1#1: zero replaced DatabaseIndex instances remain in IndexLedger (found {replacedStillHeld})");

            conn.Dispose();
            check(ledger.Count == 0 && ledger.SharedStampCount == 0 && allUnits.All(u => !ledger.Contains(u)),
                $"T-3a-1 R1#1: IndexLedger drains to 0 immediately on Dispose without PickVictims (Count={ledger.Count}, Stamps={ledger.SharedStampCount})");
            check(budget.Used == 0 && pool.Stats.Texts == 0, "T-3a-1 R1#1: budget and pool drained cleanly");
        }

        // Regression #2: Distinct IndexStoreScopes holding the same database/dataset name MUST NOT collide onto one IndexRecencyStamp.
        {
            var limits = new ObjectIndexLimits();
            var budget = new IndexBudget(limits.MemoryBytes);
            var pool = new StringPool(budget);
            var ledger = new IndexLedger();
            using var store = new IndexStore();
            var scopeA = IndexStoreScope.SqlServer("server-A", "sa", ownDatabase: false)!;
            var scopeB = IndexStoreScope.SqlServer("server-B", "sa", ownDatabase: false)!;
            var scopeBq1 = IndexStoreScope.BigQuery("bigquery:alice@example.com")!;
            var scopeBq2 = IndexStoreScope.BigQuery("bigquery:bob@example.com")!;
            check(scopeA.SeedHex != scopeB.SeedHex && scopeBq1.SeedHex != scopeBq2.SeedHex,
                "T-3a-1 R1#2: distinct IndexStoreScopes produce distinct SeedHex values");

            var connA1 = new ConnectionIndex(budget, pool: pool, ledger: ledger, connectionId: "cA1") { Sink = store.Sink(scopeA) };
            var connA2 = new ConnectionIndex(budget, pool: pool, ledger: ledger, connectionId: "cA2") { Sink = store.Sink(scopeA) };
            var connB1 = new ConnectionIndex(budget, pool: pool, ledger: ledger, connectionId: "cB1") { Sink = store.Sink(scopeB) };

            DatabaseIndex MakeMaster()
            {
                var t = BuildManyNamesTable("master", 4);
                var (n, c, d) = t.ComputeTierStructuralBytes(null, pooled: true);
                var bytes = n + c + d;
                budget.TryTake(bytes);
                return new DatabaseIndex("master", t.WithTexts(AcquireTableTexts(pool, t)), bytes, 0, 0, pooled: true);
            }

            var mA1 = MakeMaster();
            var mA2 = MakeMaster();
            var mB1 = MakeMaster();
            connA1.Put(mA1);
            connA2.Put(mA2);
            connB1.Put(mB1);

            check(ReferenceEquals(mA1.Recency, mA2.Recency), "T-3a-1 R1#2: same scope shares IndexRecencyStamp");
            check(!ReferenceEquals(mA1.Recency, mB1.Recency), "T-3a-1 R1#2: different servers' 'master' units get separate IndexRecencyStamps");
            check(ledger.SharedStampCount == 2, $"T-3a-1 R1#2: two scopes create 2 distinct stamps (got {ledger.SharedStampCount})");

            connA1.Dispose(); connA2.Dispose(); connB1.Dispose();
            check(ledger.Count == 0 && ledger.SharedStampCount == 0 && budget.Used == 0, "T-3a-1 R1#2: cleaned up to 0");
        }

        // Regression #3A: Demoting active head DURING Evict() (returning 0) must NOT stall queue when re-promoted.
        {
            var budget = new IndexBudget(1000);
            var queue = new IndexAdmissionQueue(budget);
            check(budget.TryTake(1000), "T-3a-1 R1#3A: fill budget");

            var enteredEvict = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var releaseFirstEvict = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var firstCall = 0;
            var secondCallRan = 0;
            queue.Evict = (deficit, keepFree, prio, ct) =>
            {
                if (Interlocked.Increment(ref firstCall) == 1)
                {
                    enteredEvict.TrySetResult();
                    releaseFirstEvict.Task.GetAwaiter().GetResult();
                    return 0; // Demoted while inside Evict!
                }
                Interlocked.Increment(ref secondCallRan);
                budget.Release(deficit);
                return deficit;
            };

            var t1 = queue.Enqueue(200, priority: IndexAdmissionPriority.Interactive, timeout: TimeSpan.FromSeconds(10));
            await enteredEvict.Task.WaitAsync(TimeSpan.FromSeconds(10));
            var t2 = queue.Enqueue(100, priority: IndexAdmissionPriority.Interactive, timeout: TimeSpan.FromSeconds(10));
            // Demote t1 while it is blocked inside Evict() -> t2 becomes head!
            t1.DemoteToBackground();
            using var r2 = await t2.Task.WaitAsync(TimeSpan.FromSeconds(10));
            check(r2 is not null && r2.Remaining == 100, "T-3a-1 R1#3A: t2 promoted and admitted while t1 was demoted in Evict");
            // Now let t1's stale first Evict call return 0: t1 has ALREADY been re-promoted to head (or will loop back to BecameHead) and MUST run Evict and complete!
            releaseFirstEvict.TrySetResult();
            using var r1 = await t1.Task.WaitAsync(TimeSpan.FromSeconds(10));
            check(r1 is not null && r1.Remaining == 200 && Volatile.Read(ref secondCallRan) >= 2,
                $"T-3a-1 R1#3A: demoted head re-promoted cleanly without stalling (evictCalls={secondCallRan})");
            r1!.Dispose(); r2!.Dispose();
            budget.Release(budget.Used);
            check(budget.Used == 0, "T-3a-1 R1#3A: drained to 0");
        }

        // Regression #3B: When Held == Needed while Used > Limit - KeepFree, Evict is invoked with the KeepFree overshoot deficit.
        {
            var budget = new IndexBudget(1000);
            var queue = new IndexAdmissionQueue(budget);
            check(budget.TryTake(700), "T-3a-1 R1#3B: seed Used=700/1000");

            // Push Used to 900 via Force while background waiter wants 200 with keepFree=300 (ceiling=700).
            var seenDeficit = 0L;
            var evictGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            queue.Evict = (deficit, keepFree, prio, ct) =>
            {
                Interlocked.Exchange(ref seenDeficit, deficit);
                evictGate.Task.GetAwaiter().GetResult();
                budget.Release(deficit);
                return deficit;
            };
            budget.Force(200); // Used=900, ceiling=700 -> overshoot=200, plus Needed=200 -> total deficit=400!
            evictGate.TrySetResult();
            using var rBg = await queue.ReserveAsync(200, keepFree: 300, priority: IndexAdmissionPriority.Background, timeout: TimeSpan.FromSeconds(10));
            check(rBg is not null && rBg.Remaining == 200 && Volatile.Read(ref seenDeficit) == 400 && budget.Used <= 700,
                $"T-3a-1 R1#3B: Evict received Needed + KeepFree overshoot (deficit={seenDeficit}, Used={budget.Used})");
            rBg!.Dispose();
            budget.Release(budget.Used);
            check(budget.Used == 0, "T-3a-1 R1#3B: drained to 0");
        }

        // Regression #4: DistributeBytesLocked does NOT dump freed bytes into shared budget.Free if a concurrent Force/TryTake bumps Used above ceiling during KeepFree restoration.
        {
            var budget = new IndexBudget(1000);
            var queue = new IndexAdmissionQueue(budget);
            check(budget.TryTake(800), "T-3a-1 R1#4: seed Used=800/1000");

            // Background head wants 200 with keepFree=300 (ceiling=700, Held=0).
            var tBg = queue.ReserveAsync(200, keepFree: 300, priority: IndexAdmissionPriority.Background, timeout: TimeSpan.FromSeconds(10));
            check(!tBg.IsCompleted && queue.HeadHeldBytes == 0, "T-3a-1 R1#4: background head waiting");

            // Stress concurrent interactive TryTake/Release while releasing 500 bytes across the KeepFree ceiling.
            using var stopHammer = new CancellationTokenSource();
            var hammer = Task.Run(() =>
            {
                while (!stopHammer.IsCancellationRequested)
                {
                    if (budget.TryTake(10, keepFree: 0)) budget.Release(10);
                }
            });
            budget.Release(500);
            using var rBg = await tBg.WaitAsync(TimeSpan.FromSeconds(10));
            stopHammer.Cancel();
            await hammer;
            check(rBg is not null && rBg.Remaining == 200 && budget.Used <= 700,
                $"T-3a-1 R1#4: concurrent TryTake during KeepFree restoration never dumps bytes to Free / starves head (Used={budget.Used})");
            rBg!.Dispose();
            budget.Release(budget.Used);
            check(budget.Used == 0, "T-3a-1 R1#4: drained to 0");
        }

        // Regression #5: IndexBuildCoordinator.EnterNormalAsync does NOT hold reservation across normalWaiters, handles timeout, and TryChargeBudget splits across reservation + free budget.
        {
            var limits = new ObjectIndexLimits { MemoryBytes = 64 * MiB, NamesReserveBytes = 16 * MiB };
            var budget = new IndexBudget(limits.MemoryBytes);
            var queue = new IndexAdmissionQueue(budget);
            var coord = new IndexBuildCoordinator(budget, limits, () => 0, () => 0, admission: queue);
            var netAllowance = limits.Shares.NetBuildAllowance;

            // 5a. Fill net build allowance with reader1 so reader2 blocks on normalWaiters; verify reader2 holds 0 budget while waiting!
            using var lease1 = await coord.EnterNormalAsync(0, CancellationToken.None);
            check(lease1.TryChargeBudget(netAllowance, allowOutgrow: false), "T-3a-1 R1#5: reader1 fills net build allowance");
            var usedBeforeReader2 = budget.Used;

            var tLease2 = coord.EnterNormalAsync(0, CancellationToken.None, reserveBytes: 65_536);
            await WaitUntilAsync(() => !tLease2.IsCompleted && coord.ActiveReaders == 1, TimeSpan.FromSeconds(5));
            check(!tLease2.IsCompleted && budget.Used == usedBeforeReader2,
                $"T-3a-1 R1#5: waiting EnterNormalAsync does NOT hold reservation across normalWaiters (Used={budget.Used} == {usedBeforeReader2})");

            // Release reader1 -> reader2 acquires slot and reserves 65_536.
            lease1.Dispose();
            budget.Release(netAllowance);
            using var lease2 = await tLease2.WaitAsync(TimeSpan.FromSeconds(10));
            check(budget.Used == 65_536, $"T-3a-1 R1#5: reader2 reserved 65536 after waking (Used={budget.Used})");

            // 5b. Split charge across partial reservation (65_536) + free budget (34_464) = 100_000!
            check(lease2.TryChargeBudget(100_000, allowOutgrow: false), "T-3a-1 R1#5: TryChargeBudget splits across reservation + free budget");
            check(budget.Used == 100_000, $"T-3a-1 R1#5: split charge billed exact delta (Used={budget.Used})");

            // 5c. Rollback when split delta fails budget check (does not lose reservation bytes!).
            lease2.Dispose();
            budget.Release(100_000);
            using var lease3 = await coord.EnterNormalAsync(0, CancellationToken.None, reserveBytes: 4096);
            var keepFree = limits.Shares.HeldBack + limits.Shares.PendingDetailsHoldBack;
            var filler = budget.Limit - keepFree - budget.Used - 1000; // leave only 1000 free above keepFree
            check(budget.TryTake(filler), "T-3a-1 R1#5: fill budget leaving 1000 above keepFree");
            // Asking for 6000 needs 4096 from res + 1904 from budget -> fails (only 1000 free), MUST roll back all 4096 into reservation!
            check(!lease3.TryChargeBudget(6000, allowOutgrow: false), "T-3a-1 R1#5: split charge exceeding free budget fails cleanly");
            // Asking for 4096 still succeeds purely from the rolled-back reservation!
            check(lease3.TryChargeBudget(4096, allowOutgrow: false), "T-3a-1 R1#5: failed split rolled back reservation bytes completely");
            lease3.Dispose();
            budget.Release(filler + 4096);
            // 5d. Timed-out reservation in EnterNormalAsync returns cleanly without spinning or leaking.
            check(budget.TryTake(budget.Limit), "T-3a-1 R1#5d: fill entire budget so reservation times out");
            using (var timedOutLease = await coord.EnterNormalAsync(0, CancellationToken.None, reserveBytes: 4096, reserveTimeout: TimeSpan.FromMilliseconds(20)))
            {
                check(coord.ActiveReaders == 1, "T-3a-1 R1#5d: EnterNormalAsync handles timed-out reservation cleanly");
            }
            budget.Release(budget.Used);
            check(budget.Used == 0 && queue.QueuedCount == 0, $"T-3a-1 R1#5: drained to 0 (Used={budget.Used})");
        }

        // Regression #6: ResourceCatalog.ForcedBytes stays exact across overlapping ResourceSets and pre-existing pool entries.
        {
            var budget = new IndexBudget(10 * MiB);
            var queue = new IndexAdmissionQueue(budget);
            var pool = new StringPool(budget);
            var catalog = new ResourceCatalog(pool, keepFree: () => 1024, admission: queue);
            var resTable = BuildResourceTable();

            // Pre-pool "sys" as a normal Names string before ResourceCatalog.Share runs.
            var preSys = pool.TryAcquire("sys", 0, out _, namesTier: true);
            check(preSys is not null && pool.ForcedTextBytes == 0, "T-3a-1 R1#6: pre-pooled Names text has 0 ForcedTextBytes");

            var key1 = new ResourceKey("16.0.1", 3, 2, null, 1, Definitions: true);
            var key2 = new ResourceKey("16.0.2", 3, 2, null, 2, Definitions: true);
            var set1 = await catalog.AcquireAsync(key1, _ => Task.FromResult(resTable), token: CancellationToken.None);
            var set2 = await catalog.AcquireAsync(key2, _ => Task.FromResult(resTable), token: CancellationToken.None);
            var expectedTextForced = StringPool.Cost("sys") + StringPool.Cost("objects") + StringPool.Cost("columns");
            check(pool.ForcedTextBytes == expectedTextForced && catalog.ForcedBytes == set1.Bytes + set2.Bytes + expectedTextForced,
                $"T-3a-1 R1#6: ForcedBytes includes pre-pooled 'sys' and shared texts once ({catalog.ForcedBytes})");

            // Drop set1 while set2 still holds the shared forced strings: ForcedTextBytes MUST remain expectedTextForced!
            catalog.Release(set1);
            check(pool.ForcedTextBytes == expectedTextForced && catalog.ForcedBytes == set2.Bytes + expectedTextForced,
                $"T-3a-1 R1#6: dropping set1 keeps shared ForcedTextBytes pinned by set2 ({catalog.ForcedBytes})");

            // Drop pre-pooled Names ref to "sys" -> still forced by set2!
            pool.Release([preSys], namesTier: true);
            check(pool.ForcedTextBytes == expectedTextForced && pool.NamesTextBytes == 0,
                "T-3a-1 R1#6: releasing database Names ref keeps ForcedTextBytes intact");

            // Drop set2 -> ForcedBytes drops cleanly to 0!
            catalog.Release(set2);
            check(pool.ForcedTextBytes == 0 && catalog.ForcedBytes == 0 && pool.Stats.Texts == 0 && budget.Used == 0,
                $"T-3a-1 R1#6: releasing last ResourceSet drains ForcedBytes and budget to 0 (Forced={catalog.ForcedBytes}, Used={budget.Used})");
        }

        // Regression #7: TsqlLanguageService waits for waitForLookup BEFORE calling reserveLookup (never holds reservation across waitForLookup).
        {
            var table = BuildSqlTableWithDetails(includeChildren: true, includeDefinitions: true);
            var (n, c, d) = table.ComputeTierStructuralBytes(null, pooled: true);
            var budget = new IndexBudget(64 * MiB);
            var queue = new IndexAdmissionQueue(budget);
            var pool = new StringPool(budget);
            var conn = new ConnectionIndex(budget, pool: pool);
            budget.TryTake(n + c + d);
            var unit = new DatabaseIndex("AppDb", table.WithTexts(AcquireTableTexts(pool, table)), n + c + d, 1, 0, pooled: true);
            conn.Put(unit);

            var waitEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var releaseWait = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var reserveCalls = 0;

            IndexLookup MakeLookup(string _) => new(conn, budget, building: false, new LookupLedger().Snapshot());
            var language = new TsqlLanguageService(
                indexLookup: MakeLookup,
                activeDatabase: _ => "AppDb",
                waitForLookup: async (id, db, ct) =>
                {
                    waitEntered.TrySetResult();
                    await releaseWait.Task.WaitAsync(ct);
                    return MakeLookup(id);
                },
                reserveLookup: async (id, dbs, prio, timeout, ct) =>
                {
                    Interlocked.Increment(ref reserveCalls);
                    var need = unit.LookupBytesNeeded;
                    return need > 0 ? await queue.ReserveAsync(need, priority: prio, timeout: timeout ?? TimeSpan.Zero, token: ct) : IndexReservation.Empty;
                });

            var docId = Guid.NewGuid().ToString("D");
            var connId = Guid.NewGuid().ToString("D");
            var ctx = new LanguageContext("sqlserver", connId, "AppDb");
            var compTask = language.CompleteAsync(new LanguageRequest(docId, 1, "SELECT o. FROM dbo.Orders o", ctx, new(0, "SELECT o.".Length)), CancellationToken.None);

            await waitEntered.Task.WaitAsync(TimeSpan.FromSeconds(10));
            check(Volatile.Read(ref reserveCalls) == 0 && !unit.HasLookup,
                "T-3a-1 R1#7: reserveLookup is NOT invoked while waitForLookup is still waiting");

            releaseWait.TrySetResult();
            var res = await compTask.WaitAsync(TimeSpan.FromSeconds(10));
            check(Volatile.Read(ref reserveCalls) == 1 && unit.HasLookup && res.Items.Any(i => i.Label.Contains("OrderId", StringComparison.OrdinalIgnoreCase)),
                "T-3a-1 R1#7: reserveLookup runs after waitForLookup settles and feeds lazy lookup build");

            await language.CloseAsync(docId, CancellationToken.None);
            conn.Dispose();
            check(budget.Used == 0, "T-3a-1 R1#7: drained to 0");
        }

        // Regression #8: IndexNamesCapTracker concurrent RecordPut + Recalculate never leaves EnforcementPending false while over cap.
        {
            var limits = new ObjectIndexLimits { MemoryBytes = 8 * MiB, NamesReserveBytes = 2 * MiB };
            var budget = new IndexBudget(limits.MemoryBytes);
            var pool = new StringPool(budget);
            var shares = limits.Shares;
            var forced = Math.Max(0, shares.Limit - shares.BuildAllowance - shares.InteractiveReserve - shares.ColdScanScratch - 2048);
            var tracker = new IndexNamesCapTracker(pool, limits, () => forced);
            var conn = new ConnectionIndex(budget, pool: pool, namesCap: tracker, connectionId: "r1-cap");

            var t = BuildManyNamesTable("over", 40);
            var (n, c, d) = t.ComputeTierStructuralBytes(null, pooled: true);
            budget.TryTake(n + c + d);
            conn.Put(new DatabaseIndex("over_db", t.WithTexts(AcquireTableTexts(pool, t)), n + c + d, 0, 0, pooled: true));
            check(tracker.NamesTotalBytes > tracker.CurrentCap && tracker.EnforcementPending, "T-3a-1 R1#8: initial overage flagged");

            var tasks = Enumerable.Range(0, 4).Select(idx => Task.Run(() =>
            {
                for (var i = 0; i < 200; i++)
                {
                    if ((idx & 1) == 0) tracker.RecordPut();
                    else tracker.Recalculate();
                }
            })).ToArray();
            await Task.WhenAll(tasks);
            check(tracker.EnforcementPending && tracker.RecordedOverageBytes == tracker.NamesTotalBytes - tracker.CurrentCap,
                $"T-3a-1 R1#8: concurrent RecordPut/Recalculate preserves exact overage and EnforcementPending (Over={tracker.RecordedOverageBytes})");
            conn.Dispose();
            check(budget.Used == 0 && !tracker.EnforcementPending, "T-3a-1 R1#8: drained cleanly");
        }

        // Regression #10: ObjectSearchService.SetMemoryLimit updates Limits.MemoryBytes & NamesReserveBytes BEFORE waking waiting admission head.
        {
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            var initialBytes = search.Limits.MemoryBytes;
            check(search.Budget.TryTake(initialBytes), "T-3a-1 R1#10: fill service budget");
            long observedLimit = 0;
            long observedReserve = 0;
            var waiterTask = Task.Run(async () =>
            {
                using var r = await search.AdmissionQueue.ReserveAsync(1024, timeout: TimeSpan.FromSeconds(10));
                Volatile.Write(ref observedLimit, search.Limits.MemoryBytes);
                Volatile.Write(ref observedReserve, search.Limits.NamesReserveBytes);
                return r is not null;
            });
            await WaitUntilAsync(() => search.AdmissionQueue.QueuedCount == 1, TimeSpan.FromSeconds(10));
            search.SetMemoryLimit(ObjectIndexLimits.DefaultMemoryMiB + 64);
            var admitted = await waiterTask.WaitAsync(TimeSpan.FromSeconds(10));
            var expectedBytes = (ObjectIndexLimits.DefaultMemoryMiB + 64) * MiB;
            check(admitted && Volatile.Read(ref observedLimit) == expectedBytes && Volatile.Read(ref observedReserve) == expectedBytes / ObjectIndexLimits.NamesReserveShare,
                $"T-3a-1 R1#10: SetMemoryLimit updated Limits before waking admission head (Limit={observedLimit}, Reserve={observedReserve})");
            search.Budget.Release(initialBytes);
            check(search.Budget.Used == 0, "T-3a-1 R1#10: drained to 0");
        }

        // Round 2 Low #1: TryAcquireText includes remaining reservation bytes when deciding whether to outgrow a sibling reader.
        {
            var limits = new ObjectIndexLimits { MemoryBytes = 64 * MiB, NamesReserveBytes = 16 * MiB };
            var budget = new IndexBudget(limits.MemoryBytes);
            var queue = new IndexAdmissionQueue(budget);
            var pool = new StringPool(budget);
            var coord = new IndexBuildCoordinator(budget, limits, () => 0, () => 0, admission: queue);
            var keepFree = limits.Shares.HeldBack + limits.Shares.PendingDetailsHoldBack;

            var bigText = new string('z', 20_000);
            var cost = StringPool.Cost(bigText); // ~40,080 bytes
            var half = cost / 2;

            using var sibling = await coord.EnterNormalAsync(0, CancellationToken.None);
            check(sibling.TryChargeBudget(half + 2048, allowOutgrow: false), "T-3a-1 R2#1: sibling charges > half of text cost");

            using var lease = await coord.EnterNormalAsync(0, CancellationToken.None, reserveBytes: half);
            // Leave Budget.Free - keepFree = 1024, so:
            //   Budget.Free + otherActive - cost = keepFree + 1024 + (half + 2048) - cost < keepFree (without reservedAvail!)
            //   Budget.Free + reservedAvail + otherActive - cost = keepFree + 1024 + half + (half + 2048) - cost >= keepFree (WITH reservedAvail!)
            var filler = budget.Limit - keepFree - budget.Used - 1024;
            check(budget.TryTake(filler), "T-3a-1 R2#1: fill budget to exact split-outgrow threshold");

            var outgrewOrHit = false;
            try
            {
                _ = lease.TryAcquireText(pool, bigText, 0, out _, out _, allowOutgrow: true);
            }
            catch (BuildOutgrownException)
            {
                // Sibling was outgrown (and since sibling hasn't unwound its budget synchronously yet, lease deferred itself).
                outgrewOrHit = true;
            }
            check(outgrewOrHit && sibling.OutgrownToken.IsCancellationRequested,
                "T-3a-1 R2#1: TryAcquireText counts reservedAvail in sibling-outgrow check");

            lease.Dispose();
            sibling.Dispose();
            budget.Release(budget.Used);
            check(budget.Used == 0, "T-3a-1 R2#1: drained to 0");
        }

        // Round 2 Low #2: Concurrent Register/Unregister on the exact same unitId makes wait-free progress (helping remove retired stamps).
        {
            var limits = new ObjectIndexLimits();
            var budget = new IndexBudget(limits.MemoryBytes);
            var pool = new StringPool(budget);
            var ledger = new IndexLedger();
            var stampTasks = Enumerable.Range(0, 4).Select(w => Task.Run(() =>
            {
                for (var i = 0; i < 100; i++)
                {
                    var u = new DatabaseIndex("shared_db", ObjectTable.Of([]), 0, 0, 0);
                    ledger.Register($"w-{w}", "scope:SAME_UNIT", IndexUnitKind.Database, u);
                    ledger.Touch(u, IndexLedgerTier.Names);
                    ledger.Unregister(u);
                }
            })).ToArray();
            await Task.WhenAll(stampTasks).WaitAsync(TimeSpan.FromSeconds(15));
            check(ledger.Count == 0 && ledger.SharedStampCount == 0,
                $"T-3a-1 R2#2: concurrent same-unitId Register/Unregister drains cleanly with zero leaked stamps (Count={ledger.Count}, Stamps={ledger.SharedStampCount})");
        }

        // Round 2 Low #3: WaitForAdmissionAsync checks waitToken before invoking Evict so an already-cancelled waiter never triggers needless eviction.
        {
            var budget = new IndexBudget(1000);
            var queue = new IndexAdmissionQueue(budget);
            check(budget.TryTake(1000), "T-3a-1 R2#3: fill budget");
            var evictCalls = 0;
            var gateHead = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var headEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            queue.Evict = (deficit, keepFree, prio, ct) =>
            {
                if (Interlocked.Increment(ref evictCalls) == 1)
                {
                    headEntered.TrySetResult();
                    gateHead.Task.GetAwaiter().GetResult();
                    budget.Release(deficit);
                    return deficit;
                }
                budget.Release(deficit);
                return deficit;
            };
            var tHead = queue.Enqueue(100, timeout: TimeSpan.FromSeconds(10));
            await headEntered.Task.WaitAsync(TimeSpan.FromSeconds(10));

            // Queue a second waiter whose token is cancelled right as tHead finishes -> must NOT invoke Evict!
            using var cts2 = new CancellationTokenSource();
            var tSecond = queue.Enqueue(200, timeout: TimeSpan.FromSeconds(10), token: cts2.Token);
            cts2.Cancel();
            var cancelledSecond = false;
            try { await tSecond.Task.WaitAsync(TimeSpan.FromSeconds(10)); } catch (OperationCanceledException) { cancelledSecond = true; }
            gateHead.TrySetResult();
            using var rHead = await tHead.Task.WaitAsync(TimeSpan.FromSeconds(10));
            check(cancelledSecond && rHead is not null && Volatile.Read(ref evictCalls) == 1,
                $"T-3a-1 R2#3: cancelled waiter never invokes Evict (evictCalls={evictCalls})");
            rHead!.Dispose();
            budget.Release(budget.Used);
            check(budget.Used == 0 && queue.QueuedCount == 0, "T-3a-1 R2#3: drained to 0");
        }
    }

    // ---- 10. HasEvictableLedgerBytes and two-phase EvictableLedgerBytes ----

    private static async Task EvictableLedgerPredicateAndTwoPhaseChecksAsync(Action<bool, string> check)
    {
        var dir = Path.Combine(Path.GetTempPath(), "varia-t3a-evictable-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            search.EvictionEnabled = false;
            check(!search.HasEvictableLedgerBytes() && search.EvictableLedgerBytes() == 0,
                "T-3a-1: HasEvictableLedgerBytes and EvictableLedgerBytes return false/0 when eviction is disabled");

            search.EvictionEnabled = true;
            check(!search.HasEvictableLedgerBytes() && search.EvictableLedgerBytes() == 0 && search.EvictableTextWalksForChecks == 0,
                "T-3a-1: empty ledger reports false/0 with 0 text walks");

            search.Store.Configure(new IndexStoreConfigureArgs("encrypted", Path.Combine(dir, IndexStoreLimits.FolderName), 64, KeyBase64));
            await search.Store.WaitAsync(CancellationToken.None);

            var connId = Guid.NewGuid().ToString("D");
            var scope = IndexStoreScope.SqlServer("srv-evictable", "sa", ownDatabase: false)!;
            var conn = search.IndexForChecks(connId, scope);

            DatabaseIndex MakeUnit(string db, ObjectTable raw, bool pooled = true)
            {
                var table = pooled ? raw.WithTexts(AcquireTableTexts(search.Pool, raw)) : raw;
                var (n, c, d) = table.ComputeTierStructuralBytes(null, pooled);
                var bytes = n + c + d;
                if (bytes > 0) search.Budget.Force(bytes);
                return new DatabaseIndex(db, table, bytes, modules: raw.Count > 0 ? 1 : 0, cut: 0, pooled: pooled)
                {
                    Number = search.Store.ReadNumber()
                };
            }

            // 1. Unevictable units (PendingPass2, DiskCopy.None, Pinned) -> HasEvictableLedgerBytes == false,
            //    EvictableLedgerBytes == 0, AND two-phase EvictableLedgerBytes performs 0 text walks!
            var uPending = MakeUnit("PendingDb", BuildSqlTableWithDetails(true, true));
            uPending.PendingPass2 = true;
            var uUnsaved = MakeUnit("UnsavedDb", BuildSqlTableWithDetails(true, true));
            uUnsaved.SaveWhenHeld = false;
            conn.Put(uPending);
            conn.Put(uUnsaved);
            var walksBefore = search.EvictableTextWalksForChecks;
            var hasUnevict = search.HasEvictableLedgerBytes();
            var bytesUnevict = search.EvictableLedgerBytes();
            check(!hasUnevict && bytesUnevict == 0 && search.EvictableTextWalksForChecks == walksBefore,
                $"T-3a-1: unevictable units report false/0 and skip Phase-2 text walk (has={hasUnevict}, bytes={bytesUnevict}, walks={search.EvictableTextWalksForChecks - walksBefore})");

            // 2. Saved evictable unit:
            //    - While all hot tiers are leased -> false/0 with 0 text walks.
            //    - While pinned -> false/0 with 0 text walks.
            //    - While excluded via excludeUnit -> false/0 with 0 text walks.
            //    - Unleased & unpinned -> HasEvictableLedgerBytes == true WITH 0 text walks, matching EvictableLedgerBytes > 0!
            var uSaved = MakeUnit("SavedDb", BuildSqlTableWithDetails(true, true));
            conn.Put(uSaved);
            await search.Store.Idle();

            using (var lNames = uSaved.Lease(IndexLedgerTier.Names))
            using (var lChild = uSaved.Lease(IndexLedgerTier.Children))
            using (var lDef = uSaved.Lease(IndexLedgerTier.Definitions))
            {
                var w = search.EvictableTextWalksForChecks;
                check(!search.HasEvictableLedgerBytes() && search.EvictableLedgerBytes() == 0 && search.EvictableTextWalksForChecks == w,
                    "T-3a-1: fully leased saved unit reports false/0 with 0 text walks");
            }

            var pinned = conn.GetAndPin("SavedDb");
            try
            {
                var w = search.EvictableTextWalksForChecks;
                check(!search.HasEvictableLedgerBytes() && search.EvictableLedgerBytes() == 0 && search.EvictableTextWalksForChecks == w,
                    "T-3a-1: pinned saved unit reports false/0 with 0 text walks");
            }
            finally { conn.Unpin(pinned); }

            {
                var w = search.EvictableTextWalksForChecks;
                check(!search.HasEvictableLedgerBytes(uSaved) && search.EvictableLedgerBytes(uSaved) == 0 && search.EvictableTextWalksForChecks == w,
                    "T-3a-1: excluded evictable unit reports false/0 with 0 text walks");
            }

            {
                var w = search.EvictableTextWalksForChecks;
                var has = search.HasEvictableLedgerBytes();
                var walksAfterHas = search.EvictableTextWalksForChecks - w;
                var bytes = search.EvictableLedgerBytes();
                check(has && walksAfterHas == 0 && bytes > 0,
                    $"T-3a-1: evictable saved unit returns true with 0 text walks and matches EvictableLedgerBytes > 0 (has={has}, hasWalks={walksAfterHas}, bytes={bytes})");
            }

            // 3. Evicting uSaved to stub-only (HotTiers == None) drops back to false/0 with 0 text walks.
            conn.Evict(uSaved, IndexLedgerTier.Definitions);
            conn.Evict(uSaved, IndexLedgerTier.Children);
            conn.Evict(uSaved, IndexLedgerTier.Names);
            {
                var w = search.EvictableTextWalksForChecks;
                check(!search.HasEvictableLedgerBytes() && search.EvictableLedgerBytes() == 0 && search.EvictableTextWalksForChecks == w,
                    "T-3a-1: stub-only saved unit reports false/0 with 0 text walks");
            }

            // 4. HydratedOnly unit: leased -> false/0 (0 walks); unleased -> true (>0 bytes, 0 walks in HasEvictableLedgerBytes).
            var uHydrated = MakeUnit("HydratedOnlyDb", BuildSqlTableWithDetails(true, false));
            uHydrated.HydratedOnly = true;
            uHydrated.SaveWhenHeld = false;
            conn.Put(uHydrated);
            using (var hLease = uHydrated.Lease(IndexLedgerTier.Names))
            {
                var w = search.EvictableTextWalksForChecks;
                check(!search.HasEvictableLedgerBytes() && search.EvictableLedgerBytes() == 0 && search.EvictableTextWalksForChecks == w,
                    "T-3a-1: leased HydratedOnly unit reports false/0 with 0 text walks");
            }
            {
                var w = search.EvictableTextWalksForChecks;
                var has = search.HasEvictableLedgerBytes();
                var walksAfterHas = search.EvictableTextWalksForChecks - w;
                var bytes = search.EvictableLedgerBytes();
                check(has && walksAfterHas == 0 && bytes > 0 && !search.HasEvictableLedgerBytes(uHydrated),
                    $"T-3a-1: unleased HydratedOnly unit reports true with 0 walks and matches EvictableLedgerBytes > 0 (has={has}, bytes={bytes})");
            }
            conn.Remove(uHydrated);

            // 5. Tiny saved unit (charges.Names <= IndexStub.Bytes):
            //    - Unique pooled text -> HasEvictableLedgerBytes == true and EvictableLedgerBytes > 0.
            //    - Shared-only pooled text (also held by uPending) -> HasEvictableLedgerBytes == false and EvictableLedgerBytes == 0.
            //    - Empty saved unit (0 objects, 0 pooled texts) -> HasEvictableLedgerBytes == false and EvictableLedgerBytes == 0.
            var tinyUniqueBuilder = new ObjectTable.Builder();
            tinyUniqueBuilder.Text("dbo");
            tinyUniqueBuilder.Text("UniqueTinyTable_xyz");
            tinyUniqueBuilder.Add("table", "Tables", null, "dbo", "UniqueTinyTable_xyz", null, false);
            var uTinyUnique = MakeUnit("TinyUniqueDb", tinyUniqueBuilder.Build());
            conn.Put(uTinyUnique);
            await search.Store.Idle();
            check(uTinyUnique.TierCharges.Names <= IndexStub.Bytes && search.HasEvictableLedgerBytes() == (search.EvictableLedgerBytes() > 0) && search.HasEvictableLedgerBytes(),
                $"T-3a-1: tiny saved unit with unique pooled text matches EvictableLedgerBytes > 0 (namesBytes={uTinyUnique.TierCharges.Names}, has={search.HasEvictableLedgerBytes()}, bytes={search.EvictableLedgerBytes()})");
            conn.Remove(uTinyUnique);

            var tinySharedBuilder = new ObjectTable.Builder();
            tinySharedBuilder.Text("dbo");
            tinySharedBuilder.Text("Orders");
            tinySharedBuilder.Add("table", "Tables", null, "dbo", "Orders", null, false);
            var uTinyShared = MakeUnit("TinySharedDb", tinySharedBuilder.Build());
            conn.Put(uTinyShared);
            await search.Store.Idle();
            check(uTinyShared.TierCharges.Names <= IndexStub.Bytes && !search.HasEvictableLedgerBytes() && search.EvictableLedgerBytes() == 0,
                $"T-3a-1: tiny saved unit whose texts are all shared with unevictable units reports false/0 (has={search.HasEvictableLedgerBytes()}, bytes={search.EvictableLedgerBytes()})");
            conn.Remove(uTinyShared);

            var uEmpty = MakeUnit("EmptySavedDb", ObjectTable.Of([]), pooled: false);
            conn.Put(uEmpty);
            await search.Store.Idle();
            {
                var w = search.EvictableTextWalksForChecks;
                check(!search.HasEvictableLedgerBytes() && search.EvictableLedgerBytes() == 0 && search.EvictableTextWalksForChecks == w,
                    "T-3a-1: empty saved unit reports false/0 with 0 text walks");
            }

            search.Forget(connId);
            await WaitUntilAsync(() => search.Budget.Used == 0, TimeSpan.FromSeconds(10));
            check(search.Budget.Used == 0, $"T-3a-1: HasEvictableLedgerBytes checks drain budget to 0 (Used={search.Budget.Used})");
        }
        finally { try { Directory.Delete(dir, recursive: true); } catch { } }
    }

    // ---- Test fixture builders ----

    private static ObjectTable BuildSqlTableWithDetails(bool includeChildren, bool includeDefinitions)
    {
        var b = new ObjectTable.Builder();
        b.Text("dbo");
        b.Text("Orders");
        b.Text("Customers");
        b.Text("v_Orders");

        var customersAt = b.Add("table", "Tables", null, "dbo", "Customers", null, false);
        var ordersAt = b.Add("table", "Tables", null, "dbo", "Orders", null, false);
        var viewAt = b.Add("view", "Views", null, "dbo", "v_Orders", null, false);
        if (includeDefinitions)
        {
            var def = DefinitionText.Hold("CREATE VIEW dbo.v_Orders AS SELECT OrderId, CustomerId FROM dbo.Orders");
            b.Text(def);
            b.SetDefinition(viewAt, def, cut: false);
        }
        if (includeChildren)
        {
            var details = b.Details;
            var intTypeId = b.Text("int");
            var intType = details.AddType(intTypeId, -1, 56, 56, false, false);

            b.Text("CustomerId");
            b.Text("OrderId");
            b.Text("FK_Orders_Customers");

            var custIdCol = b.Add("column", "Columns", null, null, "CustomerId", null, false);
            b.Attach(custIdCol, customersAt, false);
            details.SetTyped(custIdCol, intType, 4, 10, 0, 1, TypedFlags.Identity);

            var orderIdCol = b.Add("column", "Columns", null, null, "OrderId", null, false);
            b.Attach(orderIdCol, ordersAt, false);
            details.SetTyped(orderIdCol, intType, 4, 10, 0, 1, TypedFlags.Identity);

            var orderCustCol = b.Add("column", "Columns", null, null, "CustomerId", null, false);
            b.Attach(orderCustCol, ordersAt, false);
            details.SetTyped(orderCustCol, intType, 4, 10, 0, 2, TypedFlags.None);

            var fkAt = b.Add("key", "Keys", "foreignKey", null, "FK_Orders_Customers", null, false);
            b.Attach(fkAt, ordersAt, false);
            details.StartKey(fkAt, customersAt);
            details.AddKeyColumn(2, 1, KeyColumnFlags.None);
        }
        return b.Build();
    }

    private static ObjectTable BuildResourceTable()
    {
        var b = new ObjectTable.Builder();
        b.Text("sys");
        b.Text("objects");
        b.Text("columns");
        var objectsAt = b.Add("view", "Views", null, "sys", "objects", null, system: true);
        var def = DefinitionText.Hold("CREATE VIEW sys.objects AS SELECT object_id, name FROM sys.sysschobjs");
        b.Text(def);
        b.SetDefinition(objectsAt, def, cut: false);
        b.Add("view", "Views", null, "sys", "columns", null, system: true);
        return b.Build();
    }

    private static ObjectTable BuildManyNamesTable(string prefix, int count)
    {
        var b = new ObjectTable.Builder();
        b.Text("dbo");
        for (var i = 0; i < count; i++)
        {
            var name = $"{prefix}_table_{i:D3}_with_distinct_identifier_name";
            b.Text(name);
            b.Add("table", "Tables", null, "dbo", name, null, false);
        }
        return b.Build();
    }

    private static object?[] AcquireTableTexts(StringPool pool, ObjectTable table)
    {
        var texts = table.Texts;
        var copies = new object?[texts.Count];
        var nameEnd = table.TextsTiered ? table.NameTextCount : 0;
        for (var i = 0; i < texts.Count; i++)
        {
            if (texts[i] is not { } text) continue;
            copies[i] = pool.TryAcquire(text, 0, out _, namesTier: i < nameEnd);
        }
        return copies;
    }

    private static async Task WaitUntilAsync(Func<bool> predicate, TimeSpan timeout)
    {
        var deadline = Stopwatch.StartNew();
        while (!predicate() && deadline.Elapsed < timeout)
            await Task.Delay(5);
    }
}
