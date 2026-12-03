using System.Diagnostics;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// T-3a-2 lookup leases and stub-only reads (docs/index-tiering-plan.md, Tiers: Tiers are immutable and leased, Every unit keeps a
/// stub, Lookups are split by tier, Stubs count as datasets): searches over units with evicted tiers, search leases keeping evicted
/// tier texts alive until the hot phase finishes, BigQuery lookups over stub-only and children-cold datasets (Datasets, ProjectState,
/// JumpObjects, Wave3Pending, HasAnyHeldObject, TierHasAnyObject, Object without Children), SQL lookups over children-cold and
/// stub-only databases (partial state, stub collation flags, no index-out-of-range), and concurrent eviction during searches and
/// lookups.
/// </summary>
internal static class IndexStubLookupChecks
{
    public const string Argument = "--index-stub-lookup-checks";
    private static readonly ObjectIndexStatus Ready = new("ready", 1, 1, 1, 0, 0, [], true);

    public static async Task RunAsync(Action<bool, string> check)
    {
        SearchOverEvictedTiers(check);
        SearchLeaseKeepsEvictedTexts(check);
        BigQueryStubAndChildrenCold(check);
        SqlChildrenColdAndStubOnly(check);
        await ConcurrentEvictionDuringReadsAsync(check);
    }

    // ---- 1. Search over units with Children / Definitions / Names evicted ----

    private static void SearchOverEvictedTiers(Action<bool, string> check)
    {
        var limits = new ObjectIndexLimits();
        var budget = new IndexBudget(limits.MemoryBytes);
        var pool = new StringPool(budget);
        var namesCap = new IndexNamesCapTracker(pool, limits, () => 0);
        var ledger = new IndexLedger();
        var conn = new ConnectionIndex(budget, pool: pool, ledger: ledger, namesCap: namesCap, connectionId: "search-evict");
        var alpha = IndexCacheCoreChecks.Unit(budget, pool, "Alpha", 1);
        var beta = IndexCacheCoreChecks.Unit(budget, pool, "Beta", 2);
        conn.Put(alpha);
        conn.Put(beta);
        alpha.MarkStored(1);
        beta.MarkStored(1);

        ObjectSearchResult RunSearch(string text, bool names, bool definitions)
        {
            var (matcher, _) = SearchMatcher.Create(text, false, false, false, limits.MatchTimeout);
            return IndexSearch.Run(conn, new(text, false, false, false, names, definitions, null, null, 100), matcher!, limits, Ready, CancellationToken.None, ledger);
        }

        // Baseline: both Alpha and Beta are hot.
        var allChildHits = RunSearch("CHILD_ONLY_COLUMN", names: true, definitions: false);
        var allDefHits = RunSearch("SELECT OrderId", names: false, definitions: true);
        check(allChildHits.Hits.Count == 2 && allDefHits.Hits.Count == 2,
            $"T-3a-2 search: baseline finds child and definition hits in both hot units (child={allChildHits.Hits.Count}, def={allDefHits.Hits.Count})");

        // Evict Children from Alpha: child hit disappears from Alpha, hot names and definitions stay.
        conn.Evict(alpha, IndexLedgerTier.Children);
        var childStampBefore = alpha.Recency.ChildrenStamp;
        var namesStampBefore = alpha.Recency.NamesStamp;
        var childAfter = RunSearch("CHILD_ONLY_COLUMN", names: true, definitions: false);
        var nameAfter = RunSearch("Orders_1", names: true, definitions: false);
        var defStillHot = RunSearch("SELECT OrderId", names: false, definitions: true);
        check(childAfter.Hits.Count == 1 && childAfter.Hits[0].Object.Database == "Beta"
            && nameAfter.Hits.Any(h => h.Object.Database == "Alpha" && h.Object.Name == "Orders_1")
            && defStillHot.Hits.Count == 2,
            "T-3a-2 search: evicting Children drops Alpha's child hits while keeping Alpha's hot names and definitions");
        check(alpha.Recency.NamesStamp > namesStampBefore && alpha.Recency.ChildrenStamp == childStampBefore,
            "T-3a-2 search: scanning a Children-cold unit stamps Names recency without stamping cold Children");

        // Evict Definitions from Alpha: definition hit disappears from Alpha, hot names stay.
        conn.Evict(alpha, IndexLedgerTier.Definitions);
        var defStampBefore = alpha.Recency.DefinitionsStamp;
        var defAfter = RunSearch("SELECT OrderId", names: false, definitions: true);
        var nameStillHot = RunSearch("Orders_1", names: true, definitions: false);
        check(defAfter.Hits.Count == 1 && defAfter.Hits[0].Object.Database == "Beta"
            && nameStillHot.Hits.Any(h => h.Object.Database == "Alpha"),
            "T-3a-2 search: evicting Definitions drops Alpha's definition hits while keeping Alpha's hot names");
        check(alpha.Recency.DefinitionsStamp == defStampBefore,
            "T-3a-2 search: scanning a Definitions-cold unit does not stamp cold Definitions recency");

        // Evict Names from Alpha (now stub-only): zero Alpha hits, Beta still answers cleanly.
        conn.Evict(alpha, IndexLedgerTier.Names);
        var stubNamesStamp = alpha.Recency.NamesStamp;
        var stubNameSearch = RunSearch("Orders", names: true, definitions: true);
        check(alpha.StubOnly && stubNameSearch.Hits.All(h => h.Object.Database == "Beta") && stubNameSearch.Hits.Count > 0,
            "T-3a-2 search: a stub-only unit yields no hits and no exceptions while hot siblings still answer");
        check(alpha.Recency.NamesStamp == stubNamesStamp,
            "T-3a-2 search: a stub-only unit is not recency-stamped when skipped");

        conn.Dispose();
        check(budget.Used == 0 && pool.Stats.Texts == 0, $"T-3a-2 search: evicted-tier search drains to zero (Used={budget.Used}, texts={pool.Stats.Texts})");
    }

    // ---- 2. A search's lease keeps an evicted tier's texts alive until it ends ----

    private static void SearchLeaseKeepsEvictedTexts(Action<bool, string> check)
    {
        var limits = new ObjectIndexLimits();
        var budget = new IndexBudget(limits.MemoryBytes);
        var pool = new StringPool(budget);
        var namesCap = new IndexNamesCapTracker(pool, limits, () => 0);
        var conn = new ConnectionIndex(budget, pool: pool, namesCap: namesCap, connectionId: "search-lease");
        var db = IndexCacheCoreChecks.Unit(budget, pool, "LeasedDb", 10);
        conn.Put(db);
        db.MarkStored(1);
        var usedBefore = budget.Used;
        check(pool.RefCounts("CHILD_ONLY_COLUMN").Refs == 1, "T-3a-2 search lease: Children-only text starts held once");

        var evictedMidSearch = false;
        var keptDuringSearch = false;
        var (matcher, _) = SearchMatcher.Create("CHILD_ONLY_COLUMN", false, false, false, limits.MatchTimeout);
        var result = IndexSearch.Run(conn, new("CHILD_ONLY_COLUMN", false, false, false, true, true, null, null, 50), matcher!, limits, Ready, CancellationToken.None,
            onLease: (unit, _) =>
            {
                if (!ReferenceEquals(unit, db)) return;
                var (childFreed, childEvicted) = conn.Evict(db, IndexLedgerTier.Children);
                var (defFreed, defEvicted) = conn.Evict(db, IndexLedgerTier.Definitions);
                evictedMidSearch = childEvicted && defEvicted && childFreed == 0 && defFreed == 0 && db.Table.ChildrenCold && db.Table.DefinitionsCold;
                keptDuringSearch = pool.RefCounts("CHILD_ONLY_COLUMN").Refs == 1 && budget.Used == usedBefore;
            });

        check(evictedMidSearch && keptDuringSearch,
            "T-3a-2 search lease: evicting Children and Definitions mid-search detaches them while keeping their texts and charge until the search ends");
        check(result.Hits.Count == 1 && result.Hits[0].Object.Name == "CHILD_ONLY_COLUMN",
            "T-3a-2 search lease: the in-flight search still answers hits from its leased table after eviction");
        check(pool.RefCounts("CHILD_ONLY_COLUMN").Refs == 0 && budget.Used < usedBefore
            && !db.Leased(IndexLedgerTier.Names) && !db.Leased(IndexLedgerTier.Children) && !db.Leased(IndexLedgerTier.Definitions),
            $"T-3a-2 search lease: ending the search drops every lease and returns the evicted tiers' texts and charges (Used {usedBefore} -> {budget.Used})");

        // Cancellation mid-search still drops the lease cleanly.
        var db2 = IndexCacheCoreChecks.Unit(budget, pool, "CancelDb", 11);
        conn.Put(db2);
        db2.MarkStored(2);
        using var cts = new CancellationTokenSource();
        var (defMatcher, _) = SearchMatcher.Create("SELECT", false, false, false, limits.MatchTimeout);
        var cancelled = false;
        try
        {
            IndexSearch.Run(conn, new("SELECT", false, false, false, true, true, null, "CancelDb", 50), defMatcher!, limits, Ready, cts.Token,
                onLease: (unit, _) =>
                {
                    if (!ReferenceEquals(unit, db2)) return;
                    conn.Evict(db2, IndexLedgerTier.Children);
                    cts.Cancel();
                });
        }
        catch (OperationCanceledException)
        {
            cancelled = true;
        }
        check(cancelled, "T-3a-2 search lease: cancelled search actually cancelled mid-search");
        check(!db2.Leased(IndexLedgerTier.Names) && !db2.Leased(IndexLedgerTier.Children) && pool.RefCounts("CHILD_ONLY_COLUMN").Refs == 0,
            "T-3a-2 search lease: no leases or evicted texts linger after a cancelled search");

        conn.Dispose();
        check(budget.Used == 0 && pool.Stats.Texts == 0, $"T-3a-2 search lease: drains to zero (Used={budget.Used}, texts={pool.Stats.Texts})");
    }

    // ---- 3. BigQuery lookups over stub-only and children-cold datasets ----

    private static void BigQueryStubAndChildrenCold(Action<bool, string> check)
    {
        using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
        search.EvictionEnabled = true;
        var connId = Guid.NewGuid().ToString();
        var conn = search.IndexForChecks(connId);

        // Build units via BigQueryReader directly (Detailed is true when any entry has Detail, false when entries are listing-only).
        var dsHot = new BigQueryReader(search.Limits, search.Pool, null).Read("bq-bill", "ds_hot",
        [
            new BigQueryEntry("bqTable", "bqTables", null, "hot_orders", 1_700_000_000_000L, 1_700_000_000_100L,
                Detail: new BigQueryDetail(null, 1_700_000_000_100L, null,
                    [new BigQueryColumn("order_id", false, "INT64", false, "Primary order id")],
                    Rows: 42, Bytes: 4096, Partitioning: "DAY(created_at)", Description: "Hot orders table")),
            new BigQueryEntry("bqRoutine", "bqRoutines", null, "hot_fn", 1_700_000_000_000L, 1_700_000_000_100L,
                Detail: new BigQueryDetail(null, 1_700_000_000_100L, "SELECT x + 1", [], Signature: "(x INT64) -> INT64"))
        ], children: true, definitions: true)!;
        var dsChildCold = new BigQueryReader(search.Limits, search.Pool, null).Read("bq-bill", "ds_child_cold",
        [
            new BigQueryEntry("bqTable", "bqTables", null, "cold_orders", 1_700_000_000_000L, 1_700_000_000_100L,
                Detail: new BigQueryDetail(null, 1_700_000_000_100L, null,
                    [new BigQueryColumn("cold_col", false, "STRING", true, "Cold column desc")],
                    Rows: 99, Bytes: 8192, Partitioning: "DAY(ts)", Description: "Cold orders description")),
            new BigQueryEntry("bqRoutine", "bqRoutines", null, "cold_fn", 1_700_000_000_000L, 1_700_000_000_100L,
                Detail: new BigQueryDetail(null, 1_700_000_000_100L, "SELECT x * 2", [], Signature: "(x INT64) -> INT64"))
        ], children: true, definitions: true)!;
        var dsStub = new BigQueryReader(search.Limits, search.Pool, null).Read("bq-bill", "ds_stub",
        [
            new BigQueryEntry("bqTable", "bqTables", null, "stub_orders", 1_700_000_000_000L, 1_700_000_000_100L,
                Detail: new BigQueryDetail(null, 1_700_000_000_100L, null, [new BigQueryColumn("id", false, "INT64", false, null)]))
        ], children: true, definitions: true)!;
        var dsStubEmpty = new BigQueryReader(search.Limits, search.Pool, null).Read("bq-bill", "ds_stub_empty", [], children: true, definitions: true)!;
        var dsStarStub = new BigQueryReader(search.Limits, search.Pool, null).Read("bq-star", "ds_star_stub",
        [
            new BigQueryEntry("bqTable", "bqTables", null, "star_events", 1_700_000_000_000L, 1_700_000_000_100L,
                Detail: new BigQueryDetail(null, 1_700_000_000_100L, null, [new BigQueryColumn("e_id", false, "INT64", false, null)]))
        ], children: true, definitions: true)!;
        var dsDiscUndetailed = new BigQueryReader(search.Limits, search.Pool, null).Read("bq-disc", "ds_disc_undetailed",
        [
            new BigQueryEntry("bqTable", "bqTables", null, "disc_items", 1_700_000_000_000L, null)
        ], children: true, definitions: true)!;
        var dsDiscEmpty = new BigQueryReader(search.Limits, search.Pool, null).Read("bq-disc-empty", "ds_disc_empty", [], children: true, definitions: true)!;

        foreach (var unit in (DatabaseIndex[])[dsHot, dsChildCold, dsStub, dsStubEmpty, dsStarStub, dsDiscUndetailed, dsDiscEmpty])
        {
            conn.Put(unit);
            unit.MarkStored(1);
        }

        // Pre-build lookup arrays on dsChildCold, then evict Children so we exercise the split Names-only lookup.
        var preLookup = dsChildCold.Lookup(search.Budget);
        check(preLookup is { HasChildren: true }, "T-3a-2 BigQuery: lookup starts with Children arrays");
        conn.Evict(dsChildCold, IndexLedgerTier.Children);
        conn.Evict(dsStub, IndexLedgerTier.Names);
        conn.Evict(dsStubEmpty, IndexLedgerTier.Names);
        conn.Evict(dsStarStub, IndexLedgerTier.Names);
        conn.Evict(dsDiscUndetailed, IndexLedgerTier.Names);
        conn.Evict(dsDiscEmpty, IndexLedgerTier.Names);
        check(dsChildCold.Table.ChildrenCold && !dsChildCold.StubOnly && dsStub.StubOnly && dsStub.Stub.Objects == 1 && dsStubEmpty.StubOnly && dsStubEmpty.Stub.Objects == 0,
            "T-3a-2 BigQuery: datasets evicted to Children-cold and stub-only with accurate stub object counts");

        var held = new[] { dsHot, dsChildCold, dsStub, dsStubEmpty, dsStarStub, dsDiscUndetailed, dsDiscEmpty };
        var bq = new BigQueryLookup("bq-bill", ["bq-star", "bq-disc", "bq-disc-empty"], held, null, [],
            building: false, built: true, search.Budget, starredProjects: ["bq-star"], ledger: search.Ledger);

        // (a) Datasets: stub-only and children-cold datasets are listed.
        var billDatasets = bq.Datasets("bq-bill");
        var starDatasets = bq.Datasets("bq-star");
        check(billDatasets.SequenceEqual(["ds_child_cold", "ds_hot", "ds_stub", "ds_stub_empty"]) && starDatasets.SequenceEqual(["ds_star_stub"]),
            $"T-3a-2 BigQuery Datasets: stub-only and children-cold datasets stay listed ({string.Join(",", billDatasets)})");

        // (b) ProjectState: a project holding only stub-only datasets counts as Ready (never Absent/Skipped/Building).
        check(bq.ProjectState("bq-bill") == LookupState.Ready && bq.ProjectState("bq-star") == LookupState.Ready && bq.ProjectState("bq-disc") == LookupState.Ready,
            "T-3a-2 BigQuery ProjectState: stub-only datasets count as held datasets for ProjectState");

        // (c) Wave3Pending: an undetailed stub-only dataset with Stub.Objects > 0 keeps Wave3Pending true; an empty one is false.
        var bqBuilding = new BigQueryLookup("bq-bill", ["bq-disc", "bq-disc-empty"], [dsHot, dsDiscUndetailed, dsDiscEmpty], null, [],
            building: true, built: false, search.Budget, phase: "details", ledger: search.Ledger);
        check(bqBuilding.Wave3Pending("bq-disc") && !bqBuilding.Wave3Pending("bq-disc-empty"),
            "T-3a-2 BigQuery Wave3Pending: uses Stub.Objects > 0 for stub-only undetailed datasets");

        // (d) HasAnyHeldObject: stub-only with objects -> true; stub-only empty -> false.
        var onlyStubWithObj = new BigQueryLookup("bq-bill", [], [dsStub], null, [], building: false, built: true, search.Budget, ledger: search.Ledger);
        var onlyStubEmpty = new BigQueryLookup("bq-bill", [], [dsStubEmpty], null, [], building: false, built: true, search.Budget, ledger: search.Ledger);
        check(onlyStubWithObj.HasAnyHeldObject() && !onlyStubEmpty.HasAnyHeldObject(),
            "T-3a-2 BigQuery HasAnyHeldObject: treats stub-only datasets by Stub.Objects > 0");

        // (e) TierHasAnyObject (exercised via JumpObjects when higher tier fills cap and lower tier holds only a stub-only dataset).
        var tierWithStubObj = new BigQueryLookup("bq-bill", ["bq-star"], [dsHot, dsStarStub], null, [],
            building: false, built: true, search.Budget, starredProjects: ["bq-star"], ledger: search.Ledger);
        var tierHits1 = tierWithStubObj.JumpObjects("hot_orders", null, limit: 1, out var tierTrunc1);
        check(tierHits1.Count == 1 && tierTrunc1,
            "T-3a-2 BigQuery TierHasAnyObject: lower tier with only a stub-only dataset (Stub.Objects > 0) marks JumpObjects truncated");

        var dsStarEmpty = new BigQueryReader(search.Limits, search.Pool, null).Read("bq-star", "ds_star_empty", [], children: true, definitions: true)!;
        conn.Put(dsStarEmpty);
        dsStarEmpty.MarkStored(1);
        conn.Evict(dsStarEmpty, IndexLedgerTier.Names);
        var tierWithStubEmpty = new BigQueryLookup("bq-bill", ["bq-star"], [dsHot, dsStarEmpty], null, [],
            building: false, built: true, search.Budget, starredProjects: ["bq-star"], ledger: search.Ledger);
        var tierHits0 = tierWithStubEmpty.JumpObjects("hot_orders", null, limit: 1, out var tierTrunc0);
        check(tierHits0.Count == 1 && !tierTrunc0,
            "T-3a-2 BigQuery TierHasAnyObject: lower tier with only an empty stub-only dataset (Stub.Objects == 0) is not truncated");

        // (f) JumpObjects directly over a mix of hot, children-cold, and stub-only datasets (plus limit == 0).
        var jumpHits = bq.JumpObjects("orders", null, limit: 10, out var jumpTrunc);
        check(jumpHits.Select(h => h.Entry.Name).Order(StringComparer.Ordinal).SequenceEqual(["cold_orders", "hot_orders"]) && jumpTrunc,
            "T-3a-2 BigQuery JumpObjects: returns hot/children-cold hits cleanly and marks truncated when a scanned stub-only dataset has Stub.Objects > 0");
        var zeroHits = onlyStubWithObj.JumpObjects("stub", null, limit: 0, out var zeroTrunc);
        check(zeroHits.Count == 0 && zeroTrunc, "T-3a-2 BigQuery JumpObjects: limit 0 uses HasAnyHeldObject over stub-only datasets");

        // (g) Dataset state, Objects, Object without Children (table AND routine), Columns, and EditorLookup.Answer.
        var dsStubInfo = bq.Dataset("bq-bill", "ds_stub");
        var dsChildColdInfo = bq.Dataset("bq-bill", "ds_child_cold");
        var dsHotInfo = bq.Dataset("bq-bill", "ds_hot");
        check(dsStubInfo.State == LookupState.Partial && dsChildColdInfo.State == LookupState.Partial && dsHotInfo.State == LookupState.Ready,
            $"T-3a-2 BigQuery Dataset: stub-only ({dsStubInfo.State}) and children-cold ({dsChildColdInfo.State}) answer Partial while hot answers Ready");
        check(!bq.Objects(dsStubInfo).Any() && bq.Object(dsStubInfo, "stub_orders") is null,
            "T-3a-2 BigQuery stub-only: Objects and Object return empty/null cleanly without throwing");

        var coldNamesStampBefore = dsChildCold.Recency.NamesStamp;
        var coldTable = bq.Object(dsChildColdInfo, "cold_orders");
        var coldRoutine = bq.Object(dsChildColdInfo, "cold_fn");
        check(coldTable is { Name: "cold_orders", Kind: "bqTable" } && coldRoutine is { Name: "cold_fn", Kind: "bqRoutine" }
            && dsChildCold.Lookup(search.Budget) is { HasChildren: false }
            && dsChildCold.Recency.NamesStamp > coldNamesStampBefore,
            "T-3a-2 BigQuery Object without Children: finds both table and routine via the Names-tier name index and stamps Names recency");
        check(bq.Columns(coldTable!.Value).Count == 0 && BigQueryLookup.Description(coldTable.Value) is null
            && BigQueryLookup.Facts(coldRoutine!.Value)?.Signature == "(x INT64) -> INT64",
            "T-3a-2 BigQuery Children-cold: columns and table description are absent while routine signature stays in Names");

        var editorRes = EditorLookup.Answer(bq, new LanguageLookupArgs(connId,
        [
            new(["bq-bill"]),
            new(["bq-bill", "ds_stub"]),
            new(["bq-bill", "ds_stub", "stub_orders"]),
            new(["bq-bill", "ds_child_cold", "cold_orders"], Details: true),
            new(["bq-bill", "ds_child_cold", "cold_fn"], Details: true),
            new(["bq-bill", "ds_hot", "hot_orders"], Details: true)
        ]));
        var ansDatasets = editorRes.Answers[0];
        var ansStubList = editorRes.Answers[1];
        var ansStubObj = editorRes.Answers[2];
        var ansColdTable = editorRes.Answers[3];
        var ansColdRoutine = editorRes.Answers[4];
        var ansHotTable = editorRes.Answers[5];
        check(ansDatasets.State == "ready"
            && ansDatasets.Items.Single(i => i.Name == "ds_stub").Partial == true
            && ansDatasets.Items.Single(i => i.Name == "ds_child_cold").Partial == true
            && ansDatasets.Items.Single(i => i.Name == "ds_hot").Partial is null,
            "T-3a-2 EditorLookup BigQuery case 1: stub-only and children-cold datasets are listed and marked Partial");
        check(ansStubList is { State: "partial", Items.Count: 0 } && ansStubObj is { State: "partial", Object: null, Items.Count: 0 },
            $"T-3a-2 EditorLookup BigQuery stub-only: case 2 and case 3 answer partial (not absent) without crashing ({ansStubList.State}/{ansStubObj.State})");
        check(ansColdTable is { State: "partial", Object: { Name: "cold_orders", Detailed: false, Description: null, Rows: 99 }, Items.Count: 0 }
            && ansColdRoutine is { State: "partial", Object: { Name: "cold_fn", Detailed: true, Signature: "(x INT64) -> INT64" } }
            && ansHotTable is { State: "ready", Object: { Name: "hot_orders", Detailed: true, Description: "Hot orders table" }, Items: [{ Name: "order_id", Description: "Primary order id" }] },
            "T-3a-2 EditorLookup BigQuery children-cold: finds table (Detailed=false, no columns) and routine (Detailed=true, signature kept), while hot table returns columns and descriptions");

        // (h) BigQueryLookup.LeaseScope holds evicted Children texts until scope ends, and adopts JumpObjects matched dataset leases (#76 #6).
        using (bq.LeaseScope())
        {
            var scopedJump = bq.JumpObjects("hot_orders", null, limit: 10, out _);
            check(scopedJump.Count == 1 && dsHot.Leased(IndexLedgerTier.Names) && !dsChildCold.Leased(IndexLedgerTier.Names),
                "T-3a-2 R2 #76.6: JumpObjects inside LeaseScope retains Names lease on matched datasets and releases unmatched ones");
        }
        check(!dsHot.Leased(IndexLedgerTier.Names),
            "T-3a-2 R2 #76.6: exiting LeaseScope releases the adopted JumpObjects Names lease");

        var hotChildText = "order_id";
        var hotUsedBefore = search.Budget.Used;
        using (bq.LeaseScope())
        {
            var leasedDs = bq.LeaseDataset(dsHotInfo, IndexLedgerTier.Names | IndexLedgerTier.Children);
            var hotObj = bq.Object(leasedDs, "hot_orders")!.Value;
            var (freedNow, evicted) = conn.Evict(dsHot, IndexLedgerTier.Children);
            check(evicted && freedNow == 0 && search.Pool.RefCounts(hotChildText).Refs == 1 && bq.Columns(hotObj).Count == 1,
                "T-3a-2 BigQuery LeaseScope: keeps evicted Children tier's texts and columns alive until the scope ends");
        }
        check(search.Pool.RefCounts(hotChildText).Refs == 0 && search.Budget.Used < hotUsedBefore && !dsHot.Leased(IndexLedgerTier.Children),
            "T-3a-2 BigQuery LeaseScope: disposing the scope releases the evicted tier's texts and charge");

        conn.Dispose();
        check(search.Budget.Used == 0 && search.Pool.Stats.Texts == 0,
            $"T-3a-2 BigQuery stub/cold check drains to zero (Used={search.Budget.Used}, texts={search.Pool.Stats.Texts})");
    }

    // ---- 4. SQL Server lookups with Children cold and Names cold (stub-only) ----

    private static void SqlChildrenColdAndStubOnly(Action<bool, string> check)
    {
        var limits = new ObjectIndexLimits();
        var budget = new IndexBudget(limits.MemoryBytes);
        var pool = new StringPool(budget);
        var namesCap = new IndexNamesCapTracker(pool, limits, () => 0);
        var ledger = new IndexLedger();
        var conn = new ConnectionIndex(budget, pool: pool, ledger: ledger, namesCap: namesCap, connectionId: "sql-cold");
        var sales = IndexCacheCoreChecks.Unit(budget, pool, "Sales", 20);
        sales.CaseSensitive = true;
        sales.DottedI = true;
        var turkish = IndexCacheCoreChecks.Unit(budget, pool, "Turkish", 21);
        turkish.CaseSensitive = false;
        turkish.DottedI = true;
        conn.Put(sales);
        conn.Put(turkish);
        sales.MarkStored(1);
        turkish.MarkStored(1);

        var builds = new LookupLedger();
        builds.List(["Sales", "Turkish"]);
        var lookup = new IndexLookup(conn, budget, building: false, builds.Snapshot(), ledger: ledger);

        // Baseline: hot lookup finds Orders_20, its columns, FK, and ReferencedBy on Customers_20.
        var hotOrders = lookup.Objects("Sales", "dbo", "Orders_20");
        var hotCustomers = lookup.Objects("Sales", "dbo", "Customers_20");
        check(!hotOrders.Database.Gaps.HasFlag(LookupGaps.ChildrenLeftOut)
            && hotOrders.Value.Count == 1 && lookup.Columns(hotOrders.Value[0]).Count == 2
            && lookup.ReferencedBy(hotCustomers.Value[0]).Count == 1,
            "T-3a-2 SQL lookup: hot baseline finds table, columns and incoming foreign keys");

        // Evict Children from Sales: columns absent -> Partial, name lookup still works, stale LookupObject causes no IndexOutOfRangeException.
        var staleOrders = hotOrders.Value[0];
        var staleCustomers = hotCustomers.Value[0];
        conn.Evict(sales, IndexLedgerTier.Children);
        var coldDb = lookup.Database("Sales");
        var coldOrders = lookup.Objects("Sales", "dbo", "Orders_20");
        var coldSummary = lookup.ObjectSummary("Sales", "dbo", "Orders_20");
        check(coldDb.State == LookupState.Partial && coldDb.Gaps.HasFlag(LookupGaps.ChildrenLeftOut)
            && coldDb.CaseSensitive == true && coldDb.DottedI,
            "T-3a-2 SQL lookup: Children-cold database answers Partial with ChildrenLeftOut gap");
        check(coldOrders.Value.Count == 1 && coldOrders.Value[0].Name == "Orders_20"
            && lookup.Columns(coldOrders.Value[0]).Count == 0
            && lookup.Parameters(coldOrders.Value[0]).Count == 0
            && lookup.ReferencedBy(hotCustomers.Value[0]).Count == 0
            && lookup.Columns(staleOrders).Count == 0
            && lookup.Indexes(staleOrders).Count == 0
            && lookup.ReferencedBy(staleCustomers).Count == 0,
            "T-3a-2 SQL lookup: Children-cold finds object by name and answers empty columns/referenced-by without IndexOutOfRangeException (even on a stale LookupObject)");
        check(coldSummary is { Database: { State: LookupState.Partial }, Columns.Count: 0 }
            && coldSummary.Database.Gaps.HasFlag(LookupGaps.ChildrenLeftOut),
            "T-3a-2 SQL lookup: ObjectSummary over Children-cold returns partial summary with empty columns");

        var sqlConnId = Guid.NewGuid().ToString();
        var coldEditor = EditorLookup.Answer(lookup, new LanguageLookupArgs(sqlConnId, [new(["Sales", "dbo", "Orders_20"], Details: true)])).Answers[0];
        check(coldEditor is { State: "partial", Object: { Name: "Orders_20", Detailed: false } }
            && coldEditor.Items.All(item => item.Kind != "column"),
            "T-3a-2 EditorLookup SQL: Children-cold object summary answers partial with Detailed=false and no columns");

        // Evict Names from both Sales and Turkish (now stub-only): collation flags read from stub, state is Partial (never Absent).
        conn.Evict(sales, IndexLedgerTier.Names);
        conn.Evict(turkish, IndexLedgerTier.Names);
        var stubSales = lookup.Database("Sales");
        var stubTurkish = lookup.Database("Turkish");
        check(sales.StubOnly && turkish.StubOnly
            && stubSales is { State: LookupState.Partial, CaseSensitive: true, DottedI: true }
            && stubTurkish is { State: LookupState.Partial, CaseSensitive: false, DottedI: true },
            "T-3a-2 SQL lookup: stub-only LookupDatabase reads CaseSensitive and DottedI from the stub and answers Partial");
        check(lookup.Schemas("Sales").Count == 0 && !lookup.ObjectsInSchema("Sales", "dbo").Any()
            && lookup.Objects("Sales", "dbo", "Orders_20") is { Database.State: LookupState.Partial, Value.Count: 0 }
            && lookup.ObjectSummary("Sales", "dbo", "Orders_20") is null
            && lookup.Columns(staleOrders).Count == 0 && lookup.ForeignKeys(staleOrders).Count == 0,
            "T-3a-2 SQL lookup: stub-only Schemas/Objects/Columns/ForeignKeys/ObjectSummary answer cleanly without crashing");

        var stubEditor = EditorLookup.Answer(lookup, new LanguageLookupArgs(sqlConnId,
        [
            new(["Sales"]),
            new(["Sales", "dbo"]),
            new(["Sales", "dbo", "Orders_20"])
        ]));
        check(stubEditor.Answers.All(a => a.State == "partial" && a.Items.Count == 0 && a.Object is null),
            "T-3a-2 EditorLookup SQL: stub-only database answers partial (not absent) across schema, object and summary paths");

        // IndexLookup.LeaseScope pins an evicted tier's texts until disposed.
        var pinned = IndexCacheCoreChecks.Unit(budget, pool, "PinnedDb", 22);
        conn.Put(pinned);
        pinned.MarkStored(1);
        var pinnedLookup = new IndexLookup(conn, budget, building: false, builds.Snapshot(), ledger: ledger);
        var pinnedBefore = budget.Used;
        using (pinnedLookup.LeaseScope())
        {
            var found = pinnedLookup.Objects("PinnedDb", "dbo", "Orders_22").Value[0];
            var cols1 = pinnedLookup.Columns(found);
            var (freedNow, evicted) = conn.Evict(pinned, IndexLedgerTier.Children);
            check(evicted && freedNow == 0 && pool.RefCounts("CHILD_ONLY_COLUMN").Refs == 1 && cols1.Count == 2 && pinnedLookup.Columns(found).Count == 2,
                "T-3a-2 SQL LeaseScope: keeps evicted Children tier alive until scope ends");
        }
        check(pool.RefCounts("CHILD_ONLY_COLUMN").Refs == 0 && budget.Used < pinnedBefore && !pinned.Leased(IndexLedgerTier.Children),
            "T-3a-2 SQL LeaseScope: disposing the scope releases evicted Children texts and charge");

        conn.Dispose();
        check(budget.Used == 0 && pool.Stats.Texts == 0, $"T-3a-2 SQL cold/stub check drains to zero (Used={budget.Used}, texts={pool.Stats.Texts})");
    }

    // ---- 5. Concurrent eviction during lookups and searches ----

    private static async Task ConcurrentEvictionDuringReadsAsync(Action<bool, string> check)
    {
        using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
        search.EvictionEnabled = true;
        var sqlId = Guid.NewGuid().ToString();
        var bqId = Guid.NewGuid().ToString();
        var sqlConn = search.IndexForChecks(sqlId);
        var bqConn = search.IndexForChecks(bqId);
        var sqlBuilds = new LookupLedger();
        var sqlNames = Enumerable.Range(0, 12).Select(i => "ConcSql" + i).ToArray();
        sqlBuilds.List(sqlNames);
        var bqDatasets = Enumerable.Range(0, 12).Select(i => "conc_ds_" + i).ToArray();

        DatabaseIndex MakeSql(int i)
        {
            var u = IndexCacheCoreChecks.Unit(search.Budget, search.Pool, sqlNames[i], 200 + i);
            u.CaseSensitive = (i & 1) == 0;
            u.MarkStored(1);
            return u;
        }

        DatabaseIndex MakeBq(int i)
        {
            var u = new BigQueryReader(search.Limits, search.Pool, null).Read("bq-conc", bqDatasets[i],
            [
                new BigQueryEntry("bqTable", "bqTables", null, "tbl_" + i, 1_700_000_000_000L + i, 1_700_000_000_100L + i,
                    Detail: new BigQueryDetail(null, 1_700_000_000_100L + i, null,
                        [new BigQueryColumn("col_" + i, false, "INT64", false, "desc " + i)],
                        Rows: 10 + i, Bytes: 100 + i, Description: "table " + i)),
                new BigQueryEntry("bqRoutine", "bqRoutines", null, "fn_" + i, 1_700_000_000_000L + i, 1_700_000_000_100L + i,
                    Detail: new BigQueryDetail(null, 1_700_000_000_100L + i, "SELECT " + i, [], Signature: "() -> INT64"))
            ], children: true, definitions: true)!;
            u.MarkStored(1);
            return u;
        }

        var sqlUnits = new DatabaseIndex[sqlNames.Length];
        var bqUnits = new DatabaseIndex[bqDatasets.Length];
        for (var i = 0; i < sqlNames.Length; i++)
        {
            sqlUnits[i] = MakeSql(i);
            sqlConn.Put(sqlUnits[i]);
            bqUnits[i] = MakeBq(i);
            bqConn.Put(bqUnits[i]);
        }

        using var cts = new CancellationTokenSource(TimeSpan.FromMilliseconds(700));
        var errors = 0;
        Exception? firstError = null;
        void Record(Exception ex)
        {
            Interlocked.Increment(ref errors);
            Interlocked.CompareExchange(ref firstError, ex, null);
        }

        int searchIters = 0, sqlLookupIters = 0, bqLookupIters = 0, evictIters = 0;
        // The workers race for 700 ms, and each keeps going past it until all four have made a pass: on a starved runner one
        // can be scheduled only after the window, and a check of the race needs every worker in it. A worker that fails stops
        // them all at once, and a hard bound under the wait below stops them anyway, so none spins on after the check.
        using var hardStop = new CancellationTokenSource(TimeSpan.FromSeconds(45));
        bool Stop() => hardStop.IsCancellationRequested || Volatile.Read(ref errors) > 0
            || (cts.IsCancellationRequested && Volatile.Read(ref searchIters) > 0 && Volatile.Read(ref sqlLookupIters) > 0
                && Volatile.Read(ref bqLookupIters) > 0 && Volatile.Read(ref evictIters) > 0);
        var (nameMatcher, _) = SearchMatcher.Create("Orders", false, false, false, search.Limits.MatchTimeout);
        var (defMatcher, _) = SearchMatcher.Create("SELECT", false, false, false, search.Limits.MatchTimeout);
        var sqlSearchQuery = new SearchQuery("Orders", false, false, false, true, true, null, null, 50);
        var bqSearchQuery = new SearchQuery("SELECT", false, false, false, true, true, null, null, 50);

        var tSearch = Task.Run(() =>
        {
            while (!Stop())
            {
                try
                {
                    _ = IndexSearch.Run(sqlConn, sqlSearchQuery, nameMatcher!, search.Limits, Ready, CancellationToken.None, search.Ledger);
                    _ = IndexSearch.Run(bqConn, bqSearchQuery, defMatcher!, search.Limits, Ready, CancellationToken.None, search.Ledger);
                    Interlocked.Increment(ref searchIters);
                }
                catch (Exception ex) { Record(ex); }
            }
        });

        var tSqlLookup = Task.Run(() =>
        {
            var rng = new Random(1);
            while (!Stop())
            {
                try
                {
                    var idx = rng.Next(sqlNames.Length);
                    var dbName = sqlNames[idx];
                    var lookup = new IndexLookup(sqlConn, search.Budget, building: false, sqlBuilds.Snapshot(), ledger: search.Ledger);
                    _ = EditorLookup.Answer(lookup, new LanguageLookupArgs(sqlId,
                    [
                        new([]),
                        new([dbName]),
                        new([dbName, "dbo"]),
                        new([dbName, "dbo", "Orders_" + (200 + idx)], Details: true)
                    ]));
                    var ans = lookup.Objects(dbName, "dbo", "Orders_" + (200 + idx));
                    if (ans.Value.Count > 0)
                    {
                        var o = ans.Value[0];
                        _ = lookup.Columns(o);
                        _ = lookup.Indexes(o);
                        _ = lookup.ForeignKeys(o);
                        _ = lookup.ReferencedBy(o);
                    }
                    Interlocked.Increment(ref sqlLookupIters);
                }
                catch (Exception ex) { Record(ex); }
            }
        });

        var tBqLookup = Task.Run(() =>
        {
            var rng = new Random(2);
            while (!Stop())
            {
                try
                {
                    var idx = rng.Next(bqDatasets.Length);
                    var dsName = bqDatasets[idx];
                    var bq = new BigQueryLookup("bq-conc", [], bqConn.Databases, null, [],
                        building: false, built: true, search.Budget, ledger: search.Ledger);
                    _ = bq.HasAnyHeldObject();
                    _ = bq.ProjectState("bq-conc");
                    _ = bq.Datasets("bq-conc");
                    _ = bq.JumpObjects("tbl", dsName, 10, out _);
                    _ = EditorLookup.Answer(bq, new LanguageLookupArgs(bqId,
                    [
                        new([]),
                        new(["bq-conc"]),
                        new(["bq-conc", dsName], Details: true),
                        new(["bq-conc", dsName, "tbl_" + idx], Details: true),
                        new(["bq-conc", dsName, "fn_" + idx], Details: true),
                        new([], Prefix: "tbl", Mode: "jump", Details: true, Limit: 5)
                    ]));
                    Interlocked.Increment(ref bqLookupIters);
                }
                catch (Exception ex) { Record(ex); }
            }
        });

        var tEvict = Task.Run(() =>
        {
            var rng = new Random(3);
            var tiers = new[] { IndexLedgerTier.Children, IndexLedgerTier.Definitions, IndexLedgerTier.Names };
            while (!Stop())
            {
                try
                {
                    var idx = rng.Next(sqlNames.Length);
                    var tier = tiers[rng.Next(tiers.Length)];
                    var sqlTarget = Volatile.Read(ref sqlUnits[idx]);
                    if (sqlTarget.StubOnly)
                    {
                        var fresh = MakeSql(idx);
                        Volatile.Write(ref sqlUnits[idx], fresh);
                        sqlConn.Put(fresh);
                    }
                    else
                    {
                        sqlConn.Evict(sqlTarget, tier);
                    }
                    var bqTarget = Volatile.Read(ref bqUnits[idx]);
                    if (bqTarget.StubOnly)
                    {
                        var fresh = MakeBq(idx);
                        Volatile.Write(ref bqUnits[idx], fresh);
                        bqConn.Put(fresh);
                    }
                    else
                    {
                        bqConn.Evict(bqTarget, tier);
                    }
                    if ((evictIters & 15) == 0) search.EvictBytes(4096);
                    Interlocked.Increment(ref evictIters);
                }
                catch (Exception ex) { Record(ex); }
            }
        });

        var all = Task.WhenAll(tSearch, tSqlLookup, tBqLookup, tEvict);
        var done = await Task.WhenAny(all, Task.Delay(TimeSpan.FromSeconds(90))) == all;
        check(done && errors == 0 && searchIters > 0 && sqlLookupIters > 0 && bqLookupIters > 0 && evictIters > 0,
            $"T-3a-2 concurrent eviction: zero exceptions across searches and lookups (done={done}, errors={errors}, first={firstError?.GetType().Name}:{firstError?.Message}, iters={searchIters}/{sqlLookupIters}/{bqLookupIters}/{evictIters})");

        if (!done) return; // a worker is still inside a call: the drain below would race it.
        sqlConn.Dispose();
        bqConn.Dispose();
        check(search.Budget.Used == 0 && search.Pool.Stats.Texts == 0,
            $"T-3a-2 concurrent eviction: drains cleanly to zero (Used={search.Budget.Used}, texts={search.Pool.Stats.Texts})");
    }
}
